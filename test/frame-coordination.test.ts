import assert from "node:assert/strict";

import { createElement, Frame } from "remix/component";
import { renderToStream } from "remix/component/server";
import { test } from "vite-plus/test";

import {
  cache,
  createFrameCacheKey,
  createFrameSeed,
  prefetchFrames,
  remixCache,
  resolveFrameData,
  runWithCacheRuntime,
  seedFrameData,
} from "../src/cloudflare.ts";
import type {
  CacheAwareMiddlewareContext,
  FrameCoordinationRouterLike,
} from "../src/cloudflare.ts";
import { resetTagManifest } from "../src/index.ts";
import {
  createMockCacheApi,
  createWaitUntilCollector,
} from "../src/testing.ts";

async function streamToString(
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

const ProductSeed = createFrameSeed<{
  slug: string;
  title: string;
  price: number;
}>("product-by-slug", {
  ttl: 600,
  tags: ["products"],
});

const PrivateNoteSeed = createFrameSeed<{ note: string }>("private-note", {
  scope: "private",
});

test("prefetchFrames + seedFrameData eliminate blocking <Frame> SSR waterfalls & duplicate D1 reads while preserving TTL/tags/scope and staging isolation", async () => {
  resetTagManifest();
  const cacheApi = createMockCacheApi();
  const wait = createWaitUntilCollector();

  let d1ProductReads = 0;
  const d1LoadProduct = async (slug: string) => {
    d1ProductReads += 1;
    await new Promise((r) => setTimeout(r, 15));
    return { slug, title: `Coat (${slug})`, price: 180 };
  };

  const frameExecutions = { pricing: 0, specs: 0, related: 0, unused: 0 };
  const rootMw = remixCache({ buildVersion: "v1" });
  const parentCache = cache({ ttl: 600, swr: 3600 });
  const pricingCache = cache({ ttl: 120, swr: 600 });
  const specsCache = cache({ ttl: 600, swr: 3600 });
  const relatedCache = cache({ ttl: 1800, tags: ["related-products"] });

  const router: FrameCoordinationRouterLike = {
    async fetch(request: Request): Promise<Response> {
      const ctx: CacheAwareMiddlewareContext = {
        request,
        url: new URL(request.url),
        method: request.method,
        router,
      };
      return rootMw(ctx, async () => {
        const path = ctx.url!.pathname;

        if (path === "/products/journal") {
          return parentCache(ctx, async () => {
            const productPromise = d1LoadProduct("journal");
            seedFrameData(ProductSeed, "journal", productPromise, {
              tags: ["product:journal"],
            });

            // Fan out all 3 blocking sibling frames + 1 speculative UNUSED uncached frame concurrently!
            void prefetchFrames([
              { name: "pricing", src: "/products/journal/pricing" },
              { name: "specs", src: "/products/journal/specs" },
              { name: "related", src: "/products/journal/related" },
              { name: "unused-live", src: "/products/journal/unused-live" },
            ]);

            const product = await productPromise;
            const stream = renderToStream(
              createElement(
                "main",
                undefined,
                createElement("h1", undefined, product.title),
                createElement(Frame, {
                  name: "pricing",
                  src: "/products/journal/pricing",
                }),
                createElement(Frame, {
                  name: "specs",
                  src: "/products/journal/specs",
                }),
                createElement(Frame, {
                  name: "related",
                  src: "/products/journal/related",
                })
              ),
              {
                frameSrc: request.url,
                topFrameSrc: request.url,
                resolveFrame: async (src, target, frameCtx) => {
                  const subReq = new Request(new URL(src, request.url).href, {
                    method: "GET",
                    headers: {
                      accept: "text/html",
                      "x-remix-frame": "true",
                      ...(target ? { "x-remix-target": target } : {}),
                      ...(frameCtx?.topFrameSrc
                        ? { "x-remix-top-frame-src": frameCtx.topFrameSrc }
                        : {}),
                    },
                  });
                  const res = await router.fetch(subReq);
                  return res.body ?? (await res.text());
                },
              }
            );
            return new Response(stream, {
              headers: { "content-type": "text/html" },
            });
          });
        }

        if (path === "/products/journal/pricing") {
          return pricingCache(ctx, async () => {
            frameExecutions.pricing += 1;
            const product = await resolveFrameData(
              ProductSeed,
              "journal",
              d1LoadProduct
            );
            await new Promise((r) => setTimeout(r, 15));
            return new Response(`<div>price:$${product.price}</div>`, {
              headers: { "content-type": "text/html" },
            });
          });
        }

        if (path === "/products/journal/specs") {
          return specsCache(ctx, async () => {
            frameExecutions.specs += 1;
            const product = await resolveFrameData(
              ProductSeed,
              "journal",
              d1LoadProduct
            );
            return new Response(`<div>specs:${product.title}</div>`, {
              headers: { "content-type": "text/html" },
            });
          });
        }

        if (path === "/products/journal/related") {
          return relatedCache(ctx, async () => {
            frameExecutions.related += 1;
            await new Promise((r) => setTimeout(r, 15));
            return new Response(`<div>related:cashmere</div>`, {
              headers: { "content-type": "text/html" },
            });
          });
        }

        if (path === "/products/journal/unused-live") {
          // Intentionally uncached! Because parent does NOT render this frame,
          // staging scope isolation guarantees it NEVER taints parent L1/L2!
          frameExecutions.unused += 1;
          return new Response("<div>unused</div>", {
            headers: {
              "content-type": "text/html",
              "cache-control": "private, no-store",
            },
          });
        }

        if (path === "/public-frame-with-private-seed") {
          return parentCache(ctx, async () => {
            seedFrameData(PrivateNoteSeed, "u1", { note: "secret" });
            await prefetchFrames([{ name: "note", src: "/frame/public-note" }]);
            const sub = await router.fetch(
              new Request("https://shop.example/frame/public-note", {
                headers: {
                  "x-remix-frame": "true",
                  "x-remix-target": "note",
                  "x-remix-top-frame-src": request.url,
                },
              })
            );
            return new Response(`<html>${await sub.text()}</html>`, {
              headers: { "content-type": "text/html" },
            });
          });
        }

        if (path === "/frame/public-note") {
          return specsCache(ctx, async () => {
            const data = await resolveFrameData(PrivateNoteSeed, "u1", () => ({
              note: "fallback",
            }));
            return new Response(`<p>${data.note}</p>`, {
              headers: { "content-type": "text/html" },
            });
          });
        }

        return new Response("Not Found", { status: 404 });
      });
    },
  };

  // 1. Cold parent render: 3 blocking sibling frames run concurrently & share 1 D1 product query!
  const res1 = await runWithCacheRuntime(
    { ctx: wait.ctx, buildVersion: "v1", sharedCache: cacheApi.cache },
    () => router.fetch(new Request("https://shop.example/products/journal"))
  );
  const html1 = await streamToString(res1.body!);
  await wait.flush();

  assert.match(html1, /Coat \(journal\)/);
  assert.match(html1, /price:\$180/);
  assert.match(html1, /specs:Coat \(journal\)/);
  assert.match(html1, /related:cashmere/);
  assert.equal(
    d1ProductReads,
    1,
    "parent + pricing + specs must share ONE D1 product query"
  );
  assert.equal(
    frameExecutions.pricing,
    1,
    "prefetched frame must replay without re-executing"
  );
  assert.equal(frameExecutions.specs, 1);
  assert.equal(frameExecutions.related, 1);

  // Verify parent L2 entry was NOT tainted by unused-live, AND WAS clamped to pricing's 120s TTL + merged tags!
  const parentKey = createFrameCacheKey(
    new Request("https://shop.example/products/journal"),
    { buildVersion: "v1", scope: "public" }
  );
  const parentL2 = await cacheApi.cache.match(parentKey);
  assert.ok(
    parentL2,
    "unused speculative uncached prefetch must NOT bail out parent"
  );
  assert.equal(parentL2.headers.get("x-rc-ttl"), "120");
  const parentTags = (parentL2.headers.get("x-rc-tags") ?? "").split(",");
  assert.ok(parentTags.includes("products"));
  assert.ok(parentTags.includes("product:journal"));
  assert.ok(parentTags.includes("related-products"));

  // Verify child specs L2 entry inherited seed tags (`products`, `product:journal`)!
  const specsKey = createFrameCacheKey(
    new Request("https://shop.example/products/journal/specs", {
      headers: { "x-remix-frame": "true", "x-remix-target": "specs" },
    }),
    { buildVersion: "v1", scope: "public" }
  );
  const specsL2 = await cacheApi.cache.match(specsKey);
  assert.ok(specsL2);
  const specsTags = (specsL2.headers.get("x-rc-tags") ?? "").split(",");
  assert.ok(specsTags.includes("product:journal"));

  // 2. Standalone browser reload of `/products/journal/specs` (with cleared caches) executes D1 fallback!
  const freshCache = createMockCacheApi();
  const freshRouterRes = await runWithCacheRuntime(
    { ctx: wait.ctx, buildVersion: "v1-fresh", sharedCache: freshCache.cache },
    () =>
      router.fetch(
        new Request("https://shop.example/products/journal/specs", {
          headers: { "x-remix-frame": "true", "x-remix-target": "specs" },
        })
      )
  );
  assert.equal(await freshRouterRes.text(), "<div>specs:Coat (journal)</div>");
  assert.equal(
    d1ProductReads,
    2,
    "standalone browser Frame reload falls back to D1 cleanly"
  );

  // 3. Private parent seed consumed by a public <Frame> MUST bail out both child AND parent!
  const privRes = await runWithCacheRuntime(
    { ctx: wait.ctx, buildVersion: "v1", sharedCache: cacheApi.cache },
    () =>
      router.fetch(
        new Request("https://shop.example/public-frame-with-private-seed")
      )
  );
  assert.equal(await privRes.text(), "<html><p>secret</p></html>");
  await wait.flush();
  const privParentKey = createFrameCacheKey(
    new Request("https://shop.example/public-frame-with-private-seed"),
    { buildVersion: "v1", scope: "public" }
  );
  assert.equal(
    await cacheApi.cache.match(privParentKey),
    undefined,
    "public frame consuming private seed must fail closed and bail out parent"
  );
});
