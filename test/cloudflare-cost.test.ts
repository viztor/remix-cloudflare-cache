import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { test } from "vite-plus/test";

import { estimateCloudflareCost } from "../src/build.ts";

test("Workers Standard matches Cloudflare pricing examples with and without static delivery", () => {
  const requests = 15_000_000;
  assert.equal(
    estimateCloudflareCost({ requests, directAssets: 0, cpuMs: requests * 7 })
      .totalUsd,
    8
  );
  const hybrid = { requests, directAssets: 12_000_000, cpuMs: 3_000_000 * 7 };
  assert.equal(estimateCloudflareCost(hybrid).totalUsd, 5);
  assert.equal(
    estimateCloudflareCost({ ...hybrid, workerCacheEnabled: true }).totalUsd,
    6.5
  );
});

test("cached loopback hits pay request fees even when only gateway CPU runs", () => {
  const traffic = {
    requests: 100_000_000,
    directAssets: 90_000_000,
    cpuMs: 10_000_000,
  };
  assert.equal(estimateCloudflareCost(traffic).totalUsd, 5);
  const cached = estimateCloudflareCost({
    ...traffic,
    additionalRequests: 10_000_000,
  });
  assert.equal(cached.billableRequests, 20_000_000);
  assert.equal(cached.totalUsd, 8);
});

test("partial R2 units round up; row scans, queue retries and telemetry are separate meters", () => {
  const { usd } = estimateCloudflareCost({
    requests: 0,
    directAssets: 0,
    cpuMs: 0,
    r2ClassA: 1_000_001,
    r2ClassB: 10_000_001,
    r2GbMonths: 10.2,
    d1RowsRead: 43_900_000_000,
    d1Databases: 100_001,
    queueOperations: 90_000_000,
    observabilityIngestGb: 75,
    observabilityGbMonths: 20,
    kvDeletes: 2_000_000,
    kvWrites: 1_000_000,
  });
  assert.equal(usd.r2ClassA, 4.5);
  assert.equal(usd.r2ClassB, 0.36);
  assert.equal(usd.r2Storage, 0.015);
  assert.equal(usd.d1Reads.toFixed(2), "18.90");
  assert.equal(usd.d1Databases, 0.1);
  assert.equal(usd.queues, 35.6);
  assert.equal(usd.observability, 7.25);
  assert.equal(usd.kv, 5);
});

function d1Check(input: unknown, limits: NodeJS.ProcessEnv, ...args: string[]) {
  const script = fileURLToPath(
    new URL("../examples/14-d1-usage.ts", import.meta.url)
  );
  return spawnSync(process.execPath, [script, ...args], {
    input: JSON.stringify(input),
    encoding: "utf8",
    env: {
      ...process.env,
      MAX_D1_OVERAGE_USD: undefined,
      MAX_D1_ROWS_WRITTEN: undefined,
      MAX_D1_ROWS_READ: undefined,
      ...limits,
    },
  });
}

test("D1 account guard catches a shared overage even when each database is below its own apparent allowance", () => {
  const run = (input: unknown, budget: string) =>
    d1Check(input, { MAX_D1_OVERAGE_USD: budget });
  const rows = [
    {
      database_id: "a",
      database_name: "reader",
      rows_read: 20_000_000_000,
      rows_written: 15_000_000,
    },
    {
      database_id: "b",
      database_name: "writer",
      rows_read: 6_000_000_000,
      rows_written: 40_000_000,
    },
  ];
  const result = run(rows, "5");
  assert.equal(result.status, 1);
  const report = JSON.parse(result.stdout);
  assert.equal(report.overageUsd, 6);
  assert.equal(report.topWriters[0].name, "writer");
  assert.equal(report.topReaders[0].name, "reader");
  assert.equal(run(rows, "6").status, 0);
  assert.match(run([...rows, ...rows], "100").stderr, /duplicate/);
  assert.match(run(Array(100).fill(rows[0]), "100").stderr, /untruncated/);
});

test("short-window checks catch bursts before any monthly overage and never report a fresh allowance", () => {
  const rows = [
    { database_id: "a", rows_read: 25_000_000, rows_written: 550_000 },
    { database_id: "b", rows_read: 15_000_000, rows_written: 500_000 },
  ];
  const limits = {
    MAX_D1_ROWS_WRITTEN: "1000000",
    MAX_D1_ROWS_READ: "40000000",
  };
  const burst = d1Check(rows, limits, "--window");
  assert.equal(burst.status, 1);
  assert.match(burst.stderr, /MAX_D1_ROWS_WRITTEN exceeded: 1050000/);
  assert.doesNotMatch(burst.stderr, /MAX_D1_ROWS_READ/);
  assert.equal(Object.hasOwn(JSON.parse(burst.stdout), "overageUsd"), false);
  assert.equal(d1Check(rows.slice(0, 1), limits, "--window").status, 0);
  assert.match(
    d1Check(rows, { MAX_D1_ROWS_READ: "0" }, "--window").stderr,
    /MAX_D1_ROWS_READ exceeded/
  );
  assert.match(
    d1Check(rows, { MAX_D1_ROWS_WRITTEN: "1M" }, "--window").stderr,
    /Invalid MAX_D1_ROWS_WRITTEN/
  );
  assert.match(
    d1Check(rows, { MAX_D1_OVERAGE_USD: "5" }, "--window").stderr,
    /Use row limits/
  );
  assert.match(d1Check([], limits, "--window").stderr, /nonempty/);
});

test("invalid measurements cannot silently erase charges", () => {
  const typo = {
    requests: 10,
    directAssets: 0,
    cpuMs: 0,
    r2Writes: 1_000_000_000,
  };
  assert.throws(() => estimateCloudflareCost(typo), /Unknown usage meter/);
  for (const input of [
    { cpuMs: NaN },
    { r2ClassA: -1 },
    { directAssets: 11 },
    { requests: 1.2 },
  ]) {
    assert.throws(
      () =>
        estimateCloudflareCost({
          requests: 10,
          directAssets: 0,
          cpuMs: 0,
          ...input,
        }),
      RangeError
    );
  }
});

test("a common allowance is shared across apps, including storage and non-HTTP work", () => {
  const baseline = {
    requests: 10_000_000,
    directAssets: 0,
    cpuMs: 30_000_000,
    kvReads: 10_000_000,
    kvGbMonths: 1,
    kvLists: 1_000_000,
    d1RowsWritten: 50_000_000,
    d1GbMonths: 5,
  };
  const before = estimateCloudflareCost(baseline);
  const after = estimateCloudflareCost({
    ...baseline,
    additionalRequests: 1_000_000,
    cpuMs: 37_000_000,
    kvReads: 11_000_000,
    kvGbMonths: 2,
    kvLists: 2_000_000,
    d1RowsWritten: 51_000_000,
    d1GbMonths: 6,
    r2GbMonths: 12,
    r2UsdPerGbMonth: 0.0185,
  });
  assert.equal(before.totalUsd, 5);
  assert.equal(after.usd.kv, 6);
  assert.equal(after.usd.d1Writes, 1);
  assert.equal(after.usd.r2Storage, 0.037);
  assert.equal((after.totalUsd - before.totalUsd).toFixed(2), "8.23");
});
