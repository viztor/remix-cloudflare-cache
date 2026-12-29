import assert from "node:assert/strict";

import { test } from "vite-plus/test";

import {
  buildCloudflareCacheHeaders,
  buildPrerenderAssetPath,
  buildR2ApiKey,
  buildR2HtmlKey,
  CACHE_HEADER_PRESETS,
  cachedFetch,
  cachedFetchJson,
  cachedFetchWithMeta,
  createCachedApiClient,
  createCloudflareRemixGateway,
  createWorkersCacheApiStore,
  generateStaticHeadersFile,
  resetApiStoreState,
  resetFetchCache,
  resetHtmlStoreState,
  sanitizeForWorkersCacheApi,
  serveApiWithStore,
  serveHtmlWithStore,
  serveStaticAsset,
  stampCacheHeaders,
} from "../src/cloudflare.ts";
import type {
  AssetFetcherLike,
  EdgePolicy,
  ExecutionContextLike,
  R2BucketLike,
  R2ObjectLike,
} from "../src/cloudflare.ts";
import {
  cacheTag,
  cachedApiResponse,
  cachedLoader,
  getCollectedTags,
  jsonResponse,
  requestCache,
  resetDataCache,
  resetTagManifest,
  revalidateTag,
  runWithCacheContext,
  withApiCache,
} from "../src/index.ts";
import { createMockCacheApi } from "../src/testing.ts";

function createMockR2() {
  const store = new Map<
    string,
    {
      bytes: Uint8Array;
      httpMetadata?: { contentType?: string };
      customMetadata?: Record<string, string>;
    }
  >();

  const bucket: R2BucketLike = {
    async get(key: string): Promise<R2ObjectLike | null> {
      const item = store.get(key);
      if (!item) return null;
      const copy = new Uint8Array(item.bytes);
      return {
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(copy);
            controller.close();
          },
        }),
        async text() {
          return new TextDecoder().decode(copy);
        },
        httpMetadata: item.httpMetadata,
        customMetadata: item.customMetadata
          ? { ...item.customMetadata }
          : undefined,
      };
    },
    async put(key, value, options) {
      let bytes: Uint8Array;
      if (typeof value === "string") {
        bytes = new TextEncoder().encode(value);
      } else if (value instanceof ArrayBuffer) {
        bytes = new Uint8Array(value.slice(0));
      } else {
        bytes = new Uint8Array(await new Response(value).arrayBuffer());
      }
      store.set(key, {
        bytes,
        httpMetadata: options?.httpMetadata,
        customMetadata: options?.customMetadata
          ? { ...options.customMetadata }
          : undefined,
      });
    },
    async delete(keys) {
      for (const k of Array.isArray(keys) ? keys : [keys]) {
        store.delete(k);
      }
    },
  };

  return { bucket, store };
}

function createWaitUntilCollector(): {
  ctx: ExecutionContextLike;
  flush: () => Promise<void>;
} {
  const pending: Promise<unknown>[] = [];
  return {
    ctx: {
      waitUntil(promise) {
        pending.push(promise);
      },
    },
    async flush() {
      while (pending.length > 0) {
        const batch = pending.splice(0);
        await Promise.allSettled(batch);
      }
    },
  };
}

const DEFAULT_POLICY: EdgePolicy = {
  freshSec: 3600,
  staleSec: 86_400,
  staleIfErrorSec: 86_400,
  browser: "public, max-age=0, must-revalidate",
};

test("Layer 1 requestCache deduplicates object+primitive args per request and clears rejected promises", async () => {
  let calls = 0;
  let shouldFail = true;
  const loadEntity = requestCache(
    async (_db: { id: number }, slug: string): Promise<string> => {
      calls += 1;
      if (shouldFail) {
        shouldFail = false;
        throw new Error("transient D1 blip");
      }
      return `${slug}#${calls}`;
    }
  );

  const db1 = { id: 1 };
  const db2 = { id: 2 };

  // Request 1: failure is NOT cached; retry succeeds and subsequent calls reuse result.
  await runWithCacheContext({ isolated: true }, async () => {
    await assert.rejects(() => loadEntity(db1, "bluebird"), /transient/);
    const a = await loadEntity(db1, "bluebird");
    const b = await loadEntity(db1, "bluebird");
    const c = await loadEntity(db2, "bluebird");
    assert.equal(a, "bluebird#2");
    assert.equal(b, "bluebird#2");
    assert.equal(c, "bluebird#3");
  });

  // Request 2: completely isolated from Request 1 (never leaks across requests).
  await runWithCacheContext({ isolated: true }, async () => {
    const d = await loadEntity(db1, "bluebird");
    assert.equal(d, "bluebird#4");
  });
});

test("Layer 2 cachedLoader supports L1/L2/L3 tiers, Map/Set/Date codecs, private scope, and tag propagation", async () => {
  resetDataCache();
  resetTagManifest();
  const r2 = createMockR2();
  const l2 = createMockCacheApi();
  const collector = createWaitUntilCollector();

  let loads = 0;
  const loadPlaces = cachedLoader(
    {
      name: "places-index",
      key: (surface: string) => surface,
      life: "hours",
      tags: (surface: string) => ["places", `surface:${surface}`],
    },
    async (surface: string) => {
      loads += 1;
      return {
        surface,
        loadedAt: new Date("2026-12-06T00:00:00.000Z"),
        bySlug: new Map([["china", new Set(["zhejiang", "jiangsu"])]]),
      };
    }
  );

  let privateLoads = 0;
  const loadSessionPrefs = cachedLoader(
    {
      name: "session-prefs",
      key: (uid: string) => uid,
      scope: "private",
    },
    async (uid: string) => {
      privateLoads += 1;
      return { uid, n: privateLoads };
    }
  );

  // Cold miss fills L1 + L2 + L3 R2 and propagates tags to enclosing request.
  await runWithCacheContext(
    {
      execCtx: collector.ctx,
      r2: r2.bucket,
      sharedCache: l2.cache,
      isolated: true,
    },
    async () => {
      const first = await loadPlaces("item");
      assert.equal(loads, 1);
      assert.deepEqual(getCollectedTags(), ["places", "surface:item"]);
      assert.equal(first.bySlug.get("china")?.has("zhejiang"), true);

      // Private loader deduplicates within the same request only.
      const p1 = await loadSessionPrefs("u1");
      const p2 = await loadSessionPrefs("u1");
      assert.equal(p1.n, 1);
      assert.equal(p2.n, 1);
    }
  );
  await collector.flush();

  assert.equal(r2.store.has("data/v1/places-index%3Aitem.json"), true);
  assert.equal(
    [...r2.store.keys()].some((k) => k.includes("session-prefs")),
    false
  );

  // Cold isolate (clear L1 + L2) restores Map/Set/Date cleanly from L3 R2 with 0 origin loads.
  resetDataCache();
  l2.entries.clear();
  await runWithCacheContext(
    {
      execCtx: collector.ctx,
      r2: r2.bucket,
      sharedCache: l2.cache,
      isolated: true,
    },
    async () => {
      const restored = await loadPlaces("item");
      assert.equal(loads, 1);
      assert.equal(restored.loadedAt instanceof Date, true);
      assert.equal(restored.bySlug instanceof Map, true);
      assert.equal(restored.bySlug.get("china") instanceof Set, true);
      assert.equal(restored.bySlug.get("china")?.has("jiangsu"), true);
      // Tags still propagate on cache HITs.
      assert.deepEqual(getCollectedTags(), ["places", "surface:item"]);

      // Private loader runs fresh in a new request.
      const p3 = await loadSessionPrefs("u1");
      assert.equal(p3.n, 2);
    }
  );
});

test("O(1) revalidateTag invalidates data loaders, R2 HTML, R2 API, and batches Workers Cache calls", async () => {
  resetDataCache();
  resetTagManifest();
  resetHtmlStoreState();
  resetApiStoreState();

  const r2 = createMockR2();
  const l2 = createMockCacheApi();
  const collector = createWaitUntilCollector();
  const edgeCalls: { target: string; op: string; tags: string[] }[] = [];

  const edgeInvalidators = {
    html: {
      async invalidate(opts: { tags?: string[] }) {
        edgeCalls.push({
          target: "html",
          op: "invalidate",
          tags: opts.tags ?? [],
        });
      },
      async purge(opts: { tags?: string[] }) {
        edgeCalls.push({ target: "html", op: "purge", tags: opts.tags ?? [] });
      },
    },
    api: {
      async invalidate(opts: { tags?: string[] }) {
        edgeCalls.push({
          target: "api",
          op: "invalidate",
          tags: opts.tags ?? [],
        });
      },
      async purge(opts: { tags?: string[] }) {
        edgeCalls.push({ target: "api", op: "purge", tags: opts.tags ?? [] });
      },
    },
  };

  let version = 1;
  const loadCompany = cachedLoader(
    {
      name: "company",
      key: (slug: string) => slug,
      life: "hours",
      tags: (slug: string) => [`entity:${slug}`],
    },
    async (slug: string) => ({ slug, version })
  );

  // Render an HTML page that invokes `loadCompany` → inherits `entity:bluebird` into Cache-Tag.
  await runWithCacheContext(
    {
      execCtx: collector.ctx,
      r2: r2.bucket,
      sharedCache: l2.cache,
      edgeInvalidators,
      config: { namespace: "catalog" },
      isolated: true,
    },
    async () => {
      const res = await serveHtmlWithStore(
        new Request("https://www.catalog.example/co/bluebird"),
        {
          cacheKey: "item:en:/co/bluebird",
          versionId: "ver-1",
          policyFor: () => DEFAULT_POLICY,
          tagsFor: () => ["catalog", "co"],
        },
        async () => {
          const data = await loadCompany("bluebird");
          return new Response(`<html>v${data.version}</html>`, {
            headers: { "content-type": "text/html; charset=utf-8" },
          });
        }
      );
      assert.equal(res.headers.get("x-catalog-store"), "MISS");
      assert.equal(
        res.headers.get("cache-tag"),
        "catalog,co,v-ver-1,entity:bluebird"
      );
      assert.equal(await res.text(), "<html>v1</html>");
    }
  );
  await collector.flush();

  // Wait 2ms so invalidation timestamp is strictly greater than entry cachedAt.
  await new Promise((r) => setTimeout(r, 5));
  version = 2;

  // Hard purge invalidates BOTH data loader and R2 HTML and sends 1 batched edge purge per entrypoint.
  await runWithCacheContext(
    {
      execCtx: collector.ctx,
      r2: r2.bucket,
      edgeInvalidators,
      config: { namespace: "catalog" },
      isolated: true,
    },
    async () => {
      const result = await revalidateTag(
        ["entity:bluebird", "entity:bluebird"],
        {
          mode: "purge",
        }
      );
      assert.deepEqual(result.tags, ["entity:bluebird"]);
      assert.equal(result.manifestPersisted, true);
      assert.deepEqual(result.edgeResults, { html: true, api: true });
    }
  );
  assert.deepEqual(edgeCalls, [
    { target: "html", op: "purge", tags: ["entity:bluebird"] },
    { target: "api", op: "purge", tags: ["entity:bluebird"] },
  ]);

  // Next HTML request sees hard-expired tag and regenerates v2 immediately (never serves v1).
  await runWithCacheContext(
    {
      execCtx: collector.ctx,
      r2: r2.bucket,
      sharedCache: l2.cache,
      config: { namespace: "catalog" },
      isolated: true,
    },
    async () => {
      const res = await serveHtmlWithStore(
        new Request("https://www.catalog.example/co/bluebird"),
        {
          cacheKey: "item:en:/co/bluebird",
          versionId: "ver-1",
          policyFor: () => DEFAULT_POLICY,
          tagsFor: () => ["catalog", "co"],
        },
        async () => {
          const data = await loadCompany("bluebird");
          return new Response(`<html>v${data.version}</html>`, {
            headers: { "content-type": "text/html; charset=utf-8" },
          });
        }
      );
      assert.equal(res.headers.get("x-catalog-store"), "MISS");
      assert.equal(await res.text(), "<html>v2</html>");
    }
  );
});

test("Layer 3 HTML store rejects non-HTML responses while Layer 4 API store separates api/v1 from UI deploys", async () => {
  resetHtmlStoreState();
  resetApiStoreState();
  resetTagManifest();
  const r2 = createMockR2();
  const collector = createWaitUntilCollector();

  const assets: AssetFetcherLike = {
    async fetch(input) {
      const url = new URL(typeof input === "string" ? input : input.url);
      if (url.pathname === buildPrerenderAssetPath("item/en", "/guides")) {
        return new Response("<html>prerendered guides</html>", {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      }
      return new Response("Not Found", { status: 404 });
    },
  };

  // Tier 1 static HTML hit
  const prerendered = await serveHtmlWithStore(
    new Request("https://www.catalog.example/guides"),
    {
      cacheKey: "item:en:/guides",
      variantPath: "item/en",
      isPrerenderEligible: (p) => p === "/guides",
      policyFor: () => DEFAULT_POLICY,
      assets,
      bucket: r2.bucket,
      execCtx: collector.ctx,
      storeHeaderName: "x-catalog-store",
    },
    async () => {
      throw new Error("SSR must not run on Tier 1 PRERENDER hit");
    }
  );
  assert.equal(prerendered.headers.get("x-catalog-store"), "PRERENDER");
  assert.equal(await prerendered.text(), "<html>prerendered guides</html>");

  // Flat URL-keyed Tier 1 static HTML (`variantPath: ""`, e.g. `/zh/guides` without double `/zh/zh/`)
  assert.equal(buildPrerenderAssetPath("", "/"), "/__prerender/index.html");
  assert.equal(
    buildPrerenderAssetPath("", "/zh/guides"),
    "/__prerender/zh/guides.html"
  );
  const flatAssets: AssetFetcherLike = {
    async fetch(input) {
      const url = new URL(typeof input === "string" ? input : input.url);
      if (url.pathname === "/__prerender/zh/guides.html") {
        return new Response("<html>zh guides</html>", {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      }
      return new Response("Not Found", { status: 404 });
    },
  };
  const flatPrerendered = await serveHtmlWithStore(
    new Request("https://www.catalog.example/zh/guides"),
    {
      cacheKey: "v5:/zh/guides",
      variantPath: "",
      isPrerenderEligible: (p) => p === "/zh/guides",
      policyFor: () => DEFAULT_POLICY,
      assets: flatAssets,
      bucket: r2.bucket,
      execCtx: collector.ctx,
      storeHeaderName: "x-catalog-store",
    },
    async () => {
      throw new Error("SSR must not run on flat Tier 1 PRERENDER hit");
    }
  );
  assert.equal(flatPrerendered.headers.get("x-catalog-store"), "PRERENDER");
  assert.equal(await flatPrerendered.text(), "<html>zh guides</html>");

  // HTML store refuses to store SVG or JSON responses in `html/`
  const svgInHtml = await serveHtmlWithStore(
    new Request("https://www.catalog.example/badge/bluebird.svg"),
    {
      cacheKey: "item:en:/badge/bluebird.svg",
      versionId: "ver-9",
      policyFor: () => DEFAULT_POLICY,
      bucket: r2.bucket,
      execCtx: collector.ctx,
      storeHeaderName: "x-catalog-store",
    },
    async () =>
      new Response("<svg/>", {
        headers: { "content-type": "image/svg+xml; charset=utf-8" },
      })
  );
  await collector.flush();
  assert.equal(svgInHtml.headers.get("x-catalog-store"), "BYPASS");
  assert.equal(r2.store.size, 0);

  // Layer 4 API store: edge-only mode (e.g. /api/search?q=) NEVER writes to R2
  const searchApi = await serveApiWithStore(
    new Request("https://www.catalog.example/api/search?q=cotton"),
    {
      mode: "edge-only",
      cacheKey: "item:en:/api/search?q=cotton",
      policyFor: () => ({
        freshSec: 60,
        staleSec: 300,
        staleIfErrorSec: 0,
        browser: "public, max-age=60, stale-while-revalidate=300",
      }),
      tagsFor: () => ["catalog", "api:search"],
      bucket: r2.bucket,
      execCtx: collector.ctx,
      storeHeaderName: "x-catalog-store",
    },
    async () =>
      Response.json(
        { q: "cotton", items: [] },
        {
          headers: {
            "cache-control": "public, max-age=60, stale-while-revalidate=300",
          },
        }
      )
  );
  await collector.flush();
  assert.equal(searchApi.headers.get("x-catalog-store"), "BYPASS");
  assert.equal(searchApi.headers.get("content-type"), "application/json");
  assert.equal(searchApi.headers.get("cache-tag"), "catalog,api:search");
  assert.equal(r2.store.size, 0);

  // Layer 4 API store: edge-and-r2 stores badge SVG under `api/v1/...` (independent of UI deploy version)
  let badgeRenders = 0;
  const badgeRes1 = await serveApiWithStore(
    new Request("https://www.catalog.example/badge/bluebird.svg"),
    {
      mode: "edge-and-r2",
      cacheKey: "item:en:/badge/bluebird.svg",
      policyFor: () => DEFAULT_POLICY,
      tagsFor: () => ["catalog", "badge", "entity:bluebird"],
      bucket: r2.bucket,
      execCtx: collector.ctx,
      storeHeaderName: "x-catalog-store",
    },
    async () => {
      badgeRenders += 1;
      cacheTag("badge:bluebird");
      return new Response("<svg>badge</svg>", {
        headers: {
          "content-type": "image/svg+xml; charset=utf-8",
          vary: "Accept-Language",
          "content-security-policy": "default-src 'none'",
          "x-content-type-options": "nosniff",
        },
      });
    }
  );
  await collector.flush();
  assert.equal(badgeRes1.headers.get("x-catalog-store"), "MISS");
  assert.equal(badgeRenders, 1);

  const apiKey = buildR2ApiKey("item:en:/badge/bluebird.svg", "v1");
  const htmlKey = buildR2HtmlKey("item:en:/badge/bluebird.svg", "ver-9");
  assert.ok(apiKey?.startsWith("api/v1/"));
  assert.ok(htmlKey?.startsWith("html/ver-9/"));
  assert.equal(r2.store.has(apiKey!), true);

  // Second read hits durable R2 API store with preserved SVG headers and 0 renders
  const badgeRes2 = await serveApiWithStore(
    new Request("https://www.catalog.example/badge/bluebird.svg"),
    {
      mode: "edge-and-r2",
      cacheKey: "item:en:/badge/bluebird.svg",
      policyFor: () => DEFAULT_POLICY,
      bucket: r2.bucket,
      execCtx: collector.ctx,
      storeHeaderName: "x-catalog-store",
    },
    async () => {
      badgeRenders += 1;
      return new Response("<svg>should not run</svg>");
    }
  );
  assert.equal(badgeRes2.headers.get("x-catalog-store"), "R2-HIT");
  assert.equal(
    badgeRes2.headers.get("content-type"),
    "image/svg+xml; charset=utf-8"
  );
  assert.equal(badgeRes2.headers.get("vary"), "Accept-Language");
  assert.equal(
    badgeRes2.headers.get("content-security-policy"),
    "default-src 'none'"
  );
  assert.equal(badgeRenders, 1);
});

test("createCloudflareRemixGateway shields /__prerender, splits html/api entrypoints, and wires private mutations", async () => {
  const seen: string[] = [];
  const invalidated: string[] = [];
  const collector = createWaitUntilCollector();

  const gateway = createCloudflareRemixGateway<
    { bucket: R2BucketLike },
    { locale: string }
  >({
    classify(request) {
      const { pathname } = new URL(request.url);
      if (
        pathname.startsWith("/api/search") ||
        pathname.startsWith("/badge/")
      ) {
        return {
          kind: "api",
          props: { locale: "en" },
          cacheKey: `api:${pathname}`,
        };
      }
      if (pathname.startsWith("/app")) {
        return { kind: "private" };
      }
      return {
        kind: "html",
        props: { locale: "en" },
        cacheKey: `html:${pathname}`,
      };
    },
    resolveHtmlEntrypoint: () => ({
      async fetch(_req, init) {
        seen.push(`html:${init?.cf?.cacheKey}`);
        return new Response("<html>ok</html>");
      },
    }),
    resolveApiEntrypoint: () => ({
      async fetch(_req, init) {
        seen.push(`api:${init?.cf?.cacheKey}`);
        return Response.json({ ok: true });
      },
    }),
    resolveEdgeInvalidators: () => ({
      html: {
        async invalidate(opts) {
          invalidated.push(...(opts.tags ?? []));
        },
      },
    }),
    getBucket: (env) => env.bucket,
    fallbackHtml: async () => new Response("fallback-html"),
    fallbackApi: async () => new Response("fallback-api"),
    handlePrivate: async () => {
      await revalidateTag("entity:demo");
      return new Response("saved");
    },
  });

  const env = { bucket: createMockR2().bucket };

  // 1. Internal prerender shield
  const blocked = await gateway(
    new Request("https://example.com/__prerender/item/en/guides.html"),
    env,
    collector.ctx
  );
  assert.equal(blocked.status, 404);
  assert.equal(blocked.headers.get("cache-control"), "private, no-store");

  // 2. HTML entrypoint dispatch
  const html = await gateway(
    new Request("https://example.com/co"),
    env,
    collector.ctx
  );
  assert.equal(html.status, 200);

  // 3. Public API entrypoint dispatch
  const api = await gateway(
    new Request("https://example.com/api/search?q=knit"),
    env,
    collector.ctx
  );
  assert.equal(api.status, 200);

  // 4. Private mutation runs inside cache context and triggers revalidateTag()
  const priv = await gateway(
    new Request("https://example.com/app/entities/1/edit", { method: "POST" }),
    env,
    collector.ctx
  );
  assert.equal(priv.headers.get("cache-control"), "private, no-store");
  assert.deepEqual(seen, ["html:html:/co", "api:api:/api/search"]);
  assert.deepEqual(invalidated, ["entity:demo"]);
});

test("Cloudflare cache header builders enforce precedence, avoid s-maxage+SWR traps, and fail closed on Set-Cookie", async () => {
  await runWithCacheContext({ isolated: true }, async () => {
    cacheTag("loader:catalog");

    const htmlHeaders = buildCloudflareCacheHeaders(
      CACHE_HEADER_PRESETS.htmlPage({
        freshSec: 3600,
        staleSec: 86_400,
        staleIfErrorSec: 86_400,
        tags: ["route:co"],
      })
    );
    assert.equal(
      htmlHeaders["cache-control"],
      "public, max-age=0, must-revalidate"
    );
    assert.equal(
      htmlHeaders["cdn-cache-control"],
      "public, max-age=3600, stale-while-revalidate=86400, stale-if-error=86400"
    );
    assert.equal(htmlHeaders["cdn-cache-control"].includes("s-maxage"), false);
    assert.equal(htmlHeaders["cache-tag"], "route:co,loader:catalog");

    // Cloudflare-only edge header (not proxied downstream) + strips Vary: *
    const cfOnly = buildCloudflareCacheHeaders(
      CACHE_HEADER_PRESETS.publicApi({
        browserMaxAgeSec: 60,
        edgeFreshSec: 300,
        edgeStaleSec: 600,
        edgeTarget: "cloudflare-only",
        vary: ["Accept-Language", "*"],
      })
    );
    assert.equal(
      cfOnly["cloudflare-cdn-cache-control"],
      "public, max-age=300, stale-while-revalidate=600"
    );
    assert.equal(cfOnly["cdn-cache-control"], undefined);
    assert.equal(cfOnly.vary, "Accept-Language");

    // Set-Cookie fails closed to private, no-store by default
    const withCookie = stampCacheHeaders(
      new Response("secret", { headers: { "set-cookie": "sid=abc" } }),
      CACHE_HEADER_PRESETS.publicApi({ edgeFreshSec: 3600 })
    );
    assert.equal(withCookie.headers.get("cache-control"), "private, no-store");
    assert.equal(withCookie.headers.get("cdn-cache-control"), null);

    // Cache API sanitization strips Vary: * AND non-Accept-Encoding Vary headers
    // (caches.default.put silently skips Vary: Accept-Language), Set-Cookie, and CDN-Cache-Control
    const sanitized = sanitizeForWorkersCacheApi(
      new Response("ok", {
        headers: {
          vary: "*, Accept-Language, Accept-Encoding",
          "set-cookie": "sid=1",
          "cdn-cache-control": "public, max-age=3600",
        },
      }),
      120,
      { tags: ["t1"] }
    );
    assert.equal(sanitized.headers.get("vary"), "Accept-Encoding");
    assert.equal(sanitized.headers.get("set-cookie"), null);
    assert.equal(sanitized.headers.get("cache-control"), "public, max-age=120");
    assert.equal(sanitized.headers.get("cdn-cache-control"), null);
    assert.equal(sanitized.headers.get("cache-tag"), "t1");

    const sanitizedLangOnly = sanitizeForWorkersCacheApi(
      new Response("ok", { headers: { vary: "Accept-Language" } }),
      60
    );
    assert.equal(sanitizedLangOnly.headers.get("vary"), null);
  });
});

test("createWorkersCacheApiStore caches public queries but skips partial and non-shareable responses", async () => {
  const l2 = createMockCacheApi();
  const collector = createWaitUntilCollector();
  const store = createWorkersCacheApiStore({
    cache: l2.cache,
    keyOrigin: "https://cache.test.invalid",
  });

  // 206 Partial Content must NOT be stored (Cache API throws on 206)
  const partialStored = await store.put(
    "video-chunk",
    new Response("chunk", { status: 206 }),
    { maxAgeSec: 60, waitUntil: false }
  );
  assert.equal(partialStored, false);
  const prohibited: HeadersInit[] = [
    { vary: "*" },
    { "set-cookie": "upstream=1" },
    { "cache-control": "private" },
  ];
  for (const headers of prohibited) {
    assert.equal(
      await store.put("personal", new Response("personal", { headers }), {
        maxAgeSec: 60,
        waitUntil: false,
      }),
      false
    );
  }
  assert.equal(l2.entries.size, 0);

  let calls = 0;
  const first = await store.matchOrFetch(
    "post:graphql:123",
    async () => {
      calls += 1;
      return new Response(JSON.stringify({ ok: true, calls }), {
        headers: {
          "content-type": "application/json",
        },
      });
    },
    { maxAgeSec: 120, execCtx: collector.ctx }
  );
  await collector.flush();
  assert.equal(first.hit, false);
  assert.equal(calls, 1);

  const second = await store.matchOrFetch(
    "post:graphql:123",
    async () => {
      calls += 1;
      return new Response("should not execute");
    },
    { maxAgeSec: 120, execCtx: collector.ctx }
  );
  assert.equal(second.hit, true);
  assert.equal(calls, 1);
  assert.deepEqual(await second.response.json(), { ok: true, calls: 1 });
});

test("serveStaticAsset stamps Worker-gated headers cleanly and generateStaticHeadersFile outputs Cloudflare _headers", async () => {
  const assets: AssetFetcherLike = {
    async fetch(input) {
      const url = new URL(typeof input === "string" ? input : input.url);
      if (url.pathname === "/__prerender/item/en/about.html") {
        return new Response("<h1>About</h1>", {
          status: 200,
          headers: {
            "content-type": "text/html; charset=utf-8",
            "cache-control": "public, max-age=0, must-revalidate",
          },
        });
      }
      return new Response("Not Found", { status: 404 });
    },
  };

  const res = await serveStaticAsset(
    assets,
    new Request("https://example.com/about"),
    {
      assetPath: "/__prerender/item/en/about.html",
      cache: CACHE_HEADER_PRESETS.htmlPage({
        freshSec: 604_800,
        staleSec: 2_592_000,
        tags: ["about"],
      }),
      storeHeaderName: "x-demo-store",
      storeHeaderValue: "PRERENDER",
    }
  );
  assert.ok(res);
  assert.equal(res.headers.get("x-demo-store"), "PRERENDER");
  assert.equal(
    res.headers.get("cdn-cache-control"),
    "public, max-age=604800, stale-while-revalidate=2592000"
  );
  assert.equal(res.headers.get("cache-tag"), "about");
  assert.equal(await res.text(), "<h1>About</h1>");

  const headersFile = generateStaticHeadersFile();
  assert.ok(headersFile.includes("/assets/*"));
  assert.ok(headersFile.includes("public, max-age=31536000, immutable"));
  assert.ok(headersFile.includes("/client/*"));
});

test("Outbound API cachedFetch supports tiered (L1/L2/L3 + POST + stale-if-error on 429/503 + revalidateTag), cf-edge, workers-cache-api, and no-store", async () => {
  resetFetchCache();
  resetTagManifest();
  const r2 = createMockR2();
  const l2 = createMockCacheApi();
  const collector = createWaitUntilCollector();

  let upstreamCalls = 0;
  let upstreamMode: "ok" | "v2" | "rate-limited" | "503" = "ok";
  const seenCfOptions: unknown[] = [];

  const mockFetch: typeof fetch = async (input, init) => {
    upstreamCalls += 1;
    const cfInit = (init as { cf?: unknown } | undefined)?.cf;
    if (cfInit) seenCfOptions.push(cfInit);

    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    if (upstreamMode === "rate-limited") {
      return new Response("Too Many Requests", { status: 429 });
    }
    if (upstreamMode === "503") {
      return new Response("Upstream Down", { status: 503 });
    }
    const bodyText =
      init?.body instanceof ArrayBuffer
        ? new TextDecoder().decode(init.body)
        : typeof init?.body === "string"
          ? init.body
          : "";
    return Response.json(
      {
        url,
        method: init?.method ?? "GET",
        body: bodyText,
        ver: upstreamMode === "v2" ? 2 : 1,
        call: upstreamCalls,
      },
      { headers: { etag: `"e-${upstreamCalls}"` } }
    );
  };

  const client = createCachedApiClient({
    baseUrl: "https://api.partner.example/v1",
    cachePost: true,
    headers: {
      accept: "application/json",
      "x-api-client": "catalog-public",
    },
    strategy: "tiered",
    life: { revalidate: 60, expire: 3600 },
    tags: ["partner:registry"],
    fetchImpl: mockFetch,
  });

  // 1. Public read-only POST query cached across L1/L2/L3.
  await runWithCacheContext(
    {
      execCtx: collector.ctx,
      r2: r2.bucket,
      sharedCache: l2.cache,
      config: { namespace: "catalog" },
      isolated: true,
    },
    async () => {
      const a = await client.json<{ ver: number; body: string; call: number }>(
        "/companies/query",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ code: "record-A" }),
          tags: ["record:A"],
        }
      );
      assert.equal(a.ver, 1);
      assert.equal(a.call, 1);
      assert.deepEqual(getCollectedTags(), ["partner:registry", "record:A"]);

      // Different POST body gets a distinct cache key!
      const b = await client.json<{ ver: number; body: string; call: number }>(
        "/companies/query",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ code: "record-B" }),
        }
      );
      assert.equal(b.call, 2);
    }
  );
  await collector.flush();

  // Verify stored in R2 under fetch/v1/... and secret token is never in key
  const r2Keys = [...r2.store.keys()];
  assert.equal(r2Keys.filter((k) => k.startsWith("fetch/v1/")).length, 2);
  assert.equal(
    r2Keys.some((k) => k.includes("super-secret-token")),
    false
  );

  // 2. Cold isolate reads L3 R2 with 0 upstream calls
  resetFetchCache();
  l2.entries.clear();
  await runWithCacheContext(
    {
      execCtx: collector.ctx,
      r2: r2.bucket,
      sharedCache: l2.cache,
      config: { namespace: "catalog" },
      isolated: true,
    },
    async () => {
      const hit = await client.fetchWithMeta("/companies/query", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code: "record-A" }),
        tags: ["record:A"],
      });
      assert.equal(hit.cacheStatus, "HIT-L3");
      assert.equal(hit.response.headers.get("x-catalog-fetch-cache"), "HIT-L3");
      assert.equal(upstreamCalls, 2);
    }
  );

  // 3. Stale-if-error fallback when upstream returns 429 after expiry
  resetFetchCache();
  l2.entries.clear();
  upstreamMode = "rate-limited";
  await runWithCacheContext(
    {
      execCtx: collector.ctx,
      r2: r2.bucket,
      sharedCache: l2.cache,
      config: { namespace: "catalog" },
      isolated: true,
    },
    async () => {
      // Force short ttlSec=0ms window via life:{ revalidate:0, expire:0 } so entry is expired & triggers upstream fetch
      const fallback = await client.fetchWithMeta("/companies/query", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code: "record-A" }),
        life: { revalidate: 0, expire: 0 },
        staleIfErrorMs: 86_400_000,
      });
      assert.equal(fallback.cacheStatus, "STALE-ERROR");
      assert.equal(fallback.response.status, 200);
      const data = (await fallback.response.json()) as { ver: number };
      assert.equal(data.ver, 1);
    }
  );

  // 4. O(1) revalidateTag(purge) forces fresh upstream fetch
  await new Promise((r) => setTimeout(r, 5));
  upstreamMode = "v2";
  await runWithCacheContext(
    { execCtx: collector.ctx, r2: r2.bucket, isolated: true },
    async () => {
      await revalidateTag("record:A", { mode: "purge" });
      const refreshed = await client.json<{ ver: number }>("/companies/query", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code: "record-A" }),
        tags: ["record:A"],
      });
      assert.equal(refreshed.ver, 2);
    }
  );

  // 5. cf-edge strategy automatically pairs cacheEverything:true with cacheTtlByStatus
  const edgeRes = await cachedFetchWithMeta("https://api.example.com/public", {
    strategy: "cf-edge",
    cf: { cacheTtlByStatus: { "200-299": 300, "404": 30 } },
    fetchImpl: mockFetch,
  });
  assert.equal(edgeRes.cacheStatus, "CF-EDGE");
  assert.deepEqual(seenCfOptions[0], {
    cacheEverything: true,
    cacheTtlByStatus: { "200-299": 300, "404": 30 },
  });

  // 6. workers-cache-api strategy hits PoP cache cleanly
  await runWithCacheContext(
    { execCtx: collector.ctx, sharedCache: l2.cache, isolated: true },
    async () => {
      const m1 = await cachedFetchWithMeta("https://api.example.com/pop", {
        strategy: "workers-cache-api",
        ttlSec: 120,
        fetchImpl: mockFetch,
      });
      await collector.flush();
      assert.equal(m1.cacheStatus, "MISS");

      const m2 = await cachedFetchWithMeta("https://api.example.com/pop", {
        strategy: "workers-cache-api",
        ttlSec: 120,
        fetchImpl: mockFetch,
      });
      assert.equal(m2.cacheStatus, "HIT-L2");
    }
  );

  // 7. no-store strategy always bypasses persistent cache
  const callsBefore = upstreamCalls;
  const ns1 = await cachedFetch("https://api.example.com/live", {
    strategy: "no-store",
    fetchImpl: mockFetch,
  });
  const ns2 = await cachedFetch("https://api.example.com/live", {
    strategy: "no-store",
    fetchImpl: mockFetch,
  });
  assert.equal(ns1.headers.get("x-remix-cache-fetch-cache"), "BYPASS");
  assert.equal(ns2.headers.get("x-remix-cache-fetch-cache"), "BYPASS");
  assert.equal(upstreamCalls, callsBefore + 2);

  // 8. cachedFetchJson throws cleanly on non-OK responses
  upstreamMode = "503";
  await assert.rejects(
    () =>
      cachedFetchJson("https://api.example.com/fail", {
        strategy: "no-store",
        fetchImpl: mockFetch,
      }),
    /cachedFetchJson failed \(503/
  );
});

test("Declarative inbound API helpers (jsonResponse, cachedApiResponse, withApiCache) stamp headers & fail closed", async () => {
  await runWithCacheContext({ isolated: true }, async () => {
    cacheTag("data:products");

    const j = jsonResponse(
      { ok: true },
      {
        life: "minutes",
        browserMaxAgeSec: 60,
        tags: ["api:products"],
        vary: ["Accept-Language"],
      }
    );
    assert.equal(
      j.headers.get("content-type"),
      "application/json; charset=utf-8"
    );
    assert.equal(j.headers.get("x-content-type-options"), "nosniff");
    assert.equal(j.headers.get("cache-control"), "public, max-age=60");
    assert.equal(
      j.headers.get("cdn-cache-control"),
      "public, max-age=60, stale-while-revalidate=3540"
    );
    assert.equal(j.headers.get("cache-tag"), "api:products,data:products");
    assert.equal(j.headers.get("vary"), "Accept-Language");

    const svg = cachedApiResponse("<svg/>", {
      contentType: "image/svg+xml; charset=utf-8",
      edgeFreshSec: 3600,
      edgeStaleSec: 86_400,
      tags: ["badge:demo"],
    });
    assert.equal(
      svg.headers.get("content-type"),
      "image/svg+xml; charset=utf-8"
    );
    assert.equal(
      svg.headers.get("cdn-cache-control"),
      "public, max-age=3600, stale-while-revalidate=86400"
    );

    const handler = withApiCache(
      async (ctx: { request: Request; slug: string }) =>
        Response.json({ slug: ctx.slug }),
      {
        life: "hours",
        browserMaxAgeSec: 300,
        tags: (ctx) => [`entity:${ctx.slug}`],
      }
    );

    const getRes = await handler({
      request: new Request("https://example.com/api/items/foo"),
      slug: "foo",
    });
    assert.equal(getRes.headers.get("cache-control"), "public, max-age=300");
    assert.equal(
      getRes.headers.get("cdn-cache-control"),
      "public, max-age=3600, stale-while-revalidate=82800"
    );
    assert.ok(getRes.headers.get("cache-tag")?.includes("entity:foo"));

    // POST automatically fails closed to private, no-store
    const postRes = await handler({
      request: new Request("https://example.com/api/items/foo", {
        method: "POST",
      }),
      slug: "foo",
    });
    assert.equal(postRes.headers.get("cache-control"), "private, no-store");
    assert.equal(postRes.headers.get("cdn-cache-control"), null);
  });
});
