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
 *   resolveFrame: createStaticFrameResolver({ staticFrames: STATIC_FRAMES }),
 *   prefetch: createStaticFramePrefetch({ staticFrames: STATIC_FRAMES }),
 * });
 * ```
 */

export const DEFAULT_STATIC_FRAMES_PREFIX = "/_frames";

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

export type StaticFrameResolverOptions = {
  /** Named `<Frame name="...">` targets whose GET content is prerendered under `/_frames/<target>/...`. */
  staticFrames: Iterable<string>;
  /** Static frames URL prefix served by Cloudflare Static Assets. Defaults to `"/_frames"`. */
  prefix?: string;
  /** Optional fallback resolver for dynamic frames or mutations (defaults to standard `fetch`). */
  fallbackResolveFrame?: BrowserResolveFrameFn;
  /** Optional `fetch` implementation (primarily for unit tests). */
  fetchImpl?: typeof fetch;
  /** Optional base origin when `window.location.origin` is unavailable (e.g. unit tests). */
  origin?: string;
};

export type StaticFramePrefetchContext = {
  href: string;
  target?: string;
  signal?: AbortSignal;
};

export type StaticFramePrefetchOptions = {
  /** Named `<Frame name="...">` targets whose GET content is prerendered under `/_frames/<target>/...`. */
  staticFrames: Iterable<string>;
  /** Static frames URL prefix served by Cloudflare Static Assets. Defaults to `"/_frames"`. */
  prefix?: string;
  /** Optional fallback prefetch handler for non-static frames and top-level document links. */
  fallbackPrefetch?: (
    context: StaticFramePrefetchContext
  ) => Promise<void> | void;
  /** Optional `fetch` implementation (primarily for unit tests). */
  fetchImpl?: typeof fetch;
  /** Optional base origin when `window.location.origin` is unavailable. */
  origin?: string;
};

function resolveBaseOrigin(override?: string): string {
  if (override) return override;
  const loc = (globalThis as { location?: { origin?: string } }).location;
  return loc?.origin || "https://localhost";
}

/**
 * Rewrite a public route URL into its prerendered Cloudflare Static Assets
 * fragment path:
 *   `("/docs/caching", "docs-pane")` → `"/_frames/docs-pane/docs/caching/"`
 *   `("/", "docs-pane")` → `"/_frames/docs-pane/"`
 */
export function buildStaticFrameUrl(
  src: string,
  target: string,
  options?: { prefix?: string; origin?: string }
): string {
  const cleanPrefix = (options?.prefix ?? DEFAULT_STATIC_FRAMES_PREFIX).replace(
    /\/+$/,
    ""
  );
  const cleanTarget = encodeURIComponent(target.trim());
  const url = new URL(src, resolveBaseOrigin(options?.origin));
  const normalizedPath = url.pathname.endsWith("/")
    ? url.pathname
    : `${url.pathname}/`;
  return `${cleanPrefix}/${cleanTarget}${normalizedPath}${url.search}`;
}

/**
 * Create a drop-in Remix 3 `run({ resolveFrame })` function that rewrites GET
 * navigations targeting declared `staticFrames` to `/_frames/<target>/<path>/`
 * on Cloudflare's CDN while keeping 100% vanilla `<a>` markup and clean URLs.
 */
export function createStaticFrameResolver(
  options: StaticFrameResolverOptions
): BrowserResolveFrameFn {
  const staticSet = new Set(options.staticFrames);
  const prefix = options.prefix ?? DEFAULT_STATIC_FRAMES_PREFIX;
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

    if (!isStaticPane && options.fallbackResolveFrame) {
      return options.fallbackResolveFrame(src, frameOptions);
    }

    const fetchUrl = isStaticPane
      ? buildStaticFrameUrl(src, target!, { prefix, origin: options.origin })
      : new URL(src, resolveBaseOrigin(options.origin)).toString();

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

    const response = await fetchFn(fetchUrl, {
      method,
      body:
        method === "GET" || method === "HEAD"
          ? undefined
          : frameOptions?.formData,
      headers,
      signal: frameOptions?.signal,
    });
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
  const prefix = options.prefix ?? DEFAULT_STATIC_FRAMES_PREFIX;
  const fetchFn =
    options.fetchImpl ??
    ((input: RequestInfo | URL, init?: RequestInit) =>
      globalThis.fetch(input, init));

  return async (context: StaticFramePrefetchContext): Promise<void> => {
    const target = context.target?.trim();
    if (target && staticSet.has(target)) {
      const staticUrl = buildStaticFrameUrl(context.href, target, {
        prefix,
        origin: options.origin,
      });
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
