/**
 * Request-scoped Remix 3 `context.cache` controller (`CacheContext`,
 * `CacheContextKey`, `createCacheContext`, `attachCacheContext`) and
 * coordinated multi-channel `ScopeEpochDO` invalidation helpers.
 *
 * Extracted from `action-cache.ts` so custom middlewares, tests, and lightweight
 * runtimes can attach or consume `context.cache` independently of the L1/L2
 * streaming cache pipeline.
 */

import { revalidatePath, updateTag } from "./actions.ts";
import {
  cacheLife,
  cacheTag,
  clearActiveUserEpoch,
  getRequestCacheContext,
  getVerifiedScope,
  noStore,
  setActiveScopeEpoch,
  setActiveUserEpoch,
} from "./context.ts";
import type { InvalidationFenceAdapter } from "./fence.ts";
import {
  prefetchFrames,
  requestCursorStorage,
  resolveFrameData,
  seedFrameData,
} from "./frame-coordination.ts";
import type {
  FrameCoordinationRouterLike,
  FramePrefetchTarget,
  FrameSeed,
  SeedCacheMeta,
} from "./frame-coordination.ts";
import { toUniqueTrimmedList } from "./http-utils.ts";
import {
  buildUserEpochSetCookie,
  DEFAULT_USER_EPOCH_COOKIE,
  type EpochSecretInput,
  generateEpochNonce,
  hashScopeIdentifier,
} from "./keying.ts";
import type { L1CacheAdapter } from "./l1-lru.ts";
import {
  createScopeEpochClient,
  DEFAULT_SCOPE_EPOCH_CHANNEL,
  normalizeScopeEpochChannel,
  SCOPE_EPOCH_WILDCARD_CHANNEL,
} from "./scope-epoch.ts";
import type {
  ScopeEpochClient,
  ScopeEpochNamespaceLike,
} from "./scope-epoch.ts";
import { revalidateTag } from "./tag-manifest.ts";
import type {
  CacheLife,
  CacheLifeProfileName,
  VerifiedScopeIdentity,
} from "./types.ts";

export type CacheInvalidateOptions = {
  /** Tag or list of tags to evict in L1 and invalidate/purge globally in L2. */
  tags?: string | readonly string[];
  /** Pathname or list of pathnames to evict across `_doc` & `target:*` in L1/L2. */
  paths?: string | readonly string[];
  /**
   * Optional list of origins (`https://us.example.com`, `https://cn.example.com`)
   * targeted by `paths` invalidation on multi-domain Workers. Defaults to the
   * current request's `url.origin` (tags always invalidate across all domains).
   */
  origins?: readonly string[];
  /** Named `<Frame>` targets to delete alongside `_doc` in local-PoP `caches.default`. */
  frames?: readonly string[];
  /** Optional durable `CacheStorageAdapter` asset version targeted by `paths` deletion (defaults to `"v1"`). */
  storageVersion?: string;
  /**
   * Invalidation strategy:
   * - `"swr"`: soft background stale-while-revalidate (`invalidate_cache` / `revalidateTag`)
   * - `"purge"` or `"immediate"`: hard eviction (`purge_cache` / `updateTag` / `mode: "purge"`)
   */
  mode?: "swr" | "immediate" | "purge";
  /** Rotate the authenticated user's signed Cookie-Epoch (`__rc_ep` / `__u_ep`) for instant private RYOW. */
  bumpEpoch?: boolean;
  /** Clear the `__rc_ep` cookie on logout and evict the user's private L1 slices. */
  clearEpoch?: boolean;
  /**
   * Bump one or more multi-channel `ScopeEpochDO` channels (and update ALS for
   * same-request `POST` -> `context.render()` read-your-own-writes):
   * - `true`: bump the active scope's `"default"` channel
   * - `"board"`: bump channel `"board"` on the active scope
   * - `["board", "members"]`: bump multiple channels atomically in 1 DO RPC
   * - `{ scopeId?, channel?, channels?, wildcard? }`: explicit target & channels
   */
  scopeEpoch?: ScopeEpochInvalidateInput;
  /** Dispatch global `L2PurgeAdapter` network calls in `ctx.waitUntil()` instead of awaiting (default `false`). */
  background?: boolean;
};

/** Input accepted by `context.cache.invalidate({ scopeEpoch })` and `context.cache.bumpScopeEpoch(...)`. */
export type ScopeEpochInvalidateInput =
  | boolean
  | string
  | readonly string[]
  | {
      /** Target tenant / workspace / scope ID (defaults to active `scopeEpoch.resolveScopeId` or `verifiedScope.id`). */
      scopeId?: string;
      /** Single sub-scope channel (e.g. `"board"`, or `"*"` for O(1) wildcard floor). */
      channel?: string;
      /** Multiple sub-scope channels bumped atomically in 1 DO RPC call. */
      channels?: readonly string[];
      /** Advance the O(1) `"*"` wildcard floor across all current and untouched channels. */
      wildcard?: boolean;
    };

/** First-class multi-channel `ScopeEpochDO` integration for `remixCache()` (`false` disables). */
export type RemixCacheScopeEpochOptions =
  | ScopeEpochClient
  | ScopeEpochNamespaceLike
  | ((
      env: any
    ) => ScopeEpochClient | ScopeEpochNamespaceLike | false | null | undefined)
  | {
      /** Enable/disable `ScopeEpochDO` integration (`false` disables). Defaults to `true`. */
      enabled?: boolean;
      /** Pre-built `ScopeEpochClient` or raw `ScopeEpochDO` namespace binding (or `(env) => ...` resolver). */
      client:
        | ScopeEpochClient
        | ScopeEpochNamespaceLike
        | ((
            env: any
          ) =>
            | ScopeEpochClient
            | ScopeEpochNamespaceLike
            | false
            | null
            | undefined);
      /** Resolve the default tenant/workspace scope ID for incoming requests (overridable per-route or per-invalidation). */
      resolveScopeId?: (
        request: Request,
        env: any
      ) => string | null | undefined | Promise<string | null | undefined>;
      /** Optional HMAC secret used when hashing `scopeId` into synthetic L1/L2 keys. */
      secret?:
        | EpochSecretInput
        | ((env: any) => EpochSecretInput | null | undefined);
      /** Default channel name when omitted (defaults to `"default"`). */
      defaultChannel?: string;
    };

export type InvalidateResult = {
  l1Evicted: number;
  l2LocalDeleted: number;
  storageDeleted?: number;
  rotatedEpoch?: string;
  /** Map of `scopeId -> { [channel]: newEpoch }` for any `ScopeEpochDO` channels bumped by this invalidation. */
  bumpedScopeEpochs?: Record<string, Record<string, string>>;
};

/**
 * Explicit request-scoped cache controller attached to `context.cache` by
 * `remixCache()`, `createRemixCacheMiddleware()`, and `cache()`.
 */
export type CacheContext = {
  /** Set or tighten the cache lifetime for the current request/frame (shortest-wins). */
  life(profileOrConfig: CacheLifeProfileName | CacheLife): void;
  /** Attach one or more invalidation tags to the current request/frame response. */
  tag(...tags: readonly string[]): void;
  /** Opt the enclosing HTML / `<Frame>` / API response out of caching (`private, no-store`) while sibling data caches still hit L1/L2. */
  noStore(): void;
  /** Immediately evict matching tags from the current isolate's L1 cache. */
  invalidateL1Tags(...tags: readonly string[]): number;
  /** Background stale-while-revalidate invalidation for one or more tags. */
  revalidateTag(tags: string | readonly string[]): Promise<InvalidateResult>;
  /** Immediate read-your-own-writes expiration for one or more tags (plus optional Cookie-Epoch rotation). */
  updateTag(
    tags: string | readonly string[],
    options?: { bumpEpoch?: boolean }
  ): Promise<InvalidateResult>;
  /** Coordinated L1, local-PoP L2, global L2, and private Cookie-Epoch + ScopeEpoch invalidation. */
  invalidate(options?: CacheInvalidateOptions): Promise<InvalidateResult>;
  /** Shorthand for `context.cache.invalidate({ scopeEpoch: target })` to bump `ScopeEpochDO` channel(s) with immediate ALS RYOW. */
  bumpScopeEpoch(target?: ScopeEpochInvalidateInput): Promise<InvalidateResult>;
  /** Fan out sibling blocking `<Frame>` subrequests in parallel ahead of `context.render()`. */
  prefetchFrames(targets: readonly FramePrefetchTarget[]): Promise<void>;
  /** Pre-populate typed parent D1/API data for downstream SSR `<Frame>` subrequests in this request. */
  seedFrameData<V, K = string>(
    seed: FrameSeed<V, K>,
    key: K,
    value: V | Promise<V>,
    meta?: SeedCacheMeta
  ): void;
  /** Read parent-seeded data on SSR (replaying TTL/tags/scope) or run `fallback` on standalone browser `<Frame>` reloads. */
  resolveFrameData<V, K = string>(
    seed: FrameSeed<V, K>,
    key: K,
    fallback: (key: K) => Promise<V> | V,
    meta?: SeedCacheMeta
  ): Promise<V>;
  /** Gateway-verified caller scope (`user` or `tenant`), or `null` for public traffic. */
  readonly verifiedScope: VerifiedScopeIdentity | null;
  /** Quantized request locale resolved by `remixCache({ i18n })`, or `null` when i18n is not configured. */
  readonly locale: string | null;
};

export type CreateCacheContextOptions = {
  /** Optional callback to rotate the caller's Cookie-Epoch when `invalidate({ bumpEpoch: true })` runs. */
  onBumpEpoch?: () => void;
  /** Optional hook to evict matching tags from isolate L1 cache. */
  onInvalidateL1Tags?: (tags: readonly string[]) => number;
  /** Optional override handling coordinated `invalidate()` inside `remixCache()`. */
  onInvalidate?: (options: CacheInvalidateOptions) => Promise<InvalidateResult>;
  /** Optional user ID + secret for standalone Cookie-Epoch rotation without `onBumpEpoch`. */
  userId?: string | null;
  secret?: EpochSecretInput | null;
  cookieName?: string | null;
  epochMaxAgeSec?: number;
  nowMs?: () => number;
  responseHeaders?: Headers;
  /** Optional `ScopeEpochClient` for standalone `invalidate({ scopeEpoch })` / `bumpScopeEpoch()`. */
  scopeEpochClient?: ScopeEpochClient | null;
  /** Default `scopeId` targeted by `bumpScopeEpoch()` / `invalidate({ scopeEpoch })` when omitted. */
  defaultScopeId?: string | null;
  /** Default channel targeted by `bumpScopeEpoch()` / `invalidate({ scopeEpoch: true })`. */
  defaultScopeChannel?: string;
  /** Quantized request locale exposed as `context.cache.locale`. */
  locale?: string | null;
};

/** @internal Runtime type guard for `ScopeEpochClient`. */
export function isScopeEpochClientLike(val: unknown): val is ScopeEpochClient {
  return (
    typeof val === "object" &&
    val !== null &&
    typeof (val as { getEpoch?: unknown }).getEpoch === "function" &&
    typeof (val as { bumpEpoch?: unknown }).bumpEpoch === "function" &&
    typeof (val as { bumpEpochs?: unknown }).bumpEpochs === "function"
  );
}

/** @internal Runtime type guard for `ScopeEpochNamespaceLike`. */
export function isScopeEpochNamespaceLike(
  val: unknown
): val is ScopeEpochNamespaceLike {
  return (
    typeof val === "object" &&
    val !== null &&
    typeof (val as { idFromName?: unknown }).idFromName === "function" &&
    typeof (val as { get?: unknown }).get === "function"
  );
}

/** @internal Coerce a raw `ScopeEpochClient` or DO namespace binding (`false`/`null` -> `null`). */
export function coerceScopeEpochClient(raw: unknown): ScopeEpochClient | null {
  if (!raw) return null;
  if (isScopeEpochClientLike(raw)) return raw;
  if (isScopeEpochNamespaceLike(raw)) {
    return createScopeEpochClient(raw);
  }
  return null;
}

export type NormalizedScopeEpochInvalidate = {
  scopeId?: string;
  channels: string[];
};

/** @internal Normalize `ScopeEpochInvalidateInput` into target `scopeId` and deduplicated `channels`. */
export function normalizeScopeEpochInvalidate(
  input: ScopeEpochInvalidateInput | undefined,
  defaultChannel = DEFAULT_SCOPE_EPOCH_CHANNEL
): NormalizedScopeEpochInvalidate | null {
  if (input === undefined || input === false) return null;
  if (input === true) {
    return { channels: [normalizeScopeEpochChannel(defaultChannel)] };
  }
  if (typeof input === "string") {
    const clean = input.trim();
    return {
      channels: [
        clean ? normalizeScopeEpochChannel(clean) : DEFAULT_SCOPE_EPOCH_CHANNEL,
      ],
    };
  }
  if (Array.isArray(input)) {
    const list = (input as readonly string[])
      .map((c) => c.trim())
      .filter(Boolean)
      .map((c) => normalizeScopeEpochChannel(c));
    return {
      channels:
        list.length > 0
          ? [...new Set(list)]
          : [normalizeScopeEpochChannel(defaultChannel)],
    };
  }
  const obj = input as {
    scopeId?: string;
    channel?: string;
    channels?: readonly string[];
    wildcard?: boolean;
  };
  const collected: string[] = [];
  if (obj.wildcard) {
    collected.push(SCOPE_EPOCH_WILDCARD_CHANNEL);
  }
  if (obj.channel?.trim()) {
    collected.push(normalizeScopeEpochChannel(obj.channel));
  }
  if (obj.channels) {
    for (const c of obj.channels) {
      if (c.trim()) collected.push(normalizeScopeEpochChannel(c));
    }
  }
  if (collected.length === 0) {
    collected.push(normalizeScopeEpochChannel(defaultChannel));
  }
  const scopeId = obj.scopeId?.trim() || undefined;
  return {
    ...(scopeId ? { scopeId } : {}),
    channels: [...new Set(collected)],
  };
}

/** @internal Bump one or more `ScopeEpochDO` channels, update ALS, mark fence, and evict L1 slices. */
export async function applyScopeEpochBump(params: {
  client: ScopeEpochClient;
  scopeId: string;
  channels: readonly string[];
  fence?: InvalidationFenceAdapter | null;
  l1?: L1CacheAdapter | null;
  secret?: EpochSecretInput | null;
  now?: number;
}): Promise<{
  bumped: Record<string, string>;
  l1Evicted: number;
}> {
  const { client, scopeId, channels, fence, l1, secret } = params;
  const now = params.now ?? Date.now();
  const bumped: Record<string, string> = {};

  if (channels.length === 1) {
    const ch = channels[0]!;
    const nextEp = await client.bumpEpoch(scopeId, ch);
    bumped[ch] = nextEp;
  } else {
    const res = await client.bumpEpochs(scopeId, channels);
    for (const [ch, ep] of Object.entries(res)) {
      bumped[ch] = ep;
    }
  }

  for (const [ch, ep] of Object.entries(bumped)) {
    setActiveScopeEpoch(scopeId, ep, ch);
  }

  const hasWildcard = channels.includes(SCOPE_EPOCH_WILDCARD_CHANNEL);
  if (fence) {
    fence.mark(
      hasWildcard
        ? [`scope-epoch:${scopeId}:*`]
        : channels.map((ch) => `scope-epoch:${scopeId}:${ch}`),
      now
    );
  }

  let l1Evicted = 0;
  if (l1) {
    const hashedScope = hashScopeIdentifier("tenant", scopeId, secret);
    const scopeMarker = `${hashedScope}:`;
    const targetChannels = new Set(channels);
    l1Evicted += l1.deleteWhere((key) => {
      const privIdx = key.indexOf("/priv:");
      if (privIdx === -1) return false;
      const start = privIdx + "/priv:".length;
      const end = key.indexOf("/", start);
      const rawSeg = end === -1 ? key.slice(start) : key.slice(start, end);
      let decoded: string;
      try {
        decoded = decodeURIComponent(rawSeg);
      } catch {
        decoded = rawSeg;
      }
      let expr: string | null = null;
      if (decoded.startsWith(scopeMarker)) {
        expr = decoded.slice(scopeMarker.length);
      } else {
        const plusMarker = `+${scopeMarker}`;
        const plusIdx = decoded.indexOf(plusMarker);
        if (plusIdx !== -1) {
          expr = decoded.slice(plusIdx + plusMarker.length);
        }
      }
      if (expr === null) return false;
      if (hasWildcard) return true;
      for (const term of expr.split("&")) {
        const eqIdx = term.indexOf("=");
        let termChannel: string;
        if (eqIdx !== -1) {
          const rawCh = term.slice(0, eqIdx);
          try {
            termChannel = decodeURIComponent(rawCh);
          } catch {
            termChannel = rawCh;
          }
        } else {
          const atIdx = term.indexOf("@");
          termChannel =
            atIdx === -1 ? DEFAULT_SCOPE_EPOCH_CHANNEL : term.slice(0, atIdx);
        }
        if (targetChannels.has(termChannel)) {
          return true;
        }
      }
      return false;
    });
  }

  return { bumped, l1Evicted };
}

/**
 * Construct a `CacheContext` bound to the active `AsyncLocalStorage` cache
 * scope. Used internally by `remixCache()`, `createRemixCacheMiddleware()`,
 * and `cache()`, and exported for custom router middlewares.
 */
export function createCacheContext(
  options: CreateCacheContextOptions = {}
): CacheContext {
  return {
    life(profileOrConfig: CacheLifeProfileName | CacheLife): void {
      cacheLife(profileOrConfig);
    },
    tag(...tags: readonly string[]): void {
      cacheTag(...tags);
    },
    noStore(): void {
      noStore();
    },
    invalidateL1Tags(...tags: readonly string[]): number {
      return options.onInvalidateL1Tags ? options.onInvalidateL1Tags(tags) : 0;
    },
    async revalidateTag(
      tags: string | readonly string[]
    ): Promise<InvalidateResult> {
      return this.invalidate({ tags, mode: "swr" });
    },
    async updateTag(
      tags: string | readonly string[],
      opts?: { bumpEpoch?: boolean }
    ): Promise<InvalidateResult> {
      return this.invalidate({
        tags,
        mode: "immediate",
        bumpEpoch: opts?.bumpEpoch,
      });
    },
    async invalidate(
      inv: CacheInvalidateOptions = {}
    ): Promise<InvalidateResult> {
      if (options.onInvalidate) {
        return options.onInvalidate(inv);
      }

      let l1Evicted = 0;
      if (inv.clearEpoch) {
        if (options.userId) clearActiveUserEpoch(options.userId);
        if (options.responseHeaders && options.cookieName !== null) {
          const name = options.cookieName ?? DEFAULT_USER_EPOCH_COOKIE;
          options.responseHeaders.append(
            "set-cookie",
            `${name}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`
          );
        }
      } else if (inv.bumpEpoch) {
        if (options.onBumpEpoch) {
          options.onBumpEpoch();
        } else if (options.userId && options.secret) {
          const nextEpoch = generateEpochNonce();
          setActiveUserEpoch(options.userId, nextEpoch);
          if (options.responseHeaders && options.cookieName !== null) {
            const cookie = buildUserEpochSetCookie(
              options.userId,
              options.secret,
              {
                cookieName: options.cookieName ?? DEFAULT_USER_EPOCH_COOKIE,
                nonce: nextEpoch,
                maxAgeSec: options.epochMaxAgeSec ?? 120,
                nowMs: options.nowMs?.(),
              }
            );
            options.responseHeaders.append("set-cookie", cookie.headerValue);
          }
        }
      }

      const isHard = inv.mode === "immediate" || inv.mode === "purge";
      let bumpedScopeEpochs: Record<string, Record<string, string>> | undefined;
      const spec = normalizeScopeEpochInvalidate(
        inv.scopeEpoch,
        options.defaultScopeChannel
      );
      if (spec && options.scopeEpochClient) {
        const active = getRequestCacheContext();
        const targetScopeId =
          spec.scopeId ??
          options.defaultScopeId ??
          active?.verifiedScope?.id ??
          null;
        if (targetScopeId) {
          const { bumped, l1Evicted: scopeEvicted } = await applyScopeEpochBump(
            {
              client: options.scopeEpochClient,
              scopeId: targetScopeId,
              channels: spec.channels,
              secret: options.secret,
              now: options.nowMs?.(),
            }
          );
          l1Evicted += scopeEvicted;
          bumpedScopeEpochs = { [targetScopeId]: bumped };
          if (active) {
            active.dynamicBailout = true;
            active.narrowestScope = "private";
          }
          if (options.responseHeaders) {
            options.responseHeaders.set("cache-control", "private, no-store");
            options.responseHeaders.delete("cdn-cache-control");
            options.responseHeaders.delete("cloudflare-cdn-cache-control");
          }
        }
      }

      const tagList = toUniqueTrimmedList(inv.tags);
      if (tagList.length > 0) {
        if (options.onInvalidateL1Tags) {
          l1Evicted += options.onInvalidateL1Tags(tagList);
        }
        const active = getRequestCacheContext();
        if (isHard && active?.phase === "action") {
          await updateTag(tagList);
        } else {
          await revalidateTag(tagList, {
            mode: isHard ? "purge" : "invalidate",
          });
        }
      }

      const pathList = toUniqueTrimmedList(inv.paths);
      for (const pathname of pathList) {
        await revalidatePath(pathname, {
          mode: isHard ? "purge" : "invalidate",
        });
      }

      return {
        l1Evicted,
        l2LocalDeleted: 0,
        ...(bumpedScopeEpochs ? { bumpedScopeEpochs } : {}),
      };
    },
    async bumpScopeEpoch(
      target: ScopeEpochInvalidateInput = true
    ): Promise<InvalidateResult> {
      return this.invalidate({ scopeEpoch: target });
    },
    prefetchFrames,
    seedFrameData,
    resolveFrameData,
    get verifiedScope(): VerifiedScopeIdentity | null {
      return getVerifiedScope();
    },
    get locale(): string | null {
      return options.locale ?? requestCursorStorage.getStore()?.locale ?? null;
    },
  };
}

/**
 * Remix 3.4 `ContextKey` for `context.get(CacheContextKey)` and typed direct
 * `context.cache` property access inside `createRouter({ middleware: [remixCache(...)] })`.
 *
 * Structurally matches `@remix-run/fetch-router`'s `ContextKey<CacheContext>`
 * (`{ defaultValue?: CacheContext }`) with zero runtime dependency on `remix/router`.
 */
export const CacheContextKey: { defaultValue?: CacheContext } = {};

/** Structural subset of `@remix-run/fetch-router`'s `RequestContext` augmented with `cache`. */
export type CacheAwareMiddlewareContext = {
  request: Request;
  url?: URL;
  method?: string;
  headers?: Headers;
  router?: FrameCoordinationRouterLike;
  cache?: CacheContext;
  set?: (key: any, value: any, options?: { property: string }) => void;
  get?: (key: any) => unknown;
};

/**
 * Attach `cacheCtx` onto a Remix 3.4 `RequestContext` via `context.set(CacheContextKey, ..., { property: "cache" })`
 * (idempotent on `RequestContext`, avoiding read-only getter assignment errors),
 * falling back to direct `context.cache` assignment on plain mock contexts.
 */
export function attachCacheContext(
  context: CacheAwareMiddlewareContext,
  cacheCtx: CacheContext
): void {
  if (typeof context.set === "function") {
    context.set(CacheContextKey, cacheCtx, { property: "cache" });
  } else {
    context.cache = cacheCtx;
  }
}

/** @ts-ignore Optional peer: only Remix callers need its unique context transform symbol. */
type RouterTransform = import("remix/router").Middleware<{
  key: typeof CacheContextKey;
  value: CacheContext;
  property: "cache";
}>;

// Only the optional symbol metadata comes from Remix. Keep the call signature
// structural, even if the peer is missing.
export type OptionalRouterTransform = Pick<
  RouterTransform,
  keyof RouterTransform
>;

export type ActionCacheMiddleware = ((
  context: CacheAwareMiddlewareContext,
  next: () => Promise<Response> | Response
) => Promise<Response>) &
  OptionalRouterTransform;
