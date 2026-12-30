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
  const lines = changelog.split(/\r?\n/);
  const start = lines.findIndex((line) => line.trim() === `## [${version}]`);
  if (start === -1) {
    throw new Error(`CHANGELOG.md has no "## [${version}]" section`);
  }
  let end = lines.length;
  for (let index = start + 1; index < lines.length; index++) {
    if (/^##\s/.test(lines[index])) {
      end = index;
      break;
    }
  }
  const notes = lines
    .slice(start + 1, end)
    .join("\n")
    .trim();
  if (!notes) {
    throw new Error(`CHANGELOG.md section for ${version} is empty`);
  }
  return `${notes}\n`;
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
