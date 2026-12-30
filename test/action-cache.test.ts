import assert from "node:assert/strict";

import { test } from "vite-plus/test";

import {
  cache,
  createCloudflareEntrypoints,
  createCloudflareRemixGateway,
  createRemixCacheMiddleware,
  detectRemixRepresentation,
} from "../src/cloudflare.ts";
import type {
  CacheAwareMiddlewareContext,
  ExecutionContextLike,
} from "../src/cloudflare.ts";
import {
  cacheLife,
  cacheTag,
  getRequestCacheContext,
  runWithCacheContext,
} from "../src/index.ts";
import { evaluateTagState, resetTagManifest } from "../src/tag-manifest.ts";
import {
  createMockR2Bucket,
  createMockWorkerEntrypointBase,
  createMockWorkersCacheRuntime,
} from "../src/testing.ts";

function makeExecCtx(): ExecutionContextLike {
  return {
    waitUntil(p) {
      void p;
    },
  };
}

test("cache() action middleware attaches context.cache, merges tags, clamps cacheLife, and fails closed", async () => {
  const middleware = cache({
    ttl: 600,
    swr: 3600,
    tags: ["products"],
  });

  // 1. Public GET with dynamic context.cache.tag() + named frame Vary
  const req1 = new Request("https://example.com/products/paper-01", {
    headers: { "x-remix-target": "detail" },
  });
  const ctx1: CacheAwareMiddlewareContext = { request: req1 };
  const res1 = await middleware(ctx1, () => {
    assert.ok(ctx1.cache, "context.cache should be attached");
    ctx1.cache.tag("product:paper-01");
    cacheTag("item:suzhou");
    return new Response("<h1>Paper 01</h1>", {
      headers: { "content-type": "text/html" },
    });
  });

  assert.equal(res1.status, 200);
  assert.equal(
    res1.headers.get("cache-control"),
    "public, max-age=0, must-revalidate"
  );
  assert.equal(
    res1.headers.get("cdn-cache-control"),
    "public, max-age=600, stale-while-revalidate=3600"
  );
  assert.equal(
    res1.headers.get("cache-tag"),
    "products,_rt:path:https%3A%2F%2Fexample.com:/products/paper-01,product:paper-01,item:suzhou"
  );
  assert.equal(res1.headers.get("vary"), "X-Remix-Target");

  // 2. Minimum-wins tightening via context.cache.life() and bare cacheLife()
  const ctx2: CacheAwareMiddlewareContext = {
    request: new Request("https://example.com/products/flash-sale"),
  };
  const res2 = await middleware(ctx2, () => {
    ctx2.cache?.life({ revalidate: 15, expire: 75 });
    cacheLife("seconds"); // { revalidate: 1, expire: 60 } -> wins!
    return new Response("<h1>Flash Sale</h1>");
  });
  assert.equal(
    res2.headers.get("cdn-cache-control"),
    "public, max-age=1, stale-while-revalidate=59"
  );
  assert.equal(res2.headers.get("vary"), null);

  // 3. Fail-closed on Set-Cookie, no-store, and 500
  const cookieRes = await middleware(
    { request: new Request("https://example.com/products/auth") },
    () =>
      new Response("ok", {
        headers: { "set-cookie": "sid=abc; HttpOnly" },
      })
  );
  assert.equal(cookieRes.headers.get("cdn-cache-control"), null);
  assert.equal(cookieRes.headers.get("cache-tag"), null);

  const noStoreRes = await middleware(
    { request: new Request("https://example.com/products/live") },
    () =>
      new Response("live", {
        headers: { "cache-control": "private, no-store" },
      })
  );
  assert.equal(noStoreRes.headers.get("cdn-cache-control"), null);

  const errRes = await middleware(
    { request: new Request("https://example.com/products/boom") },
    () => new Response("err", { status: 500 })
  );
  assert.equal(errRes.headers.get("cdn-cache-control"), null);

  // 4. scope: "private" strips CDN headers + tags and adds Vary: Cookie
  const privateMw = cache({
    scope: "private",
    ttl: 300,
    tags: ["should-not-leak"],
  });
  const privRes = await privateMw(
    { request: new Request("https://example.com/account") },
    () =>
      new Response("account", {
        headers: {
          "cdn-cache-control": "public, max-age=300",
          "cache-tag": "leaked",
        },
      })
  );
  assert.equal(
    privRes.headers.get("cache-control"),
    "private, max-age=0, must-revalidate"
  );
  assert.equal(privRes.headers.get("cdn-cache-control"), null);
  assert.equal(privRes.headers.get("cache-tag"), null);
  assert.equal(privRes.headers.get("vary"), "Cookie, Authorization");

  // 5. POST mutation runs in action phase and supports context.cache.invalidate()
  resetTagManifest();
  const r2 = createMockR2Bucket();
  await runWithCacheContext(
    { r2: r2.bucket, execCtx: makeExecCtx(), phase: "action", isolated: true },
    async () => {
      const postCtx: CacheAwareMiddlewareContext = {
        request: new Request("https://example.com/products/paper-01", {
          method: "POST",
        }),
      };
      const postRes = await middleware(postCtx, async () => {
        assert.equal(getRequestCacheContext()?.phase, "action");
        await postCtx.cache?.invalidate({
          tags: "product:paper-01",
          mode: "immediate",
        });
        return new Response(null, { status: 303, headers: { location: "/" } });
      });
      assert.equal(postRes.status, 303);
      assert.equal(postRes.headers.get("cdn-cache-control"), null);
    }
  );
  const state = await evaluateTagState(["product:paper-01"], 1, {
    r2: r2.bucket,
  });
  assert.equal(state, "expired");
});

test("Remix #11941 varyByUnnamedFrame:false shares html bucket for unnamed frames while isolating named targets", async () => {
  const coldReq = new Request("https://example.com/catalog");
  const unnamedSoftNav = new Request("https://example.com/catalog", {
    headers: { "x-remix-frame": "true" },
  });
  const namedTargetFrame = new Request("https://example.com/catalog", {
    headers: { "x-remix-frame": "true", "x-remix-target": "sidebar" },
  });
  const dataReq = new Request("https://example.com/catalog.data");

  // Default (fail-closed) isolates unnamed X-Remix-Frame
  assert.equal(detectRemixRepresentation(coldReq), "html");
  assert.equal(detectRemixRepresentation(unnamedSoftNav), "frame");
  assert.equal(detectRemixRepresentation(namedTargetFrame), "frame");
  assert.equal(detectRemixRepresentation(dataReq), "data");

  // Opt-in (#11941) shares "html" for unnamed top-frame navs, keeps named targets isolated
  assert.equal(
    detectRemixRepresentation(coldReq, { varyByUnnamedFrame: false }),
    "html"
  );
  assert.equal(
    detectRemixRepresentation(unnamedSoftNav, { varyByUnnamedFrame: false }),
    "html"
  );
  assert.equal(
    detectRemixRepresentation(namedTargetFrame, { varyByUnnamedFrame: false }),
    "frame"
  );
  assert.equal(
    detectRemixRepresentation(dataReq, { varyByUnnamedFrame: false }),
    "data"
  );

  // Full middleware + EdgeCache simulation
  let renders = 0;
  const seenFrameHeaders: Array<string | null> = [];
  const seenTargets: Array<string | null> = [];

  const WorkerEntrypointBase = createMockWorkerEntrypointBase();
  const { EdgeCache } = createCloudflareEntrypoints(WorkerEntrypointBase, {
    handleHtml: async (request) => {
      renders += 1;
      const frameHdr = request.headers.get("x-remix-frame");
      const targetHdr = request.headers.get("x-remix-target");
      seenFrameHeaders.push(frameHdr);
      seenTargets.push(targetHdr);
      return new Response(
        targetHdr
          ? `<aside>target=${targetHdr} #${renders}</aside>`
          : `<html>page #${renders}</html>`,
        {
          headers: {
            "content-type": "text/html",
            "cache-control": "public, max-age=0, must-revalidate",
            "cdn-cache-control": "public, max-age=300",
          },
        }
      );
    },
  });

  let activeCtx: ExecutionContextLike | null = null;
  const mw = createRemixCacheMiddleware({
    varyByUnnamedFrame: false,
    classify: () => "public-ui",
    getExecutionContext: () => activeCtx,
    getEnv: () => ({}),
  });

  const runtime = createMockWorkersCacheRuntime({
    module: {
      default: {
        fetch: (request: Request, _env: unknown, ctx: ExecutionContextLike) => {
          activeCtx = ctx;
          return mw({ request }, () => new Response("fallback"));
        },
      },
      EdgeCache,
    },
    env: {},
  });

  // 1. Cold browser GET warms "html" bucket
  const r1 = await runtime.fetch(coldReq);
  assert.equal(await r1.text(), "<html>page #1</html>");
  assert.equal(renders, 1);

  // 2. Unnamed X-Remix-Frame: true soft nav hits the EXACT same cached HTML (0 extra renders!)
  const r2 = await runtime.fetch(unnamedSoftNav);
  assert.equal(await r2.text(), "<html>page #1</html>");
  assert.equal(renders, 1);
  assert.equal(
    r2.headers.get("vary"),
    "X-Remix-Frame, X-Remix-Target, Accept, RSC"
  );

  // 3. Named X-Remix-Target: sidebar isolates into its own "frame" bucket + stamps Vary
  const r3 = await runtime.fetch(namedTargetFrame);
  assert.equal(await r3.text(), "<aside>target=sidebar #2</aside>");
  assert.equal(renders, 2);
  assert.equal(
    r3.headers.get("vary"),
    "X-Remix-Frame, X-Remix-Target, Accept, RSC"
  );
  assert.deepEqual(seenFrameHeaders, [null, "true"]);
  assert.deepEqual(seenTargets, [null, "sidebar"]);

  // 4. Unnamed soft nav hitting a cold URL strips x-remix-frame inward so handler renders full HTML
  const coldSoftUrl = new Request("https://example.com/fresh-soft-nav", {
    headers: { "x-remix-frame": "true" },
  });
  const r4 = await runtime.fetch(coldSoftUrl);
  assert.equal(await r4.text(), "<html>page #3</html>");
  assert.equal(seenFrameHeaders[2], null);

  // 5. Gateway also strips unnamed x-remix-frame when varyByUnnamedFrame: false
  let gatewaySeenFrame: string | null = "unset";
  const gw = createCloudflareRemixGateway({
    varyByUnnamedFrame: false,
    classify: () => ({ kind: "html", cacheKey: "k", props: {} }),
    fallbackHtml: async (req) => {
      gatewaySeenFrame = req.headers.get("x-remix-frame");
      return new Response("<html>gw</html>");
    },
    fallbackApi: async () => new Response("{}"),
    handlePrivate: async () => new Response("priv"),
  });
  await gw(unnamedSoftNav, {}, makeExecCtx());
  assert.equal(gatewaySeenFrame, null);
});

test("createRemixCacheMiddleware attaches context.cache even when classify is omitted and supports invalidate({ bumpEpoch })", async () => {
  const mw = createRemixCacheMiddleware({
    secret: crypto.randomUUID(),
    resolveUser: () => ({ userId: "user-42" }),
    nowMs: () => 1_700_000_000_000,
  });

  // GET without classify falls through to handler with context.cache attached
  const getCtx: CacheAwareMiddlewareContext = {
    request: new Request("https://example.com/dashboard"),
  };
  let sawCache = false;
  await mw(getCtx, () => {
    sawCache = Boolean(getCtx.cache);
    return new Response("dash");
  });
  assert.equal(sawCache, true);

  // POST can call context.cache.invalidate({ bumpEpoch: true }) and mint Set-Cookie
  const postCtx: CacheAwareMiddlewareContext = {
    request: new Request("https://example.com/dashboard", { method: "POST" }),
  };
  const postRes = await mw(postCtx, async () => {
    await postCtx.cache?.invalidate({ bumpEpoch: true });
    return new Response("saved");
  });
  const setCookie = postRes.headers.get("set-cookie") ?? "";
  assert.match(setCookie, /__u_ep=/);
});
