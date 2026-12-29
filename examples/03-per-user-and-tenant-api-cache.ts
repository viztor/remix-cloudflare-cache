/**
 * Example 03 — Per-User, Per-Tenant, and Per-Segment API Caching.
 *
 * Demonstrates how to cache authenticated API responses safely per user or
 * per organization without ever leaking data across users or into shared CDNs:
 * - Verified identity resolved in the uncached gateway (never trust raw headers)
 * - Identity hashed with HMAC-SHA-256 (`scopeHashSecret`) before entering keys
 * - Browser ALWAYS receives `Cache-Control: private, max-age=0, must-revalidate`
 * - O(1) per-user / per-tenant invalidation via `invalidateScope()` with zero
 *   Workers Cache edge purge quota spent
 */

import {
  defineCacheRules,
  invalidateScope,
  jsonResponse,
  runWithCacheContext,
} from "remix-cloudflare-cache";
import { serveScopedApiWithStore } from "remix-cloudflare-cache/cloudflare";
import type {
  ExecutionContextLike,
  R2BucketLike,
} from "remix-cloudflare-cache/cloudflare";

export type ScopedEnv = {
  CACHE_BUCKET: R2BucketLike;
  SESSION_SECRET: string;
};

export type VerifiedSession = {
  userId: string;
  orgId: string;
  plan: "free" | "pro";
};

export function createScopedApiEngine(
  verifySession: (request: Request) => VerifiedSession | null
) {
  const rules = defineCacheRules<ScopedEnv, { locale: string }>(
    [
      // 1. Strictly per-user private API (durable R2 `scoped/v1/user-<hmac>/...`)
      {
        name: "user-saved-items",
        match: "/api/me/saved",
        kind: "api",
        storage: "scoped-r2",
        scope: "user",
        query: { mode: "allowlist", allow: ["page"], defaults: { page: "1" } },
        resolveScope: ({ request }) => {
          const s = verifySession(request);
          return s ? { id: s.userId } : null;
        },
        life: { revalidate: 300, expire: 3600 },
        tags: ["api:me:saved"],
      },
      // 2. Per-organization shared dashboard API (all members of one org share 1 cached entry!)
      {
        name: "tenant-metrics",
        match: "/api/org/:orgSlug/metrics",
        kind: "api",
        storage: "scoped-r2",
        scope: "tenant",
        lowercaseParams: true,
        query: {
          mode: "allowlist",
          allow: ["window"],
          defaults: { window: "7d" },
        },
        resolveScope: ({ request, params }) => {
          const s = verifySession(request);
          // Enforce tenant authorization before returning scope identity!
          if (!s || s.orgId !== params.orgSlug) return null;
          return { id: s.orgId, tags: [`org:${s.orgId}`] };
        },
        life: { revalidate: 120, expire: 900 },
      },
      // 3. Per-plan cohort cache in PoP Cache API (zero R2 writes, shared by plan tier)
      {
        name: "segment-pricing",
        match: "/api/catalog/pricing",
        kind: "api",
        storage: "scoped-cache-api",
        scope: "segment",
        query: "ignore",
        resolveScope: ({ request }) => {
          const s = verifySession(request);
          return s ? { id: `plan-${s.plan}` } : null;
        },
        life: { revalidate: 600, expire: 3600 },
      },
    ],
    {
      apiGeneration: "api-v1",
      variantFromProps: (p) => [p.locale],
      scopeHashSecret: (env) => env.SESSION_SECRET,
    }
  );

  async function handleRequest(
    request: Request,
    env: ScopedEnv,
    ctx: ExecutionContextLike,
    loader: (ruleName: string, scopeId: string) => Promise<unknown>
  ): Promise<Response> {
    const evaluated = rules.evaluate(request, env, { locale: "en" });
    return runWithCacheContext(
      { execCtx: ctx, r2: env.CACHE_BUCKET, config: { namespace: "demo" } },
      () =>
        serveScopedApiWithStore(
          request,
          evaluated,
          { bucket: env.CACHE_BUCKET, execCtx: ctx },
          async () => {
            if (!evaluated.scopeIdentity) {
              return jsonResponse(
                { error: "Unauthorized" },
                { status: 401, noStore: true }
              );
            }
            const payload = await loader(
              evaluated.ruleName,
              evaluated.scopeIdentity.id
            );
            return jsonResponse(payload);
          }
        )
    );
  }

  async function invalidateUser(userId: string, env: ScopedEnv) {
    return invalidateScope("user", userId, { r2: env.CACHE_BUCKET });
  }

  async function invalidateTenant(orgId: string, env: ScopedEnv) {
    return invalidateScope("tenant", orgId, { r2: env.CACHE_BUCKET });
  }

  return { rules, handleRequest, invalidateUser, invalidateTenant };
}
