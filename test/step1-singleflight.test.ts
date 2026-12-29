import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";

import { test } from "vite-plus/test";

import {
  createCloudflareRemixGateway,
  type IsolateCacheInput,
  SingleflightGroup,
} from "../src/cloudflare.ts";
import { createWaitUntilCollector } from "../src/testing.ts";
import { useClock } from "./clock.ts";
import { createGate } from "./step1-gate.ts";

function gateway(
  kind: "html" | "api",
  isolateCache: IsolateCacheInput,
  origin: (request: Request) => Promise<Response>
) {
  const fetch = createCloudflareRemixGateway({
    isolateCache,
    classify: (request) => ({ kind, props: {}, cacheKey: request.url }),
    fallbackHtml: origin,
    fallbackApi: origin,
    handlePrivate: async () => assert.fail("unexpected private route"),
  });
  return (init?: RequestInit) =>
    fetch(
      new Request("https://example.org/catalog", init),
      {},
      createWaitUntilCollector().ctx
    );
}

function reply(value: string | null) {
  return new Response(value, {
    headers: { "cache-control": "public, max-age=60", "x-render": "origin" },
  });
}

function blockedOrigin(kind: "html" | "api") {
  const started = createGate();
  const release = createGate();
  const methods: string[] = [];
  const fetch = gateway(kind, false, async (request) => {
    methods.push(request.method);
    started.resolve();
    await release.promise;
    return reply(request.method === "HEAD" ? null : "document");
  });
  return { fetch, methods, started: started.promise, release: release.resolve };
}

for (const kind of ["html", "api"] as const) {
  for (const isolateCache of [
    false,
    { cache: false, coalesce: true },
  ] as const) {
    const mode = isolateCache
      ? "explicit coalescing without retention"
      : "isolateCache: false";
    test(`${kind} cold GET burst renders once with ${mode}`, async () => {
      const gate = createGate();
      let calls = 0;
      const fetch = gateway(kind, isolateCache, async () => {
        const id = ++calls;
        await gate.promise;
        return reply("render " + id);
      });
      const burst = Array.from({ length: 8 }, () => fetch());
      gate.resolve();
      const bodies = await Promise.all(
        burst.map(async (res) => (await res).text())
      );
      assert.equal(calls, 1);
      assert.deepEqual(bodies, Array(8).fill("render 1"));
      assert.equal(
        await (await fetch()).text(),
        "render 2",
        "completed flights must not act as L1"
      );
    });
  }

  test(`${kind} HEAD joins an active GET without acquiring its body`, async () => {
    const { fetch, methods, started, release } = blockedOrigin(kind);
    const get = fetch();
    await started;
    const head = fetch({ method: "HEAD" });
    release();
    assert.equal(await (await get).text(), "document");
    const response = await head;
    assert.equal(response.body, null);
    assert.equal(response.headers.get("x-render"), "origin");
    assert.deepEqual(methods, ["GET"]);
  });

  test(`${kind} a cold HEAD cannot lead a concurrent GET`, async () => {
    const { fetch, methods, started, release } = blockedOrigin(kind);
    const head = fetch({ method: "HEAD" });
    await started;
    const get = fetch();
    release();
    assert.equal((await head).body, null);
    assert.equal(await (await get).text(), "document");
    assert.deepEqual(methods, ["HEAD", "GET"]);
  });
}

test("a rejected leader releases followers to retry and leaves no poisoned flight", async () => {
  const group = new SingleflightGroup();
  const gate = createGate();
  let calls = 0;
  const fetch = gateway("api", { cache: false, coalesce: group }, async () => {
    if (++calls === 1) {
      await gate.promise;
      throw new Error("leader ended");
    }
    return reply("recovered");
  });
  const leader = assert.rejects(fetch(), /leader ended/);
  const followers = [fetch(), fetch()];
  gate.resolve();
  await leader;
  assert.deepEqual(
    await Promise.all(followers.map(async (res) => (await res).text())),
    ["recovered", "recovered"]
  );
  assert.equal(calls, 2);
  assert.equal(group.activeFlightCount, 0);
});

test("late settlement cannot evict a replacement leader", () => {
  const group = new SingleflightGroup({ maxFlightAgeMs: 100 });
  const old = group.joinOrLead("key", 1000);
  const next = group.joinOrLead("key", 1101);
  assert.equal(next.role, "leader");
  old.handle.settle({ kind: "bypass" });
  assert.equal(group.peek("key", 1102), next.handle);
  next.handle.settle({ kind: "retry" });
  assert.equal(group.activeFlightCount, 0);
});

test("an already waiting follower escapes a hung leader without a third request", async () => {
  const advance = useClock(1000, true);
  const group = new SingleflightGroup({ maxFlightAgeMs: 100 });
  const { handle } = group.joinOrLead("key");
  const waiting = group.waitForLeader("key", handle);
  advance(101);
  // Bound the negative case to one event-loop turn, without a real-time sleep.
  const observed = await Promise.race([waiting, setImmediate("still waiting")]);
  const active = group.activeFlightCount;
  handle.settle({ kind: "retry" });
  assert.deepEqual(observed, { kind: "retry" });
  assert.equal(active, 0);
});

test("an unshareable leader's cookies and body never reach its followers", async () => {
  let calls = 0;
  const fetch = gateway("html", { cache: false, coalesce: true }, async () => {
    const value = String(++calls);
    return new Response(value, {
      headers: {
        "set-cookie": "viewer=" + value,
        "cache-control": "public, max-age=60",
      },
    });
  });
  const results = await Promise.all([fetch(), fetch()]);
  assert.deepEqual(
    await Promise.all(
      results.map(async (res) => [
        res.headers.get("set-cookie"),
        await res.text(),
      ])
    ),
    [
      ["viewer=1", "1"],
      ["viewer=2", "2"],
    ]
  );
});
