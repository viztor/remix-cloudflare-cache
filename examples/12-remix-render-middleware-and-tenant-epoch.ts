/**
 * Example 12: Remix 3 `render()` Middleware + Expiring Cookie-Epoch + SQLite `TenantEpochDO`.
 *
 * In-memory demo. The cookie reader simulates a session store; replace it with
 * verified sessions and tenant membership checks before serving real users.
 * 1. `withCfRemixCache(..., { tenantEpochDo: true })` — declares `EdgeCache` + SQLite `TenantEpochDO` in `cloudflare.config.ts`.
 * 2. `createTenantEpochDurableObject(DurableObject)` — 1-line DO export for shared multi-user workspace epochs.
 * 3. `createRemixCacheMiddleware()` mounted at index 0 before `render()` — intercepts full docs, internal SSR `<Frame>` subrequests,
 *    and browser reloads with `X-Remix-Target` isolation, `X-Remix-Top-Frame-Src` stripping, zero-"0" expiring Cookie-Epoch,
 *    and `POST -> render()` ALS propagation.
 * 4. `createTenantEpochClient(env.TENANT_EPOCH)` — request-deduped DO reads + same-request ALS RYOW after `bumpEpoch()`.
 */

import { getVerifiedScope } from "remix-cloudflare-cache";
import { withCfRemixCache } from "remix-cloudflare-cache/cf";
import {
  createCloudflareRemixApp,
  createRemixCacheMiddleware,
  createTenantEpochClient,
  createTenantEpochDurableObject,
  type CloudflareRemixApp,
  type DurableObjectBaseConstructorLike,
  type R2BucketLike,
  type TenantEpochNamespaceLike,
  type WorkerEntrypointConstructorLike,
} from "remix-cloudflare-cache/cloudflare";

export type SaaSEnv = {
  CACHE: R2BucketLike;
  TENANT_EPOCH: TenantEpochNamespaceLike;
  SESSION_SECRET: string;
  CF_VERSION_METADATA: { id: string };
  REMIX_CACHE_ENV?: string;
};

/** 1. Shared `cf` CLI config enabling both `EdgeCache` and SQLite `TenantEpochDO`. */
export function buildExample12CfConfig(isPreview = false) {
  return withCfRemixCache(
    { name: "saas-remix-web" },
    { isPreview, tenantEpochDo: true }
  );
}

/** 2. Worker module combining `EdgeCache`, `TenantEpochDO`, and index-0 `createRemixCacheMiddleware()`. */
export function createExample12WorkerModule(
  WorkerEntrypointBase: WorkerEntrypointConstructorLike,
  DurableObjectBase: DurableObjectBaseConstructorLike
) {
  const carts = new Map<string, string[]>([
    ["alice", ["Chair"]],
    ["bob", ["Lamp"]],
  ]);
  const boards = new Map<string, string>([["acme", "Sprint 1"]]);
  const counts = { cart: 0, board: 0 };

  const readCookie = (req: Request, name: string): string | null => {
    const raw = req.headers.get("cookie") ?? "";
    for (const part of raw.split(";")) {
      const idx = part.indexOf("=");
      if (idx !== -1 && part.slice(0, idx).trim() === name) {
        return part.slice(idx + 1).trim();
      }
    }
    return null;
  };

  let handleWithMiddleware!: (req: Request) => Promise<Response>;

  const app: CloudflareRemixApp<SaaSEnv, { locale: string }> =
    createCloudflareRemixApp<SaaSEnv, { locale: string }>({
      config: { namespace: "saas" },
      getBucket: (env) => env.CACHE,
      getVersionId: (env) => env.CF_VERSION_METADATA.id,
      resolveProps: () => ({ locale: "en" }),
      ruleOptions: {
        baseTags: ["saas"],
        scopeHashSecret: (env) => env.SESSION_SECRET,
      },
      rules: [
        {
          name: "frame-cart",
          kind: "frame",
          match: "/frames/cart",
          scope: "user",
          storage: "scoped-edge",
          policy: {
            freshSec: 120,
            staleSec: 0,
            staleIfErrorSec: 0,
            browser: "private, no-cache, no-store, must-revalidate",
          },
          resolveScope: ({ request }) => {
            const uid = readCookie(request, "__session");
            return uid ? { scope: "user", id: uid } : null;
          },
        },
        {
          name: "frame-board",
          kind: "frame",
          match: "/frames/board",
          scope: "tenant",
          storage: "scoped-edge",
          policy: {
            freshSec: 300,
            staleSec: 600,
            staleIfErrorSec: 0,
            browser: "private, no-cache, no-store, must-revalidate",
          },
          resolveScope: ({ request }) => {
            const tid = readCookie(request, "__org");
            return tid ? { scope: "tenant", id: tid } : null;
          },
        },
      ],
      htmlRouter: { fetch: (req) => handleWithMiddleware(req) },
      dataRouter: { fetch: (req) => handleWithMiddleware(req) },
      privateRouter: { fetch: (req) => handleWithMiddleware(req) },
    });

  const middleware = createRemixCacheMiddleware<SaaSEnv, { locale: string }>({
    props: { locale: "en" },
    resolveUser: (req) => {
      const uid = readCookie(req, "__session");
      return uid ? { userId: uid } : null;
    },
    classify: async (url, { request, env }) => {
      if (url.pathname === "/frames/cart") return "user-private";
      if (url.pathname === "/frames/board") {
        const tid = readCookie(request, "__org");
        if (!tid) return "uncached";
        const epochs = createTenantEpochClient(env.TENANT_EPOCH);
        return {
          lane: "tenant-private",
          tenantId: tid,
          epoch: await epochs.getEpoch(tid),
        };
      }
      return "uncached";
    },
  });

  handleWithMiddleware = (request: Request): Promise<Response> =>
    middleware(
      { request, url: new URL(request.url), headers: request.headers },
      async () => {
        const url = new URL(request.url);
        const dispatchSubFrame = async (src: string, target: string) => {
          const headers = new Headers(request.headers);
          headers.set("accept", "text/html");
          headers.set("x-remix-frame", "true");
          headers.set("x-remix-target", target);
          headers.set("x-remix-top-frame-src", request.url);
          const res = await handleWithMiddleware(
            new Request(new URL(src, request.url), { method: "GET", headers })
          );
          return await res.text();
        };

        if (url.pathname === "/workspace") {
          const [cartHtml, boardHtml] = await Promise.all([
            dispatchSubFrame("/frames/cart", "cart"),
            dispatchSubFrame("/frames/board", "board"),
          ]);
          return new Response(`<ws>${cartHtml}|${boardHtml}</ws>`, {
            headers: { "content-type": "text/html; charset=utf-8" },
          });
        }

        if (url.pathname === "/frames/cart") {
          counts.cart += 1;
          const verified = getVerifiedScope();
          const uid =
            verified?.id ?? readCookie(request, "__session") ?? "guest";
          return new Response(
            `<cart u="${uid}" r="${counts.cart}">${(carts.get(uid) ?? []).join(",")}</cart>`,
            { headers: { "content-type": "text/html; charset=utf-8" } }
          );
        }

        if (url.pathname === "/frames/board") {
          counts.board += 1;
          const verified = getVerifiedScope();
          const tid = verified?.id ?? readCookie(request, "__org") ?? "none";
          return new Response(
            `<board org="${tid}" ep="${verified?.epoch ?? "0"}" r="${counts.board}">${boards.get(tid) ?? ""}</board>`,
            { headers: { "content-type": "text/html; charset=utf-8" } }
          );
        }

        if (url.pathname === "/actions/board" && request.method === "POST") {
          const tid = readCookie(request, "__org") ?? "acme";
          const nextTitle = url.searchParams.get("title") ?? "Sprint 2";
          boards.set(tid, nextTitle);
          // Caller bumps TenantEpochDO directly via env passed into app context
          return new Response(null, { status: 204 });
        }

        return new Response("Not Found", { status: 404 });
      }
    );

  const { EdgeCache } = app.createEntrypoints(WorkerEntrypointBase);
  const TenantEpochDO = createTenantEpochDurableObject(DurableObjectBase);

  return {
    default: app,
    EdgeCache,
    TenantEpochDO,
    counts,
    carts,
    boards,
  };
}
