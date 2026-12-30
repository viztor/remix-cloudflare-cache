import assert from "node:assert/strict";

import { test } from "vite-plus/test";

import { createAlchemyScopeEpochBinding } from "../src/alchemy.ts";
import {
  REMIX_CACHE_INTERNAL_LANE_PROP,
  REMIX_CACHE_INTERNAL_REP_PROP,
} from "../src/cloudflare-entrypoints.ts";
import {
  buildCanonicalCacheUrl,
  buildR2ApiKey,
  buildR2HtmlKey,
  buildR2ScopedKey,
  cachedFetchWithMeta,
  createCloudflareEntrypoints,
  createCloudflareRemixApp,
  createCloudflareRemixGateway,
  resetFetchCache,
  stampCacheHeaders,
} from "../src/cloudflare.ts";
import {
  cache,
  serveApiWithStore,
  serveHtmlWithStore,
  serveScopedApiWithStore,
  writeR2PublicObject,
} from "../src/cloudflare.ts";
import type {
  CacheAwareMiddlewareContext,
  SharedCacheLike,
} from "../src/cloudflare.ts";
import {
  buildDeterministicCacheKey,
  buildR2DataKey,
  buildR2TagKey,
  buildR2TagSnapshotKey,
  cached,
  cachedApiResponse,
  canonicalizePathname,
  canonicalizeQuery,
  defineCacheRules,
  jsonResponse,
  readDataCache,
  resetDataCache,
  resetTagManifest,
  runWithCacheContext,
  getEffectiveCacheLife,
  revalidateTag,
  evaluateTagState,
  readTagManifestSnapshot,
  createFrameCacheKey,
  extractSyntheticCachePathname,
} from "../src/index.ts";
import {
  buildPrerenderAssetPath,
  buildStaticFrameAssetPath,
} from "../src/prerender-paths.ts";
import {
  createMockR2Bucket,
  createMockWorkerEntrypointBase,
} from "../src/testing.ts";

test("regression: isolate cache never shares privateOutward responses without a verified scope/cohort", async () => {
  let renders = 0;
  const gw = createCloudflareRemixGateway({
    edgeCache: false,
    isolateCache: true,
    classify() {
      return {
        kind: "html",
        props: {},
        cacheKey: "account",
        privateOutward: true,
      };
    },
    fallbackHtml: async (req) => {
      renders += 1;
      return new Response(`user=${req.headers.get("cookie") ?? "none"}`, {
        headers: {
          "content-type": "text/html",
          "cache-control": "public, max-age=60",
        },
      });
    },
    fallbackApi: async () => new Response("api"),
    handlePrivate: async () => new Response("priv"),
  });
  const ctx = { waitUntil() {} };

  const a = await gw(
    new Request("https://example.test/account", {
      headers: { cookie: "uid=alice" },
    }),
    {},
    ctx
  );
  assert.equal(await a.text(), "user=uid=alice");
  assert.equal(a.headers.get("x-remix-isolate-cache"), "BYPASS");

  const b = await gw(
    new Request("https://example.test/account", {
      headers: { cookie: "uid=bob" },
    }),
    {},
    ctx
  );
  assert.equal(await b.text(), "user=uid=bob");
  assert.equal(b.headers.get("x-remix-isolate-cache"), "BYPASS");
  assert.equal(renders, 2);
});

test("regression: scoped-edge/segment HTML lanes dispatch to handleHtml, not handleData", async () => {
  const calls: string[] = [];
  const { EdgeCache } = createCloudflareEntrypoints(
    createMockWorkerEntrypointBase(),
    {
      handleHtml: async () => {
        calls.push("html");
        return new Response("<html>", {
          headers: { "content-type": "text/html" },
        });
      },
      handleData: async () => {
        calls.push("data");
        return new Response("{}", {
          headers: { "content-type": "application/json" },
        });
      },
    }
  );

  for (const lane of ["priv", "seg"]) {
    const ctx = {
      props: {
        [REMIX_CACHE_INTERNAL_LANE_PROP]: lane,
        [REMIX_CACHE_INTERNAL_REP_PROP]: "html",
      },
      cache: { purge() {}, invalidate() {} },
    };
    const instance = new EdgeCache(ctx as never, {} as never);
    const res = await instance.fetch(new Request("https://example.test/page"));
    assert.equal(res.headers.get("content-type"), "text/html");
  }
  assert.deepEqual(calls, ["html", "html"]);
});

test("regression: canonicalizePathname never emits URL delimiters that split cache keys", () => {
  assert.equal(canonicalizePathname("/a%3Fb=1"), "/a%3Fb=1");
  assert.equal(canonicalizePathname("/a%23b"), "/a%23b");

  const r1 = new Request("https://example.test/a%3Fb=1");
  const r2 = new Request("https://example.test/a?b=1");
  const key = (r: Request) =>
    buildDeterministicCacheKey({
      generation: "v1",
      pathname: canonicalizePathname(new URL(r.url).pathname),
      query: canonicalizeQuery(new URL(r.url).searchParams),
    });
  assert.notEqual(key(r1), key(r2));
  assert.notEqual(buildCanonicalCacheUrl(r1), buildCanonicalCacheUrl(r2));

  const f1 = createFrameCacheKey(r1, { scope: "public" });
  const f2 = createFrameCacheKey(r2, { scope: "public" });
  assert.notEqual(f1.url, f2.url);
  assert.equal(extractSyntheticCachePathname(f1.url), "/a%3Fb=1");
  assert.equal(extractSyntheticCachePathname(f2.url), "/a");
});

test("regression: cold-isolate tag invalidation falls back to per-tag markers when snapshot is absent", async () => {
  resetTagManifest();
  const r2 = createMockR2Bucket();
  const result = await revalidateTag("co:foo", {
    mode: "purge",
    r2: r2.bucket,
    writeSnapshot: false,
  });
  assert.equal(result.manifestPersisted, true);

  // Simulate another PoP / cold isolate with no in-memory tag manifest.
  resetTagManifest();
  const state = await evaluateTagState(["co:foo"], 1, {
    r2: r2.bucket,
  });
  assert.equal(state, "expired");
});

test("regression: tag snapshot compaction merges concurrent cross-isolate invalidations", async () => {
  resetTagManifest();
  const r2 = createMockR2Bucket();
  await revalidateTag("tag-a", { mode: "purge", r2: r2.bucket });
  const initial = await readTagManifestSnapshot({
    r2: r2.bucket,
    bypassIsolateCache: true,
  });
  assert.ok(initial);

  // Another isolate writes `tag-c` directly to the shared snapshot while this
  // isolate still holds its older cached snapshot in memory.
  const remoteAt = initial.lastInvalidatedAt + 5;
  await r2.bucket.put(
    buildR2TagSnapshotKey("v1"),
    JSON.stringify({
      ...initial,
      updatedAt: remoteAt,
      lastInvalidatedAt: remoteAt,
      entries: {
        ...initial.entries,
        "tag-c": { stale: remoteAt, expired: remoteAt },
      },
    })
  );

  await revalidateTag("tag-b", { mode: "purge", r2: r2.bucket });
  resetTagManifest();
  const merged = await readTagManifestSnapshot({
    r2: r2.bucket,
    bypassIsolateCache: true,
  });
  assert.ok(merged);
  assert.ok(merged.entries["tag-a"]?.stale !== undefined);
  assert.ok(merged.entries["tag-b"]?.stale !== undefined);
  assert.ok(merged.entries["tag-c"]?.stale !== undefined);
});

test("regression: HTML/API stores fail closed on 5xx and strip cache-tag", async () => {
  const policy = {
    freshSec: 60,
    staleSec: 0,
    staleIfErrorSec: 0,
    browser: "public, max-age=0, must-revalidate",
  };
  const headers = {
    "cache-tag": "internal",
    "cdn-cache-control": "public, max-age=999",
  };
  await runWithCacheContext(
    { isolated: true, sharedCache: false, r2: false },
    async () => {
      const html = await serveHtmlWithStore(
        new Request("https://example.test/boom"),
        {
          cacheKey: "html:boom",
          policyFor: () => policy,
          tagsFor: () => ["html:boom"],
        },
        async () => new Response("boom", { status: 500, headers })
      );
      assert.equal(html.headers.get("cache-control"), "no-store");
      assert.equal(html.headers.get("cache-tag"), null);
      assert.equal(html.headers.get("cdn-cache-control"), null);

      const api = await serveApiWithStore(
        new Request("https://example.test/api/boom"),
        {
          mode: "edge-only",
          cacheKey: "api:boom",
          policyFor: () => policy,
          tagsFor: () => ["api:boom"],
        },
        async () => new Response("boom", { status: 500, headers })
      );
      assert.equal(api.headers.get("cache-control"), "no-store");
      assert.equal(api.headers.get("cache-tag"), null);
      assert.equal(api.headers.get("cdn-cache-control"), null);

      const cookieHeaders = {
        ...headers,
        "set-cookie": "sid=1; Path=/",
        "cache-control": "public, max-age=999",
        "cloudflare-cdn-cache-control": "public, max-age=999",
      };
      const htmlCookie = await serveHtmlWithStore(
        new Request("https://example.test/account"),
        { cacheKey: "html:account", policyFor: () => policy },
        async () => new Response("private", { headers: cookieHeaders })
      );
      assert.equal(
        htmlCookie.headers.get("cache-control"),
        "private, no-store"
      );
      assert.equal(htmlCookie.headers.get("cache-tag"), null);
      assert.equal(
        htmlCookie.headers.get("cloudflare-cdn-cache-control"),
        null
      );
      assert.equal(htmlCookie.headers.get("set-cookie"), "sid=1; Path=/");

      const apiCookie = await serveApiWithStore(
        new Request("https://example.test/api/account"),
        { mode: "edge-only", cacheKey: "api:account", policyFor: () => policy },
        async () => new Response("private", { headers: cookieHeaders })
      );
      assert.equal(apiCookie.headers.get("cache-control"), "private, no-store");
      assert.equal(apiCookie.headers.get("cache-tag"), null);
      assert.equal(apiCookie.headers.get("cloudflare-cdn-cache-control"), null);
      assert.equal(apiCookie.headers.get("set-cookie"), "sid=1; Path=/");
    }
  );
});

test("regression: R2 response writes stream with a hard byte cap", async () => {
  const r2 = createMockR2Bucket();
  let pulls = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulls += 1;
      controller.enqueue(new Uint8Array(16));
      if (pulls >= 100) controller.close();
    },
  });
  const result = await writeR2PublicObject(
    r2.bucket,
    "html/v1/big",
    new Response(body, {
      status: 200,
      headers: { "content-type": "text/html; charset=utf-8" },
    }),
    {
      freshSec: 60,
      staleSec: 0,
      staleIfErrorSec: 0,
      browser: "public, max-age=0, must-revalidate",
    },
    { defaultContentType: "text/html; charset=utf-8", maxBodyBytes: 32 }
  );
  assert.equal(result, null);
  assert.equal(r2.stats.puts, 0);
  assert.ok(pulls < 100);
});

test("regression: edgeCache:false fallback propagates gateway cacheEnv to stores", async () => {
  resetTagManifest();
  const r2 = createMockR2Bucket();
  const pending: Promise<unknown>[] = [];
  const ctx = {
    waitUntil(promise: Promise<unknown>) {
      pending.push(promise);
    },
  };
  const app = createCloudflareRemixApp({
    edgeCache: false,
    resolveProps: () => ({}),
    getBucket: () => r2.bucket,
    getVersionId: () => "ver-1",
    getCacheEnv: () => "preview",
    rules: [
      {
        name: "about",
        match: "/about",
        kind: "html",
        storage: "r2",
        life: "hours",
      },
    ],
    htmlRouter: {
      fetch: () =>
        new Response("<html>ok</html>", {
          headers: { "content-type": "text/html; charset=utf-8" },
        }),
    },
  });
  const res = await app.fetch(new Request("https://app.test/about"), {}, ctx);
  assert.equal(res.status, 200);
  await Promise.all(pending);
  const keys = [...r2.store.keys()];
  assert.ok(
    keys.some((key) => key.startsWith("html/ver-1-preview/")),
    `expected preview R2 key, got: ${keys.join(",")}`
  );
});

test("regression: cache() does not serve expired L2 entries as fresh or extend their TTL", async () => {
  const now = Date.now();
  const staleResponse = new Response("stale-from-l2", {
    headers: {
      "content-type": "text/html",
      "x-rc-ttl": "10",
      "x-rc-swr": "30",
      "x-rc-stored-at": String(now - 20_000),
      "x-rc-tags": "",
    },
  });
  let matchCalls = 0;
  const l2: SharedCacheLike = {
    async match() {
      matchCalls += 1;
      return staleResponse.clone();
    },
    async put() {},
    async delete() {
      return true;
    },
  };
  let renders = 0;
  const mw = cache({ ttl: 10, swr: 30, l2 });
  const ctx: CacheAwareMiddlewareContext = {
    request: new Request("https://example.test/page"),
  };
  const res = await mw(ctx, () => {
    renders += 1;
    return new Response("fresh-render", {
      headers: { "content-type": "text/html" },
    });
  });
  assert.equal(renders, 1);
  assert.equal(await res.text(), "fresh-render");
  assert.equal(res.headers.get("x-remix-cache"), "MISS");
  assert.ok(matchCalls >= 1);
});

test("regression: cachedFetch forwards RequestInit options and refuses to cache 5xx under decidePolicy", async () => {
  resetFetchCache();
  await runWithCacheContext(
    { isolated: true, sharedCache: false, r2: false },
    async () => {
      let seenCredentials: RequestCredentials | undefined;
      const ok = await cachedFetchWithMeta("https://up.test/opts", {
        credentials: "include",
        fetchImpl: async (_input: RequestInfo | URL, init?: RequestInit) => {
          seenCredentials = init?.credentials;
          return new Response("ok");
        },
      });
      assert.equal(ok.response.status, 200);
      assert.equal(seenCredentials, "include");

      let calls = 0;
      const failing = async () =>
        new Response(`err-${++calls}`, { status: 500 });
      const first = await cachedFetchWithMeta("https://up.test/500", {
        decidePolicy: () => ({ revalidate: 60 }),
        fetchImpl: failing,
      });
      const second = await cachedFetchWithMeta("https://up.test/500", {
        decidePolicy: () => ({ revalidate: 60 }),
        fetchImpl: failing,
      });
      assert.equal(first.cacheStatus, "BYPASS");
      assert.equal(second.cacheStatus, "BYPASS");
      assert.equal(await second.response.text(), "err-2");
      assert.equal(calls, 2);
    }
  );
});

test("regression: cachedFetch separates callers with different credentials without storing secrets", async () => {
  resetFetchCache();
  await runWithCacheContext(
    { isolated: true, sharedCache: false, r2: false },
    async () => {
      let calls = 0;
      const fetchImpl = async (
        _input: RequestInfo | URL,
        init?: RequestInit
      ) => {
        calls += 1;
        return new Response(
          `token=${new Headers(init?.headers).get("authorization")}`
        );
      };
      const a1 = await cachedFetchWithMeta("https://up.test/me", {
        headers: { authorization: "Bearer alpha" },
        life: { revalidate: 60, expire: 120 },
        fetchImpl,
      });
      const b1 = await cachedFetchWithMeta("https://up.test/me", {
        headers: { authorization: "Bearer beta" },
        life: { revalidate: 60, expire: 120 },
        fetchImpl,
      });
      const a2 = await cachedFetchWithMeta("https://up.test/me", {
        headers: { authorization: "Bearer alpha" },
        life: { revalidate: 60, expire: 120 },
        fetchImpl,
      });
      assert.equal(a1.cacheStatus, "BYPASS");
      assert.equal(b1.cacheStatus, "BYPASS");
      assert.equal(a2.cacheStatus, "BYPASS");
      assert.equal(await a2.response.text(), "token=Bearer alpha");
      assert.equal(calls, 3);
    }
  );
});

test("regression: readDataCache private scope memoizes per request and propagates cacheLife", async () => {
  let calls = 0;
  await runWithCacheContext(
    { isolated: true, sharedCache: false, r2: false },
    async () => {
      const load = async () => {
        calls += 1;
        return { n: calls };
      };
      const a = await readDataCache("private-key", load, {
        scope: "private",
        life: { revalidate: 5, expire: 15 },
      });
      const b = await readDataCache("private-key", load, {
        scope: "private",
        life: { revalidate: 5, expire: 15 },
      });
      assert.deepEqual(a, { n: 1 });
      assert.deepEqual(b, { n: 1 });
      assert.equal(calls, 1);
      assert.equal(getEffectiveCacheLife()?.revalidate, 5);
    }
  );
});

test("regression: scoped-store private responses include Vary: Cookie", async () => {
  const rules = defineCacheRules([
    {
      name: "user-api",
      match: "/api/me",
      kind: "api",
      scope: "user",
      storage: "scoped-cache-api",
      resolveScope: () => ({ id: "u1", epoch: "1" }),
    },
  ]);
  const evaluated = rules.evaluate(
    new Request("https://example.test/api/me"),
    {},
    {}
  );
  const res = await runWithCacheContext(
    { isolated: true, sharedCache: false, r2: false },
    () =>
      serveScopedApiWithStore(
        new Request("https://example.test/api/me"),
        evaluated,
        { l2: false },
        async () =>
          new Response('{"ok":true}', {
            headers: { "content-type": "application/json" },
          })
      )
  );
  assert.match(res.headers.get("vary") ?? "", /(?:^|,\s*)Cookie(?:,|$)/i);
  assert.equal(
    res.headers.get("cache-control"),
    "private, max-age=0, must-revalidate"
  );
});

test("regression: API response helpers and stampCacheHeaders fail closed on 5xx and strip cache-tag", () => {
  const jsonErr = jsonResponse(
    { error: "down" },
    {
      status: 503,
      life: "hours",
      headers: {
        "cdn-cache-control": "public, max-age=999",
        "cache-tag": "internal",
      },
    }
  );
  assert.equal(jsonErr.headers.get("cache-control"), "private, no-store");
  assert.equal(jsonErr.headers.get("cdn-cache-control"), null);
  assert.equal(jsonErr.headers.get("cache-tag"), null);

  const svgErr = cachedApiResponse("<svg/>", {
    contentType: "image/svg+xml",
    status: 500,
    edgeFreshSec: 3600,
  });
  assert.equal(svgErr.headers.get("cache-control"), "private, no-store");
  assert.equal(svgErr.headers.get("cdn-cache-control"), null);

  const stamped = stampCacheHeaders(
    new Response("bad", {
      status: 500,
      headers: { "cache-control": "public, max-age=60", "cache-tag": "leak" },
    }),
    { edgeFreshSec: 60 }
  );
  assert.equal(stamped.headers.get("cache-control"), "private, no-store");
  assert.equal(stamped.headers.get("cache-tag"), null);
});

test("regression: prerender asset paths encode dot segments and frame targets safely", () => {
  assert.notEqual(
    buildPrerenderAssetPath("", "/a%20b"),
    buildPrerenderAssetPath("", "/a~20b")
  );
  assert.notEqual(
    buildPrerenderAssetPath("", "/a%2Fb"),
    buildPrerenderAssetPath("", "/a~2Fb")
  );
  assert.equal(
    buildPrerenderAssetPath("", "/a%7Eb"),
    buildPrerenderAssetPath("", "/a~b")
  );
  assert.notEqual(
    buildPrerenderAssetPath("", "/a%7Eb"),
    buildPrerenderAssetPath("", "/a~7Eb")
  );
  assert.throws(
    () => buildPrerenderAssetPath("", "/foo//bar"),
    /Unsafe prerender pathname/
  );
  assert.equal(
    buildPrerenderAssetPath("..", "/safe"),
    "/__prerender/~2E~2E/safe.html"
  );
  assert.equal(
    buildPrerenderAssetPath("", "/../escape"),
    "/__prerender/~2E~2E/escape.html"
  );
  assert.equal(
    buildStaticFrameAssetPath("..", "/"),
    "/_frames/~2E~2E/index.html"
  );
});

test("regression: Alchemy Durable Object binding keeps distinct bindingName and className", () => {
  const binding = createAlchemyScopeEpochBinding({
    exportName: "MyScopeDO",
    bindingName: "MY_SCOPE",
    workerName: "worker-a",
  });
  assert.equal(binding.name, "MY_SCOPE");
  assert.equal(binding.className, "MyScopeDO");
  assert.equal(binding.scriptName, "worker-a");
});

test("regression: cached() dynamic private policies actually hit per-verified-scope cache entries", async () => {
  resetDataCache();
  let calls = 0;
  const load = cached(
    ["dyn-private"],
    async (id: string) => {
      calls += 1;
      return { id, call: calls };
    },
    () => ({ revalidate: 60, swr: 120, scope: "private" as const })
  );
  const scopeA = {
    scope: "user" as const,
    id: "u1",
    epoch: "1",
    scopeKey: "u1-hash",
  };
  const scopeB = {
    scope: "user" as const,
    id: "u2",
    epoch: "1",
    scopeKey: "u2-hash",
  };

  await runWithCacheContext(
    { isolated: true, sharedCache: false, r2: false, verifiedScope: scopeA },
    async () => {
      const a = await load("x");
      const b = await load("x");
      assert.deepEqual(a, { id: "x", call: 1 });
      assert.deepEqual(b, { id: "x", call: 1 });
      assert.equal(calls, 1);
    }
  );
  await runWithCacheContext(
    { isolated: true, sharedCache: false, r2: false, verifiedScope: scopeB },
    async () => {
      const c = await load("x");
      assert.deepEqual(c, { id: "x", call: 2 });
      assert.equal(calls, 2);
    }
  );
});

test("regression: non-production cacheEnv partitions R2/L2 cache versions", async () => {
  const readKeys = (cacheEnv?: string) =>
    runWithCacheContext(
      {
        isolated: true,
        sharedCache: false,
        r2: false,
        config: cacheEnv ? { cacheEnv } : undefined,
      },
      () => ({
        api: buildR2ApiKey("api-key", "v1"),
        data: buildR2DataKey("data-key"),
        tag: buildR2TagKey("co:acme"),
        scoped: buildR2ScopedKey("user-hash", "scoped-key", "v1"),
        html: buildR2HtmlKey("html-key", "ver-1", "v1"),
        frame: createFrameCacheKey(new Request("https://example.test/page"), {
          buildVersion: "ver-1",
          cacheEnv: cacheEnv ?? null,
          scope: "public",
        }).url,
      })
    );

  const prod = readKeys("production");
  const preview = readKeys("preview");
  assert.equal(prod.api, "api/v1/api-key");
  assert.equal(prod.data, "data/v1/data-key.json");
  assert.equal(prod.tag, "tags/v1/co%3Aacme.json");
  assert.match(prod.scoped, /^scoped\/v1\/user-hash\//);
  assert.match(prod.html, /^html\/ver-1\//);
  assert.match(prod.frame, /\/__rc\/ver-1\/pub\//);

  assert.notEqual(preview.api, prod.api);
  assert.notEqual(preview.data, prod.data);
  assert.notEqual(preview.tag, prod.tag);
  assert.notEqual(preview.scoped, prod.scoped);
  assert.notEqual(preview.html, prod.html);
  assert.notEqual(preview.frame, prod.frame);
  assert.match(preview.api, /^api\/v1-preview\//);
  assert.match(preview.data, /^data\/v1-preview\//);
  assert.match(preview.tag, /^tags\/v1-preview\//);
  assert.match(preview.frame, /\/__rc\/ver-1-preview\/pub\//);
});

test("regression: cachedFetch preserves oversized stream bodies and bypasses oversized responses", async () => {
  resetFetchCache();
  await runWithCacheContext(
    { isolated: true, sharedCache: false, r2: false },
    async () => {
      const payload = "x".repeat(128);
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(payload));
          controller.close();
        },
      });
      let receivedBody = "";
      const streamRes = await cachedFetchWithMeta("https://up.test/stream", {
        method: "POST",
        cachePost: true,
        body: stream as unknown as BodyInit,
        maxBodyKeyBytes: 16,
        fetchImpl: async (_input: RequestInfo | URL, init?: RequestInit) => {
          receivedBody = await new Response(init?.body).text();
          return new Response("ok");
        },
      });
      assert.equal(streamRes.cacheStatus, "BYPASS");
      assert.equal(receivedBody, payload);

      let calls = 0;
      const bigRes = async () =>
        new Response("0123456789", {
          headers: { "content-type": "text/plain" },
        });
      const first = await cachedFetchWithMeta("https://up.test/big", {
        maxResponseBytes: 5,
        fetchImpl: async () => {
          calls += 1;
          return bigRes();
        },
      });
      const second = await cachedFetchWithMeta("https://up.test/big", {
        maxResponseBytes: 5,
        fetchImpl: async () => {
          calls += 1;
          return bigRes();
        },
      });
      assert.equal(first.cacheStatus, "BYPASS");
      assert.equal(second.cacheStatus, "BYPASS");
      assert.equal(await first.response.text(), "0123456789");
      assert.equal(await second.response.text(), "0123456789");
      assert.equal(calls, 2);
    }
  );
});
