/**
 * Synthetic same-origin L2 `caches.default` key builder for Remix 3 documents
 * and `<Frame>` fragments (`/__rc/<buildVersion>/<scope>[/loc:<locale>]/<bucket>[/top:...]/~<path>`).
 *
 * Keeps keys on the request's real origin so Cloudflare Zone Purge by Prefix,
 * Host, and `Cache-Tag` continue to work, while cleanly partitioning:
 * - `_doc` (shared by cold document loads AND unnamed `X-Remix-Frame: true`
 *   `frames.top` soft navigations)
 * - `target:<name>` (named `X-Remix-Target` fragments)
 * - optional `loc:<locale>` (Topology B URL-less negotiated i18n only)
 * - optional `top:<pathname>` (`varyByTopFrameSrc: true` when a `<Frame>`
 *   highlights active navigation state from `X-Remix-Top-Frame-Src`)
 * - `pub` vs. `priv:<epochOrScopeKey>` (isolated per verified user epoch)
 * - explicit `/~` delimiter immediately preceding the canonical route pathname
 *   so path extraction never collides with literal routes like `/top:...`
 */

import { appendCacheEnvToVersion, type CacheScope } from "./types.ts";
import { canonicalizePathname, canonicalizeQuery } from "./url-match.ts";

export const DEFAULT_SYNTHETIC_CACHE_PREFIX = "/__rc";

export type FrameCacheKeyOptions = {
  /** Deploy / asset version segment (e.g. `env.CF_VERSION_METADATA?.id ?? "v1"`). */
  buildVersion?: string;
  /** Non-production cache environment partition folded into the version segment (e.g. `"preview"`). */
  cacheEnv?: string | null;
  /** `"public"` (shared) or `"private"` (partitioned by `userEpoch`). */
  scope: CacheScope;
  /** Signed per-user Cookie-Epoch or verified scope key required when `scope: "private"`. */
  userEpoch?: string | null;
  /**
   * Optional quantized locale segment (`loc:<locale>`) for URL-less negotiated
   * i18n (Topology B — cookie / `Accept-Language`). Omit when the URL pathname
   * already carries the locale (Topology A — e.g. `/zh/...`) to avoid redundant
   * key segments.
   */
  locale?: string | null;
  /** Partition named `<Frame>` keys by `X-Remix-Top-Frame-Src` pathname when markup depends on outer URL. */
  varyByTopFrameSrc?: boolean;
  /**
   * When `false` (default here for Remix #11941), unnamed `X-Remix-Frame: true`
   * requests without `X-Remix-Target` map to `_doc` and share the full-document
   * entry. Set to `true` to isolate unnamed frame requests into `_frame`.
   */
  varyByUnnamedFrame?: boolean;
  /** Internal synthetic pathname prefix shielded with 404 on external requests. Defaults to `"/__rc"`. */
  prefix?: string;
};

/** Returns `true` if a public request targets the internal synthetic cache prefix (`/__rc/*`). */
export function isSyntheticCachePath(
  pathname: string,
  prefix = DEFAULT_SYNTHETIC_CACHE_PREFIX
): boolean {
  const cleanPrefix = prefix.replace(/\/+$/, "");
  return pathname === cleanPrefix || pathname.startsWith(`${cleanPrefix}/`);
}

/**
 * Extract the canonical route pathname from a synthetic `/__rc/.../~<pathname>`
 * URL (also falling back cleanly to legacy pre-`/~` keys if encountered).
 */
export function extractSyntheticCachePathname(
  syntheticUrl: string,
  prefix = DEFAULT_SYNTHETIC_CACHE_PREFIX
): string | null {
  try {
    const parsed = new URL(syntheticUrl);
    const cleanPrefix = prefix.replace(/\/+$/, "");
    if (!parsed.pathname.startsWith(`${cleanPrefix}/`)) return null;
    const afterPrefix = parsed.pathname.slice(cleanPrefix.length);
    const delimIdx = afterPrefix.indexOf("/~/");
    if (delimIdx !== -1) {
      return canonicalizePathname(afterPrefix.slice(delimIdx + 2));
    }
    if (afterPrefix.endsWith("/~")) {
      return "/";
    }
    // Legacy fallback for keys without `/~`
    const parts = afterPrefix.slice(1).split("/");
    let idx = 2;
    if (parts[idx]?.startsWith("loc:")) idx += 1;
    idx += 1;
    if (parts[idx]?.startsWith("top:")) idx += 1;
    return canonicalizePathname(`/${parts.slice(idx).join("/")}`);
  } catch {
    return null;
  }
}

/**
 * Build a deterministic, same-origin synthetic `GET` `Request` suitable as a
 * Cloudflare Workers `caches.default` key (`caches.default.put` rejects `HEAD`).
 *
 * Intentionally strips conditional request headers (`If-None-Match`,
 * `If-Modified-Since`) so internal SSR `<Frame>` lookups never receive empty
 * `304` bodies, and throws if `scope === "private"` is called without a
 * non-empty `userEpoch` (fail-closed: never shares `"anon"`).
 */
export function createFrameCacheKey(
  request: Request,
  options: FrameCacheKeyOptions
): Request {
  const url = new URL(request.url);
  const canonicalPath = canonicalizePathname(url.pathname);
  const canonicalQuery = canonicalizeQuery(url.searchParams, {
    mode: "all",
    stripTracking: true,
  });

  const isFrame =
    (request.headers.get("x-remix-frame") ?? "").trim().toLowerCase() ===
      "true" || request.headers.has("x-remix-frame");
  const target = request.headers.get("x-remix-target")?.trim() || null;

  let frameBucket: string;
  if (target) {
    frameBucket = `target:${encodeURIComponent(target.slice(0, 128))}`;
  } else if (isFrame && options.varyByUnnamedFrame) {
    frameBucket = "_frame";
  } else {
    frameBucket = "_doc";
  }

  let topSegment = "";
  if (isFrame && options.varyByTopFrameSrc) {
    const rawTop = request.headers.get("x-remix-top-frame-src")?.trim();
    let topPath = canonicalPath;
    if (rawTop) {
      try {
        topPath = canonicalizePathname(new URL(rawTop, url.origin).pathname);
      } catch {
        topPath = canonicalPath;
      }
    }
    topSegment = `/top:${encodeURIComponent(topPath)}`;
  }

  const versionSegment = encodeURIComponent(
    appendCacheEnvToVersion(
      (options.buildVersion ?? "v1").trim() || "v1",
      options.cacheEnv
    )
  );

  let scopeSegment: string;
  if (options.scope === "private") {
    const cleanEpoch = options.userEpoch?.trim();
    if (!cleanEpoch) {
      throw new Error(
        'createFrameCacheKey: scope "private" requires a non-empty userEpoch (refusing to share "anon").'
      );
    }
    scopeSegment = `priv:${encodeURIComponent(cleanEpoch)}`;
  } else {
    scopeSegment = "pub";
  }

  const cleanLocale = options.locale?.trim();
  const localeSegment = cleanLocale
    ? `/loc:${encodeURIComponent(cleanLocale)}`
    : "";

  const cleanPrefix = (
    options.prefix ?? DEFAULT_SYNTHETIC_CACHE_PREFIX
  ).replace(/\/+$/, "");
  const syntheticUrl = new URL(
    `${cleanPrefix}/${versionSegment}/${scopeSegment}${localeSegment}/${frameBucket}${topSegment}/~${canonicalPath}`,
    url.origin
  );
  if (canonicalQuery) {
    syntheticUrl.search = canonicalQuery;
  }

  return new Request(syntheticUrl.toString(), { method: "GET" });
}
