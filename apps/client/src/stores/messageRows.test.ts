import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { Item, LiveItem, ThreadHistory, Turn } from "@suco/protocol";
import { fromHistory, orderedEntries } from "./conversation.ts";
import { withFallbackLocale } from "./i18n.ts";
import {
  buildRows,
  createMessageRowCache,
  createRowMemo,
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
    const memo = createRowMemo();
    let built = 0;
    const deps = [state, inputs.entries];
    const frame = (items: LiveItem[]) => {
      const rows = memo(deps, state, () => (built++, inputs), items);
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
    const memo = createRowMemo();
    let built = 0;
    const deps = [state, inputs.entries];
    const reason = live("th1", "a", "**分析架构**\n第一步检查 runtime", "reasoning");

    const first = memo(deps, state, () => (built++, inputs), [reason]);
    assert.equal(built, 1);
    assert.deepEqual(first, buildRows(inputs, [reason]));
    const ep1 = first.find((r) => r.kind === "episode");
    assert.ok(ep1?.kind === "episode" && ep1.live && ep1.spinning);
    assert.equal(ep1.summary, "思考：第一步检查 runtime");

    reason.text += "\n第二步检查 episodes";
    const second = memo(deps, state, () => (built++, inputs), [reason]);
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
    const memo = createRowMemo();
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

    const first = memo(deps, state, () => (built++, inputs), [commentary]);
    assert.equal(built, 1);
    assert.deepEqual(first, buildRows(inputs, [commentary]));
    assert.deepEqual(
      first.map((r) => r.key),
      ["u1", "cm1", "thinking"],
    );
    assert.ok(first[1]?.kind === "live" && first[1].live.text === "先读");
    assert.deepEqual(first[2], { kind: "thinking", key: "thinking", turn: null });

    commentary.text += " package.json";
    const second = memo(deps, state, () => (built++, inputs), [commentary]);
    assert.equal(built, 1, "streaming commentary delta patched in place");
    assert.deepEqual(second, buildRows(inputs, [commentary]));
    assert.ok(second[1]?.kind === "live" && second[1].live.text === "先读 package.json");
  });

  test("a change of what the rows come from builds them again", () => {
    const memo = createRowMemo();
    let built = 0;
    const one = fromHistory(history());
    memo([one], one, () => (built++, inputsOf(one)), []);
    const other = fromHistory(history());
    const rows = memo([other], other, () => (built++, inputsOf(other)), []);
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
    const memo = createRowMemo();
    let built = 0;
    const streaming = live("r2", "b", "hel");

    const zhRows = withFallbackLocale("zh-CN", () => memo(deps, state, () => (built++, inputs), [streaming]));
    assert.equal(built, 1);
    const zhEpisode = zhRows.find((r) => r.kind === "episode");
    assert.ok(zhEpisode && zhEpisode.kind === "episode");
    assert.equal(zhEpisode.summary, "用时 15 秒");

    // Same locale streaming update still hits the patch fast path (no full rebuild).
    streaming.text += "lo";
    const zhStreamed = withFallbackLocale("zh-CN", () => memo(deps, state, () => (built++, inputs), [streaming]));
    assert.equal(built, 1);
    assert.equal(
      zhStreamed.find((r) => r.kind === "episode"),
      zhEpisode,
    );

    // Switching to English invalidates memo and rebuilds localized episode summary with stable keys.
    const enRows = withFallbackLocale("en", () => memo(deps, state, () => (built++, inputs), [streaming]));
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
    const enStreamed = withFallbackLocale("en", () => memo(deps, state, () => (built++, inputs), [streaming]));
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
  const rows = first.memo([a], a, () => inputsOf(a), []);
  const second = cache.get(b);
  const again = cache.get(a);
  assert.equal(again.entries, first.entries);
  assert.equal(
    again.memo([a], a, () => assert.fail("unexpected rebuild"), []),
    rows,
  );
  cache.get(c);
  assert.notEqual(cache.get(b), second);
  const changed = fromHistory({ ...history(), items: [] });
  assert.deepEqual(cache.get(changed).entries, []);
  const beforeDelete = cache.get(changed);
  cache.forget(changed.threadId);
  assert.notEqual(cache.get(changed), beforeDelete);
});
