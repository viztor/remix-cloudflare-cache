/**
 * Declarative Inbound Remix 3 API Route Helpers.
 *
 * Ergonomic helpers for building cached JSON, SVG, XML, and text API endpoints
 * inside a dedicated `ApiCache` Remix sub-router without hand-writing raw
 * `Cache-Control` / `CDN-Cache-Control` / `Cache-Tag` header strings.
 */

import { cacheTag } from "./context.ts";
import { applyCacheHeaders, stampCacheHeaders } from "./headers.ts";
import type { CloudflareCacheHeaderSpec, EdgeHeaderTarget } from "./headers.ts";
import type { CacheLife, CacheLifeProfileName, EdgePolicy } from "./types.ts";

export type ApiResponseCacheOptions = {
  /** HTTP status code (defaults to `200`). */
  status?: number;
  /** Additional custom headers (e.g. `ETag`, `Content-Security-Policy`). */
  headers?: HeadersInit;
  /** Mark strictly uncacheable (`Cache-Control: private, no-store`). */
  noStore?: boolean;
  /** Next-style cache lifetime profile or explicit `{ stale, revalidate, expire }` seconds. */
  life?: CacheLifeProfileName | CacheLife;
  /** Explicit `EdgePolicy` override. */
  policy?: EdgePolicy;
  /** Explicit browser `max-age` override (seconds). */
  browserMaxAgeSec?: number;
  /** Explicit edge freshness override (seconds). */
  edgeFreshSec?: number;
  /** Explicit edge `stale-while-revalidate` override (seconds). */
  edgeStaleSec?: number;
  /** Explicit edge `stale-if-error` override (seconds). */
  edgeStaleIfErrorSec?: number;
  /** Cache tags attached to `Cache-Tag` and merged with Layer 2 loader tags. */
  tags?: readonly string[];
  /** Safe `Vary` headers (e.g. `["Accept-Language"]`). */
  vary?: readonly string[];
  /** `"cdn"` (default `CDN-Cache-Control`) or `"cloudflare-only"` (`Cloudflare-CDN-Cache-Control`). */
  edgeTarget?: EdgeHeaderTarget;
};

function toHeaderSpec(
  options?: ApiResponseCacheOptions
): CloudflareCacheHeaderSpec {
  if (options?.noStore) {
    return { noStore: true, includeCollectedTags: false };
  }
  return {
    browserMaxAgeSec: options?.browserMaxAgeSec,
    edgeFreshSec: options?.edgeFreshSec,
    edgeStaleSec: options?.edgeStaleSec,
    edgeStaleIfErrorSec: options?.edgeStaleIfErrorSec,
    life: options?.life,
    policy: options?.policy,
    tags: options?.tags,
    vary: options?.vary,
    edgeTarget: options?.edgeTarget,
    includeCollectedTags: true,
  };
}

/**
 * Create a JSON `Response` with `X-Content-Type-Options: nosniff` and
 * conflict-free Cloudflare browser + edge cache headers.
 */
export function jsonResponse<T>(
  data: T,
  options?: ApiResponseCacheOptions
): Response {
  const headers = new Headers(options?.headers);
  if (!headers.has("content-type")) {
    headers.set("content-type", "application/json; charset=utf-8");
  }
  if (!headers.has("x-content-type-options")) {
    headers.set("x-content-type-options", "nosniff");
  }
  const status = options?.status ?? 200;
  applyCacheHeaders(headers, status, toHeaderSpec(options));
  return new Response(JSON.stringify(data), {
    status,
    headers,
  });
}

/**
 * Create a cached non-HTML machine response (SVG, XML, plain text, binary)
 * with conflict-free Cloudflare cache headers.
 */
export function cachedApiResponse(
  body: BodyInit | null,
  options: ApiResponseCacheOptions & { contentType: string }
): Response {
  const headers = new Headers(options.headers);
  headers.set("content-type", options.contentType);
  const status = options.status ?? 200;
  applyCacheHeaders(headers, status, toHeaderSpec(options));
  return new Response(body, {
    status,
    headers,
  });
}

export type WithApiCacheOptions<TContext> = Omit<
  ApiResponseCacheOptions,
  "status" | "headers" | "tags"
> & {
  /** Static or context-derived cache tags. */
  tags?: readonly string[] | ((context: TContext) => readonly string[]);
};

/**
 * Wrap any Remix 3 API route handler to declaratively apply Cloudflare cache
 * headers and merge dynamic `cacheTag()` tags from nested loaders.
 *
 * Automatically fails closed to `private, no-store` on non-GET/HEAD requests,
 * 5xx responses, or responses containing `Set-Cookie`.
 */
export function withApiCache<TContext extends { request?: Request }>(
  handler: (context: TContext) => Response | Promise<Response>,
  options?: WithApiCacheOptions<TContext>
): (context: TContext) => Promise<Response> {
  return async (context: TContext): Promise<Response> => {
    const resolvedTags =
      typeof options?.tags === "function"
        ? options.tags(context)
        : (options?.tags ?? []);
    if (resolvedTags.length > 0 && !options?.noStore) {
      cacheTag(...resolvedTags);
    }

    const response = await handler(context);
    const method = context.request?.method.toUpperCase() ?? "GET";
    if (options?.noStore || (method !== "GET" && method !== "HEAD")) {
      return stampCacheHeaders(response, { noStore: true });
    }

    const stamped = stampCacheHeaders(
      response,
      toHeaderSpec({ ...options, tags: resolvedTags })
    );
    if (method === "HEAD") {
      void stamped.body?.cancel();
      return new Response(null, {
        status: stamped.status,
        statusText: stamped.statusText,
        headers: stamped.headers,
      });
    }
    return stamped;
  };
}
