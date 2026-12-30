import assert from "node:assert/strict";

import { beforeEach, onTestFinished, test, vi } from "vite-plus/test";

import {
  cachedFetch,
  resetFetchCache,
  serveApiWithStore,
  serveHtmlWithStore,
  serveScopedApiWithStore,
} from "../src/cloudflare.ts";
import {
  cacheLife,
  cacheTag,
  cached,
  cachedLoader,
  defineCacheRules,
  evaluateTagState,
  getCollectedTags,
  getEffectiveCacheLife,
  isNoStore,
  noStore,
  readDataCache,
  readTagManifestSnapshot,
  type R2RevalidationEvent,
  resetDataCache,
  resetTagManifest,
  revalidateTag,
  runWithCacheContext,
} from "../src/index.ts";
import {
  createMockCacheApi,
  createMockR2Bucket,
  createWaitUntilCollector,
} from "../src/testing.ts";
import { useClock } from "./clock.ts";
import { createGate } from "./step1-gate.ts";

beforeEach(() => {
  resetTagManifest();
  resetDataCache();
  resetFetchCache();
});

function page(body: string, init?: ResponseInit) {
  const headers = new Headers(init?.headers);
  headers.set("content-type", "text/html");
  return new Response(body, { ...init, headers });
}

function store(kind: "html" | "api", fault?: "bucket" | "manifest") {
  const r2 = createMockR2Bucket({ failGet: fault === "bucket" });
  const manifest = createMockR2Bucket({ failGet: fault === "manifest" });
  const wait = createWaitUntilCollector();
  const queued: string[] = [];
  const options = {
    bucket: r2.bucket,
    tagManifest: manifest.bucket,
    execCtx: wait.ctx,
    cacheKey: "catalog",
    storeHeaderName: "x-store",
    tagsFor: () => ["catalog"],
    policyFor: () => ({
      freshSec: 10,
      staleSec: 20,
      staleIfErrorSec: 50,
      browser: "public, max-age=0",
    }),
    // Observe SWR scheduling without replacing the test entry.
    enqueueRevalidate: () => {
      queued.push("refresh");
    },
  };
  async function read(
    render: () => Promise<Response>,
    init?: RequestInit,
    force = false
  ) {
    const request = new Request("https://example.org/catalog", init);
    const response = await runWithCacheContext(
      { isolated: true, execCtx: wait.ctx, isOnDemandRevalidate: force },
      () =>
        kind === "html"
          ? serveHtmlWithStore(request, options, render)
          : serveApiWithStore(
              request,
              { ...options, mode: "edge-and-r2" },
              render
            )
    );
    await wait.flush();
    return response;
  }
  async function prime() {
    const response = await read(async () => page("old"));
    assert.equal(response.headers.get("x-store"), "MISS");
    assert.equal(r2.stats.puts, 1);
  }
  function invalidate(graceMs: number) {
    const soft = {
      mode: "invalidate" as const,
      graceMs,
      store: manifest.bucket,
    };
    return revalidateTag("catalog", soft);
  }
  const purge = () =>
    revalidateTag("catalog", { mode: "purge", store: manifest.bucket });
  return { r2, manifest, read, prime, queued, invalidate, purge };
}

const unavailable = async () => page("offline", { status: 503 });

for (const kind of ["html", "api"] as const) {
  test(`${kind}: edge-only renders cannot repopulate the edge after a forced render`, async () => {
    const started = createGate();
    const release = createGate();
    const request = new Request("https://example.org/catalog");
    const options = {
      cacheKey: "catalog",
      policyFor: () => ({
        freshSec: 60,
        staleSec: 0,
        staleIfErrorSec: 0,
        browser: "public, max-age=0",
      }),
    };
    const get = (force: boolean) =>
      runWithCacheContext(
        { isolated: true, isOnDemandRevalidate: force },
        () => {
          const render = async () => {
            if (force) return page("fresh");
            started.resolve();
            await release.promise;
            return page("old");
          };
          return kind === "api"
            ? serveApiWithStore(
                request,
                { ...options, mode: "edge-only" },
                render
              )
            : serveHtmlWithStore(request, options, render);
        }
      );
    const old = get(false);
    await started.promise;
    try {
      const fresh = await get(true);
      assert.equal(await fresh.text(), "fresh");
      assert.match(fresh.headers.get("cdn-cache-control") ?? "", /max-age=60/);
    } finally {
      release.resolve();
    }
    const late = await old;
    assert.equal(await late.text(), "old");
    assert.match(late.headers.get("cache-control") ?? "", /no-store/);
    assert.equal(late.headers.has("cdn-cache-control"), false);
  });
}

test("forced rendering bypasses native subrequest cache settings without disabling the parent", async () => {
  await runWithCacheContext(
    { isolated: true, isOnDemandRevalidate: true },
    async () => {
      const response = await cachedFetch("https://example.org/catalog", {
        strategy: "cf-edge",
        cf: { cacheTtlByStatus: { "200-299": 60 } },
        fetchImpl: async (_, init) => {
          assert.equal(init?.cache, "no-store");
          assert.equal(Object.hasOwn(init ?? {}, "cf"), false);
          return new Response("fresh");
        },
      });
      assert.equal(await response.text(), "fresh");
      assert.equal(isNoStore(), false);
    }
  );
});

for (const kind of [
  "html",
  "api",
  "scoped-r2",
  "scoped-cache-api",
  "data",
  "cached",
  "tiered",
  "workers-cache-api",
] as const) {
  for (const phase of ["cold", "SWR"] as const) {
    if (
      phase === "SWR" &&
      (kind === "workers-cache-api" || kind === "scoped-cache-api")
    )
      continue;
    test(`${kind}: an older ${phase} fill cannot overwrite a forced render on a frozen clock`, async () => {
      const advance = useClock();
      const started = createGate();
      const release = createGate();
      const r2 = createMockR2Bucket();
      const local = createMockCacheApi();
      const request = new Request("https://example.org/catalog");
      const policy = {
        freshSec: 60,
        staleSec: 60,
        staleIfErrorSec: 0,
        browser: "max-age=0",
      };
      const rule = defineCacheRules([
        {
          name: "catalog",
          match: "/catalog",
          kind: "api",
          scope: "tenant",
          storage: kind === "scoped-cache-api" ? kind : "scoped-r2",
          policy,
          resolveScope: () => ({ id: "tenant" }),
        },
      ]).evaluate(request, {}, {});
      const options = { cacheKey: "catalog", policyFor: () => policy };
      const warm = phase === "SWR";
      let calls = warm ? -1 : 0;
      const load = async () => {
        const id = ++calls;
        if (id === 1) {
          started.resolve();
          await release.promise;
        }
        return String(id);
      };
      const render = async () => page(await load());
      const getCached = cached(["catalog"], load, { revalidate: 60, swr: 60 });
      const life = { revalidate: 60, expire: 120, stale: 0 };
      async function get(force = false) {
        const wait = createWaitUntilCollector();
        const readBody = async (response: Response) => {
          const body = await response.text();
          if (body === "1") {
            assert.match(
              response.headers.get("cache-control") ?? "",
              /no-store/
            );
            assert.equal(response.headers.has("cdn-cache-control"), false);
          }
          return body;
        };
        const result = await runWithCacheContext(
          {
            isolated: true,
            execCtx: wait.ctx,
            r2: r2.bucket,
            sharedCache: local.cache,
            isOnDemandRevalidate: force,
          },
          async () => {
            switch (kind) {
              case "data":
                return readDataCache("catalog", load, { life });
              case "cached":
                return getCached();
              case "tiered":
              case "workers-cache-api":
                return (
                  await cachedFetch(request.url, {
                    strategy: kind,
                    life,
                    fetchImpl: render,
                  })
                ).text();
              case "html":
                return readBody(
                  await serveHtmlWithStore(request, options, render)
                );
              case "api":
                return readBody(
                  await serveApiWithStore(
                    request,
                    { ...options, mode: "edge-and-r2" },
                    render
                  )
                );
              default:
                return readBody(
                  await serveScopedApiWithStore(request, rule, {}, render)
                );
            }
          }
        );
        await wait.flush();
        return result;
      }
      if (warm) {
        assert.equal(await get(), "0");
        advance(60_000);
      }
      const old = get();
      await started.promise;
      try {
        assert.equal(await get(true), "2");
      } finally {
        release.resolve();
      }
      assert.equal(await old, warm ? "0" : "1");
      assert.equal(await get(), "2");
      assert.equal(calls, 2);
      const writes = warm ? 2 : 1;
      assert.equal(
        r2.stats.puts,
        kind === "workers-cache-api" || kind === "scoped-cache-api" ? 0 : writes
      );
      assert.equal(
        local.stats.puts,
        kind === "html" || kind === "api" || kind === "scoped-r2" ? 0 : writes
      );
    });
  }
}

for (const kind of [
  "data",
  "cached",
  "workers-cache-api",
  "tiered",
  "scoped-r2",
  "scoped-cache-api",
] as const) {
  test(`${kind}: a hit delayed by tag validation cannot seed another cache after a forced render`, async () => {
    useClock();
    const r2 = createMockR2Bucket();
    const local = createMockCacheApi();
    const wait = createWaitUntilCollector();
    const request = new Request("https://example.org/catalog");
    const tags = ["catalog"];
    const rule = defineCacheRules([
      {
        name: "catalog",
        match: "/catalog",
        kind: "api",
        scope: "tenant",
        storage: kind === "scoped-cache-api" ? kind : "scoped-r2",
        life: "minutes",
        tags,
        privateBrowserMaxAgeSec: 30,
        resolveScope: () => ({ id: "tenant" }),
      },
    ]).evaluate(request, {}, {});
    let calls = 0;
    const load = async () => String(++calls);
    const render = async () => new Response(await load());
    const readCached = cached(["catalog"], load, { revalidate: 60, tags });
    const get = async (force = false) => {
      const result = await runWithCacheContext(
        {
          isolated: true,
          r2: r2.bucket,
          sharedCache: local.cache,
          execCtx: wait.ctx,
          isOnDemandRevalidate: force,
        },
        async () => {
          if (kind === "scoped-cache-api" || kind === "scoped-r2") {
            const response = await serveScopedApiWithStore(
              request,
              rule,
              {},
              render
            );
            return [
              await response.text(),
              response.headers.get("cache-control")?.includes("no-store"),
            ];
          }
          const value =
            kind === "data"
              ? await readDataCache("catalog", load, { life: "minutes", tags })
              : kind === "cached"
                ? await readCached()
                : await (
                    await cachedFetch(request.url, {
                      strategy: kind,
                      tags,
                      life: "minutes",
                      tagManifest: r2.bucket,
                      fetchImpl: render,
                    })
                  ).text();
          return [value, isNoStore()];
        }
      );
      await wait.flush();
      return result;
    };
    assert.deepEqual(await get(), ["1", false]);
    resetTagManifest();
    const started = createGate();
    const release = createGate();
    const read = r2.bucket.get.bind(r2.bucket);
    r2.bucket.get = async (key) => {
      const result = await read(key);
      if (!result) {
        started.resolve();
        await release.promise;
      }
      return result;
    };
    const old = get();
    await started.promise;
    try {
      assert.deepEqual(await get(true), ["2", false]);
    } finally {
      release.resolve();
    }
    assert.deepEqual(await old, ["1", true]);
    assert.deepEqual(await get(), ["2", false]);
    assert.equal(calls, 2);
  });
}

test("a Cache API fetch cannot serve a hit that ages out during tag validation", async () => {
  const advance = useClock();
  const wait = createWaitUntilCollector();
  const manifest = createMockR2Bucket();
  const local = createMockCacheApi();
  let calls = 0;
  const get = async () => {
    const response = await runWithCacheContext(
      { isolated: true, execCtx: wait.ctx, sharedCache: local.cache },
      () =>
        cachedFetch("https://example.org/catalog", {
          strategy: "workers-cache-api",
          ttlSec: 1,
          tags: ["catalog"],
          tagManifest: manifest.bucket,
          fetchImpl: async () => new Response(String(++calls)),
        })
    );
    await wait.flush();
    return response.text();
  };
  assert.equal(await get(), "1");
  advance(900);
  resetTagManifest();
  const read = manifest.bucket.get.bind(manifest.bucket);
  manifest.bucket.get = async (key) => {
    advance(100);
    return read(key);
  };
  assert.equal(await get(), "2");
});

for (const strategy of ["tiered", "workers-cache-api"] as const) {
  test(`${strategy}: origin time and upstream Age count once, including during payload evaluation`, async () => {
    const advance = useClock();
    const wait = createWaitUntilCollector();
    const local = createMockCacheApi();
    const r2 = createMockR2Bucket();
    let calls = 0;
    const read = async (delay: number) => {
      const result = await runWithCacheContext(
        {
          isolated: true,
          sharedCache: local.cache,
          execCtx: wait.ctx,
          r2: r2.bucket,
        },
        async () => {
          const response = await cachedFetch("https://example.org/price", {
            strategy,
            life: { revalidate: 3, expire: 3 },
            fetchImpl: async () => {
              if (strategy === "workers-cache-api") advance(delay);
              return new Response(String(++calls), { headers: { age: "1" } });
            },
            decidePolicy:
              strategy === "tiered"
                ? async () => {
                    advance(delay);
                    return { revalidate: 3 };
                  }
                : undefined,
          });
          return [
            await response.text(),
            response.headers.get("age"),
            getEffectiveCacheLife()?.revalidate,
            isNoStore(),
          ];
        }
      );
      await wait.flush();
      return result;
    };
    assert.deepEqual(await read(1000), ["1", "2", 1, false]);
    advance(999);
    assert.deepEqual(await read(0), ["1", "2", 0, true]);
    advance(1);
    assert.deepEqual(await read(2000), ["2", "3", undefined, true]);
    assert.equal(local.stats.puts, 1);
    assert.equal(r2.stats.puts, strategy === "tiered" ? 1 : 0);
  });
}

for (const kind of ["workers-cache-api", "scoped-cache-api"] as const) {
  test(`${kind}: a delayed caches.open cannot dispatch a superseded write`, async () => {
    useClock();
    const local = createMockCacheApi();
    const started = createGate();
    const release = createGate();
    let delay = false;
    vi.stubGlobal("caches", {
      async open() {
        if (delay) {
          delay = false;
          started.resolve();
          await release.promise;
        }
        return local.cache;
      },
    });
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });
    const request = new Request("https://example.org/stock");
    const rule = defineCacheRules([
      {
        name: "stock",
        match: "/stock",
        kind: "api",
        scope: "tenant",
        storage: "scoped-cache-api",
        life: "minutes",
        privateBrowserMaxAgeSec: 30,
        resolveScope: () => ({ id: "tenant" }),
      },
    ]).evaluate(request, {}, {});
    let calls = 0;
    const read = async (force = false) => {
      const wait = createWaitUntilCollector();
      const result = await runWithCacheContext(
        { isolated: true, execCtx: wait.ctx, isOnDemandRevalidate: force },
        async () => {
          const render = async () => {
            delay = ++calls === 1;
            return new Response(String(calls));
          };
          const response =
            kind === "scoped-cache-api"
              ? await serveScopedApiWithStore(request, rule, {}, render)
              : await cachedFetch(request.url, {
                  strategy: kind,
                  cacheName: "stock",
                  fetchImpl: render,
                });
          return [
            await response.text(),
            kind === "scoped-cache-api"
              ? response.headers.get("cache-control")?.includes("no-store")
              : isNoStore(),
          ];
        }
      );
      await wait.flush();
      return result;
    };
    const old = read();
    await started.promise;
    try {
      assert.deepEqual(await read(true), ["2", false]);
    } finally {
      release.resolve();
    }
    assert.deepEqual(await old, ["1", true]);
    assert.deepEqual(await read(), ["2", false]);
    assert.equal(local.stats.puts, 1);
    assert.equal(calls, 2);
  });
}

for (const kind of ["html", "api", "scoped", "data"] as const) {
  for (const cause of ["purge", "invalidate", "slow refresh"] as const) {
    test(`${kind}: unchanged on-demand output renews R2 after ${cause}`, async () => {
      const advance = useClock();
      const r2 = createMockR2Bucket();
      const manifest = kind === "data" ? r2 : createMockR2Bucket();
      const wait = createWaitUntilCollector();
      const events: R2RevalidationEvent[] = [];
      const request = new Request("https://example.org/catalog");
      const policy = {
        freshSec: 10,
        staleSec: 0,
        staleIfErrorSec: 0,
        browser: "max-age=0",
      };
      const evaluated = defineCacheRules([
        {
          name: "catalog",
          match: "/catalog",
          kind: "api",
          scope: "tenant",
          storage: "scoped-r2",
          policy,
          tags: ["catalog"],
          resolveScope: () => ({ id: "tenant" }),
        },
      ]).evaluate(request, {}, {});
      const refresh = {
        skipWriteIfUnchangedWhenFresh: true,
        onRevalidated(event: R2RevalidationEvent) {
          events.push(event);
        },
      };
      const options = {
        ...refresh,
        cacheKey: "catalog",
        policyFor: () => policy,
        tagsFor: () => ["catalog"],
        tagManifest: manifest.bucket,
      };
      let calls = 0;
      async function read(force = false) {
        const load = async () => {
          calls++;
          if (force && cause === "slow refresh") advance(200);
          return "same";
        };
        const render = async () => page(await load());
        const value = await runWithCacheContext(
          {
            isolated: true,
            r2: r2.bucket,
            sharedCache: false,
            execCtx: wait.ctx,
            isOnDemandRevalidate: force,
          },
          async () => {
            if (kind === "data")
              return readDataCache("catalog", load, {
                ...refresh,
                l1: false,
                tags: ["catalog"],
                ttlMs: 10_000,
              });
            const response =
              kind === "html"
                ? await serveHtmlWithStore(request, options, render)
                : kind === "api"
                  ? await serveApiWithStore(
                      request,
                      { ...options, mode: "edge-and-r2" },
                      render
                    )
                  : await serveScopedApiWithStore(
                      request,
                      evaluated,
                      options,
                      render
                    );
            return response.text();
          }
        );
        await wait.flush();
        assert.equal(value, "same");
      }
      await read();
      if (cause === "slow refresh") advance(9900);
      else
        await revalidateTag("catalog", {
          mode: cause,
          graceMs: 5000,
          store: manifest.bucket,
        });
      resetTagManifest();
      await read(true);
      resetTagManifest();
      await read();
      assert.deepEqual(
        events.map(({ changed, skippedWrite }) => [changed, skippedWrite]),
        [
          [true, false],
          [false, false],
        ]
      );
      assert.equal(calls, 2);
    });
  }
}

for (const storage of ["scoped-cache-api", "scoped-r2"] as const) {
  test(`${storage}: upstream Age and CDN limits survive private response stamping`, async () => {
    const advance = useClock();
    const wait = createWaitUntilCollector();
    const r2 = createMockR2Bucket();
    const local = createMockCacheApi();
    const request = new Request("https://example.org/profile");
    const evaluation = defineCacheRules([
      {
        name: "profile",
        match: "/profile",
        kind: "api",
        scope: "tenant",
        storage,
        life: "hours",
        resolveScope: () => ({ id: "tenant" }),
      },
    ]).evaluate(request, {}, {});
    let calls = 0;
    async function read() {
      const res = await runWithCacheContext(
        {
          isolated: true,
          execCtx: wait.ctx,
          r2: r2.bucket,
          sharedCache: local.cache,
        },
        () =>
          serveScopedApiWithStore(
            request,
            evaluation,
            {},
            async () =>
              new Response(String(++calls), {
                headers: {
                  age: "2",
                  "cdn-cache-control": "public, max-age=5, must-revalidate",
                },
              })
          )
      );
      await wait.flush();
      assert.equal(res.headers.has("cdn-cache-control"), false);
      return [await res.text(), res.headers.get("age")];
    }
    assert.deepEqual(await read(), ["1", "2"]);
    advance(2000);
    assert.deepEqual(await read(), ["1", "4"]);
    advance(1000);
    assert.deepEqual(await read(), ["2", "2"]);
  });
}

for (const kind of ["html", "api"] as const) {
  test(`${kind}: an old R2 read cannot seed the edge after forced regeneration`, async () => {
    useClock();
    const s = store(kind);
    await s.prime();
    const started = createGate();
    const release = createGate();
    const read = s.r2.bucket.get.bind(s.r2.bucket);
    s.r2.bucket.get = async (key) => {
      const hit = await read(key);
      started.resolve();
      await release.promise;
      return hit;
    };
    const old = s.read(unavailable);
    await started.promise;
    try {
      const forced = await s.read(async () => page("new"), undefined, true);
      assert.equal(await forced.text(), "new");
    } finally {
      release.resolve();
    }
    const result = await old;
    assert.equal(await result.text(), "old");
    assert.match(result.headers.get("cache-control") ?? "", /no-store/);
    assert.equal(result.headers.has("cdn-cache-control"), false);
    assert.equal(await (await s.read(unavailable)).text(), "new");
    assert.equal(s.r2.stats.puts, 2);
  });

  test(`${kind}: stale responses keep a short shared lifetime without double-counting Age`, async () => {
    const advance = useClock();
    const s = store(kind);
    await s.prime();
    for (const [elapsed, expected] of [
      [16_000, 14],
      [15_000, 15],
      [27_000, 2],
    ] as const) {
      advance(elapsed);
      const response = await s.read(unavailable);
      const maxAge = Number(
        /max-age=(\d+)/.exec(
          response.headers.get("cdn-cache-control") ?? ""
        )?.[1]
      );
      assert.equal(maxAge - Number(response.headers.get("age")), expected);
      assert.match(response.headers.get("cache-control") ?? "", /max-age=0\b/);
    }
  });

  test(`${kind}: R2 preserves CORS headers for the matching origin only`, async () => {
    const s = store(kind);
    for (const origin of ["https://one.example", "https://two.example"]) {
      const init = { headers: { origin } };
      const headers = {
        vary: "Origin",
        "access-control-allow-origin": origin,
        "access-control-expose-headers": "ETag",
        "access-control-allow-credentials": "true",
      };
      const first = await s.read(async () => page(origin, { headers }), init);
      assert.equal(first.headers.get("x-store"), "MISS");
      const hit = await s.read(unavailable, init);
      assert.equal(hit.headers.get("x-store"), "R2-HIT");
      assert.equal(await hit.text(), origin);
      for (const [name, value] of Object.entries(headers))
        assert.equal(hit.headers.get(name), value, name);
    }
  });

  test(`${kind}: streaming across the old TTL renews an identical response without manifest I/O when disabled`, async () => {
    const advance = useClock();
    const r2 = createMockR2Bucket();
    const wait = createWaitUntilCollector();
    const request = new Request("https://example.org/catalog");
    const options = {
      tagManifest: false as const,
      skipWriteIfUnchangedWhenFresh: true,
      cacheKey: "catalog",
      tagsFor: () => ["catalog"],
      policyFor: () => ({
        freshSec: 10,
        staleSec: 0,
        staleIfErrorSec: 0,
        browser: "max-age=0",
      }),
    };
    const get = (force: boolean, render: () => Promise<Response>) =>
      runWithCacheContext(
        {
          isolated: true,
          execCtx: wait.ctx,
          r2: r2.bucket,
          isOnDemandRevalidate: force,
        },
        () =>
          kind === "html"
            ? serveHtmlWithStore(request, options, render)
            : serveApiWithStore(
                request,
                { ...options, mode: "edge-and-r2" },
                render
              )
      );
    await get(false, async () => page("same"));
    await wait.flush();
    advance(9000);
    const body = new TransformStream<Uint8Array, Uint8Array>();
    const writer = body.writable.getWriter();
    const res = await get(
      true,
      async () =>
        new Response(body.readable, {
          headers: { "content-type": "text/html" },
        })
    );
    assert.equal(r2.stats.puts, 1);
    advance(1000);
    const text = res.text();
    await writer.write(new TextEncoder().encode("same"));
    await writer.close();
    assert.equal(await text, "same");
    await wait.flush();
    assert.equal(r2.stats.puts, 2);
    assert.equal(await (await get(false, unavailable)).text(), "same");
    assert.equal(r2.stats.gets, 3);
  });

  for (const field of [
    "cdn-cache-control",
    "cloudflare-cdn-cache-control",
    "cache-control",
  ]) {
    test(`${kind}: ${field} limits shared reuse, counting upstream Age once`, async () => {
      const advance = useClock();
      const s = store(kind);
      const render = async () =>
        page("short", {
          headers: {
            age: "2",
            [field]:
              field === "cache-control"
                ? 'public, max-age=10, S-MaxAge = "5"'
                : "public, max-age=5, must-revalidate",
          },
        });
      await s.read(render);
      advance(2000);
      const hit = await s.read(unavailable);
      assert.equal(hit.headers.get("x-store"), "R2-HIT");
      assert.equal(hit.headers.get("age"), "4");
      assert.match(hit.headers.get("cdn-cache-control") ?? "", /max-age=5\b/);
      advance(1000);
      assert.equal((await s.read(unavailable)).status, 503);
      assert.deepEqual(s.queued, []);
    });
  }

  test(`${kind}: a loader cannot extend a shorter CDN limit, even with SWR configured`, async () => {
    const advance = useClock();
    const s = store(kind);
    const res = await s.read(async () => {
      cacheLife({ revalidate: 8, expire: 12 });
      return page("short", {
        headers: {
          "cloudflare-cdn-cache-control":
            "public, max-age=2, stale-while-revalidate=1, stale-if-error=0",
        },
      });
    });
    assert.match(
      res.headers.get("cdn-cache-control") ?? "",
      /max-age=2, stale-while-revalidate=1\b/
    );
    advance(2000);
    assert.equal(
      (await s.read(unavailable)).headers.get("x-store"),
      "R2-STALE"
    );
    advance(1000);
    assert.equal((await s.read(unavailable)).status, 503);
  });

  test(`${kind}: an already exhausted upstream response cannot populate R2`, async () => {
    const s = store(kind);
    const result = await s.read(async () =>
      page("old", {
        headers: { age: "5", "cdn-cache-control": "public, max-age=5" },
      })
    );
    assert.equal(result.headers.get("x-store"), "BYPASS");
    assert.equal(s.r2.stats.puts, 0);
  });

  for (const deadline of ["freshness", "grace"] as const) {
    test(`${kind}: ${deadline} can end during a cold tag read`, async () => {
      const advance = useClock();
      const s = store(kind);
      await s.prime();
      if (deadline === "grace") await s.invalidate(200);
      else advance(9800);
      resetTagManifest();
      const get = s.manifest.bucket.get.bind(s.manifest.bucket);
      s.manifest.bucket.get = async (key) => {
        advance(200);
        return get(key);
      };
      const res = await s.read(unavailable);
      if (deadline === "grace") {
        assert.equal(res.status, 503);
        assert.deepEqual(s.queued, []);
      } else {
        assert.equal(res.headers.get("x-store"), "R2-STALE");
        assert.equal(res.headers.get("age"), "10");
        assert.deepEqual(s.queued, ["refresh"]);
      }
    });
  }

  test(`${kind} R2 read failure still renders a successful origin response`, async () => {
    const s = store(kind, "bucket");
    const res = await s.read(async () => page("origin"));
    assert.ok(s.r2.stats.gets > 0);
    assert.equal(res.status, 200);
    assert.equal(await res.text(), "origin");
  });

  test(`${kind} snapshot and tag read failures still permit stale-if-error`, async () => {
    const advance = useClock();
    const s = store(kind, "manifest");
    await s.prime();
    advance(31_000);
    const res = await s.read(unavailable);
    assert.ok(s.manifest.stats.gets >= 2);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("x-store"), "R2-STALE-ERROR");
    assert.equal(await res.text(), "old");
  });

  test(`${kind} tag purge disqualifies both SWR and stale-if-error immediately`, async () => {
    const advance = useClock();
    const s = store(kind);
    await s.prime();
    advance(11_000);
    await s.purge();
    resetTagManifest(); // require a durable marker in a cold isolate
    const res = await s.read(unavailable);
    assert.equal(res.status, 503);
    assert.equal(await res.text(), "offline");
    assert.deepEqual(s.queued, []);
    advance(20_000);
    await assert.rejects(
      s.read(async () => {
        throw new Error("offline");
      }),
      /offline/
    );
  });

  test(`${kind} soft invalidation permits SWR inside grace but never extends entry deadlines`, async () => {
    const advance = useClock();
    const s = store(kind);
    await s.prime();
    advance(1000);
    await s.invalidate(120_000);
    const stale = await s.read(unavailable);
    assert.equal(stale.headers.get("x-store"), "R2-STALE");
    assert.equal(await stale.text(), "old");
    assert.deepEqual(s.queued, ["refresh"]);
    advance(29_000);
    assert.equal(
      (await s.read(unavailable)).headers.get("x-store"),
      "R2-STALE-ERROR"
    );
    advance(30_000);
    assert.equal((await s.read(unavailable)).status, 503);
    assert.deepEqual(s.queued, ["refresh"]);
  });

  for (const age of [1_000, 31_000]) {
    test(`${kind} graceMs cuts off ${age === 1000 ? "SWR" : "stale-if-error"} at the exact millisecond`, async () => {
      const advance = useClock();
      const s = store(kind);
      await s.prime();
      advance(age);
      await s.invalidate(250);
      advance(249);
      assert.equal(await (await s.read(unavailable)).text(), "old");
      resetTagManifest();
      advance(1);
      const result = await s.read(unavailable);
      assert.equal(result.status, 503);
      assert.equal(await result.text(), "offline");
    });
  }

  for (const unit of ["expireSec", "graceMs"] as const) {
    test(`${kind} hard purge overrides an outstanding soft expiry scheduled with ${unit}`, async () => {
      const advance = useClock();
      const s = store(kind);
      await s.prime();
      advance(1000);
      if (unit === "graceMs") await s.invalidate(60_000);
      else
        await revalidateTag("catalog", {
          mode: "invalidate",
          expireSec: 60,
          store: s.manifest.bucket,
        });
      const createdAt = Date.now() - 1000;
      const scheduled = await evaluateTagState(["catalog"], createdAt, {
        nowMs: Date.now() + 60_000,
      });
      advance(1);
      await s.purge();
      const response = await s.read(unavailable);
      assert.deepEqual(
        { scheduled, status: response.status, queued: s.queued },
        { scheduled: "expired", status: 503, queued: [] }
      );
    });
  }

  test(`${kind} a render started before a mutation cannot repopulate a purged entry`, async () => {
    const advance = useClock();
    const s = store(kind);
    const started = createGate();
    const release = createGate();
    const first = s.read(async () => {
      started.resolve();
      await release.promise;
      cacheTag("price");
      return page("pre-mutation");
    });
    await started.promise;
    advance(10);
    await revalidateTag("price", { mode: "purge", store: s.manifest.bucket });
    advance(10);
    release.resolve();
    const late = await first;
    assert.match(late.headers.get("cache-control") ?? "", /no-store/);
    assert.equal(late.headers.has("cdn-cache-control"), false);
    resetTagManifest();
    const next = await s.read(async () => page("post-mutation"));
    assert.equal(await next.text(), "post-mutation");
    assert.equal(await (await s.read(unavailable)).text(), "post-mutation");
  });

  test(`${kind} Set-Cookie and server errors override explicit public caching headers`, async () => {
    const s = store(kind);
    for (const status of [200, 500, 503, 599]) {
      const headers = new Headers({
        "cache-control": "public, max-age=120",
        "cdn-cache-control": "public, max-age=120",
        "cloudflare-cdn-cache-control": "public, max-age=120",
      });
      if (status === 200) headers.set("set-cookie", "viewer=1");
      const res = await s.read(async () =>
        page("sensitive", { status, headers })
      );
      assert.equal(res.status, status);
      assert.match(res.headers.get("cache-control") ?? "", /no-store/);
      assert.equal(res.headers.get("cdn-cache-control"), null);
      assert.equal(res.headers.get("cloudflare-cdn-cache-control"), null);
      assert.equal(s.r2.stats.puts, 0);
    }
  });

  test(`${kind} Authorization bypasses warm public reads and shared writes`, async () => {
    const s = store(kind);
    await s.prime();
    const res = await s.read(async () => page("viewer"), {
      headers: { authorization: "Bearer test" },
    });
    assert.equal(await res.text(), "viewer");
    assert.match(res.headers.get("cache-control") ?? "", /no-store/);
    assert.equal(s.r2.stats.puts, 1);
    assert.equal(await (await s.read(unavailable)).text(), "old");
  });

  test(`${kind} explicit noStore in a child suppresses parent CDN and R2 storage`, async () => {
    const s = store(kind);
    const load = cachedLoader(
      { name: "viewer", scope: "private" },
      async () => {
        noStore();
        return "viewer";
      }
    );
    const res = await s.read(async () => page(await load()));
    assert.match(res.headers.get("cache-control") ?? "", /no-store/);
    assert.equal(res.headers.get("cdn-cache-control"), null);
    assert.equal(s.r2.stats.puts, 0);
  });

  test(`${kind} private loader automatically bubbles noStore, tags and lifetime`, async () => {
    const s = store(kind);
    const load = cachedLoader(
      {
        name: "viewer",
        scope: "private",
        tags: ["viewer"],
        life: { revalidate: 2, expire: 9 },
      },
      async () => "secret"
    );
    const observations = {
      noStore: false,
      tags: [] as string[],
      expire: undefined as number | undefined,
    };
    const res = await s.read(async () => {
      const value = await load();
      observations.noStore = isNoStore();
      observations.tags = getCollectedTags();
      observations.expire = getEffectiveCacheLife()?.expire;
      return page(value);
    });
    assert.deepEqual(observations, {
      noStore: true,
      tags: ["viewer"],
      expire: 9,
    });
    assert.equal(res.headers.get("cdn-cache-control"), null);
    assert.equal(s.r2.stats.puts, 0);
    assert.match(res.headers.get("cache-control") ?? "", /no-store/);
  });
}

test("API TTL and tags control freshness without any version setting", async () => {
  const advance = useClock();
  const s = store("api");
  await s.prime();
  advance(9999);
  assert.equal((await s.read(unavailable)).headers.get("x-store"), "R2-HIT");
  advance(1);
  assert.equal((await s.read(unavailable)).headers.get("x-store"), "R2-STALE");
  await s.purge();
  assert.equal(
    await (await s.read(async () => page("updated"))).text(),
    "updated"
  );
  assert.equal(s.r2.stats.puts, 2);
});

test("data TTL and tags survive build changes and refresh independently", async () => {
  const advance = useClock();
  let calls = 0;
  const read = (buildVersion: string) =>
    runWithCacheContext({ isolated: true, buildVersion }, () =>
      readDataCache("inventory", async () => ++calls, {
        ttlMs: 500,
        tags: ["stock"],
        l2: false,
      })
    );
  assert.equal(await read("one"), 1);
  advance(499);
  assert.equal(await read("two"), 1);
  advance(1);
  assert.equal(await read("two"), 2);
  await revalidateTag("stock", { mode: "purge" });
  assert.equal(await read("two"), 3);
});

test("parent tags and shortest fresh and SWR windows include warm child hits", async () => {
  useClock();
  let calls = 0;
  const child = cachedLoader(
    { name: "ticker", tags: ["ticker"], life: { revalidate: 2, expire: 18 } },
    async () => String(++calls)
  );
  for (let i = 0; i < 2; i++) {
    const s = store("html");
    const response = await s.read(async () => {
      cacheTag("outer");
      cacheLife({ revalidate: 5, expire: 12 });
      return page(await child());
    });
    assert.equal(calls, 1);
    assert.deepEqual(
      new Set(response.headers.get("cache-tag")?.split(",")),
      new Set(["catalog", "outer", "ticker"])
    );
    assert.match(
      response.headers.get("cdn-cache-control") ?? "",
      /max-age=2, stale-while-revalidate=10\b/
    );
  }
});

test("a warm loader hit cannot restart the child's freshness clock in a parent", async () => {
  const advance = useClock();
  let calls = 0;
  const child = cachedLoader(
    { name: "ticker", tags: ["ticker"], life: { revalidate: 5, expire: 12 } },
    async () => String(++calls)
  );
  await runWithCacheContext({ isolated: true }, () => child());
  advance(4000);
  const s = store("html");
  const res = await s.read(async () => page(await child()));
  assert.equal(calls, 1);
  assert.match(res.headers.get("cdn-cache-control") ?? "", /max-age=1\b/);
  advance(1000);
  assert.equal((await s.read(unavailable)).headers.get("x-store"), "R2-STALE");
});

for (const kind of ["loader", "cached"] as const) {
  test(`${kind}: a fresh one-second result survives a clock tick, but a hit cannot renew it`, async () => {
    const advance = useClock();
    let calls = 0;
    const load = async () => {
      advance(1);
      return String(++calls);
    };
    const price =
      kind === "loader"
        ? cachedLoader({ name: "price", life: "seconds" }, load)
        : cached(["price"], load, { revalidate: 1, swr: 59 });
    const render = () => store("html").read(async () => page(await price()));
    const fresh = await render();
    assert.equal(await fresh.text(), "1");
    assert.match(
      fresh.headers.get("cdn-cache-control") ?? "",
      /max-age=1, stale-while-revalidate=20\b/
    );
    advance(998);
    const nearlyExpired = await render();
    assert.equal(await nearlyExpired.text(), "1");
    assert.match(nearlyExpired.headers.get("cache-control") ?? "", /no-store/);
    assert.equal(nearlyExpired.headers.has("cdn-cache-control"), false);
    assert.equal(calls, 1);
  });

  test(`${kind}: a load that consumes its entire window cannot seed a parent or shared tiers`, async () => {
    const advance = useClock();
    const wait = createWaitUntilCollector();
    const r2 = createMockR2Bucket();
    const shared = createMockCacheApi();
    const load = async () => {
      advance(1000);
      return "slow";
    };
    const price =
      kind === "loader"
        ? cachedLoader(
            { name: "price", life: { revalidate: 1, expire: 1 } },
            load
          )
        : cached(["price"], load, { revalidate: 1 });
    await runWithCacheContext(
      {
        isolated: true,
        execCtx: wait.ctx,
        r2: r2.bucket,
        sharedCache: shared.cache,
      },
      async () => {
        assert.equal(await price(), "slow");
        assert.equal(isNoStore(), true);
      }
    );
    await wait.flush();
    assert.deepEqual([r2.stats.puts, shared.stats.puts], [0, 0]);
  });
}

for (const reason of [
  "Authorization",
  "Cookie",
  "Set-Cookie",
  "503",
] as const) {
  test(`Child fetch with ${reason} cannot populate shared tiers or its parent`, async () => {
    const parent = store("html");
    const child = createMockR2Bucket();
    const shared = createMockCacheApi();
    const headers = new Headers();
    if (reason === "Authorization") headers.set("authorization", "Bearer test");
    if (reason === "Cookie") headers.set("cookie", "session=test");
    let calls = 0;
    const observations: boolean[] = [];
    const render = async () => {
      const res = await cachedFetch("https://api.example.org/viewer", {
        headers,
        storage: child.bucket,
        l2: shared.cache,
        tags: ["viewer"],
        fetchImpl: async () =>
          new Response(String(++calls), {
            status: reason === "503" ? 503 : 200,
            headers:
              reason === "Set-Cookie" ? { "set-cookie": "session=test" } : {},
          }),
      });
      observations.push(isNoStore());
      return page(await res.text());
    };
    const first = await parent.read(render);
    await parent.read(render);
    assert.deepEqual(
      {
        observations,
        calls,
        childWrites: child.stats.puts,
        sharedWrites: shared.stats.puts,
        parentWrites: parent.r2.stats.puts,
      },
      {
        observations: [true, true],
        calls: 2,
        childWrites: 0,
        sharedWrites: 0,
        parentWrites: 0,
      }
    );
    assert.match(first.headers.get("cache-control") ?? "", /no-store/);
  });
}

for (const unit of ["expireSec", "graceMs"] as const) {
  test(`stale R2 responses cannot advertise edge freshness beyond the remaining ${unit} window`, async () => {
    const advance = useClock();
    const s = store("api");
    await s.prime();
    advance(1000);
    if (unit === "graceMs") await s.invalidate(2000);
    else
      await revalidateTag("catalog", {
        mode: "invalidate",
        expireSec: 2,
        store: s.manifest.bucket,
      });
    advance(1000);
    const res = await s.read(unavailable);
    assert.equal(res.headers.get("x-store"), "R2-STALE");
    assert.equal(res.headers.get("age"), "2");
    assert.equal(res.headers.get("cdn-cache-control"), "public, max-age=3");
    advance(1000);
    assert.equal((await s.read(unavailable)).status, 503);
  });
}

test("readTagSnapshotState never shares an unresolved I/O promise across separate request contexts", async () => {
  const gate = createGate();
  let gets = 0;
  const r2 = {
    async get() {
      gets++;
      await gate.promise;
      return {
        async text() {
          return JSON.stringify({
            v: 1,
            updatedAt: 1000,
            lastInvalidatedAt: 1000,
            prunedFloorAt: 0,
            entries: { catalog: { expired: 1000 } },
          });
        },
      };
    },
    async put() {},
  };
  const p1 = runWithCacheContext({ isolated: true }, () =>
    readTagManifestSnapshot({ store: r2, nowMs: 1000 })
  );
  const p2 = runWithCacheContext({ isolated: true }, () =>
    readTagManifestSnapshot({ store: r2, nowMs: 1000 })
  );
  gate.resolve();
  const [s1, s2] = await Promise.all([p1, p2]);
  assert.ok(s1);
  assert.ok(s2);
  assert.equal(
    gets,
    2,
    "separate requests must not share an unresolved snapshot I/O promise"
  );
});
