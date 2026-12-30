/**
 * Portable Durable Cache Storage Adapter (`CacheStorageAdapter`) and its
 * Cloudflare R2 implementation (`createR2CacheStorage`).
 *
 * Sits behind isolate L1 (`ByteBoundedLruCache`) and PoP L2 (`caches.default`)
 * for expensive public artifacts such as Open Graph PNGs (`/og/*.png`) and
 * precomputed JSON payloads so cold-PoP misses backfill regional caches from
 * durable object storage instead of re-running origin compute.
 *
 * Key Cloudflare R2 production invariants:
 * - **Structurally compatible with `R2BucketLike`**: passing `storage` to
 *   `remixCache({ storage })` automatically powers O(1) `tag-manifest.ts`,
 *   `cachedLoader()`, `cached()`, and `cachedFetch()` with zero adapter glue.
 * - **O(1) tag invalidation (zero `_tags/` pointer fan-out)**: tag freshness is
 *   checked through `tag-manifest.ts` timestamp watermarks stored in the same
 *   adapter — 1 Class A op per write (not `1 + N`), 1 Class A op per tag purge,
 *   zero `bucket.list()` subrequest blowups, and zero orphan marker leaks.
 * - **Decoupled durable versioning**: durable object keys use an explicit
 *   `version` (default `"v1"`), NOT UI `buildVersion`, so routine CSS/JS deploys
 *   do not invalidate 30-day OG images.
 * - **Bounded keys & metadata**: object keys stay strictly below R2's 1,024-byte
 *   limit (`<= 900` UTF-8 bytes with SHA-256 overflow), and custom metadata stays
 *   strictly below R2's 8,192-byte limit.
 * - **Streaming oversized payloads & 429-tolerant writes**: objects larger than
 *   `maxBufferBytes` stream straight from `R2ObjectBody.body` without V8 heap
 *   buffering, and concurrent cross-PoP write contention (`429`) never fails a
 *   request.
 */

import { hasPendingRevalidatedTag } from "./context.ts";
import { sha256HexSync } from "./crypto.ts";
import { parseCsvTags, toHeaderTag } from "./http-utils.ts";
import {
  evaluateIsolateTagStateSync,
  evaluateTagState,
} from "./tag-manifest.ts";
import type { R2BucketLike, R2ObjectLike } from "./types.ts";

const encoder = new TextEncoder();

export const DEFAULT_STORAGE_PREFIX = "rc-store";
export const DEFAULT_STORAGE_VERSION = "v1";
export const DEFAULT_STORAGE_TTL_SEC = 2_592_000; // 30 days
export const DEFAULT_STORAGE_SWR_SEC = 604_800; // 7 days

const MAX_STORAGE_KEY_UTF8_BYTES = 900;
const MAX_CUSTOM_HEADERS_UTF8_BYTES = 4096;
const R2_MAX_DELETE_BATCH = 1000;

// Workers commonly resolve storage from env on every request. Reuse the
// stateless adapter so isolate caches and snapshot locks see a stable binding.
const bucketAdapters = new WeakMap<
  R2CacheStorageBucketLike,
  Map<string, CacheStorageAdapter>
>();

export type CacheStorageObject = R2ObjectLike & {
  readonly body: ReadableStream<Uint8Array>;
  readonly size?: number;
  readonly httpEtag?: string;
  readonly httpMetadata?: {
    readonly contentType?: string;
    readonly cacheControl?: string;
  };
  readonly customMetadata?: Record<string, string>;
  text(): Promise<string>;
  arrayBuffer(): Promise<ArrayBuffer>;
};

export type CacheStoragePutOptions = {
  httpMetadata?: {
    contentType?: string;
    cacheControl?: string;
  };
  customMetadata?: Record<string, string>;
};

/**
 * Swappable durable object-storage contract for `remix-cloudflare-cache`.
 *
 * Structurally assignable to `R2BucketLike`, so any `CacheStorageAdapter` can
 * back route-level `cache({ storage })`, Layer 2 `cachedLoader()`/`cached()`,
 * outbound `cachedFetch()`, and O(1) `tag-manifest.ts` simultaneously.
 */
export type CacheStorageAdapter = {
  /** Human-readable backend identifier (e.g. `"r2"`). */
  readonly name?: string;
  /** Optional root prefix automatically prepended to logical object keys. */
  readonly prefix?: string;
  /** Fetch a stored object and its metadata (`null` on miss). */
  get(key: string): Promise<CacheStorageObject | null>;
  /** Persist an object and its metadata (overwrites existing key). */
  put(
    key: string,
    value: ReadableStream<Uint8Array> | ArrayBuffer | ArrayBufferView | string,
    options?: CacheStoragePutOptions
  ): Promise<void>;
  /** Delete one or more keys (automatically chunked into 1,000-key batches on R2). */
  delete(keys: string | readonly string[]): Promise<void>;
  /** Optional prefix sweep (e.g. retiring an old durable asset version). */
  deletePrefix?(prefix: string): Promise<number>;
};

/** Structural subset of Cloudflare Workers `R2ObjectBody` (zero `@cloudflare/workers-types` lock-in). */
export type R2CacheStorageObjectLike = R2ObjectLike & {
  size?: number;
  httpEtag?: string;
  arrayBuffer?(): Promise<ArrayBuffer>;
};

/** Structural subset of Cloudflare Workers `R2Bucket` (zero `@cloudflare/workers-types` lock-in). */
export type R2CacheStorageBucketLike = {
  get(key: string): Promise<R2CacheStorageObjectLike | null>;
  put(
    key: string,
    value: ReadableStream<Uint8Array> | ArrayBuffer | string,
    options?: {
      httpMetadata?: { contentType?: string; cacheControl?: string };
      customMetadata?: Record<string, string>;
    }
  ): Promise<unknown>;
  delete(keys: string | string[]): Promise<void>;
  list?(options?: {
    prefix?: string;
    limit?: number;
    cursor?: string;
    include?: ("httpMetadata" | "customMetadata")[];
  }): Promise<{
    objects: { key: string; customMetadata?: Record<string, string> }[];
    truncated: boolean;
    cursor?: string;
  }>;
};

export type StoredResponseMetadata = {
  readonly status: number;
  readonly statusText: string;
  readonly contentType: string;
  readonly etag: string | null;
  readonly headers: readonly (readonly [string, string])[];
  readonly storedAt: number;
  readonly freshUntil: number;
  readonly staleUntil: number;
  readonly ttl: number;
  readonly swr: number;
  readonly tags: readonly string[];
  /** Precomputed byte offsets of the secret CSP nonce sentinel inside the stored body. */
  readonly nonceOffsets?: readonly number[];
};

export type StoredResponseResult =
  | {
      readonly kind: "buffer";
      readonly body: Uint8Array<ArrayBuffer>;
      readonly meta: StoredResponseMetadata;
      readonly state: "fresh" | "stale";
    }
  | {
      readonly kind: "stream";
      readonly body: ReadableStream<Uint8Array>;
      readonly size: number;
      readonly meta: StoredResponseMetadata;
      readonly state: "fresh" | "stale";
    };

export type RouteStorageOptions = {
  /** Durable freshness window in seconds (defaults to 30 days: `2_592_000`). */
  ttl?: number;
  /** Durable stale-while-revalidate window in seconds (defaults to 7 days: `604_800`). */
  swr?: number;
  /**
   * Explicit durable asset/schema version (defaults to `"v1"`).
   * Intentionally decoupled from UI `buildVersion` so routine deploys do not
   * cold-evict 30-day OG images or long-lived generated artifacts.
   */
  version?: string;
  /**
   * Maximum response size in bytes buffered into V8 RAM for L1/L2 backfill
   * (defaults to the route's `maxBytes`, 2 MiB). Larger objects stream directly
   * from durable storage.
   */
  maxBufferBytes?: number;
};

export type StorageObjectKeyOptions = {
  /** Root prefix (defaults to `"rc-store"`). */
  prefix?: string;
  /** Explicit durable asset version (defaults to `"v1"`, decoupled from UI `buildVersion`). */
  version?: string;
  /**
   * Include the normalized lowercase hostname (`parsed.host`) when given a full
   * `http(s)://` URL so multi-domain Workers sharing one R2 bucket never collide.
   * Defaults to `true` for URLs (ignored for hostless logical paths).
   */
  includeHost?: boolean;
};

function sanitizeSegment(
  raw: string | null | undefined,
  fallback: string
): string {
  const cleaned = (raw ?? "").trim().replace(/[^a-zA-Z0-9._-]/g, "");
  return cleaned.length > 0 ? cleaned.slice(0, 64) : fallback;
}

function chunkKeys(
  keys: readonly string[],
  size = R2_MAX_DELETE_BATCH
): string[][] {
  const out: string[][] = [];
  for (let i = 0; i < keys.length; i += size) {
    out.push(keys.slice(i, i + size));
  }
  return out;
}

function toArrayBuffer(view: ArrayBufferView): ArrayBuffer {
  const copy = new Uint8Array(view.byteLength);
  copy.set(new Uint8Array(view.buffer, view.byteOffset, view.byteLength));
  return copy.buffer;
}

/**
 * Convert a synthetic cache URL or logical route/artifact path into a
 * deterministic durable object key guaranteed to stay well under Cloudflare
 * R2's 1,024-byte hard limit (`<= 900` UTF-8 bytes, SHA-256 overflow otherwise).
 *
 * Strips any leading `/__rc/<buildVersion>/` segment when given a synthetic L2
 * URL so UI deploys (`buildVersion`) do not wipe decoupled durable assets.
 */
export function toStorageObjectKey(
  urlOrPath: string,
  options: StorageObjectKeyOptions = {}
): string {
  const prefix = (options.prefix ?? DEFAULT_STORAGE_PREFIX).replace(
    /^\/+|\/+$/g,
    ""
  );
  const version = sanitizeSegment(options.version, DEFAULT_STORAGE_VERSION);

  let normalizedPath: string;
  let querySuffix = "";

  if (urlOrPath.startsWith("http://") || urlOrPath.startsWith("https://")) {
    const parsed = new URL(urlOrPath);
    // Strip synthetic `/__rc/<ver>/` (or custom `/__<seg>/<ver>/`) prefix if present
    const strippedSynthetic = parsed.pathname.replace(
      /^\/__[^/]+\/[^/]+\//,
      ""
    );
    const cleanPath = strippedSynthetic.replace(/^\/+|\/+$/g, "") || "_root";
    const includeHost = options.includeHost !== false;
    const safeHost = parsed.host.toLowerCase().replace(/[^a-z0-9._:-]/g, "_");
    normalizedPath =
      includeHost && safeHost ? `${safeHost}/${cleanPath}` : cleanPath;
    if (parsed.search.length > 1) {
      const qHash = sha256HexSync(parsed.search).slice(0, 16);
      querySuffix = `.__q_${qHash}`;
    }
  } else {
    const [pathPart = "", searchPart = ""] = urlOrPath.split("?", 2);
    normalizedPath = pathPart.replace(/^\/+|\/+$/g, "") || "_root";
    if (searchPart.length > 0) {
      const qHash = sha256HexSync(`?${searchPart}`).slice(0, 16);
      querySuffix = `.__q_${qHash}`;
    }
  }

  const base = prefix ? `${prefix}/${version}` : version;
  const candidate = `${base}/${normalizedPath}${querySuffix}`;
  if (encoder.encode(candidate).byteLength <= MAX_STORAGE_KEY_UTF8_BYTES) {
    return candidate;
  }

  const hash = sha256HexSync(candidate);
  return `${base}/_hashed/${hash}`;
}

export function encodeStorageMeta(
  meta: StoredResponseMetadata
): Record<string, string> {
  const compactHeaders = JSON.stringify(meta.headers);
  const hdrs =
    encoder.encode(compactHeaders).byteLength <= MAX_CUSTOM_HEADERS_UTF8_BYTES
      ? compactHeaders
      : "[]";
  return {
    status: String(meta.status),
    statusText: meta.statusText || "OK",
    ct: meta.contentType,
    etag: meta.etag ?? "",
    storedAt: String(meta.storedAt),
    freshUntil: String(meta.freshUntil),
    staleUntil: String(meta.staleUntil),
    ttl: String(meta.ttl),
    swr: String(meta.swr),
    tags: meta.tags.map(toHeaderTag).join(","),
    ...(meta.nonceOffsets && meta.nonceOffsets.length > 0
      ? { noffs: meta.nonceOffsets.join(",") }
      : {}),
    hdrs,
  };
}

export function decodeStorageMeta(
  raw: Record<string, string> | undefined,
  fallbackContentType?: string,
  fallbackEtag?: string
): StoredResponseMetadata | null {
  if (!raw?.freshUntil || !raw?.staleUntil) return null;
  const freshUntil = Number(raw.freshUntil);
  const staleUntil = Number(raw.staleUntil);
  if (!Number.isFinite(freshUntil) || !Number.isFinite(staleUntil)) {
    return null;
  }

  let headers: [string, string][] = [];
  try {
    const parsed: unknown = JSON.parse(raw.hdrs ?? "[]");
    if (Array.isArray(parsed)) {
      headers = parsed.filter(
        (entry): entry is [string, string] =>
          Array.isArray(entry) &&
          entry.length === 2 &&
          typeof entry[0] === "string" &&
          typeof entry[1] === "string"
      );
    }
  } catch {
    headers = [];
  }

  const contentType =
    raw.ct || fallbackContentType || "application/octet-stream";
  if (!headers.some(([k]) => k.toLowerCase() === "content-type")) {
    headers.push(["content-type", contentType]);
  }

  const ttl = Number(raw.ttl ?? 0);
  const swr = Number(raw.swr ?? 0);
  const storedAt = Number(raw.storedAt ?? 0);

  return {
    status: Number(raw.status ?? 200) || 200,
    statusText: raw.statusText || "OK",
    contentType,
    etag: raw.etag || fallbackEtag || null,
    headers,
    storedAt:
      Number.isFinite(storedAt) && storedAt > 0
        ? storedAt
        : Math.max(0, freshUntil - Math.max(0, ttl) * 1000),
    freshUntil,
    staleUntil,
    ttl: Number.isFinite(ttl) ? Math.max(0, ttl) : 0,
    swr: Number.isFinite(swr) ? Math.max(0, swr) : 0,
    tags: parseCsvTags(raw.tags),
    nonceOffsets: raw.noffs
      ? raw.noffs
          .split(",")
          .map((part) => Number(part.trim()))
          .filter((n) => Number.isInteger(n) && n >= 0)
      : undefined,
  };
}

/**
 * Create a Cloudflare R2-backed `CacheStorageAdapter`.
 *
 * Wraps any Cloudflare `R2Bucket` (or structural `R2BucketLike` test mock) with:
 * - optional logical `prefix` scoping (skipping double-prefixing if already applied),
 * - automatic 1,000-key chunked `delete()` batches (free on R2),
 * - paginated `deletePrefix()` when `bucket.list()` is available, and
 * - normalized `body`, `text()`, and `arrayBuffer()` accessors.
 */
export function createR2CacheStorage(
  bucket: R2CacheStorageBucketLike,
  options: { prefix?: string } = {}
): CacheStorageAdapter {
  const cleanPrefix = (options.prefix ?? "").replace(/^\/+|\/+$/g, "");
  let adapters = bucketAdapters.get(bucket);
  if (!adapters) {
    adapters = new Map();
    bucketAdapters.set(bucket, adapters);
  }
  const existing = adapters.get(cleanPrefix);
  if (existing) return existing;
  const qualify = (key: string): string => {
    const cleanKey = key.replace(/^\/+/, "");
    if (!cleanPrefix) return cleanKey;
    if (cleanKey === cleanPrefix || cleanKey.startsWith(`${cleanPrefix}/`)) {
      return cleanKey;
    }
    return `${cleanPrefix}/${cleanKey}`;
  };

  const adapter: CacheStorageAdapter = {
    name: "r2",
    prefix: cleanPrefix || undefined,

    async get(key: string): Promise<CacheStorageObject | null> {
      const obj = await bucket.get(qualify(key));
      if (!obj) return null;

      let cachedTextPromise: Promise<string> | null = null;
      const bodyStream =
        obj.body ??
        new ReadableStream<Uint8Array>({
          async start(controller) {
            try {
              const text =
                typeof obj.text === "function" ? await obj.text() : "";
              if (text.length > 0) {
                controller.enqueue(encoder.encode(text));
              }
              controller.close();
            } catch (error) {
              controller.error(error);
            }
          },
        });

      return {
        body: bodyStream,
        size: obj.size,
        httpEtag: obj.httpEtag,
        httpMetadata: obj.httpMetadata,
        customMetadata: obj.customMetadata,
        text(): Promise<string> {
          if (typeof obj.text === "function") return obj.text();
          cachedTextPromise ??= new Response(bodyStream).text();
          return cachedTextPromise;
        },
        arrayBuffer(): Promise<ArrayBuffer> {
          if (typeof obj.arrayBuffer === "function") return obj.arrayBuffer();
          return new Response(bodyStream).arrayBuffer();
        },
      };
    },

    async put(key, value, putOptions): Promise<void> {
      const normalizedValue: ReadableStream<Uint8Array> | ArrayBuffer | string =
        typeof value === "string" ||
        value instanceof ArrayBuffer ||
        value instanceof ReadableStream
          ? value
          : toArrayBuffer(value);

      await bucket.put(qualify(key), normalizedValue, putOptions);
    },

    async delete(keys: string | readonly string[]): Promise<void> {
      const list = (typeof keys === "string" ? [keys] : keys)
        .map((k) => k.trim())
        .filter(Boolean)
        .map(qualify);
      if (list.length === 0) return;

      for (const batch of chunkKeys(list, R2_MAX_DELETE_BATCH)) {
        await bucket.delete(batch.length === 1 ? batch[0]! : batch);
      }
    },

    async deletePrefix(prefix: string): Promise<number> {
      if (typeof bucket.list !== "function") return 0;
      const targetPrefix = qualify(prefix);
      let cursor: string | undefined;
      let deleted = 0;

      do {
        const listed = await bucket.list({
          prefix: targetPrefix,
          limit: R2_MAX_DELETE_BATCH,
          cursor,
        });
        if (listed.objects.length > 0) {
          await bucket.delete(listed.objects.map((o) => o.key));
          deleted += listed.objects.length;
        }
        cursor = listed.truncated ? listed.cursor : undefined;
      } while (cursor);

      return deleted;
    },
  };
  if (adapters.size >= 64) adapters.delete(adapters.keys().next().value!);
  adapters.set(cleanPrefix, adapter);
  return adapter;
}

/**
 * Read a cached HTTP response from a `CacheStorageAdapter`, checking both
 * timestamp freshness and O(1) `tag-manifest.ts` invalidation watermarks.
 */
export async function readStoredResponse(
  storage: CacheStorageAdapter,
  key: string,
  options: {
    maxBufferBytes?: number;
    /** Current durable policy can shorten but never renew an old entry. */
    ttl?: number;
    swr?: number;
    now?: number | (() => number);
    tagStore?: R2BucketLike | null;
    tagManifest?: boolean;
  } = {}
): Promise<StoredResponseResult | null> {
  const maxBufferBytes = options.maxBufferBytes ?? 2 * 1024 * 1024;
  const clock = options.now;
  const nowMs = typeof clock === "function" ? clock : () => clock ?? Date.now();

  let obj: CacheStorageObject | null = null;
  try {
    obj = await storage.get(key);
  } catch {
    return null;
  }
  if (!obj) return null;

  let meta = decodeStorageMeta(
    obj.customMetadata,
    obj.httpMetadata?.contentType,
    obj.httpEtag
  );
  if (meta && (options.ttl !== undefined || options.swr !== undefined)) {
    // Use the durable write clock, not the render timestamp for tag checks.
    const writtenAt = meta.freshUntil - meta.ttl * 1000;
    const ttl = Math.min(meta.ttl, options.ttl ?? Infinity);
    const swr = Math.min(meta.swr, options.swr ?? Infinity);
    const freshUntil = writtenAt + ttl * 1000;
    meta = {
      ...meta,
      ttl,
      swr,
      freshUntil,
      staleUntil: Math.min(meta.staleUntil, freshUntil + swr * 1000),
    };
  }
  const now = nowMs();
  if (!meta || now >= meta.staleUntil) {
    void obj.body.cancel().catch(() => {});
    // An unconditional delete can race with a fresh write from another PoP.
    return null;
  }

  let state: "fresh" | "stale" = now < meta.freshUntil ? "fresh" : "stale";

  if (meta.tags.length > 0) {
    if (hasPendingRevalidatedTag(meta.tags)) {
      void obj.body.cancel().catch(() => {});
      return null;
    }
    const tagState = await evaluateTagState(meta.tags, meta.storedAt, {
      enabled: options.tagManifest,
      r2: options.tagStore ?? storage,
      nowMs: typeof clock === "number" ? clock : undefined,
    });
    const checkedAt = nowMs();
    if (tagState === "expired" || checkedAt >= meta.staleUntil) {
      void obj.body.cancel().catch(() => {});
      return null;
    }
    if (tagState === "stale" || checkedAt >= meta.freshUntil) {
      state = "stale";
    }
  }

  if (
    maxBufferBytes === 0 ||
    (obj.size !== undefined && obj.size > maxBufferBytes)
  ) {
    return {
      kind: "stream",
      body: obj.body,
      size: obj.size ?? 0,
      meta,
      state,
    };
  }

  // Check for local invalidation during buffered I/O without a second R2 read.
  const stillUsable = () => {
    const readAt = nowMs();
    if (readAt >= meta.staleUntil || hasPendingRevalidatedTag(meta.tags))
      return false;
    const local =
      options.tagManifest === false
        ? "fresh"
        : evaluateIsolateTagStateSync(
            meta.tags,
            meta.storedAt,
            readAt,
            options.tagStore ?? storage
          );
    if (local === "expired") return false;
    if (local === "stale" || readAt >= meta.freshUntil) state = "stale";
    return true;
  };
  const reader = obj.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    let chunk: ReadableStreamReadResult<Uint8Array>;
    try {
      chunk = await reader.read();
    } catch {
      // No bytes have reached the caller yet. Regenerate on a partial read.
      return null;
    }
    const { done, value } = chunk;
    if (done) break;
    total += value.byteLength;
    chunks.push(value);
    if (total > maxBufferBytes) {
      let replayIndex = 0;
      const replay = new ReadableStream<Uint8Array>({
        async pull(controller) {
          if (replayIndex < chunks.length) {
            controller.enqueue(chunks[replayIndex++]!);
            return;
          }
          const next = await reader.read();
          if (next.done) {
            controller.close();
          } else {
            controller.enqueue(next.value);
          }
        },
        cancel(reason) {
          return reader.cancel(reason);
        },
      });
      if (!stillUsable()) {
        void replay.cancel().catch(() => {});
        return null;
      }
      return { kind: "stream", body: replay, size: total, meta, state };
    }
  }

  if (!stillUsable()) return null;
  const body = new Uint8Array(new ArrayBuffer(total));
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { kind: "buffer", body, meta, state };
}

/**
 * Best-effort durable cache write into a `CacheStorageAdapter`.
 *
 * Swallows transient storage contention (such as Cloudflare R2's 1 write/sec/key
 * `429` during simultaneous cross-PoP cold misses) so caching failures never
 * break responses or emit unhandled rejections.
 */
export async function writeStoredResponse(
  storage: CacheStorageAdapter,
  key: string,
  body: Uint8Array<ArrayBuffer>,
  meta: StoredResponseMetadata
): Promise<boolean> {
  try {
    await storage.put(key, body, {
      httpMetadata: {
        contentType: meta.contentType,
        cacheControl: `public, max-age=${Math.max(1, Math.floor(meta.ttl))}`,
      },
      customMetadata: encodeStorageMeta(meta),
    });
    return true;
  } catch {
    return false;
  }
}
