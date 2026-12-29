/**
 * Remix 3 `<Frame>` Server-Streamed Edge Cache Composition (`frame-resolver.ts`).
 *
 * Plugs directly into Remix 3's `renderToStream(node, { resolveFrame })` so
 * mixed public + authenticated pages get the best of both Next.js PPR and
 * Astro Server Islands simultaneously:
 *
 * - **Single HTTP stream (zero 2-RTT waterfall)**: outer shell streams
 *   immediately and resolves every `<Frame src="...">` inside the SAME HTTP
 *   response.
 * - **Tiered Cache + request coalescing per island**: each `<Frame>` dispatches
 *   through `ctx.exports.EdgeCache({ props })`:
 *   - `scope: "public"` → shared globally in regional Tiered Cache (`lane: "frame-public"`, `v: versionId`, `rep: "frame"`).
 *   - `scope: "user"` → isolated per `(userId, verified __u_ep Cookie-Epoch)` in Tiered Cache (`lane: "frame-private"`, `scope: hmac(uid:epoch)`), with `$0` O(1) RYOW on mutation!
 *   - `scope: "tenant"` → isolated per `(tenantId, DO epoch)` in Tiered Cache.
 *   - `scope: "segment"` → shared per low-cardinality cohort (`plan:pro`, `currency:eur`).
 *   - `scope: "uncached"` (or missing auth) → executes `fallbackFetch` directly in-place (fails closed).
 * - **Zero full-page / partial-frame collisions**: always stamps `X-Remix-Frame: 1`
 *   AND `ctx.props.__remixCacheRep = "frame"` (and enforces same-origin `src`).
 */

import { DEFAULT_EDGE_CACHE_ENTRYPOINT } from "./cloudflare-config.ts";
import {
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
import { getActiveScopeEpoch, getActiveUserEpoch } from "./context.ts";
import { buildCanonicalCacheUrl } from "./gateway.ts";
import {
  buildScopeEdgeTag,
  DEFAULT_USER_EPOCH_COOKIE,
  type EpochSecretInput,
  hashScopeIdentifier,
  normalizeEpochSecrets,
  readVerifiedUserEpochOrNull,
} from "./keying.ts";
import type { ExecutionContextLike, VerifiedScopeIdentity } from "./types.ts";

export type RemixResolveFrameContext = {
  currentFrameSrc?: string;
};

/** Exact signature accepted by `@remix-run/component` `renderToStream(node, { resolveFrame })`. */
export type RemixResolveFrameFn = (
  src: string,
  target?: string,
  context?: RemixResolveFrameContext
) => Promise<string | ReadableStream<Uint8Array>>;

export type EdgeFramePolicy =
  | { scope: "public" }
  | { scope: "segment"; id: string }
  | { scope: "user"; id?: string; channel?: string; epoch?: string }
  | { scope: "tenant"; id?: string; channel?: string; epoch?: string }
  | { scope: "uncached" };

export type ResolvedFrameAuth = {
  userId?: string | null;
  tenantId?: string | null;
  /** Optional explicit epoch override (e.g. from a SQLite Durable Object or session claim). */
  epoch?: string | null;
};

export type EdgeFrameResolverOptions<
  TEnv = unknown,
  TProps extends Record<string, unknown> = Record<string, string>,
> = {
  /** Incoming parent HTTP request (used for origin resolution, auth, and Cookie-Epoch). */
  parentRequest: Request;
  /** Worker `env` bindings. */
  env: TEnv;
  /** Worker `ExecutionContext` (carrying `ctx.exports.EdgeCache`). */
  ctx: ExecutionContextLike;
  /**
   * Direct in-process router fetch used for `scope: "uncached"`, missing auth,
   * or local dev when `ctx.exports.EdgeCache` is absent.
   */
  fallbackFetch: (request: Request) => Promise<Response> | Response;
  /**
   * Classify each `<Frame src="...">` into `"public"`, `"segment"`, `"user"`,
   * `"tenant"`, or `"uncached"`. Defaults to `"uncached"` (fail closed).
   */
  classifyFrame: (
    frameUrl: URL,
    info: {
      src: string;
      target?: string;
      parentRequest: Request;
      env: TEnv;
    }
  ) => Promise<EdgeFramePolicy> | EdgeFramePolicy;
  /**
   * Optional async auth resolver used when `classifyFrame` returns
   * `{ scope: "user" }` or `{ scope: "tenant" }` without an explicit `id`.
   */
  resolveAuth?: (
    parentRequest: Request,
    env: TEnv
  ) => Promise<ResolvedFrameAuth | null> | ResolvedFrameAuth | null;
  /** Optional base variant `props` (e.g. `{ surface, locale }`) forwarded to `EdgeCache`. */
  props?: TProps | ((frameUrl: URL) => TProps);
  /** HMAC secret (or `[activeSecret, ...oldSecrets]`) used to verify `__u_ep` / `__rc_ep` cookies and hash `scope` tokens. */
  scopeHashSecret?:
    | EpochSecretInput
    | ((env: TEnv) => EpochSecretInput | null | undefined);
  /** Signed cookie name for per-user RYOW epochs. Defaults to `"__u_ep"`. Pass `false` to disable. */
  epochCookie?: string | false;
  /** Cached entrypoint export name (defaults to `"EdgeCache"`). */
  edgeEntrypoint?: string;
  /** Deploy version ID folded into `ctx.props.__remixCacheVersion` (auto-rotates frames on UI deploy). */
  versionId?: string | null;
  /** Cache environment partition (defaults to `env.REMIX_CACHE_ENV` if present). */
  cacheEnv?: string | null;
  /**
   * When `true`, returns `response.body` (`ReadableStream<Uint8Array>`) for
   * zero-copy streaming when available; otherwise returns `await response.text()`.
   * Defaults to `true`.
   */
  streamBody?: boolean;
};

/**
 * Create a Remix 3 `resolveFrame(src, target, context)` handler backed by
 * Cloudflare `ctx.exports.EdgeCache`.
 *
 * Plugs straight into `renderToStream(element, { resolveFrame })` so public,
 * cohort, and authenticated `<Frame>` islands hit regional Tiered Cache with
 * request coalescing and stream inside ONE single HTTP response.
 */
export function createEdgeFrameResolver<
  TEnv = unknown,
  TProps extends Record<string, unknown> = Record<string, string>,
>(options: EdgeFrameResolverOptions<TEnv, TProps>): RemixResolveFrameFn {
  const parentUrl = new URL(options.parentRequest.url);
  const edgeName = options.edgeEntrypoint ?? DEFAULT_EDGE_CACHE_ENTRYPOINT;
  const streamBody = options.streamBody ?? true;

  let cachedAuthPromise: Promise<ResolvedFrameAuth | null> | null = null;
  const loadAuthOnce = (): Promise<ResolvedFrameAuth | null> => {
    if (!cachedAuthPromise) {
      cachedAuthPromise = options.resolveAuth
        ? Promise.resolve(
            options.resolveAuth(options.parentRequest, options.env)
          )
        : Promise.resolve(null);
    }
    return cachedAuthPromise;
  };

  const resolveSecret = (): EpochSecretInput | null => {
    if (!options.scopeHashSecret) return null;
    const raw =
      typeof options.scopeHashSecret === "function"
        ? options.scopeHashSecret(options.env)
        : options.scopeHashSecret;
    return normalizeEpochSecrets(raw).length > 0 ? raw! : null;
  };

  const resolvedCacheEnv =
    options.cacheEnv !== undefined
      ? options.cacheEnv?.trim() || null
      : typeof (options.env as { REMIX_CACHE_ENV?: unknown } | null)
            ?.REMIX_CACHE_ENV === "string"
        ? (options.env as { REMIX_CACHE_ENV: string }).REMIX_CACHE_ENV.trim() ||
          null
        : null;

  const returnBody = async (
    res: Response
  ): Promise<string | ReadableStream<Uint8Array>> => {
    if (streamBody && res.body) {
      return res.body;
    }
    return await res.text();
  };

  return async (
    src: string,
    target?: string,
    _context?: RemixResolveFrameContext
  ): Promise<string | ReadableStream<Uint8Array>> => {
    const frameUrl = new URL(src, parentUrl.origin);
    // Security guardrail matching Remix 3 default resolver: never SSRF cross-origin URLs.
    if (frameUrl.origin !== parentUrl.origin) {
      throw new Error(
        `createEdgeFrameResolver: cross-origin frame "${frameUrl.origin}" is not allowed (expected "${parentUrl.origin}").`
      );
    }

    const policy = await options.classifyFrame(frameUrl, {
      src,
      target,
      parentRequest: options.parentRequest,
      env: options.env,
    });

    const cleanTarget = target?.trim() ? target.trim().slice(0, 128) : null;

    const buildFallbackRequest = (): Request => {
      const headers = new Headers(options.parentRequest.headers);
      headers.set("x-remix-frame", "true");
      headers.set("accept", "text/html");
      headers.delete("range");
      headers.delete("x-remix-top-frame-src");
      if (cleanTarget) {
        headers.set("x-remix-target", cleanTarget);
      } else {
        headers.delete("x-remix-target");
      }
      return new Request(frameUrl.toString(), { method: "GET", headers });
    };

    if (policy.scope === "uncached") {
      return returnBody(await options.fallbackFetch(buildFallbackRequest()));
    }

    const secret = resolveSecret();
    const baseProps =
      typeof options.props === "function"
        ? options.props(frameUrl)
        : (options.props ?? ({} as TProps));

    const enrichedProps: Record<string, unknown> = {
      ...baseProps,
      [REMIX_CACHE_INTERNAL_REP_PROP]: "frame",
      ...(cleanTarget
        ? { [REMIX_CACHE_INTERNAL_TARGET_PROP]: cleanTarget }
        : {}),
      ...(resolvedCacheEnv
        ? { [REMIX_CACHE_INTERNAL_ENV_PROP]: resolvedCacheEnv }
        : {}),
      ...(options.versionId
        ? { [REMIX_CACHE_INTERNAL_VERSION_PROP]: options.versionId }
        : {}),
    };

    if (policy.scope === "public") {
      enrichedProps[REMIX_CACHE_INTERNAL_LANE_PROP] = "frame-public";
    } else if (policy.scope === "segment") {
      const cleanId = policy.id.trim();
      if (!cleanId) {
        return returnBody(await options.fallbackFetch(buildFallbackRequest()));
      }
      const cohortKey = hashScopeIdentifier("segment", cleanId, secret);
      enrichedProps[REMIX_CACHE_INTERNAL_LANE_PROP] = "frame-public";
      enrichedProps[REMIX_CACHE_INTERNAL_COHORT_PROP] = cohortKey;
    } else {
      // `scope: "user" | "tenant"`
      const auth = policy.id ? null : await loadAuthOnce();
      const rawId =
        policy.id ??
        (policy.scope === "user" ? auth?.userId : auth?.tenantId) ??
        null;
      const cleanId = rawId?.trim() || null;
      if (!cleanId) {
        // Fail closed: unauthenticated caller runs uncached fallback directly.
        return returnBody(await options.fallbackFetch(buildFallbackRequest()));
      }

      const channel = policy.channel?.trim() || "default";
      const activeScopeEpoch = getActiveScopeEpoch(cleanId, channel);
      let rawEpoch =
        activeScopeEpoch ?? (policy.epoch?.trim() || auth?.epoch?.trim() || "");
      if (!rawEpoch) {
        if (policy.scope === "user" && options.epochCookie !== false) {
          const cookieName =
            typeof options.epochCookie === "string"
              ? options.epochCookie
              : DEFAULT_USER_EPOCH_COOKIE;
          const activeEpoch = getActiveUserEpoch(cleanId);
          const verified =
            activeEpoch ??
            readVerifiedUserEpochOrNull(
              options.parentRequest,
              cleanId,
              secret,
              cookieName
            );
          if (!verified) {
            // Never cache under a static `"0"` fallback when the signed epoch
            // cookie is missing or expired (prevents post-mutation downgrade).
            return returnBody(
              await options.fallbackFetch(buildFallbackRequest())
            );
          }
          rawEpoch = verified;
        } else {
          rawEpoch = "0";
        }
      }
      const epoch = channel === "default" ? rawEpoch : `${channel}@${rawEpoch}`;

      const scopeKey = hashScopeIdentifier(
        policy.scope,
        `${cleanId}:${epoch}`,
        secret
      );
      const verified: VerifiedScopeIdentity = {
        scope: policy.scope,
        id: cleanId,
        epoch,
        scopeKey,
        edgeTag: buildScopeEdgeTag(policy.scope, cleanId, secret),
      };
      enrichedProps[REMIX_CACHE_INTERNAL_LANE_PROP] = "frame-private";
      enrichedProps[REMIX_CACHE_INTERNAL_SCOPE_PROP] = scopeKey;
      enrichedProps[REMIX_CACHE_INTERNAL_SCOPE_IDENTITY_PROP] = verified;
    }

    const fetcher = resolveEntrypointFetcher(
      options.ctx,
      edgeName,
      enrichedProps
    );
    if (!fetcher) {
      return returnBody(await options.fallbackFetch(buildFallbackRequest()));
    }

    // Never forward Cookie, Authorization, Range, or X-Remix-Top-Frame-Src into `EdgeCache`!
    const cleanHeaders: Record<string, string> = {
      "x-remix-frame": "true",
      accept: "text/html",
    };
    if (cleanTarget) {
      cleanHeaders["x-remix-target"] = cleanTarget;
    }
    const cleanReq = new Request(frameUrl.toString(), {
      method: "GET",
      headers: cleanHeaders,
    });
    const canonicalKey = buildCanonicalCacheUrl(cleanReq);
    const cachedRes = await fetcher.fetch(cleanReq, {
      cf: { cacheKey: canonicalKey },
    });
    return returnBody(cachedRes);
  };
}
