/**
 * Check a billing period from a file/stdin, or check a short window for spikes.
 * Only --recent invokes cf. Allow one complete bucket for reporting delay.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

import { estimateCloudflareCost } from "remix-cloudflare-cache/build";

const args = process.argv.slice(2);
const recent = args[0] === "--recent";
const windowOnly = recent || args[0] === "--window";
if (windowOnly) args.shift();
if (args.length > (recent ? 0 : 1) || args[0]?.startsWith("--")) {
  throw new Error(
    "Usage: pnpm run cost:d1 [--recent | [--window] [file.json]]"
  );
}
if (windowOnly && process.env.MAX_D1_OVERAGE_USD !== undefined) {
  throw new Error("Use row limits for short windows, not MAX_D1_OVERAGE_USD.");
}
const limits = (["MAX_D1_ROWS_READ", "MAX_D1_ROWS_WRITTEN"] as const).flatMap(
  (name) => {
    const raw = process.env[name];
    if (raw === undefined) return [];
    const limit = Number(raw);
    if (!/^\d+$/.test(raw) || !Number.isSafeInteger(limit))
      throw new Error(`Invalid ${name}`);
    return [{ name, limit }];
  }
);
const bucketMs = 5 * 60_000;
const endMs = (Math.floor(Date.now() / bucketMs) - 1) * bucketMs;
const since = new Date(endMs - bucketMs).toISOString();
const until = new Date(endMs).toISOString();
const rows: unknown = JSON.parse(
  recent
    ? execFileSync(
        "cf",
        [
          "d1",
          "insights",
          "databases",
          "--limit",
          "100",
          "--since",
          since,
          "--until",
          until,
        ],
        { encoding: "utf8" }
      )
    : readFileSync(args[0] ?? 0, "utf8")
);
if (!Array.isArray(rows) || rows.length === 0 || rows.length >= 100) {
  throw new Error(
    "Expected a nonempty, untruncated D1 Insights array from --limit 100."
  );
}
const seen = new Set<string>();
let d1RowsRead = 0;
let d1RowsWritten = 0;
const databases = rows.map(
  ({ database_id, database_name, rows_read, rows_written }) => {
    if (
      typeof database_id !== "string" ||
      !database_id ||
      seen.has(database_id) ||
      !Number.isSafeInteger(rows_read) ||
      rows_read < 0 ||
      !Number.isSafeInteger(rows_written) ||
      rows_written < 0
    ) {
      throw new Error("Invalid or duplicate D1 usage record.");
    }
    seen.add(database_id);
    d1RowsRead += rows_read;
    d1RowsWritten += rows_written;
    return {
      name: database_name ?? "(deleted)",
      reads: rows_read,
      writes: rows_written,
    };
  }
);
const { usd } = estimateCloudflareCost({
  requests: 0,
  directAssets: 0,
  cpuMs: 0,
  d1RowsRead,
  d1RowsWritten,
});
const overageUsd = usd.d1Reads + usd.d1Writes;
const top = (key: "reads" | "writes") =>
  databases.toSorted((a, b) => b[key] - a[key]).slice(0, 5);
process.stdout.write(
  `${JSON.stringify(
    {
      activeDatabases: databases.length,
      d1RowsRead,
      d1RowsWritten,
      ...(recent ? { since, until } : {}),
      ...(windowOnly
        ? {}
        : {
            readOverageUsd: usd.d1Reads,
            writeOverageUsd: usd.d1Writes,
            overageUsd,
          }),
      topReaders: top("reads"),
      topWriters: top("writes"),
    },
    null,
    2
  )}\n`
);
for (const { name, limit } of limits) {
  const count = name === "MAX_D1_ROWS_READ" ? d1RowsRead : d1RowsWritten;
  if (count > limit) {
    process.stderr.write(`${name} exceeded: ${count} > ${limit}\n`);
    process.exitCode = 1;
  }
}
const budget = process.env.MAX_D1_OVERAGE_USD;
if (budget !== undefined) {
  const limit = Number(budget);
  if (!budget.trim() || !Number.isFinite(limit) || limit < 0)
    throw new Error("Invalid MAX_D1_OVERAGE_USD");
  if (Math.round(overageUsd * 100) > Math.round(limit * 100)) {
    process.stderr.write(
      `Estimated D1 row overages exceed $${limit.toFixed(2)}\n`
    );
    process.exitCode = 1;
  }
}
