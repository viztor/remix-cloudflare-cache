/**
 * Layer 4 — Public API & Machine Endpoint Response Store (`api/<apiVersion>/...`).
 *
 * Completely decoupled from Layer 3 (`html-store.ts`):
 * - Never reads Tier 1 static HTML (`/__prerender/*`).
 * - Never ties keys to Worker UI deploy `versionId` — keyed by explicit
 *   `apiVersion` (e.g. `"v1"`), so CSS/HTML deploys never invalidate badges,
 *   sitemaps, robots.txt, or public JSON APIs.
 * - Supports explicit per-route storage modes (`"edge-only"`, `"edge-and-r2"`,
 *   `"bypass"`), plus independent `enabled`, `storage`/`bucket`, and
 *   `tagManifest` toggles and custom adapters.
 * - Preserves handler-authored `Content-Type`, `Cache-Control`, `Vary`, `ETag`,
 *   `Content-Security-Policy`, and `X-Content-Type-Options`.
 */

import { adapterId, resolveConfiguredVersion } from "./cache-version.ts";
import {
  clampEdgePolicyByCacheLife,
  getCollectedScope,
  getCollectedTags,
  getDefaultCacheConfig,
  getRequestCacheContext,
  hasPendingRevalidatedTag,
  isNoStore,
  mergeCacheTagHeader,
  runWithDetachedCacheObservations,
  scheduleBackground,
} from "./context.ts";
import {
  appendVaryHeader,
  forbidsStorage,
  hasCredentials,
  stripCdnCacheHeaders,
} from "./http-utils.ts";
import { buildImplicitPathTags } from "./implicit-tags.ts";
import type { ImplicitPathTagOptions } from "./implicit-tags.ts";
import { boundCacheKeyLength } from "./keying.ts";
import {
  allowsPublicPolicy,
  applyPublicPolicy,
  canServeFallback,
  isPubliclyStorableResponse,
  parseCsvTags,
  parseR2MetaNumber,
  presentR2PublicObject,
  type R2Fallback,
  readR2Variant,
  resolveStoreR2Bucket,
  resolveStoreTagManifest,
  stampBypassNoStoreResponse,
  type StoreTagManifestInput,
  withStoreHeader,
  writeR2PublicObject,
} from "./r2-store-utils.ts";
import { evaluateTagState, getFreshCacheTimestamp } from "./tag-manifest.ts";
import type {
  ApiCacheMode,
  EdgePolicy,
  ExecutionContextLike,
  R2BucketLike,
  R2RevalidationEvent,
  SwrRevalidateDispatch,
} from "./types.ts";

const R2_API_PREFIX = "api";
const API_DEFAULT_CONTENT_TYPE = "application/octet-stream";
const MAX_R2_KEY_BYTES = 256;
const revalidatingApiKeys = new Set<string>();

/** Test seam: clears the per-isolate in-flight API SWR deduplication set. */
export function resetApiStoreState(): void {
  revalidatingApiKeys.clear();
}

export type ApiStoreOptions = {
  /** Master toggle (`false` bypasses R2 reads/writes and CDN policy stamping, enforcing `private, no-store` + `BYPASS`). Defaults to `true`. */
  enabled?: boolean;
  /** Storage mode for this API route (`"edge-only" | "edge-and-r2" | "bypass"`). */
  mode: ApiCacheMode;
  /** Deterministic cache key (excluding deploy versionId). */
  cacheKey: string;
  /** Default edge/browser policy used when the API handler omits `CDN-Cache-Control` / `Cache-Control`. */
  policyFor: (pathname: string, status: number) => EdgePolicy;
  /** Route-level cache tags (automatically merged with tags collected from `cachedLoader()`). */
  tagsFor?: (pathname: string) => readonly string[];
  /** Explicit API schema version prefix under R2 `api/<apiVersion>/`. Defaults to `config.apiVersion` (`"v1"`). */
  apiVersion?: string;
  /** Logical API route ID for per-interface R2 isolation. */
  routeId?: string | null;
  /** Optional per-route interface version override (supersedes `apiVersion`). */
  version?: string | null;
  /** Durable R2 bucket for `"edge-and-r2"` routes (`false` strictly disables R2 even if `ctx.r2` is active). */
  bucket?: R2BucketLike | false | null;
  /** Alias / pluggable override for `bucket` (`R2BucketLike`, or `false` to strictly disable R2). */
  storage?: R2BucketLike | false | null;
  /** Enable/disable tag-manifest freshness checks (`false` or `{ enabled: false }` skips tag checks) or inject a custom `TagManifestStore`. */
  tagManifest?: StoreTagManifestInput;
  execCtx?: ExecutionContextLike | null;
  /** Header stamped with store status (defaults to `config.storeHeaderName`). */
  storeHeaderName?: string;
  /** Stamp O(1) implicit path/page/layout tags (`_rt:...`) so `revalidatePath(...)` also invalidates cached API routes. */
  implicitPathTags?: boolean | ImplicitPathTagOptions;
  /** Clamp `EdgePolicy` down to shortest nested `cacheLife()` / `cachedLoader()` (minimum-wins). Defaults to `true`. */
  propagateCacheLife?: boolean;
  /**
   * When `true` during a pre-expiry refresh (`isOnDemandRevalidate` while
   * `ageSec < freshSec`), skip `bucket.put()` if the recomputed `contentHash`
   * matches the existing R2 object. TTL-expired SWR refreshes ALWAYS renew
   * `cachedAt` in R2 to prevent cross-PoP origin storms.
   */
  skipWriteIfUnchangedWhenFresh?: boolean;
  /** Optional hook notified on every R2 write or content-hash revalidation outcome. */
  onRevalidated?: (event: R2RevalidationEvent) => void | Promise<void>;
  /**
   * Maximum response body size (bytes) buffered into R2 (defaults to 10 MiB).
   * Prevents OOM crashes inside 128 MB isolates when an API returns huge payloads.
   */
  maxBodyBytes?: number;
  /**
   * Optional Queue-offload hook invoked on TTL-expired SWR refreshes instead of
   * running an inline `waitUntil()` rebuild (avoids Cloudflare's 30s `waitUntil` cap).
   */
  enqueueRevalidate?: (info: SwrRevalidateDispatch) => Promise<void> | void;
};

/**
 * Deterministic schema-versioned R2 key for a public API / machine response.
 *
 * Uses bounded prefix + SHA-256 overflow hashing so long dynamic query keys
 * never silently bypass R2 storage.
 */
export function buildR2ApiKey(
  cacheKey: string,
  apiVersion?: string | null,
  routeId?: string | null
): string {
  const cfg = getRequestCacheContext()?.config ?? getDefaultCacheConfig();
  const version = resolveConfiguredVersion("apiVersion", apiVersion, {
    cacheEnv: cfg.cacheEnv,
    fallback: "v1",
    maxLen: 32,
  });
  const encoded = encodeURIComponent(cacheKey);
  const cleanRoute = routeId?.trim();
  const fullKey = cleanRoute
    ? `${R2_API_PREFIX}/${version}/${encodeURIComponent(cleanRoute)}/${encoded}`
    : `${R2_API_PREFIX}/${version}/${encoded}`;
  return boundCacheKeyLength(fullKey, MAX_R2_KEY_BYTES);
}

function resolveEffectiveApiPolicy(
  options: ApiStoreOptions,
  pathname: string,
  status: number
): { effective: EdgePolicy; tightened: boolean } {
  const base = options.policyFor(pathname, status);
  if (options.propagateCacheLife === false) {
    return { effective: base, tightened: false };
  }
  const effective = clampEdgePolicyByCacheLife(base);
  const tightened =
    effective.freshSec !== base.freshSec ||
    effective.staleSec !== base.staleSec;
  return { effective, tightened };
}

function finalizeApiResponse(
  response: Response,
  pathname: string,
  options: ApiStoreOptions
): { response: Response; policy: EdgePolicy } {
  const headers = new Headers(response.headers);
  const { effective: policy, tightened } = resolveEffectiveApiPolicy(
    options,
    pathname,
    response.status
  );

  if (isNoStore() || forbidsStorage(headers) || !allowsPublicPolicy(policy)) {
    headers.set("cache-control", "private, no-store");
    stripCdnCacheHeaders(headers);
    return {
      response: new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers,
      }),
      policy,
    };
  }

  if (getCollectedScope() === "private") {
    headers.set("cache-control", "private, max-age=0, must-revalidate");
    stripCdnCacheHeaders(headers);
    appendVaryHeader(headers, "Cookie", "Authorization");
    return {
      response: new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers,
      }),
      policy,
    };
  }

  if (response.status >= 500) {
    headers.set("cache-control", "no-store");
    stripCdnCacheHeaders(headers);
    return {
      response: new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers,
      }),
      policy,
    };
  }

  applyPublicPolicy(headers, policy, tightened);
  const implicitTags = options.implicitPathTags
    ? buildImplicitPathTags(
        pathname,
        options.implicitPathTags === true ? undefined : options.implicitPathTags
      )
    : [];
  const mergedTags = mergeCacheTagHeader(headers.get("cache-tag"), [
    ...(options.tagsFor?.(pathname) ?? []),
    ...implicitTags,
    ...getCollectedTags(),
  ]);
  if (mergedTags) headers.set("cache-tag", mergedTags);

  return {
    response: new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    }),
    policy,
  };
}

/**
 * Serve a public API or machine endpoint (JSON, SVG, XML, text) with optional
 * durable R2 persistence completely separated from the HTML page store.
 */
export async function serveApiWithStore(
  request: Request,
  options: ApiStoreOptions,
  execute: () => Promise<Response>
): Promise<Response> {
  const url = new URL(request.url);
  const method = request.method.toUpperCase();
  const cfg = getRequestCacheContext()?.config ?? getDefaultCacheConfig();
  const storeHeader = options.storeHeaderName ?? cfg.storeHeaderName;

  if (
    options.enabled === false ||
    isNoStore() ||
    getCollectedScope() === "private" ||
    (method !== "GET" && method !== "HEAD") ||
    hasCredentials(request.headers) ||
    request.headers.has("range")
  ) {
    const raw = await execute();
    return stampBypassNoStoreResponse(raw, method, storeHeader);
  }

  if (options.mode === "bypass") {
    const res = await execute();
    return withStoreHeader(res, method, storeHeader, "BYPASS");
  }

  if (options.mode === "edge-only") {
    const { response: res } = finalizeApiResponse(
      await execute(),
      url.pathname,
      options
    );
    return withStoreHeader(res, method, storeHeader, "BYPASS");
  }

  // ── mode === "edge-and-r2": Durable R2 api/<apiVersion>/<key> ────────────
  const bucket = resolveStoreR2Bucket(options.storage, options.bucket);
  const {
    enabled: tagManifestEnabled,
    store: customTagStore,
    useSnapshot,
  } = resolveStoreTagManifest(options.tagManifest);
  const r2Key = bucket
    ? buildR2ApiKey(
        options.cacheKey,
        options.version ?? options.apiVersion,
        options.routeId
      )
    : null;

  const tagStore = tagManifestEnabled ? (customTagStore ?? bucket) : false;
  const isOnDemand = getRequestCacheContext()?.isOnDemandRevalidate;
  let staleErrorCandidate: R2Fallback | null = null;
  let existingMetaForRevalidate: {
    contentHash: string | null;
    isStillFresh: boolean;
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
      (status) =>
        resolveEffectiveApiPolicy(options, url.pathname, status).effective
    );

    if (existing) {
      const meta = existing.customMetadata ?? {};
      const cachedAt = parseR2MetaNumber(meta, "cachedAt") ?? 0;
      const freshSec = parseR2MetaNumber(meta, "freshSec") ?? 3_600;
      const staleSec = parseR2MetaNumber(meta, "staleSec") ?? 86_400;
      const staleIfErrorSec = parseR2MetaNumber(meta, "staleIfErrorSec") ?? 0;
      const ageSec = Math.max(0, (Date.now() - cachedAt) / 1000);

      if (isOnDemand) {
        existingMetaForRevalidate = {
          contentHash: meta.contentHash ?? null,
          isStillFresh: ageSec < freshSec,
        };
        void existing.body?.cancel();
      } else {
        const entryTags = parseCsvTags(meta.cacheTag);
        const tagState = !tagManifestEnabled
          ? "fresh"
          : hasPendingRevalidatedTag(entryTags)
            ? "expired"
            : await evaluateTagState(entryTags, cachedAt, {
                enabled: tagManifestEnabled,
                store: customTagStore,
                useSnapshot,
                r2: bucket,
              });

        if (tagState === "fresh" && ageSec < freshSec) {
          return presentR2PublicObject(existing, {
            requestMethod: method,
            headerName: storeHeader,
            storeStatus: "R2-HIT",
            ageSec,
            defaultContentType: API_DEFAULT_CONTENT_TYPE,
          });
        }

        if (tagState !== "expired" && ageSec < freshSec + staleSec) {
          const lock = `${adapterId(bucket)}:${r2Key}`;
          if (method === "GET" && !revalidatingApiKeys.has(lock)) {
            revalidatingApiKeys.add(lock);
            const startedAt = getFreshCacheTimestamp(
              entryTags,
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
                    revalidatingApiKeys.delete(lock);
                  })
              : runWithDetachedCacheObservations(async () => {
                  try {
                    const { response: rendered, policy: effectivePolicy } =
                      finalizeApiResponse(
                        await execute(),
                        url.pathname,
                        options
                      );
                    if (isPubliclyStorableResponse(rendered)) {
                      await writeR2PublicObject(
                        bucket,
                        r2Key,
                        rendered,
                        effectivePolicy,
                        {
                          defaultContentType: API_DEFAULT_CONTENT_TYPE,
                          cachedAtMs: startedAt,
                          request,
                          tagStore,
                          preserveApiHeaders: true,
                          previousHash,
                          reason: "ttl-swr",
                          isStillFresh: false,
                          maxBodyBytes: options.maxBodyBytes,
                          onRevalidated: options.onRevalidated,
                        }
                      );
                    } else {
                      void rendered.body?.cancel();
                    }
                  } finally {
                    revalidatingApiKeys.delete(lock);
                  }
                });
            scheduleBackground(refresh, options.execCtx);
          }
          return presentR2PublicObject(existing, {
            requestMethod: method,
            headerName: storeHeader,
            storeStatus: "R2-STALE",
            tagStore: customTagStore ?? bucket,
            ageSec,
            defaultContentType: API_DEFAULT_CONTENT_TYPE,
          });
        }

        if (
          tagState !== "expired" &&
          staleIfErrorSec > 0 &&
          ageSec < freshSec + staleIfErrorSec
        ) {
          staleErrorCandidate = {
            object: existing,
            ageSec,
            cachedAt,
            tags: entryTags,
            expiresAt: cachedAt + (freshSec + staleIfErrorSec) * 1000,
          };
        } else {
          void existing.body?.cancel();
        }
      }
    }
  }

  const renderStartedAt = getFreshCacheTimestamp();
  let rendered: Response;
  let effectivePolicy: EdgePolicy;
  try {
    const applied = finalizeApiResponse(await execute(), url.pathname, options);
    rendered = applied.response;
    effectivePolicy = applied.policy;
  } catch (error) {
    if (
      staleErrorCandidate &&
      canServeFallback(staleErrorCandidate, tagStore)
    ) {
      return presentR2PublicObject(staleErrorCandidate.object, {
        requestMethod: method,
        headerName: storeHeader,
        storeStatus: "R2-STALE-ERROR",
        tagStore: customTagStore ?? bucket,
        ageSec: staleErrorCandidate.ageSec,
        defaultContentType: API_DEFAULT_CONTENT_TYPE,
      });
    }
    throw error;
  }

  if (
    rendered.status >= 500 &&
    staleErrorCandidate &&
    canServeFallback(staleErrorCandidate, tagStore)
  ) {
    void rendered.body?.cancel();
    return presentR2PublicObject(staleErrorCandidate.object, {
      requestMethod: method,
      headerName: storeHeader,
      storeStatus: "R2-STALE-ERROR",
      tagStore: customTagStore ?? bucket,
      ageSec: staleErrorCandidate.ageSec,
      defaultContentType: API_DEFAULT_CONTENT_TYPE,
    });
  }

  if (staleErrorCandidate && rendered.status < 500) {
    void staleErrorCandidate.object.body?.cancel();
  }

  if (
    bucket &&
    r2Key &&
    method === "GET" &&
    isPubliclyStorableResponse(rendered)
  ) {
    const forStorage = rendered.clone();
    scheduleBackground(
      writeR2PublicObject(bucket, r2Key, forStorage, effectivePolicy, {
        defaultContentType: API_DEFAULT_CONTENT_TYPE,
        cachedAtMs: renderStartedAt,
        request,
        tagStore,
        preserveApiHeaders: true,
        previousHash: existingMetaForRevalidate?.contentHash ?? null,
        reason: existingMetaForRevalidate ? "pre-expiry" : "miss",
        isStillFresh: existingMetaForRevalidate?.isStillFresh ?? false,
        skipWriteIfUnchangedWhenFresh: options.skipWriteIfUnchangedWhenFresh,
        maxBodyBytes: options.maxBodyBytes,
        onRevalidated: options.onRevalidated,
      }),
      options.execCtx
    );
    return withStoreHeader(rendered, method, storeHeader, "MISS");
  }

  return withStoreHeader(rendered, method, storeHeader, "BYPASS");
}
