/**
 * `remix-cloudflare-cache/cf` — Path 2 deploy & local-dev adapter for Cloudflare's `cf` CLI
 * (`@cloudflare/config` / `cloudflare.config.ts`).
 *
 * Works both for:
 * 1. **Standalone `cf deploy` projects** (no Alchemy required).
 * 2. **Dual-path projects** (Alchemy deploys production while `cf dev` / `cf build`
 *    runs local dev & typegen) sharing one single cache config object so local
 *    dev and production never drift apart.
 */

import {
  createCfCacheConfig,
  resolveCloudflareCacheConfig,
  type CloudflareCacheConfigInput,
  type CloudflareHtmlHandling,
  type CloudflareNotFoundHandling,
} from "./cloudflare-config.ts";

export type CfWorkerAssetsLike = {
  htmlHandling?: CloudflareHtmlHandling;
  notFoundHandling?: CloudflareNotFoundHandling;
  basePath?: string;
  runWorkerFirst?: boolean | readonly string[];
};

export type CfWorkerConfigLike = {
  cache?: { enabled?: boolean; crossVersionCache?: boolean };
  exports?: Record<string, unknown>;
  assets?: CfWorkerAssetsLike;
  compatibilityFlags?: readonly string[];
  env?: Record<string, unknown>;
  [key: string]: unknown;
};

export type CfConfigContextLike = {
  isPreview?: boolean;
  mode?: string;
};

export type CfRemixCacheOptions = CloudflareCacheConfigInput & {
  /** Preview flag from `defineConfig(({ isPreview, mode }) => ...)`. */
  isPreview?: boolean;
  /** Mode string from `defineConfig(({ isPreview, mode }) => ...)`. */
  mode?: string;
  /**
   * Explicit cache environment partition value written to `REMIX_CACHE_ENV`
   * (defaults to `"preview"` when `isPreview` is true, else `mode ?? "production"`).
   * Prevents `cf previews deploy` from polluting production `crossVersionCache: true` entries.
   */
  cacheEnv?: string;
  /** Env binding name for the cache environment partition. Defaults to `"REMIX_CACHE_ENV"`. Pass `null` to omit. */
  cacheEnvBinding?: string | null;
  /** Env binding name for Workers Version Metadata (`{ type: "version-metadata" }`). Defaults to `"CF_VERSION_METADATA"`. Pass `null` to omit. */
  versionMetadataBinding?: string | null;
};

export type CfRootConfigLike<
  TWorker extends CfWorkerConfigLike = CfWorkerConfigLike,
> = {
  worker: TWorker;
  [key: string]: unknown;
};

function mergeRunWorkerFirst(
  injected: false | readonly string[],
  existing: boolean | readonly string[] | undefined
): boolean | string[] {
  if (existing === true) return true;
  const injectedArr = Array.isArray(injected) ? injected : [];
  const existingArr = Array.isArray(existing) ? existing : [];
  const merged = [...new Set([...injectedArr, ...existingArr])];
  return merged.length > 0 ? merged : false;
}

/**
 * Enhance a `cf/config` `worker` definition with `remix-cloudflare-cache` Workers Cache
 * exports (`PageCache`, `ApiCache`), Static Assets `runWorkerFirst` shielding,
 * and `nodejs_compat`.
 *
 * Strictly adheres to `@cloudflare/config`'s Zod schema:
 * - Never writes `"default"` under `exports` (avoids `@cloudflare/vite-plugin` SyntaxError).
 * - Uses `{ type: "worker", cache: { enabled: true } }` matching `exports.worker(...)`.
 * - Omits `assets.directory` / `assets.binding` (owned by Vite's `./public` convention).
 */
export function withCfRemixCache<TWorker extends CfWorkerConfigLike>(
  workerConfig: TWorker,
  cacheOptions?: CfRemixCacheOptions
): TWorker & {
  cache: { enabled: false; crossVersionCache: boolean };
  exports: Record<string, unknown>;
  assets: CfWorkerAssetsLike;
  compatibilityFlags: string[];
  env: Record<string, unknown>;
} {
  const resolved = resolveCloudflareCacheConfig(cacheOptions);
  const fragment = createCfCacheConfig(cacheOptions);

  if (workerConfig.exports && Object.hasOwn(workerConfig.exports, "default")) {
    throw new Error(
      `withCfRemixCache: worker.exports must not contain "default" (@cloudflare/vite-plugin fails with SyntaxError). Set worker-level cache.enabled: false instead.`
    );
  }

  const mergedFlags = [
    ...new Set([
      ...fragment.compatibilityFlags,
      ...(workerConfig.compatibilityFlags ?? []),
    ]),
  ];

  const mergedExports: Record<string, unknown> = {
    ...fragment.exports,
    ...workerConfig.exports,
  };

  const mergedRunWorkerFirst = mergeRunWorkerFirst(
    fragment.assets.runWorkerFirst,
    workerConfig.assets?.runWorkerFirst
  );

  const mergedAssets: CfWorkerAssetsLike = {
    ...workerConfig.assets,
    htmlHandling:
      workerConfig.assets?.htmlHandling ?? fragment.assets.htmlHandling,
    ...(fragment.assets.notFoundHandling &&
    !workerConfig.assets?.notFoundHandling
      ? { notFoundHandling: fragment.assets.notFoundHandling }
      : {}),
    runWorkerFirst: mergedRunWorkerFirst,
  };

  const mergedEnv: Record<string, unknown> = {
    ...workerConfig.env,
  };
  const versionBinding =
    cacheOptions?.versionMetadataBinding === undefined
      ? "CF_VERSION_METADATA"
      : cacheOptions.versionMetadataBinding;
  if (versionBinding && mergedEnv[versionBinding] === undefined) {
    mergedEnv[versionBinding] = { type: "version-metadata" };
  }
  const cacheEnvBinding =
    cacheOptions?.cacheEnvBinding === undefined
      ? "REMIX_CACHE_ENV"
      : cacheOptions.cacheEnvBinding;
  if (cacheEnvBinding && mergedEnv[cacheEnvBinding] === undefined) {
    const resolvedEnv =
      cacheOptions?.cacheEnv ??
      (cacheOptions?.isPreview
        ? "preview"
        : (cacheOptions?.mode ?? "production"));
    mergedEnv[cacheEnvBinding] = { type: "text", value: resolvedEnv };
  }
  if (resolved.tenantEpochDo) {
    const { exportName, bindingName } = resolved.tenantEpochDo;
    const workerName =
      resolved.tenantEpochDo.workerName ??
      (typeof workerConfig.name === "string" && workerConfig.name.trim()
        ? workerConfig.name.trim()
        : undefined);
    if (mergedExports[exportName] === undefined) {
      mergedExports[exportName] = {
        type: "durable-object",
        storage: "sqlite",
      };
    }
    if (workerName && mergedEnv[bindingName] === undefined) {
      mergedEnv[bindingName] = {
        type: "durable-object",
        worker: workerName,
        exportName,
      };
    }
  }

  return {
    ...workerConfig,
    cache: {
      enabled: false,
      crossVersionCache:
        workerConfig.cache?.crossVersionCache ??
        fragment.cache.crossVersionCache,
    },
    exports: mergedExports,
    assets: mergedAssets,
    compatibilityFlags: mergedFlags,
    env: mergedEnv,
  };
}

/**
 * Drop-in wrapper around `defineConfig` from `"cf/config"` for `cloudflare.config.ts`.
 *
 * Accepts either a static config object or `cf`'s contextual callback
 * `({ isPreview, mode }) => ({ worker: ... })` so preview deploys automatically
 * isolate their `REMIX_CACHE_ENV` from production `crossVersionCache: true` entries:
 *
 * ```ts
 * import { bindings, defineConfig } from "cf/config";
 * import { defineCfRemixCacheConfig } from "remix-cloudflare-cache/cf";
 * import * as entrypoint from "./worker.ts" with { type: "cf-worker" };
 *
 * export default defineCfRemixCacheConfig(defineConfig, ({ isPreview, mode }) => ({
 *   worker: {
 *     name: isPreview ? "my-app-preview" : "my-app",
 *     compatibilityDate: "2026-10-01",
 *     entrypoint,
 *     env: { CACHE: bindings.r2({ name: "my-app-cache" }) },
 *   },
 * }));
 * ```
 */
export function defineCfRemixCacheConfig<
  TDefineConfig extends (config: any) => any,
  TConfig extends CfRootConfigLike,
>(
  defineConfig: TDefineConfig,
  configOrFactory: TConfig | ((context: CfConfigContextLike) => TConfig),
  cacheOptions?: CfRemixCacheOptions
): ReturnType<TDefineConfig> {
  if (typeof configOrFactory === "function") {
    return defineConfig((context: CfConfigContextLike) => {
      const resolved = configOrFactory(context ?? {});
      return {
        ...resolved,
        worker: withCfRemixCache(resolved.worker, {
          ...cacheOptions,
          isPreview: cacheOptions?.isPreview ?? context?.isPreview,
          mode: cacheOptions?.mode ?? context?.mode,
        }),
      };
    });
  }
  return defineConfig({
    ...configOrFactory,
    worker: withCfRemixCache(configOrFactory.worker, cacheOptions),
  });
}

export {
  createCfCacheConfig,
  DEFAULT_API_CACHE_ENTRYPOINT,
  DEFAULT_DATA_CACHE_ENTRYPOINT,
  DEFAULT_EDGE_CACHE_ENTRYPOINT,
  DEFAULT_PAGE_CACHE_ENTRYPOINT,
  DEFAULT_SCOPE_EPOCH_DO_BINDING,
  DEFAULT_SCOPE_EPOCH_DO_EXPORT,
  DEFAULT_TENANT_EPOCH_DO_BINDING,
  DEFAULT_TENANT_EPOCH_DO_EXPORT,
  resolveCloudflareCacheConfig,
} from "./cloudflare-config.ts";
export type {
  CfCacheConfigFragment,
  CfDurableObjectExportEntry,
  CfWorkerExportEntry,
  CloudflareCacheConfigInput,
  ResolvedCloudflareCacheConfig,
  ResolvedScopeEpochDoConfig,
  ResolvedTenantEpochDoConfig,
  ScopeEpochDoConfigInput,
  TenantEpochDoConfigInput,
} from "./cloudflare-config.ts";
