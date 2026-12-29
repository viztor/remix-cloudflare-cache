/**
 * Layer 1 — React-style per-request memoization (`requestCache`).
 *
 * Ported directly from React's `cache(fn)` argument trie (`WeakMap` for
 * object/function arguments, `Map` for primitive arguments) combined with
 * Vinext's `cacheForRequest()` improvement: if an async factory rejects, its
 * cache slot is cleared so subsequent calls in the same request can retry.
 *
 * Strictly scoped to one HTTP request via `AsyncLocalStorage` (never leaks
 * across users or requests). Outside a request context, invokes `fn` directly.
 */

import { getRequestCacheContext } from "./context.ts";

const UNTERMINATED = 0;
const TERMINATED = 1;
const ERRORED = 2;

type CacheTrieNode = {
  s: 0 | 1 | 2;
  v: unknown;
  /** Non-primitive (object / function) arguments. */
  o: WeakMap<object, CacheTrieNode> | null;
  /** Primitive arguments (`string | number | boolean | symbol | bigint | null | undefined`). */
  p: Map<unknown, CacheTrieNode> | null;
};

function createTrieNode(): CacheTrieNode {
  return {
    s: UNTERMINATED,
    v: undefined,
    o: null,
    p: null,
  };
}

function isObjectKey(arg: unknown): arg is object {
  return typeof arg === "function" || (typeof arg === "object" && arg !== null);
}

/**
 * Wrap a sync or async function so repeated calls with identical arguments
 * within the same HTTP request return the same result / in-flight Promise.
 *
 * Function identity is the root key — no manual string keys, no collision risk.
 */
export function requestCache<TArgs extends unknown[], TResult>(
  fn: (...args: TArgs) => TResult
): (...args: TArgs) => TResult {
  return (...args: TArgs): TResult => {
    const ctx = getRequestCacheContext();
    if (!ctx) {
      return fn(...args);
    }

    const root = ctx.requestCacheRoot as WeakMap<object, CacheTrieNode>;
    let node = root.get(fn);
    if (!node) {
      node = createTrieNode();
      root.set(fn, node);
    }

    for (let i = 0; i < args.length; i++) {
      const arg = args[i];
      if (isObjectKey(arg)) {
        if (node.o === null) node.o = new WeakMap();
        let next = node.o.get(arg);
        if (!next) {
          next = createTrieNode();
          node.o.set(arg, next);
        }
        node = next;
      } else {
        if (node.p === null) node.p = new Map();
        let next = node.p.get(arg);
        if (!next) {
          next = createTrieNode();
          node.p.set(arg, next);
        }
        node = next;
      }
    }

    if (node.s === TERMINATED) {
      return node.v as TResult;
    }
    if (node.s === ERRORED) {
      throw node.v;
    }

    const leaf = node;
    try {
      const result = fn(...args);
      leaf.s = TERMINATED;
      leaf.v = result;

      // Clear rejected async promises so subsequent callers in the same
      // request can retry transient failures instead of sharing a dead error.
      if (result instanceof Promise) {
        result.catch(() => {
          if (leaf.v === result) {
            leaf.s = UNTERMINATED;
            leaf.v = undefined;
          }
        });
      }
      return result;
    } catch (error) {
      // Synchronous throws match React.cache: cache the thrown error for the
      // rest of the request. Async rejections are cleared for retry above.
      leaf.s = ERRORED;
      leaf.v = error;
      throw error;
    }
  };
}
