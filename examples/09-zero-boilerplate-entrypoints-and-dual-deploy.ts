/**
 * Example 09 — Zero-Boilerplate 2-Lane `EdgeCache` Entrypoint,
 * Dual-Path Deploy Config (`cf-cli` + Wrangler), `crossVersionCache: true`
 * with `ctx.props` UI/API isolation, and Contract Verification.
 *
 * Demonstrates the recommended pure-ESM pattern (zero bundler or decorator magic):
 *
 * ```ts
 * export const { EdgeCache } = app.createEntrypoints(WorkerEntrypoint);
 * export default app;
 * ```
 */

import { jsonResponse, revalidateTag } from "remix-cloudflare-cache";
import { verifyWorkerModuleExports } from "remix-cloudflare-cache/build";
import { defineCfRemixCacheConfig } from "remix-cloudflare-cache/cf";
import {
  createCloudflareRemixApp,
  type WorkerEntrypointConstructorLike,
} from "remix-cloudflare-cache/cloudflare";
import type { R2BucketLike } from "remix-cloudflare-cache/cloudflare";
import {
  createWranglerCacheConfig,
  type CloudflareCacheConfigInput,
} from "remix-cloudflare-cache/cloudflare/config";

/** 1. Single shared cache topology imported by Alchemy, `cf-cli`, and `worker.ts`. */
export const EXAMPLE_CACHE_CONFIG = {
  edgeEntrypoint: "EdgeCache",
  crossVersionCache: true,
  prerenderPrefix: "/__prerender",
} as const satisfies CloudflareCacheConfigInput;

/** Minimal valid 1x1 PNG header + payload helper (replace with Satori + resvg-wasm or @takumi-rs/wasm in production). */
function renderStubOgPng(slug: string, rev: number): Uint8Array<ArrayBuffer> {
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  const label = new TextEncoder().encode(`OG:${slug}:r${rev}`);
  const buf = new ArrayBuffer(sig.length + label.length);
  const out = new Uint8Array(buf);
  out.set(sig, 0);
  out.set(label, sig.length);
  return out;
}

export type DualDeployEnv = {
  CACHE_BUCKET: R2BucketLike;
  CF_VERSION_METADATA?: { id: string };
};

/** 2. Build both deploy configs from the exact same `EXAMPLE_CACHE_CONFIG`. */
export function buildDualDeployConfigs() {
  const wranglerConfig = createWranglerCacheConfig({
    ...EXAMPLE_CACHE_CONFIG,
    assetsDirectory: "./public",
  });

  const cfConfig = defineCfRemixCacheConfig(
    (c: Record<string, unknown>) => c,
    {
      worker: {
        name: "demo-web",
        compatibilityDate: "2026-10-01",
      },
    },
    EXAMPLE_CACHE_CONFIG
  );

  return { wranglerConfig, cfConfig };
}

/** 3. Create the complete Worker module (`default` + `EdgeCache`). */
export function createZeroBoilerplateWorkerModule(
  WorkerEntrypointBase: WorkerEntrypointConstructorLike,
  deps: {
    pages: Map<string, { title: string; rev: number }>;
    ogRenders: { count: number };
  }
) {
  const app = createCloudflareRemixApp<DualDeployEnv, { locale: string }>({
    config: { namespace: "ex09" },
    entrypoints: {
      edge: EXAMPLE_CACHE_CONFIG.edgeEntrypoint,
    },
    prerenderPrefix: EXAMPLE_CACHE_CONFIG.prerenderPrefix,
    resolveProps: () => ({ locale: "en" }),
    getBucket: (env) => env.CACHE_BUCKET,
    getVersionId: (env) => env.CF_VERSION_METADATA?.id,
    rules: [
      {
        name: "public-pages",
        match: "/co/:slug",
        kind: "html",
        storage: "r2",
        lowercaseParams: true,
        query: "ignore",
        life: "hours",
        tags: ({ params }) => ["co", `co:${params.slug}`],
      },
      {
        // Binary OG PNG cards flow through `DataCache` (`edge-and-r2`):
        // rasterize once globally, survive UI deploys, invalidate via `co:<slug>`!
        name: "og-images",
        match: "/og/:slug.png",
        kind: "api",
        storage: "edge-and-r2",
        scope: "public-ignore-auth",
        lowercaseParams: true,
        query: "ignore",
        life: "days",
        tags: ({ params }) => ["og", `co:${params.slug}`],
      },
      {
        name: "admin-update",
        match: "/admin/co/:slug",
        kind: "private",
        methods: ["POST"],
      },
    ],
    htmlRouter: {
      async fetch(request) {
        const url = new URL(request.url);
        const slug = url.pathname.slice("/co/".length).toLowerCase();
        const row = deps.pages.get(slug);
        if (!row) return new Response("Not Found", { status: 404 });
        return new Response(
          `<!DOCTYPE html><html><head><meta property="og:image" content="/og/${slug}.png"></head><body><h1>${row.title} (r${row.rev})</h1></body></html>`,
          { headers: { "content-type": "text/html; charset=utf-8" } }
        );
      },
    },
    dataRouter: {
      async fetch(request) {
        const url = new URL(request.url);
        const m = /^\/og\/([^/]+)\.png$/i.exec(url.pathname);
        if (!m) return jsonResponse({ error: "Not Found" }, { status: 404 });
        const slug = m[1]!.toLowerCase();
        const row = deps.pages.get(slug);
        if (!row) return new Response("Not Found", { status: 404 });
        deps.ogRenders.count += 1;
        const png = renderStubOgPng(slug, row.rev);
        return new Response(png, {
          status: 200,
          headers: {
            "content-type": "image/png",
            "cache-control":
              "public, max-age=3600, stale-while-revalidate=86400",
          },
        });
      },
    },
    privateRouter: {
      async fetch(request) {
        const url = new URL(request.url);
        const slug = url.pathname.slice("/admin/co/".length).toLowerCase();
        const prev = deps.pages.get(slug);
        if (!prev) return jsonResponse({ error: "Not Found" }, { status: 404 });
        const body = (await request.json()) as { title: string };
        deps.pages.set(slug, { title: body.title, rev: prev.rev + 1 });
        // One tag invalidates BOTH the HTML page (`PageCache`) AND the binary OG PNG (`DataCache`)!
        await revalidateTag(`co:${slug}`, { mode: "purge" });
        return jsonResponse({ ok: true, rev: prev.rev + 1 });
      },
    },
  });

  // 2-line pure-ESM entrypoint wiring — works with Alchemy rolldown, `cf`, Wrangler, or Node!
  const { EdgeCache } = app.createEntrypoints(WorkerEntrypointBase);
  const workerModule = { default: app, EdgeCache };

  // Runtime contract check confirms config & exports stay locked together.
  const audit = verifyWorkerModuleExports(workerModule, EXAMPLE_CACHE_CONFIG);
  if (!audit.ok) {
    throw new Error(audit.errors.join("\n"));
  }

  return { workerModule, app, audit };
}
