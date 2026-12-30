/**
 * Example 13 — Estimate Workers Standard costs offline for a normal month, bursts, or a JSON usage file.
 */
import { readFile } from "node:fs/promises";

import {
  estimateCloudflareCost,
  type CloudflareUsage,
} from "remix-cloudflare-cache/build";

const million = 1_000_000;
const burst = {
  requests: 100 * million,
  directAssets: 0,
  cpuMs: 100 * million,
};
const scenarios: Record<string, CloudflareUsage> = {
  "Normal: 5M, 80% direct": {
    requests: 5 * million,
    directAssets: 4 * million,
    cpuMs: 7 * million,
    additionalRequests: million,
  },
  "100M direct files": { ...burst, directAssets: burst.requests, cpuMs: 0 },
  "100M files, global cache on": {
    ...burst,
    directAssets: burst.requests,
    cpuMs: 0,
    workerCacheEnabled: true,
  },
  "100M gateway snapshots": burst,
  "100M gateway + cached calls": {
    ...burst,
    additionalRequests: burst.requests,
  },
  "10M fills, 100k rows each": {
    requests: 10 * million,
    directAssets: 0,
    additionalRequests: 10 * million,
    cpuMs: 70 * million,
    r2ClassA: 10 * million,
    r2ClassB: 10 * million,
    d1RowsRead: 10 * million * 100_000,
  },
};

const file = process.argv[2];
if (file) {
  const usage: CloudflareUsage = JSON.parse(await readFile(file, "utf8"));
  const result = estimateCloudflareCost(usage);
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  if (process.env.MAX_COST_USD !== undefined) {
    const limit = Number(process.env.MAX_COST_USD);
    if (!Number.isFinite(limit) || limit < 0)
      throw new Error("Invalid MAX_COST_USD");
    if (Math.round(result.totalUsd * 100) > Math.round(limit * 100)) {
      process.stderr.write(`Estimate exceeds $${limit.toFixed(2)}\n`);
      process.exitCode = 1;
    }
  }
} else {
  console.table(
    Object.entries(scenarios).map(([scenario, usage]) => {
      const { billableRequests, usd, totalUsd } = estimateCloudflareCost(usage);
      return {
        scenario,
        billableRequests,
        requestsUsd: usd.requests.toFixed(2),
        cpuUsd: usd.cpu.toFixed(2),
        storageOpsUsd: (usd.r2ClassA + usd.r2ClassB + usd.d1Reads).toFixed(2),
        totalUsd: totalUsd.toFixed(2),
      };
    })
  );
}
