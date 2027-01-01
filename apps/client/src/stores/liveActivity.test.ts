import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ArtifactRef, Item, LiveItem, RuntimeRequestRecord, Task, ToolCall, Turn } from "@suco/protocol";
import { type EpisodeStep, findRows, fromHistory, orderedEntries } from "./conversation.ts";
import { foldEpisodes } from "./episodes.ts";
import { tr, trPlural, withFallbackLocale } from "./i18n.ts";
import {
  buildLiveActivityPreview,
  LIVE_ACTIVITY_PREVIEW_LIMIT,
  liveGenericCommandOrdinal,
  mergeGenericCommandSteps,
  patchLiveActivityPreviewReasoning,
  projectLiveEpisodeActivity,
  selectLiveActivityPreview,
  type LiveActivityPreviewEntry,
} from "./liveActivity.ts";
import { buildRows, createRowSourceMemo } from "./messageRows.ts";
import { episodeCanExpand, findEpisodeMatchKey, rowOrdinal, rowSearchableText } from "./rowSpecs.ts";

const CODEX = { provider: "codex", model: "gpt-6.2-sol", effort: null, speed: null, ultracode: false } as const;
const cmd = (text: string): ToolCall => ({ kind: "command", command: text, cwd: null });

const previewEntry = (key: string, status: LiveActivityPreviewEntry["status"]): LiveActivityPreviewEntry => ({
  key,
  kind: "tool",
  icon: "rules",
  label: key,
  status,
  statusLabel: null,
});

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

function makeReasoningStep(id: string, text: string, ordinal = 1): Extract<EpisodeStep, { kind: "reasoning" }> {
  return {
    kind: "reasoning",
    key: id,
    item: {
      id,
      threadId: "t1",
      turnId: "turn1",
      ordinal,
      createdAt: ordinal * 1_000,
      updatedAt: ordinal * 1_000 + 200,
      kind: "reasoning",
      text,
    },
  };
}

function makeLiveReasoningStep(id: string, text: string): Extract<EpisodeStep, { kind: "live_reasoning" }> {
  return {
    kind: "live_reasoning",
    key: id,
    live: {
      threadId: "t1",
      turnId: "turn1",
      itemId: id,
      kind: "reasoning",
      text,
      truncated: false,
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

describe("liveActivity (Scheme B stable header + 3-row preview + identity motion diff)", () => {
  test("keeps working header stable during tools/thinking/gaps and switches only for delegation or paused states", () => {
    const baseCtx = {
      hasActivelyRunningTurn: true,
      runningTaskCount: 0,
      pendingTaskCount: 0,
      hasStreamingReply: false,
      hasStreamingCommentary: false,
      hasPendingRequest: false,
      fallbackSummary: () => "fallback",
    };

    // 1) Active turn with no steps -> working mode + localized working headline + empty preview.
    const idleWorking = projectLiveEpisodeActivity([], baseCtx);
    assert.equal(idleWorking.mode, "working");
    assert.equal(idleWorking.action, "working");
    assert.equal(idleWorking.sourceId, null);
    assert.equal(idleWorking.headline, tr("conversation.working"));
    assert.equal(idleWorking.spinning, true);
    assert.deepEqual(idleWorking.preview, []);
    const enHeadline = withFallbackLocale("en", () => projectLiveEpisodeActivity([], baseCtx).headline);
    assert.equal(
      enHeadline,
      withFallbackLocale("en", () => tr("conversation.working")),
    );
    assert.notEqual(enHeadline, idleWorking.headline);

    // 2) Non-active turn or terminal-expectation turn falls back cleanly and emits no preview.
    const inactive = projectLiveEpisodeActivity([], { ...baseCtx, hasActivelyRunningTurn: false });
    assert.equal(inactive.headline, "fallback");
    assert.equal(inactive.spinning, false);
    assert.deepEqual(inactive.preview, []);

    const terminalIdle = projectLiveEpisodeActivity([], { ...baseCtx, allowIdleWorking: false });
    assert.equal(terminalIdle.headline, "fallback");
    assert.equal(terminalIdle.spinning, false);
    assert.deepEqual(terminalIdle.preview, []);

    // 3) Running Read tool -> header stays fixed on working, preview carries tool key and target file path.
    const readRunning = makeToolStep(
      "cRead",
      { kind: "other", name: "Read", input: { file_path: "src/Message.tsx" }, category: "read" },
      "running",
    );
    const readLive = projectLiveEpisodeActivity([readRunning], baseCtx);
    assert.equal(readLive.mode, "working");
    assert.equal(readLive.action, "working");
    assert.equal(readLive.headline, tr("conversation.working"));
    assert.equal(readLive.runningCount, 1);
    assert.equal(readLive.spinning, true);
    assert.equal(readLive.preview.length, 1);
    assert.equal(readLive.preview[0]?.key, "cRead");
    assert.equal(readLive.preview[0]?.kind, "tool");
    assert.equal(readLive.preview[0]?.status, "running");
    assert.equal(readLive.preview[0]?.statusLabel, null);
    assert.ok(readLive.preview[0]?.label.includes("src/Message.tsx"));

    // 4) Pure live_reasoning -> header stays on working, reasoning sits in preview preserving latest content line.
    const liveReason = makeLiveReasoningStep("r1", "第一行标题\n对比各家 Provider 差异");
    const thinking = projectLiveEpisodeActivity([liveReason], baseCtx);
    assert.equal(thinking.mode, "working");
    assert.equal(thinking.action, "working");
    assert.equal(thinking.headline, tr("conversation.working"));
    assert.equal(thinking.spinning, true);
    assert.equal(thinking.preview.length, 1);
    assert.equal(thinking.preview[0]?.key, "live-reasoning:r1");
    assert.equal(thinking.preview[0]?.kind, "reasoning");
    assert.equal(thinking.preview[0]?.label, "对比各家 Provider 差异");
    assert.equal(thinking.preview[0]?.status, "running");
    assert.equal(thinking.preview[0]?.reasoningStepKey, "r1");

    // 5) Waiting on delegations -> header switches to delegation waiting label with empty preview.
    const waiting1 = projectLiveEpisodeActivity([], {
      ...baseCtx,
      hasActivelyRunningTurn: false,
      runningTaskCount: 1,
    });
    assert.equal(waiting1.mode, "waiting");
    assert.equal(waiting1.action, "delegate");
    assert.equal(waiting1.headline, tr("conversation.waitingDelegation"));
    assert.equal(waiting1.spinning, true);
    assert.deepEqual(waiting1.preview, []);

    const waiting2 = projectLiveEpisodeActivity([], {
      ...baseCtx,
      hasActivelyRunningTurn: false,
      runningTaskCount: 2,
    });
    assert.equal(
      waiting2.headline,
      trPlural("conversation.waitingDelegations.one", "conversation.waitingDelegations.other", 2),
    );
    assert.notEqual(waiting2.headline, waiting1.headline);

    // 6) Pending approval / streaming reply / streaming commentary -> fallback summary, spinning: false, empty preview.
    const dangerousCmd: ToolCall = { kind: "command", command: "rm -rf /tmp/demo", cwd: null };
    const pendingRunningCmd = makeToolStep("cDanger", dangerousCmd, "running");
    const awaitingApproval = projectLiveEpisodeActivity([pendingRunningCmd], {
      ...baseCtx,
      hasPendingRequest: true,
      pendingApprovalTools: [dangerousCmd],
      fallbackSummary: () => "fallback-approval",
    });
    assert.equal(awaitingApproval.spinning, false);
    assert.equal(awaitingApproval.headline, "fallback-approval");
    assert.deepEqual(awaitingApproval.preview, []);

    const readDone = makeToolStep(
      "cReadDone",
      { kind: "other", name: "Read", input: { file_path: "src/Message.tsx" }, category: "read" },
      "completed",
    );
    const streamingReply = projectLiveEpisodeActivity([readDone], {
      ...baseCtx,
      hasStreamingReply: true,
      fallbackSummary: () => "fallback-reply",
    });
    assert.equal(streamingReply.spinning, false);
    assert.equal(streamingReply.headline, "fallback-reply");
    assert.deepEqual(streamingReply.preview, []);

    const streamingCommentary = projectLiveEpisodeActivity([readDone], {
      ...baseCtx,
      hasStreamingCommentary: true,
      fallbackSummary: () => "fallback-commentary",
    });
    assert.equal(streamingCommentary.spinning, false);
    assert.equal(streamingCommentary.headline, "fallback-commentary");
    assert.deepEqual(streamingCommentary.preview, []);
  });

  test("groups consecutive non-concurrent generic commands (completed + running) under one stable preview key with bilingual countDisplay", () => {
    const c1Done = makeToolStep("c1", cmd("pnpm lint"), "completed", {
      ordinal: 2,
      createdAt: 1_000,
      updatedAt: 1_500,
    });
    const c2Done = makeToolStep("c2", cmd("pnpm typecheck"), "completed", {
      ordinal: 3,
      createdAt: 2_000,
      updatedAt: 2_500,
    });
    const c3Running = makeToolStep("c3", cmd("pnpm test"), "running", {
      ordinal: 4,
      createdAt: 3_000,
      updatedAt: 3_000,
    });
    const c3Done = makeToolStep("c3", cmd("pnpm test"), "completed", {
      ordinal: 4,
      createdAt: 3_000,
      updatedAt: 3_500,
      output: "all ok",
    });

    // 1 command running -> single entry keyed by c1, no countDisplay.
    const oneRunning = buildLiveActivityPreview([
      makeToolStep("c1", cmd("pnpm lint"), "running", { createdAt: 1_000 }),
    ]);
    assert.equal(oneRunning.length, 1);
    assert.equal(oneRunning[0]?.key, "c1");
    assert.equal(oneRunning[0]?.kind, "tool");
    assert.equal(oneRunning[0]?.status, "running");
    assert.equal(oneRunning[0]?.countDisplay, undefined);

    // 2 completed + 3rd running -> ONE merged preview entry with structured countDisplay.
    assert.equal(liveGenericCommandOrdinal([c1Done, c2Done, c3Running], 2), 3);
    const threeRunning = buildLiveActivityPreview([c1Done, c2Done, c3Running]);
    assert.equal(threeRunning.length, 1);
    const entry3 = threeRunning[0]!;
    assert.equal(entry3.key, "c1");
    assert.equal(entry3.kind, "command_group");
    assert.equal(entry3.status, "running");
    assert.equal(entry3.statusLabel, null);
    assert.ok(entry3.countDisplay);
    assert.equal(entry3.countDisplay.count, 3);
    assert.equal(entry3.countDisplay.countText, "3");
    assert.equal(
      entry3.countDisplay.before + entry3.countDisplay.countText + entry3.countDisplay.after,
      entry3.countDisplay.text,
    );
    assert.equal(entry3.label, entry3.countDisplay.text);

    // 3rd finishes -> EXACT SAME key, label, and countDisplay; only status dims to "completed".
    const threeDone = buildLiveActivityPreview([c1Done, c2Done, c3Done]);
    assert.deepEqual(threeDone, [{ ...entry3, status: "completed" }]);

    // Works identically when fed pre-merged `command_group` steps (e.g. from `messageRows.patch`).
    const preMerged = mergeGenericCommandSteps([c1Done, c2Done, c3Running]);
    assert.deepEqual(buildLiveActivityPreview(preMerged), threeRunning);

    // Locale switch updates localized countDisplay text while keeping count/split invariant.
    const threeEn = withFallbackLocale("en", () => buildLiveActivityPreview([c1Done, c2Done, c3Running]));
    const cdEn = threeEn[0]?.countDisplay;
    assert.ok(cdEn);
    assert.equal(cdEn.count, 3);
    assert.equal(cdEn.countText, "3");
    assert.equal(cdEn.before + cdEn.countText + cdEn.after, cdEn.text);
    assert.notEqual(cdEn.text, entry3.countDisplay.text);

    // Concurrent running commands MUST stay separate (never falsely merged into 4 commands).
    const c4Concurrent = makeToolStep("c4", cmd("pnpm build"), "running", {
      ordinal: 5,
      createdAt: 3_050,
      updatedAt: 3_050,
    });
    const concurrentRun = buildLiveActivityPreview([c1Done, c2Done, c3Running, c4Concurrent]);
    assert.deepEqual(
      concurrentRun.map((e) => `${e.key}:${e.kind}:${e.countDisplay?.count ?? 1}:${e.status}`),
      ["c1:command_group:2:completed", "c3:tool:1:running", "c4:tool:1:running"],
    );

    // Running command overlapping preceding completed command -> stays separate.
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
    assert.deepEqual(
      buildLiveActivityPreview([cSlow, cOverlapRun]).map((e) => `${e.key}:${e.kind}:${e.status}`),
      ["cSlow:tool:completed", "cOverlap:tool:running"],
    );

    // Abnormal, approved, image-bearing, titled, and concurrent completed commands never merge and carry status labels.
    const failed = makeToolStep("cFail", cmd("false"), "failed", { ordinal: 5, createdAt: 4_000, updatedAt: 4_500 });
    const declined = makeToolStep("cDeny", cmd("rm x"), "declined", { ordinal: 6, createdAt: 5_000, updatedAt: 5_500 });
    const interrupted = makeToolStep("cStop", cmd("sleep 9"), "interrupted", {
      ordinal: 7,
      createdAt: 6_000,
      updatedAt: 6_500,
    });
    const abnormalPreview = buildLiveActivityPreview([failed, declined, interrupted]);
    assert.deepEqual(
      abnormalPreview.map((e) => `${e.key}:${e.status}:${e.statusLabel}`),
      [
        `cFail:failed:${tr("session.toolStatus.failed")}`,
        `cDeny:declined:${tr("session.toolStatus.declined")}`,
        `cStop:interrupted:${tr("session.toolStatus.interrupted")}`,
      ],
    );

    const approved = makeToolStep("cApp", cmd("rm foo"), "completed", {
      ordinal: 8,
      createdAt: 7_000,
      updatedAt: 7_500,
      approval: {
        runtimeInstanceId: null,
        pendingVersion: 1,
        id: "req1",
        threadId: "t1",
        turnId: "turn1",
        ordinal: 8,
        request: { kind: "tool_approval", tool: cmd("rm foo"), reason: null, allowForSession: false },
        status: "answered",
        answer: { kind: "approve", scope: "once" },
        createdAt: 7_000,
        closedAt: 7_100,
      },
    });
    const withImage = makeToolStep("cImg", cmd("screencapture"), "completed", {
      ordinal: 9,
      createdAt: 8_000,
      updatedAt: 8_500,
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
      { ordinal: 10, createdAt: 9_000, updatedAt: 9_500 },
    );
    const par1 = makeToolStep("cPar1", cmd("echo 1"), "completed", {
      ordinal: 11,
      createdAt: 10_000,
      updatedAt: 11_000,
    });
    const par2 = makeToolStep("cPar2", cmd("echo 2"), "completed", {
      ordinal: 12,
      createdAt: 10_200,
      updatedAt: 10_800,
    });

    const merged = mergeGenericCommandSteps([
      c1Done,
      c2Done,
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

    const unmergeablePreview = buildLiveActivityPreview([approved, withImage, titled]);
    assert.deepEqual(
      unmergeablePreview.map((e) => `${e.key}:${e.kind}`),
      ["cApp:tool", "cImg:tool", "cTitled:tool"],
    );
    assert.equal(unmergeablePreview[2]?.label, "检查状态");
  });

  test("temporary reasoning slot uses latest line, ignores empty reasoning, retains after completion, and yields to the next substantive tool", () => {
    // 1) Empty / punctuation-only reasoning does not occupy a preview slot.
    assert.deepEqual(buildLiveActivityPreview([makeLiveReasoningStep("thEmpty", "  \n***\n  ")]), []);

    // 2) Streaming reasoning uses the LAST meaningful line.
    const streaming = buildLiveActivityPreview([
      makeLiveReasoningStep("th1", "**首行标题**\n第二行分析\n第三行准备读取文件"),
    ]);
    assert.equal(streaming.length, 1);
    assert.equal(streaming[0]?.key, "live-reasoning:th1");
    assert.equal(streaming[0]?.kind, "reasoning");
    assert.equal(streaming[0]?.label, "第三行准备读取文件");
    assert.equal(streaming[0]?.status, "running");
    assert.equal(streaming[0]?.reasoningStepKey, "th1");

    // 3) Once reasoning finishes (before next tool starts), it keeps the SAME key and LAST line (never jumps to first line).
    const retained = buildLiveActivityPreview([
      makeReasoningStep("th1", "**首行标题**\n第二行分析\n第三行准备读取文件", 2),
    ]);
    assert.deepEqual(retained, [{ ...streaming[0]!, status: "completed" }]);

    // 4) Next substantive tool starts -> completed reasoning immediately yields its slot (never stays permanently).
    const t1 = makeToolStep("t1", { kind: "other", name: "Read", input: { file_path: "src/a.ts" } }, "running", {
      ordinal: 3,
    });
    const replaced = buildLiveActivityPreview([makeReasoningStep("th1", "**首行标题**\n第三行准备读取文件", 2), t1]);
    assert.deepEqual(
      replaced.map((e) => e.key),
      ["t1"],
    );

    // 5) Historical completed reasoning steps never crowd the 3-row preview; only the newest unreplaced reasoning appears.
    const t1Done = { ...t1, item: { ...t1.item, status: "completed" as const } };
    const t2Done = makeToolStep("t2", { kind: "other", name: "Grep", input: { pattern: "foo" } }, "completed", {
      ordinal: 5,
    });
    const withNewLiveReason = buildLiveActivityPreview([
      makeReasoningStep("th1", "旧思考 1", 1),
      t1Done,
      makeReasoningStep("th2", "旧思考 2", 4),
      t2Done,
      makeLiveReasoningStep("th3", "最新思考"),
    ]);
    assert.deepEqual(
      withNewLiveReason.map((e) => e.key),
      ["t1", "t2", "live-reasoning:th3"],
    );
    assert.ok(withNewLiveReason[0]?.label.includes("src/a.ts"));
    assert.ok(withNewLiveReason[1]?.label.includes("foo"));
    assert.equal(withNewLiveReason[2]?.label, "最新思考");
  });

  test("selectLiveActivityPreview keeps long-running parallel tools alive in chronological order within max 3 slots", () => {
    assert.equal(LIVE_ACTIVITY_PREVIEW_LIMIT, 3);
    assert.deepEqual(
      selectLiveActivityPreview([
        previewEntry("A", "running"),
        previewEntry("B", "completed"),
        previewEntry("C", "completed"),
        previewEntry("D", "completed"),
      ]).map((e) => e.key),
      ["A", "C", "D"],
    );
    assert.deepEqual(
      selectLiveActivityPreview([
        previewEntry("A", "running"),
        previewEntry("B", "running"),
        previewEntry("C", "completed"),
        previewEntry("D", "completed"),
      ]).map((e) => e.key),
      ["A", "B", "D"],
    );
    // >= 3 running tools -> keeps the latest 3 running tools in chronological order.
    assert.deepEqual(
      selectLiveActivityPreview([
        previewEntry("A", "running"),
        previewEntry("B", "running"),
        previewEntry("C", "running"),
        previewEntry("D", "running"),
      ]).map((e) => e.key),
      ["B", "C", "D"],
    );
  });

  test("16ms messageRows hot-patch updates reasoning preview in place without overwriting stable header or running compaction", () => {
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
    assert.ok(ep1?.kind === "episode");
    assert.equal(ep1.summary, tr("conversation.working"));
    assert.equal(ep1.liveActivity?.headline, tr("conversation.working"));
    assert.equal(ep1.liveActivity?.preview[0]?.label, "第一步分析");

    // Same reasoning key -> 16ms hot-patch updates preview entry only; header stays unchanged.
    live.text = "第一步分析\n第二步定位根因";
    const rows2 = memo([state], state, inputs, [live]).rows;
    const ep2 = rows2.find((r) => r.kind === "episode");
    assert.ok(ep2?.kind === "episode");
    assert.equal(ep2.summary, tr("conversation.working"));
    assert.equal(ep2.liveActivity?.headline, tr("conversation.working"));
    assert.equal(ep2.liveActivity?.preview[0]?.label, "第二步定位根因");
    assert.equal(patchLiveActivityPreviewReasoning(undefined, "r1", "x", []), undefined);
    assert.equal(
      patchLiveActivityPreviewReasoning(ep2.liveActivity, "r1", "第二步定位根因", ep2.steps),
      ep2.liveActivity,
    );

    // Running compaction followed by streaming reasoning -> compaction stays an independent superseded milestone,
    // while the work chunk after it renders working state and hot-patches reasoning preview in place.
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
    const cmpRow1 = cmpRows1.find((r) => r.key === "cmp1");
    assert.ok(cmpRow1?.kind === "item" && cmpRow1.item.kind === "context_compaction");
    assert.equal(cmpRow1.compactionSuperseded, true);
    const cmpEp1 = cmpRows1.find((r) => r.kind === "episode");
    assert.ok(cmpEp1?.kind === "episode" && cmpEp1.episodeId === "after:visible:cmp1");
    assert.equal(cmpEp1.summary, tr("conversation.working"));
    assert.deepEqual(
      cmpEp1.liveActivity?.preview.map((p) => p.label),
      ["继续推理"],
    );

    liveCmp.text = "继续推理\n新的思考行";
    const cmpRows2 = memoCmp([stateWithCmp], stateWithCmp, inputsCmp, [liveCmp]).rows;
    const cmpEp2 = cmpRows2.find((r) => r.kind === "episode");
    assert.ok(cmpEp2?.kind === "episode");
    assert.equal(cmpEp2.summary, tr("conversation.working"));
    assert.equal(cmpEp2.liveActivity?.headline, tr("conversation.working"));
    assert.deepEqual(
      cmpEp2.liveActivity?.preview.map((p) => p.label),
      ["新的思考行"],
    );
  });

  test("compaction always stays visible as an independent timeline milestone while command_group preserves ⌘F and ordinals", () => {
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
    assert.deepEqual(findRows(standaloneRows, tr("conversation.contextCompacted")), [1]);

    // Mixed episode with compaction + 2 sequential generic commands + final reply -> compaction stays standalone outside the fold,
    // commands merge inside the post-compaction episode, and ⌘F matches both visible compaction and expanded command_group.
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
    assert.deepEqual(
      mixedRows.map((r) => r.key),
      ["u1", "cmp1", "episode:after:visible:cmp1", "a1"],
    );
    const ep = mixedRows.find((r) => r.kind === "episode");
    assert.ok(ep?.kind === "episode");
    assert.deepEqual(ep.innerKeys, ["c1", "c2"]);
    assert.deepEqual(
      ep.steps.map((s) => s.kind),
      ["command_group"],
    );
    assert.equal(rowOrdinal(ep), 4);
    assert.deepEqual(findRows(mixedRows, tr("conversation.contextCompacted"), { isEpisodeOpen: () => false }), [1]);
    assert.deepEqual(
      findRows(mixedRows, trPlural("tools.command.ranCount.one", "tools.command.ranCount.other", 2), {
        isEpisodeOpen: () => true,
      }),
      [2],
    );
    assert.deepEqual(findRows(mixedRows, "tests-pass", { isEpisodeOpen: () => true }), []);
    assert.deepEqual(
      findRows(mixedRows, "tests-pass", {
        isEpisodeOpen: () => true,
        isCommandGroupOpen: (k) => k === "cmdgroup:c1",
      }),
      [2],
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

    const ranGroupLabel = trPlural("tools.command.ranCount.one", "tools.command.ranCount.other", 2);
    const genericCmdLabel = tr("tools.command.generic");

    const epCollapsed = { isEpisodeOpen: () => false, isCommandGroupOpen: () => true };
    assert.deepEqual(findRows(rows, ranGroupLabel, epCollapsed), []);
    assert.deepEqual(findRows(rows, "echo apple", epCollapsed), []);
    assert.equal(findEpisodeMatchKey(ep, ranGroupLabel, epCollapsed), null);
    assert.equal(findEpisodeMatchKey(ep, "echo banana", epCollapsed), null);

    const groupCollapsed = { isEpisodeOpen: () => true, isCommandGroupOpen: () => false };
    assert.deepEqual(findRows(rows, ranGroupLabel, groupCollapsed), [1]);
    assert.equal(findEpisodeMatchKey(ep, ranGroupLabel, groupCollapsed), "cmdgroup:c1");
    assert.deepEqual(findRows(rows, "echo apple", groupCollapsed), []);
    assert.deepEqual(findRows(rows, "echo banana", groupCollapsed), []);
    assert.equal(findEpisodeMatchKey(ep, "echo banana", groupCollapsed), null);

    const groupOpen = { isEpisodeOpen: () => true, isCommandGroupOpen: (k: string) => k === "cmdgroup:c1" };
    assert.deepEqual(findRows(rows, "zsh -lc", groupOpen), []);
    assert.equal(findEpisodeMatchKey(ep, "zsh -lc", groupOpen), null);
    assert.deepEqual(findRows(rows, genericCmdLabel, groupOpen), []);
    assert.equal(findEpisodeMatchKey(ep, genericCmdLabel, groupOpen), null);

    assert.deepEqual(findRows(rows, ranGroupLabel, groupOpen), [1]);
    assert.equal(findEpisodeMatchKey(ep, ranGroupLabel, groupOpen), "cmdgroup:c1");

    assert.deepEqual(findRows(rows, "echo apple", groupOpen), [1]);
    assert.equal(findEpisodeMatchKey(ep, "echo apple", groupOpen), "c1");
    assert.equal(findEpisodeMatchKey(ep, "echo", groupOpen), "c1");

    assert.deepEqual(findRows(rows, "echo banana", groupOpen), [1]);
    assert.equal(findEpisodeMatchKey(ep, "echo banana", groupOpen), "c2");
    assert.deepEqual(findRows(rows, "banana-out", groupOpen), [1]);
    assert.equal(findEpisodeMatchKey(ep, "banana-out", groupOpen), "c2");
  });

  test("compaction renders as a standalone milestone without redundant trailing working rows while episodeCanExpand reflects steps and checklists", () => {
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

    // Standalone running compaction -> standalone milestone row only, NO redundant episode row.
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
    assert.deepEqual(
      liveOnlyRows.map((r) => r.key),
      ["u1", "cmp1"],
    );
    assert.deepEqual(findRows(liveOnlyRows, tr("conversation.compactingContext")), [1]);

    // Once auto-compaction finishes on a regular running turn -> standalone completed milestone + trailing idle working row.
    const cmpDone: Item = { ...cmpRunning, status: "completed", updatedAt: 3_000 };
    const liveAfterCmpState = fromHistory({
      sequence: 2,
      threadId: "t1",
      turns: [runningTurn],
      items: [userItem, cmpDone],
      requests: [],
      hasMore: false,
    });
    const liveAfterCmpRows = foldEpisodes(
      [
        { kind: "item", key: "u1", item: userItem, turn: runningTurn, liveOutput: null },
        { kind: "item", key: "cmp1", item: cmpDone, turn: runningTurn, liveOutput: null },
      ],
      liveAfterCmpState,
      [],
      [],
    );
    assert.deepEqual(
      liveAfterCmpRows.map((r) => r.key),
      ["u1", "cmp1", "episode:after:visible:cmp1"],
    );
    const liveAfterCmpEp = liveAfterCmpRows[2]!;
    assert.ok(liveAfterCmpEp.kind === "episode" && liveAfterCmpEp.spinning === true);
    assert.equal(liveAfterCmpEp.summary, tr("conversation.working"));
    assert.equal(episodeCanExpand(liveAfterCmpEp), false);
    assert.equal(
      episodeCanExpand({
        ...liveAfterCmpEp,
        checklists: [{ steps: [{ title: "step", status: "in_progress" }], explanation: null, updatedAt: 2_000 }],
      }),
      true,
    );

    // Prior completed read + running compaction -> read work chunk closes cleanly, compaction stands alone below it.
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
    const liveMixedRows = foldEpisodes(
      [
        { kind: "item", key: "u1", item: userItem, turn: runningTurn, liveOutput: null },
        { kind: "item", key: "r1", item: readItem, turn: runningTurn, liveOutput: null },
        { kind: "item", key: "cmp1", item: cmpRunningLater, turn: runningTurn, liveOutput: null },
      ],
      liveMixedState,
      [],
      [],
    );
    assert.deepEqual(
      liveMixedRows.map((r) => r.key),
      ["u1", "episode:u1", "cmp1"],
    );
    const liveMixedEp = liveMixedRows[1]!;
    assert.ok(liveMixedEp.kind === "episode" && liveMixedEp.live === false);
    assert.deepEqual(liveMixedEp.innerKeys, ["r1"]);
    assert.equal(episodeCanExpand(liveMixedEp), true);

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
    // PreTurn compaction + pure text reply -> standalone milestone + reply with NO empty episode fold bar.
    const settledRows = foldEpisodes(
      [
        { kind: "item", key: "u1", item: userItem, turn: doneTurn, liveOutput: null },
        { kind: "item", key: "cmp1", item: cmpDone, turn: doneTurn, liveOutput: null },
        { kind: "item", key: "a1", item: reply, turn: doneTurn, liveOutput: null, end: doneTurn },
      ],
      settledState,
      [],
      [],
    );
    assert.deepEqual(
      settledRows.map((r) => r.key),
      ["u1", "cmp1", "a1"],
    );
    assert.equal(
      settledRows.some((r) => r.kind === "episode"),
      false,
    );
  });

  test("review M1: excludes pending-approval tools from preview/search and preserves blockedToolKeys across 16ms reasoning hot-patches", () => {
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
      text: "run commands",
      resources: [],
      references: [],
      taskId: null,
    };
    const cmdA: Item = {
      id: "cmdA",
      threadId: "t1",
      turnId: "turn1",
      ordinal: 2,
      createdAt: 1_100,
      updatedAt: 1_300,
      kind: "tool_call",
      tool: cmd("pnpm lint"),
      status: "completed",
      output: "ok",
    };
    const blockedCmdTool = cmd("rm -rf /tmp/danger");
    const cmdBBlocked: Item = {
      id: "cmdB",
      threadId: "t1",
      turnId: "turn1",
      ordinal: 3,
      createdAt: 1_400,
      updatedAt: 1_400,
      kind: "tool_call",
      tool: blockedCmdTool,
      status: "running",
      output: null,
    };
    const readCRunning: Item = {
      id: "readC",
      threadId: "t1",
      turnId: "turn1",
      ordinal: 4,
      createdAt: 1_500,
      updatedAt: 1_500,
      kind: "tool_call",
      tool: { kind: "other", name: "Read", input: { file_path: "src/VisibleActive.ts" }, category: "read" },
      status: "running",
      output: null,
    };
    const pendingReq: RuntimeRequestRecord = {
      runtimeInstanceId: null,
      pendingVersion: 1,
      id: "req-block-b",
      threadId: "t1",
      turnId: "turn1",
      ordinal: 3.5,
      request: { kind: "tool_approval", tool: blockedCmdTool, reason: null, allowForSession: false },
      status: "pending",
      answer: null,
      createdAt: 1_410,
      closedAt: null,
    };

    const state = fromHistory({
      sequence: 1,
      threadId: "t1",
      turns: [runningTurn],
      items: [userItem, cmdA, cmdBBlocked, readCRunning],
      requests: [pendingReq],
      hasMore: false,
    });
    const entries = orderedEntries(state);
    const memo = createRowSourceMemo();
    let built = 0;
    const liveReason: LiveItem = {
      threadId: "t1",
      turnId: "turn1",
      itemId: "th1",
      kind: "reasoning",
      text: "   \n  ",
      truncated: false,
    };
    const inputs = {
      state,
      entries,
      tasks: [],
      pending: [pendingReq],
      clearPending: false,
      queue: [],
    };
    const deps = [state, entries, inputs.pending];

    // Initial frame: B is blocked -> excluded from preview, A+B NOT merged, only A & C show.
    const rows0 = memo(deps, state, () => (built++, inputs), [liveReason]).rows;
    assert.equal(built, 1);
    assert.deepEqual(rows0, buildRows(inputs, [liveReason]));
    const ep0 = rows0.find((r) => r.kind === "episode");
    assert.ok(ep0?.kind === "episode");
    assert.equal(ep0.liveActivity?.runningCount, 1);
    assert.deepEqual(
      ep0.liveActivity?.preview.map((e) => `${e.key}:${e.kind}:${e.status}`),
      ["cmdA:tool:completed", "readC:tool:running"],
    );
    assert.ok(ep0.liveActivity?.preview[1]?.label.includes("src/VisibleActive.ts"));

    // 16ms hot-patch from empty reasoning -> readable line must keep blockedToolKeys intact and match buildRows().
    liveReason.text = "先核对审批范围";
    const rows1 = memo(deps, state, () => (built++, inputs), [liveReason]).rows;
    assert.equal(built, 1, "hot-patch did not trigger full rebuild");
    assert.deepEqual(rows1, buildRows(inputs, [liveReason]));
    const ep1 = rows1.find((r) => r.kind === "episode");
    assert.ok(ep1?.kind === "episode");
    assert.equal(ep1.liveActivity?.runningCount, 1);
    assert.deepEqual(
      ep1.liveActivity?.preview.map((e) => `${e.key}:${e.kind}:${e.status}`),
      ["cmdA:tool:completed", "readC:tool:running", "live-reasoning:th1:reasoning:running"],
    );
    assert.equal(ep1.liveActivity?.preview[2]?.label, "先核对审批范围");

    // All-generic-command sequence A (completed) -> B (blocked pending approval) -> C (running generic command):
    // B alone must break the command group so A and C never merge.
    const genericC = makeToolStep("cmdC", cmd("pnpm lint"), "running", {
      ordinal: 3,
      createdAt: 2_000,
      updatedAt: 2_000,
    });
    const splitActivity = projectLiveEpisodeActivity(
      [
        makeToolStep("cmdA", cmd("pnpm test"), "completed", { ordinal: 1, createdAt: 1_000, updatedAt: 1_200 }),
        makeToolStep("cmdB", cmd("rm -rf /tmp/demo"), "running", { ordinal: 2, createdAt: 1_500, updatedAt: 1_500 }),
        genericC,
      ],
      {
        hasActivelyRunningTurn: true,
        runningTaskCount: 0,
        pendingTaskCount: 0,
        hasStreamingReply: false,
        hasStreamingCommentary: false,
        hasPendingRequest: true,
        pendingApprovalTools: [cmd("rm -rf /tmp/demo")],
        fallbackSummary: () => "fallback",
      },
    );
    assert.equal(splitActivity.runningCount, 1);
    assert.deepEqual(
      splitActivity.preview.map((e) => `${e.key}:${e.kind}:${e.status}`),
      ["cmdA:tool:completed", "cmdC:tool:running"],
    );

    // Non-generic blocked tool (file_change) must stay out of preview AND collapsed ⌘F searchableText.
    const blockedEditTool: ToolCall = {
      kind: "file_change",
      changes: [{ path: "src/BlockedSecret.ts", change: "modify" }],
    };
    const blockedEditItem: Item = {
      id: "editBlocked",
      threadId: "t1",
      turnId: "turn1",
      ordinal: 2,
      createdAt: 1_200,
      updatedAt: 1_200,
      kind: "tool_call",
      tool: blockedEditTool,
      status: "running",
      output: null,
    };
    const editApprovalReq: RuntimeRequestRecord = {
      ...pendingReq,
      id: "req-edit",
      request: { kind: "tool_approval", tool: blockedEditTool, reason: null, allowForSession: false },
    };
    const editState = fromHistory({
      sequence: 2,
      threadId: "t1",
      turns: [runningTurn],
      items: [userItem, blockedEditItem, readCRunning],
      requests: [editApprovalReq],
      hasMore: false,
    });
    const editRows = buildRows(
      {
        state: editState,
        entries: orderedEntries(editState),
        tasks: [],
        pending: [editApprovalReq],
        clearPending: false,
        queue: [],
      },
      [],
    );
    const editEp = editRows.find((r) => r.kind === "episode");
    assert.ok(editEp?.kind === "episode");
    assert.deepEqual(
      editEp.liveActivity?.preview.map((e) => e.key),
      ["readC"],
    );
    const collapsedSearch = rowSearchableText(editEp, { isEpisodeOpen: () => false });
    assert.ok(collapsedSearch.includes("src/VisibleActive.ts"));
    assert.equal(collapsedSearch.includes("BlockedSecret.ts"), false);
  });

  test("review M2: resource-bearing tools moved to outsideAfter remain substantive boundaries (no reasoning resurrection or cross-image command merge)", () => {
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
      text: "check screenshot",
      resources: [],
      references: [],
      taskId: null,
    };
    const shot: ArtifactRef = {
      environmentId: "env",
      artifactId: "art",
      revisionId: "rev1",
      manifestId: "m1",
      entryPath: "shot.png",
      artifactKind: "image",
      kind: "artifact_revision",
      title: "shot.png",
      mime: "image/png",
      size: 64,
    };

    // (a) Completed reasoning R -> view_image running -> view_image completes with image resource (moved to outsideAfter).
    const reasonDone: Item = {
      id: "rPrev",
      threadId: "t1",
      turnId: "turn1",
      ordinal: 2,
      createdAt: 1_100,
      updatedAt: 1_200,
      kind: "reasoning",
      text: "准备查看截图",
    };
    const viewImgRunning: Item = {
      id: "imgTool",
      threadId: "t1",
      turnId: "turn1",
      ordinal: 3,
      createdAt: 1_300,
      updatedAt: 1_300,
      kind: "tool_call",
      tool: { kind: "other", name: "view_image", input: { path: "shot.png" }, category: "image" },
      status: "running",
      output: null,
    };
    const stateRunningImg = fromHistory({
      sequence: 1,
      threadId: "t1",
      turns: [runningTurn],
      items: [userItem, reasonDone, viewImgRunning],
      requests: [],
      hasMore: false,
    });
    const rowsRunningImg = buildRows(
      {
        state: stateRunningImg,
        entries: orderedEntries(stateRunningImg),
        tasks: [],
        pending: [],
        clearPending: false,
        queue: [],
      },
      [],
    );
    const epRunningImg = rowsRunningImg.find((r) => r.kind === "episode");
    assert.ok(epRunningImg?.kind === "episode");
    assert.deepEqual(
      epRunningImg.liveActivity?.preview.map((e) => e.key),
      ["imgTool"],
    );

    const viewImgDone: Item = {
      ...viewImgRunning,
      status: "completed",
      updatedAt: 1_500,
      resources: [shot],
    };
    const stateDoneImg = fromHistory({
      sequence: 2,
      threadId: "t1",
      turns: [runningTurn],
      items: [userItem, reasonDone, viewImgDone],
      requests: [],
      hasMore: false,
    });
    const rowsDoneImg = buildRows(
      {
        state: stateDoneImg,
        entries: orderedEntries(stateDoneImg),
        tasks: [],
        pending: [],
        clearPending: false,
        queue: [],
      },
      [],
    );
    const epDoneImg = rowsDoneImg.find((r) => r.kind === "episode");
    assert.ok(epDoneImg?.kind === "episode");
    assert.deepEqual(
      epDoneImg.liveActivity?.preview,
      [],
      "old completed reasoning must NOT resurrect after image tool",
    );
    assert.ok(
      rowsDoneImg.some((r) => r.kind === "item" && r.key === "imgTool"),
      "completed image tool stays independently visible outsideAfter",
    );

    // (b) Generic cmd A -> completed image tool -> generic cmd B + 16ms empty->readable reasoning hot-patch.
    const cmdA: Item = {
      id: "cmdA",
      threadId: "t1",
      turnId: "turn1",
      ordinal: 2,
      createdAt: 1_100,
      updatedAt: 1_200,
      kind: "tool_call",
      tool: cmd("pnpm lint"),
      status: "completed",
      output: "ok",
    };
    const cmdB: Item = {
      id: "cmdB",
      threadId: "t1",
      turnId: "turn1",
      ordinal: 4,
      createdAt: 1_600,
      updatedAt: 1_600,
      kind: "tool_call",
      tool: cmd("pnpm test"),
      status: "running",
      output: null,
    };
    const stateAcrossImg = fromHistory({
      sequence: 3,
      threadId: "t1",
      turns: [runningTurn],
      items: [userItem, cmdA, viewImgDone, cmdB],
      requests: [],
      hasMore: false,
    });
    const entriesAcrossImg = orderedEntries(stateAcrossImg);
    const inputsAcross = {
      state: stateAcrossImg,
      entries: entriesAcrossImg,
      tasks: [],
      pending: [],
      clearPending: false,
      queue: [],
    };
    const memoAcross = createRowSourceMemo();
    let builtAcross = 0;
    const liveReason: LiveItem = {
      threadId: "t1",
      turnId: "turn1",
      itemId: "thAfter",
      kind: "reasoning",
      text: "",
      truncated: false,
    };
    const rowsAcross0 = memoAcross([stateAcrossImg], stateAcrossImg, () => (builtAcross++, inputsAcross), [
      liveReason,
    ]).rows;
    assert.equal(builtAcross, 1);
    const epAcross0 = rowsAcross0.find((r) => r.kind === "episode");
    assert.ok(epAcross0?.kind === "episode");
    assert.deepEqual(
      epAcross0.liveActivity?.preview.map((e) => `${e.key}:${e.kind}:${e.status}`),
      ["cmdA:tool:completed", "cmdB:tool:running"],
      "commands separated by an outsideAfter image tool must NEVER merge into 2 commands",
    );

    // Hot-patching reasoning from empty -> non-empty keeps the external_boundary intact and matches buildRows().
    liveReason.text = "核对截图后的测试结果";
    const rowsAcross1 = memoAcross([stateAcrossImg], stateAcrossImg, () => (builtAcross++, inputsAcross), [
      liveReason,
    ]).rows;
    assert.equal(builtAcross, 1);
    assert.deepEqual(rowsAcross1, buildRows(inputsAcross, [liveReason]));
    const epAcross1 = rowsAcross1.find((r) => r.kind === "episode");
    assert.ok(epAcross1?.kind === "episode");
    assert.deepEqual(
      epAcross1.liveActivity?.preview.map((e) => `${e.key}:${e.kind}`),
      ["cmdA:tool", "cmdB:tool", "live-reasoning:thAfter:reasoning"],
    );
    assert.equal(epAcross1.liveActivity?.preview[2]?.label, "核对截图后的测试结果");

    // (c) Multi-segment episode (pre-wave & post-wave) also preserves outsideAfter boundary in both chunks.
    const task1: Task = {
      id: "k1",
      requesterThreadId: "t1",
      childThreadId: "child-k1",
      title: "Review",
      task: "Review",
      context: null,
      projectId: null,
      target: CODEX,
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
      startedAt: 1_550,
      workMs: 0,
      resultTurnId: null,
      ordinal: 5,
      number: 1,
      waveId: "u1",
      waveTitle: "u1",
      waveStartedAt: 1_000,
      createdAt: 1_550,
      updatedAt: 1_550,
      completedAt: null,
    };
    const postCmd1: Item = {
      id: "postC1",
      threadId: "t1",
      turnId: "turn1",
      ordinal: 6,
      createdAt: 2_000,
      updatedAt: 2_100,
      kind: "tool_call",
      tool: cmd("echo 1"),
      status: "completed",
      output: "1",
    };
    const postImg: Item = {
      ...viewImgDone,
      id: "postImg",
      ordinal: 7,
      createdAt: 2_200,
      updatedAt: 2_300,
    };
    const postCmd2: Item = {
      id: "postC2",
      threadId: "t1",
      turnId: "turn1",
      ordinal: 8,
      createdAt: 2_400,
      updatedAt: 2_400,
      kind: "tool_call",
      tool: cmd("echo 2"),
      status: "running",
      output: null,
    };
    const multiState = fromHistory({
      sequence: 4,
      threadId: "t1",
      turns: [runningTurn],
      items: [userItem, cmdA, viewImgDone, cmdB, postCmd1, postImg, postCmd2],
      requests: [],
      hasMore: false,
    });
    const multiRows = buildRows(
      {
        state: multiState,
        entries: orderedEntries(multiState),
        tasks: [task1],
        pending: [],
        clearPending: false,
        queue: [],
      },
      [],
    );
    const preEp = multiRows.find((r) => r.kind === "episode" && r.episodeId === "u1");
    const postEp = multiRows.find((r) => r.kind === "episode" && r.episodeId === "after:task:k1");
    assert.ok(preEp?.kind === "episode" && postEp?.kind === "episode");
    assert.deepEqual(
      preEp.liveActivity?.preview.map((e) => `${e.key}:${e.kind}`),
      ["cmdA:tool", "cmdB:tool"],
    );
    assert.deepEqual(
      postEp.liveActivity?.preview.map((e) => `${e.key}:${e.kind}`),
      ["postC1:tool", "postC2:tool"],
    );
  });

  test("review S2: unifies temporary reasoning slot after lastSubstantiveIdx and preserves preceding readable reasoning over newly opened empty reasoning", () => {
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
      text: "check reasoning",
      resources: [],
      references: [],
      taskId: null,
    };

    // (a) Earlier unclosed live_reasoning R (recorded empty at ordinal 2) before running tool C (ordinal 3):
    //     late delta arriving on R MUST NOT jump back into preview, matching full buildRows().
    const emptyRecordedR: Item = {
      id: "rEarly",
      threadId: "t1",
      turnId: "turn1",
      ordinal: 2,
      createdAt: 1_100,
      updatedAt: 1_100,
      kind: "reasoning",
      text: "",
    };
    const runningToolC: Item = {
      id: "toolC",
      threadId: "t1",
      turnId: "turn1",
      ordinal: 3,
      createdAt: 1_200,
      updatedAt: 1_200,
      kind: "tool_call",
      tool: { kind: "other", name: "Read", input: { file_path: "src/app.ts" }, category: "read" },
      status: "running",
      output: null,
    };
    const stateA = fromHistory({
      sequence: 1,
      threadId: "t1",
      turns: [runningTurn],
      items: [userItem, emptyRecordedR, runningToolC],
      requests: [],
      hasMore: false,
    });
    const entriesA = orderedEntries(stateA);
    const inputsA = { state: stateA, entries: entriesA, tasks: [], pending: [], clearPending: false, queue: [] };
    const memoA = createRowSourceMemo();
    let builtA = 0;
    const liveEarly: LiveItem = {
      threadId: "t1",
      turnId: "turn1",
      itemId: "rEarly",
      kind: "reasoning",
      text: "",
      truncated: false,
    };
    const rowsA0 = memoA([stateA], stateA, () => (builtA++, inputsA), [liveEarly]).rows;
    assert.equal(builtA, 1);
    assert.deepEqual(rowsA0, buildRows(inputsA, [liveEarly]));
    const epA0 = rowsA0.find((r) => r.kind === "episode");
    assert.ok(epA0?.kind === "episode");
    assert.equal(epA0.liveActivity?.previewContext?.eligibleReasoningKeys.has("rEarly"), false);
    liveEarly.text = "迟到的早期思考";
    const rowsA1 = memoA([stateA], stateA, () => (builtA++, inputsA), [liveEarly]).rows;
    assert.equal(builtA, 1);
    assert.deepEqual(rowsA1, buildRows(inputsA, [liveEarly]));
    const epA1 = rowsA1.find((r) => r.kind === "episode");
    assert.ok(epA1?.kind === "episode");
    assert.strictEqual(
      epA1.liveActivity,
      epA0.liveActivity,
      "ineligible early live_reasoning short-circuits in O(1) without rebuilding liveActivity",
    );
    assert.deepEqual(
      epA1.liveActivity?.preview.map((e) => e.key),
      ["toolC"],
      "earlier unclosed live_reasoning before toolC must not insert into preview",
    );

    // (b) Tool A -> readable completed reasoning R1 -> newly opened empty live_reasoning R2:
    //     keeps R1 visible until R2 produces its first readable line, then transitions cleanly via hot-patch.
    const doneToolA: Item = {
      id: "toolA",
      threadId: "t1",
      turnId: "turn1",
      ordinal: 2,
      createdAt: 1_100,
      updatedAt: 1_200,
      kind: "tool_call",
      tool: { kind: "other", name: "Read", input: { file_path: "src/routes.ts" }, category: "read" },
      status: "completed",
      output: null,
    };
    const readableR1: Item = {
      id: "r1",
      threadId: "t1",
      turnId: "turn1",
      ordinal: 3,
      createdAt: 1_300,
      updatedAt: 1_400,
      kind: "reasoning",
      text: "先核对路由配置",
    };
    const stateB = fromHistory({
      sequence: 2,
      threadId: "t1",
      turns: [runningTurn],
      items: [userItem, doneToolA, readableR1],
      requests: [],
      hasMore: false,
    });
    const entriesB = orderedEntries(stateB);
    const inputsB = { state: stateB, entries: entriesB, tasks: [], pending: [], clearPending: false, queue: [] };
    const memoB = createRowSourceMemo();
    let builtB = 0;
    const liveR2: LiveItem = {
      threadId: "t1",
      turnId: "turn1",
      itemId: "r2",
      kind: "reasoning",
      text: "   ",
      truncated: false,
    };
    const rowsB0 = memoB([stateB], stateB, () => (builtB++, inputsB), [liveR2]).rows;
    assert.equal(builtB, 1);
    assert.deepEqual(rowsB0, buildRows(inputsB, [liveR2]));
    const epB0 = rowsB0.find((r) => r.kind === "episode");
    assert.ok(epB0?.kind === "episode");
    assert.deepEqual(
      epB0.liveActivity?.preview.map((e) => `${e.key}:${e.status}`),
      ["toolA:completed", "live-reasoning:r1:completed"],
    );
    assert.ok(epB0.liveActivity?.preview[0]?.label.includes("src/routes.ts"));
    assert.equal(epB0.liveActivity?.preview[1]?.label, "先核对路由配置");

    liveR2.text = "再核对权限边界";
    const rowsB1 = memoB([stateB], stateB, () => (builtB++, inputsB), [liveR2]).rows;
    assert.equal(builtB, 1);
    assert.deepEqual(rowsB1, buildRows(inputsB, [liveR2]));
    const epB1 = rowsB1.find((r) => r.kind === "episode");
    assert.ok(epB1?.kind === "episode");
    assert.deepEqual(
      epB1.liveActivity?.preview.map((e) => `${e.key}:${e.status}`),
      ["toolA:completed", "live-reasoning:r2:running"],
    );
    assert.equal(epB1.liveActivity?.preview[1]?.label, "再核对权限边界");

    // (c) New live_reasoning started AFTER running tool C displays normally alongside C.
    const stateC = fromHistory({
      sequence: 3,
      threadId: "t1",
      turns: [runningTurn],
      items: [userItem, runningToolC],
      requests: [],
      hasMore: false,
    });
    const liveAfterC: LiveItem = {
      threadId: "t1",
      turnId: "turn1",
      itemId: "rAfterC",
      kind: "reasoning",
      text: "等待读取返回并规划下一步",
      truncated: false,
    };
    const rowsC = buildRows(
      { state: stateC, entries: orderedEntries(stateC), tasks: [], pending: [], clearPending: false, queue: [] },
      [liveAfterC],
    );
    const epC = rowsC.find((r) => r.kind === "episode");
    assert.ok(epC?.kind === "episode");
    assert.deepEqual(
      epC.liveActivity?.preview.map((e) => e.key),
      ["toolC", "live-reasoning:rAfterC"],
    );
    assert.ok(epC.liveActivity?.preview[0]?.label.includes("src/app.ts"));
    assert.equal(epC.liveActivity?.preview[1]?.label, "等待读取返回并规划下一步");
  });
});
