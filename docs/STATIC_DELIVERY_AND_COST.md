---
tags: [remix-cloudflare-cache, cloudflare, runbook]
status: note
date: 2026-12-29
---

# Static delivery and Cloudflare cost

> [!tip] Start with the route
> Serve public files directly. Use a `200` rewrite for a page whose URL always means the same document. If a request needs a decision, make it once in the gateway. Pay for a cached inner call when it saves enough rendering, storage or database work to justify it.

## Which requests count?

With Worker-level `cache.enabled: false`, a named cached entrypoint and Workers Standard:

| Request path | Worker requests counted | Work on a hit |
| --- | --: | --- |
| Static file or Static Assets `_redirects` `200` rewrite | 0 | No user code. Original URL, one browser request. |
| Static `_redirects` `301` to a direct file | 0 | Two browser requests if followed. Use for a URL that moved. |
| Worker returns a redirect to a direct file | 1 | Gateway CPU and another browser request if followed. |
| Worker calls `env.ASSETS.fetch()` | 1 | Gateway CPU. A file hit can avoid R2 and rendering. |
| Gateway calls a cached `ctx.exports.EdgeCache` | 2 | Gateway CPU. A hit skips inner CPU, but the cached call counts. |
| Worker returns `caches.default.match()` | 1 | Worker CPU; local cache lookup. |
| Top-level Workers Cache enabled, even on a static hit | 1 | Request charge even if user code never runs. |

Count the destination separately if a redirect goes to another Worker route. Ordinary uncached service-binding calls on Standard do not add a request fee; their CPU still counts. A file missing from the manifest normally falls through to the Worker. A matching `200` rewrite with a missing target returned `404` in the local router instead. A `CF-Cache-Status: HIT` or `PRERENDER` header alone cannot prove free delivery.

## Two ways to serve a build file

**Zero Worker requests.** Give `prerenderStaticRoutes` a finite list of documents. Keep the file tree, `_redirects`, `_headers` and Worker configuration together in the same release.

```ts
import {
  createCfCacheConfig,
  prerenderStaticRoutes,
} from "remix-cloudflare-cache/build";

const config = createCfCacheConfig({ extraRunWorkerFirst: ["/app/*"] });
const paths = ["/manual", "/zh/manual"];
await prerenderStaticRoutes({
  assetsDir: "dist/client",
  variants: [{ routes: [...paths, "/catalog"] }],
  directAssets: { paths, config },
  requireHtmlEnvelope: true,
  failOnRouteError: true,
  render: (request) => router.fetch(request),
});
```

The generated `_redirects` block includes `/manual /__prerender/manual.html 200`. The URL stays `/manual`; no `Location` or extra round trip. `htmlHandling: "none"` prevents another HTML redirect. `runWorkerFirst: ["/__prerender/*", "/app/*"]` lets the gateway reject external snapshot URLs. Keep all uploaded HTML public: shielding a path is not access control. Put security and cache headers for the public URL in `_headers`. The build stores HTML bytes, not the renderer's headers. Use browser revalidation for stable HTML URLs and long immutable TTLs for content-hashed files.

> [!warning] A direct path owns every request on every attached host
> Cookies, `Authorization`, `?lang=`, `Accept`, Remix frame targets and runtime rules cannot select a different response there. The router returned `405` on POST. Do not list actions, login-dependent pages, host redirects, negotiated documents or SWR pages. Even `enabled: false` and tag invalidation cannot change a deployed static rewrite. Use different URLs for interactive requests or leave the page behind the gateway.

Pass the final `cf`, Alchemy or Wrangler configuration, including overrides. Use a clean output tree and the default budget scan. The generator accepts `/`, simple ASCII path segments and `%20`, rejects ambiguous variants, overlapping Worker-first paths and existing public files, and requires a public anonymous `200 text/html` snapshot with no `Vary` beyond `Accept-Encoding`. This catches mistakes, but it cannot infer application semantics from the HTML. Only list audited routes. Check the uploaded manifest for exclusions such as `.assetsignore`.

The generated block precedes hand-written static rules. Overlapping sources, dynamic or host-qualified rules, more than 2,000 total static rules or declarations over 1,000 characters fail the build. Cloudflare separately permits 100 dynamic rules; this generator deliberately avoids combining them with its allowlist. Rebuild with a shorter list or omit `directAssets` in the same `assetsDir` to withdraw rules. Never upload failed builds. If you outgrow the rule budget, prioritize the busiest paths or put a wholly public site on a dedicated assets deployment with native HTML routing.

**One Worker request.** Leave negotiated pages off `directAssets`. Pass their exact public pathnames to `createCloudflareRemixApp` in a set once per isolate. Use the same paths in `prerenderStaticRoutes`. A single rule can cover prebuilt and dynamic documents:

```ts
const staticDelivery = {
  prerenderPaths: new Set(["/catalog", "/catalog/linen"]),
  assetOnlyPrefixes: ["/assets/", "/fonts/"],
};
const app = createCloudflareRemixApp<Env>({
  htmlRouter: router,
  resolveProps: () => ({}),
  variantPathFor: () => "",
  getAssets: (env) => env.ASSETS,
  getBucket: (env) => env.CACHE,
  staticDelivery,
  rules: [
    {
      name: "catalog",
      match: ["/catalog", "/catalog/:slug"],
      kind: "html",
      storage: "prerender-and-r2",
    },
  ],
});
```

The gateway runs redirects and classifies the request first. A public document GET or HEAD for `/catalog/linen` uses the HTML store in place. The default immutable strategy checks the file before R2 and SSR. A missing binding keeps normal dispatch. A missing file falls through to R2 and SSR in place. `/catalog/silk` uses `EdgeCache` and skips the file lookup even if an old build left a file behind. `staticDelivery` never makes a private, scoped or non-HTML route public.

- Include locale prefixes and encoded segments exactly as requested. List only asset-first directories under `assetOnlyPrefixes`. After early redirects, GET and HEAD misses there return a non-cacheable 404 before classification. Other methods follow normal routing.
- Frames, data requests, range requests and meaningful queries keep normal dispatch. `utm_*`, `gclid`, `fbclid`, `mc_cid`, `mc_eid` and `ref` are ignored for snapshot eligibility. `trackingParams: new Set(["campaign"])` replaces the named parameters and keeps `utm_*`. Configure cache keys separately for any query that changes the response.
- A rule's `edgeCache: true` keeps the cached call for a listed snapshot. `edgeCache: false` runs the entire rule in place, including misses and variants. The global `edgeCache: false` wins over both. For changing pages see [[BUILD_AND_DEPLOY#Choosing when to refresh a snapshot]].
- With the lower-level APIs, pass the same `staticDelivery` to `createCloudflareRemixGateway` and `serveHtmlWithStore`, supply `getAssets` to the gateway, and pass that binding as `assets` to the store. No second gateway or custom entrypoint resolver is needed. An optional `isPrerenderEligible` predicate can restrict the set further.

### Reproduce the routing counts

`pnpm run test:package` installs the tarball in a clean consumer, renders a Remix router at build time, bundles the package with Vite+ and runs the result in local workerd. The test counts entry into the gateway and calls to the real `ctx.exports.EdgeCache` stub. It disables isolate retention and burst coalescing (`isolateCache: { enabled: false }`) to compare identical traffic. `isolateCache: false` alone still coalesces concurrent calls.

| 1,024 GETs per route, identical HTML | Gateway calls | Cached calls | Counted requests |
| --- | --: | --: | --: |
| `/guide` via a generated direct rewrite | 0 | 0 | 0 |
| `/catalog` in `staticDelivery.prerenderPaths` | 1,024 | 0 | 1,024 |
| `/edge` with `edgeCache: true` | 1,024 | 1,024 | 2,048 |

All three served the build bytes with zero runtime renders, R2 reads or writes, and D1 rows read. A separate SWR route exercises those counters: two GETs read R2 twice, render once, read one D1 row and write R2 once. These are local routing counts, not production billing or CPU measurements.

`/shop` demonstrates the cost of adding personalization. Two sessions receive the same direct shell, with a real Remix lazy frame pointing to `/frames/saved`. Its 68 authenticated GETs plus one rejected session enter the gateway 69 times. The fixture checks the session exactly once on each request, including hits. Two users and one epoch change require three component renders and three D1 rows in the warm fixture. No R2 operations or cached loopbacks occur. A lazy frame saves work only when it is skipped or its contents can be reused; its network request still counts. See [[CACHE_STRATEGY]].

## Estimate a month

Rates in USD, checked 2026-12-29. The calculator models the listed Workers Standard and storage meters. All included allowances apply **once per account per billing period**. Combine apps and background work before applying them. For incremental cost subtract the estimate without the workload from the estimate with it. The $5 subscription is already in both. Taxes, other subscriptions, add-ons, enterprise rates, Durable Objects and external APIs are outside this model.

| Meter and source | Included | Overage |
| --- | --- | --- |
| [Direct Static Assets](https://developers.cloudflare.com/workers/static-assets/billing-and-limitations/) | Unlimited free asset requests and storage | 20,000 files Free / 100,000 Paid, 25 MiB per file. Check uploader limits too. |
| [Workers Standard](https://developers.cloudflare.com/workers/platform/pricing/) | $5/month, 10M requests and 30M CPU-ms | $0.30/M requests, $0.02/M CPU-ms. Count CPU, not wall time waiting on I/O. |
| [Workers Cache](https://developers.cloudflare.com/workers/cache/) | Same Workers allowance | Count each cached call including hits. |
| [R2 Standard](https://developers.cloudflare.com/r2/pricing/) | 10 GB-month, 1M Class A, 10M Class B, free egress | $4.50/M A (put/list), $0.36/M B (get/head), $0.015/GB-month. Round each meter up to the next billing unit. |
| [D1](https://developers.cloudflare.com/d1/platform/pricing/) | 25B rows read, 50M rows written, 5 GB, 100,000 databases | $0.001/M rows read, $1/M written, $0.75/GB-month, $0.10 per additional database per month. Count scanned rows and index writes. |
| [KV Classic](https://developers.cloudflare.com/kv/platform/pricing/) | 10M reads; 1M each writes, deletes and lists; 1 GB | $0.50/M reads, $5/M for each other operation type, $0.50/GB-month. |
| [Queues](https://developers.cloudflare.com/queues/platform/pricing/) | 1M operations | $0.40/M. A successful delivery typically costs write + read + delete per 64 KB chunk. Count retries, dead letters and consumer compute. |
| [Observability](https://developers.cloudflare.com/observability/pricing/) | 50 GB ingested and 10 GB-month stored across products | $0.25/GB ingested and $0.10/GB-month stored. Use measured bytes after sampling. |

The R2 Standard storage rate changes to $0.0185/GB-month for new subscriptions on January 1, 2027 and existing subscriptions on March 15, 2027. Set `r2UsdPerGbMonth` for the billing period. Free Workers use daily limits (100,000 requests/day, 10 ms CPU/invocation) rather than Standard overage rates. Direct files do not use that request allowance with top-level caching off.

Run `pnpm run cost` in the library checkout to reproduce these independent scenarios. Only the stated usage is included. They are estimates, not invoices.

| Traffic in one month | Counted requests | Total including $5 |
| --- | --: | --: |
| 5M requests, 80% direct, remaining 1M with a cached call and 7 ms total CPU each | 2M | $5.00 |
| 100M direct files | 0 | $5.00 |
| 100M files with top-level caching, zero CPU assumed | 100M | $32.00 |
| 100M gateway snapshots, 1 ms CPU each | 100M | $33.40 |
| Same with a cached inner hit each | 200M | $63.40 |
| 10M distinct fills, 7 ms total CPU, one cached call, one R2 A and B, 100,000 D1 rows each | 20M | $1,024.30 |

In the last row, D1 reads alone cost $975 and R2 writes cost $40.50. Requests and CPU add $3.80. Reducing the row scan to 100 rows per fill puts D1 reads below the allowance. Storage capacity, logging and retries can add more.

For your own totals, use `estimateCloudflareCost` from `remix-cloudflare-cache/build` or save a `CloudflareUsage` object as `usage.json`. Use counts in single units, not millions. `requests` includes direct files but excludes traffic rejected before reaching either service. `additionalRequests` includes cached loopbacks and other counted invocations outside the incoming HTTP total. When starting with billed Worker request counts, set `directAssets: 0` and do not add loopbacks twice.

```json
{
  "requests": 100000000,
  "directAssets": 90000000,
  "additionalRequests": 10000000,
  "cpuMs": 10000000,
  "r2ClassA": 1100000,
  "r2ClassB": 10000000,
  "d1RowsRead": 25000000000
}
```

`MAX_COST_USD=10 pnpm run cost usage.json` prints a $12.50 estimate and exits nonzero. This is an offline CI check on the supplied projection, not a live limit. Omitted optional meters are zero.

### Check the whole account for D1 spikes

**For early warning**, check the raw row counts. A batch that rolls back can still run expensive statements before it fails. A new monthly allowance can hide this from a dollar-only alert.

```sh
MAX_D1_ROWS_WRITTEN=1000000 MAX_D1_ROWS_READ=250000000 pnpm run cost:d1 --recent
```

`--recent` makes one read-only `cf d1 insights databases` call for a five-minute UTC bucket. It leaves five minutes for reporting: at 12:12 it checks 12:00–12:05. Adjust the example thresholds to your normal peak. The command exits nonzero when either total exceeds its limit. It runs once; to monitor continuously, run it every five minutes from an authenticated scheduler and route failures to an operator. Insights can arrive late, so keep a billing-period check too.

Use `--window [file.json]` to replay a saved bucket or pipe the same `--limit 100` output to stdin. Neither short-window mode subtracts monthly allowances or displays dollar estimates. Both reject `MAX_D1_OVERAGE_USD`. Reports include database names; keep them in private logs.

**For monthly estimates**, run the following check.

The Workers spending limit does not cover D1. Fetch a single billing window from [D1 Insights](https://developers.cloudflare.com/d1/observability/find-expensive-queries/) using the signed-in `cf` CLI. Replace the start with your billing anchor and the exclusive end with the latest complete UTC boundary. Do not filter to a single database when checking the shared allowance.

```sh
cf d1 insights databases --limit 100 \
  --since 2026-12-01T00:00:00Z --until 2026-12-15T00:00:00Z |
  MAX_D1_OVERAGE_USD=25 pnpm run cost:d1
```

The script also takes a saved JSON file. It totals read and write rows across databases **before** subtracting allowances, lists the five biggest readers and writers, and exits nonzero above the chosen row-overage budget. It does not forecast the rest of the month or charge for storage. Use the database totals, which include imports, for budgeting. Per-statement analytics are sampled and useful for locating the source. An empty response, duplicate database or 100-row result fails the check: the CLI returns only the top entries, so use complete account metrics for larger fleets.

For Worker projections, collect the sum of `cpuTimeUs` in `workersInvocationsAdaptive` and divide by 1,000. Never multiply median CPU by request count: slow requests can dominate the bill. Check `workersCacheRequestsAdaptiveGroups` for cached calls and `workersAssetsRequestsAdaptiveGroups` for asset activity. These analytics can overlap: a cache miss runs a Worker, and a Worker can fetch an asset. Do not add all three totals or infer the free share from a CDN hit rate. Reconcile with [account usage](https://developers.cloudflare.com/workers/platform/pricing/) before treating the estimate as a charge.

## Prevent a surprise bill

1. **Before release:** run `pnpm run test:package` for the workerd comparison above and `pnpm exec vp test run test/direct-assets.test.ts test/static-delivery.test.ts` for configuration and build checks. Recheck your own emitted asset tree in CI. See [rewrite semantics](https://developers.cloudflare.com/workers/static-assets/redirects/) and [HTML routing](https://developers.cloudflare.com/workers/static-assets/routing/advanced/html-handling/).
2. **At the edge:** use zone rate limits for expensive endpoints and reject invalid input before database work. A rate check inside a Worker still incurs the first request. Return a cheap 404 for missing assets in static-only directories. Avoid storing unbounded search queries or error pages. Limit body sizes, pagination, retries and queue concurrency.
3. **On the account:** set [Workers spending alerts and limits](https://developers.cloudflare.com/workers/platform/spend-management/) against the overage budget. A limit can interrupt every Worker in the account with error `1103`. Direct assets continue serving. Reporting delay allows overshoot. The limit excludes the subscription and other products, including D1, R2 and observability. Set a per-invocation CPU limit above measured legitimate peaks; it cannot cap request counts or database scans.
4. **During a spike:** compare Workers request counts, CPU, D1 rows per query, R2 A/B, queue retries and ingested log bytes with their normal hourly rates. Project each meter to period end. Start with the largest dollar change. Fix missing indexes, disable costly fills or reduce sampling as appropriate. Expire old cache objects with lifecycle rules. Do not flush hot caches indiscriminately: refills can amplify the spike.
