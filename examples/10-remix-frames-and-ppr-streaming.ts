/**
 * Example 10 — Remix 3 Dynamic Islands (`<Frame>` via `kind: "frame"`) AND
 * Single-HTTP-Response Edge-Spliced PPR (`servePprHtml`).
 *
 * When to use which:
 * 1. **Prefer `<Frame loading="lazy" src="/frames/..." />` + `kind: "frame"` first**
 *    when the outer page should hit `PageCache` at the edge with 0ms Worker CPU
 *    and only the small dynamic island invokes the Worker.
 * 2. **Use `servePprHtml()`** for above-the-fold personalized pages where you
 *    want 0ms cached static shell bytes AND live per-user `<template id="f...">`
 *    holes streamed in ONE single HTTP response (no 2nd browser round-trip).
 */

import {
  createCloudflareRemixApp,
  servePprHtml,
  type CloudflareRemixApp,
  type R2BucketLike,
  type WorkerEntrypointConstructorLike,
} from "remix-cloudflare-cache/cloudflare";

export type FramePprEnv = {
  CACHE_BUCKET: R2BucketLike;
  SESSION_SECRET: string;
  CF_VERSION_METADATA?: { id: string };
};

export function createFrameAndPprExample(
  WorkerEntrypointBase: WorkerEntrypointConstructorLike,
  deps: {
    inventory: Map<string, { name: string; stock: number }>;
    userSaved: Map<string, string[]>;
    slowHoleDelayMs?: number;
  }
) {
  let shellRenders = 0;

  const app: CloudflareRemixApp<FramePprEnv, { locale: string }> =
    createCloudflareRemixApp<FramePprEnv, { locale: string }>({
      config: { namespace: "ex10" },
      resolveProps: () => ({ locale: "en" }),
      getBucket: (env) => env.CACHE_BUCKET,
      getVersionId: (env) => env.CF_VERSION_METADATA?.id,
      ruleOptions: {
        scopeHashSecret: (env) => env.SESSION_SECRET,
        isAuthenticatedRequest: (req) =>
          /(?:^|;\s*)__session=/.test(req.headers.get("cookie") ?? ""),
      },
      rules: [
        {
          // Public cached static shell for `/item/:slug` (cached in PageCache + R2)
          name: "item-shell",
          match: "/item/:slug",
          kind: "html",
          storage: "r2",
          lowercaseParams: true,
          query: "ignore",
          life: "hours",
          tags: ({ params }) => [`item:${params.slug}`],
        },
        {
          // Public cached <Frame> fragment on a DEDICATED URL (never Vary: X-Remix-Frame!)
          // Routed via PageCache + automatically stamped `X-Robots-Tag: noindex`.
          name: "public-frame-stock",
          match: "/frames/item/:slug/stock",
          kind: "frame",
          scope: "public-ignore-auth",
          storage: "r2",
          lowercaseParams: true,
          query: "ignore",
          life: "minutes",
          tags: ({ params }) => [`stock:${params.slug}`],
        },
        {
          // Per-user scoped <Frame> fragment (HMAC-isolated in R2, `private`, auto `noindex`).
          name: "user-frame-saved",
          match: "/frames/me/saved",
          kind: "frame",
          scope: "user",
          storage: "scoped-r2",
          query: "ignore",
          resolveScope: ({ request }) => {
            const m = /(?:^|;\s*)__session=user_([a-z]+)/.exec(
              request.headers.get("cookie") ?? ""
            );
            return m?.[1] ? { id: m[1] } : null;
          },
          life: { revalidate: 120, expire: 600 },
        },
        {
          // Single-HTTP-response PPR route: runs in uncached `default` gateway,
          // pulls the cached static shell from `PageCache` / R2, and streams live holes!
          name: "ppr-item-page",
          match: "/ppr/item/:slug",
          kind: "private",
        },
      ],
      htmlRouter: {
        async fetch(request) {
          const url = new URL(request.url);
          if (url.pathname.startsWith("/item/")) {
            shellRenders += 1;
            const slug = url.pathname.slice("/item/".length).toLowerCase();
            const item = deps.inventory.get(slug);
            if (!item) return new Response("Not Found", { status: 404 });
            return new Response(
              [
                "<!DOCTYPE html><html><body>",
                `<h1>${item.name}</h1>`,
                `<!-- rmx:f:stock --><span class="skeleton">Loading stock...</span><!-- /rmx:f -->`,
                `<!-- rmx:f:saved --><span class="skeleton">Loading saved...</span><!-- /rmx:f -->`,
                "</body></html>",
              ].join(""),
              { headers: { "content-type": "text/html; charset=utf-8" } }
            );
          }
          return new Response("Not Found", { status: 404 });
        },
      },
      frameRouter: {
        async fetch(request) {
          const url = new URL(request.url);
          const stockMatch = /^\/frames\/item\/([^/]+)\/stock$/i.exec(
            url.pathname
          );
          if (stockMatch) {
            const slug = stockMatch[1]!.toLowerCase();
            const item = deps.inventory.get(slug);
            if (!item) return new Response("Not Found", { status: 404 });
            return new Response(
              `<div data-stock="${item.stock}">${item.stock} rolls</div>`,
              {
                headers: { "content-type": "text/html; charset=utf-8" },
              }
            );
          }
          if (url.pathname === "/frames/me/saved") {
            const m = /(?:^|;\s*)__session=user_([a-z]+)/.exec(
              request.headers.get("cookie") ?? ""
            );
            const uid = m?.[1];
            if (!uid) {
              return new Response("<p>Sign in to save</p>", {
                status: 200,
                headers: {
                  "content-type": "text/html; charset=utf-8",
                  "cache-control": "private, no-store",
                },
              });
            }
            const saved = deps.userSaved.get(uid) ?? [];
            return new Response(
              `<aside data-user="${uid}">Saved: ${saved.join(", ") || "none"}</aside>`,
              { headers: { "content-type": "text/html; charset=utf-8" } }
            );
          }
          return new Response("Not Found", { status: 404 });
        },
      },
      privateRouter: {
        async fetch(request) {
          const url = new URL(request.url);
          if (!url.pathname.startsWith("/ppr/item/")) {
            return new Response("Not Found", { status: 404 });
          }
          const slug = url.pathname.slice("/ppr/item/".length).toLowerCase();
          const m = /(?:^|;\s*)__session=user_([a-z]+)/.exec(
            request.headers.get("cookie") ?? ""
          );
          const uid = m?.[1] ?? "guest";

          return servePprHtml(request, {
            // Reuse the cached static shell from `PageCache` / R2 (zero SSR CPU on repeat hits!)
            getShell: () =>
              app.handleHtml(
                new Request(`${url.origin}/item/${slug}`),
                currentEnv!,
                currentCtx!
              ),
            defaultTimeoutMs: 250,
            resolveHole: async (frameId) => {
              if (frameId === "stock") {
                const item = deps.inventory.get(slug);
                return `<div data-live-stock="${item?.stock ?? 0}">${item?.stock ?? 0} rolls ready</div>`;
              }
              if (frameId === "saved") {
                if (deps.slowHoleDelayMs) {
                  await new Promise((r) => setTimeout(r, deps.slowHoleDelayMs));
                }
                const list = deps.userSaved.get(uid) ?? [];
                return `<aside data-user="${uid}">Saved for ${uid}: ${list.join(", ") || "none"}</aside>`;
              }
              return null;
            },
            onHoleError: (holeId) =>
              `<span data-hole-fallback="${holeId}">Unavailable</span>`,
          });
        },
      },
    });

  // Track active request env/ctx for the demo `getShell` closure (in a real Worker,
  // `servePprHtml` receives `env`/`ctx` directly inside your route handler or gateway).
  let currentEnv: FramePprEnv | null = null;
  let currentCtx: { waitUntil(p: Promise<unknown>): void } | null = null;

  const { EdgeCache } = app.createEntrypoints(WorkerEntrypointBase);
  const workerModule = {
    EdgeCache,
    default: {
      fetch(
        request: Request,
        env: FramePprEnv,
        ctx: { waitUntil(p: Promise<unknown>): void }
      ) {
        currentEnv = env;
        currentCtx = ctx;
        return app.fetch(request, env, ctx);
      },
    },
  };

  return {
    workerModule,
    app,
    getShellRenders: () => shellRenders,
  };
}
