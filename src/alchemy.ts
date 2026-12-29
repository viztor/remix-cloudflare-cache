/**
 * `remix-cloudflare-cache/alchemy` — Optional Alchemy (`@alchemy.run/cloudflare`) deploy
 * and Vite build adapter.
 *
 * Kept strictly isolated from `remix-cloudflare-cache/vite` so regular Vite / `cf` /
 * Wrangler users never load Alchemy-specific code.
 *
 * Provides:
 * - **Deploy config helpers** (`withAlchemyRemixCache`, `createAlchemyRemixSite`,
 *   `createAlchemyRemixWorker`, `createAlchemyCacheBucketProps`, `createAlchemyCacheConfig`)
 *   supporting both `Cloudflare.Website.Vite` and `Cloudflare.Worker`.
 * - **Alchemy + Vite Pitlane manifest bridge** (`alchemyPitlaneManifestPlugin`
 *   and `remixCacheAlchemyVite`) — registers `@pitlane/assets`'s post-client
 *   `__pitlane_assets_manifest.js` into Alchemy's `alchemy:build-output` chunk
 *   collector (automatic no-op outside Alchemy builds).
 */

import {
  DEFAULT_API_CACHE_ENTRYPOINT,
  DEFAULT_DATA_CACHE_ENTRYPOINT,
  DEFAULT_EDGE_CACHE_ENTRYPOINT,
  DEFAULT_PAGE_CACHE_ENTRYPOINT,
  DEFAULT_SCOPE_EPOCH_DO_BINDING,
  DEFAULT_SCOPE_EPOCH_DO_EXPORT,
  DEFAULT_TENANT_EPOCH_DO_BINDING,
  DEFAULT_TENANT_EPOCH_DO_EXPORT,
  resolveCloudflareCacheConfig,
  type CloudflareCacheConfigInput,
  type CloudflareHtmlHandling,
  type CloudflareNotFoundHandling,
  type ResolvedCloudflareCacheConfig,
  type ResolvedScopeEpochDoConfig,
  type ResolvedTenantEpochDoConfig,
  type ScopeEpochDoConfigInput,
  type TenantEpochDoConfigInput,
} from "./cloudflare-config.ts";
import {
  DEFAULT_PITLANE_MANIFEST_FILE,
  remixCacheVite,
  type RemixCacheViteOptions,
  type VitePluginLike,
} from "./vite.ts";

export const PITLANE_ASSETS_MANIFEST_FILE = DEFAULT_PITLANE_MANIFEST_FILE;
export const ALCHEMY_CLOUDFLARE_VITE_INJECTED_ENV =
  "ALCHEMY_CLOUDFLARE_VITE_INJECTED";

/** True when running inside an Alchemy `Cloudflare.Website.Vite` child Vite build. */
export function isAlchemyViteBuild(): boolean {
  return process.env[ALCHEMY_CLOUDFLARE_VITE_INJECTED_ENV] === "1";
}

/**
 * Stand down a Vite plugin (such as `@cloudflare/vite-plugin`'s `cloudflare()`)
 * when Alchemy injects its own resource-aware `vite-plugin-cloudflare:alchemy`
 * plugin during `alchemy plan` / `alchemy deploy`.
 */
export function whenNotAlchemyInjected<TPlugin>(
  factory: () => TPlugin
): TPlugin | null {
  return isAlchemyViteBuild() ? null : factory();
}

export type AlchemyDurableObjectBindingLike = {
  kind: "Cloudflare.DurableObject";
  name: string;
  className: string;
  storage: "sqlite";
  scriptName?: string;
};

/**
 * Build an `@alchemy.run/cloudflare`-compatible SQLite Durable Object binding
 * descriptor (`isDurableObjectLike`) for `ScopeEpochDO` with zero runtime
 * dependency on `alchemy` or `effect`.
 */
export function createAlchemyScopeEpochBinding(options?: {
  exportName?: string;
  /** Env binding name exposed to the Worker (defaults to `exportName`). */
  bindingName?: string;
  workerName?: string;
}): AlchemyDurableObjectBindingLike {
  const exportName =
    options?.exportName?.trim() || DEFAULT_SCOPE_EPOCH_DO_EXPORT;
  const bindingName =
    options?.bindingName?.trim() ||
    (exportName === DEFAULT_SCOPE_EPOCH_DO_EXPORT
      ? DEFAULT_SCOPE_EPOCH_DO_BINDING
      : exportName);
  const workerName = options?.workerName?.trim();
  return {
    kind: "Cloudflare.DurableObject",
    name: bindingName,
    className: exportName,
    storage: "sqlite",
    ...(workerName ? { scriptName: workerName } : {}),
  };
}

/**
 * Backwards-compatible alias for `createAlchemyScopeEpochBinding` defaulting
 * `exportName` to `"TenantEpochDO"`.
 */
export function createAlchemyTenantEpochBinding(options?: {
  exportName?: string;
  bindingName?: string;
  workerName?: string;
}): AlchemyDurableObjectBindingLike {
  const exportName =
    options?.exportName?.trim() || DEFAULT_TENANT_EPOCH_DO_EXPORT;
  const bindingName =
    options?.bindingName?.trim() ||
    (exportName === DEFAULT_TENANT_EPOCH_DO_EXPORT
      ? DEFAULT_TENANT_EPOCH_DO_BINDING
      : exportName);
  return createAlchemyScopeEpochBinding({
    exportName,
    bindingName,
    workerName: options?.workerName,
  });
}

export type AlchemyCacheConfigFragment = {
  cache: { enabled: false; crossVersionCache: boolean };
  entrypoints: Record<string, { cache: { enabled: boolean } }>;
  assets: {
    directory?: string;
    htmlHandling: CloudflareHtmlHandling;
    notFoundHandling?: CloudflareNotFoundHandling;
    runWorkerFirst: false | string[];
  };
  compatibilityFlags: string[];
};

/**
 * Generate the schema-verified Workers Cache + Assets config fragment for an
 * Alchemy (`@alchemy.run/cloudflare`) `Worker(...)` or `Website.Vite(...)` definition.
 */
export function createAlchemyCacheConfig(
  input?: CloudflareCacheConfigInput
): AlchemyCacheConfigFragment {
  const resolved = resolveCloudflareCacheConfig(input);
  const entrypoints: Record<string, { cache: { enabled: boolean } }> = {
    default: { cache: { enabled: false } },
    [resolved.edgeEntrypoint]: { cache: { enabled: true } },
  };
  if (resolved.dataEntrypoint) {
    entrypoints[resolved.dataEntrypoint] = { cache: { enabled: true } };
  }

  return {
    cache: {
      enabled: false,
      crossVersionCache: resolved.crossVersionCache,
    },
    entrypoints,
    assets: {
      ...(resolved.assetsDirectory
        ? { directory: resolved.assetsDirectory }
        : {}),
      htmlHandling: resolved.htmlHandling,
      ...(resolved.notFoundHandling
        ? { notFoundHandling: resolved.notFoundHandling }
        : {}),
      runWorkerFirst:
        resolved.runWorkerFirst.length > 0 ? resolved.runWorkerFirst : false,
    },
    compatibilityFlags: resolved.compatibilityFlags,
  };
}

export type AlchemyCacheBucketOptions = {
  /** Cloudflare R2 bucket name (e.g. `"myapp-cache"`). */
  name: string;
  /** Days before stale R2 cache objects auto-expire. Defaults to `30`. */
  expireDays?: number;
  /** Lifecycle rule identifier. Defaults to `"expire-stale-cache"`. */
  lifecycleRuleId?: string;
  /** Allow destroying a non-empty cache bucket on teardown. Defaults to `true`. */
  forceDestroy?: boolean;
};

export type AlchemyCacheBucketProps = {
  name: string;
  forceDestroy: boolean;
  lifecycleRules: {
    id: string;
    enabled: true;
    deleteObjectsTransition: {
      condition: { type: "Age"; maxAge: number };
    };
  }[];
};

/**
 * Build standard `Cloudflare.R2.Bucket` props for a `remix-cloudflare-cache` R2 response
 * and data cache store, including automatic lifecycle expiration of stale keys.
 */
export function createAlchemyCacheBucketProps(
  options: AlchemyCacheBucketOptions
): AlchemyCacheBucketProps {
  const expireDays = Math.max(1, Math.floor(options.expireDays ?? 30));
  return {
    name: options.name,
    forceDestroy: options.forceDestroy ?? true,
    lifecycleRules: [
      {
        id: options.lifecycleRuleId ?? "expire-stale-cache",
        enabled: true,
        deleteObjectsTransition: {
          condition: { type: "Age", maxAge: expireDays * 86_400 },
        },
      },
    ],
  };
}

export type AlchemyWorkerCompatibilityLike = {
  date?: string;
  flags?: readonly string[];
  [key: string]: unknown;
};

export type AlchemyWorkerAssetsLike = {
  /** Optional for `Cloudflare.Website.Vite` where Vite's client build supplies static assets. */
  directory?: string;
  htmlHandling?: CloudflareHtmlHandling;
  notFoundHandling?: CloudflareNotFoundHandling;
  runWorkerFirst?: boolean | readonly string[];
  [key: string]: unknown;
};

export type AlchemyWorkerPropsLike = {
  cache?: { enabled?: boolean; crossVersionCache?: boolean };
  entrypoints?: Record<string, { cache?: { enabled: boolean } }>;
  assets?: AlchemyWorkerAssetsLike;
  compatibility?: AlchemyWorkerCompatibilityLike;
  env?: Record<string, unknown>;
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

export type AlchemyRemixCacheOptions = CloudflareCacheConfigInput & {
  /**
   * Optional cache environment partition (e.g. `"production"`, `"preview"`, or
   * Alchemy stage name) injected into `env.REMIX_CACHE_ENV` so preview deploys
   * never collide with production `crossVersionCache: true` entries.
   */
  cacheEnv?: string;
  /** Env binding name for `cacheEnv`. Defaults to `"REMIX_CACHE_ENV"`. Pass `null` to omit. */
  cacheEnvBinding?: string | null;
};

export type AlchemyEnhancedAssets<TAssets> = TAssets extends undefined
  ? undefined
  : TAssets & {
      htmlHandling: CloudflareHtmlHandling;
      notFoundHandling?: CloudflareNotFoundHandling;
      runWorkerFirst: boolean | string[];
    };

export type AlchemyEnhancedEnv<TProps extends AlchemyWorkerPropsLike> =
  TProps extends { env: infer TEnv extends Record<string, unknown> }
    ? { env: TEnv & Record<string, unknown> }
    : { env?: Record<string, unknown> };

/**
 * Enhance any Alchemy `Cloudflare.Worker(...)` or `Cloudflare.Website.Vite(...)`
 * props object with `remix-cloudflare-cache` Workers Cache lanes (`default`, `EdgeCache`,
 * optional `DataCache`), Static Assets prerender shielding, and `nodejs_compat`.
 *
 * Preserves all custom props, bindings, crons, observability, and `adopt(true)`
 * logical IDs so existing Alchemy state never churns.
 */
export function withAlchemyRemixCache<TProps extends AlchemyWorkerPropsLike>(
  workerProps: TProps,
  cacheOptions?: AlchemyRemixCacheOptions
): Omit<
  TProps,
  "assets" | "cache" | "entrypoints" | "compatibility" | "env"
> & {
  cache: { enabled: false; crossVersionCache: boolean };
  entrypoints: Record<string, { cache?: { enabled: boolean } }>;
  compatibility: AlchemyWorkerCompatibilityLike & { flags: string[] };
  assets: AlchemyEnhancedAssets<TProps["assets"]>;
} & AlchemyEnhancedEnv<TProps> {
  const resolved = resolveCloudflareCacheConfig({
    ...cacheOptions,
    assetsDirectory:
      cacheOptions?.assetsDirectory ?? workerProps.assets?.directory,
  });
  const fragment = createAlchemyCacheConfig({
    ...cacheOptions,
    assetsDirectory:
      cacheOptions?.assetsDirectory ?? workerProps.assets?.directory,
  });

  const mergedFlags = [
    ...new Set([
      ...fragment.compatibilityFlags,
      ...(workerProps.compatibility?.flags ?? []),
    ]),
  ];

  const mergedEntrypoints: Record<string, { cache?: { enabled: boolean } }> = {
    ...fragment.entrypoints,
    ...workerProps.entrypoints,
    default: { cache: { enabled: false } },
  };

  const mergedRunWorkerFirst = mergeRunWorkerFirst(
    fragment.assets.runWorkerFirst,
    workerProps.assets?.runWorkerFirst
  );

  const mergedAssets = workerProps.assets
    ? {
        ...workerProps.assets,
        htmlHandling:
          workerProps.assets.htmlHandling ?? fragment.assets.htmlHandling,
        ...(fragment.assets.notFoundHandling &&
        !workerProps.assets.notFoundHandling
          ? { notFoundHandling: fragment.assets.notFoundHandling }
          : {}),
        runWorkerFirst: mergedRunWorkerFirst,
      }
    : undefined;

  const cacheEnvBinding =
    cacheOptions?.cacheEnvBinding === undefined
      ? "REMIX_CACHE_ENV"
      : cacheOptions.cacheEnvBinding;
  let mergedEnv: Record<string, unknown> | undefined = workerProps.env
    ? { ...workerProps.env }
    : undefined;

  if (cacheOptions?.cacheEnv && cacheEnvBinding) {
    mergedEnv = {
      [cacheEnvBinding]: cacheOptions.cacheEnv,
      ...mergedEnv,
    };
  }
  if (resolved.scopeEpochDo) {
    const { bindingName, exportName, workerName } = resolved.scopeEpochDo;
    if (mergedEnv?.[bindingName] === undefined) {
      mergedEnv = {
        ...mergedEnv,
        [bindingName]: createAlchemyScopeEpochBinding({
          exportName,
          bindingName,
          workerName,
        }),
      };
    }
  }

  return {
    ...workerProps,
    cache: {
      enabled: false,
      crossVersionCache:
        workerProps.cache?.crossVersionCache ??
        fragment.cache.crossVersionCache,
    },
    entrypoints: mergedEntrypoints,
    compatibility: {
      ...workerProps.compatibility,
      flags: mergedFlags,
    },
    ...(mergedAssets ? { assets: mergedAssets } : {}),
    ...(mergedEnv ? { env: mergedEnv } : {}),
  } as unknown as Omit<
    TProps,
    "assets" | "cache" | "entrypoints" | "compatibility" | "env"
  > & {
    cache: { enabled: false; crossVersionCache: boolean };
    entrypoints: Record<string, { cache?: { enabled: boolean } }>;
    compatibility: AlchemyWorkerCompatibilityLike & { flags: string[] };
    assets: AlchemyEnhancedAssets<TProps["assets"]>;
  } & AlchemyEnhancedEnv<TProps>;
}

export type AlchemyCloudflareNamespaceLike<TWorkerReturn = unknown> = {
  Worker: (id: string, props: any) => TWorkerReturn;
  Workers: {
    VersionMetadata: () => unknown;
  };
};

export type AlchemyCloudflareWebsiteViteNamespaceLike<TSiteReturn = unknown> = {
  Website: {
    Vite: (id: string, props: any) => TSiteReturn;
  };
  Workers: {
    VersionMetadata: () => unknown;
  };
};

/**
 * Convenience wrapper for greenfield Alchemy `Cloudflare.Worker(...)` stacks:
 * injects `CF_VERSION_METADATA` alongside `withAlchemyRemixCache(...)`.
 */
export function createAlchemyRemixWorker<
  TCloudflare extends AlchemyCloudflareNamespaceLike<TWorkerReturn>,
  TProps extends AlchemyWorkerPropsLike,
  TWorkerReturn = ReturnType<TCloudflare["Worker"]>,
>(
  cloudflare: TCloudflare,
  id: string,
  workerProps: TProps,
  cacheOptions?: AlchemyRemixCacheOptions & {
    /** Env binding name for Workers Version Metadata. Defaults to `"CF_VERSION_METADATA"`. */
    versionMetadataBinding?: string | null;
  }
): TWorkerReturn {
  const enhanced = withAlchemyRemixCache(workerProps, cacheOptions);
  const bindingName =
    cacheOptions?.versionMetadataBinding === undefined
      ? "CF_VERSION_METADATA"
      : cacheOptions.versionMetadataBinding;

  const env = { ...(enhanced.env as Record<string, unknown> | undefined) };
  if (bindingName && env[bindingName] === undefined) {
    env[bindingName] = cloudflare.Workers.VersionMetadata();
  }

  return cloudflare.Worker(id, {
    ...enhanced,
    env,
  });
}

/**
 * Convenience wrapper for Alchemy `Cloudflare.Website.Vite(...)` stacks:
 * injects `CF_VERSION_METADATA`, `assets` prerender shielding (without setting
 * `assets.directory`, since Vite's client build supplies static assets), and
 * Workers Cache entrypoints.
 */
export function createAlchemyRemixSite<
  TCloudflare extends AlchemyCloudflareWebsiteViteNamespaceLike<TSiteReturn>,
  TProps extends AlchemyWorkerPropsLike,
  TSiteReturn = ReturnType<TCloudflare["Website"]["Vite"]>,
>(
  cloudflare: TCloudflare,
  id: string,
  siteProps: TProps,
  cacheOptions?: AlchemyRemixCacheOptions & {
    /** Env binding name for Workers Version Metadata. Defaults to `"CF_VERSION_METADATA"`. */
    versionMetadataBinding?: string | null;
  }
): TSiteReturn {
  const enhanced = withAlchemyRemixCache(
    {
      ...siteProps,
      assets: siteProps.assets ?? {},
    },
    cacheOptions
  );
  const bindingName =
    cacheOptions?.versionMetadataBinding === undefined
      ? "CF_VERSION_METADATA"
      : cacheOptions.versionMetadataBinding;

  const env = { ...(enhanced.env as Record<string, unknown> | undefined) };
  if (bindingName && env[bindingName] === undefined) {
    env[bindingName] = cloudflare.Workers.VersionMetadata();
  }

  return cloudflare.Website.Vite(id, {
    ...enhanced,
    env,
  });
}

export type AlchemyPitlaneManifestPluginOptions = {
  /**
   * Vite environment name that builds the Cloudflare Worker bundle.
   * Defaults to `"ssr"`. Set to `null` to inspect any environment.
   */
  workerEnvironment?: string | null;
  /**
   * When `true` (default), only emits the manifest bridge stub during
   * Alchemy-orchestrated Vite builds (`process.env.ALCHEMY_CLOUDFLARE_VITE_INJECTED === "1"`),
   * keeping plain `vite build` / `cf build` untouched.
   */
  onlyWhenInjected?: boolean;
};

/**
 * Vite plugin bridging `@pitlane/assets`'s post-client manifest into Alchemy's
 * `Cloudflare.Website.Vite` (`alchemy:build-output`) chunk collector.
 *
 * Emits a placeholder asset during SSR `generateBundle` (only when
 * `ALCHEMY_CLOUDFLARE_VITE_INJECTED === "1"` by default) so Alchemy registers
 * `__pitlane_assets_manifest.js` in `writeBundle` and lazily reads Pitlane's
 * real production manifest from disk after `builder.buildApp()` finishes.
 */
export function alchemyPitlaneManifestPlugin(
  options: AlchemyPitlaneManifestPluginOptions = {}
): VitePluginLike {
  const workerEnv =
    options.workerEnvironment === undefined ? "ssr" : options.workerEnvironment;
  const onlyWhenInjected = options.onlyWhenInjected ?? true;

  return {
    name: "remix-cache-alchemy:pitlane-manifest",
    apply: "build",
    enforce: "post",
    generateBundle(_outputOptions, bundle) {
      if (onlyWhenInjected && !isAlchemyViteBuild()) {
        return;
      }
      const envName = this.environment?.name;
      if (workerEnv !== null && envName && envName !== workerEnv) {
        return;
      }
      if (Object.hasOwn(bundle, PITLANE_ASSETS_MANIFEST_FILE)) return;

      const needsManifest = Object.values(bundle).some((item) => {
        if (item.type !== "chunk") return false;
        if (
          item.imports?.some(
            (imp) =>
              imp === "pitlane:assets-build-manifest" ||
              imp.endsWith(PITLANE_ASSETS_MANIFEST_FILE)
          )
        ) {
          return true;
        }
        return (
          typeof item.code === "string" &&
          (item.code.includes("pitlane:assets-build-manifest") ||
            item.code.includes(PITLANE_ASSETS_MANIFEST_FILE))
        );
      });

      if (!needsManifest || !this.emitFile) return;

      this.emitFile({
        type: "asset",
        fileName: PITLANE_ASSETS_MANIFEST_FILE,
        source: "export default { mode: 'unavailable' };\n",
      });
    },
  };
}

export type RemixCacheAlchemyViteOptions = RemixCacheViteOptions & {
  /**
   * Bridge `@pitlane/assets` (`__pitlane_assets_manifest.js`) into Alchemy's
   * `Cloudflare.Website.Vite` collector. Defaults to `true`.
   */
  pitlaneManifestBridge?: boolean | AlchemyPitlaneManifestPluginOptions;
};

/**
 * Convenience Vite plugin stack for Alchemy (`Cloudflare.Website.Vite`) apps:
 * composes pure `remixCacheVite(...)` with `alchemyPitlaneManifestPlugin(...)`.
 */
export function remixCacheAlchemyVite(
  options: RemixCacheAlchemyViteOptions = {}
): VitePluginLike[] {
  const { pitlaneManifestBridge = true, ...viteOptions } = options;
  const basePlugins = remixCacheVite(viteOptions);
  if (!pitlaneManifestBridge) return basePlugins;

  const bridgeOptions =
    typeof pitlaneManifestBridge === "object"
      ? {
          workerEnvironment: viteOptions.workerEnvironment,
          ...pitlaneManifestBridge,
        }
      : { workerEnvironment: viteOptions.workerEnvironment };

  return [...basePlugins, alchemyPitlaneManifestPlugin(bridgeOptions)];
}

export {
  DEFAULT_API_CACHE_ENTRYPOINT,
  DEFAULT_DATA_CACHE_ENTRYPOINT,
  DEFAULT_EDGE_CACHE_ENTRYPOINT,
  DEFAULT_PAGE_CACHE_ENTRYPOINT,
  DEFAULT_SCOPE_EPOCH_DO_BINDING,
  DEFAULT_SCOPE_EPOCH_DO_EXPORT,
  DEFAULT_TENANT_EPOCH_DO_BINDING,
  DEFAULT_TENANT_EPOCH_DO_EXPORT,
  resolveCloudflareCacheConfig,
};
export type {
  CloudflareCacheConfigInput,
  ResolvedCloudflareCacheConfig,
  ResolvedScopeEpochDoConfig,
  ResolvedTenantEpochDoConfig,
  ScopeEpochDoConfigInput,
  TenantEpochDoConfigInput,
};
