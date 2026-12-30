/**
 * `remix-cloudflare-cache/cloudflare` — Cloudflare Workers 11-mechanism runtime adapter
 * for Remix 3.
 *
 * Covers every Cloudflare Workers caching surface in one cohesive package:
 * - **App & Gateway**: `createCloudflareRemixApp`, `createCloudflareRemixGateway`, `createCacheDiagnosticsHandler`
 * - **Layer 3 (HTML Store)**: `serveHtmlWithStore` (Tier 1 Static Assets + Tier 2 version-scoped R2 ISR)
 * - **Layer 4 (Public & Scoped API Store)**: `serveApiWithStore`, `serveScopedApiWithStore` (per-user/tenant HMAC-partitioned R2/Cache API)
 * - **Outbound `fetch()` Cache**: `cachedFetch`, `cachedFetchJson`, `cachedFetchWithMeta`, `createCachedApiClient`
 * - **Edge Headers & Cache API**: `buildCloudflareCacheHeaders`, `CACHE_HEADER_PRESETS`, `sanitizeForWorkersCacheApi`, `createWorkersCacheApiStore`
 * - **Static Assets**: `serveStaticAsset`, `generateStaticHeadersFile`, `buildPrerenderAssetPath`, `isInternalPrerenderPath`
 * - **Platform Caches**: `createKvTieredCache` (KV Classic & Instant), `openD1ReadSession`, `withD1BookmarkHeader`, `buildAiGatewayHeaders`, `readAiGatewayCacheStatus`
 * - **Workers Mesh Interop**: `createServiceBindingClient`, `createCachedRpcMethod`
 */

export {
  createCacheDiagnosticsHandler,
  createCloudflareRemixApp,
} from "./cloudflare-app.ts";
export type {
  AppFrameResolverOptions,
  CacheDiagnosticsOptions,
  CloudflareRemixApp,
  CloudflareRemixAppOptions,
  FetchRouterLike,
} from "./cloudflare-app.ts";

export {
  attachCacheContext,
  CacheContextKey,
  createCacheContext,
} from "./cache-context.ts";
export type {
  ActionCacheMiddleware,
  CacheAwareMiddlewareContext,
  CacheContext,
  CacheInvalidateOptions,
  CreateCacheContextOptions,
  InvalidateResult,
  RemixCacheScopeEpochOptions,
  ScopeEpochInvalidateInput,
} from "./cache-context.ts";

export { cache, remixCache } from "./action-cache.ts";
export type {
  ActionCachePolicy,
  CacheStatus,
  RemixCacheCspOptions,
  RemixCacheI18nOptions,
  RemixCacheOptions,
  ResolvedRequestLocale,
} from "./action-cache.ts";

export { createCookieEpochManager } from "./cookie-epoch.ts";
export type {
  CookieEpochOptions,
  EpochCookieManager,
  ResolvedRequestEpoch,
  RotatedEpoch,
} from "./cookie-epoch.ts";

export {
  createCloudflareZonePurgeAdapter,
  createWorkersCachePurgeAdapter,
} from "./invalidation.ts";
export type {
  CloudflareZonePurgeOptions,
  L2PurgeAdapter,
  L2PurgeBatch,
  PurgeMode,
  WorkersCacheBindingLike,
} from "./invalidation.ts";

export {
  ByteBoundedLruCache,
  isL1CacheAdapter,
  resolveL1Cache,
} from "./l1-lru.ts";
export type {
  L1CacheAdapter,
  L1CacheInput,
  L1CacheLookupResult,
  L1CacheOptions,
  L1CacheStats,
  SharedCacheRecord,
  StoredL1Entry,
} from "./l1-lru.ts";

export {
  InvalidationFence,
  isInvalidationFenceAdapter,
  resolveInvalidationFence,
} from "./fence.ts";
export type {
  FenceRenderToken,
  InvalidationFenceAdapter,
  InvalidationFenceInput,
} from "./fence.ts";

export {
  isSingleflightAdapter,
  resolveSingleflight,
  SingleflightGroup,
} from "./singleflight.ts";
export type {
  FlightOutcome,
  InflightHandle,
  SingleflightAdapter,
  SingleflightGroupOptions,
  SingleflightInput,
} from "./singleflight.ts";

export {
  markCacheStreamError,
  noStore,
  runWithCacheRuntime,
} from "./context.ts";
export type {
  CacheRuntimeInput,
  TagManifestRuntimeOptions,
} from "./context.ts";

export {
  createFrameCacheKey,
  DEFAULT_SYNTHETIC_CACHE_PREFIX,
  extractSyntheticCachePathname,
  isSyntheticCachePath,
} from "./frame-key.ts";
export type { FrameCacheKeyOptions } from "./frame-key.ts";

export {
  buildFrameMemoKey,
  createFrameSeed,
  prefetchFrames,
  resolveFrameData,
  seedFrameData,
} from "./frame-coordination.ts";
export type {
  CapturedFrameBubble,
  FrameCoordinationRouterLike,
  FramePrefetchTarget,
  FrameSeed,
  PrefetchedFrameOutcome,
  RootRequestTree,
  SeedCacheMeta,
} from "./frame-coordination.ts";

export {
  installScopedFetchGate,
  uninstallScopedFetchGate,
} from "./scoped-fetch.ts";
export type { ScopedFetchInit } from "./scoped-fetch.ts";

export {
  createCloudflareEntrypoints,
  createEntrypointResolvers,
  enforceFailClosedEdgeHeaders,
  readInternalEdgeCohort,
  readInternalEdgeLane,
  readInternalEdgeTarget,
  readInternalVerifiedScope,
  REMIX_CACHE_INTERNAL_API_VERSION_PROP,
  REMIX_CACHE_INTERNAL_COHORT_PROP,
  REMIX_CACHE_INTERNAL_ENV_PROP,
  REMIX_CACHE_INTERNAL_LANE_PROP,
  REMIX_CACHE_INTERNAL_REP_PROP,
  REMIX_CACHE_INTERNAL_SCOPE_IDENTITY_PROP,
  REMIX_CACHE_INTERNAL_SCOPE_PROP,
  REMIX_CACHE_INTERNAL_TARGET_PROP,
  REMIX_CACHE_INTERNAL_VERSION_PROP,
  resolveEdgeInvalidator,
  resolveEntrypointFetcher,
  stripInternalEntrypointProps,
} from "./cloudflare-entrypoints.ts";
export type {
  CloudflareCacheEntrypointClass,
  CreateCloudflareEntrypointsOptions,
  EdgeCacheInternalLane,
  EdgeHeaderGuardOptions,
  EntrypointHandler,
  EntrypointResolverOptions,
  RemixRepresentationKind,
  WorkerEntrypointConstructorLike,
  WorkerEntrypointContextLike,
  WorkerEntrypointInstanceLike,
} from "./cloudflare-entrypoints.ts";

export { createEdgeFrameResolver } from "./frame-resolver.ts";
export type {
  EdgeFramePolicy,
  EdgeFrameResolverOptions,
  RemixResolveFrameContext,
  RemixResolveFrameFn,
  ResolvedFrameAuth,
} from "./frame-resolver.ts";

export { createRemixCacheMiddleware } from "./remix-middleware.ts";
export type {
  RemixCacheMiddleware,
  RemixCacheMiddlewareOptions,
  RemixMiddlewareClassification,
  RemixMiddlewareContext,
  RemixMiddlewareNext,
  ResolvedMiddlewareUser,
} from "./remix-middleware.ts";

export {
  createScopeEpochClient,
  createScopeEpochDurableObject,
  createTenantEpochClient,
  createTenantEpochDurableObject,
  DEFAULT_SCOPE_EPOCH_CHANNEL,
  formatCompositeScopeEpoch,
  normalizeScopeEpochChannel,
  SCOPE_EPOCH_WILDCARD_CHANNEL,
} from "./scope-epoch.ts";
export type {
  DurableObjectBaseConstructorLike,
  DurableObjectSqlCursorLike,
  DurableObjectSqlStorageLike,
  DurableObjectStateLike,
  DurableObjectStorageLike,
  ScopeEpochClient,
  ScopeEpochClientOptions,
  ScopeEpochDurableObjectClass,
  ScopeEpochNamespaceLike,
  ScopeEpochStubLike,
  TenantEpochClient,
  TenantEpochClientOptions,
  TenantEpochDurableObjectClass,
  TenantEpochNamespaceLike,
  TenantEpochStubLike,
} from "./scope-epoch.ts";

export {
  escapeTemplateContent,
  extractFrameSlotIds,
  formatRemixFrameTemplate,
  servePprHtml,
} from "./ppr.ts";
export type {
  PprHoleDefinition,
  PprHoleResult,
  ServePprHtmlOptions,
} from "./ppr.ts";

export {
  createIsolateCacheController,
  resolveIsolateCache,
} from "./isolate-cache.ts";
export type {
  IsolateCacheController,
  IsolateCacheInput,
  IsolateCacheOptions,
  IsolateCacheStatus,
} from "./isolate-cache.ts";

export {
  buildCanonicalCacheUrl,
  createCloudflareRemixGateway,
  detectRemixRepresentation,
  readRemixFrameTarget,
  stampPrivateNoStore,
  stripAuthHeadersForSharedEdge,
  withVaryHost,
} from "./gateway.ts";
export type {
  DetectRemixRepresentationOptions,
  EntrypointFetcher,
  GatewayOptions,
  GatewayRouteDecision,
} from "./gateway.ts";

export {
  buildR2HtmlKey,
  resetHtmlStoreState,
  serveHtmlWithStore,
} from "./html-store.ts";
export type { HtmlStoreOptions } from "./html-store.ts";
export type { StaticDeliveryOptions } from "./static-delivery.ts";

export {
  buildR2ApiKey,
  resetApiStoreState,
  serveApiWithStore,
} from "./api-store.ts";
export type { ApiStoreOptions } from "./api-store.ts";

export {
  buildR2ScopedKey,
  resetScopedStoreState,
  serveScopedApiWithStore,
} from "./scoped-store.ts";
export type { ScopedApiStoreOptions } from "./scoped-store.ts";

export {
  computeResponseContentHash,
  formatCdnPolicy,
  isPubliclyStorableResponse,
  parseCsvTags,
  parseR2MetaNumber,
  presentR2PublicObject,
  readR2ObjectText,
  resolveStoreR2Bucket,
  resolveStoreTagManifest,
  sanitizeStoreVersion,
  stampBypassNoStoreResponse,
  withStoreHeader,
  writeR2PublicObject,
} from "./r2-store-utils.ts";
export type { StoreTagManifestInput } from "./r2-store-utils.ts";

export {
  cachedFetch,
  cachedFetchJson,
  cachedFetchWithMeta,
  createCachedApiClient,
  resetFetchCache,
} from "./fetch-cache.ts";
export type {
  CachedApiClient,
  CachedApiClientDefaults,
  CachedFetchDynamicPolicy,
  CachedFetchOptions,
  CachedFetchResult,
  CfSubrequestCacheInit,
  FetchCacheStatus,
  FetchCacheStrategy,
} from "./fetch-cache.ts";

export {
  buildCloudflareCacheHeaders,
  CACHE_HEADER_PRESETS,
  sanitizeForWorkersCacheApi,
  stampCacheHeaders,
} from "./headers.ts";
export type { CloudflareCacheHeaderSpec, EdgeHeaderTarget } from "./headers.ts";

export { createWorkersCacheApiStore } from "./workers-cache-api.ts";
export type {
  WorkersCacheApiMatchResult,
  WorkersCacheApiOptions,
  WorkersCacheApiPutOptions,
  WorkersCacheApiStore,
} from "./workers-cache-api.ts";

export {
  createR2CacheStorage,
  DEFAULT_STORAGE_PREFIX,
  DEFAULT_STORAGE_SWR_SEC,
  DEFAULT_STORAGE_TTL_SEC,
  DEFAULT_STORAGE_VERSION,
  toStorageObjectKey,
} from "./storage-adapter.ts";
export type {
  CacheStorageAdapter,
  CacheStorageObject,
  CacheStoragePutOptions,
  R2CacheStorageBucketLike,
  RouteStorageOptions,
  StorageObjectKeyOptions,
  StoredResponseMetadata,
  StoredResponseResult,
} from "./storage-adapter.ts";

export {
  createRemixCspBridge,
  createStreamingNonceReplacer,
  deriveSecretCspSentinel,
  findNonceOffsets,
  formatNonceOffsetsHeader,
  NONCE_OFFSETS_HEADER,
  parseNonceOffsetsHeader,
  patchCachedHtmlResponseNonce,
  patchNonceByOffsets,
} from "./csp-nonce.ts";
export type {
  CspNonceBridge,
  CspSentinel,
  PatchCachedHtmlNonceOptions,
  RemixCspMiddlewareExports,
} from "./csp-nonce.ts";

export {
  DEFAULT_STATIC_HEADERS_RULES,
  generateStaticHeadersFile,
  serveStaticAsset,
} from "./static-assets.ts";
export type {
  ServeStaticAssetOptions,
  StaticHeadersRule,
} from "./static-assets.ts";

export {
  buildPrerenderAssetPath,
  DEFAULT_PRERENDER_PREFIX,
  encodePrerenderSegment,
  encodePrerenderTarget,
  isInternalPrerenderPath,
} from "./prerender-paths.ts";

export {
  buildAiGatewayHeaders,
  createKvTieredCache,
  openD1ReadSession,
  readAiGatewayCacheStatus,
  withD1BookmarkHeader,
} from "./platform-caches.ts";
export type {
  AiGatewayHeaderOptions,
  D1DatabaseLike,
  D1ReadMode,
  D1SessionLike,
  KvCacheMode,
  KvNamespaceLike,
  KvTieredCache,
  KvTieredCacheOptions,
  OpenD1SessionOptions,
} from "./platform-caches.ts";

export {
  createCachedRpcMethod,
  createServiceBindingClient,
} from "./platform-interop.ts";
export type {
  CachedRpcBindings,
  ServiceBindingCacheMode,
  ServiceBindingClient,
  ServiceBindingClientOptions,
  ServiceBindingLike,
} from "./platform-interop.ts";

export type {
  ApiCacheMode,
  AssetFetcherLike,
  CachePurgeOptionsLike,
  EdgeInvalidatorMap,
  EdgePolicy,
  ExecutionContextLike,
  PrerenderStrategy,
  R2BucketLike,
  R2ObjectLike,
  ResponseStoreStatus,
  SharedCacheLike,
  WorkersCacheEntrypointLike,
} from "./types.ts";
