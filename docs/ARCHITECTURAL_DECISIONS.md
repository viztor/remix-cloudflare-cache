---
tags: [remix-cloudflare-cache, architecture]
status: note
---

# Architectural Decisions, Evaluated Solutions & Setbacks Log

> [!info] See [[CACHE_STRATEGY]] for the current contract and [[CHANGELOG]] for behavior changes since each decision.

This document records the key architectural decisions made while designing and hardening `remix-cloudflare-cache` for Remix 3 + Cloudflare Workers, **which alternatives were evaluated and rejected**, and **every concrete runtime/bundler/platform setback we encountered** so we never re-litigate or rediscover the same traps.

---

## Decision Index

| ID | Topic | Verdict | Status |
| --- | --- | --- | --- |
| [ADR-01](#adr-01-cdn-build-track-asset-first-hybrid-track-b) | CDN Build Track (Static vs Asset-First Hybrid vs Worker-First) | **Track B: Asset-First Hybrid** (shield `/__prerender/*` only) | Adopted |
| [ADR-02](#adr-02-keep-remix-3-ui-and-routes-native-reject-shadow-meta-framework-wrappers) | Custom `page()`/`action()`/`definePage()`/`<Link>`/`<Form>` wrappers | **Reject route/controller wrappers**; optional zero-JS `<Link>`/`<Form>` only | Adopted |
| [ADR-03](#adr-03-isolate-alchemy--pitlane-bridge-onto-remix-cloudflare-cachealchemy) | Alchemy deploy & Vite Pitlane manifest bridge placement | **Dedicated `remix-cloudflare-cache/alchemy` subpath** (`remix-cloudflare-cache/vite` stays pure) | Adopted |
| [ADR-04](#adr-04-bottom-up-data-layer-caching--dynamic-bailout-nostore) | Route-only HTTP caching vs data-layer `cached()` + `noStore()` | **Bottom-up data-layer bubbling** + L1/L2 survival inside `noStore()` routes | Adopted |
| [ADR-05](#adr-05-streaming-rendertostream-als-wrapping-pendingchildren--invalidationfence) | Handling lazy Remix 3 `renderToStream()` + concurrent mutations | **ALS-bound stream wrapper + tee + `pendingChildren` + `InvalidationFence`** | Adopted |
| [ADR-06](#adr-06-byte-bounded-uint8array-l1-lru--workerd-safe-singleflight) | Cold PoP bursts & isolate RAM safety in `workerd` | **16 MiB / 256 KiB `ByteBoundedLruCache` + self-healing `SingleflightGroup`** | Adopted |
| [ADR-07](#adr-07-cloudflare-cache-namespaces-zone-purge-vs-workers-caching-vs-r2-tag-manifest) | Global L2 invalidation & Cloudflare Zone Purge vs Workers Cache | **Separate namespaces**: Workers Cache + R2 `tag-manifest` default; Zone API Enterprise `caches.default` only | Adopted |
| [ADR-08](#adr-08-blocking-frame-ssr-coordination-prefetchframes--seedframedata) | Sequential blocking `<Frame>` waterfalls & duplicate D1 reads | **Per-request `RootRequestTree` (`prefetchFrames` + `createFrameSeed`)** | Adopted |
| [ADR-09](#adr-09-static-frame-prerendering-pattern-a--b--20000-file-asset-budget-guard) | Static `<Frame>` switching & Cloudflare Static Assets limits | **Pattern A (`loading="lazy"`) + Pattern B (`remix-cloudflare-cache/client`) + `auditStaticAssetsBudget`** | Adopted |
| [ADR-10](#adr-10-verified-runtime-bundler--platform-setbacks-log) | Verified platform/tooling gotchas | Permanent anti-regression checklist | Reference |
| [ADR-14](#adr-14-cache-hardening-review-decisions-2026-12-15) | Hardening review: isolation, dispatch, key safety, tag fallback, TTL, fetch/private semantics | **Fail closed on unscoped private cache; representation-aware dispatch; durable per-tag fallback; age-aware L2** | Adopted |
| [ADR-15](#adr-15-rendered-values-and-personalization) | Component and per-user reuse | Share the value cache, isolate identities and keep the surrounding response private | Adopted |

---

## ADR-01: CDN Build Track (Asset-First Hybrid, Track B)

### Options Evaluated

1. **Track A — Pure Static CDN**: `$0` Worker compute, zero dynamic bindings/D1/auth. Unusable for apps with live directories, auth, or dynamic APIs.
2. **Track B — Asset-First Hybrid (`runWorkerFirst: ["/__prerender/*"]` or omitted)**: Static files (`/assets/*`, images, fonts, static HTML) serve directly from Cloudflare Static Assets for `$0` Worker CPU; dynamic routes and `/__prerender/*` misses hit the Worker + `remix-cloudflare-cache`.
3. **Track C — Worker-First (`runWorkerFirst: true`)**: Every static JS, CSS, font, image, and HTML request invokes the Worker first.

### Decision & Rationale

Choose **Track B**. Track C negates the latency and billing point of Cloudflare Static Assets by charging a Worker invocation on every static asset hit. For Tier 1 pre-rendered HTML snapshots that still need Worker-controlled cache headers/routing (`/__prerender/*`), shield **only** `runWorkerFirst: ["/__prerender/*"]` so external probes return `404` while hashed `/assets/*` JS/CSS/fonts bypass the Worker completely.

---

## ADR-02: Keep Remix 3 UI and Routes Native (Reject Shadow Meta-Framework Wrappers)

### Options Evaluated

1. **Next.js-style shadow wrapper layer** (`page()`, `action()`, `definePage()`, `defineAction()`, `registerPages()`, mandatory `<Link>`/`<Form>`/`<Frame>` wrappers, `/_frames/main/*` duplication for every static page).
2. **100% native Remix 3 + declarative middleware + strictly optional sugar**: plain `<a>`, `<form>`, `<Frame>`, vanilla `remix/routes`, explicit `remixCache()` + `cache()` middleware, and an optional zero-JS `remix-cloudflare-cache/navigation` subpath (`<Link>` and `<Form>` only).

### Verified Setback That Settled This

Inspecting `@remix-run/fetch-router@1.1.0` (`dist/lib/route-map.js:48`):

- `route()` / `createRoutes()` clones every leaf by calling `new Route(def.method, joinPatterns(base, def.pattern))` — **stripping any custom properties (`prerender`, `frames`, `rawPattern`) attached by custom `page()`/`action()` wrappers** at both runtime and TypeScript type level.
- Furthermore, Remix 3's `run()` already creates `app.frames.top` and intercepts plain same-origin `<a>` and `<form>` tags natively, preserving hydrated `clientEntry` closures, scroll, and focus without wrapping pages in a named `<Frame name="main">`.

### Decision & Rationale

- **Deleted / never built**: `page()`, `action()`, `definePage()`, `defineAction()`, `registerPages()`, custom `<Frame>`.
- **Kept strictly optional**: [`src/navigation.ts`](../src/navigation.ts) (`remix-cloudflare-cache/navigation`) provides zero-client-JS `<Link>` and `<Form>` directly over **vanilla `remix/routes` `Route` objects or plain URL strings** (giving compile-time `params` inference, default `data-rmx-prefetch="intent"`, `_blank` `rel="noopener noreferrer"`, `_method` hidden inputs for `PUT`/`PATCH`/`DELETE`, and GET query-to-hidden-input preservation). Core caching never depends on it.

---

## ADR-03: Isolate Alchemy + Pitlane Bridge onto `remix-cloudflare-cache/alchemy`

### Options Evaluated

1. Ship a separate workspace package `packages/remix-cache-alchemy`.
2. Mix Alchemy Vite bridge code into `remix-cloudflare-cache/vite`.
3. Put all Alchemy deploy + Vite Pitlane manifest bridge code onto a dedicated subpath `remix-cloudflare-cache/alchemy`.

### Decision & Rationale

Adopted **Option 3** ([`src/alchemy.ts`](../src/alchemy.ts)). Option 1 added redundant workspace package/lockfile friction; Option 2 polluted pure Vite/`cf` users with Alchemy-specific logic. On `remix-cloudflare-cache/alchemy`, `alchemyPitlaneManifestPlugin()` and `remixCacheAlchemyVite()` automatically no-op unless `process.env.ALCHEMY_CLOUDFLARE_VITE_INJECTED === "1"`, keeping `remix-cloudflare-cache/vite` 100% pure Vite/Cloudflare.

---

## ADR-04: Bottom-Up Data-Layer Caching & Dynamic Bailout (`noStore()`)

### Problem with Route-Only Caching

Route-level HTTP middleware (`cache({ ttl })`) alone fails in two common production cases:

1. Personalized routes (`/dashboard`, `/checkout`) must be `Cache-Control: private, no-store` at the HTML layer, yet still need `<1ms` shared L1/L2 caching for upstream exchange rates, specs, and catalog queries.
2. You often cannot know whether or how long to cache an upstream call until inspecting its response payload (e.g., skipping degraded ERP fallbacks or shortening TTL for spot prices), and an uncacheable inner call must automatically prevent the outer HTML/`<Frame>` from freezing broken/live UI.

### Decision & Rationale

- Added `noStore()`, `isNoStore()`, `markPrivateScope()`, and `getCollectedScope()` on `ActiveRequestCacheContext` ([`src/context.ts`](../src/context.ts)), honored across `cache()`, `serveHtmlWithStore()`, `serveApiWithStore()`, and `buildCloudflareCacheHeaders()`.
- Added payload-aware `cached(keyPrefix, fn, policyOrResolver)` ([`src/data-cache.ts`](../src/data-cache.ts)) and `cachedFetch(..., { decidePolicy })` ([`src/fetch-cache.ts`](../src/fetch-cache.ts)):
  - Returning `"skip"` or `{ revalidate: 0 }` skips writing to L1/L2/L3 AND calls `noStore()` upward.
  - `noStore()` opts only the enclosing HTTP response out — sibling `cached()` / `cachedLoader()` / `cachedFetch()` calls still hit L1/L2/L3.
  - `scope: "private"` inside `cached()` never shares an `"anon"` bucket; without a gateway-verified scope it falls back to per-request `requestCache` and upgrades the outer render to `"private"`.
- Global `fetch` patching (`installScopedFetchGate` in [`src/scoped-fetch.ts`](../src/scoped-fetch.ts)) is strictly **opt-in** (`remixCache({ patchGlobalFetch: true })`, default `false`) so teams preferring explicit `cachedFetch()` / `cached()` never experience hidden global mutations.

---

## ADR-05: Streaming `renderToStream()` ALS Wrapping, `pendingChildren`, & `InvalidationFence`

### Three Concurrency Setbacks We Prevented

1. **Lazy stream execution**: In Remix 3, `context.render()` returns a `ReadableStream` immediately; component closures and nested SSR `<Frame>` subrequests execute lazily as chunks are pulled. Checking tags / `noStore()` / `onError` synchronously after `await next()` misses everything that happens during streaming.
2. **ALS loss on `response.body.tee()`**: If `clientStream` pulls from a raw `body.tee()` outside `cache()`'s `AsyncLocalStorage.run(scopeState, ...)` before `cacheStream` pulls, the underlying `ReadableStream.pull()` executes in the **caller's** ALS context instead of `scopeState`, dropping mid-stream tags, `noStore()`, and `markCacheStreamError()`.
   - **Fix**: `wrapStreamWithCacheScope()` ([`src/action-cache.ts`](../src/action-cache.ts)) wraps the stream so every `pull()` and `cancel()` re-enters `scopeState` via `runWithExistingCacheContext()`, guaranteeing deterministic ALS binding regardless of which tee branch pulls first.
3. **Child `<Frame>` tee race & pre-mutation write race**:
   - When both parent and child `<Frame>` tee streams on a miss, `parentScope.pendingChildren` ensures the parent's `drainAndCommit` awaits `Promise.allSettled(scopeState.pendingChildren)` before finalizing TTL/tags/bailout.
   - `InvalidationFence` records `tag:<t>` and `path:<p>` timestamps on `context.cache.invalidate()`; any slow in-flight GET that started before the mutation drops its L1/L2 commit cleanly instead of overwriting fresh post-mutation state.

---

## ADR-06: Byte-Bounded `Uint8Array` L1 LRU & `workerd`-Safe Singleflight

### Three Cloudflare Workers (`workerd`) Failure Modes Guarded

1. **128 MB per-isolate memory ceiling**: `ByteBoundedLruCache` ([`src/l1-lru.ts`](../src/l1-lru.ts)) enforces `maxBytes` (`16 MiB`), `maxItemBytes` (`256 KiB` — larger entries stream from L2 via `l2-stream-only` without thrashing small `<Frame>`s), and `maxEntries` (`512`), accounting for both `Uint8Array` bytes and UTF-16 header/key overhead.
2. **`Cannot perform I/O on behalf of a different request`**: `SingleflightGroup` ([`src/singleflight.ts`](../src/singleflight.ts)) never shares `Response` or `ReadableStream` objects across requests. Leaders settle pure V8 heap `SharedCacheRecord` (`Uint8Array` + clean header tuples), and every follower instantiates its own `Response`.
3. **Stranded leader promises (`handle_cross_request_promise_resolution`)**: If Request A dies abruptly in `workerd`, its `.finally()` never runs and followers awaiting its promise throw. Defended via:
   - `ctx.waitUntil(drainAndCommit)` pinning leader completion
   - `request.signal.addEventListener("abort", ...)` settling `{ kind: "retry" }` immediately on disconnect
   - Self-healing `waitForLeader()` catching cross-request rejections, evicting the stranded flight, and letting Follower #2 elect itself leader (bounded 2-attempt loop)
   - `HEAD` using `singleflight.peek()` so `HEAD` joins active `GET` flights without ever leading a `GET` render (which lacks a body).

---

## ADR-07: Cloudflare Cache Namespaces — Zone Purge vs Workers Caching vs R2 Tag Manifest

### Critical Cloudflare Distinction (Preventing Wasted Effort)

Cloudflare Workers has **three distinct cache planes** that do **NOT** share invalidation APIs:

| Cache Plane | Scope | Does Cloudflare Zone Purge API Apply? | Recommended Global Invalidation |
| --- | --- | --- | --- |
| **Workers Caching (`EdgeCache` / `ctx.cache` / `cache: { enabled: true }`)** | Global Workers Cache namespace | **NO** — Zone API does not touch Workers Caching | `ctx.cache.purge` / `EdgeCache.purge` (`createWorkersCachePurgeAdapter`) + R2 `tag-manifest` |
| **`caches.default` (Workers Cache API)** | PoP-local, custom-domain zone only (no-op on `*.workers.dev`) | **Yes, with caveats**: `{ files }` on all plans; **`{ tags }` / `{ prefixes }` require Enterprise** | R2 O(1) `tag-manifest` (`revalidateTag`/`updateTag`) on Free/Pro/Business; optional `createCloudflareZonePurgeAdapter` on Enterprise |
| **Per-User Private Cache (`scope: "private"`)** | User/session-scoped L1 + L2 (`priv:<subHash>:<epoch>`) | Never needed (`$0` Purge API, `0` KV writes) | Stateless WebCrypto HMAC `__rc_ep` Cookie-Epoch rotation (`createCookieEpochManager`) |

### Forced renders and freshness

`isOnDemandRevalidate` skips ordinary hits and older in-flight results. A forced HTML or API render does not need a preliminary R2 read unless you request a change notification (`onRevalidated`) or set `skipWriteIfUnchangedWhenFresh`. With the latter, a matching hash saves a write only while the old tags and TTL are fresh. If the TTL expires while the new body streams, even identical bytes need a new timestamp. A native `cf-edge` subrequest bypasses the CDN for that fetch; this does not purge the zone cache.

Within one isolate, a forced render marks older fills for the same key as superseded. A delayed hit can finish for its original caller without populating another cache. This check covers writes before dispatch, including background refreshes, and works even when the Worker clock is frozen. It cannot recall a write already sent to storage or order writes across isolates. Use durable invalidation markers and the appropriate edge invalidator across requests.

Browser and shared lifetimes are independent. A browser `max-age=0` can coexist with a positive CDN lifetime. Explicit shared limits cap reuse, including in R2. For example, `Age: 8` and `CDN-Cache-Control: public, max-age=10` leave two seconds. R2 hits advance `Age` and retain the full lifetime; action hits send the remaining lifetime instead. Stale responses cannot extend a grace or stale-if-error deadline.

For a new loader result, count whole seconds of origin work so a clock tick during a one-second load does not disable caching. When a parent embeds a cache hit, it inherits only whole seconds left on the stored value. If the child has 200 ms left, the current request can use it but the parent cannot advertise another second of freshness.

### Cookie-Epoch Security Trade-Off (`cookie-epoch.ts`)

- **Fresh authenticated session (no `__rc_ep` cookie yet)**: deterministically resolves to `<subjectHash>:0` so `GET` responses never emit `Set-Cookie` and stay cacheable.
- **Present but expired, tampered, or cross-subject `__rc_ep` cookie**: fails closed by default (`fallbackToBaselineOnInvalid: false` -> returns `null` -> `BYPASS`) instead of silently downgrading a mutated user back to a potentially stale `:0` cached slice.
- **Secret rotation & concurrency**: accepts `[currentSecret, ...oldSecrets]` with isolate-cached `CryptoKey` handles, and pairs `Date.now().toString(36)` with a 16-bit monotonic counter so concurrent mutations within the same millisecond never collide.

---

## ADR-08: Blocking `<Frame>` SSR Coordination (`prefetchFrames` & `seedFrameData`)

### Problem Solved

1. Remix 3's `renderToStream()` awaits blocking `<Frame>` elements (those without `fallback`) sequentially through `context.router.fetch()`, turning 3 independent frames into a serial waterfall.
2. Each `router.fetch()` allocates a fresh `RequestContext`, forcing child `<Frame>` handlers to re-query the same D1 parent row.

### Design Safeguards ([`src/frame-coordination.ts`](../src/frame-coordination.ts))

- **Producer `WeakSet` guard (`prefetchOriginRequests`)**: prevents `remixCache()` from intercepting and deadlocking on its own `prefetchFrames()` subrequest.
- **Isolated `stagingScope`**: captures each prefetched frame's TTL, tags, and bailout without touching the parent scope until `renderToStream()` actually consumes that frame — so unused speculative prefetches never poison parent caching.
- **Deferred errors**: prefetched frame exceptions are stored as `{ kind: "error", error }` and re-thrown only if `renderToStream()` actually consumes that frame (preventing unhandled rejections).
- **Seed metadata replay**: `resolveFrameData()` replays `ttl`, `swr`, `tags`, `scope`, and `noStore` into the child `<Frame>`'s active cache scope (and bails out a public `<Frame>` if it reads a `scope: "private"` parent seed!).

---

## ADR-09: Static `<Frame>` Prerendering (Pattern A & B) & 20,000-File Asset Budget Guard

### Two Static `<Frame>` Patterns (Zero Custom `<Link>` Required)

1. **Pattern A — Partial Prerendering (PPR)**: Static CDN page renders `<Frame loading="lazy" src="/frames/..." fallback={<div>...</div>} />`. Verified against real Remix 3.4 `renderToStream()`: `resolveFrame` runs `0` times at build time and only the fallback element is baked into static HTML. _(Requirement: `fallback` must be a real DOM element like `<div>` so Remix's `IntersectionObserver` can attach to it.)_
2. **Pattern B — Persistent Static Panes (`/_frames/<target>/*`)**: `createStaticFrameResolver` and `createStaticFramePrefetch` rewrite GET requests for declared targets without changing the browser URL. Both use directory URLs by default. Pass `htmlHandling: "none"` for the exact `/_frames/<target>/<path>/index.html` file. See [[BUILD_AND_DEPLOY]] for eligibility and recovery.

### Cloudflare Static Assets Budget Guard

Cloudflare allows **20,000 files on Free**, **100,000 on Paid** and **25 MiB per file**. Check the uploader's own limit before raising the conservative default. See [[STATIC_DELIVERY_AND_COST]] for the separate rewrite budget.

- `auditStaticAssetsBudget()` and `prerenderStaticRoutes()` fail fast **before rendering** if planned files exceed `19,500` (500-file headroom), fail if any file exceeds `25 MiB`, and warn at `15,000` (75%).
- Long-tail high-cardinality slugs belong on Tier 2 R2/Edge ISR, never Tier 1 static prerendering.

---

## ADR-10: Verified Runtime, Bundler & Platform Setbacks Log

Concrete bugs encountered and fixed during development — consult before modifying build/runtime plumbing:

1. **`i18n-iso-countries` dynamic `require()` crash in `workerd`**: Its Node `main` (`entry-node.js`) loops over 78 locales with `require("./langs/" + code + ".json")`, failing Worker startup (`ScriptStartupError`). **Fix**: exact regex alias `{ find: /^i18n-iso-countries$/, replacement: "i18n-iso-countries/index.js" }` in Vite config; register only needed locale JSONs explicitly.
2. **Vite SSR externalizing `@pitlane/assets/manifest` during prerender**: `ssrLoadModule` returned `{ mode: "unavailable" }` until `ssr: { noExternal: [/^@pitlane\/assets(?:\/|$)/, /^pitlane(?:\/|$)/] }` + virtual manifest loader were added in `prerender.mjs`.
3. **Remix 3 `createElement(type, props, ...children)` overwrites `props.children`**: Passing `{ children }` inside `props` without passing `children` as the 3rd+ variadic argument overwrites `nextProps.children` with `normalizeChildren([])` (`[]`). Always pass children as variadic arguments (`createElement("a", anchorProps, children)`).
4. **Node native TypeScript stripping rejects `.tsx` JSX**: `vp test` transforms test modules, but workspace consumers can load the `.ts` sources directly in Node. Keep navigation helpers in `.ts` using `createElement` from `"remix/component"`. The packed consumer test also runs in plain Node, outside the Vite module graph.
5. **Contravariant `RouteLike.href` parameter constraint**: Defaulting `RouteLike`'s `THrefArgs` to `readonly unknown[]` breaks assignability for typed `remix/routes` `Route` objects (whose `href` accepts narrower `{ slug: string }` params). Default `THrefArgs` to `readonly never[]` so every typed `Route` is assignable with zero `any`.
6. **Never copy `If-None-Match` / `If-Modified-Since` onto synthetic `caches.default` keys**: `caches.default.match()` evaluates conditional headers and can return an empty `304` body, breaking internal SSR `<Frame>` rendering and singleflight leaders. Always keep synthetic `/__rc/...` keys unconditional and evaluate `304` per caller at the outer response boundary (skipped on internal SSR subrequests).
7. **Never name a Cloudflare Worker entrypoint `default` in `cloudflare.config.ts`**: `@cloudflare/vite-plugin` emits invalid code that dies with `SyntaxError: Unexpected token 'default'` at startup.
8. **Invoke deploy via `pnpm run deploy`, never bare `pnpm deploy`**: On pnpm 12 monorepos, bare `pnpm deploy` invokes pnpm's built-in workspace deploy command and aborts with `ERR_PNPM_CANNOT_DEPLOY_MANY`.
9. **Strip `Vary` and `Set-Cookie`, and avoid `s-maxage` + `stale-while-revalidate` conflicts in `caches.default`**: Partitioning dimensions live in the synthetic URL (`/__rc/<ver>/<scope>/<bucket>/...`), so `caches.default.put()` stores clean `Cache-Control: public, max-age=<ttl+swr>` with `Vary` and `Set-Cookie` removed while preserving client-facing `Vary` on outward responses.
10. **Never fail open to static epoch `"0"` on invalid/expired cookies**: Only a genuinely absent `__rc_ep` cookie on a fresh session resolves to `:0`; any present cookie that fails HMAC, subject binding, or expiry must bypass private caching.

---

## ADR-11: Durable `CacheStorageAdapter` (`createR2CacheStorage`) Without `_tags/` Pointer Fan-Out

- **Context**: Expensive public responses (e.g., `/og/*.png` social cards) benefit from durable R2 persistence behind isolate L1 and PoP-local L2 `caches.default`, while standard HTML pages should remain on zero-Class-A L1/L2.
- **Decision**:
  - Introduce `CacheStorageAdapter` + `createR2CacheStorage(bucket, { prefix })` (`src/storage-adapter.ts`), structurally assignable to `R2BucketLike` so one binding backs opt-in `cache({ storage })`, Layer 2 `cachedLoader()`/`cached()`, outbound `cachedFetch()`, and `tag-manifest.ts` without a duplicate JSON artifact tier.
  - **Tag invalidation stays O(1) via `tag-manifest.ts`** instead of writing 0-byte `_tags/<tag>/<key>` pointer objects (which multiply Class A `PutObject` ops by `1 + tags.length`, leak orphan markers on lazy expiry, can exceed R2's 1,024-byte key ceiling when URL-encoding keys, and risk Workers subrequest limits during paginated `bucket.list()`).
  - **Durable keys decouple `version` (default `"v1"`) from UI `buildVersion`** (`toStorageObjectKey` strips `/__rc/<buildVersion>/`) so routine CSS/JS deploys never cold-wipe 30-day OG images.
  - **Oversized objects stream (`> maxBufferBytes`) and writes tolerate `429` contention** (R2's 1 write/sec/key limit during simultaneous cross-PoP cold misses never breaks a response).

---

## ADR-12: CSP Nonce Rewriting (`csp-nonce.ts`) — Downsides, Trade-Offs & Cloudflare Placement

- **Context**: Remix 3 (`remix/middleware/csp` + `remix/middleware/render`) emits inline `<script type="importmap">`, `rmx-data`, and `@layer rmx` `<style>` tags carrying a per-request 24-char base64 cryptographic nonce (`btoa(16 random bytes)`). Naive HTML caching either breaks hydration (stale body nonce vs. fresh CSP header) or leaks a static nonce globally (XSS bypass).
- **Solution**:
  - Derive an unguessable 24-byte ASCII base64url sentinel per `(secret, buildVersion)` (`deriveSecretCspSentinel`) — never a static literal like `"__CSP_NONCE__"` that an HTML injection sink could forge.
  - On `MISS`, swap BOTH `context.set(CspNonce, sentinel)` AND `inheritCspNonce(context.request, sentinel)` (critical because `@remix-run/csp-middleware`'s `getCspNonce()` checks `inheritedNonces.get(request)` before `context.get(CspNonce)` — otherwise cached SSR `<Frame>`s inside uncached pages leak the outer request's real nonce into cache) and propagate `activeCspNonce` into `prefetchFrames()`.
  - Index the 3–6 integer byte offsets ONCE on `MISS` (`findNonceOffsets`, ~15µs) and splice each request's fresh nonce in ~2µs (`patchNonceByOffsets`, zero UTF-8 decode / regex / `HTMLRewriter`, hitting the single-`memcpy` fast path because Remix nonces are 24 ASCII bytes). Pipe live `MISS`, `BYPASS`, and oversized streams through chunk-boundary-safe `createStreamingNonceReplacer()` so sentinel bytes never leak even on `404` or `noStore()`.
  - For Cloudflare 2-entrypoint Workers (`default` → `EdgeCache`), call `patchCachedHtmlResponseNonce()` in the **uncached `default` gateway** using `X-RC-Nonce-Offsets` returned by `EdgeCache` (never stamp a per-request CSP header inside cached `EdgeCache`).
- **Explicit Downsides & When NOT to Use Nonce CSP**:
  1. **No browser/shared-proxy HTML caching or `304 Not Modified`**: Nonced HTML must emit outward `Cache-Control: private, no-store` and disable `304` (RFC 9111 304 header merging would pair a fresh nonce header with an old cached body). Every navigation hits the Worker (though L1/L2/EdgeCache still serve it in ~2µs without SSR/D1).
  2. **Incompatibility with `$0` Cloudflare Static Assets (`/__prerender/*`)**: Static CDN files cannot mint per-request nonces or rewrite bytes without running the Worker. Sites prioritizing `$0` static CDN delivery and browser `max-age=30` caching should prefer hash-based CSP (`'sha256-...'`) or `'self'` instead of per-request nonces.
  3. **1 `Uint8Array` copy per hit**: Even at ~2µs per 80 KB page, nonced hits allocate one patched buffer per request rather than sharing a single zero-copy static asset response.

---

## ADR-13: i18n Caching Topologies (URL-Prefixed vs. Quantized Negotiation)

- **Context**: Multi-locale Remix 3 apps fall into two caching topologies with incompatible cache-key rules:
  - **Topology A (URL-prefixed / subdomain, e.g. `/co` vs. `/zh/co`)**: Preferred for public SEO sites and Tier 1 prerendering (`1 URL = 1 language`). The pathname already partitions the cache — adding `/loc:<locale>` or `Vary: Accept-Language, Cookie` is redundant and harmful (fragmenting CDN caches and risking `/zh/zh/` path mismatches).
  - **Topology B (URL-less negotiated via cookie / `Accept-Language` at `/dashboard`)**: Never key on raw `Accept-Language` (thousands of browser permutations collapse hit rate). Quantize via `createI18nRouter()` (`remix-cloudflare-cache/i18n`) into a closed locale set (`N` buckets), inject `/loc:<locale>` into `createFrameCacheKey()` ONLY when `fromUrl === false`, propagate the resolved locale across outer documents and internal SSR `<Frame>`s in lockstep, stamp `Content-Language`, and append `Vary: Accept-Language, Cookie` only on negotiated (`fromUrl === false`) responses.
- **Downsides of Topology B**:
  - Cannot use `$0` static CDN prerendering (same URL serves multiple bodies).
  - For `EdgeCache`, resolve the locale in the uncached gateway and pass it as `ctx.props.locale`. An unkeyed `Vary` field makes a response `private, no-store`, including for concurrent followers. Set `preserveVaryHeaders` only for fields the edge key already covers. The guard retains `Vary: Origin` for non-wildcard CORS responses. The HTML gateway adds `X-Remix-Frame`, `X-Remix-Target`, `Accept` and `RSC` to the outward `Vary` so downstream caches can distinguish documents and fragments.

---

## ADR-14: Cache Hardening Review Decisions (2026-12-15)

A post-implementation review hardened several cache boundaries. These are now invariants, not optional optimizations:

1. **Private isolate entries require a verified scope**: `isolateCache` may only cache a `privateOutward` response when the gateway has verified a `cohort` or `verifiedScope` folded into the key (`hasScopedPrivateIdentity`). URL-only private responses bypass L1 rather than risk cross-user reuse.
2. **Lane dispatch uses representation, not just lane name**: `priv` and `seg` lanes carry both HTML and API traffic; `createCloudflareEntrypoints()` checks `__remixCacheRep` (`html` / `frame` / `data`) so scoped or segment HTML always reaches `handleHtml`.
3. **Path segments stay URL-safe**: `canonicalizePathname()` re-encodes decoded `%2F`, `%3F`, `%23`, and `%5C`. Callers whose router treats trailing-slash aliases differently must redirect them before cache lookup.
4. **Per-tag markers are the durable source of truth**: when `_snapshot/manifest.json` is absent, `evaluateTagState()` checks for per-tag markers via `list()` when the store supports it and falls back to per-tag reads. Snapshot compaction is an optimization and its failure does not block edge invalidation after successful per-tag writes.
5. **L2 freshness is age-aware**: `cache()` uses `x-rc-filled-at` for lifetime and `x-rc-stored-at` for invalidation. L1 backfills receive only the remaining TTL after the read.
6. **Outbound credentials bypass caching**: `cachedFetch()` skips storage and deduplication for requests with `Authorization` or `Cookie`, including when a caller overrides `keyHeaders`. See [[API_CALLS_AND_ENDPOINTS]].
7. **Private data and scoped responses are request/browser isolated**: `readDataCache(..., { scope: "private" })` uses a stable per-request memo map and propagates `cacheLife`; scoped private responses emit `Vary: Cookie`.
8. **Tag-stale R2 entries are bounded**: HTML, API, and scoped stores require `ageSec < freshSec + staleSec` even when a tag is soft-stale.
9. **Preview/staging environments partition durable keys**: non-production `cacheEnv` is appended to R2/L2 schema versions for API, data, fetch, scoped, HTML, storage, and tag-manifest keys, not only Workers Cache `ctx.props`.
10. **Prerender output paths are traversal-safe**: `.` / `..` segments in variants, routes, and frame targets encode to `~2E` / `~2E~2E` before filesystem joins.
11. **API helpers and cache headers fail closed on 5xx**: `jsonResponse`, `cachedApiResponse`, and `stampCacheHeaders` strip public cache headers and `cache-tag` on server errors; `cache()` HEAD/L2 responses preserve private headers and remaining TTL.
12. **Dynamic private `cached()` entries are readable**: policy resolvers returning `scope: "private"` read/write the same per-verified-scope key instead of missing every cache hit.
13. **Alchemy DO binding names stay distinct**: `bindingName` maps to the Alchemy `name` while `className` maps to the Durable Object export class.
14. **`cachedFetch` bounds request/response buffering**: oversized `ReadableStream` bodies are teed for the bypass fetch, and `maxResponseBytes` (default 10 MiB) aborts clone capture without buffering the full upstream response.

## ADR-15: Rendered values and personalization

Cache finished strings through the same read-through path as data. `value-policy.ts` decides identity, storage permissions and key dimensions. `data-cache.ts` owns I/O, eviction, lifetime checks, coalescing and refresh. A second fragment store would duplicate invalidation races and compete for a second isolate memory budget. Serializing JSX or a live stream would retain render state and request-bound resources.

The gateway supplies verified identity even when only the child is reusable. The same principal may reuse a nested loader. The enclosing HTTP response stays private. An epoch-independent manifest tag is derived after edge dispatch so a browser request and an SSR subframe share the same `ctx.props` key. See [[CACHE_STRATEGY]] and [example 15](../examples/15-component-cache.ts).
