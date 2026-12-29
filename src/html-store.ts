/**
 * Layer 3 — Frontend HTML Page Store (Tier 1 Static Assets + Tier 2 R2 ISR).
 *
 * Strictly caches `text/html` pages and permanent (`301`/`308`) redirects.
 * Non-HTML responses (JSON, SVG, XML) are never written under `html/` — those
 * belong to Layer 4 (`api-store.ts`).
 *
 * - **Tier 1 (`env.ASSETS`)**: Build-time pre-rendered immutable snapshots for
 *   pure-content routes (0 SSR CPU, 0 DB, 0 R2 reads; disable via `assets: false`).
 * - **Tier 2 (`R2 html/<versionId>/<key>`)**: Version-scoped durable ISR store
 *   with coalesced SWR, O(1) tag-manifest expiration/staleness checks, and
 *   `R2-STALE-ERROR` resilience if origin SSR 5xxs or throws (pluggable and
 *   `false`-disable-able via `enabled`, `storage`/`bucket`, and `tagManifest`).
 */

import {
  adapterId,
  resolveStoreVersion,
  sanitizeStoreVersion,
} from "./cache-version.ts";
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
  buildPrerenderAssetPath,
  DEFAULT_PRERENDER_PREFIX,
} from "./prerender-paths.ts";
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
  AssetFetcherLike,
  EdgePolicy,
  ExecutionContextLike,
  R2BucketLike,
  R2RevalidationEvent,
  SwrRevalidateDispatch,
} from "./types.ts";

const R2_HTML_PREFIX = "html";
const HTML_DEFAULT_CONTENT_TYPE = "text/html; charset=utf-8";
const MAX_R2_KEY_BYTES = 256;
const revalidatingHtmlKeys = new Set<string>();

/** Test seam: clears the per-isolate in-flight HTML SWR deduplication set. */
export function resetHtmlStoreState(): void {
  revalidatingHtmlKeys.clear();
}

export type HtmlStoreOptions = {
  /** Master toggle (`false` bypasses Tier 1 Static Assets and Tier 2 R2 ISR, enforcing `private, no-store` + `BYPASS`). Defaults to `true`. */
  enabled?: boolean;
  /** Cache key uniquely identifying `(variant, path, significantQuery)`. */
  cacheKey: string;
  /**
   * Optional variant subdirectory path for Tier 1 static assets (e.g. `"item/en"`).
   * Pass `""` when the public URL pathname already encodes every variant (e.g. `/zh/...`),
   * or omit (`undefined`) to disable Tier 1 static asset lookups.
   */
  variantPath?: string;
  /** Optional Tier 1 static asset allowlist check. */
  isPrerenderEligible?: (pathname: string) => boolean;
  /** Optional Tier 2 R2 eligibility check (return `false` to skip R2 for high-cardinality queries like `/search?q=`). */
  isR2Eligible?: (request: Request) => boolean;
  /** Edge freshness, SWR, stale-if-error, and browser Cache-Control policy for this path/status. */
  policyFor: (pathname: string, status: number) => EdgePolicy;
  /** Optional static tags to stamp on prerendered or rendered responses. */
  tagsFor?: (pathname: string) => readonly string[];
  /** Optional response post-processor applied to fresh SSR renders (e.g. setting Cache-Control / Server-Timing). */
  finalizeResponse?: (response: Response, request: Request) => Response;
  /** Cloudflare Static Assets binding (`false` explicitly disables Tier 1 static asset reads). */
  assets?: AssetFetcherLike | false | null;
  /** Durable R2 bucket (`false` disables R2 reads & writes even if `ctx.r2` is active). */
  bucket?: R2BucketLike | false | null;
  /** Alias / pluggable override for `bucket` (`R2BucketLike`, or `false` to strictly disable R2). */
  storage?: R2BucketLike | false | null;
  /** Enable/disable tag-manifest freshness checks (`false` or `{ enabled: false }` skips tag checks) or inject a custom `TagManifestStore`. */
  tagManifest?: StoreTagManifestInput;
  versionId?: string | null;
  execCtx?: ExecutionContextLike | null;
  /** Internal static asset directory prefix. Defaults to `/__prerender`. */
  prerenderPrefix?: string;
  /** Fallback version string when `CF_VERSION_METADATA.id` is unset (local dev / tests). */
  fallbackVersion?: string;
  /** Header stamped with store status (defaults to `config.storeHeaderName`). */
  storeHeaderName?: string;
  /** Set of tracking query param names ignored when checking whether a request has significant query params for Tier 1 static hits. */
  trackingParams?: ReadonlySet<string>;
  /**
   * Stamp O(1) Next.js-style implicit path/page/layout tags (`_rt:...`) so
   * `revalidatePath(path, "page" | "layout")` works without scanning R2.
   */
  implicitPathTags?: boolean | ImplicitPathTagOptions;
  /**
   * Clamp this route's `EdgePolicy` down to the shortest nested `cacheLife()`
   * / `cachedLoader()` declared during render (minimum-wins). Defaults to `true`.
   */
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
   * Prevents OOM crashes inside 128 MB isolates when a route emits huge payloads.
   */
  maxBodyBytes?: number;
  /**
   * Optional Queue-offload hook invoked on TTL-expired SWR refreshes instead of
   * running an inline `waitUntil()` rebuild (avoids Cloudflare's 30s `waitUntil` cap
   * for slow pages).
   */
  enqueueRevalidate?: (info: SwrRevalidateDispatch) => Promise<void> | void;
};

const DEFAULT_TRACKING_PARAMS = new Set([
  "gclid",
  "fbclid",
  "mc_cid",
  "mc_eid",
  "ref",
]);

/**
 * Deterministic version-scoped R2 key for a Tier 2 HTML response.
 *
 * Uses bounded prefix + SHA-256 overflow hashing so long CJK slugs or
 * multi-facet URLs never silently bypass R2 storage.
 */
export function buildR2HtmlKey(
  cacheKey: string,
  versionId?: string | null,
  fallbackVersion = "dev"
): string {
  const ctx = getRequestCacheContext();
  const cfg = ctx?.config ?? getDefaultCacheConfig();
  const version = resolveStoreVersion(
    versionId ?? ctx?.buildVersion,
    cfg.cacheEnv,
    fallbackVersion,
    64
  );
  const encoded = encodeURIComponent(cacheKey);
  const fullKey = `${R2_HTML_PREFIX}/${version}/${encoded}`;
  return boundCacheKeyLength(fullKey, MAX_R2_KEY_BYTES);
}

function hasSignificantQuery(
  request: Request,
  trackingParams: ReadonlySet<string>
): boolean {
  const url = new URL(request.url);
  for (const key of url.searchParams.keys()) {
    if (!key.startsWith("utm_") && !trackingParams.has(key)) {
      return true;
    }
  }
  return false;
}

function resolveImplicitTagsForPath(
  pathname: string,
  opt: HtmlStoreOptions["implicitPathTags"]
): string[] {
  if (!opt) return [];
  return buildImplicitPathTags(pathname, opt === true ? undefined : opt);
}

function resolveEffectiveHtmlPolicy(
  options: HtmlStoreOptions,
  pathname: string,
  status: number
): { base: EdgePolicy; effective: EdgePolicy; tightened: boolean } {
  const base = options.policyFor(pathname, status);
  if (options.propagateCacheLife === false) {
    return { base, effective: base, tightened: false };
  }
  const effective = clampEdgePolicyByCacheLife(base);
  const tightened =
    effective.freshSec !== base.freshSec ||
    effective.staleSec !== base.staleSec;
  return { base, effective, tightened };
}

function applyCollectedTagsAndPolicy(
  response: Response,
  request: Request,
  options: HtmlStoreOptions
): { response: Response; policy: EdgePolicy } {
  const finalized = options.finalizeResponse
    ? options.finalizeResponse(response, request)
    : response;

  const url = new URL(request.url);
  const { effective: policy, tightened } = resolveEffectiveHtmlPolicy(
    options,
    url.pathname,
    finalized.status
  );
  const routeTags = options.tagsFor ? options.tagsFor(url.pathname) : [];
  const versionTag = options.versionId
    ? [`v-${sanitizeStoreVersion(options.versionId, "v1", 64)}`]
    : [];
  const implicitTags = resolveImplicitTagsForPath(
    url.pathname,
    options.implicitPathTags
  );
  const loaderTags = getCollectedTags();
  const mergedTags = mergeCacheTagHeader(finalized.headers.get("cache-tag"), [
    ...routeTags,
    ...versionTag,
    ...implicitTags,
    ...loaderTags,
  ]);

  const headers = new Headers(finalized.headers);
  if (isNoStore() || forbidsStorage(headers) || !allowsPublicPolicy(policy)) {
    headers.set("cache-control", "private, no-store");
    stripCdnCacheHeaders(headers);
    return {
      response: new Response(finalized.body, {
        status: finalized.status,
        statusText: finalized.statusText,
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
      response: new Response(finalized.body, {
        status: finalized.status,
        statusText: finalized.statusText,
        headers,
      }),
      policy,
    };
  }
  if (finalized.status >= 500) {
    headers.set("cache-control", "no-store");
    stripCdnCacheHeaders(headers);
    return {
      response: new Response(finalized.body, {
        status: finalized.status,
        statusText: finalized.statusText,
        headers,
      }),
      policy,
    };
  }
  if (mergedTags) headers.set("cache-tag", mergedTags);
  applyPublicPolicy(headers, policy, tightened);

  return {
    response: new Response(finalized.body, {
      status: finalized.status,
      statusText: finalized.statusText,
      headers,
    }),
    policy,
  };
}

/**
 * Serve a public HTML request through Tier 1 Static Assets and Tier 2 R2 ISR
 * with O(1) tag-manifest freshness verification and automatic `Cache-Tag`
 * propagation from Layer 2 data loaders.
 */
export async function serveHtmlWithStore(
  request: Request,
  options: HtmlStoreOptions,
  render: () => Promise<Response>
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
    const raw = await render();
    const finalized = options.finalizeResponse
      ? options.finalizeResponse(raw, request)
      : raw;
    return stampBypassNoStoreResponse(finalized, method, storeHeader);
  }

  const trackingParams = options.trackingParams ?? DEFAULT_TRACKING_PARAMS;
  const isOnDemand = getRequestCacheContext()?.isOnDemandRevalidate;

  // ── Tier 1: Build-time pre-rendered static HTML from env.ASSETS ──────────
  if (
    options.assets &&
    !isOnDemand &&
    options.variantPath !== undefined &&
    !hasSignificantQuery(request, trackingParams) &&
    (options.isPrerenderEligible?.(url.pathname) ?? false)
  ) {
    try {
      const assetPath = buildPrerenderAssetPath(
        options.variantPath,
        url.pathname,
        options.prerenderPrefix ?? DEFAULT_PRERENDER_PREFIX
      );
      const assetResponse = await options.assets.fetch(
        new Request(new URL(assetPath, url.origin).toString(), {
          method: "GET",
        })
      );
      if (
        assetResponse.status === 200 &&
        !forbidsStorage(assetResponse.headers)
      ) {
        const headers = new Headers(assetResponse.headers);
        headers.set("content-type", HTML_DEFAULT_CONTENT_TYPE);
        headers.delete("cache-control");
        headers.delete("cdn-cache-control");
        headers.delete("cloudflare-cdn-cache-control");
        const { effective: policy } = resolveEffectiveHtmlPolicy(
          options,
          url.pathname,
          200
        );
        if (
          !allowsPublicPolicy(policy) ||
          isNoStore() ||
          getCollectedScope() === "private"
        ) {
          return stampBypassNoStoreResponse(assetResponse, method, storeHeader);
        }
        applyPublicPolicy(headers, policy, false);
        const routeTags = options.tagsFor ? options.tagsFor(url.pathname) : [];
        const versionTag = options.versionId
          ? [`v-${sanitizeStoreVersion(options.versionId, "v1", 64)}`]
          : [];
        const implicitTags = resolveImplicitTagsForPath(
          url.pathname,
          options.implicitPathTags
        );
        const tagHeader = mergeCacheTagHeader(null, [
          ...routeTags,
          ...versionTag,
          ...implicitTags,
        ]);
        if (tagHeader) headers.set("cache-tag", tagHeader);
        const stamped = new Response(assetResponse.body, {
          status: 200,
          headers,
        });
        return withStoreHeader(stamped, method, storeHeader, "PRERENDER");
      }
      void assetResponse.body?.cancel();
    } catch {
      // Fall through cleanly to Tier 2 / live SSR.
    }
  }

  // ── Tier 2: On-demand ISR HTML Response Store in R2 ──────────────────────
  const bucket = resolveStoreR2Bucket(options.storage, options.bucket);
  const {
    enabled: tagManifestEnabled,
    store: customTagStore,
    useSnapshot,
  } = resolveStoreTagManifest(options.tagManifest);
  const r2Eligible =
    bucket && (options.isR2Eligible ? options.isR2Eligible(request) : true);
  const r2Key = r2Eligible
    ? buildR2HtmlKey(
        options.cacheKey,
        options.versionId,
        options.fallbackVersion ?? "dev"
      )
    : null;

  const tagStore = tagManifestEnabled ? (customTagStore ?? bucket) : false;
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
        resolveEffectiveHtmlPolicy(options, url.pathname, status).effective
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
            defaultContentType: HTML_DEFAULT_CONTENT_TYPE,
          });
        }

        if (tagState !== "expired" && ageSec < freshSec + staleSec) {
          const lock = `${adapterId(bucket)}:${r2Key}`;
          if (method === "GET" && !revalidatingHtmlKeys.has(lock)) {
            revalidatingHtmlKeys.add(lock);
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
                    revalidatingHtmlKeys.delete(lock);
                  })
              : runWithDetachedCacheObservations(async () => {
                  try {
                    const { response: rendered, policy: effectivePolicy } =
                      applyCollectedTagsAndPolicy(
                        await render(),
                        request,
                        options
                      );
                    if (
                      isPubliclyStorableResponse(rendered, {
                        htmlOnlyOn200: true,
                      })
                    ) {
                      await writeR2PublicObject(
                        bucket,
                        r2Key,
                        rendered,
                        effectivePolicy,
                        {
                          defaultContentType: HTML_DEFAULT_CONTENT_TYPE,
                          cachedAtMs: startedAt,
                          request,
                          tagStore,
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
                    revalidatingHtmlKeys.delete(lock);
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
            defaultContentType: HTML_DEFAULT_CONTENT_TYPE,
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

  // ── Live SSR fallback ────────────────────────────────────────────────────
  const renderStartedAt = getFreshCacheTimestamp();
  let rendered: Response;
  let effectivePolicy: EdgePolicy;
  try {
    const applied = applyCollectedTagsAndPolicy(
      await render(),
      request,
      options
    );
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
        defaultContentType: HTML_DEFAULT_CONTENT_TYPE,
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
      defaultContentType: HTML_DEFAULT_CONTENT_TYPE,
    });
  }

  if (staleErrorCandidate && rendered.status < 500) {
    void staleErrorCandidate.object.body?.cancel();
  }

  if (
    bucket &&
    r2Key &&
    method === "GET" &&
    isPubliclyStorableResponse(rendered, { htmlOnlyOn200: true })
  ) {
    const forStorage = rendered.clone();
    scheduleBackground(
      writeR2PublicObject(bucket, r2Key, forStorage, effectivePolicy, {
        defaultContentType: HTML_DEFAULT_CONTENT_TYPE,
        cachedAtMs: renderStartedAt,
        request,
        tagStore,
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
