/**
 * Multi-Channel Shared Scope Epoch Durable Object & Client (`scope-epoch.ts`).
 *
 * Cookie-Epoch (`__rc_ep` / `__u_ep`) solves single-browser per-user
 * Read-Your-Own-Writes for `$0`, because one browser carries its own cookie.
 * For **shared multi-reader or cross-device scopes** — such as multi-user
 * workspaces (`tenant:acme`), cross-device user state (`user:u_42`), or
 * collaborative domain entities (`profile:M123456`, `room:99`) — a lightweight
 * SQLite Durable Object holds a map of monotonic integer epochs keyed by
 * logical **channel** (`"default"`, `"board"`, `"notes"`, `"billing"`, etc.)
 * plus an O(1) `"*"` wildcard floor:
 *
 * - **Fine-grained channel isolation (1 DO per scope, N channels)**: bumping
 *   `"notes"` evicts only cached `"notes"` `<Frame>` islands and API responses
 *   while `"billing"`, `"members"`, and `"analytics"` stay 100% warm in
 *   `EdgeCache`. Bumping `"*"` (`SCOPE_EPOCH_WILDCARD_CHANNEL`) writes a single
 *   floor row (`maxEpoch + 1`) that advances every current and future channel
 *   in O(1) without enumerating keys.
 * - **Zero-read RAM fast path + legacy migration**: on cold wakeup, the DO
 *   hydrates `_remix_cache_scope_epochs` (and seamlessly migrates any legacy
 *   single-row `_remix_cache_epoch` / `remix_cache_tenant_epoch` state into
 *   channel `"default"`) into isolate memory (`Map<string, number>`). Warm
 *   `getEpoch()` / `getEpochs()` calls execute **0 SQLite reads**.
 * - **Microtask RPC coalescing + POST->`render()` ALS RYOW**:
 *   `createScopeEpochClient(env.SCOPE_EPOCH)` coalesces parallel
 *   `getEpoch(id, "board")` and `getEpoch(id, "billing")` calls from sibling
 *   `<Frame>`s within one request into **1 `getEpochs(["board", "billing"])`
 *   DO RPC call**, and records `bumpEpoch` / `bumpEpochs` in ALS
 *   (`setActiveScopeEpoch`) so same-request `POST -> context.render()` frames
 *   immediately observe the bumped channel epoch at 0 extra DO calls.
 */

import {
  getActiveScopeEpoch,
  getRequestCacheContext,
  setActiveScopeEpoch,
} from "./context.ts";
import { requestCache } from "./request-cache.ts";

/** Default channel key inside a `ScopeEpochDO` instance when `channel` is omitted. */
export const DEFAULT_SCOPE_EPOCH_CHANNEL = "default";

/**
 * Reserved O(1) wildcard floor channel inside `ScopeEpochDO`.
 * Bumping `"*"` sets a monotonic floor (`maxEpoch + 1`) across every channel
 * in that scope DO with a single SQLite/KV write.
 */
export const SCOPE_EPOCH_WILDCARD_CHANNEL = "*";

const KV_SCOPE_EPOCHS_KEY = "remix_cache_scope_epochs";
const KV_LEGACY_TENANT_EPOCH_KEY = "remix_cache_tenant_epoch";

/** Structural SQLite cursor returned by Cloudflare `ctx.storage.sql.exec(...)`. */
export type DurableObjectSqlCursorLike<
  TRow extends Record<string, unknown> = Record<string, unknown>,
> = Iterable<TRow> & {
  toArray?(): TRow[];
  one?(): TRow;
};

/** Structural SQLite storage interface on Cloudflare Durable Objects. */
export type DurableObjectSqlStorageLike = {
  exec<TRow extends Record<string, unknown> = Record<string, unknown>>(
    query: string,
    ...bindings: unknown[]
  ): DurableObjectSqlCursorLike<TRow>;
};

/** Structural SQLite or KV storage interface on Cloudflare Durable Objects. */
export type DurableObjectStorageLike = {
  readonly sql?: DurableObjectSqlStorageLike;
  get?<T = unknown>(key: string): Promise<T | undefined>;
  put?<T = unknown>(key: string, value: T): Promise<void>;
};

/** Structural `DurableObjectState` / `ctx` passed to a Durable Object constructor. */
export type DurableObjectStateLike = {
  readonly storage: DurableObjectStorageLike;
  blockConcurrencyWhile?<T>(callback: () => Promise<T>): Promise<T>;
};

/** Structural `DurableObject` base class constructor from `"cloudflare:workers"`. */
export type DurableObjectBaseConstructorLike = abstract new (
  ...args: any[]
) => object;

/** Structural Durable Object stub supporting multi-channel & single-channel RPC or HTTP fallback. */
export type ScopeEpochStubLike = {
  getEpoch?(channel?: string): Promise<string> | string;
  getEpochs?(
    channels?: readonly string[]
  ): Promise<Record<string, string>> | Record<string, string>;
  bumpEpoch?(channel?: string): Promise<string> | string;
  bumpEpochs?(
    channels?: readonly string[]
  ): Promise<Record<string, string>> | Record<string, string>;
  fetch?(input: Request | string, init?: RequestInit): Promise<Response>;
};

/** Backwards-compatible alias for `ScopeEpochStubLike`. */
export type TenantEpochStubLike = ScopeEpochStubLike;

/** Structural Cloudflare `DurableObjectNamespace` binding for `ScopeEpochDO`. */
export type ScopeEpochNamespaceLike = {
  idFromName(name: string): unknown;
  get(id: unknown): ScopeEpochStubLike;
  getByName?(name: string): ScopeEpochStubLike;
};

/** Backwards-compatible alias for `ScopeEpochNamespaceLike`. */
export type TenantEpochNamespaceLike = ScopeEpochNamespaceLike;

/** Instance & constructor contract returned by `createScopeEpochDurableObject`. */
export type ScopeEpochDurableObjectClass = {
  new (
    ctx: DurableObjectStateLike,
    env: unknown
  ): {
    getEpoch(channel?: string): Promise<string>;
    getEpochs(channels?: readonly string[]): Promise<Record<string, string>>;
    bumpEpoch(channel?: string): Promise<string>;
    bumpEpochs(channels?: readonly string[]): Promise<Record<string, string>>;
    fetch(request: Request): Promise<Response>;
  };
};

/** Backwards-compatible alias for `ScopeEpochDurableObjectClass`. */
export type TenantEpochDurableObjectClass = ScopeEpochDurableObjectClass;

/** Normalize an optional channel identifier (empty / omitted resolves to `"default"`). */
export function normalizeScopeEpochChannel(channel?: string | null): string {
  const clean = channel?.trim();
  return clean ? clean : DEFAULT_SCOPE_EPOCH_CHANNEL;
}

function normalizeChannelList(channels?: readonly string[]): string[] {
  if (!channels || channels.length === 0) {
    return [DEFAULT_SCOPE_EPOCH_CHANNEL];
  }
  const seen = new Set<string>();
  for (const raw of channels) {
    seen.add(normalizeScopeEpochChannel(raw));
  }
  return seen.size > 0 ? [...seen] : [DEFAULT_SCOPE_EPOCH_CHANNEL];
}

/**
 * Deterministically serialize a multi-channel epoch map into a single collision-free
 * composite epoch token (e.g. `"billing=0&board=3"`) for `<Frame>` islands or APIs
 * that depend on multiple channels simultaneously.
 */
export function formatCompositeScopeEpoch(
  epochs: Readonly<Record<string, string>>,
  channels?: readonly string[]
): string {
  const keys =
    channels && channels.length > 0
      ? normalizeChannelList(channels)
      : Object.keys(epochs).map((k) => normalizeScopeEpochChannel(k));
  const uniqueSorted = [...new Set(keys)].sort();
  if (uniqueSorted.length === 0) {
    return `${DEFAULT_SCOPE_EPOCH_CHANNEL}=0`;
  }
  return uniqueSorted
    .map((ch) => `${encodeURIComponent(ch)}=${epochs[ch] ?? "0"}`)
    .join("&");
}

function toNonNegativeInt(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : 0;
}

/**
 * Factory creating a production-ready Cloudflare Durable Object class for
 * multi-channel shared scope epochs (`ScopeEpochDO`) — zero boilerplate in `worker.ts`:
 *
 * ```ts
 * import { DurableObject } from "cloudflare:workers";
 * import { createScopeEpochDurableObject } from "remix-cloudflare-cache/cloudflare";
 *
 * export const ScopeEpochDO = createScopeEpochDurableObject(DurableObject);
 * ```
 *
 * Supports DO SQLite (`ctx.storage.sql`) automatically, migrates legacy
 * single-row `_remix_cache_epoch` state seamlessly, and falls back cleanly
 * to DO KV storage (`ctx.storage.get`/`put`) or in-memory state.
 */
export function createScopeEpochDurableObject(
  DurableObjectBase: DurableObjectBaseConstructorLike
): ScopeEpochDurableObjectClass {
  const Base = DurableObjectBase as unknown as new (
    ctx: DurableObjectStateLike,
    env: unknown
  ) => { ctx?: DurableObjectStateLike; state?: DurableObjectStateLike };

  class ScopeEpochDO extends Base {
    private readonly _state: DurableObjectStateLike;
    private _epochs: Map<string, number> | null = null;
    private _maxEpoch = 0;
    private _sqlReady = false;

    constructor(ctx: DurableObjectStateLike, env: unknown) {
      super(ctx, env);
      this._state = ctx;
    }

    private ensureSqlTable(sql: DurableObjectSqlStorageLike): void {
      if (this._sqlReady) return;
      sql.exec(
        "CREATE TABLE IF NOT EXISTS _remix_cache_scope_epochs (channel TEXT PRIMARY KEY, epoch INTEGER NOT NULL)"
      );
      this._sqlReady = true;
    }

    private writeSqlChannel(
      sql: DurableObjectSqlStorageLike,
      channel: string,
      nextEpoch: number
    ): void {
      this.ensureSqlTable(sql);
      sql.exec(
        "INSERT INTO _remix_cache_scope_epochs (channel, epoch) VALUES (?, ?) ON CONFLICT(channel) DO UPDATE SET epoch = excluded.epoch",
        channel,
        nextEpoch
      );
    }

    private async hydrateEpochs(): Promise<Map<string, number>> {
      if (this._epochs !== null) {
        return this._epochs;
      }

      const map = new Map<string, number>();
      let maxSeen = 0;
      const storage = this._state.storage;

      if (storage.sql) {
        const sql = storage.sql;
        this.ensureSqlTable(sql);
        const cursor = sql.exec<{ channel?: string; epoch?: number }>(
          "SELECT channel, epoch FROM _remix_cache_scope_epochs"
        );
        const rows =
          typeof cursor.toArray === "function" ? cursor.toArray() : [...cursor];
        for (const row of rows) {
          if (typeof row.channel === "string" && row.channel) {
            const val = toNonNegativeInt(row.epoch);
            map.set(row.channel, val);
            if (val > maxSeen) maxSeen = val;
          }
        }

        // Zero-downtime migration from legacy single-row `_remix_cache_epoch` table
        if (!map.has(DEFAULT_SCOPE_EPOCH_CHANNEL)) {
          try {
            const legacyCursor = sql.exec<{ epoch?: number }>(
              "SELECT epoch FROM _remix_cache_epoch WHERE id = 1"
            );
            const legacyRows =
              typeof legacyCursor.toArray === "function"
                ? legacyCursor.toArray()
                : [...legacyCursor];
            const legacyVal = toNonNegativeInt(legacyRows[0]?.epoch);
            if (legacyVal > 0) {
              map.set(DEFAULT_SCOPE_EPOCH_CHANNEL, legacyVal);
              if (legacyVal > maxSeen) maxSeen = legacyVal;
              this.writeSqlChannel(sql, DEFAULT_SCOPE_EPOCH_CHANNEL, legacyVal);
            }
          } catch {
            // Legacy table does not exist on fresh ScopeEpochDO instances.
          }
        }
      } else if (typeof storage.get === "function") {
        const storedMap =
          await storage.get<Record<string, unknown>>(KV_SCOPE_EPOCHS_KEY);
        if (storedMap && typeof storedMap === "object") {
          for (const [ch, rawVal] of Object.entries(storedMap)) {
            if (!ch) continue;
            const val = toNonNegativeInt(rawVal);
            map.set(ch, val);
            if (val > maxSeen) maxSeen = val;
          }
        }
        if (!map.has(DEFAULT_SCOPE_EPOCH_CHANNEL)) {
          const legacyVal = toNonNegativeInt(
            await storage.get<number>(KV_LEGACY_TENANT_EPOCH_KEY)
          );
          if (legacyVal > 0) {
            map.set(DEFAULT_SCOPE_EPOCH_CHANNEL, legacyVal);
            if (legacyVal > maxSeen) maxSeen = legacyVal;
            if (typeof storage.put === "function") {
              await storage.put(
                KV_SCOPE_EPOCHS_KEY,
                Object.fromEntries(map.entries())
              );
            }
          }
        }
      }

      this._epochs = map;
      this._maxEpoch = maxSeen;
      return map;
    }

    private computeEffectiveEpoch(
      map: Map<string, number>,
      channel: string
    ): number {
      const floor = map.get(SCOPE_EPOCH_WILDCARD_CHANNEL) ?? 0;
      if (channel === SCOPE_EPOCH_WILDCARD_CHANNEL) {
        return floor;
      }
      return Math.max(floor, map.get(channel) ?? 0);
    }

    async getEpoch(channel?: string): Promise<string> {
      const map = await this.hydrateEpochs();
      const ch = normalizeScopeEpochChannel(channel);
      return String(this.computeEffectiveEpoch(map, ch));
    }

    async getEpochs(
      channels?: readonly string[]
    ): Promise<Record<string, string>> {
      const map = await this.hydrateEpochs();
      const list = normalizeChannelList(channels);
      const out: Record<string, string> = {};
      for (const ch of list) {
        out[ch] = String(this.computeEffectiveEpoch(map, ch));
      }
      return out;
    }

    async bumpEpoch(channel?: string): Promise<string> {
      const ch = normalizeScopeEpochChannel(channel);
      const updated = await this.bumpEpochs([ch]);
      return updated[ch]!;
    }

    async bumpEpochs(
      channels?: readonly string[]
    ): Promise<Record<string, string>> {
      const map = await this.hydrateEpochs();
      const list = normalizeChannelList(channels);
      const storage = this._state.storage;
      const out: Record<string, string> = {};

      if (list.includes(SCOPE_EPOCH_WILDCARD_CHANNEL)) {
        const nextFloor = this._maxEpoch + 1;
        map.set(SCOPE_EPOCH_WILDCARD_CHANNEL, nextFloor);
        this._maxEpoch = nextFloor;
        if (storage.sql) {
          this.writeSqlChannel(
            storage.sql,
            SCOPE_EPOCH_WILDCARD_CHANNEL,
            nextFloor
          );
        } else if (typeof storage.put === "function") {
          await storage.put(
            KV_SCOPE_EPOCHS_KEY,
            Object.fromEntries(map.entries())
          );
        }
        for (const ch of list) {
          out[ch] = String(nextFloor);
        }
        return out;
      }

      const floor = map.get(SCOPE_EPOCH_WILDCARD_CHANNEL) ?? 0;
      for (const ch of list) {
        const next = Math.max(floor, map.get(ch) ?? 0) + 1;
        map.set(ch, next);
        if (next > this._maxEpoch) {
          this._maxEpoch = next;
        }
        if (storage.sql) {
          this.writeSqlChannel(storage.sql, ch, next);
        }
        out[ch] = String(next);
      }

      if (!storage.sql && typeof storage.put === "function") {
        await storage.put(
          KV_SCOPE_EPOCHS_KEY,
          Object.fromEntries(map.entries())
        );
      }

      return out;
    }

    async fetch(request: Request): Promise<Response> {
      const url = new URL(request.url);
      const isBump =
        request.method === "POST" ||
        url.pathname === "/bump" ||
        url.pathname.endsWith("/bump");

      const channelsQuery = url.searchParams.get("channels");
      let bodyChannels: string[] | null = null;
      let bodyChannel: string | null = null;

      if (
        request.method === "POST" &&
        (request.headers.get("content-type") ?? "").includes("application/json")
      ) {
        try {
          const parsed = (await request.json()) as {
            channel?: unknown;
            channels?: unknown;
          };
          if (Array.isArray(parsed?.channels)) {
            bodyChannels = parsed.channels.filter(
              (c): c is string => typeof c === "string"
            );
          } else if (typeof parsed?.channel === "string") {
            bodyChannel = parsed.channel;
          }
        } catch {
          // Ignore empty or malformed JSON bodies on POST /bump.
        }
      }

      const explicitMultiChannels =
        bodyChannels ??
        (channelsQuery !== null
          ? channelsQuery
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean)
          : null);

      if (explicitMultiChannels !== null) {
        const epochs = isBump
          ? await this.bumpEpochs(explicitMultiChannels)
          : await this.getEpochs(explicitMultiChannels);
        return new Response(JSON.stringify({ epochs }), {
          headers: {
            "content-type": "application/json; charset=utf-8",
            "cache-control": "no-store",
          },
        });
      }

      const singleChannel = normalizeScopeEpochChannel(
        bodyChannel ?? url.searchParams.get("channel")
      );
      const epoch = isBump
        ? await this.bumpEpoch(singleChannel)
        : await this.getEpoch(singleChannel);
      return new Response(JSON.stringify({ epoch }), {
        headers: {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
        },
      });
    }
  }

  return ScopeEpochDO;
}

/** Backwards-compatible alias for `createScopeEpochDurableObject`. */
export const createTenantEpochDurableObject = createScopeEpochDurableObject;

/** Options for `createScopeEpochClient`. */
export type ScopeEpochClientOptions = {
  /**
   * Optional namespace prefix prepended to Durable Object instance names.
   * Defaults to `"scope-epoch"` on `createScopeEpochClient` (and `"tenant-epoch"`
   * on the backwards-compatible `createTenantEpochClient` alias).
   */
  prefix?: string;
};

/** Backwards-compatible alias for `ScopeEpochClientOptions`. */
export type TenantEpochClientOptions = ScopeEpochClientOptions;

/** Request-deduplicated, multi-channel client for `ScopeEpochDO`. */
export type ScopeEpochClient = {
  /**
   * Read the monotonic epoch for `(scopeId, channel)`.
   * Checks same-request ALS mutations first (0ms RYOW after `bumpEpoch` / `bumpEpochs`,
   * including `"*"` wildcard bumps), then coalesces parallel channel reads within the
   * current request tick into 1 single `getEpochs([...])` DO RPC call.
   */
  getEpoch(scopeId: string, channel?: string): Promise<string>;
  /**
   * Read multiple channel epochs for `scopeId` in 1 DO RPC call, overlaying any
   * same-request ALS mutations.
   */
  getEpochs(
    scopeId: string,
    channels: readonly string[]
  ): Promise<Record<string, string>>;
  /**
   * Read multiple channels in 1 DO RPC call and format a deterministic composite
   * epoch string (e.g. `"billing=0&board=3"`).
   */
  getCompositeEpoch(
    scopeId: string,
    channels: readonly string[]
  ): Promise<string>;
  /**
   * Atomically increment `channel` (default `"default"`, or `"*"` to advance all
   * channels in O(1)) on `scopeId`'s Durable Object and record it in ALS.
   */
  bumpEpoch(scopeId: string, channel?: string): Promise<string>;
  /**
   * Atomically increment multiple channels on `scopeId`'s Durable Object in 1 RPC
   * call and record every bumped channel in ALS.
   */
  bumpEpochs(
    scopeId: string,
    channels: readonly string[]
  ): Promise<Record<string, string>>;
};

/** Backwards-compatible alias for `ScopeEpochClient`. */
export type TenantEpochClient = ScopeEpochClient;

function resolveStub(
  namespace: ScopeEpochNamespaceLike,
  doName: string
): ScopeEpochStubLike {
  if (typeof namespace.getByName === "function") {
    return namespace.getByName(doName);
  }
  return namespace.get(namespace.idFromName(doName));
}

async function fetchChannelsFromStub(
  stub: ScopeEpochStubLike,
  channels: readonly string[]
): Promise<Record<string, string>> {
  const list = normalizeChannelList(channels);

  if (
    list.length === 1 &&
    list[0] === DEFAULT_SCOPE_EPOCH_CHANNEL &&
    typeof stub.getEpoch === "function"
  ) {
    return {
      [DEFAULT_SCOPE_EPOCH_CHANNEL]: String(await stub.getEpoch()),
    };
  }

  if (typeof stub.getEpochs === "function") {
    const raw = await stub.getEpochs(list);
    const out: Record<string, string> = {};
    for (const ch of list) {
      out[ch] = String(raw[ch] ?? "0");
    }
    return out;
  }

  if (typeof stub.getEpoch === "function") {
    const entries = await Promise.all(
      list.map(async (ch) => [ch, String(await stub.getEpoch!(ch))] as const)
    );
    return Object.fromEntries(entries);
  }

  if (typeof stub.fetch === "function") {
    if (list.length === 1 && list[0] === DEFAULT_SCOPE_EPOCH_CHANNEL) {
      const res = await stub.fetch("https://scope-epoch.internal/epoch");
      const data = (await res.json()) as { epoch?: string | number };
      return {
        [DEFAULT_SCOPE_EPOCH_CHANNEL]: String(data.epoch ?? "0"),
      };
    }
    const qs = encodeURIComponent(list.join(","));
    const res = await stub.fetch(
      `https://scope-epoch.internal/epoch?channels=${qs}`
    );
    const data = (await res.json()) as {
      epochs?: Record<string, string | number>;
    };
    const out: Record<string, string> = {};
    for (const ch of list) {
      out[ch] = String(data.epochs?.[ch] ?? "0");
    }
    return out;
  }

  throw new Error(
    "createScopeEpochClient: Durable Object stub implements neither getEpochs()/getEpoch() nor fetch()."
  );
}

async function bumpChannelsOnStub(
  stub: ScopeEpochStubLike,
  channels: readonly string[]
): Promise<Record<string, string>> {
  const list = normalizeChannelList(channels);

  if (
    list.length === 1 &&
    list[0] === DEFAULT_SCOPE_EPOCH_CHANNEL &&
    typeof stub.bumpEpoch === "function"
  ) {
    return {
      [DEFAULT_SCOPE_EPOCH_CHANNEL]: String(await stub.bumpEpoch()),
    };
  }

  if (typeof stub.bumpEpochs === "function") {
    const raw = await stub.bumpEpochs(list);
    const out: Record<string, string> = {};
    for (const ch of list) {
      out[ch] = String(raw[ch] ?? "1");
    }
    return out;
  }

  if (typeof stub.bumpEpoch === "function") {
    const entries = await Promise.all(
      list.map(async (ch) => [ch, String(await stub.bumpEpoch!(ch))] as const)
    );
    return Object.fromEntries(entries);
  }

  if (typeof stub.fetch === "function") {
    if (list.length === 1 && list[0] === DEFAULT_SCOPE_EPOCH_CHANNEL) {
      const res = await stub.fetch("https://scope-epoch.internal/bump", {
        method: "POST",
      });
      const data = (await res.json()) as { epoch?: string | number };
      return {
        [DEFAULT_SCOPE_EPOCH_CHANNEL]: String(data.epoch ?? "1"),
      };
    }
    const res = await stub.fetch("https://scope-epoch.internal/bump", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ channels: list }),
    });
    const data = (await res.json()) as {
      epochs?: Record<string, string | number>;
    };
    const out: Record<string, string> = {};
    for (const ch of list) {
      out[ch] = String(data.epochs?.[ch] ?? "1");
    }
    return out;
  }

  throw new Error(
    "createScopeEpochClient: Durable Object stub implements neither bumpEpochs()/bumpEpoch() nor fetch()."
  );
}

type ScopeBatchState = {
  memo: Map<string, Promise<string>>;
  queued: Map<
    string,
    {
      resolve: (value: string) => void;
      reject: (reason: unknown) => void;
    }
  >;
  scheduled: boolean;
};

/**
 * Create a request-deduplicated, multi-channel, ALS-aware client for `ScopeEpochDO`.
 *
 * ```ts
 * const epochs = createScopeEpochClient(env.SCOPE_EPOCH);
 * // Sibling <Frame>s calling getEpoch(orgId, "board") & getEpoch(orgId, "billing")
 * // automatically coalesce into 1 single DO RPC call per request:
 * const boardEp = await epochs.getEpoch(orgId, "board");
 * await epochs.bumpEpoch(orgId, "board"); // Evicts ONLY "board"; "billing" stays warm!
 * await epochs.bumpEpoch(orgId, "*");     // O(1) wildcard floor bump across all channels
 * ```
 */
export function createScopeEpochClient(
  namespace: ScopeEpochNamespaceLike,
  options?: ScopeEpochClientOptions
): ScopeEpochClient {
  const prefix = (options?.prefix ?? "scope-epoch").trim() || "scope-epoch";

  const getPerRequestStateMap = requestCache(
    () => new Map<string, ScopeBatchState>()
  );

  const enqueueCoalescedChannelRead = (
    cleanScopeId: string,
    channel: string
  ): Promise<string> => {
    if (!getRequestCacheContext()) {
      const stub = resolveStub(namespace, `${prefix}:${cleanScopeId}`);
      return fetchChannelsFromStub(stub, [channel]).then(
        (res) => res[channel] ?? "0"
      );
    }

    const scopeMap = getPerRequestStateMap();
    let state = scopeMap.get(cleanScopeId);
    if (!state) {
      state = {
        memo: new Map(),
        queued: new Map(),
        scheduled: false,
      };
      scopeMap.set(cleanScopeId, state);
    }

    const existing = state.memo.get(channel);
    if (existing) return existing;

    const promise = new Promise<string>((resolve, reject) => {
      state!.queued.set(channel, { resolve, reject });
      if (!state!.scheduled) {
        state!.scheduled = true;
        queueMicrotask(() => {
          const batchEntries = [...state!.queued.entries()];
          state!.queued.clear();
          state!.scheduled = false;
          if (batchEntries.length === 0) return;

          const batchChannels = batchEntries.map(([ch]) => ch);
          const stub = resolveStub(namespace, `${prefix}:${cleanScopeId}`);
          fetchChannelsFromStub(stub, batchChannels).then(
            (results) => {
              for (const [ch, handlers] of batchEntries) {
                handlers.resolve(results[ch] ?? "0");
              }
            },
            (error) => {
              for (const [ch, handlers] of batchEntries) {
                state!.memo.delete(ch);
                handlers.reject(error);
              }
            }
          );
        });
      }
    });

    state.memo.set(channel, promise);
    return promise;
  };

  return {
    async getEpoch(scopeId: string, channel?: string): Promise<string> {
      const clean = scopeId.trim();
      if (!clean) {
        throw new Error("createScopeEpochClient.getEpoch: scopeId is empty.");
      }
      const ch = normalizeScopeEpochChannel(channel);
      const active = getActiveScopeEpoch(clean, ch);
      if (active !== null) return active;
      return await enqueueCoalescedChannelRead(clean, ch);
    },

    async getEpochs(
      scopeId: string,
      channels: readonly string[]
    ): Promise<Record<string, string>> {
      const clean = scopeId.trim();
      if (!clean) {
        throw new Error("createScopeEpochClient.getEpochs: scopeId is empty.");
      }
      const list = normalizeChannelList(channels);
      const entries = await Promise.all(
        list.map(async (ch) => {
          const active = getActiveScopeEpoch(clean, ch);
          if (active !== null) return [ch, active] as const;
          return [ch, await enqueueCoalescedChannelRead(clean, ch)] as const;
        })
      );
      return Object.fromEntries(entries);
    },

    async getCompositeEpoch(
      scopeId: string,
      channels: readonly string[]
    ): Promise<string> {
      const epochs = await this.getEpochs(scopeId, channels);
      return formatCompositeScopeEpoch(epochs, channels);
    },

    async bumpEpoch(scopeId: string, channel?: string): Promise<string> {
      const clean = scopeId.trim();
      if (!clean) {
        throw new Error("createScopeEpochClient.bumpEpoch: scopeId is empty.");
      }
      const ch = normalizeScopeEpochChannel(channel);
      const updated = await this.bumpEpochs(clean, [ch]);
      return updated[ch]!;
    },

    async bumpEpochs(
      scopeId: string,
      channels: readonly string[]
    ): Promise<Record<string, string>> {
      const clean = scopeId.trim();
      if (!clean) {
        throw new Error("createScopeEpochClient.bumpEpochs: scopeId is empty.");
      }
      const list = normalizeChannelList(channels);
      const stub = resolveStub(namespace, `${prefix}:${clean}`);
      const updated = await bumpChannelsOnStub(stub, list);
      for (const [ch, ep] of Object.entries(updated)) {
        setActiveScopeEpoch(clean, ep, ch);
      }
      return updated;
    },
  };
}

/**
 * Backwards-compatible alias for `createScopeEpochClient` defaulting `prefix`
 * to `"tenant-epoch"` so existing `TENANT_EPOCH` Durable Object instance names
 * remain 100% compatible across upgrades.
 */
export function createTenantEpochClient(
  namespace: TenantEpochNamespaceLike,
  options?: TenantEpochClientOptions
): TenantEpochClient {
  return createScopeEpochClient(namespace, {
    ...options,
    prefix: options?.prefix ?? "tenant-epoch",
  });
}
