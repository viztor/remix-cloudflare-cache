/**
 * Safe Wrapper for Cloudflare's Imperative Workers Cache API
 * (`caches.default` and named `caches.open(name)`).
 *
 * Key characteristics vs Native Workers Cache (`entrypoints.*.cache`):
 * - Strictly **PoP-local** (single data center; does NOT replicate or tier across PoPs).
 * - Runs **inside** your Worker (counts toward Worker CPU + shares the 50 Free /
 *   1,000 Paid subrequests-per-request budget; 512 MB max object size).
 * - Useful for public queries via synthetic `GET` keys, or as a PoP-local L2
 *   cache in front of R2. The caller must encode variants in the key.
 * - Refuses partial, private, no-store, wildcard Vary and cookie-setting responses.
 * - Pluggable and `false`-disable-able via `enabled: false` or `cache: false | SharedCacheLike`.
 */

import {
  getDefaultCacheConfig,
  getRequestCacheContext,
  resolveSharedCache,
  scheduleBackground,
} from "./context.ts";
import { sanitizeForWorkersCacheApi } from "./headers.ts";
import { forbidsStorage, sharedMaxAge, upstreamAge } from "./http-utils.ts";
import type { ExecutionContextLike, SharedCacheLike } from "./types.ts";

const STORED_AT = "x-rc-cache-api-at";

export type WorkersCacheApiOptions = {
  /** Master toggle (`false` disables all Cache API reads, writes, and deletes). Defaults to `true`. */
  enabled?: boolean;
  /**
   * Optional named cache opened via `caches.open(cacheName)`.
   * Omit to use `caches.default`.
   */
  cacheName?: string;
  /** Synthetic HTTPS origin used to convert string keys into valid `Request` URLs. */
  keyOrigin?: string;
  /**
   * Explicit `SharedCacheLike` adapter override, or `false` to strictly disable
   * falling back to `globalThis.caches.default` / `caches.open()`.
   */
  cache?: SharedCacheLike | false | null;
};

export type WorkersCacheApiPutOptions = {
  /** Freshness TTL in seconds (`Cache-Control: public, max-age=...`). */
  maxAgeSec: number;
  /** Vary dimensions the caller has already encoded into the synthetic key. */
  keyHeaders?: readonly string[];
  /** Optional `Cache-Tag` header attached to the stored response. */
  tags?: readonly string[];
  /** Schedule the `cache.put` on `ctx.waitUntil` instead of blocking the response. Defaults to `true`. */
  waitUntil?: boolean;
  /** Explicit `ExecutionContext` override when called outside `runWithCacheContext`. */
  execCtx?: ExecutionContextLike | null;
};

export type WorkersCacheApiMatchResult = {
  response: Response;
  hit: boolean;
};

export type WorkersCacheApiStore = {
  /** Convert a logical key into the synthetic `GET` `Request` passed to `Cache`. */
  toRequest(key: string): Request;
  /** Look up a cached `Response` in this PoP's Cache API (returns `null` on miss/unavailable). */
  match(key: string): Promise<Response | null>;
  /**
   * Store a `Response` safely (skips `206`, `Vary: *` and `Set-Cookie`,
   * sets `Cache-Control: public, max-age=...`). Returns `true` if eligible & scheduled/stored.
   */
  put(
    key: string,
    response: Response,
    options: WorkersCacheApiPutOptions
  ): Promise<boolean>;
  /** Delete an entry from this PoP's Cache API. */
  delete(key: string): Promise<boolean>;
  /** Read-through helper: returns cached response on PoP hit, otherwise runs `fetcher` and caches. */
  matchOrFetch(
    key: string,
    fetcher: () => Promise<Response>,
    options: WorkersCacheApiPutOptions & {
      /** Which HTTP status codes may be stored. Defaults to `[200]`. */
      cacheableStatuses?: readonly number[];
    }
  ): Promise<WorkersCacheApiMatchResult>;
};

async function openNamedOrDefaultCache(
  options?: WorkersCacheApiOptions
): Promise<SharedCacheLike | null> {
  if (options?.enabled === false || options?.cache === false) {
    return null;
  }
  if (options?.cache) return options.cache;
  const ctx = getRequestCacheContext();
  if (ctx?.sharedCache === false || ctx?.sharedCacheDisabled) {
    return null;
  }
  if (options?.cacheName) {
    if (ctx?.sharedCache) {
      return ctx.sharedCache;
    }
    try {
      const storage = (
        globalThis as {
          caches?: {
            open?: (name: string) => Promise<SharedCacheLike>;
            default?: SharedCacheLike;
          };
        }
      ).caches;
      if (typeof storage?.open === "function") {
        return await storage.open(options.cacheName);
      }
    } catch {
      return null;
    }
  }
  return resolveSharedCache();
}

/**
 * Create a safe, ergonomic wrapper around Cloudflare's imperative Cache API
 * (`caches.default`, `caches.open(name)`, or a custom `SharedCacheLike`).
 */
export function createWorkersCacheApiStore(
  options?: WorkersCacheApiOptions
): WorkersCacheApiStore {
  return createGuardedCacheApiStore(options);
}

/** Internal fills can be superseded while opening a named cache. */
export function createGuardedCacheApiStore(
  options: WorkersCacheApiOptions | undefined,
  current?: () => boolean
): WorkersCacheApiStore {
  const resolveOrigin = () =>
    options?.keyOrigin?.replace(/\/+$/, "") ||
    (getRequestCacheContext()?.config ?? getDefaultCacheConfig()).cacheOrigin;

  const toRequest = (key: string): Request => {
    if (/^https?:\/\//i.test(key)) {
      return new Request(key, { method: "GET" });
    }
    const clean = key.replace(/^\/+/, "");
    return new Request(
      `${resolveOrigin()}/cache-api/${encodeURIComponent(clean)}`,
      { method: "GET" }
    );
  };

  const match = async (key: string): Promise<Response | null> => {
    const cache = await openNamedOrDefaultCache(options);
    if (!cache) return null;
    try {
      const hit = await cache.match(toRequest(key));
      if (
        hit &&
        (hit.status === 206 || hit.status >= 500 || forbidsStorage(hit.headers))
      ) {
        void hit.body?.cancel().catch(() => {});
        return null;
      }
      // A structural adapter may neither expire its entries nor emit Age.
      // Retain the origin age too, even if a PoP resets it at insertion.
      if (hit?.headers.has(STORED_AT)) {
        const age = Math.max(
          0,
          Number(hit.headers.get("age")) || 0,
          Math.floor((Date.now() - Number(hit.headers.get(STORED_AT))) / 1000)
        );
        const ttl = Number(
          /(?:^|,)\s*max-age=(\d+)/i.exec(
            hit.headers.get("cache-control") ?? ""
          )?.[1]
        );
        if (!(age < ttl)) {
          void hit.body?.cancel().catch(() => {});
          return null;
        }
        const headers = new Headers(hit.headers);
        headers.delete(STORED_AT);
        headers.set("age", String(age));
        return new Response(hit.body, {
          status: hit.status,
          statusText: hit.statusText,
          headers,
        });
      }
      return hit ?? null;
    } catch {
      return null;
    }
  };

  const put = async (
    key: string,
    response: Response,
    putOpts: WorkersCacheApiPutOptions
  ): Promise<boolean> => {
    // Cloudflare's Cache API throws on 206 Partial Content and rejects non-standard statuses.
    const age = upstreamAge(response.headers);
    const ttl = Math.min(
      Math.floor(putOpts.maxAgeSec),
      sharedMaxAge(response.headers)
    );
    if (
      response.status === 206 ||
      response.status < 200 ||
      response.status >= 500 ||
      !(age < ttl) ||
      forbidsStorage(response.headers)
    ) {
      return false;
    }
    const vary = response.headers.get("vary");
    if (vary) {
      const keyed = new Set(
        putOpts.keyHeaders?.map((name) => name.toLowerCase())
      );
      keyed.add("accept-encoding");
      if (vary.split(",").some((name) => !keyed.has(name.trim().toLowerCase())))
        return false;
    }
    const storedAt = Date.now() - age * 1000;
    const cache = await openNamedOrDefaultCache(options);
    if (!cache || current?.() === false || Date.now() - storedAt >= ttl * 1000)
      return false;
    try {
      const req = toRequest(key);
      const sanitized = sanitizeForWorkersCacheApi(response.clone(), ttl, {
        tags: putOpts.tags,
      });
      sanitized.headers.set(STORED_AT, String(storedAt));
      const write = cache.put(req, sanitized);
      if (putOpts.waitUntil !== false)
        scheduleBackground(write, putOpts.execCtx);
      else await write;
      return true;
    } catch {
      return false;
    }
  };

  const del = async (key: string): Promise<boolean> => {
    const cache = await openNamedOrDefaultCache(options);
    if (!cache || typeof cache.delete !== "function") return false;
    try {
      return await cache.delete(toRequest(key));
    } catch {
      return false;
    }
  };

  const matchOrFetch: WorkersCacheApiStore["matchOrFetch"] = async (
    key,
    fetcher,
    fetchOpts
  ) => {
    if (!(fetchOpts.maxAgeSec > 0))
      return { response: await fetcher(), hit: false };
    const allowed = fetchOpts.cacheableStatuses ?? [200];
    const hit = await match(key);
    if (
      hit &&
      allowed.includes(hit.status) &&
      Number(hit.headers.get("age") ?? 0) < fetchOpts.maxAgeSec
    ) {
      return { response: hit, hit: true };
    }
    void hit?.body?.cancel().catch(() => {});
    const fresh = await fetcher();
    if (allowed.includes(fresh.status)) {
      await put(key, fresh, fetchOpts);
    }
    return { response: fresh, hit: false };
  };

  return {
    toRequest,
    match,
    put,
    delete: del,
    matchOrFetch,
  };
}
