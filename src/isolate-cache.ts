/**
 * Pluggable, independently disable-able per-isolate micro-cache & singleflight
 * coalescer (`isolate-cache.ts`).
 *
 * Sits inside `default.fetch()` ahead of `ctx.exports.EdgeCache` loopback calls
 * so hot isolate hits and coalesced burst followers pay 1x Worker request
 * billing instead of 2x, while preserving full partition parity with `EdgeCache`
 * (lane, UI deploy `versionId` rotation vs. API survival, representation,
 * `X-Remix-Target`, `REMIX_CACHE_ENV`, CORS `Origin`, and verified `cohort` / `scopeKey`).
 */

import { verifiedPartition } from "./cache-version.ts";
import {
  readInternalVerifiedScope,
  REMIX_CACHE_INTERNAL_SCOPE_IDENTITY_PROP,
} from "./cloudflare-entrypoints.ts";
import { NONCE_OFFSETS_HEADER } from "./csp-nonce.ts";
import {
  forbidsStorage,
  fromHeaderTag,
  hasCredentials,
  matchesIfNoneMatch,
  parseCsvTags,
} from "./http-utils.ts";
import {
  isL1CacheAdapter,
  resolveL1Cache,
  type L1CacheAdapter,
  type L1CacheOptions,
  type SharedCacheRecord,
} from "./l1-lru.ts";
import { readResponseBytesBounded } from "./r2-store-utils.ts";
import {
  type InflightHandle,
  resolveSingleflight,
  type SingleflightAdapter,
  type SingleflightInput,
} from "./singleflight.ts";
import {
  evaluateIsolateTagStateSync,
  getFreshCacheTimestamp,
} from "./tag-manifest.ts";
import type {
  CachePurgeOptionsLike,
  EdgeInvalidatorMap,
  WorkersCacheEntrypointLike,
} from "./types.ts";

const DEFAULT_ISOLATE_CACHE_MAX_BYTES = 8 * 1024 * 1024;
const DEFAULT_ISOLATE_CACHE_MAX_ITEM_BYTES = 256 * 1024;
const DEFAULT_ISOLATE_CACHE_MAX_ENTRIES = 512;
const DEFAULT_ISOLATE_CACHE_MAX_TTL_SEC = 10;
const DEFAULT_ISOLATE_CACHE_HEADER = "x-remix-isolate-cache";

/** Diagnostic cache outcome emitted on `X-Remix-Isolate-Cache` when `isolateCache` is enabled. */
export type IsolateCacheStatus = "HIT" | "COALESCED" | "MISS" | "BYPASS";

/**
 * Pluggable configuration for the per-isolate micro-cache and singleflight
 * coalescer sitting ahead of `ctx.exports.EdgeCache`.
 *
 * Every sub-module (`enabled`, `cache`, `coalesce`, `tagCheck`, `includeScoped`,
 * `headerName`) can be independently configured, swapped with a custom adapter,
 * or disabled via `false`.
 */
export type IsolateCacheOptions = L1CacheOptions & {
  /** Master toggle (`false` disables both micro-cache storage and singleflight coalescing). Defaults to `true`. */
  enabled?: boolean;
  /** Maximum per-isolate freshness window in seconds (clamped to upstream max-age). Defaults to `10`. */
  maxTtlSec?: number;
  /**
   * Custom `L1CacheAdapter` (e.g. `ByteBoundedLruCache`), or `false` to disable
   * in-memory storage while keeping optional singleflight burst coalescing.
   */
  cache?: L1CacheAdapter | false | null;
  /**
   * Singleflight burst coalescing (`false` to disable, `SingleflightGroupOptions`,
   * or a custom `SingleflightAdapter`). Defaults to `true`.
   */
  coalesce?: SingleflightInput;
  /** Run synchronous zero-I/O isolate tag-manifest checks on L1 hits (`false` to disable). Defaults to `true`. */
  tagCheck?: boolean;
  /**
   * Also micro-cache gateway-verified `cohort` and `verifiedScope` responses
   * keyed by `scopeKey`. Unscoped `privateOutward` responses are never
   * micro-cached even when this is `true`. Defaults to `true`.
   */
  includeScoped?: boolean;
  /** Diagnostic response header name (`"x-remix-isolate-cache"` by default, or `false` to omit). */
  headerName?: string | false;
};

/** Input accepted by `isolateCache` on `createCloudflareRemixGateway` and `createCloudflareRemixApp`. */
export type IsolateCacheInput =
  | boolean
  | L1CacheAdapter
  | IsolateCacheOptions
  | null;

export type IsolateCacheExecuteParams = {
  laneKind: "html" | "api";
  requestUrl: URL;
  incomingRequest: Request;
  outboundRequest: Request;
  enrichedProps: unknown;
  edgeCacheKey: string;
  isPrivateOutward: boolean;
  /** True only when the gateway verified a per-user/tenant scope or cohort token folded into the cache key. */
  hasScopedPrivateIdentity?: boolean;
  invokeUpstream: () => Promise<Response>;
};

export type IsolateCacheController = {
  readonly cache: L1CacheAdapter | null;
  readonly singleflight: SingleflightAdapter | null;
  execute(params: IsolateCacheExecuteParams): Promise<Response>;
  wrapEdgeInvalidators(rawMap: EdgeInvalidatorMap): EdgeInvalidatorMap;
};

/** Instantiate, unwrap, or return `null` for the `L1CacheAdapter` backing `isolateCache` options. */
export function resolveIsolateCache(
  input?: IsolateCacheInput
): L1CacheAdapter | null {
  if (!input) return null;
  if (isL1CacheAdapter(input)) return input;
  const opts = typeof input === "object" ? input : {};
  if (opts.enabled === false) return null;
  if (opts.cache === false || opts.cache === null) return null;
  if (isL1CacheAdapter(opts.cache)) return opts.cache;
  return resolveL1Cache(opts, {
    maxBytes: DEFAULT_ISOLATE_CACHE_MAX_BYTES,
    maxItemBytes: DEFAULT_ISOLATE_CACHE_MAX_ITEM_BYTES,
    maxEntries: DEFAULT_ISOLATE_CACHE_MAX_ENTRIES,
  });
}

function serializeCacheProps(rawProps: unknown): string {
  if (!rawProps || typeof rawProps !== "object") return "{}";
  const entries = Object.entries(rawProps as Record<string, unknown>)
    .filter(
      ([k, v]) =>
        v !== undefined && k !== REMIX_CACHE_INTERNAL_SCOPE_IDENTITY_PROP
    )
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const verified = readInternalVerifiedScope(rawProps);
  return JSON.stringify(
    verified ? [verifiedPartition(verified), entries] : entries
  );
}

const variantHeaders = [
  "origin",
  "accept",
  "accept-language",
  "accept-encoding",
  "x-remix-target",
  "x-remix-frame",
];

function buildIsolateCacheKey(
  laneKind: "html" | "api",
  requestUrl: URL,
  request: Request,
  enrichedProps: unknown,
  edgeCacheKey: string
): string {
  const variant = JSON.stringify(
    variantHeaders.map((name) => request.headers.get(name))
  );
  const propsKey = serializeCacheProps(enrichedProps);
  return `${laneKind}\n${requestUrl.origin}\n${variant}\n${propsKey}\n${edgeCacheKey}`;
}

function extractCacheKeyTargetUrl(l1Key: string): string {
  const idx = l1Key.lastIndexOf("\n");
  return idx === -1 ? l1Key : l1Key.slice(idx + 1);
}

function extractCacheableTtlSec(
  res: Response,
  maxTtlSec: number,
  maxItemBytes: number
): number | null {
  if (res.status !== 200 && res.status !== 301 && res.status !== 308) {
    return null;
  }
  if (forbidsStorage(res.headers)) {
    return null;
  }
  // This guard also applies to coalescing-only mode: a follower can be a
  // different incoming request even when there is no retained L1 record.
  if (
    res.headers
      .get("vary")
      ?.toLowerCase()
      .split(",")
      .some(
        (field) =>
          field.trim() !== "host" && !variantHeaders.includes(field.trim())
      )
  )
    return null;
  const rawLen = res.headers.get("content-length");
  if (rawLen !== null) {
    const parsedLen = Number(rawLen);
    if (Number.isFinite(parsedLen) && parsedLen > maxItemBytes) {
      return null;
    }
  }
  const effective =
    res.headers.get("cloudflare-cdn-cache-control") ??
    res.headers.get("cdn-cache-control") ??
    res.headers.get("cache-control");
  if (!effective) return null;
  const lower = effective.toLowerCase();
  if (lower.includes("no-store") || lower.includes("private")) {
    return null;
  }
  const sMax = /(?:^|,|\s)s-maxage=(\d+)/.exec(lower);
  const max = /(?:^|,|\s)max-age=(\d+)/.exec(lower);
  const parsedSec = sMax ? Number(sMax[1]) : max ? Number(max[1]) : 0;
  if (!Number.isFinite(parsedSec) || parsedSec <= 0) {
    return null;
  }
  // A shared intermediary may have already consumed most of max-age.
  const age = Math.max(0, Number(res.headers.get("age")) || 0);
  const remaining = Math.floor(parsedSec - age);
  return remaining > 0 ? Math.min(maxTtlSec, remaining) : null;
}

function withIsolateCacheHeader(
  response: Response,
  headerName: string | false,
  status: IsolateCacheStatus
): Response {
  if (!headerName) return response;
  const headers = new Headers(response.headers);
  headers.set(headerName, status);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function makeGatewayRecordResponse(
  record: SharedCacheRecord,
  request: Request,
  status: IsolateCacheStatus,
  headerName: string | false,
  isPrivateOutward: boolean
): Response {
  const method = request.method.toUpperCase();
  const headers = new Headers();
  for (const [k, v] of record.headers) {
    headers.append(k, v);
  }
  if (headerName) {
    headers.set(headerName, status);
  }
  const elapsed = Math.floor((Date.now() - record.storedAt) / 1000);
  if (elapsed > 0)
    headers.set("age", String(elapsed + (Number(headers.get("age")) || 0)));
  const canReturn304 =
    !isPrivateOutward &&
    record.status === 200 &&
    !headers.has(NONCE_OFFSETS_HEADER) &&
    matchesIfNoneMatch(record.etag, request.headers.get("if-none-match"));
  if (canReturn304) {
    return new Response(null, {
      status: 304,
      statusText: "Not Modified",
      headers,
    });
  }
  return new Response(method === "HEAD" ? null : record.body, {
    status: record.status,
    statusText: record.statusText,
    headers,
  });
}

/**
 * Create a pluggable isolate micro-cache + singleflight controller, or return `null`
 * when disabled (`{ enabled: false }` or both `cache` and `coalesce` disabled).
 * `false` and `undefined` disable retention but still coalesce bursts.
 */
export function createIsolateCacheController(
  input?: IsolateCacheInput
): IsolateCacheController | null {
  const opts: IsolateCacheOptions =
    input && typeof input === "object" && !isL1CacheAdapter(input) ? input : {};
  if (opts.enabled === false) return null;

  const cache = input ? resolveIsolateCache(input) : null;
  const singleflight = resolveSingleflight(opts.coalesce, {
    enabledByDefault: true,
  });
  if (!cache && !singleflight) {
    return null;
  }

  const maxTtlSec = Math.max(
    1,
    Math.floor(opts.maxTtlSec ?? DEFAULT_ISOLATE_CACHE_MAX_TTL_SEC)
  );
  const maxItemBytes =
    cache?.maxItemBytes ??
    opts.maxItemBytes ??
    DEFAULT_ISOLATE_CACHE_MAX_ITEM_BYTES;
  const tagCheck = opts.tagCheck ?? true;
  const includeScoped = opts.includeScoped ?? true;
  const headerName =
    opts.headerName === false
      ? false
      : opts.headerName?.trim().toLowerCase() || DEFAULT_ISOLATE_CACHE_HEADER;

  // URL and prefix purges need not have a tag watermark. Invalidate only
  // matching retained entries, but fence all outstanding fills: their tags
  // aren't known yet. New callers must not join a pre-purge flight either.
  let purgeGeneration = 0;
  const wrapEdgeInvalidators = (
    rawMap: EdgeInvalidatorMap
  ): EdgeInvalidatorMap => {
    const evictEntries = (purgeOpts: CachePurgeOptionsLike): void => {
      purgeGeneration++;
      if (!cache) return;
      if (purgeOpts.tags && purgeOpts.tags.length > 0) {
        cache.invalidateTags(purgeOpts.tags.map(fromHeaderTag));
      }
      const urls =
        purgeOpts.urls && purgeOpts.urls.length > 0
          ? new Set(purgeOpts.urls)
          : null;
      const prefixes =
        purgeOpts.prefixes && purgeOpts.prefixes.length > 0
          ? purgeOpts.prefixes
          : null;
      if (urls || prefixes) {
        cache.deleteWhere((key) => {
          const keyUrl = extractCacheKeyTargetUrl(key);
          if (urls?.has(keyUrl)) return true;
          if (prefixes?.some((p) => keyUrl.startsWith(p))) return true;
          return false;
        });
      }
    };

    const wrappedByStub = new Map<
      WorkersCacheEntrypointLike,
      WorkersCacheEntrypointLike
    >();
    const out: Record<string, WorkersCacheEntrypointLike | null | undefined> =
      {};

    for (const [name, target] of Object.entries(rawMap)) {
      if (!target) {
        out[name] = target;
        continue;
      }
      let wrapped = wrappedByStub.get(target);
      if (!wrapped) {
        wrapped = {
          ...(typeof target.purge === "function"
            ? {
                async purge(purgeOpts: CachePurgeOptionsLike) {
                  evictEntries(purgeOpts);
                  return await target.purge!(purgeOpts);
                },
              }
            : {}),
          ...(typeof target.invalidate === "function"
            ? {
                async invalidate(purgeOpts: CachePurgeOptionsLike) {
                  evictEntries(purgeOpts);
                  return await target.invalidate!(purgeOpts);
                },
              }
            : {}),
        };
        wrappedByStub.set(target, wrapped);
      }
      out[name] = wrapped;
    }

    return out;
  };

  const execute = async (
    params: IsolateCacheExecuteParams
  ): Promise<Response> => {
    const method = params.incomingRequest.method.toUpperCase();
    // SECURITY: `privateOutward` responses may only be micro-cached when the
    // gateway verified a per-user/tenant scope or cohort token that is folded
    // into `enrichedProps` / the cache key. Otherwise two callers with the same
    // URL (and different cookies/auth) would share one L1 record.
    const scopedPrivateEligible =
      !params.isPrivateOutward ||
      (includeScoped && Boolean(params.hasScopedPrivateIdentity));
    const eligible =
      (method === "GET" || method === "HEAD") &&
      !params.incomingRequest.headers.has("range") &&
      !hasCredentials(params.outboundRequest.headers) &&
      scopedPrivateEligible;

    if (!eligible) {
      return withIsolateCacheHeader(
        await params.invokeUpstream(),
        headerName,
        "BYPASS"
      );
    }

    const l1Key = buildIsolateCacheKey(
      params.laneKind,
      params.requestUrl,
      params.outboundRequest,
      params.enrichedProps,
      params.edgeCacheKey
    );
    const now = Date.now();

    if (cache) {
      const hit = cache.get(l1Key, now);
      if (hit && hit.state === "fresh") {
        const tagState = tagCheck
          ? evaluateIsolateTagStateSync(hit.entry.tags, hit.entry.storedAt, now)
          : "fresh";
        if (tagState === "fresh") {
          return makeGatewayRecordResponse(
            hit.entry,
            params.incomingRequest,
            "HIT",
            headerName,
            params.isPrivateOutward
          );
        }
        cache.delete(l1Key);
      }
    }

    const generation = purgeGeneration;
    const flightKey = `${generation}:${l1Key}`;
    if (method === "HEAD") {
      const active = singleflight?.peek(flightKey, now) ?? null;
      if (active && singleflight) {
        const outcome = await singleflight.waitForLeader(flightKey, active);
        if (outcome.kind === "record") {
          return makeGatewayRecordResponse(
            outcome.record,
            params.incomingRequest,
            "COALESCED",
            headerName,
            params.isPrivateOutward
          );
        }
      }
      const headRes = await params.invokeUpstream();
      const headCacheable =
        extractCacheableTtlSec(headRes, maxTtlSec, maxItemBytes) !== null;
      return withIsolateCacheHeader(
        headRes,
        headerName,
        headCacheable ? "MISS" : "BYPASS"
      );
    }

    const fill = async (handle?: InflightHandle) => {
      const startedAt = getFreshCacheTimestamp();
      const upstream = await params.invokeUpstream();
      const ttlSec = extractCacheableTtlSec(upstream, maxTtlSec, maxItemBytes);
      const bypass = () => {
        handle?.settle({ kind: "bypass" });
        return withIsolateCacheHeader(upstream, headerName, "BYPASS");
      };
      if (ttlSec === null) return bypass();
      const body = await readResponseBytesBounded(
        upstream.clone(),
        maxItemBytes
      );
      if (
        !body ||
        params.incomingRequest.signal.aborted ||
        generation !== purgeGeneration
      )
        return bypass();
      const tags = parseCsvTags(upstream.headers.get("cache-tag"));
      if (tagCheck && evaluateIsolateTagStateSync(tags, startedAt) !== "fresh")
        return bypass();
      void upstream.body?.cancel().catch(() => {});
      const record: SharedCacheRecord = {
        status: upstream.status,
        statusText: upstream.statusText,
        headers: [...upstream.headers.entries()],
        etag: upstream.headers.get("etag"),
        body,
        scope: params.isPrivateOutward ? "private" : "public",
        ttl: ttlSec,
        swr: 0,
        tags,
        storedAt: startedAt,
      };
      cache?.set(l1Key, record, startedAt);
      handle?.settle({ kind: "record", record });
      return makeGatewayRecordResponse(
        record,
        params.incomingRequest,
        "MISS",
        headerName,
        params.isPrivateOutward
      );
    };

    if (!singleflight) return fill();

    for (let attempt = 0; attempt < 2; attempt++) {
      const slot = singleflight.joinOrLead(flightKey);
      if (slot.role === "follower") {
        const outcome = await singleflight.waitForLeader(
          flightKey,
          slot.handle
        );
        if (outcome.kind === "record") {
          return makeGatewayRecordResponse(
            outcome.record,
            params.incomingRequest,
            "COALESCED",
            headerName,
            params.isPrivateOutward
          );
        }
        if (outcome.kind === "retry") {
          continue;
        }
        return withIsolateCacheHeader(
          await params.invokeUpstream(),
          headerName,
          "BYPASS"
        );
      }

      const onAbort = () => {
        slot.handle.settle({ kind: "retry" });
      };
      params.incomingRequest.signal.addEventListener("abort", onAbort, {
        once: true,
      });

      try {
        return await fill(slot.handle);
      } catch (error) {
        slot.handle.settle({ kind: "retry" });
        throw error;
      } finally {
        params.incomingRequest.signal.removeEventListener("abort", onAbort);
      }
    }

    return withIsolateCacheHeader(
      await params.invokeUpstream(),
      headerName,
      "BYPASS"
    );
  };

  return {
    cache,
    singleflight,
    execute,
    wrapEdgeInvalidators,
  };
}
