/**
 * Optional lightweight route i18n helper for Remix 3 + `remix-cloudflare-cache`.
 *
 * Designed to pair with any message/translation compiler (such as Paraglide JS
 * `@inlang/paraglide-js` or `i18next`) while staying 100% optional for
 * single-language apps. Solves the exact pieces Remix 3's `@remix-run/fetch-router`
 * does not ship out of the box:
 *
 * - URL locale prefix resolution (`"prefix-except-default"`, `"prefix-always"`,
 *   `"cookie"`, `"none"`) plus optional domain mapping (`cn.example.com` → `"zh"`).
 * - Canonical path stripping + localized link generation that respects a partial
 *   `translatedPaths` allowlist (preventing duplicate untranslated `/zh/...` URLs).
 * - 301 canonical redirects (`/en/co` → `/co` under `"prefix-except-default"`,
 *   `/` → `/en` under `"prefix-always"`, untranslated `/zh/...` → `/...`).
 * - Direct integration with `defineCacheRules`, `revalidatePath`,
 *   `buildImplicitPathTags`, and `prerenderStaticRoutes`.
 */

import { canonicalizePathname } from "./url-match.ts";

export type LocaleRoutingStrategy =
  | "prefix-except-default"
  | "prefix-always"
  | "cookie"
  | "none";

export type LocaleResolutionSource =
  | "prefix"
  | "domain"
  | "query"
  | "cookie"
  | "header"
  | "default";

export type I18nRouterConfig<TLocale extends string = string> = {
  /** Supported locale codes (e.g. `["en", "zh"]`). Must include `defaultLocale`. */
  locales: readonly TLocale[];
  /** Fallback / default locale (e.g. `"en"`). */
  defaultLocale: TLocale;
  /**
   * URL prefixing strategy:
   * - `"prefix-except-default"` (default): `/co/foo` (default) + `/zh/co/foo` (non-default)
   * - `"prefix-always"`: `/en/co/foo` + `/zh/co/foo`
   * - `"cookie"`: no URL prefixes; locale comes from query/cookie/header/default
   * - `"none"`: single-locale no-op adapter
   */
  strategy?: LocaleRoutingStrategy;
  /**
   * Cookie name checked for **rendering** when no URL prefix/domain specifies locale.
   *
   * Follows the Next.js (`next-intl` / App Router `[locale]`) pattern:
   * - Under `"prefix-except-default"` and `"prefix-always"`, defaults to `null`
   *   so the URL pathname is the sole source of truth for rendered HTML (`1 URL = 1 language`).
   * - Under `"cookie"`, defaults to `"lang"`.
   *
   * Pass an explicit string under prefix strategies only if you deliberately want
   * cookie-based rendering on unprefixed URLs (not recommended for CDN/edge caches).
   */
  cookieName?: string | null;
  /**
   * Query parameter checked for **rendering** (e.g. `?lang=zh`).
   * Defaults to `null` under URL-prefix strategies (use `redirectQueryParam` instead
   * so `?lang=zh` redirects to `/zh/...`) and `"lang"` under `"cookie"`.
   */
  queryParam?: string | null;
  /**
   * Query parameter that triggers a `302` redirect to the localized URL inside
   * `canonicalRedirect(request)` under URL-prefix strategies (e.g. `/co/foo?lang=zh`
   * -> `302 /zh/co/foo`), stripping the query param so the URL stays canonical.
   * Defaults to `"lang"` under prefix strategies; pass `null` to disable.
   */
  redirectQueryParam?: string | null;
  /**
   * Optional preference cookie that triggers a `302` redirect inside
   * `canonicalRedirect(request)` without ever rendering mixed-locale HTML at the
   * same URL (Next.js `NEXT_LOCALE` middleware pattern).
   * - Under `"prefix-always"`: redirects unprefixed paths to `/<cookieLocale>/...`.
   * - Under `"prefix-except-default"`: redirects `/` (root only) to `/<cookieLocale>`.
   * Defaults to `null` (disabled — pure deterministic URLs).
   */
  redirectCookieName?: string | null;
  /**
   * Whether to fall back to `Accept-Language` when URL/query/cookie have no match.
   * Defaults to `false` to keep edge cache keys deterministic unless explicitly opted in.
   */
  detectAcceptLanguage?: boolean;
  /** Case-insensitive aliases mapped to canonical locale codes (e.g. `{ "zh-cn": "zh", cn: "zh" }`). */
  localeAliases?: Readonly<Record<string, TLocale>>;
  /** Optional lowercase hostname → locale map (e.g. `{ "cn.example.com": "zh" }`). */
  domains?: Readonly<Record<string, TLocale>>;
  /**
   * Optional allowlist or predicate for partial localization (common in B2B apps
   * where only a subset of routes are translated).
   *
   * - `readonly string[]`: exact paths or prefix patterns ending with `/*` (e.g. `["/", "/co", "/co/*", "/guides/*"]`).
   * - Function: `(canonicalPath, locale) => boolean`.
   *
   * When omitted, every route is considered translated for every configured locale.
   */
  translatedPaths?:
    | readonly string[]
    | ((canonicalPath: string, locale: TLocale) => boolean);
};

export type StrippedLocalePath<TLocale extends string = string> = {
  /** Locale extracted from the leading URL segment, or `null` if unprefixed. */
  locale: TLocale | null;
  /** True when the URL literally started with `/<locale>` or `/<locale>/...`. */
  explicitPrefix: boolean;
  /** Locale-stripped canonical pathname (e.g. `"/products/acme"` or `"/"`). */
  canonicalPath: string;
  /** Full canonicalized pathname preserving any explicit locale prefix. */
  fullPath: string;
};

export type ResolvedLocaleRoute<TLocale extends string = string> = {
  locale: TLocale;
  explicitPrefix: boolean;
  source: LocaleResolutionSource;
  canonicalPath: string;
  fullPath: string;
};

export type AlternateLink<TLocale extends string = string> = {
  locale: TLocale | "x-default";
  href: string;
};

export type StripRouterRequestOptions = {
  /** Header name populated with the resolved locale. Defaults to `"x-remix-locale"`. */
  localeHeader?: string;
  /** Header name populated with the original prefixed pathname when stripped. Defaults to `"x-remix-original-path"`. */
  originalPathHeader?: string;
};

export type I18nRouter<TLocale extends string = string> = {
  readonly locales: readonly TLocale[];
  readonly defaultLocale: TLocale;
  readonly strategy: LocaleRoutingStrategy;
  /** Type guard returning true if `value` is a configured locale. */
  isLocale(value: string | null | undefined): value is TLocale;
  /** Normalize an exact locale, alias, or BCP-47 tag (`"zh-CN"` → `"zh"`) into a configured locale. */
  normalizeLocale(raw: string | null | undefined): TLocale | null;
  /** Strip a leading `/<locale>` prefix (when strategy uses URL prefixes). */
  stripLocalePrefix(pathname: string): StrippedLocalePath<TLocale>;
  /** Resolve locale + canonical path from a full HTTP `Request`. */
  resolveRequest(request: Request): ResolvedLocaleRoute<TLocale>;
  /** True when `canonicalPath` has a localized version for `locale`. */
  isPathTranslated(canonicalPath: string, locale: TLocale): boolean;
  /** Build a localized URL pathname respecting `strategy` and `translatedPaths`. */
  localizePath(pathname: string, locale: TLocale): string;
  /**
   * Return a 301 canonicalization redirect when a URL violates the configured
   * strategy (e.g. `/en/co` → `/co` under `"prefix-except-default"`, `/` → `/en`
   * under `"prefix-always"`, or an untranslated `/zh/foo` → `/foo`).
   */
  canonicalRedirect(request: Request): Response | null;
  /** Build SEO `hreflang` alternate URLs (including `x-default`) for a canonical path. */
  buildAlternateLinks(
    canonicalPath: string,
    origin: string
  ): AlternateLink<TLocale>[];
  /**
   * Prepare a clean Request for Remix 3's `router.fetch(...)` by stripping the
   * leading `/<locale>` prefix from `url.pathname` while forwarding resolved
   * locale metadata via internal headers.
   */
  stripRouterRequest(
    request: Request,
    options?: StripRouterRequestOptions
  ): { request: Request; resolved: ResolvedLocaleRoute<TLocale> };
  /**
   * Expand canonical prerender routes across all configured locales, respecting
   * `strategy` and `translatedPaths`.
   */
  expandPrerenderRoutes(
    canonicalRoutes: readonly string[]
  ): { locale: TLocale; routes: string[] }[];
};

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function readCookieValue(
  cookieHeader: string | null,
  cookieName: string
): string | null {
  if (!cookieHeader || !cookieName) return null;
  const re = new RegExp(`(?:^|;\\s*)${escapeRegExp(cookieName)}=([^;]+)`, "i");
  const match = re.exec(cookieHeader);
  if (!match?.[1]) return null;
  try {
    return decodeURIComponent(match[1].trim());
  } catch {
    return match[1].trim();
  }
}

function parseAcceptLanguage(header: string | null): string[] {
  if (!header) return [];
  return header
    .split(",")
    .map((part) => {
      const [tagPart, ...params] = part.trim().split(";");
      let q = 1;
      for (const param of params) {
        const trimmed = param.trim();
        if (trimmed.startsWith("q=")) {
          const parsed = Number(trimmed.slice(2));
          if (Number.isFinite(parsed)) q = parsed;
        }
      }
      return { tag: (tagPart ?? "").trim(), q };
    })
    .filter((entry) => entry.tag.length > 0 && entry.q > 0)
    .sort((a, b) => b.q - a.q)
    .map((entry) => entry.tag);
}

function matchTranslatedPathRule(rule: string, canonicalPath: string): boolean {
  const normalizedRule = canonicalizePathname(rule);
  if (normalizedRule.endsWith("/*")) {
    const prefix = normalizedRule.slice(0, -2) || "/";
    if (prefix === "/") return true;
    return canonicalPath === prefix || canonicalPath.startsWith(`${prefix}/`);
  }
  return canonicalPath === normalizedRule;
}

/**
 * Create an optional, zero-dependency route i18n router that integrates directly
 * with `defineCacheRules`, `revalidatePath`, `buildImplicitPathTags`, and Remix 3.
 */
export function createI18nRouter<TLocale extends string = string>(
  config: I18nRouterConfig<TLocale>
): I18nRouter<TLocale> {
  if (config.locales.length === 0) {
    throw new Error(
      "createI18nRouter: `locales` must contain at least one locale."
    );
  }
  if (!config.locales.includes(config.defaultLocale)) {
    throw new Error(
      `createI18nRouter: defaultLocale "${config.defaultLocale}" must be listed in locales.`
    );
  }

  const strategy: LocaleRoutingStrategy =
    config.strategy ?? "prefix-except-default";
  const usesUrlPrefixes =
    strategy === "prefix-except-default" || strategy === "prefix-always";
  const cookieName =
    config.cookieName !== undefined
      ? config.cookieName
      : strategy === "cookie"
        ? "lang"
        : null;
  const queryParam =
    config.queryParam !== undefined
      ? config.queryParam
      : strategy === "cookie"
        ? "lang"
        : null;
  const redirectQueryParam =
    config.redirectQueryParam !== undefined
      ? config.redirectQueryParam
      : usesUrlPrefixes
        ? "lang"
        : null;
  const redirectCookieName = config.redirectCookieName ?? null;
  const detectAcceptLanguage = config.detectAcceptLanguage ?? false;

  const lowerToLocale = new Map<string, TLocale>();
  for (const locale of config.locales) {
    lowerToLocale.set(locale.toLowerCase(), locale);
  }
  if (config.localeAliases) {
    for (const [alias, target] of Object.entries(config.localeAliases)) {
      if (config.locales.includes(target)) {
        lowerToLocale.set(alias.toLowerCase(), target);
      }
    }
  }

  const domainMap = new Map<string, TLocale>();
  if (config.domains) {
    for (const [host, locale] of Object.entries(config.domains)) {
      if (config.locales.includes(locale)) {
        domainMap.set(host.toLowerCase(), locale);
      }
    }
  }

  const isLocale = (value: string | null | undefined): value is TLocale => {
    if (!value) return false;
    return config.locales.includes(value as TLocale);
  };

  const normalizeLocale = (raw: string | null | undefined): TLocale | null => {
    if (!raw) return null;
    const cleaned = raw.trim().toLowerCase();
    if (!cleaned) return null;
    const direct = lowerToLocale.get(cleaned);
    if (direct) return direct;
    // Fall back to primary BCP-47 subtag (e.g. "zh-Hans-CN" -> "zh").
    const primary = cleaned.split("-")[0];
    if (primary) {
      return lowerToLocale.get(primary) ?? null;
    }
    return null;
  };

  const stripLocalePrefix = (pathname: string): StrippedLocalePath<TLocale> => {
    const fullPath = canonicalizePathname(pathname);
    if (!usesUrlPrefixes) {
      return {
        locale: null,
        explicitPrefix: false,
        canonicalPath: fullPath,
        fullPath,
      };
    }

    const segments = fullPath.split("/").filter(Boolean);
    const first = segments[0];
    if (!first) {
      return {
        locale: null,
        explicitPrefix: false,
        canonicalPath: "/",
        fullPath,
      };
    }

    // Match exact configured locale codes case-insensitively on the first segment.
    const matchedLocale = config.locales.find(
      (loc) => loc.toLowerCase() === first.toLowerCase()
    );
    if (!matchedLocale) {
      return {
        locale: null,
        explicitPrefix: false,
        canonicalPath: fullPath,
        fullPath,
      };
    }

    const rest = segments.slice(1);
    const canonicalPath = rest.length === 0 ? "/" : `/${rest.join("/")}`;
    return {
      locale: matchedLocale,
      explicitPrefix: true,
      canonicalPath,
      fullPath,
    };
  };

  const isPathTranslated = (pathname: string, locale: TLocale): boolean => {
    if (locale === config.defaultLocale) return true;
    const canonical = stripLocalePrefix(pathname).canonicalPath;
    if (!config.translatedPaths) return true;
    if (typeof config.translatedPaths === "function") {
      return config.translatedPaths(canonical, locale);
    }
    return config.translatedPaths.some((rule) =>
      matchTranslatedPathRule(rule, canonical)
    );
  };

  const resolveRequest = (request: Request): ResolvedLocaleRoute<TLocale> => {
    const url = new URL(request.url);
    const stripped = stripLocalePrefix(url.pathname);

    if (strategy === "none") {
      return {
        locale: config.defaultLocale,
        explicitPrefix: false,
        source: "default",
        canonicalPath: stripped.canonicalPath,
        fullPath: stripped.fullPath,
      };
    }

    if (stripped.explicitPrefix && stripped.locale) {
      return {
        locale: stripped.locale,
        explicitPrefix: true,
        source: "prefix",
        canonicalPath: stripped.canonicalPath,
        fullPath: stripped.fullPath,
      };
    }

    const hostCandidates = [
      request.headers.get("x-forwarded-host"),
      url.hostname,
      request.headers.get("host"),
    ];
    for (const rawHost of hostCandidates) {
      const host = rawHost?.split(",")[0]?.split(":")[0]?.trim().toLowerCase();
      if (host && domainMap.has(host)) {
        return {
          locale: domainMap.get(host)!,
          explicitPrefix: false,
          source: "domain",
          canonicalPath: stripped.canonicalPath,
          fullPath: stripped.fullPath,
        };
      }
    }

    if (queryParam) {
      const fromQuery = normalizeLocale(url.searchParams.get(queryParam));
      if (fromQuery) {
        return {
          locale: fromQuery,
          explicitPrefix: false,
          source: "query",
          canonicalPath: stripped.canonicalPath,
          fullPath: stripped.fullPath,
        };
      }
    }

    if (cookieName) {
      const fromCookie = normalizeLocale(
        readCookieValue(request.headers.get("cookie"), cookieName)
      );
      if (fromCookie) {
        return {
          locale: fromCookie,
          explicitPrefix: false,
          source: "cookie",
          canonicalPath: stripped.canonicalPath,
          fullPath: stripped.fullPath,
        };
      }
    }

    if (detectAcceptLanguage) {
      for (const candidate of parseAcceptLanguage(
        request.headers.get("accept-language")
      )) {
        const matched = normalizeLocale(candidate);
        if (matched) {
          return {
            locale: matched,
            explicitPrefix: false,
            source: "header",
            canonicalPath: stripped.canonicalPath,
            fullPath: stripped.fullPath,
          };
        }
      }
    }

    return {
      locale: config.defaultLocale,
      explicitPrefix: false,
      source: "default",
      canonicalPath: stripped.canonicalPath,
      fullPath: stripped.fullPath,
    };
  };

  const localizePath = (pathname: string, locale: TLocale): string => {
    const { canonicalPath } = stripLocalePrefix(pathname);
    if (!usesUrlPrefixes) return canonicalPath;

    const targetLocale = isPathTranslated(canonicalPath, locale)
      ? locale
      : config.defaultLocale;

    if (
      strategy === "prefix-except-default" &&
      targetLocale === config.defaultLocale
    ) {
      return canonicalPath;
    }
    return canonicalPath === "/"
      ? `/${targetLocale}`
      : `/${targetLocale}${canonicalPath}`;
  };

  const redirectResponse = (target: URL, status: 301 | 302): Response =>
    new Response(null, {
      status,
      headers: {
        location: target.toString(),
        ...(status === 302
          ? {
              "cache-control": "private, no-store",
              "cdn-cache-control": "private, no-store",
            }
          : {}),
      },
    });

  const canonicalRedirect = (request: Request): Response | null => {
    if (!usesUrlPrefixes) return null;
    if (request.method !== "GET" && request.method !== "HEAD") return null;

    const url = new URL(request.url);
    const stripped = stripLocalePrefix(url.pathname);

    // 0. Explicit query override (e.g. `/co/foo?lang=zh` -> `302 /zh/co/foo`),
    // stripping the query param so rendered HTML always follows the URL prefix.
    if (redirectQueryParam && url.searchParams.has(redirectQueryParam)) {
      const requested = normalizeLocale(
        url.searchParams.get(redirectQueryParam)
      );
      if (requested) {
        const nextParams = new URLSearchParams(url.searchParams);
        nextParams.delete(redirectQueryParam);
        const qs = nextParams.toString();
        const targetPath = localizePath(stripped.canonicalPath, requested);
        const target = new URL(
          `${targetPath}${qs ? `?${qs}` : ""}`,
          url.origin
        );
        if (target.pathname !== url.pathname || target.search !== url.search) {
          return redirectResponse(target, 302);
        }
      }
    }

    // 1. Default locale prefix is redundant under `prefix-except-default` (e.g. `/en/co` -> `/co`).
    if (
      strategy === "prefix-except-default" &&
      stripped.explicitPrefix &&
      stripped.locale === config.defaultLocale
    ) {
      const target = new URL(stripped.canonicalPath + url.search, url.origin);
      return redirectResponse(target, 301);
    }

    // 2. Non-default locale prefix on an untranslated path redirects cleanly to canonical.
    if (
      stripped.explicitPrefix &&
      stripped.locale &&
      !isPathTranslated(stripped.canonicalPath, stripped.locale)
    ) {
      const targetPath = localizePath(
        stripped.canonicalPath,
        config.defaultLocale
      );
      if (targetPath !== stripped.fullPath) {
        return redirectResponse(
          new URL(targetPath + url.search, url.origin),
          301
        );
      }
    }

    // 3. Unprefixed request under `prefix-always` redirects to resolved locale prefix.
    if (strategy === "prefix-always" && !stripped.explicitPrefix) {
      let preferred: TLocale | null = null;
      let isDynamic = false;
      if (redirectCookieName) {
        preferred = normalizeLocale(
          readCookieValue(request.headers.get("cookie"), redirectCookieName)
        );
        if (preferred) isDynamic = true;
      }
      const resolved = resolveRequest(request);
      const targetLocale = preferred ?? resolved.locale;
      if (resolved.source === "header" || resolved.source === "cookie") {
        isDynamic = true;
      }
      const targetPath = localizePath(stripped.canonicalPath, targetLocale);
      if (targetPath !== stripped.fullPath) {
        return redirectResponse(
          new URL(targetPath + url.search, url.origin),
          isDynamic ? 302 : 301
        );
      }
    }

    // 4. Optional preference-cookie redirect on `/` under `prefix-except-default`
    // (Next.js `NEXT_LOCALE` middleware pattern — redirects without rendering mixed HTML).
    if (
      strategy === "prefix-except-default" &&
      redirectCookieName &&
      !stripped.explicitPrefix &&
      stripped.canonicalPath === "/"
    ) {
      const fromCookie = normalizeLocale(
        readCookieValue(request.headers.get("cookie"), redirectCookieName)
      );
      if (
        fromCookie &&
        fromCookie !== config.defaultLocale &&
        isPathTranslated("/", fromCookie)
      ) {
        const targetPath = localizePath("/", fromCookie);
        if (targetPath !== stripped.fullPath) {
          return redirectResponse(
            new URL(targetPath + url.search, url.origin),
            302
          );
        }
      }
    }

    return null;
  };

  const buildAlternateLinks = (
    pathname: string,
    origin: string
  ): AlternateLink<TLocale>[] => {
    const cleanOrigin = origin.replace(/\/+$/, "");
    const { canonicalPath } = stripLocalePrefix(pathname);
    const links: AlternateLink<TLocale>[] = [];
    for (const locale of config.locales) {
      if (!isPathTranslated(canonicalPath, locale)) continue;
      links.push({
        locale,
        href: `${cleanOrigin}${localizePath(canonicalPath, locale)}`,
      });
    }
    links.push({
      locale: "x-default",
      href: `${cleanOrigin}${localizePath(canonicalPath, config.defaultLocale)}`,
    });
    return links;
  };

  const stripRouterRequest = (
    request: Request,
    options?: StripRouterRequestOptions
  ): { request: Request; resolved: ResolvedLocaleRoute<TLocale> } => {
    const resolved = resolveRequest(request);
    const url = new URL(request.url);
    const headers = new Headers(request.headers);
    headers.set(options?.localeHeader ?? "x-remix-locale", resolved.locale);

    if (resolved.explicitPrefix) {
      headers.set(
        options?.originalPathHeader ?? "x-remix-original-path",
        resolved.fullPath
      );
      url.pathname = resolved.canonicalPath;
    }

    const method = request.method.toUpperCase();
    const hasBody =
      method !== "GET" && method !== "HEAD" && request.body !== null;
    const init: RequestInit & { duplex?: "half" } = {
      method: request.method,
      headers,
      redirect: request.redirect,
      ...(hasBody ? { body: request.body, duplex: "half" } : {}),
    };
    const rewritten = new Request(url.toString(), init);
    return { request: rewritten, resolved };
  };

  const expandPrerenderRoutes = (
    canonicalRoutes: readonly string[]
  ): { locale: TLocale; routes: string[] }[] => {
    return config.locales.map((locale) => {
      const seen = new Set<string>();
      for (const route of canonicalRoutes) {
        const canonical = stripLocalePrefix(route).canonicalPath;
        if (
          locale !== config.defaultLocale &&
          !isPathTranslated(canonical, locale)
        ) {
          continue;
        }
        seen.add(localizePath(canonical, locale));
      }
      return { locale, routes: [...seen] };
    });
  };

  return {
    locales: config.locales,
    defaultLocale: config.defaultLocale,
    strategy,
    isLocale,
    normalizeLocale,
    stripLocalePrefix,
    resolveRequest,
    isPathTranslated,
    localizePath,
    canonicalRedirect,
    buildAlternateLinks,
    stripRouterRequest,
    expandPrerenderRoutes,
  };
}
