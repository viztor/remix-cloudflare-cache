/**
 * Example 08 — Next.js 16 / React 19 Server Actions, `updateTag`, `revalidatePath`
 * (Exact / Page / Layout + Optional i18n), Minimum-Wins `cacheLife`, and
 * `createCloudflareRemixApp`.
 */

import {
  cachedLoader,
  createServerAction,
  jsonResponse,
  refresh,
  revalidatePath,
  updateTag,
} from "remix-cloudflare-cache";
import {
  createCacheDiagnosticsHandler,
  createCloudflareRemixApp,
} from "remix-cloudflare-cache/cloudflare";
import type { R2BucketLike } from "remix-cloudflare-cache/cloudflare";
import { createI18nRouter } from "remix-cloudflare-cache/i18n";

export type I18nAppEnv = {
  CACHE_BUCKET: R2BucketLike;
  DEBUG_TOKEN: string;
  CF_VERSION_METADATA?: { id: string };
};

export const appI18n = createI18nRouter({
  locales: ["en", "zh"] as const,
  defaultLocale: "en",
  strategy: "prefix-except-default",
  localeAliases: { "zh-cn": "zh", cn: "zh" },
  translatedPaths: ["/", "/co", "/co/*", "/guides/*"],
});

export function createI18nServerActionApp(deps: {
  companies: Map<string, { name: string; zhName: string; rev: number }>;
  liveSpotPrice: () => number;
}) {
  const loadCompany = cachedLoader(
    {
      name: "i18n-company",
      key: (slug: string, locale: string) => `${slug}:${locale}`,
      life: "hours",
      tags: (slug: string, locale: string) => [
        `co:${slug}`,
        `co:${slug}:${locale}`,
      ],
    },
    async (slug: string, locale: string) => {
      const row = deps.companies.get(slug);
      return row
        ? {
            slug,
            locale,
            title: locale === "zh" ? row.zhName : row.name,
            name: row.name,
            zhName: row.zhName,
            rev: row.rev,
          }
        : null;
    }
  );

  // Nested short-lived loader (`seconds`: 1s fresh / 60s expire) automatically
  // clamps the enclosing HTML page's `CDN-Cache-Control` via minimum-wins!
  const loadLivePrice = cachedLoader(
    {
      name: "cotton-spot-price",
      life: "seconds",
      tags: ["market:spot"],
    },
    async () => ({ usdPerKg: deps.liveSpotPrice() })
  );

  const editCompanyAction = createServerAction(
    async ({
      slug,
      nextName,
      onlyChinese,
    }: {
      slug: string;
      nextName: string;
      onlyChinese?: boolean;
    }) => {
      const prev = deps.companies.get(slug);
      if (!prev) {
        return jsonResponse({ error: "Not Found" }, { status: 404 });
      }
      if (onlyChinese) {
        deps.companies.set(slug, {
          ...prev,
          zhName: nextName,
          rev: prev.rev + 1,
        });
        // Single-locale invalidation: ONLY Chinese data & `/zh/co/<slug>` HTML expire; EN stays warm!
        await updateTag(`co:${slug}:zh`);
        await revalidatePath(`/co/${slug}`, { locale: "zh" });
      } else {
        deps.companies.set(slug, {
          ...prev,
          name: nextName,
          rev: prev.rev + 1,
        });
        // Read-your-own-writes: immediate hard expiration on data tag + all locales of `/co/<slug>` + `/co` layout!
        await updateTag(`co:${slug}`);
        await revalidatePath(`/co/${slug}`);
        await revalidatePath("/co", "layout");
      }
      // Same-request read-your-own-writes sees the new revision immediately!
      const fresh = await loadCompany(slug, onlyChinese ? "zh" : "en");
      return jsonResponse({ updated: fresh });
    }
  );

  const pingDynamicAction = createServerAction(async () => {
    refresh(); // Signals dynamic refresh with ZERO Workers Cache purge calls.
    return jsonResponse({ ok: true });
  });

  const app = createCloudflareRemixApp<I18nAppEnv, { locale: string }>({
    config: { namespace: "i18n-demo" },
    i18n: appI18n,
    implicitPathTags: true,
    resolveProps: (req) => ({
      locale: appI18n.resolveRequest(req).locale,
    }),
    rules: [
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
        name: "live-market",
        match: "/market",
        kind: "html",
        storage: "r2",
        query: "ignore",
        life: "hours",
      },
      {
        name: "actions",
        match: "/actions/*path",
        kind: "private",
        methods: ["POST"],
      },
    ],
    getBucket: (env) => env.CACHE_BUCKET,
    getVersionId: (env) => env.CF_VERSION_METADATA?.id,
    htmlRouter: {
      async fetch(request) {
        const url = new URL(request.url);
        const locale = request.headers.get("x-remix-locale") ?? "en";

        if (url.pathname.startsWith("/co/")) {
          const slug = url.pathname.slice("/co/".length).toLowerCase();
          const co = await loadCompany(slug, locale);
          if (!co) return new Response("Not Found", { status: 404 });
          return new Response(`<h1>${co.title} (r${co.rev})</h1>`, {
            headers: { "content-type": "text/html; charset=utf-8" },
          });
        }

        if (url.pathname === "/market") {
          const spot = await loadLivePrice();
          return new Response(`<p>Cotton: $${spot.usdPerKg}/kg</p>`, {
            headers: { "content-type": "text/html; charset=utf-8" },
          });
        }

        return new Response("<h1>Home</h1>", {
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      },
    },
    privateRouter: {
      async fetch(request) {
        const url = new URL(request.url);
        if (
          url.pathname === "/actions/edit-company" &&
          request.method === "POST"
        ) {
          const body = (await request.json()) as {
            slug: string;
            nextName: string;
            onlyChinese?: boolean;
          };
          return editCompanyAction(body);
        }
        if (url.pathname === "/actions/ping" && request.method === "POST") {
          return pingDynamicAction({});
        }
        return jsonResponse({ error: "Not Found" }, { status: 404 });
      },
    },
  });

  const debugHandler = createCacheDiagnosticsHandler({
    rules: app.rules,
    resolveProps: (req) => ({ locale: appI18n.resolveRequest(req).locale }),
    authorize: (req, env: I18nAppEnv) =>
      req.headers.get("x-debug-token") === env.DEBUG_TOKEN,
    getBucket: (env) => env.CACHE_BUCKET,
    getVersionId: (env) => env.CF_VERSION_METADATA?.id,
  });

  return { app, debugHandler, appI18n };
}
