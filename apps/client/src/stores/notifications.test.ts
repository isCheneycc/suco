import assert from "node:assert/strict";
import { test } from "node:test";
import type { ProviderSnapshot, RuntimeRequest, TaskStatus } from "@suco/protocol";
import {
  type ActivityInput,
  type ActivityMemory,
  DEFAULT_NOTIFICATION_PREFS,
  type EndedTurns,
  isReplayBaseline,
  noteId,
  noteTarget,
  parseNotificationPrefs,
  type QuotaMemory,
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
    { id: noteId("done", { kind: "thread", threadId: "t1" }), kind: "done", title: "运行结束", body: "修登录页" },
  ]);
  assert.deepEqual(again!.notes, [], "told once");
  // A run that was running at the start is told when it ends; an untitled conversation reads as a new one.
  const [, end] = run(
    { in: input({ turns: [{ id: "u0", threadId: "t2" }] }) },
    { in: input(), ended: ended("u0", "failed", "429 rate limited") },
  );
  assert.deepEqual(
    end!.notes.map((n) => [n.title, n.body]),
    [["运行失败", "新对话：429 rate limited"]],
  );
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
  assert.deepEqual(first!.notes, [{ id: r1, kind: "decision", title: "需要你决定", body: "新对话：等你回答" }]);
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
  assert.deepEqual(told, [[], [`委派完成|#3 写测试|${t1}`], [], [], [`委派失败|#3 写测试|${t1}`], [], []]);
});

test("a notification's id says what pressing it opens", () => {
  const id = noteId("decision", { kind: "thread", threadId: "a/b c" }, "r/1");
  assert.deepEqual(noteTarget(id), { kind: "thread", threadId: "a/b c" });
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

test("a quota window is told once per level it passes, again only after falling well under it", () => {
  let memory: QuotaMemory = new Map();
  const look = (snapshots: Pick<ProviderSnapshot, "provider" | "quota">[] | null) => {
    const change = watchQuota(memory, snapshots);
    memory = change.memory;
    return change.notes.map((n) => n.body);
  };
  assert.deepEqual(look([snapshot("claude", [90])]), [], "the baseline, already past 80 %");
  assert.deepEqual(look([snapshot("claude", [91])]), []);
  assert.deepEqual(look([snapshot("claude", [96])]), ["Claude 5 小时窗口已用 96%"]);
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
  assert.deepEqual(look([snapshot("claude", [81]), snapshot("codex", [10])]), ["Claude 5 小时窗口已用 81%"]);
  assert.deepEqual(look([snapshot("claude", [79]), snapshot("codex", [10])]), []);
  assert.deepEqual(look([snapshot("claude", [82]), snapshot("codex", [99])]), ["Codex 5 小时窗口已用 99%"]);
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
  assert.equal(asked!.notes[0]!.body, "修登录页：待审批");
  assert.deepEqual(noteTarget(asked!.notes[0]!.id), { kind: "thread", threadId: "t1" });
});
