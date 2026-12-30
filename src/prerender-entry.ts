/**
 * `remix-cloudflare-cache/prerender` — Build-time Tier 1 Static HTML & Cloudflare
 * `public/_headers` generator.
 */

export {
  auditStaticAssetsBudget,
  buildPrerenderAssetPath,
  buildStaticFrameAssetPath,
  CLOUDFLARE_MAX_STATIC_ASSET_BYTES,
  CLOUDFLARE_MAX_STATIC_ASSETS,
  DEFAULT_PRERENDER_CONCURRENCY,
  DEFAULT_PRERENDER_MAX_ASSETS,
  DEFAULT_PRERENDER_PREFIX,
  DEFAULT_PRERENDER_WARN_ASSETS,
  DEFAULT_STATIC_FRAMES_PREFIX,
  encodePrerenderSegment,
  encodePrerenderTarget,
  isInternalPrerenderPath,
  prerenderStaticRoutes,
} from "./prerender.ts";
export type { DirectAssetsOptions } from "./direct-assets.ts";
export type {
  PrerenderBudgetOptions,
  PrerenderFailure,
  PrerenderHtmlValidationContext,
  PrerenderStaticRoutesOptions,
  PrerenderSummary,
  PrerenderVariant,
  PrerenderVariantHeadersInput,
  StaticAssetsBudgetOptions,
  StaticAssetsBudgetReport,
  StaticFramePrerenderSpec,
} from "./prerender.ts";

export {
  DEFAULT_STATIC_HEADERS_RULES,
  generateStaticHeadersFile,
} from "./static-assets.ts";
export type { StaticHeadersRule } from "./static-assets.ts";
