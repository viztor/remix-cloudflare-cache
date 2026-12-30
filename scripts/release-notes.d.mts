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
