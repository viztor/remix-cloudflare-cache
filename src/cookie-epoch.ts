/**
 * Unified Stateless HMAC Cookie-Epoch Kernel (`cookie-epoch.ts`).
 *
 * Powers `$0`, zero-KV, zero-purge-quota per-user Read-Your-Own-Writes across
 * both `remixCache()` (`__rc_ep`) and `createCloudflareRemixApp` / `defineCacheRules`
 * (`__u_ep`), with `[activeSecret, ...oldSecrets]` key-rotation support,
 * cross-subdomain `domain` attributes, pluggable `generateNonce`, and
 * `enabled: false` kill-switch support.
 */

import { getActiveUserEpoch, setActiveUserEpoch } from "./context.ts";
import {
  deriveWebSubjectRef,
  type EpochSecretInput,
  fromBase64UrlBytes,
  generateEpochNonce,
  hmacSha256BytesSync,
  hmacSha256HexSync,
  loadWebHmacKey,
  normalizeEpochSecrets,
  primaryEpochSecret,
  timingSafeEqualAscii,
  timingSafeEqualBytes,
  toBase64UrlBytes,
} from "./crypto.ts";
import { readCookieValue } from "./http-utils.ts";

/** Default HttpOnly cookie name used by `createCookieEpochManager` and `remixCache()`. */
export const DEFAULT_COOKIE_EPOCH_NAME = "__rc_ep";

/** Default HttpOnly cookie name storing the per-user signed cache epoch nonce. */
export const DEFAULT_USER_EPOCH_COOKIE = "__u_ep";

/** Derive the pseudonymous 12-byte (16-char base64url) subject hash used in `v1.*` Cookie-Epoch tokens. */
export function deriveCookieEpochSubjectHash(
  secret: string,
  rawSubject: string
): string {
  const mac = hmacSha256BytesSync(secret, `sub:${rawSubject.trim()}`);
  return toBase64UrlBytes(mac.subarray(0, 12));
}

export type CreateSignedUserEpochOptions = {
  /** Optional explicit nonce (defaults to 8-byte random hex). */
  nonce?: string;
  /**
   * Optional expiration TTL in seconds embedded in compact 3-part tokens
   * (`{nonce}.{expUnixSec}.{hmac16}`). When omitted in `"compact"` mode, creates
   * a 2-part `{nonce}.{hmac16}` token.
   */
  ttlSec?: number;
  /** Clock override in epoch ms for deterministic tests. */
  nowMs?: number;
  /**
   * Wire format:
   * - `"compact"` (default): `{nonce}.{expUnixSec}.{hmac16}` (or `{nonce}.{hmac16}`)
   * - `"v1"`: `v1.{subjectHash}.{nonce}.{iatBase36}.{sigBase64Url}` (shared with `createCookieEpochManager`)
   */
  format?: "compact" | "v1";
};

/**
 * Create a signed per-user cache epoch token bound to `(userId, secret)`.
 * Clients cannot forge arbitrary epochs to flood PoP cache.
 */
export function createSignedUserEpoch(
  userId: string,
  secret: EpochSecretInput,
  nonceOrOptions?: string | CreateSignedUserEpochOptions
): string {
  const primary = primaryEpochSecret(secret);
  if (!primary) {
    throw new Error("createSignedUserEpoch requires a non-empty secret.");
  }
  const opts: CreateSignedUserEpochOptions =
    typeof nonceOrOptions === "string"
      ? { nonce: nonceOrOptions }
      : (nonceOrOptions ?? {});
  const cleanNonce = (opts.nonce ?? generateEpochNonce())
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, "");
  const effectiveNonce = cleanNonce || generateEpochNonce();
  const trimmedUser = userId.trim();

  if (opts.format === "v1") {
    const nowSec = Math.floor((opts.nowMs ?? Date.now()) / 1000);
    const iatBase36 = nowSec.toString(36);
    const subjectHash = deriveCookieEpochSubjectHash(primary, trimmedUser);
    const unsigned = `v1.${subjectHash}.${effectiveNonce}.${iatBase36}`;
    const sig = toBase64UrlBytes(hmacSha256BytesSync(primary, unsigned));
    return `${unsigned}.${sig}`;
  }

  if (opts.ttlSec !== undefined && Number.isFinite(opts.ttlSec)) {
    const nowSec = Math.floor((opts.nowMs ?? Date.now()) / 1000);
    const expSec = nowSec + Math.max(1, Math.floor(opts.ttlSec));
    const sig = hmacSha256HexSync(
      primary,
      `ep:${trimmedUser}:${effectiveNonce}:${expSec}`
    ).slice(0, 16);
    return `${effectiveNonce}.${expSec}.${sig}`;
  }

  const sig = hmacSha256HexSync(
    primary,
    `ep:${trimmedUser}:${effectiveNonce}`
  ).slice(0, 16);
  return `${effectiveNonce}.${sig}`;
}

export type VerifySignedUserEpochOptions = {
  /** Clock override in epoch ms for deterministic tests. */
  nowMs?: number;
  /** Max token age in seconds for `v1.*` `iat`-stamped tokens (defaults to `604_800` / 7 days). */
  maxAgeSec?: number;
};

export type VerifiedCookieEpochToken = {
  /** Verified epoch nonce value. */
  readonly epoch: string;
  /** Pseudonymous 16-char base64url subject hash derived with the matching secret. */
  readonly subjectRef: string;
  /** Combined `{subjectRef}:{epoch}` private slice key. */
  readonly userEpoch: string;
  /** Token wire format that verified (`"v1" | "expiring" | "legacy"`). */
  readonly format: "v1" | "expiring" | "legacy";
};

/**
 * Verify a signed Cookie-Epoch token (`__rc_ep` `v1.*`, 3-part expiring `__u_ep`,
 * or 2-part `__u_ep`) against `(userId, secret)` with `[activeSecret, ...oldSecrets]`
 * key-rotation support.
 */
export function verifySignedUserEpochDetailed(
  token: string | null | undefined,
  userId: string,
  secret: EpochSecretInput,
  nowMsOrOptions?: number | VerifySignedUserEpochOptions
): VerifiedCookieEpochToken | null {
  if (!token) return null;
  const secrets = normalizeEpochSecrets(secret);
  if (secrets.length === 0) return null;
  const trimmedUser = userId.trim();
  if (!trimmedUser) return null;

  const nowMs =
    typeof nowMsOrOptions === "number"
      ? nowMsOrOptions
      : (nowMsOrOptions?.nowMs ?? Date.now());
  const maxAgeSec =
    typeof nowMsOrOptions === "object" &&
    nowMsOrOptions?.maxAgeSec !== undefined
      ? Math.max(1, Math.floor(nowMsOrOptions.maxAgeSec))
      : 604_800;
  const nowSec = Math.floor(nowMs / 1000);
  const parts = token.split(".");

  if (parts.length === 5 && parts[0] === "v1") {
    const [, cookieSubHash, epoch, iatBase36, sigB64] = parts;
    if (
      !cookieSubHash ||
      !epoch ||
      !iatBase36 ||
      !sigB64 ||
      !/^[a-zA-Z0-9_-]{1,64}$/.test(epoch)
    ) {
      return null;
    }
    const iatSec = Number.parseInt(iatBase36, 36);
    const sigBytes = fromBase64UrlBytes(sigB64);
    if (
      !sigBytes ||
      sigBytes.byteLength !== 32 ||
      !Number.isFinite(iatSec) ||
      iatSec > nowSec + 60 ||
      nowSec - iatSec > maxAgeSec
    ) {
      return null;
    }
    const unsigned = `v1.${cookieSubHash}.${epoch}.${iatBase36}`;
    for (const sec of secrets) {
      const expectedSig = hmacSha256BytesSync(sec, unsigned);
      if (!timingSafeEqualBytes(sigBytes, expectedSig)) continue;
      const expectedSub = deriveCookieEpochSubjectHash(sec, trimmedUser);
      if (timingSafeEqualAscii(cookieSubHash, expectedSub)) {
        return {
          epoch,
          subjectRef: cookieSubHash,
          userEpoch: `${cookieSubHash}:${epoch}`,
          format: "v1",
        };
      }
    }
    return null;
  }

  if (parts.length === 3) {
    const [nonce, expStr, sig] = parts;
    if (
      !nonce ||
      !expStr ||
      !sig ||
      !/^[a-zA-Z0-9_-]{1,64}$/.test(nonce) ||
      !/^\d{1,12}$/.test(expStr) ||
      !/^[0-9a-f]{16}$/.test(sig)
    ) {
      return null;
    }
    const expSec = Number(expStr);
    if (!Number.isFinite(expSec) || nowSec > expSec) {
      return null;
    }
    for (const sec of secrets) {
      const expected = hmacSha256HexSync(
        sec,
        `ep:${trimmedUser}:${nonce}:${expStr}`
      ).slice(0, 16);
      if (timingSafeEqualAscii(sig, expected)) {
        const subjectRef = deriveCookieEpochSubjectHash(sec, trimmedUser);
        return {
          epoch: nonce,
          subjectRef,
          userEpoch: `${subjectRef}:${nonce}`,
          format: "expiring",
        };
      }
    }
    return null;
  }

  if (parts.length === 2) {
    const [nonce, sig] = parts;
    if (
      !nonce ||
      !sig ||
      !/^[a-zA-Z0-9_-]{1,64}$/.test(nonce) ||
      !/^[0-9a-f]{16}$/.test(sig)
    ) {
      return null;
    }
    for (const sec of secrets) {
      const expected = hmacSha256HexSync(
        sec,
        `ep:${trimmedUser}:${nonce}`
      ).slice(0, 16);
      if (timingSafeEqualAscii(sig, expected)) {
        const subjectRef = deriveCookieEpochSubjectHash(sec, trimmedUser);
        return {
          epoch: nonce,
          subjectRef,
          userEpoch: `${subjectRef}:${nonce}`,
          format: "legacy",
        };
      }
    }
    return null;
  }

  return null;
}

/**
 * Verify a signed Cookie-Epoch token (`__u_ep` or `__rc_ep`) against `(userId, secret)`.
 * Returns the verified epoch nonce on success, or `null` if missing, expired, or tampered.
 */
export function verifySignedUserEpoch(
  token: string | null | undefined,
  userId: string,
  secret: EpochSecretInput,
  nowMsOrOptions?: number | VerifySignedUserEpochOptions
): string | null {
  return (
    verifySignedUserEpochDetailed(token, userId, secret, nowMsOrOptions)
      ?.epoch ?? null
  );
}

export type ReadVerifiedUserEpochOptions = VerifySignedUserEpochOptions & {
  /**
   * Alternate cookie names checked ONLY when `cookieName` is absent on the request.
   * Defaults to interoperable sibling lookup between `"__u_ep"` and `"__rc_ep"`.
   * Pass `false` to disable sibling cookie lookup.
   */
  fallbackCookieNames?: readonly string[] | false;
};

/** Default sibling fallback cookie list unifying `"__rc_ep"` and `"__u_ep"`. */
export function resolveFallbackEpochCookieNames(
  cookieName: string,
  explicit?: readonly string[] | false
): readonly string[] {
  if (explicit === false) return [];
  if (explicit !== undefined) {
    return explicit.filter((n) => Boolean(n && n !== cookieName));
  }
  if (cookieName === DEFAULT_USER_EPOCH_COOKIE) {
    return [DEFAULT_COOKIE_EPOCH_NAME];
  }
  if (cookieName === DEFAULT_COOKIE_EPOCH_NAME) {
    return [DEFAULT_USER_EPOCH_COOKIE];
  }
  return [];
}

/**
 * Strictly read and verify the signed per-user Cookie-Epoch (`__u_ep` or `__rc_ep`)
 * from a `Request`, returning full subject-bound metadata or `null` on missing,
 * expired, or tampered cookies (never downgrading to static `"0"`).
 */
export function readVerifiedUserEpochDetailed(
  request: Request,
  userId: string,
  secret?: EpochSecretInput | null,
  cookieName = DEFAULT_USER_EPOCH_COOKIE,
  nowMsOrOptions?: number | ReadVerifiedUserEpochOptions
): VerifiedCookieEpochToken | null {
  if (!secret || normalizeEpochSecrets(secret).length === 0) return null;
  const cookieHeader = request.headers.get("cookie");
  if (!cookieHeader) return null;

  const verifyOpts: VerifySignedUserEpochOptions | number | undefined =
    typeof nowMsOrOptions === "number"
      ? nowMsOrOptions
      : nowMsOrOptions
        ? {
            nowMs: nowMsOrOptions.nowMs,
            maxAgeSec: nowMsOrOptions.maxAgeSec,
          }
        : undefined;

  const rawPrimary = readCookieValue(cookieHeader, cookieName);
  if (rawPrimary !== null && rawPrimary.length > 0) {
    return verifySignedUserEpochDetailed(
      rawPrimary,
      userId,
      secret,
      verifyOpts
    );
  }

  const fallbacks = resolveFallbackEpochCookieNames(
    cookieName,
    typeof nowMsOrOptions === "object"
      ? nowMsOrOptions.fallbackCookieNames
      : undefined
  );
  for (const altName of fallbacks) {
    const rawAlt = readCookieValue(cookieHeader, altName);
    if (rawAlt !== null && rawAlt.length > 0) {
      return verifySignedUserEpochDetailed(rawAlt, userId, secret, verifyOpts);
    }
  }
  return null;
}

/**
 * Strictly read and verify the signed per-user epoch cookie from a `Request`.
 *
 * Returns `null` (NEVER a static `"0"` fallback) if the cookie is missing,
 * expired, or forged — preventing stale-read downgrades when a client drops
 * the epoch cookie after mutating data.
 */
export function readVerifiedUserEpochOrNull(
  request: Request,
  userId: string,
  secret?: EpochSecretInput | null,
  cookieName = DEFAULT_USER_EPOCH_COOKIE,
  nowMsOrOptions?: number | ReadVerifiedUserEpochOptions
): string | null {
  return (
    readVerifiedUserEpochDetailed(
      request,
      userId,
      secret,
      cookieName,
      nowMsOrOptions
    )?.epoch ?? null
  );
}

/**
 * Read and verify the signed per-user cache epoch cookie (`__u_ep` or `__rc_ep`)
 * from a `Request`, falling back to `"0"` when absent.
 */
export function readVerifiedUserEpoch(
  request: Request,
  userId: string,
  secret?: EpochSecretInput | null,
  cookieName = DEFAULT_USER_EPOCH_COOKIE,
  nowMsOrOptions?: number | ReadVerifiedUserEpochOptions
): string {
  return (
    readVerifiedUserEpochOrNull(
      request,
      userId,
      secret,
      cookieName,
      nowMsOrOptions
    ) ?? "0"
  );
}

export type UserEpochCookieOptions = {
  /** Cookie name (defaults to `"__u_ep"`). */
  cookieName?: string;
  /** Optional explicit nonce (defaults to 8-byte random hex). */
  nonce?: string;
  /** Cookie `Max-Age` and signed token expiration TTL in seconds. Defaults to `120`. */
  maxAgeSec?: number;
  /** Clock override in epoch ms for deterministic tests. */
  nowMs?: number;
  /** Cookie path (defaults to `"/"`). */
  path?: string;
  /** Optional Cookie `Domain` attribute for cross-subdomain (`*.saas.example`) multi-tenant setups. */
  domain?: string;
  /** SameSite policy (defaults to `"Lax"`). */
  sameSite?: "Lax" | "Strict" | "None";
  /** Secure flag (defaults to `true`). */
  secure?: boolean;
  /** HttpOnly flag (defaults to `true`). */
  httpOnly?: boolean;
  /** Wire format (`"compact"` default or `"v1"` subject-hashed base64url). */
  format?: "compact" | "v1";
};

/**
 * Build a `Set-Cookie` header value that rotates the signed per-user cache
 * epoch (`__u_ep` or `__rc_ep`) with an embedded timestamp.
 */
export function buildUserEpochSetCookie(
  userId: string,
  secret: EpochSecretInput,
  options?: UserEpochCookieOptions
): { headerValue: string; nonce: string; token: string } {
  const nonce = options?.nonce ?? generateEpochNonce();
  const maxAge = Math.max(10, Math.floor(options?.maxAgeSec ?? 120));
  const token = createSignedUserEpoch(userId, secret, {
    nonce,
    ttlSec: maxAge,
    nowMs: options?.nowMs,
    format: options?.format,
  });
  const name = options?.cookieName ?? DEFAULT_USER_EPOCH_COOKIE;
  const path = options?.path ?? "/";
  const sameSite = options?.sameSite ?? "Lax";
  const parts = [`${name}=${token}`, `Path=${path}`, `Max-Age=${maxAge}`];
  if (options?.domain?.trim() && !name.startsWith("__Host-")) {
    parts.push(`Domain=${options.domain.trim()}`);
  }
  if (options?.httpOnly !== false) parts.push("HttpOnly");
  if (options?.secure !== false) parts.push("Secure");
  parts.push(`SameSite=${sameSite}`);
  return { headerValue: parts.join("; "), nonce, token };
}

/**
 * Append a rotated signed Cookie-Epoch `Set-Cookie` header onto a mutation or
 * Server Action response's `Headers` for instant $0 O(1) per-user RYOW, and
 * record the new epoch in the active `AsyncLocalStorage` context.
 */
export function rotateUserCacheEpoch(
  headers: Headers,
  userId: string,
  secret: EpochSecretInput,
  options?: UserEpochCookieOptions
): string {
  const { headerValue, nonce } = buildUserEpochSetCookie(
    userId,
    secret,
    options
  );
  setActiveUserEpoch(userId, nonce);
  headers.append("set-cookie", headerValue);
  return nonce;
}

let cookieEpochSeq = 0;

function defaultNextCookieEpochToken(nowMs: number): string {
  cookieEpochSeq = (cookieEpochSeq + 1) & 0xffff;
  return `${nowMs.toString(36)}-${cookieEpochSeq.toString(36)}`;
}

export type CookieEpochOptions = {
  /** Master toggle (`false` disables epoch resolution & rotation, causing `scope: "private"` routes to fail closed to `BYPASS`). Defaults to `true`. */
  enabled?: boolean;
  /** Single HMAC secret (>= 16 chars; >= 32 chars recommended) or `[activeSecret, ...oldSecrets]` for rotation. */
  secret: EpochSecretInput;
  /**
   * Extract the authenticated user ID or raw session ID from the request.
   * Return `null` / `undefined` for anonymous visitors (`scope: "private"` safely BYPASSes).
   */
  resolveSubject: (
    request: Request
  ) => string | null | undefined | Promise<string | null | undefined>;
  /** Cookie name (default `"__rc_ep"`). */
  cookieName?: string;
  /**
   * Alternate cookie names checked when `cookieName` is absent on the request.
   * Defaults to sibling interoperability between `"__rc_ep"` and `"__u_ep"`.
   * Pass `false` to disable sibling cookie lookup.
   */
  fallbackCookieNames?: readonly string[] | false;
  /** Cookie & signed `iat` lifetime in seconds; set >= longest private route TTL (default 7 days). */
  maxAgeSeconds?: number;
  /** Cookie `Path` attribute (defaults to `"/"`). */
  path?: string;
  /** Optional Cookie `Domain` attribute for cross-subdomain (`*.saas.example`) multi-tenant auth (ignored on `__Host-` cookies). */
  domain?: string;
  sameSite?: "Lax" | "Strict" | "None";
  /** Override `Secure` attribute (defaults to `true` on `https:` URLs or `"__Host-"` prefix). */
  secure?: boolean;
  /**
   * If `true`, an expired or tampered epoch cookie falls back to the
   * `{subjectHash}:0` baseline instead of returning `null` (BYPASS).
   * Defaults to `false` (fail-closed: prevents downgrading a mutated user to `:0`).
   */
  fallbackToBaselineOnInvalid?: boolean;
  /** Pluggable epoch nonce generator invoked on `rotateEpoch()`. */
  generateNonce?: (nowMs: number) => string;
  /** Optional clock override for deterministic tests. */
  nowMs?: () => number;
};

export type ResolvedRequestEpoch = {
  /** Pseudonymous 16-char base64url HMAC hash of the authenticated subject. */
  subjectRef: string;
  /** Full epoch key (`{subjectHash}:{epoch}`) folded into `/__rc/.../priv:{userEpoch}/...`. */
  userEpoch: string;
  /** Raw verified epoch token (`"0"` on baseline before first mutation). */
  epoch: string;
};

export type RotatedEpoch = {
  /** Pseudonymous 16-char base64url HMAC hash of the authenticated subject. */
  subjectRef: string;
  /** Full epoch key (`{subjectHash}:{epoch}`) folded into `/__rc/.../priv:{userEpoch}/...`. */
  userEpoch: string;
  /** Freshly minted raw epoch nonce. */
  epoch: string;
  /** Serialized `Set-Cookie` header value ready to append to the response. */
  setCookie: string;
};

export type EpochCookieManager = {
  readonly enabled: boolean;
  readonly cookieName: string;
  /** Resolve `{subjectHash}:{epoch}` (or `{subjectHash}:0` when no cookie yet) for `GET` lookups. */
  resolveRequestEpoch(request: Request): Promise<ResolvedRequestEpoch | null>;
  /** Mint a new epoch + `Set-Cookie` header value for `POST`/`PATCH`/`DELETE` mutations. */
  rotateEpoch(request: Request): Promise<RotatedEpoch | null>;
  /** Produce an expiring `Set-Cookie` header (`Max-Age=0`) for logout actions. */
  clearCookie(request: Request): string;
};

/** Create a unified stateless HMAC `__rc_ep` / `__u_ep` Cookie-Epoch manager. */
export function createCookieEpochManager(
  options: CookieEpochOptions
): EpochCookieManager {
  const enabled = options.enabled !== false;
  const secrets = normalizeEpochSecrets(options.secret);
  if (enabled && (secrets.length === 0 || secrets.some((s) => s.length < 16))) {
    throw new Error(
      "CookieEpochOptions.secret requires at least 16 characters."
    );
  }

  const cookieName = options.cookieName ?? DEFAULT_COOKIE_EPOCH_NAME;
  const fallbackNames = resolveFallbackEpochCookieNames(
    cookieName,
    options.fallbackCookieNames
  );
  const maxAgeSeconds = Math.max(
    1,
    Math.floor(options.maxAgeSeconds ?? 604_800)
  );
  const sameSite = options.sameSite ?? "Lax";
  const fallbackOnInvalid = options.fallbackToBaselineOnInvalid ?? false;
  const getNowMs = options.nowMs ?? (() => Date.now());
  const makeNonce = options.generateNonce ?? defaultNextCookieEpochToken;
  const cookiePath = cookieName.startsWith("__Host-")
    ? "/"
    : options.path?.trim() || "/";
  const cookieDomain =
    !cookieName.startsWith("__Host-") && options.domain?.trim()
      ? options.domain.trim()
      : null;

  const isSecure = (req: Request): boolean => {
    if (options.secure !== undefined) return options.secure;
    if (cookieName.startsWith("__Host-")) return true;
    try {
      return new URL(req.url).protocol === "https:";
    } catch {
      return true;
    }
  };

  const formatEpochCookie = (
    value: string,
    req: Request,
    maxAge: number
  ): string => {
    const attrs = [
      `${cookieName}=${value}`,
      `Path=${cookiePath}`,
      ...(cookieDomain ? [`Domain=${cookieDomain}`] : []),
      "HttpOnly",
      `SameSite=${sameSite}`,
      `Max-Age=${maxAge}`,
    ];
    if (isSecure(req)) attrs.push("Secure");
    return attrs.join("; ");
  };

  return {
    enabled,
    cookieName,

    async resolveRequestEpoch(
      request: Request
    ): Promise<ResolvedRequestEpoch | null> {
      if (!enabled) return null;
      const subject = (await options.resolveSubject(request))?.trim();
      if (!subject) return null;

      const cookieHeader = request.headers.get("cookie");
      const nowMs = getNowMs();
      let verifiedCookie: VerifiedCookieEpochToken | null = null;

      if (cookieHeader) {
        const rawPrimary = readCookieValue(cookieHeader, cookieName);
        if (rawPrimary !== null && rawPrimary.length > 0) {
          verifiedCookie = verifySignedUserEpochDetailed(
            rawPrimary,
            subject,
            secrets,
            { nowMs, maxAgeSec: maxAgeSeconds }
          );
          if (!verifiedCookie && !fallbackOnInvalid) {
            return null;
          }
        } else {
          for (const altName of fallbackNames) {
            const rawAlt = readCookieValue(cookieHeader, altName);
            if (rawAlt !== null && rawAlt.length > 0) {
              verifiedCookie = verifySignedUserEpochDetailed(
                rawAlt,
                subject,
                secrets,
                { nowMs, maxAgeSec: maxAgeSeconds }
              );
              if (verifiedCookie) break;
              if (!fallbackOnInvalid) {
                return null;
              }
            }
          }
        }
      }

      const keys = await Promise.all(secrets.map(loadWebHmacKey));
      const primarySubHash = await deriveWebSubjectRef(keys[0]!, subject);
      const activeAlsEpoch = getActiveUserEpoch(subject);
      if (activeAlsEpoch) {
        return {
          subjectRef: primarySubHash,
          userEpoch: `${primarySubHash}:${activeAlsEpoch}`,
          epoch: activeAlsEpoch,
        };
      }

      if (verifiedCookie) {
        return {
          subjectRef: verifiedCookie.subjectRef,
          userEpoch: verifiedCookie.userEpoch,
          epoch: verifiedCookie.epoch,
        };
      }

      return {
        subjectRef: primarySubHash,
        userEpoch: `${primarySubHash}:0`,
        epoch: "0",
      };
    },

    async rotateEpoch(request: Request): Promise<RotatedEpoch | null> {
      if (!enabled) return null;
      const subject = (await options.resolveSubject(request))?.trim();
      if (!subject) return null;

      const primarySecret = secrets[0]!;
      const primaryKey = await loadWebHmacKey(primarySecret);
      const nowMs = getNowMs();
      const subjectRef = await deriveWebSubjectRef(primaryKey, subject);
      const rawNonce = makeNonce(nowMs)
        .trim()
        .replace(/[^a-zA-Z0-9_-]/g, "");
      const epoch = rawNonce || defaultNextCookieEpochToken(nowMs);
      const token = createSignedUserEpoch(subject, primarySecret, {
        nonce: epoch,
        nowMs,
        format: "v1",
      });
      setActiveUserEpoch(subject, epoch);

      return {
        subjectRef,
        userEpoch: `${subjectRef}:${epoch}`,
        epoch,
        setCookie: formatEpochCookie(token, request, maxAgeSeconds),
      };
    },

    clearCookie(request: Request): string {
      return formatEpochCookie("", request, 0);
    },
  };
}
