---
tags: [remix-cloudflare-cache, build]
status: note
---

# Build, Prerender, and Deployment Guide

> [!info] Using the package in another project
> Install with `pnpm add remix-cloudflare-cache`. To try a local change, run `pnpm install` and `pnpm pack --out cache.tgz` in the library checkout, then `pnpm add /path/to/cache.tgz` in the app. Use the pnpm-built archive for publication: it selects compiled ESM exports instead of the development TypeScript files. See [[README]] for the request context, tier choices and examples.

This guide covers how to wire `remix-cloudflare-cache` into any Remix 3 + Cloudflare Workers build pipeline (using **Alchemy**, **`cf` CLI**, or **Wrangler** via `remix-cloudflare-cache/cloudflare/config`) and verify every cache layer locally and in production.

---

Before sharing rendered fragments across deploys, configure `getVersionId` or `CF_VERSION_METADATA.id` and a distinct preview `cacheEnv`. Rotate `dataVersion` separately when a loader's stored shape changes. Keep authenticated frame URLs outside direct rewrites. Run `pnpm run test:package` to check the consumer with and without Remix, then verify actual session and representation routing in the consuming app. See [[CACHE_STRATEGY]].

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

With top-level Workers Cache off, a matching static asset outside `assets.runWorkerFirst` costs **0 Worker requests and 0 Worker CPU**. Write `public/_headers` as part of your build using `generateStaticHeadersFile()`:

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
> 1. `_headers` applies to asset responses. A binding fetch can carry rules for its internal file path. Set the public policy explicitly in `serveHtmlWithStore()` / `serveStaticAsset()`.
> 2. **Keep top-level `cache.enabled = false`** (and enable `cache.enabled = true` only on named entrypoints like `PageCache` and `ApiCache`). Enabling Worker-level `cache.enabled = true` turns free static asset delivery into billed Worker requests!

---

## 3. Prerendering Tier 1 Static HTML (`prerenderStaticRoutes`)

Prerender public documents that can share the same HTML across visitors. Guides and reference pages can stay immutable until the next deploy. For pages that change between builds, you can use the build file until R2 has a regenerated copy.

> [!tip] Choose delivery separately from freshness
> By default the Worker controls snapshots. For public pages that need no Worker decisions, [[STATIC_DELIVERY_AND_COST]] shows how to opt into exact `directAssets` rewrites. For a request that still needs the gateway, use `edgeCache: false` on its rule to avoid a cached loopback. Keep SWR pages off the direct list.

```ts
// scripts/prerender.mjs
import { prerenderStaticRoutes } from "remix-cloudflare-cache/prerender";

import { router } from "../app/router.ts";

const summary = await prerenderStaticRoutes({
  assetsDir: "public",
  requireHtmlEnvelope: true,
  failOnRouteError: true,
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

Reserve `public/__prerender/` and `public/_frames/<target>/` for generated files. The builder checks for duplicate destinations before cleaning those directories. For example, `/` and `/index` both map to `index.html` in the same document variant. With `cleanOutDir: false`, a failed or rejected route loses its previous file, while routes outside the build keep theirs. Use a clean build when removing routes from the list.

**Snapshot eligibility.** Use anonymous GET requests without `Range`, cookies or credentials. The renderer must return `200 text/html`. `Set-Cookie`, private or non-cacheable directives, `Vary: *` and credential-dependent variants disqualify a response. Encode any other differences, such as locale, in the URL or `variantPath`. `requireHtmlEnvelope` applies only to documents. The builder sets `X-Remix-Frame` and `X-Remix-Target` for each named fragment, including custom requests.

**Frame URLs.** The file for `/guides` in the `docs` pane is `/_frames/docs/guides/index.html`. The browser helpers request the directory URL by default. For exact-file hosting (the Cloudflare config helper's default), pass `{ staticFrames: ["docs"], htmlHandling: "none" }` to both `createStaticFrameResolver` and `createStaticFramePrefetch`. If a fragment is missing or returns the wrong content type, navigation falls back to `fallbackResolveFrame` or a GET of the original route.

For Vite builds, pass `clientOutDir` as `assetsDir` inside `buildApp`. The budget check scans the whole static root, with a default ceiling of 19,500 files and 25 MiB per file. `withViteSsrPrerenderServer` from `remix-cloudflare-cache/vite` stubs `cloudflare:workers`, injects the built `__pitlane_assets_manifest.js` and rewrites `clientEntry(import.meta.url, ...)` for Pitlane.

### Choosing when to refresh a snapshot

`prerenderStrategy` defaults to `"immutable"`: a matching file wins without an R2 read. Set it on `createCloudflareRemixApp` for all `prerender-and-r2` HTML rules, override it on a rule, or pass it directly to `serveHtmlWithStore`. Keep `storage: "r2"` for dynamic routes with no build file.

```ts
const app = createCloudflareRemixApp<Env>({
  htmlRouter: router,
  resolveProps: () => ({ locale: "en" }),
  getAssets: (env) => env.ASSETS,
  getBucket: (env) => env.CACHE_BUCKET,
  rules: [
    {
      name: "catalog",
      match: "/catalog",
      kind: "html",
      storage: "prerender-and-r2",
      prerenderStrategy: "swr",
      life: { revalidate: 60, expire: 3600 },
      tags: ["catalog"],
    },
  ],
});
```

This example uses `/__prerender/en/catalog.html`. On an edge miss, the store checks the versioned R2 key first. Only a confirmed missing key allows the dated file to serve the request. A rejected variant, unreadable bucket or disabled R2 falls through to live rendering. An existing R2 object follows its own freshness, invalidation and error policy.

| Age of the build file | Result when R2 has no entry |
| --- | --- |
| Under 60 seconds | `PRERENDER` with `Age`. No origin render or R2 write. |
| 60 to under 3,600 seconds | `PRERENDER-STALE`. A GET schedules a refresh with `waitUntil`. HEAD returns headers only. The stale response sends `private, no-store` so the edge checks again on the next request. |
| 3,600 seconds or more | Wait for a live render. A failed refresh cannot restart the build clock. |

`expire` measures total age, so this example allows 3,540 seconds of SWR. For explicit control over error fallback, replace `life` with `policy: { freshSec: 60, staleSec: 3540, staleIfErrorSec: 0, browser: "public, max-age=0, must-revalidate" }`. The `life` shorthand gives R2 a separate 24-hour stale-if-error allowance. `staleSec: 0` disables background reuse after the fresh window.

> [!important] Use a fixed timestamp
> Set `prerenderedAtMs` on the app or HTML store to the build time in Unix milliseconds. Otherwise the store uses the file's `Last-Modified`, then `CF_VERSION_METADATA.timestamp` from the request context as a deployment-time estimate. Use an explicit build time if deploying older files. An unknown, invalid or future timestamp requires live rendering. Never pass the current request time.

Declare the build file's dependencies in `tags` (or `tagsFor` on the store). Static files do not carry loader observations. A soft invalidation can trigger SWR early; a hard purge or elapsed grace period skips the file. Regenerated R2 entries also include tags collected during rendering. The built-in refresh runs once per active key per isolate. For slower renders, pass `enqueueRevalidate` to `serveHtmlWithStore` to dispatch a job instead.

For an on-demand rebuild, run `app.handleHtml(request, env, ctx)` or `serveHtmlWithStore` inside `runWithCacheContext({ isolated: true, isOnDemandRevalidate: true }, ...)` with a public GET. This bypasses the snapshot and writes a cacheable render to R2. Invalidate existing edge entries separately. The deployed file stays intact: `"swr"` prefers the new R2 copy, while `"immutable"` keeps serving the file. See [[ARCHITECTURAL_DECISIONS#Forced renders and freshness]].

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

## 5. Releases

Versioning and changelogs use [Changesets](https://changesets.dev). Add a changeset for each user-facing change:

```sh
pnpm changeset
```

Choose the affected package and `patch`, `minor` or `major`, then describe the change. Pushing to `main` runs the [Version workflow](../.github/workflows/version.yml), which opens or updates a **Version Packages** pull request. That pull request bumps `package.json`, updates `CHANGELOG.md` and removes the consumed changeset files. Merge it to release.

Merging the version change to `main` runs the [Release workflow](../.github/workflows/release.yml), which can also be started from **Actions → Release → Run workflow**. It runs the checks, tests and package build on Node 22, 24 and 26 before publishing to npm and creating the GitHub Release. No release tag has to be pushed by hand. A manual `package.json` version bump with a matching `## [<version>]` or `## <version>` changelog section remains supported; the workflow fails if the section is missing or empty.

Prereleases publish under the `next` dist-tag and are marked as GitHub prereleases. Stable versions publish under `latest`. The workflow reads `package.json` and the registry before doing any work: if that version is already on npm, it skips publication and only ensures the GitHub Release exists. It also skips an existing release, so reruns do not duplicate a release. `pnpm exec changeset pre enter rc` starts a prerelease series and `pnpm exec changeset pre exit` returns to stable releases.

Publication uses [npm trusted publishing](https://docs.npmjs.com/trusted-publishers) through GitHub OIDC from the `release.yml` workflow. No long-lived `NPM_TOKEN` is stored in GitHub. The first release after adding a trusted publisher validates the connection; npm expires an unvalidated configuration after two days.

Preview the extracted notes locally with `node scripts/release-notes.mjs`.

---

## 6. Package Scripts & Documentation Build

Run these from the repository root. For development, use Node 22.19+, 24.11+ or 26+ on a supported release line. `pnpm install` supplies Vite+ locally.

| Script | Purpose |
| --- | --- |
| `pnpm changeset` | Record a `patch`, `minor`, `major` or empty change for the Version Packages pull request. |
| `pnpm exec changeset status` | Show which packages the pending changesets will bump. |
| `pnpm run build` | `vp pack` builds all source exports together to share request state. Outputs ESM and NodeNext-compatible declarations in `dist/`. |
| `pnpm run cost` | Compare direct, gateway, cached and storage-heavy traffic. Supply a monthly usage JSON file for a custom estimate. |
| `pnpm run cost:d1` | Check one billing period against `MAX_D1_OVERAGE_USD`, or use `--recent` to check five-minute D1 row counts with `cf`. See [[STATIC_DELIVERY_AND_COST]]. |
| `pnpm test` | `vp test run` runs the Vitest suite, including `test:package`. Use `pnpm exec vp test watch` for watch mode. |
| `pnpm run test:package` | Pack and install into an offline consumer. Check imports and types without Remix, then exercise the real router and navigation with Remix. |
| `pnpm run check` | `vp check` runs format and lint checks. Standalone checkouts also enable type diagnostics. In a workspace, `vp check` follows the root settings. |
| `pnpm run typecheck` | `vp lint --type-check` explicitly enables type diagnostics for source, tests, examples and the package config in both environments. |
| `pnpm run docs:build` | Regenerate [API_REFERENCE.md](./API_REFERENCE.md) from TypeScript exports and JSDoc, verify links and format with `vp fmt`. |
| `pnpm run docs:check` | Fail if `API_REFERENCE.md` is stale or a doc link is broken |
| `pnpm run lint` / `pnpm run format:check` | Run `vp lint` or `vp fmt --check` individually. |

---

## 7. Post-Deploy Production Verification Checklist

After deploying, verify every layer with `curl -sS -D - -o /dev/null`:

1. **Direct static asset**: `GET /client/app.js` → `200`. Confirm Worker invocations separately. A cache hit alone does not establish free delivery.
2. **Prerender shield**: `GET /__prerender/<variant>/guides.html` → `404`, `cache-control: private, no-store`.
3. **Tier 1 HTML**: Worker-controlled files return `x-<ns>-store: PRERENDER` on a file hit. A direct rewrite should return the public document without a Worker store header or `Location`.
4. **Layer 3 Tier 2 R2 HTML**: `GET /co/<slug>` → `200`, `x-<ns>-store: MISS` → `R2-HIT` / `cf-cache-status: HIT`.
5. **Layer 4 Edge-only API**: `GET /api/search?q=cotton` → `200`, `x-<ns>-store: BYPASS`, repeat `?q=Cotton` → `cf-cache-status: HIT` or `UPDATING`.
6. **Layer 4 R2 API (survives UI deploy)**: `GET /badge/<slug>.svg` & `GET /sitemap.xml` → `200`, `x-<ns>-store: MISS` → repeat `cf-cache-status: HIT` (and `R2-HIT` after a new UI deploy!).
7. **Per-user scoped API**: `GET /api/me/saved` with user session → `200`, `cache-control: private, max-age=0, must-revalidate` (NO `cdn-cache-control`, NO `cache-tag`), repeat → `x-<ns>-store: R2-HIT`.
8. **Uncached private/health**: `GET /api/health` → `200`, `cache-control: private, no-store`.
