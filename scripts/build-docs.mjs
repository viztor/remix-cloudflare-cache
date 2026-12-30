#!/usr/bin/env node
/**
 * Zero-dependency documentation builder & CI link/sync validator for `remix-cloudflare-cache`.
 *
 * Usage:
 *   node scripts/build-docs.mjs          # Generates docs/API_REFERENCE.md & validates links
 *   node scripts/build-docs.mjs --check  # Fails non-zero if API_REFERENCE.md is out of date or any link breaks
 */

import { readdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = path.resolve(__dirname, "..");
const SRC_DIR = path.join(PKG_ROOT, "src");
const DOCS_DIR = path.join(PKG_ROOT, "docs");
const EXAMPLES_DIR = path.join(PKG_ROOT, "examples");
const API_REF_PATH = path.join(DOCS_DIR, "API_REFERENCE.md");

const checkOnly = process.argv.includes("--check");

const descriptions = {
  ".": "Request context, data loaders, rendered components, Remix middleware, cache policy and invalidation.",
  "./alchemy": "Alchemy deployment and build adapters.",
  "./build": "Build-time asset, entrypoint and bundle checks.",
  "./cf": "Cloudflare CLI integration.",
  "./client": "Browser helpers for static frame navigation.",
  "./cloudflare":
    "Worker entrypoints, gateway, scoped responses and storage adapters.",
  "./cloudflare/config": "Cloudflare configuration builders.",
  "./data":
    "Typed data loaders, rendered components and payload-aware caching.",
  "./fetch": "Outbound HTTP caching and reusable API clients.",
  "./i18n": "Route localization, translated paths and hreflang.",
  "./navigation": "Link and form helpers requiring Remix 3.",
  "./prerender": "Static HTML, frame assets and headers.",
  "./testing": "In-memory adapters with operation counters.",
  "./vite": "Vite plugin and prerender hooks.",
};
const manifest = JSON.parse(
  await readFile(path.join(PKG_ROOT, "package.json"), "utf8")
);
const SUBPATH_ENTRIES = Object.entries(manifest.exports).map(([key, file]) => {
  if (!descriptions[key]) throw new Error(`Missing export description: ${key}`);
  return {
    specifier: manifest.name + key.slice(1),
    entryFile: path.basename(file),
    description: descriptions[key],
  };
});

function cleanJsDoc(rawComment) {
  if (!rawComment) return "";
  return rawComment
    .replace(/^\/\*\*/, "")
    .replace(/\*\/$/, "")
    .split("\n")
    .map((line) => line.replace(/^\s*\*\s?/, "").trimEnd())
    .join("\n")
    .trim();
}

function firstParagraph(doc) {
  if (!doc) return "";
  const lines = [];
  for (const line of doc.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) {
      if (lines.length > 0) break;
      continue;
    }
    if (trimmed.startsWith("@")) break;
    lines.push(trimmed);
  }
  return lines.join(" ").replace(/\|/g, "\\|");
}

function extractModuleSummary(source) {
  const match = /^\s*(\/\*\*[\s\S]*?\*\/)/.exec(source);
  return match ? firstParagraph(cleanJsDoc(match[1])) : "";
}

function extractExportsFromModule(source) {
  const items = new Map();
  const lines = source.split("\n");
  let pendingDoc = null;
  let inBlock = false;
  let blockLines = [];

  for (const line of lines) {
    const trimmed = line.trim();

    if (inBlock) {
      blockLines.push(line);
      if (trimmed.includes("*/")) {
        inBlock = false;
        pendingDoc = blockLines.join("\n");
        blockLines = [];
      }
      continue;
    }

    if (trimmed.startsWith("/**")) {
      if (trimmed.includes("*/")) {
        pendingDoc = trimmed;
      } else {
        inBlock = true;
        blockLines = [line];
        pendingDoc = null;
      }
      continue;
    }

    const expMatch =
      /^export\s+(?:async\s+)?(function|const|class|type|interface)\s+([A-Za-z0-9_]+)/.exec(
        trimmed
      );
    if (expMatch) {
      const [, kind, name] = expMatch;
      items.set(name, {
        name,
        kind,
        summary: firstParagraph(cleanJsDoc(pendingDoc)),
      });
      pendingDoc = null;
      continue;
    }

    if (trimmed.length > 0 && !trimmed.startsWith("//")) {
      pendingDoc = null;
    }
  }

  return items;
}

async function parseEntryExports(entryFile) {
  const entryPath = path.join(SRC_DIR, entryFile);
  const entrySource = await readFile(entryPath, "utf8");
  const groups = new Map();

  // 1. Re-export blocks (`export { ... } from "./foo.ts";`)
  const reExportRe =
    /^[ \t]*export\s+(type\s+)?\{([^{}]*?)\}\s+from\s+"\.\/([^"]+)";/gm;
  let match = reExportRe.exec(entrySource);
  while (match) {
    const [, isType, body, relFile] = match;
    const names = body
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
      .map((s) => s.split(/\s+as\s+/)[0].trim());
    const entry = groups.get(relFile) ?? { values: [], types: [] };
    if (isType) entry.types.push(...names);
    else entry.values.push(...names);
    groups.set(relFile, entry);
    match = reExportRe.exec(entrySource);
  }

  // 2. Direct exports declared in the entry file itself (e.g. `i18n.ts`, `testing.ts`, `cloudflare-config.ts`)
  const direct = extractExportsFromModule(entrySource);
  if (direct.size > 0) {
    const selfEntry = groups.get(entryFile) ?? { values: [], types: [] };
    for (const info of direct.values()) {
      if (info.kind === "type" || info.kind === "interface") {
        selfEntry.types.push(info.name);
      } else {
        selfEntry.values.push(info.name);
      }
    }
    groups.set(entryFile, selfEntry);
  }

  return groups;
}

async function buildApiReferenceMarkdown() {
  const lines = [
    "---",
    `tags: [reference, ${manifest.name}]`,
    "status: note",
    "---",
    "",
    "<!-- GENERATED BY scripts/build-docs.mjs — DO NOT EDIT BY HAND -->",
    "",
    `# \`${manifest.name}\` API Reference`,
    "",
    "> [!info] Generated from the package export map and source comments. See [[README]] for setup.",
    "",
    "## Guide Index",
    "",
    "- [Package README](../README.md)",
    "- [Changelog](../CHANGELOG.md)",
    "- [Architectural Decisions, Evaluated Solutions & Setbacks Log](./ARCHITECTURAL_DECISIONS.md)",
    "- [Next.js 16 + React 19 Semantics, Server Actions & Optional i18n](./NEXTJS_REACT_SEMANTICS_AND_I18N.md)",
    "- [Cloudflare Caching Deep Dive (All 11 Mechanisms)](./CLOUDFLARE_CACHING_DEEP_DIVE.md)",
    "- [API Calls & Endpoints Cookbook](./API_CALLS_AND_ENDPOINTS.md)",
    "- [Dynamic Page Keying & Per-User Rules](./DYNAMIC_KEYING_AND_USER_RULES.md)",
    "- [Platform Interaction & Multi-Service Mesh](./PLATFORM_INTERACTION.md)",
    "- [Build, Prerender & Deploy Guide](./BUILD_AND_DEPLOY.md)",
    "- [Static Delivery and Cloudflare Cost](./STATIC_DELIVERY_AND_COST.md)",
    "",
    "## Subpath Exports Overview",
    "",
    "| Import Specifier | Entrypoint | Purpose |",
    "| --- | --- | --- |",
  ];

  for (const sub of SUBPATH_ENTRIES) {
    lines.push(
      `| \`${sub.specifier}\` | [\`src/${sub.entryFile}\`](../src/${sub.entryFile}) | ${sub.description} |`
    );
  }
  lines.push("");

  // Runnable examples index
  const exampleFiles = (await readdir(EXAMPLES_DIR))
    .filter((f) => f.endsWith(".ts"))
    .sort();
  if (exampleFiles.length > 0) {
    lines.push("## Runnable Examples", "");
    lines.push("| Example | Focus |");
    lines.push("| --- | --- |");
    for (const file of exampleFiles) {
      const src = await readFile(path.join(EXAMPLES_DIR, file), "utf8");
      const summary = extractModuleSummary(src) || file;
      lines.push(`| [${file}](../examples/${file}) | ${summary} |`);
    }
    lines.push("");
  }

  const seenValues = new Set();
  const seenTypes = new Set();
  const seenModules = new Set();

  for (const sub of SUBPATH_ENTRIES) {
    const groups = await parseEntryExports(sub.entryFile);
    lines.push(`## \`${sub.specifier}\``, "");
    lines.push(sub.description, "");

    for (const [relFile, group] of groups.entries()) {
      seenModules.add(relFile);
      const modPath = path.join(SRC_DIR, relFile);
      const modSource = await readFile(modPath, "utf8");
      const modSummary = extractModuleSummary(modSource);
      const extracted = extractExportsFromModule(modSource);

      lines.push(`### [\`src/${relFile}\`](../src/${relFile})`, "");
      if (modSummary) {
        lines.push(modSummary, "");
      }

      if (group.values.length > 0) {
        lines.push("| Export | Kind | Description |");
        lines.push("| --- | --- | --- |");
        for (const name of group.values) {
          seenValues.add(`${sub.specifier}:${name}`);
          const info = extracted.get(name);
          const kind = info?.kind ?? "export";
          const desc = info?.summary || "—";
          lines.push(`| \`${name}\` | \`${kind}\` | ${desc} |`);
        }
        lines.push("");
      }

      if (group.types.length > 0) {
        for (const t of group.types) seenTypes.add(`${sub.specifier}:${t}`);
        lines.push(
          `**Types:** ${group.types.map((t) => `\`${t}\``).join(", ")}`,
          ""
        );
      }
    }
  }

  lines.push(
    "---",
    "",
    `_Total public exports across ${SUBPATH_ENTRIES.length} subpaths (${seenModules.size} source modules): ${seenValues.size} runtime values, ${seenTypes.size} TypeScript types._`,
    ""
  );

  return lines.join("\n");
}

function normalizeForCheck(md) {
  return md
    .split("\n")
    .map((line) => {
      const trimmed = line.trim();
      if (trimmed.startsWith("|") && trimmed.endsWith("|")) {
        return trimmed
          .split("|")
          .map((cell) => {
            const c = cell.trim();
            return /^-+$/.test(c) ? "---" : c;
          })
          .join("|");
      }
      return trimmed;
    })
    .join("\n")
    .trim();
}

const README_PATH = path.join(PKG_ROOT, "README.md");
const REPO_URL = (manifest.repository?.url ?? "")
  .replace(/^git\+/, "")
  .replace(/\.git$/, "");
const README_REPO_PREFIXES = [
  `${REPO_URL}/blob/main/`,
  `${REPO_URL}/tree/main/`,
];

async function pathExists(resolved) {
  try {
    await stat(resolved);
    return true;
  } catch {
    return false;
  }
}

async function validateMarkdownLinks() {
  const mdFiles = [
    README_PATH,
    path.join(PKG_ROOT, "CHANGELOG.md"),
    ...(await readdir(DOCS_DIR))
      .filter((f) => f.endsWith(".md"))
      .map((f) => path.join(DOCS_DIR, f)),
  ];

  const broken = [];
  const linkRe = /\[[^\]]+\]\(([^)#]+)(?:#[^)]+)?\)/g;

  for (const filePath of mdFiles) {
    const content = await readFile(filePath, "utf8");
    let match = linkRe.exec(content);
    while (match) {
      const target = match[1].trim();
      let resolved = null;
      if (
        target &&
        !target.startsWith("http://") &&
        !target.startsWith("https://") &&
        !target.startsWith("mailto:")
      ) {
        resolved = path.resolve(path.dirname(filePath), target);
      } else {
        const prefix = README_REPO_PREFIXES.find((p) => target.startsWith(p));
        if (prefix && REPO_URL) {
          const repoPath = decodeURIComponent(target.slice(prefix.length));
          resolved = path.resolve(PKG_ROOT, repoPath);
        }
      }
      if (resolved && !(await pathExists(resolved))) {
        broken.push(
          `${path.relative(PKG_ROOT, filePath)} -> ${target} (missing)`
        );
      }
      match = linkRe.exec(content);
    }
  }

  return broken;
}

async function validateReadme() {
  const errors = [];
  const content = await readFile(README_PATH, "utf8");
  const report = (message) => errors.push(`README.md -> ${message}`);

  if (/^---\r?\n/.test(content)) {
    report("YAML frontmatter renders as text on npm; start with the title");
  }
  const proseAndTables = content
    .replace(/```[\s\S]*?```/g, "")
    .replace(/`[^`\n]*`/g, "");
  if (/\[\[[^\]]+\]\]/.test(proseAndTables)) {
    report("Obsidian wikilinks do not render on npm; use Markdown links");
  }
  if (/^>\s*\[![A-Za-z]+\]/m.test(proseAndTables)) {
    report("Obsidian callout syntax does not render on npm; use a blockquote");
  }
  const fences = content
    .split("\n")
    .filter((line) => /^\s*(`{3,}|~{3,})/.test(line));
  if (fences.length % 2 !== 0) {
    report("unbalanced fenced code blocks");
  }

  const linkRe = /\[[^\]]+\]\(([^)]+)\)/g;
  let match = linkRe.exec(content);
  while (match) {
    const href = match[1].trim();
    if (
      href &&
      !href.startsWith("#") &&
      !href.startsWith("http://") &&
      !href.startsWith("https://") &&
      !href.startsWith("mailto:")
    ) {
      report(
        `relative link "${href}" can 404 on npm; use an absolute GitHub URL`
      );
    }
    match = linkRe.exec(content);
  }

  const subpathsSection = content
    .split(/^## Package subpaths\s*$/m)[1]
    ?.split(/^## /m)[0];
  if (!subpathsSection) {
    report("missing Package subpaths section");
  } else {
    const listed = new Set(
      [...subpathsSection.matchAll(/^\| `([^`]+)` \|/gm)].map((m) => m[1])
    );
    for (const key of Object.keys(manifest.exports)) {
      const specifier = manifest.name + key.slice(1);
      if (!listed.has(specifier)) {
        report(`Package subpaths table is missing ${specifier}`);
      }
    }
  }

  const examples = (await readdir(EXAMPLES_DIR))
    .filter((file) => file.endsWith(".ts"))
    .sort();
  for (const example of examples) {
    if (!content.includes(`/examples/${example}`)) {
      report(`Runnable examples section is missing ${example}`);
    }
  }

  return errors;
}

const generated = await buildApiReferenceMarkdown();

if (checkOnly) {
  let existing = "";
  try {
    existing = await readFile(API_REF_PATH, "utf8");
  } catch {
    existing = "";
  }
  if (normalizeForCheck(existing) !== normalizeForCheck(generated)) {
    console.error(
      "docs:check FAILED: docs/API_REFERENCE.md is out of date. Run `pnpm run docs:build`."
    );
    process.exit(1);
  }
} else {
  await writeFile(API_REF_PATH, generated, "utf8");
}

const documentationErrors = [
  ...(await validateMarkdownLinks()),
  ...(await validateReadme()),
];
if (documentationErrors.length > 0) {
  console.error("docs: documentation validation failed:");
  for (const error of documentationErrors) console.error(`  - ${error}`);
  process.exit(1);
}

console.log(
  `docs:${checkOnly ? "check" : "build"} OK — docs/API_REFERENCE.md synced & all links valid.`
);
