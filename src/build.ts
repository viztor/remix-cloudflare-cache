/**
 * Bundler-agnostic build, contract verification, and no-Vite asset precompilation
 * utilities (`remix-cloudflare-cache/build`).
 *
 * Zero Vite dependency — works identically from plain `node --import remix/node-tsx`,
 * Bun, Alchemy (rolldown), `cf` (Vite), or Wrangler (esbuild):
 *
 * - `verifyWorkerModuleExports(mod, cacheConfig)` — runtime contract check
 * - `extractStaticEsmExports(source)` / `auditWorkerBundleExports(bundlePath, cacheConfig)` — static ESM bundle gate
 * - `auditClientEntries(options)` — verifies every `clientEntry("<url>#<Export>")` exists in the client bundle
 * - `precompileRemixAssets(assetServer, options)` — precompiles Remix 3 `remix/assets` (`createAssetServer`)
 *   into static files + `asset-manifest.json` + `_headers` for Cloudflare Static Assets (zero Vite needed)
 * - Re-exports `prerenderStaticRoutes`, `generateStaticHeadersFile`, and `resolveCloudflareCacheConfig`
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";

import {
  resolveCloudflareCacheConfig,
  type CloudflareCacheConfigInput,
} from "./cloudflare-config.ts";
import {
  DEFAULT_STATIC_HEADERS_RULES,
  generateStaticHeadersFile,
  type StaticHeadersRule,
} from "./static-assets.ts";

export {
  estimateCloudflareCost,
  type CloudflareUsage,
} from "./cloudflare-cost.ts";
export {
  createCfCacheConfig,
  createWranglerCacheConfig,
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
  CloudflareCacheConfigInput,
  ResolvedCloudflareCacheConfig,
  ResolvedScopeEpochDoConfig,
  ResolvedTenantEpochDoConfig,
  ScopeEpochDoConfigInput,
  TenantEpochDoConfigInput,
} from "./cloudflare-config.ts";
export {
  auditStaticAssetsBudget,
  buildStaticFrameAssetPath,
  CLOUDFLARE_MAX_STATIC_ASSET_BYTES,
  CLOUDFLARE_MAX_STATIC_ASSETS,
  DEFAULT_PRERENDER_CONCURRENCY,
  DEFAULT_PRERENDER_MAX_ASSETS,
  DEFAULT_PRERENDER_WARN_ASSETS,
  DEFAULT_STATIC_FRAMES_PREFIX,
  prerenderStaticRoutes,
} from "./prerender.ts";
export type { DirectAssetsOptions } from "./direct-assets.ts";
export type {
  PrerenderBudgetOptions,
  PrerenderFailure,
  PrerenderHtmlValidationContext,
  PrerenderStaticRoutesOptions,
  PrerenderSummary,
  PrerenderVariant,
  PrerenderVariantHeadersInput,
  StaticAssetsBudgetOptions,
  StaticAssetsBudgetReport,
  StaticFramePrerenderSpec,
} from "./prerender.ts";
export {
  DEFAULT_STATIC_HEADERS_RULES,
  generateStaticHeadersFile,
} from "./static-assets.ts";
export type { StaticHeadersRule } from "./static-assets.ts";

// ── 1. Runtime & Static Worker Entrypoint Contract Verification ──────────────

export type WorkerExportsAuditResult = {
  ok: boolean;
  source: string;
  declaredEntrypoints: string[];
  foundExports: string[];
  missingEntrypoints: string[];
  hasDefaultExport: boolean;
  errors: string[];
};

function resolveRequiredExportGroups(
  cacheConfig?: CloudflareCacheConfigInput
): {
  cacheEntrypoints: string[];
  durableObjects: string[];
  declared: string[];
} {
  const resolved = resolveCloudflareCacheConfig(cacheConfig);
  const cacheEntrypoints = [
    resolved.edgeEntrypoint,
    ...(resolved.dataEntrypoint ? [resolved.dataEntrypoint] : []),
  ];
  return {
    cacheEntrypoints,
    durableObjects: resolved.durableObjectExports,
    declared: resolved.requiredExports,
  };
}

/**
 * Verify at runtime (in Node tests or inside `workerd`) that an imported Worker
 * module exports `default.fetch`, every `WorkerEntrypoint` class declared in
 * `cacheConfig` (`EdgeCache`, `PageCache`, `DataCache`), and any configured
 * Durable Object classes (`TenantEpochDO`).
 */
export function verifyWorkerModuleExports(
  workerModule: Record<string, unknown>,
  cacheConfig?: CloudflareCacheConfigInput & {
    /** Also verify `.prototype.purge` and `.prototype.invalidate` exist on each cached entrypoint class. Defaults to `true`. */
    requirePurgeMethods?: boolean;
  }
): WorkerExportsAuditResult {
  const { cacheEntrypoints, durableObjects, declared } =
    resolveRequiredExportGroups(cacheConfig);
  const foundExports = Object.keys(workerModule);
  const errors: string[] = [];
  const missingEntrypoints: string[] = [];

  const defaultExport = workerModule.default as { fetch?: unknown } | undefined;
  const hasDefaultExport =
    defaultExport !== null &&
    typeof defaultExport === "object" &&
    typeof defaultExport.fetch === "function";

  if (!hasDefaultExport) {
    errors.push(
      `Worker module must export a default handler object with a fetch() method.`
    );
  }

  const checkPurge = cacheConfig?.requirePurgeMethods ?? true;
  for (const name of cacheEntrypoints) {
    const exported = workerModule[name];
    if (typeof exported !== "function") {
      missingEntrypoints.push(name);
      errors.push(
        `Worker module is missing configured Workers Cache entrypoint export "${name}".`
      );
      continue;
    }
    const proto = (exported as { prototype?: Record<string, unknown> })
      .prototype;
    if (!proto || typeof proto.fetch !== "function") {
      errors.push(
        `Worker entrypoint "${name}" must be a WorkerEntrypoint class implementing fetch(request).`
      );
    }
    if (
      checkPurge &&
      proto &&
      (typeof proto.purge !== "function" ||
        typeof proto.invalidate !== "function")
    ) {
      errors.push(
        `Worker entrypoint "${name}" should implement purge(options) and invalidate(options) for O(1) tag eviction.`
      );
    }
  }

  for (const doName of durableObjects) {
    const exported = workerModule[doName];
    if (typeof exported !== "function") {
      missingEntrypoints.push(doName);
      errors.push(
        `Worker module is missing configured Durable Object export "${doName}".`
      );
      continue;
    }
    const proto = (exported as { prototype?: Record<string, unknown> })
      .prototype;
    const hasDoMethod =
      Boolean(proto) &&
      (typeof proto?.fetch === "function" ||
        typeof proto?.getEpochs === "function" ||
        typeof proto?.getEpoch === "function");
    if (!hasDoMethod) {
      errors.push(
        `Durable Object export "${doName}" must be a class implementing fetch(request) or RPC methods.`
      );
    }
  }

  return {
    ok: errors.length === 0,
    source: "module",
    declaredEntrypoints: declared,
    foundExports,
    missingEntrypoints,
    hasDefaultExport,
    errors,
  };
}

const REGEX_PRECEDING_KEYWORDS = new Set([
  "return",
  "throw",
  "case",
  "delete",
  "void",
  "typeof",
  "in",
  "instanceof",
  "of",
  "new",
  "yield",
  "await",
  "else",
  "do",
]);

function canPrecedeRegexLiteral(out: string[]): boolean {
  let k = out.length - 1;
  while (k >= 0 && /\s/.test(out[k]!)) k -= 1;
  if (k < 0) return true;
  const prev = out[k]!;
  if ("(,=:[!&|?{};+-*%^~<>".includes(prev)) return true;
  if (/[A-Za-z0-9_$]/.test(prev)) {
    let start = k;
    while (start > 0 && /[A-Za-z0-9_$]/.test(out[start - 1]!)) start -= 1;
    const word = out.slice(start, k + 1).join("");
    return REGEX_PRECEDING_KEYWORDS.has(word);
  }
  return false;
}

/**
 * Strip JS/TS comments, regex literals, and string/template literal contents
 * (preserving newlines and delimiters) so static ESM export matching never
 * triggers on comments/strings and never breaks on quotes inside regex literals
 * (e.g. `/['"&<>]/g` in HTML escapers).
 */
function stripCommentsAndStringBodies(source: string): string {
  const out: string[] = [];
  let i = 0;
  const len = source.length;
  while (i < len) {
    const ch = source[i]!;
    const next = source[i + 1];

    // Single-line comment
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < len && source[i] !== "\n") i += 1;
      continue;
    }
    // Block comment
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < len && !(source[i] === "*" && source[i + 1] === "/")) {
        if (source[i] === "\n") out.push("\n");
        i += 1;
      }
      i += 2;
      continue;
    }
    // Regex literal (skip character classes [...] so `/['"&<>]/g` never opens a string!)
    if (
      ch === "/" &&
      next !== undefined &&
      next !== "/" &&
      next !== "*" &&
      canPrecedeRegexLiteral(out)
    ) {
      let j = i + 1;
      let inClass = false;
      let closed = false;
      while (j < len) {
        const rc = source[j]!;
        if (rc === "\n" || rc === "\r") break;
        if (rc === "\\") {
          j += 2;
          continue;
        }
        if (rc === "[") {
          inClass = true;
        } else if (rc === "]" && inClass) {
          inClass = false;
        } else if (rc === "/" && !inClass) {
          j += 1;
          while (j < len && /[a-z]/i.test(source[j]!)) j += 1;
          closed = true;
          break;
        }
        j += 1;
      }
      if (closed) {
        out.push("/_/");
        i = j;
        continue;
      }
    }
    // Single or double quoted string (JS strings cannot cross unescaped newlines)
    if (ch === "'" || ch === '"') {
      const quote = ch;
      out.push(quote);
      i += 1;
      while (i < len && source[i] !== quote && source[i] !== "\n") {
        if (source[i] === "\\") i += 2;
        else i += 1;
      }
      out.push(quote);
      if (i < len && source[i] === quote) i += 1;
      continue;
    }
    // Template literal (preserve empty backticks; skip contents including nested ${...} & quotes)
    if (ch === "`") {
      out.push("`");
      i += 1;
      let depth = 0;
      while (i < len) {
        const tc = source[i]!;
        if (tc === "\\") {
          i += 2;
          continue;
        }
        if (depth === 0 && tc === "`") {
          break;
        }
        if (tc === "$" && source[i + 1] === "{") {
          depth += 1;
          i += 2;
          continue;
        }
        if (depth > 0) {
          if (tc === "'" || tc === '"') {
            const q = tc;
            i += 1;
            while (i < len && source[i] !== q && source[i] !== "\n") {
              if (source[i] === "\\") i += 2;
              else i += 1;
            }
            if (i < len && source[i] === q) i += 1;
            continue;
          }
          if (tc === "{") {
            depth += 1;
            i += 1;
            continue;
          }
          if (tc === "}") {
            depth -= 1;
            i += 1;
            continue;
          }
        }
        if (tc === "\n") out.push("\n");
        i += 1;
      }
      out.push("`");
      i += 1;
      continue;
    }
    out.push(ch);
    i += 1;
  }
  return out.join("");
}

/**
 * Strip JS/TS comments while preserving string/template literal contents and
 * regex character classes so static AST-free scanners (like `clientEntry(...)`)
 * never match commented-out code.
 */
function stripCommentsPreservingStrings(source: string): string {
  const out: string[] = [];
  let i = 0;
  const len = source.length;
  while (i < len) {
    const ch = source[i]!;
    const next = source[i + 1];

    if (ch === "/" && next === "/") {
      i += 2;
      while (i < len && source[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < len && !(source[i] === "*" && source[i + 1] === "/")) {
        if (source[i] === "\n") out.push("\n");
        i += 1;
      }
      i += 2;
      continue;
    }
    if (
      ch === "/" &&
      next !== undefined &&
      next !== "/" &&
      next !== "*" &&
      canPrecedeRegexLiteral(out)
    ) {
      let j = i + 1;
      let inClass = false;
      let closed = false;
      while (j < len) {
        const rc = source[j]!;
        if (rc === "\n" || rc === "\r") break;
        if (rc === "\\") {
          j += 2;
          continue;
        }
        if (rc === "[") {
          inClass = true;
        } else if (rc === "]" && inClass) {
          inClass = false;
        } else if (rc === "/" && !inClass) {
          j += 1;
          while (j < len && /[a-z]/i.test(source[j]!)) j += 1;
          closed = true;
          break;
        }
        j += 1;
      }
      if (closed) {
        out.push(source.slice(i, j));
        i = j;
        continue;
      }
    }
    if (ch === "'" || ch === '"') {
      const quote = ch;
      out.push(quote);
      i += 1;
      while (i < len && source[i] !== quote && source[i] !== "\n") {
        if (source[i] === "\\" && i + 1 < len) {
          out.push(source[i]!, source[i + 1]!);
          i += 2;
        } else {
          out.push(source[i]!);
          i += 1;
        }
      }
      if (i < len && source[i] === quote) {
        out.push(quote);
        i += 1;
      }
      continue;
    }
    if (ch === "`") {
      out.push("`");
      i += 1;
      while (i < len && source[i] !== "`") {
        if (source[i] === "\\" && i + 1 < len) {
          out.push(source[i]!, source[i + 1]!);
          i += 2;
        } else {
          out.push(source[i]!);
          i += 1;
        }
      }
      if (i < len && source[i] === "`") {
        out.push("`");
        i += 1;
      }
      continue;
    }
    out.push(ch);
    i += 1;
  }
  return out.join("");
}

/**
 * Extract all static ESM export names (including `"default"`) from a built
 * Worker JS bundle or TS source file (rolldown, Vite, esbuild, or raw ESM).
 *
 * Uses non-consuming lookbehinds `(?<=^|[;\n}])` so minified bundles with
 * adjacent `export{a as EdgeCache}export{b as default}` blocks never drop
 * subsequent exports, and ignores TypeScript type-only `export type` / `{ type X }`.
 */
export function extractStaticEsmExports(source: string): string[] {
  const clean = stripCommentsAndStringBodies(source);
  const found = new Set<string>();

  // 1. `export default ...`
  if (/(?<=^|[;\n}])\s*export\s+default\b/.test(clean)) {
    found.add("default");
  }

  // 2. `export [async] function|class|const|let|var <Ident>`
  for (const m of clean.matchAll(
    /(?<=^|[;\n}])\s*export\s+(?:async\s+)?(?:class|function|const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)/g
  )) {
    if (m[1]) found.add(m[1]);
  }

  // 3. `export const { PageCache, DataCache: MyData } = ...`
  for (const m of clean.matchAll(
    /(?<=^|[;\n}])\s*export\s+(?:const|let|var)\s*\{([^}]+)\}\s*=/g
  )) {
    const body = m[1] ?? "";
    for (const part of body.split(",")) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const withoutDefault = trimmed.split("=")[0]!.trim();
      const colonParts = withoutDefault.split(":");
      const boundName = (
        colonParts.length > 1 ? colonParts[1]! : colonParts[0]!
      ).trim();
      if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(boundName)) {
        found.add(boundName);
      }
    }
  }

  // 4. `export { local as Exported, PageCache, worker_default as default } [from "..."]`
  //    (Excludes `export type { ... }` and inline `{ type Foo }` specifiers)
  for (const m of clean.matchAll(/(?<=^|[;\n}])\s*export\s*\{([^}]+)\}/g)) {
    const body = m[1] ?? "";
    for (const part of body.split(",")) {
      const rawTrimmed = part.trim();
      if (!rawTrimmed || /^type\s+(?!as\b)/.test(rawTrimmed)) continue;
      const asMatch = /\bas\s+([A-Za-z_$][A-Za-z0-9_$]*)$/.exec(rawTrimmed);
      const exportName = asMatch ? asMatch[1]! : rawTrimmed;
      if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(exportName)) {
        found.add(exportName);
      }
    }
  }

  // 5. `export * as Namespace from "..."`
  for (const m of clean.matchAll(
    /(?<=^|[;\n}])\s*export\s*\*\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*)\b/g
  )) {
    if (m[1]) found.add(m[1]);
  }

  return [...found].sort();
}

/**
 * Audit a built Worker bundle (from Alchemy rolldown, `cf build`, Wrangler
 * esbuild, or raw TS source) to guarantee every configured Workers Cache
 * entrypoint (`EdgeCache`, `PageCache`, `DataCache`), Durable Object
 * (`TenantEpochDO`), and `default` is statically exported.
 *
 * Safe in plain Node without executing `"cloudflare:workers"`.
 */
export function auditWorkerBundleExports(
  bundlePath: string,
  cacheConfig?: CloudflareCacheConfigInput
): WorkerExportsAuditResult {
  const resolvedPath = resolve(bundlePath);
  const { declared } = resolveRequiredExportGroups(cacheConfig);

  if (!existsSync(resolvedPath)) {
    return {
      ok: false,
      source: resolvedPath,
      declaredEntrypoints: declared,
      foundExports: [],
      missingEntrypoints: declared,
      hasDefaultExport: false,
      errors: [`Worker bundle not found at ${resolvedPath}.`],
    };
  }

  const source = readFileSync(resolvedPath, "utf8");
  const foundExports = extractStaticEsmExports(source);
  const foundSet = new Set(foundExports);
  const hasDefaultExport = foundSet.has("default");
  const missingEntrypoints = declared.filter((name) => !foundSet.has(name));
  const errors: string[] = [];

  if (!hasDefaultExport) {
    errors.push(
      `Built Worker bundle "${resolvedPath}" is missing its default export.`
    );
  }
  for (const name of missingEntrypoints) {
    errors.push(
      `Built Worker bundle "${resolvedPath}" is missing configured Workers Cache entrypoint export "${name}" (found: ${foundExports.join(", ") || "none"}).`
    );
  }

  return {
    ok: errors.length === 0,
    source: resolvedPath,
    declaredEntrypoints: declared,
    foundExports,
    missingEntrypoints,
    hasDefaultExport,
    errors,
  };
}

// ── 2. Client Hydration Entry Contract Audit ────────────────────────────────

export type AuditClientEntriesOptions = {
  /** Root directory containing application source files (e.g. `app`). */
  appDir: string;
  /** Public URL path expected in `clientEntry("<bundleUrl>#<Export>", ...)` (e.g. `"/client/app.js"`). */
  bundleUrl: string;
  /** Built browser ESM file path on disk (e.g. `public/client/app.js`). */
  bundleFile: string;
  /**
   * Export verification strategy:
   * - `"auto"` (default): imports the bundle in Node for `typeof fn === "function"` checks,
   *   falling back automatically to static ESM export analysis if top-level browser globals
   *   (`window`, `document`, `HTMLElement`) throw in Node.
   * - `"static"`: checks ESM exports purely statically without executing browser code.
   * - `"import"`: strictly executes dynamic `import()` in Node.
   */
  verifyMode?: "auto" | "static" | "import";
  /** Directory basenames skipped when scanning `appDir`. Defaults to `[".git", "node_modules", "dist", "build"]`. */
  ignoreDirs?: readonly string[];
};

export type AuditClientEntriesResult = {
  ok: boolean;
  checked: number;
  bundleUrl: string;
  bundleFile: string;
  entries: { file: string; id: string }[];
  failures: string[];
};

const DEFAULT_CLIENT_AUDIT_IGNORE_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
]);

function walkSourceFiles(
  dir: string,
  ignoreDirs: ReadonlySet<string> = DEFAULT_CLIENT_AUDIT_IGNORE_DIRS
): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const dirent of readdirSync(dir, { withFileTypes: true })) {
    if (dirent.isDirectory()) {
      if (ignoreDirs.has(dirent.name)) continue;
      out.push(...walkSourceFiles(join(dir, dirent.name), ignoreDirs));
    } else if (/\.[jt]sx?$/.test(dirent.name)) {
      out.push(join(dir, dirent.name));
    }
  }
  return out;
}

function collectStaticBundleExports(
  entryFile: string,
  visited = new Set<string>()
): Set<string> {
  const abs = resolve(entryFile);
  if (visited.has(abs) || !existsSync(abs)) return new Set();
  visited.add(abs);

  const source = readFileSync(abs, "utf8");
  const exportsSet = new Set(extractStaticEsmExports(source));
  const clean = stripCommentsPreservingStrings(source);

  // Follow relative `export * from "./chunk.js"` re-exports in split browser bundles
  for (const m of clean.matchAll(
    /(?<=^|[;\n}])\s*export\s*\*\s+from\s*["'](\.[^"']+)["']/g
  )) {
    const relTarget = m[1];
    if (relTarget) {
      const childExports = collectStaticBundleExports(
        resolve(dirname(abs), relTarget),
        visited
      );
      for (const exp of childExports) {
        if (exp !== "default") exportsSet.add(exp);
      }
    }
  }
  return exportsSet;
}

/**
 * Verify every `clientEntry("<bundleUrl>#<Export>", ...)` in `appDir` resolves
 * to a real export in the built browser bundle at `bundleFile`.
 */
export async function auditClientEntries(
  options: AuditClientEntriesOptions
): Promise<AuditClientEntriesResult> {
  const appDir = resolve(options.appDir);
  const bundleFile = resolve(options.bundleFile);
  const ignoreDirs = options.ignoreDirs
    ? new Set(options.ignoreDirs)
    : DEFAULT_CLIENT_AUDIT_IGNORE_DIRS;
  const entries: { file: string; id: string }[] = [];

  for (const file of walkSourceFiles(appDir, ignoreDirs)) {
    const cleanSrc = stripCommentsPreservingStrings(readFileSync(file, "utf8"));
    for (const m of cleanSrc.matchAll(
      /\bclientEntry\(\s*["'`]([^"'`]+)["'`]/g
    )) {
      const id = m[1];
      if (id) {
        entries.push({
          file: file.slice(appDir.length + 1),
          id,
        });
      }
    }
  }

  if (entries.length === 0) {
    return {
      ok: true,
      checked: 0,
      bundleUrl: options.bundleUrl,
      bundleFile,
      entries,
      failures: [],
    };
  }

  if (!existsSync(bundleFile)) {
    return {
      ok: false,
      checked: entries.length,
      bundleUrl: options.bundleUrl,
      bundleFile,
      entries,
      failures: [
        `${entries.length} client entry/entries marked but ${options.bundleUrl} is missing at ${bundleFile}.`,
      ],
    };
  }

  const verifyMode = options.verifyMode ?? "auto";
  let runtimeBundle: Record<string, unknown> | null = null;
  let staticExports: Set<string> | null = null;

  if (verifyMode === "static") {
    staticExports = collectStaticBundleExports(bundleFile);
  } else {
    // Bust Node ESM module cache on repeated runs in long-lived dev processes / tests.
    const bust = `?audit=${Date.now()}_${Math.random().toString(36).slice(2)}`;
    try {
      runtimeBundle = (await import(
        pathToFileURL(bundleFile).href + bust
      )) as Record<string, unknown>;
    } catch (error) {
      if (verifyMode === "import") {
        throw error;
      }
      // Browser bundles that execute top-level DOM hydration (`document`, `window`)
      // throw in Node — fall back deterministically to static ESM export analysis.
      staticExports = collectStaticBundleExports(bundleFile);
    }
  }

  const failures: string[] = [];
  for (const { file, id } of entries) {
    const hash = id.lastIndexOf("#");
    if (hash === -1) {
      failures.push(`${file}: "${id}" has no #Export suffix`);
      continue;
    }
    const href = id.slice(0, hash);
    const exportName = id.slice(hash + 1);
    if (href !== options.bundleUrl) {
      failures.push(
        `${file}: "${id}" points at ${href}, but the built bundle is ${options.bundleUrl}`
      );
    } else if (runtimeBundle !== null) {
      if (typeof runtimeBundle[exportName] !== "function") {
        failures.push(
          `${file}: "${id}" names export "${exportName}", which the bundle does not export.`
        );
      }
    } else if (!staticExports?.has(exportName)) {
      failures.push(
        `${file}: "${id}" names export "${exportName}", which the bundle does not export.`
      );
    }
  }

  return {
    ok: failures.length === 0,
    checked: entries.length,
    bundleUrl: options.bundleUrl,
    bundleFile,
    entries,
    failures,
  };
}

// ── 3. No-Vite `remix/assets` Static Precompiler for Cloudflare Workers ─────

export type RemixAssetEntryLike = {
  url: string;
  filePath?: string;
  type?: string;
};

export type RemixScriptEntryLike = {
  href: string;
  importMap: {
    imports?: Record<string, string>;
    scopes?: Record<string, Record<string, string>>;
  };
  preloads: string[];
};

/**
 * Structural subset of Remix 3's `createAssetServer()` from `"remix/assets"`.
 * Keeps `remix-cloudflare-cache/build` free of a hard dependency on `"remix"`.
 */
export type RemixAssetServerLike = {
  getAssets(): Promise<readonly RemixAssetEntryLike[]>;
  fetch(request: Request): Promise<Response | null>;
  getHref?(assetPath: string): Promise<string>;
  getScriptEntry?(entry: string): Promise<RemixScriptEntryLike>;
  getImportMap?(entries?: readonly string[]): Promise<{
    imports?: Record<string, string>;
    scopes?: Record<string, Record<string, string>>;
  }>;
};

export type PrecompiledAssetManifest = {
  basePath: string;
  generatedAt: string;
  importMap: {
    imports?: Record<string, string>;
    scopes?: Record<string, Record<string, string>>;
  };
  entries: Record<
    string,
    {
      href: string;
      preloads: string[];
      importMap: RemixScriptEntryLike["importMap"];
    }
  >;
  files: Record<string, { contentType: string; bytes: number }>;
};

export type PrecompileRemixAssetsOptions = {
  /** Cloudflare Static Assets root directory (e.g. `"./public"`). */
  outDir: string;
  /** Asset server URL basePath (defaults to `"/assets"`). */
  basePath?: string;
  /** Optional origin used for synthetic `assetServer.fetch(...)` requests. */
  origin?: string;
  /** Optional browser script entry paths (e.g. `["app/client/public/entry.ts"]`) to record in `manifest.entries` + `manifest.importMap` and emit with all preloads/deps. */
  scriptEntries?: readonly string[];
  /** Optional non-script asset paths (CSS, images, fonts, e.g. `["app/ui/public/theme.css"]`) resolved via `assetServer.getHref(...)`. */
  assetEntries?: readonly string[];
  /** Also discover & emit non-internal reachable assets from `assetServer.getAssets()`. Defaults to `true` when neither `scriptEntries` nor `assetEntries` is provided. */
  includeDiscoveredAssets?: boolean;
  /** Path where the JSON manifest is written (defaults to `<outDir>/<basePath>/asset-manifest.json`). */
  manifestPath?: string;
  /** Clean `<outDir>/<basePath>` before emitting files. Defaults to `true`. */
  clean?: boolean;
  /** Also write Cloudflare `_headers` into `outDir` with immutable caching for fingerprinted assets. Defaults to `false`. */
  writeHeadersFile?: boolean;
  /** Extra `_headers` rules appended when `writeHeadersFile: true`. */
  extraHeaderRules?: readonly StaticHeadersRule[];
};

export type PrecompileRemixAssetsSummary = {
  filesWritten: number;
  totalBytes: number;
  manifestPath: string;
  manifest: PrecompiledAssetManifest;
  failures: { url: string; reason: string }[];
};

/**
 * Precompile Remix 3's native `remix/assets` (`createAssetServer`) into static
 * files + `asset-manifest.json` inside `outDir` for Cloudflare Static Assets —
 * letting pure Oxc Remix 3 apps deploy to Cloudflare Workers with **ZERO Vite**.
 */
export async function precompileRemixAssets(
  assetServer: RemixAssetServerLike,
  options: PrecompileRemixAssetsOptions
): Promise<PrecompileRemixAssetsSummary> {
  const outDir = resolve(options.outDir);
  const rawBase = (options.basePath ?? "/assets").trim();
  const cleanBase = rawBase.replace(/^\/+|\/+$/g, "");
  if (
    !cleanBase ||
    cleanBase
      .split("/")
      .some((part) => !part || part === "." || part === "..") ||
    /[\\?#*]/.test(cleanBase)
  ) {
    throw new TypeError(`Unsafe asset basePath: "${rawBase}"`);
  }
  const basePath = `/${cleanBase}`;
  const origin = (options.origin ?? "https://assets.invalid").replace(
    /\/+$/,
    ""
  );
  const assetSubdir = resolve(outDir, cleanBase);
  if (relative(outDir, assetSubdir).startsWith(`..${sep}`)) {
    throw new TypeError(`Unsafe asset basePath: "${rawBase}"`);
  }
  const manifestPath = resolve(
    options.manifestPath ?? join(assetSubdir, "asset-manifest.json")
  );

  if (options.clean ?? true) {
    await rm(assetSubdir, { recursive: true, force: true });
  }
  await mkdir(assetSubdir, { recursive: true });

  const entries: PrecompiledAssetManifest["entries"] = {};
  const scriptEntries = options.scriptEntries ?? [];
  const assetEntries = options.assetEntries ?? [];
  const urlsToEmit = new Set<string>();

  if (assetServer.getScriptEntry) {
    for (const entry of scriptEntries) {
      const resolvedEntry = await assetServer.getScriptEntry(entry);
      entries[entry] = {
        href: resolvedEntry.href,
        preloads: [...resolvedEntry.preloads],
        importMap: resolvedEntry.importMap,
      };
      urlsToEmit.add(resolvedEntry.href);
      for (const preload of resolvedEntry.preloads) {
        urlsToEmit.add(preload);
      }
      for (const mapped of Object.values(
        resolvedEntry.importMap.imports ?? {}
      )) {
        urlsToEmit.add(mapped);
      }
      for (const scopeMap of Object.values(
        resolvedEntry.importMap.scopes ?? {}
      )) {
        for (const mapped of Object.values(scopeMap)) {
          urlsToEmit.add(mapped);
        }
      }
    }
  }

  if (assetServer.getHref) {
    for (const assetPath of assetEntries) {
      urlsToEmit.add(await assetServer.getHref(assetPath));
    }
  }

  const includeDiscovered =
    options.includeDiscoveredAssets ??
    (scriptEntries.length === 0 && assetEntries.length === 0);

  if (includeDiscovered) {
    const discovered = await assetServer.getAssets();
    for (const item of discovered) {
      // Skip internal injected Oxc helper modules unless referenced by an explicit entry's import map / preloads.
      if (item.url.includes("/__@remix/injected/")) continue;
      if (assetServer.getHref && item.filePath) {
        urlsToEmit.add(await assetServer.getHref(item.filePath));
      } else {
        urlsToEmit.add(item.url);
      }
    }
  }

  const files: Record<string, { contentType: string; bytes: number }> = {};
  const failures: { url: string; reason: string }[] = [];
  let filesWritten = 0;
  let totalBytes = 0;

  for (const rawUrl of urlsToEmit) {
    const relUrl = rawUrl.startsWith("/") ? rawUrl : `/${rawUrl}`;
    try {
      const rawPath = relUrl.split(/[?#]/, 1)[0]!;
      let decodedRaw: string;
      try {
        decodedRaw = decodeURIComponent(rawPath);
      } catch {
        throw new Error("asset URL contains invalid percent encoding");
      }
      if (
        !decodedRaw.startsWith("/") ||
        decodedRaw.includes("\\") ||
        decodedRaw.includes("\0") ||
        decodedRaw.split("/").some((part) => part === "." || part === "..")
      ) {
        throw new Error("asset URL contains an unsafe path segment");
      }
      const res = await assetServer.fetch(new Request(`${origin}${relUrl}`));
      if (!res || !res.ok) {
        await res?.body?.cancel();
        failures.push({
          url: relUrl,
          reason: res ? `HTTP ${res.status}` : "returned null",
        });
        continue;
      }
      let assetUrl: URL;
      try {
        assetUrl = new URL(relUrl, origin);
      } catch {
        await res.body?.cancel();
        throw new Error("asset URL is invalid");
      }
      if (assetUrl.origin !== new URL(origin).origin) {
        await res.body?.cancel();
        throw new Error("asset URL must stay on the configured origin");
      }
      let decodedPath: string;
      try {
        decodedPath = decodeURIComponent(assetUrl.pathname);
      } catch {
        await res.body?.cancel();
        throw new Error("asset URL contains invalid percent encoding");
      }
      if (
        !decodedPath.startsWith("/") ||
        decodedPath.includes("\\") ||
        decodedPath.includes("\0") ||
        decodedPath.split("/").some((part) => part === "." || part === "..")
      ) {
        await res.body?.cancel();
        throw new Error("asset URL contains an unsafe path segment");
      }
      const bytes = new Uint8Array(await res.arrayBuffer());
      const contentType =
        res.headers.get("content-type") ?? "application/octet-stream";
      const targetFile = resolve(outDir, assetUrl.pathname.replace(/^\/+/, ""));
      if (targetFile === outDir || !targetFile.startsWith(`${outDir}${sep}`)) {
        throw new Error("asset URL escapes the output directory");
      }
      await mkdir(dirname(targetFile), { recursive: true });
      await writeFile(targetFile, bytes);
      files[relUrl] = { contentType, bytes: bytes.byteLength };
      filesWritten += 1;
      totalBytes += bytes.byteLength;
    } catch (error) {
      failures.push({
        url: relUrl,
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  }

  const importMap =
    assetServer.getImportMap && scriptEntries.length > 0
      ? await assetServer.getImportMap(scriptEntries)
      : { imports: {} };

  const manifest: PrecompiledAssetManifest = {
    basePath,
    generatedAt: new Date().toISOString(),
    importMap,
    entries,
    files,
  };

  await mkdir(dirname(manifestPath), { recursive: true });
  await writeFile(manifestPath, JSON.stringify(manifest, null, 2), "utf8");

  if (options.writeHeadersFile) {
    const assetRules: StaticHeadersRule[] = [
      {
        path: `${basePath}/*`,
        headers: {
          "Cache-Control": "public, max-age=31536000, immutable",
        },
      },
      ...DEFAULT_STATIC_HEADERS_RULES.filter((r) => r.path !== `${basePath}/*`),
      ...(options.extraHeaderRules ?? []),
    ];
    await writeFile(
      join(outDir, "_headers"),
      generateStaticHeadersFile(assetRules),
      "utf8"
    );
  }

  return {
    filesWritten,
    totalBytes,
    manifestPath,
    manifest,
    failures,
  };
}

export { defineCfRemixCacheConfig, withCfRemixCache } from "./cf.ts";
export {
  buildPrerenderAssetPath,
  DEFAULT_PRERENDER_PREFIX,
} from "./prerender-entry.ts";
export { withViteSsrPrerenderServer } from "./vite.ts";
