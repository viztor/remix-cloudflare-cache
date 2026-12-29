/**
 * Byte-bounded per-isolate L1 LRU cache (`Uint8Array` + header tuples) for
 * Cloudflare Workers (`workerd`).
 *
 * Guards against the 128 MB per-isolate V8 heap + ArrayBuffer ceiling via three
 * explicit bounds:
 * - `maxBytes` (default `16 MiB`): total isolate byte budget
 * - `maxItemBytes` (default `256 KiB`): single-entry cap so large documents stay
 *   in L2 `caches.default` without evicting dozens of small `<Frame>` fragments
 * - `maxEntries` (default `512`): object/header metadata overhead cap
 *
 * Stores pure V8 heap `Uint8Array` records (never `Response` or `ReadableStream`)
 * so concurrent requests safely share cached payloads across `workerd` I/O
 * contexts, tracks fresh vs. stale SWR windows, and maintains an inverted tag
 * index for O(1) in-isolate tag invalidation.
 */

import type { CacheScope } from "./types.ts";

export type SharedCacheRecord = {
  readonly status: number;
  readonly statusText: string;
  readonly headers: readonly (readonly [string, string])[];
  readonly etag: string | null;
  readonly body: Uint8Array<ArrayBuffer>;
  readonly scope: CacheScope;
  readonly ttl: number;
  readonly swr: number;
  readonly tags: readonly string[];
  readonly storedAt: number;
  /** Precomputed byte offsets of the secret CSP nonce sentinel inside `body` (empty when CSP nonce rewriting is inactive). */
  readonly nonceOffsets?: readonly number[];
};

export type StoredL1Entry = SharedCacheRecord & {
  readonly freshUntil: number;
  readonly staleUntil: number;
  readonly byteWeight: number;
};

export type L1CacheOptions = {
  /** Total isolate L1 budget in bytes (default `16 MiB` of the 128 MB isolate cap). */
  maxBytes?: number;
  /** Max payload size for a single L1 entry (default `256 KiB`; larger entries stream from L2). */
  maxItemBytes?: number;
  /** Max entry count to bound JS object / header metadata overhead (default `512`). */
  maxEntries?: number;
};

export type L1CacheStats = {
  entries: number;
  usedBytes: number;
  maxBytes: number;
  maxItemBytes: number;
  maxEntries: number;
};

/** Result returned by `L1CacheAdapter.get()`. */
export type L1CacheLookupResult = {
  /** Deadlines let response caches forward only the remaining freshness. */
  readonly entry: SharedCacheRecord &
    Partial<Pick<StoredL1Entry, "freshUntil" | "staleUntil">>;
  readonly state: "fresh" | "stale";
};

/**
 * Pluggable L1 isolate cache contract implemented by `ByteBoundedLruCache`
 * and any custom in-memory or tier-1 cache store.
 */
export type L1CacheAdapter = {
  readonly maxItemBytes: number;
  readonly stats?: L1CacheStats;
  get(key: string, now?: number): L1CacheLookupResult | null;
  /**
   * Insert an entry. `record.ttl` and `record.swr` are measured from `now`
   * (callers backfilling an aged L2/L3 entry should pass the remaining TTL);
   * `record.storedAt` is retained for tag-manifest freshness checks.
   */
  set(key: string, record: SharedCacheRecord, now?: number): boolean;
  delete(key: string): boolean;
  invalidateTags(tags: Iterable<string>): number;
  deleteWhere(
    predicate: (key: string, entry: SharedCacheRecord) => boolean
  ): number;
  clear?(): void;
};

/** Configuration or custom adapter accepted by `l1` options (`false` disables L1). */
export type L1CacheInput = boolean | L1CacheOptions | L1CacheAdapter | null;

const BASE_ENTRY_OVERHEAD_BYTES = 256;

function computeByteWeight(
  bodyBytes: number,
  headers: readonly (readonly [string, string])[],
  key: string
): number {
  let headerBytes = key.length * 2;
  for (const [k, v] of headers) {
    headerBytes += (k.length + v.length) * 2;
  }
  return BASE_ENTRY_OVERHEAD_BYTES + headerBytes + bodyBytes;
}

/**
 * O(1) insertion-ordered `Map` LRU cache storing byte-weighted `SharedCacheRecord`
 * entries with fresh/stale SWR states and an inverted tag index.
 */
export class ByteBoundedLruCache implements L1CacheAdapter {
  readonly maxBytes: number;
  readonly maxItemBytes: number;
  readonly maxEntries: number;

  private readonly map = new Map<string, StoredL1Entry>();
  private readonly tagIndex = new Map<string, Set<string>>();
  private usedBytes = 0;

  constructor(options: L1CacheOptions = {}) {
    this.maxBytes = Math.max(
      1024,
      Math.floor(options.maxBytes ?? 16 * 1024 * 1024)
    );
    this.maxItemBytes = Math.max(
      256,
      Math.floor(options.maxItemBytes ?? 256 * 1024)
    );
    this.maxEntries = Math.max(1, Math.floor(options.maxEntries ?? 512));
  }

  get stats(): L1CacheStats {
    return {
      entries: this.map.size,
      usedBytes: this.usedBytes,
      maxBytes: this.maxBytes,
      maxItemBytes: this.maxItemBytes,
      maxEntries: this.maxEntries,
    };
  }

  get(
    key: string,
    now = Date.now()
  ): { entry: StoredL1Entry; state: "fresh" | "stale" } | null {
    const entry = this.map.get(key);
    if (!entry) return null;

    if (now >= entry.staleUntil) {
      this.delete(key);
      return null;
    }

    // Promote to MRU in O(1)
    this.map.delete(key);
    this.map.set(key, entry);

    return {
      entry,
      state: now < entry.freshUntil ? "fresh" : "stale",
    };
  }

  set(key: string, record: SharedCacheRecord, now = Date.now()): boolean {
    if (record.ttl <= 0 || record.body.byteLength > this.maxItemBytes) {
      return false;
    }

    const byteWeight = computeByteWeight(
      record.body.byteLength,
      record.headers,
      key
    );
    if (byteWeight > this.maxBytes) {
      return false;
    }

    // Remove previous version first so `usedBytes` and `tagIndex` stay exact
    if (this.map.has(key)) {
      this.delete(key);
    }

    // Evict LRU entries until both byte budget and entry count fit
    while (
      this.map.size > 0 &&
      (this.usedBytes + byteWeight > this.maxBytes ||
        this.map.size >= this.maxEntries)
    ) {
      const oldestKey = this.map.keys().next().value;
      if (oldestKey === undefined) break;
      this.delete(oldestKey);
    }

    const ttlSec = Math.max(1, Math.floor(record.ttl));
    const swrSec = Math.max(0, Math.floor(record.swr));
    const stored: StoredL1Entry = {
      ...record,
      freshUntil: now + ttlSec * 1000,
      staleUntil: now + (ttlSec + swrSec) * 1000,
      byteWeight,
    };

    this.map.set(key, stored);
    this.usedBytes += byteWeight;

    for (const tag of stored.tags) {
      let keys = this.tagIndex.get(tag);
      if (!keys) {
        keys = new Set();
        this.tagIndex.set(tag, keys);
      }
      keys.add(key);
    }

    return true;
  }

  delete(key: string): boolean {
    const entry = this.map.get(key);
    if (!entry) return false;

    this.map.delete(key);
    this.usedBytes = Math.max(0, this.usedBytes - entry.byteWeight);

    for (const tag of entry.tags) {
      const keys = this.tagIndex.get(tag);
      if (keys) {
        keys.delete(key);
        if (keys.size === 0) this.tagIndex.delete(tag);
      }
    }
    return true;
  }

  invalidateTags(tags: Iterable<string>): number {
    const keysToDelete = new Set<string>();
    for (const raw of tags) {
      const tag = raw.trim();
      if (!tag) continue;
      const indexed = this.tagIndex.get(tag);
      if (indexed) {
        for (const k of indexed) keysToDelete.add(k);
      }
    }
    for (const k of keysToDelete) {
      this.delete(k);
    }
    return keysToDelete.size;
  }

  deleteWhere(
    predicate: (key: string, entry: StoredL1Entry) => boolean
  ): number {
    const toRemove: string[] = [];
    for (const [key, entry] of this.map) {
      if (predicate(key, entry)) toRemove.push(key);
    }
    for (const key of toRemove) {
      this.delete(key);
    }
    return toRemove.length;
  }

  clear(): void {
    this.map.clear();
    this.tagIndex.clear();
    this.usedBytes = 0;
  }
}

/** Runtime type guard for custom `L1CacheAdapter` implementations. */
export function isL1CacheAdapter(value: unknown): value is L1CacheAdapter {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { get?: unknown }).get === "function" &&
    typeof (value as { set?: unknown }).set === "function" &&
    typeof (value as { delete?: unknown }).delete === "function" &&
    typeof (value as { invalidateTags?: unknown }).invalidateTags ===
      "function" &&
    typeof (value as { deleteWhere?: unknown }).deleteWhere === "function"
  );
}

/**
 * Normalize an `L1CacheInput` (`false` / `null` to disable, custom `L1CacheAdapter`,
 * or `L1CacheOptions` / `true`) into an active `L1CacheAdapter` or `null`.
 */
export function resolveL1Cache(
  input: L1CacheInput | undefined,
  defaults?: L1CacheOptions & { enabledByDefault?: boolean }
): L1CacheAdapter | null {
  if (input === false || input === null) return null;
  if (input === undefined && defaults?.enabledByDefault === false) {
    return null;
  }
  if (isL1CacheAdapter(input)) {
    return input;
  }
  const opts = typeof input === "object" && input !== null ? input : {};
  return new ByteBoundedLruCache({
    maxBytes: opts.maxBytes ?? defaults?.maxBytes,
    maxItemBytes: opts.maxItemBytes ?? defaults?.maxItemBytes,
    maxEntries: opts.maxEntries ?? defaults?.maxEntries,
  });
}
