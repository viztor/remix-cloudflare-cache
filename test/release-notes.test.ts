import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { test } from "vite-plus/test";

import { releaseMetadata } from "../scripts/release-notes.mjs";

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
    /no "## \[1\.2\.0\]" section/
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
