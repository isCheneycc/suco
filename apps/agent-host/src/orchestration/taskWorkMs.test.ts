import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import type { Command, ModelSelection } from "@suco/protocol";
import { makeTempDir } from "../temp.ts";
import { SucoTools } from "../delegation/tools.ts";
import { FakeAdapter } from "../harnesses/fake/adapter.ts";
import { ProviderRegistry } from "../harnesses/registry.ts";
import { openDatabase } from "../storage/db.ts";
import { Orchestrator } from "./orchestrator.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const GEMINI: ModelSelection = {
  provider: "gemini",
  model: "gemini-4-pro",
  effort: "high",
  speed: null,
  ultracode: false,
};

test("task workMs accumulates across follow-up generations, survives DB reopen, and works with third-party providers", async () => {
  const dir = makeTempDir("suco-workms-");
  dirs.push(dir);
  const dbPath = join(dir, "state.sqlite");

  let clock = 10_000;
  let db = openDatabase(dbPath);
  let orchestrator = new Orchestrator(db, { now: () => clock });
  let n = 0;
  const run = (command: Command) => orchestrator.dispatch({ commandId: `c${++n}`, command });

  // Register a third-party provider and verify SucoTools exposes it dynamically in schema.
  const gemini = new FakeAdapter({
    provider: "gemini",
    displayName: "Gemini CLI",
    discovery: {
      models: [
        {
          id: "gemini-4-pro",
          label: "Gemini 4 Pro",
          efforts: ["high"],
          defaultEffort: "high",
          speeds: [],
          isDefault: true,
        },
      ],
      commands: [],
      plugins: null,
    },
  });
  const providers = new ProviderRegistry([gemini], { log: () => {}, quotaIntervalMs: 0 });
  await providers.refresh("gemini");
  const tools = new SucoTools({ orchestrator, providers, log: () => {} });

  run({
    type: "thread.create",
    threadId: "root",
    projectId: null,
    title: "Root",
    model: GEMINI,
    permissionMode: "ask",
  });
  const listed = tools.list("root");
  const delegateTool = listed.find((t) => t.name === "delegate_task")!;
  const inviteTool = listed.find((t) => t.name === "invite_reply")!;
  assert.deepEqual(
    (delegateTool.inputSchema as { properties: { target: { properties: { provider: { enum: string[] } } } } })
      .properties.target.properties.provider.enum,
    ["gemini"],
  );
  assert.deepEqual(
    (inviteTool.inputSchema as { properties: { target: { properties: { provider: { enum: string[] } } } } }).properties
      .target.properties.provider.enum,
    ["gemini"],
  );

  // Generation 1: starts at 10_000, finishes at 14_200 (+4200 ms).
  run({
    type: "task.delegate",
    taskId: "task-1",
    threadId: "root",
    childThreadId: "child-1",
    title: "Analyze",
    task: "Check files",
    summary: null,
    contextMode: "task_only",
    target: GEMINI,
    permissionMode: "ask",
    projectId: null,
    needsApproval: false,
  });
  assert.equal(orchestrator.readModel.task("task-1")?.workMs, 0);

  clock = 14_200;
  const turn1 = orchestrator.readModel.activeTurn("child-1")!;
  run({
    type: "turn.markCompleted",
    threadId: "child-1",
    turnId: turn1.id,
    status: "completed",
    error: null,
    usage: null,
  });
  assert.equal(orchestrator.readModel.task("task-1")?.workMs, 4200);

  // Idle gap of 30 seconds before follow-up: must NOT be counted in workMs.
  clock = 44_200;
  run({ type: "task.followup", taskId: "task-1", messageId: "fu-1", message: "Dig deeper" });
  assert.equal(orchestrator.readModel.task("task-1")?.workMs, 4200);
  assert.equal(orchestrator.readModel.task("task-1")?.startedAt, 44_200);

  // Generation 2: runs 3500 ms then gets cancelled → total workMs = 4200 + 3500 = 7700 ms.
  clock = 47_700;
  run({ type: "task.cancel", taskId: "task-1", generation: 2 });
  assert.equal(orchestrator.readModel.task("task-1")?.workMs, 7700);

  // Close and reopen SQLite database to confirm persistence across Host restart.
  db.close();
  db = openDatabase(dbPath);
  orchestrator = new Orchestrator(db, { now: () => clock });
  assert.equal(orchestrator.readModel.task("task-1")?.workMs, 7700);
  assert.equal(orchestrator.readModel.snapshot().tasks.find((t) => t.id === "task-1")?.workMs, 7700);

  await providers.stop();
  db.close();
});

test("host.recover uses last provable turn activity rather than reboot clock; queued follow-up excludes queue wait time", () => {
  let clock = 10_000;
  const db = openDatabase(":memory:");
  const orchestrator = new Orchestrator(db, { now: () => clock });
  let n = 0;
  const run = (command: Command) => orchestrator.dispatch({ commandId: `r${++n}`, command });

  run({
    type: "thread.create",
    threadId: "root",
    projectId: null,
    title: "Root",
    model: GEMINI,
    permissionMode: "ask",
  });

  // Task A: created at 10_000, never left pending; Host recovers 1 hour later → workMs must be 0, not 3_600_000.
  run({
    type: "task.delegate",
    taskId: "task-pending",
    threadId: "root",
    childThreadId: "child-pending",
    title: "Pending",
    task: "work",
    summary: null,
    contextMode: "task_only",
    target: GEMINI,
    permissionMode: "ask",
    projectId: null,
    needsApproval: false,
  });
  // Task B: created at 10_000, started at 10_500, recorded an item at 13_500; Host recovers 1 hour later → workMs = 3500.
  run({
    type: "task.delegate",
    taskId: "task-running",
    threadId: "root",
    childThreadId: "child-running",
    title: "Running",
    task: "work",
    summary: null,
    contextMode: "task_only",
    target: GEMINI,
    permissionMode: "ask",
    projectId: null,
    needsApproval: false,
  });
  const runningTurn = orchestrator.readModel.activeTurn("child-running")!;
  clock = 10_500;
  run({
    type: "turn.markStarted",
    threadId: "child-running",
    turnId: runningTurn.id,
    nativeTurnId: "nt-1",
    conversation: null,
  });
  clock = 13_500;
  run({
    type: "item.record",
    threadId: "child-running",
    turnId: runningTurn.id,
    itemId: "i-1",
    content: { kind: "assistant_message", text: "working" },
  });

  // 1 hour passes while Host was dead, then host.recover runs.
  clock = 3_613_500;
  run({ type: "host.recover" });
  assert.equal(orchestrator.readModel.task("task-pending")?.workMs, 0);
  assert.equal(orchestrator.readModel.task("task-running")?.workMs, 3_500);

  // Follow-up queued while child is busy running a user's turn: queue wait time must NOT be counted in workMs.
  clock = 4_000_000;
  run({ type: "thread.sendMessage", threadId: "child-running", messageId: "user-1", text: "user chat in child" });
  const userTurn = orchestrator.readModel.activeTurn("child-running")!;
  clock = 4_005_000;
  run({ type: "task.followup", taskId: "task-running", messageId: "fu-queued", message: "follow up" });
  assert.equal(orchestrator.readModel.task("task-running")?.startedAt, null, "queued follow-up has not started yet");
  assert.equal(orchestrator.readModel.task("task-running")?.workMs, 3_500);

  // User turn finishes 20 seconds later → follow-up dequeues and starts at 4_025_000.
  clock = 4_025_000;
  run({
    type: "turn.markCompleted",
    threadId: "child-running",
    turnId: userTurn.id,
    status: "completed",
    error: null,
    usage: null,
  });
  assert.equal(orchestrator.readModel.task("task-running")?.startedAt, 4_025_000);
  const followupTurn = orchestrator.readModel.activeTurn("child-running")!;
  clock = 4_028_000;
  run({
    type: "turn.markCompleted",
    threadId: "child-running",
    turnId: followupTurn.id,
    status: "completed",
    error: null,
    usage: null,
  });
  assert.equal(orchestrator.readModel.task("task-running")?.workMs, 6_500, "3500 + 3000, excluding 20s queue wait");
  db.close();
});

test("nested delegation pauses outer workMs while waiting on inner task across 1-hour Host downtime", () => {
  let clock = 10_000;
  const db = openDatabase(":memory:");
  const orchestrator = new Orchestrator(db, { now: () => clock });
  let n = 0;
  const run = (command: Command) => orchestrator.dispatch({ commandId: `n${++n}`, command });

  run({
    type: "thread.create",
    threadId: "root",
    projectId: null,
    title: "Root",
    model: GEMINI,
    permissionMode: "ask",
  });
  // Outer task starts at 10_000, delegates inner task at 11_000, finishes its first turn at 12_000 (+2000 ms).
  run({
    type: "task.delegate",
    taskId: "outer",
    threadId: "root",
    childThreadId: "outer-child",
    title: "Outer",
    task: "Coordinate",
    summary: null,
    contextMode: "task_only",
    target: GEMINI,
    permissionMode: "ask",
    projectId: null,
    needsApproval: false,
  });
  const outerTurn1 = orchestrator.readModel.activeTurn("outer-child")!;
  clock = 11_000;
  run({
    type: "task.delegate",
    taskId: "inner",
    threadId: "outer-child",
    childThreadId: "inner-child",
    title: "Inner",
    task: "Sub work",
    summary: null,
    contextMode: "task_only",
    target: GEMINI,
    permissionMode: "ask",
    projectId: null,
    needsApproval: false,
  });
  clock = 12_000;
  run({
    type: "turn.markCompleted",
    threadId: "outer-child",
    turnId: outerTurn1.id,
    status: "completed",
    error: null,
    usage: null,
  });
  assert.equal(orchestrator.readModel.task("outer")?.status, "running");
  assert.equal(orchestrator.readModel.task("outer")?.workMs, 2_000);
  assert.equal(orchestrator.readModel.task("outer")?.startedAt, null, "paused while waiting on inner");

  // Host goes offline for 1 hour, then recovers and user resumes the held wake-up queue on outer-child.
  clock = 3_612_000;
  run({ type: "host.recover" });
  run({ type: "queue.resume", threadId: "outer-child" });
  assert.equal(orchestrator.readModel.task("outer")?.startedAt, 3_612_000);
  const outerWakeTurn = orchestrator.readModel.activeTurn("outer-child")!;

  // Outer works 1 second on the wake-up turn and settles → total workMs = 2000 + 1000 = 3000 (not 3_603_000).
  clock = 3_613_000;
  run({
    type: "turn.markCompleted",
    threadId: "outer-child",
    turnId: outerWakeTurn.id,
    status: "completed",
    error: null,
    usage: null,
  });
  assert.equal(orchestrator.readModel.task("outer")?.status, "completed");
  assert.equal(orchestrator.readModel.task("outer")?.workMs, 3_000);
  db.close();
});
