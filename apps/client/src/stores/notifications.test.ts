import assert from "node:assert/strict";
import { test } from "node:test";
import type { ProviderSnapshot, RuntimeRequest, TaskStatus } from "@suco/protocol";
import { tr, trPlural } from "./i18n.ts";
import {
  type ActivityInput,
  type ActivityMemory,
  createNotificationPrefsStorageController,
  DEFAULT_NOTIFICATION_PREFS,
  type EndedTurns,
  isReplayBaseline,
  noteId,
  noteTarget,
  parseNotificationPrefs,
  parseNotificationPrefsStorage,
  type QuotaMemory,
  serializeNotificationPrefsStorage,
  shouldShow,
  watchActivity,
  watchQuota,
} from "./notifications.ts";

type TurnIn = { id: string; threadId: string; taskId?: string | null; stopped?: boolean };
type RequestIn = { id: string; threadId: string; kind?: RuntimeRequest["kind"] };
type TaskIn = { id: string; status: TaskStatus; generation?: number; number?: number };

function input(parts: { turns?: TurnIn[]; requests?: RequestIn[]; tasks?: TaskIn[] } = {}): ActivityInput {
  return {
    threads: new Map([
      ["t1", { title: "修登录页" }],
      ["t2", { title: "" }],
    ]),
    activeTurns: new Map(
      (parts.turns ?? []).map((t) => [
        t.threadId,
        { id: t.id, threadId: t.threadId, taskId: t.taskId ?? null, interruptRequestedAt: t.stopped ? 1 : null },
      ]),
    ),
    pendingRequests: new Map(
      (parts.requests ?? []).map((r) => [
        r.threadId,
        [
          {
            id: r.id,
            threadId: r.threadId,
            status: "pending" as const,
            request: { kind: r.kind ?? "tool_approval" } as RuntimeRequest,
          },
        ],
      ]),
    ),
    tasks: new Map(
      (parts.tasks ?? []).map((t) => [
        t.id,
        {
          id: t.id,
          requesterThreadId: "t1",
          title: "写测试",
          number: t.number ?? 3,
          generation: t.generation ?? 1,
          status: t.status,
        },
      ]),
    ),
  };
}

const none: EndedTurns = new Map();
const ended = (turnId: string, status: "completed" | "interrupted" | "failed", error: string | null = null) =>
  new Map([[turnId, { status, error }]]);

/** Runs the looks in order from the baseline; the notes of each after it. */
function run(...looks: { in: ActivityInput; ended?: EndedTurns }[]) {
  let memory: ActivityMemory | null = null;
  const out: ReturnType<typeof watchActivity>[] = [];
  for (const look of looks) {
    const change = watchActivity(memory, look.in, look.ended ?? none);
    memory = change.memory;
    out.push(change);
  }
  return out;
}

test("the baseline tells nothing; a run seen running that ends by itself is told once", () => {
  const [base, running, done, again] = run(
    { in: input({ turns: [{ id: "u0", threadId: "t2" }], requests: [{ id: "r0", threadId: "t1" }] }) },
    {
      in: input({
        turns: [
          { id: "u0", threadId: "t2" },
          { id: "u1", threadId: "t1" },
        ],
      }),
    },
    { in: input({ turns: [{ id: "u0", threadId: "t2" }] }), ended: ended("u1", "completed") },
    { in: input({ turns: [{ id: "u0", threadId: "t2" }] }), ended: ended("u1", "completed") },
  );
  assert.deepEqual(base!.notes, [], "what was there at the start is not news");
  assert.deepEqual(running!.notes, []);
  assert.deepEqual(done!.notes, [
    {
      id: noteId("done", { kind: "thread", threadId: "t1" }),
      kind: "done",
      title: tr("notifications.runCompleted"),
      body: "修登录页",
    },
  ]);
  assert.deepEqual(again!.notes, [], "told once");
  // A run that was running at the start is told when it ends; an untitled conversation reads as a new one.
  const [, end] = run(
    { in: input({ turns: [{ id: "u0", threadId: "t2" }] }) },
    { in: input(), ended: ended("u0", "failed", "429 rate limited") },
  );
  assert.equal(end!.notes.length, 1);
  assert.equal(end!.notes[0]!.kind, "done");
  assert.equal(end!.notes[0]!.title, tr("notifications.runFailed"));
  assert.ok(end!.notes[0]!.body.includes(tr("session.untitled")));
  assert.ok(end!.notes[0]!.body.includes("429 rate limited"));
});

test("runs the user stopped, delegated tasks' runs and runs ended out of sight are not told", () => {
  const stopped = run(
    { in: input() },
    { in: input({ turns: [{ id: "u1", threadId: "t1" }] }) },
    { in: input({ turns: [{ id: "u1", threadId: "t1", stopped: true }] }) },
    { in: input(), ended: ended("u1", "completed") },
  );
  assert.deepEqual(stopped.at(-1)!.notes, [], "stop pressed, even if it then completed");
  const interrupted = run(
    { in: input() },
    { in: input({ turns: [{ id: "u1", threadId: "t1" }] }) },
    { in: input(), ended: ended("u1", "interrupted") },
  );
  assert.deepEqual(interrupted.at(-1)!.notes, []);
  const task = run(
    { in: input() },
    { in: input({ turns: [{ id: "u1", threadId: "t2", taskId: "k1" }] }) },
    { in: input(), ended: ended("u1", "completed") },
  );
  assert.deepEqual(task.at(-1)!.notes, [], "the task says it");
  // A reconnect's snapshot: the run is gone with no event telling how it ended.
  const unknown = run({ in: input() }, { in: input({ turns: [{ id: "u1", threadId: "t1" }] }) }, { in: input() });
  assert.deepEqual(unknown.at(-1)!.notes, []);
  assert.equal(unknown.at(-1)!.memory.turns.size, 0, "let go");
  // Started and ended while away: never seen running.
  const unseen = run({ in: input() }, { in: input(), ended: ended("u9", "completed") });
  assert.deepEqual(unseen.at(-1)!.notes, []);
});

test("each request is told once while it waits, and taken back when it no longer does", () => {
  const [, first, replay, gone] = run(
    { in: input({ requests: [{ id: "r0", threadId: "t1" }] }) },
    {
      in: input({
        requests: [
          { id: "r0", threadId: "t1" },
          { id: "r1", threadId: "t2", kind: "elicitation" },
        ],
      }),
    },
    // A reconnect's snapshot with the same requests: nothing again.
    {
      in: input({
        requests: [
          { id: "r0", threadId: "t1" },
          { id: "r1", threadId: "t2", kind: "elicitation" },
        ],
      }),
    },
    { in: input({ requests: [{ id: "r0", threadId: "t1" }] }) },
  );
  const r1 = noteId("decision", { kind: "thread", threadId: "t2" }, "r1");
  assert.equal(first!.notes.length, 1);
  assert.equal(first!.notes[0]!.id, r1);
  assert.equal(first!.notes[0]!.kind, "decision");
  assert.equal(first!.notes[0]!.title, tr("notifications.decisionNeeded"));
  assert.ok(first!.notes[0]!.body.includes(tr("session.untitled")));
  assert.ok(first!.notes[0]!.body.includes(tr("requests.notify.question")));
  assert.deepEqual(replay!.notes, []);
  assert.deepEqual(replay!.withdrawn, []);
  assert.deepEqual(gone!.notes, []);
  assert.deepEqual(gone!.withdrawn, [r1]);
});

test("a delegation is told when a generation seen running completes or fails, once", () => {
  const looks = run(
    {
      in: input({
        tasks: [
          { id: "k0", status: "completed" },
          { id: "k1", status: "running" },
        ],
      }),
    },
    {
      in: input({
        tasks: [
          { id: "k0", status: "completed" },
          { id: "k1", status: "completed" },
        ],
      }),
    },
    // The snapshot after a reconnect has it completed still.
    {
      in: input({
        tasks: [
          { id: "k0", status: "completed" },
          { id: "k1", status: "completed" },
        ],
      }),
    },
    // A follow-up: the next generation runs, then fails.
    { in: input({ tasks: [{ id: "k1", status: "running", generation: 2 }] }) },
    { in: input({ tasks: [{ id: "k1", status: "failed", generation: 2 }] }) },
    { in: input({ tasks: [{ id: "k2", status: "running" }] }) },
    { in: input({ tasks: [{ id: "k2", status: "cancelled" }] }) },
  );
  const told = looks.map((l) => l.notes.map((n) => `${n.title}|${n.body}|${n.id}`));
  const t1 = noteId("done", { kind: "thread", threadId: "t1" });
  assert.deepEqual(told, [
    [],
    [`${tr("notifications.delegationCompleted")}|#3 写测试|${t1}`],
    [],
    [],
    [`${tr("notifications.delegationFailed")}|#3 写测试|${t1}`],
    [],
    [],
  ]);
});

test("a notification's id says what pressing it opens", () => {
  const id = noteId("decision", { kind: "thread", threadId: "a/b c" }, "r/1");
  assert.deepEqual(noteTarget(id), { kind: "thread", threadId: "a/b c", requestId: "r/1" });
  assert.deepEqual(noteTarget(noteId("quota", { kind: "quota" }, "claude/five_hour/")), { kind: "quota" });
  assert.equal(noteTarget("other"), null);
  assert.equal(noteTarget("suco/done//"), null, "a conversation's notification names it");
  assert.equal(noteTarget("suco/%E0/x/"), null);
});

const snapshot = (provider: "claude" | "codex", percents: number[]): Pick<ProviderSnapshot, "provider" | "quota"> => ({
  provider,
  quota: {
    state: "ok",
    plan: null,
    credits: null,
    updatedAt: 0,
    windows: percents.map((usedPercent, i) => ({
      id: `w${i}`,
      durationMins: 300,
      usedPercent,
      resetsAt: null,
      scope: null,
    })),
  },
});

const quotaNote = (provider: "claude" | "codex", name: string, percent: number) => ({
  id: noteId("quota", { kind: "quota" }, `${provider}/w0/`),
  kind: "quota" as const,
  title: tr("notifications.quotaAlert"),
  body: tr("notifications.quotaUsedBody", {
    provider: name,
    window: trPlural("quota.windowHours.one", "quota.windowHours.other", 5),
    percent,
  }),
});

test("a quota window is told once per level it passes, again only after falling well under it", () => {
  let memory: QuotaMemory = new Map();
  const look = (snapshots: Pick<ProviderSnapshot, "provider" | "quota">[] | null) => {
    const change = watchQuota(memory, snapshots);
    memory = change.memory;
    return change.notes;
  };
  assert.deepEqual(look([snapshot("claude", [90])]), [], "the baseline, already past 80 %");
  assert.deepEqual(look([snapshot("claude", [91])]), []);
  assert.deepEqual(look([snapshot("claude", [96])]), [quotaNote("claude", "Claude", 96)]);
  assert.deepEqual(look([snapshot("claude", [94])]), [], "under 95 % but not well under");
  assert.deepEqual(look([snapshot("claude", [97])]), [], "no repeats around the line");
  assert.deepEqual(look(null), [], "not known yet: nothing");
  assert.deepEqual(
    look([{ provider: "claude", quota: { state: "unavailable", message: "x", updatedAt: 0 } }]),
    [],
    "could not be read: kept",
  );
  assert.deepEqual(look([snapshot("claude", [97])]), [], "what was told is still known");
  // The window resets, then fills again.
  assert.deepEqual(look([snapshot("claude", [5])]), []);
  assert.deepEqual(look([snapshot("claude", [81]), snapshot("codex", [10])]), [quotaNote("claude", "Claude", 81)]);
  assert.deepEqual(look([snapshot("claude", [79]), snapshot("codex", [10])]), []);
  assert.deepEqual(look([snapshot("claude", [82]), snapshot("codex", [99])]), [quotaNote("codex", "Codex", 99)]);
});

test("notification settings read back with their defaults, and say when one shows", () => {
  assert.deepEqual(parseNotificationPrefs(null), DEFAULT_NOTIFICATION_PREFS);
  assert.deepEqual(parseNotificationPrefs({ quota: false, sound: "no" }), {
    ...DEFAULT_NOTIFICATION_PREFS,
    quota: false,
  });
  assert.equal(shouldShow("done", DEFAULT_NOTIFICATION_PREFS, true), false, "in front: not by default");
  assert.equal(shouldShow("done", DEFAULT_NOTIFICATION_PREFS, false), true);
  assert.equal(shouldShow("done", { ...DEFAULT_NOTIFICATION_PREFS, onlyInBackground: false }, true), true);
  assert.equal(shouldShow("quota", { ...DEFAULT_NOTIFICATION_PREFS, quota: false }, false), false);
});

test("baseline mode during reconnect replay (including final sequence === head) suppresses offline notes and withdraws resolved requests", () => {
  const r0 = noteId("decision", { kind: "thread", threadId: "t1" }, "r0");
  // Before disconnect: live at sequence 5, generation 1, one turn running and one approval open.
  const initial = watchActivity(
    null,
    input({
      turns: [{ id: "turn-1", threadId: "t1" }],
      requests: [{ id: "r0", threadId: "t1" }],
      tasks: [{ id: "k1", status: "running" }],
    }),
    none,
    isReplayBaseline(5, { head: 5, generation: 1 }, -1),
  );
  let lastGen = 1;

  // Reconnect with a single offline event (sequence 6 === head 6): subscribed bumps generation to 2.
  const subSync = { head: 6, generation: 2 };
  const onSubBaseline = isReplayBaseline(5, subSync, lastGen);
  assert.equal(onSubBaseline, true);
  lastGen = subSync.generation;
  const afterSub = watchActivity(
    initial.memory,
    input({
      turns: [{ id: "turn-1", threadId: "t1" }],
      requests: [{ id: "r0", threadId: "t1" }],
      tasks: [{ id: "k1", status: "running" }],
    }),
    none,
    onSubBaseline,
  );
  assert.deepEqual(afterSub.notes, []);

  // Final replayed event arrives at sequence === head (6): markLoaded marks caughtUp=true, yet baseline MUST remain true.
  const finalReplayBaseline = isReplayBaseline(6, subSync, lastGen);
  assert.equal(finalReplayBaseline, true, "sequence === head belongs to replay baseline");
  lastGen = subSync.generation;
  const endedOffline: EndedTurns = new Map([["turn-1", { status: "completed", error: null }]]);
  const duringReplay = watchActivity(
    afterSub.memory,
    input({ tasks: [{ id: "k1", status: "completed" }] }),
    endedOffline,
    finalReplayBaseline,
  );
  assert.deepEqual(duringReplay.notes, [], "offline turn & delegation completion at sequence === head must not notify");
  assert.deepEqual(duringReplay.withdrawn, [r0], "stale approval resolved offline is still withdrawn");

  // First live event after head (sequence 7 === head + 1) notifies normally.
  const liveBaseline = isReplayBaseline(7, subSync, lastGen);
  assert.equal(liveBaseline, false, "sequence > head is live");
  const live = watchActivity(
    duringReplay.memory,
    input({ requests: [{ id: "r2", threadId: "t1" }] }),
    none,
    liveBaseline,
  );
  assert.equal(live.notes.length, 1);
  assert.equal(live.notes[0]?.kind, "decision");
});

/** `input` with the side chat `s1` of `t1`. */
function withSide(parts: Parameters<typeof input>[0]): ActivityInput {
  const base = input(parts);
  const threads = new Map(base.threads);
  threads.set("s1", { title: "旁聊问题", origin: "side", parentThreadId: "t1" });
  return { ...base, threads };
}

test("a side chat's run is not told; its request opens the conversation it was opened from", () => {
  const [, done] = run(
    { in: withSide({ turns: [{ id: "u1", threadId: "s1" }] }) },
    { in: withSide({}), ended: ended("u1", "completed") },
  );
  assert.deepEqual(done!.notes, []);
  const [, asked] = run({ in: withSide({}) }, { in: withSide({ requests: [{ id: "r1", threadId: "s1" }] }) });
  assert.equal(asked!.notes.length, 1);
  assert.ok(asked!.notes[0]!.body.includes("修登录页"));
  assert.ok(asked!.notes[0]!.body.includes(tr("requests.notify.approval")));
  assert.deepEqual(noteTarget(asked!.notes[0]!.id), { kind: "thread", threadId: "t1", requestId: "r1" });
});

test("S-01: suco.notifications envelope round-trips prefs and defaults, rejects legacy unversioned JSON, and detects newer versions", () => {
  assert.deepEqual(parseNotificationPrefsStorage(null), { status: "missing", prefs: DEFAULT_NOTIFICATION_PREFS });

  const custom = { ...DEFAULT_NOTIFICATION_PREFS, quota: false, sound: false, onlyInBackground: false };
  const raw = serializeNotificationPrefsStorage(custom);
  assert.deepEqual(JSON.parse(raw), { schemaVersion: 1, ...custom });
  assert.deepEqual(parseNotificationPrefsStorage(raw), { status: "ok", prefs: custom });

  // Resetting defaults still writes schemaVersion 1 envelope.
  const resetRaw = serializeNotificationPrefsStorage(DEFAULT_NOTIFICATION_PREFS);
  assert.deepEqual(JSON.parse(resetRaw), { schemaVersion: 1, ...DEFAULT_NOTIFICATION_PREFS });
  assert.deepEqual(parseNotificationPrefsStorage(resetRaw), { status: "ok", prefs: DEFAULT_NOTIFICATION_PREFS });

  // Legacy unversioned JSON and malformed inputs are rejected and fall back to defaults.
  assert.equal(parseNotificationPrefsStorage(JSON.stringify(custom)).status, "invalid_format");
  assert.equal(parseNotificationPrefsStorage("{bad").status, "invalid_format");
  assert.equal(parseNotificationPrefsStorage("[]").status, "invalid_format");

  // Unsupported higher version returns defaults + unsupported_version status.
  assert.deepEqual(parseNotificationPrefsStorage(JSON.stringify({ schemaVersion: 2, ...custom })), {
    status: "unsupported_version",
    found: 2,
    supported: 1,
    prefs: DEFAULT_NOTIFICATION_PREFS,
  });
});

test("R1-8: notification prefs controller blocks overwrites on read_error, re-probes safely, and preserves recovered v1 prefs", async () => {
  // 1. Persistent read_error blocks savePatch without touching storage.
  {
    let sets = 0;
    const ctrl = createNotificationPrefsStorageController({
      getItem: async () => {
        throw new Error("EIO");
      },
      setItem: async () => {
        sets++;
      },
    });
    assert.equal((await ctrl.load()).status, "read_error");
    await assert.rejects(ctrl.savePatch({ sound: false }, DEFAULT_NOTIFICATION_PREFS), /EIO/);
    assert.equal(sets, 0);
  }

  // 2. Transient read_error recovering to schemaVersion:2 refuses savePatch.
  {
    const v2Raw = JSON.stringify({ schemaVersion: 2, ...DEFAULT_NOTIFICATION_PREFS, sound: false });
    let failRead = true;
    let stored = v2Raw;
    let sets = 0;
    const ctrl = createNotificationPrefsStorageController({
      getItem: async () => {
        if (failRead) throw new Error("temporary failure");
        return stored;
      },
      setItem: async (_k, v) => {
        sets++;
        stored = v;
      },
    });
    assert.equal((await ctrl.load()).status, "read_error");
    failRead = false;
    await assert.rejects(
      ctrl.savePatch({ quota: false }, DEFAULT_NOTIFICATION_PREFS),
      /unsupported notifications schemaVersion 2/,
    );
    assert.equal(sets, 0);
    assert.equal(stored, v2Raw);
  }

  // 3. Transient read_error recovering to valid v1 merges patch onto disk baseline without clobbering other fields.
  {
    let stored = serializeNotificationPrefsStorage({
      ...DEFAULT_NOTIFICATION_PREFS,
      quota: false,
      onlyInBackground: false,
    });
    let failRead = true;
    const ctrl = createNotificationPrefsStorageController({
      getItem: async () => {
        if (failRead) throw new Error("temporary failure");
        return stored;
      },
      setItem: async (_k, v) => {
        stored = v;
      },
    });
    assert.equal((await ctrl.load()).status, "read_error");
    failRead = false;
    const persisted = await ctrl.savePatch({ sound: false }, DEFAULT_NOTIFICATION_PREFS);
    assert.deepEqual(persisted, {
      ...DEFAULT_NOTIFICATION_PREFS,
      quota: false,
      onlyInBackground: false,
      sound: false,
    });
    assert.deepEqual(parseNotificationPrefsStorage(stored), { status: "ok", prefs: persisted });
  }
});

test("R2-3: notification prefs controller retains read_error guard if setItem fails after re-probe", async () => {
  let stored = serializeNotificationPrefsStorage({
    ...DEFAULT_NOTIFICATION_PREFS,
    sound: false,
    onlyInBackground: false,
  });
  let failRead = true;
  let failWrite = true;
  const ctrl = createNotificationPrefsStorageController({
    getItem: async () => {
      if (failRead) throw new Error("EIO");
      return stored;
    },
    setItem: async (_k, v) => {
      if (failWrite) throw new Error("QuotaExceeded");
      stored = v;
    },
  });
  assert.equal((await ctrl.load()).status, "read_error");
  failRead = false;

  // First savePatch re-probes disk ok, but setItem throws -> guard MUST stay read_error.
  await assert.rejects(ctrl.savePatch({ done: false }, DEFAULT_NOTIFICATION_PREFS), /QuotaExceeded/);

  // UI still holds DEFAULT_NOTIFICATION_PREFS; second savePatch on `quota` succeeds and MUST preserve disk sound:false.
  failWrite = false;
  const persisted = await ctrl.savePatch({ quota: false }, DEFAULT_NOTIFICATION_PREFS);
  assert.deepEqual(persisted, {
    ...DEFAULT_NOTIFICATION_PREFS,
    sound: false,
    onlyInBackground: false,
    quota: false,
  });
  assert.deepEqual(parseNotificationPrefsStorage(stored), { status: "ok", prefs: persisted });
});
