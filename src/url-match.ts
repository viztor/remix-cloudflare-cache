/**
 * Zero-crypto URL Pathname Canonicalization, Dynamic Route Matching, and Query
 * Parameter Governance (`url-match.ts`).
 *
 * Extracted from `keying.ts` so lightweight consumers (`fence.ts`,
 * `implicit-tags.ts`, `i18n.ts`, `frame-key.ts`, `gateway.ts`) never pull in
 * cryptographic tables or Cookie-Epoch machinery.
 */

const DEFAULT_TRACKING_PARAMS = new Set([
  "gclid",
  "fbclid",
  "msclkid",
  "mc_cid",
  "mc_eid",
  "ref",
  "igshid",
  "_ga",
  "_gl",
]);

export type CanonicalizePathnameOptions = {
  /** `"strip"` (default) removes trailing `/` except root `"/"`; `"preserve"` keeps it. */
  trailingSlash?: "strip" | "preserve";
  /** Lowercase the entire canonical pathname. Defaults to `false`. */
  lowercase?: boolean;
};

function safeDecodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment).normalize("NFC");
  } catch {
    return segment.normalize("NFC");
  }
}

/**
 * Normalize a URL pathname into a single deterministic canonical representation:
 * - Decodes percent-encoded UTF-8 segments once (Unicode NFC) so `/co/星光`
 *   and `/co/%E6%98%9F%E5%85%89` map to the same cache key.
 * - Resolves `.` and `..` dot segments safely (preventing path-traversal key splits).
 * - Collapses duplicate slashes (`//` → `/`).
 * - Re-encodes decoded URL delimiters (`%2F`, `%3F`, `%23`, `%5C`) so a path
 *   segment can never split into a query string, fragment, or alternate path
 *   when interpolated into a cache URL.
 * - Strips trailing slashes (except `"/"`) by default; callers whose router
 *   treats trailing-slash aliases differently should redirect them before
 *   caching.
 */
export function canonicalizePathname(
  rawPathname: string,
  options?: CanonicalizePathnameOptions
): string {
  const raw = rawPathname.trim() || "/";
  const hadTrailingSlash = raw.length > 1 && raw.endsWith("/");
  const segments = raw.split("/");
  const resolved: string[] = [];

  for (const rawSeg of segments) {
    if (!rawSeg) continue;
    const decoded = safeDecodeSegment(rawSeg);
    if (decoded === ".") continue;
    if (decoded === "..") {
      resolved.pop();
      continue;
    }
    // Reject embedded slashes decoded from `%2F` by re-encoding them explicitly.
    // Also re-encode URL delimiters decoded from `%3F` / `%23` / `%5C` so a
    // decoded pathname segment can never split into a query string, fragment,
    // or alternate path when interpolated into a cache URL.
    const safeSeg = decoded
      .replaceAll("/", "%2F")
      .replaceAll("?", "%3F")
      .replaceAll("#", "%23")
      .replaceAll("\\", "%5C");
    resolved.push(options?.lowercase ? safeSeg.toLowerCase() : safeSeg);
  }

  if (resolved.length === 0) return "/";
  const joined = `/${resolved.join("/")}`;
  if (options?.trailingSlash === "preserve" && hadTrailingSlash) {
    return `${joined}/`;
  }
  return joined;
}

export type RouteMatchResult =
  | { matched: true; params: Record<string, string> }
  | { matched: false };

export type MatchRouteOptions = {
  /** Lowercase all extracted param values (or a specific subset of param names). */
  lowercaseParams?: boolean | readonly string[];
};

function shouldLowercaseParam(
  name: string,
  opt: boolean | readonly string[] | undefined
): boolean {
  if (!opt) return false;
  if (opt === true) return true;
  return opt.includes(name);
}

/**
 * Match a canonicalized pathname against a route pattern supporting:
 * - Exact static paths: `"/"`, `"/sitemap.xml"`, `"/api/search"`
 * - Named dynamic segments: `"/co/:slug"`, `"/places/:country/:city"`
 * - Suffixed dynamic segments: `"/badge/:slug.svg"`, `"/feeds/:name.xml"`
 * - Catch-all wildcards: `"/guides/*"` or `"/places/*path"` (1+ segments)
 */
export function matchRoutePattern(
  pattern: string,
  rawPathname: string,
  options?: MatchRouteOptions
): RouteMatchResult {
  const normPattern = canonicalizePathname(pattern);
  const normPath = canonicalizePathname(rawPathname);

  if (normPattern === "/") {
    return normPath === "/"
      ? { matched: true, params: {} }
      : { matched: false };
  }

  const patternSegs = normPattern.slice(1).split("/");
  const pathSegs = normPath === "/" ? [] : normPath.slice(1).split("/");
  const params: Record<string, string> = {};

  for (let i = 0; i < patternSegs.length; i += 1) {
    const pSeg = patternSegs[i]!;

    // Catch-all wildcard: `*` or `*name` (must be final segment)
    if (pSeg.startsWith("*")) {
      if (i >= pathSegs.length) {
        return { matched: false };
      }
      const rest = pathSegs.slice(i).join("/");
      const paramName = pSeg.slice(1) || "*";
      params[paramName] = shouldLowercaseParam(
        paramName,
        options?.lowercaseParams
      )
        ? rest.toLowerCase()
        : rest;
      return { matched: true, params };
    }

    if (i >= pathSegs.length) {
      return { matched: false };
    }
    const actualSeg = pathSegs[i]!;

    // Named param with optional literal suffix (e.g. `:slug` or `:slug.svg`)
    if (pSeg.startsWith(":")) {
      const suffixMatch = /^:([a-zA-Z0-9_]+)(.*)$/.exec(pSeg);
      if (!suffixMatch) return { matched: false };
      const paramName = suffixMatch[1]!;
      const literalSuffix = suffixMatch[2]!;
      if (literalSuffix) {
        if (
          !actualSeg.toLowerCase().endsWith(literalSuffix.toLowerCase()) ||
          actualSeg.length <= literalSuffix.length
        ) {
          return { matched: false };
        }
        const extracted = actualSeg.slice(
          0,
          actualSeg.length - literalSuffix.length
        );
        params[paramName] = shouldLowercaseParam(
          paramName,
          options?.lowercaseParams
        )
          ? extracted.toLowerCase()
          : extracted;
      } else {
        params[paramName] = shouldLowercaseParam(
          paramName,
          options?.lowercaseParams
        )
          ? actualSeg.toLowerCase()
          : actualSeg;
      }
      continue;
    }

    // Exact static segment comparison
    if (pSeg !== actualSeg) {
      return { matched: false };
    }
  }

  if (patternSegs.length !== pathSegs.length) {
    return { matched: false };
  }

  return { matched: true, params };
}

export type QueryKeyPolicy =
  | "ignore"
  | {
      mode: "allowlist";
      /** Only these query parameter names participate in the cache key (all others are dropped). */
      allow: readonly string[];
      /** Lowercase & trim values for these query params (`true` = all allowed params). */
      lowercase?: boolean | readonly string[];
      /** Default values stripped so `?page=1` shares the exact same key as no `page` param. */
      defaults?: Readonly<Record<string, string>>;
      /** Drop tracking params (`utm_*`, `gclid`, `fbclid`, etc.). Defaults to `true`. */
      stripTracking?: boolean;
    }
  | {
      mode: "all";
      /** Lowercase & trim values for these query params (`true` = all params). */
      lowercase?: boolean | readonly string[];
      /** Specific query param names to drop from the cache key. */
      drop?: readonly string[];
      /** Drop tracking params (`utm_*`, `gclid`, `fbclid`, etc.). Defaults to `true`. */
      stripTracking?: boolean;
    };

function isTrackingParam(name: string): boolean {
  const lower = name.toLowerCase();
  return lower.startsWith("utm_") || DEFAULT_TRACKING_PARAMS.has(lower);
}

/**
 * Canonicalize a URL's query parameters according to a rule's `QueryKeyPolicy`.
 *
 * Returns a deterministically sorted query string without a leading `?`.
 */
export function canonicalizeQuery(
  searchParams: URLSearchParams,
  policy: QueryKeyPolicy = { mode: "all", stripTracking: true }
): string {
  if (policy === "ignore") return "";

  const out = new URLSearchParams();
  const stripTracking = policy.stripTracking !== false;
  const allowSet =
    policy.mode === "allowlist"
      ? new Set(policy.allow.map((k) => k.toLowerCase()))
      : null;
  const dropSet =
    policy.mode === "all" && policy.drop
      ? new Set(policy.drop.map((k) => k.toLowerCase()))
      : null;
  const lowercaseSet = Array.isArray(policy.lowercase)
    ? new Set(policy.lowercase.map((k) => k.toLowerCase()))
    : null;
  const lowercaseAll = policy.lowercase === true;
  const defaults = policy.mode === "allowlist" ? policy.defaults : undefined;

  for (const [rawKey, rawValue] of searchParams.entries()) {
    const keyLower = rawKey.toLowerCase();
    if (stripTracking && isTrackingParam(keyLower)) continue;
    if (allowSet && !allowSet.has(keyLower)) continue;
    if (dropSet && dropSet.has(keyLower)) continue;

    let value = rawValue.trim();
    if (lowercaseAll || lowercaseSet?.has(keyLower)) {
      value = value.toLowerCase();
    }
    if (!value) continue;

    const canonicalKey = allowSet ? keyLower : rawKey;
    const defaultVal = defaults?.[canonicalKey] ?? defaults?.[rawKey];
    if (defaultVal !== undefined && value === defaultVal) continue;

    out.append(canonicalKey, value);
  }

  out.sort();
  return out.toString();
}
