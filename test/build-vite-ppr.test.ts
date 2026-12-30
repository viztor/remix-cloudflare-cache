import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { test } from "vite-plus/test";

import {
  auditClientEntries,
  auditStaticAssetsBudget,
  auditWorkerBundleExports,
  CLOUDFLARE_MAX_STATIC_ASSET_BYTES,
  CLOUDFLARE_MAX_STATIC_ASSETS,
  extractStaticEsmExports,
  precompileRemixAssets,
  prerenderStaticRoutes,
  verifyWorkerModuleExports,
} from "../src/build.ts";
import {
  createCloudflareEntrypoints,
  createCloudflareRemixApp,
  createEntrypointResolvers,
  escapeTemplateContent,
  extractFrameSlotIds,
  formatRemixFrameTemplate,
  resetApiStoreState,
  resetHtmlStoreState,
  resetScopedStoreState,
  servePprHtml,
} from "../src/cloudflare.ts";
import {
  defineCacheRules,
  resetDataCache,
  resetTagManifest,
} from "../src/index.ts";
import {
  createMockR2Bucket,
  createMockWorkerEntrypointBase,
  createMockWorkersCacheRuntime,
} from "../src/testing.ts";
import {
  createViteSsrPrerenderServer,
  discoverPitlaneManifest,
  remixCacheVite,
  rewriteTopLevelClientEntries,
  withViteSsrPrerenderServer,
} from "../src/vite.ts";

test("precompileRemixAssets confines output paths and strips URL queries", async () => {
  const root = await mkdtemp(join(tmpdir(), "asset-precompile-"));
  try {
    const outDir = join(root, "public");
    await mkdir(outDir, { recursive: true });
    const server = (assets: { url: string }[]) => ({
      async getAssets() {
        return assets;
      },
      async fetch(request: Request) {
        const path = new URL(request.url).pathname;
        return path.endsWith(".js")
          ? new Response("export default 1", {
              headers: { "content-type": "text/javascript" },
            })
          : null;
      },
    });
    for (const badUrl of [
      "/../escaped.js",
      "/%2e%2e/escaped.js",
      "/assets/..%5Cescaped.js",
      "//cdn.example/assets/app.js",
    ]) {
      const unsafe = await precompileRemixAssets(server([{ url: badUrl }]), {
        outDir,
        clean: false,
      });
      assert.equal(unsafe.failures.length, 1, badUrl);
      assert.equal(existsSync(join(root, "escaped.js")), false);
    }

    for (const badBase of ["/", "", "/../assets", "/assets//x", "/a?b"]) {
      await assert.rejects(
        () => precompileRemixAssets(server([]), { outDir, basePath: badBase }),
        /Unsafe asset basePath/
      );
    }
    assert.equal(existsSync(outDir), true);

    const queried = await precompileRemixAssets(
      server([{ url: "/assets/app.js?v=1" }]),
      { outDir, basePath: "/assets" }
    );
    assert.equal(queried.failures.length, 0);
    assert.equal(existsSync(join(outDir, "assets/app.js")), true);
    assert.equal(existsSync(join(outDir, "assets/app.js?v=1")), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("prerender cleanup refuses unrelated existing files and ancestors of cwd", async () => {
  const root = await mkdtemp(join(tmpdir(), "prerender-guard-"));
  try {
    const outDir = join(root, "output");
    await mkdir(outDir, { recursive: true });
    await writeFile(join(outDir, "robots.txt"), "keep");
    await writeFile(join(outDir, "index.html"), "keep");
    await assert.rejects(
      () =>
        prerenderStaticRoutes({
          outDir,
          variants: [{ paths: ["/about"] }],
          render: () =>
            new Response("<!DOCTYPE html><html>ok</html>", {
              headers: { "content-type": "text/html" },
            }),
        }),
      /contains existing files/
    );
    assert.equal(await readFile(join(outDir, "robots.txt"), "utf8"), "keep");
    assert.equal(await readFile(join(outDir, "index.html"), "utf8"), "keep");

    await assert.rejects(
      () =>
        prerenderStaticRoutes({
          outDir: join(process.cwd(), ".."),
          variants: [{ paths: ["/about"] }],
          render: () => new Response("<!DOCTYPE html><html>ok</html>"),
        }),
      /unsafe prerender outDir/
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Vite fs guard keeps user deny paths but unblocks transitive JS/TS config imports", () => {
  const guard = remixCacheVite().find(
    (plugin) => plugin.name === "remix-cache:cloudflare-fs-guard"
  ) as
    | {
        config?: {
          handler?: (config: { server: { fs: { deny: string[] } } }) => void;
        };
      }
    | undefined;
  assert.ok(guard?.config?.handler);
  const config = {
    server: {
      fs: {
        deny: [
          "/project/secrets.json",
          "/project/.env",
          "/project/.envrc",
          "/project/id_rsa",
          "/project/cloudflare.config.ts",
          "/project/cache.config.ts",
          "/project/src/shared.ts",
        ],
      },
    },
  };
  guard.config.handler(config);
  assert.deepEqual(config.server.fs.deny, [
    "/project/secrets.json",
    "/project/.env",
    "/project/.envrc",
    "/project/id_rsa",
    "/project/cloudflare.config.ts",
  ]);
});

test("createCloudflareEntrypoints + createMockWorkersCacheRuntime simulate 2-lane EdgeCache default AND 3-lane opt-in", async () => {
  resetDataCache();
  resetHtmlStoreState();
  resetApiStoreState();
  resetScopedStoreState();
  resetTagManifest();

  const WorkerEntrypointBase = createMockWorkerEntrypointBase();
  const r2 = createMockR2Bucket();
  let htmlRenders = 0;
  let dataRenders = 0;

  // 1. Default 2-lane (`default` + `EdgeCache`) partitions UI (version-scoped) & API (survives UI deploy!)
  const twoLaneApp = createCloudflareRemixApp<
    { CACHE: typeof r2.bucket; VER: string },
    { locale: string }
  >({
    config: { namespace: "rt-sim-2" },
    resolveProps: () => ({ locale: "en" }),
    getBucket: (e) => e.CACHE,
    getVersionId: (e) => e.VER,
    rules: [
      {
        name: "pages",
        match: "/co/:slug",
        kind: "html",
        storage: "r2",
        query: "ignore",
        life: "hours",
        tags: ({ params }) => [`co:${params.slug}`],
      },
      {
        name: "og-png",
        match: "/og/:slug.png",
        kind: "api",
        storage: "edge-and-r2",
        scope: "public-ignore-auth",
        query: "ignore",
        life: "days",
        tags: ({ params }) => [`co:${params.slug}`],
      },
    ],
    htmlRouter: {
      fetch() {
        htmlRenders += 1;
        return new Response(`<h1>Render #${htmlRenders}</h1>`, {
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      },
    },
    dataRouter: {
      fetch() {
        dataRenders += 1;
        const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, dataRenders]);
        return new Response(bytes, {
          headers: { "content-type": "image/png" },
        });
      },
    },
  });

  const { EdgeCache } = twoLaneApp.createEntrypoints(WorkerEntrypointBase);
  assert.equal(EdgeCache.name, "EdgeCache");
  const twoLaneModule = { default: twoLaneApp, EdgeCache };
  assert.equal(verifyWorkerModuleExports(twoLaneModule).ok, true);

  const env2 = { CACHE: r2.bucket, VER: "deploy-v1" };
  const rt2 = createMockWorkersCacheRuntime({
    module: twoLaneModule,
    env: env2,
  });

  const p1 = await rt2.fetch("https://example.com/co/acme");
  const og1 = await rt2.fetch("https://example.com/og/acme.png");
  await rt2.flush();
  assert.equal(p1.headers.get("cf-cache-status"), "MISS");
  assert.equal(og1.headers.get("cf-cache-status"), "MISS");
  assert.equal(await p1.text(), "<h1>Render #1</h1>");
  assert.deepEqual(
    new Uint8Array(await og1.arrayBuffer()),
    new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1])
  );

  // Repeat requests HIT EdgeCache with 0 renders
  const p2 = await rt2.fetch("https://example.com/co/acme");
  const og2 = await rt2.fetch("https://example.com/og/acme.png");
  assert.equal(p2.headers.get("cf-cache-status"), "HIT");
  assert.equal(og2.headers.get("cf-cache-status"), "HIT");
  assert.equal(htmlRenders, 1);
  assert.equal(dataRenders, 1);
  assert.equal(rt2.stats("EdgeCache").hits, 2);

  // Deploy UI v2: HTML auto-rotates via `ctx.props.__remixCacheVersion`, while API/OG stays HIT!
  env2.VER = "deploy-v2";
  const pV2 = await rt2.fetch("https://example.com/co/acme");
  const ogV2 = await rt2.fetch("https://example.com/og/acme.png");
  await rt2.flush();
  assert.equal(pV2.headers.get("cf-cache-status"), "MISS");
  assert.equal(await pV2.text(), "<h1>Render #2</h1>");
  assert.equal(ogV2.headers.get("cf-cache-status"), "HIT");
  assert.equal(dataRenders, 1);

  // 2. Optional 3-lane isolation (`PageCache` + `DataCache`) still works cleanly!
  let threeHtml = 0;
  let threeData = 0;
  const threeLaneApp = createCloudflareRemixApp<
    { CACHE: typeof r2.bucket; VER: string },
    { locale: string }
  >({
    config: { namespace: "rt-sim-3" },
    entrypoints: { page: "PageCache", data: "DataCache" },
    resolveProps: () => ({ locale: "en" }),
    getBucket: (e) => e.CACHE,
    getVersionId: (e) => e.VER,
    rules: [
      {
        name: "pages",
        match: "/co/:slug",
        kind: "html",
        storage: "r2",
        query: "ignore",
        life: "hours",
        tags: ({ params }) => [`co:${params.slug}`],
      },
      {
        name: "og-png",
        match: "/og/:slug.png",
        kind: "api",
        storage: "edge-and-r2",
        scope: "public-ignore-auth",
        query: "ignore",
        life: "days",
        tags: ({ params }) => [`co:${params.slug}`],
      },
    ],
    htmlRouter: {
      fetch() {
        threeHtml += 1;
        return new Response(`<h1>3L #${threeHtml}</h1>`, {
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      },
    },
    dataRouter: {
      fetch() {
        threeData += 1;
        return new Response(
          new Uint8Array([0x89, 0x50, 0x4e, 0x47, threeData]),
          {
            headers: { "content-type": "image/png" },
          }
        );
      },
    },
  });

  const { PageCache, DataCache } =
    threeLaneApp.createEntrypoints(WorkerEntrypointBase);
  assert.equal(PageCache.name, "PageCache");
  assert.equal(DataCache?.name, "DataCache");
  const threeModule = { default: threeLaneApp, PageCache, DataCache };
  assert.equal(
    verifyWorkerModuleExports(threeModule, {
      pageEntrypoint: "PageCache",
      dataEntrypoint: "DataCache",
    }).ok,
    true
  );

  const rt3 = createMockWorkersCacheRuntime({
    module: threeModule,
    env: { CACHE: r2.bucket, VER: "v1" },
    pageEntrypoint: "PageCache",
    dataEntrypoint: "DataCache",
  });
  await rt3.fetch("https://example.com/co/acme");
  await rt3.fetch("https://example.com/og/acme.png");
  await rt3.flush();
  await rt3.purge("DataCache", { tags: ["co:acme"] });
  const p3 = await rt3.fetch("https://example.com/co/acme");
  assert.equal(p3.headers.get("cf-cache-status"), "HIT");
  assert.equal(threeHtml, 1);

  // Also test 2-lane custom entrypoint names
  const custom = createCloudflareEntrypoints(WorkerEntrypointBase, {
    edgeEntrypoint: "HtmlEdge",
    handleHtml: () => new Response("ok"),
  });
  assert.equal(custom.HtmlEdge.name, "HtmlEdge");
  const customResolvers = createEntrypointResolvers({
    edgeEntrypoint: "HtmlEdge",
  });
  assert.equal(
    customResolvers.resolveApiEntrypoint({ waitUntil: () => {} }, {}),
    null
  );
});

test("remix-cloudflare-cache/build verifies static ESM exports, client entries, and no-Vite remix/assets precompilation", async () => {
  const tmp = await mkdtemp(join(tmpdir(), "remix-cache-build-test-"));
  try {
    // 1. Comment/string/regex-aware static ESM export extraction (including quotes inside regex literals like /['"&<>]/g)
    const sampleBundle = `
      // export class FakeFromComment {}
      const esc = (s) => s.replace(/['"&<>]/g, "").replace(/\\/\\*.*\\*\\//g, "");
      const tmpl = \`value=\${esc("}")}\`;
      const doc = "export const FakeFromString = 1;";
      export const { PageCache, DataCache } = make();
      export default { fetch() {} };
    `;
    assert.deepEqual(extractStaticEsmExports(sampleBundle), [
      "DataCache",
      "PageCache",
      "default",
    ]);

    // Minified back-to-back export blocks + type-only exports must parse cleanly
    const minifiedBundle =
      "var a=class{},b={fetch(){}};export type { Foo };export{type Bar,a as EdgeCache}export{b as default}";
    assert.deepEqual(extractStaticEsmExports(minifiedBundle), [
      "EdgeCache",
      "default",
    ]);

    const bundleOk = join(tmp, "worker-ok.js");
    await writeFile(
      bundleOk,
      `var d = {}; export { b as EdgeCache, d as default };\n`,
      "utf8"
    );
    const okAudit = auditWorkerBundleExports(bundleOk);
    assert.equal(okAudit.ok, true);
    assert.deepEqual(okAudit.declaredEntrypoints, ["EdgeCache"]);

    // Durable Object export contract check (`tenantEpochDo: true`)
    const failDoAudit = auditWorkerBundleExports(bundleOk, {
      tenantEpochDo: true,
    });
    assert.equal(failDoAudit.ok, false);
    assert.deepEqual(failDoAudit.missingEntrypoints, ["TenantEpochDO"]);
    const doClass = class TenantEpochDO {
      getEpoch() {
        return "1";
      }
    };
    const EdgeClass = class EdgeCache {
      fetch() {
        return new Response("ok");
      }
      purge() {}
      invalidate() {}
    };
    assert.equal(
      verifyWorkerModuleExports(
        {
          default: { fetch: () => new Response("ok") },
          EdgeCache: EdgeClass,
          TenantEpochDO: doClass,
        },
        { tenantEpochDo: true }
      ).ok,
      true
    );

    const bundleBroken = join(tmp, "worker-broken.js");
    await writeFile(
      bundleBroken,
      `export { PageCache }; export default {};\n`,
      "utf8"
    );
    const failAudit = auditWorkerBundleExports(bundleBroken, {
      pageEntrypoint: "PageCache",
      dataEntrypoint: "DataCache",
    });
    assert.equal(failAudit.ok, false);
    assert.deepEqual(failAudit.missingEntrypoints, ["DataCache"]);

    // 2. Client entry contract audit
    const clientFile = join(tmp, "client-app.mjs");
    await writeFile(clientFile, `export function SearchBar() {}\n`, "utf8");
    const okAppFile = join(tmp, "app-ok.tsx");
    await writeFile(
      okAppFile,
      [
        `// clientEntry("/client/app.js#CommentedOutGhost", Ghost);`,
        `/* clientEntry("/client/app.js#BlockCommentGhost", Ghost); */`,
        `clientEntry("/client/app.js#SearchBar", SearchBar);`,
      ].join("\n"),
      "utf8"
    );
    // Point directly at tmp dir containing app-ok.tsx
    const clientAuditPass = await auditClientEntries({
      appDir: tmp,
      bundleUrl: "/client/app.js",
      bundleFile: clientFile,
    });
    assert.equal(clientAuditPass.ok, true);
    assert.equal(clientAuditPass.checked, 1);

    // Browser bundle referencing unavailable DOM globals falls back cleanly to static export analysis (including `export *`)
    const splitChunk = join(tmp, "island-chunk.mjs");
    const domClientFile = join(tmp, "client-dom.mjs");
    await writeFile(splitChunk, `export function SearchBar() {}\n`, "utf8");
    await writeFile(
      domClientFile,
      `const rootEl = HTMLElement.prototype;\nvoid rootEl;\nexport * from "./island-chunk.mjs";\n`,
      "utf8"
    );
    const domAuditPass = await auditClientEntries({
      appDir: tmp,
      bundleUrl: "/client/app.js",
      bundleFile: domClientFile,
    });
    assert.equal(domAuditPass.ok, true);
    assert.equal(domAuditPass.checked, 1);

    await writeFile(
      join(tmp, "app-broken.tsx"),
      `clientEntry("/client/app.js#MissingWidget", MissingWidget);\n`,
      "utf8"
    );
    const clientAuditFail = await auditClientEntries({
      appDir: tmp,
      bundleUrl: "/client/app.js",
      bundleFile: clientFile,
    });
    assert.equal(clientAuditFail.ok, false);
    assert.equal(clientAuditFail.failures.length, 1);
    assert.match(clientAuditFail.failures[0]!, /MissingWidget/);

    // 3. No-Vite precompileRemixAssets
    const staticOut = join(tmp, "public");
    const summary = await precompileRemixAssets(
      {
        async getAssets() {
          return [
            { url: "/assets/app/entry.@abc123.js", type: "script" },
            { url: "/assets/app/styles.@def456.css", type: "style" },
          ];
        },
        async fetch(request) {
          const path = new URL(request.url).pathname;
          if (path.endsWith(".js")) {
            return new Response("export const booted = true;", {
              headers: { "content-type": "text/javascript; charset=utf-8" },
            });
          }
          if (path.endsWith(".css")) {
            return new Response("body{color:#111}", {
              headers: { "content-type": "text/css; charset=utf-8" },
            });
          }
          return null;
        },
        async getScriptEntry(_entry) {
          return {
            href: "/assets/app/entry.@abc123.js",
            preloads: ["/assets/app/entry.@abc123.js"],
            importMap: {
              imports: {
                "/assets/app/entry.js": "/assets/app/entry.@abc123.js",
              },
            },
          };
        },
        async getImportMap() {
          return {
            imports: {
              "/assets/app/entry.js": "/assets/app/entry.@abc123.js",
            },
          };
        },
      },
      {
        outDir: staticOut,
        basePath: "/assets",
        scriptEntries: ["app/entry.ts"],
        includeDiscoveredAssets: true,
        writeHeadersFile: true,
      }
    );

    assert.equal(summary.filesWritten, 2);
    assert.equal(summary.failures.length, 0);
    assert.equal(
      existsSync(join(staticOut, "assets/app/entry.@abc123.js")),
      true
    );
    assert.equal(existsSync(summary.manifestPath), true);
    const headersText = readFileSync(join(staticOut, "_headers"), "utf8");
    assert.match(headersText, /\/assets\/\*/);
    assert.match(headersText, /immutable/);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("remix-cloudflare-cache/vite plugin generates virtual entry, enforces writeBundle gate, and coordinates client build", async () => {
  let clientBuilds = 0;
  let prerenderRuns = 0;

  const plugins = remixCacheVite({
    cache: { pageEntrypoint: "PageCache", dataEntrypoint: "DataCache" },
    workerEnvironment: "ssr",
    virtualEntry: { appModule: "./app/cache-app.ts" },
    clientBuild: {
      build: () => {
        clientBuilds += 1;
      },
    },
    prerender: {
      enabled: true,
      run: () => {
        prerenderRuns += 1;
      },
    },
  });

  const virtualPlugin = plugins.find(
    (p) => p.name === "remix-cache:virtual-entry"
  )!;
  const resolvedId = virtualPlugin.resolveId!("virtual:remix-cache-worker");
  assert.equal(resolvedId, "\0virtual:remix-cache-worker");
  const code = virtualPlugin.load!(resolvedId!)!;
  assert.match(
    code,
    /export const \{ PageCache, DataCache \} = app\.createEntrypoints\(WorkerEntrypoint\)/
  );

  const clientPlugin = plugins.find(
    (p) => p.name === "remix-cache:client-entries"
  )!;
  clientPlugin.configResolved!({ command: "build" });
  await clientPlugin.buildStart!.call({});
  await clientPlugin.buildStart!.call({}); // guarded against multi-env double-run
  assert.equal(clientBuilds, 1);

  const verifyPlugin = plugins.find(
    (p) => p.name === "remix-cache:verify-entrypoints"
  )!;
  // Client environment is skipped cleanly
  await verifyPlugin.writeBundle!.call(
    { environment: { name: "client" } },
    {},
    {
      a: {
        type: "chunk",
        isEntry: true,
        fileName: "__cloudflare_fallback_entry__",
        exports: [],
      },
    }
  );
  // Valid Worker bundle passes
  await verifyPlugin.writeBundle!.call(
    { environment: { name: "ssr" } },
    {},
    {
      "index.js": {
        type: "chunk",
        isEntry: true,
        fileName: "index.js",
        exports: ["default", "PageCache", "DataCache"],
      },
    }
  );
  // Missing DataCache throws loudly
  assert.throws(
    () =>
      verifyPlugin.writeBundle!.call(
        { environment: { name: "ssr" } },
        {},
        {
          "index.js": {
            type: "chunk",
            isEntry: true,
            fileName: "index.js",
            exports: ["default", "PageCache"],
          },
        }
      ),
    /missing required export\(s\): DataCache/
  );

  const prerenderPlugin = plugins.find(
    (p) => p.name === "remix-cache:prerender"
  )!;
  await prerenderPlugin.closeBundle!.call({ environment: { name: "ssr" } });
  assert.equal(prerenderRuns, 1);

  // Post-buildApp prerender hook receives resolved ssrOutDir and clientOutDir
  let capturedCtx:
    | {
        root: string;
        ssrOutDir?: string;
        clientOutDir?: string;
      }
    | undefined;
  const buildAppPlugins = remixCacheVite({
    workerEnvironment: "ssr",
    prerender: {
      enabled: true,
      hook: "buildApp",
      run(ctx) {
        capturedCtx = ctx;
      },
    },
  });
  const postPrerender = buildAppPlugins.find(
    (p) => p.name === "remix-cache:prerender"
  )!;
  assert.equal(postPrerender.enforce, "post");
  assert.equal(postPrerender.buildApp?.order, "post");
  await postPrerender.buildApp!.handler({
    environments: {
      ssr: { config: { root: "/app", build: { outDir: "dist/ssr" } } },
      client: { config: { root: "/app", build: { outDir: "dist/client" } } },
    },
  });
  assert.equal(capturedCtx?.ssrOutDir, "/app/dist/ssr");
  assert.equal(capturedCtx?.clientOutDir, "/app/dist/client");

  const tmpVite = await mkdtemp(join(tmpdir(), "remix-cache-vite-ext-"));
  try {
    await mkdir(join(tmpVite, "app", "ui"), { recursive: true });
    await mkdir(join(tmpVite, "app", "ui-docs"), { recursive: true });
    await mkdir(join(tmpVite, "dist", "ssr"), { recursive: true });
    await writeFile(
      join(tmpVite, "app", "cache-app.ts"),
      "export default {};\n"
    );
    await writeFile(
      join(tmpVite, "dist", "ssr", "__pitlane_assets_manifest.js"),
      "export default { mode: 'production', chunks: ['/assets/entry.123.js'] };\n"
    );

    assert.equal(
      discoverPitlaneManifest(tmpVite),
      join(tmpVite, "dist", "ssr", "__pitlane_assets_manifest.js")
    );

    let devBuilds = 0;
    let failFirst = true;
    const wsPayloads: { type: string }[] = [];
    const loggedErrors: string[] = [];
    const loggedWarnings: string[] = [];
    const listeners = new Map<string, (file: string) => void>();

    const extPlugins = remixCacheVite({
      cache: { edgeEntrypoint: "EdgeCache", tenantEpochDo: true },
      workerEnvironment: "ssr",
      virtualEntry: { appModule: "./app/cache-app" },
      staticHeaders: {
        extraRules: [
          { path: "/fonts/*", headers: { "Cache-Control": "immutable" } },
        ],
      },
      clientBuild: {
        outFile: "public/client/app.js",
        watchDirs: ["app/ui"],
        debounceMs: 10,
        build: () => {
          devBuilds += 1;
          if (failFirst) {
            failFirst = false;
            throw new Error("initial compile error");
          }
        },
      },
    });

    const vPlug = extPlugins.find(
      (p) => p.name === "remix-cache:virtual-entry"
    )!;
    vPlug.configResolved!({ root: tmpVite, command: "build" });
    const vId = vPlug.resolveId!("virtual:remix-cache-worker")!;
    assert.equal(
      vPlug.resolveId!("./app/cache-app", vId),
      join(tmpVite, "app", "cache-app.ts")
    );
    const worker = vPlug.load!(vId)!;
    assert.match(worker, /createTenantEpochDurableObject\(DurableObject\)/);
    assert.ok(worker.includes('from "remix-cloudflare-cache/cloudflare"'));

    const gatePlug = extPlugins.find(
      (p) => p.name === "remix-cache:verify-entrypoints"
    )!;
    gatePlug.configResolved!({
      command: "build",
      environments: { example_web: {}, client: {} },
      logger: { info() {}, warn: (m) => loggedWarnings.push(m), error() {} },
    });
    assert.equal(loggedWarnings.length, 1);

    const strictGate = remixCacheVite({
      workerEnvironment: "ssr",
      strictEnvironmentMatch: true,
    }).find((p) => p.name === "remix-cache:verify-entrypoints")!;
    assert.throws(
      () =>
        strictGate.configResolved!({
          command: "build",
          environments: { custom: {} },
        }),
      /does not match any Vite environment/
    );
    assert.throws(
      () =>
        gatePlug.generateBundle!.call(
          { environment: { name: "ssr" } },
          {},
          {
            "a.js": {
              type: "chunk",
              isEntry: true,
              fileName: "a.js",
              exports: ["default", "EdgeCache"],
            },
            "b.js": {
              type: "chunk",
              isEntry: true,
              fileName: "b.js",
              exports: ["TenantEpochDO"],
            },
          }
        ),
      /missing required export\(s\): TenantEpochDO/
    );

    const hdrPlug = extPlugins.find(
      (p) => p.name === "remix-cache:static-headers"
    )!;
    hdrPlug.configResolved!({ root: tmpVite, command: "build" });
    const emitted: { fileName: string; source: string }[] = [];
    await hdrPlug.generateBundle!.call(
      {
        environment: { name: "client" },
        emitFile: (f) => (emitted.push(f), f.fileName),
      },
      {},
      {}
    );
    assert.equal(emitted.length, 1);
    assert.match(emitted[0]!.source, /\/fonts\/\*/);

    const devPlug = extPlugins.find(
      (p) => p.name === "remix-cache:client-entries"
    )!;
    await devPlug.configureServer!({
      config: {
        root: tmpVite,
        logger: { info() {}, warn() {}, error: (m) => loggedErrors.push(m) },
      },
      ws: { send: (p) => wsPayloads.push(p) },
      watcher: { on: (ev, cb) => listeners.set(ev, cb) },
    });
    assert.equal(devBuilds, 1);
    assert.equal(loggedErrors.length, 1);

    listeners.get("change")!(join(tmpVite, "app", "ui-docs", "readme.ts"));
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(devBuilds, 1);

    listeners.get("change")!(join(tmpVite, "app", "ui", "button.ts"));
    await new Promise((r) => setTimeout(r, 35));
    assert.equal(devBuilds, 2);
    assert.deepEqual(wsPayloads, [{ type: "full-reload" }]);

    assert.equal(
      rewriteTopLevelClientEntries(
        `export const Filter = clientEntry(import.meta.url, () => null);\n`,
        join(tmpVite, "app", "ui", "Filter.tsx"),
        tmpVite
      ),
      `export const Filter = clientEntry("file:app/ui/Filter.tsx#Filter", () => null);\n`
    );

    let closedServer = false;
    await withViteSsrPrerenderServer(
      {
        root: tmpVite,
        cloudflareEnv: { APP_ORIGIN: "https://example.com" },
        vite: {
          async createServer() {
            return {
              async ssrLoadModule(url) {
                return { loadedUrl: url };
              },
              async close() {
                closedServer = true;
              },
            };
          },
        },
      },
      async (srv) => {
        assert.equal(srv.hasManifest, true);
        const mod = await srv.ssrLoadModule<{ loadedUrl: string }>(
          "/app/router.ts"
        );
        assert.equal(mod.loadedUrl, "/app/router.ts");
      }
    );
    assert.equal(closedServer, true);
    assert.ok(createViteSsrPrerenderServer);
  } finally {
    await rm(tmpVite, { recursive: true, force: true });
  }
});

test("kind:'frame' guardrails and servePprHtml single-HTTP-response edge-spliced streaming", async () => {
  // 1. Guardrail rejects Vary: X-Remix-Frame on kind: "frame"
  assert.throws(
    () =>
      defineCacheRules([
        {
          name: "bad-frame",
          match: "/co/:slug",
          kind: "frame",
          vary: ["X-Remix-Frame"],
        },
      ]),
    /must not set Vary: X-Remix-Frame/
  );

  // 2. Wire format matches @remix-run/component bit-for-bit
  assert.equal(
    escapeTemplateContent("<div></template></div>"),
    "<div><\\/template></div>"
  );
  assert.equal(
    formatRemixFrameTemplate("f1", "<p>Hi</p>"),
    '<template id="f1"><p>Hi</p><!--rmx:template-end--></template>'
  );
  assert.deepEqual(
    extractFrameSlotIds(
      "<!-- rmx:f:f1 -->A<!-- /rmx:f --><!-- rmx:f:f2 -->B<!-- /rmx:f -->"
    ),
    ["f1", "f2"]
  );

  // 3. servePprHtml flushes shell first, resolves fast hole before slow hole, handles timeout gracefully
  const shell =
    "<!DOCTYPE html><html><body><!-- rmx:f:fast -->...<!-- /rmx:f --><!-- rmx:f:slow -->...<!-- /rmx:f --></body></html>";
  const res = await servePprHtml(new Request("https://example.com/ppr"), {
    getShell: () =>
      new Response(shell, {
        status: 200,
        headers: {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "public, max-age=30",
          "cdn-cache-control": "public, max-age=3600",
          "x-remix-cache-store": "R2-HIT",
        },
      }),
    holes: [
      {
        id: "slow",
        timeoutMs: 30,
        resolve: async (_req, signal) => {
          await new Promise<void>((resolve) => {
            const t = setTimeout(resolve, 200);
            signal.addEventListener(
              "abort",
              () => {
                clearTimeout(t);
                resolve();
              },
              { once: true }
            );
          });
          return "<p>Too late</p>";
        },
      },
      {
        id: "fast",
        resolve: () => "<p>Fast live data</p>",
      },
    ],
    onHoleError: (id) => `<span data-err="${id}">timed out</span>`,
  });

  assert.equal(res.status, 200);
  assert.equal(res.headers.get("cache-control"), "private, no-store");
  assert.equal(res.headers.get("cdn-cache-control"), null);
  assert.equal(res.headers.get("x-remix-ppr"), "shell=R2-HIT;holes=2");

  const chunks: string[] = [];
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(dec.decode(value, { stream: true }));
  }

  // First chunk MUST be the static shell immediately!
  assert.equal(chunks[0], shell);
  const full = chunks.join("");
  const fastIdx = full.indexOf(
    '<template id="fast"><p>Fast live data</p><!--rmx:template-end--></template>'
  );
  const slowIdx = full.indexOf(
    '<template id="slow"><span data-err="slow">timed out</span><!--rmx:template-end--></template>'
  );
  assert.ok(fastIdx > shell.length - 1);
  assert.ok(slowIdx > fastIdx);
});

test("prerenderStaticRoutes + auditStaticAssetsBudget enforce Cloudflare 20,000-file and 25 MiB asset caps", async () => {
  assert.equal(CLOUDFLARE_MAX_STATIC_ASSETS, 20_000);
  assert.equal(CLOUDFLARE_MAX_STATIC_ASSET_BYTES, 25 * 1024 * 1024);

  const tmp = await mkdtemp(join(tmpdir(), "remix-cache-budget-"));
  try {
    const outDir = join(tmp, "public", "__prerender");
    const warnings: string[] = [];

    // 1. Fail fast BEFORE rendering when planned routes + existingAssetCount > maxFiles
    let renderCalls = 0;
    await assert.rejects(
      () =>
        prerenderStaticRoutes({
          outDir,
          variants: [
            {
              variantPath: "en",
              routes: ["/a", "/b", "/c"],
              createRequest: (route) =>
                new Request(`https://example.com${route}`),
            },
          ],
          render: async () => {
            renderCalls += 1;
            return new Response("<html>ok</html>", {
              headers: { "content-type": "text/html" },
            });
          },
          budget: {
            existingAssetCount: 3,
            maxFiles: 5,
          },
        }),
      /budget exceeded before render/
    );
    assert.equal(renderCalls, 0, "must fail fast without rendering any routes");

    // 2. Warn when planned total >= warnAtFiles, succeed below maxFiles
    const summary = await prerenderStaticRoutes({
      outDir,
      variants: [
        {
          variantPath: "en",
          routes: ["/a", "/b", "/c"],
          createRequest: (route) => new Request(`https://example.com${route}`),
        },
      ],
      render: async (req) =>
        new Response(
          `<!DOCTYPE html><html><body>${new URL(req.url).pathname}</body></html>`,
          {
            headers: { "content-type": "text/html" },
          }
        ),
      budget: {
        warnAtFiles: 3,
        maxFiles: 5,
        onWarn: (msg) => warnings.push(msg),
      },
    });
    assert.equal(summary.built, 3);
    assert.ok(summary.maxFileBytes > 0);
    assert.equal(summary.warnings.length, 1);
    assert.equal(warnings.length, 1);

    // 3. Single-file size guard fails when HTML exceeds maxFileBytes
    await assert.rejects(
      () =>
        prerenderStaticRoutes({
          outDir: join(tmp, "oversized"),
          variants: [
            {
              variantPath: "en",
              routes: ["/huge"],
              createRequest: (route) =>
                new Request(`https://example.com${route}`),
            },
          ],
          render: async () =>
            new Response(`<html>${"x".repeat(512)}</html>`, {
              headers: { "content-type": "text/html" },
            }),
          budget: {
            maxFileBytes: 128,
          },
        }),
      /exceeding maxFileBytes/
    );

    // 4. Directory audit catches file count & oversized files and supports throwOnExceed: false
    const publicDir = join(tmp, "public");
    await writeFile(join(publicDir, "big.bin"), "y".repeat(300), "utf8");
    const nonThrowing = await auditStaticAssetsBudget({
      dir: publicDir,
      warnAtFiles: 2,
      maxFiles: 3,
      maxFileBytes: 200,
      throwOnExceed: false,
    });
    assert.equal(nonThrowing.ok, false);
    assert.equal(nonThrowing.totalFiles, 4);
    assert.equal(nonThrowing.oversizedFiles.length, 1);
    assert.equal(nonThrowing.oversizedFiles[0]?.path, "big.bin");
    assert.equal(nonThrowing.errors.length, 2);

    await assert.rejects(
      () =>
        auditStaticAssetsBudget({
          dir: publicDir,
          maxFiles: 3,
        }),
      /Static assets budget exceeded/
    );

    const distClient = join(tmp, "dist-client");
    await mkdir(join(distClient, "assets"), { recursive: true });
    await mkdir(join(distClient, "__prerender"), { recursive: true });
    await writeFile(
      join(distClient, "assets", "app.hash.js"),
      "export default 1;",
      "utf8"
    );
    await writeFile(
      join(distClient, "__prerender", "stale.html"),
      "<html>stale</html>",
      "utf8"
    );

    await assert.rejects(
      () =>
        prerenderStaticRoutes({
          outDir: distClient,
          variants: [{ paths: ["/about"] }],
          render: () =>
            new Response("<!DOCTYPE html><html>ok</html>", {
              headers: { "content-type": "text/html" },
            }),
        }),
      /Refusing to clean outDir/
    );
    assert.equal(existsSync(join(distClient, "assets", "app.hash.js")), true);

    const safeSummary = await prerenderStaticRoutes({
      assetsDir: distClient,
      concurrency: 4,
      requireHtmlEnvelope: true,
      disallowSubstrings: ['src="/client/app.js"'],
      failOnRouteError: true,
      variants: [
        {
          origin: "https://www.example.com",
          paths: ["/about", "/guides"],
          headers: { "x-locale": "en" },
        },
      ],
      staticFrames: [{ target: "docs-pane", routes: ["/guides"] }],
      render: (req) =>
        new Response(
          `<!DOCTYPE html><html><body>${new URL(req.url).pathname}:${req.headers.get("x-remix-target") ?? "doc"}</body></html>`,
          { headers: { "content-type": "text/html; charset=utf-8" } }
        ),
    });
    assert.equal(safeSummary.written, 3);
    assert.equal(safeSummary.total, 3);
    assert.equal(existsSync(join(distClient, "assets", "app.hash.js")), true);
    assert.equal(
      existsSync(join(distClient, "__prerender", "stale.html")),
      false
    );
    assert.equal(
      existsSync(join(distClient, "__prerender", "about.html")),
      true
    );
    assert.equal(
      existsSync(
        join(distClient, "_frames", "docs-pane", "guides", "index.html")
      ),
      true
    );
    assert.equal(safeSummary.budgetReport?.totalFiles, 4);

    await assert.rejects(
      () =>
        prerenderStaticRoutes({
          assetsDir: distClient,
          disallowSubstrings: ["legacy-bundle-marker"],
          failOnRouteError: true,
          variants: [{ paths: ["/broken"] }],
          render: () =>
            new Response(
              "<!DOCTYPE html><html><body>legacy-bundle-marker</body></html>",
              {
                headers: { "content-type": "text/html" },
              }
            ),
        }),
      /1 route\(s\) failed/
    );
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});
