/**
 * Single-HTTP-Response Edge-Spliced PPR for Remix 3 `<Frame>` (`ppr.ts`).
 *
 * Implements Remix 3's native frame streaming wire protocol directly at the edge
 * (verified against `@remix-run/component@1.4.0`):
 *
 * 1. Serve a **cached static HTML shell** (Tier 1 Static Assets `/__prerender/*`
 *    or Tier 2 R2 `html/<versionId>/...` or `PageCache`) immediately as chunk 1
 *    (TTFB ~5–15ms). The shell contains Remix 3's standard fallback slots:
 *    `<!-- rmx:f:<frameId> -->...fallback...<!-- /rmx:f -->`.
 * 2. Concurrently resolve each personalized/live dynamic hole at the edge (D1,
 *    KV, session auth, live inventory/pricing) with per-hole timeout & error
 *    isolation.
 * 3. As each hole settles, stream Remix 3's exact out-of-order template chunk
 *    after `</html>`:
 *    `<template id="<frameId>">...escaped html...<!--rmx:template-end--></template>`
 * 4. Remix 3's browser runtime swaps each `<template id="...">` straight into
 *    the matching `<!-- rmx:f:<frameId> -->` slot inside the **same single HTTP
 *    response** — zero second HTTP round-trip, zero React Flight compiler.
 * 5. The combined personalized stream is ALWAYS stamped `Cache-Control: private, no-store`
 *    while the underlying shell stays globally cached.
 */

import { stripCdnCacheHeaders } from "./http-utils.ts";

const FRAME_TEMPLATE_END_MARKER = "rmx:template-end";
const FRAME_START_REGEX = /<!--\s*rmx:f:([^\s>]+)\s*-->/g;

/**
 * Escape closing `</template` tags inside a streamed Remix 3 frame template
 * (matches `@remix-run/component` `escapeTemplateContent` bit-for-bit).
 */
export function escapeTemplateContent(html: string): string {
  return html.replace(/<\/template/gi, "<\\/template");
}

/**
 * Format a resolved HTML fragment into Remix 3's streamed `<template>` chunk.
 */
export function formatRemixFrameTemplate(
  frameId: string,
  html: string
): string {
  const safeId = frameId.replace(/["&<>]/g, (ch) => {
    switch (ch) {
      case '"':
        return "&quot;";
      case "&":
        return "&amp;";
      case "<":
        return "&lt;";
      case ">":
        return "&gt;";
      default:
        return ch;
    }
  });
  return `<template id="${safeId}">${escapeTemplateContent(html)}<!--${FRAME_TEMPLATE_END_MARKER}--></template>`;
}

/**
 * Discover all `<!-- rmx:f:<frameId> -->` slot IDs present in a static HTML
 * shell in document order (deduplicated).
 */
export function extractFrameSlotIds(shellHtml: string): string[] {
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const match of shellHtml.matchAll(FRAME_START_REGEX)) {
    const id = match[1]?.trim();
    if (id && !seen.has(id)) {
      seen.add(id);
      ids.push(id);
    }
  }
  return ids;
}

export type PprHoleResult = string | Response | null | undefined;

export type PprHoleDefinition = {
  /** Remix 3 frame slot ID matching `<!-- rmx:f:<id> -->` in the static shell. */
  id: string;
  /** Resolve the dynamic HTML fragment for this hole. Return `null`/`undefined` to keep the shell's fallback. */
  resolve: (
    request: Request,
    signal: AbortSignal
  ) => Promise<PprHoleResult> | PprHoleResult;
  /** Optional per-hole timeout in milliseconds (overrides `defaultTimeoutMs`). */
  timeoutMs?: number;
};

export type ServePprHtmlOptions = {
  /**
   * Fetch or render the cached static HTML shell (for example, via
   * `serveHtmlWithStore(...)`, `env.ASSETS.fetch(...)`, or `PageCache`).
   * Non-200 responses (e.g. `301`, `302`, `404`) are returned directly without splicing.
   */
  getShell: (
    request: Request
  ) => Promise<Response | string> | Response | string;
  /** Explicit list of dynamic holes to resolve concurrently and stream after the shell. */
  holes?: readonly PprHoleDefinition[];
  /**
   * Optional auto-discovery resolver: called for every `<!-- rmx:f:<id> -->`
   * marker found in the shell that wasn't already supplied in `holes`.
   */
  resolveHole?: (
    frameId: string,
    request: Request,
    signal: AbortSignal
  ) => Promise<PprHoleResult> | PprHoleResult;
  /** Default per-hole timeout in milliseconds. Defaults to `5000`. Set `0` to disable timeouts. */
  defaultTimeoutMs?: number;
  /**
   * Error / timeout hook for individual holes. Return an HTML string to replace
   * the fallback with an inline error card, or `null`/`undefined` to leave the
   * static shell's fallback untouched.
   */
  onHoleError?: (
    holeId: string,
    error: unknown
  ) => string | null | undefined | Promise<string | null | undefined>;
  /** Extra headers to merge onto the streamed PPR response (`Cache-Control` always remains `private, no-store`). */
  headers?: HeadersInit;
  /** Header name recording PPR diagnostics (defaults to `"x-remix-ppr"`). Set `null` to omit. */
  diagnosticsHeaderName?: string | null;
};

async function resolveWithTimeout<T>(
  work: (signal: AbortSignal) => Promise<T>,
  parentSignal: AbortSignal | undefined,
  timeoutMs: number
): Promise<T> {
  const controller = new AbortController();
  const onParentAbort = () => controller.abort(parentSignal?.reason);
  if (parentSignal) {
    if (parentSignal.aborted) {
      controller.abort(parentSignal.reason);
      throw new Error("Request aborted");
    }
    parentSignal.addEventListener("abort", onParentAbort, { once: true });
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise =
    timeoutMs > 0
      ? new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            const err = new Error(`PPR hole timed out after ${timeoutMs}ms`);
            controller.abort(err);
            reject(err);
          }, timeoutMs);
        })
      : null;

  try {
    const task = Promise.resolve().then(() => work(controller.signal));
    return timeoutPromise
      ? await Promise.race([task, timeoutPromise])
      : await task;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (parentSignal) {
      parentSignal.removeEventListener("abort", onParentAbort);
    }
  }
}

async function normalizeHoleOutput(
  result: PprHoleResult
): Promise<string | null> {
  if (result == null) return null;
  if (typeof result === "string") return result;
  if (!result.ok) {
    const status = result.status;
    await result.body?.cancel();
    throw new Error(`PPR hole returned HTTP ${status}`);
  }
  return await result.text();
}

function detectShellStoreStatus(headers: Headers): string {
  const direct =
    headers.get("x-remix-cache-store") ?? headers.get("cf-cache-status");
  if (direct) return direct;
  for (const [key, value] of headers.entries()) {
    const lower = key.toLowerCase();
    if (lower.startsWith("x-") && lower.endsWith("-store") && value) {
      return value;
    }
  }
  return "SHELL";
}

/**
 * Serve a cached static HTML shell immediately and concurrently splice resolved
 * Remix 3 `<Frame>` dynamic holes onto the same HTTP response stream.
 */
export async function servePprHtml(
  request: Request,
  options: ServePprHtmlOptions
): Promise<Response> {
  const rawShell = await options.getShell(request);
  let shellHtml: string;
  let shellStatusHeader = "SHELL";
  const responseHeaders = new Headers(options.headers);

  if (typeof rawShell === "string") {
    shellHtml = rawShell;
  } else {
    if (rawShell.status !== 200) {
      return rawShell;
    }
    shellStatusHeader = detectShellStoreStatus(rawShell.headers);
    for (const [k, v] of rawShell.headers.entries()) {
      const lower = k.toLowerCase();
      if (
        lower === "cache-control" ||
        lower === "cdn-cache-control" ||
        lower === "cloudflare-cdn-cache-control" ||
        lower === "content-length" ||
        lower === "etag" ||
        lower === "age"
      ) {
        continue;
      }
      if (!responseHeaders.has(k)) {
        responseHeaders.set(k, v);
      }
    }
    shellHtml = await rawShell.text();
  }

  // Combine explicitly declared holes with any auto-discovered shell slots.
  const holes: PprHoleDefinition[] = [...(options.holes ?? [])];
  if (options.resolveHole) {
    const explicitIds = new Set(holes.map((h) => h.id));
    for (const slotId of extractFrameSlotIds(shellHtml)) {
      if (!explicitIds.has(slotId)) {
        const resolver = options.resolveHole;
        holes.push({
          id: slotId,
          resolve: (req, signal) => resolver(slotId, req, signal),
        });
      }
    }
  }

  if (!responseHeaders.has("x-content-type-options")) {
    responseHeaders.set("x-content-type-options", "nosniff");
  }
  const diagHeader =
    options.diagnosticsHeaderName === undefined
      ? "x-remix-ppr"
      : options.diagnosticsHeaderName;
  if (diagHeader) {
    responseHeaders.set(
      diagHeader,
      `shell=${shellStatusHeader};holes=${holes.length}`
    );
  }

  // The stream is a different representation. Neither a shell validator nor
  // an explicit CDN override supplied by the caller may survive the splice.
  stripCdnCacheHeaders(responseHeaders);
  for (const name of [
    "age",
    "content-length",
    "etag",
    "last-modified",
    "content-encoding",
  ]) {
    responseHeaders.delete(name);
  }
  responseHeaders.set("content-type", "text/html; charset=utf-8");
  responseHeaders.set("cache-control", "private, no-store");

  if (request.method.toUpperCase() === "HEAD") {
    return new Response(null, { status: 200, headers: responseHeaders });
  }

  const encoder = new TextEncoder();
  const defaultTimeoutMs = options.defaultTimeoutMs ?? 5000;

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      let closed = false;
      const safeEnqueue = (text: string) => {
        if (closed || request.signal?.aborted) return;
        controller.enqueue(encoder.encode(text));
      };
      const safeClose = () => {
        if (closed) return;
        closed = true;
        try {
          controller.close();
        } catch {
          // Stream may already be cancelled by client disconnect.
        }
      };

      // 1. Flush the cached static shell immediately (TTFB ~5–15ms).
      safeEnqueue(shellHtml);

      if (holes.length === 0) {
        safeClose();
        return;
      }

      // 2. Resolve all dynamic holes concurrently; enqueue each template chunk as soon as it settles.
      await Promise.all(
        holes.map(async (hole) => {
          if (request.signal?.aborted) return;
          const timeoutMs = hole.timeoutMs ?? defaultTimeoutMs;
          try {
            const resolved = await resolveWithTimeout(
              (signal) => Promise.resolve(hole.resolve(request, signal)),
              request.signal,
              timeoutMs
            );
            const html = await normalizeHoleOutput(resolved);
            if (html !== null) {
              safeEnqueue(formatRemixFrameTemplate(hole.id, html));
            }
          } catch (error) {
            if (request.signal?.aborted) return;
            if (options.onHoleError) {
              try {
                const fallbackHtml = await options.onHoleError(hole.id, error);
                if (typeof fallbackHtml === "string") {
                  safeEnqueue(formatRemixFrameTemplate(hole.id, fallbackHtml));
                }
              } catch {
                // Keep static shell fallback intact if error renderer itself throws.
              }
            }
          }
        })
      );

      safeClose();
    },
  });

  return new Response(stream, {
    status: 200,
    headers: responseHeaders,
  });
}
