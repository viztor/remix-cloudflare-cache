/**
 * Example 02 — Dynamic Page Name Keying, Unicode/CJK Slugs & Query Governance.
 *
 * Shows how `defineCacheRules`, `canonicalizePathname`, `canonicalizeQuery`,
 * and bounded SHA-256 overflow keys solve real-world dynamic route caching:
 * - `/co/星光书店` and `/co/%E6%98%9F%E5%85%89%E4%B9%A6%E5%BA%97/` share ONE key
 * - `/co/bluebird` and `/zh/co/bluebird` match ONE rule, get distinct locale
 *   cache keys, and share the `co:bluebird` invalidation tag
 * - `/co?place=China&page=1&fbclid=xyz&bot=junk` collapses cleanly onto the
 *   exact same cache key as `/co?place=china`
 * - Very long CJK / multi-facet URLs stay deterministically under 200 bytes
 *   via readable prefix + SHA-256 suffix instead of silently bypassing R2
 */

import { defineCacheRules } from "remix-cloudflare-cache";
import { buildR2HtmlKey } from "remix-cloudflare-cache/cloudflare";

export type SiteProps = {
  surface: "item" | "outlet";
  locale: "en" | "zh";
};

export const dynamicPageRules = defineCacheRules<unknown, SiteProps>(
  [
    {
      name: "company-profile",
      match: "/co/:slug",
      kind: "html",
      storage: "r2",
      lowercaseParams: true,
      query: "ignore",
      life: "hours",
      tags: ({ params }) => ["co", `co:${params.slug}`],
    },
    {
      name: "place-hierarchy",
      match: "/places/*regionPath",
      kind: "html",
      storage: "r2",
      lowercaseParams: true,
      query: {
        mode: "allowlist",
        allow: ["category", "page"],
        lowercase: ["category"],
        defaults: { page: "1" },
      },
      life: "hours",
      tags: ({ params }) => ["places", `place:${params.regionPath}`],
    },
    {
      name: "directory-facets",
      match: "/co",
      kind: "html",
      storage: "r2",
      query: {
        mode: "allowlist",
        allow: ["place", "category", "letter", "page", "sort"],
        lowercase: ["place", "category", "letter", "sort"],
        defaults: { page: "1", sort: "relevance" },
      },
      life: "hours",
      tags: ({ url }) => {
        const place = url.searchParams.get("place")?.trim().toLowerCase();
        return place ? ["co", `place:${place}`] : ["co"];
      },
    },
  ],
  {
    htmlGeneration: "v4",
    variantFromProps: (p) => [p.surface, p.locale],
    stripLocalePrefix: (path) =>
      path === "/zh" ? "/" : path.startsWith("/zh/") ? path.slice(3) : path,
    baseTags: ["catalog"],
  }
);

export function demonstrateDynamicPageKeying() {
  const enProps: SiteProps = { surface: "item", locale: "en" };
  const zhProps: SiteProps = { surface: "item", locale: "zh" };

  // 1. Raw UTF-8 CJK vs percent-encoded + trailing slash -> identical key & param
  const cjkRaw = dynamicPageRules.evaluate(
    new Request("https://www.catalog.example/co/星光书店?utm_source=x"),
    {},
    zhProps
  );
  const cjkEncoded = dynamicPageRules.evaluate(
    new Request(
      "https://www.catalog.example/co/%E6%98%9F%E5%85%89%E4%B9%A6%E5%BA%97/"
    ),
    {},
    zhProps
  );

  // 2. EN and ZH profile share `co:bluebird` tag while keeping separate HTML keys
  const enProfile = dynamicPageRules.evaluate(
    new Request("https://www.catalog.example/co/bluebird"),
    {},
    enProps
  );
  const zhProfile = dynamicPageRules.evaluate(
    new Request("https://www.catalog.example/zh/co/bluebird"),
    {},
    zhProps
  );

  // 3. Directory query allowlist collapses bot/tracking/default/order noise
  const messyDir = dynamicPageRules.evaluate(
    new Request(
      "https://www.catalog.example/co?sort=relevance&page=1&place=China&fbclid=999&evil_bot=1&category=Books"
    ),
    {},
    enProps
  );
  const cleanDir = dynamicPageRules.evaluate(
    new Request("https://www.catalog.example/co?category=books&place=china"),
    {},
    enProps
  );

  // 4. Long nested CJK path overflows cleanly with deterministic SHA-256 suffix
  const longSlug =
    "这是一段用于测试超长网址和多语言缓存键处理逻辑的示例文本".repeat(4);
  const longPage = dynamicPageRules.evaluate(
    new Request(
      `https://www.catalog.example/co/${encodeURIComponent(longSlug)}`
    ),
    {},
    zhProps
  );
  const r2Key = buildR2HtmlKey(longPage.cacheKey, "deploy-2026-12-06");

  return {
    cjkSameKey: cjkRaw.cacheKey === cjkEncoded.cacheKey,
    enProfile,
    zhProfile,
    dirCollapsedToSameKey: messyDir.cacheKey === cleanDir.cacheKey,
    longKeyBytes: new TextEncoder().encode(longPage.cacheKey).length,
    r2Key,
  };
}
