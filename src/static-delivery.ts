import { isDocumentSnapshotRequest } from "./http-utils.ts";

/** Shared by the gateway and HTML store. Does not publish asset rewrites. */
export type StaticDeliveryOptions = {
  /**
   * Exact public URL pathnames from the build, including locale prefixes.
   * After classification, serve matching documents in place. With a set
   * supplied, the store never probes ASSETS outside it.
   */
  prerenderPaths?: ReadonlySet<string>;
  /**
   * Directories served exclusively by the asset-first router. A GET or HEAD
   * reaching the Worker here is a miss. Do not include Worker-first routes.
   */
  assetOnlyPrefixes?: readonly string[];
  /** Replace the default ignored query names. `utm_*` is always ignored. */
  trackingParams?: ReadonlySet<string>;
};

const defaultTracking = new Set(["gclid", "fbclid", "mc_cid", "mc_eid", "ref"]);

/** Compile once and match directory boundaries, never `/assets-other`. */
export function assetDirectories(prefixes: readonly string[] = []): string[] {
  return prefixes.map((prefix) => {
    const path = prefix.endsWith("/") ? prefix : `${prefix}/`;
    if (
      path === "/" ||
      !path.startsWith("/") ||
      /[?#*\\]|\/\//.test(path) ||
      new URL(path, "https://assets.invalid").pathname !== path
    ) {
      throw new TypeError(`Invalid asset-only directory: ${prefix}`);
    }
    return path;
  });
}

// Keep dispatch and the actual store lookup in agreement. Neither can
// silently substitute the document for a filter, fragment or data request.
export function matchesSnapshot(
  url: URL,
  headers: Headers,
  trackingParams: ReadonlySet<string> = defaultTracking
): boolean {
  if (!isDocumentSnapshotRequest(url.pathname, headers)) return false;
  if (url.search) {
    for (const key of url.searchParams.keys()) {
      if (!key.startsWith("utm_") && !trackingParams.has(key)) return false;
    }
  }
  return true;
}
