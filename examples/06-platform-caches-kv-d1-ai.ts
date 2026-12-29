/**
 * Example 06 — Platform Caches: Isolate LRU (#5), KV & KV Instant (#6a/6b),
 * D1 Read Replicas with Causal Bookmarks (#9), and AI Gateway / Workers AI (#11).
 */

import { createIsolateLruCache } from "remix-cloudflare-cache";
import {
  buildAiGatewayHeaders,
  createKvTieredCache,
  openD1ReadSession,
  readAiGatewayCacheStatus,
  withD1BookmarkHeader,
} from "remix-cloudflare-cache/cloudflare";
import type {
  D1DatabaseLike,
  KvNamespaceLike,
} from "remix-cloudflare-cache/cloudflare";

export type TenantConfig = {
  tenantId: string;
  plan: "free" | "pro";
  featureFlags: string[];
};

/** #5 + #6a/#6b: Two-tier Isolate LRU (10s, 0ms) -> Workers KV Classic or KV Instant. */
export function createTenantConfigStore(
  kv: KvNamespaceLike,
  mode: "classic" | "instant" = "classic"
) {
  return createKvTieredCache<TenantConfig>({
    kv,
    mode,
    keyPrefix: "tenant:",
    l1TtlMs: 10_000,
    l1MaxEntries: 500,
    kvCacheTtlSec: 30, // Minimum 30s on Classic KV; ignored on KV Instant
  });
}

/** #5: Bounded Isolate LRU for JWKS / compiled schemas (never use inside DO classes). */
export function createJwksMicroCache() {
  return createIsolateLruCache<{ keys: string[] }>({
    maxEntries: 64,
    defaultTtlMs: 30_000,
  });
}

/** #9: D1 Read Replicas (`first-unconstrained`) vs causal read-your-own-writes bookmarks. */
export async function queryWithD1Session<
  TSession extends {
    getBookmark(): string | null;
    query(sql: string): Promise<unknown>;
  },
>(
  db: D1DatabaseLike<TSession>,
  request: Request,
  isAuthenticatedMutationFollowup: boolean
): Promise<Response> {
  const session = openD1ReadSession(db, {
    mode: isAuthenticatedMutationFollowup ? "read-your-writes" : "read-replica",
    request,
  }) as TSession;

  const rows = await session.query("SELECT id, slug FROM entities LIMIT 20");
  const response = Response.json({ rows });
  return isAuthenticatedMutationFollowup
    ? withD1BookmarkHeader(response, session)
    : response;
}

/** #11: AI Gateway deterministic response cache + Workers AI GPU prompt-prefix affinity. */
export function buildDeterministicLlmRequestHeaders(input: {
  model: string;
  normalizedPrompt: string;
  sessionId: string;
  forceRefresh?: boolean;
}) {
  return buildAiGatewayHeaders({
    cacheTtlSec: 86_400, // 24h for deterministic classification / extraction
    cacheKey: { model: input.model, prompt: input.normalizedPrompt },
    skipCache: input.forceRefresh,
    metadata: { op: "classify", model: input.model },
    sessionAffinity: input.sessionId,
  });
}

export { readAiGatewayCacheStatus };
