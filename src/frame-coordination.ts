/**
 * Per-Request `RootRequestTree` coordination for Remix 3 blocking `<Frame>`s:
 *
 * - **`prefetchFrames(targets)`**: eliminates sequential blocking `<Frame>` SSR
 *   waterfalls in `renderToStream()` by fanning out sibling `router.fetch()`
 *   subrequests concurrently at `T = 0`, buffering their HTML + staged cache
 *   metadata (`stagingScope`) with a `WeakSet` producer guard (preventing
 *   deadlocks), and replaying bytes in ~0ms when `renderToStream()` reaches
 *   each `<Frame>`. Speculative unused prefetches never taint parent TTL/bailout.
 * - **`createFrameSeed()` / `seedFrameData()` / `resolveFrameData()`**: eliminates
 *   duplicate D1/API reads across SSR `router.fetch()` boundaries within the
 *   current HTTP request ONLY, replaying seed `ttl`, `swr`, `tags`, `scope`, and
 *   `noStore` into consuming child `<Frame>` scopes while falling back cleanly
 *   to live loaders on standalone browser `<Frame>` reloads.
 */

import { AsyncLocalStorage } from "node:async_hooks";

import {
  cacheLife,
  cacheTag,
  getDefaultCacheConfig,
  getRequestCacheContext,
  markPrivateScope,
  noStore,
  runWithExistingCacheContext,
} from "./context.ts";
import type { ActiveRequestCacheContext } from "./context.ts";
import type { CacheScope } from "./types.ts";

export type FrameCoordinationRouterLike = {
  fetch(request: Request): Promise<Response> | Response;
};

export type SeedCacheMeta = {
  /** Clamps any consuming `<Frame>`'s TTL so seeded data never outlives its source. */
  ttl?: number;
  /** Clamps any consuming `<Frame>`'s SWR window (in seconds). */
  swr?: number;
  /** Replayed onto consuming `<Frame>` L1/L2 entries so tag invalidation stays 100% consistent. */
  tags?: readonly string[];
  /** `"private"` prevents a public `<Frame>` from accidentally caching private parent rows. */
  scope?: CacheScope;
  /** Forces any `<Frame>` reading this seed to bypass L1/L2 (`private, no-store`). */
  noStore?: boolean;
};

export type FrameSeed<Value, Key = string> = {
  readonly id: symbol;
  readonly name: string;
  readonly defaultMeta?: SeedCacheMeta;
  /** Phantom type brand for compile-time key/value inference. */
  readonly __types?: { key: Key; value: Value };
};

/** Declare a typed cross-`router.fetch()` data slot for SSR `<Frame>` subrequests. */
export function createFrameSeed<Value, Key = string>(
  name: string,
  defaultMeta?: SeedCacheMeta
): FrameSeed<Value, Key> {
  return { id: Symbol(name), name, defaultMeta };
}

export type FramePrefetchTarget = {
  /** Frame route URL or relative path (resolved against the current frame/document URL). */
  src: string;
  /** Must match `<Frame name="...">` when targeting a named frame (`X-Remix-Target`). */
  name?: string;
};

export type CapturedFrameBubble = {
  bailedOut: boolean;
  scope: CacheScope;
  ttl: number;
  swr: number;
  tags: string[];
};

export type PrefetchedFrameOutcome =
  | {
      kind: "response";
      status: number;
      statusText: string;
      headers: [string, string][];
      body: Uint8Array<ArrayBuffer>;
      bubble: CapturedFrameBubble;
    }
  | {
      kind: "error";
      error: unknown;
    };

type SeedEntry = {
  valueOrPromise: unknown;
  meta?: SeedCacheMeta;
};

export type RootRequestTree = {
  readonly rootRequest: Request;
  readonly topFrameSrc: string;
  readonly router: FrameCoordinationRouterLike | null;
  /** Producer `Request` guard preventing `remixCache()` from deadlocking on its own prefetch. */
  readonly prefetchOriginRequests: WeakSet<Request>;
  readonly prefetchedFrames: Map<string, Promise<PrefetchedFrameOutcome>>;
  readonly seededData: Map<symbol, Map<string, SeedEntry>>;
  /** Optional `inheritCspNonce(request, nonce)` hook so prefetched SSR `<Frame>`s share the active sentinel/nonce. */
  readonly inheritCspNonce?: (request: Request, nonce: string) => void;
};

export type CurrentRequestCursor = {
  readonly tree: RootRequestTree;
  readonly currentRequest: Request;
  readonly locale?: string | null;
  /** Active CSP nonce (or secret sentinel during a `cache()` MISS) propagated to `prefetchFrames()` subrequests. */
  activeCspNonce?: string | null;
};

// Keep the Node implementation out of the public declarations (Workers can
// provide AsyncLocalStorage without installing @types/node).
export const requestCursorStorage: {
  getStore(): CurrentRequestCursor | undefined;
  run<T>(cursor: CurrentRequestCursor, callback: () => T): T;
} = new AsyncLocalStorage<CurrentRequestCursor>();

/** Canonical key matching `remix/middleware/render`'s `resolveFrame` subrequests. */
export function buildFrameMemoKey(
  resolvedUrl: string,
  target: string | null | undefined,
  topFrameSrc: string | null | undefined
): string {
  return `${resolvedUrl}::target=${target ?? ""}::top=${topFrameSrc ?? ""}`;
}

const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "transfer-encoding",
  "upgrade",
  "if-none-match",
  "if-modified-since",
  "range",
]);

function createSubrequestHeaders(
  rootRequest: Request,
  targetUrl: URL,
  frameName: string | undefined,
  topFrameSrc: string
): Headers {
  const rootOrigin = new URL(rootRequest.url).origin;
  const isSameOrigin = targetUrl.origin === rootOrigin;
  const headers = new Headers();

  if (isSameOrigin) {
    rootRequest.headers.forEach((value, key) => {
      if (!HOP_BY_HOP_HEADERS.has(key.toLowerCase())) {
        headers.set(key, value);
      }
    });
    headers.set("x-remix-top-frame-src", topFrameSrc);
  }

  headers.set("accept", "text/html");
  headers.set("x-remix-frame", "true");
  if (frameName) {
    headers.set("x-remix-target", frameName);
  } else {
    headers.delete("x-remix-target");
  }

  return headers;
}

function applySeedMetaToActiveScope(meta?: SeedCacheMeta): void {
  const active = getRequestCacheContext();
  if (!active || !meta) return;

  if (meta.noStore) {
    noStore();
    return;
  }
  if (meta.scope === "private") {
    if (active.inActionCacheScope && active.narrowestScope === "public") {
      // Public `<Frame>` consuming private parent seed -> fail closed (bail out)!
      noStore();
      return;
    }
    markPrivateScope();
  }
  if (meta.ttl !== undefined) {
    if (meta.ttl <= 0) {
      noStore();
      return;
    }
    const revalidate = Math.max(1, Math.floor(meta.ttl));
    const swr =
      meta.swr !== undefined ? Math.max(0, Math.floor(meta.swr)) : undefined;
    cacheLife({
      revalidate,
      ...(swr !== undefined ? { expire: revalidate + swr } : {}),
    });
  }
  if (meta.tags && meta.tags.length > 0) {
    cacheTag(...meta.tags);
  }
}

function serializeSeedKey(key: unknown): string {
  return typeof key === "string" ? key : JSON.stringify(key);
}

function mergeSeedMeta(
  defaultMeta?: SeedCacheMeta,
  overrideMeta?: SeedCacheMeta
): SeedCacheMeta | undefined {
  if (!defaultMeta && !overrideMeta) return undefined;
  const mergedTags = [
    ...new Set([...(defaultMeta?.tags ?? []), ...(overrideMeta?.tags ?? [])]),
  ];
  return {
    ...defaultMeta,
    ...overrideMeta,
    ...(mergedTags.length > 0 ? { tags: mergedTags } : {}),
  };
}

/**
 * Pre-populate typed parent data (or an unawaited `Promise`) for downstream SSR
 * `<Frame>` subrequests in the same HTTP request. Safe no-op outside a request.
 */
export function seedFrameData<Value, Key = string>(
  seed: FrameSeed<Value, Key>,
  key: Key,
  value: Value | Promise<Value>,
  meta?: SeedCacheMeta
): void {
  const cursor = requestCursorStorage.getStore();
  if (!cursor) return;

  let bucket = cursor.tree.seededData.get(seed.id);
  if (!bucket) {
    bucket = new Map();
    cursor.tree.seededData.set(seed.id, bucket);
  }

  bucket.set(serializeSeedKey(key), {
    valueOrPromise: value,
    meta: mergeSeedMeta(seed.defaultMeta, meta),
  });
}

/**
 * Read parent-seeded data inside a `<Frame>` route (replaying its cache
 * TTL/tags/scope into the child frame's collector), or execute `fallback(key)`
 * on standalone browser `<Frame>` reloads while coalescing sibling calls.
 */
export async function resolveFrameData<Value, Key = string>(
  seed: FrameSeed<Value, Key>,
  key: Key,
  fallback: (key: Key) => Promise<Value> | Value,
  meta?: SeedCacheMeta
): Promise<Value> {
  const cursor = requestCursorStorage.getStore();
  const rawKey = serializeSeedKey(key);

  if (cursor) {
    let bucket = cursor.tree.seededData.get(seed.id);
    const existing = bucket?.get(rawKey);
    if (existing) {
      // Merge call-site meta with seed meta so child-specific tags still attach
      applySeedMetaToActiveScope(mergeSeedMeta(existing.meta, meta));
      return (await existing.valueOrPromise) as Value;
    }

    // Sibling SSR `<Frame>` deduplication: memoize the fallback promise in-request
    if (!bucket) {
      bucket = new Map();
      cursor.tree.seededData.set(seed.id, bucket);
    }
    const mergedMeta = mergeSeedMeta(seed.defaultMeta, meta);

    const pending = Promise.resolve()
      .then(() => fallback(key))
      .catch((error) => {
        bucket?.delete(rawKey);
        throw error;
      });

    bucket.set(rawKey, { valueOrPromise: pending, meta: mergedMeta });
    const resolved = await pending;
    applySeedMetaToActiveScope(mergedMeta);
    return resolved;
  }

  // Standalone execution outside `remixCache()` (e.g. unit test)
  return await fallback(key);
}

function createStagingScope(
  callerScope: ActiveRequestCacheContext | null | undefined
): ActiveRequestCacheContext {
  const cfg = callerScope?.config ?? getDefaultCacheConfig();
  return {
    execCtx: callerScope?.execCtx ?? null,
    runtimeEnv: callerScope?.runtimeEnv,
    r2: callerScope?.r2 ?? null,
    sharedCache: callerScope?.sharedCache ?? null,
    tagManifestEnabled: callerScope?.tagManifestEnabled ?? true,
    tagSnapshotEnabled: callerScope?.tagSnapshotEnabled ?? true,
    edgeInvalidators: callerScope ? { ...callerScope.edgeInvalidators } : {},
    config: cfg,
    valueCacheDisabled: callerScope?.valueCacheDisabled,
    requestToken: callerScope?.requestToken ?? {},
    requestCacheRoot: callerScope?.requestCacheRoot ?? new WeakMap(),
    collectedTags: new Set(),
    tagReads: callerScope?.tagReads ?? new Map(),
    tagSnapshotReads: new Map(),
    phase: "render",
    isOnDemandRevalidate: callerScope?.isOnDemandRevalidate ?? false,
    batchEdgeInvalidations: false,
    pendingRevalidatedTags: callerScope?.pendingRevalidatedTags ?? new Set(),
    pendingEdgeInvalidations: [],
    abortController: callerScope?.abortController ?? new AbortController(),
    verifiedScope: callerScope?.verifiedScope ?? null,
    rotatedUserEpochs: callerScope?.rotatedUserEpochs ?? new Map(),
    rotatedTenantEpochs: callerScope?.rotatedTenantEpochs ?? new Map(),
    rotatedScopeEpochs: callerScope?.rotatedScopeEpochs ?? new Map(),
    buildVersion: callerScope?.buildVersion ?? null,
    userEpoch: callerScope?.userEpoch ?? null,
    inActionCacheScope: true,
    parentScope: null,
    pendingChildren: [],
    actionRevalidationKind: "none",
    cacheLifeBounds: null,
    dynamicBailout: false,
    narrowestScope: callerScope?.narrowestScope ?? "public",
  };
}

/**
 * Fan out sibling blocking `<Frame>` subrequests concurrently BEFORE
 * `context.render()` runs. Returns a promise you can optionally `await`, or
 * fire-and-forget while parent D1/API queries execute in parallel.
 */
export function prefetchFrames(
  targets: readonly FramePrefetchTarget[]
): Promise<void> {
  const cursor = requestCursorStorage.getStore();
  if (!cursor || !cursor.tree.router || targets.length === 0) {
    return Promise.resolve();
  }

  const { tree, currentRequest } = cursor;
  const router = tree.router!;
  const callerScope = getRequestCacheContext();
  const rootOrigin = new URL(tree.rootRequest.url).origin;
  const tasks: Promise<unknown>[] = [];

  for (const target of targets) {
    const resolvedUrl = new URL(target.src, currentRequest.url);
    const isSameOrigin = resolvedUrl.origin === rootOrigin;
    const effectiveTopSrc = isSameOrigin ? tree.topFrameSrc : "";
    const memoKey = buildFrameMemoKey(
      resolvedUrl.href,
      target.name,
      effectiveTopSrc
    );

    const existing = tree.prefetchedFrames.get(memoKey);
    if (existing) {
      tasks.push(existing);
      continue;
    }

    const headers = createSubrequestHeaders(
      tree.rootRequest,
      resolvedUrl,
      target.name,
      tree.topFrameSrc
    );

    const subrequest = new Request(resolvedUrl.href, {
      method: "GET",
      headers,
      signal: currentRequest.signal,
    });

    // Propagate active CSP nonce (or secret sentinel during MISS) into prefetched SSR `<Frame>`s
    if (cursor.activeCspNonce && tree.inheritCspNonce) {
      tree.inheritCspNonce(subrequest, cursor.activeCspNonce);
    }

    // Mark as producer request so `remixCache()` runs `next()` instead of self-awaiting
    tree.prefetchOriginRequests.add(subrequest);

    // Isolated staging collector: speculative unused prefetches never taint parent TTL/bailout!
    const stagingScope = createStagingScope(callerScope);

    const flightPromise: Promise<PrefetchedFrameOutcome> =
      runWithExistingCacheContext(
        stagingScope,
        async (): Promise<PrefetchedFrameOutcome> => {
          try {
            const response = await router.fetch(subrequest);
            const buf = await response.arrayBuffer();
            const body = new Uint8Array(buf);

            // Wait for child `cache()` stream tee (`drainAndCommit`) to finalize metadata
            if (stagingScope.pendingChildren.length > 0) {
              await Promise.allSettled(stagingScope.pendingChildren);
            }

            const headerEntries: [string, string][] = [];
            response.headers.forEach((v, k) => headerEntries.push([k, v]));

            const cc = (
              response.headers.get("cache-control") ?? ""
            ).toLowerCase();
            const childScope: CacheScope =
              cc.includes("private") ||
              stagingScope.narrowestScope === "private"
                ? "private"
                : "public";

            const bounds = stagingScope.cacheLifeBounds;
            const ttl =
              bounds?.revalidate !== undefined
                ? bounds.revalidate
                : Number.POSITIVE_INFINITY;
            const swr =
              bounds?.expire !== undefined && bounds?.revalidate !== undefined
                ? Math.max(0, bounds.expire - bounds.revalidate)
                : 0;

            return {
              kind: "response",
              status: response.status,
              statusText: response.statusText,
              headers: headerEntries,
              body,
              bubble: {
                bailedOut:
                  stagingScope.dynamicBailout ||
                  response.status !== 200 ||
                  cc.includes("no-store"),
                scope: childScope,
                ttl,
                swr,
                tags: [...stagingScope.collectedTags],
              },
            };
          } catch (error) {
            // Defer rejection until `renderToStream()` actually consumes this frame
            return { kind: "error", error };
          }
        }
      );

    tree.prefetchedFrames.set(memoKey, flightPromise);
    tasks.push(flightPromise);
  }

  return Promise.all(tasks).then(() => undefined);
}
