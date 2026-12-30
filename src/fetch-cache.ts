/**
 * Outbound API Call Cache (`cachedFetch`, `cachedFetchJson`, `createCachedApiClient`).
 *
 * Bridges the gap between raw `fetch()` and Next.js-style cached `fetch` on
 * Cloudflare Workers by letting callers explicitly pick the right caching layer,
 * with every tier and sub-module (`enabled`, `l1`, `l2`, `r2`/`storage`,
 * `dedupe`, `tagManifest`) independently pluggable and `false`-disable-able:
 *
 * - **`"tiered"`** *(default — public GETs and opted-in read-only POST queries)*:
 *   Layer 1 per-request dedupe → byte-bounded `Uint8Array` `L1CacheAdapter` →
 *   L2 `caches.default` (raw binary body, zero base64 overhead) → L3 R2
 *   `fetch/<apiVersion>/<hash>.bin` with Next-style `cacheLife` SWR, O(1)
 *   `revalidateTag()`, automatic `cacheTag()` propagation, body keying up to
 *   1 MiB, and **`stale-if-error` resilience on upstream 5xx / 429 / timeouts**.
 * - **`"cf-edge"`** *(Cloudflare Zone/Subrequest CDN Cache)*:
 *   Passes `cf: { cacheEverything, cacheTtl, cacheTtlByStatus, cacheKey }` to
 *   Cloudflare's native subrequest fetch cache.
 * - **`"workers-cache-api"`** *(PoP-local `caches.default` / `caches.open`)*:
 *   Stores sanitized responses in the local PoP's Cache API under a synthetic
 *   `GET` key for public read-only queries, without R2.
 * - **`"no-store"`**:
 *   Bypasses persistent caches while preserving optional per-request dedupe.
 */

import { adapterId, resolveConfiguredVersion } from "./cache-version.ts";
import {
  cacheLife,
  cacheTag,
  getDefaultCacheConfig,
  getRequestCacheContext,
  hasPendingRevalidatedTag,
  markPrivateScope,
  noStore,
  resolveSharedCache,
  runWithDetachedCacheObservations,
  scheduleBackground,
} from "./context.ts";
import { sha256HexSync } from "./crypto.ts";
import { captureRefresh } from "./fence.ts";
import {
  forbidsStorage,
  hasCredentials,
  sharedMaxAge,
  upstreamAge,
} from "./http-utils.ts";
import {
  ByteBoundedLruCache,
  isL1CacheAdapter,
  type L1CacheAdapter,
  type SharedCacheRecord,
} from "./l1-lru.ts";
import {
  readResponseBytesBounded,
  resolveStoreR2Bucket,
  resolveStoreTagManifest,
  type StoreTagManifestInput,
} from "./r2-store-utils.ts";
import { RequestFlights } from "./request-flights.ts";
import {
  evaluateIsolateTagStateSync,
  evaluateTagState,
  getFreshCacheTimestamp,
} from "./tag-manifest.ts";
import { resolveCacheLife } from "./types.ts";
import type {
  CacheLife,
  CacheLifeProfileName,
  R2BucketLike,
  ResolvedCacheLife,
  SharedCacheLike,
} from "./types.ts";
import { createGuardedCacheApiStore } from "./workers-cache-api.ts";

export type FetchCacheStrategy =
  | "tiered"
  | "cf-edge"
  | "workers-cache-api"
  | "no-store";

export type FetchCacheStatus =
  | "HIT-L1"
  | "HIT-L2"
  | "HIT-L3"
  | "STALE"
  | "STALE-ERROR"
  | "MISS"
  | "CF-EDGE"
  | "BYPASS";

export type CfSubrequestCacheInit = {
  cacheEverything?: boolean;
  cacheTtl?: number;
  cacheTtlByStatus?: Record<string, number>;
  /** Note: custom `cf.cacheKey` on outbound `fetch()` requires an Enterprise Cloudflare plan. */
  cacheKey?: string;
};

export type CachedFetchOptions = RequestInit & {
  /** Master toggle (`false` bypasses all cache tiers and per-request dedupe, calling `fetch` directly). Defaults to `true`. */
  enabled?: boolean;
  /** Which Cloudflare caching mechanism to use. Defaults to `"tiered"`. */
  strategy?: FetchCacheStrategy;
  /** Opt in only for read-only POST queries. Mutations must always reach the origin. */
  cachePost?: boolean;
  /** Enable/disable L1 isolate memory tier (`false` skips L1) or supply a custom `L1CacheAdapter`. Defaults to `true`. */
  l1?: boolean | L1CacheAdapter | null;
  /**
   * Enable/disable L2 PoP Cache API tier (`false` skips `caches.default` / `caches.open`
   * across both `"tiered"` and `"workers-cache-api"`), or supply a custom `SharedCacheLike`.
   */
  l2?: boolean | SharedCacheLike | null;
  /** Enable/disable L3 R2 durable backing for `"tiered"` strategy. Defaults to `true`. */
  r2?: boolean;
  /** Optional pluggable L3 durable store override (`R2BucketLike`, or `false` to disable L3). */
  storage?: R2BucketLike | false | null;
  /** Enable/disable tag-manifest freshness checks (`false` or `{ enabled: false }` skips tag checks) or supply a custom `TagManifestStore`. */
  tagManifest?: StoreTagManifestInput;
  /** Next-style cache lifetime profile or explicit `{ stale, revalidate, expire }` seconds. */
  life?: CacheLifeProfileName | CacheLife;
  /** Shorthand TTL in seconds (overrides `life` when `life` is omitted). */
  ttlSec?: number;
  /** Cache tags attached to this API call (automatically propagated via `cacheTag()`). */
  tags?: readonly string[];
  /** Override the URL/body portion of the key. Method and keyHeaders still partition variants. */
  key?: string;
  /**
   * Request header names included in the derived cache key.
   * Defaults to accept, accept-language, accept-encoding and content-type.
   * Authorization and Cookie always bypass caching, even with a custom key.
   */
  keyHeaders?: readonly string[];
  /** HTTP status codes eligible for caching. Defaults to `[200]`. */
  cacheableStatuses?: readonly number[];
  /** Max age (ms) to serve a cached response when upstream throws or returns 5xx/429. Defaults to 24h. */
  staleIfErrorMs?: number;
  /** Treat upstream `429 Too Many Requests` as a transient error eligible for `stale-if-error`. Defaults to `true`. */
  staleOn429?: boolean;
  /** Deduplicate identical concurrent calls within the same HTTP request. Defaults to `true`. */
  dedupe?: boolean;
  /** Optional named Cache API bucket (`caches.open(cacheName)`) for `"workers-cache-api"`. */
  cacheName?: string;
  /** Cloudflare `fetch(..., { cf })` overrides for `"cf-edge"` strategy. */
  cf?: CfSubrequestCacheInit;
  /** Maximum request body size (bytes) eligible for body-hashed cache keys. Defaults to 1 MiB. */
  maxBodyKeyBytes?: number;
  /** Maximum upstream response body size (bytes) buffered into cache tiers. Defaults to 10 MiB; larger responses return `BYPASS`. */
  maxResponseBytes?: number;
  /** Custom `fetch` implementation (primarily for unit tests). */
  fetchImpl?: typeof fetch;
  /** Propagate `life` upward via Next.js 16 minimum-wins `cacheLife` rules. Defaults to `true` when `life` is specified. */
  propagateLife?: boolean;
  /**
   * Tiered payload-aware policy evaluated on a bounded origin fill. Hits reuse
   * the decision. Use distinct keys for different policies on the same URL.
   * Explicit `life` / `ttlSec` caps the decision. Other strategies bypass.
   */
  decidePolicy?: (
    response: Response
  ) =>
    | CachedFetchDynamicPolicy
    | "skip"
    | Promise<CachedFetchDynamicPolicy | "skip">;
};

export type CachedFetchDynamicPolicy = {
  /** Freshness window in seconds (`0` opts out and calls `noStore()`). */
  revalidate: number;
  /** Optional stale-while-revalidate window in seconds after `revalidate`. */
  swr?: number;
  /** Optional downstream freshness hint in seconds. */
  stale?: number;
  /** Additional cache tags merged with static `tags` and bubbled upward. */
  tags?: readonly string[];
  /** `"public"` (default) or `"private"` (skips shared storage and upgrades outer render to private). */
  scope?: "public" | "private";
};

export type CachedFetchResult = {
  response: Response;
  cacheStatus: FetchCacheStatus;
  ageSec: number;
  strategy: FetchCacheStrategy;
};

type CachedHttpEntry = {
  at: number;
  status: number;
  statusText: string;
  headers: [string, string][];
  body: Uint8Array<ArrayBuffer>;
  tags: string[];
  policy?: CachedFetchDynamicPolicy & { originLimit?: number };
};

type HttpMetadata = Omit<CachedHttpEntry, "body">;
type SerializedHttpEntry = HttpMetadata & { bodyBase64: string };
const MAX_METADATA_BYTES = 64 * 1024;

const DEFAULT_MAX_BODY_KEY_BYTES = 1024 * 1024;
const DEFAULT_MAX_RESPONSE_BYTES = 10 * 1024 * 1024;
const DEFAULT_FETCH_L1_MAX_BYTES = 16 * 1024 * 1024;
const DEFAULT_FETCH_L1_MAX_ITEM_BYTES = 2 * 1024 * 1024;
const DEFAULT_FETCH_L1_MAX_ENTRIES = 512;
const DEFAULT_STALE_IF_ERROR_MS = 24 * 60 * 60 * 1000;
const DEFAULT_KEY_HEADERS = [
  "accept",
  "accept-language",
  "accept-encoding",
  "content-type",
] as const;
const INTERNAL_FETCH_POLICY_HEADER = "x-rc-fetch-policy";
const INTERNAL_FETCH_L2_META_HEADER = "x-rc-fetch-meta";
const PRESERVED_RESPONSE_HEADERS = new Set([
  "content-type",
  "etag",
  "last-modified",
  "vary",
  "content-language",
  "x-ratelimit-limit",
  "x-ratelimit-remaining",
]);

const defaultFetchL1 = new ByteBoundedLruCache({
  maxBytes: DEFAULT_FETCH_L1_MAX_BYTES,
  maxItemBytes: DEFAULT_FETCH_L1_MAX_ITEM_BYTES,
  maxEntries: DEFAULT_FETCH_L1_MAX_ENTRIES,
});

type FetchOutcome = CachedFetchResult & {
  policy?: CachedFetchDynamicPolicy | "skip";
  storedTags?: readonly string[];
};
const inFlightFetches = new RequestFlights<FetchOutcome>();
const backgroundFetchRefreshes = new Set<string>();

function resolveActiveFetchL1(
  l1Opt?: boolean | L1CacheAdapter | null
): L1CacheAdapter | null {
  if (l1Opt === false || l1Opt === null) return null;
  if (isL1CacheAdapter(l1Opt)) return l1Opt;
  return defaultFetchL1;
}

function toSharedCacheRecord(
  entry: CachedHttpEntry,
  revalidateSec: number,
  swrSec: number,
  staleIfErrorMs: number
): SharedCacheRecord {
  const headers: [string, string][] = entry.policy
    ? [
        ...entry.headers,
        [INTERNAL_FETCH_POLICY_HEADER, JSON.stringify(entry.policy)],
      ]
    : entry.headers;
  const retentionSwrSec = Math.max(
    swrSec,
    Math.ceil(Math.max(0, staleIfErrorMs) / 1000)
  );
  return {
    status: entry.status,
    statusText: entry.statusText,
    headers,
    etag: null,
    body: entry.body,
    scope: "public",
    ttl: Math.max(1, Math.ceil(revalidateSec)),
    swr: retentionSwrSec,
    tags: entry.tags,
    storedAt: entry.at,
  };
}

function fromSharedCacheRecord(record: SharedCacheRecord): CachedHttpEntry {
  const cleanHeaders: [string, string][] = [];
  let policy: CachedHttpEntry["policy"];
  for (const [k, v] of record.headers) {
    if (k === INTERNAL_FETCH_POLICY_HEADER) {
      try {
        policy = JSON.parse(v) as CachedHttpEntry["policy"];
      } catch {
        policy = undefined;
      }
    } else {
      cleanHeaders.push([k, v]);
    }
  }
  return {
    at: record.storedAt,
    status: record.status,
    statusText: record.statusText,
    headers: cleanHeaders,
    body: record.body,
    tags: [...record.tags],
    ...(policy ? { policy } : {}),
  };
}

function setL1FetchEntry(
  adapter: L1CacheAdapter | null,
  key: string,
  entry: CachedHttpEntry,
  revalidateSec: number,
  swrSec: number,
  staleIfErrorMs: number,
  now: number
): void {
  if (!adapter) return;
  adapter.set(
    key,
    toSharedCacheRecord(entry, revalidateSec, swrSec, staleIfErrorMs),
    now
  );
}

function getL1FetchEntry(
  adapter: L1CacheAdapter | null,
  key: string,
  now: number
): CachedHttpEntry | null {
  if (!adapter) return null;
  const hit = adapter.get(key, now);
  return hit ? fromSharedCacheRecord(hit.entry) : null;
}

/** Test seam: clears per-isolate L1 fetch cache, in-flight deduplication, and SWR locks. */
export function resetFetchCache(): void {
  defaultFetchL1.clear();
  inFlightFetches.clear();
  backgroundFetchRefreshes.clear();
}

function base64ToBytes(encoded: string): Uint8Array<ArrayBuffer> {
  if (typeof Buffer !== "undefined") {
    const buf = Buffer.from(encoded, "base64");
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }
  const binary = atob(encoded);
  const out = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function canonicalizeUrl(rawUrl: string): string {
  const url = new URL(rawUrl);
  url.hash = "";
  return url.toString();
}

function buildR2FetchKey(keyHash: string): string {
  const cfg = getRequestCacheContext()?.config ?? getDefaultCacheConfig();
  const version = resolveConfiguredVersion("apiVersion", undefined, {
    cacheEnv: cfg.cacheEnv,
  });
  return `fetch/${version}/${keyHash}.bin`;
}

function l2FetchRequest(keyHash: string): Request {
  const cfg = getRequestCacheContext()?.config ?? getDefaultCacheConfig();
  const version = resolveConfiguredVersion("apiVersion", undefined, {
    cacheEnv: cfg.cacheEnv,
  });
  return new Request(`${cfg.cacheOrigin}/fetch/${version}/${keyHash}`);
}

function resolveFetchLife(options?: CachedFetchOptions): ResolvedCacheLife {
  if (options?.life) return resolveCacheLife(options.life);
  const ttlSec = Math.max(1, Math.floor(options?.ttlSec ?? 60));
  return { stale: 300, revalidate: ttlSec, expire: ttlSec };
}

// A stored response cannot acquire a longer life from a later reader. An
// explicit limit also caps a payload-aware decision, including on refresh.
function boundFetchPolicy(
  policy: CachedFetchDynamicPolicy | undefined,
  life: ResolvedCacheLife,
  options?: CachedFetchOptions
): CachedFetchDynamicPolicy {
  const swr = life.expire - life.revalidate;
  if (!policy) return { revalidate: life.revalidate, swr, stale: life.stale };
  if (options?.decidePolicy && !options.life && options.ttlSec === undefined)
    return policy;
  return {
    ...policy,
    revalidate: Math.min(policy.revalidate, life.revalidate),
    swr: Math.min(policy.swr ?? 0, swr),
    stale: Math.min(policy.stale ?? 300, life.stale),
  };
}

function fetchCacheHeaderName(): string {
  const ns =
    getRequestCacheContext()?.config.namespace ??
    getDefaultCacheConfig().namespace;
  return `x-${ns}-fetch-cache`;
}

function buildResponseFromEntry(
  entry: CachedHttpEntry,
  statusHeaderValue: FetchCacheStatus,
  ageSec: number,
  head: boolean
): Response {
  const headers = new Headers(entry.headers);
  headers.set(fetchCacheHeaderName(), statusHeaderValue);
  headers.set("age", String(Math.max(0, Math.floor(ageSec))));
  return new Response(
    head || entry.status === 204 || entry.status === 205 || entry.status === 304
      ? null
      : entry.body,
    {
      status: entry.status,
      statusText: entry.statusText,
      headers,
    }
  );
}

async function captureResponseEntry(
  response: Response,
  at: number,
  maxBytes: number,
  consume = false
): Promise<Omit<CachedHttpEntry, "tags" | "policy"> | null> {
  const contentLengthRaw = response.headers.get("content-length");
  if (contentLengthRaw !== null) {
    const contentLength = Number(contentLengthRaw);
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      return null;
    }
  }
  const body = await readResponseBytesBounded(
    consume ? response : response.clone(),
    maxBytes
  );
  if (!body) return null;
  const headers: [string, string][] = [];
  for (const [k, v] of response.headers.entries()) {
    if (PRESERVED_RESPONSE_HEADERS.has(k.toLowerCase())) {
      headers.push([k, v]);
    }
  }
  return {
    at,
    status: response.status,
    statusText: response.statusText,
    headers,
    body,
  };
}

function withFetchCacheHeader(
  response: Response,
  status: FetchCacheStatus,
  ageSec = 0
): Response {
  const headers = new Headers(response.headers);
  headers.set(fetchCacheHeaderName(), status);
  if (ageSec > 0) {
    headers.set("age", String(Math.floor(ageSec)));
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

type NormalizedFetchInput = {
  url: string;
  method: string;
  headers: Headers;
  bodyBytes: Uint8Array | null;
  tooLargeToKey: boolean;
  /** Preserved branch of an oversized stream body so the BYPASS fetch can still send it. */
  replayBody?: ReadableStream<Uint8Array> | null;
};

function normalizeFetchInput(
  url: string,
  method: string,
  headers: Headers,
  rawBody: BodyInit | null | undefined,
  maxBytes: number
): NormalizedFetchInput | Promise<NormalizedFetchInput> {
  if (
    rawBody === null ||
    rawBody === undefined ||
    method === "GET" ||
    method === "HEAD"
  ) {
    return { url, method, headers, bodyBytes: null, tooLargeToKey: false };
  }

  if (typeof rawBody === "string") {
    if (!headers.has("content-type"))
      headers.set("content-type", "text/plain;charset=UTF-8");
    const bytes = new TextEncoder().encode(rawBody);
    return bytes.byteLength > maxBytes
      ? { url, method, headers, bodyBytes: null, tooLargeToKey: true }
      : { url, method, headers, bodyBytes: bytes, tooLargeToKey: false };
  }
  if (rawBody instanceof ArrayBuffer) {
    return rawBody.byteLength > maxBytes
      ? { url, method, headers, bodyBytes: null, tooLargeToKey: true }
      : {
          url,
          method,
          headers,
          bodyBytes: new Uint8Array(rawBody.slice(0)),
          tooLargeToKey: false,
        };
  }
  if (ArrayBuffer.isView(rawBody)) {
    return rawBody.byteLength > maxBytes
      ? { url, method, headers, bodyBytes: null, tooLargeToKey: true }
      : {
          url,
          method,
          headers,
          bodyBytes: new Uint8Array(
            rawBody.buffer.slice(
              rawBody.byteOffset,
              rawBody.byteOffset + rawBody.byteLength
            )
          ),
          tooLargeToKey: false,
        };
  }

  if (
    typeof ReadableStream !== "undefined" &&
    rawBody instanceof ReadableStream
  ) {
    return (async (): Promise<NormalizedFetchInput> => {
      const [probe, replay] = rawBody.tee();
      const reader = probe.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          total += value.byteLength;
          if (total > maxBytes) {
            void reader.cancel().catch(() => {});
            return {
              url,
              method,
              headers,
              bodyBytes: null,
              tooLargeToKey: true,
              replayBody: replay,
            };
          }
          chunks.push(value);
        }
      } catch (error) {
        void replay.cancel().catch(() => {});
        throw error;
      }
      void replay.cancel().catch(() => {});
      const bodyBytes = new Uint8Array(new ArrayBuffer(total));
      let offset = 0;
      for (const chunk of chunks) {
        bodyBytes.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return { url, method, headers, bodyBytes, tooLargeToKey: false };
    })();
  }

  // Let Fetch encode URLSearchParams / multipart boundaries / Blob MIME, and
  // use the same bounded probe as streams instead of an unbounded arrayBuffer.
  const encoded = new Response(rawBody);
  const contentType = encoded.headers.get("content-type");
  if (contentType && !headers.has("content-type"))
    headers.set("content-type", contentType);
  return normalizeFetchInput(url, method, headers, encoded.body, maxBytes);
}

async function fetchBypassUpstream(
  fetchFn: typeof fetch,
  input: string | URL | Request,
  normalized: NormalizedFetchInput,
  options?: CachedFetchOptions
): Promise<Response> {
  if (!normalized.tooLargeToKey) {
    return fetchFn(normalized.url, buildNativeRequestInit(normalized, options));
  }
  if (normalized.replayBody) {
    const init = buildNativeRequestInit(normalized, options) as RequestInit & {
      duplex?: "half";
    };
    return fetchFn(normalized.url, {
      ...init,
      body: normalized.replayBody,
      duplex: "half",
    } as RequestInit);
  }
  return fetchFn(input, {
    ...buildNativeRequestInit(normalized, options),
    body: options?.body,
  });
}

function computeFetchKeyHash(
  normalized: NormalizedFetchInput,
  options?: CachedFetchOptions
): string {
  const cfg = getRequestCacheContext()?.config ?? getDefaultCacheConfig();
  const headers = (options?.keyHeaders ?? DEFAULT_KEY_HEADERS)
    .map((name) => name.toLowerCase())
    .sort()
    .map((name) => [name, normalized.headers.get(name)]);
  return sha256HexSync(
    JSON.stringify([
      cfg.namespace,
      cfg.cacheOrigin,
      cfg.apiVersion,
      cfg.cacheEnv,
      "http-v2",
      normalized.method,
      headers,
      options?.redirect ?? "follow",
      options?.integrity ?? "",
      Boolean(options?.decidePolicy),
      options?.key
        ? ["custom", options.key]
        : [
            canonicalizeUrl(normalized.url),
            normalized.bodyBytes ? sha256HexSync(normalized.bodyBytes) : null,
          ],
    ])
  );
}

function rejectSharedResponse(
  response: Response,
  options?: CachedFetchOptions
): boolean {
  if (
    response.status === 206 ||
    response.status >= 500 ||
    forbidsStorage(response.headers)
  )
    return true;
  const vary = response.headers.get("vary");
  if (!vary) return false;
  const keyed = (options?.keyHeaders ?? DEFAULT_KEY_HEADERS).map((name) =>
    name.toLowerCase()
  );
  return vary
    .split(",")
    .some((name) => !keyed.includes(name.trim().toLowerCase()));
}

// Apply observations after joining a flight. A single Worker request can have
// multiple concurrent frame scopes, each with its own cache lifetime and scope.
function observeFetch(
  outcome: FetchOutcome,
  options: CachedFetchOptions | undefined,
  follower: boolean
): CachedFetchResult {
  const { policy, storedTags, ...result } = outcome;
  if (storedTags?.length) cacheTag(...storedTags);
  if (policy && policy !== "skip") {
    if (policy.tags?.length) cacheTag(...policy.tags);
    if (policy.scope === "private") markPrivateScope();
  }
  if (
    policy === "skip" ||
    result.cacheStatus === "STALE" ||
    result.cacheStatus === "STALE-ERROR" ||
    (!policy && result.cacheStatus === "BYPASS")
  ) {
    noStore();
  } else if (
    options?.decidePolicy ||
    (options?.propagateLife ?? options?.life !== undefined)
  ) {
    const life = policy
      ? {
          stale: policy.stale ?? 300,
          revalidate: policy.revalidate,
          expire: policy.revalidate + Math.max(0, policy.swr ?? 0),
        }
      : resolveFetchLife(options);
    // A stored hit can only pass whole remaining seconds to a new parent.
    const age = result.cacheStatus.startsWith("HIT-")
      ? Math.ceil(result.ageSec)
      : Math.floor(result.ageSec);
    cacheLife({
      stale: Math.max(0, life.stale - age),
      revalidate: Math.max(0, life.revalidate - age),
      expire: Math.max(0, life.expire - age),
    });
  }
  if (follower) result.response = result.response.clone();
  return result;
}

function encodeMetadataHeader(meta: object): string | null {
  // Cache API header values are ByteStrings, while tags may be Unicode.
  const encoded = JSON.stringify(meta).replace(
    /[^\x20-\x7e]/g,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`
  );
  return encoded.length <= MAX_METADATA_BYTES ? encoded : null;
}

function readMetadataHeader<T>(headers: Headers): T | null {
  const value = headers.get(INTERNAL_FETCH_L2_META_HEADER);
  if (!value || value.length > MAX_METADATA_BYTES) return null;
  try {
    return JSON.parse(value) as T;
  } catch {
    return null;
  }
}

function validHttpMetadata(meta: HttpMetadata): boolean {
  if (
    !Number.isFinite(meta?.at) ||
    !Number.isInteger(meta.status) ||
    meta.status < 200 ||
    meta.status >= 500 ||
    meta.status === 206 ||
    typeof meta.statusText !== "string" ||
    /[\r\n]/.test(meta.statusText) ||
    !Array.isArray(meta.tags) ||
    !meta.tags.every((t) => typeof t === "string") ||
    !Array.isArray(meta.headers) ||
    !meta.headers.every(
      (pair) =>
        Array.isArray(pair) &&
        pair.length === 2 &&
        PRESERVED_RESPONSE_HEADERS.has(pair[0]) &&
        typeof pair[1] === "string" &&
        !/[\r\n]/.test(pair[1])
    )
  )
    return false;
  const policy = meta.policy;
  return (
    !policy ||
    (Number.isFinite(policy.revalidate) &&
      policy.revalidate > 0 &&
      policy.scope !== "private" &&
      (!policy.tags ||
        (Array.isArray(policy.tags) &&
          policy.tags.every((t) => typeof t === "string"))))
  );
}

async function readFetchL2(
  keyHash: string,
  l2Override: boolean | SharedCacheLike | null | undefined,
  maxBytes: number
): Promise<CachedHttpEntry | null> {
  const cache = resolveSharedCache(l2Override);
  if (!cache) return null;
  try {
    const hit = await cache.match(l2FetchRequest(keyHash));
    if (!hit) return null;
    if (hit.headers.has(INTERNAL_FETCH_L2_META_HEADER)) {
      const meta = readMetadataHeader<HttpMetadata>(hit.headers);
      if (!meta || !validHttpMetadata(meta)) {
        void hit.body?.cancel().catch(() => {});
        return null;
      }
      const body = await readResponseBytesBounded(hit, maxBytes);
      if (!body) return null;
      return { ...meta, body };
    }
    return await readSerializedEntry(hit, maxBytes);
  } catch {
    return null;
  }
}

async function writeFetchL2(
  keyHash: string,
  entry: CachedHttpEntry,
  expireSec: number,
  l2Override?: boolean | SharedCacheLike | null
): Promise<void> {
  const cache = resolveSharedCache(l2Override);
  if (!cache) return;
  try {
    const ttl = Math.max(1, Math.ceil(expireSec));
    const { body, ...meta } = entry;
    const encoded = encodeMetadataHeader(meta);
    if (!encoded) return;
    const res = new Response(body, {
      headers: {
        "content-type": "application/octet-stream",
        "cache-control": `public, max-age=${ttl}`,
        [INTERNAL_FETCH_L2_META_HEADER]: encoded,
      },
    });
    await cache.put(l2FetchRequest(keyHash), res);
  } catch {
    // Best-effort PoP cache fill.
  }
}

async function readSerializedEntry(
  response: Response,
  maxBytes: number
): Promise<CachedHttpEntry | null> {
  // Legacy L2 envelopes include base64 and a small JSON header block.
  const bytes = await readResponseBytesBounded(
    response,
    4 * Math.ceil(maxBytes / 3) + MAX_METADATA_BYTES
  );
  if (!bytes) return null;
  const parsed = JSON.parse(
    new TextDecoder().decode(bytes)
  ) as SerializedHttpEntry;
  if (
    !validHttpMetadata(parsed) ||
    typeof parsed.bodyBase64 !== "string" ||
    parsed.bodyBase64.length > 4 * Math.ceil(maxBytes / 3)
  )
    return null;
  const { bodyBase64, ...meta } = parsed;
  return { ...meta, body: base64ToBytes(bodyBase64) };
}

async function readFetchL3(
  r2: R2BucketLike,
  keyHash: string,
  maxBytes: number
): Promise<CachedHttpEntry | null> {
  try {
    const obj = await r2.get(buildR2FetchKey(keyHash));
    if (!obj?.body) return null;
    const bytes = await readResponseBytesBounded(
      new Response(obj.body),
      4 + MAX_METADATA_BYTES + maxBytes
    );
    if (!bytes || bytes.length < 4) return null;
    const size = new DataView(bytes.buffer, bytes.byteOffset).getUint32(0);
    const offset = 4 + size;
    if (
      size > MAX_METADATA_BYTES ||
      offset > bytes.length ||
      bytes.length - offset > maxBytes
    )
      return null;
    const meta = JSON.parse(
      new TextDecoder().decode(bytes.subarray(4, offset))
    ) as HttpMetadata;
    if (!validHttpMetadata(meta)) return null;
    return { ...meta, body: bytes.subarray(offset) };
  } catch {
    return null;
  }
}

async function writeFetchL3(
  r2: R2BucketLike,
  keyHash: string,
  entry: CachedHttpEntry
): Promise<void> {
  try {
    // One object, one read. A length-prefixed UTF-8 header keeps binary bodies
    // out of JSON and avoids base64 expansion and an extra full-body string.
    const { body, ...meta } = entry;
    const header = new TextEncoder().encode(JSON.stringify(meta));
    if (header.length > MAX_METADATA_BYTES) return;
    const bytes = new Uint8Array(4 + header.length + body.length);
    new DataView(bytes.buffer).setUint32(0, header.length);
    bytes.set(header, 4);
    bytes.set(body, 4 + header.length);
    await r2.put(buildR2FetchKey(keyHash), bytes.buffer, {
      httpMetadata: { contentType: "application/octet-stream" },
      customMetadata: {
        cachedAt: String(entry.at),
        status: String(entry.status),
      },
    });
  } catch {
    // Best-effort durable backup.
  }
}

function buildNativeRequestInit(
  normalized: {
    method: string;
    headers: Headers;
    bodyBytes: Uint8Array | null;
  },
  options?: CachedFetchOptions,
  cfOverride?: CfSubrequestCacheInit
): RequestInit & { cf?: CfSubrequestCacheInit } {
  const init: RequestInit & { cf?: CfSubrequestCacheInit } = {
    method: normalized.method,
    headers: normalized.headers,
    cache: options?.cache,
    redirect: options?.redirect,
    signal: options?.signal,
    credentials: options?.credentials,
    mode: options?.mode,
    integrity: options?.integrity,
    keepalive: options?.keepalive,
    referrer: options?.referrer,
    referrerPolicy: options?.referrerPolicy,
  };
  if (
    normalized.bodyBytes &&
    normalized.method !== "GET" &&
    normalized.method !== "HEAD"
  ) {
    const copy = new Uint8Array(normalized.bodyBytes.byteLength);
    copy.set(normalized.bodyBytes);
    init.body = copy.buffer;
  }
  if (cfOverride) {
    init.cf = cfOverride;
  }
  return init;
}

/**
 * Outbound API `fetch()` with explicit Cloudflare caching strategy selection
 * and provenance metadata (`cacheStatus`, `ageSec`, `strategy`).
 */
export async function cachedFetchWithMeta(
  input: string | URL | Request,
  options?: CachedFetchOptions
): Promise<CachedFetchResult> {
  const strategy: FetchCacheStrategy = options?.strategy ?? "tiered";
  const fetchFn = options?.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const tags = [
    ...new Set((options?.tags ?? []).map((t) => t.trim()).filter(Boolean)),
  ];
  if (tags.length > 0) {
    cacheTag(...tags);
  }

  // Never probe, tee or hash a live upload when no cache can consume it.
  const request = input instanceof Request ? input : undefined;
  const ctx = getRequestCacheContext();
  const method = (options?.method ?? request?.method ?? "GET").toUpperCase();
  const headers = new Headers(request?.headers);
  if (options?.headers)
    new Headers(options.headers).forEach((v, k) => headers.set(k, v));
  if (request) {
    options = {
      redirect: request.redirect,
      cache: request.cache,
      signal: request.signal,
      credentials: request.credentials,
      mode: request.mode,
      keepalive: request.keepalive,
      integrity: request.integrity,
      referrer: request.referrer,
      referrerPolicy: request.referrerPolicy,
      ...options,
    };
  }
  options?.signal?.throwIfAborted();
  const readOnly =
    method === "GET" ||
    method === "HEAD" ||
    (method === "POST" &&
      options?.cachePost === true &&
      strategy !== "cf-edge");
  const nativeCache = options?.cache ?? request?.cache;
  const disabled =
    strategy === "tiered" &&
    (options?.l1 === false || options?.l1 === null) &&
    options.l2 === false &&
    (options.storage === false ||
      options.r2 === false ||
      !(options.storage ?? ctx?.r2));
  if (
    ctx?.valueCacheDisabled ||
    options?.enabled === false ||
    (strategy !== "tiered" && options?.decidePolicy) ||
    (strategy === "workers-cache-api" && options?.l2 === false) ||
    ((strategy === "no-store" || disabled) &&
      (options?.dedupe === false || !ctx)) ||
    !readOnly ||
    options?.credentials === "include" ||
    hasCredentials(headers) ||
    nativeCache === "no-store" ||
    nativeCache === "no-cache" ||
    nativeCache === "reload" ||
    nativeCache === "only-if-cached" ||
    headers.has("if-none-match") ||
    headers.has("if-modified-since") ||
    headers.has("if-match") ||
    headers.has("if-unmodified-since") ||
    headers.has("range") ||
    /\b(no-cache|no-store)\b|(?:^|,)\s*max-age\s*=\s*"?0+"?\s*(?:,|$)/i.test(
      headers.get("cache-control") ?? ""
    ) ||
    /\bno-cache\b/i.test(headers.get("pragma") ?? "") ||
    (typeof options?.life === "object" &&
      options.life.revalidate <= 0 &&
      !(options.staleIfErrorMs && strategy === "tiered")) ||
    (options?.life === undefined &&
      options?.ttlSec !== undefined &&
      options.ttlSec <= 0)
  ) {
    noStore();
    const init: RequestInit = {
      ...buildNativeRequestInit({ method, headers, bodyBytes: null }, options),
      body: options?.body,
    };
    if (options?.body instanceof ReadableStream)
      Object.assign(init, { duplex: "half" });
    const rawRes = await fetchFn(input, init);
    return {
      response: withFetchCacheHeader(rawRes, "BYPASS"),
      cacheStatus: "BYPASS",
      ageSec: 0,
      strategy,
    };
  }
  const maybeNormalized = normalizeFetchInput(
    input instanceof Request ? input.url : input.toString(),
    method,
    headers,
    options?.body ?? request?.body,
    options?.maxBodyKeyBytes ?? DEFAULT_MAX_BODY_KEY_BYTES
  );
  const normalized =
    maybeNormalized instanceof Promise
      ? await maybeNormalized
      : maybeNormalized;

  if (normalized.tooLargeToKey) {
    noStore();
    const rawRes = await fetchBypassUpstream(
      fetchFn,
      input,
      normalized,
      options
    );
    return {
      response: withFetchCacheHeader(rawRes, "BYPASS"),
      cacheStatus: "BYPASS",
      ageSec: 0,
      strategy,
    };
  }

  const keyHash = computeFetchKeyHash(normalized, options);
  const requestToken = ctx?.requestToken ?? null;
  const bypassReads =
    Boolean(ctx?.isOnDemandRevalidate) || hasPendingRevalidatedTag(tags);
  const dedupe =
    options?.dedupe !== false && requestToken !== null && !bypassReads;
  // Vary is unknown until the origin responds. Even a non-storable response
  // must not be handed to a concurrent caller with different request headers.
  const sharedCache =
    strategy === "tiered" || strategy === "workers-cache-api"
      ? resolveSharedCache(options?.l2)
      : null;
  const r2 =
    strategy === "tiered"
      ? resolveStoreR2Bucket(
          options?.storage,
          options?.r2 === false ? false : undefined
        )
      : null;
  const {
    enabled: tagManifestEnabled,
    store: customTagStore,
    useSnapshot,
  } = resolveStoreTagManifest(options?.tagManifest);
  const tagStore = customTagStore ?? r2;
  const activeL1 =
    strategy === "tiered" ? resolveActiveFetchL1(options?.l1) : null;
  const memoryKey = `${adapterId(sharedCache)}:${adapterId(r2)}:${adapterId(customTagStore)}:${keyHash}`;
  const refreshKey = `${adapterId(activeL1)}:${memoryKey}`;
  const dedupeKey = dedupe
    ? JSON.stringify([
        strategy,
        options?.cacheName,
        refreshKey,
        [...headers],
        tags,
        tagManifestEnabled,
        useSnapshot,
        options?.life,
        options?.ttlSec,
        options?.staleIfErrorMs,
        options?.staleOn429,
        options?.cacheableStatuses,
        options?.maxResponseBytes,
        adapterId(options?.signal),
        adapterId(options?.decidePolicy),
        strategy === "cf-edge" ? options?.cf : undefined,
      ])
    : "";
  if (dedupe) {
    const pending = inFlightFetches.get(dedupeKey, requestToken);
    if (pending) return observeFetch(await pending, options, true);
  }

  const execute = async (): Promise<FetchOutcome> => {
    // ── Strategy 1: no-store ────────────────────────────────────────────────
    if (strategy === "no-store" || disabled) {
      const res = await fetchFn(
        normalized.url,
        buildNativeRequestInit(normalized, options)
      );
      return {
        response: withFetchCacheHeader(res, "BYPASS"),
        cacheStatus: "BYPASS",
        ageSec: 0,
        strategy,
      };
    }

    const life = resolveFetchLife(options);
    // ── Strategy 2: cf-edge (Cloudflare native subrequest CDN cache) ────────
    if (strategy === "cf-edge") {
      const cfOpts: CfSubrequestCacheInit = {
        ...options?.cf,
      };
      if (cfOpts.cacheTtlByStatus && cfOpts.cacheEverything === undefined) {
        cfOpts.cacheEverything = true;
      }
      if (
        cfOpts.cacheTtl === undefined &&
        cfOpts.cacheTtlByStatus === undefined
      ) {
        cfOpts.cacheEverything ??= true;
        cfOpts.cacheTtl = life.revalidate;
      }
      // A forced render must see the origin even when the native CDN entry
      // is warm. This is a subrequest bypass, not a purge of the zone cache.
      const init = bypassReads
        ? buildNativeRequestInit(normalized, { ...options, cache: "no-store" })
        : buildNativeRequestInit(normalized, options, cfOpts);
      const res = await fetchFn(normalized.url, init);
      const ageSec = upstreamAge(res.headers);
      const cacheStatus = bypassReads ? "BYPASS" : "CF-EDGE";
      return {
        policy: rejectSharedResponse(res, options)
          ? "skip"
          : bypassReads
            ? { ...life, swr: life.expire - life.revalidate }
            : undefined,
        response: withFetchCacheHeader(res, cacheStatus),
        cacheStatus,
        ageSec,
        strategy,
      };
    }

    const current = captureRefresh(
      `fetch:${strategy}:${memoryKey}`,
      ctx?.isOnDemandRevalidate
    );
    // ── Strategy 3: workers-cache-api (PoP-local caches.default/open) ───────
    if (strategy === "workers-cache-api") {
      const store = createGuardedCacheApiStore(
        {
          cacheName: options?.cacheName,
          cache: typeof options?.l2 === "object" ? options.l2 : undefined,
        },
        current
      );
      const key = `fetch/${keyHash}`;
      const hit = bypassReads ? null : await store.match(key);
      const allowed = options?.cacheableStatuses ?? [200];
      if (hit) {
        // A Cache API match alone cannot enforce a shorter caller lifetime,
        // nor does a generic SharedCacheLike necessarily implement expiry.
        // Workers can strip Cache-Tag on match(). Keep our own copy.
        const meta = readMetadataHeader<{
          at: number;
          ttl: number;
          tags: string[];
        }>(hit.headers);
        if (
          meta &&
          Number.isFinite(meta.at) &&
          Number.isFinite(meta.ttl) &&
          Array.isArray(meta.tags) &&
          meta.tags.every((t) => typeof t === "string")
        ) {
          const ttl = Math.min(meta.ttl, life.revalidate);
          const ageAtMatch = upstreamAge(hit.headers);
          const ageNow = () =>
            Math.max(ageAtMatch, (Date.now() - meta.at) / 1000);
          const allTags = [...new Set([...tags, ...meta.tags])];
          const valid =
            !rejectSharedResponse(hit, options) &&
            ageNow() < ttl &&
            allowed.includes(hit.status) &&
            !hasPendingRevalidatedTag(allTags) &&
            (!tagManifestEnabled ||
              (await evaluateTagState(allTags, meta.at, {
                enabled: true,
                store: customTagStore ?? false,
                useSnapshot,
              })) === "fresh");
          const ageSec = ageNow();
          if (valid && ageSec < ttl) {
            const response = withFetchCacheHeader(hit, "HIT-L2", ageSec);
            response.headers.delete(INTERNAL_FETCH_L2_META_HEADER);
            return {
              response,
              cacheStatus: "HIT-L2",
              policy: current()
                ? {
                    revalidate: ttl,
                    stale: life.stale,
                  }
                : "skip",
              storedTags: meta.tags,
              ageSec,
              strategy,
            };
          }
        }
        void hit.body?.cancel().catch(() => {});
      }
      const startedAt = getFreshCacheTimestamp(tags, customTagStore);
      let response = await fetchFn(
        normalized.url,
        buildNativeRequestInit(normalized, options)
      );
      let status: FetchCacheStatus = "BYPASS";
      const originAge = upstreamAge(response.headers);
      const at = startedAt - originAge * 1000;
      const ageNow = () => Math.max(originAge, (Date.now() - at) / 1000);
      const ttl = Math.min(life.revalidate, sharedMaxAge(response.headers));
      const meta = encodeMetadataHeader({ at, ttl, tags });
      if (
        meta &&
        current() &&
        ageNow() < ttl &&
        !rejectSharedResponse(response, options) &&
        allowed.includes(response.status) &&
        (!tagManifestEnabled ||
          evaluateIsolateTagStateSync(tags, at, undefined, customTagStore) ===
            "fresh")
      ) {
        response = new Response(response.body, response);
        const age = Math.floor(ageNow());
        if (age > originAge) response.headers.set("age", String(age));
        response.headers.set(INTERNAL_FETCH_L2_META_HEADER, meta);
        if (
          await store.put(key, response, {
            maxAgeSec: ttl,
            tags,
            keyHeaders: options?.keyHeaders ?? DEFAULT_KEY_HEADERS,
          })
        )
          status = "MISS";
        // put() tees the wrapped stream. Return its untouched branch.
        response.headers.delete(INTERNAL_FETCH_L2_META_HEADER);
      }
      const ageSec = Math.floor(ageNow());
      if (!current() || ageSec >= ttl) status = "BYPASS";
      return {
        response: withFetchCacheHeader(response, status, ageSec),
        cacheStatus: status,
        policy:
          status === "MISS"
            ? { revalidate: ttl, stale: Math.min(ttl, life.stale) }
            : "skip",
        ageSec,
        strategy,
      };
    }

    // ── Strategy 4: tiered (Uint8Array L1 → binary L2 → L3 R2 + SWR + SIE) ──
    const now = Date.now();

    const staleIfErrorMs = options?.staleIfErrorMs ?? DEFAULT_STALE_IF_ERROR_MS;
    const staleOn429 = options?.staleOn429 !== false;
    const cacheableStatuses = options?.cacheableStatuses ?? [200];
    const maxResponseBytes =
      options?.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;

    let staleBackup: CachedHttpEntry | null = null;
    const staleResponse = (): FetchOutcome | null => {
      if (!staleBackup) return null;
      const ageMs = Math.max(0, Date.now() - staleBackup.at);
      if (
        ageMs >= staleIfErrorMs ||
        ageMs >= (staleBackup.policy?.originLimit ?? Infinity) * 1000 ||
        (tagManifestEnabled &&
          evaluateIsolateTagStateSync(
            staleBackup.tags,
            staleBackup.at,
            undefined,
            tagStore
          ) === "expired")
      )
        return null;
      const ageSec = ageMs / 1000;
      return {
        response: buildResponseFromEntry(
          staleBackup,
          "STALE-ERROR",
          ageSec,
          method === "HEAD"
        ),
        cacheStatus: "STALE-ERROR",
        ageSec,
        strategy,
        storedTags: staleBackup.tags,
      };
    };

    // Foreground fills and background refreshes must enforce the same policy.
    // The detached refresh owns its stream and can consume it without teeing.
    const storeResponse = async (
      response: Response,
      startedAt: number,
      background: boolean
    ): Promise<CachedFetchDynamicPolicy | "skip"> => {
      if (
        (!activeL1 && !sharedCache && !r2) ||
        rejectSharedResponse(response, options) ||
        !cacheableStatuses.includes(response.status)
      ) {
        return "skip";
      }
      const originAge = upstreamAge(response.headers);
      const at = startedAt - originAge * 1000;
      const maxAge = sharedMaxAge(response.headers);
      if (!current() || originAge >= maxAge) return "skip";
      // Bound the stream before a payload callback can read an oversized clone.
      const captured = await captureResponseEntry(
        response,
        at,
        maxResponseBytes,
        background && !options?.decidePolicy
      );
      if (!captured) return "skip";
      let decision: CachedFetchDynamicPolicy | "skip" | undefined;
      if (options?.decidePolicy) {
        const copy = background ? response : response.clone();
        try {
          decision = await options.decidePolicy(copy);
        } finally {
          if (!copy.bodyUsed) void copy.body?.cancel().catch(() => {});
        }
      }
      if (decision === "skip" || !current()) return "skip";
      const requested = boundFetchPolicy(decision, life, options);
      const rev = Math.floor(Math.min(requested.revalidate, maxAge));
      // A stale-on-error fallback is also reuse. Persist the origin ceiling
      // across tier promotions, even if a later reader asks for a longer TTL.
      const originLimit = /\b(?:must-revalidate|proxy-revalidate)\b/i.test(
        response.headers.get("cache-control") ?? ""
      )
        ? rev
        : maxAge;
      const swr = Math.min(
        originLimit - rev,
        Math.max(0, Math.floor(requested.swr ?? 0))
      );
      const policy = {
        ...requested,
        revalidate: rev,
        swr,
        stale: Math.min(requested.stale ?? 300, originLimit),
      };
      // Capturing the body and evaluating a payload policy can consume the
      // entire upstream freshness window, even on a cold miss.
      const ageSec = Math.max(originAge, (Date.now() - at) / 1000);
      if (!(rev > ageSec) || !Number.isFinite(rev + swr)) return "skip";
      if (policy.scope === "private") return policy;
      const merged = policy.tags?.length
        ? [
            ...new Set([
              ...tags,
              ...policy.tags.map((t) => t.trim()).filter(Boolean),
            ]),
          ]
        : tags;
      if (
        tagManifestEnabled &&
        evaluateIsolateTagStateSync(merged, at, undefined, tagStore) !== "fresh"
      ) {
        return "skip";
      }
      const entry: CachedHttpEntry = {
        ...captured,
        tags: merged,
        policy: {
          revalidate: rev,
          swr,
          stale: policy.stale,
          originLimit: Number.isFinite(originLimit) ? originLimit : undefined,
        },
      };
      setL1FetchEntry(
        activeL1,
        memoryKey,
        entry,
        rev,
        swr,
        staleIfErrorMs,
        Date.now()
      );
      const writes = [];
      if (sharedCache)
        writes.push(
          writeFetchL2(keyHash, entry, rev + swr - ageSec, sharedCache)
        );
      if (r2) writes.push(writeFetchL3(r2, keyHash, entry));
      if (background) await Promise.all(writes);
      else for (const write of writes) scheduleBackground(write);
      return policy;
    };

    const scheduleSwr = (entryTags: string[]) => {
      if (backgroundFetchRefreshes.has(refreshKey)) return;
      backgroundFetchRefreshes.add(refreshKey);
      const work = runWithDetachedCacheObservations(async () => {
        try {
          const startedAt = getFreshCacheTimestamp(entryTags, tagStore);
          const freshRes = await fetchFn(
            normalized.url,
            buildNativeRequestInit(normalized, options)
          );
          try {
            await storeResponse(freshRes, startedAt, true);
          } finally {
            if (!freshRes.bodyUsed)
              void freshRes.body?.cancel().catch(() => {});
          }
        } finally {
          backgroundFetchRefreshes.delete(refreshKey);
        }
      });
      scheduleBackground(work);
    };

    const evaluateCandidate = async (
      entry: CachedHttpEntry,
      hitLabel: "HIT-L1" | "HIT-L2" | "HIT-L3"
    ): Promise<FetchOutcome | null> => {
      if (
        entry.body.byteLength > maxResponseBytes ||
        !cacheableStatuses.includes(entry.status) ||
        entry.policy?.scope === "private"
      )
        return null;
      const allTags = [
        ...new Set([...tags, ...entry.tags, ...(entry.policy?.tags ?? [])]),
      ];
      if (
        tagManifestEnabled &&
        allTags.length > 0 &&
        hasPendingRevalidatedTag(allTags)
      ) {
        return null;
      }
      const tagState = await evaluateTagState(allTags, entry.at, {
        enabled: tagManifestEnabled,
        store: customTagStore,
        r2: r2 ?? false,
        useSnapshot,
      });
      const ageMs = Math.max(0, Date.now() - entry.at);
      const ageSec = ageMs / 1000;
      const policy = boundFetchPolicy(entry.policy, life, options);
      const effRevSec = Math.floor(policy.revalidate);
      const effSwrSec = Math.max(0, Math.floor(policy.swr ?? 0));
      const effExpireMs = (effRevSec + effSwrSec) * 1000;
      const superseded = !current();
      if (tagState === "fresh" && ageSec < effRevSec) {
        if (!superseded && hitLabel !== "HIT-L1") {
          setL1FetchEntry(
            activeL1,
            memoryKey,
            entry,
            effRevSec,
            effSwrSec,
            staleIfErrorMs,
            now
          );
        }
        if (!superseded && hitLabel === "HIT-L3" && sharedCache) {
          const remainingSec = Math.max(
            1,
            Math.ceil((effExpireMs - ageMs) / 1000)
          );
          scheduleBackground(
            writeFetchL2(keyHash, entry, remainingSec, sharedCache)
          );
        }
        return {
          policy: superseded ? "skip" : policy,
          storedTags: entry.tags,
          response: buildResponseFromEntry(
            entry,
            hitLabel,
            ageSec,
            method === "HEAD"
          ),
          cacheStatus: hitLabel,
          ageSec,
          strategy,
        };
      }

      if (superseded) return null;
      if (tagState !== "expired" && effRevSec > 0 && ageMs < effExpireMs) {
        if (hitLabel !== "HIT-L1")
          setL1FetchEntry(
            activeL1,
            memoryKey,
            entry,
            effRevSec,
            effSwrSec,
            staleIfErrorMs,
            now
          );
        scheduleSwr(allTags);
        return {
          storedTags: allTags,
          response: buildResponseFromEntry(
            entry,
            "STALE",
            ageSec,
            method === "HEAD"
          ),
          cacheStatus: "STALE",
          ageSec,
          strategy,
        };
      }

      if (
        tagState !== "expired" &&
        ageMs < staleIfErrorMs &&
        ageSec < (entry.policy?.originLimit ?? Infinity) &&
        !staleBackup
      ) {
        staleBackup = { ...entry, tags: allTags };
      }
      return null;
    };

    // 1. L1 isolate memory (byte-bounded Uint8Array L1CacheAdapter)
    if (!bypassReads) {
      const l1Hit = getL1FetchEntry(activeL1, memoryKey, now);
      if (l1Hit) {
        const res = await evaluateCandidate(l1Hit, "HIT-L1");
        if (res) return res;
      }

      // 2. L2 PoP-local Cache API
      const l2Hit = sharedCache
        ? await readFetchL2(keyHash, sharedCache, maxResponseBytes)
        : null;
      if (l2Hit) {
        const res = await evaluateCandidate(l2Hit, "HIT-L2");
        if (res) return res;
      }

      // 3. L3 durable global R2
      if (r2) {
        const l3Hit = await readFetchL3(r2, keyHash, maxResponseBytes);
        if (l3Hit) {
          const res = await evaluateCandidate(l3Hit, "HIT-L3");
          if (res) return res;
        }
      }
    }

    // 4. Blocking upstream API fetch with stale-if-error resilience
    const startedAt = getFreshCacheTimestamp(tags, tagStore);
    let upstream: Response;
    try {
      upstream = await fetchFn(
        normalized.url,
        buildNativeRequestInit(normalized, options)
      );
    } catch (error) {
      options?.signal?.throwIfAborted();
      const fallback = staleResponse();
      if (fallback) return fallback;
      throw error;
    }

    const isTransientFailure =
      upstream.status >= 500 || (staleOn429 && upstream.status === 429);
    const fallback = isTransientFailure ? staleResponse() : null;
    if (fallback) {
      void upstream.body?.cancel().catch(() => {});
      return fallback;
    }

    const policy = await storeResponse(upstream, startedAt, false);
    const ageSec =
      upstreamAge(upstream.headers) +
      Math.max(0, Math.floor((Date.now() - startedAt) / 1000));
    const status =
      policy === "skip" || policy?.scope === "private" ? "BYPASS" : "MISS";
    return {
      policy: current() ? policy : "skip",
      response: withFetchCacheHeader(upstream, status, ageSec),
      cacheStatus: status,
      ageSec,
      strategy,
    };
  };

  // Only followers need a clone. Cloning the leader too leaves an unread
  // stream branch buffering the entire response on every hit and bypass.
  const run = execute();
  if (dedupe) void inFlightFetches.track(dedupeKey, requestToken, run);
  return observeFetch(await run, options, false);
}

/** Outbound API `fetch()` returning a `Response` stamped with `x-<ns>-fetch-cache`. */
export async function cachedFetch(
  input: string | URL | Request,
  options?: CachedFetchOptions
): Promise<Response> {
  const { response } = await cachedFetchWithMeta(input, options);
  return response;
}

/** Outbound JSON API helper with automatic caching, tag propagation, and status checking. */
export async function cachedFetchJson<T>(
  input: string | URL | Request,
  options?: CachedFetchOptions
): Promise<T> {
  const headers = new Headers(options?.headers);
  if (!headers.has("accept")) {
    headers.set("accept", "application/json");
  }
  const response = await cachedFetch(input, { ...options, headers });
  if (!response.ok) {
    const preview = (await response.text().catch(() => "")).slice(0, 200);
    throw new Error(
      `cachedFetchJson failed (${response.status} ${response.statusText}): ${preview}`
    );
  }
  return (await response.json()) as T;
}

export type CachedApiClientDefaults = Omit<
  CachedFetchOptions,
  "body" | "method" | "key"
> & {
  /** Base origin/prefix joined with relative paths (e.g. `"https://api.example.com/v1"`). */
  baseUrl: string;
};

export type CachedApiClient = {
  fetch(path: string, options?: CachedFetchOptions): Promise<Response>;
  fetchWithMeta(
    path: string,
    options?: CachedFetchOptions
  ): Promise<CachedFetchResult>;
  json<T>(path: string, options?: CachedFetchOptions): Promise<T>;
};

/**
 * Create a reusable outbound API client pre-configured with a base URL,
 * credentials, default Cloudflare cache strategy, `cacheLife`, and `tags`.
 * Absolute URLs must share the base origin so that default headers stay local.
 */
export function createCachedApiClient(
  defaults: CachedApiClientDefaults
): CachedApiClient {
  const base = defaults.baseUrl.replace(/\/+$/, "");
  const origin = new URL(base).origin;

  const resolveUrl = (path: string): string => {
    if (/^https?:\/\//i.test(path)) {
      if (new URL(path).origin !== origin)
        throw new TypeError("Cached API client URL must match the base origin");
      return path;
    }
    return `${base}/${path.replace(/^\/+/, "")}`;
  };

  const mergeOptions = (options?: CachedFetchOptions): CachedFetchOptions => {
    const headers = new Headers(defaults.headers);
    if (options?.headers) {
      for (const [k, v] of new Headers(options.headers).entries()) {
        headers.set(k, v);
      }
    }
    const mergedTags = [...(defaults.tags ?? []), ...(options?.tags ?? [])];
    return {
      ...defaults,
      ...options,
      headers,
      ...(mergedTags.length > 0 ? { tags: mergedTags } : {}),
    };
  };

  return {
    fetch: (path, options) =>
      cachedFetch(resolveUrl(path), mergeOptions(options)),
    fetchWithMeta: (path, options) =>
      cachedFetchWithMeta(resolveUrl(path), mergeOptions(options)),
    json: <T>(path: string, options?: CachedFetchOptions) =>
      cachedFetchJson<T>(resolveUrl(path), mergeOptions(options)),
  };
}
