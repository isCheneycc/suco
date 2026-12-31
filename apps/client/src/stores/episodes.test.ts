import { captureRowAnchor, rowEntryOrdinalRange, resolveAnchorRowIndex } from "./historyAnchor.ts";
import { rowOrdinal } from "./rowSpecs.ts";
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  type ArtifactRef,
  type Item,
  ItemContent,
  type LiveItem,
  type RuntimeRequestRecord,
  type Task,
  type ThreadHistory,
  type Turn,
} from "@suco/protocol";
import {
  attachEnds,
  CODE_FOLD_LINES,
  codeBlockKey,
  conversationRows,
  EPISODE_CHECKLIST_REVEAL_KEY,
  findEpisodeMatchKey,
  findRows,
  fromHistory,
  orderEpisodeDelegations,
  orderedEntries,
  rowContainsKey,
  rowText,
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
import { buildRows, liveShape, type RowInputs } from "./messageRows.ts";
import { groupTools } from "./toolGroups.ts";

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

const compactionStepItem = (id: string, ordinal: number, status: "running" | "completed" | "failed"): Item => ({
  id,
  threadId: "t1",
  turnId: "t1",
  ordinal,
  createdAt: 20_000,
  updatedAt: 25_000,
  kind: "context_compaction",
  status,
});

const readHtmlTool = (id: string, ordinal: number) =>
  toolCall(id, "t1", ordinal, {
    kind: "command",
    command: "cat v17.html",
    cwd: null,
    actions: [{ type: "read", name: "v17.html", path: "v17.html" }],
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

const taskImage = (name: string): ArtifactRef => ({
  kind: "artifact_revision",
  environmentId: "env",
  artifactId: "art",
  revisionId: name,
  manifestId: "m1",
  entryPath: name,
  title: name,
  artifactKind: "image",
  mime: "image/png",
  size: 64,
});

const followupCall = (id: string, turnId: string, ordinal: number, taskId: string, generation = 2) =>
  toolCall(
    id,
    turnId,
    ordinal,
    { kind: "mcp", server: "suco", tool: "task_followup", input: { taskId } },
    { output: JSON.stringify({ taskId, generation }) },
  );

function makeDelegationApproval(
  id: string,
  ordinal: number,
  status: RuntimeRequestRecord["status"],
  answer: RuntimeRequestRecord["answer"],
): RuntimeRequestRecord {
  return {
    runtimeInstanceId: null,
    pendingVersion: 1,
    id,
    threadId: "t1",
    turnId: null,
    ordinal,
    request: {
      kind: "delegation_approval",
      taskId: "k1",
      title: "Task k1",
      task: "Do k1",
      target: ASTRA,
      permissionMode: "full",
      requesterMode: "auto",
      projectId: null,
      followup: null,
    },
    status,
    answer,
    deliveryStatus: "delivered",
    createdAt: 11_100,
    closedAt: status === "pending" ? null : 11_500,
  };
}

function build(
  turns: Turn[],
  items: Item[],
  opts: {
    tasks?: Task[];
    requests?: RuntimeRequestRecord[];
    pending?: RuntimeRequestRecord[];
    live?: LiveItem[];
    hasNewer?: boolean;
  } = {},
) {
  const history: ThreadHistory = {
    sequence: 1,
    threadId: "t1",
    turns,
    items,
    requests: opts.requests ?? [],
    hasMore: false,
    hasNewer: opts.hasNewer ?? false,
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

  test("commander episode segments chronologically around delegation while live and settles without double-counting delegation time", () => {
    const t1 = turn("t1", 1, { startedAt: 10_000, completedAt: 30_000 });
    const runningTask = makeTask("k1", 4, {
      status: "running",
      createdAt: 28_000,
      startedAt: 30_000,
      completedAt: null,
      workMs: 0,
    });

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
    // Pre-delegation commentary & completed work stay above the delegation wave; waiting frontier grows below.
    assert.deepEqual(
      liveRows.map((r) => r.key),
      ["u1", "episode:u1", "m1", "delegations:task:k1", "episode:after:task:k1", "thinking"],
    );
    const liveCommentaryRow = liveRows[2]!;
    assert.ok(
      liveCommentaryRow.kind === "item" && liveCommentaryRow.commentary === true && liveCommentaryRow.end === undefined,
    );
    const preEp = liveRows[1]!;
    assert.ok(preEp.kind === "episode" && preEp.live === false && preEp.spinning === false);
    assert.equal(preEp.summary, "读取文件");
    assert.deepEqual(
      preEp.steps.map((s) => s.key),
      ["c1"],
    );
    const waveRow = liveRows[3]!;
    assert.ok(waveRow.kind === "delegations");
    assert.deepEqual(
      waveRow.delegations.map((d) => [d.key, d.task.id, d.followups, d.superseded ?? false]),
      [["task:k1", "k1", 0, false]],
      "running delegation renders at its chronological wave position",
    );
    const liveEp = liveRows[4]!;
    assert.ok(liveEp.kind === "episode" && liveEp.live === true && liveEp.spinning === true);
    assert.equal(liveEp.summary, "等待委派回复");
    assert.equal(
      liveRows.some((r) => r.kind === "waiting"),
      false,
      "no duplicate waiting tail row when post-delegation live episode already shows 等待委派回复",
    );

    // Now the delegation finishes, wakes the parent (t2), parent checks status, runs a verification command, and replies.
    const doneTask = makeTask("k1", 4, {
      status: "completed",
      createdAt: 28_000,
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
        toolCall("c2", "t2", 6.5, { kind: "command", command: "pnpm check", cwd: null }),
        assistant("rFinal", "t2", 7, "已完成并验收通过。", "final"),
      ],
      { tasks: [doneTask] },
    );
    assert.deepEqual(
      settledRows.map((r) => r.key),
      ["u1", "episode:u1", "delegations:task:k1", "episode:after:task:k1", "rFinal", "thinking"],
    );
    const settledPre = settledRows[1]!;
    const settledWave = settledRows[2]!;
    const settledPost = settledRows[3]!;
    assert.ok(settledPre.kind === "episode" && settledPre.live === false);
    assert.ok(settledWave.kind === "delegations");
    assert.ok(settledPost.kind === "episode" && settledPost.live === false);
    // Pre-work: 28_000 - 10_000 = 18s; post-work: 171_000 - 153_000 = 18s (never double-counts k1's 123s!)
    assert.equal(settledPre.summary, "用时 18 秒");
    assert.equal(settledPost.summary, "用时 18 秒");
    // Same-episode WakeNotice is superseded by the delegation wave; clean capabilities/task_status are silently merged.
    assert.deepEqual(
      settledPre.steps.map((s) => s.key),
      ["c1", "m1"],
    );
    assert.deepEqual(
      settledPost.steps.map((s) => s.key),
      ["c2"],
    );
    assert.ok(rowContainsKey(settledWave, "task:k1"));
    assert.ok(rowContainsKey(settledPre, "c1"));
    assert.equal(rowContainsKey(settledPre, "cap1"), false);
    assert.equal(rowContainsKey(settledPost, "ts1"), false);

    const finalReply = settledRows[4]!;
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

    // u1 has no final reply -> fallback projects task1 into a compact delegations row; u2 + r2 is clean; w1 stays
    // visible and its clean task_status is silently merged so no redundant fold wraps a single status poll.
    assert.deepEqual(
      rows.map((r) => (r.kind === "episode" ? `ep:${r.episodeId}` : r.key)),
      ["u1", "delegations:task:k1", "end:t1", "u2", "r2", "w1", "r3", "thinking"],
    );
    assert.equal(
      rows.some((r) => r.kind === "task"),
      false,
    );
    assert.ok(rows[1]?.kind === "delegations" && rowContainsKey(rows[1], "task:k1"));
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

  test("a cold return seeks the first call of a repeated follow-up, not the task launch", () => {
    const task = makeTask("k1", 2, { generation: 3, status: "running", completedAt: null });
    const followup = (id: string, ordinal: number) =>
      toolCall(id, "later", ordinal, {
        kind: "mcp",
        server: "suco",
        tool: "task_followup",
        input: { taskId: task.id, message: "继续" },
      });
    const later = turn("later", 3);
    const items = [
      userMsg("u2", "later", 500),
      followup("fu1", 501),
      followup("fu2", 502),
      assistant("done", "later", 503, "收到"),
    ];
    const rows = build([turn("first", 1), later], [userMsg("u1", "first", 1), ...items], { tasks: [task] });
    const index = rows.findIndex((r) => r.key === "delegations:followup:fu1");
    const wave = rows[index];
    assert.ok(wave?.kind === "delegations");
    assert.equal(wave.delegations[0]?.followups, 2);
    const anchor = captureRowAnchor(rows, index, 13);
    assert.ok(anchor);
    assert.equal(anchor.ordinal, 501);
    assert.equal(rowOrdinal(wave), 501);
    assert.deepEqual(rowEntryOrdinalRange(wave), { min: 501, max: 502 });
    assert.ok(rowContainsKey(wave, "followup:fu2"));
    assert.ok(!rowContainsKey(wave, "task:k1"));
    const cold = build([later], items, { tasks: [task] });
    assert.equal(cold[resolveAnchorRowIndex(cold, anchor)]?.key, wave.key);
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
    const u1WaveLive = whileRunning.find((r) => r.kind === "delegations" && r.key === "delegations:task:k1");
    assert.ok(u1WaveLive?.kind === "delegations", "earlier settled episode u1 keeps its delegation wave");
    // R2-1: delegation wave in u1 must be marked superseded so it does not show gen 2's live running state/workMs.
    assert.equal(u1WaveLive.delegations[0]?.superseded, true);
    assert.equal(
      whileRunning.some((r) => r.kind === "episode" && r.episodeId === "u1"),
      false,
      "u1 had no pre/post work steps around k1, so no empty fold bar is emitted",
    );
    const u2WaveLive = whileRunning.find((r) => r.kind === "delegations" && r.key === "delegations:followup:fu1");
    assert.ok(u2WaveLive?.kind === "delegations" && u2WaveLive.delegations[0]?.superseded === undefined);
    const m2Live = whileRunning.find((r) => r.key === "m2");
    assert.ok(m2Live?.kind === "item" && m2Live.commentary !== true, "completed turn t3 reply m2 stays visible");
    const ep2Live = whileRunning.find((r) => r.kind === "episode" && r.episodeId === "after:visible:m2");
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
        toolCall("c4", "t4", 8.5, { kind: "command", command: "pnpm test", cwd: null }),
        assistant("r2", "t4", 9, "续接已完成。"),
      ],
      { tasks: [doneFollowup] },
    );
    const u1WaveDone = afterDone.find((r) => r.kind === "delegations" && r.key === "delegations:task:k1");
    assert.ok(u1WaveDone?.kind === "delegations" && u1WaveDone.delegations[0]?.superseded === true);
    const u2WaveDone = afterDone.find((r) => r.kind === "delegations" && r.key === "delegations:followup:fu1");
    assert.ok(u2WaveDone?.kind === "delegations" && u2WaveDone.delegations[0]?.followups === 1);
    const ep2 = afterDone.find((r) => r.kind === "episode" && r.episodeId === "after:followup:fu1");
    assert.ok(ep2?.kind === "episode" && ep2.live === false);
    assert.equal(
      ep2.summary,
      "用时 2 秒",
      "post-followup work segment times only wake turn t4 (2s), not delegation wait",
    );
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

  test("a window ending mid-turn keeps the reply visible without showing the full duration or completion", () => {
    const state = fromHistory({
      sequence: 1,
      threadId: "t1",
      turns: [turn("t1", 1, { startedAt: 10_000, completedAt: 29_000 })],
      items: [
        userMsg("start", "t1", 1),
        toolCall("c1", "t1", 2, { kind: "command", command: "pnpm check", cwd: null }),
        assistant("r1", "t1", 3, "已完成初步检查。"),
      ],
      requests: [],
      hasMore: false,
      hasNewer: true,
    });
    const rows = buildRows(
      { state, entries: orderedEntries(state), tasks: [], pending: [], clearPending: false, queue: [] },
      [],
    );
    const ep = rows.find((row) => row.kind === "episode");
    assert.ok(ep && !ep.live);
    assert.notEqual(ep.summary, formatWorkedLabel(19_000));
    const reply = rows.find((row) => row.key === "r1");
    assert.ok(reply?.kind === "item" && !reply.end);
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
    const ep2 = followupRows.find((r) => r.kind === "episode" && r.episodeId === "after:followup:fu1");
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

  test("R1-5: paginated history keeps earlier work before progress and waits for the unloaded delegation", () => {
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
    const partialWave = rows.find((r) => r.kind === "delegations");
    const partialEp = rows.find((r) => r.kind === "episode" && r.live);
    const prior = rows.find((r) => r.kind === "episode" && !r.live);
    assert.ok(prior?.kind === "episode" && prior.innerKeys.includes("th1"));
    assert.ok(rows.indexOf(prior) < rows.findIndex((r) => r.key === "m1"));
    assert.ok(partialWave?.kind === "delegations");
    assert.deepEqual(
      partialWave.delegations.map((d) => [d.key, d.task.id, d.superseded ?? false]),
      [["active:k1", "k1", false]],
      "partial paginated episode surfaces its active delegation chronologically before loaded work without false superseded",
    );
    assert.equal(
      rowContainsKey(partialWave, "task:k1"),
      false,
      "fallback active delegation does not use task:k1 key so locateTask still loads older pages",
    );
    assert.ok(
      partialEp?.kind === "episode" && partialEp.live === true && partialEp.summary === "等待委派回复",
      "partial paginated episode with an unloaded running delegation stays live waiting instead of settling",
    );
    assert.equal(
      rowContainsKey(partialEp, "task:k1"),
      false,
      "partial episode work segment does not claim task:k1 either",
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

    // 4) Stopped turn with tools + still-running delegation folds tools into EpisodeRow, emits delegation wave
    //    chronologically after pre-work, and keeps end:t1 + waiting tail.
    const runningTask = makeTask("kRun", 4, { status: "running", createdAt: 15_000, completedAt: null, workMs: 0 });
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
      ["u1", "episode:u1", "delegations:task:kRun", "end:t1", "waiting", "thinking"],
    );
    const taskEp = stoppedWithTask[1]!;
    const taskWave = stoppedWithTask[2]!;
    assert.ok(taskEp.kind === "episode" && taskEp.live === false && taskEp.summary === "用时 5 秒");
    assert.ok(taskWave.kind === "delegations");
    assert.deepEqual(
      taskWave.delegations.map((d) => d.task.id),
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
    const wave = rows[2]!;
    assert.ok(ep.kind === "episode");
    assert.ok(wave.kind === "delegations");
    assert.deepEqual(ep.images, [shot], "tool images are preserved on collapsed work segment");
    const other = { ...shot, revisionId: "second" };
    const answer = assistant("answer", "t1", 4, "![a](shot.png)", "final");
    assert.ok(answer.kind === "assistant_message");
    const foldedRows = build(
      [turn("t1", 1)],
      [
        userMsg("ask", "t1", 1),
        toolCall("image", "t1", 2, { kind: "command", command: "capture", cwd: null }, { resources: [shot] }),
        { ...answer, resources: [shot], assetTargets: ["shot.png"], embeddedAssets: [0] },
      ],
      { tasks: [{ ...doneTask, resources: [shot, other] }] },
    );
    const foldedEp = foldedRows.find((row) => row.kind === "episode");
    const foldedWave = foldedRows.find((row) => row.kind === "delegations");
    assert.deepEqual(foldedEp?.images, [], "embedded shot deduplicated from work segment");
    assert.deepEqual(foldedWave?.images, [other], "non-embedded task image stays visible under delegation wave");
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
      const built = build(
        [turn("t1", 1)],
        [
          userMsg("ask", "t1", 1),
          toolCall("image", "t1", 2, { kind: "command", command: "capture", cwd: null }, { resources: [tool] }),
          inline
            ? { ...answer, resources: [snapshot], embeddedAssets: [0] }
            : assistant("answer", "t1", 4, "done", "final"),
        ],
        { tasks: [{ ...doneTask, resources: [snapshot, tool, changed] }] },
      );
      const allImages = built.flatMap((row) =>
        row.kind === "episode" ? row.images : row.kind === "delegations" ? (row.images ?? []) : [],
      );
      assert.deepEqual(allImages, inline ? [changed] : [tool, changed]);
    }
    const nativeStep = ep.steps.find((s) => s.kind === "tool" && s.nativeAgent);
    assert.ok(nativeStep, "native sub-agent stays a first-class step");

    // Collapsed work segment + visible delegation wave: ⌘F skips hidden commentary, tool labels, and tool outputs,
    // while the delegation wave row (index 2) and work header (index 1) stay searchable.
    assert.deepEqual(findRows(rows, "先截一张图"), []);
    assert.deepEqual(findRows(rows, "check auth"), []);
    assert.deepEqual(findRows(rows, "secret-needle"), []);
    assert.deepEqual(findRows(rows, "审查导出模块"), [2]);
    assert.deepEqual(findRows(rows, "用时"), [1]);

    // Episode expanded, inner tool still collapsed: commentary and visible tool label match row 1;
    // task title matches delegation wave row 2; hidden tool output and unrendered task.summary remain excluded.
    const epOpen = { isEpisodeOpen: (id: string) => id === "u1" };
    assert.deepEqual(findRows(rows, "先截一张图", epOpen), [1]);
    assert.deepEqual(findRows(rows, "check auth", epOpen), [1]);
    assert.deepEqual(findRows(rows, "审查导出模块", epOpen), [2]);
    assert.deepEqual(findRows(rows, "hidden-task-summary", epOpen), []);
    assert.deepEqual(findRows(rows, "secret-needle", epOpen), []);

    // Episode expanded AND inner tool expanded: tool output now matches.
    assert.deepEqual(
      findRows(rows, "secret-needle", { isEpisodeOpen: (id) => id === "u1", isToolOpen: (id) => id === "sub1" }),
      [1],
    );

    const r1 = rows[3]!;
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
    assert.deepEqual(
      withErrors.map((r) => r.key),
      ["u1", "episode:u1", "delegations:task:k1", "episode:after:task:k1", "r1", "thinking"],
    );
    const errPre = withErrors[1]!;
    const errPost = withErrors[3]!;
    assert.ok(errPre.kind === "episode" && errPost.kind === "episode");
    assert.deepEqual(
      errPre.steps.map((s) => s.key),
      ["capErr"],
    );
    assert.deepEqual(
      errPost.steps.map((s) => s.key),
      ["tsFail"],
    );
    assert.deepEqual(errPre.outcomes, []);
    assert.deepEqual(errPost.outcomes, []);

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
    const preSteerReply = rows.find((r) => r.key === "r0");
    assert.ok(
      preSteerReply?.kind === "item" && preSteerReply.commentary !== true,
      "pre-steer unphased reply stays preserved outside folds",
    );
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

    // Full history loaded (`hasMore: false`): w1 merges into u1, placing k1 first and timing post-delegation work
    // strictly by wake turn t2 (6s) without double-counting k1's 79s duration.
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
    assert.deepEqual(
      fullRows.map((r) => r.key),
      ["u1", "delegations:task:k1", "episode:after:task:k1", "rFinal", "thinking"],
    );
    const fullEp = fullRows[2]!;
    assert.ok(fullEp.kind === "episode" && fullEp.live === false);
    assert.equal(fullEp.summary, "用时 6 秒");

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

  test("progress separates live command batches until the final reply settles, including unphased messages", () => {
    const running = turn("t1", 1, { status: "running", completedAt: null });
    const command = { kind: "command", command: "pnpm check", cwd: null } as const;
    const before = [
      userMsg("u1", "t1", 1),
      assistant("a", "t1", 2, "检查中"),
      toolCall("check", "t1", 3, command),
      toolCall("commit", "t1", 4, command),
    ];
    const progress = assistant("b", "t1", 5, "开始打包");
    const initial = build([running], [...before, progress]);
    const packing = build(
      [running],
      [...before, progress, toolCall("pack", "t1", 6, command, { status: "running", output: null })],
    );
    const segments = packing.filter((row) => row.kind === "episode");
    assert.deepEqual(
      segments.map((row) => row.steps.map((step) => step.key)),
      [["cmdgroup:check"], ["pack"]],
    );
    assert.deepEqual(segments[0]!.innerKeys, ["check", "commit"]);
    assert.equal(segments[0]!.key, initial[2]!.key);
    assert.equal(segments[0]!.live, false);
    assert.ok(segments[1]!.spinning);
    assert.notEqual(segments[0]!.key, segments[1]!.key);
    assert.deepEqual(
      packing.map((r) => r.key),
      ["u1", "a", segments[0]!.key, "b", segments[1]!.key, "thinking"],
    );

    const settled = build(
      [turn("t1", 1)],
      [...before, progress, toolCall("pack", "t1", 6, command), assistant("final", "t1", 7, "已完成")],
    );
    assert.deepEqual(
      settled.map((r) => r.key),
      ["u1", "episode:u1", "final", "thinking"],
    );
    const fold = settled[1]!;
    assert.ok(fold.kind === "episode" && !fold.live);
    assert.deepEqual(fold.innerKeys, ["a", "check", "commit", "b", "pack"]);
  });

  test("a running command stays before streaming and recorded commentary without a duplicate spinner", () => {
    const running = turn("t1", 1, { status: "running", completedAt: null });
    const items = [
      userMsg("u1", "t1", 1),
      toolCall(
        "c1",
        "t1",
        2,
        { kind: "command", command: "pnpm check", cwd: null },
        { status: "running", output: null },
      ),
    ];
    const live: LiveItem = {
      threadId: "t1",
      turnId: "t1",
      itemId: "cm",
      kind: "assistant_message",
      phase: "commentary",
      text: "仍在检查",
      truncated: false,
    };
    for (const rows of [
      build([running], items, { live: [live] }),
      build([running], [...items, assistant("cm", "t1", 3, live.text, "commentary")]),
    ]) {
      assert.deepEqual(
        rows.map((r) => r.key),
        ["u1", "episode:u1", "cm", "thinking"],
      );
      assert.ok(rows[1]?.kind === "episode" && rows[1].spinning && rows[1].innerKeys.includes("c1"));
    }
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
        duringTool[2].summary === "正在处理" &&
        duringTool[2].liveActivity?.preview[0]?.label === "读取 package.json" &&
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

    // After commentary finishes with no final reply yet, active turn shows `正在处理` (explicit reasoning only for thinking).
    const afterCommentary = build(
      [runningTurn],
      [userMsg("u1", "t1", 1), assistant("cm1", "t1", 2, "先说明一下。", "commentary")],
    );
    assert.ok(
      afterCommentary.some((r) => r.kind === "episode" && r.live && r.spinning && r.summary === "正在处理"),
      "waiting after commentary still shows live working indicator",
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

    // 1) Turn started, nothing yet -> single line `正在处理`, tail thinking row muted (turn: null)
    const step0 = build([runningTurn], [userMsg("u1", "t1", 1)]);
    assert.deepEqual(
      step0.map((r) => r.kind),
      ["item", "episode", "thinking"],
    );
    assert.ok(step0[1]?.kind === "episode" && step0[1].live && step0[1].spinning && step0[1].summary === "正在处理");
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
        step1[1].summary === "正在处理" &&
        step1[1].liveActivity?.preview[0]?.label === "先读 package.json" &&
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
    assert.ok(
      stepRead[1]?.kind === "episode" &&
        stepRead[1].summary === "正在处理" &&
        stepRead[1].liveActivity?.preview.map((p) => p.label).join(",") === "读取 package.json" &&
        stepRead[1].steps.length === 2,
    );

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
    assert.ok(
      stepWeb[1]?.kind === "episode" &&
        stepWeb[1].summary === "正在处理" &&
        stepWeb[1].liveActivity?.preview.map((p) => p.label).join("|") === "读取 package.json|搜索 nsh list" &&
        stepWeb[1].steps.length === 3,
    );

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
    assert.ok(
      stepMcp[1]?.kind === "episode" &&
        stepMcp[1].summary === "正在处理" &&
        stepMcp[1].liveActivity?.preview.at(-1)?.key === "cMcp",
    );

    // 4) Interactive exclusions while live: active delegation and completed image tool stay outside;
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
      ["u1", "episode:u1", "delegations:task:kDone", "episode:after:task:kDone", "cShot", "thinking"],
    );
    const preWithExcl = withExclusions[1]!;
    const waveWithExcl = withExclusions[2]!;
    const liveWithExcl = withExclusions[3]!;
    assert.ok(preWithExcl.kind === "episode" && !preWithExcl.live);
    assert.deepEqual(
      preWithExcl.steps.map((s) => s.key),
      ["cRead"],
    );
    assert.ok(waveWithExcl.kind === "delegations");
    assert.deepEqual(
      waveWithExcl.delegations.map((d) => d.task.id),
      ["kDone", "kRun"],
      "both completed and running delegations stay grouped in their chronological wave",
    );
    assert.ok(liveWithExcl.kind === "episode" && liveWithExcl.live);
    assert.deepEqual(
      liveWithExcl.steps.map((s) => s.key),
      ["cCmd"],
      "post-delegation steps stay below the wave while image tool stays below and pending dock approval does not duplicate",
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

    // 5) Two parallel active delegations while main turn is idle -> pre-work settles, both tasks group in one wave,
    //    and waiting frontier shows `等待 2 条委派回复` below.
    const idleTurn = turn("t1", 1, { status: "completed" });
    const activeTask2 = makeTask("kRun2", 5, { status: "running", completedAt: null, workMs: 0 });
    const waitingTwo = build([idleTurn], [userMsg("u1", "t1", 1), reasoning("th1", "t1", 2, "拆成两个任务")], {
      tasks: [activeTask, activeTask2],
    });
    assert.deepEqual(
      waitingTwo.map((r) => r.key),
      ["u1", "episode:u1", "delegations:task:kRun", "episode:after:task:kRun", "thinking"],
    );
    assert.ok(waitingTwo[1]?.kind === "episode" && !waitingTwo[1].live);
    assert.ok(waitingTwo[2]?.kind === "delegations");
    assert.deepEqual(
      waitingTwo[2].delegations.map((d) => d.task.id),
      ["kRun", "kRun2"],
    );
    assert.ok(
      waitingTwo[3]?.kind === "episode" &&
        waitingTwo[3].live &&
        waitingTwo[3].spinning &&
        waitingTwo[3].summary === "等待 2 条委派回复",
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

    assert.equal(
      settledFallbackSummary([
        toolCall("sub0", "t1", 2, { kind: "other", name: "spawn_agent", input: { prompt: "check" } }),
      ]).summary,
      "启动子 Agent",
    );
    assert.equal(
      settledFallbackSummary(
        [toolCall("sub1", "t1", 3, { kind: "other", name: "spawn_agent", input: { prompt: "check" } })],
        [makeTask("k1", 2)],
      ).summary,
      "启动子 Agent",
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
    // Delegation-only episode with zero work emits the delegation wave directly with no empty fold bar.
    const delegationOnly = build(
      [turn("t1", 1, { completedAt: null })],
      [userMsg("u1", "t1", 1), assistant("rFinal", "t1", 99, "完成。", "final")],
      { tasks: [makeTask("k1", 2)] },
    );
    assert.deepEqual(
      delegationOnly.map((r) => r.key),
      ["u1", "delegations:task:k1", "rFinal", "thinking"],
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
    assert.equal(ep.summary, "用时 4 秒");
    assert.equal(ep.checklistFailed, undefined);
  });

  test("settled episode with partial/skipped/failed checklist keeps concise summary and tracks checklistFailed", () => {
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
    assert.equal(ep.summary, "用时 4 秒");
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

  test("chronological timeline: delegations stay at dispatch position across live -> settled and keep pending request cards BELOW", () => {
    const runningTurn = turn("t1", 1, { status: "running", startedAt: 10_000, completedAt: null });
    const runningTask = makeTask("kRun", 3, {
      status: "running",
      createdAt: 12_000,
      startedAt: 12_000,
      completedAt: null,
      workMs: 0,
    });
    const pendingTask = makeTask("kPend", 4, {
      status: "pending_approval",
      createdAt: 12_500,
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

    // 1) Active turn with pre-work + parallel running & pending_approval delegations: pre-work settles in place,
    //    delegations group below it, and parent's live thinking frontier grows below the delegation wave.
    const whileParentThinking = build(
      [runningTurn],
      [userMsg("u1", "t1", 1), reasoning("th1", "t1", 2, "先派两个委派")],
      { tasks: [runningTask, pendingTask] },
    );
    assert.deepEqual(
      whileParentThinking.map((r) => r.key),
      ["u1", "episode:u1", "delegations:task:kRun", "episode:after:task:kRun", "thinking"],
    );
    const preWork = whileParentThinking[1]!;
    const wave = whileParentThinking[2]!;
    const thinkingEp = whileParentThinking[3]!;
    assert.ok(preWork.kind === "episode" && preWork.live === false && preWork.summary === "用时 2 秒");
    assert.ok(wave.kind === "delegations");
    assert.deepEqual(
      wave.delegations.map((d) => [d.task.id, d.task.status]),
      [
        ["kRun", "running"],
        ["kPend", "pending_approval"],
      ],
    );
    assert.ok(thinkingEp.kind === "episode" && thinkingEp.live === true && thinkingEp.summary === "正在处理");

    // 2) Direct foldEpisodes check with an inline pending request row:
    //    pre-work -> delegation wave -> post-delegation waiting frontier -> pending request card BELOW.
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
      ["u1", "episode:u1", "delegations:task:kRun", "episode:after:task:kRun", "req-inline"],
    );
    assert.ok(folded[2]?.kind === "delegations");
    assert.deepEqual(
      folded[2].delegations.map((d) => d.task.id),
      ["kRun"],
    );
    assert.ok(folded[3]?.kind === "episode" && folded[3].live === true && folded[3].summary === "等待委派回复");

    // 3) Once delegation finishes and wake turn runs tools then replies, each segment keeps its own duration
    //    without moving the delegation wave or double-counting its 13s execution time.
    const doneTurn1 = turn("t1", 1, { status: "completed", startedAt: 10_000, completedAt: 15_000 });
    const doneTurn2 = turn("t2", 2, {
      requestedBy: "system",
      status: "completed",
      startedAt: 25_000,
      completedAt: 29_000,
    });
    const doneTask = makeTask("kRun", 3, {
      status: "completed",
      createdAt: 12_000,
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
        reasoning("th2", "t2", 4.5, "核对委派结论"),
        assistant("rFinal", "t2", 5, "委派已完成并汇总。", "final"),
      ],
      { tasks: [doneTask] },
    );
    assert.deepEqual(
      settledRows.map((r) => r.key),
      ["u1", "episode:u1", "delegations:task:kRun", "episode:after:task:kRun", "rFinal", "thinking"],
    );
    const settledPre = settledRows[1]!;
    const settledWave = settledRows[2]!;
    const settledPost = settledRows[3]!;
    assert.ok(settledPre.kind === "episode" && settledPre.live === false && settledPre.summary === "用时 2 秒");
    assert.deepEqual(
      settledPre.steps.map((s) => s.key),
      ["th1"],
    );
    assert.ok(settledWave.kind === "delegations");
    assert.deepEqual(
      settledWave.delegations.map((d) => [d.key, d.task.id, d.followups]),
      [["task:kRun", "kRun", 0]],
    );
    assert.ok(settledPost.kind === "episode" && settledPost.live === false && settledPost.summary === "用时 4 秒");
    assert.deepEqual(
      settledPost.steps.map((s) => s.key),
      ["th2"],
    );
  });

  test("consecutive same-episode follow-ups merge in one wave, cross-episode follow-ups mark old wave superseded", () => {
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

    const wave1 = rows.find((r) => r.kind === "delegations" && r.key === "delegations:task:k1");
    const wave2 = rows.find((r) => r.kind === "delegations" && r.key === "delegations:followup:fu2");
    const ep1Post = rows.find((r) => r.kind === "episode" && r.episodeId === "after:task:k1");
    assert.ok(wave1?.kind === "delegations" && wave2?.kind === "delegations");
    assert.ok(
      ep1Post?.kind === "episode" && ep1Post.steps.some((s) => s.key === "fuFail"),
      "failed task_followup stays visible as a work step",
    );
    assert.deepEqual(
      wave1.delegations.map((d) => ({ key: d.key, id: d.task.id, followups: d.followups, superseded: d.superseded })),
      [{ key: "task:k1", id: "k1", followups: 2, superseded: true }],
      "consecutive same-episode follow-ups deduplicate into one wave entry counting only non-failed follow-ups, marked superseded by u2",
    );
    assert.deepEqual(
      wave2.delegations.map((d) => ({ key: d.key, id: d.task.id, followups: d.followups, superseded: d.superseded })),
      [{ key: "followup:fu2", id: "k1", followups: 1, superseded: undefined }],
      "follow-up-only episode still surfaces the task as its own chronological wave with its follow-up count",
    );
    // locateTask("task:k1") must jump ONLY to the creating wave in u1, not u2.
    assert.equal(rowContainsKey(wave1, "task:k1"), true);
    assert.equal(rowContainsKey(wave2, "task:k1"), false);
  });

  test(">3 delegation overflow prioritizes attention-needed and running tasks and respects ⌘F visibility", () => {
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

    // Settled episode with 4 tasks in one wave: failed task surfaces in top 3 and matches ⌘F while collapsed;
    // the 4th overflow task ("完成任务三") is hidden from ⌘F until that wave's groupId overflow is expanded.
    const rows = build([t1], [userMsg("u1", "t1", 1), assistant("r1", "t1", 10, "已汇总。", "final")], {
      tasks: [kDone1, kDone2, kDone3, kFail],
    });
    const wave = rows.find((r) => r.kind === "delegations");
    assert.ok(wave?.kind === "delegations");
    assert.deepEqual(findRows(rows, "失败审查任务"), [1]);
    assert.deepEqual(findRows(rows, "完成任务一"), [1]);
    assert.deepEqual(findRows(rows, "完成任务二"), [1]);
    assert.deepEqual(findRows(rows, "完成任务三"), []);
    assert.deepEqual(findRows(rows, "完成任务三", { isEpisodeDelegationsOpen: (id) => id === wave.groupId }), [1]);
  });

  test("active episode with failed intermediate tool calls omits failed badge from summary while retaining steps", () => {
    const t1 = turn("t1", 1, { startedAt: 10_000, completedAt: 20_000 });
    const runningTask = makeTask("k1", 5, {
      status: "running",
      createdAt: 18_000,
      startedAt: 18_000,
      completedAt: null,
      workMs: 0,
    });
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
    const preEp = rows.find((r) => r.kind === "episode" && r.episodeId === "u1");
    const liveEp = rows.find((r) => r.kind === "episode" && r.episodeId === "after:task:k1");
    assert.ok(preEp?.kind === "episode" && preEp.live === false);
    assert.deepEqual(preEp.outcomes, []);
    const failedSteps = preEp.steps.filter((s) => s.kind === "tool" && s.item.status === "failed");
    assert.equal(failedSteps.length, 2);
    assert.ok(liveEp?.kind === "episode" && liveEp.live === true && liveEp.spinning === true);
    assert.equal(liveEp.summary, "等待委派回复");
  });

  test("settled work segment omits failed tools from outcomes while preserving interrupted tool outcomes and keeping task statuses on the delegation wave", () => {
    const t1 = turn("t1", 1, { startedAt: 10_000, completedAt: 25_000 });
    const failedTask = makeTask("kFail", 4, {
      status: "failed",
      createdAt: 12_000,
      startedAt: 12_000,
      completedAt: 18_000,
      workMs: 6_000,
      error: "boom",
    });
    const deniedTask = makeTask("kDenied", 5, {
      status: "denied",
      createdAt: 12_500,
      startedAt: 12_500,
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
    const wave = rows.find((r) => r.kind === "delegations");
    assert.ok(ep?.kind === "episode" && ep.live === false);
    assert.equal(ep.summary, "用时 2 秒");
    assert.deepEqual(ep.outcomes, [{ status: "interrupted", n: 1 }]);
    const failedToolStep = ep.steps.find((s) => s.kind === "tool" && s.key === "cFail");
    assert.ok(failedToolStep?.kind === "tool" && failedToolStep.item.status === "failed");
    assert.ok(wave?.kind === "delegations");
    assert.deepEqual(
      wave.delegations.map((d) => [d.task.id, d.task.status]),
      [
        ["kFail", "failed"],
        ["kDenied", "denied"],
      ],
    );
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
    assert.equal(findEpisodeMatchKey(ep, "unique-tool-output-marker", { isEpisodeOpen: () => false }), null);

    const openVis = { isEpisodeOpen: () => true, isToolOpen: (id: string) => id === "c1" };
    // Matching checklist returns the checklist reveal key.
    assert.equal(findEpisodeMatchKey(ep, "数据库迁移", openVis), EPISODE_CHECKLIST_REVEAL_KEY);
    // Matching a collapsed/expanded tool output returns that step's exact key.
    assert.equal(findEpisodeMatchKey(ep, "unique-tool-output-marker", openVis), "c1");
    assert.equal(
      findEpisodeMatchKey(ep, "unique-tool-output-marker", { isEpisodeOpen: () => true, isToolOpen: () => false }),
      null,
    );
    // Delegations live on their own top-level `delegations` row, directly searchable via `findRows`.
    assert.deepEqual(findRows(rows, "审查嵌套滚动"), [2]);
    // Header-only match returns null (header stays visible outside scroll).
    assert.equal(findEpisodeMatchKey(ep, ep.summary, openVis), null);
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
    const wave1 = afterTruncatedFollowup.find((r) => r.kind === "delegations" && r.key === "delegations:task:k1");
    const wave2 = afterTruncatedFollowup.find(
      (r) => r.kind === "delegations" && r.key === "delegations:followup:fuLong",
    );
    const ep2 = afterTruncatedFollowup.find((r) => r.kind === "episode" && r.episodeId === "after:followup:fuLong");
    assert.ok(wave1?.kind === "delegations");
    assert.equal(wave1.delegations[0]?.superseded, true, "u1 stays settled and superseded after long follow-up");
    assert.ok(wave2?.kind === "delegations");
    assert.deepEqual(
      wave2.delegations.map((d) => [d.key, d.task.id, d.followups, d.superseded ?? false]),
      [["followup:fuLong", "k1", 1, false]],
      "u2 recovers taskId from completed task_followup JSON output and shows running delegation",
    );
    assert.ok(ep2?.kind === "episode" && ep2.live === true && ep2.summary === "等待委派回复");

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
    const wave2Running = whileToolRunning.find(
      (r) => r.kind === "delegations" && r.key === "delegations:followup:fuRunning",
    );
    const ep2Running = whileToolRunning.find((r) => r.kind === "episode" && r.episodeId === "after:followup:fuRunning");
    assert.ok(wave2Running?.kind === "delegations");
    assert.deepEqual(
      wave2Running.delegations.map((d) => [d.task.id, d.followups]),
      [["k1", 1]],
    );
    assert.ok(ep2Running?.kind === "episode" && ep2Running.live === true);

    // M2: flat fallback episode (interrupted turn without final reply) projects its task into a superseded
    // delegations row once u2 follows up k1, never emitting a standalone task card.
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
    assert.equal(
      flatWithFollowup.some((r) => r.kind === "task"),
      false,
    );
    const flatTaskWave = flatWithFollowup.find((r) => r.kind === "delegations" && r.key === "delegations:task:k1");
    assert.ok(
      flatTaskWave?.kind === "delegations" &&
        flatTaskWave.groupId === "task:k1" &&
        flatTaskWave.delegations[0]?.key === "task:k1" &&
        flatTaskWave.sources[0]?.ordinal === 2 &&
        flatTaskWave.delegations[0]?.superseded === true,
    );
    // Compact delegations row never exposes later-generation summary in ⌘F.
    assert.deepEqual(findRows(flatWithFollowup, "gen2-secret-summary"), []);
  });

  test("chronological timeline: immediate delegation -> wake-up thinking & tools grow BELOW completed delegation -> settles cleanly", () => {
    const t1 = turn("t1", 1, { status: "completed", startedAt: 10_000, completedAt: 13_000 });
    const k1Running = makeTask("k1", 2, {
      title: "Review Suco delegation",
      status: "running",
      createdAt: 11_000,
      startedAt: 11_000,
      completedAt: null,
      workMs: 0,
    });

    // Step 1: parent delegated immediately and wrote commentary after delegate_task, now waiting.
    const waitingRows = build(
      [t1],
      [userMsg("u1", "t1", 1), assistant("mAfter", "t1", 3, "已委派 Astra 做只读 review。", "commentary")],
      { tasks: [k1Running] },
    );
    assert.deepEqual(
      waitingRows.map((r) => r.key),
      ["u1", "delegations:task:k1", "mAfter", "episode:after:task:k1", "thinking"],
    );
    assert.ok(waitingRows[1]?.kind === "delegations");
    assert.ok(waitingRows[3]?.kind === "episode" && waitingRows[3].live && waitingRows[3].summary === "等待委派回复");

    // Step 2: delegation completes, parent wakes up (t2) and starts thinking + reading files BELOW the delegation wave!
    const k1Done = { ...k1Running, status: "completed" as const, completedAt: 102_000, workMs: 91_000 };
    const t2Live = turn("t2", 2, { requestedBy: "system", status: "running", startedAt: 102_000, completedAt: null });
    const liveReason: LiveItem = {
      threadId: "t1",
      turnId: "t2",
      itemId: "th2",
      kind: "reasoning",
      text: "核实 Astra 的每条审查意见",
      truncated: false,
    };
    const wakingRows = build(
      [t1, t2Live],
      [
        userMsg("u1", "t1", 1),
        assistant("mAfter", "t1", 3, "已委派 Astra 做只读 review。", "commentary"),
        userMsg("w1", "t2", 4, { origin: "system", taskId: "k1" }),
        toolCall("read1", "t2", 5, { kind: "other", name: "Read", input: { file_path: "delegation/tools.ts" } }),
      ],
      { tasks: [k1Done], live: [liveReason] },
    );
    assert.deepEqual(
      wakingRows.map((r) => r.key),
      ["u1", "delegations:task:k1", "mAfter", "episode:after:task:k1", "thinking"],
      "delegation wave stays ABOVE post-delegation commentary and live thinking/tools (never inverted)",
    );
    const wakingEp = wakingRows[3]!;
    assert.ok(wakingEp.kind === "episode" && wakingEp.live && wakingEp.spinning);
    assert.equal(wakingEp.summary, "正在处理");
    assert.equal(wakingEp.liveActivity?.preview.at(-1)?.label, "核实 Astra 的每条审查意见");

    // Step 3: parent finishes with final reply -> settles into `[delegations] -> [用时 xx >] -> [rFinal]`
    // with duration summing only active parent time: t1 post-wave [11s..13s] (2s) + t2 [102s..142s] (40s) = 42s!
    const t2Done = { ...t2Live, status: "completed" as const, completedAt: 142_000 };
    const settledRows = build(
      [t1, t2Done],
      [
        userMsg("u1", "t1", 1),
        assistant("mAfter", "t1", 3, "已委派 Astra 做只读 review。", "commentary"),
        userMsg("w1", "t2", 4, { origin: "system", taskId: "k1" }),
        toolCall("read1", "t2", 5, { kind: "other", name: "Read", input: { file_path: "delegation/tools.ts" } }),
        reasoning("th2", "t2", 6, "核实 Astra 的每条审查意见"),
        assistant("rFinal", "t2", 7, "我已核实 Astra 的审查意见。", "final"),
      ],
      { tasks: [k1Done] },
    );
    assert.deepEqual(
      settledRows.map((r) => r.key),
      ["u1", "delegations:task:k1", "episode:after:task:k1", "rFinal", "thinking"],
    );
    const settledPost = settledRows[2]!;
    assert.ok(settledPost.kind === "episode" && !settledPost.live);
    assert.equal(settledPost.summary, "用时 42 秒", "excludes the 89s idle wait while Astra ran");
    assert.deepEqual(
      settledPost.steps.map((s) => s.key),
      ["mAfter", "read1", "th2"],
    );
  });

  test("chronological timeline: mid-work delegation appends downward with stable keys, supports parallel main work and multi-wave follow-ups", () => {
    const t1Live = turn("t1", 1, { status: "running", startedAt: 10_000, completedAt: null });

    // Phase 0: pre-work before delegation
    const phase0 = build(
      [t1Live],
      [
        userMsg("u1", "t1", 1),
        toolCall("c1", "t1", 2, { kind: "file_change", changes: [{ path: "a.ts", change: "modify" }] }),
      ],
    );
    assert.deepEqual(
      phase0.map((r) => r.key),
      ["u1", "episode:u1", "thinking"],
    );

    // Phase 1: mid-work dispatches k1 and main agent immediately continues running c2 in parallel!
    const k1Run = makeTask("k1", 3, {
      title: "Review a.ts",
      status: "running",
      createdAt: 25_000,
      startedAt: 25_000,
      completedAt: null,
      workMs: 0,
    });
    const phase1 = build(
      [t1Live],
      [
        userMsg("u1", "t1", 1),
        toolCall("c1", "t1", 2, { kind: "file_change", changes: [{ path: "a.ts", change: "modify" }] }),
        toolCall(
          "c2",
          "t1",
          4,
          { kind: "command", command: "pnpm test", cwd: null },
          { status: "running", output: null },
        ),
      ],
      { tasks: [k1Run] },
    );
    assert.deepEqual(
      phase1.map((r) => r.key),
      ["u1", "episode:u1", "delegations:task:k1", "episode:after:task:k1", "thinking"],
      "pre-work keeps key episode:u1 in place while delegation and parallel main work append below",
    );
    const p1Pre = phase1[1]!;
    const p1Post = phase1[3]!;
    assert.ok(p1Pre.kind === "episode" && !p1Pre.live && p1Pre.summary === "用时 15 秒");
    assert.ok(
      p1Post.kind === "episode" &&
        p1Post.live &&
        p1Post.spinning &&
        p1Post.summary === "正在处理" &&
        p1Post.liveActivity?.preview[0]?.label === "运行命令",
    );

    // Phase 2: parallel k2 joins wave 1 -> wave key and post-wave episode key stay completely stable!
    const k2Run = makeTask("k2", 3.5, {
      title: "Check docs",
      status: "running",
      createdAt: 26_000,
      startedAt: 26_000,
      completedAt: null,
      workMs: 0,
    });
    const phase2 = build(
      [t1Live],
      [
        userMsg("u1", "t1", 1),
        toolCall("c1", "t1", 2, { kind: "file_change", changes: [{ path: "a.ts", change: "modify" }] }),
        toolCall(
          "c2",
          "t1",
          4,
          { kind: "command", command: "pnpm test", cwd: null },
          { status: "running", output: null },
        ),
      ],
      { tasks: [k1Run, k2Run] },
    );
    assert.deepEqual(
      phase2.map((r) => r.key),
      ["u1", "episode:u1", "delegations:task:k1", "episode:after:task:k1", "thinking"],
    );
    assert.ok(phase2[2]?.kind === "delegations");
    assert.deepEqual(
      phase2[2].delegations.map((d) => d.task.id),
      ["k1", "k2"],
    );

    // Phase 3: same-episode interleaved follow-up (Work0 -> Wave1(k1) -> Work1 -> Wave2(followup k1) -> Work2 -> rFinal)
    const t1Done = { ...t1Live, status: "completed" as const, completedAt: 35_000 };
    const t2Done = turn("t2", 2, { requestedBy: "system", startedAt: 80_000, completedAt: 95_000 });
    const t3Done = turn("t3", 3, { requestedBy: "system", startedAt: 140_000, completedAt: 160_000 });
    const k1Gen2Done = makeTask("k1", 3, {
      title: "Review a.ts",
      generation: 2,
      status: "completed",
      createdAt: 25_000,
      startedAt: 92_000,
      completedAt: 140_000,
      workMs: 100_000,
    });
    const multiWave = build(
      [t1Done, t2Done, t3Done],
      [
        userMsg("u1", "t1", 1),
        toolCall("c1", "t1", 2, { kind: "file_change", changes: [{ path: "a.ts", change: "modify" }] }),
        toolCall("c2", "t1", 4, { kind: "command", command: "pnpm test", cwd: null }),
        userMsg("w1", "t2", 5, { origin: "system", taskId: "k1" }),
        toolCall("c3", "t2", 6, { kind: "other", name: "Read", input: { file_path: "a.ts" } }),
        toolCall(
          "fu1",
          "t2",
          7,
          { kind: "mcp", server: "suco", tool: "task_followup", input: { taskId: "k1", message: "讨论第 2 条" } },
          { createdAt: 92_000 },
        ),
        userMsg("w2", "t3", 8, { origin: "system", taskId: "k1" }),
        toolCall("c4", "t3", 9, { kind: "file_change", changes: [{ path: "a.ts", change: "modify" }] }),
        assistant("rFinal", "t3", 10, "双方达成一致并已修复。", "final"),
      ],
      { tasks: [k1Gen2Done] },
    );
    assert.deepEqual(
      multiWave.map((r) => r.key),
      [
        "u1",
        "episode:u1",
        "delegations:task:k1",
        "episode:after:task:k1",
        "delegations:followup:fu1",
        "episode:after:followup:fu1",
        "rFinal",
        "thinking",
      ],
    );
    const mwWork0 = multiWave[1]!;
    const mwWave1 = multiWave[2]!;
    const mwWork1 = multiWave[3]!;
    const mwWave2 = multiWave[4]!;
    const mwWork2 = multiWave[5]!;
    assert.ok(mwWork0.kind === "episode" && mwWork0.summary === "用时 15 秒"); // t1 [10s..25s]
    assert.ok(mwWave1.kind === "delegations" && mwWave1.delegations[0]?.superseded === true);
    assert.equal(mwWave1.delegations[0]?.followups, 0);
    // Work1: t1 parallel [25s..35s] (10s) + t2 before fu1 [80s..92s] (12s) = 22s!
    assert.ok(mwWork1.kind === "episode" && mwWork1.summary === "用时 22 秒");
    assert.ok(mwWave2.kind === "delegations" && mwWave2.delegations[0]?.superseded === undefined);
    assert.equal(mwWave2.delegations[0]?.followups, 1);
    // Work2: t3 [140s..160s] = 20s!
    assert.ok(mwWork2.kind === "episode" && mwWork2.summary === "用时 20 秒");
    // locateTask("task:k1") jumps ONLY to creating Wave 1!
    assert.equal(rowContainsKey(mwWave1, "task:k1"), true);
    assert.equal(rowContainsKey(mwWave2, "task:k1"), false);
  });

  test("chronological timeline: still-running pre-delegation tool stays live without spawning a duplicate empty trailing spinner", () => {
    const t1Live = turn("t1", 1, { status: "running", startedAt: 10_000, completedAt: null });
    const k1Run = makeTask("k1", 3, {
      status: "running",
      createdAt: 12_000,
      startedAt: 12_000,
      completedAt: null,
      workMs: 0,
    });
    const rows = build(
      [t1Live],
      [
        userMsg("u1", "t1", 1),
        toolCall(
          "cRunning",
          "t1",
          2,
          { kind: "command", command: "pnpm build", cwd: null },
          { status: "running", output: null },
        ),
      ],
      { tasks: [k1Run] },
    );
    assert.deepEqual(
      rows.map((r) => r.key),
      ["u1", "episode:u1", "delegations:task:k1", "thinking"],
    );
    const ep0 = rows[1]!;
    assert.ok(
      ep0.kind === "episode" &&
        ep0.live &&
        ep0.spinning &&
        ep0.summary === "正在处理" &&
        ep0.liveActivity?.preview[0]?.label === "运行命令",
    );
  });

  test("review M1: settled delegation_approval never splits parallel delegation wave or shifts post-wave keys, and retains denied/repeated approvals", () => {
    const t1 = turn("t1", 1, { status: "running", startedAt: 10_000, completedAt: null });
    const k1Pending = makeTask("k1", 2, {
      status: "pending_approval",
      createdAt: 11_000,
      startedAt: null,
      completedAt: null,
      workMs: 0,
    });
    const k2Run = makeTask("k2", 4, {
      status: "running",
      createdAt: 12_000,
      startedAt: 12_000,
      completedAt: null,
      workMs: 0,
    });
    const pendingReq = makeDelegationApproval("req-del-1", 3, "pending", null);
    const beforeApproval = build(
      [t1],
      [userMsg("u1", "t1", 1), toolCall("c1", "t1", 5, { kind: "command", command: "ls", cwd: null })],
      { tasks: [k1Pending, k2Run], requests: [pendingReq], pending: [pendingReq] },
    );
    assert.deepEqual(
      beforeApproval.map((r) => r.key),
      ["u1", "delegations:task:k1", "episode:after:task:k1", "thinking"],
    );
    const beforeEp = beforeApproval[2]!;
    assert.ok(
      beforeEp.kind === "episode" && beforeEp.live && beforeEp.spinning && beforeEp.summary === "等待委派回复",
      "turnId:null delegation approval keeps sibling running delegation in waiting state even with completed tool",
    );
    assert.equal(beforeApproval.find((r) => r.kind === "thinking")?.turn, null);

    // Same approval + running sibling delegation with ZERO post-wave tools also shows waiting bar and no thinking.
    const beforeApprovalNoTools = build([t1], [userMsg("u1", "t1", 1)], {
      tasks: [k1Pending, k2Run],
      requests: [pendingReq],
      pending: [pendingReq],
    });
    const noToolEp = beforeApprovalNoTools.find((r) => r.kind === "episode");
    assert.ok(
      noToolEp?.kind === "episode" && noToolEp.live && noToolEp.spinning && noToolEp.summary === "等待委派回复",
      "turnId:null delegation approval keeps sibling running delegation waiting without post-wave tools",
    );
    assert.equal(beforeApprovalNoTools.find((r) => r.kind === "thinking")?.turn, null);

    // Approve K1: settled delegation_approval at ordinal 3 must NOT split [K1, K2] or change episode:after:task:k1!
    const approvedReq = makeDelegationApproval("req-del-1", 3, "answered", { kind: "approve", scope: "once" });
    const k1Run = { ...k1Pending, status: "running" as const, startedAt: 11_500 };
    const afterApproval = build(
      [t1],
      [userMsg("u1", "t1", 1), toolCall("c1", "t1", 5, { kind: "command", command: "ls", cwd: null })],
      { tasks: [k1Run, k2Run], requests: [approvedReq], pending: [] },
    );
    assert.deepEqual(
      afterApproval.map((r) => r.key),
      ["u1", "delegations:task:k1", "episode:after:task:k1", "thinking"],
    );
    assert.ok(afterApproval[1]?.kind === "delegations");
    assert.deepEqual(
      afterApproval[1].delegations.map((d) => d.task.id),
      ["k1", "k2"],
    );
    assert.ok(afterApproval[2]?.kind === "episode");
    assert.deepEqual(
      afterApproval[2].steps.map((s) => s.key),
      ["req-del-1", "c1"],
      "settled approval record is preserved inside the post-wave expanded steps without splitting the wave",
    );

    // Denied approval with zero post-wave work steps retains its settled card on the delegation wave itself.
    const tDone = turn("t1", 1, { status: "completed", startedAt: 10_000, completedAt: 15_000 });
    const deniedReq = makeDelegationApproval("req-del-deny", 3, "answered", { kind: "deny", message: null });
    const k1Denied = { ...k1Pending, status: "denied" as const, completedAt: 11_500 };
    const deniedNoPostWork = build(
      [tDone],
      [userMsg("u1", "t1", 1), assistant("rFinal", "t1", 6, "委派已被拒绝。", "final")],
      { tasks: [k1Denied], requests: [deniedReq] },
    );
    assert.deepEqual(
      deniedNoPostWork.map((r) => r.key),
      ["u1", "delegations:task:k1", "rFinal", "thinking"],
    );
    assert.ok(deniedNoPostWork[1]?.kind === "delegations");
    assert.deepEqual(
      deniedNoPostWork[1].approvals?.map((a) => a.id),
      ["req-del-deny"],
    );
  });

  test("review M3: loadOlder preserves delegation wave and post-wave keys/expansion state, and multiple partial episodes never duplicate active:k1", () => {
    const t1 = turn("t1", 1, { startedAt: 10_000, completedAt: 30_000 });
    const tasks = [
      makeTask("k1", 3, { number: 1, title: "子任务一", status: "completed", createdAt: 15_000 }),
      makeTask("k2", 4, { number: 2, title: "子任务二", status: "completed", createdAt: 15_100 }),
      makeTask("k3", 5, { number: 3, title: "子任务三", status: "completed", createdAt: 15_200 }),
      makeTask("k4", 6, { number: 4, title: "隐藏子任务四", status: "completed", createdAt: 15_300 }),
    ];
    const page1State = fromHistory({
      sequence: 1,
      threadId: "t1",
      turns: [t1],
      items: [
        reasoning("th0", "t1", 2, "前置思考"),
        toolCall("cAfter", "t1", 7, { kind: "other", name: "Read", input: { file_path: "after.ts" } }),
        assistant("r1", "t1", 8, "完成。", "final"),
      ],
      requests: [],
      hasMore: true,
    });
    const page1Rows = buildRows(
      { state: page1State, entries: orderedEntries(page1State), tasks, pending: [], clearPending: false, queue: [] },
      [],
    );
    const fullState = fromHistory({
      sequence: 1,
      threadId: "t1",
      turns: [t1],
      items: [
        userMsg("u1", "t1", 1),
        reasoning("th0", "t1", 2, "前置思考"),
        toolCall("cAfter", "t1", 7, { kind: "other", name: "Read", input: { file_path: "after.ts" } }),
        assistant("r1", "t1", 8, "完成。", "final"),
      ],
      requests: [],
      hasMore: false,
    });
    const fullRows = buildRows(
      { state: fullState, entries: orderedEntries(fullState), tasks, pending: [], clearPending: false, queue: [] },
      [],
    );
    const waveBefore = page1Rows.find((r) => r.kind === "delegations");
    const waveAfter = fullRows.find((r) => r.kind === "delegations");
    const postBefore = page1Rows.find((r) => r.kind === "episode" && r.steps.some((s) => s.key === "cAfter"));
    const postAfter = fullRows.find((r) => r.kind === "episode" && r.steps.some((s) => s.key === "cAfter"));
    assert.ok(waveBefore?.kind === "delegations" && waveAfter?.kind === "delegations");
    assert.ok(postBefore?.kind === "episode" && postAfter?.kind === "episode");
    assert.equal(waveBefore.key, waveAfter.key);
    assert.equal(waveBefore.groupId, waveAfter.groupId);
    assert.equal(postBefore.key, postAfter.key);
    assert.equal(postBefore.episodeId, postAfter.episodeId);
    // Overflow & post-work expansion states captured before loadOlder still match in ⌘F after loadOlder!
    const savedVis = {
      isEpisodeDelegationsOpen: (id: string) => id === waveBefore.groupId,
      isEpisodeOpen: (id: string) => id === postBefore.episodeId,
    };
    assert.equal(findRows(fullRows, "隐藏子任务四", savedVis).length, 1);
    assert.equal(findRows(fullRows, "after.ts", savedVis).length, 1);

    // Two distinct partial wake episodes on a `hasMore: true` page must claim an unloaded active task at most once.
    const t2 = turn("t2", 2, { requestedBy: "system", startedAt: 20_000, completedAt: 22_000 });
    const t3 = turn("t3", 3, { requestedBy: "system", startedAt: 30_000, completedAt: 32_000 });
    const unloadedActive = makeTask("kUnloaded", 2, {
      waveId: "uOld",
      status: "running",
      createdAt: 11_000,
      startedAt: 11_000,
      completedAt: null,
      workMs: 0,
    });
    const otherTask = makeTask("kOther", 1, { waveId: "uOther", status: "completed", completedAt: 18_000 });
    const twoPartialsState = fromHistory({
      sequence: 1,
      threadId: "t1",
      turns: [t2, t3],
      items: [
        userMsg("wA", "t2", 10, { origin: "system", taskId: "kOther" }),
        assistant("mA", "t2", 11, "等其他任务", "commentary"),
        userMsg("wB", "t3", 12, { origin: "system", taskId: "kUnloaded" }),
        assistant("mB", "t3", 13, "继续等", "commentary"),
      ],
      requests: [],
      hasMore: true,
    });
    const twoPartialsRows = buildRows(
      {
        state: twoPartialsState,
        entries: orderedEntries(twoPartialsState),
        tasks: [otherTask, unloadedActive],
        pending: [],
        clearPending: false,
        queue: [],
      },
      [],
    );
    const activeWaves = twoPartialsRows.filter(
      (r) => r.kind === "delegations" && r.delegations.some((d) => d.task.id === "kUnloaded"),
    );
    assert.equal(activeWaves.length, 1, "unloaded active task is claimed at most once across partial episodes");
    assert.equal(
      activeWaves[0]?.kind === "delegations" && activeWaves[0].delegations[0]?.superseded,
      undefined,
      "active fallback delegation is not falsely superseded",
    );
  });

  test("a checklist after computer activity and the next wake turn have independent row keys and expansion state", () => {
    const rows = build(
      [
        turn("t1", 1, {
          checklist: { explanation: null, steps: [{ title: "验收", status: "completed" }], updatedAt: 12_000 },
        }),
        turn("t2", 2, { requestedBy: "system" }),
      ],
      [
        userMsg("u1", "t1", 1),
        toolCall("c1", "t1", 3, { kind: "mcp", server: "cua_repl", tool: "js", input: {} }),
        userMsg("w1", "t2", 4, { origin: "system", taskId: "k1" }),
        toolCall("c2", "t2", 5, { kind: "command", command: "ls", cwd: null }),
        assistant("reply", "t2", 6, "完成", "final"),
      ],
      { tasks: [makeTask("k1", 2, { status: "completed", completedAt: 15_000 })] },
    );
    const episodes = rows.filter((r) => r.kind === "episode");
    assert.equal(episodes.length, 2);
    assert.ok(episodes[0]?.checklists?.length && episodes[1]?.innerKeys.includes("c2"));
    assert.notEqual(episodes[0]?.episodeId, episodes[1]?.episodeId);
    assert.equal(new Set(rows.map((r) => r.key)).size, rows.length);
  });

  test("review M4: silent wake turn contributes to existing post-wave work duration and never misplaces its checklist before the delegation", () => {
    // 4a: t1 (10s..30s) delegates at 15s and runs c2 until 30s; t2 (95s..105s) only runs silent task_status + rFinal.
    const t1 = turn("t1", 1, { startedAt: 10_000, completedAt: 30_000 });
    const t2 = turn("t2", 2, { requestedBy: "system", startedAt: 95_000, completedAt: 105_000 });
    const k1 = makeTask("k1", 2, {
      status: "completed",
      createdAt: 15_000,
      startedAt: 15_000,
      completedAt: 95_000,
      workMs: 80_000,
    });
    const rowsTiming = build(
      [t1, t2],
      [
        userMsg("u1", "t1", 1),
        toolCall("c2", "t1", 3, { kind: "command", command: "pnpm check", cwd: null }),
        userMsg("w1", "t2", 4, { origin: "system", taskId: "k1" }),
        toolCall("ts1", "t2", 5, { kind: "mcp", server: "suco", tool: "task_status", input: { taskId: "k1" } }),
        assistant("rFinal", "t2", 6, "已完成。", "final"),
      ],
      { tasks: [k1] },
    );
    const postEp = rowsTiming.find((r) => r.kind === "episode" && r.episodeId === "after:task:k1");
    assert.ok(postEp?.kind === "episode" && !postEp.live);
    assert.equal(postEp.summary, "用时 25 秒", "15s parallel t1 work + 10s wake turn t2 work = 25s (zero wait gap)");

    // 4b: t1 has pre-work only; t2 has a failed checklist + silent task_status + rFinal -> checklist stays AFTER k1!
    const t1Pre = turn("t1", 1, { startedAt: 10_000, completedAt: 16_000 });
    const t2Checklist = turn("t2", 2, {
      requestedBy: "system",
      startedAt: 95_000,
      completedAt: 105_000,
      checklist: {
        explanation: null,
        steps: [
          { title: "汇总结果", status: "completed" },
          { title: "验证回滚", status: "failed" },
        ],
        updatedAt: 104_000,
      },
    });
    const rowsChecklist = build(
      [t1Pre, t2Checklist],
      [
        userMsg("u1", "t1", 1),
        toolCall("c1", "t1", 1.5, { kind: "command", command: "ls", cwd: null }),
        userMsg("w1", "t2", 4, { origin: "system", taskId: "k1" }),
        toolCall("ts1", "t2", 5, { kind: "mcp", server: "suco", tool: "task_status", input: { taskId: "k1" } }),
        assistant("rFinal", "t2", 6, "已汇总。", "final"),
      ],
      { tasks: [k1] },
    );
    assert.deepEqual(
      rowsChecklist.map((r) => r.key),
      ["u1", "episode:u1", "delegations:task:k1", "episode:checklist-slot:t2", "rFinal", "thinking"],
    );
    const preWork = rowsChecklist[1]!;
    const postChecklist = rowsChecklist[3]!;
    assert.ok(preWork.kind === "episode" && preWork.checklists === undefined && preWork.checklistFailed === undefined);
    assert.ok(
      postChecklist.kind === "episode" &&
        postChecklist.checklists?.length === 1 &&
        postChecklist.checklistFailed === 1 &&
        postChecklist.summary === "用时 10 秒",
      "wake turn checklist stays after the delegation wave with wake turn duration",
    );
  });

  test("review M5: pending tool approval is consumed once globally and never hides a genuinely running post-wave tool or trailing wait", () => {
    const t1 = turn("t1", 1, { status: "running", startedAt: 10_000, completedAt: null });
    const cmdA: Extract<Item, { kind: "tool_call" }>["tool"] = { kind: "command", command: "rm -rf /tmp/a", cwd: null };
    const cmdB: Extract<Item, { kind: "tool_call" }>["tool"] = { kind: "command", command: "pnpm test", cwd: null };
    const approvalA: RuntimeRequestRecord = {
      runtimeInstanceId: null,
      pendingVersion: 1,
      id: "req-a",
      threadId: "t1",
      turnId: "t1",
      ordinal: 2.5,
      request: { kind: "tool_approval", tool: cmdA, reason: null, allowForSession: false },
      status: "pending",
      answer: null,
      createdAt: 11_000,
      closedAt: null,
    };
    const k1Run = makeTask("k1", 3, {
      status: "running",
      createdAt: 12_000,
      startedAt: 12_000,
      completedAt: null,
      workMs: 0,
    });

    // 5a: cmdA waits on approval before k1, while cmdB genuinely runs after k1.
    const withB = build(
      [t1],
      [
        userMsg("u1", "t1", 1),
        toolCall("cA", "t1", 2, cmdA, { status: "running", output: null }),
        toolCall("cB", "t1", 4, cmdB, { status: "running", output: null }),
      ],
      { tasks: [k1Run], requests: [approvalA], pending: [approvalA] },
    );
    const epPre = withB.find((r) => r.kind === "episode" && r.episodeId === "u1");
    const epPost = withB.find((r) => r.kind === "episode" && r.episodeId === "after:task:k1");
    assert.ok(epPre?.kind === "episode" && epPre.liveActivity?.runningCount === 0 && epPre.spinning === false);
    assert.ok(
      epPost?.kind === "episode" &&
        epPost.liveActivity?.runningCount === 1 &&
        epPost.spinning === true &&
        epPost.summary === "正在处理" &&
        epPost.liveActivity?.preview[0]?.label === "运行命令",
      "post-wave running command B is not falsely suppressed by command A's pending approval",
    );

    // 5b: when cmdB hasn't started yet, paused cmdA must NOT suppress the trailing waiting-delegation frontier!
    const withoutB = build(
      [t1],
      [userMsg("u1", "t1", 1), toolCall("cA", "t1", 2, cmdA, { status: "running", output: null })],
      { tasks: [k1Run], requests: [approvalA], pending: [approvalA] },
    );
    const trailingWait = withoutB.find((r) => r.kind === "episode" && r.episodeId === "after:task:k1");
    assert.ok(
      trailingWait?.kind === "episode" &&
        trailingWait.live === true &&
        trailingWait.spinning === true &&
        trailingWait.summary === "等待委派回复",
    );
  });

  test("review M6: flat fallback preserves follow-up delegation waves (including inside tools batches) and supersedes earlier occurrences", () => {
    // 6a: cross-episode follow-up whose parent turn fails while gen 2 is running must NOT drop the active delegation row!
    const t1 = turn("t1", 1, { startedAt: 10_000, completedAt: 12_000 });
    const t2 = turn("t2", 2, { requestedBy: "system", startedAt: 22_000, completedAt: 24_000 });
    const t3Failed = turn("t3", 3, {
      status: "failed",
      error: "network blip",
      startedAt: 40_000,
      completedAt: 42_000,
    });
    const k1RunningGen2 = makeTask("k1", 2, {
      generation: 2,
      status: "running",
      startedAt: 41_000,
      completedAt: null,
      workMs: 10_000,
    });
    const crossFailed = build(
      [t1, t2, t3Failed],
      [
        userMsg("u1", "t1", 1),
        userMsg("w1", "t2", 3, { origin: "system", taskId: "k1" }),
        assistant("r1", "t2", 4, "第一轮完成。"),
        userMsg("u2", "t3", 5),
        toolCall("fuFailTurn", "t3", 6, {
          kind: "mcp",
          server: "suco",
          tool: "task_followup",
          input: { taskId: "k1", message: "补测" },
        }),
      ],
      { tasks: [k1RunningGen2] },
    );
    const u1Wave = crossFailed.find((r) => r.kind === "delegations" && r.key === "delegations:task:k1");
    const u2Wave = crossFailed.find((r) => r.kind === "delegations" && r.key === "delegations:followup:fuFailTurn");
    assert.ok(u1Wave?.kind === "delegations" && u1Wave.delegations[0]?.superseded === true);
    assert.ok(
      u2Wave?.kind === "delegations" && u2Wave.delegations[0]?.superseded === undefined,
      "u2 keeps its active gen-2 delegation wave visible even when parent turn failed",
    );

    // 6b: same-episode K1 -> C1 -> FU1 -> C2 -> FU2 -> failed turn -> successful wake (R1-1 flat fallback)
    // splits tools around followups and marks K1 and FU1 superseded while FU2 shows current gen!
    const t1Err = turn("t1", 1, { status: "failed", error: "err", startedAt: 10_000, completedAt: 20_000 });
    const t2Wake = turn("t2", 2, { requestedBy: "system", startedAt: 30_000, completedAt: 35_000 });
    const k1Gen3 = makeTask("k1", 2, {
      generation: 3,
      status: "completed",
      summary: "gen3-unique-summary",
      completedAt: 30_000,
      workMs: 15_000,
    });
    const multiFlat = build(
      [t1Err, t2Wake],
      [
        userMsg("u1", "t1", 1),
        toolCall("c1", "t1", 3, { kind: "command", command: "ls", cwd: null }),
        toolCall("fu1", "t1", 4, {
          kind: "mcp",
          server: "suco",
          tool: "task_followup",
          input: { taskId: "k1", message: "一" },
        }),
        toolCall("c2", "t1", 5, { kind: "command", command: "pwd", cwd: null }),
        toolCall("fu2", "t1", 6, {
          kind: "mcp",
          server: "suco",
          tool: "task_followup",
          input: { taskId: "k1", message: "二" },
        }),
        userMsg("w2", "t2", 7, { origin: "system", taskId: "k1" }),
        assistant("rFinal", "t2", 8, "完成。", "final"),
      ],
      { tasks: [k1Gen3] },
    );
    assert.equal(
      multiFlat.some((r) => r.kind === "task"),
      false,
    );
    const flatTask = multiFlat.find((r) => r.kind === "delegations" && r.key === "delegations:task:k1");
    const flatFu1 = multiFlat.find((r) => r.kind === "delegations" && r.key === "delegations:followup:fu1");
    const flatFu2 = multiFlat.find((r) => r.kind === "delegations" && r.key === "delegations:followup:fu2");
    assert.ok(
      flatTask?.kind === "delegations" &&
        flatTask.delegations[0]?.key === "task:k1" &&
        flatTask.sources[0]?.ordinal === 2 &&
        flatTask.delegations[0]?.superseded === true,
    );
    assert.ok(flatFu1?.kind === "delegations" && flatFu1.delegations[0]?.superseded === true);
    assert.ok(flatFu2?.kind === "delegations" && flatFu2.delegations[0]?.superseded === undefined);
    // Compact delegations rows never leak gen3-unique-summary to ⌘F.
    assert.deepEqual(findRows(multiFlat, "gen3-unique-summary"), []);
  });

  test("review M7: steered-out episode with delegations stays segmented (never flips to flat) when its delegation finishes while shared turn runs steer", () => {
    const t1Running = turn("t1", 1, { status: "running", startedAt: 10_000, completedAt: null });
    const k1Done = makeTask("k1", 3, {
      status: "completed",
      createdAt: 15_000,
      startedAt: 15_000,
      completedAt: 25_000,
      workMs: 10_000,
    });

    // Case A: pre-work + commentary + delegation + post-work -> steer while shared turn still runs
    const steeredWithWork = build(
      [t1Running],
      [
        userMsg("u1", "t1", 1, { createdAt: 10_000 }),
        assistant("m1", "t1", 2, "先派审查。", "commentary"),
        toolCall("c1", "t1", 4, { kind: "command", command: "ls", cwd: null }),
        userMsg("u2", "t1", 5, { steered: true, createdAt: 35_000 }),
        toolCall("c2", "t1", 6, { kind: "command", command: "pwd", cwd: null }, { status: "running", output: null }),
      ],
      { tasks: [k1Done] },
    );
    assert.equal(
      steeredWithWork.some((r) => r.kind === "task"),
      false,
      "steered-out delegated episode keeps its delegation wave",
    );
    assert.ok(steeredWithWork.some((r) => r.kind === "delegations" && r.key === "delegations:task:k1"));
    const postPreSteer = steeredWithWork.find((r) => r.kind === "episode" && r.episodeId === "after:task:k1");
    assert.ok(
      postPreSteer?.kind === "episode" && !postPreSteer.live && postPreSteer.summary === "用时 20 秒",
      "uses endOverride.at (35s - 15s = 20s) while shared turn is still running",
    );

    // Case B: delegation-only before steer stays as compact `delegations` row
    const steeredDelegationOnly = build(
      [t1Running],
      [
        userMsg("u1", "t1", 1, { createdAt: 10_000 }),
        userMsg("u2", "t1", 5, { steered: true, createdAt: 35_000 }),
        toolCall("c2", "t1", 6, { kind: "command", command: "pwd", cwd: null }, { status: "running", output: null }),
      ],
      { tasks: [k1Done] },
    );
    assert.equal(
      steeredDelegationOnly.some((r) => r.kind === "task"),
      false,
    );
    assert.ok(steeredDelegationOnly.some((r) => r.kind === "delegations" && r.key === "delegations:task:k1"));
  });

  test("review M8: truncated long task_followup with taskId past cutoff never re-activates older settled episodes (gen 2 or gen 3)", () => {
    const t1 = turn("t1", 1, { startedAt: 10_000, completedAt: 12_000 });
    const t2 = turn("t2", 2, { requestedBy: "system", startedAt: 20_000, completedAt: 22_000 });
    const t3 = turn("t3", 3, { startedAt: 30_000, completedAt: 32_000 });
    const t4 = turn("t4", 4, { requestedBy: "system", startedAt: 40_000, completedAt: 42_000 });
    const t5Running = turn("t5", 5, { status: "running", startedAt: 50_000, completedAt: null });

    const k1Gen3Running = makeTask("k1", 2, {
      generation: 3,
      status: "running",
      startedAt: 51_000,
      completedAt: null,
      workMs: 20_000,
    });
    const truncatedNoId = { truncated: true, preview: `{"message":"${"z".repeat(200)}` };
    const gen2Output = JSON.stringify({ taskId: "k1", childThreadId: "child-k1", status: "running", generation: 2 });

    const rows = build(
      [t1, t2, t3, t4, t5Running],
      [
        userMsg("u1", "t1", 1),
        userMsg("w1", "t2", 3, { origin: "system", taskId: "k1" }),
        assistant("r1", "t2", 4, "第一轮完成。"),
        userMsg("u2", "t3", 5),
        toolCall(
          "fuGen2",
          "t3",
          6,
          { kind: "mcp", server: "suco", tool: "task_followup", input: { taskId: "k1", message: "第二轮" } },
          { status: "completed", output: gen2Output },
        ),
        userMsg("w2", "t4", 7, { origin: "system", taskId: "k1" }),
        assistant("r2", "t4", 8, "第二轮完成。"),
        userMsg("u3", "t5", 9),
        toolCall(
          "fuGen3",
          "t5",
          10,
          { kind: "mcp", server: "suco", tool: "task_followup", input: truncatedNoId },
          { status: "running", output: null },
        ),
      ],
      { tasks: [k1Gen3Running] },
    );

    const liveEpisodes = rows.filter((r) => r.kind === "episode" && r.live);
    assert.equal(liveEpisodes.length, 1, "only u3 is live; neither u1 nor u2 re-enters waiting state");
    assert.equal(liveEpisodes[0]?.kind === "episode" && liveEpisodes[0].episodeId, "u3");
  });

  test("R2-M1: pure structured blocks assistant_message (text: '') survives ItemContent.parse -> conversationRows -> liveShape -> foldEpisodes -> rowText", () => {
    const parsedContent = ItemContent.parse({
      kind: "assistant_message",
      text: "",
      blocks: [
        {
          type: "suco.ui",
          version: 1,
          payload: {
            version: 1,
            title: "Release Dashboard",
            root: {
              type: "card",
              title: "Canary Summary",
              children: [{ type: "metric", label: "Throughput", value: "120 req/s" }],
            },
          },
          fallbackText: "Throughput 120 req/s",
        },
      ],
    });
    assert.equal(parsedContent.kind, "assistant_message");
    assert.equal(parsedContent.text, "");
    assert.equal(parsedContent.blocks?.length, 1);

    const t1 = turn("t1", 1, { status: "completed", startedAt: 10_000, completedAt: 15_000 });
    const blockReply: Item = {
      id: "reply-blocks-only",
      threadId: "t1",
      turnId: "t1",
      ordinal: 3,
      createdAt: 15_000,
      updatedAt: 15_000,
      ...parsedContent,
    };
    const state = fromHistory({
      sequence: 1,
      threadId: "t1",
      turns: [t1],
      items: [
        userMsg("u1", "t1", 1),
        toolCall("c1", "t1", 2, { kind: "command", command: "pnpm check", cwd: null }),
        blockReply,
      ],
      requests: [],
      hasMore: false,
    });

    // 1) liveShape treats a recorded pure-blocks assistant_message as recorded (shows=false, NOT live-only).
    const liveGhost: LiveItem = {
      threadId: "t1",
      turnId: "t1",
      itemId: "reply-blocks-only",
      kind: "assistant_message",
      text: "stale-live",
      truncated: false,
    };
    assert.equal(liveShape(state, [liveGhost]), "assistant_message:reply-blocks-only:t1:false:|");

    // 2) conversationRows preserves the recorded pure-blocks item instead of skipping or substituting live text.
    const rawRows = conversationRows(state, [liveGhost]);
    const rawReply = rawRows.find((r) => r.key === "reply-blocks-only");
    assert.ok(rawReply?.kind === "item" && rawReply.item.kind === "assistant_message");
    assert.equal(rawReply.item.blocks?.length, 1);

    // 3) foldEpisodes settles cleanly with the pure-blocks reply OUTSIDE the episode fold as the final reply!
    const folded = foldEpisodes(groupTools(attachEnds(rawRows)), state, [], []);
    assert.deepEqual(
      folded.map((r) => r.key),
      ["u1", "episode:u1", "reply-blocks-only"],
    );
    const ep = folded[1]!;
    const finalRow = folded[2]!;
    assert.ok(ep.kind === "episode" && ep.live === false);
    assert.ok(finalRow.kind === "item" && finalRow.item.kind === "assistant_message");

    // Only the visible legacy summary is searchable. The original card stays available as source.
    assert.deepEqual(finalRow.item.blocks, parsedContent.blocks);
    assert.equal(rowText(finalRow), "Throughput 120 req/s");
    assert.deepEqual(findRows(folded, "Release Dashboard"), []);
    assert.deepEqual(findRows(folded, "Canary Summary"), []);
    assert.deepEqual(findRows(folded, "Throughput"), [2]);
  });

  test("multi-turn delegation preserves delivered Turn 1 reply (phased and unphased), deduplicates embedded images, and keeps flat fallback clean", () => {
    const imgRef: ArtifactRef = {
      environmentId: "env",
      artifactId: "art-v17",
      revisionId: "rev-v17",
      manifestId: "manifest-v17",
      entryPath: "v17.png",
      artifactKind: "image",
      kind: "artifact_revision",
      title: "v17.png",
      mime: "image/png",
      size: 1200,
      blobDigest: "a".repeat(64),
    };
    const t1 = turn("t1", 1, { startedAt: 10_000, completedAt: 40_000 });
    const t2 = turn("t2", 2, { requestedBy: "system", startedAt: 130_000, completedAt: 154_000 });
    const doneTask = makeTask("k6", 3, {
      status: "completed",
      createdAt: 28_000,
      startedAt: 30_000,
      completedAt: 130_000,
      workMs: 100_000,
    });
    const t1Reply: Item = {
      id: "r1",
      threadId: "t1",
      turnId: "t1",
      ordinal: 4,
      createdAt: 35_000,
      updatedAt: 40_000,
      kind: "assistant_message",
      text: "V17 五段完整回复",
      resources: [imgRef],
      embeddedAssets: [0],
      // Unphased (Antigravity/Grok style) at end of completed Turn 1
    };
    const toolWithImg: Item = {
      id: "c1",
      threadId: "t1",
      turnId: "t1",
      ordinal: 2,
      createdAt: 12_000,
      updatedAt: 18_000,
      kind: "tool_call",
      tool: { kind: "command", command: "node shot.mjs", cwd: null },
      status: "completed",
      output: "ok",
      resources: [imgRef],
    };

    // Settled multi-turn episode: Turn 1's reply MUST stay visible outside folds with its own TurnEnd,
    // its embedded image deduplicates against pre-work tool thumbnails, and Turn 2's fold times only Turn 2.
    const settled = build(
      [t1, t2],
      [
        userMsg("u1", "t1", 1),
        toolWithImg,
        t1Reply,
        userMsg("w6", "t2", 5, { origin: "system", taskId: "k6" }),
        toolCall("ts6", "t2", 6, { kind: "mcp", server: "suco", tool: "task_status", input: { taskId: "k6" } }),
        toolCall("c2", "t2", 7, { kind: "command", command: "pnpm check", cwd: null }),
        assistant("r2", "t2", 8, "V17 独立审查已通过。", "final"),
      ],
      { tasks: [doneTask] },
    );
    assert.deepEqual(
      settled.map((r) => r.key),
      ["u1", "episode:u1", "delegations:task:k6", "r1", "episode:after:visible:r1", "r2", "thinking"],
    );
    const ep1 = settled[1]!;
    const r1Row = settled[3]!;
    const ep2 = settled[4]!;
    assert.ok(ep1.kind === "episode" && ep1.images.length === 0, "embedded image in Turn 1 visible reply deduplicates");
    assert.ok(r1Row.kind === "item" && r1Row.commentary !== true && r1Row.end?.id === "t1");
    assert.ok(ep2.kind === "episode" && ep2.live === false && ep2.summary === "用时 24 秒");

    // Flat fallback (Turn 2 has no final reply) also preserves Turn 1's delivered reply without demoting to commentary.
    const flatFallback = build(
      [t1, t2],
      [
        userMsg("u1", "t1", 1),
        toolCall("c1", "t1", 2, { kind: "command", command: "ls", cwd: null }),
        assistant("r1-final", "t1", 4, "第一轮明确 final 回复", "final"),
        userMsg("w6", "t2", 5, { origin: "system", taskId: "k6" }),
        toolCall("c2", "t2", 7, { kind: "command", command: "pnpm check", cwd: null }),
      ],
      { tasks: [doneTask] },
    );
    const flatR1 = flatFallback.find((r) => r.key === "r1-final");
    assert.ok(flatR1?.kind === "item" && flatR1.commentary !== true && flatR1.end?.id === "t1");
  });

  test("mid-turn auto-compaction splits work chunks cleanly, avoids header hijack, and keeps PostTurn final reply + TurnEnd intact", () => {
    const running = turn("t1", 1, { status: "running", startedAt: 10_000, completedAt: null });

    // 1) Mid-turn compaction running after reads: reads settle into their own chunk, compaction stands alone, NO extra "正在处理".
    const duringCompact = build(
      [running],
      [userMsg("u1", "t1", 1), readHtmlTool("c1", 2), compactionStepItem("cmp1", 3, "running")],
    );
    assert.deepEqual(
      duringCompact.map((r) => r.key),
      ["u1", "episode:u1", "cmp1", "thinking"],
    );
    assert.ok(
      duringCompact[1]!.kind === "episode" &&
        duringCompact[1]!.live === false &&
        duringCompact[1]!.summary === "读取文件",
    );
    assert.ok(duringCompact[3]!.kind === "thinking" && duringCompact[3]!.turn === null);

    // 2) Stale running compaction superseded by later read: degrades to neutral "上下文压缩" & ⌘F matches it, next chunk spins.
    const superseded = build(
      [running],
      [userMsg("u1", "t1", 1), readHtmlTool("c1", 2), compactionStepItem("cmp1", 3, "running"), readHtmlTool("c2", 4)],
    );
    assert.deepEqual(
      superseded.map((r) => r.key),
      ["u1", "episode:u1", "cmp1", "episode:after:visible:cmp1", "thinking"],
    );
    const supCmp = superseded[2]!;
    assert.ok(supCmp.kind === "item" && supCmp.compactionSuperseded === true);
    assert.deepEqual(findRows(superseded, "上下文压缩"), [2]);
    assert.deepEqual(findRows(superseded, "正在压缩上下文"), []);
    assert.ok(
      superseded[3]!.kind === "episode" && superseded[3]!.spinning === true && superseded[3]!.summary === "正在处理",
    );

    // 3) Settled mid-turn compaction keeps both chunks cleanly separated and falls back conservatively to action summaries.
    const done = turn("t1", 1, { startedAt: 10_000, completedAt: 50_000 });
    const settledMid = build(
      [done],
      [
        userMsg("u1", "t1", 1),
        readHtmlTool("c1", 2),
        compactionStepItem("cmp1", 3, "completed"),
        readHtmlTool("c2", 4),
        assistant("r1", "t1", 5, "已完成", "final"),
      ],
    );
    assert.deepEqual(
      settledMid.map((r) => r.key),
      ["u1", "episode:u1", "cmp1", "episode:after:visible:cmp1", "r1", "thinking"],
    );
    assert.ok(settledMid[1]!.kind === "episode" && settledMid[1]!.summary === "读取文件");
    assert.ok(settledMid[3]!.kind === "episode" && settledMid[3]!.summary === "读取文件");

    // 4) PostTurn compaction after final reply: running -> completed (before turnEnd) -> settled keep identical keys,
    //    ZERO "正在处理" flash, formal reply stays formal with TurnEnd attached on normal completion.
    const postRunning = build(
      [running],
      [
        userMsg("u1", "t1", 1),
        readHtmlTool("c1", 2),
        assistant("rf", "t1", 3, "最终答案", "final"),
        compactionStepItem("cmpPost", 4, "running"),
      ],
    );
    const postDoneBeforeTurnEnd = build(
      [running],
      [
        userMsg("u1", "t1", 1),
        readHtmlTool("c1", 2),
        assistant("rf", "t1", 3, "最终答案", "final"),
        compactionStepItem("cmpPost", 4, "completed"),
      ],
    );
    const postSettled = build(
      [done],
      [
        userMsg("u1", "t1", 1),
        readHtmlTool("c1", 2),
        assistant("rf", "t1", 3, "最终答案", "final"),
        compactionStepItem("cmpPost", 4, "completed"),
      ],
    );
    for (const rows of [postRunning, postDoneBeforeTurnEnd, postSettled]) {
      assert.deepEqual(
        rows.map((r) => r.key),
        ["u1", "episode:u1", "rf", "cmpPost", "thinking"],
      );
      assert.ok(rows[4]!.kind === "thinking" && rows[4]!.turn === null);
    }
    const postFinalRow = postSettled[2]!;
    assert.ok(postFinalRow.kind === "item" && postFinalRow.commentary !== true && postFinalRow.end?.id === "t1");
    assert.ok(postSettled[1]!.kind === "episode" && postSettled[1]!.summary === "读取文件");

    // 5) Abnormal PostTurn compaction failure leaves TurnEnd explicit at bottom without attaching across failed compaction.
    const failedTurn = turn("t1", 1, {
      status: "failed",
      error: "compaction failed",
      startedAt: 10_000,
      completedAt: 50_000,
    });
    const postFailed = build(
      [failedTurn],
      [
        userMsg("u1", "t1", 1),
        readHtmlTool("c1", 2),
        assistant("rf", "t1", 3, "最终答案", "final"),
        compactionStepItem("cmpPost", 4, "failed"),
      ],
    );
    assert.deepEqual(
      postFailed.map((r) => r.key),
      ["u1", "episode:u1", "rf", "cmpPost", "end:t1", "thinking"],
    );
    assert.ok(postFailed[2]!.kind === "item" && postFailed[2]!.end === undefined && postFailed[2]!.commentary !== true);

    // 6) Manual /compact completed before turnEnd never flashes a working row or thinking indicator.
    const manualCompactDone = build(
      [running],
      [userMsg("u1", "t1", 1, { text: "/compact" }), compactionStepItem("cmpMan", 2, "completed")],
    );
    assert.deepEqual(
      manualCompactDone.map((r) => r.key),
      ["u1", "cmpMan", "thinking"],
    );
    assert.ok(manualCompactDone[2]!.kind === "thinking" && manualCompactDone[2]!.turn === null);

    // 7) Unphased progress message at the tail of a still-running turn keeps a live working indicator after it.
    const unphasedRunning = build(
      [running],
      [userMsg("u1", "t1", 1), readHtmlTool("c1", 2), assistant("mTail", "t1", 3, "准备继续分析")],
    );
    assert.deepEqual(
      unphasedRunning.map((r) => r.key),
      ["u1", "episode:u1", "mTail", "episode:after:message:mTail", "thinking"],
    );
    assert.ok(
      unphasedRunning[3]!.kind === "episode" &&
        unphasedRunning[3]!.spinning === true &&
        unphasedRunning[3]!.summary === "正在处理",
    );
  });

  test("review M1 + S1: silent task_status never leaks Turn 1 checklist or corrupts Turn 2 duration, and segmented PostTurn compaction avoids inflating work duration", () => {
    const checklist1 = {
      steps: [{ title: "T1 核查", status: "completed" as const }],
      explanation: null,
      updatedAt: 15_000,
    };
    const checklist2 = {
      steps: [{ title: "T2 复核", status: "completed" as const }],
      explanation: null,
      updatedAt: 45_000,
    };
    const t1 = turn("t1", 1, { startedAt: 10_000, completedAt: 20_000, checklist: checklist1 });
    const t2 = turn("t2", 2, { requestedBy: "system", startedAt: 50_000, completedAt: 80_000 });
    const k1 = makeTask("k1", 3, {
      status: "completed",
      createdAt: 13_000,
      startedAt: 13_000,
      completedAt: 50_000,
      workMs: 37_000,
    });

    // 1) Turn 1 checklist + delegation + clean task_status + formal reply + Turn 2 work.
    const withSilentStatus = build(
      [t1, t2],
      [
        userMsg("u1", "t1", 1),
        toolCall("c1", "t1", 2, { kind: "command", command: "ls", cwd: null }),
        toolCall("ts1", "t1", 3.5, { kind: "mcp", server: "suco", tool: "task_status", input: { taskId: "k1" } }),
        assistant("r1", "t1", 4, "Turn 1 正式回复", "final"),
        userMsg("w1", "t2", 5, { origin: "system", taskId: "k1" }),
        toolCall("c2", "t2", 6, { kind: "command", command: "pnpm check", cwd: null }),
        assistant("r2", "t2", 7, "Turn 2 正式回复", "final"),
      ],
      { tasks: [k1] },
    );
    const ep1 = withSilentStatus.find((r) => r.kind === "episode" && r.episodeId === "u1");
    const ep2 = withSilentStatus.find((r) => r.kind === "episode" && r.episodeId === "after:visible:r1");
    assert.ok(ep1?.kind === "episode" && ep1.summary === "用时 3 秒" && ep1.checklists?.length === 1);
    assert.ok(ep2?.kind === "episode" && ep2.summary === "用时 30 秒" && (ep2.checklists?.length ?? 0) === 0);

    // 2) Three-turn delegation where Turn 2 has only wake + checklist + formal reply (no work steps), followed by Turn 3 work.
    const t2Mid = turn("t2", 2, {
      requestedBy: "system",
      startedAt: 50_000,
      completedAt: 54_000,
      checklist: checklist2,
    });
    const t3 = turn("t3", 3, { requestedBy: "system", startedAt: 90_000, completedAt: 100_000 });
    const k2 = makeTask("k2", 6, {
      status: "completed",
      createdAt: 54_000,
      startedAt: 54_000,
      completedAt: 90_000,
      workMs: 36_000,
    });
    const threeTurns = build(
      [t1, t2Mid, t3],
      [
        userMsg("u1", "t1", 1),
        toolCall("c1", "t1", 2, { kind: "command", command: "ls", cwd: null }),
        userMsg("w1", "t2", 4, { origin: "system", taskId: "k1" }),
        assistant("r2", "t2", 5, "Turn 2 回复", "final"),
        userMsg("w2", "t3", 7, { origin: "system", taskId: "k2" }),
        toolCall("c3", "t3", 8, { kind: "command", command: "pnpm test", cwd: null }),
        assistant("r3", "t3", 9, "Turn 3 回复", "final"),
      ],
      { tasks: [k1, k2] },
    );
    const t2ChecklistIdx = threeTurns.findIndex((r) => r.kind === "episode" && r.episodeId === "checklist-slot:t2");
    const r2Idx = threeTurns.findIndex((r) => r.key === "r2");
    const ep3 = threeTurns.find((r) => r.kind === "episode" && r.episodeId === "after:task:k2");
    assert.equal(threeTurns.filter((r) => r.kind === "episode" && (r.checklists?.length ?? 0) > 0).length, 2);
    assert.equal(t2ChecklistIdx + 1, r2Idx, "Turn 2 slot checklist sits directly before Turn 2 reply");
    assert.ok(ep3?.kind === "episode" && ep3.summary === "用时 10 秒" && (ep3.checklists?.length ?? 0) === 0);

    // 3) S1: Segmented Turn 2 ending with PostTurn compaction falls back to action summary (never counts compaction time),
    //    while Turn 1's earlier clean work duration stays intact.
    const t2PostCompact = turn("t2", 2, { requestedBy: "system", startedAt: 60_000, completedAt: 90_000 });
    const segPostCompact = build(
      [t1, t2PostCompact],
      [
        userMsg("u1", "t1", 1),
        toolCall("c1", "t1", 2, { kind: "command", command: "ls", cwd: null }),
        assistant("r1", "t1", 4, "Turn 1 回复", "final"),
        userMsg("w1", "t2", 5, { origin: "system", taskId: "k1" }),
        toolCall("c2", "t2", 6, { kind: "command", command: "pnpm check", cwd: null }),
        assistant("r2", "t2", 7, "Turn 2 回复", "final"),
        {
          id: "cmpT2",
          threadId: "t1",
          turnId: "t2",
          ordinal: 8,
          createdAt: 64_000,
          updatedAt: 90_000,
          kind: "context_compaction",
          status: "completed",
        },
      ],
      { tasks: [k1] },
    );
    const segEp1 = segPostCompact.find((r) => r.kind === "episode" && r.episodeId === "u1");
    const segEp2 = segPostCompact.find((r) => r.kind === "episode" && r.episodeId === "after:visible:r1");
    assert.ok(segEp1?.kind === "episode" && segEp1.summary === "用时 3 秒");
    assert.ok(segEp2?.kind === "episode" && segEp2.summary === "运行命令");

    // 4) Intermediate Turn 2 with checklist + formal reply + PostTurn compaction before Turn 3:
    //    checklist still anchors right before r2 (never after cmp2), omits PostTurn compaction time, and appears once.
    const t2MidCompact = turn("t2", 2, {
      requestedBy: "system",
      startedAt: 50_000,
      completedAt: 85_000,
      checklist: checklist2,
    });
    const midCompact = build(
      [t1, t2MidCompact, t3],
      [
        userMsg("u1", "t1", 1),
        toolCall("c1", "t1", 2, { kind: "command", command: "ls", cwd: null }),
        userMsg("w1", "t2", 4, { origin: "system", taskId: "k1" }),
        assistant("r2", "t2", 5, "Turn 2 回复", "final"),
        {
          id: "cmpT2Mid",
          threadId: "t1",
          turnId: "t2",
          ordinal: 5.5,
          createdAt: 54_000,
          updatedAt: 85_000,
          kind: "context_compaction",
          status: "completed",
        },
        userMsg("w2", "t3", 7, { origin: "system", taskId: "k2" }),
        toolCall("c3", "t3", 8, { kind: "command", command: "pnpm test", cwd: null }),
        assistant("r3", "t3", 9, "Turn 3 回复", "final"),
      ],
      { tasks: [k1, k2] },
    );
    const t2MidChecklistIdx = midCompact.findIndex((r) => r.kind === "episode" && r.episodeId === "checklist-slot:t2");
    const t2MidRow = midCompact[t2MidChecklistIdx];
    const r2MidIdx = midCompact.findIndex((r) => r.key === "r2");
    const cmpMidIdx = midCompact.findIndex((r) => r.key === "cmpT2Mid");
    const ep3Mid = midCompact.find((r) => r.kind === "episode" && r.episodeId === "after:task:k2");
    assert.equal(midCompact.filter((r) => r.kind === "episode" && r.episodeId === "checklist-slot:t2").length, 1);
    assert.equal(midCompact.filter((r) => r.kind === "episode" && (r.checklists?.length ?? 0) > 0).length, 2);
    assert.equal(t2MidChecklistIdx + 1, r2MidIdx);
    assert.ok(r2MidIdx < cmpMidIdx);
    assert.ok(t2MidRow?.kind === "episode" && !t2MidRow.summary.startsWith("用时"));
    assert.ok(ep3Mid?.kind === "episode" && ep3Mid.summary === "用时 10 秒" && (ep3Mid.checklists?.length ?? 0) === 0);
  });

  test("review M2: undone turn with PostTurn compaction preserves its standalone TurnEnd across active delegation and subsequent wake turns", () => {
    const t1Undone = turn("t1", 1, { startedAt: 10_000, completedAt: 30_000, undoneAt: 35_000 });
    const t2Done = turn("t2", 2, { requestedBy: "system", startedAt: 60_000, completedAt: 70_000 });
    const runningTask = makeTask("k1", 3, { status: "running", startedAt: 20_000, completedAt: null, workMs: 0 });
    const doneTask = makeTask("k1", 3, { status: "completed", startedAt: 20_000, completedAt: 60_000, workMs: 40_000 });

    for (const phase of ["final", undefined] as const) {
      // 1) Running delegation after undone Turn 1 + PostTurn compaction -> standalone end:t1 appears once.
      const whileWaiting = build(
        [t1Undone],
        [
          userMsg("u1", "t1", 1),
          toolCall("c1", "t1", 2, { kind: "command", command: "ls", cwd: null }),
          assistant("r1", "t1", 4, "第一轮回答", phase),
          compactionStepItem("cmp1", 5, "completed"),
        ],
        { tasks: [runningTask] },
      );
      assert.equal(
        whileWaiting.filter((r) => r.kind === "turnEnd" && r.turn.id === "t1" && r.turn.undoneAt === 35_000).length,
        1,
      );

      // 2) After Turn 2 completes in the same delegation wave -> standalone end:t1 still appears once after cmp1.
      const afterWake = build(
        [t1Undone, t2Done],
        [
          userMsg("u1", "t1", 1),
          toolCall("c1", "t1", 2, { kind: "command", command: "ls", cwd: null }),
          assistant("r1", "t1", 4, "第一轮回答", phase),
          compactionStepItem("cmp1", 5, "completed"),
          userMsg("w1", "t2", 6, { origin: "system", taskId: "k1" }),
          toolCall("c2", "t2", 7, { kind: "command", command: "pnpm check", cwd: null }),
          assistant("r2", "t2", 8, "第二轮回答", "final"),
        ],
        { tasks: [doneTask] },
      );
      const endMatches = afterWake.filter((r) => r.kind === "turnEnd" && r.turn.id === "t1");
      assert.equal(endMatches.length, 1);
      assert.ok(afterWake.findIndex((r) => r.key === "cmp1") < afterWake.findIndex((r) => r.key === "end:t1"));
    }
  });

  test("review M3: active PostTurn compaction consistently holds focus over delegation waiting regardless of preceding completed tools", () => {
    const running = turn("t1", 1, { status: "running", startedAt: 10_000, completedAt: null });
    const done = turn("t1", 1, { status: "completed", startedAt: 10_000, completedAt: 40_000 });
    const runningTask = makeTask("k1", 2, { status: "running", startedAt: 12_000, completedAt: null, workMs: 0 });

    const runStages = (withCompletedTool: boolean) => {
      const midItems = withCompletedTool ? [readHtmlTool("cRead", 3)] : [];
      const compacting = build(
        [running],
        [
          userMsg("u1", "t1", 1),
          ...midItems,
          assistant("rf", "t1", 4, "已回答", "final"),
          compactionStepItem("cmp", 5, "running"),
        ],
        { tasks: [runningTask] },
      );
      const compactedBeforeEnd = build(
        [running],
        [
          userMsg("u1", "t1", 1),
          ...midItems,
          assistant("rf", "t1", 4, "已回答", "final"),
          compactionStepItem("cmp", 5, "completed"),
        ],
        { tasks: [runningTask] },
      );
      const afterTurnEnd = build(
        [done],
        [
          userMsg("u1", "t1", 1),
          ...midItems,
          assistant("rf", "t1", 4, "已回答", "final"),
          compactionStepItem("cmp", 5, "completed"),
        ],
        { tasks: [runningTask] },
      );
      return { compacting, compactedBeforeEnd, afterTurnEnd };
    };

    for (const withCompletedTool of [false, true]) {
      const { compacting, compactedBeforeEnd, afterTurnEnd } = runStages(withCompletedTool);
      // While compaction is running: ZERO spinning episode rows (compaction holds focus cleanly), thinking is null.
      assert.equal(
        compacting.some((r) => r.kind === "episode" && r.spinning),
        false,
        `withCompletedTool=${withCompletedTool}: no spinning delegation wait beside active compaction`,
      );
      assert.equal(compacting.find((r) => r.kind === "thinking")?.turn, null);

      // Once compaction completes (before and after turnEnd): delegation waiting resumes consistently!
      for (const rows of [compactedBeforeEnd, afterTurnEnd]) {
        const waitingEp = rows.find((r) => r.kind === "episode" && r.spinning);
        assert.ok(
          waitingEp?.kind === "episode" && waitingEp.summary === "等待委派回复",
          `withCompletedTool=${withCompletedTool}: delegation waiting resumes after compaction finishes`,
        );
        assert.equal(rows.find((r) => r.kind === "thinking")?.turn, null);
      }
    }
  });

  test("review S3: paginated history starting at a guest header marks partialStart until older page loads", () => {
    const guestTurn = turn("tGuest", 5, {
      startedAt: 10_000,
      completedAt: 50_000,
      guest: {
        model: ASTRA,
        invitedBy: "user",
        inviter: null,
        fromTurnId: null,
        chain: 0,
        requestId: null,
        asOf: 0,
      },
    });
    const partialState = fromHistory({
      sequence: 1,
      threadId: "t1",
      turns: [guestTurn],
      items: [
        toolCall("cLate", "tGuest", 12, { kind: "command", command: "pnpm check", cwd: null }),
        assistant("rGuest", "tGuest", 13, "访客回复", "final"),
      ],
      requests: [],
      hasMore: true,
    });
    const partialRows = buildRows(
      {
        state: partialState,
        entries: orderedEntries(partialState),
        tasks: [],
        pending: [],
        clearPending: false,
        queue: [],
      },
      [],
    );
    const partialEp = partialRows.find((r) => r.kind === "episode");
    assert.ok(partialEp?.kind === "episode" && partialEp.summary === "运行命令");

    const fullState = fromHistory({
      sequence: 2,
      threadId: "t1",
      turns: [guestTurn],
      items: [
        userMsg("uGuest", "tGuest", 11),
        toolCall("cLate", "tGuest", 12, { kind: "command", command: "pnpm check", cwd: null }),
        assistant("rGuest", "tGuest", 13, "访客回复", "final"),
      ],
      requests: [],
      hasMore: false,
    });
    const fullRows = buildRows(
      {
        state: fullState,
        entries: orderedEntries(fullState),
        tasks: [],
        pending: [],
        clearPending: false,
        queue: [],
      },
      [],
    );
    const fullEp = fullRows.find((r) => r.kind === "episode");
    assert.ok(fullEp?.kind === "episode" && fullEp.summary === "用时 40 秒");
  });

  test("review R2 M1: silent task_status AFTER visible computer activity or formal reply never leaks Turn 1 checklist into Turn 2", () => {
    const checklist1 = {
      steps: [{ title: "T1 步骤", status: "completed" as const }],
      explanation: null,
      updatedAt: 18_000,
    };
    const t1 = turn("t1", 1, { startedAt: 10_000, completedAt: 20_000, checklist: checklist1 });
    const t2 = turn("t2", 2, { requestedBy: "system", startedAt: 50_000, completedAt: 65_000 });
    const k1 = makeTask("k1", 2, {
      status: "completed",
      createdAt: 12_000,
      startedAt: 12_000,
      completedAt: 50_000,
      workMs: 38_000,
    });

    // 1) Computer activity -> silent task_status -> Turn 1 ends -> Turn 2 wake + tool + reply.
    const afterActivity = build(
      [t1, t2],
      [
        userMsg("u1", "t1", 1),
        toolCall("cua1", "t1", 3, { kind: "mcp", server: "cua_repl", tool: "js", input: {} }),
        toolCall("ts1", "t1", 3.5, { kind: "mcp", server: "suco", tool: "task_status", input: { taskId: "k1" } }),
        userMsg("w1", "t2", 4, { origin: "system", taskId: "k1" }),
        toolCall("c2", "t2", 5, {
          kind: "command",
          command: "cat a.ts",
          cwd: null,
          actions: [{ type: "read", name: "a.ts", path: "a.ts" }],
        }),
        assistant("r2", "t2", 6, "Turn 2 完成", "final"),
      ],
      { tasks: [k1] },
    );
    const t1ActSlot = afterActivity.find((r) => r.kind === "episode" && r.episodeId === "checklist-slot:t1");
    const t2ActEp = afterActivity.find((r) => r.kind === "episode" && r.innerKeys.includes("c2"));
    assert.ok(t1ActSlot?.kind === "episode" && t1ActSlot.checklists?.length === 1);
    assert.ok(
      t2ActEp?.kind === "episode" && t2ActEp.summary === "用时 15 秒" && (t2ActEp.checklists?.length ?? 0) === 0,
    );

    // 2) Formal reply -> silent task_status -> Turn 1 ends -> Turn 2 wake + tool + reply.
    const afterReply = build(
      [t1, t2],
      [
        userMsg("u1", "t1", 1),
        assistant("r1", "t1", 3, "Turn 1 回复", "final"),
        toolCall("ts1", "t1", 3.5, { kind: "mcp", server: "suco", tool: "task_status", input: { taskId: "k1" } }),
        userMsg("w1", "t2", 4, { origin: "system", taskId: "k1" }),
        toolCall("c2", "t2", 5, {
          kind: "command",
          command: "cat a.ts",
          cwd: null,
          actions: [{ type: "read", name: "a.ts", path: "a.ts" }],
        }),
        assistant("r2", "t2", 6, "Turn 2 完成", "final"),
      ],
      { tasks: [k1] },
    );
    const t1ReplySlotIdx = afterReply.findIndex((r) => r.kind === "episode" && r.episodeId === "checklist-slot:t1");
    const r1Idx = afterReply.findIndex((r) => r.key === "r1");
    const t2ReplyEp = afterReply.find((r) => r.kind === "episode" && r.innerKeys.includes("c2"));
    assert.equal(t1ReplySlotIdx + 1, r1Idx);
    assert.ok(
      t2ReplyEp?.kind === "episode" && t2ReplyEp.summary === "用时 15 秒" && (t2ReplyEp.checklists?.length ?? 0) === 0,
    );
  });

  test("review R2 M3 + N3: paginated guest episode stays settled and never adopts an unrelated unloaded delegation", () => {
    const guestChecklist = {
      steps: [{ title: "核对结论", status: "completed" as const }],
      explanation: null,
      updatedAt: 45_000,
    };
    const guestTurn = turn("tGuest", 5, {
      startedAt: 10_000,
      completedAt: 50_000,
      freshContext: true,
      checklist: guestChecklist,
      guest: {
        model: ASTRA,
        invitedBy: "user",
        inviter: null,
        fromTurnId: null,
        chain: 0,
        requestId: null,
        asOf: 0,
      },
    });
    const oldUnloadedTask = makeTask("kOld", 1, {
      waveId: "uOld",
      status: "running",
      createdAt: 1_000,
      startedAt: 1_000,
      completedAt: null,
      workMs: 0,
    });
    const partialState = fromHistory({
      sequence: 1,
      threadId: "t1",
      turns: [guestTurn],
      items: [
        toolCall("cLate", "tGuest", 12, { kind: "command", command: "pnpm check", cwd: null }),
        assistant("rGuest", "tGuest", 13, "访客回复", "final"),
      ],
      requests: [],
      hasMore: true,
    });
    const rows = buildRows(
      {
        state: partialState,
        entries: orderedEntries(partialState),
        tasks: [oldUnloadedTask],
        pending: [],
        clearPending: false,
        queue: [],
      },
      [],
    );
    const guestEp = rows.find((r) => r.kind === "episode" && r.episodeId === "guest:tGuest");
    assert.ok(
      guestEp?.kind === "episode" &&
        !guestEp.live &&
        guestEp.summary === "运行命令" &&
        guestEp.checklists?.length === 1,
      "guest episode stays settled, keeps its checklist, and avoids partial duration even with top-of-page divider",
    );
    assert.equal(
      rows.some((r) => r.kind === "delegations" && r.delegations.some((d) => d.task.id === "kOld")),
      false,
      "guest episode must not adopt unrelated unloaded delegation",
    );
    assert.equal(
      rows.some((r) => r.kind === "waiting"),
      true,
      "unrelated unloaded running delegation remains visible via thread-level waiting fallback",
    );
  });

  test("review R2 S1 + S2 + S3: undone commentary retains TurnEnd, invalid wave bound guards PostTurn duration, and streaming commentary keeps delegation wait", () => {
    // S1: Undone turn ending with adjacent commentary keeps its undone TurnEnd both while delegation runs and after settle.
    const t1Undone = turn("t1", 1, { startedAt: 10_000, completedAt: 20_000, undoneAt: 25_000 });
    const t2Done = turn("t2", 2, { requestedBy: "system", startedAt: 50_000, completedAt: 60_000 });
    const runningTask = makeTask("k1", 3, { status: "running", startedAt: 15_000, completedAt: null, workMs: 0 });
    const doneTask = makeTask("k1", 3, { status: "completed", startedAt: 15_000, completedAt: 50_000, workMs: 35_000 });

    const liveUndoneCommentary = build(
      [t1Undone],
      [
        userMsg("u1", "t1", 1),
        toolCall("c1", "t1", 2, { kind: "command", command: "ls", cwd: null }),
        assistant("cm1", "t1", 4, "先说明进展", "commentary"),
      ],
      { tasks: [runningTask] },
    );
    const liveCmRow = liveUndoneCommentary.find((r) => r.key === "cm1");
    assert.ok(liveCmRow?.kind === "item" && liveCmRow.end?.id === "t1" && liveCmRow.end.undoneAt === 25_000);

    const settledUndoneCommentary = build(
      [t1Undone, t2Done],
      [
        userMsg("u1", "t1", 1),
        toolCall("c1", "t1", 2, { kind: "command", command: "ls", cwd: null }),
        assistant("cm1", "t1", 4, "先说明进展", "commentary"),
        userMsg("w1", "t2", 5, { origin: "system", taskId: "k1" }),
        toolCall("c2", "t2", 6, { kind: "command", command: "pnpm check", cwd: null }),
        assistant("r2", "t2", 7, "最终答复", "final"),
      ],
      { tasks: [doneTask] },
    );
    assert.equal(
      settledUndoneCommentary.filter((r) => r.kind === "turnEnd" && r.turn.id === "t1" && r.turn.undoneAt === 25_000)
        .length,
      1,
    );

    // S2: Invalid wave startBoundaryAt (< turn startedAt) with PostTurn compaction falls back to action summary instead of tEnd.
    const tCompact = turn("t1", 1, { startedAt: 10_000, completedAt: 29_000 });
    const badBoundTask = makeTask("kBad", 3, {
      status: "completed",
      createdAt: 9_000,
      startedAt: 9_000,
      completedAt: 15_000,
      workMs: 6_000,
    });
    const invalidBoundRows = build(
      [tCompact],
      [
        userMsg("u1", "t1", 1),
        toolCall("c1", "t1", 2, { kind: "command", command: "ls", cwd: null }),
        assistant("r1", "t1", 4, "答复", "final"),
        compactionStepItem("cmpBad", 5, "completed"),
      ],
      { tasks: [badBoundTask] },
    );
    const badBoundEp = invalidBoundRows.find((r) => r.kind === "episode" && r.episodeId === "u1");
    assert.ok(badBoundEp?.kind === "episode" && badBoundEp.summary === "运行命令");

    // S3: Streaming commentary on a running turn with a running delegation still shows delegation waiting.
    const tRun = turn("t1", 1, { status: "running", startedAt: 10_000, completedAt: null });
    const streamCommentaryRows = build([tRun], [userMsg("u1", "t1", 1)], {
      tasks: [runningTask],
      live: [
        {
          threadId: "t1",
          turnId: "t1",
          itemId: "live-cm",
          kind: "assistant_message",
          phase: "commentary",
          text: "正在同步进展…",
          truncated: false,
        },
      ],
    });
    const streamWaitEp = streamCommentaryRows.find((r) => r.kind === "episode" && r.spinning);
    assert.ok(
      streamWaitEp?.kind === "episode" && streamWaitEp.summary === "等待委派回复",
      "streaming commentary preserves delegation waiting indicator when no active maintenance holds focus",
    );
  });

  test("standalone return notices never expose internal wake text to conversation find", () => {
    const task = makeTask("k1", 2, { status: "failed", error: "lost reply" });
    const wake = userMsg("wake", "t2", 4, {
      origin: "system",
      taskId: task.id,
      text: '[Suco] Delegated task k1 ("Task k1", codex/test) failed (generation 1).\nResult summary: private finding\nError: lost reply\ndeliverables: []\nCall task_status with taskId "k1" to read the full result, then continue: report the result to the user, or act on it.',
    });
    const items = [userMsg("u1", "t1", 1), assistant("m1", "t1", 3, "继续", "commentary"), wake];
    for (const failed of [false, true]) {
      const turns = [
        turn("t1", 1, failed ? { status: "failed", error: "parent failed" } : {}),
        turn("t2", 2, { requestedBy: "system" }),
      ];
      const rows = build(turns, items, { tasks: [task], hasNewer: !failed });
      assert.ok(rows.some((r) => r.key === "wake" && r.kind === "item"));
      for (const hidden of ["private finding", "lost reply", "Call task_status"]) {
        assert.deepEqual(findRows(rows, hidden), []);
      }
      assert.equal(findRows(rows, "Task k1").length, 1);
    }
    const visible = build([turn("t3", 3)], [userMsg("user", "t3", 1, { text: "private finding" })]);
    assert.equal(findRows(visible, "private finding").length, 1);
  });

  test("paging the final reply out and back preserves delegation membership, visible titles and image ownership", () => {
    const embedded = taskImage("embedded.png");
    const deliverable = taskImage("deliverable.png");
    const screenshot = taskImage("tool.png");
    const pdf: ArtifactRef = { ...taskImage("report.pdf"), artifactKind: "file", mime: "application/pdf" };
    const tasks = [
      makeTask("k1", 4, { generation: 2, resources: [embedded, pdf] }),
      makeTask("k2", 5, { resources: [screenshot] }),
      makeTask("k3", 6),
      makeTask("k4", 7, { status: "failed", error: "failed-k4", resources: [deliverable] }),
    ];
    const turns = [turn("t1", 1), turn("t2", 2, { requestedBy: "system" })];
    const items = [
      userMsg("u1", "t1", 1),
      toolCall("cShot", "t1", 2, { kind: "command", command: "capture", cwd: null }, { resources: [screenshot] }),
      assistant("m1", "t1", 3, "先并行派四个任务。", "commentary"),
      userMsg("w1", "t2", 8, { origin: "system", taskId: "k1" }),
      toolCall("cVerify", "t2", 9, { kind: "command", command: "pnpm test", cwd: null }),
      followupCall("fu1", "t2", 10, "k1"),
    ];
    const partial = build(turns, items, { tasks, hasNewer: true });
    assert.deepEqual(
      partial.map((r) => r.key),
      ["u1", "cShot", "m1", "delegations:task:k1", "w1", "cVerify", "delegations:followup:fu1"],
    );
    const waves = partial.filter((r) => r.kind === "delegations");
    const [created, followed] = waves;
    assert.ok(created && followed);
    assert.deepEqual(
      created.sources.map((s) => s.ordinal),
      [4, 5, 6, 7],
    );
    assert.deepEqual(followed.sources, [{ key: "followup:fu1", ordinal: 10 }]);
    assert.deepEqual(
      created.delegations.map((d) => [d.key, !!d.superseded]),
      [
        ["task:k1", true],
        ["task:k2", false],
        ["task:k3", false],
        ["task:k4", false],
      ],
    );
    assert.deepEqual(
      followed.delegations.map((d) => [d.key, d.followups, !!d.superseded]),
      [["followup:fu1", 1, false]],
    );
    assert.deepEqual(
      visibleEpisodeDelegations(created.delegations, false).map((d) => d.task.id),
      ["k4", "k1", "k2"],
    );
    assert.ok(rowContainsKey(created, "task:k3"), "hidden task remains locatable");
    assert.deepEqual(findRows(partial, "Task k3"), []);
    assert.deepEqual(findRows(partial, "Task k3", { isEpisodeDelegationsOpen: (id) => id === created.groupId }), [3]);
    assert.deepEqual(findRows(partial, "Summary for"), []);
    assert.deepEqual(findRows(partial, "failed-k4"), []);
    assert.deepEqual(created.images, [deliverable]);
    assert.deepEqual(followed.images, [embedded]);
    const final = assistant("rFinal", "t3", 12, "![emb](embedded.png)", "final");
    assert.ok(final.kind === "assistant_message");
    const full = build(
      [...turns, turn("t3", 3, { requestedBy: "system" })],
      [
        ...items,
        userMsg("w2", "t3", 11, { origin: "system", taskId: "k1" }),
        { ...final, resources: [embedded], assetTargets: ["embedded.png"], embeddedAssets: [0] },
      ],
      { tasks },
    );
    assert.ok(full.some((r) => r.kind === "episode"));
    const { images: _embedded, ...followedWithoutImage } = followed;
    assert.deepEqual(
      full.filter((r) => r.kind === "delegations"),
      [created, followedWithoutImage],
    );
  });

  test("adjacent creates and follow-ups share a wave, preserving intervening errors, messages and requests", () => {
    const first = turn("t1", 1, { status: "failed", error: "err-1" });
    const next = turn("t2", 2);
    const rows = build(
      [first, next],
      [
        userMsg("u1", "t1", 1),
        assistant("m1", "t1", 2, "第一轮。", "commentary"),
        followupCall("fu1", "t1", 5, "k1"),
        toolCall("c1", "t1", 6, { kind: "command", command: "ls", cwd: null }),
        userMsg("u2", "t2", 7),
        assistant("m2", "t2", 8, "第二轮。", "commentary"),
        followupCall("fu2", "t2", 9, "k2"),
      ],
      {
        tasks: [
          makeTask("k1", 3, { generation: 2 }),
          makeTask("k2", 4, { generation: 2 }),
          makeTask("k3", 10, { waveId: "u2" }),
        ],
      },
    );
    assert.deepEqual(
      rows
        .filter((r) => r.kind === "delegations")
        .map((r) => [
          r.groupId,
          r.sources.map((s) => s.ordinal),
          r.delegations.map((d) => [d.key, d.followups, !!d.superseded]),
        ]),
      [
        [
          "task:k1",
          [3, 4, 5],
          [
            ["task:k1", 1, false],
            ["task:k2", 0, true],
          ],
        ],
        [
          "followup:fu2",
          [9, 10],
          [
            ["followup:fu2", 1, false],
            ["task:k3", 0, false],
          ],
        ],
      ],
    );
    assert.ok(rows.some((r) => r.kind === "turnEnd" && r.turn.error === "err-1"));
    const request = makeDelegationApproval("req-mid", 3, "answered", { kind: "approve", scope: "once" });
    const split = build(
      [turn("t1", 1)],
      [userMsg("u1", "t1", 1), assistant("cm1", "t1", 5, "继续推进。", "commentary")],
      {
        tasks: [makeTask("kA", 2), makeTask("kB", 4)],
        requests: [{ ...request, turnId: "t1", request: { kind: "plan_approval", plan: "confirm before kB" } }],
      },
    );
    assert.deepEqual(
      split.map((r) => r.key),
      ["u1", "delegations:task:kA", "req-mid", "delegations:task:kB", "cm1", "thinking"],
    );
  });

  test("a later unloaded generation owns its outcome, but cancellation alone is not a follow-up", () => {
    const rows = build(
      [turn("t1", 1), turn("t2", 2)],
      [
        userMsg("u1", "t1", 1),
        assistant("m1", "t1", 4, "已派发。", "commentary"),
        userMsg("u2", "t2", 5),
        followupCall("fuGen2", "t2", 6, "k1"),
        assistant("m2", "t2", 7, "已续接。", "commentary"),
      ],
      {
        hasNewer: true,
        tasks: [
          makeTask("k1", 2, { generation: 3, resources: [taskImage("gen3.png")] }),
          makeTask("kCancel", 3, { generation: 2, status: "cancelled" }),
        ],
      },
    );
    const waves = rows.filter((r) => r.kind === "delegations");
    assert.deepEqual(
      waves.flatMap((r) => r.delegations.map((d) => [d.key, !!d.superseded])),
      [
        ["task:k1", true],
        ["task:kCancel", false],
        ["followup:fuGen2", true],
      ],
    );
    assert.deepEqual(
      waves.flatMap((r) => r.images ?? []),
      [],
    );
  });

  test("cancelling a queued return attributes the image only to its actual follow-up generation", () => {
    const image = taskImage("result.png");
    const tasks = [makeTask("k1", 2, { status: "cancelled", generation: 4, resources: [image] })];
    const items = [
      userMsg("u1", "t1", 1),
      assistant("m1", "t1", 3, "已派发。", "commentary"),
      followupCall("fu2", "t1", 4, "k1", 2),
      assistant("m2", "t1", 5, "继续。", "commentary"),
      followupCall("fu3", "t1", 6, "k1", 3),
    ];
    for (const count of [2, 4, 5]) {
      const rows = build([turn("t1", 1)], items.slice(0, count), { tasks, hasNewer: true });
      const waves = rows.filter((r) => r.kind === "delegations");
      assert.equal(waves.length, count === 5 ? 3 : count / 2);
      for (const wave of waves) {
        const owns = wave.groupId === "followup:fu3";
        assert.equal(!!wave.delegations[0]?.superseded, !owns);
        assert.deepEqual(wave.images ?? [], owns ? [image] : []);
      }
    }
  });

  test("a resource-bearing follow-up keeps its tool row without giving the launch its cancelled result", () => {
    const attachment = taskImage("tool.png");
    const tasks = [makeTask("k1", 2, { status: "cancelled", generation: 3, resources: [taskImage("return.png")] })];
    const call = followupCall("fu2", "t1", 4, "k1");
    assert.ok(call.kind === "tool_call");
    const items = [
      userMsg("u1", "t1", 1),
      assistant("m1", "t1", 3, "继续。", "commentary"),
      { ...call, resources: [attachment] },
    ];
    for (const hasNewer of [true, false]) {
      const page = hasNewer ? items : [...items, assistant("r1", "t1", 5, "完成。", "final")];
      const rows = build([turn("t1", 1)], page, { tasks, hasNewer });
      const launch = rows.find((r) => r.kind === "delegations");
      assert.ok(launch?.delegations[0]?.superseded);
      assert.equal(launch.images, undefined);
      assert.ok(rows.some((r) => r.kind !== "delegations" && rowContainsKey(r, "fu2")));
    }
  });

  test("a partial history without generation evidence defers the latest result until the tail loads", () => {
    const image = taskImage("return.png");
    const tasks = [makeTask("k1", 2, { status: "cancelled", generation: 4, resources: [image] })];
    const items = [
      userMsg("u1", "t1", 1),
      assistant("m1", "t1", 3, "继续。", "commentary"),
      toolCall("fu2", "t1", 4, { kind: "mcp", server: "suco", tool: "task_followup", input: { taskId: "k1" } }),
    ];
    const partial = build([turn("t1", 1)], items, { tasks, hasNewer: true });
    const old = partial.find((r) => r.kind === "delegations" && rowContainsKey(r, "followup:fu2"));
    assert.ok(old?.kind === "delegations" && old.delegations[0]?.superseded);
    assert.equal(old.images, undefined);
    const full = build([turn("t1", 1)], [...items, followupCall("fu3", "t1", 5, "k1", 3)], { tasks });
    const latest = full.find((r) => r.kind === "delegations" && rowContainsKey(r, "followup:fu3"));
    assert.ok(latest?.kind === "delegations");
    assert.deepEqual(latest.images, [image]);
  });

  test("abnormal flat fallback preserves running delegation wait when parent is idle and avoids duplicate thinking when trailing delegation is running", () => {
    // 1) Delegation-only failed turn with running task -> emits delegations + end:t1 + waiting tail.
    const tFailed = turn("t1", 1, { status: "failed", error: "upstream boom", startedAt: 10_000, completedAt: 12_000 });
    const kRun = makeTask("kRun", 2, { status: "running", completedAt: null, workMs: 0 });
    const idleFailedRows = build([tFailed], [userMsg("u1", "t1", 1)], { tasks: [kRun] });
    assert.deepEqual(
      idleFailedRows.map((r) => r.key),
      ["u1", "delegations:task:kRun", "end:t1", "waiting", "thinking"],
    );
    assert.equal(
      idleFailedRows.some((r) => r.kind === "task"),
      false,
    );
    const waitRow = idleFailedRows.find((r) => r.kind === "waiting");
    assert.ok(waitRow?.kind === "waiting" && waitRow.count === 1);

    // 2) Earlier turn failed + active wake turn whose trailing emitted row is a running delegation wave ->
    //    no duplicate `thinking` spinner (`turn: null`) while error and wake notice remain visible.
    const tWakeRunning = turn("t2", 2, {
      requestedBy: "system",
      status: "running",
      startedAt: 20_000,
      completedAt: null,
    });
    const kDone = makeTask("kDone", 2, { number: 1, status: "completed", waveId: "u1" });
    const kNextRun = makeTask("kNext", 4, {
      number: 2,
      status: "running",
      completedAt: null,
      workMs: 0,
      waveId: "u1",
    });
    const runningAfterFail = build(
      [tFailed, tWakeRunning],
      [userMsg("u1", "t1", 1), userMsg("w1", "t2", 3, { origin: "system", taskId: "kDone" })],
      { tasks: [kDone, kNextRun] },
    );
    assert.deepEqual(
      runningAfterFail.map((r) => r.key),
      ["u1", "delegations:task:kDone", "end:t1", "w1", "delegations:task:kNext", "thinking"],
    );
    assert.equal(
      runningAfterFail.find((r) => r.kind === "thinking")?.turn,
      null,
      "trailing running delegations row handles active frontier without flashing thinking",
    );
  });
});
