import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  cp,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { test } from "vite-plus/test";

import manifest from "../package.json" with { type: "json" };

// A workspace symlink can hide missing files, undeclared peers, and raw TS
// entrypoints. Install the actual tarball off-tree, with network access off.
test(
  "packed exports work with and without Remix and deliver real Remix routes in workerd",
  { timeout: 60_000 },
  async () => {
    const cwd = await mkdtemp(join(tmpdir(), "remix-cache-consumer-"));
    const run = (file: string, args: string[]) =>
      execFileSync(file, args, { cwd, stdio: "inherit" });
    try {
      const tarball = join(cwd, "cache.tgz");
      execFileSync("pnpm", ["pack", "--silent", "--out", tarball], {
        stdio: "inherit",
      });
      await writeFile(
        join(cwd, "package.json"),
        JSON.stringify({
          private: true,
          type: "module",
          dependencies: { [manifest.name]: "file:cache.tgz" },
        })
      );
      run("pnpm", [
        "install",
        "--offline",
        "--no-frozen-lockfile",
        "--ignore-scripts",
      ]);
      const packed = JSON.parse(
        await readFile(
          join(cwd, "node_modules", manifest.name, "package.json"),
          "utf8"
        )
      );
      assert.equal(packed.name, manifest.name);
      assert.equal(packed.main, packed.exports["."]);
      assert.equal(packed.types, "./dist/index.d.ts");
      assert.deepEqual(packed.dependencies ?? {}, {});
      assert.deepEqual(
        packed.exports,
        Object.fromEntries(
          Object.entries(manifest.exports).map(([key, file]) => [
            key,
            file.replace("./src/", "./dist/").replace(/\.ts$/, ".js"),
          ])
        )
      );
      const imports = Object.keys(packed.exports)
        .filter((key) => key !== "./navigation")
        .map((key) => `import "${manifest.name}${key.slice(1)}";`)
        .join("\n");
      await writeFile(
        join(cwd, "consumer.ts"),
        `${imports}
    import { remixCache, runWithCacheContext, getCollectedTags } from "remix-cloudflare-cache";
    import { cachedComponent, cachedLoader } from "remix-cloudflare-cache/data";
    import { cachedFetch } from "remix-cloudflare-cache/fetch";
    const load = cachedLoader({ name: "sku", tags: ["stock"] }, async () => 42);
    const n: number = await runWithCacheContext({}, async () => {
      const result = await load();
      if (!getCollectedTags().includes("stock")) throw Error("split context");
      return result;
    });
    const response: Response = await cachedFetch("https://api.test/", {
      fetchImpl: async () => Response.json(n),
    });
    if (await response.json() !== 42) throw Error("wrong result");
    const card = cachedComponent({ name: "card", scope: "public" }, () => "<b>42</b>");
    if (await card() !== "<b>42</b>") throw Error("component requires Remix");
    // @ts-expect-error Personalized HTML cannot opt into R2.
    if (false) cachedComponent({ name: "me", scope: "user", r2: true }, () => "");
    // @ts-expect-error A component must declare who may share it.
    if (false) cachedComponent({ name: "implicit" }, () => "");
    const middleware = remixCache({});
    // @ts-expect-error A missing optional peer must not erase type checking.
    if (false) middleware(42, null);
    `
      );
      run("tsc", [
        "--noEmit",
        "--strict",
        "--module",
        "NodeNext",
        "--target",
        "ES2023",
        "--lib",
        "ES2023,DOM,DOM.Iterable",
        "consumer.ts",
      ]);
      run(process.execPath, ["consumer.ts"]);
      // Copy the published examples out of node_modules, the same way an app would.
      const modules = join(cwd, "node_modules");
      await cp(
        join(modules, manifest.name, "examples"),
        join(cwd, "examples"),
        {
          recursive: true,
        }
      );
      const examples = (await readdir(join(cwd, "examples"))).filter((file) =>
        file.endsWith(".ts")
      );
      assert.ok(examples.length);
      await symlink(
        resolve("node_modules/@types"),
        join(modules, "@types"),
        "dir"
      );
      const remixExample = "15-component-cache.ts";
      run("tsc", [
        "--noEmit",
        "--strict",
        "--module",
        "NodeNext",
        "--target",
        "ES2023",
        "--lib",
        "ES2023,DOM,DOM.Iterable",
        "--types",
        "node",
        ...examples
          .filter((file) => file !== remixExample)
          .map((file) => `examples/${file}`),
      ]);
      // Exercise the only entrypoint requiring Remix with the project's real peer.
      await symlink(
        resolve("node_modules/remix"),
        join(modules, "remix"),
        "dir"
      );
      await writeFile(
        join(cwd, "router.ts"),
        `
    import { createRouter } from "remix/router";
    import { remixCache } from "remix-cloudflare-cache";
    import { resolveNavigationHref } from "remix-cloudflare-cache/navigation";
    const router = createRouter({ middleware: [remixCache({})] });
    router.get("/home", ({ cache }) => {
      cache.tag("home");
      return new Response("hello");
    });
    const path = resolveNavigationHref("/home");
    const response = await router.fetch(new Request("https://example.test" + path));
    if (await response.text() !== "hello") throw Error("middleware not connected");
  `
      );
      run("tsc", [
        "--noEmit",
        "--strict",
        "--skipLibCheck",
        "--module",
        "NodeNext",
        "--target",
        "ES2023",
        "--types",
        "node",
        "router.ts",
        `examples/${remixExample}`,
      ]);
      run(process.execPath, ["router.ts"]);
      run(process.execPath, [`examples/${remixExample}`]);

      // Keep the Worker's entire module graph in the consumer. Only the build
      // and emulation tools come from this checkout, never the cache package.
      for (const tool of ["vite-plus", "miniflare"]) {
        await symlink(
          resolve("node_modules", tool),
          join(modules, tool),
          "dir"
        );
      }
      await cp(resolve("test/fixtures/delivery"), join(cwd, "delivery"), {
        recursive: true,
      });
      run(process.execPath, ["delivery/verify.mjs"]);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  }
);
