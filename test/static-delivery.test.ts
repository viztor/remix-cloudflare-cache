import assert from "node:assert/strict";

import { test } from "vite-plus/test";

import {
  createCloudflareRemixApp,
  createCloudflareRemixGateway,
  type GatewayOptions,
} from "../src/cloudflare.ts";
import {
  createMockAssets,
  createMockR2Bucket,
  createMockWorkerEntrypointBase,
  createMockWorkersCacheRuntime,
  createWaitUntilCollector,
} from "../src/testing.ts";

const url = "https://example.org/catalog";
const html = (body: string) =>
  new Response(body, { headers: { "content-type": "text/html" } });

test("a shared inventory limits gateway dispatch and asset reads, with R2 recovery on a missing file", async () => {
  const assets = createMockAssets({
    "/__prerender/catalog.html": "build",
    "/__prerender/old.html": "retired",
    "/__prerender/data.html": "not a page",
  });
  const r2 = createMockR2Bucket();
  let renders = 0;
  const app = createCloudflareRemixApp({
    staticDelivery: {
      prerenderPaths: new Set(["/catalog", "/missing", "/data"]),
      trackingParams: new Set(["campaign"]),
    },
    variantPathFor: () => "",
    resolveProps: () => ({}),
    getAssets: () => assets.assets,
    getBucket: () => r2.bucket,
    tagManifest: false,
    isolateCache: { enabled: false },
    rules: [
      { name: "data", match: "/data", kind: "html", storage: "r2" },
      {
        name: "pages",
        match: "/*path",
        kind: "html",
        storage: "prerender-and-r2",
      },
    ],
    htmlRouter: { fetch: () => html(`live ${++renders}`) },
  });
  const { EdgeCache } = app.createEntrypoints(createMockWorkerEntrypointBase());
  const runtime = createMockWorkersCacheRuntime({
    module: { default: app, EdgeCache },
    env: {},
  });
  const get = async (path: string) => {
    const response = await runtime.fetch(new URL(path, url).href);
    const body = await response.text();
    await runtime.flush();
    return body;
  };
  assert.equal(await get("/catalog?campaign=x&utm_source=y"), "build");
  assert.equal(await get("/missing"), "live 1");
  assert.equal(await get("/missing"), "live 1");
  assert.equal(runtime.stats("EdgeCache").misses, 0);
  assert.equal(r2.stats.puts, 1);
  assert.equal(assets.stats.fetches, 3);

  assert.equal(await get("/old"), "live 2");
  assert.equal(await get("/data"), "live 3");
  assert.equal(await get("/catalog?filter=x"), "live 4");
  assert.equal(runtime.stats("EdgeCache").misses, 3);
  assert.equal(assets.stats.fetches, 3);
});

test("asset-only misses respect early redirects, directory boundaries, methods and public classification", async () => {
  const assets = createMockAssets({});
  const options: GatewayOptions<{ bound: boolean }, Record<string, never>> = {
    staticDelivery: {
      prerenderPaths: new Set(["/catalog", "/catalog.data", "/api"]),
      assetOnlyPrefixes: ["/assets"],
    },
    getAssets: (env) => (env.bound ? assets.assets : null),
    earlyResponse: (req) =>
      req.url.endsWith("/assets/moved") ? Response.redirect(url) : null,
    classify: (req) => {
      if (req.method === "POST" || req.headers.has("cookie"))
        return { kind: "private" };
      return {
        kind: req.url.endsWith("/api") ? "api" : "html",
        cacheKey: req.url,
        props: {},
        privateOutward: req.headers.has("x-scoped"),
      };
    },
    resolveHtmlEntrypoint: () => ({ fetch: () => html("edge") }),
    resolveApiEntrypoint: () => ({ fetch: () => html("api") }),
    fallbackHtml: async () => html("gateway"),
    fallbackApi: async () => html("gateway-api"),
    handlePrivate: async () => html("private"),
  };
  const gateway = createCloudflareRemixGateway(options);
  const { ctx } = createWaitUntilCollector();
  const get = (path: string, init?: RequestInit, bound = true) =>
    gateway(new Request(new URL(path, url), init), { bound }, ctx);
  assert.equal((await get("/assets/moved")).status, 302);
  assert.equal((await get("/assets/miss", { method: "HEAD" })).status, 404);
  assert.equal(
    await (await get("/assets/miss", { method: "POST" })).text(),
    "private"
  );
  assert.equal(await (await get("/assets-other/file")).text(), "edge");
  assert.equal(await (await get("/api")).text(), "api");
  assert.equal(await (await get("/catalog")).text(), "gateway");
  assert.equal(await (await get("/catalog", {}, false)).text(), "edge");
  assert.equal(await (await get("/catalog.data")).text(), "edge");
  assert.equal(
    await (await get("/catalog", { headers: { cookie: "session=1" } })).text(),
    "private"
  );
  for (const [key, value] of [
    ["x-remix-frame", "true"],
    ["x-remix-target", "info"],
    ["accept", "text/x-component"],
    ["rsc", "1"],
    ["range", "bytes=0-2"],
    ["x-scoped", "1"],
    ["authorization", "Bearer demo"],
  ] as const) {
    const headers = { [key]: value };
    assert.equal(await (await get("/catalog", { headers })).text(), "edge");
  }
  for (const dir of ["", "/", "assets", "/a/*", "/a/../", "/a?x"]) {
    assert.throws(
      () =>
        createCloudflareRemixGateway({
          ...options,
          staticDelivery: { assetOnlyPrefixes: [dir] },
        }),
      /Invalid asset-only directory/
    );
  }
});
