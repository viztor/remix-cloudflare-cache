import assert from "node:assert/strict";

import { test } from "vite-plus/test";

import {
  ByteBoundedLruCache,
  cache,
  createCloudflareZonePurgeAdapter,
  createCookieEpochManager,
  createFrameCacheKey,
  createWorkersCachePurgeAdapter,
  remixCache,
  runWithCacheRuntime,
  SingleflightGroup,
} from "../src/cloudflare.ts";
import type {
  CacheAwareMiddlewareContext,
  L2PurgeBatch,
  SharedCacheRecord,
} from "../src/cloudflare.ts";
import { resetTagManifest } from "../src/index.ts";
import {
  createMockCacheApi,
  createWaitUntilCollector,
} from "../src/testing.ts";

function makeRecord(
  text: string,
  overrides: Partial<SharedCacheRecord> = {}
): SharedCacheRecord {
  const encoded = new TextEncoder().encode(text);
  const body = new Uint8Array(new ArrayBuffer(encoded.byteLength));
  body.set(encoded);
  return {
    status: 200,
    statusText: "OK",
    headers: [["content-type", "text/html"]],
    etag: null,
    body,
    scope: "public",
    ttl: 60,
    swr: 120,
    tags: [],
    storedAt: 1000,
    ...overrides,
  };
}

test("ByteBoundedLruCache enforces maxBytes, maxItemBytes, maxEntries, SWR windows, tag index, and deleteWhere", () => {
  const lru = new ByteBoundedLruCache({
    maxBytes: 2048,
    maxItemBytes: 512,
    maxEntries: 3,
  });

  // Oversized single entry (> maxItemBytes) rejected without evicting existing items
  assert.equal(lru.set("too-big", makeRecord("x".repeat(600)), 1000), false);
  assert.equal(lru.stats.entries, 0);

  // Store 3 entries with tags
  assert.equal(
    lru.set("k1", makeRecord("a".repeat(100), { tags: ["t1", "all"] }), 1000),
    true
  );
  assert.equal(
    lru.set("k2", makeRecord("b".repeat(100), { tags: ["t2", "all"] }), 1000),
    true
  );
  assert.equal(
    lru.set("k3", makeRecord("c".repeat(100), { tags: ["t3"] }), 1000),
    true
  );
  assert.equal(lru.stats.entries, 3);

  // Access k1 so k2 becomes LRU; adding k4 evicts k2 (maxEntries = 3)
  assert.equal(lru.get("k1", 2000)?.state, "fresh");
  assert.equal(
    lru.set("k4", makeRecord("d".repeat(100), { tags: ["t4"] }), 2000),
    true
  );
  assert.equal(lru.get("k2", 2000), null);
  assert.ok(lru.get("k1", 2000));

  // Fresh -> stale -> expired transitions
  assert.equal(lru.get("k1", 1000 + 59_000)?.state, "fresh");
  assert.equal(lru.get("k1", 1000 + 61_000)?.state, "stale");
  assert.equal(lru.get("k1", 1000 + 181_000), null);

  // Inverted tag index + deleteWhere
  assert.equal(lru.invalidateTags(["t3"]), 1);
  assert.equal(lru.get("k3", 2000), null);
  assert.equal(
    lru.deleteWhere((k) => k === "k4"),
    1
  );
  assert.equal(lru.stats.entries, 0);
  assert.equal(lru.stats.usedBytes, 0);
});

test("SingleflightGroup self-heals stranded leader promises and deduplicates SWR refreshes", async () => {
  const sf = new SingleflightGroup({ maxFlightAgeMs: 500 });

  // Simulated workerd stranded promise rejection -> waitForLeader evicts & returns retry
  const strandedHandle = {
    promise: Promise.reject(
      new Error("This promise was created by a request that has since ended")
    ),
    startedAt: Date.now(),
    settle() {},
  };
  const outcome = await sf.waitForLeader("k", strandedHandle);
  assert.equal(outcome.kind, "retry");

  // Watchdog expiry evicts stuck flight
  const s1 = sf.joinOrLead("stuck", 1000);
  assert.equal(s1.role, "leader");
  assert.equal(sf.peek("stuck", 1200), s1.handle);
  assert.equal(sf.peek("stuck", 2000), null);

  // Single-runner SWR refresh lock
  const release = sf.tryAcquireRefresh("swr-key");
  assert.ok(release);
  assert.equal(sf.tryAcquireRefresh("swr-key"), null);
  release();
  const release2 = sf.tryAcquireRefresh("swr-key");
  assert.ok(release2);
  release2();
});

test("4-stage L1 + Singleflight + L2 pipeline collapses 50 concurrent GETs into 1 render, handles ETag/304, L1-STALE SWR, HEAD peek, and oversized L2 streaming", async () => {
  resetTagManifest();
  let clock = 10_000;
  const cacheApi = createMockCacheApi();
  const wait = createWaitUntilCollector();

  let releaseRender!: () => void;
  let renderGate = new Promise<void>((r) => {
    releaseRender = r;
  });
  let renderCount = 0;
  let bigRenderCount = 0;

  const rootMw = remixCache({
    buildVersion: "v1",
    l1: { maxBytes: 1024 * 1024, maxItemBytes: 1024, maxEntries: 64 },
    nowMs: () => clock,
  });
  const hotCache = cache({ ttl: 10, swr: 30, tags: ["hot"] });
  const bigCache = cache({ ttl: 60, swr: 60, tags: ["big"] });

  const dispatch = (req: Request): Promise<Response> =>
    runWithCacheRuntime(
      { ctx: wait.ctx, buildVersion: "v1", sharedCache: cacheApi.cache },
      () => {
        const ctx: CacheAwareMiddlewareContext = {
          request: req,
          url: new URL(req.url),
          method: req.method,
        };
        return rootMw(ctx, () => {
          if (ctx.url!.pathname === "/hot") {
            return hotCache(ctx, async () => {
              renderCount += 1;
              const num = renderCount;
              await renderGate;
              return new Response(`<p>hot #${num}</p>`, {
                headers: {
                  "content-type": "text/html",
                  etag: `"hot-v${num}"`,
                },
              });
            });
          }
          if (ctx.url!.pathname === "/big") {
            return bigCache(ctx, () => {
              bigRenderCount += 1;
              return new Response("Z".repeat(2048), {
                headers: { "content-type": "text/html" },
              });
            });
          }
          return new Response("Not Found", { status: 404 });
        });
      }
    );

  // 1. Fire 50 concurrent GETs + 1 concurrent HEAD while renderGate is held!
  const burstPromises = Array.from({ length: 50 }, () =>
    dispatch(new Request("https://app.example/hot"))
  );
  const headDuringFlight = dispatch(
    new Request("https://app.example/hot", { method: "HEAD" })
  );

  // Release the single leader render
  releaseRender();
  const burstResponses = await Promise.all(burstPromises);
  const headRes = await headDuringFlight;

  const statuses = burstResponses.map((r) => r.headers.get("x-remix-cache"));
  const bodies = await Promise.all(burstResponses.map((r) => r.text()));
  await wait.flush();

  assert.equal(
    renderCount,
    1,
    "50 concurrent cold GETs must execute exactly 1 render"
  );
  assert.equal(statuses.filter((s) => s === "MISS").length, 1);
  assert.equal(statuses.filter((s) => s === "COALESCED").length, 49);
  assert.ok(bodies.every((b) => b === "<p>hot #1</p>"));
  assert.equal(headRes.headers.get("x-remix-cache"), "COALESCED");
  assert.equal(await headRes.text(), "");

  // 2. Subsequent GET hits L1 synchronously + ETag 304 check
  const l1Hit = await dispatch(new Request("https://app.example/hot"));
  assert.equal(l1Hit.headers.get("x-remix-cache"), "L1-HIT");
  assert.equal(await l1Hit.text(), "<p>hot #1</p>");

  clock += 7_000;
  const notMod = await dispatch(
    new Request("https://app.example/hot", {
      headers: { "if-none-match": '"hot-v1"' },
    })
  );
  assert.equal(notMod.status, 304);
  assert.equal(
    notMod.headers.get("cdn-cache-control"),
    "public, max-age=3, stale-while-revalidate=30"
  );
  assert.equal(notMod.headers.get("x-remix-cache"), "L1-HIT");
  assert.equal(await notMod.text(), "");

  // 3. Advance clock into SWR window (ttl=10s, swr=30s -> at +15s it's L1-STALE!)
  clock += 8_000;
  renderGate = Promise.resolve();
  const [stale1, stale2, stale3] = await Promise.all([
    dispatch(new Request("https://app.example/hot")),
    dispatch(new Request("https://app.example/hot")),
    dispatch(new Request("https://app.example/hot")),
  ]);
  assert.equal(stale1.headers.get("x-remix-cache"), "L1-STALE");
  assert.equal(
    stale1.headers.get("cdn-cache-control"),
    "public, max-age=0, stale-while-revalidate=25"
  );
  assert.equal(stale2.headers.get("x-remix-cache"), "L1-STALE");
  assert.equal(stale3.headers.get("x-remix-cache"), "L1-STALE");
  assert.equal(await stale1.text(), "<p>hot #1</p>");
  await wait.flush();
  assert.equal(
    renderCount,
    2,
    "3 concurrent L1-STALE hits must run at most 1 background SWR refresh"
  );

  // Next hit serves fresh #2 from L1!
  const refreshed = await dispatch(new Request("https://app.example/hot"));
  assert.equal(refreshed.headers.get("x-remix-cache"), "L1-HIT");
  assert.equal(await refreshed.text(), "<p>hot #2</p>");

  // 4. Oversized (> maxItemBytes 1024, <= maxBytes 2MiB) stays in L2 without entering L1
  const big1 = await dispatch(new Request("https://app.example/big"));
  assert.equal(big1.headers.get("x-remix-cache"), "MISS");
  assert.equal((await big1.text()).length, 2048);
  await wait.flush();

  const big2 = await dispatch(new Request("https://app.example/big"));
  assert.equal(big2.headers.get("x-remix-cache"), "L2-HIT");
  assert.equal((await big2.text()).length, 2048);
  assert.equal(bigRenderCount, 1);
});

test("createCookieEpochManager + InvalidationFence + coordinated invalidate() + L2PurgeAdapter work end-to-end", async () => {
  resetTagManifest();
  let clock = 1_700_000_000_000;
  const oldSecret = "old-secret-0123456789abcdef012345";
  const newSecret = "new-secret-fedcba9876543210fedcba";

  // 1. Stateless HMAC Cookie-Epoch: zero Set-Cookie on GET, rotation, secret array, fail-closed tamper/cross-user
  const oldMgr = createCookieEpochManager({
    secret: oldSecret,
    resolveSubject: (req) => req.headers.get("x-sid"),
    nowMs: () => clock,
  });
  const rotatedMgr = createCookieEpochManager({
    secret: [newSecret, oldSecret],
    resolveSubject: (req) => req.headers.get("x-sid"),
    nowMs: () => clock,
  });

  // Anonymous -> null
  assert.equal(
    await rotatedMgr.resolveRequestEpoch(
      new Request("https://app.example/cart")
    ),
    null
  );

  // Fresh authenticated session (no cookie) -> deterministic :0 baseline
  const baseline = await rotatedMgr.resolveRequestEpoch(
    new Request("https://app.example/cart", { headers: { "x-sid": "alice" } })
  );
  assert.ok(baseline?.userEpoch.endsWith(":0"));

  // Token signed with oldSecret still verifies under [newSecret, oldSecret]
  const oldRot = await oldMgr.rotateEpoch(
    new Request("https://app.example/cart", { headers: { "x-sid": "alice" } })
  );
  assert.ok(oldRot);
  const cookiePair = oldRot.setCookie.split(";")[0]!;
  const verifiedOld = await rotatedMgr.resolveRequestEpoch(
    new Request("https://app.example/cart", {
      headers: { "x-sid": "alice", cookie: cookiePair },
    })
  );
  assert.equal(verifiedOld?.userEpoch, oldRot.userEpoch);

  // Same cookie presented by bob (different subject) -> fail-closed null (BYPASS)!
  const wrongSubject = await rotatedMgr.resolveRequestEpoch(
    new Request("https://app.example/cart", {
      headers: { "x-sid": "bob", cookie: cookiePair },
    })
  );
  assert.equal(wrongSubject, null);

  // Tampered cookie -> fail-closed null!
  const tampered = await rotatedMgr.resolveRequestEpoch(
    new Request("https://app.example/cart", {
      headers: { "x-sid": "alice", cookie: `${cookiePair}tamper` },
    })
  );
  assert.equal(tampered, null);

  // Sub-millisecond collision guard produces distinct epochs within the same ms
  const rA = await rotatedMgr.rotateEpoch(
    new Request("https://app.example/cart", { headers: { "x-sid": "alice" } })
  );
  const rB = await rotatedMgr.rotateEpoch(
    new Request("https://app.example/cart", { headers: { "x-sid": "alice" } })
  );
  assert.notEqual(rA?.userEpoch, rB?.userEpoch);

  // 2. End-to-end InvalidationFence + automatic Set-Cookie on 303 redirect + L2PurgeAdapter
  const cacheApi = createMockCacheApi();
  const wait = createWaitUntilCollector();
  const purgeCalls: L2PurgeBatch[] = [];

  const rootMw = remixCache({
    buildVersion: "v2",
    epoch: rotatedMgr,
    l2Purge: {
      async purge(batch) {
        purgeCalls.push(batch);
      },
    },
    nowMs: () => clock,
  });
  const productCache = cache({ ttl: 300, swr: 600, tags: ["products"] });
  const cartCache = cache({ ttl: 300, scope: "private", tags: ["cart"] });

  let price = 100;
  let releaseSlowGet!: () => void;
  const slowGetGate = new Promise<void>((r) => {
    releaseSlowGet = r;
  });
  let slowGetStarted!: () => void;
  const slowGetReady = new Promise<void>((r) => {
    slowGetStarted = r;
  });

  const dispatch = (req: Request): Promise<Response> =>
    runWithCacheRuntime(
      { ctx: wait.ctx, buildVersion: "v2", sharedCache: cacheApi.cache },
      () => {
        const ctx: CacheAwareMiddlewareContext = {
          request: req,
          url: new URL(req.url),
          method: req.method,
        };
        return rootMw(ctx, async () => {
          if (ctx.url!.pathname === "/products/coat" && req.method === "GET") {
            return productCache(ctx, async () => {
              ctx.cache?.tag("product:coat");
              const captured = price;
              if (req.headers.get("x-slow") === "1") {
                slowGetStarted();
                await slowGetGate;
              }
              return new Response(`price=${captured}`, {
                headers: { "content-type": "text/html" },
              });
            });
          }
          if (ctx.url!.pathname === "/products/coat" && req.method === "POST") {
            price = 250;
            const res = await ctx.cache!.invalidate({
              tags: ["product:coat"],
              paths: ["/products/coat"],
              frames: ["product-panel"],
              mode: "purge",
            });
            assert.ok(res);
            return new Response(null, {
              status: 303,
              headers: { location: "/products/coat" },
            });
          }
          if (ctx.url!.pathname === "/cart" && req.method === "GET") {
            return cartCache(
              ctx,
              () =>
                new Response(`cart:price=${price}`, {
                  headers: { "content-type": "text/html" },
                })
            );
          }
          if (ctx.url!.pathname === "/cart/add" && req.method === "POST") {
            await ctx.cache!.invalidate({ bumpEpoch: true });
            return new Response(null, {
              status: 303,
              headers: { location: "/cart" },
            });
          }
          if (ctx.url!.pathname === "/logout" && req.method === "POST") {
            await ctx.cache!.invalidate({ clearEpoch: true });
            return new Response(null, {
              status: 303,
              headers: { location: "/" },
            });
          }
          return new Response("Not Found", { status: 404 });
        });
      }
    );

  // Start slow GET at T0 (captures price=100)
  const slowGetPromise = dispatch(
    new Request("https://app.example/products/coat", {
      headers: { "x-slow": "1" },
    })
  );
  await slowGetReady;

  // At T1, POST updates price=250 and invalidates!
  clock += 100;
  const postRes = await dispatch(
    new Request("https://app.example/products/coat", { method: "POST" })
  );
  assert.equal(postRes.status, 303);
  assert.equal(purgeCalls.length, 1);
  assert.deepEqual(purgeCalls[0]?.tags, ["product:coat"]);
  assert.equal(purgeCalls[0]?.mode, "purge");

  // At T2, slow GET finishes draining -> InvalidationFence MUST block committing stale price=100!
  clock += 100;
  releaseSlowGet();
  const slowRes = await slowGetPromise;
  assert.equal(await slowRes.text(), "price=100");
  await wait.flush();

  const cachedKey = createFrameCacheKey(
    new Request("https://app.example/products/coat"),
    { buildVersion: "v2", scope: "public" }
  );
  assert.equal(
    await cacheApi.cache.match(cachedKey),
    undefined,
    "InvalidationFence must drop pre-mutation L2 commit"
  );

  // Next GET renders fresh price=250 cleanly!
  const freshGet = await dispatch(
    new Request("https://app.example/products/coat")
  );
  assert.equal(freshGet.headers.get("x-remix-cache"), "MISS");
  assert.equal(await freshGet.text(), "price=250");
  await wait.flush();

  // Private cart mutation automatically attaches __rc_ep Set-Cookie onto 303 redirect!
  const addRes = await dispatch(
    new Request("https://app.example/cart/add", {
      method: "POST",
      headers: { "x-sid": "alice" },
    })
  );
  assert.equal(addRes.status, 303);
  assert.match(addRes.headers.get("set-cookie") ?? "", /__rc_ep=v1\./);
  assert.equal(addRes.headers.get("cache-control"), "private, no-store");

  // Logout clears __rc_ep with Max-Age=0
  const logoutRes = await dispatch(
    new Request("https://app.example/logout", {
      method: "POST",
      headers: { "x-sid": "alice" },
    })
  );
  assert.match(
    logoutRes.headers.get("set-cookie") ?? "",
    /__rc_ep=;.*Max-Age=0/
  );

  // 3. Cloudflare Zone & Workers Cache adapters batch properly
  const zoneBodies: Array<{ url: string; body: Record<string, unknown> }> = [];
  const zoneAdapter = createCloudflareZonePurgeAdapter({
    zoneId: "zone-123",
    apiToken: "tok",
    fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
      zoneBodies.push({
        url:
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.href
              : input.url,
        body: JSON.parse(
          typeof init?.body === "string" ? init.body : "{}"
        ) as Record<string, unknown>,
      });
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    }) as typeof fetch,
  });
  const manyTags = Array.from({ length: 105 }, (_, i) => `t:${i}`);
  await zoneAdapter.purge({
    tags: manyTags,
    prefixes: ["/__rc/v2/pub/_doc/p"],
    mode: "swr",
    origin: "https://app.example",
  });
  assert.equal(
    zoneBodies.length,
    3,
    "105 tags -> 2 batches (100 + 5) + 1 prefix batch"
  );
  assert.ok(zoneBodies.every((c) => c.url.endsWith("/invalidate_cache")));

  const wcCalls: Array<{ op: string; opts: unknown }> = [];
  const wcAdapter = createWorkersCachePurgeAdapter(() => ({
    async purge(opts) {
      wcCalls.push({ op: "purge", opts });
    },
    async invalidate(opts) {
      wcCalls.push({ op: "invalidate", opts });
    },
  }));
  await wcAdapter.purge({
    tags: ["products"],
    prefixes: ["/__rc/v2/pub/_doc/products"],
    mode: "purge",
    origin: "https://app.example",
  });
  assert.deepEqual(wcCalls, [
    {
      op: "purge",
      opts: {
        tags: ["products"],
        pathPrefixes: ["/__rc/v2/pub/_doc/products"],
      },
    },
  ]);
});
