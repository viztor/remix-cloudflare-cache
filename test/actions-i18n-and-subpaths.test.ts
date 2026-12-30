import assert from "node:assert/strict";

import { test } from "vite-plus/test";

import { defineCfRemixCacheConfig, withCfRemixCache } from "../src/cf.ts";
import {
  createCfCacheConfig,
  createWranglerCacheConfig,
} from "../src/cloudflare-config.ts";
import {
  resetApiStoreState,
  resetHtmlStoreState,
  serveApiWithStore,
  serveHtmlWithStore,
} from "../src/cloudflare.ts";
import { createI18nRouter } from "../src/i18n.ts";
import {
  ACTION_REVALIDATED_HEADER,
  buildImplicitPathTags,
  cacheLife,
  cacheSignal,
  cacheTag,
  cachedLoader,
  createServerAction,
  getCollectedTags,
  getEffectiveCacheLife,
  jsonResponse,
  refresh,
  resetDataCache,
  resetTagManifest,
  revalidatePath,
  revalidateTag,
  runWithActionContext,
  runWithCacheContext,
  runWithDetachedCacheObservations,
  updateTag,
} from "../src/index.ts";
import {
  createMockAssets,
  createMockCacheApi,
  createMockD1Database,
  createMockEdgeInvalidators,
  createMockKvNamespace,
  createMockR2Bucket,
  createWaitUntilCollector,
} from "../src/testing.ts";
import { useClock } from "./clock.ts";

test("React 19 cacheSignal() aborts on scope exit and isolates detached SWR observations", async () => {
  assert.equal(cacheSignal(), null);

  let innerSignal: AbortSignal | null = null;
  let detachedSignal: AbortSignal | null = null;

  await runWithCacheContext({ isolated: true }, async () => {
    innerSignal = cacheSignal();
    assert.ok(innerSignal);
    assert.equal(innerSignal.aborted, false);
    cacheTag("outer:tag");
    cacheLife("hours");

    // Detached SWR observation scope has its own tags, cacheLife, and AbortSignal.
    await runWithDetachedCacheObservations(async () => {
      detachedSignal = cacheSignal();
      assert.ok(detachedSignal);
      assert.notEqual(detachedSignal, innerSignal);
      assert.equal(detachedSignal.aborted, false);
      cacheTag("detached:only");
      cacheLife("seconds");
      assert.deepEqual(getCollectedTags(), ["detached:only"]);
      assert.equal(getEffectiveCacheLife()?.revalidate, 1);
    });

    assert.equal(detachedSignal!.aborted, true);
    assert.equal(innerSignal.aborted, false);
    // Outer scope was completely unaffected by the detached refresh!
    assert.deepEqual(getCollectedTags(), ["outer:tag"]);
    assert.equal(getEffectiveCacheLife()?.revalidate, 3600);
  });

  assert.equal(innerSignal!.aborted, true);
  assert.equal(cacheSignal(), null);
});

test("Next.js 16 minimum-wins cacheLife propagation tightens HTML and API responses on both MISS and HIT", async () => {
  const advance = useClock();
  resetDataCache();
  resetHtmlStoreState();
  resetApiStoreState();
  resetTagManifest();

  const r2 = createMockR2Bucket();
  const wait = createWaitUntilCollector();

  const loadSlow = cachedLoader(
    { name: "slow-catalog", life: "days", tags: ["catalog"] },
    async () => ({ items: 42 })
  );
  const loadFast = cachedLoader(
    {
      name: "fast-ticker",
      life: { revalidate: 10, expire: 90 },
      tags: ["ticker"],
    },
    async () => ({ price: 9.99 })
  );

  const hourPolicy = {
    freshSec: 3600,
    staleSec: 86_400,
    staleIfErrorSec: 86_400,
    browser: "public, max-age=0, must-revalidate",
  };

  // First render (MISS on both loaders): nested 10s/90s loader tightens 3600s HTML policy to 10s fresh / 80s SWR!
  await runWithCacheContext(
    { execCtx: wait.ctx, r2: r2.bucket, isolated: true },
    async () => {
      const html = await serveHtmlWithStore(
        new Request("https://example.com/dashboard"),
        {
          cacheKey: "html:dashboard",
          versionId: "v1",
          policyFor: () => hourPolicy,
          tagsFor: () => ["page:dashboard"],
        },
        async () => {
          const [c, t] = await Promise.all([loadSlow(), loadFast()]);
          return new Response(`<html>${c.items}:${t.price}</html>`, {
            headers: { "content-type": "text/html; charset=utf-8" },
          });
        }
      );
      assert.equal(
        html.headers.get("cdn-cache-control"),
        "public, max-age=10, stale-while-revalidate=80, stale-if-error=86400"
      );
      assert.equal(
        html.headers.get("cache-tag"),
        "page:dashboard,v-v1,catalog,ticker"
      );
    }
  );
  await wait.flush();

  // Second request hitting warm L1 loaders in an API route STILL propagates minimum-wins cacheLife!
  advance(1000);
  await runWithCacheContext(
    { execCtx: wait.ctx, r2: r2.bucket, isolated: true },
    async () => {
      const api = await serveApiWithStore(
        new Request("https://example.com/api/dashboard"),
        {
          mode: "edge-only",
          cacheKey: "api:dashboard",
          policyFor: () => hourPolicy,
        },
        async () => {
          const [c, t] = await Promise.all([loadSlow(), loadFast()]);
          return jsonResponse({ c, t });
        }
      );
      assert.equal(
        api.headers.get("cdn-cache-control"),
        "public, max-age=9, stale-while-revalidate=80, stale-if-error=86400"
      );
    }
  );
});

test("Server Action updateTag() enforces action phase, delivers same-request RYW, and coalesces edge purges", async () => {
  resetDataCache();
  resetTagManifest();

  const r2 = createMockR2Bucket();
  const l2 = createMockCacheApi();
  const edge = createMockEdgeInvalidators(["html", "api"]);
  const wait = createWaitUntilCollector();

  // Calling updateTag() or refresh() outside action phase throws strictly!
  await assert.rejects(
    () => updateTag("co:a"),
    /can only be called inside a Server Action/
  );
  assert.throws(() => refresh(), /can only be called inside a Server Action/);

  let rev = 1;
  const loadItem = cachedLoader(
    {
      name: "item",
      key: (id: string) => id,
      life: "hours",
      tags: (id) => [`item:${id}`],
    },
    async (id: string) => ({ id, rev })
  );

  // Warm cache with rev 1
  await runWithCacheContext(
    { execCtx: wait.ctx, r2: r2.bucket, sharedCache: l2.cache, isolated: true },
    async () => {
      const initial = await loadItem("42");
      assert.equal(initial.rev, 1);
    }
  );
  await wait.flush();

  // Server Action updates rev -> calls updateTag + revalidatePath + revalidateTag ->
  // 1) Immediate same-request read-your-own-writes returns rev 2
  // 2) All edge purges coalesce into ONE batched call per entrypoint at action exit!
  await new Promise((r) => setTimeout(r, 5));
  const action = createServerAction(
    async () => {
      rev = 2;
      const r1 = await updateTag("item:42");
      const r2Res = await revalidatePath("/items/42");
      const r3 = await revalidateTag("items", "max");
      assert.equal(r1.batched, true);
      assert.equal(r2Res.batched, true);
      assert.equal(r3.batched, true);

      // Same-request RYW bypasses warm L1/L2/L3 and sees rev 2 immediately!
      const fresh = await loadItem("42");
      return jsonResponse({ fresh });
    },
    {
      getCacheContext: () => ({
        execCtx: wait.ctx,
        r2: r2.bucket,
        sharedCache: l2.cache,
        edgeInvalidators: edge.invalidators,
      }),
    }
  );

  const res = await action({});
  assert.equal(res.headers.get("cache-control"), "private, no-store");
  assert.equal(
    res.headers.get(ACTION_REVALIDATED_HEADER),
    "static-and-dynamic"
  );
  const body = (await res.json()) as { fresh: { id: string; rev: number } };
  assert.deepEqual(body.fresh, { id: "42", rev: 2 });

  // Coalesced: 1 `purge` batch (`item:42`, `_rt:/items/42`) + 1 `invalidate` batch (`items`) per entrypoint!
  const htmlPurges = edge.calls.filter(
    (c) => c.target === "html" && c.op === "purge"
  );
  const htmlInvalidates = edge.calls.filter(
    (c) => c.target === "html" && c.op === "invalidate"
  );
  assert.equal(htmlPurges.length, 1);
  assert.deepEqual(htmlPurges[0]?.options.tags, ["item:42", "_rt:/items/42"]);
  assert.equal(htmlInvalidates.length, 1);
  assert.deepEqual(htmlInvalidates[0]?.options.tags, ["items"]);
});

test("Load-bearing ordering: failed durable R2 tag write skips edge purge so edge never re-caches stale data", async () => {
  resetTagManifest();
  const brokenR2 = createMockR2Bucket({ failPut: true });
  const edge = createMockEdgeInvalidators(["html", "api"]);

  const { drained } = await runWithActionContext(
    { r2: brokenR2.bucket, edgeInvalidators: edge.invalidators },
    async () => {
      const res = await updateTag("item:99");
      assert.equal(res.manifestPersisted, false);
    }
  );

  assert.equal(drained.batchesDispatched, 0);
  assert.equal(edge.calls.length, 0);
});

test("O(1) implicit path/layout tags + revalidatePath handle single-locale, all-locale, layout cascade, dynamic page pattern, and CJK paths", async () => {
  resetHtmlStoreState();
  resetTagManifest();
  const r2 = createMockR2Bucket();
  const wait = createWaitUntilCollector();
  const i18n = createI18nRouter({
    locales: ["en", "zh"] as const,
    defaultLocale: "en",
    strategy: "prefix-except-default",
  });

  // Verify ASCII-safe encoding for CJK path
  const cjkTags = buildImplicitPathTags("/zh/co/星光书店", { i18n });
  assert.ok(cjkTags.every((t) => /^[\x21-\x7e]+$/.test(t) && !t.includes(",")));
  assert.ok(cjkTags.includes("_rt:/co/%E6%98%9F%E5%85%89%E4%B9%A6%E5%BA%97"));
  assert.ok(
    cjkTags.includes("_rt:loc:zh:/co/%E6%98%9F%E5%85%89%E4%B9%A6%E5%BA%97")
  );
  assert.ok(cjkTags.includes("_rt:/co/layout"));
  assert.ok(cjkTags.includes("_rt:loc:zh:/co/layout"));

  let renderCount = 0;
  const renderPage = async (
    urlStr: string,
    locale: "en" | "zh",
    routePattern?: string
  ) => {
    const req = new Request(urlStr);
    return runWithCacheContext(
      {
        execCtx: wait.ctx,
        r2: r2.bucket,
        config: { namespace: "p" },
        isolated: true,
      },
      () =>
        serveHtmlWithStore(
          req,
          {
            cacheKey: `${locale}:${new URL(urlStr).pathname}`,
            versionId: "v1",
            policyFor: () => ({
              freshSec: 3600,
              staleSec: 86_400,
              staleIfErrorSec: 0,
              browser: "public, max-age=0, must-revalidate",
            }),
            implicitPathTags: { i18n, locale, routePattern },
          },
          async () => {
            renderCount += 1;
            return new Response(`<html>${urlStr}#${renderCount}</html>`, {
              headers: { "content-type": "text/html; charset=utf-8" },
            });
          }
        )
    );
  };

  // Warm 3 pages: EN `/co/a`, ZH `/zh/co/a`, and EN `/co/b`
  await renderPage("https://example.com/co/a", "en", "/co/:slug");
  await renderPage("https://example.com/zh/co/a", "zh", "/co/:slug");
  await renderPage("https://example.com/co/b", "en", "/co/:slug");
  await wait.flush();
  assert.equal(renderCount, 3);

  // 1. Explicit prefixed path with `i18n` invalidates ONLY `/zh/co/a`
  await new Promise((r) => setTimeout(r, 5));
  await runWithCacheContext({ r2: r2.bucket, isolated: true }, () =>
    revalidatePath("/zh/co/a", { i18n, mode: "purge" })
  );
  assert.equal(
    (
      await renderPage("https://example.com/co/a", "en", "/co/:slug")
    ).headers.get("x-p-store"),
    "R2-HIT"
  );
  assert.equal(
    (
      await renderPage("https://example.com/zh/co/a", "zh", "/co/:slug")
    ).headers.get("x-p-store"),
    "MISS"
  );
  await wait.flush();

  // 2. Layout cascade `revalidatePath("/co", "layout")` invalidates ALL `/co/*` across ALL locales in 1 tag!
  await new Promise((r) => setTimeout(r, 5));
  const layoutRes = await runWithCacheContext(
    { r2: r2.bucket, isolated: true },
    () => revalidatePath("/co", { type: "layout", mode: "purge" })
  );
  assert.equal(layoutRes.implicitTag, "_rt:/co/layout");
  assert.equal(
    (
      await renderPage("https://example.com/co/a", "en", "/co/:slug")
    ).headers.get("x-p-store"),
    "MISS"
  );
  assert.equal(
    (
      await renderPage("https://example.com/zh/co/a", "zh", "/co/:slug")
    ).headers.get("x-p-store"),
    "MISS"
  );
  assert.equal(
    (
      await renderPage("https://example.com/co/b", "en", "/co/:slug")
    ).headers.get("x-p-store"),
    "MISS"
  );
});

test("remix-cloudflare-cache/i18n follows Next.js URL-only rendering by default plus query/cookie redirects, translatedPaths, hreflang, and prerender expansion", () => {
  const i18n = createI18nRouter({
    locales: ["en", "zh"] as const,
    defaultLocale: "en",
    strategy: "prefix-except-default",
    localeAliases: { "zh-cn": "zh", cn: "zh" },
    domains: { "cn.example.com": "zh" },
    translatedPaths: ["/", "/co", "/co/*", "/guides/*"],
  });

  // URL prefix & domain own rendered locale; cookies and ?lang= NEVER swap HTML on an unprefixed URL!
  assert.equal(
    i18n.resolveRequest(new Request("https://www.example.com/zh/co/foo"))
      .locale,
    "zh"
  );
  assert.equal(
    i18n.resolveRequest(new Request("https://cn.example.com/co/foo")).source,
    "domain"
  );
  assert.equal(
    i18n.resolveRequest(new Request("https://www.example.com/co?lang=zh-CN"))
      .locale,
    "en"
  );
  assert.equal(
    i18n.resolveRequest(
      new Request("https://www.example.com/co", {
        headers: { cookie: "lang=zh" },
      })
    ).locale,
    "en"
  );

  // Instead of rendering mixed HTML, `?lang=zh-CN` triggers a 302 redirect to `/zh/co` (stripping `lang`).
  const querySwitch = i18n.canonicalRedirect(
    new Request("https://www.example.com/co?lang=zh-CN&page=2")
  );
  assert.equal(querySwitch?.status, 302);
  assert.equal(
    querySwitch?.headers.get("location"),
    "https://www.example.com/zh/co?page=2"
  );
  assert.equal(querySwitch?.headers.get("cache-control"), "private, no-store");

  // Optional Next.js NEXT_LOCALE root-only redirect cookie (never alters HTML at `/`)
  const withCookieRedirect = createI18nRouter({
    locales: ["en", "zh"] as const,
    defaultLocale: "en",
    strategy: "prefix-except-default",
    redirectCookieName: "NEXT_LOCALE",
  });
  const rootCookieRedir = withCookieRedirect.canonicalRedirect(
    new Request("https://www.example.com/", {
      headers: { cookie: "NEXT_LOCALE=zh" },
    })
  );
  assert.equal(rootCookieRedir?.status, 302);
  assert.equal(
    rootCookieRedir?.headers.get("location"),
    "https://www.example.com/zh"
  );
  // Deep paths are never hijacked by redirectCookieName
  assert.equal(
    withCookieRedirect.canonicalRedirect(
      new Request("https://www.example.com/co/foo", {
        headers: { cookie: "NEXT_LOCALE=zh" },
      })
    ),
    null
  );

  // Explicit `strategy: "cookie"` still supports cookie & query rendering when opted in
  const cookieOnly = createI18nRouter({
    locales: ["en", "zh"] as const,
    defaultLocale: "en",
    strategy: "cookie",
  });
  assert.equal(
    cookieOnly.resolveRequest(
      new Request("https://www.example.com/co", {
        headers: { cookie: "lang=zh" },
      })
    ).locale,
    "zh"
  );

  // Partial translatedPaths: `/co/foo` translates, `/billing` stays canonical EN
  assert.equal(i18n.localizePath("/co/foo", "zh"), "/zh/co/foo");
  assert.equal(i18n.localizePath("/billing", "zh"), "/billing");

  // 301 canonical redirects
  const dupDefault = i18n.canonicalRedirect(
    new Request("https://www.example.com/en/co/foo?page=2")
  );
  assert.equal(dupDefault?.status, 301);
  assert.equal(
    dupDefault?.headers.get("location"),
    "https://www.example.com/co/foo?page=2"
  );

  const untranslatedZh = i18n.canonicalRedirect(
    new Request("https://www.example.com/zh/billing")
  );
  assert.equal(untranslatedZh?.status, 301);
  assert.equal(
    untranslatedZh?.headers.get("location"),
    "https://www.example.com/billing"
  );

  // hreflang alternates omit untranslated locales
  assert.deepEqual(
    i18n.buildAlternateLinks("/billing", "https://www.example.com"),
    [
      { locale: "en", href: "https://www.example.com/billing" },
      { locale: "x-default", href: "https://www.example.com/billing" },
    ]
  );
  assert.deepEqual(
    i18n.buildAlternateLinks("/co/foo", "https://www.example.com"),
    [
      { locale: "en", href: "https://www.example.com/co/foo" },
      { locale: "zh", href: "https://www.example.com/zh/co/foo" },
      { locale: "x-default", href: "https://www.example.com/co/foo" },
    ]
  );

  // stripRouterRequest prepares canonical path + locale headers
  const stripped = i18n.stripRouterRequest(
    new Request("https://www.example.com/zh/co/foo")
  );
  assert.equal(new URL(stripped.request.url).pathname, "/co/foo");
  assert.equal(stripped.request.headers.get("x-remix-locale"), "zh");
  assert.equal(
    stripped.request.headers.get("x-remix-original-path"),
    "/zh/co/foo"
  );

  // Prerender expansion respects translatedPaths
  assert.deepEqual(
    i18n.expandPrerenderRoutes(["/", "/guides/intro", "/billing"]),
    [
      { locale: "en", routes: ["/", "/guides/intro", "/billing"] },
      { locale: "zh", routes: ["/zh", "/zh/guides/intro"] },
    ]
  );

  // prefix-always redirects `/` -> `/en` (301) or `/fr` (302 with redirectCookieName)
  const always = createI18nRouter({
    locales: ["en", "fr"] as const,
    defaultLocale: "en",
    strategy: "prefix-always",
    redirectCookieName: "NEXT_LOCALE",
  });
  const rootRedir = always.canonicalRedirect(
    new Request("https://example.com/")
  );
  assert.equal(rootRedir?.status, 301);
  assert.equal(rootRedir?.headers.get("location"), "https://example.com/en");

  const frCookieRedir = always.canonicalRedirect(
    new Request("https://example.com/pricing", {
      headers: { cookie: "NEXT_LOCALE=fr" },
    })
  );
  assert.equal(frCookieRedir?.status, 302);
  assert.equal(
    frCookieRedir?.headers.get("location"),
    "https://example.com/fr/pricing"
  );
});

test("remix-cloudflare-cache/cf and cloudflare/config enforce verified schemas & 2-lane EdgeCache + 3-lane opt-in invariants", async () => {
  // cf-cli adapter matches @cloudflare/config strict Zod schema (`exports`, no `"default"` export, no `assets.directory`)
  const cf = createCfCacheConfig({ extraRunWorkerFirst: ["/api/*"] });
  assert.equal(cf.cache.enabled, false);
  assert.equal(cf.cache.crossVersionCache, true);
  assert.deepEqual(cf.exports, {
    EdgeCache: { type: "worker", cache: { enabled: true } },
  });
  assert.equal("default" in cf.exports, false);
  assert.deepEqual(cf.assets.runWorkerFirst, ["/__prerender/*", "/api/*"]);

  // Optional 3-lane opt-in (`pageEntrypoint: "PageCache"`, `dataEntrypoint: "DataCache"`)
  const cfThreeLane = createCfCacheConfig({
    pageEntrypoint: "PageCache",
    dataEntrypoint: "DataCache",
    crossVersionCache: false,
  });
  assert.equal(cfThreeLane.cache.crossVersionCache, false);
  assert.deepEqual(cfThreeLane.exports, {
    PageCache: { type: "worker", cache: { enabled: true } },
    DataCache: { type: "worker", cache: { enabled: true } },
  });

  const definedCf = defineCfRemixCacheConfig(
    (c: Record<string, unknown>) => c,
    {
      worker: {
        name: "app-web",
        compatibilityDate: "2026-10-01",
        exports: { MyDo: { type: "durable-object", storage: "sqlite" } },
      },
    }
  ) as { worker: ReturnType<typeof withCfRemixCache> };
  assert.deepEqual(definedCf.worker.exports.EdgeCache, {
    type: "worker",
    cache: { enabled: true },
  });
  assert.deepEqual(definedCf.worker.exports.MyDo, {
    type: "durable-object",
    storage: "sqlite",
  });
  assert.deepEqual(definedCf.worker.compatibilityFlags, ["nodejs_compat"]);
  assert.deepEqual(definedCf.worker.env.CF_VERSION_METADATA, {
    type: "version-metadata",
  });
  assert.deepEqual(definedCf.worker.env.REMIX_CACHE_ENV, {
    type: "text",
    value: "production",
  });

  // Contextual callback form `({ isPreview, mode }) => ...` isolates preview caches automatically!
  const cfFactory = defineCfRemixCacheConfig(
    (fn: (ctx: { isPreview?: boolean; mode?: string }) => unknown) => fn,
    ({ isPreview }) => ({
      worker: {
        name: isPreview ? "app-preview" : "app",
        compatibilityDate: "2026-10-01",
      },
    })
  );
  const previewBuilt = cfFactory({ isPreview: true, mode: "production" }) as {
    worker: ReturnType<typeof withCfRemixCache>;
  };
  const stagingBuilt = cfFactory({ isPreview: false, mode: "staging" }) as {
    worker: ReturnType<typeof withCfRemixCache>;
  };
  assert.equal(previewBuilt.worker.name, "app-preview");
  assert.deepEqual(previewBuilt.worker.env.REMIX_CACHE_ENV, {
    type: "text",
    value: "preview",
  });
  assert.deepEqual(stagingBuilt.worker.env.REMIX_CACHE_ENV, {
    type: "text",
    value: "staging",
  });

  // No-prerender (`prerenderPrefix: null`) emits explicit `runWorkerFirst: false` so static assets are $0
  const noPrerender = createCfCacheConfig({
    prerenderPrefix: null,
  });
  assert.deepEqual(Object.keys(noPrerender.exports), ["EdgeCache"]);
  assert.equal(noPrerender.assets.runWorkerFirst, false);

  // Backwards-compatible `apiEntrypoint` alias still works seamlessly for 3-lane Wrangler
  const wrangler = createWranglerCacheConfig({
    prerenderPrefix: "/__snap",
    pageEntrypoint: "PageCache",
    apiEntrypoint: "CustomData",
    crossVersionCache: false,
  });
  assert.equal(wrangler.cache.cross_version_cache, false);
  assert.deepEqual(wrangler.entrypoints.PageCache, {
    cache: { enabled: true },
  });
  assert.deepEqual(wrangler.entrypoints.CustomData, {
    cache: { enabled: true },
  });
  assert.deepEqual(wrangler.assets.run_worker_first, ["/__snap/*"]);

  // Rejects forbidden `"default"` export name and colliding entrypoint names
  assert.throws(
    () => createCfCacheConfig({ edgeEntrypoint: "default" }),
    /SyntaxError/
  );
  assert.throws(
    () =>
      withCfRemixCache({
        exports: { default: { type: "worker", cache: { enabled: false } } },
      }),
    /must not contain "default"/
  );
  assert.throws(
    () =>
      createCfCacheConfig({
        edgeEntrypoint: "Shared",
        dataEntrypoint: "Shared",
      }),
    /distinct names/
  );
  assert.throws(
    () =>
      createCfCacheConfig({
        edgeEntrypoint: "EdgeCache",
        tenantEpochDo: { exportName: "EdgeCache" },
      }),
    /distinct from cached WorkerEntrypoint/
  );

  // Unified `tenantEpochDo` across `createCfCacheConfig`, `withCfRemixCache`, and `createWranglerCacheConfig`
  const cfWithDo = withCfRemixCache(
    { name: "saas-web" },
    { tenantEpochDo: true }
  );
  assert.deepEqual(cfWithDo.exports.TenantEpochDO, {
    type: "durable-object",
    storage: "sqlite",
  });
  assert.deepEqual(cfWithDo.env.TENANT_EPOCH, {
    type: "durable-object",
    worker: "saas-web",
    exportName: "TenantEpochDO",
  });

  const wranglerWithDo = createWranglerCacheConfig({
    tenantEpochDo: {
      exportName: "OrgEpochDO",
      bindingName: "ORG_EPOCH",
      workerName: "saas-web",
    },
  });
  assert.deepEqual(wranglerWithDo.durable_objects, {
    bindings: [
      {
        name: "ORG_EPOCH",
        class_name: "OrgEpochDO",
        script_name: "saas-web",
      },
    ],
  });
  assert.deepEqual(wranglerWithDo.migrations, [
    { tag: "v1", new_sqlite_classes: ["OrgEpochDO"] },
  ]);

  // Verify testing mocks round-trip cleanly
  const kv = createMockKvNamespace();
  await kv.kv.put("k", JSON.stringify({ ok: true }));
  assert.deepEqual(await kv.kv.get("k", { type: "json" }), { ok: true });

  const assets = createMockAssets({ "/index.html": "<h1>hi</h1>" });
  const hit = await assets.assets.fetch("https://example.com/index.html");
  assert.equal(hit.status, 200);
  assert.equal(await hit.text(), "<h1>hi</h1>");

  const d1 = createMockD1Database();
  const s1 = d1.db.withSession?.("first-unconstrained");
  assert.equal(s1?.getBookmark?.(), "bm-1");
  assert.deepEqual(d1.constraints, ["first-unconstrained"]);
});
