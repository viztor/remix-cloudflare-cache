/**
 * Fluent Cloudflare Workers + Remix 3 Gateway Helper (`gateway.ts`).
 *
 * Sits cleanly in front of ANY Remix 3 Fetch router (`router.fetch(request)`)
 * to dispatch traffic safely across Cloudflare Workers execution surfaces, with
 * every mechanism (`enabled`, `isolateCache`, `edgeCache`, `tagManifest`, `varyByUnnamedFrame`)
 * independently pluggable and `false`-disable-able.
 */

import {
  resolveDefaultCacheEnv,
  resolveDefaultVersionId,
} from "./cache-version.ts";
import {
  REMIX_CACHE_INTERNAL_API_VERSION_PROP,
  REMIX_CACHE_INTERNAL_COHORT_PROP,
  REMIX_CACHE_INTERNAL_ENV_PROP,
  REMIX_CACHE_INTERNAL_LANE_PROP,
  REMIX_CACHE_INTERNAL_REP_PROP,
  REMIX_CACHE_INTERNAL_SCOPE_IDENTITY_PROP,
  REMIX_CACHE_INTERNAL_SCOPE_PROP,
  REMIX_CACHE_INTERNAL_TARGET_PROP,
  REMIX_CACHE_INTERNAL_VERSION_PROP,
  type RemixRepresentationKind,
} from "./cloudflare-entrypoints.ts";
import {
  runWithCacheContext,
  type TagManifestRuntimeOptions,
} from "./context.ts";
import {
  appendVaryHeader,
  forbidsStorage,
  hasCredentials,
  isComponentRequest,
  stripCdnCacheHeaders,
} from "./http-utils.ts";
import {
  createIsolateCacheController,
  type IsolateCacheInput,
} from "./isolate-cache.ts";
import { fetchCacheEntrypoint } from "./platform-interop.ts";
import {
  DEFAULT_PRERENDER_PREFIX,
  isInternalPrerenderPath,
} from "./prerender-paths.ts";
import {
  assetDirectories,
  matchesSnapshot,
  type StaticDeliveryOptions,
} from "./static-delivery.ts";
import type {
  AssetFetcherLike,
  CacheRuntimeConfig,
  EdgeInvalidatorMap,
  ExecutionContextLike,
  R2BucketLike,
  VerifiedScopeIdentity,
} from "./types.ts";
import { canonicalizePathname, canonicalizeQuery } from "./url-match.ts";

export type EntrypointFetcher = {
  fetch(
    request: Request,
    init?: { cf?: { cacheKey?: string }; redirect?: "manual" }
  ): Promise<Response> | Response;
};

export type GatewayRouteDecision<TProps> =
  | {
      kind: "html";
      /** False always runs in place; true keeps the cached call even for a listed snapshot. */
      edgeCache?: boolean;
      props: TProps;
      cacheKey: string;
      /** Optional canonical URL passed as `cf.cacheKey` without mutating `request.url`. */
      canonicalCacheUrl?: string;
      /** Representation discriminant (`"html" | "frame" | "data"`) folded into `ctx.props`. */
      representation?: RemixRepresentationKind;
      /** Optional Remix `<Frame name="...">` target (`X-Remix-Target`) folded into `ctx.props`. */
      target?: string | null;
      /** Verified cohort token (for `scope: "segment"`) folded into `ctx.props`. */
      cohort?: string;
      /**
       * Gateway-verified per-user or per-tenant scope (`storage: "scoped-edge"`)
       * folded into `ctx.props` for Tiered Cache + request coalescing with `$0`
       * Cookie-Epoch / DO-Epoch invalidation.
       */
      verifiedScope?: VerifiedScopeIdentity;
      /** Force `Cache-Control: private` + `Vary: Cookie` and strip `CDN-Cache-Control`/`Cache-Tag` on the response back to browsers. */
      privateOutward?: boolean;
      /** When `true`, outward private header uses strict `private, no-cache, no-store, must-revalidate` (default for authenticated `scoped-edge`). */
      privateOutwardNoStore?: boolean;
      privateBrowserMaxAgeSec?: number;
      /** Strip `Cookie` / `Authorization` headers before calling `EdgeCache` (auto-enabled for `cohort` / `verifiedScope` routes). */
      stripAuthHeaders?: boolean;
    }
  | {
      kind: "api";
      /** False runs fallbackApi in the gateway without a cached loopback. */
      edgeCache?: boolean;
      props: TProps;
      cacheKey: string;
      /** Optional canonical URL passed as `cf.cacheKey` without mutating `request.url`. */
      canonicalCacheUrl?: string;
      /** Explicit API schema version folded into `ctx.props` (omits UI `versionId` so APIs survive UI deploys). */
      apiVersion?: string;
      /** Logical API route ID for per-interface EdgeCache isolation. */
      routeId?: string;
      /** Optional per-route interface version override (supersedes `apiVersion`). */
      version?: string;
      /** Verified cohort token (for `scope: "segment"`) folded into `ctx.props`. */
      cohort?: string;
      /** Gateway-verified per-user or per-tenant scope (`storage: "scoped-edge"`) folded into `ctx.props`. */
      verifiedScope?: VerifiedScopeIdentity;
      /** Force `Cache-Control: private` + `Vary: Cookie` and strip `CDN-Cache-Control`/`Cache-Tag` on the response back to browsers. */
      privateOutward?: boolean;
      /** When `true`, outward private header uses strict `private, no-cache, no-store, must-revalidate`. */
      privateOutwardNoStore?: boolean;
      privateBrowserMaxAgeSec?: number;
      /** Strip `Cookie` / `Authorization` headers before calling `EdgeCache` (auto-enabled for `cohort` / `verifiedScope` routes). */
      stripAuthHeaders?: boolean;
    }
  | {
      kind: "private";
      /**
       * Optional newly minted signed Cookie-Epoch `Set-Cookie` header attached
       * when an authenticated user bypassed `scoped-edge` due to a missing or
       * expired epoch cookie (prevents stale static `"0"` downgrade).
       */
      mintEpochSetCookie?: string;
    };

export type GatewayOptions<TEnv, TProps> = {
  /** Master kill-switch (`false` bypasses gateway L1 and `EdgeCache`, executing fallback handlers directly with `private, no-store`). Defaults to `true`. */
  enabled?: boolean;
  /** Namespace & cache origin defaults (e.g. `{ namespace: "myapp", cacheOrigin: "..." }`). */
  config?: CacheRuntimeConfig;
  /** Internal prerender asset prefix shielded with 404 on external requests. Defaults to `"/__prerender"`. */
  prerenderPrefix?: string;
  /** Exact gateway documents and asset-first directories. Applied after early redirects. */
  staticDelivery?: StaticDeliveryOptions;
  /** Resolve the binding used by fallbackHtml. Without it automatic snapshot dispatch stays off. */
  getAssets?: (env: TEnv) => AssetFetcherLike | null | undefined;
  /** Optional early redirect or fast-response hook executed before classification. */
  earlyResponse?: (
    request: Request,
    env: TEnv
  ) => Response | null | Promise<Response | null>;
  /** Classify request into `"html"`, `"api"`, or `"private"`. */
  classify: (request: Request, env: TEnv) => GatewayRouteDecision<TProps>;
  /**
   * Extract the current Worker deploy version ID (`env.CF_VERSION_METADATA?.id`).
   * Automatically folded into `ctx.props.__remixCacheVersion` on `"html"` / UI
   * calls (and omitted on `"api"` calls) so HTML auto-rotates on every deploy
   * even with `crossVersionCache: true` while public APIs stay warm across deploys.
   */
  getVersionId?: (env: TEnv) => string | null | undefined;
  /**
   * Extract the cache environment partition (e.g. `"preview"` vs `"production"`).
   * Defaults to reading `env.REMIX_CACHE_ENV` when present.
   */
  getCacheEnv?: (env: TEnv) => string | null | undefined;
  /**
   * Enable/disable `ctx.exports.EdgeCache` loopback dispatch (`false` runs
   * `fallbackHtml` / `fallbackApi` in-place in 1x billing mode). Defaults to `true`.
   */
  edgeCache?: boolean;
  /** Resolve the cached HTML / UI `WorkerEntrypoint` fetcher (`ctx.exports.EdgeCache({ props })`), or null in local fallback. */
  resolveHtmlEntrypoint?: (
    ctx: ExecutionContextLike,
    props: TProps
  ) => EntrypointFetcher | null;
  /** Resolve the cached Public API `WorkerEntrypoint` fetcher (`ctx.exports.EdgeCache({ props })`), or null in local fallback. */
  resolveApiEntrypoint?: (
    ctx: ExecutionContextLike,
    props: TProps
  ) => EntrypointFetcher | null;
  /** Resolve RPC edge invalidators exposed to `revalidateTag()` inside private mutations & loaders. */
  resolveEdgeInvalidators?: (ctx: ExecutionContextLike) => EdgeInvalidatorMap;
  /** Extract the shared R2 cache bucket from Worker `env` (or pass `false` via `tagManifest` to disable tag checks). */
  getBucket?: (env: TEnv) => R2BucketLike | null | undefined;
  /** Toggle tag-manifest checks & writes (`false` disables tag-manifest I/O). Defaults to `true`. */
  tagManifest?: boolean | TagManifestRuntimeOptions;
  /** Fallback handler when HTML entrypoint binding is absent or `edgeCache: false`. */
  fallbackHtml: (
    request: Request,
    props: TProps,
    env: TEnv,
    ctx: ExecutionContextLike
  ) => Promise<Response>;
  /** Fallback handler when Public API entrypoint binding is absent or `edgeCache: false`. */
  fallbackApi: (
    request: Request,
    props: TProps,
    env: TEnv,
    ctx: ExecutionContextLike
  ) => Promise<Response>;
  /** Uncached private / authenticated / mutation handler (runs inside `runWithCacheContext`). */
  handlePrivate: (
    request: Request,
    env: TEnv,
    ctx: ExecutionContextLike
  ) => Promise<Response>;
  /** Optional centralized error handler. */
  onError?: (request: Request, error: unknown) => Response;
  /**
   * When `true` (default, fail-closed), unnamed `X-Remix-Frame: true` requests
   * (without `X-Remix-Target`) are separated into the `"frame"` representation
   * bucket. Set to `false` to share `"html"` for unnamed `frames.top` soft navigations.
   */
  varyByUnnamedFrame?: boolean;
  /**
   * Optional per-isolate micro-cache & singleflight coalescer placed ahead of
   * `ctx.exports.EdgeCache` loopback calls (`true`, `false`, `IsolateCacheOptions`,
   * or a custom `L1CacheAdapter`) so hot isolate hits and burst followers pay 1x
   * Worker request billing instead of 2x.
   */
  isolateCache?: IsolateCacheInput;
};

export type DetectRemixRepresentationOptions = {
  /**
   * When `true` (default, fail-closed), unnamed `X-Remix-Frame` requests
   * without `X-Remix-Target` map to `"frame"`.
   */
  varyByUnnamedFrame?: boolean;
};

/**
 * Detect the Remix representation kind (`"html" | "frame" | "data"`) from a
 * request so Workers Caching never collides HTML documents with Remix Single
 * Fetch `.data` payloads or `<Frame>` fragments.
 */
export function detectRemixRepresentation(
  request: Request,
  options?: DetectRemixRepresentationOptions
): RemixRepresentationKind {
  const pathname = new URL(request.url).pathname;
  if (pathname.endsWith(".data")) return "data";
  if (isComponentRequest(request.headers)) return "frame";
  if (request.headers.has("x-remix-frame")) {
    const varyByUnnamedFrame = options?.varyByUnnamedFrame ?? true;
    if (varyByUnnamedFrame || Boolean(readRemixFrameTarget(request))) {
      return "frame";
    }
  }
  return "html";
}

/**
 * Build a canonical cache URL for `cf.cacheKey` without mutating `request.url`:
 * normalizes pathname, strips tracking parameters, and sorts remaining query keys.
 */
export function buildCanonicalCacheUrl(
  request: Request,
  options?: {
    canonicalPath?: string;
    canonicalQuery?: string;
  }
): string {
  const url = new URL(request.url);
  const path = options?.canonicalPath ?? canonicalizePathname(url.pathname);
  const query =
    options?.canonicalQuery !== undefined
      ? options.canonicalQuery
      : canonicalizeQuery(url.searchParams, {
          mode: "all",
          stripTracking: true,
        });
  return `${url.origin}${path}${query ? `?${query}` : ""}`;
}

/**
 * Read the Remix 3 named-frame target (`X-Remix-Target`) from a request, or
 * `null` for top-frame / unnamed requests.
 */
export function readRemixFrameTarget(request: Request): string | null {
  const raw = request.headers.get("x-remix-target")?.trim();
  if (!raw) return null;
  return raw.slice(0, 128);
}

/**
 * Clone an incoming `Request` with auth/session headers (`Cookie`,
 * `Authorization`, `Proxy-Authorization`, `CF-Access-JWT-Assertion`), `Range`,
 * and `X-Remix-Top-Frame-Src` stripped before entering shared `EdgeCache`.
 */
export function stripAuthHeadersForSharedEdge(
  request: Request,
  options?: { stripUnnamedFrame?: boolean }
): Request {
  const headers = new Headers(request.headers);
  headers.delete("cookie");
  headers.delete("authorization");
  headers.delete("proxy-authorization");
  headers.delete("cf-access-jwt-assertion");
  headers.delete("range");
  headers.delete("x-remix-top-frame-src");
  if (options?.stripUnnamedFrame && !readRemixFrameTarget(request)) {
    headers.delete("x-remix-frame");
  }
  return new Request(request.url, {
    method: request.method,
    headers,
  });
}

function stripTransientHeadersForEdge(
  request: Request,
  stripUnnamedFrame = false
): Request {
  const shouldDropUnnamedFrame =
    stripUnnamedFrame &&
    request.headers.has("x-remix-frame") &&
    !readRemixFrameTarget(request);
  if (
    !request.headers.has("range") &&
    !request.headers.has("x-remix-top-frame-src") &&
    !shouldDropUnnamedFrame
  ) {
    return request;
  }
  const headers = new Headers(request.headers);
  headers.delete("range");
  headers.delete("x-remix-top-frame-src");
  if (shouldDropUnnamedFrame) {
    headers.delete("x-remix-frame");
  }
  return new Request(request.url, {
    method: request.method,
    headers,
  });
}

function stampPrivateOutwardResponse(
  response: Response,
  privateBrowserMaxAgeSec = 0,
  strictNoStore = false,
  html = false
): Response {
  const headers = new Headers(response.headers);
  if (
    strictNoStore ||
    response.status >= 500 ||
    forbidsStorage(headers, true)
  ) {
    headers.set(
      "cache-control",
      "private, no-cache, no-store, must-revalidate"
    );
  } else {
    const maxAge = Math.max(0, Math.floor(privateBrowserMaxAgeSec));
    headers.set(
      "cache-control",
      maxAge > 0
        ? `private, max-age=${maxAge}`
        : "private, max-age=0, must-revalidate"
    );
  }
  stripCdnCacheHeaders(headers);
  appendVaryHeader(headers, "Cookie", "Authorization");
  if (html) varyByRepresentation(headers);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

// The internal Worker key includes the representation and target; a browser
// or downstream CDN only has the URL and Vary, including on the document.
function varyByRepresentation(headers: Headers): void {
  appendVaryHeader(headers, "X-Remix-Frame", "X-Remix-Target", "Accept", "RSC");
}

/** Mark a response strictly private and uncacheable by browsers and edge caches. */
export function stampPrivateNoStore(response: Response): Response {
  const headers = new Headers(response.headers);
  headers.set("cache-control", "private, no-store");
  stripCdnCacheHeaders(headers);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/** Add `Host` to `Vary` when bypassing Workers Cache in local fallback mode. */
export function withVaryHost(response: Response): Response {
  const headers = new Headers(response.headers);
  appendVaryHeader(headers, "Host");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/**
 * Create a Cloudflare Workers `fetch(request, env, ctx)` gateway handler that
 * cleanly dispatches HTML, Public API, Shared Cohort, and Private/Mutation
 * traffic in front of any Remix 3 router.
 */
export function createCloudflareRemixGateway<TEnv, TProps>(
  options: GatewayOptions<TEnv, TProps>
): (
  request: Request,
  env: TEnv,
  ctx: ExecutionContextLike
) => Promise<Response> {
  const gatewayEnabled = options.enabled !== false;
  const edgeCacheEnabled = gatewayEnabled && options.edgeCache !== false;
  const prefix = options.prerenderPrefix ?? DEFAULT_PRERENDER_PREFIX;
  const delivery = options.staticDelivery;
  const directories = assetDirectories(delivery?.assetOnlyPrefixes);
  const isolateCacheController = gatewayEnabled
    ? createIsolateCacheController(options.isolateCache)
    : null;

  return async (
    request: Request,
    env: TEnv,
    ctx: ExecutionContextLike
  ): Promise<Response> => {
    try {
      const url = new URL(request.url);
      if (isInternalPrerenderPath(url.pathname, prefix)) {
        return stampPrivateNoStore(new Response("Not Found", { status: 404 }));
      }

      if (options.earlyResponse) {
        const early = await options.earlyResponse(request, env);
        if (early) return early;
      }

      if (
        directories.length &&
        (request.method === "GET" || request.method === "HEAD") &&
        directories.some((dir) => url.pathname.startsWith(dir))
      ) {
        return stampPrivateNoStore(new Response(null, { status: 404 }));
      }

      const decision = options.classify(request, env);

      if (!gatewayEnabled && decision.kind === "private") {
        return stampPrivateNoStore(
          await runWithCacheContext(
            {
              execCtx: ctx,
              runtimeEnv: env,
              r2: false,
              sharedCache: false,
              tagManifest: false,
              valueCacheDisabled: true,
              config: options.config,
              isolated: true,
            },
            () => options.handlePrivate(request, env, ctx)
          )
        );
      }

      const rawCacheEnv = (options.getCacheEnv ?? resolveDefaultCacheEnv)(env);
      const cacheEnv = rawCacheEnv?.trim() || null;

      if (decision.kind === "html") {
        const versionId =
          options.getVersionId?.(env) ?? resolveDefaultVersionId(env) ?? "dev";
        const varyByUnnamedFrame = options.varyByUnnamedFrame ?? true;
        const rep =
          decision.representation ??
          detectRemixRepresentation(request, { varyByUnnamedFrame });
        const target =
          decision.target !== undefined
            ? decision.target
            : readRemixFrameTarget(request);
        const stripUnnamedFrame =
          !varyByUnnamedFrame && !target && rep === "html";
        const lane = decision.verifiedScope
          ? rep === "frame"
            ? "frame-private"
            : "priv"
          : decision.cohort
            ? rep === "frame"
              ? "frame-public"
              : "seg"
            : rep === "frame"
              ? "frame-public"
              : "ui";
        const enrichedProps = {
          ...(decision.props as Record<string, unknown>),
          [REMIX_CACHE_INTERNAL_LANE_PROP]: lane,
          [REMIX_CACHE_INTERNAL_REP_PROP]: rep,
          ...(target ? { [REMIX_CACHE_INTERNAL_TARGET_PROP]: target } : {}),
          ...(cacheEnv ? { [REMIX_CACHE_INTERNAL_ENV_PROP]: cacheEnv } : {}),
          ...(versionId
            ? { [REMIX_CACHE_INTERNAL_VERSION_PROP]: versionId }
            : {}),
          ...(decision.cohort
            ? { [REMIX_CACHE_INTERNAL_COHORT_PROP]: decision.cohort }
            : {}),
          ...(decision.verifiedScope
            ? {
                [REMIX_CACHE_INTERNAL_SCOPE_PROP]:
                  decision.verifiedScope.scopeKey,
                [REMIX_CACHE_INTERNAL_SCOPE_IDENTITY_PROP]:
                  decision.verifiedScope,
              }
            : {}),
        } as TProps;

        const needsStripAuth =
          decision.stripAuthHeaders ||
          Boolean(decision.cohort) ||
          Boolean(decision.verifiedScope);
        const outboundReq = needsStripAuth
          ? stripAuthHeadersForSharedEdge(request, { stripUnnamedFrame })
          : stripTransientHeadersForEdge(request, stripUnnamedFrame);
        const edgeCacheKey = decision.canonicalCacheUrl ?? decision.cacheKey;

        const isPrivateHtmlOutward =
          Boolean(decision.privateOutward) ||
          Boolean(decision.cohort) ||
          Boolean(decision.verifiedScope);
        const inPlaceSnapshot =
          edgeCacheEnabled &&
          decision.edgeCache === undefined &&
          delivery?.prerenderPaths?.has(url.pathname) &&
          !isPrivateHtmlOutward &&
          rep === "html" &&
          !target &&
          (request.method === "GET" || request.method === "HEAD") &&
          !request.headers.has("range") &&
          !hasCredentials(outboundReq.headers) &&
          matchesSnapshot(url, request.headers, delivery.trackingParams) &&
          Boolean(options.getAssets?.(env));
        const entrypoint =
          edgeCacheEnabled && decision.edgeCache !== false && !inPlaceSnapshot
            ? (options.resolveHtmlEntrypoint?.(ctx, enrichedProps) ?? null)
            : null;
        const invokeUpstream = async () =>
          entrypoint
            ? await fetchCacheEntrypoint(entrypoint, outboundReq, edgeCacheKey)
            : withVaryHost(
                await options.fallbackHtml(
                  outboundReq,
                  enrichedProps as TProps,
                  env,
                  ctx
                )
              );

        // Disabling storage must not drop verified props or restore credentials.
        if (!gatewayEnabled) return stampPrivateNoStore(await invokeUpstream());
        const response = isolateCacheController
          ? await isolateCacheController.execute({
              laneKind: "html",
              requestUrl: url,
              incomingRequest: request,
              outboundRequest: outboundReq,
              enrichedProps,
              edgeCacheKey,
              isPrivateOutward: isPrivateHtmlOutward,
              hasScopedPrivateIdentity: Boolean(
                decision.cohort || decision.verifiedScope
              ),
              invokeUpstream,
            })
          : await invokeUpstream();

        if (isPrivateHtmlOutward) {
          return stampPrivateOutwardResponse(
            response,
            decision.privateBrowserMaxAgeSec,
            decision.privateOutwardNoStore ?? Boolean(decision.verifiedScope),
            true
          );
        }
        const outHeaders = new Headers(response.headers);
        varyByRepresentation(outHeaders);
        return new Response(response.body, {
          status: response.status,
          statusText: response.statusText,
          headers: outHeaders,
        });
      }

      if (decision.kind === "api") {
        const apiVer =
          decision.version ??
          decision.apiVersion ??
          options.config?.apiVersion ??
          "v1";
        const lane = decision.verifiedScope
          ? "priv"
          : decision.cohort
            ? "seg"
            : "api";
        const enrichedProps = {
          ...(decision.props as Record<string, unknown>),
          [REMIX_CACHE_INTERNAL_LANE_PROP]: lane,
          [REMIX_CACHE_INTERNAL_API_VERSION_PROP]: apiVer,
          ...(decision.routeId
            ? { [REMIX_CACHE_INTERNAL_TARGET_PROP]: decision.routeId }
            : {}),
          ...(cacheEnv ? { [REMIX_CACHE_INTERNAL_ENV_PROP]: cacheEnv } : {}),
          ...(decision.cohort
            ? { [REMIX_CACHE_INTERNAL_COHORT_PROP]: decision.cohort }
            : {}),
          ...(decision.verifiedScope
            ? {
                [REMIX_CACHE_INTERNAL_SCOPE_PROP]:
                  decision.verifiedScope.scopeKey,
                [REMIX_CACHE_INTERNAL_SCOPE_IDENTITY_PROP]:
                  decision.verifiedScope,
              }
            : {}),
        } as TProps;

        const needsStripAuth =
          decision.stripAuthHeaders ||
          Boolean(decision.cohort) ||
          Boolean(decision.verifiedScope);
        const outboundReq = needsStripAuth
          ? stripAuthHeadersForSharedEdge(request)
          : stripTransientHeadersForEdge(request);
        const edgeCacheKey = decision.canonicalCacheUrl ?? decision.cacheKey;

        const isPrivateApiOutward =
          Boolean(decision.privateOutward) ||
          Boolean(decision.cohort) ||
          Boolean(decision.verifiedScope);
        const entrypoint =
          edgeCacheEnabled && decision.edgeCache !== false
            ? (options.resolveApiEntrypoint?.(ctx, enrichedProps) ?? null)
            : null;
        const invokeUpstream = async () =>
          entrypoint
            ? await fetchCacheEntrypoint(entrypoint, outboundReq, edgeCacheKey)
            : withVaryHost(
                await options.fallbackApi(
                  outboundReq,
                  enrichedProps as TProps,
                  env,
                  ctx
                )
              );

        if (!gatewayEnabled) return stampPrivateNoStore(await invokeUpstream());
        const response = isolateCacheController
          ? await isolateCacheController.execute({
              laneKind: "api",
              requestUrl: url,
              incomingRequest: request,
              outboundRequest: outboundReq,
              enrichedProps,
              edgeCacheKey,
              isPrivateOutward: isPrivateApiOutward,
              hasScopedPrivateIdentity: Boolean(
                decision.cohort || decision.verifiedScope
              ),
              invokeUpstream,
            })
          : await invokeUpstream();

        return isPrivateApiOutward
          ? stampPrivateOutwardResponse(
              response,
              decision.privateBrowserMaxAgeSec,
              decision.privateOutwardNoStore ?? Boolean(decision.verifiedScope)
            )
          : response;
      }

      // Private / authenticated / mutation request: runs IN-PLACE on `default`
      // (1x Worker request charge, never loopback) inside `runWithCacheContext`.
      const r2 = options.getBucket ? (options.getBucket(env) ?? null) : null;
      const rawEdgeInvalidators = edgeCacheEnabled
        ? (options.resolveEdgeInvalidators?.(ctx) ?? {})
        : {};
      const edgeInvalidators = isolateCacheController
        ? isolateCacheController.wrapEdgeInvalidators(rawEdgeInvalidators)
        : rawEdgeInvalidators;
      const response = await runWithCacheContext(
        {
          execCtx: ctx,
          runtimeEnv: env,
          r2,
          buildVersion:
            options.getVersionId?.(env) ?? resolveDefaultVersionId(env),
          tagManifest: options.tagManifest,
          edgeInvalidators,
          config: {
            ...options.config,
            ...(cacheEnv ? { cacheEnv } : {}),
          },
          isolated: true,
        },
        () => options.handlePrivate(request, env, ctx)
      );
      if (decision.mintEpochSetCookie) {
        const headers = new Headers(response.headers);
        headers.set("cache-control", "private, no-store");
        stripCdnCacheHeaders(headers);
        headers.append("set-cookie", decision.mintEpochSetCookie);
        return new Response(response.body, {
          status: response.status,
          statusText: response.statusText,
          headers,
        });
      }
      const existingCc = (
        response.headers.get("cache-control") ?? ""
      ).toLowerCase();
      if (existingCc.includes("private")) {
        const headers = new Headers(response.headers);
        stripCdnCacheHeaders(headers);
        return new Response(response.body, {
          status: response.status,
          statusText: response.statusText,
          headers,
        });
      }
      return stampPrivateNoStore(response);
    } catch (error) {
      if (options.onError) {
        return options.onError(request, error);
      }
      throw error;
    }
  };
}
