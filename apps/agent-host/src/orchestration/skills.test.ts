import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { MessageSkillMention, ModelSelection } from "@suco/protocol";
import { openDatabase } from "../storage/db.ts";
import { makeTempDir } from "../temp.ts";
import { Orchestrator } from "./orchestrator.ts";
import { CommandRejected } from "./types.ts";

const CODEX_MODEL: ModelSelection = {
  provider: "codex",
  model: "gpt-6-luna",
  effort: null,
  speed: null,
  ultracode: false,
};

const AGY_MODEL: ModelSelection = {
  provider: "antigravity",
  model: "gemini-4-hydrogen",
  effort: null,
  speed: null,
  ultracode: false,
};

function createOrchestrator(dbPath: string) {
  const db = openDatabase(dbPath);
  const orchestrator = new Orchestrator(db);
  let seq = 0;
  const run = (command: Parameters<Orchestrator["dispatch"]>[0]["command"]) =>
    orchestrator.dispatch({ commandId: `c-${++seq}`, command });
  return { db, orchestrator, readModel: orchestrator.readModel, run };
}

test("persists explicit skills across restart, distinguishes legacy undefined vs [], rebases queue.edit, and resolves queue preparing", (t) => {
  const dir = makeTempDir("suco-orch-skills-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, "state.sqlite");

  const skill: MessageSkillMention = {
    start: 4,
    end: 11,
    name: "deploy",
    identity: `file:${"a".repeat(32)}`,
    source: "repo",
    description: "Deploy app",
  };

  {
    const { db, readModel, run } = createOrchestrator(dbPath);
    run({
      type: "thread.create",
      threadId: "t1",
      projectId: null,
      title: "Skills",
      model: CODEX_MODEL,
      permissionMode: "ask",
    });

    // Reject invalid skill spans before persisting anything
    assert.throws(
      () =>
        run({
          type: "thread.sendMessage",
          threadId: "t1",
          messageId: "m-bad",
          text: "run $deploy",
          skills: [{ start: 0, end: 99, name: "deploy" }],
        }),
      (err: unknown) => err instanceof CommandRejected && err.code === "invalid_skill_mentions",
    );

    // 1. Send message with explicit skill while idle -> starts turn 1 and records item with skills
    run({
      type: "thread.sendMessage",
      threadId: "t1",
      messageId: "m-1",
      text: "run $deploy now",
      skills: [skill],
    });
    const turn1 = readModel.activeTurn("t1")!;
    const msg1 = readModel.turnInput(turn1.id);
    assert.ok(msg1 && msg1.kind === "user_message");
    assert.deepEqual(msg1.skills, [skill]);

    // 2. While turn 1 is active, queue message with skill and edit it
    run({
      type: "thread.sendMessage",
      threadId: "t1",
      messageId: "m-2",
      text: "run $deploy later",
      skills: [skill],
    });
    const queuedBefore = readModel.queue("t1");
    assert.equal(queuedBefore.length, 1);
    assert.deepEqual(queuedBefore[0]?.skills, [skill]);

    // queue.edit shifts offset by +7 ("please " prepended)
    run({
      type: "queue.edit",
      threadId: "t1",
      messageId: queuedBefore[0]!.id,
      text: "please run $deploy later",
    });
    const queuedAfter = readModel.queue("t1");
    assert.equal(queuedAfter[0]?.skills?.[0]?.start, 11);
    assert.equal(queuedAfter[0]?.skills?.[0]?.end, 18);

    // Withdraw and restore preserves skills
    const entryToRestore = queuedAfter[0]!;
    run({ type: "queue.remove", threadId: "t1", messageId: entryToRestore.id });
    run({
      type: "queue.restore",
      threadId: "t1",
      entries: [
        {
          messageId: entryToRestore.id,
          text: entryToRestore.text,
          resources: [],
          references: [],
          skills: entryToRestore.skills,
          position: entryToRestore.position,
          pauseReason: null,
        },
      ],
    });
    assert.deepEqual(readModel.queue("t1")[0]?.skills, entryToRestore.skills);

    // Complete turn 1 -> front-of-queue skill entry enters `preparing` instead of creating a turn immediately
    run({
      type: "turn.markCompleted",
      threadId: "t1",
      turnId: turn1.id,
      status: "completed",
      error: null,
      usage: null,
    });
    assert.equal(readModel.activeTurn("t1"), undefined, "skill entry must enter preparing before turn.requested");
    const prepEntry = readModel.queueEntry("m-2")!;
    assert.equal(prepEntry.preparing, true);
    const prepareId = readModel.queuePrepareId("m-2")!;
    assert.ok(prepareId);
    const thread = readModel.thread("t1")!;
    const workspace = readModel.requireWorkspace(thread.workspaceId);

    // Resolve preparing as ready -> atomically requests turn 2
    run({
      type: "queue.prepareResolved",
      threadId: "t1",
      entryId: "m-2",
      prepareId,
      targetProvider: "codex",
      workspaceId: workspace.id,
      workspaceVersion: workspace.version,
      outcome: "ready",
    });
    const turn2 = readModel.activeTurn("t1")!;
    assert.equal(readModel.turnInput(turn2.id)?.id, "m-2");
    run({
      type: "turn.markCompleted",
      threadId: "t1",
      turnId: turn2.id,
      status: "completed",
      error: null,
      usage: null,
    });

    // Send a new message with explicit skills: [] (plain hand-typed `$deploy`)
    run({
      type: "thread.sendMessage",
      threadId: "t1",
      messageId: "m-3",
      text: "hand-typed $deploy",
      skills: [],
    });
    const turn3 = readModel.activeTurn("t1")!;
    run({
      type: "turn.markCompleted",
      threadId: "t1",
      turnId: turn3.id,
      status: "completed",
      error: null,
      usage: null,
    });

    // Send a legacy-shaped message without the `skills` field
    run({
      type: "thread.sendMessage",
      threadId: "t1",
      messageId: "m-4",
      text: "legacy $deploy",
    });
    const turn4 = readModel.activeTurn("t1")!;
    run({
      type: "turn.markCompleted",
      threadId: "t1",
      turnId: turn4.id,
      status: "completed",
      error: null,
      usage: null,
    });

    // Fork from turn 1 preserves skills
    run({
      type: "thread.fork",
      threadId: "t1-fork",
      sourceThreadId: "t1",
      throughTurnId: turn1.id,
      title: "Forked",
      asChild: false,
      conversations: [],
    });

    db.close();
  }

  // Reopen DB from disk to verify persistence across restarts
  {
    const { db, readModel } = createOrchestrator(dbPath);
    const turns = readModel.turnsFrom("t1");
    assert.equal(turns.length, 4);
    const userMsgs = turns.map((turn) => readModel.turnInput(turn.id));
    assert.ok(userMsgs.every((m) => m && m.kind === "user_message"));
    assert.deepEqual(userMsgs[0]!.kind === "user_message" ? userMsgs[0]!.skills : null, [skill]);
    assert.equal(userMsgs[1]!.kind === "user_message" ? userMsgs[1]!.skills?.[0]?.start : null, 11);
    assert.deepEqual(userMsgs[2]!.kind === "user_message" ? userMsgs[2]!.skills : null, []);
    assert.equal(userMsgs[3]!.kind === "user_message" ? userMsgs[3]!.skills : null, undefined);

    const forkedTurns = readModel.turnsFrom("t1-fork");
    assert.equal(forkedTurns.length, 1);
    const forkedMsg = readModel.turnInput(forkedTurns[0]!.id);
    assert.ok(forkedMsg && forkedMsg.kind === "user_message");
    assert.deepEqual(forkedMsg.skills, [skill]);
    db.close();
  }
});

test("queue preparing supports cross-model pass-through, pauses unavailable skills without failing turns, and rejects stale revisions", (t) => {
  const dir = makeTempDir("suco-orch-skills-prepare-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { db, readModel, run } = createOrchestrator(join(dir, "state.sqlite"));
  t.after(() => db.close());

  const sharedSkill: MessageSkillMention = {
    start: 0,
    end: 7,
    name: "deploy",
    identity: `file:${"b".repeat(32)}`,
    source: "repo",
  };

  run({
    type: "thread.create",
    threadId: "t-prep",
    projectId: null,
    title: "Prepare",
    model: CODEX_MODEL,
    permissionMode: "ask",
  });
  // Start turn 1 on Codex
  run({ type: "thread.sendMessage", threadId: "t-prep", messageId: "m-1", text: "first", skills: [] });
  const turn1 = readModel.activeTurn("t-prep")!;

  // Queue skill entry + plain entry
  run({
    type: "thread.sendMessage",
    threadId: "t-prep",
    messageId: "m-skill",
    text: "$deploy now",
    skills: [sharedSkill],
  });
  run({ type: "thread.sendMessage", threadId: "t-prep", messageId: "m-plain", text: "plain follow-up", skills: [] });

  // Switch thread model to Antigravity while turn 1 runs -> NO static pause! Stays runnable for async preparing.
  run({ type: "thread.setModel", threadId: "t-prep", model: AGY_MODEL });
  assert.equal(readModel.queueEntry("m-skill")?.pauseReason, null);
  assert.equal(readModel.queueEntry("m-skill")?.pausedAt, null);

  // Completing turn 1 moves m-skill into `preparing` for Antigravity
  run({
    type: "turn.markCompleted",
    threadId: "t-prep",
    turnId: turn1.id,
    status: "completed",
    error: null,
    usage: null,
  });
  assert.equal(readModel.activeTurn("t-prep"), undefined);
  assert.equal(readModel.queueEntry("m-skill")?.preparing, true);
  const prepId1 = readModel.queuePrepareId("m-skill")!;
  assert.ok(prepId1);
  const thread = readModel.thread("t-prep")!;
  const workspace = readModel.requireWorkspace(thread.workspaceId);

  // Switching model mid-prepare cancels prepId1 and starts a fresh preparing id for Codex
  run({ type: "thread.setModel", threadId: "t-prep", model: CODEX_MODEL });
  const prepId2 = readModel.queuePrepareId("m-skill")!;
  assert.ok(prepId2 && prepId2 !== prepId1, "model switch must generate a new prepareId");
  assert.equal(readModel.queueEntry("m-skill")?.preparing, true);

  // Stale prepId1 resolution for Antigravity MUST be ignored (no-op)
  run({
    type: "queue.prepareResolved",
    threadId: "t-prep",
    entryId: "m-skill",
    prepareId: prepId1,
    targetProvider: "antigravity",
    workspaceId: workspace.id,
    workspaceVersion: workspace.version,
    outcome: "ready",
  });
  assert.equal(readModel.activeTurn("t-prep"), undefined, "stale prepareId must not start a turn");
  assert.equal(readModel.queueEntry("m-skill")?.preparing, true);

  // Unavailable outcome on current prepareId pauses m-skill with `skill_unavailable` and advances m-plain
  run({
    type: "queue.prepareResolved",
    threadId: "t-prep",
    entryId: "m-skill",
    prepareId: prepId2,
    targetProvider: "codex",
    workspaceId: workspace.id,
    workspaceVersion: workspace.version,
    outcome: "unavailable",
  });
  assert.equal(readModel.queueEntry("m-skill")?.pauseReason, "skill_unavailable");
  assert.equal(readModel.queueEntry("m-skill")?.preparing, false);
  const turn2 = readModel.activeTurn("t-prep")!;
  assert.equal(readModel.turnInput(turn2.id)?.id, "m-plain");

  // Complete turn 2, then resume m-skill -> re-enters preparing, then resolves ready -> starts turn 3
  run({
    type: "turn.markCompleted",
    threadId: "t-prep",
    turnId: turn2.id,
    status: "completed",
    error: null,
    usage: null,
  });
  run({ type: "queue.resume", threadId: "t-prep" });
  assert.equal(readModel.queueEntry("m-skill")?.preparing, true);
  assert.equal(readModel.queueEntry("m-skill")?.pauseReason, null);
  const prepId3 = readModel.queuePrepareId("m-skill")!;
  assert.ok(prepId3 && prepId3 !== prepId2);
  run({
    type: "queue.prepareResolved",
    threadId: "t-prep",
    entryId: "m-skill",
    prepareId: prepId3,
    targetProvider: "codex",
    workspaceId: workspace.id,
    workspaceVersion: workspace.version,
    outcome: "ready",
  });
  const turn3 = readModel.activeTurn("t-prep")!;
  assert.equal(readModel.turnInput(turn3.id)?.id, "m-skill");
});

test("R1-6 & R1-7: permission change cancelling preparing advances next entry, and withdraw+restore never reuses prepareId", (t) => {
  const dir = makeTempDir("suco-orch-r1-6-7-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { db, readModel, run } = createOrchestrator(join(dir, "state.sqlite"));
  t.after(() => db.close());

  run({
    type: "thread.create",
    threadId: "t-r1",
    projectId: null,
    title: "R1-6/7",
    model: CODEX_MODEL,
    permissionMode: "ask",
  });
  run({ type: "thread.sendMessage", threadId: "t-r1", messageId: "m-1", text: "first", skills: [] });
  const turn1 = readModel.activeTurn("t-r1")!;
  const skill = { start: 0, end: 6, name: "first", identity: `file:${"a".repeat(32)}` };
  run({
    type: "thread.sendMessage",
    threadId: "t-r1",
    messageId: "m-protected",
    text: "$first protected",
    skills: [skill],
    expectedPermissionMode: "ask",
  });
  run({ type: "thread.sendMessage", threadId: "t-r1", messageId: "m-next", text: "plain next", skills: [] });

  run({
    type: "turn.markCompleted",
    threadId: "t-r1",
    turnId: turn1.id,
    status: "completed",
    error: null,
    usage: null,
  });
  assert.equal(readModel.queueEntry("m-protected")?.preparing, true);

  // R1-6: Changing permissionMode pauses `m-protected` and immediately starts `m-next` instead of leaving thread idle.
  run({ type: "thread.setPermissionMode", threadId: "t-r1", permissionMode: "plan" });
  assert.equal(readModel.queueEntry("m-protected")?.pauseReason, "permission_changed");
  assert.equal(readModel.queueEntry("m-protected")?.preparing, false);
  const turn2 = readModel.activeTurn("t-r1")!;
  assert.equal(readModel.turnInput(turn2.id)?.id, "m-next", "subsequent runnable queue entry must start immediately");

  // Complete turn 2, queue & withdraw a preparing entry, then restore with the EXACT same entryId (R1-7).
  run({
    type: "thread.sendMessage",
    threadId: "t-r1",
    messageId: "m-reused",
    text: "$first original",
    skills: [skill],
  });
  run({
    type: "turn.markCompleted",
    threadId: "t-r1",
    turnId: turn2.id,
    status: "completed",
    error: null,
    usage: null,
  });
  const oldPrepId = readModel.queuePrepareId("m-reused")!;
  assert.ok(oldPrepId);
  run({ type: "queue.remove", threadId: "t-r1", messageId: "m-reused" });
  const otherSkill = { start: 0, end: 6, name: "other", identity: `file:${"b".repeat(32)}` };
  run({
    type: "queue.restore",
    threadId: "t-r1",
    entries: [
      {
        messageId: "m-reused",
        text: "$other restored",
        resources: [],
        references: [],
        skills: [otherSkill],
        position: 1,
        pauseReason: null,
      },
    ],
  });
  const newPrepId = readModel.queuePrepareId("m-reused")!;
  assert.ok(newPrepId && newPrepId !== oldPrepId, "restored entry with same id must receive a unique prepareId");
  const ws = readModel.requireWorkspace(readModel.thread("t-r1")!.workspaceId);
  // Old prepareId resolution MUST be ignored and NEVER dispatch the restored entry!
  run({
    type: "queue.prepareResolved",
    threadId: "t-r1",
    entryId: "m-reused",
    prepareId: oldPrepId,
    targetProvider: "codex",
    workspaceId: ws.id,
    workspaceVersion: ws.version,
    outcome: "ready",
  });
  assert.equal(
    readModel.activeTurn("t-r1"),
    undefined,
    "stale prepareId from withdrawn entry must not start restored entry",
  );
  assert.equal(readModel.queueEntry("m-reused")?.preparing, true);

  // R1-15: check_failed pauses with `skill_check_failed` (distinct from `skill_unavailable`)
  run({
    type: "queue.prepareResolved",
    threadId: "t-r1",
    entryId: "m-reused",
    prepareId: newPrepId,
    targetProvider: "codex",
    workspaceId: ws.id,
    workspaceVersion: ws.version,
    outcome: "check_failed",
  });
  assert.equal(readModel.queueEntry("m-reused")?.pauseReason, "skill_check_failed");
});

test("queue.markSteerFailed with pauseReason skill_unavailable pauses entry instead of looping auto-dispatch", (t) => {
  const dir = makeTempDir("suco-orch-steer-skill-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { db, readModel, run } = createOrchestrator(join(dir, "state.sqlite"));
  t.after(() => db.close());

  run({
    type: "thread.create",
    threadId: "t-steer",
    projectId: null,
    title: "Steer",
    model: CODEX_MODEL,
    permissionMode: "ask",
  });
  run({ type: "thread.sendMessage", threadId: "t-steer", messageId: "m-1", text: "running", skills: [] });
  run({
    type: "thread.sendMessage",
    threadId: "t-steer",
    messageId: "m-steer",
    text: "$deploy now",
    skills: [{ start: 0, end: 7, name: "deploy" }],
    steer: true,
  });
  assert.equal(readModel.queueEntry("m-steer")?.steering, true);

  run({
    type: "queue.markSteerFailed",
    threadId: "t-steer",
    messageId: "m-steer",
    pauseReason: "skill_unavailable",
  });
  const after = readModel.queueEntry("m-steer")!;
  assert.equal(after.steering, false);
  assert.equal(after.preparing, false);
  assert.equal(after.pauseReason, "skill_unavailable");
});

test("reads legacy v37 persisted SQLite skill mentions and skill_provider_changed rows cleanly", (t) => {
  const dir = makeTempDir("suco-orch-legacy-v37-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, "state.sqlite");
  const { db, readModel, run } = createOrchestrator(dbPath);
  t.after(() => db.close());

  run({
    type: "thread.create",
    threadId: "t-leg",
    projectId: null,
    title: "Legacy",
    model: CODEX_MODEL,
    permissionMode: "ask",
  });
  run({ type: "thread.sendMessage", threadId: "t-leg", messageId: "m-1", text: "running", skills: [] });
  const turn1 = readModel.activeTurn("t-leg")!;

  const fileId = `file:${"c".repeat(32)}`;
  // Inject a legacy v37 item content directly into SQLite
  db.prepare("UPDATE items SET content = ? WHERE id = ?").run(
    JSON.stringify({
      kind: "user_message",
      text: "/deploy check",
      resources: [],
      origin: "user",
      taskId: null,
      references: [],
      skills: [
        {
          start: 0,
          end: 7,
          name: "deploy",
          display: { description: "Old desc" },
          invocation: { kind: "skill", source: "project", provider: "antigravity", identity: fileId },
        },
      ],
    }),
    readModel.turnInput(turn1.id)!.id,
  );
  // Inject a legacy v37 queue_entries row with skill_provider_changed
  db.prepare(
    `INSERT INTO queue_entries
       (id, thread_id, text, resources, position, steering, preparing, prepare_id, paused_at, pause_reason, created_at, origin, task_id, generation, message_references, skill_mentions)
     VALUES ('q-leg', 't-leg', '@.agents/skills/ext/SKILL.md go', '[]', 1, 0, 0, NULL, 100, 'skill_provider_changed', 100, 'user', NULL, NULL, '[]', ?)`,
  ).run(
    JSON.stringify([
      {
        start: 0,
        end: 28,
        name: "ext",
        invocation: { kind: "skillFile", path: ".agents/skills/ext/SKILL.md", source: "project", identity: fileId },
      },
    ]),
  );

  const msg = readModel.turnInput(turn1.id)!;
  assert.ok(msg.kind === "user_message");
  assert.deepEqual(msg.skills, [
    { start: 0, end: 7, name: "deploy", identity: fileId, source: "project", description: "Old desc" },
  ]);

  const queued = readModel.queueEntry("q-leg")!;
  assert.equal(queued.pauseReason, "skill_unavailable");
  assert.deepEqual(queued.skills, [{ start: 0, end: 28, name: "ext", identity: fileId, source: "project" }]);
});
