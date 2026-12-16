import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { MessageSkillMention, ModelSelection } from "@suco/protocol";
import { openDatabase } from "../storage/db.ts";
import { makeTempDir } from "../temp.ts";
import { Orchestrator } from "./orchestrator.ts";
import { CommandRejected } from "./types.ts";

const MODEL: ModelSelection = {
  provider: "codex",
  model: "gpt-6-luna",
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

test("persists explicit skills across restart, distinguishes legacy undefined vs [], rebases queue.edit, and preserves through restore and fork", (t) => {
  const dir = makeTempDir("suco-orch-skills-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, "state.sqlite");

  const skill: MessageSkillMention = {
    start: 4,
    end: 11,
    name: "deploy",
    display: { description: "Deploy app" },
    invocation: { kind: "skill", source: "repo", provider: "codex" },
  };

  {
    const { db, readModel, run } = createOrchestrator(dbPath);
    run({
      type: "thread.create",
      threadId: "t1",
      projectId: null,
      title: "Skills",
      model: MODEL,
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
          skills: [{ start: 0, end: 99, name: "deploy", invocation: { kind: "skill" } }],
        }),
      (err: unknown) => err instanceof CommandRejected && err.code === "invalid_skill_mentions",
    );

    // 1. Send message with explicit skill -> starts turn 1 and records item with skills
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

    // Complete turn 1 -> drains queued entry 2 into turn 2
    run({
      type: "turn.markCompleted",
      threadId: "t1",
      turnId: turn1.id,
      status: "completed",
      error: null,
      usage: null,
    });
    const turn2 = readModel.activeTurn("t1")!;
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

    // Send a legacy-shaped message without the `skills` field (simulating old client/event)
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
    assert.deepEqual(
      userMsgs[2]!.kind === "user_message" ? userMsgs[2]!.skills : null,
      [],
      "explicit empty skills[] preserved",
    );
    assert.equal(
      userMsgs[3]!.kind === "user_message" ? userMsgs[3]!.skills : null,
      undefined,
      "legacy missing skills stays undefined",
    );

    const forkedTurns = readModel.turnsFrom("t1-fork");
    assert.equal(forkedTurns.length, 1);
    const forkedMsg = readModel.turnInput(forkedTurns[0]!.id);
    assert.ok(forkedMsg && forkedMsg.kind === "user_message");
    assert.deepEqual(forkedMsg.skills, [{ ...skill, invocation: { ...skill.invocation, provider: "codex" } }]);
    db.close();
  }
});

test("R1-2: switching thread provider pauses queued skill entries and blocks dequeue, resume, sendNow, and restore from crossing providers", (t) => {
  const dir = makeTempDir("suco-orch-skills-switch-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { db, readModel, run } = createOrchestrator(join(dir, "state.sqlite"));
  t.after(() => db.close());

  const AGY_MODEL: ModelSelection = {
    provider: "antigravity",
    model: "gemini-4-hydrogen",
    effort: null,
    speed: null,
    ultracode: false,
  };
  const codexSkill: MessageSkillMention = {
    start: 0,
    end: 7,
    name: "deploy",
    invocation: { kind: "skill", source: "repo", provider: "codex" },
  };

  run({
    type: "thread.create",
    threadId: "t-switch",
    projectId: null,
    title: "Switch",
    model: MODEL,
    permissionMode: "ask",
  });
  // Start turn 1 on Codex
  run({ type: "thread.sendMessage", threadId: "t-switch", messageId: "m-1", text: "first", skills: [] });
  const turn1 = readModel.activeTurn("t-switch")!;

  // Queue message with Codex skill and another plain message
  run({
    type: "thread.sendMessage",
    threadId: "t-switch",
    messageId: "m-skill",
    text: "$deploy now",
    skills: [codexSkill],
  });
  run({ type: "thread.sendMessage", threadId: "t-switch", messageId: "m-plain", text: "plain follow-up", skills: [] });

  // Switch thread model to Antigravity while turn 1 runs -> skill entry immediately pauses, plain entry stays runnable
  run({ type: "thread.setModel", threadId: "t-switch", model: AGY_MODEL });
  assert.equal(readModel.queueEntry("m-skill")?.pauseReason, "skill_provider_changed");
  assert.equal(readModel.queueEntry("m-plain")?.pauseReason, null);

  // Completing turn 1 runs m-plain on Antigravity and leaves m-skill paused (never dispatches Codex skill to Antigravity!)
  run({
    type: "turn.markCompleted",
    threadId: "t-switch",
    turnId: turn1.id,
    status: "completed",
    error: null,
    usage: null,
  });
  const turn2 = readModel.activeTurn("t-switch")!;
  assert.equal(readModel.turnInput(turn2.id)?.id, "m-plain");
  assert.equal(turn2.model.provider, "antigravity");
  assert.equal(readModel.queueEntry("m-skill")?.pauseReason, "skill_provider_changed");

  // Complete turn 2 -> thread is now idle on Antigravity
  run({
    type: "turn.markCompleted",
    threadId: "t-switch",
    turnId: turn2.id,
    status: "completed",
    error: null,
    usage: null,
  });

  // queue.resume and queue.sendNow must NOT send m-skill to Antigravity
  run({ type: "queue.resume", threadId: "t-switch" });
  assert.equal(readModel.activeTurn("t-switch"), undefined);
  assert.equal(readModel.queueEntry("m-skill")?.pauseReason, "skill_provider_changed");
  assert.throws(
    () => run({ type: "queue.sendNow", threadId: "t-switch", messageId: "m-skill" }),
    (err: unknown) => err instanceof CommandRejected && err.code === "invalid_skill_mentions",
  );

  // Withdraw and restore on Antigravity -> stays paused as skill_provider_changed
  const saved = readModel.queueEntry("m-skill")!;
  run({ type: "queue.remove", threadId: "t-switch", messageId: "m-skill" });
  run({
    type: "queue.restore",
    threadId: "t-switch",
    entries: [
      {
        messageId: saved.id,
        text: saved.text,
        resources: [],
        references: [],
        skills: saved.skills,
        position: saved.position,
        pauseReason: null,
      },
    ],
  });
  assert.equal(readModel.queueEntry("m-skill")?.pauseReason, "skill_provider_changed");

  // Switching back to Codex allows resuming and running m-skill on Codex
  run({ type: "thread.setModel", threadId: "t-switch", model: MODEL });
  run({ type: "queue.resume", threadId: "t-switch" });
  const turn3 = readModel.activeTurn("t-switch");
  assert.ok(turn3);
  assert.equal(turn3.model.provider, "codex");
  assert.equal(readModel.turnInput(turn3.id)?.id, "m-skill");
});

test("R1-2: queue.edit and queue.restore preserve provider binding and pause unbound skills on switch", (t) => {
  const dir = makeTempDir("suco-orch-skills-edit-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { db, readModel, run } = createOrchestrator(join(dir, "state.sqlite"));
  t.after(() => db.close());

  const AGY_MODEL: ModelSelection = {
    provider: "antigravity",
    model: "gemini-4-hydrogen",
    effort: null,
    speed: null,
    ultracode: false,
  };

  run({
    type: "thread.create",
    threadId: "t-edit",
    projectId: null,
    title: "Edit",
    model: MODEL,
    permissionMode: "ask",
  });
  run({ type: "thread.sendMessage", threadId: "t-edit", messageId: "m-1", text: "busy", skills: [] });
  run({
    type: "thread.sendMessage",
    threadId: "t-edit",
    messageId: "m-q",
    text: "$deploy",
    skills: [{ start: 0, end: 7, name: "deploy", invocation: { kind: "skill" } }],
  });

  // queue.edit supplying skills without `provider` must preserve the bound Codex provider
  run({
    type: "queue.edit",
    threadId: "t-edit",
    messageId: "m-q",
    text: "run $deploy",
    skills: [{ start: 4, end: 11, name: "deploy", invocation: { kind: "skill" } }],
  });
  assert.equal(readModel.queueEntry("m-q")?.skills?.[0]?.invocation.provider, "codex");

  // Switching to Antigravity MUST pause m-q
  run({ type: "thread.setModel", threadId: "t-edit", model: AGY_MODEL });
  assert.equal(readModel.queueEntry("m-q")?.pauseReason, "skill_provider_changed");

  // queue.restore supplying skills without `provider` MUST restore paused as skill_provider_changed
  run({ type: "queue.remove", threadId: "t-edit", messageId: "m-q" });
  run({
    type: "queue.restore",
    threadId: "t-edit",
    entries: [
      {
        messageId: "m-q-restored",
        text: "/deploy",
        resources: [],
        references: [],
        skills: [{ start: 0, end: 7, name: "deploy", invocation: { kind: "skill" } }],
        position: 1,
        pauseReason: null,
      },
    ],
  });
  assert.equal(readModel.queueEntry("m-q-restored")?.pauseReason, "skill_provider_changed");

  // R1-2 combo: switching to Claude and calling queue.edit with omitted `provider` must NOT auto-bind to Claude
  const CLAUDE_MODEL: ModelSelection = {
    provider: "claude",
    model: "claude-sonnet-4-6",
    effort: null,
    speed: null,
    ultracode: false,
  };
  run({ type: "thread.setModel", threadId: "t-edit", model: CLAUDE_MODEL });
  run({
    type: "queue.edit",
    threadId: "t-edit",
    messageId: "m-q-restored",
    text: "run /deploy",
    skills: [{ start: 4, end: 11, name: "deploy", invocation: { kind: "skill" } }],
  });
  assert.equal(readModel.queueEntry("m-q-restored")?.skills?.[0]?.invocation.provider, undefined);

  // Complete active turn so queue could dispatch if unpaused; queue.resume must keep m-q-restored paused
  const active = readModel.activeTurn("t-edit")!;
  run({
    type: "turn.markCompleted",
    threadId: "t-edit",
    turnId: active.id,
    status: "completed",
    error: null,
    usage: null,
  });
  run({ type: "queue.resume", threadId: "t-edit" });
  assert.equal(readModel.activeTurn("t-edit"), undefined);
  assert.equal(readModel.queueEntry("m-q-restored")?.pauseReason, "skill_provider_changed");

  // R1-2 mixed-provider combo: restoring two skills bound to different providers (claude + antigravity),
  // switching to claude, and editing with omitted providers must NOT silently rebind both to claude.
  run({ type: "queue.remove", threadId: "t-edit", messageId: "m-q-restored" });
  run({ type: "thread.setModel", threadId: "t-edit", model: MODEL });
  run({
    type: "queue.restore",
    threadId: "t-edit",
    entries: [
      {
        messageId: "m-q-mixed",
        text: "/a /b",
        resources: [],
        references: [],
        skills: [
          { start: 0, end: 2, name: "a", invocation: { kind: "skill", provider: "claude" } },
          { start: 3, end: 5, name: "b", invocation: { kind: "skill", provider: "antigravity" } },
        ],
        position: 1,
        pauseReason: null,
      },
    ],
  });
  assert.equal(readModel.queueEntry("m-q-mixed")?.pauseReason, "skill_provider_changed");
  run({ type: "thread.setModel", threadId: "t-edit", model: CLAUDE_MODEL });
  run({
    type: "queue.edit",
    threadId: "t-edit",
    messageId: "m-q-mixed",
    text: "run /a /b",
    skills: [
      { start: 4, end: 6, name: "a", invocation: { kind: "skill" } },
      { start: 7, end: 9, name: "b", invocation: { kind: "skill" } },
    ],
  });
  assert.equal(readModel.queueEntry("m-q-mixed")?.skills?.[0]?.invocation.provider, undefined);
  assert.equal(readModel.queueEntry("m-q-mixed")?.skills?.[1]?.invocation.provider, undefined);
  run({ type: "queue.resume", threadId: "t-edit" });
  assert.equal(readModel.activeTurn("t-edit"), undefined);
  assert.equal(readModel.queueEntry("m-q-mixed")?.pauseReason, "skill_provider_changed");
});
