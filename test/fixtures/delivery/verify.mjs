// Runs in the offline consumer installed by package.test.ts. Both the build
// and the bundled Worker must resolve the tarball's public JS entrypoints.
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { Miniflare } from "miniflare";
import {
  createCfCacheConfig,
  estimateCloudflareCost,
  prerenderStaticRoutes,
} from "remix-cloudflare-cache/build";
import { createElement, Frame } from "remix/component";
import { renderToString } from "remix/component/server";
import { build } from "vite-plus";

import { direct, documents, html, site } from "./routes.mjs";

const root = process.cwd();
const directory = join(root, "assets");
const config = createCfCacheConfig({ extraRunWorkerFirst: ["/app/*"] });
await mkdir(join(directory, "app"), { recursive: true });
await writeFile(join(directory, "app/account"), "must not bypass Worker");
await writeFile(join(directory, "bundle.js"), "client");
await writeFile(
  join(directory, "_headers"),
  "/guide\n  X-Guide: static\n/__prerender/*\n  X-File: internal\n"
);
await writeFile(
  join(directory, "_redirects"),
  "/old /guide 301\n/broken /__prerender/missing.html 200\n"
);
const shell = await renderToString(
  createElement(Frame, {
    src: "/frames/saved",
    loading: "lazy",
  })
);
const title = (path) =>
  path === "/shop"
    ? shell
    : `built:${["/catalog", "/edge", "/swr"].includes(path) ? "/guide" : path}`;
const router = site((req) => title(new URL(req.url).pathname));
await prerenderStaticRoutes({
  assetsDir: directory,
  variants: [{ routes: documents, variantPath: "public" }],
  directAssets: { paths: direct, config },
  render: (request) => router.fetch(request),
  requireHtmlEnvelope: true,
  failOnRouteError: true,
});
await build({
  configFile: false,
  logLevel: "error",
  ssr: { noExternal: true },
  build: {
    ssr: join(import.meta.dirname, "worker.mjs"),
    target: "es2023",
    rolldownOptions: {
      external: ["cloudflare:workers", "node:async_hooks"],
      output: { entryFileNames: "worker.mjs" },
    },
  },
});
const contents = await readFile(join(root, "dist/worker.mjs"), "utf8");
const mf = new Miniflare({
  enableDevRegistry: false,
  workers: [
    {
      config: {
        ...config,
        name: "packed-delivery",
        compatibilityDate: "2026-12-01",
        manifest: {
          mainModule: "worker.mjs",
          modules: { "worker.mjs": { type: "esm", contents } },
        },
        assets: { ...config.assets, directory, hasUserWorker: true },
        env: {
          ASSETS: { type: "assets" },
          CACHE: { type: "r2", name: "cache" },
          DB: { type: "d1", name: "db" },
          BUILT_AT: { type: "text", value: String(Date.now() - 600_000) },
        },
      },
    },
  ],
});
const get = (path, init = {}) =>
  mf.dispatchFetch(new URL(path, "https://site.example").href, {
    redirect: "manual",
    ...init,
  });
const meter = async () => (await get("/meter")).json();
const zero = {
  gateway: 0,
  sessionChecks: 0,
  edge: 0,
  gets: 0,
  puts: 0,
  renders: 0,
  rowsRead: 0,
};
const expected = await html(title("/guide")).text();
try {
  const db = await mf.getD1Database("DB");
  await db.exec("CREATE TABLE pages (id INTEGER PRIMARY KEY, title TEXT);");
  await db.exec("INSERT INTO pages VALUES (1, 'updated');");
  for (const path of direct) {
    const r = await get(path);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get("location"), null);
    assert.equal(await r.text(), await html(title(path)).text());
  }
  const head = await get("/guide", { method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get("x-guide"), "static");
  assert.equal(await head.text(), "");
  const old = await get("/old");
  assert.equal(old.status, 301);
  assert.equal(old.headers.get("location"), "/guide");
  const other = await get("https://other.example/guide?lang=fr", {
    headers: {
      cookie: "session=demo",
      authorization: "Bearer demo",
      "x-remix-frame": "true",
      "x-remix-target": "sidebar",
    },
  });
  assert.equal(await other.text(), expected);
  assert.equal(other.headers.get("x-file"), null);
  const etag = other.headers.get("etag");
  assert.ok(etag);
  assert.equal(
    (await get("/guide", { headers: { "if-none-match": etag } })).status,
    304
  );
  assert.equal((await get("/broken")).status, 404);
  assert.equal((await get("/guide", { method: "POST" })).status, 405);
  assert.equal(await (await get("/bundle.js")).text(), "client");
  assert.deepEqual(await meter(), zero);

  // Identical bytes and traffic, with only the delivery policy changing.
  const requests = 1024;
  for (const [path, gateway, edge] of [
    ["/guide", 0, 0],
    ["/catalog", requests, 0],
    ["/edge", requests, requests],
  ]) {
    const before = await meter();
    for (let batch = 0; batch < requests; batch += 32) {
      await Promise.all(
        Array.from({ length: 32 }, async (_, i) => {
          const r = await get(`${path}?utm_source=${batch + i}`);
          assert.equal(r.status, 200);
          assert.equal(r.headers.get("x-store"), gateway ? "PRERENDER" : null);
          assert.equal(await r.text(), expected);
        })
      );
    }
    const after = await meter();
    const delta = Object.fromEntries(
      Object.entries(after).map(([k, v]) => [k, v - before[k]])
    );
    assert.deepEqual(delta, { ...zero, gateway, edge }, path);
    const { billableRequests } = estimateCloudflareCost({
      requests,
      directAssets: requests - delta.gateway,
      additionalRequests: delta.edge,
      workerCacheEnabled: config.cache.enabled,
      cpuMs: 0, // Only compare request counts; local time is not billed CPU.
    });
    assert.equal(billableRequests, gateway + edge);
    console.info(
      `${path}: ${requests} GETs, ${delta.gateway} gateway, ${delta.edge} cached calls, ${billableRequests} counted requests`
    );
  }

  // A real change must exercise the counters that stayed at zero above.
  const stale = await get("/swr");
  assert.equal(stale.headers.get("x-store"), "PRERENDER-STALE");
  assert.match(stale.headers.get("cache-control"), /private, no-store/);
  assert.equal(await stale.text(), expected);
  const fresh = await get("/swr");
  assert.equal(fresh.headers.get("x-store"), "R2-HIT");
  assert.equal(await fresh.text(), await html("updated").text());
  assert.deepEqual(await meter(), {
    gateway: 2 * requests + 2,
    sessionChecks: 0,
    edge: requests,
    gets: 2,
    puts: 1,
    renders: 1,
    rowsRead: 1,
  });

  const privatePage = await get("/catalog", {
    headers: { cookie: "session=demo" },
  });
  assert.match(privatePage.headers.get("cache-control"), /private/);
  assert.equal(await privatePage.text(), await html("signed in").text());
  const catalog = await get("/catalog");
  assert.equal(catalog.headers.get("x-file"), "internal");
  assert.equal(await catalog.text(), expected);
  const beforeMiss = await meter();
  const missing = await get("/assets/missing.js");
  assert.equal(missing.status, 404);
  assert.match(missing.headers.get("cache-control"), /no-store/);
  assert.deepEqual(await meter(), {
    ...beforeMiss,
    gateway: beforeMiss.gateway + 1,
  });
  assert.equal((await get("/go")).status, 302);
  assert.equal(await (await get("/guide")).text(), expected);
  for (const path of [
    "/__prerender/public/guide.html",
    "/guide.data",
    "/app/account",
    "/absent.js",
  ]) {
    const r = await get(path);
    assert.equal(r.status, 404, path);
    await r.arrayBuffer();
  }
  assert.notEqual(await (await get("/guide/")).text(), expected);
  assert.equal((await meter()).gateway, 2 * requests + 11);

  // Fetch exactly the URL emitted by Remix in the public document. A cache
  // hit on the *whole response* would hide whether the component was reused.
  const before = await meter();
  await db.exec("CREATE TABLE saved (owner TEXT PRIMARY KEY, title TEXT);");
  await db.exec("INSERT INTO saved VALUES ('alice','A & B'),('bob','Canvas');");
  const shop = async (cookie) =>
    (await get("/shop", { headers: { cookie } })).text();
  const first = await shop("session=s1");
  assert.equal(first, await shop("session=s2"));
  assert.doesNotMatch(first, /alice|bob|Canvas|A &amp; B/);
  const src = JSON.parse(first.match(/id="rmx-data">(.+?)<\/script>/)[1]).f;
  const [frame] = Object.values(src);
  assert.equal(frame.status, "lazy");
  assert.equal(frame.src, "/frames/saved");
  assert.deepEqual(await meter(), before);
  const saved = async (token, status = 200) => {
    const response = await get(frame.src, {
      headers: {
        cookie: `session=${token}`,
        "x-user-id": "alice",
        "x-remix-frame": "true",
      },
    });
    assert.equal(response.status, status);
    assert.match(response.headers.get("cache-control"), /private.*no-store/);
    assert.equal(response.headers.get("cdn-cache-control"), null);
    if (status === 200)
      assert.equal(response.headers.get("x-robots-tag"), "noindex");
    return response.text();
  };
  assert.equal(await saved("unknown", 401), "Sign in");
  const alice = "<strong>A &amp; B</strong>";
  const bob = "<strong>Canvas</strong>";
  assert.deepEqual(await Promise.all([saved("s1"), saved("s2")]), [alice, bob]);
  for (let i = 0; i < 32; i++) {
    assert.deepEqual(await Promise.all([saved("s2"), saved("s1")]), [
      bob,
      alice,
    ]);
  }
  await db.exec("UPDATE saved SET title = 'Linen' WHERE owner = 'alice';");
  assert.equal(await saved("s3"), "<strong>Linen</strong>");
  assert.equal(await saved("s2"), bob);
  assert.deepEqual(await meter(), {
    ...before,
    gateway: before.gateway + 69,
    sessionChecks: before.sessionChecks + 69,
    renders: before.renders + 3,
    rowsRead: before.rowsRead + 3,
  });
  console.info(
    "/shop: 2 direct shells; 69 session checks, 68 accepted, 3 component renders, 3 D1 rows read, 0 R2 operations, 0 cached calls"
  );

  // Stripping a transient header rebuilds the request with fetch's default
  // redirect mode. The loopback must still let the browser follow Location.
  const beforeRedirect = await meter();
  const moved = await get("/moved", {
    headers: { "x-remix-top-frame-src": "/page" },
  });
  assert.equal(moved.status, 308);
  assert.equal(moved.headers.get("location"), "https://site.example/guide");
  assert.equal((await meter()).edge, beforeRedirect.edge + 1);
} finally {
  await mf.dispose();
}
