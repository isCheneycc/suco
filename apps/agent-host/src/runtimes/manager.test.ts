import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { randomUUID, createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { makeTempDir } from "../temp.ts";
import { RuntimeStore, launchAt } from "./store.ts";
import { ProviderRuntimeManager } from "./manager.ts";
import type { ProviderRuntimeSpec, RuntimeTransaction } from "./contract.ts";
import { NpmPackageDriver, ArchiveManifestDriver } from "./drivers.ts";
import { unpack } from "./archive.ts";

function fixture(t: TestContext) {
  const root = makeTempDir("suco-managed-runtime-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  let version = "1.0.0";
  let probe: string | undefined;
  const spec: ProviderRuntimeSpec = {
    provider: "sample",
    systemBinaryNames: ["sample"],
    minimumVersion: "1.0.0",
    distribution: {
      async checkLatest() {
        return {
          version,
          sha512: createHash("sha512").update(version).digest("hex"),
          url: "",
          entry: { path: "cli", kind: "native" },
        };
      },
      async stage(info, dir) {
        writeFileSync(join(dir, "cli"), info.version);
        return info.entry;
      },
    },
    async probeVersion(launch) {
      return probe ?? readFileSync(launch.command, "utf8");
    },
  };
  const manager = new ProviderRuntimeManager(
    [spec],
    root,
    async () => root,
    () => {},
  );
  const store = new RuntimeStore(join(root, "runtimes/sample"));
  const run = (next: string, options: Partial<RuntimeTransaction> = {}) => {
    version = next;
    return manager.runUpdate("sample", {
      action: "install",
      signal: new AbortController().signal,
      currentVersion: null,
      progress: () => {},
      drain: async () => {},
      authorize: () => {},
      activate: () => {},
      ...options,
    });
  };
  return {
    root,
    store,
    run,
    manager,
    setProbe: (value?: string) => {
      probe = value;
    },
  };
}

test("system and custom resolve only their own CLI even with a managed release installed", async (t) => {
  const { root, run, manager } = fixture(t);
  await run("1.0.0");
  assert.equal(await manager.resolve("sample", { mode: "system" }), null);
  const system = join(root, "sample");
  const custom = join(root, "custom", "sample");
  mkdirSync(join(root, "custom"));
  for (const file of [system, custom]) writeFileSync(file, "", { mode: 0o700 });
  const fromPath = await manager.resolve("sample", { mode: "system" });
  assert.equal(fromPath?.source, "system");
  assert.equal(fromPath?.command, system);
  const fromFile = await manager.resolve("sample", { mode: "custom", path: custom });
  assert.equal(fromFile?.source, "custom");
  assert.equal(fromFile?.command, custom);
});

test("verify before drain, rollback, no downgrade, leases and persistence", async (t) => {
  const { store, run, setProbe, manager } = fixture(t);
  await run("1.0.0");
  const launch = await manager.resolve("sample", { mode: "managed" });
  assert.ok(launch);
  const release = manager.lease("sample", launch);
  const second = manager.lease("sample", launch);
  release();
  release();
  await run("1.1.0");
  await run("1.2.0");
  assert.equal(readFileSync(launch.command, "utf8"), "1.0.0");
  second();
  await run("1.0.0");
  assert.equal(existsSync(launch.command), false);
  assert.equal(store.read("active")?.version, "1.2.0");
  await run("", { action: "rollback" });
  assert.equal(store.read("active")?.version, "1.1.0");
  setProbe("0.1.0");
  await assert.rejects(run("1.3.0", { drain: async () => assert.fail("premature drain") }), /CLI version/);
  setProbe();
  await assert.rejects(
    run("1.3.0", {
      activate: () => {
        throw new Error("settings failed");
      },
    }),
    /settings failed/,
  );
  assert.equal(store.read("active")?.version, "1.1.0");
  assert.equal(store.read("previous")?.version, "1.2.0");
});

test("cancel, revoke or start a turn before publication and keep the working release", async (t) => {
  const { run, store } = fixture(t);
  await run("1.0.0");
  const abort = new AbortController();
  await assert.rejects(run("1.1.0", { signal: abort.signal, drain: async () => abort.abort() }), {
    name: "AbortError",
  });
  let allowed = true;
  await assert.rejects(
    run("1.1.0", {
      authorize: () => {
        if (!allowed) throw new Error("revoked");
      },
      drain: async () => {
        allowed = false;
      },
    }),
    /revoked/,
  );
  await assert.rejects(
    run("1.1.0", {
      drain: async () => {
        throw new Error("active turn");
      },
    }),
    /active turn/,
  );
  assert.equal(store.read("active")?.version, "1.0.0");
  const first = run("1.1.0");
  await assert.rejects(run("1.1.0"), /busy/);
  await first;
});

test("recover only stages belonging to dead processes after SIGKILL", async (t) => {
  const { store } = fixture(t);
  const stage = (pid: number) => join(store.root, "staging", pid + "-" + randomUUID());
  const dead = stage(2147483647),
    live = stage(process.pid);
  for (const dir of [dead, live]) mkdirSync(dir, { recursive: true });
  await store.recover();
  assert.ok(existsSync(live));
  assert.ok(!existsSync(dead));
});

function tar(path: string, type = "0") {
  const header = Buffer.alloc(512);
  header.write(path);
  header.write("0000755", 100);
  header.write("00000000000", 124);
  header.fill(32, 148, 156);
  header.write(type, 156);
  header.write(
    header
      .reduce((sum, b) => sum + b, 0)
      .toString(8)
      .padStart(6, "0") + "\0 ",
    148,
  );
  return header;
}
test("preflight rejects traversal, absolute paths, links and devices before writing any entry", async (t) => {
  const { root } = fixture(t);
  const file = join(root, "test.gz");
  for (const header of [tar("../bad"), tar("/bad"), tar("link", "2"), tar("hard", "1"), tar("dev", "3")]) {
    writeFileSync(file, gzipSync(Buffer.concat([tar("good"), header, Buffer.alloc(1024)])));
    await assert.rejects(unpack(file, root, new AbortController().signal), /Unsafe tar/);
    assert.ok(!existsSync(join(root, "good")));
  }
});

test("npm JS uses the embedded Node, rejects wrong SRI and disallows URL substitution", async (t) => {
  const { root } = fixture(t);
  const driver = new NpmPackageDriver("sample", { kind: "node", path: "package/start.js" });
  const bytes = gzipSync(Buffer.concat([tar("package/start.js"), Buffer.alloc(1024)]));
  const url = "https://registry.npmjs.org/sample/-/sample-1.0.0.tgz";
  const signal = new AbortController().signal;
  t.mock.method(globalThis, "fetch", async (input: string) =>
    input === url
      ? new Response(bytes)
      : Response.json({
          version: "1.0.0",
          name: "sample",
          dist: { tarball: url, integrity: "sha512-" + createHash("sha512").update(bytes).digest("base64") },
        }),
  );
  const info = await driver.checkLatest(signal);
  const ctx = { signal, progress: () => {} };
  await assert.rejects(driver.stage({ ...info, url: "https://other.invalid/sample" }, root, ctx), /Unexpected/);
  const bad = join(root, "bad");
  mkdirSync(bad);
  await assert.rejects(driver.stage({ ...info, sha512: "0".repeat(128) }, bad, ctx), /SHA-512/);
  const launch = launchAt(root, await driver.stage(info, root, ctx), "1.0.0");
  assert.equal(launch.command, process.execPath);
  assert.deepEqual(launch.argsPrefix, [join(root, "package/start.js")]);
  assert.ok(existsSync(launch.displayPath));
  const manifest = new ArchiveManifestDriver(
    "https://sample.invalid/latest",
    /^https:\/\/sample\.invalid\/(.+)$/,
    info.entry,
  );
  assert.equal(manifest.allowed("https://sample.invalid.evil/1.0.0", "1.0.0"), false);
});

test("restart after interrupted publication never pairs a version with itself as rollback", async (t) => {
  const { store, run } = fixture(t);
  await run("1.0.0");
  await run("1.1.0");
  // Simulate a kill after preparing the next pointer but before publishing it.
  const stage = join(store.root, "staging", "2147483647-" + randomUUID());
  mkdirSync(stage, { recursive: true });
  const oldActive = readFileSync(join(store.root, "active.json"), "utf8");
  writeFileSync(join(stage, "next.json"), JSON.stringify({ active: "1.2.0", previous: "1.1.0" }));
  // A stale secondary pointer must never override the committed pair.
  writeFileSync(join(store.root, "previous.json"), oldActive);
  const restarted = new RuntimeStore(store.root);
  await restarted.recover();
  assert.equal(restarted.read("active")?.version, "1.1.0");
  assert.equal(restarted.read("previous")?.version, "1.0.0");
  await run("", { action: "rollback" });
  assert.equal(restarted.read("active")?.version, "1.0.0");
  assert.equal(restarted.read("previous")?.version, "1.1.0");
});
