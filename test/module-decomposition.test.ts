import assert from "node:assert/strict";

import { test } from "vite-plus/test";

import {
  buildPrerenderAssetPath,
  cachedFetchWithMeta,
  computeResponseContentHash,
  createCachedApiClient,
  createWorkersCacheApiStore,
  isPubliclyStorableResponse,
  parseCsvTags,
  parseR2MetaNumber,
  readR2ObjectText,
  resetApiStoreState,
  resetFetchCache,
  resetHtmlStoreState,
  resetScopedStoreState,
  resolveStoreTagManifest,
  sanitizeStoreVersion,
  serveApiWithStore,
  serveHtmlWithStore,
  serveScopedApiWithStore,
} from "../src/cloudflare.ts";
import {
  buildUserEpochSetCookie,
  canonicalizePathname,
  canonicalizeQuery,
  createCookieEpochManager,
  defineCacheRules,
  fromBase64UrlBytes,
  hmacSha256HexSync,
  jsonResponse,
  matchRoutePattern,
  resetDataCache,
  resetTagManifest,
  revalidateTag,
  runWithCacheContext,
  sha256HexSync,
  timingSafeEqualAscii,
  timingSafeEqualBytes,
  toBase64UrlBytes,
} from "../src/index.ts";
import type {
  EdgePolicy,
  L1CacheAdapter,
  L1CacheLookupResult,
  SharedCacheRecord,
  TagManifestStore,
} from "../src/index.ts";
import {
  createMockAssets,
  createMockCacheApi,
  createMockR2Bucket,
  createWaitUntilCollector,
} from "../src/testing.ts";

const TEST_ORIGIN = ["https:", "//", "app.test"].join("");
const INSECURE_ORIGIN = ["http:", "//", "app.test"].join("");
const testUrl = (pathname: string): string => `${TEST_ORIGIN}${pathname}`;

function createSpyL1(maxItemBytes = 512 * 1024): {
  adapter: L1CacheAdapter;
  records: Map<string, SharedCacheRecord>;
  stats: { gets: number; sets: number };
} {
  const records = new Map<string, SharedCacheRecord>();
  const stats = { gets: 0, sets: 0 };
  const adapter: L1CacheAdapter = {
    maxItemBytes,
    get(key: string): L1CacheLookupResult | null {
      stats.gets += 1;
      const entry = records.get(key);
      return entry ? { entry, state: "fresh" } : null;
    },
    set(key: string, record: SharedCacheRecord): boolean {
      stats.sets += 1;
      if (record.body.byteLength > maxItemBytes) return false;
      records.set(key, record);
      return true;
    },
    delete(key: string): boolean {
      return records.delete(key);
    },
    invalidateTags(tags: Iterable<string>): number {
      const target = new Set(tags);
      let n = 0;
      for (const [k, v] of records) {
        if (v.tags.some((t) => target.has(t))) {
          records.delete(k);
          n += 1;
        }
      }
      return n;
    },
    deleteWhere(pred: (k: string, e: SharedCacheRecord) => boolean): number {
      let n = 0;
      for (const [k, v] of records) {
        if (pred(k, v)) {
          records.delete(k);
          n += 1;
        }
      }
      return n;
    },
    clear() {
      records.clear();
    },
  };
  return { adapter, records, stats };
}

function createInMemoryTagStore(): {
  store: TagManifestStore;
  reads: () => number;
  writes: () => number;
} {
  const map = new Map<string, string>();
  let getCalls = 0;
  let putCalls = 0;
  return {
    reads: () => getCalls,
    writes: () => putCalls,
    store: {
      async get(key) {
        getCalls += 1;
        const val = map.get(key);
        return val === undefined
          ? null
          : {
              async text() {
                return val;
              },
            };
      },
      async put(key, value) {
        putCalls += 1;
        if (typeof value === "string") {
          map.set(key, value);
        } else {
          map.set(key, await new Response(value).text());
        }
      },
    },
  };
}

test("Leaf modules (crypto.ts, url-match.ts, r2-store-utils.ts, cookie-epoch.ts): primitives, enabled:false, cross-subdomain domain/__Host- guard, and pluggable generateNonce", async () => {
  const sample = new Uint8Array([0, 1, 2, 253, 254, 255]);
  const encoded = toBase64UrlBytes(sample);
  const decoded = fromBase64UrlBytes(encoded);
  assert.ok(decoded);
  assert.equal(timingSafeEqualBytes(sample, decoded), true);
  assert.equal(
    timingSafeEqualBytes(sample, new Uint8Array([0, 1, 2, 253, 254, 0])),
    false
  );
  assert.equal(timingSafeEqualAscii("alpha", "alpha"), true);
  assert.equal(timingSafeEqualAscii("alpha", "alpHa"), false);
  assert.equal(sha256HexSync("abc").length, 64);
  assert.equal(hmacSha256HexSync("secret-key", "payload").length, 64);

  assert.equal(canonicalizePathname("/co/%E6%98%9F%E5%85%89/"), "/co/星光");
  const matched = matchRoutePattern("/badge/:slug.svg", "/badge/Travel.SVG", {
    lowercaseParams: true,
  });
  assert.deepEqual(matched, { matched: true, params: { slug: "travel" } });
  assert.equal(
    canonicalizeQuery(new URLSearchParams("utm_source=x&b=2&a=1")),
    "a=1&b=2"
  );

  assert.equal(sanitizeStoreVersion(" v2.1_beta!@# ", "v1"), "v2.1_beta");
  assert.equal(sanitizeStoreVersion("   ", "v9"), "v9");
  assert.equal(parseR2MetaNumber({ freshSec: "120" }, "freshSec"), 120);
  assert.equal(parseR2MetaNumber({ freshSec: "NaN" }, "freshSec"), null);
  assert.deepEqual(parseCsvTags(" a , b,,c "), ["a", "b", "c"]);
  assert.equal(
    await readR2ObjectText({
      body: new Response("hello-stream").body ?? undefined,
    }),
    "hello-stream"
  );
  const hashA = computeResponseContentHash(
    200,
    "application/json",
    "t1,t2",
    new TextEncoder().encode('{"ok":true}')
  );
  assert.equal(hashA.length, 64);
  assert.equal(
    isPubliclyStorableResponse(
      new Response("<h1>ok</h1>", {
        headers: { "content-type": "text/html; charset=utf-8" },
      }),
      { htmlOnlyOn200: true }
    ),
    true
  );
  assert.equal(
    isPubliclyStorableResponse(
      new Response('{"ok":true}', {
        headers: { "content-type": "application/json" },
      }),
      { htmlOnlyOn200: true }
    ),
    false
  );

  const disabledMgr = createCookieEpochManager({
    enabled: false,
    secret: "",
    resolveSubject: () => "user-1",
  });
  assert.equal(disabledMgr.enabled, false);
  assert.equal(
    await disabledMgr.resolveRequestEpoch(new Request(testUrl("/"))),
    null
  );
  assert.equal(
    await disabledMgr.rotateEpoch(
      new Request(testUrl("/"), { method: "POST" })
    ),
    null
  );

  let customNonceSeq = 0;
  const domainMgr = createCookieEpochManager({
    secret: "cookie-epoch-subdomain-secret-32c!",
    domain: ".app.test",
    path: "/app",
    generateNonce: (now) => `custom_${now}_${++customNonceSeq}`,
    nowMs: () => 1_700_000_000_000,
    resolveSubject: () => "user-42",
  });
  assert.equal(domainMgr.enabled, true);
  const rotated = await domainMgr.rotateEpoch(
    new Request(testUrl("/app/settings"), { method: "POST" })
  );
  assert.ok(rotated);
  assert.equal(rotated.epoch, "custom_1700000000000_1");
  assert.ok(rotated.setCookie.includes("Domain=.app.test"));
  assert.ok(rotated.setCookie.includes("Path=/app"));

  const hostMgr = createCookieEpochManager({
    secret: "cookie-epoch-subdomain-secret-32c!",
    cookieName: "__Host-rc_ep",
    domain: ".app.test",
    path: "/app",
    resolveSubject: () => "user-42",
  });
  const hostClear = hostMgr.clearCookie(new Request(`${INSECURE_ORIGIN}/`));
  assert.equal(hostClear.includes("Domain="), false);
  assert.equal(hostClear.includes("Path=/;"), true);
  assert.equal(hostClear.includes("Secure"), true);

  const manualSetCookie = buildUserEpochSetCookie(
    "user-42",
    "cookie-epoch-subdomain-secret-32c!",
    { domain: ".app.test" }
  );
  assert.ok(manualSetCookie.headerValue.includes("Domain=.app.test"));
});

test("defineCacheRules + serveScopedApiWithStore + createWorkersCacheApiStore: independent enabled/l2/storage/coalesce/tagManifest pluggability and false-disable-ability", async () => {
  resetDataCache();
  resetScopedStoreState();
  resetTagManifest();

  const rulesWithDisabledEntry = defineCacheRules([
    {
      enabled: false,
      name: "disabled-guide",
      match: "/guides/:slug",
      kind: "html",
      life: "hours",
    },
    {
      name: "fallback-guide",
      match: "/guides/:slug",
      kind: "html",
      life: "minutes",
    },
  ]);
  const hitFallback = rulesWithDisabledEntry.evaluate(
    new Request(testUrl("/guides/sketch")),
    {},
    {}
  );
  assert.equal(hitFallback.ruleName, "fallback-guide");

  const disabledEngine = defineCacheRules(
    [
      {
        name: "public-guide",
        match: "/guides/:slug",
        kind: "html",
        life: "hours",
      },
    ],
    { enabled: false, i18n: false }
  );
  const engineOffEval = disabledEngine.evaluate(
    new Request(testUrl("/guides/sketch")),
    {},
    {}
  );
  assert.equal(engineOffEval.ruleName, "engine-disabled");
  assert.equal(engineOffEval.kind, "private");
  assert.deepEqual(disabledEngine.toGatewayDecision(engineOffEval), {
    kind: "private",
  });

  const globalMock = createMockCacheApi();
  let globalOpenCalls = 0;
  let globalMatchCalls = 0;
  let globalPutCalls = 0;
  const prevCaches = (globalThis as { caches?: unknown }).caches;
  (globalThis as { caches?: unknown }).caches = {
    default: {
      async match(req: Request) {
        globalMatchCalls += 1;
        return globalMock.cache.match(req);
      },
      async put(req: Request, res: Response) {
        globalPutCalls += 1;
        return globalMock.cache.put(req, res);
      },
      async delete(req: Request) {
        return globalMock.cache.delete ? globalMock.cache.delete(req) : false;
      },
    },
    async open() {
      globalOpenCalls += 1;
      return globalMock.cache;
    },
  };

  try {
    const offStore = createWorkersCacheApiStore({
      cacheName: "custom-pop",
      cache: false,
    });
    const wait = createWaitUntilCollector();
    const offMatch = await offStore.matchOrFetch(
      "k1",
      async () => jsonResponse({ v: 1 }),
      { maxAgeSec: 60, waitUntil: false, execCtx: wait.ctx }
    );
    assert.equal(offMatch.hit, false);
    assert.equal(globalOpenCalls, 0);
    assert.equal(globalMatchCalls, 0);
    assert.equal(globalPutCalls, 0);

    const injectedL2 = createMockCacheApi();
    const injectedStore = createWorkersCacheApiStore({
      cacheName: "ignored-when-cache-injected",
      cache: injectedL2.cache,
    });
    const m1 = await injectedStore.matchOrFetch(
      "k1",
      async () => jsonResponse({ v: 1 }, { browserMaxAgeSec: 60 }),
      { maxAgeSec: 60, waitUntil: false }
    );
    const m2 = await injectedStore.matchOrFetch(
      "k1",
      async () => jsonResponse({ v: 2 }, { browserMaxAgeSec: 60 }),
      { maxAgeSec: 60, waitUntil: false }
    );
    assert.equal(m1.hit, false);
    assert.equal(m2.hit, true);
    assert.deepEqual(await m2.response.json(), { v: 1 });
    assert.equal(globalOpenCalls, 0);

    const scopedRules = defineCacheRules(
      [
        {
          name: "user-orders-l2",
          match: "/api/me/orders",
          kind: "api",
          scope: "user",
          storage: "scoped-cache-api",
          life: "minutes",
          tags: ["orders:u1"],
          resolveScope: () => ({ id: "u1", epoch: "1" }),
        },
        {
          name: "user-orders-r2",
          match: "/api/me/orders-r2",
          kind: "api",
          scope: "user",
          storage: "scoped-r2",
          life: "minutes",
          tags: ["orders-r2:u1"],
          resolveScope: () => ({ id: "u1", epoch: "1" }),
        },
      ],
      { scopeHashSecret: "scoped-store-test-secret-32chars!" }
    );

    const reqL2 = new Request(testUrl("/api/me/orders"));
    const evalL2 = scopedRules.evaluate(reqL2, {}, {});

    const customScopedL2 = createMockCacheApi();
    let originCalls = 0;
    const resDisabled = await serveScopedApiWithStore(
      reqL2,
      evalL2,
      { enabled: false, l2: customScopedL2.cache, execCtx: wait.ctx },
      async () => jsonResponse({ call: ++originCalls })
    );
    assert.equal(resDisabled.headers.get("x-remix-cache-store"), "BYPASS");
    assert.equal(resDisabled.headers.get("cache-control"), "private, no-store");
    assert.equal(customScopedL2.stats.puts, 0);

    const [noL2A, noL2B] = await runWithCacheContext(
      { execCtx: wait.ctx },
      () =>
        Promise.all([
          serveScopedApiWithStore(
            reqL2,
            evalL2,
            { l2: false, coalesce: false, execCtx: wait.ctx },
            async () => {
              await new Promise((r) => setTimeout(r, 5));
              return jsonResponse({ call: ++originCalls });
            }
          ),
          serveScopedApiWithStore(
            reqL2,
            evalL2,
            { l2: false, coalesce: false, execCtx: wait.ctx },
            async () => {
              await new Promise((r) => setTimeout(r, 5));
              return jsonResponse({ call: ++originCalls });
            }
          ),
        ])
    );
    assert.equal(noL2A.headers.get("x-remix-cache-store"), "BYPASS");
    assert.equal(noL2B.headers.get("x-remix-cache-store"), "BYPASS");
    assert.equal(originCalls, 3);
    assert.equal(globalOpenCalls, 0);

    const tagStore = createInMemoryTagStore();
    const missCustomL2 = await serveScopedApiWithStore(
      reqL2,
      evalL2,
      {
        l2: customScopedL2.cache,
        tagManifest: tagStore.store,
        execCtx: wait.ctx,
      },
      async () => jsonResponse({ call: ++originCalls })
    );
    await wait.flush();
    assert.equal(missCustomL2.headers.get("x-remix-cache-store"), "MISS");

    const hitCustomL2 = await serveScopedApiWithStore(
      reqL2,
      evalL2,
      {
        l2: customScopedL2.cache,
        tagManifest: tagStore.store,
        execCtx: wait.ctx,
      },
      async () => jsonResponse({ call: ++originCalls })
    );
    assert.equal(hitCustomL2.headers.get("x-remix-cache-store"), "R2-HIT");
    assert.deepEqual(await hitCustomL2.json(), { call: 4 });
    assert.equal(globalOpenCalls, 0);

    const reqR2 = new Request(testUrl("/api/me/orders-r2"));
    const evalR2 = scopedRules.evaluate(reqR2, {}, {});
    const ctxR2 = createMockR2Bucket();
    const overrideR2 = createMockR2Bucket();

    const r2OffRes = await runWithCacheContext(
      { r2: ctxR2.bucket, execCtx: wait.ctx },
      () =>
        serveScopedApiWithStore(
          reqR2,
          evalR2,
          { storage: false, execCtx: wait.ctx },
          async () => jsonResponse({ r2Call: 1 })
        )
    );
    await wait.flush();
    assert.equal(r2OffRes.headers.get("x-remix-cache-store"), "BYPASS");
    assert.equal(ctxR2.stats.puts, 0);

    await runWithCacheContext({ r2: ctxR2.bucket, execCtx: wait.ctx }, () =>
      serveScopedApiWithStore(
        reqR2,
        evalR2,
        { storage: overrideR2.bucket, tagManifest: false, execCtx: wait.ctx },
        async () => jsonResponse({ r2Call: 2 })
      )
    );
    await wait.flush();
    assert.equal(ctxR2.stats.puts, 0);
    assert.equal(overrideR2.stats.puts, 1);

    await revalidateTag("orders-r2:u1", { r2: false, mode: "purge" });
    const r2HitIgnoringTag = await serveScopedApiWithStore(
      reqR2,
      evalR2,
      { storage: overrideR2.bucket, tagManifest: false, execCtx: wait.ctx },
      async () => jsonResponse({ r2Call: 3 })
    );
    assert.equal(r2HitIgnoringTag.headers.get("x-remix-cache-store"), "R2-HIT");
    assert.deepEqual(await r2HitIgnoringTag.json(), { r2Call: 2 });
  } finally {
    (globalThis as { caches?: unknown }).caches = prevCaches;
  }
});

test("cachedFetch & createCachedApiClient: Uint8Array L1CacheAdapter (zero base64 inflation), binary L2 adapter, storage/tagManifest overrides, and enabled:false", async () => {
  resetFetchCache();
  resetTagManifest();

  const globalMock = createMockCacheApi();
  let globalMatchCalls = 0;
  let globalPutCalls = 0;
  const prevCaches = (globalThis as { caches?: unknown }).caches;
  (globalThis as { caches?: unknown }).caches = {
    default: {
      async match(req: Request) {
        globalMatchCalls += 1;
        return globalMock.cache.match(req);
      },
      async put(req: Request, res: Response) {
        globalPutCalls += 1;
        return globalMock.cache.put(req, res);
      },
      async delete(req: Request) {
        return globalMock.cache.delete ? globalMock.cache.delete(req) : false;
      },
    },
  };

  try {
    const rawBinary = new Uint8Array([0, 137, 80, 78, 71, 13, 10, 26, 10, 255]);
    const spyL1 = createSpyL1();
    const customL2 = createMockCacheApi();
    const customR2 = createMockR2Bucket();
    const wait = createWaitUntilCollector();
    let upstreamFetches = 0;

    const mockFetch: typeof fetch = async () => {
      upstreamFetches += 1;
      const body = new Uint8Array(new ArrayBuffer(rawBinary.byteLength));
      body.set(rawBinary);
      return new Response(body, {
        status: 200,
        headers: { "content-type": "image/png" },
      });
    };

    const iconUrl = testUrl("/assets/icon.png");
    const miss = await runWithCacheContext({ execCtx: wait.ctx }, () =>
      cachedFetchWithMeta(iconUrl, {
        l1: spyL1.adapter,
        l2: customL2.cache,
        storage: customR2.bucket,
        life: "minutes",
        tags: ["asset:icon"],
        fetchImpl: mockFetch,
      })
    );
    await wait.flush();
    assert.equal(miss.cacheStatus, "MISS");
    assert.equal(upstreamFetches, 1);
    assert.equal(globalMatchCalls, 0);
    assert.equal(globalPutCalls, 0);

    assert.equal(spyL1.records.size, 1);
    const storedRecord = [...spyL1.records.values()][0]!;
    assert.equal(storedRecord.body.byteLength, rawBinary.byteLength);
    assert.deepEqual([...storedRecord.body], [...rawBinary]);

    const l1Hit = await cachedFetchWithMeta(iconUrl, {
      l1: spyL1.adapter,
      l2: customL2.cache,
      storage: customR2.bucket,
      life: "minutes",
      fetchImpl: mockFetch,
    });
    assert.equal(l1Hit.cacheStatus, "HIT-L1");
    assert.deepEqual(
      [...new Uint8Array(await l1Hit.response.arrayBuffer())],
      [...rawBinary]
    );

    spyL1.adapter.clear?.();
    const l2Hit = await cachedFetchWithMeta(iconUrl, {
      l1: false,
      l2: customL2.cache,
      storage: false,
      life: "minutes",
      fetchImpl: mockFetch,
    });
    assert.equal(l2Hit.cacheStatus, "HIT-L2");
    assert.equal(spyL1.records.size, 0);
    assert.deepEqual(
      [...new Uint8Array(await l2Hit.response.arrayBuffer())],
      [...rawBinary]
    );

    const l3Hit = await runWithCacheContext({ execCtx: wait.ctx }, () =>
      cachedFetchWithMeta(iconUrl, {
        l1: false,
        l2: false,
        storage: customR2.bucket,
        life: "minutes",
        fetchImpl: mockFetch,
      })
    );
    await wait.flush();
    assert.equal(l3Hit.cacheStatus, "HIT-L3");
    assert.equal(globalMatchCalls, 0);
    assert.equal(globalPutCalls, 0);
    assert.deepEqual(
      [...new Uint8Array(await l3Hit.response.arrayBuffer())],
      [...rawBinary]
    );

    const wcaDisabled = await cachedFetchWithMeta(iconUrl, {
      strategy: "workers-cache-api",
      l2: false,
      fetchImpl: mockFetch,
    });
    assert.equal(wcaDisabled.cacheStatus, "BYPASS");
    assert.equal(upstreamFetches, 2);
    assert.equal(globalMatchCalls, 0);

    let apiCalls = 0;
    const disabledClient = createCachedApiClient({
      baseUrl: testUrl("/api/v1"),
      enabled: false,
      l2: false,
      storage: false,
      fetchImpl: async () => jsonResponse({ n: ++apiCalls }),
    });
    const [c1, c2] = await Promise.all([
      disabledClient.json<{ n: number }>("/quotes"),
      disabledClient.json<{ n: number }>("/quotes"),
    ]);
    assert.notEqual(c1.n, c2.n);
    assert.equal(apiCalls, 2);
    assert.equal(globalMatchCalls, 0);
    assert.equal(globalPutCalls, 0);
  } finally {
    (globalThis as { caches?: unknown }).caches = prevCaches;
  }
});

test("serveHtmlWithStore & serveApiWithStore: r2-store-utils deduplication, enabled:false, assets:false, storage:false/custom, and tagManifest:false/custom", async () => {
  resetHtmlStoreState();
  resetApiStoreState();
  resetTagManifest();

  const policy: EdgePolicy = {
    freshSec: 300,
    staleSec: 600,
    staleIfErrorSec: 3600,
    browser: "public, max-age=0, must-revalidate",
  };
  const prerenderPath = buildPrerenderAssetPath("web/en", "/guides/paper");
  const mockAssets = createMockAssets({
    [prerenderPath]: "<!doctype html><h1>Static Paper</h1>",
  });
  const ctxR2 = createMockR2Bucket();
  const customHtmlR2 = createMockR2Bucket();
  const wait = createWaitUntilCollector();
  let htmlRenders = 0;

  const renderHtml = async () =>
    new Response(`<!doctype html><h1>Live Paper ${++htmlRenders}</h1>`, {
      status: 200,
      headers: { "content-type": "text/html; charset=utf-8" },
    });

  // 1a. `enabled: false` bypasses Tier 1 Static Assets and Tier 2 R2, enforcing `private, no-store`
  const htmlDisabled = await serveHtmlWithStore(
    new Request(testUrl("/guides/paper")),
    {
      enabled: false,
      cacheKey: "v1:web:en:/guides/paper",
      variantPath: "web/en",
      isPrerenderEligible: () => true,
      policyFor: () => policy,
      assets: mockAssets.assets,
      storage: customHtmlR2.bucket,
      execCtx: wait.ctx,
    },
    renderHtml
  );
  await wait.flush();
  assert.equal(htmlDisabled.headers.get("x-remix-cache-store"), "BYPASS");
  assert.equal(htmlDisabled.headers.get("cache-control"), "private, no-store");
  assert.equal(mockAssets.stats.fetches, 0);
  assert.equal(customHtmlR2.stats.puts, 0);
  assert.equal(htmlRenders, 1);

  // 1b. Tier 1 `assets` hit vs `assets: false` + `storage: false` overriding `ctx.r2`
  const prerenderHit = await serveHtmlWithStore(
    new Request(testUrl("/guides/paper")),
    {
      cacheKey: "v1:web:en:/guides/paper",
      variantPath: "web/en",
      isPrerenderEligible: () => true,
      policyFor: () => policy,
      assets: mockAssets.assets,
      storage: customHtmlR2.bucket,
      execCtx: wait.ctx,
    },
    renderHtml
  );
  assert.equal(prerenderHit.headers.get("x-remix-cache-store"), "PRERENDER");
  assert.equal(mockAssets.stats.fetches, 1);
  assert.equal(htmlRenders, 1);

  const assetsAndStorageOff = await runWithCacheContext(
    { r2: ctxR2.bucket, execCtx: wait.ctx },
    () =>
      serveHtmlWithStore(
        new Request(testUrl("/guides/paper")),
        {
          cacheKey: "v1:web:en:/guides/paper",
          variantPath: "web/en",
          isPrerenderEligible: () => true,
          policyFor: () => policy,
          assets: false,
          storage: false,
          execCtx: wait.ctx,
        },
        renderHtml
      )
  );
  await wait.flush();
  assert.equal(
    assetsAndStorageOff.headers.get("x-remix-cache-store"),
    "BYPASS"
  );
  assert.equal(mockAssets.stats.fetches, 1);
  assert.equal(ctxR2.stats.puts, 0);
  assert.equal(htmlRenders, 2);

  // 1c. Custom `storage` + custom `TagManifestStore` + `HEAD` + `tagManifest: false`
  const htmlTagStore = createInMemoryTagStore();
  const htmlMiss = await runWithCacheContext(
    { r2: ctxR2.bucket, execCtx: wait.ctx },
    () =>
      serveHtmlWithStore(
        new Request(testUrl("/guides/paper")),
        {
          cacheKey: "v1:web:en:/guides/paper",
          policyFor: () => policy,
          tagsFor: () => ["guide:paper"],
          storage: customHtmlR2.bucket,
          tagManifest: htmlTagStore.store,
          execCtx: wait.ctx,
        },
        renderHtml
      )
  );
  await wait.flush();
  assert.equal(htmlMiss.headers.get("x-remix-cache-store"), "MISS");
  assert.equal(ctxR2.stats.puts, 0);
  assert.equal(customHtmlR2.stats.puts, 1);

  const htmlHit = await serveHtmlWithStore(
    new Request(testUrl("/guides/paper")),
    {
      cacheKey: "v1:web:en:/guides/paper",
      policyFor: () => policy,
      tagsFor: () => ["guide:paper"],
      storage: customHtmlR2.bucket,
      tagManifest: htmlTagStore.store,
      execCtx: wait.ctx,
    },
    renderHtml
  );
  assert.equal(htmlHit.headers.get("x-remix-cache-store"), "R2-HIT");
  assert.equal(await htmlHit.text(), "<!doctype html><h1>Live Paper 3</h1>");
  assert.ok(htmlTagStore.reads() > 0);

  const htmlHead = await serveHtmlWithStore(
    new Request(testUrl("/guides/paper"), { method: "HEAD" }),
    {
      cacheKey: "v1:web:en:/guides/paper",
      policyFor: () => policy,
      storage: customHtmlR2.bucket,
      tagManifest: htmlTagStore.store,
      execCtx: wait.ctx,
    },
    renderHtml
  );
  assert.equal(htmlHead.headers.get("x-remix-cache-store"), "R2-HIT");
  assert.equal(await htmlHead.text(), "");

  await revalidateTag("guide:paper", { r2: false, mode: "purge" });
  const htmlIgnoreTag = await serveHtmlWithStore(
    new Request(testUrl("/guides/paper")),
    {
      cacheKey: "v1:web:en:/guides/paper",
      policyFor: () => policy,
      storage: customHtmlR2.bucket,
      tagManifest: false,
      execCtx: wait.ctx,
    },
    renderHtml
  );
  assert.equal(htmlIgnoreTag.headers.get("x-remix-cache-store"), "R2-HIT");
  assert.equal(htmlRenders, 3);

  const htmlRespectTag = await serveHtmlWithStore(
    new Request(testUrl("/guides/paper")),
    {
      cacheKey: "v1:web:en:/guides/paper",
      policyFor: () => policy,
      storage: customHtmlR2.bucket,
      tagManifest: true,
      execCtx: wait.ctx,
    },
    renderHtml
  );
  await wait.flush();
  assert.equal(htmlRespectTag.headers.get("x-remix-cache-store"), "MISS");
  assert.equal(htmlRenders, 4);

  // 2. `serveApiWithStore`: `enabled: false`, `storage: false` vs custom `storage`, API header preservation, and `tagManifest: false`
  const customApiR2 = createMockR2Bucket();
  let apiExecs = 0;
  const runApi = async () => {
    const n = ++apiExecs;
    return new Response(JSON.stringify({ items: n }), {
      status: 200,
      headers: {
        "content-type": "application/json; charset=utf-8",
        etag: `W/"cat-${n}"`,
        vary: "Accept-Encoding",
        "content-security-policy": "default-src 'none'",
        "x-content-type-options": "nosniff",
      },
    });
  };

  const apiDisabled = await serveApiWithStore(
    new Request(testUrl("/api/catalogue")),
    {
      enabled: false,
      mode: "edge-and-r2",
      cacheKey: "api-v1:/api/catalogue",
      policyFor: () => policy,
      storage: customApiR2.bucket,
      execCtx: wait.ctx,
    },
    runApi
  );
  await wait.flush();
  assert.equal(apiDisabled.headers.get("x-remix-cache-store"), "BYPASS");
  assert.equal(apiDisabled.headers.get("cache-control"), "private, no-store");
  assert.equal(customApiR2.stats.puts, 0);

  const apiStorageOff = await runWithCacheContext(
    { r2: ctxR2.bucket, execCtx: wait.ctx },
    () =>
      serveApiWithStore(
        new Request(testUrl("/api/catalogue")),
        {
          mode: "edge-and-r2",
          cacheKey: "api-v1:/api/catalogue",
          policyFor: () => policy,
          storage: false,
          execCtx: wait.ctx,
        },
        runApi
      )
  );
  await wait.flush();
  assert.equal(apiStorageOff.headers.get("x-remix-cache-store"), "BYPASS");
  assert.equal(ctxR2.stats.puts, 0);

  const apiTagStore = createInMemoryTagStore();
  const apiMiss = await runWithCacheContext(
    { r2: ctxR2.bucket, execCtx: wait.ctx },
    () =>
      serveApiWithStore(
        new Request(testUrl("/api/catalogue")),
        {
          mode: "edge-and-r2",
          cacheKey: "api-v1:/api/catalogue",
          policyFor: () => policy,
          tagsFor: () => ["api:catalogue"],
          storage: customApiR2.bucket,
          tagManifest: apiTagStore.store,
          execCtx: wait.ctx,
        },
        runApi
      )
  );
  await wait.flush();
  assert.equal(apiMiss.headers.get("x-remix-cache-store"), "MISS");
  assert.equal(ctxR2.stats.puts, 0);
  assert.equal(customApiR2.stats.puts, 1);

  const apiHit = await serveApiWithStore(
    new Request(testUrl("/api/catalogue")),
    {
      mode: "edge-and-r2",
      cacheKey: "api-v1:/api/catalogue",
      policyFor: () => policy,
      storage: customApiR2.bucket,
      tagManifest: apiTagStore.store,
      execCtx: wait.ctx,
    },
    runApi
  );
  assert.equal(apiHit.headers.get("x-remix-cache-store"), "R2-HIT");
  assert.equal(apiHit.headers.get("etag"), 'W/"cat-3"');
  assert.equal(apiHit.headers.get("vary"), "Accept-Encoding");
  assert.equal(
    apiHit.headers.get("content-security-policy"),
    "default-src 'none'"
  );
  assert.equal(apiHit.headers.get("x-content-type-options"), "nosniff");
  assert.deepEqual(await apiHit.json(), { items: 3 });

  await revalidateTag("api:catalogue", { r2: false, mode: "purge" });
  const apiIgnoreTag = await serveApiWithStore(
    new Request(testUrl("/api/catalogue")),
    {
      mode: "edge-and-r2",
      cacheKey: "api-v1:/api/catalogue",
      policyFor: () => policy,
      storage: customApiR2.bucket,
      tagManifest: false,
      execCtx: wait.ctx,
    },
    runApi
  );
  assert.equal(apiIgnoreTag.headers.get("x-remix-cache-store"), "R2-HIT");
  assert.equal(apiExecs, 3);

  const apiRespectTag = await serveApiWithStore(
    new Request(testUrl("/api/catalogue")),
    {
      mode: "edge-and-r2",
      cacheKey: "api-v1:/api/catalogue",
      policyFor: () => policy,
      storage: customApiR2.bucket,
      tagManifest: true,
      execCtx: wait.ctx,
    },
    runApi
  );
  await wait.flush();
  assert.equal(apiRespectTag.headers.get("x-remix-cache-store"), "MISS");
  assert.equal(apiExecs, 4);

  // 3. `StoreTagManifestInput` accepts `TagManifestRuntimeOptions` (`{ enabled: false }` & `{ enabled: true, store }`)
  assert.deepEqual(resolveStoreTagManifest({ enabled: false }), {
    enabled: false,
    store: null,
  });
  assert.deepEqual(
    resolveStoreTagManifest({ enabled: true, store: apiTagStore.store }),
    {
      enabled: true,
      store: apiTagStore.store,
    }
  );
  await revalidateTag("api:catalogue", { r2: false, mode: "purge" });
  const apiRuntimeOptsOff = await serveApiWithStore(
    new Request(testUrl("/api/catalogue")),
    {
      mode: "edge-and-r2",
      cacheKey: "api-v1:/api/catalogue",
      policyFor: () => policy,
      storage: customApiR2.bucket,
      tagManifest: { enabled: false, snapshot: false },
      execCtx: wait.ctx,
    },
    runApi
  );
  assert.equal(apiRuntimeOptsOff.headers.get("x-remix-cache-store"), "R2-HIT");
  assert.equal(apiExecs, 4);
});

test("128 MB isolate hardening: streaming zero-copy sha256ChunksHexSync, cycle-safe estimateValueHeapBytes, and byte-bounded data-cache / createIsolateLruCache L1 pools", async () => {
  const nodeCrypto = await import("node:crypto");
  const core = await import("../src/index.ts");
  const r2Utils = await import("../src/r2-store-utils.ts");
  const testing = await import("../src/testing.ts");

  core.resetDataCache();

  // 1. Streaming 64-byte block SHA-256 & HMAC match `node:crypto` bit-for-bit across all block boundaries & unaligned subarrays
  for (const len of [
    0, 1, 55, 56, 57, 63, 64, 65, 119, 120, 127, 128, 129, 4099,
  ]) {
    const backing = new Uint8Array(len + 7);
    for (let i = 0; i < backing.length; i += 1) {
      backing[i] = (i * 131 + 17) & 0xff;
    }
    const unaligned = backing.subarray(3, 3 + len);
    const expectedSha = nodeCrypto
      .createHash("sha256")
      .update(unaligned)
      .digest("hex");
    assert.equal(core.sha256HexSync(unaligned), expectedSha);

    const splitA = unaligned.subarray(0, Math.min(1, len));
    const splitB = unaligned.subarray(Math.min(1, len), Math.min(20, len));
    const splitC = unaligned.subarray(Math.min(20, len), Math.min(84, len));
    const splitD = unaligned.subarray(Math.min(84, len));
    assert.equal(
      core.sha256ChunksHexSync([splitA, splitB, splitC, splitD]),
      expectedSha
    );
    assert.equal(
      core.sha256ChunksBytes([splitA, splitB, splitC, splitD]).byteLength,
      32
    );

    const longKey = "k".repeat(97);
    const expectedHmac = nodeCrypto
      .createHmac("sha256", longKey)
      .update(unaligned)
      .digest("hex");
    assert.equal(core.hmacSha256HexSync(longKey, unaligned), expectedHmac);
  }

  // `computeResponseContentHash` matches concatenated `node:crypto` SHA-256 without copying bodyBytes
  const bodySlice = new Uint8Array([0, 137, 80, 78, 71, 13, 10, 26, 10, 255]);
  const expectedContentHash = nodeCrypto
    .createHash("sha256")
    .update("200\nimage/png\ntag:a,tag:b\n")
    .update(bodySlice)
    .digest("hex");
  assert.equal(
    r2Utils.computeResponseContentHash(
      200,
      "image/png",
      "tag:a,tag:b",
      bodySlice
    ),
    expectedContentHash
  );

  // 2. Cycle-safe `estimateValueHeapBytes` + early hard-cap short-circuiting
  const cyclic: { self?: unknown; items?: unknown[] } = {};
  cyclic.self = cyclic;
  cyclic.items = [cyclic, "hello", new Uint8Array(128)];
  const cyclicBytes = core.estimateValueHeapBytes(cyclic);
  assert.ok(Number.isFinite(cyclicBytes) && cyclicBytes > 128);

  const hugeArray = Array.from({ length: 50_000 }, (_, i) => `row-${i}`);
  const cappedEstimate = core.estimateValueHeapBytes(hugeArray, 2_048);
  assert.ok(
    cappedEstimate > 2_048 && cappedEstimate < 500_000,
    `expected early short-circuit near hardCapBytes, got ${cappedEstimate}`
  );

  // 3. `cachedLoader` / `readDataCache` skips oversized items in L1 while still serving from L2 + L3, and evicts by `maxIsolateBytes`
  const mockL2 = testing.createMockCacheApi();
  const mockR2 = testing.createMockR2Bucket();
  const wait = testing.createWaitUntilCollector();
  let bigDbReads = 0;

  const loadBigCatalog = core.cachedLoader(
    {
      name: "catalog",
      key: (id: string) => id,
      life: "hours",
      l2: mockL2.cache,
    },
    async (id: string) => {
      bigDbReads += 1;
      return { id, blob: "x".repeat(4_096) }; // > 8 KiB UTF-16 in V8
    }
  );

  await core.runWithCacheContext(
    {
      execCtx: wait.ctx,
      r2: mockR2.bucket,
      sharedCache: mockL2.cache,
      config: {
        maxIsolateEntries: 500,
        maxIsolateBytes: 12_000,
        maxIsolateItemBytes: 3_000,
      },
      isolated: true,
    },
    async () => {
      const first = await loadBigCatalog("oversized");
      await wait.flush();
      assert.equal(first.id, "oversized");
      assert.equal(bigDbReads, 1);
      assert.equal(core.getDataCacheL1Stats().entries, 0);
      assert.equal(core.getDataCacheL1Stats().usedBytes, 0);
      assert.equal(mockL2.stats.puts, 1);
      assert.equal(mockR2.stats.puts, 1);

      const second = await loadBigCatalog("oversized");
      assert.equal(second.blob.length, 4_096);
      assert.equal(bigDbReads, 1);
      assert.equal(core.getDataCacheL1Stats().entries, 0);
      assert.equal(core.getDataCacheL1Stats().usedBytes, 0);

      const loadMedium = core.cachedLoader(
        {
          name: "med",
          key: (n: number) => String(n),
          life: "hours",
          l2: false,
          r2: false,
        },
        async (n: number) => ({ n, text: "m".repeat(500) })
      );
      for (let i = 0; i < 20; i += 1) {
        await loadMedium(i);
      }
      const stats = core.getDataCacheL1Stats();
      assert.ok(stats.entries > 0 && stats.entries < 20);
      assert.ok(stats.usedBytes <= 12_000);

      await core.invalidateDataKeys(
        Array.from({ length: 20 }, (_, i) => `med:${i}`),
        null
      );
      assert.equal(core.getDataCacheL1Stats().entries, 0);
      assert.equal(core.getDataCacheL1Stats().usedBytes, 0);
    }
  );

  // 4. `createIsolateLruCache` enforces `maxItemBytes` and `maxBytes`
  const lru = core.createIsolateLruCache<{ payload: string }>({
    maxEntries: 500,
    maxBytes: 4_000,
    maxItemBytes: 1_500,
  });
  lru.set("too-big", { payload: "z".repeat(1_000) });
  assert.equal(lru.size, 0);
  assert.equal(lru.usedBytes, 0);

  for (let i = 0; i < 10; i += 1) {
    lru.set(`item-${i}`, { payload: "a".repeat(350) });
  }
  assert.ok(lru.size > 0 && lru.size < 10);
  assert.ok(lru.usedBytes <= 4_000);
  assert.equal(lru.get("item-0"), undefined);
  assert.equal(lru.get("item-9")?.payload.length, 350);

  lru.clear();
  assert.equal(lru.size, 0);
  assert.equal(lru.usedBytes, 0);
});
