/**
 * Zero-dependency cryptographic primitives (`crypto.ts`).
 *
 * Provides synchronous FIPS 180-4 SHA-256, RFC 2104 HMAC-SHA-256, unpadded
 * RFC 4648 base64url byte codecs, constant-time byte/ASCII comparators,
 * secret-rotation list normalizers, and cached WebCrypto HMAC key helpers.
 */

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1,
  0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
  0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
  0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
  0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
  0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
  0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
  0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const textEncoder = new TextEncoder();

function rotr(x: number, n: number): number {
  return (x >>> n) | (x << (32 - n));
}

function compressSha256Block(
  state: Uint32Array,
  w: Uint32Array,
  view: DataView,
  offset: number
): void {
  for (let i = 0; i < 16; i += 1) {
    w[i] = view.getUint32(offset + i * 4, false);
  }
  for (let i = 16; i < 64; i += 1) {
    const w15 = w[i - 15]!;
    const w2 = w[i - 2]!;
    const s0 = rotr(w15, 7) ^ rotr(w15, 18) ^ (w15 >>> 3);
    const s1 = rotr(w2, 17) ^ rotr(w2, 19) ^ (w2 >>> 10);
    w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
  }

  let a = state[0]!;
  let b = state[1]!;
  let c = state[2]!;
  let d = state[3]!;
  let e = state[4]!;
  let f = state[5]!;
  let g = state[6]!;
  let h = state[7]!;

  for (let i = 0; i < 64; i += 1) {
    const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
    const ch = (e & f) ^ (~e & g);
    const temp1 = (h + S1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
    const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
    const maj = (a & b) ^ (a & c) ^ (b & c);
    const temp2 = (S0 + maj) >>> 0;

    h = g;
    g = f;
    f = e;
    e = (d + temp1) >>> 0;
    d = c;
    c = b;
    b = a;
    a = (temp1 + temp2) >>> 0;
  }

  state[0] = (state[0]! + a) >>> 0;
  state[1] = (state[1]! + b) >>> 0;
  state[2] = (state[2]! + c) >>> 0;
  state[3] = (state[3]! + d) >>> 0;
  state[4] = (state[4]! + e) >>> 0;
  state[5] = (state[5]! + f) >>> 0;
  state[6] = (state[6]! + g) >>> 0;
  state[7] = (state[7]! + h) >>> 0;
}

function toHex(bytes: Uint8Array): string {
  let out = "";
  for (const b of bytes) {
    out += b.toString(16).padStart(2, "0");
  }
  return out;
}

/**
 * Synchronous streaming FIPS 180-4 SHA-256 raw 32-byte digest across multiple
 * chunks using O(1) (352-byte) scratch memory — never concatenates or copies
 * multi-megabyte payloads inside 128 MB Worker isolates.
 */
export function sha256ChunksBytes(
  chunks: readonly (string | Uint8Array)[]
): Uint8Array<ArrayBuffer> {
  const state = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c,
    0x1f83d9ab, 0x5be0cd19,
  ]);
  const w = new Uint32Array(64);
  const block = new Uint8Array(64);
  const blockView = new DataView(block.buffer);
  let blockLen = 0;
  let totalBytes = 0;

  for (const rawChunk of chunks) {
    const chunk =
      typeof rawChunk === "string" ? textEncoder.encode(rawChunk) : rawChunk;
    const chunkLen = chunk.byteLength;
    if (chunkLen === 0) continue;
    totalBytes += chunkLen;
    let pos = 0;

    if (blockLen > 0) {
      const need = 64 - blockLen;
      if (chunkLen < need) {
        block.set(chunk, blockLen);
        blockLen += chunkLen;
        continue;
      }
      block.set(chunk.subarray(0, need), blockLen);
      compressSha256Block(state, w, blockView, 0);
      blockLen = 0;
      pos = need;
    }

    const chunkView = new DataView(
      chunk.buffer,
      chunk.byteOffset,
      chunk.byteLength
    );
    while (pos + 64 <= chunkLen) {
      compressSha256Block(state, w, chunkView, pos);
      pos += 64;
    }

    if (pos < chunkLen) {
      block.set(chunk.subarray(pos), 0);
      blockLen = chunkLen - pos;
    }
  }

  block[blockLen] = 0x80;
  blockLen += 1;
  if (blockLen > 56) {
    block.fill(0, blockLen, 64);
    compressSha256Block(state, w, blockView, 0);
    blockLen = 0;
  }
  block.fill(0, blockLen, 56);
  const bitLenHi = Math.floor((totalBytes * 8) / 0x100000000);
  const bitLenLo = (totalBytes * 8) >>> 0;
  blockView.setUint32(56, bitLenHi, false);
  blockView.setUint32(60, bitLenLo, false);
  compressSha256Block(state, w, blockView, 0);

  const out = new Uint8Array(new ArrayBuffer(32));
  const outView = new DataView(out.buffer);
  for (let i = 0; i < 8; i += 1) {
    outView.setUint32(i * 4, state[i]!, false);
  }
  return out;
}

/** Synchronous streaming FIPS 180-4 SHA-256 hex digest across multiple chunks without payload concatenation. */
export function sha256ChunksHexSync(
  chunks: readonly (string | Uint8Array)[]
): string {
  return toHex(sha256ChunksBytes(chunks));
}

function sha256Bytes(data: Uint8Array): Uint8Array<ArrayBuffer> {
  return sha256ChunksBytes([data]);
}

const B64URL_CHARS =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

/** Encode raw bytes as unpadded RFC 4648 base64url. */
export function toBase64UrlBytes(bytes: Uint8Array): string {
  let out = "";
  const len = bytes.byteLength;
  let i = 0;
  for (; i + 2 < len; i += 3) {
    const n = (bytes[i]! << 16) | (bytes[i + 1]! << 8) | bytes[i + 2]!;
    out +=
      B64URL_CHARS[(n >>> 18) & 63]! +
      B64URL_CHARS[(n >>> 12) & 63]! +
      B64URL_CHARS[(n >>> 6) & 63]! +
      B64URL_CHARS[n & 63]!;
  }
  const rem = len - i;
  if (rem === 1) {
    const n = bytes[i]! << 16;
    out += B64URL_CHARS[(n >>> 18) & 63]! + B64URL_CHARS[(n >>> 12) & 63]!;
  } else if (rem === 2) {
    const n = (bytes[i]! << 16) | (bytes[i + 1]! << 8);
    out +=
      B64URL_CHARS[(n >>> 18) & 63]! +
      B64URL_CHARS[(n >>> 12) & 63]! +
      B64URL_CHARS[(n >>> 6) & 63]!;
  }
  return out;
}

/** Decode an unpadded RFC 4648 base64url string into bytes, or `null` if malformed. */
export function fromBase64UrlBytes(
  input: string
): Uint8Array<ArrayBuffer> | null {
  const clean = input.trim();
  if (!clean || clean.length % 4 === 1) return null;
  const vals = Array.from<number>({ length: clean.length });
  for (let i = 0; i < clean.length; i += 1) {
    const idx = B64URL_CHARS.indexOf(clean[i]!);
    if (idx === -1) return null;
    vals[i] = idx;
  }
  const outLen = Math.floor((clean.length * 3) / 4);
  const out = new Uint8Array(new ArrayBuffer(outLen));
  let pos = 0;
  let i = 0;
  for (; i + 3 < vals.length; i += 4) {
    const n =
      (vals[i]! << 18) |
      (vals[i + 1]! << 12) |
      (vals[i + 2]! << 6) |
      vals[i + 3]!;
    out[pos++] = (n >>> 16) & 255;
    out[pos++] = (n >>> 8) & 255;
    out[pos++] = n & 255;
  }
  const rem = vals.length - i;
  if (rem === 2) {
    const n = (vals[i]! << 18) | (vals[i + 1]! << 12);
    out[pos++] = (n >>> 16) & 255;
  } else if (rem === 3) {
    const n = (vals[i]! << 18) | (vals[i + 1]! << 12) | (vals[i + 2]! << 6);
    out[pos++] = (n >>> 16) & 255;
    out[pos++] = (n >>> 8) & 255;
  }
  return out;
}

/** Single HMAC secret or `[activeSecret, ...retiredSecrets]` rotation list. */
export type EpochSecretInput = string | readonly string[];

/** Normalize a single secret or rotation array into trimmed non-empty secrets. */
export function normalizeEpochSecrets(
  secret?: EpochSecretInput | null
): string[] {
  if (!secret) return [];
  const list = typeof secret === "string" ? [secret] : secret;
  const out: string[] = [];
  for (const item of list) {
    if (typeof item === "string") {
      const clean = item.trim();
      if (clean) out.push(clean);
    }
  }
  return out;
}

/** Extract the active (primary) signing secret from an `EpochSecretInput`. */
export function primaryEpochSecret(
  secret?: EpochSecretInput | null
): string | null {
  return normalizeEpochSecrets(secret)[0] ?? null;
}

/** Synchronous FIPS 180-4 SHA-256 hex digest (zero dependencies). */
export function sha256HexSync(input: string | Uint8Array): string {
  const bytes = typeof input === "string" ? textEncoder.encode(input) : input;
  return toHex(sha256Bytes(bytes));
}

/** Synchronous RFC 2104 HMAC-SHA-256 raw 32-byte digest. */
export function hmacSha256BytesSync(
  secret: string | Uint8Array,
  message: string | Uint8Array
): Uint8Array<ArrayBuffer> {
  const blockSize = 64;
  let keyBytes =
    typeof secret === "string" ? textEncoder.encode(secret) : secret;
  if (keyBytes.length > blockSize) {
    keyBytes = sha256Bytes(keyBytes);
  }
  const keyBlock = new Uint8Array(blockSize);
  keyBlock.set(keyBytes);

  const oKeyPad = new Uint8Array(blockSize);
  const iKeyPad = new Uint8Array(blockSize);
  for (let i = 0; i < blockSize; i += 1) {
    oKeyPad[i] = keyBlock[i] ^ 0x5c;
    iKeyPad[i] = keyBlock[i] ^ 0x36;
  }

  const msgBytes =
    typeof message === "string" ? textEncoder.encode(message) : message;
  const inner = new Uint8Array(blockSize + msgBytes.length);
  inner.set(iKeyPad);
  inner.set(msgBytes, blockSize);
  const innerHash = sha256Bytes(inner);

  const outer = new Uint8Array(blockSize + 32);
  outer.set(oKeyPad);
  outer.set(innerHash, blockSize);
  return sha256Bytes(outer) as Uint8Array<ArrayBuffer>;
}

/** Synchronous RFC 2104 HMAC-SHA-256 hex digest (bit-identical to Web Crypto / Node `crypto`). */
export function hmacSha256HexSync(
  secret: string | Uint8Array,
  message: string | Uint8Array
): string {
  return toHex(hmacSha256BytesSync(secret, message));
}

/** Generate an 8-byte (16-hex-char) cryptographically random epoch nonce. */
export function generateEpochNonce(): string {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  return toHex(bytes);
}

/** Constant-time ASCII string equality comparator. */
export function timingSafeEqualAscii(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

/** Constant-time byte-slice equality comparator. */
export function timingSafeEqualBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  let diff = 0;
  for (let i = 0; i < a.byteLength; i += 1) {
    diff |= a[i]! ^ b[i]!;
  }
  return diff === 0;
}

const webHmacKeys = new Map<string, Promise<CryptoKey>>();

/** Import and memoize a WebCrypto HMAC-SHA-256 `CryptoKey` per secret string. */
export function loadWebHmacKey(secret: string): Promise<CryptoKey> {
  let cached = webHmacKeys.get(secret);
  if (!cached) {
    cached = globalThis.crypto.subtle.importKey(
      "raw",
      textEncoder.encode(secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign", "verify"]
    );
    if (webHmacKeys.size >= 64) {
      webHmacKeys.clear();
    }
    webHmacKeys.set(secret, cached);
  }
  return cached;
}

/** Derive the pseudonymous 12-byte (16-char base64url) subject hash via WebCrypto HMAC. */
export async function deriveWebSubjectRef(
  key: CryptoKey,
  rawSubject: string
): Promise<string> {
  const mac = await globalThis.crypto.subtle.sign(
    "HMAC",
    key,
    textEncoder.encode(`sub:${rawSubject.trim()}`)
  );
  return toBase64UrlBytes(new Uint8Array(mac, 0, 12));
}
