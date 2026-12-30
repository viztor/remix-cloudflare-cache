/**
 * Structural runtime and Cloudflare caching types for `remix-cloudflare-cache`.
 *
 * Kept strictly structural (no direct imports from `cloudflare:workers` or
 * `@cloudflare/workers-types`) so the library runs identically in Cloudflare
 * Workers, Miniflare, Vite SSR, and plain `node:test` without runtime shims.
 */

export type AssetFetcherLike = {
  fetch(input: Request | string): Promise<Response>;
};

export type R2ObjectLike = {
  body?: ReadableStream<Uint8Array>;
  text?(): Promise<string>;
  httpMetadata?: { contentType?: string };
  customMetadata?: Record<string, string>;
};

export type R2BucketLike = {
  get(key: string): Promise<R2ObjectLike | null>;
  put(
    key: string,
    value: ReadableStream<Uint8Array> | ArrayBuffer | string,
    options?: {
      httpMetadata?: { contentType?: string };
      customMetadata?: Record<string, string>;
    }
  ): Promise<unknown>;
  delete(keys: string | string[]): Promise<void>;
};

export type SharedCacheLike = {
  match(request: Request): Promise<Response | undefined>;
  put(request: Request, response: Response): Promise<void>;
  delete?(request: Request): Promise<boolean>;
};

export type ExecutionContextLike = {
  waitUntil(promise: Promise<unknown>): void;
};

export type CachePurgeOptionsLike = {
  tags?: string[];
  prefixes?: string[];
  urls?: string[];
};

export type WorkersCacheEntrypointLike = {
  purge?(options: CachePurgeOptionsLike): Promise<unknown>;
  invalidate?(options: CachePurgeOptionsLike): Promise<unknown>;
};

export type EdgeInvalidatorMap = Readonly<
  Record<string, WorkersCacheEntrypointLike | null | undefined>
>;

/**
 * Next.js-inspired three-window cache lifetime (all values in seconds):
 * - `stale`: optional client/downstream freshness hint.
 * - `revalidate`: fresh window before serving stale + background SWR refresh.
 * - `expire`: hard max lifetime after which reads must block and regenerate.
 */
export type CacheLife = {
  stale?: number;
  revalidate: number;
  expire?: number;
};

export type ResolvedCacheLife = {
  stale: number;
  revalidate: number;
  expire: number;
};

export type CacheLifeProfileName =
  | "seconds"
  | "minutes"
  | "hours"
  | "days"
  | "max";

export const CACHE_LIFE_PROFILES: Readonly<
  Record<CacheLifeProfileName, ResolvedCacheLife>
> = Object.freeze({
  seconds: { stale: 30, revalidate: 1, expire: 60 },
  minutes: { stale: 300, revalidate: 60, expire: 3_600 },
  hours: { stale: 300, revalidate: 3_600, expire: 86_400 },
  days: { stale: 300, revalidate: 86_400, expire: 604_800 },
  max: { stale: 300, revalidate: 2_592_000, expire: 31_536_000 },
});

export function resolveCacheLife(
  life: CacheLifeProfileName | CacheLife | undefined
): ResolvedCacheLife {
  if (!life) return CACHE_LIFE_PROFILES.minutes;
  if (typeof life === "string") {
    return CACHE_LIFE_PROFILES[life];
  }
  const revalidate = Math.max(0, Math.floor(life.revalidate));
  const expire =
    life.expire !== undefined
      ? Math.max(revalidate, Math.floor(life.expire))
      : Math.max(revalidate * 10, revalidate + 3_600);
  const stale =
    life.stale !== undefined ? Math.max(0, Math.floor(life.stale)) : 300;
  return { stale, revalidate, expire };
}

export type CacheScope = "public" | "private";

/**
 * Gateway-verified caller scope forwarded into `EdgeCache` via `ctx.props`
 * after stripping `Cookie` and `Authorization` headers. Accessible inside
 * loaders via `getVerifiedScope()` without ever reading raw credentials.
 */
export type VerifiedScopeIdentity = {
  readonly scope: "user" | "tenant" | "segment";
  readonly id: string;
  readonly epoch: string;
  /** Optional logical channel inside `ScopeEpochDO` when partitioned beyond `"default"`. */
  readonly channel?: string;
  readonly scopeKey: string;
  /** Epoch-independent manifest tag supplied by the rule engine for signed scope invalidation. */
  readonly scopeTag?: string;
  /**
   * Epoch-independent hashed edge tag (e.g. `user-<hmac16>`) stamped on
   * `EdgeCache` `Cache-Tag` (and stripped before leaving `default`) so rare
   * out-of-band webhooks (Stripe, admin bans) can purge ALL devices/epochs
   * for this user/tenant in 1 single `EdgeCache.purge()` call.
   */
  readonly edgeTag?: string;
};

/** Immutable files win by default. SWR uses a dated file only until R2 takes over. */
export type PrerenderStrategy = "immutable" | "swr";

export type ResponseStoreStatus =
  | "PRERENDER"
  | "PRERENDER-STALE"
  | "R2-HIT"
  | "R2-STALE"
  | "R2-STALE-ERROR"
  | "MISS"
  | "BYPASS";

export type ApiCacheMode = "edge-only" | "edge-and-r2" | "bypass";

/** Default maximum body size buffered into R2 response stores (10 MiB, safe inside 128 MB isolates). */
export const DEFAULT_MAX_R2_BODY_BYTES = 10 * 1024 * 1024;

/** Payload passed to an optional Queue offload hook on SWR refreshes. */
export type SwrRevalidateDispatch = {
  /** R2 destination key, including the first refresh of a prerendered document. */
  key: string;
  /** Request URL that triggered the stale read. */
  url: string;
  /** Trigger reason (`"ttl-swr"`). */
  reason: "ttl-swr";
};

/** Metadata emitted when an R2-backed store completes a write or revalidation check. */
export type R2RevalidationEvent = {
  /** R2 object key evaluated. */
  key: string;
  /** `true` when the newly rendered/loaded bytes or metadata differ from the previous `contentHash`. */
  changed: boolean;
  /**
   * `true` when `bucket.put()` was safely skipped (only permitted on pre-expiry
   * refreshes where `ageSec < freshSec` and `changed === false`; TTL-expired SWR
   * ALWAYS renews `cachedAt` in R2 to prevent cross-PoP origin storms).
   */
  skippedWrite: boolean;
  /** Triggering path for this revalidation. */
  reason: "miss" | "ttl-swr" | "pre-expiry";
  /** SHA-256 hex digest of the stored content + metadata. */
  contentHash: string;
};

export type EdgePolicy = {
  /** Fresh window in seconds (`CDN-Cache-Control: max-age=...`). */
  freshSec: number;
  /** Stale-while-revalidate window in seconds after `freshSec`. */
  staleSec: number;
  /** Stale-if-error window in seconds after `freshSec`. */
  staleIfErrorSec: number;
  /** Browser `Cache-Control` header value. */
  browser: string;
};

export type TagManifestEntry = {
  /** Timestamp (ms) after which entries older than this are stale (SWR). */
  stale?: number;
  /** Timestamp (ms) after which entries older than this are hard-expired. */
  expired?: number;
};

/** Default total V8 heap byte budget for per-isolate L1 data caches (`16 MiB` of the 128 MB isolate cap). */
export const DEFAULT_MAX_ISOLATE_BYTES = 16 * 1024 * 1024;

/** Default single-entry V8 heap byte cap for per-isolate L1 data caches (`1 MiB`; larger payloads stay in L2/L3). */
export const DEFAULT_MAX_ISOLATE_ITEM_BYTES = 1024 * 1024;

/**
 * Iterative, cycle-safe V8 heap byte estimator for structured JS values
 * with immediate early-exit once `hardCapBytes` is exceeded.
 */
export function estimateValueHeapBytes(
  root: unknown,
  hardCapBytes = Number.POSITIVE_INFINITY
): number {
  let bytes = 0;
  const stack: unknown[] = [root];
  const seen = new Set<object>();

  while (stack.length > 0) {
    if (bytes > hardCapBytes) return bytes;
    const current = stack.pop();
    if (current === null || current === undefined) {
      bytes += 8;
      continue;
    }
    const kind = typeof current;
    if (kind === "boolean" || kind === "number") {
      bytes += 8;
      continue;
    }
    if (kind === "string") {
      bytes += 32 + (current as string).length * 2;
      continue;
    }
    if (kind === "bigint") {
      bytes += 24;
      continue;
    }
    if (kind !== "object") {
      bytes += 32;
      continue;
    }

    const obj = current as object;
    if (seen.has(obj)) {
      bytes += 8;
      continue;
    }
    seen.add(obj);

    if (ArrayBuffer.isView(obj)) {
      bytes += 48 + obj.byteLength;
      continue;
    }
    if (obj instanceof ArrayBuffer) {
      bytes += 48 + obj.byteLength;
      continue;
    }
    if (obj instanceof Date) {
      bytes += 48;
      continue;
    }
    if (obj instanceof RegExp) {
      bytes += 64 + obj.source.length * 2;
      continue;
    }
    if (Array.isArray(obj)) {
      bytes += 48 + obj.length * 8;
      if (bytes > hardCapBytes) return bytes;
      for (const item of obj) {
        stack.push(item);
      }
      continue;
    }
    if (obj instanceof Map) {
      bytes += 64 + obj.size * 16;
      if (bytes > hardCapBytes) return bytes;
      for (const [k, v] of obj.entries()) {
        stack.push(k, v);
      }
      continue;
    }
    if (obj instanceof Set) {
      bytes += 64 + obj.size * 8;
      if (bytes > hardCapBytes) return bytes;
      for (const item of obj.values()) {
        stack.push(item);
      }
      continue;
    }

    bytes += 48;
    const record = obj as Record<string, unknown>;
    const keys = Object.keys(record);
    bytes += keys.length * 16;
    if (bytes > hardCapBytes) return bytes;
    for (const k of keys) {
      bytes += 16 + k.length * 2;
      if (bytes > hardCapBytes) return bytes;
      stack.push(record[k]);
    }
  }

  return bytes;
}

export type CacheRuntimeConfig = {
  /** Short app prefix for headers/tags (e.g. `"myapp"`). Defaults to `"remix-cache"`. */
  namespace?: string;
  /** Synthetic origin used for `caches.default` L2 data cache keys. */
  cacheOrigin?: string;
  /** Header name stamped with store hit status. Defaults to `x-${namespace}-store`. */
  storeHeaderName?: string;
  /** Data cache schema version prefix under R2 `data/<version>/`. Defaults to `"v1"`. */
  dataVersion?: string;
  /** Public API cache schema version prefix under R2 `api/<version>/`. Defaults to `"v1"`. */
  apiVersion?: string;
  /** Tag manifest version prefix under R2 `tags/<version>/`. Defaults to `"v1"`. */
  tagVersion?: string;
  /**
   * Runtime cache environment partition (e.g. `"production"` / `"preview"`).
   * Non-production values are folded into R2/L2 version segments so preview
   * deploys cannot overwrite production API, data, fetch, scoped, or tag
   * manifest entries. Defaults to `""` (unpartitioned).
   */
  cacheEnv?: string;
  /** Maximum entries retained in each per-isolate L1 `Map` (protects the 128 MB V8 isolate limit). Defaults to `500`. */
  maxIsolateEntries?: number;
  /** Maximum estimated V8 heap bytes retained in the per-isolate L1 data cache (protects the 128 MB V8 isolate limit). Defaults to `16 MiB`. */
  maxIsolateBytes?: number;
  /** Maximum estimated V8 heap bytes for a single L1 data cache item (oversized results skip L1 and stay in L2/L3). Defaults to `1 MiB`. */
  maxIsolateItemBytes?: number;
};

export type ResolvedCacheConfig = {
  namespace: string;
  cacheOrigin: string;
  storeHeaderName: string;
  dataVersion: string;
  apiVersion: string;
  tagVersion: string;
  cacheEnv: string;
  maxIsolateEntries: number;
  maxIsolateBytes: number;
  maxIsolateItemBytes: number;
};

/**
 * Append a non-production runtime cache environment partition to a schema
 * version segment so preview/staging deployments never overwrite production
 * R2/L2 cache objects. `"production"` (and empty) keeps the historical key.
 */
export function appendCacheEnvToVersion(
  version: string,
  cacheEnv?: string | null
): string {
  const clean = cacheEnv?.trim();
  if (!clean || clean.toLowerCase() === "production") return version;
  const safe = clean.replace(/[^a-zA-Z0-9._-]/g, "");
  return safe ? `${version}-${safe}` : version;
}

export function resolveCacheConfig(
  config?: CacheRuntimeConfig | null
): ResolvedCacheConfig {
  const namespace =
    (config?.namespace ?? "remix-cache").trim() || "remix-cache";
  const maxIsolateBytes = Math.max(
    1024,
    Math.floor(config?.maxIsolateBytes ?? DEFAULT_MAX_ISOLATE_BYTES)
  );
  const maxIsolateItemBytes = Math.min(
    maxIsolateBytes,
    Math.max(
      256,
      Math.floor(config?.maxIsolateItemBytes ?? DEFAULT_MAX_ISOLATE_ITEM_BYTES)
    )
  );
  return {
    namespace,
    cacheOrigin:
      config?.cacheOrigin?.replace(/\/+$/, "") ||
      `https://${namespace}.cache.invalid/__remix_cache`,
    storeHeaderName:
      config?.storeHeaderName?.toLowerCase() || `x-${namespace}-store`,
    dataVersion: config?.dataVersion || "v1",
    apiVersion: config?.apiVersion || "v1",
    tagVersion: config?.tagVersion || "v1",
    cacheEnv: config?.cacheEnv?.trim() || "",
    maxIsolateEntries: Math.max(
      16,
      Math.floor(config?.maxIsolateEntries ?? 500)
    ),
    maxIsolateBytes,
    maxIsolateItemBytes,
  };
}
