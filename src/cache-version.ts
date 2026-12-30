/**
 * Cache version resolution (`cache-version.ts`).
 *
 * Centralizes schema/deploy version sanitization and non-production
 * `cacheEnv` partitioning so stores never append `cacheEnv` twice or disagree
 * on sanitize/length order.
 */

import {
  getActiveScopeEpoch,
  getActiveUserEpoch,
  getDefaultCacheConfig,
  getRequestCacheContext,
} from "./context.ts";
import { sha256HexSync } from "./crypto.ts";
import { appendCacheEnvToVersion } from "./types.ts";
import type { ResolvedCacheConfig, VerifiedScopeIdentity } from "./types.ts";

export function resolveDefaultVersionId(env: unknown): string | null {
  const meta = (env as { CF_VERSION_METADATA?: { id?: unknown } } | null)
    ?.CF_VERSION_METADATA;
  return typeof meta?.id === "string" && meta.id.trim() ? meta.id.trim() : null;
}

export function resolveDefaultCacheEnv(env: unknown): string | null {
  const raw = (env as { REMIX_CACHE_ENV?: unknown } | null)?.REMIX_CACHE_ENV;
  return typeof raw === "string" && raw.trim() ? raw.trim() : null;
}

/** Sanitize an R2 schema or deploy version segment into `[a-zA-Z0-9._-]`. */
export function sanitizeStoreVersion(
  raw: string | null | undefined,
  fallback = "v1",
  maxLen = 64
): string {
  const cleaned = (raw ?? "").trim().replace(/[^a-zA-Z0-9._-]/g, "");
  return cleaned.length > 0 ? cleaned.slice(0, maxLen) : fallback;
}

/** Active request cache config, falling back to process defaults outside a request scope. */
export function getActiveCacheConfig(): ResolvedCacheConfig {
  return getRequestCacheContext()?.config ?? getDefaultCacheConfig();
}

/**
 * Resolve a store version segment exactly once: fallback -> `cacheEnv` partition
 * -> sanitize/length cap.
 */
export function resolveStoreVersion(
  baseVersion: string | null | undefined,
  cacheEnv?: string | null,
  fallback = "v1",
  maxLen = 64
): string {
  const cleanBase = (baseVersion ?? "").trim() || fallback;
  const env = cacheEnv?.trim();
  const version = appendCacheEnvToVersion(cleanBase, env);
  if (
    env &&
    env.toLowerCase() !== "production" &&
    (version.length > maxLen || /[^a-zA-Z0-9._-]/.test(env))
  ) {
    // Never truncate or sanitize away the environment discriminator.
    const suffix = sha256HexSync(JSON.stringify([cleanBase, env])).slice(0, 20);
    return `${sanitizeStoreVersion(cleanBase, fallback, Math.max(0, maxLen - 21))}-${suffix}`.slice(
      -maxLen
    );
  }
  return sanitizeStoreVersion(version, fallback, maxLen);
}

// Never put these process-local IDs into a shared cache key.
const adapterIds = new WeakMap<object, number>();
let nextId = 0;

export function adapterId(adapter: object | null | undefined): number {
  if (!adapter) return 0;
  let id = adapterIds.get(adapter);
  if (!id) adapterIds.set(adapter, (id = ++nextId));
  return id;
}

// A gateway may supply a stable scopeKey and rotate the epoch independently.
// Keep subject IDs and channels out of synthetic URLs and adapter keys.
export function verifiedPartition(scope: VerifiedScopeIdentity): string {
  return sha256HexSync(
    JSON.stringify([
      scope.scope,
      scope.scopeKey,
      scope.id,
      scope.channel,
      scope.epoch,
    ])
  );
}

// A handler can know who signed in even when the signed epoch was rejected,
// or when a mutation has already retired the request's original epoch.
export function reusablePartition(
  identity?: VerifiedScopeIdentity | null
): string | null {
  if (
    !identity?.id?.trim() ||
    !identity.scopeKey?.trim() ||
    !identity.epoch?.trim()
  )
    return null;
  const rotated =
    identity.scope === "user"
      ? getActiveUserEpoch(identity.id)
      : getActiveScopeEpoch(identity.id, identity.channel);
  return rotated && rotated !== identity.epoch
    ? null
    : verifiedPartition(identity);
}

/** Partition process-local entries and locks by configuration and bindings. */
export function localCacheKey(
  field: "dataVersion" | "apiVersion",
  key: string,
  shared?: object | null,
  durable?: object | null
): string {
  const cfg = getActiveCacheConfig();
  return JSON.stringify([
    cfg.namespace,
    cfg.cacheOrigin,
    cfg[field],
    cfg.cacheEnv,
    adapterId(shared),
    adapterId(durable),
    key,
  ]);
}

/**
 * Resolve one of the configured schema versions (`apiVersion`, `dataVersion`,
 * `tagVersion`) with the active request's `cacheEnv` applied exactly once.
 */
export function resolveConfiguredVersion(
  field: "apiVersion" | "dataVersion" | "tagVersion",
  explicitVersion?: string | null,
  options: {
    cacheEnv?: string | null;
    fallback?: string;
    maxLen?: number;
  } = {}
): string {
  const cfg = getActiveCacheConfig();
  const cacheEnv =
    options.cacheEnv !== undefined ? options.cacheEnv : cfg.cacheEnv;
  return resolveStoreVersion(
    explicitVersion ?? cfg[field],
    cacheEnv,
    options.fallback ?? "v1",
    options.maxLen ?? 64
  );
}
