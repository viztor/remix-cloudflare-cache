/**
 * Reusable zero-dependency in-memory Cloudflare test doubles (`remix-cloudflare-cache/testing`).
 *
 * Lets any Remix 3 project unit-test all 11 caching layers (`R2`, `Cache API`,
 * `KV`, `ASSETS`, `D1 withSession`, `waitUntil`, `ScopeEpochDO`, and Workers Cache
 * edge invalidators) directly under `node:test`, Vitest, or Bun without Miniflare.
 */

import { DEFAULT_EDGE_CACHE_ENTRYPOINT } from "./cloudflare-config.ts";
import type {
  WorkerEntrypointConstructorLike,
  WorkerEntrypointContextLike,
} from "./cloudflare-entrypoints.ts";
import {
  forbidsStorage,
  parseCacheDurations,
  parseCsvTokens,
  upstreamAge,
} from "./http-utils.ts";
import type {
  D1DatabaseLike,
  D1SessionLike,
  KvNamespaceLike,
} from "./platform-caches.ts";
import {
  createScopeEpochDurableObject,
  type DurableObjectBaseConstructorLike,
  type DurableObjectSqlStorageLike,
  type DurableObjectStateLike,
  type ScopeEpochDurableObjectClass,
  type ScopeEpochNamespaceLike,
  type ScopeEpochStubLike,
} from "./scope-epoch.ts";
import type { R2CacheStorageBucketLike } from "./storage-adapter.ts";
import {
  createTenantEpochDurableObject,
  type TenantEpochDurableObjectClass,
} from "./tenant-epoch.ts";
import type {
  AssetFetcherLike,
  CachePurgeOptionsLike,
  EdgeInvalidatorMap,
  ExecutionContextLike,
  SharedCacheLike,
} from "./types.ts";

export type MockR2StoredItem = {
  bytes: Uint8Array;
  httpMetadata?: { contentType?: string; cacheControl?: string };
  customMetadata?: Record<string, string>;
};

export type MockR2BucketHandle = {
  readonly bucket: R2CacheStorageBucketLike;
  readonly store: Map<string, MockR2StoredItem>;
  readonly stats: {
    gets: number;
    puts: number;
    deletes: number;
    lists: number;
  };
  /** Rewind `customMetadata.cachedAt` on a stored object by `ageSec` seconds (for SWR/SIE tests). */
  age(key: string, ageSec: number): void;
  /** List all stored R2 object keys. */
  keys(): string[];
  /** Clear stored objects and reset counters. */
  clear(): void;
};

/** Create an in-memory R2 bucket mock implementing `R2CacheStorageBucketLike` with time-travel `age()`. */
export function createMockR2Bucket(options?: {
  failPut?: boolean;
  failGet?: boolean;
}): MockR2BucketHandle {
  const store = new Map<string, MockR2StoredItem>();
  const stats = { gets: 0, puts: 0, deletes: 0, lists: 0 };

  const bucket: R2CacheStorageBucketLike = {
    async get(key: string) {
      stats.gets += 1;
      if (options?.failGet) throw new Error("Mock R2 get failed");
      const item = store.get(key);
      if (!item) return null;
      const copy = new Uint8Array(item.bytes);
      return {
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(copy);
            controller.close();
          },
        }),
        size: copy.byteLength,
        async text() {
          return new TextDecoder().decode(copy);
        },
        async arrayBuffer() {
          const out = new Uint8Array(copy.byteLength);
          out.set(copy);
          return out.buffer;
        },
        httpMetadata: item.httpMetadata ? { ...item.httpMetadata } : undefined,
        customMetadata: item.customMetadata
          ? { ...item.customMetadata }
          : undefined,
      };
    },
    async put(key, value, putOptions) {
      stats.puts += 1;
      if (options?.failPut) throw new Error("Mock R2 put failed");
      let bytes: Uint8Array;
      if (typeof value === "string") {
        bytes = new TextEncoder().encode(value);
      } else if (value instanceof ArrayBuffer) {
        bytes = new Uint8Array(value.slice(0));
      } else {
        bytes = new Uint8Array(await new Response(value).arrayBuffer());
      }
      store.set(key, {
        bytes,
        httpMetadata: putOptions?.httpMetadata
          ? { ...putOptions.httpMetadata }
          : undefined,
        customMetadata: putOptions?.customMetadata
          ? { ...putOptions.customMetadata }
          : undefined,
      });
    },
    async delete(keys) {
      stats.deletes += 1;
      for (const k of Array.isArray(keys) ? keys : [keys]) {
        store.delete(k);
      }
    },
    async list(listOptions) {
      stats.lists += 1;
      const prefix = listOptions?.prefix ?? "";
      const limit = Math.max(1, listOptions?.limit ?? 1000);
      const startIndex = listOptions?.cursor ? Number(listOptions.cursor) : 0;
      const matched = [...store.entries()]
        .filter(([k]) => !prefix || k.startsWith(prefix))
        .sort(([a], [b]) => a.localeCompare(b));
      const slice = matched.slice(startIndex, startIndex + limit);
      const nextIndex = startIndex + slice.length;
      const truncated = nextIndex < matched.length;
      return {
        objects: slice.map(([key, item]) => ({
          key,
          customMetadata: item.customMetadata
            ? { ...item.customMetadata }
            : undefined,
        })),
        truncated,
        cursor: truncated ? String(nextIndex) : undefined,
      };
    },
  };

  return {
    bucket,
    store,
    stats,
    age(key: string, ageSec: number) {
      const item = store.get(key);
      if (!item?.customMetadata) {
        throw new Error(
          `createMockR2Bucket.age(): key "${key}" not found or missing customMetadata.`
        );
      }
      item.customMetadata.cachedAt = String(Date.now() - ageSec * 1000);
    },
    keys: () => [...store.keys()],
    clear() {
      store.clear();
      stats.gets = 0;
      stats.puts = 0;
      stats.deletes = 0;
      stats.lists = 0;
    },
  };
}

export type MockCacheApiHandle = {
  readonly cache: SharedCacheLike;
  readonly entries: Map<
    string,
    { status: number; headers: [string, string][]; body: Uint8Array }
  >;
  readonly stats: { matches: number; puts: number; deletes: number };
  clear(): void;
};

/** Create an in-memory Cloudflare Cache API (`caches.default`) mock. */
export function createMockCacheApi(options?: {
  failMatch?: boolean;
  failPut?: boolean;
}): MockCacheApiHandle {
  const entries = new Map<
    string,
    { status: number; headers: [string, string][]; body: Uint8Array }
  >();
  const stats = { matches: 0, puts: 0, deletes: 0 };

  const cache: SharedCacheLike = {
    async match(request: Request) {
      stats.matches += 1;
      if (options?.failMatch) throw new Error("Mock Cache API match failed");
      const hit = entries.get(request.url);
      if (!hit) return undefined;
      const body = new Uint8Array(new ArrayBuffer(hit.body.byteLength));
      body.set(hit.body);
      return new Response(body, {
        status: hit.status,
        headers: hit.headers,
      });
    },
    async put(request: Request, response: Response) {
      stats.puts += 1;
      if (options?.failPut) throw new Error("Mock Cache API put failed");
      const buf = await response.arrayBuffer();
      const body = new Uint8Array(new ArrayBuffer(buf.byteLength));
      body.set(new Uint8Array(buf));
      entries.set(request.url, {
        status: response.status,
        headers: [...response.headers.entries()],
        body,
      });
    },
    async delete(request: Request) {
      stats.deletes += 1;
      return entries.delete(request.url);
    },
  };

  return {
    cache,
    entries,
    stats,
    clear() {
      entries.clear();
      stats.matches = 0;
      stats.puts = 0;
      stats.deletes = 0;
    },
  };
}

export type MockKvNamespaceHandle = {
  readonly kv: KvNamespaceLike;
  readonly store: Map<string, string>;
  readonly log: {
    op: "get" | "put" | "delete";
    key: string;
    cacheTtl?: number;
  }[];
  clear(): void;
};

/** Create an in-memory Workers KV (Classic / Instant) mock with operation logging. */
export function createMockKvNamespace(): MockKvNamespaceHandle {
  const store = new Map<string, string>();
  const log: {
    op: "get" | "put" | "delete";
    key: string;
    cacheTtl?: number;
  }[] = [];

  const kv: KvNamespaceLike = {
    async get<T = string>(
      key: string,
      opts?: { type?: "text" | "json"; cacheTtl?: number }
    ): Promise<T | null> {
      log.push({ op: "get", key, cacheTtl: opts?.cacheTtl });
      const raw = store.get(key);
      if (raw === undefined) return null;
      return (opts?.type === "json" ? JSON.parse(raw) : raw) as T;
    },
    async put(key: string, value: string) {
      log.push({ op: "put", key });
      store.set(key, value);
    },
    async delete(key: string) {
      log.push({ op: "delete", key });
      store.delete(key);
    },
  };

  return {
    kv,
    store,
    log,
    clear() {
      store.clear();
      log.length = 0;
    },
  };
}

export type MockAssetsHandle = {
  readonly assets: AssetFetcherLike;
  readonly files: Map<string, { body: string; contentType: string }>;
  readonly stats: { fetches: number };
};

/** Create an in-memory Cloudflare Static Assets (`env.ASSETS`) mock. */
export function createMockAssets(
  initialFiles: Record<
    string,
    string | { body: string; contentType?: string }
  > = {}
): MockAssetsHandle {
  const files = new Map<string, { body: string; contentType: string }>();
  for (const [pathname, entry] of Object.entries(initialFiles)) {
    if (typeof entry === "string") {
      files.set(pathname, {
        body: entry,
        contentType: pathname.endsWith(".html")
          ? "text/html; charset=utf-8"
          : "application/octet-stream",
      });
    } else {
      files.set(pathname, {
        body: entry.body,
        contentType: entry.contentType ?? "text/html; charset=utf-8",
      });
    }
  }
  const stats = { fetches: 0 };

  const assets: AssetFetcherLike = {
    async fetch(input) {
      stats.fetches += 1;
      const url = new URL(typeof input === "string" ? input : input.url);
      const found = files.get(url.pathname);
      if (!found) {
        return new Response("Not Found", { status: 404 });
      }
      return new Response(found.body, {
        status: 200,
        headers: { "content-type": found.contentType },
      });
    },
  };

  return { assets, files, stats };
}

export type MockEdgeInvalidationCall = {
  target: string;
  op: "invalidate" | "purge";
  options: CachePurgeOptionsLike;
};

export type MockEdgeInvalidatorsHandle = {
  readonly invalidators: EdgeInvalidatorMap;
  readonly calls: MockEdgeInvalidationCall[];
  clear(): void;
};

/** Create in-memory Workers Cache entrypoint invalidator mocks (`html`, `api`, etc.). */
export function createMockEdgeInvalidators(
  targets: readonly string[] = ["html", "api"],
  options?: { failTargets?: readonly string[] }
): MockEdgeInvalidatorsHandle {
  const calls: MockEdgeInvalidationCall[] = [];
  const failing = new Set(options?.failTargets ?? []);
  const invalidators: Record<
    string,
    {
      invalidate(opts: CachePurgeOptionsLike): Promise<void>;
      purge(opts: CachePurgeOptionsLike): Promise<void>;
    }
  > = {};

  for (const name of targets) {
    invalidators[name] = {
      async invalidate(opts) {
        if (failing.has(name)) {
          throw new Error(`429 Mock edge invalidate failed for ${name}`);
        }
        calls.push({ target: name, op: "invalidate", options: opts });
      },
      async purge(opts) {
        if (failing.has(name)) {
          throw new Error(`429 Mock edge purge failed for ${name}`);
        }
        calls.push({ target: name, op: "purge", options: opts });
      },
    };
  }

  return {
    invalidators,
    calls,
    clear() {
      calls.length = 0;
    },
  };
}

export type WaitUntilCollector = {
  readonly ctx: ExecutionContextLike;
  /** Drain all queued `waitUntil` promises (including nested ones spawned during flush). */
  flush(): Promise<void>;
  /** Number of currently pending background promises. */
  pendingCount(): number;
};

/** Create a Cloudflare `ExecutionContext` collector for deterministic async SWR tests. */
export function createWaitUntilCollector(): WaitUntilCollector {
  const queue: Promise<unknown>[] = [];
  return {
    ctx: {
      waitUntil(promise: Promise<unknown>) {
        queue.push(promise);
      },
    },
    async flush() {
      while (queue.length > 0) {
        const batch = queue.splice(0);
        await Promise.allSettled(batch);
      }
    },
    pendingCount: () => queue.length,
  };
}

export type MockD1DatabaseHandle<
  TSession extends D1SessionLike = D1SessionLike,
> = {
  readonly db: D1DatabaseLike<TSession>;
  readonly constraints: string[];
};

/** Create an in-memory D1 database mock recording `withSession(constraint)` calls. */
export function createMockD1Database<
  TSession extends D1SessionLike = D1SessionLike,
>(
  sessionFactory?: (constraint: string) => TSession
): MockD1DatabaseHandle<TSession> {
  const constraints: string[] = [];
  let seq = 0;
  const db: D1DatabaseLike<TSession> = {
    withSession(constraint = "first-unconstrained") {
      constraints.push(constraint);
      if (sessionFactory) return sessionFactory(constraint);
      seq += 1;
      const bm = `bm-${seq}`;
      return { getBookmark: () => bm } as TSession;
    },
  };
  return { db, constraints };
}

/**
 * Create a Node-compatible `WorkerEntrypoint` base class for testing
 * `createCloudflareEntrypoints(WorkerEntrypoint, ...)` without `workerd`.
 */
export function createMockWorkerEntrypointBase(): WorkerEntrypointConstructorLike {
  return class MockWorkerEntrypoint<TEnv = unknown, TProps = unknown> {
    readonly ctx: WorkerEntrypointContextLike<TProps>;
    readonly env: TEnv;

    constructor(ctx: WorkerEntrypointContextLike<TProps>, env: TEnv) {
      this.ctx = ctx;
      this.env = env;
    }
  } as unknown as WorkerEntrypointConstructorLike;
}

type SimulatedCacheEntry = {
  status: number;
  statusText: string;
  headers: [string, string][];
  body: Uint8Array;
  url: string;
  tags: Set<string>;
  stale: boolean;
  storedAt: number;
  maxAgeSec: number;
  vary: [string, string | null][];
};

export type MockEntrypointCacheStats = {
  hits: number;
  misses: number;
  bypasses: number;
  purges: number;
  invalidations: number;
  size: number;
};

export type MockWorkersCacheRuntime<TEnv> = {
  /** Dispatch an HTTP request through `module.default.fetch(request, env, ctx)` with live `ctx.exports` + per-entrypoint Workers Cache. */
  fetch(request: Request | string): Promise<Response>;
  /** Drain all queued `ctx.waitUntil` promises across gateway and entrypoint invocations. */
  flush(): Promise<void>;
  /** Per-entrypoint Workers Cache metrics (`PageCache`, `DataCache`, etc.). */
  stats(entrypointName: string): MockEntrypointCacheStats;
  /** Directly invoke `.purge({ tags })` on a named entrypoint's simulated Workers Cache. */
  purge(entrypointName: string, options: CachePurgeOptionsLike): Promise<void>;
  /** Directly invoke `.invalidate({ tags })` on a named entrypoint's simulated Workers Cache. */
  invalidate(
    entrypointName: string,
    options: CachePurgeOptionsLike
  ): Promise<void>;
  /** Clear all simulated Workers Cache stores and stats. */
  clear(): void;
  /** The bound `env` passed to gateway and entrypoints. */
  readonly env: TEnv;
};

function isCacheableEdgeResponse(res: Response): {
  cacheable: boolean;
  maxAgeSec: number;
} {
  if (res.status !== 200 && res.status !== 301 && res.status !== 308) {
    return { cacheable: false, maxAgeSec: 0 };
  }
  if (forbidsStorage(res.headers)) {
    return { cacheable: false, maxAgeSec: 0 };
  }
  const cfCdn = res.headers.get("cloudflare-cdn-cache-control");
  const cdn = res.headers.get("cdn-cache-control");
  const cc = res.headers.get("cache-control");
  const effective = cfCdn ?? cdn ?? cc;
  const maxAgeSec =
    parseCacheDurations(effective ?? "").maxAge - upstreamAge(res.headers);
  if (!Number.isFinite(maxAgeSec) || maxAgeSec <= 0) {
    return { cacheable: false, maxAgeSec: 0 };
  }
  return { cacheable: true, maxAgeSec };
}

/**
 * Full in-process simulator of Cloudflare's multi-entrypoint `ctx.exports` +
 * per-entrypoint Workers Cache (`default` uncached, `PageCache` + `DataCache`
 * cached independently with `Cache-Tag` `purge()` / `invalidate()`).
 *
 * Lets any Remix 3 project end-to-end test its real `worker.ts` module
 * (`export const { PageCache, DataCache } = ...; export default ...`) under
 * `node:test` with zero Miniflare startup cost.
 */
export function createMockWorkersCacheRuntime<TEnv>(options: {
  module: {
    default: {
      fetch(
        request: Request,
        env: TEnv,
        ctx: ExecutionContextLike
      ): Promise<Response> | Response;
    };
    [entrypointName: string]: unknown;
  };
  env: TEnv;
  cachedEntrypoints?: readonly string[];
  edgeEntrypoint?: string;
  pageEntrypoint?: string;
  dataEntrypoint?: string | null;
  apiEntrypoint?: string | null;
}): MockWorkersCacheRuntime<TEnv> {
  const wait = createWaitUntilCollector();
  const edgeName =
    options.edgeEntrypoint ??
    options.pageEntrypoint ??
    DEFAULT_EDGE_CACHE_ENTRYPOINT;
  const rawDataName =
    options.dataEntrypoint !== undefined
      ? options.dataEntrypoint
      : options.apiEntrypoint;
  const dataName =
    rawDataName === undefined || rawDataName === null ? null : rawDataName;

  const cachedNames = options.cachedEntrypoints
    ? [...options.cachedEntrypoints]
    : [edgeName, ...(dataName ? [dataName] : [])];

  const caches = new Map<string, Map<string, SimulatedCacheEntry>>();
  const counters = new Map<
    string,
    {
      hits: number;
      misses: number;
      bypasses: number;
      purges: number;
      invalidations: number;
    }
  >();

  for (const name of cachedNames) {
    caches.set(name, new Map());
    counters.set(name, {
      hits: 0,
      misses: 0,
      bypasses: 0,
      purges: 0,
      invalidations: 0,
    });
  }

  const getStore = (name: string) => {
    let map = caches.get(name);
    if (!map) {
      map = new Map();
      caches.set(name, map);
    }
    return map;
  };

  const getStats = (name: string) => {
    let s = counters.get(name);
    if (!s) {
      s = { hits: 0, misses: 0, bypasses: 0, purges: 0, invalidations: 0 };
      counters.set(name, s);
    }
    return s;
  };

  const applyEviction = (
    name: string,
    mode: "purge" | "invalidate",
    opts: CachePurgeOptionsLike
  ) => {
    const store = getStore(name);
    const stat = getStats(name);
    if (mode === "purge") stat.purges += 1;
    else stat.invalidations += 1;

    const tags = new Set(opts.tags ?? []);
    const prefixes = opts.prefixes ?? [];
    const urls = new Set(opts.urls ?? []);
    if (tags.size === 0 && prefixes.length === 0 && urls.size === 0) return;
    for (const [key, entry] of store.entries()) {
      const entryUrl = entry.url;
      const matched =
        [...tags].some((t) => entry.tags.has(t)) ||
        urls.has(entryUrl) ||
        prefixes.some((p) => entryUrl.startsWith(p));
      if (!matched) continue;
      if (mode === "purge") {
        store.delete(key);
      } else {
        entry.stale = true;
      }
    }
  };

  const buildExportsMap = (): Record<string, unknown> => {
    const map: Record<string, unknown> = {};
    for (const name of cachedNames) {
      const Ctor = options.module[name] as
        | (new (
            ctx: WorkerEntrypointContextLike<unknown>,
            env: TEnv
          ) => {
            fetch(request: Request): Promise<Response>;
            purge?(opts: CachePurgeOptionsLike): Promise<unknown>;
            invalidate?(opts: CachePurgeOptionsLike): Promise<unknown>;
          })
        | undefined;
      if (typeof Ctor !== "function") continue;

      const cacheHandle = {
        async purge(opts: CachePurgeOptionsLike) {
          applyEviction(name, "purge", opts);
          return { ok: true };
        },
        async invalidate(opts: CachePurgeOptionsLike) {
          applyEviction(name, "invalidate", opts);
          return { ok: true };
        },
      };

      const makeInstance = (props: unknown) => {
        const epCtx: WorkerEntrypointContextLike<unknown> = {
          waitUntil: (p) => wait.ctx.waitUntil(p),
          props,
          cache: cacheHandle,
          exports: map,
        };
        return new Ctor(epCtx, options.env);
      };

      const canonicalPropsKey = (raw: unknown): string => {
        if (!raw || typeof raw !== "object") return "{}";
        const entries = Object.entries(raw as Record<string, unknown>)
          .filter(([, v]) => v !== undefined)
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
        return JSON.stringify(entries);
      };

      map[name] = (init?: { props?: unknown }) => {
        const props = init?.props ?? {};
        const propsPartition = canonicalPropsKey(props);
        const instance = makeInstance(props);
        return {
          async fetch(
            request: Request,
            fetchInit?: { cf?: { cacheKey?: string } }
          ): Promise<Response> {
            const method = request.method.toUpperCase();
            const stat = getStats(name);
            // Match Cloudflare Workers Caching: non-GET/HEAD and Authorization bypass cache.
            if (
              (method !== "GET" && method !== "HEAD") ||
              request.headers.has("authorization")
            ) {
              stat.bypasses += 1;
              return instance.fetch(request);
            }
            const store = getStore(name);
            const effectiveKey = fetchInit?.cf?.cacheKey ?? request.url;
            const cacheKey = `${method}:${propsPartition}:${effectiveKey}`;
            const cached = store.get(cacheKey);
            if (
              cached &&
              cached.vary.every(
                ([field, value]) => request.headers.get(field) === value
              )
            ) {
              const ageSec = (Date.now() - cached.storedAt) / 1000;
              if (!cached.stale && ageSec < cached.maxAgeSec) {
                stat.hits += 1;
                const headers = new Headers(cached.headers);
                headers.set("cf-cache-status", "HIT");
                headers.set(
                  "age",
                  String(Math.floor(ageSec) + upstreamAge(headers))
                );
                return new Response(
                  method === "HEAD" ? null : new Uint8Array(cached.body),
                  {
                    status: cached.status,
                    statusText: cached.statusText,
                    headers,
                  }
                );
              }
              if (cached.stale) {
                store.delete(cacheKey);
              }
            }

            stat.misses += 1;
            const fresh = await instance.fetch(request);
            const storedAt = Date.now();
            const { cacheable, maxAgeSec } = isCacheableEdgeResponse(fresh);
            const rawBytes =
              method === "HEAD"
                ? new Uint8Array()
                : new Uint8Array(await fresh.arrayBuffer());
            const headers = new Headers(fresh.headers);
            headers.set("cf-cache-status", cacheable ? "MISS" : "DYNAMIC");

            if (cacheable) {
              const tagList = (fresh.headers.get("cache-tag") ?? "")
                .split(",")
                .map((t) => t.trim())
                .filter(Boolean);
              store.set(cacheKey, {
                status: fresh.status,
                statusText: fresh.statusText,
                headers: [...fresh.headers.entries()],
                body: rawBytes,
                url: effectiveKey,
                tags: new Set(tagList),
                stale: false,
                storedAt,
                maxAgeSec,
                vary: parseCsvTokens(fresh.headers.get("vary")).map((field) => [
                  field,
                  request.headers.get(field),
                ]),
              });
            }

            return new Response(method === "HEAD" ? null : rawBytes, {
              status: fresh.status,
              statusText: fresh.statusText,
              headers,
            });
          },
          async purge(opts: CachePurgeOptionsLike) {
            return instance.purge
              ? instance.purge(opts)
              : cacheHandle.purge(opts);
          },
          async invalidate(opts: CachePurgeOptionsLike) {
            return instance.invalidate
              ? instance.invalidate(opts)
              : cacheHandle.invalidate(opts);
          },
        };
      };
    }
    return map;
  };

  const exportsMap = buildExportsMap();

  return {
    env: options.env,
    async fetch(input: Request | string): Promise<Response> {
      const request = typeof input === "string" ? new Request(input) : input;
      const gatewayCtx: WorkerEntrypointContextLike<unknown> = {
        waitUntil: (p) => wait.ctx.waitUntil(p),
        exports: exportsMap,
      };
      return await options.module.default.fetch(
        request,
        options.env,
        gatewayCtx
      );
    },
    flush: () => wait.flush(),
    stats(name: string): MockEntrypointCacheStats {
      const s = getStats(name);
      return { ...s, size: getStore(name).size };
    },
    async purge(name: string, opts: CachePurgeOptionsLike) {
      applyEviction(name, "purge", opts);
    },
    async invalidate(name: string, opts: CachePurgeOptionsLike) {
      applyEviction(name, "invalidate", opts);
    },
    clear() {
      for (const store of caches.values()) store.clear();
      for (const s of counters.values()) {
        s.hits = 0;
        s.misses = 0;
        s.bypasses = 0;
        s.purges = 0;
        s.invalidations = 0;
      }
    },
  };
}

/** Handle returned by `createMockScopeEpochNamespace`. */
export type MockScopeEpochNamespaceHandle = {
  readonly namespace: ScopeEpochNamespaceLike;
  /** Call counts across all scope DO instances. */
  readonly stats: { getCalls: number; bumpCalls: number; sqlExecs: number };
  /** Seed a legacy single-row `_remix_cache_epoch` / `remix_cache_tenant_epoch` value to test zero-downtime cold-boot migration. */
  seedLegacyEpoch(instanceName: string, epoch: number): void;
  /** Evict in-memory DO instances (keeping persisted SQLite/KV rows) to simulate cold DO wakeups. */
  evictIsolates(): void;
  /** Wipe all persisted epochs and counters. */
  clear(): void;
};

/** Backwards-compatible alias for `MockScopeEpochNamespaceHandle`. */
export type MockTenantEpochNamespaceHandle = MockScopeEpochNamespaceHandle;

/** Create a lightweight base class matching Cloudflare's `DurableObject` for `node:test`. */
export function createMockDurableObjectBase(): DurableObjectBaseConstructorLike {
  return class MockDurableObject {
    readonly ctx: DurableObjectStateLike;
    readonly env: unknown;
    constructor(ctx: DurableObjectStateLike, env: unknown) {
      this.ctx = ctx;
      this.env = env;
    }
  };
}

const LEGACY_SQL_EPOCH_KEY = "__legacy_single_row_epoch__";
const LEGACY_KV_EPOCH_KEY = "remix_cache_tenant_epoch";

/**
 * Create an in-memory Durable Object namespace backed by the real
 * `createScopeEpochDurableObject` implementation (with simulated multi-channel
 * SQLite or KV storage) for deterministic shared scope epoch tests under `node:test`.
 */
export function createMockScopeEpochNamespace(options?: {
  storageMode?: "sqlite" | "kv";
  DurableObjectClass?: ScopeEpochDurableObjectClass;
}): MockScopeEpochNamespaceHandle {
  const mode = options?.storageMode ?? "sqlite";
  const DoClass =
    options?.DurableObjectClass ??
    createScopeEpochDurableObject(createMockDurableObjectBase());
  const persistedSql = new Map<string, Map<string, number>>();
  const persistedKv = new Map<string, Map<string, unknown>>();
  const instances = new Map<
    string,
    InstanceType<ScopeEpochDurableObjectClass>
  >();
  const stats = { getCalls: 0, bumpCalls: 0, sqlExecs: 0 };

  const getSqlBucket = (name: string): Map<string, number> => {
    let bucket = persistedSql.get(name);
    if (!bucket) {
      bucket = new Map();
      persistedSql.set(name, bucket);
    }
    return bucket;
  };

  const getKvBucket = (name: string): Map<string, unknown> => {
    let bucket = persistedKv.get(name);
    if (!bucket) {
      bucket = new Map();
      persistedKv.set(name, bucket);
    }
    return bucket;
  };

  const getInstance = (name: string) => {
    let inst = instances.get(name);
    if (inst) return inst;
    const sqlBucket = getSqlBucket(name);
    const kvBucket = getKvBucket(name);

    const state: DurableObjectStateLike =
      mode === "sqlite"
        ? {
            storage: {
              sql: {
                exec<TRow extends Record<string, unknown>>(
                  query: string,
                  ...bindings: unknown[]
                ) {
                  stats.sqlExecs += 1;
                  const normalized = query.trim().toUpperCase();
                  const opChar = normalized[0];
                  let rows: TRow[] = [];
                  if (normalized.includes("_REMIX_CACHE_SCOPE_EPOCHS")) {
                    if (opChar === "S") {
                      for (const [ch, val] of sqlBucket.entries()) {
                        if (ch === LEGACY_SQL_EPOCH_KEY) continue;
                        rows.push({
                          channel: ch,
                          epoch: val,
                        } as unknown as TRow);
                      }
                    } else if (opChar === "I") {
                      const rawBinding = bindings[0];
                      const ch =
                        typeof rawBinding === "string" ? rawBinding : "default";
                      const nextVal = Number(bindings[1]);
                      if (ch && Number.isFinite(nextVal)) {
                        sqlBucket.set(ch, nextVal);
                      }
                    }
                  } else if (normalized.includes("_REMIX_CACHE_EPOCH")) {
                    if (opChar === "S") {
                      const val = sqlBucket.get(LEGACY_SQL_EPOCH_KEY);
                      if (val !== undefined) {
                        rows = [{ epoch: val } as unknown as TRow];
                      }
                    } else if (opChar === "I") {
                      const nextVal = Number(bindings[0]);
                      if (Number.isFinite(nextVal)) {
                        sqlBucket.set(LEGACY_SQL_EPOCH_KEY, nextVal);
                      }
                    }
                  }
                  return {
                    [Symbol.iterator]: () => rows[Symbol.iterator](),
                    toArray: () => rows,
                  };
                },
              } satisfies DurableObjectSqlStorageLike,
            },
          }
        : {
            storage: {
              async get<T = unknown>(key: string) {
                const raw = kvBucket.get(key);
                if (raw && typeof raw === "object") {
                  return { ...(raw as Record<string, unknown>) } as T;
                }
                return raw as T | undefined;
              },
              async put<T = unknown>(key: string, value: T) {
                if (value && typeof value === "object") {
                  kvBucket.set(key, { ...(value as Record<string, unknown>) });
                } else {
                  kvBucket.set(key, value);
                }
              },
            },
          };
    inst = new DoClass(state, {});
    instances.set(name, inst);
    return inst;
  };

  const makeStub = (name: string): ScopeEpochStubLike => ({
    async getEpoch(channel?: string) {
      stats.getCalls += 1;
      return await getInstance(name).getEpoch(channel);
    },
    async getEpochs(channels?: readonly string[]) {
      stats.getCalls += 1;
      return await getInstance(name).getEpochs(channels);
    },
    async bumpEpoch(channel?: string) {
      stats.bumpCalls += 1;
      return await getInstance(name).bumpEpoch(channel);
    },
    async bumpEpochs(channels?: readonly string[]) {
      stats.bumpCalls += 1;
      return await getInstance(name).bumpEpochs(channels);
    },
    async fetch(input: Request | string, init?: RequestInit) {
      const req = typeof input === "string" ? new Request(input, init) : input;
      if (req.method === "POST") stats.bumpCalls += 1;
      else stats.getCalls += 1;
      return await getInstance(name).fetch(req);
    },
  });

  const namespace: ScopeEpochNamespaceLike = {
    idFromName(name: string) {
      return name;
    },
    get(id: unknown) {
      return makeStub(String(id));
    },
    getByName(name: string) {
      return makeStub(name);
    },
  };

  return {
    namespace,
    stats,
    seedLegacyEpoch(instanceName: string, epoch: number) {
      if (mode === "sqlite") {
        getSqlBucket(instanceName).set(LEGACY_SQL_EPOCH_KEY, epoch);
      } else {
        getKvBucket(instanceName).set(LEGACY_KV_EPOCH_KEY, epoch);
      }
    },
    evictIsolates() {
      instances.clear();
    },
    clear() {
      instances.clear();
      persistedSql.clear();
      persistedKv.clear();
      stats.getCalls = 0;
      stats.bumpCalls = 0;
      stats.sqlExecs = 0;
    },
  };
}

/**
 * Backwards-compatible alias for `createMockScopeEpochNamespace`.
 */
export function createMockTenantEpochNamespace(options?: {
  storageMode?: "sqlite" | "kv";
  DurableObjectClass?: TenantEpochDurableObjectClass;
}): MockTenantEpochNamespaceHandle {
  return createMockScopeEpochNamespace({
    storageMode: options?.storageMode,
    DurableObjectClass:
      options?.DurableObjectClass ??
      createTenantEpochDurableObject(createMockDurableObjectBase()),
  });
}
