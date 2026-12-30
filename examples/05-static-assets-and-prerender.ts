/**
 * Example 05 — Static Assets (`public/_headers` + Tier 1 Prerendered Snapshots).
 *
 * Distinguishes the two Cloudflare Workers Static Assets modes:
 * 1. Direct static files (`/assets/*`, `/client/*`, `/*.css`) -> FREE, 0 CPU,
 *    governed by `public/_headers` built via `generateStaticHeadersFile()`.
 * 2. Worker-gated prerendered HTML (`/__prerender/*` in `runWorkerFirst`) ->
 *    Worker code stamps explicit public response headers via
 *    `serveStaticAsset()`.
 */

import {
  createCfCacheConfig,
  prerenderStaticRoutes,
} from "remix-cloudflare-cache/build";
import {
  CACHE_HEADER_PRESETS,
  createCloudflareRemixApp,
  serveStaticAsset,
} from "remix-cloudflare-cache/cloudflare";
import type {
  AssetFetcherLike,
  FetchRouterLike,
  R2BucketLike,
} from "remix-cloudflare-cache/cloudflare";
import {
  buildPrerenderAssetPath,
  DEFAULT_STATIC_HEADERS_RULES,
  generateStaticHeadersFile,
} from "remix-cloudflare-cache/prerender";

// The same deployment config must govern the actual assets upload.
export const deployment = createCfCacheConfig();

// Only the manuals are invariant across hosts, credentials, queries and
// representations. The catalog still needs the gateway's session checks.
const direct = ["/manual", "/zh/manual"];
const documents = [...direct, "/catalog"];

export function buildPublicDocuments(
  render: (request: Request) => Promise<Response>
) {
  return prerenderStaticRoutes({
    assetsDir: "dist/client",
    variants: [{ paths: documents, variantPath: "" }],
    directAssets: { paths: direct, config: deployment },
    requireHtmlEnvelope: true,
    failOnRouteError: true,
    render,
  });
}

type Env = { ASSETS: AssetFetcherLike; CACHE: R2BucketLike };

export function createSite(htmlRouter: FetchRouterLike) {
  return createCloudflareRemixApp<Env>({
    htmlRouter,
    resolveProps: () => ({}),
    variantPathFor: () => "",
    getAssets: (env) => env.ASSETS,
    getBucket: (env) => env.CACHE,
    staticDelivery: {
      prerenderPaths: new Set(documents),
      assetOnlyPrefixes: ["/assets/", "/fonts/"],
    },
    rules: [
      {
        name: "catalog",
        match: ["/catalog", "/catalog/:slug"],
        kind: "html",
        storage: "prerender-and-r2",
      },
    ],
  });
}

export function buildPublicHeadersFile(): string {
  return generateStaticHeadersFile([
    ...DEFAULT_STATIC_HEADERS_RULES,
    {
      path: "/fonts/*",
      headers: {
        "Cache-Control": "public, max-age=31536000, immutable",
      },
    },
  ]);
}

export async function servePrerenderedGuide(
  assets: AssetFetcherLike,
  request: Request,
  variant: { surface: string; locale: string }
): Promise<Response | null> {
  const url = new URL(request.url);
  const assetPath = buildPrerenderAssetPath(
    `${variant.surface}/${variant.locale}`,
    url.pathname
  );

  return serveStaticAsset(assets, request, {
    assetPath,
    fallbackContentType: "text/html; charset=utf-8",
    cache: CACHE_HEADER_PRESETS.htmlPage({
      freshSec: 604_800,
      staleSec: 2_592_000,
      staleIfErrorSec: 2_592_000,
      tags: ["guides"],
    }),
    storeHeaderName: "x-myapp-store",
    storeHeaderValue: "PRERENDER",
  });
}
