/** Key and sharing policy for data and finished HTML. No storage I/O. */
import {
  getActiveCacheConfig,
  reusablePartition,
  resolveDefaultVersionId,
  verifiedPartition,
} from "./cache-version.ts";
import {
  type ActiveRequestCacheContext,
  getRequestCacheContext,
  noStore,
  observationRoot,
} from "./context.ts";
import { sha256HexSync } from "./crypto.ts";
import type {
  CachedLoaderOptions,
  ReadDataCacheOptions,
} from "./data-cache.ts";
import { hashScopeIdentifier } from "./keying.ts";
import { serializeDataEnvelope } from "./serialize.ts";

export function buildCachedArgsKey(
  keyPrefix: readonly (string | number)[],
  args: readonly unknown[],
  kind = "cached"
): string | null {
  try {
    const serialized = serializeDataEnvelope({
      at: 0,
      value: [keyPrefix, args],
    });
    return `${kind}:${sha256HexSync(serialized)}`;
  } catch {
    // Distinct cycles, class instances or functions must not alias by arity.
    return null;
  }
}

export type ValueBoundary = "anonymous" | { partition: string };
export type ValuePlan = {
  key: string;
  options: ReadDataCacheOptions;
  kind: "component" | "scoped-loader";
  boundary: ValueBoundary | undefined;
};

// Ordinary loaders, page renders and sibling tasks never inherit permission
// to embed a private child in a reusable result.
const scopedFills = new WeakMap<ActiveRequestCacheContext, string>();

export function bindValueFill(
  child: ActiveRequestCacheContext,
  boundary: ValueBoundary
): ActiveRequestCacheContext {
  if (boundary === "anonymous") {
    // A public fragment must not inherit memoized session reads.
    return {
      ...child,
      verifiedScope: null,
      userEpoch: null,
      parentScope: null,
      requestToken: {},
      requestCacheRoot: new WeakMap(),
      rotatedUserEpochs: new Map(),
      rotatedTenantEpochs: new Map(),
      rotatedScopeEpochs: new Map(),
    };
  }
  scopedFills.set(child, boundary.partition);
  return child;
}

/** Compile once. A null plan always means a live, non-storable result. */
export function compileValuePolicy<TArgs extends unknown[]>(
  kind: "component" | "scoped-loader",
  options: CachedLoaderOptions<TArgs>
): (...args: TArgs) => ValuePlan | null {
  const { name, scope } = options;
  if (
    !name?.trim() ||
    !scope ||
    !["public", "private", "user", "tenant"].includes(scope)
  ) {
    throw new TypeError("A cache name and explicit sharing scope are required");
  }
  const scoped = scope === "user" || scope === "tenant";
  const policy: ReadDataCacheOptions = {
    life: options.life ?? { revalidate: 60, expire: 60 },
    scope: scope === "private" ? "private" : "public",
    l1: options.l1,
    maxL1ItemBytes: options.maxL1ItemBytes,
    l2: options.l2 ?? !scoped,
    r2: scope === "public" && options.r2 === true,
    coalesce: options.coalesce,
    tagManifest: options.tagManifest,
    propagateLife: options.propagateLife,
    staleIfErrorMs: 0,
  };
  return (...args) => {
    const ctx = getRequestCacheContext();
    if (options.enabled === false || ctx?.valueCacheDisabled) return null;
    const identity = ctx?.verifiedScope;
    let partition = "";
    const scopeTags: string[] = [];
    if (scoped) {
      if (!ctx || identity?.scope !== scope) return null;
      const verified = reusablePartition(identity);
      if (!verified) return null;
      partition = verified;
      if (scopedFills.get(observationRoot(ctx)) !== partition) noStore();
      // Both invalidateScope() and the engine's secret-bound invalidator
      // must reach a value, even when the edge scope key includes an epoch.
      scopeTags.push(`scope:${hashScopeIdentifier(scope, identity.id)}`);
      if (identity.scopeTag) scopeTags.push(identity.scopeTag);
      if (identity.edgeTag) scopeTags.push(identity.edgeTag);
    } else if (scope === "private") {
      noStore();
      if (identity) partition = verifiedPartition(identity);
    }
    const version =
      kind === "component"
        ? (ctx?.buildVersion ?? resolveDefaultVersionId(ctx?.runtimeEnv) ?? "")
        : "";
    const customKey = options.key?.(...args);
    if (options.key && typeof customKey !== "string") return null;
    const key = buildCachedArgsKey(
      [
        getActiveCacheConfig().namespace,
        name,
        version,
        scope,
        partition,
        options.key ? "key" : "args",
      ],
      options.key ? [customKey] : args,
      kind
    );
    if (!key) return null;
    const tags =
      typeof options.tags === "function" ? options.tags(...args) : options.tags;
    return {
      key,
      kind,
      options: {
        ...policy,
        tags: scoped ? [...scopeTags, ...(tags ?? [])] : tags,
      },
      boundary: scoped
        ? { partition }
        : scope === "public"
          ? "anonymous"
          : undefined,
    };
  };
}
