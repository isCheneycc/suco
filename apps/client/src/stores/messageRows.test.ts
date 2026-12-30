import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { Item, LiveItem, Task, ThreadHistory, Turn } from "@suco/protocol";
import { fromHistory, orderedEntries } from "./conversation.ts";
import { locateStep } from "./delegations.ts";
import { findRowAfterWindowChange, resolveAnchorRowIndex } from "./historyAnchor.ts";
import { compactHistoryWork, containingWorkRun, isHistoryWorkTool } from "./historyWorkRuns.ts";
import { withFallbackLocale } from "./i18n.ts";
import { buildEpisodeWorkRows, buildToolGroupWorkRows, findWorkRevealIndex } from "./historyWorkRows.ts";
import {
  type FindVisibility,
  findEpisodeMatchKey,
  findRows,
  rowContainsKey,
  rowOrdinal,
  rowSearchableText,
} from "./rowSpecs.ts";
import {
  buildRows,
  createMessageRowCache,
  createRowSourceMemo,
  EMPTY_ROW_SNAPSHOT,
  endMark,
  newMessageSince,
  type RowInputs,
} from "./messageRows.ts";
import { createHistoryBoundary, mergedHistoryIndex, visibleHistoryFloor } from "./historyPaging.ts";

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

const workTools = (start: number, count: number) =>
  Array.from({ length: count }, (_, i) => command("cmd" + (start + i), "a", start + i, "completed"));
const workHistory = (items: Item[]) =>
  fromHistory({
    ...history(),
    items,
    turns: [turn("a", 1, "completed")],
  });
const projectWork = (state: ReturnType<typeof workHistory>) =>
  buildRows(
    {
      state,
      entries: orderedEntries(state),
      tasks: [],
      pending: [],
      clearPending: false,
      queue: [],
    },
    [],
  );

describe("compact work rows", () => {
  test("find and reveal follow displayed commands before and after compaction, without opening unloaded bodies", () => {
    for (const count of [31, 32, 1000]) {
      const tools = workTools(2, count).map((item): Item => {
        assert.ok(item.kind === "tool_call");
        return {
          ...item,
          tool: { kind: "command", command: "/bin/zsh -lc 'echo " + item.id + "'", cwd: null },
          output: null,
          outputDeferred: true,
        };
      });
      const state = compactHistoryWork(workHistory([user("u", "a", 1), ...tools, reply("r", "a", count + 2)]));
      const rows = projectWork(state);
      const fold = rows.find((row) => row.kind === "episode");
      assert.ok(fold);
      const work = buildEpisodeWorkRows([], fold.steps, fold.historyWorkRuns);
      const chunk = work.findIndex(
        (entry) => entry.kind === "chunk" && entry.startOrdinal <= 7 && entry.endOrdinal >= 7,
      );
      assert.equal(chunk >= 0, count >= 32);
      const entries = work[chunk];
      const visibility: FindVisibility = {
        isEpisodeOpen: () => true,
        isCommandGroupOpen: () => true,
        isToolOpen: () => true,
        getWorkChunkItems: (key) =>
          entries?.kind === "chunk" && key === entries.key
            ? tools.filter((t) => t.ordinal >= entries.startOrdinal && t.ordinal <= entries.endOrdinal)
            : undefined,
      };
      assert.deepEqual(findRows(rows, "zsh -lc", visibility), []);
      assert.equal(findEpisodeMatchKey(fold, "echo cmd7", visibility), "cmd7");
      assert.deepEqual(findRows(rows, "needle", visibility), []);
      visibility.getToolOutput = (id) => (id === "cmd7" || id === "cmd" + (count + 1) ? "Needle" : undefined);
      assert.deepEqual(findRows(rows, "needle", visibility), [rows.indexOf(fold)]);
      assert.equal(findEpisodeMatchKey(fold, "needle", visibility), "cmd7");
      assert.equal(findWorkRevealIndex(work, "cmd7", visibility.getWorkChunkItems), chunk >= 0 ? chunk : 0);
      assert.deepEqual(findRows(rows, "needle", { ...visibility, isEpisodeOpen: () => false }), []);
      assert.deepEqual(
        findRows(rows, "needle", { ...visibility, isToolOpen: () => false, isCommandGroupOpen: () => false }),
        [],
      );
      if (chunk >= 0) {
        assert.equal(
          findEpisodeMatchKey(fold, "needle", { ...visibility, getWorkChunkItems: () => undefined }),
          "cmd" + (count + 1),
        );
        assert.equal(findEpisodeMatchKey(fold, "needle", { ...visibility, isCommandGroupOpen: () => false }), "cmd7");
      }
    }
  });

  test("plain tool folds search hydrated items and reasoning in chunk order, respecting collapse", () => {
    const items = workTools(2, 40);
    const deferred = items[4]!;
    assert.ok(deferred.kind === "tool_call");
    items[4] = { ...deferred, output: null, outputDeferred: true };
    items[5] = { ...base("thought", "a", 7), kind: "reasoning", text: "Brief\n\nreasoning detail" };
    const state = compactHistoryWork(workHistory(items));
    const rows = [...state.items.values()].map((item) => ({
      kind: "item" as const,
      key: item.id,
      item,
      turn: state.turns.get("a")!,
      liveOutput: null,
    }));
    const fold = {
      kind: "tools" as const,
      key: "tools",
      summary: "summary",
      outcomes: [],
      rows,
      historyWorkRuns: state.historyWorkRuns,
    };
    const work = buildToolGroupWorkRows(rows, state.historyWorkRuns);
    const visibility: FindVisibility = {
      isToolsOpen: () => true,
      isToolOpen: () => true,
      isReasoningOpen: () => true,
      getWorkChunkItems: (key) => (key === work[1]!.key ? items.slice(1, 8) : undefined),
      getToolOutput: (id) => (id === deferred.id ? "only-loaded" : undefined),
    };
    assert.equal(findEpisodeMatchKey(fold, "reasoning detail", visibility), "thought");
    assert.equal(findEpisodeMatchKey(fold, "only-loaded", visibility), deferred.id);
    assert.deepEqual(findRows([fold], "only-loaded", visibility), [0]);
    assert.deepEqual(findRows([fold], "only-loaded", { ...visibility, isToolsOpen: () => false }), []);
    assert.deepEqual(findRows([fold], "only-loaded", { ...visibility, getWorkChunkItems: () => undefined }), []);
    const standalone = { ...rows[0]!, key: deferred.id, item: items[4]! };
    assert.deepEqual(findRows([standalone], "only-loaded", visibility), [0]);
    assert.deepEqual(findRows([standalone], "only-loaded", { ...visibility, isToolOpen: () => false }), []);
    assert.deepEqual(findRows([{ ...standalone, liveOutput: "live" }], "only-loaded", visibility), []);
  });

  test("keeps real endpoints, anchors and exact seek semantics across a two-sided merge", () => {
    const full = workHistory([user("u", "a", 1), ...workTools(2, 1000), reply("r", "a", 1002)]);
    const raw = projectWork(workHistory(workTools(400, 10)));
    const previous = raw.find((row) => row.kind === "episode" || row.kind === "tools");
    assert.ok(previous);
    const state = compactHistoryWork(full);
    assert.equal(full.items.size, 1002);
    assert.equal(state.items.size, 4);
    assert.equal(compactHistoryWork(state), state);
    const rows = projectWork(state);
    const index = rows.findIndex((row) => row.kind === "episode");
    const fold = rows[index];
    assert.ok(fold?.kind === "episode");
    assert.equal(fold.historyWorkRuns?.[0]?.toolCount, 1000);
    assert.equal(fold.historyWorkRuns?.[0]?.firstId, "cmd2");
    assert.equal(fold.historyWorkRuns?.[0]?.lastId, "cmd1001");
    assert.equal(findRowAfterWindowChange(previous, rows), index);
    assert.equal(resolveAnchorRowIndex(rows, { key: "cmd400", ordinal: 400, offset: 12 }), index);
    const load = { status: "ready" as const, state, olderError: null, loadingOlder: false };
    assert.equal(locateStep(load, 2).kind, "show");
    assert.equal(locateStep(load, 501).kind, "seek");
    assert.equal(locateStep(load, 1001).kind, "show");
    assert.equal(locateStep({ ...load, loadingNewer: true }, 501).kind, "wait");
  });

  test("keeps small folds unchanged and splits at messages, missing ordinals or live work", () => {
    const short = workHistory(workTools(2, 17));
    assert.equal(compactHistoryWork(short), short);
    const running = command("running", "a", 85, "running");
    const state = compactHistoryWork(
      workHistory([
        user("u", "a", 1),
        ...workTools(2, 40),
        reply("result", "a", 42),
        ...workTools(43, 42),
        running,
        ...workTools(86, 40),
        // Ordinal 126 belongs to a separate request or task, not the item stream.
        ...workTools(127, 40),
        reply("final", "a", 167),
      ]),
    );
    assert.deepEqual(
      state.historyWorkRuns?.map((run) => [run.firstOrdinal, run.lastOrdinal]),
      [
        [2, 41],
        [43, 84],
        [86, 125],
        [127, 166],
      ],
    );
    assert.equal(state.items.get("running"), running);
    assert.equal(containingWorkRun(state, 42), undefined);
    assert.equal(containingWorkRun(state, 126), undefined);
    const tool = command("x", "a", 50, "completed");
    assert.ok(tool.kind === "tool_call");
    assert.equal(
      isHistoryWorkTool({ ...tool, tool: { kind: "mcp", server: "suco", tool: "task_followup", input: {} } }),
      false,
    );
    assert.equal(isHistoryWorkTool({ ...tool, status: "declined" }), false);
  });

  test("coalesces a new page on either side without retaining bodies or recounting overlapping live data", () => {
    const first = compactHistoryWork(workHistory(workTools(101, 100)));
    const incoming = workHistory([...workTools(1, 100), ...workTools(151, 100)]);
    const combined = compactHistoryWork({ ...first, items: new Map([...first.items, ...incoming.items]) });
    assert.equal(combined.items.size, 2);
    assert.equal(combined.historyWorkRuns?.length, 1);
    assert.equal(combined.historyWorkRuns?.[0]?.toolCount, 250);
    assert.ok(combined.items.has("cmd1") && combined.items.has("cmd250"));
  });
});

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

  test("patches streaming reasoning preview inside a live episode without rebuilding or overwriting header", () => {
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
    assert.equal(ep1.summary, "正在处理");
    assert.equal(ep1.liveActivity?.preview[0]?.label, "第一步检查 runtime");

    reason.text += "\n第二步检查 episodes";
    const second = memo(deps, state, () => (built++, inputs), [reason]).rows;
    assert.equal(built, 1, "reasoning delta only: patched in place");
    assert.deepEqual(second, buildRows(inputs, [reason]));
    const ep2 = second.find((r) => r.kind === "episode");
    assert.ok(ep2?.kind === "episode" && ep2.summary === "正在处理");
    assert.equal(ep2.liveActivity?.preview[0]?.label, "第二步检查 episodes");
    assert.notEqual(ep2, ep1);
    assert.equal(second[0], first[0]);

    // Empty reasoning starts with no preview slot and transitions cleanly into a preview slot on first readable line.
    const emptyReason = live("th2", "a", "   \n  ", "reasoning");
    const memo2 = createRowSourceMemo();
    let built2 = 0;
    const f0 = memo2(deps, state, () => (built2++, inputs), [emptyReason]).rows;
    assert.equal(built2, 1);
    assert.deepEqual(f0, buildRows(inputs, [emptyReason]));
    const epEmpty = f0.find((r) => r.kind === "episode");
    assert.ok(epEmpty?.kind === "episode");
    assert.deepEqual(epEmpty.liveActivity?.preview, []);

    emptyReason.text = "开始定位根因";
    const f1 = memo2(deps, state, () => (built2++, inputs), [emptyReason]).rows;
    assert.equal(built2, 1, "empty -> non-empty reasoning delta patches without rebuilding");
    assert.deepEqual(f1, buildRows(inputs, [emptyReason]));
    const epFilled = f1.find((r) => r.kind === "episode");
    assert.ok(epFilled?.kind === "episode");
    assert.equal(epFilled.summary, "正在处理");
    assert.equal(epFilled.liveActivity?.preview[0]?.label, "开始定位根因");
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
  test("streaming patch emits [0, 0, 0] with fresh row refs, reconciles skipped ancestors, and preserves identity on no-op", () => {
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
    assert.deepEqual(s0.spliceFrom(s0), [0, 0, 0]);

    // Only the streaming reply grows: [0, 0, 0] refreshes changed row ref without structural splice.
    const replyIdx = s0.rows.findIndex((r) => r.key === "r2");
    text.text += "二";
    const s1 = source(deps, state, () => inputs, [text, output]);
    assert.deepEqual(s1.spliceFrom(s0), [0, 0, 0]);
    assert.notEqual(s1.at(replyIdx), s0.at(replyIdx));
    assert.equal(s1.at(0), s0.at(0));

    // A skipped ancestor from the same thread/locale still reconciles structurally instead of clearing sizes.
    text.text += "三";
    const s2 = source(deps, state, () => inputs, [text, output]);
    assert.deepEqual(s2.spliceFrom(s1), [0, 0, 0]);
    assert.deepEqual(s2.spliceFrom(s0), [0, 0, 0]);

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

  test("reconciles same-thread/same-locale snapshots after cache eviction or skipped structural versions without reusing stale spans", () => {
    const cache = createMessageRowCache(4);
    const t2 = turn("b", 2, "completed");
    const u2 = user("u2", "b", 3);
    const r2 = reply("r2", "b", 4, "second");
    const baseState = fromHistory({
      sequence: 1,
      threadId: "t1",
      turns: [t2],
      items: [u2, r2],
      requests: [],
      hasMore: true,
    });
    const s0 = cache.get(baseState).source([baseState], baseState, () => inputsOf(baseState), []);

    // 1. Memory-pressure trim drops the cached memo (`expectedParentId === null`), yet a retained List
    //    holding `s0` still gets exact incremental splices instead of full-list replacement.
    cache.trim(0);
    const sSameAfterEvict = cache.get(baseState).source([baseState], baseState, () => inputsOf(baseState), []);
    assert.deepEqual(sSameAfterEvict.spliceFrom(s0), [0, 0, 0]);

    cache.forget("t1");
    const t3 = turn("c", 3, "running");
    const u3 = user("u3", "c", 5);
    const liveR3 = live("r3", "c", "hello");
    const appendedState = fromHistory({
      sequence: 2,
      threadId: "t1",
      turns: [t2, t3],
      items: [u2, r2, u3],
      requests: [],
      hasMore: true,
    });
    const appendedEntry = cache.get(appendedState);
    const s1 = appendedEntry.source([appendedState], appendedState, () => inputsOf(appendedState), [liveR3]);
    assert.deepEqual(s1.spliceFrom(s0), [2, 0, 2]);

    // 2. A streaming patch advances `s1 -> s2` with direct span `[0, 0, 0]`; comparing `s2` against the
    //    skipped ancestor `s0` recomputes `[2, 0, 2]` rather than reusing `s2`'s stale `[0, 0, 0]`.
    liveR3.text += " world";
    const s2 = appendedEntry.source([appendedState], appendedState, () => inputsOf(appendedState), [liveR3]);
    assert.deepEqual(s2.spliceFrom(s1), [0, 0, 0]);
    assert.deepEqual(s2.spliceFrom(s0), [2, 0, 2]);

    // 3. Consecutive head prepends (`loadOlder`) combine accurately against skipped ancestors.
    const t1 = turn("a", 1, "completed");
    const u1 = user("u1", "a", 1);
    const r1 = reply("r1", "a", 2, "first");
    const prepended1 = fromHistory({
      sequence: 1,
      threadId: "t1",
      turns: [t1, t2],
      items: [u1, r1, u2, r2],
      requests: [],
      hasMore: true,
    });
    const t0 = turn("z0", 0, "completed");
    const u0 = user("u0", "z0", -1);
    const r0 = reply("r0", "z0", 0, "zeroth");
    const prepended2 = fromHistory({
      sequence: 1,
      threadId: "t1",
      turns: [t0, t1, t2],
      items: [u0, r0, u1, r1, u2, r2],
      requests: [],
      hasMore: false,
    });
    const headMemo = createRowSourceMemo();
    const h0 = headMemo([baseState], baseState, () => inputsOf(baseState), []);
    const h1 = headMemo([prepended1], prepended1, () => inputsOf(prepended1), []);
    const h2 = headMemo([prepended2], prepended2, () => inputsOf(prepended2), []);
    assert.deepEqual(h1.spliceFrom(h0), [0, 0, 2]);
    assert.deepEqual(h2.spliceFrom(h1), [0, 0, 2]);
    assert.deepEqual(h2.spliceFrom(h0), [0, 0, 4]);

    // 4. Cross-thread, cross-locale, and empty transitions must still return undefined (full reset).
    const otherThreadState = fromHistory({
      sequence: 1,
      threadId: "t2",
      turns: [{ ...t2, threadId: "t2" }],
      items: [
        { ...u2, threadId: "t2" },
        { ...r2, threadId: "t2" },
      ],
      requests: [],
      hasMore: false,
    });
    const otherSnap = cache
      .get(otherThreadState)
      .source([otherThreadState], otherThreadState, () => inputsOf(otherThreadState), []);
    assert.equal(otherSnap.spliceFrom(s0), undefined);
    assert.equal(s0.spliceFrom(EMPTY_ROW_SNAPSHOT), undefined);
    assert.equal(EMPTY_ROW_SNAPSHOT.spliceFrom(s0), undefined);

    cache.forget("t1");
    const enAfterEvict = withFallbackLocale("en", () =>
      cache.get(baseState).source([baseState], baseState, () => inputsOf(baseState), []),
    );
    assert.equal(enAfterEvict.spliceFrom(s0), undefined);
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
    assert.ok(
      first[3]?.kind === "episode" &&
        first[3].summary === "正在处理" &&
        first[3].liveActivity?.preview[0]?.label === "核对第一条审查意见",
    );

    reason.text += "\n核对第二条审查意见";
    const second = memo(deps, state, () => (built++, inputs), [reason]).rows;
    assert.equal(built, 1, "post-delegation reasoning delta patches in place without rebuilding");
    assert.deepEqual(second, buildRows(inputs, [reason]));
    assert.equal(second[1], first[1], "pre-work settled episode reference stays identical");
    assert.equal(second[2], first[2], "delegation wave reference stays identical");
    assert.notEqual(second[3], first[3], "post-delegation live episode refreshes with updated reasoning");
    assert.ok(
      second[3]?.kind === "episode" &&
        second[3].summary === "正在处理" &&
        second[3].liveActivity?.preview[0]?.label === "核对第二条审查意见",
    );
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

const activityInputs = (items: Item[], status: Turn["status"] = "completed") =>
  inputsOf(
    fromHistory({
      ...history(),
      turns: [{ ...turn("a", 1, status), completedAt: status === "running" ? null : 20 }],
      items: [user("u", "a", 1), ...items],
    }),
  );

describe("computer activity in conversation history", () => {
  type Call = Extract<Item, { kind: "tool_call" }>;
  const shot = {
    kind: "artifact_revision",
    artifactKind: "image",
    environmentId: "env",
    artifactId: "art",
    revisionId: "img",
    manifestId: "manifest",
    entryPath: "shot.png",
    title: "shot.png",
    mime: "image/png",
    size: 64,
  } as const;
  const call = (n: number, title: string, patch: Partial<Call> = {}): Call => ({
    ...base("c" + n, "a", n),
    kind: "tool_call",
    tool: { kind: "mcp", server: "cua_repl", tool: "js", input: { title, code: "private code" } },
    output: null,
    status: "completed",
    ...patch,
  });
  test("first call and trailing live reasoning share one stable running indicator", () => {
    for (const status of ["running", "completed"] as const) {
      const rows = buildRows(
        activityInputs([call(2, "open", { status })], "running"),
        status === "running" ? [] : [live("r", "a", "next", "reasoning")],
      );
      const activity = rows.find((r) => r.kind === "activity");
      assert.ok(activity?.live);
      assert.equal(activity.key, "c2");
      assert.equal(activity.count, "");
      assert.ok(!rows.some((r) => (r.kind === "episode" && r.live) || (r.kind === "thinking" && r.turn)));
    }
  });
  test("replay keeps every capture in order and the last three labels across reasoning", () => {
    const rows = withFallbackLocale("zh-CN", () =>
      buildRows(
        activityInputs([
          call(2, "first", { resources: [shot, shot] }),
          { ...base("r", "a", 3), kind: "reasoning", text: "next" },
          call(4, "  second  "),
          call(5, "  "),
          call(6, "last", { resources: [shot] }),
          reply("end", "a", 7),
        ]),
        [],
      ),
    );
    assert.deepEqual(
      rows.map((r) => r.kind),
      ["item", "activity", "item", "thinking"],
    );
    const activity = rows[1];
    assert.ok(activity?.kind === "activity" && !activity.live);
    assert.equal(activity.count, "3 张");
    assert.deepEqual(
      activity.recent.map((s) => s.label),
      ["second", "操作电脑", "last"],
    );
    assert.deepEqual(
      activity.images.map((i) => i.key),
      ["c2:0", "c2:1", "c6:0"],
    );
    assert.ok(rowContainsKey(activity, "r") && rowContainsKey(activity, "c5"));
    assert.equal(rowOrdinal(activity), 6);
    assert.doesNotMatch(rowSearchableText(activity), /private code|first/);
  });
  test("normal work keeps its chronological segments around captures, including other MCP js tools", () => {
    const rows = buildRows(
      activityInputs([
        command("cmd", "a", 2, "completed"),
        call(3, "open"),
        call(4, "other", { tool: { kind: "mcp", server: "other", tool: "js", input: {} } }),
        call(5, "check"),
        reply("end", "a", 6),
      ]),
      [],
    );
    assert.deepEqual(
      rows.map((r) => r.kind),
      ["item", "episode", "activity", "episode", "activity", "item", "thinking"],
    );
    assert.equal(new Set(rows.map((r) => r.key)).size, rows.length);
  });
  test("unsuccessful calls stay individually accessible between activities", () => {
    for (const status of ["declined", "failed", "interrupted"] as const) {
      const rows = buildRows(
        activityInputs([call(2, "open"), call(3, "click", { status, output: "diagnostic" }), call(4, "retry")]),
        [],
      );
      assert.deepEqual(
        rows.filter((r) => r.kind === "activity").map((r) => r.key),
        ["c2", "c4"],
      );
      assert.ok(rows.some((r) => r.kind === "item" && r.item.kind === "tool_call" && r.item.output === "diagnostic"));
      assert.ok(rows.some((r) => r.kind === "turnEnd"));
    }
  });
  test("visible progress and steered messages separate activities in a live turn", () => {
    for (const boundary of [
      { ...reply("progress", "a", 3), phase: "commentary" as const },
      { ...user("steer", "a", 3), steered: true },
    ]) {
      const rows = buildRows(activityInputs([call(2, "open"), boundary, call(4, "inspect")], "running"), []);
      assert.deepEqual(
        rows.filter((r) => r.kind === "activity").map((r) => [r.key, r.live]),
        [
          ["c2", false],
          ["c4", true],
        ],
      );
      assert.ok(rows.findIndex((r) => r.key === boundary.id) > rows.findIndex((r) => r.key === "c2"));
      assert.ok(rows.findIndex((r) => r.key === boundary.id) < rows.findIndex((r) => r.key === "c4"));
    }
  });
  const approval = (tool: Call["tool"], deliveryStatus: "failed" | "uncertain" | "delivered") =>
    ({
      id: "p",
      runtimeInstanceId: null,
      pendingVersion: 1,
      threadId: "t1",
      turnId: "a",
      ordinal: 3,
      request: { kind: "tool_approval", tool, reason: null, allowForSession: false },
      status: "answered",
      answer: { kind: "approve", scope: "once" },
      deliveryStatus,
      createdAt: 3,
      closedAt: 4,
    }) as const;

  test("only delivered approvals of nested computer operations can bridge two calls", () => {
    for (const delivery of ["delivered", "failed", "uncertain"] as const) {
      const state = fromHistory({
        ...history(),
        turns: [turn("a", 1, "completed")],
        items: [user("u", "a", 1), call(2, "open"), call(4, "inspect")],
        requests: [approval({ kind: "mcp", server: "cua_repl", tool: "get_app_state", input: {} }, delivery)],
      });
      const rows = buildRows(inputsOf(state), []);
      assert.equal(rows.filter((r) => r.kind === "activity").length, delivery === "delivered" ? 1 : 2);
      assert.ok(rows.some((r) => rowContainsKey(r, "p")));
    }
  });
  test("an attached approval with a delivery issue remains on its original tool row", () => {
    for (const delivery of ["failed", "uncertain"] as const) {
      const first = call(2, "open");
      const state = fromHistory({
        ...history(),
        turns: [turn("a", 1, "completed")],
        items: [user("u", "a", 1), first, call(4, "inspect")],
        requests: [approval(first.tool, delivery)],
      });
      const rows = buildRows(inputsOf(state), []);
      assert.ok(rows.some((r) => r.kind === "item" && r.key === first.id && r.approval?.deliveryStatus === delivery));
      assert.deepEqual(
        rows.filter((r) => r.kind === "activity").map((r) => r.key),
        ["c4"],
      );
    }
  });
  test("only computer approvals pause a running computer action", () => {
    const current = call(2, "open", { status: "running" });
    const frame = activityInputs([current], "running");
    const activity = (tool: Call["tool"]) =>
      buildRows(
        { ...frame, pending: [{ ...approval(tool, "delivered"), status: "pending", answer: null, closedAt: null }] },
        [],
      ).find((r) => r.kind === "activity");
    assert.equal(activity(current.tool)?.live, false);
    assert.equal(activity({ kind: "mcp", server: "cua_repl", tool: "get_app_state", input: {} })?.live, false);
    assert.equal(activity({ kind: "command", command: "ls", cwd: null })?.live, true);
  });
  test("a running call before a steer leaves the indicator to the new episode", () => {
    const steer = { ...user("steer", "a", 3), steered: true };
    const rows = buildRows(activityInputs([call(2, "open", { status: "running" }), steer], "running"), []);
    assert.equal(rows.find((r) => r.kind === "activity")?.live, false);
    assert.ok(rows.some((r) => r.kind === "episode" && r.episodeId === "steer" && r.spinning));
  });
});

test("history protects the visible exchange across a partial fold changing identity", () => {
  const turns = [turn("a", 1, "completed")];
  const tail = [command("c2", "a", 3, "completed"), command("c3", "a", 4, "completed"), reply("answer", "a", 5)];
  const partial = buildRows(inputsOf(fromHistory({ ...history(), hasMore: true, turns, items: tail })), []);
  const whole = rowsOf([user("u", "a", 1), command("c1", "a", 2, "completed"), ...tail], turns);
  const target = whole.findIndex((row) => rowContainsKey(row, "c2"));
  assert.ok(target > 0);
  assert.equal(mergedHistoryIndex(partial[0]!, whole), target);
  assert.equal(mergedHistoryIndex(whole[target]!, whole), null);
  assert.equal(visibleHistoryFloor(whole, "answer"), 1);
  assert.equal(visibleHistoryFloor(whole, "missing"), null);
  assert.equal(visibleHistoryFloor(partial, "answer"), null);
});

test("a reader taking over a shared page keeps the last measured fold through repeated upward input", async () => {
  const turns = [turn("a", 1, "completed")];
  const tail = [command("c2", "a", 3, "completed"), command("c3", "a", 4, "completed"), reply("answer", "a", 5)];
  const first = buildRows(inputsOf(fromHistory({ ...history(), hasMore: true, turns, items: tail })), [])[0]!;
  const whole = rowsOf([user("u", "a", 1), command("c1", "a", 2, "completed"), ...tail], turns);
  const target = whole.findIndex((row) => rowContainsKey(row, "c2"));
  const edge = createHistoryBoundary();
  const window = { top: 0, viewport: 600, content: 1200 };
  let calls = 0;
  const observe = (top: number, visible: string) =>
    edge.observe([first], { ...window, top }, { index: 0, key: visible }, async () => {
      calls++;
      return { index: 0, offset: top - 56 };
    });
  observe(600, "answer");
  observe(64, first.key);
  observe(0, first.key);
  observe(0, first.key);
  assert.equal(calls, 2);
  assert.deepEqual(await edge.merged(whole), { index: target, offset: -56 });
  observe(0, first.key);
  observe(300, "answer");
  assert.equal(await edge.merged(whole), null);
  observe(0, first.key);
  const late = edge.merged(whole);
  edge.clear();
  assert.equal(await late, null);
});

test("a visible partial fold after a fresh-context separator can change identity during prepend", async () => {
  const turns = [{ ...turn("a", 1, "completed"), freshContext: true }];
  const tail = [command("c2", "a", 3, "completed"), command("c3", "a", 4, "completed"), reply("answer", "a", 5)];
  const partial = buildRows(inputsOf(fromHistory({ ...history(), hasMore: true, turns, items: tail })), []);
  const whole = rowsOf([user("u", "a", 1), command("c1", "a", 2, "completed"), ...tail], turns);
  const index = partial.findIndex((row) => rowContainsKey(row, "c2"));
  assert.equal(index, 1);
  const visible = { index, key: partial[index]!.key };
  const edge = createHistoryBoundary();
  const window = { top: 90, viewport: 600, content: 900 };
  edge.observe(partial, window, visible, async () => ({ index, offset: 6 }));
  const anchor = await edge.merged(whole);
  assert.ok(anchor && anchor.index > index && rowContainsKey(whole[anchor.index]!, "c2"));
  assert.equal(anchor.offset, 6);
  edge.observe(partial, window, visible, async () => ({ index: 0, offset: 6 }));
  assert.equal(await edge.merged(whole), null);
});

describe("detached history window isolation and pane-scoped row cache", () => {
  test("detached window (`hasNewer: true`) excludes live stream, future tasks, unrelated pending requests, divider:next, thinking, and queue", () => {
    const baseState = fromHistory({
      sequence: 10,
      threadId: "t1",
      turns: [turn("a", 1, "completed"), turn("b", 2, "running")],
      items: [user("u1", "a", 10), reply("r1", "a", 11)],
      requests: [],
      hasMore: true,
    });
    const detachedState = { ...baseState, hasNewer: true };
    const inWindowTask: Task = {
      id: "task-in",
      requesterThreadId: "t1",
      childThreadId: "c-in",
      title: "In window",
      task: "work",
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
      summary: "done",
      error: null,
      outerTaskId: null,
      outerGeneration: null,
      startedAt: 1,
      workMs: 10,
      resultTurnId: null,
      ordinal: 11,
      number: 1,
      waveId: "w1",
      waveTitle: "wave 1",
      waveStartedAt: 1,
      createdAt: 11,
      updatedAt: 11,
      completedAt: 12,
    };
    const futureTask: Task = {
      ...inWindowTask,
      id: "task-future",
      childThreadId: "c-future",
      title: "Future task",
      status: "running",
      ordinal: 500,
      number: 2,
      waveId: "w2",
    };
    const liveStream = live("live-tail", "b", "streaming at tail");
    const inputs: RowInputs = {
      state: detachedState,
      entries: orderedEntries(detachedState),
      tasks: [inWindowTask, futureTask],
      pending: [
        {
          id: "req-future",
          runtimeInstanceId: null,
          pendingVersion: 1,
          threadId: "t1",
          turnId: "b",
          ordinal: 505,
          request: {
            kind: "tool_approval",
            tool: { kind: "command", command: "rm", cwd: null },
            reason: null,
            allowForSession: false,
          },
          status: "pending",
          answer: null,
          deliveryStatus: "delivered",
          createdAt: 505,
          closedAt: null,
        },
      ],
      clearPending: true,
      queue: [
        {
          id: "q1",
          threadId: "t1",
          position: 1,
          text: "queued follow-up",
          resources: [],
          references: [],
          steering: false,
          preparing: false,
          pausedAt: null,
          pauseReason: null,
          origin: "user",
          taskId: null,
          generation: null,
          guest: null,
          createdAt: 600,
        },
      ],
    };

    const rows = buildRows(inputs, [liveStream]);
    assert.ok(rows.some((r) => rowContainsKey(r, "task:task-in")));
    assert.ok(!rows.some((r) => rowContainsKey(r, "task:task-future")));
    assert.ok(!rows.some((r) => r.kind === "live"));
    assert.ok(!rows.some((r) => r.kind === "thinking"));
    assert.ok(!rows.some((r) => r.kind === "waiting"));
    assert.ok(!rows.some((r) => r.kind === "queued" || r.kind === "queueHeld"));
    assert.ok(!rows.some((r) => r.key === "divider:next"));

    // Memoized source ignores live deltas on detached windows without rebuilding or patching.
    const memo = createRowSourceMemo();
    let builds = 0;
    const snap1 = memo([detachedState], detachedState, () => (builds++, inputs), [liveStream]);
    liveStream.text += " more";
    const snap2 = memo([detachedState], detachedState, () => (builds++, inputs), [liveStream]);
    assert.equal(builds, 1);
    assert.strictEqual(snap2, snap1);
  });

  test("createMessageRowCache isolates per-pane entries and forget(threadId) clears all panes for that thread", () => {
    const cache = createMessageRowCache(4);
    const tail = fromHistory(history());
    const older = {
      ...fromHistory({ ...history(), turns: [turn("a", 1, "completed")], items: [user("u1", "a", 1)] }),
      hasNewer: true,
    };
    const mainEntry = cache.get(tail, "main:t1");
    const sideEntry = cache.get(older, "side:t1");
    assert.equal(cache.size(), 2);
    assert.notStrictEqual(mainEntry.source, sideEntry.source);
    assert.strictEqual(cache.get(tail, "main:t1").source, mainEntry.source);
    assert.strictEqual(cache.get(older, "side:t1").source, sideEntry.source);
    cache.releasePane("side:t1");
    assert.equal(cache.size(), 1);
    assert.strictEqual(cache.get(tail, "main:t1").source, mainEntry.source);
    assert.notStrictEqual(cache.get(older, "side:t1").source, sideEntry.source);
    assert.equal(cache.forget("t1"), true);
    assert.equal(cache.size(), 0);
  });
});
