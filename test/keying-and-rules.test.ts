import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";

import { test } from "vite-plus/test";

import {
  buildAiGatewayHeaders,
  buildR2ApiKey,
  buildR2HtmlKey,
  buildR2ScopedKey,
  cachedFetchWithMeta,
  createCachedRpcMethod,
  createKvTieredCache,
  createServiceBindingClient,
  openD1ReadSession,
  readAiGatewayCacheStatus,
  resetFetchCache,
  resetScopedStoreState,
  serveScopedApiWithStore,
  withD1BookmarkHeader,
} from "../src/cloudflare.ts";
import type {
  D1DatabaseLike,
  ExecutionContextLike,
  KvNamespaceLike,
  R2BucketLike,
  R2ObjectLike,
  SharedCacheLike,
} from "../src/cloudflare.ts";
import {
  boundCacheKeyLength,
  buildDeterministicCacheKey,
  canonicalizePathname,
  canonicalizeQuery,
  computeWeakEtag,
  createIsolateLruCache,
  defineCacheRules,
  deserializeDataEnvelope,
  hashScopeIdentifier,
  hmacSha256HexSync,
  invalidateScope,
  matchRoutePattern,
  notifyDownstreamRevalidation,
  resetTagManifest,
  revalidateTag,
  runWithCacheContext,
  serializeDataEnvelope,
  sha256HexSync,
  verifyRevalidationWebhook,
  withConditionalEtag,
  withCorsApiCache,
} from "../src/index.ts";

function createMockR2() {
  const store = new Map<
    string,
    {
      bytes: Uint8Array;
      httpMetadata?: { contentType?: string };
      customMetadata?: Record<string, string>;
    }
  >();

  const bucket: R2BucketLike = {
    async get(key: string): Promise<R2ObjectLike | null> {
      const item = store.get(key);
      if (!item) return null;
      const copy = new Uint8Array(item.bytes);
      return {
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(copy);
            controller.close();
          },
        }),
        async text() {
          return new TextDecoder().decode(copy);
        },
        httpMetadata: item.httpMetadata,
        customMetadata: item.customMetadata
          ? { ...item.customMetadata }
          : undefined,
      };
    },
    async put(key, value, options) {
      let bytes: Uint8Array;
      if (typeof value === "string") {
        bytes = new TextEncoder().encode(value);
      } else if (value instanceof ArrayBuffer) {
        bytes = new Uint8Array(value.slice(0));
      } else {
        bytes = new Uint8Array(await new Response(value).arrayBuffer());
      }
      store.set(key, {
        bytes,
        httpMetadata: options?.httpMetadata,
        customMetadata: options?.customMetadata
          ? { ...options.customMetadata }
          : undefined,
      });
    },
    async delete(keys) {
      for (const k of Array.isArray(keys) ? keys : [keys]) {
        store.delete(k);
      }
    },
  };

  return {
    bucket,
    store,
    age(key: string, ageSec: number) {
      const item = store.get(key);
      assert.ok(item?.customMetadata, `Expected R2 key ${key}`);
      item.customMetadata.cachedAt = String(Date.now() - ageSec * 1000);
    },
  };
}

function createMockSharedCache() {
  const entries = new Map<
    string,
    { status: number; headers: [string, string][]; body: string }
  >();
  const cache: SharedCacheLike = {
    async match(request) {
      const found = entries.get(request.url);
      if (!found) return undefined;
      return new Response(found.body, {
        status: found.status,
        headers: found.headers,
      });
    },
    async put(request, response) {
      entries.set(request.url, {
        status: response.status,
        headers: [...response.headers.entries()],
        body: await response.text(),
      });
    },
    async delete(request) {
      return entries.delete(request.url);
    },
  };
  return { cache, entries };
}

function createWaitUntilCollector(): {
  ctx: ExecutionContextLike;
  flush: () => Promise<void>;
} {
  const pending: Promise<unknown>[] = [];
  return {
    ctx: {
      waitUntil(promise) {
        pending.push(promise);
      },
    },
    async flush() {
      while (pending.length > 0) {
        const batch = pending.splice(0);
        await Promise.allSettled(batch);
      }
    },
  };
}

test("Pure-TS sha256HexSync and hmacSha256HexSync match node:crypto bit-for-bit", () => {
  const vectors = [
    "",
    "abc",
    "catalog:v4:/co/星光书店?place=china&sort=name",
    "a".repeat(256),
  ];
  for (const input of vectors) {
    const expected = createHash("sha256").update(input, "utf8").digest("hex");
    assert.equal(sha256HexSync(input), expected);
  }

  const secrets = ["short-key", "x".repeat(120), "密钥-secret-🔑"];
  for (const secret of secrets) {
    for (const msg of vectors) {
      const expected = createHmac("sha256", secret)
        .update(msg, "utf8")
        .digest("hex");
      assert.equal(hmacSha256HexSync(secret, msg), expected);
    }
  }
});

test("canonicalizePathname & matchRoutePattern handle Unicode/CJK, traversal, suffixes, and catch-all wildcards", () => {
  // Raw UTF-8 CJK vs percent-encoded + trailing slash + double slash -> identical canonical path
  assert.equal(
    canonicalizePathname("/co/%E6%98%9F%E5%85%89//"),
    canonicalizePathname("/co/星光")
  );
  // NFD vs NFC normalization (e + combining acute vs precomposed é)
  const nfd = "/co/cafe\u0301";
  const nfc = "/co/caf\u00e9";
  assert.equal(canonicalizePathname(nfd), canonicalizePathname(nfc));

  // Traversal dot-segment resolution & encoded slash preservation
  assert.equal(canonicalizePathname("/co/../admin/./secret"), "/admin/secret");
  assert.equal(canonicalizePathname("/co/foo%2Fbar"), "/co/foo%2Fbar");
  // Malformed percent sequences do not throw
  assert.equal(canonicalizePathname("/co/%ZZbad"), "/co/%ZZbad");

  // Exact root
  assert.deepEqual(matchRoutePattern("/", "/"), { matched: true, params: {} });
  assert.deepEqual(matchRoutePattern("/", "/co"), { matched: false });

  // Named segment + lowercaseParams
  assert.deepEqual(
    matchRoutePattern("/co/:slug", "/co/Bluebird/", { lowercaseParams: true }),
    { matched: true, params: { slug: "bluebird" } }
  );

  // Suffixed param (`/badge/:slug.svg`)
  assert.deepEqual(
    matchRoutePattern("/badge/:slug.svg", "/badge/Bluebird.SVG", {
      lowercaseParams: true,
    }),
    { matched: true, params: { slug: "bluebird" } }
  );
  assert.deepEqual(matchRoutePattern("/badge/:slug.svg", "/badge/.svg"), {
    matched: false,
  });

  // Catch-all wildcard (`/places/*path`)
  assert.deepEqual(
    matchRoutePattern("/places/*path", "/places/USA/Oregon/Portland", {
      lowercaseParams: true,
    }),
    { matched: true, params: { path: "usa/oregon/portland" } }
  );
  assert.deepEqual(matchRoutePattern("/places/*path", "/places"), {
    matched: false,
  });
});

test("canonicalizeQuery enforces ignore, allowlist, defaults, lowercasing, tracking strip, and sort stability", () => {
  const messy = new URLSearchParams(
    "utm_source=google&fbclid=123&sort=relevance&page=1&place=China&evil=999&category=Books"
  );

  assert.equal(canonicalizeQuery(messy, "ignore"), "");

  assert.equal(
    canonicalizeQuery(messy, {
      mode: "allowlist",
      allow: ["place", "category", "page", "sort"],
      lowercase: ["place", "category", "sort"],
      defaults: { page: "1", sort: "relevance" },
    }),
    "category=books&place=china"
  );

  // Non-default page is retained and sorted deterministically
  const page2 = new URLSearchParams("place=china&page=2&category=books");
  assert.equal(
    canonicalizeQuery(page2, {
      mode: "allowlist",
      allow: ["place", "category", "page"],
      lowercase: true,
      defaults: { page: "1" },
    }),
    "category=books&page=2&place=china"
  );

  // `all` mode strips tracking + explicit drops and sorts
  assert.equal(
    canonicalizeQuery(
      new URLSearchParams("z=1&a=Hello&utm_medium=cpc&debug=true"),
      { mode: "all", lowercase: ["a"], drop: ["debug"] }
    ),
    "a=hello&z=1"
  );
});

test("Bounded overflow keys never return null on long CJK URLs and never collide on tail differences", () => {
  const base = `v4:item:zh:/co/${"测试超长网址的多语言示例文本".repeat(8)}`;
  const keyA = boundCacheKeyLength(`${base}-A`, 180);
  const keyB = boundCacheKeyLength(`${base}-B`, 180);

  assert.ok(new TextEncoder().encode(keyA).length <= 180);
  assert.ok(new TextEncoder().encode(keyB).length <= 180);
  assert.ok(keyA.includes("~h:"));
  assert.notEqual(keyA, keyB);

  // buildR2HtmlKey and buildR2ApiKey also stay bounded instead of returning null
  const longHtml = buildR2HtmlKey(`${base}-A`, "deploy-ver-123");
  const longHtml2 = buildR2HtmlKey(`${base}-B`, "deploy-ver-123");
  assert.ok(longHtml.startsWith("html/deploy-ver-123/"));
  assert.ok(new TextEncoder().encode(longHtml).length <= 256);
  assert.notEqual(longHtml, longHtml2);

  const longApi = buildR2ApiKey(`${base}-A`, "v1");
  assert.ok(longApi.startsWith("api/v1/"));
  assert.ok(new TextEncoder().encode(longApi).length <= 256);

  // buildDeterministicCacheKey combines dimensions cleanly
  const k = buildDeterministicCacheKey({
    generation: "v4",
    variant: ["item", "en"],
    scope: hashScopeIdentifier("user", "alice", "secret"),
    pathname: "/api/me/saved",
    query: "page=2",
  });
  assert.ok(k.startsWith("v4:item:en:user-"));
  assert.equal(k.includes("alice"), false);
});

test("Per-user and per-tenant scoped cache enforces strict isolation, HMAC keys, private browser headers, and O(1) user purge", async () => {
  resetScopedStoreState();
  resetTagManifest();
  const r2 = createMockR2();
  const l2 = createMockSharedCache();
  const collector = createWaitUntilCollector();
  const edgePurgeCalls: string[] = [];

  const rules = defineCacheRules<
    { secret: string; bucket: R2BucketLike },
    { locale: string }
  >(
    [
      {
        name: "me-saved",
        match: "/api/me/saved",
        kind: "api",
        storage: "scoped-r2",
        scope: "user",
        query: "ignore",
        resolveScope: ({ request }) => {
          const auth = request.headers.get("x-verified-user");
          return auth ? { id: auth } : null;
        },
        life: { revalidate: 300, expire: 3600 },
        tags: ["me:saved"],
      },
      {
        name: "plan-pricing",
        match: "/api/pricing",
        kind: "api",
        storage: "scoped-cache-api",
        scope: "segment",
        query: "ignore",
        resolveScope: ({ request }) => {
          const plan = request.headers.get("x-verified-plan");
          return plan ? { id: plan } : null;
        },
        life: { revalidate: 300, expire: 3600 },
      },
    ],
    {
      apiGeneration: "api-v1",
      variantFromProps: (p) => [p.locale],
      scopeHashSecret: (env) => env.secret,
    }
  );

  const env = { secret: "top-secret-hmac-key", bucket: r2.bucket };
  let aliceRev = 1;
  let bobRev = 1;
  let loaderCalls = 0;

  const callSaved = async (userId: string | null) => {
    const req = new Request("https://app.example.com/api/me/saved", {
      headers: userId ? { "x-verified-user": userId } : {},
    });
    const evaluated = rules.evaluate(req, env, { locale: "en" });
    // Scoped user routes MUST NOT route to public Workers Cache gateway
    assert.deepEqual(rules.toGatewayDecision(evaluated), { kind: "private" });

    return runWithCacheContext(
      {
        execCtx: collector.ctx,
        r2: r2.bucket,
        sharedCache: l2.cache,
        edgeInvalidators: {
          html: {
            async purge() {
              edgePurgeCalls.push("html");
            },
          },
          api: {
            async purge() {
              edgePurgeCalls.push("api");
            },
          },
        },
        config: { namespace: "demo" },
        isolated: true,
      },
      () =>
        serveScopedApiWithStore(
          req,
          evaluated,
          { bucket: r2.bucket, execCtx: collector.ctx },
          async () => {
            loaderCalls += 1;
            if (!evaluated.scopeIdentity) {
              return new Response(JSON.stringify({ error: "unauth" }), {
                status: 401,
                headers: { "content-type": "application/json" },
              });
            }
            const uid = evaluated.scopeIdentity.id;
            const rev = uid === "alice-secret-id" ? aliceRev : bobRev;
            return new Response(JSON.stringify({ uid, rev }), {
              status: 200,
              headers: { "content-type": "application/json; charset=utf-8" },
            });
          }
        )
    );
  };

  // 1. Unauthenticated request fails closed -> BYPASS, private no-store, 0 R2 objects written
  const anon = await callSaved(null);
  await collector.flush();
  assert.equal(anon.status, 401);
  assert.equal(anon.headers.get("x-demo-store"), "BYPASS");
  assert.equal(anon.headers.get("cache-control"), "private, no-store");
  assert.equal(r2.store.size, 0);

  // 2. Alice & Bob warm their own isolated caches
  const alice1 = await callSaved("alice-secret-id");
  const bob1 = await callSaved("bob-secret-id");
  await collector.flush();
  assert.equal(alice1.headers.get("x-demo-store"), "MISS");
  assert.equal(bob1.headers.get("x-demo-store"), "MISS");
  assert.deepEqual(await alice1.json(), { uid: "alice-secret-id", rev: 1 });
  assert.deepEqual(await bob1.json(), { uid: "bob-secret-id", rev: 1 });

  // Security invariants on response headers & R2 keys
  for (const res of [alice1, bob1]) {
    assert.equal(
      res.headers.get("cache-control"),
      "private, max-age=0, must-revalidate"
    );
    assert.equal(res.headers.get("cdn-cache-control"), null);
    assert.equal(res.headers.get("cloudflare-cdn-cache-control"), null);
    assert.equal(res.headers.get("cache-tag"), null);
  }
  const keys = [...r2.store.keys()];
  assert.equal(keys.length, 2);
  assert.equal(
    keys.some(
      (k) => k.includes("alice-secret-id") || k.includes("bob-secret-id")
    ),
    false
  );
  assert.ok(keys.every((k) => k.startsWith("scoped/v1/user-")));

  // 3. Repeat hits read from R2 with 0 origin calls and zero cross-user leakage
  const callsBeforeHit = loaderCalls;
  const alice2 = await callSaved("alice-secret-id");
  const bob2 = await callSaved("bob-secret-id");
  assert.equal(alice2.headers.get("x-demo-store"), "R2-HIT");
  assert.equal(bob2.headers.get("x-demo-store"), "R2-HIT");
  assert.deepEqual(await alice2.json(), { uid: "alice-secret-id", rev: 1 });
  assert.deepEqual(await bob2.json(), { uid: "bob-secret-id", rev: 1 });
  assert.equal(loaderCalls, callsBeforeHit);

  // 4. O(1) invalidateScope("user", "alice-secret-id") purges ONLY Alice, leaves Bob warm, and spends 0 edge purge quota!
  await new Promise((r) => setTimeout(r, 5));
  aliceRev = 2;
  bobRev = 2;
  await runWithCacheContext({ r2: r2.bucket, isolated: true }, async () => {
    await invalidateScope("user", "alice-secret-id");
  });
  assert.deepEqual(edgePurgeCalls, []);

  const alice3 = await callSaved("alice-secret-id");
  const bob3 = await callSaved("bob-secret-id");
  assert.equal(alice3.headers.get("x-demo-store"), "MISS");
  assert.deepEqual(await alice3.json(), { uid: "alice-secret-id", rev: 2 });
  assert.equal(bob3.headers.get("x-demo-store"), "R2-HIT");
  assert.deepEqual(await bob3.json(), { uid: "bob-secret-id", rev: 1 });

  // 5. Scoped Cache API mode (`scoped-cache-api`) also isolates segments and obeys invalidateScope()
  const callPricing = async (plan: string, price: number) => {
    const req = new Request("https://app.example.com/api/pricing", {
      headers: { "x-verified-plan": plan },
    });
    const evaluated = rules.evaluate(req, env, { locale: "en" });
    return runWithCacheContext(
      {
        execCtx: collector.ctx,
        r2: r2.bucket,
        sharedCache: l2.cache,
        config: { namespace: "demo" },
        isolated: true,
      },
      () =>
        serveScopedApiWithStore(
          req,
          evaluated,
          { bucket: r2.bucket, execCtx: collector.ctx },
          async () =>
            new Response(JSON.stringify({ plan, price }), {
              headers: { "content-type": "application/json" },
            })
        )
    );
  };

  const p1 = await callPricing("pro", 99);
  await collector.flush();
  assert.equal(p1.headers.get("x-demo-store"), "MISS");
  const p2 = await callPricing("pro", 199);
  assert.equal(p2.headers.get("x-demo-store"), "R2-HIT");
  assert.deepEqual(await p2.json(), { plan: "pro", price: 99 });

  await new Promise((r) => setTimeout(r, 5));
  await runWithCacheContext({ r2: r2.bucket, isolated: true }, () =>
    invalidateScope("segment", "pro")
  );
  const p3 = await callPricing("pro", 199);
  assert.equal(p3.headers.get("x-demo-store"), "MISS");
  assert.deepEqual(await p3.json(), { plan: "pro", price: 199 });

  // Verify buildR2ScopedKey stays bounded even for long paths
  const longScoped = buildR2ScopedKey("user-1234", "x".repeat(400), "v1");
  assert.ok(longScoped.startsWith("scoped/v1/user-1234/"));
  assert.ok(new TextEncoder().encode(longScoped).length <= 240);
});

test("Adversarial core checks: >100-tag purge batching, rate-limit resilience, lossless serializer, and >1MiB fetch body bypass", async () => {
  resetTagManifest();
  resetFetchCache();
  const r2 = createMockR2();

  // 1. 250 unique tags chunk into 3 calls (100 + 100 + 50), and a 429 on one entrypoint never aborts
  const chunks: number[] = [];
  const tags250 = Array.from({ length: 250 }, (_, i) => `tag:${i}`);
  const result = await revalidateTag(tags250, {
    mode: "invalidate",
    r2: r2.bucket,
    edgeInvalidators: {
      html: {
        async invalidate(opts) {
          chunks.push(opts.tags?.length ?? 0);
        },
      },
      api: {
        async invalidate() {
          throw new Error("429 Too Many Requests: rate limit exceeded");
        },
      },
    },
  });
  assert.deepEqual(chunks, [100, 100, 50]);
  assert.equal(result.manifestPersisted, true);
  assert.deepEqual(result.edgeResults, { html: true, api: false });

  // 2. Lossless serializer handles undefined, NaN, +/-Infinity, Date, Map, Set, marker-colliding keys, and shared DAGs
  const shared = { label: "shared-node", count: 42 };
  const complex = {
    undef: undefined,
    notANumber: Number.NaN,
    posInf: Number.POSITIVE_INFINITY,
    negInf: Number.NEGATIVE_INFINITY,
    when: new Date("2026-12-06T16:30:00.000Z"),
    map: new Map<unknown, unknown>([
      ["k1", new Set([1, 2, 3])],
      [shared, "by-ref"],
    ]),
    literalMarker: { $t: "Date", $r: 99, normal: true },
    dagA: shared,
    dagB: shared,
  };
  const encoded = serializeDataEnvelope({
    at: 123,
    tags: ["a"],
    value: complex,
  });
  const decoded = deserializeDataEnvelope<typeof complex>(encoded);
  assert.ok(decoded);
  assert.equal(decoded.value.undef, undefined);
  assert.equal(Number.isNaN(decoded.value.notANumber), true);
  assert.equal(decoded.value.posInf, Number.POSITIVE_INFINITY);
  assert.equal(decoded.value.negInf, Number.NEGATIVE_INFINITY);
  assert.equal(decoded.value.when.toISOString(), "2026-12-06T16:30:00.000Z");
  assert.deepEqual(decoded.value.dagA, shared);
  assert.deepEqual(decoded.value.dagB, shared);
  assert.deepEqual(decoded.value.literalMarker, {
    $t: "Date",
    $r: 99,
    normal: true,
  });
  assert.equal((decoded.value.map.get("k1") as Set<number>).has(2), true);

  // True circular references are rejected cleanly with TypeError
  const cyclic: Record<string, unknown> = { name: "loop" };
  cyclic.self = cyclic;
  assert.throws(
    () => serializeDataEnvelope({ at: 1, value: cyclic }),
    /circular reference/i
  );

  // 3. Oversized (> 1 MiB) POST body bypasses fetch cache cleanly without crashing
  let bigFetchCalls = 0;
  const bigBody = "x".repeat(1024 * 1024 + 64);
  const res = await cachedFetchWithMeta("https://api.example.com/upload", {
    method: "POST",
    body: bigBody,
    fetchImpl: async () => {
      bigFetchCalls += 1;
      return Response.json({ ok: true });
    },
  });
  assert.equal(res.cacheStatus, "BYPASS");
  assert.equal(bigFetchCalls, 1);
});

test("Platform cache helpers cover Isolate LRU (#5), KV Classic & Instant (#6), D1 Read Replicas (#9), and AI Gateway (#11)", async () => {
  // #5: Isolate LRU evicts least-recently-used entry and honors TTL
  const lru = createIsolateLruCache<number>({
    maxEntries: 2,
    defaultTtlMs: 5_000,
  });
  lru.set("a", 1);
  lru.set("b", 2);
  assert.equal(lru.get("a"), 1); // touches "a" -> "b" is now LRU
  lru.set("c", 3); // evicts "b"
  assert.equal(lru.get("b"), undefined);
  assert.equal(lru.get("a"), 1);
  assert.equal(lru.get("c"), 3);

  // #6a & #6b: KV Classic clamps cacheTtl >= 30s & caches L1; KV Instant omits cacheTtl and enforces size guard
  const kvLog: { op: string; key: string; cacheTtl?: number }[] = [];
  const kvStore = new Map<string, string>();
  const mockKv: KvNamespaceLike = {
    async get(key, opts) {
      kvLog.push({ op: "get", key, cacheTtl: opts?.cacheTtl });
      const raw = kvStore.get(key);
      if (raw === undefined) return null;
      return opts?.type === "json" ? JSON.parse(raw) : raw;
    },
    async put(key, val) {
      kvLog.push({ op: "put", key });
      kvStore.set(key, val);
    },
    async delete(key) {
      kvLog.push({ op: "delete", key });
      kvStore.delete(key);
    },
  };

  const classicKv = createKvTieredCache<{ plan: string }>({
    kv: mockKv,
    mode: "classic",
    keyPrefix: "t:",
    kvCacheTtlSec: 5, // must clamp up to Cloudflare's 30s minimum
  });
  await classicKv.set("acme", { plan: "pro" });
  classicKv.clearL1();
  assert.deepEqual(await classicKv.get("acme"), { plan: "pro" });
  // Second get hits L1 with 0 additional KV reads
  assert.deepEqual(await classicKv.get("acme"), { plan: "pro" });
  assert.equal(kvLog.filter((l) => l.op === "get").length, 1);
  assert.equal(kvLog.find((l) => l.op === "get")?.cacheTtl, 30);

  const instantKv = createKvTieredCache<{ flag: string }>({
    kv: mockKv,
    mode: "instant",
    maxInstantValueBytes: 1024,
  });
  await instantKv.set("kill", { flag: "off" });
  instantKv.clearL1();
  assert.deepEqual(await instantKv.get("kill"), { flag: "off" });
  assert.equal(kvLog.at(-1)?.cacheTtl, undefined);
  await assert.rejects(
    () => instantKv.set("too-big", { flag: "x".repeat(2000) }),
    /KV Instant value/
  );

  // #9: D1 Read Replicas withSession modes & causal x-d1-bookmark header
  const seenConstraints: string[] = [];
  const mockDb: D1DatabaseLike<{ getBookmark(): string }> = {
    withSession(constraint = "") {
      seenConstraints.push(constraint);
      return { getBookmark: () => "bm-seq-42" };
    },
  };
  openD1ReadSession(mockDb, { mode: "read-replica" });
  openD1ReadSession(mockDb, { mode: "primary" });
  const rywSession = openD1ReadSession(mockDb, {
    mode: "read-your-writes",
    request: new Request("https://app.example.com/me", {
      headers: { "x-d1-bookmark": "bm-seq-41" },
    }),
  });
  assert.deepEqual(seenConstraints, [
    "first-unconstrained",
    "first-primary",
    "bm-seq-41",
  ]);
  const stamped = withD1BookmarkHeader(new Response("ok"), rywSession);
  assert.equal(stamped.headers.get("x-d1-bookmark"), "bm-seq-42");

  // #11: AI Gateway response cache headers, 5-key metadata guard, & Workers AI session affinity
  const h1 = buildAiGatewayHeaders({
    cacheTtlSec: 3600,
    cacheKey: { b: 2, a: 1 },
    metadata: { op: "extract", user: "u1" },
    sessionAffinity: "sess-99",
  });
  const h2 = buildAiGatewayHeaders({
    cacheTtlSec: 3600,
    cacheKey: { a: 1, b: 2 },
  });
  assert.equal(h1["cf-aig-cache-ttl"], "3600");
  assert.equal(h1["cf-aig-cache-key"], h2["cf-aig-cache-key"]);
  assert.equal(h1["x-session-affinity"], "sess-99");
  assert.equal(h1["cf-aig-metadata"], '{"op":"extract","user":"u1"}');

  const skip = buildAiGatewayHeaders({ cacheTtlSec: 3600, skipCache: true });
  assert.equal(skip["cf-aig-skip-cache"], "true");
  assert.equal(skip["cf-aig-cache-ttl"], undefined);

  assert.throws(
    () =>
      buildAiGatewayHeaders({
        metadata: { k1: "1", k2: "2", k3: "3", k4: "4", k5: "5", k6: "6" },
      }),
    /at most 5 keys/
  );
  assert.equal(
    readAiGatewayCacheStatus(
      new Response("ok", { headers: { "cf-aig-cache-status": "HIT" } })
    ),
    "HIT"
  );
});

test("Platform interop primitives enforce ETag/304, cache-safe CORS, Service Binding modes, Cached RPC, and HMAC webhook security", async () => {
  resetTagManifest();
  resetFetchCache();
  const r2 = createMockR2();
  const collector = createWaitUntilCollector();

  // 1. ETag + 304 Not Modified
  const payload = JSON.stringify({ slug: "bluebird", rev: 1 });
  const etag = computeWeakEtag(payload);
  const first = await withConditionalEtag(
    new Request("https://api.example.com/v1/co/bluebird"),
    new Response(payload, {
      headers: {
        "content-type": "application/json",
        "cache-control": "public, max-age=60",
      },
    })
  );
  assert.equal(first.status, 200);
  assert.equal(first.headers.get("etag"), etag);

  const notModified = await withConditionalEtag(
    new Request("https://api.example.com/v1/co/bluebird", {
      headers: { "if-none-match": etag },
    }),
    new Response(payload, {
      headers: {
        "content-type": "application/json",
        "cache-control": "public, max-age=60",
      },
    })
  );
  assert.equal(notModified.status, 304);
  assert.equal(notModified.headers.get("etag"), etag);
  assert.equal(await notModified.text(), "");

  // 2. Cache-safe CORS: wildcard omits Vary: Origin; allowlist sets Vary: Origin & rejects unknown origins on preflight
  const publicHandler = withCorsApiCache(
    async () => Response.json({ ok: true }),
    { origins: "*" }
  );
  const pubRes = await publicHandler({
    request: new Request("https://api.example.com/public", {
      headers: { origin: "https://partner-site.example" },
    }),
  });
  assert.equal(pubRes.headers.get("access-control-allow-origin"), "*");
  assert.equal(pubRes.headers.get("vary"), null);

  const allowHandler = withCorsApiCache(
    async () => Response.json({ ok: true }),
    { origins: ["https://bluebird.example"], allowCredentials: true }
  );
  const allowedPre = await allowHandler({
    request: new Request("https://api.example.com/partner", {
      method: "OPTIONS",
      headers: { origin: "https://bluebird.example" },
    }),
  });
  assert.equal(allowedPre.status, 204);
  assert.equal(
    allowedPre.headers.get("access-control-allow-origin"),
    "https://bluebird.example"
  );
  assert.equal(allowedPre.headers.get("vary"), "Origin");

  const deniedPre = await allowHandler({
    request: new Request("https://api.example.com/partner", {
      method: "OPTIONS",
      headers: { origin: "https://evil.example" },
    }),
  });
  assert.equal(deniedPre.status, 403);

  // 3. ServiceBindingClient (entrypoint-cache detects CF-Cache-Status: HIT) + Cached RPC method
  let rpcCalls = 0;
  const getCompanyRpc = createCachedRpcMethod(
    {
      name: "interop-rpc-co",
      key: (slug: string) => slug,
      life: "hours",
      tags: (slug: string) => [`co:${slug}`],
      getBindings: () => ({ r2: r2.bucket, execCtx: collector.ctx }),
    },
    async (slug: string) => {
      rpcCalls += 1;
      return { slug, rev: rpcCalls };
    }
  );
  assert.deepEqual(await getCompanyRpc("demo"), { slug: "demo", rev: 1 });
  assert.deepEqual(await getCompanyRpc("demo"), { slug: "demo", rev: 1 });
  assert.equal(rpcCalls, 1);

  const sbClient = createServiceBindingClient(
    {
      async fetch() {
        return new Response(JSON.stringify({ ok: true }), {
          headers: {
            "content-type": "application/json",
            "cf-cache-status": "HIT",
          },
        });
      },
    },
    { mode: "entrypoint-cache" }
  );
  const sbHit = await sbClient.fetchWithMeta("/api/v1/health");
  assert.equal(sbHit.cacheStatus, "CF-EDGE");

  // 4. Cross-service HMAC revalidation webhook: valid passes, tampered & replayed timestamps fail!
  let capturedReq: Request | null = null;
  const secret = "mesh-shared-hmac-secret";
  const notifyRes = await notifyDownstreamRevalidation(
    [{ name: "ext", url: "https://partner.example/revalidate", secret }],
    ["co:bluebird", "co"],
    {
      mode: "purge",
      source: "catalog",
      fetchImpl: async (input, init) => {
        capturedReq = new Request(input, init);
        return new Response("ok", { status: 200 });
      },
    }
  );
  assert.deepEqual(notifyRes, { ext: { ok: true, status: 200 } });
  assert.ok(capturedReq);

  const valid = await verifyRevalidationWebhook(
    (capturedReq as Request).clone(),
    secret
  );
  assert.equal(valid.ok, true);
  if (valid.ok) {
    assert.deepEqual(valid.payload.tags, ["co:bluebird", "co"]);
    assert.equal(valid.payload.mode, "purge");
  }

  const badSig = await verifyRevalidationWebhook(
    (capturedReq as Request).clone(),
    "wrong-secret"
  );
  assert.equal(badSig.ok, false);

  const staleReplay = await verifyRevalidationWebhook(
    (capturedReq as Request).clone(),
    secret,
    { nowMs: Date.now() + 10 * 60 * 1000 }
  );
  assert.equal(staleReplay.ok, false);
});
