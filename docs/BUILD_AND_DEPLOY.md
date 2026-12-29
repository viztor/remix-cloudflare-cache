---
tags: [remix-cloudflare-cache, build]
status: note
---

# Build, Prerender, and Deployment Guide

> [!info] Using the package in another project
> Install with `pnpm add remix-cloudflare-cache`. To try a local change, run `pnpm install` and `pnpm pack --out cache.tgz` in the library checkout, then `pnpm add /path/to/cache.tgz` in the app. Use the pnpm-built archive for publication: it selects compiled ESM exports instead of the development TypeScript files. See [[README]] for the request context, tier choices and examples.

This guide covers how to wire `remix-cloudflare-cache` into any Remix 3 + Cloudflare Workers build pipeline (using **Alchemy**, **`cf` CLI**, or **Wrangler** via `remix-cloudflare-cache/cloudflare/config`) and verify every cache layer locally and in production.

---

## 1. Recommended Build Pipeline Order

Because Tier 1 static HTML snapshots (`/__prerender/*`) and direct static assets (`public/_headers`, `/client/app.js`) are uploaded alongside the Worker bundle, build in this exact order before every deploy:

```text
1. Compile i18n / CSS / generated code
2. Build client hydration bundle          -> public/client/app.js
3. Generate static asset _headers         -> public/_headers
4. Prerender Tier 1 immutable HTML routes -> public/__prerender/<variant>/<path>.html
5. Run package tests, typecheck, and docs check
6. Build & deploy Worker + Assets         -> Alchemy (`pnpm run deploy`) or `cf deploy` / `wrangler deploy`
```

---

## 2. Generating `public/_headers` (Free Direct Static Assets)

Static assets NOT matched by `assets.runWorkerFirst` are served directly from Cloudflare's edge with **0 Worker CPU and free unlimited requests**. Write `public/_headers` as part of your build using `generateStaticHeadersFile()`:

```ts
// scripts/generate-headers.mjs
import { writeFile } from "node:fs/promises";

import {
  DEFAULT_STATIC_HEADERS_RULES,
  generateStaticHeadersFile,
} from "remix-cloudflare-cache/prerender";

const content = generateStaticHeadersFile([
  ...DEFAULT_STATIC_HEADERS_RULES,
  {
    path: "/fonts/*",
    headers: { "Cache-Control": "public, max-age=31536000, immutable" },
  },
]);

await writeFile("public/_headers", content, "utf8");
```

Generated output:

```text
# Cloudflare Workers Static Assets _headers
# Applies to direct edge-served static assets (0 Worker CPU, free requests).

/assets/*
  Cache-Control: public, max-age=31536000, immutable

/client/*
  Cache-Control: public, max-age=0, must-revalidate
  CDN-Cache-Control: public, max-age=3600, stale-while-revalidate=86400

/*.css
  Cache-Control: public, max-age=0, must-revalidate
  CDN-Cache-Control: public, max-age=3600, stale-while-revalidate=86400
```

> **Important:**
>
> 1. `_headers` only applies to direct static assets. Files fetched through `env.ASSETS.fetch()` (like `/__prerender/*`) ignore `_headers` and get their headers from `serveHtmlWithStore()` / `serveStaticAsset()`.
> 2. **Keep top-level `cache.enabled = false`** (and enable `cache.enabled = true` only on named entrypoints like `PageCache` and `ApiCache`). Enabling Worker-level `cache.enabled = true` turns free static asset delivery into billed Worker requests!

---

## 3. Prerendering Tier 1 Static HTML (`prerenderStaticRoutes`)

Only prerender **immutable / pure-content routes** (guides, marketing, reference docs). Keep DB-backed pages on Tier 2 R2 ISR so `revalidateTag()` can refresh them without redeploying.

```ts
// scripts/prerender.mjs
import { prerenderStaticRoutes } from "remix-cloudflare-cache/prerender";

import { router } from "../app/router.ts";

const summary = await prerenderStaticRoutes({
  assetsDir: "public",
  variants: [
    {
      variantPath: "item/en",
      origin: "https://www.example.com",
      paths: ["/about", "/guides", "/guides/getting-started"],
      headers: { "x-app-locale": "en", "x-app-surface": "item" },
    },
    {
      variantPath: "item/zh",
      origin: "https://www.example.com",
      paths: ["/zh/about", "/zh/guides"],
      headers: { "x-app-locale": "zh", "x-app-surface": "item" },
    },
  ],
  render: (request) => router.fetch(request),
});

console.log(
  `prerender: ${summary.written}/${summary.total} HTML files (${(summary.totalBytes / 1024 / 1024).toFixed(2)} MB)`
);
```

Passing `assetsDir: "public"` (or `clientOutDir` inside Vite's `buildApp` hook) writes snapshots into `public/__prerender/...`, cleans **only** `public/__prerender` (never touching built JS/CSS assets), writes any declared `staticFrames` into `public/_frames/...`, and audits the entire static root against Cloudflare's 20,000-file / 25 MiB caps. For Vite + `@pitlane/vite-plugin-remix` + Cloudflare Workers projects, wrap module loading in `withViteSsrPrerenderServer` from `remix-cloudflare-cache/vite` to stub `cloudflare:workers`, inject the built `__pitlane_assets_manifest.js`, and rewrite `clientEntry(import.meta.url, ...)` automatically.

---

## 4. Two-Path Deployment Adapters (Alchemy + `cf` CLI)

`remix-cloudflare-cache` ships built-in subpath adapters for Cloudflare's `cf` CLI (`remix-cloudflare-cache/cf`), Wrangler (`remix-cloudflare-cache/cloudflare/config`), and Alchemy (`remix-cloudflare-cache/alchemy`, including its Vite Pitlane manifest bridge) — all backed by one shared, schema-verified config contract (`remix-cloudflare-cache/cloudflare/config`) while keeping `remix-cloudflare-cache/vite` 100% Alchemy-free.

You can deploy purely with **Alchemy**, purely with **`cf deploy`**, or run a **dual-path setup** (Alchemy for production deploys + `cf dev`/`cf build` for local dev & typegen) sharing one config object so local dev and production can never drift apart:

```ts
// Shared cache deployment options (keep in a shared module or inline in both files)
export const APP_CACHE_DEPLOY = {
  pageEntrypoint: "PageCache",
  apiEntrypoint: "ApiCache",
  crossVersionCache: false,
  prerenderPrefix: "/__prerender",
} as const;
```

### Path 1: Alchemy (`alchemy.run.ts` via `remix-cloudflare-cache/alchemy`)

```ts
import * as Cloudflare from "@alchemy.run/cloudflare";
import {
  createAlchemyCacheBucketProps,
  withAlchemyRemixCache,
} from "remix-cloudflare-cache/alchemy";

const cacheBucket =
  yield *
  Cloudflare.R2.Bucket(
    "AppCache",
    createAlchemyCacheBucketProps({ name: "myapp-cache", expireDays: 30 })
  );

const worker =
  yield *
  Cloudflare.Worker(
    "AppWeb",
    withAlchemyRemixCache(
      {
        name: "myapp-web",
        main: "./worker.ts",
        compatibility: { date: "2026-10-01" },
        assets: { directory: "./public" },
        env: {
          CACHE_BUCKET: cacheBucket,
          CF_VERSION_METADATA: Cloudflare.Workers.VersionMetadata(),
        },
      },
      APP_CACHE_DEPLOY
    )
  );
```

_(For greenfield stacks, `createAlchemyRemixWorker(Cloudflare, "AppWeb", { ... })` also binds `CF_VERSION_METADATA` automatically.)_

### Path 2: Cloudflare `cf` CLI (`cloudflare.config.ts` via `remix-cloudflare-cache/cf`)

```ts
import { bindings, defineConfig } from "cf/config";
import { defineCfRemixCacheConfig } from "remix-cloudflare-cache/cf";

import * as entrypoint from "./worker.ts" with { type: "cf-worker" };

export default defineCfRemixCacheConfig(
  defineConfig,
  {
    worker: {
      name: "myapp-web",
      compatibilityDate: "2026-10-01",
      entrypoint,
      env: {
        CACHE_BUCKET: bindings.r2({ name: "myapp-cache" }),
      },
    },
  },
  APP_CACHE_DEPLOY
);
```

`defineCfRemixCacheConfig` automatically injects `cache: { enabled: false, crossVersionCache: false }`, `exports: { PageCache: { type: "worker", cache: { enabled: true } }, ApiCache: { type: "worker", cache: { enabled: true } } }`, `assets: { htmlHandling: "none", runWorkerFirst: ["/__prerender/*"] }`, and `compatibilityFlags: ["nodejs_compat"]` — while forbidding the `"default"` export name that crashes `@cloudflare/vite-plugin`.

### Option C: Wrangler (`wrangler.jsonc`)

```jsonc
{
  "name": "myapp-web",
  "main": "./worker.ts",
  "compatibility_date": "2026-10-01",
  "compatibility_flags": ["nodejs_compat"],
  "cache": { "enabled": false, "cross_version_cache": false },
  "assets": {
    "directory": "./public",
    "binding": "ASSETS",
    "html_handling": "none",
    "run_worker_first": ["/__prerender/*"],
  },
  "version_metadata": { "binding": "CF_VERSION_METADATA" },
  "r2_buckets": [{ "binding": "CACHE_BUCKET", "bucket_name": "myapp-cache" }],
}
```

---

## 5. Package Scripts & Documentation Build

Run these from the repository root. For development, use Node 22.18+, 24.11+ or 26+ on a supported release line. `pnpm install` supplies Vite+ locally.

| Script | Purpose |
| --- | --- |
| `pnpm run build` | `vp pack` builds all source exports together to share request state. Outputs ESM and NodeNext-compatible declarations in `dist/`. |
| `pnpm test` | `vp test run` runs the Vitest suite, including `test:package`. Use `pnpm exec vp test watch` for watch mode. |
| `pnpm run test:package` | Pack and install into an offline consumer. Check imports and types without Remix, then exercise the real router and navigation with Remix. |
| `pnpm run check` | `vp check` runs format and lint checks. Standalone checkouts also enable type diagnostics. In a workspace, `vp check` follows the root settings. |
| `pnpm run typecheck` | `vp lint --type-check` explicitly enables type diagnostics for source, tests, examples and the package config in both environments. |
| `pnpm run docs:build` | Regenerate [API_REFERENCE.md](./API_REFERENCE.md) from TypeScript exports and JSDoc, verify links and format with `vp fmt`. |
| `pnpm run docs:check` | Fail if `API_REFERENCE.md` is stale or a doc link is broken |
| `pnpm run lint` / `pnpm run format:check` | Run `vp lint` or `vp fmt --check` individually. |

---

## 6. Post-Deploy Production Verification Checklist

After deploying, verify every layer with `curl -sS -D - -o /dev/null`:

1. **Direct static asset (free, 0 CPU)**: `GET /client/app.js` → `200`, `cf-cache-status: HIT` (repeat).
2. **Prerender shield**: `GET /__prerender/<variant>/guides.html` → `404`, `cache-control: private, no-store`.
3. **Layer 3 Tier 1 HTML**: `GET /guides/<slug>` → `200`, `x-<ns>-store: PRERENDER`, repeat → `cf-cache-status: HIT`.
4. **Layer 3 Tier 2 R2 HTML**: `GET /co/<slug>` → `200`, `x-<ns>-store: MISS` → `R2-HIT` / `cf-cache-status: HIT`.
5. **Layer 4 Edge-only API**: `GET /api/search?q=cotton` → `200`, `x-<ns>-store: BYPASS`, repeat `?q=Cotton` → `cf-cache-status: HIT` or `UPDATING`.
6. **Layer 4 R2 API (survives UI deploy)**: `GET /badge/<slug>.svg` & `GET /sitemap.xml` → `200`, `x-<ns>-store: MISS` → repeat `cf-cache-status: HIT` (and `R2-HIT` after a new UI deploy!).
7. **Per-user scoped API**: `GET /api/me/saved` with user session → `200`, `cache-control: private, max-age=0, must-revalidate` (NO `cdn-cache-control`, NO `cache-tag`), repeat → `x-<ns>-store: R2-HIT`.
8. **Uncached private/health**: `GET /api/health` → `200`, `cache-control: private, no-store`.
