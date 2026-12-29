/**
 * Example 05 — Static Assets (`public/_headers` + Tier 1 Prerendered Snapshots).
 *
 * Distinguishes the two Cloudflare Workers Static Assets modes:
 * 1. Direct static files (`/assets/*`, `/client/*`, `/*.css`) -> FREE, 0 CPU,
 *    governed by `public/_headers` built via `generateStaticHeadersFile()`.
 * 2. Worker-gated prerendered HTML (`/__prerender/*` in `runWorkerFirst`) ->
 *    `_headers` does NOT apply, so Worker code stamps explicit headers via
 *    `serveStaticAsset()`.
 */

import {
  CACHE_HEADER_PRESETS,
  serveStaticAsset,
} from "remix-cloudflare-cache/cloudflare";
import type { AssetFetcherLike } from "remix-cloudflare-cache/cloudflare";
import {
  buildPrerenderAssetPath,
  DEFAULT_STATIC_HEADERS_RULES,
  generateStaticHeadersFile,
} from "remix-cloudflare-cache/prerender";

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
