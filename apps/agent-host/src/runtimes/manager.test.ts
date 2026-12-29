import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { randomUUID, createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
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

test("observe returns empty when missing, reuses single-pass probeSystem, throws on errors, and tracks fileIdentity across replacements", async (t) => {
  const root = realpathSync(makeTempDir("suco-observe-runtime-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  let probeVersionCalls = 0;
  let probeSystemCalls = 0;
  let systemResult: { executable: string; version: string } | null = null;
  let forcedVersion: string | undefined;
  const spec: ProviderRuntimeSpec = {
    provider: "sample",
    systemBinaryNames: ["sample"],
    minimumVersion: "1.0.0",
    distribution: null,
    async probeSystem() {
      probeSystemCalls++;
      return systemResult;
    },
    async probeVersion(launch) {
      probeVersionCalls++;
      if (forcedVersion !== undefined) return forcedVersion;
      return readFileSync(launch.command, "utf8").trim();
    },
  };
  const manager = new ProviderRuntimeManager(
    [spec],
    root,
    async () => root,
    () => {},
  );

  // Missing system binary returns all-null observation without throwing.
  assert.deepEqual(await manager.observe("sample", { mode: "system" }), {
    launch: null,
    version: null,
    fileIdentity: null,
    resolvedPath: null,
  });
  assert.equal(probeSystemCalls, 1);
  assert.equal(probeVersionCalls, 0);

  // System mode with probeSystem reuses the single probe pass (never calls probeVersion).
  const binA = join(root, "real-a");
  const binB = join(root, "real-b");
  const link = join(root, "sample");
  writeFileSync(binA, "1.2.0\n", { mode: 0o755 });
  writeFileSync(binB, "1.2.0\n", { mode: 0o755 });
  symlinkSync(binA, link);
  systemResult = { executable: link, version: "1.2.0" };

  const obs1 = await manager.observe("sample", { mode: "system" });
  assert.equal(probeSystemCalls, 2);
  assert.equal(probeVersionCalls, 0);
  assert.equal(obs1.launch?.command, link);
  assert.equal(obs1.launch?.source, "system");
  assert.equal(obs1.version, "1.2.0");
  assert.equal(obs1.resolvedPath, binA);
  assert.ok(obs1.fileIdentity);

  // Stable file produces identical fileIdentity.
  const obs1Repeat = await manager.observe("sample", { mode: "system" });
  assert.equal(obs1Repeat.fileIdentity, obs1.fileIdentity);
  assert.equal(obs1Repeat.resolvedPath, obs1.resolvedPath);

  // Symlink retargeted to another binary of the same version changes resolvedPath and fileIdentity.
  rmSync(link);
  symlinkSync(binB, link);
  const obs2 = await manager.observe("sample", { mode: "system" });
  assert.equal(obs2.version, "1.2.0");
  assert.equal(obs2.resolvedPath, binB);
  assert.notEqual(obs2.fileIdentity, obs1.fileIdentity);

  // Same-path atomic rename with same version changes fileIdentity.
  const custom = join(root, "custom", "sample");
  mkdirSync(join(root, "custom"));
  writeFileSync(custom, "1.2.0\n", { mode: 0o755 });
  const customObs1 = await manager.observe("sample", { mode: "custom", path: custom });
  assert.equal(probeVersionCalls, 1);
  assert.equal(customObs1.version, "1.2.0");
  assert.equal(customObs1.resolvedPath, custom);
  assert.ok(customObs1.fileIdentity);

  const replacement = join(root, "custom", "sample.tmp");
  writeFileSync(replacement, "1.2.0\n", { mode: 0o755 });
  renameSync(replacement, custom);
  const customObs2 = await manager.observe("sample", { mode: "custom", path: custom });
  assert.equal(customObs2.version, "1.2.0");
  assert.notEqual(customObs2.fileIdentity, customObs1.fileIdentity);

  // Same-path in-place overwrite with same version (different content/mtime/size) changes fileIdentity.
  writeFileSync(custom, "1.2.0  \n", { mode: 0o755 });
  const customObs3 = await manager.observe("sample", { mode: "custom", path: custom });
  assert.equal(customObs3.version, "1.2.0");
  assert.notEqual(customObs3.fileIdentity, customObs2.fileIdentity);

  // Empty version or invalid custom path throws.
  forcedVersion = "   ";
  await assert.rejects(manager.observe("sample", { mode: "custom", path: custom }), /empty version/i);
  forcedVersion = undefined;
  await assert.rejects(manager.observe("sample", { mode: "custom", path: join(root, "missing", "sample") }));
  await assert.rejects(manager.observe("sample", { mode: "managed" }), /Managed runtime unavailable/);
});

test("isCurrent verifies file identity synchronously, returns false on missing/replaced files without throwing, and allows virtual launches", async (t) => {
  const root = realpathSync(makeTempDir("suco-is-current-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const binA = join(root, "real-a");
  const binB = join(root, "real-b");
  const link = join(root, "sample");
  writeFileSync(binA, "1.2.0\n", { mode: 0o755 });
  writeFileSync(binB, "1.2.0\n", { mode: 0o755 });
  symlinkSync(binA, link);
  const spec: ProviderRuntimeSpec = {
    provider: "sample",
    systemBinaryNames: ["sample"],
    minimumVersion: "1.0.0",
    distribution: null,
    probeVersion: async (launch) => readFileSync(launch.command, "utf8").trim(),
  };
  const manager = new ProviderRuntimeManager(
    [spec],
    root,
    async () => root,
    () => {},
  );

  // Unchanged file is current.
  const obs = await manager.observe("sample", { mode: "system" });
  assert.equal(manager.isCurrent(obs), true);

  // Symlink retargeted to a same-version file invalidates observation.
  rmSync(link);
  symlinkSync(binB, link);
  assert.equal(manager.isCurrent(obs), false);

  // Atomic rename replacement with same version invalidates observation.
  const custom = join(root, "custom", "sample");
  mkdirSync(join(root, "custom"));
  writeFileSync(custom, "1.2.0\n", { mode: 0o755 });
  const customObs = await manager.observe("sample", { mode: "custom", path: custom });
  assert.equal(manager.isCurrent(customObs), true);
  const tmp = join(root, "custom", "sample.tmp");
  writeFileSync(tmp, "1.2.0\n", { mode: 0o755 });
  renameSync(tmp, custom);
  assert.equal(manager.isCurrent(customObs), false);

  // In-place overwrite invalidates observation.
  const customObs2 = await manager.observe("sample", { mode: "custom", path: custom });
  assert.equal(manager.isCurrent(customObs2), true);
  writeFileSync(custom, "1.2.0  \n", { mode: 0o755 });
  assert.equal(manager.isCurrent(customObs2), false);

  // Deleting a previously valid file returns false without throwing.
  const customObs3 = await manager.observe("sample", { mode: "custom", path: custom });
  rmSync(custom);
  assert.equal(manager.isCurrent(customObs3), false);

  // Missing observation and virtual launch without file basis are not falsely rejected.
  assert.equal(manager.isCurrent({ launch: null, version: null, fileIdentity: null, resolvedPath: null }), true);
  assert.equal(
    manager.isCurrent({
      launch: {
        source: "system",
        command: "virtual-sample",
        argsPrefix: [],
        displayPath: "virtual-sample",
        managedVersion: null,
      },
      version: "1.2.0",
      fileIdentity: null,
      resolvedPath: null,
    }),
    true,
  );
  // Non-absolute path that claims a fileIdentity cannot be confirmed.
  assert.equal(
    manager.isCurrent({
      launch: {
        source: "system",
        command: "relative-sample",
        argsPrefix: [],
        displayPath: "relative-sample",
        managedVersion: null,
      },
      version: "1.2.0",
      fileIdentity: "claimed-hash",
      resolvedPath: null,
    }),
    false,
  );
});

test("an installation replaced during a version probe cannot inherit the old version", async (t) => {
  const root = makeTempDir("suco-probe-replaced-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, "sample");
  writeFileSync(path, "1.0.0", { mode: 0o755 });
  const manager = new ProviderRuntimeManager(
    [
      {
        provider: "sample",
        systemBinaryNames: ["sample"],
        minimumVersion: "1.0.0",
        distribution: null,
        async probeVersion() {
          writeFileSync(path + ".next", "1.0.1", { mode: 0o755 });
          renameSync(path + ".next", path);
          return "1.0.0";
        },
      },
    ],
    root,
    async () => root,
    () => {},
  );
  await assert.rejects(manager.observe("sample", { mode: "custom", path }), { reason: "provider_install_changed" });
});

test("observe reports provider_install_changed when a probed file is deleted or replaced mid-probe, while preserving genuine errors", async (t) => {
  const root = makeTempDir("suco-probe-deleted-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, "sample");
  let mode: "delete-then-ok" | "delete-then-throw" | "replace-then-throw" | "plain-error" = "delete-then-ok";
  const manager = new ProviderRuntimeManager(
    [
      {
        provider: "sample",
        systemBinaryNames: ["sample"],
        minimumVersion: "1.0.0",
        distribution: null,
        async probeVersion() {
          if (mode === "delete-then-ok") {
            rmSync(path);
            return "1.0.0";
          }
          if (mode === "delete-then-throw") {
            rmSync(path);
            throw new Error("spawn ENOENT");
          }
          if (mode === "replace-then-throw") {
            writeFileSync(path + ".next", "1.0.1", { mode: 0o755 });
            renameSync(path + ".next", path);
            throw new Error("exit 1");
          }
          throw new Error("broken binary exit 2");
        },
      },
    ],
    root,
    async () => root,
    () => {},
  );

  // 1. Deleted during probe after probe returns version -> provider_install_changed (not raw ENOENT).
  writeFileSync(path, "1.0.0", { mode: 0o755 });
  mode = "delete-then-ok";
  await assert.rejects(manager.observe("sample", { mode: "custom", path }), { reason: "provider_install_changed" });

  // 2. Deleted during probe and probe throws -> provider_install_changed.
  writeFileSync(path, "1.0.0", { mode: 0o755 });
  mode = "delete-then-throw";
  await assert.rejects(manager.observe("sample", { mode: "custom", path }), { reason: "provider_install_changed" });

  // 3. Replaced during probe and probe throws -> provider_install_changed.
  writeFileSync(path, "1.0.0", { mode: 0o755 });
  mode = "replace-then-throw";
  await assert.rejects(manager.observe("sample", { mode: "custom", path }), { reason: "provider_install_changed" });

  // 4. Genuine probe error while file is untouched preserves original error without provider_install_changed.
  mode = "plain-error";
  await assert.rejects(
    manager.observe("sample", { mode: "custom", path }),
    (err: unknown) =>
      err instanceof Error &&
      /broken binary exit 2/.test(err.message) &&
      (err as { reason?: string }).reason !== "provider_install_changed",
  );

  // 5. Truly missing custom file before probe preserves ENOENT without provider_install_changed.
  rmSync(path);
  await assert.rejects(
    manager.observe("sample", { mode: "custom", path }),
    (err: unknown) =>
      err instanceof Error &&
      (err as NodeJS.ErrnoException).code === "ENOENT" &&
      (err as { reason?: string }).reason !== "provider_install_changed",
  );

  // 6. Non-executable custom file preserves permission error without provider_install_changed.
  writeFileSync(path, "1.0.0", { mode: 0o600 });
  await assert.rejects(
    manager.observe("sample", { mode: "custom", path }),
    (err: unknown) =>
      err instanceof Error &&
      (err as NodeJS.ErrnoException).code === "EACCES" &&
      (err as { reason?: string }).reason !== "provider_install_changed",
  );
});
