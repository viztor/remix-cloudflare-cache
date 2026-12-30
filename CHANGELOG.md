---
tags: [remix-cloudflare-cache, changelog]
status: note
---

# Changelog

See [architectural decisions](./docs/ARCHITECTURAL_DECISIONS.md) for the rationale behind these changes.

## 0.5.2

### Patch Changes

- 8388d99: Fix README rendering, documentation links and integration snippet

## 0.5.1

### Patch Changes

- 1866852: Fix cache privacy, path invalidation, frame dispatch, static file guards and release validation

## 0.5.0

Stable release of the component caching, static delivery and redirect-safety work tested in the `0.5.0-rc` releases.

### Added

- Scoped component caching with `cachedComponent` and `cachedLoader`, shared value tiers for rendered fragments and loaders, and isolated authenticated frames.
- Static delivery policies through `staticDelivery`: asset-first prerendered documents, immutable and SWR storage strategies, and guarded stale snapshot refreshes through R2.
- Cost estimation and D1 usage helpers for comparing direct assets, gateway requests and cached loopbacks.
- Automated npm publication with provenance and GitHub Releases through the Release workflow.

### Fixed

- Fixed redirect loops in cached HTML, API, middleware and frame requests. Worker entrypoints now stop at the first response instead of following `Location` with the source URL's `cf.cacheKey`. Applications can remove their manual redirect wrappers after upgrading.

## 0.5.0-rc.2

- Updated package metadata and documentation links for the renamed `viztor/remix-cloudflare-cache` repository.
- Added automated npm publication and GitHub Releases through the Release workflow.

## 0.5.0-rc.1

### Added

- Scoped component caching with `cachedComponent` and `cachedLoader`, shared value tiers for rendered fragments and loaders, and isolated authenticated frames.
- Static delivery policies through `staticDelivery`: asset-first prerendered documents, immutable and SWR storage strategies, and guarded stale snapshot refreshes through R2.
- Cost estimation and D1 usage helpers for comparing direct assets, gateway requests and cached loopbacks.

### Fixed

- Fixed redirect loops in cached HTML, API, middleware and frame requests. Worker entrypoints now stop at the first response instead of following `Location` with the source URL's `cf.cacheKey`. Applications can remove their manual redirect wrappers after upgrading.

## 0.5.0-rc.0

- Added scoped component caching, static delivery policies and guarded prerender refreshes. See [[CACHE_STRATEGY]] for dispatch order and storage defaults.

## 0.4.0

> [!important] New package name
> Install `remix-cloudflare-cache` from npm. The unscoped npm package `remix-cache` belongs to a different project.

- When upgrading from the 0.3.0 GitHub archive, replace the dependency and change the import prefix from `remix-cache` to `remix-cloudflare-cache`. All 14 entrypoints keep their existing suffixes. See [[README]] for examples.
- The Vite plugin now uses `remix-cloudflare-cache/cloudflare` for generated Durable Object imports. Cache namespaces, HTTP headers, plugin IDs and stored keys retain their previous names.

## 0.3.0

> [!important] 0.3 migration
> See [[README]] for the standalone pnpm tarball, runtime requirements and operation counts.

- Added compiled ESM and declarations for all entrypoints, including `remix-cache/data` and `remix-cache/fetch`. Examples use package imports.
- Vite+ now builds the library, runs the tests and checks formatting, lint and types. The suite installs the tarball in an offline consumer and checks it both with and without Remix. Vite+ is only needed for development.
- Default loader keys include arguments. Pass an explicit `key` for non-data arguments. Existing `cached()` and HTTP entries will refill under new keys. Private `cached()` entries include the verified epoch.
- POST caching and deduplication require `cachePost: true` on a read-only query. Responses with cookies, private or no-store directives, wildcard `Vary` or unkeyed HTTP variants bypass shared HTTP caching. A custom `key` still partitions by method and `keyHeaders`.
- Warm hits propagate remaining lifetimes. Isolate keys respect deployment environments. Concurrent fills no longer displace other active requests' promises, and shared data writes reuse one encoded payload.
- Durable HTTP entries use length-prefixed metadata and raw bytes at `fetch/<version>/<hash>.bin`. Legacy JSON objects are not read or deleted on misses. If the bucket has no expiry policy, retire old objects after the migration.
- HTTP fills and hits honor the shorter of the stored and requested lifetimes. Oversized responses bypass payload callbacks. Tags containing Unicode, whitespace, commas or the reserved `~rc:` prefix are escaped in headers and edge purges. Pass the original tags to `revalidateTag`.
- Public HTML and API stores bypass requests with cookies or authorization. Resolve public variants before removing credentials. Public Remix routes now also bypass cookies unless you specify `allowPublicCookies: true` for a session-independent shell. Scoped Cache API and R2 hits check `Vary` and current freshness limits.
- Verified cache partitions include the identity, channel and epoch even with a stable `scopeKey`. A rejected route epoch no longer falls back to an inherited identity.
- Public rules bypass any cookie by default. A custom `isAuthenticatedRequest` may admit anonymous cookies. `public-ignore-auth` strips credentials before dispatch to a shared gateway lane.
- Tiered and Cache API fetches respect origin freshness limits and explicit request revalidation. The direct Cache API store also rejects responses that require immediate revalidation.
- API clients reject absolute URLs outside the configured origin. Caller-side service binding caching requires a distinct `origin` or an explicit service-specific key.
- Separated durable artifact freshness from PoP backfill time and enforced nested data lifetimes on both. Added regression checks for adapter operation counts, purge races, cold installs and real Remix middleware.

### Added

- **Full-runtime E2E hardening suite**: `test/e2e-hardening.test.ts` covers gateway + `EdgeCache` scoped/segment HTML dispatch, preview `REMIX_CACHE_ENV` isolation, 5xx/`Set-Cookie` fail-closed stores, local fallback metadata + diagnostics preview keys, and failed-snapshot invalidation with cold-isolate per-tag fallback.
- **4-Stage L1 + Singleflight + L2 Streaming Pipeline** ([`src/l1-lru.ts`](./src/l1-lru.ts), [`src/singleflight.ts`](./src/singleflight.ts), [`src/action-cache.ts`](./src/action-cache.ts)):
  - Added `ByteBoundedLruCache` storing pure V8 heap `Uint8Array` + header tuples bounded by `maxBytes` (default `16 MiB`), `maxItemBytes` (default `256 KiB`), and `maxEntries` (default `512`), with O(1) LRU promotion, fresh/stale SWR windows, inverted tag index (`invalidateTags`), and predicate sweep (`deleteWhere`).
  - Added `workerd`-safe `SingleflightGroup` collapsing concurrent cold GET bursts into 1 L2 lookup + 1 render (`MISS` + `COALESCED`), with `HEAD` peek (never leads `GET`), `l2-stream-only` oversized pass-through, single-runner `L1-STALE` SWR deduplication, and self-healing recovery on aborted/stranded leader promises (`handle_cross_request_promise_resolution`).
  - Added `InvalidationFence` preventing slow pre-mutation in-flight GET renders from overwriting L1/L2 after a concurrent `context.cache.invalidate()` call.
  - Added per-caller `ETag` / `304 Not Modified` evaluation on top-level responses (suppressed on internal SSR `<Frame>` subrequests).
  - Added `pendingChildren` synchronization and ALS-bound `wrapStreamWithCacheScope()` stream teeing so lazy Remix 3 `renderToStream()` pulls always observe the route's cache scope and await nested SSR `<Frame>` constraints before committing to L1/L2.
- **Blocking `<Frame>` Waterfall & Duplicate-Query Elimination** ([`src/frame-coordination.ts`](./src/frame-coordination.ts)):
  - Added per-request `RootRequestTree` coordination with `prefetchFrames(targets)` (concurrent sibling `router.fetch()` fan-out, `WeakSet` producer deadlock guard, isolated `stagingScope` preventing speculative unused prefetches from tainting parent TTL/bailout, deferred error propagation).
  - Added `createFrameSeed()`, `seedFrameData()`, and `resolveFrameData()` to share unawaited parent D1/API promises across SSR `router.fetch()` boundaries inside the current HTTP request while replaying `ttl`, `swr`, `tags`, `scope`, and `noStore` into child `<Frame>` scopes and falling back cleanly on standalone browser `<Frame>` reloads.
- **Two-Lane Invalidation: Stateless HMAC `__rc_ep` + Pluggable `L2PurgeAdapter`** ([`src/cookie-epoch.ts`](./src/cookie-epoch.ts), [`src/invalidation.ts`](./src/invalidation.ts)):
  - Added `createCookieEpochManager()` implementing WebCrypto HMAC-SHA256 `v1.<subjectHash>.<epoch>.<iat>.<sig>` with zero-downtime secret array rotation, sub-millisecond monotonic collision guard, deterministic `:0` baseline on fresh sessions (zero `Set-Cookie` on GET), fail-closed `BYPASS` on tampered/expired/cross-subject cookies, and automatic `Set-Cookie` propagation onto top-level mutation responses (including `303` redirects).
  - Added pluggable `L2PurgeAdapter` with `createWorkersCachePurgeAdapter()` (for Workers Caching `EdgeCache`/`ctx.cache`) and `createCloudflareZonePurgeAdapter()` (explicitly documented for Enterprise custom-domain zones using `caches.default` / `cf.cacheTags`, NOT Workers Caching).
- **Bottom-Up Data-Layer Caching & Dynamic Bailout** ([`src/context.ts`](./src/context.ts), [`src/data-cache.ts`](./src/data-cache.ts), [`src/fetch-cache.ts`](./src/fetch-cache.ts), [`src/scoped-fetch.ts`](./src/scoped-fetch.ts)):
  - Added `noStore()`, `isNoStore()`, `markPrivateScope()`, `getCollectedScope()`, `runWithCacheRuntime()`, `runWithExistingCacheContext()`, and `markCacheStreamError()` (for `render({ onError })`), wired into `cache()`, `serveHtmlWithStore()`, `serveApiWithStore()`, and `buildCloudflareCacheHeaders()`.
  - Added payload-aware `cached(keyPrefix, fn, policyOrResolver)` and `cachedFetch(..., { decidePolicy })` supporting dynamic `(result, ...args) => DataCachePolicy | "skip"` callbacks that bubble `min(revalidate)`, `union(tags)`, and `public -> private -> dynamic` scope while continuing to hit L1/L2/L3 inside personalized `noStore()` routes.
  - Added opt-in ALS-gated `installScopedFetchGate()` / `uninstallScopedFetchGate()` (`remixCache({ patchGlobalFetch: true })`).
- **Synthetic Same-Origin Frame Keying & Remix `#11941` Top-Frame Sharing** ([`src/frame-key.ts`](./src/frame-key.ts), [`src/gateway.ts`](./src/gateway.ts), [`src/remix-middleware.ts`](./src/remix-middleware.ts), [`src/cloudflare-app.ts`](./src/cloudflare-app.ts)):
  - Added `createFrameCacheKey()` (`/__rc/<version>/<pub|priv:epoch>/_doc|target:<name>[/top:<path>]`) and `isSyntheticCachePath()` (`404` shield).
  - Added `varyByUnnamedFrame?: boolean` option across `detectRemixRepresentation`, `createRemixCacheMiddleware`, `createCloudflareRemixGateway`, and `createCloudflareRemixApp`.
- **Static `<Frame>` Prerendering (Pattern A & B) + Cloudflare Static Assets Budget Guard** ([`src/client.ts`](./src/client.ts), [`src/prerender.ts`](./src/prerender.ts)):
  - Added browser-safe subpath `remix-cache/client` (`buildStaticFrameUrl`, `createStaticFrameResolver`, `createStaticFramePrefetch`) with zero `node:*` imports for Pattern B `/_frames/<target>/*` CDN switching over 100% vanilla `<a>` links.
  - Added `staticFrames` prerendering support and `auditStaticAssetsBudget()` enforcing Cloudflare's `20,000`-file / `25 MiB` per-file Static Assets caps (warn at `15,000`, hard fail at `19,500`, fail-fast before render).
- **Optional Zero-JS Navigation Sugar** ([`src/navigation.ts`](./src/navigation.ts)):
  - Added strictly optional `remix-cache/navigation` subpath (`<Link>`, `<Form>`, `resolveNavigationHref`) operating directly over vanilla `remix/routes` `Route` objects or plain URL strings using pure `createElement` (no JSX build step, no custom route/controller wrappers).
- **Isolated Alchemy + Pitlane Adapter** ([`src/alchemy.ts`](./src/alchemy.ts)):
  - Consolidated all Alchemy deployment & Vite Pitlane manifest bridge helpers (`remixCacheAlchemyVite`, `alchemyPitlaneManifestPlugin`, `createAlchemyRemixSite`, `createAlchemyRemixWorker`, `withAlchemyRemixCache`) onto `remix-cache/alchemy`, keeping `remix-cache/vite` 100% Alchemy-free.

### Changed

- `remix-cache` now exposes 12 subpaths (added `remix-cache/alchemy`, `remix-cache/client`, and `remix-cache/navigation`).
- `X-Remix-Cache` header on `remixCache()` + `cache()` routes now distinguishes `"L1-HIT"`, `"L1-STALE"`, `"L2-HIT"`, `"COALESCED"`, `"MISS"`, and `"BYPASS"`.
- `context.cache.invalidate()` now returns structured `InvalidateResult` (`{ l1Evicted, l2LocalDeleted, rotatedEpoch }`) and coordinates fence marking, Cookie-Epoch rotation, isolate L1 eviction, local-PoP L2 deletion, R2 tag-manifest updates, and optional global `L2PurgeAdapter` purges.

### Fixed

- **Isolate micro-cache cross-user leak**: `isolateCache` no longer micro-caches `privateOutward` responses unless the gateway verified a per-user/tenant scope or cohort token that is folded into the key (`isolate-cache.ts`, `gateway.ts`).
- **Scoped/segment HTML dispatch**: `createCloudflareEntrypoints()` now dispatches `priv` / `seg` lanes by `__remixCacheRep`, so HTML documents and frames go to `handleHtml` instead of falling into `handleData` (`cloudflare-entrypoints.ts`).
- **Path-delimiter cache collisions**: `canonicalizePathname()` re-encodes decoded `?`, `#`, and `\` as `%3F`, `%23`, `%5C` in addition to `%2F` (`url-match.ts`).
- **Cold-isolate tag invalidation**: when `_snapshot/manifest.json` is absent (including `writeSnapshot: false` or failed snapshot writes), `evaluateTagState()` checks for per-tag markers via `list()` and falls back to per-tag reads instead of treating tags as fresh (`tag-manifest.ts`).
- **Tag snapshot lost updates**: `writeCompactedSnapshot()` now re-reads the current R2 snapshot before merging its changes, so a stale isolate snapshot cannot overwrite another isolate's concurrent invalidations; snapshot writes also skip writing when the base read fails (`tag-manifest.ts`).
- **Tag manifest preview versions**: internal tag reads/writes and snapshot keys now use the already-resolved effective tag version without appending `cacheEnv` twice (`tag-manifest.ts`).
- **Fallback metadata propagation**: `createCloudflareRemixGateway()` now passes enriched internal props to local `fallbackHtml`/`fallbackApi` handlers, and `createCloudflareRemixApp()` reads internal metadata from either `ctx.props` or fallback props while stripping internal keys before `resolveProps`; direct `handleHtml`/`handleApi` calls also fall back to `options.getCacheEnv` (`gateway.ts`, `cloudflare-app.ts`).
- **Cache diagnostics preview keys**: `createCacheDiagnosticsHandler()` accepts `getCacheEnv` and computes R2 keys inside a cache context with that `cacheEnv` so preview diagnostics match stored keys (`cloudflare-app.ts`).
- **R2 response-store body cap**: `writeR2PublicObject()` / `writeR2ScopedObject()` now stream-read with a hard `maxBodyBytes` cap (`readResponseBytesBounded()`), cancelling oversized bodies without buffering the full payload first (`r2-store-utils.ts`, `scoped-store.ts`).
- **HTML/API store 5xx fail-closed**: `serveHtmlWithStore()` / `serveApiWithStore()` strip `cache-tag` and CDN cache headers on 5xx, `Set-Cookie`, and private responses (`html-store.ts`, `api-store.ts`).
- **`cache()` L2 TTL**: L2 hits now compute age from `x-rc-stored-at`, reject expired entries as fresh hits, and backfill L1 with the remaining TTL (`action-cache.ts`).
- **Background SWR runtime context**: `cache()` background refreshes now re-enter `runtimeStorage` with a clean runtime/root tree so nested cache middleware keeps L1, singleflight, fence, storage, and CSP behavior (`action-cache.ts`).
- **`cachedFetch` RequestInit & status handling**: `buildNativeRequestInit()` now forwards `credentials`, `mode`, `integrity`, `keepalive`, `referrer`, and `referrerPolicy`; `decidePolicy` respects `cacheableStatuses` and no longer caches 5xx responses (`fetch-cache.ts`).
- **`cachedFetch` credentials**: requests carrying `Authorization` or `Cookie` bypass cache reads, writes and deduplication.
- **Private data-cache memoization**: `readDataCache(..., { scope: "private" })` now uses a stable per-request keyed map and propagates `cacheLife` before the private-scope return (`data-cache.ts`).
- **Private scoped responses**: `serveScopedApiWithStore()` now emits `Vary: Cookie` on private responses (`scoped-store.ts`).
- **Tag-stale R2 entries**: HTML, API, and scoped R2 stores now bound tag-stale serving to `freshSec + staleSec` instead of serving indefinitely (`html-store.ts`, `api-store.ts`, `scoped-store.ts`).
- **API helper 5xx fail-closed**: `jsonResponse()`, `cachedApiResponse()`, and `stampCacheHeaders()` now emit `private, no-store` and strip `cache-tag` on `5xx`/`no-store` responses (`api-route.ts`, `headers.ts`).
- **L2 HEAD / private headers**: `cache()` L2 HEAD and oversized responses now preserve private `Cache-Control`/`Vary: Cookie` headers and remaining public CDN TTL instead of leaking stored public headers (`action-cache.ts`).
- **Dynamic private `cached()` hits**: `cached()` with a dynamic policy resolver returning `scope: "private"` now reads the per-verified-scope entry key, so private dynamic results actually hit instead of always re-running (`data-cache.ts`).
- **Prerender path traversal guard**: prerender variant, route, and frame target segments encode `.`/`..` as `~2E` so crafted routes cannot escape the output directory (`prerender-paths.ts`, `prerender.ts`).
- **Alchemy DO binding names**: `createAlchemyScopeEpochBinding()` / `createAlchemyTenantEpochBinding()` keep `bindingName` and `className` distinct, with correct default bindings (`alchemy.ts`).
- **Preview/staging cache-env partitioning**: non-production `cacheEnv` (`REMIX_CACHE_ENV`) is now folded into R2/L2 version segments for API, data, fetch, scoped, HTML, synthetic frame keys, storage, and tag-manifest keys.
- **`cachedFetch` URL fragments**: cache key canonicalization now strips URL fragments (`fetch-cache.ts`).
- **`cachedFetch` stream bodies & response cap**: oversized `ReadableStream` request bodies are teed so `BYPASS` still sends the full payload, and responses larger than `maxResponseBytes` (default 10 MiB) bypass cache capture with bounded streaming reads (`fetch-cache.ts`).
- **Refactor**: `cache()` L2 outward header normalization is centralized in `formatL2HitHeaders()`, and `readInternalEdgeEnv()` centralizes internal env-prop parsing (`action-cache.ts`, `cloudflare-entrypoints.ts`, `cloudflare-app.ts`).

## 0.2.0 - 2026-12-06

### Added

- Initial standalone multi-layer `remix-cache` package for Remix 3 + Cloudflare Workers:
  - Layer 1 `requestCache` + `cacheSignal()` (React 19 semantics)
  - Layer 2 `cachedLoader` + `readDataCache` + `cacheTag()` + minimum-wins `cacheLife()` + detached SWR observations
  - Layer 3 `serveHtmlWithStore` (Tier 1 `env.ASSETS` `/__prerender/*` + Tier 2 version-scoped R2 ISR)
  - Layer 4 `serveApiWithStore`, `serveScopedApiWithStore`, `cachedFetch`, `withApiCache`, `jsonResponse`
  - O(1) `tag-manifest` (`revalidateTag`, `updateTag`, `revalidatePath`, `createServerAction`), `createCloudflareRemixApp`, `createRemixCacheMiddleware`, `TenantEpochDO`, `servePprHtml`, `remix-cache/i18n`, `remix-cache/cf`, `remix-cache/build`, `remix-cache/vite`, `remix-cache/prerender`, and `remix-cache/testing`.
