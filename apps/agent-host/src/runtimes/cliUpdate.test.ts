import assert from "node:assert/strict";
import { mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { antigravityRuntime, grokRuntime } from "../harnesses/runtimeSpecs.ts";
import { codexUpdate } from "../harnesses/codex/update.ts";
import { FakeAdapter } from "../harnesses/fake/adapter.ts";
import { ProviderRegistry } from "../harnesses/registry.ts";
import { ProcessSupervisor } from "../processes/supervisor.ts";
import { openDatabase } from "../storage/db.ts";
import { makeTempDir } from "../temp.ts";
import { inspectExternal, inspectFileIdentity, selfUpdate } from "./cliUpdate.ts";
import type { ProviderRuntimeSpec } from "./contract.ts";
import { ProviderRuntimeManager } from "./manager.ts";

const quiet = () => {};
function bound(registry: ProviderRegistry) {
  const targetId = registry.snapshot("sample")?.runtime?.externalUpdate?.targetId;
  assert.ok(targetId);
  return { ...guard, targetId };
}

const guard = { activeTurns: () => 0, closeIdleSessions: async () => {} };

function fixture(t: TestContext) {
  const root = realpathSync(makeTempDir("suco-external-update-"));
  const db = openDatabase(":memory:");
  const processes = new ProcessSupervisor(db, quiet);
  t.after(() => {
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
  return { root, processes };
}

async function external(t: TestContext, custom = false) {
  const { root, processes } = fixture(t);
  const file = join(root, "sample");
  const version = join(root, "version");
  writeFileSync(version, "1.0.0");
  writeFileSync(file, '#!/bin/sh\n[ "$1" = update ] || exit 3\necho 1.1.0 > "$0.version"\n', { mode: 0o755 });
  symlinkSync(version, file + ".version");
  const spec: ProviderRuntimeSpec = {
    provider: "sample",
    systemBinaryNames: ["sample"],
    distribution: null,
    minimumVersion: "1.0.0",
    probeVersion: async (launch) => readFileSync(launch.command + ".version", "utf8").trim(),
    resolveExternalUpdate: (executable) => selfUpdate(processes, executable),
  };
  const manager = new ProviderRuntimeManager([spec], root, async () => root, quiet);
  const adapter = Object.assign(new FakeAdapter({ provider: "sample" }), { runtime: spec });
  const current = () => readFileSync(version, "utf8").trim();
  adapter.detect = async () => ({ state: "not_logged_in", version: current(), message: "login" });
  const registry = new ProviderRegistry([adapter], {
    log: quiet,
    resolver: manager,
    updater: manager,
    activate: () => assert.fail("switched to managed"),
    providerRuntimes: custom ? { sample: { mode: "custom", path: file } } : {},
  });
  t.after(() => registry.stop());
  await registry.refresh("sample");
  return { file, spec, registry, current };
}

test("an external updater works without distribution, leaves the source intact and checks never run it", async (t) => {
  const { registry, current } = await external(t);
  const [before] = await registry.checkUpdates("sample");
  assert.equal(before?.runtime?.externalUpdate?.mode, "checkAndUpdate");
  assert.equal(before?.update?.latestVersion, null);
  assert.equal(before?.update?.canUpdate, true);
  await assert.rejects(registry.updateProvider("sample", { ...bound(registry), activeTurns: () => 1 }, "update"), {
    reason: "provider_update_active_sessions",
  });
  await assert.rejects(registry.updateProvider("sample", guard, "rollback"), { reason: "provider_update_unavailable" });
  assert.equal(current(), "1.0.0");
  const result = await registry.updateProvider("sample", bound(registry), "update");
  assert.equal(result.outcome, "success");
  assert.equal(result.currentVersion, "1.1.0");
  assert.equal(result.snapshot.runtime?.source, "system");
  const unchanged = await registry.updateProvider("sample", bound(registry), "update");
  assert.equal(unchanged.currentVersion, unchanged.previousVersion);
});

test("independent release check and custom-path update preserve a CLI failure", async (t) => {
  const { registry, spec, file, current } = await external(t, true);
  writeFileSync(file, "#!/bin/sh\necho unavailable >&2\nexit 7\n");
  const resolve = spec.resolveExternalUpdate!;
  spec.resolveExternalUpdate = (exe, resolved) => ({ ...resolve(exe, resolved), checkLatest: async () => "1.2.0" });
  const [snapshot] = await registry.checkUpdates("sample");
  assert.equal(snapshot?.runtime?.externalUpdate?.mode, "direct");
  assert.equal(snapshot?.update?.hasUpdate, true);
  await assert.rejects(registry.updateProvider("sample", bound(registry), "update"), /exit 7.*unavailable/);
  assert.equal(current(), "1.0.0");
  assert.equal(registry.isUpdating("sample"), false);
});

test("exit zero cannot confirm an update if the selected CLI now reports a lower version", async (t) => {
  const { registry, file } = await external(t);
  writeFileSync(file, '#!/bin/sh\necho 0.9.0 > "$0.version"\n');
  await registry.refresh("sample");
  const result = await registry.updateProvider("sample", bound(registry), "update");
  assert.equal(result.outcome, "failed");
  assert.equal(result.currentVersion, "0.9.0");
});

test("a delayed request cannot update a newly detected installation at the same path and version", async (t) => {
  const { registry, file, current } = await external(t);
  const original = bound(registry);
  const other = file + ".other";
  writeFileSync(other, readFileSync(file), { mode: 0o755 });
  rmSync(file);
  symlinkSync(other, file);
  await registry.refresh("sample");
  assert.notEqual(bound(registry).targetId, original.targetId);
  await assert.rejects(registry.updateProvider("sample", original, "update"), { reason: "provider_install_changed" });
  assert.equal(current(), "1.0.0");
});

test("unchanged version fails a known upgrade and retains the last release across a failed recheck", async (t) => {
  const { registry, spec } = await external(t);
  let checks = 0;
  spec.resolveExternalUpdate = () => ({
    async run() {},
    async checkLatest() {
      if (++checks > 1) throw new Error("offline");
      return "1.2.0";
    },
  });
  await registry.checkUpdates("sample");
  const result = await registry.updateProvider("sample", bound(registry), "update");
  assert.equal(result.outcome, "failed");
  assert.equal(result.snapshot.update?.latestVersion, "1.2.0");
  assert.equal(result.snapshot.update?.hasUpdate, true);
  assert.equal(result.snapshot.update?.recheckError, "offline");
  const [manual] = await registry.checkUpdates("sample");
  assert.equal(manual?.update?.latestVersion, "1.2.0");
  assert.equal(manual?.update?.recheckError, "offline");
});

test("an installation replaced during drain cannot run even at the same path", async (t) => {
  const { registry, file, current } = await external(t);
  await assert.rejects(
    registry.updateProvider(
      "sample",
      {
        ...bound(registry),
        closeIdleSessions: async () => {
          const other = file + ".other";
          writeFileSync(other, readFileSync(file), { mode: 0o755 });
          rmSync(file);
          symlinkSync(other, file);
        },
      },
      "update",
    ),
    { reason: "provider_install_changed" },
  );
  assert.equal(current(), "1.0.0");
});

test("Codex updates only its dedicated local npm prefix, never a project or global installation", async (t) => {
  const { root, processes } = fixture(t);
  const prefix = join(root, ".local/share/codex-cli");
  const modules = join(prefix, "node_modules");
  const cli = join(modules, "@openai/codex/bin/codex.js");
  const manifest = join(prefix, "package.json");
  mkdirSync(join(modules, "@openai/codex/bin"), { recursive: true });
  mkdirSync(join(modules, ".bin"));
  writeFileSync(cli, "");
  symlinkSync(cli, join(modules, ".bin/codex"));
  writeFileSync(manifest, JSON.stringify({ dependencies: { "@openai/codex": "^0.179.0" } }));
  writeFileSync(join(root, "npm"), '#!/bin/sh\nprintf "%s\\n" "$@" > "$0.args"\n', { mode: 0o755 });
  const update = codexUpdate(processes, cli, cli, root);
  assert.ok(update.run);
  await update.run(new AbortController().signal, root);
  const args = readFileSync(join(root, "npm.args"), "utf8").split("\n");
  assert.equal(args[args.indexOf("--prefix") + 1], prefix);
  assert.ok(args.includes("--global=false") && args.includes("@openai/codex@latest"));
  assert.equal(codexUpdate(processes, cli, cli, join(root, "other")).run, undefined);
  writeFileSync(manifest, JSON.stringify({ dependencies: { "@openai/codex": "^0.179.0", other: "1.0.0" } }));
  assert.equal(codexUpdate(processes, cli, cli, root).run, undefined);
});

test("Codex uses its official update subcommand with the owning global Node and npm", async (t) => {
  const { root, processes } = fixture(t);
  const modules = join(root, "lib/node_modules");
  const bin = join(root, "bin");
  const cli = join(modules, "@openai/codex/bin/codex.js");
  const npm = join(modules, "npm/bin/npm-cli.js");
  mkdirSync(join(modules, "@openai/codex/bin"), { recursive: true });
  mkdirSync(join(modules, "npm/bin"), { recursive: true });
  mkdirSync(bin);
  writeFileSync(cli, '#!/bin/sh\necho "$# $1 $npm_config_prefix ${PATH%%:*}" > "$0.args"\n', { mode: 0o755 });
  writeFileSync(npm, "", { mode: 0o755 });
  writeFileSync(join(bin, "node"), "", { mode: 0o755 });
  const file = join(bin, "codex");
  symlinkSync(cli, file);
  symlinkSync(npm, join(bin, "npm"));
  const update = codexUpdate(processes, file, cli, root);
  assert.ok(update.run);
  await update.run(new AbortController().signal, "/usr/bin");
  assert.equal(readFileSync(file + ".args", "utf8").trim(), "1 update " + root + " " + bin);
});

test("cancelling an external updater reaps its process before returning", async (t) => {
  const { root, processes } = fixture(t);
  const file = join(root, "sample");
  writeFileSync(file, "#!/bin/sh\nexec /bin/sleep 60\n", { mode: 0o755 });
  const abort = new AbortController();
  const pending = selfUpdate(processes, file).run!(abort.signal, root);
  assert.equal(processes.runningCount, 1);
  abort.abort();
  await assert.rejects(pending, { name: "AbortError" });
  assert.equal(processes.runningCount, 0);
});

test("explicit agy update preserves user AGY_CLI_DISABLE_AUTO_UPDATE while normal observation injects true", async (t) => {
  const { root, processes } = fixture(t);
  const envLog = join(root, "env.log");
  const agy = join(root, "agy");
  writeFileSync(
    agy,
    `#!/bin/sh
printf "%s|DISABLE=%s|PARENT=%s\\n" "$*" "\${AGY_CLI_DISABLE_AUTO_UPDATE-__UNSET__}" "\${ANTIGRAVITY_CLI_PARENT-__UNSET__}" >> "${envLog}"
case "$*" in
  --version) echo "1.6.5";;
  "acp --help") echo "Usage: agy acp [flags]";;
  update) exit 0;;
  *) exit 2;;
esac
`,
    { mode: 0o755 },
  );
  const savedDisable = process.env.AGY_CLI_DISABLE_AUTO_UPDATE;
  const savedParent = process.env.ANTIGRAVITY_CLI_PARENT;
  delete process.env.AGY_CLI_DISABLE_AUTO_UPDATE;
  process.env.ANTIGRAVITY_CLI_PARENT = "nested-test";
  t.after(() => {
    if (savedDisable === undefined) delete process.env.AGY_CLI_DISABLE_AUTO_UPDATE;
    else process.env.AGY_CLI_DISABLE_AUTO_UPDATE = savedDisable;
    if (savedParent === undefined) delete process.env.ANTIGRAVITY_CLI_PARENT;
    else process.env.ANTIGRAVITY_CLI_PARENT = savedParent;
  });

  const spec = antigravityRuntime({ processes, log: quiet, path: async () => root, now: () => 1 });
  const manager = new ProviderRuntimeManager([spec], root, async () => root, quiet);
  const obs = await manager.observe("antigravity", { mode: "system" });
  assert.equal(obs.launch?.command, agy);
  assert.equal(obs.version, "1.6.5");
  assert.equal(obs.resolvedPath, agy);
  assert.ok(obs.fileIdentity);
  const inspected = inspectExternal(spec, agy, "system", "1.6.5");
  assert.equal(inspected?.fileIdentity, obs.fileIdentity);
  assert.equal(inspected?.fileIdentity, inspectFileIdentity(agy)?.fileIdentity);

  const plan = spec.resolveExternalUpdate!(agy, agy);
  assert.ok(plan.run);
  await plan.run(new AbortController().signal, root);

  process.env.AGY_CLI_DISABLE_AUTO_UPDATE = "false";
  await plan.run(new AbortController().signal, root);

  const lines = readFileSync(envLog, "utf8").trim().split("\n");
  assert.deepEqual(lines, [
    "--version|DISABLE=true|PARENT=__UNSET__",
    "acp --help|DISABLE=true|PARENT=__UNSET__",
    "update|DISABLE=__UNSET__|PARENT=__UNSET__",
    "update|DISABLE=false|PARENT=__UNSET__",
  ]);
});

test("grokRuntime observation passes --no-auto-update and validates the Grok banner", async (t) => {
  const { root, processes } = fixture(t);
  const argsLog = join(root, "grok-args.log");
  const grok = join(root, "grok");
  writeFileSync(
    grok,
    `#!/bin/sh
echo "$*" >> "${argsLog}"
echo "grok 2.0.25"
`,
    { mode: 0o755 },
  );
  const spec = grokRuntime(processes, async () => root);
  const manager = new ProviderRuntimeManager([spec], root, async () => root, quiet);
  const obs = await manager.observe("grok", { mode: "system" });
  assert.equal(obs.version, "2.0.25");
  assert.equal(obs.launch?.command, grok);
  assert.deepEqual(readFileSync(argsLog, "utf8").trim().split("\n"), ["--no-auto-update --version"]);

  writeFileSync(grok, "#!/bin/sh\necho 'other-tool 2.0.25'\n", { mode: 0o755 });
  await assert.rejects(manager.observe("grok", { mode: "system" }), /Unrecognized Grok CLI/);
});

test("ProviderRuntimeManager.observe with antigravityRuntime surfaces provider_install_changed when agy disappears after acp --help", async (t) => {
  const { root, processes } = fixture(t);
  const agy = join(root, "agy");
  const script = `#!/bin/sh
case "$*" in
  --version) echo "1.6.5";;
  "acp --help") /bin/rm -f "$0"; echo "Usage: agy acp [flags]";;
  *) exit 2;;
esac
`;
  const spec = antigravityRuntime({ processes, log: quiet, path: async () => root, now: () => 1 });
  const manager = new ProviderRuntimeManager([spec], root, async () => root, quiet);

  writeFileSync(agy, script, { mode: 0o755 });
  await assert.rejects(manager.observe("antigravity", { mode: "system" }), { reason: "provider_install_changed" });

  writeFileSync(agy, script, { mode: 0o755 });
  await assert.rejects(manager.observe("antigravity", { mode: "custom", path: agy }), {
    reason: "provider_install_changed",
  });
});
