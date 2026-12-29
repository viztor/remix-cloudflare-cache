import assert from "node:assert/strict";

import { createElement, Frame, unsafeHTML } from "remix/component";
import {
  csp,
  CspNonce,
  getCspNonce,
  inheritCspNonce,
} from "remix/middleware/csp";
import { render } from "remix/middleware/render";
import { createRouter } from "remix/router";
import { test } from "vite-plus/test";

import { createI18nRouter } from "../src/i18n.ts";
import {
  cache,
  cachedLoader,
  CacheContextKey,
  createCookieEpochManager,
  createFrameSeed,
  createR2CacheStorage,
  deriveSecretCspSentinel,
  markCacheStreamError,
  remixCache,
  resetDataCache,
  resetTagManifest,
  uninstallScopedFetchGate,
} from "../src/index.ts";
import type { L2PurgeBatch, ScopedFetchInit } from "../src/index.ts";
import {
  createMockCacheApi,
  createMockR2Bucket,
  createWaitUntilCollector,
} from "../src/testing.ts";

/** Minimal browser-like cookie jar to simulate realistic multi-step login / redirect / logout flows. */
class BrowserCookieJar {
  private readonly cookies = new Map<string, string>();

  absorb(response: Response): void {
    const setCookies =
      typeof response.headers.getSetCookie === "function"
        ? response.headers.getSetCookie()
        : response.headers.has("set-cookie")
          ? [response.headers.get("set-cookie")!]
          : [];
    for (const raw of setCookies) {
      const [pair = "", ...attrs] = raw.split(";");
      const eq = pair.indexOf("=");
      if (eq === -1) continue;
      const name = pair.slice(0, eq).trim();
      const value = pair.slice(eq + 1).trim();
      const isCleared = attrs.some((a) => {
        const low = a.trim().toLowerCase();
        return (
          low === "max-age=0" ||
          low.startsWith("max-age=-") ||
          low.includes("1970")
        );
      });
      if (isCleared || value === "") {
        this.cookies.delete(name);
      } else {
        this.cookies.set(name, value);
      }
    }
  }

  get(name: string): string | undefined {
    return this.cookies.get(name);
  }

  set(name: string, value: string): void {
    this.cookies.set(name, value);
  }

  delete(name: string): void {
    this.cookies.delete(name);
  }

  header(): string {
    return [...this.cookies.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
  }

  request(url: string, init: RequestInit = {}): Request {
    const headers = new Headers(init.headers);
    const cookieStr = this.header();
    if (cookieStr && !headers.has("cookie")) {
      headers.set("cookie", cookieStr);
    }
    return new Request(url, { ...init, headers });
  }
}

function readCookie(request: Request, name: string): string | null {
  const raw = request.headers.get("cookie") ?? "";
  for (const part of raw.split(";")) {
    const idx = part.indexOf("=");
    if (idx !== -1 && part.slice(0, idx).trim() === name) {
      return part.slice(idx + 1).trim();
    }
  }
  return null;
}

function extractCspNonce(res: Response): string {
  const header = res.headers.get("content-security-policy") ?? "";
  const match = /'nonce-([^']+)'/.exec(header);
  assert.ok(match?.[1], `Expected CSP nonce in header, got: ${header}`);
  return match[1];
}

function extractTagNonces(html: string): string[] {
  return [...html.matchAll(/<(?:script|style)\b[^>]*\bnonce="([^"]+)"/g)].map(
    (m) => m[1]!
  );
}

test("E2E Multi-Domain + Multi-Topology i18n + Shared Keyed Data + Origin-Scoped vs Cross-Domain Invalidation", async () => {
  resetTagManifest();
  resetDataCache();

  const mockR2 = createMockR2Bucket();
  const storage = createR2CacheStorage(mockR2.bucket, { prefix: "rc-multi" });
  const sharedL2 = createMockCacheApi();
  const wait = createWaitUntilCollector();
  const purgeBatches: L2PurgeBatch[] = [];

  // Shared keyed catalog database (reused across ALL 4 domains & ALL 3 locales!)
  const catalogDb = new Map<
    string,
    {
      slug: string;
      priceUsd: number;
      stock: number;
      names: Record<"en" | "zh" | "de", string>;
      certs: Set<string>;
      updatedAt: Date;
    }
  >([
    [
      "travel",
      {
        slug: "travel",
        priceUsd: 18,
        stock: 100,
        names: { en: "Travel Journal", zh: "旅行日记", de: "Notizbuch" },
        certs: new Set(["A", "B"]),
        updatedAt: new Date("2026-10-01T00:00:00.000Z"),
      },
    ],
    [
      "sketch",
      {
        slug: "sketch",
        priceUsd: 14,
        stock: 250,
        names: {
          en: "Belgian Sketch",
          zh: "素描本",
          de: "Belgisches Leinen",
        },
        certs: new Set(["European Flax"]),
        updatedAt: new Date("2026-10-01T00:00:00.000Z"),
      },
    ],
  ]);

  let catalogDbReads = 0;
  const loadItemCatalog = cachedLoader(
    {
      name: "shared-item-catalog",
      key: (slug: string) => slug,
      life: "hours",
      tags: (slug: string) => [`item:${slug}`, "items:all"],
    },
    async (slug: string) => {
      catalogDbReads += 1;
      const row = catalogDb.get(slug);
      if (!row) return null;
      return {
        ...row,
        certs: new Set(row.certs),
        updatedAt: new Date(row.updatedAt.getTime()),
      };
    }
  );

  // Domain-mapped + URL-prefixed i18n router serving 3 regional storefronts:
  // - www.store.example (EN default + /zh/... URL prefix)
  // - cn.store.example  (domain-mapped ZH)
  // - de.store.example  (domain-mapped DE)
  const storefrontI18n = createI18nRouter({
    locales: ["en", "zh", "de"] as const,
    defaultLocale: "en",
    strategy: "prefix-except-default",
    domains: {
      "www.store.example": "en",
      "cn.store.example": "zh",
      "de.store.example": "de",
    },
    translatedPaths: ["/", "/items/*", "/zh/items/*"],
  });

  // Separate SaaS portal domain (app.store.example) using Topology B cookie + Accept-Language negotiation
  const portalI18n = createI18nRouter({
    locales: ["en", "zh", "de"] as const,
    defaultLocale: "en",
    strategy: "cookie",
    cookieName: "lang",
    detectAcceptLanguage: true,
  });

  const ItemSeed = createFrameSeed<{
    slug: string;
    priceUsd: number;
    stock: number;
    names: Record<"en" | "zh" | "de", string>;
    certs: Set<string>;
    updatedAt: Date;
  }>("item-seed");

  let pageRenders = 0;
  let _specsFrameRenders = 0;
  let specsFallbackCalls = 0;
  let portalRenders = 0;

  const buildStorefrontRouter = (opts: {
    l2: ReturnType<typeof createMockCacheApi>;
    w: ReturnType<typeof createWaitUntilCollector>;
    l1?: false;
    buildVersion?: string;
  }) => {
    const router = createRouter({
      middleware: [
        remixCache({
          ctx: opts.w.ctx,
          buildVersion: opts.buildVersion ?? "store-v1",
          sharedCache: opts.l2.cache,
          storage,
          l1: opts.l1,
          i18n: storefrontI18n,
          l2Purge: {
            async purge(batch) {
              purgeBatches.push(batch);
            },
          },
        }),
        render(),
      ],
    });

    const handleItemPage = async (context: any) => {
      const redir = storefrontI18n.canonicalRedirect(context.request);
      if (redir) return redir;
      pageRenders += 1;
      const host = new URL(context.request.url).hostname;
      const locale = (context.cache.locale ?? "en") as "en" | "zh" | "de";
      const item = await loadItemCatalog(context.params.slug);
      assert.ok(item);

      context.cache.seedFrameData(ItemSeed, context.params.slug, item, {
        tags: [`item:${context.params.slug}`],
        ttl: 300,
      });
      void context.cache.prefetchFrames([
        { name: "specs", src: `/frames/specs/${context.params.slug}` },
      ]);

      return context.render(
        createElement(
          "html",
          { lang: locale },
          createElement(
            "body",
            undefined,
            createElement(
              "h1",
              undefined,
              `[${host}|${locale}] ${item.names[locale]} $${item.priceUsd}`
            ),
            createElement(Frame, {
              name: "specs",
              src: `/frames/specs/${context.params.slug}`,
            })
          )
        )
      );
    };

    router.get("/items/:slug", {
      middleware: [
        cache({
          ttl: 300,
          swr: 600,
          storage: { ttl: 3600, swr: 7200, version: "items-v1" },
        }),
      ],
      handler: (ctx) => handleItemPage(ctx),
    });

    router.get("/zh/items/:slug", {
      middleware: [
        cache({
          ttl: 300,
          swr: 600,
          storage: { ttl: 3600, swr: 7200, version: "items-v1" },
        }),
      ],
      handler: (ctx) => handleItemPage(ctx),
    });

    router.get("/en/items/:slug", {
      handler(ctx) {
        return (
          storefrontI18n.canonicalRedirect(ctx.request) ?? new Response("ok")
        );
      },
    });

    router.get("/frames/specs/:slug", {
      middleware: [cache({ ttl: 300, swr: 600 })],
      async handler(context) {
        _specsFrameRenders += 1;
        const locale = (context.cache.locale ?? "en") as "en" | "zh" | "de";
        const item = await context.cache.resolveFrameData(
          ItemSeed,
          context.params.slug,
          async (slug) => {
            specsFallbackCalls += 1;
            const loaded = await loadItemCatalog(slug);
            assert.ok(loaded);
            return loaded;
          }
        );
        return context.render(
          createElement(
            "section",
            undefined,
            `Specs(${locale}): stock=${item.stock} certs=${[...item.certs].join("+")} ts=${item.updatedAt instanceof Date}`
          )
        );
      },
    });

    router.post("/admin/update-item/:slug", {
      async handler(context) {
        const slug = context.params.slug;
        const row = catalogDb.get(slug)!;
        row.priceUsd = 24;
        row.stock = 42;
        await context.cache.invalidate({
          tags: [`item:${slug}`],
          mode: "purge",
        });
        return new Response(JSON.stringify({ ok: true }), {
          headers: { "content-type": "application/json" },
        });
      },
    });

    router.post("/admin/purge-path", {
      async handler(context) {
        const body = (await context.request.json()) as {
          paths: string[];
          origins?: string[];
        };
        const result = await context.cache.invalidate({
          paths: body.paths,
          origins: body.origins,
          frames: ["specs"],
          storageVersion: "items-v1",
          mode: "purge",
        });
        return new Response(JSON.stringify(result), {
          headers: { "content-type": "application/json" },
        });
      },
    });

    return router;
  };

  const storefront = buildStorefrontRouter({ l2: sharedL2, w: wait });

  // Separate portal router sharing the SAME `loadItemCatalog` & R2 `storage`!
  const portalWait = createWaitUntilCollector();
  const portalRouter = createRouter({
    middleware: [
      remixCache({
        ctx: portalWait.ctx,
        buildVersion: "portal-v1",
        sharedCache: sharedL2.cache,
        storage,
        i18n: portalI18n,
      }),
      render(),
    ],
  });
  portalRouter.get("/portal/items/:slug", {
    middleware: [
      cache({
        allowPublicCookies: true,
        ttl: 300,
        storage: { ttl: 3600, version: "items-v1" },
      }),
    ],
    async handler(context) {
      portalRenders += 1;
      const locale = (context.cache.locale ?? "en") as "en" | "zh" | "de";
      const item = await loadItemCatalog(context.params.slug);
      assert.ok(item);
      return context.render(
        createElement(
          "main",
          undefined,
          `[portal|${locale}] ${item.names[locale]} $${item.priceUsd} stock=${item.stock}`
        )
      );
    },
  });

  // 1. Canonical redirect under prefix-except-default
  const canonRedir = await storefront.fetch(
    new Request("https://www.store.example/en/items/travel")
  );
  assert.equal(canonRedir.status, 301);
  assert.equal(
    canonRedir.headers.get("location"),
    "https://www.store.example/items/travel"
  );

  // 2. Warm 4 distinct domain/locale pages + Topology B portal for "travel":
  //    Shared `loadItemCatalog("travel")` MUST hit DB ONCE across all 5 renders!
  const urls: Array<{
    url: string;
    expectedLocale: string;
    expectedSnippet: string;
  }> = [
    {
      url: "https://www.store.example/items/travel",
      expectedLocale: "en",
      expectedSnippet: "[www.store.example|en] Travel Journal $18",
    },
    {
      url: "https://www.store.example/zh/items/travel",
      expectedLocale: "zh",
      expectedSnippet: "[www.store.example|zh] 旅行日记 $18",
    },
    {
      url: "https://cn.store.example/items/travel",
      expectedLocale: "zh",
      expectedSnippet: "[cn.store.example|zh] 旅行日记 $18",
    },
    {
      url: "https://de.store.example/items/travel",
      expectedLocale: "de",
      expectedSnippet: "[de.store.example|de] Notizbuch $18",
    },
  ];

  for (const item of urls) {
    const res = await storefront.fetch(
      new Request(item.url, {
        headers: { "accept-language": "fr-FR,fr;q=0.9" },
      })
    );
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("x-remix-cache"), "MISS");
    assert.equal(res.headers.get("content-language"), item.expectedLocale);
    // Topology A (domain / prefix) MUST NOT emit Vary: Accept-Language or Cookie!
    assert.equal(
      (res.headers.get("vary") ?? "").includes("Accept-Language"),
      false
    );
    assert.equal((res.headers.get("vary") ?? "").includes("Cookie"), false);
    const html = await res.text();
    assert.ok(
      html.includes(item.expectedSnippet),
      `Mismatch for ${item.url}: ${html}`
    );
    assert.ok(
      html.includes(
        `Specs(${item.expectedLocale}): stock=100 certs=A+B ts=true`
      )
    );
    await wait.flush();
  }

  // Portal (Topology B) also reads the SAME shared `loadItemCatalog("travel")` with 0 DB hits!
  const portalDe = await portalRouter.fetch(
    new Request("https://app.store.example/portal/items/travel", {
      headers: { "accept-language": "de-AT,de;q=0.9,en;q=0.5" },
    })
  );
  assert.equal(portalDe.headers.get("content-language"), "de");
  assert.match(portalDe.headers.get("vary") ?? "", /Accept-Language/);
  assert.match(
    await portalDe.text(),
    /\[portal\|de\] Notizbuch \$18 stock=100/
  );
  await portalWait.flush();

  assert.equal(
    catalogDbReads,
    1,
    "Shared keyed `loadItemCatalog('travel')` must execute ONCE across all 4 domains & 3 locales!"
  );
  assert.equal(
    specsFallbackCalls,
    0,
    "SSR <Frame> must consume seeded parent data with 0 fallback executions!"
  );
  assert.equal(pageRenders, 4);
  assert.equal(portalRenders, 1);

  // 3. Cold-PoP + New Deploy R2 STORAGE-HIT verification across ALL domains:
  //    Proves `toStorageObjectKey` isolates hostnames in R2 (zero cross-domain R2 poisoning!)
  const coldWait = createWaitUntilCollector();
  const coldStorefront = buildStorefrontRouter({
    l2: createMockCacheApi(),
    w: coldWait,
    l1: false,
    buildVersion: "store-v2",
  });
  for (const item of urls) {
    const res = await coldStorefront.fetch(new Request(item.url));
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("x-remix-cache"), "STORAGE-HIT");
    assert.equal(res.headers.get("content-language"), item.expectedLocale);
    const html = await res.text();
    assert.ok(
      html.includes(item.expectedSnippet),
      `Cross-domain R2 collision detected for ${item.url}: ${html}`
    );
  }
  assert.equal(pageRenders, 4, "Cold-PoP R2 hits must trigger 0 SSR renders");

  // Also warm `/items/sketch` on both `cn` and `de` domains so we can prove isolation
  for (const host of ["cn.store.example", "de.store.example"]) {
    const res = await storefront.fetch(
      new Request(`https://${host}/items/sketch`)
    );
    assert.equal(res.status, 200);
    await res.text();
    await wait.flush();
  }
  assert.equal(catalogDbReads, 2);

  // 4. Cross-domain O(1) shared-tag invalidation (`item:travel`) from `admin.store.example`:
  //    Updates price $18 -> $24 across EVERY domain, EVERY locale, AND Topology B portal,
  //    while leaving `/items/sketch` completely warm!
  const updateRes = await storefront.fetch(
    new Request("https://admin.store.example/admin/update-item/travel", {
      method: "POST",
    })
  );
  assert.equal(updateRes.status, 200);
  await wait.flush();

  for (const item of urls) {
    const res = await storefront.fetch(new Request(item.url));
    assert.equal(res.headers.get("x-remix-cache"), "MISS");
    const html = await res.text();
    assert.ok(
      html.includes(item.expectedSnippet.replace("$18", "$24")),
      `Expected refreshed $24 on ${item.url}, got: ${html}`
    );
    assert.ok(html.includes("stock=42"));
    await wait.flush();
  }
  // Portal also picks up $24 via shared tag!
  const portalAfter = await portalRouter.fetch(
    new Request("https://app.store.example/portal/items/travel", {
      headers: { "accept-language": "de-DE" },
    })
  );
  assert.equal(portalAfter.headers.get("x-remix-cache"), "MISS");
  assert.match(await portalAfter.text(), /Notizbuch \$24 stock=42/);
  await portalWait.flush();

  // `loadItemCatalog("travel")` re-executed ONCE for the refreshed version (2 -> 3 total reads!)
  assert.equal(catalogDbReads, 3);

  // Unrelated `/items/sketch` stayed warm on both `cn` and `de`!
  const cnSketchHit = await storefront.fetch(
    new Request("https://cn.store.example/items/sketch")
  );
  assert.equal(cnSketchHit.headers.get("x-remix-cache"), "L1-HIT");
  await cnSketchHit.text();

  // 5. Origin-scoped path invalidation on `cn.store.example` ONLY evicts `cn`, NOT `de`!
  const singleOriginPurge = await storefront.fetch(
    new Request("https://cn.store.example/admin/purge-path", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ paths: ["/items/sketch"] }),
    })
  );
  assert.equal(singleOriginPurge.status, 200);
  await wait.flush();

  const deSketchStillWarm = await storefront.fetch(
    new Request("https://de.store.example/items/sketch")
  );
  assert.equal(
    deSketchStillWarm.headers.get("x-remix-cache"),
    "L1-HIT",
    "Origin-scoped path purge on cn.store.example must NOT evict de.store.example!"
  );
  await deSketchStillWarm.text();

  const cnSketchEvicted = await storefront.fetch(
    new Request("https://cn.store.example/items/sketch")
  );
  assert.equal(cnSketchEvicted.headers.get("x-remix-cache"), "MISS");
  await cnSketchEvicted.text();
  await wait.flush();

  // 6. Explicit multi-origin path purge (`origins: [cn, de]`) evicts BOTH domains across L1, L2, R2 & L2PurgeAdapter!
  purgeBatches.length = 0;
  const multiOriginPurge = await storefront.fetch(
    new Request("https://admin.store.example/admin/purge-path", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        paths: ["/items/sketch"],
        origins: ["https://cn.store.example", "https://de.store.example"],
      }),
    })
  );
  assert.equal(multiOriginPurge.status, 200);
  await wait.flush();

  assert.deepEqual(purgeBatches.map((b) => b.origin).sort(), [
    "https://cn.store.example",
    "https://de.store.example",
  ]);
  const deColdAfterMulti = await coldStorefront.fetch(
    new Request("https://de.store.example/items/sketch")
  );
  assert.equal(deColdAfterMulti.headers.get("x-remix-cache"), "MISS");
  await deColdAfterMulti.text();
});

test("E2E Simulated User Login Lifecycle: Anonymous -> Login -> Public Shell + Private Frame + Shared Data Tag Cascade -> 303 RYOW -> Secret Rotation -> Replay Fail-Closed -> Logout", async () => {
  resetTagManifest();
  resetDataCache();

  const SECRET_V1 = "cookie-epoch-secret-v1-at-least-32-chars!";
  const SECRET_V2 = "cookie-epoch-secret-v2-rotated-32-chars!";
  const CSP_SECRET = "csp-login-lifecycle-secret-32-bytes-key!";

  const sessions = new Map<string, { userId: string; name: string }>();
  const savedByUser = new Map<string, string[]>([
    ["alice", []],
    ["bob", []],
  ]);
  let sharedTravelPrice = 18;
  let sharedDataReads = 0;

  const loadSharedPrice = cachedLoader(
    {
      name: "shared-product-price",
      key: (sku: string) => sku,
      life: "hours",
      tags: (sku: string) => [`price:${sku}`],
    },
    async (sku: string) => {
      sharedDataReads += 1;
      return { sku, price: sharedTravelPrice };
    }
  );

  const mockR2 = createMockR2Bucket();
  const storage = createR2CacheStorage(mockR2.bucket, { prefix: "rc-auth" });
  const sharedL2 = createMockCacheApi();
  const wait = createWaitUntilCollector();
  const sentinel = deriveSecretCspSentinel(CSP_SECRET, "auth-v1");

  const appI18n = createI18nRouter({
    locales: ["en", "zh"] as const,
    defaultLocale: "en",
    strategy: "cookie",
    cookieName: "lang",
    detectAcceptLanguage: true,
  });

  let catalogShellRenders = 0;
  let userBarRenders = 0;
  let dashboardRenders = 0;
  let blockingMixedRenders = 0;

  const buildAuthRouter = (epochSecrets: readonly [string, ...string[]]) => {
    const epoch = createCookieEpochManager({
      secret: epochSecrets,
      cookieName: "__rc_ep",
      resolveSubject: (req) => {
        const sid = readCookie(req, "sid");
        return sid ? (sessions.get(sid)?.userId ?? null) : null;
      },
    });

    const router = createRouter({
      middleware: [
        csp({
          policy: ({ nonce }) => ({
            defaultSrc: ["'self'"],
            scriptSrc: ["'self'", `'nonce-${nonce}'`],
          }),
        }),
        remixCache({
          ctx: wait.ctx,
          buildVersion: "auth-v1",
          sharedCache: sharedL2.cache,
          storage,
          epoch,
          i18n: appI18n,
          csp: {
            secret: CSP_SECRET,
            middleware: { CspNonce, getCspNonce, inheritCspNonce },
          },
        }),
        render(),
      ],
    });

    // 1. Simulated login & logout endpoints
    router.post("/login", {
      async handler(context) {
        const { userId, name } = (await context.request.json()) as {
          userId: string;
          name: string;
        };
        const sid = `sess_${userId}_${Math.random().toString(36).slice(2, 8)}`;
        sessions.set(sid, { userId, name });
        return new Response(null, {
          status: 303,
          headers: {
            location: "/dashboard",
            "set-cookie": `sid=${sid}; Path=/; HttpOnly; SameSite=Lax`,
          },
        });
      },
    });

    router.post("/logout", {
      async handler(context) {
        const sid = readCookie(context.request, "sid");
        if (sid) sessions.delete(sid);
        await context.cache.invalidate({ clearEpoch: true });
        return new Response(null, {
          status: 303,
          headers: {
            location: "/catalog/travel",
            "set-cookie": "sid=; Path=/; Max-Age=0",
          },
        });
      },
    });

    // 2. Public shell page shared across Anonymous, Alice, and Bob (Pattern A lazy user-bar island)
    router.get("/catalog/:sku", {
      middleware: [cache({ ttl: 300, swr: 600, allowPublicCookies: true })],
      async handler(context) {
        catalogShellRenders += 1;
        const loc = context.cache.locale ?? "en";
        const item = await loadSharedPrice(context.params.sku);
        const nonce = getCspNonce(context);
        return context.render(
          createElement(
            "html",
            { lang: loc },
            createElement(
              "body",
              undefined,
              createElement(
                "h1",
                undefined,
                `Public Catalog(${loc}) ${item.sku}=$${item.price} #${catalogShellRenders}`
              ),
              createElement("script", {
                nonce,
                innerHTML: unsafeHTML("window.__SHELL__=1;"),
              })
            )
          )
        );
      },
    });

    // 3. Private personalized user-bar `<Frame>` (loaded by browser with cookies)
    router.get("/frames/user-bar", {
      middleware: [cache({ scope: "private", ttl: 300 })],
      handler(context) {
        userBarRenders += 1;
        const sid = readCookie(context.request, "sid");
        const user = sid ? sessions.get(sid) : null;
        const nonce = getCspNonce(context);
        if (!user) {
          context.cache.noStore();
          return context.render(
            createElement(
              "header",
              undefined,
              createElement("span", undefined, "Guest: Sign in"),
              createElement("script", {
                nonce,
                innerHTML: unsafeHTML("window.__ANON__=1;"),
              })
            )
          );
        }
        const saved = savedByUser.get(user.userId) ?? [];
        return context.render(
          createElement(
            "header",
            undefined,
            createElement(
              "span",
              undefined,
              `Hi ${user.name} (${saved.length} saved: ${saved.join(",")})`
            ),
            createElement("script", {
              nonce,
              innerHTML: unsafeHTML(
                `window.__USER__=${JSON.stringify(user.userId)};`
              ),
            })
          )
        );
      },
    });

    // 4. Fail-closed safety test: Public outer page embedding a BLOCKING private `<Frame>`
    //    MUST NOT cache Alice's private HTML into the public L1/L2 bucket!
    router.get("/mixed-blocking", {
      middleware: [
        cache({ scope: "public", ttl: 300, allowPublicCookies: true }),
      ],
      async handler(context) {
        blockingMixedRenders += 1;
        const item = await loadSharedPrice("travel");
        const nonce = getCspNonce(context);
        return context.render(
          createElement(
            "html",
            undefined,
            createElement(
              "body",
              undefined,
              createElement("p", undefined, `Mixed $${item.price}`),
              createElement("script", {
                nonce,
                innerHTML: unsafeHTML("window.__MIXED__=1;"),
              }),
              createElement(Frame, {
                name: "user-bar",
                src: "/frames/user-bar",
              })
            )
          )
        );
      },
    });

    // 5. Private authenticated dashboard combining per-user state + shared keyed `loadSharedPrice`!
    router.get("/dashboard", {
      middleware: [cache({ scope: "private", ttl: 300 })],
      async handler(context) {
        dashboardRenders += 1;
        const sid = readCookie(context.request, "sid");
        const user = sid ? sessions.get(sid) : null;
        if (!user) {
          return new Response(null, {
            status: 302,
            headers: { location: "/catalog/travel" },
          });
        }
        const loc = context.cache.locale ?? "en";
        const shared = await loadSharedPrice("travel");
        const saved = savedByUser.get(user.userId) ?? [];
        const nonce = getCspNonce(context);
        return context.render(
          createElement(
            "html",
            { lang: loc },
            createElement(
              "body",
              undefined,
              createElement(
                "h1",
                undefined,
                `Dashboard[${user.name}|${loc}] travel=$${shared.price} saved=[${saved.join(",")}]`
              ),
              createElement("script", {
                nonce,
                innerHTML: unsafeHTML("window.__DASH__=1;"),
              })
            )
          )
        );
      },
    });

    // 6. Authenticated mutation returning 303 redirect with auto-attached rotated `__rc_ep` cookie!
    router.post("/account/save", {
      async handler(context) {
        const sid = readCookie(context.request, "sid");
        const user = sid ? sessions.get(sid) : null;
        assert.ok(user);
        const { sku } = (await context.request.json()) as { sku: string };
        const list = savedByUser.get(user.userId) ?? [];
        if (!list.includes(sku)) list.push(sku);
        savedByUser.set(user.userId, list);
        await context.cache.invalidate({ bumpEpoch: true });
        return new Response(null, {
          status: 303,
          headers: { location: "/dashboard" },
        });
      },
    });

    // 7. Admin shared price update (cascades to public catalog AND both Alice's & Bob's private dashboards!)
    router.post("/admin/reprice", {
      async handler(context) {
        sharedTravelPrice = 25;
        await context.cache.invalidate({
          tags: ["price:travel"],
          mode: "purge",
        });
        return new Response("ok");
      },
    });

    return router;
  };

  const routerV1 = buildAuthRouter([SECRET_V1]);
  const anonJar = new BrowserCookieJar();
  const aliceJar = new BrowserCookieJar();
  const bobJar = new BrowserCookieJar();
  bobJar.set("lang", "zh");

  // Phase 1: Anonymous visitor warms public catalog shell; /dashboard redirects; /frames/user-bar bypasses
  const anonCatalog = await routerV1.fetch(
    anonJar.request("https://app.example.com/catalog/travel")
  );
  assert.equal(anonCatalog.status, 200);
  assert.equal(anonCatalog.headers.get("x-remix-cache"), "MISS");
  assert.equal(anonCatalog.headers.get("set-cookie"), null);
  const anonCatalogHtml = await anonCatalog.text();
  assert.match(anonCatalogHtml, /Public Catalog\(en\) travel=\$18 #1/);
  await wait.flush();

  const anonDash = await routerV1.fetch(
    anonJar.request("https://app.example.com/dashboard")
  );
  assert.equal(anonDash.status, 302);

  const anonBar = await routerV1.fetch(
    anonJar.request("https://app.example.com/frames/user-bar", {
      headers: { "x-remix-frame": "true", "x-remix-target": "user-bar" },
    })
  );
  assert.equal(anonBar.headers.get("x-remix-cache"), "BYPASS");
  const anonBarNonce = extractCspNonce(anonBar);
  const anonBarHtml = await anonBar.text();
  assert.match(anonBarHtml, /Guest: Sign in/);
  assert.equal(anonBarHtml.includes(sentinel.text), false);
  assert.ok(extractTagNonces(anonBarHtml).every((n) => n === anonBarNonce));

  // Phase 2: Simulated Login for Alice (en) and Bob (zh)
  const aliceLogin = await routerV1.fetch(
    aliceJar.request("https://app.example.com/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ userId: "alice", name: "Alice" }),
    })
  );
  assert.equal(aliceLogin.status, 303);
  aliceJar.absorb(aliceLogin);
  assert.ok(aliceJar.get("sid"));

  const bobLogin = await routerV1.fetch(
    bobJar.request("https://app.example.com/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ userId: "bob", name: "Bob" }),
    })
  );
  assert.equal(bobLogin.status, 303);
  bobJar.absorb(bobLogin);
  assert.ok(bobJar.get("sid"));

  // Logged-in Alice hits the EXACT SAME public catalog L1-HIT warmed by Anonymous (0 re-renders!)
  const aliceCatalog = await routerV1.fetch(
    aliceJar.request("https://app.example.com/catalog/travel")
  );
  assert.equal(aliceCatalog.headers.get("x-remix-cache"), "L1-HIT");
  assert.match(
    await aliceCatalog.text(),
    /Public Catalog\(en\) travel=\$18 #1/
  );
  assert.equal(catalogShellRenders, 1);

  // Alice & Bob each warm their own isolated private `/dashboard` + `/frames/user-bar` (zero Set-Cookie on GET!)
  const aliceDash1 = await routerV1.fetch(
    aliceJar.request("https://app.example.com/dashboard")
  );
  assert.equal(aliceDash1.headers.get("x-remix-cache"), "MISS");
  assert.equal(aliceDash1.headers.get("set-cookie"), null);
  const aliceDashNonce1 = extractCspNonce(aliceDash1);
  const aliceDashHtml1 = await aliceDash1.text();
  assert.match(aliceDashHtml1, /Dashboard\[Alice\|en\] travel=\$18 saved=\[\]/);
  assert.ok(
    extractTagNonces(aliceDashHtml1).every((n) => n === aliceDashNonce1)
  );
  await wait.flush();

  const aliceDash2 = await routerV1.fetch(
    aliceJar.request("https://app.example.com/dashboard")
  );
  assert.equal(aliceDash2.headers.get("x-remix-cache"), "L1-HIT");
  const aliceDashNonce2 = extractCspNonce(aliceDash2);
  assert.notEqual(aliceDashNonce2, aliceDashNonce1);
  await aliceDash2.text();

  const bobDash1 = await routerV1.fetch(
    bobJar.request("https://app.example.com/dashboard")
  );
  assert.equal(bobDash1.headers.get("x-remix-cache"), "MISS");
  assert.equal(bobDash1.headers.get("content-language"), "zh");
  const bobDashHtml1 = await bobDash1.text();
  assert.match(bobDashHtml1, /Dashboard\[Bob\|zh\] travel=\$18 saved=\[\]/);
  await wait.flush();

  // Shared `loadSharedPrice("travel")` STILL executed only ONCE across Anonymous + Alice + Bob!
  assert.equal(sharedDataReads, 1);

  // Fail-closed test: Public `/mixed-blocking` embedding blocking private `<Frame name="user-bar">`
  // MUST NOT cache Alice's HTML into public L1/L2 — Bob MUST see Bob's header, never Alice's!
  const mixedAlice = await routerV1.fetch(
    aliceJar.request("https://app.example.com/mixed-blocking")
  );
  const mixedAliceNonce = extractCspNonce(mixedAlice);
  const mixedAliceHtml = await mixedAlice.text();
  assert.match(mixedAliceHtml, /Hi Alice \(0 saved/);
  assert.equal(mixedAliceHtml.includes(sentinel.text), false);
  assert.ok(
    extractTagNonces(mixedAliceHtml).every((n) => n === mixedAliceNonce)
  );
  await wait.flush();

  const mixedBob = await routerV1.fetch(
    bobJar.request("https://app.example.com/mixed-blocking")
  );
  assert.equal(mixedBob.headers.get("x-remix-cache"), "MISS");
  const mixedBobHtml = await mixedBob.text();
  assert.match(mixedBobHtml, /Hi Bob \(0 saved/);
  assert.equal(mixedBobHtml.includes("Alice"), false);
  assert.equal(blockingMixedRenders, 2);
  await wait.flush();

  // Phase 3: Alice mutates (`POST /account/save`) -> 303 with rotated `__rc_ep` -> instant RYOW!
  const aliceSave = await routerV1.fetch(
    aliceJar.request("https://app.example.com/account/save", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sku: "travel" }),
    })
  );
  assert.equal(aliceSave.status, 303);
  aliceJar.absorb(aliceSave);
  const aliceEpochCookie = aliceJar.get("__rc_ep");
  assert.ok(
    aliceEpochCookie,
    "303 redirect must carry rotated __rc_ep cookie!"
  );

  const aliceDashAfterSave = await routerV1.fetch(
    aliceJar.request("https://app.example.com/dashboard")
  );
  assert.equal(aliceDashAfterSave.headers.get("x-remix-cache"), "MISS");
  assert.match(
    await aliceDashAfterSave.text(),
    /Dashboard\[Alice\|en\] travel=\$18 saved=\[travel\]/
  );
  await wait.flush();

  // Bob's private dashboard is completely untouched by Alice's epoch bump (`L1-HIT`)!
  const bobDashStillHit = await routerV1.fetch(
    bobJar.request("https://app.example.com/dashboard")
  );
  assert.equal(bobDashStillHit.headers.get("x-remix-cache"), "L1-HIT");
  assert.match(
    await bobDashStillHit.text(),
    /Dashboard\[Bob\|zh\] travel=\$18 saved=\[\]/
  );

  // Admin reprices shared `travel` ($18 -> $25): BOTH Alice AND Bob see $25 while keeping private saved lists!
  await routerV1.fetch(
    new Request("https://app.example.com/admin/reprice", { method: "POST" })
  );
  await wait.flush();

  const aliceAfterReprice = await routerV1.fetch(
    aliceJar.request("https://app.example.com/dashboard")
  );
  assert.equal(aliceAfterReprice.headers.get("x-remix-cache"), "MISS");
  assert.match(
    await aliceAfterReprice.text(),
    /Dashboard\[Alice\|en\] travel=\$25 saved=\[travel\]/
  );
  await wait.flush();

  const bobAfterReprice = await routerV1.fetch(
    bobJar.request("https://app.example.com/dashboard")
  );
  assert.equal(bobAfterReprice.headers.get("x-remix-cache"), "MISS");
  assert.match(
    await bobAfterReprice.text(),
    /Dashboard\[Bob\|zh\] travel=\$25 saved=\[\]/
  );
  await wait.flush();
  assert.equal(sharedDataReads, 2);

  // Phase 4: Zero-downtime secret rotation (`[SECRET_V2, SECRET_V1]`) accepts Alice's V1 cookie!
  const routerV2 = buildAuthRouter([SECRET_V2, SECRET_V1]);
  const aliceAfterRotation = await routerV2.fetch(
    aliceJar.request("https://app.example.com/dashboard")
  );
  assert.equal(aliceAfterRotation.status, 200);
  // Fresh isolate hits L2-HIT using Alice's rotated-secret-verified V1 `__rc_ep`!
  assert.equal(aliceAfterRotation.headers.get("x-remix-cache"), "L2-HIT");
  assert.match(
    await aliceAfterRotation.text(),
    /Dashboard\[Alice\|en\] travel=\$25 saved=\[travel\]/
  );

  // Cross-user cookie replay attack: Bob sends Alice's `__rc_ep` with Bob's `sid` -> FAIL-CLOSED (`BYPASS`)!
  const replayReq = new Request("https://app.example.com/dashboard", {
    headers: {
      cookie: `sid=${bobJar.get("sid")}; lang=zh; __rc_ep=${aliceEpochCookie}`,
    },
  });
  const replayRes = await routerV2.fetch(replayReq);
  assert.equal(replayRes.headers.get("x-remix-cache"), "BYPASS");
  const replayNonce = extractCspNonce(replayRes);
  const replayHtml = await replayRes.text();
  assert.match(replayHtml, /Dashboard\[Bob\|zh\]/);
  assert.equal(replayHtml.includes("Alice"), false);
  assert.equal(replayHtml.includes(sentinel.text), false);
  assert.ok(extractTagNonces(replayHtml).every((n) => n === replayNonce));

  // Tampered `__rc_ep` signature -> FAIL-CLOSED (`BYPASS`, zero sentinel leak)!
  const tamperedRes = await routerV2.fetch(
    new Request("https://app.example.com/dashboard", {
      headers: {
        cookie: `sid=${aliceJar.get("sid")}; __rc_ep=${aliceEpochCookie}TAMPERED`,
      },
    })
  );
  assert.equal(tamperedRes.headers.get("x-remix-cache"), "BYPASS");
  const tamperedHtml = await tamperedRes.text();
  assert.equal(tamperedHtml.includes(sentinel.text), false);

  // Logout: clears `sid` + `__rc_ep` (`Max-Age=0`), evicts L1, returns to anonymous state!
  const logoutRes = await routerV2.fetch(
    aliceJar.request("https://app.example.com/logout", { method: "POST" })
  );
  assert.equal(logoutRes.status, 303);
  aliceJar.absorb(logoutRes);
  assert.equal(aliceJar.get("sid"), undefined);
  assert.equal(aliceJar.get("__rc_ep"), undefined);

  const afterLogoutBar = await routerV2.fetch(
    aliceJar.request("https://app.example.com/frames/user-bar", {
      headers: { "x-remix-frame": "true", "x-remix-target": "user-bar" },
    })
  );
  assert.equal(afterLogoutBar.headers.get("x-remix-cache"), "BYPASS");
  assert.match(await afterLogoutBar.text(), /Guest: Sign in/);
  assert.ok(dashboardRenders >= 5);
  assert.ok(userBarRenders >= 3);
});

test("E2E Resilience Under CSP: SWR Refresh Updating Nonce Offsets, InvalidationFence Race, Leader Abort Self-Healing, Mid-Stream Error, Self-Targeting Frame + HEAD Coalesce, and Scoped Fetch Bubbling", async () => {
  resetTagManifest();
  resetDataCache();

  const CSP_SECRET = "resilience-csp-secret-at-least-32-chars!";
  const sentinel = deriveSecretCspSentinel(CSP_SECRET, "res-v1");
  let clockMs = Date.now();
  const mockR2 = createMockR2Bucket();
  const storage = createR2CacheStorage(mockR2.bucket, { prefix: "rc-res" });
  const sharedL2 = createMockCacheApi();
  const wait = createWaitUntilCollector();

  let newsRev = 1;
  let fencedDbRev = 1;
  let releaseSlowFence!: () => void;
  const slowFenceGate = new Promise<void>((r) => {
    releaseSlowFence = r;
  });
  let slowFenceEntered!: () => void;
  const slowFenceReady = new Promise<void>((r) => {
    slowFenceEntered = r;
  });

  let abortableAttempts = 0;
  let flakyRuns = 0;
  let selfDocRuns = 0;
  let selfPanelRuns = 0;
  let upstreamFetchCalls = 0;

  // Stub global fetch BEFORE `remixCache({ patchGlobalFetch: true })` so scoped-fetch intercepts it
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const urlStr =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    if (urlStr.startsWith("https://upstream.internal/")) {
      upstreamFetchCalls += 1;
      return new Response(
        JSON.stringify({ rev: upstreamFetchCalls, ok: true }),
        {
          status: 200,
          headers: { "content-type": "application/json" },
        }
      );
    }
    return origFetch(input, init);
  }) as typeof fetch;

  try {
    const router = createRouter({
      middleware: [
        csp({
          policy: ({ nonce }) => ({
            defaultSrc: ["'self'"],
            scriptSrc: ["'self'", `'nonce-${nonce}'`],
          }),
        }),
        remixCache({
          ctx: wait.ctx,
          buildVersion: "res-v1",
          sharedCache: sharedL2.cache,
          storage,
          patchGlobalFetch: true,
          nowMs: () => clockMs,
          csp: {
            secret: CSP_SECRET,
            middleware: { CspNonce, getCspNonce, inheritCspNonce },
          },
        }),
        render(),
      ],
    });

    // 1. SWR route whose v2 emits MORE `<script nonce>` tags than v1 (verifies updated `nonceOffsets`!)
    router.get("/news", {
      middleware: [
        cache({
          ttl: 10,
          swr: 60,
          storage: { ttl: 10, swr: 60, version: "news-v1" },
        }),
      ],
      handler(context) {
        const nonce = getCspNonce(context);
        const scripts =
          newsRev === 1
            ? [
                createElement("script", {
                  nonce,
                  innerHTML: unsafeHTML("window.__NEWS__=1;"),
                }),
              ]
            : [
                createElement("script", {
                  nonce,
                  innerHTML: unsafeHTML("window.__NEWS__=2;"),
                }),
                createElement("script", {
                  nonce,
                  innerHTML: unsafeHTML("window.__EXTRA__=true;"),
                }),
              ];
        return context.render(
          createElement(
            "html",
            undefined,
            createElement(
              "body",
              undefined,
              createElement("h1", undefined, `News rev=${newsRev}`),
              ...scripts
            )
          )
        );
      },
    });

    // 2. Slow render raced against concurrent mutation (`InvalidationFence`)
    router.get("/fenced", {
      middleware: [cache({ ttl: 300, tags: ["fenced:1"] })],
      async handler(context) {
        const snapshot = fencedDbRev;
        if (snapshot === 1) {
          slowFenceEntered();
          await slowFenceGate;
        }
        const nonce = getCspNonce(context);
        return context.render(
          createElement(
            "html",
            undefined,
            createElement(
              "body",
              undefined,
              createElement("p", undefined, `Fenced rev=${snapshot}`),
              createElement("script", {
                nonce,
                innerHTML: unsafeHTML(`window.__F__=${snapshot};`),
              })
            )
          )
        );
      },
    });
    router.post("/fenced/mutate", {
      async handler(context) {
        fencedDbRev = 2;
        await context.cache.invalidate({
          tags: ["fenced:1"],
          paths: ["/fenced"],
          mode: "purge",
        });
        return new Response("mutated");
      },
    });

    // 3. Leader abort self-healing under singleflight + CSP
    router.get("/abortable", {
      middleware: [cache({ ttl: 300 })],
      async handler(context) {
        abortableAttempts += 1;
        const attempt = abortableAttempts;
        await new Promise((r) => setTimeout(r, 25));
        const nonce = getCspNonce(context);
        return context.render(
          createElement(
            "html",
            undefined,
            createElement(
              "body",
              undefined,
              createElement("p", undefined, `Attempt #${attempt}`),
              createElement("script", {
                nonce,
                innerHTML: unsafeHTML(`window.__A__=${attempt};`),
              })
            )
          )
        );
      },
    });

    // 4. Mid-stream `markCacheStreamError()` in async `pull()` aborts cache commit without leaking sentinel
    router.get("/flaky-stream", {
      middleware: [cache({ ttl: 300 })],
      handler(context) {
        flakyRuns += 1;
        const run = flakyRuns;
        const nonce = getCspNonce(context);
        const enc = new TextEncoder();
        let step = 0;
        const stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (step === 0) {
              step = 1;
              controller.enqueue(
                enc.encode(
                  `<!doctype html><html><body><script nonce="${nonce}">`
                )
              );
              return;
            }
            markCacheStreamError();
            controller.enqueue(
              enc.encode(`window.__FLAKY__=${run};</script></body></html>`)
            );
            controller.close();
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      },
    });

    // 5. Self-targeting same-URL `_doc` vs `X-Remix-Target: panel` + `HEAD` coalescing
    router.get("/self-target", {
      middleware: [cache({ ttl: 300 })],
      async handler(context) {
        const target = context.request.headers.get("x-remix-target");
        await new Promise((r) => setTimeout(r, 15));
        const nonce = getCspNonce(context);
        if (target === "panel") {
          selfPanelRuns += 1;
          return context.render(
            createElement(
              "section",
              undefined,
              createElement("p", undefined, `Panel #${selfPanelRuns}`),
              createElement("script", {
                nonce,
                innerHTML: unsafeHTML("window.__PANEL__=1;"),
              })
            )
          );
        }
        selfDocRuns += 1;
        return context.render(
          createElement(
            "html",
            undefined,
            createElement(
              "body",
              undefined,
              createElement("h1", undefined, `FullDoc #${selfDocRuns}`),
              createElement("script", {
                nonce,
                innerHTML: unsafeHTML("window.__DOC__=1;"),
              })
            )
          )
        );
      },
    });

    // 6. Scoped `fetch()` (`patchGlobalFetch: true`) bubbling `revalidate` & `tags` onto HTML!
    router.get("/with-upstream", {
      middleware: [cache({ ttl: 600 })],
      async handler(context) {
        const res = await fetch("https://upstream.internal/quote", {
          revalidate: 30,
          tags: ["quote:live"],
        } as ScopedFetchInit);
        const data = (await res.json()) as { rev: number };
        assert.equal(context.get(CacheContextKey), context.cache);
        return context.render(
          createElement("p", undefined, `Quote rev=${data.rev}`)
        );
      },
    });
    router.post("/purge-quote", {
      async handler(context) {
        await context.cache.invalidate({ tags: ["quote:live"], mode: "purge" });
        return new Response("ok");
      },
    });

    // ── Execute 1: SWR + CSP offset count growth ──
    const news1 = await router.fetch(
      new Request("https://res.example.com/news")
    );
    assert.equal(news1.headers.get("x-remix-cache"), "MISS");
    const n1 = extractCspNonce(news1);
    const newsHtml1 = await news1.text();
    assert.match(newsHtml1, /News rev=1/);
    assert.ok(extractTagNonces(newsHtml1).every((v) => v === n1));
    await wait.flush();

    // Advance past 10s fresh window into 60s SWR window, bump newsRev=2
    clockMs += 15_000;
    newsRev = 2;
    const newsStale = await router.fetch(
      new Request("https://res.example.com/news")
    );
    assert.equal(newsStale.headers.get("x-remix-cache"), "L1-STALE");
    const nStale = extractCspNonce(newsStale);
    assert.notEqual(nStale, n1);
    const newsStaleHtml = await newsStale.text();
    assert.match(newsStaleHtml, /News rev=1/);
    assert.ok(extractTagNonces(newsStaleHtml).every((v) => v === nStale));
    await wait.flush();

    // Next request gets refreshed rev=2 with BOTH script tags patched to nRefreshed!
    const newsRefreshed = await router.fetch(
      new Request("https://res.example.com/news")
    );
    assert.equal(newsRefreshed.headers.get("x-remix-cache"), "L1-HIT");
    const nRefreshed = extractCspNonce(newsRefreshed);
    const newsRefreshedHtml = await newsRefreshed.text();
    assert.match(newsRefreshedHtml, /News rev=2/);
    assert.equal(newsRefreshedHtml.includes(sentinel.text), false);
    const refreshedNonces = extractTagNonces(newsRefreshedHtml);
    assert.ok(refreshedNonces.length >= 2);
    assert.ok(refreshedNonces.every((v) => v === nRefreshed));

    // ── Execute 2: InvalidationFence race ──
    const slowPromise = router.fetch(
      new Request("https://res.example.com/fenced")
    );
    await slowFenceReady;
    clockMs += 5;
    await router.fetch(
      new Request("https://res.example.com/fenced/mutate", { method: "POST" })
    );
    releaseSlowFence();
    const slowRes = await slowPromise;
    const slowNonce = extractCspNonce(slowRes);
    const slowHtml = await slowRes.text();
    assert.match(slowHtml, /Fenced rev=1/);
    assert.equal(slowHtml.includes(sentinel.text), false);
    assert.ok(extractTagNonces(slowHtml).every((v) => v === slowNonce));
    await wait.flush();

    // Stale rev=1 MUST NOT have poisoned L1/L2 -> next GET renders rev=2!
    const afterFence = await router.fetch(
      new Request("https://res.example.com/fenced")
    );
    assert.equal(afterFence.headers.get("x-remix-cache"), "MISS");
    assert.match(await afterFence.text(), /Fenced rev=2/);
    await wait.flush();

    // ── Execute 3: Leader Abort self-healing with CSP ──
    const leaderAc = new AbortController();
    const pLeader = router.fetch(
      new Request("https://res.example.com/abortable", {
        signal: leaderAc.signal,
      })
    );
    const pF1 = router.fetch(new Request("https://res.example.com/abortable"));
    const pF2 = router.fetch(new Request("https://res.example.com/abortable"));
    setTimeout(() => leaderAc.abort(), 8);

    const [resLeader, resF1, resF2] = await Promise.all([
      pLeader.catch(() => null),
      pF1,
      pF2,
    ]);
    await resLeader?.text().catch(() => {});
    const nf1 = extractCspNonce(resF1);
    const nf2 = extractCspNonce(resF2);
    assert.notEqual(nf1, nf2);
    const [hf1, hf2] = await Promise.all([resF1.text(), resF2.text()]);
    await wait.flush();
    assert.equal(hf1.includes(sentinel.text), false);
    assert.equal(hf2.includes(sentinel.text), false);
    assert.ok(extractTagNonces(hf1).every((v) => v === nf1));
    assert.ok(extractTagNonces(hf2).every((v) => v === nf2));

    // ── Execute 4: Mid-stream `markCacheStreamError()` never caches broken page & never leaks sentinel ──
    const fl1 = await router.fetch(
      new Request("https://res.example.com/flaky-stream")
    );
    const flN1 = extractCspNonce(fl1);
    const flHtml1 = await fl1.text();
    await wait.flush();
    assert.match(flHtml1, /window\.__FLAKY__=1/);
    assert.equal(flHtml1.includes(sentinel.text), false);
    assert.deepEqual(extractTagNonces(flHtml1), [flN1]);

    const fl2 = await router.fetch(
      new Request("https://res.example.com/flaky-stream")
    );
    assert.equal(fl2.headers.get("x-remix-cache"), "MISS");
    assert.match(await fl2.text(), /window\.__FLAKY__=2/);
    await wait.flush();

    // ── Execute 5: Same-URL `_doc` vs `X-Remix-Target: panel` isolation + `HEAD` coalescing ──
    const [docRes, headRes] = await Promise.all([
      router.fetch(new Request("https://res.example.com/self-target")),
      router.fetch(
        new Request("https://res.example.com/self-target", { method: "HEAD" })
      ),
    ]);
    assert.equal(docRes.headers.get("x-remix-cache"), "MISS");
    assert.equal(headRes.headers.get("x-remix-cache"), "COALESCED");
    assert.equal(await headRes.text(), "");
    assert.match(docRes.headers.get("vary") ?? "", /X-Remix-Target/);
    assert.match(await docRes.text(), /FullDoc #1/);
    assert.equal(selfDocRuns, 1);
    await wait.flush();

    const panelRes = await router.fetch(
      new Request("https://res.example.com/self-target", {
        headers: { "x-remix-frame": "true", "x-remix-target": "panel" },
      })
    );
    assert.equal(panelRes.headers.get("x-remix-cache"), "MISS");
    assert.match(panelRes.headers.get("vary") ?? "", /X-Remix-Target/);
    const panelHtml = await panelRes.text();
    assert.match(panelHtml, /Panel #1/);
    assert.equal(panelHtml.includes("FullDoc"), false);
    await wait.flush();

    // ── Execute 6: Scoped `fetch()` bubbles `tags` & `revalidate` onto enclosing HTML! ──
    const up1 = await router.fetch(
      new Request("https://res.example.com/with-upstream")
    );
    assert.match(await up1.text(), /Quote rev=1/);
    await wait.flush();

    const up2 = await router.fetch(
      new Request("https://res.example.com/with-upstream")
    );
    assert.equal(up2.headers.get("x-remix-cache"), "L1-HIT");
    await up2.text();

    // Purging `"quote:live"` invalidates BOTH scoped fetch AND outer HTML route!
    await router.fetch(
      new Request("https://res.example.com/purge-quote", { method: "POST" })
    );
    await wait.flush();

    const up3 = await router.fetch(
      new Request("https://res.example.com/with-upstream")
    );
    assert.equal(up3.headers.get("x-remix-cache"), "MISS");
    assert.match(await up3.text(), /Quote rev=2/);
    await wait.flush();
  } finally {
    globalThis.fetch = origFetch;
    uninstallScopedFetchGate();
  }
});
