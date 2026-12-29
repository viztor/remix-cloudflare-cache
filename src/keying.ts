/**
 * Bounded Deterministic Cache Keying & Hashed Scope Identifiers (`keying.ts`).
 *
 * Composes zero-dependency cryptographic primitives (`crypto.ts`), URL/route
 * canonicalizers (`url-match.ts`), and Cookie-Epoch helpers (`cookie-epoch.ts`)
 * into deterministic, bounded-length cache keys and secret-salted user/tenant
 * scope identifiers.
 */

import {
  buildUserEpochSetCookie,
  createCookieEpochManager,
  createSignedUserEpoch,
  DEFAULT_COOKIE_EPOCH_NAME,
  DEFAULT_USER_EPOCH_COOKIE,
  deriveCookieEpochSubjectHash,
  readVerifiedUserEpoch,
  readVerifiedUserEpochDetailed,
  readVerifiedUserEpochOrNull,
  resolveFallbackEpochCookieNames,
  rotateUserCacheEpoch,
  verifySignedUserEpoch,
  verifySignedUserEpochDetailed,
} from "./cookie-epoch.ts";
import type {
  CookieEpochOptions,
  CreateSignedUserEpochOptions,
  EpochCookieManager,
  ReadVerifiedUserEpochOptions,
  ResolvedRequestEpoch,
  RotatedEpoch,
  UserEpochCookieOptions,
  VerifiedCookieEpochToken,
  VerifySignedUserEpochOptions,
} from "./cookie-epoch.ts";
import {
  type EpochSecretInput,
  fromBase64UrlBytes,
  generateEpochNonce,
  hmacSha256BytesSync,
  hmacSha256HexSync,
  normalizeEpochSecrets,
  primaryEpochSecret,
  sha256HexSync,
  timingSafeEqualAscii,
  timingSafeEqualBytes,
  toBase64UrlBytes,
} from "./crypto.ts";
import { readCookieValue } from "./http-utils.ts";
import {
  canonicalizePathname,
  canonicalizeQuery,
  matchRoutePattern,
} from "./url-match.ts";
import type {
  CanonicalizePathnameOptions,
  MatchRouteOptions,
  QueryKeyPolicy,
  RouteMatchResult,
} from "./url-match.ts";

const textEncoder = new TextEncoder();

/**
 * Derive a non-reversible, URL/R2-safe scope identifier for per-user,
 * per-tenant, or per-segment caches so raw user IDs, emails, or tokens never
 * appear in cache keys or storage paths.
 */
export function hashScopeIdentifier(
  scopeKind: "user" | "tenant" | "segment",
  rawId: string,
  secret?: EpochSecretInput | null
): string {
  const clean = rawId.trim();
  const primary = primaryEpochSecret(secret);
  const digest = primary
    ? hmacSha256HexSync(primary, `${scopeKind}:${clean}`)
    : sha256HexSync(`${scopeKind}:${clean}`);
  return `${scopeKind}-${digest.slice(0, 24)}`;
}

/**
 * Build an epoch-independent hashed `Cache-Tag` for a user, tenant, or segment
 * (e.g. `user-<hmac16>`).
 *
 * Pair with Cookie-Epoch for hybrid invalidation:
 * - High-frequency browser mutations rotate `__u_ep` ($0, 0 purge quota).
 * - Rare out-of-band server webhooks (Stripe, admin bans) call
 *   `revalidateTag(buildScopeEdgeTag("user", userId, secret), { mode: "purge" })`
 *   to evict ALL devices and epochs in 1 single `EdgeCache.purge()` call.
 */
export function buildScopeEdgeTag(
  scopeKind: "user" | "tenant" | "segment",
  rawId: string,
  secret?: EpochSecretInput | null
): string {
  const clean = rawId.trim();
  if (!clean) {
    throw new Error(`Empty scope identifier for scope "${scopeKind}"`);
  }
  const payload = `tag:${scopeKind}:${clean}`;
  const primary = primaryEpochSecret(secret);
  const digest = primary
    ? hmacSha256HexSync(primary, payload)
    : sha256HexSync(payload);
  return `${scopeKind}-${digest.slice(0, 16)}`;
}

/**
 * Enforce a strict byte-length cap on any cache key or R2 object key without
 * ever returning `null` (which would silently bypass caching on long CJK or
 * multi-facet URLs).
 *
 * Short keys remain 100% human-readable; overflowing keys keep a readable
 * ASCII/UTF-8 prefix plus a deterministic 16-hex-char SHA-256 suffix.
 */
export function boundCacheKeyLength(rawKey: string, maxBytes = 200): string {
  const bytes = textEncoder.encode(rawKey);
  if (bytes.length <= maxBytes) return rawKey;

  const hash = sha256HexSync(bytes).slice(0, 16);
  const suffix = `~h:${hash}`;
  const budget = Math.max(16, maxBytes - suffix.length);

  // Truncate cleanly on UTF-8 character boundaries so no broken surrogates appear.
  let prefix = "";
  let used = 0;
  for (const ch of rawKey) {
    const chLen = textEncoder.encode(ch).length;
    if (used + chLen > budget) break;
    prefix += ch;
    used += chLen;
  }
  return `${prefix}${suffix}`;
}

export type DeterministicCacheKeyInput = {
  /** Schema or shell generation prefix (e.g. `"v4"`, `"api-v1"`). */
  generation: string;
  /** Multi-tenant / host / locale dimensions (e.g. `["web", "en"]`). */
  variant?: readonly string[];
  /** Optional hashed scope token (`"public"`, `"user-a1b2..."`, `"tenant-c3d4..."`). */
  scope?: string;
  /** Canonical pathname (e.g. `"/products/acme"`). */
  pathname: string;
  /** Canonical sorted query string without leading `?`. */
  query?: string;
  /** Maximum UTF-8 byte length before appending deterministic SHA-256 suffix. Defaults to 200. */
  maxBytes?: number;
};

/**
 * Construct a bounded, collision-free, human-inspectable cache key across all
 * cache dimensions (generation, variant/host/locale, auth scope, path, query).
 */
export function buildDeterministicCacheKey(
  input: DeterministicCacheKeyInput
): string {
  const parts: string[] = [input.generation];
  if (input.variant) {
    for (const v of input.variant) {
      if (v) parts.push(v);
    }
  }
  if (input.scope && input.scope !== "public") {
    parts.push(input.scope);
  }
  const pathWithQuery = input.query
    ? `${input.pathname}?${input.query}`
    : input.pathname;
  parts.push(pathWithQuery);
  return boundCacheKeyLength(parts.join(":"), input.maxBytes ?? 200);
}

export {
  buildUserEpochSetCookie,
  canonicalizePathname,
  canonicalizeQuery,
  createCookieEpochManager,
  createSignedUserEpoch,
  DEFAULT_COOKIE_EPOCH_NAME,
  DEFAULT_USER_EPOCH_COOKIE,
  deriveCookieEpochSubjectHash,
  fromBase64UrlBytes,
  generateEpochNonce,
  hmacSha256BytesSync,
  hmacSha256HexSync,
  matchRoutePattern,
  normalizeEpochSecrets,
  primaryEpochSecret,
  readCookieValue,
  readVerifiedUserEpoch,
  readVerifiedUserEpochDetailed,
  readVerifiedUserEpochOrNull,
  resolveFallbackEpochCookieNames,
  rotateUserCacheEpoch,
  sha256HexSync,
  timingSafeEqualAscii,
  timingSafeEqualBytes,
  toBase64UrlBytes,
  verifySignedUserEpoch,
  verifySignedUserEpochDetailed,
};
export type {
  CanonicalizePathnameOptions,
  CookieEpochOptions,
  CreateSignedUserEpochOptions,
  EpochCookieManager,
  EpochSecretInput,
  MatchRouteOptions,
  QueryKeyPolicy,
  ReadVerifiedUserEpochOptions,
  ResolvedRequestEpoch,
  RotatedEpoch,
  RouteMatchResult,
  UserEpochCookieOptions,
  VerifiedCookieEpochToken,
  VerifySignedUserEpochOptions,
};
