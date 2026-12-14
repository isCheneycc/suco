import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { Task } from "@suco/protocol";
import { failureKey } from "./liveStrip.ts";

const MODEL = { provider: "codex", model: "sol", effort: null, speed: null, ultracode: false } as const;

function task(patch: Partial<Task> = {}): Task {
  return {
    id: "t1",
    requesterThreadId: "p",
    childThreadId: "c1",
    title: "title 1",
    task: "task 1",
    context: null,
    projectId: null,
    target: MODEL,
    contextMode: "task_only",
    permissionMode: "auto",
    writeScope: null,
    scopeCheck: null,
    source: "agent",
    generation: 1,
    status: "failed",
    summary: null,
    error: null,
    outerTaskId: null,
    outerGeneration: null,
    startedAt: 1,
    workMs: 0,
    resultTurnId: null,
    ordinal: 10,
    number: 1,
    waveId: "w",
    waveTitle: "w",
    waveStartedAt: 1,
    createdAt: 1,
    updatedAt: 100,
    completedAt: 100,
    ...patch,
  };
}

describe("failureKey", () => {
  test("tracks task id, generation, and completion timestamp so re-run failures are distinct", () => {
    const first = task({ generation: 2, completedAt: 200, updatedAt: 205 });
    const rerun = task({ generation: 3, completedAt: 300, updatedAt: 305 });
    assert.equal(failureKey(first), "t1:2:200");
    assert.equal(failureKey(rerun), "t1:3:300");
    assert.notEqual(failureKey(first), failureKey(rerun));
  });

  test("falls back to updatedAt when completedAt is null", () => {
    const fallback = task({ generation: 1, completedAt: null, updatedAt: 150 });
    assert.equal(failureKey(fallback), "t1:1:150");
  });
});
