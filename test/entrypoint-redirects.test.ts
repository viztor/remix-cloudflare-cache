import assert from "node:assert/strict";

import { test } from "vite-plus/test";

import {
  createCloudflareRemixGateway,
  createEdgeFrameResolver,
  createRemixCacheMiddleware,
} from "../src/cloudflare.ts";
import { createWaitUntilCollector } from "../src/testing.ts";

const source = "https://site.example/old?lang=en";
const destination = "https://site.example/new?lang=en";
const tracked = `${source}&utm_source=ads`;
const incoming = () => new Request(tracked, { redirect: "follow" });
const unexpected = async (): Promise<Response> =>
  assert.fail("expected EdgeCache");

// Like a Worker binding, fetch lives on the prototype and requires its receiver.
class CachedRedirect {
  calls = 0;
  constructor(readonly status: number) {}

  fetch(
    request: Request,
    init?: { cf?: { cacheKey?: string }; redirect?: string }
  ) {
    this.calls++;
    assert.equal(request.redirect, "manual");
    assert.equal(init?.redirect, "manual");
    if (request.url === destination) {
      assert.equal(init?.cf?.cacheKey, destination);
      return new Response("moved", { status: 200 });
    }
    assert.equal(request.url, tracked);
    assert.equal(init?.cf?.cacheKey, source);
    return new Response(null, {
      status: this.status,
      headers: { location: destination, "cf-cache-status": "HIT" },
    });
  }
}

for (const kind of ["html", "api"] as const) {
  test(`${kind} gateway returns cached redirects without following Location under the source key`, async () => {
    for (const status of [301, 302, 303, 307, 308]) {
      const binding = new CachedRedirect(status);
      const gateway = createCloudflareRemixGateway({
        classify: (request) => ({
          kind,
          props: {},
          cacheKey: request.url,
          canonicalCacheUrl: source,
        }),
        resolveHtmlEntrypoint: () => binding,
        resolveApiEntrypoint: () => binding,
        fallbackHtml: unexpected,
        fallbackApi: unexpected,
        handlePrivate: unexpected,
      });
      const request = incoming();
      const response = await gateway(
        request,
        {},
        createWaitUntilCollector().ctx
      );
      assert.equal(binding.calls, 1);
      assert.equal(request.redirect, "follow");
      assert.equal(response.status, status);
      assert.equal(response.headers.get("location"), destination);
      assert.equal(await response.text(), "");
    }
  });
}

test("middleware and streamed frames also stop at the first cached response", async () => {
  const binding = new CachedRedirect(302);
  const ctx = {
    ...createWaitUntilCollector().ctx,
    exports: { EdgeCache: binding },
  };
  const middleware = createRemixCacheMiddleware({
    getExecutionContext: () => ctx,
    classify: () => "public-ui",
  });
  const response = await middleware({ request: incoming() }, unexpected);
  assert.equal(response.status, 302);
  assert.equal(response.headers.get("location"), destination);
  const resolveFrame = createEdgeFrameResolver({
    parentRequest: new Request("https://site.example/"),
    ctx,
    env: {},
    classifyFrame: () => ({ scope: "public" }),
    fallbackFetch: unexpected,
  });
  assert.equal(await new Response(await resolveFrame(tracked)).text(), "moved");
  assert.equal(binding.calls, 3);
});
