import assert from "node:assert/strict";

import { test } from "vite-plus/test";

import {
  buildR2ApiKey,
  buildR2HtmlKey,
  createCloudflareRemixGateway,
  REMIX_CACHE_INTERNAL_VERSION_PROP,
  serveApiWithStore,
} from "../src/cloudflare.ts";
import { defineCacheRules, runWithCacheContext } from "../src/index.ts";
import {
  createMockR2Bucket,
  createWaitUntilCollector,
} from "../src/testing.ts";

const path = "/catalog";
const url = "https://example.org" + path;
const request = new Request(url);

test("explicit query allowlist removes noise before edge and R2 key construction", () => {
  const rules = defineCacheRules([
    {
      name: "catalog",
      match: path,
      kind: "html",
      query: { mode: "allowlist", allow: ["q", "sort"] },
    },
  ]);
  function keys(query: string) {
    const result = rules.evaluate(new Request(url + "?" + query), {}, {});
    assert.equal(result.kind, "html");
    return [result.canonicalCacheUrl, buildR2HtmlKey(result.cacheKey)];
  }
  const base = keys("q=A%2BB&sort=name");
  assert.deepEqual(
    keys("sort=name&fbclid=1&utm_x=1&page=999&gclid=x&q=A%2bB&foo=bar"),
    base
  );
  assert.notDeepEqual(keys("sort=name&q=A+B"), base);
});

test("allowParams belongs to the matched route and bounds duplicate scalar values", () => {
  // Proposed shorthand for scalar URLSearchParams.get semantics.
  const routes = [
    { name: "catalog", match: path, kind: "html", allowParams: ["sort"] },
    {
      name: "search",
      match: "/catalog/search",
      kind: "api",
      allowParams: ["q"],
    },
  ] as const;
  const rules = defineCacheRules(routes);
  const query =
    "?Q=wrong&sort=name&q=Ab" + "&q=second".repeat(256) + "&page=999";
  for (const suffix of ["", "/search"]) {
    const rule = rules.evaluate(new Request(url + suffix + query), {}, {});
    const canonical = suffix ? "q=Ab" : "sort=name";
    const expected = rules.evaluate(
      new Request(url + suffix + "?" + canonical),
      {},
      {}
    );
    assert.equal(rule.canonicalQuery, canonical);
    assert.equal(rule.canonicalCacheUrl, expected.canonicalCacheUrl);
    assert.equal(rule.cacheKey, expected.cacheKey);
  }
});

type Route =
  | { kind: "html" }
  | { kind: "api"; routeId: string; version?: string };

// Hold the URL and application key constant so the path cannot mask a missing
// route dimension. Observe exactly what the gateway sends to the binding.
async function edge(route: Route, build?: string) {
  const classify = () => ({ ...route, props: {}, cacheKey: url });
  const unexpected = async (): Promise<Response> =>
    assert.fail("expected loopback");
  const resolve = (_ctx: unknown, props: Record<string, unknown>) => ({
    fetch: (_request: Request, init?: { cf?: { cacheKey?: string } }) =>
      Response.json({ props, key: init?.cf?.cacheKey }),
  });
  const gateway = createCloudflareRemixGateway<
    unknown,
    Record<string, unknown>
  >({
    classify,
    resolveApiEntrypoint: resolve,
    resolveHtmlEntrypoint: resolve,
    fallbackApi: unexpected,
    fallbackHtml: unexpected,
    handlePrivate: unexpected,
  });
  const env = build ? { CF_VERSION_METADATA: { id: build } } : {};
  const response = await gateway(request, env, createWaitUntilCollector().ctx);
  assert.equal(response.status, 200);
  return (await response.json()) as {
    props: Record<string, unknown>;
    key: string;
  };
}

const inventory = { kind: "api", routeId: "inventory" } as const;
const prices = { kind: "api", routeId: "prices" } as const;

test("API identity works without global versions and survives UI builds", async () => {
  const a = await edge(inventory, "build-a");
  assert.ok(a.key);
  assert.deepEqual(await edge(inventory, "build-b"), a);
  assert.equal(a.props[REMIX_CACHE_INTERNAL_VERSION_PROP], undefined);
  const durable = (buildVersion: string) =>
    runWithCacheContext({ buildVersion }, () => buildR2ApiKey(path));
  assert.equal(durable("build-a"), durable("build-b"));
});

for (const build of ["build-a", undefined]) {
  test(`UI edge automatically uses ${build ?? "dev"} without a version callback`, async () => {
    const result = await edge({ kind: "html" }, build);
    assert.equal(
      result.props[REMIX_CACHE_INTERNAL_VERSION_PROP],
      build ?? "dev"
    );
  });

  test(`HTML R2 automatically uses ${build ?? "dev"} without a global version`, () => {
    const key = runWithCacheContext({ buildVersion: build }, () =>
      buildR2HtmlKey(path)
    );
    assert.equal(key, buildR2HtmlKey(path, build ?? "dev"));
  });
}

test("EdgeCache separates API route IDs on a reused URL", async () => {
  assert.notDeepEqual(await edge(prices), await edge(inventory));
});

test("EdgeCache rotates only the versioned API interface", async () => {
  const other = await edge(prices);
  const before = await edge(inventory);
  const after = await edge({ ...inventory, version: "2" });
  assert.deepEqual(await edge(prices), other);
  assert.notDeepEqual(before, after);
});

test("R2 isolates route IDs, retains unrelated hits and keeps old versions readable", async () => {
  const r2 = createMockR2Bucket();
  const wait = createWaitUntilCollector();
  let renders = 0;
  async function read(routeId: string, version?: string) {
    const options = {
      mode: "edge-and-r2" as const,
      cacheKey: path,
      routeId,
      version,
      bucket: r2.bucket,
      execCtx: wait.ctx,
      policyFor: () => ({
        freshSec: 60,
        staleSec: 0,
        staleIfErrorSec: 0,
        browser: "public, max-age=60",
      }),
    };
    const res = await serveApiWithStore(
      request,
      options,
      async () => new Response(String(++renders))
    );
    await wait.flush();
    return res.text();
  }
  assert.deepEqual(
    [
      await read("prices"),
      await read("inventory"),
      await read("inventory", "2"),
      await read("prices"),
      await read("inventory", "2"),
      await read("inventory"),
    ],
    ["1", "2", "3", "1", "3", "2"]
  );
  assert.equal(r2.stats.puts, 3);
});
