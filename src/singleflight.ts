/**
 * `workerd`-safe Singleflight Coalescer (`SingleflightGroup`).
 *
 * Collapses cold PoP bursts (e.g. 50 concurrent GETs on the same URL or
 * `<Frame>`) into 1 L2 lookup + 1 route render while defending against
 * Cloudflare Workers runtime failure modes:
 *
 * - **Cross-request stream isolation**: settles with pure V8 heap
 *   `SharedCacheRecord` (`Uint8Array` + header tuples) so every follower
 *   instantiates its own `Response` in its own I/O context.
 * - **Stranded leader promises (`handle_cross_request_promise_resolution`)**:
 *   if a leader's request terminates abruptly in `workerd`, `await` throws in
 *   followers; `waitForLeader()` catches the error, evicts the stranded entry,
 *   and returns `{ kind: "retry" }` so the next follower cleanly takes over.
 * - **`HEAD` safety**: `peek()` lets `HEAD` join an active `GET` flight without
 *   ever leading a `GET` render (which would lack a response body).
 * - **Single-runner SWR**: `tryAcquireRefresh()` deduplicates background
 *   `L1-STALE` revalidations to at most 1 per key.
 */

import type { SharedCacheRecord } from "./l1-lru.ts";

export type FlightOutcome =
  /** Pure V8 heap record ready for every coalesced follower to wrap in its own `Response`. */
  | { kind: "record"; record: SharedCacheRecord }
  /** Entry is warm in L2 but exceeds L1 `maxItemBytes`; followers stream directly from L2. */
  | { kind: "l2-stream-only" }
  /** Uncacheable (`Set-Cookie`, `noStore()`, non-200, oversized); followers execute independently. */
  | { kind: "bypass" }
  /** Leader aborted or its request context ended; next follower retries and elects a new leader. */
  | { kind: "retry" };

export type InflightHandle = {
  readonly promise: Promise<FlightOutcome>;
  readonly startedAt: number;
  settle(outcome: FlightOutcome): void;
};

export type SingleflightGroupOptions = {
  /** Watchdog expiry in ms before an un-settled flight is evicted (default `15_000`). */
  maxFlightAgeMs?: number;
};

/** Pluggable singleflight request-coalescing contract implemented by `SingleflightGroup`. */
export type SingleflightAdapter = {
  readonly activeFlightCount?: number;
  peek(key: string, now?: number): InflightHandle | null;
  joinOrLead(
    key: string,
    now?: number
  ):
    | { role: "leader"; handle: InflightHandle }
    | { role: "follower"; handle: InflightHandle };
  waitForLeader(key: string, handle: InflightHandle): Promise<FlightOutcome>;
  tryAcquireRefresh(key: string): (() => void) | null;
  clear?(): void;
};

/** Configuration or custom adapter accepted by `coalesce` options (`false` disables coalescing). */
export type SingleflightInput =
  | boolean
  | SingleflightGroupOptions
  | SingleflightAdapter
  | null;

/** Per-isolate singleflight leader election, follower coalescing, and SWR deduplication. */
export class SingleflightGroup implements SingleflightAdapter {
  private readonly flights = new Map<string, InflightHandle>();
  private readonly refreshing = new Set<string>();
  private readonly maxFlightAgeMs: number;

  constructor(options: SingleflightGroupOptions = {}) {
    this.maxFlightAgeMs = Math.max(
      100,
      Math.floor(options.maxFlightAgeMs ?? 15_000)
    );
  }

  get activeFlightCount(): number {
    return this.flights.size;
  }

  /** Peek an active flight without leading (used by `HEAD` so `HEAD` never leads `GET`). */
  peek(key: string, now = Date.now()): InflightHandle | null {
    const existing = this.flights.get(key);
    if (!existing) return null;
    if (now - existing.startedAt > this.maxFlightAgeMs) {
      this.flights.delete(key);
      return null;
    }
    return existing;
  }

  /** Synchronously elect caller as `"leader"` OR attach caller as `"follower"`. */
  joinOrLead(
    key: string,
    now = Date.now()
  ):
    | { role: "leader"; handle: InflightHandle }
    | { role: "follower"; handle: InflightHandle } {
    const existing = this.peek(key, now);
    if (existing) {
      return { role: "follower", handle: existing };
    }

    let resolveFn!: (outcome: FlightOutcome) => void;
    let settled = false;
    const promise = new Promise<FlightOutcome>((resolve) => {
      resolveFn = resolve;
    });

    const handle: InflightHandle = {
      promise,
      startedAt: now,
      settle(outcome: FlightOutcome): void {
        if (settled) return;
        settled = true;
        if (thisFlights.get(key) === handle) {
          thisFlights.delete(key);
        }
        resolveFn(outcome);
      },
    };
    const thisFlights = this.flights;

    this.flights.set(key, handle);
    return { role: "leader", handle };
  }

  /**
   * Self-healing follower await for Cloudflare Workers: if the leader's
   * request ended abruptly (`handle_cross_request_promise_resolution`),
   * evicts the stranded flight and returns `{ kind: "retry" }`.
   */
  async waitForLeader(
    key: string,
    handle: InflightHandle
  ): Promise<FlightOutcome> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        handle.promise,
        new Promise<FlightOutcome>((resolve) => {
          timer = setTimeout(() => {
            if (this.flights.get(key) === handle) {
              this.flights.delete(key);
            }
            resolve({ kind: "retry" });
          }, this.maxFlightAgeMs);
        }),
      ]);
    } catch {
      if (this.flights.get(key) === handle) {
        this.flights.delete(key);
      }
      return { kind: "retry" };
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  }

  /** Deduplicate background `L1-STALE` SWR refreshes so only 1 runs per key. */
  tryAcquireRefresh(key: string): (() => void) | null {
    if (this.refreshing.has(key) || this.flights.has(key)) return null;
    this.refreshing.add(key);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.refreshing.delete(key);
    };
  }

  clear(): void {
    this.flights.clear();
    this.refreshing.clear();
  }
}

/** Runtime type guard for custom `SingleflightAdapter` implementations. */
export function isSingleflightAdapter(
  value: unknown
): value is SingleflightAdapter {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { peek?: unknown }).peek === "function" &&
    typeof (value as { joinOrLead?: unknown }).joinOrLead === "function" &&
    typeof (value as { waitForLeader?: unknown }).waitForLeader ===
      "function" &&
    typeof (value as { tryAcquireRefresh?: unknown }).tryAcquireRefresh ===
      "function"
  );
}

/**
 * Normalize a `SingleflightInput` (`false` / `null` to disable, custom
 * `SingleflightAdapter`, or `SingleflightGroupOptions` / `true`).
 */
export function resolveSingleflight(
  input: SingleflightInput | undefined,
  defaults?: SingleflightGroupOptions & { enabledByDefault?: boolean }
): SingleflightAdapter | null {
  if (input === false || input === null) return null;
  if (input === undefined && defaults?.enabledByDefault === false) {
    return null;
  }
  if (isSingleflightAdapter(input)) {
    return input;
  }
  const opts = typeof input === "object" && input !== null ? input : {};
  return new SingleflightGroup({
    maxFlightAgeMs: opts.maxFlightAgeMs ?? defaults?.maxFlightAgeMs,
  });
}
