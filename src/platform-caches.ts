/**
 * Cloudflare Platform Cache Helpers (Mechanisms #5, #6a/6b, #9, #11).
 *
 * Complements the Edge HTTP & R2 response/data stores with clean, structural
 * (zero-dependency) primitives for the remaining Cloudflare Workers read
 * acceleration layers:
 *
 * - **#5 Isolate In-Memory LRU (`createIsolateLruCache`)**: Bounded sub-ms L1
 *   micro-cache protecting V8's 128 MB isolate RAM ceiling. (Never store
 *   Durable Object per-instance state in module globals — use `this.*` inside DOs.)
 * - **#6a / #6b Two-Tier Isolate + Workers KV / KV Instant (`createKvTieredCache`)**:
 *   L1 bounded isolate LRU (5–15s) in front of Classic KV (`cacheTtl >= 30s`)
 *   or Workers KV Instant (`mode: "instant"`, Quicksilver sub-2ms reads, 1 MB cap).
 * - **#9 D1 Global Read Replicas (`openD1ReadSession` / `withD1BookmarkHeader`)**:
 *   Routes public reads to regional SQLite replicas (`"first-unconstrained"`)
 *   and preserves causal read-your-own-writes via `x-d1-bookmark` headers.
 * - **#11 AI Gateway & Workers AI Prefix Cache (`buildAiGatewayHeaders` / `readAiGatewayCacheStatus`)**:
 *   Stamps `cf-aig-cache-ttl`, `cf-aig-cache-key`, `cf-aig-skip-cache`,
 *   `cf-aig-metadata` (enforcing the 5-key cap), and `x-session-affinity` for
 *   GPU prefill token reuse.
 */

import { sha256HexSync } from "./crypto.ts";
import { estimateValueHeapBytes } from "./types.ts";

// ── #5: Isolate In-Memory Bounded LRU Micro-Cache ───────────────────────────

export type IsolateLruOptions = {
  /** Maximum entries kept in RAM on this isolate. Defaults to `500`. */
  maxEntries?: number;
  /** Maximum estimated V8 heap bytes kept in RAM across all entries (protects 128 MB isolates). Defaults to `8 MiB`. */
  maxBytes?: number;
  /** Maximum estimated V8 heap bytes for a single entry (oversized values skip storage). Defaults to `512 KiB`. */
  maxItemBytes?: number;
  /** Default entry TTL in milliseconds. Defaults to `10_000` (10s). */
  defaultTtlMs?: number;
};

export type IsolateLruCache<T> = {
  readonly size: number;
  readonly usedBytes: number;
  get(key: string): T | undefined;
  set(key: string, value: T, ttlMs?: number): void;
  delete(key: string): boolean;
  clear(): void;
  getOrLoad(key: string, load: () => Promise<T>, ttlMs?: number): Promise<T>;
};

/**
 * Create a bounded per-isolate in-memory LRU cache (0 ms, $0) for JWKS keys,
 * tenant config, compiled schemas, or hot flags, enforcing both entry-count
 * and V8 heap byte ceilings.
 *
 * Note: Never use module-level caches to hold per-instance state inside a
 * Durable Object class (multiple DO instances can share one isolate — keep DO
 * state on `this.*` instead).
 */
export function createIsolateLruCache<T>(
  options?: IsolateLruOptions
): IsolateLruCache<T> {
  const maxEntries = Math.max(1, Math.floor(options?.maxEntries ?? 500));
  const maxBytes = Math.max(
    256,
    Math.floor(options?.maxBytes ?? 8 * 1024 * 1024)
  );
  const maxItemBytes = Math.min(
    maxBytes,
    Math.max(256, Math.floor(options?.maxItemBytes ?? 512 * 1024))
  );
  const defaultTtlMs = Math.max(1, Math.floor(options?.defaultTtlMs ?? 10_000));
  const map = new Map<string, { value: T; expiresAt: number; bytes: number }>();
  let usedBytes = 0;

  const removeKey = (key: string): boolean => {
    const existing = map.get(key);
    if (!existing) return false;
    map.delete(key);
    usedBytes = Math.max(0, usedBytes - existing.bytes);
    return true;
  };

  const get = (key: string): T | undefined => {
    const slot = map.get(key);
    if (!slot) return undefined;
    if (Date.now() >= slot.expiresAt) {
      removeKey(key);
      return undefined;
    }
    // Touch for LRU recency.
    map.delete(key);
    map.set(key, slot);
    return slot.value;
  };

  const set = (key: string, value: T, ttlMs = defaultTtlMs): void => {
    let estimated = 48 + key.length * 2;
    if (estimated <= maxItemBytes) {
      estimated += estimateValueHeapBytes(value, maxItemBytes - estimated);
    }
    if (estimated > maxItemBytes) {
      removeKey(key);
      return;
    }
    removeKey(key);
    while (
      map.size > 0 &&
      (map.size >= maxEntries || usedBytes + estimated > maxBytes)
    ) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      removeKey(oldest);
    }
    map.set(key, {
      value,
      expiresAt: Date.now() + Math.max(1, Math.floor(ttlMs)),
      bytes: estimated,
    });
    usedBytes += estimated;
  };

  const getOrLoad = async (
    key: string,
    load: () => Promise<T>,
    ttlMs = defaultTtlMs
  ): Promise<T> => {
    const hit = get(key);
    if (hit !== undefined) return hit;
    const value = await load();
    set(key, value, ttlMs);
    return value;
  };

  return {
    get size() {
      return map.size;
    },
    get usedBytes() {
      return usedBytes;
    },
    get,
    set,
    delete: removeKey,
    clear: () => {
      map.clear();
      usedBytes = 0;
    },
    getOrLoad,
  };
}

// ── #6a / #6b: Two-Tier Isolate LRU + Workers KV / KV Instant ───────────────

export type KvNamespaceLike = {
  get(
    key: string,
    options?: { type?: "text" | "json"; cacheTtl?: number }
  ): Promise<unknown>;
  put(
    key: string,
    value: string,
    options?: { expirationTtl?: number }
  ): Promise<void>;
  delete(key: string): Promise<void>;
};

export type KvCacheMode = "classic" | "instant";

export type KvTieredCacheOptions = {
  kv: KvNamespaceLike;
  /**
   * - `"classic"` (default): Classic Workers KV (up to 25 MiB/value, PoP read
   *   cache with minimum `cacheTtl: 30` seconds).
   * - `"instant"`: Workers KV Instant (Quicksilver push to 300+ PoPs in ~250ms,
   *   sub-2ms p99 reads, 1 MB namespace cap — guards against oversized writes).
   */
  mode?: KvCacheMode;
  /** L1 isolate LRU TTL in milliseconds. Defaults to `10_000` (10s). */
  l1TtlMs?: number;
  /** Max entries in L1 isolate LRU. Defaults to `500`. */
  l1MaxEntries?: number;
  /** Classic KV `cacheTtl` in seconds (clamped to Cloudflare's >= 30s minimum). Defaults to `60`. */
  kvCacheTtlSec?: number;
  /** Optional prefix prepended to all KV keys (e.g. `"tenant:"`). */
  keyPrefix?: string;
  /** Safety limit for single-value write size in `"instant"` mode (bytes). Defaults to `32_768` (32 KiB). */
  maxInstantValueBytes?: number;
};

export type KvTieredCache<T> = {
  get(key: string): Promise<T | null>;
  set(
    key: string,
    value: T,
    options?: { expirationTtlSec?: number }
  ): Promise<void>;
  delete(key: string): Promise<void>;
  clearL1(): void;
};

/**
 * Two-tier config & state cache: Bounded V8 Isolate LRU (0 ms, $0) backed by
 * Workers KV Classic (`cacheTtl >= 30s`) or Workers KV Instant (`mode: "instant"`).
 */
export function createKvTieredCache<T>(
  options: KvTieredCacheOptions
): KvTieredCache<T> {
  const mode: KvCacheMode = options.mode ?? "classic";
  const prefix = options.keyPrefix ?? "";
  const kvCacheTtl = Math.max(30, Math.floor(options.kvCacheTtlSec ?? 60));
  const maxInstantBytes = Math.max(
    1024,
    Math.floor(options.maxInstantValueBytes ?? 32_768)
  );
  const l1 = createIsolateLruCache<T | null>({
    maxEntries: options.l1MaxEntries ?? 500,
    defaultTtlMs: options.l1TtlMs ?? 10_000,
  });

  const fullKey = (key: string) => `${prefix}${key}`;

  return {
    async get(key: string): Promise<T | null> {
      const k = fullKey(key);
      const cached = l1.get(k);
      if (cached !== undefined) return cached;

      const raw =
        mode === "instant"
          ? await options.kv.get(k, { type: "json" })
          : await options.kv.get(k, { type: "json", cacheTtl: kvCacheTtl });
      const value = (raw ?? null) as T | null;
      l1.set(k, value);
      return value;
    },

    async set(
      key: string,
      value: T,
      putOpts?: { expirationTtlSec?: number }
    ): Promise<void> {
      const k = fullKey(key);
      const encoded = JSON.stringify(value);
      if (mode === "instant") {
        const byteLen = new TextEncoder().encode(encoded).byteLength;
        if (byteLen > maxInstantBytes) {
          throw new RangeError(
            `KV Instant value for "${k}" is ${byteLen} bytes (limit ${maxInstantBytes}); keep KV Instant strictly for compact routing/flag records.`
          );
        }
      }
      const ttl =
        putOpts?.expirationTtlSec !== undefined
          ? Math.max(60, Math.floor(putOpts.expirationTtlSec))
          : undefined;
      await options.kv.put(
        k,
        encoded,
        ttl !== undefined ? { expirationTtl: ttl } : undefined
      );
      l1.set(k, value);
    },

    async delete(key: string): Promise<void> {
      const k = fullKey(key);
      l1.delete(k);
      await options.kv.delete(k);
    },

    clearL1: () => l1.clear(),
  };
}

// ── #9: D1 Global Read Replicas (`withSession` + Causal Bookmarks) ──────────

export type D1SessionLike = {
  getBookmark?(): string | null;
};

export type D1DatabaseLike<TSession extends D1SessionLike = D1SessionLike> = {
  withSession?(constraintOrBookmark?: string): TSession;
};

export type D1ReadMode = "read-replica" | "read-your-writes" | "primary";

export type OpenD1SessionOptions = {
  /**
   * - `"read-replica"` (default): `withSession("first-unconstrained")` — hits
   *   the nearest regional SQLite replica (~2–15ms, $0 extra). Best for SSR,
   *   search, and public lookups.
   * - `"read-your-writes"`: passes the client's `x-d1-bookmark` header (or
   *   `"first-unconstrained"` when absent) to preserve causal consistency across
   *   mutations and immediate reloads.
   * - `"primary"`: `withSession("first-primary")` — routes directly to the
   *   primary database for strong auth/billing reads.
   */
  mode?: D1ReadMode;
  /** Incoming request (used in `"read-your-writes"` mode to read the bookmark header). */
  request?: Request;
  /** Header name carrying the D1 bookmark token. Defaults to `"x-d1-bookmark"`. */
  bookmarkHeader?: string;
};

/**
 * Open a D1 Read Replication session matching the route's consistency requirement.
 *
 * Falls back gracefully to the raw `db` object when running against a local
 * mock or runtime that does not implement `withSession()`.
 */
export function openD1ReadSession<
  TDb extends D1DatabaseLike<TSession>,
  TSession extends D1SessionLike = D1SessionLike,
>(db: TDb, options?: OpenD1SessionOptions): TSession | TDb {
  if (typeof db.withSession !== "function") {
    return db;
  }
  const mode: D1ReadMode = options?.mode ?? "read-replica";
  if (mode === "primary") {
    return db.withSession("first-primary");
  }
  if (mode === "read-your-writes") {
    const headerName = options?.bookmarkHeader ?? "x-d1-bookmark";
    const bookmark = options?.request?.headers.get(headerName)?.trim();
    return db.withSession(bookmark || "first-unconstrained");
  }
  return db.withSession("first-unconstrained");
}

/**
 * Attach the updated D1 session bookmark onto an outgoing `Response` so the
 * client can pass it back on the next request for causal read-your-own-writes.
 */
export function withD1BookmarkHeader(
  response: Response,
  session: D1SessionLike | D1DatabaseLike | null | undefined,
  bookmarkHeader = "x-d1-bookmark"
): Response {
  const bookmark =
    session &&
    "getBookmark" in session &&
    typeof session.getBookmark === "function"
      ? session.getBookmark()
      : null;
  if (!bookmark) return response;
  const headers = new Headers(response.headers);
  headers.set(bookmarkHeader, bookmark);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

// ── #11: AI Gateway Response Cache & Workers AI Prefix Affinity ─────────────

export type AiGatewayHeaderOptions = {
  /** Cache deterministic LLM/embedding responses in Cloudflare AI Gateway for N seconds (`cf-aig-cache-ttl`). */
  cacheTtlSec?: number;
  /**
   * Custom normalized cache key (`cf-aig-cache-key`). Pass a raw string or an
   * object/array which will be deterministically SHA-256 hashed so volatile
   * request IDs or timestamps do not defeat cache hits.
   */
  cacheKey?: string | Record<string, unknown>;
  /** Force bypass on user retry (`cf-aig-skip-cache: true`). */
  skipCache?: boolean;
  /**
   * Sparse Cloudflare AI Gateway metadata (`cf-aig-metadata`).
   * Cloudflare enforces a hard 5-key limit — throws `RangeError` if > 5 keys are passed.
   */
  metadata?: Readonly<Record<string, string | number | boolean>>;
  /**
   * Workers AI GPU prompt-prefix session affinity (`x-session-affinity`) so
   * multi-turn agent calls hit the same GPU instance's cached prefill tokens.
   */
  sessionAffinity?: string;
};

/**
 * Build Cloudflare AI Gateway & Workers AI caching headers safely.
 */
export function buildAiGatewayHeaders(
  options: AiGatewayHeaderOptions
): Record<string, string> {
  const headers: Record<string, string> = {};

  if (options.skipCache) {
    headers["cf-aig-skip-cache"] = "true";
  } else if (
    options.cacheTtlSec !== undefined &&
    Number.isFinite(options.cacheTtlSec) &&
    options.cacheTtlSec > 0
  ) {
    headers["cf-aig-cache-ttl"] = String(Math.floor(options.cacheTtlSec));
  }

  if (options.cacheKey !== undefined) {
    if (typeof options.cacheKey === "string") {
      const clean = options.cacheKey.trim();
      if (clean) headers["cf-aig-cache-key"] = clean;
    } else {
      const sortedEntries = Object.entries(options.cacheKey).sort(([a], [b]) =>
        a.localeCompare(b)
      );
      headers["cf-aig-cache-key"] = sha256HexSync(
        JSON.stringify(sortedEntries)
      );
    }
  }

  if (options.metadata) {
    const entries = Object.entries(options.metadata);
    if (entries.length > 5) {
      throw new RangeError(
        `Cloudflare AI Gateway cf-aig-metadata supports at most 5 keys (received ${entries.length}).`
      );
    }
    if (entries.length > 0) {
      headers["cf-aig-metadata"] = JSON.stringify(options.metadata);
    }
  }

  if (options.sessionAffinity?.trim()) {
    headers["x-session-affinity"] = options.sessionAffinity.trim();
  }

  return headers;
}

/** Read `cf-aig-cache-status` (`"HIT" | "MISS" | "BYPASS" | null`) from an AI Gateway response. */
export function readAiGatewayCacheStatus(
  response: Response
): "HIT" | "MISS" | "BYPASS" | null {
  const raw = response.headers.get("cf-aig-cache-status")?.trim().toUpperCase();
  if (raw === "HIT" || raw === "MISS" || raw === "BYPASS") {
    return raw;
  }
  return null;
}
