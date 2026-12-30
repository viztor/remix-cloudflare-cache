/**
 * Per-request AsyncLocalStorage context unifying all cache layers, React 19
 * `cacheSignal()`, Next.js 16 `cacheLife()` minimum-wins propagation, detached
 * SWR observation scopes, and Server Action revalidation batching.
 *
 * Every incoming request (public HTML, public API, private route handler, or
 * Server Action mutation) enters `runWithCacheContext(...)` or
 * `runWithActionContext(...)` at the boundary so:
 * - Layer 1 (`requestCache`) gets an isolated per-request `WeakMap`+`Map` trie.
 * - Layer 2 (`cachedLoader` / `cacheTag` / `cacheLife`) shares `waitUntil`, R2,
 *   deduped tag-manifest reads, and propagates tags (union) and `cacheLife`
 *   (minimum-wins) up to enclosing HTML / API responses.
 * - Background SWR refreshes run inside `runWithDetachedCacheObservations(...)`
 *   so refreshing a stale entry never mutates the response currently serving stale.
 * - Server Actions (`phase: "action"`) enable `updateTag()`, `refresh()`,
 *   read-your-own-writes (`pendingRevalidatedTags`), and batched edge purges
 *   drained strictly AFTER durable tag-manifest writes complete.
 */

import { AsyncLocalStorage } from "node:async_hooks";

import { parseCsvTags, toHeaderTag } from "./http-utils.ts";
import { resolveCacheConfig, resolveCacheLife } from "./types.ts";
import type {
  CacheLife,
  CacheLifeProfileName,
  CacheRuntimeConfig,
  EdgeInvalidatorMap,
  EdgePolicy,
  ExecutionContextLike,
  R2BucketLike,
  ResolvedCacheConfig,
  ResolvedCacheLife,
  SharedCacheLike,
  TagManifestEntry,
  VerifiedScopeIdentity,
} from "./types.ts";

export type RequestExecutionPhase = "render" | "action" | "route-handler";

export type ActionRevalidationKind =
  | "none"
  | "dynamic-only"
  | "static-and-dynamic";

export type CacheLifeBounds = {
  stale?: number;
  revalidate?: number;
  expire?: number;
};

export type PendingEdgeInvalidation = Readonly<{
  tags: readonly string[];
  mode: "invalidate" | "purge";
  targets?: readonly string[];
  edgeInvalidators: EdgeInvalidatorMap;
  /** Durable data/tag-manifest write that MUST succeed before edge purge fires. */
  dataInvalidation: Promise<boolean>;
}>;

/** Runtime toggle / sub-feature configuration for O(1) tag-manifest checks and writes. */
export type TagManifestRuntimeOptions = {
  /** Enable/disable tag-manifest checks and durable writes (`true` by default). */
  enabled?: boolean;
  /** Enable/disable O(1) `_snapshot/manifest.json` cold-isolate compaction (`true` by default). */
  snapshot?: boolean;
};

export type RequestCacheContextInput = {
  execCtx?: ExecutionContextLike | null;
  /** Durable R2/storage bucket (`false` explicitly disables inherited R2 in nested scopes). */
  r2?: R2BucketLike | false | null;
  /** PoP shared Cache API (`false` explicitly disables `caches.default` fallback!). */
  sharedCache?: SharedCacheLike | false | null;
  /** Toggle tag-manifest checks/writes (`false` disables tag-manifest completely for this scope). */
  tagManifest?: boolean | TagManifestRuntimeOptions;
  edgeInvalidators?: EdgeInvalidatorMap | null;
  config?: CacheRuntimeConfig | null;
  /** Unique token identifying this request's Workers IoContext for in-flight coalescing. */
  requestToken?: object;
  /** When true, starts a fresh per-request memo trie, tag set, and `cacheLife` bounds even if nested. */
  isolated?: boolean;
  /** Run loaders, components and cached fetches live, including those with explicit adapters. */
  valueCacheDisabled?: boolean;
  /** Execution phase (`"render" | "action" | "route-handler"`). Defaults to `"render"`. */
  phase?: RequestExecutionPhase;
  /**
   * Force regeneration instead of serving stored results. Eligible fills still
   * write through. Deployed snapshots are bypassed for this request, not replaced.
   */
  isOnDemandRevalidate?: boolean;
  /**
   * When true, `revalidateTag` / `updateTag` / `revalidatePath` defer edge purge
   * calls and batch them at `drainPendingRevalidations()` (automatically enabled
   * by `runWithActionContext` and `createServerAction`).
   */
  batchEdgeInvalidations?: boolean;
  /** Optional custom AbortController backing `cacheSignal()` for this scope. */
  abortController?: AbortController;
  /** Optional runtime `env` bindings captured at the Worker boundary for zero-plumbing helpers like `app.createFrameResolver(request)`. */
  runtimeEnv?: unknown;
  /** Verified caller scope. Omit to inherit; pass null to clear it. */
  verifiedScope?: VerifiedScopeIdentity | null;
  /** Deploy / build version string folded into synthetic L2 `/__rc/<version>/...` keys. */
  buildVersion?: string | null;
  /** Signed per-user Cookie-Epoch token used by L2 `scope: "private"` `cache()` routes. */
  userEpoch?: string | null;
  /** Marks this scope as an active `cache()` action middleware scope (for L2 streaming & scoped `fetch`). */
  inActionCacheScope?: boolean;
  /** Optional explicit parent cache scope for nested SSR `<Frame>` constraint bubbling. */
  parentScope?: ActiveRequestCacheContext | null;
};

export type ActiveRequestCacheContext = {
  readonly execCtx: ExecutionContextLike | null;
  readonly runtimeEnv: unknown;
  readonly r2: R2BucketLike | null;
  readonly sharedCache: SharedCacheLike | false | null;
  /** True when the runtime config explicitly disables the platform Cache API. */
  readonly sharedCacheDisabled?: boolean;
  readonly tagManifestEnabled: boolean;
  readonly tagSnapshotEnabled: boolean;
  readonly edgeInvalidators: EdgeInvalidatorMap;
  readonly config: ResolvedCacheConfig;
  readonly requestToken: object;
  readonly valueCacheDisabled?: boolean;
  readonly requestCacheRoot: WeakMap<object, unknown>;
  readonly collectedTags: Set<string>;
  readonly tagReads: Map<string, Promise<TagManifestEntry | null>>;
  /** Per-request deduplication map for snapshot reads (never shared across requests). */
  readonly tagSnapshotReads: Map<string, Promise<unknown>>;
  readonly phase: RequestExecutionPhase;
  readonly isOnDemandRevalidate: boolean;
  readonly batchEdgeInvalidations: boolean;
  readonly pendingRevalidatedTags: Set<string>;
  readonly pendingEdgeInvalidations: PendingEdgeInvalidation[];
  readonly abortController: AbortController;
  readonly verifiedScope: VerifiedScopeIdentity | null;
  readonly rotatedUserEpochs: Map<string, string>;
  readonly rotatedTenantEpochs: Map<string, string>;
  readonly rotatedScopeEpochs: Map<string, Map<string, string>>;
  readonly buildVersion: string | null;
  readonly userEpoch: string | null;
  readonly inActionCacheScope: boolean;
  readonly parentScope: ActiveRequestCacheContext | null;
  readonly pendingChildren: Promise<unknown>[];
  actionRevalidationKind: ActionRevalidationKind;
  cacheLifeBounds: CacheLifeBounds | null;
  /** Only active on durable response routes, after the independent edge TTL is set. */
  storageLifeBounds?: CacheLifeBounds;
  dynamicBailout: boolean;
  narrowestScope: "public" | "private";
};

const requestCacheAls = new AsyncLocalStorage<ActiveRequestCacheContext>();
// A binding override is part of the same render. Independent loader observations,
// detached refreshes and isolated requests start a new chain instead.
const observationParents = new WeakMap<
  ActiveRequestCacheContext,
  ActiveRequestCacheContext
>();

export function observationRoot(
  store: ActiveRequestCacheContext
): ActiveRequestCacheContext {
  let root = store;
  for (
    let parent = observationParents.get(root);
    parent;
    parent = observationParents.get(root)
  ) {
    root = parent;
  }
  return root;
}

const originBypassRequests = new WeakSet<Request>();

let defaultConfig: ResolvedCacheConfig = resolveCacheConfig();

/** Configure process-wide defaults (namespace, cacheOrigin, versions) once at startup. */
export function configureCacheDefaults(config: CacheRuntimeConfig): void {
  defaultConfig = resolveCacheConfig(config);
}

export function getDefaultCacheConfig(): ResolvedCacheConfig {
  return defaultConfig;
}

function isPromiseLike<T>(value: unknown): value is PromiseLike<T> {
  return (
    value !== null &&
    (typeof value === "object" || typeof value === "function") &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

/**
 * Bind runtime bindings + an isolated per-request cache scope for the duration
 * of `fn`. Automatically aborts `cacheSignal()` once the owned scope completes.
 */
export function runWithCacheContext<T>(
  input: RequestCacheContextInput,
  fn: () => T
): T {
  const parent = input.isolated ? undefined : requestCacheAls.getStore();
  const mergedConfig = input.config
    ? resolveCacheConfig({
        ...(parent?.config ?? defaultConfig),
        ...input.config,
        cacheOrigin:
          input.config.cacheOrigin ??
          (input.config.namespace &&
          input.config.namespace !== (parent?.config ?? defaultConfig).namespace
            ? undefined
            : (parent?.config ?? defaultConfig).cacheOrigin),
        // Re-derive storeHeaderName when caller overrides namespace without an explicit header name.
        storeHeaderName: input.config.storeHeaderName
          ? input.config.storeHeaderName
          : input.config.namespace
            ? undefined
            : (parent?.config ?? defaultConfig).storeHeaderName,
      })
    : (parent?.config ?? defaultConfig);

  const ownsController = !parent || Boolean(input.abortController);
  const abortController =
    input.abortController ?? parent?.abortController ?? new AbortController();

  const resolvedR2: R2BucketLike | null =
    input.r2 === false
      ? null
      : input.r2 !== undefined && input.r2 !== null
        ? input.r2
        : input.r2 === null && !parent
          ? null
          : (parent?.r2 ?? null);

  const resolvedSharedCache: SharedCacheLike | false | null =
    input.sharedCache === false
      ? false
      : input.sharedCache !== undefined && input.sharedCache !== null
        ? input.sharedCache
        : (parent?.sharedCache ?? null);

  const tagManifestEnabled =
    typeof input.tagManifest === "boolean"
      ? input.tagManifest
      : input.tagManifest?.enabled !== undefined
        ? input.tagManifest.enabled
        : (parent?.tagManifestEnabled ?? true);

  const tagSnapshotEnabled =
    typeof input.tagManifest === "boolean"
      ? input.tagManifest
      : input.tagManifest?.snapshot !== undefined
        ? input.tagManifest.snapshot
        : (parent?.tagSnapshotEnabled ?? true);

  const verifiedScope =
    input.verifiedScope === undefined
      ? (parent?.verifiedScope ?? null)
      : input.verifiedScope;
  const changedPrincipal = parent && verifiedScope !== parent.verifiedScope;
  const active: ActiveRequestCacheContext = {
    execCtx: input.execCtx ?? parent?.execCtx ?? null,
    runtimeEnv:
      input.runtimeEnv !== undefined ? input.runtimeEnv : parent?.runtimeEnv,
    r2: resolvedR2,
    sharedCache: resolvedSharedCache,
    sharedCacheDisabled: resolvedSharedCache === false,
    tagManifestEnabled,
    tagSnapshotEnabled,
    edgeInvalidators: {
      ...parent?.edgeInvalidators,
      ...input.edgeInvalidators,
    },
    config: mergedConfig,
    valueCacheDisabled: parent?.valueCacheDisabled || input.valueCacheDisabled,
    requestToken:
      input.requestToken ??
      (changedPrincipal ? {} : (parent?.requestToken ?? {})),
    requestCacheRoot: changedPrincipal
      ? new WeakMap()
      : (parent?.requestCacheRoot ?? new WeakMap()),
    collectedTags: parent?.collectedTags ?? new Set(),
    tagReads: parent?.tagReads ?? new Map(),
    tagSnapshotReads: parent?.tagSnapshotReads ?? new Map(),
    phase: input.phase ?? parent?.phase ?? "render",
    isOnDemandRevalidate:
      input.isOnDemandRevalidate ?? parent?.isOnDemandRevalidate ?? false,
    batchEdgeInvalidations:
      input.batchEdgeInvalidations ?? parent?.batchEdgeInvalidations ?? false,
    pendingRevalidatedTags: parent?.pendingRevalidatedTags ?? new Set(),
    pendingEdgeInvalidations: parent?.pendingEdgeInvalidations ?? [],
    abortController,
    verifiedScope,
    rotatedUserEpochs: parent?.rotatedUserEpochs ?? new Map(),
    rotatedTenantEpochs: parent?.rotatedTenantEpochs ?? new Map(),
    rotatedScopeEpochs: parent?.rotatedScopeEpochs ?? new Map(),
    buildVersion:
      input.buildVersion !== undefined
        ? input.buildVersion
        : (parent?.buildVersion ?? null),
    userEpoch:
      input.userEpoch !== undefined
        ? input.userEpoch
        : changedPrincipal
          ? null
          : (parent?.userEpoch ?? null),
    inActionCacheScope:
      input.inActionCacheScope ?? parent?.inActionCacheScope ?? false,
    parentScope:
      input.parentScope !== undefined
        ? input.parentScope
        : (parent?.parentScope ?? null),
    pendingChildren: input.isolated ? [] : (parent?.pendingChildren ?? []),
    actionRevalidationKind: parent?.actionRevalidationKind ?? "none",
    cacheLifeBounds: parent?.cacheLifeBounds
      ? { ...parent.cacheLifeBounds }
      : null,
    dynamicBailout: parent?.dynamicBailout ?? false,
    narrowestScope: parent?.narrowestScope ?? "public",
  };

  // A parent must not retain results from a nested principal under its key.
  // Set this after deriving the child, which can still use its own policies.
  if (changedPrincipal) noStore();
  else if (parent) observationParents.set(active, parent);

  if (!ownsController) {
    return requestCacheAls.run(active, fn);
  }

  let result: T;
  try {
    result = requestCacheAls.run(active, fn);
  } catch (error) {
    abortController.abort(error);
    throw error;
  }

  if (isPromiseLike(result)) {
    return Promise.resolve(result).finally(() => {
      if (!abortController.signal.aborted) {
        abortController.abort();
      }
    }) as unknown as T;
  }

  if (!abortController.signal.aborted) {
    abortController.abort();
  }
  return result;
}

/**
 * Run background work (such as SWR regeneration) with the current runtime
 * bindings (`execCtx`, `r2`, `sharedCache`, `config`) but completely detached
 * `collectedTags`, `cacheLifeBounds`, `requestCacheRoot`, and `cacheSignal()`.
 *
 * Mirrors Next.js/Vinext's `runWithDetachedCacheObservations`: a background SWR
 * refresh must never leak its tags or `cacheLife` into the HTTP response that
 * is currently serving the stale entry, nor be aborted when that HTTP response ends.
 */
export function runWithDetachedCacheObservations<T>(fn: () => T): T {
  const parent = requestCacheAls.getStore();
  if (!parent) return fn();

  const detachedController = new AbortController();
  const detached: ActiveRequestCacheContext = {
    execCtx: parent.execCtx,
    runtimeEnv: parent.runtimeEnv,
    r2: parent.r2,
    sharedCache: parent.sharedCache,
    tagManifestEnabled: parent.tagManifestEnabled,
    tagSnapshotEnabled: parent.tagSnapshotEnabled,
    edgeInvalidators: parent.edgeInvalidators,
    config: parent.config,
    valueCacheDisabled: parent.valueCacheDisabled,
    requestToken: {},
    requestCacheRoot: new WeakMap(),
    collectedTags: new Set(),
    tagReads: new Map(),
    tagSnapshotReads: new Map(),
    phase: "render",
    isOnDemandRevalidate: parent.isOnDemandRevalidate,
    batchEdgeInvalidations: false,
    pendingRevalidatedTags: new Set(),
    pendingEdgeInvalidations: [],
    abortController: detachedController,
    verifiedScope: parent.verifiedScope,
    rotatedUserEpochs: new Map(),
    rotatedTenantEpochs: new Map(),
    rotatedScopeEpochs: new Map(),
    buildVersion: parent.buildVersion,
    userEpoch: parent.userEpoch,
    inActionCacheScope: false,
    parentScope: null,
    pendingChildren: [],
    actionRevalidationKind: "none",
    cacheLifeBounds: null,
    dynamicBailout: false,
    narrowestScope: "public",
  };

  let result: T;
  try {
    result = requestCacheAls.run(detached, fn);
  } catch (error) {
    detachedController.abort(error);
    throw error;
  }

  if (isPromiseLike(result)) {
    return Promise.resolve(result).finally(() => {
      if (!detachedController.signal.aborted) {
        detachedController.abort();
      }
    }) as unknown as T;
  }

  if (!detachedController.signal.aborted) {
    detachedController.abort();
  }
  return result;
}

/** Returns the active request cache context, or `null` outside a request scope. */
export function getRequestCacheContext(): ActiveRequestCacheContext | null {
  return requestCacheAls.getStore() ?? null;
}

/**
 * Return the gateway-verified caller scope (`{ scope, id, epoch, scopeKey }`)
 * bound for user/tenant routes in the gateway or forwarded via `ctx.props`
 * into `EdgeCache`, or `null` for public/unscoped routes.
 */
export function getVerifiedScope(): VerifiedScopeIdentity | null {
  return requestCacheAls.getStore()?.verifiedScope ?? null;
}

/**
 * Record a freshly rotated per-user Cookie-Epoch nonce inside the active
 * request's `AsyncLocalStorage` context.
 *
 * Ensures Remix 3 POST actions that return `context.render(<UpdatedPage />)`
 * directly (without redirecting) propagate the newly rotated epoch into every
 * nested SSR `<Frame>` subrequest dispatched during that same render.
 */
export function setActiveUserEpoch(userId: string, epoch: string): void {
  const store = requestCacheAls.getStore();
  if (!store) return;
  const cleanId = userId.trim();
  const cleanEpoch = epoch.trim();
  if (cleanId && cleanEpoch) {
    store.rotatedUserEpochs.set(cleanId, cleanEpoch);
  }
}

/** Retire a same-request user rotation when a logout clears the epoch cookie. */
export function clearActiveUserEpoch(userId: string): void {
  const cleanId = userId.trim();
  if (cleanId) requestCacheAls.getStore()?.rotatedUserEpochs.delete(cleanId);
}

/**
 * Read a newly rotated per-user epoch recorded earlier in the same request
 * (e.g. during a Remix 3 POST action rendering `<Frame>` islands), or `null`.
 */
export function getActiveUserEpoch(userId: string): string | null {
  const store = requestCacheAls.getStore();
  if (!store) return null;
  return store.rotatedUserEpochs.get(userId.trim()) ?? null;
}

/** User cookie rotations and tenant revisions have independent namespaces. */
export function getRotatedEpoch(
  scope: "user" | "tenant" | "segment",
  id: string,
  channel?: string
): string | null {
  if (scope === "user") return getActiveUserEpoch(id);
  if (scope === "tenant") return getActiveScopeEpoch(id, channel);
  return null;
}

/**
 * Record a freshly bumped shared scope epoch (optionally scoped to `channel`,
 * defaulting to `"default"`, or `"*"` for an O(1) wildcard floor bump across
 * all channels of `scopeId`) inside the active request's `AsyncLocalStorage`
 * context so same-request `POST -> render()` islands immediately observe the
 * bumped epoch without a second Durable Object call.
 */
export function setActiveScopeEpoch(
  scopeId: string,
  epoch: string,
  channel = "default"
): void {
  const store = requestCacheAls.getStore();
  if (!store) return;
  const cleanId = scopeId.trim();
  const cleanEpoch = epoch.trim();
  const cleanChannel = channel.trim() || "default";
  if (!cleanId || !cleanEpoch) return;

  let byChannel = store.rotatedScopeEpochs.get(cleanId);
  if (!byChannel) {
    byChannel = new Map();
    store.rotatedScopeEpochs.set(cleanId, byChannel);
  }
  byChannel.set(cleanChannel, cleanEpoch);

  if (cleanChannel === "default" || cleanChannel === "*") {
    store.rotatedTenantEpochs.set(cleanId, cleanEpoch);
  }
}

/**
 * Read a freshly bumped shared scope epoch recorded earlier in the active
 * request's `AsyncLocalStorage` context for `(scopeId, channel)`, honoring
 * any `"*"` wildcard floor bump recorded on `scopeId`, or `null` if none.
 */
export function getActiveScopeEpoch(
  scopeId: string,
  channel = "default"
): string | null {
  const store = requestCacheAls.getStore();
  if (!store) return null;
  const cleanId = scopeId.trim();
  if (!cleanId) return null;
  const cleanChannel = channel.trim() || "default";
  const byChannel = store.rotatedScopeEpochs.get(cleanId);
  const direct = byChannel?.get(cleanChannel);
  const wildcard = cleanChannel === "*" ? direct : byChannel?.get("*");

  if (direct !== undefined && wildcard !== undefined) {
    const dNum = Number(direct);
    const wNum = Number(wildcard);
    if (Number.isFinite(dNum) && Number.isFinite(wNum)) {
      return String(Math.max(dNum, wNum));
    }
    return direct;
  }
  if (direct !== undefined) return direct;
  if (wildcard !== undefined) return wildcard;
  if (cleanChannel === "default") {
    return store.rotatedTenantEpochs.get(cleanId) ?? null;
  }
  return null;
}

/**
 * Backwards-compatible alias for `setActiveScopeEpoch(tenantId, epoch, "default")`.
 */
export function setActiveTenantEpoch(tenantId: string, epoch: string): void {
  setActiveScopeEpoch(tenantId, epoch, "default");
}

/**
 * Backwards-compatible alias for `getActiveScopeEpoch(tenantId, "default")`.
 */
export function getActiveTenantEpoch(tenantId: string): string | null {
  return getActiveScopeEpoch(tenantId, "default");
}

/**
 * Mark a `Request` instance as an internal `EdgeCache` origin-miss callback
 * using an unforgeable `WeakSet<Request>`.
 *
 * `createRemixCacheMiddleware()` lets marked requests execute straight through
 * to route controllers while still intercepting any freshly constructed child
 * SSR `<Frame>` subrequests spawned inside `render()`.
 */
export function markOriginBypassRequest(request: Request): Request {
  originBypassRequests.add(request);
  return request;
}

/** Check whether a `Request` instance was marked as an internal `EdgeCache` miss callback. */
export function isOriginBypassRequest(request: Request): boolean {
  return originBypassRequests.has(request);
}

/**
 * React 19-style `cacheSignal()`: returns an `AbortSignal` tied to the active
 * request/render cache scope that aborts when rendering finishes or errors, or
 * `null` when invoked outside a cache context.
 */
export function cacheSignal(): AbortSignal | null {
  return requestCacheAls.getStore()?.abortController.signal ?? null;
}

/**
 * Record one or more cache tags for the currently executing request / render.
 *
 * Works like Next.js's `cacheTag(...)`: any loader or controller can declare
 * tags dynamically during execution and the enclosing HTML or API response
 * automatically merges them into its `Cache-Tag` header.
 */
export function cacheTag(...tags: readonly string[]): void {
  const store = requestCacheAls.getStore();
  if (!store) return;
  for (const raw of tags) {
    const clean = raw.trim();
    if (clean) store.collectedTags.add(clean);
  }
}

/** Snapshot all tags collected during the active request. */
export function getCollectedTags(): string[] {
  const store = requestCacheAls.getStore();
  if (!store || store.collectedTags.size === 0) return [];
  return [...store.collectedTags];
}

function mergeMinimumCacheLife(
  current: CacheLifeBounds | null,
  incoming: CacheLifeBounds
): CacheLifeBounds {
  if (!current) {
    return {
      ...(incoming.stale !== undefined ? { stale: incoming.stale } : {}),
      ...(incoming.revalidate !== undefined
        ? { revalidate: incoming.revalidate }
        : {}),
      ...(incoming.expire !== undefined ? { expire: incoming.expire } : {}),
    };
  }
  if (incoming.stale !== undefined) {
    current.stale =
      current.stale !== undefined
        ? Math.min(current.stale, incoming.stale)
        : incoming.stale;
  }
  if (incoming.revalidate !== undefined) {
    current.revalidate =
      current.revalidate !== undefined
        ? Math.min(current.revalidate, incoming.revalidate)
        : incoming.revalidate;
  }
  if (incoming.expire !== undefined) {
    current.expire =
      current.expire !== undefined
        ? Math.min(current.expire, incoming.expire)
        : incoming.expire;
  }
  return current;
}

/**
 * Next.js 16-style `cacheLife(profileOrLife)`: declares a cache lifetime on the
 * currently executing render/loader using **minimum-wins propagation**.
 *
 * If an outer page defaults to `"hours"` (3600s) and a nested loader declares
 * `cacheLife("seconds")` (1s fresh / 60s expire), the enclosing HTTP response
 * automatically clamps down to the shortest nested window.
 */
export function cacheLife(
  life: CacheLifeProfileName | CacheLife
): ResolvedCacheLife {
  const resolved = resolveCacheLife(life);
  for (
    let store = requestCacheAls.getStore();
    store;
    store = observationParents.get(store)
  ) {
    if (resolved.revalidate <= 0) {
      store.dynamicBailout = true;
      store.narrowestScope = "private";
    }
    store.cacheLifeBounds = mergeMinimumCacheLife(
      store.cacheLifeBounds,
      resolved
    );
    if (store.storageLifeBounds) {
      store.storageLifeBounds = mergeMinimumCacheLife(
        { ...store.storageLifeBounds },
        resolved
      );
    }
  }
  return resolved;
}

/**
 * Explicit dynamic bailout (equivalent to Next.js `connection()` / `noStore()`).
 *
 * Marks the enclosing HTML document, `<Frame>`, or API response strictly dynamic
 * (`Cache-Control: private, no-store`, zero shared edge or R2 storage), while
 * allowing sibling `cached()`, `cachedLoader()`, and `cachedFetch()` data calls
 * inside the same request to keep serving from L1/L2/L3 cache.
 */
export function noStore(): void {
  for (
    let store = requestCacheAls.getStore();
    store;
    store = observationParents.get(store)
  ) {
    store.dynamicBailout = true;
    store.narrowestScope = "private";
  }
}

/** Returns `true` if `noStore()` or `{ revalidate: 0 }` / `"skip"` bailed out the active render. */
export function isNoStore(): boolean {
  return requestCacheAls.getStore()?.dynamicBailout ?? false;
}

/**
 * Upgrade the enclosing HTML / `<Frame>` / API render scope to `"private"` so
 * shared CDN/R2 caches never store personalized output (strictest-scope bubbling:
 * `public -> private -> dynamic`).
 */
export function markPrivateScope(): void {
  for (
    let store = requestCacheAls.getStore();
    store;
    store = observationParents.get(store)
  ) {
    store.narrowestScope = "private";
  }
}

/** Returns the strictest cache scope bubbled during the active render (`"public"` or `"private"`). */
export function getCollectedScope(): "public" | "private" {
  return requestCacheAls.getStore()?.narrowestScope ?? "public";
}

/**
 * Re-enter an existing `ActiveRequestCacheContext` (used to bind lazy
 * `ReadableStream.pull()` callbacks to the rendering route's cache scope so
 * mid-stream component renders, `fetch()`, `noStore()`, and nested SSR `<Frame>`
 * subrequests always observe the correct scope even when pulled by the client).
 */
export function runWithExistingCacheContext<T>(
  store: ActiveRequestCacheContext,
  fn: () => T
): T {
  return requestCacheAls.run(store, fn);
}

export type CacheRuntimeInput = {
  ctx?: ExecutionContextLike | null;
  buildVersion?: string | null;
  r2?: R2BucketLike | false | null;
  sharedCache?: SharedCacheLike | false | null;
  tagManifest?: boolean | TagManifestRuntimeOptions;
  config?: CacheRuntimeConfig | null;
  runtimeEnv?: unknown;
};

/**
 * Thin Worker-entry wrapper (`worker.ts`) binding `ExecutionContext`,
 * `buildVersion`, and optional `r2`/`sharedCache` into `AsyncLocalStorage` for
 * `remixCache()` + `cache()`.
 */
export function runWithCacheRuntime<T>(env: CacheRuntimeInput, fn: () => T): T {
  return runWithCacheContext(
    {
      execCtx: env.ctx ?? null,
      buildVersion: env.buildVersion ?? "v1",
      r2: env.r2,
      sharedCache: env.sharedCache,
      tagManifest: env.tagManifest,
      config: env.config ?? null,
      runtimeEnv: env.runtimeEnv,
      isolated: true,
    },
    fn
  );
}

/**
 * Call inside Remix 3's `render({ onError })` callback so mid-stream component
 * or `<Frame>` errors immediately bail out the active (and enclosing) streaming
 * cache scope and never commit broken HTML into L2 `caches.default`.
 */
export function markCacheStreamError(): void {
  let cursor: ActiveRequestCacheContext | null | undefined =
    requestCacheAls.getStore();
  while (cursor) {
    cursor.dynamicBailout = true;
    cursor.narrowestScope = "private";
    cursor = cursor.parentScope;
  }
}

/** Returns the minimum-wins `cacheLife` bounds collected during the active request, if any. */
export function getEffectiveCacheLife(): CacheLifeBounds | null {
  const bounds = requestCacheAls.getStore()?.cacheLifeBounds;
  return bounds ? { ...bounds } : null;
}

/**
 * Clamp a route's `EdgePolicy` by minimum-wins `cacheLife` bounds propagated
 * from nested `cachedLoader()` / `cacheLife()` calls during the render.
 */
export function clampEdgePolicyByCacheLife(
  policy: EdgePolicy,
  bounds?: CacheLifeBounds | null
): EdgePolicy {
  const activeBounds = bounds === undefined ? getEffectiveCacheLife() : bounds;
  if (!activeBounds) return policy;

  const freshSec =
    activeBounds.revalidate !== undefined
      ? Math.min(
          policy.freshSec,
          Math.max(0, Math.floor(activeBounds.revalidate))
        )
      : policy.freshSec;

  const maxStaleFromExpire =
    activeBounds.expire !== undefined
      ? Math.max(0, Math.floor(activeBounds.expire) - freshSec)
      : policy.staleSec;

  const staleSec = Math.min(policy.staleSec, maxStaleFromExpire);

  if (freshSec === policy.freshSec && staleSec === policy.staleSec) {
    return policy;
  }
  return {
    ...policy,
    freshSec,
    staleSec,
  };
}

/** @internal Mark tags invalidated in the current request for immediate read-your-own-writes. */
export function markPendingRevalidatedTags(tags: readonly string[]): void {
  const store = requestCacheAls.getStore();
  if (!store) return;
  for (const tag of tags) {
    const clean = tag.trim();
    if (clean) store.pendingRevalidatedTags.add(clean);
  }
}

/** @internal Returns true if any tag in `tags` was invalidated earlier in the active request. */
export function hasPendingRevalidatedTag(tags: readonly string[]): boolean {
  const store = requestCacheAls.getStore();
  if (!store || store.pendingRevalidatedTags.size === 0) return false;
  return tags.some((tag) => store.pendingRevalidatedTags.has(tag.trim()));
}

/** @internal Record whether the current Server Action invalidated shared cache or only dynamic UI. */
export function recordActionRevalidation(
  kind: Exclude<ActionRevalidationKind, "none">
): void {
  const store = requestCacheAls.getStore();
  if (!store || store.phase !== "action") return;
  if (store.actionRevalidationKind === "static-and-dynamic") return;
  store.actionRevalidationKind = kind;
}

/** @internal Enqueue a deferred edge invalidation when batching is active in the current scope. */
export function queuePendingEdgeInvalidation(
  item: PendingEdgeInvalidation
): boolean {
  const store = requestCacheAls.getStore();
  if (!store || !store.batchEdgeInvalidations) return false;
  store.pendingEdgeInvalidations.push(item);
  return true;
}

export type DrainRevalidationsResult = {
  /** Number of edge invalidation batches dispatched. */
  batchesDispatched: number;
  /** Aggregated per-entrypoint outcomes across all drained batches. */
  edgeResults: Record<string, boolean>;
};

/**
 * Flush all deferred edge purges queued during a Server Action or batched
 * route handler in load-bearing order:
 * 1. Awaits every durable R2 tag-manifest write (`dataInvalidation`) FIRST.
 * 2. Skips edge purge for any tag whose durable write failed (so the edge
 *    never refetches and re-caches stale origin data).
 * 3. Merges remaining tags by `(mode, target)` and sends 1 batched call per
 *    100 tags per Cloudflare entrypoint.
 */
export async function drainPendingRevalidations(): Promise<DrainRevalidationsResult> {
  const store = requestCacheAls.getStore();
  if (!store || store.pendingEdgeInvalidations.length === 0) {
    return { batchesDispatched: 0, edgeResults: {} };
  }

  const edgeResults: Record<string, boolean> = {};
  let batchesDispatched = 0;

  while (store.pendingEdgeInvalidations.length > 0) {
    const queued = store.pendingEdgeInvalidations.splice(0);
    const dataSettled = await Promise.allSettled(
      queued.map((q) => q.dataInvalidation)
    );

    // Group tags by `(mode, target)` so multiple `updateTag`/`revalidatePath`
    // calls inside one action coalesce into ONE Workers Cache API request per
    // unique entrypoint target (deduplicating aliases like `"html"`/`"api"` -> `"edge"`).
    type TargetBucket = {
      mode: "invalidate" | "purge";
      targetNames: Set<string>;
      target: NonNullable<EdgeInvalidatorMap[string]>;
      tags: Set<string>;
    };
    const buckets: TargetBucket[] = [];
    const findOrCreateBucket = (
      mode: "invalidate" | "purge",
      target: NonNullable<EdgeInvalidatorMap[string]>,
      name: string
    ): TargetBucket => {
      const existing = buckets.find(
        (b) => b.mode === mode && b.target === target
      );
      if (existing) {
        existing.targetNames.add(name);
        return existing;
      }
      const created: TargetBucket = {
        mode,
        targetNames: new Set([name]),
        target,
        tags: new Set<string>(),
      };
      buckets.push(created);
      return created;
    };

    queued.forEach((item, idx) => {
      const outcome = dataSettled[idx];
      if (outcome?.status === "rejected" || outcome?.value === false) {
        return;
      }
      const resolvedNames: string[] = [];
      if (item.targets) {
        for (const reqName of item.targets) {
          if (reqName in item.edgeInvalidators) {
            resolvedNames.push(reqName);
          } else if (
            (reqName === "html" || reqName === "api") &&
            "edge" in item.edgeInvalidators
          ) {
            resolvedNames.push("edge");
          }
        }
      } else {
        resolvedNames.push(...Object.keys(item.edgeInvalidators));
      }

      for (const name of new Set(resolvedNames)) {
        const target = item.edgeInvalidators[name];
        if (!target) continue;
        const bucket = findOrCreateBucket(item.mode, target, name);
        for (const t of item.tags) bucket.tags.add(t);
      }
    });

    await Promise.all(
      buckets.map(async (bucket) => {
        const tagList = [...bucket.tags];
        if (tagList.length === 0) return;
        batchesDispatched += 1;
        let ok = true;
        try {
          for (let i = 0; i < tagList.length; i += 100) {
            const chunk = tagList.slice(i, i + 100);
            let res: unknown;
            if (
              bucket.mode === "purge" &&
              typeof bucket.target.purge === "function"
            ) {
              res = await bucket.target.purge({ tags: chunk });
            } else if (typeof bucket.target.invalidate === "function") {
              res = await bucket.target.invalidate({ tags: chunk });
            } else if (typeof bucket.target.purge === "function") {
              res = await bucket.target.purge({ tags: chunk });
            }
            if (
              res &&
              typeof res === "object" &&
              "success" in res &&
              (res as { success?: unknown }).success === false
            ) {
              ok = false;
            }
          }
        } catch {
          ok = false;
        }
        for (const name of bucket.targetNames) {
          edgeResults[name] = ok && edgeResults[name] !== false;
        }
      })
    );
  }

  return { batchesDispatched, edgeResults };
}

/**
 * Execute a Server Action / mutation inside `phase: "action"` with batched
 * edge invalidation draining automatically at the action boundary.
 */
export async function runWithActionContext<T>(
  input: Omit<RequestCacheContextInput, "phase" | "batchEdgeInvalidations"> & {
    batchEdgeInvalidations?: boolean;
  },
  fn: () => Promise<T> | T
): Promise<{
  result: T;
  revalidationKind: ActionRevalidationKind;
  drained: DrainRevalidationsResult;
}> {
  return runWithCacheContext(
    {
      ...input,
      phase: "action",
      batchEdgeInvalidations: input.batchEdgeInvalidations ?? true,
      isolated: input.isolated ?? true,
    },
    async () => {
      const result = await fn();
      const drained = await drainPendingRevalidations();
      const revalidationKind =
        requestCacheAls.getStore()?.actionRevalidationKind ?? "none";
      return { result, revalidationKind, drained };
    }
  );
}

/** Merge additional tags into a `Cache-Tag` header string, preserving order and uniqueness. */
export function mergeCacheTagHeader(
  existing: string | null | undefined,
  extraTags: readonly string[]
): string | null {
  const set = new Set(parseCsvTags(existing));
  for (const tag of extraTags) {
    const clean = tag.trim();
    if (clean) set.add(clean);
  }
  return set.size > 0 ? [...set].map(toHeaderTag).join(",") : null;
}

/**
 * Schedule background cache work on `ExecutionContext.waitUntil` without
 * losing the Workers `ctx` `this` binding, swallowing background errors safely.
 */
export function scheduleBackground(
  work: Promise<unknown>,
  execCtxOverride?: ExecutionContextLike | null
): void {
  const safe = work.catch(() => {});
  const execCtx =
    execCtxOverride ?? requestCacheAls.getStore()?.execCtx ?? null;
  if (execCtx && typeof execCtx.waitUntil === "function") {
    execCtx.waitUntil(safe);
  }
}

/**
 * Resolve the active Cache API (`caches.default`) or a pluggable `SharedCacheLike`
 * override. Passing `false` explicitly (or setting `sharedCache: false` on the
 * enclosing `runWithCacheContext` / `runWithCacheRuntime`) strictly disables L2
 * without falling back to `globalThis.caches.default`.
 */
export function resolveSharedCache(
  explicit?: SharedCacheLike | boolean | null
): SharedCacheLike | null {
  if (explicit === false) return null;
  if (explicit && typeof explicit === "object") return explicit;
  const ctxCache = requestCacheAls.getStore()?.sharedCache;
  if (ctxCache === false) return null;
  if (ctxCache) return ctxCache;
  try {
    const storage = (globalThis as { caches?: { default?: SharedCacheLike } })
      .caches;
    const cache = storage?.default;
    if (
      cache &&
      typeof cache.match === "function" &&
      typeof cache.put === "function"
    ) {
      return cache;
    }
    return null;
  } catch {
    return null;
  }
}
