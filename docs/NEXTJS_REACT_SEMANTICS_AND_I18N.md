---
tags: [remix-cloudflare-cache, guide]
status: note
---

# Next.js 16 + React 19 Cache Semantics, Server Actions & Optional i18n

This guide explains the exact runtime mechanics modeled after **React 19** (`packages/react/src/ReactCacheImpl.js`), **Next.js 16** (`packages/next/src/server/use-cache/` and `packages/next/src/server/lib/implicit-tags.ts`), and **Vinext** (`packages/vinext/src/shims/cache.ts`, `cache-runtime.ts`, `cache-request-state.ts`), adapted cleanly for **Remix 3 + Cloudflare Workers** without compiler magic.

---

## 1. Per-Request Memoization & Lifecycle (`React.cache` & `cacheSignal`)

In React 19 Server Components (`ReactCacheImpl.js`):

- `React.cache(fn)` stores results in a per-render trie rooted by function identity: **`WeakMap`** for object/function arguments and **`Map`** for primitive arguments (`string | number | boolean | symbol | null | undefined`).
- `cacheSignal()` returns an `AbortSignal` tied to the current server render that aborts automatically when the render completes or fails (and returns `null` outside a render scope).

In `remix-cloudflare-cache`:

- **`requestCache(fn)`** implements the exact same `WeakMap` + `Map` trie inside `AsyncLocalStorage` (`runWithCacheContext`), plus Vinext's resilience improvement: rejected async promises clear their leaf slot so a transient failure does not poison retries within the same request.
- **`cacheSignal()`** returns the active request scope's `AbortSignal` (or `null` outside `runWithCacheContext`) and automatically aborts when the owned `runWithCacheContext` scope settles, allowing dangling fetches or timers to cancel immediately.

---

## 2. Three-Window `cacheLife`, Minimum-Wins Propagation & Detached SWR

Next.js 16 replaced single-number `revalidate` with three explicit windows (all in seconds):

| Window | Meaning | Cloudflare Mapping |
| --- | --- | --- |
| `stale` | Client / router freshness window | Optional client freshness hint |
| `revalidate` | Server / edge fresh window before SWR refresh begins | `CDN-Cache-Control: max-age=<revalidate>` and R2 `freshSec` |
| `expire` | Hard expiration ceiling (`expire >= revalidate`); past this, reads must block and regenerate | Edge SWR window = `expire - revalidate`; R2 `staleSec = expire - revalidate` |

### Minimum-Wins Propagation Upward

In Next.js (`cache-life.ts` + `use-cache-wrapper.ts`), when a nested `"use cache"` function executes inside an outer cached page or loader:

- **Tags propagate via `Set` union**: `outer.tags = outer.tags ∪ inner.tags`
- **Lifetimes propagate via `Math.min` per field**:
  - `outer.revalidate = Math.min(outer.revalidate, inner.revalidate)`
  - `outer.expire = Math.min(outer.expire, inner.expire)`
  - `outer.stale = Math.min(outer.stale, inner.stale)`

In `remix-cloudflare-cache`:

- Calling `cacheLife("seconds")` or invoking a nested `cachedLoader({ life: "seconds", ... })` inside a 1-hour HTML or API route automatically tightens the enclosing response's `CDN-Cache-Control` and R2 `freshSec`/`staleSec` via `clampEdgePolicyByCacheLife(...)`.
- Propagation happens on **both cache HITs and cache MISSes** (just like Next.js's `propagateCacheEntryMetadata`), so a page containing a 1-second spot-price widget never gets mistakenly cached at the edge for 1 hour.
- Legacy raw `readDataCache(key, load, { ttlMs })` calls keep `propagateLife: false` by default so existing `memoize(..., ttlMs)` sites do not unexpectedly shorten HTML CDN headers unless opted in.

### Detached Observation Scopes for Background SWR

When a stale cache entry triggers a background SWR refresh (`ctx.waitUntil(...)`), Next.js and Vinext execute the refresh inside a **detached observation scope** (`runWithDetachedCacheObservations`):

- The background refresh gets fresh `collectedTags`, fresh `cacheLifeBounds: null`, and a fresh `AbortController` (`cacheSignal()`), so it **never mutates the tags or TTL headers of the HTTP response that is currently serving stale**, and is **never aborted** when that HTTP response finishes.

---

## 3. Server Actions vs Route Handlers: `updateTag`, `revalidateTag`, `revalidatePath`, `refresh`

Next.js 16 cleanly separates **user-facing Server Actions** (where the submitting user expects immediate read-your-own-writes) from **webhooks / background Route Handlers** (where concurrent global traffic prefers zero-latency soft SWR):

| Primitive | Allowed Phase | Freshness Semantics | Same-Request RYW | Edge Purge Quota |
| --- | --- | --- | --- | --- |
| **`updateTag(tags)`** | Server Actions ONLY (`createServerAction` / `runWithActionContext`) | Hard expire immediately (`mode: "purge"`, `expired = now`) | Yes (`pendingRevalidatedTags` skips stale reads) | Batched at action exit (1 call per target) |
| **`revalidateTag(tags, "max")`** | Actions + Route Handlers / Webhooks | Soft SWR (`mode: "invalidate"`, `stale = now`, `expired = now + profile.expire`) | Only in action or when `mode: "purge"` / `{ expire: 0 }` | Batched in actions; immediate in webhooks |
| **`revalidatePath(path, type?)`** | Actions + Route Handlers / Webhooks | Defaults to `"purge"` in Actions, `"invalidate"` (SWR) in webhooks | Yes in Actions | O(1) via 1 implicit `_rt:...` tag |
| **`refresh()`** | Server Actions ONLY | Dynamic client refresh only (`x-remix-action-revalidated: dynamic-only`) | N/A | **0** edge purge calls |

### Load-Bearing Write Ordering & Action-Boundary Batching

Cloudflare Workers Cache enforces an account-wide purge rate limit (5 requests/min). Firing a separate `ctx.cache.purge()` per call inside a mutation quickly hits `429` AND risks a subtle race if the edge purges before the durable data store updates.

`remix-cloudflare-cache` enforces Next.js / Vinext's exact two-phase order:

1. **Update durable store FIRST**: `updateTag` / `revalidateTag` / `revalidatePath` immediately update isolate L1, mark `pendingRevalidatedTags` for same-request read-your-own-writes, and write durable R2 tag markers (`tags/v1/<tag>.json`). The compacted `_snapshot/manifest.json` is an optimization: if it is disabled or its write fails, cold isolates detect per-tag markers via `list()` when available and fall back to reading the per-tag markers directly.
2. **Drain & batch edge purges at Action exit**: Inside `createServerAction()` / `runWithActionContext()`, multiple `updateTag()` + `revalidatePath()` calls defer their edge invalidations and flush once via `drainPendingRevalidations()`:
   - Any tag whose durable per-tag R2 marker write failed is **excluded** from edge purge (preventing the edge from refetching and re-caching stale data).
   - Remaining tags are merged by `(mode, target)` into **1 batched call per 100 tags per entrypoint**.

---

## 4. How `revalidatePath` Works in O(1) — With or Without i18n

Scanning an R2 bucket (`bucket.list()`) to find every cached URL under `/co` is slow, expensive, and non-atomic. Next.js solves this in O(1) via **implicit tags** (`_N_T_...`). `remix-cloudflare-cache` implements the same mechanism with ASCII-safe `_rt:...` tags (valid in Cloudflare `Cache-Tag` headers even for CJK URLs like `/co/星光`):

When `implicitPathTags: true` is enabled, rendering `/zh/products/acme` (matched by `/products/:slug`, active locale `zh`) automatically stamps:

- **Canonical (locale-agnostic) tags**:
  - `_rt:/products/acme` (exact path across all locales)
  - `_rt:/products/acme/page` and `_rt:/products/:slug/page` (page / dynamic route pattern)
  - `_rt:/layout`, `_rt:/products/layout`, `_rt:/products/acme/layout` (ancestor layout subtree chain)
- **Locale-scoped mirror tags** (emitted ONLY when i18n is active):
  - `_rt:loc:zh:/products/acme`
  - `_rt:loc:zh:/products/acme/page` and `_rt:loc:zh:/products/:slug/page`
  - `_rt:loc:zh:/layout`, `_rt:loc:zh:/products/layout`, `_rt:loc:zh:/products/acme/layout`

This makes every invalidation pattern O(1) with a **single tag**:

```ts
// 1. Invalidate ALL locales of /products/acme (EN + /zh/products/acme) in 1 tag!
await revalidatePath("/products/acme");
// -> targets "_rt:/products/acme"

// 2. Invalidate ONLY the Chinese copy (leaves English warm!)
await revalidatePath("/products/acme", { locale: "zh" });
// -> targets "_rt:loc:zh:/products/acme"

// 3. Explicit prefixed path with i18n router narrows to that locale automatically:
await revalidatePath("/zh/products/acme", { i18n });
// -> targets "_rt:loc:zh:/products/acme" (or pass { i18n, allLocales: true } for all locales)

// 4. Cascade-invalidate the entire /products/* subtree across ALL locales in O(1):
await revalidatePath("/products", "layout");
// -> targets "_rt:/products/layout"

// 5. Cascade-invalidate ONLY Chinese /products/* pages:
await revalidatePath("/products", { type: "layout", locale: "zh" });
// -> targets "_rt:loc:zh:/products/layout"

// 6. Invalidate all dynamic product detail pages without touching sibling layouts:
await revalidatePath("/products/:slug", "page");
// -> targets "_rt:/products/:slug/page"
```

For single-locale apps (no `i18n` configured), zero locale tags are emitted — only the clean canonical `_rt:...` tags.

---

## 5. Remix 3 i18n Ecosystem: Why `remix-cloudflare-cache/i18n` + Paraglide JS (Not `remix-i18next`)

If you are building on **Remix 3** (`remix` / `@remix-run/fetch-router`):

1. **`remix-i18next` targets React Router v7/v8, NOT Remix 3**: Its middleware (`createI18nextMiddleware`), loader conventions, and client hydration hooks assume React Router's route module runtime rather than Remix 3's Web Fetch router (`@remix-run/fetch-router`).
2. **Paraglide JS (`@inlang/paraglide-js`) excels at messages, not Remix 3 cache-aware routing**: Paraglide compiles each locale into tree-shaken static JS functions (`m.hero_title({}, { locale })`) with zero runtime JSON parsing — ideal for Cloudflare Workers CPU budgets. However, Paraglide does not own Remix 3 `fetch-router` prefix stripping, partial `translatedPaths` 301 canonicalization, cache-key variant extraction, or O(1) `revalidatePath` locale tagging.
3. **Recommended split**:
   - **Translations/messages**: `@inlang/paraglide-js` (compile-time, zero runtime overhead) or `i18next` if you need dynamic runtime ICU catalogs.
   - **URL routing + cache keying + `hreflang` + prerender expansion**: optional **`remix-cloudflare-cache/i18n`** (`createI18nRouter`), which is ~300 lines with zero dependencies, stays 100% optional for single-locale apps, and plugs straight into `defineCacheRules`, `createCloudflareRemixApp`, `revalidatePath`, and `prerenderStaticRoutes`.

See runnable [Example 08](../examples/08-server-actions-revalidate-path-i18n.ts) for a complete end-to-end walkthrough.
