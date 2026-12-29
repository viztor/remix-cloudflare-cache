/**
 * Example 11 — Pure No-Vite Remix 3 Build (`remix-cloudflare-cache/build`).
 *
 * Remix 3 defaults to `remix/assets` (Oxc + LightningCSS + native Import Maps)
 * with NO Vite build step. When deploying to Cloudflare Workers (which has no
 * runtime filesystem or native N-API compiler), run one plain Node script using
 * `precompileRemixAssets(...)` + `prerenderStaticRoutes(...)` to emit:
 *
 * 1. Fingerprinted browser ESM/CSS files under `public/assets/`
 * 2. `public/assets/asset-manifest.json` (import map + preloads for your Worker)
 * 3. `public/_headers` (1-year immutable edge/browser cache for `/assets/*`)
 * 4. Tier 1 pre-rendered static HTML under `public/__prerender/`
 */

import { join } from "node:path";

import {
  precompileRemixAssets,
  prerenderStaticRoutes,
  type RemixAssetServerLike,
} from "remix-cloudflare-cache/build";

export async function runNoViteCloudflareBuild(deps: {
  assetServer: RemixAssetServerLike;
  router: { fetch(request: Request): Promise<Response> | Response };
  outDir: string;
}) {
  const assetsSummary = await precompileRemixAssets(deps.assetServer, {
    outDir: deps.outDir,
    basePath: "/assets",
    scriptEntries: ["app/client/public/entry.ts"],
    writeHeadersFile: true,
  });

  const prerenderSummary = await prerenderStaticRoutes({
    outDir: join(deps.outDir, "__prerender"),
    variants: [
      {
        variantPath: "en",
        routes: ["/", "/about"],
        createRequest: (route) => new Request(`https://example.com${route}`),
      },
    ],
    render: (req) => Promise.resolve(deps.router.fetch(req)),
  });

  return { assetsSummary, prerenderSummary };
}
