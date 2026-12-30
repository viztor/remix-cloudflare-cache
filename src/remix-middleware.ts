/**
 * Remix 3 Fetch Router Caching Middleware (`remix-middleware.ts`).
 *
 * Designed to mount at **index 0** of any Remix 3 router using
 * `remix/middleware/render`:
 *
 * ```ts
 * const router = createRouter({
 *   middleware: [createRemixCacheMiddleware({ ... }), render()],
 * });
 * ```
 *
 * Because `remix/middleware/render` dispatches internal SSR `<Frame>`
 * subrequests directly through `context.router.fetch(subRequest)` in-memory
 * (never hitting the Worker's outer `default.fetch()`), mounting this
 * middleware before `render()` intercepts ALL three traffic classes in one
 * place:
 *
 * 1. **Full document loads** (`X-Remix-Frame` absent),
 * 2. **Internal SSR `<Frame>` subrequests** from `render()` (`X-Remix-Frame: true`,
 *    optional `X-Remix-Target`, page-specific `X-Remix-Top-Frame-Src`), and
 * 3. **Browser frame reloads & top-frame navigations** (`data-rmx-target`,
 *    `handle.frames.get(name)?.reload()`, and `run()` link/form navigations).
 *
 * Key production invariants enforced automatically:
 * - **Unforgeable `WeakSet<Request>` origin-miss bypass (`ORIGIN_BYPASS`)**:
 *   When `EdgeCache` misses and invokes `router.fetch(markOriginBypassRequest(req))`,
 *   the outer request runs straight through to its controller while any freshly
 *   constructed nested `<Frame>` `Request` spawned inside `render()` is STILL
 *   intercepted and cached independently in `EdgeCache`!
 * - **Exact Remix 3.4 header hygiene**:
 *   - Forwards `X-Remix-Frame: true` + `X-Remix-Target` into both the subrequest
 *     and `ctx.props` (`__remixCacheRep`, `__remixCacheTarget`) so dual-purpose
 *     routes never collide top-frame navs with named-frame partial reloads.
 *   - Strips `X-Remix-Top-Frame-Src`, `Range`, `Cookie`, and `Authorization`
 *     before `EdgeCache` so `/p/1` and `/p/2` share the same cached frame and
 *     browser reloads hit SSR-warmed entries.
 * - **Zero-downgrade Cookie-Epoch + POST→`render()` ALS RYOW**:
 *   - Mutations (`POST`/`PUT`/`PATCH`/`DELETE`) rotate the per-user epoch in
 *     `AsyncLocalStorage` (`setActiveUserEpoch`) BEFORE `next()` executes — so
 *     a Remix 3 POST action returning `context.render(<UpdatedPage><Frame/></UpdatedPage>)`
 *     directly resolves its child SSR frames under the NEW epoch immediately,
 *     and stamps the signed expiring `Set-Cookie` on the response.
 *   - Authenticated reads arriving without a valid, unexpired epoch cookie
 *     NEVER downgrade to static `"0"` — they bypass `EdgeCache` (`private, no-store`)
 *     and mint a fresh signed epoch `Set-Cookie`.
 * - **Hybrid Epoch + User-Tagging**:
 *   - Stamps `edgeTag: user-<hmac16>` onto `VerifiedScopeIdentity` so out-of-band
 *     webhooks (Stripe, admin bans) can purge all devices in 1 `EdgeCache.purge()`.
 */

import {
  attachCacheContext,
  createCacheContext,
  type CacheAwareMiddlewareContext,
  type CacheContext,
} from "./action-cache.ts";
import type { OptionalRouterTransform } from "./cache-context.ts";
import {
  resolveDefaultCacheEnv,
  resolveDefaultVersionId,
} from "./cache-version.ts";
import { DEFAULT_EDGE_CACHE_ENTRYPOINT } from "./cloudflare-config.ts";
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
  resolveEntrypointFetcher,
} from "./cloudflare-entrypoints.ts";
import {
  getActiveScopeEpoch,
  getActiveUserEpoch,
  getRequestCacheContext,
  isOriginBypassRequest,
  runWithCacheContext,
  setActiveUserEpoch,
} from "./context.ts";
import {
  buildCanonicalCacheUrl,
  detectRemixRepresentation,
  readRemixFrameTarget,
} from "./gateway.ts";
import { isHtmlContentType } from "./http-utils.ts";
import {
  buildScopeEdgeTag,
  buildUserEpochSetCookie,
  DEFAULT_USER_EPOCH_COOKIE,
  type EpochSecretInput,
  generateEpochNonce,
  hashScopeIdentifier,
  normalizeEpochSecrets,
  readVerifiedUserEpochOrNull,
} from "./keying.ts";
import { fetchCacheEntrypoint } from "./platform-interop.ts";
import { createScopeEpochClient } from "./scope-epoch.ts";
import type {
  ScopeEpochClient,
  ScopeEpochNamespaceLike,
} from "./scope-epoch.ts";
import type { ExecutionContextLike, VerifiedScopeIdentity } from "./types.ts";

/** Structural subset of `@remix-run/fetch-router`'s `RequestContext` augmented with `cache`. */
export type RemixMiddlewareContext = {
  request: Request;
  url?: URL;
  headers?: Headers;
  cache?: CacheContext;
  set?: (key: any, value: any, options?: { property: string }) => void;
  get?: (key: any) => unknown;
};

/** Structural `next()` callback in `@remix-run/fetch-router` middleware. */
export type RemixMiddlewareNext = () => Promise<Response> | Response;

/** Middleware signature assignable directly to `@remix-run/fetch-router`'s `Middleware` with typed `context.cache`. */
export type RemixCacheMiddleware = ((
  context: RemixMiddlewareContext,
  next: RemixMiddlewareNext
) => Promise<Response>) &
  OptionalRouterTransform;

export type RemixMiddlewareClassification =
  | "public-ui"
  | "public-api"
  | "user-private"
  | "uncached"
  | {
      lane: "public-ui" | "public-api" | "user-private" | "uncached";
      /** Optional explicit epoch override (e.g. from a session claim). */
      epoch?: string;
    }
  | {
      lane: "segment";
      /** Low-cardinality cohort identifier (e.g. `"plan:pro"`, `"currency:eur"`). */
      cohortId: string;
    }
  | {
      lane: "tenant-private";
      /** Verified organization / workspace ID. */
      tenantId: string;
      /** Optional logical channel inside `ScopeEpochDO` (defaults to `"default"`). */
      channel?: string;
      /** Shared multi-user epoch (e.g. from `ScopeEpochDO`). */
      epoch?: string;
    }
  | {
      lane: "scope-private";
      /** Scope kind (`"tenant"` default, `"user"` for cross-device DO epochs, or `"segment"`). */
      scope?: "tenant" | "user" | "segment";
      /** Verified scope identifier (`orgId`, `userId`, `profileId`, etc.). */
      scopeId: string;
      /** Optional logical channel inside `ScopeEpochDO` (defaults to `"default"`). */
      channel?: string;
      /** Shared epoch token (e.g. from `ScopeEpochDO`). */
      epoch?: string;
    };

export type ResolvedMiddlewareUser = {
  userId: string;
  tenantId?: string | null;
  epoch?: string | null;
};

export type RemixCacheMiddlewareOptions<
  TEnv = unknown,
  TProps extends Record<string, unknown> = Record<string, string>,
> = {
  /**
   * Read the active Worker `env` (defaults to the `runtimeEnv` captured by
   * `createCloudflareRemixApp` / `createCloudflareRemixGateway` in ALS).
   */
  getEnv?: () => TEnv;
  /**
   * Read the active Worker `ExecutionContext` (defaults to the `execCtx`
   * captured in `AsyncLocalStorage`).
   */
  getExecutionContext?: () => ExecutionContextLike | null | undefined;
  /**
   * Resolve the authenticated user (and optional tenant / explicit epoch) from
   * the incoming request. Returning `null` treats the request as anonymous.
   */
  resolveUser?: (
    request: Request,
    env: TEnv
  ) => Promise<ResolvedMiddlewareUser | null> | ResolvedMiddlewareUser | null;
  /**
   * Classify each GET/HEAD document, API, or `<Frame>` request into a cache lane.
   * Optional: when omitted, GET/HEAD requests pass through to `next()` while
   * still attaching `context.cache` and rotating Cookie-Epochs on mutations.
   */
  classify?: (
    url: URL,
    info: {
      isFrame: boolean;
      target: string | null;
      request: Request;
      env: TEnv;
      user: ResolvedMiddlewareUser | null;
    }
  ) => Promise<RemixMiddlewareClassification> | RemixMiddlewareClassification;
  /**
   * When `false`, unnamed `X-Remix-Frame: true` top-frame soft navigations
   * (`app.frames.top`, Remix #11941) share the `"html"` document cache entry
   * with hard browser loads (and strip `X-Remix-Frame` inward so controllers
   * always render the full document), isolating `"frame"` strictly when
   * `X-Remix-Target` is present. Defaults to `true` (fail-closed isolation).
   */
  varyByUnnamedFrame?: boolean;
  /** Secret (or `[activeSecret, ...oldSecrets]`) used to HMAC-sign `__u_ep` / `__rc_ep` cookies and hash `scope` tokens. */
  secret?:
    | EpochSecretInput
    | ((env: TEnv) => EpochSecretInput | null | undefined);
  /** Signed cookie name for per-user Cookie-Epoch RYOW (defaults to `"__u_ep"`, also reads `"__rc_ep"` fallback). */
  epochCookie?: string | false;
  /** Cookie `Max-Age` and signed token expiration TTL in seconds (defaults to `120`). */
  epochMaxAgeSec?: number;
  /**
   * Optional multi-channel `ScopeEpochDO` client or namespace binding (or `(env) => ...`
   * resolver) so `context.cache.invalidate({ scopeEpoch })` and `bumpScopeEpoch()`
   * work inside `createRemixCacheMiddleware()` handlers and automatically resolve
   * `"tenant-private"` / `"scope-private"` lanes when `epoch` is omitted.
   */
  scopeEpoch?:
    | ScopeEpochClient
    | ScopeEpochNamespaceLike
    | ((
        env: TEnv
      ) => ScopeEpochClient | ScopeEpochNamespaceLike | null | undefined);
  /** Default channel targeted when `context.cache.invalidate({ scopeEpoch: true })` is called. */
  defaultScopeChannel?: string;
  /** Optional base `props` (e.g. `{ locale }`) forwarded to `EdgeCache`. */
  props?: TProps | ((request: Request, env: TEnv) => TProps);
  /** Cached entrypoint export name (defaults to `"EdgeCache"`). */
  edgeEntrypoint?: string;
  /** Resolve deploy version ID for UI/frame auto-rotation (defaults to `env.CF_VERSION_METADATA?.id`). */
  getVersionId?: (env: TEnv) => string | null | undefined;
  /** Explicit API schema version for `"public-api"` (defaults to `"v1"`). */
  apiVersion?: string;
  /** Cache environment partition (defaults to `env.REMIX_CACHE_ENV` if present). */
  getCacheEnv?: (env: TEnv) => string | null | undefined;
  /** Clock override in epoch ms for deterministic expiration tests. */
  nowMs?: () => number;
};

function appendVary(headers: Headers, name: string): void {
  const existing = headers.get("vary");
  const lower = name.toLowerCase();
  if (!existing) {
    headers.set("vary", name);
    return;
  }
  const tokens = existing.split(",").map((s) => s.trim().toLowerCase());
  if (!tokens.includes(lower)) {
    headers.set("vary", `${existing}, ${name}`);
  }
}

function appendRepresentationVary(headers: Headers): void {
  if (!isHtmlContentType(headers) || headers.get("vary")?.includes("*")) return;
  for (const name of ["X-Remix-Frame", "X-Remix-Target", "Accept", "RSC"]) {
    appendVary(headers, name);
  }
}

export function isRemixFrameRequest(request: Request): boolean {
  const val = request.headers.get("x-remix-frame")?.trim().toLowerCase();
  return val === "true" || val === "1";
}

function resolveDefaultSecret(env: unknown): EpochSecretInput | null {
  const rec = env as Record<string, unknown> | null;
  if (!rec || typeof rec !== "object") return null;
  for (const key of ["REMIX_CACHE_SECRET", "SESSION_SECRET"]) {
    const val = rec[key];
    if (typeof val === "string" && val.trim()) return val.trim();
    if (Array.isArray(val) && normalizeEpochSecrets(val).length > 0) {
      return val as readonly string[];
    }
  }
  return null;
}

function resolveMiddlewareScopeEpochClient(
  raw: unknown
): ScopeEpochClient | null {
  if (!raw || typeof raw !== "object") return null;
  if (
    typeof (raw as { getEpoch?: unknown }).getEpoch === "function" &&
    typeof (raw as { bumpEpoch?: unknown }).bumpEpoch === "function" &&
    typeof (raw as { bumpEpochs?: unknown }).bumpEpochs === "function"
  ) {
    return raw as ScopeEpochClient;
  }
  if (
    typeof (raw as { idFromName?: unknown }).idFromName === "function" &&
    typeof (raw as { get?: unknown }).get === "function"
  ) {
    return createScopeEpochClient(raw as ScopeEpochNamespaceLike);
  }
  return null;
}

/**
 * Create a Remix 3 fetch-router middleware mounted at index 0 before
 * `render()` (`remix/middleware/render`) to cache full documents, internal SSR
 * `<Frame>` subrequests, and browser frame reloads through `ctx.exports.EdgeCache`
 * with zero-downgrade Cookie-Epoch + POST→`render()` ALS RYOW.
 */
export function createRemixCacheMiddleware<
  TEnv = unknown,
  TProps extends Record<string, unknown> = Record<string, string>,
>(options: RemixCacheMiddlewareOptions<TEnv, TProps>): RemixCacheMiddleware {
  const edgeName = options.edgeEntrypoint ?? DEFAULT_EDGE_CACHE_ENTRYPOINT;
  const apiVersion = options.apiVersion ?? "v1";
  const epochMaxAgeSec = Math.max(
    10,
    Math.floor(options.epochMaxAgeSec ?? 120)
  );
  const cookieName =
    options.epochCookie === false
      ? null
      : (options.epochCookie ?? DEFAULT_USER_EPOCH_COOKIE);

  const resolveEnv = (): TEnv => {
    if (options.getEnv) return options.getEnv();
    return getRequestCacheContext()?.runtimeEnv as TEnv;
  };

  const resolveCtx = (): ExecutionContextLike | null => {
    if (options.getExecutionContext) {
      return options.getExecutionContext() ?? null;
    }
    return getRequestCacheContext()?.execCtx ?? null;
  };

  const resolveSecret = (env: TEnv): EpochSecretInput | null => {
    if (options.secret !== undefined) {
      const raw =
        typeof options.secret === "function"
          ? options.secret(env)
          : options.secret;
      return normalizeEpochSecrets(raw).length > 0 ? raw! : null;
    }
    return resolveDefaultSecret(env);
  };

  const resolveScopeClient = (env: TEnv): ScopeEpochClient | null => {
    if (!options.scopeEpoch) return null;
    const raw =
      typeof options.scopeEpoch === "function"
        ? options.scopeEpoch(env)
        : options.scopeEpoch;
    return resolveMiddlewareScopeEpochClient(raw);
  };

  return async (context, next): Promise<Response> => {
    const req = context.request;
    const env = resolveEnv();
    const ctx = resolveCtx();
    const secret = resolveSecret(env);
    const scopeEpochClient = resolveScopeClient(env);
    const nowMs = options.nowMs ? options.nowMs() : Date.now();
    const method = req.method.toUpperCase();

    // Unforgeable WeakSet<Request> bypass when EdgeCache misses and calls back into router.fetch()
    const cacheAwareCtx = context as CacheAwareMiddlewareContext;
    if (isOriginBypassRequest(req)) {
      if (!cacheAwareCtx.cache) {
        attachCacheContext(
          cacheAwareCtx,
          createCacheContext({
            secret,
            cookieName,
            epochMaxAgeSec,
            scopeEpochClient,
            defaultScopeChannel: options.defaultScopeChannel,
            nowMs: () => nowMs,
            responseHeaders: context.headers,
          })
        );
      }
      return await next();
    }

    const user = options.resolveUser
      ? await options.resolveUser(req, env)
      : null;

    let deferredEpochCookie: string | null = null;
    const bumpActiveUserEpoch = (): void => {
      if (!user?.userId || !secret || !cookieName) return;
      const nextEpoch = generateEpochNonce();
      setActiveUserEpoch(user.userId, nextEpoch);
      deferredEpochCookie = buildUserEpochSetCookie(user.userId, secret, {
        cookieName,
        nonce: nextEpoch,
        maxAgeSec: epochMaxAgeSec,
        nowMs,
      }).headerValue;
    };

    attachCacheContext(
      cacheAwareCtx,
      createCacheContext({
        onBumpEpoch: bumpActiveUserEpoch,
        userId: user?.userId ?? null,
        secret,
        cookieName,
        epochMaxAgeSec,
        scopeEpochClient,
        defaultScopeId: user?.tenantId ?? null,
        defaultScopeChannel: options.defaultScopeChannel,
        nowMs: () => nowMs,
        responseHeaders: context.headers,
      })
    );

    // 1. Mutation path (POST/PUT/PATCH/DELETE): rotate epoch in ALS *before*
    //    `next()` so POST actions returning `context.render(<Page><Frame/></Page>)`
    //    immediately resolve child SSR frames under the NEW epoch!
    if (method !== "GET" && method !== "HEAD") {
      const runMutation = async (): Promise<Response> => {
        bumpActiveUserEpoch();
        const res = await next();
        if (!deferredEpochCookie) return res;
        const headers = new Headers(res.headers);
        headers.append("set-cookie", deferredEpochCookie);
        return new Response(res.body, {
          status: res.status,
          statusText: res.statusText,
          headers,
        });
      };

      // Guarantee an ALS context exists even when mounted standalone outside createCloudflareRemixApp
      if (!getRequestCacheContext()) {
        return await runWithCacheContext(
          { execCtx: ctx, runtimeEnv: env, phase: "action", isolated: true },
          runMutation
        );
      }
      return await runMutation();
    }

    // 2. GET/HEAD: inspect exact Remix 3.4 frame headers
    const url = context.url ?? new URL(req.url);
    const rawIsFrame = isRemixFrameRequest(req);
    const target = readRemixFrameTarget(req);
    const varyByUnnamedFrame = options.varyByUnnamedFrame ?? true;
    const isFrame = rawIsFrame && (Boolean(target) || varyByUnnamedFrame);
    const rawDecision = options.classify
      ? await options.classify(url, {
          isFrame,
          target,
          request: req,
          env,
          user,
        })
      : "uncached";
    const normalized =
      typeof rawDecision === "string" ? { lane: rawDecision } : rawDecision;

    if (normalized.lane === "uncached") {
      return await next();
    }

    // 3. Build `ctx.props` partition dimensions & handle private Cookie-Epoch
    const baseProps =
      typeof options.props === "function"
        ? options.props(req, env)
        : (options.props ?? ({} as TProps));
    const versionId = options.getVersionId
      ? (options.getVersionId(env) ?? null)
      : resolveDefaultVersionId(env);
    const cacheEnv = options.getCacheEnv
      ? (options.getCacheEnv(env) ?? null)
      : resolveDefaultCacheEnv(env);
    const rep = isFrame
      ? "frame"
      : detectRemixRepresentation(req, { varyByUnnamedFrame });

    const enrichedProps: Record<string, unknown> = {
      ...baseProps,
      [REMIX_CACHE_INTERNAL_REP_PROP]: rep,
      ...(target ? { [REMIX_CACHE_INTERNAL_TARGET_PROP]: target } : {}),
      ...(cacheEnv ? { [REMIX_CACHE_INTERNAL_ENV_PROP]: cacheEnv } : {}),
    };

    let isPrivateOutward = false;
    let strictNoStoreOutward = false;

    if (normalized.lane === "public-ui") {
      enrichedProps[REMIX_CACHE_INTERNAL_LANE_PROP] = isFrame
        ? "frame-public"
        : "ui";
      if (versionId) {
        enrichedProps[REMIX_CACHE_INTERNAL_VERSION_PROP] = versionId;
      }
    } else if (normalized.lane === "public-api") {
      enrichedProps[REMIX_CACHE_INTERNAL_LANE_PROP] = "api";
      enrichedProps[REMIX_CACHE_INTERNAL_API_VERSION_PROP] = apiVersion;
    } else if (normalized.lane === "segment") {
      const cleanCohort = normalized.cohortId.trim();
      if (!cleanCohort) return await next();
      const cohortHash = hashScopeIdentifier("segment", cleanCohort, secret);
      enrichedProps[REMIX_CACHE_INTERNAL_LANE_PROP] = isFrame
        ? "frame-public"
        : "seg";
      enrichedProps[REMIX_CACHE_INTERNAL_COHORT_PROP] = cohortHash;
      if (isFrame && versionId) {
        enrichedProps[REMIX_CACHE_INTERNAL_VERSION_PROP] = versionId;
      }
      isPrivateOutward = true;
    } else if (normalized.lane === "user-private") {
      if (!user?.userId) return await next();
      const uid = user.userId.trim();
      if (!uid) return await next();

      const explicitEpoch =
        ("epoch" in normalized ? normalized.epoch?.trim() : undefined) ||
        user.epoch?.trim() ||
        null;
      const activeEpoch = getActiveUserEpoch(uid);
      const verifiedEpoch =
        activeEpoch ??
        explicitEpoch ??
        (cookieName
          ? readVerifiedUserEpochOrNull(req, uid, secret, cookieName, nowMs)
          : null);

      if (!verifiedEpoch) {
        // Missing, expired, or forged epoch cookie -> NEVER downgrade to static `"0"`!
        // Bypass EdgeCache for this read and mint a fresh signed expiring epoch cookie.
        const freshRes = await next();
        const headers = new Headers(freshRes.headers);
        headers.set("cache-control", "private, no-store");
        headers.delete("cdn-cache-control");
        headers.delete("cloudflare-cdn-cache-control");
        headers.delete("cache-tag");
        appendVary(headers, "Cookie");
        if (target) appendVary(headers, "X-Remix-Target");
        if (secret && cookieName) {
          headers.append(
            "set-cookie",
            buildUserEpochSetCookie(uid, secret, {
              cookieName,
              maxAgeSec: epochMaxAgeSec,
              nowMs,
            }).headerValue
          );
        }
        return new Response(freshRes.body, {
          status: freshRes.status,
          statusText: freshRes.statusText,
          headers,
        });
      }

      const scopeKey = hashScopeIdentifier(
        "user",
        `${uid}:${verifiedEpoch}`,
        secret
      );
      const verifiedScope: VerifiedScopeIdentity = {
        scope: "user",
        id: uid,
        epoch: verifiedEpoch,
        scopeKey,
        edgeTag: buildScopeEdgeTag("user", uid, secret),
      };
      enrichedProps[REMIX_CACHE_INTERNAL_LANE_PROP] = isFrame
        ? "frame-private"
        : "priv";
      if (versionId) {
        enrichedProps[REMIX_CACHE_INTERNAL_VERSION_PROP] = versionId;
      }
      enrichedProps[REMIX_CACHE_INTERNAL_SCOPE_PROP] = scopeKey;
      enrichedProps[REMIX_CACHE_INTERNAL_SCOPE_IDENTITY_PROP] = verifiedScope;
      isPrivateOutward = true;
      strictNoStoreOutward = true;
    } else if (
      normalized.lane === "tenant-private" ||
      normalized.lane === "scope-private"
    ) {
      const scopeKind =
        normalized.lane === "scope-private"
          ? (normalized.scope ?? "tenant")
          : "tenant";
      const sid = (
        normalized.lane === "scope-private"
          ? normalized.scopeId
          : normalized.tenantId
      ).trim();
      if (!sid) return await next();
      const channel = normalized.channel?.trim() || "default";
      const resolvedEpoch =
        getActiveScopeEpoch(sid, channel) ??
        normalized.epoch?.trim() ??
        (scopeEpochClient
          ? await scopeEpochClient.getEpoch(sid, channel)
          : "0");
      const epochKeyPart =
        channel === "default" ? resolvedEpoch : `${channel}@${resolvedEpoch}`;
      const scopeKey = hashScopeIdentifier(
        scopeKind,
        `${sid}:${epochKeyPart}`,
        secret
      );
      const verifiedScope: VerifiedScopeIdentity = {
        scope: scopeKind,
        id: sid,
        epoch: resolvedEpoch,
        ...(channel !== "default" ? { channel } : {}),
        scopeKey,
        edgeTag: buildScopeEdgeTag(scopeKind, sid, secret),
      };
      enrichedProps[REMIX_CACHE_INTERNAL_LANE_PROP] = isFrame
        ? "frame-private"
        : "priv";
      if (versionId) {
        enrichedProps[REMIX_CACHE_INTERNAL_VERSION_PROP] = versionId;
      }
      enrichedProps[REMIX_CACHE_INTERNAL_SCOPE_PROP] = scopeKey;
      enrichedProps[REMIX_CACHE_INTERNAL_SCOPE_IDENTITY_PROP] = verifiedScope;
      isPrivateOutward = true;
      strictNoStoreOutward = true;
    }

    // 4. Dispatch to `ctx.exports.EdgeCache({ props })` (graceful `next()` fallback if absent)
    const fetcher = ctx
      ? resolveEntrypointFetcher(ctx, edgeName, enrichedProps)
      : null;
    if (!fetcher) {
      return await next();
    }

    // Keep request negotiation headers (Origin, Accept-Language, custom Vary
    // inputs) while removing credentials, validators and parent-only fields.
    const cleanHeaders = new Headers(req.headers);
    for (const name of [
      "cookie",
      "authorization",
      "proxy-authorization",
      "cf-access-jwt-assertion",
      "range",
      "x-remix-frame",
      "x-remix-target",
      "x-remix-top-frame-src",
      "if-none-match",
      "if-modified-since",
      "if-match",
      "if-unmodified-since",
      "if-range",
      "content-length",
      "content-type",
      "content-encoding",
      "transfer-encoding",
    ]) {
      cleanHeaders.delete(name);
    }
    const accept = req.headers.get("accept");
    if (accept) {
      cleanHeaders.set("accept", accept);
    } else if (isFrame) {
      cleanHeaders.set("accept", "text/html");
    }
    if (isFrame) {
      cleanHeaders.set("x-remix-frame", "true");
    }
    if (target) {
      cleanHeaders.set("x-remix-target", target);
    }

    const canonicalCacheUrl = buildCanonicalCacheUrl(req);
    const cached = await fetchCacheEntrypoint(
      fetcher,
      new Request(req.url, { method, headers: cleanHeaders }),
      canonicalCacheUrl
    );

    if (isPrivateOutward) {
      const outHeaders = new Headers(cached.headers);
      outHeaders.set(
        "cache-control",
        strictNoStoreOutward
          ? "private, no-cache, no-store, must-revalidate"
          : "private, max-age=0, must-revalidate"
      );
      outHeaders.delete("cdn-cache-control");
      outHeaders.delete("cloudflare-cdn-cache-control");
      outHeaders.delete("cache-tag");
      appendVary(outHeaders, "Cookie");
      appendRepresentationVary(outHeaders);
      return new Response(cached.body, {
        status: cached.status,
        statusText: cached.statusText,
        headers: outHeaders,
      });
    }

    const outHeaders = new Headers(cached.headers);
    appendRepresentationVary(outHeaders);
    if (target) appendVary(outHeaders, "X-Remix-Target");
    if (
      outHeaders.get("vary") === cached.headers.get("vary") &&
      !outHeaders.has("x-remix-target")
    ) {
      return cached;
    }
    return new Response(cached.body, {
      status: cached.status,
      statusText: cached.statusText,
      headers: outHeaders,
    });
  };
}
