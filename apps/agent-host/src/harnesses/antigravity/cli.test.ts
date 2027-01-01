import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { ProcessSupervisor } from "../../processes/supervisor.ts";
import { openDatabase } from "../../storage/db.ts";
import { makeTempDir } from "../../temp.ts";
import { DiscoveryError, isTransientDiscoveryError } from "../detection.ts";
import { detectAntigravity, discoverAntigravity, probeAntigravityVersion, readAntigravityQuota } from "./cli.ts";

const calls = (file: string) =>
  readFileSync(file + ".calls", "utf8")
    .trim()
    .split("\n");

function fixture(t: TestContext) {
  const root = makeTempDir("suco-agy-path-");
  const db = openDatabase(":memory:");
  t.after(() => {
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
  const dirs: string[] = [];
  const messages: unknown[][] = [];
  const ctx = {
    processes: new ProcessSupervisor(db, () => {}),
    log: (...args: unknown[]) => messages.push(args),
    path: async () => dirs.join(":"),
    now: () => 42,
  };
  const candidate = (name: string) => {
    const dir = join(root, name);
    mkdirSync(dir);
    dirs.push(dir);
    return join(dir, "agy");
  };
  const install = (name: string, version: string, login = "Signed in as example (Google OAuth).", acp = true) => {
    const file = candidate(name);
    writeFileSync(
      file,
      `#!/bin/sh
echo "$*" >> "$0.calls"
case "$*" in
  --version) echo "${version}";;
  "acp --help") echo "${acp ? "Usage: agy acp [flags]" : "Usage: agy [flags]"}" >&2;;
  "login --status") echo "${login}";;
  *) exit 2;;
esac
`,
      { mode: 0o755 },
    );
    return file;
  };
  return { ctx, candidate, install, messages };
}

test("detect and version probe agree on the first compatible agy, regardless of login state", async (t) => {
  const { ctx, candidate, install, messages } = fixture(t);
  symlinkSync("/missing/target", candidate("broken"));
  mkdirSync(candidate("directory"));
  writeFileSync(candidate("not executable"), "");
  const old = install("obsolete", "1.5.25");
  symlinkSync(old, candidate("alias"));
  install("wrong", "not a version");
  const noAcp = install("no acp", "1.5.32", "", false);
  const signedOut = install("signed out", "1.5.30", "Not signed in.");
  const signedIn = install("signed in", "1.5.32");

  const probe = await probeAntigravityVersion(ctx);
  assert.equal(probe.state, "ok");
  assert.equal(probe.executable, signedOut);
  assert.equal(probe.version, "1.5.30");
  assert.ok(probe.fileIdentity);
  const result = await detectAntigravity(ctx);
  assert.equal(result.status.state, "not_logged_in");
  assert.equal(result.executable, signedOut);
  assert.deepEqual(calls(old), ["--version", "--version"]);
  assert.ok(!calls(noAcp).includes("login --status"));
  assert.deepEqual(calls(signedOut), ["--version", "acp --help", "--version", "acp --help", "login --status"]);
  assert.throws(() => calls(signedIn), { code: "ENOENT" });
  assert.match(JSON.stringify(messages), /not a version/);

  const selected = await detectAntigravity(ctx, signedIn);
  assert.equal(selected.status.state, "ready");
  assert.equal(selected.executable, signedIn);
  assert.equal((await detectAntigravity(ctx, old)).status.state, "version_too_old");
});

test("missing, broken and outdated installs are distinct and a bad override never falls back", async (t) => {
  const { ctx, candidate, install } = fixture(t);
  const missing = candidate("missing");
  assert.equal((await detectAntigravity(ctx)).status.state, "not_installed");
  const bad = install("incompatible", "1.5.30", "", false);
  const incompatible = await detectAntigravity(ctx);
  assert.equal(incompatible.status.state, "error");
  assert.match(incompatible.status.message, /agy acp --help/);
  assert.ok(incompatible.status.message.includes(bad));
  const old = install("old", "1.4.0");
  const outdated = await detectAntigravity(ctx);
  assert.equal(outdated.status.state, "version_too_old");
  assert.equal(outdated.executable, old);
  install("good", "1.5.32");
  const invalid = await detectAntigravity(ctx, missing);
  assert.equal(invalid.status.state, "error");
  assert.ok(invalid.status.message.includes(missing));
  assert.equal(invalid.executable, null);
});

test("login diagnostics classify stdout and stderr without redistributing sign-in URLs or credentials", async (t) => {
  const { ctx, install, messages } = fixture(t);
  const sensitive = "https://login.invalid/?token=private-marker";
  for (const [name, line, exit, state] of [
    ["out", "Not signed in.", 1, "not_logged_in"],
    ["failure", "unknown", 7, "error"],
    ["unknown", "unknown", 0, "error"],
    ["ok", "Signed in as account@example.test (Google OAuth).", 0, "ready"],
  ] as const) {
    const executable = install(name, "1.5.32");
    writeFileSync(
      executable,
      `#!/bin/sh
case "$*" in
  --version) echo 1.5.32;;
  "acp --help") echo 'Usage: agy acp [flags]';;
  "login --status") echo "${line}"; echo "${sensitive}"; echo "private-marker" >&2; exit ${exit};;
  *) exit 2;;
esac
`,
    );
    const { status } = await detectAntigravity(ctx, executable);
    assert.equal(status.state, state);
    assert.doesNotMatch(JSON.stringify({ status, messages }), /private-marker|login\.invalid/);
    if (status.state === "ready") assert.equal(status.account.label, "account@example.test");
    else if ("message" in status) assert.match(status.message, new RegExp(`exit ${exit}`));
  }
});

test("only transport failures in agy login --status are transient, with private diagnostics", async (t) => {
  const { ctx, install, candidate, messages } = fixture(t);
  const executable = install("working", "1.5.32");
  const nonExecutable = candidate("not executable");
  writeFileSync(nonExecutable, "");
  const original = ctx.processes.run.bind(ctx.processes);
  let diagnostic = "";
  let timedOut = false;
  let code = 1;
  let failAt = "login --status";
  ctx.processes.run = async (request) => {
    if (request.args?.join(" ") !== failAt) return original(request);
    return { stdout: "", stderr: "private-marker " + diagnostic, timedOut, code, signal: null };
  };
  const check = async (expected: boolean, path = executable) => {
    const { status } = await detectAntigravity(ctx, path);
    assert.equal(status.state, "error");
    assert.equal(status.transient === true, expected, diagnostic);
    if (failAt === "login --status") assert.doesNotMatch(JSON.stringify({ status, messages }), /private-marker/);
  };
  for (diagnostic of ["context deadline exceeded", "connection refused", "no such host", "i/o timeout"])
    await check(true);
  diagnostic = "invalid_grant: revoked, connection refused";
  await check(false);
  diagnostic = "unknown";
  await check(false);
  code = 0;
  await check(false);
  diagnostic = "connection refused";
  await check(true);
  diagnostic = "invalid_grant: connection refused";
  await check(false);
  diagnostic = "unknown";
  timedOut = true;
  await check(true);
  await check(false, nonExecutable);
  await check(false, candidate("missing"));
  for (failAt of ["acp --help", "--version"]) await check(false);
});

test("regular agy CLI calls inject AGY_CLI_DISABLE_AUTO_UPDATE=true, reuse probedVersion, and compute reliable accountKey", async (t) => {
  const { ctx, candidate } = fixture(t);
  const bin = candidate("env-check");
  const envLog = bin + ".env";
  writeFileSync(
    bin,
    `#!/bin/sh
echo "$*|DISABLE=\${AGY_CLI_DISABLE_AUTO_UPDATE-__UNSET__}" >> "${envLog}"
case "$*" in
  --version) echo "1.6.5";;
  "acp --help") echo "Usage: agy acp [flags]";;
  "login --status") echo "Signed in as Alice@Example.Test (Google OAuth).";;
  models) printf "gemini-4-hydrogen  Gemini Hydrogen\\n";;
  "plugin list --json") echo "[]";;
  "usage --json") echo '{"status":"SUCCESS","command":{"data":{"groups":[]}}}';;
  *) exit 2;;
esac
`,
    { mode: 0o755 },
  );
  const detected = await detectAntigravity(ctx, bin, "1.6.5");
  assert.equal(detected.status.state, "ready");
  assert.equal(detected.accountKey, "email:alice@example.test");
  await discoverAntigravity(ctx, bin);
  await readAntigravityQuota(ctx, bin);
  const logged = readFileSync(envLog, "utf8").trim().split("\n");
  assert.ok(!logged.some((line) => line.startsWith("--version|") || line.startsWith("acp --help|")));
  for (const cmd of ["login --status", "models", "plugin list --json", "usage --json"]) {
    assert.ok(logged.includes(`${cmd}|DISABLE=true`), `missing ${cmd} with AGY_CLI_DISABLE_AUTO_UPDATE=true`);
  }

  // Non-email principal produces null accountKey while keeping ready status.
  writeFileSync(
    bin,
    `#!/bin/sh
case "$*" in
  "login --status") echo "Signed in as local-user (Gemini API key).";;
  *) exit 2;;
esac
`,
    { mode: 0o755 },
  );
  const noEmail = await detectAntigravity(ctx, bin, "1.6.5");
  assert.equal(noEmail.status.state, "ready");
  assert.equal(noEmail.accountKey, null);
});

test("a replacement during ACP verification cannot inherit the earlier --version", async (t) => {
  const { ctx, candidate } = fixture(t);
  const file = candidate("replaced");
  writeFileSync(
    file,
    `#!/bin/sh
case "$*" in
  --version) echo "1.6.4";;
  "acp --help") /bin/mv "$0.next" "$0"; echo "Usage: agy acp";;
esac
`,
    { mode: 0o755 },
  );
  writeFileSync(file + ".next", "#!/bin/sh\necho 1.6.5\n", { mode: 0o755 });
  const probe = await probeAntigravityVersion(ctx);
  assert.equal(probe.state, "error");
  assert.equal(probe.reason, "provider_install_changed");
  assert.match(probe.message, /changed during version check/);
});

test("deleting or replacing agy during version or ACP verification reports provider_install_changed without falling back on PATH", async (t) => {
  // 1. Deleted right after `acp --help` (with another valid agy later on PATH): must report provider_install_changed and never touch fallback.
  {
    const { ctx, candidate, install } = fixture(t);
    const first = candidate("deleted-after-acp");
    writeFileSync(
      first,
      `#!/bin/sh
case "$*" in
  --version) echo "1.6.5";;
  "acp --help") /bin/rm -f "$0"; echo "Usage: agy acp";;
esac
`,
      { mode: 0o755 },
    );
    const fallback = install("fallback", "1.6.4");
    const probe = await probeAntigravityVersion(ctx);
    assert.equal(probe.state, "error");
    assert.equal(probe.reason, "provider_install_changed");
    assert.throws(() => calls(fallback), { code: "ENOENT" }, "must not fall back to a later PATH candidate");
  }

  // 2. Deleted during `--version` (causing non-zero exit): must report provider_install_changed without falling back.
  {
    const { ctx, candidate, install } = fixture(t);
    const first = candidate("deleted-during-version-fail");
    writeFileSync(
      first,
      `#!/bin/sh
/bin/rm -f "$0"
exit 1
`,
      { mode: 0o755 },
    );
    const fallback = install("fallback", "1.6.4");
    const probe = await probeAntigravityVersion(ctx);
    assert.equal(probe.state, "error");
    assert.equal(probe.reason, "provider_install_changed");
    assert.throws(() => calls(fallback), { code: "ENOENT" });
  }

  // 3. Outdated binary replaced during `--version`: must report provider_install_changed instead of returning stale outdated or falling back.
  {
    const { ctx, candidate, install } = fixture(t);
    const first = candidate("outdated-replaced");
    writeFileSync(
      first,
      `#!/bin/sh
/bin/mv "$0.next" "$0"
echo "1.5.25"
`,
      { mode: 0o755 },
    );
    writeFileSync(first + ".next", "#!/bin/sh\necho 1.6.5\n", { mode: 0o755 });
    const fallback = install("fallback", "1.6.4");
    const probe = await probeAntigravityVersion(ctx);
    assert.equal(probe.state, "error");
    assert.equal(probe.reason, "provider_install_changed");
    assert.throws(() => calls(fallback), { code: "ENOENT" });
  }

  // 4. Signal abort while file is unchanged or deleted never reports provider_install_changed.
  {
    const { ctx, candidate } = fixture(t);
    const first = candidate("aborted");
    writeFileSync(first, "#!/bin/sh\necho 1.6.5\n", { mode: 0o755 });
    const controller = new AbortController();
    controller.abort("cancelled");
    const probe = await probeAntigravityVersion(ctx, first, controller.signal);
    assert.equal(probe.state, "error");
    assert.notEqual(probe.reason, "provider_install_changed");
  }
});

test("discoverAntigravity classifies transient model discovery errors while keeping public messages and auth vetoes", async (t) => {
  const { ctx, install } = fixture(t);
  const executable = install("discover-classify", "1.6.5");

  const runDiscovery = async (modelsResult: {
    stdout: string;
    stderr: string;
    timedOut: boolean;
    code: number | null;
  }) => {
    ctx.processes.run = async (request) => {
      if (request.args?.join(" ") === "models") {
        return { ...modelsResult, signal: null };
      }
      return { stdout: "[]", stderr: "", timedOut: false, code: 0, signal: null };
    };
    let rejected = false;
    let caught: unknown;
    try {
      await discoverAntigravity(ctx, executable);
    } catch (error) {
      rejected = true;
      caught = error;
    }
    assert.equal(rejected, true, "expected discoverAntigravity to reject");
    return caught;
  };

  // Offline CLI stderr message from `agy models`
  const offline = await runDiscovery({
    stdout: "",
    stderr: "Error: timed out waiting for available models",
    timedOut: false,
    code: 1,
  });
  assert.ok(offline instanceof DiscoveryError);
  assert.equal(isTransientDiscoveryError(offline), true);
  assert.match(offline.message, /^agy models failed \(exit 1\): Error: timed out waiting for available models$/);

  // Process-level timeout
  const procTimeout = await runDiscovery({
    stdout: "",
    stderr: "",
    timedOut: true,
    code: null,
  });
  assert.ok(procTimeout instanceof DiscoveryError);
  assert.equal(isTransientDiscoveryError(procTimeout), true);
  assert.match(procTimeout.message, /^agy models failed \(timeout\): $/);

  // Network transport error
  const refused = await runDiscovery({
    stdout: "",
    stderr: "dial tcp: connect: connection refused",
    timedOut: false,
    code: 1,
  });
  assert.ok(refused instanceof DiscoveryError);
  assert.equal(isTransientDiscoveryError(refused), true);
  assert.match(refused.message, /^agy models failed \(exit 1\): dial tcp: connect: connection refused$/);

  // Auth failure vetoes transient classification even alongside timeout text or process timeout
  const authVetoText = await runDiscovery({
    stdout: "",
    stderr: "invalid_grant: timed out waiting for available models",
    timedOut: false,
    code: 1,
  });
  assert.ok(authVetoText instanceof DiscoveryError);
  assert.equal(isTransientDiscoveryError(authVetoText), false);
  assert.match(authVetoText.message, /invalid_grant: timed out waiting for available models/);

  const authVetoTimeout = await runDiscovery({
    stdout: "",
    stderr: "invalid_grant",
    timedOut: true,
    code: null,
  });
  assert.ok(authVetoTimeout instanceof DiscoveryError);
  assert.equal(isTransientDiscoveryError(authVetoTimeout), false);
  assert.match(authVetoTimeout.message, /^agy models failed \(timeout\): invalid_grant$/);

  // Unknown non-zero exit is non-transient
  const unknownExit = await runDiscovery({
    stdout: "",
    stderr: "unexpected internal error",
    timedOut: false,
    code: 2,
  });
  assert.ok(unknownExit instanceof DiscoveryError);
  assert.equal(isTransientDiscoveryError(unknownExit), false);
  assert.match(unknownExit.message, /^agy models failed \(exit 2\): unexpected internal error$/);

  // Empty models list stays a plain non-transient Error
  const noModels = await runDiscovery({
    stdout: "",
    stderr: "",
    timedOut: false,
    code: 0,
  });
  assert.equal(noModels instanceof DiscoveryError, false);
  assert.ok(noModels instanceof Error);
  assert.equal(isTransientDiscoveryError(noModels), false);
  assert.equal(noModels.message, "agy models returned no Gemini models");
});
