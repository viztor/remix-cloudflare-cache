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

import { createI18nRouter } from "../src/i18n.ts";
import {
  cache,
  CacheContextKey,
  createFrameCacheKey,
  createR2CacheStorage,
  createStreamingNonceReplacer,
  deriveSecretCspSentinel,
  extractSyntheticCachePathname,
  findNonceOffsets,
  NONCE_OFFSETS_HEADER,
  patchCachedHtmlResponseNonce,
  patchNonceByOffsets,
  prefetchFrames,
  remixCache,
  resetTagManifest,
} from "../src/index.ts";
import {
  createMockCacheApi,
  createMockR2Bucket,
  createWaitUntilCollector,
} from "../src/testing.ts";

function extractHeaderNonce(res: Response): string {
  const cspHeader = res.headers.get("content-security-policy") ?? "";
  const match = /'nonce-([^']+)'/.exec(cspHeader);
  assert.ok(match?.[1], `Expected CSP nonce in header, got: ${cspHeader}`);
  return match[1];
}

function extractBodyNonces(html: string): string[] {
  return [...html.matchAll(/nonce="([^"]+)"/g)].map((m) => m[1]!);
}

function extractTagNonces(html: string): string[] {
  return [...html.matchAll(/<(?:script|style)\b[^>]*\bnonce="([^"]+)"/g)].map(
    (m) => m[1]!
  );
}

test("CSP nonce byte-offset & chunk-boundary streaming replacer preserve exact bytes across every split position and variable length", async () => {
  const sentinel = deriveSecretCspSentinel(
    "super-secret-csp-key-32bytes!",
    "v42"
  );
  assert.equal(sentinel.text.length, 24);
  assert.equal(sentinel.bytes.byteLength, 24);

  const sampleHtml =
    `<!doctype html><style nonce="${sentinel.text}">body{color:red}</style>` +
    `<p>attacker nonce="__CSP_NONCE__"</p>` +
    `<script nonce="${sentinel.text}">window.__OK__=1</script>`;
  const rawBytes = new TextEncoder().encode(sampleHtml);
  const offsets = findNonceOffsets(rawBytes, sentinel.bytes);
  assert.equal(offsets.length, 2);

  // 1. Equal-length fast path (24 === 24, matching Remix 3.4 btoa(16 bytes))
  const eqPatched = patchNonceByOffsets(
    rawBytes,
    offsets,
    sentinel.bytes.byteLength,
    "ABCDEFGHIJKLMNOPQRSTUV=="
  );
  const eqText = new TextDecoder().decode(eqPatched);
  assert.equal(eqText.includes(sentinel.text), false);
  assert.equal(eqText.includes('nonce="__CSP_NONCE__"'), true);
  assert.deepEqual(extractBodyNonces(eqText), [
    "ABCDEFGHIJKLMNOPQRSTUV==",
    "__CSP_NONCE__",
    "ABCDEFGHIJKLMNOPQRSTUV==",
  ]);

  // 2. Variable-length path (shorter & longer custom nonces)
  for (const customNonce of [
    "short9",
    "very-long-custom-nonce-value-0123456789",
  ]) {
    const varPatched = patchNonceByOffsets(
      rawBytes,
      offsets,
      sentinel.bytes.byteLength,
      customNonce
    );
    const varText = new TextDecoder().decode(varPatched);
    assert.equal(varText.includes(sentinel.text), false);
    assert.deepEqual(extractBodyNonces(varText), [
      customNonce,
      "__CSP_NONCE__",
      customNonce,
    ]);
  }

  // 3. Streaming replacer across EVERY possible byte split inside the sentinel!
  const firstMatchPos = offsets[0]!;
  for (let cutOffset = 1; cutOffset < sentinel.bytes.byteLength; cutOffset++) {
    const splitAt = firstMatchPos + cutOffset;
    const partA = rawBytes.subarray(0, splitAt);
    const partB = rawBytes.subarray(splitAt);
    const src = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(partA);
        controller.enqueue(partB);
        controller.close();
      },
    });
    const outStream = src.pipeThrough(
      createStreamingNonceReplacer(sentinel.bytes, "FRESH_STREAM_NONCE_12345")
    );
    const outText = await new Response(outStream).text();
    assert.equal(outText.includes(sentinel.text), false);
    assert.deepEqual(extractBodyNonces(outText), [
      "FRESH_STREAM_NONCE_12345",
      "__CSP_NONCE__",
      "FRESH_STREAM_NONCE_12345",
    ]);
  }
});

test("Real Remix 3.4 csp() + remixCache({ csp }) + render() + <Frame> + prefetchFrames() E2E across MISS, L1-HIT, L2-HIT, STORAGE-HIT, COALESCED, BYPASS/404, and cached <Frame> inside uncached page", async () => {
  resetTagManifest();
  const secret = "csp-e2e-hmac-secret-at-least-32-chars";
  const mockR2 = createMockR2Bucket();
  const storage = createR2CacheStorage(mockR2.bucket, { prefix: "rc-csp" });
  const cacheApi = createMockCacheApi();
  const wait = createWaitUntilCollector();
  const sentinel = deriveSecretCspSentinel(secret, "deploy-v1");

  let pageRenders = 0;
  let sidebarRenders = 0;
  let coalescedRenders = 0;
  let uncachedOuterRenders = 0;
  let cachedChildRenders = 0;
  let bailoutRenders = 0;

  const buildRouter = (opts: {
    sharedCache: ReturnType<typeof createMockCacheApi>;
    waitUntil: ReturnType<typeof createWaitUntilCollector>;
    l1?: false | { maxItemBytes?: number };
  }) => {
    const router = createRouter({
      middleware: [
        csp({
          policy: ({ nonce }) => ({
            defaultSrc: ["'self'"],
            scriptSrc: ["'self'", `'nonce-${nonce}'`],
            styleSrc: ["'self'", `'nonce-${nonce}'`],
          }),
        }),
        remixCache({
          ctx: opts.waitUntil.ctx,
          buildVersion: "deploy-v1",
          sharedCache: opts.sharedCache.cache,
          storage,
          l1: opts.l1,
          csp: {
            secret,
            middleware: { CspNonce, getCspNonce, inheritCspNonce },
          },
        }),
        render(),
      ],
    });

    // 1. Cached outer page with prefetchFrames() + blocking SSR <Frame> + inline script/style + attacker fake sentinel
    router.get("/catalog", {
      middleware: [
        cache({
          ttl: 300,
          swr: 600,
          tags: ["catalog"],
          storage: { ttl: 3600, swr: 7200, version: "v1" },
        }),
      ],
      async handler(context) {
        pageRenders += 1;
        void prefetchFrames([{ name: "sidebar", src: "/frames/sidebar" }]);
        const nonce = getCspNonce(context);
        return context.render(
          createElement(
            "html",
            undefined,
            createElement(
              "head",
              undefined,
              createElement("style", { nonce }, "body{background:#fff}")
            ),
            createElement(
              "body",
              undefined,
              createElement("h1", undefined, `Catalog render #${pageRenders}`),
              createElement("script", {
                nonce,
                innerHTML: unsafeHTML("window.__PAGE__=true;"),
              }),
              createElement(
                "div",
                { "data-attacker": 'nonce="__CSP_NONCE__"' },
                'attacker literal nonce="__CSP_NONCE__"'
              ),
              createElement(Frame, {
                name: "sidebar",
                src: "/frames/sidebar",
              })
            )
          ),
          { headers: { etag: '"catalog-etag-v1"' } }
        );
      },
    });

    // 2. Cached SSR <Frame> consumed by cached outer page
    router.get("/frames/sidebar", {
      middleware: [cache({ ttl: 300, swr: 600 })],
      handler(context) {
        sidebarRenders += 1;
        const nonce = getCspNonce(context);
        return context.render(
          createElement(
            "aside",
            undefined,
            createElement("span", undefined, `Sidebar #${sidebarRenders}`),
            createElement("script", {
              nonce,
              innerHTML: unsafeHTML("window.__SIDEBAR__=true;"),
            })
          )
        );
      },
    });

    // 2b. Slow route for testing 5-way singleflight COALESCED with distinct per-caller nonces
    router.get("/catalog-coalesced", {
      middleware: [cache({ ttl: 300, swr: 600 })],
      async handler(context) {
        coalescedRenders += 1;
        await new Promise((r) => setTimeout(r, 20));
        const nonce = getCspNonce(context);
        return context.render(
          createElement(
            "html",
            undefined,
            createElement(
              "head",
              undefined,
              createElement("style", { nonce }, ".c{display:block}")
            ),
            createElement(
              "body",
              undefined,
              createElement("p", undefined, `Coalesced #${coalescedRenders}`),
              createElement("script", {
                nonce,
                innerHTML: unsafeHTML("window.__COALESCED__=true;"),
              })
            )
          )
        );
      },
    });

    // 3. Bug #1 regression: UNCACHED outer page embedding a CACHED SSR <Frame>
    //    (verifies inheritCspNonce WeakMap is swapped to sentinel inside child cache()!)
    router.get("/live-dashboard", {
      handler(context) {
        uncachedOuterRenders += 1;
        const nonce = getCspNonce(context);
        return context.render(
          createElement(
            "html",
            undefined,
            createElement(
              "body",
              undefined,
              createElement("h1", undefined, `Live #${uncachedOuterRenders}`),
              createElement("script", {
                nonce,
                innerHTML: unsafeHTML("window.__LIVE__=1;"),
              }),
              createElement(Frame, {
                name: "widget",
                src: "/frames/cached-widget",
              })
            )
          )
        );
      },
    });

    router.get("/frames/cached-widget", {
      middleware: [cache({ ttl: 300, swr: 600 })],
      handler(context) {
        cachedChildRenders += 1;
        const nonce = getCspNonce(context);
        return context.render(
          createElement(
            "section",
            undefined,
            createElement("p", undefined, `Widget #${cachedChildRenders}`),
            createElement("script", {
              nonce,
              innerHTML: unsafeHTML("window.__WIDGET__=1;"),
            })
          )
        );
      },
    });

    // 4. Bailout / 404 on a cached route MUST NOT leak raw sentinel bytes!
    router.get("/maybe-missing", {
      middleware: [cache({ ttl: 300 })],
      handler(context) {
        bailoutRenders += 1;
        const nonce = getCspNonce(context);
        return context.render(
          createElement(
            "html",
            undefined,
            createElement(
              "body",
              undefined,
              createElement("h1", undefined, `Missing #${bailoutRenders}`),
              createElement("script", {
                nonce,
                innerHTML: unsafeHTML("window.__404__=1;"),
              })
            )
          ),
          { status: 404 }
        );
      },
    });

    // 5. Dynamic `context.cache.noStore()` bailout on a 200 cached route (zero-cast typed `context.cache`!)
    router.get("/dynamic-nostore", {
      middleware: [cache({ ttl: 300 })],
      handler(context) {
        bailoutRenders += 1;
        assert.equal(context.get(CacheContextKey), context.cache);
        context.cache.noStore();
        const nonce = getCspNonce(context);
        return context.render(
          createElement(
            "html",
            undefined,
            createElement(
              "body",
              undefined,
              createElement("h1", undefined, `NoStore #${bailoutRenders}`),
              createElement("script", {
                nonce,
                innerHTML: unsafeHTML("window.__NOSTORE__=1;"),
              })
            )
          )
        );
      },
    });

    // 6. Cold cached parent embedding an ALREADY-WARM cached child `<Frame>` (/frames/sidebar)
    router.get("/catalog-warm-frame", {
      middleware: [cache({ ttl: 300 })],
      handler(context) {
        const nonce = getCspNonce(context);
        return context.render(
          createElement(
            "html",
            undefined,
            createElement(
              "body",
              undefined,
              createElement("script", {
                nonce,
                innerHTML: unsafeHTML("window.__WARM_PARENT__=1;"),
              }),
              createElement(Frame, {
                name: "sidebar",
                src: "/frames/sidebar",
              })
            )
          )
        );
      },
    });

    // 7. Oversized HTML (> l1.maxItemBytes) served straight from L2 via streaming nonce replacer
    router.get("/big-csp-page", {
      middleware: [cache({ ttl: 300 })],
      handler(context) {
        const nonce = getCspNonce(context);
        return context.render(
          createElement(
            "html",
            undefined,
            createElement(
              "body",
              undefined,
              createElement("p", undefined, "X".repeat(1200)),
              createElement("script", {
                nonce,
                innerHTML: unsafeHTML("window.__BIG__=1;"),
              })
            )
          )
        );
      },
    });

    return router;
  };

  const router1 = buildRouter({ sharedCache: cacheApi, waitUntil: wait });

  // A. Cold MISS: live stream replaces sentinel -> realNonce_1, caches sentinel + offsets
  const r1 = await router1.fetch(
    new Request("https://www.example.com/catalog")
  );
  assert.equal(r1.status, 200);
  assert.equal(r1.headers.get("x-remix-cache"), "MISS");
  assert.equal(r1.headers.get("cache-control"), "private, no-store");
  const n1 = extractHeaderNonce(r1);
  const html1 = await r1.text();
  await wait.flush();
  assert.equal(pageRenders, 1);
  assert.equal(sidebarRenders, 1);
  assert.equal(html1.includes(sentinel.text), false);
  assert.equal(html1.includes('attacker literal nonce="__CSP_NONCE__"'), true);
  const nonces1 = extractTagNonces(html1);
  assert.ok(
    nonces1.length >= 3,
    `Expected >=3 nonces (style + page script + sidebar script), got ${nonces1.length}`
  );
  assert.ok(
    nonces1.every((v) => v === n1),
    "All <script>/<style> nonces must match Request 1 CSP header"
  );

  // B. L1-HIT: distinct fresh nonce_2, 0 renders, 304 disabled even when If-None-Match matches, Content-Length exact!
  const r2 = await router1.fetch(
    new Request("https://www.example.com/catalog", {
      headers: { "if-none-match": '"catalog-etag-v1"' },
    })
  );
  assert.equal(r2.status, 200);
  assert.equal(r2.headers.get("x-remix-cache"), "L1-HIT");
  assert.equal(r2.headers.get("cache-control"), "private, no-store");
  const n2 = extractHeaderNonce(r2);
  assert.notEqual(n2, n1);
  const html2 = await r2.text();
  assert.equal(
    Number(r2.headers.get("content-length")),
    new TextEncoder().encode(html2).byteLength
  );
  assert.equal(html2.includes(sentinel.text), false);
  assert.equal(html2.includes(n1), false);
  assert.equal(html2.includes('attacker literal nonce="__CSP_NONCE__"'), true);
  assert.ok(extractTagNonces(html2).every((v) => v === n2));
  assert.equal(pageRenders, 1);

  // C. L2-HIT (fresh isolate, warm L2 caches.default): distinct fresh nonce_3, 0 renders!
  const wait2 = createWaitUntilCollector();
  const router2 = buildRouter({ sharedCache: cacheApi, waitUntil: wait2 });
  const r3 = await router2.fetch(
    new Request("https://www.example.com/catalog")
  );
  assert.equal(r3.status, 200);
  assert.equal(r3.headers.get("x-remix-cache"), "L2-HIT");
  const n3 = extractHeaderNonce(r3);
  assert.notEqual(n3, n1);
  assert.notEqual(n3, n2);
  const html3 = await r3.text();
  assert.equal(html3.includes(sentinel.text), false);
  assert.equal(html3.includes('attacker literal nonce="__CSP_NONCE__"'), true);
  assert.ok(extractTagNonces(html3).every((v) => v === n3));
  assert.equal(pageRenders, 1);

  // D. STORAGE-HIT (cold PoP: empty L1 + empty L2, warm R2 CacheStorageAdapter): distinct fresh nonce_4, 0 renders!
  const wait3 = createWaitUntilCollector();
  const router3 = buildRouter({
    sharedCache: createMockCacheApi(),
    waitUntil: wait3,
  });
  const r4 = await router3.fetch(
    new Request("https://www.example.com/catalog")
  );
  assert.equal(r4.status, 200);
  assert.equal(r4.headers.get("x-remix-cache"), "STORAGE-HIT");
  const n4 = extractHeaderNonce(r4);
  assert.notEqual(n4, n3);
  const html4 = await r4.text();
  await wait3.flush();
  assert.equal(html4.includes(sentinel.text), false);
  assert.equal(html4.includes('attacker literal nonce="__CSP_NONCE__"'), true);
  assert.ok(extractTagNonces(html4).every((v) => v === n4));
  assert.equal(pageRenders, 1);

  // D2. Singleflight COALESCED: 5 concurrent cold GETs render ONCE and each receives its own distinct nonce!
  const burstRes = await Promise.all(
    Array.from({ length: 5 }, () =>
      router1.fetch(new Request("https://www.example.com/catalog-coalesced"))
    )
  );
  const burstStatuses = burstRes.map((r) => r.headers.get("x-remix-cache"));
  const burstNonces = burstRes.map((r) => extractHeaderNonce(r));
  const burstHtmls = await Promise.all(burstRes.map((r) => r.text()));
  await wait.flush();
  assert.equal(coalescedRenders, 1);
  assert.equal(burstStatuses.filter((s) => s === "MISS").length, 1);
  assert.equal(burstStatuses.filter((s) => s === "COALESCED").length, 4);
  assert.equal(
    new Set(burstNonces).size,
    5,
    "Every coalesced caller must receive a unique nonce"
  );
  for (let i = 0; i < 5; i++) {
    assert.equal(burstHtmls[i]!.includes(sentinel.text), false);
    const tagNonces = extractTagNonces(burstHtmls[i]!);
    assert.equal(tagNonces.length, 2);
    assert.ok(tagNonces.every((v) => v === burstNonces[i]));
  }

  // E. Uncached outer page + cached SSR <Frame> (Bug #1 regression):
  //    Outer page renders twice with nA != nB, cached child <Frame> renders ONCE and gets patched with both nA and nB!
  const live1 = await router1.fetch(
    new Request("https://www.example.com/live-dashboard")
  );
  const liveNonce1 = extractHeaderNonce(live1);
  const liveHtml1 = await live1.text();
  await wait.flush();
  assert.equal(uncachedOuterRenders, 1);
  assert.equal(cachedChildRenders, 1);
  assert.equal(liveHtml1.includes(sentinel.text), false);
  const liveNonces1 = extractTagNonces(liveHtml1);
  assert.ok(
    liveNonces1.length >= 2,
    `Expected >=2 nonces (outer script + cached frame script + rmx-data), got ${liveNonces1.length}`
  );
  assert.ok(liveNonces1.every((v) => v === liveNonce1));

  const live2 = await router1.fetch(
    new Request("https://www.example.com/live-dashboard")
  );
  const liveNonce2 = extractHeaderNonce(live2);
  assert.notEqual(liveNonce2, liveNonce1);
  const liveHtml2 = await live2.text();
  assert.equal(uncachedOuterRenders, 2);
  assert.equal(cachedChildRenders, 1);
  assert.equal(liveHtml2.includes(sentinel.text), false);
  assert.equal(liveHtml2.includes(liveNonce1), false);
  const liveNonces2 = extractTagNonces(liveHtml2);
  assert.equal(liveNonces2.length, liveNonces1.length);
  assert.ok(liveNonces2.every((v) => v === liveNonce2));

  // F. 404 BYPASS and 200 `context.cache.noStore()` bailout never leak raw sentinel bytes!
  const miss404 = await router1.fetch(
    new Request("https://www.example.com/maybe-missing")
  );
  assert.equal(miss404.status, 404);
  assert.equal(miss404.headers.get("x-remix-cache"), "BYPASS");
  const n404 = extractHeaderNonce(miss404);
  const html404 = await miss404.text();
  assert.equal(html404.includes(sentinel.text), false);
  const tagNonces404 = extractTagNonces(html404);
  assert.ok(tagNonces404.length >= 1);
  assert.ok(tagNonces404.every((v) => v === n404));

  const ns1 = await router1.fetch(
    new Request("https://www.example.com/dynamic-nostore")
  );
  assert.equal(ns1.status, 200);
  assert.equal(ns1.headers.get("x-remix-cache"), "BYPASS");
  const nNs1 = extractHeaderNonce(ns1);
  const htmlNs1 = await ns1.text();
  assert.equal(htmlNs1.includes(sentinel.text), false);
  const tagNoncesNs1 = extractTagNonces(htmlNs1);
  assert.ok(tagNoncesNs1.length >= 1);
  assert.ok(tagNoncesNs1.every((v) => v === nNs1));

  // F2. Cold cached parent embedding an ALREADY-WARM cached child `<Frame>` (/frames/sidebar):
  //     sidebarRenders stays 1, unified outer+inner nonces patch cleanly on MISS and L1-HIT!
  const warmParent1 = await router1.fetch(
    new Request("https://www.example.com/catalog-warm-frame")
  );
  assert.equal(warmParent1.headers.get("x-remix-cache"), "MISS");
  const wpNonce1 = extractHeaderNonce(warmParent1);
  const wpHtml1 = await warmParent1.text();
  await wait.flush();
  assert.equal(sidebarRenders, 1);
  assert.equal(wpHtml1.includes(sentinel.text), false);
  const wpTags1 = extractTagNonces(wpHtml1);
  assert.ok(wpTags1.length >= 2);
  assert.ok(wpTags1.every((v) => v === wpNonce1));

  const warmParent2 = await router1.fetch(
    new Request("https://www.example.com/catalog-warm-frame")
  );
  assert.equal(warmParent2.headers.get("x-remix-cache"), "L1-HIT");
  const wpNonce2 = extractHeaderNonce(warmParent2);
  assert.notEqual(wpNonce2, wpNonce1);
  const wpHtml2 = await warmParent2.text();
  assert.equal(wpHtml2.includes(sentinel.text), false);
  assert.equal(wpHtml2.includes(wpNonce1), false);
  const wpTags2 = extractTagNonces(wpHtml2);
  assert.equal(wpTags2.length, wpTags1.length);
  assert.ok(wpTags2.every((v) => v === wpNonce2));

  // F3. Oversized HTML (> l1.maxItemBytes) streamed straight from L2 via `createStreamingNonceReplacer`
  const smallL1Wait = createWaitUntilCollector();
  const smallL1Cache = createMockCacheApi();
  const smallL1Router = buildRouter({
    sharedCache: smallL1Cache,
    waitUntil: smallL1Wait,
    l1: { maxItemBytes: 512 },
  });
  const big1 = await smallL1Router.fetch(
    new Request("https://www.example.com/big-csp-page")
  );
  assert.equal(big1.headers.get("x-remix-cache"), "MISS");
  const bigNonce1 = extractHeaderNonce(big1);
  const bigHtml1 = await big1.text();
  await smallL1Wait.flush();
  assert.equal(bigHtml1.includes(sentinel.text), false);
  assert.ok(extractTagNonces(bigHtml1).every((v) => v === bigNonce1));

  const big2 = await smallL1Router.fetch(
    new Request("https://www.example.com/big-csp-page")
  );
  assert.equal(big2.headers.get("x-remix-cache"), "L2-HIT");
  assert.equal(big2.headers.get("cache-control"), "private, no-store");
  assert.equal(big2.headers.get(NONCE_OFFSETS_HEADER), null);
  const bigNonce2 = extractHeaderNonce(big2);
  assert.notEqual(bigNonce2, bigNonce1);
  const bigHtml2 = await big2.text();
  assert.equal(bigHtml2.includes(sentinel.text), false);
  assert.equal(bigHtml2.includes(bigNonce1), false);
  const bigTags2 = extractTagNonces(bigHtml2);
  assert.ok(bigTags2.length >= 1);
  assert.ok(bigTags2.every((v) => v === bigNonce2));

  // G. Cloudflare 2-entrypoint `EdgeCache` -> `default` gateway `patchCachedHtmlResponseNonce()`
  const edgeBody = new TextEncoder().encode(
    `<!doctype html><script nonce="${sentinel.text}">edge()</script>`
  );
  const edgeOffsets = findNonceOffsets(edgeBody, sentinel.bytes);
  const edgeCachedRes = new Response(edgeBody, {
    status: 200,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cdn-cache-control": "public, max-age=3600",
      etag: '"edge-v1"',
      [NONCE_OFFSETS_HEADER]: edgeOffsets.join(","),
    },
  });
  const gatewayPatched = await patchCachedHtmlResponseNonce(edgeCachedRes, {
    nonce: "EDGE_FRESH_NONCE_1234567",
    sentinel,
    policyHeader: "script-src 'nonce-EDGE_FRESH_NONCE_1234567'",
  });
  assert.equal(gatewayPatched.headers.get(NONCE_OFFSETS_HEADER), null);
  assert.equal(
    gatewayPatched.headers.get("cache-control"),
    "private, no-store"
  );
  assert.equal(gatewayPatched.headers.get("cdn-cache-control"), null);
  assert.equal(gatewayPatched.headers.get("etag"), null);
  const gatewayHtml = await gatewayPatched.text();
  assert.equal(
    Number(gatewayPatched.headers.get("content-length")),
    new TextEncoder().encode(gatewayHtml).byteLength
  );
  assert.deepEqual(extractBodyNonces(gatewayHtml), [
    "EDGE_FRESH_NONCE_1234567",
  ]);
});

test("i18n Topology A (URL-prefixed) omits /loc: & Vary while Topology B (URL-less cookie/Accept-Language) quantizes noisy headers and keeps SSR <Frame>s in locale lockstep", async () => {
  resetTagManifest();

  // 1. Topology A (URL-prefixed `/zh/...`): zero `/loc:` segment & zero `Vary: Accept-Language, Cookie`
  const urlI18n = createI18nRouter({
    locales: ["en", "zh"] as const,
    defaultLocale: "en",
    strategy: "prefix-except-default",
  });
  const urlWait = createWaitUntilCollector();
  const urlRouter = createRouter({
    middleware: [remixCache({ ctx: urlWait.ctx, i18n: urlI18n }), render()],
  });
  urlRouter.get("/zh/about", {
    middleware: [cache({ ttl: 300 })],
    handler(context) {
      return context.render(createElement("p", undefined, "关于我们"));
    },
  });

  const zhRes = await urlRouter.fetch(
    new Request("https://www.example.com/zh/about", {
      headers: { "accept-language": "en-US,en;q=0.9" },
    })
  );
  assert.equal(zhRes.headers.get("content-language"), "zh");
  assert.equal(
    (zhRes.headers.get("vary") ?? "").includes("Accept-Language"),
    false
  );
  assert.equal((zhRes.headers.get("vary") ?? "").includes("Cookie"), false);
  await zhRes.text();
  await urlWait.flush();

  // Verify createFrameCacheKey omits /loc:, includes /~ delimiter, and disambiguates `/top:popular`!
  const topoAKey = createFrameCacheKey(
    new Request("https://www.example.com/zh/about"),
    { scope: "public" }
  );
  assert.equal(topoAKey.url.includes("/loc:"), false);
  assert.equal(extractSyntheticCachePathname(topoAKey.url), "/zh/about");
  const literalTopKey = createFrameCacheKey(
    new Request("https://www.example.com/top:popular/items"),
    { scope: "public" }
  );
  assert.equal(
    extractSyntheticCachePathname(literalTopKey.url),
    "/top:popular/items"
  );
  const literalLocKey = createFrameCacheKey(
    new Request("https://www.example.com/loc:fr/items"),
    { scope: "public", locale: "zh", varyByTopFrameSrc: true }
  );
  assert.equal(
    extractSyntheticCachePathname(literalLocKey.url),
    "/loc:fr/items"
  );
  // HTML `_doc` response carries `Vary: X-Remix-Target` to prevent browser disk-cache fragment collisions!
  assert.match(zhRes.headers.get("vary") ?? "", /X-Remix-Target/);

  // 2. Topology B (URL-less cookie + Accept-Language negotiation):
  //    Quantizes 6 noisy Accept-Language headers into exactly 2 cache buckets (en & zh)
  //    and keeps outer document + nested SSR <Frame> in locale lockstep!
  const appI18n = createI18nRouter({
    locales: ["en", "zh"] as const,
    defaultLocale: "en",
    strategy: "cookie",
    cookieName: "lang",
    detectAcceptLanguage: true,
  });

  let dashRenders = 0;
  let frameRenders = 0;
  const appWait = createWaitUntilCollector();
  const appL2 = createMockCacheApi();
  const appRouter = createRouter({
    middleware: [
      remixCache({
        ctx: appWait.ctx,
        sharedCache: appL2.cache,
        i18n: appI18n,
      }),
      render(),
    ],
  });

  appRouter.get("/dashboard", {
    middleware: [
      cache({ ttl: 300, varyByUnnamedFrame: true, allowPublicCookies: true }),
    ],
    handler(context) {
      dashRenders += 1;
      const loc = context.cache.locale;
      assert.equal(loc, appI18n.resolveRequest(context.request).locale);
      return context.render(
        createElement(
          "main",
          undefined,
          createElement("h1", undefined, loc === "zh" ? "控制台" : "Dashboard"),
          createElement(Frame, { name: "nav", src: "/frames/nav" })
        )
      );
    },
  });

  appRouter.get("/frames/nav", {
    middleware: [cache({ ttl: 300, allowPublicCookies: true })],
    handler(context) {
      frameRenders += 1;
      const loc = context.cache.locale;
      return context.render(
        createElement(
          "nav",
          undefined,
          loc === "zh" ? "中文导航" : "English Nav"
        )
      );
    },
  });

  appRouter.get("/api/ping.json", {
    middleware: [cache({ ttl: 300 })],
    handler() {
      return new Response(JSON.stringify({ ok: true }), {
        headers: { "content-type": "application/json" },
      });
    },
  });

  // 3 different Chinese Accept-Language permutations -> 1 render total!
  for (const al of [
    "zh-CN,zh;q=0.9,en;q=0.8",
    "zh-TW,zh;q=0.8",
    "zh;q=1.0,en-US;q=0.5",
  ]) {
    const res = await appRouter.fetch(
      new Request("https://app.example.com/dashboard", {
        headers: { "accept-language": al },
      })
    );
    assert.equal(res.headers.get("content-language"), "zh");
    assert.match(res.headers.get("vary") ?? "", /Accept-Language/);
    assert.match(res.headers.get("vary") ?? "", /Cookie/);
    assert.match(res.headers.get("vary") ?? "", /X-Remix-Target/);
    assert.match(res.headers.get("vary") ?? "", /X-Remix-Frame/);
    const html = await res.text();
    assert.match(html, /控制台/);
    assert.match(html, /中文导航/);
    await appWait.flush();
  }
  assert.equal(dashRenders, 1);
  assert.equal(frameRenders, 1);

  // 3 different English / unsupported Accept-Language permutations -> 1 more render total (2 total)!
  for (const al of ["en-US,en;q=0.9", "en-GB", "fr-FR,de;q=0.7"]) {
    const res = await appRouter.fetch(
      new Request("https://app.example.com/dashboard", {
        headers: { "accept-language": al },
      })
    );
    assert.equal(res.headers.get("content-language"), "en");
    const html = await res.text();
    assert.match(html, /Dashboard/);
    assert.match(html, /English Nav/);
    await appWait.flush();
  }
  assert.equal(dashRenders, 2);
  assert.equal(frameRenders, 2);

  // Zero-purge language switch: English browser with `Cookie: lang=zh` immediately hits pre-warmed Chinese L1 bucket!
  const switched = await appRouter.fetch(
    new Request("https://app.example.com/dashboard", {
      headers: {
        "accept-language": "en-US,en;q=0.9",
        cookie: "lang=zh",
      },
    })
  );
  assert.equal(switched.headers.get("x-remix-cache"), "L1-HIT");
  assert.equal(switched.headers.get("content-language"), "zh");
  const switchedHtml = await switched.text();
  assert.match(switchedHtml, /控制台/);
  assert.match(switchedHtml, /中文导航/);
  assert.equal(dashRenders, 2);
  assert.equal(frameRenders, 2);

  // Non-HTML JSON API does NOT get polluted with `Vary: X-Remix-Target` unless a target header was sent!
  const jsonPing = await appRouter.fetch(
    new Request("https://app.example.com/api/ping.json", {
      headers: { "accept-language": "en-US" },
    })
  );
  assert.equal(
    (jsonPing.headers.get("vary") ?? "").includes("X-Remix-Target"),
    false
  );
});
