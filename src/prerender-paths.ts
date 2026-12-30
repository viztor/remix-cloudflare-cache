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
  // Escape literal tildes so `%20` -> `~20` can never alias a literal `~20`.
  return encodeURIComponent(decoded)
    .replaceAll("~", "~7E")
    .replaceAll("%", "~");
}

/** Encode a named `<Frame>` target for use as a single safe directory segment. */
export function encodePrerenderTarget(target: string): string {
  const clean = target.trim();
  if (clean === ".") return "~2E";
  if (clean === "..") return "~2E~2E";
  return encodeURIComponent(clean);
}

function encodeRoutePath(pathname: string): string {
  const trimmed = pathname.replace(/^\/+|\/+$/g, "");
  if (!trimmed) return "";
  const segments = trimmed.split("/");
  if (segments.some((segment) => !segment)) {
    throw new TypeError(`Unsafe prerender pathname: "${pathname}"`);
  }
  return segments.map(encodePrerenderSegment).join("/");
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
  const base = cleanVariant ? `${cleanPrefix}/${cleanVariant}` : cleanPrefix;
  return `${base}/${encodeRoutePath(pathname) || "index"}.html`;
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
  const encoded = encodeRoutePath(pathname);
  return `${cleanPrefix}/${cleanTarget}/${encoded ? `${encoded}/` : ""}index.html`;
}
