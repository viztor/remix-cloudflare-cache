import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { test } from "vite-plus/test";

import { createExampleWorkerApp } from "../examples/01-cloudflare-worker-full.ts";
import { demonstrateDynamicPageKeying } from "../examples/02-dynamic-pages-and-rules.ts";
import { createScopedApiEngine } from "../examples/03-per-user-and-tenant-api-cache.ts";
import { createOutboundApiExamples } from "../examples/04-outbound-api-calls.ts";
import {
  buildPublicHeadersFile,
  servePrerenderedGuide,
} from "../examples/05-static-assets-and-prerender.ts";
import {
  buildDeterministicLlmRequestHeaders,
  createJwksMicroCache,
  createTenantConfigStore,
  queryWithD1Session,
  readAiGatewayCacheStatus,
} from "../examples/06-platform-caches-kv-d1-ai.ts";
import {
  createProducerPlatformService,
  createSiblingConsumerWorker,
} from "../examples/07-platform-interaction-mesh.ts";
import { createI18nServerActionApp } from "../examples/08-server-actions-revalidate-path-i18n.ts";
import {
  buildDualDeployConfigs,
  createZeroBoilerplateWorkerModule,
} from "../examples/09-zero-boilerplate-entrypoints-and-dual-deploy.ts";
import { createFrameAndPprExample } from "../examples/10-remix-frames-and-ppr-streaming.ts";
import { runNoViteCloudflareBuild } from "../examples/11-no-vite-remix-assets-precompile.ts";
import {
  buildExample12CfConfig,
  createExample12WorkerModule,
} from "../examples/12-remix-render-middleware-and-tenant-epoch.ts";
import {
  createTenantEpochClient,
  resetApiStoreState,
  resetFetchCache,
  resetHtmlStoreState,
  resetScopedStoreState,
} from "../src/cloudflare.ts";
import type {
  AssetFetcherLike,
  ExecutionContextLike,
  R2BucketLike,
  R2ObjectLike,
  SharedCacheLike,
} from "../src/cloudflare.ts";
import {
  buildUserEpochSetCookie,
  resetDataCache,
  resetTagManifest,
  runWithCacheContext,
  verifyRevalidationWebhook,
} from "../src/index.ts";
import {
  createMockDurableObjectBase,
  createMockR2Bucket,
  createMockTenantEpochNamespace,
  createMockWorkerEntrypointBase,
  createMockWorkersCacheRuntime,
} from "../src/testing.ts";

function createTestR2(): { bucket: R2BucketLike; keys: () => string[] } {
  const map = new Map<
    string,
    {
      bytes: Uint8Array;
      httpMetadata?: { contentType?: string };
      customMetadata?: Record<string, string>;
    }
  >();
  return {
    keys: () => [...map.keys()],
    bucket: {
      async get(key: string): Promise<R2ObjectLike | null> {
        const hit = map.get(key);
        if (!hit) return null;
        const copy = new Uint8Array(hit.bytes);
        return {
          body: new ReadableStream({
            start(c) {
              c.enqueue(copy);
              c.close();
            },
          }),
          async text() {
            return new TextDecoder().decode(copy);
          },
          httpMetadata: hit.httpMetadata,
          customMetadata: hit.customMetadata
            ? { ...hit.customMetadata }
            : undefined,
        };
      },
      async put(key, value, options) {
        const bytes =
          typeof value === "string"
            ? new TextEncoder().encode(value)
            : value instanceof ArrayBuffer
              ? new Uint8Array(value.slice(0))
              : new Uint8Array(await new Response(value).arrayBuffer());
        map.set(key, {
          bytes,
          httpMetadata: options?.httpMetadata,
          customMetadata: options?.customMetadata
            ? { ...options.customMetadata }
            : undefined,
        });
      },
      async delete(keys) {
        for (const k of Array.isArray(keys) ? keys : [keys]) {
          map.delete(k);
        }
      },
    },
  };
}

function createWaitUntil(): {
  ctx: ExecutionContextLike;
  flush: () => Promise<void>;
} {
  const q: Promise<unknown>[] = [];
  return {
    ctx: { waitUntil: (p) => void q.push(p) },
    async flush() {
      while (q.length > 0) {
        await Promise.allSettled(q.splice(0));
      }
    },
  };
}

function createMemoryCacheApi(): SharedCacheLike {
  const entries = new Map<
    string,
    { body: string; headers: [string, string][] }
  >();
  return {
    async match(req) {
      const hit = entries.get(req.url);
      return hit ? new Response(hit.body, { headers: hit.headers }) : undefined;
    },
    async put(req, res) {
      entries.set(req.url, {
        body: await res.text(),
        headers: [...res.headers.entries()],
      });
    },
    async delete(req) {
      return entries.delete(req.url);
    },
  };
}

test("Example 01: Full 3-entrypoint Worker app coordinates HTML, Public API (survives UI deploy), Per-User API, and O(1) revalidateTag", async () => {
  resetDataCache();
  resetHtmlStoreState();
  resetApiStoreState();
  resetScopedStoreState();
  resetTagManifest();

  const r2 = createTestR2();
  const wait = createWaitUntil();
  const companies = new Map([["bluebird", { name: "Bluebird Item", rev: 1 }]]);
  const savedByUser = new Map([
    ["alice", ["bluebird"]],
    ["bob", ["other-item"]],
  ]);
  const assets: AssetFetcherLike = {
    async fetch(input) {
      const url = new URL(typeof input === "string" ? input : input.url);
      if (url.pathname === "/__prerender/item/en/guides/verify.html") {
        return new Response("<h1>Prerendered Guide</h1>", {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      }
      return new Response("Not Found", { status: 404 });
    },
  };

  const app = createExampleWorkerApp({ companies, savedByUser });
  const envV1 = {
    ASSETS: assets,
    CACHE_BUCKET: r2.bucket,
    CF_VERSION_METADATA: { id: "ui-deploy-1" },
    SESSION_SECRET: "example-hmac-secret",
  };

  // 1. Tier 1 prerendered static guide
  const guide = await app.fetch(
    new Request("https://www.catalog.example/guides/verify"),
    envV1,
    wait.ctx
  );
  assert.equal(guide.headers.get("x-myapp-store"), "PRERENDER");
  assert.equal(await guide.text(), "<h1>Prerendered Guide</h1>");

  // 2. HTML profile (MISS -> R2-HIT) & Badge SVG (MISS -> R2-HIT under api/v1/)
  const html1 = await app.fetch(
    new Request("https://www.catalog.example/co/bluebird"),
    envV1,
    wait.ctx
  );
  const badge1 = await app.fetch(
    new Request("https://www.catalog.example/badge/bluebird.svg"),
    envV1,
    wait.ctx
  );
  await wait.flush();
  assert.equal(html1.headers.get("x-myapp-store"), "MISS");
  assert.equal(badge1.headers.get("x-myapp-store"), "MISS");
  assert.match(await html1.text(), /rev 1/);
  assert.equal(await badge1.text(), "<svg>Bluebird Item:r1</svg>");

  // 3. New UI deploy (`ui-deploy-2`): HTML starts fresh (`MISS`), while Badge SVG SURVIVES (`R2-HIT`)!
  const envV2 = { ...envV1, CF_VERSION_METADATA: { id: "ui-deploy-2" } };
  const htmlAfterDeploy = await app.fetch(
    new Request("https://www.catalog.example/co/bluebird"),
    envV2,
    wait.ctx
  );
  const badgeAfterDeploy = await app.fetch(
    new Request("https://www.catalog.example/badge/bluebird.svg"),
    envV2,
    wait.ctx
  );
  await wait.flush();
  assert.equal(htmlAfterDeploy.headers.get("x-myapp-store"), "MISS");
  assert.equal(badgeAfterDeploy.headers.get("x-myapp-store"), "R2-HIT");

  // 4. Admin POST edit triggers O(1) revalidateTag -> BOTH HTML profile & SVG badge regenerate rev 2!
  await new Promise((r) => setTimeout(r, 5));
  const editRes = await app.fetch(
    new Request("https://www.catalog.example/app/co/bluebird", {
      method: "POST",
    }),
    envV2,
    wait.ctx
  );
  assert.equal(editRes.status, 200);

  const htmlRev2 = await app.fetch(
    new Request("https://www.catalog.example/co/bluebird"),
    envV2,
    wait.ctx
  );
  const badgeRev2 = await app.fetch(
    new Request("https://www.catalog.example/badge/bluebird.svg"),
    envV2,
    wait.ctx
  );
  assert.match(await htmlRev2.text(), /rev 2/);
  assert.equal(await badgeRev2.text(), "<svg>Bluebird Item:r2</svg>");

  // 5. Per-user saved API isolates Alice vs Bob and invalidates ONLY Alice on POST
  const alice1 = await app.fetch(
    new Request("https://www.catalog.example/api/me/saved", {
      headers: { cookie: "__session=user_alice" },
    }),
    envV2,
    wait.ctx
  );
  const bob1 = await app.fetch(
    new Request("https://www.catalog.example/api/me/saved", {
      headers: { cookie: "__session=user_bob" },
    }),
    envV2,
    wait.ctx
  );
  await wait.flush();
  assert.deepEqual(await alice1.json(), {
    userId: "alice",
    saved: ["bluebird"],
  });
  assert.deepEqual(await bob1.json(), {
    userId: "bob",
    saved: ["other-item"],
  });

  await new Promise((r) => setTimeout(r, 5));
  await app.fetch(
    new Request("https://www.catalog.example/api/me/saved", {
      method: "POST",
      headers: {
        cookie: "__session=user_alice",
        "content-type": "application/json",
      },
      body: JSON.stringify({ slug: "new-item" }),
    }),
    envV2,
    wait.ctx
  );

  const alice2 = await app.fetch(
    new Request("https://www.catalog.example/api/me/saved", {
      headers: { cookie: "__session=user_alice" },
    }),
    envV2,
    wait.ctx
  );
  const bob2 = await app.fetch(
    new Request("https://www.catalog.example/api/me/saved", {
      headers: { cookie: "__session=user_bob" },
    }),
    envV2,
    wait.ctx
  );
  assert.deepEqual(await alice2.json(), {
    userId: "alice",
    saved: ["bluebird", "new-item"],
  });
  assert.equal(bob2.headers.get("x-myapp-store"), "R2-HIT");
});

test("Example 02: Dynamic page name keying normalizes CJK slugs, facets, locales, and long overflow keys", () => {
  const result = demonstrateDynamicPageKeying();
  assert.equal(result.cjkSameKey, true);
  assert.notEqual(result.enProfile.cacheKey, result.zhProfile.cacheKey);
  assert.ok(result.enProfile.tags.includes("co:bluebird"));
  assert.ok(result.zhProfile.tags.includes("co:bluebird"));
  assert.equal(result.dirCollapsedToSameKey, true);
  assert.ok(result.longKeyBytes <= 200);
  assert.ok(result.r2Key.startsWith("html/deploy-2026-12-06/"));
});

test("Example 03: Per-user, per-tenant (with authz check), and per-segment scoped APIs stay strictly isolated", async () => {
  resetScopedStoreState();
  resetTagManifest();
  const r2 = createTestR2();
  const wait = createWaitUntil();

  const sessions: Record<
    string,
    { userId: string; orgId: string; plan: "free" | "pro" }
  > = {
    alice: { userId: "u-alice", orgId: "acme", plan: "pro" },
    bob: { userId: "u-bob", orgId: "acme", plan: "pro" },
    mallory: { userId: "u-mallory", orgId: "other-co", plan: "free" },
  };
  const engine = createScopedApiEngine((req) => {
    const who = req.headers.get("x-demo-user") ?? "";
    return sessions[who] ?? null;
  });

  const env = { CACHE_BUCKET: r2.bucket, SESSION_SECRET: "secret-3" };
  let loads = 0;

  // Alice warms org `acme` metrics -> Bob (same org) gets R2-HIT -> Mallory (wrong org) gets 401 BYPASS!
  const rAlice = await engine.handleRequest(
    new Request("https://app.example.com/api/org/acme/metrics?window=7d", {
      headers: { "x-demo-user": "alice" },
    }),
    env,
    wait.ctx,
    async (_rule, orgId) => {
      loads += 1;
      return { orgId, revenue: 5000 };
    }
  );
  await wait.flush();
  assert.equal(rAlice.headers.get("x-demo-store"), "MISS");
  assert.equal(loads, 1);

  const rBob = await engine.handleRequest(
    new Request("https://app.example.com/api/org/acme/metrics", {
      headers: { "x-demo-user": "bob" },
    }),
    env,
    wait.ctx,
    async () => {
      loads += 1;
      return { shouldNotRun: true };
    }
  );
  assert.equal(rBob.headers.get("x-demo-store"), "R2-HIT");
  assert.deepEqual(await rBob.json(), { orgId: "acme", revenue: 5000 });
  assert.equal(loads, 1);

  const rMallory = await engine.handleRequest(
    new Request("https://app.example.com/api/org/acme/metrics", {
      headers: { "x-demo-user": "mallory" },
    }),
    env,
    wait.ctx,
    async () => ({ forbidden: true })
  );
  assert.equal(rMallory.status, 401);
  assert.equal(rMallory.headers.get("x-demo-store"), "BYPASS");
});

test("Example 04: Outbound API examples exercise tiered, cf-edge, workers-cache-api, and no-store strategies", async () => {
  resetFetchCache();
  resetTagManifest();
  const r2 = createTestR2();
  const cacheApi = createMemoryCacheApi();
  const wait = createWaitUntil();

  let calls = 0;
  const examples = createOutboundApiExamples(async (input) => {
    calls += 1;
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    if (url.includes("/lookup")) {
      return Response.json({ code: "demo-A", active: true });
    }
    if (url.includes("/latest")) {
      return Response.json({ USD: 1, CNY: 7.2 });
    }
    if (url.includes("/query")) {
      return Response.json({ hits: ["cotton"] });
    }
    return Response.json({ balance: 42 * calls });
  });

  await runWithCacheContext(
    { execCtx: wait.ctx, r2: r2.bucket, sharedCache: cacheApi, isolated: true },
    async () => {
      const c1 = await examples.lookupCompany("demo-A");
      const c2 = await examples.lookupCompany("demo-A");
      assert.deepEqual(c1, { code: "demo-A", active: true });
      assert.deepEqual(c2, c1);
      assert.equal(calls, 1);

      const fx = await examples.fetchFxRates();
      assert.equal(fx.cacheStatus, "CF-EDGE");

      const s1 = await examples.searchUpstream("cotton");
      await wait.flush();
      const s2 = await examples.searchUpstream("cotton");
      assert.equal(s1.cacheStatus, "MISS");
      assert.equal(s2.cacheStatus, "HIT-L2");

      // Concurrent live balance calls within the same HTTP request still dedupe!
      const [b1, b2] = await Promise.all([
        examples.fetchLiveBalance("acct-1"),
        examples.fetchLiveBalance("acct-1"),
      ]);
      assert.equal(b1.balance, b2.balance);
    }
  );
});

test("Example 05: Static assets generates valid _headers and serves Worker-gated prerendered snapshots", async () => {
  const headersContent = buildPublicHeadersFile();
  assert.ok(headersContent.includes("/assets/*"));
  assert.ok(headersContent.includes("/fonts/*"));
  assert.ok(headersContent.includes("immutable"));

  const assets: AssetFetcherLike = {
    async fetch(input) {
      const url = new URL(typeof input === "string" ? input : input.url);
      if (url.pathname === "/__prerender/item/en/guides/canvas.html") {
        return new Response("<h1>Canvas Guide</h1>", {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      }
      return new Response("Not Found", { status: 404 });
    },
  };

  const res = await servePrerenderedGuide(
    assets,
    new Request("https://www.catalog.example/guides/canvas"),
    { surface: "item", locale: "en" }
  );
  assert.ok(res);
  assert.equal(res.headers.get("x-myapp-store"), "PRERENDER");
  assert.equal(
    res.headers.get("cdn-cache-control"),
    "public, max-age=604800, stale-while-revalidate=2592000, stale-if-error=2592000"
  );
  assert.equal(await res.text(), "<h1>Canvas Guide</h1>");
});

test("Example 06: Platform caches exercise Isolate LRU, KV/KV Instant, D1 sessions, and AI Gateway headers", async () => {
  const jwks = createJwksMicroCache();
  let loads = 0;
  const k1 = await jwks.getOrLoad("prod", async () => {
    loads += 1;
    return { keys: ["kid-1"] };
  });
  const k2 = await jwks.getOrLoad("prod", async () => {
    loads += 1;
    return { keys: ["kid-2"] };
  });
  assert.deepEqual(k1, { keys: ["kid-1"] });
  assert.deepEqual(k2, k1);
  assert.equal(loads, 1);

  const backing = new Map<string, string>();
  const tenants = createTenantConfigStore(
    {
      async get(k, opts) {
        const raw = backing.get(k);
        return raw ? (opts?.type === "json" ? JSON.parse(raw) : raw) : null;
      },
      async put(k, v) {
        backing.set(k, v);
      },
      async delete(k) {
        backing.delete(k);
      },
    },
    "classic"
  );
  await tenants.set("catalog.example", {
    tenantId: "t1",
    plan: "pro",
    featureFlags: ["ai-audit"],
  });
  assert.equal((await tenants.get("catalog.example"))?.plan, "pro");

  const d1Res = await queryWithD1Session(
    {
      withSession(bookmark) {
        return {
          getBookmark: () => `${bookmark}:next`,
          async query() {
            return [{ id: 1, slug: "bluebird" }];
          },
        };
      },
    },
    new Request("https://app.example.com/app", {
      headers: { "x-d1-bookmark": "bm-1" },
    }),
    true
  );
  assert.equal(d1Res.headers.get("x-d1-bookmark"), "bm-1:next");

  const aiHeaders = buildDeterministicLlmRequestHeaders({
    model: "gpt-4o-mini",
    normalizedPrompt: "classify paper item",
    sessionId: "agent-sess-1",
  });
  assert.equal(aiHeaders["cf-aig-cache-ttl"], "86400");
  assert.equal(aiHeaders["x-session-affinity"], "agent-sess-1");
  assert.equal(
    readAiGatewayCacheStatus(
      new Response("{}", { headers: { "cf-aig-cache-status": "HIT" } })
    ),
    "HIT"
  );
});

test("Example 07: Platform mesh coordinates Producer Public API + Cached RPC + Sibling Service Binding + HMAC webhook purges", async () => {
  resetDataCache();
  resetFetchCache();
  resetTagManifest();
  const r2 = createTestR2();
  const wait = createWaitUntil();
  const records = new Map([
    ["bluebird", { name: "Bluebird Item", tier: "silver", rev: 1 }],
  ]);
  const webhookSecret = "mesh-test-secret";

  const producer = createProducerPlatformService({
    r2: r2.bucket,
    execCtx: wait.ctx,
    records,
    webhookSecret,
  });
  const sibling = createSiblingConsumerWorker(
    producer.serviceBinding,
    webhookSecret
  );

  // 1. External static site calls Public API -> gets wildcard CORS, no Vary: Origin, and ETag -> 304 on repeat!
  const ext1 = await producer.handlePublicCompanyApi({
    request: new Request(
      "https://www.catalog.example/api/v1/companies/bluebird",
      {
        headers: { origin: "https://external-static-site.example" },
      }
    ),
    slug: "bluebird",
  });
  await wait.flush();
  assert.equal(ext1.status, 200);
  assert.equal(ext1.headers.get("access-control-allow-origin"), "*");
  assert.equal(ext1.headers.get("vary"), null);
  const etag1 = ext1.headers.get("etag");
  assert.ok(etag1);
  assert.equal(((await ext1.json()) as { tier: string }).tier, "silver");

  const ext304 = await producer.handlePublicCompanyApi({
    request: new Request(
      "https://www.catalog.example/api/v1/companies/bluebird",
      {
        headers: { "if-none-match": etag1 },
      }
    ),
    slug: "bluebird",
  });
  assert.equal(ext304.status, 304);

  // 2. Sibling Worker consumes Producer over Service Binding and caches locally
  await runWithCacheContext(
    { r2: r2.bucket, execCtx: wait.ctx, isolated: true },
    async () => {
      const s1 = await sibling.fetchCompany("bluebird");
      await wait.flush();
      assert.equal(s1.tier, "silver");
      assert.equal(s1.rev, 1);
    }
  );

  // 3. Producer updates tier -> purges local RPC/API + relays purge to Sibling Worker & External Webhook
  await new Promise((r) => setTimeout(r, 5));
  const externalReceived: string[][] = [];
  const relay = await producer.publishCompanyUpdate("bluebird", "gold", {
    siblingBinding: sibling.handleInternalRevalidate,
    externalWebhookUrl: "https://partner.example/api/revalidate",
    fetchImpl: async (input, init) => {
      const verified = await verifyRevalidationWebhook(
        new Request(input, init),
        webhookSecret
      );
      if (verified.ok) externalReceived.push(verified.payload.tags);
      return new Response("ok", { status: verified.ok ? 200 : 401 });
    },
  });
  assert.deepEqual(relay, {
    "sibling-bluebird": { ok: true, status: 200 },
    "external-partner-site": { ok: true, status: 200 },
  });
  assert.deepEqual(sibling.receivedPurges, [["co:bluebird"]]);
  assert.deepEqual(externalReceived, [["co:bluebird"]]);

  // 4. Both Producer RPC and Sibling Worker immediately observe `gold` (rev 2)!
  const rpcAfter = await producer.getCompanyRpc("bluebird");
  assert.equal(rpcAfter?.tier, "gold");
  assert.equal(rpcAfter?.rev, 2);

  await runWithCacheContext(
    { r2: r2.bucket, execCtx: wait.ctx, isolated: true },
    async () => {
      const sibAfter = await sibling.fetchCompany("bluebird");
      assert.equal(sibAfter.tier, "gold");
      assert.equal(sibAfter.rev, 2);
    }
  );
});

test("Example 08: Server Actions, single-locale vs all-locale revalidatePath, minimum-wins cacheLife, i18n redirects, and diagnostics", async () => {
  resetDataCache();
  resetHtmlStoreState();
  resetTagManifest();
  const r2 = createTestR2();
  const wait = createWaitUntil();

  let spot = 2.45;
  const companies = new Map([
    ["bluebird", { name: "Bluebird Item", zhName: "星光书店", rev: 1 }],
  ]);
  const { app, debugHandler } = createI18nServerActionApp({
    companies,
    liveSpotPrice: () => spot,
  });
  const env = {
    CACHE_BUCKET: r2.bucket,
    DEBUG_TOKEN: "secret-dbg",
    CF_VERSION_METADATA: { id: "v10" },
  };

  // 1. Redundant `/en/co/bluebird` 301 canonicalizes to `/co/bluebird`
  const redir = await app.fetch(
    new Request("https://www.example.com/en/co/bluebird"),
    env,
    wait.ctx
  );
  assert.equal(redir.status, 301);
  assert.equal(
    redir.headers.get("location"),
    "https://www.example.com/co/bluebird"
  );

  // 2. Warm both EN and ZH profiles
  const en1 = await app.fetch(
    new Request("https://www.example.com/co/bluebird"),
    env,
    wait.ctx
  );
  const zh1 = await app.fetch(
    new Request("https://www.example.com/zh/co/bluebird"),
    env,
    wait.ctx
  );
  await wait.flush();
  assert.equal(await en1.text(), "<h1>Bluebird Item (r1)</h1>");
  assert.equal(await zh1.text(), "<h1>星光书店 (r1)</h1>");

  // 3. Single-locale Chinese edit invalidates ONLY `/zh/co/bluebird` — EN stays R2-HIT!
  await new Promise((r) => setTimeout(r, 5));
  const zhEdit = await app.fetch(
    new Request("https://www.example.com/actions/edit-company", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        slug: "bluebird",
        nextName: "星光精品书店",
        onlyChinese: true,
      }),
    }),
    env,
    wait.ctx
  );
  assert.equal(
    zhEdit.headers.get("x-remix-action-revalidated"),
    "static-and-dynamic"
  );

  const enAfterZh = await app.fetch(
    new Request("https://www.example.com/co/bluebird"),
    env,
    wait.ctx
  );
  const zhAfterZh = await app.fetch(
    new Request("https://www.example.com/zh/co/bluebird"),
    env,
    wait.ctx
  );
  await wait.flush();
  assert.equal(enAfterZh.headers.get("x-i18n-demo-store"), "R2-HIT");
  assert.equal(zhAfterZh.headers.get("x-i18n-demo-store"), "MISS");
  assert.equal(await zhAfterZh.text(), "<h1>星光精品书店 (r2)</h1>");

  // 4. Full company edit calls `updateTag` + canonical `revalidatePath("/co/bluebird")` -> invalidates BOTH locales!
  await new Promise((r) => setTimeout(r, 5));
  const fullEdit = await app.fetch(
    new Request("https://www.example.com/actions/edit-company", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        slug: "bluebird",
        nextName: "Bluebird Group",
      }),
    }),
    env,
    wait.ctx
  );
  const editBody = (await fullEdit.json()) as {
    updated: { name: string; rev: number };
  };
  assert.equal(editBody.updated.name, "Bluebird Group");
  assert.equal(editBody.updated.rev, 3);

  const enAfterFull = await app.fetch(
    new Request("https://www.example.com/co/bluebird"),
    env,
    wait.ctx
  );
  const zhAfterFull = await app.fetch(
    new Request("https://www.example.com/zh/co/bluebird"),
    env,
    wait.ctx
  );
  assert.equal(enAfterFull.headers.get("x-i18n-demo-store"), "MISS");
  assert.equal(zhAfterFull.headers.get("x-i18n-demo-store"), "MISS");
  assert.equal(await enAfterFull.text(), "<h1>Bluebird Group (r3)</h1>");

  // 5. Minimum-wins cacheLife: `/market` defaults to `hours` (3600s), but nested `loadLivePrice` (`seconds`) clamps CDN-Cache-Control to 1s fresh / 59s SWR!
  spot = 2.88;
  const market = await app.fetch(
    new Request("https://www.example.com/market"),
    env,
    wait.ctx
  );
  await wait.flush();
  assert.equal(
    market.headers.get("cdn-cache-control"),
    "public, max-age=1, stale-while-revalidate=59, stale-if-error=86400"
  );

  // 6. Dynamic-only `refresh()` action returns `dynamic-only`
  const ping = await app.fetch(
    new Request("https://www.example.com/actions/ping", { method: "POST" }),
    env,
    wait.ctx
  );
  assert.equal(ping.headers.get("x-remix-action-revalidated"), "dynamic-only");

  // 7. Diagnostics endpoint fails closed without token, succeeds with token
  const denied = await debugHandler(
    new Request("https://www.example.com/_debug?path=/zh/co/bluebird"),
    env
  );
  assert.equal(denied.status, 403);
  const okDbg = await debugHandler(
    new Request("https://www.example.com/_debug?path=/zh/co/bluebird", {
      headers: { "x-debug-token": "secret-dbg" },
    }),
    env
  );
  assert.equal(okDbg.status, 200);
  const dbg = (await okDbg.json()) as {
    ruleName: string;
    locale: string;
    canonicalPath: string;
    tags: string[];
  };
  assert.equal(dbg.ruleName, "company-profile");
  assert.equal(dbg.locale, "zh");
  assert.equal(dbg.canonicalPath, "/co/bluebird");
  assert.ok(dbg.tags.includes("_rt:/co/bluebird"));
  assert.ok(dbg.tags.includes("_rt:loc:zh:/co/bluebird"));
});

test("Example 09: Zero-boilerplate 2-lane EdgeCache entrypoint, dual deploy configs, cross-deploy API survival, and binary OG PNG caching", async () => {
  resetDataCache();
  resetHtmlStoreState();
  resetApiStoreState();
  resetScopedStoreState();
  resetTagManifest();

  // 1. Both Wrangler and cf-cli configs stay strictly locked to 2-lane `EdgeCache` + `crossVersionCache: true`
  const { wranglerConfig, cfConfig } = buildDualDeployConfigs();
  assert.equal(wranglerConfig.cache.cross_version_cache, true);
  assert.equal(wranglerConfig.assets.directory, "./public");
  assert.deepEqual(wranglerConfig.assets.run_worker_first, ["/__prerender/*"]);
  assert.deepEqual(
    (cfConfig as { worker: { exports: Record<string, unknown> } }).worker
      .exports,
    {
      EdgeCache: { type: "worker", cache: { enabled: true } },
    }
  );

  // 2. End-to-end 3-lane Workers Cache + R2 + binary OG PNG + O(1) cross-lane tag purge
  const WorkerEntrypointBase = createMockWorkerEntrypointBase();
  const r2 = createMockR2Bucket();
  const ogRenders = { count: 0 };
  const pages = new Map([["bluebird", { title: "Bluebird Item", rev: 1 }]]);
  const { workerModule, audit } = createZeroBoilerplateWorkerModule(
    WorkerEntrypointBase,
    { pages, ogRenders }
  );
  assert.equal(audit.ok, true);

  const runtime = createMockWorkersCacheRuntime({
    module: workerModule,
    env: { CACHE_BUCKET: r2.bucket, CF_VERSION_METADATA: { id: "ui-v1" } },
  });

  const html1 = await runtime.fetch("https://example.com/co/bluebird");
  const og1 = await runtime.fetch("https://example.com/og/bluebird.png");
  await runtime.flush();
  assert.equal(html1.headers.get("cf-cache-status"), "MISS");
  assert.equal(og1.headers.get("cf-cache-status"), "MISS");
  assert.equal(og1.headers.get("content-type"), "image/png");
  const ogBytes1 = new Uint8Array(await og1.arrayBuffer());
  assert.deepEqual(Array.from(ogBytes1.slice(0, 4)), [0x89, 0x50, 0x4e, 0x47]);
  assert.match(new TextDecoder().decode(ogBytes1.slice(8)), /OG:bluebird:r1/);
  assert.equal(ogRenders.count, 1);

  // Repeat requests HIT Workers Cache on PageCache + DataCache without re-rendering
  const og2 = await runtime.fetch("https://example.com/og/bluebird.png");
  assert.equal(og2.headers.get("cf-cache-status"), "HIT");
  assert.equal(ogRenders.count, 1);

  // Admin mutation calls `revalidateTag("co:bluebird")` -> purges BOTH PageCache AND DataCache!
  const editRes = await runtime.fetch(
    new Request("https://example.com/admin/co/bluebird", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "Bluebird Spinning Group" }),
    })
  );
  await runtime.flush();
  assert.equal(editRes.status, 200);

  const html2 = await runtime.fetch("https://example.com/co/bluebird");
  const og3 = await runtime.fetch("https://example.com/og/bluebird.png");
  assert.equal(html2.headers.get("cf-cache-status"), "MISS");
  assert.match(await html2.text(), /Bluebird Spinning Group \(r2\)/);
  assert.equal(og3.headers.get("cf-cache-status"), "MISS");
  const ogBytes3 = new Uint8Array(await og3.arrayBuffer());
  assert.match(new TextDecoder().decode(ogBytes3.slice(8)), /OG:bluebird:r2/);
  assert.equal(ogRenders.count, 2);
});

test("Example 10: Remix 3 <Frame> rules (kind:'frame') and single-HTTP-response edge-spliced PPR", async () => {
  resetDataCache();
  resetHtmlStoreState();
  resetApiStoreState();
  resetScopedStoreState();
  resetTagManifest();

  const WorkerEntrypointBase = createMockWorkerEntrypointBase();
  const r2 = createMockR2Bucket();
  const { workerModule, getShellRenders } = createFrameAndPprExample(
    WorkerEntrypointBase,
    {
      inventory: new Map([["sketch", { name: "Sketch Book", stock: 42 }]]),
      userSaved: new Map([
        ["alice", ["sketch"]],
        ["bob", ["bluebird"]],
      ]),
    }
  );

  const runtime = createMockWorkersCacheRuntime({
    module: workerModule,
    env: {
      CACHE_BUCKET: r2.bucket,
      SESSION_SECRET: "ex10-secret",
      CF_VERSION_METADATA: { id: "ui-v1" },
    },
  });

  // 1. Public cached <Frame> fragment routes through PageCache + auto stamps `X-Robots-Tag: noindex`
  const stockFrame1 = await runtime.fetch(
    "https://example.com/frames/item/sketch/stock"
  );
  await runtime.flush();
  assert.equal(stockFrame1.headers.get("x-robots-tag"), "noindex");
  assert.equal(stockFrame1.headers.get("cf-cache-status"), "MISS");
  assert.equal(await stockFrame1.text(), '<div data-stock="42">42 rolls</div>');

  const stockFrame2 = await runtime.fetch(
    "https://example.com/frames/item/sketch/stock"
  );
  assert.equal(stockFrame2.headers.get("cf-cache-status"), "HIT");

  // 2. Per-user scoped <Frame> stays isolated per user + private + noindex
  const aliceFrame = await runtime.fetch(
    new Request("https://example.com/frames/me/saved", {
      headers: { cookie: "__session=user_alice" },
    })
  );
  const bobFrame = await runtime.fetch(
    new Request("https://example.com/frames/me/saved", {
      headers: { cookie: "__session=user_bob" },
    })
  );
  await runtime.flush();
  assert.equal(aliceFrame.headers.get("x-robots-tag"), "noindex");
  assert.match(aliceFrame.headers.get("cache-control") ?? "", /private/);
  assert.match(await aliceFrame.text(), /Saved: sketch/);
  assert.match(await bobFrame.text(), /Saved: bluebird/);

  // 3. Single-HTTP-response PPR splices cached static shell + per-user live holes in 1 stream
  const pprAlice = await runtime.fetch(
    new Request("https://example.com/ppr/item/sketch", {
      headers: { cookie: "__session=user_alice" },
    })
  );
  await runtime.flush();
  assert.equal(pprAlice.headers.get("cache-control"), "private, no-store");
  assert.match(pprAlice.headers.get("x-remix-ppr") ?? "", /holes=2/);
  const pprAliceHtml = await pprAlice.text();
  assert.match(pprAliceHtml, /<h1>Sketch Book<\/h1>/);
  assert.match(
    pprAliceHtml,
    /<template id="stock"><div data-live-stock="42">42 rolls ready<\/div><!--rmx:template-end--><\/template>/
  );
  assert.match(
    pprAliceHtml,
    /<template id="saved"><aside data-user="alice">Saved for alice: sketch<\/aside><!--rmx:template-end--><\/template>/
  );

  // Second PPR request for Bob reuses the R2-cached static shell (0 extra shell SSR renders!)
  // while streaming Bob's own live saved hole!
  const rendersAfterAlice = getShellRenders();
  const pprBob = await runtime.fetch(
    new Request("https://example.com/ppr/item/sketch", {
      headers: { cookie: "__session=user_bob" },
    })
  );
  await runtime.flush();
  assert.equal(pprBob.headers.get("x-remix-ppr"), "shell=R2-HIT;holes=2");
  assert.equal(getShellRenders(), rendersAfterAlice);
  assert.match(await pprBob.text(), /Saved for bob: bluebird/);
});

test("Example 11: Pure no-Vite Remix 3 asset precompilation + Tier 1 static prerendering", async () => {
  const outDir = await mkdtemp(join(tmpdir(), "ex11-novite-"));
  try {
    const { assetsSummary, prerenderSummary } = await runNoViteCloudflareBuild({
      outDir,
      assetServer: {
        async getAssets() {
          return [{ url: "/assets/app/client/public/entry.@h123.js" }];
        },
        async fetch() {
          return new Response("export function boot() {}", {
            headers: { "content-type": "text/javascript; charset=utf-8" },
          });
        },
        async getScriptEntry() {
          return {
            href: "/assets/app/client/public/entry.@h123.js",
            preloads: ["/assets/app/client/public/entry.@h123.js"],
            importMap: {
              imports: {
                "/assets/app/client/public/entry.js":
                  "/assets/app/client/public/entry.@h123.js",
              },
            },
          };
        },
        async getImportMap() {
          return {
            imports: {
              "/assets/app/client/public/entry.js":
                "/assets/app/client/public/entry.@h123.js",
            },
          };
        },
      },
      router: {
        fetch(req) {
          const p = new URL(req.url).pathname;
          return new Response(`<!DOCTYPE html><h1>${p}</h1>`, {
            headers: { "content-type": "text/html; charset=utf-8" },
          });
        },
      },
    });

    assert.equal(assetsSummary.filesWritten, 1);
    assert.equal(prerenderSummary.built, 2);
    assert.equal(
      existsSync(join(outDir, "assets/app/client/public/entry.@h123.js")),
      true
    );
    assert.equal(existsSync(join(outDir, "__prerender/en/about.html")), true);
    const manifest = JSON.parse(
      readFileSync(assetsSummary.manifestPath, "utf8")
    ) as { entries: Record<string, { href: string }> };
    assert.equal(
      manifest.entries["app/client/public/entry.ts"]?.href,
      "/assets/app/client/public/entry.@h123.js"
    );
  } finally {
    await rm(outDir, { recursive: true, force: true });
  }
});

test("Example 12: Remix 3 render() middleware + expiring Cookie-Epoch + SQLite TenantEpochDO multi-user invalidation", async () => {
  resetDataCache();
  resetHtmlStoreState();
  resetApiStoreState();
  resetScopedStoreState();
  resetTagManifest();

  const cfCfg = buildExample12CfConfig(true);
  assert.deepEqual(cfCfg.exports.TenantEpochDO, {
    type: "durable-object",
    storage: "sqlite",
  });
  assert.deepEqual(cfCfg.env.TENANT_EPOCH, {
    type: "durable-object",
    worker: "saas-remix-web",
    exportName: "TenantEpochDO",
  });
  assert.deepEqual(cfCfg.env.REMIX_CACHE_ENV, {
    type: "text",
    value: "preview",
  });

  const r2 = createMockR2Bucket();
  const mod = createExample12WorkerModule(
    createMockWorkerEntrypointBase(),
    createMockDurableObjectBase()
  );
  const doNs = createMockTenantEpochNamespace({
    DurableObjectClass: mod.TenantEpochDO,
  });
  const env = {
    CACHE: r2.bucket,
    TENANT_EPOCH: doNs.namespace,
    SESSION_SECRET: "ex12-secret",
    CF_VERSION_METADATA: { id: "v1" },
    REMIX_CACHE_ENV: "prod",
  };
  const runtime = createMockWorkersCacheRuntime({
    module: { default: mod.default, EdgeCache: mod.EdgeCache },
    env,
  });

  const aliceEp = buildUserEpochSetCookie("alice", env.SESSION_SECRET, {
    nonce: "ex12a001",
  });
  const bobEp = buildUserEpochSetCookie("bob", env.SESSION_SECRET, {
    nonce: "ex12b001",
  });

  // 1. Alice warms both her cart and shared org `acme` board
  const a1 = await runtime.fetch(
    new Request("https://saas.example/workspace", {
      headers: {
        cookie: `__session=alice; __org=acme; __u_ep=${aliceEp.token}`,
      },
    })
  );
  assert.equal(
    await a1.text(),
    `<ws><cart u="alice" r="1">Chair</cart>|<board org="acme" ep="0" r="1">Sprint 1</board></ws>`
  );

  // 2. Bob visits same org `acme` -> gets his own cart, HITs shared board!
  const b1 = await runtime.fetch(
    new Request("https://saas.example/workspace", {
      headers: {
        cookie: `__session=bob; __org=acme; __u_ep=${bobEp.token}`,
      },
    })
  );
  assert.equal(
    await b1.text(),
    `<ws><cart u="bob" r="2">Lamp</cart>|<board org="acme" ep="0" r="1">Sprint 1</board></ws>`
  );
  assert.equal(mod.counts.board, 1);

  // 3. Alice updates org board & bumps real TenantEpochDO -> Bob sees Sprint 2 immediately!
  mod.boards.set("acme", "Sprint 2");
  const epochs = createTenantEpochClient(env.TENANT_EPOCH);
  assert.equal(await epochs.bumpEpoch("acme"), "1");
  const b2 = await runtime.fetch(
    new Request("https://saas.example/workspace", {
      headers: {
        cookie: `__session=bob; __org=acme; __u_ep=${bobEp.token}`,
      },
    })
  );
  assert.equal(
    await b2.text(),
    `<ws><cart u="bob" r="2">Lamp</cart>|<board org="acme" ep="1" r="2">Sprint 2</board></ws>`
  );
});
