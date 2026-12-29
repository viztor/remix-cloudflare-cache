/**
 * Example 04 — Outbound API Calls Across All Four Cloudflare Strategies.
 *
 * Shows when to use each `cachedFetch` strategy:
 * - `"tiered"`            -> Public read-only POST / GraphQL / flaky partner APIs
 *                            (L1 Map -> L2 caches.default -> L3 R2 + 24h stale-if-error on 5xx & 429)
 * - `"cf-edge"`           -> Unauthenticated public GET APIs (Zone + Tiered Cache, zero R2)
 * - `"workers-cache-api"` -> PoP-local query caching with zero R2 writes
 * - `"no-store"`          -> Live financial/balance calls (optional per-request dedupe only)
 */

import {
  cachedFetchJson,
  cachedFetchWithMeta,
  createCachedApiClient,
} from "remix-cloudflare-cache/fetch";

export function createOutboundApiExamples(fetchImpl?: typeof fetch) {
  // 1. Public POST query with tiered L1 -> L2 -> L3 R2 + stale-if-error
  const registryClient = createCachedApiClient({
    baseUrl: "https://api.registry.example/v1",
    headers: {
      accept: "application/json",
      "x-api-client": "catalog-public",
    },
    strategy: "tiered",
    life: { revalidate: 300, expire: 3600 },
    tags: ["upstream:registry"],
    staleOn429: true,
    fetchImpl,
  });

  const lookupCompany = (code: string) =>
    registryClient.json<{ code: string; active: boolean }>("/lookup", {
      method: "POST",
      cachePost: true,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code }),
      tags: [`registry:${code}`],
    });

  // 2. Public GET API via Cloudflare's native subrequest CDN + Tiered Cache
  const fetchFxRates = () =>
    cachedFetchWithMeta("https://fx.public.example/latest?base=USD", {
      strategy: "cf-edge",
      cf: {
        cacheTtlByStatus: {
          "200-299": 3600,
          "404": 60,
          "500-599": 0,
        },
      },
      fetchImpl,
    });

  // 3. PoP-local Cache API for short-TTL public search (0 R2 writes)
  const searchUpstream = (query: string) =>
    cachedFetchWithMeta("https://search.internal.example/query", {
      strategy: "workers-cache-api",
      cacheName: "upstream-search",
      method: "POST",
      cachePost: true,
      headers: {
        "x-api-client": "catalog-public",
        "content-type": "application/json",
      },
      body: JSON.stringify({ query }),
      ttlSec: 120,
      fetchImpl,
    });

  // 4. Live non-cached billing balance (still deduplicated within one HTTP request)
  const fetchLiveBalance = (accountId: string) =>
    cachedFetchJson<{ balance: number }>(
      `https://billing.internal.example/accounts/${accountId}/balance`,
      {
        strategy: "no-store",
        dedupe: true,
        headers: { "x-api-client": "catalog-billing" },
        fetchImpl,
      }
    );

  return {
    lookupCompany,
    fetchFxRates,
    searchUpstream,
    fetchLiveBalance,
  };
}
