import assert from "node:assert/strict";

import { test } from "vite-plus/test";

import {
  REMIX_CACHE_INTERNAL_COHORT_PROP,
  REMIX_CACHE_INTERNAL_LANE_PROP,
  REMIX_CACHE_INTERNAL_REP_PROP,
} from "../src/cloudflare-entrypoints.ts";
import {
  cache,
  createCloudflareRemixGateway,
  createEdgeFrameResolver,
  createRemixCacheMiddleware,
  remixCache,
  runWithCacheRuntime,
} from "../src/cloudflare.ts";
import {
  createCacheContext,
  evaluateTagState,
  getActiveUserEpoch,
  resetTagManifest,
  runWithCacheContext,
  setActiveUserEpoch,
} from "../src/index.ts";
import {
  createMockCacheApi,
  createMockR2Bucket,
  createWaitUntilCollector,
} from "../src/testing.ts";

test("a lazy public stream is marked non-reusable before it can bail out", async () => {
  const wait = createWaitUntilCollector();
  const cacheApi = createMockCacheApi();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const root = remixCache({ buildVersion: "v9" });
  const route = cache({ ttl: 600 });
  const request = new Request("https://site.example/late");
  const pendingResponse = runWithCacheRuntime(
    { ctx: wait.ctx, buildVersion: "v9", sharedCache: cacheApi.cache },
    () => {
      const context = {
        request,
        url: new URL(request.url),
        method: "GET",
      } as {
        request: Request;
        url: URL;
        method: string;
        cache?: ReturnType<typeof createCacheContext>;
      };
      return root(context, () =>
        route(context, () => {
          return new Response(
            new ReadableStream<Uint8Array>({
              async pull(controller) {
                await gate;
                context.cache?.noStore();
                controller.enqueue(new TextEncoder().encode("<p>late</p>"));
                controller.close();
              },
            }),
            { headers: { "content-type": "text/html" } }
          );
        })
      );
    }
  );
  const response = await pendingResponse;
  assert.match(response.headers.get("vary") ?? "", /\*/);
  assert.equal(response.headers.get("x-remix-cache"), "MISS");
  release();
  assert.equal(await response.text(), "<p>late</p>");
  await wait.flush();
});

test("path invalidation reaches query and top-frame variants in L2", async () => {
  const wait = createWaitUntilCollector();
  const cacheApi = createMockCacheApi();
  const root = remixCache({ buildVersion: "v9", l1: false });
  const route = cache({ ttl: 600, varyByTopFrameSrc: true });
  let renders = 0;
  const dispatch = (request: Request) =>
    runWithCacheRuntime(
      { ctx: wait.ctx, buildVersion: "v9", sharedCache: cacheApi.cache },
      () => {
        const context = {
          request,
          url: new URL(request.url),
          method: request.method,
        } as {
          request: Request;
          url: URL;
          method: string;
          cache?: ReturnType<typeof createCacheContext>;
        };
        return root(context, () => {
          if (request.method === "POST") {
            return context
              .cache!.invalidate({ paths: ["/variants"], mode: "purge" })
              .then(() => new Response(null, { status: 303 }));
          }
          return route(
            context,
            () =>
              new Response(`render-${++renders}`, {
                headers: { "content-type": "text/html" },
              })
          );
        });
      }
    );

  const requests = [
    new Request("https://site.example/variants?tab=2"),
    new Request("https://site.example/variants", {
      headers: {
        "x-remix-frame": "true",
        "x-remix-target": "panel",
        "x-remix-top-frame-src": "/home",
      },
    }),
  ];
  for (const request of requests) {
    const response = await dispatch(request);
    assert.equal(response.headers.get("x-remix-cache"), "MISS");
    await response.text();
  }
  await wait.flush();
  assert.equal(renders, 2);

  const post = await dispatch(
    new Request("https://site.example/variants", { method: "POST" })
  );
  assert.equal(post.status, 303);
  await wait.flush();

  for (const request of requests) {
    const response = await dispatch(request);
    assert.equal(response.headers.get("x-remix-cache"), "MISS");
    assert.match(await response.text(), /^render-/);
  }
  await wait.flush();
  assert.equal(renders, 4);
});

test("path invalidation also expires private L2 variants", async () => {
  const wait = createWaitUntilCollector();
  const cacheApi = createMockCacheApi();
  const root = remixCache({
    buildVersion: "v9",
    l1: false,
    resolveUserEpoch: (request) => request.headers.get("x-user-epoch"),
  });
  const route = cache({ ttl: 600, scope: "private" });
  let renders = 0;
  const dispatch = (request: Request) =>
    runWithCacheRuntime(
      { ctx: wait.ctx, buildVersion: "v9", sharedCache: cacheApi.cache },
      () => {
        const context = {
          request,
          url: new URL(request.url),
          method: request.method,
        } as {
          request: Request;
          url: URL;
          method: string;
          cache?: ReturnType<typeof createCacheContext>;
        };
        return root(context, () => {
          if (request.method === "POST") {
            return context
              .cache!.invalidate({ paths: ["/private-variant"], mode: "purge" })
              .then(() => new Response(null, { status: 303 }));
          }
          return route(
            context,
            () =>
              new Response(`private-${++renders}`, {
                headers: { "content-type": "text/html" },
              })
          );
        });
      }
    );
  const get = () =>
    dispatch(
      new Request("https://site.example/private-variant", {
        headers: { "x-user-epoch": "alice-epoch" },
      })
    );
  const first = await get();
  assert.equal(await first.text(), "private-1");
  await wait.flush();
  const hit = await get();
  assert.equal(await hit.text(), "private-1");

  const post = await dispatch(
    new Request("https://site.example/private-variant", { method: "POST" })
  );
  assert.equal(post.status, 303);
  await wait.flush();

  const refreshed = await get();
  assert.equal(await refreshed.text(), "private-2");
  await wait.flush();
});

test("frame redirect loops fail explicitly instead of recursing forever", async () => {
  let calls = 0;
  const resolve = createEdgeFrameResolver({
    parentRequest: new Request("https://site.example/page"),
    env: {},
    ctx: {
      waitUntil() {},
      exports: {
        EdgeCache: () => ({
          fetch: async () => {
            calls += 1;
            return new Response(null, {
              status: 302,
              headers: { location: "/loop" },
            });
          },
        }),
      },
    } as never,
    classifyFrame: () => ({ scope: "public" }),
    fallbackFetch: async () => new Response("fallback"),
  });
  await assert.rejects(() => resolve("/loop"), /too many redirects/);
  assert.equal(calls, 1);
});

test("standalone clearEpoch clears the cookie and retires the active rotation", async () => {
  await runWithCacheContext(
    { isolated: true, r2: false, sharedCache: false },
    async () => {
      setActiveUserEpoch("user-1", "rotated");
      assert.equal(getActiveUserEpoch("user-1"), "rotated");
      const headers = new Headers();
      const context = createCacheContext({
        userId: "user-1",
        secret: "test-secret-at-least-sixteen-chars",
        responseHeaders: headers,
      });
      await context.invalidate({ clearEpoch: true });
      assert.equal(getActiveUserEpoch("user-1"), null);
      assert.match(
        headers.get("set-cookie") ?? "",
        /^__u_ep=; Path=\/; Max-Age=0;/
      );
    }
  );
});

test("path invalidation honors purge in render and swr in action contexts", async () => {
  const r2 = createMockR2Bucket();
  resetTagManifest();
  await runWithCacheContext(
    { isolated: true, phase: "render", r2: r2.bucket, sharedCache: false },
    () =>
      createCacheContext({}).invalidate({
        paths: ["/items/one"],
        mode: "purge",
      })
  );
  assert.equal(
    await evaluateTagState(["_rt:/items/one"], 1, { r2: r2.bucket }),
    "expired"
  );

  resetTagManifest();
  await runWithCacheContext(
    { isolated: true, phase: "action", r2: r2.bucket, sharedCache: false },
    () =>
      createCacheContext({}).invalidate({ paths: ["/items/two"], mode: "swr" })
  );
  assert.equal(
    await evaluateTagState(["_rt:/items/two"], 1, { r2: r2.bucket }),
    "stale"
  );
});

test("segment frame fallback removes parent credentials but preserves negotiation headers", async () => {
  let seen: Request | undefined;
  const resolve = createEdgeFrameResolver({
    parentRequest: new Request("https://site.example/page", {
      headers: {
        cookie: "session=alice",
        authorization: "Bearer token",
        origin: "https://app.example",
        "accept-language": "fr",
        "x-custom-input": "keep",
      },
    }),
    env: {},
    ctx: { waitUntil() {} },
    classifyFrame: () => ({ scope: "segment", id: "plan:pro" }),
    fallbackFetch: (request) => {
      seen = request;
      return new Response("<p>ok</p>", {
        headers: { "content-type": "text/html" },
      });
    },
  });
  assert.equal(await new Response(await resolve("/panel")).text(), "<p>ok</p>");
  assert.ok(seen);
  assert.equal(seen.headers.get("cookie"), null);
  assert.equal(seen.headers.get("authorization"), null);
  assert.equal(seen.headers.get("origin"), "https://app.example");
  assert.equal(seen.headers.get("accept-language"), "fr");
  assert.equal(seen.headers.get("x-custom-input"), "keep");
  assert.equal(seen.headers.get("x-remix-frame"), "true");
});

test("middleware keeps Vary inputs while stripping credentials and stamps representation Vary", async () => {
  let seen: Request | undefined;
  const middleware = createRemixCacheMiddleware({
    classify: () => "public-ui",
    getEnv: () => ({}),
    getExecutionContext: () =>
      ({
        waitUntil() {},
        exports: {
          EdgeCache: () => ({
            fetch(request: Request) {
              seen = request;
              return new Response("ok", {
                headers: { "content-type": "text/html" },
              });
            },
          }),
        },
      }) as never,
  });
  const request = new Request("https://site.example/page", {
    headers: {
      cookie: "session=alice",
      authorization: "Bearer token",
      origin: "https://app.example",
      "accept-language": "fr",
      accept: "text/html",
      "x-custom-input": "keep",
      "x-remix-frame": "true",
      "x-remix-target": "panel",
      "if-none-match": '"etag"',
      "if-modified-since": "Wed, 01 Jan 2025 00:00:00 GMT",
      range: "bytes=0-99",
    },
  });
  const response = await middleware(
    { request },
    () => new Response("fallback")
  );
  assert.equal(await response.text(), "ok");
  assert.ok(seen);
  assert.equal(seen.headers.get("cookie"), null);
  assert.equal(seen.headers.get("authorization"), null);
  assert.equal(seen.headers.get("origin"), "https://app.example");
  assert.equal(seen.headers.get("accept-language"), "fr");
  assert.equal(seen.headers.get("x-custom-input"), "keep");
  assert.equal(seen.headers.get("if-none-match"), null);
  assert.equal(seen.headers.get("if-modified-since"), null);
  assert.equal(seen.headers.get("range"), null);
  assert.equal(seen.headers.get("x-remix-frame"), "true");
  assert.equal(seen.headers.get("x-remix-target"), "panel");
  assert.equal(
    response.headers.get("vary"),
    "X-Remix-Frame, X-Remix-Target, Accept, RSC"
  );
});

test("gateway tags segment frames with the same frame lane as middleware and resolvers", async () => {
  const props: Record<string, unknown>[] = [];
  const gateway = createCloudflareRemixGateway<Record<string, never>, {}>({
    classify: () => ({
      kind: "html",
      props: {},
      cacheKey: "segment-frame",
      cohort: "plan:pro",
    }),
    resolveHtmlEntrypoint: (_ctx, resolved) => {
      props.push(resolved as Record<string, unknown>);
      return {
        fetch: async () =>
          new Response("ok", { headers: { "content-type": "text/html" } }),
      };
    },
    fallbackHtml: async () => new Response("fallback"),
    fallbackApi: async () => new Response("fallback"),
    handlePrivate: async () => new Response("private"),
  });
  const response = await gateway(
    new Request("https://site.example/panel", {
      headers: { "x-remix-frame": "true", "x-remix-target": "panel" },
    }),
    {},
    { waitUntil() {} }
  );
  assert.equal(await response.text(), "ok");
  assert.equal(props[0]?.[REMIX_CACHE_INTERNAL_LANE_PROP], "frame-public");
  assert.equal(props[0]?.[REMIX_CACHE_INTERNAL_REP_PROP], "frame");
  assert.ok(props[0]?.[REMIX_CACHE_INTERNAL_COHORT_PROP]);
});

test("cached frame redirects resolve the same-origin destination and reject cross-origin", async () => {
  const resolve = createEdgeFrameResolver({
    parentRequest: new Request("https://site.example/page"),
    env: {},
    ctx: {
      waitUntil() {},
      exports: {
        EdgeCache: () => ({
          fetch(request: Request) {
            if (request.url === "https://site.example/old") {
              return new Response(null, {
                status: 302,
                headers: { location: "/new" },
              });
            }
            return new Response("<p>new</p>", {
              headers: { "content-type": "text/html" },
            });
          },
        }),
      },
    } as never,
    classifyFrame: () => ({ scope: "public" }),
    fallbackFetch: async () => new Response("fallback"),
  });
  assert.equal(await new Response(await resolve("/old")).text(), "<p>new</p>");

  const crossOrigin = createEdgeFrameResolver({
    parentRequest: new Request("https://site.example/page"),
    env: {},
    ctx: {
      waitUntil() {},
      exports: {
        EdgeCache: () => ({
          fetch: async () =>
            new Response(null, {
              status: 302,
              headers: { location: "https://evil.example/new" },
            }),
        }),
      },
    } as never,
    classifyFrame: () => ({ scope: "public" }),
    fallbackFetch: async () => new Response("fallback"),
  });
  await assert.rejects(() => crossOrigin("/old"), /not same-origin/);
});
