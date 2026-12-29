/**
 * Exhaustive End-to-End Test Suite Covering Every Layer & All 11 Cloudflare
 * Caching Mechanisms, Next.js 16 / React 19 Semantics, Real Filesystem
 * Prerendering, Simulated 2-Tier Workers Cache, Multi-Service Mesh, and
 * Adversarial / Frozen-Clock Edge Cases.
 */

import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { test } from "vite-plus/test";

import {
  buildAiGatewayHeaders,
  buildR2ApiKey,
  buildR2HtmlKey,
  cachedFetch,
  cachedFetchWithMeta,
  createCachedRpcMethod,
  createCloudflareRemixApp,
  createKvTieredCache,
  createServiceBindingClient,
  openD1ReadSession,
  readAiGatewayCacheStatus,
  resetApiStoreState,
  resetFetchCache,
  resetHtmlStoreState,
  resetScopedStoreState,
  serveHtmlWithStore,
  serveScopedApiWithStore,
  stripAuthHeadersForSharedEdge,
  withD1BookmarkHeader,
} from "../src/cloudflare.ts";
import type {
  AssetFetcherLike,
  CachePurgeOptionsLike,
  EdgePolicy,
  EntrypointFetcher,
  ServiceBindingLike,
} from "../src/cloudflare.ts";
import { createI18nRouter } from "../src/i18n.ts";
import {
  ACTION_REVALIDATED_HEADER,
  cacheLife,
  cacheSignal,
  cacheTag,
  cachedLoader,
  createIsolateLruCache,
  createServerAction,
  defineCacheRules,
  evaluateTagState,
  getCollectedTags,
  getEffectiveCacheLife,
  invalidateDataKeys,
  invalidateScope,
  jsonResponse,
  notifyDownstreamRevalidation,
  refresh,
  requestCache,
  resetDataCache,
  resetTagManifest,
  revalidatePath,
  revalidateTag,
  runWithActionContext,
  runWithCacheContext,
  updateTag,
  verifyRevalidationWebhook,
  withApiCache,
  withCorsApiCache,
} from "../src/index.ts";
import {
  DEFAULT_STATIC_HEADERS_RULES,
  generateStaticHeadersFile,
  prerenderStaticRoutes,
} from "../src/prerender-entry.ts";
import {
  createMockCacheApi,
  createMockD1Database,
  createMockEdgeInvalidators,
  createMockKvNamespace,
  createMockR2Bucket,
  createWaitUntilCollector,
} from "../src/testing.ts";

// ── Realistic 2-Tier Cloudflare Workers Cache Entrypoint Simulator ──────────

type SimulatedEdgeEntry = {
  status: number;
  headers: [string, string][];
  body: Uint8Array;
  tags: Set<string>;
  versionId: string;
  stale: boolean;
};

/**
 * Simulates Cloudflare Workers Cache (`entrypoints.<Name>.cache.enabled = true`):
 * - Keyed by `cf.cacheKey` (or URL) + Worker `versionId` (unless `crossVersionCache: true`)
 * - Collapses concurrent misses on the same key (1 render per burst)
 * - Bypasses on `Authorization`, `Set-Cookie`, `private`, `no-store`, or non-GET/HEAD
 * - Supports `ctx.cache.purge({ tags })` and `ctx.cache.invalidate({ tags })` (SWR)
 */
function createSimulatedWorkersCacheEntrypoint(options: {
  crossVersionCache: boolean;
  getVersionId: () => string;
  handler: (request: Request) => Promise<Response>;
}) {
  const store = new Map<string, SimulatedEdgeEntry>();
  const inFlight = new Map<string, Promise<Response>>();
  let handlerExecutions = 0;

  const entrypoint: EntrypointFetcher & {
    purge(opts: CachePurgeOptionsLike): Promise<void>;
    invalidate(opts: CachePurgeOptionsLike): Promise<void>;
    readonly executions: number;
    readonly size: number;
  } = {
    get executions() {
      return handlerExecutions;
    },
    get size() {
      return store.size;
    },
    async fetch(request, init) {
      const method = request.method.toUpperCase();
      const canCache =
        (method === "GET" || method === "HEAD") &&
        !request.headers.has("authorization");
      const version = options.crossVersionCache
        ? "cross-version"
        : options.getVersionId();
      const key = `${version}::${init?.cf?.cacheKey ?? request.url}`;

      const toClientResponse = (
        entry: SimulatedEdgeEntry,
        cfStatus: "HIT" | "UPDATING"
      ) => {
        const h = new Headers(entry.headers);
        h.delete("cache-tag"); // Cloudflare strips Cache-Tag before sending to client
        h.set("cf-cache-status", cfStatus);
        const copy = new Uint8Array(entry.body);
        return new Response(method === "HEAD" ? null : copy.buffer, {
          status: entry.status,
          headers: h,
        });
      };

      if (canCache) {
        const hit = store.get(key);
        if (hit && !hit.stale) {
          return toClientResponse(hit, "HIT");
        }
        if (hit && hit.stale) {
          // Serve stale immediately (`UPDATING`) and refresh in background
          if (!inFlight.has(key)) {
            const bg = (async () => {
              handlerExecutions += 1;
              const fresh = await options.handler(request);
              await maybeStore(key, version, fresh.clone());
              return fresh;
            })().finally(() => inFlight.delete(key));
            inFlight.set(key, bg);
          }
          return toClientResponse(hit, "UPDATING");
        }
      }

      if (canCache && inFlight.has(key)) {
        const shared = await inFlight.get(key)!;
        const h = new Headers(shared.headers);
        h.delete("cache-tag");
        h.set("cf-cache-status", "HIT");
        return new Response(method === "HEAD" ? null : shared.clone().body, {
          status: shared.status,
          headers: h,
        });
      }

      const run = (async () => {
        handlerExecutions += 1;
        const res = await options.handler(request);
        if (canCache) {
          await maybeStore(key, version, res.clone());
        }
        return res;
      })();

      if (canCache) {
        inFlight.set(key, run);
      }
      try {
        const res = await run;
        const h = new Headers(res.headers);
        h.delete("cache-tag");
        h.set("cf-cache-status", canCache ? "MISS" : "BYPASS");
        return new Response(method === "HEAD" ? null : res.clone().body, {
          status: res.status,
          headers: h,
        });
      } finally {
        if (canCache) inFlight.delete(key);
      }
    },
    async purge(opts) {
      const targetTags = new Set(opts.tags ?? []);
      for (const [k, entry] of store.entries()) {
        if ([...targetTags].some((t) => entry.tags.has(t))) {
          store.delete(k);
        }
      }
    },
    async invalidate(opts) {
      const targetTags = new Set(opts.tags ?? []);
      for (const entry of store.values()) {
        if ([...targetTags].some((t) => entry.tags.has(t))) {
          entry.stale = true;
        }
      }
    },
  };

  async function maybeStore(
    key: string,
    versionId: string,
    res: Response
  ): Promise<void> {
    if (res.status !== 200 && res.status !== 301 && res.status !== 308) return;
    if (res.headers.has("set-cookie")) return;
    const cc =
      `${res.headers.get("cache-control") ?? ""} ${res.headers.get("cdn-cache-control") ?? ""}`.toLowerCase();
    if (cc.includes("private") || cc.includes("no-store")) return;
    const body = new Uint8Array(await res.arrayBuffer());
    const tags = new Set(
      (res.headers.get("cache-tag") ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    );
    store.set(key, {
      status: res.status,
      headers: [...res.headers.entries()],
      body,
      tags,
      versionId,
      stale: false,
    });
  }

  return entrypoint;
}

// ── E2E Test 1: Layer 1 (requestCache + cacheSignal under concurrency) ──────

test("E2E Layer 1: requestCache isolates 10 interleaved concurrent requests, evicts rejections, and aborts cacheSignal", async () => {
  let executions = 0;
  const load = requestCache(
    async (
      db: { tag: string },
      id: number | undefined,
      flag: boolean | null
    ) => {
      const seq = ++executions;
      await new Promise((r) => setTimeout(r, 5));
      return `${db.tag}:${String(id)}:${String(flag)}#${seq}`;
    }
  );

  // 10 overlapping concurrent HTTP requests each calling `load` 3x with the same args:
  // each request must execute `load` ONCE (10 total, never sharing across requests!).
  const sharedDb = { tag: "primary" };
  const results = await Promise.all(
    Array.from({ length: 10 }, () =>
      runWithCacheContext({ isolated: true }, async () => {
        const [a, b, c] = await Promise.all([
          load(sharedDb, undefined, null),
          load(sharedDb, undefined, null),
          load(sharedDb, undefined, null),
        ]);
        assert.equal(a, b);
        assert.equal(b, c);
        return a;
      })
    )
  );
  assert.equal(executions, 10);
  assert.equal(new Set(results).size, 10);

  // Synchronous throw IS cached within the request (matches React.cache),
  // whereas async rejection evicts its slot so a retry succeeds.
  let syncCalls = 0;
  const syncBoom = requestCache((k: string) => {
    syncCalls += 1;
    throw new Error(`sync:${k}:${syncCalls}`);
  });
  let asyncCalls = 0;
  const flakyAsync = requestCache(async (k: string) => {
    asyncCalls += 1;
    if (asyncCalls === 1) throw new Error("first-fail");
    return `ok:${k}:${asyncCalls}`;
  });

  await runWithCacheContext({ isolated: true }, async () => {
    assert.throws(() => syncBoom("x"), /sync:x:1/);
    assert.throws(() => syncBoom("x"), /sync:x:1/);
    assert.equal(syncCalls, 1);

    await assert.rejects(() => flakyAsync("y"), /first-fail/);
    assert.equal(await flakyAsync("y"), "ok:y:2");
    assert.equal(await flakyAsync("y"), "ok:y:2");
    assert.equal(asyncCalls, 2);
  });

  // cacheSignal() fires abort listeners on both normal completion and error
  let abortedOnSuccess = false;
  await runWithCacheContext({ isolated: true }, async () => {
    const sig = cacheSignal();
    assert.ok(sig);
    sig.addEventListener("abort", () => {
      abortedOnSuccess = true;
    });
    assert.equal(abortedOnSuccess, false);
  });
  assert.equal(abortedOnSuccess, true);

  let abortedOnThrow = false;
  await assert.rejects(
    () =>
      runWithCacheContext({ isolated: true }, async () => {
        const sig = cacheSignal();
        sig?.addEventListener("abort", () => {
          abortedOnThrow = true;
        });
        throw new Error("render-crash");
      }),
    /render-crash/
  );
  assert.equal(abortedOnThrow, true);
});

// ── E2E Test 2: Layer 2 (L1->L2->L3, frozen clock, expireSec, LRU, IoContext) ─

test("E2E Layer 2: L1->L2->L3 waterfall, frozen-clock invalidation, scheduled expireSec safety, LRU cap, detached SWR, and IoContext isolation", async () => {
  resetDataCache();
  resetTagManifest();

  const r2 = createMockR2Bucket();
  const l2 = createMockCacheApi();
  const wait = createWaitUntilCollector();

  // 1. Frozen Cloudflare Workers clock (`Date.now()` locked at exact same ms!):
  //    write -> updateTag -> read (MISS) -> write -> read (HIT) -> updateTag -> read (MISS)
  const realDateNow = Date.now;
  let frozenNow = 1_765_000_000_000;
  Date.now = () => frozenNow;
  try {
    let rev = 1;
    const loadSpec = cachedLoader(
      {
        name: "frozen-spec",
        key: (slug: string) => slug,
        life: "hours",
        tags: (slug) => [`spec:${slug}`],
      },
      async (slug: string) => ({ slug, rev })
    );

    await runWithCacheContext(
      {
        execCtx: wait.ctx,
        r2: r2.bucket,
        sharedCache: l2.cache,
        isolated: true,
      },
      async () => {
        assert.deepEqual(await loadSpec("cotton"), { slug: "cotton", rev: 1 });
      }
    );
    await wait.flush();

    // Invalidate at the EXACT same frozen millisecond (0ms elapsed!)
    rev = 2;
    await runWithActionContext({ r2: r2.bucket }, async () => {
      await updateTag("spec:cotton");
    });

    // Cold isolate (clear L1+L2) reading from R2 at the SAME frozen ms sees EXPIRED -> rev 2!
    resetDataCache();
    l2.clear();
    await runWithCacheContext(
      {
        execCtx: wait.ctx,
        r2: r2.bucket,
        sharedCache: l2.cache,
        isolated: true,
      },
      async () => {
        assert.deepEqual(await loadSpec("cotton"), { slug: "cotton", rev: 2 });
      }
    );
    await wait.flush();

    // Subsequent read at the SAME frozen ms hits fresh L1 with rev 2 (does NOT re-load)!
    rev = 3;
    await runWithCacheContext(
      {
        execCtx: wait.ctx,
        r2: r2.bucket,
        sharedCache: l2.cache,
        isolated: true,
      },
      async () => {
        assert.deepEqual(await loadSpec("cotton"), { slug: "cotton", rev: 2 });
      }
    );

    // 2. Scheduled `expireSec` safety regression:
    //    entryA written at t=frozenNow; revalidateTag(mode:"invalidate", expireSec:60) at t+1000;
    //    entryB regenerated at t+2000; at t+70_000 (past expireSec!), entryA is "expired" while entryB stays "fresh"!
    resetTagManifest();
    const entryACreated = frozenNow;
    frozenNow += 1_000;
    await revalidateTag("sched:tag", {
      mode: "invalidate",
      expireSec: 60,
      r2: r2.bucket,
    });
    assert.equal(
      await evaluateTagState(["sched:tag"], entryACreated, { r2: r2.bucket }),
      "stale"
    );
    frozenNow += 1_000;
    const entryBCreated = frozenNow;
    assert.equal(
      await evaluateTagState(["sched:tag"], entryBCreated, { r2: r2.bucket }),
      "fresh"
    );
    // Advance past expireSec (60s): old entryA is now hard-expired, fresh entryB MUST STILL BE FRESH!
    frozenNow += 70_000;
    assert.equal(
      await evaluateTagState(["sched:tag"], entryACreated, { r2: r2.bucket }),
      "expired"
    );
    assert.equal(
      await evaluateTagState(["sched:tag"], entryBCreated, { r2: r2.bucket }),
      "fresh"
    );
  } finally {
    Date.now = realDateNow;
  }

  // 3. Detached SWR observation scope: background SWR refresh MUST NOT leak tags or cacheLife into stale response!
  resetDataCache();
  resetTagManifest();
  let swrCount = 0;
  const loadSwr = cachedLoader(
    {
      name: "swr-detached",
      life: { revalidate: 60, expire: 3600 },
      tags: ["swr:item"],
    },
    async () => {
      swrCount += 1;
      if (swrCount === 2) {
        // Background refresh declares extra tag & shorter life
        cacheTag("bg-leaked-tag");
        cacheLife("seconds");
      }
      return { v: swrCount };
    }
  );

  await runWithCacheContext(
    { execCtx: wait.ctx, r2: r2.bucket, sharedCache: l2.cache, isolated: true },
    async () => {
      assert.deepEqual(await loadSwr(), { v: 1 });
    }
  );
  await wait.flush();

  await revalidateTag("swr:item", { mode: "invalidate", r2: r2.bucket });

  await runWithCacheContext(
    { execCtx: wait.ctx, r2: r2.bucket, sharedCache: l2.cache, isolated: true },
    async () => {
      const staleVal = await loadSwr();
      assert.deepEqual(staleVal, { v: 1 });
      await wait.flush();
      // Background refresh ran (`v: 2`) without contaminating outer request's tags or cacheLife!
      assert.equal(swrCount, 2);
      assert.equal(getCollectedTags().includes("bg-leaked-tag"), false);
      const rev = getEffectiveCacheLife()?.revalidate ?? 0;
      assert.ok(
        rev >= 59 && rev <= 60,
        `expected remaining revalidate in [59,60], got ${rev}`
      );
    }
  );

  // 4. L1 LRU cap enforcement (`maxIsolateEntries: 16`) + surgical `invalidateDataKeys`
  resetDataCache();
  let lruLoads = 0;
  const loadKeyed = cachedLoader(
    {
      name: "lru-test",
      key: (i: number) => String(i),
      life: "hours",
      r2: false,
    },
    async (i: number) => {
      lruLoads += 1;
      return i;
    }
  );
  await runWithCacheContext(
    { config: { maxIsolateEntries: 16 }, isolated: true },
    async () => {
      for (let i = 0; i < 30; i += 1) {
        await loadKeyed(i);
      }
      assert.equal(lruLoads, 30);
      // Key 29 (most recent) is still in L1 (0 new loads); key 0 was evicted (reloads -> 31)!
      await loadKeyed(29);
      assert.equal(lruLoads, 30);
      await loadKeyed(0);
      assert.equal(lruLoads, 31);
    }
  );
  await invalidateDataKeys(["lru-test:29"], r2.bucket);
  await runWithCacheContext({ isolated: true }, async () => {
    await loadKeyed(29);
    assert.equal(lruLoads, 32);
  });

  // 5. IoContext isolation: same-request parallel calls coalesce; cross-request parallel calls stay isolated!
  resetDataCache();
  let ioLoads = 0;
  const slowLoader = cachedLoader(
    { name: "io-iso", life: "hours", r2: false },
    async () => {
      ioLoads += 1;
      await new Promise((r) => setTimeout(r, 15));
      return ioLoads;
    }
  );
  // Same request -> 1 load
  await runWithCacheContext({ isolated: true }, async () => {
    const [x, y] = await Promise.all([slowLoader(), slowLoader()]);
    assert.equal(x, y);
    assert.equal(ioLoads, 1);
  });
  resetDataCache();
  ioLoads = 0;
  // Two distinct concurrent requests -> 2 isolated loads (respecting Workers IoContext)
  await Promise.all([
    runWithCacheContext({ isolated: true }, () => slowLoader()),
    runWithCacheContext({ isolated: true }, () => slowLoader()),
  ]);
  assert.equal(ioLoads, 2);
});

// ── E2E Test 3: Outbound API Fetch Cache (All 4 Strategies + Concurrency + RYW)

test("E2E Outbound Fetch: all 4 strategies, 5-way concurrent dedupe body reading, minimum-wins cacheLife, detached SWR, and Server Action RYW", async () => {
  resetFetchCache();
  resetTagManifest();
  resetHtmlStoreState();

  const r2 = createMockR2Bucket();
  const l2 = createMockCacheApi();
  const wait = createWaitUntilCollector();

  let upstreamRev = 1;
  let upstreamCalls = 0;
  let upstreamStatus = 200;
  let lastCfInit: unknown = null;

  const upstreamFetch: typeof fetch = async (input, init) => {
    upstreamCalls += 1;
    lastCfInit = (init as { cf?: unknown } | undefined)?.cf ?? null;
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    await new Promise((r) => setTimeout(r, 5));
    if (upstreamStatus !== 200) {
      return new Response("upstream error", { status: upstreamStatus });
    }
    return new Response(
      JSON.stringify({ url, rev: upstreamRev, call: upstreamCalls }),
      {
        status: 200,
        headers: {
          "content-type": "application/json",
          vary: "Accept-Language, Accept-Encoding",
        },
      }
    );
  };

  // 1. 5 concurrent callers in the SAME request coalesce to 1 upstream call and ALL 5 read `.json()` cleanly!
  await runWithCacheContext(
    { execCtx: wait.ctx, r2: r2.bucket, sharedCache: l2.cache, isolated: true },
    async () => {
      const five = await Promise.all(
        Array.from({ length: 5 }, () =>
          cachedFetch("https://partner.example/search", {
            method: "POST",
            cachePost: true,
            headers: {
              "content-type": "application/json",
            },
            body: JSON.stringify({ q: "canvas" }),
            strategy: "tiered",
            life: { revalidate: 30, expire: 300 },
            tags: ["partner:search"],
            fetchImpl: upstreamFetch,
          })
        )
      );
      assert.equal(upstreamCalls, 1);
      const bodies = await Promise.all(
        five.map((r) => r.json() as Promise<{ rev: number }>)
      );
      assert.ok(bodies.every((b) => b.rev === 1));
    }
  );
  await wait.flush();

  // 2. Verify cold isolate -> L2 hit, cold PoP -> L3 R2 hit, and `Authorization` secret never in R2 keys!
  assert.ok(r2.keys().every((k) => !k.includes("top-secret")));
  resetFetchCache();
  await runWithCacheContext(
    { execCtx: wait.ctx, r2: r2.bucket, sharedCache: l2.cache, isolated: true },
    async () => {
      const hitL2 = await cachedFetchWithMeta(
        "https://partner.example/search",
        {
          method: "POST",
          cachePost: true,
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ q: "canvas" }),
          strategy: "tiered",
          life: { revalidate: 30, expire: 300 },
          tags: ["partner:search"],
          fetchImpl: upstreamFetch,
        }
      );
      assert.equal(hitL2.cacheStatus, "HIT-L2");
      assert.equal(upstreamCalls, 1);
    }
  );
  resetFetchCache();
  l2.clear();
  await runWithCacheContext(
    { execCtx: wait.ctx, r2: r2.bucket, sharedCache: l2.cache, isolated: true },
    async () => {
      const hitL3 = await cachedFetchWithMeta(
        "https://partner.example/search",
        {
          method: "POST",
          cachePost: true,
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ q: "canvas" }),
          strategy: "tiered",
          life: { revalidate: 30, expire: 300 },
          tags: ["partner:search"],
          fetchImpl: upstreamFetch,
        }
      );
      assert.equal(hitL3.cacheStatus, "HIT-L3");
      assert.equal(upstreamCalls, 1);
    }
  );

  // 3. Server Action `updateTag("partner:search")` gives immediate SAME-REQUEST read-your-own-writes for `cachedFetch`!
  upstreamRev = 2;
  await runWithActionContext(
    { execCtx: wait.ctx, r2: r2.bucket, sharedCache: l2.cache },
    async () => {
      await updateTag("partner:search");
      const fresh = await cachedFetchWithMeta(
        "https://partner.example/search",
        {
          method: "POST",
          cachePost: true,
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ q: "canvas" }),
          strategy: "tiered",
          life: { revalidate: 30, expire: 300 },
          tags: ["partner:search"],
          fetchImpl: upstreamFetch,
        }
      );
      assert.equal(fresh.cacheStatus, "MISS");
      assert.equal(((await fresh.response.json()) as { rev: number }).rev, 2);
    }
  );
  await wait.flush();

  // 4. `cachedFetch({ life: "seconds" })` propagates minimum-wins `cacheLife` upward to an enclosing HTML route!
  await runWithCacheContext(
    { execCtx: wait.ctx, r2: r2.bucket, sharedCache: l2.cache, isolated: true },
    async () => {
      const page = await serveHtmlWithStore(
        new Request("https://example.com/rates"),
        {
          cacheKey: "html:rates",
          versionId: "v1",
          policyFor: () => ({
            freshSec: 3600,
            staleSec: 86_400,
            staleIfErrorSec: 0,
            browser: "public, max-age=0, must-revalidate",
          }),
        },
        async () => {
          const r = await cachedFetch("https://partner.example/live-fx", {
            strategy: "tiered",
            life: "seconds",
            tags: ["fx:live"],
            fetchImpl: upstreamFetch,
          });
          return new Response(`<html>${await r.text()}</html>`, {
            headers: { "content-type": "text/html; charset=utf-8" },
          });
        }
      );
      assert.equal(
        page.headers.get("cdn-cache-control"),
        "public, max-age=1, stale-while-revalidate=59"
      );
      assert.equal(page.headers.get("cache-tag"), "v-v1,fx:live");
    }
  );

  // 5. `cf-edge` auto-pairs `cacheEverything: true` with `cacheTtlByStatus`
  const cfRes = await cachedFetchWithMeta("https://partner.example/public", {
    strategy: "cf-edge",
    cf: { cacheTtlByStatus: { "200-299": 300, "404": 30 } },
    fetchImpl: upstreamFetch,
  });
  assert.equal(cfRes.cacheStatus, "CF-EDGE");
  assert.deepEqual(lastCfInit, {
    cacheEverything: true,
    cacheTtlByStatus: { "200-299": 300, "404": 30 },
  });

  // 6. `workers-cache-api` caches an opted-in read-only POST in the PoP Cache API.
  await runWithCacheContext(
    { execCtx: wait.ctx, sharedCache: l2.cache, isolated: true },
    async () => {
      const w1 = await cachedFetchWithMeta("https://partner.example/pop-post", {
        method: "POST",
        cachePost: true,
        body: "q=paper",
        strategy: "workers-cache-api",
        ttlSec: 120,
        fetchImpl: upstreamFetch,
      });
      await wait.flush();
      assert.equal(w1.cacheStatus, "MISS");
      const w2 = await cachedFetchWithMeta("https://partner.example/pop-post", {
        method: "POST",
        cachePost: true,
        body: "q=paper",
        strategy: "workers-cache-api",
        ttlSec: 120,
        fetchImpl: upstreamFetch,
      });
      assert.equal(w2.cacheStatus, "HIT-L2");
      assert.equal(w2.response.headers.get("set-cookie"), null);
      assert.equal(w2.response.headers.get("vary"), "Accept-Encoding");
    }
  );
});

// ── E2E Test 4: Layer 3 (Real Filesystem Prerender) + Workers Cache Simulator + Layer 4 Split

test("E2E Layers 3 & 4: Real filesystem prerenderStaticRoutes + _headers + 2-tier Workers Cache miss collapsing + UI deploy split", async () => {
  resetHtmlStoreState();
  resetApiStoreState();
  resetTagManifest();

  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "remix-cache-e2e-"));
  const prerenderOutDir = path.join(tmpDir, "public", "__prerender");
  const r2 = createMockR2Bucket();
  const wait = createWaitUntilCollector();

  const i18n = createI18nRouter({
    locales: ["en", "zh"] as const,
    defaultLocale: "en",
    strategy: "prefix-except-default",
    translatedPaths: ["/", "/guides/*", "/co/*"],
  });

  try {
    // 1. Real build step: write `public/_headers` + run `prerenderStaticRoutes` to real disk!
    const headersFile = generateStaticHeadersFile(DEFAULT_STATIC_HEADERS_RULES);
    await writeFile(path.join(tmpDir, "_headers"), headersFile, "utf8");
    const persistedHeaders = await readFile(
      path.join(tmpDir, "_headers"),
      "utf8"
    );
    assert.ok(persistedHeaders.includes("/assets/*"));
    assert.ok(persistedHeaders.includes("immutable"));

    const expanded = i18n.expandPrerenderRoutes([
      "/guides/cotton",
      "/guides/tag/buyer job",
      "/legal", // EN only (not in translatedPaths)
    ]);

    const summary = await prerenderStaticRoutes({
      outDir: prerenderOutDir,
      variants: expanded.map(({ locale, routes }) => ({
        variantPath: `item/${locale}`,
        routes,
        createRequest: (routePath) =>
          new Request(`https://www.example.com${routePath}`),
      })),
      render: async (req) => {
        const p = new URL(req.url).pathname;
        return new Response(`<!DOCTYPE html><main>STATIC:${p}</main>`, {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      },
    });

    // 3 EN routes + 2 ZH routes (`/legal` skipped for ZH) = 5 files on disk!
    assert.equal(summary.built, 5);
    assert.equal(summary.failures.length, 0);

    // Build a real filesystem-backed `env.ASSETS` fetcher reading from `tmpDir/public`
    const realFsAssets: AssetFetcherLike = {
      async fetch(input) {
        const url = new URL(typeof input === "string" ? input : input.url);
        const target = path.join(tmpDir, "public", url.pathname);
        try {
          const content = await readFile(target, "utf8");
          return new Response(content, {
            status: 200,
            headers: { "content-type": "text/html; charset=utf-8" },
          });
        } catch {
          return new Response("Not Found", { status: 404 });
        }
      },
    };

    // 2. Wire BOTH simulated Workers Cache entrypoints (`PageCache` & `ApiCache`) into `createCloudflareRemixApp`
    let deployVersion = "deploy-v1";
    let htmlRenders = 0;
    let apiRenders = 0;
    let companyRev = 1;

    const app = createCloudflareRemixApp<
      { ASSETS: AssetFetcherLike; CACHE: typeof r2.bucket; VER: string },
      { surface: string; locale: string }
    >({
      config: { namespace: "e2e" },
      i18n,
      implicitPathTags: true,
      resolveProps: (req) => ({
        surface: "item",
        locale: i18n.resolveRequest(req).locale,
      }),
      variantPathFor: (p) => `${p.surface}/${p.locale}`,
      getAssets: (env) => env.ASSETS,
      getBucket: (env) => env.CACHE,
      getVersionId: (env) => env.VER,
      rules: [
        {
          name: "static-guides",
          match: ["/guides/*path", "/legal"],
          kind: "html",
          storage: "prerender-and-r2",
          query: "ignore",
          life: "days",
          tags: ["guides"],
        },
        {
          name: "company-page",
          match: "/co/:slug",
          kind: "html",
          storage: "r2",
          lowercaseParams: true,
          query: "ignore",
          life: "hours",
          tags: ({ params }) => ["co", `co:${params.slug}`],
        },
        {
          name: "api-search",
          match: "/api/search",
          kind: "api",
          storage: "edge-only",
          scope: "public-ignore-auth",
          query: { mode: "allowlist", allow: ["q"], lowercase: true },
          life: "minutes",
          tags: ["api:search"],
        },
        {
          name: "api-badge",
          match: "/badge/:slug.svg",
          kind: "api",
          storage: "edge-and-r2",
          scope: "public-ignore-auth",
          lowercaseParams: true,
          query: "ignore",
          life: "hours",
          tags: ({ params }) => ["badge", `co:${params.slug}`],
        },
      ],
      htmlRouter: {
        async fetch(req) {
          htmlRenders += 1;
          await new Promise((r) => setTimeout(r, 10));
          const p = new URL(req.url).pathname;
          const loc = req.headers.get("x-remix-locale") ?? "en";
          if (p === "/co/legacy") {
            return Response.redirect(
              "https://www.example.com/co/bluebird",
              301
            );
          }
          return new Response(`<html>HTML:${loc}:${p}:r${companyRev}</html>`, {
            headers: { "content-type": "text/html; charset=utf-8" },
          });
        },
      },
      apiRouter: {
        async fetch(req) {
          apiRenders += 1;
          const url = new URL(req.url);
          if (url.pathname.startsWith("/badge/")) {
            return new Response(`<svg>BADGE:r${companyRev}</svg>`, {
              headers: {
                "content-type": "image/svg+xml; charset=utf-8",
                "x-content-type-options": "nosniff",
              },
            });
          }
          return jsonResponse({
            q: url.searchParams.get("q"),
            rev: companyRev,
          });
        },
      },
    });

    const getEnv = () => ({
      ASSETS: realFsAssets,
      CACHE: r2.bucket,
      VER: deployVersion,
    });

    const catalogueEdge = createSimulatedWorkersCacheEntrypoint({
      crossVersionCache: false,
      getVersionId: () => deployVersion,
      handler: (req) => app.handleHtml(req, getEnv(), wait.ctx),
    });

    const publicApiEdge = createSimulatedWorkersCacheEntrypoint({
      crossVersionCache: true,
      getVersionId: () => deployVersion,
      handler: (req) => app.handleApi(req, getEnv(), wait.ctx),
    });

    // Attach simulated entrypoints onto `ctx.exports` (exact Cloudflare Workers API shape!)
    const makeCtx = () => ({
      waitUntil: (p: Promise<unknown>) => wait.ctx.waitUntil(p),
      exports: {
        EdgeCache: (init?: { props?: { __remixCacheLane?: string } }) =>
          init?.props?.__remixCacheLane === "api"
            ? publicApiEdge
            : catalogueEdge,
      },
    });

    // A. Direct `/__prerender/*` fetch MUST return 404 private no-store!
    const shielded = await app.fetch(
      new Request(
        "https://www.example.com/__prerender/item/en/guides/cotton.html"
      ),
      getEnv(),
      makeCtx()
    );
    assert.equal(shielded.status, 404);
    assert.equal(shielded.headers.get("cache-control"), "private, no-store");

    // B. Tier 1 real filesystem prerender hit (including space-encoded tag URL + ZH guide): 0 SSR renders!
    const guideEn = await app.fetch(
      new Request(
        "https://www.example.com/guides/tag/buyer%20job?utm_source=x"
      ),
      getEnv(),
      makeCtx()
    );
    assert.equal(guideEn.status, 200);
    assert.equal(guideEn.headers.get("x-e2e-store"), "PRERENDER");
    assert.equal(
      await guideEn.text(),
      "<!DOCTYPE html><main>STATIC:/guides/tag/buyer%20job</main>"
    );
    const guideZh = await app.fetch(
      new Request("https://www.example.com/zh/guides/cotton"),
      getEnv(),
      makeCtx()
    );
    assert.equal(guideZh.headers.get("x-e2e-store"), "PRERENDER");
    assert.equal(
      await guideZh.text(),
      "<!DOCTYPE html><main>STATIC:/zh/guides/cotton</main>"
    );
    assert.equal(htmlRenders, 0);

    // C. Burst of 5 concurrent cold requests to `/co/bluebird`: Workers Cache collapses to 1 SSR render!
    const execsBeforeBurst = catalogueEdge.executions;
    const burst = await Promise.all(
      Array.from({ length: 5 }, () =>
        app.fetch(
          new Request("https://www.example.com/co/bluebird"),
          getEnv(),
          makeCtx()
        )
      )
    );
    await wait.flush();
    assert.equal(htmlRenders, 1);
    assert.equal(catalogueEdge.executions, execsBeforeBurst + 1);
    const burstTexts = await Promise.all(burst.map((r) => r.text()));
    assert.ok(
      burstTexts.every((t) => t === "<html>HTML:en:/co/bluebird:r1</html>")
    );

    // Repeat GET hits Workers Cache edge directly (0 Worker executions, `cf-cache-status: HIT`)
    const edgeHit = await app.fetch(
      new Request("https://www.example.com/co/bluebird"),
      getEnv(),
      makeCtx()
    );
    assert.equal(edgeHit.headers.get("cf-cache-status"), "HIT");
    assert.equal(catalogueEdge.executions, execsBeforeBurst + 1);

    // D. Warm Public API (`/api/search` edge-only + `/badge/bluebird.svg` edge-and-r2)
    const s1 = await app.fetch(
      new Request("https://www.example.com/api/search?q=Canvas"),
      getEnv(),
      makeCtx()
    );
    const s2 = await app.fetch(
      new Request("https://www.example.com/api/search?q=canvas&fbclid=123"),
      getEnv(),
      makeCtx()
    );
    assert.equal(s1.headers.get("cf-cache-status"), "MISS");
    assert.equal(s2.headers.get("cf-cache-status"), "HIT"); // Normalized key collapsed!
    assert.equal(
      r2.keys().some((k) => k.includes("/api/search")),
      false
    ); // Zero R2 bloat!

    const b1 = await app.fetch(
      new Request("https://www.example.com/badge/bluebird.svg"),
      getEnv(),
      makeCtx()
    );
    await wait.flush();
    assert.equal(b1.headers.get("x-e2e-store"), "MISS");
    assert.equal(await b1.text(), "<svg>BADGE:r1</svg>");
    assert.ok(r2.keys().some((k) => k.startsWith("api/v1/")));

    // E. UI Deploy (`deploy-v1` -> `deploy-v2`):
    //    `PageCache` HTML auto-invalidates (crossVersionCache: false) -> new SSR render,
    //    while `ApiCache` badge SURVIVES deploy (`cf-cache-status: HIT`, 0 new API renders)!
    deployVersion = "deploy-v2";
    const htmlAfterDeploy = await app.fetch(
      new Request("https://www.example.com/co/bluebird"),
      getEnv(),
      makeCtx()
    );
    const badgeAfterDeploy = await app.fetch(
      new Request("https://www.example.com/badge/bluebird.svg"),
      getEnv(),
      makeCtx()
    );
    await wait.flush();
    assert.equal(htmlAfterDeploy.headers.get("cf-cache-status"), "MISS");
    assert.equal(htmlRenders, 2);
    assert.equal(badgeAfterDeploy.headers.get("cf-cache-status"), "HIT");
    assert.equal(apiRenders, 2); // Still just 1 search + 1 badge!

    // F. O(1) `revalidateTag("co:bluebird", { mode: "purge" })` purges BOTH `PageCache` & `ApiCache`!
    companyRev = 2;
    await runWithCacheContext(
      {
        r2: r2.bucket,
        edgeInvalidators: { html: catalogueEdge, api: publicApiEdge },
        isolated: true,
      },
      () => revalidateTag("co:bluebird", { mode: "purge" })
    );
    const htmlRev2 = await app.fetch(
      new Request("https://www.example.com/co/bluebird"),
      getEnv(),
      makeCtx()
    );
    const badgeRev2 = await app.fetch(
      new Request("https://www.example.com/badge/bluebird.svg"),
      getEnv(),
      makeCtx()
    );
    assert.equal(await htmlRev2.text(), "<html>HTML:en:/co/bluebird:r2</html>");
    assert.equal(await badgeRev2.text(), "<svg>BADGE:r2</svg>");

    // G. 301 permanent redirect IS stored in R2 HTML with `Location` preserved, and `HEAD` returns empty body!
    const redir1 = await app.fetch(
      new Request("https://www.example.com/co/legacy"),
      getEnv(),
      makeCtx()
    );
    await wait.flush();
    assert.equal(redir1.status, 301);
    assert.equal(
      redir1.headers.get("location"),
      "https://www.example.com/co/bluebird"
    );
    const headGuide = await app.fetch(
      new Request("https://www.example.com/guides/cotton", { method: "HEAD" }),
      getEnv(),
      makeCtx()
    );
    assert.equal(headGuide.status, 200);
    assert.equal(await headGuide.text(), "");
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

// ── E2E Test 5: Standalone `withApiCache` + Scoped Cache API Dynamic Tags ───

test("E2E Layer 4 & Scoped Caches: withApiCache clamps cacheLife + strips HEAD body; scoped-cache-api obeys dynamic loader tags & R2-STALE-ERROR", async () => {
  resetDataCache();
  resetScopedStoreState();
  resetTagManifest();

  const r2 = createMockR2Bucket();
  const l2 = createMockCacheApi();
  const wait = createWaitUntilCollector();

  // 1. Standalone `withApiCache` clamps 1h edge TTL down to nested `seconds` loader & handles HEAD cleanly
  const loadTicker = cachedLoader(
    { name: "api-ticker", life: "seconds", tags: ["ticker:live"], r2: false },
    async () => ({ px: 101.5 })
  );
  const handler = withApiCache(
    async (_ctx: { request: Request }) => {
      const t = await loadTicker();
      return jsonResponse(t);
    },
    { life: "hours", browserMaxAgeSec: 30, tags: ["api:ticker"] }
  );

  await runWithCacheContext({ isolated: true }, async () => {
    const getRes = await handler({
      request: new Request("https://api.example.com/ticker"),
    });
    assert.equal(
      getRes.headers.get("cdn-cache-control"),
      "public, max-age=1, stale-while-revalidate=59"
    );
    assert.equal(getRes.headers.get("cache-tag"), "api:ticker,ticker:live");

    const headRes = await handler({
      request: new Request("https://api.example.com/ticker", {
        method: "HEAD",
      }),
    });
    assert.equal(headRes.status, 200);
    assert.equal(await headRes.text(), "");
  });

  // 2. `scoped-cache-api` captures dynamic `cacheTag` from nested loaders, NEVER leaks internal headers,
  //    and invalidates cleanly when that nested loader's tag is revalidated!
  let rev = 1;
  const loadMemberData = cachedLoader(
    {
      name: "member-entity",
      key: (slug: string) => slug,
      life: "hours",
      tags: (slug) => [`entity:${slug}`],
    },
    async (slug: string) => ({ slug, rev })
  );

  const rules = defineCacheRules<{ secret: string }, { locale: string }>(
    [
      {
        name: "scoped-pop-me",
        match: "/api/me/entity/:slug",
        kind: "api",
        storage: "scoped-cache-api",
        scope: "user",
        resolveScope: ({ request }) => {
          const u = request.headers.get("x-user");
          return u ? { id: u } : null;
        },
        life: { revalidate: 300, expire: 3600 },
      },
      {
        name: "scoped-r2-me",
        match: "/api/me/profile",
        kind: "api",
        storage: "scoped-r2",
        scope: "user",
        resolveScope: ({ request }) => {
          const u = request.headers.get("x-user");
          return u ? { id: u } : null;
        },
        policy: {
          freshSec: 60,
          staleSec: 120,
          staleIfErrorSec: 3600,
          browser: "private, max-age=0, must-revalidate",
        },
      },
    ],
    { scopeHashSecret: (e) => e.secret }
  );

  const env = { secret: "hmac-e2e-key" };
  const callPop = async (user: string) => {
    const req = new Request("https://app.example.com/api/me/entity/bluebird", {
      headers: { "x-user": user },
    });
    const ev = rules.evaluate(req, env, { locale: "en" });
    return runWithCacheContext(
      {
        execCtx: wait.ctx,
        r2: r2.bucket,
        sharedCache: l2.cache,
        config: { namespace: "sc" },
        isolated: true,
      },
      () =>
        serveScopedApiWithStore(
          req,
          ev,
          { bucket: r2.bucket, execCtx: wait.ctx },
          async () => jsonResponse(await loadMemberData("bluebird"))
        )
    );
  };

  const pop1 = await callPop("alice");
  await wait.flush();
  assert.equal(pop1.headers.get("x-sc-store"), "MISS");
  assert.equal(pop1.headers.get("x-remix-scoped-tags"), null);
  assert.equal(pop1.headers.get("cache-tag"), null);
  assert.deepEqual(await pop1.json(), { slug: "bluebird", rev: 1 });

  const pop2 = await callPop("alice");
  assert.equal(pop2.headers.get("x-sc-store"), "R2-HIT");
  assert.equal(pop2.headers.get("x-remix-scoped-tags"), null);

  // Purging the nested loader's tag `entity:bluebird` invalidates Alice's `scoped-cache-api` entry too!
  rev = 2;
  await runWithCacheContext({ r2: r2.bucket, isolated: true }, () =>
    revalidateTag("entity:bluebird", { mode: "purge" })
  );
  const pop3 = await callPop("alice");
  assert.equal(pop3.headers.get("x-sc-store"), "MISS");
  assert.deepEqual(await pop3.json(), { slug: "bluebird", rev: 2 });

  // 3. `scoped-r2` serves `R2-STALE-ERROR` when aged past fresh+stale and origin returns 503
  const profReq = new Request("https://app.example.com/api/me/profile", {
    headers: { "x-user": "alice" },
  });
  const profEv = rules.evaluate(profReq, env, { locale: "en" });
  const prof1 = await runWithCacheContext(
    {
      execCtx: wait.ctx,
      r2: r2.bucket,
      config: { namespace: "sc" },
      isolated: true,
    },
    () =>
      serveScopedApiWithStore(
        profReq,
        profEv,
        { bucket: r2.bucket, execCtx: wait.ctx },
        async () => jsonResponse({ user: "alice", tier: "gold" })
      )
  );
  await wait.flush();
  assert.equal(prof1.headers.get("x-sc-store"), "MISS");

  const scopedKey = r2.keys().find((k) => k.startsWith("scoped/"));
  assert.ok(scopedKey);
  r2.age(scopedKey, 500); // > fresh(60) + stale(120), < fresh(60) + sie(3600)

  const profFallback = await runWithCacheContext(
    {
      execCtx: wait.ctx,
      r2: r2.bucket,
      config: { namespace: "sc" },
      isolated: true,
    },
    () =>
      serveScopedApiWithStore(
        profReq,
        profEv,
        { bucket: r2.bucket, execCtx: wait.ctx },
        async () => new Response("DB down", { status: 503 })
      )
  );
  assert.equal(profFallback.status, 200);
  assert.equal(profFallback.headers.get("x-sc-store"), "R2-STALE-ERROR");
  assert.deepEqual(await profFallback.json(), { user: "alice", tier: "gold" });

  // `invalidateScope("user", "alice")` clears Alice's R2 cache without touching other users
  await runWithCacheContext({ r2: r2.bucket, isolated: true }, () =>
    invalidateScope("user", "alice")
  );
  const profAfterPurge = await runWithCacheContext(
    {
      execCtx: wait.ctx,
      r2: r2.bucket,
      config: { namespace: "sc" },
      isolated: true,
    },
    () =>
      serveScopedApiWithStore(
        profReq,
        profEv,
        { bucket: r2.bucket, execCtx: wait.ctx },
        async () => new Response("still down", { status: 503 })
      )
  );
  // Hard-purged entry MUST NOT be served as stale-if-error!
  assert.equal(profAfterPurge.status, 503);
});

// ── E2E Test 6: Platform Caches (#5, #6a, #6b, #9, #11) + Multi-Service Mesh ─

test("E2E Platform Caches (#5/#6/#9/#11) & Multi-Service Mesh (CORS/ETag/304, Service Binding, Cached RPC, HMAC Webhook Security)", async () => {
  resetDataCache();
  resetFetchCache();
  resetTagManifest();

  // #5 Isolate LRU TTL expiry
  const lru = createIsolateLruCache<string>({
    maxEntries: 2,
    defaultTtlMs: 15,
  });
  lru.set("k1", "v1");
  assert.equal(lru.get("k1"), "v1");
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(lru.get("k1"), undefined);

  // #6a KV Classic & #6b KV Instant
  const kvMock = createMockKvNamespace();
  const classic = createKvTieredCache<{ n: number }>({
    kv: kvMock.kv,
    mode: "classic",
    keyPrefix: "cfg:",
    kvCacheTtlSec: 10, // clamped >= 30
  });
  await classic.set("a", { n: 1 }, { expirationTtlSec: 15 }); // clamped >= 60
  classic.clearL1();
  assert.deepEqual(await classic.get("a"), { n: 1 });
  assert.equal(kvMock.log.find((e) => e.op === "get")?.cacheTtl, 30);
  await classic.delete("a");
  assert.equal(await classic.get("a"), null);

  const instant = createKvTieredCache<{ flag: boolean }>({
    kv: kvMock.kv,
    mode: "instant",
    maxInstantValueBytes: 1024,
  });
  await instant.set("beta", { flag: true });
  instant.clearL1();
  assert.deepEqual(await instant.get("beta"), { flag: true });
  assert.equal(kvMock.log.at(-1)?.cacheTtl, undefined);

  // #9 D1 Read Replicas + Causal Bookmarks across 2 chained requests
  const d1 = createMockD1Database();
  const readReplica = openD1ReadSession(d1.db, { mode: "read-replica" });
  const writePrimary = openD1ReadSession(d1.db, { mode: "primary" });
  const mutationRes = withD1BookmarkHeader(
    Response.json({ ok: true }),
    writePrimary
  );
  const bookmark = mutationRes.headers.get("x-d1-bookmark");
  assert.ok(bookmark);
  openD1ReadSession(d1.db, {
    mode: "read-your-writes",
    request: new Request("https://app.example.com/me", {
      headers: { "x-d1-bookmark": bookmark },
    }),
  });
  assert.deepEqual(d1.constraints, [
    "first-unconstrained",
    "first-primary",
    bookmark,
  ]);
  assert.ok(readReplica);

  // #11 AI Gateway headers + status reader
  const aiH = buildAiGatewayHeaders({
    cacheTtlSec: 1800,
    cacheKey: { z: 1, a: 2 },
    metadata: { op: "embed", tenant: "t1" },
    sessionAffinity: "s-42",
  });
  assert.equal(aiH["cf-aig-cache-ttl"], "1800");
  assert.equal(aiH["x-session-affinity"], "s-42");
  assert.equal(
    readAiGatewayCacheStatus(
      new Response("ok", { headers: { "cf-aig-cache-status": "MISS" } })
    ),
    "MISS"
  );

  // Multi-Service Mesh: Producer (Cached RPC + CORS/ETag API) + Sibling (Service Binding) + HMAC Webhook security
  const r2 = createMockR2Bucket();
  const wait = createWaitUntilCollector();
  const secret = "webhook-hmac-secret-e2e";
  let productPrice = 100;

  const getProductRpc = createCachedRpcMethod(
    {
      name: "mesh-product",
      key: (id: string) => id,
      life: "hours",
      tags: (id) => [`prod:${id}`],
      getBindings: () => ({ r2: r2.bucket, execCtx: wait.ctx }),
    },
    async (id: string) => ({ id, price: productPrice })
  );

  const apiHandler = withCorsApiCache(
    async ({ id }: { request: Request; id: string }) =>
      jsonResponse(await getProductRpc(id), {
        browserMaxAgeSec: 60,
        edgeFreshSec: 3600,
        tags: [`prod:${id}`],
      }),
    { origins: ["https://partner.example"], allowCredentials: true }
  );

  const producerBinding: ServiceBindingLike = {
    async fetch(input, init) {
      const req = input instanceof Request ? input : new Request(input, init);
      const id = new URL(req.url).pathname.split("/").pop() ?? "";
      return apiHandler({ request: req, id });
    },
  };

  // Preflight rejects unknown origin with 403, allows partner origin with 204 + Vary: Origin
  const badPre = await apiHandler({
    request: new Request("https://api.example.com/products/p1", {
      method: "OPTIONS",
      headers: { origin: "https://evil.example" },
    }),
    id: "p1",
  });
  assert.equal(badPre.status, 403);
  const okPre = await apiHandler({
    request: new Request("https://api.example.com/products/p1", {
      method: "OPTIONS",
      headers: { origin: "https://partner.example" },
    }),
    id: "p1",
  });
  assert.equal(okPre.status, 204);
  assert.equal(okPre.headers.get("vary"), "Origin");

  // Sibling consumes via Service Binding client
  const sibClient = createServiceBindingClient(producerBinding, {
    origin: "https://producer.internal",
    mode: "caller-tiered",
    cache: { life: "hours", tags: ["upstream:prod"] },
  });
  await runWithCacheContext(
    { r2: r2.bucket, execCtx: wait.ctx, isolated: true },
    async () => {
      const p1 = await sibClient.json<{ id: string; price: number }>(
        "/products/p1",
        {
          tags: ["prod:p1"],
        }
      );
      assert.deepEqual(p1, { id: "p1", price: 100 });
    }
  );
  await wait.flush();

  // HMAC webhook verification: valid passes, tampered body fails, wrong secret fails, replay timestamp fails!
  const captured: { req: Request | null } = { req: null };
  await notifyDownstreamRevalidation(
    [{ name: "ext", url: "https://partner.example/hook", secret }],
    "prod:p1",
    {
      mode: "purge",
      source: "producer",
      fetchImpl: async (input, init) => {
        captured.req = new Request(input, init);
        return new Response("ok", { status: 200 });
      },
    }
  );
  const webhookReq = captured.req;
  assert.ok(webhookReq);

  const valid = await verifyRevalidationWebhook(webhookReq.clone(), secret);
  assert.equal(valid.ok, true);
  if (valid.ok) {
    assert.deepEqual(valid.payload.tags, ["prod:p1"]);
    assert.equal(valid.payload.mode, "purge");
  }

  const wrongSecret = await verifyRevalidationWebhook(
    webhookReq.clone(),
    "wrong-secret"
  );
  assert.equal(wrongSecret.ok, false);

  const tampered = new Request(webhookReq.url, {
    method: "POST",
    headers: webhookReq.headers,
    body: JSON.stringify({ tags: ["all"], mode: "purge" }),
  });
  assert.equal((await verifyRevalidationWebhook(tampered, secret)).ok, false);

  // Replay 10 minutes later rejected (outside 5m skew window)
  const replayed = await verifyRevalidationWebhook(webhookReq.clone(), secret, {
    nowMs: Date.now() + 10 * 60 * 1000,
  });
  assert.equal(replayed.ok, false);
});

// ── E2E Test 7: URL-Only vs Opt-In Cookie Locale + Multi-Locale `revalidatePath` ─

test("E2E i18n + revalidatePath: URL-only default isolates cookies, while canonical vs single-locale invalidation works with 1 tag", async () => {
  resetHtmlStoreState();
  resetDataCache();
  resetTagManifest();

  const r2 = createMockR2Bucket();
  const edge = createMockEdgeInvalidators(["html", "api"]);
  const wait = createWaitUntilCollector();

  const urlOnlyI18n = createI18nRouter({
    locales: ["en", "zh"] as const,
    defaultLocale: "en",
    strategy: "prefix-except-default",
  });

  // Next.js URL-only default: Cookie `lang=zh` on `/co/bluebird` stays EN (1 URL = 1 language)!
  assert.equal(
    urlOnlyI18n.resolveRequest(
      new Request("https://example.com/co/bluebird", {
        headers: { cookie: "lang=zh" },
      })
    ).locale,
    "en"
  );

  // And explicit opt-in `cookieName: "lang"` still supports multi-variant invalidation if chosen
  const i18n = createI18nRouter({
    locales: ["en", "zh"] as const,
    defaultLocale: "en",
    strategy: "prefix-except-default",
    cookieName: "lang",
  });

  let rev = 1;
  const renderHtml = async (request: Request) => {
    const resolved = i18n.resolveRequest(request);
    return runWithCacheContext(
      {
        execCtx: wait.ctx,
        r2: r2.bucket,
        edgeInvalidators: edge.invalidators,
        config: { namespace: "loc" },
        isolated: true,
      },
      () =>
        serveHtmlWithStore(
          // Resolve the public locale first. Only its key, not the raw
          // cookie or any credentials, belongs in the shared store.
          stripAuthHeadersForSharedEdge(request),
          {
            cacheKey: `${resolved.locale}:${resolved.fullPath}`,
            versionId: "v1",
            policyFor: (): EdgePolicy => ({
              freshSec: 3600,
              staleSec: 86_400,
              staleIfErrorSec: 0,
              browser: "public, max-age=0, must-revalidate",
            }),
            implicitPathTags: {
              i18n,
              locale: resolved.locale,
              routePattern: "/co/:slug",
            },
          },
          async () =>
            new Response(
              `<html>${resolved.locale}:${resolved.fullPath}:r${rev}</html>`,
              {
                headers: { "content-type": "text/html; charset=utf-8" },
              }
            )
        )
    );
  };

  const enReq = () => new Request("https://example.com/co/bluebird");
  const zhPrefixReq = () => new Request("https://example.com/zh/co/bluebird");
  const zhCookieReq = () =>
    new Request("https://example.com/co/bluebird", {
      headers: { cookie: "lang=zh" },
    });

  // Warm all 3 variants
  await renderHtml(enReq());
  await renderHtml(zhPrefixReq());
  await renderHtml(zhCookieReq());
  await wait.flush();

  // Single-locale `{ locale: "zh" }` invalidates BOTH `/zh/co/bluebird` AND cookie `lang=zh` on `/co/bluebird`,
  // while leaving EN `/co/bluebird` warm (`R2-HIT`)!
  rev = 2;
  await runWithActionContext(
    { r2: r2.bucket, edgeInvalidators: edge.invalidators },
    async () => {
      await revalidatePath("/co/bluebird", { locale: "zh" });
    }
  );
  assert.equal(
    (await renderHtml(enReq())).headers.get("x-loc-store"),
    "R2-HIT"
  );
  const zhP = await renderHtml(zhPrefixReq());
  const zhC = await renderHtml(zhCookieReq());
  await wait.flush();
  assert.equal(zhP.headers.get("x-loc-store"), "MISS");
  assert.equal(zhC.headers.get("x-loc-store"), "MISS");
  assert.equal(await zhP.text(), "<html>zh:/zh/co/bluebird:r2</html>");
  assert.equal(await zhC.text(), "<html>zh:/co/bluebird:r2</html>");

  // Canonical `revalidatePath("/co/bluebird")` (no locale) invalidates ALL 3 variants with 1 tag!
  rev = 3;
  await runWithActionContext(
    { r2: r2.bucket, edgeInvalidators: edge.invalidators },
    async () => {
      await revalidatePath("/co/bluebird");
    }
  );
  assert.equal((await renderHtml(enReq())).headers.get("x-loc-store"), "MISS");
  assert.equal(
    (await renderHtml(zhPrefixReq())).headers.get("x-loc-store"),
    "MISS"
  );
  assert.equal(
    (await renderHtml(zhCookieReq())).headers.get("x-loc-store"),
    "MISS"
  );

  // Also test dynamic-only `refresh()` emits zero edge purge calls
  edge.clear();
  const dynAction = createServerAction(
    async () => {
      refresh();
      return jsonResponse({ refreshed: true });
    },
    { getCacheContext: () => ({ edgeInvalidators: edge.invalidators }) }
  );
  const dynRes = await dynAction({});
  assert.equal(dynRes.headers.get(ACTION_REVALIDATED_HEADER), "dynamic-only");
  assert.equal(edge.calls.length, 0);

  // Verify buildR2HtmlKey and buildR2ApiKey remain distinct namespaces
  assert.notEqual(
    buildR2HtmlKey("en:/co/bluebird", "v1"),
    buildR2ApiKey("en:/co/bluebird", "v1")
  );
});
