/**
 * Safe Cloudflare deployment configuration builders (`remix-cloudflare-cache/cloudflare/config`).
 *
 * Encodes Cloudflare Workers Caching's four load-bearing deployment invariants
 * directly into schema-verified builders for **`cf` CLI** (`@cloudflare/config`)
 * and **Wrangler** (`wrangler.jsonc`), plus the canonical resolver reused by
 * companion deploy adapters such as `remix-cloudflare-cache/alchemy`:
 *
 * 1. **Worker-level `cache.enabled` is ALWAYS `false`, `crossVersionCache` defaults to `true`**:
 *    - Keeping `default` uncached lets auth, actions, PPR streams, and private APIs
 *      execute in-place (1x request charge, never loopback) and prevents Static Assets
 *      from being billed as Worker requests.
 *    - Enabling `crossVersionCache: true` keeps public APIs, SVG badges, sitemaps,
 *      and `robots.txt` warm across UI deploys while HTML / `<Frame>` / Remix `.data`
 *      routes pass `CF_VERSION_METADATA.id` via `ctx.props` to auto-rotate cleanly
 *      on every UI deploy!
 * 2. **2-Lane Default (`default` + `EdgeCache`), Optional 3-Lane (`PageCache` + `DataCache`)**:
 *    - Default 2-lane: a single `EdgeCache` cached `WorkerEntrypoint` partitions UI
 *      (`{ lane: "ui", v: BUILD_ID, rep }`), Public API (`{ lane: "api" }`), and shared
 *      cohort segments (`{ lane: "seg", cohort }`) via native `ctx.props` + `cf.cacheKey`
 *      without mutating `request.url`.
 *    - Optional 3-lane: pass `dataEntrypoint: "DataCache"` (and `pageEntrypoint: "PageCache"`)
 *      to isolate HTML and API onto separate cached entrypoints.
 * 3. **Never name a named export `"default"` in `cf` (`cloudflare.config.ts`)**:
 *    `@cloudflare/vite-plugin` emits invalid entry syntax
 *    (`SyntaxError: Unexpected token 'default'`) if `exports` contains `"default"`.
 * 4. **Static Assets stay `$0 req / $0 CPU`**:
 *    - When `prerenderPrefix: null`, `assets.runWorkerFirst` is set explicitly to `false`
 *      so `/assets/*`, `/client/*`, CSS, JS, fonts, and icons bypass Workers completely.
 *    - When `prerenderPrefix` is set (default `"/__prerender"`), `assets.runWorkerFirst`
 *      shields ONLY `["/__prerender/*"]` (returning 404 on external hits) while every
 *      other static asset still bypasses the Worker for `$0`.
 */

import { DEFAULT_PRERENDER_PREFIX } from "./prerender-paths.ts";

/** Default single cached Workers Cache entrypoint (2-lane `default` + `EdgeCache`). */
export const DEFAULT_EDGE_CACHE_ENTRYPOINT = "EdgeCache";

/** Legacy / 3-lane named Workers Cache entrypoint for public HTML pages & `<Frame>` fragments. */
export const DEFAULT_PAGE_CACHE_ENTRYPOINT = "PageCache";

/** Optional 3-lane named Workers Cache entrypoint for public JSON APIs, SVG badges & machine endpoints. */
export const DEFAULT_DATA_CACHE_ENTRYPOINT = "DataCache";

/** Backwards-compatible alias for `DEFAULT_DATA_CACHE_ENTRYPOINT`. */
export const DEFAULT_API_CACHE_ENTRYPOINT = DEFAULT_DATA_CACHE_ENTRYPOINT;

/** Default exported Durable Object class name for multi-channel shared scope epochs. */
export const DEFAULT_SCOPE_EPOCH_DO_EXPORT = "ScopeEpochDO";

/** Default `env` binding name for the `ScopeEpochDO` Durable Object namespace. */
export const DEFAULT_SCOPE_EPOCH_DO_BINDING = "SCOPE_EPOCH";

/** Backwards-compatible default exported Durable Object class name for tenant epochs. */
export const DEFAULT_TENANT_EPOCH_DO_EXPORT = "TenantEpochDO";

/** Backwards-compatible default `env` binding name for the `TenantEpochDO` Durable Object namespace. */
export const DEFAULT_TENANT_EPOCH_DO_BINDING = "TENANT_EPOCH";

/** Configuration for auto-wiring the SQLite `ScopeEpochDO` Durable Object export and binding. */
export type ScopeEpochDoConfigInput =
  | boolean
  | {
      exportName?: string;
      bindingName?: string;
      workerName?: string;
    };

/** Normalized SQLite `ScopeEpochDO` Durable Object export and binding configuration. */
export type ResolvedScopeEpochDoConfig = {
  exportName: string;
  bindingName: string;
  workerName?: string;
};

/** Backwards-compatible alias for `ScopeEpochDoConfigInput`. */
export type TenantEpochDoConfigInput = ScopeEpochDoConfigInput;

/** Backwards-compatible alias for `ResolvedScopeEpochDoConfig`. */
export type ResolvedTenantEpochDoConfig = ResolvedScopeEpochDoConfig;

export type CloudflareHtmlHandling =
  | "auto-trailing-slash"
  | "force-trailing-slash"
  | "drop-trailing-slash"
  | "none";

export type CloudflareNotFoundHandling =
  | "none"
  | "404-page"
  | "single-page-application";

export type CloudflareCacheConfigInput = {
  /**
   * Primary cached `WorkerEntrypoint` export name.
   * Defaults to `"EdgeCache"` (2-lane `default` + `EdgeCache`).
   */
  edgeEntrypoint?: string;
  /**
   * Alias for `edgeEntrypoint` (commonly `"PageCache"` when using a 3-lane setup
   * alongside `dataEntrypoint: "DataCache"`).
   */
  pageEntrypoint?: string;
  /**
   * Backwards-compatible alias for `edgeEntrypoint` / `pageEntrypoint`.
   */
  htmlEntrypoint?: string;
  /**
   * Optional dedicated data / API / SVG cached `WorkerEntrypoint` export name
   * for a 3-lane topology (`default` + `PageCache` + `DataCache`).
   * Defaults to `null` (2-lane `default` + `EdgeCache`).
   */
  dataEntrypoint?: string | null;
  /**
   * Backwards-compatible alias for `dataEntrypoint`.
   */
  apiEntrypoint?: string | null;
  /**
   * Worker-wide `crossVersionCache` flag (applies across all cached entrypoints
   * on the Worker). Defaults to `true` so `api-v1` responses survive UI deploys
   * while HTML / `<Frame>` / Remix `.data` routes auto-rotate via `CF_VERSION_METADATA.id`
   * passed in `ctx.props`.
   */
  crossVersionCache?: boolean;
  /**
   * Internal static HTML prerender prefix shielded via `runWorkerFirst`.
   * Defaults to `"/__prerender"`. Pass `null` to omit prerender shielding and
   * emit `runWorkerFirst: false` (so 100% of static assets bypass Workers for `$0`).
   */
  prerenderPrefix?: string | null;
  /** Additional path patterns that must invoke the Worker before Static Assets. */
  extraRunWorkerFirst?: readonly string[];
  /** Static assets `htmlHandling` behavior. Defaults to `"none"`. */
  htmlHandling?: CloudflareHtmlHandling;
  /** Optional static assets `notFoundHandling` behavior. */
  notFoundHandling?: CloudflareNotFoundHandling;
  /** Static assets directory (used by Alchemy & Wrangler; omitted in `cf/config`). */
  assetsDirectory?: string;
  /** Static assets binding name (used by Wrangler; defaults to `"ASSETS"`). */
  assetsBinding?: string;
  /** Additional Cloudflare compatibility flags (`"nodejs_compat"` is always included). */
  compatibilityFlags?: readonly string[];
  /**
   * Auto-wire the multi-channel SQLite `ScopeEpochDO` Durable Object export +
   * binding across `cf`, Wrangler, Alchemy, and `remix-cloudflare-cache/vite`.
   * Pass `true` for defaults (`exportName: "ScopeEpochDO"`, `bindingName: "SCOPE_EPOCH"`).
   */
  scopeEpochDo?: ScopeEpochDoConfigInput;
  /**
   * Backwards-compatible alias for `scopeEpochDo` using legacy defaults
   * (`exportName: "TenantEpochDO"`, `bindingName: "TENANT_EPOCH"`).
   */
  tenantEpochDo?: TenantEpochDoConfigInput;
};

export type ResolvedCloudflareCacheConfig = {
  /** Primary cached entrypoint name (default `"EdgeCache"`). */
  edgeEntrypoint: string;
  /** Alias for `edgeEntrypoint` (kept for 3-lane compatibility). */
  pageEntrypoint: string;
  /** Optional secondary data/API entrypoint name (`null` in 2-lane mode). */
  dataEntrypoint: string | null;
  /** Alias for `dataEntrypoint`. */
  apiEntrypoint: string | null;
  /** Normalized `ScopeEpochDO` (or legacy `TenantEpochDO`) config when enabled (`null` otherwise). */
  scopeEpochDo: ResolvedScopeEpochDoConfig | null;
  /** Backwards-compatible alias for `scopeEpochDo`. */
  tenantEpochDo: ResolvedTenantEpochDoConfig | null;
  /** Durable Object class names required on the Worker module exports. */
  durableObjectExports: string[];
  /** All required named class exports on the Worker module (`edgeEntrypoint`, optional `dataEntrypoint`, and `durableObjectExports`). */
  requiredExports: string[];
  crossVersionCache: boolean;
  /** Patterns forwarded to the Worker before Static Assets (`[]` emits `runWorkerFirst: false`). */
  runWorkerFirst: string[];
  htmlHandling: CloudflareHtmlHandling;
  notFoundHandling?: CloudflareNotFoundHandling;
  assetsDirectory?: string;
  assetsBinding: string;
  compatibilityFlags: string[];
};

function assertValidEntrypointName(name: string, role: string): string {
  const clean = name.trim();
  if (!clean) {
    throw new Error(`Invalid ${role} entrypoint name: must be non-empty.`);
  }
  if (clean === "default") {
    throw new Error(
      `Invalid ${role} entrypoint name "default": @cloudflare/vite-plugin fails with SyntaxError on an export named "default". Use a named WorkerEntrypoint class (e.g. "EdgeCache" or "PageCache").`
    );
  }
  if (!/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(clean)) {
    throw new Error(
      `Invalid ${role} entrypoint name "${clean}": must be a valid JS export identifier.`
    );
  }
  return clean;
}

function buildRunWorkerFirstList(
  prerenderPrefix: string | null | undefined,
  extra?: readonly string[]
): string[] {
  const patterns: string[] = [];
  if (prerenderPrefix !== null) {
    const cleanPrefix =
      (prerenderPrefix ?? DEFAULT_PRERENDER_PREFIX).replace(/\/+$/, "") ||
      DEFAULT_PRERENDER_PREFIX;
    patterns.push(`${cleanPrefix}/*`);
  }
  if (extra) {
    for (const item of extra) {
      const trimmed = item.trim();
      if (trimmed) patterns.push(trimmed);
    }
  }
  return [...new Set(patterns)];
}

/**
 * Validate and normalize shared Cloudflare cache deployment options once so
 * `cf` (`cloudflare.config.ts`), Wrangler, and optional adapters like
 * `remix-cloudflare-cache/alchemy` stay in strict lockstep.
 */
export function resolveCloudflareCacheConfig(
  input?: CloudflareCacheConfigInput
): ResolvedCloudflareCacheConfig {
  const edgeEntrypoint = assertValidEntrypointName(
    input?.edgeEntrypoint ??
      input?.pageEntrypoint ??
      input?.htmlEntrypoint ??
      DEFAULT_EDGE_CACHE_ENTRYPOINT,
    "edge cache"
  );
  const rawDataEntrypoint =
    input?.dataEntrypoint !== undefined
      ? input.dataEntrypoint
      : input?.apiEntrypoint;
  const dataEntrypoint =
    rawDataEntrypoint === undefined || rawDataEntrypoint === null
      ? null
      : assertValidEntrypointName(rawDataEntrypoint, "data cache");

  if (dataEntrypoint !== null && edgeEntrypoint === dataEntrypoint) {
    throw new Error(
      `Edge and data cache entrypoints must have distinct names (both received "${edgeEntrypoint}").`
    );
  }

  let scopeEpochDo: ResolvedScopeEpochDoConfig | null = null;
  const useScopeDefaults = Boolean(input?.scopeEpochDo);
  const rawEpochDoInput = input?.scopeEpochDo ?? input?.tenantEpochDo;
  if (rawEpochDoInput) {
    const rawDo = typeof rawEpochDoInput === "object" ? rawEpochDoInput : {};
    const defaultExport = useScopeDefaults
      ? DEFAULT_SCOPE_EPOCH_DO_EXPORT
      : DEFAULT_TENANT_EPOCH_DO_EXPORT;
    const defaultBinding = useScopeDefaults
      ? DEFAULT_SCOPE_EPOCH_DO_BINDING
      : DEFAULT_TENANT_EPOCH_DO_BINDING;
    const exportName = assertValidEntrypointName(
      rawDo.exportName ?? defaultExport,
      "scope epoch Durable Object"
    );
    const bindingName = (rawDo.bindingName ?? defaultBinding).trim();
    if (!bindingName) {
      throw new Error(
        "Invalid scopeEpochDo bindingName: must be a non-empty env identifier."
      );
    }
    if (exportName === edgeEntrypoint || exportName === dataEntrypoint) {
      throw new Error(
        `scopeEpochDo exportName "${exportName}" must be distinct from cached WorkerEntrypoint names.`
      );
    }
    const workerName = rawDo.workerName?.trim() || undefined;
    scopeEpochDo = {
      exportName,
      bindingName,
      ...(workerName ? { workerName } : {}),
    };
  }

  const durableObjectExports = scopeEpochDo ? [scopeEpochDo.exportName] : [];
  const requiredExports = [
    edgeEntrypoint,
    ...(dataEntrypoint ? [dataEntrypoint] : []),
    ...durableObjectExports,
  ];

  return {
    edgeEntrypoint,
    pageEntrypoint: edgeEntrypoint,
    dataEntrypoint,
    apiEntrypoint: dataEntrypoint,
    scopeEpochDo,
    tenantEpochDo: scopeEpochDo,
    durableObjectExports,
    requiredExports,
    crossVersionCache: input?.crossVersionCache ?? true,
    runWorkerFirst: buildRunWorkerFirstList(
      input?.prerenderPrefix,
      input?.extraRunWorkerFirst
    ),
    htmlHandling: input?.htmlHandling ?? "none",
    notFoundHandling: input?.notFoundHandling,
    assetsDirectory: input?.assetsDirectory,
    assetsBinding: input?.assetsBinding ?? "ASSETS",
    compatibilityFlags: [
      ...new Set(["nodejs_compat", ...(input?.compatibilityFlags ?? [])]),
    ],
  };
}

export type CfWorkerExportEntry = {
  type: "worker";
  cache: { enabled: true };
};

export type CfDurableObjectExportEntry = {
  type: "durable-object";
  storage: "sqlite";
};

export type CfCacheConfigFragment = {
  cache: { enabled: false; crossVersionCache: boolean };
  exports: Record<string, CfWorkerExportEntry | CfDurableObjectExportEntry>;
  assets: {
    htmlHandling: CloudflareHtmlHandling;
    notFoundHandling?: CloudflareNotFoundHandling;
    runWorkerFirst: false | string[];
  };
  compatibilityFlags: string[];
};

/**
 * Generate the schema-verified Workers Cache + Exports + Assets config fragment
 * for Cloudflare's `cf` CLI (`@cloudflare/config` / `cloudflare.config.ts`).
 *
 * Matches `@cloudflare/config`'s strict Zod schema:
 * - Uses `exports: { [name]: { type: "worker", cache: { enabled: true } } }`
 * - Never includes `"default"` in `exports` (avoids `@cloudflare/vite-plugin` SyntaxError)
 * - Omits `assets.directory` and `assets.binding` (owned by Vite's `./public` convention)
 */
export function createCfCacheConfig(
  input?: CloudflareCacheConfigInput
): CfCacheConfigFragment {
  const resolved = resolveCloudflareCacheConfig(input);
  const workerExports: Record<
    string,
    CfWorkerExportEntry | CfDurableObjectExportEntry
  > = {
    [resolved.edgeEntrypoint]: { type: "worker", cache: { enabled: true } },
  };
  if (resolved.dataEntrypoint) {
    workerExports[resolved.dataEntrypoint] = {
      type: "worker",
      cache: { enabled: true },
    };
  }
  if (resolved.tenantEpochDo) {
    workerExports[resolved.tenantEpochDo.exportName] = {
      type: "durable-object",
      storage: "sqlite",
    };
  }

  return {
    cache: {
      enabled: false,
      crossVersionCache: resolved.crossVersionCache,
    },
    exports: workerExports,
    assets: {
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

export type WranglerCacheConfigFragment = {
  cache: { enabled: false; cross_version_cache: boolean };
  entrypoints: Record<string, { cache: { enabled: true } }>;
  assets: {
    directory: string;
    binding: string;
    html_handling: CloudflareHtmlHandling;
    not_found_handling?: CloudflareNotFoundHandling;
    run_worker_first: false | string[];
  };
  compatibility_flags: string[];
  durable_objects?: {
    bindings: {
      name: string;
      class_name: string;
      script_name?: string;
    }[];
  };
  migrations?: {
    tag: string;
    new_sqlite_classes: string[];
  }[];
};

/**
 * Generate the Workers Cache + Assets config fragment for `wrangler.jsonc`.
 */
export function createWranglerCacheConfig(
  input?: CloudflareCacheConfigInput
): WranglerCacheConfigFragment {
  const resolved = resolveCloudflareCacheConfig(input);
  const entrypoints: Record<string, { cache: { enabled: true } }> = {
    [resolved.edgeEntrypoint]: { cache: { enabled: true } },
  };
  if (resolved.dataEntrypoint) {
    entrypoints[resolved.dataEntrypoint] = { cache: { enabled: true } };
  }

  return {
    cache: {
      enabled: false,
      cross_version_cache: resolved.crossVersionCache,
    },
    entrypoints,
    assets: {
      directory: resolved.assetsDirectory ?? "./public",
      binding: resolved.assetsBinding,
      html_handling: resolved.htmlHandling,
      ...(resolved.notFoundHandling
        ? { not_found_handling: resolved.notFoundHandling }
        : {}),
      run_worker_first:
        resolved.runWorkerFirst.length > 0 ? resolved.runWorkerFirst : false,
    },
    compatibility_flags: resolved.compatibilityFlags,
    ...(resolved.tenantEpochDo
      ? {
          durable_objects: {
            bindings: [
              {
                name: resolved.tenantEpochDo.bindingName,
                class_name: resolved.tenantEpochDo.exportName,
                ...(resolved.tenantEpochDo.workerName
                  ? { script_name: resolved.tenantEpochDo.workerName }
                  : {}),
              },
            ],
          },
          migrations: [
            {
              tag: "v1",
              new_sqlite_classes: [resolved.tenantEpochDo.exportName],
            },
          ],
        }
      : {}),
  };
}
