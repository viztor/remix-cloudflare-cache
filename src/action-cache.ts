/**
 * Idiomatic Remix 3 Middleware Provider & 4-Stage L1 + Singleflight + L2
 * Streaming Cache (`remixCache()`, `cache()`, `createCacheContext()`):
 *
 * 1. **Stage 1 (`L1-HIT` / `L1-STALE`, ~0.01ms sync)**: Byte-bounded per-isolate
 *    `Uint8Array` LRU (`ByteBoundedLruCache`, default 16 MiB / 256 KiB per entry /
 *    512 entries) with per-caller `ETag`/`304`, synchronous in-isolate tag checks,
 *    and single-runner background `L1-STALE` SWR refresh.
 * 2. **Stage 2 (`HEAD` peek)**: Joins active `GET` flights without ever leading.
 * 3. **Stage 3 (Singleflight + `L2-HIT` / `COALESCED`)**: Collapses cold PoP
 *    bursts into 1 `caches.default` lookup + 1 route render while sharing pure
 *    V8 heap records (never cross-request `ReadableStream`s) and self-healing on
 *    aborted/stranded `workerd` leaders.
 * 4. **Stage 4 (ALS-bound Stream Tee + `InvalidationFence`)**: Leader streams
 *    immediately via `body.tee()`, awaits `pendingChildren` nested SSR `<Frame>`s,
 *    fences pre-mutation renders, populates L1, wakes followers BEFORE async L2
 *    `caches.default.put()`, and commits L2 in `waitUntil()`.
 * 5. **Coordinated `context.cache.invalidate()`**: Fences in-flight renders,
 *    rotates/clears stateless HMAC `__rc_ep` cookies (auto-appended onto 303
 *    redirects!), evicts L1 tags/paths/private slices synchronously, deletes
 *    local-PoP `_doc` + `target:*` keys, and dispatches pluggable global
 *    `L2PurgeAdapter` + durable R2 tag-manifest invalidations.
 */

import { AsyncLocalStorage } from "node:async_hooks";

import { revalidatePath, updateTag } from "./actions.ts";
import {
  applyScopeEpochBump,
  attachCacheContext,
  CacheContextKey,
  coerceScopeEpochClient,
  createCacheContext,
  isScopeEpochClientLike,
  isScopeEpochNamespaceLike,
  normalizeScopeEpochInvalidate,
} from "./cache-context.ts";
import type {
  ActionCacheMiddleware,
  CacheAwareMiddlewareContext,
  CacheContext,
  CacheInvalidateOptions,
  CreateCacheContextOptions,
  InvalidateResult,
  RemixCacheScopeEpochOptions,
  ScopeEpochInvalidateInput,
} from "./cache-context.ts";
import {
  adapterId,
  resolveStoreVersion,
  reusablePartition,
} from "./cache-version.ts";
import {
  cacheLife,
  cacheTag,
  clampEdgePolicyByCacheLife,
  getActiveScopeEpoch,
  getCollectedScope,
  getCollectedTags,
  getDefaultCacheConfig,
  getRequestCacheContext,
  hasPendingRevalidatedTag,
  isNoStore,
  mergeCacheTagHeader,
  resolveSharedCache,
  runWithCacheContext,
  runWithExistingCacheContext,
  scheduleBackground,
} from "./context.ts";
import type {
  ActiveRequestCacheContext,
  CacheLifeBounds,
  TagManifestRuntimeOptions,
} from "./context.ts";
import type { EpochCookieManager } from "./cookie-epoch.ts";
import {
  createRemixCspBridge,
  createStreamingNonceReplacer,
  deriveSecretCspSentinel,
  findNonceOffsets,
  formatNonceOffsetsHeader,
  NONCE_OFFSETS_HEADER,
  parseNonceOffsetsHeader,
  patchNonceByOffsets,
} from "./csp-nonce.ts";
import type {
  CspNonceBridge,
  CspSentinel,
  RemixCspMiddlewareExports,
} from "./csp-nonce.ts";
import { captureRefresh, resolveInvalidationFence } from "./fence.ts";
import type {
  InvalidationFenceAdapter,
  InvalidationFenceInput,
} from "./fence.ts";
import {
  buildFrameMemoKey,
  requestCursorStorage,
} from "./frame-coordination.ts";
import type {
  FrameCoordinationRouterLike,
  RootRequestTree,
} from "./frame-coordination.ts";
import {
  createFrameCacheKey,
  DEFAULT_SYNTHETIC_CACHE_PREFIX,
  extractSyntheticCachePathname,
  isSyntheticCachePath,
} from "./frame-key.ts";
import { readRemixFrameTarget } from "./gateway.ts";
import {
  appendVaryHeader,
  boundMaxAge,
  forbidsStorage,
  hasCredentials,
  isHtmlContentType,
  matchesIfNoneMatch,
  parseCsvTags,
  stripCdnCacheHeaders,
  toHeaderTag,
  toUniqueTrimmedList,
  upstreamAge,
} from "./http-utils.ts";
import type { I18nRouter } from "./i18n.ts";
import { encodeImplicitTagPath } from "./implicit-tags.ts";
import type { L2PurgeAdapter, PurgeMode } from "./invalidation.ts";
import {
  canonicalizePathname,
  type EpochSecretInput,
  hashScopeIdentifier,
} from "./keying.ts";
import { isL1CacheAdapter, resolveL1Cache } from "./l1-lru.ts";
import type {
  L1CacheAdapter,
  L1CacheInput,
  SharedCacheRecord,
} from "./l1-lru.ts";
import {
  readResponseBytesBounded,
  responsePolicy,
  stampBypassNoStoreResponse,
} from "./r2-store-utils.ts";
import {
  DEFAULT_SCOPE_EPOCH_CHANNEL,
  formatCompositeScopeEpoch,
  normalizeScopeEpochChannel,
} from "./scope-epoch.ts";
import type { ScopeEpochClient } from "./scope-epoch.ts";
import { installScopedFetchGate } from "./scoped-fetch.ts";
import { resolveSingleflight } from "./singleflight.ts";
import type {
  InflightHandle,
  SingleflightAdapter,
  SingleflightInput,
} from "./singleflight.ts";
import {
  DEFAULT_STORAGE_PREFIX,
  DEFAULT_STORAGE_SWR_SEC,
  DEFAULT_STORAGE_TTL_SEC,
  DEFAULT_STORAGE_VERSION,
  readStoredResponse,
  toStorageObjectKey,
  writeStoredResponse,
} from "./storage-adapter.ts";
import type {
  CacheStorageAdapter,
  RouteStorageOptions,
  StoredResponseMetadata,
} from "./storage-adapter.ts";
import {
  evaluateIsolateTagStateSync,
  evaluateTagState,
  getFreshCacheTimestamp,
  revalidateTag,
} from "./tag-manifest.ts";
import { appendCacheEnvToVersion, resolveCacheLife } from "./types.ts";
import type {
  CacheLife,
  CacheLifeProfileName,
  CacheScope,
  EdgePolicy,
  ExecutionContextLike,
  R2BucketLike,
  SharedCacheLike,
} from "./types.ts";

export { attachCacheContext, CacheContextKey, createCacheContext };
export type {
  ActionCacheMiddleware,
  CacheAwareMiddlewareContext,
  CacheContext,
  CacheInvalidateOptions,
  CreateCacheContextOptions,
  InvalidateResult,
  RemixCacheScopeEpochOptions,
  ScopeEpochInvalidateInput,
};

export type CacheStatus =
  | "L1-HIT"
  | "L1-STALE"
  | "L2-HIT"
  | "STORAGE-HIT"
  | "STORAGE-STALE"
  | "COALESCED"
  | "MISS"
  | "BYPASS";

export type ResolvedRequestLocale = {
  /** Quantized canonical locale code (e.g. `"en"`, `"zh"`). */
  readonly locale: string;
  /**
   * `true` when the URL pathname or hostname already encodes the locale
   * (Topology A, e.g. `/zh/...`) — omits redundant `/loc:` key segments and
   * `Vary: Accept-Language, Cookie`.
   *
   * `false` when negotiated via cookie or `Accept-Language` at the same URL
   * (Topology B) — injects `/loc:<locale>` into synthetic keys and appends
   * `Vary: Accept-Language, Cookie` on outward responses.
   */
  readonly fromUrl: boolean;
};

export type RemixCacheCspOptions = {
  /**
   * HMAC secret (>= 16 chars) used to derive the unguessable per-deploy 24-byte sentinel.
   * Accepts a static string or a per-request `(env) => string` resolver for module-level Workers routers.
   */
  secret: string | ((env: any) => string | null | undefined);
  /**
   * Bridge to `remix/middleware/csp`. Pass `{ CspNonce, getCspNonce, inheritCspNonce }`
   * directly from `remix/middleware/csp` or a custom `CspNonceBridge`.
   */
  middleware: RemixCspMiddlewareExports | CspNonceBridge;
};

export type RemixCacheI18nOptions =
  | I18nRouter<string>
  | ((request: Request) => ResolvedRequestLocale | null)
  | {
      resolve: (request: Request) => ResolvedRequestLocale | null;
      /** Supported locales purged across Topology B (`fromUrl: false`) path invalidations. */
      locales?: readonly string[];
    };

export type RemixCacheOptions = {
  /** Master kill-switch (`false` disables L1, L2, durable storage, singleflight, fence, tag-manifest, and frame replay while still attaching `context.cache`). Defaults to `true`. */
  enabled?: boolean;
  /** Optional Worker `ExecutionContext` fallback if not bound via `runWithCacheRuntime()`. */
  ctx?: ExecutionContextLike | null;
  /** Deploy / asset version string (or per-request `(env) => string` resolver) folded into synthetic `/__rc/<version>/...` keys. */
  buildVersion?: string | ((env: any) => string | null | undefined);
  /** Optional R2 bucket for O(1) durable tag-manifest invalidation checks (`false` disables R2). */
  r2?: R2BucketLike | false | null;
  /** Optional custom `SharedCacheLike` override (`false` disables `caches.default` globally). */
  sharedCache?: SharedCacheLike | false | null;
  /** Alias for `sharedCache`: pass `false` to disable PoP L2 `caches.default` globally, or pass a custom `SharedCacheLike` adapter. */
  l2?: boolean | SharedCacheLike | null;
  /** Toggle tag-manifest checks & writes (`false` disables tag-manifest I/O). Defaults to `true`. */
  tagManifest?: boolean | TagManifestRuntimeOptions;
  /** Synthetic L2 key pathname prefix shielded with 404 on external probes. Defaults to `"/__rc"`. */
  prefix?: string;
  /** Stateless WebCrypto HMAC Cookie-Epoch manager (`createCookieEpochManager()`, or `false` to disable) for `scope: "private"`. */
  epoch?: EpochCookieManager | false | null;
  /** Optional simple epoch resolver when not using `epoch: createCookieEpochManager(...)` (`false` disables). */
  resolveUserEpoch?:
    | ((
        request: Request
      ) => string | null | undefined | Promise<string | null | undefined>)
    | false
    | null;
  /** Optional global L2 purge adapter (`false` disables global L2 purges). */
  l2Purge?: L2PurgeAdapter | false | null;
  /**
   * Optional swappable durable storage adapter (`false` disables durable storage).
   */
  storage?:
    | CacheStorageAdapter
    | ((env: any) => CacheStorageAdapter | false | null | undefined)
    | false
    | null;
  /** Root key prefix for durable `storage` objects (defaults to `storage.prefix ?? "rc-store"`). */
  storagePrefix?: string;
  /**
   * Optional per-request CSP nonce rewriting for `remix/middleware/csp` (`false` disables CSP splicing).
   */
  csp?: RemixCacheCspOptions | false | null;
  /**
   * Optional i18n locale resolver (`false` disables i18n keying/headers).
   */
  i18n?: RemixCacheI18nOptions | false | null;
  /** Pluggable isolate L1 cache (`false` to disable, `L1CacheOptions`, or any custom `L1CacheAdapter`). */
  l1?: L1CacheInput;
  /** Pluggable singleflight coalescer (`false` to disable, `SingleflightGroupOptions`, or any custom `SingleflightAdapter`). */
  coalesce?: SingleflightInput;
  /** Max age in ms before a stuck singleflight entry is evicted (default `15_000`). */
  coalesceTimeoutMs?: number;
  /** Pluggable render-vs-mutation fence (`false` to disable, max entry count, or any custom `InvalidationFenceAdapter`). */
  fence?: InvalidationFenceInput;
  /** Enable/disable `<Frame>` `prefetchFrames` / `seedFrameData` SSR replay coordination (`false` disables). Defaults to `true`. */
  frameCoordination?: boolean;
  /**
   * When `true`, idempotently installs the ALS-gated `globalThis.fetch` shim
   * (`installScopedFetchGate()`). Defaults to `false`.
   */
  patchGlobalFetch?: boolean;
  /** Optional clock override for deterministic L1 fresh/stale/fence tests. */
  nowMs?: () => number;
  /** Optional fallback router used by `prefetchFrames()` when `context.router` is not provided. */
  router?: FrameCoordinationRouterLike | null;
  /**
   * First-class multi-channel `ScopeEpochDO` client or namespace binding (`false` disables).
   */
  scopeEpoch?: RemixCacheScopeEpochOptions | false | null;
};

export type ActionCachePolicy = {
  /** Master toggle (`false` disables caching/coalescing for this route and executes the handler directly). Defaults to `true`. */
  enabled?: boolean;
  /** Named Next.js 16 profile (`"seconds" | "minutes" | "hours" | "days" | "max"`) or explicit `{ stale?, revalidate, expire }`. */
  life?: CacheLifeProfileName | CacheLife;
  /** Shorthand fresh edge TTL in seconds (`CDN-Cache-Control: max-age=...`). Ignored if `life` is set. */
  ttl?: number;
  /** Shorthand stale-while-revalidate window in seconds (`expire = ttl + swr`). Defaults to `ttl` when `ttl` is set. */
  swr?: number;
  /** Explicit browser freshness in seconds (`Cache-Control: max-age=...`). Defaults to `0` (`must-revalidate`). */
  stale?: number;
  /** Static invalidation tags attached before the handler executes. */
  tags?: readonly string[];
  /**
   * Cache visibility scope:
   * - `"public"` (default): shared L1 + L2 + `CDN-Cache-Control` + `Cache-Tag`
   * - `"private"`: `Cache-Control: private, max-age=0, must-revalidate` + `Vary: Cookie, Authorization`,
   *   strictly partitioned by signed `userEpoch` (bypasses L1/L2 when no epoch exists)
   */
  scope?: CacheScope;
  /** Allow public shells on requests with cookies. Use only if every visitor sees the same content for the keyed locale and URL. */
  allowPublicCookies?: boolean;
  /** Append `Vary: X-Remix-Target` when the request carries `X-Remix-Target`. Defaults to `true`. */
  varyByTarget?: boolean;
  /** Partition named `<Frame>` L2 keys by `X-Remix-Top-Frame-Src` pathname when markup depends on parent URL. */
  varyByTopFrameSrc?: boolean;
  /** Partition unnamed `X-Remix-Frame: true` requests separately from cold document loads. Defaults to `false` (#11941). */
  varyByUnnamedFrame?: boolean;
  /** Disable L1 caching (`false`) or supply a route-specific `L1CacheAdapter` (default `true` when `remixCache()` enables L1). */
  l1?: boolean | L1CacheAdapter | null;
  /** Disable concurrent singleflight coalescing for this specific route (default `true`). */
  coalesce?: boolean;
  /** Disable `InvalidationFence` staleness checks for this specific route (default `true`). */
  fence?: boolean;
  /** Disable tag-manifest checks on L1/L2/storage hits for this specific route (default `true`). */
  tagManifest?: boolean;
  /** Maximum stream size in bytes to buffer into L2 `caches.default`. Defaults to `2 MiB`. */
  maxBytes?: number;
  /** Enable/disable L2 `caches.default` (`false` disables L2) or supply a custom `SharedCacheLike` adapter for this route. */
  l2?: boolean | SharedCacheLike | null;
  /**
   * Persist public responses to the configured `CacheStorageAdapter` (e.g. Cloudflare R2)
   * for cross-PoP survival of expensive artifacts such as `/og/*.png` images.
   * Defaults to `false` so standard HTML stays on zero-Class-A L1 + L2.
   */
  storage?: boolean | RouteStorageOptions;
  /** Override build version folded into synthetic `/__rc/<version>/...` keys. */
  buildVersion?: string;
  /** Override synthetic L2 key prefix (defaults to `"/__rc"`). */
  prefix?: string;
  /**
   * Partition `scope: "private"` entries by a multi-channel `ScopeEpochDO`
   * sub-scope channel (e.g. `"board"`, `"billing"`) instead of (or in addition
   * to) per-user Cookie-Epoch.
   */
  channel?: string;
  /**
   * Partition `scope: "private"` entries across multiple `ScopeEpochDO`
   * channels simultaneously (`formatCompositeScopeEpoch`, e.g. `["board", "members"]`).
   */
  channels?: readonly string[];
  /**
   * Optional explicit or per-request tenant/workspace scope ID for `ScopeEpochDO`
   * lookups (defaults to `remixCache({ scopeEpoch: { resolveScopeId } })` or
   * `verifiedScope.id`).
   */
  scopeId?:
    | string
    | ((context: CacheAwareMiddlewareContext) => string | null | undefined);
  /**
   * When `true` alongside `channel` / `channels`, folds BOTH the per-user
   * Cookie-Epoch AND the shared `ScopeEpochDO` channel epoch into the private key
   * so either a user mutation OR a workspace channel bump invalidates the slice.
   */
  combineWithUserEpoch?: boolean;
};

type RootMutationCookies = {
  pendingSetCookies: string[];
  forceNoStore: boolean;
};

type InternalRemixCacheRuntime = {
  enabled: boolean;
  buildVersion: string;
  subjectRef: string | null;
  userEpoch: string | null;
  scopeEpochClient: ScopeEpochClient | null;
  defaultScopeId: string | null;
  defaultScopeChannel: string;
  scopeSecret: EpochSecretInput | null;
  prefix: string;
  isSsrSubrequest: boolean;
  handledByCacheMiddleware: boolean;
  l1: L1CacheAdapter | null;
  l2: SharedCacheLike | boolean | null | undefined;
  storage: CacheStorageAdapter | null;
  storagePrefix: string;
  cspBridge: CspNonceBridge | null;
  cspSentinel: CspSentinel | null;
  locale: ResolvedRequestLocale | null;
  singleflight: SingleflightAdapter | null;
  fence: InvalidationFenceAdapter | null;
  rootCookies: RootMutationCookies;
  rootTree: RootRequestTree;
  nowMs: () => number;
};

const runtimeStorage = new AsyncLocalStorage<InternalRemixCacheRuntime>();

const CACHEABLE_STATUS_CODES = new Set([200, 203, 204, 301, 308]);
const DEFAULT_MAX_STREAM_BYTES = 2 * 1024 * 1024;
const INTERNAL_STRIP_HEADERS = new Set([
  "age",
  "x-rc-tags",
  "x-rc-ttl",
  "x-rc-swr",
  "x-rc-stored-at",
  "x-rc-filled-at",
  NONCE_OFFSETS_HEADER,
  "content-security-policy",
  "content-security-policy-report-only",
  "cloudflare-cdn-cache-control",
  "set-cookie",
  "vary",
]);

function normalizeCspBridge(
  opt: RemixCacheCspOptions | false | null | undefined
): CspNonceBridge | null {
  if (!opt) return null;
  if (
    "getNonce" in opt.middleware &&
    typeof opt.middleware.getNonce === "function"
  ) {
    return opt.middleware;
  }
  return createRemixCspBridge(opt.middleware as RemixCspMiddlewareExports);
}

function normalizeI18nConfig(
  opt: RemixCacheI18nOptions | false | null | undefined
): {
  resolve: (request: Request) => ResolvedRequestLocale | null;
  negotiatedLocales: readonly string[];
} | null {
  if (!opt) return null;
  if (typeof opt === "function") {
    return { resolve: opt, negotiatedLocales: [] };
  }
  if ("resolveRequest" in opt) {
    const router = opt;
    return {
      resolve(request: Request): ResolvedRequestLocale {
        const res = router.resolveRequest(request);
        const fromUrl =
          res.source === "prefix" ||
          res.source === "domain" ||
          router.strategy === "prefix-except-default" ||
          router.strategy === "prefix-always" ||
          router.strategy === "none";
        return { locale: res.locale, fromUrl };
      },
      negotiatedLocales: router.strategy === "cookie" ? router.locales : [],
    };
  }
  return {
    resolve: opt.resolve,
    negotiatedLocales: opt.locales ?? [],
  };
}

function stripInternalRcHeaders(headers: Headers): void {
  // Action hits advertise remaining lifetimes, including any time in L2.
  headers.delete("age");
  headers.delete("x-rc-tags");
  headers.delete("x-rc-ttl");
  headers.delete("x-rc-swr");
  headers.delete("x-rc-stored-at");
  headers.delete("x-rc-filled-at");
  headers.delete(NONCE_OFFSETS_HEADER);
}

function extractCleanHeaders(headers: Headers): [string, string][] {
  const entries: [string, string][] = [];
  headers.forEach((value, key) => {
    if (!INTERNAL_STRIP_HEADERS.has(key.toLowerCase())) {
      entries.push([key, value]);
    }
  });
  return entries;
}

/** Matches synthetic `/__rc/<ver>/<scope>[/loc:<locale>]/<bucket>[/top:...]/~<pathname>` keys by exact canonical pathname (and optional origin). */
function actionPathTag(origin: string, pathname: string): string {
  return `_rt:path:${encodeURIComponent(origin)}:${encodeImplicitTagPath(pathname)}`;
}

function syntheticUrlMatchesPathname(
  syntheticUrl: string,
  targetPathname: string,
  prefix = DEFAULT_SYNTHETIC_CACHE_PREFIX,
  origin?: string
): boolean {
  if (origin) {
    try {
      if (new URL(syntheticUrl).origin !== origin) return false;
    } catch {
      return false;
    }
  }
  const routePath = extractSyntheticCachePathname(syntheticUrl, prefix);
  return (
    routePath !== null && routePath === canonicalizePathname(targetPathname)
  );
}

function resolveActionLife(
  policy: ActionCachePolicy
): CacheLifeProfileName | CacheLife | null {
  if (policy.life !== undefined) return policy.life;
  if (policy.ttl === undefined) return null;
  const revalidate = Math.max(0, Math.floor(policy.ttl));
  const swr = Math.max(0, Math.floor(policy.swr ?? revalidate));
  const stale = Math.max(0, Math.floor(policy.stale ?? 0));
  return {
    stale,
    revalidate,
    expire: revalidate + swr,
  };
}

function computeEffectivePolicy(
  policy: ActionCachePolicy,
  configuredLife: CacheLifeProfileName | CacheLife | null
): EdgePolicy {
  const resolvedBase = configuredLife ? resolveCacheLife(configuredLife) : null;
  const browserMaxAgeSec =
    policy.stale !== undefined ? Math.max(0, Math.floor(policy.stale)) : 0;
  const browserDirectives =
    browserMaxAgeSec > 0
      ? `public, max-age=${browserMaxAgeSec}`
      : "public, max-age=0, must-revalidate";
  const baseEdgePolicy: EdgePolicy = resolvedBase
    ? {
        freshSec: resolvedBase.revalidate,
        staleSec: Math.max(0, resolvedBase.expire - resolvedBase.revalidate),
        staleIfErrorSec: 0,
        browser: browserDirectives,
      }
    : {
        freshSec: 60,
        staleSec: 300,
        staleIfErrorSec: 0,
        browser: browserDirectives,
      };
  const effective = clampEdgePolicyByCacheLife(baseEdgePolicy);
  if (browserMaxAgeSec > effective.freshSec) {
    return { ...effective, browser: `public, max-age=${effective.freshSec}` };
  }
  return effective;
}

// Action records and parent frames use remaining seconds. A live response
// keeps the upstream Age and the full (bounded) max-age instead.
function remainingActionPolicy(
  headers: Headers,
  base: EdgePolicy,
  bufferedMs: number
): EdgePolicy {
  const bounded = responsePolicy(headers, base);
  const elapsed =
    upstreamAge(headers) + Math.max(0, Math.floor(bufferedMs / 1000));
  return {
    ...bounded,
    freshSec: Math.max(0, Math.floor(bounded.freshSec - elapsed)),
  };
}

function bubbleChildScopeToParent(
  parent: ActiveRequestCacheContext | null,
  child: {
    bailedOut: boolean;
    scope: CacheScope;
    ttl: number;
    swr: number;
    tags: Iterable<string>;
  }
): void {
  if (!parent) return;
  if (
    child.bailedOut ||
    child.ttl <= 0 ||
    (child.scope === "private" && parent.narrowestScope === "public")
  ) {
    parent.dynamicBailout = true;
    parent.narrowestScope = "private";
    return;
  }
  if (child.scope === "private") {
    parent.narrowestScope = "private";
  }
  for (const raw of child.tags) {
    const clean = raw.trim();
    if (clean) parent.collectedTags.add(clean);
  }
  const revalidate = Math.max(1, Math.floor(child.ttl));
  if (Number.isFinite(revalidate)) {
    const expire =
      revalidate +
      (Number.isFinite(child.swr) ? Math.max(0, Math.floor(child.swr)) : 0);
    runWithExistingCacheContext(parent, () => {
      cacheLife({ revalidate, expire });
    });
  }
}

function createChildActionScope(
  parent: ActiveRequestCacheContext | null,
  scope: CacheScope,
  buildVersion: string | null,
  userEpoch: string | null,
  phase: "render" | "action"
): ActiveRequestCacheContext {
  const cfg = parent?.config ?? getDefaultCacheConfig();
  return {
    execCtx: parent?.execCtx ?? null,
    runtimeEnv: parent?.runtimeEnv,
    r2: parent?.r2 ?? null,
    sharedCache: parent?.sharedCache ?? null,
    tagManifestEnabled: parent?.tagManifestEnabled ?? true,
    tagSnapshotEnabled: parent?.tagSnapshotEnabled ?? true,
    edgeInvalidators: parent ? { ...parent.edgeInvalidators } : {},
    config: cfg,
    valueCacheDisabled: parent?.valueCacheDisabled,
    requestToken: parent?.requestToken ?? {},
    requestCacheRoot: parent?.requestCacheRoot ?? new WeakMap(),
    collectedTags: new Set(),
    tagReads: parent?.tagReads ?? new Map(),
    tagSnapshotReads: new Map(),
    phase,
    isOnDemandRevalidate: parent?.isOnDemandRevalidate ?? false,
    batchEdgeInvalidations: parent?.batchEdgeInvalidations ?? false,
    pendingRevalidatedTags: parent?.pendingRevalidatedTags ?? new Set(),
    pendingEdgeInvalidations: parent?.pendingEdgeInvalidations ?? [],
    abortController: parent?.abortController ?? new AbortController(),
    verifiedScope: parent?.verifiedScope ?? null,
    rotatedUserEpochs: parent?.rotatedUserEpochs ?? new Map(),
    rotatedTenantEpochs: parent?.rotatedTenantEpochs ?? new Map(),
    rotatedScopeEpochs: parent?.rotatedScopeEpochs ?? new Map(),
    buildVersion: buildVersion ?? parent?.buildVersion ?? null,
    userEpoch: userEpoch ?? parent?.userEpoch ?? null,
    inActionCacheScope: true,
    parentScope: parent?.inActionCacheScope ? parent : null,
    pendingChildren: [],
    actionRevalidationKind: parent?.actionRevalidationKind ?? "none",
    cacheLifeBounds: null,
    dynamicBailout: false,
    narrowestScope: scope,
  };
}

/**
 * Wrap a lazy `ReadableStream` so EVERY `pull()` / `cancel()` executes inside
 * `scope` (even when pulled by the client or parent stream outside `cache()`),
 * firing `onComplete()` synchronously BEFORE closing.
 */
function wrapStreamWithCacheScope(
  stream: ReadableStream<Uint8Array>,
  scope: ActiveRequestCacheContext,
  onComplete: () => void
): ReadableStream<Uint8Array> {
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  let completed = false;
  const finishOnce = () => {
    if (completed) return;
    completed = true;
    onComplete();
  };

  return new ReadableStream<Uint8Array>({
    start() {
      reader = stream.getReader();
    },
    async pull(controller) {
      if (!reader) {
        finishOnce();
        controller.close();
        return;
      }
      try {
        const { done, value } = await runWithExistingCacheContext(scope, () =>
          reader!.read()
        );
        if (done) {
          finishOnce();
          controller.close();
        } else {
          controller.enqueue(value);
        }
      } catch (error) {
        scope.dynamicBailout = true;
        scope.narrowestScope = "private";
        finishOnce();
        controller.error(error);
      }
    },
    async cancel(reason) {
      scope.dynamicBailout = true;
      finishOnce();
      if (reader) {
        await runWithExistingCacheContext(scope, () => reader!.cancel(reason));
      }
    },
  });
}

function toL2Response(record: SharedCacheRecord, filledAt: number): Response {
  const headers = new Headers(record.headers as [string, string][]);
  const l2TtlSec = Math.max(1, record.ttl + Math.max(0, record.swr));
  headers.set("cache-control", `public, max-age=${l2TtlSec}`);
  headers.set("content-length", String(record.body.byteLength));
  headers.set("x-rc-ttl", String(record.ttl));
  headers.set("x-rc-swr", String(record.swr));
  headers.set("x-rc-stored-at", String(record.storedAt));
  // A durable backfill has a new (shorter) tier TTL, but must still compare
  // tag watermarks against the original render time.
  headers.set("x-rc-filled-at", String(filledAt));
  headers.delete("vary");
  headers.delete("set-cookie");

  if (record.scope === "public") {
    const cdnParts = ["public", `max-age=${record.ttl}`];
    if (record.swr > 0) {
      cdnParts.push(`stale-while-revalidate=${record.swr}`);
    }
    headers.set("cdn-cache-control", cdnParts.join(", "));
  } else {
    headers.delete("cdn-cache-control");
    headers.delete("cloudflare-cdn-cache-control");
  }

  if (record.tags.length > 0) {
    const joined = record.tags.map(toHeaderTag).join(",");
    headers.set("x-rc-tags", joined);
    if (record.scope === "public") {
      headers.set("cache-tag", joined);
    }
  }
  if (record.nonceOffsets && record.nonceOffsets.length > 0) {
    headers.set(
      NONCE_OFFSETS_HEADER,
      formatNonceOffsetsHeader(record.nonceOffsets)
    );
  }
  return new Response(record.body, {
    status: record.status,
    statusText: record.statusText,
    headers,
  });
}

function applyLocaleOutwardHeaders(
  headers: Headers,
  locale: ResolvedRequestLocale | null | undefined
): void {
  if (!locale) return;
  headers.set("content-language", locale.locale);
  if (!locale.fromUrl) {
    appendVaryHeader(headers, "Accept-Language", "Cookie");
  }
}

function applyFrameVaryHeaders(
  headers: Headers,
  options: {
    varyByTarget: boolean;
    varyByUnnamedFrame: boolean;
    target: string | null;
  }
): void {
  const isHtml = isHtmlContentType(headers);
  if (options.varyByTarget && (isHtml || options.target)) {
    appendVaryHeader(headers, "X-Remix-Target");
  }
  if (options.varyByUnnamedFrame && isHtml) {
    appendVaryHeader(headers, "X-Remix-Frame");
  }
}

function formatRecordClientResponse(
  record: SharedCacheRecord,
  request: Request,
  method: string,
  status: CacheStatus,
  options: {
    staleBrowserSec?: number;
    varyByTarget: boolean;
    varyByUnnamedFrame: boolean;
    target: string | null;
    isSsrSubrequest: boolean;
    csp?: { realNonce: string; sentinel: CspSentinel } | null;
    locale?: ResolvedRequestLocale | null;
  }
): Response {
  const headers = new Headers(record.headers as [string, string][]);
  stripInternalRcHeaders(headers);
  headers.set("x-remix-cache", status);

  const shouldPatchNonce = Boolean(
    options.csp &&
    isHtmlContentType(headers) &&
    options.csp.realNonce !== options.csp.sentinel.text
  );
  const bodyBytes =
    shouldPatchNonce &&
    options.csp &&
    record.nonceOffsets &&
    record.nonceOffsets.length > 0
      ? patchNonceByOffsets(
          record.body,
          record.nonceOffsets,
          options.csp.sentinel.bytes.byteLength,
          options.csp.realNonce
        )
      : record.body;

  headers.set("content-length", String(bodyBytes.byteLength));

  if (shouldPatchNonce && !options.isSsrSubrequest) {
    // Nonced HTML carries a single-use cryptographic nonce: prevent browser/proxy
    // replay & 304 header-merging mismatches while L1/L2/storage stay warm internally.
    headers.set("cache-control", "private, no-store");
    headers.delete("cdn-cache-control");
    headers.delete("cloudflare-cdn-cache-control");
    headers.delete("cache-tag");
    headers.delete("etag");
  } else if (record.scope === "private") {
    headers.set("cache-control", "private, max-age=0, must-revalidate");
    headers.delete("cdn-cache-control");
    headers.delete("cloudflare-cdn-cache-control");
    headers.delete("cache-tag");
    appendVaryHeader(headers, "Cookie", "Authorization");
  } else {
    headers.set(
      "cache-control",
      record.ttl > 0 &&
        options.staleBrowserSec !== undefined &&
        options.staleBrowserSec > 0
        ? `public, max-age=${Math.min(record.ttl, Math.floor(options.staleBrowserSec))}`
        : "public, max-age=0, must-revalidate"
    );
    const cdnParts = ["public", `max-age=${record.ttl}`];
    if (record.swr > 0) {
      cdnParts.push(`stale-while-revalidate=${record.swr}`);
    }
    headers.set("cdn-cache-control", cdnParts.join(", "));
    if (record.tags.length > 0) {
      headers.set("cache-tag", record.tags.map(toHeaderTag).join(","));
    }
  }

  applyLocaleOutwardHeaders(headers, options.locale);
  applyFrameVaryHeaders(headers, options);

  // Per-caller 304 Not Modified on top-level requests (disabled on nonced HTML & SSR frames)
  if (
    !options.isSsrSubrequest &&
    !shouldPatchNonce &&
    matchesIfNoneMatch(record.etag, request.headers.get("if-none-match"))
  ) {
    headers.delete("content-length");
    return new Response(null, { status: 304, headers });
  }

  return new Response(method === "HEAD" ? null : bodyBytes, {
    status: record.status,
    statusText: record.statusText,
    headers,
  });
}

/**
 * Router-level middleware placed BEFORE Remix 3's `render({ assets, onError })`:
 *
 * - Owns the per-isolate `ByteBoundedLruCache` (L1), `SingleflightGroup`, and
 *   `InvalidationFence`
 * - Blocks external probes to `/__rc/*` synthetic cache URLs with `404`
 * - Attaches coordinated `context.cache` (`tag`, `life`, `noStore`,
 *   `invalidateL1Tags`, `revalidateTag`, `updateTag`, `invalidate`)
 * - Automatically appends rotated/cleared `__rc_ep` `Set-Cookie` headers onto
 *   top-level mutation responses (including `303` redirects)
 * - Tracks nested SSR `<Frame>` subrequests and automatically bails out outer
 *   cached documents when an uncached SSR `<Frame>` runs without `loading="lazy"`
 */
export function remixCache(
  options: RemixCacheOptions = {}
): ActionCacheMiddleware {
  const cacheEnabled = options.enabled !== false;
  const frameCoordinationEnabled =
    cacheEnabled && options.frameCoordination !== false;
  if (cacheEnabled && options.patchGlobalFetch) {
    installScopedFetchGate();
  }
  const prefix = options.prefix ?? DEFAULT_SYNTHETIC_CACHE_PREFIX;
  const activeCspOption = options.csp ? options.csp : null;
  const cspBridge = normalizeCspBridge(activeCspOption);
  const sentinelCache = new Map<string, CspSentinel>();
  const resolveSentinel = (
    version: string,
    secretRaw: string | null
  ): CspSentinel | null => {
    if (!cspBridge || !secretRaw) return null;
    const cacheKey = `${version}\0${secretRaw}`;
    let cached = sentinelCache.get(cacheKey);
    if (!cached) {
      cached = deriveSecretCspSentinel(secretRaw, version);
      if (sentinelCache.size >= 32) {
        sentinelCache.clear();
      }
      sentinelCache.set(cacheKey, cached);
    }
    return cached;
  };
  const i18nConfig = normalizeI18nConfig(options.i18n);
  const getNowMs = options.nowMs ?? (() => Date.now());
  const configuredL2: SharedCacheLike | boolean | null | undefined =
    !cacheEnabled
      ? false
      : options.l2 !== undefined
        ? options.l2
        : options.sharedCache;

  // Allocated ONCE per V8 isolate so concurrent requests share pluggable L1 + singleflight + fence
  const isolateL1 = cacheEnabled ? resolveL1Cache(options.l1) : null;
  const isolateSingleflight = cacheEnabled
    ? resolveSingleflight(options.coalesce, {
        maxFlightAgeMs: options.coalesceTimeoutMs,
      })
    : null;
  const isolateFence = cacheEnabled
    ? resolveInvalidationFence(options.fence)
    : null;

  return async (context, next): Promise<Response> => {
    const url = context.url ?? new URL(context.request.url);
    if (isSyntheticCachePath(url.pathname, prefix)) {
      return new Response("Not Found", {
        status: 404,
        headers: { "cache-control": "private, no-store" },
      });
    }

    const parentRuntime = runtimeStorage.getStore();
    const parentCacheScope = getRequestCacheContext();

    // 1. Reuse `RootRequestTree` across SSR `router.fetch()` subrequests, or initialize for outer request
    const rootTree: RootRequestTree = parentRuntime?.rootTree ?? {
      rootRequest: context.request,
      topFrameSrc:
        context.request.headers.get("x-remix-top-frame-src") ??
        context.request.url,
      router: context.router ?? options.router ?? null,
      prefetchOriginRequests: new WeakSet(),
      prefetchedFrames: new Map(),
      seededData: new Map(),
      inheritCspNonce: cspBridge?.inheritNonce
        ? (req, nonce) => cspBridge.inheritNonce?.(req, nonce)
        : undefined,
    };

    const isProducerPrefetch = rootTree.prefetchOriginRequests.has(
      context.request
    );
    const reqMethod = (context.method ?? context.request.method).toUpperCase();

    // 2. Zero-cost replay when `renderToStream()` reaches a prefetched blocking `<Frame>`!
    if (
      frameCoordinationEnabled &&
      parentRuntime &&
      !isProducerPrefetch &&
      reqMethod === "GET" &&
      (context.request.headers.get("x-remix-frame") ?? "")
        .trim()
        .toLowerCase() === "true"
    ) {
      const memoKey = buildFrameMemoKey(
        url.href,
        context.request.headers.get("x-remix-target"),
        context.request.headers.get("x-remix-top-frame-src")
      );
      const prefetched = rootTree.prefetchedFrames.get(memoKey);

      if (prefetched) {
        const outcome = await prefetched;
        if (outcome.kind === "error") {
          if (parentCacheScope) {
            parentCacheScope.dynamicBailout = true;
            parentCacheScope.narrowestScope = "private";
          }
          throw outcome.error;
        }

        // Replay staged TTL clamp, tags, and uncached/private bailout onto parent document!
        bubbleChildScopeToParent(parentCacheScope ?? null, outcome.bubble);

        return new Response(outcome.body, {
          status: outcome.status,
          statusText: outcome.statusText,
          headers: new Headers(outcome.headers),
        });
      }
    }

    let subjectRef: string | null = null;
    let userEpoch: string | null = null;
    if (parentRuntime) {
      subjectRef = parentRuntime.subjectRef;
      userEpoch = parentRuntime.userEpoch;
    } else if (options.epoch) {
      const resolved = await options.epoch.resolveRequestEpoch(context.request);
      subjectRef = resolved?.subjectRef ?? null;
      userEpoch = resolved?.userEpoch ?? null;
    } else if (options.resolveUserEpoch) {
      userEpoch =
        (await options.resolveUserEpoch(context.request))?.trim() || null;
    } else {
      userEpoch =
        parentCacheScope?.userEpoch ??
        reusablePartition(parentCacheScope?.verifiedScope);
    }

    const runtimeEnv = parentCacheScope?.runtimeEnv;
    let scopeEpochClient: ScopeEpochClient | null =
      parentRuntime?.scopeEpochClient ?? null;
    let defaultScopeId: string | null = parentRuntime?.defaultScopeId ?? null;
    let defaultScopeChannel =
      parentRuntime?.defaultScopeChannel ?? DEFAULT_SCOPE_EPOCH_CHANNEL;
    let scopeSecret: EpochSecretInput | null =
      parentRuntime?.scopeSecret ?? null;

    if (!parentRuntime && options.scopeEpoch) {
      const seOpt = options.scopeEpoch;
      if (typeof seOpt === "function") {
        scopeEpochClient = coerceScopeEpochClient(seOpt(runtimeEnv));
      } else if (
        isScopeEpochClientLike(seOpt) ||
        isScopeEpochNamespaceLike(seOpt)
      ) {
        scopeEpochClient = coerceScopeEpochClient(seOpt);
      } else if (seOpt.enabled !== false) {
        const rawClient =
          typeof seOpt.client === "function"
            ? seOpt.client(runtimeEnv)
            : seOpt.client;
        scopeEpochClient = coerceScopeEpochClient(rawClient);
        if (seOpt.defaultChannel?.trim()) {
          defaultScopeChannel = normalizeScopeEpochChannel(
            seOpt.defaultChannel
          );
        }
        if (seOpt.secret !== undefined) {
          const resolvedSec =
            typeof seOpt.secret === "function"
              ? seOpt.secret(runtimeEnv)
              : seOpt.secret;
          scopeSecret = resolvedSec ?? null;
        }
        if (seOpt.resolveScopeId) {
          defaultScopeId =
            (await seOpt.resolveScopeId(context.request, runtimeEnv))?.trim() ||
            null;
        }
      }
    }
    if (!defaultScopeId && parentCacheScope?.verifiedScope?.id) {
      defaultScopeId = parentCacheScope.verifiedScope.id;
    }

    const rawResolvedStorage = !cacheEnabled
      ? null
      : options.storage === false
        ? null
        : typeof options.storage === "function"
          ? options.storage(runtimeEnv) || null
          : (options.storage ?? null);
    const requestStorage: CacheStorageAdapter | null = !cacheEnabled
      ? null
      : options.storage === false
        ? null
        : (parentRuntime?.storage ?? rawResolvedStorage);
    const requestStoragePrefix =
      parentRuntime?.storagePrefix ??
      options.storagePrefix ??
      requestStorage?.prefix ??
      DEFAULT_STORAGE_PREFIX;
    const configuredBuildVersion =
      typeof options.buildVersion === "function"
        ? options.buildVersion(runtimeEnv)?.trim() || undefined
        : options.buildVersion;
    const buildVersion =
      parentRuntime?.buildVersion ??
      parentCacheScope?.buildVersion ??
      configuredBuildVersion ??
      "v1";

    const requestCspSecret =
      typeof activeCspOption?.secret === "function"
        ? activeCspOption.secret(runtimeEnv)?.trim() || null
        : activeCspOption?.secret?.trim() || null;

    // Keep outer document and nested SSR `<Frame>` subrequests in locale lockstep.
    // If an unprefixed `<Frame>` URL (e.g. `/frames/specs`) inherits a non-default
    // locale from a URL-prefixed parent (`/zh/items/travel`), force `fromUrl: false`
    // on the subrequest so its synthetic key includes `/loc:zh` and never collides
    // with the same `<Frame>` rendered inside an English parent (`/items/travel`).
    let resolvedLocale: ResolvedRequestLocale | null = null;
    if (parentRuntime) {
      if (parentRuntime.locale) {
        const subOwn = i18nConfig?.resolve(context.request) ?? null;
        const subUrlEncodesParentLocale = Boolean(
          subOwn?.fromUrl && subOwn.locale === parentRuntime.locale.locale
        );
        resolvedLocale = {
          locale: parentRuntime.locale.locale,
          fromUrl: parentRuntime.locale.fromUrl && subUrlEncodesParentLocale,
        };
      }
    } else {
      resolvedLocale = i18nConfig?.resolve(context.request) ?? null;
    }
    const cspSentinel =
      parentRuntime?.cspSentinel ??
      resolveSentinel(buildVersion, requestCspSecret);

    const currentRuntime: InternalRemixCacheRuntime = {
      enabled: cacheEnabled && (parentRuntime?.enabled ?? true),
      buildVersion,
      subjectRef,
      userEpoch,
      scopeEpochClient,
      defaultScopeId,
      defaultScopeChannel,
      scopeSecret,
      prefix,
      isSsrSubrequest: Boolean(parentRuntime),
      handledByCacheMiddleware: false,
      l1: isolateL1,
      l2: configuredL2,
      storage: requestStorage,
      storagePrefix: requestStoragePrefix,
      cspBridge: parentRuntime?.cspBridge ?? cspBridge,
      cspSentinel,
      locale: resolvedLocale,
      singleflight: isolateSingleflight,
      fence: isolateFence,
      rootCookies: parentRuntime?.rootCookies ?? {
        pendingSetCookies: [],
        forceNoStore: false,
      },
      rootTree,
      nowMs: getNowMs,
    };

    const coordinatedInvalidate = async (
      inv: CacheInvalidateOptions
    ): Promise<InvalidateResult> => {
      const now = getNowMs();
      const tags = toUniqueTrimmedList(inv.tags);
      const paths = toUniqueTrimmedList(inv.paths).map((p) =>
        canonicalizePathname(p)
      );
      const targetOrigins =
        inv.origins && inv.origins.length > 0
          ? [
              ...new Set(
                inv.origins
                  .map((o) => {
                    try {
                      return new URL(o).origin;
                    } catch {
                      return null;
                    }
                  })
                  .filter((o): o is string => Boolean(o))
              ),
            ]
          : [url.origin];
      const purgeMode: PurgeMode = inv.mode === "swr" ? "swr" : "purge";
      const isHard = purgeMode === "purge";

      // Never cache a response that itself triggered invalidation
      const activeScope = getRequestCacheContext();
      if (activeScope) {
        activeScope.dynamicBailout = true;
        activeScope.narrowestScope = "private";
      }

      // 1. Fence concurrent in-flight renders touching these tags or (origin, pathname) pairs
      if (isolateFence && (tags.length > 0 || paths.length > 0)) {
        isolateFence.mark(
          [
            ...tags.map((t) => `tag:${t}`),
            ...targetOrigins.flatMap((o) => paths.map((p) => `path:${o}${p}`)),
          ],
          now
        );
      }

      let l1Evicted = 0;
      let l2LocalDeleted = 0;
      let storageDeleted = 0;
      let rotatedEpoch: string | undefined;
      let bumpedScopeEpochs: Record<string, Record<string, string>> | undefined;

      // 1.5. Bump multi-channel ScopeEpochDO + update ALS for same-request POST->render() RYOW
      const scopeEpochSpec = normalizeScopeEpochInvalidate(
        inv.scopeEpoch,
        currentRuntime.defaultScopeChannel
      );
      if (scopeEpochSpec && currentRuntime.scopeEpochClient) {
        const targetScopeId =
          scopeEpochSpec.scopeId ??
          currentRuntime.defaultScopeId ??
          activeScope?.verifiedScope?.id ??
          null;
        if (targetScopeId) {
          const { bumped, l1Evicted: scopeEvicted } = await applyScopeEpochBump(
            {
              client: currentRuntime.scopeEpochClient,
              scopeId: targetScopeId,
              channels: scopeEpochSpec.channels,
              fence: isolateFence,
              l1: isolateL1,
              secret: currentRuntime.scopeSecret,
              now,
            }
          );
          l1Evicted += scopeEvicted;
          bumpedScopeEpochs = { [targetScopeId]: bumped };
          currentRuntime.rootCookies.forceNoStore = true;
        }
      }

      // 2. Rotate or clear stateless HMAC `__rc_ep` Cookie-Epoch for private slices
      if (options.epoch && (inv.bumpEpoch || inv.clearEpoch)) {
        const prevEpoch = currentRuntime.userEpoch;
        if (prevEpoch && isolateL1) {
          const privMarker = `/priv:${encodeURIComponent(prevEpoch)}/`;
          l1Evicted += isolateL1.deleteWhere((key) => key.includes(privMarker));
        }

        if (inv.clearEpoch) {
          currentRuntime.userEpoch = null;
          currentRuntime.rootCookies.pendingSetCookies.push(
            options.epoch.clearCookie(context.request)
          );
        } else if (inv.bumpEpoch) {
          const rotated = await options.epoch.rotateEpoch(context.request);
          if (rotated) {
            currentRuntime.userEpoch = rotated.userEpoch;
            rotatedEpoch = rotated.userEpoch;
            currentRuntime.rootCookies.pendingSetCookies.push(
              rotated.setCookie
            );
          }
        }
      }

      // 3. Evict matching tags & pathnames from isolate L1 synchronously
      if (isolateL1) {
        if (tags.length > 0) {
          l1Evicted += isolateL1.invalidateTags(tags);
        }
        if (paths.length > 0) {
          l1Evicted += isolateL1.deleteWhere((key) =>
            targetOrigins.some((o) =>
              paths.some((p) => syntheticUrlMatchesPathname(key, p, prefix, o))
            )
          );
        }
      }

      // 4. Delete exact `_doc` + named `target:<frame>` keys in local-PoP `caches.default`
      const invLocales: (string | null)[] =
        i18nConfig && i18nConfig.negotiatedLocales.length > 0
          ? [...i18nConfig.negotiatedLocales]
          : resolvedLocale && !resolvedLocale.fromUrl
            ? [resolvedLocale.locale]
            : [null];

      const sharedCache = resolveSharedCache(configuredL2);
      if (
        sharedCache &&
        typeof sharedCache.delete === "function" &&
        paths.length > 0
      ) {
        const targets: (string | null)[] = [null, ...(inv.frames ?? [])];
        const deleteOps: Promise<boolean>[] = [];

        for (const targetOrigin of targetOrigins) {
          for (const p of paths) {
            const targetUrl = new URL(p, targetOrigin).toString();
            for (const loc of invLocales) {
              for (const frameTarget of targets) {
                const probeHeaders = new Headers();
                if (frameTarget) {
                  probeHeaders.set("x-remix-frame", "true");
                  probeHeaders.set("x-remix-target", frameTarget);
                }
                const keyReq = createFrameCacheKey(
                  new Request(targetUrl, { headers: probeHeaders }),
                  {
                    buildVersion,
                    cacheEnv:
                      activeScope?.config.cacheEnv ??
                      getDefaultCacheConfig().cacheEnv,
                    scope: "public",
                    locale: loc,
                    prefix,
                  }
                );
                deleteOps.push(sharedCache.delete(keyReq));
              }
            }
          }
        }
        const results = await Promise.all(deleteOps);
        l2LocalDeleted = results.filter(Boolean).length;
      }

      // 5. Durable R2 / isolate tag-manifest invalidation (when tags or paths provided)
      if (tags.length > 0) {
        if (isHard && activeScope?.phase === "action") {
          await updateTag(tags);
        } else {
          await revalidateTag(tags, {
            mode: isHard ? "purge" : "invalidate",
          });
        }
      }
      const pathTags = targetOrigins.flatMap((origin) =>
        paths.map((pathname) => actionPathTag(origin, pathname))
      );
      for (const pathname of paths) {
        await revalidatePath(pathname, {
          mode: isHard ? "purge" : "invalidate",
        });
      }
      if (pathTags.length > 0) {
        if (isHard && activeScope?.phase === "action") {
          await updateTag(pathTags);
        } else {
          await revalidateTag(pathTags, {
            mode: isHard ? "purge" : "invalidate",
          });
        }
      }

      // 6. Delete exact durable `CacheStorageAdapter` path keys (tags are already invalidated in O(1) via tag-manifest)
      if (requestStorage && paths.length > 0) {
        const targets: (string | null)[] = [null, ...(inv.frames ?? [])];
        const storageKeys: string[] = [];
        for (const targetOrigin of targetOrigins) {
          for (const p of paths) {
            const targetUrl = new URL(p, targetOrigin).toString();
            for (const loc of invLocales) {
              for (const frameTarget of targets) {
                const probeHeaders = new Headers();
                if (frameTarget) {
                  probeHeaders.set("x-remix-frame", "true");
                  probeHeaders.set("x-remix-target", frameTarget);
                }
                const synKey = createFrameCacheKey(
                  new Request(targetUrl, { headers: probeHeaders }),
                  {
                    buildVersion,
                    cacheEnv:
                      activeScope?.config.cacheEnv ??
                      getDefaultCacheConfig().cacheEnv,
                    scope: "public",
                    locale: loc,
                    prefix,
                  }
                );
                storageKeys.push(
                  toStorageObjectKey(synKey.url, {
                    prefix: requestStoragePrefix,
                    version: resolveStoreVersion(
                      inv.storageVersion ?? DEFAULT_STORAGE_VERSION,
                      activeScope?.config.cacheEnv ??
                        getDefaultCacheConfig().cacheEnv
                    ),
                  })
                );
              }
            }
          }
        }
        const storageDeleteTask = requestStorage
          .delete(storageKeys)
          .catch(() => {});
        if (inv.background) {
          scheduleBackground(
            storageDeleteTask,
            activeScope?.execCtx ?? options.ctx
          );
        } else {
          await storageDeleteTask;
          storageDeleted = storageKeys.length;
        }
      }

      // 7. Global L2 Purge / Soft Invalidation via pluggable `L2PurgeAdapter`
      const purgeAdapter = options.l2Purge || null;
      if (purgeAdapter && (tags.length > 0 || paths.length > 0)) {
        const ver = encodeURIComponent(
          appendCacheEnvToVersion(
            buildVersion,
            activeScope?.config.cacheEnv ?? getDefaultCacheConfig().cacheEnv
          )
        );
        const cleanPrefix = prefix.replace(/\/+$/, "");
        const prefixes =
          paths.length > 0 && tags.length === 0
            ? paths.flatMap((p) =>
                invLocales.flatMap((loc) => {
                  const locSeg = loc ? `/loc:${encodeURIComponent(loc)}` : "";
                  return [
                    `${cleanPrefix}/${ver}/pub${locSeg}/_doc/~${p}`,
                    ...(inv.frames ?? []).map(
                      (f) =>
                        `${cleanPrefix}/${ver}/pub${locSeg}/target:${encodeURIComponent(f)}/~${p}`
                    ),
                  ];
                })
              )
            : undefined;

        const remotePurges = targetOrigins.map((targetOrigin) =>
          purgeAdapter.purge({
            tags: tags.length > 0 ? tags.map(toHeaderTag) : undefined,
            prefixes,
            mode: purgeMode,
            origin: targetOrigin,
          })
        );
        const remotePurge = Promise.all(remotePurges).then(() => {});

        if (inv.background) {
          scheduleBackground(remotePurge, activeScope?.execCtx ?? options.ctx);
        } else {
          await remotePurge;
        }
      }

      return {
        l1Evicted,
        l2LocalDeleted,
        storageDeleted,
        rotatedEpoch,
        ...(bumpedScopeEpochs ? { bumpedScopeEpochs } : {}),
      };
    };

    const runRequest = async (): Promise<Response> => {
      attachCacheContext(
        context as CacheAwareMiddlewareContext,
        createCacheContext({
          responseHeaders: context.headers,
          locale: resolvedLocale?.locale ?? null,
          scopeEpochClient: currentRuntime.scopeEpochClient,
          defaultScopeId: currentRuntime.defaultScopeId,
          defaultScopeChannel: currentRuntime.defaultScopeChannel,
          secret: currentRuntime.scopeSecret,
          nowMs: getNowMs,
          onInvalidateL1Tags: (tags) =>
            isolateL1 ? isolateL1.invalidateTags(tags) : 0,
          onInvalidate: coordinatedInvalidate,
        })
      );

      const activeNonce = currentRuntime.cspBridge?.getNonce(context) ?? null;
      const response = await runtimeStorage.run(currentRuntime, () =>
        requestCursorStorage.run(
          {
            tree: rootTree,
            currentRequest: context.request,
            locale: resolvedLocale?.locale ?? null,
            activeCspNonce: activeNonce,
          },
          () => next()
        )
      );

      // Guard: uncached SSR `<Frame>` inside a cached outer route bails out parent
      if (
        currentRuntime.isSsrSubrequest &&
        !currentRuntime.handledByCacheMiddleware &&
        parentCacheScope?.inActionCacheScope
      ) {
        parentCacheScope.dynamicBailout = true;
        parentCacheScope.narrowestScope = "private";
      }

      // Append queued `__rc_ep` Set-Cookie headers onto top-level response (works with 303 redirects!)
      if (
        !currentRuntime.isSsrSubrequest &&
        (currentRuntime.rootCookies.pendingSetCookies.length > 0 ||
          currentRuntime.rootCookies.forceNoStore)
      ) {
        const headers = new Headers(response.headers);
        for (const cookie of currentRuntime.rootCookies.pendingSetCookies) {
          headers.append("set-cookie", cookie);
        }
        headers.set("cache-control", "private, no-store");
        headers.delete("cdn-cache-control");
        headers.delete("cloudflare-cdn-cache-control");
        return new Response(response.body, {
          status: response.status,
          statusText: response.statusText,
          headers,
        });
      }

      return response;
    };

    if (!parentCacheScope) {
      const method = (context.method ?? context.request.method).toUpperCase();
      const effectiveR2 = !cacheEnabled
        ? false
        : options.r2 === false
          ? false
          : (options.r2 ?? requestStorage ?? null);
      const effectiveSharedCache =
        configuredL2 === false
          ? false
          : typeof configuredL2 === "object"
            ? configuredL2
            : null;
      return await runWithCacheContext(
        {
          execCtx: options.ctx ?? null,
          r2: effectiveR2,
          sharedCache: effectiveSharedCache,
          tagManifest: cacheEnabled ? options.tagManifest : false,
          buildVersion,
          userEpoch,
          phase: method === "GET" || method === "HEAD" ? "render" : "action",
          isolated: true,
        },
        runRequest
      );
    }

    if (cacheEnabled && !parentCacheScope.r2 && requestStorage) {
      return await runWithCacheContext({ r2: requestStorage }, runRequest);
    }

    return await runRequest();
  };
}

/**
 * Declarative Remix 3 action / controller middleware implementing the 4-stage
 * L1 LRU -> Singleflight -> L2 `caches.default` -> ALS-bound Stream Tee pipeline.
 */
export function cache(policy: ActionCachePolicy = {}): ActionCacheMiddleware {
  const configuredLife = resolveActionLife(policy);
  const policyKey = JSON.stringify([
    configuredLife,
    policy.storage,
    policy.tagManifest,
    policy.tags,
  ]);
  const hasExplicitScopeChannels = Boolean(
    policy.channel !== undefined ||
    (policy.channels && policy.channels.length > 0) ||
    policy.scopeId !== undefined
  );
  const scope: CacheScope =
    policy.scope ?? (hasExplicitScopeChannels ? "private" : "public");
  const varyByTarget = policy.varyByTarget ?? true;
  const varyByUnnamedFrame = policy.varyByUnnamedFrame ?? false;
  const configuredTags = policy.tags ?? [];
  const maxBytes = Math.max(
    1024,
    Math.floor(policy.maxBytes ?? DEFAULT_MAX_STREAM_BYTES)
  );

  return async (context, next): Promise<Response> => {
    const runtime = runtimeStorage.getStore();
    if (runtime) {
      runtime.handledByCacheMiddleware = true;
    }

    const method = (context.method ?? context.request.method).toUpperCase();
    const existingCtx = getRequestCacheContext();
    const parentActionScope = existingCtx ?? null;

    const buildVersion =
      policy.buildVersion ??
      runtime?.buildVersion ??
      existingCtx?.buildVersion ??
      "v1";
    // An explicit epoch resolver returning null has rejected this request.
    // Do not silently reinstate an inherited identity.
    const baseUserEpoch = runtime
      ? runtime.userEpoch
      : (existingCtx?.userEpoch ??
        reusablePartition(existingCtx?.verifiedScope));
    const prefix =
      policy.prefix ?? runtime?.prefix ?? DEFAULT_SYNTHETIC_CACHE_PREFIX;
    const getNowMs = runtime?.nowMs ?? (() => Date.now());
    const reqUrl = context.url ?? new URL(context.request.url);
    const pathname = reqUrl.pathname;
    const requestOrigin = reqUrl.origin;
    const staticTags = [
      ...new Set([...configuredTags, actionPathTag(requestOrigin, pathname)]),
    ];

    // Non-GET/HEAD mutations pass through untouched while exposing `context.cache` in `"action"` phase
    if (method !== "GET" && method !== "HEAD") {
      const runMutation = async (): Promise<Response> => {
        const cacheCtx = context as CacheAwareMiddlewareContext;
        if (!cacheCtx.cache) {
          attachCacheContext(
            cacheCtx,
            createCacheContext({
              responseHeaders: context.headers,
              locale: runtime?.locale?.locale ?? null,
              scopeEpochClient: runtime?.scopeEpochClient,
              defaultScopeId: runtime?.defaultScopeId,
              defaultScopeChannel: runtime?.defaultScopeChannel,
              secret: runtime?.scopeSecret,
              nowMs: getNowMs,
            })
          );
        }
        return await next();
      };
      if (!existingCtx) {
        return await runWithCacheContext(
          {
            isolated: true,
            phase: "action",
            buildVersion,
            userEpoch: baseUserEpoch,
          },
          runMutation
        );
      }
      return await runMutation();
    }

    const normalizedChannels: string[] | null = hasExplicitScopeChannels
      ? policy.channels && policy.channels.length > 0
        ? [
            ...new Set(
              policy.channels
                .map((c) => c.trim())
                .filter(Boolean)
                .map((c) => normalizeScopeEpochChannel(c))
            ),
          ]
        : [
            normalizeScopeEpochChannel(
              policy.channel ??
                runtime?.defaultScopeChannel ??
                DEFAULT_SCOPE_EPOCH_CHANNEL
            ),
          ]
      : null;

    let resolvedScopeId: string | null = null;
    if (normalizedChannels) {
      const rawId =
        typeof policy.scopeId === "function"
          ? policy.scopeId(context)
          : policy.scopeId;
      resolvedScopeId =
        rawId?.trim() ||
        runtime?.defaultScopeId ||
        existingCtx?.verifiedScope?.id ||
        null;
    }

    let userEpoch: string | null = baseUserEpoch;
    const activeFenceTags: string[] = [];
    if (normalizedChannels) {
      const client = runtime?.scopeEpochClient ?? null;
      if (!resolvedScopeId || !client) {
        // Fail closed when channel-scoped caching is requested without an active scopeId/client
        userEpoch = null;
      } else if (policy.combineWithUserEpoch && !baseUserEpoch) {
        userEpoch = null;
      } else {
        const hashedScope = hashScopeIdentifier(
          "tenant",
          resolvedScopeId,
          runtime?.scopeSecret
        );
        let epochSegment: string;
        if (normalizedChannels.length === 1) {
          const ch = normalizedChannels[0]!;
          const ep =
            getActiveScopeEpoch(resolvedScopeId, ch) ??
            (await client.getEpoch(resolvedScopeId, ch));
          epochSegment =
            ch === DEFAULT_SCOPE_EPOCH_CHANNEL ? ep : `${ch}@${ep}`;
          activeFenceTags.push(`scope-epoch:${resolvedScopeId}:${ch}`);
        } else {
          const entries = await Promise.all(
            normalizedChannels.map(async (ch) => {
              const ep =
                getActiveScopeEpoch(resolvedScopeId!, ch) ??
                (await client.getEpoch(resolvedScopeId!, ch));
              activeFenceTags.push(`scope-epoch:${resolvedScopeId!}:${ch}`);
              return [ch, ep] as const;
            })
          );
          epochSegment = formatCompositeScopeEpoch(Object.fromEntries(entries));
        }
        activeFenceTags.push(`scope-epoch:${resolvedScopeId}:*`);
        const scopeEpochToken = `${hashedScope}:${epochSegment}`;
        userEpoch =
          policy.combineWithUserEpoch && baseUserEpoch
            ? `${baseUserEpoch}+${scopeEpochToken}`
            : scopeEpochToken;
      }
    }

    const bypassRequest =
      context.request.headers.has("range") ||
      (scope === "public" &&
        hasCredentials(context.request.headers, policy.allowPublicCookies));
    const routeEnabled =
      !bypassRequest && policy.enabled !== false && (runtime?.enabled ?? true);
    if (!routeEnabled) {
      const cacheCtx = context as CacheAwareMiddlewareContext;
      if (!cacheCtx.cache) {
        attachCacheContext(
          cacheCtx,
          createCacheContext({
            responseHeaders: context.headers,
            locale: runtime?.locale?.locale ?? null,
            scopeEpochClient: runtime?.scopeEpochClient,
            defaultScopeId: runtime?.defaultScopeId,
            defaultScopeChannel: runtime?.defaultScopeChannel,
            secret: runtime?.scopeSecret,
            nowMs: getNowMs,
          })
        );
      }
      if (parentActionScope?.inActionCacheScope) {
        parentActionScope.dynamicBailout = true;
        parentActionScope.narrowestScope = "private";
      }
      const raw = await next();
      return bypassRequest
        ? stampBypassNoStoreResponse(raw, method, "x-remix-cache")
        : raw;
    }

    const target = readRemixFrameTarget(context.request);
    const l1: L1CacheAdapter | null =
      policy.l1 === false || policy.l1 === null
        ? null
        : isL1CacheAdapter(policy.l1)
          ? policy.l1
          : (runtime?.l1 ?? null);
    const singleflight = runtime?.singleflight ?? null;
    const activeFence =
      policy.fence === false ? null : (runtime?.fence ?? null);
    const useCoalesce =
      !existingCtx?.isOnDemandRevalidate &&
      policy.coalesce !== false &&
      singleflight !== null;
    const sharedCache = resolveSharedCache(
      policy.l2 !== undefined ? policy.l2 : runtime?.l2
    );
    const storageAdapter = runtime?.storage ?? null;
    const storageConfig: RouteStorageOptions | null =
      !policy.storage ||
      scope !== "public" ||
      !storageAdapter ||
      (typeof policy.storage === "object" &&
        policy.storage.ttl !== undefined &&
        !(policy.storage.ttl >= 1))
        ? null
        : policy.storage === true
          ? {}
          : policy.storage;
    const isSsrSubrequest = Boolean(runtime?.isSsrSubrequest);
    const localeInfo = runtime?.locale ?? null;
    const keyLocale =
      localeInfo && !localeInfo.fromUrl ? localeInfo.locale : null;
    const rejectsResponse = (headers: Headers): boolean => {
      if (forbidsStorage(headers, scope === "private")) return true;
      // Only accept variants represented by the synthetic URL or handled by
      // the transport. An origin's arbitrary Vary cannot be stripped on put.
      return (
        headers
          .get("vary")
          ?.split(",")
          .some((value) => {
            switch (value.trim().toLowerCase()) {
              case "accept-encoding":
              case "x-remix-target":
                return false;
              case "x-remix-frame":
                return !varyByUnnamedFrame;
              case "x-remix-top-frame-src":
                return !policy.varyByTopFrameSrc;
              case "accept-language":
                return !keyLocale;
              case "cookie":
              case "authorization":
                return scope !== "private";
              default:
                return true;
            }
          }) ?? false
      );
    };

    const cspBridge = runtime?.cspBridge ?? null;
    const cspSentinel = runtime?.cspSentinel ?? null;
    const realNonce = cspBridge?.getNonce(context) ?? null;
    const activeCsp =
      realNonce && cspSentinel ? { realNonce, sentinel: cspSentinel } : null;

    const runWithSentinelNonce = async <T>(
      fn: () => Promise<T>
    ): Promise<T> => {
      if (
        !activeCsp ||
        !cspBridge ||
        activeCsp.realNonce === activeCsp.sentinel.text
      ) {
        return fn();
      }
      const cursor = requestCursorStorage.getStore();
      const prevCursorNonce = cursor?.activeCspNonce;
      cspBridge.setNonce(context, activeCsp.sentinel.text);
      cspBridge.inheritNonce?.(context.request, activeCsp.sentinel.text);
      if (cursor) {
        cursor.activeCspNonce = activeCsp.sentinel.text;
      }
      try {
        return await fn();
      } finally {
        cspBridge.setNonce(context, activeCsp.realNonce);
        cspBridge.inheritNonce?.(context.request, activeCsp.realNonce);
        if (cursor) {
          cursor.activeCspNonce = prevCursorNonce;
        }
      }
    };

    const patchStreamIfNeeded = (
      body: ReadableStream<Uint8Array> | null,
      outHeaders: Headers,
      forceNoStoreOutward = true
    ): ReadableStream<Uint8Array> | null => {
      if (
        !activeCsp ||
        activeCsp.realNonce === activeCsp.sentinel.text ||
        !isHtmlContentType(outHeaders)
      ) {
        return body;
      }
      outHeaders.delete("content-length");
      if (forceNoStoreOutward && !isSsrSubrequest) {
        outHeaders.set("cache-control", "private, no-store");
        outHeaders.delete("cdn-cache-control");
        outHeaders.delete("cloudflare-cdn-cache-control");
        outHeaders.delete("cache-tag");
        outHeaders.delete("etag");
      }
      if (!body) return null;
      return body.pipeThrough(
        createStreamingNonceReplacer(
          activeCsp.sentinel.bytes,
          activeCsp.realNonce
        )
      );
    };

    // Private scope without a verified userEpoch NEVER reads or writes L1/L2/storage (fail-closed)
    const hasZeroTtl =
      configuredLife !== null &&
      resolveCacheLife(configuredLife).revalidate <= 0;
    const canUseCaches =
      (Boolean(l1) || Boolean(sharedCache) || Boolean(storageConfig)) &&
      (scope === "public" || Boolean(userEpoch)) &&
      !hasZeroTtl;

    const cacheKey = canUseCaches
      ? createFrameCacheKey(context.request, {
          buildVersion,
          cacheEnv:
            existingCtx?.config.cacheEnv ?? getDefaultCacheConfig().cacheEnv,
          scope,
          userEpoch,
          locale: keyLocale,
          varyByTopFrameSrc: policy.varyByTopFrameSrc,
          varyByUnnamedFrame: policy.varyByUnnamedFrame ?? false,
          prefix,
        })
      : null;
    // Keep the URL parseable for path eviction. Only memory and flight keys
    // get the local suffix; neither storage adapter sees process-specific IDs.
    const keyStr = cacheKey
      ? `${cacheKey.url}#${adapterId(sharedCache)}:${adapterId(storageAdapter)}:${adapterId(existingCtx?.r2)}:${policyKey}`
      : null;
    const storageKey =
      storageConfig && cacheKey
        ? toStorageObjectKey(cacheKey.url, {
            prefix: runtime?.storagePrefix,
            version: resolveStoreVersion(
              storageConfig.version ?? DEFAULT_STORAGE_VERSION,
              existingCtx?.config.cacheEnv ?? getDefaultCacheConfig().cacheEnv
            ),
          })
        : null;

    const persistToStorage = async (
      record: SharedCacheRecord,
      headers: Headers,
      receivedAt: number,
      bounds: CacheLifeBounds | undefined
    ): Promise<void> => {
      if (!storageConfig || !storageAdapter || !storageKey) return;
      // The artifact can outlive a PoP entry, but never the data it embeds.
      const writeNow = getNowMs();
      const durable = remainingActionPolicy(
        headers,
        {
          freshSec: Math.floor(storageConfig.ttl ?? DEFAULT_STORAGE_TTL_SEC),
          staleSec: Math.floor(storageConfig.swr ?? DEFAULT_STORAGE_SWR_SEC),
          staleIfErrorSec: 0,
          browser: "",
        },
        writeNow - receivedAt
      );
      const storageTtl = Math.min(
        durable.freshSec,
        bounds?.revalidate ?? Infinity
      );
      if (!(storageTtl > 0)) return;
      const storageSwr = Math.max(
        0,
        Math.min(durable.staleSec, (bounds?.expire ?? Infinity) - storageTtl)
      );
      const meta: StoredResponseMetadata = {
        status: record.status,
        statusText: record.statusText || "OK",
        contentType: headers.get("content-type") ?? "application/octet-stream",
        etag: record.etag,
        headers: record.headers,
        storedAt: record.storedAt,
        freshUntil: writeNow + storageTtl * 1000,
        staleUntil: writeNow + (storageTtl + storageSwr) * 1000,
        ttl: storageTtl,
        swr: storageSwr,
        tags: record.tags,
        nonceOffsets: record.nonceOffsets,
      };
      await writeStoredResponse(storageAdapter, storageKey, record.body, meta);
    };

    const persistRecord = async (
      record: SharedCacheRecord,
      headers: Headers,
      receivedAt: number,
      renderScope: ActiveRequestCacheContext
    ) => {
      const writes: Promise<unknown>[] = [];
      if (sharedCache && cacheKey) {
        writes.push(
          Promise.resolve().then(() =>
            sharedCache.put(cacheKey, toL2Response(record, getNowMs()))
          )
        );
      }
      if (storageConfig) {
        writes.push(
          persistToStorage(
            record,
            headers,
            receivedAt,
            renderScope.storageLifeBounds
          )
        );
      }
      // A failure in the local PoP must not suppress the durable write.
      await Promise.allSettled(writes);
    };

    const triggerBackgroundRefresh = (): void => {
      if (method !== "GET" || !singleflight || !runtime || !keyStr) return;
      const releaseRefresh = singleflight.tryAcquireRefresh(keyStr);
      if (!releaseRefresh) return;

      const bgStartedAt = activeFence?.beginRender(getNowMs()) ?? getNowMs();
      const current = captureRefresh(`action:${keyStr}`);
      const storedAt = getFreshCacheTimestamp(staticTags);
      const bgRuntime: InternalRemixCacheRuntime | null = runtime
        ? {
            ...runtime,
            isSsrSubrequest: false,
            handledByCacheMiddleware: false,
            rootCookies: { pendingSetCookies: [], forceNoStore: false },
            rootTree: {
              ...runtime.rootTree,
              prefetchOriginRequests: new WeakSet<Request>(),
              prefetchedFrames: new Map(),
              seededData: new Map(),
            },
          }
        : null;
      const bgTask = (async () => {
        try {
          const bgScope = createChildActionScope(
            existingCtx ?? null,
            scope,
            buildVersion,
            userEpoch,
            "render"
          );
          const freshRes = await runWithExistingCacheContext(
            bgScope,
            async () => {
              if (configuredLife !== null) cacheLife(configuredLife);
              if (storageConfig) bgScope.storageLifeBounds = {};
              if (staticTags.length > 0) cacheTag(...staticTags);
              const invokeNext = () => Promise.resolve(next());
              return await runWithSentinelNonce(() =>
                bgRuntime
                  ? runtimeStorage.run(bgRuntime, invokeNext)
                  : invokeNext()
              );
            }
          );
          const receivedAt = getNowMs();
          if (bgScope.pendingChildren.length > 0) {
            await Promise.allSettled(bgScope.pendingChildren);
          }
          if (
            bgScope.dynamicBailout ||
            freshRes.status !== 200 ||
            !freshRes.body ||
            rejectsResponse(freshRes.headers)
          ) {
            void freshRes.body?.cancel();
            return;
          }
          const bytes = await runWithExistingCacheContext(bgScope, () =>
            readResponseBytesBounded(freshRes, maxBytes)
          );
          if (!bytes) return;
          if (bgScope.pendingChildren.length > 0) {
            await Promise.allSettled(bgScope.pendingChildren);
          }
          const eff = remainingActionPolicy(
            freshRes.headers,
            runWithExistingCacheContext(bgScope, () =>
              computeEffectivePolicy(policy, configuredLife)
            ),
            getNowMs() - receivedAt
          );
          const tags = [...bgScope.collectedTags];
          const staleByMutation =
            activeFence?.isStaleRender(
              bgStartedAt,
              [...tags, ...activeFenceTags],
              pathname,
              requestOrigin
            ) ?? false;
          if (
            bgScope.dynamicBailout ||
            !current() ||
            staleByMutation ||
            (policy.tagManifest !== false &&
              evaluateIsolateTagStateSync(tags, storedAt) !== "fresh") ||
            eff.freshSec <= 0 ||
            (scope === "public" && bgScope.narrowestScope === "private")
          ) {
            return;
          }
          const bgNonceOffsets =
            activeCsp && isHtmlContentType(freshRes.headers)
              ? findNonceOffsets(bytes, activeCsp.sentinel.bytes)
              : undefined;
          const record: SharedCacheRecord = {
            status: 200,
            statusText: freshRes.statusText,
            headers: extractCleanHeaders(freshRes.headers),
            etag: freshRes.headers.get("etag"),
            body: bytes,
            scope,
            ttl: eff.freshSec,
            swr: eff.staleSec,
            tags,
            storedAt,
            nonceOffsets: bgNonceOffsets,
          };
          l1?.set(keyStr, record, getNowMs());
          await persistRecord(record, freshRes.headers, receivedAt, bgScope);
        } catch {
          // Keep existing stale L1 / storage entry intact on background refresh error
        } finally {
          releaseRefresh();
        }
      })();
      scheduleBackground(bgTask, existingCtx?.execCtx);
    };

    const formatStoredStreamResponse = (
      meta: StoredResponseMetadata,
      body: ReadableStream<Uint8Array>,
      status: "STORAGE-HIT" | "STORAGE-STALE",
      backfillTtl: number,
      swr: number
    ): Response => {
      const outHeaders = new Headers(meta.headers as [string, string][]);
      stripInternalRcHeaders(outHeaders);
      outHeaders.set("x-remix-cache", status);
      outHeaders.set(
        "cache-control",
        backfillTtl > 0 && policy.stale !== undefined && policy.stale > 0
          ? `public, max-age=${Math.min(backfillTtl, Math.floor(policy.stale))}`
          : "public, max-age=0, must-revalidate"
      );
      const cdnParts = ["public", `max-age=${backfillTtl}`];
      if (swr > 0) cdnParts.push(`stale-while-revalidate=${swr}`);
      outHeaders.set("cdn-cache-control", cdnParts.join(", "));
      if (meta.tags.length > 0) {
        outHeaders.set("cache-tag", meta.tags.map(toHeaderTag).join(","));
      }
      applyLocaleOutwardHeaders(outHeaders, localeInfo);
      applyFrameVaryHeaders(outHeaders, {
        varyByTarget,
        varyByUnnamedFrame,
        target,
      });
      if (method === "HEAD") {
        void body.cancel().catch(() => {});
        patchStreamIfNeeded(null, outHeaders);
        return new Response(null, {
          status: meta.status,
          statusText: meta.statusText,
          headers: outHeaders,
        });
      }
      const wireBody = patchStreamIfNeeded(body, outHeaders);
      return new Response(wireBody, {
        status: meta.status,
        statusText: meta.statusText,
        headers: outHeaders,
      });
    };

    // ── STAGE 1: Synchronous Isolate L1 LRU Lookup (~0.01ms, zero async I/O) ─
    if (l1 && keyStr && !existingCtx?.isOnDemandRevalidate) {
      const now = getNowMs();
      const l1Match = l1.get(keyStr, now);
      if (l1Match) {
        const { entry, state } = l1Match;
        const pendingReval =
          entry.tags.length > 0 && hasPendingRevalidatedTag(entry.tags);
        const syncTagState = pendingReval
          ? "expired"
          : (policy.tagManifest === false
              ? () => "fresh" as const
              : evaluateIsolateTagStateSync)(entry.tags, entry.storedAt, now);

        if (syncTagState === "expired") {
          l1.delete(keyStr);
        } else {
          const effectiveState = syncTagState === "stale" ? "stale" : state;
          // An L2 backfill keeps the original storedAt for tag checks. Its
          // remaining lifetime starts at insertion, so prefer L1's deadlines.
          const freshUntil =
            entry.freshUntil ?? entry.storedAt + entry.ttl * 1000;
          const staleUntil = entry.staleUntil ?? freshUntil + entry.swr * 1000;
          const ttl =
            effectiveState === "fresh"
              ? Math.max(0, Math.ceil((freshUntil - now) / 1000))
              : 0;
          const swr =
            syncTagState === "stale"
              ? 0
              : Math.max(0, Math.ceil((staleUntil - now) / 1000) - ttl);
          bubbleChildScopeToParent(parentActionScope, {
            bailedOut: false,
            scope: entry.scope,
            ttl,
            swr,
            tags: entry.tags,
          });

          // Single-runner background SWR refresh on `L1-STALE`
          if (effectiveState === "stale") {
            triggerBackgroundRefresh();
          }

          return formatRecordClientResponse(
            { ...entry, ttl, swr },
            context.request,
            method,
            effectiveState === "fresh" ? "L1-HIT" : "L1-STALE",
            {
              staleBrowserSec: Math.min(ttl, policy.stale ?? 0),
              varyByTarget,
              varyByUnnamedFrame,
              target,
              isSsrSubrequest,
              csp: activeCsp,
              locale: localeInfo,
            }
          );
        }
      }
    }

    // Shared outward header normalization for L2 hits (fresh GET/HEAD/oversized).
    const formatL2HitHeaders = (
      outHeaders: Headers,
      ttl: number,
      swr: number,
      tags: readonly string[]
    ): Headers => {
      stripInternalRcHeaders(outHeaders);
      outHeaders.set("x-remix-cache", "L2-HIT");
      if (scope === "private") {
        outHeaders.set("cache-control", "private, max-age=0, must-revalidate");
        outHeaders.delete("cdn-cache-control");
        outHeaders.delete("cloudflare-cdn-cache-control");
        outHeaders.delete("cache-tag");
        appendVaryHeader(outHeaders, "Cookie", "Authorization");
      } else {
        outHeaders.set(
          "cache-control",
          ttl > 0 && policy.stale !== undefined && policy.stale > 0
            ? `public, max-age=${Math.min(ttl, Math.floor(policy.stale))}`
            : "public, max-age=0, must-revalidate"
        );
        const cdnParts = ["public", `max-age=${ttl}`];
        if (swr > 0) {
          cdnParts.push(`stale-while-revalidate=${swr}`);
        }
        outHeaders.set("cdn-cache-control", cdnParts.join(", "));
        if (tags.length > 0) {
          outHeaders.set("cache-tag", tags.map(toHeaderTag).join(","));
        } else {
          outHeaders.delete("cache-tag");
        }
      }
      applyLocaleOutwardHeaders(outHeaders, localeInfo);
      applyFrameVaryHeaders(outHeaders, {
        varyByTarget,
        varyByUnnamedFrame,
        target,
      });
      return outHeaders;
    };

    // ── STAGE 2-4: Leader execution (L2 match -> SSR Stream Tee -> L1 -> Followers -> L2) ─
    const runAsLeader = async (
      flightHandle: InflightHandle | null,
      streamOnly = false
    ): Promise<Response> => {
      // A purge or forced render may also win while we wait on the lower tiers.
      const renderStartedAt =
        activeFence?.beginRender(getNowMs()) ?? getNowMs();
      const current = keyStr
        ? captureRefresh(
            `action:${keyStr}`,
            method === "GET" && existingCtx?.isOnDemandRevalidate
          )
        : undefined;
      const superseded = (tags: Iterable<string>) =>
        current?.() === false ||
        activeFence?.isStaleRender(
          renderStartedAt,
          [...tags, ...activeFenceTags],
          pathname,
          requestOrigin
        ) === true;
      // 2A. Check L2 `caches.default` ONCE for the entire coalesced group
      if (
        sharedCache &&
        cacheKey &&
        keyStr &&
        !existingCtx?.isOnDemandRevalidate
      ) {
        const l2Hit = await sharedCache.match(cacheKey).catch(() => undefined);
        if (l2Hit) {
          const storedTtl = Number(l2Hit.headers.get("x-rc-ttl") ?? 0);
          const basePolicy = computeEffectivePolicy(policy, configuredLife);
          const storedSwr = Math.min(
            basePolicy.staleSec,
            Number(l2Hit.headers.get("x-rc-swr") ?? 0)
          );
          const storedAt = Number(l2Hit.headers.get("x-rc-stored-at") ?? 0);
          const filledAt = Number(
            l2Hit.headers.get("x-rc-filled-at") ?? storedAt
          );
          const storedTags = parseCsvTags(l2Hit.headers.get("x-rc-tags"));

          const pendingReval =
            storedTags.length > 0 && hasPendingRevalidatedTag(storedTags);
          const tagState =
            !pendingReval && storedTags.length > 0 && storedAt > 0
              ? await (
                  policy.tagManifest === false
                    ? async () => "fresh" as const
                    : evaluateTagState
                )(storedTags, storedAt, {
                  r2: existingCtx?.r2 ?? null,
                })
              : pendingReval
                ? "expired"
                : "fresh";

          const effectiveTtl = Math.min(storedTtl, basePolicy.freshSec);
          const freshUntil = filledAt + effectiveTtl * 1000;
          const isFresh =
            l2Hit.status === 200 &&
            !rejectsResponse(l2Hit.headers) &&
            tagState === "fresh" &&
            effectiveTtl > 0 &&
            getNowMs() < freshUntil;
          // Buffer only for an L1 fill or a follower. Reading the body can
          // consume the remaining TTL, so decide reuse after that read.
          const maxItem = l1?.maxItemBytes ?? 256 * 1024;
          const bytes =
            isFresh &&
            method === "GET" &&
            !streamOnly &&
            (l1 || flightHandle) &&
            !(Number(l2Hit.headers.get("content-length")) > maxItem)
              ? await readResponseBytesBounded(l2Hit.clone(), maxItem)
              : null;
          const checkedAt = getNowMs();
          if (
            isFresh &&
            bytes !== undefined &&
            checkedAt < freshUntil &&
            !superseded(storedTags) &&
            !hasPendingRevalidatedTag(storedTags) &&
            (policy.tagManifest === false ||
              evaluateIsolateTagStateSync(storedTags, storedAt, checkedAt) ===
                "fresh")
          ) {
            const effTtl = Math.min(
              effectiveTtl,
              Math.ceil((freshUntil - checkedAt) / 1000)
            );
            bubbleChildScopeToParent(parentActionScope, {
              bailedOut: false,
              scope,
              ttl: effTtl,
              swr: storedSwr,
              tags: storedTags,
            });

            if (!bytes) {
              flightHandle?.settle({ kind: "l2-stream-only" });
              const outHeaders = formatL2HitHeaders(
                new Headers(l2Hit.headers),
                effTtl,
                storedSwr,
                storedTags
              );
              if (method === "HEAD") void l2Hit.body?.cancel().catch(() => {});
              const wireStream = patchStreamIfNeeded(
                method === "HEAD" ? null : l2Hit.body,
                outHeaders
              );
              return new Response(wireStream, {
                status: l2Hit.status,
                statusText: l2Hit.statusText,
                headers: outHeaders,
              });
            }

            const l2Offsets = parseNonceOffsetsHeader(
              l2Hit.headers.get(NONCE_OFFSETS_HEADER)
            );
            void l2Hit.body?.cancel().catch(() => {});
            const record: SharedCacheRecord = {
              status: l2Hit.status,
              statusText: l2Hit.statusText,
              headers: extractCleanHeaders(l2Hit.headers),
              etag: l2Hit.headers.get("etag"),
              body: bytes,
              scope,
              ttl: effTtl,
              swr: storedSwr,
              tags: storedTags,
              storedAt: storedAt > 0 ? storedAt : getNowMs(),
              nonceOffsets:
                l2Offsets.length > 0
                  ? l2Offsets
                  : activeCsp && isHtmlContentType(l2Hit.headers)
                    ? findNonceOffsets(bytes, activeCsp.sentinel.bytes)
                    : undefined,
            };

            // Keep the exact deadline even when wire-level TTL rounds up.
            l1?.set(
              keyStr,
              record,
              Math.min(checkedAt, freshUntil - effTtl * 1000)
            );
            flightHandle?.settle({ kind: "record", record });

            return formatRecordClientResponse(
              record,
              context.request,
              "GET",
              "L2-HIT",
              {
                staleBrowserSec: policy.stale,
                varyByTarget,
                varyByUnnamedFrame,
                target,
                isSsrSubrequest,
                csp: activeCsp,
                locale: localeInfo,
              }
            );
          }

          void l2Hit.body?.cancel().catch(() => {});
        }
      }

      // 2A.5. Durable `CacheStorageAdapter` lookup + automatic L1/L2 backfill
      if (
        storageConfig &&
        storageAdapter &&
        storageKey &&
        keyStr &&
        !existingCtx?.isOnDemandRevalidate
      ) {
        const stored = await readStoredResponse(storageAdapter, storageKey, {
          maxBufferBytes: streamOnly
            ? 0
            : (storageConfig.maxBufferBytes ?? maxBytes),
          ttl: storageConfig.ttl ?? DEFAULT_STORAGE_TTL_SEC,
          swr: storageConfig.swr ?? DEFAULT_STORAGE_SWR_SEC,
          now: getNowMs,
          tagStore: existingCtx?.r2 ?? storageAdapter,
          tagManifest: policy.tagManifest,
        });
        if (stored && superseded(stored.meta.tags)) {
          if (stored.kind === "stream")
            void stored.body.cancel().catch(() => {});
        } else if (stored) {
          const now = getNowMs();
          const basePolicy = computeEffectivePolicy(policy, configuredLife);
          const remainingFreshSec = Math.max(
            0,
            Math.floor((stored.meta.freshUntil - now) / 1000)
          );
          const backfillTtl =
            stored.state === "stale"
              ? 0
              : Math.min(basePolicy.freshSec, remainingFreshSec);
          const backfillSwr = Math.min(
            basePolicy.staleSec,
            Math.max(
              0,
              Math.floor((stored.meta.staleUntil - now) / 1000) - backfillTtl
            )
          );
          const status: "STORAGE-HIT" | "STORAGE-STALE" =
            stored.state === "fresh" ? "STORAGE-HIT" : "STORAGE-STALE";

          bubbleChildScopeToParent(parentActionScope, {
            bailedOut: false,
            scope: "public",
            ttl: backfillTtl,
            swr: backfillSwr,
            tags: stored.meta.tags,
          });

          if (stored.kind === "stream") {
            flightHandle?.settle({ kind: "l2-stream-only" });
            if (stored.state === "stale") {
              triggerBackgroundRefresh();
            }
            return formatStoredStreamResponse(
              stored.meta,
              stored.body,
              status,
              backfillTtl,
              backfillSwr
            );
          }

          const record: SharedCacheRecord = {
            status: stored.meta.status,
            statusText: stored.meta.statusText,
            headers: stored.meta.headers,
            etag: stored.meta.etag,
            body: stored.body,
            scope: "public",
            ttl: backfillTtl,
            swr: backfillSwr,
            tags: stored.meta.tags,
            storedAt: stored.meta.storedAt,
            nonceOffsets: stored.meta.nonceOffsets,
          };

          if (stored.state === "fresh" && !streamOnly && backfillTtl > 0) {
            l1?.set(keyStr, record, now);
            if (sharedCache && cacheKey) {
              scheduleBackground(
                sharedCache.put(cacheKey, toL2Response(record, now)),
                existingCtx?.execCtx
              );
            }
          }

          flightHandle?.settle({ kind: "record", record });
          if (stored.state === "stale") {
            triggerBackgroundRefresh();
          }
          return formatRecordClientResponse(
            record,
            context.request,
            method,
            status,
            {
              staleBrowserSec: policy.stale,
              varyByTarget,
              varyByUnnamedFrame,
              target,
              isSsrSubrequest,
              csp: activeCsp,
              locale: localeInfo,
            }
          );
        }
      }

      // 2B. Cache MISS (or standalone header-only mode): open child action scope
      const storedAt = getFreshCacheTimestamp(staticTags);
      const scopeState = createChildActionScope(
        existingCtx ?? null,
        scope,
        buildVersion,
        userEpoch,
        "render"
      );

      const usedSentinelForMiss = Boolean(
        activeCsp &&
        canUseCaches &&
        activeCsp.realNonce !== activeCsp.sentinel.text
      );
      let response: Response;
      try {
        response = await runWithExistingCacheContext(scopeState, async () => {
          const cacheCtx = context as CacheAwareMiddlewareContext;
          if (!cacheCtx.cache) {
            attachCacheContext(
              cacheCtx,
              createCacheContext({
                responseHeaders: context.headers,
                locale: localeInfo?.locale ?? null,
              })
            );
          }
          if (configuredLife !== null) {
            cacheLife(configuredLife);
          }
          if (storageConfig) scopeState.storageLifeBounds = {};
          if (staticTags.length > 0) {
            cacheTag(...staticTags);
          }
          return usedSentinelForMiss
            ? await runWithSentinelNonce(() => Promise.resolve(next()))
            : await next();
        });
      } catch (error) {
        flightHandle?.settle({ kind: "bypass" });
        throw error;
      }

      const receivedAt = getNowMs();
      const remainingPolicy = () =>
        remainingActionPolicy(
          response.headers,
          computeEffectivePolicy(policy, configuredLife),
          getNowMs() - receivedAt
        );
      let bubbledToParent = false;
      const bubbleFinalToParent = (forcedBailout = false): void => {
        if (bubbledToParent) return;
        bubbledToParent = true;
        const eff = runWithExistingCacheContext(scopeState, remainingPolicy);
        const effectiveScope: CacheScope =
          scope === "private" || scopeState.narrowestScope === "private"
            ? "private"
            : "public";
        const bailed =
          forcedBailout ||
          scopeState.dynamicBailout ||
          eff.freshSec <= 0 ||
          (effectiveScope === "private" &&
            parentActionScope?.narrowestScope === "public");
        bubbleChildScopeToParent(parentActionScope, {
          bailedOut: bailed,
          scope: effectiveScope,
          ttl: eff.freshSec,
          swr: eff.staleSec,
          tags: scopeState.collectedTags,
        });
      };

      const existingCc = (
        response.headers.get("cache-control") ?? ""
      ).toLowerCase();
      const hasAnyStore = Boolean(l1 || sharedCache || storageConfig);

      // Fail-closed synchronous checks
      if (
        !CACHEABLE_STATUS_CODES.has(response.status) ||
        superseded(scopeState.collectedTags) ||
        rejectsResponse(response.headers)
      ) {
        flightHandle?.settle({ kind: "bypass" });
        bubbleFinalToParent(true);
        if (hasAnyStore || usedSentinelForMiss) {
          const outHeaders = new Headers(response.headers);
          outHeaders.set("cache-control", "private, no-store");
          stripCdnCacheHeaders(outHeaders);
          if (hasAnyStore) outHeaders.set("x-remix-cache", "BYPASS");
          applyLocaleOutwardHeaders(outHeaders, localeInfo);
          const wireBody =
            method === "HEAD"
              ? null
              : usedSentinelForMiss
                ? patchStreamIfNeeded(response.body, outHeaders, false)
                : response.body;
          if (method === "HEAD") {
            void response.body?.cancel();
          }
          return new Response(wireBody, {
            status: response.status,
            statusText: response.statusText,
            headers: outHeaders,
          });
        }
        return response;
      }

      const headers = new Headers(response.headers);
      applyLocaleOutwardHeaders(headers, localeInfo);
      applyFrameVaryHeaders(headers, {
        varyByTarget,
        varyByUnnamedFrame,
        target,
      });

      const syncDynamicBailout = runWithExistingCacheContext(scopeState, () =>
        isNoStore()
      );
      const effective = runWithExistingCacheContext(scopeState, () =>
        responsePolicy(
          response.headers,
          computeEffectivePolicy(policy, configuredLife)
        )
      );
      if (syncDynamicBailout || !(effective.freshSec > 0)) {
        flightHandle?.settle({ kind: "bypass" });
        bubbleFinalToParent(true);
        headers.set("cache-control", "private, no-store");
        headers.delete("cdn-cache-control");
        headers.delete("cloudflare-cdn-cache-control");
        headers.delete("cache-tag");
        if (hasAnyStore) headers.set("x-remix-cache", "BYPASS");
        const wireBody =
          method === "HEAD"
            ? null
            : usedSentinelForMiss
              ? patchStreamIfNeeded(response.body, headers, false)
              : response.body;
        if (method === "HEAD") {
          void response.body?.cancel();
        }
        return new Response(wireBody, {
          status: response.status,
          statusText: response.statusText,
          headers,
        });
      }

      const syncScope = runWithExistingCacheContext(scopeState, () =>
        getCollectedScope()
      );
      const isEffectivePrivate =
        scope === "private" ||
        syncScope === "private" ||
        existingCc.includes("private");

      const collectedTags = runWithExistingCacheContext(scopeState, () =>
        getCollectedTags()
      );

      if (isEffectivePrivate) {
        headers.set("cache-control", "private, max-age=0, must-revalidate");
        headers.delete("cdn-cache-control");
        headers.delete("cloudflare-cdn-cache-control");
        headers.delete("cache-tag");
        appendVaryHeader(headers, "Cookie", "Authorization");
      } else {
        headers.set(
          "cache-control",
          boundMaxAge(effective.browser, effective.freshSec)
        );
        headers.delete("cloudflare-cdn-cache-control");
        const cdnParts = ["public", `max-age=${effective.freshSec}`];
        if (effective.staleSec > 0) {
          cdnParts.push(`stale-while-revalidate=${effective.staleSec}`);
        }
        headers.set("cdn-cache-control", cdnParts.join(", "));
        if (collectedTags.length > 0) {
          const mergedTags = mergeCacheTagHeader(
            headers.get("cache-tag"),
            collectedTags
          );
          if (mergedTags) {
            headers.set("cache-tag", mergedTags);
          }
        }
      }

      // 2C. Abort-safe Streaming Tee -> pendingChildren -> Fence -> L1 -> Wake Followers -> L2 + Storage
      const eligibleForStore =
        Boolean(keyStr && (l1 || sharedCache || storageConfig)) &&
        method === "GET" &&
        response.status === 200 &&
        response.body !== null &&
        effective.freshSec > 0 &&
        !(isEffectivePrivate && scope === "public") &&
        !(isEffectivePrivate && !userEpoch);

      if (eligibleForStore && keyStr && response.body) {
        headers.set("x-remix-cache", "MISS");
        // A lazy stream can call noStore() or dispatch an uncached child after
        // this Response is handed to the client. Keep the first public response
        // reusable only by the package's own commit path; browsers and external
        // shared caches must not reuse bytes whose final policy is still open.
        if (!isEffectivePrivate) appendVaryHeader(headers, "*");

        const scopedStream = wrapStreamWithCacheScope(
          response.body,
          scopeState,
          () => bubbleFinalToParent(false)
        );
        const [clientStream, cacheStream] = scopedStream.tee();

        // If leader's client aborts mid-render, immediately release followers to elect a new leader
        const onLeaderAbort = () => flightHandle?.settle({ kind: "retry" });
        context.request.signal.addEventListener("abort", onLeaderAbort, {
          once: true,
        });

        const drainAndCommit = runWithExistingCacheContext(
          scopeState,
          async () => {
            const reader = cacheStream.getReader();
            const chunks: Uint8Array[] = [];
            let totalBytes = 0;

            try {
              while (true) {
                const { done, value } = await reader.read();
                if (done) break;

                totalBytes += value.byteLength;
                if (context.request.signal.aborted) {
                  scopeState.dynamicBailout = true;
                  flightHandle?.settle({ kind: "retry" });
                  void reader.cancel().catch(() => {});
                  bubbleFinalToParent(true);
                  return;
                }
                if (totalBytes > maxBytes) {
                  scopeState.dynamicBailout = true;
                  flightHandle?.settle({ kind: "bypass" });
                  void reader.cancel().catch(() => {});
                  bubbleFinalToParent(true);
                  return;
                }
                chunks.push(value);
              }

              // Deterministically await nested SSR `<Frame>` tee branches before reading final constraints
              if (scopeState.pendingChildren.length > 0) {
                await Promise.allSettled(scopeState.pendingChildren);
              }

              const finalEffective = remainingPolicy();
              const finalScope = getCollectedScope();
              const finalTags = getCollectedTags();
              const staleByMutation = superseded(finalTags);
              const finalBailed =
                scopeState.dynamicBailout ||
                context.request.signal.aborted ||
                (policy.tagManifest !== false &&
                  evaluateIsolateTagStateSync(finalTags, storedAt) !==
                    "fresh") ||
                finalEffective.freshSec <= 0 ||
                (finalScope === "private" && scope === "public");

              bubbleFinalToParent(finalBailed || staleByMutation);

              if (finalBailed || staleByMutation) {
                flightHandle?.settle({
                  kind: context.request.signal.aborted ? "retry" : "bypass",
                });
                return;
              }

              const payload = new Uint8Array(new ArrayBuffer(totalBytes));
              let offset = 0;
              for (const chunk of chunks) {
                payload.set(chunk, offset);
                offset += chunk.byteLength;
              }

              const nonceOffsets =
                activeCsp && isHtmlContentType(response.headers)
                  ? findNonceOffsets(payload, activeCsp.sentinel.bytes)
                  : undefined;
              const record: SharedCacheRecord = {
                status: 200,
                statusText: response.statusText,
                headers: extractCleanHeaders(response.headers),
                etag: response.headers.get("etag"),
                body: payload,
                scope,
                ttl: finalEffective.freshSec,
                swr: finalEffective.staleSec,
                tags: finalTags,
                storedAt,
                nonceOffsets,
              };

              // 1. Populate L1 synchronously (if <= maxItemBytes)
              l1?.set(keyStr, record, getNowMs());

              // 2. Wake all coalesced followers BEFORE awaiting async L2 `caches.default.put()`!
              flightHandle?.settle({ kind: "record", record });

              // 3. Persist to PoP L2 Cache API & opt-in durable `CacheStorageAdapter`
              await persistRecord(
                record,
                response.headers,
                receivedAt,
                scopeState
              );
            } catch {
              scopeState.dynamicBailout = true;
              bubbleFinalToParent(true);
              flightHandle?.settle({ kind: "bypass" });
            } finally {
              context.request.signal.removeEventListener(
                "abort",
                onLeaderAbort
              );
            }
          }
        );

        // Register child drain promise on parent `<Frame>` scope + pin in `ctx.waitUntil()`
        if (parentActionScope?.inActionCacheScope) {
          parentActionScope.pendingChildren.push(drainAndCommit);
        }
        scheduleBackground(drainAndCommit, scopeState.execCtx);

        const wireClientStream = usedSentinelForMiss
          ? patchStreamIfNeeded(clientStream, headers)
          : clientStream;
        return new Response(wireClientStream, {
          status: response.status,
          statusText: response.statusText,
          headers,
        });
      }

      // Non-store path (no L1/L2, HEAD, or private without epoch)
      flightHandle?.settle({ kind: "bypass" });
      if (hasAnyStore) {
        headers.set(
          "x-remix-cache",
          isEffectivePrivate && !userEpoch ? "BYPASS" : "MISS"
        );
      }

      if (parentActionScope && response.body && method !== "HEAD") {
        const wrapped = wrapStreamWithCacheScope(
          response.body,
          scopeState,
          () => bubbleFinalToParent(false)
        );
        const wireWrapped = usedSentinelForMiss
          ? patchStreamIfNeeded(wrapped, headers)
          : wrapped;
        return new Response(wireWrapped, {
          status: response.status,
          statusText: response.statusText,
          headers,
        });
      }

      bubbleFinalToParent(false);
      if (method === "HEAD") {
        void response.body?.cancel();
        if (usedSentinelForMiss) patchStreamIfNeeded(null, headers);
        return new Response(null, {
          status: response.status,
          statusText: response.statusText,
          headers,
        });
      }
      const wireBody = usedSentinelForMiss
        ? patchStreamIfNeeded(response.body, headers)
        : response.body;
      return new Response(wireBody, {
        status: response.status,
        statusText: response.statusText,
        headers,
      });
    };

    // ── STAGE 2: `HEAD` joins active `GET` flights without ever leading ─────
    if (method === "HEAD") {
      const activeGetFlight =
        useCoalesce && keyStr ? singleflight.peek(keyStr, getNowMs()) : null;
      if (activeGetFlight && keyStr && singleflight) {
        const outcome = await singleflight.waitForLeader(
          keyStr,
          activeGetFlight
        );
        if (outcome.kind === "record") {
          bubbleChildScopeToParent(parentActionScope, {
            bailedOut: false,
            scope: outcome.record.scope,
            ttl: outcome.record.ttl,
            swr: outcome.record.swr,
            tags: outcome.record.tags,
          });
          return formatRecordClientResponse(
            outcome.record,
            context.request,
            "HEAD",
            "COALESCED",
            {
              staleBrowserSec: policy.stale,
              varyByTarget,
              varyByUnnamedFrame,
              target,
              isSsrSubrequest,
              csp: activeCsp,
              locale: localeInfo,
            }
          );
        }
      }
      return runAsLeader(null, true);
    }

    if (!useCoalesce || !keyStr || !canUseCaches) {
      return runAsLeader(null);
    }

    // ── STAGE 3: Bounded 2-attempt Singleflight Leader/Follower Loop ────────
    for (let attempt = 0; attempt < 2; attempt++) {
      const slot = singleflight.joinOrLead(keyStr, getNowMs());
      if (slot.role === "leader") {
        return runAsLeader(slot.handle);
      }

      const outcome = await singleflight.waitForLeader(keyStr, slot.handle);

      if (outcome.kind === "record") {
        bubbleChildScopeToParent(parentActionScope, {
          bailedOut: false,
          scope: outcome.record.scope,
          ttl: outcome.record.ttl,
          swr: outcome.record.swr,
          tags: outcome.record.tags,
        });
        return formatRecordClientResponse(
          outcome.record,
          context.request,
          "GET",
          "COALESCED",
          {
            staleBrowserSec: policy.stale,
            varyByTarget,
            varyByUnnamedFrame,
            target,
            isSsrSubrequest,
            csp: activeCsp,
            locale: localeInfo,
          }
        );
      }

      if (outcome.kind === "l2-stream-only") {
        return runAsLeader(null, true);
      }

      if (outcome.kind === "bypass") {
        return runAsLeader(null);
      }
      // `outcome.kind === "retry"` -> loop once so follower #2 becomes the new leader!
    }

    return runAsLeader(null);
  };
}
