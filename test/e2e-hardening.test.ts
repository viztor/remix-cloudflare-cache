import assert from "node:assert/strict";

import { test } from "vite-plus/test";

import {
  createCacheDiagnosticsHandler,
  createCloudflareRemixApp,
  resetApiStoreState,
  resetHtmlStoreState,
  resetScopedStoreState,
} from "../src/cloudflare.ts";
import type { R2BucketLike } from "../src/cloudflare.ts";
import {
  createSignedUserEpoch,
  jsonResponse,
  revalidateTag,
  resetDataCache,
  resetTagManifest,
} from "../src/index.ts";
import {
  createMockR2Bucket,
  createMockWorkerEntrypointBase,
  createMockWorkersCacheRuntime,
} from "../src/testing.ts";

function resetAllStores(): void {
  resetDataCache();
  resetHtmlStoreState();
  resetApiStoreState();
  resetScopedStoreState();
  resetTagManifest();
}

test("E2E hardening: scoped/segment HTML lanes dispatch to handleHtml through EdgeCache", async () => {
  resetAllStores();

  const WorkerEntrypointBase = createMockWorkerEntrypointBase();
  const r2 = createMockR2Bucket();
  const secret = "hardening-scope-secret";
  const observed = {
    cookie: "NOT_CALLED" as string | null,
    htmlCalls: 0,
    dataCalls: 0,
  };

  const app = createCloudflareRemixApp<
    { CACHE: typeof r2.bucket; SECRET: string },
    { locale: string }
  >({
    config: { namespace: "e2e-hardening" },
    resolveProps: () => ({ locale: "en" }),
    getBucket: (e) => e.CACHE,
    getVersionId: () => "ver-1",
    ruleOptions: { scopeHashSecret: (e) => e.SECRET },
    rules: [
      {
        name: "segment-html",
        match: "/cohort-page",
        kind: "html",
        scope: "segment",
        query: "ignore",
        resolveScope: ({ request }) => {
          const cookie = request.headers.get("cookie") ?? "";
          const m = /(?:^|;\s*)plan=(free|pro|enterprise)/.exec(cookie);
          return m?.[1] ? { id: `plan:${m[1]}` } : null;
        },
        life: "hours",
        tags: ["segment-page"],
      },
      {
        name: "user-html",
        match: "/account-page",
        kind: "html",
        scope: "user",
        storage: "scoped-edge",
        query: "ignore",
        resolveScope: ({ request }) => {
          const uid = /(?:^|;\s*)uid=([^;]+)/.exec(
            request.headers.get("cookie") ?? ""
          )?.[1];
          return uid ? { id: uid } : null;
        },
        life: "hours",
        tags: ["account-page"],
      },
    ],
    htmlRouter: {
      fetch(req) {
        observed.htmlCalls += 1;
        observed.cookie = req.headers.get("cookie");
        return new Response(
          `<h1>html:${observed.htmlCalls}:${new URL(req.url).pathname}</h1>`,
          { headers: { "content-type": "text/html; charset=utf-8" } }
        );
      },
    },
    dataRouter: {
      fetch() {
        observed.dataCalls += 1;
        return jsonResponse({ wrongLane: true });
      },
    },
    privateRouter: {
      fetch: () => new Response("private", { status: 404 }),
    },
  });

  const { EdgeCache } = app.createEntrypoints(WorkerEntrypointBase);
  const runtime = createMockWorkersCacheRuntime({
    module: { default: app, EdgeCache },
    env: { CACHE: r2.bucket, SECRET: secret },
  });

  // 1. Segment HTML goes through the `"seg"` lane -> handleHtml (never handleData).
  const pro1 = await runtime.fetch(
    new Request("https://example.test/cohort-page", {
      headers: {
        cookie: "__session=alice; plan=pro",
        authorization: "Bearer secret",
      },
    })
  );
  assert.equal(pro1.status, 200);
  assert.equal(await pro1.text(), "<h1>html:1:/cohort-page</h1>");
  assert.equal(observed.cookie, null, "Cookie must be stripped inward");
  assert.equal(observed.dataCalls, 0);
  assert.equal(
    pro1.headers.get("cache-control"),
    "private, max-age=0, must-revalidate"
  );
  assert.match(pro1.headers.get("vary") ?? "", /Cookie/i);
  assert.equal(pro1.headers.get("cache-tag"), null);
  assert.equal(pro1.headers.get("cdn-cache-control"), null);

  const pro2 = await runtime.fetch(
    new Request("https://example.test/cohort-page", {
      headers: { cookie: "__session=bob; plan=pro" },
    })
  );
  assert.equal(pro2.headers.get("cf-cache-status"), "HIT");
  assert.equal(await pro2.text(), "<h1>html:1:/cohort-page</h1>");
  assert.equal(observed.htmlCalls, 1);

  const free = await runtime.fetch(
    new Request("https://example.test/cohort-page", {
      headers: { cookie: "plan=free" },
    })
  );
  assert.equal(free.headers.get("cf-cache-status"), "MISS");
  assert.equal(await free.text(), "<h1>html:2:/cohort-page</h1>");

  // 2. User scoped-edge HTML goes through the `"priv"` lane -> handleHtml.
  const token = createSignedUserEpoch("alice", secret, { format: "v1" });
  const alice1 = await runtime.fetch(
    new Request("https://example.test/account-page", {
      headers: { cookie: `uid=alice; __u_ep=${token}` },
    })
  );
  assert.equal(alice1.status, 200);
  assert.equal(await alice1.text(), "<h1>html:3:/account-page</h1>");
  assert.equal(observed.cookie, null);
  assert.equal(
    alice1.headers.get("cache-control"),
    "private, no-cache, no-store, must-revalidate"
  );
  assert.match(alice1.headers.get("vary") ?? "", /Cookie/i);
  assert.equal(alice1.headers.get("cache-tag"), null);
  assert.equal(alice1.headers.get("cdn-cache-control"), null);

  const alice2 = await runtime.fetch(
    new Request("https://example.test/account-page", {
      headers: { cookie: `uid=alice; __u_ep=${token}` },
    })
  );
  assert.equal(alice2.headers.get("cf-cache-status"), "HIT");
  assert.equal(await alice2.text(), "<h1>html:3:/account-page</h1>");
  assert.equal(observed.htmlCalls, 3);
});

test("E2E hardening: REMIX_CACHE_ENV partitions HTML/API/tag keys and edge invalidation", async () => {
  resetAllStores();

  const WorkerEntrypointBase = createMockWorkerEntrypointBase();
  const r2 = createMockR2Bucket();
  let htmlCalls = 0;
  let apiCalls = 0;

  const app = createCloudflareRemixApp<
    {
      CACHE: typeof r2.bucket;
      VER: string;
      REMIX_CACHE_ENV?: string;
    },
    { locale: string }
  >({
    config: { namespace: "e2e-preview" },
    resolveProps: () => ({ locale: "en" }),
    getBucket: (e) => e.CACHE,
    getVersionId: (e) => e.VER,
    getCacheEnv: (e) => e.REMIX_CACHE_ENV,
    rules: [
      {
        name: "html-page",
        match: "/page",
        kind: "html",
        storage: "r2",
        life: "hours",
        tags: ["page-tag"],
      },
      {
        name: "api-catalog",
        match: "/api/catalog",
        kind: "api",
        storage: "r2",
        life: "hours",
        tags: ["catalog-tag"],
      },
      {
        name: "invalidate-page",
        match: "/actions/invalidate",
        kind: "private",
        methods: ["POST"],
      },
    ],
    htmlRouter: {
      fetch() {
        htmlCalls += 1;
        return new Response(`<h1>page:${htmlCalls}</h1>`, {
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      },
    },
    dataRouter: {
      fetch() {
        apiCalls += 1;
        return jsonResponse(
          { rev: apiCalls },
          { edgeFreshSec: 3600, tags: ["catalog-tag"] }
        );
      },
    },
    privateRouter: {
      async fetch() {
        const result = await revalidateTag("page-tag", { mode: "purge" });
        return jsonResponse({ result });
      },
    },
  });

  const { EdgeCache } = app.createEntrypoints(WorkerEntrypointBase);
  const prod = createMockWorkersCacheRuntime({
    module: { default: app, EdgeCache },
    env: { CACHE: r2.bucket, VER: "ver-1" },
  });
  const preview = createMockWorkersCacheRuntime({
    module: { default: app, EdgeCache },
    env: { CACHE: r2.bucket, VER: "ver-1", REMIX_CACHE_ENV: "preview" },
  });

  const prodPage = await prod.fetch("https://example.test/page");
  assert.equal(prodPage.status, 200);
  assert.equal(await prodPage.text(), "<h1>page:1</h1>");

  const previewPage = await preview.fetch("https://example.test/page");
  assert.equal(previewPage.status, 200);
  assert.equal(await previewPage.text(), "<h1>page:2</h1>");

  const prodApi = await prod.fetch("https://example.test/api/catalog");
  assert.equal(prodApi.status, 200);
  assert.deepEqual(await prodApi.json(), { rev: 1 });

  const previewApi = await preview.fetch("https://example.test/api/catalog");
  assert.equal(previewApi.status, 200);
  assert.deepEqual(await previewApi.json(), { rev: 2 });
  await prod.flush();
  await preview.flush();

  const keys = r2.keys();
  assert.ok(
    keys.some((key) => key.startsWith("html/ver-1/")),
    `missing production HTML key: ${keys.join(",")}`
  );
  assert.ok(
    keys.some((key) => key.startsWith("html/ver-1-preview/")),
    `missing preview HTML key: ${keys.join(",")}`
  );
  assert.ok(
    keys.some((key) => key.startsWith("api/v1/")),
    `missing production API key: ${keys.join(",")}`
  );
  assert.ok(
    keys.some((key) => key.startsWith("api/v1-preview/")),
    `missing preview API key: ${keys.join(",")}`
  );

  // Preview invalidation writes only the preview tag marker and purges only
  // the preview EdgeCache runtime.
  const previewPurge = await preview.fetch(
    new Request("https://example.test/actions/invalidate", {
      method: "POST",
    })
  );
  assert.equal(previewPurge.status, 200);
  const purgeBody = (await previewPurge.json()) as {
    result: {
      manifestPersisted: boolean;
      edgeResults: Record<string, boolean>;
    };
  };
  assert.equal(purgeBody.result.manifestPersisted, true);
  assert.equal(preview.stats("EdgeCache").purges, 1);
  assert.equal(prod.stats("EdgeCache").purges, 0);

  const keysAfterPurge = r2.keys();
  assert.ok(
    keysAfterPurge.includes("tags/v1-preview/page-tag.json"),
    `missing preview tag marker: ${keysAfterPurge.join(",")}`
  );
  assert.equal(keysAfterPurge.includes("tags/v1/page-tag.json"), false);

  const prodPageAgain = await prod.fetch("https://example.test/page");
  assert.equal(prodPageAgain.headers.get("cf-cache-status"), "HIT");
  assert.equal(await prodPageAgain.text(), "<h1>page:1</h1>");

  const previewPageAgain = await preview.fetch("https://example.test/page");
  assert.equal(previewPageAgain.headers.get("cf-cache-status"), "MISS");
  assert.equal(await previewPageAgain.text(), "<h1>page:3</h1>");
  assert.equal(htmlCalls, 3);
});

test("E2E hardening: HTML/API R2 stores fail closed on 5xx and Set-Cookie", async () => {
  resetAllStores();

  const WorkerEntrypointBase = createMockWorkerEntrypointBase();
  const r2 = createMockR2Bucket();
  let htmlCalls = 0;
  let apiCalls = 0;

  const app = createCloudflareRemixApp<
    { CACHE: typeof r2.bucket },
    { locale: string }
  >({
    config: { namespace: "e2e-fail-closed" },
    resolveProps: () => ({ locale: "en" }),
    getBucket: (e) => e.CACHE,
    getVersionId: () => "ver-1",
    rules: [
      {
        name: "boom-html",
        match: "/boom",
        kind: "html",
        storage: "r2",
        life: "hours",
        tags: ["html-boom"],
      },
      {
        name: "cookie-api",
        match: "/api/cookie",
        kind: "api",
        storage: "r2",
        life: "hours",
        tags: ["api-cookie"],
      },
    ],
    htmlRouter: {
      fetch() {
        htmlCalls += 1;
        return new Response(`<h1>boom:${htmlCalls}</h1>`, {
          status: 500,
          headers: {
            "content-type": "text/html; charset=utf-8",
            "cache-tag": "internal-html",
            "cdn-cache-control": "public, max-age=999",
            "cloudflare-cdn-cache-control": "public, max-age=999",
          },
        });
      },
    },
    dataRouter: {
      fetch() {
        apiCalls += 1;
        return new Response(`{"rev":${apiCalls}}`, {
          status: 200,
          headers: {
            "content-type": "application/json; charset=utf-8",
            "set-cookie": "sid=1; Path=/",
            "cache-control": "public, max-age=999",
            "cdn-cache-control": "public, max-age=999",
            "cloudflare-cdn-cache-control": "public, max-age=999",
            "cache-tag": "internal-api",
          },
        });
      },
    },
    privateRouter: {
      fetch: () => new Response("private", { status: 404 }),
    },
  });

  const { EdgeCache } = app.createEntrypoints(WorkerEntrypointBase);
  const runtime = createMockWorkersCacheRuntime({
    module: { default: app, EdgeCache },
    env: { CACHE: r2.bucket },
  });

  const html1 = await runtime.fetch("https://example.test/boom");
  assert.equal(html1.status, 500);
  assert.equal(html1.headers.get("cache-control"), "private, no-store");
  assert.equal(html1.headers.get("cache-tag"), null);
  assert.equal(html1.headers.get("cdn-cache-control"), null);
  assert.equal(html1.headers.get("cloudflare-cdn-cache-control"), null);

  const html2 = await runtime.fetch("https://example.test/boom");
  assert.equal(html2.status, 500);
  assert.notEqual(html2.headers.get("cf-cache-status"), "HIT");
  assert.equal(htmlCalls, 2);

  const api1 = await runtime.fetch("https://example.test/api/cookie");
  assert.equal(api1.status, 200);
  assert.equal(api1.headers.get("cache-control"), "private, no-store");
  assert.equal(api1.headers.get("set-cookie"), "sid=1; Path=/");
  assert.equal(api1.headers.get("cache-tag"), null);
  assert.equal(api1.headers.get("cdn-cache-control"), null);
  assert.equal(api1.headers.get("cloudflare-cdn-cache-control"), null);

  const api2 = await runtime.fetch("https://example.test/api/cookie");
  assert.equal(api2.status, 200);
  assert.notEqual(api2.headers.get("cf-cache-status"), "HIT");
  assert.equal(apiCalls, 2);

  await runtime.flush();
  assert.equal(r2.stats.puts, 0);
  assert.equal(r2.keys().length, 0);
});

test("E2E hardening: edgeCache:false fallback, segment HTML metadata, and diagnostics preview keys", async () => {
  resetAllStores();

  const r2 = createMockR2Bucket();
  const observed = {
    cookie: "NOT_CALLED" as string | null,
    htmlCalls: 0,
    apiCalls: 0,
  };

  const app = createCloudflareRemixApp<
    {
      CACHE: typeof r2.bucket;
      VER: string;
      REMIX_CACHE_ENV?: string;
    },
    { locale: string }
  >({
    edgeCache: false,
    config: { namespace: "e2e-fallback" },
    resolveProps: () => ({ locale: "en" }),
    getBucket: (e) => e.CACHE,
    getVersionId: (e) => e.VER,
    getCacheEnv: (e) => e.REMIX_CACHE_ENV,
    rules: [
      {
        name: "segment-local-html",
        match: "/cohort-local",
        kind: "html",
        scope: "segment",
        query: "ignore",
        resolveScope: ({ request }) => {
          const cookie = request.headers.get("cookie") ?? "";
          const m = /(?:^|;\s*)plan=(free|pro)/.exec(cookie);
          return m?.[1] ? { id: `plan:${m[1]}` } : null;
        },
        life: "hours",
        tags: ["cohort-local"],
      },
      {
        name: "preview-html",
        match: "/preview-page",
        kind: "html",
        storage: "r2",
        life: "hours",
        tags: ["preview-page"],
      },
      {
        name: "preview-api",
        match: "/api/preview",
        kind: "api",
        storage: "r2",
        life: "hours",
        tags: ["preview-api"],
      },
    ],
    htmlRouter: {
      fetch(req) {
        observed.htmlCalls += 1;
        observed.cookie = req.headers.get("cookie");
        return new Response(
          `<h1>html:${observed.htmlCalls}:${new URL(req.url).pathname}</h1>`,
          { headers: { "content-type": "text/html; charset=utf-8" } }
        );
      },
    },
    dataRouter: {
      fetch() {
        observed.apiCalls += 1;
        return jsonResponse(
          { rev: observed.apiCalls },
          { edgeFreshSec: 3600, tags: ["preview-api"] }
        );
      },
    },
    privateRouter: {
      fetch: () => new Response("private", { status: 404 }),
    },
  });

  const runtime = createMockWorkersCacheRuntime({
    module: { default: app },
    env: { CACHE: r2.bucket, VER: "ver-1", REMIX_CACHE_ENV: "preview" },
  });

  const cohort = await runtime.fetch(
    new Request("https://example.test/cohort-local", {
      headers: { cookie: "plan=pro", authorization: "Bearer secret" },
    })
  );
  assert.equal(cohort.status, 200);
  assert.equal(await cohort.text(), "<h1>html:1:/cohort-local</h1>");
  assert.equal(observed.cookie, null, "Cookie must be stripped in fallback");
  assert.equal(
    cohort.headers.get("cache-control"),
    "private, max-age=0, must-revalidate"
  );
  assert.match(cohort.headers.get("vary") ?? "", /Cookie/i);
  assert.equal(cohort.headers.get("cache-tag"), null);

  const page = await runtime.fetch("https://example.test/preview-page");
  assert.equal(page.status, 200);
  assert.equal(await page.text(), "<h1>html:2:/preview-page</h1>");

  const api = await runtime.fetch("https://example.test/api/preview");
  assert.equal(api.status, 200);
  assert.deepEqual(await api.json(), { rev: 1 });
  await runtime.flush();

  const keys = r2.keys();
  assert.ok(
    keys.some((key) => key.startsWith("html/ver-1-preview/")),
    `missing preview fallback HTML key: ${keys.join(",")}`
  );
  assert.ok(
    keys.some((key) => key.startsWith("api/v1-preview/")),
    `missing preview fallback API key: ${keys.join(",")}`
  );

  const diagnostics = createCacheDiagnosticsHandler({
    rules: app.rules,
    resolveProps: () => ({ locale: "en" }),
    authorize: () => true,
    getBucket: () => r2.bucket,
    getVersionId: () => "ver-1",
    getCacheEnv: () => "preview",
  });
  const diagRes = await diagnostics(
    new Request(
      "https://example.test/_internal/cache-debug?path=/preview-page"
    ),
    { CACHE: r2.bucket, VER: "ver-1", REMIX_CACHE_ENV: "preview" }
  );
  assert.equal(diagRes.status, 200);
  const diag = (await diagRes.json()) as {
    r2Key: string;
    r2Status: { present: boolean } | null;
  };
  assert.match(diag.r2Key, /^html\/ver-1-preview\//);
  assert.equal(diag.r2Status?.present, true);
});

test("E2E hardening: failed tag snapshot write still invalidates edge and cold isolates via per-tag markers", async () => {
  resetAllStores();

  const WorkerEntrypointBase = createMockWorkerEntrypointBase();
  const base = createMockR2Bucket();
  let snapshotPutAttempts = 0;
  const flakyBucket = {
    get: (key: string) => base.bucket.get(key),
    async put(
      key: string,
      value: Parameters<R2BucketLike["put"]>[1],
      options?: Parameters<R2BucketLike["put"]>[2]
    ) {
      if (key.includes("/_snapshot/")) {
        snapshotPutAttempts += 1;
        throw new Error("snapshot write unavailable");
      }
      return base.bucket.put(key, value, options);
    },
    delete: (keys: string | string[]) => base.bucket.delete(keys),
    list: (options?: { prefix?: string; limit?: number }) =>
      base.bucket.list!(options),
  };

  let renders = 0;
  const app = createCloudflareRemixApp<
    { CACHE: R2BucketLike },
    { locale: string }
  >({
    config: { namespace: "e2e-snapshot" },
    resolveProps: () => ({ locale: "en" }),
    getBucket: (e) => e.CACHE,
    getVersionId: () => "ver-1",
    rules: [
      {
        name: "page",
        match: "/page",
        kind: "html",
        storage: "r2",
        life: "hours",
        tags: ["page-tag"],
      },
      {
        name: "invalidate",
        match: "/actions/invalidate",
        kind: "private",
        methods: ["POST"],
      },
    ],
    htmlRouter: {
      fetch() {
        renders += 1;
        return new Response(`<h1>render:${renders}</h1>`, {
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      },
    },
    privateRouter: {
      async fetch() {
        const result = await revalidateTag("page-tag", { mode: "purge" });
        return jsonResponse({ result });
      },
    },
  });

  const { EdgeCache } = app.createEntrypoints(WorkerEntrypointBase);
  const runtime = createMockWorkersCacheRuntime({
    module: { default: app, EdgeCache },
    env: { CACHE: flakyBucket },
  });

  const first = await runtime.fetch("https://example.test/page");
  assert.equal(first.status, 200);
  assert.equal(await first.text(), "<h1>render:1</h1>");
  await runtime.flush();

  const purge = await runtime.fetch(
    new Request("https://example.test/actions/invalidate", {
      method: "POST",
    })
  );
  assert.equal(purge.status, 200);
  const purgeBody = (await purge.json()) as {
    result: {
      manifestPersisted: boolean;
      edgeResults: Record<string, boolean>;
    };
  };
  assert.equal(purgeBody.result.manifestPersisted, true);
  assert.equal(purgeBody.result.edgeResults.edge, true);
  assert.ok(snapshotPutAttempts >= 1);
  assert.ok(runtime.stats("EdgeCache").purges >= 1);
  assert.ok(base.keys().includes("tags/v1/page-tag.json"));
  assert.equal(base.keys().includes("tags/v1/_snapshot/manifest.json"), false);

  // Simulate a brand-new cold isolate with no in-memory tag manifest/snapshot.
  resetTagManifest();
  const second = await runtime.fetch("https://example.test/page");
  assert.equal(second.status, 200);
  assert.equal(await second.text(), "<h1>render:2</h1>");
  assert.equal(renders, 2);
});
