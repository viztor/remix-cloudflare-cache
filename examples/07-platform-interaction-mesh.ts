/**
 * Example 07 — Platform Interaction Mesh: Static HTML + Public Data API +
 * Sibling Cloudflare Workers (Service Bindings & Cached RPC) + External Consumers.
 */

import {
  jsonResponse,
  notifyDownstreamRevalidation,
  revalidateTag,
  runWithCacheContext,
  verifyRevalidationWebhook,
  withCorsApiCache,
} from "remix-cloudflare-cache";
import {
  createCachedRpcMethod,
  createServiceBindingClient,
} from "remix-cloudflare-cache/cloudflare";
import type {
  ExecutionContextLike,
  R2BucketLike,
  ServiceBindingLike,
} from "remix-cloudflare-cache/cloudflare";

export type ProducerDeps = {
  r2: R2BucketLike;
  execCtx: ExecutionContextLike;
  records: Map<string, { name: string; tier: string; rev: number }>;
  webhookSecret: string;
};

/**
 * Producer Service (e.g. Catalog) exposing:
 * 1. Public cross-origin JSON Data API with ETag/304 + wildcard CORS (no `Vary: Origin` split)
 * 2. Cached Workers RPC method sharing the exact same Layer 2 `data/v1/` cache
 * 3. Mutation handler that invalidates local caches AND notifies sibling + external services
 */
export function createProducerPlatformService(deps: ProducerDeps) {
  const getCompanyRpc = createCachedRpcMethod(
    {
      name: "platform-company",
      key: (slug: string) => slug,
      life: "hours",
      tags: (slug: string) => [`co:${slug}`],
      getBindings: () => ({
        r2: deps.r2,
        execCtx: deps.execCtx,
        config: { namespace: "catalog" },
      }),
    },
    async (slug: string) => {
      const row = deps.records.get(slug);
      return row ? { slug, ...row } : null;
    }
  );

  // Public cross-origin Data API consumed by static HTML islands, sibling Workers, and partner sites
  const handlePublicCompanyApi = withCorsApiCache(
    async ({ slug }: { request: Request; slug: string }) => {
      const data = await getCompanyRpc(slug);
      if (!data) {
        return jsonResponse(
          { error: "Not Found" },
          { status: 404, edgeFreshSec: 60 }
        );
      }
      return jsonResponse(data, {
        browserMaxAgeSec: 60,
        edgeFreshSec: 3600,
        edgeStaleSec: 86_400,
        tags: ["api:company", `co:${slug}`],
      });
    },
    {
      origins: "*",
      conditionalEtag: true,
    }
  );

  const serviceBinding: ServiceBindingLike = {
    async fetch(input, init) {
      const req = input instanceof Request ? input : new Request(input, init);
      const url = new URL(req.url);
      if (url.pathname.startsWith("/api/v1/companies/")) {
        const slug = url.pathname.slice("/api/v1/companies/".length);
        return handlePublicCompanyApi({ request: req, slug });
      }
      return new Response("Not Found", { status: 404 });
    },
  };

  async function publishCompanyUpdate(
    slug: string,
    nextTier: string,
    downstream: {
      siblingBinding: ServiceBindingLike;
      externalWebhookUrl: string;
      fetchImpl: typeof fetch;
    }
  ) {
    const prev = deps.records.get(slug);
    if (!prev) return null;
    deps.records.set(slug, { ...prev, tier: nextTier, rev: prev.rev + 1 });

    // 1. Invalidate local Layer 2 Data, Layer 3 HTML, and Layer 4 Public API caches
    await runWithCacheContext(
      { r2: deps.r2, execCtx: deps.execCtx, isolated: true },
      () => revalidateTag(`co:${slug}`, { mode: "purge" })
    );

    // 2. Fan out invalidation to sibling Cloudflare Worker + HMAC-signed external webhook
    return notifyDownstreamRevalidation(
      [
        {
          name: "sibling-bluebird",
          binding: downstream.siblingBinding,
          path: "/internal/revalidate",
          secret: deps.webhookSecret,
        },
        {
          name: "external-partner-site",
          url: downstream.externalWebhookUrl,
          secret: deps.webhookSecret,
        },
      ],
      `co:${slug}`,
      {
        mode: "purge",
        source: "catalog",
        fetchImpl: downstream.fetchImpl,
      }
    );
  }

  return {
    getCompanyRpc,
    handlePublicCompanyApi,
    serviceBinding,
    publishCompanyUpdate,
  };
}

/**
 * Sibling Cloudflare Worker (e.g. Bluebird) consuming Producer over a zero-hop
 * Service Binding AND verifying inbound purge relays.
 */
export function createSiblingConsumerWorker(
  producerBinding: ServiceBindingLike,
  webhookSecret: string
) {
  const client = createServiceBindingClient(producerBinding, {
    origin: "https://catalog.example",
    mode: "caller-tiered",
    headers: { "x-caller-service": "bluebird" },
    cache: {
      life: { revalidate: 300, expire: 3600 },
      tags: ["upstream:catalog"],
    },
  });

  const receivedPurges: string[][] = [];

  const handleInternalRevalidate: ServiceBindingLike = {
    async fetch(input, init) {
      const req = input instanceof Request ? input : new Request(input, init);
      const verified = await verifyRevalidationWebhook(req, webhookSecret);
      if (!verified.ok) {
        return jsonResponse(
          { error: verified.reason },
          { status: 401, noStore: true }
        );
      }
      receivedPurges.push(verified.payload.tags);
      await revalidateTag(verified.payload.tags, {
        mode: verified.payload.mode,
      });
      return jsonResponse(
        { ok: true, tags: verified.payload.tags },
        { noStore: true }
      );
    },
  };

  return {
    fetchCompany: (slug: string) =>
      client.json<{ slug: string; name: string; tier: string; rev: number }>(
        `/api/v1/companies/${slug}`,
        { tags: [`co:${slug}`] }
      ),
    handleInternalRevalidate,
    receivedPurges,
  };
}
