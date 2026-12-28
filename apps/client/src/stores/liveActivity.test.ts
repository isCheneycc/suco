import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ArtifactRef, Item, LiveItem, RuntimeRequestRecord, ToolCall, Turn } from "@suco/protocol";
import { type EpisodeStep, findRows, fromHistory, orderedEntries } from "./conversation.ts";
import { foldEpisodes } from "./episodes.ts";
import { withFallbackLocale } from "./i18n.ts";
import {
  classifyLiveHeadlineTransition,
  liveGenericCommandOrdinal,
  mergeGenericCommandSteps,
  patchLiveActivityDisplay,
  projectLiveEpisodeActivity,
} from "./liveActivity.ts";
import { createRowSourceMemo } from "./messageRows.ts";
import { episodeCanExpand, findEpisodeMatchKey, liveReasoningDisplay, rowOrdinal } from "./rowSpecs.ts";

const CODEX = { provider: "codex", model: "gpt-6.2-sol", effort: null, speed: null, ultracode: false } as const;
const cmd = (text: string): ToolCall => ({ kind: "command", command: text, cwd: null });

function makeToolStep(
  id: string,
  tool: ToolCall,
  status: "running" | "completed" | "failed" | "interrupted" | "declined" = "completed",
  opts: {
    ordinal?: number;
    createdAt?: number;
    updatedAt?: number;
    output?: string | null;
    approval?: RuntimeRequestRecord;
    resources?: ArtifactRef[];
  } = {},
): Extract<EpisodeStep, { kind: "tool" }> {
  return {
    kind: "tool",
    key: id,
    liveOutput: null,
    ...(opts.approval ? { approval: opts.approval } : {}),
    item: {
      id,
      threadId: "t1",
      turnId: "turn1",
      ordinal: opts.ordinal ?? 1,
      createdAt: opts.createdAt ?? 1_000,
      updatedAt: opts.updatedAt ?? 1_500,
      kind: "tool_call",
      tool,
      status,
      output: opts.output ?? null,
      ...(opts.resources ? { resources: opts.resources } : {}),
    },
  };
}

function makeTurn(overrides: Partial<Turn> = {}): Turn {
  return {
    id: "turn1",
    threadId: "t1",
    ordinal: 1,
    status: "running",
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
    createdAt: 1_000,
    startedAt: 1_000,
    completedAt: null,
    ...overrides,
  };
}

describe("liveActivity (single-line, structured display, shared command grouping)", () => {
  test("projects single-line structured display, explicit thinking only, working only on active turns, and compaction", () => {
    // Active turn with no steps -> "正在处理" (NOT "正在思考").
    const idleWorking = projectLiveEpisodeActivity([], {
      hasActivelyRunningTurn: true,
      runningTaskCount: 0,
      pendingTaskCount: 0,
      hasStreamingReply: false,
      hasStreamingCommentary: false,
      hasPendingRequest: false,
      fallbackSummary: () => "fallback",
    });
    assert.equal(idleWorking.action, "working");
    assert.equal(idleWorking.icon, null);
    assert.equal(idleWorking.sourceId, null);
    assert.equal(idleWorking.headline, "正在处理");
    assert.equal(idleWorking.spinning, true);
    assert.equal(
      withFallbackLocale(
        "en",
        () =>
          projectLiveEpisodeActivity([], {
            hasActivelyRunningTurn: true,
            runningTaskCount: 0,
            pendingTaskCount: 0,
            hasStreamingReply: false,
            hasStreamingCommentary: false,
            hasPendingRequest: false,
            fallbackSummary: () => "fallback",
          }).headline,
      ),
      "Working",
    );

    // Non-active turn never says "正在处理".
    const inactive = projectLiveEpisodeActivity([], {
      hasActivelyRunningTurn: false,
      runningTaskCount: 0,
      pendingTaskCount: 0,
      hasStreamingReply: false,
      hasStreamingCommentary: false,
      hasPendingRequest: false,
      fallbackSummary: () => "fallback",
    });
    assert.equal(inactive.headline, "fallback");
    assert.equal(inactive.spinning, false);

    // Running Read tool -> structured target display + explicit sourceId.
    const readRunning = makeToolStep(
      "cRead",
      { kind: "other", name: "Read", input: { file_path: "src/Message.tsx" }, category: "read" },
      "running",
    );
    const readLive = projectLiveEpisodeActivity([readRunning], {
      hasActivelyRunningTurn: true,
      runningTaskCount: 0,
      pendingTaskCount: 0,
      hasStreamingReply: false,
      hasStreamingCommentary: false,
      hasPendingRequest: false,
      fallbackSummary: () => "fallback",
    });
    assert.equal(readLive.mode, "working");
    assert.equal(readLive.action, "read");
    assert.equal(readLive.icon, "rules");
    assert.equal(readLive.sourceId, "cRead");
    assert.deepEqual(readLive.display, {
      kind: "target",
      actionKey: "read",
      before: "正在读取 ",
      target: "src/Message.tsx",
      after: "",
      text: "正在读取 src/Message.tsx",
    });
    assert.equal(readLive.headline, "正在读取 src/Message.tsx");

    // Running compaction uses its own icon, distinct from archiving a session.
    const compactionStep: EpisodeStep = {
      kind: "compaction",
      key: "cmp1",
      item: {
        id: "cmp1",
        threadId: "t1",
        turnId: "turn1",
        ordinal: 2,
        createdAt: 2_000,
        updatedAt: 2_000,
        kind: "context_compaction",
        status: "running",
      },
    };
    const cmpLive = projectLiveEpisodeActivity([compactionStep], {
      hasActivelyRunningTurn: true,
      runningTaskCount: 0,
      pendingTaskCount: 0,
      hasStreamingReply: false,
      hasStreamingCommentary: false,
      hasPendingRequest: false,
      fallbackSummary: () => "fallback",
    });
    assert.equal(cmpLive.mode, "working");
    assert.equal(cmpLive.action, "compaction");
    assert.equal(cmpLive.icon, "contextCompact");
    assert.equal(cmpLive.sourceId, "cmp1");
    assert.equal(cmpLive.headline, "正在压缩上下文");
    assert.equal(cmpLive.spinning, true);

    // Explicit live_reasoning -> thinking mode with reasoning sourceId.
    const liveReason: EpisodeStep = {
      kind: "live_reasoning",
      key: "r1",
      live: {
        threadId: "t1",
        turnId: "turn1",
        itemId: "r1",
        kind: "reasoning",
        text: "对比各家 Provider 差异",
        truncated: false,
      },
    };
    const thinking = projectLiveEpisodeActivity([liveReason], {
      hasActivelyRunningTurn: true,
      runningTaskCount: 0,
      pendingTaskCount: 0,
      hasStreamingReply: false,
      hasStreamingCommentary: false,
      hasPendingRequest: false,
      fallbackSummary: () => "fallback",
    });
    assert.equal(thinking.mode, "thinking");
    assert.equal(thinking.action, "thinking");
    assert.equal(thinking.icon, null);
    assert.equal(thinking.sourceId, "r1");
    assert.equal(thinking.headline, "思考：对比各家 Provider 差异");
    assert.equal(thinking.spinning, true);

    // Pending approval suppresses running command from reporting as executing.
    const dangerousCmd: ToolCall = { kind: "command", command: "rm -rf /tmp/demo", cwd: null };
    const pendingRunningCmd = makeToolStep("cDanger", dangerousCmd, "running");
    const awaitingApproval = projectLiveEpisodeActivity([pendingRunningCmd], {
      hasActivelyRunningTurn: true,
      runningTaskCount: 0,
      pendingTaskCount: 0,
      hasStreamingReply: false,
      hasStreamingCommentary: false,
      hasPendingRequest: true,
      pendingApprovalTools: [dangerousCmd],
      fallbackSummary: () => "运行命令",
    });
    assert.equal(awaitingApproval.icon, null);
    assert.equal(awaitingApproval.spinning, false);
    assert.equal(awaitingApproval.headline, "运行命令");
  });

  test("shared command grouping merges consecutive clean generic commands and aligns live sequential ordinals without miscounting concurrency", () => {
    const c1 = makeToolStep("c1", cmd("pnpm lint"), "completed", { ordinal: 2, createdAt: 1_000, updatedAt: 1_500 });
    const c2 = makeToolStep("c2", cmd("pnpm typecheck"), "completed", {
      ordinal: 3,
      createdAt: 2_000,
      updatedAt: 2_500,
    });
    const c3Running = makeToolStep("c3", cmd("pnpm test"), "running", {
      ordinal: 4,
      createdAt: 3_000,
      updatedAt: 3_000,
    });

    // Live 3rd sequential command -> structured count display in zh-CN & en.
    assert.equal(liveGenericCommandOrdinal([c1, c2, c3Running], 2), 3);
    const live3Zh = projectLiveEpisodeActivity([c1, c2, c3Running], {
      hasActivelyRunningTurn: true,
      runningTaskCount: 0,
      pendingTaskCount: 0,
      hasStreamingReply: false,
      hasStreamingCommentary: false,
      hasPendingRequest: false,
      fallbackSummary: () => "运行命令",
    });
    assert.deepEqual(live3Zh.display, {
      kind: "count",
      actionKey: "command_count",
      before: "正在运行第 ",
      count: 3,
      countText: "3",
      after: " 条命令",
      text: "正在运行第 3 条命令",
    });
    assert.equal(live3Zh.headline.includes("·"), false);

    const live3En = withFallbackLocale("en", () =>
      projectLiveEpisodeActivity([c1, c2, c3Running], {
        hasActivelyRunningTurn: true,
        runningTaskCount: 0,
        pendingTaskCount: 0,
        hasStreamingReply: false,
        hasStreamingCommentary: false,
        hasPendingRequest: false,
        fallbackSummary: () => "Run command",
      }),
    );
    assert.deepEqual(live3En.display, {
      kind: "count",
      actionKey: "command_count",
      before: "Running command ",
      count: 3,
      countText: "3",
      after: "",
      text: "Running command 3",
    });

    // Two concurrent running commands MUST NOT report sequential ordinal "正在运行第 2 条命令" / "正在运行第 4 条命令".
    const c4Concurrent = makeToolStep("c4", cmd("pnpm build"), "running", {
      ordinal: 5,
      createdAt: 3_050,
      updatedAt: 3_050,
    });
    const liveConcurrent = projectLiveEpisodeActivity([c1, c2, c3Running, c4Concurrent], {
      hasActivelyRunningTurn: true,
      runningTaskCount: 0,
      pendingTaskCount: 0,
      hasStreamingReply: false,
      hasStreamingCommentary: false,
      hasPendingRequest: false,
      fallbackSummary: () => "运行命令",
    });
    assert.equal(liveConcurrent.display.kind, "plain");
    assert.equal(liveConcurrent.headline, "正在运行命令");

    // Running command that started BEFORE preceding completed command finished (overlapped) -> not counted sequentially.
    const cSlow = makeToolStep("cSlow", cmd("sleep 2"), "completed", {
      ordinal: 2,
      createdAt: 1_000,
      updatedAt: 3_000,
    });
    const cOverlapRun = makeToolStep("cOverlap", cmd("echo hi"), "running", {
      ordinal: 3,
      createdAt: 2_000,
      updatedAt: 2_000,
    });
    assert.equal(liveGenericCommandOrdinal([cSlow, cOverlapRun], 1), null);

    // Historical merging boundaries:
    const c3Done = makeToolStep("c3", cmd("pnpm test"), "completed", {
      ordinal: 4,
      createdAt: 3_000,
      updatedAt: 3_500,
      output: "all ok",
    });
    const failed = makeToolStep("cFail", cmd("false"), "failed", { ordinal: 5, createdAt: 4_000, updatedAt: 4_500 });
    const interrupted = makeToolStep("cStop", cmd("sleep 9"), "interrupted", {
      ordinal: 6,
      createdAt: 5_000,
      updatedAt: 5_500,
    });
    const approved = makeToolStep("cApp", cmd("rm foo"), "completed", {
      ordinal: 7,
      createdAt: 6_000,
      updatedAt: 6_500,
      approval: {
        runtimeInstanceId: null,
        pendingVersion: 1,
        id: "req1",
        threadId: "t1",
        turnId: "turn1",
        ordinal: 7,
        request: { kind: "tool_approval", tool: cmd("rm foo"), reason: null, allowForSession: false },
        status: "answered",
        answer: { kind: "approve", scope: "once" },
        createdAt: 6_000,
        closedAt: 6_100,
      },
    });
    const withImage = makeToolStep("cImg", cmd("screencapture"), "completed", {
      ordinal: 8,
      createdAt: 7_000,
      updatedAt: 7_500,
      resources: [
        {
          environmentId: "env",
          artifactId: "art",
          revisionId: "rev1",
          manifestId: "m",
          entryPath: "a.png",
          artifactKind: "image",
          kind: "artifact_revision",
          title: "a.png",
          mime: "image/png",
          size: 16,
        },
      ],
    });
    const titled = makeToolStep(
      "cTitled",
      { kind: "command", command: "git status", cwd: null, title: "检查状态" },
      "completed",
      {
        ordinal: 9,
        createdAt: 8_000,
        updatedAt: 8_500,
      },
    );
    const par1 = makeToolStep("cPar1", cmd("echo 1"), "completed", {
      ordinal: 10,
      createdAt: 9_000,
      updatedAt: 10_000,
    });
    const par2 = makeToolStep("cPar2", cmd("echo 2"), "completed", { ordinal: 11, createdAt: 9_200, updatedAt: 9_800 });

    const merged = mergeGenericCommandSteps([
      c1,
      c2,
      c3Done,
      failed,
      interrupted,
      approved,
      withImage,
      titled,
      par1,
      par2,
    ]);
    assert.deepEqual(
      merged.map((s) => (s.kind === "command_group" ? `group:${s.key}:${s.items.length}` : s.key)),
      ["group:cmdgroup:c1:3", "cFail", "cStop", "cApp", "cImg", "cTitled", "cPar1", "cPar2"],
    );
  });

  test("messageRows sourceId alignment prevents streaming reasoning from overwriting running tool or compaction headlines", () => {
    const runningTurn = makeTurn();
    const userItem: Item = {
      id: "u1",
      threadId: "t1",
      turnId: "turn1",
      ordinal: 1,
      createdAt: 1_000,
      updatedAt: 1_000,
      kind: "user_message",
      origin: "user",
      text: "查一下问题",
      resources: [],
      references: [],
      taskId: null,
    };
    const state = fromHistory({
      sequence: 1,
      threadId: "t1",
      turns: [runningTurn],
      items: [userItem],
      requests: [],
      hasMore: false,
    });
    const entries = orderedEntries(state);
    const memo = createRowSourceMemo();
    const live: LiveItem = {
      threadId: "t1",
      turnId: "turn1",
      itemId: "r1",
      kind: "reasoning",
      text: "第一步分析",
      truncated: false,
    };
    const inputs = () => ({ state, entries, tasks: [], pending: [], clearPending: false, queue: [] });
    const rows1 = memo([state], state, inputs, [live]).rows;
    const ep1 = rows1.find((r) => r.kind === "episode");
    assert.ok(ep1?.kind === "episode" && ep1.liveActivity?.sourceId === "r1");
    assert.equal(ep1.liveActivity.headline, "思考：第一步分析");

    // Same reasoning sourceId -> 16ms hot patch updates summary and liveActivity.display atomically.
    live.text = "第一步分析\n第二步定位根因";
    const rows2 = memo([state], state, inputs, [live]).rows;
    const ep2 = rows2.find((r) => r.kind === "episode");
    assert.ok(ep2?.kind === "episode");
    assert.equal(ep2.summary, "思考：第二步定位根因");
    assert.equal(ep2.liveActivity?.headline, "思考：第二步定位根因");
    assert.equal(patchLiveActivityDisplay(undefined, liveReasoningDisplay("x")), undefined);
    assert.equal(patchLiveActivityDisplay(ep2.liveActivity, liveReasoningDisplay("第二步定位根因")), ep2.liveActivity);

    // When a running compaction is active alongside streaming reasoning, hot-patching reasoning MUST NOT overwrite compaction headline.
    const cmpRunning: Item = {
      id: "cmp1",
      threadId: "t1",
      turnId: "turn1",
      ordinal: 2,
      createdAt: 2_000,
      updatedAt: 2_000,
      kind: "context_compaction",
      status: "running",
    };
    const stateWithCmp = fromHistory({
      sequence: 2,
      threadId: "t1",
      turns: [runningTurn],
      items: [userItem, cmpRunning],
      requests: [],
      hasMore: false,
    });
    const entriesCmp = orderedEntries(stateWithCmp);
    const memoCmp = createRowSourceMemo();
    const liveCmp: LiveItem = {
      threadId: "t1",
      turnId: "turn1",
      itemId: "r2",
      kind: "reasoning",
      text: "继续推理",
      truncated: false,
    };
    const inputsCmp = () => ({
      state: stateWithCmp,
      entries: entriesCmp,
      tasks: [],
      pending: [],
      clearPending: false,
      queue: [],
    });
    const cmpRows1 = memoCmp([stateWithCmp], stateWithCmp, inputsCmp, [liveCmp]).rows;
    const cmpEp1 = cmpRows1.find((r) => r.kind === "episode");
    assert.ok(cmpEp1?.kind === "episode" && cmpEp1.liveActivity?.sourceId === "cmp1");
    assert.equal(cmpEp1.summary, "正在压缩上下文");

    liveCmp.text = "继续推理\n新的思考行";
    const cmpRows2 = memoCmp([stateWithCmp], stateWithCmp, inputsCmp, [liveCmp]).rows;
    const cmpEp2 = cmpRows2.find((r) => r.kind === "episode");
    assert.ok(cmpEp2?.kind === "episode");
    assert.equal(cmpEp2.summary, "正在压缩上下文");
    assert.equal(cmpEp2.liveActivity?.headline, "正在压缩上下文");
    assert.equal(cmpEp2.liveActivity?.sourceId, "cmp1");
  });

  test("classifyLiveHeadlineTransition distinguishes target, count, action, per-token no-op, and virtual cell recycling", () => {
    const readA = {
      episodeId: "ep1",
      live: true,
      sourceId: "c1",
      icon: "rules" as const,
      display: {
        kind: "target" as const,
        actionKey: "read",
        before: "正在读取 ",
        target: "Message.tsx",
        after: "",
        text: "正在读取 Message.tsx",
      },
    };
    const readB = {
      ...readA,
      sourceId: "c2",
      display: {
        ...readA.display,
        target: "EpisodeRow.tsx",
        text: "正在读取 EpisodeRow.tsx",
      },
    };
    assert.deepEqual(classifyLiveHeadlineTransition(readA, readB), { kind: "target", iconChanged: false });

    const cmd2 = {
      episodeId: "ep1",
      live: true,
      sourceId: "c2",
      icon: "terminal" as const,
      display: {
        kind: "count" as const,
        actionKey: "command_count" as const,
        before: "正在运行第 ",
        count: 2,
        countText: "2",
        after: " 条命令",
        text: "正在运行第 2 条命令",
      },
    };
    const cmd3 = {
      ...cmd2,
      sourceId: "c3",
      display: { ...cmd2.display, count: 3, countText: "3", text: "正在运行第 3 条命令" },
    };
    assert.deepEqual(classifyLiveHeadlineTransition(cmd2, cmd3), { kind: "count", iconChanged: false });
    assert.deepEqual(classifyLiveHeadlineTransition(readB, cmd2), { kind: "action", iconChanged: true });

    // Streaming reasoning on the same sourceId does not replay swap animation per token.
    const think1 = {
      episodeId: "ep1",
      live: true,
      sourceId: "r1",
      icon: null,
      display: liveReasoningDisplay("第一"),
    };
    const think2 = {
      episodeId: "ep1",
      live: true,
      sourceId: "r1",
      icon: null,
      display: liveReasoningDisplay("第一步分析"),
    };
    assert.deepEqual(classifyLiveHeadlineTransition(think1, think2), { kind: "none", iconChanged: false });

    // Recycling across episodeId resets immediately without animating.
    assert.deepEqual(classifyLiveHeadlineTransition(readA, { ...readB, episodeId: "ep2" }), {
      kind: "none",
      iconChanged: false,
    });
  });

  test("standalone compaction turn stays visible when settled; mixed compaction folds into episode; command_group preserves ⌘F and ordinals", () => {
    const doneTurn = makeTurn({ status: "completed", completedAt: 5_000 });
    const userItem: Item = {
      id: "u1",
      threadId: "t1",
      turnId: "turn1",
      ordinal: 1,
      createdAt: 1_000,
      updatedAt: 1_000,
      kind: "user_message",
      origin: "user",
      text: "/compact",
      resources: [],
      references: [],
      taskId: null,
    };
    const cmpDone: Item = {
      id: "cmp1",
      threadId: "t1",
      turnId: "turn1",
      ordinal: 2,
      createdAt: 2_000,
      updatedAt: 4_000,
      kind: "context_compaction",
      status: "completed",
    };
    const standaloneState = fromHistory({
      sequence: 1,
      threadId: "t1",
      turns: [doneTurn],
      items: [userItem, cmpDone],
      requests: [],
      hasMore: false,
    });
    const standaloneRows = foldEpisodes(
      [
        { kind: "item", key: "u1", item: userItem, turn: doneTurn, liveOutput: null },
        { kind: "item", key: "cmp1", item: cmpDone, turn: doneTurn, liveOutput: null },
        { kind: "turnEnd", key: "end:turn1", turn: doneTurn },
      ],
      standaloneState,
      [],
      [],
    );
    assert.ok(standaloneRows.some((r) => r.kind === "item" && r.item.kind === "context_compaction"));
    assert.equal(
      standaloneRows.some((r) => r.kind === "episode"),
      false,
    );
    assert.deepEqual(findRows(standaloneRows, "已压缩上下文"), [1]);

    // Mixed episode with compaction + 2 sequential generic commands + final reply -> compaction folds in, commands merge, ⌘F respects command_group expansion.
    const cmd1: Item = {
      id: "c1",
      threadId: "t1",
      turnId: "turn1",
      ordinal: 3,
      createdAt: 4_100,
      updatedAt: 4_200,
      kind: "tool_call",
      tool: { kind: "command", command: "pnpm lint", cwd: null },
      status: "completed",
      output: "lint-clean",
    };
    const cmd2: Item = {
      id: "c2",
      threadId: "t1",
      turnId: "turn1",
      ordinal: 4,
      createdAt: 4_300,
      updatedAt: 4_400,
      kind: "tool_call",
      tool: { kind: "command", command: "pnpm test", cwd: null },
      status: "completed",
      output: "tests-pass",
    };
    const reply: Item = {
      id: "a1",
      threadId: "t1",
      turnId: "turn1",
      ordinal: 5,
      createdAt: 4_500,
      updatedAt: 5_000,
      kind: "assistant_message",
      text: "全部完成",
      phase: "final",
    };
    const mixedState = fromHistory({
      sequence: 2,
      threadId: "t1",
      turns: [doneTurn],
      items: [userItem, cmpDone, cmd1, cmd2, reply],
      requests: [],
      hasMore: false,
    });
    const mixedRows = foldEpisodes(
      [
        { kind: "item", key: "u1", item: userItem, turn: doneTurn, liveOutput: null },
        { kind: "item", key: "cmp1", item: cmpDone, turn: doneTurn, liveOutput: null },
        { kind: "item", key: "c1", item: cmd1, turn: doneTurn, liveOutput: null },
        { kind: "item", key: "c2", item: cmd2, turn: doneTurn, liveOutput: null },
        { kind: "item", key: "a1", item: reply, turn: doneTurn, liveOutput: null, end: doneTurn },
      ],
      mixedState,
      [],
      [],
    );
    const ep = mixedRows.find((r) => r.kind === "episode");
    assert.ok(ep?.kind === "episode");
    assert.deepEqual(ep.innerKeys, ["cmp1", "c1", "c2"]);
    assert.deepEqual(
      ep.steps.map((s) => s.kind),
      ["compaction", "command_group"],
    );
    assert.equal(rowOrdinal(ep), 4);
    // Collapsed episode: neither compaction nor commands match.
    assert.deepEqual(findRows(mixedRows, "已压缩上下文", { isEpisodeOpen: () => false }), []);
    // Expanded episode, collapsed command_group: compaction and group title match, raw command output hidden.
    assert.deepEqual(findRows(mixedRows, "已压缩上下文", { isEpisodeOpen: () => true }), [1]);
    assert.deepEqual(findRows(mixedRows, "已运行 2 条命令", { isEpisodeOpen: () => true }), [1]);
    assert.deepEqual(findRows(mixedRows, "tests-pass", { isEpisodeOpen: () => true }), []);
    // Expanded episode + expanded command_group: raw commands and outputs match directly.
    assert.deepEqual(
      findRows(mixedRows, "tests-pass", {
        isEpisodeOpen: () => true,
        isCommandGroupOpen: (k) => k === "cmdgroup:c1",
      }),
      [1],
    );
  });

  test("command_group ⌘F search and reveal key share visible-only rules (no shell wrappers, no per-item generic label, child item reveal)", () => {
    const doneTurn = makeTurn({ status: "completed", completedAt: 5_000 });
    const userItem: Item = {
      id: "u1",
      threadId: "t1",
      turnId: "turn1",
      ordinal: 1,
      createdAt: 1_000,
      updatedAt: 1_000,
      kind: "user_message",
      origin: "user",
      text: "run commands",
      resources: [],
      references: [],
      taskId: null,
    };
    const cmd1: Item = {
      id: "c1",
      threadId: "t1",
      turnId: "turn1",
      ordinal: 2,
      createdAt: 2_000,
      updatedAt: 2_200,
      kind: "tool_call",
      tool: { kind: "command", command: "/bin/zsh -lc 'echo apple'", cwd: null },
      status: "completed",
      output: "apple-out",
    };
    const cmd2: Item = {
      id: "c2",
      threadId: "t1",
      turnId: "turn1",
      ordinal: 3,
      createdAt: 2_300,
      updatedAt: 2_500,
      kind: "tool_call",
      tool: { kind: "command", command: "/bin/zsh -lc 'echo banana'", cwd: null },
      status: "completed",
      output: "banana-out",
    };
    const reply: Item = {
      id: "a1",
      threadId: "t1",
      turnId: "turn1",
      ordinal: 4,
      createdAt: 2_600,
      updatedAt: 3_000,
      kind: "assistant_message",
      text: "done",
      phase: "final",
    };
    const state = fromHistory({
      sequence: 1,
      threadId: "t1",
      turns: [doneTurn],
      items: [userItem, cmd1, cmd2, reply],
      requests: [],
      hasMore: false,
    });
    const rows = foldEpisodes(
      [
        { kind: "item", key: "u1", item: userItem, turn: doneTurn, liveOutput: null },
        { kind: "item", key: "c1", item: cmd1, turn: doneTurn, liveOutput: null },
        { kind: "item", key: "c2", item: cmd2, turn: doneTurn, liveOutput: null },
        { kind: "item", key: "a1", item: reply, turn: doneTurn, liveOutput: null, end: doneTurn },
      ],
      state,
      [],
      [],
    );
    const ep = rows.find((r) => r.kind === "episode");
    assert.ok(ep?.kind === "episode");

    // 1) Outer episode collapsed: never searches group header or child commands.
    const epCollapsed = { isEpisodeOpen: () => false, isCommandGroupOpen: () => true };
    assert.deepEqual(findRows(rows, "已运行 2 条命令", epCollapsed), []);
    assert.deepEqual(findRows(rows, "echo apple", epCollapsed), []);
    assert.equal(findEpisodeMatchKey(ep, "已运行 2 条命令", epCollapsed), null);
    assert.equal(findEpisodeMatchKey(ep, "echo banana", epCollapsed), null);

    // 2) Outer episode open, command_group collapsed: only group header matches and reveals group key.
    const groupCollapsed = { isEpisodeOpen: () => true, isCommandGroupOpen: () => false };
    assert.deepEqual(findRows(rows, "已运行 2 条命令", groupCollapsed), [1]);
    assert.equal(findEpisodeMatchKey(ep, "已运行 2 条命令", groupCollapsed), "cmdgroup:c1");
    assert.deepEqual(findRows(rows, "echo apple", groupCollapsed), []);
    assert.deepEqual(findRows(rows, "echo banana", groupCollapsed), []);
    assert.equal(findEpisodeMatchKey(ep, "echo banana", groupCollapsed), null);

    // 3) Outer episode open + command_group open:
    //    - hidden shell wrapper ("zsh -lc") and hidden per-item label ("运行命令") MUST NOT match.
    //    - header matches -> returns group key ("cmdgroup:c1").
    //    - first/second visible displayCommand or output -> returns the FIRST matching child's original key ("c1" / "c2").
    const groupOpen = { isEpisodeOpen: () => true, isCommandGroupOpen: (k: string) => k === "cmdgroup:c1" };
    assert.deepEqual(findRows(rows, "zsh -lc", groupOpen), []);
    assert.equal(findEpisodeMatchKey(ep, "zsh -lc", groupOpen), null);
    assert.deepEqual(findRows(rows, "运行命令", groupOpen), []);
    assert.equal(findEpisodeMatchKey(ep, "运行命令", groupOpen), null);

    assert.deepEqual(findRows(rows, "已运行 2 条命令", groupOpen), [1]);
    assert.equal(findEpisodeMatchKey(ep, "已运行 2 条命令", groupOpen), "cmdgroup:c1");

    assert.deepEqual(findRows(rows, "echo apple", groupOpen), [1]);
    assert.equal(findEpisodeMatchKey(ep, "echo apple", groupOpen), "c1");
    assert.equal(findEpisodeMatchKey(ep, "echo", groupOpen), "c1");

    assert.deepEqual(findRows(rows, "echo banana", groupOpen), [1]);
    assert.equal(findEpisodeMatchKey(ep, "echo banana", groupOpen), "c2");
    assert.deepEqual(findRows(rows, "banana-out", groupOpen), [1]);
    assert.equal(findEpisodeMatchKey(ep, "banana-out", groupOpen), "c2");
  });

  test("episodeCanExpand hides redundant expansion only for live single running compaction while preserving mixed, checklist, command, and settled episodes", () => {
    const runningTurn = makeTurn();
    const doneTurn = makeTurn({ status: "completed", completedAt: 5_000 });
    const userItem: Item = {
      id: "u1",
      threadId: "t1",
      turnId: "turn1",
      ordinal: 1,
      createdAt: 1_000,
      updatedAt: 1_000,
      kind: "user_message",
      origin: "user",
      text: "continue",
      resources: [],
      references: [],
      taskId: null,
    };
    const cmpRunning: Item = {
      id: "cmp1",
      threadId: "t1",
      turnId: "turn1",
      ordinal: 2,
      createdAt: 2_000,
      updatedAt: 2_000,
      kind: "context_compaction",
      status: "running",
    };

    // 1) Live single running compaction -> NOT expandable (header already shows compacting state), and findEpisodeMatchKey returns null.
    const liveOnlyState = fromHistory({
      sequence: 1,
      threadId: "t1",
      turns: [runningTurn],
      items: [userItem, cmpRunning],
      requests: [],
      hasMore: false,
    });
    const liveOnlyRows = foldEpisodes(
      [
        { kind: "item", key: "u1", item: userItem, turn: runningTurn, liveOutput: null },
        { kind: "item", key: "cmp1", item: cmpRunning, turn: runningTurn, liveOutput: null },
      ],
      liveOnlyState,
      [],
      [],
    );
    const liveOnlyEp = liveOnlyRows.find((r) => r.kind === "episode");
    assert.ok(liveOnlyEp?.kind === "episode");
    assert.equal(episodeCanExpand(liveOnlyEp), false);
    assert.equal(findEpisodeMatchKey(liveOnlyEp, "正在压缩上下文", { isEpisodeOpen: () => true }), null);

    // 2) Live compaction + checklist -> expandable.
    assert.equal(
      episodeCanExpand({
        ...liveOnlyEp,
        checklists: [{ steps: [{ title: "step", status: "in_progress" }], explanation: null, updatedAt: 2_000 }],
      }),
      true,
    );

    // 3) Live single compaction already completed while turn continues (headline is now "正在处理", not compaction) -> expandable.
    const cmpDone: Item = { ...cmpRunning, status: "completed", updatedAt: 3_000 };
    const liveAfterCmpState = fromHistory({
      sequence: 2,
      threadId: "t1",
      turns: [runningTurn],
      items: [userItem, cmpDone],
      requests: [],
      hasMore: false,
    });
    const liveAfterCmpEp = foldEpisodes(
      [
        { kind: "item", key: "u1", item: userItem, turn: runningTurn, liveOutput: null },
        { kind: "item", key: "cmp1", item: cmpDone, turn: runningTurn, liveOutput: null },
      ],
      liveAfterCmpState,
      [],
      [],
    ).find((r) => r.kind === "episode");
    assert.ok(liveAfterCmpEp?.kind === "episode");
    assert.equal(episodeCanExpand(liveAfterCmpEp), true);

    // 4) Live mixed episode (prior tool + running compaction) -> expandable.
    const readItem: Item = {
      id: "r1",
      threadId: "t1",
      turnId: "turn1",
      ordinal: 2,
      createdAt: 1_500,
      updatedAt: 1_800,
      kind: "tool_call",
      tool: { kind: "other", name: "Read", input: { file_path: "src/app.ts" }, category: "read" },
      status: "completed",
      output: null,
    };
    const cmpRunningLater: Item = { ...cmpRunning, ordinal: 3 };
    const liveMixedState = fromHistory({
      sequence: 3,
      threadId: "t1",
      turns: [runningTurn],
      items: [userItem, readItem, cmpRunningLater],
      requests: [],
      hasMore: false,
    });
    const liveMixedEp = foldEpisodes(
      [
        { kind: "item", key: "u1", item: userItem, turn: runningTurn, liveOutput: null },
        { kind: "item", key: "r1", item: readItem, turn: runningTurn, liveOutput: null },
        { kind: "item", key: "cmp1", item: cmpRunningLater, turn: runningTurn, liveOutput: null },
      ],
      liveMixedState,
      [],
      [],
    ).find((r) => r.kind === "episode");
    assert.ok(liveMixedEp?.kind === "episode");
    assert.equal(episodeCanExpand(liveMixedEp), true);

    // 5) Live single regular command -> still expandable.
    const cmdRunning: Item = {
      id: "c1",
      threadId: "t1",
      turnId: "turn1",
      ordinal: 2,
      createdAt: 2_000,
      updatedAt: 2_000,
      kind: "tool_call",
      tool: { kind: "command", command: "pnpm test", cwd: null },
      status: "running",
      output: null,
    };
    const liveCmdState = fromHistory({
      sequence: 4,
      threadId: "t1",
      turns: [runningTurn],
      items: [userItem, cmdRunning],
      requests: [],
      hasMore: false,
    });
    const liveCmdEp = foldEpisodes(
      [
        { kind: "item", key: "u1", item: userItem, turn: runningTurn, liveOutput: null },
        { kind: "item", key: "c1", item: cmdRunning, turn: runningTurn, liveOutput: null },
      ],
      liveCmdState,
      [],
      [],
    ).find((r) => r.kind === "episode");
    assert.ok(liveCmdEp?.kind === "episode");
    assert.equal(episodeCanExpand(liveCmdEp), true);

    // 6) Settled episode with single compaction + final reply -> still expandable ("用时 X 秒" expands to compaction step).
    const reply: Item = {
      id: "a1",
      threadId: "t1",
      turnId: "turn1",
      ordinal: 3,
      createdAt: 3_500,
      updatedAt: 4_000,
      kind: "assistant_message",
      text: "done",
      phase: "final",
    };
    const settledState = fromHistory({
      sequence: 5,
      threadId: "t1",
      turns: [doneTurn],
      items: [userItem, cmpDone, reply],
      requests: [],
      hasMore: false,
    });
    const settledEp = foldEpisodes(
      [
        { kind: "item", key: "u1", item: userItem, turn: doneTurn, liveOutput: null },
        { kind: "item", key: "cmp1", item: cmpDone, turn: doneTurn, liveOutput: null },
        { kind: "item", key: "a1", item: reply, turn: doneTurn, liveOutput: null, end: doneTurn },
      ],
      settledState,
      [],
      [],
    ).find((r) => r.kind === "episode");
    assert.ok(settledEp?.kind === "episode");
    assert.equal(episodeCanExpand(settledEp), true);
  });
});
