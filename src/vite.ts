/**
 * Thin optional Vite plugin & SSR prerender harness (`remix-cloudflare-cache/vite`) for
 * Remix 3 + Cloudflare Workers projects that use Vite (`@cloudflare/vite-plugin`
 * or `cf dev`/`cf build`).
 *
 * Zero hard dependency on `"vite"` — uses minimal structural plugin hooks,
 * resolves Vite lazily from the consumer workspace when booting a build-time
 * SSR prerender server, and delegates contract checks to `remix-cloudflare-cache/build`.
 *
 * Composes up to six independent capabilities:
 * 1. **Entrypoint Contract Gate (`remix-cache:verify-entrypoints`)**: inspects
 *    Rollup/Rolldown's `chunk.exports` during `generateBundle` (before disk writes)
 *    and `writeBundle` on the Worker environment, failing the build if `default`,
 *    configured Workers Cache entrypoints (`EdgeCache`, `PageCache`, `DataCache`),
 *    or Durable Objects (`TenantEpochDO`) are missing — and warns (or fails when
 *    `strictEnvironmentMatch: true`) if `workerEnvironment` matches zero environments.
 * 2. **Client Hydration Coordinator (`remix-cache:client-entries`)**: builds
 *    and audits the browser hydration bundle during `vite build` AND watches
 *    client directories with strict path-boundary checks + WS reload during `vite dev`.
 * 3. **Optional Virtual Worker Entry (`remix-cache:virtual-entry`)**: Vinext-style
 *    zero-`worker.ts` virtual module exporting `EdgeCache`/`PageCache`/`DataCache`,
 *    optional `TenantEpochDO`, and `default` with relative `appModule` resolution.
 * 4. **Optional Static `_headers` Emitter (`remix-cache:static-headers`)**: emits
 *    Cloudflare Static Assets `_headers` directly into the `client` build bundle.
 * 5. **Optional Post-Bundle Prerender (`remix-cache:prerender`)**: runs Tier 1
 *    static HTML prerendering with automatic `@pitlane/assets` manifest discovery.
 * 6. **Optional Post-Build Static Assets Budget Gate (`remix-cache:assets-budget`)**:
 *    checks a configurable file count (20,000 Free / 100,000 Paid) and 25 MiB per file after `buildApp`.
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";

import { auditClientEntries, type AuditClientEntriesOptions } from "./build.ts";
import {
  resolveCloudflareCacheConfig,
  type CloudflareCacheConfigInput,
} from "./cloudflare-config.ts";
import {
  auditStaticAssetsBudget,
  type StaticAssetsBudgetOptions,
} from "./prerender.ts";
import {
  DEFAULT_STATIC_HEADERS_RULES,
  generateStaticHeadersFile,
  type StaticHeadersRule,
} from "./static-assets.ts";

/** Standard filename emitted by `@pitlane/assets` during Vite client builds. */
export const DEFAULT_PITLANE_MANIFEST_FILE = "__pitlane_assets_manifest.js";

const VIRTUAL_MODULE_PREFIX = String.fromCharCode(0);

export type ViteOutputChunkLike = {
  type: string;
  isEntry?: boolean;
  fileName?: string;
  exports?: readonly string[];
  imports?: readonly string[];
  code?: string;
};

export type ViteBuilderEnvironmentLike = {
  name?: string;
  config?: {
    root?: string;
    build?: { outDir?: string };
  };
};

export type ViteBuilderLike = {
  environments?: Record<string, ViteBuilderEnvironmentLike | undefined>;
};

export type RemixCachePrerenderContext = {
  root: string;
  ssrOutDir?: string;
  clientOutDir?: string;
  /** Auto-discovered `@pitlane/assets` manifest file path if present on disk. */
  manifestFile?: string;
  builder?: ViteBuilderLike;
};

export type ViteLoggerLike = {
  info(msg: string): void;
  warn(msg: string): void;
  error(msg: string): void;
};

export type ViteResolvedConfigLike = {
  root?: string;
  command?: string;
  environments?: Record<string, unknown>;
  logger?: ViteLoggerLike;
};

export type ViteDevServerLike = {
  watcher?: {
    on(event: string, listener: (file: string) => void): void;
  };
  ws?: {
    send(payload: { type: string; path?: string }): void;
  };
  config?: {
    root?: string;
    logger?: ViteLoggerLike;
  };
};

export type VitePluginContextLike = {
  environment?: { name?: string };
  error?(message: string): never;
  warn?(message: string): void;
  emitFile?(file: { type: "asset"; fileName: string; source: string }): string;
};

export type ViteUserConfigLike = {
  root?: string;
  server?: {
    fs?: {
      allow?: string[];
      deny?: string[];
    };
  };
};

export type VitePluginLike = {
  name: string;
  enforce?: "pre" | "post";
  apply?: "build" | "serve";
  config?:
    | ((config: ViteUserConfigLike) => ViteUserConfigLike | null | void)
    | {
        order?: "pre" | "post";
        handler(config: ViteUserConfigLike): ViteUserConfigLike | null | void;
      };
  configResolved?(config: ViteResolvedConfigLike): void;
  resolveId?(id: string, importer?: string): string | null | undefined;
  load?(id: string): string | null | undefined;
  transform?(
    code: string,
    id: string
  ): { code: string; map: null } | string | null | undefined;
  buildStart?(this: VitePluginContextLike): Promise<void> | void;
  configureServer?(server: ViteDevServerLike): Promise<void> | void;
  generateBundle?(
    this: VitePluginContextLike,
    outputOptions: unknown,
    bundle: Record<string, ViteOutputChunkLike>
  ): Promise<void> | void;
  writeBundle?(
    this: VitePluginContextLike,
    outputOptions: unknown,
    bundle: Record<string, ViteOutputChunkLike>
  ): Promise<void> | void;
  closeBundle?(this: VitePluginContextLike): Promise<void> | void;
  buildApp?: {
    order?: "pre" | "post";
    handler(builder: ViteBuilderLike): Promise<void> | void;
  };
};

export type RemixCacheViteClientBuildOptions = {
  /** Async callback that builds the browser hydration bundle (e.g. `public/client/app.js`). */
  build: () => Promise<void> | void;
  /** Output bundle path checked on `vite dev` startup; rebuilt automatically if missing. */
  outFile?: string;
  /** Directories watched during `vite dev` to trigger automatic client bundle rebuilds. */
  watchDirs?: readonly string[];
  /** Debounce delay (ms) for dev file-change rebuilds. Defaults to `150`. */
  debounceMs?: number;
  /** Run client build automatically during `vite build`. Defaults to `true`. */
  runOnBuild?: boolean;
  /** Abort `vite dev` startup if the initial client build fails. Defaults to `false` (logs error and recovers on next save). */
  failOnDevStartError?: boolean;
  /** Dispatch a browser `full-reload` event over Vite's WebSocket after dev rebuilds. Defaults to `true`. */
  reloadOnRebuild?: boolean;
  /** Optional `auditClientEntries` verification executed immediately after each build. */
  audit?: AuditClientEntriesOptions;
};

export type RemixCacheViteVirtualEntryOptions = {
  /** Virtual module specifier (defaults to `"virtual:remix-cache-worker"`). */
  id?: string;
  /** Module specifier exporting the `createCloudflareRemixApp(...)` instance as `default`. */
  appModule: string;
  /** Optional Cloudflare Workers module specifier (defaults to `"cloudflare:workers"`). */
  cloudflareWorkersModule?: string;
  /** Optional `remix-cloudflare-cache/cloudflare` specifier used when auto-exporting `ScopeEpochDO` / `TenantEpochDO`. */
  remixCacheCloudflareModule?: string;
  /** Export `ScopeEpochDO` automatically when `cache.scopeEpochDo` is enabled. Defaults to `true`. */
  exportScopeEpochDo?: boolean;
  /** Backwards-compatible alias for `exportScopeEpochDo`. Defaults to `true`. */
  exportTenantEpochDo?: boolean;
  /** Additional named re-exports emitted on the virtual Worker entry (e.g. custom Durable Objects or Workflows). */
  extraExports?: readonly {
    from: string;
    names: readonly string[];
  }[];
};

export type RemixCacheViteStaticHeadersOptions = {
  /** Complete `_headers` rules list (defaults to `DEFAULT_STATIC_HEADERS_RULES`). */
  rules?: readonly StaticHeadersRule[];
  /** Additional `_headers` rules appended to `rules` (or `DEFAULT_STATIC_HEADERS_RULES`). */
  extraRules?: readonly StaticHeadersRule[];
  /** Output asset file name inside the client bundle. Defaults to `"_headers"`. */
  fileName?: string;
  /** Vite environment name emitting client static assets. Defaults to `"client"`. */
  clientEnvironment?: string | null;
  /** Emit even if `<root>/public/<fileName>` already exists on disk. Defaults to `false`. */
  overwritePublicFile?: boolean;
};

export type RemixCacheViteOptions = {
  /** Shared Cloudflare cache config (`EdgeCache`, `PageCache`, `DataCache`, `tenantEpochDo`, `prerenderPrefix`, etc.). */
  cache?: CloudflareCacheConfigInput;
  /**
   * Vite environment name that builds the Cloudflare Worker bundle.
   * Defaults to `"ssr"` (used by `@cloudflare/vite-plugin` with `viteEnvironment: { name: "ssr" }` and `cf build`).
   * Set to `null` to inspect any entry chunk regardless of environment name.
   */
  workerEnvironment?: string | null;
  /** Verify configured Workers Cache & Durable Object exports in `generateBundle`/`writeBundle`. Defaults to `true`. */
  verifyEntrypoints?: boolean;
  /**
   * Throw a build error (instead of logging a warning) when `workerEnvironment`
   * does not match any environment configured in Vite. Defaults to `false`.
   */
  strictEnvironmentMatch?: boolean;
  /** Optional client hydration build + dev watcher + `clientEntry()` export audit. */
  clientBuild?: RemixCacheViteClientBuildOptions;
  /** Optional Vinext-style virtual Worker entry synthesizing `EdgeCache`/`PageCache`/`DataCache`, `TenantEpochDO`, and `default`. */
  virtualEntry?: RemixCacheViteVirtualEntryOptions;
  /** Optional `_headers` asset emitter for Cloudflare Static Assets (`client` environment). */
  staticHeaders?: boolean | RemixCacheViteStaticHeadersOptions;
  /** Optional post-bundle Tier 1 static HTML prerender hook. */
  prerender?: {
    enabled?: boolean;
    /**
     * When `"buildApp"`, runs in Vite's post-`buildApp` hook after both SSR and
     * client builds finish writing, passing `{ root, ssrOutDir, clientOutDir, manifestFile, builder }`
     * to `run`. Defaults to `"closeBundle"` for single-environment builds.
     */
    hook?: "buildApp" | "closeBundle";
    run: (ctx: RemixCachePrerenderContext) => Promise<void> | void;
  };
  /**
   * Optional post-`buildApp` Static Assets audit (19,500 files by default, 25 MiB per file).
   * Runs automatically against `clientOutDir` after prerendering finishes.
   */
  assetsBudget?:
    | boolean
    | (Omit<StaticAssetsBudgetOptions, "dir"> & { dir?: string });
};

function isPathInsideDir(filePath: string, dirPath: string): boolean {
  const cleanDir =
    dirPath.length > 1 && dirPath.endsWith(sep)
      ? dirPath.slice(0, -1)
      : dirPath;
  return filePath === cleanDir || filePath.startsWith(`${cleanDir}${sep}`);
}

function resolveRelativeVirtualImport(rootDir: string, spec: string): string {
  const base = resolve(rootDir, spec);
  if (existsSync(base)) return base;
  for (const suffix of [
    ".ts",
    ".tsx",
    ".mts",
    ".js",
    ".mjs",
    "/index.ts",
    "/index.tsx",
    "/index.js",
  ]) {
    const candidate = `${base}${suffix}`;
    if (existsSync(candidate)) return candidate;
  }
  return base;
}

/**
 * Auto-discover `@pitlane/assets`'s built `__pitlane_assets_manifest.js` across
 * Vite `ssrOutDir`, `cf build` (`.cloudflare/output/v1/workers/<name>/bundle/`),
 * and standard `dist/ssr/` output directories.
 */
export function discoverPitlaneManifest(
  rootDir: string,
  ssrOutDir?: string,
  manifestFileName = DEFAULT_PITLANE_MANIFEST_FILE
): string | undefined {
  const root = resolve(rootDir);
  const candidates: string[] = [];

  if (ssrOutDir) {
    candidates.push(resolve(root, ssrOutDir, manifestFileName));
  }
  candidates.push(
    join(
      root,
      ".cloudflare",
      "output",
      "v1",
      "workers",
      "default",
      "bundle",
      manifestFileName
    )
  );

  const cfWorkersDir = join(root, ".cloudflare", "output", "v1", "workers");
  if (existsSync(cfWorkersDir)) {
    try {
      for (const entry of readdirSync(cfWorkersDir, { withFileTypes: true })) {
        if (entry.isDirectory() && entry.name !== "default") {
          candidates.push(
            join(cfWorkersDir, entry.name, "bundle", manifestFileName)
          );
        }
      }
    } catch {
      // Ignore unreadable directories and continue checking standard paths.
    }
  }

  candidates.push(join(root, "dist", "ssr", manifestFileName));
  return candidates.find((candidate) => existsSync(candidate));
}

/**
 * `@cloudflare/vite-plugin` adds every transitive dependency imported by
 * `cloudflare.config.ts` into `server.fs.deny` alongside `cloudflare.config.ts`
 * itself. When `cloudflare.config.ts` shares runtime modules with the Worker
 * (such as `cache.config.ts`, `remix-cloudflare-cache/*`, or workspace shared packages),
 * Vite's dev `fetchModule` rejects `/@fs/...` loads in `workerd`.
 *
 * Returns `true` when a `server.fs.deny` entry should remain blocked (all glob
 * patterns, secret dotfiles, and actual `cloudflare.config.*` / `wrangler.*`
 * files), and `false` for non-config absolute source files imported transitively.
 */
function shouldKeepFsDenyEntry(entry: string): boolean {
  const isConcreteAbsPath =
    (entry.startsWith("/") || /^[A-Za-z]:\//.test(entry)) &&
    !/[*?[\]{}]/.test(entry);
  if (!isConcreteAbsPath) return true;
  const base = entry.slice(entry.lastIndexOf("/") + 1);
  if (
    /^(?:cloudflare\.config\.[^/]+|wrangler\.(?:jsonc?|toml)|\.env(?:\..+)?|\.dev\.vars(?:\..+)?|\.npmrc|\.yarnrc(?:\.yml)?)$/i.test(
      base
    ) ||
    base.startsWith(".")
  ) {
    return true;
  }
  // @cloudflare/vite-plugin adds all transitive config dependencies to
  // fs.deny. Only unblock ordinary JS/TS module files; user-configured deny
  // entries for data files, keys or other secrets must stay blocked.
  return !/\.(?:[cm]?[jt]sx?|vue|svelte)$/i.test(base);
}

/**
 * Create the composable `remix-cloudflare-cache` Vite plugin stack.
 */
export function remixCacheVite(
  options: RemixCacheViteOptions = {}
): VitePluginLike[] {
  const resolvedCache = resolveCloudflareCacheConfig(options.cache);
  const cacheEntrypoints = [
    resolvedCache.edgeEntrypoint,
    ...(resolvedCache.dataEntrypoint ? [resolvedCache.dataEntrypoint] : []),
  ];
  const requiredWorkerExports = resolvedCache.requiredExports;
  const epochDoFactoryName = options.cache?.scopeEpochDo
    ? "createScopeEpochDurableObject"
    : "createTenantEpochDurableObject";
  const workerEnv =
    options.workerEnvironment === undefined ? "ssr" : options.workerEnvironment;
  const plugins: VitePluginLike[] = [
    {
      name: "remix-cache:cloudflare-fs-guard",
      apply: "serve",
      config: {
        order: "post",
        handler(config) {
          const deny = config.server?.fs?.deny;
          if (!Array.isArray(deny) || deny.length === 0) return;
          const filtered = deny.filter(shouldKeepFsDenyEntry);
          if (filtered.length !== deny.length) {
            deny.splice(0, deny.length, ...filtered);
          }
        },
      },
    },
  ];

  // 1. Optional Vinext-style virtual Worker entry module
  if (options.virtualEntry) {
    const virtualOpt = options.virtualEntry;
    const virtualId = virtualOpt.id ?? "virtual:remix-cache-worker";
    const resolvedVirtualId = `${VIRTUAL_MODULE_PREFIX}${virtualId}`;
    const appModule = virtualOpt.appModule;
    const cfMod = virtualOpt.cloudflareWorkersModule ?? "cloudflare:workers";
    const rcCfMod =
      virtualOpt.remixCacheCloudflareModule ??
      "remix-cloudflare-cache/cloudflare";
    const includeEpochDo =
      (virtualOpt.exportScopeEpochDo ??
        virtualOpt.exportTenantEpochDo ??
        true) &&
      resolvedCache.scopeEpochDo !== null;
    const destructured = cacheEntrypoints.join(", ");
    let virtualRoot = process.cwd();

    plugins.push({
      name: "remix-cache:virtual-entry",
      configResolved(config) {
        if (config.root) virtualRoot = config.root;
      },
      resolveId(id, importer) {
        if (id === virtualId) return resolvedVirtualId;
        if (importer === resolvedVirtualId && id.startsWith(".")) {
          return resolveRelativeVirtualImport(virtualRoot, id);
        }
        return null;
      },
      load(id) {
        if (id !== resolvedVirtualId) return null;
        const cfImports = includeEpochDo
          ? "DurableObject, WorkerEntrypoint"
          : "WorkerEntrypoint";
        const lines = [
          `import { ${cfImports} } from ${JSON.stringify(cfMod)};`,
          ...(includeEpochDo
            ? [
                `import { ${epochDoFactoryName} } from ${JSON.stringify(rcCfMod)};`,
              ]
            : []),
          `import app from ${JSON.stringify(appModule)};`,
          `export const { ${destructured} } = app.createEntrypoints(WorkerEntrypoint);`,
        ];
        if (includeEpochDo && resolvedCache.scopeEpochDo) {
          lines.push(
            `export const ${resolvedCache.scopeEpochDo.exportName} = ${epochDoFactoryName}(DurableObject);`
          );
        }
        for (const extra of virtualOpt.extraExports ?? []) {
          if (extra.names.length > 0) {
            lines.push(
              `export { ${extra.names.join(", ")} } from ${JSON.stringify(extra.from)};`
            );
          }
        }
        lines.push("export default app;");
        return lines.join("\n");
      },
    });
  }

  // 2. Optional client hydration bundle builder + dev watcher + clientEntry audit
  if (options.clientBuild) {
    const clientOpt = options.clientBuild;
    let builtOnceInBuildMode = false;
    let command: string | undefined;

    const runClientBuildAndAudit = async () => {
      await clientOpt.build();
      if (clientOpt.audit) {
        const result = await auditClientEntries(clientOpt.audit);
        if (!result.ok) {
          throw new Error(
            `remix-cache:client-entries audit failed:\n  ${result.failures.join("\n  ")}`
          );
        }
      }
    };

    plugins.push({
      name: "remix-cache:client-entries",
      configResolved(config) {
        command = config.command;
        builtOnceInBuildMode = false;
      },
      async buildStart() {
        if (command !== "build" || clientOpt.runOnBuild === false) return;
        if (builtOnceInBuildMode) return;
        builtOnceInBuildMode = true;
        await runClientBuildAndAudit();
      },
      async configureServer(server) {
        const root = server.config?.root ?? process.cwd();
        const outFile = clientOpt.outFile
          ? resolve(root, clientOpt.outFile)
          : null;
        if (!outFile || !existsSync(outFile)) {
          try {
            await runClientBuildAndAudit();
          } catch (error) {
            if (clientOpt.failOnDevStartError) {
              throw error;
            }
            const msg = error instanceof Error ? error.message : String(error);
            server.config?.logger?.error(
              `[remix-cloudflare-cache] Initial client hydration build failed (will retry on save): ${msg}`
            );
          }
        }
        const watchDirs = (clientOpt.watchDirs ?? []).map((d) =>
          resolve(root, d)
        );
        if (watchDirs.length === 0 || !server.watcher) return;

        const debounceMs = clientOpt.debounceMs ?? 150;
        const reloadOnRebuild = clientOpt.reloadOnRebuild ?? true;
        let timer: ReturnType<typeof setTimeout> | null = null;
        let running = false;
        let queued = false;

        const triggerRebuild = () => {
          if (running) {
            queued = true;
            return;
          }
          running = true;
          void (async () => {
            try {
              await runClientBuildAndAudit();
              server.config?.logger?.info(
                "[remix-cloudflare-cache] Rebuilt client hydration bundle."
              );
              if (reloadOnRebuild) {
                server.ws?.send({ type: "full-reload" });
              }
            } catch (error: unknown) {
              const msg =
                error instanceof Error ? error.message : String(error);
              server.config?.logger?.error(
                `[remix-cloudflare-cache] Client hydration rebuild failed: ${msg}`
              );
            } finally {
              running = false;
              if (queued) {
                queued = false;
                triggerRebuild();
              }
            }
          })();
        };

        const onFsEvent = (changedFile: string) => {
          const abs = resolve(changedFile);
          if (!watchDirs.some((dir) => isPathInsideDir(abs, dir))) return;
          if (outFile && (abs === outFile || abs === `${outFile}.map`)) return;
          if (timer) clearTimeout(timer);
          timer = setTimeout(triggerRebuild, debounceMs);
        };

        server.watcher.on("change", onFsEvent);
        server.watcher.on("add", onFsEvent);
        server.watcher.on("unlink", onFsEvent);
      },
    });
  }

  // 3. Build-time Worker Entrypoint Contract Gate (AST-accurate via chunk.exports)
  if (options.verifyEntrypoints ?? true) {
    const strictEnvMatch = options.strictEnvironmentMatch ?? false;
    const verifiedBundles = new WeakSet<object>();

    const verifyBundleExports = (
      ctx: VitePluginContextLike,
      bundle: Record<string, ViteOutputChunkLike>
    ): void => {
      if (verifiedBundles.has(bundle)) return;

      const envName = ctx.environment?.name;
      if (workerEnv !== null && envName && envName !== workerEnv) {
        return;
      }
      const entryChunks = Object.values(bundle).filter(
        (item) => item.type === "chunk" && item.isEntry
      );
      if (entryChunks.length === 0) return;

      // Skip Cloudflare's dummy empty client fallback chunk when `workerEnv === null`
      const nonFallbackEntries = entryChunks.filter(
        (c) => !c.fileName?.includes("__cloudflare_fallback_entry__")
      );
      if (nonFallbackEntries.length === 0) return;

      verifiedBundles.add(bundle);

      const requiredAll = ["default", ...requiredWorkerExports];
      let bestMissing: string[] | null = null;
      let bestFound = new Set<string>();

      for (const chunk of nonFallbackEntries) {
        const chunkSet = new Set(chunk.exports ?? []);
        const chunkMissing = requiredAll.filter((req) => !chunkSet.has(req));
        if (chunkMissing.length === 0) {
          return;
        }
        if (bestMissing === null || chunkMissing.length < bestMissing.length) {
          bestMissing = chunkMissing;
          bestFound = chunkSet;
        }
      }

      const missing = bestMissing ?? requiredAll;
      const hintExports = cacheEntrypoints.join(", ");
      const message =
        `[remix-cache:verify-entrypoints] Built Worker bundle is missing required export(s): ${missing.join(", ")} ` +
        `(found: ${[...bestFound].sort().join(", ") || "none"}). ` +
        `Export them via \`export const { ${hintExports} } = createCloudflareEntrypoints(WorkerEntrypoint, ...)\`` +
        `${resolvedCache.scopeEpochDo ? ` and \`export const ${resolvedCache.scopeEpochDo.exportName} = ${epochDoFactoryName}(DurableObject)\`` : ""}.`;
      if (ctx.error) {
        ctx.error(message);
      }
      throw new Error(message);
    };

    plugins.push({
      name: "remix-cache:verify-entrypoints",
      apply: "build",
      enforce: "post",
      configResolved(config) {
        if (config.command !== "build" || workerEnv === null) return;
        const envs = config.environments;
        if (!envs) return;
        const envKeys = Object.keys(envs);
        if (envKeys.length > 0 && !Object.hasOwn(envs, workerEnv)) {
          const msg =
            `[remix-cache:verify-entrypoints] Configured workerEnvironment "${workerEnv}" does not match any Vite environment ` +
            `(available: ${envKeys.join(", ")}). Entrypoint verification would be skipped — set workerEnvironment to match your Cloudflare environment or null.`;
          if (strictEnvMatch) {
            throw new Error(msg);
          }
          config.logger?.warn(msg);
        }
      },
      generateBundle(_outputOptions, bundle) {
        verifyBundleExports(this, bundle);
      },
      writeBundle(_outputOptions, bundle) {
        verifyBundleExports(this, bundle);
      },
    });
  }

  // 4. Optional Cloudflare Static Assets `_headers` emitter (`client` environment)
  if (options.staticHeaders) {
    const hdrOpts =
      typeof options.staticHeaders === "object" ? options.staticHeaders : {};
    const fileName = hdrOpts.fileName ?? "_headers";
    const clientEnv =
      hdrOpts.clientEnvironment === undefined
        ? "client"
        : hdrOpts.clientEnvironment;
    let resolvedRoot = process.cwd();

    plugins.push({
      name: "remix-cache:static-headers",
      apply: "build",
      configResolved(config) {
        if (config.root) resolvedRoot = config.root;
      },
      generateBundle(_outputOptions, bundle) {
        const envName = this.environment?.name;
        if (clientEnv !== null && envName && envName !== clientEnv) {
          return;
        }
        if (Object.hasOwn(bundle, fileName) || !this.emitFile) return;
        if (
          !hdrOpts.overwritePublicFile &&
          existsSync(resolve(resolvedRoot, "public", fileName))
        ) {
          return;
        }
        const baseRules = hdrOpts.rules ?? DEFAULT_STATIC_HEADERS_RULES;
        const mergedRules = hdrOpts.extraRules
          ? [...baseRules, ...hdrOpts.extraRules]
          : baseRules;
        this.emitFile({
          type: "asset",
          fileName,
          source: generateStaticHeadersFile(mergedRules),
        });
      },
    });
  }

  // 5. Optional post-bundle Tier 1 static HTML prerender hook
  if (options.prerender?.enabled) {
    let prerenderedOnce = false;
    let resolvedRoot = process.cwd();
    const prerenderRun = options.prerender.run;
    const hookMode = options.prerender.hook ?? "closeBundle";

    if (hookMode === "buildApp") {
      plugins.push({
        name: "remix-cache:prerender",
        apply: "build",
        enforce: "post",
        configResolved(config) {
          if (config.root) resolvedRoot = config.root;
          prerenderedOnce = false;
        },
        buildApp: {
          order: "post",
          async handler(builder) {
            if (prerenderedOnce) return;
            prerenderedOnce = true;
            const ssrEnv = builder.environments?.[workerEnv ?? "ssr"];
            const clientEnv = builder.environments?.client;
            const root = ssrEnv?.config?.root ?? resolvedRoot;
            const ssrOutDir = ssrEnv?.config?.build?.outDir
              ? resolve(root, ssrEnv.config.build.outDir)
              : undefined;
            const clientOutDir = clientEnv?.config?.build?.outDir
              ? resolve(root, clientEnv.config.build.outDir)
              : undefined;
            const manifestFile = discoverPitlaneManifest(root, ssrOutDir);
            await prerenderRun({
              root,
              ssrOutDir,
              clientOutDir,
              manifestFile,
              builder,
            });
          },
        },
      });
    } else {
      plugins.push({
        name: "remix-cache:prerender",
        apply: "build",
        configResolved(config) {
          if (config.root) resolvedRoot = config.root;
          prerenderedOnce = false;
        },
        async closeBundle() {
          const envName = this.environment?.name;
          if (workerEnv !== null && envName && envName !== workerEnv) {
            return;
          }
          if (prerenderedOnce) return;
          prerenderedOnce = true;
          const manifestFile = discoverPitlaneManifest(resolvedRoot);
          await prerenderRun({ root: resolvedRoot, manifestFile });
        },
      });
    }
  }

  // 6. Optional post-buildApp Cloudflare Static Assets budget gate
  if (options.assetsBudget) {
    const budgetOpts =
      typeof options.assetsBudget === "object" ? options.assetsBudget : {};
    let auditedOnce = false;
    let resolvedRoot = process.cwd();

    plugins.push({
      name: "remix-cache:assets-budget",
      apply: "build",
      enforce: "post",
      configResolved(config) {
        if (config.root) resolvedRoot = config.root;
        auditedOnce = false;
      },
      buildApp: {
        order: "post",
        async handler(builder) {
          if (auditedOnce) return;
          auditedOnce = true;
          const clientEnv = builder.environments?.client;
          const root = clientEnv?.config?.root ?? resolvedRoot;
          const targetDir = budgetOpts.dir
            ? resolve(root, budgetOpts.dir)
            : clientEnv?.config?.build?.outDir
              ? resolve(root, clientEnv.config.build.outDir)
              : undefined;
          if (!targetDir || !existsSync(targetDir)) return;
          await auditStaticAssetsBudget({
            ...budgetOpts,
            dir: targetDir,
          });
        },
      },
    });
  }

  return plugins;
}

// ── Build-Time Vite + Pitlane + Cloudflare SSR Prerender Harness ─────────────

type AstSpanNode = {
  type: string;
  start: number;
  end: number;
  name?: string;
  declaration?: AstSpanNode | null;
  declarations?: readonly AstSpanNode[];
  id?: AstSpanNode;
  init?: AstSpanNode | null;
  callee?: AstSpanNode;
  arguments?: readonly AstSpanNode[];
  object?: AstSpanNode;
  property?: AstSpanNode;
};

export type ViteRuntimeModuleLike = {
  createServer(config: Record<string, unknown>): Promise<{
    ssrLoadModule(url: string): Promise<Record<string, unknown>>;
    close(): Promise<void>;
  }>;
  parseSync?: (
    filename: string,
    sourceText: string
  ) => { program: { body: readonly AstSpanNode[] } };
};

export type ViteSsrPrerenderServerOptions = {
  /** Application root directory containing `app/` and `package.json` (defaults to `process.cwd()`). */
  root?: string;
  /** Optional SSR output directory searched first for `__pitlane_assets_manifest.js`. */
  ssrOutDir?: string;
  /** Explicit path to `__pitlane_assets_manifest.js` (auto-discovered from `root`/`ssrOutDir` when omitted). */
  manifestFile?: string;
  /** Synthetic bindings exposed on `import { env } from "cloudflare:workers"` during prerender SSR. */
  cloudflareEnv?: Readonly<Record<string, unknown>>;
  /** Rewrite top-level `export const Name = clientEntry(import.meta.url, ...)` to `"file:<rel>#<Name>"`. Defaults to `true`. */
  transformClientEntries?: boolean;
  /** Additional `ssr.noExternal` patterns (`@pitlane/assets` and `pitlane` are always included). */
  noExternal?: readonly (string | RegExp)[];
  /** Optional `resolve.alias` entries forwarded to the prerender Vite server. */
  alias?: readonly { find: string | RegExp; replacement: string }[];
  /** Additional Vite plugins appended to the prerender SSR server. */
  plugins?: readonly VitePluginLike[];
  /** Vite log level during prerender SSR. Defaults to `"error"`. */
  logLevel?: "info" | "warn" | "error" | "silent";
  /** Optional injected Vite module (primarily for isolated unit tests without Vite on disk). */
  vite?: ViteRuntimeModuleLike;
};

export type ViteSsrPrerenderServer = {
  /** Resolved project root directory. */
  readonly root: string;
  /** Resolved `@pitlane/assets` manifest path if found on disk (`undefined` otherwise). */
  readonly manifestFile: string | undefined;
  /** True when `manifestFile` exists on disk and was wired into `@pitlane/assets/manifest`. */
  readonly hasManifest: boolean;
  /** Load an SSR module through the pre-configured Vite prerender server. */
  ssrLoadModule<T = Record<string, unknown>>(url: string): Promise<T>;
  /** Tear down the temporary Vite SSR server. */
  close(): Promise<void>;
};

/**
 * Rewrite top-level `export const Name = clientEntry(import.meta.url, ...)`
 * declarations to portable `"file:<relPath>#<Name>"` IDs matching
 * `@pitlane/vite-plugin-remix`'s build-time transform.
 */
export function rewriteTopLevelClientEntries(
  code: string,
  filePath: string,
  rootDir: string,
  parseSyncFn?: ViteRuntimeModuleLike["parseSync"]
): string | null {
  if (!code.includes("clientEntry") || !code.includes("import.meta.url")) {
    return null;
  }
  const cleanFile = filePath.split("?", 1)[0] ?? filePath;
  if (!/\.[jt]sx?$/.test(cleanFile) || cleanFile.includes("/node_modules/")) {
    return null;
  }
  const relKey = relative(rootDir, cleanFile).split(sep).join("/");

  if (typeof parseSyncFn === "function") {
    const { program } = parseSyncFn(cleanFile, code);
    const replacements: { exportName: string; start: number; end: number }[] =
      [];
    for (const node of program.body) {
      if (node.type !== "ExportNamedDeclaration") continue;
      if (node.declaration?.type !== "VariableDeclaration") continue;
      for (const decl of node.declaration.declarations ?? []) {
        if (decl.id?.type !== "Identifier" || !decl.id.name) continue;
        if (decl.init?.type !== "CallExpression") continue;
        const call = decl.init;
        const args = call.arguments ?? [];
        if (
          call.callee?.type !== "Identifier" ||
          call.callee.name !== "clientEntry" ||
          args.length < 2
        ) {
          continue;
        }
        const firstArg = args[0]!;
        if (
          firstArg.type !== "MemberExpression" ||
          firstArg.object?.type !== "MetaProperty" ||
          firstArg.property?.type !== "Identifier" ||
          firstArg.property.name !== "url"
        ) {
          continue;
        }
        replacements.push({
          exportName: decl.id.name,
          start: firstArg.start,
          end: firstArg.end,
        });
      }
    }
    if (replacements.length === 0) return null;

    const ordered = [...replacements].sort((a, b) => b.start - a.start);
    let next = code;
    for (const rep of ordered) {
      next =
        next.slice(0, rep.start) +
        JSON.stringify(`file:${relKey}#${rep.exportName}`) +
        next.slice(rep.end);
    }
    return next;
  }

  // Fallback lexical rewrite for Vite 6/7 runtimes without `vite.parseSync`
  let changed = false;
  const rewritten = code.replace(
    /(^|\n)(\s*export\s+const\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*clientEntry\(\s*)import\.meta\.url(\s*,)/g,
    (_full, prefix: string, lead: string, exportName: string, tail: string) => {
      changed = true;
      return `${prefix}${lead}${JSON.stringify(`file:${relKey}#${exportName}`)}${tail}`;
    }
  );
  return changed ? rewritten : null;
}

async function loadWorkspaceViteModule(
  rootDir: string,
  injected?: ViteRuntimeModuleLike
): Promise<ViteRuntimeModuleLike> {
  if (injected) return injected;
  const pkgAnchor = existsSync(join(rootDir, "package.json"))
    ? join(rootDir, "package.json")
    : join(dirname(rootDir), "package.json");
  const req = createRequire(pkgAnchor);
  const resolvedPath = req.resolve("vite");
  return (await import(
    pathToFileURL(resolvedPath).href
  )) as ViteRuntimeModuleLike;
}

/**
 * Boot a lightweight, zero-config Vite SSR server pre-wired for Remix 3 +
 * Cloudflare Workers (`cloudflare:workers` virtual stub) + `@pitlane/assets`
 * production manifest injection and `clientEntry(import.meta.url, ...)` rewriting.
 */
export async function createViteSsrPrerenderServer(
  options: ViteSsrPrerenderServerOptions = {}
): Promise<ViteSsrPrerenderServer> {
  const rootDir = options.root ? resolve(options.root) : process.cwd();
  const manifestFile = options.manifestFile
    ? resolve(rootDir, options.manifestFile)
    : discoverPitlaneManifest(rootDir, options.ssrOutDir);
  const hasManifest = Boolean(manifestFile && existsSync(manifestFile));
  const viteMod = await loadWorkspaceViteModule(rootDir, options.vite);

  const cfVirtualId = `${VIRTUAL_MODULE_PREFIX}remix-cache:cloudflare-workers`;
  const cloudflareStubPlugin: VitePluginLike = {
    name: "remix-cache:prerender-cloudflare-stub",
    resolveId(id) {
      if (id === "cloudflare:workers") return cfVirtualId;
      return null;
    },
    load(id) {
      if (id !== cfVirtualId) return null;
      return [
        `export const env = ${JSON.stringify(options.cloudflareEnv ?? {})};`,
        "export class WorkerEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }",
        "export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.state = ctx; this.env = env; } }",
        "export class RpcTarget {}",
      ].join("\n");
    },
  };

  const pitlaneManifestVirtualId = `${VIRTUAL_MODULE_PREFIX}remix-cache:prerender-pitlane-manifest`;
  const pitlaneManifestPlugin: VitePluginLike = {
    name: "remix-cache:prerender-pitlane-manifest",
    enforce: "pre",
    resolveId(id) {
      if (
        hasManifest &&
        (id === "@pitlane/assets/manifest" || id === "pitlane/assets/manifest")
      ) {
        return pitlaneManifestVirtualId;
      }
      return null;
    },
    load(id) {
      if (id !== pitlaneManifestVirtualId || !manifestFile) return null;
      return readFileSync(manifestFile, "utf8");
    },
  };

  const prerenderPlugins: VitePluginLike[] = [
    cloudflareStubPlugin,
    pitlaneManifestPlugin,
  ];

  if (options.transformClientEntries ?? true) {
    prerenderPlugins.push({
      name: "remix-cache:prerender-client-entry-transform",
      enforce: "pre",
      transform(code, id) {
        const next = rewriteTopLevelClientEntries(
          code,
          id,
          rootDir,
          viteMod.parseSync
        );
        return next ? { code: next, map: null } : null;
      },
    });
  }

  if (options.plugins) {
    prerenderPlugins.push(...options.plugins);
  }

  const server = await viteMod.createServer({
    configFile: false,
    root: rootDir,
    logLevel: options.logLevel ?? "error",
    appType: "custom",
    ...(options.alias ? { resolve: { alias: [...options.alias] } } : {}),
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true },
    ssr: {
      noExternal: [
        /^@pitlane\/assets(?:\/|$)/,
        /^pitlane(?:\/|$)/,
        ...(options.noExternal ?? []),
      ],
    },
    plugins: prerenderPlugins,
  });

  return {
    root: rootDir,
    manifestFile: hasManifest ? manifestFile : undefined,
    hasManifest,
    async ssrLoadModule<T = Record<string, unknown>>(url: string): Promise<T> {
      return (await server.ssrLoadModule(url)) as T;
    },
    async close(): Promise<void> {
      await server.close();
    },
  };
}

/**
 * Scoped wrapper around `createViteSsrPrerenderServer` that guarantees
 * `server.close()` always runs in a `finally` block.
 */
export async function withViteSsrPrerenderServer<TResult>(
  options: ViteSsrPrerenderServerOptions,
  callback: (server: ViteSsrPrerenderServer) => Promise<TResult>
): Promise<TResult> {
  const server = await createViteSsrPrerenderServer(options);
  try {
    return await callback(server);
  } finally {
    await server.close();
  }
}
