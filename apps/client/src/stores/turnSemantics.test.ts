import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type {
  ContextCompactionStatus,
  Item,
  LiveItem,
  RuntimeRequestRecord,
  ThreadHistory,
  ToolCall,
  Turn,
} from "@suco/protocol/client";
import { conversationRows, fromHistory, orderedEntries, thinkingTurn } from "./conversation.ts";
import { analyzeTurnSemantics, type HiddenTurnActivity } from "./turnSemantics.ts";

const CODEX_MODEL = {
  provider: "codex" as const,
  model: "gpt-6.3-astra",
  effort: "high" as const,
  speed: null,
  ultracode: false,
};
const AGY_MODEL = {
  provider: "antigravity" as const,
  model: "gemini-4-neon",
  effort: "high" as const,
  speed: null,
  ultracode: false,
};

function makeTurn(id: string, ordinal: number, overrides: Partial<Turn> = {}): Turn {
  return {
    id,
    threadId: "th1",
    ordinal,
    model: CODEX_MODEL,
    workspaceId: "w1",
    workspaceVersion: 1,
    requestedBy: "user",
    taskId: null,
    generation: null,
    nativeTurnId: `native:${id}`,
    handoff: null,
    guest: null,
    freshContext: false,
    status: "completed",
    error: null,
    usage: null,
    checklist: null,
    interruptRequestedAt: null,
    createdAt: ordinal * 10_000,
    startedAt: ordinal * 10_000,
    completedAt: ordinal * 10_000 + 5_000,
    undoneAt: null,
    ...overrides,
  };
}

function userMsg(id: string, turnId: string, ordinal: number, opts: { text?: string; steered?: boolean } = {}): Item {
  return {
    id,
    threadId: "th1",
    turnId,
    ordinal,
    createdAt: ordinal * 1_000,
    updatedAt: ordinal * 1_000,
    kind: "user_message",
    origin: "user",
    text: opts.text ?? "hi",
    resources: [],
    references: [],
    taskId: null,
    ...(opts.steered ? { steered: true } : {}),
  };
}

function assistant(id: string, turnId: string, ordinal: number, text: string, phase?: "commentary" | "final"): Item {
  return {
    id,
    threadId: "th1",
    turnId,
    ordinal,
    createdAt: ordinal * 1_000,
    updatedAt: ordinal * 1_000,
    kind: "assistant_message",
    text,
    ...(phase ? { phase } : {}),
  };
}

function tool(
  id: string,
  turnId: string,
  ordinal: number,
  call: ToolCall = { kind: "command", command: "cat a.ts", cwd: null },
  status: "running" | "completed" = "completed",
): Item {
  return {
    id,
    threadId: "th1",
    turnId,
    ordinal,
    createdAt: ordinal * 1_000,
    updatedAt: ordinal * 1_000 + 100,
    kind: "tool_call",
    tool: call,
    status,
    output: status === "completed" ? "ok" : null,
  };
}

function compaction(id: string, turnId: string, ordinal: number, status: ContextCompactionStatus): Item {
  return {
    id,
    threadId: "th1",
    turnId,
    ordinal,
    createdAt: ordinal * 1_000,
    updatedAt: ordinal * 1_000 + 200,
    kind: "context_compaction",
    status,
  };
}

function buildState(turns: Turn[], items: Item[], requests: RuntimeRequestRecord[] = []) {
  const history: ThreadHistory = {
    sequence: 1,
    threadId: "th1",
    turns,
    items,
    requests,
    hasMore: false,
  };
  return fromHistory(history);
}

describe("turnSemantics", () => {
  test("only a loaded turn boundary proves an unphased historical reply was final", () => {
    const state = {
      ...buildState(
        [makeTurn("t1", 1), makeTurn("t2", 2)],
        [
          userMsg("u1", "t1", 1),
          assistant("r1", "t1", 2, "第一轮"),
          userMsg("u2", "t2", 3),
          assistant("r2", "t2", 4, "正在检查"),
        ],
      ),
      hasNewer: true,
    };
    const sem = analyzeTurnSemantics(conversationRows(state, []), state);
    assert.equal(sem.assistantDisposition.get("r1"), "delivered");
    assert.equal(sem.assistantDisposition.get("r2"), "preserved");
  });

  test("classifies delivered, preserved, and progress replies per turn segment independently of later turns or trailing maintenance", () => {
    const t1 = makeTurn("t1", 1, { model: AGY_MODEL });
    const t2 = makeTurn("t2", 2, { model: AGY_MODEL, requestedBy: "system" });
    const items = [
      userMsg("u1", "t1", 1),
      assistant("cm1", "t1", 2, "先读文件"),
      tool("c1", "t1", 3),
      assistant("r1", "t1", 4, "第一轮完整交付"),
      compaction("cmp1", "t1", 5, "completed"),
      assistant("r2", "t2", 6, "第二轮汇总"),
    ];
    const state = buildState([t1, t2], items);
    const rows = conversationRows(state, [], orderedEntries(state));
    const sem = analyzeTurnSemantics(rows, state);

    assert.equal(sem.assistantDisposition.get("cm1"), "progress");
    assert.equal(sem.assistantDisposition.get("r1"), "delivered");
    assert.equal(sem.assistantDisposition.get("r2"), "delivered");
    assert.equal(sem.turnEndTargetByTurn.get("t1"), "r1");
    assert.equal(sem.turnEndTargetByTurn.get("t2"), "r2");
  });

  test("keeps TurnEnd unattached across maintenance on abnormal turns while preserving adjacent abnormal attachment", () => {
    const failedAfterCompact = makeTurn("t1", 1, { status: "failed", error: "compact boom" });
    const failedAdjacent = makeTurn("t2", 2, { status: "interrupted" });
    const items = [
      userMsg("u1", "t1", 1),
      assistant("r1", "t1", 2, "已输出回答", "final"),
      compaction("cmp1", "t1", 3, "failed"),
      userMsg("u2", "t2", 4),
      assistant("r2", "t2", 5, "中途停止", "commentary"),
    ];
    const state = buildState([failedAfterCompact, failedAdjacent], items);
    const rows = conversationRows(state, [], orderedEntries(state));
    const sem = analyzeTurnSemantics(rows, state);

    assert.equal(sem.assistantDisposition.get("r1"), "delivered");
    assert.equal(sem.turnEndTargetByTurn.get("t1"), undefined);
    assert.equal(sem.assistantDisposition.get("r2"), "progress");
    assert.equal(sem.turnEndTargetByTurn.get("t2"), "r2");
  });

  test("supersedes running compaction in isolation for hidden delegation, dock blocking request, newer compaction, steer, and live delta after empty placeholder", () => {
    const running = makeTurn("t1", 1, { status: "running", completedAt: null });

    // 1) Isolated hidden `delegate_task` only (no visible rows after compaction).
    const hiddenDelegateOnly: HiddenTurnActivity[] = [{ turnId: "t1", ordinal: 3, kind: "delegation_call" }];
    const sDelegate = buildState([running], [userMsg("u1", "t1", 1), compaction("cmp1", "t1", 2, "running")]);
    const semDelegate = analyzeTurnSemantics(
      conversationRows(sDelegate, [], orderedEntries(sDelegate)),
      sDelegate,
      [],
      hiddenDelegateOnly,
    );
    assert.equal(semDelegate.supersededMaintenanceIds.has("cmp1"), true);
    assert.equal(semDelegate.latestActiveTurn?.hasActiveMaintenance, false);
    assert.equal(semDelegate.latestActiveTurn?.expectation, "continue");

    // 2) Isolated Dock blocking request only (no visible rows after compaction).
    const dockReq: RuntimeRequestRecord = {
      id: "req-dock",
      runtimeInstanceId: "rt1",
      pendingVersion: 1,
      threadId: "th1",
      turnId: "t1",
      ordinal: 3,
      request: {
        kind: "user_input",
        blocking: true,
        autoResolveAt: null,
        questions: [
          {
            id: "q1",
            header: null,
            question: "Proceed?",
            mode: "text",
            options: [],
            allowOther: false,
            isSecret: false,
            required: true,
          },
        ],
      },
      status: "pending",
      answer: null,
      createdAt: 3_000,
      closedAt: null,
    };
    const sDock = buildState([running], [userMsg("u1", "t1", 1), compaction("cmpDock", "t1", 2, "running")], [dockReq]);
    const semDock = analyzeTurnSemantics(conversationRows(sDock, [], orderedEntries(sDock)), sDock, [dockReq]);
    assert.equal(semDock.supersededMaintenanceIds.has("cmpDock"), true);
    assert.equal(semDock.latestActiveTurn?.hasActiveMaintenance, false);
    assert.equal(semDock.latestActiveTurn?.expectation, "blocked_or_stopping");

    // 3) Empty persisted assistant placeholder alone does NOT supersede compaction; first live delta DOES.
    const emptyPlaceholder = assistant("aEmpty", "t1", 3, "");
    const sEmpty = buildState(
      [running],
      [userMsg("u1", "t1", 1), compaction("cmpEmpty", "t1", 2, "running"), emptyPlaceholder],
    );
    const semEmpty = analyzeTurnSemantics(conversationRows(sEmpty, [], orderedEntries(sEmpty)), sEmpty);
    assert.equal(semEmpty.supersededMaintenanceIds.has("cmpEmpty"), false);
    assert.equal(semEmpty.latestActiveTurn?.hasActiveMaintenance, true);

    const firstDelta: LiveItem[] = [
      { threadId: "th1", turnId: "t1", itemId: "aEmpty", kind: "assistant_message", text: "开", truncated: false },
    ];
    const semDelta = analyzeTurnSemantics(conversationRows(sEmpty, firstDelta, orderedEntries(sEmpty)), sEmpty);
    assert.equal(semDelta.supersededMaintenanceIds.has("cmpEmpty"), true);
    assert.equal(semDelta.latestActiveTurn?.hasActiveMaintenance, false);

    // 4) Newer compaction supersedes earlier running compaction; steer supersedes pre-steer running compaction.
    const sSteer = buildState(
      [running],
      [
        userMsg("u1", "t1", 1),
        compaction("cmpOld", "t1", 2, "running"),
        compaction("cmpBeforeSteer", "t1", 3, "running"),
        userMsg("steer", "t1", 4, { steered: true, text: "改一下" }),
        compaction("cmpActive", "t1", 5, "running"),
      ],
    );
    const semSteer = analyzeTurnSemantics(conversationRows(sSteer, [], orderedEntries(sSteer)), sSteer);
    assert.equal(semSteer.supersededMaintenanceIds.has("cmpOld"), true);
    assert.equal(semSteer.supersededMaintenanceIds.has("cmpBeforeSteer"), true);
    assert.equal(semSteer.supersededMaintenanceIds.has("cmpActive"), false);
    assert.equal(semSteer.latestActiveTurn?.hasActiveMaintenance, true);
  });

  test("S2: thinkingTurn respects hidden delegation after explicit phase: final instead of prematurely suppressing", () => {
    const running = makeTurn("t1", 1, { status: "running", completedAt: null });
    const delegateTool = tool("del1", "t1", 3, {
      kind: "mcp",
      server: "suco",
      tool: "delegate_task",
      input: { task: "check" },
    });
    const state = buildState(
      [running],
      [userMsg("u1", "t1", 1), assistant("r1", "t1", 2, "先回答", "final"), delegateTool],
    );
    const rows = conversationRows(state, [], orderedEntries(state));
    const sem = analyzeTurnSemantics(rows, state);
    assert.equal(sem.latestActiveTurn?.expectation, "continue");
    assert.equal(thinkingTurn(state, rows)?.id, "t1");
  });

  test("marks pre-steer unphased tail message as preserved without claiming full delivery", () => {
    const running = makeTurn("t1", 1, { model: AGY_MODEL, status: "running", completedAt: null });
    const items = [
      userMsg("u1", "t1", 1),
      tool("c1", "t1", 2),
      assistant("preSteer", "t1", 3, "先说一半"),
      userMsg("u2", "t1", 4, { steered: true, text: "等等" }),
      assistant("postSteer", "t1", 5, "继续说"),
    ];
    const state = buildState([running], items);
    const rows = conversationRows(state, [], orderedEntries(state));
    const sem = analyzeTurnSemantics(rows, state);

    assert.equal(sem.assistantDisposition.get("preSteer"), "preserved");
    assert.equal(sem.assistantDisposition.get("postSteer"), "progress");
    assert.equal(sem.latestActiveTurn?.expectation, "continue");
  });

  test("recognizes finished Codex manual /compact and explicit PostTurn final reply as terminal expectations", () => {
    const compactRunning = makeTurn("t1", 1, { status: "running", completedAt: null });
    const compactDoneItems = [userMsg("u1", "t1", 1, { text: " /compact " }), compaction("cmp1", "t1", 2, "completed")];
    const compactState = buildState([compactRunning], compactDoneItems);
    const compactSem = analyzeTurnSemantics(
      conversationRows(compactState, [], orderedEntries(compactState)),
      compactState,
    );
    assert.equal(compactSem.latestActiveTurn?.expectation, "terminal");
    assert.equal(compactSem.latestActiveTurn?.hasActiveMaintenance, false);

    // PreTurn auto-compact on an ordinary prompt stays `continue` once completed so working indicator resumes.
    const autoItems = [userMsg("u2", "t1", 1, { text: "请修复 bug" }), compaction("cmp2", "t1", 2, "completed")];
    const autoState = buildState([compactRunning], autoItems);
    const autoSem = analyzeTurnSemantics(conversationRows(autoState, [], orderedEntries(autoState)), autoState);
    assert.equal(autoSem.latestActiveTurn?.expectation, "continue");

    // PostTurn compaction running after explicit phase: "final" reply keeps expectation terminal + activeMaintenance true.
    const postTurnItems = [
      userMsg("u3", "t1", 1, { text: "总结一下" }),
      assistant("rFinal", "t1", 2, "最终结论", "final"),
      compaction("cmpPost", "t1", 3, "running"),
    ];
    const postTurnState = buildState([compactRunning], postTurnItems);
    const postTurnSem = analyzeTurnSemantics(
      conversationRows(postTurnState, [], orderedEntries(postTurnState)),
      postTurnState,
    );
    assert.equal(postTurnSem.latestActiveTurn?.expectation, "terminal");
    assert.equal(postTurnSem.latestActiveTurn?.hasActiveMaintenance, true);

    // Streaming live reasoning after running compaction supersedes it.
    const liveAfterCmp: LiveItem[] = [
      { threadId: "th1", turnId: "t1", itemId: "liveR", kind: "reasoning", text: "继续思考", truncated: false },
    ];
    const liveSem = analyzeTurnSemantics(
      conversationRows(postTurnState, liveAfterCmp, orderedEntries(postTurnState)),
      postTurnState,
    );
    assert.equal(liveSem.supersededMaintenanceIds.has("cmpPost"), true);
    assert.equal(liveSem.latestActiveTurn?.hasActiveMaintenance, false);
    assert.equal(liveSem.latestActiveTurn?.expectation, "continue");
  });
});
