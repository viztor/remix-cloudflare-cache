import type {
  CloudflareHtmlHandling,
  CloudflareNotFoundHandling,
} from "./cloudflare-config.ts";

/** Build-time delivery for paths that are the same public document on every request. */
export type DirectAssetsOptions = {
  /** Exact paths only. No query variants, actions, per-host variants or SWR. */
  paths: readonly string[];
  /** Pass the final cf, Alchemy or Wrangler configuration, including asset overrides. */
  config: {
    cache?: { enabled?: boolean };
    entrypoints?: Record<string, { cache?: { enabled?: boolean } }>;
    exports?: Record<string, { type?: string; cache?: { enabled?: boolean } }>;
    assets?: {
      htmlHandling?: CloudflareHtmlHandling;
      notFoundHandling?: CloudflareNotFoundHandling;
      runWorkerFirst?: boolean | readonly string[];
      basePath?: string;
      html_handling?: CloudflareHtmlHandling;
      not_found_handling?: CloudflareNotFoundHandling;
      run_worker_first?: boolean | readonly string[];
      base_path?: string;
    };
  };
};

const start = "# remix-cloudflare-cache: direct assets (generated)\n";
const end = "# remix-cloudflare-cache: end direct assets\n";

// Exact _redirects sources, never Cloudflare placeholders, splats, protocol-
// relative URLs, dot segments or encoded path separators. Keep %20 for tags.
function literal(path: string): boolean {
  return (
    path === "/" ||
    (path.startsWith("/") &&
      path
        .slice(1)
        .split("/")
        .every(
          (part) =>
            /^(?:[A-Za-z0-9_~.-]|%20)+$/.test(part) &&
            part !== "." &&
            part !== ".."
        ))
  );
}

function rewrites(
  { paths, config }: DirectAssetsOptions,
  prefix: string,
  documents: readonly { route: string; assetPath: string }[]
): string[] {
  const { assets, cache } = config;
  const patterns = assets?.runWorkerFirst ?? assets?.run_worker_first;
  if (
    cache?.enabled !== false ||
    config.entrypoints?.default?.cache?.enabled === true ||
    config.exports?.default?.cache?.enabled === true ||
    !assets ||
    (assets.htmlHandling ?? assets.html_handling) !== "none" ||
    (assets.notFoundHandling ?? assets.not_found_handling ?? "none") !==
      "none" ||
    (assets.basePath ?? assets.base_path ?? "/") !== "/" ||
    (assets.htmlHandling !== undefined && assets.html_handling !== undefined) ||
    (assets.notFoundHandling !== undefined &&
      assets.not_found_handling !== undefined) ||
    (assets.basePath !== undefined && assets.base_path !== undefined) ||
    (assets.runWorkerFirst !== undefined &&
      assets.run_worker_first !== undefined) ||
    !literal(prefix) ||
    !Array.isArray(patterns) ||
    !patterns.includes(`${prefix}/*`) ||
    patterns.some((p) => p.startsWith("!"))
  ) {
    throw new Error(
      `Direct assets require cache.enabled: false, htmlHandling and notFoundHandling "none", and runWorkerFirst shielding ${prefix}/* without exclusions.`
    );
  }
  const targets = new Map<string, string>();
  const requested = new Set(paths);
  for (const { route, assetPath } of documents) {
    if (!requested.has(route)) continue;
    if (targets.has(route))
      throw new Error(
        `Ambiguous direct asset: ${route} has multiple variants.`
      );
    targets.set(route, assetPath);
  }
  return [...requested].sort().map((path) => {
    const target = targets.get(path);
    if (
      !target ||
      !literal(path) ||
      !literal(target) ||
      path === prefix ||
      path.startsWith(`${prefix}/`) ||
      /^\/_(?:headers|redirects|frames)(?:\/|$)/.test(path) ||
      patterns.some((p) =>
        p.includes("*") ? path.startsWith(p.split("*")[0]!) : path === p
      )
    ) {
      throw new Error(`Invalid, missing or Worker-first direct asset: ${path}`);
    }
    const line = `${path} ${target} 200`;
    if (line.length > 1000)
      throw new Error(
        `Direct asset exceeds the _redirects line limit: ${path}`
      );
    return line;
  });
}

/** Plan before cleaning, withdraw obsolete rules before rendering, publish only after success. */
export async function planDirectAssets(
  dir: string,
  direct: DirectAssetsOptions | undefined,
  prefix: string,
  documents: readonly { route: string; assetPath: string }[]
) {
  const rules = direct ? rewrites(direct, prefix, documents) : [];
  const { lstat, readFile, rm, writeFile } = await import("node:fs/promises");
  const { join } = await import("node:path");
  const file = join(dir, "_redirects");
  let original = "";
  try {
    if (direct && !(await lstat(file)).isFile()) {
      throw new Error("Direct assets require a regular _redirects file.");
    }
    original = await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  let manual = original;
  if (original.startsWith(start)) {
    const boundary = original.indexOf(end);
    if (boundary < 0 || !(await lstat(file)).isFile())
      throw new Error("Invalid generated _redirects block.");
    manual = original.slice(boundary + end.length);
  }
  if (manual.includes(start.trim()) || manual.includes(end.trim()))
    throw new Error("Misplaced generated _redirects block.");
  if (rules.length) {
    const sources = new Set(direct?.paths);
    let count = rules.length;
    for (const line of manual.split("\n")) {
      const source = line.trim().split(/\s+/, 1)[0];
      if (!source || source.startsWith("#")) continue;
      if (
        sources.has(source) ||
        source.includes("*") ||
        source.includes(":") ||
        line.length > 1000
      ) {
        throw new Error(`Conflicting or dynamic _redirects source: ${source}`);
      }
      count++;
    }
    if (count > 2000)
      throw new Error(
        `_redirects supports at most 2000 static rules; requested ${count}.`
      );
    // A direct rewrite takes priority over an existing public file. A
    // directory with the same name is fine: htmlHandling is explicitly none.
    for (const source of sources) {
      try {
        const entry = await lstat(join(dir, decodeURIComponent(source)));
        if (!entry.isDirectory()) {
          throw new Error(`Direct asset would shadow a public file: ${source}`);
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
  }
  if (original !== manual) {
    if (manual) await writeFile(file, manual);
    else await rm(file);
  }
  return async () => {
    if (rules.length)
      await writeFile(file, start + rules.join("\n") + "\n" + end + manual);
  };
}
