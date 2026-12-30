/**
 * Shared R2 Object, Metadata, Tag, Version, Header, and Content-Hash Utilities
 * (`r2-store-utils.ts`).
 *
 * Centralizes version string sanitization, R2 custom-metadata numeric/tag
 * parsing, R2 stream-or-text decoding, storable response guards, CDN policy
 * formatting, OOM-safe R2 response persistence/presentation, and pluggable
 * `storage` / `tagManifest` option resolution across `html-store.ts`,
 * `api-store.ts`, `scoped-store.ts`, and `fetch-cache.ts`.
 */

import { getRequestCacheContext } from "./context.ts";
import type { TagManifestRuntimeOptions } from "./context.ts";
import { sha256ChunksHexSync, sha256HexSync } from "./crypto.ts";
import {
  boundMaxAge,
  forbidsStorage,
  isHtmlContentType,
  parseCacheDurations,
  parseCsvTags,
  parseCsvTokens,
  stripCdnCacheHeaders,
  upstreamAge,
} from "./http-utils.ts";
import {
  evaluateIsolateTagStateSync,
  getFreshCacheTimestamp,
  getTagInvalidationDeadlineMs,
} from "./tag-manifest.ts";
import type { TagManifestStore } from "./tag-manifest.ts";
import { DEFAULT_MAX_R2_BODY_BYTES } from "./types.ts";
import type {
  EdgePolicy,
  R2BucketLike,
  R2ObjectLike,
  R2RevalidationEvent,
  ResponseStoreStatus,
} from "./types.ts";

export { sanitizeStoreVersion } from "./cache-version.ts";

/** Parse a finite numeric field from R2 `customMetadata`, or `null` if absent/invalid. */
export function parseR2MetaNumber(
  meta: Record<string, string> | undefined,
  key: string
): number | null {
  const raw = meta?.[key];
  if (!raw) return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

export { parseCsvTags };

// Retain only the CORS fields used on actual GET/HEAD responses. The Vary
// fingerprint is checked before these headers can be replayed from R2.
const corsFields = [
  "access-control-allow-origin",
  "access-control-allow-credentials",
  "access-control-expose-headers",
];

export function corsMetadata(headers: Headers): Record<string, string> {
  const metadata: Record<string, string> = {};
  for (const field of corsFields) {
    const value = headers.get(field);
    if (value !== null) metadata[field] = value;
  }
  return metadata;
}

export function restoreCorsHeaders(
  headers: Headers,
  metadata: Record<string, string>
): void {
  for (const field of corsFields) {
    if (metadata[field] !== undefined) headers.set(field, metadata[field]);
  }
}

// A route key can represent just one response variant at a time. Never reuse
// it for different request headers, including on SWR and stale-if-error paths.
export function varyFingerprint(vary: string, request: Request): string {
  const fields = parseCsvTokens(vary)
    .map((name) => name.toLowerCase())
    .sort();
  return sha256HexSync(
    JSON.stringify(fields.map((field) => [field, request.headers.get(field)]))
  );
}

export function allowsPublicPolicy(policy: EdgePolicy): boolean {
  return (
    policy.freshSec > 0 &&
    !/\b(?:no-store|no-cache|private)\b/i.test(policy.browser)
  );
}

// These stores have distinct browser and shared policies. Browser max-age=0
// is common for HTML and must not disable the independently configured CDN.
export function limitSharedPolicy(
  policy: EdgePolicy,
  browser: string | null | undefined,
  cdn: string | null | undefined,
  cloudflare?: string | null
): EdgePolicy {
  let { freshSec, staleSec, staleIfErrorSec } = policy;
  if (browser && /\bs-maxage\b/i.test(browser)) {
    const { shared } = parseCacheDurations(browser);
    if (shared !== undefined) {
      freshSec = Math.min(freshSec, shared);
      staleSec = staleIfErrorSec = 0;
    }
  }
  for (const control of [cdn, cloudflare]) {
    if (!control) continue;
    const { maxAge, shared, revalidate, swr, sie } =
      parseCacheDurations(control);
    freshSec = Math.min(freshSec, maxAge);
    if (revalidate || shared !== undefined) {
      staleSec = staleIfErrorSec = 0;
    } else {
      staleSec = Math.min(staleSec, swr ?? 0);
      staleIfErrorSec = Math.min(staleIfErrorSec, sie ?? 0);
    }
  }
  return { ...policy, freshSec, staleSec, staleIfErrorSec };
}

export function responsePolicy(
  headers: Headers,
  policy: EdgePolicy
): EdgePolicy {
  const bounded = limitSharedPolicy(
    policy,
    headers.get("cache-control") ?? policy.browser,
    headers.get("cdn-cache-control"),
    headers.get("cloudflare-cdn-cache-control")
  );
  if (upstreamAge(headers) >= bounded.freshSec) bounded.freshSec = 0;
  return bounded;
}

export function applyPublicPolicy(
  headers: Headers,
  route: EdgePolicy,
  tightened: boolean
): void {
  const policy = responsePolicy(headers, route);
  if (!(policy.freshSec > 0)) {
    headers.set("cache-control", "private, no-store");
    stripCdnCacheHeaders(headers);
    return;
  }
  headers.set(
    "cache-control",
    boundMaxAge(headers.get("cache-control") ?? policy.browser, policy.freshSec)
  );
  if (tightened) headers.delete("cloudflare-cdn-cache-control");
  if (
    tightened ||
    (!headers.has("cdn-cache-control") &&
      !headers.has("cloudflare-cdn-cache-control"))
  ) {
    headers.set("cdn-cache-control", formatCdnPolicy(policy));
  } else {
    for (const field of ["cdn-cache-control", "cloudflare-cdn-cache-control"]) {
      const value = headers.get(field);
      if (value)
        headers.set(
          field,
          boundMaxAge(value, policy.freshSec).replace(
            /((?:^|,)\s*(stale-while-revalidate|stale-if-error)\s*=\s*"?)(\d+)/gi,
            (_, prefix: string, name: string, raw: string) =>
              prefix +
              Math.min(
                Number(raw),
                name.toLowerCase() === "stale-if-error"
                  ? policy.staleIfErrorSec
                  : policy.staleSec
              )
          )
        );
    }
  }
}

// Only a confirmed miss (null) can fall back to an older build snapshot.
// A failed read or an unusable object (undefined) must go to the origin.
export async function readR2Variant(
  bucket: R2BucketLike,
  key: string,
  request: Request,
  policyFor: (status: number) => EdgePolicy,
  scoped = false
): Promise<R2ObjectLike | null | undefined> {
  let obj: R2ObjectLike | null = null;
  try {
    obj = await bucket.get(key);
    const meta = obj?.customMetadata;
    if (!obj) return obj;
    if (
      meta &&
      (!meta.vary || meta.variant === varyFingerprint(meta.vary, request))
    ) {
      // A rule may have been tightened since an earlier deployment wrote
      // this key. Apply both limits, including on SWR and error fallbacks.
      const route = policyFor(parseR2MetaNumber(meta, "status") ?? 200);
      // Older objects may carry a shorter CDN directive than their numeric TTL.
      const policy = scoped
        ? route
        : limitSharedPolicy(route, meta.browserCc, meta.cdnCc);
      const freshSec = Math.min(
        policy.freshSec,
        parseR2MetaNumber(meta, "freshSec") ?? 0
      );
      if (freshSec > 0 && (scoped || allowsPublicPolicy(policy))) {
        return {
          body: obj.body,
          httpMetadata: obj.httpMetadata,
          customMetadata: {
            ...meta,
            freshSec: String(freshSec),
            staleSec: String(
              Math.min(
                policy.staleSec,
                parseR2MetaNumber(meta, "staleSec") ?? 0
              )
            ),
            staleIfErrorSec: String(
              Math.min(
                policy.staleIfErrorSec,
                parseR2MetaNumber(meta, "staleIfErrorSec") ?? 0
              )
            ),
            ...(!scoped
              ? {
                  browserCc:
                    meta.browserCc === boundMaxAge(policy.browser, freshSec)
                      ? meta.browserCc
                      : "public, max-age=0, must-revalidate",
                }
              : {}),
          },
        };
      }
    }
  } catch {
    // A malformed Vary field or unavailable adapter cannot confirm absence.
  }
  void obj?.body?.cancel().catch(() => {});
  return undefined;
}

/** Read UTF-8 text from an `R2ObjectLike` supporting either `.text()` or `.body`. */
export async function readR2ObjectText(
  obj: R2ObjectLike | null | undefined
): Promise<string> {
  if (!obj) return "";
  if (typeof obj.text === "function") {
    return obj.text();
  }
  if (obj.body) {
    return new Response(obj.body).text();
  }
  return "";
}

/**
 * Read a `Response` body with a hard byte cap, cancelling the stream as soon
 * as the cap is exceeded instead of buffering the full payload first.
 * `null` means too large to buffer; `undefined` means the stream failed and
 * a caller holding the other side of a tee must not try to serve it.
 */
export async function readResponseBytesBounded(
  response: Response,
  maxBytes: number
): Promise<Uint8Array<ArrayBuffer> | null | undefined> {
  const clRaw = response.headers.get("content-length");
  if (clRaw !== null) {
    const cl = Number(clRaw);
    if (Number.isFinite(cl) && cl > maxBytes) {
      void response.body?.cancel().catch(() => {});
      return null;
    }
  }
  const reader = response.body?.getReader();
  if (!reader) {
    return new Uint8Array(new ArrayBuffer(0));
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        void reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } catch {
    void reader.cancel().catch(() => {});
    return undefined;
  }
  const bytes = new Uint8Array(new ArrayBuffer(total));
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

/**
 * Compute a deterministic SHA-256 content hash over `(status, contentType, cacheTag, bodyBytes)`
 * using streaming 64-byte block hashing (0 extra body buffer allocation).
 */
export function computeResponseContentHash(
  status: number,
  contentType: string,
  cacheTag: string,
  bodyBytes: Uint8Array
): string {
  return sha256ChunksHexSync([
    `${status}\n${contentType}\n${cacheTag}\n`,
    bodyBytes,
  ]);
}

/**
 * Returns `true` when an HTTP response is safe to persist in a shared public
 * cache (`200 | 301 | 308`, no `Set-Cookie`, and no `private` / `no-store`
 * directive on `Cache-Control`, `CDN-Cache-Control`, or `Cloudflare-CDN-Cache-Control`).
 */
export function isPubliclyStorableResponse(
  response: Response,
  options?: { htmlOnlyOn200?: boolean }
): boolean {
  if (
    response.status !== 200 &&
    response.status !== 301 &&
    response.status !== 308
  ) {
    return false;
  }
  if (forbidsStorage(response.headers)) return false;

  if (options?.htmlOnlyOn200 && response.status === 200) {
    return isHtmlContentType(response.headers);
  }
  return true;
}

/** Format an `EdgePolicy` into a Cloudflare `CDN-Cache-Control` header value. */
export function formatCdnPolicy(
  policy: EdgePolicy,
  freshSecOverride?: number
): string {
  const fresh =
    freshSecOverride !== undefined
      ? Math.max(1, Math.floor(freshSecOverride))
      : policy.freshSec;
  const parts = [
    "public",
    `max-age=${fresh}`,
    `stale-while-revalidate=${policy.staleSec}`,
  ];
  if (policy.staleIfErrorSec > 0) {
    parts.push(`stale-if-error=${policy.staleIfErrorSec}`);
  }
  return parts.join(", ");
}

/** Stamp a store provenance header onto a `Response` and cancel body streams on `HEAD`. */
export function withStoreHeader(
  response: Response,
  requestMethod: string,
  headerName: string,
  status: ResponseStoreStatus
): Response {
  const headers = new Headers(response.headers);
  headers.set(headerName, status);
  if (requestMethod === "HEAD") {
    void response.body?.cancel();
  }
  return new Response(requestMethod === "HEAD" ? null : response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/** Fail-closed helper when a store is disabled (`enabled: false`): enforces `private, no-store` + `BYPASS`. */
export function stampBypassNoStoreResponse(
  response: Response,
  requestMethod: string,
  headerName: string,
  mintSetCookie?: string | null
): Response {
  const headers = new Headers(response.headers);
  headers.set("cache-control", "private, no-store");
  stripCdnCacheHeaders(headers);
  headers.set(headerName, "BYPASS");
  if (mintSetCookie) {
    headers.append("set-cookie", mintSetCookie);
  }
  if (requestMethod === "HEAD") {
    void response.body?.cancel();
  }
  return new Response(requestMethod === "HEAD" ? null : response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/** Resolve pluggable `storage` / `bucket` options with strict `false`-disable precedence over `ctx.r2`. */
export function resolveStoreR2Bucket(
  storage?: R2BucketLike | false | null,
  bucket?: R2BucketLike | false | null
): R2BucketLike | null {
  if (storage === false || bucket === false) {
    return null;
  }
  return storage ?? bucket ?? getRequestCacheContext()?.r2 ?? null;
}

/**
 * Pluggable `tagManifest` option accepted across `serveHtmlWithStore`,
 * `serveApiWithStore`, `serveScopedApiWithStore`, and `cachedFetch`:
 * - `boolean` (`false` skips tag-manifest checks; `true` forces checks on)
 * - `TagManifestStore` (custom durable tag store implementing `get` & `put`)
 * - `TagManifestRuntimeOptions` (optionally extended with `{ store?: TagManifestStore | null }`)
 */
export type StoreTagManifestInput =
  | boolean
  | TagManifestStore
  | (TagManifestRuntimeOptions & { store?: TagManifestStore | null })
  | null;

function isTagManifestStore(value: object): value is TagManifestStore {
  return (
    "get" in value &&
    typeof (value as { get?: unknown }).get === "function" &&
    "put" in value &&
    typeof (value as { put?: unknown }).put === "function"
  );
}

/** Resolve pluggable `tagManifest` (`StoreTagManifestInput`) against the active request context. */
export function resolveStoreTagManifest(tagManifest?: StoreTagManifestInput): {
  enabled: boolean;
  store: TagManifestStore | null;
  useSnapshot?: boolean;
} {
  if (tagManifest === false) {
    return { enabled: false, store: null };
  }
  if (tagManifest === true) {
    return { enabled: true, store: null };
  }
  if (typeof tagManifest === "object" && tagManifest !== null) {
    if (isTagManifestStore(tagManifest)) {
      return { enabled: true, store: tagManifest };
    }
    const ctx = getRequestCacheContext();
    const enabled =
      tagManifest.enabled !== undefined
        ? tagManifest.enabled
        : (ctx?.tagManifestEnabled ?? true);
    return {
      enabled,
      store: enabled ? (tagManifest.store ?? null) : null,
      ...(enabled && tagManifest.snapshot !== undefined
        ? { useSnapshot: tagManifest.snapshot }
        : {}),
    };
  }
  const ctx = getRequestCacheContext();
  return {
    enabled: ctx?.tagManifestEnabled ?? true,
    store: null,
  };
}

export type R2Fallback = {
  object: R2ObjectLike;
  ageSec: number;
  cachedAt: number;
  expiresAt: number;
  tags: readonly string[];
};

/** The origin might have been slow enough for a purge or deadline to intervene. */
export function canServeFallback(
  candidate: R2Fallback,
  tagStore: TagManifestStore | false | null
): boolean {
  const now = Date.now();
  candidate.ageSec = Math.max(0, (now - candidate.cachedAt) / 1000);
  if (
    now < candidate.expiresAt &&
    (tagStore === false ||
      evaluateIsolateTagStateSync(
        candidate.tags,
        candidate.cachedAt,
        now,
        tagStore
      ) !== "expired")
  )
    return true;
  void candidate.object.body?.cancel().catch(() => {});
  return false;
}

// Check the edge response before returning its headers. The storage branch
// checks again after streaming, when the outward headers can no longer change.
export function invalidatedDuringRender(
  headers: Headers,
  startedAt: number,
  store: TagManifestStore | false | null
): boolean {
  if (store === false || !headers.has("cache-tag")) return false;
  return (
    evaluateIsolateTagStateSync(
      parseCsvTags(headers.get("cache-tag")),
      startedAt - upstreamAge(headers) * 1000,
      undefined,
      store
    ) !== "fresh"
  );
}

// A read started before a forced refresh can finish for the original caller,
// but must not seed another cache with the superseded version.
export function publicR2Presenter(
  requestMethod: string,
  headerName: string,
  defaultContentType: string,
  tagStore: TagManifestStore | false | null,
  current: () => boolean
) {
  return (
    object: R2ObjectLike,
    storeStatus: "R2-HIT" | "R2-STALE" | "R2-STALE-ERROR",
    ageSec: number
  ) => {
    const response = presentR2PublicObject(object, {
      requestMethod,
      headerName,
      defaultContentType,
      storeStatus,
      ageSec,
      tagStore: tagStore || null,
    });
    return current()
      ? response
      : stampBypassNoStoreResponse(response, requestMethod, headerName);
  };
}

/** Reconstruct a public HTTP `Response` from an R2 ISR object (`R2-HIT`, `R2-STALE`, or `R2-STALE-ERROR`). */
export function presentR2PublicObject(
  object: R2ObjectLike,
  options: {
    requestMethod: string;
    headerName: string;
    storeStatus: "R2-HIT" | "R2-STALE" | "R2-STALE-ERROR";
    tagStore?: TagManifestStore | null;
    ageSec: number;
    defaultContentType: string;
  }
): Response {
  const meta = object.customMetadata ?? {};
  const status = parseR2MetaNumber(meta, "status") ?? 200;
  const headers = new Headers();

  const contentType =
    object.httpMetadata?.contentType ??
    meta.contentType ??
    options.defaultContentType;
  headers.set("content-type", contentType);
  if (meta.browserCc)
    headers.set(
      "cache-control",
      options.storeStatus === "R2-HIT"
        ? meta.browserCc
        : "public, max-age=0, must-revalidate"
    );
  if (meta.cdnCc) {
    const freshSec = parseR2MetaNumber(meta, "freshSec");
    const staleSec = parseR2MetaNumber(meta, "staleSec") ?? 0;
    const sieSec = parseR2MetaNumber(meta, "staleIfErrorSec") ?? 0;
    if (options.storeStatus === "R2-HIT" && freshSec !== null) {
      // Age already includes upstream and resident time. Subtracting it from
      // max-age too would make downstream caches charge for that time twice.
      const parts = [
        "public",
        `max-age=${freshSec}`,
        `stale-while-revalidate=${staleSec}`,
      ];
      if (sieSec > 0) parts.push(`stale-if-error=${sieSec}`);
      headers.set("cdn-cache-control", parts.join(", "));
    } else if (
      options.storeStatus === "R2-STALE" ||
      options.storeStatus === "R2-STALE-ERROR"
    ) {
      const tagList = parseCsvTags(meta.cacheTag ?? null);
      const cachedAt = parseR2MetaNumber(meta, "cachedAt") ?? 0;
      const deadlineMs = getTagInvalidationDeadlineMs(
        tagList,
        cachedAt,
        undefined,
        options.tagStore
      );
      const window = options.storeStatus === "R2-STALE" ? staleSec : sieSec;
      const remaining = Math.floor(
        Math.min(
          15,
          (freshSec ?? 0) + window - options.ageSec,
          deadlineMs === null ? Infinity : (deadlineMs - Date.now()) / 1000
        )
      );
      // Downstream caches subtract the Age we send. Keep only the intended
      // short grace period available after that subtraction.
      headers.set(
        "cdn-cache-control",
        remaining > 0
          ? `public, max-age=${Math.floor(options.ageSec) + remaining}`
          : "no-store"
      );
    } else {
      headers.set("cdn-cache-control", meta.cdnCc);
    }
  }
  if (meta.cacheTag) headers.set("cache-tag", meta.cacheTag);
  if (meta.vary) headers.set("vary", meta.vary);
  if (meta.etag) headers.set("etag", meta.etag);
  if (meta.location) headers.set("location", meta.location);
  if (meta.csp) headers.set("content-security-policy", meta.csp);
  if (meta.nosniff) headers.set("x-content-type-options", meta.nosniff);
  restoreCorsHeaders(headers, meta);
  headers.set("age", String(Math.max(0, Math.floor(options.ageSec))));
  headers.set(options.headerName, options.storeStatus);

  if (options.requestMethod === "HEAD") {
    void object.body?.cancel();
  }
  return new Response(
    options.requestMethod === "HEAD" ? null : (object.body ?? null),
    {
      status,
      headers,
    }
  );
}

/** Persist a public HTML or API `Response` into R2 with OOM body-size guards and `contentHash` skip-write checks. */
export function writeR2PublicObject(
  bucket: R2BucketLike,
  r2Key: string,
  response: Response,
  route: EdgePolicy,
  options: {
    defaultContentType: string;
    preserveApiHeaders?: boolean;
    request?: Request;
    previousHash?: string | null;
    reason?: "miss" | "ttl-swr" | "pre-expiry";
    isStillFresh?: boolean;
    skipWriteIfUnchangedWhenFresh?: boolean;
    cachedAtMs?: number;
    tagStore?: TagManifestStore | false | null;
    maxBodyBytes?: number;
    onRevalidated?: (event: R2RevalidationEvent) => void | Promise<void>;
  }
): Promise<R2RevalidationEvent | null> {
  return commitR2PublicObject(bucket, r2Key, response, route, options);
}

// Keep writes to one R2 key ordered inside an isolate. An older SWR refresh
// may already be inside `bucket.put()` when a blocking render finishes; without
// serialization that in-flight put can overwrite the newer response.
const r2WriteQueues = new WeakMap<object, Map<string, Promise<void>>>();

function serializeR2Write<T>(
  bucket: R2BucketLike,
  key: string,
  task: () => Promise<T>
): Promise<T> {
  let queues = r2WriteQueues.get(bucket);
  if (!queues) {
    queues = new Map();
    r2WriteQueues.set(bucket, queues);
  }
  const previous = queues.get(key) ?? Promise.resolve();
  const run = previous.catch(() => {}).then(task);
  const marker = run.then(
    () => undefined,
    () => undefined
  );
  queues.set(key, marker);
  void marker.finally(() => {
    if (queues?.get(key) === marker) {
      queues.delete(key);
      if (queues.size === 0) r2WriteQueues.delete(bucket);
    }
  });
  return run;
}

/** Internal store fills capture a generation before the render, not after it. */
export async function commitR2PublicObject(
  bucket: R2BucketLike,
  r2Key: string,
  response: Response,
  route: EdgePolicy,
  options: Parameters<typeof writeR2PublicObject>[4] & {
    current?: () => boolean;
    freshUntil?: number;
  }
): Promise<R2RevalidationEvent | null> {
  try {
    const policy = responsePolicy(response.headers, route);
    if (!allowsPublicPolicy(policy) || !isPubliclyStorableResponse(response)) {
      void response.body?.cancel().catch(() => {});
      return null;
    }
    const maxBytes = options.maxBodyBytes ?? DEFAULT_MAX_R2_BODY_BYTES;
    const bodyBytes = await readResponseBytesBounded(response, maxBytes);
    if (!bodyBytes || options.current?.() === false) return null;
    const contentType =
      response.headers.get("content-type") ?? options.defaultContentType;
    const cacheTag = response.headers.get("cache-tag");
    const tagList = parseCsvTags(cacheTag);
    const store = options.tagStore ?? bucket;
    const cachedAt =
      (options.cachedAtMs ?? getFreshCacheTimestamp(tagList, store || null)) -
      upstreamAge(response.headers) * 1000;
    if (
      store &&
      evaluateIsolateTagStateSync(tagList, cachedAt, undefined, store) !==
        "fresh"
    )
      return null;
    const vary = response.headers.get("vary");
    if (vary && !options.request) return null;
    const variant =
      vary && options.request ? varyFingerprint(vary, options.request) : null;
    const location = response.headers.get("location");
    const etag = response.headers.get("etag");
    const csp = response.headers.get("content-security-policy");
    const nosniff = response.headers.get("x-content-type-options");
    const cors = corsMetadata(response.headers);
    const browserCc = response.headers.get("cache-control") ?? policy.browser;
    const cdnCc =
      response.headers.get("cloudflare-cdn-cache-control") ??
      response.headers.get("cdn-cache-control") ??
      formatCdnPolicy(policy);
    // Identical bytes with a new redirect target, lifetime or security policy
    // still require a write on pre-expiry refresh.
    const contentHash = computeResponseContentHash(
      response.status,
      contentType,
      JSON.stringify([
        cacheTag,
        variant,
        location,
        etag,
        csp,
        nosniff,
        browserCc,
        cdnCc,
        policy.freshSec,
        policy.staleSec,
        policy.staleIfErrorSec,
        ...Object.entries(cors),
      ]),
      bodyBytes
    );
    const changed =
      options.previousHash === undefined ||
      options.previousHash === null ||
      options.previousHash !== contentHash;
    const reason = options.reason ?? "miss";

    // Only skip `bucket.put()` on PRE-EXPIRY refreshes where R2 `cachedAt` is
    // still fresh globally. TTL-expired SWR ALWAYS renews `cachedAt` in R2 so
    // all PoPs stop rebuilding; callers use `changed: false` to suppress purges.
    if (
      !changed &&
      options.skipWriteIfUnchangedWhenFresh &&
      (options.freshUntil === undefined
        ? options.isStillFresh
        : Date.now() < options.freshUntil)
    ) {
      const event: R2RevalidationEvent = {
        key: r2Key,
        changed: false,
        skippedWrite: true,
        reason,
        contentHash,
      };
      await options.onRevalidated?.(event);
      return event;
    }

    const customMetadata: Record<string, string> = {
      cachedAt: String(cachedAt),
      freshSec: String(policy.freshSec),
      staleSec: String(policy.staleSec),
      staleIfErrorSec: String(policy.staleIfErrorSec),
      status: String(response.status),
      contentType,
      contentHash,
      browserCc,
      cdnCc,
      ...cors,
    };
    if (cacheTag) customMetadata.cacheTag = cacheTag;
    if (location) customMetadata.location = location;
    if (etag) customMetadata.etag = etag;
    if (vary && variant) {
      customMetadata.vary = vary;
      customMetadata.variant = variant;
    }
    if (csp) customMetadata.csp = csp;
    if (nosniff) customMetadata.nosniff = nosniff;

    await serializeR2Write(bucket, r2Key, () =>
      bucket.put(r2Key, bodyBytes.buffer, {
        httpMetadata: { contentType },
        customMetadata,
      })
    );
    const event: R2RevalidationEvent = {
      key: r2Key,
      changed,
      skippedWrite: false,
      reason,
      contentHash,
    };
    await options.onRevalidated?.(event);
    return event;
  } catch {
    return null;
  }
}
