/**
 * O(1) Tag Invalidation Manifest (Next.js `tagsManifest` + shared R2 backing).
 *
 * Instead of listing or scanning R2 buckets on `revalidateTag("entity:foo")`,
 * each invalidated tag writes a single small timestamp marker under
 * `tags/<tagVersion>/<encodedTag>.json` (and updates the isolate's L1 map):
 *
 * - `stale`: entries created before `stale` are served stale-while-revalidate.
 * - `expired`: entries created before `expired` (once `expired <= now`) must
 *   blocking-regenerate and are never served stale.
 *
 * Load-bearing write order (matching Next.js `executeRevalidates` & Vinext):
 * 1. Update isolate L1 + mark `pendingRevalidatedTags` for same-request read-your-own-writes.
 * 2. Persist durable R2 tag markers FIRST.
 * 3. Only after durable markers succeed, dispatch (or batch at Server Action exit)
 *    Cloudflare Workers Cache entrypoint invalidations (100 tags/call).
 */

import {
  adapterId,
  getActiveCacheConfig,
  resolveStoreVersion,
} from "./cache-version.ts";
import {
  getRequestCacheContext,
  hasPendingRevalidatedTag,
  markPendingRevalidatedTags,
  queuePendingEdgeInvalidation,
  recordActionRevalidation,
  scheduleBackground,
} from "./context.ts";
import { toHeaderTag } from "./http-utils.ts";
import { CACHE_LIFE_PROFILES } from "./types.ts";
import type {
  CacheLifeProfileName,
  EdgeInvalidatorMap,
  R2BucketLike,
  R2ObjectLike,
  TagManifestEntry,
} from "./types.ts";

const ISOLATE_TAG_CHECK_TTL_MS = 15_000;
const MAX_ISOLATE_TAG_ENTRIES = 2_000;
const MAX_SNAPSHOT_TAG_ENTRIES = 2_000;

/**
 * Minimal pluggable backing store contract for `tag-manifest` (satisfied out of
 * the box by Cloudflare `R2Bucket`, `CacheStorageAdapter`, Redis/KV wrappers, or
 * in-memory stores).
 */
export type TagManifestStore = Pick<R2BucketLike, "get" | "put"> & {
  delete?(key: string): Promise<unknown>;
  list?(options: { prefix: string; limit: number }): Promise<{
    objects: readonly { key: string }[];
    truncated?: boolean;
  }>;
};

/** Compact rolling O(1) R2 snapshot of recent tag invalidation watermarks. */
export type TagManifestSnapshot = {
  readonly v: 1;
  readonly updatedAt: number;
  readonly lastInvalidatedAt: number;
  readonly prunedFloorAt: number;
  readonly entries: Record<string, TagManifestEntry>;
};

type IsolateTagSlot = {
  checkedAt: number;
  entry: TagManifestEntry | null;
};

type LoadedSnapshotState =
  | { readonly kind: "present"; readonly snapshot: TagManifestSnapshot }
  | { readonly kind: "absent" }
  | { readonly kind: "per-tag" }
  | { readonly kind: "unavailable" };

type IsolateSnapshotSlot = {
  checkedAt: number;
  state: LoadedSnapshotState | null;
  writeChain: Promise<void>;
};

const isolateTagManifest = new Map<string, IsolateTagSlot>();
function slotKey(tag: string, version: string, id: number): string {
  return `${id}:${version}:${tag}`;
}

// A store-less reader (e.g. an L1-only router) must still see all purges
// issued in this isolate. Bound readers see their own store and local purges.
const UNBOUND_READER = -1;
function localWatermark(tag: string, store: TagManifestStore | null) {
  const version = resolveEffectiveTagVersion();
  const local = isolateTagManifest.get(slotKey(tag, version, 0))?.entry ?? null;
  const id = store ? adapterId(store) : UNBOUND_READER;
  return mergeTagEntries(
    local,
    isolateTagManifest.get(slotKey(tag, version, id))?.entry ?? null
  );
}
let bucketSnapshotCaches = new WeakMap<
  TagManifestStore,
  Map<string, IsolateSnapshotSlot>
>();
let logicalClockFloorMs = 0;
let lastObservedInvalidationMs = -1;

function currentCacheClockMs(): number {
  const wall = Date.now();
  return wall > logicalClockFloorMs ? wall : logicalClockFloorMs;
}

/**
 * Compute a cache entry creation timestamp that is strictly greater than any
 * already-known invalidation watermark for `tags`, even when Cloudflare Workers
 * freezes `Date.now()` within a request or across sub-millisecond operations.
 */
export function getFreshCacheTimestamp(
  tags: readonly string[] = [],
  store: TagManifestStore | null = getRequestCacheContext()?.r2 ?? null
): number {
  // A render may discover its tags only after the origin responds. Order its
  // start after local AND just-read durable mutations on a frozen Worker clock.
  let ts = Math.max(currentCacheClockMs(), lastObservedInvalidationMs + 1);
  for (const raw of tags) {
    const clean = raw.trim();
    if (!clean) continue;
    const slot = localWatermark(clean, store);
    if (!slot) continue;
    const activeWatermark = Math.max(
      slot.stale ?? 0,
      slot.expired !== undefined && slot.expired <= ts ? slot.expired : 0
    );
    if (activeWatermark >= ts) {
      ts = activeWatermark + 1;
    }
  }
  if (ts > logicalClockFloorMs) {
    logicalClockFloorMs = ts;
  }
  return ts;
}

function setIsolateTagSlot(tag: string, slot: IsolateTagSlot): void {
  if (slot.entry) {
    // The event, not a future grace deadline, advances the logical clock.
    lastObservedInvalidationMs = Math.max(
      lastObservedInvalidationMs,
      entryInvalidatedWatermark(slot.entry)
    );
  }
  if (isolateTagManifest.has(tag)) {
    isolateTagManifest.delete(tag);
  } else if (isolateTagManifest.size >= MAX_ISOLATE_TAG_ENTRIES) {
    const oldest = isolateTagManifest.keys().next().value;
    if (oldest !== undefined) isolateTagManifest.delete(oldest);
  }
  isolateTagManifest.set(tag, slot);
}

function resolveEffectiveTagVersion(explicitVersion?: string): string {
  const cfg = getActiveCacheConfig();
  const baseVersion = explicitVersion ?? cfg.tagVersion;
  return resolveStoreVersion(baseVersion, cfg.cacheEnv, "v1", 64);
}

function getSnapshotSlot(
  r2: TagManifestStore,
  tagVersion: string
): IsolateSnapshotSlot {
  let byVersion = bucketSnapshotCaches.get(r2);
  if (!byVersion) {
    byVersion = new Map();
    bucketSnapshotCaches.set(r2, byVersion);
  }
  let slot = byVersion.get(tagVersion);
  if (!slot) {
    slot = {
      checkedAt: 0,
      state: null,
      writeChain: Promise.resolve(),
    };
    byVersion.set(tagVersion, slot);
  }
  return slot;
}

/** Test seam: clears the per-isolate tag manifest cache, snapshot cache, and logical clock floor. */
export function resetTagManifest(): void {
  isolateTagManifest.clear();
  bucketSnapshotCaches = new WeakMap();
  logicalClockFloorMs = 0;
  lastObservedInvalidationMs = -1;
}

function buildR2TagKeyForVersion(tag: string, version: string): string {
  return `tags/${version}/${encodeURIComponent(tag)}.json`;
}

function buildR2TagSnapshotKeyForVersion(version: string): string {
  return `tags/${version}/_snapshot/manifest.json`;
}

/** Build the R2 object key for an individual tag invalidation marker. */
export function buildR2TagKey(tag: string, tagVersion?: string): string {
  return buildR2TagKeyForVersion(tag, resolveEffectiveTagVersion(tagVersion));
}

/** Build the R2 object key for the compact O(1) tag-manifest watermark snapshot. */
export function buildR2TagSnapshotKey(tagVersion?: string): string {
  return buildR2TagSnapshotKeyForVersion(
    resolveEffectiveTagVersion(tagVersion)
  );
}

async function readR2ObjectText(obj: R2ObjectLike | null): Promise<string> {
  if (!obj) return "";
  if (typeof obj.text === "function") {
    return await obj.text();
  }
  if (obj.body) {
    return await new Response(obj.body).text();
  }
  return "";
}

function entryInvalidatedWatermark(entry: TagManifestEntry): number {
  const eventTs = entry.stale ?? entry.expired ?? 0;
  return typeof eventTs === "number" && Number.isFinite(eventTs) && eventTs > 0
    ? eventTs
    : 0;
}

function parseTagManifestSnapshot(raw: string): TagManifestSnapshot | null {
  try {
    const parsed = JSON.parse(raw) as Partial<TagManifestSnapshot> | null;
    if (!parsed || typeof parsed !== "object") return null;
    const rawEntries =
      parsed.entries && typeof parsed.entries === "object"
        ? (parsed.entries as Record<string, unknown>)
        : {};
    const entries: Record<string, TagManifestEntry> = Object.create(null);
    let computedMax = 0;
    for (const [tag, val] of Object.entries(rawEntries)) {
      const cleanTag = tag.trim();
      if (!cleanTag || !val || typeof val !== "object") continue;
      const candidate = val as Partial<TagManifestEntry>;
      const sanitized: TagManifestEntry = {};
      if (
        typeof candidate.stale === "number" &&
        Number.isFinite(candidate.stale)
      ) {
        sanitized.stale = candidate.stale;
      }
      if (
        typeof candidate.expired === "number" &&
        Number.isFinite(candidate.expired)
      ) {
        sanitized.expired = candidate.expired;
      }
      if (sanitized.stale === undefined && sanitized.expired === undefined) {
        continue;
      }
      entries[cleanTag] = sanitized;
      const wm = entryInvalidatedWatermark(sanitized);
      if (wm > computedMax) computedMax = wm;
    }
    const updatedAt =
      typeof parsed.updatedAt === "number" && Number.isFinite(parsed.updatedAt)
        ? parsed.updatedAt
        : computedMax;
    const prunedFloorAt =
      typeof parsed.prunedFloorAt === "number" &&
      Number.isFinite(parsed.prunedFloorAt) &&
      parsed.prunedFloorAt > 0
        ? parsed.prunedFloorAt
        : 0;
    const rawLast =
      typeof parsed.lastInvalidatedAt === "number" &&
      Number.isFinite(parsed.lastInvalidatedAt)
        ? parsed.lastInvalidatedAt
        : 0;
    const lastInvalidatedAt = Math.max(rawLast, computedMax, prunedFloorAt);
    return {
      v: 1,
      updatedAt,
      lastInvalidatedAt,
      prunedFloorAt,
      entries,
    };
  } catch {
    return null;
  }
}

function parseTagManifestEntry(raw: string): TagManifestEntry | null {
  try {
    const parsed = JSON.parse(raw) as Partial<TagManifestEntry> | null;
    if (!parsed || typeof parsed !== "object") return null;
    const entry: TagManifestEntry = {};
    if (typeof parsed.stale === "number" && Number.isFinite(parsed.stale)) {
      entry.stale = parsed.stale;
    }
    if (typeof parsed.expired === "number" && Number.isFinite(parsed.expired)) {
      entry.expired = parsed.expired;
    }
    return entry.stale !== undefined || entry.expired !== undefined
      ? entry
      : null;
  } catch {
    return null;
  }
}

async function readTagEntry(
  tag: string,
  r2: TagManifestStore | null,
  now = Date.now(),
  tagVersion = resolveEffectiveTagVersion(),
  ttlMs = ISOLATE_TAG_CHECK_TTL_MS
): Promise<TagManifestEntry | null> {
  const key = slotKey(tag, tagVersion, adapterId(r2));
  const cached = isolateTagManifest.get(key);
  if (cached && now >= cached.checkedAt && now - cached.checkedAt < ttlMs) {
    return cached.entry;
  }

  if (!r2) {
    return cached?.entry ?? null;
  }

  const ctx = getRequestCacheContext();
  const existingRead = ctx?.tagReads.get(key);
  if (existingRead) return existingRead;

  const readPromise = (async (): Promise<TagManifestEntry | null> => {
    try {
      const obj = await r2.get(buildR2TagKeyForVersion(tag, tagVersion));
      const rawText = await readR2ObjectText(obj);
      const entry = rawText ? parseTagManifestEntry(rawText) : null;
      const merged = mergeTagEntries(
        isolateTagManifest.get(key)?.entry ?? null,
        entry
      );
      setIsolateTagSlot(key, { checkedAt: now, entry: merged });
      return merged;
    } catch {
      return cached?.entry ?? null;
    }
  })();

  ctx?.tagReads.set(key, readPromise);
  return readPromise;
}

function isHardPurgeEntry(entry: TagManifestEntry): boolean {
  return (
    entry.expired !== undefined &&
    (entry.stale === undefined || entry.expired <= entry.stale)
  );
}

function mergeTagEntries(
  a: TagManifestEntry | null,
  b: TagManifestEntry | null
): TagManifestEntry | null {
  if (!a) return b;
  if (!b) return a;
  const stale =
    a.stale !== undefined && b.stale !== undefined
      ? Math.max(a.stale, b.stale)
      : (a.stale ?? b.stale);
  let expired: number | undefined;
  if (a.expired === undefined) {
    expired = b.expired;
  } else if (b.expired === undefined) {
    expired = a.expired;
  } else {
    const aEvent = a.stale ?? a.expired;
    const bEvent = b.stale ?? b.expired;
    const aPurge = isHardPurgeEntry(a);
    const bPurge = isHardPurgeEntry(b);
    if (bEvent > aEvent) {
      expired = bPurge || aPurge ? b.expired : Math.min(a.expired, b.expired);
    } else if (aEvent > bEvent) {
      expired = aPurge || bPurge ? a.expired : Math.min(a.expired, b.expired);
    } else {
      expired = Math.min(a.expired, b.expired);
    }
  }
  if (stale === undefined && expired === undefined) return null;
  return {
    ...(stale !== undefined ? { stale } : {}),
    ...(expired !== undefined ? { expired } : {}),
  };
}

export type TagFreshnessState = "fresh" | "stale" | "expired";

/**
 * Zero-I/O synchronous isolate tag check used on the hot `L1-HIT` fast path.
 * Inspects only the in-memory `isolateTagManifest` (never touches R2).
 */
export function evaluateIsolateTagStateSync(
  tags: readonly string[],
  entryCreatedAtMs: number,
  nowMs?: number,
  store: TagManifestStore | null = getRequestCacheContext()?.r2 ?? null
): TagFreshnessState {
  if (getRequestCacheContext()?.tagManifestEnabled === false) {
    return "fresh";
  }
  if (tags.length === 0 || isolateTagManifest.size === 0) return "fresh";
  const now =
    nowMs !== undefined
      ? Math.max(nowMs, logicalClockFloorMs)
      : currentCacheClockMs();
  let isStale = false;
  for (const raw of tags) {
    const tag = raw.trim();
    if (!tag) continue;
    const entry = localWatermark(tag, store);
    if (!entry) continue;
    const invalidatedAt = entry.stale ?? entry.expired;
    if (
      typeof entry.expired === "number" &&
      entry.expired <= now &&
      typeof invalidatedAt === "number" &&
      invalidatedAt >= entryCreatedAtMs
    ) {
      return "expired";
    }
    if (typeof entry.stale === "number" && entry.stale >= entryCreatedAtMs) {
      isStale = true;
    }
  }
  return isStale ? "stale" : "fresh";
}

function buildNextSnapshot(
  base: TagManifestSnapshot | null,
  changes: ReadonlyMap<string, TagManifestEntry>,
  now: number,
  maxEntries: number
): TagManifestSnapshot {
  const cap = Math.max(1, Math.floor(maxEntries));
  const mergedEntries: Record<string, TagManifestEntry> = Object.assign(
    Object.create(null),
    base?.entries
  );
  let lastInvalidatedAt = base?.lastInvalidatedAt ?? 0;
  let prunedFloorAt = base?.prunedFloorAt ?? 0;

  for (const [tag, incoming] of changes) {
    const combined =
      mergeTagEntries(mergedEntries[tag] ?? null, incoming) ?? incoming;
    mergedEntries[tag] = combined;
    const wm = entryInvalidatedWatermark(combined);
    if (wm > lastInvalidatedAt) lastInvalidatedAt = wm;
  }

  const keys = Object.keys(mergedEntries);
  let finalEntries = mergedEntries;
  if (keys.length > cap) {
    const ranked = keys
      .map((tag) => ({
        tag,
        wm: entryInvalidatedWatermark(mergedEntries[tag]!),
      }))
      .sort((a, b) => a.wm - b.wm);
    const excessCount = keys.length - cap;
    const omitTags = new Set<string>();
    for (let i = 0; i < excessCount; i++) {
      const evicted = ranked[i]!;
      if (evicted.wm > prunedFloorAt) {
        prunedFloorAt = evicted.wm;
      }
      omitTags.add(evicted.tag);
    }
    const kept: Record<string, TagManifestEntry> = Object.create(null);
    for (const k of keys) {
      if (!omitTags.has(k)) {
        kept[k] = mergedEntries[k]!;
      }
    }
    finalEntries = kept;
  }

  for (const entry of Object.values(finalEntries)) {
    const wm = entryInvalidatedWatermark(entry);
    if (wm > lastInvalidatedAt) lastInvalidatedAt = wm;
  }
  if (prunedFloorAt > lastInvalidatedAt) {
    lastInvalidatedAt = prunedFloorAt;
  }

  return {
    v: 1,
    updatedAt: Math.max(now, base?.updatedAt ?? 0),
    lastInvalidatedAt,
    prunedFloorAt,
    entries: finalEntries,
  };
}

async function readTagSnapshotState(
  r2: TagManifestStore,
  tagVersion: string,
  now: number,
  ttlMs: number,
  bypassCache = false
): Promise<LoadedSnapshotState> {
  const slot = getSnapshotSlot(r2, tagVersion);
  if (
    !bypassCache &&
    slot.state !== null &&
    slot.state.kind !== "unavailable" &&
    now >= slot.checkedAt &&
    now - slot.checkedAt < ttlMs
  ) {
    return slot.state;
  }

  const ctx = getRequestCacheContext();
  const id = adapterId(r2);
  const readKey = `${id}:${tagVersion}`;
  if (!bypassCache && ctx) {
    const existing = ctx.tagSnapshotReads.get(readKey) as
      | Promise<LoadedSnapshotState>
      | undefined;
    if (existing) return await existing;
  }

  const runLoad = async (): Promise<LoadedSnapshotState> => {
    try {
      const obj = await r2.get(buildR2TagSnapshotKeyForVersion(tagVersion));
      if (!obj) {
        // The snapshot is an O(1) optimization, not the sole durable record.
        // If a bucket already contains per-tag markers (e.g. written with
        // `writeSnapshot: false` or after a failed snapshot write), fall back
        // to per-tag reads instead of treating the tag set as fresh.
        if (r2.list) {
          try {
            const listed = await r2.list({
              prefix: `tags/${tagVersion}/`,
              limit: 2,
            });
            if (
              listed.objects.some((entry) => !entry.key.includes("/_snapshot/"))
            ) {
              const perTag: LoadedSnapshotState = { kind: "per-tag" };
              slot.state = perTag;
              slot.checkedAt = now;
              return perTag;
            }
          } catch {
            const perTag: LoadedSnapshotState = { kind: "per-tag" };
            slot.state = perTag;
            slot.checkedAt = now;
            return perTag;
          }
        } else {
          // Custom stores without list() cannot prove no markers exist.
          const perTag: LoadedSnapshotState = { kind: "per-tag" };
          slot.state = perTag;
          slot.checkedAt = now;
          return perTag;
        }
        const absent: LoadedSnapshotState = { kind: "absent" };
        slot.state = absent;
        slot.checkedAt = now;
        return absent;
      }
      const rawText = await readR2ObjectText(obj);
      const parsed = rawText ? parseTagManifestSnapshot(rawText) : null;
      if (!parsed) {
        return { kind: "unavailable" };
      }
      for (const [tag, snapEntry] of Object.entries(parsed.entries)) {
        const key = slotKey(tag, tagVersion, id);
        const existing = isolateTagManifest.get(key)?.entry ?? null;
        setIsolateTagSlot(key, {
          checkedAt: now,
          entry: mergeTagEntries(existing, snapEntry),
        });
      }
      const present: LoadedSnapshotState = {
        kind: "present",
        snapshot: parsed,
      };
      slot.state = present;
      slot.checkedAt = now;
      return present;
    } catch {
      return slot.state?.kind === "present"
        ? slot.state
        : { kind: "unavailable" };
    }
  };

  if (!bypassCache && ctx) {
    const pending = runLoad();
    ctx.tagSnapshotReads.set(readKey, pending);
    try {
      return await pending;
    } finally {
      if (ctx.tagSnapshotReads.get(readKey) === pending) {
        ctx.tagSnapshotReads.delete(readKey);
      }
    }
  }
  return await runLoad();
}

/** Read the compacted O(1) R2 tag-manifest snapshot using the isolate's 15s cache (per-request dedupe only). */
export async function readTagManifestSnapshot(options?: {
  enabled?: boolean;
  r2?: TagManifestStore | false | null;
  store?: TagManifestStore | false | null;
  tagVersion?: string;
  nowMs?: number;
  bypassIsolateCache?: boolean;
}): Promise<TagManifestSnapshot | null> {
  const ctx = getRequestCacheContext();
  if (
    options?.enabled === false ||
    (options?.enabled === undefined && ctx?.tagManifestEnabled === false)
  ) {
    return null;
  }
  const rawStore = options?.store ?? options?.r2;
  const r2 = rawStore === false ? null : (rawStore ?? ctx?.r2 ?? null);
  if (!r2) return null;
  const tagVersion = resolveEffectiveTagVersion(options?.tagVersion);
  const now =
    options?.nowMs !== undefined
      ? Math.max(options.nowMs, logicalClockFloorMs)
      : currentCacheClockMs();
  const state = await readTagSnapshotState(
    r2,
    tagVersion,
    now,
    ISOLATE_TAG_CHECK_TTL_MS,
    options?.bypassIsolateCache ?? false
  );
  return state.kind === "present" ? state.snapshot : null;
}

/** Options for `evaluateTagState`. */
export type EvaluateTagStateOptions = {
  /** Set `false` to disable tag-manifest evaluation and return `"fresh"` with 0 I/O. */
  enabled?: boolean;
  /** Pluggable `TagManifestStore` (e.g. R2 bucket, custom adapter, or `false` for isolate-only checks). */
  r2?: TagManifestStore | false | null;
  /** Alias for `r2` accepting any `TagManifestStore` (`false` disables remote store reads). */
  store?: TagManifestStore | false | null;
  nowMs?: number;
  /** Read `_snapshot/manifest.json` first on cold isolates to avoid O(K) per-tag R2 reads. Defaults to `true`. */
  useSnapshot?: boolean;
  /** Isolate TTL in milliseconds for the cached R2 snapshot watermark map. Defaults to `15_000`. */
  snapshotTtlMs?: number;
  /** Optional explicit tag version override. */
  tagVersion?: string;
};

/**
 * Evaluate whether a cached entry written at `entryCreatedAtMs` is still
 * `"fresh"`, soft `"stale"` (SWR), or hard `"expired"` against all its tags.
 */
export async function evaluateTagState(
  tags: readonly string[],
  entryCreatedAtMs: number,
  options?: EvaluateTagStateOptions
): Promise<TagFreshnessState> {
  if (tags.length === 0) return "fresh";
  const ctx = getRequestCacheContext();
  if (
    options?.enabled === false ||
    (options?.enabled === undefined && ctx?.tagManifestEnabled === false)
  ) {
    return "fresh";
  }
  const rawStore = options?.store ?? options?.r2;
  const r2 = rawStore === false ? null : (rawStore ?? ctx?.r2 ?? null);
  const useSnapshot = options?.useSnapshot ?? ctx?.tagSnapshotEnabled ?? true;
  const now =
    options?.nowMs !== undefined
      ? Math.max(options.nowMs, logicalClockFloorMs)
      : currentCacheClockMs();

  const unique = [...new Set(tags.map((t) => t.trim()).filter(Boolean))];
  if (unique.length === 0) return "fresh";

  const ttlMs =
    options?.snapshotTtlMs !== undefined
      ? Math.max(0, Math.floor(options.snapshotTtlMs))
      : ISOLATE_TAG_CHECK_TTL_MS;
  const tagVersion = resolveEffectiveTagVersion(options?.tagVersion);
  const id = adapterId(r2);
  const local = (tag: string) =>
    isolateTagManifest.get(slotKey(tag, tagVersion, id));
  const remember = (tag: string, entry: TagManifestEntry | null) =>
    setIsolateTagSlot(slotKey(tag, tagVersion, id), {
      checkedAt: now,
      entry,
    });

  const allWarmInIsolate =
    ttlMs > 0 &&
    unique.every((tag) => {
      const slot = local(tag);
      return (
        slot !== undefined &&
        now >= slot.checkedAt &&
        now - slot.checkedAt < ttlMs
      );
    });

  let entries: (TagManifestEntry | null)[];
  if (allWarmInIsolate || !r2) {
    entries = unique.map((tag) => local(tag)?.entry ?? null);
  } else if (useSnapshot) {
    const snapState = await readTagSnapshotState(r2, tagVersion, now, ttlMs);
    if (snapState.kind === "absent") {
      entries = unique.map((tag) => {
        const existing = local(tag)?.entry ?? null;
        if (ttlMs > 0) {
          remember(tag, existing);
        }
        return existing;
      });
    } else if (snapState.kind === "present") {
      const snap = snapState.snapshot;
      if (entryCreatedAtMs > snap.lastInvalidatedAt) {
        entries = unique.map((tag) => local(tag)?.entry ?? null);
      } else {
        const resolved: (TagManifestEntry | null)[] = [];
        const fallbackTags: string[] = [];
        for (const tag of unique) {
          const snapVal = snap.entries[tag] ?? null;
          const localVal = local(tag)?.entry ?? null;
          if (snapVal !== null) {
            const merged = mergeTagEntries(localVal, snapVal);
            if (ttlMs > 0) {
              remember(tag, merged);
            }
            resolved.push(merged);
          } else if (
            snap.prunedFloorAt === 0 ||
            entryCreatedAtMs > snap.prunedFloorAt
          ) {
            if (snap.prunedFloorAt === 0 && ttlMs > 0) {
              remember(tag, localVal);
            }
            resolved.push(localVal);
          } else {
            fallbackTags.push(tag);
          }
        }
        if (fallbackTags.length > 0) {
          const fetched = await Promise.all(
            fallbackTags.map((tag) =>
              readTagEntry(tag, r2, now, tagVersion, ttlMs)
            )
          );
          resolved.push(...fetched);
        }
        entries = resolved;
      }
    } else {
      entries = await Promise.all(
        unique.map((tag) => readTagEntry(tag, r2, now, tagVersion, ttlMs))
      );
    }
  } else {
    entries = await Promise.all(
      unique.map((tag) => readTagEntry(tag, r2, now, tagVersion, ttlMs))
    );
  }

  for (const tag of unique) {
    const marker = isolateTagManifest.get(
      slotKey(tag, tagVersion, id ? 0 : UNBOUND_READER)
    )?.entry;
    if (marker) entries.push(marker);
  }
  // The snapshot or per-tag read may have crossed the grace deadline.
  // An explicit evaluation clock is still authoritative for callers replaying events.
  const checkedAt = options?.nowMs === undefined ? currentCacheClockMs() : now;
  let isStale = false;
  for (const entry of entries) {
    if (!entry) continue;
    // The invalidation event timestamp (`stale` when present, else `expired`)
    // determines which entries predate the invalidation. Entries generated AFTER
    // `invalidatedAt` stay fresh even once a scheduled future `expired` passes!
    // Using `>=` ensures invalidations work deterministically even when
    // Cloudflare Workers freezes `Date.now()` within the same millisecond.
    const invalidatedAt = entry.stale ?? entry.expired;
    if (
      typeof entry.expired === "number" &&
      entry.expired <= checkedAt &&
      typeof invalidatedAt === "number" &&
      invalidatedAt >= entryCreatedAtMs
    ) {
      return "expired";
    }
    if (typeof entry.stale === "number" && entry.stale >= entryCreatedAtMs) {
      isStale = true;
    }
  }
  return isStale ? "stale" : "fresh";
}

// Only an unchanged, still valid object can skip renewal. Check the markers
// before the origin starts (including on a frozen Worker clock), and keep the
// deadline rather than a boolean so body streaming counts against the TTL.
export async function refreshDeadline(
  tags: readonly string[],
  cachedAt: number,
  ttlMs: number,
  options: EvaluateTagStateOptions
): Promise<number> {
  const deadline = cachedAt + ttlMs;
  if (Date.now() >= deadline) return 0;
  if (options.enabled === false) return deadline;
  if (hasPendingRevalidatedTag(tags)) return 0;
  return (await evaluateTagState(tags, cachedAt, options)) === "fresh"
    ? deadline
    : 0;
}

export type RevalidateTagOptions = {
  /**
   * - `"invalidate"` (default): marks entries stale immediately (SWR) and
   *   optionally schedules hard expiration after `expireSec` seconds.
   * - `"purge"`: hard-expires entries immediately (`expired = now`) and calls
   *   `purge()` on Workers Cache entrypoints instead of `invalidate()`.
   */
  mode?: "invalidate" | "purge";
  /**
   * Seconds after invalidation when stale serving stops (only applies to
   * `"invalidate"` mode). Omit for pure SWR with existing entry TTLs.
   */
  expireSec?: number;
  /** Milliseconds after invalidation when stale serving stops (takes precedence over expireSec). */
  graceMs?: number;
  /**
   * Next.js 16-compatible shorthand alias for `expireSec`. Passing `{ expire: 0 }`
   * switches `mode` to `"purge"` for immediate hard expiration.
   */
  expire?: number;
  /** Limit Workers Cache edge invalidation to specific registered target names (e.g. `["html"]`, `["api"]`). */
  targets?: readonly string[];
  /** Explicit R2 / `TagManifestStore` override when calling outside `runWithCacheContext` (`false` skips durable writes). */
  r2?: TagManifestStore | false | null;
  /** Alias for `r2` accepting any `TagManifestStore` (`false` skips durable writes). */
  store?: TagManifestStore | false | null;
  /** Set `false` to skip tag-manifest updates while still dispatching any requested `edgeInvalidators`. */
  enabled?: boolean;
  /** Explicit Workers Cache entrypoint invalidators when calling outside `runWithCacheContext`. */
  edgeInvalidators?: EdgeInvalidatorMap | null;
  /**
   * If `false`, schedules edge invalidation via `waitUntil`.
   * If `true`, awaits edge invalidation immediately (bypassing Server Action batching).
   * When omitted inside `runWithActionContext` / `createServerAction`, edge
   * invalidations automatically coalesce into one batched call at action exit.
   */
  awaitEdge?: boolean;
  /**
   * Persist the compacted O(1) `_snapshot/manifest.json` alongside per-tag R2
   * markers. Defaults to `true`. When disabled (or if a snapshot write fails),
   * cold isolates detect per-tag markers via `list()` when available and fall
   * back to reading them directly.
   */
  writeSnapshot?: boolean;
  /** Maximum tag entries retained in `_snapshot/manifest.json` before advancing `prunedFloorAt`. Defaults to `2_000`. */
  maxSnapshotEntries?: number;
};

async function writeCompactedSnapshot(
  r2: TagManifestStore,
  tagVersion: string,
  changes: ReadonlyMap<string, TagManifestEntry>,
  now: number,
  maxSnapshotEntries: number
): Promise<boolean> {
  const slot = getSnapshotSlot(r2, tagVersion);
  let persistedOk = false;

  const task = slot.writeChain.then(async () => {
    let base: TagManifestSnapshot | null = null;
    try {
      const existingObj = await r2.get(
        buildR2TagSnapshotKeyForVersion(tagVersion)
      );
      if (existingObj) {
        const text = await readR2ObjectText(existingObj);
        base = text ? parseTagManifestSnapshot(text) : null;
      }
    } catch {
      // Never overwrite a possibly-newer snapshot after a failed read.
      return;
    }

    // When rebuilding after a failed or disabled compaction, older markers may
    // already exist. A bounded probe is needed only when creating a snapshot.
    // Without list(), conservatively treat earlier entries as pruned.
    if (!base) {
      let complete = false;
      if (r2.list && changes.size < 1000) {
        try {
          const keys = new Set(
            [...changes.keys()].map((tag) =>
              buildR2TagKeyForVersion(tag, tagVersion)
            )
          );
          const page = await r2.list({
            prefix: `tags/${tagVersion}/`,
            limit: changes.size + 1,
          });
          complete =
            !page.truncated && page.objects.every((obj) => keys.has(obj.key));
        } catch {
          // Per-tag fallback covers unknown markers.
        }
      }
      if (!complete) {
        base = {
          v: 1,
          updatedAt: now,
          lastInvalidatedAt: now,
          prunedFloorAt: now,
          entries: {},
        };
      }
    }
    const nextSnapshot = buildNextSnapshot(
      base,
      changes,
      now,
      maxSnapshotEntries
    );

    try {
      await r2.put(
        buildR2TagSnapshotKeyForVersion(tagVersion),
        JSON.stringify(nextSnapshot),
        {
          httpMetadata: {
            contentType: "application/json; charset=utf-8",
          },
        }
      );
      slot.state = { kind: "present", snapshot: nextSnapshot };
      slot.checkedAt = Date.now();
      persistedOk = true;
    } catch {
      slot.state = null;
      slot.checkedAt = 0;
      persistedOk = false;
    }
  });

  slot.writeChain = task.catch(() => {});
  await task;
  return persistedOk;
}

export type RevalidateTagArg = CacheLifeProfileName | RevalidateTagOptions;

export type RevalidateTagResult = {
  tags: string[];
  mode: "invalidate" | "purge";
  manifestPersisted: boolean;
  /** True when edge purge was queued for coalesced flushing at Server Action exit. */
  batched: boolean;
  edgeResults: Record<string, boolean>;
};

function normalizeRevalidateOptions(
  arg?: RevalidateTagArg
): RevalidateTagOptions {
  if (!arg) return {};
  if (typeof arg === "string") {
    const profile = CACHE_LIFE_PROFILES[arg];
    return {
      mode: "invalidate",
      expireSec: profile.expire,
    };
  }
  if (arg.mode === undefined && arg.expire !== undefined) {
    if (arg.expire <= 0) {
      return { ...arg, mode: "purge" };
    }
    return { ...arg, mode: "invalidate", expireSec: arg.expire };
  }
  return arg;
}

/**
 * Invalidate or purge one or more cache tags across:
 * 1. Per-isolate tag manifest (immediate, 0ms) + `pendingRevalidatedTags` for same-request read-your-own-writes
 * 2. Shared R2 tag manifest (`tags/v1/<tag>.json`, O(1) per tag)
 * 3. Registered Cloudflare Workers Cache entrypoints (batched into 1 call per
 *    100 tags per entrypoint — or coalesced across an entire Server Action).
 *
 * Accepts either a Next.js 16 `CacheLifeProfileName` (`"max"`, `"hours"`, etc.)
 * for soft SWR or a full `RevalidateTagOptions` object.
 */
export async function revalidateTag(
  tags: string | readonly string[],
  profileOrOptions?: RevalidateTagArg
): Promise<RevalidateTagResult> {
  const options = normalizeRevalidateOptions(profileOrOptions);
  const list = (typeof tags === "string" ? [tags] : tags)
    .map((t) => t.trim())
    .filter(Boolean);
  const unique = [...new Set(list)];
  const mode = options.mode ?? "invalidate";

  if (unique.length === 0) {
    return {
      tags: [],
      mode,
      manifestPersisted: false,
      batched: false,
      edgeResults: {},
    };
  }

  const now = currentCacheClockMs();
  const ctx = getRequestCacheContext();
  const manifestEnabled = options.enabled ?? ctx?.tagManifestEnabled ?? true;
  const rawStore = options.store ?? options.r2;
  const r2 =
    !manifestEnabled || rawStore === false
      ? null
      : (rawStore ?? ctx?.r2 ?? null);
  const snapshotEnabled =
    options.writeSnapshot ?? ctx?.tagSnapshotEnabled ?? true;
  const edgeInvalidators =
    options.edgeInvalidators ?? ctx?.edgeInvalidators ?? {};
  const effectiveExpireSec = options.expireSec ?? options.expire;
  const effectiveGraceMs =
    options.graceMs !== undefined && Number.isFinite(options.graceMs)
      ? Math.max(0, Math.floor(options.graceMs))
      : effectiveExpireSec !== undefined && Number.isFinite(effectiveExpireSec)
        ? Math.max(0, Math.floor(effectiveExpireSec)) * 1000
        : undefined;

  // Record immediate same-request read-your-own-writes on hard purge or inside actions.
  if (mode === "purge" || ctx?.phase === "action") {
    markPendingRevalidatedTags(unique);
  }
  recordActionRevalidation("static-and-dynamic");

  const updatedEntries = new Map<string, TagManifestEntry>();
  const tagVersion = resolveEffectiveTagVersion();
  const id = adapterId(r2);
  if (manifestEnabled) {
    for (const tag of unique) {
      const key = slotKey(tag, tagVersion, id);
      const existing = isolateTagManifest.get(key)?.entry ?? null;
      const next: TagManifestEntry = { ...existing };
      if (mode === "purge") {
        next.stale = Math.max(next.stale ?? 0, now);
        next.expired = now;
      } else {
        next.stale = Math.max(next.stale ?? 0, now);
        if (effectiveGraceMs !== undefined) {
          const exp = now + effectiveGraceMs;
          const prev = existing?.expired;
          const prevEvent = existing?.stale ?? prev ?? 0;
          next.expired =
            prev !== undefined &&
            !isHardPurgeEntry(existing!) &&
            prevEvent <= now
              ? Math.min(prev, exp)
              : exp;
        }
      }
      setIsolateTagSlot(key, { checkedAt: now, entry: next });
      if (id) {
        const unbound = slotKey(tag, tagVersion, UNBOUND_READER);
        setIsolateTagSlot(unbound, {
          checkedAt: now,
          entry: mergeTagEntries(
            isolateTagManifest.get(unbound)?.entry ?? null,
            next
          ),
        });
      }
      ctx?.tagReads.set(key, Promise.resolve(next));
      updatedEntries.set(tag, next);
    }
  }

  // Step 2 (Load-Bearing): persist durable R2 tag markers + rolling O(1) snapshot BEFORE edge invalidation.
  let manifestPersisted = false;
  let dataOk = true;
  if (r2 && manifestEnabled) {
    const perTagWritesPromise = Promise.allSettled(
      unique.map((tag) =>
        r2.put(
          buildR2TagKeyForVersion(tag, tagVersion),
          JSON.stringify(updatedEntries.get(tag)),
          {
            httpMetadata: {
              contentType: "application/json; charset=utf-8",
            },
          }
        )
      )
    );
    const snapshotPromise = !snapshotEnabled
      ? Promise.resolve(false)
      : writeCompactedSnapshot(
          r2,
          tagVersion,
          updatedEntries,
          now,
          options.maxSnapshotEntries ?? MAX_SNAPSHOT_TAG_ENTRIES
        );
    const [writes, compacted] = await Promise.all([
      perTagWritesPromise,
      snapshotPromise,
    ]);
    if (!compacted) {
      // An old, valid snapshot would hide the successful marker writes from
      // cold readers. Invalidate the optimization, never the markers.
      const slot = getSnapshotSlot(r2, tagVersion);
      slot.state = { kind: "per-tag" };
      slot.checkedAt = now;
      await r2
        .delete?.(buildR2TagSnapshotKeyForVersion(tagVersion))
        .catch(() => {});
    }
    // Per-tag markers are the durable source of truth. Snapshot compaction is
    // an optimization; a snapshot write failure must not discard successful
    // per-tag markers or block the corresponding edge invalidation.
    manifestPersisted = writes.every((w) => w.status === "fulfilled");
    dataOk = manifestPersisted;
  }

  const resolvedTargetNames: string[] = [];
  if (options.targets) {
    for (const reqName of options.targets) {
      if (reqName in edgeInvalidators) {
        resolvedTargetNames.push(reqName);
      } else if (
        (reqName === "html" || reqName === "api") &&
        "edge" in edgeInvalidators
      ) {
        resolvedTargetNames.push("edge");
      }
    }
  } else {
    resolvedTargetNames.push(...Object.keys(edgeInvalidators));
  }
  const targetNames = [...new Set(resolvedTargetNames)];

  // If inside a batched Server Action (and caller didn't explicitly demand immediate
  // edge flushing via `awaitEdge: true`), defer edge calls to drain at action exit.
  if (
    targetNames.length > 0 &&
    options.awaitEdge !== true &&
    queuePendingEdgeInvalidation({
      tags: unique.map(toHeaderTag),
      mode,
      targets: options.targets,
      edgeInvalidators,
      dataInvalidation: Promise.resolve(dataOk),
    })
  ) {
    return {
      tags: unique,
      mode,
      manifestPersisted,
      batched: true,
      edgeResults: {},
    };
  }

  const edgeResults: Record<string, boolean> = {};
  if (!dataOk) {
    for (const name of targetNames) {
      edgeResults[name] = false;
    }
    return {
      tags: unique,
      mode,
      manifestPersisted,
      batched: false,
      edgeResults,
    };
  }

  // Deduplicate identical invalidator handles so 2-lane aliases never double-purge.
  const uniqueTargets: {
    names: string[];
    target: NonNullable<EdgeInvalidatorMap[string]>;
  }[] = [];
  for (const name of targetNames) {
    const target = edgeInvalidators[name];
    if (!target) continue;
    const existing = uniqueTargets.find((entry) => entry.target === target);
    if (existing) {
      existing.names.push(name);
    } else {
      uniqueTargets.push({ names: [name], target });
    }
  }

  const edgeWork = Promise.all(
    uniqueTargets.map(async ({ names, target }) => {
      let ok = true;
      try {
        // One batched call per entrypoint (up to 100 tags per Cloudflare request).
        for (let i = 0; i < unique.length; i += 100) {
          const chunk = unique.slice(i, i + 100).map(toHeaderTag);
          let res: unknown;
          if (mode === "purge" && typeof target.purge === "function") {
            res = await target.purge({ tags: chunk });
          } else if (typeof target.invalidate === "function") {
            res = await target.invalidate({ tags: chunk });
          } else if (typeof target.purge === "function") {
            res = await target.purge({ tags: chunk });
          }
          // Cloudflare Workers Caching throttles purges to Free-tier limits and
          // resolves silently with `{ success: false }` rather than throwing.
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
        // Rate-limited or transient edge purge failures must never abort a
        // mutation: R2 tag markers and data loaders are already invalidated.
        ok = false;
      }
      for (const name of names) {
        edgeResults[name] = ok;
      }
    })
  );

  if (options.awaitEdge === false) {
    scheduleBackground(edgeWork);
  } else {
    await edgeWork;
  }

  return {
    tags: unique,
    mode,
    manifestPersisted,
    batched: false,
    edgeResults,
  };
}

/** Return the earliest future scheduled hard-expiration timestamp (ms) among `tags` affecting `entryCreatedAtMs`, or `null`. */
export function getTagInvalidationDeadlineMs(
  tags: readonly string[],
  entryCreatedAtMs: number,
  nowMs?: number,
  store: TagManifestStore | null = getRequestCacheContext()?.r2 ?? null
): number | null {
  if (tags.length === 0 || isolateTagManifest.size === 0) return null;
  const now =
    nowMs !== undefined
      ? Math.max(nowMs, logicalClockFloorMs)
      : currentCacheClockMs();
  let earliest: number | null = null;
  for (const raw of tags) {
    const tag = raw.trim();
    if (!tag) continue;
    const entry = localWatermark(tag, store);
    if (!entry || typeof entry.expired !== "number") continue;
    const invalidatedAt = entry.stale ?? entry.expired;
    if (invalidatedAt < entryCreatedAtMs) continue;
    if (entry.expired <= now) return now;
    if (earliest === null || entry.expired < earliest) {
      earliest = entry.expired;
    }
  }
  return earliest;
}
