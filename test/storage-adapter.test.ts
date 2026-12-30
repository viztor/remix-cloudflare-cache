import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";

import { test } from "vite-plus/test";

import {
  cache,
  cachedLoader,
  createR2CacheStorage,
  remixCache,
  resetDataCache,
  resetTagManifest,
  revalidateTag,
  runWithCacheContext,
  toStorageObjectKey,
} from "../src/index.ts";
import type { CacheAwareMiddlewareContext } from "../src/index.ts";
import {
  createMockCacheApi,
  createMockR2Bucket,
  createWaitUntilCollector,
} from "../src/testing.ts";
import { useClock } from "./clock.ts";
import { createGate } from "./step1-gate.ts";

function createTestContext(request: Request): CacheAwareMiddlewareContext {
  return {
    request,
    url: new URL(request.url),
    method: request.method,
    headers: new Headers(),
  };
}

for (const tier of ["L1", "L2", "storage"] as const) {
  test(`action ${tier} cannot outlive an aged upstream response`, async () => {
    resetTagManifest();
    const advance = useClock();
    const wait = createWaitUntilCollector();
    const r2 = createMockR2Bucket();
    const local = createMockCacheApi();
    const outer = remixCache({
      ctx: wait.ctx,
      l1: tier === "L1",
      sharedCache: tier === "L2" ? local.cache : false,
      storage: tier === "storage" ? createR2CacheStorage(r2.bucket) : false,
    });
    const route = cache({
      ttl: 60,
      swr: 60,
      stale: 60,
      storage: tier === "storage" ? { ttl: 600, swr: 600 } : false,
    });
    let calls = 0;
    const read = async () => {
      const ctx = createTestContext(new Request("https://example.test/aged"));
      const res = await outer(ctx, () =>
        route(
          ctx,
          async () =>
            new Response(String(++calls), {
              headers: {
                age: "2",
                "cdn-cache-control": "public, max-age=5, must-revalidate",
              },
            })
        )
      );
      const body = await res.text();
      await wait.flush();
      const cdn = res.headers.get("cdn-cache-control") ?? "";
      const maxAge = Number(/max-age=(\d+)/.exec(cdn)?.[1]);
      assert.doesNotMatch(cdn, /stale-while-revalidate/);
      return [body, maxAge - Number(res.headers.get("age"))];
    };
    assert.deepEqual(await read(), ["1", 3]);
    advance(2000);
    assert.deepEqual(await read(), ["1", 1]);
    advance(1000);
    assert.deepEqual(await read(), ["2", 3]);
    assert.equal(calls, 2);
  });
}

for (const fence of [true, false]) {
  test(`on-demand rendering supersedes an older action flight, including its late writes (fence=${fence})`, async () => {
    useClock();
    const started = createGate();
    const release = createGate();
    const local = createMockCacheApi();
    const wait = createWaitUntilCollector();
    const outer = remixCache({
      fence,
      sharedCache: local.cache,
      l1: true,
      coalesce: true,
      ctx: wait.ctx,
    });
    const route = cache({ ttl: 60, swr: 0 });
    let renders = 0;
    const get = async (force = false) => {
      const ctx = createTestContext(new Request("https://example.test/live"));
      const res = await runWithCacheContext(
        { isolated: true, execCtx: wait.ctx, isOnDemandRevalidate: force },
        () =>
          outer(ctx, () =>
            route(ctx, async () => {
              const id = ++renders;
              if (id === 1) {
                started.resolve();
                await release.promise;
              }
              return new Response(String(id));
            })
          )
      );
      const body = await res.text();
      if (body === "1")
        assert.match(res.headers.get("cache-control") ?? "", /no-store/);
      return body;
    };
    const old = get();
    await started.promise;
    const refresh = get(true);
    const result = await Promise.race([refresh, setImmediate("blocked")]);
    release.resolve();
    assert.equal(await old, "1");
    await wait.flush();
    assert.equal(result, "2");
    assert.equal(await get(), "2");
    assert.equal(local.stats.puts, 1);
    assert.equal(renders, 2);
  });
}

for (const failure of ["expires", "breaks", "is purged"] as const) {
  test(`an action regenerates when its Cache API body ${failure} during an L1 fill`, async () => {
    resetTagManifest();
    const advance = useClock();
    const local = createMockCacheApi();
    const wait = createWaitUntilCollector();
    const outer = remixCache({
      sharedCache: local.cache,
      l1: true,
      ctx: wait.ctx,
    });
    const route = cache({ ttl: 1, swr: 0 });
    const filledAt = Date.now();
    let calls = 0;
    local.cache.match = async () => {
      if (calls) return undefined;
      return new Response(
        new ReadableStream<Uint8Array>(
          {
            async pull(controller) {
              if (failure === "breaks") {
                controller.error(new Error("Cache API interrupted"));
                return;
              }
              if (failure === "is purged")
                await revalidateTag("catalog", { mode: "purge" });
              else advance(100);
              controller.enqueue(new TextEncoder().encode("old"));
              controller.close();
            },
          },
          { highWaterMark: 0 }
        ),
        {
          headers: {
            "x-rc-filled-at": String(filledAt),
            "x-rc-stored-at": String(filledAt),
            "x-rc-ttl": "1",
            "x-rc-tags": "catalog",
          },
        }
      );
    };
    const read = async () => {
      const ctx = createTestContext(
        new Request(`https://example.test/buffered/${failure}`)
      );
      const res = await outer(ctx, () =>
        route(ctx, async () => new Response(`new ${++calls}`))
      );
      await wait.flush();
      return res.text();
    };
    advance(900);
    assert.equal(await read(), "new 1");
    assert.equal(await read(), "new 1");
    assert.equal(calls, 1);
  });
}

for (const failure of ["expires", "breaks", "is purged"] as const) {
  test(`durable action storage falls back when an object ${failure} during the read`, async () => {
    resetTagManifest();
    const advance = useClock();
    const r2 = createMockR2Bucket();
    const wait = createWaitUntilCollector();
    const storage = createR2CacheStorage(r2.bucket);
    const outer = remixCache({
      storage,
      sharedCache: false,
      l1: false,
      ctx: wait.ctx,
    });
    const route = cache({
      ttl: 60,
      swr: 0,
      tags: ["catalog"],
      storage: { ttl: 1, swr: 0 },
    });
    let calls = 0;
    const get = async () => {
      const ctx = createTestContext(new Request("https://example.test/short"));
      const response = await outer(ctx, () =>
        route(ctx, async () => new Response(String(++calls)))
      );
      await wait.flush();
      return response.text();
    };
    assert.equal(await get(), "1");
    advance(950);
    const read = storage.get.bind(storage);
    storage.get = async (key) => {
      const hit = await read(key);
      if (!hit || !hit.customMetadata?.storedAt) return hit;
      if (failure === "expires") {
        advance(50);
        return hit;
      }
      await hit.body.cancel();
      return {
        ...hit,
        body: new ReadableStream<Uint8Array>(
          {
            async pull(controller) {
              if (failure === "breaks") {
                controller.error(new Error("storage read interrupted"));
                return;
              }
              await revalidateTag("catalog", { mode: "purge", store: storage });
              controller.enqueue(new TextEncoder().encode("1"));
              controller.close();
            },
          },
          { highWaterMark: 0 }
        ),
      };
    };
    assert.equal(await get(), "2");
  });
}

test("toStorageObjectKey decouples buildVersion, bounds long CJK keys, and createR2CacheStorage chunks deletes & sweeps prefixes", async () => {
  const kA = toStorageObjectKey(
    "https://www.catalog.example/__rc/sha-aaa/pub/_doc/og/travel.png?w=1200",
    { prefix: "rc-store", version: "v1" }
  );
  const kB = toStorageObjectKey(
    "https://www.catalog.example/__rc/sha-bbb/pub/_doc/og/travel.png?w=1200",
    { prefix: "rc-store", version: "v1" }
  );
  assert.equal(kA, kB);
  assert.ok(
    kA.startsWith("rc-store/v1/www.catalog.example/pub/_doc/og/travel.png.__q_")
  );

  // Multi-domain isolation: same pathname on a second domain MUST produce a distinct R2 key!
  const kCn = toStorageObjectKey(
    "https://cn.catalog.example/__rc/sha-aaa/pub/_doc/og/travel.png?w=1200",
    { prefix: "rc-store", version: "v1" }
  );
  assert.notEqual(kCn, kA);
  assert.ok(
    kCn.startsWith("rc-store/v1/cn.catalog.example/pub/_doc/og/travel.png.__q_")
  );

  const longSlug = "/og/" + "星光示例书店".repeat(80);
  const hashedKey = toStorageObjectKey(longSlug, {
    prefix: "rc-store",
    version: "v1",
  });
  assert.ok(new TextEncoder().encode(hashedKey).byteLength < 1024);
  assert.ok(hashedKey.startsWith("rc-store/v1/_hashed/"));

  // Batch delete > 1,000 keys chunks into 1,000-key batches + deletePrefix sweeps version
  const r2 = createMockR2Bucket();
  const storage = createR2CacheStorage(r2.bucket, { prefix: "rc-store" });

  await storage.put("rc-store/v1/a.png", new Uint8Array([1, 2, 3]));
  await storage.put("rc-store/v1/b.png", new Uint8Array([4, 5, 6]));
  await storage.put("rc-store/v2/c.png", new Uint8Array([7, 8, 9]));
  assert.equal(r2.store.size, 3);

  const swept = await storage.deletePrefix?.("rc-store/v1/");
  assert.equal(swept, 2);
  assert.equal(r2.store.size, 1);
  assert.equal(r2.store.has("rc-store/v2/c.png"), true);

  const manyKeys = Array.from({ length: 1_250 }, (_, i) => `bulk/k-${i}`);
  r2.stats.deletes = 0;
  await storage.delete(manyKeys);
  assert.equal(r2.stats.deletes, 2);
});

test("a failed PoP write still fills durable storage and the browser observes the shortest lifetime", async () => {
  const r2 = createMockR2Bucket();
  const storage = createR2CacheStorage(r2.bucket);
  const local = createMockCacheApi({ failPut: true });
  const wait = createWaitUntilCollector();
  const route = cache({ ttl: 5, stale: 300, storage: { ttl: 60 } });
  const outer = remixCache({
    storage,
    l1: false,
    sharedCache: local.cache,
    ctx: wait.ctx,
  });
  let renders = 0;
  const read = async () => {
    const ctx = createTestContext(new Request("https://example.test/thumb"));
    const res = await outer(ctx, () =>
      route(ctx, async () => new Response(String(++renders)))
    );
    assert.equal(await res.text(), "1");
    await wait.flush();
    return res.headers;
  };
  assert.equal((await read()).get("cache-control"), "public, max-age=5");
  assert.equal((await read()).get("x-remix-cache"), "STORAGE-HIT");
  assert.deepEqual([renders, r2.stats.puts, local.stats.puts], [1, 1, 2]);
});

test("a durable artifact cannot renew expired loader data or a tightened storage lifetime", async () => {
  const advance = useClock();
  resetTagManifest();
  const r2 = createMockR2Bucket();
  const wait = createWaitUntilCollector();
  const outer = remixCache({
    storage: createR2CacheStorage(r2.bucket),
    l1: false,
    sharedCache: false,
    ctx: wait.ctx,
  });
  let renders = 0;
  const read = async (ttl: number) => {
    const route = cache({ ttl: 60, swr: 0, storage: { ttl, swr: 0 } });
    const ctx = createTestContext(new Request("https://example.test/artifact"));
    const res = await outer(ctx, () =>
      route(ctx, async () => {
        ctx.cache!.life({ revalidate: 5, expire: 5 });
        return new Response(String(++renders));
      })
    );
    const value = await res.text();
    await wait.flush();
    return value;
  };
  assert.equal(await read(600), "1");
  advance(4000);
  assert.equal(await read(600), "1");
  advance(1000);
  assert.equal(await read(600), "2");
  advance(2000);
  assert.equal(await read(1), "3");
});

test("L1 and L2 respect a shorter active route policy, including zero freshness", async () => {
  const advance = useClock();
  const local = createMockCacheApi();
  const wait = createWaitUntilCollector();
  const outer = remixCache({ sharedCache: local.cache, ctx: wait.ctx });
  let renders = 0;
  const read = async (ttl: number) => {
    const route = cache({ ttl, swr: 0, stale: 60 });
    const ctx = createTestContext(new Request("https://example.test/shorter"));
    const res = await outer(ctx, () =>
      route(ctx, async () => new Response(String(++renders)))
    );
    const value = await res.text();
    await wait.flush();
    return [value, res.headers.get("cache-control")];
  };
  assert.deepEqual(await read(60), ["1", "public, max-age=60"]);
  advance(4000);
  assert.deepEqual(await read(5), ["1", "public, max-age=1"]);
  advance(1000);
  assert.deepEqual(await read(5), ["2", "public, max-age=5"]);
  assert.deepEqual(await read(0), ["3", "private, no-store"]);
  assert.equal(local.stats.puts, 2);
});

test("a cold HEAD performs one lookup per tier and a durable backfill ages from its insertion time", async () => {
  const advance = useClock();
  resetTagManifest();
  const r2 = createMockR2Bucket();
  const storage = createR2CacheStorage(r2.bucket);
  const local = createMockCacheApi();
  const wait = createWaitUntilCollector();
  const route = cache({ ttl: 60, stale: 50, storage: { ttl: 600, swr: 0 } });
  const outer = remixCache({
    storage,
    l1: false,
    sharedCache: local.cache,
    ctx: wait.ctx,
  });
  let renders = 0;
  const request = async (method = "GET") => {
    const ctx = createTestContext(
      new Request("https://example.test/image", { method })
    );
    const res = await outer(ctx, () =>
      route(ctx, async () => new Response(String(++renders)))
    );
    await res.text();
    await wait.flush();
    return res.headers;
  };
  await request("HEAD");
  assert.deepEqual(
    [local.stats.matches, r2.stats.gets, r2.stats.puts],
    [1, 1, 0]
  );
  await request();
  local.clear();
  advance(520_000);
  assert.equal((await request()).get("x-remix-cache"), "STORAGE-HIT");
  const gets = r2.stats.gets;
  advance(40_000);
  const hit = await request();
  assert.equal(hit.get("x-remix-cache"), "L2-HIT");
  assert.equal(hit.get("cache-control"), "public, max-age=20");
  assert.equal(hit.has("x-rc-filled-at"), false);
  // L2 validation checks the tag snapshot and the per-tag marker; the payload
  // itself still comes from the local L2 hit.
  assert.equal(r2.stats.gets, gets + 2);
  assert.equal(renders, 2);
});

test("remixCache({ storage }) + cache({ storage }) delivers cross-PoP STORAGE-HIT, buildVersion survival, ETag 304, STORAGE-STALE SWR, O(1) tag & path invalidation, oversized streaming, 429 resilience, and shared cachedLoader()", async () => {
  resetTagManifest();
  resetDataCache();

  const r2 = createMockR2Bucket();
  const storage = createR2CacheStorage(r2.bucket, { prefix: "rc-store" });
  const tokyoL2 = createMockCacheApi();
  const tokyoWait = createWaitUntilCollector();
  let clockMs = Date.now();
  let ogRenders = 0;

  const makeOgPipeline = (opts: {
    buildVersion: string;
    sharedCache: ReturnType<typeof createMockCacheApi>;
    waitUntil: ReturnType<typeof createWaitUntilCollector>;
    storageOverride?: ReturnType<typeof createR2CacheStorage>;
    maxBufferBytes?: number;
  }) => {
    const outer = remixCache({
      ctx: opts.waitUntil.ctx,
      buildVersion: opts.buildVersion,
      sharedCache: opts.sharedCache.cache,
      storage: opts.storageOverride ?? storage,
      nowMs: () => clockMs,
    });
    const route = cache({
      ttl: 3_600,
      swr: 600,
      tags: ["og-images"],
      storage: {
        ttl: 86_400,
        swr: 604_800,
        version: "og-v1",
        maxBufferBytes: opts.maxBufferBytes,
      },
    });
    return (req: Request, payloadOverride?: Uint8Array<ArrayBuffer>) => {
      const ctx = createTestContext(req);
      return outer(ctx, () =>
        route(ctx, async () => {
          ogRenders += 1;
          ctx.cache?.tag("product:travel");
          const body =
            payloadOverride ??
            new TextEncoder().encode(`PNG-TRAVEL-v${ogRenders}`);
          return new Response(body, {
            status: 200,
            headers: {
              "content-type": "image/png",
              etag: `"travel-v${ogRenders}"`,
            },
          });
        })
      );
    };
  };

  // 1. Tokyo cold MISS: renders once, writes L1 + L2 + R2 (1 R2 put, ZERO _tags/ pointers!)
  const tokyo = makeOgPipeline({
    buildVersion: "deploy-aaa",
    sharedCache: tokyoL2,
    waitUntil: tokyoWait,
  });
  const res1 = await tokyo(
    new Request("https://www.catalog.example/og/products/travel.png")
  );
  assert.equal(res1.status, 200);
  assert.equal(res1.headers.get("x-remix-cache"), "MISS");
  assert.equal(await res1.text(), "PNG-TRAVEL-v1");
  await tokyoWait.flush();
  assert.equal(ogRenders, 1);
  assert.equal(r2.stats.puts, 1);
  assert.equal(
    r2.keys().every((k) => !k.includes("/_tags/")),
    true
  );

  // 2. Frankfurt cold PoP AFTER a UI deploy (`deploy-bbb`):
  //    Empty L1 + empty L2 -> hits R2 `STORAGE-HIT`, survives UI deploy, backfills L1 & L2, supports ETag 304!
  const frankfurtL2 = createMockCacheApi();
  const frankfurtWait = createWaitUntilCollector();
  const frankfurt = makeOgPipeline({
    buildVersion: "deploy-bbb",
    sharedCache: frankfurtL2,
    waitUntil: frankfurtWait,
  });
  const res2 = await frankfurt(
    new Request("https://www.catalog.example/og/products/travel.png")
  );
  assert.equal(res2.status, 200);
  assert.equal(res2.headers.get("x-remix-cache"), "STORAGE-HIT");
  assert.equal(await res2.text(), "PNG-TRAVEL-v1");
  await frankfurtWait.flush();
  assert.equal(ogRenders, 1);
  assert.equal(frankfurtL2.stats.puts, 1);

  // Immediate repeat in Frankfurt hits L1-HIT + per-caller 304!
  const res304 = await frankfurt(
    new Request("https://www.catalog.example/og/products/travel.png", {
      headers: { "if-none-match": '"travel-v1"' },
    })
  );
  assert.equal(res304.status, 304);
  assert.equal(res304.headers.get("x-remix-cache"), "L1-HIT");

  // 3. Advance clock past durable TTL (86,400s) into SWR window -> new cold PoP gets STORAGE-STALE + 1 background refresh
  clockMs += 90_000 * 1000;
  const singaporeL2 = createMockCacheApi();
  const singaporeWait = createWaitUntilCollector();
  const singapore = makeOgPipeline({
    buildVersion: "deploy-ccc",
    sharedCache: singaporeL2,
    waitUntil: singaporeWait,
  });
  const staleRes = await singapore(
    new Request("https://www.catalog.example/og/products/travel.png")
  );
  assert.equal(staleRes.status, 200);
  assert.equal(staleRes.headers.get("x-remix-cache"), "STORAGE-STALE");
  assert.equal(await staleRes.text(), "PNG-TRAVEL-v1");
  await singaporeWait.flush();
  assert.equal(ogRenders, 2);

  // Freshly refreshed entry now serves v2 from L1 and from R2 in a fresh PoP
  const postRefreshRes = await singapore(
    new Request("https://www.catalog.example/og/products/travel.png")
  );
  assert.equal(postRefreshRes.headers.get("x-remix-cache"), "L1-HIT");
  assert.equal(await postRefreshRes.text(), "PNG-TRAVEL-v2");

  // 4. O(1) tag invalidation: ZERO bucket.list() calls, forces fresh render in a brand-new PoP!
  const invWait = createWaitUntilCollector();
  const invMiddleware = remixCache({
    ctx: invWait.ctx,
    buildVersion: "deploy-ccc",
    storage,
    nowMs: () => clockMs,
  });
  const postCtx = createTestContext(
    new Request("https://www.catalog.example/products/travel", {
      method: "POST",
    })
  );
  await invMiddleware(postCtx, async () => {
    await postCtx.cache!.invalidate({
      tags: ["product:travel"],
      mode: "purge",
    });
    return new Response("ok");
  });
  await invWait.flush();
  assert.equal(r2.stats.lists, 0);

  // Advance clock slightly & clear isolate tag cache to simulate another PoP reading durable tag-manifest from R2
  clockMs += 1_000;
  resetTagManifest();
  const sydneyL2 = createMockCacheApi();
  const sydneyWait = createWaitUntilCollector();
  const sydney = makeOgPipeline({
    buildVersion: "deploy-ddd",
    sharedCache: sydneyL2,
    waitUntil: sydneyWait,
  });
  const afterTagPurge = await sydney(
    new Request("https://www.catalog.example/og/products/travel.png")
  );
  assert.equal(afterTagPurge.headers.get("x-remix-cache"), "MISS");
  assert.equal(await afterTagPurge.text(), "PNG-TRAVEL-v3");
  await sydneyWait.flush();
  assert.equal(ogRenders, 3);

  // 5. Oversized payload (> maxBufferBytes) streams straight from R2 without L1 buffering
  const streamL2 = createMockCacheApi();
  const streamWait = createWaitUntilCollector();
  const streamPop = makeOgPipeline({
    buildVersion: "deploy-eee",
    sharedCache: streamL2,
    waitUntil: streamWait,
    maxBufferBytes: 4, // payload "PNG-TRAVEL-v3" is 13 bytes > 4 bytes
  });
  const streamedRes = await streamPop(
    new Request("https://www.catalog.example/og/products/travel.png")
  );
  assert.equal(streamedRes.status, 200);
  assert.equal(streamedRes.headers.get("x-remix-cache"), "STORAGE-HIT");
  assert.equal(await streamedRes.text(), "PNG-TRAVEL-v3");
  assert.equal(ogRenders, 3);
  assert.equal(streamL2.stats.puts, 0);

  // 6. Exact path invalidation deletes durable object key cleanly
  const delCtx = createTestContext(
    new Request("https://www.catalog.example/admin/purge", { method: "POST" })
  );
  let delResult = { l1Evicted: 0, l2LocalDeleted: 0, storageDeleted: 0 };
  await invMiddleware(delCtx, async () => {
    const res = await delCtx.cache!.invalidate({
      paths: ["/og/products/travel.png"],
      storageVersion: "og-v1",
    });
    delResult = {
      l1Evicted: res.l1Evicted,
      l2LocalDeleted: res.l2LocalDeleted,
      storageDeleted: res.storageDeleted ?? 0,
    };
    return new Response("deleted");
  });
  assert.equal(delResult.storageDeleted, 1);

  // 7. Transient R2 429 / put failure is non-fatal (response still returns 200 cleanly)
  const failingR2 = createMockR2Bucket({ failPut: true });
  const failingStorage = createR2CacheStorage(failingR2.bucket, {
    prefix: "rc-store",
  });
  const failWait = createWaitUntilCollector();
  const failPop = makeOgPipeline({
    buildVersion: "deploy-fff",
    sharedCache: createMockCacheApi(),
    waitUntil: failWait,
    storageOverride: failingStorage,
  });
  const failWriteRes = await failPop(
    new Request("https://www.catalog.example/og/products/travel.png")
  );
  assert.equal(failWriteRes.status, 200);
  assert.equal(failWriteRes.headers.get("x-remix-cache"), "MISS");
  assert.equal(await failWriteRes.text(), "PNG-TRAVEL-v4");
  await failWait.flush();

  // 8. Layer 2 `cachedLoader()` inside `remixCache({ storage })` reuses the exact same `CacheStorageAdapter`
  let loaderCalls = 0;
  const loadBenchmarks = cachedLoader(
    {
      name: "benchmarks:cotton",
      life: "hours",
      tags: ["benchmark:cotton"],
    },
    async () => {
      loaderCalls += 1;
      return {
        updatedAt: new Date("2026-12-07T00:00:00Z"),
        metrics: new Map([["gsm", 240]]),
      };
    }
  );

  const dataWait1 = createWaitUntilCollector();
  const dataMw1 = remixCache({
    ctx: dataWait1.ctx,
    storage,
    nowMs: () => clockMs,
  });
  const dCtx1 = createTestContext(
    new Request("https://www.catalog.example/api/benchmarks")
  );
  const dRes1 = await dataMw1(dCtx1, async () => {
    const val = await loadBenchmarks();
    return Response.json({
      gsm: val.metrics.get("gsm"),
      iso: val.updatedAt.toISOString(),
    });
  });
  assert.deepEqual(await dRes1.json(), {
    gsm: 240,
    iso: "2026-12-07T00:00:00.000Z",
  });
  await dataWait1.flush();
  assert.equal(loaderCalls, 1);

  // Clear isolate L1 data cache to prove cold isolate reads `Map` + `Date` back from `CacheStorageAdapter`
  resetDataCache();
  const dataWait2 = createWaitUntilCollector();
  const dataMw2 = remixCache({
    ctx: dataWait2.ctx,
    storage,
    nowMs: () => clockMs,
  });
  const dCtx2 = createTestContext(
    new Request("https://www.catalog.example/api/benchmarks")
  );
  const dRes2 = await dataMw2(dCtx2, async () => {
    const val = await loadBenchmarks();
    assert.ok(val.updatedAt instanceof Date);
    assert.ok(val.metrics instanceof Map);
    return Response.json({
      gsm: val.metrics.get("gsm"),
      iso: val.updatedAt.toISOString(),
    });
  });
  assert.deepEqual(await dRes2.json(), {
    gsm: 240,
    iso: "2026-12-07T00:00:00.000Z",
  });
  assert.equal(loaderCalls, 1);
});
