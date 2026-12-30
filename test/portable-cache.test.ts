import assert from "node:assert/strict";

import {
  buildR2DataKey,
  cache,
  cacheLife,
  cacheTag,
  createR2CacheStorage,
  defineCacheRules,
  evaluateIsolateTagStateSync,
  evaluateTagState,
  getCollectedScope,
  getCollectedTags,
  getEffectiveCacheLife,
  isNoStore,
  jsonResponse,
  noStore,
  remixCache,
  resetTagManifest,
  revalidateTag,
  runWithCacheContext,
} from "remix-cloudflare-cache";
import {
  buildCloudflareCacheHeaders,
  createCloudflareRemixGateway,
  createIsolateCacheController,
  createServiceBindingClient,
  createWorkersCacheApiStore,
  parseCsvTags,
  serveApiWithStore,
  serveHtmlWithStore,
  serveScopedApiWithStore,
} from "remix-cloudflare-cache/cloudflare";
import {
  cached,
  cachedLoader,
  invalidateDataKeys,
  readDataCache,
  resetDataCache,
} from "remix-cloudflare-cache/data";
import {
  cachedFetchWithMeta,
  createCachedApiClient,
  resetFetchCache,
} from "remix-cloudflare-cache/fetch";
import {
  createMockCacheApi,
  createMockR2Bucket,
  createWaitUntilCollector,
} from "remix-cloudflare-cache/testing";
import { beforeEach, test } from "vite-plus/test";

import { useClock } from "./clock.ts";
import { createGate } from "./step1-gate.ts";

const url = "https://catalog.example/items";

beforeEach(() => {
  resetDataCache();
  resetFetchCache();
  resetTagManifest();
});

function tiers() {
  const l2 = createMockCacheApi();
  const r2 = createMockR2Bucket();
  const wait = createWaitUntilCollector();
  const context = {
    isolated: true,
    sharedCache: l2.cache,
    r2: r2.bucket,
    execCtx: wait.ctx,
  };
  return { l2, r2, wait, context };
}

test("default keys distinguish structured values; unsupported inputs skip shared storage", async () => {
  let calls = 0;
  const load = cachedLoader({ name: "sku" }, async (value: unknown) => ({
    value,
    n: ++calls,
  }));
  const inputs = [
    null,
    undefined,
    0,
    -0,
    NaN,
    1n,
    "1",
    new Map([[1, 2]]),
    new Map([[1, 3]]),
  ];
  for (const value of inputs)
    assert.deepEqual((await load(value)).value, value);
  assert.equal((await load(1n)).n, 6);
  assert.equal(calls, inputs.length);
  const cycle: unknown[] = [];
  cycle.push(cycle);
  const unsafe = cached(
    ["thing"],
    async (arg: unknown) => [arg, ++calls] as const,
    { revalidate: 60 }
  );
  for (const arg of [
    cycle,
    () => 1,
    new URL(url),
    Array(1),
    { [Symbol()]: true },
  ]) {
    assert.notEqual((await unsafe(arg))[1], (await unsafe(arg))[1]);
  }
  const a = cached(["one/two"], async () => 1, { revalidate: 10 });
  const b = cached(["one", "two"], async () => 2, { revalidate: 10 });
  assert.deepEqual([await a(), await b()], [1, 2]);
});

test("data, HTTP, and invalidation watermarks partition preview from production", async () => {
  const { context, wait } = tiers();
  const useEnv = <T>(cacheEnv: string, fn: () => T) =>
    runWithCacheContext(
      {
        ...context,
        config: {
          cacheEnv,
          dataVersion: "v".repeat(64),
          tagVersion: "t".repeat(64),
        },
      },
      fn
    );
  const load = (env: string) =>
    useEnv(env, async () => {
      const data = await readDataCache("sku", async () => env);
      const result = await cachedFetchWithMeta(url, {
        fetchImpl: async () => new Response(env),
      });
      return [data, await result.response.text(), buildR2DataKey("sku")];
    });
  const keys = new Set<string>();
  for (const env of ["production", "preview", "pr/eview", "预览"]) {
    const [data, body, key] = await load(env);
    assert.deepEqual([data, body], [env, env]);
    keys.add(key!);
    await wait.flush();
  }
  assert.equal(keys.size, 4);
  await useEnv("preview", () =>
    revalidateTag(["sku", "__proto__"], { mode: "purge" })
  );
  assert.equal(
    useEnv("preview", () => evaluateIsolateTagStateSync(["sku"], 1)),
    "expired"
  );
  assert.equal(
    useEnv("production", () => evaluateIsolateTagStateSync(["sku"], 1)),
    "fresh"
  );
  resetTagManifest();
  assert.equal(
    await useEnv("preview", () => evaluateTagState(["__proto__"], 1)),
    "expired"
  );
  assert.equal(
    await useEnv("production", () => evaluateTagState(["sku"], 1)),
    "fresh"
  );
});

test("alternating Worker tokens keep one fill per request, including consumable fetch bodies", async () => {
  const { context, wait, l2, r2 } = tiers();
  const a = {},
    b = {};
  const tokens = [a, b, a, b];
  let loads = 0;
  const values = await Promise.all(
    tokens.map((requestToken) =>
      runWithCacheContext({ ...context, requestToken }, () =>
        readDataCache("items", async () => ++loads)
      )
    )
  );
  assert.deepEqual(values, [1, 2, 1, 2]);
  await wait.flush();
  assert.deepEqual(
    [l2.stats.matches, l2.stats.puts, r2.stats.gets, r2.stats.puts],
    [2, 2, 2, 2]
  );
  const responses = await Promise.all(
    tokens.map((requestToken) =>
      runWithCacheContext({ ...context, requestToken }, async () => {
        const { response } = await cachedFetchWithMeta(url, {
          fetchImpl: async () => Response.json(++loads),
        });
        return response.json();
      })
    )
  );
  assert.deepEqual(responses, [3, 4, 3, 4]);
  await wait.flush();
  assert.deepEqual(
    [l2.stats.matches, l2.stats.puts, r2.stats.gets, r2.stats.puts],
    [4, 4, 4, 4]
  );
});

test("operation budget: 32 cold callers, 100 warm hits, on-demand refresh and disabled tiers", async () => {
  const { context, wait, l2, r2 } = tiers();
  let loads = 0;
  const get = () => readDataCache("hot", async () => ++loads);
  const cost = () => [
    loads,
    l2.stats.matches,
    l2.stats.puts,
    r2.stats.gets,
    r2.stats.puts,
    r2.stats.lists,
  ];
  await runWithCacheContext(context, () =>
    Promise.all(Array.from({ length: 32 }, get))
  );
  await wait.flush();
  assert.deepEqual(cost(), [1, 1, 1, 1, 1, 0]);
  for (let i = 0; i < 100; i++)
    assert.equal(await runWithCacheContext(context, get), 1);
  assert.deepEqual(cost(), [1, 1, 1, 1, 1, 0]);
  await runWithCacheContext({ ...context, isOnDemandRevalidate: true }, get);
  await wait.flush();
  assert.deepEqual(cost(), [2, 1, 2, 1, 2, 0]);
  await runWithCacheContext(context, async () => {
    const opts = { l2: false, storage: false, tags: ["local"] } as const;
    const local = () => readDataCache("local", async () => ++loads, opts);
    assert.equal(await local(), await local());
    const fetchImpl = async () => Response.json(++loads);
    await cachedFetchWithMeta(url, { ...opts, fetchImpl });
    assert.equal(
      (await cachedFetchWithMeta(url, { ...opts, fetchImpl })).cacheStatus,
      "HIT-L1"
    );
  });
  await wait.flush();
  assert.deepEqual(cost(), [4, 1, 2, 1, 2, 0]);
});

test("private and disabled loaders do not share values or freeze the enclosing render", async () => {
  const { context, l2, r2 } = tiers();
  let calls = 0;
  const get = cachedLoader(
    { name: "me", scope: "private" },
    async () => ++calls
  );
  const disabled = cachedLoader(
    { name: "off", scope: "private", enabled: false },
    async () => ++calls
  );
  await runWithCacheContext(context, async () => {
    assert.equal(await get(), await get());
    assert.ok(isNoStore());
    assert.notEqual(await disabled(), await disabled());
  });
  assert.equal(await runWithCacheContext(context, get), 4);
  assert.deepEqual(
    [l2.stats.matches, l2.stats.puts, r2.stats.gets, r2.stats.puts],
    [0, 0, 0, 0]
  );
});

test("cached persists data through custom adapters once, and bubbles the remaining lifetime from L2 and L3", async () => {
  const advance = useClock();
  const { context, l2, r2, wait } = tiers();
  let calls = 0;
  const price = cached(["price"], async () => ({ n: ++calls, cents: 900n }), {
    l2: l2.cache,
    storage: r2.bucket,
    revalidate: 60,
    swr: 60,
  });
  await runWithCacheContext({ execCtx: wait.ctx }, price);
  await wait.flush();
  assert.deepEqual([l2.stats.puts, r2.stats.puts], [1, 1]);
  for (const age of [10, 20]) {
    resetDataCache();
    if (age === 20) l2.clear();
    advance(10_000);
    await runWithCacheContext(context, async () => {
      assert.deepEqual(await price(), { n: 1, cents: 900n });
      assert.equal(getEffectiveCacheLife()?.revalidate, 60 - age);
    });
    await wait.flush();
  }
  assert.equal(calls, 1);
});

test("independent adapters isolate L1, flights and tag markers, including prefix wrappers", async () => {
  const { r2, wait } = tiers();
  const store = (prefix: string) => createR2CacheStorage(r2.bucket, { prefix });
  const token = {};
  let calls = 0;
  const get = (prefix: string) =>
    runWithCacheContext(
      {
        isolated: true,
        requestToken: token,
        execCtx: wait.ctx,
        r2: store(prefix),
        sharedCache: false,
      },
      async () => {
        const data = await readDataCache("thing", async () => {
          calls++;
          return prefix;
        });
        const http = await cachedFetchWithMeta(url, {
          fetchImpl: async () => {
            calls++;
            return new Response(prefix);
          },
        });
        return [data, await http.response.text()];
      }
    );
  assert.deepEqual(await Promise.all([get("a"), get("b")]), [
    ["a", "a"],
    ["b", "b"],
  ]);
  await wait.flush();
  const gets = r2.stats.gets;
  assert.deepEqual(await get("a"), ["a", "a"]);
  assert.deepEqual(await get("b"), ["b", "b"]);
  assert.equal(calls, 4);
  assert.equal(r2.stats.gets, gets);
  await revalidateTag("thing", { store: store("a"), mode: "purge" });
  for (const useSnapshot of [true, false]) {
    const check = (prefix: string) =>
      evaluateTagState(["thing"], 1, {
        store: store(prefix),
        useSnapshot,
        snapshotTtlMs: 0,
      });
    assert.equal(await check("b"), "fresh");
    assert.equal(await check("a"), "expired");
  }
});

test("a cold isolate can refill a dynamically tagged entry in the same millisecond as a durable purge", async () => {
  useClock();
  const { context, wait, r2 } = tiers();
  let calls = 0;
  const get = () =>
    runWithCacheContext(context, () =>
      readDataCache("catalog", async () => {
        cacheTag("dynamic");
        return ++calls;
      })
    );
  assert.equal(await get(), 1);
  await wait.flush();
  await revalidateTag("dynamic", { store: r2.bucket, mode: "purge" });
  resetTagManifest();
  resetDataCache();
  assert.equal(await get(), 2);
  await wait.flush();
  resetDataCache();
  resetTagManifest();
  assert.equal(await get(), 2);
});

test("a failed snapshot update cannot hide newer per-tag purges, including after rebuilding", async () => {
  const advance = useClock();
  const { bucket } = createMockR2Bucket();
  let fail = false;
  const store = {
    ...bucket,
    async put(...args: Parameters<typeof bucket.put>) {
      if (fail && args[0].includes("/_snapshot/")) throw Error("rate limited");
      return bucket.put(...args);
    },
  };
  await revalidateTag("first", { store, mode: "purge" });
  advance(100);
  fail = true;
  await revalidateTag("second", { store, mode: "purge" });
  resetTagManifest();
  assert.equal(
    await evaluateTagState(["second"], 1_000_050, { store }),
    "expired"
  );
  fail = false;
  await revalidateTag("third", { store, mode: "purge" });
  resetTagManifest();
  assert.equal(
    await evaluateTagState(["second"], 1_000_050, { store }),
    "expired"
  );
});

test("one request can require different freshness policies for the same data key", async () => {
  const advance = useClock();
  const { context, wait } = tiers();
  let calls = 0;
  const read = (ttlMs: number) =>
    readDataCache("catalog", async () => ++calls, { ttlMs, l1: false });
  assert.equal(await runWithCacheContext(context, () => read(60000)), 1);
  await wait.flush();
  advance(5000);
  assert.deepEqual(
    await runWithCacheContext(context, () =>
      Promise.all([read(60000), read(1000)])
    ),
    [1, 2]
  );
  await wait.flush();
});

test("a nested shorter life does not get replaced by its outer loader's hour-long policy", async () => {
  const advance = useClock();
  const { context, wait } = tiers();
  let calls = 0;
  const child = cached(["child"], async () => ++calls, {
    revalidate: 1,
    tags: ["stock"],
  });
  const parent = cachedLoader({ name: "parent", life: "hours" }, child);
  const get = () =>
    runWithCacheContext(context, async () => {
      const value = await parent();
      assert.equal(getEffectiveCacheLife()?.revalidate, 1);
      assert.deepEqual(getCollectedTags(), ["stock"]);
      return value;
    });
  assert.equal(await get(), 1);
  await wait.flush();
  advance(2000);
  assert.equal(await get(), 2);
  await wait.flush();
});

test("HTTP binary bodies and Unicode tags round-trip through both shared tiers without base64 growth", async () => {
  const { context, wait, r2, l2 } = tiers();
  const bytes = new Uint8Array(65536).map((_, i) => i % 256);
  let calls = 0;
  const get = (tags: string[] = []) =>
    runWithCacheContext(context, async () => {
      const result = await cachedFetchWithMeta(url, {
        tags,
        tagManifest: false,
        maxResponseBytes: bytes.length,
        fetchImpl: async () => {
          calls++;
          return new Response(bytes);
        },
      });
      assert.deepEqual(
        new Uint8Array(await result.response.arrayBuffer()),
        bytes
      );
      assert.deepEqual(getCollectedTags(), ["纸张:🧵"]);
      return result.cacheStatus;
    });
  assert.equal(await get(["纸张:🧵"]), "MISS");
  await wait.flush();
  const [object] = r2.store.values();
  assert.ok(object && object.bytes.length < bytes.length + 512);
  resetFetchCache();
  assert.equal(await get(), "HIT-L2");
  l2.clear();
  resetFetchCache();
  assert.equal(await get(), "HIT-L3");
  await wait.flush();
  assert.deepEqual([calls, r2.stats.gets, r2.stats.puts], [1, 2, 1]);
});

test("collected Unicode tags survive response headers, cold PoP hits and edge purges", async () => {
  const { context, wait, l2 } = tiers();
  const outer = remixCache({ sharedCache: l2.cache, l1: false });
  const route = cache({ ttl: 60 });
  const tags = ["stock", "纸张:🧵", "size:S,M", "~rc:literal"];
  let renders = 0;
  const get = () =>
    runWithCacheContext(context, async () => {
      const ctx = { request: new Request(url) };
      const res = await outer(ctx, () =>
        route(ctx, () => {
          cacheTag(...tags);
          return new Response(String(++renders));
        })
      );
      const wire = res.headers.get("cache-tag");
      assert.ok(wire && /^[\x21-\x7e]+$/.test(wire));
      assert.deepEqual(parseCsvTags(wire), [
        "_rt:path:https%3A%2F%2Fcatalog.example:/items",
        ...tags,
      ]);
      const body = await res.text();
      await wait.flush();
      return { body, wire, status: res.headers.get("x-remix-cache") };
    });
  const { wire } = await get();
  assert.deepEqual(await get(), { body: "1", wire, status: "L2-HIT" });
  const purged: string[] = [];
  await runWithCacheContext(context, () =>
    revalidateTag("纸张:🧵", {
      mode: "purge",
      awaitEdge: true,
      edgeInvalidators: {
        api: { purge: async ({ tags }) => purged.push(...(tags ?? [])) },
      },
    })
  );
  assert.deepEqual(purged, [wire.split(",")[2]]);
  assert.deepEqual(await get(), { body: "2", wire, status: "MISS" });
});

test("custom HTTP tag stores use their own purges even with an ambient bucket", async () => {
  const { context, wait, r2 } = tiers();
  const manifest = createMockR2Bucket();
  let calls = 0;
  const read = () =>
    runWithCacheContext(context, async () => {
      const result = await cachedFetchWithMeta(url, {
        tags: ["stock"],
        tagManifest: manifest.bucket,
        fetchImpl: async () => Response.json(++calls),
      });
      return result.response.json();
    });
  assert.equal(await read(), 1);
  await wait.flush();
  await revalidateTag("stock", { mode: "purge", store: r2.bucket });
  assert.equal(await read(), 1);
  await revalidateTag("stock", { mode: "purge", store: manifest.bucket });
  assert.equal(await read(), 2);
  await wait.flush();
  assert.equal(await read(), 2);
});

test("a PoP-only client obeys tighter TTLs and purges without touching ambient R2", async () => {
  const advance = useClock();
  const { context, wait, r2, l2 } = tiers();
  let calls = 0;
  const client = createCachedApiClient({
    baseUrl: "https://catalog.example",
    strategy: "workers-cache-api",
    fetchImpl: async () => new Response(String(++calls)),
  });
  const get = async (ttlSec: number, tags?: string[]) => {
    const result = await runWithCacheContext(context, async () => {
      const res = await client.fetchWithMeta("/items", { ttlSec, tags });
      assert.equal(res.response.headers.has("x-rc-fetch-meta"), false);
      return [await res.response.text(), res.cacheStatus, getCollectedTags()];
    });
    await wait.flush();
    return result;
  };
  assert.deepEqual(await get(60, ["catalog"]), ["1", "MISS", ["catalog"]]);
  for (const entry of l2.entries.values())
    entry.headers = entry.headers.filter(([name]) => name !== "cache-tag");
  advance(5000);
  assert.deepEqual(await get(60), ["1", "HIT-L2", ["catalog"]]);
  assert.deepEqual(await get(2, ["stock"]), ["2", "MISS", ["stock"]]);
  await revalidateTag("stock", { mode: "purge", store: false });
  assert.deepEqual(await get(60), ["3", "MISS", []]);
  assert.deepEqual(
    [l2.stats.matches, l2.stats.puts, r2.stats.gets, r2.stats.puts],
    [4, 3, 0, 0]
  );
});

test("Cache API read-through enforces caller and stored deadlines without native expiry", async () => {
  const advance = useClock();
  const { l2 } = tiers();
  const store = createWorkersCacheApiStore({ cache: l2.cache });
  let calls = 0;
  const get = (maxAgeSec: number) =>
    store.matchOrFetch(
      "item",
      async () => new Response(String(++calls), { headers: { age: "2" } }),
      { maxAgeSec, waitUntil: false }
    );
  assert.equal((await get(60)).hit, false);
  advance(1000);
  const hit = await get(4);
  assert.equal(hit.hit, true);
  assert.equal(hit.response.headers.get("age"), "3");
  assert.equal(hit.response.headers.has("x-rc-cache-api-at"), false);
  assert.equal((await get(3)).hit, false);
  advance(1000);
  assert.equal((await get(60)).hit, false);
  const matches = l2.stats.matches;
  assert.equal((await get(0)).hit, false);
  assert.equal(l2.stats.matches, matches);
  assert.equal(calls, 4);
});

test("API clients keep their default headers on the configured origin", async () => {
  let calls = 0;
  const client = createCachedApiClient({
    baseUrl: "https://catalog.example/v1",
    headers: { authorization: "Bearer token" },
    fetchImpl: async () => new Response(String(++calls)),
  });
  await assert.rejects(
    async () => client.fetch("https://other.example/items"),
    /base origin/
  );
  assert.equal(await (await client.fetch(url)).text(), "1");
});

test("declarative responses respect no-store and shorter data lifetimes even with prefilled CDN headers", () => {
  const headers = { "cloudflare-cdn-cache-control": "max-age=3600" };
  runWithCacheContext({}, () => {
    cacheLife({ revalidate: 5, expire: 8 });
    const result = jsonResponse(
      {},
      { headers, browserMaxAgeSec: 300, life: "hours" }
    );
    assert.equal(result.headers.get("cache-control"), "public, max-age=5");
    assert.equal(
      result.headers.get("cdn-cache-control"),
      "public, max-age=5, stale-while-revalidate=3"
    );
    assert.equal(result.headers.get("cloudflare-cdn-cache-control"), null);
    noStore();
    assert.deepEqual(
      buildCloudflareCacheHeaders({ propagateCacheLife: false, life: "hours" }),
      { "cache-control": "private, no-store" }
    );
  });
  for (const [name, value] of [
    ["cache-control", "no-store"],
    ["set-cookie", "uid=alice"],
    ["vary", "*"],
  ]) {
    const response = jsonResponse(
      {},
      { headers: { ...headers, [name]: value }, life: "hours" }
    );
    assert.equal(response.headers.get("cache-control"), "private, no-store");
    assert.equal(response.headers.get("cloudflare-cdn-cache-control"), null);
    assert.equal(response.headers.get("cdn-cache-control"), null);
  }
});

for (const strategy of ["tiered", "workers-cache-api"] as const) {
  test(`${strategy}: a one-second remaining upstream lifetime survives a cold-isolate read`, async () => {
    const advance = useClock();
    const { context, wait } = tiers();
    let calls = 0;
    const get = () =>
      runWithCacheContext(context, () =>
        cachedFetchWithMeta(url, {
          strategy,
          ttlSec: 60,
          fetchImpl: async () =>
            new Response(String(++calls), { headers: { age: "59" } }),
        })
      );
    assert.equal((await get()).ageSec, 59);
    await wait.flush();
    resetFetchCache();
    assert.equal((await get()).cacheStatus, "HIT-L2");
    advance(1000);
    assert.equal(await (await get()).response.text(), "2");
    await wait.flush();
  });
}

test("two service bindings sharing a relative path need distinct origins for caller-side reuse", async () => {
  const { context, wait, l2, r2 } = tiers();
  let calls = 0;
  const service = (name: string, origin?: string) =>
    createServiceBindingClient(
      {
        fetch: async () => {
          calls++;
          return new Response(name);
        },
      },
      { mode: "caller-tiered", origin }
    );
  const read = (clients: ReturnType<typeof service>[]) =>
    runWithCacheContext(context, () =>
      Promise.all(
        clients.map(async (client) => (await client.fetch("/recent")).text())
      )
    );
  assert.deepEqual(await read([service("a"), service("b")]), ["a", "b"]);
  await wait.flush();
  assert.deepEqual([l2.stats.matches, r2.stats.gets], [0, 0]);
  const clients = [
    service("a", "https://a.internal"),
    service("b", "https://b.internal"),
  ];
  assert.deepEqual(await read(clients), ["a", "b"]);
  await wait.flush();
  assert.deepEqual(await read(clients), ["a", "b"]);
  assert.equal(calls, 4);
});

test("gateway URL purges fence slow fills and release later callers into a new flight", async () => {
  const controller = createIsolateCacheController(true)!;
  const request = new Request(url);
  const invalidators = controller.wrapEdgeInvalidators({
    api: { purge: async () => {} },
  });
  const gate = createGate();
  let calls = 0;
  const read = async () =>
    (
      await controller.execute({
        incomingRequest: request,
        outboundRequest: request,
        laneKind: "api",
        requestUrl: new URL(url),
        enrichedProps: {},
        edgeCacheKey: url,
        isPrivateOutward: false,
        invokeUpstream: async () => {
          const version = ++calls;
          if (version === 1) await gate.promise;
          return new Response(String(version), {
            headers: { "cache-control": "public, max-age=60" },
          });
        },
      })
    ).text();
  const first = read();
  await invalidators.api!.purge!({ urls: [url] });
  const second = read();
  gate.resolve();
  assert.deepEqual(await Promise.all([first, second]), ["1", "2"]);
  assert.equal(await read(), "2");
  assert.equal(calls, 2);
});

test("public rules bypass unknown session cookies; a cookie override cannot admit authorization headers", () => {
  const rule = { name: "catalog", match: "/items", kind: "api" } as const;
  const strict = defineCacheRules([rule]);
  const anonymous = defineCacheRules([rule], {
    isAuthenticatedRequest: (request) =>
      request.headers.get("cookie") !== "lang=en",
  });
  const scope = (rules: typeof strict, headers: Record<string, string>) =>
    rules.evaluate(new Request(url, { headers }), {}, {}).scope;
  assert.equal(scope(strict, {}), "public");
  assert.equal(scope(strict, { cookie: "custom_sid=1" }), "private");
  assert.equal(scope(anonymous, { cookie: "lang=en" }), "public");
  for (const name of [
    "authorization",
    "proxy-authorization",
    "cf-access-jwt-assertion",
  ]) {
    const headers = { cookie: "lang=en", [name]: "test" };
    assert.equal(scope(strict, headers), "private");
    assert.equal(scope(anonymous, headers), "private");
  }
});

test("public-ignore-auth forwards only anonymous requests to both shared gateway lanes", async () => {
  const rules = defineCacheRules([
    {
      name: "items",
      match: "/items",
      kind: "api",
      scope: "public-ignore-auth",
    },
    { name: "home", match: "/", kind: "html", scope: "public-ignore-auth" },
  ]);
  const origin = async (request: Request) =>
    new Response(JSON.stringify([...request.headers.keys()]));
  const gateway = createCloudflareRemixGateway({
    classify: (req) => rules.toGatewayDecision(rules.evaluate(req, {}, {})),
    fallbackApi: origin,
    fallbackHtml: origin,
    handlePrivate: async () => new Response("unexpected bypass"),
  });
  for (const path of ["/items", "/"]) {
    const res = await gateway(
      new Request(new URL(path, url), {
        headers: {
          cookie: "sid=1",
          authorization: "test",
          "cf-access-jwt-assertion": "test",
          "proxy-authorization": "test",
          accept: "text/plain",
        },
      }),
      {},
      tiers().wait.ctx
    );
    assert.deepEqual(await res.json(), ["accept"]);
  }
});

test("public route credentials cannot populate a shared shell or receive a warm hit by default", async () => {
  const { wait, l2 } = tiers();
  const outer = remixCache({ sharedCache: l2.cache, ctx: wait.ctx });
  const route = cache({ ttl: 60 });
  const shell = cache({ ttl: 60, allowPublicCookies: true });
  const read = async (headers: Record<string, string>, handler = route) => {
    const ctx = { request: new Request(url, { headers }) };
    const response = await outer(ctx, () =>
      handler(
        ctx,
        () =>
          new Response(
            handler === shell ? "anonymous" : (headers.cookie ?? "anonymous"),
            {
              headers: { "cdn-cache-control": "public, max-age=3600" },
            }
          )
      )
    );
    const body = await response.text();
    await wait.flush();
    if (response.headers.get("x-remix-cache") === "BYPASS") {
      assert.equal(response.headers.get("cache-control"), "private, no-store");
      assert.equal(response.headers.has("cdn-cache-control"), false);
    }
    return [body, response.headers.get("x-remix-cache")];
  };
  assert.deepEqual(await read({ cookie: "sid=a" }), ["sid=a", "BYPASS"]);
  assert.deepEqual(await read({}), ["anonymous", "MISS"]);
  assert.deepEqual(await read({ cookie: "sid=b" }), ["sid=b", "BYPASS"]);
  assert.deepEqual(await read({ cookie: "sid=c" }, shell), [
    "anonymous",
    "L1-HIT",
  ]);
  for (const name of [
    "authorization",
    "proxy-authorization",
    "cf-access-jwt-assertion",
  ]) {
    assert.deepEqual(await read({ [name]: "token" }, shell), [
      "anonymous",
      "BYPASS",
    ]);
  }
  assert.deepEqual([l2.stats.matches, l2.stats.puts], [1, 1]);
});

test("private route, data and gateway caches respect independent scope epochs and channels", async () => {
  const { context, wait, l2 } = tiers();
  const outer = remixCache({ sharedCache: l2.cache });
  const rejected = remixCache({
    sharedCache: l2.cache,
    resolveUserEpoch: () => null,
  });
  const route = cache({ scope: "private", ttl: 60 });
  let renders = 0,
    loads = 0,
    gatewayCalls = 0;
  const load = cached(["profile"], async () => ++loads, {
    scope: "private",
    revalidate: 60,
  });
  const scope = (epoch: string, channel: string) => ({
    scope: "user" as const,
    id: "alice",
    scopeKey: "stable",
    epoch,
    channel,
  });
  const gateway = createCloudflareRemixGateway({
    isolateCache: true,
    classify: (request, verifiedScope: ReturnType<typeof scope>) => ({
      kind: "api",
      cacheKey: request.url,
      props: {},
      verifiedScope,
    }),
    fallbackApi: async () =>
      new Response(String(++gatewayCalls), {
        headers: { "cache-control": "public, max-age=60" },
      }),
    fallbackHtml: async () => assert.fail("unexpected HTML"),
    handlePrivate: async () => assert.fail("unexpected private route"),
  });
  const read = (epoch: string, channel: string, middleware = outer) => {
    const verifiedScope = scope(epoch, channel);
    return runWithCacheContext({ ...context, verifiedScope }, async () => {
      const ctx = { request: new Request(url) };
      const res = await middleware(ctx, () =>
        route(ctx, () => new Response(String(++renders)))
      );
      const body = await res.text();
      const data = await load();
      const remote = await gateway(ctx.request, verifiedScope, wait.ctx);
      await wait.flush();
      return [body, data, await remote.text()];
    });
  };
  assert.deepEqual(await read("1", "billing"), ["1", 1, "1"]);
  assert.deepEqual(await read("1", "billing"), ["1", 1, "1"]);
  assert.deepEqual(await read("2", "billing"), ["2", 2, "2"]);
  assert.deepEqual(await read("2", "profile"), ["3", 3, "3"]);
  assert.deepEqual(await read("2", "profile", rejected), ["4", 3, "3"]);
});

test("gateway followers and warm hits cannot reuse responses for a different Vary header", async () => {
  const { wait } = tiers();
  let calls = 0;
  const origin = async (request: Request) => {
    calls++;
    const field =
      new URL(request.url).pathname === "/items"
        ? "Accept-Language"
        : "X-Store";
    return new Response(request.headers.get(field), {
      headers: { vary: field, "cache-control": "public, max-age=60" },
    });
  };
  const gateway = createCloudflareRemixGateway({
    isolateCache: true,
    classify: (request) => ({ kind: "api", cacheKey: request.url, props: {} }),
    fallbackApi: origin,
    fallbackHtml: origin,
    handlePrivate: origin,
  });
  for (const path of ["/items", "/other"]) {
    const get = async (lang: string) =>
      (
        await gateway(
          new Request(new URL(path, url), {
            headers: {
              "accept-language": path === "/items" ? lang : "en",
              "x-store": lang,
            },
          }),
          {},
          wait.ctx
        )
      ).text();
    assert.deepEqual(await Promise.all([get("en"), get("fr")]), ["en", "fr"]);
    assert.equal(await get("en"), "en");
  }
  assert.equal(calls, 5);
});

for (const method of ["tag", "key"]) {
  test(`purging a ${method} during a slow fill prevents the old result overwriting a newer fill`, async () => {
    const { context, wait, r2 } = tiers();
    let start!: () => void;
    let finish!: (value: string) => void;
    const started = new Promise<void>((resolve) => {
      start = resolve;
    });
    const slow = new Promise<string>((resolve) => {
      finish = resolve;
    });
    const opts = { tags: ["catalog"] };
    const old = runWithCacheContext(context, () =>
      readDataCache(
        "item",
        () => {
          start();
          return slow;
        },
        opts
      )
    );
    await started;
    await runWithCacheContext(context, async () => {
      if (method === "key") await invalidateDataKeys(["item"]);
      else await revalidateTag("catalog", { mode: "purge" });
      await readDataCache("item", async () => "new", opts);
    });
    await wait.flush();
    const writes = r2.stats.puts;
    finish("old");
    assert.equal(await old, "old");
    await wait.flush();
    assert.equal(r2.stats.puts, writes);
    assert.equal(
      await runWithCacheContext(context, () =>
        readDataCache("item", async () => "miss", opts)
      ),
      "new"
    );
  });
}

test("mutations, credentials, range and conditional requests bypass storage and dedupe", async () => {
  const { context, l2, r2 } = tiers();
  let calls = 0;
  const fetchImpl = async () => Response.json(++calls);
  const requests: RequestInit[] = [
    { method: "POST" },
    { method: "PATCH" },
    { method: "DELETE" },
    { method: "PUT" },
    { credentials: "include" },
    { cache: "no-store" },
    { cache: "reload" },
    ...["cookie", "authorization", "range", "if-none-match"].map((name) => ({
      headers: { [name]: "x" },
    })),
  ];
  for (const opts of requests) {
    await runWithCacheContext(context, async () => {
      const get = () =>
        cachedFetchWithMeta(url, { ...opts, key: "same", fetchImpl });
      const [a, b] = await Promise.all([get(), get()]);
      assert.equal(a.cacheStatus, "BYPASS");
      assert.notEqual(await a.response.json(), await b.response.json());
      assert.ok(isNoStore());
    });
  }
  assert.deepEqual(
    [l2.stats.matches, l2.stats.puts, r2.stats.gets, r2.stats.puts],
    [0, 0, 0, 0]
  );
});

test("a concurrent unkeyed Vary miss cannot share one caller's payload with another", async () => {
  await runWithCacheContext({}, async () => {
    const get = async (tenant: string) => {
      const result = await cachedFetchWithMeta(url, {
        headers: { "x-tenant": tenant },
        fetchImpl: async () =>
          new Response(tenant, { headers: { vary: "X-Tenant" } }),
      });
      assert.equal(result.cacheStatus, "BYPASS");
      return result.response.text();
    };
    assert.deepEqual(await Promise.all([get("left"), get("right")]), [
      "left",
      "right",
    ]);
  });
});

test("HEAD stays bodyless across cold, memory and durable hits", async () => {
  const { context, wait, l2 } = tiers();
  const get = () =>
    runWithCacheContext(context, () =>
      cachedFetchWithMeta(new Request(url, { method: "HEAD" }), {
        fetchImpl: async () => new Response(null),
      })
    );
  assert.equal((await get()).response.body, null);
  await wait.flush();
  assert.equal((await get()).response.body, null);
  resetFetchCache();
  l2.clear();
  const durable = await get();
  assert.equal(durable.cacheStatus, "HIT-L3");
  assert.equal(durable.response.body, null);
  await wait.flush();
});

test("private, unkeyed Vary, wildcard, partial and cookie responses never enter shared tiers", async () => {
  const { context, l2, r2, wait } = tiers();
  const cases: ResponseInit[] = [
    { status: 206 },
    { headers: { "cache-control": "private" } },
    { headers: { "cdn-cache-control": "no-store" } },
    { headers: { "cache-control": "no-cache" } },
    { headers: { "set-cookie": "personal=1" } },
    { headers: { vary: "X-Tenant" } },
    { headers: { vary: "accept, *" } },
  ];
  for (const strategy of ["tiered", "workers-cache-api"] as const) {
    for (const init of cases) {
      await runWithCacheContext(context, async () => {
        const result = await cachedFetchWithMeta(url, {
          key: "fixed",
          strategy,
          cacheableStatuses: [200, 206],
          fetchImpl: async () => new Response("sensitive", init),
        });
        assert.equal(result.cacheStatus, "BYPASS");
        assert.equal(await result.response.text(), "sensitive");
        assert.ok(isNoStore());
      });
    }
  }
  await wait.flush();
  assert.deepEqual([l2.stats.puts, r2.stats.puts], [0, 0]);
});

test("HTTP hits keep variant boundaries, bodyless status codes and remaining life", async () => {
  const advance = useClock();
  const get = (lang: string) =>
    cachedFetchWithMeta(url, {
      key: "catalog",
      headers: { "accept-language": lang },
      life: "minutes",
      cacheableStatuses: [204],
      fetchImpl: async () =>
        new Response(null, {
          status: 204,
          headers: { vary: "Accept-Language" },
        }),
    });
  assert.equal((await get("en")).cacheStatus, "MISS");
  assert.equal((await get("fr")).cacheStatus, "MISS");
  advance(17_000);
  await runWithCacheContext({}, async () => {
    const result = await get("en");
    assert.equal(result.cacheStatus, "HIT-L1");
    assert.equal(result.response.body, null);
    assert.equal(getEffectiveCacheLife()?.revalidate, 43);
  });
});

test("direct Cache API writes cannot turn a revalidate-only response into a warm hit", async () => {
  const { l2 } = tiers();
  const store = createWorkersCacheApiStore({ cache: l2.cache });
  assert.equal(
    await store.put("items", jsonResponse({ v: 1 }), {
      maxAgeSec: 60,
      waitUntil: false,
    }),
    false
  );
  assert.equal(await store.match("items"), null);
});

for (const strategy of ["workers-cache-api", "tiered"] as const) {
  test(`${strategy} respects aged origin deadlines across cold reads and errors`, async () => {
    const advance = useClock();
    const { context, wait, l2 } = tiers();
    let calls = 0;
    const get = () =>
      runWithCacheContext(context, async () => {
        const result = await cachedFetchWithMeta(url, {
          strategy,
          life: { revalidate: 60, expire: 120 },
          fetchImpl: async () =>
            ++calls === 1
              ? new Response("first", {
                  headers: {
                    age: "2",
                    "cache-control":
                      'max-age=90, S-MaxAge = "4", must-revalidate',
                  },
                })
              : new Response("unavailable", { status: 503 }),
        });
        await wait.flush();
        return [
          await result.response.text(),
          getEffectiveCacheLife()?.revalidate,
        ];
      });
    assert.deepEqual(await get(), ["first", 2]);
    advance(1000);
    resetFetchCache();
    if (strategy === "tiered") l2.clear();
    assert.deepEqual(await get(), ["first", 1]);
    advance(1000);
    assert.equal((await get())[0], "unavailable");
    assert.equal(calls, 2);
  });

  test(`${strategy} refuses zero-age responses and honors explicit request revalidation`, async () => {
    const { context, wait } = tiers();
    let calls = 0;
    const get = (headers?: HeadersInit) =>
      runWithCacheContext(context, async () => {
        const result = await cachedFetchWithMeta(url, {
          strategy,
          headers,
          fetchImpl: async () =>
            new Response(String(++calls), {
              headers: {
                "cache-control": calls === 1 ? "public, max-age=0" : "public",
              },
            }),
        });
        await wait.flush();
        return await result.response.text();
      });
    assert.equal(await get(), "1");
    assert.equal(await get(), "2");
    assert.equal(await get({ "cache-control": "max-age=0" }), "3");
    assert.equal(await get({ pragma: "no-cache" }), "4");
    assert.equal(await get(), "2");
  });
}

test("tiered HTTP uses the shortest stored, payload and caller lifetime, including after cold starts", async () => {
  const advance = useClock();
  const { context, wait, l2 } = tiers();
  let calls = 0;
  const get = (ttl: number, dynamic: boolean) =>
    runWithCacheContext(context, async () => {
      const res = await cachedFetchWithMeta(url, {
        life: { revalidate: ttl, expire: ttl },
        decidePolicy: dynamic
          ? async (response) => ({
              revalidate: 600,
              tags: [`item:${await response.text()}`],
            })
          : undefined,
        fetchImpl: async () => new Response(String(++calls)),
      });
      await wait.flush();
      return [
        res.cacheStatus,
        await res.response.text(),
        getEffectiveCacheLife()?.revalidate,
        getCollectedTags(),
      ];
    });
  assert.deepEqual(await get(2, false), ["MISS", "1", 2, []]);
  assert.deepEqual(await get(10, true), ["MISS", "2", 10, ["item:2"]]);
  advance(1000);
  assert.deepEqual(await get(60, false), ["HIT-L1", "1", 1, []]);
  resetFetchCache();
  assert.deepEqual(await get(60, true), ["HIT-L2", "2", 9, ["item:2"]]);
  resetFetchCache();
  l2.clear();
  assert.deepEqual(await get(60, false), ["HIT-L3", "1", 1, []]);
  advance(2000);
  assert.deepEqual(await get(60, false), ["MISS", "3", 60, []]);
  assert.deepEqual(await get(2, true), ["MISS", "4", 2, ["item:4"]]);
});

test("HTTP response limits apply before payload callbacks, without losing the caller's stream", async () => {
  const { context, wait, r2, l2 } = tiers();
  let decisions = 0;
  const read = () =>
    runWithCacheContext(context, async () => {
      const result = await cachedFetchWithMeta(url, {
        maxResponseBytes: 2,
        decidePolicy: () => {
          decisions++;
          return { revalidate: 60 };
        },
        fetchImpl: async () => new Response("oversized"),
      });
      assert.equal(result.cacheStatus, "BYPASS");
      assert.ok(isNoStore());
      assert.equal(await result.response.text(), "oversized");
    });
  await read();
  await wait.flush();
  assert.deepEqual([decisions, l2.stats.puts, r2.stats.puts], [0, 0, 0]);
});

test("a personalized SWR refresh cannot poison a public result", async () => {
  const advance = useClock();
  const { context, wait, l2, r2 } = tiers();
  let calls = 0;
  const get = () =>
    runWithCacheContext(context, () =>
      cachedFetchWithMeta(url, {
        life: "seconds",
        fetchImpl: async () =>
          ++calls === 1
            ? new Response("public")
            : new Response("personal", { headers: { "set-cookie": "user=1" } }),
      })
    );
  await get();
  await wait.flush();
  advance(1500);
  assert.equal((await get()).cacheStatus, "STALE");
  await wait.flush();
  assert.equal(await (await get()).response.text(), "public");
  await wait.flush();
  assert.equal(calls, 3);
  assert.deepEqual([l2.stats.puts, r2.stats.puts], [1, 1]);
});

test("sibling renders observe the same stored tags, remaining life, and dynamic HTTP policy", async () => {
  const advance = useClock();
  const { context, wait, l2 } = tiers();
  const token = {};
  const siblings = <T>(read: () => Promise<T>) =>
    Promise.all(
      [0, 1].map(() =>
        runWithCacheContext({ ...context, requestToken: token }, async () => {
          const value = await read();
          return [
            value,
            getCollectedTags(),
            getEffectiveCacheLife()?.revalidate,
            getCollectedScope(),
            isNoStore(),
          ];
        })
      )
    );
  await runWithCacheContext(context, () =>
    readDataCache("old", async () => "hit", {
      tags: ["stock"],
      life: "minutes",
    })
  );
  await wait.flush();
  resetDataCache();
  advance(10_000);
  const matches = l2.stats.matches;
  const data = await siblings(() =>
    readDataCache("old", async () => "miss", { life: "minutes" })
  );
  assert.equal(l2.stats.matches, matches + 1);
  assert.deepEqual(
    data,
    Array(2).fill(["hit", ["stock"], 50, "public", false])
  );
  let calls = 0;
  for (const scope of ["public", "private", "skip"] as const) {
    const decidePolicy = () =>
      scope === "skip" ? scope : { scope, revalidate: 42, tags: ["item"] };
    const results = await siblings(async () => {
      const { response } = await cachedFetchWithMeta(url, {
        key: scope,
        decidePolicy,
        fetchImpl: async () => Response.json(++calls),
      });
      return response.json();
    });
    assert.deepEqual(
      results,
      Array(2).fill(
        scope === "skip"
          ? [calls, [], undefined, "private", true]
          : [calls, ["item"], 42, scope, false]
      )
    );
  }
  await wait.flush();
  assert.equal(calls, 3);
});

for (const kind of ["loader", "cached"] as const) {
  test(`${kind}: a nested noStore prevents persistence and reaches both waiting renders`, async () => {
    const { context, wait, r2, l2 } = tiers();
    const requestToken = {};
    let calls = 0;
    const origin = async () => {
      cacheTag("session");
      cacheLife("seconds");
      noStore();
      return ++calls;
    };
    const get =
      kind === "loader"
        ? cachedLoader({ name: "nested", life: "hours" }, origin)
        : cached(["nested"], origin, { revalidate: 3600 });
    const read = () =>
      runWithCacheContext({ ...context, requestToken }, async () => {
        const n = await get();
        assert.ok(isNoStore());
        assert.deepEqual(getCollectedTags(), ["session"]);
        assert.equal(getEffectiveCacheLife()?.revalidate, 1);
        return n;
      });
    assert.deepEqual(await Promise.all([read(), read()]), [1, 1]);
    assert.equal(await read(), 2);
    await wait.flush();
    assert.deepEqual([l2.stats.puts, r2.stats.puts], [0, 0]);
  });
}

test("deleting a key while an SWR refresh is loading fences its late write", async () => {
  const advance = useClock();
  const { context, wait, l2, r2 } = tiers();
  const started = createGate(),
    release = createGate();
  let calls = 0;
  const get = () =>
    runWithCacheContext(context, () =>
      readDataCache(
        "product",
        async () => {
          const n = ++calls;
          if (n === 2) {
            started.resolve();
            await release.promise;
          }
          return n;
        },
        { life: "seconds" }
      )
    );
  assert.equal(await get(), 1);
  await wait.flush();
  advance(2000);
  assert.equal(await get(), 1);
  await started.promise;
  await runWithCacheContext(context, () => invalidateDataKeys(["product"]));
  assert.equal(await get(), 3);
  release.resolve();
  await wait.flush();
  assert.equal(await get(), 3);
  assert.deepEqual([l2.stats.puts, r2.stats.puts], [2, 2]);
});

for (const kind of ["data", "cached", "fetch", "html", "api"] as const) {
  test(`${kind}: a purge during an origin failure disqualifies stale-if-error`, async () => {
    const advance = useClock();
    const { context, wait, r2 } = tiers();
    const started = createGate(),
      release = createGate();
    let fail = false;
    const load = async () => {
      if (!fail) return "old";
      started.resolve();
      await release.promise;
      throw Error("origin failed");
    };
    const tags = ["purge"];
    const getValue = cached(["item"], load, { revalidate: 1, tags });
    const render = async () =>
      new Response(await load(), { headers: { "content-type": "text/html" } });
    const options = {
      cacheKey: "item",
      tagsFor: () => tags,
      policyFor: () => ({
        freshSec: 1,
        staleSec: 0,
        staleIfErrorSec: 30,
        browser: "max-age=0",
      }),
    };
    const read = () =>
      runWithCacheContext(context, async () => {
        switch (kind) {
          case "data":
            return readDataCache("item", load, { ttlMs: 1000, tags });
          case "cached":
            return getValue();
          case "fetch":
            return (
              await cachedFetchWithMeta(url, {
                tags,
                ttlSec: 1,
                fetchImpl: render,
              })
            ).response.text();
          case "html":
            return (
              await serveHtmlWithStore(new Request(url), options, render)
            ).text();
          case "api":
            return (
              await serveApiWithStore(
                new Request(url),
                { ...options, mode: "edge-and-r2" },
                render
              )
            ).text();
        }
      });
    assert.equal(await read(), "old");
    await wait.flush();
    advance(2000);
    fail = true;
    const pending = read();
    await started.promise;
    await revalidateTag("purge", { mode: "purge", store: r2.bucket });
    release.resolve();
    await assert.rejects(pending, /origin failed/);
  });
}

for (const kind of ["html", "api"] as const) {
  test(`${kind}: nested freshness bounds browser and edge TTL on a miss and a durable hit`, async () => {
    const advance = useClock();
    const { context, wait } = tiers();
    let renders = 0;
    const get = async () => {
      const render = async () => {
        cacheLife({ revalidate: 5, expire: 5 });
        return new Response(String(++renders), {
          headers: {
            "content-type": "text/html",
            "cloudflare-cdn-cache-control": "max-age=3600",
          },
        });
      };
      const options = {
        cacheKey: "items",
        policyFor: () => ({
          freshSec: 60,
          staleSec: 30,
          staleIfErrorSec: 0,
          browser: "public, max-age=600",
        }),
      };
      const res = await runWithCacheContext(context, () =>
        kind === "html"
          ? serveHtmlWithStore(new Request(url), options, render)
          : serveApiWithStore(
              new Request(url),
              { ...options, mode: "edge-and-r2" },
              render
            )
      );
      await wait.flush();
      return res;
    };
    for (let i = 0; i < 2; i++) {
      const result = await get();
      assert.equal(result.headers.get("cache-control"), "public, max-age=5");
      assert.match(result.headers.get("cdn-cache-control") ?? "", /max-age=5,/);
      assert.equal(result.headers.has("cloudflare-cdn-cache-control"), false);
      assert.equal(await result.text(), "1");
    }
    advance(5000);
    assert.equal(await (await get()).text(), "2");
  });
  test(`${kind}: a public store bypasses direct requests carrying cookies before any lookup`, async () => {
    const { context, wait, r2 } = tiers();
    const request = new Request(url, { headers: { cookie: "sid=alice" } });
    const render = async () =>
      new Response("alice", { headers: { "content-type": "text/html" } });
    const options = {
      cacheKey: "items",
      policyFor: () => ({
        freshSec: 60,
        staleSec: 0,
        staleIfErrorSec: 0,
        browser: "max-age=0",
      }),
    };
    const response = await runWithCacheContext(context, () =>
      kind === "html"
        ? serveHtmlWithStore(request, options, render)
        : serveApiWithStore(
            request,
            { ...options, mode: "edge-and-r2" },
            render
          )
    );
    await wait.flush();
    assert.match(response.headers.get("cache-control") ?? "", /no-store/);
    assert.deepEqual([r2.stats.gets, r2.stats.puts], [0, 0]);
  });
  test(`${kind}: changing a durable route to zero freshness prevents reuse and writes`, async () => {
    const { context, wait, r2 } = tiers();
    let renders = 0;
    const get = async (freshSec: number) => {
      const render = async () =>
        new Response(String(++renders), {
          headers: { "content-type": "text/html" },
        });
      const options = {
        cacheKey: "items",
        policyFor: () => ({
          freshSec,
          staleSec: 3600,
          staleIfErrorSec: 60,
          browser: "max-age=0",
        }),
      };
      const res = await runWithCacheContext(context, () =>
        kind === "html"
          ? serveHtmlWithStore(new Request(url), options, render)
          : serveApiWithStore(
              new Request(url),
              { ...options, mode: "edge-and-r2" },
              render
            )
      );
      await wait.flush();
      return res;
    };
    assert.equal(await (await get(60)).text(), "1");
    const uncached = await get(0);
    assert.equal(await uncached.text(), "2");
    assert.match(uncached.headers.get("cache-control") ?? "", /no-store/);
    assert.equal(r2.stats.puts, 1);
  });
  test(`${kind}: durable hits check Vary and on-demand refresh skips the get`, async () => {
    const { context, wait, r2 } = tiers();
    let calls = 0;
    const read = async (lang: string, force = false) => {
      const request = new Request(url, {
        headers: { "accept-language": lang },
      });
      const render = async () =>
        new Response(`${lang}:${++calls}`, {
          headers: { "content-type": "text/html", vary: "Accept-Language" },
        });
      const options = {
        cacheKey: "catalog",
        policyFor: () => ({
          freshSec: 60,
          staleSec: 0,
          staleIfErrorSec: 0,
          browser: "max-age=0",
        }),
      };
      const res = await runWithCacheContext(
        { ...context, isOnDemandRevalidate: force },
        () =>
          kind === "api"
            ? serveApiWithStore(
                request,
                { ...options, mode: "edge-and-r2" },
                render
              )
            : serveHtmlWithStore(request, options, render)
      );
      await wait.flush();
      return res.text();
    };
    assert.equal(await read("en"), "en:1");
    assert.equal(await read("en"), "en:1");
    assert.equal(await read("fr"), "fr:2");
    const gets = r2.stats.gets;
    assert.equal(await read("fr", true), "fr:3");
    assert.equal(r2.stats.gets, gets);
  });
}

for (const storage of ["scoped-r2", "scoped-cache-api"] as const) {
  test(`${storage}: scoped hits match Vary and honor the active request lifetime`, async () => {
    const advance = useClock();
    const { context, wait } = tiers();
    const rules = defineCacheRules([
      {
        name: "profile",
        match: "/items",
        kind: "api",
        scope: "user",
        storage,
        resolveScope: () => ({ id: "alice", epoch: "1" }),
      },
    ]);
    let calls = 0;
    const read = async (language: string, short = false) => {
      const request = new Request(url, {
        headers: { "accept-language": language },
      });
      const evaluated = rules.evaluate(request, {}, {});
      const response = await runWithCacheContext(context, () => {
        if (short) cacheLife({ revalidate: 1, expire: 1 });
        return serveScopedApiWithStore(
          request,
          evaluated,
          {},
          async () =>
            new Response(`${language}:${++calls}`, {
              headers: { vary: "Accept-Language" },
            })
        );
      });
      await wait.flush();
      assert.match(response.headers.get("vary") ?? "", /Accept-Language/i);
      assert.equal(response.headers.has("x-cf-scoped-variant"), false);
      return response.text();
    };
    assert.equal(await read("en"), "en:1");
    assert.equal(await read("en"), "en:1");
    assert.equal(await read("fr"), "fr:2");
    advance(2000);
    assert.equal(await read("fr", true), "fr:3");
  });
  test(`${storage}: noStore stops writes and private cache hits still vary by Cookie`, async () => {
    const { context, wait, r2, l2 } = tiers();
    const rules = defineCacheRules([
      {
        name: "profile",
        match: "/items",
        kind: "api",
        scope: "user",
        storage,
        resolveScope: () => ({ id: "alice", epoch: "1" }),
      },
    ]);
    const request = new Request(url);
    const evaluated = rules.evaluate(request, {}, {});
    let calls = 0;
    const read = async () => {
      const res = await runWithCacheContext(context, () =>
        serveScopedApiWithStore(request, evaluated, {}, async () => {
          if (++calls === 1) noStore();
          return Response.json(calls);
        })
      );
      await wait.flush();
      return res;
    };
    assert.match((await read()).headers.get("cache-control") ?? "", /no-store/);
    assert.deepEqual([l2.stats.puts, r2.stats.puts], [0, 0]);
    assert.equal(await (await read()).json(), 2);
    const hit = await read();
    assert.equal(await hit.json(), 2);
    assert.match(hit.headers.get("vary") ?? "", /cookie/i);
  });
}
