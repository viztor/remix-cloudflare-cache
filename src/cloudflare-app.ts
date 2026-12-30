/**
 * High-level Cloudflare Workers + Remix 3 Application Builder & Diagnostics.
 *
 * Collapses the 3-entrypoint Cloudflare Worker boilerplate (`default` gateway,
 * `PageCache` HTML entrypoint, `ApiCache` entrypoint, scoped per-user/tenant
 * cache dispatch, optional `i18n` prefix stripping & 301 canonicalization, and
 * implicit `_rt:` path/layout tags) into a single type-safe call:
 * `createCloudflareRemixApp(...)`.
 *
 * Also provides `createCacheDiagnosticsHandler(...)` — a safe, secret-gated
 * introspection endpoint returning rule match, computed `cacheKey`, implicit
 * tags, effective `EdgePolicy`, and R2/tag-manifest status without ever leaking
 * secrets or raw user identities.
 */

import { buildR2ApiKey, serveApiWithStore } from "./api-store.ts";
import {
  resolveDefaultCacheEnv,
  resolveDefaultVersionId,
} from "./cache-version.ts";
import { DEFAULT_EDGE_CACHE_ENTRYPOINT } from "./cloudflare-config.ts";
import {
  createCloudflareEntrypoints,
  createEntrypointResolvers,
  readInternalEdgeCohort,
  readInternalEdgeEnv,
  readInternalEdgeLane,
  readInternalEdgeTarget,
  readInternalVerifiedScope,
  stripInternalEntrypointProps,
} from "./cloudflare-entrypoints.ts";
import type {
  CloudflareCacheEntrypointClass,
  WorkerEntrypointConstructorLike,
} from "./cloudflare-entrypoints.ts";
import {
  getRequestCacheContext,
  getRotatedEpoch,
  isOriginBypassRequest,
  markOriginBypassRequest,
  noStore,
  runWithCacheContext,
  type TagManifestRuntimeOptions,
} from "./context.ts";
import {
  createEdgeFrameResolver,
  createRouterFrameResolver,
} from "./frame-resolver.ts";
import type {
  EdgeFramePolicy,
  RemixResolveFrameFn,
  ResolvedFrameAuth,
} from "./frame-resolver.ts";
import {
  createCloudflareRemixGateway,
  detectRemixRepresentation,
  readRemixFrameTarget,
  stampPrivateNoStore,
} from "./gateway.ts";
import { buildR2HtmlKey, serveHtmlWithStore } from "./html-store.ts";
import { forbidsStorage } from "./http-utils.ts";
import type { I18nRouter } from "./i18n.ts";
import {
  resolveIsolateCache,
  type IsolateCacheInput,
  type IsolateCacheOptions,
} from "./isolate-cache.ts";
import { hashScopeIdentifier } from "./keying.ts";
import { isL1CacheAdapter, type L1CacheAdapter } from "./l1-lru.ts";
import { DEFAULT_PRERENDER_PREFIX } from "./prerender-paths.ts";
import {
  createRemixCacheMiddleware,
  isRemixFrameRequest,
} from "./remix-middleware.ts";
import type {
  RemixCacheMiddleware,
  RemixCacheMiddlewareOptions,
} from "./remix-middleware.ts";
import { defineCacheRules } from "./rules.ts";
import type {
  CacheRuleDefinition,
  CacheRuleEngine,
  CacheRuleEngineOptions,
  EvaluatedCacheRule,
} from "./rules.ts";
import { buildR2ScopedKey, serveScopedApiWithStore } from "./scoped-store.ts";
import type { StaticDeliveryOptions } from "./static-delivery.ts";
import type {
  AssetFetcherLike,
  CacheRuntimeConfig,
  EdgeInvalidatorMap,
  ExecutionContextLike,
  PrerenderStrategy,
  R2BucketLike,
} from "./types.ts";

export type FetchRouterLike = {
  fetch(request: Request): Promise<Response> | Response;
};

export type CloudflareRemixAppOptions<
  TEnv,
  TProps extends Record<string, string> = Record<string, string>,
> = {
  /** Master kill-switch (`false` disables gateway L1, `EdgeCache`, prerender, response and value caches, and tag-manifest I/O). Defaults to `true`. */
  enabled?: boolean;
  /** Cache namespace, L2 origin, and schema versions. */
  config?: CacheRuntimeConfig;
  /** Declarative cache rule table (first match wins). */
  rules: readonly CacheRuleDefinition<TEnv, TProps>[];
  /** Additional rule engine options (`htmlGeneration`, `apiGeneration`, `scopeHashSecret`, etc.). */
  ruleOptions?: Omit<
    CacheRuleEngineOptions<TEnv, TProps>,
    "i18n" | "implicitPathTags"
  >;
  /** Optional `createI18nRouter(...)` instance (`false` / `null` disables i18n). */
  i18n?: I18nRouter | false | null;
  /** Automatically emit O(1) implicit `_rt:...` path/page/layout tags. Defaults to `true`. */
  implicitPathTags?: boolean;
  /** Enable/disable `ctx.exports.EdgeCache` loopback caching (`false` runs handlers in-place). Defaults to `true`. */
  edgeCache?: boolean;
  /** Enable/disable Tier 1 `/__prerender` `env.ASSETS` static snapshot serving (`false` skips static snapshot reads). Defaults to `true`. */
  staticAssets?: boolean;
  /** Share the exact build inventory with prerender-and-r2 rules and reserve asset-only directories. */
  staticDelivery?: StaticDeliveryOptions;
  /** Enable/disable Tier 2 durable R2 HTML, API, and Scoped stores (`false` skips R2 reads & writes). Defaults to `true`. */
  r2?: boolean;
  /** Enable/disable O(1) tag-manifest evaluation and `_snapshot/manifest.json` compaction (`false` skips tag-manifest I/O). Defaults to `true`. */
  tagManifest?: boolean | TagManifestRuntimeOptions;
  /** Resolve typed variant `props` (e.g. `{ surface, locale }`) for each incoming request. */
  resolveProps: (
    request: Request,
    env: TEnv,
    rawProps?: Partial<TProps>
  ) => TProps;
  /** Primary Remix 3 HTML router (`router.fetch(request)`). */
  htmlRouter: FetchRouterLike;
  /** Optional dedicated Remix 3 `<Frame>` fragment router (falls back to `htmlRouter`). */
  frameRouter?: FetchRouterLike;
  /** Optional lean Remix 3 Data / API / SVG / OG router (falls back to `htmlRouter`). */
  dataRouter?: FetchRouterLike;
  /** Backwards-compatible alias for `dataRouter`. */
  apiRouter?: FetchRouterLike;
  /** Optional private/authenticated router (falls back to `htmlRouter`). */
  privateRouter?: FetchRouterLike;
  /** Optional hook to rewrite/decorate the Request before calling Remix routers. */
  prepareRequest?: (
    request: Request,
    evaluated: EvaluatedCacheRule<TProps>,
    env: TEnv
  ) => Request;
  /** Optional early redirect or fast-response hook executed after i18n canonical redirects. */
  earlyResponse?: (
    request: Request,
    env: TEnv
  ) => Response | null | Promise<Response | null>;
  /** Extract Cloudflare bindings from `env`. */
  getAssets?: (env: TEnv) => AssetFetcherLike | null | undefined;
  getBucket?: (env: TEnv) => R2BucketLike | null | undefined;
  getVersionId?: (env: TEnv) => string | null | undefined;
  /** Optional cache environment partition (defaults to `env.REMIX_CACHE_ENV`). */
  getCacheEnv?: (env: TEnv) => string | null | undefined;
  /** Exported Workers Cache entrypoint class names. Defaults to 2-lane `{ edge: "EdgeCache", data: null }`. */
  entrypoints?: {
    /** Primary cached entrypoint class name (defaults to `"EdgeCache"`). */
    edge?: string;
    /** Alias for `edge` (e.g. `"PageCache"` when configuring 3-lane). */
    page?: string;
    /** Alias for `edge`. */
    html?: string;
    /** Optional dedicated Data / API entrypoint class name for 3-lane (`"DataCache"`). Defaults to `null`. */
    data?: string | null;
    /** Alias for `data`. */
    api?: string | null;
  };
  /** Build Tier 1 prerender variant subdirectory (e.g. `(props) => \`\${props.surface}/\${props.locale}\``). */
  variantPathFor?: (props: TProps) => string;
  /** Internal static asset prerender prefix. Defaults to `"/__prerender"`. */
  prerenderPrefix?: string;
  /** Default for `prerender-and-r2` HTML rules. `"immutable"` (default) checks assets first; `"swr"` prefers R2 and ages the snapshot using the route policy. */
  prerenderStrategy?: PrerenderStrategy;
  /** Fixed build timestamp (Unix ms) for SWR snapshots. Defaults to asset Last-Modified, then CF_VERSION_METADATA.timestamp. */
  prerenderedAtMs?: number;
  /**
   * Optional async epoch resolver for multi-user `scope: "tenant"` caches
   * (e.g. reading a 1–2ms tenant epoch integer from a lightweight SQLite
   * Durable Object). A same-request rotation supersedes this lookup.
   */
  resolveScopedEpoch?: (
    evaluated: EvaluatedCacheRule<TProps>,
    request: Request,
    env: TEnv
  ) => Promise<string | null | undefined> | string | null | undefined;
  /** Optional centralized error handler. */
  onError?: (request: Request, error: unknown) => Response;
  /**
   * When `true` (default, fail-closed), unnamed `X-Remix-Frame: true` requests
   * (without `X-Remix-Target`) are separated into the `"frame"` representation
   * bucket. Set to `false` when full-document soft navigations (`frames.top`,
   * Remix #11941) return the exact same HTML document as a cold GET and can
   * share the `"html"` edge + R2 bucket while named `X-Remix-Target` requests
   * stay strictly isolated.
   */
  varyByUnnamedFrame?: boolean;
  /**
   * Optional per-isolate micro-cache & singleflight coalescer placed inside
   * `default.fetch()` ahead of `ctx.exports.EdgeCache` loopback calls, so hot
   * isolate hits and coalesced burst followers pay 1x Worker request billing
   * instead of 2x. Accepts `true`, `false`, `IsolateCacheOptions`, or a custom
   * `L1CacheAdapter`.
   */
  isolateCache?: IsolateCacheInput;
};

export type AppFrameResolverOptions<TEnv = unknown> = {
  classifyFrame?: (
    frameUrl: URL,
    info: {
      src: string;
      target?: string;
      parentRequest: Request;
      env: TEnv;
    }
  ) => Promise<EdgeFramePolicy> | EdgeFramePolicy;
  resolveAuth?: (
    parentRequest: Request,
    env: TEnv
  ) => Promise<ResolvedFrameAuth | null> | ResolvedFrameAuth | null;
  streamBody?: boolean;
};

export type CloudflareRemixApp<
  TEnv,
  TProps extends Record<string, string> = Record<string, string>,
> = {
  /** Compiled rule engine for direct evaluation or diagnostics. */
  readonly rules: CacheRuleEngine<TEnv, TProps>;
  /** Per-isolate `L1CacheAdapter` instance when `isolateCache` storage is enabled (`null` otherwise). */
  readonly isolateCache: L1CacheAdapter | null;
  /** Gateway `fetch(request, env, ctx)` suitable for `export default { fetch }`. */
  fetch(
    request: Request,
    env: TEnv,
    ctx: ExecutionContextLike
  ): Promise<Response>;
  /** HTML / UI lane handler (`EdgeCache` `"ui"` lane or `PageCache`). */
  handleHtml(
    request: Request,
    env: TEnv,
    ctx: ExecutionContextLike,
    rawProps?: Partial<TProps>
  ): Promise<Response>;
  /** Public Data / API / Segment lane handler (`EdgeCache` `"api" | "seg"` lane or `DataCache`). */
  handleApi(
    request: Request,
    env: TEnv,
    ctx: ExecutionContextLike,
    rawProps?: Partial<TProps>
  ): Promise<Response>;
  /** Alias for `handleApi`. */
  handleData(
    request: Request,
    env: TEnv,
    ctx: ExecutionContextLike,
    rawProps?: Partial<TProps>
  ): Promise<Response>;
  /**
   * Create a Remix 3 `resolveFrame(src, target, context)` resolver backed by
   * this app's `EdgeCache` entrypoint, rules, `versionId`, and `REMIX_CACHE_ENV`
   * so mixed pages stream cached public + authenticated `<Frame>` islands in
   * ONE single HTTP response!
   *
   * Callable either with `(parentRequest, frameOptions?)` inside any Remix 3
   * route handler (automatically reading `env` and `ctx` from the active
   * request context) OR explicitly with `(parentRequest, env, ctx, frameOptions?)`.
   */
  createFrameResolver: {
    (
      parentRequest: Request,
      frameOptions?: AppFrameResolverOptions<TEnv>
    ): RemixResolveFrameFn;
    (
      parentRequest: Request,
      env: TEnv,
      ctx: ExecutionContextLike,
      frameOptions?: AppFrameResolverOptions<TEnv>
    ): RemixResolveFrameFn;
  };
  /**
   * Create a Remix 3 fetch-router middleware ready to mount at index 0 before
   * `render()` (`remix/middleware/render`) — automatically wired to this app's
   * `EdgeCache` entrypoint, `rules`, `versionId`, `REMIX_CACHE_ENV`, and
   * `scopeHashSecret`.
   */
  createCacheMiddleware(
    middlewareOptions?: Partial<
      Omit<RemixCacheMiddlewareOptions<TEnv, TProps>, "edgeEntrypoint">
    >
  ): RemixCacheMiddleware;
  /**
   * Generate real Cloudflare `WorkerEntrypoint` subclasses (`EdgeCache` by
   * default, or `{ PageCache, DataCache }` in 3-lane mode) with `fetch()`,
   * `purge()`, `invalidate()`, and fail-closed RFC 9111 guards wired
   * automatically — zero build plugin required:
   *
   * ```ts
   * import { WorkerEntrypoint } from "cloudflare:workers";
   * export const { EdgeCache } = app.createEntrypoints(WorkerEntrypoint);
   * export default app;
   * ```
   */
  createEntrypoints(WorkerEntrypointBase: WorkerEntrypointConstructorLike): {
    EdgeCache: CloudflareCacheEntrypointClass<TEnv, TProps>;
    PageCache: CloudflareCacheEntrypointClass<TEnv, TProps>;
    DataCache: CloudflareCacheEntrypointClass<TEnv, TProps> | undefined;
    [customName: string]:
      | CloudflareCacheEntrypointClass<TEnv, TProps>
      | undefined;
  };
};

function withFrameNoIndex(response: Response, isFrame: boolean): Response {
  if (!isFrame || response.headers.has("x-robots-tag")) return response;
  const headers = new Headers(response.headers);
  headers.set("x-robots-tag", "noindex");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/**
 * One-shot Cloudflare Workers + Remix 3 multi-layer caching application factory.
 *
 * Wires `defineCacheRules`, optional `createI18nRouter`, `PageCache` HTML store,
 * `ApiCache` store, scoped per-user/tenant R2/Cache API store, and the
 * 3-entrypoint gateway in one cohesive surface.
 */
export function createCloudflareRemixApp<
  TEnv,
  TProps extends Record<string, string> = Record<string, string>,
>(
  options: CloudflareRemixAppOptions<TEnv, TProps>
): CloudflareRemixApp<TEnv, TProps> {
  const edgeExportName =
    options.entrypoints?.edge ??
    options.entrypoints?.page ??
    options.entrypoints?.html ??
    DEFAULT_EDGE_CACHE_ENTRYPOINT;
  const rawDataExportName =
    options.entrypoints?.data !== undefined
      ? options.entrypoints.data
      : options.entrypoints?.api;
  const dataExportName =
    rawDataExportName === undefined || rawDataExportName === null
      ? null
      : rawDataExportName;
  const appEnabled = options.enabled !== false;
  const r2Enabled = appEnabled && options.r2 !== false;
  const staticAssetsEnabled = appEnabled && options.staticAssets !== false;
  const edgeCacheEnabled = appEnabled && options.edgeCache !== false;
  const activeI18n = options.i18n ? options.i18n : null;
  const effectiveTagManifest = appEnabled ? options.tagManifest : false;
  const prerenderPrefix = options.prerenderPrefix ?? DEFAULT_PRERENDER_PREFIX;

  const rules = defineCacheRules<TEnv, TProps>(options.rules, {
    ...options.ruleOptions,
    i18n: activeI18n ?? undefined,
    implicitPathTags: options.implicitPathTags ?? true,
  });

  const resolvers = createEntrypointResolvers<TProps>({
    edgeEntrypoint: edgeExportName,
    dataEntrypoint: dataExportName,
  });
  const resolveEdgeInvalidators = (ctx: unknown): EdgeInvalidatorMap =>
    edgeCacheEnabled
      ? resolvers.resolveEdgeInvalidators(ctx as ExecutionContextLike)
      : {};

  const prepareForRouter = (
    request: Request,
    evaluated: EvaluatedCacheRule<TProps>,
    env: TEnv
  ): Request => {
    const baseReq = activeI18n
      ? activeI18n.stripRouterRequest(request).request
      : request;
    return options.prepareRequest
      ? options.prepareRequest(baseReq, evaluated, env)
      : baseReq;
  };

  // Derive the stable manifest tag after dispatch: changing ctx.props would
  // split SSR frame and browser cache keys for the very same request.
  const readEdgeScope = (source: unknown, env: TEnv) => {
    const identity = readInternalVerifiedScope(source);
    const secret = options.ruleOptions?.scopeHashSecret;
    if (!identity || !secret) return identity;
    const key = hashScopeIdentifier(
      identity.scope,
      identity.id,
      typeof secret === "function" ? secret(env) : secret
    );
    return { ...identity, scopeTag: `scope:${key}` };
  };

  const handleHtml = async (
    request: Request,
    env: TEnv,
    ctx: ExecutionContextLike,
    rawProps?: Partial<TProps>
  ): Promise<Response> => {
    const rawCtxProps = (ctx as { props?: unknown } | undefined)?.props;
    // A gateway invocation can have its own empty ctx.props. In-place calls
    // carry the evaluated lane and verified identity in the explicit props.
    const internalSource = readInternalEdgeLane(rawProps)
      ? rawProps
      : (rawCtxProps ?? rawProps);
    const props = options.resolveProps(
      request,
      env,
      stripInternalEntrypointProps<TProps>(rawProps)
    );
    const cohort = readInternalEdgeCohort(internalSource);
    const verifiedScope = readEdgeScope(internalSource, env);
    const cacheEnv =
      readInternalEdgeEnv(internalSource) ??
      ((options.getCacheEnv ?? resolveDefaultCacheEnv)(env)?.trim() ||
        undefined);
    const frameTarget =
      readInternalEdgeTarget(internalSource) ?? readRemixFrameTarget(request);
    const evaluated = rules.evaluate(request, env, props, {
      preverifiedCohort: cohort,
      preverifiedScope: verifiedScope,
    });
    const bucket = r2Enabled ? (options.getBucket?.(env) ?? null) : null;
    const assets = staticAssetsEnabled
      ? (options.getAssets?.(env) ?? null)
      : null;
    const versionId =
      options.getVersionId?.(env) ?? resolveDefaultVersionId(env);
    const variantPath = options.variantPathFor
      ? options.variantPathFor(props)
      : Object.values(props).filter(Boolean).join("/") || "default";

    const varyByUnnamedFrame = options.varyByUnnamedFrame ?? true;
    const detectedRep = detectRemixRepresentation(request, {
      varyByUnnamedFrame,
    });
    const targetRouter =
      evaluated.kind === "frame" || detectedRep === "frame"
        ? (options.frameRouter ?? options.htmlRouter)
        : options.htmlRouter;

    const rep = evaluated.kind === "frame" ? "frame" : detectedRep;
    const htmlStoreKey =
      rep === "html" && !frameTarget
        ? evaluated.cacheKey
        : `${rep}:${frameTarget ?? "_"}:${evaluated.cacheKey}`;
    const effectiveHtmlTags = verifiedScope?.edgeTag
      ? [...new Set([...evaluated.tags, verifiedScope.edgeTag])]
      : evaluated.tags;

    const edgeInternalPolicy =
      verifiedScope || cohort
        ? { ...evaluated.policy, browser: "public, max-age=0, must-revalidate" }
        : evaluated.policy;

    if (!appEnabled) {
      const res = await runWithCacheContext(
        {
          execCtx: ctx,
          runtimeEnv: env,
          r2: false,
          sharedCache: false,
          tagManifest: false,
          valueCacheDisabled: true,
          config: options.config,
          verifiedScope,
          isolated: true,
        },
        () => {
          const prepared = markOriginBypassRequest(
            prepareForRouter(request, evaluated, env)
          );
          return Promise.resolve(targetRouter.fetch(prepared));
        }
      );
      return stampPrivateNoStore(
        withFrameNoIndex(res, evaluated.kind === "frame" || rep === "frame")
      );
    }

    return runWithCacheContext(
      {
        execCtx: ctx,
        runtimeEnv: env,
        r2: bucket,
        tagManifest: effectiveTagManifest,
        edgeInvalidators: resolveEdgeInvalidators(ctx),
        isOnDemandRevalidate: getRequestCacheContext()?.isOnDemandRevalidate,
        buildVersion: versionId,
        config: { ...options.config, ...(cacheEnv ? { cacheEnv } : {}) },
        verifiedScope,
        isolated: true,
      },
      async () => {
        const res = await serveHtmlWithStore(
          request,
          {
            cacheKey: htmlStoreKey,
            variantPath,
            prerenderPrefix,
            staticDelivery: options.staticDelivery,
            prerenderStrategy:
              evaluated.prerenderStrategy ?? options.prerenderStrategy,
            prerenderedAtMs: options.prerenderedAtMs,
            isPrerenderEligible: () =>
              !verifiedScope &&
              !cohort &&
              rep === "html" &&
              !frameTarget &&
              evaluated.storage === "prerender-and-r2",
            isR2Eligible: () =>
              !verifiedScope &&
              !cohort &&
              (evaluated.storage === "prerender-and-r2" ||
                evaluated.storage === "r2"),
            policyFor: () => edgeInternalPolicy,
            tagsFor: () => effectiveHtmlTags,
            assets: staticAssetsEnabled ? assets : false,
            bucket: r2Enabled ? bucket : false,
            storage: r2Enabled ? bucket : false,
            tagManifest: effectiveTagManifest,
            versionId,
            execCtx: ctx,
          },
          () => {
            const prepared = markOriginBypassRequest(
              prepareForRouter(request, evaluated, env)
            );
            return Promise.resolve(targetRouter.fetch(prepared));
          }
        );
        return withFrameNoIndex(
          res,
          evaluated.kind === "frame" || rep === "frame"
        );
      }
    );
  };

  const handleApi = async (
    request: Request,
    env: TEnv,
    ctx: ExecutionContextLike,
    rawProps?: Partial<TProps>
  ): Promise<Response> => {
    const rawCtxProps = (ctx as { props?: unknown } | undefined)?.props;
    const internalSource = readInternalEdgeLane(rawProps)
      ? rawProps
      : (rawCtxProps ?? rawProps);
    const props = options.resolveProps(
      request,
      env,
      stripInternalEntrypointProps<TProps>(rawProps)
    );
    const cohort = readInternalEdgeCohort(internalSource);
    const verifiedScope = readEdgeScope(internalSource, env);
    const cacheEnv =
      readInternalEdgeEnv(internalSource) ??
      ((options.getCacheEnv ?? resolveDefaultCacheEnv)(env)?.trim() ||
        undefined);
    const evaluated = rules.evaluate(request, env, props, {
      preverifiedCohort: cohort,
      preverifiedScope: verifiedScope,
    });
    const effectiveCacheKey = evaluated.cacheKey;
    const effectiveTags = [
      ...new Set([
        ...evaluated.tags,
        ...(cohort ? [`scope:${cohort}`] : []),
        ...(verifiedScope?.edgeTag ? [verifiedScope.edgeTag] : []),
      ]),
    ];
    const bucket = r2Enabled ? (options.getBucket?.(env) ?? null) : null;
    const router =
      options.dataRouter ?? options.apiRouter ?? options.htmlRouter;
    const mode = !appEnabled
      ? "bypass"
      : verifiedScope !== null
        ? "edge-only"
        : (evaluated.storage === "edge-and-r2" || evaluated.storage === "r2") &&
            r2Enabled
          ? "edge-and-r2"
          : evaluated.storage === "edge-and-r2" ||
              evaluated.storage === "r2" ||
              evaluated.storage === "edge-only" ||
              cohort !== null
            ? "edge-only"
            : "bypass";

    const edgeInternalPolicy =
      verifiedScope || cohort
        ? { ...evaluated.policy, browser: "public, max-age=0, must-revalidate" }
        : evaluated.policy;

    if (!appEnabled) {
      const res = await runWithCacheContext(
        {
          execCtx: ctx,
          runtimeEnv: env,
          r2: false,
          sharedCache: false,
          tagManifest: false,
          valueCacheDisabled: true,
          config: options.config,
          verifiedScope,
          isolated: true,
        },
        () => {
          const prepared = markOriginBypassRequest(
            prepareForRouter(request, evaluated, env)
          );
          return Promise.resolve(router.fetch(prepared));
        }
      );
      return stampPrivateNoStore(res);
    }

    return runWithCacheContext(
      {
        execCtx: ctx,
        runtimeEnv: env,
        r2: bucket,
        tagManifest: effectiveTagManifest,
        edgeInvalidators: resolveEdgeInvalidators(ctx),
        buildVersion:
          options.getVersionId?.(env) ?? resolveDefaultVersionId(env),
        config: { ...options.config, ...(cacheEnv ? { cacheEnv } : {}) },
        verifiedScope,
        isolated: true,
      },
      () =>
        serveApiWithStore(
          request,
          {
            mode,
            cacheKey: effectiveCacheKey,
            policyFor: () => edgeInternalPolicy,
            tagsFor: () => effectiveTags,
            bucket: r2Enabled ? bucket : false,
            storage: r2Enabled ? bucket : false,
            tagManifest: effectiveTagManifest,
            execCtx: ctx,
          },
          () => {
            const prepared = markOriginBypassRequest(
              prepareForRouter(request, evaluated, env)
            );
            return Promise.resolve(router.fetch(prepared));
          }
        )
    );
  };

  const isolateCacheAdapter = appEnabled
    ? resolveIsolateCache(options.isolateCache)
    : null;
  const isolateCacheOptions: IsolateCacheInput | undefined = !appEnabled
    ? false
    : isolateCacheAdapter
      ? {
          ...(typeof options.isolateCache === "object" &&
          options.isolateCache !== null &&
          !isL1CacheAdapter(options.isolateCache)
            ? options.isolateCache
            : {}),
          cache: isolateCacheAdapter,
        }
      : (options.isolateCache as
          | IsolateCacheOptions
          | boolean
          | null
          | undefined);

  // A frame enters with its live fallback. After early responses, classification
  // hands the private handler either that fallback or the exact verified rule.
  // Use Request identity, never a client-controlled header, for this handoff.
  type LiveFrame = () => Promise<Response> | Response;
  const privateDispatch = new WeakMap<
    Request,
    LiveFrame | { evaluated: EvaluatedCacheRule<TProps>; rotated: boolean }
  >();
  const gatewayFetch = createCloudflareRemixGateway<TEnv, TProps>({
    enabled: appEnabled,
    edgeCache: edgeCacheEnabled,
    tagManifest: effectiveTagManifest,
    config: options.config,
    prerenderPrefix,
    staticDelivery: options.staticDelivery,
    getAssets: staticAssetsEnabled ? options.getAssets : undefined,
    varyByUnnamedFrame: options.varyByUnnamedFrame,
    isolateCache: isolateCacheOptions,
    earlyResponse: async (request, env) => {
      if (activeI18n) {
        const redirect = activeI18n.canonicalRedirect(request);
        if (redirect) return redirect;
      }
      if (options.earlyResponse) {
        return options.earlyResponse(request, env);
      }
      return null;
    },
    classify(request, env) {
      const evaluated = rules.evaluate(
        request,
        env,
        options.resolveProps(request, env)
      );
      if (typeof privateDispatch.get(request) === "function") {
        if (
          evaluated.kind === "private" ||
          evaluated.kind === "api" ||
          (evaluated.missingUserEpoch && evaluated.storage === "scoped-edge")
        ) {
          noStore();
          return { kind: "private" };
        }
        if (
          evaluated.scope !== "public" &&
          evaluated.scope !== "public-ignore-auth"
        )
          noStore();
      }
      const decision = rules.toGatewayDecision(evaluated);
      if (decision.kind === "private") {
        // Capture this before the gateway isolates the child. The evaluated
        // epoch already includes the action's rotation, so skip a stale read.
        const { scope, scopeIdentity } = evaluated;
        const rotated = Boolean(
          options.resolveScopedEpoch &&
          scopeIdentity &&
          (scope === "user" || scope === "tenant") &&
          getRotatedEpoch(scope, scopeIdentity.id)
        );
        privateDispatch.set(request, { evaluated, rotated });
      }
      // A build inventory never changes an edge-only or R2-only rule.
      if (
        options.staticDelivery?.prerenderPaths &&
        decision.kind === "html" &&
        evaluated.storage !== "prerender-and-r2"
      ) {
        decision.edgeCache ??= true;
      }
      return decision;
    },
    resolveHtmlEntrypoint: resolvers.resolveHtmlEntrypoint,
    resolveApiEntrypoint: resolvers.resolveApiEntrypoint,
    resolveEdgeInvalidators,
    getBucket: r2Enabled ? options.getBucket : undefined,
    getVersionId: options.getVersionId,
    getCacheEnv: options.getCacheEnv,
    fallbackHtml: (request, props, env, ctx) =>
      handleHtml(request, env, ctx, props),
    fallbackApi: (request, props, env, ctx) =>
      handleApi(request, env, ctx, props),
    handlePrivate: async (request, env, ctx) => {
      const dispatch = privateDispatch.get(request);
      privateDispatch.delete(request);
      if (!dispatch) throw new Error("Missing private routing decision");
      if (typeof dispatch === "function") {
        // The private gateway establishes an isolated context so unverified
        // frames cannot borrow the outer document's identity or memoized data.
        markOriginBypassRequest(request);
        return dispatch();
      }
      const { evaluated, rotated } = dispatch;
      const isScoped =
        (evaluated.scope === "user" ||
          evaluated.scope === "tenant" ||
          evaluated.scope === "segment") &&
        evaluated.scopeIdentity !== null;

      const isScopedEdgeBypass =
        evaluated.storage === "scoped-edge" &&
        evaluated.missingUserEpoch &&
        evaluated.scopeIdentity !== null;

      const router = isScopedEdgeBypass
        ? evaluated.kind === "api"
          ? (options.dataRouter ??
            options.apiRouter ??
            options.privateRouter ??
            options.htmlRouter)
          : evaluated.kind === "frame"
            ? (options.frameRouter ?? options.htmlRouter)
            : options.htmlRouter
        : evaluated.kind === "frame"
          ? (options.frameRouter ?? options.privateRouter ?? options.htmlRouter)
          : evaluated.kind === "api"
            ? (options.privateRouter ??
              options.dataRouter ??
              options.apiRouter ??
              options.htmlRouter)
            : (options.privateRouter ?? options.htmlRouter);

      if (evaluated.missingUserEpoch && evaluated.scopeIdentity) {
        const res = await runWithCacheContext(
          {
            verifiedScope: {
              scope:
                evaluated.scope === "tenant" ? "tenant" : ("user" as const),
              id: evaluated.scopeIdentity.id,
              epoch: "",
              scopeKey: evaluated.scopeKey,
              ...(evaluated.scopeEdgeTag
                ? { edgeTag: evaluated.scopeEdgeTag }
                : {}),
            },
          },
          () => {
            const prepared = markOriginBypassRequest(
              prepareForRouter(request, evaluated, env)
            );
            return Promise.resolve(router.fetch(prepared));
          }
        );
        return stampPrivateNoStore(
          withFrameNoIndex(res, evaluated.kind === "frame")
        );
      }

      if (isScoped && evaluated.storage !== "scoped-edge") {
        const dynamicEpoch =
          !rotated && options.resolveScopedEpoch
            ? await options.resolveScopedEpoch(evaluated, request, env)
            : undefined;
        const scopedBucket = r2Enabled
          ? (options.getBucket?.(env) ?? null)
          : false;
        const serve = () =>
          serveScopedApiWithStore(
            request,
            evaluated,
            {
              enabled: appEnabled,
              bucket: scopedBucket,
              storage: scopedBucket,
              tagManifest: effectiveTagManifest,
              execCtx: ctx,
              epoch: dynamicEpoch ?? undefined,
            },
            () => {
              const prepared = markOriginBypassRequest(
                prepareForRouter(request, evaluated, env)
              );
              return Promise.resolve(router.fetch(prepared));
            }
          );
        // Even when the whole response is private, verified components may
        // reuse their own values. Bind around the store so it observes any
        // noStore() from a child before deciding whether to write the page.
        const res =
          evaluated.scopeIdentity &&
          (evaluated.scope === "user" || evaluated.scope === "tenant")
            ? await runWithCacheContext(
                {
                  verifiedScope: {
                    scope: evaluated.scope,
                    id: evaluated.scopeIdentity.id,
                    scopeKey: evaluated.scopeKey,
                    scopeTag: `scope:${evaluated.scopeKey}`,
                    ...(evaluated.scopeEdgeTag
                      ? { edgeTag: evaluated.scopeEdgeTag }
                      : {}),
                    epoch: dynamicEpoch?.trim() || evaluated.scopeEpoch,
                  },
                },
                serve
              )
            : await serve();
        return withFrameNoIndex(res, evaluated.kind === "frame");
      }

      const prepared = prepareForRouter(request, evaluated, env);
      // A browser frame that failed verification is already a live origin
      // request. Middleware must not give the same session a second decision.
      if (request.method === "GET" && isRemixFrameRequest(request)) {
        markOriginBypassRequest(prepared);
      }
      const res = await router.fetch(prepared);
      return withFrameNoIndex(res, evaluated.kind === "frame");
    },
    onError: options.onError,
  });

  // Remix render() sends a fresh Request through router.fetch(), while an
  // explicit resolveFrame receives a URL. Both must use the child's own
  // credentials, target and policy, including on in-place and local paths.
  const dispatchFrame = async (
    req: Request,
    env: TEnv,
    ctx: ExecutionContextLike,
    live: LiveFrame
  ): Promise<Response> => {
    privateDispatch.set(req, live);
    try {
      const res = await gatewayFetch(req, env, ctx);
      if (!res.ok || forbidsStorage(res.headers)) noStore();
      return res;
    } finally {
      privateDispatch.delete(req);
    }
  };

  return {
    rules,
    isolateCache: isolateCacheAdapter,
    fetch: gatewayFetch,
    handleHtml,
    handleApi,
    handleData: handleApi,
    createFrameResolver(
      parentRequest: Request,
      envOrOptions?: TEnv | AppFrameResolverOptions<TEnv>,
      ctxArg?: ExecutionContextLike,
      explicitFrameOptions?: AppFrameResolverOptions<TEnv>
    ) {
      const hasExplicitWorkerArgs = ctxArg !== undefined;
      const active = hasExplicitWorkerArgs ? null : getRequestCacheContext();
      const env = (
        hasExplicitWorkerArgs ? envOrOptions : active?.runtimeEnv
      ) as TEnv;
      const ctx: ExecutionContextLike = (hasExplicitWorkerArgs
        ? ctxArg
        : active?.execCtx) ?? {
        waitUntil() {},
      };
      const frameOptions = hasExplicitWorkerArgs
        ? explicitFrameOptions
        : (envOrOptions as AppFrameResolverOptions<TEnv> | undefined);
      const frameTargetRouter = options.frameRouter ?? options.htmlRouter;
      if (!frameOptions?.classifyFrame) {
        return createRouterFrameResolver(
          parentRequest,
          (req) =>
            dispatchFrame(req, env, ctx, () => frameTargetRouter.fetch(req)),
          frameOptions?.streamBody
        );
      }
      return createEdgeFrameResolver<TEnv, TProps>({
        parentRequest,
        env,
        // Preserve authentication and local scheduling without exposing the
        // cached entrypoint when loopback dispatch is disabled.
        ctx: edgeCacheEnabled
          ? ctx
          : { waitUntil: (task) => ctx.waitUntil(task) },
        edgeEntrypoint: edgeExportName,
        versionId: options.getVersionId?.(env) ?? resolveDefaultVersionId(env),
        cacheEnv:
          (options.getCacheEnv ?? resolveDefaultCacheEnv)(env) ?? undefined,
        scopeHashSecret: options.ruleOptions?.scopeHashSecret,
        streamBody: frameOptions?.streamBody,
        props: (frameUrl) =>
          options.resolveProps(new Request(frameUrl.toString()), env),
        resolveAuth: frameOptions?.resolveAuth,
        classifyFrame: frameOptions.classifyFrame,
        fallbackFetch: (req) => {
          const live = () =>
            frameTargetRouter.fetch(markOriginBypassRequest(req));
          return appEnabled
            ? live()
            : runWithCacheContext({ valueCacheDisabled: true }, live);
        },
      });
    },
    createCacheMiddleware(middlewareOptions) {
      const middleware = createRemixCacheMiddleware<TEnv, TProps>({
        edgeEntrypoint: edgeExportName,
        secret: options.ruleOptions?.scopeHashSecret,
        getVersionId: options.getVersionId,
        getCacheEnv: options.getCacheEnv,
        apiVersion: options.config?.apiVersion,
        props: (req, env) => options.resolveProps(req, env),
        ...middlewareOptions,
        classify: !edgeCacheEnabled
          ? () => "uncached"
          : (middlewareOptions?.classify ??
            ((_url, { request, env }) => {
              const ev = rules.evaluate(
                request,
                env,
                options.resolveProps(request, env)
              );
              if (
                ev.edgeCache === false ||
                rules.toGatewayDecision(ev).kind === "private"
              )
                return "uncached";
              if (ev.scope === "public" || ev.scope === "public-ignore-auth") {
                return ev.kind === "api" ? "public-api" : "public-ui";
              }
              if (ev.scope === "segment" && ev.scopeIdentity) {
                return { lane: "segment", cohortId: ev.scopeIdentity.id };
              }
              if (ev.scope === "user" && ev.storage === "scoped-edge") {
                return {
                  lane: "user-private",
                  ...(ev.scopeIdentity?.epoch
                    ? { epoch: ev.scopeIdentity.epoch }
                    : {}),
                };
              }
              if (
                ev.scope === "tenant" &&
                ev.storage === "scoped-edge" &&
                ev.scopeIdentity
              ) {
                return {
                  lane: "tenant-private",
                  tenantId: ev.scopeIdentity.id,
                  epoch: ev.scopeIdentity.epoch,
                };
              }
              return "uncached";
            })),
      });
      if (middlewareOptions?.classify) return middleware;
      return async (context, next) => {
        const req = context.request;
        const active = getRequestCacheContext();
        if (
          !active ||
          isOriginBypassRequest(req) ||
          req.method !== "GET" ||
          !isRemixFrameRequest(req)
        ) {
          return middleware(context, next);
        }
        const ctx = middlewareOptions?.getExecutionContext
          ? middlewareOptions.getExecutionContext()
          : active.execCtx;
        if (!ctx) return middleware(context, next);
        const env =
          middlewareOptions?.getEnv?.() ?? (active.runtimeEnv as TEnv);
        return dispatchFrame(req, env, ctx, () => middleware(context, next));
      };
    },
    createEntrypoints(WorkerEntrypointBase: WorkerEntrypointConstructorLike) {
      const classes = createCloudflareEntrypoints<TEnv, TProps, string, string>(
        WorkerEntrypointBase,
        {
          edgeEntrypoint: edgeExportName,
          dataEntrypoint: dataExportName,
          handleHtml: (req, props, env, ctx) =>
            handleHtml(req, env, ctx, props),
          handleData: (req, props, env, ctx) => handleApi(req, env, ctx, props),
          resolveProps: (req, rawProps, env) =>
            options.resolveProps(req, env, rawProps),
          onError: options.onError,
        }
      );
      const primary = classes[edgeExportName]!;
      return {
        ...classes,
        EdgeCache: primary,
        PageCache: primary,
        DataCache: dataExportName ? classes[dataExportName] : undefined,
      };
    },
  };
}

// ── Secret-Gated Cache Diagnostics Handler ──────────────────────────────────

export type CacheDiagnosticsOptions<TEnv, TProps> = {
  /** Compiled rule engine to inspect. */
  rules: CacheRuleEngine<TEnv, TProps>;
  /** Resolve variant props for the synthetic target URL being inspected. */
  resolveProps: (request: Request, env: TEnv) => TProps;
  /**
   * Authorization check (required — fails closed with 403 if omitted or false).
   * Example: `(req, env) => req.headers.get("x-debug-token") === env.DEBUG_TOKEN`
   */
  authorize: (request: Request, env: TEnv) => boolean;
  /** Optional R2 bucket to report whether the target key is currently warm in R2. */
  getBucket?: (env: TEnv) => R2BucketLike | null | undefined;
  /** Optional Worker deploy versionId for computing Tier 2 HTML R2 keys. */
  getVersionId?: (env: TEnv) => string | null | undefined;
  /** Optional runtime cache environment partition (e.g. `"preview"`) folded into R2 key versions. */
  getCacheEnv?: (env: TEnv) => string | null | undefined;
  /** API schema version for computing API/scoped R2 keys. Defaults to `"v1"`. */
  apiVersion?: string;
};

/**
 * Create a safe, auth-gated cache inspection endpoint (e.g.
 * `GET /_internal/cache-debug?path=/products/acme-chair`) that explains which rule
 * matched, its computed `cacheKey`, R2 key, tags, `EdgePolicy`, and R2 warm
 * state without ever exposing raw user/tenant IDs or secrets.
 */
export function createCacheDiagnosticsHandler<TEnv, TProps>(
  options: CacheDiagnosticsOptions<TEnv, TProps>
): (request: Request, env: TEnv) => Promise<Response> {
  return async (request: Request, env: TEnv): Promise<Response> => {
    if (!options.authorize(request, env)) {
      return new Response(JSON.stringify({ error: "Forbidden" }), {
        status: 403,
        headers: {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "private, no-store",
        },
      });
    }

    const reqUrl = new URL(request.url);
    const targetPath = reqUrl.searchParams.get("path") ?? "/";
    const targetMethod = (
      reqUrl.searchParams.get("method") ?? "GET"
    ).toUpperCase();
    const targetUrl = new URL(
      targetPath.startsWith("/") ? targetPath : `/${targetPath}`,
      reqUrl.origin
    );
    const syntheticReq = new Request(targetUrl.toString(), {
      method: targetMethod,
    });

    const props = options.resolveProps(syntheticReq, env);
    const evaluated = options.rules.evaluate(syntheticReq, env, props);
    const gatewayDecision = options.rules.toGatewayDecision(evaluated);

    const cacheEnv =
      (options.getCacheEnv ?? resolveDefaultCacheEnv)(env)?.trim() || undefined;
    const r2Key = runWithCacheContext(
      {
        isolated: true,
        r2: false,
        sharedCache: false,
        ...(cacheEnv ? { config: { cacheEnv } } : {}),
      },
      (): string | null => {
        if (
          (evaluated.kind === "html" || evaluated.kind === "frame") &&
          evaluated.scope !== "user" &&
          evaluated.scope !== "tenant" &&
          evaluated.scope !== "segment" &&
          evaluated.cacheKey
        ) {
          return buildR2HtmlKey(
            evaluated.cacheKey,
            options.getVersionId?.(env) ?? resolveDefaultVersionId(env)
          );
        }
        if (
          evaluated.scope === "user" ||
          evaluated.scope === "tenant" ||
          evaluated.scope === "segment"
        ) {
          return buildR2ScopedKey(
            evaluated.scopeKey,
            evaluated.cacheKey,
            options.apiVersion
          );
        }
        if (evaluated.kind === "api" && evaluated.cacheKey) {
          return buildR2ApiKey(evaluated.cacheKey, options.apiVersion);
        }
        return null;
      }
    );

    let r2Status: {
      present: boolean;
      cachedAt?: number;
      ageSec?: number;
    } | null = null;
    const bucket = options.getBucket?.(env) ?? null;
    if (bucket && r2Key) {
      try {
        const obj = await bucket.get(r2Key);
        if (obj) {
          void obj.body?.cancel();
          const cachedAt = Number(obj.customMetadata?.cachedAt ?? 0) || 0;
          r2Status = {
            present: true,
            ...(cachedAt > 0
              ? {
                  cachedAt,
                  ageSec: Math.max(
                    0,
                    Math.floor((Date.now() - cachedAt) / 1000)
                  ),
                }
              : {}),
          };
        } else {
          r2Status = { present: false };
        }
      } catch {
        r2Status = null;
      }
    }

    return new Response(
      JSON.stringify(
        {
          target: targetUrl.pathname + targetUrl.search,
          method: targetMethod,
          ruleName: evaluated.ruleName,
          matchedPattern: evaluated.matchedPattern,
          gatewayKind: gatewayDecision.kind,
          kind: evaluated.kind,
          storage: evaluated.storage,
          scope: evaluated.scope,
          // Never expose raw `scopeIdentity.id` — only the hashed `scopeKey`.
          scopeKey: evaluated.scopeKey,
          locale: evaluated.locale,
          canonicalPath: evaluated.canonicalPath,
          fullPath: evaluated.fullPath,
          params: evaluated.params,
          canonicalQuery: evaluated.canonicalQuery,
          cacheKey: evaluated.cacheKey,
          r2Key,
          r2Status,
          policy: evaluated.policy,
          tags: evaluated.tags,
          vary: evaluated.vary,
        },
        null,
        2
      ),
      {
        status: 200,
        headers: {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "private, no-store",
        },
      }
    );
  };
}
