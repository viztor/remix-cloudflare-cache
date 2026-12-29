import assert from "node:assert/strict";

import { beforeEach, test } from "vite-plus/test";

import {
  cachedFetch,
  resetFetchCache,
  serveApiWithStore,
  serveHtmlWithStore,
} from "../src/cloudflare.ts";
import {
  cacheLife,
  cacheTag,
  cachedLoader,
  evaluateTagState,
  getCollectedTags,
  getEffectiveCacheLife,
  isNoStore,
  noStore,
  readDataCache,
  readTagManifestSnapshot,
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
  async function read(render: () => Promise<Response>, init?: RequestInit) {
    const request = new Request("https://example.org/catalog", init);
    const response = await runWithCacheContext(
      { isolated: true, execCtx: wait.ctx },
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
    await first;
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
    const cdn = res.headers.get("cdn-cache-control") ?? "";
    assert.match(cdn, /no-store|max-age=[01]\b/);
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
