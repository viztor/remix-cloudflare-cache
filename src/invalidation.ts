/**
 * Pluggable global L2 cache purge & soft-invalidation adapters (`L2PurgeAdapter`).
 *
 * **Important Cloudflare Cache Namespace Distinction:**
 * - **Workers Caching (`EdgeCache` / `ctx.cache` / `cache: { enabled: true }`)**
 *   uses a completely separate namespace from the Zone CDN cache — **Cloudflare's
 *   Zone Purge REST API does NOT purge Workers Caching entrypoints!** Use
 *   `createWorkersCachePurgeAdapter` (or `createCloudflareRemixApp`'s built-in
 *   `edgeInvalidators` + R2 O(1) `tag-manifest`) for Workers Caching.
 * - **`caches.default` (Workers Cache API)** is PoP-local and zone-scoped on
 *   custom domains: `caches.default.delete()` clears only the current PoP.
 *   - On **Free/Pro/Business** plans (or `*.workers.dev`), rely on `remix-cloudflare-cache`'s
 *     built-in R2 O(1) `tag-manifest` (`revalidateTag()` / `updateTag()`), which
 *     works globally across all PoPs with zero Zone API token and zero Enterprise
 *     plan requirement.
 *   - On **Enterprise custom-domain zones** using `caches.default` or
 *     `fetch(..., { cf: { cacheTags } })`, `createCloudflareZonePurgeAdapter`
 *     dispatches `/purge_cache` (hard `"purge"`) or `/invalidate_cache` (`"swr"`),
 *     automatically batching to Cloudflare's limits (100 tags / 30 prefixes per call).
 * - Self-hosted deployments (Redis, Nginx, Fastly) can plug in any custom
 *   `L2PurgeAdapter` without touching application controllers.
 */

export type PurgeMode = "purge" | "swr";

export type L2PurgeBatch = {
  /** Cache-Tag values to purge or soft-invalidate globally. */
  tags?: readonly string[];
  /** Synthetic `/__rc/...` or canonical URL pathname prefixes. */
  prefixes?: readonly string[];
  /** `"purge"` forces hard MISS; `"swr"` marks stale for revalidation. */
  mode: PurgeMode;
  /** Request origin (e.g. `"https://www.example.com"`) used to build host-qualified prefixes. */
  origin: string;
};

export type L2PurgeAdapter = {
  purge(batch: L2PurgeBatch): Promise<void>;
};

function chunkArray<T>(items: readonly T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

export type CloudflareZonePurgeOptions = {
  zoneId: string;
  apiToken: string;
  /** Optional custom `fetch` implementation (for unit tests). */
  fetchImpl?: typeof fetch;
};

/**
 * Global L2 adapter for `caches.default` and `fetch(..., { cf: { cacheTags } })` entries.
 * Calls `/purge_cache` for `mode: "purge"` and `/invalidate_cache` for `mode: "swr"`.
 */
export function createCloudflareZonePurgeAdapter(
  config: CloudflareZonePurgeOptions
): L2PurgeAdapter {
  const fetchFn =
    config.fetchImpl ??
    ((...args: Parameters<typeof fetch>) => globalThis.fetch(...args));

  return {
    async purge({ tags = [], prefixes = [], mode, origin }): Promise<void> {
      if (tags.length === 0 && prefixes.length === 0) return;

      const endpoint = mode === "swr" ? "invalidate_cache" : "purge_cache";
      const url = `https://api.cloudflare.com/client/v4/zones/${encodeURIComponent(config.zoneId)}/${endpoint}`;
      const host = new URL(origin).host;

      const payloads: Record<string, unknown>[] = [];
      // Cloudflare Zone API accepts at most 100 tags per request
      for (const batch of chunkArray(tags, 100)) {
        payloads.push({ tags: batch });
      }
      // Zone prefix purge expects scheme-less `host/path` prefixes (max 30 per request)
      const hostPrefixes = prefixes.map(
        (p) => `${host}${p.startsWith("/") ? p : `/${p}`}`
      );
      for (const batch of chunkArray(hostPrefixes, 30)) {
        payloads.push({ prefixes: batch });
      }

      await Promise.all(
        payloads.map(async (body) => {
          const res = await fetchFn(url, {
            method: "POST",
            headers: {
              Authorization: `Bearer ${config.apiToken}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify(body),
          });
          if (!res.ok) {
            throw new Error(
              `Cloudflare ${endpoint} failed (${res.status}): ${await res.text()}`
            );
          }
        })
      );
    },
  };
}

export type WorkersCacheBindingLike = {
  purge(opts: { tags?: string[]; pathPrefixes?: string[] }): Promise<unknown>;
  invalidate(opts: {
    tags?: string[];
    pathPrefixes?: string[];
  }): Promise<unknown>;
};

/**
 * Global L2 adapter for Cloudflare Workers Cache (`ctx.cache.purge` / `ctx.cache.invalidate`).
 */
export function createWorkersCachePurgeAdapter(
  getWorkersCache: () => WorkersCacheBindingLike
): L2PurgeAdapter {
  return {
    async purge({ tags = [], prefixes = [], mode }): Promise<void> {
      if (tags.length === 0 && prefixes.length === 0) return;
      const wc = getWorkersCache();
      const payload = {
        ...(tags.length > 0 ? { tags: [...tags] } : {}),
        ...(prefixes.length > 0 ? { pathPrefixes: [...prefixes] } : {}),
      };
      if (mode === "swr") {
        await wc.invalidate(payload);
      } else {
        await wc.purge(payload);
      }
    },
  };
}
