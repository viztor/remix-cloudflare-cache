/**
 * Milestone 3 Tests:
 * 1. `createEdgeFrameResolver` + `app.createFrameResolver` (Mode 1 single-RTT
 *    server-streamed public, segment, and Cookie-Epoch user `<Frame>` islands
 *    with exact `X-Remix-Frame: true`, `X-Remix-Target`, and zero `"0"` downgrade).
 * 2. `storage: "scoped-edge"` for authenticated private JSON APIs & partial
 *    `<Frame>` reloads (`EdgeCache` Tiered Cache + `ctx.props` isolation +
 *    `getVerifiedScope()` + inward Cookie/Authorization/Range/Top-Frame-Src
 *    stripping + strict `private, no-cache, no-store, must-revalidate` outward
 *    headers + hybrid `buildScopeEdgeTag` multi-device webhook purge).
 * 3. Universal inbound `Range` stripping before `EdgeCache` + automatic
 *    `v-${versionId}` `Cache-Tag` deploy rollback tagging.
 */

import assert from "node:assert/strict";

import { test } from "vite-plus/test";

import {
  createCloudflareRemixApp,
  createEdgeFrameResolver,
  resetApiStoreState,
  resetHtmlStoreState,
  resetScopedStoreState,
  type CloudflareRemixApp,
  type R2BucketLike,
} from "../src/cloudflare.ts";
import {
  buildScopeEdgeTag,
  buildUserEpochSetCookie,
  getRequestCacheContext,
  getVerifiedScope,
  jsonResponse,
  resetDataCache,
  resetTagManifest,
  revalidateTag,
  rotateUserCacheEpoch,
} from "../src/index.ts";
import {
  createMockR2Bucket,
  createMockWorkerEntrypointBase,
  createMockWorkersCacheRuntime,
} from "../src/testing.ts";

type TestEnv = {
  CACHE: R2BucketLike;
  SESSION_SECRET: string;
  VERSION: string;
  REMIX_CACHE_ENV?: string;
};

function parseCookieHeader(req: Request, name: string): string | null {
  const raw = req.headers.get("cookie") ?? "";
  for (const part of raw.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    if (part.slice(0, idx).trim() === name) {
      return part.slice(idx + 1).trim();
    }
  }
  return null;
}

function extractSetCookiePair(
  headers: Headers,
  cookieName: string
): string | null {
  const header = headers.get("set-cookie");
  if (!header) return null;
  for (const chunk of header.split(/,(?=\s*[^;,]+=)/)) {
    const firstPart = chunk.split(";")[0]?.trim() ?? "";
    if (firstPart.startsWith(`${cookieName}=`)) {
      return firstPart;
    }
  }
  return null;
}

async function readFrameBody(
  body: string | ReadableStream<Uint8Array>
): Promise<string> {
  if (typeof body === "string") return body;
  return await new Response(body).text();
}

test("Milestone 3: createEdgeFrameResolver + app.createFrameResolver stream public, segment, and Cookie-Epoch user <Frame> islands via EdgeCache", async () => {
  resetDataCache();
  resetHtmlStoreState();
  resetApiStoreState();
  resetScopedStoreState();
  resetTagManifest();

  const WorkerEntrypointBase = createMockWorkerEntrypointBase();
  const r2 = createMockR2Bucket();
  let pricingRenders = 0;
  let promoRenders = 0;
  let cartRenders = 0;
  let liveRenders = 0;
  const seenHeaders: Array<{
    path: string;
    cookie: string | null;
    auth: string | null;
    range: string | null;
    topSrc: string | null;
    frame: string | null;
    target: string | null;
    scope: ReturnType<typeof getVerifiedScope>;
  }> = [];

  const cartItems = new Map<string, string[]>([
    ["alice", ["loom-1"]],
    ["bob", ["yarn-9"]],
  ]);

  const renderFrameRouter = async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const verified = getVerifiedScope();
    seenHeaders.push({
      path: url.pathname,
      cookie: request.headers.get("cookie"),
      auth: request.headers.get("authorization"),
      range: request.headers.get("range"),
      topSrc: request.headers.get("x-remix-top-frame-src"),
      frame: request.headers.get("x-remix-frame"),
      target: request.headers.get("x-remix-target"),
      scope: verified,
    });

    if (url.pathname === "/frames/pricing") {
      pricingRenders += 1;
      return new Response(
        `<section data-pricing="${pricingRenders}" data-target="${request.headers.get("x-remix-target") ?? "top"}">$99/mo</section>`,
        {
          headers: { "content-type": "text/html; charset=utf-8" },
        }
      );
    }

    if (url.pathname === "/frames/promo") {
      promoRenders += 1;
      return new Response(
        `<aside data-promo="${promoRenders}">cohort</aside>`,
        {
          headers: { "content-type": "text/html; charset=utf-8" },
        }
      );
    }

    if (url.pathname === "/frames/me/cart") {
      cartRenders += 1;
      const uid = verified?.id ?? parseCookieHeader(request, "__session");
      if (!uid) {
        return new Response(`<div data-cart="guest">Sign in</div>`, {
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      }
      const items = cartItems.get(uid) ?? [];
      return new Response(
        `<div data-user="${uid}" data-epoch="${verified?.epoch ?? "bypass"}" data-render="${cartRenders}">${items.join(",")}</div>`,
        {
          headers: { "content-type": "text/html; charset=utf-8" },
        }
      );
    }

    if (url.pathname === "/frames/live-clock") {
      liveRenders += 1;
      return new Response(`<time data-live="${liveRenders}">now</time>`, {
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    }

    return new Response("Not found", { status: 404 });
  };

  let lastCrossOriginErrorMessage = "";
  let standaloneResult = "";

  const app: CloudflareRemixApp<TestEnv, { locale: string }> =
    createCloudflareRemixApp<TestEnv, { locale: string }>({
      config: { namespace: "acme" },
      getBucket: (env) => env.CACHE,
      getVersionId: (env) => env.VERSION,
      resolveProps: () => ({ locale: "en" }),
      ruleOptions: {
        baseTags: ["app"],
        scopeHashSecret: (env) => env.SESSION_SECRET,
      },
      rules: [
        {
          name: "catalog-shell",
          kind: "private",
          match: "/catalog",
        },
        {
          name: "frame-pricing",
          kind: "frame",
          match: "/frames/pricing",
          scope: "public-ignore-auth",
          policy: {
            freshSec: 300,
            staleSec: 3600,
            staleIfErrorSec: 86_400,
            browser: "public, max-age=0, must-revalidate",
          },
          tags: () => ["pricing"],
        },
        {
          name: "frame-promo",
          kind: "frame",
          match: "/frames/promo",
          scope: "segment",
          policy: {
            freshSec: 300,
            staleSec: 3600,
            staleIfErrorSec: 0,
            browser: "private, max-age=0, must-revalidate",
          },
          resolveScope: ({ request }) => {
            const plan = parseCookieHeader(request, "plan") ?? "free";
            return { scope: "segment", id: `plan:${plan}` };
          },
        },
        {
          name: "frame-cart",
          kind: "frame",
          match: "/frames/me/cart",
          scope: "user",
          storage: "scoped-edge",
          policy: {
            freshSec: 120,
            staleSec: 600,
            staleIfErrorSec: 0,
            browser: "private, no-cache, no-store, must-revalidate",
          },
          resolveScope: ({ request }) => {
            const uid = parseCookieHeader(request, "__session");
            return uid ? { scope: "user", id: uid } : null;
          },
        },
      ],
      htmlRouter: { fetch: renderFrameRouter },
      dataRouter: { fetch: () => new Response("Not found", { status: 404 }) },
      privateRouter: {
        async fetch(request) {
          const url = new URL(request.url);
          if (url.pathname === "/catalog") {
            const resolveFrame = app.createFrameResolver(request);
            const [pricing, promo, cart, live] = await Promise.all([
              resolveFrame("/frames/pricing", "pricing-panel").then(
                readFrameBody
              ),
              resolveFrame("/frames/promo", "promo-panel").then(readFrameBody),
              resolveFrame("/frames/me/cart", "cart-panel").then(readFrameBody),
              resolveFrame("/frames/live-clock").then(readFrameBody),
            ]);

            if (url.searchParams.get("check-ssrf") === "1") {
              try {
                await resolveFrame("https://evil.example/frames/steal");
              } catch (err) {
                lastCrossOriginErrorMessage =
                  err instanceof Error ? err.message : String(err);
              }
            }

            if (url.searchParams.get("check-standalone") === "1") {
              const activeCtx = getRequestCacheContext();
              const standalone = createEdgeFrameResolver({
                parentRequest: request,
                env,
                ctx: activeCtx?.execCtx ?? { waitUntil() {} },
                versionId: env.VERSION,
                scopeHashSecret: env.SESSION_SECRET,
                fallbackFetch: renderFrameRouter,
                classifyFrame: () => ({ scope: "public" }),
                props: { locale: "en" },
                streamBody: false,
              });
              const body = await standalone("/frames/pricing", "pricing-panel");
              assert.equal(typeof body, "string");
              standaloneResult = body as string;
            }

            return jsonResponse({ pricing, promo, cart, live });
          }
          return renderFrameRouter(request);
        },
      },
    });

  const { EdgeCache } = app.createEntrypoints(WorkerEntrypointBase);
  const env: TestEnv = {
    CACHE: r2.bucket,
    SESSION_SECRET: "super-secret-frame-key",
    VERSION: "v1",
  };
  const runtime = createMockWorkersCacheRuntime<TestEnv>({
    module: { default: app, EdgeCache },
    env,
  });

  // 0. Alice WITHOUT `__u_ep` cookie: user frame MUST bypass EdgeCache (never downgrade to static `"0"`!)
  const aliceNoEpoch = await runtime.fetch(
    new Request("https://shop.example/catalog", {
      headers: { cookie: "__session=alice; plan=pro" },
    })
  );
  const aliceNoEpochBody = (await aliceNoEpoch.json()) as Record<
    string,
    string
  >;
  assert.equal(
    aliceNoEpochBody.cart,
    `<div data-user="alice" data-epoch="bypass" data-render="1">loom-1</div>`
  );
  assert.equal(pricingRenders, 1);
  assert.equal(promoRenders, 1);
  assert.equal(cartRenders, 1);

  // Mint valid signed expiring `__u_ep` cookies for Alice & Bob
  const aliceEp1 = buildUserEpochSetCookie("alice", env.SESSION_SECRET, {
    nonce: "a11ce001",
  });
  const bobEp1 = buildUserEpochSetCookie("bob", env.SESSION_SECRET, {
    nonce: "b0b00001",
  });
  seenHeaders.length = 0;

  // 1. Alice WITH valid `__u_ep` + Cookie + Authorization + Range + X-Remix-Top-Frame-Src
  const alice1 = await runtime.fetch(
    new Request("https://shop.example/catalog?check-ssrf=1", {
      headers: {
        cookie: `__session=alice; plan=pro; __u_ep=${aliceEp1.token}`,
        authorization: "Bearer raw-jwt",
        range: "bytes=0-10",
        "x-remix-top-frame-src": "https://shop.example/catalog",
      },
    })
  );
  await runtime.flush();
  assert.deepEqual(await alice1.json(), {
    pricing: `<section data-pricing="1" data-target="pricing-panel">$99/mo</section>`,
    promo: `<aside data-promo="1">cohort</aside>`,
    cart: `<div data-user="alice" data-epoch="a11ce001" data-render="2">loom-1</div>`,
    live: `<time data-live="2">now</time>`,
  });
  assert.equal(pricingRenders, 1, "Public frame HIT EdgeCache");
  assert.equal(promoRenders, 1, "Pro segment frame HIT EdgeCache");
  assert.equal(cartRenders, 2, "Alice cart MISS under signed epoch a11ce001");
  assert.match(lastCrossOriginErrorMessage, /cross-origin frame/i);

  // Verify Cookie, Authorization, Range, and X-Remix-Top-Frame-Src were NEVER sent into EdgeCache,
  // and exact Remix 3.4 `X-Remix-Frame: true` + `X-Remix-Target: cart-panel` WERE forwarded!
  const aliceCartCall = seenHeaders.find((h) => h.path === "/frames/me/cart");
  assert.ok(aliceCartCall);
  assert.equal(aliceCartCall.cookie, null);
  assert.equal(aliceCartCall.auth, null);
  assert.equal(aliceCartCall.range, null);
  assert.equal(aliceCartCall.topSrc, null);
  assert.equal(aliceCartCall.frame, "true");
  assert.equal(aliceCartCall.target, "cart-panel");
  assert.equal(aliceCartCall.scope?.scope, "user");
  assert.equal(aliceCartCall.scope?.id, "alice");
  assert.equal(aliceCartCall.scope?.epoch, "a11ce001");
  assert.equal(
    aliceCartCall.scope?.edgeTag,
    buildScopeEdgeTag("user", "alice", env.SESSION_SECRET)
  );

  // Shared R2 html/ bucket MUST NOT store per-user or cohort frames!
  for (const key of r2.store.keys()) {
    assert.equal(
      key.includes("cart") || key.includes("promo"),
      false,
      `Per-user / cohort frame must never write to shared R2 html/ (${key})`
    );
  }

  // 2. Bob (also plan=pro) with valid `__u_ep`: pricing & promo HIT EdgeCache; Bob gets isolated cart!
  const bob1 = await runtime.fetch(
    new Request("https://shop.example/catalog", {
      headers: { cookie: `__session=bob; plan=pro; __u_ep=${bobEp1.token}` },
    })
  );
  assert.deepEqual(await bob1.json(), {
    pricing: `<section data-pricing="1" data-target="pricing-panel">$99/mo</section>`,
    promo: `<aside data-promo="1">cohort</aside>`,
    cart: `<div data-user="bob" data-epoch="b0b00001" data-render="3">yarn-9</div>`,
    live: `<time data-live="3">now</time>`,
  });
  assert.equal(pricingRenders, 1);
  assert.equal(promoRenders, 1);
  assert.equal(cartRenders, 3);

  // 3. Guest (plan=free, unauthenticated): pricing HITs, promo MISSes (free cohort), cart fails closed!
  const guest1 = await runtime.fetch(
    new Request("https://shop.example/catalog", {
      headers: { cookie: "plan=free" },
    })
  );
  assert.deepEqual(await guest1.json(), {
    pricing: `<section data-pricing="1" data-target="pricing-panel">$99/mo</section>`,
    promo: `<aside data-promo="2">cohort</aside>`,
    cart: `<div data-cart="guest">Sign in</div>`,
    live: `<time data-live="4">now</time>`,
  });
  assert.equal(promoRenders, 2);
  assert.equal(cartRenders, 4);

  // 4. Alice mutates cart & rotates signed `__u_ep` Cookie-Epoch -> $0 instant RYOW!
  cartItems.set("alice", ["loom-1", "shuttle-4"]);
  const mutHeaders = new Headers();
  const nextEpoch = rotateUserCacheEpoch(
    mutHeaders,
    "alice",
    env.SESSION_SECRET,
    { nonce: "a11ce002" }
  );
  const epochCookiePair = extractSetCookiePair(mutHeaders, "__u_ep");
  assert.ok(epochCookiePair);

  const alice2 = await runtime.fetch(
    new Request("https://shop.example/catalog", {
      headers: { cookie: `__session=alice; plan=pro; ${epochCookiePair}` },
    })
  );
  const alice2Body = (await alice2.json()) as Record<string, string>;
  assert.equal(
    alice2Body.cart,
    `<div data-user="alice" data-epoch="${nextEpoch}" data-render="5">loom-1,shuttle-4</div>`
  );
  // Bob's cart stays a warm EdgeCache HIT (0 purges, 0 extra renders!)
  const bob2 = await runtime.fetch(
    new Request("https://shop.example/catalog", {
      headers: { cookie: `__session=bob; plan=pro; __u_ep=${bobEp1.token}` },
    })
  );
  const bob2Body = (await bob2.json()) as Record<string, string>;
  assert.equal(
    bob2Body.cart,
    `<div data-user="bob" data-epoch="b0b00001" data-render="3">yarn-9</div>`
  );
  assert.equal(cartRenders, 5, "Bob remained a warm EdgeCache HIT");

  // 5. Deploy version bump (`v1` -> `v2`) rotates cached frames automatically + standalone resolver hits v2!
  env.VERSION = "v2";
  const afterDeploy = await runtime.fetch(
    new Request("https://shop.example/catalog?check-standalone=1", {
      headers: { cookie: `__session=alice; plan=pro; ${epochCookiePair}` },
    })
  );
  const afterDeployBody = (await afterDeploy.json()) as Record<string, string>;
  assert.equal(
    afterDeployBody.pricing,
    `<section data-pricing="2" data-target="pricing-panel">$99/mo</section>`
  );
  assert.equal(pricingRenders, 2);
  assert.equal(
    standaloneResult,
    `<section data-pricing="2" data-target="pricing-panel">$99/mo</section>`
  );
});

test("Milestone 3: storage:'scoped-edge' enforces zero-'0' downgrade (bypass + mint), getVerifiedScope(), hybrid multi-device webhook purge, Range strip, and v-versionId rollback", async () => {
  resetDataCache();
  resetHtmlStoreState();
  resetApiStoreState();
  resetScopedStoreState();
  resetTagManifest();

  const WorkerEntrypointBase = createMockWorkerEntrypointBase();
  const r2 = createMockR2Bucket();
  let apiRenders = 0;
  let publicRenders = 0;
  const observedApiHeaders: Array<{
    cookie: string | null;
    auth: string | null;
    range: string | null;
    verified: ReturnType<typeof getVerifiedScope>;
  }> = [];
  const observedPublicRange: Array<string | null> = [];

  const savedByUser = new Map<string, string[]>([
    ["alice", ["sku-1"]],
    ["bob", ["sku-2"]],
  ]);

  const app = createCloudflareRemixApp<TestEnv, { locale: string }>({
    config: { namespace: "shop" },
    getBucket: (env) => env.CACHE,
    getVersionId: (env) => env.VERSION,
    resolveProps: () => ({ locale: "en" }),
    ruleOptions: {
      baseTags: ["shop"],
      scopeHashSecret: (env) => env.SESSION_SECRET,
    },
    rules: [
      {
        name: "product-page",
        kind: "html",
        match: "/products/:slug",
        scope: "public",
        storage: "r2",
        policy: {
          freshSec: 600,
          staleSec: 3600,
          staleIfErrorSec: 86_400,
          browser: "public, max-age=0, must-revalidate",
        },
        tags: ({ params }) => [`product:${params.slug}`],
      },
      {
        name: "me-saved-edge",
        kind: "api",
        match: "/api/me/saved",
        scope: "user",
        storage: "scoped-edge",
        policy: {
          freshSec: 120,
          staleSec: 0,
          staleIfErrorSec: 0,
          browser: "private, no-cache, no-store, must-revalidate",
        },
        resolveScope: ({ request }) => {
          const uid = parseCookieHeader(request, "__session");
          return uid ? { scope: "user", id: uid } : null;
        },
      },
      {
        name: "webhook-purge-user",
        kind: "private",
        match: "/webhooks/stripe-user-purge",
        methods: ["POST"],
      },
      {
        name: "rollback-action",
        kind: "private",
        match: "/actions/rollback",
        methods: ["POST"],
      },
    ],
    htmlRouter: {
      fetch(req) {
        publicRenders += 1;
        observedPublicRange.push(req.headers.get("range"));
        return new Response(`<main>render-${publicRenders}</main>`, {
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      },
    },
    dataRouter: {
      fetch(req) {
        apiRenders += 1;
        const verified = getVerifiedScope();
        observedApiHeaders.push({
          cookie: req.headers.get("cookie"),
          auth: req.headers.get("authorization"),
          range: req.headers.get("range"),
          verified,
        });
        const uid = verified?.id ?? "unknown";
        return jsonResponse({
          uid,
          epoch: verified?.epoch ?? "",
          items: savedByUser.get(uid) ?? [],
          render: apiRenders,
        });
      },
    },
    privateRouter: {
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/actions/rollback" && req.method === "POST") {
          await revalidateTag("v-release-1", { mode: "purge" });
          return jsonResponse({ rolledBack: true });
        }
        if (
          url.pathname === "/webhooks/stripe-user-purge" &&
          req.method === "POST"
        ) {
          const uid = url.searchParams.get("uid") ?? "";
          await revalidateTag(
            buildScopeEdgeTag("user", uid, env.SESSION_SECRET),
            { mode: "purge" }
          );
          return jsonResponse({ purgedUser: uid });
        }
        return new Response("Unauthorized", { status: 401 });
      },
    },
  });

  const { EdgeCache } = app.createEntrypoints(WorkerEntrypointBase);
  const env: TestEnv = {
    CACHE: r2.bucket,
    SESSION_SECRET: "scoped-edge-secret",
    VERSION: "release-1",
  };
  const runtime = createMockWorkersCacheRuntime<TestEnv>({
    module: { default: app, EdgeCache },
    env,
  });

  // 1. Alice arrives WITHOUT `__u_ep` -> bypasses EdgeCache (`private, no-store`)
  //    AND receives a freshly minted signed expiring `__u_ep` Set-Cookie!
  const aliceFirstNoCookie = await runtime.fetch(
    new Request("https://shop.example/api/me/saved", {
      headers: { cookie: "__session=alice" },
    })
  );
  assert.equal(aliceFirstNoCookie.status, 200);
  assert.equal(
    aliceFirstNoCookie.headers.get("cache-control"),
    "private, no-store"
  );
  const mintedAliceCookie = extractSetCookiePair(
    aliceFirstNoCookie.headers,
    "__u_ep"
  );
  assert.ok(
    mintedAliceCookie,
    "Missing __u_ep must mint a fresh signed cookie"
  );
  assert.deepEqual(await aliceFirstNoCookie.json(), {
    uid: "alice",
    epoch: "",
    items: ["sku-1"],
    render: 1,
  });
  observedApiHeaders.length = 0;

  // 2. Alice's next request WITH her minted `__u_ep` + Authorization + Range -> MISS & cached in EdgeCache
  const alice1 = await runtime.fetch(
    new Request("https://shop.example/api/me/saved", {
      headers: {
        cookie: `__session=alice; ${mintedAliceCookie}`,
        authorization: "Bearer top-secret",
        range: "bytes=0-15",
      },
    })
  );
  assert.equal(alice1.status, 200);
  assert.equal(
    alice1.headers.get("cache-control"),
    "private, no-cache, no-store, must-revalidate"
  );
  assert.equal(alice1.headers.get("cdn-cache-control"), null);
  assert.equal(alice1.headers.get("cache-tag"), null);
  assert.match(alice1.headers.get("vary") ?? "", /Cookie/i);
  const alice1Data = (await alice1.json()) as {
    uid: string;
    epoch: string;
    items: string[];
    render: number;
  };
  assert.equal(alice1Data.uid, "alice");
  assert.ok(alice1Data.epoch.length > 0);
  assert.deepEqual(alice1Data.items, ["sku-1"]);
  assert.equal(alice1Data.render, 2);

  // Verify Cookie, Authorization, and Range were stripped before EdgeCache!
  assert.equal(observedApiHeaders.length, 1);
  assert.equal(observedApiHeaders[0]?.cookie, null);
  assert.equal(observedApiHeaders[0]?.auth, null);
  assert.equal(observedApiHeaders[0]?.range, null);
  assert.equal(observedApiHeaders[0]?.verified?.scope, "user");
  assert.equal(observedApiHeaders[0]?.verified?.id, "alice");

  // 3. Alice's repeat request hits EdgeCache (0 renders!)
  const alice2 = await runtime.fetch(
    new Request("https://shop.example/api/me/saved", {
      headers: { cookie: `__session=alice; ${mintedAliceCookie}` },
    })
  );
  assert.equal(apiRenders, 2, "Alice repeat request must HIT EdgeCache");
  assert.deepEqual(await alice2.json(), alice1Data);

  // 4. Alice's second device (phone) gets its own valid epoch cookie & caches too; Bob caches too!
  const alicePhoneEp = buildUserEpochSetCookie("alice", env.SESSION_SECRET, {
    nonce: "phone999",
  });
  const bobEp = buildUserEpochSetCookie("bob", env.SESSION_SECRET, {
    nonce: "bob11111",
  });
  await runtime.fetch(
    new Request("https://shop.example/api/me/saved", {
      headers: { cookie: `__session=alice; __u_ep=${alicePhoneEp.token}` },
    })
  );
  await runtime.fetch(
    new Request("https://shop.example/api/me/saved", {
      headers: { cookie: `__session=bob; __u_ep=${bobEp.token}` },
    })
  );
  assert.equal(apiRenders, 4);

  // 5. Out-of-band Stripe webhook purges ALL Alice devices in 1 call via `buildScopeEdgeTag`!
  savedByUser.set("alice", ["sku-1", "sku-pro-unlock"]);
  const webhook = await runtime.fetch(
    new Request("https://shop.example/webhooks/stripe-user-purge?uid=alice", {
      method: "POST",
    })
  );
  assert.equal(webhook.status, 200);

  // BOTH Alice's laptop AND phone immediately see `sku-pro-unlock`, while Bob stays a warm EdgeCache HIT!
  const aliceLaptopAfterWebhook = await runtime.fetch(
    new Request("https://shop.example/api/me/saved", {
      headers: { cookie: `__session=alice; ${mintedAliceCookie}` },
    })
  );
  const alicePhoneAfterWebhook = await runtime.fetch(
    new Request("https://shop.example/api/me/saved", {
      headers: { cookie: `__session=alice; __u_ep=${alicePhoneEp.token}` },
    })
  );
  const bobAfterWebhook = await runtime.fetch(
    new Request("https://shop.example/api/me/saved", {
      headers: { cookie: `__session=bob; __u_ep=${bobEp.token}` },
    })
  );
  assert.deepEqual(
    ((await aliceLaptopAfterWebhook.json()) as { items: string[] }).items,
    ["sku-1", "sku-pro-unlock"]
  );
  assert.deepEqual(
    ((await alicePhoneAfterWebhook.json()) as { items: string[] }).items,
    ["sku-1", "sku-pro-unlock"]
  );
  assert.equal(
    apiRenders,
    6,
    "Bob stayed a warm EdgeCache HIT across webhook purge"
  );
  assert.deepEqual(
    ((await bobAfterWebhook.json()) as { items: string[] }).items,
    ["sku-2"]
  );

  // 6. Unauthenticated request fails closed to private handler (401), never touching EdgeCache
  const anon = await runtime.fetch(
    new Request("https://shop.example/api/me/saved")
  );
  assert.equal(anon.status, 401);
  assert.equal(apiRenders, 6);

  // 7. Public route strips hostile `Range` header before EdgeCache AND stamps `v-release-1` Cache-Tag
  const pub1 = await runtime.fetch(
    new Request("https://shop.example/products/chair", {
      headers: { range: "bytes=0-4" },
    })
  );
  await runtime.flush();
  assert.equal(pub1.status, 200);
  assert.equal(
    observedPublicRange[0],
    null,
    "Range must be stripped before EdgeCache"
  );
  assert.match(pub1.headers.get("cache-tag") ?? "", /\bv-release-1\b/);
  assert.equal(await pub1.text(), "<main>render-1</main>");

  // Repeat hits EdgeCache
  const pub2 = await runtime.fetch("https://shop.example/products/chair");
  assert.equal(publicRenders, 1);
  assert.equal(await pub2.text(), "<main>render-1</main>");

  // O(1) rollback purge by automatic `v-release-1` tag evicts EdgeCache + R2!
  await new Promise((r) => setTimeout(r, 5));
  const rollback = await runtime.fetch(
    new Request("https://shop.example/actions/rollback", { method: "POST" })
  );
  assert.equal(rollback.status, 200);

  const pub3 = await runtime.fetch("https://shop.example/products/chair");
  assert.equal(
    publicRenders,
    2,
    "Purging automatic v-release-1 tag should evict EdgeCache + R2"
  );
  assert.equal(await pub3.text(), "<main>render-2</main>");
});
