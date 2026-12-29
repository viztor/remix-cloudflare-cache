/**
 * Zero-Node runtime & build-time URL/asset path helpers for Tier 1 Static Assets
 * pre-rendered HTML snapshots (`public/__prerender/<variant>/<path>.html`).
 *
 * Kept strictly free of `node:*` imports (even dynamic ones) so `workerd` and
 * `@cloudflare/vite-plugin`'s SSR module runner can load it cleanly during
 * `cf dev` as well as production Worker builds.
 */

export const DEFAULT_PRERENDER_PREFIX = "/__prerender";
export const DEFAULT_STATIC_FRAMES_PREFIX = "/_frames";

/**
 * Encode a route pathname into a static asset filename that is unambiguous
 * across filesystem writes and Cloudflare Static Assets manifest lookups.
 *
 * Replaces `%` in `encodeURIComponent` output with `~` (RFC 3986 unreserved)
 * so tags containing spaces (`buyer%20job`) never suffer double-decoding
 * mismatches between disk paths and `env.ASSETS.fetch()`.
 */
export function encodePrerenderSegment(segment: string): string {
  let decoded = segment;
  try {
    decoded = decodeURIComponent(segment);
  } catch {
    decoded = segment;
  }
  // `.` / `..` are not encoded by encodeURIComponent and would otherwise let a
  // crafted route or variant escape the output directory via path.join().
  if (decoded === ".") return "~2E";
  if (decoded === "..") return "~2E~2E";
  return encodeURIComponent(decoded).replaceAll("%", "~");
}

/** Encode a named `<Frame>` target for use as a single safe directory segment. */
export function encodePrerenderTarget(target: string): string {
  const clean = target.trim();
  if (clean === ".") return "~2E";
  if (clean === "..") return "~2E~2E";
  return encodeURIComponent(clean);
}

/**
 * Map `(variantKey, pathname)` to an internal static asset URL path, e.g.:
 *   `("item/en", "/guides/verify")` → `"/__prerender/item/en/guides/verify.html"`
 *   `("item/en", "/")` → `"/__prerender/item/en/index.html"`
 *   `("", "/guides/verify")` → `"/__prerender/guides/verify.html"`
 *   `("", "/zh/guides/verify")` → `"/__prerender/zh/guides/verify.html"`
 */
export function buildPrerenderAssetPath(
  variantPath: string,
  pathname: string,
  prefix = DEFAULT_PRERENDER_PREFIX
): string {
  const cleanPrefix = prefix.replace(/\/+$/, "");
  const cleanVariant = variantPath
    .replace(/^\/+|\/+$/g, "")
    .split("/")
    .filter(Boolean)
    .map(encodePrerenderSegment)
    .join("/");
  const cleanPath =
    pathname.length > 1 && pathname.endsWith("/")
      ? pathname.slice(0, -1)
      : pathname || "/";

  const base = cleanVariant ? `${cleanPrefix}/${cleanVariant}` : cleanPrefix;
  if (cleanPath === "/") {
    return `${base}/index.html`;
  }

  const encoded = cleanPath
    .slice(1)
    .split("/")
    .map(encodePrerenderSegment)
    .join("/");
  return `${base}/${encoded}.html`;
}

/** True when a public request targets the private prerender asset directory. */
export function isInternalPrerenderPath(
  pathname: string,
  prefix = DEFAULT_PRERENDER_PREFIX
): boolean {
  const cleanPrefix = prefix.replace(/\/+$/, "");
  return pathname === cleanPrefix || pathname.startsWith(`${cleanPrefix}/`);
}

/**
 * Map `(target, pathname)` to a Cloudflare asset-first CDN static `<Frame>`
 * directory-index file path (Pattern B), e.g.:
 *   `("docs-pane", "/docs/caching")` → `"/_frames/docs-pane/docs/caching/index.html"`
 *   `("docs-pane", "/")` → `"/_frames/docs-pane/index.html"`
 */
export function buildStaticFrameAssetPath(
  target: string,
  pathname: string,
  prefix = DEFAULT_STATIC_FRAMES_PREFIX
): string {
  const cleanPrefix = prefix.replace(/\/+$/, "");
  const cleanTarget = encodePrerenderTarget(target);
  const cleanPath =
    pathname.length > 1 && pathname.endsWith("/")
      ? pathname.slice(0, -1)
      : pathname || "/";

  if (cleanPath === "/") {
    return `${cleanPrefix}/${cleanTarget}/index.html`;
  }

  const encoded = cleanPath
    .slice(1)
    .split("/")
    .map(encodePrerenderSegment)
    .join("/");
  return `${cleanPrefix}/${cleanTarget}/${encoded}/index.html`;
}
