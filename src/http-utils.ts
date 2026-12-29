/**
 * Shared zero-dependency HTTP header, Cookie, ETag, Vary, and content-type
 * utilities reused across gateway, L1 micro-cache, Cookie-Epoch, and router
 * cache middlewares.
 */

/** Remove shared-CDN cache directives and tags from a response header bag. */
export function stripCdnCacheHeaders(headers: Headers): void {
  headers.delete("cdn-cache-control");
  headers.delete("cloudflare-cdn-cache-control");
  headers.delete("cache-tag");
}

// Fetch headers are ByteStrings and edge tags require printable ASCII.
// Encode only at the HTTP boundary; durable markers use the original tag.
const TAG_ESCAPE = "~rc:";
export function toHeaderTag(tag: string): string {
  return /[^\x21-\x7e]|,/.test(tag) || tag.startsWith(TAG_ESCAPE)
    ? TAG_ESCAPE + encodeURIComponent(JSON.stringify(tag))
    : tag;
}

export function fromHeaderTag(tag: string): string {
  if (!tag.startsWith(TAG_ESCAPE)) return tag;
  try {
    const decoded: unknown = JSON.parse(
      decodeURIComponent(tag.slice(TAG_ESCAPE.length))
    );
    return typeof decoded === "string" ? decoded : tag;
  } catch {
    return tag;
  }
}

export function parseCsvTokens(value: string | null | undefined): string[] {
  return value
    ? value
        .split(",")
        .map((token) => token.trim())
        .filter(Boolean)
    : [];
}

/** Decode the logical tags from a Cache-Tag header or stored metadata. */
export function parseCsvTags(value: string | null | undefined): string[] {
  return parseCsvTokens(value).map(fromHeaderTag);
}

/** Respect a shorter loader or route lifetime without lengthening origin directives. */
export function boundMaxAge(control: string, seconds: number): string {
  const limit = Math.max(0, Math.floor(seconds));
  return control.replace(
    /((?:^|,)\s*(?:s-maxage|max-age)\s*=\s*"?)(\d+)/gi,
    (_, prefix: string, value: string) =>
      prefix + Math.min(Number(value), limit)
  );
}

/** Upper bound for shared reuse, before subtracting Age. A shared directive
 * takes precedence over browser max-age within the same header. */
export function sharedMaxAge(headers: Headers): number {
  let limit = Infinity;
  for (const name of [
    "cache-control",
    "cdn-cache-control",
    "cloudflare-cdn-cache-control",
  ]) {
    const control = headers.get(name);
    if (!control) continue;
    let shared: number | undefined;
    let general = Infinity;
    for (const part of control.split(",")) {
      const directive = /^\s*(s-maxage|max-age)\s*(?:=|$)/i.exec(part);
      if (!directive) continue;
      const value = /^\s*(?:"(\d+)"|(\d+))\s*$/.exec(
        part.slice(directive[0].length)
      );
      const seconds = Number(value?.[1] ?? value?.[2] ?? 0);
      if (!Number.isSafeInteger(seconds)) return 0;
      if (directive[1]!.toLowerCase() === "s-maxage") {
        shared = Math.min(shared ?? Infinity, seconds);
      } else {
        general = Math.min(general, seconds);
      }
    }
    limit = Math.min(limit, shared ?? general);
  }
  return limit;
}

/** Public stores expect credentials to have been removed by the caller. */
export function hasCredentials(
  headers: Headers,
  allowCookies = false
): boolean {
  return (
    (!allowCookies && headers.has("cookie")) ||
    headers.has("authorization") ||
    headers.has("proxy-authorization") ||
    headers.has("cf-access-jwt-assertion")
  );
}

/** Check the origin's policy before any adapter replaces its cache headers. */
export function forbidsStorage(
  headers: Headers,
  allowPrivate = false,
  allowSetCookie = false
): boolean {
  if (
    (!allowSetCookie && headers.has("set-cookie")) ||
    headers
      .get("vary")
      ?.split(",")
      .some((name) => name.trim() === "*")
  )
    return true;
  for (const name of [
    "cache-control",
    "cdn-cache-control",
    "cloudflare-cdn-cache-control",
  ]) {
    const value = headers.get(name);
    if (
      value &&
      (/\b(?:no-store|no-cache)\b/i.test(value) ||
        (!allowPrivate && /\bprivate\b/i.test(value)))
    )
      return true;
  }
  return false;
}

/** Append one or more header names to `Vary` case-insensitively without duplicates. */
export function appendVaryHeader(headers: Headers, ...tokens: string[]): void {
  const existing = headers.get("vary");
  const list = existing
    ? existing
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : [];
  const lower = new Set(list.map((s) => s.toLowerCase()));
  for (const token of tokens) {
    const trimmed = token.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (!lower.has(key)) {
      list.push(trimmed);
      lower.add(key);
    }
  }
  if (list.length > 0) {
    headers.set("vary", list.join(", "));
  }
}

function normalizeWeakEtagToken(token: string): string {
  const trimmed = token.trim();
  return trimmed.startsWith("W/") || trimmed.startsWith("w/")
    ? trimmed.slice(2).trim()
    : trimmed;
}

/** RFC 9110 weak ETag comparison for `If-None-Match` conditional GET/HEAD requests. */
export function matchesIfNoneMatch(
  etag: string | null | undefined,
  ifNoneMatchHeader: string | null | undefined
): boolean {
  if (!etag || !ifNoneMatchHeader) return false;
  const cleanHeader = ifNoneMatchHeader.trim();
  if (!cleanHeader) return false;
  if (cleanHeader === "*") return true;
  const target = normalizeWeakEtagToken(etag);
  if (!target) return false;
  for (const part of cleanHeader.split(",")) {
    if (normalizeWeakEtagToken(part) === target) {
      return true;
    }
  }
  return false;
}

/** Returns `true` when `Content-Type` denotes an HTML document or fragment. */
export function isHtmlContentType(headers: Headers): boolean {
  const ct = (headers.get("content-type") ?? "").toLowerCase();
  return ct.includes("text/html");
}

/** Normalize a single string or string list into trimmed unique non-empty values. */
export function toUniqueTrimmedList(
  input?: string | readonly string[]
): string[] {
  if (input === undefined) return [];
  const raw = typeof input === "string" ? [input] : input;
  return [...new Set(raw.map((s) => s.trim()).filter(Boolean))];
}

/** Parse a single cookie value by exact name from a `Cookie` request header. */
export function readCookieValue(
  cookieHeader: string | null | undefined,
  name: string
): string | null {
  if (!cookieHeader || !name) return null;
  for (const part of cookieHeader.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    if (key === name) {
      const raw = part.slice(idx + 1).trim();
      if (!raw.includes("%")) return raw;
      try {
        return decodeURIComponent(raw);
      } catch {
        return raw;
      }
    }
  }
  return null;
}
