import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { type Command, DEFAULT_SETTINGS } from "@suco/protocol";
import { delegatedMode } from "../harnesses/permissions.ts";
import { openDatabase } from "../storage/db.ts";
import { THREAD_DEFAULTS } from "../testing/fixtures.ts";
import { Orchestrator } from "./orchestrator.ts";
import { CommandRejected } from "./types.ts";

const DAY = 24 * 60 * 60 * 1000;

function setup() {
  let clock = 1_000;
  const db = openDatabase(":memory:");
  const orchestrator = new Orchestrator(db, { now: () => clock });
  let n = 0;
  const run = (command: Command) => orchestrator.dispatch({ commandId: `c${++n}`, command });
  return { orchestrator, read: orchestrator.readModel, run, tick: (ms: number) => (clock += ms) };
}

describe("settings", () => {
  test("defaults until changed; a patch changes only its fields and reaches the snapshot", () => {
    const h = setup();
    assert.deepEqual(h.read.settings(), DEFAULT_SETTINGS);
    h.run({ type: "settings.update", patch: { sendKey: "mod+enter", retention: "30" } });
    assert.deepEqual(h.read.settings(), { ...DEFAULT_SETTINGS, sendKey: "mod+enter", retention: "30" });
    assert.equal(h.read.snapshot().settings.sendKey, "mod+enter");
    const before = h.orchestrator.events.headSequence();
    h.run({ type: "settings.update", patch: { sendKey: "mod+enter" } });
    assert.equal(h.orchestrator.events.headSequence(), before, "no change, no event");
    h.run({ type: "settings.update", patch: { launchView: "last" } });
    assert.equal(h.read.settings().retention, "30", "fields left out of a patch stay");
    h.run({ type: "settings.update", patch: { providerPermissionModes: { claude: "plan" } } });
    h.run({ type: "settings.update", patch: { providerPermissionModes: { codex: "auto" } } });
    assert.deepEqual(h.read.settings().providerPermissionModes, { claude: "plan", codex: "auto" });

    assert.equal(h.read.settings().titleModel, null);
    h.run({ type: "settings.update", patch: { titleModel: "off" } });
    assert.equal(h.read.settings().titleModel, "off");
    const picked = { provider: "codex", model: "gpt-6-luna", effort: "low" as const, speed: null, ultracode: false };
    h.run({ type: "settings.update", patch: { titleModel: picked } });
    assert.deepEqual(h.read.settings().titleModel, picked);
    assert.deepEqual(h.read.snapshot().settings.titleModel, picked);
    h.run({ type: "settings.update", patch: { titleModel: null } });
    assert.equal(h.read.settings().titleModel, null);
  });

  test("legacy settings row with titleModel='auto' normalizes to null without resetting other settings", () => {
    const db = openDatabase(":memory:");
    db.prepare("INSERT OR REPLACE INTO settings (id, value) VALUES (1, ?)").run(
      JSON.stringify({ ...DEFAULT_SETTINGS, sendKey: "mod+enter", titleModel: "auto" }),
    );
    const orchestrator = new Orchestrator(db, { now: () => 1_000 });
    const loaded = orchestrator.readModel.settings();
    assert.equal(loaded.titleModel, null);
    assert.equal(loaded.sendKey, "mod+enter");
  });

  test("a default project must exist", () => {
    const h = setup();
    assert.throws(
      () => h.run({ type: "settings.update", patch: { defaultProjectId: "nope" } }),
      (e: unknown) => e instanceof CommandRejected && e.code === "project_not_found",
    );
  });

  test("retention looks at the whole tree: a child used lately or pinned keeps its tree out of the archive", () => {
    const h = setup();
    h.run({ type: "settings.update", patch: { retention: "30" } });
    const child = (root: string) => {
      h.run({ type: "thread.create", threadId: root, projectId: null, title: "", ...THREAD_DEFAULTS });
      h.run({
        type: "task.delegate",
        taskId: `task-${root}`,
        threadId: root,
        childThreadId: `${root}-child`,
        title: "t",
        task: "work",
        summary: null,
        contextMode: "task_only",
        target: THREAD_DEFAULTS.model,
        permissionMode: THREAD_DEFAULTS.permissionMode,
        projectId: null,
        needsApproval: false,
      });
      finishTurns();
      return `${root}-child`;
    };
    /** Ends every running turn, and the wake-ups they start, until none runs. */
    const finishTurns = () => {
      for (let turn = h.read.activeTurns()[0]; turn; turn = h.read.activeTurns()[0]) {
        h.run({
          type: "turn.markCompleted",
          threadId: turn.threadId,
          turnId: turn.id,
          status: "completed",
          error: null,
          usage: null,
        });
      }
    };
    const idleChild = child("idle");
    const busyChild = child("busy");
    const pinnedChild = child("pinned");
    h.run({ type: "thread.setPinned", threadId: pinnedChild, pinned: true });
    h.tick(31 * DAY);
    // A turn in the child yesterday: its tree is not idle.
    h.run({ type: "thread.sendMessage", threadId: busyChild, messageId: "m-busy", text: "more" });
    finishTurns();
    h.run({ type: "threads.archiveIdle" });
    assert.notEqual(h.read.thread("idle")?.archivedAt, null);
    assert.equal(h.read.thread(idleChild)?.archivedWith, "idle");
    for (const id of ["busy", busyChild, "pinned", pinnedChild]) assert.equal(h.read.thread(id)?.archivedAt, null, id);
    // Restoring the root brings back what was archived with it, in the same commit.
    h.run({ type: "thread.unarchive", threadId: "idle", withArchivedWith: true });
    assert.equal(h.read.thread("idle")?.archivedAt, null);
    assert.equal(h.read.thread(idleChild)?.archivedAt, null);
    // Restoring counts as activity: the next sweep leaves the tree alone until it is idle again.
    h.run({ type: "threads.archiveIdle" });
    assert.equal(h.read.thread("idle")?.archivedAt, null);
    h.tick(31 * DAY);
    h.run({ type: "threads.archiveIdle" });
    assert.notEqual(h.read.thread("idle")?.archivedAt, null);
  });

  test("retention counts from when the last turn ended, not when it began", () => {
    const h = setup();
    h.run({ type: "settings.update", patch: { retention: "30" } });
    h.run({ type: "thread.create", threadId: "long", projectId: null, title: "", ...THREAD_DEFAULTS });
    h.run({ type: "thread.sendMessage", threadId: "long", messageId: "m1", text: "work" });
    h.tick(2 * 60 * 60 * 1000);
    const turn = h.read.activeTurn("long")!;
    h.run({
      type: "turn.markCompleted",
      threadId: "long",
      turnId: turn.id,
      status: "completed",
      error: null,
      usage: null,
    });
    h.tick(30 * DAY - 60 * 60 * 1000);
    h.run({ type: "threads.archiveIdle" });
    assert.equal(h.read.thread("long")?.archivedAt, null, "an hour short of 30 days after it ended");
    h.tick(2 * 60 * 60 * 1000);
    h.run({ type: "threads.archiveIdle" });
    assert.notEqual(h.read.thread("long")?.archivedAt, null);
  });

  test("retention archives idle top-level conversations with their children; pinned ones stay", () => {
    const h = setup();
    for (const id of ["old", "pinned", "fresh"])
      h.run({ type: "thread.create", threadId: id, projectId: null, title: "", ...THREAD_DEFAULTS });
    h.run({ type: "thread.setPinned", threadId: "pinned", pinned: true });
    h.tick(31 * DAY);
    h.run({ type: "thread.create", threadId: "new", projectId: null, title: "", ...THREAD_DEFAULTS });
    h.run({ type: "threads.archiveIdle" });
    assert.equal(h.read.thread("old")?.archivedAt, null, "forever by default");
    h.run({ type: "settings.update", patch: { retention: "30" } });
    h.run({ type: "threads.archiveIdle" });
    assert.notEqual(h.read.thread("old")?.archivedAt, null);
    assert.notEqual(h.read.thread("fresh")?.archivedAt, null);
    assert.equal(h.read.thread("pinned")?.archivedAt, null);
    assert.equal(h.read.thread("new")?.archivedAt, null);
  });

  test("delegated models always ask: ask, or the requester's mode when stricter", () => {
    assert.equal(delegatedMode("full", { delegationPermission: "inherit" }), "full");
    assert.equal(delegatedMode("full", { delegationPermission: "ask" }), "ask");
    assert.equal(delegatedMode("plan", { delegationPermission: "ask" }), "plan");
    assert.equal(delegatedMode("ask", { delegationPermission: "inherit" }, "full"), "full");
    assert.equal(delegatedMode("full", { delegationPermission: "ask" }, "full"), "ask");
    assert.equal(delegatedMode("full", { delegationPermission: "ask" }, "plan"), "plan");
  });
});

describe("clear local data", () => {
  test("deletes every project and conversation and resets settings; refused while a turn runs", () => {
    const h = setup();
    h.run({ type: "project.create", projectId: "p", name: "P", path: "/tmp" });
    h.run({ type: "thread.create", threadId: "a", projectId: "p", title: "", ...THREAD_DEFAULTS });
    h.run({ type: "thread.create", threadId: "b", projectId: null, title: "", ...THREAD_DEFAULTS });
    h.run({ type: "settings.update", patch: { retention: "90" } });
    h.run({ type: "thread.sendMessage", threadId: "b", messageId: "m", text: "hi" });
    assert.throws(
      () =>
        h.run({
          type: "data.clear",
          environmentId: h.orchestrator.environmentId,
          expectedScope: h.orchestrator.clearScope(),
        }),
      (e: unknown) => e instanceof CommandRejected && e.code === "threads_running",
    );
    const turn = h.read.activeTurn("b")!;
    h.run({
      type: "turn.markCompleted",
      threadId: "b",
      turnId: turn.id,
      status: "completed",
      error: null,
      usage: null,
    });
    h.run({
      type: "data.clear",
      environmentId: h.orchestrator.environmentId,
      expectedScope: h.orchestrator.clearScope(),
    });
    assert.deepEqual([h.read.threads().length, h.read.projects().length], [0, 0]);
    assert.deepEqual(h.read.settings(), DEFAULT_SETTINGS);
  });
});
