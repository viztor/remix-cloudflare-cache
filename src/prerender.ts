/**
 * Shared build-time & runtime path helpers for Tier 1 Static Assets
 * pre-rendered HTML snapshots (`public/__prerender/<variant>/<path>.html`).
 */

import { planDirectAssets, type DirectAssetsOptions } from "./direct-assets.ts";
import {
  hasCredentials,
  isDocumentSnapshotRequest,
  isHtmlContentType,
  isPublicSnapshot,
} from "./http-utils.ts";

export {
  buildPrerenderAssetPath,
  buildStaticFrameAssetPath,
  DEFAULT_PRERENDER_PREFIX,
  DEFAULT_STATIC_FRAMES_PREFIX,
  encodePrerenderSegment,
  encodePrerenderTarget,
  isInternalPrerenderPath,
} from "./prerender-paths.ts";
import {
  buildPrerenderAssetPath,
  buildStaticFrameAssetPath,
  DEFAULT_PRERENDER_PREFIX,
  DEFAULT_STATIC_FRAMES_PREFIX,
  encodePrerenderTarget,
} from "./prerender-paths.ts";

/** Default bounded worker-pool concurrency for `prerenderStaticRoutes`. */
export const DEFAULT_PRERENDER_CONCURRENCY = 16;

/** Cloudflare Workers Static Assets Free plan file count limit per deployment. */
export const CLOUDFLARE_MAX_STATIC_ASSETS = 20_000;
/** Cloudflare Workers Static Assets hard maximum single-file size (25 MiB). */
export const CLOUDFLARE_MAX_STATIC_ASSET_BYTES = 25 * 1024 * 1024;
/** Default warning threshold (75% of Cloudflare's 20,000-file Free allowance). */
export const DEFAULT_PRERENDER_WARN_ASSETS = 15_000;
/** Default ceiling leaving 500 files of headroom on the Free plan. */
export const DEFAULT_PRERENDER_MAX_ASSETS = 19_500;

const PROTECTED_STATIC_ROOT_ENTRIES = new Set([
  "assets",
  "client",
  "_headers",
  "_redirects",
  "__pitlane_assets_manifest.js",
]);

export type StaticFramePrerenderSpec = {
  /** Named `<Frame name="...">` target passed via `X-Remix-Target`. */
  target: string;
  /** Route pathnames to prerender as static fragment `index.html` files under `/_frames/<target>/...`. */
  routes: readonly string[];
  /** Synthetic origin used when `createRequest` is omitted. Defaults to `"https://prerender.invalid"`. */
  origin?: string;
  /** Optional custom directory where `/_frames/<target>/...` files are written (defaults to `assetsDir ?? budget.assetsRootDir`). */
  outDir?: string;
  /** Optional URL/directory prefix. Defaults to `"/_frames"`. */
  prefix?: string;
  /** Anonymous full GET. The builder always sets the frame header and declared target. */
  createRequest?: (routePath: string, target: string) => Request;
};

export type PrerenderVariantHeadersInput =
  | Readonly<Record<string, string>>
  | Headers
  | ((routePath: string) => Readonly<Record<string, string>> | Headers);

export type PrerenderVariant<TVariant = unknown> = {
  /** Subdirectory path under `prefix`, e.g. `"item/en"` or `""` for root URL-prefixed sites. Defaults to `""`. */
  variantPath?: string;
  /** Routes to pre-render for this variant (alias: `paths`). */
  routes?: readonly string[];
  /** Declarative alias for `routes`. */
  paths?: readonly string[];
  /** Synthetic request origin used when `createRequest` is omitted. Defaults to `"https://prerender.invalid"`. */
  origin?: string;
  /** Optional static headers or per-route header builder used when `createRequest` is omitted. */
  headers?: PrerenderVariantHeadersInput;
  /** Build an anonymous full GET for this variant. Optional when `origin`/`headers` suffice. */
  createRequest?: (routePath: string) => Request;
  /** Optional metadata for logging. */
  meta?: TVariant;
};

export type StaticAssetsBudgetOptions = {
  /** Root directory uploaded to Cloudflare Static Assets (e.g. `dist/client` or `public`). */
  dir: string;
  /** Emit a warning once total files reach this count. Defaults to `15_000`. */
  warnAtFiles?: number;
  /** Hard file count ceiling. Defaults to `19_500` (500-file headroom on Free). */
  maxFiles?: number;
  /** Hard per-file byte ceiling. Defaults to `25 * 1024 * 1024` (Cloudflare's 25 MiB limit). */
  maxFileBytes?: number;
  /** Directory basenames skipped during recursive scan. Defaults to `[".git", "node_modules"]`. */
  ignoreDirs?: readonly string[];
  /** Optional callback invoked for each non-fatal budget warning. */
  onWarn?: (message: string) => void;
  /** Throw an Error if `maxFiles` or `maxFileBytes` is exceeded. Defaults to `true`. */
  throwOnExceed?: boolean;
};

export type StaticAssetsBudgetReport = {
  ok: boolean;
  dir: string;
  totalFiles: number;
  totalBytes: number;
  largestFile: { path: string; bytes: number } | null;
  oversizedFiles: { path: string; bytes: number }[];
  warnAtFiles: number;
  maxFiles: number;
  maxFileBytes: number;
  utilizationPct: number;
  warnings: string[];
  errors: string[];
};

export type PrerenderBudgetOptions = {
  /** Optional count of existing non-prerender static assets (JS/CSS/images/fonts) already in the static root. */
  existingAssetCount?: number;
  /** Optional root static-assets directory to audit in full after prerendering finishes (defaults to `assetsDir` when provided). */
  assetsRootDir?: string;
  /** Emit a warning once total files reach this count. Defaults to `15_000`. */
  warnAtFiles?: number;
  /** Hard file count ceiling before failing. Defaults to `19_500`. */
  maxFiles?: number;
  /** Hard per-file byte ceiling. Defaults to `25 * 1024 * 1024` (25 MiB). */
  maxFileBytes?: number;
  /** Optional callback invoked for each non-fatal warning. */
  onWarn?: (message: string) => void;
};

export type PrerenderFailure = {
  variantPath: string;
  route: string;
  status: number;
  reason?: string;
};

export type PrerenderHtmlValidationContext = {
  variantPath: string;
  route: string;
  assetPath: string;
};

export type PrerenderStaticRoutesOptions = {
  /**
   * Root Static Assets directory (e.g. `"dist/client"` or `"public"`).
   * Snapshots default to `<assetsDir>/<prefix>` and static frames to
   * `<assetsDir>/_frames/<target>`. Reserve these directories for generated
   * output. `budget.assetsRootDir` defaults to `assetsDir`.
   */
  assetsDir?: string;
  /**
   * Explicit directory where prerendered HTML snapshots are written (e.g. `"public/__prerender"`).
   * Optional when `assetsDir` is provided.
   */
  outDir?: string;
  prefix?: string;
  variants: readonly PrerenderVariant[];
  /** Emit exact _redirects 200 rewrites for immutable public documents, bypassing all Worker logic. */
  directAssets?: DirectAssetsOptions;
  /** Optional Pattern B static `<Frame>` targets to prerender as `/_frames/<target>/<path>/index.html`. */
  staticFrames?: readonly StaticFramePrerenderSpec[];
  /** Return publicly reusable `200 text/html` without cookies or credential-dependent variants. */
  render: (request: Request) => Promise<Response> | Response;
  /** Clean generated directories before rendering. With `false`, failed routes still lose their old files. */
  cleanOutDir?: boolean;
  /** Bounded concurrent `render(request)` worker count. Defaults to `16`. */
  concurrency?: number;
  /** Require documents (not frame fragments) to include `<!DOCTYPE html` or `<html`. Defaults to `false`. */
  requireHtmlEnvelope?: boolean;
  /** Fail routes whose rendered HTML contains any of these substrings (e.g. stale fallback script tags). */
  disallowSubstrings?: readonly string[];
  /** Optional custom per-route HTML validator; return an error reason string or throw to mark failed. */
  validateHtml?: (
    html: string,
    context: PrerenderHtmlValidationContext
  ) => string | null | undefined | void;
  /** Throw an Error summarizing `failures` if any route fails. Defaults to `false`. */
  failOnRouteError?: boolean;
  /** Cloudflare Static Assets budget enforcement. Enabled by default; pass `false` to disable. */
  budget?: PrerenderBudgetOptions | false;
};

export type PrerenderSummary = {
  built: number;
  /** Alias for `built`. */
  written: number;
  skipped: number;
  /** Total planned routes across `variants` and `staticFrames`. */
  total: number;
  bytes: number;
  /** Alias for `bytes`. */
  totalBytes: number;
  maxFileBytes: number;
  durationMs: number;
  /** Resolved snapshot directory written on disk. */
  outDir: string;
  /** Full Static Assets directory budget report when `assetsDir` or `budget.assetsRootDir` is configured. */
  budgetReport?: StaticAssetsBudgetReport;
  failures: PrerenderFailure[];
  warnings: string[];
};

function formatMiB(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

function resolveVariantRoutes(variant: PrerenderVariant): readonly string[] {
  return variant.routes ?? variant.paths ?? [];
}

function snapshotPrefix(prefix: string): string {
  const clean = prefix.replace(/\/+$/, "");
  if (
    !clean ||
    !clean.startsWith("/") ||
    clean.startsWith("//") ||
    clean.includes("//") ||
    clean.includes("\\") ||
    clean.split("/").some((part) => part === "." || part === "..")
  ) {
    throw new Error(`Unsafe snapshot asset prefix: "${prefix}"`);
  }
  return clean;
}

function buildFrameRequest(
  spec: StaticFramePrerenderSpec,
  origin: string,
  route: string
): Request {
  const custom = spec.createRequest?.(route, spec.target);
  const headers = new Headers(custom?.headers);
  if (!headers.has("accept")) headers.set("accept", "text/html");
  headers.set("x-remix-frame", "true");
  headers.set("x-remix-target", spec.target);
  return new Request(
    custom ?? `${origin}${route.startsWith("/") ? route : `/${route}`}`,
    { headers }
  );
}

function buildVariantRequest(
  variant: PrerenderVariant,
  routePath: string
): Request {
  if (variant.createRequest) {
    return variant.createRequest(routePath);
  }
  const cleanOrigin = (variant.origin ?? "https://prerender.invalid").replace(
    /\/+$/,
    ""
  );
  const normalizedRoute = routePath.startsWith("/")
    ? routePath
    : `/${routePath}`;
  const rawHeaders =
    typeof variant.headers === "function"
      ? variant.headers(routePath)
      : variant.headers;
  const headers = new Headers(rawHeaders);
  if (!headers.has("accept")) {
    headers.set("Accept", "text/html");
  }
  return new Request(`${cleanOrigin}${normalizedRoute}`, {
    method: "GET",
    headers,
  });
}

class PrerenderBudgetExceededError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PrerenderBudgetExceededError";
  }
}

/**
 * Audit a built Static Assets directory (20,000 files on Free, 100,000 on Paid; 25 MiB each).
 *
 * Uses dynamic `node:fs/promises` + `node:path` imports so `prerender.ts`
 * stays safe to import in Cloudflare Workers bundles for path helpers alone.
 */
export async function auditStaticAssetsBudget(
  options: StaticAssetsBudgetOptions
): Promise<StaticAssetsBudgetReport> {
  const [{ readdir, stat }, pathMod] = await Promise.all([
    import("node:fs/promises"),
    import("node:path"),
  ]);

  const rootDir = pathMod.resolve(options.dir);
  const warnAtFiles = Math.max(
    1,
    Math.floor(options.warnAtFiles ?? DEFAULT_PRERENDER_WARN_ASSETS)
  );
  const maxFiles = Math.max(
    1,
    Math.floor(options.maxFiles ?? DEFAULT_PRERENDER_MAX_ASSETS)
  );
  const maxFileBytes = Math.max(
    1,
    Math.floor(options.maxFileBytes ?? CLOUDFLARE_MAX_STATIC_ASSET_BYTES)
  );
  const ignoreDirs = new Set(options.ignoreDirs ?? [".git", "node_modules"]);

  let totalFiles = 0;
  let totalBytes = 0;
  let largestFile: { path: string; bytes: number } | null = null;
  const oversizedFiles: { path: string; bytes: number }[] = [];

  const walk = async (dir: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return;
      throw error;
    }
    for (const entry of entries) {
      // Root router metadata isn't uploaded as a file. Counting it would
      // make a second audit fail after direct rewrites have been published.
      if (
        dir === rootDir &&
        (entry.name === "_redirects" ||
          entry.name === "_headers" ||
          entry.name === ".assetsignore") &&
        entry.isFile()
      )
        continue;
      const fullPath = pathMod.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (ignoreDirs.has(entry.name)) continue;
        await walk(fullPath);
        continue;
      }
      if (!entry.isFile()) continue;
      const info = await stat(fullPath);
      const relPath = pathMod
        .relative(rootDir, fullPath)
        .split(pathMod.sep)
        .join("/");
      totalFiles += 1;
      totalBytes += info.size;
      if (!largestFile || info.size > largestFile.bytes) {
        largestFile = { path: relPath, bytes: info.size };
      }
      if (info.size > maxFileBytes) {
        oversizedFiles.push({ path: relPath, bytes: info.size });
      }
    }
  };

  await walk(rootDir);

  const utilizationPct = Number(
    ((totalFiles / CLOUDFLARE_MAX_STATIC_ASSETS) * 100).toFixed(2)
  );
  const warnings: string[] = [];
  const errors: string[] = [];

  if (totalFiles > maxFiles) {
    errors.push(
      `Static assets budget exceeded in ${rootDir}: ${totalFiles} files > maxFiles (${maxFiles}). Move long-tail slugs from Tier 1 prerendering to Tier 2 R2/Edge ISR.`
    );
  } else if (totalFiles >= warnAtFiles) {
    const msg = `Static assets budget warning in ${rootDir}: ${totalFiles}/${CLOUDFLARE_MAX_STATIC_ASSETS} files (${utilizationPct}% of the Free plan limit; warnAtFiles=${warnAtFiles}, maxFiles=${maxFiles}). Consider keeping long-tail slugs on Tier 2 R2/Edge ISR.`;
    warnings.push(msg);
    options.onWarn?.(msg);
  }

  if (oversizedFiles.length > 0) {
    const sample = oversizedFiles
      .slice(0, 5)
      .map((f) => `${f.path} (${formatMiB(f.bytes)})`)
      .join(", ");
    errors.push(
      `Static assets size limit exceeded in ${rootDir}: ${oversizedFiles.length} file(s) exceed ${formatMiB(maxFileBytes)} (Cloudflare max is 25.00 MiB): ${sample}.`
    );
  }

  const report: StaticAssetsBudgetReport = {
    ok: errors.length === 0,
    dir: rootDir,
    totalFiles,
    totalBytes,
    largestFile,
    oversizedFiles,
    warnAtFiles,
    maxFiles,
    maxFileBytes,
    utilizationPct,
    warnings,
    errors,
  };

  if (!report.ok && (options.throwOnExceed ?? true)) {
    throw new Error(errors.join("\n"));
  }

  return report;
}

/**
 * Generic build-time prerender driver for any Remix 3 app.
 * Uses dynamic `node:fs/promises` + `node:path` imports so this file stays
 * safe to import in Cloudflare Workers bundles for path helpers alone.
 */
export async function prerenderStaticRoutes(
  options: PrerenderStaticRoutesOptions
): Promise<PrerenderSummary> {
  const [{ mkdir, readdir, rm, writeFile }, pathMod] = await Promise.all([
    import("node:fs/promises"),
    import("node:path"),
  ]);
  const started = Date.now();
  const prefix = options.prefix ?? DEFAULT_PRERENDER_PREFIX;
  const cleanPrefix = snapshotPrefix(prefix);
  const prefixSubpath = cleanPrefix.replace(/^\/+/, "");

  if (!options.assetsDir && !options.outDir) {
    throw new Error(
      'prerenderStaticRoutes requires either `assetsDir` (e.g. "dist/client" or "public") or `outDir` (e.g. "public/__prerender").'
    );
  }

  const budgetEnabled = options.budget !== false;
  const budgetOpts = options.budget === false ? undefined : options.budget;

  const resolvedAssetsDir = options.assetsDir
    ? pathMod.resolve(options.assetsDir)
    : undefined;
  const effectiveAssetsRootDir = budgetOpts?.assetsRootDir
    ? pathMod.resolve(budgetOpts.assetsRootDir)
    : resolvedAssetsDir;
  const prerenderOutDir = options.outDir
    ? pathMod.resolve(options.outDir)
    : pathMod.join(resolvedAssetsDir!, prefixSubpath);

  const warnings: string[] = [];
  const warnAtFiles = Math.max(
    1,
    Math.floor(budgetOpts?.warnAtFiles ?? DEFAULT_PRERENDER_WARN_ASSETS)
  );
  const maxFiles = Math.max(
    1,
    Math.floor(budgetOpts?.maxFiles ?? DEFAULT_PRERENDER_MAX_ASSETS)
  );
  const maxFileBytes = Math.max(
    1,
    Math.floor(budgetOpts?.maxFileBytes ?? CLOUDFLARE_MAX_STATIC_ASSET_BYTES)
  );

  const plannedVariantRoutes = options.variants.reduce(
    (sum, variant) => sum + resolveVariantRoutes(variant).length,
    0
  );
  const plannedFrameRoutes = (options.staticFrames ?? []).reduce(
    (sum, spec) => sum + spec.routes.length,
    0
  );
  const plannedRoutes = plannedVariantRoutes + plannedFrameRoutes;

  if (
    options.concurrency !== undefined &&
    !Number.isFinite(options.concurrency)
  ) {
    throw new RangeError("Prerender concurrency must be finite.");
  }
  if (
    budgetEnabled &&
    (!Number.isFinite(maxFiles) || !Number.isFinite(maxFileBytes))
  ) {
    throw new RangeError("Prerender budget limits must be finite.");
  }

  // Fail fast BEFORE rendering if planned static asset count already exceeds Cloudflare's cap
  if (budgetEnabled) {
    const existing = Math.max(
      0,
      Math.floor(budgetOpts?.existingAssetCount ?? 0)
    );
    const plannedTotal = existing + plannedRoutes;
    if (plannedTotal > maxFiles) {
      throw new Error(
        `Prerender static assets budget exceeded before render: ${plannedRoutes} prerender routes + ${existing} existing assets = ${plannedTotal} files > maxFiles (${maxFiles}). Move long-tail slugs to Tier 2 R2/Edge ISR.`
      );
    }
    if (plannedTotal >= warnAtFiles) {
      const pct = ((plannedTotal / CLOUDFLARE_MAX_STATIC_ASSETS) * 100).toFixed(
        2
      );
      const msg = `Prerender static assets budget warning: ${plannedTotal}/${CLOUDFLARE_MAX_STATIC_ASSETS} planned files (${pct}%, warnAtFiles=${warnAtFiles}, maxFiles=${maxFiles}).`;
      warnings.push(msg);
      budgetOpts?.onWarn?.(msg);
    }
  }

  // Non-destructive directory cleanup guard: never wipe the Static Assets root itself!
  if (options.cleanOutDir !== false) {
    const cwd = pathMod.resolve(process.cwd());
    const cwdRelative = pathMod.relative(prerenderOutDir, cwd);
    if (
      pathMod.dirname(prerenderOutDir) === prerenderOutDir ||
      prerenderOutDir === cwd ||
      (cwdRelative !== "" &&
        !cwdRelative.startsWith("..") &&
        !pathMod.isAbsolute(cwdRelative))
    ) {
      throw new Error(
        `Refusing to clean unsafe prerender outDir "${prerenderOutDir}".`
      );
    }
    if (effectiveAssetsRootDir && prerenderOutDir === effectiveAssetsRootDir) {
      throw new Error(
        `Refusing to clean outDir "${prerenderOutDir}" because it matches the Static Assets root directory — pass \`assetsDir: "${prerenderOutDir}"\` (or \`outDir: "${pathMod.join(prerenderOutDir, prefixSubpath)}"\`) so built client assets are preserved.`
      );
    }
    if (pathMod.basename(prerenderOutDir) !== prefixSubpath) {
      try {
        const existingEntries = await readdir(prerenderOutDir);
        if (existingEntries.length > 0) {
          const protectedEntries = existingEntries.filter((name) =>
            PROTECTED_STATIC_ROOT_ENTRIES.has(name)
          );
          const listed = (
            protectedEntries.length ? protectedEntries : existingEntries
          )
            .slice(0, 5)
            .join(", ");
          throw new Error(
            `Refusing to clean outDir "${prerenderOutDir}" because it contains existing files (${listed}) — pass \`cleanOutDir: false\`, a dedicated \`outDir\` ending in "${prefixSubpath}", or \`assetsDir\` with the default prefix so unrelated files are preserved.`
          );
        }
      } catch (error) {
        if (
          !(error instanceof Error) ||
          (error as NodeJS.ErrnoException).code !== "ENOENT"
        ) {
          throw error;
        }
      }
    }
  }

  type PrerenderTask = {
    route: string;
    assetPath: string;
    filePath: string;
  } & (
    | {
        kind: "variant";
        variant: PrerenderVariant;
        variantPath: string;
      }
    | {
        kind: "frame";
        frameSpec: StaticFramePrerenderSpec;
        origin: string;
      }
  );

  const tasks: PrerenderTask[] = [];
  const outputDirs = new Set([prerenderOutDir]);
  const destinations = new Set<string>();
  // Resolve every output before cleanup. Concurrent writes to e.g. / and
  // /index would otherwise nondeterministically overwrite the same file.
  const plan = (task: PrerenderTask) => {
    // Direct rewrites must never pick up another variant's bytes on a
    // case-insensitive build filesystem, even if CI runs on Linux.
    const destination = options.directAssets
      ? task.filePath.toLowerCase()
      : task.filePath;
    if (destinations.has(destination)) {
      throw new Error(
        `Duplicate snapshot output for ${task.route}: ${task.assetPath}`
      );
    }
    destinations.add(destination);
    tasks.push(task);
  };
  for (const variant of options.variants) {
    const variantPath = variant.variantPath ?? "";
    for (const route of resolveVariantRoutes(variant)) {
      const assetPath = buildPrerenderAssetPath(
        variantPath,
        route,
        cleanPrefix
      );
      plan({
        kind: "variant",
        variant,
        variantPath,
        route,
        assetPath,
        filePath: pathMod.join(
          prerenderOutDir,
          assetPath.slice(cleanPrefix.length + 1)
        ),
      });
    }
  }

  const defaultFrameRoot =
    effectiveAssetsRootDir ??
    (pathMod.basename(prerenderOutDir) === prefixSubpath
      ? pathMod.dirname(prerenderOutDir)
      : prerenderOutDir);

  for (const frameSpec of options.staticFrames ?? []) {
    const framePrefix = snapshotPrefix(
      frameSpec.prefix ?? DEFAULT_STATIC_FRAMES_PREFIX
    );
    const frameBaseDir = frameSpec.outDir
      ? pathMod.resolve(frameSpec.outDir)
      : defaultFrameRoot;
    const origin = (frameSpec.origin ?? "https://prerender.invalid").replace(
      /\/+$/,
      ""
    );

    if (!frameSpec.target.trim()) {
      throw new Error("Static frames require a named target.");
    }
    outputDirs.add(
      pathMod.join(
        frameBaseDir,
        framePrefix.replace(/^\/+/, ""),
        encodePrerenderTarget(frameSpec.target)
      )
    );

    for (const route of frameSpec.routes) {
      const assetPath = buildStaticFrameAssetPath(
        frameSpec.target,
        route,
        framePrefix
      );
      plan({
        kind: "frame",
        frameSpec,
        assetPath,
        filePath: pathMod.join(frameBaseDir, assetPath.replace(/^\/+/, "")),
        origin,
        route,
      });
    }
  }

  const directPaths = new Set(options.directAssets?.paths);
  const standardOutput =
    resolvedAssetsDir &&
    prerenderOutDir === pathMod.join(resolvedAssetsDir, prefixSubpath);
  if (
    options.directAssets &&
    (!standardOutput ||
      options.cleanOutDir === false ||
      !budgetEnabled ||
      effectiveAssetsRootDir !== resolvedAssetsDir)
  ) {
    throw new Error(
      "Direct assets require a clean build under assetsDir/<prefix> with the assetsDir budget check enabled."
    );
  }
  const publishDirectAssets = standardOutput
    ? await planDirectAssets(
        resolvedAssetsDir,
        options.directAssets,
        cleanPrefix,
        tasks.filter((task) => task.kind === "variant")
      )
    : undefined;

  if (options.cleanOutDir !== false) {
    for (const dir of outputDirs)
      await rm(dir, { recursive: true, force: true });
  }
  await mkdir(prerenderOutDir, { recursive: true });

  const concurrency = Math.max(
    1,
    Math.min(
      tasks.length || 1,
      Math.floor(options.concurrency ?? DEFAULT_PRERENDER_CONCURRENCY)
    )
  );
  const ensuredDirs = new Set<string>([prerenderOutDir]);
  const ensureParentDir = async (filePath: string): Promise<void> => {
    const dir = pathMod.dirname(filePath);
    if (ensuredDirs.has(dir)) return;
    await mkdir(dir, { recursive: true });
    ensuredDirs.add(dir);
  };

  let built = 0;
  let skipped = 0;
  let bytes = 0;
  let maxFileBytesSeen = 0;
  const failures: PrerenderFailure[] = [];

  const validateRenderedHtml = (
    html: string,
    ctx: PrerenderHtmlValidationContext,
    isDocument: boolean
  ): string | null => {
    if (
      isDocument &&
      options.requireHtmlEnvelope &&
      !/<!doctype\s+html/i.test(html) &&
      !/<html[\s>]/i.test(html)
    ) {
      return "non-HTML output (missing <!DOCTYPE html> / <html> envelope)";
    }
    for (const forbidden of options.disallowSubstrings ?? []) {
      if (forbidden && html.includes(forbidden)) {
        return `disallowed substring "${forbidden}" found in prerendered HTML`;
      }
    }
    if (options.validateHtml) {
      try {
        const customErr = options.validateHtml(html, ctx);
        if (typeof customErr === "string" && customErr.trim()) {
          return customErr.trim();
        }
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
    }
    return null;
  };

  let cursor = 0;
  let fatalError: unknown = null;

  const runWorker = async (): Promise<void> => {
    while (cursor < tasks.length && fatalError === null) {
      const index = cursor;
      cursor += 1;
      const task = tasks[index]!;
      const labelVariant =
        task.kind === "variant"
          ? task.variantPath
          : `frame:${task.frameSpec.target}`;
      const { assetPath, filePath } = task;
      const rejectSnapshot = async (status: number, reason: string) => {
        // Incremental builds must withdraw old copies even on a failed render.
        if (options.cleanOutDir === false) await rm(filePath, { force: true });
        failures.push({
          variantPath: labelVariant,
          route: task.route,
          status,
          reason,
        });
        skipped += 1;
      };

      try {
        const request =
          task.kind === "variant"
            ? buildVariantRequest(task.variant, task.route)
            : buildFrameRequest(task.frameSpec, task.origin, task.route);

        const direct = task.kind === "variant" && directPaths.has(task.route);
        const url = new URL(request.url);
        if (direct && (url.search || url.pathname !== task.route)) {
          await rejectSnapshot(
            400,
            "direct asset request must match the exact public path without a query"
          );
          continue;
        }
        if (
          request.method !== "GET" ||
          hasCredentials(request.headers) ||
          request.headers.has("range")
        ) {
          await rejectSnapshot(
            400,
            "snapshots require an anonymous, full GET request"
          );
          continue;
        }

        if (
          task.kind === "variant" &&
          !isDocumentSnapshotRequest(url.pathname, request.headers)
        ) {
          await rejectSnapshot(
            400,
            "expected a document request, not a frame or data request"
          );
          continue;
        }

        const response = await options.render(request);

        if (
          !isPublicSnapshot(response) ||
          (direct &&
            (response.redirected ||
              response.headers
                .get("vary")
                ?.split(",")
                .some(
                  (field) => field.trim().toLowerCase() !== "accept-encoding"
                )))
        ) {
          void response.body?.cancel().catch(() => {});
          await rejectSnapshot(
            response.status,
            response.status !== 200
              ? `HTTP ${response.status}`
              : !isHtmlContentType(response.headers)
                ? "expected text/html"
                : "response does not permit shared storage"
          );
          continue;
        }

        const html = await response.text();
        const fileBytes = Buffer.byteLength(html, "utf8");
        if (fileBytes > maxFileBytesSeen) {
          maxFileBytesSeen = fileBytes;
        }
        if (budgetEnabled && fileBytes > maxFileBytes) {
          const label =
            task.kind === "variant"
              ? `route "${task.variantPath}${task.route}"`
              : `static frame "${task.frameSpec.target}:${task.route}"`;
          throw new PrerenderBudgetExceededError(
            `Prerendered ${label} is ${formatMiB(fileBytes)}, exceeding maxFileBytes (${formatMiB(maxFileBytes)}; Cloudflare Static Assets single-file limit is 25.00 MiB).`
          );
        }

        const validationError = validateRenderedHtml(
          html,
          {
            variantPath: labelVariant,
            route: task.route,
            assetPath,
          },
          task.kind === "variant"
        );
        if (validationError) {
          await rejectSnapshot(response.status, validationError);
          continue;
        }

        await ensureParentDir(filePath);
        await writeFile(filePath, html, "utf8");
        built += 1;
        bytes += fileBytes;
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        await rejectSnapshot(500, msg);
        if (
          options.failOnRouteError &&
          !(error instanceof PrerenderBudgetExceededError)
        )
          continue;
        fatalError = error ?? new Error(msg);
        return;
      }
    }
  };

  await Promise.all(Array.from({ length: concurrency }, () => runWorker()));

  if (fatalError !== null) {
    throw fatalError instanceof Error
      ? fatalError
      : new Error(
          typeof fatalError === "string"
            ? fatalError
            : JSON.stringify(fatalError)
        );
  }

  if (
    failures.length > 0 &&
    (options.failOnRouteError || failures.some((f) => directPaths.has(f.route)))
  ) {
    const details = failures
      .slice(0, 20)
      .map((f) => {
        const prefixLabel = f.variantPath ? `${f.variantPath}:` : "";
        return `  - ${prefixLabel}${f.route} -> ${f.reason ?? `HTTP ${f.status}`}`;
      })
      .join("\n");
    throw new Error(
      `prerenderStaticRoutes: ${failures.length} route(s) failed:\n${details}`
    );
  }

  let budgetReport: StaticAssetsBudgetReport | undefined;
  if (budgetEnabled && effectiveAssetsRootDir) {
    budgetReport = await auditStaticAssetsBudget({
      dir: effectiveAssetsRootDir,
      warnAtFiles,
      maxFiles,
      maxFileBytes,
      onWarn: budgetOpts?.onWarn,
      throwOnExceed: true,
    });
    for (const w of budgetReport.warnings) {
      if (!warnings.includes(w)) warnings.push(w);
    }
  }
  // _redirects is router metadata, not a deployed asset. Never activate the
  // public mappings if the final directory scan failed.
  await publishDirectAssets?.();

  return {
    built,
    written: built,
    skipped,
    total: plannedRoutes,
    bytes,
    totalBytes: bytes,
    maxFileBytes: maxFileBytesSeen,
    durationMs: Date.now() - started,
    outDir: prerenderOutDir,
    ...(budgetReport ? { budgetReport } : {}),
    failures,
    warnings,
  };
}
