import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ArtifactRef, Item, LiveItem, RuntimeRequestRecord, Task, ThreadHistory, Turn } from "@suco/protocol";
import {
  CODE_FOLD_LINES,
  codeBlockKey,
  EPISODE_CHECKLIST_REVEAL_KEY,
  findEpisodeMatchKey,
  findRows,
  fromHistory,
  orderEpisodeDelegations,
  orderedEntries,
  rowContainsKey,
  visibleEpisodeDelegations,
} from "./conversation.ts";
import {
  episodeBodyMaxHeight,
  foldEpisodes,
  formatDuration,
  formatElapsed,
  formatWorkedLabel,
  liveReasoningLabel,
  nextEpisodeFollowState,
  reasoningPreview,
} from "./episodes.ts";
import { buildRows, type RowInputs } from "./messageRows.ts";

const CODEX = { provider: "codex", model: "gpt-6.2-sol", effort: null, speed: null, ultracode: false } as const;
const ASTRA = { provider: "codex", model: "gpt-6.2-astra", effort: null, speed: null, ultracode: false } as const;

const turn = (id: string, ordinal: number, patch: Partial<Turn> = {}): Turn => ({
  id,
  threadId: "t1",
  ordinal,
  status: "completed",
  workspaceId: "w",
  workspaceVersion: 1,
  requestedBy: "user",
  model: CODEX,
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
  createdAt: ordinal * 10_000,
  startedAt: ordinal * 10_000,
  completedAt: ordinal * 10_000 + 4_000,
  ...patch,
});

const base = (id: string, turnId: string, ordinal: number) => ({
  id,
  threadId: "t1",
  turnId,
  ordinal,
  createdAt: ordinal * 1_000,
  updatedAt: ordinal * 1_000 + 500,
});

const userMsg = (
  id: string,
  turnId: string,
  ordinal: number,
  patch: Partial<Extract<Item, { kind: "user_message" }>> = {},
): Item => ({
  ...base(id, turnId, ordinal),
  kind: "user_message",
  text: id,
  resources: [],
  origin: "user",
  taskId: null,
  references: [],
  ...patch,
});

const assistant = (
  id: string,
  turnId: string,
  ordinal: number,
  text: string,
  phase?: "commentary" | "final",
): Item => ({
  ...base(id, turnId, ordinal),
  kind: "assistant_message",
  text,
  ...(phase ? { phase } : {}),
});

const reasoning = (id: string, turnId: string, ordinal: number, text: string): Item => ({
  ...base(id, turnId, ordinal),
  kind: "reasoning",
  text,
});

const toolCall = (
  id: string,
  turnId: string,
  ordinal: number,
  tool: Extract<Item, { kind: "tool_call" }>["tool"],
  patch: Partial<Extract<Item, { kind: "tool_call" }>> = {},
): Item => ({
  ...base(id, turnId, ordinal),
  kind: "tool_call",
  tool,
  status: "completed",
  output: "ok",
  ...patch,
});

const makeTask = (id: string, ordinal: number, patch: Partial<Task> = {}): Task => ({
  id,
  requesterThreadId: "t1",
  childThreadId: `child-${id}`,
  title: `Task ${id}`,
  task: `Do ${id}`,
  context: null,
  projectId: null,
  target: ASTRA,
  contextMode: "task_only",
  permissionMode: "auto",
  writeScope: null,
  scopeCheck: null,
  source: "agent",
  generation: 1,
  status: "completed",
  summary: `Summary for ${id}`,
  error: null,
  outerTaskId: null,
  outerGeneration: null,
  startedAt: 20_000,
  workMs: 123_000,
  resultTurnId: null,
  ordinal,
  number: 1,
  waveId: "u1",
  waveTitle: "u1",
  waveStartedAt: 10_000,
  createdAt: 15_000,
  updatedAt: 143_000,
  completedAt: 143_000,
  ...patch,
});

function build(
  turns: Turn[],
  items: Item[],
  opts: {
    tasks?: Task[];
    requests?: RuntimeRequestRecord[];
    pending?: RuntimeRequestRecord[];
    live?: LiveItem[];
  } = {},
) {
  const history: ThreadHistory = {
    sequence: 1,
    threadId: "t1",
    turns,
    items,
    requests: opts.requests ?? [],
    hasMore: false,
  };
  const state = fromHistory(history);
  const inputs: RowInputs = {
    state,
    entries: orderedEntries(state),
    tasks: opts.tasks ?? [],
    pending: opts.pending ?? [],
    clearPending: false,
    queue: [],
  };
  return buildRows(inputs, opts.live ?? []);
}

function settledFallbackSummary(items: Item[], tasks: Task[] = []) {
  // Missing turn `completedAt` (e.g. legacy completed turn) makes duration unavailable -> falls back to short summary.
  const rows = build(
    [turn("t1", 1, { completedAt: null })],
    [userMsg("u1", "t1", 1), ...items, assistant("rFinal", "t1", 99, "完成。", "final")],
    { tasks },
  );
  const ep = rows.find((r) => r.kind === "episode");
  assert.ok(ep?.kind === "episode" && ep.live === false);
  assert.equal(ep.summary.includes("\u00b7"), false, `no middle dot in ${ep.summary}`);
  return { summary: ep.summary, outcomes: ep.outcomes };
}

test("agent timers round to whole seconds and keep two second digits after a minute", () => {
  assert.equal(formatElapsed(-100), "0 秒");
  assert.equal(formatElapsed(1_600), "2 秒");
  assert.equal(formatElapsed(59_499), "59 秒");
  assert.equal(formatElapsed(59_500), "1 分 00 秒");
  assert.equal(formatElapsed(125_000), "2 分 05 秒");
  assert.equal(formatElapsed(129_000), "2 分 09 秒");
  assert.equal(formatElapsed(130_000), "2 分 10 秒");
});

describe("formatDuration", () => {
  test("formats milliseconds cleanly without 60-second rollover bugs", () => {
    assert.equal(formatDuration(1_600), "1.6 秒");
    assert.equal(formatDuration(4_200), "4.2 秒");
    assert.equal(formatDuration(24_000), "24 秒");
    assert.equal(formatDuration(59_800), "1 分 00 秒");
    assert.equal(formatDuration(119_800), "2 分 00 秒");
    assert.equal(formatDuration(123_000), "2 分 03 秒");
    assert.equal(formatDuration(602_000), "10 分 02 秒");
  });
});

describe("formatWorkedLabel", () => {
  test("formats settled episode durations across sub-second, second, minute, and hour boundaries without rollover bugs", () => {
    assert.equal(formatWorkedLabel(-100), "用时不到 1 秒");
    assert.equal(formatWorkedLabel(0), "用时不到 1 秒");
    assert.equal(formatWorkedLabel(500), "用时不到 1 秒");
    assert.equal(formatWorkedLabel(999), "用时不到 1 秒");
    assert.equal(formatWorkedLabel(1_000), "用时 1 秒");
    assert.equal(formatWorkedLabel(1_499), "用时 1 秒");
    assert.equal(formatWorkedLabel(1_500), "用时 2 秒");
    assert.equal(formatWorkedLabel(19_000), "用时 19 秒");
    assert.equal(formatWorkedLabel(59_499), "用时 59 秒");
    assert.equal(formatWorkedLabel(59_500), "用时 1 分");
    assert.equal(formatWorkedLabel(60_000), "用时 1 分");
    assert.equal(formatWorkedLabel(61_000), "用时 1 分 1 秒");
    assert.equal(formatWorkedLabel(119_800), "用时 2 分");
    assert.equal(formatWorkedLabel(148_000), "用时 2 分 28 秒");
    assert.equal(formatWorkedLabel(3_599_499), "用时 59 分 59 秒");
    assert.equal(formatWorkedLabel(3_599_500), "用时 1 小时");
    assert.equal(formatWorkedLabel(3_600_000), "用时 1 小时");
    assert.equal(formatWorkedLabel(3_659_000), "用时 1 小时");
    assert.equal(formatWorkedLabel(3_660_000), "用时 1 小时 1 分");
    assert.equal(formatWorkedLabel(5_400_000), "用时 1 小时 30 分");
  });
});

describe("reasoningPreview", () => {
  test("extracts clean first-line settled preview and latest-line streaming preview with fallbacks", () => {
    assert.equal(reasoningPreview("", false), "思考过程");
    assert.equal(reasoningPreview("   \n  ", true), "正在思考…");
    assert.equal(reasoningPreview("**先确认现有导出模块**\n接下来检查 8 MiB 限制", false), "先确认现有导出模块");
    assert.equal(reasoningPreview("**先确认现有导出模块**\n接下来检查 8 MiB 限制", true), "接下来检查 8 MiB 限制");
    assert.equal(reasoningPreview("### 检查快捷键冲突\n- 确认 ⌘⇧E", false), "检查快捷键冲突");
    assert.equal(reasoningPreview("**正在检查导出", true), "正在检查导出");
    assert.equal(reasoningPreview("```ts\nconst x = 1\n```", true), "const x = 1");
    assert.equal(liveReasoningLabel(""), "正在思考");
    assert.equal(liveReasoningLabel("  \n  "), "正在思考");
    assert.equal(liveReasoningLabel("**先确认现有导出模块**\n接下来检查 8 MiB 限制"), "思考：接下来检查 8 MiB 限制");
  });
});

describe("foldEpisodes", () => {
  test("pure text reply emits no episode fold and attaches no episodeTiming", () => {
    const rows = build(
      [turn("t1", 1, { startedAt: 1000, completedAt: 2600 })],
      [userMsg("u1", "t1", 1), assistant("r1", "t1", 2, "明白，只留在本地。")],
    );
    assert.deepEqual(
      rows.map((r) => r.kind),
      ["item", "item", "thinking"],
    );
    const reply = rows[1]!;
    assert.ok(reply.kind === "item");
    assert.equal("episodeTiming" in reply, false);
  });

  test("simple Q&A with 1 reasoning + 1 command flattens cleanly into single-level episode with worked duration", () => {
    const rows = build(
      [turn("t1", 1, { startedAt: 10_000, completedAt: 29_000 })],
      [
        userMsg("u1", "t1", 1),
        reasoning("th1", "t1", 2, "**查看最新提交**\n读 HEAD 即可"),
        toolCall("c1", "t1", 3, {
          kind: "command",
          command: "git log -1 --oneline",
          cwd: null,
          title: "查看最近一次提交",
        }),
        assistant("r1", "t1", 4, "最新提交是 db10a043。"),
      ],
    );
    assert.deepEqual(
      rows.map((r) => r.kind),
      ["item", "episode", "item", "thinking"],
    );
    const ep = rows[1]!;
    assert.ok(ep.kind === "episode" && ep.live === false);
    assert.equal(ep.summary, "用时 19 秒");
    assert.deepEqual(
      ep.steps.map((s) => s.kind),
      ["reasoning", "tool"],
    );
  });

  test("reasoning-only episode folds with worked duration and falls back to 思考过程 when duration is unavailable", () => {
    const timedRows = build(
      [turn("t1", 1, { startedAt: 10_000, completedAt: 10_600 })],
      [userMsg("u1", "t1", 1), reasoning("th1", "t1", 2, "先理清思路"), assistant("r1", "t1", 3, "这是回答。")],
    );
    const timedEp = timedRows[1]!;
    assert.ok(timedEp.kind === "episode");
    assert.equal(timedEp.summary, "用时不到 1 秒");

    const untimedRows = build(
      [turn("t1", 1, { completedAt: null })],
      [userMsg("u1", "t1", 1), reasoning("th1", "t1", 2, "先理清思路"), assistant("r1", "t1", 3, "这是回答。")],
    );
    const untimedEp = untimedRows[1]!;
    assert.ok(untimedEp.kind === "episode");
    assert.equal(untimedEp.summary, "思考过程");
  });

  test("multi-step task stays strictly flat (1 level, zero nested tool groups), omits failed outcome badge, and keeps failed step in expanded steps", () => {
    const rows = build(
      [turn("t1", 1, { startedAt: 10_000, completedAt: 34_000 })],
      [
        userMsg("u1", "t1", 1),
        assistant("m1", "t1", 2, "我先看配置。", "commentary"),
        toolCall("c1", "t1", 3, {
          kind: "command",
          command: "cat package.json",
          cwd: null,
          actions: [{ type: "read", name: "package.json", path: "package.json" }],
        }),
        toolCall("c1b", "t1", 4, {
          kind: "command",
          command: "cat tsconfig.json",
          cwd: null,
          actions: [{ type: "read", name: "tsconfig.json", path: "tsconfig.json" }],
        }),
        assistant("m2", "t1", 5, "接下来跑检查。", "commentary"),
        toolCall(
          "c2",
          "t1",
          6,
          { kind: "command", command: "pnpm check", cwd: null, title: "跑类型检查" },
          { status: "failed" },
        ),
        assistant("r1", "t1", 7, "暂不建议迁移。", "final"),
      ],
    );
    const ep = rows[1]!;
    assert.ok(ep.kind === "episode" && ep.live === false);
    assert.equal(ep.summary, "用时 24 秒");
    assert.deepEqual(ep.outcomes, []);
    assert.deepEqual(
      ep.steps.map((s) => s.kind),
      ["commentary", "tool", "tool", "commentary", "tool"],
    );
    const failedStep = ep.steps.at(-1);
    assert.ok(failedStep?.kind === "tool" && failedStep.item.status === "failed");
  });

  test("commander episode stays live while delegation runs, then settles with cross-wave wall-clock duration", () => {
    const t1 = turn("t1", 1, { startedAt: 10_000, completedAt: 30_000 });
    const runningTask = makeTask("k1", 4, { status: "running", completedAt: null, workMs: 0, startedAt: 30_000 });

    const liveRows = build(
      [t1],
      [
        userMsg("u1", "t1", 1),
        toolCall("c1", "t1", 2, {
          kind: "command",
          command: "cat a.ts",
          cwd: null,
          actions: [{ type: "read", name: "a.ts", path: "a.ts" }],
        }),
        assistant("m1", "t1", 3, "先派 Astra 实现。", "commentary"),
      ],
      { tasks: [runningTask] },
    );
    const liveEp = liveRows.find((r) => r.kind === "episode" && r.episodeId === "u1");
    assert.ok(liveEp?.kind === "episode" && liveEp.live === true && liveEp.spinning === true);
    assert.equal(liveEp.summary, "等待委派回复");
    // While working, process commentary stays visible directly outside BEFORE the single-line activity bar;
    // delegations stay anchored persistently on the episode row across live -> settled (Scheme A).
    assert.deepEqual(
      liveRows.map((r) => r.key),
      ["u1", "m1", "episode:u1", "thinking"],
    );
    const liveCommentaryRow = liveRows[1]!;
    assert.ok(
      liveCommentaryRow.kind === "item" && liveCommentaryRow.commentary === true && liveCommentaryRow.end === undefined,
    );
    assert.deepEqual(
      liveEp.steps.map((s) => s.key),
      ["c1", "task:k1"],
      "tool steps and task launch milestone stay in timeline without duplicating visible commentary",
    );
    assert.deepEqual(
      liveEp.delegations?.map((d) => [d.key, d.task.id, d.followups, d.superseded ?? false]),
      [["task:k1", "k1", 0, false]],
      "running delegation stays persistently anchored on the live episode row",
    );
    assert.equal(
      liveEp.liveActivity?.tail.some((entry) => entry.key === "task:k1"),
      false,
      "live tail does not duplicate delegations already shown beneath the episode header",
    );
    assert.equal(
      liveRows.some((r) => r.kind === "waiting"),
      false,
      "no duplicate waiting tail row when live episode already shows 等待委派回复",
    );

    // Now the delegation finishes, wakes the parent (t2), parent checks status and writes final reply.
    const doneTask = makeTask("k1", 4, {
      status: "completed",
      startedAt: 30_000,
      completedAt: 153_000,
      workMs: 123_000,
    });
    const t2 = turn("t2", 2, { requestedBy: "system", startedAt: 153_000, completedAt: 171_000 });
    const settledRows = build(
      [t1, t2],
      [
        userMsg("u1", "t1", 1),
        toolCall("c1", "t1", 2, {
          kind: "command",
          command: "cat a.ts",
          cwd: null,
          actions: [{ type: "read", name: "a.ts", path: "a.ts" }],
        }),
        assistant("m1", "t1", 3, "先派 Astra 实现。", "commentary"),
        userMsg("w1", "t2", 5, { origin: "system", taskId: "k1" }),
        toolCall("cap1", "t1", 2.5, { kind: "mcp", server: "suco", tool: "capabilities", input: {} }),
        toolCall("ts1", "t2", 6, { kind: "mcp", server: "suco", tool: "task_status", input: { taskId: "k1" } }),
        assistant("rFinal", "t2", 7, "已完成并验收通过。", "final"),
      ],
      { tasks: [doneTask] },
    );
    assert.deepEqual(
      settledRows.map((r) => r.kind),
      ["item", "episode", "item", "thinking"],
    );
    const ep = settledRows[1]!;
    assert.ok(ep.kind === "episode" && ep.live === false);
    // 171_000 - 10_000 = 161_000ms = 2 分 41 秒 wall clock across wake-up turn
    assert.equal(ep.summary, "用时 2 分 41 秒");
    // Same-episode WakeNotice is superseded by the compact Agent row; clean suco.capabilities and suco.task_status
    // housekeeping calls are silently merged out of both steps and summary.
    assert.deepEqual(
      ep.steps.map((s) => s.key),
      ["c1", "m1", "task:k1"],
    );
    assert.ok(rowContainsKey(ep, "task:k1"));
    assert.ok(rowContainsKey(ep, "c1"));
    assert.equal(rowContainsKey(ep, "ts1"), false);
    assert.equal(rowContainsKey(ep, "cap1"), false);

    const finalReply = settledRows[2]!;
    assert.ok(finalReply.kind === "item");
    assert.equal("episodeTiming" in finalReply, false);
  });

  test("wake-up misalignment starts an independent episode by waveId instead of merging into a newer user message", () => {
    const t1 = turn("t1", 1, { startedAt: 10_000, completedAt: 15_000 });
    const t2 = turn("t2", 2, { startedAt: 20_000, completedAt: 22_000 });
    const t3 = turn("t3", 3, { requestedBy: "system", startedAt: 60_000, completedAt: 65_000 });
    const task1 = makeTask("k1", 2, { waveId: "u1", status: "completed", completedAt: 59_000, workMs: 44_000 });

    const rows = build(
      [t1, t2, t3],
      [
        userMsg("u1", "t1", 1),
        // u1 delegated task1 with no final reply yet; user then sent u2
        userMsg("u2", "t2", 3),
        assistant("r2", "t2", 4, "这是对 u2 的直接回答。"),
        // Late wake-up from u1's task1 arrives after u2!
        userMsg("w1", "t3", 5, { origin: "system", taskId: "k1" }),
        toolCall("ts1", "t3", 6, { kind: "mcp", server: "suco", tool: "task_status", input: { taskId: "k1" } }),
        assistant("r3", "t3", 7, "顺便汇报 u1 的委派结果。"),
      ],
      { tasks: [task1] },
    );

    // u1 has no final reply -> fallback keeps task1 visible; u2 + r2 is clean; w1 stays visible and its clean
    // task_status is silently merged so no redundant "查看了委派状态" fold wraps a single status poll.
    assert.deepEqual(
      rows.map((r) => (r.kind === "episode" ? `ep:${r.episodeId}` : r.key)),
      ["u1", "task:k1", "end:t1", "u2", "r2", "w1", "r3", "thinking"],
    );
  });

  test("R1-1: failed or interrupted earlier turn in an episode never hides its error when a wake-up turn succeeds", () => {
    const t1 = turn("t1", 1, { status: "failed", error: "parent failed", startedAt: 10_000, completedAt: 12_000 });
    const t2 = turn("t2", 2, { requestedBy: "system", startedAt: 20_000, completedAt: 22_000 });
    const k1 = makeTask("k1", 2, { status: "completed", startedAt: 11_000, completedAt: 20_000, workMs: 9_000 });

    // Case A: t1 failed with standalone turnEnd (no assistant message before failure)
    const standaloneRows = build(
      [t1, t2],
      [
        userMsg("u1", "t1", 1),
        userMsg("w1", "t2", 3, { origin: "system", taskId: "k1" }),
        assistant("r2", "t2", 4, "子任务完成了。"),
      ],
      { tasks: [k1] },
    );
    assert.equal(
      standaloneRows.some((r) => r.kind === "episode"),
      false,
      "episode with a failed earlier turn must stay expanded",
    );
    assert.ok(
      standaloneRows.some((r) => r.kind === "turnEnd" && r.turn.id === "t1" && r.turn.error === "parent failed"),
      "failed parent turnEnd with original error must stay visible",
    );

    // Case B: t1 failed after emitting an assistant message right before ending (turnEnd attached to that message)
    const attachedRows = build(
      [t1, t2],
      [
        userMsg("u1", "t1", 1),
        assistant("m1", "t1", 2.5, "先派个任务。"),
        userMsg("w1", "t2", 3, { origin: "system", taskId: "k1" }),
        assistant("r2", "t2", 4, "子任务完成了。"),
      ],
      { tasks: [k1] },
    );
    assert.equal(
      attachedRows.some((r) => r.kind === "episode"),
      false,
    );
    const m1Row = attachedRows.find((r) => r.key === "m1");
    assert.ok(m1Row?.kind === "item" && m1Row.end?.id === "t1" && m1Row.end.error === "parent failed");
  });

  test("R1-2: cross-episode task_followup keeps old request timing frozen and attributes follow-up wake/timing to new request", () => {
    const t1 = turn("t1", 1, { startedAt: 10_000, completedAt: 12_000 });
    const t2 = turn("t2", 2, { requestedBy: "system", startedAt: 22_000, completedAt: 24_000 });
    const t3 = turn("t3", 3, { startedAt: 50_000, completedAt: 52_000 });
    const t4 = turn("t4", 4, { requestedBy: "system", startedAt: 106_000, completedAt: 108_000 });

    // Phase 1: while generation 2 is still running under u2
    const runningFollowup = makeTask("k1", 2, {
      generation: 2,
      status: "running",
      startedAt: 52_000,
      completedAt: null,
      workMs: 10_000,
    });
    const whileRunning = build(
      [t1, t2, t3],
      [
        userMsg("u1", "t1", 1),
        userMsg("w1", "t2", 3, { origin: "system", taskId: "k1" }),
        assistant("r1", "t2", 4, "第一轮完成。"),
        userMsg("u2", "t3", 5),
        toolCall("fu1", "t3", 6, {
          kind: "mcp",
          server: "suco",
          tool: "task_followup",
          input: { taskId: "k1", message: "继续补测试" },
        }),
        assistant("m2", "t3", 7, "已续接，等结果。"),
      ],
      { tasks: [runningFollowup] },
    );
    const ep1Live = whileRunning.find((r) => r.kind === "episode" && r.episodeId === "u1");
    assert.ok(
      ep1Live?.kind === "episode" && ep1Live.live === false,
      "earlier settled episode u1 must stay collapsed while u2 runs gen 2",
    );
    // R2-1: expanded task step in u1 must be marked superseded so it does not show gen 2's live running state/workMs.
    const ep1TaskLive = ep1Live.steps.find((s) => s.kind === "task" && s.task.id === "k1");
    assert.ok(ep1TaskLive?.kind === "task" && ep1TaskLive.superseded === true);
    assert.equal(ep1Live.summary, "用时 14 秒", "earlier episode duration stays frozen at 14s while gen 2 runs");
    const ep2Live = whileRunning.find((r) => r.kind === "episode" && r.episodeId === "u2");
    assert.ok(
      ep2Live?.kind === "episode" &&
        ep2Live.live === true &&
        ep2Live.spinning === true &&
        ep2Live.summary === "等待委派回复",
      "u2 stays in live waiting state (not settled) while its followed-up task runs",
    );
    assert.equal(
      whileRunning.some((r) => r.kind === "waiting"),
      false,
      "no duplicate waiting row beside live episode",
    );

    // Phase 2: after generation 2 completes and wakes u2 (t4)
    const doneFollowup = makeTask("k1", 2, {
      generation: 2,
      status: "completed",
      startedAt: 52_000,
      completedAt: 106_000,
      workMs: 64_000,
    });
    const afterDone = build(
      [t1, t2, t3, t4],
      [
        userMsg("u1", "t1", 1),
        userMsg("w1", "t2", 3, { origin: "system", taskId: "k1" }),
        assistant("r1", "t2", 4, "第一轮完成。"),
        userMsg("u2", "t3", 5),
        toolCall("fu1", "t3", 6, {
          kind: "mcp",
          server: "suco",
          tool: "task_followup",
          input: { taskId: "k1", message: "继续补测试" },
        }),
        userMsg("w2", "t4", 7, { origin: "system", taskId: "k1" }),
        toolCall("ts2", "t4", 8, { kind: "mcp", server: "suco", tool: "task_status", input: { taskId: "k1" } }),
        assistant("r2", "t4", 9, "续接已完成。"),
      ],
      { tasks: [doneFollowup] },
    );
    const ep1Done = afterDone.find((r) => r.kind === "episode" && r.episodeId === "u1");
    assert.ok(ep1Done?.kind === "episode" && ep1Done.live === false);
    assert.equal(
      ep1Done.summary,
      "用时 14 秒",
      "old request wall-clock duration stays frozen at 14s after gen 2 finishes",
    );
    const ep2 = afterDone.find((r) => r.kind === "episode" && r.episodeId === "u2");
    assert.ok(ep2?.kind === "episode" && ep2.live === false);
    assert.equal(ep2.summary, "用时 58 秒", "follow-up request wall-clock duration spans t3 -> t4 (58s)");
    assert.equal(
      ep2.steps.some((s) => s.key === "ts2"),
      false,
      "clean task_status in follow-up episode is silently merged",
    );
    const r1Done = afterDone.find((r) => r.key === "r1");
    const r2Done = afterDone.find((r) => r.key === "r2");
    assert.ok(r1Done?.kind === "item" && !("episodeTiming" in r1Done));
    assert.ok(r2Done?.kind === "item" && !("episodeTiming" in r2Done));
  });

  test("R1-3: steered user message keeps its own request identity so an older delegation wake-up does not swallow its reply", () => {
    const t1 = turn("t1", 1, { startedAt: 10_000, completedAt: 15_000 });
    const t2 = turn("t2", 2, { requestedBy: "system", startedAt: 30_000, completedAt: 32_000 });
    const k1 = makeTask("k1", 2, {
      waveId: "u1",
      status: "completed",
      startedAt: 11_000,
      completedAt: 30_000,
      workMs: 19_000,
    });

    const rows = build(
      [t1, t2],
      [
        userMsg("u1", "t1", 1),
        userMsg("steer", "t1", 3, { steered: true }),
        assistant("rSteer", "t1", 4, "已按插话处理。"),
        userMsg("w1", "t2", 5, { origin: "system", taskId: "k1" }),
        assistant("rWake", "t2", 6, "旧委派结果回来啦。"),
      ],
      { tasks: [k1] },
    );
    assert.ok(
      rows.some((r) => r.kind === "item" && r.key === "rSteer"),
      "steered reply must remain top-level visible",
    );
    assert.ok(
      rows.some((r) => r.kind === "item" && r.key === "w1"),
      "late wake-up from pre-steer delegation must remain visible",
    );
    assert.equal(
      rows.some((r) => r.kind === "episode" && r.episodeId === "steer"),
      false,
    );
  });

  test("R1-4: paginated settled episode with partialStart falls back to short summary instead of faking duration", () => {
    const t1 = turn("t1", 1, { startedAt: 10_000, completedAt: 29_000 });
    const history: ThreadHistory = {
      sequence: 1,
      threadId: "t1",
      turns: [t1],
      items: [
        toolCall("c1", "t1", 5, {
          kind: "command",
          command: "cat a.ts",
          cwd: null,
          actions: [{ type: "read", name: "a.ts", path: "a.ts" }],
        }),
        toolCall("c2", "t1", 6, { kind: "command", command: "pnpm check", cwd: null }),
        assistant("r1", "t1", 7, "已完成检查。", "final"),
      ],
      requests: [],
      hasMore: true,
    };
    const state = fromHistory(history);
    const rows = buildRows(
      { state, entries: orderedEntries(state), tasks: [], pending: [], clearPending: false, queue: [] },
      [],
    );
    const ep = rows.find((r) => r.kind === "episode");
    assert.ok(ep?.kind === "episode" && ep.live === false);
    assert.equal(
      ep.summary,
      "2 步操作",
      "partialStart episode never fakes duration and falls back to summarizeEpisode",
    );
  });

  test("R2-3: task_status returning JSON failed/error result is preserved in follow-up and wake-up episodes", () => {
    const t1 = turn("t1", 1, { startedAt: 10_000, completedAt: 12_000 });
    const t2 = turn("t2", 2, { requestedBy: "system", startedAt: 20_000, completedAt: 22_000 });
    const t3 = turn("t3", 3, { startedAt: 50_000, completedAt: 52_000 });
    const t4 = turn("t4", 4, { requestedBy: "system", startedAt: 60_000, completedAt: 62_000 });
    const failedFollowup = makeTask("k1", 2, {
      generation: 2,
      status: "failed",
      error: "test suite exited 1",
      startedAt: 52_000,
      completedAt: 60_000,
      workMs: 18_000,
    });
    const failedStatusJson = JSON.stringify({
      taskId: "k1",
      title: "Task k1",
      status: "failed",
      generation: 2,
      error: "test suite exited 1",
    });

    const followupRows = build(
      [t1, t2, t3, t4],
      [
        userMsg("u1", "t1", 1),
        userMsg("w1", "t2", 3, { origin: "system", taskId: "k1" }),
        assistant("r1", "t2", 4, "第一轮完成。"),
        userMsg("u2", "t3", 5),
        toolCall("fu1", "t3", 6, {
          kind: "mcp",
          server: "suco",
          tool: "task_followup",
          input: { taskId: "k1", message: "再跑一次" },
        }),
        userMsg("w2", "t4", 7, { origin: "system", taskId: "k1" }),
        toolCall(
          "tsFailJson",
          "t4",
          8,
          { kind: "mcp", server: "suco", tool: "task_status", input: { taskId: "k1" } },
          { status: "completed", output: failedStatusJson },
        ),
        assistant("r2", "t4", 9, "续接任务失败。"),
      ],
      { tasks: [failedFollowup] },
    );
    const ep2 = followupRows.find((r) => r.kind === "episode" && r.episodeId === "u2");
    assert.ok(ep2?.kind === "episode");
    assert.ok(
      ep2.steps.some((s) => s.key === "tsFailJson"),
      "task_status with JSON status=failed/error must stay visible in follow-up episode",
    );

    // Independent late wake-up episode (startedByWake) must also keep failed JSON task_status visible.
    const wakeOnlyRows = build(
      [t1, t3, t4],
      [
        userMsg("u1", "t1", 1),
        userMsg("u2", "t3", 5),
        assistant("r2", "t3", 6, "无关回答。"),
        userMsg("wLate", "t4", 7, { origin: "system", taskId: "k1" }),
        toolCall(
          "tsLateFail",
          "t4",
          8,
          { kind: "mcp", server: "suco", tool: "task_status", input: { taskId: "k1" } },
          { status: "completed", output: failedStatusJson },
        ),
        assistant("rLate", "t4", 9, "晚到汇报：任务失败。"),
      ],
      { tasks: [failedFollowup] },
    );
    const epWake = wakeOnlyRows.find((r) => r.kind === "episode" && r.episodeId === "wLate");
    assert.ok(epWake?.kind === "episode");
    assert.ok(
      epWake.steps.some((s) => s.key === "tsLateFail"),
      "task_status with JSON status=failed/error must stay visible in startedByWake episode",
    );

    // Truncated (>2000 chars) Codex task_status output with leading `…` in an independent wake-up episode must stay visible.
    const truncatedOutput = `…,"status":"failed","error":"long failure tail"}`;
    const wakeTruncatedRows = build(
      [t1, t3, t4],
      [
        userMsg("u1", "t1", 1),
        userMsg("u2", "t3", 5),
        assistant("r2", "t3", 6, "无关回答。"),
        userMsg("wTrunc", "t4", 7, { origin: "system", taskId: "k1" }),
        toolCall(
          "tsTrunc",
          "t4",
          8,
          { kind: "mcp", server: "suco", tool: "task_status", input: { taskId: "k1" } },
          { status: "completed", output: truncatedOutput },
        ),
        assistant("rTrunc", "t4", 9, "晚到汇报：任务失败。"),
      ],
      { tasks: [failedFollowup] },
    );
    const epTrunc = wakeTruncatedRows.find((r) => r.kind === "episode" && r.episodeId === "wTrunc");
    assert.ok(epTrunc?.kind === "episode");
    assert.ok(
      epTrunc.steps.some((s) => s.key === "tsTrunc"),
      "truncated task_status output in startedByWake episode must stay visible instead of being silently merged",
    );
  });

  test("R1-5: paginated history starting after a running delegation row stays flat instead of collapsing beside waiting row", () => {
    const t1 = turn("t1", 1, { startedAt: 10_000, completedAt: 15_000 });
    const runningTask = makeTask("k1", 2, { status: "running", startedAt: 12_000, completedAt: null, workMs: 0 });
    const history: ThreadHistory = {
      sequence: 1,
      threadId: "t1",
      turns: [t1],
      items: [reasoning("th1", "t1", 5, "先思考"), assistant("m1", "t1", 6, "已委派，稍等结果。")],
      requests: [],
      hasMore: true,
    };
    const state = fromHistory(history);
    const rows = buildRows(
      {
        state,
        entries: orderedEntries(state),
        tasks: [runningTask],
        pending: [],
        clearPending: false,
        queue: [],
      },
      [],
    );
    const partialEp = rows.find((r) => r.kind === "episode");
    assert.ok(
      partialEp?.kind === "episode" && partialEp.live === true && partialEp.summary === "等待委派回复",
      "partial paginated episode with an unloaded running delegation stays live waiting instead of settling",
    );
    assert.deepEqual(
      partialEp.delegations?.map((d) => [d.key, d.task.id]),
      [["active:k1", "k1"]],
      "partial paginated episode surfaces its active delegation persistently so the user can inspect or stop it",
    );
    assert.equal(
      rowContainsKey(partialEp, "task:k1"),
      false,
      "fallback active delegation does not pollute innerKeys so locateTask still loads older pages",
    );
    assert.equal(
      rows.some((r) => r.kind === "waiting"),
      false,
      "no duplicate waiting row beside live partial episode",
    );
  });

  test("fallback protection: commentary-only or pending-request completed episodes stay flat, while terminal failed turns fold work and keep reply + error visible outside", () => {
    const failedTurn = turn("t1", 1, { status: "failed", error: "boom", startedAt: 10_000, completedAt: 15_000 });
    const failedRows = build(
      [failedTurn],
      [
        userMsg("u1", "t1", 1),
        toolCall("c1", "t1", 2, { kind: "command", command: "ls", cwd: null }),
        assistant("r1", "t1", 3, "做到一半出错了"),
      ],
    );
    assert.deepEqual(
      failedRows.map((r) => r.key),
      ["u1", "episode:u1", "r1", "thinking"],
    );
    const failedEp = failedRows[1]!;
    assert.ok(failedEp.kind === "episode" && failedEp.live === false && failedEp.summary === "用时 5 秒");
    assert.deepEqual(
      failedEp.steps.map((s) => s.key),
      ["c1"],
    );
    const failedReply = failedRows[2]!;
    assert.ok(failedReply.kind === "item" && failedReply.end?.status === "failed" && failedReply.end.error === "boom");

    const commentaryOnly = build(
      [turn("t1", 1)],
      [
        userMsg("u1", "t1", 1),
        toolCall("c1", "t1", 2, { kind: "command", command: "ls", cwd: null }),
        assistant("m1", "t1", 3, "正在准备下一步", "commentary"),
      ],
    );
    assert.equal(
      commentaryOnly.some((r) => r.kind === "episode"),
      false,
    );

    const pendingReq: RuntimeRequestRecord = {
      runtimeInstanceId: null,
      pendingVersion: 1,
      id: "req1",
      threadId: "t1",
      turnId: "t1",
      ordinal: 3,
      request: { kind: "plan_approval", plan: "my plan" },
      status: "pending",
      answer: null,
      createdAt: 3,
      closedAt: null,
    };
    const withPending = build(
      [turn("t1", 1)],
      [
        userMsg("u1", "t1", 1),
        toolCall("c1", "t1", 2, { kind: "command", command: "ls", cwd: null }),
        assistant("r1", "t1", 4, "done"),
      ],
      { requests: [pendingReq], pending: [pendingReq] },
    );
    assert.equal(
      withPending.some((r) => r.kind === "episode"),
      false,
    );
  });

  test("manually stopped turn folds leading/trailing reasoning and tools into one bounded EpisodeRow without emitting a ToolGroup", () => {
    const runningTurn = turn("t1", 1, { status: "running", startedAt: 10_000, completedAt: null });
    const stoppedTurn = turn("t1", 1, { status: "interrupted", startedAt: 10_000, completedAt: 85_000 });
    const workItems = [
      userMsg("u1", "t1", 1),
      reasoning("th1", "t1", 2, "Target elements lack file manager reveal"),
      toolCall("c1", "t1", 3, {
        kind: "command",
        command: "cat Message.tsx",
        cwd: null,
        actions: [{ type: "read", name: "Message.tsx", path: "Message.tsx" }],
      }),
      toolCall("c2", "t1", 4, { kind: "command", command: "git status", cwd: null }),
      toolCall("c3", "t1", 5, { kind: "command", command: "rg reveal", cwd: null }, { status: "interrupted" }),
      reasoning("th2", "t1", 6, "Git status confirms core component files remain clean"),
    ];

    // Live before stop vs settled-style EpisodeRow after manual stop share the exact same `episode:u1` key.
    const liveRows = build([runningTurn], workItems);
    const liveEp = liveRows.find((r) => r.kind === "episode");
    assert.ok(liveEp?.kind === "episode" && liveEp.key === "episode:u1" && liveEp.live === true);

    const stoppedRows = build([stoppedTurn], workItems);
    assert.equal(
      stoppedRows.some((r) => r.kind === "tools"),
      false,
      "manually stopped turn must never fall back to legacy ToolGroup ('N 步操作')",
    );
    assert.deepEqual(
      stoppedRows.map((r) => r.key),
      ["u1", "episode:u1", "end:t1", "thinking"],
    );
    const ep = stoppedRows[1]!;
    assert.ok(ep.kind === "episode" && ep.live === false && ep.spinning === false);
    assert.equal(ep.summary, "用时 1 分 15 秒");
    assert.deepEqual(ep.outcomes, [{ status: "interrupted", n: 1 }]);
    assert.deepEqual(
      ep.steps.map((s) => s.key),
      ["th1", "c1", "c2", "c3", "th2"],
    );
    assert.ok(rowContainsKey(ep, "th1") && rowContainsKey(ep, "c2") && rowContainsKey(ep, "th2"));
    assert.equal(findEpisodeMatchKey(ep, "core component files", { isEpisodeOpen: () => true }), "th2");
    const endRow = stoppedRows[2]!;
    assert.ok(endRow.kind === "turnEnd" && endRow.turn.status === "interrupted");
  });

  test("stopped/failed turns preserve commentary, trailing commentary with attached end, empty reply with attached end, tool screenshots, and active delegations", () => {
    const shot: ArtifactRef = {
      environmentId: "env",
      artifactId: "art",
      revisionId: "img-stop",
      manifestId: "manifest",
      entryPath: "shot.png",
      artifactKind: "image",
      kind: "artifact_revision",
      title: "shot.png",
      mime: "image/png",
      size: 64,
    };

    // 1) Earlier commentary (before more tools, no trailing reply) stays visible above EpisodeRow so stopping never hides it.
    const stoppedMidCommentary = build(
      [turn("t1", 1, { status: "interrupted", startedAt: 10_000, completedAt: 30_000 })],
      [
        userMsg("u1", "t1", 1),
        toolCall("c1", "t1", 2, { kind: "command", command: "ls", cwd: null }, { resources: [shot] }),
        assistant("m1", "t1", 3, "已找到入口，准备继续修改。", "commentary"),
        toolCall("c2", "t1", 4, { kind: "command", command: "pwd", cwd: null }),
      ],
    );
    assert.deepEqual(
      stoppedMidCommentary.map((r) => r.key),
      ["u1", "m1", "episode:u1", "end:t1", "thinking"],
    );
    const midCommentaryRow = stoppedMidCommentary[1]!;
    assert.ok(midCommentaryRow.kind === "item" && midCommentaryRow.commentary === true && !midCommentaryRow.end);
    const midEp = stoppedMidCommentary[2]!;
    assert.ok(midEp.kind === "episode" && midEp.live === false && midEp.summary === "用时 20 秒");
    assert.deepEqual(midEp.images, [shot], "tool screenshot remains visible outside collapsed stopped episode");
    assert.deepEqual(
      midEp.steps.map((s) => s.key),
      ["c1", "c2"],
    );

    // 2) Trailing commentary with attached abnormal turnEnd stays below EpisodeRow in chronological order.
    const stoppedTailCommentary = build(
      [turn("t1", 1, { status: "interrupted", startedAt: 10_000, completedAt: 22_000 })],
      [
        userMsg("u1", "t1", 1),
        toolCall("c1", "t1", 2, { kind: "command", command: "ls", cwd: null }),
        toolCall("c2", "t1", 3, { kind: "command", command: "pwd", cwd: null }),
        assistant("mTail", "t1", 4, "刚查完目录结构。", "commentary"),
      ],
    );
    assert.deepEqual(
      stoppedTailCommentary.map((r) => r.key),
      ["u1", "episode:u1", "mTail", "thinking"],
    );
    const tailRow = stoppedTailCommentary[2]!;
    assert.ok(tailRow.kind === "item" && tailRow.commentary === true && tailRow.end?.status === "interrupted");

    // 3) Empty or whitespace-only trailing assistant_message on a failed turn keeps the error visible outside EpisodeRow.
    const emptyReplyFailed = build(
      [turn("t1", 1, { status: "failed", error: "upstream error", startedAt: 10_000, completedAt: 18_000 })],
      [
        userMsg("u1", "t1", 1),
        toolCall("c1", "t1", 2, { kind: "command", command: "ls", cwd: null }),
        toolCall("c2", "t1", 3, { kind: "command", command: "pwd", cwd: null }),
        assistant("emptyReply", "t1", 4, ""),
      ],
    );
    assert.deepEqual(
      emptyReplyFailed.map((r) => r.key),
      ["u1", "episode:u1", "end:t1", "thinking"],
    );
    const emptyEnd = emptyReplyFailed[2]!;
    assert.ok(
      emptyEnd.kind === "turnEnd" && emptyEnd.turn.status === "failed" && emptyEnd.turn.error === "upstream error",
    );

    const whitespaceReplyFailed = build(
      [turn("t1", 1, { status: "failed", error: "upstream error", startedAt: 10_000, completedAt: 18_000 })],
      [
        userMsg("u1", "t1", 1),
        toolCall("c1", "t1", 2, { kind: "command", command: "ls", cwd: null }),
        toolCall("c2", "t1", 3, { kind: "command", command: "pwd", cwd: null }),
        assistant("wsReply", "t1", 4, "   "),
      ],
    );
    assert.deepEqual(
      whitespaceReplyFailed.map((r) => r.key),
      ["u1", "episode:u1", "wsReply", "thinking"],
    );
    const wsEnd = whitespaceReplyFailed[2]!;
    assert.ok(wsEnd.kind === "item" && wsEnd.end?.status === "failed" && wsEnd.end.error === "upstream error");

    // 4) Stopped turn with tools + still-running delegation folds tools into EpisodeRow, anchors delegation, and keeps waiting tail.
    const runningTask = makeTask("kRun", 4, { status: "running", completedAt: null, workMs: 0 });
    const stoppedWithTask = build(
      [turn("t1", 1, { status: "interrupted", startedAt: 10_000, completedAt: 25_000 })],
      [
        userMsg("u1", "t1", 1),
        toolCall("c1", "t1", 2, { kind: "command", command: "ls", cwd: null }),
        toolCall("c2", "t1", 3, { kind: "command", command: "pwd", cwd: null }),
      ],
      { tasks: [runningTask] },
    );
    assert.deepEqual(
      stoppedWithTask.map((r) => r.key),
      ["u1", "episode:u1", "end:t1", "waiting", "thinking"],
    );
    const taskEp = stoppedWithTask[1]!;
    assert.ok(taskEp.kind === "episode" && taskEp.live === false && taskEp.summary === "用时 15 秒");
    assert.deepEqual(
      taskEp.delegations?.map((d) => d.task.id),
      ["kRun"],
    );

    // 5) Silent tool-only completed turn (no assistant message) also folds into EpisodeRow instead of emitting ToolGroup.
    const silentCompleted = build(
      [turn("t1", 1, { status: "completed", startedAt: 10_000, completedAt: 19_000 })],
      [
        userMsg("u1", "t1", 1),
        reasoning("th1", "t1", 2, "checking"),
        toolCall("c1", "t1", 3, { kind: "command", command: "ls", cwd: null }),
        toolCall("c2", "t1", 4, { kind: "command", command: "pwd", cwd: null }),
      ],
    );
    assert.equal(
      silentCompleted.some((r) => r.kind === "tools"),
      false,
    );
    assert.deepEqual(
      silentCompleted.map((r) => r.key),
      ["u1", "episode:u1", "end:t1", "thinking"],
    );
    const silentEp = silentCompleted[1]!;
    assert.ok(silentEp.kind === "episode" && silentEp.live === false && silentEp.summary === "用时 9 秒");
  });

  test("preserves tool images, native sub-agents, report_to_parent notices, and visibility-aware ⌘F matching", () => {
    const shot: ArtifactRef = {
      environmentId: "env",
      artifactId: "art",
      revisionId: "img1",
      manifestId: "manifest",
      entryPath: "shot.png",
      artifactKind: "image",
      kind: "artifact_revision",
      title: "shot.png",
      mime: "image/png",
      size: 128,
    };
    const doneTask = makeTask("k1", 3.5, {
      title: "审查导出模块",
      summary: "hidden-task-summary-only-in-side-panel",
      status: "completed",
    });
    const rows = build(
      [turn("t1", 1), turn("t2", 2, { requestedBy: "system" })],
      [
        userMsg("u1", "t1", 1),
        assistant("cm1", "t1", 1.5, "我先截一张图再让子 Agent 检查。", "commentary"),
        toolCall(
          "cImg",
          "t1",
          2,
          { kind: "command", command: "screencapture", cwd: null },
          { resources: [shot], output: "saved" },
        ),
        toolCall(
          "sub1",
          "t1",
          3,
          { kind: "other", name: "spawn_agent", input: { prompt: "check auth" } },
          { output: "secret-needle" },
        ),
        assistant("r1", "t1", 4, "搞定了。"),
        // Independent child report_to_parent notice stays visible!
        userMsg("rep1", "t2", 5, { origin: "system", taskId: null, text: "[Suco] Report from conversation c" }),
        assistant("r2", "t2", 6, "收到汇报。"),
      ],
      { tasks: [doneTask] },
    );

    const ep = rows[1]!;
    assert.ok(ep.kind === "episode");
    assert.deepEqual(ep.images, [shot], "tool images are preserved on collapsed episode");
    const other = { ...shot, revisionId: "second" };
    const answer = assistant("answer", "t1", 4, "![a](shot.png)", "final");
    assert.ok(answer.kind === "assistant_message");
    const folded = build(
      [turn("t1", 1)],
      [
        userMsg("ask", "t1", 1),
        toolCall("image", "t1", 2, { kind: "command", command: "capture", cwd: null }, { resources: [shot] }),
        { ...answer, resources: [shot], assetTargets: ["shot.png"], embeddedAssets: [0] },
      ],
      { tasks: [{ ...doneTask, resources: [shot, other] }] },
    ).find((row) => row.kind === "episode");
    assert.deepEqual(folded?.images, [other]);
    const linked = build(
      [turn("t1", 1)],
      [
        userMsg("ask", "t1", 1),
        toolCall("image", "t1", 2, { kind: "command", command: "capture", cwd: null }, { resources: [shot] }),
        { ...answer, text: "见 [截图](shot.png)", resources: [shot], assetTargets: ["shot.png"], embeddedAssets: [] },
      ],
    ).find((row) => row.kind === "episode");
    assert.deepEqual(linked?.images, [shot]);
    const digest = "a".repeat(64);
    const snapshot = {
      kind: "workspace_file" as const,
      workspaceId: "w",
      environmentId: "env",
      repoPath: "shot.png",
      name: "shot.png",
      digest,
      mime: "image/png",
      size: 128,
    };
    const tool = { ...shot, blobDigest: digest };
    const changed = { ...other, blobDigest: "b".repeat(64) };
    for (const inline of [true, false]) {
      const result: Extract<ReturnType<typeof build>[number], { kind: "episode" }> | undefined = build(
        [turn("t1", 1)],
        [
          userMsg("ask", "t1", 1),
          toolCall("image", "t1", 2, { kind: "command", command: "capture", cwd: null }, { resources: [tool] }),
          inline
            ? { ...answer, resources: [snapshot], embeddedAssets: [0] }
            : assistant("answer", "t1", 4, "done", "final"),
        ],
        { tasks: [{ ...doneTask, resources: [snapshot, tool, changed] }] },
      ).find((row) => row.kind === "episode");
      assert.deepEqual(result?.images, inline ? [changed] : [tool, changed]);
    }
    const nativeStep = ep.steps.find((s) => s.kind === "tool" && s.nativeAgent);
    assert.ok(nativeStep, "native sub-agent stays a first-class step");

    // Collapsed episode: ⌘F skips hidden commentary, tool labels, and tool outputs, while persistently visible
    // delegations (Scheme A) and the header stay searchable.
    assert.deepEqual(findRows(rows, "先截一张图"), []);
    assert.deepEqual(findRows(rows, "check auth"), []);
    assert.deepEqual(findRows(rows, "secret-needle"), []);
    assert.deepEqual(findRows(rows, "审查导出模块"), [1]);
    assert.deepEqual(findRows(rows, "用时"), [1]);

    // Episode expanded, inner tool still collapsed: commentary, visible tool label, and task title match;
    // hidden tool output and unrendered task.summary remain excluded.
    const epOpen = { isEpisodeOpen: (id: string) => id === "u1" };
    assert.deepEqual(findRows(rows, "先截一张图", epOpen), [1]);
    assert.deepEqual(findRows(rows, "check auth", epOpen), [1]);
    assert.deepEqual(findRows(rows, "审查导出模块", epOpen), [1]);
    assert.deepEqual(findRows(rows, "hidden-task-summary", epOpen), []);
    assert.deepEqual(findRows(rows, "secret-needle", epOpen), []);

    // Episode expanded AND inner tool expanded: tool output now matches.
    assert.deepEqual(
      findRows(rows, "secret-needle", { isEpisodeOpen: (id) => id === "u1", isToolOpen: (id) => id === "sub1" }),
      [1],
    );

    const r1 = rows[2]!;
    assert.ok(r1.kind === "item" && !("episodeTiming" in r1));
    assert.ok(
      rows.some((r) => r.key === "rep1"),
      "report_to_parent notice remains visible",
    );
  });

  test("preserves failed/error suco housekeeping calls and standalone capabilities/task_status when no delegation exists", () => {
    const t1 = turn("t1", 1, { startedAt: 10_000, completedAt: 20_000 });
    const doneTask = makeTask("k1", 3, { status: "completed", startedAt: 12_000, completedAt: 18_000, workMs: 6_000 });
    // Failed task_status and error-output capabilities in a delegation episode are NEVER swallowed.
    const withErrors = build(
      [t1],
      [
        userMsg("u1", "t1", 1),
        toolCall(
          "capErr",
          "t1",
          2,
          { kind: "mcp", server: "suco", tool: "capabilities", input: {} },
          { output: "error: provider busy" },
        ),
        toolCall(
          "tsFail",
          "t1",
          4,
          { kind: "mcp", server: "suco", tool: "task_status", input: { taskId: "k1" } },
          { status: "failed", output: "timeout" },
        ),
        assistant("r1", "t1", 5, "委派完成但查状态出错。", "final"),
      ],
      { tasks: [doneTask] },
    );
    const errEp = withErrors[1]!;
    assert.ok(errEp.kind === "episode");
    assert.deepEqual(
      errEp.steps.map((s) => s.key),
      ["capErr", "task:k1", "tsFail"],
    );
    assert.deepEqual(errEp.outcomes, []);

    // Without any delegation row, clean capabilities call stays visible and summarized.
    const standalone = build(
      [t1],
      [
        userMsg("u1", "t1", 1),
        toolCall("capOk", "t1", 2, { kind: "mcp", server: "suco", tool: "capabilities", input: {} }),
        assistant("r1", "t1", 3, "当前只接入了 Codex。"),
      ],
    );
    const capEp = standalone[1]!;
    assert.ok(capEp.kind === "episode");
    assert.equal(capEp.summary, "用时 10 秒");
    assert.deepEqual(
      capEp.steps.map((s) => s.key),
      ["capOk"],
    );
  });

  test("steered user message stays visible and partitions shared turn duration at steer createdAt", () => {
    const sharedTurn = turn("t1", 1, { startedAt: 10_000, completedAt: 70_000 });
    const rows = build(
      [sharedTurn],
      [
        userMsg("u1", "t1", 1, { createdAt: 10_000 }),
        toolCall("c1", "t1", 2, { kind: "command", command: "ls", cwd: null }),
        assistant("r0", "t1", 2.5, "先回复第一部分。"),
        userMsg("u2", "t1", 3, { steered: true, createdAt: 60_000 }),
        toolCall("c2", "t1", 4, { kind: "command", command: "pwd", cwd: null }),
        assistant("r1", "t1", 5, "按补充要求完成了。"),
      ],
    );
    assert.ok(rows.some((r) => r.key === "u1"));
    assert.ok(
      rows.some((r) => r.key === "u2"),
      "steered user message stays top-level visible",
    );
    assert.ok(rows.some((r) => r.key === "r1"));
    const ep1 = rows.find((r) => r.kind === "episode" && r.episodeId === "u1");
    const ep2 = rows.find((r) => r.kind === "episode" && r.episodeId === "u2");
    assert.ok(ep1?.kind === "episode" && ep1.live === false);
    assert.ok(ep2?.kind === "episode" && ep2.live === false);
    assert.equal(ep1.summary, "用时 50 秒", "pre-steer episode caps at steer createdAt (60s - 10s = 50s)");
    assert.equal(ep2.summary, "用时 10 秒", "steered episode starts at steer createdAt (70s - 60s = 10s)");
  });

  test("R1-2: paginated page starting at a wake-up message uses short fallback until older page loads full request", () => {
    const t1 = turn("t1", 1, { startedAt: 10_000, completedAt: 20_000 });
    const t2 = turn("t2", 2, { requestedBy: "system", startedAt: 99_000, completedAt: 105_000 });
    const k1 = makeTask("k1", 2, {
      waveId: "u1",
      status: "completed",
      startedAt: 20_000,
      completedAt: 99_000,
      workMs: 79_000,
    });

    // Page 1 only: starts at wake-up `w1` while `hasMore: true` (u1 is still unloaded).
    const partialHistory: ThreadHistory = {
      sequence: 1,
      threadId: "t1",
      turns: [t2],
      items: [
        userMsg("w1", "t2", 5, { origin: "system", taskId: "k1" }),
        toolCall("c2", "t2", 6, { kind: "command", command: "git status", cwd: null }),
        assistant("rFinal", "t2", 7, "已汇总结果。", "final"),
      ],
      requests: [],
      hasMore: true,
    };
    const partialState = fromHistory(partialHistory);
    const partialRows = buildRows(
      {
        state: partialState,
        entries: orderedEntries(partialState),
        tasks: [k1],
        pending: [],
        clearPending: false,
        queue: [],
      },
      [],
    );
    const partialEp = partialRows.find((r) => r.kind === "episode");
    assert.ok(partialEp?.kind === "episode" && partialEp.live === false);
    assert.equal(partialEp.summary, "运行命令", "unloaded owning request must fall back to short title, not 6 秒");

    // Full history loaded (`hasMore: false`): w1 merges into u1 and reports full 95s wall clock (1 分 35 秒).
    const fullRows = build(
      [t1, t2],
      [
        userMsg("u1", "t1", 1),
        userMsg("w1", "t2", 5, { origin: "system", taskId: "k1" }),
        toolCall("c2", "t2", 6, { kind: "command", command: "git status", cwd: null }),
        assistant("rFinal", "t2", 7, "已汇总结果。", "final"),
      ],
      { tasks: [k1] },
    );
    const fullEp = fullRows.find((r) => r.kind === "episode" && r.episodeId === "u1");
    assert.ok(fullEp?.kind === "episode" && fullEp.live === false);
    assert.equal(fullEp.summary, "用时 1 分 35 秒");

    // Genuine late wake-up AFTER a visible user request on a `hasMore: true` page still reports its own 6s duration.
    const lateWakeHistory: ThreadHistory = {
      sequence: 1,
      threadId: "t1",
      turns: [turn("tMid", 2, { startedAt: 50_000, completedAt: 52_000 }), t2],
      items: [
        userMsg("u2", "tMid", 3),
        assistant("r2", "tMid", 4, "无关回复。"),
        userMsg("w1", "t2", 5, { origin: "system", taskId: "k1" }),
        toolCall("c2", "t2", 6, { kind: "command", command: "git status", cwd: null }),
        assistant("rFinal", "t2", 7, "已汇总结果。", "final"),
      ],
      requests: [],
      hasMore: true,
    };
    const lateState = fromHistory(lateWakeHistory);
    const lateRows = buildRows(
      {
        state: lateState,
        entries: orderedEntries(lateState),
        tasks: [k1],
        pending: [],
        clearPending: false,
        queue: [],
      },
      [],
    );
    const lateEp = lateRows.find((r) => r.kind === "episode" && r.episodeId === "w1");
    assert.ok(lateEp?.kind === "episode" && lateEp.live === false);
    assert.equal(lateEp.summary, "用时 6 秒");
  });

  test("commentary stays visible throughout live work and streaming final reply, folding only once settled", () => {
    const runningTurn = turn("t1", 1, { status: "running", completedAt: null });

    // 1) Streaming commentary with no prior steps -> shown directly outside, NO redundant `正在思考` bar below!
    const liveCommentary: LiveItem = {
      threadId: "t1",
      turnId: "t1",
      itemId: "cm1",
      kind: "assistant_message",
      phase: "commentary",
      text: "我先按顺序检查两个命令。",
      truncated: false,
    };
    const duringCommentary = build([runningTurn], [userMsg("u1", "t1", 1)], { live: [liveCommentary] });
    assert.deepEqual(
      duringCommentary.map((r) => r.key),
      ["u1", "cm1", "thinking"],
      "streaming commentary renders directly outside without a redundant thinking bar",
    );
    assert.deepEqual(duringCommentary[2], { kind: "thinking", key: "thinking", turn: null });
    assert.deepEqual(findRows(duringCommentary, "两个命令"), [1]);

    // 2) Commentary finishes and tool starts -> commentary stays visible outside BEFORE single-line activity bar.
    const duringTool = build(
      [runningTurn],
      [
        userMsg("u1", "t1", 1),
        assistant("cm1", "t1", 2, "我先按顺序检查两个命令。", "commentary"),
        toolCall(
          "c1",
          "t1",
          3,
          {
            kind: "command",
            command: "cat package.json",
            cwd: null,
            actions: [{ type: "read", name: "package.json", path: "package.json" }],
          },
          { status: "running", output: null },
        ),
      ],
    );
    assert.deepEqual(
      duringTool.map((r) => r.key),
      ["u1", "cm1", "episode:u1", "thinking"],
    );
    assert.ok(duringTool[1]?.kind === "item" && duringTool[1].commentary === true && duringTool[1].end === undefined);
    assert.ok(
      duringTool[2]?.kind === "episode" &&
        duringTool[2].live &&
        duringTool[2].spinning &&
        duringTool[2].summary === "读取文件" &&
        duringTool[2].steps.map((s) => s.key).join(",") === "c1",
    );

    // 3) Streaming final reply starts -> commentary AND activity bar stay visible (not folded yet!).
    const liveFinal: LiveItem = {
      threadId: "t1",
      turnId: "t1",
      itemId: "f1",
      kind: "assistant_message",
      phase: "final",
      text: "name 是 suco。",
      truncated: false,
    };
    const duringFinal = build(
      [runningTurn],
      [
        userMsg("u1", "t1", 1),
        assistant("cm1", "t1", 2, "我先按顺序检查两个命令。", "commentary"),
        toolCall("c1", "t1", 3, {
          kind: "command",
          command: "cat package.json",
          cwd: null,
          actions: [{ type: "read", name: "package.json", path: "package.json" }],
        }),
      ],
      { live: [liveFinal] },
    );
    assert.deepEqual(
      duringFinal.map((r) => r.key),
      ["u1", "cm1", "episode:u1", "f1", "thinking"],
      "commentary and activity bar remain visible until the final reply completes",
    );
    assert.ok(
      duringFinal[2]?.kind === "episode" &&
        duringFinal[2].live &&
        !duringFinal[2].spinning &&
        duringFinal[2].summary === "读取文件",
    );

    // 4) Final reply completes and turn settles -> commentary + tools fold chronologically into `用时 <时长>`.
    const doneTurn = turn("t1", 1, { status: "completed", startedAt: 10_000, completedAt: 22_000 });
    const afterSettled = build(
      [doneTurn],
      [
        userMsg("u1", "t1", 1),
        assistant("cm1", "t1", 2, "我先按顺序检查两个命令。", "commentary"),
        toolCall("c1", "t1", 3, {
          kind: "command",
          command: "cat package.json",
          cwd: null,
          actions: [{ type: "read", name: "package.json", path: "package.json" }],
        }),
        assistant("f1", "t1", 4, "name 是 suco。", "final"),
      ],
    );
    assert.deepEqual(
      afterSettled.map((r) => r.key),
      ["u1", "episode:u1", "f1", "thinking"],
    );
    const settledEp = afterSettled[1]!;
    assert.ok(settledEp.kind === "episode" && !settledEp.live && settledEp.summary === "用时 12 秒");
    assert.deepEqual(
      settledEp.steps.map((s) => s.key),
      ["cm1", "c1"],
    );
  });

  test("R3-1 & R3-2: recorded final reply never flashes tail thinking row, and folded code blocks in expanded commentary skip hidden lines", () => {
    const runningTurn = turn("t1", 1, { status: "running", completedAt: null });

    // After commentary finishes with no final reply yet, live activity bar shows `正在思考`.
    const afterCommentary = build(
      [runningTurn],
      [userMsg("u1", "t1", 1), assistant("cm1", "t1", 2, "先说明一下。", "commentary")],
    );
    assert.ok(
      afterCommentary.some((r) => r.kind === "episode" && r.live && r.spinning && r.summary === "正在思考"),
      "waiting after commentary still shows live thinking indicator",
    );

    // Streaming final reply (0 tool steps) -> tail thinking row is empty.
    const liveFinal: LiveItem = {
      threadId: "t1",
      turnId: "t1",
      itemId: "f1",
      kind: "assistant_message",
      phase: "final",
      text: "完整回复。",
      truncated: false,
    };
    const streamingFinal = build(
      [runningTurn],
      [userMsg("u1", "t1", 1), assistant("cm1", "t1", 2, "先说明一下。", "commentary")],
      { live: [liveFinal] },
    );
    assert.deepEqual(streamingFinal.at(-1), { kind: "thinking", key: "thinking", turn: null });

    // Recorded final reply (`phase: "final"`) right before turn.completed -> tail thinking row MUST stay empty!
    const recordedFinal = build(
      [runningTurn],
      [
        userMsg("u1", "t1", 1),
        assistant("cm1", "t1", 2, "先说明一下。", "commentary"),
        assistant("f1", "t1", 3, "完整回复。", "final"),
      ],
    );
    assert.deepEqual(
      recordedFinal.at(-1),
      { kind: "thinking", key: "thinking", turn: null },
      "recorded phase=final reply must not flash a transient thinking row before turn.completed",
    );

    // Settled episode with long code block in commentary (including inside a blockquote): line 51 hidden until expanded.
    const codeLines = Array.from({ length: CODE_FOLD_LINES + 2 }, (_, i) =>
      i === CODE_FOLD_LINES ? "COMMENTARY_HIDDEN_LINE_51" : `row_${i + 1}`,
    );
    const code = codeLines.join("\n");
    const commentaryWithCode = `说明：\n> \`\`\`txt\n${codeLines.map((l) => `> ${l}`).join("\n")}\n> \`\`\``;
    const key = codeBlockKey("cmCode", { language: "txt", code });
    const settled = build(
      [turn("t1", 1)],
      [
        userMsg("u1", "t1", 1),
        assistant("cmCode", "t1", 2, commentaryWithCode, "commentary"),
        assistant("f1", "t1", 3, "完成。", "final"),
      ],
    );
    assert.deepEqual(findRows(settled, "COMMENTARY_HIDDEN_LINE_51", { isEpisodeOpen: () => true }), []);
    assert.deepEqual(
      findRows(settled, "COMMENTARY_HIDDEN_LINE_51", {
        isEpisodeOpen: () => true,
        isCodeBlockOpen: (k) => k === key,
      }),
      [1],
    );
  });

  test("Batch 2b live progression: single-line in-place activity switching never stacks and keeps interactive exclusions outside", () => {
    const runningTurn = turn("t1", 1, { status: "running", completedAt: null });

    // 1) Turn started, nothing yet -> single line `正在思考`, tail thinking row muted (turn: null)
    const step0 = build([runningTurn], [userMsg("u1", "t1", 1)]);
    assert.deepEqual(
      step0.map((r) => r.kind),
      ["item", "episode", "thinking"],
    );
    assert.ok(step0[1]?.kind === "episode" && step0[1].live && step0[1].spinning && step0[1].summary === "正在思考");
    assert.deepEqual(step0[2], { kind: "thinking", key: "thinking", turn: null });

    // 2) Streaming reasoning -> updates in-place on the SAME `episode:u1` key
    const liveReason: LiveItem = {
      threadId: "t1",
      turnId: "t1",
      itemId: "th1",
      kind: "reasoning",
      text: "**规划步骤**\n先读 package.json",
      truncated: false,
    };
    const step1 = build([runningTurn], [userMsg("u1", "t1", 1)], { live: [liveReason] });
    assert.deepEqual(
      step1.map((r) => r.key),
      ["u1", "episode:u1", "thinking"],
    );
    assert.ok(
      step1[1]?.kind === "episode" &&
        step1[1].live &&
        step1[1].spinning &&
        step1[1].summary === "思考：先读 package.json" &&
        step1[1].steps.length === 1 &&
        step1[1].steps[0]!.kind === "live_reasoning",
    );

    // 3) Reasoning done + read running + web_search running + MCP running -> always 1 episode row, never stacked!
    const stepRead = build(
      [runningTurn],
      [
        userMsg("u1", "t1", 1),
        reasoning("th1", "t1", 2, "先读 package.json"),
        toolCall(
          "cRead",
          "t1",
          3,
          {
            kind: "command",
            command: "cat package.json",
            cwd: null,
            actions: [{ type: "read", name: "package.json", path: "package.json" }],
          },
          { status: "running", output: null },
        ),
      ],
    );
    assert.deepEqual(
      stepRead.map((r) => r.key),
      ["u1", "episode:u1", "thinking"],
    );
    assert.ok(stepRead[1]?.kind === "episode" && stepRead[1].summary === "读取文件" && stepRead[1].steps.length === 2);

    const stepWeb = build(
      [runningTurn],
      [
        userMsg("u1", "t1", 1),
        reasoning("th1", "t1", 2, "先读 package.json"),
        toolCall("cRead", "t1", 3, {
          kind: "command",
          command: "cat package.json",
          cwd: null,
          actions: [{ type: "read", name: "package.json", path: "package.json" }],
        }),
        toolCall("cWeb", "t1", 4, { kind: "web_search", query: "nsh list" }, { status: "running", output: null }),
      ],
    );
    assert.deepEqual(
      stepWeb.map((r) => r.key),
      ["u1", "episode:u1", "thinking"],
    );
    assert.ok(stepWeb[1]?.kind === "episode" && stepWeb[1].summary === "搜索网页" && stepWeb[1].steps.length === 3);

    const stepMcp = build(
      [runningTurn],
      [
        userMsg("u1", "t1", 1),
        toolCall("cRead", "t1", 2, { kind: "other", name: "Read", input: { file_path: "a.ts" } }),
        toolCall(
          "cMcp",
          "t1",
          3,
          { kind: "mcp", server: "suco-verify", tool: "verify_choice", input: {} },
          { status: "running", output: null },
        ),
      ],
    );
    assert.ok(stepMcp[1]?.kind === "episode" && stepMcp[1].summary === "调用工具");

    // 4) Interactive exclusions while live: active DelegationBlock and completed image tool stay outside;
    //    pending dock-surface tool_approval renders exclusively in ComposerDock (zero timeline duplication);
    //    completed earlier delegation folds inside steps; streaming final reply renders below cleanly.
    const shot: ArtifactRef = {
      environmentId: "env",
      artifactId: "art",
      revisionId: "img1",
      manifestId: "manifest",
      entryPath: "shot.png",
      artifactKind: "image",
      kind: "artifact_revision",
      title: "shot.png",
      mime: "image/png",
      size: 64,
    };
    const pendingApproval: RuntimeRequestRecord = {
      runtimeInstanceId: null,
      pendingVersion: 1,
      id: "req1",
      threadId: "t1",
      turnId: "t1",
      ordinal: 6,
      request: {
        kind: "tool_approval",
        tool: { kind: "command", command: "rm -rf /tmp/x", cwd: null },
        reason: null,
        allowForSession: false,
      },
      status: "pending",
      answer: null,
      createdAt: 6,
      closedAt: null,
    };
    const doneTask = makeTask("kDone", 3, { status: "completed", completedAt: 25_000, workMs: 5_000 });
    const activeTask = makeTask("kRun", 4, { status: "running", completedAt: null, workMs: 0 });
    const withExclusions = build(
      [runningTurn],
      [
        userMsg("u1", "t1", 1),
        toolCall("cRead", "t1", 2, { kind: "other", name: "Read", input: { file_path: "a.ts" } }),
        toolCall(
          "cShot",
          "t1",
          5,
          { kind: "other", name: "view_image", input: { path: "/tmp/shot.png" }, category: "image" },
          { resources: [shot] },
        ),
        toolCall(
          "cCmd",
          "t1",
          5.5,
          { kind: "command", command: "rm -rf /tmp/x", cwd: null },
          { status: "running", output: null },
        ),
      ],
      { tasks: [doneTask, activeTask], requests: [pendingApproval], pending: [pendingApproval] },
    );
    assert.deepEqual(
      withExclusions.map((r) => r.key),
      ["u1", "episode:u1", "cShot", "thinking"],
    );
    const liveWithExcl = withExclusions[1]!;
    assert.ok(liveWithExcl.kind === "episode" && liveWithExcl.live);
    assert.deepEqual(
      liveWithExcl.steps.map((s) => s.key),
      ["cRead", "task:kDone", "task:kRun", "cCmd"],
      "delegation milestones stay in timeline while image tool stays below and pending dock approval does not duplicate",
    );
    assert.deepEqual(
      liveWithExcl.delegations?.map((d) => d.task.id),
      ["kDone", "kRun"],
      "both completed and running delegations stay persistently visible on the live episode",
    );

    // 4b) Pending dock approval without running delegations pauses episode spinning while awaiting user decision.
    const pausedByApproval = build(
      [runningTurn],
      [
        userMsg("u1", "t1", 1),
        toolCall(
          "cCmd",
          "t1",
          5.5,
          { kind: "command", command: "rm -rf /tmp/x", cwd: null },
          { status: "running", output: null },
        ),
      ],
      { requests: [pendingApproval], pending: [pendingApproval] },
    );
    assert.equal(
      pausedByApproval.some((r) => r.kind === "request"),
      false,
    );
    const pausedEp = pausedByApproval.find((r) => r.kind === "episode");
    assert.ok(pausedEp && pausedEp.kind === "episode" && pausedEp.live && pausedEp.spinning === false);

    // 5) Two active delegations while main turn is idle -> both anchored on `episode:u1` with `等待 2 条委派回复`
    const idleTurn = turn("t1", 1, { status: "completed" });
    const activeTask2 = makeTask("kRun2", 5, { status: "running", completedAt: null, workMs: 0 });
    const waitingTwo = build([idleTurn], [userMsg("u1", "t1", 1), reasoning("th1", "t1", 2, "拆成两个任务")], {
      tasks: [activeTask, activeTask2],
    });
    assert.deepEqual(
      waitingTwo.map((r) => r.key),
      ["u1", "episode:u1", "thinking"],
    );
    assert.ok(
      waitingTwo[1]?.kind === "episode" &&
        waitingTwo[1].live &&
        waitingTwo[1].spinning &&
        waitingTwo[1].summary === "等待 2 条委派回复",
    );
    assert.deepEqual(
      waitingTwo[1].delegations?.map((d) => d.task.id),
      ["kRun", "kRun2"],
    );

    // 6) Streaming final reply renders right below calm summary (no empty bar for pure text reply)
    const streamReply: LiveItem = {
      threadId: "t1",
      turnId: "t1",
      itemId: "rLive",
      kind: "assistant_message",
      text: "这是流式正文。",
      truncated: false,
    };
    const pureStreaming = build([runningTurn], [userMsg("u1", "t1", 1)], { live: [streamReply] });
    assert.deepEqual(
      pureStreaming.map((r) => r.key),
      ["u1", "rLive", "thinking"],
    );
    const withWorkStreaming = build(
      [runningTurn],
      [
        userMsg("u1", "t1", 1),
        toolCall("cRead", "t1", 2, { kind: "other", name: "Read", input: { file_path: "a.ts" } }),
      ],
      { live: [streamReply] },
    );
    assert.deepEqual(
      withWorkStreaming.map((r) => r.key),
      ["u1", "episode:u1", "rLive", "thinking"],
    );
    assert.ok(
      withWorkStreaming[1]?.kind === "episode" &&
        withWorkStreaming[1].live &&
        !withWorkStreaming[1].spinning &&
        withWorkStreaming[1].summary === "读取文件",
    );

    // 7) Once the turn completes, header immediately switches from calm summary to `用时 <时长>`
    const settledTurn = turn("t1", 1, { status: "completed", startedAt: 10_000, completedAt: 29_000 });
    const settledAfterStream = build(
      [settledTurn],
      [
        userMsg("u1", "t1", 1),
        toolCall("cRead", "t1", 2, { kind: "other", name: "Read", input: { file_path: "a.ts" } }),
        assistant("rLive", "t1", 3, "这是流式正文。", "final"),
      ],
    );
    assert.ok(
      settledAfterStream[1]?.kind === "episode" &&
        !settledAfterStream[1].live &&
        !settledAfterStream[1].spinning &&
        settledAfterStream[1].summary === "用时 19 秒",
    );

    // 8) Steered message during a running turn: only post-steer segment spins, never pre-steer segment
    const steeredLive = build(
      [runningTurn],
      [
        userMsg("u1", "t1", 1),
        toolCall("c1", "t1", 2, { kind: "command", command: "ls", cwd: null }),
        userMsg("u2", "t1", 3, { steered: true }),
      ],
    );
    const spinningRows = steeredLive.filter((r) => r.kind === "episode" && r.spinning);
    assert.equal(spinningRows.length, 1);
    assert.equal(spinningRows[0]!.kind === "episode" && spinningRows[0]!.episodeId, "u2");
  });

  test("settled fallback short titles: covers all 12 categories without leaking raw tool names or middle dots when duration is unavailable", () => {
    assert.equal(settledFallbackSummary([reasoning("th1", "t1", 2, "思考中")]).summary, "思考过程");
    assert.equal(
      settledFallbackSummary([toolCall("w1", "t1", 2, { kind: "web_search", query: "suco" })]).summary,
      "搜索网页",
    );
    assert.equal(
      settledFallbackSummary([
        toolCall("w2", "t1", 2, { kind: "other", name: "WebFetch", input: { url: "https://a.com" } }),
      ]).summary,
      "访问网页",
    );
    assert.equal(
      settledFallbackSummary([
        toolCall("r1", "t1", 2, { kind: "other", name: "Read", input: { file_path: "a.ts" } }),
        toolCall("r2", "t1", 3, {
          kind: "command",
          command: "cat b.ts",
          cwd: null,
          actions: [{ type: "read", name: "b.ts", path: "b.ts" }],
        }),
      ]).summary,
      "读取文件",
    );
    assert.equal(
      settledFallbackSummary([
        toolCall("s1", "t1", 2, { kind: "other", name: "Grep", input: { pattern: "foo" } }),
        toolCall("s2", "t1", 3, { kind: "other", name: "Glob", input: { pattern: "*.ts" } }),
      ]).summary,
      "查找代码",
    );
    assert.equal(
      settledFallbackSummary([
        toolCall("e1", "t1", 2, { kind: "file_change", changes: [{ path: "a.ts", change: "modify" }] }),
      ]).summary,
      "修改文件",
    );
    assert.equal(
      settledFallbackSummary([toolCall("c1", "t1", 2, { kind: "command", command: "pnpm check", cwd: null })]).summary,
      "运行命令",
    );
    assert.equal(
      settledFallbackSummary([
        toolCall("img1", "t1", 2, {
          kind: "other",
          name: "view_image",
          input: { path: "/tmp/a.png" },
          category: "image",
        }),
      ]).summary,
      "查看图片",
    );
    assert.equal(
      settledFallbackSummary([
        toolCall("img2", "t1", 2, {
          kind: "other",
          name: "image_generation",
          input: { prompt: "cat" },
          category: "image",
        }),
      ]).summary,
      "生成图片",
    );
    assert.equal(
      settledFallbackSummary([
        toolCall("sk1", "t1", 2, {
          kind: "other",
          name: "Skill",
          input: { skill: "ui-verification" },
          category: "skill",
        }),
      ]).summary,
      "加载技能",
    );
    const mcp = settledFallbackSummary([
      toolCall(
        "m1",
        "t1",
        2,
        { kind: "mcp", server: "suco-verify", tool: "verify_choice", input: {} },
        { status: "failed" },
      ),
    ]);
    assert.equal(mcp.summary, "调用工具");
    assert.deepEqual(mcp.outcomes, []);

    assert.equal(settledFallbackSummary([], [makeTask("k1", 2)]).summary, "1 个委派");
    assert.equal(
      settledFallbackSummary(
        [toolCall("sub1", "t1", 3, { kind: "other", name: "spawn_agent", input: { prompt: "check" } })],
        [makeTask("k1", 2)],
      ).summary,
      "2 个委派",
    );
    assert.equal(
      settledFallbackSummary([
        toolCall("r1", "t1", 2, { kind: "other", name: "Read", input: { file_path: "a.ts" } }),
        toolCall("s1", "t1", 3, { kind: "other", name: "Grep", input: { pattern: "x" } }),
        toolCall("e1", "t1", 4, { kind: "file_change", changes: [{ path: "a.ts", change: "modify" }] }),
        toolCall("c1", "t1", 5, { kind: "command", command: "pnpm check", cwd: null }),
        toolCall("w1", "t1", 6, { kind: "web_search", query: "docs" }),
      ]).summary,
      "5 步操作",
    );
    assert.equal(
      settledFallbackSummary(
        [
          toolCall("r1", "t1", 2, { kind: "other", name: "Read", input: { file_path: "a.ts" } }),
          toolCall("c1", "t1", 3, { kind: "command", command: "pnpm test", cwd: null }),
          toolCall("e1", "t1", 4, { kind: "file_change", changes: [{ path: "a.ts", change: "modify" }] }),
          toolCall("w1", "t1", 5, { kind: "web_search", query: "api" }),
        ],
        [makeTask("k1", 6), makeTask("k2", 7)],
      ).summary,
      "4 步操作，2 个委派",
    );
  });

  test("settled episode with ONLY checklist (zero tools/reasoning) still emits EpisodeRow with summary and checklist", () => {
    const checklist = {
      steps: [
        { title: "分析需求", status: "completed" as const },
        { title: "写出回复", status: "completed" as const },
      ],
      explanation: "两步完成",
      updatedAt: 13_000,
    };
    const t1 = turn("t1", 1, { checklist });
    const rows = build([t1], [userMsg("u1", "t1", 1), assistant("a1", "t1", 2, "done")]);
    const ep = rows.find((r) => r.kind === "episode");
    assert.ok(ep && ep.kind === "episode", "checklist-only settled episode must emit an EpisodeRow");
    assert.equal(ep.steps.length, 0);
    assert.deepEqual(ep.checklists, [checklist]);
    assert.equal(ep.summary, "用时 4 秒，完成 2 步");
    assert.equal(ep.checklistFailed, undefined);
  });

  test("settled episode with partial/skipped/failed checklist appends summary suffix and tracks checklistFailed", () => {
    const checklist = {
      steps: [
        { title: "步 1", status: "completed" as const },
        { title: "步 2", status: "skipped" as const },
        { title: "步 3", status: "failed" as const },
      ],
      explanation: null,
      updatedAt: 13_000,
    };
    const t1 = turn("t1", 1, { checklist });
    const rows = build(
      [t1],
      [
        userMsg("u1", "t1", 1),
        toolCall("c1", "t1", 2, { kind: "command", command: "ls", cwd: null }),
        assistant("a1", "t1", 3, "finished"),
      ],
    );
    const ep = rows.find((r) => r.kind === "episode");
    assert.ok(ep && ep.kind === "episode");
    assert.equal(ep.summary, "用时 4 秒，步骤 1/3，跳过 1");
    assert.equal(ep.checklistFailed, 1);
  });

  test("steered turn split across two episodes precipitates checklist snapshot exactly once on the final owning episode", () => {
    const checklist = {
      steps: [
        { title: "初始计划", status: "completed" as const },
        { title: "追问补充", status: "completed" as const },
      ],
      explanation: null,
      updatedAt: 14_000,
    };
    const t1 = turn("t1", 1, { checklist });
    const rows = build(
      [t1],
      [
        userMsg("u1", "t1", 1),
        toolCall("c1", "t1", 2, { kind: "command", command: "ls", cwd: null }),
        userMsg("u2", "t1", 3, { steered: true }),
        assistant("a1", "t1", 4, "all done"),
      ],
    );
    const withChecklist = rows.filter(
      (r) => (r.kind === "episode" && (r.checklists?.length ?? 0) > 0) || r.kind === "checklistSnapshot",
    );
    assert.equal(withChecklist.length, 1, "same steered turn must never emit duplicate checklist snapshots");
    assert.equal(withChecklist[0]?.kind, "episode");
    assert.equal(withChecklist[0].episodeId, "u2");
  });

  test("flat interrupted and failed turns emit standalone checklistSnapshot rows", () => {
    const checklist = {
      steps: [
        { title: "已完成", status: "completed" as const },
        { title: "进行中", status: "in_progress" as const },
        { title: "失败步", status: "failed" as const },
      ],
      explanation: null,
      updatedAt: 13_000,
    };
    const interruptedTurn = turn("t-int", 1, { status: "interrupted", checklist });
    const rowsInt = build(
      [interruptedTurn],
      [userMsg("u1", "t-int", 1), toolCall("c1", "t-int", 2, { kind: "command", command: "sleep 9", cwd: null })],
    );
    const snapInt = rowsInt.find((r) => r.kind === "checklistSnapshot");
    assert.ok(snapInt && snapInt.kind === "checklistSnapshot");
    assert.equal(snapInt.summary, "步骤 1/3，已中断");
    assert.equal(snapInt.failedLabel, "1 步失败");
    assert.ok(
      rowsInt.findIndex((r) => r.kind === "checklistSnapshot") < rowsInt.findIndex((r) => r.kind === "turnEnd"),
    );

    const failedTurn = turn("t-fail", 1, { status: "failed", error: "boom", checklist });
    const rowsFail = build([failedTurn], [userMsg("u2", "t-fail", 1)]);
    const snapFail = rowsFail.find((r) => r.kind === "checklistSnapshot");
    assert.ok(snapFail && snapFail.kind === "checklistSnapshot");
    assert.equal(snapFail.summary, "步骤 1/3，未完成");
    assert.equal(snapFail.failedLabel, "1 步失败");
  });

  test("flattened multi-turn episode preserves completed turn checklist status alongside a failed sibling turn", () => {
    const okTurn = turn("t1", 1, {
      status: "completed",
      checklist: {
        steps: [{ title: "委派调研", status: "completed" }],
        explanation: null,
        updatedAt: 12_000,
      },
    });
    const failedWakeTurn = turn("t2", 2, {
      status: "failed",
      error: "boom",
      checklist: {
        steps: [{ title: "汇总结果", status: "failed" }],
        explanation: null,
        updatedAt: 25_000,
      },
    });
    const task = makeTask("k1", 2, { waveId: "u1" });
    const rows = build(
      [okTurn, failedWakeTurn],
      [userMsg("u1", "t1", 1), userMsg("w1", "t2", 3, { origin: "system", taskId: "k1" })],
      { tasks: [task] },
    );
    const snaps = rows.filter((r) => r.kind === "checklistSnapshot");
    assert.equal(snaps.length, 2);
    assert.equal(snaps[0]?.turnId, "t1");
    assert.equal(snaps[0]?.summary, "完成 1 步");
    assert.equal(snaps[0]?.failedLabel, null);
    assert.equal(snaps[1]?.turnId, "t2");
    assert.equal(snaps[1]?.summary, "步骤 0/1，未完成");
    assert.equal(snaps[1]?.failedLabel, "1 步失败");
  });

  test("user_input: pending is hidden from timeline (rendered in Layer 4 dock), settled is visible ABOVE active EpisodeRow while running and folds into EpisodeRow once settled", () => {
    const userInputReq = {
      kind: "user_input" as const,
      blocking: true,
      questions: [
        {
          id: "q1",
          header: "语言",
          question: "选择语言",
          mode: "single" as const,
          options: [{ id: "ts", label: "TypeScript" }],
          allowOther: false,
          isSecret: false,
          required: true,
        },
      ],
    };

    // 1. Pending user_input must NOT appear in timeline rows (zero double-render with Layer 4 dock).
    const activeTurn = turn("t-active", 1, { status: "running", completedAt: null });
    const pendingReq = {
      runtimeInstanceId: null,
      pendingVersion: 1,
      id: "req-pending",
      threadId: "th1",
      turnId: "t-active",
      ordinal: 3,
      request: userInputReq,
      status: "pending" as const,
      answer: null,
      createdAt: 10_200,
      closedAt: null,
    };
    const rowsPending = build([activeTurn], [userMsg("u1", "t-active", 1), reasoning("r1", "t-active", 2, "思考中")], {
      requests: [pendingReq],
    });
    assert.equal(
      rowsPending.some((r) => r.kind === "request"),
      false,
    );

    // 2. Answered user_input during an active (!settled) turn MUST appear ABOVE the live EpisodeRow!
    const answeredReq = {
      ...pendingReq,
      id: "req-answered",
      status: "answered" as const,
      answer: {
        kind: "user_input" as const,
        action: "submit" as const,
        answers: { q1: { optionIds: ["ts"], text: null } },
      },
      closedAt: 10_500,
    };
    const rowsActiveAnswered = build(
      [activeTurn],
      [
        userMsg("u1", "t-active", 1),
        reasoning("r1", "t-active", 2, "先问一下"),
        reasoning("r2", "t-active", 4, "继续执行"),
      ],
      { requests: [answeredReq] },
    );
    const reqIdx = rowsActiveAnswered.findIndex((r) => r.kind === "request" && r.request.id === "req-answered");
    const epIdx = rowsActiveAnswered.findIndex((r) => r.kind === "episode");
    assert.ok(reqIdx >= 0, "answered user_input stays visible outside active EpisodeRow");
    assert.ok(epIdx >= 0, "active EpisodeRow is present");
    assert.ok(reqIdx < epIdx, "answered user_input is placed ABOVE the active EpisodeRow");

    // 3. Once the turn settles (completed with final assistant reply), answered user_input folds into the EpisodeRow steps!
    const settledTurn = turn("t-active", 1, { status: "completed", startedAt: 10_000, completedAt: 22_000 });
    const rowsSettled = build(
      [settledTurn],
      [
        userMsg("u1", "t-active", 1),
        reasoning("r1", "t-active", 2, "先问一下"),
        reasoning("r2", "t-active", 4, "继续执行"),
        assistant("a1", "t-active", 5, "已经按 TypeScript 完成。"),
      ],
      { requests: [answeredReq] },
    );
    assert.equal(
      rowsSettled.some((r) => r.kind === "request"),
      false,
      "folded into settled EpisodeRow",
    );
    const settledEp = rowsSettled.find((r) => r.kind === "episode");
    assert.ok(settledEp && settledEp.kind === "episode" && settledEp.live === false);
    assert.equal(
      settledEp.steps.some((s) => s.kind === "request" && s.request.id === "req-answered"),
      true,
    );
  });

  test("Scheme A: episode keeps delegations anchored across live -> settled, keeps pending request cards BELOW, and deduplicates follow-ups", () => {
    const runningTurn = turn("t1", 1, { status: "running", startedAt: 10_000, completedAt: null });
    const runningTask = makeTask("kRun", 3, { status: "running", startedAt: 12_000, completedAt: null, workMs: 0 });
    const pendingTask = makeTask("kPend", 4, {
      status: "pending_approval",
      startedAt: null,
      completedAt: null,
      workMs: 0,
    });
    const pendingApproval: RuntimeRequestRecord = {
      runtimeInstanceId: null,
      pendingVersion: 1,
      id: "req-inline",
      threadId: "t1",
      turnId: "t1",
      ordinal: 5,
      request: {
        kind: "plan_approval",
        plan: "Confirm step",
      },
      status: "pending",
      answer: null,
      createdAt: 13_000,
      closedAt: null,
    };

    // 1) Active turn with running & pending_approval delegations: anchored on `episode:u1`.
    const whileParentThinking = build(
      [runningTurn],
      [userMsg("u1", "t1", 1), reasoning("th1", "t1", 2, "先派两个委派")],
      { tasks: [runningTask, pendingTask] },
    );
    assert.deepEqual(
      whileParentThinking.map((r) => r.key),
      ["u1", "episode:u1", "thinking"],
    );
    const thinkingEp = whileParentThinking[1]!;
    assert.ok(thinkingEp.kind === "episode" && thinkingEp.live === true && thinkingEp.summary === "正在思考");
    assert.deepEqual(
      thinkingEp.delegations?.map((d) => [d.task.id, d.task.status]),
      [
        ["kRun", "running"],
        ["kPend", "pending_approval"],
      ],
    );

    // 2) Direct foldEpisodes check with an inline pending request row:
    //    delegations stay anchored on `episode:u1`, pending request card stays BELOW live episode row.
    const state = fromHistory({
      sequence: 1,
      threadId: "t1",
      turns: [runningTurn],
      items: [userMsg("u1", "t1", 1), reasoning("th1", "t1", 2, "先派一个委派")],
      requests: [pendingApproval],
      hasMore: false,
    });
    const folded = foldEpisodes(
      [
        { kind: "item", key: "u1", item: userMsg("u1", "t1", 1), turn: runningTurn, liveOutput: null },
        {
          kind: "item",
          key: "th1",
          item: reasoning("th1", "t1", 2, "先派一个委派"),
          turn: runningTurn,
          liveOutput: null,
        },
        { kind: "task", key: "task:kRun", task: runningTask },
        { kind: "request", key: "req-inline", request: pendingApproval },
      ],
      state,
      [runningTask],
      [pendingApproval],
    );
    assert.deepEqual(
      folded.map((r) => r.key),
      ["u1", "episode:u1", "req-inline"],
    );
    assert.ok(folded[1]?.kind === "episode" && folded[1].live === true);
    assert.deepEqual(
      folded[1].delegations?.map((d) => d.task.id),
      ["kRun"],
    );

    // 3) Once delegation finishes and the episode settles with a final reply, the exact same delegation stays anchored
    //    between `用时 xx 秒` and the final reply.
    const doneTurn1 = turn("t1", 1, { status: "completed", startedAt: 10_000, completedAt: 15_000 });
    const doneTurn2 = turn("t2", 2, {
      requestedBy: "system",
      status: "completed",
      startedAt: 25_000,
      completedAt: 29_000,
    });
    const doneTask = makeTask("kRun", 3, {
      status: "completed",
      startedAt: 12_000,
      completedAt: 25_000,
      workMs: 13_000,
    });
    const settledRows = build(
      [doneTurn1, doneTurn2],
      [
        userMsg("u1", "t1", 1),
        reasoning("th1", "t1", 2, "先派一个委派"),
        userMsg("w1", "t2", 4, { origin: "system", taskId: "kRun" }),
        assistant("rFinal", "t2", 5, "委派已完成并汇总。", "final"),
      ],
      { tasks: [doneTask] },
    );
    assert.deepEqual(
      settledRows.map((r) => r.key),
      ["u1", "episode:u1", "rFinal", "thinking"],
    );
    const settledEpRow = settledRows[1]!;
    assert.ok(settledEpRow.kind === "episode" && settledEpRow.live === false && settledEpRow.summary === "用时 19 秒");
    assert.deepEqual(
      settledEpRow.steps.map((s) => s.key),
      ["th1", "task:kRun"],
    );
    assert.deepEqual(
      settledEpRow.delegations?.map((d) => [d.key, d.task.id, d.followups]),
      [["task:kRun", "kRun", 0]],
    );
  });

  test("Scheme A: same-episode follow-ups deduplicate with count, and cross-episode follow-ups keep old episode superseded while surfacing in new episode", () => {
    const t1 = turn("t1", 1, { startedAt: 10_000, completedAt: 12_000 });
    const t2 = turn("t2", 2, { requestedBy: "system", startedAt: 22_000, completedAt: 24_000 });
    const t3 = turn("t3", 3, { startedAt: 40_000, completedAt: 42_000 });
    const t4 = turn("t4", 4, { requestedBy: "system", startedAt: 62_000, completedAt: 64_000 });
    const k1 = makeTask("k1", 2, {
      title: "调研 Suco 架构",
      generation: 3,
      status: "completed",
      startedAt: 42_000,
      completedAt: 62_000,
      workMs: 30_000,
    });

    const rows = build(
      [t1, t2, t3, t4],
      [
        userMsg("u1", "t1", 1),
        toolCall("fu1a", "t1", 2.5, {
          kind: "mcp",
          server: "suco",
          tool: "task_followup",
          input: { taskId: "k1", message: "补看 host" },
        }),
        toolCall("fu1b", "t1", 2.8, {
          kind: "mcp",
          server: "suco",
          tool: "task_followup",
          input: { taskId: "k1", message: "再看 client" },
        }),
        toolCall(
          "fuFail",
          "t1",
          2.9,
          {
            kind: "mcp",
            server: "suco",
            tool: "task_followup",
            input: { taskId: "k1", message: "失败的续接" },
          },
          { status: "failed", output: "error: busy" },
        ),
        userMsg("w1", "t2", 3, { origin: "system", taskId: "k1" }),
        assistant("r1", "t2", 4, "第一轮调研完成。"),
        userMsg("u2", "t3", 5),
        toolCall("fu2", "t3", 6, {
          kind: "mcp",
          server: "suco",
          tool: "task_followup",
          input: { taskId: "k1", message: "补测边界" },
        }),
        userMsg("w2", "t4", 7, { origin: "system", taskId: "k1" }),
        assistant("r2", "t4", 8, "第二轮续接完成。"),
      ],
      { tasks: [k1] },
    );

    const ep1 = rows.find((r) => r.kind === "episode" && r.episodeId === "u1");
    const ep2 = rows.find((r) => r.kind === "episode" && r.episodeId === "u2");
    assert.ok(ep1?.kind === "episode" && ep2?.kind === "episode");
    assert.deepEqual(
      ep1.delegations?.map((d) => ({ key: d.key, id: d.task.id, followups: d.followups, superseded: d.superseded })),
      [{ key: "task:k1", id: "k1", followups: 2, superseded: true }],
      "same-episode follow-ups deduplicate into one row counting only non-failed follow-ups, marked superseded by u2",
    );
    assert.deepEqual(
      ep2.delegations?.map((d) => ({ key: d.key, id: d.task.id, followups: d.followups, superseded: d.superseded })),
      [{ key: "followup:k1", id: "k1", followups: 1, superseded: undefined }],
      "follow-up-only episode still surfaces the task persistently with its follow-up count",
    );
    // locateTask("task:k1") must jump ONLY to the creating episode u1, not u2.
    assert.equal(rowContainsKey(ep1, "task:k1"), true);
    assert.equal(rowContainsKey(ep2, "task:k1"), false);
  });

  test("Scheme A: >3 delegation overflow prioritizes attention-needed and running tasks and respects ⌘F visibility", () => {
    const t1 = turn("t1", 1, { startedAt: 10_000, completedAt: 30_000 });
    const kDone1 = makeTask("k1", 2, { number: 1, title: "完成任务一", status: "completed" });
    const kDone2 = makeTask("k2", 3, { number: 2, title: "完成任务二", status: "completed" });
    const kDone3 = makeTask("k3", 4, { number: 3, title: "完成任务三", status: "completed" });
    const kFail = makeTask("k4", 5, { number: 4, title: "失败审查任务", status: "failed", error: "boom" });
    const kRun = makeTask("k5", 6, { number: 5, title: "运行中任务", status: "running", completedAt: null });

    // Up to 3 delegations keep pure chronological order even with mixed statuses.
    const three = [
      { key: "task:k1", task: kDone1, followups: 0 },
      { key: "task:k4", task: kFail, followups: 0 },
      { key: "task:k2", task: kDone2, followups: 0 },
    ];
    assert.deepEqual(
      orderEpisodeDelegations(three).map((d) => d.task.id),
      ["k1", "k4", "k2"],
    );

    // > 3 delegations prioritize failed/attention -> running -> completed while preserving chronological order per tier.
    const five = [
      { key: "task:k1", task: kDone1, followups: 0 },
      { key: "task:k2", task: kDone2, followups: 0 },
      { key: "task:k3", task: kDone3, followups: 0 },
      { key: "task:k4", task: kFail, followups: 0 },
      { key: "task:k5", task: kRun, followups: 0 },
    ];
    assert.deepEqual(
      orderEpisodeDelegations(five).map((d) => d.task.id),
      ["k4", "k5", "k1", "k2", "k3"],
    );
    assert.deepEqual(
      visibleEpisodeDelegations(five, false).map((d) => d.task.id),
      ["k4", "k5", "k1"],
    );
    assert.deepEqual(
      visibleEpisodeDelegations(five, true).map((d) => d.task.id),
      ["k4", "k5", "k1", "k2", "k3"],
    );

    // Settled episode with 4 tasks: failed task surfaces in top 3 and matches ⌘F while collapsed;
    // the 4th overflow task ("完成任务三") is hidden from ⌘F until overflow is expanded.
    const rows = build([t1], [userMsg("u1", "t1", 1), assistant("r1", "t1", 10, "已汇总。", "final")], {
      tasks: [kDone1, kDone2, kDone3, kFail],
    });
    const ep = rows.find((r) => r.kind === "episode");
    assert.ok(ep?.kind === "episode");
    assert.deepEqual(findRows(rows, "失败审查任务"), [1]);
    assert.deepEqual(findRows(rows, "完成任务一"), [1]);
    assert.deepEqual(findRows(rows, "完成任务二"), [1]);
    assert.deepEqual(findRows(rows, "完成任务三"), []);
    assert.deepEqual(findRows(rows, "完成任务三", { isEpisodeDelegationsOpen: (id) => id === "u1" }), [1]);
  });

  test("active episode with failed intermediate tool calls omits failed badge from summary while retaining steps", () => {
    const t1 = turn("t1", 1, { startedAt: 10_000, completedAt: 20_000 });
    const runningTask = makeTask("k1", 5, { status: "running", completedAt: null, workMs: 0, startedAt: 18_000 });
    const rows = build(
      [t1],
      [
        userMsg("u1", "t1", 1),
        toolCall(
          "c1",
          "t1",
          2,
          { kind: "command", command: "rg foo", cwd: null },
          { status: "failed", output: "exit 1" },
        ),
        toolCall(
          "c2",
          "t1",
          3,
          { kind: "command", command: "rg bar", cwd: null },
          { status: "failed", output: "exit 1" },
        ),
        assistant("m1", "t1", 4, "先请子代理核对方案。", "commentary"),
      ],
      { tasks: [runningTask] },
    );
    const liveEp = rows.find((r) => r.kind === "episode" && r.episodeId === "u1");
    assert.ok(liveEp?.kind === "episode" && liveEp.live === true && liveEp.spinning === true);
    assert.equal(liveEp.summary, "等待委派回复");
    assert.deepEqual(liveEp.outcomes, []);
    const failedSteps = liveEp.steps.filter((s) => s.kind === "tool" && s.item.status === "failed");
    assert.equal(failedSteps.length, 2);
  });

  test("settled episode omits failed tools and failed tasks from outcomes while preserving declined/interrupted outcomes and step statuses", () => {
    const t1 = turn("t1", 1, { startedAt: 10_000, completedAt: 25_000 });
    const failedTask = makeTask("kFail", 4, {
      status: "failed",
      startedAt: 12_000,
      completedAt: 18_000,
      workMs: 6_000,
      error: "boom",
    });
    const deniedTask = makeTask("kDenied", 5, {
      status: "denied",
      startedAt: 12_000,
      completedAt: 15_000,
      workMs: 3_000,
    });
    const rows = build(
      [t1],
      [
        userMsg("u1", "t1", 1),
        toolCall("cFail", "t1", 2, { kind: "command", command: "false", cwd: null }, { status: "failed" }),
        toolCall("cInt", "t1", 3, { kind: "command", command: "sleep 10", cwd: null }, { status: "interrupted" }),
        assistant("rFinal", "t1", 6, "已处理完毕。", "final"),
      ],
      { tasks: [failedTask, deniedTask] },
    );
    const ep = rows.find((r) => r.kind === "episode" && r.episodeId === "u1");
    assert.ok(ep?.kind === "episode" && ep.live === false);
    assert.equal(ep.summary, "用时 15 秒");
    assert.deepEqual(ep.outcomes, [
      { status: "declined", n: 1 },
      { status: "interrupted", n: 1 },
    ]);
    const failedToolStep = ep.steps.find((s) => s.kind === "tool" && s.key === "cFail");
    const failedTaskStep = ep.steps.find((s) => s.kind === "task" && s.task.id === "kFail");
    assert.ok(failedToolStep?.kind === "tool" && failedToolStep.item.status === "failed");
    assert.ok(failedTaskStep?.kind === "task" && failedTaskStep.task.status === "failed");
  });

  test("episodeBodyMaxHeight scales with window height and clamps to safe bounds", () => {
    assert.equal(episodeBodyMaxHeight(300), 180);
    assert.equal(episodeBodyMaxHeight(600), 240);
    assert.equal(episodeBodyMaxHeight(800), 320);
    assert.equal(episodeBodyMaxHeight(900), 360);
    assert.equal(episodeBodyMaxHeight(1200), 400);
    assert.equal(episodeBodyMaxHeight(0), 340);
    assert.equal(episodeBodyMaxHeight(-100), 340);
    assert.equal(episodeBodyMaxHeight(Number.NaN), 340);
    assert.equal(episodeBodyMaxHeight(Number.POSITIVE_INFINITY), 340);
  });

  test("nextEpisodeFollowState preserves pinning across content growth, unpins on upward scroll, and re-pins near bottom", () => {
    const initial = { pinned: true, lastOffsetY: 0 };
    // Content grows past maxHeight while scroll offset has not moved: stays pinned.
    const grown = nextEpisodeFollowState(initial, 0, 460, 360);
    assert.deepEqual(grown, { pinned: true, lastOffsetY: 0 });
    // Programmatic reveal scrolls to the bottom.
    const atEnd = nextEpisodeFollowState(grown, 100, 460, 360);
    assert.deepEqual(atEnd, { pinned: true, lastOffsetY: 100 });
    // User scrolls upward past the 24pt threshold: pauses auto-follow.
    const scrolledUp = nextEpisodeFollowState(atEnd, 40, 460, 360);
    assert.deepEqual(scrolledUp, { pinned: false, lastOffsetY: 40 });
    // More steps append while reading history: stays unpinned.
    const appendedWhileReading = nextEpisodeFollowState(scrolledUp, 40, 620, 360);
    assert.deepEqual(appendedWhileReading, { pinned: false, lastOffsetY: 40 });
    // User scrolls back within 24pt of the bottom: resumes auto-follow.
    const backNearBottom = nextEpisodeFollowState(appendedWhileReading, 240, 620, 360);
    assert.deepEqual(backNearBottom, { pinned: true, lastOffsetY: 240 });
  });

  test("findEpisodeMatchKey locates matching inner steps and checklists while respecting collapsed visibility", () => {
    const t1 = turn("t1", 1, {
      startedAt: 10_000,
      completedAt: 25_000,
      checklist: {
        explanation: "执行检查计划",
        steps: [{ title: "验证数据库迁移", status: "completed" }],
        updatedAt: 15_000,
      },
    });
    const k1 = makeTask("k1", 4, {
      status: "completed",
      title: "审查嵌套滚动方案",
      startedAt: 12_000,
      completedAt: 18_000,
      workMs: 6_000,
    });
    const rows = build(
      [t1],
      [
        userMsg("u1", "t1", 1),
        toolCall(
          "c1",
          "t1",
          2,
          { kind: "command", command: "pnpm test", cwd: null },
          { output: "unique-tool-output-marker" },
        ),
        assistant("rFinal", "t1", 6, "已完成。", "final"),
      ],
      { tasks: [k1] },
    );
    const ep = rows.find((r) => r.kind === "episode" && r.episodeId === "u1");
    assert.ok(ep?.kind === "episode");

    // Collapsed episode never reveals an inner target.
    assert.equal(findEpisodeMatchKey(ep, "审查嵌套滚动", { isEpisodeOpen: () => false }), null);

    const openVis = { isEpisodeOpen: () => true, isToolOpen: (id: string) => id === "c1" };
    // Matching checklist returns the checklist reveal key.
    assert.equal(findEpisodeMatchKey(ep, "数据库迁移", openVis), EPISODE_CHECKLIST_REVEAL_KEY);
    // Matching a collapsed/expanded tool output or delegated task returns that step's exact key.
    assert.equal(findEpisodeMatchKey(ep, "unique-tool-output-marker", openVis), "c1");
    assert.equal(
      findEpisodeMatchKey(ep, "unique-tool-output-marker", { isEpisodeOpen: () => true, isToolOpen: () => false }),
      null,
    );
    assert.equal(findEpisodeMatchKey(ep, "审查嵌套滚动", openVis), "task:k1");
    // Header-only match returns null (header stays visible outside scroll).
    assert.equal(findEpisodeMatchKey(ep, "用时 15 秒", openVis), null);
  });

  test("M1 & M2: truncated long task_followup keeps cross-episode ownership, and flat fallback marks superseded task rows", () => {
    // M1: Host capInput truncates >8 KiB follow-up input into { truncated: true, preview }.
    const t1 = turn("t1", 1, { startedAt: 10_000, completedAt: 12_000 });
    const t2 = turn("t2", 2, { requestedBy: "system", startedAt: 22_000, completedAt: 24_000 });
    const t3 = turn("t3", 3, { startedAt: 50_000, completedAt: 52_000 });
    const runningGen2 = makeTask("k1", 2, {
      generation: 2,
      status: "running",
      startedAt: 52_000,
      completedAt: null,
      workMs: 10_000,
    });
    const truncatedInput = { truncated: true, preview: `{"message":"${"x".repeat(100)}...` };
    const followupOutput = JSON.stringify({
      taskId: "k1",
      childThreadId: "child-k1",
      status: "running",
      generation: 2,
    });

    const afterTruncatedFollowup = build(
      [t1, t2, t3],
      [
        userMsg("u1", "t1", 1),
        userMsg("w1", "t2", 3, { origin: "system", taskId: "k1" }),
        assistant("r1", "t2", 4, "第一轮完成。"),
        userMsg("u2", "t3", 5),
        toolCall(
          "fuLong",
          "t3",
          6,
          { kind: "mcp", server: "suco", tool: "task_followup", input: truncatedInput },
          { status: "completed", output: followupOutput },
        ),
      ],
      { tasks: [runningGen2] },
    );
    const ep1 = afterTruncatedFollowup.find((r) => r.kind === "episode" && r.episodeId === "u1");
    const ep2 = afterTruncatedFollowup.find((r) => r.kind === "episode" && r.episodeId === "u2");
    assert.ok(ep1?.kind === "episode" && ep1.live === false);
    assert.equal(ep1.delegations?.[0]?.superseded, true, "u1 stays settled and superseded after long follow-up");
    assert.ok(ep2?.kind === "episode" && ep2.live === true && ep2.summary === "等待委派回复");
    assert.deepEqual(
      ep2.delegations?.map((d) => [d.key, d.task.id, d.followups, d.superseded ?? false]),
      [["followup:k1", "k1", 1, false]],
      "u2 recovers taskId from completed task_followup JSON output and shows running delegation",
    );

    // Also recover taskId from truncated preview while the follow-up tool call is still running (validated against known tasks).
    const runningTurn = turn("t3", 3, { status: "running", startedAt: 50_000, completedAt: null });
    const previewWithId = { truncated: true, preview: `{"taskId":"k1","message":"${"y".repeat(100)}` };
    const whileToolRunning = build(
      [t1, t2, runningTurn],
      [
        userMsg("u1", "t1", 1),
        userMsg("w1", "t2", 3, { origin: "system", taskId: "k1" }),
        assistant("r1", "t2", 4, "第一轮完成。"),
        userMsg("u2", "t3", 5),
        toolCall(
          "fuRunning",
          "t3",
          6,
          { kind: "mcp", server: "suco", tool: "task_followup", input: previewWithId },
          { status: "running", output: null },
        ),
      ],
      { tasks: [runningGen2] },
    );
    const ep2Running = whileToolRunning.find((r) => r.kind === "episode" && r.episodeId === "u2");
    assert.ok(ep2Running?.kind === "episode" && ep2Running.live === true);
    assert.deepEqual(
      ep2Running.delegations?.map((d) => [d.task.id, d.followups]),
      [["k1", 1]],
    );

    // M2: flat fallback episode (interrupted turn without final reply) marks its task row superseded once u2 follows up k1.
    const interruptedT1 = turn("t1", 1, { status: "interrupted", startedAt: 10_000, completedAt: 12_000 });
    const flatWithFollowup = build(
      [interruptedT1, t3],
      [
        userMsg("u1", "t1", 1),
        userMsg("u2", "t3", 5),
        toolCall("fu2", "t3", 6, {
          kind: "mcp",
          server: "suco",
          tool: "task_followup",
          input: { taskId: "k1", message: "继续" },
        }),
      ],
      {
        tasks: [
          makeTask("k1", 2, { generation: 2, status: "running", summary: "gen2-secret-summary", completedAt: null }),
        ],
      },
    );
    const flatTaskRow = flatWithFollowup.find((r) => r.kind === "task" && r.task.id === "k1");
    assert.ok(flatTaskRow?.kind === "task" && flatTaskRow.superseded === true);
    // Superseded flat DelegationBlock does not expose later-generation summary in ⌘F.
    assert.deepEqual(findRows(flatWithFollowup, "gen2-secret-summary"), []);
  });
});
