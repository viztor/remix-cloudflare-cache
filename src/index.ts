/**
 * `remix-cloudflare-cache` — Runtime-agnostic caching core for Remix 3.
 *
 * Framework & runtime primitives (zero vendor lock-in):
 * - **Request memoization (`requestCache`)**: per-request argument trie + `cacheSignal()`
 * - **Values (`cachedLoader`, `cachedComponent`, `readDataCache`)**: tiered data
 *   and rendered HTML with lifetime propagation and detached SWR refreshes
 * - **Server Actions & O(1) Invalidation**: `createServerAction`, `updateTag`, `revalidateTag`,
 *   `revalidatePath` (via implicit `_rt:` path/layout tags), `refresh`, `drainPendingRevalidations`
 * - **Dynamic Keying & Declarative Rules**: `defineCacheRules`, `canonicalizePathname`,
 *   `canonicalizeQuery`, `matchRoutePattern`, `buildDeterministicCacheKey`, `invalidateScope`
 * - **HTTP / Interop**: `jsonResponse`, `withApiCache`, `withConditionalEtag`, `withCorsApiCache`,
 *   `notifyDownstreamRevalidation`, `verifyRevalidationWebhook`, `createIsolateLruCache`
 *
 * Platform adapters live on dedicated subpaths:
 * - `remix-cloudflare-cache/cloudflare` — Cloudflare Workers 11-mechanism runtime adapter & `createCloudflareRemixApp`
 * - `remix-cloudflare-cache/cloudflare/config` — Alchemy, `cf`, and Wrangler safe config builders
 * - `remix-cloudflare-cache/i18n` — Optional lightweight route i18n helper for Remix 3
 * - `remix-cloudflare-cache/prerender` — Build-time Tier 1 static HTML & `_headers` generator
 * - `remix-cloudflare-cache/testing` — In-memory Cloudflare mocks for `node:test` / Vitest
 */

export {
  cacheLife,
  cacheSignal,
  cacheTag,
  clampEdgePolicyByCacheLife,
  configureCacheDefaults,
  drainPendingRevalidations,
  getActiveScopeEpoch,
  getActiveTenantEpoch,
  getActiveUserEpoch,
  getCollectedScope,
  getCollectedTags,
  getDefaultCacheConfig,
  getEffectiveCacheLife,
  getRequestCacheContext,
  getVerifiedScope,
  isNoStore,
  isOriginBypassRequest,
  markCacheStreamError,
  markOriginBypassRequest,
  markPrivateScope,
  mergeCacheTagHeader,
  noStore,
  resolveSharedCache,
  runWithActionContext,
  runWithCacheContext,
  runWithCacheRuntime,
  runWithDetachedCacheObservations,
  runWithExistingCacheContext,
  scheduleBackground,
  setActiveScopeEpoch,
  setActiveTenantEpoch,
  setActiveUserEpoch,
} from "./context.ts";
export type {
  ActionRevalidationKind,
  ActiveRequestCacheContext,
  CacheLifeBounds,
  CacheRuntimeInput,
  DrainRevalidationsResult,
  PendingEdgeInvalidation,
  RequestCacheContextInput,
  RequestExecutionPhase,
  TagManifestRuntimeOptions,
} from "./context.ts";

export { requestCache } from "./request-cache.ts";

export {
  buildImplicitPathTags,
  encodeImplicitTagPath,
  IMPLICIT_PATH_TAG_PREFIX,
  resolveRevalidatePathTag,
} from "./implicit-tags.ts";
export type { ImplicitPathTagOptions } from "./implicit-tags.ts";

export {
  buildR2TagKey,
  buildR2TagSnapshotKey,
  evaluateIsolateTagStateSync,
  evaluateTagState,
  readTagManifestSnapshot,
  resetTagManifest,
  revalidateTag,
} from "./tag-manifest.ts";
export type {
  EvaluateTagStateOptions,
  RevalidateTagArg,
  RevalidateTagOptions,
  RevalidateTagResult,
  TagFreshnessState,
  TagManifestSnapshot,
  TagManifestStore,
} from "./tag-manifest.ts";

export {
  ACTION_REVALIDATED_HEADER,
  createServerAction,
  refresh,
  revalidatePath,
  updateTag,
} from "./actions.ts";
export type {
  RevalidatePathArg,
  RevalidatePathOptions,
  RevalidatePathResult,
  ServerActionOptions,
  UpdateTagOptions,
} from "./actions.ts";

export {
  buildR2DataKey,
  cached,
  cachedComponent,
  cachedLoader,
  getDataCacheL1Stats,
  invalidateDataKeys,
  readDataCache,
  resetDataCache,
} from "./data-cache.ts";
export type {
  CachedComponentOptions,
  CachedLoaderOptions,
  DataCacheL1Stats,
  DataCachePolicy,
  PolicyResolver,
  ReadDataCacheOptions,
} from "./data-cache.ts";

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
  buildUserEpochSetCookie,
  createCookieEpochManager,
  createSignedUserEpoch,
  DEFAULT_COOKIE_EPOCH_NAME,
  DEFAULT_USER_EPOCH_COOKIE,
  deriveCookieEpochSubjectHash,
  readVerifiedUserEpoch,
  readVerifiedUserEpochDetailed,
  readVerifiedUserEpochOrNull,
  resolveFallbackEpochCookieNames,
  rotateUserCacheEpoch,
  verifySignedUserEpoch,
  verifySignedUserEpochDetailed,
} from "./cookie-epoch.ts";
export type {
  CookieEpochOptions,
  CreateSignedUserEpochOptions,
  EpochCookieManager,
  ReadVerifiedUserEpochOptions,
  ResolvedRequestEpoch,
  RotatedEpoch,
  UserEpochCookieOptions,
  VerifiedCookieEpochToken,
  VerifySignedUserEpochOptions,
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
  appendVaryHeader,
  isHtmlContentType,
  matchesIfNoneMatch,
  readCookieValue,
  toUniqueTrimmedList,
} from "./http-utils.ts";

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

export { cachedApiResponse, jsonResponse, withApiCache } from "./api-route.ts";
export type {
  ApiResponseCacheOptions,
  WithApiCacheOptions,
} from "./api-route.ts";

export {
  fromBase64UrlBytes,
  generateEpochNonce,
  hmacSha256BytesSync,
  hmacSha256HexSync,
  normalizeEpochSecrets,
  primaryEpochSecret,
  sha256ChunksBytes,
  sha256ChunksHexSync,
  sha256HexSync,
  timingSafeEqualAscii,
  timingSafeEqualBytes,
  toBase64UrlBytes,
} from "./crypto.ts";
export type { EpochSecretInput } from "./crypto.ts";

export {
  canonicalizePathname,
  canonicalizeQuery,
  matchRoutePattern,
} from "./url-match.ts";
export type {
  CanonicalizePathnameOptions,
  MatchRouteOptions,
  QueryKeyPolicy,
  RouteMatchResult,
} from "./url-match.ts";

export {
  boundCacheKeyLength,
  buildDeterministicCacheKey,
  buildScopeEdgeTag,
  hashScopeIdentifier,
} from "./keying.ts";
export type { DeterministicCacheKeyInput } from "./keying.ts";

export {
  createScopeEpochClient,
  createScopeEpochDurableObject,
  DEFAULT_SCOPE_EPOCH_CHANNEL,
  formatCompositeScopeEpoch,
  normalizeScopeEpochChannel,
  SCOPE_EPOCH_WILDCARD_CHANNEL,
} from "./scope-epoch.ts";
export type {
  ScopeEpochClient,
  ScopeEpochClientOptions,
  ScopeEpochDurableObjectClass,
  ScopeEpochNamespaceLike,
  ScopeEpochStubLike,
} from "./scope-epoch.ts";

export { appendRuleTags, defineCacheRules, invalidateScope } from "./rules.ts";
export type {
  CacheRuleDefinition,
  CacheRuleEngine,
  CacheRuleEngineOptions,
  CacheRuleKind,
  CacheRuleScope,
  CacheRuleStorage,
  EvaluatedCacheRule,
  ResolvedScopeIdentity,
  RuleMatchContext,
} from "./rules.ts";

export { createIsolateLruCache } from "./platform-caches.ts";
export type { IsolateLruCache, IsolateLruOptions } from "./platform-caches.ts";

export {
  computeWeakEtag,
  notifyDownstreamRevalidation,
  REVALIDATION_SIGNATURE_HEADER,
  REVALIDATION_TIMESTAMP_HEADER,
  verifyRevalidationWebhook,
  withConditionalEtag,
  withCorsApiCache,
} from "./platform-interop.ts";
export type {
  CorsApiCacheOptions,
  DownstreamNotifyResult,
  DownstreamRevalidationTarget,
  NotifyDownstreamOptions,
  RevalidationWebhookPayload,
  VerifyWebhookResult,
} from "./platform-interop.ts";

export { deserializeDataEnvelope, serializeDataEnvelope } from "./serialize.ts";

export {
  CACHE_LIFE_PROFILES,
  DEFAULT_MAX_ISOLATE_BYTES,
  DEFAULT_MAX_ISOLATE_ITEM_BYTES,
  DEFAULT_MAX_R2_BODY_BYTES,
  estimateValueHeapBytes,
  appendCacheEnvToVersion,
  resolveCacheConfig,
  resolveCacheLife,
} from "./types.ts";
export type {
  ApiCacheMode,
  AssetFetcherLike,
  CacheLife,
  CacheLifeProfileName,
  CachePurgeOptionsLike,
  CacheRuntimeConfig,
  CacheScope,
  EdgeInvalidatorMap,
  EdgePolicy,
  ExecutionContextLike,
  PrerenderStrategy,
  R2BucketLike,
  R2ObjectLike,
  R2RevalidationEvent,
  ResolvedCacheConfig,
  ResolvedCacheLife,
  ResponseStoreStatus,
  SharedCacheLike,
  SwrRevalidateDispatch,
  TagManifestEntry,
  VerifiedScopeIdentity,
  WorkersCacheEntrypointLike,
} from "./types.ts";
