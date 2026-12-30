/**
 * Per-User, Per-Tenant, and Per-Segment Scoped API Response Store
 * (`scoped-store.ts`).
 *
 * Extracted from `rules.ts` onto `remix-cloudflare-cache/cloudflare` so the runtime-agnostic
 * rule engine stays zero-R2 and zero-Cache-API, while every scoped storage
 * sub-module (`enabled`, `l2`, `storage`, `coalesce`, `tagManifest`) is
 * independently pluggable and `false`-disable-able.
 */

import { adapterId, resolveConfiguredVersion } from "./cache-version.ts";
import {
  clampEdgePolicyByCacheLife,
  getCollectedTags,
  getDefaultCacheConfig,
  getRequestCacheContext,
  hasPendingRevalidatedTag,
  isNoStore,
  resolveSharedCache,
  runWithDetachedCacheObservations,
  scheduleBackground,
} from "./context.ts";
import { captureRefresh } from "./fence.ts";
import {
  appendVaryHeader,
  forbidsStorage,
  parseCsvTokens,
  stripCdnCacheHeaders,
  toHeaderTag,
  upstreamAge,
} from "./http-utils.ts";
import { boundCacheKeyLength } from "./keying.ts";
import {
  canServeFallback,
  computeResponseContentHash,
  corsMetadata,
  parseCsvTags,
  parseR2MetaNumber,
  type R2Fallback,
  readR2Variant,
  readResponseBytesBounded,
  resolveStoreR2Bucket,
  resolveStoreTagManifest,
  responsePolicy,
  restoreCorsHeaders,
  stampBypassNoStoreResponse,
  type StoreTagManifestInput,
  varyFingerprint,
} from "./r2-store-utils.ts";
import { RequestFlights } from "./request-flights.ts";
import type { EvaluatedCacheRule } from "./rules.ts";
import {
  evaluateIsolateTagStateSync,
  evaluateTagState,
  getFreshCacheTimestamp,
  refreshDeadline,
  type TagManifestStore,
} from "./tag-manifest.ts";
import { DEFAULT_MAX_R2_BODY_BYTES } from "./types.ts";
import type {
  EdgePolicy,
  ExecutionContextLike,
  R2BucketLike,
  R2ObjectLike,
  R2RevalidationEvent,
  ResponseStoreStatus,
  SharedCacheLike,
  SwrRevalidateDispatch,
} from "./types.ts";
import { createGuardedCacheApiStore } from "./workers-cache-api.ts";

const scopedRevalidatingKeys = new Set<string>();
const scopedInFlight = new RequestFlights<Response>();

/** Test seam: clears in-flight SWR locks and singleflight slots for scoped caches. */
export function resetScopedStoreState(): void {
  scopedRevalidatingKeys.clear();
  scopedInFlight.clear();
}

export type ScopedApiStoreOptions = {
  /** Master toggle (`false` bypasses L2 Cache API, singleflight, and R2, stamping `private, no-store` + `BYPASS`). Defaults to `true`. */
  enabled?: boolean;
  /**
   * Enable/disable PoP-local Cache API (`false` disables `caches.open` / `caches.default`),
   * or inject a custom `SharedCacheLike` adapter for `scoped-cache-api` rules.
   */
  l2?: boolean | SharedCacheLike | null;
  /** Durable R2 bucket for `scoped-r2` rules (`false` disables R2 reads & writes). */
  bucket?: R2BucketLike | false | null;
  /** Alias for `bucket`: pluggable durable `R2BucketLike` override, or `false` to disable R2. */
  storage?: R2BucketLike | false | null;
  /** Enable/disable request-token-scoped in-flight coalescing (`false` disables coalescing). Defaults to `true`. */
  coalesce?: boolean;
  /**
   * Enable/disable tag-manifest evaluation (`false` or `{ enabled: false }` skips tag checks),
   * or inject a custom `TagManifestStore` (`Pick<R2BucketLike, "get" | "put">`).
   */
  tagManifest?: StoreTagManifestInput;
  execCtx?: ExecutionContextLike | null;
  /** Optional named Cache API bucket (defaults to `"remix-cache-scoped"`). */
  cacheName?: string;
  /** Schema version prefix under R2 `scoped/<apiVersion>/`. Defaults to `config.apiVersion`. */
  apiVersion?: string;
  storeHeaderName?: string;
  /**
   * Optional explicit epoch override (e.g. a 1–2ms tenant epoch integer read
   * from a lightweight SQLite Durable Object). Combined with `evaluated.scopeEpoch`.
   */
  epoch?: string;
  /**
   * Skip R2 tag-manifest checks on `scoped-cache-api` hits when using Cookie-Epoch
   * (`__u_ep`) or Durable Object epoch invalidation so reads stay strictly PoP-local.
   */
  skipR2TagCheck?: boolean;
  /**
   * On a forced render, compare with R2 and skip an identical write only
   * if the previous entry's tags and TTL are still fresh after buffering.
   */
  skipWriteIfUnchangedWhenFresh?: boolean;
  /** Optional hook notified on every R2 write or content-hash revalidation outcome. */
  onRevalidated?: (event: R2RevalidationEvent) => void | Promise<void>;
  /** Maximum response body size (bytes) buffered into R2 (defaults to 10 MiB). */
  maxBodyBytes?: number;
  /** Optional Queue-offload hook invoked on TTL-expired `scoped-r2` SWR refreshes. */
  enqueueRevalidate?: (info: SwrRevalidateDispatch) => Promise<void> | void;
};

/** Deterministic, secret-free R2 key for a per-user/per-tenant/per-segment response. */
export function buildR2ScopedKey(
  scopeKey: string,
  cacheKey: string,
  apiVersion?: string | null
): string {
  const cfg = getRequestCacheContext()?.config ?? getDefaultCacheConfig();
  const version = resolveConfiguredVersion("apiVersion", apiVersion, {
    cacheEnv: cfg.cacheEnv,
    fallback: "v1",
  });
  const prefix = `scoped/${version}/${scopeKey}/`;
  const encoded = encodeURIComponent(cacheKey);
  return boundCacheKeyLength(`${prefix}${encoded}`, 240);
}

function buildPrivateBrowserCc(maxAgeSec: number): string {
  return maxAgeSec > 0
    ? `private, max-age=${maxAgeSec}`
    : "private, max-age=0, must-revalidate";
}

function stampPrivateScopedResponse(
  response: Response,
  method: string,
  storeHeader: string,
  status: ResponseStoreStatus,
  privateBrowserMaxAgeSec: number,
  ageSec = 0
): Response {
  const headers = new Headers(response.headers);
  // SECURITY INVARIANT: Scoped user/tenant responses NEVER emit `public` or
  // `CDN-Cache-Control` / `Cloudflare-CDN-Cache-Control` to browsers/proxies.
  headers.set(
    "cache-control",
    isNoStore() || forbidsStorage(headers, true) || response.status >= 500
      ? "private, no-store"
      : buildPrivateBrowserCc(privateBrowserMaxAgeSec)
  );
  stripCdnCacheHeaders(headers);
  // Browser-cacheable private responses must be partitioned by Cookie so a
  // shared browser cannot reuse user A's response after a logout/login switch.
  appendVaryHeader(headers, "Cookie", "Authorization");
  headers.set(storeHeader, status);
  if (ageSec > 0) {
    headers.set("age", String(Math.floor(ageSec)));
  }
  if (method === "HEAD") {
    void response.body?.cancel();
  }
  return new Response(method === "HEAD" ? null : response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function isStorableScopedResponse(response: Response): boolean {
  return (
    !isNoStore() &&
    response.status === 200 &&
    !forbidsStorage(response.headers, true)
  );
}

// The Cache API cannot retain arbitrary Vary fields. Keep the original names
// and a digest (never the credential values) on the internal copy only.
function matchesScopedVariant(headers: Headers, request: Request): boolean {
  const vary = headers.get("x-cf-scoped-vary");
  if (!vary) return !headers.has("x-cf-scoped-variant");
  try {
    return (
      headers.get("x-cf-scoped-variant") === varyFingerprint(vary, request)
    );
  } catch {
    return false;
  }
}

function removeScopedMetadata(headers: Headers): void {
  headers.delete("x-cf-scoped-at");
  headers.delete("x-cf-scoped-ttl");
  headers.delete("x-remix-scoped-tags");
  headers.delete("x-cf-scoped-vary");
  headers.delete("x-cf-scoped-variant");
}

async function writeR2ScopedObject(
  bucket: R2BucketLike,
  r2Key: string,
  response: Response,
  policy: EdgePolicy,
  tags: readonly string[],
  metaOpts: {
    request: Request;
    cachedAtMs: number;
    tagStore: TagManifestStore | false | null;
    previousHash?: string | null;
    reason?: "miss" | "ttl-swr" | "pre-expiry";
    freshUntil?: number;
    current: () => boolean;
    skipWriteIfUnchangedWhenFresh?: boolean;
    maxBodyBytes?: number;
    onRevalidated?: (event: R2RevalidationEvent) => void | Promise<void>;
  }
): Promise<R2RevalidationEvent | null> {
  try {
    const maxBytes = metaOpts?.maxBodyBytes ?? DEFAULT_MAX_R2_BODY_BYTES;
    const bodyBytes = await readResponseBytesBounded(response, maxBytes);
    if (!bodyBytes || !metaOpts.current()) return null;
    if (
      metaOpts.tagStore &&
      evaluateIsolateTagStateSync(
        tags,
        metaOpts.cachedAtMs,
        undefined,
        metaOpts.tagStore
      ) !== "fresh"
    )
      return null;
    const contentType =
      response.headers.get("content-type") ?? "application/json; charset=utf-8";
    const cacheTagStr = tags.map(toHeaderTag).join(",");
    const vary = response.headers.get("vary");
    const variant = vary ? varyFingerprint(vary, metaOpts.request) : null;
    const etag = response.headers.get("etag");
    const nosniff = response.headers.get("x-content-type-options");
    const cors = corsMetadata(response.headers);
    const contentHash = computeResponseContentHash(
      response.status,
      contentType,
      JSON.stringify([
        cacheTagStr,
        variant,
        etag,
        nosniff,
        policy.freshSec,
        policy.staleSec,
        policy.staleIfErrorSec,
        ...Object.entries(cors),
      ]),
      bodyBytes
    );
    const changed =
      metaOpts?.previousHash === undefined ||
      metaOpts.previousHash === null ||
      metaOpts.previousHash !== contentHash;
    const reason = metaOpts?.reason ?? "miss";

    if (
      !changed &&
      Date.now() < (metaOpts.freshUntil ?? 0) &&
      metaOpts.skipWriteIfUnchangedWhenFresh
    ) {
      const event: R2RevalidationEvent = {
        key: r2Key,
        changed: false,
        skippedWrite: true,
        reason,
        contentHash,
      };
      await metaOpts.onRevalidated?.(event);
      return event;
    }

    const customMetadata: Record<string, string> = {
      cachedAt: String(metaOpts.cachedAtMs),
      freshSec: String(policy.freshSec),
      staleSec: String(policy.staleSec),
      staleIfErrorSec: String(policy.staleIfErrorSec),
      status: String(response.status),
      contentType,
      contentHash,
      ...cors,
      ...(tags.length > 0 ? { cacheTag: cacheTagStr } : {}),
    };
    if (etag) customMetadata.etag = etag;
    if (vary && variant) {
      customMetadata.vary = vary;
      customMetadata.variant = variant;
    }
    if (nosniff) customMetadata.nosniff = nosniff;

    await bucket.put(r2Key, bodyBytes.buffer, {
      httpMetadata: { contentType },
      customMetadata,
    });
    const event: R2RevalidationEvent = {
      key: r2Key,
      changed,
      skippedWrite: false,
      reason,
      contentHash,
    };
    await metaOpts?.onRevalidated?.(event);
    return event;
  } catch {
    return null;
  }
}

function presentR2ScopedObject(
  object: R2ObjectLike,
  method: string,
  storeHeader: string,
  storeStatus: "R2-HIT" | "R2-STALE" | "R2-STALE-ERROR",
  privateBrowserMaxAgeSec: number,
  ageSec: number
): Response {
  const meta = object.customMetadata ?? {};
  const headers = new Headers();
  headers.set(
    "content-type",
    object.httpMetadata?.contentType ??
      meta.contentType ??
      "application/json; charset=utf-8"
  );
  if (meta.etag) headers.set("etag", meta.etag);
  if (meta.vary) headers.set("vary", meta.vary);
  appendVaryHeader(headers, "Cookie", "Authorization");
  if (meta.nosniff) headers.set("x-content-type-options", meta.nosniff);
  restoreCorsHeaders(headers, meta);
  const freshSec = parseR2MetaNumber(meta, "freshSec") ?? 0;
  headers.set(
    "cache-control",
    buildPrivateBrowserCc(
      storeStatus === "R2-HIT" ? Math.min(freshSec, privateBrowserMaxAgeSec) : 0
    )
  );
  headers.set("age", String(Math.max(0, Math.floor(ageSec))));
  headers.set(storeHeader, storeStatus);

  if (method === "HEAD") {
    void object.body?.cancel();
  }
  return new Response(method === "HEAD" ? null : (object.body ?? null), {
    status: parseR2MetaNumber(meta, "status") ?? 200,
    headers,
  });
}

/**
 * Serve a per-user, per-tenant, or per-segment cached API response safely.
 *
 * Security invariants enforced by construction:
 * 1. Fails closed (`BYPASS` + `private, no-store`) if `options.enabled === false`
 *    or the evaluated rule is not a verified `"user" | "tenant" | "segment"` scope.
 * 2. Storage keys are always partitioned by the HMAC-hashed `evaluated.scopeKey`
 *    so two users can never read each other's cached payload.
 * 3. Outbound responses to browsers ALWAYS carry `Cache-Control: private, ...`
 *    and `Vary: Cookie`, and strip `CDN-Cache-Control` / `Cache-Tag` so shared
 *    proxies never cache them and browsers cannot reuse one user's response
 *    after a logout/login switch.
 * 4. Supports O(1) invalidation per user/tenant via `invalidateScope("user", userId)`.
 */
export async function serveScopedApiWithStore<TProps>(
  request: Request,
  evaluated: EvaluatedCacheRule<TProps>,
  options: ScopedApiStoreOptions,
  execute: () => Promise<Response>
): Promise<Response> {
  const method = request.method.toUpperCase();
  const cfg = getRequestCacheContext()?.config ?? getDefaultCacheConfig();
  const storeHeader = options.storeHeaderName ?? cfg.storeHeaderName;
  const readPolicy = clampEdgePolicyByCacheLife(evaluated.policy);

  const isScoped =
    evaluated.scope === "user" ||
    evaluated.scope === "tenant" ||
    evaluated.scope === "segment";
  if (
    options.enabled === false ||
    !isScoped ||
    !evaluated.scopeIdentity ||
    !evaluated.scopeKey?.trim() ||
    request.headers.has("range") ||
    isNoStore() ||
    !(readPolicy.freshSec > 0) ||
    evaluated.storage === "private" ||
    (evaluated.missingUserEpoch && !options.epoch?.trim()) ||
    (method !== "GET" && method !== "HEAD")
  ) {
    const raw = await execute();
    return stampBypassNoStoreResponse(
      raw,
      method,
      storeHeader,
      evaluated.missingUserEpoch ? evaluated.mintEpochSetCookie : null
    );
  }

  const useCoalesce = options.coalesce !== false;
  const {
    enabled: tagManifestEnabled,
    store: customTagStore,
    useSnapshot,
  } = resolveStoreTagManifest(options.tagManifest);
  const resolvedBucket = resolveStoreR2Bucket(options.storage, options.bucket);
  const tagStore = tagManifestEnabled
    ? (customTagStore ?? resolvedBucket)
    : false;

  // ── PoP-local Cache API mode (zero R2 write cost, Cookie-Epoch / DO-Epoch RYOW, L1 singleflight) ─
  if (evaluated.storage === "scoped-cache-api") {
    const l2Enabled = options.l2 !== false;
    const cacheName = options.cacheName ?? "remix-cache-scoped";
    const activeEpoch = options.epoch?.trim() || evaluated.scopeEpoch || "0";
    const epochSegment = activeEpoch !== "0" ? `:ep-${activeEpoch}` : "";
    const version = resolveConfiguredVersion("apiVersion", options.apiVersion);
    const cacheApiKey = `${version}/${evaluated.scopeKey}${epochSegment}/${evaluated.cacheKey}`;
    const ctx = getRequestCacheContext();
    // Share both the match and the fill, but only inside this Worker request.
    // A single caller never pays for cloning or buffering a follower payload.
    if (
      useCoalesce &&
      l2Enabled &&
      method === "GET" &&
      ctx &&
      !ctx.isOnDemandRevalidate
    ) {
      const key = JSON.stringify([
        cfg.cacheOrigin,
        cacheName,
        cacheApiKey,
        adapterId(resolveSharedCache(options.l2)),
        adapterId(tagStore || null),
        evaluated.tags,
        readPolicy,
        evaluated.privateBrowserMaxAgeSec,
        storeHeader,
        tagManifestEnabled,
        useSnapshot,
        options.skipR2TagCheck,
        [...request.headers],
      ]);
      const flight = scopedInFlight.get(key, ctx.requestToken);
      if (flight) return (await flight).clone();
      return scopedInFlight.track(
        key,
        ctx.requestToken,
        serveScopedApiWithStore(
          request,
          evaluated,
          { ...options, coalesce: false },
          execute
        )
      );
    }
    const r2ForTags =
      options.skipR2TagCheck || !tagManifestEnabled ? null : resolvedBucket;
    const current = captureRefresh(
      `scoped:${adapterId(resolveSharedCache(options.l2))}:${cfg.cacheOrigin}:${cacheName}:${cacheApiKey}`,
      method === "GET" && ctx?.isOnDemandRevalidate
    );
    const store = createGuardedCacheApiStore(
      {
        enabled: l2Enabled,
        cacheName,
        cache: typeof options.l2 === "object" ? options.l2 : undefined,
      },
      current
    );

    const cached =
      !l2Enabled || ctx?.isOnDemandRevalidate
        ? null
        : await store.match(cacheApiKey);
    if (cached) {
      const cachedAt = Number(cached.headers.get("x-cf-scoped-at") ?? 0);
      const storedTags = parseCsvTags(
        cached.headers.get("x-remix-scoped-tags")
      );
      const allTags = [...new Set([...evaluated.tags, ...storedTags])];
      const ttl = Math.min(
        Number(cached.headers.get("x-cf-scoped-ttl")),
        readPolicy.freshSec
      );
      const ageSec = Math.max(
        0,
        (Date.now() - cachedAt) / 1000,
        Number(cached.headers.get("age")) || 0
      );
      const tagState =
        cached.status !== 200 ||
        !matchesScopedVariant(cached.headers, request) ||
        !(ageSec < ttl)
          ? "expired"
          : !tagManifestEnabled
            ? "fresh"
            : hasPendingRevalidatedTag(allTags)
              ? "expired"
              : customTagStore || r2ForTags || allTags.length > 0
                ? await evaluateTagState(allTags, cachedAt, {
                    enabled: tagManifestEnabled,
                    store: customTagStore,
                    useSnapshot,
                    r2: r2ForTags ?? false,
                  })
                : "fresh";
      const checkedAgeSec = Math.max(ageSec, (Date.now() - cachedAt) / 1000);
      if (tagState === "fresh" && checkedAgeSec < ttl) {
        const cleaned = new Response(cached.body, {
          status: cached.status,
          headers: new Headers(cached.headers),
        });
        const vary = cleaned.headers.get("x-cf-scoped-vary");
        if (vary) cleaned.headers.set("vary", vary);
        removeScopedMetadata(cleaned.headers);
        if (!current())
          return stampBypassNoStoreResponse(cleaned, method, storeHeader);
        return stampPrivateScopedResponse(
          cleaned,
          method,
          storeHeader,
          "R2-HIT",
          Math.min(ttl, evaluated.privateBrowserMaxAgeSec),
          checkedAgeSec
        );
      }
      void cached.body?.cancel();
    }

    const markerStore = customTagStore ?? r2ForTags;
    const startedAt = getFreshCacheTimestamp(evaluated.tags, markerStore);
    const fresh = await execute();

    const effective = responsePolicy(
      fresh.headers,
      clampEdgePolicyByCacheLife(evaluated.policy)
    );
    if (!current() || !(effective.freshSec > 0))
      return stampBypassNoStoreResponse(fresh, method, storeHeader);
    if (l2Enabled && method === "GET" && isStorableScopedResponse(fresh)) {
      const cachedAt = startedAt - upstreamAge(fresh.headers) * 1000;
      const mergedTags = [
        ...new Set([...evaluated.tags, ...getCollectedTags()]),
      ];
      if (
        tagManifestEnabled &&
        evaluateIsolateTagStateSync(
          mergedTags,
          cachedAt,
          undefined,
          markerStore
        ) !== "fresh"
      ) {
        return stampPrivateScopedResponse(
          fresh,
          method,
          storeHeader,
          "BYPASS",
          0
        );
      }
      // Let store.put() perform the single tee. Its clone replaces the original
      // stream, so return the untouched branch from this wrapper to the caller.
      const stampedForCache = new Response(fresh.body, {
        status: fresh.status,
        statusText: fresh.statusText,
        headers: new Headers(fresh.headers),
      });
      // This internal copy is already partitioned by verified scope and epoch.
      // The outward response retains the browser's private policy.
      stampedForCache.headers.delete("cache-control");
      removeScopedMetadata(stampedForCache.headers);
      const vary = fresh.headers.get("vary");
      if (vary) {
        try {
          stampedForCache.headers.set(
            "x-cf-scoped-variant",
            varyFingerprint(vary, request)
          );
          stampedForCache.headers.set("x-cf-scoped-vary", vary);
        } catch {
          return stampBypassNoStoreResponse(fresh, method, storeHeader);
        }
      }
      stampedForCache.headers.set("x-cf-scoped-at", String(cachedAt));
      stampedForCache.headers.set(
        "x-cf-scoped-ttl",
        String(effective.freshSec)
      );
      if (mergedTags.length > 0) {
        stampedForCache.headers.set(
          "x-remix-scoped-tags",
          mergedTags.map(toHeaderTag).join(",")
        );
      }
      const stored = await store.put(cacheApiKey, stampedForCache, {
        keyHeaders: parseCsvTokens(vary),
        maxAgeSec: effective.freshSec,
        execCtx: options.execCtx,
      });
      removeScopedMetadata(stampedForCache.headers);
      if (!current())
        return stampBypassNoStoreResponse(stampedForCache, method, storeHeader);
      return stampPrivateScopedResponse(
        stampedForCache,
        method,
        storeHeader,
        stored ? "MISS" : "BYPASS",
        Math.min(effective.freshSec, evaluated.privateBrowserMaxAgeSec)
      );
    }
    return stampPrivateScopedResponse(
      fresh,
      method,
      storeHeader,
      "BYPASS",
      Math.min(effective.freshSec, evaluated.privateBrowserMaxAgeSec)
    );
  }

  // ── Durable R2 mode (`scoped/<apiVersion>/<scopeKey>/<key>`) ──────────────
  const bucket = resolvedBucket;
  const activeR2Epoch = options.epoch?.trim() || evaluated.scopeEpoch || "0";
  const r2ScopeSegment =
    activeR2Epoch !== "0"
      ? `${evaluated.scopeKey}-ep-${activeR2Epoch}`
      : evaluated.scopeKey;
  const r2Key = bucket
    ? buildR2ScopedKey(r2ScopeSegment, evaluated.cacheKey, options.apiVersion)
    : null;

  const isOnDemand = getRequestCacheContext()?.isOnDemandRevalidate;
  const current = captureRefresh(
    `${adapterId(bucket)}:${r2Key}`,
    !!r2Key && method === "GET" && isOnDemand
  );
  const present = (
    object: R2ObjectLike,
    status: "R2-HIT" | "R2-STALE" | "R2-STALE-ERROR",
    ageSec: number
  ) => {
    const response = presentR2ScopedObject(
      object,
      method,
      storeHeader,
      status,
      evaluated.privateBrowserMaxAgeSec,
      ageSec
    );
    return current()
      ? response
      : stampBypassNoStoreResponse(response, method, storeHeader);
  };
  let staleErrorCandidate: R2Fallback | null = null;
  let existingMetaForRevalidate: {
    contentHash: string | null;
    freshUntil: number;
  } | null = null;

  if (
    bucket &&
    r2Key &&
    (!isOnDemand ||
      options.onRevalidated ||
      options.skipWriteIfUnchangedWhenFresh)
  ) {
    const existing = await readR2Variant(
      bucket,
      r2Key,
      request,
      () => readPolicy,
      true
    );

    if (existing) {
      const meta = existing.customMetadata ?? {};
      const cachedAt = parseR2MetaNumber(meta, "cachedAt") ?? 0;
      const freshSec =
        parseR2MetaNumber(meta, "freshSec") ??
        (evaluated.policy.freshSec || 60);
      const staleSec =
        parseR2MetaNumber(meta, "staleSec") ?? evaluated.policy.staleSec;
      const sieSec =
        parseR2MetaNumber(meta, "staleIfErrorSec") ??
        evaluated.policy.staleIfErrorSec;
      const entryTags = parseCsvTags(meta.cacheTag);
      const allTags = [...new Set([...evaluated.tags, ...entryTags])];

      if (isOnDemand) {
        void existing.body?.cancel();
        existingMetaForRevalidate = {
          contentHash: meta.contentHash ?? null,
          freshUntil:
            options.skipWriteIfUnchangedWhenFresh && meta.contentHash
              ? await refreshDeadline(allTags, cachedAt, freshSec * 1000, {
                  enabled: tagManifestEnabled,
                  store: tagStore,
                  useSnapshot,
                })
              : 0,
        };
      } else {
        const tagState = !tagManifestEnabled
          ? "fresh"
          : hasPendingRevalidatedTag(allTags)
            ? "expired"
            : await evaluateTagState(allTags, cachedAt, {
                enabled: tagManifestEnabled,
                store: customTagStore,
                useSnapshot,
                r2: bucket,
              });

        const ageSec = Math.max(0, (Date.now() - cachedAt) / 1000);
        if (tagState === "fresh" && ageSec < freshSec) {
          return present(existing, "R2-HIT", ageSec);
        }

        if (tagState !== "expired" && ageSec < freshSec + staleSec) {
          const lock = `${adapterId(bucket)}:${r2Key}`;
          if (
            method === "GET" &&
            current() &&
            !scopedRevalidatingKeys.has(lock)
          ) {
            scopedRevalidatingKeys.add(lock);
            const startedAt = getFreshCacheTimestamp(
              allTags,
              customTagStore ?? bucket
            );
            const previousHash = meta.contentHash ?? null;
            const refresh = options.enqueueRevalidate
              ? Promise.resolve()
                  .then(() =>
                    options.enqueueRevalidate?.({
                      key: r2Key,
                      url: request.url,
                      reason: "ttl-swr",
                    })
                  )
                  .finally(() => {
                    scopedRevalidatingKeys.delete(lock);
                  })
              : runWithDetachedCacheObservations(async () => {
                  try {
                    const rendered = await execute();
                    const effective = responsePolicy(
                      rendered.headers,
                      clampEdgePolicyByCacheLife(evaluated.policy)
                    );
                    if (
                      effective.freshSec > 0 &&
                      isStorableScopedResponse(rendered)
                    ) {
                      const mergedTags = [
                        ...new Set([...evaluated.tags, ...getCollectedTags()]),
                      ];
                      await writeR2ScopedObject(
                        bucket,
                        r2Key,
                        rendered,
                        effective,
                        mergedTags,
                        {
                          previousHash,
                          current,
                          request,
                          cachedAtMs:
                            startedAt - upstreamAge(rendered.headers) * 1000,
                          tagStore,
                          reason: "ttl-swr",
                          maxBodyBytes: options.maxBodyBytes,
                          onRevalidated: options.onRevalidated,
                        }
                      );
                    } else {
                      void rendered.body?.cancel();
                    }
                  } finally {
                    scopedRevalidatingKeys.delete(lock);
                  }
                });
            scheduleBackground(refresh, options.execCtx);
          }
          return present(existing, "R2-STALE", ageSec);
        }

        if (
          tagState !== "expired" &&
          sieSec > 0 &&
          ageSec < freshSec + sieSec
        ) {
          staleErrorCandidate = {
            object: existing,
            ageSec,
            cachedAt,
            tags: allTags,
            expiresAt: cachedAt + (freshSec + sieSec) * 1000,
          };
        } else {
          void existing.body?.cancel();
        }
      }
    }
  }

  const startedAt = getFreshCacheTimestamp(
    evaluated.tags,
    customTagStore ?? bucket
  );
  let rendered: Response;
  try {
    rendered = await execute();
  } catch (error) {
    if (
      staleErrorCandidate &&
      canServeFallback(staleErrorCandidate, tagStore)
    ) {
      return present(
        staleErrorCandidate.object,
        "R2-STALE-ERROR",
        staleErrorCandidate.ageSec
      );
    }
    throw error;
  }

  if (
    rendered.status >= 500 &&
    staleErrorCandidate &&
    canServeFallback(staleErrorCandidate, tagStore)
  ) {
    void rendered.body?.cancel();
    return present(
      staleErrorCandidate.object,
      "R2-STALE-ERROR",
      staleErrorCandidate.ageSec
    );
  }

  if (staleErrorCandidate && rendered.status < 500) {
    void staleErrorCandidate.object.body?.cancel();
  }

  const effective = responsePolicy(
    rendered.headers,
    clampEdgePolicyByCacheLife(evaluated.policy)
  );
  if (!current() || !(effective.freshSec > 0))
    return stampBypassNoStoreResponse(rendered, method, storeHeader);
  if (
    bucket &&
    r2Key &&
    method === "GET" &&
    isStorableScopedResponse(rendered)
  ) {
    const mergedTags = [...new Set([...evaluated.tags, ...getCollectedTags()])];
    const forStorage = rendered.clone();
    scheduleBackground(
      writeR2ScopedObject(bucket, r2Key, forStorage, effective, mergedTags, {
        current,
        previousHash: existingMetaForRevalidate?.contentHash ?? null,
        request,
        cachedAtMs: startedAt - upstreamAge(rendered.headers) * 1000,
        tagStore,
        reason: existingMetaForRevalidate ? "pre-expiry" : "miss",
        freshUntil: existingMetaForRevalidate?.freshUntil,
        skipWriteIfUnchangedWhenFresh: options.skipWriteIfUnchangedWhenFresh,
        maxBodyBytes: options.maxBodyBytes,
        onRevalidated: options.onRevalidated,
      }),
      options.execCtx
    );
    return stampPrivateScopedResponse(
      rendered,
      method,
      storeHeader,
      "MISS",
      Math.min(effective.freshSec, evaluated.privateBrowserMaxAgeSec)
    );
  }

  return stampPrivateScopedResponse(
    rendered,
    method,
    storeHeader,
    "BYPASS",
    Math.min(effective.freshSec, evaluated.privateBrowserMaxAgeSec)
  );
}
