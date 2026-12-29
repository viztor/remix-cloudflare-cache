/**
 * `remix-cloudflare-cache/navigation` — Optional zero-client-JS `<Link>` and `<Form>`
 * helpers for Remix 3.
 *
 * Designed as thin, completely optional sugar directly on top of **vanilla**
 * `remix/routes` (`route`, `get`, `post`, `put`, `patch`, `del`, `form`,
 * `resources`) and plain URL strings — zero custom route wrappers (`page()`,
 * `action()`), zero controller wrappers, and zero client JavaScript shipped:
 *
 * - **`<Link>`**: typed `href` + `params` + `search`, sensible default
 *   `data-rmx-prefetch="intent"` (opt-out via `prefetch={false}`), automatic
 *   `rel="noopener noreferrer"` + zero `data-rmx-*` on external or `_blank`
 *   links, and ergonomic `frame`, `replace`, `scroll`, `resetFocus`, and
 *   `reloadDocument` props mapped to Remix 3's native `data-rmx-*` attributes.
 * - **`<Form>`**: typed `action` + `params` + `search`, automatic HTTP method
 *   inference from `remix/routes`, automatic `<input type="hidden" name="_method" />`
 *   for `PUT`/`PATCH`/`DELETE` (for Remix `methodOverride()`), and automatic
 *   query-to-hidden-input preservation on `GET` forms (preventing browsers from
 *   stripping `?query` params off `GET` `action` URLs). Never emits dead
 *   `data-rmx-prefetch` on `<form>`.
 *
 * Pure TypeScript using `createElement` from `"remix/component"` (no JSX build
 * step required in library consumers or `node --test`).
 */

import { createElement } from "remix/component";
import type { Handle, Props, RemixElement, RemixNode } from "remix/component";

/** Primitive values accepted in `search` query objects and tuples. */
export type SearchParamValue = string | number | boolean | null | undefined;

/** Query string input accepted by `<Link search>`, `<Form search>`, and `resolveNavigationHref()`. */
export type SearchInit =
  | URLSearchParams
  | ReadonlyArray<readonly [string, SearchParamValue]>
  | Record<string, SearchParamValue | readonly SearchParamValue[]>;

/**
 * Structural match for any vanilla `remix/routes` `Route` object (`get()`,
 * `post()`, `put()`, `patch()`, `del()`, `route()`, `form()`, `resources()`).
 * Uses `readonly never[]` in the contravariant parameter position so every
 * typed `Route.href(...)` signature is assignable without `any`.
 */
export type RouteLike<
  TMethod extends string = string,
  THrefArgs extends readonly never[] = readonly never[],
> = {
  readonly method: TMethod;
  href(...args: THrefArgs): string;
};

/** Either a plain URL string or a vanilla `remix/routes` `Route` instance. */
export type NavigationTarget = string | RouteLike;

/** HTTP methods supported by `<Form>`. */
export type FormMethod =
  | "get"
  | "post"
  | "put"
  | "patch"
  | "delete"
  | "GET"
  | "POST"
  | "PUT"
  | "PATCH"
  | "DELETE";

type RouteParamsProps<TTarget> = TTarget extends {
  href(...args: infer TArgs): string;
}
  ? [] extends TArgs
    ? { params?: TArgs[0] }
    : { params: TArgs[0] }
  : { params?: never };

type NativeAnchorPassthrough = Omit<
  Props<"a">,
  | "href"
  | "children"
  | "data-rmx-document"
  | "data-rmx-target"
  | "data-rmx-prefetch"
  | "data-rmx-history"
  | "data-rmx-reset-scroll"
  | "data-rmx-reset-focus"
>;

type NativeFormPassthrough = Omit<
  Props<"form">,
  | "action"
  | "method"
  | "children"
  | "data-rmx-document"
  | "data-rmx-target"
  | "data-rmx-history"
  | "data-rmx-reset-scroll"
  | "data-rmx-reset-focus"
>;

/** Props for `<Link>`. */
export type LinkProps<THref extends NavigationTarget = NavigationTarget> =
  NativeAnchorPassthrough &
    RouteParamsProps<THref> & {
      /** Vanilla `remix/routes` `Route` object or plain URL string. */
      href: THref;
      /** Optional query parameters merged onto the resolved `href` (preserving `#hash`). */
      search?: SearchInit;
      /** Target named `<Frame name="...">` (`data-rmx-target`). Omit for full-page `frames.top` navigation. */
      frame?: string;
      /**
       * Prefetch mode (`data-rmx-prefetch`). Defaults to `"intent"` on same-origin
       * links; pass `false` to disable or `"viewport"` to prefetch on intersection.
       */
      prefetch?: boolean | "intent" | "viewport";
      /** Replace current history entry instead of pushing (`data-rmx-history="replace" | "push"`). */
      replace?: boolean;
      /** Set to `false` to preserve scroll position (`data-rmx-reset-scroll="manual"`). */
      scroll?: boolean;
      /** Set to `false` to preserve focus (`data-rmx-reset-focus="manual"`). */
      resetFocus?: boolean;
      /** Force a full browser document navigation (`data-rmx-document`). */
      reloadDocument?: boolean;
      /** Link content. */
      children?: RemixNode;
    };

/** Props for `<Form>`. */
export type FormProps<TAction extends NavigationTarget = NavigationTarget> =
  NativeFormPassthrough &
    RouteParamsProps<TAction> & {
      /** Vanilla `remix/routes` `Route` object or plain URL string (including `""` for current URL). */
      action?: TAction;
      /**
       * Optional query parameters. For `GET` forms, emitted as `<input type="hidden">`
       * fields (alongside any `?query` params on `action`) so browsers don't strip them.
       * For `POST`/`PUT`/`PATCH`/`DELETE`, appended onto the `action` URL.
       */
      search?: SearchInit;
      /**
       * Explicit HTTP method override. When omitted, inferred from `action.method`
       * when `action` is a `remix/routes` `Route` (defaulting `"ANY"` / strings to `"get"`).
       * `PUT`, `PATCH`, and `DELETE` render `method="post"` + `<input type="hidden" name="_method" />`.
       */
      method?: FormMethod;
      /** Target named `<Frame name="...">` (`data-rmx-target`). Omit for full-page `frames.top` navigation. */
      frame?: string;
      /** Override how form submission updates history (`data-rmx-history="replace" | "push"`). */
      replace?: boolean;
      /** Set to `false` to preserve scroll position (`data-rmx-reset-scroll="manual"`). */
      scroll?: boolean;
      /** Set to `false` to preserve focus (`data-rmx-reset-focus="manual"`). */
      resetFocus?: boolean;
      /** Force a full browser document submission (`data-rmx-document`). */
      reloadDocument?: boolean;
      /** Form controls and submit buttons. */
      children?: RemixNode;
    };

const EXTERNAL_PROTOCOL_RE = /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i;
const OVERRIDE_METHODS = new Set(["PUT", "PATCH", "DELETE"]);

/** Runtime guard checking whether a value is a `remix/routes` `Route`-like object. */
export function isRouteLike(value: unknown): value is RouteLike {
  return (
    value !== null &&
    typeof value === "object" &&
    typeof (value as { href?: unknown }).href === "function" &&
    typeof (value as { method?: unknown }).method === "string"
  );
}

/** Normalize a `SearchInit` object, tuple list, or `URLSearchParams` into `[key, value]` pairs. */
export function toSearchEntries(search?: SearchInit): Array<[string, string]> {
  if (!search) return [];
  if (search instanceof URLSearchParams) {
    return [...search.entries()];
  }
  if (Array.isArray(search)) {
    const out: Array<[string, string]> = [];
    for (const tuple of search) {
      const [key, val] = tuple;
      if (val !== null && val !== undefined) {
        out.push([key, String(val)]);
      }
    }
    return out;
  }
  const out: Array<[string, string]> = [];
  for (const [key, raw] of Object.entries(search)) {
    if (raw === null || raw === undefined) continue;
    if (Array.isArray(raw)) {
      for (const item of raw) {
        if (item !== null && item !== undefined) {
          out.push([key, String(item)]);
        }
      }
    } else {
      out.push([key, String(raw)]);
    }
  }
  return out;
}

function splitUrlParts(href: string): {
  path: string;
  query: string;
  hash: string;
} {
  const hashIdx = href.indexOf("#");
  const withoutHash = hashIdx === -1 ? href : href.slice(0, hashIdx);
  const hash = hashIdx === -1 ? "" : href.slice(hashIdx);
  const queryIdx = withoutHash.indexOf("?");
  if (queryIdx === -1) {
    return { path: withoutHash, query: "", hash };
  }
  return {
    path: withoutHash.slice(0, queryIdx),
    query: withoutHash.slice(queryIdx + 1),
    hash,
  };
}

function mergeSearchParams(
  existingQuery: string,
  search?: SearchInit
): URLSearchParams {
  const sp = new URLSearchParams(existingQuery);
  const entries = toSearchEntries(search);
  if (entries.length === 0) return sp;
  const replaceKeys = new Set(entries.map(([k]) => k));
  for (const key of replaceKeys) {
    sp.delete(key);
  }
  for (const [key, value] of entries) {
    sp.append(key, value);
  }
  return sp;
}

/**
 * Resolve a vanilla `remix/routes` `Route` or plain URL string with optional
 * route `params` and `search` query parameters (preserving any `#hash`).
 */
export function resolveNavigationHref(
  target: NavigationTarget,
  params?: unknown,
  search?: SearchInit
): string {
  const rawHref =
    typeof target === "string"
      ? target
      : params !== undefined
        ? (target as unknown as { href: (...args: unknown[]) => string }).href(
            params
          )
        : (target as unknown as { href: () => string }).href();

  if (!search) return rawHref;

  const { path, query, hash } = splitUrlParts(rawHref);
  const merged = mergeSearchParams(query, search).toString();
  return `${path}${merged ? `?${merged}` : ""}${hash}`;
}

function isExternalHref(href: string): boolean {
  return EXTERNAL_PROTOCOL_RE.test(href.trim());
}

function resolveEffectiveFormMethod(
  action: NavigationTarget | undefined,
  explicitMethod: FormMethod | undefined
): { htmlMethod: "get" | "post"; overrideMethod: string | null } {
  const raw = (
    explicitMethod ??
    (isRouteLike(action) ? action.method : undefined) ??
    "GET"
  ).toUpperCase();

  if (OVERRIDE_METHODS.has(raw)) {
    return { htmlMethod: "post", overrideMethod: raw };
  }
  if (raw === "POST") {
    return { htmlMethod: "post", overrideMethod: null };
  }
  return { htmlMethod: "get", overrideMethod: null };
}

/**
 * Optional zero-client-JS `<Link>` helper for Remix 3 over vanilla `remix/routes`
 * or plain URL strings. Emits plain `<a>` markup with Remix 3's native
 * `data-rmx-*` attributes and sensible defaults (`data-rmx-prefetch="intent"`
 * on same-origin links, automatic `rel="noopener noreferrer"` on `_blank`).
 */
export function Link<THref extends NavigationTarget = NavigationTarget>(
  handle: Handle<LinkProps<THref>>
): () => RemixElement {
  return () => {
    const {
      href,
      params,
      search,
      frame,
      prefetch = "intent",
      replace,
      scroll,
      resetFocus,
      reloadDocument,
      target,
      rel,
      children,
      ...rest
    } = handle.props;

    const resolvedHref = resolveNavigationHref(href, params, search);
    const isBlank = target === "_blank";
    const external = isBlank || isExternalHref(resolvedHref);

    const anchorProps: Record<string, unknown> = {
      ...rest,
      href: resolvedHref,
    };

    if (target !== undefined) {
      anchorProps.target = target;
    }

    if (rel !== undefined) {
      anchorProps.rel = rel;
    } else if (isBlank) {
      anchorProps.rel = "noopener noreferrer";
    }

    if (!external) {
      if (reloadDocument) {
        anchorProps["data-rmx-document"] = "";
      } else {
        if (frame) {
          anchorProps["data-rmx-target"] = frame;
        }
        const resolvedPrefetch =
          prefetch === true
            ? "intent"
            : prefetch === false
              ? undefined
              : prefetch;
        if (resolvedPrefetch) {
          anchorProps["data-rmx-prefetch"] = resolvedPrefetch;
        }
        if (replace === true) {
          anchorProps["data-rmx-history"] = "replace";
        } else if (replace === false) {
          anchorProps["data-rmx-history"] = "push";
        }
        if (scroll === false) {
          anchorProps["data-rmx-reset-scroll"] = "manual";
        } else if (scroll === true) {
          anchorProps["data-rmx-reset-scroll"] = "after-transition";
        }
        if (resetFocus === false) {
          anchorProps["data-rmx-reset-focus"] = "manual";
        } else if (resetFocus === true) {
          anchorProps["data-rmx-reset-focus"] = "after-transition";
        }
      }
    }

    return createElement("a", anchorProps, children);
  };
}

/**
 * Optional zero-client-JS `<Form>` helper for Remix 3 over vanilla `remix/routes`
 * or plain URL strings. Infers HTTP method from `Route.method`, injects
 * `<input type="hidden" name="_method" />` for `PUT`/`PATCH`/`DELETE`, and
 * preserves query params as hidden inputs on `GET` forms.
 */
export function Form<TAction extends NavigationTarget = NavigationTarget>(
  handle: Handle<FormProps<TAction>>
): () => RemixElement {
  return () => {
    const {
      action,
      params,
      search,
      method,
      frame,
      replace,
      scroll,
      resetFocus,
      reloadDocument,
      target,
      children,
      ...rest
    } = handle.props;

    const { htmlMethod, overrideMethod } = resolveEffectiveFormMethod(
      action,
      method
    );

    const hiddenInputs: RemixElement[] = [];
    let resolvedAction: string | undefined;

    if (overrideMethod) {
      hiddenInputs.push(
        createElement("input", {
          type: "hidden",
          name: "_method",
          value: overrideMethod,
        })
      );
    }

    if (htmlMethod === "get") {
      const baseAction =
        action !== undefined
          ? resolveNavigationHref(action, params)
          : undefined;
      const { path, query, hash } = splitUrlParts(baseAction ?? "");
      const merged = mergeSearchParams(query, search);
      for (const [key, value] of merged.entries()) {
        hiddenInputs.push(
          createElement("input", {
            type: "hidden",
            name: key,
            value,
          })
        );
      }
      if (action !== undefined) {
        resolvedAction = `${path}${hash}`;
      }
    } else if (action !== undefined) {
      resolvedAction = resolveNavigationHref(action, params, search);
    }

    const formProps: Record<string, unknown> = {
      ...rest,
      method: htmlMethod,
    };

    if (resolvedAction !== undefined) {
      formProps.action = resolvedAction;
    }
    if (target !== undefined) {
      formProps.target = target;
    }

    const isBlank = target === "_blank";
    if (!isBlank) {
      if (reloadDocument) {
        formProps["data-rmx-document"] = "";
      } else {
        if (frame) {
          formProps["data-rmx-target"] = frame;
        }
        if (replace === true) {
          formProps["data-rmx-history"] = "replace";
        } else if (replace === false) {
          formProps["data-rmx-history"] = "push";
        }
        if (scroll === false) {
          formProps["data-rmx-reset-scroll"] = "manual";
        } else if (scroll === true) {
          formProps["data-rmx-reset-scroll"] = "after-transition";
        }
        if (resetFocus === false) {
          formProps["data-rmx-reset-focus"] = "manual";
        } else if (resetFocus === true) {
          formProps["data-rmx-reset-focus"] = "after-transition";
        }
      }
    }

    if (hiddenInputs.length === 0) {
      return createElement("form", formProps, children);
    }
    return createElement("form", formProps, ...hiddenInputs, children);
  };
}
