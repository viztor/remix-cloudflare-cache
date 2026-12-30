---
tags: [remix-cloudflare-cache, guide]
status: note
---

# Dynamic Page Keying & Per-User Cache Rules

Caching static paths like `/about` is trivial. Production caching breaks on **dynamic URLs** (`/co/:slug`, `/zh/co/星光书店`, `/co?place=China&page=1&fbclid=abc`) and **authenticated per-user / per-tenant APIs** (`/api/me/saved`, `/api/org/:org/metrics`).

This guide explains how `remix-cloudflare-cache` solves both cleanly with [keying.ts](../src/keying.ts) and [rules.ts](../src/rules.ts).

---

## 1. Dynamic Page Name Keying Architecture

A cache key must uniquely identify **one logical representation** while collapsing semantically identical URL noise so bots, Unicode encodings, and query ordering cannot fragment your edge cache or bloat R2.

### Multi-Dimension Key Grammar

Every key built by `buildDeterministicCacheKey()` encodes five explicit dimensions:

```text
<generation>:<variant...>:<scope>:<canonicalPath>?<canonicalQuery>
```

| Dimension | Example | Why It Must Be Explicit |
| --- | --- | --- |
| `generation` | `v4` (HTML) / `api-v1` (API) | Lets HTML shell changes bust HTML keys without touching API keys |
| `variant` | `web:en`, `web:zh`, `app:en` | Cloudflare Workers Cache **ignores `Host`**; surface/brand/locale must be folded into the key |
| `scope` | omitted (`public`), `user-<hmac24>`, `tenant-<hmac24>` | Strictly isolates authenticated user/tenant caches without exposing raw IDs |
| `canonicalPath` | `/products/星光`, `/zh/products/acme`, `/badge/acme.svg` | NFC-normalized, single-decoded, slash-collapsed path preserving explicit locale prefixes |
| `canonicalQuery` | `category=books&place=china` | Allowlisted, lowercased, default-stripped, alphabetically sorted query parameters |

### Solving the 5 Dynamic Keying Pitfalls

1. **Unicode / CJK & Percent-Encoding Collisions (`canonicalizePathname`)**:
   - `/co/星光书店`, `/co/%E6%98%9F%E5%85%89%E4%B9%A6%E5%BA%97`, and `/co/星光书店/` all decode once, normalize to Unicode **NFC**, collapse duplicate slashes, resolve `.`/`..` traversal segments, and strip trailing slashes—mapping to **one single cache entry**.
   - Encoded delimiters inside a segment stay escaped so they cannot split a cache URL: `%2F`, `%3F`, `%23`, and `%5C` are re-encoded as `/co/a%2Fb`, `a%3Fb`, `a%23b`, and `a%5Cb` respectively.
   - **Trailing-slash caveat:** canonicalizing `/co/acme/` to `/co/acme` is only safe when your router treats both as the same resource. If your router returns `404` for the trailing-slash alias, redirect non-root trailing slashes (`308`) in `earlyResponse` before the cache runs, or the cached `404` can poison the canonical URL.

2. **Parameterized Route Matching (`matchRoutePattern`)**:
   - Supports static routes (`/`), dynamic segments (`/co/:slug`), suffixed segments (`/badge/:slug.svg`), and catch-all wildcards (`/places/*regionPath`).
   - Combined with `stripLocalePrefix`, **one rule** for `/products/:slug` matches both `/products/acme` and `/zh/products/acme`, extracts `{ slug: "acme" }`, keeps distinct HTML cache keys (`.../en:/products/acme` vs `.../zh:/zh/products/acme`), and automatically tags **both** with `product:acme`!

3. **Query Governance & Anti-Bot Cache-Busting (`QueryKeyPolicy`)**:
   - **`"ignore"`** (profiles `/co/:slug`, guides `/guides/*`, marketing): Drops all query parameters from the cache key so `?fbclid=1`, `?ref=x`, and `?random_bot=999` all hit the same entry.
   - **`{ mode: "allowlist", allow, lowercase, defaults }`** (directories `/co?place=china&category=books&page=2`):
     - Drops all unknown parameters and tracking parameters (`utm_*`, `gclid`, `fbclid`, `msclkid`, `mc_*`, `ref`, `_ga`).
     - Strips default values (`page=1`, `sort=relevance`) so `/co?page=1` shares the key with `/co`.
     - Lowercases enum params and sorts keys alphabetically so `?place=China&category=Books` and `?category=books&place=china` produce the exact same key.
   - **`{ mode: "all", lowercase, drop }`** (`/api/search?q=cotton`): Keeps all non-tracking params sorted and case-normalized.
   - **Redirect Loop Safety**: If your app redirects `/co?place=China` → `301 /co?place=china`, run the 301 canonical redirect in `earlyResponse` (or keep exact query casing on redirect-emitting routes) so a cached `301` never shares a key with the `200` target.

4. **Bounded Overflow Keys (`boundCacheKeyLength`)**:
   - Long CJK slugs or multi-facet filter URLs can easily exceed 256 bytes after URL encoding.
   - Instead of returning `null` (which silently bypasses R2!), `boundCacheKeyLength()`, `buildR2HtmlKey()`, `buildR2ApiKey()`, and `buildR2ScopedKey()` keep a readable UTF-8 prefix plus a deterministic 16-hex-char SHA-256 suffix (`...~h:<sha256_16>`), guaranteeing bounded length with zero collisions.

5. **Static Assets `%` → `~` Encoding (`buildPrerenderAssetPath`)**:
   - For Tier 1 pre-built static HTML snapshots in `env.ASSETS`, Cloudflare Static Assets URL-decodes `%20` before looking up files on disk. `buildPrerenderAssetPath()` encodes `%` as `~` (`buyer%20job` → `buyer~20job.html`) so both raw spaces and `%20` resolve identically.

---

## 2. Declarative Cache Rules (`defineCacheRules`)

Instead of scattering `if (path.startsWith(...))` checks across gateway, cache-key, policy, and tag helpers, declare one ordered rule table (first match wins):

```ts
import { defineCacheRules } from "remix-cloudflare-cache";

export const rules = defineCacheRules<Env, Props>(
  [
    {
      name: "api-search",
      match: "/api/search",
      kind: "api",
      storage: "edge-only",
      scope: "public-ignore-auth",
      query: { mode: "allowlist", allow: ["q", "locale"], lowercase: true },
      policy: {
        freshSec: 60,
        staleSec: 300,
        staleIfErrorSec: 0,
        browser: "public, max-age=60, stale-while-revalidate=300",
      },
      tags: ["api:search"],
    },
    {
      name: "api-badge",
      match: "/badge/:slug.svg",
      kind: "api",
      storage: "edge-and-r2",
      scope: "public-ignore-auth",
      lowercaseParams: true,
      query: { mode: "allowlist", allow: ["format", "lang"], lowercase: true },
      life: "hours",
      tags: ({ params }) => ["badge", `co:${params.slug}`],
      vary: ["Accept-Language"],
    },
    {
      name: "html-company",
      match: "/co/:slug",
      kind: "html",
      storage: "r2",
      scope: "public",
      lowercaseParams: true,
      query: "ignore",
      life: "hours",
      tags: ({ params }) => ["co", `co:${params.slug}`],
    },
  ],
  {
    htmlGeneration: "v4",
    apiGeneration: "api-v1",
    variantFromProps: (p) => [p.surface, p.locale],
    stripLocalePrefix: (path) =>
      path === "/zh" ? "/" : path.startsWith("/zh/") ? path.slice(3) : path,
    scopeHashSecret: (env) => env.SESSION_SECRET,
    baseTags: ["myapp"],
  }
);
```

See [01-cloudflare-worker-full.ts](../examples/01-cloudflare-worker-full.ts) and [02-dynamic-pages-and-rules.ts](../examples/02-dynamic-pages-and-rules.ts) for full runnable implementations.

---

## 3. Caching APIs Per User, Per Tenant, or Per Segment

`defineCacheRules` supports **six explicit scopes**:

| `scope` | Who Shares an Entry? | Named Workers Cache? | Browser `Cache-Control` | Best For |
| --- | --- | --- | --- | --- |
| `"public"` | Anonymous visitors only (auth/cookies bypass to `"private"`) | Yes (`PageCache` / `ApiCache`) | Public / `max-age=0, must-revalidate` | Public HTML pages that change when signed in |
| `"public-ignore-auth"` | Everyone (including signed-in users) | Yes (`ApiCache` / `PageCache`) | Public | Stateless public endpoints (`/badge/*.svg`, `/sitemap.xml`, `/api/search`) |
| `"user"` | One verified user and epoch | Only `scoped-edge`, partitioned | Private; `no-store` for scoped edge or a private render | `/api/me/saved`, user dashboards |
| `"tenant"` | Verified members who may see the same result | Only `scoped-edge`, partitioned | Private; `no-store` for scoped edge or a private render | Org-wide reporting |
| `"segment"` | Verified cohort | Cohort key unless storage stays in the gateway | Private | Plan pricing or regional catalog |
| `"private"` | Nobody | Never | `private, no-store` | Auth endpoints, mutations, `/api/health`, `/app` |

### Five Security Invariants Enforced by `serveScopedApiWithStore()`

1. **Authenticate BEFORE caching**: `resolveScope` runs inside your uncached gateway and must verify the session cookie or JWT cryptographically (and check org membership for `"tenant"` routes!). Returning `null` fails closed to `BYPASS` + `private, no-store`.
2. **Never store raw user IDs, emails, or tokens in cache keys**: `hashScopeIdentifier()` derives `user-<24-hex-hmac-sha256>` using your server `scopeHashSecret` (`SESSION_SECRET`).
3. **Separate dispatch keys**: user and tenant rules default to gateway `scoped-cache-api`. `scoped-edge` and edge cohorts strip credentials and carry the verified partition in internal props. Never share a public URL-only key.
4. **Keep the outward response private**: the scoped store strips shared CDN directives and tags. Storable private responses default to browser revalidation with `Vary: Cookie, Authorization`. `noStore()`, errors and uncacheable renders override any private browser TTL.
5. **Choose the invalidation boundary**: `invalidateScope("user", userId)` uses an unsalted scope marker. `rules.invalidateScope("user", userId, env)` uses the engine secret when configured. Both default to `targets: []`. Other isolates need a durable marker check or epoch change. Invalidate the named entrypoint separately by its edge tag for a `scoped-edge` response.

### Choosing `scoped-r2` vs `scoped-cache-api`

- **`storage: "scoped-r2"`**: Best for expensive per-user or per-tenant dashboard aggregations (`/api/org/:org/metrics`, `/api/me/saved`). Globally durable across PoPs, supports SWR and 24h `stale-if-error`.
- **`storage: "scoped-cache-api"`**: Short-lived PoP-local responses without R2 payload writes. Marker checks can still read a bound bucket. Use a trusted epoch if disabling those checks.
- **`storage: "private"` with `scope: "user"` or `"tenant"`**: Render the entire response live and reuse just the typed loader or rendered component. `cachedComponent` and `cachedLoader` use the verified identity and effective epoch, including `resolveScopedEpoch` on gateway routes. See [[CACHE_STRATEGY]] and [example 15](../examples/15-component-cache.ts).

See [03-per-user-and-tenant-api-cache.ts](../examples/03-per-user-and-tenant-api-cache.ts) for a complete runnable example with Alice/Bob/Mallory isolation tests.
