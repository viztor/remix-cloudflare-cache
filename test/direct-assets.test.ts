import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, test } from "vite-plus/test";

import { createAlchemyCacheConfig } from "../src/alchemy.ts";
import {
  auditStaticAssetsBudget,
  createCfCacheConfig,
  createWranglerCacheConfig,
  prerenderStaticRoutes,
} from "../src/build.ts";
import type { PrerenderStaticRoutesOptions } from "../src/build.ts";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true });
});

const paths = ["/", "/guide", "/zh/guide", "/tag/buyer%20job"];
const config = createCfCacheConfig({ extraRunWorkerFirst: ["/app/*"] });
const page = (text: string, headers = {}) =>
  new Response(text, { headers: { "content-type": "text/html", ...headers } });

async function fixture(): Promise<
  PrerenderStaticRoutesOptions & { assetsDir: string }
> {
  const assetsDir = await mkdtemp(join(tmpdir(), "direct-assets-"));
  roots.push(assetsDir);
  return {
    assetsDir,
    directAssets: { paths, config },
    variants: [{ routes: [...paths, "/catalog"], variantPath: "public" }],
    render: (request) => page(`built:${new URL(request.url).pathname}`),
  };
}

test("repeat builds emit one rewrite per document for the shared cf and Alchemy topology", async () => {
  const options = await fixture();
  const directory = options.assetsDir;
  await prerenderStaticRoutes(options);
  // A second build into the same tree must not append duplicate rules.
  await prerenderStaticRoutes(options);
  const rules = await readFile(join(directory, "_redirects"), "utf8");
  assert.equal(rules.match(/^\/guide /gm)?.length, 1);
  assert.deepEqual(
    config.assets,
    createAlchemyCacheConfig({ extraRunWorkerFirst: ["/app/*"] }).assets
  );
  assert.equal(config.cache.enabled, false);
});

test("the build withdraws direct routes on opt-out, keeping hand-written redirects", async () => {
  const options = await fixture();
  const file = join(options.assetsDir, "_redirects");
  await writeFile(file, "# owned by site\n/old /guide 301\n");
  await prerenderStaticRoutes({
    ...options,
    directAssets: { paths, config: createWranglerCacheConfig() },
  });
  assert.match(
    await readFile(file, "utf8"),
    /^\/guide \/__prerender\/public\/guide\.html 200$/m
  );
  await prerenderStaticRoutes({ ...options, directAssets: undefined });
  assert.equal(
    await readFile(file, "utf8"),
    "# owned by site\n/old /guide 301\n"
  );
});

test("the upload budget counts the same files before and after rewrite publication", async () => {
  const options = await fixture();
  const dir = options.assetsDir;
  await writeFile(join(dir, "_headers"), "/guide\n  X-Site: true\n");
  await writeFile(join(dir, "_redirects"), "/old /guide 301\n");
  const summary = await prerenderStaticRoutes({
    ...options,
    budget: { maxFiles: 5 },
  });
  assert.equal(summary.budgetReport?.totalFiles, 5);
  assert.equal(
    (await auditStaticAssetsBudget({ dir, maxFiles: 5 })).totalFiles,
    5
  );
  await assert.rejects(
    prerenderStaticRoutes({ ...options, concurrency: NaN }),
    /concurrency/
  );
  await assert.rejects(
    prerenderStaticRoutes({
      ...options,
      variants: [{ routes: [...paths, "/Guide"] }],
    }),
    /duplicate snapshot/i
  );
});

test("a linked _redirects file cannot cause a write to a source asset", async () => {
  const options = await fixture();
  const file = join(options.assetsDir, "_redirects");
  const source = join(options.assetsDir, "source.txt");
  await writeFile(source, "/old /guide 301\n");
  await symlink(source, file);
  await assert.rejects(prerenderStaticRoutes(options), /regular _redirects/);
  assert.equal(await readFile(source, "utf8"), "/old /guide 301\n");
});

test("failed rebuilds never publish a stale rewrite or a query-dependent snapshot", async () => {
  const options = await fixture();
  const file = join(options.assetsDir, "_redirects");
  await prerenderStaticRoutes(options);
  await assert.rejects(
    prerenderStaticRoutes({
      ...options,
      variants: [
        {
          routes: paths,
          createRequest: (path) =>
            new Request(`https://example.org${path}?preview=1`),
        },
      ],
    }),
    /exact public path/
  );
  await assert.rejects(readFile(file), { code: "ENOENT" });
  await writeFile(join(options.assetsDir, "extra.css"), "body{}");
  await assert.rejects(
    prerenderStaticRoutes({ ...options, budget: { maxFiles: 5 } }),
    /budget exceeded/
  );
  await assert.rejects(readFile(file), { code: "ENOENT" });
  await writeFile(join(options.assetsDir, "guide"), "already deployed");
  await assert.rejects(prerenderStaticRoutes(options), /shadow/);
  assert.equal(
    await readFile(join(options.assetsDir, "guide"), "utf8"),
    "already deployed"
  );
});

test("do not publish a rewrite for an ambiguous, missing, private or variant-dependent page", async () => {
  const options = await fixture();
  const file = join(options.assetsDir, "_redirects");
  await assert.rejects(
    prerenderStaticRoutes({
      ...options,
      variants: [
        ...options.variants,
        { variantPath: "fr", routes: ["/guide"] },
      ],
    }),
    /ambiguous/i
  );
  for (const path of [
    "/unbuilt",
    "/wild/*",
    "/:id",
    "/guide?x",
    "/a\n/b",
    "//other",
    "/%2F",
    "/../secret",
    "/__prerender/hidden",
  ]) {
    await assert.rejects(
      prerenderStaticRoutes({
        ...options,
        variants: [{ routes: path === "/unbuilt" ? [] : [path] }],
        directAssets: { paths: [path], config },
      }),
      /direct asset/i
    );
  }
  for (const headers of [
    { vary: "Accept-Language" },
    { "cache-control": "private" },
    { "set-cookie": "sid=1" },
  ]) {
    await assert.rejects(
      prerenderStaticRoutes({ ...options, render: () => page("no", headers) }),
      /failed/i
    );
    await assert.rejects(readFile(file), { code: "ENOENT" });
  }
});

test("fail before cleanup on billing traps, HTML redirects, shadowing and provider limits", async () => {
  const options = await fixture();
  const file = join(options.assetsDir, "_redirects");
  for (const bad of [
    { ...config, cache: { enabled: true } },
    { ...config, exports: { default: { cache: { enabled: true } } } },
    { ...config, entrypoints: { default: { cache: { enabled: true } } } },
    createCfCacheConfig({ htmlHandling: "drop-trailing-slash" }),
    createCfCacheConfig({ prerenderPrefix: null }),
    createCfCacheConfig({ extraRunWorkerFirst: ["/zh/*"] }),
    createWranglerCacheConfig({ notFoundHandling: "single-page-application" }),
    createAlchemyCacheConfig({ extraRunWorkerFirst: ["!/__prerender/*"] }),
    { ...config, assets: { ...config.assets, runWorkerFirst: true } },
  ]) {
    await assert.rejects(
      prerenderStaticRoutes({
        ...options,
        directAssets: { paths, config: bad },
      }),
      /direct asset/i
    );
  }
  for (const manual of [
    "/guide /elsewhere 301\n",
    "/:slug /elsewhere 302\n",
    Array.from({ length: 1997 }, (_, i) => `/old-${i} /guide 301\n`).join(""),
  ]) {
    await writeFile(file, manual);
    await assert.rejects(prerenderStaticRoutes(options), /redirect/i);
    assert.equal(await readFile(file, "utf8"), manual);
  }
});
