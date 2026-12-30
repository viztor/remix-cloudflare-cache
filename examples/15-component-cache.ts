/**
 * Serve one anonymous catalog heading and a private saved-item count per verified user.
 * Run with `node examples/15-component-cache.ts` in the source checkout.
 */
import assert from "node:assert/strict";

import {
  cachedComponent,
  cachedLoader,
  getVerifiedScope,
} from "remix-cloudflare-cache";
import { createCloudflareRemixApp } from "remix-cloudflare-cache/cloudflare";
import { createWaitUntilCollector } from "remix-cloudflare-cache/testing";
import { createElement } from "remix/component";
import { renderToString } from "remix/component/server";

// Stand-in for authenticated server-side sessions, never a user ID from the URL.
const sessions = new Map([
  ["sid=one", { id: "alice", epoch: "1" }],
  ["sid=two", { id: "bob", epoch: "1" }],
]);
const counts = new Map([
  ["alice", 3],
  ["bob", 7],
]);
let headings = 0;
let badges = 0;
let queries = 0;

const heading = cachedComponent(
  { name: "catalog-heading", scope: "public", life: "hours" },
  (lang: string) => {
    headings++;
    return renderToString(
      createElement("h1", {}, lang === "en" ? "Catalog" : "Catalogue")
    );
  }
);
const savedCount = cachedLoader(
  { name: "saved-count", scope: "user" },
  async () => {
    const user = getVerifiedScope();
    if (user?.scope !== "user") throw new Error("Authentication required");
    queries++;
    return counts.get(user.id) ?? 0;
  }
);
const badge = cachedComponent(
  { name: "saved-badge", scope: "user" },
  async () => {
    badges++;
    return renderToString(
      createElement("strong", {}, `Saved: ${await savedCount()}`)
    );
  }
);

const app = createCloudflareRemixApp({
  getVersionId: () => "example-build-1",
  resolveProps: () => ({}),
  rules: [
    {
      name: "catalog",
      match: "/catalog",
      kind: "html",
      storage: "private",
      scope: "user",
      resolveScope: ({ request }) =>
        sessions.get(request.headers.get("cookie") ?? "") ?? null,
    },
  ],
  htmlRouter: {
    async fetch() {
      if (getVerifiedScope()?.scope !== "user")
        return new Response("Sign in", { status: 401 });
      const parts = await Promise.all([heading("en"), badge()]);
      return new Response(parts.join(""), {
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    },
  },
});
const wait = createWaitUntilCollector();
async function visit(cookie: string) {
  const response = await app.fetch(
    new Request("https://example.test/catalog", { headers: { cookie } }),
    {},
    wait.ctx
  );
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  return response.text();
}

assert.equal(await visit("sid=unknown"), "Sign in");
assert.equal(
  await visit("sid=one"),
  "<h1>Catalog</h1><strong>Saved: 3</strong>"
);
assert.equal(
  await visit("sid=two"),
  "<h1>Catalog</h1><strong>Saved: 7</strong>"
);
assert.equal(
  await visit("sid=one"),
  "<h1>Catalog</h1><strong>Saved: 3</strong>"
);
counts.set("alice", 4);
sessions.set("sid=one", { id: "alice", epoch: "2" });
assert.equal(
  await visit("sid=one"),
  "<h1>Catalog</h1><strong>Saved: 4</strong>"
);
await wait.flush();
assert.deepEqual(
  { headings, badges, queries },
  { headings: 1, badges: 3, queries: 3 }
);
