import assert from "node:assert/strict";

import { test } from "vite-plus/test";

import {
  cache,
  createCloudflareEntrypoints,
  createCloudflareRemixApp,
  createCookieEpochManager,
  createRemixCacheMiddleware,
  enforceFailClosedEdgeHeaders,
  readInternalEdgeCohort,
  remixCache,
  resetApiStoreState,
  resetHtmlStoreState,
  resetScopedStoreState,
  runWithCacheRuntime,
  serveApiWithStore,
  serveHtmlWithStore,
  serveScopedApiWithStore,
} from "../src/cloudflare.ts";
import type {
  CacheAwareMiddlewareContext,
  ScopeEpochNamespaceLike,
} from "../src/cloudflare.ts";
import {
  buildR2TagSnapshotKey,
  buildUserEpochSetCookie,
  createScopeEpochClient,
  createSignedUserEpoch,
  defineCacheRules,
  evaluateTagState,
  jsonResponse,
  readDataCache,
  readTagManifestSnapshot,
  readVerifiedUserEpoch,
  readVerifiedUserEpochDetailed,
  readVerifiedUserEpochOrNull,
  resetDataCache,
  resetTagManifest,
  revalidateTag,
  rotateUserCacheEpoch,
  runWithActionContext,
  runWithCacheContext,
  updateTag,
  verifySignedUserEpoch,
} from "../src/index.ts";
import type { R2RevalidationEvent } from "../src/index.ts";
import {
  createMockCacheApi,
  createMockR2Bucket,
  createMockScopeEpochNamespace,
  createMockWorkerEntrypointBase,
  createMockWorkersCacheRuntime,
  createWaitUntilCollector,
} from "../src/testing.ts";

test("EdgeCache 2-lane invariants: ctx.props UI rotation vs API survival, cf.cacheKey query canonicalization, rep isolation, fail-closed RFC 9111 guard, and 1x deduplicated purge", async () => {
  resetDataCache();
  resetHtmlStoreState();
  resetApiStoreState();
  resetScopedStoreState();
  resetTagManifest();

  const WorkerEntrypointBase = createMockWorkerEntrypointBase();
  const r2 = createMockR2Bucket();
  const seenUrls: string[] = [];
  let htmlCalls = 0;
  let apiCalls = 0;

  const app = createCloudflareRemixApp<
    { CACHE: typeof r2.bucket; VER: string },
    { locale: string }
  >({
    config: { namespace: "inv" },
    resolveProps: () => ({ locale: "en" }),
    getBucket: (e) => e.CACHE,
    getVersionId: (e) => e.VER,
    rules: [
      {
        name: "search-page",
        match: "/search",
        kind: "html",
        storage: "r2",
        query: { mode: "all", stripTracking: true },
        life: "hours",
        tags: ["search"],
      },
      {
        name: "single-fetch-data",
        match: "/search.data",
        kind: "html",
        storage: "r2",
        query: { mode: "all", stripTracking: true },
        life: "hours",
        tags: ["search"],
      },
      {
        name: "public-api",
        match: "/api/catalog",
        kind: "api",
        storage: "edge-only",
        scope: "public-ignore-auth",
        query: { mode: "all", stripTracking: true },
        life: "hours",
        tags: ["catalog"],
      },
      {
        name: "mutate-all",
        match: "/actions/invalidate",
        kind: "private",
        methods: ["POST"],
      },
    ],
    htmlRouter: {
      fetch(req) {
        seenUrls.push(req.url);
        htmlCalls += 1;
        const isData = new URL(req.url).pathname.endsWith(".data");
        const isFrame = req.headers.has("x-remix-frame");
        return new Response(
          isData
            ? `DATA:${htmlCalls}`
            : isFrame
              ? `<div>FRAME:${htmlCalls}</div>`
              : `<h1>HTML:${htmlCalls}</h1>`,
          {
            headers: {
              "content-type": isData
                ? "text/x-script; charset=utf-8"
                : "text/html; charset=utf-8",
            },
          }
        );
      },
    },
    dataRouter: {
      fetch(req) {
        seenUrls.push(req.url);
        apiCalls += 1;
        return jsonResponse({ rev: apiCalls, url: req.url });
      },
    },
    privateRouter: {
      async fetch() {
        await revalidateTag("catalog", { mode: "purge" });
        return jsonResponse({ purged: true });
      },
    },
  });

  const { EdgeCache } = app.createEntrypoints(WorkerEntrypointBase);
  const env = { CACHE: r2.bucket, VER: "build-001" };
  const runtime = createMockWorkersCacheRuntime({
    module: { default: app, EdgeCache },
    env,
  });

  // 1. Canonical cf.cacheKey: ?b=2&a=1&utm_source=ads hits same EdgeCache entry as ?a=1&b=2,
  //    while `request.url` passed to Remix router is NOT mutated!
  const q1 = await runtime.fetch(
    "https://example.com/search?b=2&a=1&utm_source=ads&fbclid=xyz"
  );
  await runtime.flush();
  assert.equal(q1.headers.get("cf-cache-status"), "MISS");
  assert.equal(
    seenUrls[0],
    "https://example.com/search?b=2&a=1&utm_source=ads&fbclid=xyz"
  );

  const q2 = await runtime.fetch("https://example.com/search?a=1&b=2");
  assert.equal(q2.headers.get("cf-cache-status"), "HIT");
  assert.equal(htmlCalls, 1);

  // 2. Representation isolation: HTML vs X-Remix-Frame vs .data never collide!
  const frameRes = await runtime.fetch(
    new Request("https://example.com/search?a=1&b=2", {
      headers: { "x-remix-frame": "1" },
    })
  );
  const dataRes = await runtime.fetch(
    "https://example.com/search.data?a=1&b=2"
  );
  assert.equal(frameRes.headers.get("cf-cache-status"), "MISS");
  assert.equal(await frameRes.text(), "<div>FRAME:2</div>");
  assert.equal(dataRes.headers.get("cf-cache-status"), "MISS");
  assert.equal(await dataRes.text(), "DATA:3");

  // 3. Public API warmed under build-001 SURVIVES UI deploy to build-002!
  const api1 = await runtime.fetch("https://example.com/api/catalog?z=9&a=1");
  assert.equal(api1.headers.get("cf-cache-status"), "MISS");
  assert.equal(apiCalls, 1);

  env.VER = "build-002";
  const htmlAfterDeploy = await runtime.fetch(
    "https://example.com/search?a=1&b=2"
  );
  const apiAfterDeploy = await runtime.fetch(
    "https://example.com/api/catalog?a=1&z=9&gclid=abc"
  );
  assert.equal(htmlAfterDeploy.headers.get("cf-cache-status"), "MISS");
  assert.equal(apiAfterDeploy.headers.get("cf-cache-status"), "HIT");
  assert.equal(apiCalls, 1);

  // 4. Single deduplicated purge call on 2-lane EdgeCache (never 2!)
  const purgesBefore = runtime.stats("EdgeCache").purges;
  const mutRes = await runtime.fetch(
    new Request("https://example.com/actions/invalidate", { method: "POST" })
  );
  assert.equal(mutRes.status, 200);
  assert.equal(runtime.stats("EdgeCache").purges, purgesBefore + 1);

  // 5. Fail-closed RFC 9111 heuristic guard on EdgeCache: bare 200 OK or Set-Cookie
  //    is rewritten to `private, no-store` and never cached!
  const bare = enforceFailClosedEdgeHeaders(new Response("secret user data"));
  assert.equal(bare.headers.get("cache-control"), "private, no-store");
  assert.equal(bare.headers.get("cdn-cache-control"), null);

  const withSetCookie = enforceFailClosedEdgeHeaders(
    new Response("ok", {
      headers: {
        "cache-control": "public, max-age=3600",
        "cdn-cache-control": "public, max-age=3600",
        "set-cookie": "__session=abc; HttpOnly",
      },
    })
  );
  assert.equal(withSetCookie.headers.get("cache-control"), "private, no-store");
  assert.equal(withSetCookie.headers.get("cdn-cache-control"), null);

  // Also test silent Free-tier `{ success: false }` purge throttle detection
  let purgeInvocations = 0;
  const sharedStub = {
    async purge() {
      purgeInvocations += 1;
      return { success: false };
    },
  };
  const directRes = await revalidateTag("co:acme", {
    mode: "purge",
    edgeInvalidators: { html: sharedStub, api: sharedStub },
  });
  // Deduplicated to 1 RPC call and flagged `false` on silent `{ success: false }`!
  assert.equal(purgeInvocations, 1);
  assert.deepEqual(directRes.edgeResults, { html: false, api: false });

  const { drained } = await runWithActionContext(
    { edgeInvalidators: { edge: sharedStub } },
    async () => {
      await updateTag("co:a", { targets: ["html"] });
      await updateTag("co:b", { targets: ["api"] });
    }
  );
  assert.equal(purgeInvocations, 2); // 1 coalesced batch across both html+api -> edge!
  assert.deepEqual(drained.edgeResults, { edge: false });
});

test("Shared cohort (scope:'segment') on EdgeCache isolates via ctx.props, strips Cookie/Authorization inward, and stamps private outward", async () => {
  resetDataCache();
  resetApiStoreState();
  resetTagManifest();

  const WorkerEntrypointBase = createMockWorkerEntrypointBase();
  const r2 = createMockR2Bucket();
  const observed = {
    cookie: "NOT_CALLED" as string | null,
    auth: "NOT_CALLED" as string | null,
    url: "",
    cohort: null as string | null,
    renders: 0,
  };

  const app = createCloudflareRemixApp<
    { CACHE: typeof r2.bucket; SECRET: string },
    { locale: string }
  >({
    config: { namespace: "seg" },
    resolveProps: () => ({ locale: "en" }),
    getBucket: (e) => e.CACHE,
    ruleOptions: {
      scopeHashSecret: (e) => e.SECRET,
    },
    rules: [
      {
        name: "pricing-cohort",
        match: "/api/pricing",
        kind: "api",
        scope: "segment", // defaults to `edge-only` on EdgeCache!
        query: "ignore",
        resolveScope: ({ request }) => {
          const cookie = request.headers.get("cookie") ?? "";
          const m = /(?:^|;\s*)plan=(free|pro|enterprise)/.exec(cookie);
          return m?.[1]
            ? { id: `plan:${m[1]}`, tags: [`segment:plan:${m[1]}`] }
            : null;
        },
        life: "hours",
        tags: ["pricing"],
      },
    ],
    htmlRouter: { fetch: () => new Response("not-html", { status: 404 }) },
    dataRouter: {
      fetch(req) {
        observed.renders += 1;
        observed.cookie = req.headers.get("cookie");
        observed.auth = req.headers.get("authorization");
        observed.url = req.url;
        return jsonResponse({ render: observed.renders });
      },
    },
  });

  // Also verify readInternalEdgeCohort via custom handleSegment on createCloudflareEntrypoints
  const { EdgeCache } = createCloudflareEntrypoints<
    { CACHE: typeof r2.bucket; SECRET: string },
    { locale: string }
  >(WorkerEntrypointBase, {
    handleHtml: (req, props, env, ctx) => app.handleHtml(req, env, ctx, props),
    handleData: (req, props, env, ctx) => app.handleApi(req, env, ctx, props),
    handleSegment: (req, props, env, ctx) => {
      observed.cohort = readInternalEdgeCohort(ctx.props);
      return app.handleApi(req, env, ctx, props);
    },
  });

  const runtime = createMockWorkersCacheRuntime({
    module: { default: app, EdgeCache },
    env: { CACHE: r2.bucket, SECRET: "cohort-secret" },
  });

  // 1. Alice (pro) populates `EdgeCache` cohort bucket — Cookie & Authorization are STRIPPED inward!
  const alicePro = await runtime.fetch(
    new Request("https://example.com/api/pricing?utm_source=mail", {
      headers: {
        cookie: "__session=alice_secret; plan=pro",
        authorization: "Bearer alice_jwt",
      },
    })
  );
  assert.equal(alicePro.status, 200);
  assert.equal(alicePro.headers.get("cf-cache-status"), "MISS");
  assert.equal(observed.cookie, null, "Cookie must NEVER enter EdgeCache!");
  assert.equal(
    observed.auth,
    null,
    "Authorization must NEVER enter EdgeCache!"
  );
  assert.equal(
    observed.url,
    "https://example.com/api/pricing?utm_source=mail",
    "request.url must stay unmutated!"
  );
  assert.ok(observed.cohort?.startsWith("segment-"));
  // Outward response MUST be private + Vary: Cookie + no CDN-Cache-Control / Cache-Tag!
  assert.equal(
    alicePro.headers.get("cache-control"),
    "private, max-age=0, must-revalidate"
  );
  assert.match(alicePro.headers.get("vary") ?? "", /Cookie/i);
  assert.equal(alicePro.headers.get("cdn-cache-control"), null);
  assert.equal(alicePro.headers.get("cache-tag"), null);
  assert.deepEqual(await alicePro.json(), { render: 1 });

  // 2. Bob (ALSO pro) gets an instant EdgeCache HIT from the shared pro cohort!
  const bobPro = await runtime.fetch(
    new Request("https://example.com/api/pricing", {
      headers: { cookie: "__session=bob_secret; plan=pro" },
    })
  );
  assert.equal(bobPro.headers.get("cf-cache-status"), "HIT");
  assert.equal(
    bobPro.headers.get("cache-control"),
    "private, max-age=0, must-revalidate"
  );
  assert.deepEqual(await bobPro.json(), { render: 1 });
  assert.equal(observed.renders, 1);

  // 3. Carol (free) gets her own cohort bucket — ZERO leakage from pro!
  const carolFree = await runtime.fetch(
    new Request("https://example.com/api/pricing", {
      headers: { cookie: "__session=carol_secret; plan=free" },
    })
  );
  assert.equal(carolFree.headers.get("cf-cache-status"), "MISS");
  assert.deepEqual(await carolFree.json(), { render: 2 });

  // 4. Unverified / missing plan cookie fails closed to private, no-store (never hits EdgeCache)
  const unverified = await runtime.fetch("https://example.com/api/pricing");
  assert.equal(unverified.headers.get("cf-cache-status"), null);
  assert.equal(unverified.headers.get("cache-control"), "private, no-store");
});

test("Signed Cookie-Epoch (__u_ep), Request-Scoped L1 Singleflight, Range guard, and Tenant DO Epoch deliver $0 cross-isolate RYOW", async () => {
  resetScopedStoreState();
  resetTagManifest();

  const SECRET = "cookie-epoch-hmac-secret";
  const l2 = createMockCacheApi();
  const wait = createWaitUntilCollector();

  // 1. Signed token verification & forgery rejection
  const signed = createSignedUserEpoch("alice", SECRET, "abc12345");
  assert.equal(verifySignedUserEpoch(signed, "alice", SECRET), "abc12345");
  assert.equal(verifySignedUserEpoch(signed, "bob", SECRET), null);
  assert.equal(
    verifySignedUserEpoch("abc12345.0000000000000000", "alice", SECRET),
    null
  );

  const forgedReq = new Request("https://app.example.com/api/me/saved", {
    headers: { cookie: `__u_ep=forged.deadbeefdeadbeef` },
  });
  assert.equal(readVerifiedUserEpoch(forgedReq, "alice", SECRET), "0");

  // 2. End-to-end Cookie-Epoch RYOW across separate requests (simulating different isolates in same PoP!)
  const rules = defineCacheRules<{ secret: string }, { locale: string }>(
    [
      {
        name: "me-saved",
        match: "/api/me/saved",
        kind: "api",
        scope: "user", // defaults to `scoped-cache-api` with Cookie-Epoch!
        query: "ignore",
        resolveScope: ({ request }) => {
          const u = request.headers.get("x-user");
          return u ? { id: u } : null;
        },
        life: { revalidate: 300, expire: 3600 },
      },
      {
        name: "tenant-orders",
        match: "/api/org/orders",
        kind: "api",
        scope: "tenant",
        query: "ignore",
        resolveScope: ({ request }) => {
          const org = request.headers.get("x-org");
          return org ? { id: org } : null;
        },
        life: { revalidate: 300, expire: 3600 },
      },
    ],
    { scopeHashSecret: (e) => e.secret }
  );

  let aliceRev = 1;
  let bobRev = 1;
  let originCalls = 0;

  const callMe = async (
    user: string,
    cookieHeader?: string,
    extraHeaders?: Record<string, string>
  ) => {
    const req = new Request("https://app.example.com/api/me/saved", {
      headers: {
        "x-user": user,
        ...(cookieHeader ? { cookie: cookieHeader } : {}),
        ...extraHeaders,
      },
    });
    const ev = rules.evaluate(req, { secret: SECRET }, { locale: "en" });
    assert.equal(ev.storage, "scoped-cache-api");
    return runWithCacheContext(
      {
        execCtx: wait.ctx,
        sharedCache: l2.cache, // Notice: NO R2 bucket passed -> 0 R2 reads & 0 R2 writes!
        config: { namespace: "ep" },
        isolated: true,
      },
      () =>
        serveScopedApiWithStore(
          req,
          ev,
          { execCtx: wait.ctx, skipR2TagCheck: true },
          async () => {
            originCalls += 1;
            const rev = user === "alice" ? aliceRev : bobRev;
            return jsonResponse({ user, rev });
          }
        )
    );
  };

  // Warm Alice & Bob on epoch "0"
  const a1 = await callMe("alice");
  const b1 = await callMe("bob");
  await wait.flush();
  assert.equal(a1.headers.get("x-ep-store"), "MISS");
  assert.equal(b1.headers.get("x-ep-store"), "MISS");
  assert.deepEqual(await a1.json(), { user: "alice", rev: 1 });

  // Repeat hits PoP `caches.open` with 0 origin calls
  const a2 = await callMe("alice");
  assert.equal(a2.headers.get("x-ep-store"), "R2-HIT");
  assert.equal(originCalls, 2);

  // Alice mutates -> mutation sets `Set-Cookie: __u_ep=<signed>` via `rotateUserCacheEpoch`!
  aliceRev = 2;
  const mutHeaders = new Headers();
  const newNonce = rotateUserCacheEpoch(mutHeaders, "alice", SECRET);
  const setCookie = mutHeaders.get("set-cookie") ?? "";
  assert.match(setCookie, /^__u_ep=/);
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /Secure/);
  const { token: expectedToken } = buildUserEpochSetCookie("alice", SECRET, {
    nonce: newNonce,
  });

  // 30ms later on ANY isolate in ANY PoP: Alice sends new `__u_ep` -> instant MISS with rev 2!
  const a3 = await callMe("alice", `__u_ep=${expectedToken}`);
  await wait.flush();
  assert.equal(a3.headers.get("x-ep-store"), "MISS");
  assert.deepEqual(await a3.json(), { user: "alice", rev: 2 });

  // Bob's cache is 100% untouched (still HIT), AND Bob replaying Alice's cookie falls back to "0" (still HIT)!
  const b2 = await callMe("bob", `__u_ep=${expectedToken}`);
  assert.equal(b2.headers.get("x-ep-store"), "R2-HIT");
  assert.deepEqual(await b2.json(), { user: "bob", rev: 1 });

  // 3. Range header bypasses `scoped-cache-api` cleanly (never caches 206 Partial Content!)
  const rangeRes = await callMe("alice", `__u_ep=${expectedToken}`, {
    range: "bytes=0-10",
  });
  assert.equal(rangeRes.headers.get("x-ep-store"), "BYPASS");

  // 4. Request-Scoped L1 Singleflight collapses parallel calls within ONE request,
  //    and NEVER retains settled values across requests!
  let sfOriginCalls = 0;
  const sfReq = new Request("https://app.example.com/api/me/saved", {
    headers: { "x-user": "carol" },
  });
  const sfEv = rules.evaluate(sfReq, { secret: SECRET }, { locale: "en" });
  const emptyCache = createMockCacheApi();
  await runWithCacheContext(
    {
      execCtx: wait.ctx,
      sharedCache: emptyCache.cache,
      config: { namespace: "sf" },
      isolated: true,
    },
    async () => {
      const [r1, r2, r3] = await Promise.all([
        serveScopedApiWithStore(
          sfReq,
          sfEv,
          { execCtx: wait.ctx, skipR2TagCheck: true },
          async () => {
            sfOriginCalls += 1;
            await new Promise((r) => setTimeout(r, 15));
            return jsonResponse({ user: "carol", calls: sfOriginCalls });
          }
        ),
        serveScopedApiWithStore(
          sfReq,
          sfEv,
          { execCtx: wait.ctx, skipR2TagCheck: true },
          async () => {
            sfOriginCalls += 1;
            return jsonResponse({ user: "carol", calls: sfOriginCalls });
          }
        ),
        serveScopedApiWithStore(
          sfReq,
          sfEv,
          { execCtx: wait.ctx, skipR2TagCheck: true },
          async () => {
            sfOriginCalls += 1;
            return jsonResponse({ user: "carol", calls: sfOriginCalls });
          }
        ),
      ]);
      assert.equal(sfOriginCalls, 1);
      assert.deepEqual(await r1.json(), { user: "carol", calls: 1 });
      assert.deepEqual(await r2.json(), { user: "carol", calls: 1 });
      assert.deepEqual(await r3.json(), { user: "carol", calls: 1 });
    }
  );
  await wait.flush();
  // Clearing PoP Cache API proves NO stale value-LRU remained in isolate RAM!
  emptyCache.clear();
  const afterClear = await runWithCacheContext(
    {
      execCtx: wait.ctx,
      sharedCache: emptyCache.cache,
      config: { namespace: "sf" },
      isolated: true,
    },
    () =>
      serveScopedApiWithStore(
        sfReq,
        sfEv,
        { execCtx: wait.ctx, skipR2TagCheck: true },
        async () => {
          sfOriginCalls += 1;
          return jsonResponse({ user: "carol", calls: sfOriginCalls });
        }
      )
  );
  assert.equal(sfOriginCalls, 2);
  assert.deepEqual(await afterClear.json(), { user: "carol", calls: 2 });

  // 5. Multi-user Tenant DO Epoch invalidates ALL members of `org:acme` immediately!
  let tenantDoEpoch = "1";
  let tenantRev = 1;
  const callTenant = async (member: string) => {
    const req = new Request("https://app.example.com/api/org/orders", {
      headers: { "x-org": "acme", "x-member": member },
    });
    const ev = rules.evaluate(req, { secret: SECRET }, { locale: "en" });
    return runWithCacheContext(
      {
        execCtx: wait.ctx,
        sharedCache: l2.cache,
        config: { namespace: "org" },
        isolated: true,
      },
      () =>
        serveScopedApiWithStore(
          req,
          ev,
          { execCtx: wait.ctx, epoch: tenantDoEpoch, skipR2TagCheck: true },
          async () => jsonResponse({ org: "acme", rev: tenantRev })
        )
    );
  };

  const t1 = await callTenant("alice");
  await wait.flush();
  assert.equal(t1.headers.get("x-org-store"), "MISS");
  const t2 = await callTenant("bob");
  assert.equal(t2.headers.get("x-org-store"), "R2-HIT");
  assert.deepEqual(await t2.json(), { org: "acme", rev: 1 });

  // Alice mutates -> Durable Object bumps tenant epoch "1" -> "2" -> teammate Bob sees rev 2 immediately!
  tenantRev = 2;
  tenantDoEpoch = "2";
  const t3 = await callTenant("bob");
  assert.equal(t3.headers.get("x-org-store"), "MISS");
  assert.deepEqual(await t3.json(), { org: "acme", rev: 2 });
});

test("Safe R2 content-hash handling: TTL-expired SWR ALWAYS renews cachedAt (no origin storm) while reporting changed=false; pre-expiry refresh skips r2.put when unchanged", async () => {
  resetDataCache();
  resetHtmlStoreState();
  resetApiStoreState();
  resetTagManifest();

  const r2 = createMockR2Bucket();
  const wait = createWaitUntilCollector();
  const events: R2RevalidationEvent[] = [];

  const htmlPolicy = () => ({
    freshSec: 60,
    staleSec: 600,
    staleIfErrorSec: 3600,
    browser: "public, max-age=0, must-revalidate",
  });

  let htmlBody = "<h1>Same HTML</h1>";
  const runHtml = (opts?: { onDemand?: boolean; skipWhenFresh?: boolean }) =>
    runWithCacheContext(
      {
        execCtx: wait.ctx,
        r2: r2.bucket,
        isOnDemandRevalidate: opts?.onDemand,
        config: { namespace: "hash" },
        isolated: true,
      },
      () =>
        serveHtmlWithStore(
          new Request("https://example.com/about"),
          {
            cacheKey: "v1:en:/about",
            versionId: "ver1",
            policyFor: htmlPolicy,
            bucket: r2.bucket,
            execCtx: wait.ctx,
            skipWriteIfUnchangedWhenFresh: opts?.skipWhenFresh,
            onRevalidated: (ev) => {
              events.push(ev);
            },
          },
          async () =>
            new Response(htmlBody, {
              headers: { "content-type": "text/html; charset=utf-8" },
            })
        )
    );

  // 1. Initial MISS writes R2 with `contentHash` (puts = 1)
  const h1 = await runHtml();
  await wait.flush();
  assert.equal(h1.headers.get("x-hash-store"), "MISS");
  assert.equal(r2.stats.puts, 1);
  const htmlKey = r2.keys()[0]!;
  assert.ok(r2.store.get(htmlKey)?.customMetadata?.contentHash);

  // 2. Pre-expiry webhook/cron refresh while STILL FRESH + UNCHANGED -> skips `r2.put()` ($0 write!)
  const hPreSame = await runHtml({ onDemand: true, skipWhenFresh: true });
  await wait.flush();
  assert.equal(hPreSame.headers.get("x-hash-store"), "MISS");
  assert.equal(
    r2.stats.puts,
    1,
    "Pre-expiry unchanged refresh must skip r2.put()!"
  );
  assert.equal(events.at(-1)?.skippedWrite, true);
  assert.equal(events.at(-1)?.changed, false);
  assert.equal(events.at(-1)?.reason, "pre-expiry");

  // 3. TTL-expired SWR (aged 120s > freshSec 60s) with UNCHANGED bytes:
  //    MUST still call `r2.put()` so `cachedAt` renews globally (preventing infinite SWR storms!),
  //    AND emits `changed: false` so callers suppress downstream `EdgeCache.purge()`!
  r2.age(htmlKey, 120);
  const hSwr = await runHtml();
  await wait.flush();
  assert.equal(hSwr.headers.get("x-hash-store"), "R2-STALE");
  assert.equal(
    r2.stats.puts,
    2,
    "TTL-expired SWR must renew cachedAt in R2 to prevent infinite cross-PoP storms!"
  );
  assert.equal(events.at(-1)?.skippedWrite, false);
  assert.equal(events.at(-1)?.changed, false);
  assert.equal(events.at(-1)?.reason, "ttl-swr");

  // Very next request is a clean R2-HIT (NOT another SWR storm!)
  const hAfterSwr = await runHtml();
  assert.equal(hAfterSwr.headers.get("x-hash-store"), "R2-HIT");

  // 4. Pre-expiry refresh when content ACTUALLY changed -> writes R2 (`puts = 3`) & emits `changed: true`!
  htmlBody = "<h1>Updated HTML v2</h1>";
  const hPreChanged = await runHtml({ onDemand: true, skipWhenFresh: true });
  await wait.flush();
  assert.equal(hPreChanged.headers.get("x-hash-store"), "MISS");
  assert.equal(r2.stats.puts, 3);
  assert.equal(events.at(-1)?.skippedWrite, false);
  assert.equal(events.at(-1)?.changed, true);

  // 5. Same invariant on `serveApiWithStore` and `readDataCache`!
  const apiEvents: R2RevalidationEvent[] = [];
  const apiR2 = createMockR2Bucket();
  const runApi = (onDemand = false) =>
    runWithCacheContext(
      {
        execCtx: wait.ctx,
        r2: apiR2.bucket,
        isOnDemandRevalidate: onDemand,
        config: { namespace: "hash" },
        isolated: true,
      },
      () =>
        serveApiWithStore(
          new Request("https://example.com/api/stats"),
          {
            mode: "edge-and-r2",
            cacheKey: "stats",
            policyFor: htmlPolicy,
            bucket: apiR2.bucket,
            execCtx: wait.ctx,
            skipWriteIfUnchangedWhenFresh: true,
            onRevalidated: (ev) => {
              apiEvents.push(ev);
            },
          },
          async () => jsonResponse({ total: 42 })
        )
    );

  await runApi(false);
  await wait.flush();
  assert.equal(apiR2.stats.puts, 1);
  // Pre-expiry unchanged skips write
  await runApi(true);
  await wait.flush();
  assert.equal(apiR2.stats.puts, 1);
  assert.equal(apiEvents.at(-1)?.skippedWrite, true);

  // DataCache pre-expiry unchanged skips L3 R2 write
  const dataR2 = createMockR2Bucket();
  const dataEvents: R2RevalidationEvent[] = [];
  await runWithCacheContext(
    { execCtx: wait.ctx, r2: dataR2.bucket, isolated: true },
    () =>
      readDataCache("stats:global", async () => ({ count: 7 }), {
        life: "hours",
        skipWriteIfUnchangedWhenFresh: true,
        onRevalidated: (ev) => {
          dataEvents.push(ev);
        },
      })
  );
  await wait.flush();
  assert.equal(dataR2.stats.puts, 1);

  await runWithCacheContext(
    {
      execCtx: wait.ctx,
      r2: dataR2.bucket,
      isOnDemandRevalidate: true,
      isolated: true,
    },
    () =>
      readDataCache("stats:global", async () => ({ count: 7 }), {
        life: "hours",
        skipWriteIfUnchangedWhenFresh: true,
        onRevalidated: (ev) => {
          dataEvents.push(ev);
        },
      })
  );
  await wait.flush();
  assert.equal(dataR2.stats.puts, 1);
  assert.equal(dataEvents.at(-1)?.skippedWrite, true);
  assert.equal(dataEvents.at(-1)?.changed, false);
});

test("Preview cache isolation (REMIX_CACHE_ENV), CORS-safe smart Vary scrubbing, maxBodyBytes OOM guard, and SWR Queue offload", async () => {
  resetHtmlStoreState();
  resetApiStoreState();
  resetTagManifest();

  // 1. Preview vs Production isolation on `crossVersionCache: true` `EdgeCache`!
  const WorkerEntrypointBase = createMockWorkerEntrypointBase();
  const r2 = createMockR2Bucket();
  let apiHits = 0;

  const app = createCloudflareRemixApp<
    { CACHE: typeof r2.bucket; REMIX_CACHE_ENV: string },
    { locale: string }
  >({
    config: { namespace: "prev" },
    resolveProps: () => ({ locale: "en" }),
    getBucket: (e) => e.CACHE,
    rules: [
      {
        name: "public-api",
        match: "/api/prices",
        kind: "api",
        storage: "edge-only",
        scope: "public-ignore-auth",
        query: "ignore",
        life: "hours",
      },
    ],
    htmlRouter: { fetch: () => new Response("no", { status: 404 }) },
    dataRouter: {
      fetch() {
        apiHits += 1;
        return jsonResponse({ env: env.REMIX_CACHE_ENV, rev: apiHits });
      },
    },
  });

  const { EdgeCache } = app.createEntrypoints(WorkerEntrypointBase);
  const env = { CACHE: r2.bucket, REMIX_CACHE_ENV: "production" };
  const runtime = createMockWorkersCacheRuntime({
    module: { default: app, EdgeCache },
    env,
  });

  const prod1 = await runtime.fetch("https://example.com/api/prices");
  assert.equal(prod1.headers.get("cf-cache-status"), "MISS");
  assert.deepEqual(await prod1.json(), { env: "production", rev: 1 });

  // Preview request MUST NOT hit or pollute production's `EdgeCache` entry!
  env.REMIX_CACHE_ENV = "preview";
  const prev1 = await runtime.fetch("https://example.com/api/prices");
  assert.equal(prev1.headers.get("cf-cache-status"), "MISS");
  assert.deepEqual(await prev1.json(), { env: "preview", rev: 2 });

  // Production entry stays untouched and warm!
  env.REMIX_CACHE_ENV = "production";
  const prod2 = await runtime.fetch("https://example.com/api/prices");
  assert.equal(prod2.headers.get("cf-cache-status"), "HIT");
  assert.deepEqual(await prod2.json(), { env: "production", rev: 1 });

  // 2. Smart Vary scrubbing: strips Cookie/Accept-Language/Accept-Encoding/*, preserves Origin ONLY on non-* CORS!
  const noisyPublic = enforceFailClosedEdgeHeaders(
    new Response("ok", {
      headers: {
        "cache-control": "public, max-age=3600",
        vary: "Cookie, Accept-Language, Accept-Encoding, User-Agent, *",
      },
    })
  );
  assert.equal(noisyPublic.headers.get("vary"), null);

  const corsMultiOrigin = enforceFailClosedEdgeHeaders(
    new Response("ok", {
      headers: {
        "cache-control": "public, max-age=3600",
        "access-control-allow-origin": "https://partner.example",
        vary: "Origin, Cookie, Accept-Encoding",
      },
    })
  );
  assert.equal(corsMultiOrigin.headers.get("vary"), "Origin");

  const corsWildcard = enforceFailClosedEdgeHeaders(
    new Response("ok", {
      headers: {
        "cache-control": "public, max-age=3600",
        "access-control-allow-origin": "*",
        vary: "Origin, Accept-Language",
      },
    })
  );
  assert.equal(corsWildcard.headers.get("vary"), null);

  const customPreserve = enforceFailClosedEdgeHeaders(
    new Response("ok", {
      headers: {
        "cache-control": "public, max-age=3600",
        vary: "X-Custom-Format, Cookie",
      },
    }),
    { preserveVaryHeaders: ["X-Custom-Format"] }
  );
  assert.equal(customPreserve.headers.get("vary"), "X-Custom-Format");

  // 3. `maxCacheableBytes` on EdgeCache fails closed to `private, no-store` for oversized responses
  const oversizedEdge = enforceFailClosedEdgeHeaders(
    new Response("huge", {
      headers: {
        "cache-control": "public, max-age=3600",
        "content-length": "50000000",
      },
    }),
    { maxCacheableBytes: 1024 }
  );
  assert.equal(oversizedEdge.headers.get("cache-control"), "private, no-store");

  // 4. R2 `maxBodyBytes` OOM guard skips buffering/writing oversized payloads cleanly
  const sizeR2 = createMockR2Bucket();
  const wait = createWaitUntilCollector();
  const bigRes = await runWithCacheContext(
    { execCtx: wait.ctx, r2: sizeR2.bucket, isolated: true },
    () =>
      serveHtmlWithStore(
        new Request("https://example.com/big"),
        {
          cacheKey: "big",
          versionId: "v1",
          bucket: sizeR2.bucket,
          execCtx: wait.ctx,
          maxBodyBytes: 64,
          policyFor: () => ({
            freshSec: 60,
            staleSec: 600,
            staleIfErrorSec: 0,
            browser: "public, max-age=0, must-revalidate",
          }),
        },
        async () =>
          new Response(`<html>${"x".repeat(200)}</html>`, {
            headers: { "content-type": "text/html; charset=utf-8" },
          })
      )
  );
  await wait.flush();
  assert.equal(bigRes.status, 200);
  assert.equal(
    sizeR2.stats.puts,
    0,
    "Oversized body must not be written to R2!"
  );

  // 5. Optional `enqueueRevalidate` Queue-offload hook bypasses 30s inline `waitUntil` rebuild on TTL-expired SWR!
  const qR2 = createMockR2Bucket();
  const queuedJobs: { key: string; url: string; reason: string }[] = [];
  let inlineRenders = 0;

  const runQueuedApi = () =>
    runWithCacheContext(
      {
        execCtx: wait.ctx,
        r2: qR2.bucket,
        config: { namespace: "q" },
        isolated: true,
      },
      () =>
        serveApiWithStore(
          new Request("https://example.com/api/heavy-report"),
          {
            mode: "edge-and-r2",
            cacheKey: "heavy-report",
            bucket: qR2.bucket,
            execCtx: wait.ctx,
            policyFor: () => ({
              freshSec: 60,
              staleSec: 600,
              staleIfErrorSec: 0,
              browser: "public, max-age=0, must-revalidate",
            }),
            enqueueRevalidate: (info) => {
              queuedJobs.push(info);
            },
          },
          async () => {
            inlineRenders += 1;
            return jsonResponse({ report: inlineRenders });
          }
        )
    );

  await runQueuedApi();
  await wait.flush();
  assert.equal(inlineRenders, 1);

  const reportKey = qR2.keys()[0]!;
  qR2.age(reportKey, 120); // expire freshSec(60)
  const staleRes = await runQueuedApi();
  await wait.flush();
  assert.equal(staleRes.headers.get("x-q-store"), "R2-STALE");
  assert.equal(inlineRenders, 1, "Queue offload must skip inline SWR rebuild!");
  assert.equal(queuedJobs.length, 1);
  assert.deepEqual(queuedJobs[0], {
    key: reportKey,
    url: "https://example.com/api/heavy-report",
    reason: "ttl-swr",
  });
});

test("Isolate micro-cache (`isolateCache`): cuts 2x EdgeCache loopback billing to 1x, coalesces 20-way bursts, handles HEAD + ETag/304, preserves UI rotation vs API survival, isolates cohorts, and evicts on 1x deduplicated purge", async () => {
  resetDataCache();
  resetHtmlStoreState();
  resetApiStoreState();
  resetScopedStoreState();
  resetTagManifest();

  const WorkerEntrypointBase = createMockWorkerEntrypointBase();
  const r2 = createMockR2Bucket();
  let htmlRenders = 0;
  let apiRenders = 0;
  let cohortRenders = 0;
  let gateRelease: (() => void) | null = null;
  let slowMode = true;

  const app = createCloudflareRemixApp<
    { CACHE: typeof r2.bucket; VER: string; SECRET: string },
    { locale: string }
  >({
    config: { namespace: "fd-l1" },
    isolateCache: { maxTtlSec: 10 },
    ruleOptions: { scopeHashSecret: (e) => e.SECRET },
    resolveProps: () => ({ locale: "en" }),
    getBucket: (e) => e.CACHE,
    getVersionId: (e) => e.VER,
    rules: [
      {
        name: "public-doc",
        match: "/guides/:slug",
        kind: "html",
        storage: "r2",
        query: { mode: "all", stripTracking: true },
        life: "hours",
        tags: ({ params }) => [`guide:${params.slug}`],
      },
      {
        name: "public-catalog",
        match: "/api/catalog",
        kind: "api",
        storage: "edge-only",
        scope: "public-ignore-auth",
        query: { mode: "all", stripTracking: true },
        life: "hours",
        tags: ["catalog"],
      },
      {
        name: "tier-pricing",
        match: "/api/tier-pricing",
        kind: "api",
        storage: "edge-only",
        scope: "segment",
        query: "ignore",
        life: "hours",
        resolveScope: ({ request }) => {
          const m = /(?:^|;\s*)tier=(pro|free)/.exec(
            request.headers.get("cookie") ?? ""
          );
          return m ? { id: `tier:${m[1]}` } : null;
        },
      },
      {
        name: "purge-action",
        match: "/actions/purge-guide",
        kind: "private",
        methods: ["POST"],
      },
    ],
    htmlRouter: {
      async fetch() {
        if (slowMode) {
          await new Promise<void>((resolve) => {
            gateRelease = resolve;
          });
        }
        htmlRenders += 1;
        return new Response(`<h1>Guide #${htmlRenders}</h1>`, {
          headers: {
            "content-type": "text/html; charset=utf-8",
            etag: `W/"guide-${htmlRenders}"`,
          },
        });
      },
    },
    dataRouter: {
      fetch(req) {
        const { pathname } = new URL(req.url);
        if (pathname === "/api/tier-pricing") {
          cohortRenders += 1;
          return jsonResponse({ tierRender: cohortRenders });
        }
        apiRenders += 1;
        return jsonResponse({ apiRender: apiRenders });
      },
    },
    privateRouter: {
      async fetch() {
        await revalidateTag("guide:cotton", { mode: "purge" });
        return jsonResponse({ purged: true });
      },
    },
  });

  assert.ok(app.isolateCache);
  const { EdgeCache } = app.createEntrypoints(WorkerEntrypointBase);
  const env = {
    CACHE: r2.bucket,
    VER: "deploy-001",
    SECRET: "front-door-cohort-secret-32-chars!",
  };
  const runtime = createMockWorkersCacheRuntime({
    module: { default: app, EdgeCache },
    env,
  });

  // 1. 20 concurrent cold GETs + 1 concurrent HEAD collapse into 1 EdgeCache loopback call!
  const burstPromises = Array.from({ length: 20 }, (_, i) =>
    runtime.fetch(`https://example.com/guides/cotton?utm_source=camp_${i}`)
  );
  const headPromise = runtime.fetch(
    new Request("https://example.com/guides/cotton", { method: "HEAD" })
  );
  await new Promise((r) => setTimeout(r, 5));
  (gateRelease as (() => void) | null)?.();
  slowMode = false;

  const burstResponses = await Promise.all(burstPromises);
  const headRes = await headPromise;
  await runtime.flush();

  const statuses = burstResponses.map((r) =>
    r.headers.get("x-remix-isolate-cache")
  );
  assert.equal(statuses.filter((s) => s === "MISS").length, 1);
  assert.equal(statuses.filter((s) => s === "COALESCED").length, 19);
  assert.equal(headRes.headers.get("x-remix-isolate-cache"), "COALESCED");
  assert.equal(await headRes.text(), "");
  assert.equal(htmlRenders, 1);
  assert.equal(
    runtime.stats("EdgeCache").misses,
    1,
    "21 concurrent requests must trigger only 1 EdgeCache loopback fetch!"
  );
  assert.equal(runtime.stats("EdgeCache").hits, 0);

  // 2. Subsequent hot isolate hit short-circuits BEFORE EdgeCache (0 extra EdgeCache hits!)
  const hotHit = await runtime.fetch("https://example.com/guides/cotton");
  assert.equal(hotHit.headers.get("x-remix-isolate-cache"), "HIT");
  assert.equal(await hotHit.text(), "<h1>Guide #1</h1>");
  assert.equal(runtime.stats("EdgeCache").hits, 0);
  assert.equal(runtime.stats("EdgeCache").misses, 1);

  // 3. Conditional ETag / If-None-Match returns 304 Not Modified directly at Front-Door L1
  const notMod = await runtime.fetch(
    new Request("https://example.com/guides/cotton", {
      headers: { "if-none-match": 'W/"guide-1"' },
    })
  );
  assert.equal(notMod.status, 304);
  assert.equal(notMod.headers.get("x-remix-isolate-cache"), "HIT");
  assert.equal(runtime.stats("EdgeCache").hits, 0);

  // 4. Range requests bypass Front-Door L1 safely
  const rangeRes = await runtime.fetch(
    new Request("https://example.com/guides/cotton", {
      headers: { range: "bytes=0-10" },
    })
  );
  assert.equal(rangeRes.headers.get("x-remix-isolate-cache"), "BYPASS");

  // 5. Public API survives UI deploy rotation warm in Front-Door L1 while HTML rotates cleanly!
  const apiWarm = await runtime.fetch(
    "https://example.com/api/catalog?b=2&a=1"
  );
  assert.equal(apiWarm.headers.get("x-remix-isolate-cache"), "MISS");
  assert.equal(apiRenders, 1);

  env.VER = "deploy-002";
  const apiAfterDeploy = await runtime.fetch(
    "https://example.com/api/catalog?a=1&b=2&fbclid=ad"
  );
  assert.equal(
    apiAfterDeploy.headers.get("x-remix-isolate-cache"),
    "HIT",
    "Public API must survive UI deploy warm in Front-Door L1!"
  );
  assert.equal(apiRenders, 1);

  const htmlAfterDeploy = await runtime.fetch(
    "https://example.com/guides/cotton"
  );
  await runtime.flush();
  assert.equal(htmlAfterDeploy.headers.get("x-remix-isolate-cache"), "MISS");
  assert.equal(await htmlAfterDeploy.text(), "<h1>Guide #2</h1>");

  // 6. Verified cohorts isolate strictly in Front-Door L1 and keep outward headers private
  const pro1 = await runtime.fetch(
    new Request("https://example.com/api/tier-pricing", {
      headers: { cookie: "sid=alice; tier=pro" },
    })
  );
  assert.equal(pro1.headers.get("x-remix-isolate-cache"), "MISS");
  assert.equal(
    pro1.headers.get("cache-control"),
    "private, max-age=0, must-revalidate"
  );
  const edgeHitsBeforePro2 = runtime.stats("EdgeCache").hits;
  const pro2 = await runtime.fetch(
    new Request("https://example.com/api/tier-pricing", {
      headers: { cookie: "sid=bob; tier=pro" },
    })
  );
  assert.equal(pro2.headers.get("x-remix-isolate-cache"), "HIT");
  assert.equal(
    pro2.headers.get("cache-control"),
    "private, max-age=0, must-revalidate"
  );
  assert.equal(runtime.stats("EdgeCache").hits, edgeHitsBeforePro2);

  const free1 = await runtime.fetch(
    new Request("https://example.com/api/tier-pricing", {
      headers: { cookie: "sid=carol; tier=free" },
    })
  );
  assert.equal(free1.headers.get("x-remix-isolate-cache"), "MISS");
  assert.equal(cohortRenders, 2);

  // 7. Private mutation purge evicts Front-Door L1 immediately AND dispatches 1 deduplicated EdgeCache purge
  const purgesBefore = runtime.stats("EdgeCache").purges;
  await runtime.fetch(
    new Request("https://example.com/actions/purge-guide", { method: "POST" })
  );
  assert.equal(runtime.stats("EdgeCache").purges, purgesBefore + 1);

  const afterPurge = await runtime.fetch("https://example.com/guides/cotton");
  await runtime.flush();
  assert.equal(afterPurge.headers.get("x-remix-isolate-cache"), "MISS");
  assert.equal(await afterPurge.text(), "<h1>Guide #3</h1>");
});

test("Cold-isolate O(1) Tag-Manifest Snapshot compacts K per-tag R2 reads to 1 singleflighted snapshot read and preserves prunedFloorAt safety", async () => {
  resetTagManifest();
  const r2 = createMockR2Bucket();
  const eightTags = [
    "_rt:/layout",
    "_rt:/co/layout",
    "_rt:/co/:slug/page",
    "_rt:/co/acme",
    "co",
    "co:acme",
    "cluster:portland",
    "surface:item",
  ];

  // 1. Fresh R2 bucket (no invalidations yet): 10 concurrent cold tag checks across 8 tags
  //    coalesce into ONE single `r2.get("tags/v1/_snapshot/manifest.json")` (not 80)!
  const coldResults = await runWithCacheContext({ isolated: true }, () =>
    Promise.all(
      Array.from({ length: 10 }, () =>
        evaluateTagState(eightTags, 1_000, { r2: r2.bucket, nowMs: 2_000 })
      )
    )
  );
  assert.ok(coldResults.every((s) => s === "fresh"));
  assert.equal(
    r2.stats.gets,
    1,
    "Cold isolate must perform 1 singleflighted snapshot read instead of K per-tag reads!"
  );

  // Repeat check within 15s isolate window performs 0 R2 reads
  const warmResult = await evaluateTagState(eightTags, 1_000, {
    r2: r2.bucket,
    nowMs: 3_000,
  });
  assert.equal(warmResult, "fresh");
  assert.equal(r2.stats.gets, 1);

  // 2. Invalidate `co:acme` -> persists per-tag marker AND `_snapshot/manifest.json`
  await revalidateTag("co:acme", { r2: r2.bucket });
  assert.equal(r2.store.has(buildR2TagSnapshotKey("v1")), true);
  const snapObj = await readTagManifestSnapshot({
    r2: r2.bucket,
    bypassIsolateCache: true,
  });
  assert.ok(snapObj);
  assert.ok(snapObj.entries["co:acme"]?.stale);
  const invalidatedWatermark = snapObj.lastInvalidatedAt;

  // Simulate a brand-new cold isolate waking up on another PoP
  resetTagManifest();
  r2.stats.gets = 0;

  // Entry created BEFORE invalidation is detected as `"stale"` in 1 R2 read (not 8!)
  const staleCheck = await evaluateTagState(
    eightTags,
    invalidatedWatermark - 10,
    { r2: r2.bucket, nowMs: invalidatedWatermark + 10 }
  );
  assert.equal(staleCheck, "stale");
  assert.equal(r2.stats.gets, 1);

  // Entry created AFTER `lastInvalidatedAt` short-circuits as `"fresh"` in 0 additional R2 reads
  const newerCheck = await evaluateTagState(
    [...eightTags, "brand-new-tag"],
    invalidatedWatermark + 5,
    { r2: r2.bucket, nowMs: invalidatedWatermark + 10 }
  );
  assert.equal(newerCheck, "fresh");
  assert.equal(r2.stats.gets, 1);

  // 3. Overflow pruning (`maxSnapshotEntries: 2`) advances `prunedFloorAt` monotonically:
  //    ancient entries older than `prunedFloorAt` fall back to per-tag R2 markers so invalidations are never lost!
  await new Promise((r) => setTimeout(r, 3));
  await revalidateTag("tag:mid", {
    r2: r2.bucket,
    mode: "purge",
    maxSnapshotEntries: 2,
  });
  await new Promise((r) => setTimeout(r, 3));
  await revalidateTag("tag:newest", {
    r2: r2.bucket,
    mode: "purge",
    maxSnapshotEntries: 2,
  });

  const prunedSnap = await readTagManifestSnapshot({
    r2: r2.bucket,
    bypassIsolateCache: true,
  });
  assert.ok(prunedSnap);
  assert.equal(Object.keys(prunedSnap.entries).length, 2);
  assert.equal("co:acme" in prunedSnap.entries, false);
  assert.ok(prunedSnap.prunedFloorAt >= invalidatedWatermark);

  // Cold isolate checking ancient entry tagged with evicted `co:acme` falls back to `tags/v1/co%3Aacme.json`!
  resetTagManifest();
  r2.stats.gets = 0;
  const ancientState = await evaluateTagState(
    ["co:acme"],
    invalidatedWatermark - 50,
    { r2: r2.bucket }
  );
  assert.equal(ancientState, "stale");
  assert.equal(
    r2.stats.gets,
    2,
    "1 snapshot read + 1 fallback per-tag read for entry predating prunedFloorAt"
  );

  // Cold isolate checking entry newer than `prunedFloorAt` with un-invalidated tag resolves in 1 snapshot read!
  resetTagManifest();
  r2.stats.gets = 0;
  const postFloorState = await evaluateTagState(
    ["untouched:tag"],
    prunedSnap.prunedFloorAt + 1,
    { r2: r2.bucket }
  );
  assert.equal(postFloorState, "fresh");
  assert.equal(r2.stats.gets, 1);
});

test("Unified Cookie-Epoch (__rc_ep & __u_ep): cross-surface token interoperability, [newSecret, oldSecret] rotation, sibling fallback, and fail-closed tamper/replay rejection", async () => {
  const baseNow = Date.now();
  let clock = baseNow;
  const SECRET_V1 = "cookie-epoch-v1-secret-0123456789";
  const SECRET_V2 = "cookie-epoch-v2-secret-fedcba9876";
  const ROTATED_SECRETS = [SECRET_V2, SECRET_V1] as const;

  const extractCookiePair = (setCookie: string): string =>
    setCookie.split(";")[0]?.trim() ?? "";

  const mgrV1 = createCookieEpochManager({
    secret: SECRET_V1,
    resolveSubject: (req) => req.headers.get("x-user"),
    maxAgeSeconds: 120,
    nowMs: () => clock,
  });
  const mgrRotated = createCookieEpochManager({
    secret: ROTATED_SECRETS,
    resolveSubject: (req) => req.headers.get("x-user"),
    maxAgeSeconds: 120,
    nowMs: () => clock,
  });

  // 1. Mint v1 `__rc_ep` via createCookieEpochManager under SECRET_V1 -> verify via readVerifiedUserEpochOrNull (defaulting to `__u_ep`!) under [SECRET_V2, SECRET_V1]
  const rotatedRc = await mgrV1.rotateEpoch(
    new Request("https://app.example.com/mutate", {
      method: "POST",
      headers: { "x-user": "alice" },
    })
  );
  assert.ok(rotatedRc);
  const rcCookiePair = extractCookiePair(rotatedRc.setCookie);
  assert.match(rcCookiePair, /^__rc_ep=v1\./);

  const reqWithRcEp = new Request("https://app.example.com/me", {
    headers: { "x-user": "alice", cookie: rcCookiePair },
  });
  assert.equal(
    readVerifiedUserEpochOrNull(
      reqWithRcEp,
      "alice",
      ROTATED_SECRETS,
      undefined,
      { nowMs: clock, maxAgeSec: 120 }
    ),
    rotatedRc.epoch,
    "__u_ep reader must seamlessly accept sibling __rc_ep v1.* token across rotated secrets!"
  );
  const detailedFromRc = readVerifiedUserEpochDetailed(
    reqWithRcEp,
    "alice",
    ROTATED_SECRETS,
    undefined,
    { nowMs: clock, maxAgeSec: 120 }
  );
  assert.ok(detailedFromRc);
  assert.equal(detailedFromRc.format, "v1");
  assert.equal(detailedFromRc.userEpoch, rotatedRc.userEpoch);

  // 2. Reverse direction: mint compact expiring `__u_ep` via buildUserEpochSetCookie -> resolve via createCookieEpochManager (`__rc_ep` primary)
  const mintedUEp = buildUserEpochSetCookie("alice", SECRET_V1, {
    nonce: "uep_nonce_42",
    maxAgeSec: 120,
    nowMs: clock,
  });
  const reqWithUEp = new Request("https://app.example.com/dashboard", {
    headers: {
      "x-user": "alice",
      cookie: extractCookiePair(mintedUEp.headerValue),
    },
  });
  const resolvedFromUEp = await mgrRotated.resolveRequestEpoch(reqWithUEp);
  assert.ok(resolvedFromUEp);
  assert.equal(resolvedFromUEp.epoch, "uep_nonce_42");
  assert.equal(
    resolvedFromUEp.userEpoch,
    `${rotatedRc.subjectRef}:uep_nonce_42`
  );

  // 3. Fail-closed security: tampered primary cookie MUST NOT fall back to a valid sibling cookie or `:0` baseline!
  const tamperedPrimaryReq = new Request("https://app.example.com/dashboard", {
    headers: {
      "x-user": "alice",
      cookie: `__rc_ep=v1.forged.payload.123.bad; ${extractCookiePair(mintedUEp.headerValue)}`,
    },
  });
  assert.equal(await mgrRotated.resolveRequestEpoch(tamperedPrimaryReq), null);
  assert.equal(
    readVerifiedUserEpochOrNull(
      new Request("https://app.example.com/me", {
        headers: {
          cookie: `__u_ep=tampered.9999999999.0000000000000000; ${rcCookiePair}`,
        },
      }),
      "alice",
      ROTATED_SECRETS,
      "__u_ep",
      clock
    ),
    null
  );

  // Cross-user replay (Alice's `__rc_ep` replayed by Bob) & expired timestamp rejection
  const bobReplayReq = new Request("https://app.example.com/dashboard", {
    headers: { "x-user": "bob", cookie: rcCookiePair },
  });
  assert.equal(await mgrRotated.resolveRequestEpoch(bobReplayReq), null);
  assert.equal(
    readVerifiedUserEpochOrNull(bobReplayReq, "bob", ROTATED_SECRETS),
    null
  );

  clock += 180_000; // advance 180s (> 120s maxAge)
  assert.equal(await mgrRotated.resolveRequestEpoch(reqWithRcEp), null);
  assert.equal(
    readVerifiedUserEpochOrNull(
      reqWithUEp,
      "alice",
      ROTATED_SECRETS,
      undefined,
      clock
    ),
    null
  );

  // 4. defineCacheRules (`storage: "scoped-edge"`) accepts rotated-secret `[SECRET_V2, SECRET_V1]` and sibling `__rc_ep` cookie
  clock = baseNow;
  const rules = defineCacheRules(
    [
      {
        name: "me-profile",
        match: "/api/me",
        kind: "api",
        scope: "user",
        storage: "scoped-edge",
        resolveScope: ({ request }) => {
          const uid = request.headers.get("x-user");
          return uid ? { id: uid } : null;
        },
      },
    ],
    { scopeHashSecret: ROTATED_SECRETS }
  );
  const evalHit = rules.evaluate(
    new Request("https://app.example.com/api/me", {
      headers: { "x-user": "alice", cookie: rcCookiePair },
    }),
    {},
    {}
  );
  assert.equal(evalHit.ruleName, "me-profile");
  assert.equal(evalHit.missingUserEpoch, false);
  assert.equal(evalHit.scopeEpoch, rotatedRc.epoch);
});

test("First-class ScopeEpoch in remixCache(), cache({ channel, channels, combineWithUserEpoch }), createRemixCacheMiddleware({ scopeEpoch }), and context.cache.bumpScopeEpoch()", async () => {
  resetTagManifest();
  resetHtmlStoreState();
  resetApiStoreState();
  resetScopedStoreState();

  const SECRET = "scope-epoch-first-class-secret-32c!";
  const rawScopeMock: unknown = createMockScopeEpochNamespace();
  const scopeNs: ScopeEpochNamespaceLike =
    rawScopeMock &&
    typeof rawScopeMock === "object" &&
    "namespace" in rawScopeMock
      ? (rawScopeMock as { namespace: ScopeEpochNamespaceLike }).namespace
      : (rawScopeMock as ScopeEpochNamespaceLike);

  const scopeClient = createScopeEpochClient(scopeNs);
  const cacheApi = createMockCacheApi();
  const wait = createWaitUntilCollector();

  const epochMgr = createCookieEpochManager({
    secret: SECRET,
    resolveSubject: (req) => req.headers.get("x-user"),
  });

  const rootMw = remixCache({
    sharedCache: cacheApi.cache,
    ctx: wait.ctx,
    epoch: epochMgr,
    scopeEpoch: {
      client: scopeClient,
      secret: SECRET,
      resolveScopeId: (req) => req.headers.get("x-org"),
    },
  });

  const boardCache = cache({ ttl: 300, channel: "board" });
  const billingCache = cache({ ttl: 300, channel: "billing" });
  const overviewCache = cache({ ttl: 300, channels: ["board", "members"] });
  const personalBoardCache = cache({
    ttl: 300,
    channel: "board",
    combineWithUserEpoch: true,
  });

  let boardRenders = 0;
  let billingRenders = 0;
  let overviewRenders = 0;
  let personalBoardRenders = 0;

  const dispatch = (req: Request, isSubrequest = false): Promise<Response> => {
    const invoke = (): Promise<Response> => {
      const ctx: CacheAwareMiddlewareContext = {
        request: req,
        url: new URL(req.url),
        method: req.method,
      };
      return rootMw(ctx, async () => {
        const path = ctx.url!.pathname;
        if (path === "/workspace/board" && req.method === "GET") {
          return boardCache(ctx, () => {
            boardRenders += 1;
            return new Response(`board:${boardRenders}`, {
              headers: { "content-type": "text/html; charset=utf-8" },
            });
          });
        }
        if (path === "/workspace/billing" && req.method === "GET") {
          return billingCache(ctx, () => {
            billingRenders += 1;
            return new Response(`billing:${billingRenders}`, {
              headers: { "content-type": "text/html; charset=utf-8" },
            });
          });
        }
        if (path === "/workspace/overview" && req.method === "GET") {
          return overviewCache(ctx, () => {
            overviewRenders += 1;
            return new Response(`overview:${overviewRenders}`, {
              headers: { "content-type": "text/html; charset=utf-8" },
            });
          });
        }
        if (path === "/workspace/my-board" && req.method === "GET") {
          return personalBoardCache(ctx, () => {
            personalBoardRenders += 1;
            const who = req.headers.get("x-user") ?? "anon";
            return new Response(`my-board:${who}:${personalBoardRenders}`, {
              headers: { "content-type": "text/html; charset=utf-8" },
            });
          });
        }
        if (path === "/workspace/board/move" && req.method === "POST") {
          const inv = await ctx.cache!.bumpScopeEpoch("board");
          // Render nested SSR `<Frame>` inside the SAME POST request to verify immediate ALS RYOW!
          const frameRes = await dispatch(
            new Request("https://app.example.com/workspace/board", {
              headers: {
                "x-org": req.headers.get("x-org") ?? "",
                "x-user": req.headers.get("x-user") ?? "",
                "x-remix-frame": "true",
                "x-remix-target": "board-frame",
              },
            }),
            true
          );
          const frameBody = await frameRes.text();
          return jsonResponse({
            bumped: inv.bumpedScopeEpochs,
            l1Evicted: inv.l1Evicted,
            frameBody,
            frameCache: frameRes.headers.get("x-remix-cache"),
          });
        }
        if (path === "/workspace/reset-all" && req.method === "POST") {
          const inv = await ctx.cache!.invalidate({
            scopeEpoch: { wildcard: true },
          });
          return jsonResponse({
            bumped: inv.bumpedScopeEpochs,
            l1Evicted: inv.l1Evicted,
          });
        }
        return new Response("Not Found", { status: 404 });
      });
    };

    if (isSubrequest) {
      return invoke();
    }
    return runWithCacheRuntime(
      { ctx: wait.ctx, buildVersion: "v1", sharedCache: cacheApi.cache },
      invoke
    );
  };

  // 1. Teammates Alice and Bob in `org=acme` share `channel: "board"`, `channel: "billing"`, and `channels: ["board", "members"]`
  const aliceBoard1 = await dispatch(
    new Request("https://app.example.com/workspace/board", {
      headers: { "x-org": "acme", "x-user": "alice" },
    })
  );
  await wait.flush();
  assert.equal(aliceBoard1.headers.get("x-remix-cache"), "MISS");
  assert.equal(
    aliceBoard1.headers.get("cache-control"),
    "private, max-age=0, must-revalidate"
  );
  assert.equal(await aliceBoard1.text(), "board:1");

  const bobBoard1 = await dispatch(
    new Request("https://app.example.com/workspace/board", {
      headers: { "x-org": "acme", "x-user": "bob" },
    })
  );
  assert.equal(bobBoard1.headers.get("x-remix-cache"), "L1-HIT");
  assert.equal(await bobBoard1.text(), "board:1");

  // Other tenant `org=beta` is strictly isolated
  const betaBoard1 = await dispatch(
    new Request("https://app.example.com/workspace/board", {
      headers: { "x-org": "beta", "x-user": "mallory" },
    })
  );
  await wait.flush();
  assert.equal(betaBoard1.headers.get("x-remix-cache"), "MISS");
  assert.equal(await betaBoard1.text(), "board:2");

  // Warm `billing`, `overview` (composite), and `my-board` (combineWithUserEpoch) for `acme`
  const bill1 = await dispatch(
    new Request("https://app.example.com/workspace/billing", {
      headers: { "x-org": "acme", "x-user": "alice" },
    })
  );
  const ov1 = await dispatch(
    new Request("https://app.example.com/workspace/overview", {
      headers: { "x-org": "acme", "x-user": "alice" },
    })
  );
  const myAlice1 = await dispatch(
    new Request("https://app.example.com/workspace/my-board", {
      headers: { "x-org": "acme", "x-user": "alice" },
    })
  );
  const myBob1 = await dispatch(
    new Request("https://app.example.com/workspace/my-board", {
      headers: { "x-org": "acme", "x-user": "bob" },
    })
  );
  await wait.flush();
  assert.equal(bill1.headers.get("x-remix-cache"), "MISS");
  assert.equal(ov1.headers.get("x-remix-cache"), "MISS");
  assert.equal(await myAlice1.text(), "my-board:alice:1");
  assert.equal(await myBob1.text(), "my-board:bob:2");

  // 2. Alice mutates `"board"` -> bumps ONLY `"board"`, delivers same-request POST->render() RYOW,
  //    invalidates `board` + `overview` + `my-board`, and leaves `billing` & `org=beta` warm in L1!
  const moveRes = await dispatch(
    new Request("https://app.example.com/workspace/board/move", {
      method: "POST",
      headers: { "x-org": "acme", "x-user": "alice" },
    })
  );
  await wait.flush();
  assert.equal(moveRes.headers.get("cache-control"), "private, no-store");
  const moveJson = (await moveRes.json()) as {
    bumped: Record<string, Record<string, string>>;
    l1Evicted: number;
    frameBody: string;
    frameCache: string;
  };
  assert.ok(moveJson.bumped.acme?.board);
  assert.notEqual(moveJson.bumped.acme?.board, "0");
  assert.equal(moveJson.frameCache, "MISS");
  assert.equal(moveJson.frameBody, "board:3");
  assert.ok(moveJson.l1Evicted >= 4);

  // `billing` on `acme` and `board` on `beta` MUST remain `L1-HIT` (zero collateral eviction!)
  const billStillWarm = await dispatch(
    new Request("https://app.example.com/workspace/billing", {
      headers: { "x-org": "acme", "x-user": "bob" },
    })
  );
  assert.equal(billStillWarm.headers.get("x-remix-cache"), "L1-HIT");
  assert.equal(await billStillWarm.text(), "billing:1");

  const betaStillWarm = await dispatch(
    new Request("https://app.example.com/workspace/board", {
      headers: { "x-org": "beta", "x-user": "mallory" },
    })
  );
  assert.equal(betaStillWarm.headers.get("x-remix-cache"), "L1-HIT");

  // `overview` (composite `board+members`) and `my-board` (combineWithUserEpoch) both MISS cleanly!
  const ovAfterBoardBump = await dispatch(
    new Request("https://app.example.com/workspace/overview", {
      headers: { "x-org": "acme", "x-user": "bob" },
    })
  );
  const myBobAfterBoardBump = await dispatch(
    new Request("https://app.example.com/workspace/my-board", {
      headers: { "x-org": "acme", "x-user": "bob" },
    })
  );
  await wait.flush();
  assert.equal(ovAfterBoardBump.headers.get("x-remix-cache"), "MISS");
  assert.equal(await ovAfterBoardBump.text(), "overview:2");
  assert.equal(myBobAfterBoardBump.headers.get("x-remix-cache"), "MISS");
  assert.equal(await myBobAfterBoardBump.text(), "my-board:bob:3");

  // 3. O(1) Wildcard floor bump (`scopeEpoch: { wildcard: true }`) evicts all remaining `acme` channels (`billing`)
  const wildcardRes = await dispatch(
    new Request("https://app.example.com/workspace/reset-all", {
      method: "POST",
      headers: { "x-org": "acme", "x-user": "alice" },
    })
  );
  assert.equal(wildcardRes.status, 200);
  const billAfterWildcard = await dispatch(
    new Request("https://app.example.com/workspace/billing", {
      headers: { "x-org": "acme", "x-user": "alice" },
    })
  );
  await wait.flush();
  assert.equal(billAfterWildcard.headers.get("x-remix-cache"), "MISS");
  assert.equal(await billAfterWildcard.text(), "billing:2");

  // 4. createRemixCacheMiddleware({ scopeEpoch }) auto-resolves `scope-private` channel epochs & supports `context.cache.bumpScopeEpoch()`
  const WorkerEntrypointBase = createMockWorkerEntrypointBase();
  const r2 = createMockR2Bucket();
  let docsRenders = 0;

  const mw = createRemixCacheMiddleware<
    { CACHE: typeof r2.bucket; SCOPE_DO: ScopeEpochNamespaceLike },
    Record<string, string>
  >({
    secret: [SECRET, "retired-old-secret-0123456789abcd"],
    scopeEpoch: (e) => e.SCOPE_DO,
    resolveUser: (req) => {
      const uid = req.headers.get("x-user");
      const org = req.headers.get("x-org");
      return uid ? { userId: uid, tenantId: org } : null;
    },
    classify: (url, { request }) => {
      if (url.pathname === "/docs/team") {
        const org = request.headers.get("x-org") ?? "";
        return { lane: "scope-private", scopeId: org, channel: "docs" };
      }
      return "uncached";
    },
  });

  const runRouter = (req: Request): Promise<Response> => {
    const ctx: CacheAwareMiddlewareContext = {
      request: req,
      url: new URL(req.url),
      headers: new Headers(),
    };
    return mw(ctx, async () => {
      if (req.method === "POST" && ctx.url!.pathname === "/docs/team") {
        await ctx.cache!.bumpScopeEpoch("docs");
        return jsonResponse({ ok: true });
      }
      docsRenders += 1;
      return new Response(`team-docs:${docsRenders}`, {
        headers: {
          "content-type": "text/html; charset=utf-8",
          "cdn-cache-control": "public, max-age=120",
        },
      });
    });
  };

  const app = createCloudflareRemixApp<
    { CACHE: typeof r2.bucket; SCOPE_DO: ScopeEpochNamespaceLike },
    Record<string, string>
  >({
    resolveProps: () => ({}),
    getBucket: (e) => e.CACHE,
    rules: [
      {
        name: "team-docs",
        match: "/docs/team",
        kind: "html",
        scope: "tenant",
        storage: "scoped-edge",
        life: "minutes",
      },
    ],
    htmlRouter: { fetch: runRouter },
    privateRouter: { fetch: runRouter },
  });
  const { EdgeCache } = app.createEntrypoints(WorkerEntrypointBase);
  const runtime = createMockWorkersCacheRuntime({
    module: {
      default: {
        fetch: (req, env, ctx) =>
          runWithCacheContext({ execCtx: ctx, runtimeEnv: env }, () =>
            runRouter(req)
          ),
      },
      EdgeCache,
    },
    env: { CACHE: r2.bucket, SCOPE_DO: scopeNs },
  });

  const d1 = await runWithCacheContext(
    {
      runtimeEnv: { CACHE: r2.bucket, SCOPE_DO: scopeNs },
      isolated: true,
    },
    () =>
      runtime.fetch(
        new Request("https://app.example.com/docs/team", {
          headers: { "x-org": "acme", "x-user": "alice" },
        })
      )
  );
  assert.equal(await d1.text(), "team-docs:1");

  const d2 = await runWithCacheContext(
    {
      runtimeEnv: { CACHE: r2.bucket, SCOPE_DO: scopeNs },
      isolated: true,
    },
    () =>
      runtime.fetch(
        new Request("https://app.example.com/docs/team", {
          headers: { "x-org": "acme", "x-user": "bob" },
        })
      )
  );
  assert.equal(await d2.text(), "team-docs:1");
  assert.equal(docsRenders, 1);

  await runWithCacheContext(
    {
      runtimeEnv: { CACHE: r2.bucket, SCOPE_DO: scopeNs },
      isolated: true,
    },
    () =>
      runtime.fetch(
        new Request("https://app.example.com/docs/team", {
          method: "POST",
          headers: { "x-org": "acme", "x-user": "alice" },
        })
      )
  );

  const d3 = await runWithCacheContext(
    {
      runtimeEnv: { CACHE: r2.bucket, SCOPE_DO: scopeNs },
      isolated: true,
    },
    () =>
      runtime.fetch(
        new Request("https://app.example.com/docs/team", {
          headers: { "x-org": "acme", "x-user": "bob" },
        })
      )
  );
  assert.equal(await d3.text(), "team-docs:2");
  assert.equal(docsRenders, 2);
});
