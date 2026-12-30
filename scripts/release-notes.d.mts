export type ReleaseMetadata = {
  name: string;
  version: string;
  tag: string;
  distTag: "next" | "latest";
  prerelease: boolean;
  notes: string;
};

export function releaseMetadata(
  manifest: { name?: string; version?: string },
  changelog: string
): ReleaseMetadata;

export function compareSemver(left: string, right: string): -1 | 0 | 1;

export function assertSafeDistTag(
  metadata: ReleaseMetadata,
  distTags: Record<string, string | undefined>
): void;
