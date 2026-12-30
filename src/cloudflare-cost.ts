/** Monthly account totals, not per-route quotas. Counts are individual units, not millions. */
export type CloudflareUsage = {
  /** All incoming HTTP requests, including static files. */
  requests: number;
  /** Delivered by the asset router without invoking the user Worker. */
  directAssets: number;
  /** Total CPU milliseconds across gateway, inner handlers and background work. */
  cpuMs: number;
  /** Additional billable invocations, including cached ctx.exports fetches, even hits. */
  additionalRequests?: number;
  /** Top-level Workers Caching makes even direct asset requests billable. */
  workerCacheEnabled?: boolean;
  r2ClassA?: number;
  r2ClassB?: number;
  r2GbMonths?: number;
  /** Standard storage rate. Override for the 2027 change or a contracted price. */
  r2UsdPerGbMonth?: number;
  d1RowsRead?: number;
  d1RowsWritten?: number;
  /** Total databases, including empty ones. This is not the number of queries. */
  d1Databases?: number;
  d1GbMonths?: number;
  kvReads?: number;
  kvWrites?: number;
  kvDeletes?: number;
  kvLists?: number;
  kvGbMonths?: number;
  queueOperations?: number;
  observabilityIngestGb?: number;
  observabilityGbMonths?: number;
};

/** Offline Workers Standard estimate (USD, December 2026). See the static delivery and cost guide for assumptions. */
export function estimateCloudflareCost(usage: CloudflareUsage) {
  const {
    requests,
    directAssets,
    cpuMs,
    additionalRequests = 0,
    workerCacheEnabled = false,
    r2ClassA = 0,
    r2ClassB = 0,
    r2GbMonths = 0,
    r2UsdPerGbMonth = 0.015,
    d1RowsRead = 0,
    d1RowsWritten = 0,
    d1Databases = 0,
    d1GbMonths = 0,
    kvReads = 0,
    kvWrites = 0,
    kvDeletes = 0,
    kvLists = 0,
    kvGbMonths = 0,
    queueOperations = 0,
    observabilityIngestGb = 0,
    observabilityGbMonths = 0,
  } = usage;
  const counts = {
    requests,
    directAssets,
    additionalRequests,
    r2ClassA,
    r2ClassB,
    d1RowsRead,
    d1RowsWritten,
    d1Databases,
    kvReads,
    kvWrites,
    kvDeletes,
    kvLists,
    queueOperations,
  };
  const quantities = {
    cpuMs,
    r2GbMonths,
    r2UsdPerGbMonth,
    d1GbMonths,
    kvGbMonths,
    observabilityIngestGb,
    observabilityGbMonths,
  };
  if (typeof workerCacheEnabled !== "boolean") {
    throw new TypeError("workerCacheEnabled must be a boolean.");
  }
  for (const name of Object.keys(usage)) {
    if (
      name !== "workerCacheEnabled" &&
      !Object.hasOwn(counts, name) &&
      !Object.hasOwn(quantities, name)
    ) {
      throw new TypeError(`Unknown usage meter: ${name}`);
    }
  }
  for (const [name, value] of Object.entries(counts)) {
    if (!Number.isSafeInteger(value) || value < 0)
      throw new RangeError(`${name} must be a nonnegative integer.`);
  }
  for (const [name, value] of Object.entries(quantities)) {
    if (!Number.isFinite(value) || value < 0)
      throw new RangeError(`${name} must be finite and nonnegative.`);
  }
  if (directAssets > requests)
    throw new RangeError("directAssets cannot exceed requests.");
  const billableRequests =
    requests - (workerCacheEnabled ? 0 : directAssets) + additionalRequests;
  const over = (amount: number, included: number) =>
    Math.max(0, amount - included);
  const millionsOver = (amount: number, included: number) =>
    over(amount, included) / 1_000_000;
  const usd = {
    subscription: 5,
    requests: millionsOver(billableRequests, 10_000_000) * 0.3,
    cpu: millionsOver(cpuMs, 30_000_000) * 0.02,
    // Standard R2 rounds each meter up independently, including partial millions.
    r2ClassA: Math.ceil(millionsOver(r2ClassA, 1_000_000)) * 4.5,
    r2ClassB: Math.ceil(millionsOver(r2ClassB, 10_000_000)) * 0.36,
    r2Storage: Math.ceil(over(r2GbMonths, 10)) * r2UsdPerGbMonth,
    d1Reads: millionsOver(d1RowsRead, 25_000_000_000) * 0.001,
    d1Writes: millionsOver(d1RowsWritten, 50_000_000),
    d1Databases: over(d1Databases, 100_000) * 0.1,
    d1Storage: over(d1GbMonths, 5) * 0.75,
    kv:
      millionsOver(kvReads, 10_000_000) * 0.5 +
      [kvWrites, kvDeletes, kvLists].reduce(
        (sum, n) => sum + millionsOver(n, 1_000_000) * 5,
        0
      ) +
      over(kvGbMonths, 1) * 0.5,
    queues: millionsOver(queueOperations, 1_000_000) * 0.4,
    observability:
      over(observabilityIngestGb, 50) * 0.25 +
      over(observabilityGbMonths, 10) * 0.1,
  };
  const totalUsd = Object.values(usd).reduce((sum, cost) => sum + cost, 0);
  return { billableRequests, usd, totalUsd };
}
