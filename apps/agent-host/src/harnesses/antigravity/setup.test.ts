import assert from "node:assert/strict";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { ProcessSupervisor } from "../../processes/supervisor.ts";
import { openDatabase } from "../../storage/db.ts";
import { makeTempDir } from "../../temp.ts";
import { createCliLogin } from "../login.ts";
import { cleanAntigravityEnv } from "./acpClient.ts";

function setupFixture(t: TestContext) {
  const home = makeTempDir("suco-setup-test-");
  const db = openDatabase(":memory:");
  const processes = new ProcessSupervisor(db, () => {});
  t.after(async () => {
    await processes.stopAll();
    db.close();
    rmSync(home, { recursive: true, force: true });
  });
  return { home, processes };
}

const setupOptions = { shellPath: async () => "/usr/bin:/bin", environment: cleanAntigravityEnv };

test("cancel closes a supervised login and its child process group", async (t) => {
  const { home, processes } = setupFixture(t);
  const command = join(home, "agy");
  writeFileSync(command, "#!/bin/sh\nsleep 30\n", { mode: 0o755 });
  const abort = new AbortController();
  const run = createCliLogin(processes, { ...setupOptions, home });
  const pending = run({ authorize: () => {}, executable: command, signal: abort.signal });
  await Promise.resolve();
  assert.equal(processes.runningCount, 1);
  abort.abort();
  await assert.rejects(pending, { name: "AbortError" });
  assert.equal(processes.runningCount, 0);
});

test("login uses the shared shell PATH, retains inherited proxy configuration and removes nested agent variables", async (t) => {
  const { home, processes } = setupFixture(t);
  const executable = join(home, "agy");
  writeFileSync(
    executable,
    '#!/bin/sh\ntest "$1" = login && test "$HTTPS_PROXY" = "test-only" && test "$AGY_CLI_DISABLE_AUTO_UPDATE" = "true" && test -z "$ANTIGRAVITY_CLI_PARENT" && cli-helper\n',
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
  const run = createCliLogin(processes, { ...setupOptions, home, shellPath: async () => home });
  await run({ executable, authorize: () => {}, signal: new AbortController().signal });
  assert.ok(existsSync(join(home, "helper-called")));
});
