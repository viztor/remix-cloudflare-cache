/**
 * Value cache for data loaders and finished component HTML.
 *
 * Caches typed, structured JS values (Maps, Sets, Dates, objects, arrays)
 * shared across BOTH HTML pages and API endpoints with:
 * - Three-window `cacheLife` profiles (`stale`, `revalidate`, `expire`)
 * - Three storage tiers for `scope: "public"`:
 *   L1 isolate `Map` → L2 `caches.default` → L3 R2 `data/<version>/<key>.json`
 * - `scope: "private"` strictly scoped to the current HTTP request (zero cross-request sharing)
 * - Automatic tag propagation (`cacheTag(...)`) up to the enclosing HTML / API response
 * - Verified user/tenant entries default to L1 and never persist their payload in R2.
 * - Components and verified loaders disable the ordinary 24h stale-if-error fallback.
 * - Request-token-scoped in-flight coalescing (respecting Cloudflare Workers IoContext isolation)
 */

import {
  adapterId,
  localCacheKey,
  resolveConfiguredVersion,
  reusablePartition,
} from "./cache-version.ts";
import {
  type ActiveRequestCacheContext,
  cacheLife,
  cacheTag,
  getDefaultCacheConfig,
  getRequestCacheContext,
  getVerifiedScope,
  hasPendingRevalidatedTag,
  markPrivateScope,
  noStore,
  resolveSharedCache,
  runWithCacheContext,
  runWithDetachedCacheObservations,
  runWithExistingCacheContext,
  scheduleBackground,
} from "./context.ts";
import { sha256HexSync } from "./crypto.ts";
import { requestCache } from "./request-cache.ts";
import { RequestFlights } from "./request-flights.ts";
import { deserializeDataEnvelope, encodeDataEnvelope } from "./serialize.ts";
import {
  evaluateIsolateTagStateSync,
  evaluateTagState,
  getFreshCacheTimestamp,
  refreshDeadline,
} from "./tag-manifest.ts";
import { estimateValueHeapBytes, resolveCacheLife } from "./types.ts";
import type {
  CacheLife,
  CacheLifeProfileName,
  CacheScope,
  R2BucketLike,
  R2RevalidationEvent,
  ResolvedCacheLife,
  SharedCacheLike,
} from "./types.ts";
import {
  bindValueFill,
  buildCachedArgsKey,
  compileValuePolicy,
  type ValueBoundary,
  type ValuePlan,
} from "./value-policy.ts";

const DEFAULT_STALE_IF_ERROR_MS = 24 * 60 * 60 * 1000;

type L1Entry = {
  at: number;
  tags: string[];
  value: unknown;
};

type StoredL1Entry = L1Entry & {
  bytes: number;
};

/** Runtime inspection snapshot for the per-isolate Layer 2 data cache L1 pool. */
export type DataCacheL1Stats = {
  entries: number;
  usedBytes: number;
  maxEntries: number;
  maxBytes: number;
  maxItemBytes: number;
};

class ByteBoundedL1Map extends Map<string, StoredL1Entry> {
  usedBytes = 0;

  override delete(key: string): boolean {
    const existing = super.get(key);
    if (!existing) return false;
    this.usedBytes = Math.max(0, this.usedBytes - existing.bytes);
    return super.delete(key);
  }

  override clear(): void {
    this.usedBytes = 0;
    super.clear();
  }

  touch(key: string, entry: StoredL1Entry): void {
    super.delete(key);
    super.set(key, entry);
  }

  putBounded(key: string, entry: StoredL1Entry): void {
    this.delete(key);
    super.set(key, entry);
    this.usedBytes += entry.bytes;
  }
}

const l1Entries = new ByteBoundedL1Map();
type DataRead<T> = {
  value: T;
  at: number;
  tags: string[];
  generated?: boolean;
  skip?: boolean;
  nestedLife?: CacheLife;
};
const inFlightLoads = new RequestFlights<DataRead<unknown>>();
const pendingPolicies = new RequestFlights<CachedOutcome<unknown>>();
const backgroundRefreshes = new Set<string>();
const privateDataCacheRootKey = {};

// Only observations made by the loader constrain its result. A private sibling
// may already have marked the page dynamic; that must not disable public data.
async function runLoader<T>(
  load: () => Promise<T>,
  boundary?: ValueBoundary
): Promise<Omit<DataRead<T>, "at">> {
  const parent = getRequestCacheContext();
  if (!parent) return runWithCacheContext({}, () => runLoader(load, boundary));
  const observations: ActiveRequestCacheContext = {
    ...parent,
    collectedTags: new Set<string>(),
    cacheLifeBounds: null,
    dynamicBailout: false,
    narrowestScope: "public",
  };
  const child = boundary ? bindValueFill(observations, boundary) : observations;
  const value = await runWithExistingCacheContext(child, load);
  const { cacheLifeBounds: bounds, narrowestScope } = child;
  return {
    value,
    tags: [...child.collectedTags],
    skip: child.dynamicBailout || narrowestScope === "private",
    nestedLife:
      bounds?.revalidate !== undefined
        ? { ...bounds, revalidate: bounds.revalidate }
        : undefined,
  };
}

// Bypassing storage must not change which principal a fixed public callback sees.
async function runLive<T>(
  load: () => Promise<T>,
  boundary?: ValueBoundary
): Promise<T> {
  noStore();
  return boundary === "anonymous"
    ? (await runLoader(load, boundary)).value
    : load();
}

// A data entry has one configured lifetime, not a second independently
// expiring child. Reuse the child cache directly when its deadline is shorter.
function tighterLife(
  child: CacheLife | undefined,
  fresh: number,
  expire: number
): boolean {
  return (
    !!child && (child.revalidate < fresh || (child.expire ?? Infinity) < expire)
  );
}

// A newly generated result pays whole seconds of origin time (HTTP Age).
// A hit can pass on only whole seconds remaining before its existing deadline.
function propagatedAgeSec(ageMs: number, generated = false): number {
  const seconds = Math.max(0, ageMs / 1000);
  return generated ? Math.floor(seconds) : Math.ceil(seconds);
}

// Only retain generations for active reads. A delete invalidates the old
// generation even if a second fill for the same key has already started.
const activeFills = new Map<string, { count: number }>();
async function withDataFill<T>(
  key: string,
  fill: (current: () => boolean) => Promise<T>
): Promise<T> {
  const generation = activeFills.get(key) ?? { count: 0 };
  activeFills.set(key, generation);
  generation.count++;
  const current = () => activeFills.get(key) === generation;
  try {
    return await fill(current);
  } finally {
    if (--generation.count === 0 && current()) activeFills.delete(key);
  }
}

function readPrivateDataCache<T>(
  key: string,
  load: () => Promise<T>
): Promise<T> {
  const ctx = getRequestCacheContext();
  if (!ctx) return load();
  let entries = ctx.requestCacheRoot.get(privateDataCacheRootKey) as
    | Map<string, Promise<unknown>>
    | undefined;
  if (!entries) {
    entries = new Map<string, Promise<unknown>>();
    ctx.requestCacheRoot.set(privateDataCacheRootKey, entries);
  }
  const existing = entries.get(key);
  if (existing) return existing as Promise<T>;
  const promise = Promise.resolve().then(load);
  entries.set(key, promise);
  void promise.catch(() => {
    if (entries!.get(key) === promise) entries!.delete(key);
  });
  return promise;
}

function setL1Entry(
  key: string,
  entry: L1Entry,
  enabled = true,
  maxItemBytesOverride?: number
): void {
  if (!enabled) return;
  const cfg = getRequestCacheContext()?.config ?? getDefaultCacheConfig();
  const maxEntries = cfg.maxIsolateEntries;
  const maxBytes = cfg.maxIsolateBytes;
  const maxItemBytes = Math.min(
    maxBytes,
    Math.max(
      256,
      Math.floor(
        maxItemBytesOverride !== undefined
          ? maxItemBytesOverride
          : cfg.maxIsolateItemBytes
      )
    )
  );

  let estimated = 64 + key.length * 2;
  for (const tag of entry.tags) {
    estimated += 16 + tag.length * 2;
  }
  if (estimated <= maxItemBytes) {
    estimated += estimateValueHeapBytes(entry.value, maxItemBytes - estimated);
  }
  if (estimated > maxItemBytes) {
    // Oversized object graph: skip isolate L1 RAM so L2 `caches.default` and L3 R2 handle it without 128 MB pressure.
    l1Entries.delete(key);
    return;
  }

  l1Entries.delete(key);
  while (
    l1Entries.size > 0 &&
    (l1Entries.size >= maxEntries || l1Entries.usedBytes + estimated > maxBytes)
  ) {
    const oldest = l1Entries.keys().next().value;
    if (oldest === undefined) break;
    l1Entries.delete(oldest);
  }
  l1Entries.putBounded(key, { ...entry, bytes: estimated });
}

function getL1Entry(key: string, enabled = true): L1Entry | undefined {
  if (!enabled) return undefined;
  const hit = l1Entries.get(key);
  if (hit !== undefined) {
    l1Entries.touch(key, hit);
  }
  return hit;
}

/** Inspect live entry count, estimated V8 heap bytes, and active caps for the isolate Layer 2 data L1 pool. */
export function getDataCacheL1Stats(): DataCacheL1Stats {
  const cfg = getRequestCacheContext()?.config ?? getDefaultCacheConfig();
  return {
    entries: l1Entries.size,
    usedBytes: l1Entries.usedBytes,
    maxEntries: cfg.maxIsolateEntries,
    maxBytes: cfg.maxIsolateBytes,
    maxItemBytes: cfg.maxIsolateItemBytes,
  };
}

/** Test seam: clears isolate L1 data cache, byte counter, in-flight loads, and SWR locks. */
export function resetDataCache(): void {
  l1Entries.clear();
  inFlightLoads.clear();
  pendingPolicies.clear();
  backgroundRefreshes.clear();
  activeFills.clear();
}

function l2CacheRequest(key: string): Request {
  const cfg = getRequestCacheContext()?.config ?? getDefaultCacheConfig();
  const version = resolveConfiguredVersion("dataVersion", undefined, {
    cacheEnv: cfg.cacheEnv,
  });
  return new Request(
    `${cfg.cacheOrigin}/data/${version}/${encodeURIComponent(key)}`
  );
}

export function buildR2DataKey(key: string, dataVersion?: string): string {
  const cfg = getRequestCacheContext()?.config ?? getDefaultCacheConfig();
  const version = resolveConfiguredVersion("dataVersion", dataVersion, {
    cacheEnv: cfg.cacheEnv,
  });
  return `data/${version}/${encodeURIComponent(key)}.json`;
}

async function readL2<T>(
  key: string,
  l2Override?: SharedCacheLike | boolean | null
): Promise<{ at: number; tags: string[]; value: T } | null> {
  const cache = resolveSharedCache(l2Override);
  if (!cache) return null;
  try {
    const res = await cache.match(l2CacheRequest(key));
    if (!res) return null;
    return deserializeDataEnvelope<T>(await res.text());
  } catch {
    return null;
  }
}

async function writeL2(
  key: string,
  body: string,
  expireSec: number,
  cache: SharedCacheLike
): Promise<void> {
  try {
    const ttlSec = Math.max(1, Math.ceil(expireSec));
    const response = new Response(body, {
      headers: {
        "content-type": "application/json; charset=utf-8",
        "cache-control": `public, max-age=${ttlSec}`,
      },
    });
    await cache.put(l2CacheRequest(key), response);
  } catch {
    // Non-serializable values or Cache API limits stay in L1 only.
  }
}

async function readL3<T>(
  r2: R2BucketLike,
  key: string
): Promise<{
  at: number;
  tags: string[];
  value: T;
  contentHash: string | null;
} | null> {
  try {
    const obj = await r2.get(buildR2DataKey(key));
    if (!obj) return null;
    const raw =
      typeof obj.text === "function"
        ? await obj.text()
        : obj.body
          ? await new Response(obj.body).text()
          : "";
    if (!raw) return null;
    const parsed = deserializeDataEnvelope<T>(raw);
    if (!parsed) return null;
    return {
      ...parsed,
      contentHash: obj.customMetadata?.contentHash ?? null,
    };
  } catch {
    return null;
  }
}

async function writeTiers(
  key: string,
  at: number,
  tags: string[],
  value: unknown,
  expireSec: number,
  l2Override: SharedCacheLike | boolean | null | undefined,
  r2: R2BucketLike | null,
  metaOpts?: {
    previousHash?: string | null;
    reason?: "miss" | "ttl-swr" | "pre-expiry";
    freshUntil?: number;
    skipWriteIfUnchangedWhenFresh?: boolean;
    onRevalidated?: (event: R2RevalidationEvent) => void | Promise<void>;
  }
): Promise<void> {
  const cache = resolveSharedCache(l2Override);
  if (!cache && !r2) return;
  let encoded;
  try {
    encoded = encodeDataEnvelope({ at, tags, value });
  } catch {
    // Non-serializable values stay in L1 only.
    return;
  }
  const popWrite = cache
    ? writeL2(key, encoded.body, expireSec, cache)
    : undefined;
  try {
    if (!r2) return;
    const r2Key = buildR2DataKey(key);
    const payloadHash = sha256HexSync(encoded.stable);
    const changed =
      metaOpts?.previousHash === undefined ||
      metaOpts.previousHash === null ||
      metaOpts.previousHash !== payloadHash;
    const reason = metaOpts?.reason ?? "miss";

    if (
      !changed &&
      metaOpts?.skipWriteIfUnchangedWhenFresh &&
      Date.now() < (metaOpts.freshUntil ?? 0)
    ) {
      const event: R2RevalidationEvent = {
        key: r2Key,
        changed: false,
        skippedWrite: true,
        reason,
        contentHash: payloadHash,
      };
      await metaOpts.onRevalidated?.(event);
      return;
    }

    await r2.put(r2Key, encoded.body, {
      httpMetadata: { contentType: "application/json; charset=utf-8" },
      customMetadata: {
        cachedAt: String(at),
        contentHash: payloadHash,
        ...(tags.length > 0 ? { tags: tags.join(",") } : {}),
      },
    });
    const event: R2RevalidationEvent = {
      key: r2Key,
      changed,
      skippedWrite: false,
      reason,
      contentHash: payloadHash,
    };
    await metaOpts?.onRevalidated?.(event);
  } catch {
    // Best-effort durable backup.
  } finally {
    await popWrite;
  }
}

export type ReadDataCacheOptions = {
  /** Master toggle (`false` bypasses L1/L2/L3 and calls `load()` directly). Defaults to `true`. */
  enabled?: boolean;
  /** Enable/disable isolate L1 memory tier (`false` skips L1). Defaults to `true`. */
  l1?: boolean;
  /** Optional per-call cap (bytes) on estimated V8 heap size eligible for L1 RAM storage (defaults to `config.maxIsolateItemBytes`). */
  maxL1ItemBytes?: number;
  /** Enable/disable PoP L2 Cache API tier, or provide a custom `SharedCacheLike` adapter (`false` disables L2). Defaults to `true`. */
  l2?: boolean | SharedCacheLike | null;
  /** Optional pluggable L3 durable store override (`R2BucketLike` / `CacheStorageAdapter`, or `false` to disable L3). */
  storage?: R2BucketLike | false | null;
  /** Enable/disable in-flight promise coalescing within the same request IoContext (`false` disables coalescing). Defaults to `true`. */
  coalesce?: boolean;
  /** Enable/disable tag-manifest freshness checks (`false` skips tag-manifest checks). Defaults to `true`. */
  tagManifest?: boolean;
  /** Cache lifetime profile (`"seconds" | "minutes" | "hours" | "days" | "max"`) or explicit `{ stale, revalidate, expire }` seconds. */
  life?: CacheLifeProfileName | CacheLife;
  /** Optional explicit TTL override in milliseconds (shorthand for `{ revalidate: ttlMs / 1000 }`). */
  ttlMs?: number;
  /** Cache tags attached to this entry and propagated to the enclosing HTTP response. */
  tags?: readonly string[];
  /** `"public"` (default: L1+L2+L3) or `"private"` (strictly per-request). */
  scope?: CacheScope;
  /** Enable/disable durable L3 R2 persistence for this key. Defaults to `true` when R2 is bound. */
  r2?: boolean;
  /** Maximum stale-if-error window in ms when `load()` throws. Defaults to 24 hours. */
  staleIfErrorMs?: number;
  /** Optional caller-supplied token identifying the active request IoContext when called outside `runWithCacheContext`. */
  requestToken?: object | null;
  /**
   * Propagate this loader's `life` upward to the enclosing HTML / API response
   * via Next.js 16 minimum-wins `cacheLife` rules. Defaults to `true` whenever
   * `life` is specified, and `false` for legacy raw `ttlMs` calls.
   */
  propagateLife?: boolean;
  /**
   * On a forced load, compare with R2 and skip an identical write only
   * if the previous entry's tags and TTL are still fresh at write time.
   */
  skipWriteIfUnchangedWhenFresh?: boolean;
  /** Optional hook notified on every L3 R2 write or content-hash revalidation outcome. */
  onRevalidated?: (event: R2RevalidationEvent) => void | Promise<void>;
};

function resolveEffectiveLife(options?: ReadDataCacheOptions): {
  life: ResolvedCacheLife;
  revalidateMs: number;
  expireMs: number;
} {
  if (options?.life) {
    const life = resolveCacheLife(options.life);
    return {
      life,
      revalidateMs: life.revalidate * 1000,
      expireMs: life.expire * 1000,
    };
  }
  const ttlMs = Math.max(1, options?.ttlMs ?? 60_000);
  const ttlSec = Math.max(1, Math.ceil(ttlMs / 1000));
  // Explicit `ttlMs` (without a `life` profile) hard-expires at `ttlMs` while
  // keeping `staleIfErrorMs` fallback on origin failures.
  return {
    life: { stale: 300, revalidate: ttlSec, expire: ttlSec },
    revalidateMs: ttlMs,
    expireMs: ttlMs,
  };
}

/**
 * Low-level 3-tier data cache read-through primitive with SWR, tag invalidation,
 * and stale-if-error fallback.
 */
export function readDataCache<T>(
  key: string,
  load: () => Promise<T>,
  options?: ReadDataCacheOptions
): Promise<T> {
  return readThrough(key, load, options);
}

async function readThrough<T>(
  key: string,
  load: () => Promise<T>,
  options?: ReadDataCacheOptions,
  plan?: ValuePlan
): Promise<T> {
  const ctx = getRequestCacheContext();
  const boundary =
    plan?.boundary ??
    (options?.scope !== "private" && ctx?.verifiedScope
      ? "anonymous"
      : undefined);
  const accepts = (value: unknown) =>
    plan?.kind !== "component" || typeof value === "string";
  const tags = normalizeTags(options?.tags);
  if (tags.length > 0) {
    cacheTag(...tags);
  }

  const { life, revalidateMs, expireMs } = resolveEffectiveLife(options);
  const shouldPropagateLife =
    options?.propagateLife ?? options?.life !== undefined;
  const propagateRemainingLife = (read: DataRead<T>): void => {
    if (!shouldPropagateLife) return;
    const ageMs = Math.max(0, Date.now() - read.at);
    const ageSec =
      read.generated && options?.life
        ? propagatedAgeSec(ageMs, true)
        : ageMs / 1000;
    cacheLife({
      stale: Math.max(0, life.stale - ageSec),
      revalidate: Math.max(0, revalidateMs / 1000 - ageSec),
      expire: Math.max(0, expireMs / 1000 - ageSec),
    });
  };

  if (options?.scope === "private") noStore();
  if (
    ctx?.valueCacheDisabled ||
    options?.enabled === false ||
    life.revalidate <= 0 ||
    (options?.ttlMs !== undefined &&
      options.life === undefined &&
      options.ttlMs <= 0)
  ) {
    return runLive(load, boundary);
  }

  // Private scope stays strictly within the active request; never touches L1/L2/L3.
  if (options?.scope === "private") {
    if (shouldPropagateLife) cacheLife(life);
    return readPrivateDataCache(localCacheKey("dataVersion", key), load);
  }

  const useL1 = options?.l1 !== false;
  const l2Override = resolveSharedCache(options?.l2);
  const tagManifestEnabled =
    options?.tagManifest ??
    getRequestCacheContext()?.tagManifestEnabled ??
    true;
  const staleIfErrorMs = options?.staleIfErrorMs ?? DEFAULT_STALE_IF_ERROR_MS;
  const r2 =
    options?.r2 === false || options?.storage === false
      ? null
      : (options?.storage ?? ctx?.r2 ?? null);
  // Explicitly checking a durable manifest is separate from persisting a
  // component or a scoped value. The default L1-only path does no remote I/O.
  const tagStore =
    r2 ??
    (plan && options?.tagManifest === true && ctx?.tagManifestEnabled
      ? ctx.r2
      : null);
  const requestToken = options?.requestToken ?? ctx?.requestToken ?? null;
  const localKey = localCacheKey("dataVersion", key, l2Override, tagStore);
  if (ctx?.isOnDemandRevalidate) {
    activeFills.delete(localKey);
    inFlightLoads.delete(localKey);
  }
  const bypassReads =
    Boolean(ctx?.isOnDemandRevalidate) ||
    (tags.length > 0 && hasPendingRevalidatedTag(tags));

  let staleErrorBackup: DataRead<T> | null = null;
  // Sibling render scopes can share a request token but have separate lifetime
  // and privacy bounds. Apply the outcome in each caller's own context.
  const observe = (read: DataRead<T>): T => {
    if (read.tags !== tags && read.tags.length) cacheTag(...read.tags);
    propagateRemainingLife(read);
    if (read.nestedLife) cacheLife(read.nestedLife);
    if (read.skip) noStore();
    return read.value;
  };

  const scheduleSwrRefresh = (
    entryTags: string[],
    previousHash?: string | null
  ) => {
    if (backgroundRefreshes.has(localKey)) return;
    backgroundRefreshes.add(localKey);
    const work = runWithDetachedCacheObservations(() =>
      withDataFill(localKey, async (current) => {
        try {
          const storedAt = getFreshCacheTimestamp(entryTags, tagStore);
          const fresh = await runLoader(load, boundary);
          const allTags = mergeEntryTags(entryTags, fresh.tags);
          const ageMs = Math.max(0, Date.now() - storedAt);
          if (
            !current() ||
            fresh.skip ||
            ageMs >= expireMs ||
            tighterLife(fresh.nestedLife, life.revalidate, life.expire) ||
            (tagManifestEnabled !== false &&
              evaluateIsolateTagStateSync(
                allTags,
                storedAt,
                undefined,
                tagStore
              ) !== "fresh")
          )
            return;
          setL1Entry(
            localKey,
            { at: storedAt, tags: allTags, value: fresh.value },
            useL1,
            options?.maxL1ItemBytes
          );
          await writeTiers(
            key,
            storedAt,
            allTags,
            fresh.value,
            (expireMs - ageMs) / 1000,
            l2Override ?? false,
            r2,
            {
              previousHash,
              reason: "ttl-swr",
              onRevalidated: options?.onRevalidated,
            }
          );
        } finally {
          backgroundRefreshes.delete(localKey);
        }
      })
    );
    scheduleBackground(work);
  };

  // 1. L1 isolate memory (bounded LRU)
  const hitL1 = bypassReads ? undefined : getL1Entry(localKey, useL1);
  if (hitL1 && accepts(hitL1.value)) {
    const allTags = mergeEntryTags(tags, hitL1.tags);
    // A manifest read can yield to a forced fill even on an L1 hit. Only
    // register a generation when validation can actually perform I/O.
    const tagState =
      tagManifestEnabled && allTags.length
        ? await withDataFill(localKey, async (current) => {
            const state = await evaluateTagState(allTags, hitL1.at, {
              enabled: true,
              r2: tagStore ?? false,
            });
            return current() ? state : null;
          })
        : "fresh";
    if (!tagState) {
      return observe({
        ...hitL1,
        tags: allTags,
        value: hitL1.value as T,
        skip: true,
      });
    }
    const ageMs = Date.now() - hitL1.at;
    if (tagState === "fresh" && ageMs < revalidateMs) {
      return observe({ at: hitL1.at, tags: allTags, value: hitL1.value as T });
    }
    if (tagState !== "expired" && ageMs < expireMs) {
      scheduleSwrRefresh(allTags);
      return observe({
        at: hitL1.at,
        tags: allTags,
        value: hitL1.value as T,
        skip: true,
      });
    }
    if (tagState !== "expired" && ageMs < staleIfErrorMs) {
      staleErrorBackup = {
        at: hitL1.at,
        value: hitL1.value as T,
        tags: allTags,
      };
    }
  }

  // Only compatible reads can share a decision about freshness or fallback.
  // Keep localKey intact so invalidateDataKeys can detach every variant.
  const flightToken =
    requestToken && options?.coalesce !== false && !bypassReads
      ? JSON.stringify([
          adapterId(requestToken),
          tags,
          revalidateMs,
          expireMs,
          staleIfErrorMs,
          tagManifestEnabled,
          ctx?.tagSnapshotEnabled,
          useL1,
          options?.maxL1ItemBytes,
          adapterId(options?.onRevalidated),
        ])
      : null;
  const pending = flightToken
    ? inFlightLoads.get(localKey, flightToken)
    : undefined;
  if (pending) return observe((await pending) as DataRead<T>);

  const run = withDataFill(localKey, async (current): Promise<DataRead<T>> => {
    // 2. L2 caches.default (local POP shared across isolates)
    const hitL2 =
      bypassReads || !l2Override ? null : await readL2<T>(key, l2Override);
    if (hitL2 && accepts(hitL2.value)) {
      const allTags = mergeEntryTags(tags, hitL2.tags);
      const tagState = await evaluateTagState(allTags, hitL2.at, {
        enabled: tagManifestEnabled,
        r2: tagStore ?? false,
      });
      const ageMs = Date.now() - hitL2.at;
      if (!current()) return { ...hitL2, skip: true };
      if (tagState !== "expired" && ageMs < expireMs) {
        setL1Entry(
          localKey,
          { at: hitL2.at, tags: allTags, value: hitL2.value },
          useL1,
          options?.maxL1ItemBytes
        );
        const stale = tagState === "stale" || ageMs >= revalidateMs;
        if (stale) scheduleSwrRefresh(allTags);
        return { ...hitL2, tags: allTags, skip: stale };
      }
      if (
        tagState !== "expired" &&
        ageMs < staleIfErrorMs &&
        !staleErrorBackup
      ) {
        staleErrorBackup = {
          at: hitL2.at,
          value: hitL2.value,
          tags: allTags,
        };
      }
    }

    // 3. L3 R2 durable cross-POP JSON store
    let existingL3ForRevalidate: {
      contentHash: string | null;
      freshUntil: number;
    } | null = null;

    if (
      r2 &&
      (!bypassReads ||
        options?.skipWriteIfUnchangedWhenFresh ||
        options?.onRevalidated)
    ) {
      const hitL3 = await readL3<T>(r2, key);
      if (hitL3 && accepts(hitL3.value)) {
        const allTags = mergeEntryTags(tags, hitL3.tags);
        if (bypassReads) {
          existingL3ForRevalidate = {
            contentHash: hitL3.contentHash,
            freshUntil:
              options?.skipWriteIfUnchangedWhenFresh && hitL3.contentHash
                ? await refreshDeadline(allTags, hitL3.at, revalidateMs, {
                    enabled: tagManifestEnabled,
                    r2,
                  })
                : 0,
          };
        } else {
          const tagState = await evaluateTagState(allTags, hitL3.at, {
            enabled: tagManifestEnabled,
            r2,
          });
          const ageMs = Date.now() - hitL3.at;
          if (!current()) return { ...hitL3, skip: true };
          if (tagState === "fresh" && ageMs < revalidateMs) {
            setL1Entry(
              localKey,
              {
                at: hitL3.at,
                tags: allTags,
                value: hitL3.value,
              },
              useL1,
              options?.maxL1ItemBytes
            );
            const remainingSec = Math.max(
              1,
              Math.ceil((expireMs - ageMs) / 1000)
            );
            if (l2Override)
              scheduleBackground(
                writeTiers(
                  key,
                  hitL3.at,
                  allTags,
                  hitL3.value,
                  remainingSec,
                  l2Override,
                  null
                )
              );
            return { ...hitL3, tags: allTags };
          }
          if (tagState !== "expired" && ageMs < expireMs) {
            setL1Entry(
              localKey,
              {
                at: hitL3.at,
                tags: allTags,
                value: hitL3.value,
              },
              useL1,
              options?.maxL1ItemBytes
            );
            scheduleSwrRefresh(allTags, hitL3.contentHash);
            return { ...hitL3, tags: allTags, skip: true };
          }
          if (tagState !== "expired" && ageMs < staleIfErrorMs) {
            staleErrorBackup = {
              at: hitL3.at,
              value: hitL3.value,
              tags: allTags,
            };
          }
        }
      }
    }

    // 4. Blocking origin load with stale-if-error resilience
    try {
      const storedAt = getFreshCacheTimestamp(tags, tagStore);
      const loaded = await runLoader(load, boundary);
      const { value, nestedLife } = loaded;
      const allTags = mergeEntryTags(tags, loaded.tags);
      const result = {
        value,
        at: storedAt,
        tags: allTags,
        nestedLife,
        generated: true,
      };
      const ageMs = Math.max(0, Date.now() - storedAt);
      if (
        !current() ||
        loaded.skip ||
        ageMs >= expireMs ||
        (tagManifestEnabled !== false &&
          evaluateIsolateTagStateSync(
            allTags,
            storedAt,
            undefined,
            tagStore
          ) !== "fresh")
      ) {
        return { ...result, skip: true };
      }
      if (tighterLife(nestedLife, life.revalidate, life.expire)) return result;
      setL1Entry(
        localKey,
        { at: storedAt, tags: allTags, value },
        useL1,
        options?.maxL1ItemBytes
      );
      if (r2 || l2Override) {
        scheduleBackground(
          writeTiers(
            key,
            storedAt,
            allTags,
            value,
            (expireMs - ageMs) / 1000,
            l2Override ?? false,
            r2,
            {
              previousHash: existingL3ForRevalidate?.contentHash ?? null,
              reason: existingL3ForRevalidate ? "pre-expiry" : "miss",
              freshUntil: existingL3ForRevalidate?.freshUntil,
              skipWriteIfUnchangedWhenFresh:
                options?.skipWriteIfUnchangedWhenFresh,
              onRevalidated: options?.onRevalidated,
            }
          )
        );
      }
      return result;
    } catch (error) {
      if (
        current() &&
        staleErrorBackup &&
        Date.now() - staleErrorBackup.at < staleIfErrorMs &&
        (tagManifestEnabled === false ||
          evaluateIsolateTagStateSync(
            staleErrorBackup.tags,
            staleErrorBackup.at,
            undefined,
            tagStore
          ) !== "expired")
      ) {
        return { ...staleErrorBackup, skip: true };
      }
      throw error;
    }
  });

  if (flightToken) void inFlightLoads.track(localKey, flightToken, run);
  return observe(await run);
}

export type CachedLoaderOptions<TArgs extends unknown[]> = {
  /** Master toggle (`false` bypasses all cache tiers and executes `fn` directly). Defaults to `true`. */
  enabled?: boolean;
  /** Enable/disable isolate L1 memory tier (`false` skips L1). Defaults to `true`. */
  l1?: boolean;
  /** Optional per-loader cap (bytes) on estimated V8 heap size eligible for L1 RAM storage (defaults to `config.maxIsolateItemBytes`). */
  maxL1ItemBytes?: number;
  /** Enable PoP L2 or supply a custom adapter. On by default for public values only. */
  l2?: boolean | SharedCacheLike | null;
  /** Optional pluggable L3 durable store override (`false` disables L3). */
  storage?: R2BucketLike | false | null;
  /** Enable/disable in-flight promise coalescing (`false` disables coalescing). Defaults to `true`. */
  coalesce?: boolean;
  /** Set false to skip tag checks. For user/tenant values, true opts into durable marker reads when bound; otherwise checks are local. */
  tagManifest?: boolean;
  /** Logical loader name (prefixed onto the key). */
  name: string;
  /** Override the default structured argument key, e.g. to omit a database handle. */
  key?: (...args: TArgs) => string;
  /** Next.js-style `cacheLife` profile or explicit `{ stale, revalidate, expire }` seconds. */
  life?: CacheLifeProfileName | CacheLife;
  /** Static or argument-derived cache tags (automatically propagated to outer HTML / API responses). */
  tags?: readonly string[] | ((...args: TArgs) => readonly string[]);
  /** Public by default. Private means request-only. User/tenant require a matching verified scope, default to L1 only and never persist to R2. */
  scope?: CacheScope | "user" | "tenant";
  /** Public loaders persist by default when bound. Ignored for all other scopes. */
  r2?: boolean;
  /** Propagate `life` upward via minimum-wins `cacheLife` rules. Defaults to `true` when `life` is set. */
  propagateLife?: boolean;
};

/**
 * Fluent Next.js `"use cache"`-style loader factory with zero compiler magic.
 *
 * @example
 * ```ts
 * const loadPlaceIndex = cachedLoader(
 *   { name: "place-index", key: () => "all", life: "minutes", tags: ["places"] },
 *   async (db: Db) => db.select().from(places)
 * );
 * ```
 */
export function cachedLoader<TArgs extends unknown[], TResult>(
  options: CachedLoaderOptions<TArgs>,
  fn: (...args: TArgs) => Promise<TResult>
): (...args: TArgs) => Promise<TResult> {
  if (options.scope === "user" || options.scope === "tenant") {
    return createPartitionedReader("scoped-loader", options, fn);
  }
  if (options.scope === "private") {
    const perRequest = requestCache(fn);
    return async (...args: TArgs): Promise<TResult> => {
      noStore();
      const tags =
        typeof options.tags === "function"
          ? options.tags(...args)
          : (options.tags ?? []);
      if (tags.length > 0) cacheTag(...tags);
      if (options.life !== undefined && options.propagateLife !== false) {
        cacheLife(options.life);
      }
      return options.enabled === false ||
        getRequestCacheContext()?.valueCacheDisabled
        ? fn(...args)
        : perRequest(...args);
    };
  }

  return async (...args: TArgs): Promise<TResult> => {
    const suffix = options.key?.(...args);
    const fullKey =
      suffix !== undefined
        ? suffix
          ? `${options.name}:${suffix}`
          : options.name
        : args.length
          ? buildCachedArgsKey([options.name], args, "loader")
          : options.name;
    if (fullKey === null) {
      return runLive(
        () => fn(...args),
        getVerifiedScope() ? "anonymous" : undefined
      );
    }
    const tags =
      typeof options.tags === "function"
        ? options.tags(...args)
        : (options.tags ?? []);
    return readDataCache(fullKey, () => fn(...args), {
      enabled: options.enabled,
      l1: options.l1,
      maxL1ItemBytes: options.maxL1ItemBytes,
      l2: options.l2,
      storage: options.storage,
      coalesce: options.coalesce,
      tagManifest: options.tagManifest,
      life: options.life,
      tags,
      scope: "public",
      r2: options.r2,
      propagateLife: options.propagateLife,
    });
  };
}

/** Cache a finished HTML fragment, not a live JSX tree, stream or Response. */
export type CachedComponentOptions<TArgs extends unknown[]> = Pick<
  CachedLoaderOptions<TArgs>,
  | "name"
  | "key"
  | "tags"
  | "life"
  | "enabled"
  | "l1"
  | "maxL1ItemBytes"
  | "coalesce"
  | "tagManifest"
> &
  (
    | { scope: "public"; l2?: boolean | SharedCacheLike; r2?: boolean }
    | { scope: "user" | "tenant"; l2?: boolean | SharedCacheLike }
    | { scope: "private" }
  );

/**
 * Memoize server-rendered HTML by name, build and props. The scope is explicit:
 * public (anonymous), private (one request), or a verified user/tenant. Only
 * public fragments can opt into R2. Pass every public variant as an argument.
 */
export function cachedComponent<TArgs extends unknown[]>(
  options: CachedComponentOptions<TArgs>,
  render: (...args: TArgs) => string | Promise<string>
): (...args: TArgs) => Promise<string> {
  return createPartitionedReader("component", options, async (...args) => {
    const html = await render(...args);
    if (typeof html !== "string") {
      throw new TypeError("cachedComponent requires rendered HTML as a string");
    }
    return html;
  });
}

function createPartitionedReader<TArgs extends unknown[], TResult>(
  kind: "component" | "scoped-loader",
  options: CachedLoaderOptions<TArgs>,
  load: (...args: TArgs) => Promise<TResult>
): (...args: TArgs) => Promise<TResult> {
  const plan = compileValuePolicy(kind, options);
  return async (...args) => {
    const entry = plan(...args);
    if (!entry) {
      return runLive(
        () => load(...args),
        options.scope === "public" ? "anonymous" : undefined
      );
    }
    return readThrough(entry.key, () => load(...args), entry.options, entry);
  };
}

/** Surgically delete specific data keys across L1 Map, L2 caches.default, and L3 R2. */
export async function invalidateDataKeys(
  keys: readonly string[],
  r2Override?: R2BucketLike | null
): Promise<void> {
  if (keys.length === 0) return;
  const cache = resolveSharedCache();
  const r2 = r2Override ?? getRequestCacheContext()?.r2 ?? null;
  for (const key of keys) {
    // Include the L1-only and single-tier variants of the same key.
    for (const shared of cache ? [cache, null] : [null]) {
      for (const durable of r2 ? [r2, null] : [null]) {
        const localKey = localCacheKey("dataVersion", key, shared, durable);
        activeFills.delete(localKey);
        l1Entries.delete(localKey);
        inFlightLoads.delete(localKey);
        pendingPolicies.delete(localKey);
      }
    }
  }
  if (cache && typeof cache.delete === "function") {
    await Promise.all(
      keys.map(async (key) => {
        try {
          await cache.delete?.(l2CacheRequest(key));
        } catch {
          // Best-effort L2 delete.
        }
      })
    );
  }
  if (r2) {
    try {
      await r2.delete(keys.map((k) => buildR2DataKey(k)));
    } catch {
      // Best-effort L3 R2 delete.
    }
  }
}

// ── Payload-Aware Conditional Data Cache (`cached()`) ───────────────────────

/**
 * Policy returned by a static or dynamic `cached()` policy resolver.
 *
 * - `revalidate <= 0` forces a dynamic bailout (`noStore()`) on the enclosing
 *   HTML / `<Frame>` / API render and skips storing this result.
 * - `scope: "private"` upgrades the enclosing render to `"private"` and isolates
 *   cached data strictly to a gateway-verified caller scope (or per-request memo
 *   when unverified — never sharing anonymous users).
 */
export type DataCachePolicy = {
  /** Master toggle (`false` skips reading/writing all cache tiers while still bubbling tags/life). Defaults to `true`. */
  enabled?: boolean;
  /** Enable/disable isolate L1 memory tier (`false` skips L1). Defaults to `true`. */
  l1?: boolean;
  /** Optional cap (bytes) on estimated V8 heap size eligible for L1 RAM storage (defaults to `config.maxIsolateItemBytes`). */
  maxL1ItemBytes?: number;
  /** Enable/disable PoP L2 Cache API tier or supply a custom `SharedCacheLike` (`false` skips L2). Defaults to `true`. */
  l2?: boolean | SharedCacheLike | null;
  /** Optional pluggable L3 durable store override (`false` disables L3). */
  storage?: R2BucketLike | false | null;
  /** Enable/disable request-token singleflight coalescing (`false` disables coalescing). Defaults to `true`. */
  coalesce?: boolean;
  /** Enable/disable tag-manifest checks (`false` skips tag-manifest checks). Defaults to `true`. */
  tagManifest?: boolean;
  /** Freshness window in seconds (`0` opts out and calls `noStore()`). */
  revalidate: number;
  /** Optional stale-while-revalidate window in seconds after `revalidate`. */
  swr?: number;
  /** Optional downstream freshness hint in seconds. */
  stale?: number;
  /** Invalidation tags bubbled upward to the enclosing response and indexed for O(1) `revalidateTag()`. */
  tags?: readonly string[];
  /** `"public"` (default: shared L1/L2/L3) or `"private"` (verified-scope isolated + private outer response). */
  scope?: CacheScope;
  /** Enable/disable durable L3 R2 persistence for public entries. Defaults to `true` when R2 is bound. */
  r2?: boolean;
};

/**
 * Static `DataCachePolicy` or payload-aware callback evaluated against
 * `(result, ...args)`. Returning `"skip"` skips caching this call AND calls
 * `noStore()` so the enclosing HTML / `<Frame>` never freezes degraded output.
 */
export type PolicyResolver<TArgs extends unknown[], TResult> =
  | DataCachePolicy
  | ((result: TResult, ...args: TArgs) => DataCachePolicy | "skip");

type CachedEnvelope<T> = {
  __remixCachedEnvelope: true;
  value: T;
  policy: DataCachePolicy;
};

type CachedOutcome<T> = {
  value: T;
  policy: DataCachePolicy | "skip";
  ageSec?: number;
  nestedLife?: CacheLife;
  tags?: string[];
};

function observeCached<T>(outcome: CachedOutcome<T>): T {
  if (outcome.tags?.length) cacheTag(...outcome.tags);
  if (outcome.nestedLife) cacheLife(outcome.nestedLife);
  bubbleDataCachePolicy(outcome.policy, outcome.ageSec);
  return outcome.value;
}

function isCachedEnvelope<T>(value: unknown): value is CachedEnvelope<T> {
  return (
    value !== null &&
    typeof value === "object" &&
    (value as { __remixCachedEnvelope?: unknown }).__remixCachedEnvelope ===
      true
  );
}

function normalizeTags(tags?: readonly string[]): string[] {
  if (!tags || tags.length === 0) return [];
  return [...new Set(tags.map((t) => t.trim()).filter(Boolean))];
}

function mergeEntryTags(tags: string[], stored: string[]): string[] {
  if (!stored.length || stored === tags) return tags;
  return tags.length ? [...new Set([...tags, ...stored])] : stored;
}

function bubbleDataCachePolicy(
  policy: DataCachePolicy | "skip",
  age = 0
): void {
  if (policy === "skip" || policy.revalidate <= 0 || policy.enabled === false) {
    noStore();
    return;
  }
  const cleanTags = normalizeTags(policy.tags);
  if (cleanTags.length > 0) {
    cacheTag(...cleanTags);
  }
  if (policy.scope === "private") {
    markPrivateScope();
  }
  const revalidate = Math.max(1, Math.floor(policy.revalidate));
  const swr = Math.max(0, Math.floor(policy.swr ?? 0));
  cacheLife({
    revalidate: Math.max(0, revalidate - age),
    expire: Math.max(0, revalidate + swr - age),
    stale: Math.max(0, (policy.stale ?? 300) - age),
  });
}

// Persist policy data, never live bindings. Copying a cache adapter into an
// envelope can retain an entire request or silently prevent serialization.
function storedPolicy(
  policy: DataCachePolicy,
  tags: string[]
): DataCachePolicy {
  const { l2, storage, ...rest } = policy;
  return {
    ...rest,
    tags,
    ...(l2 === false ? { l2: false } : {}),
    ...(storage === false ? { storage: false } : {}),
  };
}

/**
 * Wrap any async API client, ERP fetch, or database query with L1/L2/L3 caching,
 * request-scoped singleflight deduplication, and **payload-aware dynamic policy
 * evaluation + bottom-up render bubbling**.
 *
 * Works inside both cached public routes AND `noStore()` personalized routes:
 * calling `noStore()` in a sibling auth helper marks the outer HTML dynamic
 * without preventing `cached()` calls from serving warm L1/L2/L3 data in <1ms.
 */
export function cached<TArgs extends unknown[], TResult>(
  keyPrefix: readonly (string | number)[],
  fn: (...args: TArgs) => Promise<TResult>,
  policyOrResolver: PolicyResolver<TArgs, TResult>
): (...args: TArgs) => Promise<TResult> {
  const staticPolicy =
    typeof policyOrResolver === "object" ? policyOrResolver : null;
  const perRequestFallback = requestCache(fn);

  return async (...args: TArgs): Promise<TResult> => {
    const ctx = getRequestCacheContext();
    const verified = getVerifiedScope();
    const boundary =
      verified && staticPolicy && staticPolicy.scope !== "private"
        ? "anonymous"
        : undefined;
    const baseKey = buildCachedArgsKey(keyPrefix, args);

    if (
      ctx?.valueCacheDisabled ||
      baseKey === null ||
      staticPolicy?.enabled === false ||
      (staticPolicy && staticPolicy.revalidate <= 0)
    ) {
      return runLive(() => fn(...args), boundary);
    }

    // If statically marked private and no gateway-verified scope exists, stay strictly per-request.
    if (staticPolicy?.scope === "private" && !verified) {
      const value = await perRequestFallback(...args);
      bubbleDataCachePolicy(staticPolicy);
      return value;
    }

    let privateScopeKey: string | null = null;
    if (verified && (!staticPolicy || staticPolicy.scope === "private")) {
      const partition = reusablePartition(verified);
      if (!partition) return runLive(() => fn(...args));
      privateScopeKey = `priv:${partition}:${baseKey}`;
    }
    const storageKey =
      staticPolicy?.scope === "private" && privateScopeKey
        ? privateScopeKey
        : baseKey;
    // A dynamic policy resolver can choose `scope: "private"` per response.
    // A verified caller never reads the public variant before the resolver runs:
    // that variant may belong to an anonymous visitor and shadow a personalized
    // policy decision. Authenticated dynamic entries therefore live only under
    // their verified private partition.
    const candidateKeys =
      staticPolicy === null && privateScopeKey
        ? [privateScopeKey]
        : [storageKey];
    const useL1 = staticPolicy?.l1 !== false;
    const l2Override = staticPolicy?.l2;
    const tagManifestOpt = staticPolicy?.tagManifest;
    const r2 =
      staticPolicy?.scope === "private" ||
      staticPolicy?.r2 === false ||
      staticPolicy?.storage === false
        ? null
        : (staticPolicy?.storage ?? ctx?.r2 ?? null);
    const shared = resolveSharedCache(l2Override);
    const memoryKey = (key: string) =>
      localCacheKey("dataVersion", key, shared, r2);
    const flightKey = memoryKey(candidateKeys[0]!);
    if (ctx?.isOnDemandRevalidate) {
      for (const candidate of candidateKeys) {
        const key = memoryKey(candidate);
        activeFills.delete(key);
        pendingPolicies.delete(key);
      }
    }
    const staticTags = normalizeTags(staticPolicy?.tags);
    const bypassReads =
      Boolean(ctx?.isOnDemandRevalidate) ||
      (staticTags.length > 0 && hasPendingRevalidatedTag(staticTags));

    const staleErrorRef: {
      current: {
        at: number;
        envelope: CachedEnvelope<TResult>;
        tags: string[];
      } | null;
    } = { current: null };

    const scheduleSwrRefresh = (
      entryKey: string,
      entryTags: string[],
      previousHash?: string | null
    ) => {
      const refreshKey = memoryKey(entryKey);
      if (backgroundRefreshes.has(refreshKey)) return;
      backgroundRefreshes.add(refreshKey);
      const work = runWithDetachedCacheObservations(() =>
        withDataFill(refreshKey, async (current) => {
          try {
            const storedAt = getFreshCacheTimestamp(entryTags, r2);
            const loaded = await runLoader(() => fn(...args), boundary);
            const fresh = loaded.value;
            const resolved =
              typeof policyOrResolver === "function"
                ? policyOrResolver(fresh, ...args)
                : policyOrResolver;
            if (
              !current() ||
              loaded.skip ||
              resolved === "skip" ||
              resolved.enabled === false ||
              resolved.revalidate <= 0
            ) {
              return;
            }
            if (resolved.scope === "private" && !verified) {
              return;
            }
            if (
              typeof policyOrResolver === "function" &&
              verified &&
              resolved.scope !== "private"
            ) {
              return;
            }
            const writeKey =
              resolved.scope === "private" && privateScopeKey
                ? privateScopeKey
                : baseKey;
            const cleanTags = mergeEntryTags(
              normalizeTags(resolved.tags),
              loaded.tags
            );
            if (
              resolved.tagManifest !== false &&
              evaluateIsolateTagStateSync(
                cleanTags,
                storedAt,
                undefined,
                r2
              ) !== "fresh"
            )
              return;
            const expireSec =
              Math.max(1, Math.floor(resolved.revalidate)) +
              Math.max(0, Math.floor(resolved.swr ?? 0));
            const ageSec = propagatedAgeSec(Date.now() - storedAt, true);
            if (
              ageSec >= expireSec ||
              tighterLife(loaded.nestedLife, resolved.revalidate, expireSec)
            )
              return;
            const envelope: CachedEnvelope<TResult> = {
              __remixCachedEnvelope: true,
              value: fresh,
              policy: storedPolicy(resolved, cleanTags),
            };
            setL1Entry(
              memoryKey(writeKey),
              {
                at: storedAt,
                tags: cleanTags,
                value: envelope,
              },
              useL1 && resolved.l1 !== false,
              resolved.maxL1ItemBytes ?? staticPolicy?.maxL1ItemBytes
            );
            const useR2 =
              resolved.scope !== "private" &&
              resolved.r2 !== false &&
              resolved.storage !== false
                ? (resolved.storage ?? r2)
                : null;
            await writeTiers(
              writeKey,
              storedAt,
              cleanTags,
              envelope,
              expireSec - ageSec,
              resolved.l2 ?? l2Override,
              useR2,
              {
                previousHash,
                reason: "ttl-swr",
              }
            );
          } finally {
            backgroundRefreshes.delete(refreshKey);
          }
        })
      );
      scheduleBackground(work);
    };

    const evaluateCandidate = async (
      at: number,
      entryTags: string[],
      rawVal: unknown,
      tier: "L1" | "L2" | "L3",
      contentHash?: string | null,
      entryKey: string = storageKey,
      current?: () => boolean
    ): Promise<CachedOutcome<TResult> | null> => {
      if (!isCachedEnvelope<TResult>(rawVal)) return null;
      const policy = staticPolicy ?? rawVal.policy;
      const allTags = mergeEntryTags(normalizeTags(policy.tags), entryTags);
      if (allTags.length > 0 && hasPendingRevalidatedTag(allTags)) {
        return null;
      }
      const tagState = await evaluateTagState(allTags, at, {
        enabled: policy.tagManifest ?? tagManifestOpt,
        r2: r2 ?? false,
      });
      if (current && !current()) return { value: rawVal.value, policy: "skip" };
      const ageMs = Math.max(0, Date.now() - at);
      const revalidateMs = Math.max(1, Math.floor(policy.revalidate)) * 1000;
      const expireMs =
        (Math.max(1, Math.floor(policy.revalidate)) +
          Math.max(0, Math.floor(policy.swr ?? 0))) *
        1000;

      if (tagState !== "expired" && ageMs < expireMs) {
        if (tier !== "L1") {
          setL1Entry(
            memoryKey(entryKey),
            { at, tags: allTags, value: rawVal },
            useL1 && policy.l1 !== false,
            policy.maxL1ItemBytes ?? staticPolicy?.maxL1ItemBytes
          );
        }
        if (tagState === "stale" || ageMs >= revalidateMs) {
          scheduleSwrRefresh(entryKey, allTags, contentHash);
          return { value: rawVal.value, policy: "skip", tags: allTags };
        }
        if (tier === "L3" && shared && policy.l2 !== false) {
          const remainingSec = Math.max(
            1,
            Math.ceil((expireMs - ageMs) / 1000)
          );
          scheduleBackground(
            writeTiers(
              entryKey,
              at,
              allTags,
              rawVal,
              remainingSec,
              policy.l2 ?? l2Override,
              null
            )
          );
        }
        return {
          value: rawVal.value,
          policy: { ...policy, tags: allTags },
          ageSec: propagatedAgeSec(ageMs),
        };
      }

      if (
        tagState !== "expired" &&
        ageMs < DEFAULT_STALE_IF_ERROR_MS &&
        !staleErrorRef.current
      ) {
        staleErrorRef.current = {
          at,
          envelope: rawVal,
          tags: allTags,
        };
      }
      return null;
    };

    // 1. L1 isolate memory (works even if outer route already called noStore())
    if (!bypassReads && useL1) {
      for (const entryKey of candidateKeys) {
        const key = memoryKey(entryKey);
        const hitL1 = getL1Entry(key, useL1);
        if (!hitL1) continue;
        const res = await withDataFill(key, (current) =>
          evaluateCandidate(
            hitL1.at,
            hitL1.tags,
            hitL1.value,
            "L1",
            undefined,
            entryKey,
            current
          )
        );
        if (res) return observeCached(res);
      }
    }

    // Request-token-scoped singleflight coalescing (IoContext-safe in workerd)
    const flightToken =
      ctx && staticPolicy?.coalesce !== false && !bypassReads
        ? `${adapterId(ctx.requestToken)}:${adapterId(policyOrResolver)}:${ctx.tagManifestEnabled}:${ctx.tagSnapshotEnabled}`
        : null;
    const pending = flightToken
      ? pendingPolicies.get(flightKey, flightToken)
      : undefined;
    if (pending) {
      return observeCached((await pending) as CachedOutcome<TResult>);
    }

    const run = withDataFill(
      flightKey,
      async (current): Promise<CachedOutcome<TResult>> => {
        // 2. L2 caches.default
        if (!bypassReads && shared) {
          for (const entryKey of candidateKeys) {
            const hitL2 = await readL2<unknown>(entryKey, shared);
            if (!hitL2) continue;
            const res = await evaluateCandidate(
              hitL2.at,
              hitL2.tags,
              hitL2.value,
              "L2",
              undefined,
              entryKey,
              current
            );
            if (res) return res;
          }
        }

        // 3. L3 R2 durable store
        if (!bypassReads && r2) {
          for (const entryKey of candidateKeys) {
            if (entryKey === privateScopeKey) continue;
            const hitL3 = await readL3<unknown>(r2, entryKey);
            if (!hitL3) continue;
            const res = await evaluateCandidate(
              hitL3.at,
              hitL3.tags,
              hitL3.value,
              "L3",
              hitL3.contentHash,
              entryKey,
              current
            );
            if (res) return res;
          }
        }

        // 4. Origin load + payload-aware dynamic policy decision
        try {
          const storedAt = getFreshCacheTimestamp(staticTags, r2);
          const loaded = await runLoader(() => fn(...args), boundary);
          const { value, nestedLife } = loaded;
          const resolved =
            typeof policyOrResolver === "function"
              ? policyOrResolver(value, ...args)
              : policyOrResolver;

          if (
            !current() ||
            loaded.skip ||
            resolved === "skip" ||
            resolved.enabled === false ||
            resolved.revalidate <= 0
          ) {
            return {
              value,
              policy: "skip",
              tags: mergeEntryTags(staticTags, loaded.tags),
              nestedLife,
            };
          }
          if (
            typeof policyOrResolver === "function" &&
            verified &&
            resolved.scope !== "private"
          ) {
            return {
              value,
              policy: "skip",
              tags: mergeEntryTags(staticTags, loaded.tags),
              nestedLife,
            };
          }

          const cleanTags = mergeEntryTags(
            normalizeTags(resolved.tags),
            loaded.tags
          );
          if (
            resolved.tagManifest !== false &&
            evaluateIsolateTagStateSync(cleanTags, storedAt, undefined, r2) !==
              "fresh"
          ) {
            return { value, policy: "skip", tags: cleanTags, nestedLife };
          }
          const normalizedPolicy = storedPolicy(resolved, cleanTags);

          const writeKey =
            normalizedPolicy.scope === "private" && privateScopeKey
              ? privateScopeKey
              : baseKey;
          const expireSec =
            Math.max(1, Math.floor(normalizedPolicy.revalidate)) +
            Math.max(0, Math.floor(normalizedPolicy.swr ?? 0));
          const ageSec = propagatedAgeSec(Date.now() - storedAt, true);
          if (ageSec >= expireSec) {
            return { value, policy: "skip", tags: cleanTags, nestedLife };
          }
          const outcome = {
            value,
            policy: normalizedPolicy,
            nestedLife,
            ageSec,
          };
          if (
            (normalizedPolicy.scope === "private" && !verified) ||
            tighterLife(nestedLife, normalizedPolicy.revalidate, expireSec)
          ) {
            return outcome;
          }
          const envelope: CachedEnvelope<TResult> = {
            __remixCachedEnvelope: true,
            value,
            policy: normalizedPolicy,
          };

          setL1Entry(
            memoryKey(writeKey),
            {
              at: storedAt,
              tags: cleanTags,
              value: envelope,
            },
            useL1 && normalizedPolicy.l1 !== false,
            normalizedPolicy.maxL1ItemBytes ?? staticPolicy?.maxL1ItemBytes
          );
          const useR2 =
            normalizedPolicy.scope !== "private" &&
            normalizedPolicy.r2 !== false &&
            normalizedPolicy.storage !== false
              ? resolved.storage || r2
              : null;
          if (useR2 || resolveSharedCache(resolved.l2 ?? l2Override)) {
            scheduleBackground(
              writeTiers(
                writeKey,
                storedAt,
                cleanTags,
                envelope,
                expireSec - ageSec,
                resolved.l2 ?? l2Override,
                useR2
              )
            );
          }

          return outcome;
        } catch (error) {
          const backup = staleErrorRef.current;
          if (
            current() &&
            backup &&
            Date.now() - backup.at < DEFAULT_STALE_IF_ERROR_MS &&
            (tagManifestOpt === false ||
              evaluateIsolateTagStateSync(
                backup.tags,
                backup.at,
                undefined,
                r2
              ) !== "expired")
          ) {
            return {
              value: backup.envelope.value,
              policy: "skip",
              tags: backup.tags,
            };
          }
          throw error;
        }
      }
    );

    if (flightToken) void pendingPolicies.track(flightKey, flightToken, run);
    return observeCached(await run);
  };
}
