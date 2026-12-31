import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { Item, RuntimeRequestRecord, Task, ThreadHistory, Turn } from "@suco/protocol";
import { conversationRows, fromHistory, highestOrdinal, orderedEntries, rowContainsKey } from "./conversation.ts";
import { buildRows, endMark, newMessageSince, type RowInputs } from "./messageRows.ts";
import { groupTools } from "./toolGroups.ts";
import {
  captureRowAnchor,
  expandedBoundaryRecovery,
  findNearestOrdinalRowIndex,
  findRowAfterWindowChange,
  isOrdinalOutsideWindow,
  needsAnchorSeek,
  resolveAnchorRowIndex,
  resolveMissingAnchorFallback,
  rowEntryOrdinalRange,
  stableRowMemberKey,
  stableRowTailMemberKey,
  visibleEntryOrdinalRange,
  visibleProtectionOrdinalRange,
} from "./historyAnchor.ts";

const MODEL = { provider: "claude", model: "m", effort: null, speed: null, ultracode: false } as const;

const turn = (id: string, ordinal: number, patch: Partial<Turn> = {}): Turn => ({
  id,
  threadId: "t1",
  ordinal,
  status: "completed",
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
  completedAt: ordinal + 1,
  ...patch,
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

const reply = (id: string, turnId: string, ordinal: number): Item =>
  ({ ...base(id, turnId, ordinal), kind: "assistant_message", text: id }) as Item;

const command = (id: string, turnId: string, ordinal: number): Item =>
  ({
    ...base(id, turnId, ordinal),
    kind: "tool_call",
    tool: { kind: "command", command: id, cwd: null },
    status: "completed",
    output: "ok",
  }) as Item;

const followupCall = (id: string, turnId: string, ordinal: number, generation: number): Item => ({
  ...base(id, turnId, ordinal),
  kind: "tool_call",
  tool: { kind: "mcp", server: "suco", tool: "task_followup", input: { taskId: "k1", message: "继续" } },
  status: "completed",
  output: JSON.stringify({ taskId: "k1", generation, status: "running" }),
});

const task = (id: string, ordinal: number): Task => ({
  id,
  requesterThreadId: "t1",
  childThreadId: `c-${id}`,
  title: `task ${id}`,
  task: "do work",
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
  ordinal,
  number: ordinal,
  waveId: "w1",
  waveTitle: "wave",
  waveStartedAt: 1,
  createdAt: ordinal,
  updatedAt: ordinal,
  completedAt: ordinal + 1,
});

function rowsOf(
  page: Partial<ThreadHistory> & { turns: Turn[]; items: Item[]; requests?: RuntimeRequestRecord[] },
  tasks: Task[] = [],
) {
  const state = fromHistory({
    sequence: 1,
    threadId: "t1",
    hasMore: false,
    requests: [],
    ...page,
  });
  const inputs: RowInputs = {
    state,
    entries: orderedEntries(state),
    tasks,
    pending: [],
    clearPending: false,
    queue: [],
  };
  return { state, rows: buildRows(inputs, []) };
}

describe("historyAnchor", () => {
  test("captures stable memberKey and entry ordinal (never turn ordinal) across folded rows and dividers", () => {
    const t1 = turn("turn-1", 1, { freshContext: true });
    const { rows } = rowsOf(
      {
        turns: [t1],
        items: [
          user("u1", "turn-1", 101),
          command("c1", "turn-1", 102),
          command("c2", "turn-1", 103),
          reply("r1", "turn-1", 105),
        ],
      },
      [task("tk1", 104)],
    );

    const dividerIdx = rows.findIndex((r) => r.kind === "divider");
    assert.ok(dividerIdx >= 0);
    assert.equal(rowEntryOrdinalRange(rows[dividerIdx]!), null);
    // Divider derives nearest forward entry ordinal (101), never turn ordinal (1).
    const dividerAnchor = captureRowAnchor(rows, dividerIdx, 8);
    assert.equal(dividerAnchor?.ordinal, 101);
    assert.equal(dividerAnchor?.offset, 8);

    const epIdx = rows.findIndex((r) => r.kind === "episode");
    assert.ok(epIdx >= 0);
    const epRow = rows[epIdx]!;
    assert.equal(stableRowMemberKey(epRow), "c1");
    assert.deepEqual(rowEntryOrdinalRange(epRow), { min: 102, max: 103 });
    const epAnchor = captureRowAnchor(rows, epIdx, 14);
    assert.deepEqual(epAnchor, { key: epRow.key, offset: 14, memberKey: "c1", ordinal: 102 });
  });

  test("resolves anchors across fold key replacement via memberKey", () => {
    const t1 = turn("turn-1", 1);
    const partial = rowsOf({
      hasMore: true,
      turns: [t1],
      items: [command("c2", "turn-1", 52), command("c3", "turn-1", 53), reply("r1", "turn-1", 54)],
    }).rows;
    const whole = rowsOf({
      hasMore: false,
      turns: [t1],
      items: [
        user("u1", "turn-1", 50),
        command("c1", "turn-1", 51),
        command("c2", "turn-1", 52),
        command("c3", "turn-1", 53),
        reply("r1", "turn-1", 54),
      ],
    }).rows;

    const partialEpIdx = partial.findIndex((r) => r.kind === "episode");
    assert.ok(partialEpIdx >= 0);
    const saved = captureRowAnchor(partial, partialEpIdx, 12);
    assert.ok(saved && saved.memberKey === "c2" && saved.ordinal === 52);

    const wholeEpIdx = whole.findIndex((r) => r.kind === "episode");
    assert.ok(wholeEpIdx >= 0);
    assert.notEqual(whole[wholeEpIdx]!.key, saved.key);
    assert.equal(resolveAnchorRowIndex(whole, saved), wholeEpIdx);
  });

  test("detects out-of-window ordinals and resolves missing anchor fallbacks (seek, rollback, nearest)", () => {
    const t1 = turn("turn-1", 1);
    const { state, rows } = rowsOf({
      hasMore: true,
      turns: [t1],
      items: [user("u1", "turn-1", 100), reply("r1", "turn-1", 110)],
    });
    const detached = { ...state, hasNewer: true };

    assert.equal(highestOrdinal(detached), 110);
    assert.equal(isOrdinalOutsideWindow(detached, 50), "older");
    assert.equal(isOrdinalOutsideWindow(detached, 105), null);
    assert.equal(isOrdinalOutsideWindow(detached, 200), "newer");
    assert.equal(isOrdinalOutsideWindow(state, 200), null);

    // Outside loaded window -> direct seek instead of jumping to bottom.
    assert.equal(needsAnchorSeek({ key: "old", offset: 0, ordinal: 50 }, detached), true);
    assert.deepEqual(resolveMissingAnchorFallback({ key: "old", offset: 0, ordinal: 50 }, rows, detached, null, true), {
      kind: "seek",
      ordinal: 50,
    });
    assert.deepEqual(
      resolveMissingAnchorFallback({ key: "newer", offset: 0, ordinal: 200 }, rows, detached, null, true),
      { kind: "seek", ordinal: 200 },
    );

    // Rolled back past live tail (`!hasNewer` and `ordinal > newest`) -> followEnd.
    assert.deepEqual(
      resolveMissingAnchorFallback({ key: "rolled", offset: 0, ordinal: 200 }, rows, state, null, true),
      { kind: "followEnd" },
    );

    // Missing mid-window item (e.g. deleted or seek returned nearby page) -> nearest remaining row.
    assert.deepEqual(
      resolveMissingAnchorFallback({ key: "gone", offset: 0, ordinal: 108 }, rows, detached, null, false),
      { kind: "nearest", index: 1, ordinal: 110 },
    );
    assert.equal(findNearestOrdinalRowIndex(rows, 102), 0);
  });

  test("computes inclusive visible entry ordinal range across folded rows and ignores synthetic tail rows", () => {
    const t1 = turn("turn-1", 1, { freshContext: true });
    const { rows } = rowsOf({
      turns: [t1],
      items: [
        user("u1", "turn-1", 20),
        command("c1", "turn-1", 21),
        command("c2", "turn-1", 22),
        reply("r1", "turn-1", 23),
      ],
    });
    // rows: [divider, u1(20), episode(21..22), r1(23), thinking]
    assert.deepEqual(visibleEntryOrdinalRange(rows, 0, 2), { firstOrdinal: 20, lastOrdinal: 22 });
    assert.deepEqual(visibleEntryOrdinalRange(rows, 2, rows.length - 1), { firstOrdinal: 21, lastOrdinal: 23 });
    // Extra measured anchor index expands the protected range.
    assert.deepEqual(visibleEntryOrdinalRange(rows, 2, 3, 1), { firstOrdinal: 20, lastOrdinal: 23 });
    // Purely synthetic range yields null.
    assert.equal(visibleEntryOrdinalRange(rows, 0, 0), null);
    assert.equal(visibleEntryOrdinalRange(rows, rows.length - 1, rows.length - 1), null);
  });

  test("M2: collapsed episode/tools folds do not hard-pin hundreds of folded items, while expanded folds protect full range", () => {
    const t1 = turn("turn-1", 1);
    const cmds = Array.from({ length: 60 }, (_, i) => command(`c${i + 1}`, "turn-1", 101 + i));
    const { rows } = rowsOf({
      hasMore: true,
      turns: [t1],
      items: [user("u1", "turn-1", 100), ...cmds, reply("r1", "turn-1", 200)],
    });
    // rows: [u1(100), episode(101..160), r1(200)]
    const epIdx = rows.findIndex((r) => r.kind === "episode");
    const replyIdx = rows.findIndex((r) => r.kind === "item" && r.item.id === "r1");
    const userIdx = rows.findIndex((r) => r.kind === "item" && r.item.id === "u1");
    assert.ok(userIdx >= 0 && epIdx > userIdx && replyIdx > epIdx);
    const epRow = rows[epIdx]!;
    assert.deepEqual(rowEntryOrdinalRange(epRow), { min: 101, max: 160 });

    // Collapsed leading episode + visible reply: only pins trailing edge (160) of collapsed episode, NOT 101..160!
    assert.deepEqual(
      visibleProtectionOrdinalRange(rows, epIdx, replyIdx, {
        direction: "newer",
        isEpisodeOpen: () => false,
      }),
      { firstOrdinal: 160, lastOrdinal: 200 },
    );

    // Collapsed trailing episode + preceding user message: only pins leading edge (101) of collapsed episode!
    assert.deepEqual(
      visibleProtectionOrdinalRange(rows, userIdx, epIdx, {
        direction: "older",
        isEpisodeOpen: () => false,
      }),
      { firstOrdinal: 100, lastOrdinal: 101 },
    );

    // Single collapsed episode filling the viewport alone: pins direction-aligned edge (`min` for older, `max` for newer).
    assert.deepEqual(
      visibleProtectionOrdinalRange(rows, epIdx, epIdx, {
        direction: "older",
        isEpisodeOpen: () => false,
      }),
      { firstOrdinal: 101, lastOrdinal: 101 },
    );
    assert.deepEqual(
      visibleProtectionOrdinalRange(rows, epIdx, epIdx, {
        direction: "newer",
        isEpisodeOpen: () => false,
      }),
      { firstOrdinal: 160, lastOrdinal: 160 },
    );

    // Expanded episode protects its FULL [101, 160] range!
    assert.deepEqual(
      visibleProtectionOrdinalRange(rows, epIdx, replyIdx, {
        direction: "newer",
        isEpisodeOpen: (episodeId) => epRow.kind === "episode" && episodeId === epRow.episodeId,
      }),
      { firstOrdinal: 101, lastOrdinal: 200 },
    );
  });

  test("M2: collapsed tools row and head-trimmed folds keep stable identity via findRowAfterWindowChange", () => {
    const t1 = turn("turn-1", 1);
    const runningTurn = turn("turn-live", 2, { status: "running", completedAt: null });
    const toolsRowsOf = (items: Item[]) => {
      const state = fromHistory({
        sequence: 1,
        threadId: "t1",
        hasMore: true,
        turns: [runningTurn],
        items,
        requests: [],
      });
      return groupTools(conversationRows(state, [], orderedEntries(state), []));
    };
    const fullTools = toolsRowsOf([
      command("rt1", "turn-live", 301),
      command("rt2", "turn-live", 302),
      command("rt3", "turn-live", 303),
      command("rt4", "turn-live", 304),
    ]);
    const toolsIdx = fullTools.findIndex((r) => r.kind === "tools");
    assert.ok(toolsIdx >= 0);
    const toolsRow = fullTools[toolsIdx]!;
    assert.equal(stableRowMemberKey(toolsRow), "rt1");
    assert.equal(stableRowTailMemberKey(toolsRow), "rt4");

    // Collapsed tools row alone protects only a single edge ordinal.
    assert.deepEqual(
      visibleProtectionOrdinalRange(fullTools, toolsIdx, toolsIdx, {
        direction: "newer",
        isToolsOpen: () => false,
      }),
      { firstOrdinal: 304, lastOrdinal: 304 },
    );

    // Head-trim drops rt1..rt3, leaving only rt4 -> tools row collapses into a standalone `item` row ("rt4")!
    // `findRowAfterWindowChange` MUST still locate it via trailing member key so scroll position does not jump.
    const trimmedToOne = toolsRowsOf([command("rt4", "turn-live", 304)]);
    const survivedIdx = findRowAfterWindowChange(toolsRow, trimmedToOne);
    assert.ok(survivedIdx >= 0);
    assert.equal(trimmedToOne[survivedIdx]!.key, "rt4");

    // Similarly, a head-trimmed collapsed `episode` whose leading commands were trimmed still matches via trailing member.
    const fullEp = rowsOf({
      hasMore: true,
      turns: [t1],
      items: [
        command("c1", "turn-1", 401),
        command("c2", "turn-1", 402),
        command("c3", "turn-1", 403),
        reply("r1", "turn-1", 404),
      ],
    }).rows;
    const epRow = fullEp.find((r) => r.kind === "episode");
    assert.ok(epRow);
    const headTrimmedEp = rowsOf({
      hasMore: true,
      turns: [t1],
      items: [command("c3", "turn-1", 403), reply("r1", "turn-1", 404)],
    }).rows;
    const matchedEpIdx = findRowAfterWindowChange(epRow, headTrimmedEp);
    assert.ok(matchedEpIdx >= 0);
    assert.equal(headTrimmedEp[matchedEpIdx]!.kind, "episode");
  });

  test("M2: expandedBoundaryRecovery triggers only when an expanded fold touches a truncated boundary", () => {
    const t1 = turn("turn-1", 1);
    const { state, rows } = rowsOf({
      hasMore: true,
      turns: [t1],
      items: [command("c2", "turn-1", 502), command("c3", "turn-1", 503), reply("r1", "turn-1", 504)],
    });
    const epRow = rows.find((r) => r.kind === "episode");
    assert.ok(epRow && epRow.kind === "episode");

    // Collapsed boundary episode -> no recovery (prevents unwanted refetch).
    assert.equal(expandedBoundaryRecovery(rows, state, { isEpisodeOpen: () => false }), null);

    // Expanded boundary episode touching `hasMore` -> requests `"older"` recovery.
    const olderRec = expandedBoundaryRecovery(rows, state, {
      isEpisodeOpen: (id) => id === epRow.episodeId,
    });
    assert.equal(olderRec?.direction, "older");
    assert.equal(olderRec?.row.key, epRow.key);

    // Once `hasMore` is false (start of history reached) -> no recovery.
    assert.equal(expandedBoundaryRecovery(rows, { ...state, hasMore: false }, { isEpisodeOpen: () => true }), null);

    // Detached newer boundary: expanded trailing episode touching `hasNewer` -> requests `"newer"` recovery.
    const newerCase = rowsOf({
      hasMore: false,
      turns: [t1],
      items: [user("u1", "turn-1", 600), command("c1", "turn-1", 601), command("c2", "turn-1", 602)],
    });
    const newerState = { ...newerCase.state, hasNewer: true };
    const newerRec = expandedBoundaryRecovery(newerCase.rows, newerState, { isEpisodeOpen: () => true });
    assert.equal(newerRec?.direction, "newer");
  });

  test("preserves delegation wave anchor and ordinal range across pagination tail truncation and reconnection", () => {
    const t1 = turn("turn-1", 1);
    const t2 = turn("turn-2", 2, { requestedBy: "system" });
    const k1 = { ...task("k1", 703), waveId: "u1", generation: 2 };
    const k2 = { ...task("k2", 704), waveId: "u1" };
    const commentary: Item = {
      ...base("cm1", "turn-1", 702),
      kind: "assistant_message",
      text: "先委派两个子任务。",
      phase: "commentary",
    };
    const wake: Item = {
      ...base("w1", "turn-2", 705),
      kind: "user_message",
      text: "wake",
      resources: [],
      origin: "system",
      taskId: "k1",
      references: [],
    };
    const followup = followupCall("fu1", "turn-2", 706, 2);

    // Tail-truncated window (`hasNewer: true`) falls back to emitFlatFallback while keeping delegations rows.
    const truncated = rowsOf(
      {
        hasMore: false,
        hasNewer: true,
        turns: [t1, t2],
        items: [user("u1", "turn-1", 701), commentary, wake, followup],
      },
      [k1, k2],
    ).rows;
    const reconnected = rowsOf(
      {
        hasMore: false,
        turns: [t1, t2],
        items: [user("u1", "turn-1", 701), commentary, wake, followup, reply("rFinal", "turn-2", 707)],
      },
      [k1, k2],
    ).rows;

    const truncWaveIdx = truncated.findIndex((r) => r.key === "delegations:task:k1");
    const truncFuIdx = truncated.findIndex((r) => r.key === "delegations:followup:fu1");
    assert.ok(truncWaveIdx >= 0 && truncFuIdx > truncWaveIdx);
    const waveRow = truncated[truncWaveIdx]!;
    const fuRow = truncated[truncFuIdx]!;
    assert.deepEqual(rowEntryOrdinalRange(waveRow), { min: 703, max: 704 });
    assert.deepEqual(rowEntryOrdinalRange(fuRow), { min: 706, max: 706 });
    assert.equal(stableRowMemberKey(waveRow), "task:k1");
    assert.equal(stableRowTailMemberKey(waveRow), "task:k2");

    const waveAnchor = captureRowAnchor(truncated, truncWaveIdx, 10);
    const fuAnchor = captureRowAnchor(truncated, truncFuIdx, 6);
    assert.deepEqual(waveAnchor, { key: "delegations:task:k1", offset: 10, memberKey: "task:k1", ordinal: 703 });
    assert.deepEqual(fuAnchor, { key: "delegations:followup:fu1", offset: 6, memberKey: "followup:fu1", ordinal: 706 });

    const reconWaveIdx = reconnected.findIndex((r) => r.key === "delegations:task:k1");
    assert.ok(reconWaveIdx >= 0);
    const merged = reconnected[reconWaveIdx]!;
    assert.ok(merged.kind === "delegations" && merged.delegations[0]?.followups === 1);
    assert.deepEqual(rowEntryOrdinalRange(merged), { min: 703, max: 706 });
    assert.equal(stableRowTailMemberKey(merged), "followup:fu1");
    assert.equal(resolveAnchorRowIndex(reconnected, waveAnchor), reconWaveIdx);
    assert.equal(resolveAnchorRowIndex(reconnected, fuAnchor), reconWaveIdx);
    assert.equal(findRowAfterWindowChange(waveRow, reconnected), reconWaveIdx);
    assert.equal(findRowAfterWindowChange(fuRow, reconnected), reconWaveIdx);
  });

  test("a failed turn can load or trim the initial delegation without losing merged follow-ups", () => {
    const turns = [turn("t1", 1, { status: "failed", error: "boom" })];
    const tasks = [{ ...task("k1", 2), waveId: "u1", generation: 3 }];
    const first = followupCall("first", "t1", 3, 2);
    const last = followupCall("last", "t1", 4, 3);
    const page = rowsOf({ turns, items: [first], hasMore: true, hasNewer: true }, tasks).rows;
    const full = rowsOf({ turns, items: [user("u1", "t1", 1), first, last] }, tasks).rows;
    const old = page.findIndex((r) => r.key === "delegations:followup:first");
    const merged = full.findIndex((r) => r.key === "delegations:task:k1");
    assert.ok(old >= 0 && merged >= 0);
    assert.ok(!rowContainsKey(page[old]!, "task:k1"));
    assert.equal(resolveAnchorRowIndex(full, captureRowAnchor(page, old, 4)), merged);
    assert.equal(findRowAfterWindowChange(page[old]!, full), merged);
    assert.equal(findRowAfterWindowChange(full[merged]!, page), old);
    assert.deepEqual(rowEntryOrdinalRange(full[merged]!), { min: 2, max: 4 });
    assert.equal(endMark(full).message, "followup:last");
    assert.equal(newMessageSince(full, endMark(page)), true);
    const tail = rowsOf({ turns, items: [last], hasMore: true }, tasks).rows;
    assert.equal(newMessageSince(full, endMark(tail)), false);
  });
});
