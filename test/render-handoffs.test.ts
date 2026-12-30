import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { onTestFinished, test } from "vite-plus/test";

import {
  createStaticFramePrefetch,
  createStaticFrameResolver,
} from "../src/client.ts";
import {
  createCloudflareRemixApp,
  enforceFailClosedEdgeHeaders,
  serveHtmlWithStore,
  serveStaticAsset,
} from "../src/cloudflare.ts";
import { runWithCacheContext } from "../src/index.ts";
import { prerenderStaticRoutes } from "../src/prerender.ts";
import {
  createMockAssets,
  createMockR2Bucket,
  createMockWorkerEntrypointBase,
  createMockWorkersCacheRuntime,
  createWaitUntilCollector,
} from "../src/testing.ts";
import { useClock } from "./clock.ts";

const url = "https://example.org/catalog";

test("an explicit public browser policy cannot override a restricted edge policy", () => {
  for (const name of ["cdn-cache-control", "cloudflare-cdn-cache-control"]) {
    const guarded = enforceFailClosedEdgeHeaders(
      html("private", {
        "cache-control": "public, max-age=60",
        [name]: "no-store",
        "cache-tag": "article",
      })
    );
    assert.equal(guarded.headers.get("cache-control"), "private, no-store");
    assert.equal(guarded.headers.has("cache-tag"), false);
  }
});

test("only explicitly keyed edge variants stay public", () => {
  for (const [vary, expected] of [
    ["*", false],
    ["Cookie, X-Store", false],
    ["X-Store, *", false],
    ["Origin", true],
    ["X-Store, x-store", true],
    ["Host", true],
  ] as const) {
    const response = enforceFailClosedEdgeHeaders(
      html("catalog", {
        vary,
        "access-control-allow-origin": "https://shop.example",
        "cache-control": "public, max-age=60",
        "cache-tag": "catalog",
      }),
      { preserveVaryHeaders: ["x-store", "*"] }
    );
    assert.equal(
      response.headers.get("cache-control"),
      expected ? "public, max-age=60" : "private, no-store",
      vary
    );
    assert.equal(response.headers.has("cache-tag"), expected, vary);
  }
});

test("Worker cache hits advance Age and cannot restart the TTL at the isolate", async () => {
  const advance = useClock();
  let renders = 0;
  const app = createCloudflareRemixApp({
    isolateCache: { maxTtlSec: 2 },
    resolveProps: () => ({}),
    rules: [
      {
        name: "catalog",
        match: "/catalog",
        kind: "html",
        storage: "edge-only",
        life: "hours",
      },
    ],
    htmlRouter: {
      fetch: () =>
        html(String(++renders), {
          age: "2",
          "cdn-cache-control": "public, max-age=5",
          etag: `"${renders}"`,
        }),
    },
  });
  const { EdgeCache } = app.createEntrypoints(createMockWorkerEntrypointBase());
  const runtime = createMockWorkersCacheRuntime({
    module: { default: app, EdgeCache },
    env: {},
  });
  assert.equal(await (await runtime.fetch(url)).text(), "1");
  advance(2000);
  const conditional = await runtime.fetch(
    new Request(url, { headers: { "if-none-match": 'W/"1"' } })
  );
  assert.equal(conditional.status, 304);
  assert.equal(conditional.body, null);
  assert.equal(conditional.headers.get("age"), "4");
  advance(1000);
  assert.equal(await (await runtime.fetch(url)).text(), "2");
  assert.equal(runtime.stats("EdgeCache").hits, 1);
});

test("a CORS edge hit only reuses the matching origin", async () => {
  const app = createCloudflareRemixApp({
    isolateCache: { enabled: false },
    resolveProps: () => ({}),
    rules: [
      {
        name: "catalog",
        match: "/catalog",
        kind: "html",
        storage: "edge-only",
        life: "hours",
      },
    ],
    htmlRouter: {
      fetch: (request) =>
        html("catalog", {
          vary: "Origin",
          "access-control-allow-origin": request.headers.get("origin")!,
        }),
    },
  });
  const { EdgeCache } = app.createEntrypoints(createMockWorkerEntrypointBase());
  const runtime = createMockWorkersCacheRuntime({
    module: { default: app, EdgeCache },
    env: {},
  });
  for (const origin of [
    "https://one.example",
    "https://one.example",
    "https://two.example",
  ]) {
    const res = await runtime.fetch(new Request(url, { headers: { origin } }));
    assert.equal(res.headers.get("access-control-allow-origin"), origin);
    assert.equal(await res.text(), "catalog");
  }
  assert.equal(runtime.stats("EdgeCache").hits, 1);
});

function html(body: string, headers?: Record<string, string>) {
  return new Response(body, {
    headers: { "content-type": "text/html; charset=utf-8", ...headers },
  });
}

async function assetRoot() {
  const root = await mkdtemp(join(tmpdir(), "remix-render-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  return root;
}

test("incremental builds withdraw rejected documents and frames without touching other snapshots", async () => {
  const assetsDir = await assetRoot();
  const rejected: Record<string, Record<string, string>> = {
    "/profile": { "cache-control": "private" },
    "/token": { "set-cookie": "user=1" },
    "/draft": { "cdn-cache-control": "no-store" },
    "/account": { "cloudflare-cdn-cache-control": "no-cache" },
    "/variant": { vary: "*" },
    "/session": { vary: "Accept-Encoding, Cookie" },
    "/language": { vary: "Accept-Language" },
    "/credentials": { vary: "authorization" },
    "/json": { "content-type": "application/json" },
    "/similar": { "content-type": "text/html-fake" },
  };
  const routes = Object.keys(rejected);
  const build = (paths: string[], initial: boolean, strict = false) =>
    prerenderStaticRoutes({
      assetsDir,
      variants: [{ paths }],
      staticFrames: [{ target: "pane", routes: paths }],
      cleanOutDir: false,
      failOnRouteError: strict,
      render: (request) =>
        initial
          ? html("public")
          : html("sensitive", rejected[new URL(request.url).pathname]),
    });
  await build([...routes, "/keep"], true);
  const result = await build(routes, false);
  assert.equal(result.built, 0);
  assert.equal(result.failures.length, routes.length * 2);
  for (const path of [...routes, "/keep"]) {
    for (const file of [
      `__prerender${path}.html`,
      `_frames/pane${path}/index.html`,
    ]) {
      assert.equal(existsSync(join(assetsDir, file)), path === "/keep", file);
    }
  }
  await assert.rejects(
    build(["/profile", "/json"], false, true),
    /4 route\(s\) failed/
  );
});

test("snapshot requests must be anonymous full GETs, including custom frames", async () => {
  const assetsDir = await assetRoot();
  const fields = [
    "cookie",
    "authorization",
    "proxy-authorization",
    "cf-access-jwt-assertion",
    "range",
  ];
  const result = await prerenderStaticRoutes({
    assetsDir,
    variants: fields.map((field) => ({
      paths: [`/${field}`],
      headers: { [field]: "sensitive" },
    })),
    staticFrames: [
      {
        target: "pane",
        routes: ["/credential", "/mutation", "/public"],
        createRequest: (route) =>
          new Request(new URL(route, url), {
            method: route === "/mutation" ? "POST" : "GET",
            headers: route === "/credential" ? { cookie: "sensitive" } : {},
          }),
      },
    ],
    render: (req) =>
      html(
        `${new URL(req.url).pathname}:${req.headers.get("x-remix-frame")}:${req.headers.get("x-remix-target")}`
      ),
  });
  assert.equal(result.skipped, fields.length + 2);
  assert.equal(result.built, 1);
  assert.equal(
    await readFile(join(assetsDir, "_frames/pane/public/index.html"), "utf8"),
    "/public:true:pane"
  );
});

test("strict document validation accepts fragment-only frames in the same build", async () => {
  const assetsDir = await assetRoot();
  const result = await prerenderStaticRoutes({
    assetsDir,
    requireHtmlEnvelope: true,
    failOnRouteError: true,
    variants: [{ paths: ["/catalog"] }],
    staticFrames: [{ target: "pane", routes: ["/catalog"] }],
    render: (req) =>
      html(
        req.headers.has("x-remix-target")
          ? "<main>pane</main>"
          : "<!doctype html><html>catalog</html>"
      ),
  });
  assert.equal(result.built, 2);
  assert.equal(
    await readFile(join(assetsDir, "_frames/pane/catalog/index.html"), "utf8"),
    "<main>pane</main>"
  );
});

test("custom document requests cannot put frames or data into a document snapshot", async () => {
  const assetsDir = await assetRoot();
  const variants = [
    { paths: ["/pane"], headers: { "x-remix-frame": "true" } },
    { paths: ["/target"], headers: { "x-remix-target": "pane" } },
    { paths: ["/component"], headers: { accept: "Text/X-Component" } },
    { paths: ["/rsc"], headers: { rsc: "1" } },
    { paths: ["/catalog.data"] },
  ] as const;
  let renders = 0;
  const result = await prerenderStaticRoutes({
    assetsDir,
    variants,
    render: () => html(String(++renders)),
  });
  assert.equal(result.skipped, variants.length);
  assert.equal(renders, 0);
});

test("direct HTML stores bypass document assets for other representations", async () => {
  const assets = createMockAssets({ "/__prerender/en/catalog.html": "static" });
  for (const [name, value] of [
    ["x-remix-frame", "true"],
    ["x-remix-target", "side"],
    ["accept", "TEXT/X-COMPONENT"],
    ["rsc", "1"],
  ] as const) {
    const response = await serveHtmlWithStore(
      new Request(url, { headers: { [name]: value } }),
      {
        assets: assets.assets,
        variantPath: "en",
        cacheKey: name,
        isPrerenderEligible: () => true,
        policyFor: () => ({
          freshSec: 60,
          staleSec: 0,
          staleIfErrorSec: 0,
          browser: "max-age=0",
        }),
      },
      async () => html("live")
    );
    assert.equal(await response.text(), "live");
  }
  assert.equal(assets.stats.fetches, 0);
});

test("a failed incremental render cannot leave the previous file in the upload directory", async () => {
  const assetsDir = await assetRoot();
  const options = {
    assetsDir,
    cleanOutDir: false,
    failOnRouteError: true,
    variants: [{ paths: ["/catalog"] }],
    staticFrames: [{ target: "pane", routes: ["/catalog"] }],
  };
  await prerenderStaticRoutes({ ...options, render: () => html("previous") });
  await assert.rejects(
    prerenderStaticRoutes({
      ...options,
      render: (request) => {
        if (request.headers.has("x-remix-target"))
          throw new Error("frame render failed");
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.error(new Error("document stream interrupted"));
            },
          }),
          { headers: { "content-type": "text/html" } }
        );
      },
    }),
    /2 route\(s\) failed/
  );
  assert.equal(existsSync(join(assetsDir, "__prerender/catalog.html")), false);
  assert.equal(
    existsSync(join(assetsDir, "_frames/pane/catalog/index.html")),
    false
  );
});

test("unsafe output prefixes are rejected before cleanup", async () => {
  const root = await assetRoot();
  await prerenderStaticRoutes({
    assetsDir: root,
    variants: [{ paths: ["/keep"] }],
    render: () => html("keep"),
  });
  for (const options of [
    { assetsDir: join(root, "nested"), prefix: "../__prerender" },
    { assetsDir: join(root, "absolute"), prefix: "//__prerender" },
    { assetsDir: join(root, "relative"), prefix: "__prerender" },
    {
      assetsDir: root,
      staticFrames: [{ prefix: "/.", target: "__prerender", routes: [] }],
    },
  ]) {
    await assert.rejects(
      prerenderStaticRoutes({
        ...options,
        variants: [],
        render: () => html(""),
      }),
      /prefix/i
    );
    assert.equal(
      await readFile(join(root, "__prerender/keep.html"), "utf8"),
      "keep"
    );
  }
});

test("relative route names map to the same files used by runtime URL paths", async () => {
  const assetsDir = await assetRoot();
  await prerenderStaticRoutes({
    assetsDir,
    variants: [{ paths: ["catalog"] }],
    staticFrames: [{ target: "pane", routes: ["catalog"] }],
    render: (req) => html(new URL(req.url).pathname),
  });
  for (const path of [
    "__prerender/catalog.html",
    "_frames/pane/catalog/index.html",
  ]) {
    assert.equal(await readFile(join(assetsDir, path), "utf8"), "/catalog");
  }
});

test("conflicting snapshot paths fail before cleanup or rendering", async () => {
  const assetsDir = await assetRoot();
  await prerenderStaticRoutes({
    assetsDir,
    variants: [{ paths: ["/keep"] }],
    render: () => html("keep"),
  });
  let renders = 0;
  for (const options of [
    { variants: [{ paths: ["/", "/index"] }] },
    {
      variants: [
        { paths: ["/zh/about"] },
        { variantPath: "zh", paths: ["/about"] },
      ],
    },
    {
      variants: [],
      staticFrames: [{ target: "pane", routes: ["/a%20b", "/a b"] }],
    },
  ]) {
    await assert.rejects(
      prerenderStaticRoutes({
        assetsDir,
        ...options,
        render: () => html(String(++renders)),
      }),
      /duplicate snapshot/i
    );
  }
  assert.equal(renders, 0);
  assert.equal(
    await readFile(join(assetsDir, "__prerender/keep.html"), "utf8"),
    "keep"
  );
});

test("on-demand rendering bypasses immutable assets and reads neither R2 nor the tag manifest by default", async () => {
  const r2 = createMockR2Bucket();
  const assets = createMockAssets({ "/__prerender/catalog.html": "deployed" });
  const wait = createWaitUntilCollector();
  let renders = 0;
  async function get(force = false, useAssets = true) {
    const res = await runWithCacheContext(
      {
        isolated: true,
        isOnDemandRevalidate: force,
        execCtx: wait.ctx,
        r2: r2.bucket,
      },
      () =>
        serveHtmlWithStore(
          new Request(url),
          {
            cacheKey: "catalog",
            assets: useAssets ? assets.assets : false,
            variantPath: "",
            isPrerenderEligible: () => true,
            tagsFor: () => ["catalog"],
            policyFor: () => ({
              freshSec: 60,
              staleSec: 0,
              staleIfErrorSec: 0,
              browser: "max-age=0",
            }),
          },
          async () => html(`live ${++renders}`)
        )
    );
    await wait.flush();
    return res.text();
  }
  assert.equal(await get(), "deployed");
  assert.equal(await get(true), "live 1");
  assert.equal(await get(true), "live 2");
  assert.deepEqual(
    [assets.stats.fetches, r2.stats.gets, r2.stats.puts],
    [1, 0, 2]
  );
  assert.equal(await get(), "deployed");
  assert.equal(await get(false, false), "live 2");
  assert.equal(renders, 2);
});

test("static asset cache stamping respects origin restrictions", async () => {
  for (const [name, value] of [
    ["cache-control", "private"],
    ["set-cookie", "user=1"],
    ["vary", "*"],
    ["cloudflare-cdn-cache-control", "no-store"],
  ] as const) {
    const res = await serveStaticAsset(
      {
        fetch: async () =>
          html("profile", { [name]: value, "cache-tag": "public" }),
      },
      new Request(url),
      { cache: { edgeFreshSec: 60 } }
    );
    assert.equal(res?.headers.get("cache-control"), "private, no-store");
    assert.equal(res.headers.has("cdn-cache-control"), false);
    assert.equal(res.headers.has("cache-tag"), false);
  }
});

test("browser prefetch and frame resolution hit real emitted assets with htmlHandling: none", async () => {
  const assetsDir = await assetRoot();
  const routes = ["/", "/about", "/buyer%20job", "/材料/棉"];
  await prerenderStaticRoutes({
    assetsDir,
    variants: [],
    staticFrames: [{ target: "pane", routes }],
    render: (request) => html(new URL(request.url).pathname),
  });
  const seen: string[] = [];
  const options = {
    staticFrames: ["pane"],
    htmlHandling: "none" as const,
    fetchImpl: async (input: RequestInfo | URL) => {
      const location = new URL(
        input instanceof Request ? input.url : input,
        url
      );
      seen.push(location.search);
      return html(await readFile(join(assetsDir, location.pathname), "utf8"));
    },
  };
  const prefetch = createStaticFramePrefetch(options);
  const resolve = createStaticFrameResolver(options);
  for (const route of routes) {
    const href = `${route}?lang=en#section`;
    await prefetch({ href, target: "pane" });
    const content = await resolve(href, { target: "pane" });
    assert.equal(
      await new Response(content).text(),
      new URL(route, url).pathname
    );
  }
  assert.deepEqual(seen, Array(routes.length * 2).fill("?lang=en"));
});

test("a withdrawn or invalid frame resolves through the public route once", async () => {
  for (const status of [404, 503, 200]) {
    const seen: string[] = [];
    const resolve = createStaticFrameResolver({
      staticFrames: ["pane"],
      htmlHandling: "none",
      origin: new URL(url).origin,
      fetchImpl: async (input, init) => {
        const headers = new Headers(init?.headers);
        assert.equal(headers.get("x-remix-frame"), "true");
        assert.equal(headers.get("x-remix-target"), "pane");
        seen.push(input instanceof Request ? input.url : input.toString());
        return seen.length === 1
          ? new Response("not a frame", { status })
          : html("live");
      },
    });
    const result = await resolve("/catalog?tab=1", { target: "pane" });
    assert.equal(await new Response(result).text(), "live");
    assert.deepEqual(seen, [
      "/_frames/pane/catalog/index.html?tab=1",
      `${url}?tab=1`,
    ]);
  }
});

test("a failed static frame fetch uses the custom resolver unless navigation was aborted", async () => {
  const controller = new AbortController();
  const options = { target: "pane", signal: controller.signal };
  let calls = 0;
  const resolve = createStaticFrameResolver({
    staticFrames: ["pane"],
    fetchImpl: async () => {
      controller.signal.throwIfAborted();
      throw new TypeError("offline");
    },
    fallbackResolveFrame: async (src, init) => {
      calls++;
      assert.equal(src, url);
      assert.equal(init, options);
      return "fallback";
    },
  });
  assert.equal(await resolve(url, options), "fallback");
  controller.abort();
  await assert.rejects(resolve(url, options), { name: "AbortError" });
  assert.equal(calls, 1);
});

test("static fallback never sends frame context to another origin", async () => {
  let calls = 0;
  const resolve = createStaticFrameResolver({
    staticFrames: ["pane"],
    origin: "https://example.org",
    fetchImpl: async () => {
      calls++;
      return new Response(null, { status: 404 });
    },
  });
  await assert.rejects(
    resolve("https://other.example/catalog", {
      target: "pane",
      topFrameSrc: "/account",
    }),
    /same-origin/
  );
  assert.equal(calls, 1);
});

function deploy(
  id: string,
  r2 = createMockR2Bucket(),
  assets = createMockAssets(),
  varyByUnnamedFrame = true
) {
  const app = createCloudflareRemixApp({
    resolveProps: () => ({ locale: "en" }),
    getBucket: () => r2.bucket,
    getAssets: () => assets.assets,
    varyByUnnamedFrame,
    rules: [
      {
        name: "catalog",
        match: "/catalog",
        kind: "html",
        storage: "prerender-and-r2",
        life: "hours",
      },
    ],
    htmlRouter: { fetch: () => html(`doc ${id}`) },
    frameRouter: { fetch: () => html(`frame ${id}`) },
  });
  const { EdgeCache } = app.createEntrypoints(createMockWorkerEntrypointBase());
  return createMockWorkersCacheRuntime({
    module: { default: app, EdgeCache },
    env: { CF_VERSION_METADATA: { id } },
  });
}

test("implicit Worker version rotates R2 for documents and named frames, including rollback", async () => {
  const r2 = createMockR2Bucket();
  for (const version of ["a", "b", "a"]) {
    const runtime = deploy(version, r2);
    const doc = await runtime.fetch(url);
    const frame = await runtime.fetch(
      new Request(url, {
        headers: { "x-remix-frame": "true", "x-remix-target": "pane" },
      })
    );
    await runtime.flush();
    assert.deepEqual(await Promise.all([doc.text(), frame.text()]), [
      `doc ${version}`,
      `frame ${version}`,
    ]);
  }
  assert.equal(r2.stats.puts, 4);
});

test("a malformed static asset falls through to R2 before SSR", async () => {
  const r2 = createMockR2Bucket();
  const warm = deploy("a", r2);
  assert.equal(await (await warm.fetch(url)).text(), "doc a");
  await warm.flush();
  const assets = createMockAssets({
    "/__prerender/en/catalog.html": {
      body: "{}",
      contentType: "application/json",
    },
  });
  const res = await deploy("a", r2, assets).fetch(url);
  assert.equal(res.headers.get("x-remix-cache-store"), "R2-HIT");
  assert.equal(await res.text(), "doc a");
});

test("only documents can use document snapshots; explicit unnamed-frame folding still works", async () => {
  const assets = createMockAssets({ "/__prerender/en/catalog.html": "static" });
  const runtime = deploy("a", undefined, assets);
  const unnamed = { "x-remix-frame": "true" };
  const cases: [Record<string, string>, string][] = [
    [{}, "static"],
    [unnamed, "frame a"],
    [{ ...unnamed, "x-remix-target": "pane" }, "frame a"],
    [{ accept: "text/x-component" }, "frame a"],
    [{ accept: "Text/X-Component" }, "frame a"],
    [{ rsc: "1" }, "frame a"],
  ];
  for (const [headers, expected] of cases) {
    const res = await runtime.fetch(new Request(url, { headers }));
    assert.equal(await res.text(), expected);
  }
  assert.equal(assets.stats.fetches, 1);
  const folded = await deploy("a", undefined, assets, false).fetch(
    new Request(url, { headers: unnamed })
  );
  assert.equal(await folded.text(), "static");
});

test("document and frame variants advertise the same selection headers to downstream caches", async () => {
  const runtime = deploy("a");
  for (const frame of [false, true]) {
    const res = await runtime.fetch(
      frame ? new Request(url, { headers: { "x-remix-frame": "true" } }) : url
    );
    const vary = res.headers.get("vary")?.toLowerCase().split(/,\s*/);
    for (const field of ["x-remix-target", "x-remix-frame", "accept", "rsc"])
      assert.ok(vary?.includes(field), field);
  }
});

for (const isolateCache of [true, false]) {
  test(`unkeyed Vary cannot leak through EdgeCache or coalescing (isolateCache=${isolateCache})`, async () => {
    const app = createCloudflareRemixApp({
      isolateCache,
      resolveProps: () => ({}),
      rules: [
        {
          name: "catalog",
          match: "/catalog",
          kind: "html",
          storage: "edge-only",
          life: "hours",
        },
      ],
      htmlRouter: {
        fetch: (req) => html(req.headers.get("x-store")!, { vary: "X-Store" }),
      },
    });
    const { EdgeCache } = app.createEntrypoints(
      createMockWorkerEntrypointBase()
    );
    const runtime = createMockWorkersCacheRuntime({
      module: { default: app, EdgeCache },
      env: {},
    });
    const get = async (store: string) =>
      (
        await runtime.fetch(new Request(url, { headers: { "x-store": store } }))
      ).text();
    assert.deepEqual(await Promise.all([get("north"), get("south")]), [
      "north",
      "south",
    ]);
    assert.equal(await get("east"), "east");
    assert.equal(runtime.stats("EdgeCache").size, 0);
  });
}
