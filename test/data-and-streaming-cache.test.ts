import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createElement, Frame } from "remix/component";
import { renderToStream } from "remix/component/server";
import { test } from "vite-plus/test";

import {
  buildStaticFrameUrl,
  createStaticFramePrefetch,
  createStaticFrameResolver,
} from "../src/client.ts";
import {
  cache,
  cachedFetch,
  createFrameCacheKey,
  markCacheStreamError,
  noStore,
  remixCache,
  resetFetchCache,
  runWithCacheRuntime,
  uninstallScopedFetchGate,
} from "../src/cloudflare.ts";
import type { CacheAwareMiddlewareContext } from "../src/cloudflare.ts";
import {
  cached,
  resetDataCache,
  resetTagManifest,
  revalidateTag,
  runWithCacheContext,
} from "../src/index.ts";
import {
  buildStaticFrameAssetPath,
  prerenderStaticRoutes,
} from "../src/prerender-entry.ts";
import {
  createMockCacheApi,
  createMockR2Bucket,
  createWaitUntilCollector,
} from "../src/testing.ts";
import { useClock } from "./clock.ts";

async function readStreamText(
  stream: ReadableStream<Uint8Array>
): Promise<string> {
  const reader = stream.getReader();
  const dec = new TextDecoder();
  let out = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    out += dec.decode(value, { stream: true });
  }
  return out + dec.decode();
}

test("cached() payload-aware policies bubble TTL/tags/noStore while surviving inside personalized noStore() routes", async () => {
  resetDataCache();
  resetTagManifest();
  const r2 = createMockR2Bucket();
  const cacheApi = createMockCacheApi();
  const wait = createWaitUntilCollector();

  let erpCalls = 0;
  const fetchSupplierQuote = cached(
    ["supplier-quote"],
    async (sku: string) => {
      erpCalls += 1;
      if (sku === "broken") {
        return {
          sku,
          price: null as number | null,
          isSpotPrice: false,
          degraded: true,
        };
      }
      if (sku === "spot-cotton") {
        return { sku, price: 42, isSpotPrice: true, degraded: false };
      }
      return { sku, price: 120, isSpotPrice: false, degraded: false };
    },
    (quote, sku) => {
      if (quote.degraded) return "skip";
      if (quote.isSpotPrice) {
        return { revalidate: 5, swr: 10, tags: [`quote:${sku}`] };
      }
      return { revalidate: 3600, swr: 86400, tags: ["quotes", `quote:${sku}`] };
    }
  );

  const mw = cache({ ttl: 7200, swr: 86400, l2: false });

  // 1. Standard SKU caches for 3600s + bubbles tags + clamps outer 7200s -> 3600s
  await runWithCacheContext(
    {
      r2: r2.bucket,
      sharedCache: cacheApi.cache,
      execCtx: wait.ctx,
      isolated: true,
    },
    async () => {
      const res = await mw(
        { request: new Request("https://example.com/p/journal-coat") },
        async () => {
          const quote = await fetchSupplierQuote("journal-coat");
          return new Response(`price=${quote.price}`);
        }
      );
      assert.equal(await res.text(), "price=120");
      assert.equal(
        res.headers.get("cdn-cache-control"),
        "public, max-age=3600, stale-while-revalidate=86400"
      );
      assert.equal(
        res.headers.get("cache-tag"),
        "_rt:path:https%3A%2F%2Fexample.com:/p/journal-coat,quotes,quote:journal-coat"
      );
    }
  );
  await wait.flush();
  assert.equal(erpCalls, 1);

  // 2. Spot-priced SKU clamps outer 7200s down to 5s!
  await runWithCacheContext(
    {
      r2: r2.bucket,
      sharedCache: cacheApi.cache,
      execCtx: wait.ctx,
      isolated: true,
    },
    async () => {
      const res = await mw(
        { request: new Request("https://example.com/p/spot-cotton") },
        async () => {
          const quote = await fetchSupplierQuote("spot-cotton");
          return new Response(`price=${quote.price}`);
        }
      );
      assert.equal(await res.text(), "price=42");
      assert.equal(
        res.headers.get("cdn-cache-control"),
        "public, max-age=5, stale-while-revalidate=10"
      );
      assert.equal(
        res.headers.get("cache-tag"),
        "_rt:path:https%3A%2F%2Fexample.com:/p/spot-cotton,quote:spot-cotton"
      );
    }
  );
  await wait.flush();
  assert.equal(erpCalls, 2);

  // 3. Degraded response returns "skip" -> skips data cache AND bails out outer HTML!
  await runWithCacheContext(
    {
      r2: r2.bucket,
      sharedCache: cacheApi.cache,
      execCtx: wait.ctx,
      isolated: true,
    },
    async () => {
      const res = await mw(
        { request: new Request("https://example.com/p/broken") },
        async () => {
          const quote = await fetchSupplierQuote("broken");
          return new Response(`degraded=${quote.degraded}`);
        }
      );
      assert.equal(res.headers.get("cache-control"), "private, no-store");
      assert.equal(res.headers.get("cdn-cache-control"), null);
      assert.equal(res.headers.get("cache-tag"), null);
    }
  );
  assert.equal(erpCalls, 3);
  // Repeating degraded call must NOT hit data cache
  await runWithCacheContext(
    {
      r2: r2.bucket,
      sharedCache: cacheApi.cache,
      execCtx: wait.ctx,
      isolated: true,
    },
    async () => {
      await fetchSupplierQuote("broken");
    }
  );
  assert.equal(erpCalls, 4);

  // 4. Personalized route calling noStore() keeps outer HTML private,no-store
  //    WHILE sibling cached() for journal-coat STILL serves from L1/L2 (0 extra ERP calls!)
  await runWithCacheContext(
    {
      r2: r2.bucket,
      sharedCache: cacheApi.cache,
      execCtx: wait.ctx,
      isolated: true,
    },
    async () => {
      const res = await mw(
        { request: new Request("https://example.com/dashboard") },
        async () => {
          noStore(); // e.g. getViewerSession(request)
          const quote = await fetchSupplierQuote("journal-coat");
          return new Response(`dash price=${quote.price}`);
        }
      );
      assert.equal(await res.text(), "dash price=120");
      assert.equal(res.headers.get("cache-control"), "private, no-store");
      assert.equal(res.headers.get("cdn-cache-control"), null);
    }
  );
  assert.equal(
    erpCalls,
    4,
    "sibling cached() must still hit L1/L2 inside a noStore() route"
  );

  // 5. O(1) revalidateTag("quote:journal-coat") invalidates the dynamic cached() entry
  await runWithCacheContext(
    {
      r2: r2.bucket,
      sharedCache: cacheApi.cache,
      execCtx: wait.ctx,
      isolated: true,
    },
    async () => {
      await revalidateTag("quote:journal-coat", { mode: "purge" });
      const refreshed = await fetchSupplierQuote("journal-coat");
      assert.equal(refreshed.price, 120);
    }
  );
  assert.equal(erpCalls, 5);
});

test("cachedFetch(..., { decidePolicy }) skips degraded responses with noStore() and bubbles dynamic TTL/tags on MISS and HIT", async () => {
  const advance = useClock();
  resetFetchCache();
  resetTagManifest();
  const cacheApi = createMockCacheApi();
  const wait = createWaitUntilCollector();
  const mw = cache({ ttl: 3600, swr: 7200, l2: false });

  let calls = 0;
  const mockFetch = (async (input: RequestInfo | URL) => {
    calls += 1;
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    if (url.includes("degraded")) {
      return new Response(JSON.stringify({ degraded: true }), {
        headers: { "content-type": "application/json" },
      });
    }
    return new Response(JSON.stringify({ rate: 7.25, degraded: false }), {
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;

  const decidePolicy = async (res: Response) => {
    const body = (await res.json()) as { degraded?: boolean };
    if (body.degraded) return "skip" as const;
    return { revalidate: 120, swr: 300, tags: ["fx:usd"] };
  };

  // 1. Degraded HTTP response -> BYPASS + noStore() on outer route
  await runWithCacheContext(
    { sharedCache: cacheApi.cache, execCtx: wait.ctx, isolated: true },
    async () => {
      const res = await mw(
        { request: new Request("https://example.com/fx-bad") },
        async () => {
          const fx = await cachedFetch("https://api.example/degraded", {
            fetchImpl: mockFetch,
            decidePolicy,
          });
          assert.equal(fx.headers.get("x-remix-cache-fetch-cache"), "BYPASS");
          return new Response("fallback");
        }
      );
      assert.equal(res.headers.get("cache-control"), "private, no-store");
      assert.equal(res.headers.get("cdn-cache-control"), null);
    }
  );
  assert.equal(calls, 1);

  // 2. Healthy HTTP response -> MISS, caches with dynamic TTL + bubbles 120s & fx:usd
  await runWithCacheContext(
    { sharedCache: cacheApi.cache, execCtx: wait.ctx, isolated: true },
    async () => {
      const res = await mw(
        { request: new Request("https://example.com/fx-ok") },
        async () => {
          const fx = await cachedFetch("https://api.example/usd", {
            fetchImpl: mockFetch,
            decidePolicy,
          });
          assert.equal(fx.headers.get("x-remix-cache-fetch-cache"), "MISS");
          const data = (await fx.json()) as { rate: number };
          return new Response(`rate=${data.rate}`);
        }
      );
      assert.equal(await res.text(), "rate=7.25");
      assert.equal(
        res.headers.get("cdn-cache-control"),
        "public, max-age=120, stale-while-revalidate=300"
      );
      assert.equal(
        res.headers.get("cache-tag"),
        "_rt:path:https%3A%2F%2Fexample.com:/fx-ok,fx:usd"
      );
    }
  );
  await wait.flush();
  assert.equal(calls, 2);

  // 3. The L1 hit passes only whole remaining seconds and the original tag.
  advance(1250);
  await runWithCacheContext(
    { sharedCache: cacheApi.cache, execCtx: wait.ctx, isolated: true },
    async () => {
      const res = await mw(
        { request: new Request("https://example.com/fx-ok") },
        async () => {
          const fx = await cachedFetch("https://api.example/usd", {
            fetchImpl: mockFetch,
            decidePolicy,
          });
          assert.equal(fx.headers.get("x-remix-cache-fetch-cache"), "HIT-L1");
          return new Response("cached-fx");
        }
      );
      assert.equal(
        res.headers.get("cdn-cache-control"),
        "public, max-age=118, stale-while-revalidate=300"
      );
      assert.equal(
        res.headers.get("cache-tag"),
        "_rt:path:https%3A%2F%2Fexample.com:/fx-ok,fx:usd"
      );
    }
  );
  assert.equal(calls, 2);
});

test("createFrameCacheKey + remixCache() + merged L2 streaming cache(): short-circuiting, tee commit, mid-stream errors, nested Frame bubbling, and uncached Frame bailout", async () => {
  resetTagManifest();
  const cacheApi = createMockCacheApi();
  const wait = createWaitUntilCollector();

  // 1. Key builder invariants
  const kDoc1 = createFrameCacheKey(
    new Request("https://shop.example/products/coat?b=2&utm_source=x&a=1"),
    { buildVersion: "v9", scope: "public" }
  );
  const kDoc2 = createFrameCacheKey(
    new Request("https://shop.example/products/coat?a=1&b=2", {
      headers: { "x-remix-frame": "true" },
    }),
    { buildVersion: "v9", scope: "public" }
  );
  assert.equal(kDoc1.url, kDoc2.url);
  assert.equal(
    kDoc1.url,
    "https://shop.example/__rc/v9/pub/_doc/~/products/coat?a=1&b=2"
  );

  const kTarget = createFrameCacheKey(
    new Request("https://shop.example/products/coat", {
      headers: {
        "x-remix-frame": "true",
        "x-remix-target": "product-panel",
        "x-remix-top-frame-src": "/collections/winter",
      },
    }),
    { buildVersion: "v9", scope: "public", varyByTopFrameSrc: true }
  );
  assert.equal(
    kTarget.url,
    "https://shop.example/__rc/v9/pub/target:product-panel/top:%2Fcollections%2Fwinter/~/products/coat"
  );

  assert.throws(
    () =>
      createFrameCacheKey(new Request("https://shop.example/account"), {
        buildVersion: "v9",
        scope: "private",
      }),
    /requires a non-empty userEpoch/
  );

  // 2. Mini router running remixCache() + cache() with real streaming responses + nested SSR frames
  const counts = {
    parent: 0,
    childCached: 0,
    childUncached: 0,
    broken: 0,
    oversized: 0,
  };
  const rootMw = remixCache({
    buildVersion: "v9",
    resolveUserEpoch: (req) => req.headers.get("x-user-epoch"),
  });
  const parentCache = cache({ ttl: 600, swr: 3600, tags: ["page"] });
  const childCache = cache({ ttl: 60, swr: 120, tags: ["child-static"] });
  const privateCache = cache({ ttl: 300, scope: "private" });

  const dispatch = async (request: Request): Promise<Response> => {
    const ctx: CacheAwareMiddlewareContext = {
      request,
      url: new URL(request.url),
      method: request.method,
    };
    return rootMw(ctx, async () => {
      const path = ctx.url!.pathname;

      if (path === "/child-cached") {
        return childCache(ctx, () => {
          counts.childCached += 1;
          const body = new ReadableStream<Uint8Array>({
            start(controller) {
              ctx.cache?.tag("child-dynamic-tag");
              controller.enqueue(
                new TextEncoder().encode(
                  `<section>child #${counts.childCached}</section>`
                )
              );
              controller.close();
            },
          });
          return new Response(body, {
            headers: { "content-type": "text/html" },
          });
        });
      }

      if (path === "/child-uncached") {
        counts.childUncached += 1;
        return new Response(`<aside>live #${counts.childUncached}</aside>`, {
          headers: { "content-type": "text/html" },
        });
      }

      if (path === "/parent-with-cached-child") {
        return parentCache(ctx, () => {
          counts.parent += 1;
          const renderNum = counts.parent;
          const body = new ReadableStream<Uint8Array>({
            async pull(controller) {
              // Simulate Remix 3 lazy renderToStream pulling an SSR <Frame> mid-stream!
              const childRes = await dispatch(
                new Request("https://shop.example/child-cached", {
                  headers: {
                    "x-remix-frame": "true",
                    "x-remix-target": "panel",
                  },
                })
              );
              const childHtml = await childRes.text();
              ctx.cache?.tag("parent-mid-stream");
              controller.enqueue(
                new TextEncoder().encode(
                  `<html>parent #${renderNum}:${childHtml}</html>`
                )
              );
              controller.close();
            },
          });
          return new Response(body, {
            headers: { "content-type": "text/html" },
          });
        });
      }

      if (path === "/parent-with-uncached-child") {
        return parentCache(ctx, () => {
          const body = new ReadableStream<Uint8Array>({
            async pull(controller) {
              const childRes = await dispatch(
                new Request("https://shop.example/child-uncached", {
                  headers: {
                    "x-remix-frame": "true",
                    "x-remix-target": "live",
                  },
                })
              );
              controller.enqueue(
                new TextEncoder().encode(
                  `<html>${await childRes.text()}</html>`
                )
              );
              controller.close();
            },
          });
          return new Response(body, {
            headers: { "content-type": "text/html" },
          });
        });
      }

      if (path === "/stream-error") {
        return parentCache(ctx, () => {
          counts.broken += 1;
          const body = new ReadableStream<Uint8Array>({
            pull(controller) {
              markCacheStreamError(); // simulates render({ onError })
              controller.enqueue(
                new TextEncoder().encode("<html>partial-err</html>")
              );
              controller.close();
            },
          });
          return new Response(body, {
            headers: { "content-type": "text/html" },
          });
        });
      }

      if (path === "/oversized") {
        const tinyCap = cache({ ttl: 300, maxBytes: 1024 });
        return tinyCap(ctx, () => {
          counts.oversized += 1;
          const body = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode("x".repeat(2048)));
              controller.close();
            },
          });
          return new Response(body, {
            headers: { "content-type": "text/html" },
          });
        });
      }

      if (path === "/private-account") {
        return privateCache(ctx, () => {
          const ep = request.headers.get("x-user-epoch") ?? "none";
          return new Response(`<p>account:${ep}</p>`, {
            headers: { "content-type": "text/html" },
          });
        });
      }

      return new Response("Not Found", { status: 404 });
    });
  };

  // A. External `/__rc/*` probe returns 404
  const probe = await runWithCacheRuntime(
    { ctx: wait.ctx, buildVersion: "v9", sharedCache: cacheApi.cache },
    () => dispatch(new Request("https://shop.example/__rc/v9/pub/_doc/secret"))
  );
  assert.equal(probe.status, 404);

  // B. Parent with cached SSR child: MISS -> drains stream -> commits BOTH to L2,
  //    AND child clamps parent's stored X-RC-TTL (600 -> 60) + merges tags!
  const p1 = await runWithCacheRuntime(
    { ctx: wait.ctx, buildVersion: "v9", sharedCache: cacheApi.cache },
    () => dispatch(new Request("https://shop.example/parent-with-cached-child"))
  );
  assert.equal(p1.headers.get("x-remix-cache"), "MISS");
  assert.match(p1.headers.get("vary") ?? "", /\*/);
  assert.equal(
    await p1.text(),
    "<html>parent #1:<section>child #1</section></html>"
  );
  await wait.flush();

  // Verify stored parent L2 entry has clamped TTL=60 and merged tags from BOTH child & parent mid-stream!
  const storedParentKey = createFrameCacheKey(
    new Request("https://shop.example/parent-with-cached-child"),
    { buildVersion: "v9", scope: "public" }
  );
  const storedParent = await cacheApi.cache.match(storedParentKey);
  assert.ok(storedParent, "parent should be committed to L2");
  assert.equal(storedParent.headers.get("x-rc-ttl"), "60");
  const parentStoredTags = (storedParent.headers.get("x-rc-tags") ?? "").split(
    ","
  );
  assert.ok(parentStoredTags.includes("page"));
  assert.ok(parentStoredTags.includes("parent-mid-stream"));
  assert.ok(parentStoredTags.includes("child-static"));
  assert.ok(parentStoredTags.includes("child-dynamic-tag"));

  // C. Soft-nav unnamed X-Remix-Frame: true hits parent's `_doc` L2 entry (0 renders, X-RC-* stripped!)
  const p2 = await runWithCacheRuntime(
    { ctx: wait.ctx, buildVersion: "v9", sharedCache: cacheApi.cache },
    () =>
      dispatch(
        new Request("https://shop.example/parent-with-cached-child", {
          headers: { "x-remix-frame": "true" },
        })
      )
  );
  assert.equal(p2.headers.get("x-remix-cache"), "L1-HIT");
  assert.equal(
    p2.headers.get("x-rc-tags"),
    null,
    "internal X-RC-* headers must be stripped"
  );
  assert.equal(p2.headers.get("x-rc-ttl"), null);
  assert.equal(
    await p2.text(),
    "<html>parent #1:<section>child #1</section></html>"
  );
  assert.equal(counts.parent, 1);
  assert.equal(counts.childCached, 1);

  // D. O(1) revalidateTag("parent-mid-stream") invalidates parent L2, while child STILL hits L2
  //    and STILL bubbles child TTL=60 + child tags into the freshly re-rendered parent!
  await revalidateTag("parent-mid-stream", { mode: "purge" });
  const p3 = await runWithCacheRuntime(
    { ctx: wait.ctx, buildVersion: "v9", sharedCache: cacheApi.cache },
    () => dispatch(new Request("https://shop.example/parent-with-cached-child"))
  );
  assert.equal(p3.headers.get("x-remix-cache"), "MISS");
  assert.equal(
    await p3.text(),
    "<html>parent #2:<section>child #1</section></html>"
  );
  await wait.flush();
  assert.equal(counts.parent, 2);
  assert.equal(
    counts.childCached,
    1,
    "child should still be a zero-render L2 HIT"
  );
  const refreshedParent = await cacheApi.cache.match(storedParentKey);
  assert.equal(refreshedParent?.headers.get("x-rc-ttl"), "60");
  assert.match(
    refreshedParent?.headers.get("x-rc-tags") ?? "",
    /child-dynamic-tag/
  );

  // E. Parent rendering an UNCACHED SSR child Frame -> auto-bailed out, NEVER committed to L2!
  const uncached1 = await runWithCacheRuntime(
    { ctx: wait.ctx, buildVersion: "v9", sharedCache: cacheApi.cache },
    () =>
      dispatch(new Request("https://shop.example/parent-with-uncached-child"))
  );
  assert.equal(await uncached1.text(), "<html><aside>live #1</aside></html>");
  assert.match(uncached1.headers.get("cache-control") ?? "", /private/);
  await wait.flush();
  const uncachedKey = createFrameCacheKey(
    new Request("https://shop.example/parent-with-uncached-child"),
    { buildVersion: "v9", scope: "public" }
  );
  assert.equal(
    await cacheApi.cache.match(uncachedKey),
    undefined,
    "uncached SSR Frame must bail out outer L2 commit"
  );

  // F. Mid-stream markCacheStreamError() prevents L2 commit
  const errRes = await runWithCacheRuntime(
    { ctx: wait.ctx, buildVersion: "v9", sharedCache: cacheApi.cache },
    () => dispatch(new Request("https://shop.example/stream-error"))
  );
  assert.equal(await errRes.text(), "<html>partial-err</html>");
  await wait.flush();
  const errKey = createFrameCacheKey(
    new Request("https://shop.example/stream-error"),
    { buildVersion: "v9", scope: "public" }
  );
  assert.equal(await cacheApi.cache.match(errKey), undefined);

  // G. Oversized stream (> maxBytes) delivers full body to client without committing to L2
  const bigRes = await runWithCacheRuntime(
    { ctx: wait.ctx, buildVersion: "v9", sharedCache: cacheApi.cache },
    () => dispatch(new Request("https://shop.example/oversized"))
  );
  assert.equal((await bigRes.text()).length, 2048);
  await wait.flush();
  const bigKey = createFrameCacheKey(
    new Request("https://shop.example/oversized"),
    { buildVersion: "v9", scope: "public" }
  );
  assert.equal(await cacheApi.cache.match(bigKey), undefined);

  // H. Private route without epoch -> BYPASS; with distinct epochs -> isolated L2 HITs
  const privNoEp = await runWithCacheRuntime(
    { ctx: wait.ctx, buildVersion: "v9", sharedCache: cacheApi.cache },
    () => dispatch(new Request("https://shop.example/private-account"))
  );
  assert.equal(privNoEp.headers.get("x-remix-cache"), "BYPASS");
  assert.equal(await privNoEp.text(), "<p>account:none</p>");

  const privAlice1 = await runWithCacheRuntime(
    { ctx: wait.ctx, buildVersion: "v9", sharedCache: cacheApi.cache },
    () =>
      dispatch(
        new Request("https://shop.example/private-account", {
          headers: { "x-user-epoch": "ep-alice" },
        })
      )
  );
  assert.equal(privAlice1.headers.get("x-remix-cache"), "MISS");
  assert.equal(await privAlice1.text(), "<p>account:ep-alice</p>");
  await wait.flush();

  const privAlice2 = await runWithCacheRuntime(
    { ctx: wait.ctx, buildVersion: "v9", sharedCache: cacheApi.cache },
    () =>
      dispatch(
        new Request("https://shop.example/private-account", {
          headers: { "x-user-epoch": "ep-alice" },
        })
      )
  );
  assert.equal(privAlice2.headers.get("x-remix-cache"), "L1-HIT");
  assert.equal(await privAlice2.text(), "<p>account:ep-alice</p>");

  const privBob = await runWithCacheRuntime(
    { ctx: wait.ctx, buildVersion: "v9", sharedCache: cacheApi.cache },
    () =>
      dispatch(
        new Request("https://shop.example/private-account", {
          headers: { "x-user-epoch": "ep-bob" },
        })
      )
  );
  assert.equal(privBob.headers.get("x-remix-cache"), "MISS");
  assert.equal(await privBob.text(), "<p>account:ep-bob</p>");
  await wait.flush();
});

test("opt-in remixCache({ patchGlobalFetch: true }) caches plain fetch({ revalidate, tags }) and bubbles to outer cache()", async () => {
  resetFetchCache();
  const prevFetch = globalThis.fetch;
  let upstreamCalls = 0;
  globalThis.fetch = (async () => {
    upstreamCalls += 1;
    return new Response(JSON.stringify({ usd: 1, eur: 0.92 }), {
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;

  try {
    const cacheApi = createMockCacheApi();
    const wait = createWaitUntilCollector();
    const rootMw = remixCache({ patchGlobalFetch: true });
    const pageCache = cache({ ttl: 600, swr: 1200, l2: false });

    const runOnce = () =>
      runWithCacheRuntime(
        { ctx: wait.ctx, sharedCache: cacheApi.cache },
        () => {
          const ctx: CacheAwareMiddlewareContext = {
            request: new Request("https://shop.example/pricing"),
          };
          return rootMw(ctx, () =>
            pageCache(ctx, async () => {
              const res = await fetch("https://rates.example/v1/latest", {
                revalidate: 120,
                tags: ["fx-rates"],
              } as RequestInit);
              const data = (await res.json()) as { eur: number };
              return new Response(`eur=${data.eur}`);
            })
          );
        }
      );

    const r1 = await runOnce();
    assert.equal(await r1.text(), "eur=0.92");
    assert.equal(r1.headers.get("cdn-cache-control"), "public, max-age=120");
    assert.equal(
      r1.headers.get("cache-tag"),
      "_rt:path:https%3A%2F%2Fshop.example:/pricing,fx-rates"
    );
    await wait.flush();

    const r2 = await runOnce();
    assert.equal(await r2.text(), "eur=0.92");
    assert.equal(
      upstreamCalls,
      1,
      "second call hits L1/L2 without hitting upstream"
    );
  } finally {
    uninstallScopedFetchGate();
    globalThis.fetch = prevFetch;
  }
});

test("Static <Frame> Pattern A (Remix 3.4 PPR loading=lazy) and Pattern B (prerender staticFrames + remix-cloudflare-cache/client)", async () => {
  // Pattern A: Real Remix 3.4 `<Frame loading="lazy">` bakes ONLY fallback into static HTML with 0 resolveFrame calls!
  let resolveFrameCalls = 0;
  const pprStream = renderToStream(
    createElement(
      "main",
      undefined,
      createElement("h1", undefined, "Journal Coat"),
      createElement(Frame, {
        name: "live-stock",
        loading: "lazy",
        src: "/frames/stock/journal-coat",
        fallback: createElement(
          "div",
          { class: "skeleton" },
          "Checking live stock..."
        ),
      })
    ),
    {
      resolveFrame: async () => {
        resolveFrameCalls += 1;
        return "<div>LIVE</div>";
      },
    }
  );
  const pprHtml = await readStreamText(pprStream);
  assert.equal(
    resolveFrameCalls,
    0,
    "loading=lazy must not execute resolveFrame during static prerender"
  );
  assert.match(pprHtml, /Journal Coat/);
  assert.match(pprHtml, /Checking live stock\.\.\./);
  assert.match(pprHtml, /\/frames\/stock\/journal-coat/);

  // Pattern B: Build-time `/_frames/<target>/<path>/index.html` + browser-safe `remix-cloudflare-cache/client`
  assert.equal(
    buildStaticFrameAssetPath("docs-pane", "/docs/caching"),
    "/_frames/docs-pane/docs/caching/index.html"
  );
  assert.equal(
    buildStaticFrameAssetPath("docs-pane", "/"),
    "/_frames/docs-pane/index.html"
  );
  assert.equal(
    buildStaticFrameUrl("/docs/caching?tab=2", "docs-pane", {
      origin: "https://docs.example",
    }),
    "/_frames/docs-pane/docs/caching/?tab=2"
  );

  const tmp = await mkdtemp(join(tmpdir(), "remix-cache-static-frames-"));
  try {
    const publicDir = join(tmp, "public");
    const summary = await prerenderStaticRoutes({
      outDir: join(publicDir, "__prerender"),
      variants: [
        {
          variantPath: "en",
          routes: ["/docs/caching"],
          createRequest: (route) => new Request(`https://docs.example${route}`),
        },
      ],
      staticFrames: [
        {
          target: "docs-pane",
          routes: ["/docs/caching", "/"],
          origin: "https://docs.example",
        },
      ],
      budget: { assetsRootDir: publicDir },
      render: async (req) => {
        const target = req.headers.get("x-remix-target");
        const path = new URL(req.url).pathname;
        return new Response(
          target
            ? `<article data-frame="${target}">${path}</article>`
            : `<!DOCTYPE html><html><body>${path}</body></html>`,
          { headers: { "content-type": "text/html" } }
        );
      },
    });
    assert.equal(summary.built, 3);
    const frameHtml = await readFile(
      join(publicDir, "_frames", "docs-pane", "docs", "caching", "index.html"),
      "utf8"
    );
    assert.equal(
      frameHtml,
      '<article data-frame="docs-pane">/docs/caching</article>'
    );

    // Browser resolver & prefetch rewrite GET for staticFrames while preserving POST & dynamic frames
    const fetched: Array<{
      url: string;
      method: string;
      target: string | null;
    }> = [];
    const mockBrowserFetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit
    ) => {
      const headers = new Headers(init?.headers);
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      fetched.push({
        url,
        method: init?.method ?? "GET",
        target: headers.get("x-remix-target"),
      });
      return new Response("<article>ok</article>", {
        headers: { "content-type": "text/html" },
      });
    }) as typeof fetch;

    const resolveFrame = createStaticFrameResolver({
      staticFrames: ["docs-pane"],
      origin: "https://docs.example",
      fetchImpl: mockBrowserFetch,
    });
    const prefetch = createStaticFramePrefetch({
      staticFrames: ["docs-pane"],
      origin: "https://docs.example",
      fetchImpl: mockBrowserFetch,
    });

    await resolveFrame("/docs/caching", { target: "docs-pane" });
    await resolveFrame("/docs/caching", {
      target: "docs-pane",
      method: "POST",
    });
    await resolveFrame("/frames/cart", { target: "cart-drawer" });
    await prefetch({ href: "/docs/caching", target: "docs-pane" });

    assert.deepEqual(fetched, [
      {
        url: "/_frames/docs-pane/docs/caching/",
        method: "GET",
        target: "docs-pane",
      },
      {
        url: "https://docs.example/docs/caching",
        method: "POST",
        target: "docs-pane",
      },
      {
        url: "https://docs.example/frames/cart",
        method: "GET",
        target: "cart-drawer",
      },
      {
        url: "/_frames/docs-pane/docs/caching/",
        method: "GET",
        target: "docs-pane",
      },
    ]);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});
