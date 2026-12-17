import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { ProcessSupervisor } from "../../processes/supervisor.ts";
import { openDatabase } from "../../storage/db.ts";
import { makeTempDir } from "../../temp.ts";
import { deferred } from "../../testing/fixtures.ts";
import { FakeAdapter } from "../fake/adapter.ts";
import { ProviderRegistry } from "../registry.ts";
import { createAntigravitySetup, setupDiagnostic } from "./setup.ts";

function setupFixture(t: TestContext) {
  const home = makeTempDir("suco-setup-test-");
  const db = openDatabase(":memory:");
  const processes = new ProcessSupervisor(db, () => {});
  t.after(async () => {
    await processes.stopAll();
    db.close();
    rmSync(home, { recursive: true, force: true });
  });
  return { home, processes, target: join(home, ".local/bin/agy") };
}

const setupOptions = { shellPath: async () => "/usr/bin:/bin", log: () => {} };

const installer = `#!/bin/bash
set -eu
test "$PATH" = /usr/bin:/bin:/usr/sbin:/sbin
mkdir -p "$HOME/.local/bin"
cat > "$HOME/.local/bin/agy" <<'AGY'
#!/bin/bash
test "$1" = install || exit 3
echo "$0" > "$HOME/installed"
AGY
chmod +x "$HOME/.local/bin/agy"
`;

const install = {
  action: "install",
  executable: null,
  authorize: () => {},
  signal: new AbortController().signal,
} as const;

test("installation uses the fixed HTTPS URL and hands off to the final executable; never overwrites an install", async (t) => {
  const { home, target, processes } = setupFixture(t);
  let calls = 0;
  const run = createAntigravitySetup(processes, {
    ...setupOptions,
    home,
    fetch: async (url, options) => {
      calls++;
      assert.equal(url, "https://antigravity.google/cli/install.sh");
      assert.equal(options?.redirect, "error");
      return new Response(installer);
    },
  });
  await run(install);
  assert.equal(readFileSync(join(home, "installed"), "utf8").trim(), target);
  await assert.rejects(run(install), /target exists/);
  assert.equal(calls, 1);
  assert.equal(processes.runningCount, 0);
});

test("an installation created during download wins; the installer never writes over it", async (t) => {
  const { home, target, processes } = setupFixture(t);
  const run = createAntigravitySetup(processes, {
    ...setupOptions,
    home,
    fetch: async () => {
      mkdirSync(join(home, ".local/bin"), { recursive: true });
      writeFileSync(target, "keep");
      return new Response(installer);
    },
  });
  await assert.rejects(run(install), { code: "EEXIST" });
  assert.equal(readFileSync(target, "utf8"), "keep");
  assert.ok(!existsSync(join(home, "installed")));
});

test("cancel closes a supervised login and its child process group", async (t) => {
  const { home, processes } = setupFixture(t);
  const command = join(home, "agy");
  writeFileSync(command, "#!/bin/sh\nsleep 30\n", { mode: 0o755 });
  const abort = new AbortController();
  const run = createAntigravitySetup(processes, { ...setupOptions, home });
  const pending = run({ ...install, action: "login", executable: command, signal: abort.signal });
  await Promise.resolve();
  assert.equal(processes.runningCount, 1);
  abort.abort();
  await assert.rejects(pending, { name: "AbortError" });
  assert.equal(processes.runningCount, 0);
});

const provider = "antigravity";
const request = { provider, action: "install", requestId: randomUUID() } as const;
const guard = { activeTurns: () => 0 };
const missing = { state: "not_installed", message: "missing" } as const;

test("setup requires a successful re-detection, skips existing installations and refuses custom install targets", async (t) => {
  const adapter = new FakeAdapter({ provider, status: missing });
  let actions = 0;
  const registry = new ProviderRegistry([adapter], {
    log: () => {},
    setupAntigravity: async () => {
      if (++actions === 2) adapter.options.status = { state: "not_logged_in", version: "1.5.30", message: "sign in" };
    },
  });
  t.after(() => registry.stop());
  const run = () => registry.setup({ ...request, requestId: randomUUID() }, "owner", guard);
  assert.equal((await run()).outcome, "failed");
  assert.equal((await run()).outcome, "success");
  assert.equal((await run()).outcome, "success");
  await registry.setDisabledProviders([], { antigravityCliPath: "/custom/agy" });
  adapter.options.status = missing;
  assert.equal((await run()).outcome, "failed");
  assert.equal(actions, 2);
});

test("setup locks, cancellation identity, disconnect, timeout and retry", async (t) => {
  const adapter = new FakeAdapter({ provider, status: missing });
  const started = deferred();
  const registry = new ProviderRegistry([adapter], {
    log: () => {},
    setupTimeoutMs: 100,
    setupAntigravity: async ({ signal }) => {
      started.resolve();
      await new Promise<void>((_, reject) =>
        signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
      );
    },
  });
  t.after(() => registry.stop());
  const start = () => registry.setup(request, "owner", guard);
  const cancel = { ...request, action: "cancel" } as const;
  assert.equal((await registry.setup(request, "owner", { activeTurns: () => 1 })).outcome, "busy");
  const pending = start();
  await started.promise;
  assert.ok(registry.isUpdating(provider));
  assert.equal((await start()).outcome, "busy");
  assert.equal((await registry.setup(cancel, "other", guard)).outcome, "failed");
  assert.equal((await registry.setup({ ...cancel, requestId: randomUUID() }, "owner", guard)).outcome, "failed");
  assert.equal((await registry.setup(cancel, "owner", guard)).outcome, "cancelled");
  assert.equal((await pending).outcome, "cancelled");
  const again = start();
  registry.disconnectSetup("owner");
  assert.equal((await again).outcome, "cancelled");
  assert.equal((await start()).outcome, "timeout");
  assert.ok(!registry.isUpdating(provider));
});

test("login rechecks the selected executable and a later switch drops the old catalog and quota immediately", async (t) => {
  const executable = "/custom/antigravity";
  const adapter = Object.assign(
    new FakeAdapter({
      provider,
      status: { state: "not_logged_in", version: "1.5.32", message: "sign in" },
    }),
    { executable: () => executable },
  );
  const registry = new ProviderRegistry([adapter], {
    log: () => {},
    antigravityCliPath: executable,
    setupAntigravity: async (input) => {
      assert.equal(input.executable, executable);
      assert.equal(input.action, "login");
      adapter.options.status = {
        state: "ready",
        version: "1.5.32",
        executable,
        account: { label: "signed in", billing: "subscription", plan: null },
      };
    },
  });
  t.after(() => registry.stop());
  const login = await registry.setup({ ...request, action: "login" }, "owner", guard);
  assert.equal(login.outcome, "success");
  assert.equal(login.snapshot.status.state, "ready");
  assert.ok(login.snapshot.models && login.snapshot.commands && login.snapshot.plugins && login.snapshot.quota);
  await registry.setDisabledProviders([], { antigravityCliPath: null });
  const current = registry.snapshot(provider)!;
  assert.equal(current.status.state, "checking");
  assert.equal(current.models, null);
  assert.equal(current.commands, null);
  assert.equal(current.plugins, null);
  assert.equal(current.quota, null);
});

test("shell integration warnings are soft, use the login shell and report only exit status", async (t) => {
  const { home, processes, target } = setupFixture(t);
  const script = installer.replace(
    'echo "$0" > "$HOME/installed"',
    `echo "$SHELL" > "$HOME/shell"
echo "private warning" >&2
exit 9`,
  );
  const original = process.env.SHELL;
  process.env.SHELL = "/bin/bash";
  t.after(() => {
    if (original === undefined) delete process.env.SHELL;
    else process.env.SHELL = original;
  });
  const messages: unknown[][] = [];
  const run = createAntigravitySetup(processes, {
    ...setupOptions,
    home,
    log: (...args) => messages.push(args),
    fetch: async () => new Response(script),
  });
  await run(install);
  assert.ok(existsSync(target));
  assert.equal(readFileSync(join(home, "shell"), "utf8").trim(), "/bin/bash");
  assert.match(JSON.stringify(messages), /exited with 9/);
  assert.doesNotMatch(JSON.stringify(messages), /private warning/);
});

test("login uses the shared shell PATH, retains inherited proxy configuration and removes nested agent variables", async (t) => {
  const { home, processes } = setupFixture(t);
  const executable = join(home, "agy");
  writeFileSync(
    executable,
    '#!/bin/sh\ntest "$1" = login && test "$HTTPS_PROXY" = "test-only" && test -z "$ANTIGRAVITY_CLI_PARENT" && cli-helper\n',
    { mode: 0o755 },
  );
  writeFileSync(join(home, "cli-helper"), "#!/bin/sh\necho invoked > ./helper-called\n", { mode: 0o755 });
  for (const key of ["HTTPS_PROXY", "ANTIGRAVITY_CLI_PARENT"]) {
    const saved = process.env[key];
    process.env[key] = "test-only";
    t.after(() => {
      if (saved === undefined) delete process.env[key];
      else process.env[key] = saved;
    });
  }
  const run = createAntigravitySetup(processes, { ...setupOptions, home, shellPath: async () => home });
  await run({ ...install, executable, action: "login" });
  assert.ok(existsSync(join(home, "helper-called")));
});

for (const outcome of ["failed", "cancelled", "timeout"] as const) {
  test(`a published installation is rediscovered when setup ends as ${outcome}`, async (t) => {
    const adapter = new FakeAdapter({ provider, status: missing });
    const published = deferred();
    const detected = deferred();
    const registry = new ProviderRegistry([adapter], {
      log: () => {},
      setupTimeoutMs: outcome === "timeout" ? 60 : 5_000,
      setupAntigravity: async ({ signal }) => {
        adapter.options.status = { state: "not_logged_in", version: "1.5.32", message: "sign in" };
        published.resolve();
        if (outcome === "failed") throw new Error("shell setup failed");
        await new Promise<void>((_, reject) =>
          signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
        );
      },
    });
    t.after(() => registry.stop());
    registry.onChange((snapshot) => {
      if (snapshot.status.state === "not_logged_in") detected.resolve();
    });
    const pending = registry.setup(request, "owner", guard);
    await published.promise;
    if (outcome === "cancelled") await registry.setup({ ...request, action: "cancel" }, "owner", guard);
    assert.equal((await pending).outcome, outcome);
    await detected.promise;
    assert.equal(registry.snapshot(provider)?.status.state, "not_logged_in");
  });
}

test("setup diagnostics retain HTTP or file errors without including untrusted messages", async (t) => {
  const { home, processes } = setupFixture(t);
  const run = createAntigravitySetup(processes, {
    home,
    shellPath: async () => "/usr/bin",
    log: () => {},
    fetch: async () => new Response("sensitive", { status: 503 }),
  });
  await assert.rejects(run(install), (error) => setupDiagnostic(error) === "Antigravity installer HTTP 503");
  assert.equal(setupDiagnostic(Object.assign(new Error("sensitive"), { code: "EACCES" })), "EACCES");
  assert.equal(setupDiagnostic(new Error("sensitive")), "setup error");
});
