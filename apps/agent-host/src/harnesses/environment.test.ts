import assert from "node:assert/strict";
import { userInfo } from "node:os";
import { describe, test } from "node:test";
import { completeUserEnvironment } from "./environment.ts";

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
