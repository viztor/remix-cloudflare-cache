/**
 * Declarative Cache Rules Engine (`rules.ts`).
 *
 * Pure, runtime-agnostic rule compiler for Remix 3 applications (zero R2 store
 * or Workers Cache API runtime coupling; scoped response storage lives in
 * `scoped-store.ts` on `remix-cloudflare-cache/cloudflare`).
 *
 * Supports:
 * - Dynamic parameterized route matching (`/co/:slug`, `/badge/:slug.svg`, `/places/*path`)
 * - Locale-prefix-aware matching (one rule covers `/co/:slug` and `/zh/co/:slug`)
 * - Per-rule query governance (`"ignore"`, `"allowlist"`, `"all"`)
 * - Dynamic tag derivation from matched params, query, and scope
 * - Per-engine and per-rule `enabled: false` kill-switches
 * - Six explicit auth/isolation scopes (`"public"`, `"public-ignore-auth"`,
 *   `"user"`, `"tenant"`, `"segment"`, `"private"`).
 */

import { getRotatedEpoch } from "./context.ts";
import {
  buildUserEpochSetCookie,
  DEFAULT_USER_EPOCH_COOKIE,
  readVerifiedUserEpochOrNull,
} from "./cookie-epoch.ts";
import { type EpochSecretInput, normalizeEpochSecrets } from "./crypto.ts";
import { buildCanonicalCacheUrl } from "./gateway.ts";
import type { GatewayRouteDecision } from "./gateway.ts";
import { hasCredentials } from "./http-utils.ts";
import type { I18nRouter } from "./i18n.ts";
import { buildImplicitPathTags } from "./implicit-tags.ts";
import {
  boundCacheKeyLength,
  buildDeterministicCacheKey,
  buildScopeEdgeTag,
  hashScopeIdentifier,
} from "./keying.ts";
import { revalidateTag } from "./tag-manifest.ts";
import type {
  RevalidateTagOptions,
  RevalidateTagResult,
} from "./tag-manifest.ts";
import { resolveCacheLife } from "./types.ts";
import type {
  CacheLife,
  CacheLifeProfileName,
  EdgePolicy,
  PrerenderStrategy,
  VerifiedScopeIdentity,
} from "./types.ts";
import {
  canonicalizePathname,
  canonicalizeQuery,
  matchRoutePattern,
} from "./url-match.ts";
import type { QueryKeyPolicy } from "./url-match.ts";

export type CacheRuleKind = "html" | "frame" | "api" | "private";

export type CacheRuleScope =
  | "public"
  | "public-ignore-auth"
  | "user"
  | "tenant"
  | "segment"
  | "private";

export type CacheRuleStorage =
  | "prerender-and-r2"
  | "r2"
  | "edge-only"
  | "edge-and-r2"
  | "workers-cache-api"
  | "scoped-edge"
  | "scoped-r2"
  | "scoped-cache-api"
  | "private";

export type ResolvedScopeIdentity = {
  /**
   * Verified, opaque identity (e.g. authenticated `userId`, `orgId`, or `"plan:pro"`).
   * Never pass an unverified client header or raw bearer token here.
   */
  id: string;
  /**
   * Optional explicit epoch token (e.g. from a signed session claim or a
   * lightweight SQLite Durable Object for multi-user tenants).
   */
  epoch?: string;
  /** Optional extra invalidation tags automatically bound to this scoped entry (e.g. `["user:u1"]`). */
  tags?: readonly string[];
};

export type RuleMatchContext<TEnv, TProps> = {
  request: Request;
  url: URL;
  env: TEnv;
  props: TProps;
  /** Locale-stripped canonical pathname matched against the rule pattern. */
  canonicalPath: string;
  /** Full canonical pathname (preserving any locale prefix like `/zh/co/foo`). */
  fullPath: string;
  /** Extracted dynamic route params (e.g. `{ slug: "acme-chair" }`). */
  params: Record<string, string>;
  /** Canonical sorted query string (without leading `?`). */
  canonicalQuery: string;
  /** Resolved active locale when `i18n` is configured on the engine, or `null`. */
  locale: string | null;
  /** Resolved verified scope identity when `scope` is `"user" | "tenant" | "segment"`. */
  scopeIdentity: ResolvedScopeIdentity | null;
};

export type CacheRuleDefinition<
  TEnv = unknown,
  TProps = Record<string, string>,
> = {
  /** Toggle this individual rule on or off (`false` skips the rule during evaluation). Defaults to `true`. */
  enabled?: boolean;
  /** Human-readable rule name (useful for debugging and observability). */
  name: string;
  /**
   * Route matcher:
   * - `string` or `string[]`: route pattern(s) like `"/co/:slug"`, `"/badge/:slug.svg"`, `"/guides/*"`
   * - `RegExp`: tested against the canonical pathname
   * - Function: custom predicate `(ctx) => boolean`
   */
  match:
    | string
    | readonly string[]
    | RegExp
    | ((input: {
        request: Request;
        url: URL;
        canonicalPath: string;
        env: TEnv;
        props: TProps;
      }) => boolean);
  /** Allowed HTTP methods for this rule. Defaults to `["GET", "HEAD"]`. */
  methods?: readonly string[];
  /** Target surface: `"html"` (`PageCache`), `"frame"` (Remix 3 `<Frame>` HTML fragment on dedicated `/frames/*` URL, auto `X-Robots-Tag: noindex`), `"api"` (`DataCache` or scoped API/OG/SVG), or `"private"`. */
  kind: CacheRuleKind;
  /** Backing storage tier for this rule. */
  storage?: CacheRuleStorage;
  /** False runs in place. True keeps the cached call for listed snapshots. Neither overrides an app-wide disable. */
  edgeCache?: boolean;
  /** For `prerender-and-r2` HTML: override the app's snapshot strategy. SWR uses this rule's `life` or `policy`. */
  prerenderStrategy?: PrerenderStrategy;
  /** Auth & isolation scope. Defaults to `"public"`. */
  scope?: CacheRuleScope;
  /** Query parameter keying policy. Defaults to `{ mode: "all", stripTracking: true }`. */
  query?: QueryKeyPolicy;
  /** Shorthand for scalar case-sensitive query allowlisting (first value wins). */
  allowParams?: readonly string[];
  /** Lowercase extracted dynamic params (boolean or explicit list of param names). */
  lowercaseParams?: boolean | readonly string[];
  /** Freshness/SWR policy (`EdgePolicy`, `CacheLife` profile, or dynamic builder). */
  policy?:
    | EdgePolicy
    | CacheLifeProfileName
    | CacheLife
    | ((ctx: RuleMatchContext<TEnv, TProps>) => EdgePolicy);
  /** Shorthand alias for `policy` accepting a `CacheLife` profile (`"minutes"`, `"hours"`, etc.) or `{ revalidate, expire }`. */
  life?: CacheLifeProfileName | CacheLife;
  /** Static or dynamically derived cache tags (e.g. `({ params }) => ["co", \`co:${params.slug}\`]`). */
  tags?:
    | readonly string[]
    | ((ctx: RuleMatchContext<TEnv, TProps>) => readonly string[]);
  /** Explicit `Vary` headers (wildcards `"*"` are ignored). */
  vary?: readonly string[];
  /**
   * Required for `scope: "user" | "tenant" | "segment"`: synchronously resolve
   * the verified identity from the request/env/props. Returning `null` fails
   * closed to uncached `"private"`.
   */
  resolveScope?: (
    ctx: Omit<RuleMatchContext<TEnv, TProps>, "scopeIdentity">
  ) => ResolvedScopeIdentity | null;
  /** Optional explicit cache key builder overriding the default multi-dimension key. */
  buildKey?: (ctx: RuleMatchContext<TEnv, TProps>) => string;
  /** Optional custom browser `Cache-Control` for scoped caches (always forced `private`). */
  privateBrowserMaxAgeSec?: number;
  /**
   * Signed cookie name used for O(1) `$0` per-user Read-Your-Own-Writes
   * invalidation on `scope: "user"` rules (defaults to `"__u_ep"`).
   * Set to `false` to disable automatic Cookie-Epoch keying on this rule.
   */
  epochCookie?: string | false;
  /**
   * When `true`, authenticated `scope: "user"` requests arriving without a
   * valid, unexpired signed epoch cookie bypass cache (`private, no-store`)
   * and receive a freshly minted `Set-Cookie` instead of falling back to a
   * static `"0"` epoch (prevents stale reads if a client drops the cookie).
   * Defaults to `true` for `storage: "scoped-edge"` and `false` for legacy
   * `scoped-cache-api`.
   */
  requireVerifiedEpoch?: boolean;
  /** TTL (`Max-Age` & signed token expiration) in seconds when auto-minting missing epoch cookies. Defaults to `120`. */
  epochMaxAgeSec?: number;
  /** Per-rule override to enable/disable O(1) implicit path/page/layout tags (`_rt:...`). */
  implicitPathTags?: boolean;
};

export type CacheRuleEngineOptions<TEnv, TProps> = {
  /** Master kill-switch (`false` forces `evaluate()` to return uncached `"engine-disabled"` private decisions). Defaults to `true`. */
  enabled?: boolean;
  /** Generation string for HTML keys (e.g. `"v4"`). Defaults to `"v1"`. */
  htmlGeneration?: string;
  /** Schema version string for Public & Scoped API keys (e.g. `"api-v1"`). Defaults to `"api-v1"`. */
  apiGeneration?: string;
  /** Extract variant key segments from `props` (e.g. `(p) => [p.surface, p.locale]`). */
  variantFromProps?: (props: TProps) => readonly string[];
  /**
   * Optional `createI18nRouter(...)` instance (`false` / `null` disables i18n).
   */
  i18n?:
    | Pick<I18nRouter, "stripLocalePrefix" | "resolveRequest" | "defaultLocale">
    | false
    | null;
  /**
   * Optional locale-prefix stripper so one rule (`"/products/:slug"`) matches both
   * `"/products/acme-chair"` and `"/zh/products/acme-chair"` while preserving full path in the key.
   */
  stripLocalePrefix?: (pathname: string) => string;
  /**
   * Automatically attach Next.js-style O(1) implicit path/page/layout tags
   * (`_rt:...`, plus `_rt:loc:<locale>:...` when `i18n` is active) to every
   * matched non-private rule so `revalidatePath(...)` works out of the box.
   */
  implicitPathTags?: boolean;
  /**
   * Return true to bypass public rules. Defaults to bypassing any cookie.
   * Authorization, proxy authorization and Access assertions always bypass
   * `scope: "public"`, even when a custom predicate permits anonymous cookies.
   */
  isAuthenticatedRequest?: (request: Request, env: TEnv) => boolean;
  /**
   * Secret (or `[activeSecret, ...oldSecrets]`, e.g. `env.SESSION_SECRET`) used
   * to HMAC-SHA-256 hash user/tenant scope identifiers and verify `__u_ep` / `__rc_ep` cookies.
   */
  scopeHashSecret?:
    | EpochSecretInput
    | ((env: TEnv) => EpochSecretInput | null | undefined);
  /** Default fallback policy when a matched rule omits `policy`. */
  defaultPolicy?: EdgePolicy;
  /** Default route tags always prepended to matched rules (e.g. `["myapp"]`). */
  baseTags?: readonly string[];
};

export type EvaluatedCacheRule<TProps = Record<string, string>> = {
  ruleName: string;
  /** Matched string route pattern (e.g. `"/co/:slug"`) when matched via string pattern(s). */
  matchedPattern: string | null;
  kind: CacheRuleKind;
  storage: CacheRuleStorage;
  edgeCache?: boolean;
  prerenderStrategy?: PrerenderStrategy;
  scope: CacheRuleScope;
  /** Hashed scope token (`"public"`, `"user-a1b2..."`, `"tenant-c3d4..."`, `"private"`). */
  scopeKey: string;
  /** Epoch-folded HMAC key used to partition `scoped-edge` entries in `EdgeCache` `ctx.props`. */
  edgeScopeKey: string;
  /** Epoch-independent hashed edge `Cache-Tag` (`user-<hmac16>` / `tenant-<hmac16>`) for multi-device webhook purges. */
  scopeEdgeTag: string | null;
  /** Verified epoch nonce folded into scoped Cache API / `scoped-edge` keys (`"0"` when unset/initial). */
  scopeEpoch: string;
  /** True when a strict Cookie-Epoch rule bypassed cache due to a missing/expired epoch cookie. */
  missingUserEpoch: boolean;
  /** Freshly minted signed `Set-Cookie` header to attach on bypass when `missingUserEpoch` is true. */
  mintEpochSetCookie: string | null;
  /** Verified raw identity (kept in-memory only; never written into keys). */
  scopeIdentity: ResolvedScopeIdentity | null;
  /** Active locale resolved by `i18n` when configured, or `null`. */
  locale: string | null;
  params: Record<string, string>;
  canonicalPath: string;
  fullPath: string;
  canonicalQuery: string;
  /** Canonical HTTPS URL for `cf.cacheKey` without mutating `request.url`. */
  canonicalCacheUrl: string;
  cacheKey: string;
  policy: EdgePolicy;
  tags: string[];
  vary: string[];
  props: TProps;
  privateBrowserMaxAgeSec: number;
};

const FALLBACK_POLICY: EdgePolicy = {
  freshSec: 300,
  staleSec: 3_600,
  staleIfErrorSec: 86_400,
  browser: "public, max-age=0, must-revalidate",
};

function resolveRulePolicy<TEnv, TProps>(
  raw: CacheRuleDefinition<TEnv, TProps>["policy"],
  ctx: RuleMatchContext<TEnv, TProps>,
  fallback: EdgePolicy,
  isScopedPrivate: boolean
): EdgePolicy {
  let base: EdgePolicy;
  if (!raw) {
    base = fallback;
  } else if (typeof raw === "function") {
    base = raw(ctx);
  } else if (typeof raw === "string" || "revalidate" in raw) {
    const life = resolveCacheLife(raw);
    base = {
      freshSec: life.revalidate,
      staleSec: Math.max(0, life.expire - life.revalidate),
      staleIfErrorSec: 86_400,
      browser: isScopedPrivate
        ? "private, max-age=0, must-revalidate"
        : "public, max-age=0, must-revalidate",
    };
  } else {
    base = raw;
  }

  if (isScopedPrivate) {
    return {
      ...base,
      browser: "private, max-age=0, must-revalidate",
    };
  }
  return base;
}

function defaultStorageFor(
  kind: CacheRuleKind,
  scope: CacheRuleScope
): CacheRuleStorage {
  if (kind === "private" || scope === "private") return "private";
  if (scope === "segment") {
    return kind === "html" || kind === "frame" ? "r2" : "edge-only";
  }
  if (scope === "user" || scope === "tenant") {
    return "scoped-cache-api";
  }
  return kind === "html" || kind === "frame" ? "r2" : "edge-only";
}

function matchSinglePattern(
  matcher: CacheRuleDefinition["match"],
  input: {
    request: Request;
    url: URL;
    canonicalPath: string;
    env: unknown;
    props: unknown;
  },
  lowercaseParams?: boolean | readonly string[]
):
  | { matched: true; params: Record<string, string>; pattern: string | null }
  | { matched: false } {
  if (typeof matcher === "string") {
    const m = matchRoutePattern(matcher, input.canonicalPath, {
      lowercaseParams,
    });
    return m.matched ? { ...m, pattern: matcher } : m;
  }
  if (Array.isArray(matcher)) {
    for (const pat of matcher) {
      const m = matchRoutePattern(pat, input.canonicalPath, {
        lowercaseParams,
      });
      if (m.matched) return { ...m, pattern: pat };
    }
    return { matched: false };
  }
  if (matcher instanceof RegExp) {
    const exec = matcher.exec(input.canonicalPath);
    if (!exec) return { matched: false };
    const params: Record<string, string> = {};
    if (exec.groups) {
      for (const [k, v] of Object.entries(exec.groups)) {
        if (v !== undefined) {
          params[k] =
            lowercaseParams === true ||
            (Array.isArray(lowercaseParams) && lowercaseParams.includes(k))
              ? v.toLowerCase()
              : v;
        }
      }
    }
    return { matched: true, params, pattern: null };
  }
  return (matcher as (i: typeof input) => boolean)(input)
    ? { matched: true, params: {}, pattern: null }
    : { matched: false };
}

export type CacheRuleEngine<TEnv, TProps> = {
  /** Evaluate a request against the ordered rule table (first match wins). */
  evaluate(
    request: Request,
    env: TEnv,
    props: TProps,
    evaluateOptions?: {
      preverifiedCohort?: string | null;
      preverifiedScope?: VerifiedScopeIdentity | null;
    }
  ): EvaluatedCacheRule<TProps>;
  /**
   * Convert an evaluated rule into a `createCloudflareRemixGateway` decision.
   *
   * Note: `"user"`, `"tenant"`, and `"segment"` rules (except `"scoped-edge"`
   * and edge cohorts) return `{ kind: "private" }` for the outer Workers Cache
   * gateway so they NEVER enter shared public edge cache — run them through
   * `serveScopedApiWithStore()` inside `handlePrivate`.
   */
  toGatewayDecision(
    evaluated: EvaluatedCacheRule<TProps>
  ): GatewayRouteDecision<TProps>;
  /**
   * O(1) scoped invalidator bound to this engine's `scopeHashSecret` (uses the
   * secret-salted HMAC scope tag so raw user/tenant IDs never enter R2 keys).
   */
  invalidateScope(
    scopeKind: "user" | "tenant" | "segment",
    scopeId: string,
    env: TEnv,
    options?: Omit<RevalidateTagOptions, "targets"> & {
      targets?: readonly string[];
    }
  ): Promise<RevalidateTagResult>;
};

/**
 * Compile an ordered, user-defined cache rule table for Remix 3.
 */
export function defineCacheRules<
  TEnv = unknown,
  TProps = Record<string, string>,
>(
  rules: readonly CacheRuleDefinition<TEnv, TProps>[],
  options?: CacheRuleEngineOptions<TEnv, TProps>
): CacheRuleEngine<TEnv, TProps> {
  const engineEnabled = options?.enabled !== false;
  const activeI18n = options?.i18n ? options.i18n : null;
  const htmlGen = options?.htmlGeneration ?? "v1";
  const apiGen = options?.apiGeneration ?? "api-v1";
  const defaultPolicy = options?.defaultPolicy ?? FALLBACK_POLICY;
  const baseTags = options?.baseTags ?? [];

  for (const rule of rules) {
    if (
      rule.kind === "frame" &&
      rule.vary?.some((h) => h.trim().toLowerCase() === "x-remix-frame")
    ) {
      throw new Error(
        `defineCacheRules: rule "${rule.name}" (kind: "frame") must not set Vary: X-Remix-Frame. Cloudflare Workers Cache fragments or bypasses on custom Vary headers — serve Remix 3 <Frame> fragments from dedicated URLs (e.g. "/frames/*") instead.`
      );
    }
  }

  const evaluate = (
    request: Request,
    env: TEnv,
    props: TProps,
    evaluateOptions?: {
      preverifiedCohort?: string | null;
      preverifiedScope?: VerifiedScopeIdentity | null;
    }
  ): EvaluatedCacheRule<TProps> => {
    const url = new URL(request.url);
    const method = request.method.toUpperCase();
    const resolvedLocale = activeI18n
      ? activeI18n.resolveRequest(request)
      : null;
    const fullPath =
      resolvedLocale?.fullPath ?? canonicalizePathname(url.pathname);
    const canonicalPath = resolvedLocale
      ? resolvedLocale.canonicalPath
      : options?.stripLocalePrefix
        ? canonicalizePathname(options.stripLocalePrefix(fullPath))
        : fullPath;
    const activeLocale = resolvedLocale?.locale ?? null;

    const makePrivate = (
      ruleName: string,
      params: Record<string, string> = {},
      matchedPattern: string | null = null
    ): EvaluatedCacheRule<TProps> => ({
      ruleName,
      matchedPattern,
      kind: "private",
      storage: "private",
      scope: "private",
      scopeKey: "private",
      edgeScopeKey: "private",
      scopeEdgeTag: null,
      scopeEpoch: "0",
      missingUserEpoch: false,
      mintEpochSetCookie: null,
      scopeIdentity: null,
      locale: activeLocale,
      params,
      canonicalPath,
      fullPath,
      canonicalQuery: "",
      canonicalCacheUrl: `${url.origin}${fullPath}`,
      cacheKey: "",
      policy: {
        freshSec: 0,
        staleSec: 0,
        staleIfErrorSec: 0,
        browser: "private, no-store",
      },
      tags: [],
      vary: [],
      props,
      privateBrowserMaxAgeSec: 0,
    });

    if (!engineEnabled) {
      return makePrivate("engine-disabled");
    }

    const isAuthed =
      hasCredentials(request.headers, !!options?.isAuthenticatedRequest) ||
      options?.isAuthenticatedRequest?.(request, env);

    for (const rule of rules) {
      if (rule.enabled === false) continue;
      const allowedMethods = rule.methods ?? ["GET", "HEAD"];
      if (!allowedMethods.map((m) => m.toUpperCase()).includes(method)) {
        continue;
      }

      const match = matchSinglePattern(
        rule.match as CacheRuleDefinition["match"],
        { request, url, canonicalPath, env, props },
        rule.lowercaseParams
      );
      if (!match.matched) continue;

      const scope: CacheRuleScope = rule.scope ?? "public";
      if (rule.kind === "private" || scope === "private") {
        return makePrivate(rule.name, match.params, match.pattern);
      }

      // Public rules bypass to private when auth/session cookies are present.
      if (scope === "public" && isAuthed) {
        return makePrivate(
          `${rule.name}:auth-bypass`,
          match.params,
          match.pattern
        );
      }

      const canonicalQuery = rule.allowParams
        ? (() => {
            if (rule.allowParams.length === 0) return "";
            const out = new URLSearchParams();
            for (const name of [...new Set(rule.allowParams)].sort()) {
              if (url.searchParams.has(name)) {
                out.set(name, url.searchParams.get(name) ?? "");
              }
            }
            return out.toString();
          })()
        : canonicalizeQuery(url.searchParams, rule.query);
      const baseCtx = {
        request,
        url,
        env,
        props,
        canonicalPath,
        fullPath,
        params: match.params,
        canonicalQuery,
        locale: activeLocale,
      };

      const storage = rule.storage ?? defaultStorageFor(rule.kind, scope);
      let scopeIdentity: ResolvedScopeIdentity | null = null;
      let scopeKey = "public";
      let edgeScopeKey = "public";
      let scopeEdgeTag: string | null = null;
      let scopeEpoch = "0";
      let missingUserEpoch = false;
      let mintEpochSetCookie: string | null = null;
      const isScopedPrivate =
        scope === "user" || scope === "tenant" || scope === "segment";
      const preverifiedCohort =
        scope === "segment" && evaluateOptions?.preverifiedCohort
          ? evaluateOptions.preverifiedCohort
          : null;
      const preverifiedScope =
        (scope === "user" || scope === "tenant") &&
        evaluateOptions?.preverifiedScope &&
        evaluateOptions.preverifiedScope.scope === scope
          ? evaluateOptions.preverifiedScope
          : null;

      if (isScopedPrivate) {
        if (preverifiedScope) {
          scopeKey = preverifiedScope.scopeKey;
          edgeScopeKey = preverifiedScope.scopeKey;
          scopeEdgeTag = preverifiedScope.edgeTag ?? null;
          scopeEpoch = preverifiedScope.epoch;
          scopeIdentity = {
            id: preverifiedScope.id,
            epoch: preverifiedScope.epoch,
          };
        } else if (preverifiedCohort) {
          scopeKey = preverifiedCohort;
          edgeScopeKey = preverifiedCohort;
          scopeIdentity = { id: preverifiedCohort };
        } else {
          scopeIdentity = rule.resolveScope ? rule.resolveScope(baseCtx) : null;
          // Fail closed: never cache under a missing/unverified user or tenant id.
          if (!scopeIdentity || !scopeIdentity.id.trim()) {
            return makePrivate(
              `${rule.name}:unscoped-bypass`,
              match.params,
              match.pattern
            );
          }
          const secret =
            typeof options?.scopeHashSecret === "function"
              ? options.scopeHashSecret(env)
              : options?.scopeHashSecret;
          scopeKey = hashScopeIdentifier(scope, scopeIdentity.id, secret);
          if (scope === "user" || scope === "tenant") {
            scopeEdgeTag = buildScopeEdgeTag(scope, scopeIdentity.id, secret);
          }
          // Same-request rotations are newer than the original session claims.
          const rotated = getRotatedEpoch(scope, scopeIdentity.id);
          const resolvedEpoch = rotated ?? scopeIdentity.epoch?.trim();
          if (resolvedEpoch) {
            scopeEpoch = resolvedEpoch;
          } else if (scope === "user" && rule.epochCookie !== false) {
            const cookieName =
              typeof rule.epochCookie === "string"
                ? rule.epochCookie
                : DEFAULT_USER_EPOCH_COOKIE;
            const strictEpoch =
              rule.requireVerifiedEpoch ?? storage === "scoped-edge";
            const verifiedEpoch = readVerifiedUserEpochOrNull(
              request,
              scopeIdentity.id,
              secret,
              cookieName
            );
            if (verifiedEpoch) {
              scopeEpoch = verifiedEpoch;
            } else if (strictEpoch) {
              missingUserEpoch = true;
              if (normalizeEpochSecrets(secret).length > 0 && secret) {
                mintEpochSetCookie = buildUserEpochSetCookie(
                  scopeIdentity.id,
                  secret,
                  {
                    cookieName,
                    maxAgeSec: rule.epochMaxAgeSec ?? 120,
                  }
                ).headerValue;
              }
            } else {
              scopeEpoch = "0";
            }
          }
          edgeScopeKey =
            scope === "user" || scope === "tenant"
              ? hashScopeIdentifier(
                  scope,
                  `${scopeIdentity.id}:${scopeEpoch}`,
                  secret
                )
              : scopeKey;
        }
      }

      const fullCtx: RuleMatchContext<TEnv, TProps> = {
        ...baseCtx,
        scopeIdentity,
      };
      const isEdgeCohortStorage =
        scope === "segment" &&
        storage !== "scoped-cache-api" &&
        storage !== "scoped-r2" &&
        storage !== "private";
      const isScopedEdgeStorage =
        (scope === "user" || scope === "tenant") && storage === "scoped-edge";
      const policy = resolveRulePolicy(
        rule.policy ?? rule.life,
        fullCtx,
        defaultPolicy,
        isScopedPrivate && !isEdgeCohortStorage && !isScopedEdgeStorage
      );
      const variant = options?.variantFromProps
        ? options.variantFromProps(props)
        : [];
      const generation =
        rule.kind === "html" || rule.kind === "frame" ? htmlGen : apiGen;
      const cacheKey = rule.buildKey
        ? boundCacheKeyLength(rule.buildKey(fullCtx))
        : buildDeterministicCacheKey({
            generation,
            variant,
            scope: scopeKey,
            pathname: fullPath,
            query: canonicalQuery,
          });

      const ruleTags =
        typeof rule.tags === "function"
          ? rule.tags(fullCtx)
          : (rule.tags ?? []);
      const scopeTags: string[] = [];
      if (isScopedPrivate && scopeIdentity) {
        scopeTags.push(`scope:${scopeKey}`);
        const shaTag = `scope:${hashScopeIdentifier(scope, scopeIdentity.id)}`;
        if (shaTag !== `scope:${scopeKey}`) {
          scopeTags.push(shaTag);
        }
        if (scopeIdentity.tags) scopeTags.push(...scopeIdentity.tags);
      }
      const emitImplicit =
        rule.implicitPathTags ?? options?.implicitPathTags ?? false;
      const implicitTags = emitImplicit
        ? buildImplicitPathTags(fullPath, {
            routePattern: match.pattern ?? undefined,
            locale: activeLocale,
            i18n: activeI18n ?? undefined,
            stripLocalePrefix: options?.stripLocalePrefix,
          })
        : [];
      const tags = [
        ...new Set(
          [...baseTags, ...ruleTags, ...scopeTags, ...implicitTags].filter(
            Boolean
          )
        ),
      ];
      const vary = [
        ...new Set(
          (rule.vary ?? []).map((v) => v.trim()).filter((v) => v && v !== "*")
        ),
      ];

      const canonicalCacheUrl = buildCanonicalCacheUrl(request, {
        canonicalPath: fullPath,
        canonicalQuery,
      });

      return {
        ruleName: rule.name,
        matchedPattern: match.pattern,
        kind: rule.kind,
        storage,
        ...(rule.edgeCache !== undefined && { edgeCache: rule.edgeCache }),
        ...(rule.prerenderStrategy && {
          prerenderStrategy: rule.prerenderStrategy,
        }),
        scope,
        scopeKey,
        edgeScopeKey,
        scopeEdgeTag,
        scopeEpoch,
        missingUserEpoch,
        mintEpochSetCookie,
        scopeIdentity,
        locale: activeLocale,
        params: match.params,
        canonicalPath,
        fullPath,
        canonicalQuery,
        canonicalCacheUrl,
        cacheKey,
        policy,
        tags,
        vary,
        props,
        privateBrowserMaxAgeSec: Math.max(
          0,
          Math.floor(rule.privateBrowserMaxAgeSec ?? 0)
        ),
      };
    }

    return makePrivate("default-private");
  };

  const toGatewayDecision = (
    evaluated: EvaluatedCacheRule<TProps>
  ): GatewayRouteDecision<TProps> => {
    if (
      evaluated.kind === "private" ||
      evaluated.storage === "private" ||
      evaluated.scope === "private"
    ) {
      return { kind: "private" };
    }
    if (
      (evaluated.scope === "user" || evaluated.scope === "tenant") &&
      evaluated.storage !== "scoped-edge"
    ) {
      return { kind: "private" };
    }
    if (
      evaluated.scope === "segment" &&
      (evaluated.storage === "scoped-cache-api" ||
        evaluated.storage === "scoped-r2")
    ) {
      return { kind: "private" };
    }
    if (evaluated.missingUserEpoch) {
      return {
        kind: "private",
        ...(evaluated.mintEpochSetCookie
          ? { mintEpochSetCookie: evaluated.mintEpochSetCookie }
          : {}),
      };
    }
    const isSegmentEdge = evaluated.scope === "segment";
    const isUserOrTenantEdge =
      (evaluated.scope === "user" || evaluated.scope === "tenant") &&
      evaluated.storage === "scoped-edge" &&
      evaluated.scopeIdentity !== null;
    if (
      (evaluated.scope === "user" || evaluated.scope === "tenant") &&
      !isUserOrTenantEdge
    ) {
      return { kind: "private" };
    }
    const baseFields = {
      props: evaluated.props,
      ...(evaluated.edgeCache !== undefined && {
        edgeCache: evaluated.edgeCache,
      }),
      cacheKey: evaluated.cacheKey,
      canonicalCacheUrl: evaluated.canonicalCacheUrl,
      ...(evaluated.scope === "public-ignore-auth"
        ? { stripAuthHeaders: true }
        : {}),
      ...(isSegmentEdge
        ? {
            cohort: evaluated.scopeKey,
            privateOutward: true,
            privateBrowserMaxAgeSec: evaluated.privateBrowserMaxAgeSec,
            stripAuthHeaders: true,
          }
        : {}),
      ...(isUserOrTenantEdge && evaluated.scopeIdentity
        ? {
            verifiedScope: {
              scope: evaluated.scope as "user" | "tenant",
              id: evaluated.scopeIdentity.id,
              epoch: evaluated.scopeEpoch,
              scopeKey: evaluated.edgeScopeKey,
              ...(evaluated.scopeEdgeTag
                ? { edgeTag: evaluated.scopeEdgeTag }
                : {}),
            },
            privateOutward: true,
            privateOutwardNoStore: true,
            stripAuthHeaders: true,
          }
        : {}),
    };
    if (evaluated.kind === "api") {
      return {
        kind: "api",
        ...baseFields,
      };
    }
    return {
      kind: "html",
      ...baseFields,
      ...(evaluated.kind === "frame"
        ? { representation: "frame" as const }
        : {}),
    };
  };

  const invalidateEngineScope: CacheRuleEngine<
    TEnv,
    TProps
  >["invalidateScope"] = (scopeKind, scopeId, env, invOptions) => {
    const secret =
      typeof options?.scopeHashSecret === "function"
        ? options.scopeHashSecret(env)
        : options?.scopeHashSecret;
    return invalidateScope(scopeKind, scopeId, {
      ...invOptions,
      secret: secret ?? undefined,
    });
  };

  return {
    evaluate,
    toGatewayDecision,
    invalidateScope: invalidateEngineScope,
  };
}

/**
 * Convenience O(1) invalidator for a single user, tenant, or segment's cached
 * API slices (`targets: []` by default so it spends ZERO Workers Cache edge
 * purge budget). Other isolates need durable marker checks or a new epoch.
 *
 * Uses non-reversible hashed scope tags (`scope:user-<hash>`) so raw user IDs,
 * emails, or tenant slugs are NEVER written into R2 `tags/v1/` object keys.
 */
export async function invalidateScope(
  scopeKind: "user" | "tenant" | "segment",
  scopeId: string,
  options?: Omit<RevalidateTagOptions, "targets"> & {
    targets?: readonly string[];
    /** Optional `scopeHashSecret` matching `defineCacheRules` for HMAC-salted scope tags. */
    secret?: EpochSecretInput | null;
  }
): Promise<RevalidateTagResult> {
  const cleanId = scopeId.trim();
  const tag = `scope:${hashScopeIdentifier(scopeKind, cleanId, options?.secret)}`;
  return revalidateTag(tag, {
    mode: "purge",
    targets: [],
    ...options,
  });
}

/** Merge additional tags onto an evaluated rule cleanly (helper for custom controllers). */
export function appendRuleTags<TProps>(
  evaluated: EvaluatedCacheRule<TProps>,
  extraTags: readonly string[]
): EvaluatedCacheRule<TProps> {
  return {
    ...evaluated,
    tags: [
      ...new Set(
        [...evaluated.tags, ...extraTags].map((t) => t.trim()).filter(Boolean)
      ),
    ],
  };
}
