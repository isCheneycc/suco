import assert from "node:assert/strict";
import { test } from "node:test";
import { LiveSession, parseGoalCommand } from "./index.ts";

test("parseGoalCommand reads /goal as Claude Code does, for both providers", () => {
  assert.deepEqual(parseGoalCommand("/goal all tests pass"), { kind: "set", condition: "all tests pass" });
  assert.deepEqual(parseGoalCommand("  /goal  多行\n条件  "), { kind: "set", condition: "多行\n条件" });
  assert.deepEqual(parseGoalCommand("/goal"), { kind: "status" });
  assert.deepEqual(parseGoalCommand("/goal   "), { kind: "status" });
  for (const word of ["clear", "STOP", "off", "reset", "none", "Cancel"]) {
    assert.deepEqual(parseGoalCommand(`/goal ${word}`), { kind: "clear" });
  }
  // A clear word followed by more is a condition.
  assert.deepEqual(parseGoalCommand("/goal clear the cache"), { kind: "set", condition: "clear the cache" });
  assert.equal(parseGoalCommand("/goals"), null);
  assert.equal(parseGoalCommand("please /goal x"), null);
  assert.equal(parseGoalCommand("/compact"), null);
});

test("an open binding may omit a goal", () => {
  const session = LiveSession.parse({
    threadId: "t1",
    state: "open",
    runtimeInstanceId: "00000000-0000-4000-a000-000000000001",
    provider: "claude",
    appliedPermissionMode: null,
    mcpServers: null,
    plugins: null,
    suggestion: null,
  });
  assert.equal(session.goal, null);
});
