/**
 * Platform Interaction & Cross-Service Caching Primitives (`platform-interop.ts`).
 *
 * Bridges static HTML frontends, public/partner data APIs, sibling Cloudflare
 * Workers (Service Bindings & Workers RPC), and external downstream services:
 *
 * 1. **Conditional Requests (`computeWeakEtag`, `withConditionalEtag`)**:
 *    Adds deterministic weak `ETag`s and returns `304 Not Modified` on
 *    matching `If-None-Match` headers (zero body bytes for polling clients,
 *    static site builders, and external services).
 * 2. **Cache-Safe Cross-Origin Data APIs (`withCorsApiCache`)**:
 *    Handles `OPTIONS` preflight and `Access-Control-Allow-Origin` without
 *    fragmenting Cloudflare's edge cache (`origins: "*"` omits `Vary: Origin`
 *    so every partner/static site shares ONE cached edge object).
 * 3. **Sibling Worker Service Binding Client (`createServiceBindingClient`)**:
 *    Calls another Cloudflare Worker over a zero-hop Service Binding using
 *    either the target's `cache.enabled = true` `WorkerEntrypoint` (2-tier
 *    Workers Cache + miss collapsing) or caller-side tiered caching.
 * 4. **Cached Workers RPC Methods (`createCachedRpcMethod`)**:
 *    Because Cloudflare Workers RPC methods bypass `Workers Cache`, wraps RPC
 *    implementations in `runWithCacheContext` + Layer 2 `cachedLoader` so RPC
 *    and HTTP consumers share the exact same `data/v1/` cache & `revalidateTag`.
 * 5. **Cross-Service Purge Relay (`notifyDownstreamRevalidation`, `verifyRevalidationWebhook`)**:
 *    Pushes HMAC-SHA-256-signed tag invalidation notifications to external
 *    consumers or sibling Workers over Service Bindings.
 */

import { runWithCacheContext, scheduleBackground } from "./context.ts";
import { hmacSha256HexSync, sha256HexSync } from "./crypto.ts";
import { cachedLoader } from "./data-cache.ts";
import type { CachedLoaderOptions } from "./data-cache.ts";
import { cachedFetchWithMeta } from "./fetch-cache.ts";
import type { CachedFetchOptions, CachedFetchResult } from "./fetch-cache.ts";
import type { EntrypointFetcher } from "./gateway.ts";
import type {
  CacheRuntimeConfig,
  ExecutionContextLike,
  R2BucketLike,
  SharedCacheLike,
} from "./types.ts";

// ── 1. Conditional Requests (`ETag` / `If-None-Match` -> 304) ───────────────

/** Compute a deterministic weak HTTP `ETag` (`W/"<24-hex>"`) from string or bytes. */
export function computeWeakEtag(payload: string | Uint8Array): string {
  return `W/"${sha256HexSync(payload).slice(0, 24)}"`;
}

function etagMatchesHeader(etag: string, ifNoneMatch: string | null): boolean {
  if (!ifNoneMatch) return false;
  const trimmed = ifNoneMatch.trim();
  if (trimmed === "*") return true;
  const normalize = (tag: string) => tag.trim().replace(/^W\//i, "");
  const target = normalize(etag);
  return trimmed
    .split(",")
    .map(normalize)
    .some((candidate) => candidate === target);
}

/**
 * Attach a deterministic weak `ETag` (if not already present) and short-circuit
 * matching `If-None-Match` GET/HEAD requests to `304 Not Modified`, preserving
 * cache/CORS headers while sending 0 response body bytes.
 */
export async function withConditionalEtag(
  request: Request,
  response: Response
): Promise<Response> {
  const method = request.method.toUpperCase();
  if ((method !== "GET" && method !== "HEAD") || response.status !== 200) {
    return response;
  }

  const headers = new Headers(response.headers);
  let etag = headers.get("etag");
  let bodyBuffer: ArrayBuffer | null = null;

  if (!etag) {
    bodyBuffer = await response.arrayBuffer();
    etag = computeWeakEtag(new Uint8Array(bodyBuffer));
    headers.set("etag", etag);
  }

  if (etagMatchesHeader(etag, request.headers.get("if-none-match"))) {
    if (bodyBuffer === null) {
      void response.body?.cancel();
    }
    const headers304 = new Headers();
    const keepHeaders = [
      "etag",
      "cache-control",
      "cdn-cache-control",
      "cloudflare-cdn-cache-control",
      "cache-tag",
      "vary",
      "age",
      "last-modified",
      "access-control-allow-origin",
      "access-control-allow-credentials",
      "access-control-expose-headers",
      "timing-allow-origin",
    ];
    for (const name of keepHeaders) {
      const value = headers.get(name);
      if (value !== null) headers304.set(name, value);
    }
    return new Response(null, { status: 304, headers: headers304 });
  }

  if (bodyBuffer !== null) {
    return new Response(method === "HEAD" ? null : bodyBuffer, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }

  return new Response(method === "HEAD" ? null : response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

// ── 2. Cache-Safe CORS for Public Embeds & Cross-Origin Data APIs ───────────

export type CorsApiCacheOptions = {
  /**
   * - `"*"` (default): Public embed/data API — emits `Access-Control-Allow-Origin: *`
   *   and **omits `Vary: Origin`** so every calling site shares ONE edge cache entry.
   * - `readonly string[]`: Explicit origin allowlist — reflects only matched origins
   *   and appends `Vary: Origin`.
   */
  origins?: "*" | readonly string[];
  /** Allowed HTTP methods for preflight. Defaults to `["GET", "HEAD", "OPTIONS"]`. */
  allowMethods?: readonly string[];
  /** Allowed request headers for preflight. Defaults to `["Accept", "Content-Type", "If-None-Match", "Authorization"]`. */
  allowHeaders?: readonly string[];
  /** Headers readable by browser JS clients. Defaults to `["ETag", "Age", "X-D1-Bookmark"]`. */
  exposeHeaders?: readonly string[];
  /** Allow credentials (only honored when `origins` is an explicit allowlist, never `"*"`). */
  allowCredentials?: boolean;
  /** Preflight `Access-Control-Max-Age` in seconds. Defaults to `86_400` (24h). */
  maxAgeSec?: number;
  /** Enable automatic `ETag` + `304 Not Modified` handling. Defaults to `true`. */
  conditionalEtag?: boolean;
};

function appendVaryOrigin(headers: Headers): void {
  const existing = (headers.get("vary") ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (!existing.some((v) => v.toLowerCase() === "origin")) {
    existing.push("Origin");
  }
  headers.set("vary", existing.join(", "));
}

/**
 * Wrap any Remix 3 Data API handler with edge-cache-safe CORS and automatic
 * `ETag` / `304 Not Modified` support so static HTML frontends, partner
 * websites, and external services can consume your APIs efficiently.
 */
export function withCorsApiCache<TContext extends { request: Request }>(
  handler: (context: TContext) => Response | Promise<Response>,
  options?: CorsApiCacheOptions
): (context: TContext) => Promise<Response> {
  const origins = options?.origins ?? "*";
  const allowMethods = (
    options?.allowMethods ?? ["GET", "HEAD", "OPTIONS"]
  ).join(", ");
  const allowHeaders = (
    options?.allowHeaders ?? [
      "Accept",
      "Content-Type",
      "If-None-Match",
      "Authorization",
    ]
  ).join(", ");
  const exposeHeaders = (
    options?.exposeHeaders ?? ["ETag", "Age", "X-D1-Bookmark"]
  ).join(", ");
  const maxAgeSec = Math.max(0, Math.floor(options?.maxAgeSec ?? 86_400));

  const applyCorsHeaders = (request: Request, headers: Headers): boolean => {
    const reqOrigin = request.headers.get("origin");
    if (origins === "*") {
      headers.set("access-control-allow-origin", "*");
      if (exposeHeaders) {
        headers.set("access-control-expose-headers", exposeHeaders);
      }
      return true;
    }

    appendVaryOrigin(headers);
    if (!reqOrigin) return true;

    const allowed = origins.includes(reqOrigin);
    if (!allowed) return false;

    headers.set("access-control-allow-origin", reqOrigin);
    if (options?.allowCredentials) {
      headers.set("access-control-allow-credentials", "true");
    }
    if (exposeHeaders) {
      headers.set("access-control-expose-headers", exposeHeaders);
    }
    return true;
  };

  return async (context: TContext): Promise<Response> => {
    const { request } = context;

    if (request.method.toUpperCase() === "OPTIONS") {
      const headers = new Headers({
        "access-control-allow-methods": allowMethods,
        "access-control-allow-headers": allowHeaders,
        "access-control-max-age": String(maxAgeSec),
        "cache-control": `public, max-age=${maxAgeSec}`,
      });
      const ok = applyCorsHeaders(request, headers);
      return new Response(null, { status: ok ? 204 : 403, headers });
    }

    const raw = await handler(context);
    const evaluated =
      options?.conditionalEtag !== false
        ? await withConditionalEtag(request, raw)
        : raw;

    const headers = new Headers(evaluated.headers);
    applyCorsHeaders(request, headers);
    return new Response(evaluated.body, {
      status: evaluated.status,
      statusText: evaluated.statusText,
      headers,
    });
  };
}

// ── 3. Sibling Worker Service Binding Client ────────────────────────────────

// workerd reuses cf.cacheKey when following Location, so a cached redirect can
// hit itself indefinitely. Keep the source key on one hop only, even for
// adapters that forward the Request without the second argument.
export function fetchCacheEntrypoint(
  entrypoint: EntrypointFetcher,
  request: Request,
  cacheKey: string
): Response | Promise<Response> {
  const outbound =
    request.redirect === "manual"
      ? request
      : new Request(request, { redirect: "manual" });
  return entrypoint.fetch(outbound, { cf: { cacheKey }, redirect: "manual" });
}

export type ServiceBindingLike = {
  fetch(
    input: Request | string,
    init?: RequestInit & { cf?: Record<string, unknown> }
  ): Promise<Response>;
};

export type ServiceBindingCacheMode =
  | "entrypoint-cache"
  | "caller-tiered"
  | "no-store";

export type ServiceBindingClientOptions = {
  /** Stable, distinct origin for this binding (e.g. `"https://catalog.internal"`). Required for caller-side caching unless each call supplies a unique key. */
  origin?: string;
  /**
   * - `"entrypoint-cache"` (default): Calls the target Worker's `cache.enabled = true`
   *   `WorkerEntrypoint` directly over the Service Binding so Cloudflare's 2-tier
   *   Workers Cache + request collapsing serves hits at 0 ms CPU on the target.
   * - `"caller-tiered"`: Wraps an uncached Service Binding (or `POST` internal API)
   *   with caller-side L1 -> L2 -> R2 `cachedFetch({ strategy: "tiered" })` + 24h `stale-if-error`.
   * - `"no-store"`: Direct uncached Service Binding call (with optional per-request dedupe).
   */
  mode?: ServiceBindingCacheMode;
  /** Default headers sent on every Service Binding call (e.g. `x-caller-service`). */
  headers?: HeadersInit;
  /** Default `cachedFetch` options used in `"caller-tiered"` or `"no-store"` modes. */
  cache?: Omit<
    CachedFetchOptions,
    "strategy" | "fetchImpl" | "body" | "method"
  >;
};

export type ServiceBindingClient = {
  fetch(
    path: string,
    options?: Omit<CachedFetchOptions, "fetchImpl">
  ): Promise<Response>;
  fetchWithMeta(
    path: string,
    options?: Omit<CachedFetchOptions, "fetchImpl">
  ): Promise<CachedFetchResult>;
  json<T>(
    path: string,
    options?: Omit<CachedFetchOptions, "fetchImpl">
  ): Promise<T>;
};

/**
 * Create a clean client for calling a sibling Cloudflare Worker over a zero-hop
 * Service Binding (`env.CATALOG_API`), choosing explicitly between target-side
 * Workers Cache (`entrypoint-cache`) and caller-side tiered caching (`caller-tiered`).
 */
export function createServiceBindingClient(
  binding: ServiceBindingLike,
  defaults?: ServiceBindingClientOptions
): ServiceBindingClient {
  const origin = (defaults?.origin ?? "https://service.internal").replace(
    /\/+$/,
    ""
  );
  const mode: ServiceBindingCacheMode = defaults?.mode ?? "entrypoint-cache";
  const bindingFetch: typeof fetch = (input, init) =>
    binding.fetch(
      input instanceof URL ? input.toString() : input,
      init as RequestInit & { cf?: Record<string, unknown> }
    );

  const resolveUrl = (path: string) =>
    /^https?:\/\//i.test(path) ? path : `${origin}/${path.replace(/^\/+/, "")}`;

  const mergeInit = (
    options?: Omit<CachedFetchOptions, "fetchImpl">
  ): CachedFetchOptions => {
    const headers = new Headers(defaults?.cache?.headers);
    new Headers(defaults?.headers).forEach((value, name) =>
      headers.set(name, value)
    );
    if (options?.headers) {
      for (const [k, v] of new Headers(options.headers).entries()) {
        headers.set(k, v);
      }
    }
    const mergedTags = [
      ...(defaults?.cache?.tags ?? []),
      ...(options?.tags ?? []),
    ];
    const strategy =
      options?.strategy ?? (mode === "caller-tiered" ? "tiered" : "no-store");

    return {
      ...defaults?.cache,
      ...options,
      // The fallback hostname is shared by every anonymous binding. It cannot
      // identify the service across requests or even within one render.
      ...(!defaults?.origin && !options?.key ? { enabled: false } : {}),
      strategy,
      headers,
      ...(mergedTags.length > 0 ? { tags: mergedTags } : {}),
      fetchImpl: bindingFetch,
    };
  };

  const callWithMeta = async (
    path: string,
    options?: Omit<CachedFetchOptions, "fetchImpl">
  ): Promise<CachedFetchResult> => {
    const url = resolveUrl(path);
    const merged = mergeInit(options);
    const result = await cachedFetchWithMeta(url, merged);
    if (mode === "entrypoint-cache" && !options?.strategy) {
      const cfStatus = result.response.headers
        .get("cf-cache-status")
        ?.toUpperCase();
      return {
        ...result,
        cacheStatus: cfStatus === "HIT" ? "CF-EDGE" : result.cacheStatus,
      };
    }
    return result;
  };

  return {
    fetch: async (path, options) =>
      (await callWithMeta(path, options)).response,
    fetchWithMeta: callWithMeta,
    async json<T>(
      path: string,
      options?: Omit<CachedFetchOptions, "fetchImpl">
    ): Promise<T> {
      const headers = new Headers(options?.headers);
      if (!headers.has("accept")) headers.set("accept", "application/json");
      const { response } = await callWithMeta(path, { ...options, headers });
      if (!response.ok) {
        const text = (await response.text().catch(() => "")).slice(0, 200);
        throw new Error(
          `ServiceBindingClient.json failed (${response.status} ${response.statusText}): ${text}`
        );
      }
      return (await response.json()) as T;
    },
  };
}

// ── 4. Cached Workers RPC Methods ───────────────────────────────────────────

export type CachedRpcBindings = {
  execCtx?: ExecutionContextLike | null;
  r2?: R2BucketLike | null;
  sharedCache?: SharedCacheLike | null;
  config?: CacheRuntimeConfig | null;
};

/**
 * Wrap a Cloudflare `WorkerEntrypoint` RPC method in `runWithCacheContext` +
 * Layer 2 `cachedLoader` (`L1 bounded LRU -> L2 caches.default -> L3 R2 data/v1/`).
 *
 * Because custom Workers RPC methods bypass `Workers Cache (cache.enabled)`,
 * this guarantees RPC consumers (sibling Workers) share the exact same data
 * cache and O(1) `revalidateTag()` consistency as HTTP HTML & API routes.
 */
export function createCachedRpcMethod<TArgs extends unknown[], TResult>(
  options: CachedLoaderOptions<TArgs> & {
    /** Resolve runtime bindings from the calling WorkerEntrypoint instance or environment. */
    getBindings: () => CachedRpcBindings;
  },
  fn: (...args: TArgs) => Promise<TResult>
): (...args: TArgs) => Promise<TResult> {
  const loader = cachedLoader(options, fn);
  return (...args: TArgs): Promise<TResult> => {
    const b = options.getBindings();
    return runWithCacheContext(
      {
        execCtx: b.execCtx,
        r2: b.r2,
        sharedCache: b.sharedCache,
        config: b.config,
        isolated: true,
      },
      () => loader(...args)
    );
  };
}

// ── 5. Cross-Service Cache Invalidation Relay & Webhook Verification ────────

export const REVALIDATION_SIGNATURE_HEADER = "x-remix-cache-signature";
export const REVALIDATION_TIMESTAMP_HEADER = "x-remix-cache-timestamp";

export type DownstreamRevalidationTarget =
  | {
      /** Name of the downstream service for reporting. */
      name: string;
      /** External HTTPS webhook URL (signed with HMAC-SHA-256). */
      url: string;
      /** Shared HMAC secret verified by the downstream service. */
      secret: string;
      /** Optional custom headers. */
      headers?: HeadersInit;
    }
  | {
      /** Name of the sibling Cloudflare Worker for reporting. */
      name: string;
      /** Zero-hop Cloudflare Service Binding on the same account. */
      binding: ServiceBindingLike;
      /** Internal path on the sibling Worker (e.g. `"/internal/revalidate"`). */
      path: string;
      /** Optional HMAC secret for defense-in-depth signing even over Service Bindings. */
      secret?: string;
      headers?: HeadersInit;
    };

export type RevalidationWebhookPayload = {
  tags: string[];
  mode: "invalidate" | "purge";
  source?: string;
  emittedAt: number;
};

export type NotifyDownstreamOptions = {
  mode?: "invalidate" | "purge";
  source?: string;
  /** If `false`, schedules fan-out via `ctx.waitUntil` without blocking the caller. Defaults to `true`. */
  awaitDelivery?: boolean;
  execCtx?: ExecutionContextLike | null;
  fetchImpl?: typeof fetch;
};

export type DownstreamNotifyResult = Record<
  string,
  { ok: boolean; status?: number }
>;

/**
 * Fan out tag invalidations to downstream external services (HMAC-SHA-256
 * signed webhooks) and sibling Cloudflare Workers (zero-hop Service Bindings).
 */
export async function notifyDownstreamRevalidation(
  targets: readonly DownstreamRevalidationTarget[],
  tags: string | readonly string[],
  options?: NotifyDownstreamOptions
): Promise<DownstreamNotifyResult> {
  const uniqueTags = [
    ...new Set(
      (typeof tags === "string" ? [tags] : tags)
        .map((t) => t.trim())
        .filter(Boolean)
    ),
  ];
  const results: DownstreamNotifyResult = {};
  if (targets.length === 0 || uniqueTags.length === 0) return results;

  const timestamp = String(Math.floor(Date.now() / 1000));
  const payload: RevalidationWebhookPayload = {
    tags: uniqueTags,
    mode: options?.mode ?? "invalidate",
    ...(options?.source ? { source: options.source } : {}),
    emittedAt: Date.now(),
  };
  const body = JSON.stringify(payload);
  const fetchFn = options?.fetchImpl ?? globalThis.fetch.bind(globalThis);

  const deliver = Promise.all(
    targets.map(async (target) => {
      try {
        const headers = new Headers(target.headers);
        headers.set("content-type", "application/json; charset=utf-8");
        headers.set(REVALIDATION_TIMESTAMP_HEADER, timestamp);
        if (target.secret) {
          const sig = hmacSha256HexSync(target.secret, `${timestamp}.${body}`);
          headers.set(REVALIDATION_SIGNATURE_HEADER, `sha256=${sig}`);
        }

        const res =
          "binding" in target
            ? await target.binding.fetch(
                `https://service.internal/${target.path.replace(/^\/+/, "")}`,
                { method: "POST", headers, body }
              )
            : await fetchFn(target.url, { method: "POST", headers, body });

        void res.body?.cancel();
        results[target.name] = { ok: res.ok, status: res.status };
      } catch {
        results[target.name] = { ok: false };
      }
    })
  );

  if (options?.awaitDelivery === false) {
    scheduleBackground(deliver, options.execCtx);
  } else {
    await deliver;
  }

  return results;
}

function timingSafeEqualString(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

export type VerifyWebhookResult =
  | { ok: true; payload: RevalidationWebhookPayload }
  | { ok: false; reason: string };

/**
 * Verify an inbound cross-service revalidation webhook's HMAC-SHA-256
 * signature and replay timestamp window (default 5 minutes).
 */
export async function verifyRevalidationWebhook(
  request: Request,
  secret: string,
  options?: { maxSkewSec?: number; nowMs?: number }
): Promise<VerifyWebhookResult> {
  if (!secret) return { ok: false, reason: "Missing webhook secret" };
  const sigHeader = request.headers.get(REVALIDATION_SIGNATURE_HEADER) ?? "";
  const tsHeader = request.headers.get(REVALIDATION_TIMESTAMP_HEADER) ?? "";

  if (!sigHeader.startsWith("sha256=") || !tsHeader) {
    return { ok: false, reason: "Missing signature or timestamp header" };
  }

  const tsSec = Number(tsHeader);
  const nowSec = Math.floor((options?.nowMs ?? Date.now()) / 1000);
  const maxSkew = Math.max(10, Math.floor(options?.maxSkewSec ?? 300));
  if (!Number.isFinite(tsSec) || Math.abs(nowSec - tsSec) > maxSkew) {
    return { ok: false, reason: "Timestamp outside replay window" };
  }

  const rawBody = await request.text();
  const expected = `sha256=${hmacSha256HexSync(secret, `${tsHeader}.${rawBody}`)}`;
  if (!timingSafeEqualString(sigHeader, expected)) {
    return { ok: false, reason: "Invalid HMAC signature" };
  }

  try {
    const parsed = JSON.parse(rawBody) as Partial<RevalidationWebhookPayload>;
    if (
      !Array.isArray(parsed.tags) ||
      !parsed.tags.every((t) => typeof t === "string")
    ) {
      return { ok: false, reason: "Invalid tags array" };
    }
    const mode = parsed.mode === "purge" ? "purge" : "invalidate";
    return {
      ok: true,
      payload: {
        tags: parsed.tags,
        mode,
        ...(typeof parsed.source === "string" ? { source: parsed.source } : {}),
        emittedAt:
          typeof parsed.emittedAt === "number" ? parsed.emittedAt : Date.now(),
      },
    };
  } catch {
    return { ok: false, reason: "Malformed JSON payload" };
  }
}
