---
tags: [remix-cloudflare-cache, spec, architecture, caching]
status: note
date: 2026-12-30
aliases: [Cache layer specification]
---

# Cache strategy and correctness contract

**Choose the largest unit that every intended reader can safely reuse.** For a public catalog with a personal saved count, start with a static document and a lazy, authenticated frame. If the first response must contain the count, render a private page and reuse its public heading and per-user count separately. If only the database query is expensive, cache the query and render the markup live.

> [!info] Scope
> This is the implementation contract for the current `remix-cloudflare-cache` release. The [README](../README.md) lists entrypoints. [[CLOUDFLARE_CACHING_DEEP_DIVE]] surveys platform services, including optional services outside the default request path. [[STATIC_DELIVERY_AND_COST]] explains operation counts and pricing.

## 1. Layers: what can be reused?

Layers describe **what** the application reuses. Tiers describe **where** the bytes live. A user is a sharing scope, SWR is a freshness policy, and a frame is an HTTP representation. None needs a separate storage engine.

| Layer and owner | Reused unit and key | On a hit | Replacement or bypass |
| --- | --- | --- | --- |
| Browser, `Cache-Control` and `Vary` | HTTP representation at a URL plus declared request fields | No network on a fresh hit; validators can save bytes on recheck | TTL, changed URL or revalidation. Server purges cannot recall a fresh browser copy. |
| Static delivery, `prerender` and `direct-assets` | Deployed file, optionally an exact public `200` rewrite | No Worker when the top-level cache is off and the asset router wins | Rebuild/redeploy. A direct URL must be invariant across hosts, credentials, queries, methods and representations. |
| Gateway, `gateway` and `isolate-cache` | Optional short-lived response copy or in-flight result for the classified key and variant | Can avoid a cached inner call; the gateway already ran | TTL, byte pressure, matching invalidation or cold isolate. No URL-only private reuse. |
| Workers Cache, named `EdgeCache` | Full response by entrypoint, canonical URL and props: lane, environment, version, representation, target and applicable variants | Skips the inner handler. The cached call still counts. | HTTP policy, version/key change or entrypoint purge/invalidation. Add host/brand to props if it affects output. |
| Route responses, `html-store`, `api-store`, `scoped-store` or Remix `cache()` | Document, independently addressed frame or API response | A snapshot, PoP entry or durable response avoids rendering and loaders | Route-specific policy, variants, tags, deploy/schema or epoch. Use one owner for a response; avoid wrapping it in a second full-response cache. |
| Rendered values, `cachedComponent` | Finished HTML string by name, build, scope and props | Skips that renderer and its dependencies; the page can still be private | Tags, remaining lifetime, epoch, build or eviction. A live stream, JSX tree or `Response` is not a value. |
| Data and outbound calls, `cachedLoader`, `cached`, `cachedFetch` | Typed value by name and args, or HTTP result by request variants | Avoids the query or upstream call even across HTML and API routes | Data/API schema, tags, TTL or explicit key deletion. Credentialed outbound requests bypass shared `cachedFetch` reuse. |
| Request memo, `requestCache` | Function plus argument identities within one request context | Shares work, including the pending promise | Ends with the request. Async rejection clears its slot. Object arguments compare by reference. No ambient context means no memo. |

These are alternatives and shortcuts, not a mandatory chain. A file hit cannot execute a loader. A response hit cannot check a component's TTL. Every outer cache must either respect its dependencies' remaining lifetime and invalidation tags or contain only a shell independent of those dependencies.

## 2. Dispatch and storage precedence

1. **Before JavaScript:** keep Worker-level `cache.enabled: false`. Only enable Workers Cache on named entrypoints. Put content-hashed files and truly invariant pages in Static Assets. `directAssets` generates build-time rewrites; a runtime `enabled: false` cannot withdraw them.
2. **In the gateway:** protect internal snapshot URLs, run early redirects, then reject GET/HEAD misses under reserved asset directories. Classify by method, credentials, host, path and representation. `defineCacheRules` takes the first enabled method/path match. No match is private. A missing verified principal cannot select a shared personal key.
3. **Choose the call:** app-level `edgeCache: false` wins. Otherwise rule `false` runs in place, `true` keeps the named call when available, and omission lets eligible `staticDelivery.prerenderPaths` documents run in place. The inventory is an exact set of localized public paths, shared by build and runtime. It grants no access to a protected route. `staticAssets: false` disables snapshot lookup; `r2: false` disables app-managed durable response storage.
4. **Choose the response source:** the table below starts after any gateway/Workers Cache hit. When a binding is unavailable, skip that tier. Render live if there is no safe answer. Feed the same public variants to the renderer and the key. Strip credentials only after the routing decision.

Each `cf.cacheKey` belongs to a single request URL. The gateway, middleware and frame resolver use `redirect: "manual"` for cached entrypoint calls. The gateway returns the original redirect to the client so the destination gets its own routing decision and cache key.

| Route strategy | Source order on a miss | When to use it |
| --- | --- | --- |
| `prerender-and-r2`, `immutable` (default) | Eligible build file → R2 → SSR | Public documents released with the build. A file hit needs no R2 read. A tag cannot update the file. |
| `prerender-and-r2`, `swr` | R2 first → dated file only on confirmed absence → SSR | Public pages that change between builds. Requires a viable R2 destination. Errors, unusable records and expired R2 copies do not authorize reverting to old build bytes. |
| Public HTML/frame `r2`, API `edge-and-r2` | Versioned R2 response → renderer | Repeated expensive misses. Give frames independent keys; never return a document snapshot for a targeted frame. |
| `edge-only` | Handler | Cheap or high-cardinality requests where a durable write per distinct miss is wasteful. |
| `scoped-cache-api` (user/tenant default) | Verified PoP entry → handler | Short-lived complete responses. Checks remaining TTL and variant. Durable tag checks can still read R2. |
| `scoped-r2` | Verified durable entry → handler | Explicit decision to persist the **whole** personal response. Independent of value caching. |
| `scoped-edge` | Verified, credential-stripped named call or in-place fallback | Full response identical for a verified partition. Browser response stays private. Require a trusted epoch; allow no unverified fallback key. |
| `storage: "private"` | Handler every time | Live pages, forms, mutations, or a private wrapper around individually reusable values. Use `scope: "user"` or `"tenant"` with `resolveScope` to authenticate the values. |

`scope: "private"` on a **route** skips shared dispatch and scope resolution. It is different from `scope: "user", storage: "private"`. A dedicated frame URL can have its own policy. A `servePprHtml` response instead combines the shell and holes in one private, non-storable stream. A failed hole can leave its fallback intact. HEAD skips the holes.

`createCloudflareRemixApp({ enabled: false, ... })` keeps authentication and dispatch to the correct router while bypassing response storage, components, loaders and cached fetches. Even an explicit value adapter stays idle. `edgeCache: false` alone only removes the cached loopback. For a nested request context, `valueCacheDisabled: true` bypasses value storage while retaining `requestCache` for ordinary request-local work.

Server-rendered private frames make the containing render non-storable. Keep the frame lazy if its parent must remain a cacheable public shell. By default, `app.createFrameResolver()` and `app.createCacheMiddleware()` send each child through the gateway with its own target and credentials. The child gets one authorization decision and the same storage policy as a browser request. After a mutation, the current request's user and tenant rotations independently supersede earlier session claims and skip `resolveScopedEpoch` for the affected subject. The next request checks the resolver again.

With a custom `classifyFrame`, a rejected child runs live without the parent's verified identity. A verified user or tenant frame keeps its own identity, channel and revision even when the cached entrypoint is unavailable or disabled. Its router receives the same credential-free request as the cached entrypoint.

## 3. Value tiers and sharing

| Tier | Visibility and capacity | Cost and failure behavior |
| --- | --- | --- |
| Request | One context, including its request-local memo trie | No adapter calls. Live I/O promises are never passed between Worker requests by the data cache. |
| L1 | Isolate-local bounded value LRU. Defaults: 500 entries, 16 MiB estimated heap, 1 MiB each | No payload I/O. Eviction is normal. Oversized values skip L1. Treat returned objects as immutable. |
| L2 | Local PoP Cache API or `SharedCacheLike`, synthetic GET key | Worker executes. Optional for personalized values. Failed match is a miss; failed put cannot fail an otherwise good render. |
| L3 | Durable R2 or compatible adapter, versioned by store and environment | Read and write operations plus retained bytes. Reserve for repeated, expensive, reusable results. Use distinct buckets or version prefixes for independent apps. |

The gateway response LRU has a separate budget (defaults when enabled: 512 entries, 8 MiB, 256 KiB each, at most 10 seconds). `isolateCache: false` disables response retention but keeps burst coalescing. `{ enabled: false }` disables both. Neither option controls the data LRU.

| Interface | Who can reuse it? | Default tiers and lifetime |
| --- | --- | --- |
| `cachedLoader` public (default) / `readDataCache` | Shared by explicit key | L1 → available L2 → bound L3. Without `life`, 60 s TTL and a separate 24 h maximum stale-on-error age. |
| `cachedComponent` public | Anyone with the same public props and build | L1 → available L2. `r2: true` opts into L3. 60 s hard expiry, no error fallback. |
| `cachedLoader` / `cachedComponent` private | This request only | No L1/L2/L3. Marks the enclosing render `noStore()` even on a hit. |
| `cachedLoader` / `cachedComponent` user or tenant | One verified subject, epoch and channel | L1 only; `l2: true` or a supplied adapter opts into PoP reuse. No R2 payload. 60 s hard expiry, no error fallback. |
| `cached` with a private policy | Legacy payload-aware policy: verified partition if available; otherwise no cross-request reuse | May use L1/L2 with verification. Use an explicit user/tenant loader for new fixed-scope work. |

### Key and privacy rules

- Instantiate named readers once. Use a unique name for each computation and include every changing input: locale, host variant, resource, currency, feature or permission variant. Public component fills clear verified identity, epoch state and inherited request memos. This cannot sanitize closed-over request objects. Never capture personal data in a public renderer, `key` or `tags` callback.
- `value-policy.ts` hashes structured arguments or a custom key together with kind, namespace, name and scope. Components add `buildVersion` or `CF_VERSION_METADATA.id`; supply a stable release ID when shared HTML can survive deploys. A custom `key` replaces only the argument part. Component and scoped-loader keys cannot alias. Data schema rotates independently of the UI.
- Verified values also include identity kind, opaque scope key, subject, channel and epoch. Verify session authenticity, membership and authorization **before** lookup on every request. A tenant key is safe only for output identical for those members. A missing, blank, mismatched or rotated identity makes the callback run live with `noStore()`; it does not authorize the callback. Return 401/403 in the handler if access is denied.
- A personalized read prevents an outer response or unrelated value from storing its result. A matching verified value fill can absorb a child in that same partition. A request-only child, `noStore()`, or a principal switch prevents parent reuse. Independent public siblings can still hit. Raw Fetch handlers own their outward headers; use the library response helpers or explicitly send `private, no-store`.
- A payload-aware `cached()` resolver on a verified caller stores only results that resolve to `scope: "private"`, under the verified private partition. It never reads the anonymous public variant before the resolver runs, and a public result from a verified context is treated as live, non-storable output.
- The first response of a public streaming `cache()` miss carries `Vary: *` while its body is still open. A lazy `noStore()`, private scope or uncached child discovered mid-stream therefore cannot make those already-sent bytes reusable by browsers or external caches. Committed L1/L2/storage entries remain reusable normally.
- Prerendered files accept at most `Vary: Accept-Encoding`. Any other negotiation header requires live rendering or a separately keyed response store.
- Cache only deterministic rendered markup. Escape input in the renderer. Keep CSP nonces, form tokens, one-time links and per-request hydration state out of reusable strings. Unsupported arguments such as `Request`, `AbortSignal`, cycles or class instances bypass storage unless a safe key is provided.

See [the runnable Remix example](../examples/15-component-cache.ts). For PPR, adapt the callbacks so the framework's request and signal do not become props:

```ts
return servePprHtml(request, {
  getShell: () => shell(locale),
  holes: [{ id: "saved", resolve: () => savedBadge(locale) }],
});
```

## 4. Freshness and writes

`life` uses seconds. `revalidate` is the fresh duration. `expire` is the maximum **total age** for normal stale service. `stale` is a client hint. In an `EdgePolicy`, `staleSec` is an **additional** duration after `freshSec`. Rule `policy` takes precedence over `life`. Specify both deadlines explicitly for sensitive data.

| At `revalidate: 60, expire: 300` | Read | Work |
| --- | --- | --- |
| Age below 60 s, tags fresh | Fresh | Return remaining lifetime and tags to the caller. |
| Age 60–299 s, or soft invalidation within the window | Stale if allowed | Schedule one refresh per active key per isolate. A stale component makes the surrounding render non-storable. |
| Age at least 300 s, hard purge, or unusable value | Blocking miss | Load again. A failed scoped/component load propagates the error. Never restart age on promotion. |

Equal deadlines remove time-based SWR. A zero `revalidate` disables component reuse. A child with less time left than the parent's configured lifetime prevents retaining that parent value. Tag and lifetime observations replay on hits. Nested binding overrides propagate `noStore()` and the shortest lifetime back to the enclosing render. Detached SWR work cannot change the render that already received stale bytes. A failed refresh does not renew the deadline. Supply `execCtx` for `waitUntil`.

For HTML snapshot SWR, age comes from the build timestamp, asset `Last-Modified` or version metadata, accounting for upstream age. Unknown, invalid, future or expired timestamps require live SSR. `PRERENDER-STALE` is `private, no-store`. Only GET schedules regeneration; HEAD can inspect an existing result. The first successful refresh goes into R2. An optional queue can take over response regeneration. Superseded fills cannot publish a late refresh through the local generation guard.

Error fallback is separate: an eligible R2 HTML response can survive a failed origin until `freshSec + staleIfErrorSec`, not `freshSec + staleSec + staleIfErrorSec`. Ordinary data `staleIfErrorMs` is an absolute age cap. A hard purge rules out both. Set error fallback to zero for correctness-critical data.

## 5. Mutation and consistency

| Event | Required action | Limit |
| --- | --- | --- |
| Public content edit | Commit first, then `revalidateTag` for allowed SWR or `{ mode: "purge" }` for hard expiry. Use path invalidation where implicit tags are enabled. | Affects entries carrying those tags. Inspect `manifestPersisted` and edge results. A manifest update and an edge purge are separate operations. |
| Personal change | Advance the trusted session epoch, or update a shared tenant epoch. For an action rendering immediately, also record the active epoch. | A new key avoids replay even in a cold PoP. A browser cookie alone cannot retire another device's session. |
| Scope-wide purge | `invalidateScope(kind, id)` or `app.rules.invalidateScope(kind, id, env)` with the configured secret. For named edge entries, invalidate the matching `buildScopeEdgeTag` as well. | The scope helper defaults to `targets: []`. With no durable marker reads, invalidation is local; other isolates need a new epoch or TTL. |
| Deploy or schema change | Replace build files and rotate UI version. Bump `dataVersion` / `apiVersion` for incompatible stored data. | Old durable objects need lifecycle cleanup. `cacheEnv` separates preview from production; a namespace alone is insufficient for all stores. |

Per-tag markers are authoritative; the compact snapshot reduces read fan-out. An isolate can reuse a check for 15 seconds by default. For components and scoped loaders with no R2 payload, tag checks are local by default. Explicit `tagManifest: true` opts into checking durable markers with a bound, enabled store. `false` skips marker checks. Do not use eventual purges for access revocation.

`cache()` records carry an internal origin-scoped path tag so `invalidate({ paths, origins })` expires every query, named-frame, top-frame and private variant in L1, L2 and storage without crossing to another origin. R2 commits for a single key are serialized inside an isolate so an SWR refresh already inside `put()` cannot overwrite a newer blocking render.

## 6. Evidence and improvement priorities

| Question | Regression test or measurement | Decision |
| --- | --- | --- |
| Can a URL skip the Worker? | `test/package.test.ts` and the delivery fixture: 1,024 identical GETs each produced 0, 1,024 and 2,048 counted requests for direct, in-place and named dispatch. | Prefer direct assets for invariant output, then gateway snapshots. Compare inner-call fees against avoided render, D1 and R2 work. |
| Can a private feature stay cheap? | The same fixture uses a real Remix lazy frame and D1. Two direct shells, 68 authenticated frame reads across two users and an epoch change: three component renders, three rows read, no R2 operations or cached loopbacks. | Cache the smallest costly private value. The authenticated frame still invokes the gateway. |
| Can reuse cross an identity, expiry or mutation? | `test/component-cache.test.ts` covers nested scopes, poisoned entries, disabled tiers, storage failure, cold-marker reads, SWR races and private PPR. `test/remix-middleware.test.ts` checks SSR-to-browser key parity. | Keep key planning separate from storage. Reuse the data engine for HTML and scoped values. Preserve the dispatch key when adding marker metadata. |
| Should another tier be enabled? | Compare origin calls, rows scanned/written, R2 get/put/list, retained bytes and Worker CPU per route before and after a change. | Start with L1. Add L2 for demonstrated cold-isolate repetition and L3 only for repeated expensive cross-PoP misses. Avoid durable writes for one-off filters. |

The remaining independent policies are intentional: payload-aware `cached()` decides after loading; HTTP stores must handle streams, status, validators and `Vary`. Consolidate a decision only when those semantics match. A future shared freshness helper should first pass boundary and race tests against each store, including stale-on-error units and frozen clocks. Do not merge response buffers into the value LRU.

Run `pnpm test`, `pnpm run typecheck`, `pnpm check` and `pnpm run docs:check` in the checkout. `pnpm run test:package` reproduces the packed consumer offline. The counts above are local operation counts, not production latency or billing data.
