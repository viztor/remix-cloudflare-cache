import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { test } from "vite-plus/test";

import {
  assertSafeDistTag,
  compareSemver,
  releaseMetadata,
} from "../scripts/release-notes.mjs";

const changelog = `
# Changelog

## [1.2.0-rc.2]

### Fixed

- Keep redirects on one hop.

## [1.2.0-rc.1]

- Earlier release.

## [1.1.0]

- Stable release.
`;

test("release notes stop at the next version and prereleases use the next tag", () => {
  assert.deepEqual(
    releaseMetadata(
      { name: "example-cache", version: "1.2.0-rc.2" },
      changelog
    ),
    {
      name: "example-cache",
      version: "1.2.0-rc.2",
      tag: "v1.2.0-rc.2",
      distTag: "next",
      prerelease: true,
      notes: "### Fixed\n\n- Keep redirects on one hop.\n",
    }
  );
});

test("stable releases use the latest tag", () => {
  const metadata = releaseMetadata(
    { name: "example-cache", version: "1.1.0" },
    changelog
  );
  assert.equal(metadata.tag, "v1.1.0");
  assert.equal(metadata.distTag, "latest");
  assert.equal(metadata.prerelease, false);
  assert.equal(metadata.notes, "- Stable release.\n");
});

test("a release cannot publish without notes for its exact version", () => {
  assert.throws(
    () =>
      releaseMetadata({ name: "example-cache", version: "1.2.0" }, changelog),
    /no "## \[1\.2\.0\]" or "## 1\.2\.0" section/
  );
  assert.throws(
    () =>
      releaseMetadata(
        { name: "example-cache", version: "1.1.0" },
        "## [1.1.0]\n\n## [1.0.0]\n- old\n"
      ),
    /section for 1\.1\.0 is empty/
  );
  assert.throws(
    () =>
      releaseMetadata({ name: "example-cache", version: "v1.1.0" }, changelog),
    /invalid version/
  );
});

test("release notes keep Markdown code blocks that contain level-two headings", () => {
  const markdown = [
    "## [2.0.0]",
    "",
    "Example configuration:",
    "",
    "````md",
    "```md",
    "## Not a version boundary",
    "```",
    "````",
    "",
    "## [1.0.0]",
    "",
    "- Previous release.",
  ].join("\n");
  const metadata = releaseMetadata(
    { name: "example-cache", version: "2.0.0" },
    markdown
  );
  assert.match(metadata.notes, /## Not a version boundary/);
  assert.match(metadata.notes, /Example configuration:/);
  assert.doesNotMatch(metadata.notes, /Previous release/);
});

test("the GitHub output mode writes notes and safe step outputs", () => {
  const root = join(import.meta.dirname, "..");
  const scratch = mkdtempSync(join(tmpdir(), "release-notes-"));
  try {
    const outputPath = join(scratch, "github-output");
    const notesDir = join(scratch, "release");
    writeFileSync(outputPath, "");
    const result = spawnSync(
      process.execPath,
      [
        join(root, "scripts/release-notes.mjs"),
        "--github",
        "--output-dir",
        notesDir,
      ],
      {
        encoding: "utf8",
        env: { ...process.env, GITHUB_OUTPUT: outputPath },
      }
    );
    assert.equal(result.status, 0, result.stderr);
    const outputs = Object.fromEntries(
      readFileSync(outputPath, "utf8")
        .trim()
        .split("\n")
        .map((line) => {
          const at = line.indexOf("=");
          return [line.slice(0, at), line.slice(at + 1)];
        })
    );
    assert.equal(outputs.name, "remix-cloudflare-cache");
    assert.equal(outputs.tag, `v${outputs.version}`);
    assert.equal(outputs.notes_path, join(notesDir, "notes.md"));
    assert.equal(
      outputs.dist_tag,
      outputs.prerelease === "true" ? "next" : "latest"
    );
    const expected = releaseMetadata(
      JSON.parse(readFileSync(join(root, "package.json"), "utf8")),
      readFileSync(join(root, "CHANGELOG.md"), "utf8")
    );
    assert.equal(readFileSync(outputs.notes_path!, "utf8"), expected.notes);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("release headings accept dates, links and CRLF, but reject duplicates", () => {
  const dated = releaseMetadata(
    { name: "example-cache", version: "1.2.0" },
    "## [1.2.0](https://example.test/compare) - 2026-12-06\r\n\r\n- Notes.\r\n"
  );
  assert.equal(dated.notes, "- Notes.\n");
  const plain = releaseMetadata(
    { name: "example-cache", version: "1.2.0" },
    "## 1.2.0 - 2026-12-06\n\n### Patch Changes\n\n- Plain notes.\n"
  );
  assert.equal(plain.notes, "### Patch Changes\n\n- Plain notes.\n");
  assert.throws(
    () =>
      releaseMetadata(
        { name: "example-cache", version: "1.2.0" },
        "## [1.2.0]\n- First.\n\n## [1.2.0] - 2026-12-06\n- Duplicate.\n"
      ),
    /multiple "## \[1\.2\.0\]" or "## 1\.2\.0" sections/
  );
  assert.equal(
    releaseMetadata(
      { name: "example-cache", version: "1.2.0" },
      "```md\n## [1.2.0]\n```\n\n## [1.2.0]\n- Real.\n"
    ).notes,
    "- Real.\n"
  );
});

test("semver ordering handles stable and prerelease identifiers", () => {
  assert.equal(compareSemver("0.5.0", "0.5.0-rc.2"), 1);
  assert.equal(compareSemver("0.5.0-rc.10", "0.5.0-rc.2"), 1);
  assert.equal(compareSemver("0.5.0-rc.2", "0.5.0-rc.2"), 0);
  assert.equal(compareSemver("0.5.0-rc.1", "0.5.0-beta.9"), 1);
  assert.equal(compareSemver("0.5.0-1", "0.5.0-alpha"), -1);
  assert.equal(compareSemver("0.5.0-alpha", "0.5.0-alpha.1"), -1);
  assert.equal(compareSemver("0.4.9", "0.5.0"), -1);
  assert.equal(compareSemver("1.0.0", "0.9.9"), 1);
  assert.throws(() => compareSemver("v1.0.0", "1.0.0"), /Invalid semver/);
});

test("release tags refuse downgrades of latest and next", () => {
  const metadata = releaseMetadata(
    { name: "example-cache", version: "0.5.0" },
    "## [0.5.0]\n- Stable.\n"
  );
  assert.doesNotThrow(() =>
    assertSafeDistTag(metadata, { latest: "0.4.0", next: "0.5.0-rc.2" })
  );
  assert.throws(
    () => assertSafeDistTag(metadata, { latest: "0.5.0" }),
    /npm latest is already 0\.5\.0/
  );
  assert.throws(
    () => assertSafeDistTag(metadata, { latest: "0.6.0" }),
    /npm latest is already 0\.6\.0/
  );
  const prerelease = releaseMetadata(
    { name: "example-cache", version: "0.5.0-rc.2" },
    "## [0.5.0-rc.2]\n- Preview.\n"
  );
  assert.doesNotThrow(() =>
    assertSafeDistTag(prerelease, { latest: "0.4.0", next: "0.5.0-rc.1" })
  );
  assert.throws(
    () =>
      assertSafeDistTag(prerelease, {
        latest: "0.4.0",
        next: "0.5.0-rc.2",
      }),
    /npm next is already 0\.5\.0-rc\.2/
  );
  assert.throws(
    () => assertSafeDistTag(prerelease, { latest: "0.5.0" }),
    /npm latest is already 0\.5\.0/
  );
});

test("--check-tags rejects a downgrade through the CLI", () => {
  const root = join(import.meta.dirname, "..");
  const script = join(root, "scripts/release-notes.mjs");
  const allowed = spawnSync(process.execPath, [script, "--check-tags"], {
    encoding: "utf8",
    input: JSON.stringify({ latest: "0.4.0", next: "0.5.0-rc.1" }),
  });
  assert.equal(allowed.status, 0, allowed.stderr);
  const downgrade = spawnSync(process.execPath, [script, "--check-tags"], {
    encoding: "utf8",
    input: JSON.stringify({ latest: "9.0.0" }),
  });
  assert.notEqual(downgrade.status, 0);
  assert.match(
    downgrade.stderr,
    /Refusing to publish .* npm latest is already 9\.0\.0/
  );
});

test("release script CLI rejects malformed tag input and missing output config", () => {
  const root = join(import.meta.dirname, "..");
  const script = join(root, "scripts/release-notes.mjs");
  const malformed = spawnSync(process.execPath, [script, "--check-tags"], {
    encoding: "utf8",
    input: "not-json",
  });
  assert.notEqual(malformed.status, 0);
  assert.match(malformed.stderr, /JSON|Unexpected token/);

  const missingConfig = spawnSync(process.execPath, [script, "--github"], {
    encoding: "utf8",
    env: { ...process.env, GITHUB_OUTPUT: "" },
  });
  assert.notEqual(missingConfig.status, 0);
  assert.match(missingConfig.stderr, /GITHUB_OUTPUT|--output-dir/);
});

test("the checked-in package version has release notes", () => {
  const root = join(import.meta.dirname, "..");
  const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const metadata = releaseMetadata(
    manifest,
    readFileSync(join(root, "CHANGELOG.md"), "utf8")
  );
  assert.equal(metadata.name, manifest.name);
  assert.equal(metadata.version, manifest.version);
  assert.ok(metadata.notes.length > 0);
});
