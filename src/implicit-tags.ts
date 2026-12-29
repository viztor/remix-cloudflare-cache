/**
 * Next.js 16 / Vinext-style O(1) Implicit Path & Layout Tags (`_rt:...`).
 *
 * Mirrors Next.js `getDerivedTags` (`packages/next/src/server/lib/implicit-tags.ts`)
 * and Vinext `buildPageCacheTags` (`packages/vinext/src/server/implicit-tags.ts`)
 * with first-class support for optional i18n:
 *
 * - Every rendered page/API path can stamp:
 *   1. Exact canonical path tag: `_rt:/products/acme`
 *   2. Exact page / dynamic route pattern tag: `_rt:/products/acme/page` (and `_rt:/products/:slug/page`)
 *   3. Ancestor layout subtree tags: `_rt:/layout`, `_rt:/products/layout`, `_rt:/products/acme/layout`
 *   4. Optional locale-scoped equivalents when i18n is active:
 *      `_rt:loc:zh:/products/acme`, `_rt:loc:zh:/products/layout`, `_rt:loc:zh:/layout`
 *
 * Why this design works cleanly for BOTH single-locale and i18n apps:
 * - `revalidatePath("/products/acme")` invalidates `_rt:/products/acme` → hits ALL
 *   locales (`/products/acme`, `/zh/products/acme`, AND cookie `lang=zh` on `/products/acme`)
 *   in O(1) with a SINGLE tag!
 * - `revalidatePath("/products/acme", { locale: "zh" })` invalidates
 *   `_rt:loc:zh:/products/acme` → invalidates ONLY the Chinese copy while leaving
 *   English warm!
 * - `revalidatePath("/products", "layout")` invalidates `_rt:/products/layout` → cascades
 *   to every `/products/*` descendant in O(1) with zero R2 bucket listing!
 */

import type { I18nRouter } from "./i18n.ts";
import { canonicalizePathname } from "./url-match.ts";

export const IMPLICIT_PATH_TAG_PREFIX = "_rt:";

/**
 * Encode a normalized pathname for safe inclusion in HTTP `Cache-Tag` headers
 * (Cloudflare requires printable ASCII with no commas or whitespace).
 * Preserves `/` and safe route characters while percent-encoding non-ASCII/CJK
 * and special characters deterministically.
 */
export function encodeImplicitTagPath(pathname: string): string {
  const normalized = canonicalizePathname(pathname);
  if (normalized === "/") return "/";
  return (
    "/" +
    normalized
      .slice(1)
      .split("/")
      .map((seg) =>
        encodeURIComponent(seg).replace(/%3A/gi, ":").replace(/%2A/gi, "*")
      )
      .join("/")
  );
}

export type ImplicitPathTagOptions = {
  /** Optional dynamic route pattern (e.g. `"/co/:slug"`) so `revalidatePath("/co/:slug", "page")` works in O(1). */
  routePattern?: string;
  /** Optional active locale (e.g. `"zh"`), enabling single-locale invalidation (`{ locale: "zh" }`). */
  locale?: string | null;
  /** Optional locale-prefix stripper or `I18nRouter` so prefixed paths also receive canonical tags. */
  i18n?: Pick<I18nRouter, "stripLocalePrefix" | "defaultLocale"> | null;
  /** Alternative lightweight locale-prefix stripper when not using `createI18nRouter`. */
  stripLocalePrefix?: (pathname: string) => string;
  /** Include ancestor `/layout` subtree tags (`_rt:/layout`, `_rt:/co/layout`, ...). Defaults to `true`. */
  includeLayouts?: boolean;
};

function buildLayoutChain(canonicalPath: string): string[] {
  const encoded = encodeImplicitTagPath(canonicalPath);
  if (encoded === "/") {
    return ["/layout"];
  }
  const segments = encoded.slice(1).split("/").filter(Boolean);
  const layouts = ["/layout"];
  let acc = "";
  for (const segment of segments) {
    acc += `/${segment}`;
    layouts.push(`${acc}/layout`);
  }
  return layouts;
}

function buildTagSuffixes(
  canonicalPath: string,
  routePattern: string | undefined,
  includeLayouts: boolean
): string[] {
  const encodedPath = encodeImplicitTagPath(canonicalPath);
  const suffixes = new Set<string>();

  // 1. Exact path tag + page tag
  suffixes.add(encodedPath);
  suffixes.add(encodedPath === "/" ? "/page" : `${encodedPath}/page`);

  // 2. Dynamic route pattern page tag (e.g. `/co/:slug/page`)
  if (routePattern) {
    const encodedPattern = encodeImplicitTagPath(routePattern);
    suffixes.add(encodedPattern === "/" ? "/page" : `${encodedPattern}/page`);
  }

  // 3. Ancestor layout subtree tags (root down to leaf)
  if (includeLayouts) {
    for (const layoutPath of buildLayoutChain(canonicalPath)) {
      suffixes.add(layoutPath);
    }
  }

  return [...suffixes];
}

/**
 * Derive all O(1) implicit path, page, and layout cache tags for a rendered
 * pathname (and optional active i18n locale).
 */
export function buildImplicitPathTags(
  pathname: string,
  options?: ImplicitPathTagOptions
): string[] {
  const fullPath = canonicalizePathname(pathname);
  let canonicalPath = fullPath;
  let detectedLocale: string | null = options?.locale?.trim() || null;

  if (options?.i18n) {
    const stripped = options.i18n.stripLocalePrefix(fullPath);
    canonicalPath = stripped.canonicalPath;
    if (!detectedLocale && stripped.locale) {
      detectedLocale = stripped.locale;
    }
  } else if (options?.stripLocalePrefix) {
    canonicalPath = canonicalizePathname(options.stripLocalePrefix(fullPath));
  }

  const includeLayouts = options?.includeLayouts ?? true;
  const suffixes = buildTagSuffixes(
    canonicalPath,
    options?.routePattern,
    includeLayouts
  );

  const tags = new Set<string>();
  for (const suffix of suffixes) {
    tags.add(`${IMPLICIT_PATH_TAG_PREFIX}${suffix}`);
  }

  // Optional locale-scoped mirror tags so `revalidatePath("/co/foo", { locale: "zh" })`
  // can target a single locale without disturbing other locales!
  if (detectedLocale) {
    const safeLocale = encodeURIComponent(detectedLocale.toLowerCase());
    for (const suffix of suffixes) {
      tags.add(`${IMPLICIT_PATH_TAG_PREFIX}loc:${safeLocale}:${suffix}`);
    }
  }

  return [...tags];
}

/**
 * Resolve the single exact O(1) implicit tag targeted by a `revalidatePath(...)` call.
 */
export function resolveRevalidatePathTag(
  path: string,
  options?: {
    type?: "page" | "layout";
    locale?: string | null;
    allLocales?: boolean;
    i18n?: Pick<I18nRouter, "stripLocalePrefix" | "defaultLocale"> | null;
    stripLocalePrefix?: (pathname: string) => string;
  }
): string {
  const fullPath = canonicalizePathname(path);
  let canonicalPath = fullPath;
  let targetLocale: string | null = options?.locale?.trim() || null;

  if (options?.i18n) {
    const stripped = options.i18n.stripLocalePrefix(fullPath);
    canonicalPath = stripped.canonicalPath;
    // If caller passed an explicit prefixed path like `revalidatePath("/zh/co/foo")`
    // without setting `allLocales: true`, narrow invalidation to that locale.
    if (
      !options.allLocales &&
      !targetLocale &&
      stripped.explicitPrefix &&
      stripped.locale
    ) {
      targetLocale = stripped.locale;
    }
  } else if (options?.stripLocalePrefix) {
    canonicalPath = canonicalizePathname(options.stripLocalePrefix(fullPath));
  }

  if (options?.allLocales) {
    targetLocale = null;
  }

  const encodedPath = encodeImplicitTagPath(canonicalPath);
  let suffix: string;
  if (options?.type === "layout") {
    suffix = encodedPath === "/" ? "/layout" : `${encodedPath}/layout`;
  } else if (options?.type === "page") {
    suffix = encodedPath === "/" ? "/page" : `${encodedPath}/page`;
  } else {
    suffix = encodedPath;
  }

  if (targetLocale) {
    const safeLocale = encodeURIComponent(targetLocale.toLowerCase());
    return `${IMPLICIT_PATH_TAG_PREFIX}loc:${safeLocale}:${suffix}`;
  }
  return `${IMPLICIT_PATH_TAG_PREFIX}${suffix}`;
}
