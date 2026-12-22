import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ArtifactRef, Item, LiveItem, RuntimeRequestRecord, ToolCall, Turn } from "@suco/protocol";
import { classifyToolActivity } from "./activityClassifier.ts";
import { type EpisodeStep, findRows, fromHistory, orderedEntries } from "./conversation.ts";
import { foldEpisodes } from "./episodes.ts";
import {
  liveActivityEntryIcon,
  patchLiveActivityHeadline,
  projectLiveEpisodeActivity,
  selectLiveActivityTail,
  type LiveActivityEntry,
} from "./liveActivity.ts";
import { createRowSourceMemo } from "./messageRows.ts";

const CODEX = { provider: "codex", model: "gpt-6.2-sol", effort: null, speed: null, ultracode: false } as const;

function makeToolStep(
  id: string,
  tool: ToolCall,
  status: "running" | "completed" | "failed" = "completed",
): Extract<EpisodeStep, { kind: "tool" }> {
  return {
    kind: "tool",
    key: id,
    liveOutput: null,
    item: {
      id,
      threadId: "t1",
      turnId: "turn1",
      ordinal: 1,
      createdAt: 1_000,
      updatedAt: 1_500,
      kind: "tool_call",
      tool,
      status,
      output: null,
    },
  };
}

describe("liveActivity", () => {
  test("selectLiveActivityTail prioritizes running items and fills up to 3 in chronological order", () => {
    const entries: LiveActivityEntry[] = [
      { key: "1", action: "read", icon: "rules", label: "读取 a.ts", status: "completed" },
      { key: "2", action: "search", icon: "search", label: "搜索 foo", status: "completed" },
      { key: "3", action: "read", icon: "rules", label: "读取 b.ts", status: "running" },
      { key: "4", action: "web", icon: "globe", label: "搜索 NSH", status: "completed" },
      { key: "5", action: "research", icon: "search", label: "调研：渲染路径", status: "running" },
    ];
    assert.deepEqual(
      selectLiveActivityTail(entries).map((e) => e.key),
      ["3", "4", "5"],
    );

    const fourRunning: LiveActivityEntry[] = [
      { key: "1", action: "read", icon: "rules", label: "a", status: "running" },
      { key: "2", action: "read", icon: "rules", label: "b", status: "running" },
      { key: "3", action: "read", icon: "rules", label: "c", status: "running" },
      { key: "4", action: "read", icon: "rules", label: "d", status: "running" },
    ];
    assert.deepEqual(
      selectLiveActivityTail(fourRunning).map((e) => e.key),
      ["2", "3", "4"],
    );
  });

  test("switches cleanly between ThinkingOrb mode and semantic tool icon mode while keeping Scheme 2 tail", () => {
    const readDone = makeToolStep(
      "c1",
      { kind: "other", name: "Read", input: { file_path: "src/EpisodeRow.tsx" }, category: "read" },
      "completed",
    );
    const searchDone = makeToolStep(
      "c2",
      {
        kind: "command",
        command: "rg foo src",
        cwd: null,
        title: "Search foo references",
        actions: [{ type: "search", query: "foo", path: "src" }],
      },
      "completed",
    );
    const webRunning = makeToolStep("c3", { kind: "web_search", query: "NSH ScrollView" }, "running");

    // 1) Active tool call -> working mode with semantic globe icon + 3-item tail
    const working = projectLiveEpisodeActivity([readDone, searchDone, webRunning], {
      hasActivelyRunningTurn: true,
      runningTaskCount: 0,
      pendingTaskCount: 0,
      hasStreamingReply: false,
      hasStreamingCommentary: false,
      hasPendingRequest: false,
      fallbackSummary: () => "fallback",
    });
    assert.equal(working.mode, "working");
    assert.equal(working.action, "web");
    assert.equal(working.icon, "globe");
    assert.equal(working.headline, "搜索网页");
    assert.equal(working.runningCount, 1);
    assert.equal(working.spinning, true);
    assert.deepEqual(
      working.tail.map((t) => [t.key, t.status, t.label]),
      [
        ["c1", "completed", "读取 src/EpisodeRow.tsx"],
        ["c2", "completed", "Search foo references"],
        ["c3", "running", "搜索 NSH ScrollView"],
      ],
    );

    // 2) After tools finish, model enters live reasoning -> ThinkingOrb mode (`icon: null`), tail still shows last 3 actions
    const liveReason: EpisodeStep = {
      kind: "live_reasoning",
      key: "r1",
      live: {
        threadId: "t1",
        turnId: "turn1",
        itemId: "r1",
        kind: "reasoning",
        text: "对比各家 Provider 的工具调用差异",
        truncated: false,
      },
    };
    const webDone = makeToolStep("c3", { kind: "web_search", query: "NSH ScrollView" }, "completed");
    const thinking = projectLiveEpisodeActivity([readDone, searchDone, webDone, liveReason], {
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
    assert.equal(thinking.headline, "思考：对比各家 Provider 的工具调用差异");
    assert.equal(thinking.runningCount, 0);
    assert.equal(thinking.spinning, true);
    assert.equal(thinking.tail.length, 3);

    // 3) Streaming final reply or pending approval hides the live tail
    const replying = projectLiveEpisodeActivity([readDone, searchDone, webDone], {
      hasActivelyRunningTurn: true,
      runningTaskCount: 0,
      pendingTaskCount: 0,
      hasStreamingReply: true,
      hasStreamingCommentary: false,
      hasPendingRequest: false,
      fallbackSummary: () => "3 步操作",
    });
    assert.deepEqual(replying.tail, []);
    assert.equal(replying.spinning, false);

    // Pending approval on a running command must NOT report `mode: "working"` / terminal icon.
    const dangerousCmd: ToolCall = { kind: "command", command: "rm -rf /tmp/demo", cwd: null };
    const pendingRunningCmd = makeToolStep("cDanger", dangerousCmd, "running");
    const awaitingApproval = projectLiveEpisodeActivity([readDone, pendingRunningCmd], {
      hasActivelyRunningTurn: true,
      runningTaskCount: 0,
      pendingTaskCount: 0,
      hasStreamingReply: false,
      hasStreamingCommentary: false,
      hasPendingRequest: true,
      pendingApprovalTools: [dangerousCmd],
      fallbackSummary: () => "读取文件",
    });
    assert.equal(awaitingApproval.mode, "thinking");
    assert.equal(awaitingApproval.icon, null);
    assert.equal(awaitingApproval.headline, "读取文件");
    assert.equal(awaitingApproval.spinning, false);
    assert.deepEqual(awaitingApproval.tail, []);

    // Pending approval + active delegation running in parallel -> reports waiting on delegation, not running command.
    const awaitingWithDelegation = projectLiveEpisodeActivity([readDone, pendingRunningCmd], {
      hasActivelyRunningTurn: true,
      runningTaskCount: 1,
      pendingTaskCount: 0,
      hasStreamingReply: false,
      hasStreamingCommentary: false,
      hasPendingRequest: true,
      pendingApprovalTools: [dangerousCmd],
      fallbackSummary: () => "读取文件",
    });
    assert.equal(awaitingWithDelegation.mode, "waiting");
    assert.equal(awaitingWithDelegation.icon, null);
    assert.equal(awaitingWithDelegation.headline, "等待委派回复");
    assert.equal(awaitingWithDelegation.spinning, true);

    // Parallel safe tool actually executing alongside an unapproved command still shows the safe tool as working.
    const parallelRead = makeToolStep(
      "cReadNow",
      { kind: "other", name: "Read", input: { file_path: "src/app.ts" }, category: "read" },
      "running",
    );
    const parallelMixed = projectLiveEpisodeActivity([parallelRead, pendingRunningCmd], {
      hasActivelyRunningTurn: true,
      runningTaskCount: 0,
      pendingTaskCount: 0,
      hasStreamingReply: false,
      hasStreamingCommentary: false,
      hasPendingRequest: true,
      pendingApprovalTools: [dangerousCmd],
      fallbackSummary: () => "读取文件",
    });
    assert.equal(parallelMixed.mode, "working");
    assert.equal(parallelMixed.action, "read");
    assert.equal(parallelMixed.icon, "rules");
    assert.equal(parallelMixed.runningCount, 1);

    // Unmatched pending command approval (permission-first, tool_call not emitted yet) must NOT hide an unrelated running Read.
    const permissionFirstParallel = projectLiveEpisodeActivity([parallelRead], {
      hasActivelyRunningTurn: true,
      runningTaskCount: 0,
      pendingTaskCount: 0,
      hasStreamingReply: false,
      hasStreamingCommentary: false,
      hasPendingRequest: true,
      pendingApprovalTools: [{ kind: "command", command: "touch b", cwd: null }],
      fallbackSummary: () => "读取文件",
    });
    assert.equal(permissionFirstParallel.mode, "working");
    assert.equal(permissionFirstParallel.action, "read");
    assert.equal(permissionFirstParallel.icon, "rules");
    assert.equal(permissionFirstParallel.runningCount, 1);
    assert.equal(permissionFirstParallel.spinning, true);
  });

  test("externalizes completed image tools while keeping collapsed live tail searchable by ⌘F", () => {
    const runningTurn: Turn = {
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
    };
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
    const userItem: Item = {
      id: "u1",
      threadId: "t1",
      turnId: "turn1",
      ordinal: 1,
      createdAt: 1_000,
      updatedAt: 1_000,
      kind: "user_message",
      origin: "user",
      text: "检查页面",
      resources: [],
      references: [],
      taskId: null,
    };
    const readItem: Item = {
      id: "cRead",
      threadId: "t1",
      turnId: "turn1",
      ordinal: 2,
      createdAt: 2_000,
      updatedAt: 2_500,
      kind: "tool_call",
      tool: { kind: "other", name: "Read", input: { file_path: "src/EpisodeRow.tsx" }, category: "read" },
      status: "completed",
      output: null,
    };
    const imageItem: Item = {
      id: "cImg",
      threadId: "t1",
      turnId: "turn1",
      ordinal: 3,
      createdAt: 3_000,
      updatedAt: 3_500,
      kind: "tool_call",
      tool: { kind: "other", name: "view_image", input: { path: "shot.png" }, category: "image" },
      status: "completed",
      output: null,
      resources: [shot],
    };
    const state = fromHistory({
      sequence: 1,
      threadId: "t1",
      turns: [runningTurn],
      items: [userItem, readItem, imageItem],
      requests: [],
      hasMore: false,
    });
    const rows = foldEpisodes(
      [
        { kind: "item", key: "u1", item: userItem, turn: runningTurn, liveOutput: null },
        { kind: "item", key: "cRead", item: readItem, turn: runningTurn, liveOutput: null },
        { kind: "item", key: "cImg", item: imageItem, turn: runningTurn, liveOutput: null },
      ],
      state,
      [],
      [],
    );
    const ep = rows.find((r) => r.kind === "episode");
    assert.ok(ep?.kind === "episode" && ep.liveActivity);
    // Completed image tool stays rendered directly outside the fold while the remaining tail stays searchable via ⌘F.
    assert.ok(rows.some((r) => r.kind === "item" && r.item.id === "cImg"));
    assert.deepEqual(findRows(rows, "EpisodeRow.tsx", { isEpisodeOpen: () => false }), [1]);

    // Pending approval in thread (ComposerDock) prevents running command from appearing as executing in foldEpisodes.
    const dangerCmd: ToolCall = { kind: "command", command: "rm -rf /tmp/demo", cwd: null };
    const dangerItem: Item = {
      id: "cDanger",
      threadId: "t1",
      turnId: "turn1",
      ordinal: 4,
      createdAt: 4_000,
      updatedAt: 4_000,
      kind: "tool_call",
      tool: dangerCmd,
      status: "running",
      output: null,
    };
    const pendingReq: RuntimeRequestRecord = {
      runtimeInstanceId: null,
      pendingVersion: 1,
      id: "req1",
      threadId: "t1",
      turnId: "turn1",
      ordinal: 5,
      request: { kind: "tool_approval", tool: dangerCmd, reason: null, allowForSession: false },
      status: "pending",
      answer: null,
      createdAt: 5_000,
      closedAt: null,
    };
    const pendingState = fromHistory({
      sequence: 2,
      threadId: "t1",
      turns: [runningTurn],
      items: [userItem, readItem, dangerItem],
      requests: [pendingReq],
      hasMore: false,
    });
    const pendingRows = foldEpisodes(
      [
        { kind: "item", key: "u1", item: userItem, turn: runningTurn, liveOutput: null },
        { kind: "item", key: "cRead", item: readItem, turn: runningTurn, liveOutput: null },
        { kind: "item", key: "cDanger", item: dangerItem, turn: runningTurn, liveOutput: null },
      ],
      pendingState,
      [],
      [pendingReq],
    );
    const pendingEp = pendingRows.find((r) => r.kind === "episode");
    assert.ok(pendingEp?.kind === "episode" && pendingEp.liveActivity);
    assert.equal(pendingEp.liveActivity.mode, "thinking");
    assert.equal(pendingEp.liveActivity.icon, null);
    assert.equal(pendingEp.liveActivity.spinning, false);
    assert.deepEqual(pendingEp.liveActivity.tail, []);
  });

  test("messageRows streaming live_reasoning patch keeps liveActivity.headline in sync", () => {
    const runningTurn: Turn = {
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
    };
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
    assert.ok(ep1?.kind === "episode" && ep1.liveActivity?.headline === "思考：第一步分析");

    // Mutate live reasoning text in place (same shape -> fast 16ms patch path).
    live.text = "第一步分析\n第二步定位根因";
    const rows2 = memo([state], state, inputs, [live]).rows;
    const ep2 = rows2.find((r) => r.kind === "episode");
    assert.ok(ep2?.kind === "episode");
    assert.equal(ep2.summary, "思考：第二步定位根因");
    assert.equal(ep2.liveActivity?.headline, "思考：第二步定位根因");

    // Helper no-ops cleanly on identical headline or undefined.
    assert.equal(patchLiveActivityHeadline(undefined, "x"), undefined);
    assert.equal(patchLiveActivityHeadline(ep2.liveActivity, "思考：第二步定位根因"), ep2.liveActivity);
  });

  test("native subagents (Antigravity invoke_subagent / Codex spawn_agent) never show Suco waiting-delegation wording", () => {
    const agySubagent = makeToolStep(
      "ag1",
      {
        kind: "other",
        name: "invoke_subagent",
        input: { TypeName: "self", Role: "M2-A Worker", Prompt: "Build journal" },
        title: "M2-A Worker",
        category: "agent",
      },
      "running",
    );
    const agyLive = projectLiveEpisodeActivity([agySubagent], {
      hasActivelyRunningTurn: true,
      runningTaskCount: 0,
      pendingTaskCount: 0,
      hasStreamingReply: false,
      hasStreamingCommentary: false,
      hasPendingRequest: false,
      fallbackSummary: () => "fallback",
    });
    assert.equal(agyLive.mode, "working");
    assert.equal(agyLive.action, "subagent");
    assert.equal(agyLive.headline, "启动子 Agent");

    const codexSubagent = makeToolStep(
      "cx1",
      {
        kind: "other",
        name: "spawn_agent",
        input: { prompt: "Audit storage", model: "gpt-6.3-astra", reasoningEffort: "high" },
      },
      "running",
    );
    const codexLive = projectLiveEpisodeActivity([codexSubagent], {
      hasActivelyRunningTurn: true,
      runningTaskCount: 0,
      pendingTaskCount: 0,
      hasStreamingReply: false,
      hasStreamingCommentary: false,
      hasPendingRequest: false,
      fallbackSummary: () => "fallback",
    });
    assert.equal(codexLive.mode, "working");
    assert.equal(codexLive.action, "subagent");
    assert.equal(codexLive.headline, "启动子 Agent");
  });

  test("liveActivityEntryIcon keeps every tool's semantic icon on completion and uses alertCircle on failure", () => {
    const cases: Array<{ tool: ToolCall; expectedIcon: string }> = [
      {
        tool: { kind: "other", name: "spawn_agent", input: { agentPath: "/root/first" } },
        expectedIcon: "subagent",
      },
      {
        tool: {
          kind: "other",
          name: "invoke_subagent",
          input: { TypeName: "research", Role: "Sunset Poet" },
          category: "agent",
        },
        expectedIcon: "search",
      },
      {
        tool: {
          kind: "other",
          name: "invoke_subagent",
          input: { TypeName: "self", Role: "Worker" },
          category: "agent",
        },
        expectedIcon: "subagent",
      },
      {
        tool: { kind: "other", name: "Agent", input: { subagent_type: "Explore", description: "Check layout" } },
        expectedIcon: "search",
      },
      {
        tool: { kind: "other", name: "Read", input: { file_path: "src/app.ts" }, category: "read" },
        expectedIcon: "rules",
      },
      {
        tool: { kind: "command", command: "pnpm test", cwd: null },
        expectedIcon: "terminal",
      },
      {
        tool: { kind: "file_change", changes: [{ path: "src/app.ts", change: "modify" }] },
        expectedIcon: "diff",
      },
      {
        tool: {
          kind: "command",
          command: "rg foo src",
          cwd: null,
          actions: [{ type: "search", query: "foo", path: "src" }],
        },
        expectedIcon: "search",
      },
      {
        tool: { kind: "web_search", query: "Suco" },
        expectedIcon: "globe",
      },
      {
        tool: { kind: "mcp", server: "suco", tool: "read_artifact", input: {} },
        expectedIcon: "tool",
      },
    ];
    for (const { tool, expectedIcon } of cases) {
      const classified = classifyToolActivity(tool);
      assert.equal(liveActivityEntryIcon({ icon: classified.icon, status: "running" }), expectedIcon);
      assert.equal(liveActivityEntryIcon({ icon: classified.icon, status: "completed" }), expectedIcon);
      assert.equal(liveActivityEntryIcon({ icon: classified.icon, status: "failed" }), "alertCircle");
      assert.equal(liveActivityEntryIcon({ icon: classified.icon, status: "declined" }), "info");
      assert.equal(liveActivityEntryIcon({ icon: classified.icon, status: "interrupted" }), "info");
    }
  });
});
