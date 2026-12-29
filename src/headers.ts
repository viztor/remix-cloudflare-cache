/**
 * Cloudflare & HTTP Cache Header Builders.
 *
 * Encodes Cloudflare's exact header precedence and directive rules so
 * application code cannot accidentally defeat edge caching or SWR:
 *
 * 1. Precedence on Cloudflare:
 *    `Cloudflare-CDN-Cache-Control` > `CDN-Cache-Control` > `Cache-Control`
 *    - `Cloudflare-CDN-Cache-Control` is consumed by Cloudflare and stripped
 *      before forwarding downstream.
 *    - `CDN-Cache-Control` is honoured by Cloudflare AND forwarded to
 *      downstream intermediary CDNs.
 *    - `Cache-Control` governs the visitor's browser cache.
 * 2. Never emit `s-maxage` alongside `stale-while-revalidate`:
 *    On Cloudflare, `s-maxage` implies `proxy-revalidate` and disables SWR
 *    (returning `EXPIRED` instead of `UPDATING`). Always express edge TTL via
 *    `max-age` inside `CDN-Cache-Control` / `Cloudflare-CDN-Cache-Control`.
 * 3. `Set-Cookie` and 5xx responses fail closed to `private, no-store` unless
 *    explicitly opted into `private=Set-Cookie`.
 */

import {
  getCollectedScope,
  getCollectedTags,
  getEffectiveCacheLife,
  isNoStore,
  mergeCacheTagHeader,
} from "./context.ts";
import {
  boundMaxAge,
  forbidsStorage,
  parseCsvTags,
  stripCdnCacheHeaders,
} from "./http-utils.ts";
import { resolveCacheLife } from "./types.ts";
import type { CacheLife, CacheLifeProfileName, EdgePolicy } from "./types.ts";

export type EdgeHeaderTarget = "cdn" | "cloudflare-only";

export type CloudflareCacheHeaderSpec = {
  /** Strictly private and uncacheable everywhere (`Cache-Control: private, no-store`). */
  noStore?: boolean;
  /** Browser `Cache-Control` override. Defaults to `"public, max-age=0, must-revalidate"` for HTML or derived from `browserMaxAgeSec`. */
  browser?: string;
  /** Browser `max-age` in seconds (ignored when `browser` is provided). */
  browserMaxAgeSec?: number;
  /** Browser `stale-while-revalidate` in seconds (ignored when `browser` is provided). */
  browserSwrSec?: number;
  /** Emit `immutable` in browser `Cache-Control` (for content-hashed static assets). */
  immutable?: boolean;
  /** Edge freshness window in seconds (sets `max-age` on the edge header; never `s-maxage`). */
  edgeFreshSec?: number;
  /** Edge `stale-while-revalidate` window in seconds after `edgeFreshSec`. */
  edgeStaleSec?: number;
  /** Edge `stale-if-error` window in seconds after `edgeFreshSec`. */
  edgeStaleIfErrorSec?: number;
  /** Shorthand: derive edge freshness/SWR from a Next-style `cacheLife` profile. */
  life?: CacheLifeProfileName | CacheLife;
  /** Shorthand: derive browser + edge headers from an `EdgePolicy`. */
  policy?: EdgePolicy;
  /**
   * Which edge header to emit:
   * - `"cdn"` (default): `CDN-Cache-Control` (honoured by Cloudflare and downstream CDNs).
   * - `"cloudflare-only"`: `Cloudflare-CDN-Cache-Control` (consumed by Cloudflare, never proxied).
   */
  edgeTarget?: EdgeHeaderTarget;
  /** Cache tags attached to `Cache-Tag` (for Workers Cache `ctx.cache.invalidate`/`purge`). */
  tags?: readonly string[];
  /** Include tags collected via `cacheTag()` / `cachedLoader()` in the active request. Defaults to `true`. */
  includeCollectedTags?: boolean;
  /** Explicit `Vary` header fields (wildcards `"*"` are automatically stripped to prevent Cache API crashes). */
  vary?: readonly string[];
  /** Allow caching a response that carries `Set-Cookie` by emitting `private=Set-Cookie`. Defaults to `false`. */
  allowSetCookiePrivateDirective?: boolean;
  /** Clamp edge TTL by minimum-wins `cacheLife()` bounds propagated from nested loaders. Defaults to `true` when `includeCollectedTags !== false`. */
  propagateCacheLife?: boolean;
};

function formatPublicDirectives(
  freshSec: number,
  staleSec?: number,
  staleIfErrorSec?: number,
  immutable?: boolean
): string {
  const fresh = Math.max(0, Math.floor(freshSec));
  const parts = ["public", `max-age=${fresh}`];
  if (immutable) {
    parts.push("immutable");
    return parts.join(", ");
  }
  if (staleSec !== undefined && staleSec > 0) {
    parts.push(`stale-while-revalidate=${Math.floor(staleSec)}`);
  }
  if (staleIfErrorSec !== undefined && staleIfErrorSec > 0) {
    parts.push(`stale-if-error=${Math.floor(staleIfErrorSec)}`);
  }
  return parts.join(", ");
}

/**
 * Build non-conflicting Cloudflare + browser caching headers as a plain record.
 *
 * Guarantees `s-maxage` is never combined with `stale-while-revalidate` and
 * strips `Vary: *` so responses remain compatible with Cloudflare's Cache API.
 */
export function buildCloudflareCacheHeaders(
  spec: CloudflareCacheHeaderSpec
): Record<string, string> {
  const shouldPropagate =
    spec.propagateCacheLife ?? spec.includeCollectedTags !== false;
  if (spec.noStore || isNoStore()) {
    return {
      "cache-control": "private, no-store",
    };
  }
  if (getCollectedScope() === "private") {
    const out: Record<string, string> = {
      "cache-control": "private, max-age=0, must-revalidate",
    };
    const varyTokens = new Set<string>(["Cookie", "Authorization"]);
    for (const v of spec.vary ?? []) {
      const clean = v.trim();
      if (clean && clean !== "*") varyTokens.add(clean);
    }
    out.vary = [...varyTokens].join(", ");
    return out;
  }

  const out: Record<string, string> = {};

  // 1. Browser Cache-Control
  if (spec.browser) {
    out["cache-control"] = spec.browser;
  } else if (spec.policy) {
    out["cache-control"] = spec.policy.browser;
  } else if (spec.browserMaxAgeSec !== undefined) {
    if (spec.browserMaxAgeSec <= 0 && !spec.immutable) {
      out["cache-control"] = "public, max-age=0, must-revalidate";
    } else {
      out["cache-control"] = formatPublicDirectives(
        spec.browserMaxAgeSec,
        spec.browserSwrSec,
        undefined,
        spec.immutable
      );
    }
  } else {
    out["cache-control"] = "public, max-age=0, must-revalidate";
  }

  // Explicit browser privacy directives must also win over edge options.
  if (forbidsStorage(new Headers(out)))
    return { "cache-control": "private, no-store" };

  // 2. Edge Cache-Control (CDN-Cache-Control or Cloudflare-CDN-Cache-Control)
  let edgeFreshSec = spec.edgeFreshSec;
  let edgeStaleSec = spec.edgeStaleSec;
  let edgeSieSec = spec.edgeStaleIfErrorSec;

  if (spec.policy) {
    edgeFreshSec ??= spec.policy.freshSec;
    edgeStaleSec ??= spec.policy.staleSec;
    edgeSieSec ??= spec.policy.staleIfErrorSec;
  } else if (spec.life) {
    const resolved = resolveCacheLife(spec.life);
    edgeFreshSec ??= resolved.revalidate;
    edgeStaleSec ??= Math.max(0, resolved.expire - resolved.revalidate);
  }

  const bounds =
    shouldPropagate && !spec.immutable ? getEffectiveCacheLife() : null;
  if (bounds?.revalidate !== undefined) {
    if (bounds.revalidate < 1) return { "cache-control": "private, no-store" };
    out["cache-control"] = boundMaxAge(out["cache-control"], bounds.revalidate);
  }
  if (edgeFreshSec !== undefined) {
    if (bounds?.revalidate !== undefined)
      edgeFreshSec = Math.min(edgeFreshSec, Math.floor(bounds.revalidate));
    if (bounds?.expire !== undefined && edgeStaleSec !== undefined)
      edgeStaleSec = Math.min(
        edgeStaleSec,
        Math.max(0, Math.floor(bounds.expire) - edgeFreshSec)
      );
    if (!(edgeFreshSec >= 1)) return { "cache-control": "private, no-store" };

    const edgeHeaderName =
      spec.edgeTarget === "cloudflare-only"
        ? "cloudflare-cdn-cache-control"
        : "cdn-cache-control";
    out[edgeHeaderName] = formatPublicDirectives(
      edgeFreshSec,
      edgeStaleSec,
      edgeSieSec,
      spec.immutable
    );
  }

  // 3. Cache-Tag (route tags + active request loader tags)
  const collected =
    spec.includeCollectedTags === false ? [] : getCollectedTags();
  const mergedTags = mergeCacheTagHeader(null, [
    ...(spec.tags ?? []),
    ...collected,
  ]);
  if (mergedTags) {
    out["cache-tag"] = mergedTags;
  }

  // 4. Safe Vary (never emit `*`, which throws in caches.default.put)
  if (spec.vary && spec.vary.length > 0) {
    const safeVary = [
      ...new Set(
        spec.vary.map((v) => v.trim()).filter((v) => v.length > 0 && v !== "*")
      ),
    ];
    if (safeVary.length > 0) {
      out.vary = safeVary.join(", ");
    }
  }

  return out;
}

/**
 * Clone a `Response` and stamp Cloudflare-safe cache headers.
 *
 * Automatically fails closed to `private, no-store` on 5xx errors or when
 * `Set-Cookie` is present (unless `allowSetCookiePrivateDirective` is set).
 */
export function stampCacheHeaders(
  response: Response,
  spec: CloudflareCacheHeaderSpec
): Response {
  const headers = new Headers(response.headers);
  applyCacheHeaders(headers, response.status, spec);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/** Shared by response stamping and constructors that already own a mutable header bag. */
export function applyCacheHeaders(
  headers: Headers,
  status: number,
  spec: CloudflareCacheHeaderSpec
): void {
  if (
    status >= 500 ||
    spec.noStore ||
    forbidsStorage(headers, false, spec.allowSetCookiePrivateDirective)
  ) {
    headers.set("cache-control", "private, no-store");
    stripCdnCacheHeaders(headers);
    return;
  }

  const built = buildCloudflareCacheHeaders(spec);
  if (built["cache-control"]?.includes("private")) {
    stripCdnCacheHeaders(headers);
  } else if (
    built["cdn-cache-control"] ||
    built["cloudflare-cdn-cache-control"]
  ) {
    headers.delete("cdn-cache-control");
    headers.delete("cloudflare-cdn-cache-control");
  }
  for (const [key, value] of Object.entries(built)) {
    if (key === "cache-tag") {
      const merged = mergeCacheTagHeader(
        headers.get("cache-tag"),
        parseCsvTags(value)
      );
      if (merged) headers.set("cache-tag", merged);
    } else if (key === "vary") {
      const existing = (headers.get("vary") ?? "")
        .split(",")
        .map((v) => v.trim())
        .filter((v) => v.length > 0 && v !== "*");
      const incoming = value.split(",").map((v) => v.trim());
      const merged = [...new Set([...existing, ...incoming])].filter(Boolean);
      if (merged.length > 0) headers.set("vary", merged.join(", "));
    } else {
      headers.set(key, value);
    }
  }

  if (headers.has("set-cookie") && spec.allowSetCookiePrivateDirective) {
    const cc = headers.get("cache-control") ?? "";
    if (!cc.toLowerCase().includes("private=set-cookie")) {
      headers.set(
        "cache-control",
        cc ? `${cc}, private=Set-Cookie` : "public, private=Set-Cookie"
      );
    }
  }
}

/**
 * Sanitize a `Response` before calling Cloudflare's imperative Cache API
 * (`caches.default.put` / `caches.open(...).put`).
 *
 * Prevents runtime exceptions and silent misses caused by:
 * - `Vary: *` (throws `TypeError` in `cache.put`)
 * - `Vary` headers other than `Accept-Encoding` (`caches.default.put` silently
 *   skips storing responses with e.g. `Vary: Accept-Language` — encode variant
 *   dimensions directly into the synthetic `Request` URL instead!)
 * - `Set-Cookie` (causes Cache API to refuse storage)
 * - Missing public `Cache-Control` (Cache API reads `Cache-Control`, not
 *   `CDN-Cache-Control`, to decide TTL).
 */
export function sanitizeForWorkersCacheApi(
  response: Response,
  maxAgeSec: number,
  options?: { tags?: readonly string[]; stripSetCookie?: boolean }
): Response {
  const headers = new Headers(response.headers);
  if (options?.stripSetCookie !== false) {
    headers.delete("set-cookie");
  }
  const vary = headers.get("vary");
  if (vary) {
    const hasAcceptEncoding = vary
      .split(",")
      .map((part) => part.trim().toLowerCase())
      .includes("accept-encoding");
    if (hasAcceptEncoding) {
      headers.set("vary", "Accept-Encoding");
    } else {
      headers.delete("vary");
    }
  }
  const ttl = Math.max(1, Math.floor(maxAgeSec));
  headers.set("cache-control", `public, max-age=${ttl}`);
  headers.delete("cdn-cache-control");
  headers.delete("cloudflare-cdn-cache-control");
  if (options?.tags && options.tags.length > 0) {
    const merged = mergeCacheTagHeader(headers.get("cache-tag"), options.tags);
    if (merged) headers.set("cache-tag", merged);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/** Opinionated Cloudflare-safe header presets for common web & API workloads. */
export const CACHE_HEADER_PRESETS = {
  /** Content-hashed static assets (`/assets/app.8f3c2a.js`, fonts, versioned images). */
  immutableAsset(maxAgeSec = 31_536_000): CloudflareCacheHeaderSpec {
    return {
      browserMaxAgeSec: maxAgeSec,
      edgeFreshSec: maxAgeSec,
      immutable: true,
      includeCollectedTags: false,
    };
  },

  /** Unhashed static assets (`/client/app.js`, `/styles.css`) that must revalidate after deploys. */
  revalidatedAsset(
    edgeFreshSec = 3_600,
    edgeStaleSec = 86_400
  ): CloudflareCacheHeaderSpec {
    return {
      browser: "public, max-age=0, must-revalidate",
      edgeFreshSec,
      edgeStaleSec,
      includeCollectedTags: false,
    };
  },

  /** Public SSR / ISR HTML documents (browser always revalidates; edge serves fresh + SWR). */
  htmlPage(options: {
    freshSec: number;
    staleSec: number;
    staleIfErrorSec?: number;
    tags?: readonly string[];
    edgeTarget?: EdgeHeaderTarget;
  }): CloudflareCacheHeaderSpec {
    return {
      browser: "public, max-age=0, must-revalidate",
      edgeFreshSec: options.freshSec,
      edgeStaleSec: options.staleSec,
      edgeStaleIfErrorSec: options.staleIfErrorSec,
      tags: options.tags,
      edgeTarget: options.edgeTarget,
      includeCollectedTags: true,
    };
  },

  /** Public JSON / SVG / XML API endpoints with independent browser and edge lifetimes. */
  publicApi(options: {
    browserMaxAgeSec?: number;
    browserSwrSec?: number;
    edgeFreshSec: number;
    edgeStaleSec?: number;
    edgeStaleIfErrorSec?: number;
    tags?: readonly string[];
    vary?: readonly string[];
    edgeTarget?: EdgeHeaderTarget;
  }): CloudflareCacheHeaderSpec {
    return {
      browserMaxAgeSec: options.browserMaxAgeSec ?? options.edgeFreshSec,
      browserSwrSec: options.browserSwrSec ?? options.edgeStaleSec,
      edgeFreshSec: options.edgeFreshSec,
      edgeStaleSec: options.edgeStaleSec,
      edgeStaleIfErrorSec: options.edgeStaleIfErrorSec,
      tags: options.tags,
      vary: options.vary,
      edgeTarget: options.edgeTarget,
      includeCollectedTags: true,
    };
  },

  /** Authenticated, personalized, or mutation responses — never cached anywhere. */
  privateNoStore(): CloudflareCacheHeaderSpec {
    return { noStore: true, includeCollectedTags: false };
  },
} as const;
