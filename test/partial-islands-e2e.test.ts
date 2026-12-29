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

import {
  createAlchemyScopeEpochBinding,
  withAlchemyRemixCache,
} from "../src/alchemy.ts";
import { withCfRemixCache } from "../src/cf.ts";
import { createWranglerCacheConfig } from "../src/cloudflare-config.ts";
import {
  createCloudflareEntrypoints,
  createRemixCacheMiddleware,
  createScopeEpochClient,
  createScopeEpochDurableObject,
  createTenantEpochClient,
  createTenantEpochDurableObject,
  formatCompositeScopeEpoch,
  SCOPE_EPOCH_WILDCARD_CHANNEL,
  servePprHtml,
} from "../src/cloudflare.ts";
import { createI18nRouter } from "../src/i18n.ts";
import {
  cache,
  cachedLoader,
  createCookieEpochManager,
  createR2CacheStorage,
  getVerifiedScope,
  markOriginBypassRequest,
  remixCache,
  resetDataCache,
  resetTagManifest,
  runWithCacheContext,
} from "../src/index.ts";
import {
  createMockCacheApi,
  createMockDurableObjectBase,
  createMockR2Bucket,
  createMockScopeEpochNamespace,
  createMockTenantEpochNamespace,
  createMockWorkersCacheRuntime,
  createWaitUntilCollector,
} from "../src/testing.ts";
import { remixCacheVite } from "../src/vite.ts";

class SessionCookieJar {
  private readonly jar = new Map<string, string>();

  absorb(res: Response): void {
    const list =
      typeof res.headers.getSetCookie === "function"
        ? res.headers.getSetCookie()
        : res.headers.has("set-cookie")
          ? [res.headers.get("set-cookie")!]
          : [];
    for (const raw of list) {
      const [pair = "", ...attrs] = raw.split(";");
      const eq = pair.indexOf("=");
      if (eq === -1) continue;
      const k = pair.slice(0, eq).trim();
      const v = pair.slice(eq + 1).trim();
      const cleared = attrs.some((a) => {
        const low = a.trim().toLowerCase();
        return low === "max-age=0" || low.startsWith("max-age=-");
      });
      if (cleared || v === "") this.jar.delete(k);
      else this.jar.set(k, v);
    }
  }

  set(k: string, v: string): void {
    this.jar.set(k, v);
  }

  get(k: string): string | undefined {
    return this.jar.get(k);
  }

  request(url: string, init: RequestInit = {}): Request {
    const headers = new Headers(init.headers);
    const serialized = [...this.jar.entries()]
      .map(([k, v]) => `${k}=${v}`)
      .join("; ");
    if (serialized && !headers.has("cookie")) {
      headers.set("cookie", serialized);
    }
    return new Request(url, { ...init, headers });
  }
}

function readCookie(req: Request, name: string): string | null {
  const raw = req.headers.get("cookie") ?? "";
  for (const part of raw.split(";")) {
    const idx = part.indexOf("=");
    if (idx !== -1 && part.slice(0, idx).trim() === name) {
      return part.slice(idx + 1).trim();
    }
  }
  return null;
}

function extractCspNonce(res: Response): string {
  const h = res.headers.get("content-security-policy") ?? "";
  const m = /'nonce-([^']+)'/.exec(h);
  assert.ok(m?.[1], `Expected CSP nonce in header, got: ${h}`);
  return m[1];
}

function extractTagNonces(html: string): string[] {
  return [...html.matchAll(/<(?:script|style)\b[^>]*\bnonce="([^"]+)"/g)].map(
    (m) => m[1]!
  );
}

test("Partial Island Re-Rendering E2E: Multi-Domain + i18n + Login State + Shared Keyed Data vs Per-User Isolation + Targeted Island Invalidation + varyByTopFrameSrc", async () => {
  resetTagManifest();
  resetDataCache();

  const EPOCH_SECRET = "island-epoch-secret-at-least-32-chars!!";
  const CSP_SECRET = "island-csp-secret-at-least-32-chars-ok!";

  const mockR2 = createMockR2Bucket();
  const storage = createR2CacheStorage(mockR2.bucket, { prefix: "rc-islands" });
  const sharedL2 = createMockCacheApi();
  const wait = createWaitUntilCollector();

  // Shared keyed spot-price & reviews stores (shared across domains, locales, anonymous & logged-in users!)
  let spotPriceUsd = 18;
  let spotDbReads = 0;
  let reviewsText = { en: "4.9/5 (120 verified)", zh: "4.9分 (120条评价)" };
  let reviewsDbReads = 0;

  const loadSpotPrice = cachedLoader(
    {
      name: "shared-spot-price",
      key: (sku: string) => sku,
      life: "minutes",
      tags: (sku: string) => [`ticker:${sku}`],
    },
    async (sku: string) => {
      spotDbReads += 1;
      return { sku, usd: spotPriceUsd };
    }
  );

  const loadReviews = cachedLoader(
    {
      name: "shared-reviews",
      key: (sku: string) => sku,
      life: "hours",
      tags: (sku: string) => [`reviews:${sku}`],
    },
    async (sku: string) => {
      reviewsDbReads += 1;
      return { sku, summary: { ...reviewsText } };
    }
  );

  // Per-user private watchlist store (strictly isolated per logged-in user!)
  const sessions = new Map<string, { userId: string; name: string }>([
    ["sid_alice", { userId: "alice", name: "Alice" }],
    ["sid_bob", { userId: "bob", name: "Bob" }],
  ]);
  const watchlistNotes = new Map<string, string>([
    ["alice:travel", "Draft order"],
    ["bob:travel", "样品已寄出"],
  ]);

  const multiDomainI18n = createI18nRouter({
    locales: ["en", "zh"] as const,
    defaultLocale: "en",
    strategy: "prefix-except-default",
    domains: {
      "www.market.example": "en",
      "cn.market.example": "zh",
    },
  });

  const epoch = createCookieEpochManager({
    secret: EPOCH_SECRET,
    cookieName: "__rc_ep",
    resolveSubject: (req) => {
      const sid = readCookie(req, "sid");
      return sid ? (sessions.get(sid)?.userId ?? null) : null;
    },
  });

  const counts = {
    outerShell: 0,
    tickerIsland: 0,
    reviewsIsland: 0,
    navIsland: 0,
    watchlistIsland: 0,
  };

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
        buildVersion: "islands-v1",
        sharedCache: sharedL2.cache,
        storage,
        epoch,
        i18n: multiDomainI18n,
        csp: {
          secret: CSP_SECRET,
          middleware: { CspNonce, getCspNonce, inheritCspNonce },
        },
      }),
      render(),
    ],
  });

  // Outer public page composing 3 public blocking islands (`nav`, `ticker`, `reviews`)
  // + placeholder for lazy per-user `watchlist` island (loaded via browser partial frame fetch)
  const renderOuterItem = (context: any) => {
    counts.outerShell += 1;
    const host = new URL(context.request.url).hostname;
    const loc = (context.cache.locale ?? "en") as "en" | "zh";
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
            `Shell[${host}|${loc}] ${context.params.sku} #${counts.outerShell}`
          ),
          createElement(Frame, { name: "nav", src: "/frames/nav" }),
          createElement(Frame, {
            name: "ticker",
            src: `/frames/ticker/${context.params.sku}`,
          }),
          createElement(Frame, {
            name: "reviews",
            src: `/frames/reviews/${context.params.sku}`,
          }),
          createElement("script", {
            nonce,
            innerHTML: unsafeHTML("window.__OUTER_SHELL__=1;"),
          })
        )
      )
    );
  };

  router.get("/items/:sku", {
    middleware: [
      cache({
        allowPublicCookies: true,
        ttl: 600,
        swr: 1200,
        storage: { ttl: 3600, version: "shell-v1" },
      }),
    ],
    handler: (ctx) => renderOuterItem(ctx),
  });
  router.get("/zh/items/:sku", {
    middleware: [
      cache({
        allowPublicCookies: true,
        ttl: 600,
        swr: 1200,
        storage: { ttl: 3600, version: "shell-v1" },
      }),
    ],
    handler: (ctx) => renderOuterItem(ctx),
  });

  // Island 1: Parent-URL-aware navigation island (`varyByTopFrameSrc: true`)
  router.get("/frames/nav", {
    middleware: [
      cache({ ttl: 3600, varyByTopFrameSrc: true, allowPublicCookies: true }),
    ],
    handler(context) {
      counts.navIsland += 1;
      const host = new URL(context.request.url).hostname;
      const loc = (context.cache.locale ?? "en") as "en" | "zh";
      const topSrc =
        context.request.headers.get("x-remix-top-frame-src") ?? "/";
      const topPath = new URL(topSrc, context.request.url).pathname;
      const nonce = getCspNonce(context);
      return context.render(
        createElement(
          "nav",
          undefined,
          `Nav[${host}|${loc}|active=${topPath}] #${counts.navIsland}`,
          createElement("script", {
            nonce,
            innerHTML: unsafeHTML("window.__NAV__=1;"),
          })
        )
      );
    },
  });

  // Island 2: Short-TTL spot price ticker island (reads shared `loadSpotPrice`)
  router.get("/frames/ticker/:sku", {
    middleware: [cache({ ttl: 60, swr: 120, allowPublicCookies: true })],
    async handler(context) {
      counts.tickerIsland += 1;
      const loc = (context.cache.locale ?? "en") as "en" | "zh";
      const spot = await loadSpotPrice(context.params.sku);
      const nonce = getCspNonce(context);
      return context.render(
        createElement(
          "aside",
          undefined,
          loc === "zh"
            ? `现货(${spot.sku}): $${spot.usd} #${counts.tickerIsland}`
            : `Spot(${spot.sku}): $${spot.usd} #${counts.tickerIsland}`,
          createElement("script", {
            nonce,
            innerHTML: unsafeHTML("window.__TICKER__=1;"),
          })
        )
      );
    },
  });

  // Island 3: Long-TTL reviews island (reads shared `loadReviews`, isolated tag `reviews:<sku>`)
  router.get("/frames/reviews/:sku", {
    middleware: [cache({ ttl: 3600, allowPublicCookies: true })],
    async handler(context) {
      counts.reviewsIsland += 1;
      const loc = (context.cache.locale ?? "en") as "en" | "zh";
      const rev = await loadReviews(context.params.sku);
      const nonce = getCspNonce(context);
      return context.render(
        createElement(
          "section",
          undefined,
          `Reviews(${loc}): ${rev.summary[loc]} #${counts.reviewsIsland}`,
          createElement("script", {
            nonce,
            innerHTML: unsafeHTML("window.__REVIEWS__=1;"),
          })
        )
      );
    },
  });

  // Island 4: Per-user PRIVATE lazy partial island combining private user notes + shared spot price!
  router.get("/frames/watchlist/:sku", {
    middleware: [cache({ scope: "private", ttl: 300 })],
    async handler(context) {
      counts.watchlistIsland += 1;
      const host = new URL(context.request.url).hostname;
      const loc = (context.cache.locale ?? "en") as "en" | "zh";
      const spot = await loadSpotPrice(context.params.sku);
      const sid = readCookie(context.request, "sid");
      const user = sid ? sessions.get(sid) : null;
      const nonce = getCspNonce(context);
      if (!user) {
        context.cache.noStore();
        return context.render(
          createElement(
            "div",
            undefined,
            `Guest[${host}|${loc}] Sign in | Spot=$${spot.usd}`,
            createElement("script", {
              nonce,
              innerHTML: unsafeHTML("window.__WL_ANON__=1;"),
            })
          )
        );
      }
      const note =
        watchlistNotes.get(`${user.userId}:${context.params.sku}`) ?? "none";
      return context.render(
        createElement(
          "div",
          undefined,
          `WL[${user.name}|${host}|${loc}] note=${note} | Spot=$${spot.usd} #${counts.watchlistIsland}`,
          createElement("script", {
            nonce,
            innerHTML: unsafeHTML(
              `window.__WL_USER__=${JSON.stringify(user.userId)};`
            ),
          })
        )
      );
    },
  });

  // Mutations: (a) private user note update, (b) shared spot price update (ticker-only invalidation!)
  router.post("/api/watchlist/:sku", {
    async handler(context) {
      const sid = readCookie(context.request, "sid");
      const user = sid ? sessions.get(sid) : null;
      assert.ok(user);
      const { note } = (await context.request.json()) as { note: string };
      watchlistNotes.set(`${user.userId}:${context.params.sku}`, note);
      await context.cache.invalidate({ bumpEpoch: true });
      return new Response(JSON.stringify({ ok: true }), {
        headers: { "content-type": "application/json" },
      });
    },
  });

  router.post("/admin/spot/:sku", {
    async handler(context) {
      const { usd } = (await context.request.json()) as { usd: number };
      spotPriceUsd = usd;
      await context.cache.invalidate({
        tags: [`ticker:${context.params.sku}`],
        mode: "purge",
      });
      return new Response("ok");
    },
  });

  // ── 1. Warm outer page + all 3 public islands on `www.market.example` (EN), `www.market.example/zh/...` (ZH), and `cn.market.example` (ZH) ──
  const wwwEn = await router.fetch(
    new Request("https://www.market.example/items/travel")
  );
  const wwwEnNonce = extractCspNonce(wwwEn);
  const wwwEnHtml = await wwwEn.text();
  await wait.flush();
  assert.match(wwwEnHtml, /Shell\[www\.market\.example\|en\] travel #1/);
  assert.match(
    wwwEnHtml,
    /Nav\[www\.market\.example\|en\|active=\/items\/travel\] #1/
  );
  assert.match(wwwEnHtml, /Spot\(travel\): \$18 #1/);
  assert.match(wwwEnHtml, /Reviews\(en\): 4\.9\/5 \(120 verified\) #1/);
  assert.ok(extractTagNonces(wwwEnHtml).every((n) => n === wwwEnNonce));

  const wwwZh = await router.fetch(
    new Request("https://www.market.example/zh/items/travel")
  );
  const wwwZhHtml = await wwwZh.text();
  await wait.flush();
  assert.match(wwwZhHtml, /Shell\[www\.market\.example\|zh\] travel #2/);
  assert.match(
    wwwZhHtml,
    /Nav\[www\.market\.example\|zh\|active=\/zh\/items\/travel\] #2/
  );
  assert.match(wwwZhHtml, /现货\(travel\): \$18 #2/);
  assert.match(wwwZhHtml, /Reviews\(zh\): 4\.9分 \(120条评价\) #2/);

  const cnZh = await router.fetch(
    new Request("https://cn.market.example/items/travel")
  );
  const cnZhHtml = await cnZh.text();
  await wait.flush();
  assert.match(cnZhHtml, /Shell\[cn\.market\.example\|zh\] travel #3/);
  assert.match(
    cnZhHtml,
    /Nav\[cn\.market\.example\|zh\|active=\/items\/travel\] #3/
  );
  assert.match(cnZhHtml, /现货\(travel\): \$18 #3/);
  assert.match(cnZhHtml, /Reviews\(zh\): 4\.9分 \(120条评价\) #3/);

  // Shared keyed loaders hit DB ONLY ONCE across all 3 domains/locales!
  assert.equal(spotDbReads, 1);
  assert.equal(reviewsDbReads, 1);

  // ── 2. `varyByTopFrameSrc: true` nav island partitions `/items/travel` vs `/items/sketch` on same host! ──
  const navTravelHit = await router.fetch(
    new Request("https://www.market.example/frames/nav", {
      headers: {
        "x-remix-frame": "true",
        "x-remix-target": "nav",
        "x-remix-top-frame-src": "https://www.market.example/items/travel",
      },
    })
  );
  assert.equal(navTravelHit.headers.get("x-remix-cache"), "L1-HIT");
  assert.match(await navTravelHit.text(), /active=\/items\/travel\] #1/);

  const navSketchMiss = await router.fetch(
    new Request("https://www.market.example/frames/nav", {
      headers: {
        "x-remix-frame": "true",
        "x-remix-target": "nav",
        "x-remix-top-frame-src": "https://www.market.example/items/sketch",
      },
    })
  );
  assert.equal(navSketchMiss.headers.get("x-remix-cache"), "MISS");
  assert.match(await navSketchMiss.text(), /active=\/items\/sketch\] #4/);
  await wait.flush();

  // ── 3. Per-user private partial island (`/frames/watchlist/travel`) across Anonymous, Alice (www/en), Bob (cn/zh) ──
  const aliceJar = new SessionCookieJar();
  aliceJar.set("sid", "sid_alice");
  const bobJar = new SessionCookieJar();
  bobJar.set("sid", "sid_bob");

  const anonWl = await router.fetch(
    new Request("https://www.market.example/frames/watchlist/travel", {
      headers: { "x-remix-frame": "true", "x-remix-target": "watchlist" },
    })
  );
  assert.equal(anonWl.headers.get("x-remix-cache"), "BYPASS");
  assert.match(
    await anonWl.text(),
    /Guest\[www\.market\.example\|en\] Sign in \| Spot=\$18/
  );

  const aliceWl1 = await router.fetch(
    aliceJar.request("https://www.market.example/frames/watchlist/travel", {
      headers: { "x-remix-frame": "true", "x-remix-target": "watchlist" },
    })
  );
  assert.equal(aliceWl1.headers.get("x-remix-cache"), "MISS");
  const aliceWlN1 = extractCspNonce(aliceWl1);
  const aliceWlHtml1 = await aliceWl1.text();
  assert.match(
    aliceWlHtml1,
    /WL\[Alice\|www\.market\.example\|en\] note=Draft order \| Spot=\$18/
  );
  assert.ok(extractTagNonces(aliceWlHtml1).every((n) => n === aliceWlN1));
  await wait.flush();

  const bobWl1 = await router.fetch(
    bobJar.request("https://cn.market.example/frames/watchlist/travel", {
      headers: { "x-remix-frame": "true", "x-remix-target": "watchlist" },
    })
  );
  assert.equal(bobWl1.headers.get("x-remix-cache"), "MISS");
  assert.match(
    await bobWl1.text(),
    /WL\[Bob\|cn\.market\.example\|zh\] note=样品已寄出 \| Spot=\$18/
  );
  await wait.flush();

  // Shared `loadSpotPrice("travel")` STILL executed only ONCE across Anonymous + Alice + Bob + all domains!
  assert.equal(spotDbReads, 1);

  // ── 4. Alice edits ONLY her private watchlist note -> ONLY Alice's partial island re-renders! ──
  const aliceEdit = await router.fetch(
    aliceJar.request("https://www.market.example/api/watchlist/travel", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ note: "Order confirmed" }),
    })
  );
  aliceJar.absorb(aliceEdit);
  assert.ok(aliceJar.get("__rc_ep"));
  await aliceEdit.text();

  const aliceWl2 = await router.fetch(
    aliceJar.request("https://www.market.example/frames/watchlist/travel", {
      headers: { "x-remix-frame": "true", "x-remix-target": "watchlist" },
    })
  );
  assert.equal(aliceWl2.headers.get("x-remix-cache"), "MISS");
  assert.match(
    await aliceWl2.text(),
    /WL\[Alice\|www\.market\.example\|en\] note=Order confirmed \| Spot=\$18/
  );
  await wait.flush();

  // Bob's private island, public outer shell, ticker, reviews, AND shared data ALL stay warm (`L1-HIT`, 0 DB reads)!
  const bobWlHit = await router.fetch(
    bobJar.request("https://cn.market.example/frames/watchlist/travel", {
      headers: { "x-remix-frame": "true", "x-remix-target": "watchlist" },
    })
  );
  assert.equal(bobWlHit.headers.get("x-remix-cache"), "L1-HIT");
  assert.match(
    await bobWlHit.text(),
    /WL\[Bob\|cn\.market\.example\|zh\] note=样品已寄出/
  );

  const outerStillHit = await router.fetch(
    new Request("https://www.market.example/items/travel")
  );
  assert.equal(outerStillHit.headers.get("x-remix-cache"), "L1-HIT");
  await outerStillHit.text();
  assert.equal(spotDbReads, 1);

  // ── 5. Shared spot price changes ($18 -> $29): ONLY `ticker` + dependent shells/watchlists re-render;
  //       sibling `reviews` AND `nav` islands stay 100% WARM (`L1-HIT`, 0 re-renders!!)! ──
  const reviewsBeforeSpot = counts.reviewsIsland;
  const navBeforeSpot = counts.navIsland;

  await router.fetch(
    new Request("https://www.market.example/admin/spot/travel", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ usd: 29 }),
    })
  );
  await wait.flush();

  // Outer page re-renders with updated `$29` ticker, REUSING cached `reviews` and `nav` islands!
  const wwwEnAfterSpot = await router.fetch(
    new Request("https://www.market.example/items/travel")
  );
  assert.equal(wwwEnAfterSpot.headers.get("x-remix-cache"), "MISS");
  const wwwEnAfterHtml = await wwwEnAfterSpot.text();
  await wait.flush();
  assert.match(wwwEnAfterHtml, /Spot\(travel\): \$29/);
  assert.match(wwwEnAfterHtml, /Reviews\(en\): 4\.9\/5 \(120 verified\) #1/);
  assert.equal(
    counts.reviewsIsland,
    reviewsBeforeSpot,
    "Sibling `reviews` island must NOT re-render when only `ticker:travel` was invalidated!"
  );
  assert.equal(
    counts.navIsland,
    navBeforeSpot,
    "Sibling `nav` island must NOT re-render when only `ticker:travel` was invalidated!"
  );

  // Partial reload of `cn.market.example` ticker island updates to `$29` in Chinese!
  const cnTickerAfter = await router.fetch(
    new Request("https://cn.market.example/frames/ticker/travel", {
      headers: { "x-remix-frame": "true", "x-remix-target": "ticker" },
    })
  );
  assert.equal(cnTickerAfter.headers.get("x-remix-cache"), "MISS");
  assert.match(await cnTickerAfter.text(), /现货\(travel\): \$29/);
  await wait.flush();

  // BOTH Alice's (EN/www) AND Bob's (ZH/cn) private watchlist islands automatically refresh `$29`
  // while keeping their private notes & strict user isolation intact!
  const aliceWlAfterSpot = await router.fetch(
    aliceJar.request("https://www.market.example/frames/watchlist/travel", {
      headers: { "x-remix-frame": "true", "x-remix-target": "watchlist" },
    })
  );
  assert.equal(aliceWlAfterSpot.headers.get("x-remix-cache"), "MISS");
  assert.match(
    await aliceWlAfterSpot.text(),
    /WL\[Alice\|www\.market\.example\|en\] note=Order confirmed \| Spot=\$29/
  );
  await wait.flush();

  const bobWlAfterSpot = await router.fetch(
    bobJar.request("https://cn.market.example/frames/watchlist/travel", {
      headers: { "x-remix-frame": "true", "x-remix-target": "watchlist" },
    })
  );
  assert.equal(bobWlAfterSpot.headers.get("x-remix-cache"), "MISS");
  assert.match(
    await bobWlAfterSpot.text(),
    /WL\[Bob\|cn\.market\.example\|zh\] note=样品已寄出 \| Spot=\$29/
  );
  await wait.flush();

  // Shared `loadSpotPrice` ran only TWICE total ($18 + $29); `loadReviews` STILL ran only ONCE!
  assert.equal(spotDbReads, 2);
  assert.equal(reviewsDbReads, 1);
});

test("Edge-Spliced PPR (`servePprHtml`) Partial Islands Under Concurrent Interleaved Multi-Domain + i18n + Logged-In Users + Shared Keyed Data", async () => {
  resetTagManifest();
  resetDataCache();

  const wait = createWaitUntilCollector();
  const sharedL2 = createMockCacheApi();
  const mockR2 = createMockR2Bucket();

  let sharedPricingReads = 0;
  const loadSharedPricing = cachedLoader(
    {
      name: "ppr-shared-pricing",
      key: (slug: string) => slug,
      life: "hours",
      tags: (slug: string) => [`ppr-price:${slug}`],
    },
    async (slug: string) => {
      sharedPricingReads += 1;
      await new Promise((r) => setTimeout(r, 8));
      return { slug, tierUsd: 49 };
    }
  );

  // Pre-built static shells per domain/locale using real Remix 3 `<!-- rmx:f:id -->` markers (served at 0 SSR cost)
  const staticShells: Record<string, string> = {
    "www.market.example":
      '<!doctype html><html lang="en"><body><h1>EN Static Shell</h1><div id="p"><!-- rmx:f:f1 --><span>Loading price...</span><!-- /rmx:f --></div><div id="u"><!-- rmx:f:f2 --><span>Loading account...</span><!-- /rmx:f --></div></body></html>',
    "cn.market.example":
      '<!doctype html><html lang="zh"><body><h1>中文静态外壳</h1><div id="p"><!-- rmx:f:f1 --><span>加载报价...</span><!-- /rmx:f --></div><div id="u"><!-- rmx:f:f2 --><span>加载账户...</span><!-- /rmx:f --></div></body></html>',
  };

  const dispatchPpr = (req: Request) =>
    runWithCacheContext(
      {
        execCtx: wait.ctx,
        r2: mockR2.bucket,
        sharedCache: sharedL2.cache,
        isolated: true,
      },
      async () => {
        const host = new URL(req.url).hostname;
        const loc = host === "cn.market.example" ? "zh" : "en";
        const sid = readCookie(req, "sid");
        return servePprHtml(req, {
          getShell: () =>
            new Response(staticShells[host]!, {
              status: 200,
              headers: {
                "content-type": "text/html; charset=utf-8",
                "x-remix-cache-store": "PRERENDER",
              },
            }),
          holes: [
            {
              id: "f1",
              resolve: async () => {
                const p = await loadSharedPricing("travel");
                return loc === "zh"
                  ? `<aside data-shared="1">共享报价: $${p.tierUsd}</aside>`
                  : `<aside data-shared="1">Shared Quote: $${p.tierUsd}</aside>`;
              },
            },
            {
              id: "f2",
              resolve: async () => {
                // Deliberate async jitter to catch any cross-request stream contamination!
                await new Promise((r) =>
                  setTimeout(r, sid === "alice" ? 12 : sid === "bob" ? 4 : 8)
                );
                if (sid === "alice") {
                  return `<section data-user="alice">${loc === "zh" ? "爱丽丝 VIP" : "Alice VIP"}</section>`;
                }
                if (sid === "bob") {
                  return `<section data-user="bob">${loc === "zh" ? "鲍勃 企业会员" : "Bob Enterprise"}</section>`;
                }
                return `<section data-user="guest">${loc === "zh" ? "游客请登录" : "Guest Sign In"}</section>`;
              },
            },
          ],
        });
      }
    );

  // Fire 6 concurrent interleaved PPR requests across 2 domains x 3 login states!
  const cases = [
    {
      url: "https://www.market.example/ppr/travel",
      cookie: "",
      expectShell: "EN Static Shell",
      expectShared: "Shared Quote: $49",
      expectUser: "Alice VIP",
      invertUser: true,
      actualUser: "Guest Sign In",
    },
    {
      url: "https://www.market.example/ppr/travel",
      cookie: "sid=alice",
      expectShell: "EN Static Shell",
      expectShared: "Shared Quote: $49",
      expectUser: "Bob",
      invertUser: true,
      actualUser: "Alice VIP",
    },
    {
      url: "https://cn.market.example/ppr/travel",
      cookie: "sid=bob",
      expectShell: "中文静态外壳",
      expectShared: "共享报价: $49",
      expectUser: "Alice",
      invertUser: true,
      actualUser: "鲍勃 企业会员",
    },
    {
      url: "https://cn.market.example/ppr/travel",
      cookie: "",
      expectShell: "中文静态外壳",
      expectShared: "共享报价: $49",
      expectUser: "鲍勃",
      invertUser: true,
      actualUser: "游客请登录",
    },
    {
      url: "https://cn.market.example/ppr/travel",
      cookie: "sid=alice",
      expectShell: "中文静态外壳",
      expectShared: "共享报价: $49",
      expectUser: "鲍勃",
      invertUser: true,
      actualUser: "爱丽丝 VIP",
    },
    {
      url: "https://www.market.example/ppr/travel",
      cookie: "sid=bob",
      expectShell: "EN Static Shell",
      expectShared: "Shared Quote: $49",
      expectUser: "Alice",
      invertUser: true,
      actualUser: "Bob Enterprise",
    },
  ];

  // Warm shared pricing once first, then run all 6 concurrently so they share the cached value
  const warmup = await dispatchPpr(
    new Request("https://www.market.example/ppr/travel")
  );
  await warmup.text();
  await wait.flush();
  assert.equal(sharedPricingReads, 1);

  const responses = await Promise.all(
    cases.map((c) =>
      dispatchPpr(
        new Request(c.url, {
          headers: c.cookie ? { cookie: c.cookie } : undefined,
        })
      )
    )
  );
  const bodies = await Promise.all(responses.map((r) => r.text()));

  for (let i = 0; i < cases.length; i++) {
    const c = cases[i]!;
    const res = responses[i]!;
    const html = bodies[i]!;
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("cache-control"), "private, no-store");
    assert.equal(res.headers.get("x-remix-ppr"), "shell=PRERENDER;holes=2");
    assert.ok(html.includes(c.expectShell), `Case ${i} missing shell`);
    assert.ok(html.includes(c.expectShared), `Case ${i} missing shared hole`);
    assert.ok(
      html.includes(c.actualUser),
      `Case ${i} missing expected user hole`
    );
    assert.equal(
      html.includes(c.expectUser),
      false,
      `Case ${i} leaked another user's private island!`
    );
  }
  assert.equal(
    sharedPricingReads,
    1,
    "Shared pricing loaded ONCE across all 7 PPR streams"
  );
});

test("Multi-Tenant + Multi-Domain + Per-User Partial Island Re-Rendering via `createRemixCacheMiddleware` + `EdgeCache` + `TenantEpochDO`", async () => {
  const SECRET = "tenant-island-edge-secret-32-chars!!";
  const TenantEpochDO = createTenantEpochDurableObject(
    class MockDO {
      ctx: unknown;
      env: unknown;
      constructor(ctx: unknown, env: unknown) {
        this.ctx = ctx;
        this.env = env;
      }
    }
  );
  const doNs = createMockTenantEpochNamespace({
    DurableObjectClass: TenantEpochDO,
  }).namespace;

  const teamPosts = new Map<string, string[]>([
    ["acme", ["Kickoff"]],
    ["globex", ["Globex Q1"]],
  ]);
  const userInbox = new Map<string, number>([
    ["alice", 3],
    ["charlie", 1],
    ["bob", 7],
  ]);

  const counts = {
    statusIsland: 0,
    teamIsland: 0,
    inboxIsland: 0,
  };

  const envObj = {
    SESSION_SECRET: SECRET,
    DEPLOY_VER: "saas-v1",
    TENANT_EPOCH: doNs,
  };

  let activeCtx: unknown = null;

  const router = createRouter({
    middleware: [
      createRemixCacheMiddleware({
        secret: (e: typeof envObj) => e.SESSION_SECRET,
        getVersionId: (e: typeof envObj) => e.DEPLOY_VER,
        getEnv: () => envObj,
        getExecutionContext: () => activeCtx as never,
        props: (req) => {
          const host = new URL(req.url).hostname;
          return {
            host,
            locale: host === "cn.saas.example" ? "zh" : "en",
          };
        },
        resolveUser: (req) => {
          const u = readCookie(req, "sid");
          return u ? { userId: u } : null;
        },
        classify: async (url, { request, env }) => {
          if (url.pathname === "/frames/status") return "public-ui";
          if (url.pathname === "/frames/my-inbox") return "user-private";
          if (url.pathname === "/frames/team-board") {
            const org = readCookie(request, "org");
            if (!org) return "uncached";
            const client = createTenantEpochClient(
              (env as typeof envObj).TENANT_EPOCH
            );
            return {
              lane: "tenant-private",
              tenantId: org,
              epoch: await client.getEpoch(org),
            };
          }
          return "uncached";
        },
      }),
      render(),
    ],
  });

  router.get("/frames/status", {
    handler(context) {
      counts.statusIsland += 1;
      const host = new URL(context.request.url).hostname;
      return context.render(
        createElement(
          "span",
          undefined,
          `Status[${host === "cn.saas.example" ? "正常" : "Operational"}] #${counts.statusIsland}`
        )
      );
    },
  });

  router.get("/frames/team-board", {
    handler(context) {
      counts.teamIsland += 1;
      const org =
        getVerifiedScope()?.id ?? readCookie(context.request, "org") ?? "none";
      const host = new URL(context.request.url).hostname;
      const posts = (teamPosts.get(org) ?? []).join(",");
      return context.render(
        createElement(
          "section",
          undefined,
          `Team[${org}|${host}]:${posts} #${counts.teamIsland}`
        )
      );
    },
  });

  router.get("/frames/my-inbox", {
    handler(context) {
      counts.inboxIsland += 1;
      const uid =
        getVerifiedScope()?.id ?? readCookie(context.request, "sid") ?? "anon";
      const unread = userInbox.get(uid) ?? 0;
      return context.render(
        createElement(
          "aside",
          undefined,
          `Inbox[${uid}]:unread=${unread} #${counts.inboxIsland}`
        )
      );
    },
  });

  // POST action mutating ONLY the org's `team-board` and returning `context.render()` directly (same-request ALS RYOW!)
  router.post("/team/post", {
    async handler(context) {
      const org = readCookie(context.request, "org")!;
      const msg = context.url.searchParams.get("msg") ?? "Update";
      teamPosts.set(org, [...(teamPosts.get(org) ?? []), msg]);
      const client = createTenantEpochClient(envObj.TENANT_EPOCH);
      await client.bumpEpoch(org);
      return context.render(
        createElement(
          "html",
          undefined,
          createElement(
            "body",
            undefined,
            createElement(Frame, {
              name: "team-board",
              src: "/frames/team-board",
            }),
            createElement(Frame, { name: "status", src: "/frames/status" })
          )
        )
      );
    },
  });

  // POST action mutating ONLY Alice's private inbox (rotates ONLY Alice's `__u_ep`!)
  router.post("/inbox/read", {
    handler(context) {
      const uid = readCookie(context.request, "sid")!;
      userInbox.set(uid, 0);
      return context.render(
        createElement(
          "html",
          undefined,
          createElement(
            "body",
            undefined,
            createElement(Frame, { name: "my-inbox", src: "/frames/my-inbox" })
          )
        )
      );
    },
  });

  const { EdgeCache } = createCloudflareEntrypoints(
    class MockEntrypoint {
      ctx: unknown;
      env: unknown;
      constructor(ctx: unknown, env: unknown) {
        this.ctx = ctx;
        this.env = env;
      }
    },
    {
      edgeEntrypoint: "EdgeCache",
      handleHtml: async (request, _props, env, ctx) => {
        const verifiedScope = (
          ctx.props as { __remixCacheScopeIdentity?: unknown } | undefined
        )?.__remixCacheScopeIdentity;
        return runWithCacheContext(
          {
            execCtx: ctx,
            runtimeEnv: env,
            verifiedScope: (verifiedScope ?? null) as never,
            isolated: true,
          },
          async () => {
            const res = await router.fetch(markOriginBypassRequest(request));
            const headers = new Headers(res.headers);
            headers.set("cache-control", "public, max-age=0, must-revalidate");
            headers.set("cdn-cache-control", "public, max-age=120");
            return new Response(res.body, { status: res.status, headers });
          }
        );
      },
    }
  );

  const runtime = createMockWorkersCacheRuntime({
    module: {
      default: {
        fetch: (request: Request, env: unknown, ctx: unknown) => {
          activeCtx = ctx;
          return runWithCacheContext(
            { execCtx: ctx as never, runtimeEnv: env, isolated: true },
            () => router.fetch(request)
          );
        },
      },
      EdgeCache,
    },
    env: envObj,
  });

  const aliceJar = new SessionCookieJar();
  aliceJar.set("sid", "alice");
  aliceJar.set("org", "acme");

  const charlieJar = new SessionCookieJar();
  charlieJar.set("sid", "charlie");
  charlieJar.set("org", "acme");

  const bobJar = new SessionCookieJar();
  bobJar.set("sid", "bob");
  bobJar.set("org", "globex");

  // 1. Public `status` island isolated per domain (`us.saas.example` vs `cn.saas.example`) & shared across users!
  const statusUs1 = await runtime.fetch(
    aliceJar.request("https://us.saas.example/frames/status", {
      headers: { "x-remix-frame": "true", "x-remix-target": "status" },
    })
  );
  assert.match(await statusUs1.text(), /Status\[Operational\] #1/);

  const statusUs2 = await runtime.fetch(
    bobJar.request("https://us.saas.example/frames/status", {
      headers: { "x-remix-frame": "true", "x-remix-target": "status" },
    })
  );
  assert.match(await statusUs2.text(), /Status\[Operational\] #1/);

  const statusCn1 = await runtime.fetch(
    bobJar.request("https://cn.saas.example/frames/status", {
      headers: { "x-remix-frame": "true", "x-remix-target": "status" },
    })
  );
  assert.match(await statusCn1.text(), /Status\[正常\] #2/);
  assert.equal(counts.statusIsland, 2);

  // 2. Tenant-private `team-board` is SHARED between Alice & Charlie (same org `acme`),
  //    but strictly ISOLATED from Bob (`globex`)!
  const acmeAlice = await runtime.fetch(
    aliceJar.request("https://us.saas.example/frames/team-board", {
      headers: { "x-remix-frame": "true", "x-remix-target": "team-board" },
    })
  );
  assert.match(
    await acmeAlice.text(),
    /Team\[acme\|us\.saas\.example\]:Kickoff #1/
  );

  const acmeCharlie = await runtime.fetch(
    charlieJar.request("https://us.saas.example/frames/team-board", {
      headers: { "x-remix-frame": "true", "x-remix-target": "team-board" },
    })
  );
  assert.match(
    await acmeCharlie.text(),
    /Team\[acme\|us\.saas\.example\]:Kickoff #1/,
    "Charlie in same org `acme` must hit Alice's warmed tenant-private island!"
  );

  const globexBob = await runtime.fetch(
    bobJar.request("https://us.saas.example/frames/team-board", {
      headers: { "x-remix-frame": "true", "x-remix-target": "team-board" },
    })
  );
  assert.match(
    await globexBob.text(),
    /Team\[globex\|us\.saas\.example\]:Globex Q1 #2/
  );
  assert.equal(counts.teamIsland, 2);

  // 3. Per-user `my-inbox` is STRICTLY ISOLATED between Alice and Charlie (even inside the same org `acme`!)
  //    First request without `__u_ep` bypasses & mints cookie; second hits EdgeCache!
  const aliceInboxMint = await runtime.fetch(
    aliceJar.request("https://us.saas.example/frames/my-inbox", {
      headers: { "x-remix-frame": "true", "x-remix-target": "my-inbox" },
    })
  );
  aliceJar.absorb(aliceInboxMint);
  assert.match(await aliceInboxMint.text(), /Inbox\[alice\]:unread=3/);

  const aliceInboxWarm = await runtime.fetch(
    aliceJar.request("https://us.saas.example/frames/my-inbox", {
      headers: { "x-remix-frame": "true", "x-remix-target": "my-inbox" },
    })
  );
  assert.match(await aliceInboxWarm.text(), /Inbox\[alice\]:unread=3/);

  const charlieInboxMint = await runtime.fetch(
    charlieJar.request("https://us.saas.example/frames/my-inbox", {
      headers: { "x-remix-frame": "true", "x-remix-target": "my-inbox" },
    })
  );
  charlieJar.absorb(charlieInboxMint);
  assert.match(await charlieInboxMint.text(), /Inbox\[charlie\]:unread=1/);

  const charlieInboxWarm = await runtime.fetch(
    charlieJar.request("https://us.saas.example/frames/my-inbox", {
      headers: { "x-remix-frame": "true", "x-remix-target": "my-inbox" },
    })
  );
  const charlieInboxHtml1 = await charlieInboxWarm.text();
  assert.match(charlieInboxHtml1, /Inbox\[charlie\]:unread=1/);

  // 4. Alice posts to `acme` team board -> BOTH Alice (same-request ALS RYOW!) AND Charlie see `"Shipped"`,
  //    while Bob's `globex` board and public `status` island stay EdgeCache HITs!
  const teamPostRes = await runtime.fetch(
    aliceJar.request("https://us.saas.example/team/post?msg=Shipped", {
      method: "POST",
    })
  );
  aliceJar.absorb(teamPostRes);
  const teamPostHtml = await teamPostRes.text();
  assert.match(
    teamPostHtml,
    /Team\[acme\|us\.saas\.example\]:Kickoff,Shipped #3/
  );
  assert.match(teamPostHtml, /Status\[Operational\] #1/);

  // Charlie's partial island reload immediately sees `"Shipped"` (hitting Alice's newly warmed epoch=1 entry!)
  const charlieTeamAfter = await runtime.fetch(
    charlieJar.request("https://us.saas.example/frames/team-board", {
      headers: { "x-remix-frame": "true", "x-remix-target": "team-board" },
    })
  );
  assert.match(
    await charlieTeamAfter.text(),
    /Team\[acme\|us\.saas\.example\]:Kickoff,Shipped #3/
  );
  // Bob's `globex` team-board is untouched (still #2!)
  const bobTeamStillHit = await runtime.fetch(
    bobJar.request("https://us.saas.example/frames/team-board", {
      headers: { "x-remix-frame": "true", "x-remix-target": "team-board" },
    })
  );
  assert.match(
    await bobTeamStillHit.text(),
    /Team\[globex\|us\.saas\.example\]:Globex Q1 #2/
  );
  assert.equal(counts.teamIsland, 3);

  // 5. Alice marks ONLY her own inbox read -> ONLY Alice's `my-inbox` re-renders (`unread=0`);
  //    Charlie's `my-inbox` stays cached at its previous render number!
  const inboxCountBeforeRead = counts.inboxIsland;
  const aliceReadRes = await runtime.fetch(
    aliceJar.request("https://us.saas.example/inbox/read", { method: "POST" })
  );
  aliceJar.absorb(aliceReadRes);
  assert.match(await aliceReadRes.text(), /Inbox\[alice\]:unread=0/);
  assert.equal(counts.inboxIsland, inboxCountBeforeRead + 1);

  const charlieInboxStillCached = await runtime.fetch(
    charlieJar.request("https://us.saas.example/frames/my-inbox", {
      headers: { "x-remix-frame": "true", "x-remix-target": "my-inbox" },
    })
  );
  assert.equal(await charlieInboxStillCached.text(), charlieInboxHtml1);
  assert.equal(counts.inboxIsland, inboxCountBeforeRead + 1);
});

test("ScopeEpochDO + createScopeEpochClient: multi-channel SQLite/KV map, microtask RPC coalescing, O(1) '*' wildcard floor, legacy migration, and scopeEpochDo config parity", async () => {
  const cfCfg = withCfRemixCache({ name: "saas-web" }, { scopeEpochDo: true });
  assert.deepEqual(cfCfg.exports.ScopeEpochDO, {
    type: "durable-object",
    storage: "sqlite",
  });
  assert.deepEqual(cfCfg.env.SCOPE_EPOCH, {
    type: "durable-object",
    worker: "saas-web",
    exportName: "ScopeEpochDO",
  });

  const wranglerCfg = createWranglerCacheConfig({ scopeEpochDo: true });
  assert.deepEqual(wranglerCfg.durable_objects, {
    bindings: [{ name: "SCOPE_EPOCH", class_name: "ScopeEpochDO" }],
  });
  assert.deepEqual(wranglerCfg.migrations, [
    { tag: "v1", new_sqlite_classes: ["ScopeEpochDO"] },
  ]);

  const alchemyCfg = withAlchemyRemixCache(
    { name: "saas-web", main: "./worker.ts" },
    { scopeEpochDo: true }
  );
  assert.deepEqual(
    (alchemyCfg.env as Record<string, unknown>).SCOPE_EPOCH,
    createAlchemyScopeEpochBinding()
  );

  const vitePlugins = remixCacheVite({
    cache: { scopeEpochDo: true },
    virtualEntry: { appModule: "./app/cache-app.ts" },
  });
  const vPlug = vitePlugins.find(
    (p) => p.name === "remix-cache:virtual-entry"
  )!;
  const vId = vPlug.resolveId!("virtual:remix-cache-worker")!;
  assert.match(
    vPlug.load!(vId)!,
    /export const ScopeEpochDO = createScopeEpochDurableObject\(DurableObject\);/
  );

  for (const storageMode of ["sqlite", "kv"] as const) {
    const ScopeEpochDO = createScopeEpochDurableObject(
      createMockDurableObjectBase()
    );
    const mockDo = createMockScopeEpochNamespace({
      storageMode,
      DurableObjectClass: ScopeEpochDO,
    });
    const client = createScopeEpochClient(mockDo.namespace);

    // 1. Parallel channel reads in one request coalesce into 1 DO `getEpochs` RPC call
    await runWithCacheContext({ isolated: true }, async () => {
      const [board0, billing0, notes0] = await Promise.all([
        client.getEpoch("org-acme", "board"),
        client.getEpoch("org-acme", "billing"),
        client.getEpoch("org-acme", "notes"),
      ]);
      assert.deepEqual([board0, billing0, notes0], ["0", "0", "0"]);
    });
    assert.equal(
      mockDo.stats.getCalls,
      1,
      "3 parallel channel reads must coalesce into 1 single DO RPC call"
    );

    // 2. Warm DO RAM fast path (0 extra SQLite reads) + selective multi-channel bump + ALS RYOW
    const sqlBeforeWarm = mockDo.stats.sqlExecs;
    await runWithCacheContext({ isolated: true }, async () => {
      assert.equal(await client.getEpoch("org-acme", "billing"), "0");
    });
    assert.equal(mockDo.stats.sqlExecs, sqlBeforeWarm);

    await runWithCacheContext({ isolated: true }, async () => {
      const bumped = await client.bumpEpochs("org-acme", ["board", "notes"]);
      assert.deepEqual(bumped, { board: "1", notes: "1" });
      const getsBefore = mockDo.stats.getCalls;
      assert.equal(await client.getEpoch("org-acme", "board"), "1");
      assert.equal(await client.getEpoch("org-acme", "notes"), "1");
      assert.equal(mockDo.stats.getCalls, getsBefore);
      assert.equal(await client.getEpoch("org-acme", "billing"), "0");
    });

    // 3. Deterministic composite epoch formatting across multiple channels
    await runWithCacheContext({ isolated: true }, async () => {
      const composite = await client.getCompositeEpoch("org-acme", [
        "notes",
        "billing",
        "board",
      ]);
      assert.equal(composite, "billing=0&board=1&notes=1");
      assert.equal(
        formatCompositeScopeEpoch({ board: "1", billing: "0" }),
        "billing=0&board=1"
      );
    });

    // 4. O(1) `*` wildcard floor advances all current & untouched channels + survives cold DO eviction
    await runWithCacheContext({ isolated: true }, async () => {
      await client.bumpEpoch("org-acme", "board"); // board -> 2
      const floor = await client.bumpEpoch(
        "org-acme",
        SCOPE_EPOCH_WILDCARD_CHANNEL
      );
      assert.equal(floor, "3");
      const getsBefore = mockDo.stats.getCalls;
      assert.equal(await client.getEpoch("org-acme", "board"), "3");
      assert.equal(await client.getEpoch("org-acme", "billing"), "3");
      assert.equal(await client.getEpoch("org-acme", "analytics"), "3");
      assert.equal(mockDo.stats.getCalls, getsBefore);
    });

    mockDo.evictIsolates();
    await runWithCacheContext({ isolated: true }, async () => {
      const reloaded = await client.getEpochs("org-acme", [
        "board",
        "billing",
        "analytics",
      ]);
      assert.deepEqual(reloaded, { board: "3", billing: "3", analytics: "3" });
      assert.equal(await client.bumpEpoch("org-acme", "billing"), "4");
      assert.equal(await client.getEpoch("org-acme", "board"), "3");
    });

    // 5. Zero-downtime cold-boot migration from legacy single-row TenantEpoch storage
    mockDo.seedLegacyEpoch("scope-epoch:legacy-org", 7);
    await runWithCacheContext({ isolated: true }, async () => {
      assert.equal(await client.getEpoch("legacy-org"), "7");
      assert.equal(await client.getEpoch("legacy-org", "board"), "0");
      assert.equal(await client.bumpEpoch("legacy-org"), "8");
    });
    mockDo.evictIsolates();
    await runWithCacheContext({ isolated: true }, async () => {
      assert.equal(await client.getEpoch("legacy-org"), "8");
    });

    // 6. Multi-channel HTTP `fetch()` fallback (`GET /epoch?channels=...`, `POST /bump` JSON)
    const stub = mockDo.namespace.get(
      mockDo.namespace.idFromName("scope-epoch:org-acme")
    );
    const httpGet = await stub.fetch!(
      "https://scope-epoch.internal/epoch?channels=board,billing"
    );
    assert.deepEqual(await httpGet.json(), {
      epochs: { board: "3", billing: "4" },
    });
    const httpBump = await stub.fetch!("https://scope-epoch.internal/bump", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ channels: ["board", "notes"] }),
    });
    assert.deepEqual(await httpBump.json(), {
      epochs: { board: "4", notes: "4" },
    });
  }
});

test("Multi-Channel Partial Island Isolation via `ScopeEpochDO` + `createRemixCacheMiddleware` (`lane: 'scope-private'`) + `EdgeCache`", async () => {
  const SECRET = "scope-channel-island-secret-32-chars!";
  const ScopeEpochDO = createScopeEpochDurableObject(
    createMockDurableObjectBase()
  );
  const mockDo = createMockScopeEpochNamespace({
    DurableObjectClass: ScopeEpochDO,
  });

  const boardState = new Map<string, string>([["acme", "Sprint-1"]]);
  const billingState = new Map<string, string>([["acme", "Plan-Pro"]]);
  const counts = { board: 0, billing: 0 };

  const envObj = {
    SESSION_SECRET: SECRET,
    DEPLOY_VER: "v1",
    SCOPE_EPOCH: mockDo.namespace,
  };
  let activeCtx: unknown = null;

  const epochs = createScopeEpochClient(envObj.SCOPE_EPOCH);

  const router = createRouter({
    middleware: [
      createRemixCacheMiddleware({
        secret: (e: typeof envObj) => e.SESSION_SECRET,
        getVersionId: (e: typeof envObj) => e.DEPLOY_VER,
        getEnv: () => envObj,
        getExecutionContext: () => activeCtx as never,
        resolveUser: (req) => {
          const u = readCookie(req, "sid");
          return u ? { userId: u } : null;
        },
        classify: async (url, { request }) => {
          const org = readCookie(request, "org");
          if (!org) return "uncached";
          if (url.pathname === "/frames/board") {
            return {
              lane: "scope-private",
              scope: "tenant",
              scopeId: org,
              channel: "board",
              epoch: await epochs.getEpoch(org, "board"),
            };
          }
          if (url.pathname === "/frames/billing") {
            return {
              lane: "scope-private",
              scope: "tenant",
              scopeId: org,
              channel: "billing",
              epoch: await epochs.getEpoch(org, "billing"),
            };
          }
          return "uncached";
        },
      }),
      render(),
    ],
  });

  const renderWorkspaceDoc = () =>
    createElement(
      "html",
      undefined,
      createElement(
        "body",
        undefined,
        createElement(Frame, { name: "board", src: "/frames/board" }),
        createElement(Frame, { name: "billing", src: "/frames/billing" })
      )
    );

  router.get("/workspace", {
    handler(context) {
      return context.render(renderWorkspaceDoc());
    },
  });

  router.get("/frames/board", {
    handler(context) {
      counts.board += 1;
      const verified = getVerifiedScope();
      const org = verified?.id ?? readCookie(context.request, "org") ?? "none";
      return context.render(
        createElement(
          "section",
          undefined,
          `Board[${org}|ch=${verified?.channel ?? "none"}|ep=${verified?.epoch ?? "0"}]:${boardState.get(org)} #${counts.board}`
        )
      );
    },
  });

  router.get("/frames/billing", {
    handler(context) {
      counts.billing += 1;
      const verified = getVerifiedScope();
      const org = verified?.id ?? readCookie(context.request, "org") ?? "none";
      return context.render(
        createElement(
          "aside",
          undefined,
          `Billing[${org}|ch=${verified?.channel ?? "none"}|ep=${verified?.epoch ?? "0"}]:${billingState.get(org)} #${counts.billing}`
        )
      );
    },
  });

  router.post("/board/mutate", {
    async handler(context) {
      const org = readCookie(context.request, "org")!;
      boardState.set(org, context.url.searchParams.get("val") ?? "Sprint-2");
      await epochs.bumpEpoch(org, "board");
      return context.render(renderWorkspaceDoc());
    },
  });

  router.post("/org/reset-all", {
    async handler(context) {
      const org = readCookie(context.request, "org")!;
      boardState.set(org, "Sprint-3");
      billingState.set(org, "Plan-Enterprise");
      await epochs.bumpEpoch(org, SCOPE_EPOCH_WILDCARD_CHANNEL);
      return context.render(renderWorkspaceDoc());
    },
  });

  const { EdgeCache } = createCloudflareEntrypoints(
    class MockEntrypoint {
      ctx: unknown;
      env: unknown;
      constructor(ctx: unknown, env: unknown) {
        this.ctx = ctx;
        this.env = env;
      }
    },
    {
      edgeEntrypoint: "EdgeCache",
      handleHtml: async (request, _props, env, ctx) => {
        const verifiedScope = (
          ctx.props as { __remixCacheScopeIdentity?: unknown } | undefined
        )?.__remixCacheScopeIdentity;
        return runWithCacheContext(
          {
            execCtx: ctx,
            runtimeEnv: env,
            verifiedScope: (verifiedScope ?? null) as never,
            isolated: true,
          },
          async () => {
            const res = await router.fetch(markOriginBypassRequest(request));
            const headers = new Headers(res.headers);
            headers.set("cache-control", "public, max-age=0, must-revalidate");
            headers.set("cdn-cache-control", "public, max-age=120");
            return new Response(res.body, { status: res.status, headers });
          }
        );
      },
    }
  );

  const runtime = createMockWorkersCacheRuntime({
    module: {
      default: {
        fetch: (request: Request, env: unknown, ctx: unknown) => {
          activeCtx = ctx;
          return runWithCacheContext(
            { execCtx: ctx as never, runtimeEnv: env, isolated: true },
            () => router.fetch(request)
          );
        },
      },
      EdgeCache,
    },
    env: envObj,
  });

  const aliceJar = new SessionCookieJar();
  aliceJar.set("sid", "alice");
  aliceJar.set("org", "acme");

  const charlieJar = new SessionCookieJar();
  charlieJar.set("sid", "charlie");
  charlieJar.set("org", "acme");

  // 1. Alice loads `/workspace` -> both `<Frame>`s warm EdgeCache AND coalesce into 1 DO getEpochs RPC!
  const ws1 = await (
    await runtime.fetch(aliceJar.request("https://us.saas.example/workspace"))
  ).text();
  assert.match(ws1, /Board\[acme\|ch=board\|ep=0\]:Sprint-1 #1/);
  assert.match(ws1, /Billing\[acme\|ch=billing\|ep=0\]:Plan-Pro #1/);
  assert.equal(mockDo.stats.getCalls, 1);

  // 2. Teammate Charlie hits BOTH warmed channel islands (`0` new frame renders)
  const wsCharlie1 = await (
    await runtime.fetch(charlieJar.request("https://us.saas.example/workspace"))
  ).text();
  assert.match(wsCharlie1, /Board\[acme\|ch=board\|ep=0\]:Sprint-1 #1/);
  assert.match(wsCharlie1, /Billing\[acme\|ch=billing\|ep=0\]:Plan-Pro #1/);
  assert.deepEqual(counts, { board: 1, billing: 1 });

  // 3. Alice mutates ONLY `"board"` -> `"board"` re-renders via ALS RYOW (`#2`), while `"billing"` stays EdgeCache HIT (`#1`)!
  const mutateBoardHtml = await (
    await runtime.fetch(
      aliceJar.request("https://us.saas.example/board/mutate?val=Sprint-2", {
        method: "POST",
      })
    )
  ).text();
  assert.match(mutateBoardHtml, /Board\[acme\|ch=board\|ep=1\]:Sprint-2 #2/);
  assert.match(
    mutateBoardHtml,
    /Billing\[acme\|ch=billing\|ep=0\]:Plan-Pro #1/
  );
  assert.deepEqual(counts, { board: 2, billing: 1 });

  // Charlie immediately sees `Sprint-2` (`#2`) while `billing` remains `#1`!
  const wsCharlie2 = await (
    await runtime.fetch(charlieJar.request("https://us.saas.example/workspace"))
  ).text();
  assert.match(wsCharlie2, /Board\[acme\|ch=board\|ep=1\]:Sprint-2 #2/);
  assert.match(wsCharlie2, /Billing\[acme\|ch=billing\|ep=0\]:Plan-Pro #1/);
  assert.deepEqual(counts, { board: 2, billing: 1 });

  // 4. Wildcard `"*"` bump advances BOTH channels simultaneously in O(1)!
  const resetAllHtml = await (
    await runtime.fetch(
      aliceJar.request("https://us.saas.example/org/reset-all", {
        method: "POST",
      })
    )
  ).text();
  assert.match(resetAllHtml, /Board\[acme\|ch=board\|ep=2\]:Sprint-3 #3/);
  assert.match(
    resetAllHtml,
    /Billing\[acme\|ch=billing\|ep=2\]:Plan-Enterprise #2/
  );
  assert.deepEqual(counts, { board: 3, billing: 2 });
});
