/**
 * `remix-cloudflare-cache/client` — Browser-safe (zero `node:*` imports) helpers for
 * Pattern B static `<Frame>` switching on Cloudflare's asset-first CDN.
 *
 * Lets your entire application keep 100% vanilla `<a href="/docs/caching/" data-rmx-target="docs-pane">`
 * links and standard browser URLs while transparently fetching prerendered
 * static fragment files (`/_frames/<target>/<path>/index.html`) for $0 Worker CPU:
 *
 * ```ts
 * // app/client/entry.ts
 * import { run } from "remix/component";
 * import {
 *   createStaticFramePrefetch,
 *   createStaticFrameResolver,
 * } from "remix-cloudflare-cache/client";
 *
 * const STATIC_FRAMES = ["docs-pane"] as const;
 *
 * run({
 *   loadModule: async (url, name) => (await import(url))[name],
 *   resolveFrame: createStaticFrameResolver({ staticFrames: STATIC_FRAMES, htmlHandling: "none" }),
 *   prefetch: createStaticFramePrefetch({ staticFrames: STATIC_FRAMES, htmlHandling: "none" }),
 * });
 * ```
 */

import type { CloudflareHtmlHandling } from "./cloudflare-config.ts";
import { isHtmlContentType } from "./http-utils.ts";
import { buildStaticFrameAssetPath } from "./prerender-paths.ts";
export { DEFAULT_STATIC_FRAMES_PREFIX } from "./prerender-paths.ts";

export type StaticFrameResolveOptions = {
  target?: string;
  method?: string;
  formData?: FormData;
  signal?: AbortSignal;
  topFrameSrc?: string;
};

export type BrowserResolveFrameFn = (
  src: string,
  options?: StaticFrameResolveOptions
) => Promise<ReadableStream<Uint8Array> | string>;

type StaticFrameUrlOptions = {
  /** Static frames URL prefix served by Cloudflare Static Assets. Defaults to `"/_frames"`. */
  prefix?: string;
  /** Set to `"none"` for exact-file hosting. Omit for directory-index URLs. */
  htmlHandling?: CloudflareHtmlHandling;
  /** Optional base origin when `window.location.origin` is unavailable. */
  origin?: string;
};

export type StaticFrameResolverOptions = StaticFrameUrlOptions & {
  /** Named `<Frame name="...">` targets whose GET content is prerendered under `/_frames/<target>/...`. */
  staticFrames: Iterable<string>;
  /** Handles dynamic frames, mutations and unavailable static fragments. Defaults to `fetch` on the route. */
  fallbackResolveFrame?: BrowserResolveFrameFn;
  /** Optional `fetch` implementation (primarily for unit tests). */
  fetchImpl?: typeof fetch;
};

export type StaticFramePrefetchContext = {
  href: string;
  target?: string;
  signal?: AbortSignal;
};

export type StaticFramePrefetchOptions = StaticFrameUrlOptions & {
  /** Named `<Frame name="...">` targets whose GET content is prerendered under `/_frames/<target>/...`. */
  staticFrames: Iterable<string>;
  /** Optional fallback prefetch handler for non-static frames and top-level document links. */
  fallbackPrefetch?: (
    context: StaticFramePrefetchContext
  ) => Promise<void> | void;
  /** Optional `fetch` implementation (primarily for unit tests). */
  fetchImpl?: typeof fetch;
};

function resolveBaseOrigin(override?: string): string {
  if (override) return override;
  const loc = (globalThis as { location?: { origin?: string } }).location;
  return loc?.origin || "https://localhost";
}

/**
 * Rewrite a public route URL into its prerendered Cloudflare Static Assets
 * fragment path. Pass `htmlHandling: "none"` to request the exact `index.html`
 * file instead of the default directory URL:
 *   `("/docs/caching", "docs-pane")` → `"/_frames/docs-pane/docs/caching/"`
 *   `("/", "docs-pane")` → `"/_frames/docs-pane/"`
 */
export function buildStaticFrameUrl(
  src: string,
  target: string,
  options?: StaticFrameUrlOptions
): string {
  const url = new URL(src, resolveBaseOrigin(options?.origin));
  const file = buildStaticFrameAssetPath(target, url.pathname, options?.prefix);
  const path =
    options?.htmlHandling === "none"
      ? file
      : file.slice(0, -"index.html".length);
  return path + url.search;
}

/**
 * Create a drop-in Remix 3 `run({ resolveFrame })` function that rewrites GET
 * navigations targeting declared `staticFrames` to static fragments, using
 * directory URLs by default or explicit `index.html` with `htmlHandling: "none"`.
 */
export function createStaticFrameResolver(
  options: StaticFrameResolverOptions
): BrowserResolveFrameFn {
  const staticSet = new Set(options.staticFrames);
  const fetchFn =
    options.fetchImpl ??
    ((input: RequestInfo | URL, init?: RequestInit) =>
      globalThis.fetch(input, init));

  return async (
    src: string,
    frameOptions?: StaticFrameResolveOptions
  ): Promise<ReadableStream<Uint8Array> | string> => {
    const target = frameOptions?.target?.trim();
    const method = (frameOptions?.method ?? "GET").toUpperCase();
    const isStaticPane =
      Boolean(target) && staticSet.has(target!) && method === "GET";

    const headers = new Headers({
      Accept: "text/html",
      "X-Remix-Frame": "true",
    });
    if (target) {
      headers.set("X-Remix-Target", target);
    }
    if (frameOptions?.topFrameSrc) {
      headers.set("X-Remix-Top-Frame-Src", frameOptions.topFrameSrc);
    }

    const init: RequestInit = {
      method,
      body:
        method === "GET" || method === "HEAD"
          ? undefined
          : frameOptions?.formData,
      headers,
      signal: frameOptions?.signal,
    };
    if (isStaticPane) {
      // A deployment can withdraw a fragment while an older tab still
      // points to it. Resolve the route once instead of rendering a 404.
      const assetUrl = buildStaticFrameUrl(src, target!, options);
      const asset = await fetchFn(assetUrl, init).catch((error: unknown) => {
        if (frameOptions?.signal?.aborted) throw error;
        return null;
      });
      if (asset?.status === 200 && isHtmlContentType(asset.headers))
        return asset.body ?? (await asset.text());
      void asset?.body?.cancel().catch(() => {});
      frameOptions?.signal?.throwIfAborted();
    }
    if (options.fallbackResolveFrame)
      return options.fallbackResolveFrame(src, frameOptions);
    const base = resolveBaseOrigin(options.origin);
    const route = new URL(src, base);
    if (isStaticPane && route.origin !== new URL(base).origin)
      throw new TypeError("Static frame fallback requires a same-origin route");
    const response = await fetchFn(route.toString(), init);
    return response.body ?? (await response.text());
  };
}

/**
 * Companion `run({ prefetch })` hook for Pattern B static frames so
 * `data-rmx-prefetch="intent"` hover preloads warm `/_frames/<target>/...`
 * instead of fetching the full document shell.
 */
export function createStaticFramePrefetch(
  options: StaticFramePrefetchOptions
): (context: StaticFramePrefetchContext) => Promise<void> {
  const staticSet = new Set(options.staticFrames);
  const fetchFn =
    options.fetchImpl ??
    ((input: RequestInfo | URL, init?: RequestInit) =>
      globalThis.fetch(input, init));

  return async (context: StaticFramePrefetchContext): Promise<void> => {
    const target = context.target?.trim();
    if (target && staticSet.has(target)) {
      const staticUrl = buildStaticFrameUrl(context.href, target, options);
      const res = await fetchFn(staticUrl, {
        method: "GET",
        headers: {
          Accept: "text/html",
          "X-Remix-Frame": "true",
          "X-Remix-Target": target,
        },
        signal: context.signal,
      });
      void res.body?.cancel();
      return;
    }

    if (options.fallbackPrefetch) {
      await options.fallbackPrefetch(context);
      return;
    }

    const res = await fetchFn(
      new URL(context.href, resolveBaseOrigin(options.origin)).toString(),
      {
        method: "GET",
        headers: {
          Accept: "text/html",
          ...(target
            ? { "X-Remix-Frame": "true", "X-Remix-Target": target }
            : {}),
        },
        signal: context.signal,
      }
    );
    void res.body?.cancel();
  };
}
