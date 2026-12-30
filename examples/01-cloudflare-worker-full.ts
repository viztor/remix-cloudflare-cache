/**
 * Example 01 — Full 3-Entrypoint Cloudflare Worker + Remix 3 Architecture.
 *
 * Demonstrates how `defineCacheRules`, `createCloudflareRemixGateway`,
 * `serveHtmlWithStore` (Layer 3), `serveApiWithStore` (Layer 4),
 * `serveScopedApiWithStore` (per-user API cache), `cachedLoader` (Layer 2),
 * and `revalidateTag` compose cleanly into one Worker.
 */

import {
  cachedLoader,
  defineCacheRules,
  invalidateScope,
  jsonResponse,
  requestCache,
  revalidateTag,
  runWithCacheContext,
} from "remix-cloudflare-cache";
import {
  CACHE_HEADER_PRESETS,
  createCloudflareRemixGateway,
  serveApiWithStore,
  serveHtmlWithStore,
  serveScopedApiWithStore,
  stampCacheHeaders,
} from "remix-cloudflare-cache/cloudflare";
import type {
  AssetFetcherLike,
  EdgeInvalidatorMap,
  ExecutionContextLike,
  R2BucketLike,
} from "remix-cloudflare-cache/cloudflare";

export type ExampleEnv = {
  ASSETS?: AssetFetcherLike;
  CACHE_BUCKET: R2BucketLike;
  CF_VERSION_METADATA?: { id: string; timestamp?: string };
  SESSION_SECRET: string;
};

export type ExampleProps = {
  surface: "item" | "outlet";
  locale: "en" | "zh";
};

function stripLocale(pathname: string): string {
  if (pathname === "/zh") return "/";
  if (pathname.startsWith("/zh/")) return pathname.slice(3);
  return pathname;
}

/** Verify a signed/opaque session token into a trusted userId (never trust raw client headers). */
function resolveVerifiedUser(request: Request): { id: string } | null {
  const cookie = request.headers.get("cookie") ?? "";
  const match = /(?:^|;\s*)__session=user_([a-z0-9_-]+)/i.exec(cookie);
  if (!match?.[1]) return null;
  return { id: match[1] };
}

export const appCacheRules = defineCacheRules<ExampleEnv, ExampleProps>(
  [
    // 1. Public high-cardinality type-ahead search -> Workers Cache ONLY (zero R2 writes)
    {
      name: "api-search",
      match: "/api/search",
      kind: "api",
      storage: "edge-only",
      scope: "public-ignore-auth",
      query: { mode: "allowlist", allow: ["q", "locale"], lowercase: true },
      policy: {
        freshSec: 60,
        staleSec: 300,
        staleIfErrorSec: 0,
        browser: "public, max-age=60, stale-while-revalidate=300",
      },
      tags: ["api:search"],
    },
    // 2. Public low-cardinality machine outputs -> Workers Cache + R2 `api/v1/` (survives UI deploys!)
    {
      name: "api-badge",
      match: "/badge/:slug.svg",
      kind: "api",
      storage: "edge-and-r2",
      scope: "public-ignore-auth",
      lowercaseParams: true,
      query: {
        mode: "allowlist",
        allow: ["format", "lang", "theme"],
        lowercase: true,
        defaults: { format: "embed", theme: "auto" },
      },
      life: "hours",
      tags: ({ params }) => ["badge", `co:${params.slug}`],
      vary: ["Accept-Language"],
    },
    // 3. Authenticated per-user API -> isolated HMAC-hashed R2 + `Cache-Control: private`
    {
      name: "api-user-saved",
      match: "/api/me/saved",
      kind: "api",
      storage: "scoped-r2",
      scope: "user",
      query: "ignore",
      resolveScope: ({ request }) => resolveVerifiedUser(request),
      life: { revalidate: 300, expire: 3600 },
      tags: ["me:saved"],
    },
    // 4. Static guides -> Tier 1 env.ASSETS prerender + Tier 2 R2 fallback
    {
      name: "html-guides",
      match: ["/guides", "/guides/*path"],
      kind: "html",
      storage: "prerender-and-r2",
      // Use "swr" for dated guides that can change between deployments.
      prerenderStrategy: "immutable",
      scope: "public",
      query: "ignore",
      policy: {
        freshSec: 604_800,
        staleSec: 2_592_000,
        staleIfErrorSec: 2_592_000,
        browser: "public, max-age=0, must-revalidate",
      },
      tags: ["guides"],
    },
    // 5. Dynamic company profiles -> Tier 2 R2 ISR keyed by normalized slug
    {
      name: "html-company",
      match: "/co/:slug",
      kind: "html",
      storage: "r2",
      scope: "public",
      lowercaseParams: true,
      query: "ignore",
      life: "hours",
      tags: ({ params }) => ["co", `co:${params.slug}`],
    },
    // 6. Dynamic directory with allowlisted filters (drops junk/bot query params)
    {
      name: "html-directory",
      match: "/co",
      kind: "html",
      storage: "r2",
      scope: "public",
      query: {
        mode: "allowlist",
        allow: ["place", "category", "letter", "page", "sort"],
        lowercase: ["place", "category", "letter", "sort"],
        defaults: { page: "1", sort: "relevance" },
      },
      life: "hours",
      tags: ({ url }) => {
        const place = url.searchParams.get("place")?.toLowerCase();
        return place ? ["co", `place:${place}`] : ["co"];
      },
    },
    // 7. Everything else under /app or /api stays private
    {
      name: "private-routes",
      match: ["/app", "/app/*path", "/api/*path"],
      kind: "private",
      scope: "private",
    },
  ],
  {
    htmlGeneration: "v4",
    apiGeneration: "api-v1",
    variantFromProps: (p) => [p.surface, p.locale],
    stripLocalePrefix: stripLocale,
    scopeHashSecret: (env) => env.SESSION_SECRET,
    baseTags: ["myapp"],
    isAuthenticatedRequest: (req) =>
      req.headers.has("authorization") ||
      /(?:^|;\s*)__session=/.test(req.headers.get("cookie") ?? ""),
  }
);

/**
 * Factory creating a complete testable Worker app with in-memory data + full
 * gateway, HTML store, Public API store, and Per-User API store wiring.
 */
export function createExampleWorkerApp(deps: {
  companies: Map<string, { name: string; rev: number }>;
  savedByUser: Map<string, string[]>;
  edgeInvalidators?: EdgeInvalidatorMap;
}) {
  // Layer 1 per-request helper memo
  const getClock = requestCache((_tag: string) => Date.now());

  // Layer 2 shared data loader (reused by BOTH HTML profiles and SVG badges!)
  const loadCompany = cachedLoader(
    {
      name: "example-company",
      key: (slug: string) => slug,
      life: "hours",
      tags: (slug: string) => [`co:${slug}`],
    },
    async (slug: string) => {
      const row = deps.companies.get(slug);
      return row ? { slug, ...row, fetchedAt: getClock("company") } : null;
    }
  );

  const resolveProps = (request: Request): ExampleProps => {
    const url = new URL(request.url);
    return {
      surface: url.hostname.includes("outlet") ? "outlet" : "item",
      locale:
        url.pathname === "/zh" || url.pathname.startsWith("/zh/") ? "zh" : "en",
    };
  };

  const handleHtml = async (
    request: Request,
    props: ExampleProps,
    env: ExampleEnv,
    ctx: ExecutionContextLike
  ): Promise<Response> => {
    const evaluated = appCacheRules.evaluate(request, env, props);
    return runWithCacheContext(
      {
        execCtx: ctx,
        runtimeEnv: env,
        r2: env.CACHE_BUCKET,
        edgeInvalidators: deps.edgeInvalidators,
        config: { namespace: "myapp" },
      },
      () =>
        serveHtmlWithStore(
          request,
          {
            cacheKey: evaluated.cacheKey,
            variantPath: `${props.surface}/${props.locale}`,
            isPrerenderEligible: () => evaluated.storage === "prerender-and-r2",
            prerenderStrategy: evaluated.prerenderStrategy,
            policyFor: () => evaluated.policy,
            tagsFor: () => evaluated.tags,
            assets: env.ASSETS,
            bucket: env.CACHE_BUCKET,
            versionId: env.CF_VERSION_METADATA?.id,
            execCtx: ctx,
          },
          async () => {
            if (evaluated.ruleName === "html-company") {
              const co = await loadCompany(evaluated.params.slug);
              if (!co) return new Response("Not Found", { status: 404 });
              return stampCacheHeaders(
                new Response(
                  `<!DOCTYPE html><h1>${co.name} (rev ${co.rev})</h1>`,
                  { headers: { "content-type": "text/html; charset=utf-8" } }
                ),
                CACHE_HEADER_PRESETS.htmlPage({
                  freshSec: evaluated.policy.freshSec,
                  staleSec: evaluated.policy.staleSec,
                  staleIfErrorSec: evaluated.policy.staleIfErrorSec,
                  tags: evaluated.tags,
                })
              );
            }
            return new Response(`<!DOCTYPE html><h1>Directory</h1>`, {
              headers: { "content-type": "text/html; charset=utf-8" },
            });
          }
        )
    );
  };

  const handlePublicApi = async (
    request: Request,
    props: ExampleProps,
    env: ExampleEnv,
    ctx: ExecutionContextLike
  ): Promise<Response> => {
    const evaluated = appCacheRules.evaluate(request, env, props);
    const mode =
      evaluated.storage === "edge-and-r2" ? "edge-and-r2" : "edge-only";

    return runWithCacheContext(
      {
        execCtx: ctx,
        r2: env.CACHE_BUCKET,
        edgeInvalidators: deps.edgeInvalidators,
        config: { namespace: "myapp" },
      },
      () =>
        serveApiWithStore(
          request,
          {
            mode,
            cacheKey: evaluated.cacheKey,
            policyFor: () => evaluated.policy,
            tagsFor: () => evaluated.tags,
            bucket: env.CACHE_BUCKET,
            execCtx: ctx,
          },
          async () => {
            if (evaluated.ruleName === "api-badge") {
              const co = await loadCompany(evaluated.params.slug);
              if (!co) return new Response("<svg/>", { status: 404 });
              return new Response(`<svg>${co.name}:r${co.rev}</svg>`, {
                headers: {
                  "content-type": "image/svg+xml; charset=utf-8",
                  vary: "Accept-Language",
                  "x-content-type-options": "nosniff",
                },
              });
            }
            const q =
              new URL(request.url).searchParams.get("q")?.toLowerCase() ?? "";
            const matches = [...deps.companies.entries()]
              .filter(
                ([slug, c]) =>
                  slug.includes(q) || c.name.toLowerCase().includes(q)
              )
              .map(([slug, c]) => ({ slug, name: c.name }));
            return jsonResponse({ q, items: matches });
          }
        )
    );
  };

  const gateway = createCloudflareRemixGateway<ExampleEnv, ExampleProps>({
    config: { namespace: "myapp" },
    classify(request, env) {
      const props = resolveProps(request);
      const evaluated = appCacheRules.evaluate(request, env, props);
      return appCacheRules.toGatewayDecision(evaluated);
    },
    resolveEdgeInvalidators: () => deps.edgeInvalidators ?? {},
    getBucket: (env) => env.CACHE_BUCKET,
    fallbackHtml: handleHtml,
    fallbackApi: handlePublicApi,
    async handlePrivate(request, env, ctx) {
      const props = resolveProps(request);
      const evaluated = appCacheRules.evaluate(request, env, props);

      // Authenticated per-user cached API route
      if (evaluated.ruleName === "api-user-saved" && request.method === "GET") {
        return serveScopedApiWithStore(
          request,
          evaluated,
          { bucket: env.CACHE_BUCKET, execCtx: ctx },
          async () => {
            const uid = evaluated.scopeIdentity?.id ?? "";
            return jsonResponse({
              userId: uid,
              saved: deps.savedByUser.get(uid) ?? [],
            });
          }
        );
      }

      // Per-user mutation: updates saved list and purges ONLY that user's cache
      const url = new URL(request.url);
      if (url.pathname === "/api/me/saved" && request.method === "POST") {
        const user = resolveVerifiedUser(request);
        if (!user)
          return jsonResponse(
            { error: "Unauthorized" },
            { status: 401, noStore: true }
          );
        const body = (await request.json()) as { slug: string };
        const list = deps.savedByUser.get(user.id) ?? [];
        deps.savedByUser.set(user.id, [...new Set([...list, body.slug])]);
        await invalidateScope("user", user.id);
        return jsonResponse({ ok: true }, { noStore: true });
      }

      // Admin company edit: updates record and invalidates HTML + API + Data Cache in O(1)
      if (url.pathname.startsWith("/app/co/") && request.method === "POST") {
        const slug = url.pathname.slice("/app/co/".length).toLowerCase();
        const current = deps.companies.get(slug);
        if (current) {
          deps.companies.set(slug, {
            name: current.name,
            rev: current.rev + 1,
          });
          await revalidateTag([`co:${slug}`, "co"], { mode: "purge" });
        }
        return jsonResponse({ updated: slug }, { noStore: true });
      }

      return jsonResponse(
        { error: "Not Found" },
        { status: 404, noStore: true }
      );
    },
  });

  return { fetch: gateway };
}
