/**
 * Tests for `createRemixCacheMiddleware()` & `app.createCacheMiddleware()`
 * mounted at index 0 before Remix 3 `render()` middleware:
 *
 * 1. Exact Remix 3.4 frame header partitioning (`X-Remix-Frame: true`,
 *    `X-Remix-Target`, and stripping `X-Remix-Top-Frame-Src` so `/p/1` and
 *    `/p/2` share the same cached frame and browser reloads HIT SSR-warmed cache).
 * 2. Unforgeable `WeakSet<Request>` `ORIGIN_BYPASS` prevents recursion on
 *    `EdgeCache` misses WHILE still caching nested `<Frame>` subrequests
 *    spawned inside an `EdgeCache` miss!
 * 3. Remix 3 POST action returning `render(<UpdatedPage><Frame /></UpdatedPage>)`
 *    directly (no redirect): rotates Cookie-Epoch in ALS BEFORE `next()` so
 *    nested SSR frames render under the NEW epoch immediately AND sets the
 *    expiring signed `Set-Cookie`.
 * 4. Missing / dropped / expired `__u_ep` cookie NEVER downgrades to static
 *    `"0"` — bypasses cache (`private, no-store`) and mints a fresh cookie.
 * 5. Hybrid Epoch + `buildScopeEdgeTag` multi-device webhook purge + Tenant DO Epoch.
 */

import assert from "node:assert/strict";

import { test } from "vite-plus/test";

import {
  createCloudflareRemixApp,
  createRemixCacheMiddleware,
  createTenantEpochClient,
  createTenantEpochDurableObject,
  resetApiStoreState,
  resetHtmlStoreState,
  resetScopedStoreState,
  type CloudflareRemixApp,
  type R2BucketLike,
  type RemixCacheMiddleware,
} from "../src/cloudflare.ts";
import {
  buildScopeEdgeTag,
  buildUserEpochSetCookie,
  cachedComponent,
  createSignedUserEpoch,
  getVerifiedScope,
  isNoStore,
  jsonResponse,
  resetDataCache,
  resetTagManifest,
  revalidateTag,
  runWithCacheContext,
  verifySignedUserEpoch,
} from "../src/index.ts";
import {
  createMockDurableObjectBase,
  createMockR2Bucket,
  createMockTenantEpochNamespace,
  createMockWorkerEntrypointBase,
  createMockWorkersCacheRuntime,
} from "../src/testing.ts";

type TestEnv = {
  CACHE: R2BucketLike;
  SESSION_SECRET: string;
  CF_VERSION_METADATA: { id: string };
  REMIX_CACHE_ENV: string;
};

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

/**
 * Tiny structural simulation of `@remix-run/fetch-router` + `@remix-run/render-middleware`
 * (`render-ui.ts:234-266`): mounts `middleware` at index 0, and provides a
 * `renderFrameSubrequest(parentReq, src, target)` helper that constructs a
 * fresh `Request` with `X-Remix-Frame: true`, `X-Remix-Target`, and
 * `X-Remix-Top-Frame-Src` and dispatches it back through `router.fetch()`.
 */
function createMiniRemixRouter(
  middleware: RemixCacheMiddleware,
  handler: (
    request: Request,
    dispatchSubFrame: (
      parentReq: Request,
      src: string,
      target?: string
    ) => Promise<string>
  ) => Promise<Response> | Response
) {
  const router = {
    async fetch(request: Request): Promise<Response> {
      const dispatchSubFrame = async (
        parentReq: Request,
        src: string,
        target?: string
      ): Promise<string> => {
        const frameUrl = new URL(src, parentReq.url);
        const headers = new Headers(parentReq.headers);
        headers.set("accept", "text/html");
        headers.set("x-remix-frame", "true");
        headers.set("x-remix-top-frame-src", parentReq.url);
        if (target) headers.set("x-remix-target", target);
        else headers.delete("x-remix-target");
        // Fresh `Request` object (mirrors `render-ui.ts:259`), dispatched in-memory!
        const subReq = new Request(frameUrl, { method: "GET", headers });
        const subRes = await router.fetch(subReq);
        return await subRes.text();
      };

      return await middleware(
        { request, url: new URL(request.url), headers: request.headers },
        () => handler(request, dispatchSubFrame)
      );
    },
  };
  return router;
}

test("Cookie-Epoch signed expiring tokens reject expired timestamps and tampered users", () => {
  const secret = "exp-test-secret";
  const t0 = 1_700_000_000_000;
  const tok = createSignedUserEpoch("alice", secret, {
    nonce: "k9f2a100",
    ttlSec: 120,
    nowMs: t0,
  });
  assert.equal(tok.split(".").length, 3);
  assert.equal(verifySignedUserEpoch(tok, "alice", secret, t0), "k9f2a100");
  assert.equal(
    verifySignedUserEpoch(tok, "alice", secret, t0 + 120_000),
    "k9f2a100"
  );
  // 1 second past expiry -> rejected!
  assert.equal(verifySignedUserEpoch(tok, "alice", secret, t0 + 121_000), null);
  // Wrong user -> rejected!
  assert.equal(verifySignedUserEpoch(tok, "bob", secret, t0), null);
  // Tampered expiry -> rejected!
  const [n, , sig] = tok.split(".");
  assert.equal(
    verifySignedUserEpoch(`${n}.9999999999.${sig}`, "alice", secret, t0),
    null
  );
});

for (const disabled of ["enabled", "edgeCache"] as const) {
  test(`a custom middleware classifier cannot override ${disabled}: false`, async () => {
    resetDataCache();
    let calls = 0;
    const title = cachedComponent(
      { name: "title", scope: "public" },
      () => `Title ${++calls}`
    );
    let router!: ReturnType<typeof createMiniRemixRouter>;
    const app = createCloudflareRemixApp({
      [disabled]: false,
      resolveProps: () => ({}),
      rules: [],
      htmlRouter: { fetch: (req) => router.fetch(req) },
    });
    router = createMiniRemixRouter(
      app.createCacheMiddleware({ classify: () => "public-ui" }),
      async (req, frame) =>
        new Response(
          new URL(req.url).pathname === "/page"
            ? await frame(req, "/title")
            : await title()
        )
    );
    const { EdgeCache } = app.createEntrypoints(
      createMockWorkerEntrypointBase()
    );
    const runtime = createMockWorkersCacheRuntime({
      module: { default: app, EdgeCache },
      env: {},
    });
    for (let i = 1; i <= 2; i++) {
      const res = await runtime.fetch(new Request("https://shop.example/page"));
      assert.equal(await res.text(), `Title ${disabled === "enabled" ? i : 1}`);
    }
    await runtime.flush();
    assert.equal(runtime.stats("EdgeCache").misses, 0);
  });
}

test("app middleware verifies in-place child frames independently of the parent and reuses their browser partition", async () => {
  resetDataCache();
  let renders = 0;
  let checks = 0;
  let epoch = "rev1";
  const saved = cachedComponent(
    { name: "saved-panel", scope: "user" },
    () => `${getVerifiedScope()?.id ?? "guest"}:${++renders}`
  );
  let router!: ReturnType<typeof createMiniRemixRouter>;
  const app = createCloudflareRemixApp({
    resolveProps: () => ({}),
    rules: [
      {
        name: "account",
        kind: "html",
        scope: "tenant",
        storage: "private",
        match: "/account",
        resolveScope: () => ({ id: "tenant", epoch: "org1" }),
      },
      {
        name: "saved",
        kind: "frame",
        scope: "user",
        storage: "private",
        match: "/frames/saved",
        resolveScope: ({ request }) => {
          checks++;
          return request.headers.get("cookie") === "sid=1"
            ? { id: "alice", epoch }
            : null;
        },
      },
    ],
    htmlRouter: { fetch: (req) => router.fetch(req) },
  });
  router = createMiniRemixRouter(
    app.createCacheMiddleware(),
    async (req, frame) => {
      if (new URL(req.url).pathname === "/account") {
        const panel = await frame(req, "/frames/saved", "saved");
        assert.equal(getVerifiedScope()?.id, "tenant");
        assert.ok(isNoStore());
        return new Response(panel);
      }
      return new Response(await saved());
    }
  );
  const { EdgeCache } = app.createEntrypoints(createMockWorkerEntrypointBase());
  const runtime = createMockWorkersCacheRuntime({
    module: { default: app, EdgeCache },
    env: {},
  });
  const get = async (path: string, cookie = "sid=1") => {
    const res = await runtime.fetch(
      new Request(`https://shop.example${path}`, {
        headers: {
          cookie,
          ...(path.startsWith("/frames/") && { "x-remix-frame": "true" }),
        },
      })
    );
    assert.match(res.headers.get("cache-control") ?? "", /private.*no-store/);
    return res.text();
  };
  assert.equal(await get("/account"), "alice:1");
  assert.equal(await get("/frames/saved"), "alice:1");
  assert.equal(await get("/account", "expired"), "guest:2");
  assert.equal(await get("/frames/saved", "expired"), "guest:3");
  epoch = "rev2";
  assert.equal(await get("/account"), "alice:4");
  await runtime.flush();
  assert.equal(checks, 5);
  assert.equal(runtime.stats("EdgeCache").misses, 0);
});

test("createRemixCacheMiddleware at index 0 intercepts SSR frames, prevents X-Remix-Target collisions, strips X-Remix-Top-Frame-Src, propagates POST->render() epochs via ALS, and guards missing/expired cookies", async () => {
  resetDataCache();
  resetHtmlStoreState();
  resetApiStoreState();
  resetScopedStoreState();
  resetTagManifest();

  const WorkerEntrypointBase = createMockWorkerEntrypointBase();
  const r2 = createMockR2Bucket();
  let tenantEpoch = "t1";

  const counts = {
    dualDoc: 0,
    dualTopFrame: 0,
    dualSidebar: 0,
    pricingFrame: 0,
    cartFrame: 0,
    teamFrame: 0,
  };
  const seenFrameTopSrc: Array<string | null> = [];
  const carts = new Map<string, string[]>([
    ["alice", ["Selvedge"]],
    ["bob", ["Poplin"]],
  ]);
  let teamStatus = "Sprint 1";

  let router!: ReturnType<typeof createMiniRemixRouter>;

  const app: CloudflareRemixApp<TestEnv, { locale: string }> =
    createCloudflareRemixApp<TestEnv, { locale: string }>({
      config: { namespace: "rmx" },
      getBucket: (env) => env.CACHE,
      getVersionId: (env) => env.CF_VERSION_METADATA.id,
      resolveProps: () => ({ locale: "en" }),
      ruleOptions: {
        baseTags: ["rmx"],
        scopeHashSecret: (env) => env.SESSION_SECRET,
      },
      rules: [
        {
          name: "dual-route",
          kind: "html",
          match: "/dual",
          scope: "public-ignore-auth",
          policy: {
            freshSec: 300,
            staleSec: 600,
            staleIfErrorSec: 0,
            browser: "public, max-age=0, must-revalidate",
          },
        },
        {
          name: "frame-pricing",
          kind: "frame",
          match: "/frames/pricing",
          scope: "public-ignore-auth",
          policy: {
            freshSec: 300,
            staleSec: 600,
            staleIfErrorSec: 0,
            browser: "public, max-age=0, must-revalidate",
          },
        },
        {
          name: "frame-cart",
          kind: "frame",
          match: "/frames/cart",
          scope: "user",
          storage: "scoped-edge",
          epochCookie: "__rc_ep",
          policy: {
            freshSec: 120,
            staleSec: 0,
            staleIfErrorSec: 0,
            browser: "private, no-cache, no-store, must-revalidate",
          },
          resolveScope: ({ request }) => {
            const uid = readCookie(request, "__session");
            return uid ? { scope: "user", id: uid } : null;
          },
        },
        {
          name: "frame-team",
          kind: "frame",
          match: "/frames/team",
          scope: "tenant",
          storage: "scoped-edge",
          policy: {
            freshSec: 120,
            staleSec: 0,
            staleIfErrorSec: 0,
            browser: "private, no-cache, no-store, must-revalidate",
          },
          resolveScope: ({ request }) => {
            const tid = readCookie(request, "__org");
            return tid
              ? { scope: "tenant", id: tid, epoch: tenantEpoch }
              : null;
          },
        },
      ],
      htmlRouter: { fetch: (req) => router.fetch(req) },
      dataRouter: { fetch: (req) => router.fetch(req) },
      privateRouter: { fetch: (req) => router.fetch(req) },
    });

  const middleware = createRemixCacheMiddleware<TestEnv, { locale: string }>({
    props: { locale: "en" },
    epochCookie: "__rc_ep",
    epochMaxAgeSec: 120,
    resolveUser: (req) => {
      const uid = readCookie(req, "__session");
      return uid ? { userId: uid } : null;
    },
    classify: (url, { request }) => {
      if (url.pathname === "/dual") return "public-ui";
      if (url.pathname === "/frames/pricing") return "public-ui";
      if (url.pathname === "/frames/cart") return "user-private";
      if (url.pathname === "/frames/team") {
        const tid = readCookie(request, "__org");
        return tid
          ? { lane: "tenant-private", tenantId: tid, epoch: tenantEpoch }
          : "uncached";
      }
      return "uncached";
    },
  });

  router = createMiniRemixRouter(middleware, async (req, dispatchSubFrame) => {
    const url = new URL(req.url);

    // Dual-purpose route checking BOTH `X-Remix-Frame` AND `X-Remix-Target`
    if (url.pathname === "/dual") {
      const isFrame = req.headers.get("x-remix-frame") === "true";
      const target = req.headers.get("x-remix-target");
      if (isFrame && target === "sidebar") {
        counts.dualSidebar += 1;
        return new Response(`<aside>SIDEBAR:${counts.dualSidebar}</aside>`, {
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      }
      if (isFrame) {
        counts.dualTopFrame += 1;
        return new Response(`<main>TOP-NAV:${counts.dualTopFrame}</main>`, {
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      }
      counts.dualDoc += 1;
      return new Response(`<!DOCTYPE html><html>DOC:${counts.dualDoc}</html>`, {
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    }

    // Public SSR page hosting nested `<Frame>` islands (rendered inside `render()`)
    if (url.pathname === "/p/1" || url.pathname === "/p/2") {
      const [pricing, cart, team] = await Promise.all([
        dispatchSubFrame(req, "/frames/pricing", "pricing"),
        dispatchSubFrame(req, "/frames/cart", "cart"),
        dispatchSubFrame(req, "/frames/team", "team"),
      ]);
      return new Response(
        `<page path="${url.pathname}">${pricing}|${cart}|${team}</page>`,
        {
          headers: { "content-type": "text/html; charset=utf-8" },
        }
      );
    }

    // POST action returning `render(<UpdatedPage><Frame name="cart" /></UpdatedPage>)` DIRECTLY (no redirect!)
    if (url.pathname === "/cart/add" && req.method === "POST") {
      const uid = readCookie(req, "__session") ?? "guest";
      const item = url.searchParams.get("item") ?? "Sketch";
      carts.set(uid, [...(carts.get(uid) ?? []), item]);
      const freshCart = await dispatchSubFrame(req, "/frames/cart", "cart");
      return new Response(`<updated>${freshCart}</updated>`, {
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    }

    // Out-of-band webhook purging Alice across ALL devices in 1 EdgeCache call
    if (url.pathname === "/webhooks/stripe" && req.method === "POST") {
      const uid = url.searchParams.get("uid") ?? "";
      await revalidateTag(buildScopeEdgeTag("user", uid, env.SESSION_SECRET), {
        mode: "purge",
      });
      return jsonResponse({ ok: true });
    }

    if (url.pathname === "/frames/pricing") {
      counts.pricingFrame += 1;
      seenFrameTopSrc.push(req.headers.get("x-remix-top-frame-src"));
      return new Response(`<price>P:${counts.pricingFrame}</price>`, {
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    }

    if (url.pathname === "/frames/cart") {
      counts.cartFrame += 1;
      seenFrameTopSrc.push(req.headers.get("x-remix-top-frame-src"));
      const verified = getVerifiedScope();
      const uid = verified?.id ?? readCookie(req, "__session") ?? "guest";
      const items = carts.get(uid) ?? [];
      return new Response(
        `<cart user="${uid}" ep="${verified?.epoch || "bypass"}" r="${counts.cartFrame}">${items.join(",")}</cart>`,
        {
          headers: { "content-type": "text/html; charset=utf-8" },
        }
      );
    }

    if (url.pathname === "/frames/team") {
      counts.teamFrame += 1;
      const verified = getVerifiedScope();
      const tid = verified?.id ?? readCookie(req, "__org") ?? "none";
      return new Response(
        `<team org="${tid}" ep="${verified?.epoch ?? "none"}" r="${counts.teamFrame}">${teamStatus}</team>`,
        {
          headers: { "content-type": "text/html; charset=utf-8" },
        }
      );
    }

    return new Response("Not found", { status: 404 });
  });

  const { EdgeCache } = app.createEntrypoints(WorkerEntrypointBase);
  const env: TestEnv = {
    CACHE: r2.bucket,
    SESSION_SECRET: "middleware-secret",
    CF_VERSION_METADATA: { id: "deploy-v1" },
    REMIX_CACHE_ENV: "prod",
  };
  const runtime = createMockWorkersCacheRuntime<TestEnv>({
    module: { default: app, EdgeCache },
    env,
  });

  // ── 1. Zero collision between cold document, top-frame nav, and named-frame reload on `/dual` ─
  const doc1 = await runtime.fetch("https://app.example/dual");
  const top1 = await runtime.fetch(
    new Request("https://app.example/dual", {
      headers: { "x-remix-frame": "true" },
    })
  );
  const side1 = await runtime.fetch(
    new Request("https://app.example/dual", {
      headers: { "x-remix-frame": "true", "x-remix-target": "sidebar" },
    })
  );
  assert.equal(await doc1.text(), "<!DOCTYPE html><html>DOC:1</html>");
  assert.equal(await top1.text(), "<main>TOP-NAV:1</main>");
  assert.equal(await side1.text(), "<aside>SIDEBAR:1</aside>");
  assert.match(side1.headers.get("vary") ?? "", /X-Remix-Target/i);

  // Repeat all 3 -> all 3 HIT EdgeCache independently with 0 extra renders!
  assert.equal(
    await (await runtime.fetch("https://app.example/dual")).text(),
    "<!DOCTYPE html><html>DOC:1</html>"
  );
  assert.equal(
    await (
      await runtime.fetch(
        new Request("https://app.example/dual", {
          headers: { "x-remix-frame": "true" },
        })
      )
    ).text(),
    "<main>TOP-NAV:1</main>"
  );
  assert.equal(
    await (
      await runtime.fetch(
        new Request("https://app.example/dual", {
          headers: { "x-remix-frame": "true", "x-remix-target": "sidebar" },
        })
      )
    ).text(),
    "<aside>SIDEBAR:1</aside>"
  );
  assert.equal(counts.dualDoc, 1);
  assert.equal(counts.dualTopFrame, 1);
  assert.equal(counts.dualSidebar, 1);

  // ── 2. Missing `__rc_ep` cookie bypasses EdgeCache & mints a fresh expiring signed cookie ─
  const cartBypass = await runtime.fetch(
    new Request("https://app.example/frames/cart", {
      headers: {
        cookie: "__session=alice",
        "x-remix-frame": "true",
        "x-remix-target": "cart",
      },
    })
  );
  assert.equal(cartBypass.headers.get("cache-control"), "private, no-store");
  const aliceEpCookie = extractSetCookiePair(cartBypass.headers, "__rc_ep");
  assert.ok(aliceEpCookie, "Missing __rc_ep must mint fresh signed cookie");
  assert.equal(
    await cartBypass.text(),
    `<cart user="alice" ep="bypass" r="1">Selvedge</cart>`
  );

  // ── 3. SSR `/p/1` -> `/p/2` -> Browser Reload: `X-Remix-Top-Frame-Src` is stripped so ALL THREE share cache! ─
  seenFrameTopSrc.length = 0;
  const p1 = await runtime.fetch(
    new Request("https://app.example/p/1", {
      headers: { cookie: `__session=alice; __org=acme; ${aliceEpCookie}` },
    })
  );
  const p1Html = await p1.text();
  assert.match(p1Html, /<price>P:1<\/price>/);
  assert.match(
    p1Html,
    /<cart user="alice" ep="[0-9a-f]+" r="2">Selvedge<\/cart>/
  );
  assert.match(p1Html, /<team org="acme" ep="t1" r="1">Sprint 1<\/team>/);
  assert.deepEqual(
    seenFrameTopSrc,
    [null, null],
    "X-Remix-Top-Frame-Src must never reach EdgeCache"
  );

  // Navigating to `/p/2` sends `X-Remix-Top-Frame-Src: https://app.example/p/2`,
  // yet BOTH pricing, cart, and team HIT EdgeCache (0 renders!)
  const p2 = await runtime.fetch(
    new Request("https://app.example/p/2", {
      headers: { cookie: `__session=alice; __org=acme; ${aliceEpCookie}` },
    })
  );
  const p2Html = await p2.text();
  assert.match(p2Html, /<price>P:1<\/price>/);
  assert.match(
    p2Html,
    /<cart user="alice" ep="[0-9a-f]+" r="2">Selvedge<\/cart>/
  );
  assert.match(p2Html, /<team org="acme" ep="t1" r="1">Sprint 1<\/team>/);
  assert.equal(counts.pricingFrame, 1);
  assert.equal(counts.cartFrame, 2);
  assert.equal(counts.teamFrame, 1);

  // Independent browser frame reload (omits `X-Remix-Top-Frame-Src`) ALSO HITs SSR-warmed EdgeCache!
  const browserCartReload = await runtime.fetch(
    new Request("https://app.example/frames/cart", {
      headers: {
        cookie: `__session=alice; ${aliceEpCookie}`,
        "x-remix-frame": "true",
        "x-remix-target": "cart",
      },
    })
  );
  assert.equal(
    browserCartReload.headers.get("cache-control"),
    "private, no-cache, no-store, must-revalidate"
  );
  assert.match(browserCartReload.headers.get("vary") ?? "", /Cookie/i);
  assert.match(browserCartReload.headers.get("vary") ?? "", /X-Remix-Target/i);
  assert.equal(counts.cartFrame, 2, "Browser reload HIT SSR-warmed EdgeCache");

  // ── 4. Remix 3 POST -> `render(<UpdatedPage><Frame name="cart"/></UpdatedPage>)` WITHOUT redirect ─
  // Request STILL carries the OLD `aliceEpCookie`, yet ALS rotates epoch BEFORE `next()`!
  const postRes = await runtime.fetch(
    new Request("https://app.example/cart/add?item=Cashmere", {
      method: "POST",
      headers: { cookie: `__session=alice; ${aliceEpCookie}` },
    })
  );
  const postHtml = await postRes.text();
  const rotatedCookie = extractSetCookiePair(postRes.headers, "__rc_ep");
  assert.ok(rotatedCookie, "POST mutation must attach rotated __rc_ep cookie");
  assert.notEqual(rotatedCookie, aliceEpCookie);
  assert.match(
    postHtml,
    /<updated><cart user="alice" ep="[0-9a-f]+" r="3">Selvedge,Cashmere<\/cart><\/updated>/
  );
  assert.equal(counts.cartFrame, 3);

  // Next GET carrying `rotatedCookie` HITs the entry ALREADY warmed during the POST render (0 extra renders!)
  const afterPostGet = await runtime.fetch(
    new Request("https://app.example/frames/cart", {
      headers: {
        cookie: `__session=alice; ${rotatedCookie}`,
        "x-remix-frame": "true",
        "x-remix-target": "cart",
      },
    })
  );
  assert.equal(
    counts.cartFrame,
    3,
    "GET after POST->render() HITs the newly warmed epoch slot!"
  );
  assert.match(await afterPostGet.text(), /Selvedge,Cashmere/);

  // ── 5. Expired `__rc_ep` cookie (>120s old) NEVER downgrades to static `"0"` ─
  const expiredToken = createSignedUserEpoch("alice", env.SESSION_SECRET, {
    nonce: "expold01",
    ttlSec: 120,
    nowMs: Date.now() - 200_000,
  });
  const expiredRead = await runtime.fetch(
    new Request("https://app.example/frames/cart", {
      headers: {
        cookie: `__session=alice; __rc_ep=${expiredToken}`,
        "x-remix-frame": "true",
        "x-remix-target": "cart",
      },
    })
  );
  assert.equal(expiredRead.headers.get("cache-control"), "private, no-store");
  const refreshedCookie = extractSetCookiePair(expiredRead.headers, "__rc_ep");
  assert.ok(refreshedCookie, "Expired cookie must mint a fresh signed cookie");
  assert.match(
    await expiredRead.text(),
    /<cart user="alice" ep="bypass" r="4">Selvedge,Cashmere<\/cart>/
  );

  // ── 6. Hybrid Multi-Device Webhook Purge (`buildScopeEdgeTag`) clears Alice across devices ─
  // Warm Alice under `refreshedCookie` and Bob under his own epoch
  await runtime.fetch(
    new Request("https://app.example/frames/cart", {
      headers: {
        cookie: `__session=alice; ${refreshedCookie}`,
        "x-remix-frame": "true",
        "x-remix-target": "cart",
      },
    })
  );
  const bobEp = buildUserEpochSetCookie("bob", env.SESSION_SECRET, {
    nonce: "bobep001",
  });
  await runtime.fetch(
    new Request("https://app.example/frames/cart", {
      headers: {
        cookie: `__session=bob; __rc_ep=${bobEp.token}`,
        "x-remix-frame": "true",
        "x-remix-target": "cart",
      },
    })
  );
  assert.equal(counts.cartFrame, 6);

  carts.set("alice", ["Selvedge", "Cashmere", "VIP-Gift"]);
  await runtime.fetch(
    new Request("https://app.example/webhooks/stripe?uid=alice", {
      method: "POST",
    })
  );
  const aliceAfterWebhook = await runtime.fetch(
    new Request("https://app.example/frames/cart", {
      headers: {
        cookie: `__session=alice; ${refreshedCookie}`,
        "x-remix-frame": "true",
        "x-remix-target": "cart",
      },
    })
  );
  const bobAfterWebhook = await runtime.fetch(
    new Request("https://app.example/frames/cart", {
      headers: {
        cookie: `__session=bob; __rc_ep=${bobEp.token}`,
        "x-remix-frame": "true",
        "x-remix-target": "cart",
      },
    })
  );
  assert.match(await aliceAfterWebhook.text(), /VIP-Gift/);
  assert.equal(
    counts.cartFrame,
    7,
    "Bob remained HIT across Alice's webhook purge"
  );
  assert.match(await bobAfterWebhook.text(), /Poplin/);

  // ── 7. Shared Multi-User Tenant DO Epoch invalidates teammate Bob immediately ─
  teamStatus = "Sprint 2";
  tenantEpoch = "t2";
  const bobTeam = await runtime.fetch(
    new Request("https://app.example/frames/team", {
      headers: {
        cookie: `__session=bob; __org=acme; __rc_ep=${bobEp.token}`,
        "x-remix-frame": "true",
        "x-remix-target": "team",
      },
    })
  );
  assert.equal(
    await bobTeam.text(),
    `<team org="acme" ep="t2" r="2">Sprint 2</team>`
  );
});

test("TenantEpochDO + createTenantEpochClient: zero-read RAM fast path, cold SQLite/KV persistence, requestCache dedupe, and POST->render() ALS RYOW", async () => {
  for (const storageMode of ["sqlite", "kv"] as const) {
    const TenantEpochDO = createTenantEpochDurableObject(
      createMockDurableObjectBase()
    );
    const mockDo = createMockTenantEpochNamespace({
      storageMode,
      DurableObjectClass: TenantEpochDO,
    });
    const client = createTenantEpochClient(mockDo.namespace);

    // 1. Multiple parallel `getEpoch` calls in ONE request collapse into 1 single DO call via Layer 1 `requestCache`!
    await runWithCacheContext({ isolated: true }, async () => {
      const [e1, e2, e3] = await Promise.all([
        client.getEpoch("org-acme"),
        client.getEpoch("org-acme"),
        client.getEpoch("org-acme"),
      ]);
      assert.equal(e1, "0");
      assert.equal(e2, "0");
      assert.equal(e3, "0");
    });
    assert.equal(mockDo.stats.getCalls, 1);

    // 2. Warm DO isolate reads from RAM with 0 extra SQLite queries!
    const sqlExecsBeforeWarmRead = mockDo.stats.sqlExecs;
    await runWithCacheContext({ isolated: true }, async () => {
      assert.equal(await client.getEpoch("org-acme"), "0");
    });
    assert.equal(mockDo.stats.getCalls, 2);
    assert.equal(
      mockDo.stats.sqlExecs,
      sqlExecsBeforeWarmRead,
      "Warm DO must serve getEpoch() from isolate RAM with 0 SQLite queries"
    );

    // 3. `bumpEpoch()` inside a POST request updates ALS immediately so same-request child reads pay 0 extra DO calls!
    await runWithCacheContext({ isolated: true }, async () => {
      const bumped = await client.bumpEpoch("org-acme");
      assert.equal(bumped, "1");
      const getCallsBefore = mockDo.stats.getCalls;
      assert.equal(await client.getEpoch("org-acme"), "1");
      assert.equal(
        mockDo.stats.getCalls,
        getCallsBefore,
        "Same-request read after bumpEpoch() must come from ALS with 0 DO calls"
      );
    });

    // 4. Cold DO isolate eviction reloads persisted epoch ("1") from SQLite/KV cleanly!
    mockDo.evictIsolates();
    await runWithCacheContext({ isolated: true }, async () => {
      assert.equal(await client.getEpoch("org-acme"), "1");
      assert.equal(await client.bumpEpoch("org-acme"), "2");
    });

    // 5. HTTP `fetch()` fallback works over Service Bindings too (`GET /epoch`, `POST /bump`)
    const stub = mockDo.namespace.get(
      mockDo.namespace.idFromName("tenant-epoch:org-acme")
    );
    const httpGet = await stub.fetch!("https://tenant-epoch.internal/epoch");
    assert.deepEqual(await httpGet.json(), { epoch: "2" });
    const httpPost = await stub.fetch!("https://tenant-epoch.internal/bump", {
      method: "POST",
    });
    assert.deepEqual(await httpPost.json(), { epoch: "3" });
  }
});
