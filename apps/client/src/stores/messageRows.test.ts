import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { Item, LiveItem, Task, ThreadHistory, Turn } from "@suco/protocol";
import { fromHistory, orderedEntries } from "./conversation.ts";
import { withFallbackLocale } from "./i18n.ts";
import {
  buildRows,
  createMessageRowCache,
  createRowSourceMemo,
  endMark,
  newMessageSince,
  type RowInputs,
} from "./messageRows.ts";

const MODEL = { provider: "claude", model: "m", effort: null, speed: null, ultracode: false } as const;

const turn = (id: string, ordinal: number, status: Turn["status"]): Turn => ({
  id,
  threadId: "t1",
  ordinal,
  status,
  workspaceId: "w",
  workspaceVersion: 1,
  requestedBy: "user",
  model: MODEL,
  freshContext: false,
  undoneAt: null,
  handoff: null,
  checklist: null,
  taskId: null,
  generation: null,
  guest: null,
  nativeTurnId: null,
  interruptRequestedAt: null,
  error: null,
  usage: null,
  createdAt: ordinal,
  startedAt: ordinal,
  completedAt: status === "completed" ? ordinal + 1 : null,
});

const base = (id: string, turnId: string, ordinal: number) => ({
  id,
  threadId: "t1",
  turnId,
  ordinal,
  createdAt: ordinal,
  updatedAt: ordinal,
});
const user = (id: string, turnId: string, ordinal: number): Item =>
  ({
    ...base(id, turnId, ordinal),
    kind: "user_message",
    text: id,
    resources: [],
    origin: "user",
    taskId: null,
    references: [],
  }) as Item;
const reply = (id: string, turnId: string, ordinal: number, text = id): Item =>
  ({ ...base(id, turnId, ordinal), kind: "assistant_message", text }) as Item;
const command = (id: string, turnId: string, ordinal: number, status: "running" | "completed"): Item =>
  ({
    ...base(id, turnId, ordinal),
    kind: "tool_call",
    tool: { kind: "command", command: id, cwd: null },
    status,
    output: status === "completed" ? "done" : null,
  }) as Item;

const live = (itemId: string, turnId: string, text: string, kind: LiveItem["kind"] = "assistant_message"): LiveItem =>
  ({ threadId: "t1", turnId, itemId, kind, text, truncated: false }) as LiveItem;

/** A finished turn, then one at work: two finished commands, one running, and a reply recorded empty. */
function history(): ThreadHistory {
  return {
    sequence: 1,
    threadId: "t1",
    turns: [turn("a", 1, "completed"), turn("b", 2, "running")],
    items: [
      user("u1", "a", 1),
      reply("r1", "a", 2),
      user("u2", "b", 3),
      command("c1", "b", 4, "completed"),
      command("c2", "b", 5, "completed"),
      command("c3", "b", 6, "running"),
      reply("r2", "b", 7, ""),
    ],
    requests: [],
    hasMore: false,
  };
}

function inputsOf(state: ReturnType<typeof fromHistory>): RowInputs {
  return { state, entries: orderedEntries(state), tasks: [], pending: [], clearPending: false, queue: [] };
}

describe("message rows memo", () => {
  test("patched frames give what building in full gives, without building", () => {
    const state = fromHistory(history());
    const inputs = inputsOf(state);
    const memo = createRowSourceMemo();
    let built = 0;
    const deps = [state, inputs.entries];
    const frame = (items: LiveItem[]) => {
      const rows = memo(deps, state, () => (built++, inputs), items).rows;
      assert.deepEqual(rows, buildRows(inputs, items));
      return rows;
    };
    // The reply streams (its live item grows in place, as `stores/host.ts` does) and the running command's output too.
    const text = live("r2", "b", "一");
    const output = live("c3", "b", "line 1", "tool_output");
    const first = frame([text, output]);
    assert.equal(built, 1);
    text.text += "二三";
    output.text += "\nline 2";
    const second = frame([text, output]);
    assert.equal(built, 1, "text only: patched");
    // The streaming rows are new objects (so they redraw); the others are the same.
    const at = second.findIndex((r) => r.key === "r2");
    assert.notEqual(second[at], first[at]);
    assert.equal(second[0], first[0]);
    // An unrecorded live item (a reasoning that started) changes the shape: built again.
    frame([text, output, live("x1", "b", "想", "reasoning")]);
    assert.equal(built, 2);
  });

  test("patches streaming reasoning and live activity summary inside a live episode without rebuilding", () => {
    const state = fromHistory({
      sequence: 1,
      threadId: "t1",
      turns: [turn("a", 1, "running")],
      items: [user("u1", "a", 1)],
      requests: [],
      hasMore: false,
    });
    const inputs = inputsOf(state);
    const memo = createRowSourceMemo();
    let built = 0;
    const deps = [state, inputs.entries];
    const reason = live("th1", "a", "**分析架构**\n第一步检查 runtime", "reasoning");

    const first = memo(deps, state, () => (built++, inputs), [reason]).rows;
    assert.equal(built, 1);
    assert.deepEqual(first, buildRows(inputs, [reason]));
    const ep1 = first.find((r) => r.kind === "episode");
    assert.ok(ep1?.kind === "episode" && ep1.live && ep1.spinning);
    assert.equal(ep1.summary, "思考：第一步检查 runtime");

    reason.text += "\n第二步检查 episodes";
    const second = memo(deps, state, () => (built++, inputs), [reason]).rows;
    assert.equal(built, 1, "reasoning delta only: patched in place");
    assert.deepEqual(second, buildRows(inputs, [reason]));
    const ep2 = second.find((r) => r.kind === "episode");
    assert.ok(ep2?.kind === "episode" && ep2.summary === "思考：第二步检查 episodes");
    assert.notEqual(ep2, ep1);
    assert.equal(second[0], first[0]);
  });

  test("patches streaming commentary directly outside without rebuilding and emits no redundant episode bar", () => {
    const state = fromHistory({
      sequence: 1,
      threadId: "t1",
      turns: [turn("a", 1, "running")],
      items: [user("u1", "a", 1)],
      requests: [],
      hasMore: false,
    });
    const inputs = inputsOf(state);
    const memo = createRowSourceMemo();
    let built = 0;
    const deps = [state, inputs.entries];
    const commentary: LiveItem = {
      threadId: "t1",
      turnId: "a",
      itemId: "cm1",
      kind: "assistant_message",
      phase: "commentary",
      text: "先读",
      truncated: false,
    };

    const first = memo(deps, state, () => (built++, inputs), [commentary]).rows;
    assert.equal(built, 1);
    assert.deepEqual(first, buildRows(inputs, [commentary]));
    assert.deepEqual(
      first.map((r) => r.key),
      ["u1", "cm1", "thinking"],
    );
    assert.ok(first[1]?.kind === "live" && first[1].live.text === "先读");
    assert.deepEqual(first[2], { kind: "thinking", key: "thinking", turn: null });

    commentary.text += " package.json";
    const second = memo(deps, state, () => (built++, inputs), [commentary]).rows;
    assert.equal(built, 1, "streaming commentary delta patched in place");
    assert.deepEqual(second, buildRows(inputs, [commentary]));
    assert.ok(second[1]?.kind === "live" && second[1].live.text === "先读 package.json");
  });

  test("a change of what the rows come from builds them again", () => {
    const memo = createRowSourceMemo();
    let built = 0;
    const one = fromHistory(history());
    memo([one], one, () => (built++, inputsOf(one)), []);
    const other = fromHistory(history());
    const rows = memo([other], other, () => (built++, inputsOf(other)), []).rows;
    assert.equal(built, 2);
    assert.deepEqual(rows, buildRows(inputsOf(other), []));
  });

  test("the row for the model at work is always last of the conversation, empty when nothing is", () => {
    const done = fromHistory({
      ...history(),
      turns: [turn("a", 1, "completed")],
      items: [user("u1", "a", 1), reply("r1", "a", 2)],
    });
    const rows = buildRows(inputsOf(done), []);
    assert.deepEqual(rows.at(-1), { kind: "thinking", key: "thinking", turn: null });
    assert.deepEqual(buildRows(inputsOf(fromHistory({ ...history(), turns: [], items: [] })), []), []);
  });
});

const rowsOf = (items: Item[], turns: Turn[], items2: LiveItem[] = []) =>
  buildRows(inputsOf(fromHistory({ ...history(), turns, items })), items2);

describe("a new message at the end", () => {
  const a = turn("a", 1, "completed");
  const b = turn("b", 2, "running");

  test("a reply after the last message is new; the first load is not", () => {
    const before = rowsOf([user("u1", "a", 1), reply("r1", "a", 2), user("u2", "b", 3)], [a, b]);
    assert.equal(newMessageSince(before, null), false);
    const now = rowsOf([user("u1", "a", 1), reply("r1", "a", 2), user("u2", "b", 3)], [a, b], [live("r2", "b", "回")]);
    assert.equal(newMessageSince(now, endMark(before)), true);
  });

  test("an older page loading above is not new", () => {
    const before = rowsOf([user("u2", "b", 3), reply("r2", "b", 4)], [b]);
    const now = rowsOf([user("u1", "a", 1), reply("r1", "a", 2), user("u2", "b", 3), reply("r2", "b", 4)], [a, b]);
    assert.equal(newMessageSince(now, endMark(before)), false);
  });

  test("with no message loaded (a long turn's calls only), a reply after its last call is new", () => {
    const calls = [command("c1", "b", 10, "completed"), command("c2", "b", 11, "running")];
    const before = rowsOf(calls, [b]);
    assert.equal(endMark(before).message, null);
    const now = rowsOf(calls, [b], [live("r9", "b", "好")]);
    assert.equal(newMessageSince(now, endMark(before)), true);
  });

  test("a reply growing, or calls folding into one row, is not new", () => {
    const text = live("r2", "b", "一");
    const before = rowsOf([user("u2", "b", 3)], [b], [text]);
    const grown = rowsOf([user("u2", "b", 3)], [b], [{ ...text, text: "一二三" }]);
    assert.equal(newMessageSince(grown, endMark(before)), false);
    const two = [user("u2", "b", 3), command("c1", "b", 4, "completed")];
    const folded = rowsOf([...two, command("c2", "b", 5, "completed")], [b]);
    assert.equal(newMessageSince(folded, endMark(rowsOf(two, [b]))), false);
  });

  test("precipitating a checklistSnapshot at the end of a flat turn counts as new for BackToEnd", () => {
    const runningTurn = {
      ...b,
      checklist: { steps: [{ title: "执行中", status: "in_progress" as const }], explanation: null, updatedAt: 10 },
    };
    const before = rowsOf([user("u1", "b", 1)], [runningTurn]);
    const interruptedTurn: Turn = { ...runningTurn, status: "interrupted", completedAt: 20 };
    const after = rowsOf([user("u1", "b", 1)], [interruptedTurn]);
    assert.ok(after.some((r) => r.kind === "checklistSnapshot"));
    assert.equal(newMessageSince(after, endMark(before)), true);
  });
});

describe("message rows memo locale awareness", () => {
  test("rebuilds cached episode summaries when locale switches while keeping streaming patch hits within one locale", () => {
    const settledTurn: Turn = {
      ...turn("a", 1, "completed"),
      startedAt: 10_000,
      completedAt: 25_000,
    };
    const runningTurn = turn("b", 2, "running");
    const state = fromHistory({
      sequence: 1,
      threadId: "t1",
      turns: [settledTurn, runningTurn],
      items: [
        user("u1", "a", 1),
        command("c1", "a", 2, "completed"),
        reply("r1", "a", 3, "done"),
        user("u2", "b", 4),
        reply("r2", "b", 5, ""),
      ],
      requests: [],
      hasMore: false,
    });
    const inputs = inputsOf(state);
    const deps = [state, inputs.entries];
    const memo = createRowSourceMemo();
    let built = 0;
    const streaming = live("r2", "b", "hel");

    const zhRows = withFallbackLocale("zh-CN", () => memo(deps, state, () => (built++, inputs), [streaming]).rows);
    assert.equal(built, 1);
    const zhEpisode = zhRows.find((r) => r.kind === "episode");
    assert.ok(zhEpisode && zhEpisode.kind === "episode");
    assert.equal(zhEpisode.summary, "用时 15 秒");

    // Same locale streaming update still hits the patch fast path (no full rebuild).
    streaming.text += "lo";
    const zhStreamed = withFallbackLocale("zh-CN", () => memo(deps, state, () => (built++, inputs), [streaming]).rows);
    assert.equal(built, 1);
    assert.equal(
      zhStreamed.find((r) => r.kind === "episode"),
      zhEpisode,
    );

    // Switching to English invalidates memo and rebuilds localized episode summary with stable keys.
    const enRows = withFallbackLocale("en", () => memo(deps, state, () => (built++, inputs), [streaming]).rows);
    assert.equal(built, 2);
    assert.deepEqual(
      enRows.map((r) => r.key),
      zhRows.map((r) => r.key),
    );
    const enEpisode = enRows.find((r) => r.kind === "episode");
    assert.ok(enEpisode && enEpisode.kind === "episode");
    assert.equal(enEpisode.summary, "Worked for 15s");

    // Subsequent English streaming update reuses the English cache without rebuilding.
    streaming.text += "!";
    const enStreamed = withFallbackLocale("en", () => memo(deps, state, () => (built++, inputs), [streaming]).rows);
    assert.equal(built, 2);
    assert.equal(
      enStreamed.find((r) => r.kind === "episode"),
      enEpisode,
    );
  });
});

test("reopening reuses ordered history and rows until the state changes, eviction or deletion", () => {
  const cache = createMessageRowCache(2);
  const a = fromHistory(history());
  const b = fromHistory({ ...history(), threadId: "b" });
  const c = fromHistory({ ...history(), threadId: "c" });
  const first = cache.get(a);
  const rows = first.source([a], a, () => inputsOf(a), []).rows;
  const second = cache.get(b);
  const again = cache.get(a);
  assert.equal(again.entries, first.entries);
  assert.equal(again.source([a], a, () => assert.fail("unexpected rebuild"), []).rows, rows);
  cache.get(c);
  assert.notEqual(cache.get(b), second);
  const changed = fromHistory({ ...history(), items: [] });
  assert.deepEqual(cache.get(changed).entries, []);
  const beforeDelete = cache.get(changed);
  cache.forget(changed.threadId);
  assert.notEqual(cache.get(changed), beforeDelete);
});

describe("MessageRowSnapshot ReadonlyListSource + spliceFrom", () => {
  test("streaming patch emits [0, 0, 0] with fresh row refs, rejects skipped ancestors, and preserves identity on no-op", () => {
    const state = fromHistory(history());
    const inputs = inputsOf(state);
    const deps = [state, inputs.entries];
    const source = createRowSourceMemo();
    const text = live("r2", "b", "一");
    const output = live("c3", "b", "line 1", "tool_output");

    const s0 = source(deps, state, () => inputs, [text, output]);
    assert.equal(s0.length, s0.rows.length);
    assert.equal(s0.at(0), s0.rows[0]);
    assert.equal(s0.spliceFrom([]), undefined);

    // Only the streaming reply grows: [0, 0, 0] refreshes changed row ref without structural splice.
    const replyIdx = s0.rows.findIndex((r) => r.key === "r2");
    text.text += "二";
    const s1 = source(deps, state, () => inputs, [text, output]);
    assert.deepEqual(s1.spliceFrom(s0), [0, 0, 0]);
    assert.notEqual(s1.at(replyIdx), s0.at(replyIdx));
    assert.equal(s1.at(0), s0.at(0));

    // A skipped ancestor cannot use s2's direct splice span.
    text.text += "三";
    const s2 = source(deps, state, () => inputs, [text, output]);
    assert.deepEqual(s2.spliceFrom(s1), [0, 0, 0]);
    assert.equal(s2.spliceFrom(s0), undefined);

    // Tool-output-only stream with unchanged text preserves snapshot identity.
    const toolOnly = fromHistory({
      ...history(),
      items: history().items.filter((item) => item.id !== "r2"),
    });
    const toolInputs = inputsOf(toolOnly);
    const toolDeps = [toolOnly, toolInputs.entries];
    const toolSource = createRowSourceMemo();
    const t0 = toolSource(toolDeps, toolOnly, () => toolInputs, [output]);
    const t1 = toolSource(toolDeps, toolOnly, () => toolInputs, [output]);
    assert.equal(t1, t0);
  });

  test("rebuilds compute exact head prepend and tail append splices across state transitions", () => {
    const cache = createMessageRowCache(4);
    const t2 = turn("b", 2, "completed");
    const u2 = user("u2", "b", 3);
    const r2 = reply("r2", "b", 4, "second");

    const page1 = fromHistory({
      sequence: 1,
      threadId: "t1",
      turns: [t2],
      items: [u2, r2],
      requests: [],
      hasMore: true,
    });
    const e1 = cache.get(page1);
    const s1 = e1.source([page1], page1, () => inputsOf(page1), []);

    // Prepending older history page at the start emits an exact head-insert splice span and preserves suffix keys.
    const t1 = turn("a", 1, "completed");
    const u1 = user("u1", "a", 1);
    const r1 = reply("r1", "a", 2, "first");
    const page2 = fromHistory({
      sequence: 1,
      threadId: "t1",
      turns: [t1, t2],
      items: [u1, r1, u2, r2],
      requests: [],
      hasMore: false,
    });
    const e2 = cache.get(page2);
    const s2 = e2.source([page2], page2, () => inputsOf(page2), []);
    assert.deepEqual(s2.spliceFrom(s1), [0, 0, 2]);
    assert.equal(s2.at(2).key, s1.at(0).key);

    // Appending a new running user message emits an exact tail-insert splice span after the 4-row prefix.
    const t3 = turn("c", 3, "running");
    const u3 = user("u3", "c", 5);
    const page3 = fromHistory({
      sequence: 2,
      threadId: "t1",
      turns: [t1, t2, t3],
      items: [u1, r1, u2, r2, u3],
      requests: [],
      hasMore: false,
    });
    const e3 = cache.get(page3);
    const s3 = e3.source([page3], page3, () => inputsOf(page3), []);
    assert.deepEqual(s3.spliceFrom(s2), [4, 0, s3.length - s2.length]);
    assert.equal(s3.at(0).key, s2.at(0).key);

    // Locale switch returns undefined from spliceFrom so the list refreshes cleanly.
    const en = withFallbackLocale("en", () => e3.source([page3], page3, () => inputsOf(page3), []));
    assert.equal(en.spliceFrom(s3), undefined);
  });

  test("prepending older history while a live reply and live episode stream preserves [0, 0, prepended] and refreshes tail refs", () => {
    const cache = createMessageRowCache(4);
    const olderTurns: Turn[] = [];
    const olderItems: Item[] = [];
    for (let i = 1; i <= 50; i++) {
      const tid = `old-${i}`;
      olderTurns.push(turn(tid, i, "completed"));
      olderItems.push(user(`ou-${i}`, tid, i * 2 - 1), reply(`or-${i}`, tid, i * 2, `old reply ${i}`));
    }
    const recentTurns: Turn[] = [];
    const recentItems: Item[] = [];
    for (let i = 51; i <= 99; i++) {
      const tid = `rec-${i}`;
      recentTurns.push(turn(tid, i, "completed"));
      recentItems.push(user(`ru-${i}`, tid, i * 2 - 1), reply(`rr-${i}`, tid, i * 2, `recent reply ${i}`));
    }
    const liveTurn = turn("live-100", 100, "running");
    const liveUser = user("lu-100", "live-100", 199);
    const liveCmd = command("lc-100", "live-100", 200, "running");
    const liveReply = live("lr-100", "live-100", "streaming");
    const liveReasoning = live("lth-100", "live-100", "thinking step 1", "reasoning");

    const beforeState = fromHistory({
      sequence: 10,
      threadId: "t1",
      turns: [...recentTurns, liveTurn],
      items: [...recentItems, liveUser, liveCmd],
      requests: [],
      hasMore: true,
    });
    const e1 = cache.get(beforeState);
    const s1 = e1.source([beforeState], beforeState, () => inputsOf(beforeState), [liveReply, liveReasoning]);

    // Stream text grows concurrently with loadOlder prepending 100 older rows.
    liveReply.text += " more";
    liveReasoning.text += "\nstep 2";
    const afterState = fromHistory({
      sequence: 10,
      threadId: "t1",
      turns: [...olderTurns, ...recentTurns, liveTurn],
      items: [...olderItems, ...recentItems, liveUser, liveCmd],
      requests: [],
      hasMore: false,
    });
    const e2 = cache.get(afterState);
    const s2 = e2.source([afterState], afterState, () => inputsOf(afterState), [liveReply, liveReasoning]);

    assert.deepEqual(s2.spliceFrom(s1), [0, 0, 100]);
    assert.equal(s2.at(100).key, s1.at(0).key);
    // Live reply and live episode rows get fresh object references so shifted cells refresh in place.
    const oldReplyIdx = s1.rows.findIndex((r) => r.key === "lr-100");
    const newReplyIdx = s2.rows.findIndex((r) => r.key === "lr-100");
    assert.equal(newReplyIdx, oldReplyIdx + 100);
    assert.notEqual(s2.at(newReplyIdx), s1.at(oldReplyIdx));
    const oldEpIdx = s1.rows.findIndex((r) => r.kind === "episode" && r.live);
    const newEpIdx = s2.rows.findIndex((r) => r.kind === "episode" && r.live);
    assert.equal(newEpIdx, oldEpIdx + 100);
    assert.notEqual(s2.at(newEpIdx), s1.at(oldEpIdx));
  });

  test("newMessageSince detects newly created delegations inside a live episode without firing on status updates or older prepends", () => {
    const t1 = turn("t1", 1, "running");
    const u1 = user("u1", "t1", 1);
    const c1 = command("c1", "t1", 2, "running");
    const state = fromHistory({
      sequence: 1,
      threadId: "t1",
      turns: [t1],
      items: [u1, c1],
      requests: [],
      hasMore: false,
    });
    const baseTask: Task = {
      id: "k1",
      requesterThreadId: "t1",
      childThreadId: "child-k1",
      title: "Task 1",
      task: "Do 1",
      context: null,
      projectId: null,
      target: MODEL,
      contextMode: "task_only",
      permissionMode: "auto",
      writeScope: null,
      scopeCheck: null,
      source: "agent",
      generation: 1,
      status: "running",
      summary: null,
      error: null,
      outerTaskId: null,
      outerGeneration: null,
      startedAt: 10,
      workMs: 0,
      resultTurnId: null,
      ordinal: 3,
      number: 1,
      waveId: "u1",
      waveTitle: "u1",
      waveStartedAt: 1,
      createdAt: 3,
      updatedAt: 3,
      completedAt: null,
    };

    const beforeRows = buildRows(inputsOf(state), []);
    const beforeMark = endMark(beforeRows);

    // 1. First delegation spawned inside the live episode -> triggers newMessageSince.
    const withOne = buildRows({ ...inputsOf(state), tasks: [baseTask] }, []);
    assert.equal(newMessageSince(withOne, beforeMark), true);
    const markOne = endMark(withOne);

    // 2. Same delegation transitions running -> completed -> does NOT falsely trigger newMessageSince.
    const oneDone = buildRows(
      { ...inputsOf(state), tasks: [{ ...baseTask, status: "completed", completedAt: 20 }] },
      [],
    );
    assert.equal(newMessageSince(oneDone, markOne), false);

    // 3. Second delegation spawned in the same episode -> triggers newMessageSince.
    const secondTask: Task = {
      ...baseTask,
      id: "k2",
      childThreadId: "child-k2",
      title: "Task 2",
      ordinal: 4,
      number: 2,
    };
    const withTwo = buildRows(
      { ...inputsOf(state), tasks: [{ ...baseTask, status: "completed", completedAt: 20 }, secondTask] },
      [],
    );
    assert.equal(newMessageSince(withTwo, markOne), true);
  });

  test("patches streaming live_reasoning inside post-delegation episode row without touching settled pre-work or delegation wave", () => {
    const t1 = turn("t1", 1, "completed");
    const t2 = turn("t2", 2, "running");
    const state = fromHistory({
      sequence: 1,
      threadId: "t1",
      turns: [t1, t2],
      items: [
        user("u1", "t1", 1),
        command("c1", "t1", 2, "completed"),
        {
          ...base("w1", "t2", 4),
          kind: "user_message",
          text: "wake",
          resources: [],
          origin: "system",
          taskId: "k1",
          references: [],
        } as Item,
      ],
      requests: [],
      hasMore: false,
    });
    const doneTask: Task = {
      id: "k1",
      requesterThreadId: "t1",
      childThreadId: "child-k1",
      title: "Review",
      task: "Review changes",
      context: null,
      projectId: null,
      target: MODEL,
      contextMode: "task_only",
      permissionMode: "auto",
      writeScope: null,
      scopeCheck: null,
      source: "agent",
      generation: 1,
      status: "completed",
      summary: "ok",
      error: null,
      outerTaskId: null,
      outerGeneration: null,
      startedAt: 10,
      workMs: 1000,
      resultTurnId: null,
      ordinal: 3,
      number: 1,
      waveId: "u1",
      waveTitle: "u1",
      waveStartedAt: 1,
      createdAt: 3,
      updatedAt: 20,
      completedAt: 20,
    };
    const inputs: RowInputs = { ...inputsOf(state), tasks: [doneTask] };
    const memo = createRowSourceMemo();
    let built = 0;
    const deps = [state, inputs.entries, inputs.tasks];
    const reason = live("th2", "t2", "核对第一条审查意见", "reasoning");

    const first = memo(deps, state, () => (built++, inputs), [reason]).rows;
    assert.equal(built, 1);
    assert.deepEqual(
      first.map((r) => r.key),
      ["u1", "episode:u1", "delegations:task:k1", "episode:after:task:k1", "thinking"],
    );
    assert.ok(first[3]?.kind === "episode" && first[3].summary === "思考：核对第一条审查意见");

    reason.text += "\n核对第二条审查意见";
    const second = memo(deps, state, () => (built++, inputs), [reason]).rows;
    assert.equal(built, 1, "post-delegation reasoning delta patches in place without rebuilding");
    assert.deepEqual(second, buildRows(inputs, [reason]));
    assert.equal(second[1], first[1], "pre-work settled episode reference stays identical");
    assert.equal(second[2], first[2], "delegation wave reference stays identical");
    assert.notEqual(second[3], first[3], "post-delegation live episode refreshes with updated reasoning");
    assert.ok(second[3]?.kind === "episode" && second[3].summary === "思考：核对第二条审查意见");
  });

  test("review S1: newMessageSince triggers on an independent follow-up wave without firing on same-wave counts or status updates", () => {
    const t1 = turn("t1", 1, "completed");
    const t2 = turn("t2", 2, "running");
    const k1: Task = {
      id: "k1",
      requesterThreadId: "t1",
      childThreadId: "child-k1",
      title: "Review",
      task: "Review changes",
      context: null,
      projectId: null,
      target: MODEL,
      contextMode: "task_only",
      permissionMode: "auto",
      writeScope: null,
      scopeCheck: null,
      source: "agent",
      generation: 1,
      status: "completed",
      summary: "ok",
      error: null,
      outerTaskId: null,
      outerGeneration: null,
      startedAt: 10,
      workMs: 1000,
      resultTurnId: null,
      ordinal: 2,
      number: 1,
      waveId: "u1",
      waveTitle: "u1",
      waveStartedAt: 1,
      createdAt: 2,
      updatedAt: 20,
      completedAt: 20,
    };
    const baseItems: Item[] = [
      user("u1", "t1", 1),
      {
        ...base("w1", "t2", 3),
        kind: "user_message",
        text: "wake",
        resources: [],
        origin: "system",
        taskId: "k1",
        references: [],
      } as Item,
      command("c1", "t2", 4, "completed"),
    ];
    const beforeState = fromHistory({
      sequence: 1,
      threadId: "t1",
      turns: [t1, t2],
      items: baseItems,
      requests: [],
      hasMore: false,
    });
    const beforeRows = buildRows({ ...inputsOf(beforeState), tasks: [k1] }, []);
    const beforeMark = endMark(beforeRows);

    // An independent follow-up wave after intervening tool work triggers newMessageSince.
    const fuItem: Item = {
      ...base("fu1", "t2", 5),
      kind: "tool_call",
      tool: { kind: "mcp", server: "suco", tool: "task_followup", input: { taskId: "k1", message: "再核对" } },
      status: "completed",
      output: JSON.stringify({ taskId: "k1", generation: 2, status: "running" }),
    } as Item;
    const afterState = fromHistory({
      sequence: 2,
      threadId: "t1",
      turns: [t1, t2],
      items: [...baseItems, fuItem],
      requests: [],
      hasMore: false,
    });
    const afterRows = buildRows(
      { ...inputsOf(afterState), tasks: [{ ...k1, generation: 2, status: "running", completedAt: null }] },
      [],
    );
    assert.equal(newMessageSince(afterRows, beforeMark), true);
    const markAfterFu1 = endMark(afterRows);

    // Status update on the same follow-up wave does NOT falsely re-trigger newMessageSince.
    const doneRows = buildRows(
      { ...inputsOf(afterState), tasks: [{ ...k1, generation: 2, status: "completed", completedAt: 40 }] },
      [],
    );
    assert.equal(newMessageSince(doneRows, markAfterFu1), false);
  });
});
