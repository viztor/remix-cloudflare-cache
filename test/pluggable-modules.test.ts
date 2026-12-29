import assert from "node:assert/strict";

import { test } from "vite-plus/test";

import {
  cache,
  createCloudflareRemixApp,
  remixCache,
  resetApiStoreState,
  resetHtmlStoreState,
  resetScopedStoreState,
} from "../src/cloudflare.ts";
import type {
  CacheAwareMiddlewareContext,
  FenceRenderToken,
  FlightOutcome,
  InflightHandle,
  InvalidationFenceAdapter,
  L1CacheAdapter,
  L1CacheLookupResult,
  SharedCacheRecord,
  SingleflightAdapter,
} from "../src/cloudflare.ts";
import {
  cached,
  cachedLoader,
  evaluateTagState,
  jsonResponse,
  readDataCache,
  resetDataCache,
  resetTagManifest,
  revalidateTag,
  runWithCacheContext,
  SingleflightGroup,
} from "../src/index.ts";
import type { TagManifestStore } from "../src/index.ts";
import {
  createMockAssets,
  createMockCacheApi,
  createMockR2Bucket,
  createMockWorkerEntrypointBase,
  createMockWorkersCacheRuntime,
  createWaitUntilCollector,
} from "../src/testing.ts";

function createSpyL1Adapter(maxItemBytes = 128 * 1024): {
  adapter: L1CacheAdapter;
  calls: {
    gets: number;
    sets: number;
    deletes: number;
    invalidateTags: number;
    deleteWhere: number;
  };
} {
  const store = new Map<string, SharedCacheRecord>();
  const calls = {
    gets: 0,
    sets: 0,
    deletes: 0,
    invalidateTags: 0,
    deleteWhere: 0,
  };
  const adapter: L1CacheAdapter = {
    maxItemBytes,
    get(key: string): L1CacheLookupResult | null {
      calls.gets += 1;
      const entry = store.get(key);
      return entry ? { entry, state: "fresh" } : null;
    },
    set(key: string, record: SharedCacheRecord): boolean {
      calls.sets += 1;
      if (record.body.byteLength > maxItemBytes) return false;
      store.set(key, record);
      return true;
    },
    delete(key: string): boolean {
      calls.deletes += 1;
      return store.delete(key);
    },
    invalidateTags(tags: Iterable<string>): number {
      calls.invalidateTags += 1;
      const target = new Set(tags);
      let removed = 0;
      for (const [k, rec] of store) {
        if (rec.tags.some((t) => target.has(t))) {
          store.delete(k);
          removed += 1;
        }
      }
      return removed;
    },
    deleteWhere(pred: (key: string, entry: SharedCacheRecord) => boolean) {
      calls.deleteWhere += 1;
      let removed = 0;
      for (const [k, rec] of store) {
        if (pred(k, rec)) {
          store.delete(k);
          removed += 1;
        }
      }
      return removed;
    },
    clear() {
      store.clear();
    },
  };
  return { adapter, calls };
}

test("Pluggable adapters: custom L1CacheAdapter, SingleflightAdapter, InvalidationFenceAdapter, and TagManifestStore work across remixCache() and createCloudflareRemixApp()", async () => {
  resetDataCache();
  resetHtmlStoreState();
  resetApiStoreState();
  resetScopedStoreState();
  resetTagManifest();

  const spyL1 = createSpyL1Adapter();
  const baseSf = new SingleflightGroup();
  let joinCalls = 0;
  const customSingleflight: SingleflightAdapter = {
    peek: (k, now) => baseSf.peek(k, now),
    joinOrLead(k: string, now?: number) {
      joinCalls += 1;
      return baseSf.joinOrLead(k, now);
    },
    waitForLeader: (k: string, h: InflightHandle): Promise<FlightOutcome> =>
      baseSf.waitForLeader(k, h),
    tryAcquireRefresh: (k) => baseSf.tryAcquireRefresh(k),
  };

  let fenceBegins = 0;
  let fenceMarks = 0;
  let blockCommits = false;
  const customFence: InvalidationFenceAdapter = {
    beginRender(at = Date.now()): FenceRenderToken {
      fenceBegins += 1;
      return { at, seq: fenceBegins };
    },
    mark() {
      fenceMarks += 1;
    },
    isStaleRender() {
      return blockCommits;
    },
  };

  const wait = createWaitUntilCollector();
  const rootMw = remixCache({
    ctx: wait.ctx,
    l1: spyL1.adapter,
    l2: false,
    coalesce: customSingleflight,
    fence: customFence,
  });
  const routeCache = cache({ ttl: 120, tags: ["item:alpha"] });

  let renders = 0;
  const dispatch = (req: Request): Promise<Response> => {
    const ctx: CacheAwareMiddlewareContext = {
      request: req,
      url: new URL(req.url),
      method: req.method,
    };
    return rootMw(ctx, async () => {
      if (req.method === "POST") {
        await ctx.cache!.invalidate({ tags: ["item:alpha"], mode: "purge" });
        return jsonResponse({ ok: true });
      }
      return routeCache(ctx, () => {
        renders += 1;
        return new Response(`render-${renders}`, {
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      });
    });
  };

  // 1. Custom fence blocks commits when `isStaleRender` returns true
  blockCommits = true;
  const blockedRes = await dispatch(new Request("https://app.test/items/1"));
  assert.equal(await blockedRes.text(), "render-1");
  await wait.flush();
  assert.equal(spyL1.calls.sets, 0);
  assert.ok(fenceBegins >= 1);
  assert.ok(joinCalls >= 1);

  // 2. Re-enable fence commits -> custom L1 stores and serves L1-HIT
  blockCommits = false;
  const missRes = await dispatch(new Request("https://app.test/items/1"));
  assert.equal(await missRes.text(), "render-2");
  await wait.flush();
  assert.equal(spyL1.calls.sets, 1);

  const hitRes = await dispatch(new Request("https://app.test/items/1"));
  assert.equal(hitRes.headers.get("x-remix-cache"), "L1-HIT");
  assert.equal(await hitRes.text(), "render-2");

  // 3. Invalidation invokes custom fence.mark() and custom L1.invalidateTags()
  await dispatch(new Request("https://app.test/items/1", { method: "POST" }));
  assert.equal(fenceMarks, 1);
  assert.ok(spyL1.calls.invalidateTags >= 1);

  // 4. Minimal in-memory `TagManifestStore` (only `get` + `put`, no `delete`/`list`) backs `revalidateTag` + `evaluateTagState`
  const memMap = new Map<string, string>();
  const customTagStore: TagManifestStore = {
    async get(key) {
      const val = memMap.get(key);
      return val === undefined
        ? null
        : {
            async text() {
              return val;
            },
          };
    },
    async put(key, value) {
      if (typeof value === "string") {
        memMap.set(key, value);
      } else {
        memMap.set(key, await new Response(value).text());
      }
    },
  };
  await revalidateTag("custom:tag", { store: customTagStore, mode: "purge" });
  resetTagManifest();
  const tagState = await evaluateTagState(["custom:tag"], Date.now() - 5_000, {
    store: customTagStore,
  });
  assert.equal(tagState, "expired");

  // 5. `isolateCache` accepts a custom `L1CacheAdapter` directly AND supports coalesce-only mode (`cache: false, coalesce: true`)
  const gatewaySpy = createSpyL1Adapter();
  const WorkerEntrypointBase = createMockWorkerEntrypointBase();
  let gwRenders = 0;
  const gwApp = createCloudflareRemixApp({
    isolateCache: gatewaySpy.adapter,
    r2: false,
    resolveProps: () => ({}),
    rules: [
      {
        name: "ping",
        match: "/api/ping",
        kind: "api",
        storage: "edge-only",
        life: "minutes",
      },
    ],
    htmlRouter: {
      fetch() {
        gwRenders += 1;
        return jsonResponse({ gwRenders });
      },
    },
  });
  assert.equal(gwApp.isolateCache, gatewaySpy.adapter);
  const { EdgeCache } = gwApp.createEntrypoints(WorkerEntrypointBase);
  const gwRuntime = createMockWorkersCacheRuntime({
    module: { default: gwApp, EdgeCache },
    env: {},
  });
  const r1 = await gwRuntime.fetch("https://app.test/api/ping");
  assert.equal(r1.headers.get("x-remix-isolate-cache"), "MISS");
  const r2 = await gwRuntime.fetch("https://app.test/api/ping");
  assert.equal(r2.headers.get("x-remix-isolate-cache"), "HIT");
  assert.equal(gatewaySpy.calls.sets, 1);
  assert.equal(gwRenders, 1);
});

test("Every module is independently false-disable-able: L1, L2 (even with globalThis.caches.default installed), R2, EdgeCache, StaticAssets, Coalesce, Fence, and TagManifest", async () => {
  resetDataCache();
  resetHtmlStoreState();
  resetApiStoreState();
  resetScopedStoreState();
  resetTagManifest();

  // Install a global `caches.default` spy to prove `l2: false` / `sharedCache: false` never touches it!
  const globalCacheMock = createMockCacheApi();
  let globalMatchCalls = 0;
  let globalPutCalls = 0;
  const prevCaches = (globalThis as { caches?: unknown }).caches;
  (globalThis as { caches?: unknown }).caches = {
    default: {
      async match(req: Request | string) {
        globalMatchCalls += 1;
        return globalCacheMock.cache.match(
          typeof req === "string" ? new Request(req) : req
        );
      },
      async put(req: Request | string, res: Response) {
        globalPutCalls += 1;
        return globalCacheMock.cache.put(
          typeof req === "string" ? new Request(req) : req,
          res
        );
      },
      async delete(req: Request | string) {
        return globalCacheMock.cache.delete?.(
          typeof req === "string" ? new Request(req) : req
        );
      },
    },
  };

  try {
    // 1. remixCache({ l1: false, l2: false, coalesce: false, fence: false, tagManifest: false })
    const wait = createWaitUntilCollector();
    const noTierMw = remixCache({
      ctx: wait.ctx,
      l1: false,
      l2: false,
      coalesce: false,
      fence: false,
      tagManifest: false,
      storage: false,
      epoch: false,
      scopeEpoch: false,
      csp: false,
      i18n: false,
      l2Purge: false,
      frameCoordination: false,
    });
    const pageCache = cache({ ttl: 120 });
    const disabledRouteCache = cache({ enabled: false, ttl: 120 });

    let pageHits = 0;
    let disabledHits = 0;
    const callRouter = (pathname: string): Promise<Response> => {
      const req = new Request(`https://app.test${pathname}`);
      const ctx: CacheAwareMiddlewareContext = {
        request: req,
        url: new URL(req.url),
        method: "GET",
      };
      return noTierMw(ctx, () =>
        pathname === "/disabled"
          ? disabledRouteCache(ctx, () => {
              disabledHits += 1;
              assert.ok(ctx.cache, "context.cache must still be attached");
              return new Response(`disabled-${disabledHits}`);
            })
          : pageCache(ctx, () => {
              pageHits += 1;
              return new Response(`page-${pageHits}`);
            })
      );
    };

    const [p1, p2] = await Promise.all([
      callRouter("/page"),
      callRouter("/page"),
    ]);
    await wait.flush();
    assert.notEqual(await p1.text(), await p2.text());
    assert.equal(
      pageHits,
      2,
      "coalesce:false + l1:false + l2:false must run both concurrent requests independently"
    );
    assert.equal(
      globalMatchCalls,
      0,
      "l2:false must strictly prevent falling back to globalThis.caches.default.match"
    );
    assert.equal(
      globalPutCalls,
      0,
      "l2:false must strictly prevent writing to globalThis.caches.default.put"
    );

    await callRouter("/disabled");
    await callRouter("/disabled");
    assert.equal(disabledHits, 2);

    // 2. Master `remixCache({ enabled: false })` disables all caching even when route declares `cache({ ttl: 300 })`
    const masterOffMw = remixCache({ enabled: false, ctx: wait.ctx });
    let masterOffCount = 0;
    for (let i = 0; i < 2; i++) {
      const req = new Request("https://app.test/master-off");
      const ctx: CacheAwareMiddlewareContext = {
        request: req,
        url: new URL(req.url),
        method: "GET",
      };
      const res = await masterOffMw(ctx, () =>
        cache({ ttl: 300 })(ctx, () => {
          masterOffCount += 1;
          return new Response(`off-${masterOffCount}`);
        })
      );
      assert.equal(await res.text(), `off-${masterOffCount}`);
    }
    assert.equal(masterOffCount, 2);
    assert.equal(globalMatchCalls, 0);

    // 3. Layer 2 `readDataCache`, `cachedLoader`, and `cached` respect `enabled: false`, `l1: false`, `l2: false`, `storage: false`, `tagManifest: false`
    const r2 = createMockR2Bucket();
    let loaderRuns = 0;
    const loaderNoL1L2 = cachedLoader(
      {
        name: "l3-only-loader",
        l1: false,
        l2: false,
        storage: r2.bucket,
        life: "minutes",
        tags: ["t:l3"],
        tagManifest: false,
      },
      async () => {
        loaderRuns += 1;
        return { run: loaderRuns };
      }
    );

    const firstLoad = await runWithCacheContext(
      { r2: false, sharedCache: false },
      () => loaderNoL1L2()
    );
    await new Promise((r) => setTimeout(r, 5));
    assert.equal(firstLoad.run, 1);
    assert.equal(globalMatchCalls, 0);
    assert.equal(globalPutCalls, 0);
    assert.equal(
      r2.stats.puts,
      1,
      "Explicit storage override writes L3 even when context has r2:false"
    );

    // Invalidate `t:l3` in isolate tag manifest — since `tagManifest: false` is set on loader, L3 still hits with 0 tag reads!
    await revalidateTag("t:l3", { enabled: true, r2: false, mode: "purge" });
    const secondLoad = await runWithCacheContext(
      { r2: false, sharedCache: false },
      () => loaderNoL1L2()
    );
    assert.equal(secondLoad.run, 1);

    // `enabled: false` on `readDataCache` & `cached()` bypasses every tier completely
    let directRuns = 0;
    await readDataCache("off-key", async () => ++directRuns, {
      enabled: false,
      l2: false,
      r2: false,
    });
    await readDataCache("off-key", async () => ++directRuns, {
      enabled: false,
      l2: false,
      r2: false,
    });
    assert.equal(directRuns, 2);

    let fnRuns = 0;
    const disabledCachedFn = cached(["disabled-fn"], async () => ++fnRuns, {
      enabled: false,
      revalidate: 60,
    });
    assert.equal(await disabledCachedFn(), 1);
    assert.equal(await disabledCachedFn(), 2);

    // 4. `createCloudflareRemixApp` selectively disables `edgeCache: false`, `staticAssets: false`, `r2: false`, `isolateCache: false`, and master `enabled: false`
    const assets = createMockAssets({
      "/__prerender/default/about/index.html": {
        body: "<h1>Prerendered Static</h1>",
        contentType: "text/html; charset=utf-8",
      },
    });
    const appR2 = createMockR2Bucket();
    const WorkerEntrypointBase = createMockWorkerEntrypointBase();
    let appHtmlCalls = 0;

    const selectiveApp = createCloudflareRemixApp<{
      ASSETS: typeof assets.assets;
      CACHE: typeof appR2.bucket;
    }>({
      edgeCache: false,
      staticAssets: false,
      r2: false,
      isolateCache: false,
      tagManifest: false,
      resolveProps: () => ({}),
      getAssets: (e) => e.ASSETS,
      getBucket: (e) => e.CACHE,
      rules: [
        {
          name: "about",
          match: "/about",
          kind: "html",
          storage: "prerender-and-r2",
          life: "hours",
        },
      ],
      htmlRouter: {
        fetch() {
          appHtmlCalls += 1;
          return new Response(`<h1>Live SSR ${appHtmlCalls}</h1>`, {
            headers: { "content-type": "text/html; charset=utf-8" },
          });
        },
      },
    });
    assert.equal(selectiveApp.isolateCache, null);
    const { EdgeCache } = selectiveApp.createEntrypoints(WorkerEntrypointBase);
    const selectiveRuntime = createMockWorkersCacheRuntime({
      module: { default: selectiveApp, EdgeCache },
      env: { ASSETS: assets.assets, CACHE: appR2.bucket },
    });

    const s1 = await selectiveRuntime.fetch("https://app.test/about");
    const s2 = await selectiveRuntime.fetch("https://app.test/about");
    await selectiveRuntime.flush();
    assert.equal(await s1.text(), "<h1>Live SSR 1</h1>");
    assert.equal(await s2.text(), "<h1>Live SSR 2</h1>");
    assert.equal(selectiveRuntime.stats("EdgeCache").misses, 0);
    assert.equal(selectiveRuntime.stats("EdgeCache").hits, 0);
    assert.equal(appR2.stats.gets, 0);
    assert.equal(appR2.stats.puts, 0);

    // Master `enabled: false` on `createCloudflareRemixApp` stamps strict `private, no-store`
    const masterDisabledApp = createCloudflareRemixApp({
      enabled: false,
      isolateCache: true,
      resolveProps: () => ({}),
      getAssets: () => assets.assets,
      getBucket: () => appR2.bucket,
      rules: [
        {
          name: "about",
          match: "/about",
          kind: "html",
          storage: "prerender-and-r2",
          life: "hours",
        },
      ],
      htmlRouter: {
        fetch: () =>
          new Response("<h1>Uncached</h1>", {
            headers: { "content-type": "text/html; charset=utf-8" },
          }),
      },
    });
    assert.equal(masterDisabledApp.isolateCache, null);
    const offRes = await masterDisabledApp.fetch(
      new Request("https://app.test/about"),
      {},
      wait.ctx
    );
    assert.equal(offRes.headers.get("cache-control"), "private, no-store");
    assert.equal(offRes.headers.get("cdn-cache-control"), null);
  } finally {
    (globalThis as { caches?: unknown }).caches = prevCaches;
  }
});
