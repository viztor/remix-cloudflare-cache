/**
 * Layer 3 — Frontend HTML Page Store (Tier 1 Static Assets + Tier 2 R2 ISR).
 *
 * Strictly caches `text/html` pages and permanent (`301`/`308`) redirects.
 * Non-HTML responses (JSON, SVG, XML) are never written under `html/` — those
 * belong to Layer 4 (`api-store.ts`).
 *
 * - **Tier 1 (`env.ASSETS`)**: Immutable snapshots by default (0 R2 reads),
 *   or dated snapshots with an opt-in SWR handoff to Tier 2.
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
import { captureRefresh } from "./fence.ts";
import {
  appendVaryHeader,
  forbidsStorage,
  hasCredentials,
  isPublicSnapshot,
  stripCdnCacheHeaders,
  upstreamAge,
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
  commitR2PublicObject,
  invalidatedDuringRender,
  isPubliclyStorableResponse,
  limitSharedPolicy,
  parseCsvTags,
  parseR2MetaNumber,
  publicR2Presenter,
  type R2Fallback,
  readR2Variant,
  resolveStoreR2Bucket,
  resolveStoreTagManifest,
  stampBypassNoStoreResponse,
  type StoreTagManifestInput,
  withStoreHeader,
} from "./r2-store-utils.ts";
import {
  matchesSnapshot,
  type StaticDeliveryOptions,
} from "./static-delivery.ts";
import {
  evaluateTagState,
  getFreshCacheTimestamp,
  refreshDeadline,
  type TagFreshnessState,
} from "./tag-manifest.ts";
import type {
  AssetFetcherLike,
  EdgePolicy,
  ExecutionContextLike,
  PrerenderStrategy,
  R2BucketLike,
  R2RevalidationEvent,
  SwrRevalidateDispatch,
} from "./types.ts";

const R2_HTML_PREFIX = "html";
const HTML_DEFAULT_CONTENT_TYPE = "text/html; charset=utf-8";
const MAX_R2_KEY_BYTES = 256;
const revalidatingHtmlKeys = new Map<string, { superseded: boolean }>();

/** Test seam: clear the per-isolate in-flight HTML SWR locks. */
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
  /** Share the gateway's exact path inventory and tracking query policy. */
  staticDelivery?: StaticDeliveryOptions;
  /** Optional Tier 1 allowlist check. Further restricts staticDelivery.prerenderPaths when both are set. */
  isPrerenderEligible?: (pathname: string) => boolean;
  /** `"immutable"` (default) serves deployed HTML first. `"swr"` checks R2 first and applies `policyFor` to the dated snapshot on a miss. */
  prerenderStrategy?: PrerenderStrategy;
  /** Fixed snapshot build time (Unix ms). SWR falls back to Last-Modified or CF_VERSION_METADATA.timestamp, then live SSR if age is unknown. */
  prerenderedAtMs?: number;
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
   * On a forced render, compare with R2 and skip an identical write only
   * if the previous entry's tags and TTL are still fresh after buffering.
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

function htmlRouteTags(pathname: string, options: HtmlStoreOptions): string[] {
  const implicit = options.implicitPathTags;
  return [
    ...(options.tagsFor?.(pathname) ?? []),
    ...(options.versionId
      ? [`v-${sanitizeStoreVersion(options.versionId, "v1", 64)}`]
      : []),
    ...(implicit
      ? buildImplicitPathTags(
          pathname,
          implicit === true ? undefined : implicit
        )
      : []),
  ];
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
  const mergedTags = mergeCacheTagHeader(finalized.headers.get("cache-tag"), [
    ...htmlRouteTags(url.pathname, options),
    ...getCollectedTags(),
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

function snapshotTimestamp(headers: Headers, explicit?: number): number {
  if (explicit !== undefined) return explicit;
  const modified = headers.get("last-modified");
  if (modified !== null) return Date.parse(modified);
  const env = getRequestCacheContext()?.runtimeEnv as
    | { CF_VERSION_METADATA?: { timestamp?: string } }
    | undefined;
  return Date.parse(env?.CF_VERSION_METADATA?.timestamp ?? "");
}

async function servePrerender(
  request: Request,
  url: URL,
  options: HtmlStoreOptions,
  storeHeader: string,
  swr?: {
    current: () => boolean;
    checkTags: (tags: string[], at: number) => Promise<TagFreshnessState>;
    refresh: (tags: string[]) => void;
  }
): Promise<Response | null> {
  const paths = options.staticDelivery?.prerenderPaths;
  if (
    !options.assets ||
    options.variantPath === undefined ||
    (!paths && !options.isPrerenderEligible) ||
    (paths && !paths.has(url.pathname)) ||
    !matchesSnapshot(
      url,
      request.headers,
      options.trackingParams ?? options.staticDelivery?.trackingParams
    ) ||
    (options.isPrerenderEligible && !options.isPrerenderEligible(url.pathname))
  )
    return null;

  let asset: Response;
  try {
    const path = buildPrerenderAssetPath(
      options.variantPath,
      url.pathname,
      options.prerenderPrefix ?? DEFAULT_PRERENDER_PREFIX
    );
    asset = await options.assets.fetch(new Request(new URL(path, url.origin)));
  } catch {
    return null;
  }
  const discard = () => {
    void asset.body?.cancel().catch(() => {});
    return null;
  };
  if (!isPublicSnapshot(asset)) return discard();
  const headers = new Headers(asset.headers);
  const { effective } = resolveEffectiveHtmlPolicy(options, url.pathname, 200);
  const policy = swr
    ? limitSharedPolicy(
        effective,
        headers.get("cache-control"),
        headers.get("cdn-cache-control"),
        headers.get("cloudflare-cdn-cache-control")
      )
    : effective;
  if (
    !allowsPublicPolicy(policy) ||
    isNoStore() ||
    getCollectedScope() === "private"
  ) {
    return swr
      ? discard()
      : stampBypassNoStoreResponse(asset, request.method, storeHeader);
  }

  const tags = htmlRouteTags(url.pathname, options);
  let stale = false;
  if (swr) {
    // Neither this request nor a cold isolate can reset the build's lifetime.
    const builtAt = snapshotTimestamp(headers, options.prerenderedAtMs);
    const now = Date.now();
    if (!Number.isFinite(builtAt) || builtAt < 0 || builtAt > now)
      return discard();
    const at = Math.min(builtAt, now - upstreamAge(headers) * 1000);
    const until = at + (policy.freshSec + policy.staleSec) * 1000;
    if (now >= until) return discard();
    if (headers.has("cache-tag"))
      tags.push(...parseCsvTags(headers.get("cache-tag")));
    const state = await swr.checkTags(tags, at);
    const checkedAt = Date.now();
    if (state === "expired" || checkedAt >= until) return discard();
    if (!swr.current() || isNoStore() || getCollectedScope() === "private") {
      return stampBypassNoStoreResponse(asset, request.method, storeHeader);
    }
    const age = (checkedAt - at) / 1000;
    headers.set("age", String(Math.max(0, Math.floor(age))));
    stale = state === "stale" || age >= policy.freshSec;
    if (stale && !(policy.staleSec > 0)) return discard();
  }

  headers.set("content-type", HTML_DEFAULT_CONTENT_TYPE);
  headers.delete("cache-control");
  if (stale) {
    // The next request must see the refreshed R2 object, not a newly cached
    // copy of the build file in a browser, isolate or edge cache.
    headers.set("cache-control", "private, no-store");
    stripCdnCacheHeaders(headers);
    swr?.refresh(tags);
  } else {
    headers.delete("cdn-cache-control");
    headers.delete("cloudflare-cdn-cache-control");
    const tagHeader = mergeCacheTagHeader(null, tags);
    if (tagHeader) headers.set("cache-tag", tagHeader);
    applyPublicPolicy(headers, policy, false);
  }
  return withStoreHeader(
    new Response(asset.body, { headers }),
    request.method,
    storeHeader,
    stale ? "PRERENDER-STALE" : "PRERENDER"
  );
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

  const isOnDemand = getRequestCacheContext()?.isOnDemandRevalidate;
  const snapshotSWR = options.prerenderStrategy === "swr";
  if (options.assets && !isOnDemand && !snapshotSWR) {
    const snapshot = await servePrerender(request, url, options, storeHeader);
    if (snapshot) return snapshot;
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
  const key = buildR2HtmlKey(
    options.cacheKey,
    options.versionId,
    options.fallbackVersion ?? "dev"
  );
  const r2Key = r2Eligible ? key : null;

  const tagStore = tagManifestEnabled ? (customTagStore ?? bucket) : false;
  const lock = `${adapterId(bucket)}:${key}`;
  const current = captureRefresh(lock, method === "GET" && isOnDemand);
  const present = publicR2Presenter(
    method,
    storeHeader,
    HTML_DEFAULT_CONTENT_TYPE,
    tagStore,
    current
  );
  let staleErrorCandidate: R2Fallback | null = null;
  let existingMetaForRevalidate: {
    contentHash: string | null;
    freshUntil: number;
  } | null = null;

  const checkTags = async (
    tags: string[],
    at: number
  ): Promise<TagFreshnessState> => {
    if (!tagManifestEnabled) return "fresh";
    if (hasPendingRevalidatedTag(tags)) return "expired";
    return evaluateTagState(tags, at, {
      enabled: true,
      store: customTagStore,
      useSnapshot,
      r2: bucket,
    });
  };

  // A stale build and a stale R2 object share a single destination and lock.
  const refresh = (tags: string[], previousHash: string | null = null) => {
    if (
      !bucket ||
      !r2Key ||
      method !== "GET" ||
      !current() ||
      revalidatingHtmlKeys.has(lock)
    )
      return;
    const flight = { superseded: false };
    revalidatingHtmlKeys.set(lock, flight);
    const active = () => !flight.superseded && current();
    const work = runWithDetachedCacheObservations(async () => {
      try {
        if (options.enqueueRevalidate) {
          await options.enqueueRevalidate({
            key: r2Key,
            url: request.url,
            reason: "ttl-swr",
          });
          return;
        }
        const startedAt = getFreshCacheTimestamp(
          tags,
          customTagStore ?? bucket
        );
        const { response, policy } = applyCollectedTagsAndPolicy(
          await render(),
          request,
          options
        );
        if (
          !active() ||
          !isPubliclyStorableResponse(response, { htmlOnlyOn200: true })
        ) {
          void response.body?.cancel();
          return;
        }
        await commitR2PublicObject(bucket, r2Key, response, policy, {
          defaultContentType: HTML_DEFAULT_CONTENT_TYPE,
          current: active,
          cachedAtMs: startedAt,
          request,
          tagStore,
          previousHash,
          reason: "ttl-swr",
          maxBodyBytes: options.maxBodyBytes,
          onRevalidated: options.onRevalidated,
        });
      } finally {
        if (revalidatingHtmlKeys.get(lock) === flight)
          revalidatingHtmlKeys.delete(lock);
      }
    });
    scheduleBackground(work, options.execCtx);
  };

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

    if (existing === null && snapshotSWR && !isOnDemand && options.assets) {
      const snapshot = await servePrerender(
        request,
        url,
        options,
        storeHeader,
        {
          checkTags,
          refresh,
          current,
        }
      );
      if (snapshot) return snapshot;
    }

    if (existing) {
      const meta = existing.customMetadata ?? {};
      const cachedAt = parseR2MetaNumber(meta, "cachedAt") ?? 0;
      const freshSec = parseR2MetaNumber(meta, "freshSec") ?? 3_600;
      const staleSec = parseR2MetaNumber(meta, "staleSec") ?? 86_400;
      const staleIfErrorSec = parseR2MetaNumber(meta, "staleIfErrorSec") ?? 0;
      const entryTags = parseCsvTags(meta.cacheTag);

      if (
        !Number.isFinite(cachedAt) ||
        cachedAt <= 0 ||
        cachedAt > Date.now() + 5_000
      ) {
        void existing.body?.cancel();
      } else if (isOnDemand) {
        void existing.body?.cancel();
        existingMetaForRevalidate = {
          contentHash: meta.contentHash ?? null,
          freshUntil:
            options.skipWriteIfUnchangedWhenFresh && meta.contentHash
              ? await refreshDeadline(entryTags, cachedAt, freshSec * 1000, {
                  enabled: tagManifestEnabled,
                  store: tagStore,
                  useSnapshot,
                })
              : 0,
        };
      } else {
        const tagState = await checkTags(entryTags, cachedAt);

        const ageSec = Math.max(0, (Date.now() - cachedAt) / 1000);
        if (tagState === "fresh" && ageSec < freshSec) {
          return present(existing, "R2-HIT", ageSec);
        }

        if (
          tagState !== "expired" &&
          staleSec > 0 &&
          ageSec < freshSec + staleSec
        ) {
          refresh(entryTags, meta.contentHash ?? null);
          return present(existing, "R2-STALE", ageSec);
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
  // A slow SWR render may still be streaming when another GET reaches hard
  // expiry. Its late write must not replace the new blocking render.
  const pending = r2Key && method === "GET" && revalidatingHtmlKeys.get(lock);
  if (pending && current()) pending.superseded = true;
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

  if (
    !current() ||
    invalidatedDuringRender(rendered.headers, renderStartedAt, tagStore)
  )
    return stampBypassNoStoreResponse(rendered, method, storeHeader);

  if (
    bucket &&
    r2Key &&
    method === "GET" &&
    isPubliclyStorableResponse(rendered, { htmlOnlyOn200: true })
  ) {
    const forStorage = rendered.clone();
    scheduleBackground(
      commitR2PublicObject(bucket, r2Key, forStorage, effectivePolicy, {
        current,
        defaultContentType: HTML_DEFAULT_CONTENT_TYPE,
        cachedAtMs: renderStartedAt,
        request,
        tagStore,
        previousHash: existingMetaForRevalidate?.contentHash ?? null,
        reason: existingMetaForRevalidate ? "pre-expiry" : "miss",
        freshUntil: existingMetaForRevalidate?.freshUntil,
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
