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

import { buildPrerenderAssetPath } from "../src/cloudflare.ts";
import {
  ACTION_REVALIDATED_HEADER,
  buildImplicitPathTags,
  cache,
  cachedLoader,
  createCookieEpochManager,
  createR2CacheStorage,
  createServerAction,
  deriveSecretCspSentinel,
  refresh,
  remixCache,
  resetDataCache,
  resetTagManifest,
  revalidatePath,
  revalidateTag,
  runWithCacheContext,
  updateTag,
} from "../src/index.ts";
import {
  createMockCacheApi,
  createMockR2Bucket,
  createWaitUntilCollector,
} from "../src/testing.ts";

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

test("Remix 3.4 Per-Host Sub-Path Rendering (`router.mount('https://:tenant.saas.example/app')` + Per-Host Static Subpaths + Cross-Origin `<Frame>` Cookie Stripping)", async () => {
  resetTagManifest();
  resetDataCache();

  const mockR2 = createMockR2Bucket();
  const storage = createR2CacheStorage(mockR2.bucket, { prefix: "rc-hosts" });
  const sharedL2 = createMockCacheApi();
  const wait = createWaitUntilCollector();
  const CSP_SECRET = "per-host-subpath-csp-secret-32-chars!!";

  let sharedBannerRenders = 0;
  let sharedBannerSawCookie: string | null = "unset";
  let sharedBannerSawTopSrc: string | null = "unset";
  let tenantPageRenders = 0;
  let tenantFrameRenders = 0;
  let cnSubpathRenders = 0;
  let usSubpathRenders = 0;

  const buildHostRouter = (opts: {
    l2: ReturnType<typeof createMockCacheApi>;
    w: ReturnType<typeof createWaitUntilCollector>;
    l1?: false;
    buildVersion?: string;
  }) => {
    const router = createRouter({
      middleware: [
        csp({
          policy: ({ nonce }) => ({
            defaultSrc: ["'self'"],
            scriptSrc: ["'self'", `'nonce-${nonce}'`],
          }),
        }),
        remixCache({
          ctx: opts.w.ctx,
          buildVersion: opts.buildVersion ?? "host-v1",
          sharedCache: opts.l2.cache,
          storage,
          l1: opts.l1,
          csp: {
            secret: CSP_SECRET,
            middleware: { CspNonce, getCspNonce, inheritCspNonce },
          },
        }),
        render(),
      ],
    });

    // 1. Per-host sub-path mount on US storefront (`https://us.shop.example/store/*`)
    router.mount("https://us.shop.example/store", (sub) => {
      sub.get("/catalog/:slug", {
        middleware: [
          cache({
            ttl: 300,
            storage: { ttl: 3600, version: "store-v1" },
          }),
        ],
        handler(context) {
          usSubpathRenders += 1;
          const nonce = getCspNonce(context);
          return context.render(
            createElement(
              "html",
              { lang: "en" },
              createElement(
                "body",
                undefined,
                createElement(
                  "h1",
                  undefined,
                  `US-STORE[${context.params.slug}] #${usSubpathRenders}`
                ),
                createElement("script", {
                  nonce,
                  innerHTML: unsafeHTML("window.__US__=1;"),
                })
              )
            )
          );
        },
      });
    });

    // 2. Per-host sub-path mount on CN storefront (`https://cn.shop.example/store/*`) — IDENTICAL sub-path!
    router.mount("https://cn.shop.example/store", (sub) => {
      sub.get("/catalog/:slug", {
        middleware: [
          cache({
            ttl: 300,
            storage: { ttl: 3600, version: "store-v1" },
          }),
        ],
        handler(context) {
          cnSubpathRenders += 1;
          const nonce = getCspNonce(context);
          return context.render(
            createElement(
              "html",
              { lang: "zh" },
              createElement(
                "body",
                undefined,
                createElement(
                  "h1",
                  undefined,
                  `CN-STORE[${context.params.slug}] #${cnSubpathRenders}`
                ),
                createElement("script", {
                  nonce,
                  innerHTML: unsafeHTML("window.__CN__=1;"),
                })
              )
            )
          );
        },
      });
    });

    // 3. Wildcard-host tenant sub-path mount (`https://:tenant.saas.example/app/*`)
    //    Composes BOTH a same-host relative `<Frame>` AND a cross-host shared `<Frame>`!
    router.mount("https://:tenant.saas.example/app", (sub) => {
      sub.get("/board", {
        middleware: [
          cache({
            ttl: 300,
            storage: { ttl: 3600, version: "tenant-v1" },
          }),
        ],
        handler(context) {
          tenantPageRenders += 1;
          const tenant = context.params.tenant;
          const nonce = getCspNonce(context);
          return context.render(
            createElement(
              "html",
              undefined,
              createElement(
                "body",
                undefined,
                createElement(
                  "h1",
                  undefined,
                  `TenantHost[${tenant}] #${tenantPageRenders}`
                ),
                // Same-host sub-path Frame (inherits current `:tenant.saas.example` host!)
                createElement(Frame, {
                  name: "sidebar",
                  src: "/app/frames/sidebar",
                }),
                // Cross-host shared Frame (Remix strips Cookie & X-Remix-Top-Frame-Src!)
                createElement(Frame, {
                  name: "shared-banner",
                  src: "https://widgets.saas.example/embed/banner",
                }),
                createElement("script", {
                  nonce,
                  innerHTML: unsafeHTML(
                    `window.__TENANT__=${JSON.stringify(tenant)};`
                  ),
                })
              )
            )
          );
        },
      });

      sub.get("/frames/sidebar", {
        middleware: [cache({ ttl: 300 })],
        handler(context) {
          tenantFrameRenders += 1;
          const tenant = context.params.tenant;
          const nonce = getCspNonce(context);
          return context.render(
            createElement(
              "aside",
              undefined,
              `Sidebar[${tenant}] #${tenantFrameRenders}`,
              createElement("script", {
                nonce,
                innerHTML: unsafeHTML("window.__SIDE__=1;"),
              })
            )
          );
        },
      });
    });

    // 4. Shared cross-host widget service (`https://widgets.saas.example/embed/*`)
    router.mount("https://widgets.saas.example/embed", (sub) => {
      sub.get("/banner", {
        middleware: [cache({ ttl: 300 })],
        handler(context) {
          sharedBannerRenders += 1;
          sharedBannerSawCookie = context.request.headers.get("cookie");
          sharedBannerSawTopSrc = context.request.headers.get(
            "x-remix-top-frame-src"
          );
          const nonce = getCspNonce(context);
          return context.render(
            createElement(
              "div",
              undefined,
              `SharedBanner #${sharedBannerRenders}`,
              createElement("script", {
                nonce,
                innerHTML: unsafeHTML("window.__BANNER__=1;"),
              })
            )
          );
        },
      });
    });

    return router;
  };

  const router = buildHostRouter({ l2: sharedL2, w: wait });

  // A. Identical `/store/catalog/travel` path routes to completely distinct handlers per host!
  const usRes = await router.fetch(
    new Request("https://us.shop.example/store/catalog/travel")
  );
  assert.equal(usRes.status, 200);
  const usNonce = extractCspNonce(usRes);
  const usHtml = await usRes.text();
  await wait.flush();
  assert.match(usHtml, /US-STORE\[travel\] #1/);
  assert.ok(extractTagNonces(usHtml).every((n) => n === usNonce));

  const cnRes = await router.fetch(
    new Request("https://cn.shop.example/store/catalog/travel")
  );
  assert.equal(cnRes.status, 200);
  const cnHtml = await cnRes.text();
  await wait.flush();
  assert.match(cnHtml, /CN-STORE\[travel\] #1/);
  assert.equal(cnHtml.includes("US-STORE"), false);

  // Unknown host returns 404 (per-host mount does NOT bleed onto other hosts!)
  const otherHost = await router.fetch(
    new Request("https://unknown.shop.example/store/catalog/travel")
  );
  assert.equal(otherHost.status, 404);

  // B. Wildcard `:tenant.saas.example/app/board` renders same-host sidebar + cross-host shared banner!
  const acmeRes = await router.fetch(
    new Request("https://acme.saas.example/app/board?secretToken=top-secret", {
      headers: { cookie: "sid=alice_acme_secret_cookie" },
    })
  );
  assert.equal(acmeRes.status, 200);
  const acmeNonce = extractCspNonce(acmeRes);
  const acmeHtml = await acmeRes.text();
  await wait.flush();
  assert.match(acmeHtml, /TenantHost\[acme\] #1/);
  assert.match(acmeHtml, /Sidebar\[acme\] #1/);
  assert.match(acmeHtml, /SharedBanner #1/);
  assert.ok(extractTagNonces(acmeHtml).every((n) => n === acmeNonce));
  // Remix 3.4 MUST strip cookies AND private outer URL on cross-origin `<Frame>`!
  assert.equal(
    sharedBannerSawCookie,
    null,
    "Cross-host <Frame> must NEVER receive outer tenant's Cookie!"
  );
  assert.equal(
    sharedBannerSawTopSrc,
    null,
    "Cross-host <Frame> must NEVER receive outer tenant's private X-Remix-Top-Frame-Src URL!"
  );

  // Second tenant `globex.saas.example` renders its OWN sidebar while REUSING the shared cross-host banner!
  const globexRes = await router.fetch(
    new Request("https://globex.saas.example/app/board")
  );
  const globexNonce = extractCspNonce(globexRes);
  const globexHtml = await globexRes.text();
  await wait.flush();
  assert.match(globexHtml, /TenantHost\[globex\] #2/);
  assert.match(globexHtml, /Sidebar\[globex\] #2/);
  assert.match(globexHtml, /SharedBanner #1/);
  assert.equal(globexHtml.includes("acme"), false);
  assert.ok(extractTagNonces(globexHtml).every((n) => n === globexNonce));
  assert.equal(
    sharedBannerRenders,
    1,
    "Cross-host shared banner must render ONCE across both tenant hosts!"
  );

  // C. Cold-PoP R2 `STORAGE-HIT` preserves per-host sub-path isolation with zero cross-host collision!
  const coldWait = createWaitUntilCollector();
  const coldRouter = buildHostRouter({
    l2: createMockCacheApi(),
    w: coldWait,
    l1: false,
    buildVersion: "host-v2",
  });
  const coldUs = await coldRouter.fetch(
    new Request("https://us.shop.example/store/catalog/travel")
  );
  assert.equal(coldUs.headers.get("x-remix-cache"), "STORAGE-HIT");
  assert.match(await coldUs.text(), /US-STORE\[travel\] #1/);

  const coldCn = await coldRouter.fetch(
    new Request("https://cn.shop.example/store/catalog/travel")
  );
  assert.equal(coldCn.headers.get("x-remix-cache"), "STORAGE-HIT");
  assert.match(await coldCn.text(), /CN-STORE\[travel\] #1/);

  // D. Per-host Tier 1 prerender asset paths (`buildPrerenderAssetPath(host, subpath)`) stay cleanly isolated!
  assert.equal(
    buildPrerenderAssetPath("us.shop.example", "/store/catalog/travel"),
    "/__prerender/us.shop.example/store/catalog/travel.html"
  );
  assert.equal(
    buildPrerenderAssetPath("cn.shop.example", "/store/catalog/travel"),
    "/__prerender/cn.shop.example/store/catalog/travel.html"
  );
});

test("Adversarial Cross-Tenant Contamination E2E: Concurrent Interleaved Burst, Cookie Replay, Tenant Spoofing, Cross-Host Secret Frame, Synthetic /__rc Probe, and Public-Embedding-Private Bailout", async () => {
  resetTagManifest();
  resetDataCache();

  const EPOCH_SECRET = "cross-tenant-epoch-secret-32-bytes-ok!";
  const CSP_SECRET = "cross-tenant-csp-secret-32-bytes-ok!!";
  const sentinel = deriveSecretCspSentinel(CSP_SECRET, "ct-v1");

  const mockR2 = createMockR2Bucket();
  const storage = createR2CacheStorage(mockR2.bucket, { prefix: "rc-ct" });
  const sharedL2 = createMockCacheApi();
  const wait = createWaitUntilCollector();

  // Authoritative session -> (userId, allowedTenant) map
  const sessions = new Map<string, { userId: string; tenant: string }>([
    ["sid_alice_acme", { userId: "alice", tenant: "acme" }],
    ["sid_charlie_acme", { userId: "charlie", tenant: "acme" }],
    ["sid_bob_globex", { userId: "bob", tenant: "globex" }],
  ]);

  // Tenant-isolated secrets vs platform-wide shared catalog
  const tenantSecrets: Record<string, string> = {
    acme: "ACME_SECRET_IBAN_9911",
    globex: "GLOBEX_SECRET_IBAN_4422",
  };
  let sharedPlanPrice = 99;
  let sharedPlanLoads = 0;
  let tenantSecretLoads = 0;

  const loadPlatformPlans = cachedLoader(
    {
      name: "ct-platform-plans",
      key: () => "global",
      life: "hours",
      tags: () => ["platform:plans"],
    },
    async () => {
      sharedPlanLoads += 1;
      return { proUsd: sharedPlanPrice };
    }
  );

  const loadTenantSecret = cachedLoader(
    {
      name: "ct-tenant-secret",
      key: (tenant: string) => `tenant:${tenant}`,
      life: "hours",
      tags: (tenant: string) => [`tenant:${tenant}`],
    },
    async (tenant: string) => {
      tenantSecretLoads += 1;
      // Deliberate variable async jitter to stress interleaved concurrent execution
      await new Promise((r) => setTimeout(r, tenant === "acme" ? 12 : 4));
      return { tenant, iban: tenantSecrets[tenant] ?? "NONE" };
    }
  );

  // Enforce BOTH session identity AND host tenant authorization inside `resolveSubject`!
  const epoch = createCookieEpochManager({
    secret: EPOCH_SECRET,
    cookieName: "__rc_ep",
    resolveSubject: (req) => {
      const sid = readCookie(req, "sid");
      const session = sid ? sessions.get(sid) : null;
      if (!session) return null;
      const hostTenant = new URL(req.url).hostname.split(".")[0];
      // Cross-tenant authorization gate: session MUST belong to the requested tenant host!
      if (hostTenant !== session.tenant) return null;
      return `${session.tenant}:${session.userId}`;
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
        buildVersion: "ct-v1",
        sharedCache: sharedL2.cache,
        storage,
        epoch,
        csp: {
          secret: CSP_SECRET,
          middleware: { CspNonce, getCspNonce, inheritCspNonce },
        },
      }),
      render(),
    ],
  });

  router.mount("https://:tenant.saas.example/app", (sub) => {
    // 1. Authenticated tenant workspace combining shared plans + tenant-isolated secrets + per-user identity
    sub.get("/vault", {
      middleware: [cache({ scope: "private", ttl: 300 })],
      async handler(context) {
        const tenant = context.params.tenant;
        const sid = readCookie(context.request, "sid");
        const session = sid ? sessions.get(sid) : null;
        if (!session || session.tenant !== tenant) {
          return new Response("Forbidden: cross-tenant access denied", {
            status: 403,
            headers: { "cache-control": "private, no-store" },
          });
        }
        const [plans, secret] = await Promise.all([
          loadPlatformPlans(),
          loadTenantSecret(tenant),
        ]);
        const nonce = getCspNonce(context);
        return context.render(
          createElement(
            "html",
            undefined,
            createElement(
              "body",
              undefined,
              createElement(
                "main",
                undefined,
                `Vault[${tenant}|${session.userId}] iban=${secret.iban} plan=$${plans.proUsd}`
              ),
              createElement("script", {
                nonce,
                innerHTML: unsafeHTML(
                  `window.__VAULT__=${JSON.stringify(tenant + ":" + session.userId)};`
                ),
              })
            )
          )
        );
      },
    });

    // 2. Attempted cross-host Frame inclusion of another tenant's private Frame!
    sub.get("/try-steal-other-tenant", {
      handler(context) {
        const nonce = getCspNonce(context);
        return context.render(
          createElement(
            "html",
            undefined,
            createElement(
              "body",
              undefined,
              createElement(
                "h1",
                undefined,
                `Attacker on ${context.params.tenant}`
              ),
              createElement("script", {
                nonce,
                innerHTML: unsafeHTML("window.__ATK__=1;"),
              }),
              createElement(Frame, {
                name: "stolen",
                src: "https://globex.saas.example/app/frames/private-iban",
              })
            )
          )
        );
      },
    });

    sub.get("/frames/private-iban", {
      middleware: [cache({ scope: "private", ttl: 300 })],
      async handler(context) {
        const tenant = context.params.tenant;
        const sid = readCookie(context.request, "sid");
        const session = sid ? sessions.get(sid) : null;
        const nonce = getCspNonce(context);
        if (!session || session.tenant !== tenant) {
          context.cache.noStore();
          return context.render(
            createElement(
              "aside",
              undefined,
              "UNAUTHENTICATED_DENIED",
              createElement("script", {
                nonce,
                innerHTML: unsafeHTML("window.__DENIED__=1;"),
              })
            )
          );
        }
        const secret = await loadTenantSecret(tenant);
        return context.render(
          createElement("aside", undefined, `IBAN=${secret.iban}`)
        );
      },
    });

    // 3. Public route mistakenly embedding a blocking private tenant `<Frame>`:
    //    MUST fail closed (bail out outer public cache so tenant secrets NEVER enter public L1/L2/R2!)
    sub.get("/public-with-private-hole", {
      middleware: [
        cache({
          scope: "public",
          ttl: 300,
          storage: { ttl: 3600, version: "pub-v1" },
        }),
      ],
      handler(context) {
        const nonce = getCspNonce(context);
        return context.render(
          createElement(
            "html",
            undefined,
            createElement(
              "body",
              undefined,
              createElement("p", undefined, `Host=${context.params.tenant}`),
              createElement("script", {
                nonce,
                innerHTML: unsafeHTML("window.__PUB__=1;"),
              }),
              createElement(Frame, {
                name: "iban",
                src: "/app/frames/private-iban",
              })
            )
          )
        );
      },
    });

    // 4. Tenant-scoped secret rotation & shared plan invalidation
    sub.post("/rotate-iban", {
      async handler(context) {
        const tenant = context.params.tenant;
        tenantSecrets[tenant] = `${tenant.toUpperCase()}_NEW_IBAN_7777`;
        await context.cache.invalidate({
          tags: [`tenant:${tenant}`],
          bumpEpoch: true,
          mode: "purge",
        });
        return new Response("rotated");
      },
    });

    sub.post("/update-plans", {
      async handler(context) {
        sharedPlanPrice = 149;
        await context.cache.invalidate({
          tags: ["platform:plans"],
          mode: "purge",
        });
        return new Response("plans-updated");
      },
    });
  });

  // ── Attack 1: 20 concurrent interleaved requests across `acme` (Alice & Charlie) and `globex` (Bob) ──
  const burstJobs = Array.from({ length: 20 }, (_, i) => {
    const isAcme = i % 2 === 0;
    const isCharlie = isAcme && i % 4 === 2;
    const tenant = isAcme ? "acme" : "globex";
    const sid = isAcme
      ? isCharlie
        ? "sid_charlie_acme"
        : "sid_alice_acme"
      : "sid_bob_globex";
    const expectedUser = isAcme ? (isCharlie ? "charlie" : "alice") : "bob";
    const expectedIban = isAcme
      ? "ACME_SECRET_IBAN_9911"
      : "GLOBEX_SECRET_IBAN_4422";
    const forbiddenIban = isAcme
      ? "GLOBEX_SECRET_IBAN_4422"
      : "ACME_SECRET_IBAN_9911";
    return {
      req: new Request(`https://${tenant}.saas.example/app/vault`, {
        headers: { cookie: `sid=${sid}` },
      }),
      tenant,
      expectedUser,
      expectedIban,
      forbiddenIban,
    };
  });

  const burstRes = await Promise.all(burstJobs.map((j) => router.fetch(j.req)));
  const burstNonces = burstRes.map((r) => extractCspNonce(r));
  const burstHtmls = await Promise.all(burstRes.map((r) => r.text()));
  await wait.flush();

  assert.equal(
    new Set(burstNonces).size,
    20,
    "Every concurrent tenant response must have a unique CSP nonce"
  );
  for (let i = 0; i < burstJobs.length; i++) {
    const j = burstJobs[i]!;
    const html = burstHtmls[i]!;
    assert.equal(burstRes[i]!.status, 200);
    assert.ok(
      html.includes(
        `Vault[${j.tenant}|${j.expectedUser}] iban=${j.expectedIban} plan=$99`
      ),
      `Job ${i} mismatch: ${html}`
    );
    assert.equal(
      html.includes(j.forbiddenIban),
      false,
      `CROSS-TENANT CONTAMINATION DETECTED in job ${i}!`
    );
    assert.equal(html.includes(sentinel.text), false);
    assert.ok(extractTagNonces(html).every((n) => n === burstNonces[i]));
  }
  assert.equal(
    sharedPlanLoads,
    1,
    "Platform shared `loadPlatformPlans` must run ONCE across all 20 multi-tenant requests"
  );
  // Cold concurrent burst allows at most 1 load per distinct concurrent HTTP requestToken (workerd IoContext safety)
  assert.ok(
    tenantSecretLoads >= 2 && tenantSecretLoads <= 3,
    `Expected 2-3 cold tenant loads (acme + globex, workerd IoContext-safe), got ${tenantSecretLoads}`
  );
  const tenantLoadsAfterWarmup = tenantSecretLoads;

  // Second 10-request interleaved wave MUST trigger ZERO additional DB loads across both tenants!
  const warmWave = await Promise.all(
    burstJobs.slice(0, 10).map((j) => router.fetch(j.req.clone()))
  );
  await Promise.all(warmWave.map((r) => r.text()));
  assert.equal(sharedPlanLoads, 1);
  assert.equal(tenantSecretLoads, tenantLoadsAfterWarmup);

  // ── Attack 2: Cross-tenant host access + spoofed `X-Forwarded-Host` + replayed `__rc_ep` ──
  const aliceRotRes = await router.fetch(
    new Request("https://acme.saas.example/app/rotate-iban", {
      method: "POST",
      headers: { cookie: "sid=sid_alice_acme" },
    })
  );
  const aliceEpochCookie = (aliceRotRes.headers.get("set-cookie") ?? "").split(
    ";"
  )[0]!;
  assert.ok(aliceEpochCookie.startsWith("__rc_ep="));
  await wait.flush();

  // Bob (globex) tries accessing acme.saas.example with Bob's session + Alice's stolen __rc_ep -> 403!
  const crossHostAttack = await router.fetch(
    new Request("https://acme.saas.example/app/vault", {
      headers: {
        cookie: `sid=sid_bob_globex; ${aliceEpochCookie}`,
        "x-forwarded-host": "globex.saas.example",
      },
    })
  );
  assert.equal(crossHostAttack.status, 403);
  assert.equal((await crossHostAttack.text()).includes("ACME_"), false);

  // Bob (globex) sends Alice's stolen __rc_ep on globex.saas.example -> BYPASS (fail-closed, zero Acme data)!
  const replayOnGlobex = await router.fetch(
    new Request("https://globex.saas.example/app/vault", {
      headers: { cookie: `sid=sid_bob_globex; ${aliceEpochCookie}` },
    })
  );
  assert.equal(replayOnGlobex.status, 200);
  assert.equal(replayOnGlobex.headers.get("x-remix-cache"), "BYPASS");
  const replayHtml = await replayOnGlobex.text();
  assert.match(replayHtml, /GLOBEX_SECRET_IBAN_4422/);
  assert.equal(replayHtml.includes("ACME_"), false);

  // ── Attack 3: Cross-host `<Frame>` inclusion attempt strips cookies so `globex` NEVER leaks IBAN into `acme`! ──
  const stealFrameRes = await router.fetch(
    new Request("https://acme.saas.example/app/try-steal-other-tenant", {
      headers: { cookie: "sid=sid_bob_globex" },
    })
  );
  const stealHtml = await stealFrameRes.text();
  assert.match(stealHtml, /UNAUTHENTICATED_DENIED/);
  assert.equal(stealHtml.includes("GLOBEX_SECRET_IBAN"), false);

  // ── Attack 4: External probe to `/__rc/*` synthetic cache URL returns 404! ──
  const probeRes = await router.fetch(
    new Request("https://acme.saas.example/__rc/ct-v1/pub/_doc/~/app/vault")
  );
  assert.equal(probeRes.status, 404);
  assert.equal(probeRes.headers.get("cache-control"), "private, no-store");

  // ── Attack 5: Public page embedding a blocking private tenant `<Frame>` bails out of public cache! ──
  const pubPrivAlice = await router.fetch(
    new Request("https://acme.saas.example/app/public-with-private-hole", {
      headers: { cookie: "sid=sid_alice_acme" },
    })
  );
  assert.match(await pubPrivAlice.text(), /IBAN=ACME_NEW_IBAN_7777/);
  await wait.flush();

  const pubPrivAnon = await router.fetch(
    new Request("https://acme.saas.example/app/public-with-private-hole")
  );
  assert.equal(pubPrivAnon.headers.get("x-remix-cache"), "MISS");
  const pubPrivAnonHtml = await pubPrivAnon.text();
  assert.match(pubPrivAnonHtml, /UNAUTHENTICATED_DENIED/);
  assert.equal(
    pubPrivAnonHtml.includes("ACME_NEW_IBAN"),
    false,
    "Anonymous visitor must NEVER see tenant IBAN cached from Alice's earlier request!"
  );

  // ── Attack 6: Tenant invalidation isolation vs shared platform plan invalidation ──
  // Alice's earlier `/rotate-iban` invalidated ONLY `tenant:acme` -> Bob's `globex` vault is STILL L1-HIT!
  const bobStillHit = await router.fetch(
    new Request("https://globex.saas.example/app/vault", {
      headers: { cookie: "sid=sid_bob_globex" },
    })
  );
  assert.equal(bobStillHit.headers.get("x-remix-cache"), "L1-HIT");
  assert.match(await bobStillHit.text(), /GLOBEX_SECRET_IBAN_4422 plan=\$99/);

  // Alice sees her rotated `ACME_NEW_IBAN_7777` while `loadPlatformPlans` stays cached ($99)!
  const aliceAfterRot = await router.fetch(
    new Request("https://acme.saas.example/app/vault", {
      headers: { cookie: `sid=sid_alice_acme; ${aliceEpochCookie}` },
    })
  );
  assert.equal(aliceAfterRot.headers.get("x-remix-cache"), "MISS");
  assert.match(await aliceAfterRot.text(), /ACME_NEW_IBAN_7777 plan=\$99/);
  await wait.flush();
  assert.equal(sharedPlanLoads, 1);
  assert.equal(
    tenantSecretLoads,
    tenantLoadsAfterWarmup + 1,
    "Only rotated acme tenant secret should re-fetch (globex stays cached!)"
  );

  // Platform-wide shared plan update ($99 -> $149) refreshes BOTH `acme` AND `globex` vaults while keeping IBANs isolated!
  await router.fetch(
    new Request("https://acme.saas.example/app/update-plans", {
      method: "POST",
    })
  );
  await wait.flush();

  const alicePlanUpdated = await router.fetch(
    new Request("https://acme.saas.example/app/vault", {
      headers: { cookie: `sid=sid_alice_acme; ${aliceEpochCookie}` },
    })
  );
  assert.equal(alicePlanUpdated.headers.get("x-remix-cache"), "MISS");
  assert.match(await alicePlanUpdated.text(), /ACME_NEW_IBAN_7777 plan=\$149/);

  const bobPlanUpdated = await router.fetch(
    new Request("https://globex.saas.example/app/vault", {
      headers: { cookie: "sid=sid_bob_globex" },
    })
  );
  assert.equal(bobPlanUpdated.headers.get("x-remix-cache"), "MISS");
  assert.match(
    await bobPlanUpdated.text(),
    /GLOBEX_SECRET_IBAN_4422 plan=\$149/
  );
  assert.equal(sharedPlanLoads, 2);
  assert.equal(
    tenantSecretLoads,
    tenantLoadsAfterWarmup + 1,
    "Shared plan purge must NOT re-fetch cached tenant secrets!"
  );
});

test("Cache Invalidation & Refresh Deep E2E: Coalesced SWR Refresh Burst, Failed-500 Refresh Preservation, SWR-vs-InvalidationFence Race, `revalidateTag` SWR vs Purge, `updateTag` Action RYOW, `revalidatePath` Page vs Layout Cascade, `refresh()`, and On-Demand Revalidation", async () => {
  resetTagManifest();
  resetDataCache();

  let clockMs = Date.now();
  const mockR2 = createMockR2Bucket();
  const storage = createR2CacheStorage(mockR2.bucket, { prefix: "rc-inv" });
  const sharedL2 = createMockCacheApi();
  const wait = createWaitUntilCollector();

  let swrRev = 1;
  let swrRenders = 0;
  let swrFailMode = false;
  let swrDelayMs = 0;

  let docVersion = 1;
  let docReads = 0;
  const loadDoc = cachedLoader(
    {
      name: "inv-doc",
      key: (slug: string) => slug,
      life: "hours",
      tags: (slug: string) => [`doc:${slug}`],
    },
    async (slug: string) => {
      docReads += 1;
      return { slug, ver: docVersion };
    }
  );

  const router = createRouter({
    middleware: [
      remixCache({
        ctx: wait.ctx,
        buildVersion: "inv-v1",
        sharedCache: sharedL2.cache,
        // revalidatePath below writes to the unprefixed tag store.
        r2: mockR2.bucket,
        storage,
        nowMs: () => clockMs,
      }),
      render(),
    ],
  });

  // 1. SWR test route supporting burst coalescing, 500 failure resilience, and SWR-vs-mutation fence race
  router.get("/swr-article", {
    middleware: [
      cache({
        ttl: 10,
        swr: 120,
        tags: ["article:1"],
        storage: { ttl: 10, swr: 120, version: "art-v1" },
      }),
    ],
    async handler(context) {
      swrRenders += 1;
      const snap = swrRev;
      if (swrDelayMs > 0) {
        await new Promise((r) => setTimeout(r, swrDelayMs));
      }
      if (swrFailMode) {
        return new Response("Upstream 500 boom", { status: 500 });
      }
      return context.render(
        createElement(
          "article",
          undefined,
          `Article rev=${snap} render=#${swrRenders}`
        )
      );
    },
  });

  router.post("/swr-article/mutate", {
    async handler(context) {
      swrRev += 1;
      await context.cache.invalidate({
        tags: ["article:1"],
        paths: ["/swr-article"],
        mode: "purge",
      });
      return new Response("ok");
    },
  });

  // 2. Hierarchical routes using real `buildImplicitPathTags()` for `revalidatePath` page vs layout + single-locale vs CJK!
  let listRenders = 0;
  let detailRenders = 0;
  let detailZhRenders = 0;
  let cjkRenders = 0;

  router.get("/guides", {
    middleware: [
      cache({
        ttl: 300,
        tags: buildImplicitPathTags("/guides", { locale: "en" }),
      }),
    ],
    handler(context) {
      listRenders += 1;
      return context.render(
        createElement("h1", undefined, `Guides #${listRenders}`)
      );
    },
  });
  router.get("/guides/caching", {
    middleware: [
      cache({
        ttl: 300,
        tags: buildImplicitPathTags("/guides/caching", { locale: "en" }),
      }),
    ],
    handler(context) {
      detailRenders += 1;
      return context.render(
        createElement("h1", undefined, `Guide Caching EN #${detailRenders}`)
      );
    },
  });
  router.get("/zh/guides/caching", {
    middleware: [
      cache({
        ttl: 300,
        tags: buildImplicitPathTags("/guides/caching", { locale: "zh" }),
      }),
    ],
    handler(context) {
      detailZhRenders += 1;
      return context.render(
        createElement("h1", undefined, `缓存指南 ZH #${detailZhRenders}`)
      );
    },
  });
  router.get("/guides/造纸工艺", {
    middleware: [
      cache({
        ttl: 300,
        tags: buildImplicitPathTags("/guides/造纸工艺", { locale: "zh" }),
      }),
    ],
    handler(context) {
      cjkRenders += 1;
      return context.render(
        createElement("h1", undefined, `造纸工艺 #${cjkRenders}`)
      );
    },
  });

  // ── A. Coalesced SWR Refresh Burst: 10 concurrent `L1-STALE` requests trigger ONLY 1 background refresh! ──
  const warm1 = await router.fetch(
    new Request("https://inv.example.com/swr-article")
  );
  assert.equal(warm1.headers.get("x-remix-cache"), "MISS");
  assert.match(await warm1.text(), /Article rev=1 render=#1/);
  await wait.flush();

  clockMs += 15_000; // Past 10s TTL, inside 120s SWR
  swrRev = 2;
  swrDelayMs = 20;
  const staleBurst = await Promise.all(
    Array.from({ length: 10 }, () =>
      router.fetch(new Request("https://inv.example.com/swr-article"))
    )
  );
  const staleTexts = await Promise.all(staleBurst.map((r) => r.text()));
  await wait.flush();
  swrDelayMs = 0;

  assert.ok(
    staleBurst.every((r) => r.headers.get("x-remix-cache") === "L1-STALE"),
    "All 10 concurrent stale callers must get immediate L1-STALE without blocking"
  );
  assert.ok(staleTexts.every((t) => t.includes("Article rev=1")));
  assert.equal(
    swrRenders,
    2,
    "10 concurrent L1-STALE requests must coalesce into EXACTLY 1 background refresh!"
  );

  const afterCoalescedRefresh = await router.fetch(
    new Request("https://inv.example.com/swr-article")
  );
  assert.equal(afterCoalescedRefresh.headers.get("x-remix-cache"), "L1-HIT");
  assert.match(await afterCoalescedRefresh.text(), /Article rev=2 render=#2/);

  // ── B. Failed 500 Background SWR Refresh Preserves Stale Entry (Fail-Closed!) ──
  clockMs += 15_000; // Stale again
  swrFailMode = true;
  const staleDuring500 = await router.fetch(
    new Request("https://inv.example.com/swr-article")
  );
  assert.equal(staleDuring500.headers.get("x-remix-cache"), "L1-STALE");
  assert.match(await staleDuring500.text(), /Article rev=2/);
  await wait.flush(); // Background refresh returned 500 -> MUST NOT overwrite cache!

  swrFailMode = false;
  swrRev = 3;
  // Stale rev=2 is STILL intact (not replaced by 500!), and triggers clean refresh to rev=3!
  const recoveredStale = await router.fetch(
    new Request("https://inv.example.com/swr-article")
  );
  assert.equal(recoveredStale.status, 200);
  assert.equal(recoveredStale.headers.get("x-remix-cache"), "L1-STALE");
  assert.match(await recoveredStale.text(), /Article rev=2/);
  await wait.flush();

  const afterRecovery = await router.fetch(
    new Request("https://inv.example.com/swr-article")
  );
  assert.equal(afterRecovery.headers.get("x-remix-cache"), "L1-HIT");
  assert.match(await afterRecovery.text(), /Article rev=3/);

  // ── C. InvalidationFence vs In-Flight Background SWR Refresh Race! ──
  //    Stale GET starts a slow background SWR refresh capturing rev=3, while a concurrent
  //    POST mutation bumps rev=4 & purges! The slow background refresh MUST NOT overwrite rev=4!
  clockMs += 15_000;
  swrDelayMs = 35;
  const triggerRaceStale = await router.fetch(
    new Request("https://inv.example.com/swr-article")
  );
  assert.equal(triggerRaceStale.headers.get("x-remix-cache"), "L1-STALE");
  await triggerRaceStale.text();

  // While slow background SWR refresh is mid-flight, mutate to rev=4!
  await new Promise((r) => setTimeout(r, 8));
  await router.fetch(
    new Request("https://inv.example.com/swr-article/mutate", {
      method: "POST",
    })
  );
  await wait.flush(); // Slow SWR refresh finishes AFTER mutation -> blocked by InvalidationFence!
  swrDelayMs = 0;

  const afterFenceRace = await router.fetch(
    new Request("https://inv.example.com/swr-article")
  );
  assert.equal(afterFenceRace.headers.get("x-remix-cache"), "MISS");
  assert.match(
    await afterFenceRace.text(),
    /Article rev=4/,
    "Pre-mutation background SWR refresh must NEVER overwrite post-mutation cache!"
  );
  await wait.flush();

  // ── D. `revalidateTag()` (SWR soft vs `mode: "purge"` hard) + `updateTag()` Action RYOW + `refresh()` ──
  await runWithCacheContext(
    {
      r2: mockR2.bucket,
      sharedCache: sharedL2.cache,
      execCtx: wait.ctx,
      isolated: true,
    },
    async () => {
      const d1 = await loadDoc("handbook");
      assert.equal(d1.ver, 1);
      assert.equal(docReads, 1);
    }
  );
  await wait.flush();

  // `updateTag()` outside action phase MUST throw!
  await assert.rejects(
    () =>
      runWithCacheContext(
        { r2: mockR2.bucket, phase: "render", isolated: true },
        () => updateTag("doc:handbook")
      ),
    /action/i
  );

  // `createServerAction` + `updateTag()`: immediate same-request RYOW!
  const updateDocAction = createServerAction(async () => {
    docVersion = 2;
    await updateTag("doc:handbook");
    const sameReqRead = await loadDoc("handbook");
    return new Response(JSON.stringify({ ver: sameReqRead.ver }), {
      headers: { "content-type": "application/json" },
    });
  });

  const actionRes = await runWithCacheContext(
    {
      r2: mockR2.bucket,
      sharedCache: sharedL2.cache,
      execCtx: wait.ctx,
      isolated: true,
    },
    () =>
      updateDocAction(
        new Request("https://inv.example.com/actions/doc", { method: "POST" })
      )
  );
  const actionJson = (await actionRes.json()) as { ver: number };
  assert.equal(
    actionJson.ver,
    2,
    "updateTag() must deliver same-request RYOW!"
  );
  assert.equal(docReads, 2);
  await wait.flush();

  // `refresh()` marks dynamic-only action revalidation WITHOUT evicting cached `doc:handbook`!
  const pingAction = createServerAction(async () => {
    refresh();
    return new Response("pong");
  });
  const pingRes = await runWithCacheContext(
    {
      r2: mockR2.bucket,
      sharedCache: sharedL2.cache,
      execCtx: wait.ctx,
      isolated: true,
    },
    () =>
      pingAction(
        new Request("https://inv.example.com/actions/ping", { method: "POST" })
      )
  );
  assert.equal(pingRes.headers.get(ACTION_REVALIDATED_HEADER), "dynamic-only");
  await runWithCacheContext(
    {
      r2: mockR2.bucket,
      sharedCache: sharedL2.cache,
      execCtx: wait.ctx,
      isolated: true,
    },
    async () => {
      const stillCached = await loadDoc("handbook");
      assert.equal(stillCached.ver, 2);
      assert.equal(docReads, 2, "refresh() must NOT clear cached static data!");
    }
  );

  // `revalidateTag("doc:handbook", { mode: "purge" })` forces hard reload (`ver=3`)!
  docVersion = 3;
  await runWithCacheContext(
    {
      r2: mockR2.bucket,
      sharedCache: sharedL2.cache,
      execCtx: wait.ctx,
      isolated: true,
    },
    () => revalidateTag("doc:handbook", { mode: "purge" })
  );
  await wait.flush();

  await runWithCacheContext(
    {
      r2: mockR2.bucket,
      sharedCache: sharedL2.cache,
      execCtx: wait.ctx,
      isolated: true,
    },
    async () => {
      const reloaded = await loadDoc("handbook");
      assert.equal(reloaded.ver, 3);
      assert.equal(docReads, 3);
    }
  );

  // ── E. On-Demand Revalidation (`isOnDemandRevalidate: true`) bypasses warm cache & writes fresh value! ──
  docVersion = 4;
  await runWithCacheContext(
    {
      r2: mockR2.bucket,
      sharedCache: sharedL2.cache,
      execCtx: wait.ctx,
      isOnDemandRevalidate: true,
      isolated: true,
    },
    async () => {
      const fresh = await loadDoc("handbook");
      assert.equal(fresh.ver, 4);
      assert.equal(docReads, 4);
    }
  );
  await wait.flush();

  // Subsequent normal read immediately hits the newly written `ver=4` with 0 DB reads!
  await runWithCacheContext(
    {
      r2: mockR2.bucket,
      sharedCache: sharedL2.cache,
      execCtx: wait.ctx,
      isolated: true,
    },
    async () => {
      const hit = await loadDoc("handbook");
      assert.equal(hit.ver, 4);
      assert.equal(docReads, 4);
    }
  );

  // ── F. `revalidatePath`: single-locale vs all-locale, exact `"page"` vs cascading `"layout"` across ASCII & CJK! ──
  for (const p of [
    "/guides",
    "/guides/caching",
    "/zh/guides/caching",
    "/guides/造纸工艺",
  ]) {
    const r = await router.fetch(new Request(`https://inv.example.com${p}`));
    assert.equal(r.status, 200);
    await r.text();
    await wait.flush();
  }
  assert.deepEqual(
    [listRenders, detailRenders, detailZhRenders, cjkRenders],
    [1, 1, 1, 1]
  );

  // 1. Single-locale `revalidatePath("/guides/caching", { locale: "zh", mode: "purge" })`:
  //    Evicts ONLY `/zh/guides/caching` while keeping EN `/guides/caching` warm (`L1-HIT`)!
  await runWithCacheContext(
    { r2: mockR2.bucket, execCtx: wait.ctx, isolated: true },
    () =>
      revalidatePath("/guides/caching", {
        type: "page",
        locale: "zh",
        mode: "purge",
      })
  );
  const enStillWarm = await router.fetch(
    new Request("https://inv.example.com/guides/caching")
  );
  assert.equal(enStillWarm.headers.get("x-remix-cache"), "L1-HIT");
  await enStillWarm.text();

  const zhPurged = await router.fetch(
    new Request("https://inv.example.com/zh/guides/caching")
  );
  assert.equal(zhPurged.headers.get("x-remix-cache"), "MISS");
  await zhPurged.text();
  await wait.flush();
  assert.equal(detailRenders, 1);
  assert.equal(detailZhRenders, 2);

  // 2. Exact `"page"` revalidation on `/guides/caching` leaves `/guides` and `/guides/造纸工艺` warm!
  await runWithCacheContext(
    { r2: mockR2.bucket, execCtx: wait.ctx, isolated: true },
    () => revalidatePath("/guides/caching", { type: "page", mode: "purge" })
  );
  const guidesStillHit = await router.fetch(
    new Request("https://inv.example.com/guides")
  );
  assert.equal(guidesStillHit.headers.get("x-remix-cache"), "L1-HIT");
  await guidesStillHit.text();

  const detailRefreshed = await router.fetch(
    new Request("https://inv.example.com/guides/caching")
  );
  assert.equal(detailRefreshed.headers.get("x-remix-cache"), "MISS");
  await detailRefreshed.text();
  await wait.flush();
  assert.equal(detailRenders, 2);

  // 3. Cascading `"layout"` revalidation on `/guides` invalidates `/guides`, `/guides/caching`, `/zh/guides/caching`, AND CJK `/guides/造纸工艺`!
  await runWithCacheContext(
    { r2: mockR2.bucket, execCtx: wait.ctx, isolated: true },
    () => revalidatePath("/guides", { type: "layout", mode: "purge" })
  );
  for (const p of [
    "/guides",
    "/guides/caching",
    "/zh/guides/caching",
    "/guides/造纸工艺",
  ]) {
    const r = await router.fetch(new Request(`https://inv.example.com${p}`));
    assert.equal(
      r.headers.get("x-remix-cache"),
      "MISS",
      `Expected layout purge on /guides to evict ${p}`
    );
    await r.text();
    await wait.flush();
  }
  assert.equal(listRenders, 2);
  assert.equal(detailRenders, 3);
  assert.equal(detailZhRenders, 3);
  assert.equal(cjkRenders, 2);
});
