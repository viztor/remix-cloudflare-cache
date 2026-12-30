---
tags: [remix-cloudflare-cache, cloudflare]
status: note
---

# Platform Interaction: Static HTML, Outbound Data APIs & Multi-Service Consumption

Modern Cloudflare architectures are rarely one isolated app. A real platform combines:

1. **Static HTML frontends** (pre-rendered marketing/docs/guides on Workers Static Assets or separate static sites) that still need live public and per-user data.
2. **Our Remix Worker calling other services** (third-party SaaS APIs, sibling Cloudflare Workers over Service Bindings or RPC, databases, and AI models).
3. **Other services consuming OUR data and UI embeds** (partner static sites, external servers/SSG builds, AI agents/MCP clients, and sibling Cloudflare Workers on the same account).

This guide shows how to connect all three without breaking cache hit rates, incurring unnecessary Worker billing, or leaking private data.

---

## 1. Static HTML Side ↔ Dynamic Data API Side

The golden rule of edge performance: **never let fast-changing or user-specific data force an immutable HTML document out of Static Assets or long-lived edge cache.**

Split the page cleanly along its volatility boundary:

| Composition Pattern | HTML Layer | Data API Layer | Why It Works |
| --- | --- | --- | --- |
| **A. Immutable Static Shell + Public Live Islands** | Tier 1 Static Assets (`env.ASSETS`, free direct assets or `PRERENDER` 7d edge) | `ApiCache` (`edge-only` `/api/search?q=...` 60s SWR; `edge-and-r2` `/badge/*.svg` 1h SWR in `api/v1/`) | UI deploys replace HTML without wiping APIs; data updates call `revalidateTag()` on APIs without re-rendering static HTML |
| **B. Public HTML Shell + Per-User Hydrated Island** | Render the public shell with credentials removed | `serveScopedApiWithStore()` (`scope: "user"`, `Cache-Control: private`) | Anonymous and signed-in visitors can share the shell. Invalidate `/api/me/saved` separately with `invalidateScope("user", uid)`. |
| **C. Dynamic ISR HTML + Shared Data API** | R2 ISR (`html/<versionId>/...`) | API (`api/v1/...`) + shared `cachedLoader()` (`data/v1/...`) | Attach the same `co:<slug>` tag to HTML, API and loader entries. One invalidation can target all three; edge and durable updates propagate independently. |
| **Private page + reusable components** | Live response, `private, no-store` | `cachedComponent` for a shared heading and a verified user badge | One response when a second round trip is undesirable. See [[CACHE_STRATEGY]] and [example 15](../examples/15-component-cache.ts). |
| **D. External Static Sites / Partner Embeds** | External Shopify / Astro / Next / factory static site | `ApiCache` + `withCorsApiCache({ origins: "*" })` + `withConditionalEtag()` | Wildcard CORS **omits `Vary: Origin`** so 10,000 partner websites share **1 cached edge object**; `ETag` + `If-None-Match` returns `304 Not Modified` (0 body bytes) |

### Critical CORS Caching Trap on Cloudflare

- **Public data APIs & embeds (`origins: "*"`)**: Emit `Access-Control-Allow-Origin: *` and **DO NOT emit `Vary: Origin`**. Adding `Vary: Origin` fragments Workers Cache and CDN caches into one copy per referring domain—and breaks `caches.default.put()` (which silently skips non-`Accept-Encoding` `Vary` headers!).
- **Credentialed / allowlisted sibling sites (`origins: ["https://partner-a.example", "https://partner-b.example"]`)**: Only reflect matched origins, emit `Vary: Origin`, and keep credentials off public caches (`scope: "user"` or `no-store`). `withCorsApiCache()` enforces both rules automatically.

---

## 2. Calling Other Services (Outbound Data API Cache Matrix)

Choose the outbound cache strategy based on **where the target service lives**, **HTTP method**, and **auth**:

| Target Service | Recommended API & Mechanism | Billing / Locality | Failure Resilience |
| --- | --- | --- | --- |
| **External Public `GET` API** (RDAP, FX rates, public feeds) | `cachedFetch({ strategy: "cf-edge", cf: { cacheTtlByStatus } })` | Zone Tiered Cache globally; **0 R2 ops** | Origin status gating (`500-599: 0`) |
| **Public read-only POST / GraphQL query** | `createCachedApiClient({ baseUrl, strategy: "tiered", life, tags })`, then `cachePost: true` on the query | Bounded L1 → Cache API → R2 `fetch/v1/` | Up to 24h by default on `5xx`, `429` and network errors |
| **Public short-lived reads** | `cachedFetch(url, { strategy: "workers-cache-api", cacheName })` | PoP-local Cache API; no durable copy | Local PoP TTL only |
| **Credentials or mutations** | `cachedFetch(url, { strategy: "no-store", dedupe: false })` | Each call reaches the service | Handle errors at the caller |
| **Sibling Cloudflare Worker — Cached HTTP Entrypoint (`cache.enabled = true`)** | `createServiceBindingClient(env.SIBLING_API, { mode: "entrypoint-cache" })` | Zero-hop in-network; target's **2-tier Workers Cache** + miss collapsing (0 ms target CPU; bills target request rate) | Target's R2 / SWR / `stale-if-error` |
| **Sibling Worker — public read via an uncached binding** | `createServiceBindingClient(env.SIBLING_API, { mode: "caller-tiered", origin: "https://catalog.internal" })` | Caller’s L1 → Cache API → R2 | Caller-side stale-if-error |
| **Sibling Cloudflare Worker — Workers RPC (`env.SIBLING.getCompany(slug)`)** | Target wraps method with `createCachedRpcMethod(...)` (or caller wraps in `cachedLoader`) | Zero-hop RPC (**bypasses Workers Cache!**); shares Layer 2 `data/v1/` | Layer 2 `stale-if-error` |
| **LLM / Embedding APIs** | `buildAiGatewayHeaders({ cacheTtlSec, cacheKey, sessionAffinity })` | AI Gateway global edge hash + Workers AI GPU prefix cache | `cf-aig-skip-cache: true` on retry |

> [!important] Service identity
> Assign each binding a distinct, stable `origin` or pass a service-specific `key` on each call. Without either, the client bypasses caller-side caching. A custom key must also cover the path, query and body. See [[API_CALLS_AND_ENDPOINTS]] for variants and POST limits.

---

## 3. How Other Services Can Consume OUR Services

When your Remix Worker acts as a **platform data provider** (serving sibling Workers, partner sites, CI builds, and AI/MCP agents), expose **four clean consumption tiers** matching each consumer's trust boundary and latency/cost profile:

| Consumer | How They Connect | Recommended Caching Contract on Our Side | Invalidation Path |
| --- | --- | --- | --- |
| **1. External Browsers & Static Sites** (widgets, SVG badges, public search) | Public HTTPS (`GET /badge/:slug.svg`, `GET /api/v1/public/...`) | `ApiCache` (`cache.enabled = true` + R2 `api/v1/`) + `withCorsApiCache({ origins: "*" })` + `withConditionalEtag()` (`304`) | Automatic via `revalidateTag("co:<slug>")` |
| **2. External Partner Backends, SSG Builds & AI/MCP Clients** | Public HTTPS + `Authorization: Bearer <partner_key>` or API Key | Verify key in `default` gateway → `serveScopedApiWithStore({ scope: "tenant", storage: "scoped-r2" })` (HMAC-hashed `scoped/v1/tenant-<hmac>/...`, `Cache-Control: private`, `ETag`/`304`) | `invalidateScope("tenant", partnerId)` + outbound HMAC-signed webhook via `notifyDownstreamRevalidation()` |
| **3. Sibling Cloudflare Workers (Same Account)** | **(a) Service Binding HTTP** to our `ApiCache` or `PartnerApi` `WorkerEntrypoint` (`props: { caller, tier }`) **OR (b) Workers RPC** (`DataRpc` entrypoint) | **(a)** 2-tier Workers Cache partitioned automatically by `ctx.props` + miss collapsing + R2 `api/v1/`<br>**(b)** `createCachedRpcMethod()` backed by shared Layer 2 `data/v1/` + D1 `openD1ReadSession(db, { mode: "read-replica" })` | Atomic local `revalidateTag()` + zero-hop Service Binding push via `notifyDownstreamRevalidation()` |
| **4. Ultra-High-QPS Read-Only Sibling Consumers (Zero-Compute Data Plane)** | Direct read-only Cloudflare binding to shared storage (**no HTTP hop to our Worker!**) | - **KV Instant (`mode: "instant"`)**: tiny global routing tables, kill-switches, status flags (sub-2ms p99)<br>- **R2 Custom Domain + Smart Tiered Cache**: exported Parquet/JSON datasets (zero egress)<br>- **D1 Read Replicas (`withSession("first-unconstrained")`)**: direct regional SQLite reads ($0 extra) | Producer Worker is the single writer; readers observe updates within ~250ms (KV Instant), D1 async lag, or Zone Purge (R2 CDN) |

### Configuring a Sibling Worker to Call Our Cached `ApiCache` Entrypoint

```ts
// In sibling Worker (`cloudflare.config.ts` or `alchemy.run.ts`):
// Bind directly to Producer's cached `EdgeCache` entrypoint with caller `props`:
//   CATALOG_API: bindings.worker({
//     worker: "catalog-web",
//     exportName: "EdgeCache",
//     props: { locale: "en" },
//   })

import { createServiceBindingClient } from "remix-cloudflare-cache/cloudflare";

export function createCatalogClient(env: SiblingEnv) {
  return createServiceBindingClient(env.CATALOG_API, {
    origin: "https://catalog.internal",
    // Uses Producer's 2-tier Workers Cache + miss collapsing directly!
    mode: "entrypoint-cache",
    headers: { "x-caller-service": "storefront" },
  });
}
```

### Exposing a Cached Workers RPC Entrypoint on Our Side

Because custom RPC methods **bypass Workers Cache (`cache.enabled`)**, wrap each exported RPC method with `createCachedRpcMethod()` so sibling Workers get the same L1 → L2 → R2 `data/v1/` speed and `revalidateTag()` consistency:

```ts
import { WorkerEntrypoint } from "cloudflare:workers";
import { createCachedRpcMethod } from "remix-cloudflare-cache/cloudflare";

export class DataRpc extends WorkerEntrypoint<Cloudflare.Env> {
  getCompany = createCachedRpcMethod(
    {
      name: "company-summary",
      key: (slug: string) => slug.toLowerCase(),
      life: "hours",
      tags: (slug: string) => ["co", `co:${slug.toLowerCase()}`],
      getBindings: () => ({
        r2: this.env.CACHE_BUCKET,
        execCtx: this.ctx,
        config: { namespace: "catalog" },
      }),
    },
    async (slug: string) => loadCompanyFromD1Replica(this.env, slug)
  );
}
```

---

## 4. Cross-Service Invalidation Topology

When a mutation lands on the producer service, one unified flow keeps **every** local and downstream cache consistent:

```mermaid
flowchart LR
    Mut["Mutation (POST /app/products/acme)"] --> Local["revalidateTag('product:acme', { mode: 'purge' })"]
    Local --> R2Tag["R2 tags/v1/product%3Aacme.json (O(1) marker)"]
    Local --> EdgeCache["EdgeCache Workers Cache (1 batched purge)"]
    R2Tag -. "Auto-invalidates on next read" .-> Shared["Layer 2 data/v1/ + DataRpc + Tier 2 R2 HTML + R2 api/v1/"]

    Mut --> Relay["notifyDownstreamRevalidation(targets, 'product:acme')"]
    Relay -- "Zero-hop Service Binding + HMAC" --> Sib["Sibling Worker (/internal/revalidate -> revalidateTag)"]
    Relay -- "HTTPS Webhook + X-Remix-Cache-Signature (HMAC-SHA-256 + 5m replay window)" --> Ext["External Partner Site (verifyRevalidationWebhook -> purge)"]
```

### Receiving Verified Webhooks in Any Downstream Service

```ts
import {
  jsonResponse,
  revalidateTag,
  verifyRevalidationWebhook,
} from "remix-cloudflare-cache";

export async function handleInboundRevalidation(request: Request, env: Env) {
  const verified = await verifyRevalidationWebhook(
    request,
    env.REVALIDATE_SECRET
  );
  if (!verified.ok) {
    return jsonResponse(
      { error: verified.reason },
      { status: 401, noStore: true }
    );
  }
  await revalidateTag(verified.payload.tags, { mode: verified.payload.mode });
  return jsonResponse(
    { revalidated: verified.payload.tags },
    { noStore: true }
  );
}
```

See [07-platform-interaction-mesh.ts](../examples/07-platform-interaction-mesh.ts) for a complete runnable end-to-end simulation of this entire mesh.
