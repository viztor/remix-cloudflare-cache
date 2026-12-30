#!/usr/bin/env node
/**
 * Read the version being released and its changelog entry.
 *
 * Usage:
 *   node scripts/release-notes.mjs
 *     Print the Markdown release notes to stdout.
 *
 *   node scripts/release-notes.mjs --github --output-dir <directory>
 *     Write notes.md and append the GitHub Actions outputs. Requires GITHUB_OUTPUT.
 *
 *   node scripts/release-notes.mjs --check-tags < dist-tags.json
 *     Refuse a version that would move latest or next backwards.
 */

import {
  appendFileSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const packageRoot = fileURLToPath(new URL("..", import.meta.url));
const semver =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?$/;

function changelogEntry(changelog, version) {
  const lines = changelog.replaceAll("\r\n", "\n").split("\n");
  const headings = [];
  let fence = null;
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    const marker = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
    if (marker) {
      if (!fence) {
        fence = { char: marker[1][0], length: marker[1].length };
      } else if (
        marker[1][0] === fence.char &&
        marker[1].length >= fence.length &&
        marker[2].trim() === ""
      ) {
        fence = null;
      }
      continue;
    }
    if (!fence && /^##\s/.test(line)) headings.push(index);
  }
  const matching = headings.filter((index) => {
    const heading =
      /^## (?:\[([^\]]+)\](?:\([^)]*\))?|([0-9][0-9A-Za-z.+-]*))(?:\s+-\s+.+)?\s*$/.exec(
        lines[index]
      );
    return (heading?.[1] ?? heading?.[2]) === version;
  });
  if (matching.length === 0) {
    throw new Error(
      `CHANGELOG.md has no "## [${version}]" or "## ${version}" section`
    );
  }
  if (matching.length > 1) {
    throw new Error(
      `CHANGELOG.md has multiple "## [${version}]" or "## ${version}" sections`
    );
  }
  const start = matching[0];
  const end = headings.find((index) => index > start) ?? lines.length;
  const notes = lines
    .slice(start + 1, end)
    .join("\n")
    .trim();
  if (!notes) {
    throw new Error(`CHANGELOG.md section for ${version} is empty`);
  }
  return `${notes}\n`;
}

function parsedSemver(version) {
  const match = semver.exec(version);
  if (!match) throw new Error(`Invalid semver version: ${version}`);
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ? match[4].split(".") : [],
  };
}

export function compareSemver(left, right) {
  const a = parsedSemver(left);
  const b = parsedSemver(right);
  for (const part of ["major", "minor", "patch"]) {
    if (a[part] !== b[part]) return a[part] < b[part] ? -1 : 1;
  }
  const noPreA = a.prerelease.length === 0;
  const noPreB = b.prerelease.length === 0;
  if (noPreA || noPreB) {
    if (noPreA === noPreB) return 0;
    return noPreA ? 1 : -1;
  }
  const length = Math.max(a.prerelease.length, b.prerelease.length);
  for (let index = 0; index < length; index++) {
    const x = a.prerelease[index];
    const y = b.prerelease[index];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    if (x === y) continue;
    const xNumeric = /^\d+$/.test(x);
    const yNumeric = /^\d+$/.test(y);
    if (xNumeric && yNumeric) return Number(x) < Number(y) ? -1 : 1;
    if (xNumeric !== yNumeric) return xNumeric ? -1 : 1;
    return x < y ? -1 : 1;
  }
  return 0;
}

export function assertSafeDistTag(metadata, distTags) {
  const blocked = ["latest", ...(metadata.prerelease ? ["next"] : [])];
  for (const tag of blocked) {
    const current = distTags?.[tag];
    if (typeof current !== "string" || !semver.test(current)) continue;
    if (compareSemver(metadata.version, current) <= 0) {
      throw new Error(
        `Refusing to publish ${metadata.name}@${metadata.version} with tag ${metadata.distTag}: npm ${tag} is already ${current}. Bump the package version.`
      );
    }
  }
}

export function releaseMetadata(manifest, changelog) {
  if (!manifest.name || !manifest.version) {
    throw new Error("package.json must define name and version");
  }
  if (!semver.test(manifest.version)) {
    throw new Error(`package.json has an invalid version: ${manifest.version}`);
  }
  const prerelease = manifest.version.includes("-");
  return {
    name: manifest.name,
    version: manifest.version,
    tag: `v${manifest.version}`,
    distTag: prerelease ? "next" : "latest",
    prerelease,
    notes: changelogEntry(changelog, manifest.version),
  };
}

function main() {
  const metadata = releaseMetadata(
    JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8")),
    readFileSync(join(packageRoot, "CHANGELOG.md"), "utf8")
  );
  if (process.argv.includes("--check-tags")) {
    const raw = readFileSync(0, "utf8");
    assertSafeDistTag(metadata, JSON.parse(raw));
    return;
  }
  if (!process.argv.includes("--github")) {
    process.stdout.write(metadata.notes);
    return;
  }
  const outputPath = process.env.GITHUB_OUTPUT;
  const outputIndex = process.argv.indexOf("--output-dir");
  const outputDir = outputIndex === -1 ? null : process.argv[outputIndex + 1];
  if (!outputPath || !outputDir) {
    throw new Error("--github requires GITHUB_OUTPUT and --output-dir");
  }
  mkdirSync(outputDir, { recursive: true });
  const notesPath = resolve(outputDir, "notes.md");
  writeFileSync(notesPath, metadata.notes);
  appendFileSync(
    outputPath,
    [
      `name=${metadata.name}`,
      `version=${metadata.version}`,
      `tag=${metadata.tag}`,
      `dist_tag=${metadata.distTag}`,
      `prerelease=${metadata.prerelease}`,
      `notes_path=${notesPath}`,
      "",
    ].join("\n")
  );
}

if (
  process.argv[1] &&
  fileURLToPath(import.meta.url) === resolve(process.argv[1])
) {
  main();
}
