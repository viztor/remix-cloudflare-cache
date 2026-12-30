---
tags: [remix-cloudflare-cache, moc]
status: note
---

# `remix-cloudflare-cache`

Cache Remix 3 responses, rendered HTML fragments, data loaders and outbound HTTP requests on Cloudflare Workers. The data and HTTP helpers also run on Node.

Start with the [cache strategy and layer specification](./docs/CACHE_STRATEGY.md) for dispatch order, sharing scopes, storage defaults, invalidation and measured costs. The component and static delivery features described here are in the `0.5.0-rc.0` checkout. To try them before publication, use the packed checkout described in [[BUILD_AND_DEPLOY]].

## Install and run

Install the compiled ESM package and TypeScript declarations from npm:

```sh
npm install remix-cloudflare-cache
# or
pnpm add remix-cloudflare-cache
```

> [!important] Migrating from the 0.3.0 GitHub archive
> Replace the old dependency and change the import prefix from `remix-cache` to `remix-cloudflare-cache`. For example, `remix-cache/cloudflare` becomes `remix-cloudflare-cache/cloudflare`. The npm package named `remix-cache` is a different project.

Use Node 22.18+ or a Workers runtime with `node:async_hooks` enabled for server code. No runtime dependencies are required for data and HTTP caching. Install Remix 3 for the router and `remix-cloudflare-cache/navigation`. Browser code should import `remix-cloudflare-cache/client`.

```ts
import { runWithCacheContext } from "remix-cloudflare-cache";
import { cachedLoader } from "remix-cloudflare-cache/data";

const catalog = new Map([["A1", "Canvas"]]);
const getItem = cachedLoader(
  { name: "catalog", life: "minutes", tags: (sku: string) => [`item:${sku}`] },
  async (sku: string) => catalog.get(sku) ?? null
);

export function handle(request: Request) {
  return runWithCacheContext(
    { isolated: true, sharedCache: false },
    async () => {
      const sku = new URL(request.url).searchParams.get("sku") ?? "A1";
      return Response.json(await getItem(sku));
    }
  );
}
```

Create the loader once and enter a fresh context per incoming request. On Workers, pass `{ isolated: true, execCtx: ctx, sharedCache: caches.default, r2: env.CACHE }` to enable both backing tiers and attach background writes to `waitUntil`. A plain Fetch handler owns its response headers; use `remixCache()` and `cache()` to apply collected tags and lifetime to Remix responses.

> [!important] Upgrading from 0.2
> Loader arguments now participate in the default key. Supply `key` for database handles and include every dimension that affects a public result. Unsupported arguments bypass storage. `cached()` and HTTP keys changed, so expect cold fills. Old `fetch/<version>/*.json` objects can expire under your existing lifecycle policy. POST requires `cachePost: true` on read-only queries. Public `cache()` routes bypass cookie-bearing requests by default. See [[CHANGELOG]].

## Choosing a cache

| Use case | Starting point | Cost and scope |
| --- | --- | --- |
| Repeated session reads | `requestCache(fn)` or `cachedLoader({ scope: "private", ... }, fn)` | Request memory only. Private loaders also prevent a shared outer render. |
| Repeated public markup | `cachedComponent({ name, scope: "public" }, render)` | Build and props partition the rendered string. L1 and available L2; opt into R2. |
| Saved count or tenant panel | `cachedComponent` or `cachedLoader` with `scope: "user"` or `"tenant"` | Verified partition, L1 by default, optional PoP copy. The enclosing page stays private. |
| Invariant public HTML | `prerenderStaticRoutes({ directAssets: { paths, config }, ... })` | Exact `200` rewrites bypass Worker code, including auth and SWR. Use only for paths that always serve one public document. |
| Public catalog or computed data | `cachedLoader` or `cached` with `l2: false, storage: false` | Bounded process memory. Each cold isolate loads its own copy. |
| Prerendered HTML | `storage: "prerender-and-r2"` | Immutable by default. Set `prerenderStrategy: "swr"` to prefer regenerated HTML in R2. |
| Public upstream API | `cachedFetch` from `remix-cloudflare-cache/fetch` | Defaults to tiered reads. Set `storage: false` for high-cardinality or short-lived responses. |
| Local shared HTTP query | `strategy: "workers-cache-api"` | One PoP; no durable copy. Supply a key that covers all variants. |
| Authenticated API responses | `serveScopedApiWithStore` after identity verification | Partitioned by verified scope. See [[DYNAMIC_KEYING_AND_USER_RULES]]. |

For documents that need redirects, session checks or variants, give `createCloudflareRemixApp` your build inventory. A single `prerender-and-r2` rule can cover both prebuilt pages and dynamic slugs:

```ts
staticDelivery: {
  prerenderPaths: new Set(["/catalog", "/zh/catalog"]),
  assetOnlyPrefixes: ["/assets/", "/fonts/"],
},
```

With `getAssets` configured, the gateway handles listed public documents in place. Other slugs keep the cached entrypoint and skip the file lookup. A missing file in a reserved directory returns 404 before rendering. See [example 05](./examples/05-static-assets-and-prerender.ts) and the [static delivery and cost guide](./docs/STATIC_DELIVERY_AND_COST.md) for route overrides, the packed workerd test, the offline calculator (`pnpm run cost`) and the D1 budget check (`pnpm run cost:d1`).

**Measured operation budget** (`test/portable-cache.test.ts`, in-memory counters, untagged data, both backing tiers enabled):

| Workload | Origin loads | Cache API matches / writes | Durable gets / puts |
| --- | --: | --: | --: |
| 32 concurrent cold reads in one request | 1 | 1 / 1 | 1 / 1 |
| Next 100 reads in separate requests on a warm isolate | 0 | 0 / 0 | 0 / 0 |
| One forced refresh without hash comparison | 1 | 0 / 1 | 0 / 1 |

These counts describe calls to adapters, not production latency or a billing estimate. Two concurrent cold Worker requests may each load the same key: live I/O stays with the request that started it. Tagged entries can incur a snapshot read and, for a missing snapshot, a list or per-tag fallback. By default, other isolates can reuse tag checks for 15 seconds. Use distinct buckets or version prefixes for independent applications sharing infrastructure; `namespace` alone does not partition R2 paths. Treat shared in-memory values as immutable.

The binary HTTP test stores a 65,536-byte body with less than 512 bytes of R2 envelope overhead, including Unicode tags. For large or rarely repeated responses, use `maxResponseBytes` to limit tiered buffering. Reuse the same adapter objects across requests to keep their in-memory partitions warm.

### Reuse a component on a private page

```ts
import { cachedComponent, getVerifiedScope } from "remix-cloudflare-cache";
import { createElement } from "remix/component";
import { renderToString } from "remix/component/server";

const saved = cachedComponent(
  { name: "saved-count", scope: "user", life: { revalidate: 30, expire: 30 } },
  async () => {
    const user = getVerifiedScope();
    if (user?.scope !== "user") throw new Error("Sign in required");
    const count = await readSavedCount(user.id);
    return renderToString(createElement("strong", {}, `Saved: ${count}`));
  }
);
```

Verify the session before calling `saved()` on every request, including hits. Use `scope: "user", storage: "private"` with `resolveScope` on the route to bind the identity while rendering the page live. Missing verification skips caching and runs the callback. Rotate the epoch after writes. A public component renders without ambient identity; pass all public variants as arguments. Keep request-specific tokens and nonces outside reusable HTML.

See [example 15](./examples/15-component-cache.ts) for the complete handler, two users, a shared public heading and a mutation. Run `node examples/15-component-cache.ts` in the checkout.

### Stale-while-revalidate for HTML

For a catalog that changes between deploys, add this rule to `createCloudflareRemixApp`:

```ts
{
  name: "catalog",
  match: "/catalog",
  kind: "html",
  storage: "prerender-and-r2",
  prerenderStrategy: "swr",
  life: { revalidate: 60, expire: 3600 },
  tags: ["catalog"],
}
```

The snapshot is fresh for 60 seconds from build time. From 60 seconds to one hour, a GET can serve that file while one background render per isolate writes to R2. Subsequent reads prefer R2. At one hour the store waits for a live render if it still has only the build file. Supply `getAssets`, `getBucket` and a stable snapshot timestamp. See [[BUILD_AND_DEPLOY#Choosing when to refresh a snapshot]].

For a route without a build file, `storage: "r2"` and the same `life` already enable SWR. Set `expire` equal to `revalidate` to skip the stale window. Use `policy` instead of `life` to set `staleIfErrorSec` separately.

## Developing the package

For development use Node 22.19+, 24.11+ or 26+ and pnpm 12. Run `pnpm install --frozen-lockfile` from the repository root. Vite+ and Miniflare are development dependencies.

```sh
pnpm run check       # vp check: formatting and lint
pnpm run typecheck   # vp lint --type-check, including tests and examples
pnpm test            # vp test run, including the offline install test
pnpm run build       # vp pack: ESM and declarations in dist/
pnpm run docs:check  # verify the generated API reference and links
```

For a focused run, use `pnpm exec vp test run test/portable-cache.test.ts`. `pnpm pack` runs the Vite+ build before creating the installable tarball. See [[BUILD_AND_DEPLOY]] and [[API_REFERENCE]].

## Package Subpaths

| Import Specifier | Purpose |
| --- | --- |
| `remix-cloudflare-cache/data` | `cachedComponent`, `cachedLoader`, `cached`, `readDataCache`, key invalidation and memory stats |
| `remix-cloudflare-cache/fetch` | `cachedFetch`, `cachedFetchWithMeta`, `cachedFetchJson` and `createCachedApiClient` |
| `remix-cloudflare-cache` | Runtime-agnostic Remix 3 core (`requestCache`, `cacheSignal`, `cached`, `cachedLoader`, `noStore`, `remixCache`, `cache`, `createCacheContext`, `runWithCacheRuntime`, `markCacheStreamError`, `createFrameCacheKey`, `createFrameSeed`, `seedFrameData`, `resolveFrameData`, `prefetchFrames`, `createCookieEpochManager`, `createCloudflareZonePurgeAdapter`, `createWorkersCachePurgeAdapter`, `ByteBoundedLruCache`, `SingleflightGroup`, `installScopedFetchGate`, `cacheTag`, `cacheLife`, `createServerAction`, `updateTag`, `revalidateTag`, `revalidatePath`, `refresh`, `defineCacheRules`, `getVerifiedScope`, `buildScopeEdgeTag`, `rotateUserCacheEpoch`, `createSignedUserEpoch`, `verifySignedUserEpoch`, `readVerifiedUserEpochOrNull`, `invalidateScope`, `jsonResponse`, `withApiCache`, `withCorsApiCache`, `withConditionalEtag`, `createIsolateLruCache`) |
| `remix-cloudflare-cache/cloudflare` | Cloudflare Workers 11-mechanism runtime adapter (`createCloudflareRemixApp`, `createRemixCacheMiddleware`, `remixCache`, `cache`, `createCacheContext`, `runWithCacheRuntime`, `markCacheStreamError`, `noStore`, `createFrameCacheKey`, `createFrameSeed`, `seedFrameData`, `resolveFrameData`, `prefetchFrames`, `createCookieEpochManager`, `createCloudflareZonePurgeAdapter`, `createWorkersCachePurgeAdapter`, `ByteBoundedLruCache`, `SingleflightGroup`, `installScopedFetchGate`, `createEdgeFrameResolver`, `createCloudflareEntrypoints`, `createEntrypointResolvers`, `enforceFailClosedEdgeHeaders`, `createCloudflareRemixGateway`, `buildCanonicalCacheUrl`, `detectRemixRepresentation`, `readRemixFrameTarget`, `stripAuthHeadersForSharedEdge`, `servePprHtml`, `createCacheDiagnosticsHandler`, `serveHtmlWithStore`, `serveApiWithStore`, `serveScopedApiWithStore`, `cachedFetch`, `createCachedApiClient`, `buildCloudflareCacheHeaders`, `createWorkersCacheApiStore`, `serveStaticAsset`, `createKvTieredCache`, `openD1ReadSession`, `buildAiGatewayHeaders`, `createServiceBindingClient`, `createCachedRpcMethod`) |
| `remix-cloudflare-cache/cloudflare/config` | Schema-verified config builders (`resolveCloudflareCacheConfig`, `createCfCacheConfig`, `createWranglerCacheConfig`) enforcing top-level `cache: { enabled: false, crossVersionCache: true }`, 2-lane `EdgeCache` default (3-lane `PageCache`/`DataCache` opt-in), `REMIX_CACHE_ENV` preview isolation, and Static Assets `runWorkerFirst: false` / `["/__prerender/*"]` |
| `remix-cloudflare-cache/alchemy` | Optional Alchemy (`@alchemy.run/cloudflare`) deploy & Vite adapter (`withAlchemyRemixCache`, `createAlchemyRemixSite`, `createAlchemyRemixWorker`, `createAlchemyCacheBucketProps`, `remixCacheAlchemyVite`, `alchemyPitlaneManifestPlugin`) — kept out of `remix-cloudflare-cache/vite` so regular Vite/`cf` users never load Alchemy code |
| `remix-cloudflare-cache/cf` | Deploy & local-dev adapter for Cloudflare's `cf` CLI (`defineCfRemixCacheConfig`, `withCfRemixCache`) — drop-in wrapper for `cloudflare.config.ts` with automatic `({ isPreview, mode })` preview cache isolation |
| `remix-cloudflare-cache/client` | Browser-safe (zero `node:*` imports) Pattern B static `<Frame>` helpers (`buildStaticFrameUrl`, `createStaticFrameResolver`, `createStaticFramePrefetch`) for asset-first CDN `/_frames/<target>/*` switching with 100% vanilla `<a>` markup |
| `remix-cloudflare-cache/build` | Bundler-agnostic build & contract helpers (zero Vite dependency): `verifyWorkerModuleExports`, `auditWorkerBundleExports`, `auditClientEntries`, `auditStaticAssetsBudget`, `precompileRemixAssets` (for no-Vite `remix/assets`), and `prerenderStaticRoutes` |
| `remix-cloudflare-cache/vite` | Thin optional Vite plugin (`remixCacheVite`) for `cf dev`/`cf build` and `@cloudflare/vite-plugin`: AST `writeBundle` entrypoint gate, dev-mode client hydration watch, optional virtual Worker entry, and post-bundle / post-`buildApp` prerender |
| `remix-cloudflare-cache/i18n` | Optional zero-dependency Remix 3 route i18n helper (`createI18nRouter`) plugging directly into `defineCacheRules`, `revalidatePath`, `hreflang`, and `prerenderStaticRoutes` |
| `remix-cloudflare-cache/navigation` | Optional zero-client-JS `<Link>` and `<Form>` helpers directly over vanilla `remix/routes` (`Route` objects or plain URL strings) with sensible `data-rmx-*` defaults, `_method` overrides, and GET query-to-hidden-input safety |
| `remix-cloudflare-cache/prerender` | Build-time Tier 1 static HTML prerender runner (`prerenderStaticRoutes`), Cloudflare static-asset budget guard (`auditStaticAssetsBudget`), and `public/_headers` generator (`generateStaticHeadersFile`) |
| `remix-cloudflare-cache/testing` | Zero-dependency in-memory Cloudflare test doubles (`createMockWorkerEntrypointBase`, `createMockWorkersCacheRuntime`, `createMockR2Bucket`, `createMockCacheApi`, `createMockKvNamespace`, `createMockAssets`, `createMockD1Database`, `createMockEdgeInvalidators`, `createWaitUntilCollector`) |

## Modularity, `false`-Disable Toggles & Custom Adapters

Every tier and sub-module in `remix-cloudflare-cache` is backed by a zero-dependency structural interface and can be independently disabled (`false`) or replaced with a custom adapter—without falling back to ambient globals like `globalThis.caches.default` or inherited context bindings.

| Sub-Module | Entry Surfaces | Strict Disable Toggle | Custom Adapter / Structural Contract |
| --- | --- | --- | --- |
| **Master Kill-Switch** | `remixCache`, `createCloudflareRemixApp`, `defineCacheRules`, `serveHtmlWithStore`, `serveApiWithStore`, `serveScopedApiWithStore`, `cachedFetch`, `createCachedApiClient` | `enabled: false` (fails closed with `Cache-Control: private, no-store` + `BYPASS`) | — |
| **L1 Isolate Memory** | `remixCache({ l1 })`, `cachedLoader({ l1 })`, `cachedFetch({ l1 })`, `createCloudflareRemixApp({ isolateCache })` | `l1: false` / `isolateCache: false` | `L1CacheAdapter` (`ByteBoundedLruCache` over raw `Uint8Array` `SharedCacheRecord` payloads) |
| **L2 PoP / Shared Cache API** | `remixCache({ l2 })`, `runWithCacheContext({ sharedCache })`, `createWorkersCacheApiStore({ cache })`, `serveScopedApiWithStore({ l2 })`, `cachedFetch({ l2 })` | `l2: false` / `sharedCache: false` / `cache: false` (never touches `globalThis.caches`) | `SharedCacheLike` (`{ match, put, delete? }`) + optional `L2PurgeAdapter` |
| **L3 Durable Store / R2 ISR** | `remixCache({ storage })`, `cache({ storage })`, `createCloudflareRemixApp({ r2 })`, `serveHtmlWithStore` / `serveApiWithStore` / `serveScopedApiWithStore` / `cachedFetch` (`{ storage }`) | `storage: false` / `r2: false` / `bucket: false` (overrides active `ctx.r2`) | `CacheStorageAdapter` (`createR2CacheStorage` or FS/S3/Redis) or structural `R2BucketLike` |
| **Tier 1 Static Assets** | `createCloudflareRemixApp({ staticAssets })`, `serveHtmlWithStore({ assets })` | `staticAssets: false` / `assets: false` | `AssetFetcherLike` (`{ fetch(request): Promise<Response> }`) |
| **EdgeCache RPC Lanes** | `createCloudflareRemixApp({ edgeCache })`, `createCloudflareRemixGateway({ edgeCache })` | `edgeCache: false` | `EdgeInvalidatorMap` + custom `resolveHtmlEntrypoint` / `resolveApiEntrypoint` |
| **In-Flight Coalescing** | `remixCache({ coalesce })`, `serveScopedApiWithStore({ coalesce })`, `cachedFetch({ dedupe })` | `coalesce: false` / `dedupe: false` | `SingleflightAdapter` (default: self-healing `SingleflightGroup`) |
| **Invalidation Fence** | `remixCache({ fence })` | `fence: false` | `InvalidationFenceAdapter` (default: `InvalidationFence`) |
| **O(1) Tag Manifest & Snapshot** | `createCloudflareRemixApp({ tagManifest })`, `runWithCacheContext({ tagManifest })`, `serveHtmlWithStore` / `serveApiWithStore` / `serveScopedApiWithStore` / `cachedFetch` (`{ tagManifest }`) | `tagManifest: false` or `{ enabled: false, snapshot: false }` | `StoreTagManifestInput` (`TagManifestStore` with `{ get, put }` or `{ enabled: true, store }`); per-tag markers remain authoritative and cold isolates fall back to them when the snapshot is absent |

**Hardening invariants**

- `isolateCache` only micro-caches `privateOutward` responses when a gateway-verified `cohort` or `verifiedScope` is folded into the cache key; unscoped private responses bypass L1.
- `cachedFetch` bypasses requests carrying `Authorization` or `Cookie` even with a custom key. `keyHeaders` replaces the default variant list. The `tiered` and `workers-cache-api` strategies reject wildcard and unkeyed `Vary` responses. Native `cf-edge` caching is controlled by Cloudflare.
- `createCloudflareEntrypoints()` dispatches `priv` / `seg` lanes by `__remixCacheRep`, so scoped-edge/segment HTML reaches `handleHtml` rather than `handleData`.
- `serveHtmlWithStore` and `serveApiWithStore` skip direct requests carrying cookies or authorization. Only send a credential-free request to the public store and renderer after resolving public variants. For service bindings, use a distinct `origin` per service or a unique key per call.
- For a Remix shell whose content is identical across sessions, `cache({ ttl: 60, allowPublicCookies: true })` lets signed-in visitors share it. The handler still receives cookies. Include any negotiated locale in the key through `remixCache({ i18n })` and keep personal data in a private route. Authorization headers always bypass public route caching.
- `cache()` tracks the original render time for invalidation and the insertion time for PoP freshness. Durable artifacts can outlive PoP entries, subject to nested `cacheLife` limits. Scoped responses include `Vary: Cookie, Authorization`.
- Non-production `cacheEnv` (`REMIX_CACHE_ENV`, e.g. `"preview"`) is folded into R2/L2 version segments for API, data, fetch, scoped, HTML, storage, and tag-manifest keys so preview/staging deploys never overwrite production cache objects.
- `jsonResponse` / `cachedApiResponse` / `stampCacheHeaders` fail closed on `5xx`, stripping public cache headers and `cache-tag`.
- The tiered HTTP cache preserves oversized stream bodies on `BYPASS` and limits response capture to `maxResponseBytes` (default 10 MiB).

### Tree-Shakeable Leaf Modules

Core primitives are decomposed into focused, zero-side-effect leaf modules (`"sideEffects": false`):

- **Runtime-agnostic (`remix-cloudflare-cache`)**: `crypto.ts` (SHA-256, HMAC-SHA256, timing-safe byte compare), `url-match.ts` (Unicode/CJK path & query canonicalization), `cookie-epoch.ts`, `keying.ts`, `l1-lru.ts`, `singleflight.ts`, `fence.ts`, `rules.ts` (pure rule compiler with zero R2 or Cache API imports), `tag-manifest.ts`, `data-cache.ts`, and `remix-middleware.ts`.
- **Cloudflare Workers (`remix-cloudflare-cache/cloudflare`)**: `r2-store-utils.ts`, `html-store.ts`, `api-store.ts`, `scoped-store.ts`, `workers-cache-api.ts`, `fetch-cache.ts`, `gateway.ts`, and `cloudflare-app.ts`.

## Documentation

- **[Cache strategy and correctness contract](./docs/CACHE_STRATEGY.md)** — Which layer owns each result, its key and lifetime, and what happens on a miss, mutation or failure.
- **[Next.js 16 + React 19 Semantics, Server Actions & Optional i18n](./docs/NEXTJS_REACT_SEMANTICS_AND_I18N.md)** — Deep source-level breakdown of React 19 `cache()` + `cacheSignal()`, Next.js 16 minimum-wins `cacheLife()` propagation, detached SWR observation scopes, `updateTag()` vs `revalidateTag()` vs `revalidatePath()` vs `refresh()`, action-boundary edge batching, and why `remix-cloudflare-cache/i18n` + Paraglide JS fits Remix 3 better than `remix-i18next`.
- **[Cloudflare Caching Deep Dive (All 11 Mechanisms)](./docs/CLOUDFLARE_CACHING_DEEP_DIVE.md)** — Authoritative comparison of **all 11 Cloudflare Workers caching & read-acceleration mechanisms** across 4 architectural layers: Edge HTTP, Isolate & KV State (including KV Instant), Database & Storage (Hyperdrive, D1 Read Replicas `withSession`, R2 + Smart Tiered Cache), and AI Inference (AI Gateway & Workers AI prompt-prefix cache).
- **[Dynamic Page Keying & Per-User Cache Rules](./docs/DYNAMIC_KEYING_AND_USER_RULES.md)** — Parameterized route matching (`/co/:slug`, `/badge/:slug.svg`, `/places/*path`), Unicode/CJK normalization, query allowlists, bounded SHA-256 overflow keys, declarative `defineCacheRules()`, and HMAC-hashed **per-user / per-tenant / per-segment** API caching with O(1) `invalidateScope()`.
- **[Platform Interaction & Multi-Service Mesh](./docs/PLATFORM_INTERACTION.md)** — Connecting static HTML frontends with live/per-user Data APIs, calling external & sibling Cloudflare Workers (Service Bindings vs RPC), exposing cache-safe CORS + `ETag`/304 APIs to external consumers, zero-compute shared storage planes, and HMAC-signed cross-service invalidation relays.
- **[API Calls & Endpoints Cookbook](./docs/API_CALLS_AND_ENDPOINTS.md)** — Runnable TypeScript patterns for **outbound API calls** (`cachedFetch`, `createCachedApiClient`), **inbound Remix API routes** (`ApiCache`, `withApiCache`, `jsonResponse`), **Workers Cache**, **Cache API**, **Static Assets**, and **O(1) tag invalidation**.
- **[Build, Prerender & Deploy Guide](./docs/BUILD_AND_DEPLOY.md)** — Build pipeline order, `public/_headers`, Tier 1 prerendering, two-path Alchemy (`remix-cloudflare-cache/alchemy`) + `cf` CLI (`remix-cloudflare-cache/cf`) adapters, static-asset billing rules, and post-deploy verification.
- **[Architectural Decisions, Evaluated Solutions & Setbacks Log](./docs/ARCHITECTURAL_DECISIONS.md)** — Durable ADRs (`ADR-01`–`ADR-10`), rejected alternatives, Cloudflare cache namespace boundaries (Zone Purge vs Workers Caching vs R2 `tag-manifest`), and verified runtime/bundler setbacks.
- **[Changelog](./CHANGELOG.md)** — Chronological record of all `remix-cloudflare-cache` milestones and API changes.
- **[Generated API Reference](./docs/API_REFERENCE.md)** — Symbol index across all 14 entrypoints (`pnpm run docs:build`).

## Runnable Examples

The package tests exercise the [examples](./examples/) and type-check copies against the packed public API:

- [01-cloudflare-worker-full.ts](./examples/01-cloudflare-worker-full.ts) — Full 3-entrypoint Worker (`PageCache` HTML + `DataCache` + Per-User API + `revalidateTag`)
- [02-dynamic-pages-and-rules.ts](./examples/02-dynamic-pages-and-rules.ts) — Dynamic CJK/locale page keying, directory query allowlists, and bounded overflow R2 keys
- [03-per-user-and-tenant-api-cache.ts](./examples/03-per-user-and-tenant-api-cache.ts) — Per-user, per-tenant (with authz), and per-segment scoped API caching + `invalidateScope()`
- [04-outbound-api-calls.ts](./examples/04-outbound-api-calls.ts) — All four `cachedFetch` strategies (`tiered`, `cf-edge`, `workers-cache-api`, `no-store`)
- [05-static-assets-and-prerender.ts](./examples/05-static-assets-and-prerender.ts) — Serve invariant pages directly with `200` rewrites, generate `_headers` and keep other snapshots behind the Worker.
- [06-platform-caches-kv-d1-ai.ts](./examples/06-platform-caches-kv-d1-ai.ts) — Isolate LRU, Workers KV / KV Instant, D1 Read Replicas (`withSession` + bookmarks), and AI Gateway / Workers AI headers
- [07-platform-interaction-mesh.ts](./examples/07-platform-interaction-mesh.ts) — Producer Data API (`withCorsApiCache` + `ETag`/304) + Cached Workers RPC + Sibling Service Binding Client + HMAC cross-service purge relay
- [08-server-actions-revalidate-path-i18n.ts](./examples/08-server-actions-revalidate-path-i18n.ts) — `createCloudflareRemixApp` + `createI18nRouter` + `createServerAction` (`updateTag`, canonical vs single-locale `revalidatePath`, `refresh()`, minimum-wins `cacheLife`, and `createCacheDiagnosticsHandler`)
- [09-zero-boilerplate-entrypoints-and-dual-deploy.ts](./examples/09-zero-boilerplate-entrypoints-and-dual-deploy.ts) — Shared `CACHE_CONFIG` → `cf-cli` + Wrangler adapters + 2-line `export const { EdgeCache } = app.createEntrypoints(WorkerEntrypoint)` + `crossVersionCache: true` + `ctx.props` UI/API isolation + `verifyWorkerModuleExports`
- [10-remix-frames-and-ppr-streaming.ts](./examples/10-remix-frames-and-ppr-streaming.ts) — Remix 3 `<Frame>` dynamic islands (`kind: "frame"` with dedicated `/frames/*` URLs + auto `X-Robots-Tag: noindex`) and single-HTTP-response edge-spliced PPR (`servePprHtml`)
- [11-no-vite-remix-assets-precompile.ts](./examples/11-no-vite-remix-assets-precompile.ts) — Pure no-Vite Remix 3 build (`precompileRemixAssets` for Oxc `remix/assets` + `prerenderStaticRoutes` + `_headers`)
- [12-remix-render-middleware-and-tenant-epoch.ts](./examples/12-remix-render-middleware-and-tenant-epoch.ts) — Index-0 `createRemixCacheMiddleware()` before Remix 3 `render()`, expiring Cookie-Epoch with zero-`"0"` downgrade, SQLite `TenantEpochDO` (`createTenantEpochDurableObject` + `createTenantEpochClient`), and hybrid multi-device webhook purge (`buildScopeEdgeTag`)
- [13-cloudflare-cost.ts](./examples/13-cloudflare-cost.ts) — Estimate monthly costs offline with `pnpm run cost` or check a usage file against `MAX_COST_USD`.
- [14-d1-usage.ts](./examples/14-d1-usage.ts) — Check shared D1 allowances from a billing-period export or run `MAX_D1_ROWS_WRITTEN=1000000 pnpm run cost:d1 --recent` for a five-minute spike check.

## Integration patterns

These excerpts assume your application's database, router, bindings and render functions.

```ts
import {
  cachedLoader,
  createServerAction,
  getVerifiedScope,
  jsonResponse,
  requestCache,
  revalidatePath,
  updateTag,
  withApiCache,
} from "remix-cloudflare-cache";
import {
  createCachedApiClient,
  createCloudflareRemixApp,
} from "remix-cloudflare-cache/cloudflare";
import { createI18nRouter } from "remix-cloudflare-cache/i18n";

// 1. Optional lightweight route i18n (pairs cleanly with Paraglide JS messages)
export const i18n = createI18nRouter({
  locales: ["en", "zh"] as const,
  defaultLocale: "en",
  strategy: "prefix-except-default",
});

// 2. Per-request memoization (React 19 cache() semantics)
export const getDb = requestCache((env: Env) => createDb(env.DB));

// 3. Shared Next.js 16 data loader (L1 -> L2 caches.default -> L3 R2 + Cache-Tag & minimum-wins cacheLife propagation)
export const loadCompany = cachedLoader(
  {
    name: "company",
    key: (slug: string) => slug,
    life: "hours",
    tags: (slug: string) => [`co:${slug}`],
  },
  async (slug: string, db: Db) => db.query.companies.findFirst({ where: slug })
);

// 4. Server Action with read-your-own-writes + batched edge purge + O(1) multi-locale revalidatePath
export const updateCompanyAction = createServerAction(
  async ({ slug, name, db }: { slug: string; name: string; db: Db }) => {
    await db.updateCompany(slug, name);
    await updateTag(`co:${slug}`); // Immediate hard expire + same-request RYW
    await revalidatePath(`/co/${slug}`); // O(1) invalidates /co/<slug> AND /zh/co/<slug> in 1 tag!
    return jsonResponse({ ok: true });
  }
);

// 5. Remix 3 `render()` middleware caching (index 0 before `render()`):
//    Intercepts full documents, internal SSR `<Frame>` subrequests, and browser frame reloads
//    with `X-Remix-Target` isolation, `X-Remix-Top-Frame-Src` stripping, zero-"0" expiring
//    Cookie-Epoch RYOW, and POST -> `context.render()` ALS epoch propagation!
const router = createRouter({
  middleware: [app.createCacheMiddleware({ resolveUser }), render()],
});
// Or wire directly into manual `renderToStream`:
const stream = renderToStream(element, {
  resolveFrame: app.createFrameResolver(request),
});
// Inside a `storage: "scoped-edge"` or cached `<Frame>` loader, read the gateway-verified caller:
const caller = getVerifiedScope(); // { scope: "user", id, epoch, scopeKey, edgeTag }

// 6. Outbound public partner API with 24h stale-if-error
export const partnerApi = createCachedApiClient({
  baseUrl: "https://api.partner.example/v1",
  headers: { accept: "application/json" },
  strategy: "tiered",
  life: "hours",
  tags: ["partner"],
});
```
