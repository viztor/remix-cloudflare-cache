/**
 * Bounded per-isolate invalidation fence (`fence.ts`).
 *
 * Combines a monotonic per-isolate sequence counter with wall-clock timestamps
 * so slow renders started *before* a mutation cannot commit stale HTML/fragments
 * into L1, L2, or durable storage after the mutation already invalidated them —
 * while remaining immune to same-millisecond `Date.now()` ties and Cloudflare
 * Workers Spectre-frozen clocks (`Date.now()` staying constant between I/O).
 */

import { canonicalizePathname } from "./url-match.ts";

// Forced renders supersede older fills without sharing promises or live I/O
// across Worker requests. Retain only forced keys; if a marker is evicted,
// conservatively skip writes that started before it. No wall clock required.
const refreshes = new Map<string, number>();
let refreshSequence = 0;
let evictedThrough = 0;

export function captureRefresh(key: string, force?: boolean): () => boolean {
  if (force) {
    refreshes.delete(key);
    refreshes.set(key, ++refreshSequence);
    if (refreshes.size > 2048) {
      const [oldest, sequence] = refreshes.entries().next().value!;
      refreshes.delete(oldest);
      evictedThrough = sequence;
    }
  }
  const started = refreshSequence;
  return () =>
    started === refreshSequence ||
    (started >= evictedThrough && (refreshes.get(key) ?? 0) <= started);
}

export type FenceRenderToken = {
  readonly at: number;
  readonly seq: number;
};

/** Pluggable render-vs-mutation fence contract implemented by `InvalidationFence`. */
export type InvalidationFenceAdapter = {
  readonly size?: number;
  beginRender(at?: number): FenceRenderToken;
  mark(keys: Iterable<string>, at?: number): void;
  isStaleRender(
    started: number | FenceRenderToken,
    tags: Iterable<string>,
    pathname: string,
    origin?: string
  ): boolean;
  clear?(): void;
};

/** Configuration or custom adapter accepted by `fence` options (`false` disables fencing). */
export type InvalidationFenceInput =
  | boolean
  | number
  | { maxEntries?: number }
  | InvalidationFenceAdapter
  | null;

type FenceRecord = {
  readonly at: number;
  readonly seq: number;
};

export class InvalidationFence implements InvalidationFenceAdapter {
  private readonly records = new Map<string, FenceRecord>();
  private readonly maxEntries: number;
  private seq = 0;

  constructor(maxEntries = 2048) {
    this.maxEntries = Math.max(64, Math.floor(maxEntries));
  }

  /** Capture a logical render-start token BEFORE executing route/data loaders. */
  beginRender(at = Date.now()): FenceRenderToken {
    return { at, seq: this.seq };
  }

  /** Record mutation invalidation for one or more `tag:*` / `path:*` keys. */
  mark(keys: Iterable<string>, at = Date.now()): void {
    this.seq += 1;
    const rec: FenceRecord = { at, seq: this.seq };
    for (const k of keys) {
      this.records.delete(k);
      this.records.set(k, rec);
    }
    while (this.records.size > this.maxEntries) {
      const oldest = this.records.keys().next().value;
      if (oldest === undefined) break;
      this.records.delete(oldest);
    }
  }

  private isRecordNewer(
    rec: FenceRecord | undefined,
    started: number | FenceRenderToken
  ): boolean {
    if (!rec) return false;
    if (typeof started === "number") {
      return rec.at >= started;
    }
    return rec.seq > started.seq;
  }

  /**
   * Returns `true` if a mutation invalidated `pathname` (optionally scoped to
   * `origin`) or any of `tags` after `started`, meaning the render must not
   * write to cache.
   */
  isStaleRender(
    started: number | FenceRenderToken,
    tags: Iterable<string>,
    pathname: string,
    origin?: string
  ): boolean {
    const cleanPath = canonicalizePathname(pathname);
    if (origin) {
      if (
        this.isRecordNewer(
          this.records.get(`path:${origin}${cleanPath}`),
          started
        )
      ) {
        return true;
      }
    }
    if (this.isRecordNewer(this.records.get(`path:${cleanPath}`), started)) {
      return true;
    }
    for (const raw of tags) {
      const tag = raw.trim();
      if (!tag) continue;
      if (this.isRecordNewer(this.records.get(`tag:${tag}`), started)) {
        return true;
      }
    }
    return false;
  }

  /** Number of active fence entries tracked in this isolate. */
  get size(): number {
    return this.records.size;
  }

  /** Clear all tracked fence entries (intended for test resets). */
  clear(): void {
    this.records.clear();
  }
}

/** Runtime type guard for custom `InvalidationFenceAdapter` implementations. */
export function isInvalidationFenceAdapter(
  value: unknown
): value is InvalidationFenceAdapter {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { beginRender?: unknown }).beginRender === "function" &&
    typeof (value as { mark?: unknown }).mark === "function" &&
    typeof (value as { isStaleRender?: unknown }).isStaleRender === "function"
  );
}

/**
 * Normalize an `InvalidationFenceInput` (`false` / `null` to disable, custom
 * `InvalidationFenceAdapter`, max-entry count, or `true`).
 */
export function resolveInvalidationFence(
  input: InvalidationFenceInput | undefined,
  enabledByDefault = true
): InvalidationFenceAdapter | null {
  if (input === false || input === null) return null;
  if (input === undefined && !enabledByDefault) return null;
  if (isInvalidationFenceAdapter(input)) return input;
  if (typeof input === "number") return new InvalidationFence(input);
  if (typeof input === "object" && input !== null) {
    return new InvalidationFence(input.maxEntries);
  }
  return new InvalidationFence();
}
