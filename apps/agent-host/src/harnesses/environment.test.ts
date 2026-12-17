import assert from "node:assert/strict";
import { userInfo } from "node:os";
import { describe, test } from "node:test";
import { deferred } from "../testing/fixtures.ts";
import { completeUserEnvironment, createShellPath, loginShellPath } from "./environment.ts";

describe("environment", () => {
  test("missing user variables are filled in from the system; those already set are kept", () => {
    const env: NodeJS.ProcessEnv = { HOME: "/h", PATH: "/bin" };
    completeUserEnvironment(env);
    assert.equal(env.USER, userInfo().username);
    assert.equal(env.LOGNAME, userInfo().username);
    assert.ok(env.SHELL, "the login shell");
    const kept: NodeJS.ProcessEnv = { USER: "someone", LOGNAME: "someone", SHELL: "/bin/sh" };
    completeUserEnvironment(kept);
    assert.deepEqual(kept, { USER: "someone", LOGNAME: "someone", SHELL: "/bin/sh" });
  });
});

test("interactive login succeeds once, dropping relative and duplicate entries", async () => {
  const originalPath = process.env.PATH;
  const called: string[] = [];
  const path = loginShellPath({
    run: async ({ args }) => {
      const flags = args![0]!;
      called.push(flags);
      const value = flags === "-ilc" ? "/rc bin:.:relative::/shared" : "/shared:/login";
      return {
        code: 0,
        signal: null,
        timedOut: false,
        stdout: `banner\n__SUCO_PATH__${value}__SUCO_PATH__\nbye`,
        stderr: "",
      };
    },
  });
  assert.deepEqual(called, ["-ilc"]);
  const dirs = (await path).split(":");
  assert.deepEqual(dirs.slice(0, 2), ["/rc bin", "/shared"]);
  assert.ok(dirs.includes("/opt/homebrew/bin"));
  assert.equal(process.env.PATH, originalPath);
});

test("a slow interactive shell does not lose the login PATH or import partial output", async () => {
  const path = await loginShellPath({
    run: async ({ args }) => {
      const timedOut = args![0] === "-ilc";
      return {
        code: 0,
        signal: null,
        timedOut,
        stdout: timedOut ? "__SUCO_PATH__/bad__SUCO_PATH__" : "__SUCO_PATH__/login__SUCO_PATH__",
        stderr: "",
      };
    },
  });
  assert.ok(path.startsWith("/login:"));
  assert.ok(!path.split(":").includes("/bad"));
});

test("shell PATH is cached for background reads and simultaneous refreshes share one lookup", async () => {
  let reads = 0;
  const path = createShellPath(async () => `/bin-${++reads}`);
  assert.equal(await path.get(), "/bin-1");
  assert.equal(await path.get(), "/bin-1");
  path.invalidate();
  const pending = path.get();
  path.invalidate();
  assert.deepEqual(await Promise.all([pending, path.get()]), ["/bin-2", "/bin-2"]);
  assert.equal(await path.get(), "/bin-2");
});

test("a late background shell cannot overwrite the explicit refresh", async () => {
  const old = deferred();
  let reads = 0;
  const path = createShellPath(async () => (++reads === 1 ? old.promise.then(() => "/stale") : "/new"));
  const pending = path.get();
  path.invalidate();
  assert.equal(await path.get(), "/new");
  old.resolve();
  await pending;
  assert.equal(await path.get(), "/new");
});
