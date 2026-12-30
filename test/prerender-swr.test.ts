import assert from "node:assert/strict";

import { beforeEach, test, vi } from "vite-plus/test";

import {
  createCloudflareRemixApp,
  type HtmlStoreOptions,
  serveHtmlWithStore,
} from "../src/cloudflare.ts";
import {
  resetTagManifest,
  revalidateTag,
  runWithCacheContext,
} from "../src/index.ts";
import {
  createMockAssets,
  createMockR2Bucket,
  createMockWorkerEntrypointBase,
  createMockWorkersCacheRuntime,
  createWaitUntilCollector,
} from "../src/testing.ts";
import { useClock } from "./clock.ts";
import { createGate } from "./step1-gate.ts";

const url = "https://example.org/catalog";
const policy = {
  freshSec: 10,
  staleSec: 20,
  staleIfErrorSec: 0,
  browser: "public, max-age=5",
};
const html = (body: string, headers?: Record<string, string>) =>
  new Response(body, { headers: { "content-type": "text/html", ...headers } });

beforeEach(() => resetTagManifest());

function setup(overrides?: Partial<HtmlStoreOptions>) {
  const assets = createMockAssets({ "/__prerender/catalog.html": "build" });
  const r2 = createMockR2Bucket();
  const wait = createWaitUntilCollector();
  const options: HtmlStoreOptions = {
    assets: assets.assets,
    bucket: r2.bucket,
    variantPath: "",
    isPrerenderEligible: () => true,
    cacheKey: "catalog",
    storeHeaderName: "x-store",
    prerenderStrategy: "swr",
    prerenderedAtMs: Date.now(),
    policyFor: () => policy,
    tagManifest: false,
    ...overrides,
  };
  const read = (
    render: () => Promise<Response>,
    init?: RequestInit,
    force = false
  ) =>
    runWithCacheContext(
      { isolated: true, execCtx: wait.ctx, isOnDemandRevalidate: force },
      () => serveHtmlWithStore(new Request(url, init), options, render)
    );
  return { assets, r2, wait, read };
}

test("a route can opt into SWR while the next route keeps immutable snapshots", async () => {
  const advance = useClock();
  const assets = createMockAssets({
    "/__prerender/en/catalog.html": "build",
    "/__prerender/en/about.html": "about",
  });
  const r2 = createMockR2Bucket();
  let renders = 0;
  const app = createCloudflareRemixApp({
    resolveProps: () => ({ locale: "en" }),
    getBucket: () => r2.bucket,
    getAssets: () => assets.assets,
    tagManifest: false,
    rules: [
      {
        name: "catalog",
        kind: "html",
        match: "/catalog",
        storage: "prerender-and-r2",
        prerenderStrategy: "swr",
        life: { revalidate: 10, expire: 30 },
      },
      {
        name: "about",
        kind: "html",
        match: "/about",
        storage: "prerender-and-r2",
      },
    ],
    htmlRouter: { fetch: () => html(`live ${++renders}`) },
  });
  const { EdgeCache } = app.createEntrypoints(createMockWorkerEntrypointBase());
  const runtime = createMockWorkersCacheRuntime({
    module: { default: app, EdgeCache },
    env: {
      CF_VERSION_METADATA: { id: "v1", timestamp: new Date().toISOString() },
    },
  });
  advance(7_000);
  const fresh = await runtime.fetch(url);
  assert.equal(await fresh.text(), "build");
  assert.equal(fresh.headers.get("age"), "7");
  assert.equal(renders, 0);
  advance(3_000);
  const stale = await runtime.fetch(url);
  assert.equal(stale.headers.get("x-remix-cache-store"), "PRERENDER-STALE");
  assert.equal(stale.headers.get("cf-cache-status"), "DYNAMIC");
  assert.equal(await stale.text(), "build");
  await runtime.flush();
  const next = await runtime.fetch(url);
  assert.equal(next.headers.get("x-remix-cache-store"), "R2-HIT");
  assert.equal(await next.text(), "live 1");
  assert.equal(
    await (await runtime.fetch("https://example.org/about")).text(),
    "about"
  );
  assert.deepEqual(
    [renders, r2.stats.gets, r2.stats.puts, assets.stats.fetches],
    [1, 3, 1, 3]
  );
});

test("gateway-only rules preserve redirects, private sessions and clean variant props without billing a cached fetch", async () => {
  const assets = createMockAssets({ "/__prerender/en/about.html": "about" });
  const r2 = createMockR2Bucket();
  let loopbacks = 0;
  const wait = createWaitUntilCollector();
  const ctx = {
    ...wait.ctx,
    props: {},
    exports: {
      EdgeCache: () => ({
        fetch: () => {
          loopbacks++;
          return html("edge");
        },
      }),
    },
  };
  const app = createCloudflareRemixApp({
    resolveProps: (_req, _env, props) => ({ locale: "en", ...props }),
    getBucket: () => r2.bucket,
    getAssets: () => assets.assets,
    earlyResponse: (req) =>
      new URL(req.url).searchParams.has("lang") ? Response.redirect(url) : null,
    tagManifest: false,
    rules: [
      {
        name: "about",
        kind: "html",
        match: "/about",
        storage: "prerender-and-r2",
        edgeCache: false,
      },
      { name: "api", kind: "api", match: "/api", edgeCache: false },
      { name: "catalog", kind: "html", match: "/catalog", storage: "r2" },
    ],
    htmlRouter: { fetch: () => html("live") },
    apiRouter: { fetch: () => Response.json({ ok: true }) },
    privateRouter: { fetch: () => html("private") },
  });
  const get = (path: string, headers?: HeadersInit) =>
    app.fetch(new Request(new URL(path, url), { headers }), {}, ctx);
  assert.equal((await get("/about?lang=fr")).status, 302);
  assert.equal(
    await (await get("/about", { cookie: "sid=1" })).text(),
    "private"
  );
  assert.equal(await (await get("/about")).text(), "about");
  assert.deepEqual(await (await get("/api")).json(), { ok: true });
  assert.equal(await (await get("/catalog")).text(), "edge");
  await wait.flush();
  assert.deepEqual(
    [loopbacks, assets.stats.fetches, r2.stats.gets, r2.stats.puts],
    [1, 1, 0, 0]
  );
});

test("stale snapshots stream without waiting for a single background refresh; HEAD never starts one", async () => {
  const advance = useClock();
  const { read, wait, r2, assets } = setup();
  const gate = createGate();
  let calls = 0;
  const render = async () => {
    calls++;
    await gate.promise;
    return html("live");
  };
  advance(10_000);
  const head = await read(render, { method: "HEAD" });
  assert.equal(head.body, null);
  assert.equal(calls, 0);
  try {
    const burst = await Promise.all(
      Array.from({ length: 8 }, () => read(render))
    );
    for (const response of burst) {
      assert.equal(await response.text(), "build");
      assert.equal(response.headers.get("age"), "10");
      assert.match(response.headers.get("cache-control") ?? "", /no-store/);
      assert.equal(response.headers.has("cdn-cache-control"), false);
    }
    assert.equal(calls, 1);
    assert.equal(r2.stats.puts, 0);
  } finally {
    gate.resolve();
    await wait.flush();
  }
  assert.equal(await (await read(render)).text(), "live");
  assert.equal(assets.stats.fetches, 9);
  assert.equal(r2.stats.puts, 1);
  advance(10_000);
  assert.equal((await read(render)).headers.get("x-store"), "R2-STALE");
  await wait.flush();
  assert.equal(assets.stats.fetches, 9);
  assert.equal(r2.stats.puts, 2);
});

test("a forced render wins over a delayed snapshot refresh and subsequent reads prefer R2", async () => {
  const advance = useClock();
  const { read, wait, r2, assets } = setup();
  const gate = createGate();
  advance(11_000);
  try {
    const stale = await read(async () => {
      await gate.promise;
      return html("older");
    });
    assert.equal(await stale.text(), "build");
    const forced = await read(async () => html("forced"), {}, true);
    assert.equal(await forced.text(), "forced");
  } finally {
    gate.resolve();
    await wait.flush();
  }
  assert.equal(
    await (await read(async () => html("unexpected"))).text(),
    "forced"
  );
  assert.deepEqual(
    [r2.stats.gets, r2.stats.puts, assets.stats.fetches],
    [2, 1, 1]
  );
});

test("a blocking render at hard expiry supersedes an unfinished snapshot refresh", async () => {
  const advance = useClock();
  const { read, wait, r2 } = setup();
  const gate = createGate();
  advance(29_999);
  try {
    const stale = await read(async () => {
      await gate.promise;
      return html("old refresh");
    });
    assert.equal(await stale.text(), "build");
    advance(1);
    const live = await read(async () => html("new render"));
    assert.equal(await live.text(), "new render");
  } finally {
    gate.resolve();
    await wait.flush();
  }
  assert.equal(
    await (await read(async () => html("unexpected"))).text(),
    "new render"
  );
  assert.equal(r2.stats.puts, 1);
});

test("a forced app render can replace a fresh snapshot; an immutable rule overrides the app default", async () => {
  useClock();
  const assets = createMockAssets({
    "/__prerender/en/catalog.html": "build",
    "/__prerender/en/about.html": "about",
  });
  const r2 = createMockR2Bucket();
  const wait = createWaitUntilCollector();
  const app = createCloudflareRemixApp({
    resolveProps: () => ({ locale: "en" }),
    getBucket: () => r2.bucket,
    getAssets: () => assets.assets,
    tagManifest: false,
    prerenderStrategy: "swr",
    prerenderedAtMs: Date.now(),
    rules: [
      {
        name: "catalog",
        kind: "html",
        match: "/catalog",
        storage: "prerender-and-r2",
      },
      {
        name: "about",
        kind: "html",
        match: "/about",
        storage: "prerender-and-r2",
        prerenderStrategy: "immutable",
      },
    ],
    htmlRouter: { fetch: () => html("forced") },
  });
  const get = (href = url) => app.handleHtml(new Request(href), {}, wait.ctx);
  assert.equal(await (await get()).text(), "build");
  const forced = await runWithCacheContext(
    { isolated: true, isOnDemandRevalidate: true },
    () => get()
  );
  assert.equal(await forced.text(), "forced");
  await wait.flush();
  assert.equal(await (await get()).text(), "forced");
  assert.equal(await (await get("https://example.org/about")).text(), "about");
  assert.deepEqual(
    [r2.stats.gets, r2.stats.puts, assets.stats.fetches],
    [2, 1, 2]
  );
});

test("asset Last-Modified, upstream Age and a shorter CDN policy bound snapshot reuse", async () => {
  const advance = useClock();
  const date = new Date(Date.now() - 4000).toUTCString();
  const { read, wait } = setup({
    prerenderedAtMs: undefined,
    assets: {
      fetch: async () =>
        html("build", {
          "last-modified": date,
          age: "5",
          "cdn-cache-control": "public, max-age=5, stale-while-revalidate=1",
        }),
    },
  });
  const fail = async () => new Response("offline", { status: 503 });
  const stale = await read(fail);
  assert.equal(stale.headers.get("x-store"), "PRERENDER-STALE");
  assert.equal(stale.headers.get("age"), "5");
  await wait.flush();
  advance(2000);
  assert.equal((await read(fail)).status, 503);
});

test("the hard deadline still applies when a tag read crosses it", async () => {
  const advance = useClock();
  const manifest = createMockR2Bucket();
  const { read, wait } = setup({
    tagsFor: () => ["catalog"],
    tagManifest: {
      ...manifest.bucket,
      get: async (key: string) => {
        advance(1);
        return manifest.bucket.get(key);
      },
    },
  });
  advance(29_999);
  assert.equal(await (await read(async () => html("live"))).text(), "live");
  await wait.flush();
});

test("a failed refresh retries within the window, then expiry requires a live response", async () => {
  const advance = useClock();
  const { read, wait, r2 } = setup();
  let calls = 0;
  const render = async () => {
    if (++calls === 1) throw new Error("offline");
    if (calls === 2) return html("private", { "set-cookie": "session=secret" });
    return new Response("offline", { status: 503 });
  };
  advance(29_999);
  for (let i = 0; i < 3; i++) {
    assert.equal(await (await read(render)).text(), "build");
    await wait.flush();
  }
  assert.equal(calls, 3);
  assert.equal(r2.stats.puts, 0);
  advance(1);
  assert.equal((await read(render)).status, 503);
  assert.equal(calls, 4);
});

test("soft invalidation queues a refresh; after grace a cold isolate cannot reuse the snapshot", async () => {
  const advance = useClock();
  const manifest = createMockR2Bucket();
  const queued: string[] = [];
  const { read, wait } = setup({
    tagManifest: manifest.bucket,
    tagsFor: () => ["catalog"],
    enqueueRevalidate: ({ url }) => {
      queued.push(url);
    },
  });
  advance(1000);
  await revalidateTag("catalog", {
    store: manifest.bucket,
    mode: "invalidate",
    graceMs: 250,
  });
  const render = async () => html("live");
  assert.equal((await read(render)).headers.get("x-store"), "PRERENDER-STALE");
  await wait.flush();
  assert.deepEqual(queued, [url]);
  advance(250);
  resetTagManifest();
  assert.equal(await (await read(render)).text(), "live");
  await wait.flush();
  assert.deepEqual(queued, [url]);
});

test("a purged R2 entry cannot fall back to a still-fresh build", async () => {
  const advance = useClock();
  const manifest = createMockR2Bucket();
  const { read, wait, assets } = setup({ tagManifest: manifest.bucket });
  await read(async () => html("forced", { "cache-tag": "loader" }), {}, true);
  await wait.flush();
  advance(1);
  await revalidateTag("loader", { store: manifest.bucket, mode: "purge" });
  assert.equal(await (await read(async () => html("live"))).text(), "live");
  await wait.flush();
  assert.equal(assets.stats.fetches, 0);
});

test("a different R2 variant requires the origin, not the build file", async () => {
  useClock();
  const { read, wait, assets } = setup();
  const get = (language: string) =>
    read(
      async () => html(language, { vary: "Accept-Language" }),
      { headers: { "accept-language": language } },
      language === "en"
    );
  assert.equal(await (await get("en")).text(), "en");
  await wait.flush();
  assert.equal(await (await get("fr")).text(), "fr");
  await wait.flush();
  assert.equal(assets.stats.fetches, 0);
});

test("a hard purge of an asset tag prevents the first snapshot hit", async () => {
  const advance = useClock();
  const manifest = createMockR2Bucket();
  const { read, wait } = setup({
    assets: { fetch: async () => html("build", { "cache-tag": "from-file" }) },
    tagManifest: manifest.bucket,
    tagsFor: () => ["catalog"],
  });
  advance(1);
  await revalidateTag("from-file", { mode: "purge", store: manifest.bucket });
  resetTagManifest();
  assert.equal(await (await read(async () => html("live"))).text(), "live");
  await wait.flush();
});

test("a runtime snapshot that varies on Accept-Language is not served", async () => {
  useClock();
  const assets = {
    fetch: async () => html("build", { vary: "Accept-Language" }),
  };
  const { read, wait } = setup({ assets });
  const response = await read(async () => html("live"), {
    headers: { "accept-language": "fr" },
  });
  assert.equal(await response.text(), "live");
  await wait.flush();
});

test("an in-flight SWR R2 put cannot overwrite a newer forced render", async () => {
  const advance = useClock();
  const source = createMockR2Bucket();
  const assets = createMockAssets({ "/__prerender/catalog.html": "build" });
  const wait = createWaitUntilCollector();
  const firstPut = createGate();
  let putCalls = 0;
  const bucket = {
    ...source.bucket,
    async put(...args: Parameters<typeof source.bucket.put>) {
      putCalls += 1;
      if (putCalls === 1) await firstPut.promise;
      return source.bucket.put(...args);
    },
  };
  const options: HtmlStoreOptions = {
    assets: assets.assets,
    bucket,
    variantPath: "",
    isPrerenderEligible: () => true,
    cacheKey: "catalog",
    storeHeaderName: "x-store",
    prerenderStrategy: "swr",
    prerenderedAtMs: Date.now(),
    policyFor: () => policy,
    tagManifest: false,
  };
  const read = (render: () => Promise<Response>, force = false) =>
    runWithCacheContext(
      { isolated: true, execCtx: wait.ctx, isOnDemandRevalidate: force },
      () => serveHtmlWithStore(new Request(url), options, render)
    );
  advance(11_000);
  assert.equal(
    await (await read(async () => html("old-refresh"))).text(),
    "build"
  );
  await vi.waitFor(() => assert.equal(putCalls, 1));
  const forced = await read(async () => html("forced"), true);
  assert.equal(await forced.text(), "forced");
  await new Promise((resolve) => setTimeout(resolve, 10));
  firstPut.resolve();
  await wait.flush();
  assert.equal(
    await (await read(async () => html("unexpected"))).text(),
    "forced"
  );
});

test("a future R2 cachedAt is rejected instead of bypassing freshness and tags", async () => {
  useClock();
  const { read, wait, r2 } = setup({
    assets: { fetch: async () => new Response(null, { status: 404 }) },
    prerenderedAtMs: undefined,
  });
  assert.equal(await (await read(async () => html("first"))).text(), "first");
  await wait.flush();
  const [key] = r2.keys();
  assert.ok(key);
  const item = r2.store.get(key);
  assert.ok(item?.customMetadata);
  item.customMetadata.cachedAt = String(Date.now() + 60_000);
  assert.equal(await (await read(async () => html("fresh"))).text(), "fresh");
  await wait.flush();
});

test("an unusable R2 read, disabled R2, or unknown snapshot age falls through to SSR", async () => {
  useClock();
  for (const override of [
    { bucket: createMockR2Bucket({ failGet: true }).bucket },
    { storage: false },
    { isR2Eligible: () => false },
    { prerenderedAtMs: undefined },
    { prerenderedAtMs: Date.now() + 1 },
    { prerenderedAtMs: Number.NaN },
    {
      prerenderedAtMs: Date.now() - 10_000,
      policyFor: () => ({ ...policy, staleSec: 0 }),
    },
  ] as const) {
    const { read, wait } = setup(override);
    assert.equal(await (await read(async () => html("live"))).text(), "live");
    await wait.flush();
  }
});
