---
tags: [remix-cloudflare-cache, cloudflare]
status: note
---

# Cloudflare Workers Caching Deep Dive: All 11 Mechanisms Across 4 Architectural Layers

> [!info] These four groups classify Cloudflare services. For the library's request path, rendered components, data tiers and scope rules see [[CACHE_STRATEGY]]. See [[STATIC_DELIVERY_AND_COST]] for counted requests.

Cloudflare Workers does not have "one cache." It provides **11 distinct caching and read-acceleration mechanisms** spanning four architectural layers:

1. **Layer I — Edge HTTP Caches** (Workers Cache, Runtime Cache API, `fetch()` Subrequest Cache, Static Assets)
2. **Layer II — Isolate & Key-Value State** (Isolate In-Memory LRU, Workers KV Classic, Workers KV Instant, Durable Objects)
3. **Layer III — Database & Object Storage Caches** (Hyperdrive Query Cache, D1 Read Replicas, R2 + Smart Tiered Cache)
4. **Layer IV — AI Inference Caches** (AI Gateway Response Cache & Workers AI GPU Prompt-Prefix Cache)

Historically, Workers always executed _before_ Cloudflare's cache. With **Workers Cache (`cache.enabled = true`)** alongside **Workers KV Instant** and **D1 Read Replicas**, you now explicitly choose whether Cloudflare serves cached HTTP responses **before invoking your Worker** (0 ms CPU, 2-tier global cache with miss collapsing) or whether your Worker executes first and orchestrates fine-grained data, per-user, database, or AI caching in code.

---

## 1. Master 11-Mechanism Comparison Matrix

| # | Cache Mechanism | Architectural Layer | Scope & Replication | Latency / TTL Window | Invalidation & Consistency | Best Fit & Primary Gotcha | `remix-cloudflare-cache` Helper |
| --- | --- | --- | --- | --- | --- | --- | --- |
| **1** | **Workers Cache** (`cache.enabled`) | Edge HTTP | Worker-owned, global **2-tier** cache (eyeball PoP + upper tier); collapses concurrent misses (incl. streams) | ~1–10 ms; RFC 9111 `Cloudflare-CDN-Cache-Control` > `CDN-Cache-Control` > `Cache-Control` | Eventual; `ctx.cache.purge()` / `ctx.cache.invalidate()` by tags/prefix/all (**Zone Purge has no effect**; Free-tier 5 req/min burst 25 purge cap on all plans) | SSR HTML & public GET APIs. **0 ms CPU on HIT**, ignores `Host` (keyed by entrypoint + path/query + version + `ctx.props`), and **enabling at top-level bills standard Worker request rates on static assets too** — keep `default` uncached and enable on named entrypoints (`PageCache`, `ApiCache`). | `createCloudflareRemixGateway`, `serveHtmlWithStore`, `serveApiWithStore`, `revalidateTag` |
| **2** | **Cache API** (`caches.default` / `caches.open`) | Edge HTTP | **Single data center (PoP-local)**; ephemeral; no Tiered Cache or request collapsing | ~1–5 ms local; `Cache-Control` only (ignores `CDN-Cache-Control`) | `cache.delete()` is local PoP only; zone tag purge for `caches.default` | Custom synthetic GET keys, hashed `POST`s, auth-validated APIs, L2 in front of R2. Worker still boots; shares subrequest quota (50 Free / 1,000 Paid); 512 MB cap; **`*.workers.dev` is a no-op**; **silently skips `Vary` other than `Accept-Encoding`**; throws on `206` & `Vary: *`; skips `Set-Cookie`; strips `Cache-Tag` on `match()`. | `createWorkersCacheApiStore`, `sanitizeForWorkersCacheApi`, `cachedFetch({ strategy: "workers-cache-api" })` |
| **3** | **`fetch()` Subrequest Cache** (`cf` options) | Edge HTTP | Zone CDN global **Tiered Cache** | ~5–20 ms; `cf.cacheTtl` / `cf.cacheTtlByStatus` | Zone Purge API (URL, prefix, host, or Enterprise `Cache-Tag`) | Slow third-party/upstream **public GET** APIs. Automatically bypasses on `Authorization` or `POST`; `cacheTtlByStatus` requires `cacheEverything: true`; **custom `cf.cacheKey` requires Enterprise**. | `cachedFetch({ strategy: "cf-edge" })` |
| **4** | **Static Assets Cache** (`[assets]` + `_headers`) | Edge HTTP | Global Cloudflare CDN edge | Edge HIT + browser TTL via `public/_headers` | Automatic per-deploy `ETag` hash invalidation | Direct files and exact `200` rewrites are free with Worker-level caching off. An `env.ASSETS.fetch()` from the gateway costs the gateway invocation and can inherit internal file headers. | `serveStaticAsset`, `generateStaticHeadersFile`, `prerenderStaticRoutes` |
| **5** | **Isolate In-Memory** (Bounded LRU `Map`) | Isolate & KV | Single V8 isolate (**128 MB RAM ceiling**) | Sub-millisecond (~0 ms); ephemeral | Cleared on cold start, eviction, or deploy; zero cross-PoP sync | L1 micro-cache (5–30s) for JWKS keys, compiled schemas, hot config. **Must be size-bounded**; **never use module globals for instance state in Durable Objects**. | `createIsolateLruCache`, `requestCache` (per-request) |
| **6a** | **Workers KV (Classic)** | Isolate & KV | Central store + PoP read cache | ~1–5 ms hot, 30–100+ ms cold; **min `cacheTtl: 30`s** (default 60s) | Eventual (~60s global); max 1 write/sec per key | Large cached payloads (up to **25 MiB**), routing tables, API snapshots. Cold-read latency penalty in uncached PoPs. | `createKvTieredCache({ mode: "classic" })` |
| **6b** | **Workers KV Instant** (`mode: "instant"`, Beta) | Isolate & KV | Active push to **300+ PoPs** (Quicksilver) | **Sub-2 ms p99** (microsecond p95); zero cold reads | **~250 ms** global propagation; max 1 write/sec per namespace | Feature flags, auth/routing rules, tenant domain maps, kill-switches. **1 MB namespace cap (10k keys, no metadata)**; `$0.10`/write & `$100`/MB/mo (`$0.20`/M reads). | `createKvTieredCache({ mode: "instant" })` |
| **7** | **Durable Objects** (`this.*` + SQLite cache) | Isolate & KV | Single active global instance per ID | ~0 ms in-RAM inside DO (+ network hop to DO) | **Strongly consistent**; instant in-object mutation | Mutable per-tenant/room state, credit balances, rate limits, stampede coordination. SQLite `ctx.storage` includes an automatic in-memory read cache. Keep state on `this.*`, never module globals. | Architectural (pair with `requestCache` / R2 archives) |
| **8** | **Hyperdrive Query Cache** | DB & Storage | Edge SQL cache + regional connection pool | Default `60s` `max_age` + `15s` SWR (max 1 hr) | TTL expiry only (no per-row SQL purge) | Postgres/MySQL read-heavy catalogs & dashboards. **Bind two configs**: `DB_CACHED` for reads, `DB_FRESH` (`--caching-disabled`) for auth/billing/read-after-write. Strip `NOW()`/`RANDOM()` **even from SQL comments**. | Architectural (dual binding pattern) |
| **9** | **D1 Read Replicas** (`withSession`) | DB & Storage | Global regional SQLite replicas | Local regional read (**~2–15 ms**) at **`$0` extra cost** | Async replication; **causal consistency via Session bookmarks** (`x-d1-bookmark`) | Global low-latency SQLite reads (SSR, autocomplete, profiles). **Must call `env.DB.withSession(...)`** — calling `env.DB.prepare(...)` directly still routes to primary! | `openD1ReadSession`, `withD1BookmarkHeader` |
| **10** | **R2 + Smart Tiered Cache** (and R2 backing store) | DB & Storage | Custom Domain + Smart Tiered Cache (public) OR global R2 read from Worker (`remix-cloudflare-cache`) | CDN edge HIT (up to 512 MB/file; 5 GB Ent.) or ~15–60 ms R2 Worker read | Zone Purge (public Custom Domain) OR O(1) R2 `tags/v1/` manifest (`remix-cloudflare-cache`) | Zero-egress blobs, Parquet/JSON artifacts, and durable backing store (`html/<ver>/`, `api/v1/`, `data/v1/`, `fetch/v1/`, `scoped/v1/`). **`r2.dev` URLs never cache**; HTML/JSON on Custom Domains require a Cache Rule. | `serveHtmlWithStore`, `serveApiWithStore`, `serveScopedApiWithStore`, `cachedLoader`, `cachedFetch` |
| **11** | **AI Gateway & Workers AI Cache** | AI Inference | Global edge response hash (AI Gateway) + GPU prompt-prefix cache (Workers AI) | `cf-aig-cache-ttl` / `cf-aig-cache-key`; prefill token reuse | Per-request `cf-aig-skip-cache: true` bypass | Cutting LLM latency and token spend. Exact body match (or normalized `cf-aig-cache-key`) for AI Gateway; **identically ordered static system prompt + tools + `x-session-affinity`** for Workers AI prefix caching. | `buildAiGatewayHeaders`, `readAiGatewayCacheStatus` |

---

## 2. Critical Runtime Rules & Gotchas by Layer

### Layer I — Edge HTTP Caches

#### 1. Workers Cache (`cache.enabled`) vs Static Asset Billing & Custom Domains

> [!important] Count the gateway and the cached call separately
> A named cached `ctx.exports` call counts even on a hit. For immutable snapshots, `edgeCache: false` on the rule saves that call. For invariant documents, a static `200` rewrite can avoid both calls. See [[STATIC_DELIVERY_AND_COST]].

- **Why Zone Cache Rules don't cache Custom Domain Workers**: On a Workers Custom Domain (`www.example.com`), the Worker _is_ the origin—Zone Cache Rules with `respect_origin` only annotate upstream origin fetches (Worker **Routes** in front of a traditional server) and never cache responses synthesized by a Custom Domain Worker. Use **Workers Cache** instead.
- **Zero CPU + Request Collapsing**: On a Workers Cache HIT, Cloudflare serves directly from its 2-tier cache (eyeball PoP + consolidated upper tier) with **0 ms Worker CPU** and collapses concurrent misses (including streaming responses) so bursts run your Worker once per PoP.
- **THE STATIC ASSETS BILLING TRAP**: Turning on top-level `cache: { enabled: true }` on the whole Worker causes Cloudflare to bill standard Worker request rates on **every incoming request—including static assets and worker-to-worker service binding calls that would otherwise be free**!
  - **Best practice (`remix-cloudflare-cache` default)**: Keep top-level `cache: { enabled: false }` (so direct static assets stay **free & unlimited**) and enable `cache: { enabled: true }` strictly on named `WorkerEntrypoint` classes (`PageCache` for HTML, `ApiCache` for public JSON/SVG/XML), keeping `default` uncached as a thin gateway!
- **Host-less Cache Key & Multi-Tenancy**: Workers Cache keys by `(entrypoint, path, query [exact param order!], Worker version [unless cross_version_cache: true], ctx.props, X-Forwarded-Host)` — **it ignores `Host`**. Always fold surface/brand/locale into `{ props }` + canonical `cf: { cacheKey }`.
- **Purge Scope & Rate Limits**: Zone purges **never** touch Workers Cache. Only `ctx.cache.purge()` / `ctx.cache.invalidate()` on that exact entrypoint work, and Cloudflare applies Free-tier limits across **all plans**: **5 req/min (burst 25), up to 100 tags/req** account-wide. `remix-cloudflare-cache`'s `revalidateTag()` writes O(1) R2 `tags/v1/` markers first and batches up to 100 tags into 1 call per entrypoint so rate-limit spikes never break mutations.

#### 2. Header Precedence & The `s-maxage` + `stale-while-revalidate` Conflict

Cloudflare evaluates HTTP cache headers in strict hierarchy:

```text
Cloudflare-CDN-Cache-Control  >  CDN-Cache-Control  >  Cache-Control
```

- `Cloudflare-CDN-Cache-Control`: Highest precedence; **consumed by Cloudflare and stripped downstream**.
- `CDN-Cache-Control`: Second precedence; **honoured by Cloudflare AND forwarded downstream**.
- `Cache-Control`: Evaluated last by Cloudflare; controls the browser cache.
- **Never combine `s-maxage` with `stale-while-revalidate` on Cloudflare**: `s-maxage` implies `proxy-revalidate`, disabling SWR (`EXPIRED` instead of `UPDATING`). Always use `max-age` inside `CDN-Cache-Control` / `Cloudflare-CDN-Cache-Control` (enforced by `buildCloudflareCacheHeaders()`).

#### 3. Runtime Cache API (`caches.default` & `caches.open`) Traps

- Strictly **PoP-local** (no Tiered Cache, no global replication, no request collapsing) and **no-op on `*.workers.dev`** (requires Custom Domain or zone route).
- **`Vary` silent-skip trap**: `caches.default.put()` silently skips storing responses with any `Vary` header **other than `Accept-Encoding`**, throws on `Vary: *` and `206 Partial Content`, ignores `Set-Cookie` unless stripped, reads `Cache-Control` (not `CDN-Cache-Control`), and strips `Cache-Tag` on `cache.match()`.
- `createWorkersCacheApiStore()` requires the caller to include variant values in the logical key and declare those fields in `keyHeaders`. It rejects unkeyed `Vary` fields except `Accept-Encoding`. `sanitizeForWorkersCacheApi()` alone only rewrites headers; it cannot determine whether a response is safe to share.
- `cachedFetch` builds the key from the method, URL, selected headers and body. It bypasses credentialed requests. Only opt a read-only POST into caching with `cachePost: true`. Durable route stores and the scoped Cache API store check a fingerprint of the original `Vary` fields. Give common variants separate keys to avoid replacing each other. See [[API_CALLS_AND_ENDPOINTS]].

#### 4. Static Assets (`[assets]` + `public/_headers`)

- Direct assets (not matched by `run_worker_first` and without top-level `cache.enabled = true`) are **free and unlimited** with automatic `ETag` invalidation on every deploy.
- Add `public/_headers` via `generateStaticHeadersFile()` so fingerprinted `/assets/*` bundles get `Cache-Control: public, max-age=31556952, immutable` while unhashed `/client/app.js` stays `max-age=0, must-revalidate` + edge SWR.
- Targeted `run_worker_first: ["/__prerender/*"]` shields private build-time HTML snapshots (external requests → `404`), and because Cloudflare **ignores `_headers` on Worker-gated `env.ASSETS.fetch()`**, `serveStaticAsset()` / `serveHtmlWithStore()` stamps explicit headers in code.

---

### Layer II — Isolate Memory, Workers KV / KV Instant & Durable Objects

#### 5. Bounded Isolate L1 Memory (`createIsolateLruCache`)

- Module-level maps survive warm invocations on one isolate (0 ms, `$0`), but Cloudflare enforces a hard **128 MB RAM limit** per isolate.
- Always cap map size (`createIsolateLruCache({ maxEntries: 500, defaultTtlMs: 10_000 })`); `remix-cloudflare-cache` also bounds its internal L1 maps (`data-cache.ts`, `fetch-cache.ts`, `tag-manifest.ts`) via `config.maxIsolateEntries`.
- **Durable Object warning**: Multiple DO instances can share one Worker isolate — **never** store per-DO instance state in module-level variables; always attach it to `this.*` inside the DO class.

#### 6a & 6b. Workers KV Classic vs Workers KV Instant (`createKvTieredCache`)

- **Classic KV**: Best for values up to **25 MiB** (routing tables, large snapshots). Pass `cacheTtl >= 30`s (default 60s) to cache at PoPs; expect 30–100+ ms cold reads in uncached PoPs and ~60s eventual consistency.
- **KV Instant (`mode: "instant"`, Private Beta)**: Pushes writes proactively via Quicksilver to 300+ PoPs in ~250 ms with **sub-2 ms p99 reads** and zero cold-read penalty. Strictly reserve for compact global control-plane data (feature flags, kill-switches, tenant hostname maps) due to the **1 MB namespace cap (10,000 keys, no metadata)** and write/storage pricing (`$0.10`/write, `$100`/MB/mo, `$0.20`/M reads). `createKvTieredCache({ mode: "instant" })` enforces a size guardrail (`maxInstantValueBytes`) so oversized payloads cannot blow the 1 MB budget.

#### 7. Durable Objects (`this.*` + SQLite Storage Cache)

- Use a SQLite-backed Durable Object whenever eventual consistency or stampedes are unacceptable (live collaboration, credit balances, rate limiters, per-tenant locks).
- `this.ctx.storage` maintains an automatic in-memory read cache beside SQLite, and `this.*` keeps deserialized hot state in RAM with single-threaded strong consistency.

---

### Layer III — Database & Object Storage Caches

#### 8. Hyperdrive Dual-Binding Pattern (Postgres / MySQL)

- Always declare **two** Hyperdrive bindings pointing to the same database:
  - `env.DB_CACHED` (default `60s` `max_age` + `15s` SWR, up to `3600s`) for public reads, catalogs, and dashboards. **Gotcha:** strip volatile SQL functions like `NOW()` or `RANDOM()` — **even inside SQL comments** — or Hyperdrive's query parser marks the query uncacheable!
  - `env.DB_FRESH` (`--caching-disabled`) for auth, permissions, billing, and read-after-write queries.

#### 9. D1 Global Read Replicas (`openD1ReadSession` & `withD1BookmarkHeader`)

- Enabling Read Replication on D1 creates global regional SQLite replicas at **`$0` extra cost**, cutting read latency to ~2–15 ms.
- **Critical gotcha**: Calling `env.DB.prepare(...)` directly **still hits the primary database**! You MUST call `env.DB.withSession(...)`:
  - Public SSR / search / autocomplete: `openD1ReadSession(env.DB, { mode: "read-replica" })` → `withSession("first-unconstrained")`.
  - Authenticated read-your-own-writes: `openD1ReadSession(env.DB, { mode: "read-your-writes", request })` + `withD1BookmarkHeader(response, session)` to pass `x-d1-bookmark` round-trip.
  - Strong primary reads (auth/billing): `openD1ReadSession(env.DB, { mode: "primary" })` → `withSession("first-primary")`.

#### 10. R2 + Smart Tiered Cache & Durable `remix-cloudflare-cache` Backing Store

- **Public R2 downloads**: Attach a **Custom Domain** (`r2.dev` disables caching), enable **Smart Tiered Cache**, and add a Zone Cache Rule if serving JSON or HTML (Cloudflare CDN skips HTML/JSON by default).
- **Worker-orchestrated durable cache (`remix-cloudflare-cache`)**: One R2 bucket cleanly partitions six prefixes with a 30-day lifecycle rule:
  - `html/<versionId>/...` — Layer 3 Tier 2 ISR HTML (auto-reset on UI deploy)
  - `api/<apiVersion>/...` — Layer 4 Public API (`/badge/*.svg`, `/sitemap.xml`, `/robots.txt`, **survives UI deploys**)
  - `scoped/<apiVersion>/<hmacScope>/...` — Per-user / per-tenant / per-segment private APIs (`Cache-Control: private`)
  - `data/<dataVersion>/...` — Layer 2 lossless typed JS data (`Map`, `Set`, `Date`)
  - `fetch/<apiVersion>/...` — Outbound API call cache with 24h `stale-if-error` on 5xx & 429
  - `tags/<tagVersion>/...` — O(1) tag invalidation markers

---

### Layer IV — AI Inference Caches

#### 11. AI Gateway Response Cache & Workers AI Prompt-Prefix Cache (`buildAiGatewayHeaders`)

- **AI Gateway (OpenAI, Anthropic, Gemini, OSS providers)**: Pass `cf-aig-cache-ttl` (seconds), `cf-aig-cache-key` (deterministic hash overriding exact-body matching so volatile request IDs don't bust cache), `cf-aig-skip-cache: true` on user retry, and up to **5 keys** in `cf-aig-metadata`. Inspect `cf-aig-cache-status` (`HIT` / `MISS` / `BYPASS`) via `readAiGatewayCacheStatus()`.
- **Workers AI GPU Prompt-Prefix Caching**: Keep static system prompts and JSON tool schemas **identically ordered at the very start of `messages`** (never inject dynamic timestamps at the top!) and pass `x-session-affinity: <sessionId>` so multi-turn agent calls hit the same GPU instance's cached prefill tokens.

---

## 3. End-to-End Request Lifecycles

```mermaid
flowchart TD
    Req["Incoming Request"] --> DirectAsset{"Static file NOT in runWorkerFirst (and top-level cache:false)?"}
    DirectAsset -- Yes --> EdgeAsset["Direct Static Assets Edge (FREE, 0 CPU, public/_headers)"]
    DirectAsset -- No --> GW["default Gateway Worker (cache: false)"]

    GW --> Shield{"/__prerender/*?"}
    Shield -- Yes --> E404["404 private, no-store"]
    Shield -- No --> Rules["defineCacheRules().evaluate()"]

    Rules -- "private / user / tenant / segment" --> Priv["handlePrivate inside runWithCacheContext()"]
    Priv --> Scoped{"Scoped API rule?"}
    Scoped -- Yes --> ScopedStore["serveScopedApiWithStore(): HMAC key -> PoP Cache API or R2 scoped/v1/ (Cache-Control: private)"]
    Scoped -- No --> App["Remix Router + D1 read-your-writes / DO / DB_FRESH"]
    App -. "POST mutation" .-> Rev["revalidateTag() / invalidateScope()"]

    Rules -- "html (public)" --> Cat["PageCache Entrypoint (Workers Cache 2-tier, 0ms CPU HIT)"]
    Cat -- "Miss" --> T1{"Tier 1: env.ASSETS /__prerender/*?"}
    T1 -- Hit --> OutHTML["HTML Response"]
    T1 -- Miss --> T2{"Tier 2: R2 html/<ver>/* + Tag Check?"}
    T2 -- "Fresh / SWR" --> OutHTML
    T2 -- "Miss / Expired" --> SSR["Remix SSR + requestCache + cachedLoader + D1 withSession('first-unconstrained')"]
    SSR --> OutHTML

    Rules -- "api (public)" --> Api["ApiCache Entrypoint (Workers Cache 2-tier, lean publicApiRouter)"]
    Api -- "Miss" --> ApiMode{"edge-only vs edge-and-r2"}
    ApiMode -- "edge-only" --> RunAPI["publicApiRouter (0 R2 writes)"]
    ApiMode -- "edge-and-r2" --> R2API["R2 api/v1/* (survives UI deploys) -> publicApiRouter"]
```

---

## 4. Four Recommended Production Stacks

1. **Public SSR Sites, Directories, Docs & Calculators**:
   - Top-level `cache: { enabled: false }` (keeps static assets **free**) + named `PageCache` (`cache: { enabled: true }`) backed by Tier 1 `env.ASSETS` (`/__prerender/*`) + Tier 2 R2 `html/<ver>/` + `cachedLoader()` + D1 `openD1ReadSession(db, { mode: "read-replica" })` (or Hyperdrive `DB_CACHED`).
2. **Multi-Tenant API & Auth Middleware**:
   - `createKvTieredCache({ mode: "classic" | "instant" })` (10s bounded isolate LRU → KV/KV Instant) for tenant routing & flags; `ApiCache` for stateless public endpoints (`/api/search`, `/badge/*.svg`, `/sitemap.xml`); `serveScopedApiWithStore()` (HMAC-hashed `scoped/v1/` + `Cache-Control: private` + `invalidateScope()`) for authenticated per-user/per-tenant APIs.
3. **External API Aggregators (RDAP, Registries, Pricing Feeds, CMS)**:
   - Use `cf-edge` for public GETs or `tiered` for rate-limited public queries. Read-only POST caching requires `cachePost: true`. Credentialed requests bypass the cache. See [[API_CALLS_AND_ENDPOINTS]].
4. **Real-Time & Agentic Workspaces**:
   - SQLite Durable Objects (`this.*` + `ctx.storage`) for strongly consistent conversation state, tool locks, and rate limits; R2 for cold archives; `buildAiGatewayHeaders()` for AI Gateway response caching + Workers AI `x-session-affinity` prompt-prefix caching.
