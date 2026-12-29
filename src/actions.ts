/**
 * Next.js 16-aligned Server Action & Path Revalidation Primitives.
 *
 * Bridges Remix 3 POST form/mutation actions with Next.js 16's exact server
 * cache invalidation semantics:
 *
 * - **`updateTag(tags)`** (Server Actions ONLY): immediate hard expiration for
 *   read-your-own-writes (user submits a form and sees the updated value on the
 *   next render/redirect without waiting for SWR). Throws outside `"action"` phase.
 * - **`revalidateTag(tags, profile)`** (Actions + Route Handlers/Webhooks):
 *   soft SWR background revalidation (`"max"`, `"hours"`, etc.) or hard purge.
 * - **`revalidatePath(path, typeOrOptions)`**: O(1) invalidation via implicit
 *   `_rt:...` path/page/layout tags, with first-class optional i18n support
 *   (canonical path invalidates ALL locales in 1 tag; `{ locale: "zh" }` targets
 *   one locale without disturbing other locales).
 * - **`refresh()`** (Server Actions ONLY): signals dynamic UI refresh without
 *   purging shared caches or consuming Cloudflare Workers Cache purge quota.
 * - **`createServerAction(handler)`**: wraps any Remix 3 action handler inside
 *   `runWithActionContext(...)` so `updateTag`/`revalidatePath`/`refresh` work
 *   seamlessly with automatic batched edge purge draining and `private, no-store`.
 */

import {
  getRequestCacheContext,
  recordActionRevalidation,
  runWithActionContext,
} from "./context.ts";
import type {
  ActionRevalidationKind,
  DrainRevalidationsResult,
  RequestCacheContextInput,
} from "./context.ts";
import type { I18nRouter } from "./i18n.ts";
import { resolveRevalidatePathTag } from "./implicit-tags.ts";
import { revalidateTag } from "./tag-manifest.ts";
import type {
  RevalidateTagOptions,
  RevalidateTagResult,
} from "./tag-manifest.ts";

export const ACTION_REVALIDATED_HEADER = "x-remix-action-revalidated";

export type UpdateTagOptions = Omit<
  RevalidateTagOptions,
  "mode" | "expireSec" | "expire"
> & {
  /** Override the Server Action phase guard (intended for CLI scripts / tests only). */
  allowOutsideAction?: boolean;
};

/**
 * Next.js 16-style `updateTag(tags)` — Server Action-only immediate expiration
 * for read-your-own-writes.
 *
 * Unlike `revalidateTag(tag, "max")` (which serves stale while refreshing in the
 * background), `updateTag(tag)` immediately hard-expires entries in the isolate,
 * durable R2 tag manifest, and Workers Cache so the mutating user immediately
 * observes their own write.
 *
 * Throws if invoked outside a Server Action (`createServerAction` / `runWithActionContext`).
 */
export async function updateTag(
  tags: string | readonly string[],
  options?: UpdateTagOptions
): Promise<RevalidateTagResult> {
  const ctx = getRequestCacheContext();
  if (!options?.allowOutsideAction && ctx?.phase !== "action") {
    throw new Error(
      'updateTag() can only be called inside a Server Action (wrap the handler with `createServerAction` or `runWithActionContext`). Use `revalidateTag(tag, "max")` in route handlers or webhooks.'
    );
  }
  return revalidateTag(tags, {
    ...options,
    mode: "purge",
  });
}

export type RevalidatePathOptions = RevalidateTagOptions & {
  /**
   * - Omit: invalidate the exact path (`_rt:/products/acme`).
   * - `"page"`: invalidate a page or dynamic route pattern (`_rt:/products/:slug/page`).
   * - `"layout"`: cascade-invalidate an entire route subtree in O(1) (`_rt:/products/layout` or `_rt:/layout`).
   */
  type?: "page" | "layout";
  /**
   * Optional i18n target locale (e.g. `"zh"`).
   * - Omit (with canonical path): invalidates **ALL locales** in O(1) via the canonical tag!
   * - Provide (e.g. `{ locale: "zh" }`): invalidates ONLY that locale (`_rt:loc:zh:...`), leaving other locales warm.
   */
  locale?: string | null;
  /**
   * When passing a locale-prefixed path (e.g. `"/zh/products/acme"`) together
   * with `i18n`, set `allLocales: true` to strip the prefix and invalidate all
   * locales instead of only `"zh"`.
   */
  allLocales?: boolean;
  /** Optional `I18nRouter` used to detect/strip locale prefixes. */
  i18n?: Pick<I18nRouter, "stripLocalePrefix" | "defaultLocale"> | null;
  /** Lightweight alternative to `i18n` for stripping locale prefixes. */
  stripLocalePrefix?: (pathname: string) => string;
};

export type RevalidatePathArg = "page" | "layout" | RevalidatePathOptions;

export type RevalidatePathResult = RevalidateTagResult & {
  path: string;
  implicitTag: string;
};

/**
 * Next.js 16-style O(1) `revalidatePath(path, typeOrOptions)` backed by
 * implicit `_rt:...` path/page/layout tags (zero R2 bucket scanning).
 *
 * Defaults to `"purge"` inside a Server Action (`phase: "action"`) for
 * immediate read-your-own-writes, and `"invalidate"` (soft SWR) in route
 * handlers / webhooks — overrideable via `{ mode }`.
 *
 * Works cleanly with or without i18n:
 * - `revalidatePath("/products/acme")` → invalidates `/products/acme` AND `/zh/products/acme` (1 tag)
 * - `revalidatePath("/products/acme", { locale: "zh" })` → invalidates ONLY Chinese copy
 * - `revalidatePath("/products", "layout")` → cascades to all `/products/*` descendants across all locales
 */
export async function revalidatePath(
  path: string,
  typeOrOptions?: RevalidatePathArg
): Promise<RevalidatePathResult> {
  if (!path || !path.startsWith("/")) {
    throw new Error(
      `revalidatePath(): path must start with "/" (received "${path}").`
    );
  }

  const opts: RevalidatePathOptions =
    typeof typeOrOptions === "string"
      ? { type: typeOrOptions }
      : (typeOrOptions ?? {});

  const implicitTag = resolveRevalidatePathTag(path, {
    type: opts.type,
    locale: opts.locale,
    allLocales: opts.allLocales,
    i18n: opts.i18n,
    stripLocalePrefix: opts.stripLocalePrefix,
  });

  const ctx = getRequestCacheContext();
  const defaultMode: "invalidate" | "purge" =
    ctx?.phase === "action" ? "purge" : "invalidate";

  const result = await revalidateTag(implicitTag, {
    ...opts,
    mode: opts.mode ?? defaultMode,
  });

  return {
    ...result,
    path,
    implicitTag,
  };
}

/**
 * Next.js 16-style `refresh()` — signals a dynamic client refresh after a
 * Server Action without purging shared caches or consuming Cloudflare edge
 * purge quota.
 *
 * Throws outside a Server Action (`createServerAction` / `runWithActionContext`).
 */
export function refresh(options?: { allowOutsideAction?: boolean }): void {
  const ctx = getRequestCacheContext();
  if (!options?.allowOutsideAction && ctx?.phase !== "action") {
    throw new Error(
      "refresh() can only be called inside a Server Action (`createServerAction` or `runWithActionContext`)."
    );
  }
  recordActionRevalidation("dynamic-only");
}

export type ServerActionOptions<TContext = unknown> = {
  /** Resolve runtime cache context bindings (`r2`, `execCtx`, `edgeInvalidators`, `config`) from the handler context. */
  getCacheContext?: (
    context: TContext
  ) => Omit<RequestCacheContextInput, "phase">;
  /** Coalesce all `updateTag` / `revalidateTag` / `revalidatePath` edge calls into one batch at action exit. Defaults to `true`. */
  batchEdgeInvalidations?: boolean;
  /** Optional observer called after the action and batched edge purges finish. */
  onRevalidated?: (info: {
    kind: ActionRevalidationKind;
    drained: DrainRevalidationsResult;
  }) => void;
};

/**
 * Wrap any Remix 3 POST action / mutation handler in `phase: "action"` with:
 * - Strict `updateTag()` / `refresh()` support and same-request read-your-own-writes
 * - Automatic load-bearing drain of durable tag writes BEFORE batched edge purges
 * - Guaranteed `Cache-Control: private, no-store` (never caches mutations)
 * - `x-remix-action-revalidated: none | dynamic-only | static-and-dynamic` response signal
 */
export function createServerAction<TContext>(
  handler: (context: TContext) => Promise<Response> | Response,
  options?: ServerActionOptions<TContext>
): (context: TContext) => Promise<Response> {
  return async (context: TContext): Promise<Response> => {
    const baseInput = options?.getCacheContext
      ? options.getCacheContext(context)
      : {};
    const { result, revalidationKind, drained } = await runWithActionContext(
      {
        ...baseInput,
        isolated: baseInput.isolated ?? false,
        batchEdgeInvalidations: options?.batchEdgeInvalidations ?? true,
      },
      () => handler(context)
    );

    options?.onRevalidated?.({ kind: revalidationKind, drained });

    const headers = new Headers(result.headers);
    headers.set("cache-control", "private, no-store");
    headers.delete("cdn-cache-control");
    headers.delete("cloudflare-cdn-cache-control");
    headers.set(ACTION_REVALIDATED_HEADER, revalidationKind);

    return new Response(result.body, {
      status: result.status,
      statusText: result.statusText,
      headers,
    });
  };
}
