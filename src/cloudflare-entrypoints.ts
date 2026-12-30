/**
 * Bundler-agnostic Cloudflare `WorkerEntrypoint` class factory and `ctx.exports`
 * resolver helpers (`cloudflare-entrypoints.ts`).
 *
 * Works with ZERO bundler or compiler plugin — plain standard ESM destructuring
 * exports real `WorkerEntrypoint` subclasses that `workerd`, Alchemy (rolldown),
 * `cf` (Vite), Wrangler (esbuild), `remix/node-tsx`, and TypeScript all understand:
 *
 * ```ts
 * import { WorkerEntrypoint } from "cloudflare:workers";
 * import { createCloudflareEntrypoints } from "remix-cloudflare-cache/cloudflare";
 *
 * // 2-lane default (`default` + `EdgeCache`, with `ctx.props` lane/version/cohort isolation)
 * export const { EdgeCache } = createCloudflareEntrypoints(
 *   WorkerEntrypoint,
 *   { handleHtml, handleData, resolveProps, onError },
 * );
 * ```
 *
 * Also supports optional 3-lane isolation (`pageEntrypoint: "PageCache"`,
 * `dataEntrypoint: "DataCache"`), and enforces a **fail-closed RFC 9111
 * heuristic cache guard** so any `EdgeCache` response lacking an explicit
 * `public` directive (or carrying `Set-Cookie` / `5xx`) is rewritten to
 * `Cache-Control: private, no-store` before Workers Caching can cache it.
 *
 * Note: `WorkerEntrypointBase` is passed by the caller rather than imported
 * from `"cloudflare:workers"` here so `remix-cloudflare-cache` stays 100% runnable in
 * pure Node / Bun tests without Miniflare.
 */

import { DEFAULT_EDGE_CACHE_ENTRYPOINT } from "./cloudflare-config.ts";
import type { EntrypointFetcher } from "./gateway.ts";
import { forbidsStorage, stripCdnCacheHeaders } from "./http-utils.ts";
import type {
  CachePurgeOptionsLike,
  EdgeInvalidatorMap,
  ExecutionContextLike,
  VerifiedScopeIdentity,
  WorkersCacheEntrypointLike,
} from "./types.ts";

/** Internal `ctx.props` keys used by 2-lane `EdgeCache` for native Cloudflare Workers Cache key partitioning. */
export const REMIX_CACHE_INTERNAL_LANE_PROP = "__remixCacheLane";
export const REMIX_CACHE_INTERNAL_VERSION_PROP = "__remixCacheVersion";
export const REMIX_CACHE_INTERNAL_REP_PROP = "__remixCacheRep";
export const REMIX_CACHE_INTERNAL_COHORT_PROP = "__remixCacheCohort";
export const REMIX_CACHE_INTERNAL_API_VERSION_PROP = "__remixCacheApiVersion";
export const REMIX_CACHE_INTERNAL_ENV_PROP = "__remixCacheEnv";
export const REMIX_CACHE_INTERNAL_TARGET_PROP = "__remixCacheTarget";
export const REMIX_CACHE_INTERNAL_SCOPE_PROP = "__remixCacheScope";
export const REMIX_CACHE_INTERNAL_SCOPE_IDENTITY_PROP =
  "__remixCacheScopeIdentity";

const INTERNAL_PROP_KEYS = new Set<string>([
  REMIX_CACHE_INTERNAL_LANE_PROP,
  REMIX_CACHE_INTERNAL_VERSION_PROP,
  REMIX_CACHE_INTERNAL_REP_PROP,
  REMIX_CACHE_INTERNAL_COHORT_PROP,
  REMIX_CACHE_INTERNAL_API_VERSION_PROP,
  REMIX_CACHE_INTERNAL_ENV_PROP,
  REMIX_CACHE_INTERNAL_TARGET_PROP,
  REMIX_CACHE_INTERNAL_SCOPE_PROP,
  REMIX_CACHE_INTERNAL_SCOPE_IDENTITY_PROP,
]);

export type EdgeCacheInternalLane =
  | "ui"
  | "api"
  | "seg"
  | "priv"
  | "frame-public"
  | "frame-private";
export type RemixRepresentationKind = "html" | "frame" | "data";

export type WorkerEntrypointContextLike<TProps = unknown> =
  ExecutionContextLike & {
    readonly props?: TProps;
    readonly cache?: WorkersCacheEntrypointLike;
    readonly exports?: Record<string, unknown>;
  };

export type WorkerEntrypointInstanceLike<TEnv = unknown, TProps = unknown> = {
  readonly env: TEnv;
  readonly ctx: WorkerEntrypointContextLike<TProps>;
  fetch?(request: Request): Response | Promise<Response>;
};

export type WorkerEntrypointConstructorLike = abstract new (
  ...args: any[]
) => object;

export type CloudflareCacheEntrypointClass<TEnv = unknown, TProps = unknown> = {
  new (
    ctx: WorkerEntrypointContextLike<TProps>,
    env: TEnv
  ): WorkerEntrypointInstanceLike<TEnv, TProps> & {
    fetch(request: Request): Promise<Response>;
    purge(options: CachePurgeOptionsLike): Promise<unknown>;
    invalidate(options: CachePurgeOptionsLike): Promise<unknown>;
  };
};

export type EntrypointHandler<TEnv, TProps> = (
  request: Request,
  props: TProps,
  env: TEnv,
  ctx: WorkerEntrypointContextLike<TProps>
) => Promise<Response> | Response;

export type CreateCloudflareEntrypointsOptions<
  TEnv,
  TProps,
  TEdgeName extends string = typeof DEFAULT_EDGE_CACHE_ENTRYPOINT,
  TDataName extends string = string,
> = {
  /**
   * Unified handler for `EdgeCache` when using a custom dispatcher.
   * When omitted, `EdgeCache` automatically routes by `ctx.props.__remixCacheLane`
   * across `handleHtml` (`"ui"`), `handleData`/`handleApi` (`"api"`), and
   * `handleSegment` (`"seg"`).
   */
  handleEdge?: EntrypointHandler<TEnv, TProps>;
  /** Handler for cached public HTML pages & `<Frame>` fragments (`"ui"` lane). */
  handleHtml?: EntrypointHandler<TEnv, TProps>;
  /**
   * Handler for cached public data / API / SVG / sitemap endpoints (`"api"` lane).
   * In 2-lane mode (`dataEntrypoint: null`), dispatched inside `EdgeCache` via
   * `ctx.props.__remixCacheLane = "api"`. In 3-lane mode, mounted on `DataCache`.
   */
  handleData?: EntrypointHandler<TEnv, TProps>;
  /** Backwards-compatible alias for `handleData`. */
  handleApi?: EntrypointHandler<TEnv, TProps>;
  /**
   * Optional handler for shared low-cardinality cohort/segment responses
   * (`"seg"` lane in `EdgeCache`). Falls back to `handleData ?? handleApi ?? handleHtml`.
   */
  handleSegment?: EntrypointHandler<TEnv, TProps>;
  /**
   * Optional dedicated handler for cached `<Frame>` islands (`"frame-public"` /
   * `"frame-private"` lanes in `EdgeCache`). Falls back to `handleHtml ?? handleData`.
   */
  handleFrame?: EntrypointHandler<TEnv, TProps>;
  /**
   * Resolve or normalize `props` from `(request, rawProps, env)` inside each
   * entrypoint invocation. Internal `__remixCache*` partition props are stripped
   * automatically before calling `resolveProps`.
   */
  resolveProps?: (
    request: Request,
    rawProps: Partial<TProps> | undefined,
    env: TEnv
  ) => TProps;
  /** Optional centralized error handler for uncaught errors inside entrypoints. */
  onError?: (request: Request, error: unknown) => Response | Promise<Response>;
  /** Primary cached entrypoint export name (defaults to `"EdgeCache"`). */
  edgeEntrypoint?: TEdgeName;
  /** Backwards-compatible alias for `edgeEntrypoint` (e.g. `"PageCache"`). */
  pageEntrypoint?: TEdgeName;
  /** Backwards-compatible alias for `edgeEntrypoint`. */
  htmlEntrypoint?: TEdgeName;
  /**
   * Optional dedicated data/API entrypoint export name for a 3-lane setup
   * (e.g. `"DataCache"`). Defaults to `null` (2-lane `default` + `EdgeCache`).
   */
  dataEntrypoint?: TDataName | null;
  /** Backwards-compatible alias for `dataEntrypoint`. */
  apiEntrypoint?: TDataName | null;
  /**
   * Require explicit public caching and reject unkeyed `Vary` fields before
   * sharing an edge response. Defaults to `true`.
   */
  failClosedHeaders?: boolean;
  /**
   * Extra `Vary` fields already covered by the edge key. This does not add
   * values to the key. `Origin` is preserved for non-wildcard CORS responses.
   */
  preserveVaryHeaders?: readonly string[];
  /**
   * Optional maximum cacheable response `Content-Length` in bytes on `EdgeCache`.
   * Responses advertising a larger `Content-Length` fail closed to
   * `Cache-Control: private, no-store` so oversized payloads bypass cleanly.
   */
  maxCacheableBytes?: number;
};

/** Strip internal `__remixCache*` partition keys from `ctx.props` before passing to user code. */
export function stripInternalEntrypointProps<TProps>(
  rawProps: unknown
): Partial<TProps> | undefined {
  if (!rawProps || typeof rawProps !== "object") return undefined;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rawProps as Record<string, unknown>)) {
    if (!INTERNAL_PROP_KEYS.has(k)) {
      out[k] = v;
    }
  }
  return out as Partial<TProps>;
}

/** Read the internal EdgeCache lane from `ctx.props`, if present. */
export function readInternalEdgeLane(
  rawProps: unknown
): EdgeCacheInternalLane | null {
  if (!rawProps || typeof rawProps !== "object") return null;
  const lane = (rawProps as Record<string, unknown>)[
    REMIX_CACHE_INTERNAL_LANE_PROP
  ];
  if (
    lane === "ui" ||
    lane === "api" ||
    lane === "seg" ||
    lane === "priv" ||
    lane === "frame-public" ||
    lane === "frame-private"
  ) {
    return lane;
  }
  return null;
}

/** Read the verified hashed cohort token stamped onto `ctx.props` for a `"seg"` lane call. */
export function readInternalEdgeCohort(rawProps: unknown): string | null {
  if (!rawProps || typeof rawProps !== "object") return null;
  const cohort = (rawProps as Record<string, unknown>)[
    REMIX_CACHE_INTERNAL_COHORT_PROP
  ];
  return typeof cohort === "string" && cohort.length > 0 ? cohort : null;
}

/** Read the Remix `<Frame name="...">` target (`X-Remix-Target`) stamped onto `ctx.props`. */
export function readInternalEdgeTarget(rawProps: unknown): string | null {
  if (!rawProps || typeof rawProps !== "object") return null;
  const target = (rawProps as Record<string, unknown>)[
    REMIX_CACHE_INTERNAL_TARGET_PROP
  ];
  return typeof target === "string" && target.trim().length > 0
    ? target.trim()
    : null;
}

/** Read the `REMIX_CACHE_ENV` cache environment partition stamped onto `ctx.props`. */
export function readInternalEdgeEnv(rawProps: unknown): string | null {
  if (!rawProps || typeof rawProps !== "object") return null;
  const env = (rawProps as Record<string, unknown>)[
    REMIX_CACHE_INTERNAL_ENV_PROP
  ];
  return typeof env === "string" && env.trim().length > 0 ? env.trim() : null;
}

/** Read the gateway-verified caller scope identity stamped onto `ctx.props` for `scoped-edge` / private `<Frame>` calls. */
export function readInternalVerifiedScope(
  rawProps: unknown
): VerifiedScopeIdentity | null {
  if (!rawProps || typeof rawProps !== "object") return null;
  const raw = (rawProps as Record<string, unknown>)[
    REMIX_CACHE_INTERNAL_SCOPE_IDENTITY_PROP
  ] as Partial<VerifiedScopeIdentity> | undefined;
  if (
    !raw ||
    typeof raw !== "object" ||
    (raw.scope !== "user" &&
      raw.scope !== "tenant" &&
      raw.scope !== "segment") ||
    typeof raw.id !== "string" ||
    !raw.id ||
    typeof raw.scopeKey !== "string" ||
    !raw.scopeKey
  ) {
    return null;
  }
  return {
    scope: raw.scope,
    id: raw.id,
    epoch: typeof raw.epoch === "string" ? raw.epoch : "0",
    scopeKey: raw.scopeKey,
    ...(typeof raw.channel === "string" && raw.channel
      ? { channel: raw.channel }
      : {}),
    ...(typeof raw.edgeTag === "string" && raw.edgeTag
      ? { edgeTag: raw.edgeTag }
      : {}),
  };
}

function hasExplicitPublicDirective(headerValue: string | null): boolean {
  if (!headerValue) return false;
  const lower = headerValue.toLowerCase();
  if (lower.includes("private") || lower.includes("no-store")) return false;
  return /(?:^|[\s,])public(?:$|[\s,=;])/.test(lower);
}

export type EdgeHeaderGuardOptions = {
  /** Extra `Vary` fields covered by the edge key. Unrecognized fields disable sharing. */
  preserveVaryHeaders?: readonly string[];
  /** Optional max `Content-Length` in bytes eligible for `EdgeCache`. */
  maxCacheableBytes?: number;
};

function scrubEdgeVaryHeader(
  headers: Headers,
  preserveVaryHeaders?: readonly string[]
): boolean {
  const rawVary = headers.get("vary");
  if (!rawVary) return true;

  const allowed = new Set<string>();
  const acao = headers.get("access-control-allow-origin")?.trim();
  // Preserve `Vary: Origin` ONLY for multi-origin CORS responses (non-`*`) so
  // browsers never receive another origin's `Access-Control-Allow-Origin`.
  if (acao && acao !== "*") {
    allowed.add("origin");
  }
  if (preserveVaryHeaders) {
    for (const item of preserveVaryHeaders) {
      const clean = item.trim().toLowerCase();
      if (clean && clean !== "*") allowed.add(clean);
    }
  }

  const kept: string[] = [];
  const seen = new Set<string>();
  let shareable = true;
  for (const part of rawVary.split(",")) {
    const trimmed = part.trim();
    const lower = trimmed.toLowerCase();
    if (!lower || seen.has(lower)) continue;
    if (!allowed.has(lower)) {
      // An unkeyed variant cannot become shareable just because we scrubbed
      // its name. This applies to in-flight followers as well as edge hits.
      if (lower !== "host") shareable = false;
      continue;
    }
    seen.add(lower);
    kept.push(trimmed);
  }

  if (kept.length > 0) {
    headers.set("vary", kept.join(", "));
  } else {
    headers.delete("vary");
  }
  return shareable;
}

/**
 * Fail-closed RFC 9111 heuristic cache guard & smart `Vary` scrubber for
 * `EdgeCache` entrypoints.
 *
 * 1. Neutralizes RFC 9111 heuristic freshness on bare `200` responses: any
 *    response without an explicit `public` directive (or with `Set-Cookie`,
 *    `5xx`, or `Content-Length > maxCacheableBytes`) is rewritten to
 *    `Cache-Control: private, no-store` with `CDN-Cache-Control` stripped.
 * 2. Refuses to share unkeyed variants while preserving explicitly configured
 *    fields and `Vary: Origin` for multi-origin CORS.
 */
export function enforceFailClosedEdgeHeaders(
  response: Response,
  options?: EdgeHeaderGuardOptions
): Response {
  const hasSetCookie = response.headers.has("set-cookie");
  const cc = response.headers.get("cache-control");
  const cdnCc = response.headers.get("cdn-cache-control");
  const cfCdnCc = response.headers.get("cloudflare-cdn-cache-control");

  const contentLengthRaw = response.headers.get("content-length");
  const contentLength =
    contentLengthRaw !== null ? Number(contentLengthRaw) : Number.NaN;
  const exceedsSizeCap =
    options?.maxCacheableBytes !== undefined &&
    Number.isFinite(contentLength) &&
    contentLength > options.maxCacheableBytes;

  const ccLower = (cc ?? "").toLowerCase();
  const explicitPrivate =
    ccLower.includes("private") || ccLower.includes("no-store");
  const explicitlyPublic =
    !hasSetCookie &&
    !exceedsSizeCap &&
    response.status < 500 &&
    !explicitPrivate &&
    (hasExplicitPublicDirective(cfCdnCc) ||
      hasExplicitPublicDirective(cdnCc) ||
      hasExplicitPublicDirective(cc));

  if (explicitlyPublic) {
    if (!response.headers.has("vary") && !forbidsStorage(response.headers)) {
      return response;
    }
    const headers = new Headers(response.headers);
    const shareable = scrubEdgeVaryHeader(
      headers,
      options?.preserveVaryHeaders
    );
    if (!shareable || forbidsStorage(headers)) {
      headers.set("cache-control", "private, no-store");
      stripCdnCacheHeaders(headers);
    }
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }

  const headers = new Headers(response.headers);
  if (
    !explicitPrivate ||
    hasSetCookie ||
    exceedsSizeCap ||
    response.status >= 500
  ) {
    headers.set("cache-control", "private, no-store");
  }
  stripCdnCacheHeaders(headers);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/**
 * Safely resolve a `ctx.exports.<Name>` loopback fetcher, supporting both
 * parameterized Cloudflare `WorkerEntrypoint` factories (`exports.EdgeCache({ props })`)
 * and plain object stubs (`{ fetch }`).
 */
export function resolveEntrypointFetcher<TProps>(
  ctx: unknown,
  exportName: string,
  props: TProps
): EntrypointFetcher | null {
  const exportsMap = (ctx as { exports?: Record<string, unknown> } | null)
    ?.exports;
  const binding = exportsMap?.[exportName];
  if (!binding) return null;
  if (typeof binding === "function") {
    const stub = (binding as (opts: { props: TProps }) => unknown)({ props });
    if (stub && typeof (stub as { fetch?: unknown }).fetch === "function") {
      return stub as EntrypointFetcher;
    }
    return null;
  }
  if (typeof (binding as { fetch?: unknown }).fetch === "function") {
    return binding as EntrypointFetcher;
  }
  return null;
}

/**
 * Safely resolve a `ctx.exports.<Name>` Workers Cache RPC invalidator stub
 * (`.invalidate(...)` / `.purge(...)`), handling both parameterized factories
 * and direct stubs.
 */
export function resolveEdgeInvalidator<TProps = Record<string, never>>(
  ctx: unknown,
  exportName: string,
  defaultProps?: TProps
): WorkersCacheEntrypointLike | null {
  const exportsMap = (ctx as { exports?: Record<string, unknown> } | null)
    ?.exports;
  const binding = exportsMap?.[exportName];
  if (!binding) return null;
  if (
    typeof (binding as WorkersCacheEntrypointLike).invalidate === "function" ||
    typeof (binding as WorkersCacheEntrypointLike).purge === "function"
  ) {
    return binding as WorkersCacheEntrypointLike;
  }
  if (typeof binding === "function") {
    try {
      const stub = (binding as (opts: { props: TProps }) => unknown)({
        props: (defaultProps ?? {}) as TProps,
      }) as WorkersCacheEntrypointLike | null;
      if (
        stub &&
        (typeof stub.invalidate === "function" ||
          typeof stub.purge === "function")
      ) {
        return stub;
      }
    } catch {
      return null;
    }
  }
  return null;
}

export type EntrypointResolverOptions<TProps = Record<string, never>> = {
  /** Primary cached entrypoint name (defaults to `"EdgeCache"`). */
  edgeEntrypoint?: string;
  /** Backwards-compatible alias for `edgeEntrypoint`. */
  pageEntrypoint?: string;
  /** Backwards-compatible alias for `edgeEntrypoint`. */
  htmlEntrypoint?: string;
  /**
   * Optional dedicated data / API cache entrypoint name for 3-lane mode.
   * Defaults to `null` (2-lane `default` + `EdgeCache`, where API/segment traffic
   * dispatches into `EdgeCache` partitioned by `ctx.props.__remixCacheLane`).
   */
  dataEntrypoint?: string | null;
  /** Backwards-compatible alias for `dataEntrypoint`. */
  apiEntrypoint?: string | null;
  /** Default props passed when opening an RPC invalidator handle on a parameterized entrypoint. */
  defaultProps?: TProps;
};

/**
 * Build ready-to-spread `ctx.exports` resolvers (`resolveHtmlEntrypoint`,
 * `resolveApiEntrypoint`, `resolveEdgeInvalidators`) for `createCloudflareRemixGateway`.
 *
 * - In **2-lane mode** (`dataEntrypoint: null`, default): both HTML (`lane: "ui"`)
 *   and API/segment (`lane: "api" | "seg"`) route through `EdgeCache` partitioned
 *   by `ctx.props`, and `resolveEdgeInvalidators` returns `{ edge }` so
 *   `revalidateTag()` sends **1** deduplicated purge call (never 2).
 * - In **3-lane mode** (`dataEntrypoint: "DataCache"`): HTML routes to `pageEntrypoint`
 *   and API routes to `dataEntrypoint`, with `{ html, api }` invalidators.
 */
export function createEntrypointResolvers<TProps = Record<string, never>>(
  options?: EntrypointResolverOptions<TProps>
): {
  resolveHtmlEntrypoint: (
    ctx: ExecutionContextLike,
    props: TProps
  ) => EntrypointFetcher | null;
  resolveApiEntrypoint: (
    ctx: ExecutionContextLike,
    props: TProps
  ) => EntrypointFetcher | null;
  resolveEdgeInvalidators: (ctx: ExecutionContextLike) => EdgeInvalidatorMap;
} {
  const edgeName =
    options?.edgeEntrypoint ??
    options?.pageEntrypoint ??
    options?.htmlEntrypoint ??
    DEFAULT_EDGE_CACHE_ENTRYPOINT;
  const rawDataName =
    options?.dataEntrypoint !== undefined
      ? options.dataEntrypoint
      : options?.apiEntrypoint;
  const dataName =
    rawDataName === undefined || rawDataName === null ? null : rawDataName;

  const stampLane = (
    props: TProps,
    defaultLane: EdgeCacheInternalLane
  ): Record<string, unknown> => {
    const record =
      props && typeof props === "object"
        ? { ...(props as Record<string, unknown>) }
        : {};
    if (record[REMIX_CACHE_INTERNAL_LANE_PROP] === undefined) {
      record[REMIX_CACHE_INTERNAL_LANE_PROP] = defaultLane;
    }
    return record;
  };

  return {
    resolveHtmlEntrypoint: (ctx, props) =>
      resolveEntrypointFetcher(
        ctx,
        edgeName,
        dataName ? props : (stampLane(props, "ui") as TProps)
      ),
    resolveApiEntrypoint: (ctx, props) =>
      dataName
        ? resolveEntrypointFetcher(ctx, dataName, props)
        : resolveEntrypointFetcher(
            ctx,
            edgeName,
            stampLane(props, "api") as TProps
          ),
    resolveEdgeInvalidators: (ctx) =>
      dataName
        ? {
            html: resolveEdgeInvalidator(ctx, edgeName, options?.defaultProps),
            api: resolveEdgeInvalidator(ctx, dataName, options?.defaultProps),
          }
        : {
            edge: resolveEdgeInvalidator(ctx, edgeName, options?.defaultProps),
          },
  };
}

function makeEntrypointSubclass<TEnv, TProps>(
  WorkerEntrypointBase: WorkerEntrypointConstructorLike,
  className: string,
  handler: EntrypointHandler<TEnv, TProps>,
  resolveProps?: (
    request: Request,
    rawProps: Partial<TProps> | undefined,
    env: TEnv
  ) => TProps,
  onError?: (request: Request, error: unknown) => Response | Promise<Response>,
  failClosedHeaders = true,
  guardOptions?: EdgeHeaderGuardOptions
): CloudflareCacheEntrypointClass<TEnv, TProps> {
  const EntrypointClass = class extends WorkerEntrypointBase {
    async fetch(request: Request): Promise<Response> {
      const self = this as unknown as WorkerEntrypointInstanceLike<
        TEnv,
        TProps
      >;
      const ctx = self.ctx;
      const env = self.env;
      const cleanRaw = stripInternalEntrypointProps<TProps>(ctx.props);
      const props = resolveProps
        ? resolveProps(request, cleanRaw, env)
        : ((cleanRaw ?? {}) as TProps);
      let response: Response;
      try {
        response = await handler(request, props, env, ctx);
      } catch (error) {
        if (onError) {
          response = await onError(request, error);
        } else {
          throw error;
        }
      }
      return failClosedHeaders
        ? enforceFailClosedEdgeHeaders(response, guardOptions)
        : response;
    }

    async purge(options: CachePurgeOptionsLike): Promise<unknown> {
      const self = this as unknown as WorkerEntrypointInstanceLike<
        TEnv,
        TProps
      >;
      const cache = self.ctx.cache;
      if (!cache?.purge) return null;
      return await cache.purge(options);
    }

    async invalidate(options: CachePurgeOptionsLike): Promise<unknown> {
      const self = this as unknown as WorkerEntrypointInstanceLike<
        TEnv,
        TProps
      >;
      const cache = self.ctx.cache;
      if (!cache?.invalidate) return null;
      return await cache.invalidate(options);
    }
  };

  Object.defineProperty(EntrypointClass, "name", { value: className });
  return EntrypointClass as unknown as CloudflareCacheEntrypointClass<
    TEnv,
    TProps
  >;
}

/**
 * Create real `WorkerEntrypoint` subclasses (`EdgeCache` by default, or custom
 * 3-lane `{ PageCache, DataCache }`) with `fetch()`, `purge()`, `invalidate()`,
 * and fail-closed RFC 9111 header enforcement built in — zero build plugin required.
 *
 * ```ts
 * export const { EdgeCache } = createCloudflareEntrypoints(
 *   WorkerEntrypoint,
 *   { handleHtml, handleData, resolveProps, onError },
 * );
 * ```
 */
export function createCloudflareEntrypoints<
  TEnv,
  TProps,
  TEdgeName extends string = typeof DEFAULT_EDGE_CACHE_ENTRYPOINT,
  TDataName extends string = string,
>(
  WorkerEntrypointBase: WorkerEntrypointConstructorLike,
  options: CreateCloudflareEntrypointsOptions<
    TEnv,
    TProps,
    TEdgeName,
    TDataName
  >
): Record<TEdgeName, CloudflareCacheEntrypointClass<TEnv, TProps>> &
  Record<TDataName, CloudflareCacheEntrypointClass<TEnv, TProps> | undefined> {
  const edgeName = (options.edgeEntrypoint ??
    options.pageEntrypoint ??
    options.htmlEntrypoint ??
    DEFAULT_EDGE_CACHE_ENTRYPOINT) as TEdgeName;
  const rawDataName =
    options.dataEntrypoint !== undefined
      ? options.dataEntrypoint
      : options.apiEntrypoint;
  const dataName =
    rawDataName === undefined || rawDataName === null
      ? null
      : (rawDataName as TDataName);

  const dataHandler = options.handleData ?? options.handleApi;
  const htmlHandler = options.handleHtml;
  const segmentHandler = options.handleSegment ?? dataHandler ?? htmlHandler;
  const frameHandler = options.handleFrame ?? htmlHandler ?? dataHandler;
  const failClosed = options.failClosedHeaders ?? true;
  const guardOptions: EdgeHeaderGuardOptions | undefined =
    options.preserveVaryHeaders || options.maxCacheableBytes !== undefined
      ? {
          preserveVaryHeaders: options.preserveVaryHeaders,
          maxCacheableBytes: options.maxCacheableBytes,
        }
      : undefined;

  const primaryHandler: EntrypointHandler<TEnv, TProps> =
    options.handleEdge ??
    ((request, props, env, ctx) => {
      const lane = readInternalEdgeLane(ctx.props);
      const rawProps = ctx.props as Record<string, unknown> | undefined;
      const rep = rawProps?.[REMIX_CACHE_INTERNAL_REP_PROP];
      // `"priv"` and `"seg"` lanes are used for both HTML documents/frames and
      // API responses. The HTML gateway always stamps `__remixCacheRep`; API
      // calls do not. Dispatch on that representation so scoped/segment HTML
      // never falls into `handleData`.
      const isHtmlRepresentation =
        rep === "html" || rep === "frame" || rep === "data";
      if (
        (lane === "api" || (lane === "priv" && !isHtmlRepresentation)) &&
        dataHandler
      ) {
        return dataHandler(request, props, env, ctx);
      }
      if (lane === "seg" && !isHtmlRepresentation && segmentHandler) {
        return segmentHandler(request, props, env, ctx);
      }
      if (
        (lane === "frame-public" || lane === "frame-private") &&
        frameHandler
      ) {
        return frameHandler(request, props, env, ctx);
      }
      if (htmlHandler) {
        return htmlHandler(request, props, env, ctx);
      }
      if (dataHandler) {
        return dataHandler(request, props, env, ctx);
      }
      throw new Error(
        `createCloudflareEntrypoints("${edgeName}"): provide handleEdge or handleHtml.`
      );
    });

  const EdgeClass = makeEntrypointSubclass(
    WorkerEntrypointBase,
    edgeName,
    primaryHandler,
    options.resolveProps,
    options.onError,
    failClosed,
    guardOptions
  );

  const result: Record<
    string,
    CloudflareCacheEntrypointClass<TEnv, TProps> | undefined
  > = {
    [edgeName]: EdgeClass,
  };

  if (dataName && dataHandler) {
    result[dataName] = makeEntrypointSubclass(
      WorkerEntrypointBase,
      dataName,
      dataHandler,
      options.resolveProps,
      options.onError,
      failClosed,
      guardOptions
    );
  }

  return result as Record<
    TEdgeName,
    CloudflareCacheEntrypointClass<TEnv, TProps>
  > &
    Record<TDataName, CloudflareCacheEntrypointClass<TEnv, TProps> | undefined>;
}
