import assert from "node:assert/strict";

import {
  cached,
  cachedComponent,
  cachedLoader,
  buildScopeEdgeTag,
  cache,
  cacheLife,
  cacheTag,
  getCollectedTags,
  getDataCacheL1Stats,
  getEffectiveCacheLife,
  getVerifiedScope,
  invalidateScope,
  isNoStore,
  noStore,
  requestCache,
  remixCache,
  resetDataCache,
  resetTagManifest,
  revalidateTag,
  runWithCacheContext,
  setActiveScopeEpoch,
  setActiveUserEpoch,
  type VerifiedScopeIdentity,
} from "remix-cloudflare-cache";
import {
  buildCloudflareCacheHeaders,
  createCloudflareRemixApp,
  servePprHtml,
} from "remix-cloudflare-cache/cloudflare";
import { cachedFetchWithMeta } from "remix-cloudflare-cache/fetch";
import {
  createMockCacheApi,
  createMockR2Bucket,
  createMockWorkerEntrypointBase,
  createMockWorkersCacheRuntime,
  createWaitUntilCollector,
} from "remix-cloudflare-cache/testing";
import { beforeEach, test } from "vite-plus/test";

import { useClock } from "./clock.ts";
import { createGate } from "./step1-gate.ts";

function tiers() {
  const pop = createMockCacheApi();
  const r2 = createMockR2Bucket();
  const wait = createWaitUntilCollector();
  const context = {
    isolated: true,
    sharedCache: pop.cache,
    r2: r2.bucket,
    execCtx: wait.ctx,
  };
  const run = <T>(verifiedScope: VerifiedScopeIdentity | null, fn: () => T) =>
    runWithCacheContext({ ...context, verifiedScope }, fn);
  return { context, run, pop, r2, wait };
}

const alice: VerifiedScopeIdentity = {
  scope: "user",
  id: "alice@example.test",
  epoch: "rev-1",
  scopeKey: "same-key",
};
// Even an application which reuses its opaque scopeKey cannot alias two IDs.
const bob = { ...alice, id: "bob@example.test" };
const tenant = { ...alice, scope: "tenant" as const };

beforeEach(() => {
  resetDataCache();
  resetTagManifest();
});

test("a private page shares anonymous markup without inheriting a memoized identity", async () => {
  const { run, pop, r2, wait } = tiers();
  const session = requestCache(() => getVerifiedScope()?.id ?? "guest");
  let cards = 0;
  const card = cachedComponent(
    { name: "card", scope: "public" },
    (lang: string) => `${lang} ${session()} #${++cards}`
  );
  const badge = cachedComponent({ name: "card", scope: "user" }, () =>
    session()
  );
  for (const user of [alice, bob, alice]) {
    await run(user, async () => {
      assert.equal(session(), user.id);
      const output = await Promise.all([card("en"), badge()]);
      assert.deepEqual(output, ["en guest #1", user.id]);
      assert.deepEqual(buildCloudflareCacheHeaders({ life: "hours" }), {
        "cache-control": "private, no-store",
      });
    });
  }
  assert.equal(await run(null, () => card("zh")), "zh guest #2");
  await wait.flush();
  assert.equal(pop.stats.puts, 2);
  assert.equal(r2.stats.puts, 0);
});

test("a private component only memoizes within one request and drops rejected fills", async () => {
  const { run, pop, r2 } = tiers();
  let n = 0;
  const token = cachedComponent({ name: "token", scope: "private" }, () => {
    if (++n === 1) throw Error("transient");
    return `token-${n}`;
  });
  await run(alice, async () => {
    await assert.rejects(token(), /transient/);
    assert.deepEqual(await Promise.all([token(), token()]), [
      "token-2",
      "token-2",
    ]);
    assert.ok(isNoStore());
  });
  assert.equal(await run(alice, token), "token-3");
  assert.equal(getDataCacheL1Stats().entries, 0);
  assert.equal(pop.stats.matches + r2.stats.gets, 0);
});

test("a custom prop key cannot erase scope, channel or epoch, including after L1 eviction", async () => {
  const { run, pop, r2, wait } = tiers();
  let n = 0;
  const badge = cachedComponent(
    {
      name: "team",
      scope: "user",
      l2: true,
      key: () => "same",
    },
    () => String(++n)
  );
  const scopes = [
    alice,
    bob,
    { ...alice, channel: "orders" },
    { ...alice, epoch: "rev-2" },
    { ...alice, scopeKey: "another-key" },
  ];
  for (const user of scopes) await run(user, badge);
  await wait.flush();
  assert.equal(pop.entries.size, scopes.length);
  for (const url of pop.entries.keys()) {
    assert.doesNotMatch(url, /alice|bob|rev-|orders|same-key|another-key/);
  }
  resetDataCache();
  for (const [i, user] of scopes.entries()) {
    assert.equal(await run(user, badge), String(i + 1));
  }
  assert.equal(n, scopes.length);
  assert.equal(r2.stats.puts + r2.stats.gets, 0);
});

for (const [reason, identity] of [
  ["no verification", null],
  ["wrong principal kind", tenant],
  ["blank subject", { ...alice, id: "  " }],
  ["missing epoch", { ...alice, epoch: "" }],
  ["missing partition", { ...alice, scopeKey: "" }],
] as const) {
  test(`personalized reads stay live with ${reason}`, async () => {
    const { run, pop, r2 } = tiers();
    let n = 0;
    const data = cachedLoader(
      { name: "me", scope: "user", l2: true },
      async () => ++n
    );
    const panel = cachedComponent(
      { name: "me", scope: "user", l2: true },
      async () => String(await data())
    );
    await run(identity, async () => {
      assert.equal(await panel(), "1");
      assert.equal(await panel(), "2");
      assert.ok(isNoStore());
    });
    assert.equal(getDataCacheL1Stats().entries, 0);
    assert.equal(pop.stats.matches + r2.stats.gets, 0);
  });
}

test("a user loader and its parent can both hit; an unpartitioned parent can never retain them", async () => {
  useClock();
  const { run, pop, r2 } = tiers();
  let reads = 0;
  let renders = 0;
  let wrappers = 0;
  const saved = cachedLoader(
    { name: "saved", scope: "user", r2: true, storage: r2.bucket },
    async () => `${getVerifiedScope()?.id} ${++reads}`
  );
  const panel = cachedComponent(
    { name: "saved", scope: "user" },
    async () => `${await saved()} #${++renders}`
  );
  const outer = cached(
    ["public-wrapper"],
    async () => {
      wrappers++;
      return panel();
    },
    () => ({ revalidate: 120, scope: "public" })
  );
  assert.equal(await run(alice, outer), `${alice.id} 1 #1`);
  assert.equal(await run(bob, outer), `${bob.id} 2 #2`);
  assert.equal(await run(alice, outer), `${alice.id} 1 #1`);
  assert.equal(wrappers, 3);
  assert.equal(await run(bob, saved), `${bob.id} 2`);
  assert.equal(pop.stats.puts + r2.stats.puts, 0);
  await invalidateScope("user", alice.id);
  assert.equal(await run(alice, panel), `${alice.id} 3 #3`);
  assert.equal(await run(bob, panel), `${bob.id} 2 #2`);
});

test("tenant entries observe wildcard epoch bumps without borrowing a user's cache", async () => {
  const { run } = tiers();
  let n = 0;
  const org = cachedComponent({ name: "chart", scope: "tenant" }, () =>
    String(++n)
  );
  const scope = { ...tenant, channel: "inventory", epoch: "1" };
  assert.equal(await run(scope, org), "1");
  await run(scope, async () => {
    assert.equal(await org(), "1");
    setActiveScopeEpoch(scope.id, "2", "*");
    assert.equal(await org(), "2");
  });
  assert.equal(await run({ ...scope, epoch: "2" }, org), "3");
  assert.equal(await run(alice, org), "4");
  assert.equal(await run({ ...scope, epoch: "2" }, org), "3");
});

test("rotating the user epoch during an action prevents same-request replay", async () => {
  const { run } = tiers();
  let count = 0;
  const load = cachedLoader(
    { name: "orders", scope: "user" },
    async () => ++count
  );
  await run(alice, async () => {
    assert.equal(await load(), 1);
    setActiveUserEpoch(alice.id, "rev-2");
    assert.equal(await load(), 2);
  });
  assert.equal(await run({ ...alice, epoch: "rev-2" }, load), 3);
});

test("build, locale and preview environment partition HTML, data can outlive the build", async () => {
  useClock();
  const { context, r2, wait } = tiers();
  let reads = 0;
  let renders = 0;
  const data = cachedLoader(
    { name: "card", scope: "user" },
    async () => ++reads
  );
  const card = cachedComponent(
    { name: "card", scope: "public", r2: true, l2: false },
    (locale: string) => `${locale} ${++renders}`
  );
  const page = (buildVersion: string, locale = "en", cacheEnv = "production") =>
    runWithCacheContext(
      { ...context, verifiedScope: alice, buildVersion, config: { cacheEnv } },
      async () => [await data(), await card(locale)]
    );
  assert.deepEqual(await page("a"), [1, "en 1"]);
  assert.deepEqual(await page("b"), [1, "en 2"]);
  assert.deepEqual(await page("a", "zh"), [1, "zh 3"]);
  assert.deepEqual(await page("a", "en", "preview"), [2, "en 4"]);
  await wait.flush();
  assert.equal(r2.stats.puts, 4);
  resetDataCache();
  assert.deepEqual(await page("a"), [3, "en 1"]);
  assert.equal(renders, 4);
});

test("fresh hits replay nested tags and remaining life; a faster child prevents a slow parent fill", async () => {
  const advance = useClock();
  const { run } = tiers();
  let renders = 0;
  const price = cachedComponent(
    { name: "price", scope: "public", life: { revalidate: 10, expire: 20 } },
    () => {
      cacheTag("sku");
      return String(++renders);
    }
  );
  assert.equal(await run(null, price), "1");
  advance(4000);
  await run(null, async () => {
    assert.equal(await price(), "1");
    assert.deepEqual(getCollectedTags(), ["sku"]);
    assert.equal(getEffectiveCacheLife()?.revalidate, 6);
    assert.equal(getEffectiveCacheLife()?.expire, 16);
  });
  await revalidateTag("sku", { mode: "purge" });
  assert.equal(await run(null, price), "2");
  const parent = cachedComponent(
    { name: "slow", scope: "public", life: "days" },
    () => {
      cacheLife("seconds");
      return String(++renders);
    }
  );
  assert.equal(await run(null, parent), "3");
  assert.equal(await run(null, parent), "4");
});

test("SWR runs once for a stale burst, preserves user identity and cannot repopulate after purge", async () => {
  const advance = useClock();
  const { run, wait } = tiers();
  const gate = createGate();
  let renders = 0;
  const panel = cachedComponent(
    {
      name: "panel",
      scope: "user",
      life: { revalidate: 2, expire: 10 },
    },
    async () => {
      const id = ++renders;
      if (id === 2) await gate.promise;
      return `${getVerifiedScope()?.id} ${id}`;
    }
  );
  assert.equal(await run(alice, panel), `${alice.id} 1`);
  advance(2000);
  const burst = await Promise.all(
    Array.from({ length: 32 }, () => run(alice, panel))
  );
  assert.deepEqual([...new Set(burst)], [`${alice.id} 1`]);
  assert.equal(renders, 2);
  assert.equal(await run(bob, panel), `${bob.id} 3`);
  await invalidateScope("user", alice.id);
  gate.resolve();
  await wait.flush();
  assert.equal(await run(alice, panel), `${alice.id} 4`);
  assert.equal(await run(bob, panel), `${bob.id} 3`);
});

test("hard expiry propagates an origin failure instead of resurfacing private HTML", async () => {
  const advance = useClock();
  const { run } = tiers();
  let failed = false;
  const panel = cachedComponent({ name: "panel", scope: "user" }, () => {
    if (failed) throw Error("unavailable");
    return "before";
  });
  assert.equal(await run(alice, panel), "before");
  failed = true;
  advance(60_000);
  await assert.rejects(run(alice, panel), /unavailable/);
});

test("a live child, an unsupported key and a disabled component never write any tier", async () => {
  const { run, pop, r2, wait } = tiers();
  let n = 0;
  const live = cachedComponent(
    { name: "time", scope: "public", r2: true },
    () => {
      noStore();
      return String(++n);
    }
  );
  const disabled = cachedComponent(
    { name: "off", scope: "public", enabled: false },
    () => String(++n)
  );
  const dynamic = cachedComponent(
    { name: "dynamic", scope: "public" },
    (req: Request) => req.url + ++n
  );
  const req = new Request("https://example.test/");
  for (const fn of [live, disabled, () => dynamic(req)]) {
    await run(null, async () => {
      assert.notEqual(await fn(), await fn());
      assert.ok(isNoStore());
    });
  }
  await wait.flush();
  assert.equal(getDataCacheL1Stats().entries, 0);
  assert.equal(pop.stats.puts + r2.stats.puts, 0);
});

test("a private PPR stream shares the shell and caches each hole by verified user", async () => {
  const { run } = tiers();
  let shells = 0;
  let renders = 0;
  const shell = cachedComponent(
    { name: "shell", scope: "public" },
    () => `<main>${++shells}<!-- rmx:f:me --><!-- /rmx:f --></main>`
  );
  const me = cachedComponent(
    { name: "me", scope: "user" },
    () => `${getVerifiedScope()?.id} ${++renders}`
  );
  for (const user of [alice, bob, alice]) {
    const response = await run(user, () =>
      servePprHtml(new Request("https://example.test"), {
        // Do not forward the Request and AbortSignal as cache-key inputs.
        getShell: () => shell(),
        holes: [{ id: "me", resolve: () => me() }],
      })
    );
    assert.equal(response.headers.get("cache-control"), "private, no-store");
    const body = await response.text();
    assert.ok(body.includes(user.id));
    assert.ok(!body.includes(user === alice ? bob.id : alice.id));
  }
  assert.deepEqual([shells, renders], [1, 2]);
});

test("a private route binds the verified tenant and dynamic epoch while the page stays live", async () => {
  let epoch = "1";
  let pages = 0;
  let panels = 0;
  const chart = cachedComponent(
    { name: "chart", scope: "tenant" },
    () => `${getVerifiedScope()?.id}/${++panels}`
  );
  const app = createCloudflareRemixApp({
    resolveProps: () => ({}),
    resolveScopedEpoch: () => epoch,
    rules: [
      {
        name: "org",
        match: "/org",
        kind: "html",
        scope: "tenant",
        storage: "private",
        resolveScope: () => ({ id: "team" }),
      },
    ],
    htmlRouter: {
      fetch: async () => new Response(`${++pages}:${await chart()}`),
    },
  });
  const { ctx } = createWaitUntilCollector();
  const page = async () => {
    const response = await app.fetch(
      new Request("https://example.test/org"),
      {},
      ctx
    );
    assert.match(
      response.headers.get("cache-control") ?? "",
      /private.*no-store/
    );
    return response.text();
  };
  assert.equal(await page(), "1:team/1");
  assert.equal(await page(), "2:team/1");
  epoch = "2";
  assert.equal(await page(), "3:team/2");
});

test("public fills and live public fallbacks cannot copy an enclosing session", async () => {
  const { run } = tiers();
  const session = requestCache(() => getVerifiedScope()?.id ?? "anonymous");
  const shared = cachedLoader({ name: "catalog" }, async () => session());
  const skip = cachedComponent(
    { name: "skip", scope: "public", enabled: false },
    session
  );
  const zero = cachedComponent(
    { name: "zero", scope: "public", life: { revalidate: 0 } },
    session
  );
  const card = cachedComponent({ name: "card", scope: "public" }, shared);
  await run(alice, async () => {
    assert.equal(session(), alice.id);
    assert.equal(await shared(), "anonymous");
    assert.equal(await skip(), "anonymous");
    assert.equal(await zero(), "anonymous");
    assert.equal(await card(), "anonymous");
    assert.equal(session(), alice.id);
  });
  assert.equal(await run(bob, card), "anonymous");
});

test("a dynamic cached public resolver cannot persist verified session output", async () => {
  const { run, pop, r2, wait } = tiers();
  const who = requestCache(() => getVerifiedScope()?.id ?? "guest");
  let reads = 0;
  const load = cached(
    ["dynamic-who"],
    async () => `${who()}:${++reads}`,
    () => ({ revalidate: 60, scope: "public" as const })
  );
  await run(alice, async () => {
    assert.equal(await load(), `${alice.id}:1`);
  });
  await run(bob, async () => {
    assert.equal(await load(), `${bob.id}:2`);
  });
  await wait.flush();
  assert.equal(getDataCacheL1Stats().entries, 0);
  assert.equal(pop.stats.puts + r2.stats.puts, 0);

  assert.equal(await run(null, load), "guest:3");
  assert.equal(await run(null, load), "guest:3");
  await wait.flush();
  for (const [, response] of pop.entries) {
    assert.doesNotMatch(new TextDecoder().decode(response.body), /alice|bob/);
  }
});

test("a warm public dynamic entry cannot shadow a verified user's private variant", async () => {
  const { run, wait } = tiers();
  const who = requestCache(() => getVerifiedScope()?.id ?? "guest");
  let loads = 0;
  const load = cached(
    ["dynamic-scope"],
    async () => {
      loads += 1;
      return who();
    },
    (value) => ({
      revalidate: 60,
      scope: value === "guest" ? ("public" as const) : ("private" as const),
    })
  );
  assert.equal(await run(null, load), "guest");
  assert.equal(await run(null, load), "guest");
  assert.equal(loads, 1);

  assert.equal(await run(alice, load), alice.id);
  assert.equal(await run(alice, load), alice.id);
  assert.equal(loads, 2);
  assert.equal(await run(bob, load), bob.id);
  assert.equal(loads, 3);
  assert.equal(await run(null, load), "guest");
  assert.equal(loads, 3);
  await wait.flush();
});

test("a public loader with unsupported arguments or a disabled policy still renders anonymously", async () => {
  const { run, pop, r2 } = tiers();
  const who = requestCache(() => getVerifiedScope()?.id ?? "guest");
  const load = cachedLoader(
    { name: "from-request" },
    async (_request: Request) => who()
  );
  const disabled = cached(["off"], async () => who(), {
    revalidate: 60,
    enabled: false,
  });
  await run(alice, async () => {
    assert.equal(who(), alice.id);
    assert.equal(await load(new Request("https://example.test")), "guest");
    assert.equal(await disabled(), "guest");
    assert.equal(who(), alice.id);
    assert.ok(isNoStore());
  });
  assert.equal(pop.stats.matches + r2.stats.gets, 0);
});

test("a nested binding override cannot hide a request-only child from its cached parent", async () => {
  const { run, wait, pop, r2 } = tiers();
  let tokens = 0;
  const token = cachedComponent(
    { name: "csrf", scope: "private" },
    () => `csrf-${++tokens}`
  );
  const form = cachedComponent(
    { name: "form", scope: "public", r2: true },
    () => runWithCacheContext({ sharedCache: false }, token)
  );
  for (const user of [alice, bob]) {
    await run(user, async () => {
      assert.equal(await form(), user === alice ? "csrf-1" : "csrf-2");
      assert.ok(isNoStore());
    });
  }
  await wait.flush();
  assert.equal(
    pop.stats.puts + r2.stats.puts + getDataCacheL1Stats().entries,
    0
  );
});

test("a binding override within the same verified fill still permits a matching child", async () => {
  useClock();
  const { run } = tiers();
  let renders = 0;
  const count = cachedLoader(
    { name: "count", scope: "user" },
    async () => getVerifiedScope()?.id
  );
  const badge = cachedComponent(
    { name: "badge", scope: "user" },
    async () =>
      `${++renders}:${await runWithCacheContext({ r2: false }, count)}`
  );
  assert.equal(await run(alice, badge), `1:${alice.id}`);
  assert.equal(await run(alice, badge), `1:${alice.id}`);
  assert.equal(await run(bob, badge), `2:${bob.id}`);
});

test("nested bindings preserve the shortest lifetime without leaking a detached sibling's policy", async () => {
  const advance = useClock();
  const { run } = tiers();
  let reads = 0;
  const price = cachedComponent(
    { name: "price", scope: "public", life: { revalidate: 3, expire: 3 } },
    () => `price-${++reads}`
  );
  const page = cachedComponent(
    { name: "product", scope: "public", life: "hours" },
    async () => {
      runWithCacheContext({ isolated: true }, noStore);
      return runWithCacheContext({ r2: false }, () =>
        runWithCacheContext({}, price)
      );
    }
  );
  await run(null, async () => {
    assert.equal(await page(), "price-1");
    assert.equal(getEffectiveCacheLife()?.expire, 3);
    assert.equal(isNoStore(), false);
  });
  advance(3000);
  assert.equal(await run(null, page), "price-2");
});

test("rebinding or clearing a principal detaches request memos and prevents retention by the parent", async () => {
  const { run } = tiers();
  let parents = 0;
  const session = requestCache(() => getVerifiedScope()?.id ?? "guest");
  const child = cachedComponent({ name: "nested", scope: "user" }, session);
  const parent = cachedComponent(
    { name: "composite", scope: "user" },
    async () => {
      parents++;
      return Promise.all([
        child(),
        runWithCacheContext({ verifiedScope: bob }, child),
        runWithCacheContext({ verifiedScope: null }, child),
      ]).then((parts) => parts.join("/"));
    }
  );
  for (let i = 0; i < 2; i++) {
    await run(alice, async () => {
      assert.equal(session(), alice.id);
      assert.equal(await parent(), `${alice.id}/${bob.id}/guest`);
      assert.equal(session(), alice.id);
    });
  }
  assert.equal(parents, 2);
  assert.equal(await run(bob, child), bob.id);
});

test("a request-only dependency prevents a verified parent fill even when the child hits", async () => {
  const { run, wait, pop } = tiers();
  let renders = 0;
  let requests = 0;
  const token = cachedComponent({ name: "nonce", scope: "private" }, () =>
    String(++requests)
  );
  const parent = cachedComponent(
    { name: "form", scope: "user", l2: true },
    async () => `${++renders}:${await token()}`
  );
  await run(alice, async () => {
    assert.equal(await parent(), "1:1");
    assert.equal(await parent(), "2:1");
  });
  assert.equal(await run(alice, parent), "3:2");
  await wait.flush();
  assert.equal(pop.stats.puts, 0);
  assert.equal(getDataCacheL1Stats().entries, 0);
});

test("a cold isolate checks opted-in purge markers without ever persisting private payloads", async () => {
  const advance = useClock();
  const { run, pop, r2, wait } = tiers();
  let renders = 0;
  const panel = cachedComponent(
    { name: "orders", scope: "user", l2: true, tagManifest: true },
    () => `private-${++renders}`
  );
  assert.equal(await run(alice, panel), "private-1");
  assert.equal(await run(bob, panel), "private-2");
  await wait.flush();
  advance(1000);
  await run(alice, () => invalidateScope("user", alice.id));
  await wait.flush();
  assert.equal(pop.entries.size, 2);
  assert.ok(r2.store.size > 0);
  for (const key of r2.store.keys()) {
    assert.match(key, /^tags\//);
    assert.doesNotMatch(key, /alice|bob/);
  }
  resetTagManifest();
  resetDataCache();
  advance(1000);
  assert.equal(await run(bob, panel), "private-2");
  assert.equal(await run(alice, panel), "private-3");
  await wait.flush();
  assert.ok(r2.stats.gets > 0);
});

test("a signed edge tag retires every epoch of one user without evicting another", async () => {
  const { run, wait } = tiers();
  const secret = "test-only-scope-secret";
  const signed = (identity: VerifiedScopeIdentity) => ({
    ...identity,
    edgeTag: buildScopeEdgeTag("user", identity.id, secret),
  });
  const first = signed(alice);
  const second = { ...first, epoch: "rev-2" };
  const other = signed(bob);
  let renders = 0;
  const saved = cachedComponent(
    { name: "saved", scope: "user", l2: true },
    () => String(++renders)
  );
  for (const identity of [first, second, other]) await run(identity, saved);
  await wait.flush();
  resetDataCache();
  await revalidateTag(first.edgeTag, { mode: "purge" });
  assert.equal(await run(first, saved), "4");
  assert.equal(await run(second, saved), "5");
  assert.equal(await run(other, saved), "3");
  await wait.flush();
});

test("a public component discards a malformed R2 entry and does not extend its age on promotion", async () => {
  const advance = useClock();
  const { run, wait, pop, r2 } = tiers();
  let renders = 0;
  const heading = cachedComponent(
    { name: "title", scope: "public", r2: true },
    () => `title-${++renders}`
  );
  assert.equal(await run(null, heading), "title-1");
  await wait.flush();
  const stored = [...r2.store.values()][0]!;
  stored.bytes = new TextEncoder().encode(
    JSON.stringify({ at: Date.now(), value: ["bad"] })
  );
  resetDataCache();
  pop.clear();
  assert.equal(await run(null, heading), "title-2");
  await wait.flush();
  resetDataCache();
  pop.clear();
  advance(59_000);
  assert.equal(await run(null, heading), "title-2");
  await wait.flush();
  const entry = [...pop.entries.values()][0]!;
  assert.equal(
    new Headers(entry.headers).get("cache-control"),
    "public, max-age=1"
  );
  advance(1000);
  assert.equal(await run(null, heading), "title-3");
  await wait.flush();
  assert.equal(r2.stats.puts, 3);
});

for (const storage of ["private", "scoped-edge"] as const) {
  test(`${storage}: disabling the app keeps the authenticated user but bypasses value caches`, async () => {
    const { wait, pop, r2 } = tiers();
    let reads = 0;
    let renders = 0;
    const count = cachedLoader(
      { name: "count", scope: "user", l2: pop.cache },
      async () => ++reads
    );
    const heading = cachedComponent(
      { name: "heading", scope: "public", l2: pop.cache, r2: true },
      () => `${getVerifiedScope()?.id ?? "guest"}-${++renders}`
    );
    const app = createCloudflareRemixApp({
      enabled: false,
      getBucket: () => r2.bucket,
      resolveProps: () => ({}),
      rules: [
        {
          name: "saved",
          kind: "html",
          match: "/saved",
          scope: "user",
          storage,
          resolveScope: () => alice,
        },
      ],
      htmlRouter: {
        fetch: async () =>
          new Response(
            `${getVerifiedScope()?.id}:${await count()}:${await heading()}`
          ),
      },
    });
    for (let i = 1; i <= 2; i++) {
      const response = await app.fetch(
        new Request("https://example.test/saved"),
        {},
        wait.ctx
      );
      assert.equal(await response.text(), `${alice.id}:${i}:guest-${i}`);
      assert.equal(response.headers.get("cache-control"), "private, no-store");
    }
    await wait.flush();
    assert.equal(getDataCacheL1Stats().entries, 0);
    assert.equal(
      pop.stats.matches + pop.stats.puts + r2.stats.gets + r2.stats.puts,
      0
    );
  });
}

test("an authenticated HTML page with a separate API router stays on the UI route", async () => {
  const app = createCloudflareRemixApp({
    resolveProps: () => ({}),
    rules: [
      {
        name: "page",
        kind: "html",
        scope: "user",
        storage: "private",
        match: "/me",
        resolveScope: () => alice,
      },
      {
        name: "api",
        kind: "api",
        scope: "user",
        storage: "private",
        match: "/api/me",
        resolveScope: () => alice,
      },
      {
        name: "unsigned-page",
        kind: "html",
        scope: "user",
        storage: "scoped-edge",
        match: "/unsigned",
        resolveScope: () => ({ id: alice.id }),
      },
    ],
    htmlRouter: { fetch: () => new Response(`html:${getVerifiedScope()?.id}`) },
    frameRouter: { fetch: () => assert.fail("unexpected frame") },
    dataRouter: { fetch: () => new Response(`data:${getVerifiedScope()?.id}`) },
  });
  const { ctx } = createWaitUntilCollector();
  const visit = async (path: string) =>
    (
      await app.fetch(new Request(`https://example.test${path}`), {}, ctx)
    ).text();
  assert.equal(await visit("/me"), `html:${alice.id}`);
  assert.equal(await visit("/unsigned"), `html:${alice.id}`);
  assert.equal(await visit("/api/me"), `data:${alice.id}`);
});

test("disabled API requests bypass explicit fetch adapters and keep scoped credentials out of the handler", async () => {
  const { wait, pop, r2 } = tiers();
  let reads = 0;
  const app = createCloudflareRemixApp({
    enabled: false,
    resolveProps: () => ({}),
    rules: [
      {
        name: "me",
        kind: "api",
        match: "/me",
        scope: "user",
        storage: "scoped-edge",
        resolveScope: ({ request }) =>
          request.headers.get("cookie") === "sid=1" ? alice : null,
      },
    ],
    htmlRouter: { fetch: () => assert.fail("unexpected HTML") },
    dataRouter: {
      async fetch(req) {
        assert.equal(req.headers.get("cookie"), null);
        assert.equal(getVerifiedScope()?.id, alice.id);
        const result = await cachedFetchWithMeta(
          "https://api.example.test/products",
          {
            l2: pop.cache,
            storage: r2.bucket,
            life: "minutes",
            fetchImpl: async () => new Response(String(++reads)),
          }
        );
        assert.equal(result.cacheStatus, "BYPASS");
        return result.response;
      },
    },
  });
  for (let i = 1; i <= 2; i++) {
    const res = await app.fetch(
      new Request("https://example.test/me", { headers: { cookie: "sid=1" } }),
      {},
      wait.ctx
    );
    assert.equal(await res.text(), String(i));
    assert.equal(res.headers.get("cache-control"), "private, no-store");
  }
  await wait.flush();
  assert.equal(
    pop.stats.matches + pop.stats.puts + r2.stats.gets + r2.stats.puts,
    0
  );
});

test("an authenticated user without a usable epoch cannot seed legacy private data or route caches", async () => {
  const { run, pop, wait } = tiers();
  const middleware = remixCache({ sharedCache: pop.cache });
  const route = cache({ scope: "private", ttl: 60 });
  let pages = 0;
  let values = 0;
  const load = cached(["orders"], async () => ++values, {
    scope: "private",
    revalidate: 60,
  });
  const read = () =>
    run({ ...alice, epoch: "" }, async () => {
      const ctx = { request: new Request("https://example.test/account") };
      const res = await middleware(ctx, () =>
        route(ctx, () => new Response(String(++pages)))
      );
      const value = await load();
      await wait.flush();
      return [await res.text(), value];
    });
  assert.deepEqual(await read(), ["1", 1]);
  assert.deepEqual(await read(), ["2", 2]);
  assert.equal(pop.stats.puts, 0);
});

for (const storage of ["private", "scoped-cache-api", "scoped-r2"] as const) {
  test(`${storage}: SSR and browser frames share the verified component but never dispatch to EdgeCache`, async () => {
    const { r2 } = tiers();
    let epoch = "1";
    let renders = 0;
    let frames = 0;
    let checks = 0;
    const chart = cachedComponent(
      { name: "chart", scope: "tenant" },
      () =>
        `${getVerifiedScope()?.id}:${getVerifiedScope()?.epoch}:${++renders}`
    );
    const app = createCloudflareRemixApp({
      resolveProps: () => ({}),
      resolveScopedEpoch: () => epoch,
      getBucket: () => r2.bucket,
      rules: [
        {
          name: "chart",
          kind: "frame",
          match: "/frames/chart",
          scope: "tenant",
          storage,
          resolveScope: ({ request }) => {
            checks++;
            return request.headers.get("cookie") === "sid=1"
              ? { id: "org" }
              : null;
          },
        },
      ],
      htmlRouter: {
        async fetch(req): Promise<Response> {
          const resolver = app.createFrameResolver(req, { streamBody: false });
          const chart = await resolver("/frames/chart");
          assert.ok(typeof chart === "string");
          return new Response(`${isNoStore()}:${chart}`);
        },
      },
      frameRouter: {
        fetch: async () => new Response(`${++frames}/${await chart()}`),
      },
    });
    const { EdgeCache } = app.createEntrypoints(
      createMockWorkerEntrypointBase()
    );
    const runtime = createMockWorkersCacheRuntime({
      module: { default: app, EdgeCache },
      env: {},
    });
    const visit = async (path: string) => {
      const res = await runtime.fetch(
        new Request(`https://example.test${path}`, {
          headers: { cookie: "sid=1" },
        })
      );
      assert.match(res.headers.get("cache-control") ?? "", /private.*no-store/);
      return res.text();
    };
    assert.equal(await visit("/dashboard"), "true:1/org:1:1");
    assert.equal(await visit("/frames/chart"), "2/org:1:1");
    epoch = "2";
    assert.equal(await visit("/dashboard"), "true:3/org:2:2");
    assert.equal(await visit("/frames/chart"), "4/org:2:2");
    await runtime.flush();
    assert.equal(checks, 4);
    assert.equal(runtime.stats("EdgeCache").misses, 0);
    assert.equal(r2.stats.puts, 0);
  });
}

for (const enabled of [true, false]) {
  test(`in-place SSR frames honor the target, verify once and strip credentials (enabled: ${enabled})`, async () => {
    const checks: string[] = [];
    let renders = 0;
    const saved = cachedComponent(
      { name: "saved", scope: "user" },
      () => `${getVerifiedScope()?.id}:${++renders}`
    );
    const app = createCloudflareRemixApp({
      enabled,
      resolveProps: () => ({}),
      rules: [
        {
          name: "saved",
          kind: "frame",
          scope: "user",
          storage: "scoped-edge",
          edgeCache: false,
          match: "/frames/saved",
          resolveScope: ({ request }) => {
            checks.push(request.headers.get("x-remix-target") ?? "");
            return request.headers.get("cookie") === "sid=1" ? alice : null;
          },
        },
      ],
      htmlRouter: {
        async fetch(req): Promise<Response> {
          const resolve = app.createFrameResolver(req, { streamBody: false });
          const body = await resolve("/frames/saved", "items");
          assert.ok(isNoStore());
          return new Response(body);
        },
      },
      frameRouter: {
        async fetch(req) {
          assert.equal(req.headers.get("x-remix-target"), "items");
          assert.equal(req.headers.get("cookie"), null);
          assert.equal(req.headers.get("authorization"), null);
          return new Response(await saved());
        },
      },
    });
    const { EdgeCache } = app.createEntrypoints(
      createMockWorkerEntrypointBase()
    );
    const runtime = createMockWorkersCacheRuntime({
      module: { default: app, EdgeCache },
      env: {},
    });
    for (const path of ["/page", "/frames/saved"]) {
      const response = await runtime.fetch(
        new Request(`https://example.test${path}`, {
          headers: {
            cookie: "sid=1",
            authorization: "Bearer test",
            "x-remix-target": path === "/page" ? "parent" : "items",
          },
        })
      );
      assert.equal(
        await response.text(),
        `${alice.id}:${enabled || path === "/page" ? 1 : 2}`
      );
      assert.match(
        response.headers.get("cache-control") ?? "",
        /private.*no-store/
      );
    }
    await runtime.flush();
    assert.deepEqual(checks, ["items", "items"]);
    assert.equal(runtime.stats("EdgeCache").misses, 0);
  });
}

test("SSR frames reject a missing signed epoch without borrowing the enclosing principal", async () => {
  const { run, wait } = tiers();
  let renders = 0;
  let checks = 0;
  const saved = cachedComponent(
    { name: "saved", scope: "user" },
    () => `${getVerifiedScope()?.id ?? "guest"}:${++renders}`
  );
  const app = createCloudflareRemixApp({
    resolveProps: () => ({}),
    rules: [
      {
        name: "saved",
        kind: "frame",
        scope: "user",
        storage: "scoped-edge",
        match: "/frames/saved",
        resolveScope: () => {
          checks++;
          return { id: bob.id };
        },
      },
    ],
    htmlRouter: { fetch: async () => new Response(await saved()) },
  });
  const req = new Request("https://example.test/page");
  await run(alice, async () => {
    const resolve = app.createFrameResolver(req, {}, wait.ctx, {
      streamBody: false,
    });
    assert.equal(await resolve("/frames/saved"), "guest:1");
    assert.equal(await resolve("/frames/saved"), "guest:2");
    assert.equal(getVerifiedScope()?.id, alice.id);
    assert.ok(isNoStore());
  });
  assert.equal(checks, 2);
  assert.equal(getDataCacheL1Stats().entries, 0);
});

test("a custom frame classifier cannot reuse the page's verified session after rejection", async () => {
  const { run, wait } = tiers();
  const viewer = requestCache(() => getVerifiedScope()?.id ?? "guest");
  let checks = 0;
  const app = createCloudflareRemixApp({
    resolveProps: () => ({}),
    rules: [],
    htmlRouter: { fetch: () => new Response(viewer()) },
  });
  const resolve = app.createFrameResolver(
    new Request("https://example.test/page"),
    {},
    wait.ctx,
    {
      streamBody: false,
      classifyFrame: () => ({ scope: "user" }),
      resolveAuth: () => {
        checks++;
        return null;
      },
    }
  );
  await run(alice, async () => {
    assert.equal(viewer(), alice.id);
    assert.deepEqual(
      await Promise.all([resolve("/saved"), resolve("/orders")]),
      ["guest", "guest"]
    );
    assert.equal(viewer(), alice.id);
    assert.ok(isNoStore());
  });
  assert.equal(checks, 1);
});

for (const mode of ["local", "edge-off", "disabled"] as const) {
  test(`${mode}: a custom frame keeps its own verified tenant and channel without a cached call`, async () => {
    const { run, wait } = tiers();
    let renders = 0;
    const chart = cachedComponent({ name: "report", scope: "tenant" }, () => {
      const identity = getVerifiedScope();
      return `${identity?.id}/${identity?.channel}/${identity?.epoch}:${++renders}`;
    });
    const app = createCloudflareRemixApp({
      enabled: mode !== "disabled",
      edgeCache: mode !== "edge-off",
      resolveProps: () => ({}),
      rules: [],
      htmlRouter: {
        fetch: async (request) => {
          assert.equal(request.headers.get("cookie"), null);
          assert.equal(request.headers.get("authorization"), null);
          return new Response(await chart());
        },
      },
    });
    const ctx =
      mode === "local"
        ? wait.ctx
        : {
            ...wait.ctx,
            exports: { EdgeCache: () => assert.fail("unexpected loopback") },
          };
    const resolve = app.createFrameResolver(
      new Request("https://example.test/page", {
        headers: { cookie: "sid=1", authorization: "Bearer page" },
      }),
      {},
      ctx,
      {
        streamBody: false,
        classifyFrame: () => ({
          scope: "tenant",
          id: "org",
          channel: "reports",
          epoch: "old",
        }),
      }
    );
    await run(alice, async () => {
      setActiveScopeEpoch("org", "new", "reports");
      assert.equal(await resolve("/reports"), "org/reports/new:1");
      assert.equal(
        await resolve("/reports"),
        `org/reports/new:${mode === "disabled" ? 2 : 1}`
      );
      assert.equal(getVerifiedScope()?.id, alice.id);
      assert.ok(isNoStore());
    });
  });
}

test("SSR frames respect the gateway's early responses and internal snapshot guard before authentication", async () => {
  const { run, wait } = tiers();
  const app = createCloudflareRemixApp({
    resolveProps: () => ({}),
    earlyResponse: (req) =>
      new URL(req.url).pathname === "/frames/closed"
        ? new Response("closed", { status: 403 })
        : null,
    rules: [
      {
        name: "closed",
        kind: "frame",
        scope: "user",
        storage: "private",
        match: "/frames/closed",
        resolveScope: () =>
          assert.fail("early response must precede authentication"),
      },
    ],
    htmlRouter: { fetch: () => assert.fail("unexpected fallback") },
  });
  const resolve = app.createFrameResolver(
    new Request("https://example.test/page"),
    {},
    wait.ctx,
    { streamBody: false }
  );
  await run(null, async () => {
    assert.equal(await resolve("/frames/closed"), "closed");
    assert.ok(isNoStore());
  });
  await run(null, async () => {
    assert.equal(await resolve("/__prerender/shell.html"), "Not Found");
    assert.ok(isNoStore());
  });
});

for (const storage of ["scoped-edge", "private"] as const) {
  test(`${storage}: an action rotates user and tenant frames independently before rendering`, async () => {
    const { run, wait } = tiers();
    const app = createCloudflareRemixApp({
      resolveProps: () => ({}),
      rules: (["tenant", "user"] as const).map((scope) => ({
        name: scope,
        kind: "frame",
        scope,
        storage,
        match: `/frames/${scope}`,
        resolveScope: () => ({ id: "shared-id", epoch: "old" }),
      })),
      htmlRouter: { fetch: () => new Response(getVerifiedScope()?.epoch) },
    });
    const req = new Request("https://example.test/save", { method: "POST" });
    await run(null, async () => {
      const resolve = app.createFrameResolver(req, {}, wait.ctx, {
        streamBody: false,
      });
      const both = () =>
        Promise.all([resolve("/frames/user"), resolve("/frames/tenant")]);
      assert.deepEqual(await both(), ["old", "old"]);
      setActiveScopeEpoch("shared-id", "org-2", "*");
      assert.deepEqual(await both(), ["old", "org-2"]);
      setActiveUserEpoch("shared-id", "user-3");
      assert.deepEqual(await both(), ["user-3", "org-2"]);
    });
  });
}

for (const scope of ["user", "tenant"] as const) {
  test(`${scope}: a rotated frame skips a lagging epoch lookup only for the current request`, async () => {
    const { run, wait } = tiers();
    let reads = 0;
    let renders = 0;
    const panel = cachedComponent(
      { name: "revision", scope },
      () => `${getVerifiedScope()?.epoch}:${++renders}`
    );
    const app = createCloudflareRemixApp({
      resolveProps: () => ({}),
      rules: [
        {
          name: "revision",
          kind: "frame",
          match: "/revision",
          storage: "private",
          scope,
          resolveScope: () => ({ id: "same", epoch: "claim" }),
        },
      ],
      resolveScopedEpoch: async () => {
        reads++;
        return "remote";
      },
      htmlRouter: { fetch: async () => new Response(await panel()) },
    });
    const resolve = app.createFrameResolver(
      new Request("https://example.test/update", { method: "POST" }),
      {},
      wait.ctx,
      { streamBody: false }
    );
    await run(null, async () => {
      assert.equal(await resolve("/revision"), "remote:1");
      if (scope === "user") setActiveUserEpoch("same", "local");
      else setActiveScopeEpoch("same", "local", "*");
      assert.equal(await resolve("/revision"), "local:2");
      assert.equal(await resolve("/revision"), "local:2");
      assert.equal(reads, 1);
    });
    assert.equal(await run(null, () => resolve("/revision")), "remote:1");
    assert.equal(reads, 2);
  });
}

for (const storage of [
  "private",
  "scoped-cache-api",
  "scoped-r2",
  "scoped-edge",
] as const) {
  test(`${storage}: a secret-bound purge invalidates both values and leaves other users warm`, async () => {
    const advance = useClock();
    const { wait, r2 } = tiers();
    let pages = 0;
    let reads = 0;
    let renders = 0;
    const load = cachedLoader(
      { name: "orders", scope: "user" },
      async () => ++reads
    );
    const panel = cachedComponent(
      { name: "orders", scope: "user" },
      async () => `${getVerifiedScope()?.id}/${++renders}/${await load()}`
    );
    const app = createCloudflareRemixApp({
      edgeCache: false,
      getBucket: () => r2.bucket,
      resolveProps: () => ({}),
      ruleOptions: { scopeHashSecret: "scoped-component-secret-32-chars!" },
      rules: [
        {
          name: "orders",
          match: "/orders",
          kind: "html",
          scope: "user",
          storage,
          resolveScope: ({ request }) =>
            request.headers.get("cookie") === "sid=a" ? alice : bob,
        },
      ],
      htmlRouter: {
        fetch: async () => new Response(`${++pages}:${await panel()}`),
      },
    });
    const read = async (sid: string) => {
      const response = await app.fetch(
        new Request("https://example.test/orders", {
          headers: { cookie: `sid=${sid}` },
        }),
        {},
        wait.ctx
      );
      assert.match(
        response.headers.get("cache-control") ?? "",
        /private.*no-store/
      );
      assert.equal(response.headers.get("cache-tag"), null);
      assert.equal(response.headers.get("cdn-cache-control"), null);
      return response.text();
    };
    assert.equal(await read("a"), `1:${alice.id}/1/1`);
    assert.equal(await read("b"), `2:${bob.id}/2/2`);
    assert.equal(await read("a"), `3:${alice.id}/1/1`);
    advance(1000);
    await app.rules.invalidateScope("user", alice.id, {});
    assert.equal(await read("a"), `4:${alice.id}/3/3`);
    assert.equal(await read("b"), `5:${bob.id}/2/2`);
    await wait.flush();
    assert.equal(r2.stats.puts, 0);
  });
}

test("strict epoch mode can authenticate a live frame without caching an unsigned epoch", async () => {
  let calls = 0;
  const badge = cachedComponent(
    { name: "me", scope: "user" },
    () => `${getVerifiedScope()?.id}:${++calls}`
  );
  const app = createCloudflareRemixApp({
    resolveProps: () => ({}),
    rules: [
      {
        name: "me",
        match: "/me",
        kind: "frame",
        storage: "private",
        scope: "user",
        requireVerifiedEpoch: true,
        resolveScope: () => ({ id: alice.id }),
      },
    ],
    htmlRouter: {
      fetch: async () =>
        new Response(await badge(), {
          headers: {
            "cache-control": "private, max-age=3600",
            "cdn-cache-control": "public",
          },
        }),
    },
  });
  const { ctx } = createWaitUntilCollector();
  for (let i = 1; i <= 2; i++) {
    const response = await app.fetch(
      new Request("https://example.test/me"),
      {},
      ctx
    );
    assert.equal(await response.text(), `${alice.id}:${i}`);
    assert.equal(response.headers.get("cache-control"), "private, no-store");
    assert.equal(response.headers.get("cdn-cache-control"), null);
  }
  assert.equal(getDataCacheL1Stats().entries, 0);
});

test("concurrent calls share a fill only inside a request; another request can finish independently", async () => {
  const { run } = tiers();
  const gate = createGate();
  const started = createGate();
  let calls = 0;
  const read = cachedComponent({ name: "cart", scope: "user" }, async () => {
    const id = ++calls;
    if (id === 1) {
      started.resolve();
      await gate.promise;
    }
    return String(id);
  });
  const first = run(alice, () =>
    Promise.all(Array.from({ length: 64 }, () => read()))
  );
  await started.promise;
  assert.equal(await run(alice, read), "2");
  gate.resolve();
  assert.deepEqual(await first, Array(64).fill("1"));
  assert.equal(calls, 2);
});

test("a failed stale refresh cannot extend the deadline or interfere with a later retry", async () => {
  const advance = useClock();
  const { run, wait } = tiers();
  let n = 0;
  const read = cachedComponent(
    { name: "cart", scope: "user", life: { revalidate: 1, expire: 3 } },
    () => {
      if (++n === 2) throw Error("refresh failed");
      return String(n);
    }
  );
  assert.equal(await run(alice, read), "1");
  advance(1000);
  assert.equal(await run(alice, read), "1");
  await wait.flush();
  advance(2000);
  assert.equal(await run(alice, read), "3");
  assert.equal(await run(alice, read), "3");
});

test("a malformed cached element is replaced, and a non-string renderer cannot seed a hit", async () => {
  const { run, wait, pop } = tiers();
  let renders = 0;
  const card = cachedComponent(
    { name: "item", scope: "public", l1: false },
    () => String(++renders)
  );
  assert.equal(await run(null, card), "1");
  await wait.flush();
  const entry = [...pop.entries.values()][0]!;
  entry.body = new TextEncoder().encode(
    JSON.stringify({ at: Date.now(), value: { html: "wrong" } })
  );
  assert.equal(await run(null, card), "2");
  const invalid = cachedComponent(
    { name: "broken", scope: "public" },
    // @ts-expect-error A JavaScript caller can still return a Response.
    () => new Response("not HTML")
  );
  await assert.rejects(run(null, invalid), /rendered HTML/);
  await wait.flush();
  assert.equal(pop.stats.puts, 2);
  assert.equal(getDataCacheL1Stats().entries, 0);
});

test("a failed Cache API and oversized private item both fall back to live rendering", async () => {
  const { run, wait, r2 } = tiers();
  const pop = createMockCacheApi({ failMatch: true, failPut: true });
  let renders = 0;
  const panel = cachedComponent(
    {
      name: "report",
      scope: "user",
      l2: pop.cache,
      maxL1ItemBytes: 512,
    },
    () => "x".repeat(2048) + ++renders
  );
  assert.notEqual(await run(alice, panel), await run(alice, panel));
  await wait.flush();
  assert.deepEqual(pop.stats, { matches: 2, puts: 2, deletes: 0 });
  assert.equal(getDataCacheL1Stats().entries, 0);
  assert.equal(r2.stats.gets + r2.stats.puts, 0);
});

test("PPR cannot inherit shell validators or CDN directives through custom headers, including HEAD", async () => {
  let holes = 0;
  for (const method of ["HEAD", "GET"]) {
    const response = await servePprHtml(
      new Request("https://example.test", { method }),
      {
        getShell: () =>
          new Response("<main/>", {
            headers: {
              "cache-tag": "public-shell",
              "last-modified": new Date().toUTCString(),
            },
          }),
        headers: {
          "cdn-cache-control": "public",
          "cloudflare-cdn-cache-control": "public",
          etag: '"v1"',
          "content-length": "7",
          age: "17",
        },
        holes: [{ id: "me", resolve: () => String(++holes) }],
      }
    );
    assert.equal(response.headers.get("cache-control"), "private, no-store");
    for (const name of [
      "cdn-cache-control",
      "cloudflare-cdn-cache-control",
      "cache-tag",
      "etag",
      "content-length",
      "age",
      "last-modified",
    ])
      assert.equal(response.headers.get(name), null);
    if (method === "HEAD") assert.equal(response.body, null);
    else assert.match(await response.text(), /<template id="me">1/);
  }
  assert.equal(holes, 1);
});
