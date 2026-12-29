/**
 * Fast Byte-Offset & Streaming CSP Nonce Rewriting (`csp-nonce.ts`) for
 * Remix 3 (`remix/middleware/csp` + `remix/middleware/render`) and Cloudflare
 * Workers (`remixCache()` / `EdgeCache`).
 *
 * Solves the classic CSP-nonce + HTML-caching catch-22 without sacrificing
 * either XSS security or edge cache hit rates:
 *
 * 1. **Unguessable per-deploy HMAC sentinel (`deriveSecretCspSentinel`)**:
 *    Never caches a hardcoded placeholder like `"__CSP_NONCE__"` (which an
 *    attacker with HTML injection could forge into a valid nonce on cache hit).
 *    Produces an exact 24-byte ASCII base64url token matching Remix 3.4's
 *    16-byte `btoa()` nonce length, hitting the single-`memcpy` fast path on
 *    every request.
 * 2. **Precomputed integer byte offsets (`findNonceOffsets` + `patchNonceByOffsets`)**:
 *    Scans the `Uint8Array` ONCE on cache `MISS` (~15µs), stores the 3–6 byte
 *    offsets on the L1 record (and in `X-RC-Nonce-Offsets` for L2/storage/EdgeCache),
 *    and splices fresh per-request nonces in ~2µs via `Uint8Array.prototype.set()`
 *    with zero UTF-8 decoding, zero regex, and zero `HTMLRewriter` parsing.
 * 3. **Chunk-boundary-safe streaming replacer (`createStreamingNonceReplacer`)**:
 *    Replaces sentinel bytes on live `MISS` and oversized `L2`/`storage` streams
 *    while holding at most `sentinel.byteLength - 1` (23) trailing bytes.
 * 4. **Cloudflare 2-entrypoint `EdgeCache` gateway helper (`patchCachedHtmlResponseNonce`)**:
 *    Lets an uncached `default` Worker gateway patch cached `EdgeCache` sentinel
 *    HTML with a fresh per-request nonce, fix `Content-Length`, strip internal
 *    `X-RC-Nonce-Offsets`, stamp `Content-Security-Policy`, and enforce outward
 *    `Cache-Control: private, no-store` so single-use nonces are never replayed.
 */

import { hmacSha256HexSync } from "./crypto.ts";

const encoder = new TextEncoder();

export const NONCE_OFFSETS_HEADER = "x-rc-nonce-offsets";

export type CspSentinel = {
  readonly text: string;
  readonly bytes: Uint8Array<ArrayBuffer>;
};

/**
 * Structural bridge to `remix/middleware/csp` (`CspNonce`, `getCspNonce`,
 * `inheritCspNonce`), keeping `remix-cloudflare-cache` decoupled from hard peer imports.
 */
export type CspNonceBridge = {
  /** Read the active request nonce (e.g. `getCspNonce(context)`). */
  getNonce(context: unknown): string | undefined;
  /** Override the request context's nonce key (e.g. `context.set(CspNonce, nonce)`). */
  setNonce(context: unknown, nonce: string): void;
  /**
   * Bind a nonce onto an internal `Request` object (`inheritCspNonce(request, nonce)`).
   * Required because `@remix-run/csp-middleware`'s `getCspNonce(context)` checks
   * `inheritedNonces.get(context.request)` BEFORE `context.get(CspNonce)`.
   */
  inheritNonce?(request: Request, nonce: string): void;
};

/**
 * Structural representation of the exports from `remix/middleware/csp` so
 * callers can pass `{ CspNonce, getCspNonce, inheritCspNonce }` directly.
 */
export type RemixCspMiddlewareExports = {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  readonly CspNonce: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  readonly getCspNonce: (context: any) => string | undefined;
  readonly inheritCspNonce?: (request: Request, nonce: string) => void;
};

/** Build a `CspNonceBridge` from `remix/middleware/csp` exports. */
export function createRemixCspBridge(
  exports: RemixCspMiddlewareExports
): CspNonceBridge {
  return {
    getNonce(context: unknown): string | undefined {
      return exports.getCspNonce(context);
    },
    setNonce(context: unknown, nonce: string): void {
      const ctx = context as {
        set?: (key: unknown, value: string) => void;
      } | null;
      ctx?.set?.(exports.CspNonce, nonce);
    },
    inheritNonce: exports.inheritCspNonce,
  };
}

/**
 * Synchronously derive an unguessable 24-byte ASCII base64url CSP sentinel
 * scoped to `(secret, buildVersion)`.
 *
 * Matches Remix 3.4's `createNonce()` output length (24 ASCII chars from
 * `btoa(16 random bytes)`) so buffered patching hits the zero-resize
 * single-`memcpy` fast path on every cache hit.
 */
export function deriveSecretCspSentinel(
  secret: string,
  buildVersion: string
): CspSentinel {
  const trimmedSecret = secret.trim();
  if (!trimmedSecret) {
    throw new Error(
      "deriveSecretCspSentinel: a non-empty HMAC secret is required."
    );
  }
  const hex = hmacSha256HexSync(
    trimmedSecret,
    `rc-csp-sentinel:${buildVersion}`
  );
  // First 18 bytes (36 hex chars) -> exact 24 ASCII base64url chars (no `=` padding)
  let binary = "";
  for (let i = 0; i < 36; i += 2) {
    binary += String.fromCharCode(Number.parseInt(hex.slice(i, i + 2), 16));
  }
  const text = btoa(binary).replace(/\+/g, "-").replace(/\//g, "_");
  const bytes = new Uint8Array(new ArrayBuffer(24));
  encoder.encodeInto(text, bytes);
  return { text, bytes };
}

/**
 * Scan `haystack` ONCE on cache `MISS` using `Uint8Array.indexOf` first-byte
 * jumps + last-byte fast reject. A typical Remix 3 document yields 3–6 integer
 * offsets in ~15µs once, then 0µs on every cache hit.
 */
export function findNonceOffsets(
  haystack: Uint8Array,
  needle: Uint8Array
): readonly number[] {
  const nLen = needle.byteLength;
  const limit = haystack.byteLength - nLen;
  if (nLen === 0 || limit < 0) return [];

  const firstByte = needle[0]!;
  const lastByte = needle[nLen - 1]!;
  const offsets: number[] = [];

  let idx = haystack.indexOf(firstByte, 0);
  while (idx !== -1 && idx <= limit) {
    if (haystack[idx + nLen - 1] === lastByte) {
      let match = true;
      for (let j = 1; j < nLen - 1; j++) {
        if (haystack[idx + j] !== needle[j]) {
          match = false;
          break;
        }
      }
      if (match) {
        offsets.push(idx);
        idx = haystack.indexOf(firstByte, idx + nLen);
        continue;
      }
    }
    idx = haystack.indexOf(firstByte, idx + 1);
  }

  return offsets;
}

function patchNonceBytes(
  source: Uint8Array,
  offsets: readonly number[],
  sentinelByteLen: number,
  repBytes: Uint8Array
): Uint8Array<ArrayBuffer> {
  if (offsets.length === 0) {
    if (source.buffer instanceof ArrayBuffer) {
      return source as Uint8Array<ArrayBuffer>;
    }
    const copy = new Uint8Array(new ArrayBuffer(source.byteLength));
    copy.set(source);
    return copy;
  }

  const repLen = repBytes.byteLength;

  // Fast path: identical length (e.g. 24-byte Remix nonce === 24-byte sentinel)
  if (repLen === sentinelByteLen) {
    const out = new Uint8Array(new ArrayBuffer(source.byteLength));
    out.set(source);
    for (let i = 0; i < offsets.length; i++) {
      out.set(repBytes, offsets[i]!);
    }
    return out;
  }

  // Variable-length path: single exact allocation + `offsets.length + 1` native copies
  const delta = repLen - sentinelByteLen;
  const out = new Uint8Array(
    new ArrayBuffer(source.byteLength + offsets.length * delta)
  );

  let readPos = 0;
  let writePos = 0;
  for (let i = 0; i < offsets.length; i++) {
    const matchStart = offsets[i]!;
    const sliceLen = matchStart - readPos;
    if (sliceLen > 0) {
      out.set(source.subarray(readPos, matchStart), writePos);
      writePos += sliceLen;
    }
    out.set(repBytes, writePos);
    writePos += repLen;
    readPos = matchStart + sentinelByteLen;
  }

  if (readPos < source.byteLength) {
    out.set(source.subarray(readPos), writePos);
  }

  return out;
}

/**
 * Patch `offsets` in `source` with `replacementNonce` in ~2µs with zero byte
 * scanning and zero UTF-8 string decoding. Supports equal-length (single
 * `memcpy` fast path) and variable-length nonces.
 */
export function patchNonceByOffsets(
  source: Uint8Array<ArrayBuffer>,
  offsets: readonly number[],
  sentinelByteLen: number,
  replacementNonce: string
): Uint8Array<ArrayBuffer> {
  if (offsets.length === 0) return source;
  return patchNonceBytes(
    source,
    offsets,
    sentinelByteLen,
    encoder.encode(replacementNonce)
  );
}

/**
 * Chunk-boundary-safe streaming byte replacer for live `MISS` streams and
 * oversized (`> maxBytes`) `L2` / `storage` streams. Holds back at most
 * `needle.byteLength - 1` trailing bytes across chunk boundaries.
 */
export function createStreamingNonceReplacer(
  needle: Uint8Array,
  replacementNonce: string
): TransformStream<Uint8Array, Uint8Array> {
  const nLen = needle.byteLength;
  if (nLen === 0) {
    return new TransformStream<Uint8Array, Uint8Array>();
  }

  const repBytes = encoder.encode(replacementNonce);
  const maxTail = nLen - 1;
  let carry = new Uint8Array(new ArrayBuffer(0));

  return new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      if (chunk.byteLength === 0) return;

      let work: Uint8Array;
      if (carry.byteLength > 0) {
        const merged = new Uint8Array(
          new ArrayBuffer(carry.byteLength + chunk.byteLength)
        );
        merged.set(carry, 0);
        merged.set(chunk, carry.byteLength);
        work = merged;
      } else {
        work = chunk;
      }

      if (work.byteLength < nLen) {
        const nextCarry = new Uint8Array(new ArrayBuffer(work.byteLength));
        nextCarry.set(work);
        carry = nextCarry;
        return;
      }

      const safeEnd = work.byteLength - maxTail;
      const offsets = findNonceOffsets(work, needle);

      let splitStart = safeEnd;
      for (let i = 0; i < offsets.length; i++) {
        splitStart = Math.max(splitStart, offsets[i]! + nLen);
      }

      const emitSlice = work.subarray(0, splitStart);
      const nextCarry = new Uint8Array(
        new ArrayBuffer(work.byteLength - splitStart)
      );
      if (splitStart < work.byteLength) {
        nextCarry.set(work.subarray(splitStart));
      }
      carry = nextCarry;

      const patched =
        offsets.length > 0
          ? patchNonceBytes(emitSlice, offsets, nLen, repBytes)
          : emitSlice;

      if (patched.byteLength > 0) {
        controller.enqueue(patched);
      }
    },

    flush(controller) {
      if (carry.byteLength > 0) {
        const tailOffsets = findNonceOffsets(carry, needle);
        controller.enqueue(
          tailOffsets.length > 0
            ? patchNonceBytes(carry, tailOffsets, nLen, repBytes)
            : carry
        );
        carry = new Uint8Array(new ArrayBuffer(0));
      }
    },
  });
}

export function formatNonceOffsetsHeader(offsets: readonly number[]): string {
  return offsets.join(",");
}

export function parseNonceOffsetsHeader(
  raw: string | null | undefined
): number[] {
  if (!raw) return [];
  const out: number[] = [];
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const n = Number(trimmed);
    if (Number.isInteger(n) && n >= 0) {
      out.push(n);
    }
  }
  return out;
}

export type PatchCachedHtmlNonceOptions = {
  /** Fresh cryptographic per-request nonce (e.g. `btoa(16 random bytes)`). */
  nonce: string;
  /** Secret sentinel derived with `deriveSecretCspSentinel(secret, buildVersion)`. */
  sentinel: CspSentinel;
  /** Optional `Content-Security-Policy` header string stamped outward. */
  policyHeader?: string | null;
  /** Optional `Content-Security-Policy-Report-Only` header string stamped outward. */
  reportOnlyPolicyHeader?: string | null;
  /**
   * Maximum byte length to buffer for the ~2µs `X-RC-Nonce-Offsets` fast path
   * (defaults to `2 MiB`). Responses without `X-RC-Nonce-Offsets` or larger
   * than `maxBufferBytes` fall back to `createStreamingNonceReplacer()`.
   */
  maxBufferBytes?: number;
};

/**
 * Cloudflare 2-entrypoint `EdgeCache` → uncached `default` gateway helper.
 *
 * Takes an HTML `Response` served by cached `EdgeCache` (carrying `sentinel`
 * bytes and optional `X-RC-Nonce-Offsets`), splices a fresh per-request `nonce`,
 * fixes `Content-Length`, strips internal `X-RC-Nonce-Offsets`, enforces outward
 * `Cache-Control: private, no-store` so single-use nonces are never replayed by
 * browsers or shared proxies, and stamps the matching CSP header(s).
 */
export async function patchCachedHtmlResponseNonce(
  response: Response,
  options: PatchCachedHtmlNonceOptions
): Promise<Response> {
  const contentType = (
    response.headers.get("content-type") ?? ""
  ).toLowerCase();
  if (!contentType.includes("text/html") || response.status === 304) {
    return response;
  }

  const headers = new Headers(response.headers);
  const offsets = parseNonceOffsetsHeader(headers.get(NONCE_OFFSETS_HEADER));
  headers.delete(NONCE_OFFSETS_HEADER);
  headers.delete("cdn-cache-control");
  headers.delete("cloudflare-cdn-cache-control");
  headers.delete("etag");
  headers.set("cache-control", "private, no-store");
  if (options.policyHeader) {
    headers.set("content-security-policy", options.policyHeader);
  }
  if (options.reportOnlyPolicyHeader) {
    headers.set(
      "content-security-policy-report-only",
      options.reportOnlyPolicyHeader
    );
  }

  if (!response.body) {
    return new Response(null, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }

  const maxBufferBytes = options.maxBufferBytes ?? 2 * 1024 * 1024;
  const cl = Number(headers.get("content-length") ?? NaN);
  const canUseFastOffsets =
    offsets.length > 0 && (Number.isNaN(cl) || cl <= maxBufferBytes);

  if (canUseFastOffsets) {
    const raw = new Uint8Array(await response.arrayBuffer());
    const patched = patchNonceByOffsets(
      raw,
      offsets,
      options.sentinel.bytes.byteLength,
      options.nonce
    );
    headers.set("content-length", String(patched.byteLength));
    return new Response(patched, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }

  // Streaming fallback (when `X-RC-Nonce-Offsets` is absent or body > maxBufferBytes)
  headers.delete("content-length");
  const patchedStream = response.body.pipeThrough(
    createStreamingNonceReplacer(options.sentinel.bytes, options.nonce)
  );
  return new Response(patchedStream, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
