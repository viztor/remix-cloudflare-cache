import assert from "node:assert/strict";

import { test } from "vite-plus/test";

import {
  ALCHEMY_CLOUDFLARE_VITE_INJECTED_ENV,
  PITLANE_ASSETS_MANIFEST_FILE,
  alchemyPitlaneManifestPlugin,
  createAlchemyCacheBucketProps,
  createAlchemyCacheConfig,
  createAlchemyRemixSite,
  createAlchemyRemixWorker,
  createAlchemyTenantEpochBinding,
  isAlchemyViteBuild,
  remixCacheAlchemyVite,
  whenNotAlchemyInjected,
  withAlchemyRemixCache,
} from "../src/alchemy.ts";

test("remix-cloudflare-cache/alchemy enforces verified Alchemy Worker, Website.Vite, and R2 cache invariants", () => {
  const fragment = createAlchemyCacheConfig();
  assert.equal(fragment.cache.enabled, false);
  assert.equal(fragment.cache.crossVersionCache, true);
  assert.deepEqual(fragment.entrypoints, {
    default: { cache: { enabled: false } },
    EdgeCache: { cache: { enabled: true } },
  });
  assert.equal(fragment.assets.htmlHandling, "none");
  assert.deepEqual(fragment.assets.runWorkerFirst, ["/__prerender/*"]);
  assert.deepEqual(fragment.compatibilityFlags, ["nodejs_compat"]);

  const bucket = createAlchemyCacheBucketProps({
    name: "app-cache",
    expireDays: 14,
  });
  assert.equal(bucket.name, "app-cache");
  assert.equal(
    bucket.lifecycleRules[0]?.deleteObjectsTransition.condition.maxAge,
    14 * 86_400
  );

  // Classic Cloudflare.Worker with assets.directory
  const enhancedWorker = withAlchemyRemixCache({
    name: "app-web",
    main: "./worker.ts",
    compatibility: {
      date: "2026-10-01",
      flags: ["streams_enable_constructors"],
    },
    assets: { directory: "./public", runWorkerFirst: ["/api/*"] },
    env: { DB: "mock-db" },
  });
  assert.equal(enhancedWorker.cache.enabled, false);
  assert.equal(enhancedWorker.cache.crossVersionCache, true);
  assert.deepEqual(enhancedWorker.entrypoints, {
    default: { cache: { enabled: false } },
    EdgeCache: { cache: { enabled: true } },
  });
  assert.deepEqual(enhancedWorker.assets.runWorkerFirst, [
    "/__prerender/*",
    "/api/*",
  ]);
  assert.deepEqual(enhancedWorker.compatibility.flags, [
    "nodejs_compat",
    "streams_enable_constructors",
  ]);

  // Cloudflare.Website.Vite without assets.directory (supplied by Vite client build)
  const enhancedSite = withAlchemyRemixCache({
    name: "app-vite-web",
    rootDir: "./packages/web",
    main: "./worker.ts",
    assets: {},
  });
  assert.equal("directory" in enhancedSite.assets, false);
  assert.equal(enhancedSite.assets.htmlHandling, "none");
  assert.deepEqual(enhancedSite.assets.runWorkerFirst, ["/__prerender/*"]);

  // createAlchemyRemixWorker auto-binds CF_VERSION_METADATA
  let capturedWorker: { id: string; props: Record<string, unknown> } | null =
    null;
  createAlchemyRemixWorker(
    {
      Worker(id, props) {
        capturedWorker = { id, props };
        return { id };
      },
      Workers: {
        VersionMetadata: () => ({ kind: "version-metadata" }),
      },
    },
    "Web",
    {
      name: "app-web",
      main: "./worker.ts",
      assets: { directory: "./public" },
      env: { DB: "mock-db" },
    },
    { cacheEnv: "preview" }
  );
  assert.ok(capturedWorker);
  const wCall = capturedWorker as {
    id: string;
    props: { env: Record<string, unknown> };
  };
  assert.equal(wCall.id, "Web");
  assert.deepEqual(wCall.props.env.CF_VERSION_METADATA, {
    kind: "version-metadata",
  });
  assert.equal(wCall.props.env.REMIX_CACHE_ENV, "preview");

  // createAlchemyRemixSite delegates to Cloudflare.Website.Vite with assets defaults
  let capturedSite: { id: string; props: Record<string, unknown> } | null =
    null;
  createAlchemyRemixSite(
    {
      Website: {
        Vite(id, props) {
          capturedSite = { id, props };
          return { id };
        },
      },
      Workers: {
        VersionMetadata: () => ({ kind: "version-metadata" }),
      },
    },
    "ViteWeb",
    {
      name: "app-vite-web",
      rootDir: "./packages/web",
      main: "./worker.ts",
    }
  );
  assert.ok(capturedSite);
  const sCall = capturedSite as {
    id: string;
    props: {
      assets: Record<string, unknown>;
      env: Record<string, unknown>;
    };
  };
  assert.equal(sCall.id, "ViteWeb");
  assert.equal(sCall.props.assets.directory, undefined);
  assert.deepEqual(sCall.props.assets.runWorkerFirst, ["/__prerender/*"]);
  assert.deepEqual(sCall.props.env.CF_VERSION_METADATA, {
    kind: "version-metadata",
  });

  // `tenantEpochDo: true` auto-wires an Alchemy-compatible SQLite Durable Object descriptor
  const withTenantDo = withAlchemyRemixCache(
    {
      name: "app-saas",
      main: "./worker.ts",
      env: { DB: "mock-db" },
    },
    { tenantEpochDo: true }
  );
  assert.deepEqual(
    (withTenantDo.env as Record<string, unknown>).TENANT_EPOCH,
    createAlchemyTenantEpochBinding()
  );
});

test("remix-cloudflare-cache/alchemy Vite bridge activates ONLY under Alchemy builds by default", async () => {
  const prev = process.env[ALCHEMY_CLOUDFLARE_VITE_INJECTED_ENV];
  try {
    // 1. Plain Vite / cf build (env unset): plugin is a complete no-op
    delete process.env[ALCHEMY_CLOUDFLARE_VITE_INJECTED_ENV];
    assert.equal(isAlchemyViteBuild(), false);
    assert.deepEqual(
      whenNotAlchemyInjected(() => ({ name: "cf-vite" })),
      { name: "cf-vite" }
    );
    const plugin = alchemyPitlaneManifestPlugin({ workerEnvironment: "ssr" });
    assert.equal(plugin.enforce, "post");
    const plainEmitted: { type: string; fileName: string; source: string }[] =
      [];
    await plugin.generateBundle!.call(
      {
        environment: { name: "ssr" },
        emitFile(file) {
          plainEmitted.push(file);
          return file.fileName;
        },
      },
      {},
      {
        "index.js": {
          type: "chunk",
          isEntry: true,
          fileName: "index.js",
          imports: ["./__pitlane_assets_manifest.js"],
        },
      }
    );
    assert.equal(plainEmitted.length, 0);

    // 2. Under Alchemy Cloudflare.Website.Vite build child: emits placeholder asset
    process.env[ALCHEMY_CLOUDFLARE_VITE_INJECTED_ENV] = "1";
    assert.equal(isAlchemyViteBuild(), true);
    assert.equal(
      whenNotAlchemyInjected(() => ({ name: "cf-vite" })),
      null
    );
    const alchemyEmitted: { type: string; fileName: string; source: string }[] =
      [];
    await plugin.generateBundle!.call(
      {
        environment: { name: "ssr" },
        emitFile(file) {
          alchemyEmitted.push(file);
          return file.fileName;
        },
      },
      {},
      {
        "index.js": {
          type: "chunk",
          isEntry: true,
          fileName: "index.js",
          imports: ["./__pitlane_assets_manifest.js"],
        },
      }
    );
    assert.equal(alchemyEmitted.length, 1);
    assert.equal(alchemyEmitted[0]?.fileName, PITLANE_ASSETS_MANIFEST_FILE);

    // 3. Client environment is skipped even when injected
    const clientEmitted: { type: string; fileName: string; source: string }[] =
      [];
    await plugin.generateBundle!.call(
      {
        environment: { name: "client" },
        emitFile(file) {
          clientEmitted.push(file);
          return file.fileName;
        },
      },
      {},
      {
        "entry.js": {
          type: "chunk",
          isEntry: true,
          fileName: "entry.js",
          code: 'import "./__pitlane_assets_manifest.js";',
        },
      }
    );
    assert.equal(clientEmitted.length, 0);

    // 4. remixCacheAlchemyVite composes pure remixCacheVite + alchemyPitlaneManifestPlugin
    const composed = remixCacheAlchemyVite({ workerEnvironment: "ssr" });
    assert.ok(
      composed.some((p) => p.name === "remix-cache:verify-entrypoints")
    );
    assert.ok(
      composed.some((p) => p.name === "remix-cache-alchemy:pitlane-manifest")
    );
  } finally {
    if (prev === undefined) {
      delete process.env[ALCHEMY_CLOUDFLARE_VITE_INJECTED_ENV];
    } else {
      process.env[ALCHEMY_CLOUDFLARE_VITE_INJECTED_ENV] = prev;
    }
  }
});
