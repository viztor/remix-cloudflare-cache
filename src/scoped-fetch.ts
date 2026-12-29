/**
 * Optional ALS-gated `globalThis.fetch` wrapper (`installScopedFetchGate`).
 *
 * When explicitly enabled (via `installScopedFetchGate()` or
 * `remixCache({ patchGlobalFetch: true })`), plain `fetch(url, init)` calls
 * executing inside an active `cache()` scope automatically route through
 * `cachedFetch()` whenever Next.js-style caching options (`revalidate`, `swr`,
 * `tags`, `life`, or `next: { revalidate, tags }`) are passed — caching the
 * upstream payload in L1/L2/L3 and bubbling TTL, tags, and `noStore()` upward
 * to the enclosing HTML document or `<Frame>`.
 *
 * All other `fetch()` calls (outside a cache scope, non-GET/HEAD without
 * explicit cache hints, or `cache: "no-store"`) pass straight through to the
 * original `globalThis.fetch` with zero overhead.
 */

import { getRequestCacheContext, noStore } from "./context.ts";
import { cachedFetch } from "./fetch-cache.ts";
import type { CachedFetchDynamicPolicy } from "./fetch-cache.ts";
import type { CacheLife, CacheLifeProfileName } from "./types.ts";

export type ScopedFetchInit = RequestInit & {
  /** Freshness window in seconds (`0` opts enclosing render out via `noStore()`). */
  revalidate?: number;
  /** Optional stale-while-revalidate window in seconds after `revalidate`. */
  swr?: number;
  /** Optional invalidation tags bubbled to the enclosing HTML / `<Frame>` response. */
  tags?: readonly string[];
  /** Named Next.js 16 `cacheLife` profile or explicit `{ stale?, revalidate, expire }`. */
  life?: CacheLifeProfileName | CacheLife;
  /** Next.js-compatible `next: { revalidate?, tags? }` shorthand. */
  next?: {
    revalidate?: number | false;
    tags?: readonly string[];
  };
  /** Optional payload-aware dynamic policy callback. */
  decidePolicy?: (
    response: Response
  ) =>
    | CachedFetchDynamicPolicy
    | "skip"
    | Promise<CachedFetchDynamicPolicy | "skip">;
};

const PATCHED_SYMBOL = Symbol.for("remix-cache.scopedFetchPatched");

let originalFetch: typeof fetch | null = null;
let installed = false;

function hasScopedCacheDirectives(init?: ScopedFetchInit): boolean {
  if (!init) return false;
  return (
    init.revalidate !== undefined ||
    init.swr !== undefined ||
    init.tags !== undefined ||
    init.life !== undefined ||
    init.next !== undefined ||
    init.decidePolicy !== undefined
  );
}

/**
 * Idempotently install the ALS-gated `globalThis.fetch` shim once per isolate.
 * Only activates when an active `cache()` scope is running in `AsyncLocalStorage`
 * and cache directives (or `cache: "no-store"`) are supplied on `init`.
 */
export function installScopedFetchGate(): void {
  if (installed) return;
  const current = globalThis.fetch as typeof fetch & {
    [PATCHED_SYMBOL]?: boolean;
  };
  if (typeof current !== "function") return;
  if (current[PATCHED_SYMBOL]) {
    installed = true;
    return;
  }

  originalFetch = current.bind(globalThis);
  const baseFetch = originalFetch;

  const gatedFetch = (async (
    input: string | URL | Request,
    init?: ScopedFetchInit
  ): Promise<Response> => {
    const active = getRequestCacheContext();
    if (!active || !active.inActionCacheScope) {
      return baseFetch(input, init);
    }

    if (init?.cache === "no-store") {
      noStore();
      return baseFetch(input, init);
    }

    if (!hasScopedCacheDirectives(init)) {
      return baseFetch(input, init);
    }

    const rawRevalidate =
      init?.revalidate !== undefined
        ? init.revalidate
        : init?.next?.revalidate === false
          ? 31_536_000
          : init?.next?.revalidate;
    const mergedTags = [...(init?.tags ?? []), ...(init?.next?.tags ?? [])];

    if (rawRevalidate !== undefined && rawRevalidate <= 0) {
      noStore();
      return baseFetch(input, init);
    }

    const {
      revalidate: _rev,
      swr,
      tags: _tags,
      life: explicitLife,
      next: _next,
      decidePolicy,
      cache: _cacheMode,
      ...nativeInit
    } = init ?? {};

    const resolvedLife: CacheLifeProfileName | CacheLife | undefined =
      explicitLife ??
      (rawRevalidate !== undefined
        ? {
            revalidate: Math.max(1, Math.floor(rawRevalidate)),
            expire:
              Math.max(1, Math.floor(rawRevalidate)) +
              Math.max(0, Math.floor(swr ?? 0)),
          }
        : undefined);

    return cachedFetch(input, {
      ...nativeInit,
      strategy: "tiered",
      life: resolvedLife,
      tags: mergedTags.length > 0 ? mergedTags : undefined,
      decidePolicy,
      propagateLife: true,
      fetchImpl: baseFetch,
    });
  }) as typeof fetch & { [PATCHED_SYMBOL]?: boolean };

  gatedFetch[PATCHED_SYMBOL] = true;
  globalThis.fetch = gatedFetch;
  installed = true;
}

/** Restore the original `globalThis.fetch` (primarily for clean test teardown). */
export function uninstallScopedFetchGate(): void {
  if (!installed || !originalFetch) return;
  globalThis.fetch = originalFetch;
  originalFetch = null;
  installed = false;
}
