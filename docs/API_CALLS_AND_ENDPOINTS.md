---
tags: [remix-cloudflare-cache, runbook]
status: note
---

# Practical Usage Guide: API Calls, Inbound APIs, Workers Cache, Static Assets & Cloudflare Headers

This guide shows how to use every `remix-cloudflare-cache` and `remix-cloudflare-cache/cloudflare` primitive in a Remix 3 + Cloudflare Workers application. For the architectural theory and platform differences behind each layer, read [CLOUDFLARE_CACHING_DEEP_DIVE.md](./CLOUDFLARE_CACHING_DEEP_DIVE.md).

---

## 1. Outbound API Calls (`cachedFetch`, `cachedFetchJson`, `createCachedApiClient`)

When your Remix loaders or actions call external HTTP APIs (partner registries, CMSs, Stripe, search backends, microservices), choose the strategy that matches the call's method, auth, and resilience requirements.

### A. Tiered client for public GETs and read-only POST queries

The tiered client combines concurrent reads in one request, then checks isolate memory, the Cache API, and R2 (`fetch/v1/<hash>.bin`). Each R2 object contains a length-prefixed metadata block and the original bytes. Set `storage: false` to skip durable reads and writes. A cached result can cover a `5xx`, `429`, or network failure within `staleIfErrorMs` unless it has been purged.

```ts
import { revalidateTag } from "remix-cloudflare-cache";
import { createCachedApiClient } from "remix-cloudflare-cache/fetch";

export const registryApi = createCachedApiClient({
  baseUrl: "https://api.registry-partner.example/v1",
  headers: {
    accept: "application/json",
  },
  strategy: "tiered",
  life: "hours", // revalidate: 3600s, expire: 86400s
  tags: ["partner:registry"],
  staleIfErrorMs: 24 * 60 * 60 * 1000, // serve cached body if upstream 5xx/429s
  staleOn429: true,
});

// The endpoint performs a read-only lookup. Never opt a mutation into caching.
export async function lookupCompanyRecord(code: string) {
  return registryApi.json<{ legalName: string; status: string }>(
    "/companies/lookup",
    {
      method: "POST",
      cachePost: true,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code }),
      // Propagates automatically into the enclosing HTML/API `Cache-Tag` header!
      tags: [`record:${code}`],
    }
  );
}

// Later, when a webhook or admin action refreshes a record:
export async function onRegistryWebhook(code: string) {
  await revalidateTag(`record:${code}`, { mode: "purge" });
}
```

> [!important] Identity and variants
> Requests with `Authorization`, `Cookie`, `Proxy-Authorization`, `CF-Access-JWT-Assertion` or `credentials: "include"` bypass storage and deduplication. Use `strategy: "no-store", dedupe: false` for custom credentials. See [[DYNAMIC_KEYING_AND_USER_RULES]] for scoped APIs. Default variants are `accept`, `accept-language`, `accept-encoding` and `content-type`. `keyHeaders` replaces this list. A custom `key` replaces the URL and body, so include any query or body differences in it. `createCachedApiClient` accepts absolute URLs only on its configured origin.
>
> **`decidePolicy`** runs only when filling or refreshing a bounded, eligible response. Hits reuse that decision. Use distinct keys if two clients apply different policies to the same URL. An explicit `life` or `ttlSec` caps freshness, and a later read cannot extend the stored lifetime. The status allowlist defaults to `[200]`; `5xx` and oversized responses bypass storage.
>
> **Origin deadlines:** `tiered` and `workers-cache-api` subtract `Age` from the allowed lifetime. Within each cache-control header, `s-maxage` overrides `max-age`. The shortest explicit limit across headers caps reuse, including stale fallback. A request with `max-age=0` or `Pragma: no-cache` goes directly to the origin.
>
> **Size guards:** request bodies larger than `maxBodyKeyBytes` (default 1 MiB) bypass keying; `ReadableStream` bodies are teed so the upstream fetch still receives the full payload. The tiered strategy returns `BYPASS` for responses larger than `maxResponseBytes` (default 10 MiB).

### B. Cloudflare Subrequest Edge Cache (`strategy: "cf-edge"`)

Best for **unauthenticated public `GET`/`HEAD` APIs** where you want Cloudflare's Zone Edge + Tiered Cache with **zero R2 operations**:

```ts
import { cachedFetchJson } from "remix-cloudflare-cache/cloudflare";

export async function fetchPublicExchangeRates() {
  return cachedFetchJson<{ rates: Record<string, number> }>(
    "https://rates.example/v6/latest/USD",
    {
      strategy: "cf-edge",
      // `cacheEverything: true` is added automatically whenever `cacheTtlByStatus` is set
      cf: {
        cacheTtlByStatus: {
          "200-299": 3600,
          "404": 60,
          "500-599": 0,
        },
      },
    }
  );
}
```

> Cloudflare controls storage for `cf-edge`. Reserve it for public resources. Custom `cf.cacheKey` requires an Enterprise plan.

### C. PoP-Local Workers Cache API (`strategy: "workers-cache-api"`)

Use this for public short-lived queries when per-PoP misses are acceptable and durable writes would add little value:

```ts
import { cachedFetchWithMeta } from "remix-cloudflare-cache/cloudflare";

const { response, cacheStatus, ageSec } = await cachedFetchWithMeta(
  "https://search.internal.example/query",
  {
    strategy: "workers-cache-api",
    cacheName: "search-proxy", // opens `caches.open("search-proxy")`
    method: "POST",
    cachePost: true,
    headers: {
      "content-type": "application/json",
    },
    body: JSON.stringify({ q }),
    ttlSec: 120,
  }
);
```

### D. Uncached Live API Call with Per-Request Deduplication (`strategy: "no-store"`)

Always hits the upstream across requests. Identical public reads can deduplicate within a render. The authenticated request below goes directly to the upstream on every call:

```ts
import { cachedFetchJson } from "remix-cloudflare-cache/cloudflare";

const liveBalance = await cachedFetchJson("https://api.stripe.com/v1/balance", {
  strategy: "no-store",
  headers: { authorization: `Bearer ${env.STRIPE_KEY}` },
});
```

---

## 2. Inbound Remix 3 API Endpoints (`ApiCache` Entrypoint & `publicApiRouter`)

Keep public machine endpoints (`/api/search`, `/badge/*.svg`, `/sitemap.xml`, `/robots.txt`, `/api/catalog`) **completely separate** from your HTML page cache (`PageCache`):

1. **Lean API Router (Skip HTML/Session Middleware)**: Mount stateless public endpoints on a dedicated Remix 3 sub-router so API requests never run `localeMiddleware`, `formData`, `session`, `loadUser`, or `render`:

   ```ts
   import { jsonResponse, withApiCache } from "remix-cloudflare-cache";
   import { createRouter } from "remix/router";

   export const publicApiRouter = createRouter({
     defaultHandler: () => new Response("Not Found", { status: 404 }),
     middleware: [logger(), surface()],
   });

   // Uncached liveness check (dispatched via `default` gateway -> private, no-store)
   publicApiRouter.get("/api/health", () =>
     jsonResponse(
       { ok: true, time: new Date().toISOString() },
       { noStore: true }
     )
   );

   // Edge-only high-cardinality search (Workers Cache only, zero R2 writes)
   publicApiRouter.get(
     "/api/search",
     withApiCache(
       async (ctx) => {
         const q = ctx.url.searchParams.get("q") ?? "";
         const items = await searchIndex(q);
         return Response.json({ q, items });
       },
       {
         browserMaxAgeSec: 60,
         edgeFreshSec: 60,
         edgeStaleSec: 300,
         tags: ["api:search"],
       }
     )
   );

   // Schema-versioned R2-backed endpoint (survives UI deploys under `api/v1/...`)
   publicApiRouter.get(
     "/api/catalog/:slug",
     withApiCache(
       async (ctx) => {
         const item = await loadCatalogItem(ctx.params.slug); // Layer 2 cachedLoader
         if (!item)
           return jsonResponse(
             { error: "Not found" },
             { status: 404, edgeFreshSec: 60 }
           );
         return Response.json(item);
       },
       {
         life: "hours",
         browserMaxAgeSec: 300,
         tags: (ctx) => ["api:catalog", `item:${ctx.params.slug}`],
         vary: ["Accept-Language"],
       }
     )
   );
   ```

2. **Dedicated `ApiCache` `WorkerEntrypoint` (`serveApiWithStore`)**:
   - Use `mode: "edge-only"` for high-cardinality query routes (`/api/search?q=...`) so arbitrary user keystrokes stay in Cloudflare Workers Cache without filling R2.
   - Use `mode: "edge-and-r2"` for low-cardinality outputs (`/badge/*.svg`, `/sitemap.xml`, `/robots.txt`, `/api/catalog/*`) so cold edge PoPs and post-UI-deploy requests read from `api/v1/...` in R2 with 0 DB queries.
   - Use `mode: "bypass"` (or classify as `"private"` in the gateway) for authenticated, cookie-dependent, or mutation APIs (`/api/compare`, `/api/verify`, `POST /api/*`).

---

## 3. Wiring Cloudflare Workers Cache (3-Entrypoint Architecture)

### A. Worker Configuration (`alchemy.run.ts` / `cloudflare.config.ts` / `wrangler.jsonc`)

Keep `default` **uncached** and enable Workers Cache only on your named entrypoints:

```ts
// alchemy.run.ts
const worker =
  yield *
  Cloudflare.Worker("MyWeb", {
    name: "my-web",
    main: "./worker.ts",
    cache: { enabled: false, crossVersionCache: false },
    entrypoints: {
      default: { cache: { enabled: false } },
      PageCache: { cache: { enabled: true } }, // HTML only
      ApiCache: { cache: { enabled: true } }, // Public JSON / SVG / XML only
    },
    assets: {
      directory: "./public",
      htmlHandling: "none",
      // Only shield internal prerender snapshots; keep JS/CSS/images free & direct!
      runWorkerFirst: ["/__prerender/*"],
    },
    env: {
      CACHE_BUCKET: cacheBucket,
      CF_VERSION_METADATA: Cloudflare.Workers.VersionMetadata(),
    },
  });
```

```ts
// cloudflare.config.ts (for `cf dev` / `cf build` — NEVER name an entrypoint `default` here)
export default defineConfig({
  worker: {
    name: "my-web",
    cache: { enabled: false, crossVersionCache: false },
    assets: { htmlHandling: "none", runWorkerFirst: ["/__prerender/*"] },
    exports: {
      PageCache: exports.worker({ cache: { enabled: true } }),
      ApiCache: exports.worker({ cache: { enabled: true } }),
    },
  },
});
```

### B. Worker Entrypoints & Gateway (`worker.ts`)

`serveHtmlWithStore` and `serveApiWithStore` bypass requests carrying cookies or authorization. For a public shell, resolve any locale or other public variant first, include it in `cacheKey`, then pass the request returned by `stripAuthHeadersForSharedEdge` to both the store and the renderer. Keep personalized data in a verified scoped route.

```ts
import { WorkerEntrypoint } from "cloudflare:workers";
import { runWithCacheContext } from "remix-cloudflare-cache";
import {
  createCloudflareRemixGateway,
  serveApiWithStore,
  serveHtmlWithStore,
} from "remix-cloudflare-cache/cloudflare";

export class PageCache extends WorkerEntrypoint<Env, Props> {
  override async fetch(request: Request): Promise<Response> {
    return runWithCacheContext(
      { execCtx: this.ctx, r2: this.env.CACHE_BUCKET },
      () =>
        serveHtmlWithStore(
          request,
          {
            cacheKey: buildHtmlCacheKey(request, this.ctx.props),
            variantPath: `${this.ctx.props.surface}/${this.ctx.props.locale}`,
            isPrerenderEligible: isStaticHtmlPath,
            policyFor: htmlPolicy,
            tagsFor: htmlTags,
            assets: this.env.ASSETS,
            bucket: this.env.CACHE_BUCKET,
            versionId: this.env.CF_VERSION_METADATA?.id,
            execCtx: this.ctx,
          },
          () => htmlRouter.fetch(request)
        )
    );
  }
  async purge(opts: CachePurgeOptions) {
    return this.ctx.cache?.purge(opts);
  }
  async invalidate(opts: CachePurgeOptions) {
    return this.ctx.cache?.invalidate(opts);
  }
}

export class ApiCache extends WorkerEntrypoint<Env, Props> {
  override async fetch(request: Request): Promise<Response> {
    return runWithCacheContext(
      { execCtx: this.ctx, r2: this.env.CACHE_BUCKET },
      () =>
        serveApiWithStore(
          request,
          {
            mode: isSearchRoute(request) ? "edge-only" : "edge-and-r2",
            cacheKey: buildApiCacheKey(request, this.ctx.props),
            apiVersion: "v1",
            policyFor: apiPolicy,
            tagsFor: apiTags,
            bucket: this.env.CACHE_BUCKET,
            execCtx: this.ctx,
          },
          () => publicApiRouter.fetch(request)
        )
    );
  }
  async purge(opts: CachePurgeOptions) {
    return this.ctx.cache?.purge(opts);
  }
  async invalidate(opts: CachePurgeOptions) {
    return this.ctx.cache?.invalidate(opts);
  }
}
```

---

## 4. Direct Primitives: Cloudflare Headers, Cache API & Static Assets

### A. Conflict-Free Cloudflare Cache Headers (`buildCloudflareCacheHeaders` & `CACHE_HEADER_PRESETS`)

Prevents the `s-maxage` + `stale-while-revalidate` bug, encodes `Cloudflare-CDN-Cache-Control > CDN-Cache-Control > Cache-Control`, strips `Vary: *`, and fails closed to `private, no-store` on `Set-Cookie` or 5xx responses:

```ts
import {
  buildCloudflareCacheHeaders,
  CACHE_HEADER_PRESETS,
  stampCacheHeaders,
} from "remix-cloudflare-cache/cloudflare";

// 1. Public HTML page: browser always revalidates; edge caches 1h + 24h SWR + 24h SIE
const htmlHeaders = buildCloudflareCacheHeaders(
  CACHE_HEADER_PRESETS.htmlPage({
    freshSec: 3600,
    staleSec: 86_400,
    staleIfErrorSec: 86_400,
    tags: ["products", "product:acme"],
  })
);
// -> Cache-Control: public, max-age=0, must-revalidate
// -> CDN-Cache-Control: public, max-age=3600, stale-while-revalidate=86400, stale-if-error=86400
// -> Cache-Tag: products,product:acme

// 2. Cloudflare-only edge TTL (not proxied to downstream CDNs)
const cfOnlyRes = stampCacheHeaders(
  Response.json(payload),
  CACHE_HEADER_PRESETS.publicApi({
    browserMaxAgeSec: 60,
    edgeFreshSec: 3600,
    edgeStaleSec: 86_400,
    edgeTarget: "cloudflare-only", // emits `Cloudflare-CDN-Cache-Control`
    vary: ["Accept-Language"],
  })
);
```

### B. Imperative Workers Cache API (`createWorkersCacheApiStore`)

Use a logical key that identifies the entire public representation. If the image depends on a request header such as `Accept`, include its value in the key and declare `keyHeaders: ["accept"]`. The store refuses unkeyed variants other than `Accept-Encoding`, `206`, `Vary: *`, cookie-setting responses and private or uncacheable directives.

```ts
import { createWorkersCacheApiStore } from "remix-cloudflare-cache/cloudflare";

const ogImageCache = createWorkersCacheApiStore({
  cacheName: "og-images",
  keyOrigin: "https://cache.myapp.invalid",
});

export async function handleOgImage(request: Request, slug: string) {
  const { response, hit } = await ogImageCache.matchOrFetch(
    `og:${slug}`,
    async () => renderSvgOrPng(slug),
    { maxAgeSec: 86_400 }
  );
  return response;
}
```

### C. Static Assets Cache (`serveStaticAsset` & `generateStaticHeadersFile`)

1. **Direct Static Assets (Free & Unlimited)** — generate `public/_headers` during your build:

   ```ts
   import { writeFile } from "node:fs/promises";

   import {
     DEFAULT_STATIC_HEADERS_RULES,
     generateStaticHeadersFile,
   } from "remix-cloudflare-cache/prerender";

   await writeFile(
     "public/_headers",
     generateStaticHeadersFile([
       ...DEFAULT_STATIC_HEADERS_RULES,
       {
         path: "/fonts/*",
         headers: { "Cache-Control": "public, max-age=31536000, immutable" },
       },
     ])
   );
   ```

2. **Worker-Gated Static Assets (`env.ASSETS.fetch()`)** — because Cloudflare skips `_headers` on Worker-gated fetches, stamp explicit policies via `serveStaticAsset()`:
   ```ts
   import {
     CACHE_HEADER_PRESETS,
     serveStaticAsset,
   } from "remix-cloudflare-cache/cloudflare";

   const staticHit = await serveStaticAsset(env.ASSETS, request, {
     assetPath: `/__prerender/${surface}/${locale}/guides.html`,
     fallbackContentType: "text/html; charset=utf-8",
     cache: CACHE_HEADER_PRESETS.htmlPage({
       freshSec: 604_800,
       staleSec: 2_592_000,
       staleIfErrorSec: 2_592_000,
       tags: ["guides"],
     }),
     storeHeaderName: "x-myapp-store",
     storeHeaderValue: "PRERENDER",
   });
   ```

---

## 5. Shared Data Loaders (`requestCache`, `cachedLoader`, `revalidateTag`)

HTML pages and API routes share the exact same Layer 1 and Layer 2 loaders:

```ts
import {
  cachedLoader,
  requestCache,
  revalidateTag,
} from "remix-cloudflare-cache";

// Layer 1: React-style per-request deduplication (resets every HTTP request)
export const getDb = requestCache((env: Env) => drizzle(env.DB));

// Layer 2: Next-style cross-request data cache (L1 Map -> L2 caches.default -> L3 R2)
export const loadPlacesIndex = cachedLoader(
  {
    name: "places-index",
    life: "hours",
    tags: ["places"],
  },
  async (db: Db) => {
    const rows = await db.select().from(places);
    return new Map(rows.map((r) => [r.slug, r])); // Maps, Sets, Dates preserved losslessly!
  }
);

// Layer 2 private scope: deduplicates per request, NEVER written to L1/L2/L3
export const loadCurrentOrg = cachedLoader(
  {
    name: "current-org",
    key: (_db: Db, userId: string) => userId,
    scope: "private",
  },
  async (db: Db, userId: string) => fetchOrgForUser(db, userId)
);

// Mutation invalidation:
// - Routine edit -> mode: "invalidate" (SWR; zero latency spike)
// - Delete / compliance takedown -> mode: "purge" (hard immediate expiry)
export async function onEntityDeleted(slug: string) {
  await revalidateTag([`co:${slug}`, "co", "seo"], {
    mode: "purge",
    // Optionally narrow edge invalidation to save Workers Cache's 5 req/min budget:
    // targets: ["html", "api"],
  });
}
```

### Staying Safely Under Workers Cache's 5 req/min Purge Cap

- Batch all affected tags for one mutation into **one** `revalidateTag([...tags])` call (up to 100 tags per request).
- Avoid calling `revalidateTag()` in loops during bulk imports—collect unique tags into a `Set` and call `revalidateTag([...tags])` once at the end.
- Use `targets: ["api"]` or `targets: ["html"]` when a mutation only affects one surface.
- Remember: even if Cloudflare's edge purge rate-limits a spike, `revalidateTag()` has already updated `tags/v1/<tag>.json` in R2 and never fails the user's mutation.
