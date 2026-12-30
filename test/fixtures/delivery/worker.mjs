import { env, WorkerEntrypoint } from "cloudflare:workers";
import {
  cachedComponent,
  cachedLoader,
  getVerifiedScope,
} from "remix-cloudflare-cache";
import { createCloudflareRemixApp } from "remix-cloudflare-cache/cloudflare";
import { createElement } from "remix/component";
import { renderToString } from "remix/component/server";

import { documents, site } from "./routes.mjs";

const meter = {
  gateway: 0,
  sessionChecks: 0,
  edge: 0,
  gets: 0,
  puts: 0,
  renders: 0,
  rowsRead: 0,
};
const bucket = {
  get(key) {
    meter.gets++;
    return env.CACHE.get(key);
  },
  put(...args) {
    meter.puts++;
    return env.CACHE.put(...args);
  },
};
// The session table is test-only. No user id, epoch or scope comes from a
// client-supplied id header. A replacement session advances Alice's epoch.
const sessions = new Map([
  ["session=s1", { id: "alice", epoch: "1" }],
  ["session=s2", { id: "bob", epoch: "1" }],
  ["session=s3", { id: "alice", epoch: "2" }],
]);
const loadSaved = cachedLoader({ name: "saved", scope: "user" }, async () => {
  const result = await env.DB.prepare("SELECT title FROM saved WHERE owner = ?")
    .bind(getVerifiedScope().id)
    .all();
  meter.rowsRead += result.meta.rows_read;
  return result.results[0].title;
});
const saved = cachedComponent({ name: "saved", scope: "user" }, async () => {
  meter.renders++;
  return renderToString(createElement("strong", null, await loadSaved()));
});
const router = site(async (req) => {
  meter.renders++;
  if (req.headers.has("cookie")) return "signed in";
  const result = await env.DB.prepare(
    "SELECT title FROM pages WHERE id = 1"
  ).all();
  meter.rowsRead += result.meta.rows_read;
  return result.results[0].title;
});
router.get("/moved", () =>
  Response.redirect("https://site.example/guide", 308)
);
router.get("/frames/saved", async () => {
  if (!getVerifiedScope()) return new Response("Sign in", { status: 401 });
  return new Response(await saved(), {
    headers: { "content-type": "text/html" },
  });
});
const app = createCloudflareRemixApp({
  config: { storeHeaderName: "x-store" },
  // Disable burst coalescing as well as retention for the per-request control.
  isolateCache: { enabled: false },
  tagManifest: false,
  resolveProps: () => ({}),
  variantPathFor: () => "public",
  getAssets: (bindings) => bindings.ASSETS,
  staticDelivery: {
    prerenderPaths: new Set(documents),
    assetOnlyPrefixes: ["/assets/"],
  },
  getBucket: () => bucket,
  prerenderedAtMs: Number(env.BUILT_AT),
  rules: [
    {
      name: "moved",
      match: "/moved",
      kind: "html",
      storage: "r2",
      edgeCache: true,
    },
    {
      name: "saved",
      match: "/frames/saved",
      kind: "frame",
      storage: "private",
      scope: "user",
      resolveScope: ({ request }) => {
        meter.sessionChecks++;
        return sessions.get(request.headers.get("cookie")) ?? null;
      },
    },
    {
      name: "gateway",
      match: "/catalog",
      kind: "html",
      storage: "prerender-and-r2",
    },
    {
      name: "edge",
      match: "/edge",
      kind: "html",
      storage: "prerender-and-r2",
      edgeCache: true,
    },
    {
      name: "files-control",
      match: "/assets/*path",
      kind: "html",
      storage: "r2",
    },
    {
      name: "refresh",
      match: "/swr",
      kind: "html",
      storage: "prerender-and-r2",
      edgeCache: false,
      prerenderStrategy: "swr",
      life: { revalidate: 60, expire: 3600 },
    },
  ],
  earlyResponse(request) {
    const url = new URL(request.url);
    if (url.pathname === "/go")
      return Response.redirect(url.origin + "/guide", 302);
    return null;
  },
  htmlRouter: router,
});

export const { EdgeCache } = app.createEntrypoints(WorkerEntrypoint);
export default {
  async fetch(req, bindings, ctx) {
    if (new URL(req.url).pathname === "/meter") return Response.json(meter);
    meter.gateway++;
    const tasks = [];
    const response = await app.fetch(req, bindings, {
      props: ctx.props,
      exports: {
        // Count actual RPCs, not stub construction, cache misses or response
        // headers. Forward the original props and cf.cacheKey to workerd.
        EdgeCache(options) {
          const stub = ctx.exports.EdgeCache(options);
          return {
            fetch(...args) {
              meter.edge++;
              return stub.fetch(...args);
            },
          };
        },
      },
      waitUntil(task) {
        tasks.push(task);
        ctx.waitUntil(task);
      },
    });
    // Test-only barrier for the next read; no sleeps or timing assumptions.
    await Promise.all(tasks);
    return response;
  },
};
