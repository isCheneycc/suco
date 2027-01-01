import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  type ArtifactRef,
  type Item,
  type LiveItem,
  type OrchestrationEvent,
  type QueueEntry,
  QUEUE_RESTORE_MAX,
  type RuntimeRequestRecord,
  type Task,
  type ThreadHistory,
  type Turn,
  type TurnDeliveries,
} from "@suco/protocol";
import {
  applyConversationEvent,
  attachEnds,
  classifyHeldQueue,
  CODE_FOLD_LINES,
  codeBlockKey,
  type ConversationRow,
  conversationRows,
  findRows,
  fromHistory,
  hasOrdinaryQueuedMessages,
  isProviderChangedPause,
  isQuestionReplyEntry,
  prependHistory,
  queueRestoreBatches,
  queueRows,
  resumeQueuePlan,
  rowText,
  scanMarkdownFences,
  thinkingTurn,
} from "./conversation.ts";

const MODEL = { provider: "claude", model: "m", effort: null, speed: null, ultracode: false } as const;

const turn = (id: string, patch: Partial<Turn> = {}): Turn => ({
  id,
  threadId: "t1",
  ordinal: 1,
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
  createdAt: 100,
  startedAt: 110,
  completedAt: 200,
  ...patch,
});

const item = (id: string, turnId: string, ordinal: number, text = id): Item => ({
  id,
  threadId: "t1",
  turnId,
  ordinal,
  createdAt: ordinal,
  updatedAt: ordinal,
  kind: "assistant_message",
  text,
});

const request = (id: string, turnId: string, ordinal: number): RuntimeRequestRecord => ({
  runtimeInstanceId: null,
  pendingVersion: 1,
  id,
  threadId: "t1",
  turnId,
  ordinal,
  request: { kind: "plan_approval", plan: "p" },
  status: "pending",
  answer: null,
  createdAt: ordinal,
  closedAt: null,
});

const page = (patch: Partial<ThreadHistory> = {}): ThreadHistory => ({
  sequence: 10,
  threadId: "t1",
  turns: [],
  items: [],
  requests: [],
  hasMore: false,
  ...patch,
});

let seq = 10;
const event = (type: string, payload: unknown): OrchestrationEvent =>
  ({ sequence: ++seq, type, payload, occurredAt: 0, commandId: "c" }) as unknown as OrchestrationEvent;

const live = (
  itemId: string,
  turnId: string,
  text: string,
  kind: LiveItem["kind"] = "assistant_message",
): LiveItem => ({
  threadId: "t1",
  turnId,
  itemId,
  kind,
  text,
  truncated: false,
});

// A command run in turn "a", its approval, and that approval answered "allow".
const commandTool = (id: string, ordinal: number, command: string): Item =>
  ({
    ...item(id, "a", ordinal),
    kind: "tool_call",
    tool: { kind: "command", command, cwd: null },
    status: "completed",
    output: null,
  }) as Item;
const commandApproval = (id: string, ordinal: number, command: string): RuntimeRequestRecord => ({
  ...request(id, "a", ordinal),
  request: {
    kind: "tool_approval",
    tool: { kind: "command", command, cwd: null },
    reason: null,
    allowForSession: false,
  },
});
const allowed = (record: RuntimeRequestRecord): RuntimeRequestRecord => ({
  ...record,
  status: "answered",
  answer: { kind: "approve", scope: "once" },
  closedAt: record.ordinal + 1,
});

// `pwd` asked about (in `cwd`) and denied; the rows' keys, each with the approval it joined.
const denied = (record: RuntimeRequestRecord, cwd: string | null): RuntimeRequestRecord => ({
  ...record,
  request: {
    kind: "tool_approval",
    tool: { kind: "command", command: "pwd", cwd },
    reason: null,
    allowForSession: false,
  },
  status: "answered",
  answer: { kind: "deny", message: null },
  closedAt: record.ordinal + 1,
});

const keys = (items: Item[], requests: RuntimeRequestRecord[]) =>
  conversationRows(fromHistory(page({ turns: [turn("a")], items, requests })), []).map((r) =>
    r.kind === "item" && r.approval ? `${r.key}+${r.approval.id}` : r.key,
  );

describe("conversation", () => {
  test("rows follow ordinals across items and settled requests, skipping pending dock requests", () => {
    const state = fromHistory(
      page({
        turns: [turn("a"), turn("b", { ordinal: 2, completedAt: null, status: "running" })],
        items: [item("a2", "a", 3), item("a1", "a", 1), item("b1", "b", 5)],
        requests: [allowed(request("r", "a", 2)), request("r-pending", "b", 6)],
      }),
    );
    assert.deepEqual(
      conversationRows(state, []).map((r) => r.key),
      ["a1", "r", "a2", "end:a", "b1"],
    );
    assert.equal(state.oldestOrdinal, 1);
  });

  test("streaming text shows after its turn's recorded rows until it is recorded under the same key", () => {
    let state = fromHistory(
      page({ turns: [turn("a", { completedAt: null, status: "running" })], items: [item("u", "a", 1)] }),
    );
    const streaming = [live("reply", "a", "Hel"), live("other-thread", "a", "x")];
    streaming[1] = { ...streaming[1]!, threadId: "t2" };
    assert.deepEqual(
      conversationRows(state, streaming).map((r) => [r.kind, r.key]),
      [
        ["item", "u"],
        ["live", "reply"],
      ],
    );
    state = applyConversationEvent(state, event("item.recorded", { item: item("reply", "a", 2, "Hello") }));
    assert.deepEqual(
      conversationRows(state, streaming).map((r) => [r.kind, r.key]),
      [
        ["item", "u"],
        ["item", "reply"],
      ],
    );
  });

  test("a user message the Host steered into a running turn says so; the one that opened it does not", () => {
    const user = (id: string, turnId: string, ordinal: number, steered?: boolean) =>
      ({ ...item(id, turnId, ordinal), kind: "user_message", ...(steered ? { steered } : {}) }) as Item;
    const state = fromHistory(
      page({
        turns: [turn("a"), turn("b", { ordinal: 2 })],
        items: [user("m1", "a", 1), item("r1", "a", 2), user("m2", "a", 3, true), user("m3", "b", 4)],
      }),
    );
    assert.deepEqual(
      conversationRows(state, []).flatMap((r) => (r.kind === "item" ? [[r.key, r.steered ?? false]] : [])),
      [
        ["m1", false],
        ["r1", false],
        ["m2", true],
        ["m3", false],
      ],
    );
  });

  test("a reply recorded empty when it started streams in its own place, before a message steered in later", () => {
    const state = fromHistory(
      page({
        turns: [turn("a", { completedAt: null, status: "running" })],
        items: [
          { ...item("m1", "a", 1), kind: "user_message" } as Item,
          item("reply", "a", 2, ""),
          { ...item("m2", "a", 3), kind: "user_message" } as Item,
          item("cut", "a", 4, ""),
        ],
      }),
    );
    assert.deepEqual(
      conversationRows(state, [live("reply", "a", "Working on")]).map((r) => [r.kind, r.key]),
      [
        ["item", "m1"],
        ["live", "reply"],
        ["item", "m2"],
      ],
      "streaming text where it started; an empty one with no stream (cut off) shows nothing",
    );
  });

  test("a tool approval answered right under its own tool's row joins that row; pending stays in dock and unmatched settled keeps its own", () => {
    const state = fromHistory(
      page({
        turns: [turn("a")],
        // ls, its pending approval; then two tools before their two pending approvals.
        items: [commandTool("t1", 1, "ls"), commandTool("t2", 3, "pwd"), commandTool("t3", 4, "date")],
        requests: [commandApproval("r1", 2, "ls"), commandApproval("r2", 5, "pwd"), commandApproval("r3", 6, "date")],
      }),
    );
    assert.deepEqual(
      conversationRows(state, []).map((r) => r.key),
      ["t1", "t2", "t3", "end:a"],
      "pending dock approvals render in ComposerDock instead of duplicating inline rows",
    );

    const closed = fromHistory(
      page({
        turns: [turn("a")],
        items: [commandTool("t1", 1, "ls"), commandTool("t2", 3, "pwd"), commandTool("t3", 4, "date")],
        requests: [
          allowed(commandApproval("r1", 2, "ls")),
          allowed(commandApproval("r2", 5, "pwd")),
          commandApproval("r3", 6, "date"),
        ],
      }),
    );
    const rows = conversationRows(closed, []);
    assert.deepEqual(
      rows.map((r) => r.key),
      ["t1", "t2", "t3", "r2", "end:a"],
      "r1 joins t1; r2 is not under its tool and keeps its row; pending r3 stays in dock",
    );
    const t1 = rows[0]!;
    assert.equal(t1.kind === "item" ? t1.approval?.id : null, "r1");
    assert.ok(rows.every((r) => r.kind !== "item" || r.key === "t1" || r.approval === undefined));
  });

  test("an answered approval that could be another tool's keeps its own row", () => {
    const at = (id: string, ordinal: number, cwd: string): Item =>
      ({ ...commandTool(id, ordinal, "pwd"), tool: { kind: "command", command: "pwd", cwd } }) as Item;
    // Side by side in two folders, the first one's denial after the second.
    assert.deepEqual(keys([at("t1", 1, "/a"), at("t2", 2, "/b")], [denied(commandApproval("r1", 3, "pwd"), "/a")]), [
      "t1",
      "t2",
      "r1",
      "end:a",
    ]);
    // The same call twice side by side: which one it asks about is not known.
    assert.deepEqual(
      keys([commandTool("t1", 1, "pwd"), commandTool("t2", 2, "pwd")], [denied(commandApproval("r1", 3, "pwd"), null)]),
      ["t1", "t2", "r1", "end:a"],
    );
    // The same call earlier in the turn, another between them: still not known which one it asks about.
    assert.deepEqual(
      keys(
        [commandTool("t1", 1, "pwd"), commandTool("t2", 2, "date"), commandTool("t3", 3, "pwd")],
        [denied(commandApproval("r1", 4, "pwd"), null)],
      ),
      ["t1", "t2", "t3", "r1", "end:a"],
    );
    // The same, the first call on a page not loaded yet: not known either, before that page loads or after.
    const older = [commandTool("t1", 1, "pwd")];
    const newer = {
      items: [commandTool("t2", 2, "date"), commandTool("t3", 3, "pwd")],
      requests: [denied(commandApproval("r1", 4, "pwd"), null)],
    };
    const cut = fromHistory(page({ turns: [turn("a")], ...newer, hasMore: true }));
    assert.deepEqual(
      conversationRows(cut, []).map((r) => r.key),
      ["t2", "t3", "r1", "end:a"],
    );
    assert.deepEqual(
      conversationRows(prependHistory(cut, page({ turns: [turn("a")], items: older })), []).map((r) => r.key),
      ["t1", "t2", "t3", "r1", "end:a"],
    );
    // A turn opening the loaded pages with its own message is whole.
    const opened = fromHistory(
      page({
        turns: [turn("a")],
        items: [
          { ...item("u", "a", 1), kind: "user_message", origin: "user", references: [], resources: [] } as Item,
          commandTool("t1", 2, "pwd"),
        ],
        requests: [allowed(commandApproval("r1", 3, "pwd"))],
        hasMore: true,
      }),
    );
    assert.deepEqual(
      conversationRows(opened, []).map((r) => (r.kind === "item" && r.approval ? `${r.key}+${r.approval.id}` : r.key)),
      ["u", "t1+r1", "end:a"],
    );
    // One after another, each asked about and answered in turn: each joins its own.
    assert.deepEqual(
      keys(
        [commandTool("t1", 1, "pwd"), commandTool("t2", 3, "pwd")],
        [allowed(commandApproval("r1", 2, "pwd")), allowed(commandApproval("r2", 5, "pwd"))],
      ),
      ["t1+r1", "t2+r2", "end:a"],
    );
    // A row already says how its approval went: a second one keeps its own row.
    assert.deepEqual(
      keys(
        [commandTool("t1", 1, "pwd")],
        [allowed(commandApproval("r1", 2, "pwd")), allowed(commandApproval("r2", 4, "pwd"))],
      ),
      ["t1+r1", "r2", "end:a"],
    );
    // A folder only one of them says does not tell them apart.
    assert.deepEqual(keys([at("t1", 1, "/a")], [denied(commandApproval("r1", 2, "pwd"), null)]), ["t1+r1", "end:a"]);
  });

  test("live tool output goes to its tool call row instead of a row of its own", () => {
    const tool: Item = {
      ...item("tool", "a", 2),
      kind: "tool_call",
      tool: { kind: "command", command: "ls", cwd: null },
      status: "running",
      output: null,
    } as Item;
    const state = fromHistory(page({ turns: [turn("a", { completedAt: null })], items: [tool] }));
    const rows = conversationRows(state, [live("tool", "a", "file.txt\n", "tool_output")]);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.kind === "item" ? rows[0]!.liveOutput : null, "file.txt\n");
  });

  test("events of the thread after the page update turns, items and requests; older ones and other threads do not", () => {
    let state = fromHistory(page({ sequence: 10 }));
    seq = 9;
    const stale = event("item.recorded", { item: item("old", "a", 1) });
    assert.equal(applyConversationEvent(state, stale), state, "already in the page");
    seq = 10;
    state = applyConversationEvent(
      state,
      event("turn.requested", {
        turn: turn("a", { status: "pending", startedAt: null, completedAt: null }),
        message: { ...item("m", "a", 1), kind: "user_message" },
      }),
    );
    state = applyConversationEvent(
      state,
      event("turn.started", {
        threadId: "t1",
        turnId: "a",
        nativeTurnId: "n",
        startedAt: 150,
        appliedEffort: "medium",
        effortSource: "known_default",
      }),
    );
    assert.equal(state.turns.get("a")!.appliedEffort, "medium");
    assert.equal(state.turns.get("a")!.effortSource, "known_default");
    state = applyConversationEvent(state, event("request.opened", { request: request("r", "a", 2) }));
    state = applyConversationEvent(
      state,
      event("request.answered", {
        threadId: "t1",
        requestId: "r",
        answer: { kind: "approve", scope: "once" },
        answeredAt: 160,
      }),
    );
    const usage = { inputTokens: 5, cachedInputTokens: 0, outputTokens: 7, contextTokens: null, contextWindow: null };
    state = applyConversationEvent(
      state,
      event("turn.completed", {
        threadId: "t1",
        turnId: "a",
        status: "completed",
        error: null,
        usage,
        completedAt: 400,
      }),
    );
    const other = applyConversationEvent(
      state,
      event("item.recorded", { item: { ...item("x", "z", 9), threadId: "t2" } }),
    );
    assert.equal(other, state, "another thread's event leaves it as it is");

    const a = state.turns.get("a")!;
    assert.equal(a.status, "completed");
    assert.deepEqual(a.usage, usage);
    assert.equal(state.requests.get("r")!.status, "answered");
    assert.deepEqual(
      conversationRows(state, []).map((r) => r.key),
      ["m", "r", "end:a"],
    );
  });

  test("an older page adds what is missing without replacing what events already updated", () => {
    let state = fromHistory(
      page({
        turns: [turn("b", { completedAt: null, status: "running" })],
        items: [item("b1", "b", 5)],
        hasMore: true,
      }),
    );
    state = applyConversationEvent(
      state,
      event("turn.completed", {
        threadId: "t1",
        turnId: "b",
        status: "interrupted",
        error: null,
        usage: null,
        completedAt: 300,
      }),
    );
    state = prependHistory(
      state,
      page({
        turns: [turn("a"), turn("b", { completedAt: null, status: "running" })],
        items: [item("a1", "a", 1)],
        hasMore: false,
      }),
    );
    assert.equal(state.turns.get("b")!.status, "interrupted");
    assert.equal(state.hasMore, false);
    assert.equal(state.oldestOrdinal, 1);
    assert.deepEqual(
      conversationRows(state, []).map((r) => r.key),
      ["a1", "end:a", "b1", "end:b"],
    );
  });
});

describe("clear and undo", () => {
  test("a turn after /clear starts after a divider, and an undone turn says so", () => {
    let state = fromHistory(
      page({
        turns: [turn("a"), turn("b", { ordinal: 2, freshContext: true })],
        items: [item("x", "a", 1), item("y", "b", 2)],
      }),
    );
    assert.deepEqual(
      conversationRows(state, []).map((r) => r.key),
      ["x", "end:a", "divider:b", "y", "end:b"],
    );
    state = applyConversationEvent(state, event("turn.undone", { threadId: "t1", turnId: "b", undoneAt: 300 }));
    assert.equal(state.turns.get("b")?.undoneAt, 300);
  });
});

test("find matches only currently visible text, respecting collapsed tool outputs and reasoning bodies", () => {
  const state = fromHistory(
    page({
      turns: [turn("a")],
      items: [
        item("x", "a", 1, "Fix the Queue"),
        item("y", "a", 2, "nothing"),
        {
          id: "r1",
          threadId: "t1",
          turnId: "a",
          ordinal: 3,
          kind: "reasoning",
          text: "**First visible summary**\nHidden second reasoning line",
          createdAt: 3,
          updatedAt: 3,
        },
        {
          id: "c1",
          threadId: "t1",
          turnId: "a",
          ordinal: 4,
          kind: "tool_call",
          tool: {
            kind: "command",
            command: "cat /repo/package.json",
            cwd: null,
            actions: [{ type: "read", name: "package.json", path: "/repo/package.json" }],
          },
          status: "completed",
          output: '{"name":"secret-pkg"}',
          createdAt: 4,
          updatedAt: 4,
        },
      ],
    }),
  );
  const rows = conversationRows(state, []);
  assert.deepEqual(findRows(rows, "queue"), [0]);
  assert.deepEqual(findRows(rows, "  "), []);
  assert.deepEqual(findRows(rows, "zzz"), []);

  // Collapsed reasoning matches only its first-line preview, not hidden body lines.
  assert.deepEqual(findRows(rows, "First visible summary"), [2]);
  assert.deepEqual(findRows(rows, "Hidden second reasoning"), []);
  assert.deepEqual(findRows(rows, "Hidden second reasoning", { isReasoningOpen: (id) => id === "r1" }), [2]);

  // Collapsed tool call matches its visible label, not hidden raw command or output.
  assert.deepEqual(findRows(rows, "读取 repo/package.json"), [3]);
  assert.deepEqual(findRows(rows, "cat /repo/package.json"), []);
  assert.deepEqual(findRows(rows, "secret-pkg"), []);
  assert.deepEqual(findRows(rows, "cat /repo/package.json", { isToolOpen: (id) => id === "c1" }), [3]);
  assert.deepEqual(findRows(rows, "secret-pkg", { isToolOpen: (id) => id === "c1" }), [3]);
});

test("R3-2 & R3-3: find skips lines past CODE_FOLD_LINES in folded code blocks and hidden summary/error in compact task rows", () => {
  const codeLines = Array.from({ length: CODE_FOLD_LINES + 5 }, (_, i) =>
    i === CODE_FOLD_LINES - 1
      ? "const visibleAt50 = 'VISIBLE_LINE_50';"
      : i === CODE_FOLD_LINES
        ? "const hiddenAt51 = 'HIDDEN_LINE_51';"
        : `const line_${i + 1} = ${i + 1};`,
  );
  const code = codeLines.join("\n");
  const replyText = `结果如下：\n\`\`\`ts\n${code}\n\`\`\``;
  const blockKey = codeBlockKey("a1", { language: "ts", code });
  const task: Task = {
    id: "k1",
    requesterThreadId: "t1",
    childThreadId: "c1",
    title: "独立委派标题",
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
    status: "failed",
    summary: "DELEGATION_SUMMARY_NEEDLE",
    error: "DELEGATION_ERROR_NEEDLE",
    outerTaskId: null,
    outerGeneration: null,
    startedAt: 1,
    workMs: 1000,
    resultTurnId: null,
    ordinal: 2,
    number: 1,
    waveId: "u1",
    waveTitle: "u1",
    waveStartedAt: 1,
    createdAt: 1,
    updatedAt: 2,
    completedAt: 2,
  };
  const state = fromHistory(
    page({
      turns: [turn("a")],
      items: [
        {
          id: "a1",
          threadId: "t1",
          turnId: "a",
          ordinal: 1,
          kind: "assistant_message",
          text: replyText,
          createdAt: 1,
          updatedAt: 1,
        },
      ],
    }),
  );
  const rows = conversationRows(state, [], undefined, [task]);

  // Folded code block: line 50 matches, line 51 does NOT match until expanded via shared codeBlockKey.
  assert.deepEqual(findRows(rows, "VISIBLE_LINE_50"), [0]);
  assert.deepEqual(findRows(rows, "HIDDEN_LINE_51"), []);
  assert.deepEqual(findRows(rows, "HIDDEN_LINE_51", { isCodeBlockOpen: (k) => k === blockKey }), [0]);

  // Standalone task row renders as a single-line CompactAgentRow: matches title only, never hidden summary or error.
  assert.deepEqual(findRows(rows, "独立委派标题"), [1]);
  assert.deepEqual(findRows(rows, "DELEGATION_SUMMARY_NEEDLE"), []);
  assert.deepEqual(findRows(rows, "DELEGATION_ERROR_NEEDLE"), []);
});

test("R3-2 & R4-1: folded code blocks inside blockquotes and list items hide lines >50 without swallowing text after the list", () => {
  const codeLines = Array.from({ length: CODE_FOLD_LINES + 5 }, (_, i) =>
    i === CODE_FOLD_LINES - 1
      ? "VISIBLE_IN_CONTAINER_50"
      : i === CODE_FOLD_LINES
        ? "HIDDEN_IN_CONTAINER_51"
        : `item_${i + 1}`,
  );
  const code = codeLines.join("\n");

  // 1) Blockquote-nested fenced code block (`> ```ts ... > ````)
  const quotedMarkdown = ["> 引用说明：", "> ```ts", ...codeLines.map((l) => `> ${l}`), "> ```", "> 引用尾部"].join(
    "\n",
  );
  const quotedKey = codeBlockKey("q1", { language: "ts", code });

  // 2) List-item-nested fenced code block starting on the `- ` marker line, followed by >60 lines of ordinary text
  const trailingParagraph = Array.from({ length: 65 }, (_, i) =>
    i === 64 ? "TRAILING_VISIBLE_AFTER_LIST" : `after_line_${i + 1}`,
  ).join("\n");
  const listMarkdown = ["- ```ts", ...codeLines.map((l) => `  ${l}`), "  ```", "", trailingParagraph].join("\n");
  const listKey = codeBlockKey("l1", { language: "ts", code });

  // 3) Blockquote + list nested (`> - ```ts ... >   ````)
  const nestedMarkdown = ["> - ```ts", ...codeLines.map((l) => `>   ${l}`), ">   ```", "OUTSIDE_AFTER_NESTED"].join(
    "\n",
  );
  const nestedKey = codeBlockKey("n1", { language: "ts", code });

  const state = fromHistory(
    page({
      turns: [turn("a")],
      items: [
        {
          id: "q1",
          threadId: "t1",
          turnId: "a",
          ordinal: 1,
          kind: "assistant_message",
          text: quotedMarkdown,
          createdAt: 1,
          updatedAt: 1,
        },
        {
          id: "l1",
          threadId: "t1",
          turnId: "a",
          ordinal: 2,
          kind: "assistant_message",
          text: listMarkdown,
          createdAt: 2,
          updatedAt: 2,
        },
        {
          id: "n1",
          threadId: "t1",
          turnId: "a",
          ordinal: 3,
          kind: "assistant_message",
          text: nestedMarkdown,
          createdAt: 3,
          updatedAt: 3,
        },
      ],
    }),
  );
  const rows = conversationRows(state, []);

  // All 3 containers match line 50 while folded, and NONE match line 51 while folded.
  assert.deepEqual(findRows(rows, "VISIBLE_IN_CONTAINER_50"), [0, 1, 2]);
  assert.deepEqual(findRows(rows, "HIDDEN_IN_CONTAINER_51"), []);
  // Expanding each specific codeBlockKey reveals line 51 only in that message.
  assert.deepEqual(findRows(rows, "HIDDEN_IN_CONTAINER_51", { isCodeBlockOpen: (k) => k === quotedKey }), [0]);
  assert.deepEqual(findRows(rows, "HIDDEN_IN_CONTAINER_51", { isCodeBlockOpen: (k) => k === listKey }), [1]);
  assert.deepEqual(findRows(rows, "HIDDEN_IN_CONTAINER_51", { isCodeBlockOpen: (k) => k === nestedKey }), [2]);

  // R4-1 regression: closing fence `  ``` ` inside `- ```ts` closes the block cleanly; text 65 lines later stays searchable!
  assert.deepEqual(findRows(rows, "TRAILING_VISIBLE_AFTER_LIST"), [1]);
  assert.deepEqual(findRows(rows, "OUTSIDE_AFTER_NESTED"), [2]);
});

test("R5-1: blockquote JS fence with backtick path keeps identical codeBlockKey", () => {
  const lines = Array.from({ length: CODE_FOLD_LINES + 2 }, (_, i) =>
    i === 0
      ? "const p = `src/app.ts`;"
      : i === CODE_FOLD_LINES
        ? "const hidden = 'QUOTED_JS_LINE_51';"
        : `const n${i} = ${i};`,
  );
  const rawMd = ["> ```js", ...lines.map((l) => `> ${l}`), "> ```"].join("\n");
  // Extract the code block body from the raw Markdown (same text TextView hands to CodeBlock).
  const renderedFence = scanMarkdownFences(rawMd).find((s) => s.kind === "fence");
  assert.ok(renderedFence && renderedFence.kind === "fence");
  const renderedKey = codeBlockKey("js1", { language: renderedFence.language, code: renderedFence.body.join("\n") });

  const state = fromHistory(
    page({
      turns: [turn("a")],
      items: [
        {
          id: "js1",
          threadId: "t1",
          turnId: "a",
          ordinal: 1,
          kind: "assistant_message",
          text: rawMd,
          createdAt: 1,
          updatedAt: 1,
        },
      ],
    }),
  );
  const rows = conversationRows(state, []);
  assert.deepEqual(findRows(rows, "QUOTED_JS_LINE_51"), []);
  assert.deepEqual(findRows(rows, "QUOTED_JS_LINE_51", { isCodeBlockOpen: (k) => k === renderedKey }), [0]);
});

test("R6-1: expanded >65,535-line fenced code blocks do not overflow argument limits in findRows", () => {
  const body = `${"x\n".repeat(70_000)}TAIL_NEEDLE_70001`;
  const rawMd = `\`\`\`txt\n${body}\n\`\`\``;
  const key = codeBlockKey("big1", { language: "txt", code: body });
  const state = fromHistory(
    page({
      turns: [turn("a")],
      items: [
        {
          id: "big1",
          threadId: "t1",
          turnId: "a",
          ordinal: 1,
          kind: "assistant_message",
          text: rawMd,
          createdAt: 1,
          updatedAt: 1,
        },
      ],
    }),
  );
  const rows = conversationRows(state, []);
  assert.deepEqual(findRows(rows, "TAIL_NEEDLE_70001"), []);
  assert.deepEqual(findRows(rows, "TAIL_NEEDLE_70001", { isCodeBlockOpen: (k) => k === key }), [0]);
});

describe("model switches", () => {
  test("a turn on another model, or with a handoff, gets a switch row; effort changes and unloaded turns do not", () => {
    const codex = { ...MODEL, provider: "codex", model: "gpt" } as const;
    const handoff = {
      mode: "delta",
      records: 2,
      omitted: 0,
      tokens: 80,
      after: 0,
      through: 3,
      uncertain: false,
      fromParent: false,
    } as const;
    const state = fromHistory(
      page({
        turns: [
          turn("a", { ordinal: 2 }),
          turn("b", { ordinal: 3, model: { ...MODEL, effort: "high" } }),
          turn("c", { ordinal: 4, model: codex, handoff: { ...handoff, mode: "full" } }),
          turn("d", { ordinal: 5, model: codex, handoff }),
        ],
        items: [item("1", "a", 1), item("2", "b", 2), item("3", "c", 3), item("4", "d", 4)],
      }),
    );
    const switches = conversationRows(state, []).flatMap((r) => (r.kind === "switch" ? [r] : []));
    assert.deepEqual(
      switches.map((r) => [r.turn.id, r.from?.provider ?? null]),
      [
        ["c", "claude"],
        ["d", "codex"],
      ],
    );
  });
});

describe("delegation blocks", () => {
  test("a task shows where it was created, inside its turn; the delegate_task call it came from does not", () => {
    const call: Item = {
      id: "call",
      threadId: "t1",
      turnId: "a",
      ordinal: 2,
      createdAt: 2,
      updatedAt: 2,
      kind: "tool_call",
      tool: { kind: "mcp", server: "suco", tool: "delegate_task", input: {} },
      status: "completed",
      output: null,
    };
    const state = fromHistory(page({ turns: [turn("a")], items: [item("u", "a", 1), call, item("reply", "a", 4)] }));
    const task = {
      id: "task1",
      requesterThreadId: "t1",
      childThreadId: "kid",
      title: "Review",
      task: "Review it",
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
      startedAt: 3,
      workMs: 0,
      resultTurnId: null,
      ordinal: 3,
      number: 1,
      waveId: "u",
      waveTitle: "u",
      waveStartedAt: 3,
      createdAt: 3,
      updatedAt: 3,
      completedAt: null,
    } as const;
    const other = { ...task, id: "task2", requesterThreadId: "elsewhere" };
    const rows = conversationRows(state, [], undefined, [task, other]);
    assert.deepEqual(
      rows.map((r) => r.key),
      ["u", "task:task1", "reply", "end:a"],
    );
  });
});

test("thinking shows while the newest turn works with nothing on screen saying so", () => {
  const running = turn("b", { ordinal: 2, status: "running", completedAt: null });
  const user = { ...item("u", "b", 3), kind: "user_message", origin: "user", references: [], resources: [] } as Item;
  const thinking = (
    items: Item[],
    liveItems: LiveItem[] = [],
    requests: RuntimeRequestRecord[] = [],
    t = running,
    pending: RuntimeRequestRecord[] = [],
  ) => {
    const state = fromHistory(page({ turns: [turn("a"), t], items, requests }));
    return thinkingTurn(state, conversationRows(state, liveItems), pending)?.id ?? null;
  };
  assert.equal(thinking([user]), "b", "sent, nothing back yet");
  assert.equal(thinking([user], [], [], { ...running, status: "pending", startedAt: null }), "b", "not started yet");
  assert.equal(thinking([user], [live("r", "b", "Hel")]), null, "streaming text shows itself");
  assert.equal(thinking([user], [], [request("q", "b", 4)]), null, "waiting for the user");
  const answered = { ...request("q2", "b", 5), status: "answered" } as RuntimeRequestRecord;
  assert.equal(thinking([user], [], [request("q", "b", 4), answered]), null, "an earlier request still waits");
  assert.equal(
    thinking([user], [], [{ ...request("q", "b", 4), status: "answered" } as RuntimeRequestRecord, answered]),
    "b",
    "all answered",
  );
  assert.equal(
    thinking([user], [], [answered], running, [request("old", "b", 2)]),
    null,
    "one waits on a page not loaded",
  );
  const tool = (status: "running" | "completed") =>
    ({
      ...item("x", "b", 4),
      kind: "tool_call",
      tool: { kind: "command", command: "ls" },
      status,
      output: null,
    }) as unknown as Item;
  assert.equal(thinking([user, tool("running")]), null, "a running command shows itself");
  const answeredWith = (answer: RuntimeRequestRecord["answer"]): RuntimeRequestRecord => ({
    ...request("ok", "b", 5),
    request: {
      kind: "tool_approval",
      tool: { kind: "command", command: "ls", cwd: null },
      reason: null,
      allowForSession: false,
    },
    status: "answered",
    answer,
    closedAt: 6,
  });
  assert.equal(
    thinking([user, tool("running")], [], [answeredWith({ kind: "approve", scope: "once" })]),
    null,
    "allowed, the command runs and shows itself",
  );
  assert.equal(
    thinking([user, tool("running")], [], [answeredWith({ kind: "deny", message: null })]),
    "b",
    "denied, its row says so at once though the command has not ended yet",
  );
  assert.equal(thinking([user, tool("completed")]), "b", "after a command, before the next output");
  assert.equal(thinking([user], [], [], { ...running, interruptRequestedAt: 300 }), null, "stopping");
  assert.equal(thinking([user], [], [], { ...running, status: "completed", completedAt: 300 }), null, "done");
});

test("a turn's end goes under the reply it ends with; a turn ending otherwise keeps its own end row", () => {
  const tool = {
    ...item("x", "b", 3),
    kind: "tool_call",
    tool: { kind: "command", command: "ls" },
    status: "completed",
    output: null,
  } as unknown as Item;
  const state = fromHistory(
    page({
      turns: [turn("a"), turn("b", { ordinal: 2 })],
      items: [item("r1", "a", 1), item("r2", "b", 2), tool],
    }),
  );
  const rows = attachEnds(conversationRows(state, []));
  assert.deepEqual(
    rows.map((r) => [r.key, r.kind === "item" ? (r.end?.id ?? null) : null]),
    [
      ["r1", "a"],
      ["r2", null],
      ["x", null],
      ["end:b", null],
    ],
  );
});

const queued = (id: string, position: number, patch: Partial<QueueEntry> = {}): QueueEntry => ({
  id,
  threadId: "t1",
  text: id,
  resources: [],
  position,
  steering: false,
  preparing: false,
  pausedAt: null,
  pauseReason: null,
  origin: "user",
  taskId: null,
  generation: null,
  references: [],
  guest: null,
  createdAt: 1,
  ...patch,
});

describe("queue rows", () => {
  test("in the order they run: the first runs when the turn ends, a steer is apart", () => {
    const rows = queueRows([queued("q3", 3), queued("q1", 1), queued("s", 2, { steering: true })]);
    assert.deepEqual(
      rows.map((r) => (r.kind === "queued" ? [r.entry.id, r.status] : [r.kind])),
      [
        ["q1", "next"],
        ["s", "steering"],
        ["q3", "waiting"],
      ],
    );
  });

  test("held after a stop: each says so, and the held line counts them", () => {
    const rows = queueRows([
      queued("q1", 1, { pausedAt: 5, pauseReason: "stopped" }),
      queued("q2", 2, { pausedAt: 5, pauseReason: "stopped" }),
    ]);
    assert.deepEqual(
      rows.map((r) => (r.kind === "queued" ? r.status : r.kind === "queueHeld" ? `held ${r.held.length}` : r.kind)),
      ["paused", "paused", "held 2"],
    );
    assert.deepEqual(queueRows([]), []);
  });

  test("the held line names only the held messages, not one queued after a new turn began", () => {
    const rows = queueRows([queued("a", 1, { pausedAt: 5, pauseReason: "stopped" }), queued("c", 3)]);
    const line = rows.find((r) => r.kind === "queueHeld");
    assert.deepEqual(line?.kind === "queueHeld" ? line.held.map((e) => e.id) : null, ["a"]);
  });
});

describe("queue restore batches", () => {
  test("in queue order, a batch at most QUEUE_RESTORE_MAX messages and one frame", () => {
    const many = Array.from({ length: QUEUE_RESTORE_MAX + 2 }, (_, i) => queued(`q${i}`, QUEUE_RESTORE_MAX + 2 - i));
    const batches = queueRestoreBatches(many);
    assert.deepEqual(
      batches.map((b) => b.length),
      [QUEUE_RESTORE_MAX, 2],
    );
    assert.equal(batches[0]![0]!.messageId, `q${QUEUE_RESTORE_MAX + 1}`, "lowest position first");
    const long = "长".repeat(200_000);
    assert.deepEqual(
      queueRestoreBatches([queued("a", 1, { text: long }), queued("b", 2, { text: long })]).map((b) => b.length),
      [1, 1],
      "two that would not fit one frame go apart",
    );
    const held = queueRestoreBatches([queued("h", 1, { pausedAt: 5, pauseReason: "stopped" })])[0]![0]!;
    assert.deepEqual(held, {
      messageId: "h",
      text: "h",
      resources: [],
      references: [],
      position: 1,
      pauseReason: "stopped",
    });
    const guarded = queueRestoreBatches([queued("g", 2, { expectedPermissionMode: "plan" })])[0]![0]!;
    assert.deepEqual(guarded, {
      messageId: "g",
      text: "g",
      resources: [],
      references: [],
      position: 2,
      pauseReason: null,
      expectedPermissionMode: "plan",
    });
  });
});

describe("guests (one-turn model)", () => {
  const FABLE = { ...MODEL, model: "fable" } as const;
  const userGuest = {
    model: FABLE,
    invitedBy: "user",
    inviter: null,
    fromTurnId: null,
    chain: 0,
    requestId: null,
    asOf: 0,
  } as const;
  const agentGuest = {
    model: FABLE,
    invitedBy: "agent",
    inviter: MODEL,
    fromTurnId: "a",
    chain: 1,
    requestId: null,
    asOf: 0,
  } as const;

  test("the same model as a guest is a new conversation of its own, not one that had to start over", () => {
    const full = {
      mode: "full",
      records: 2,
      omitted: 0,
      tokens: 80,
      after: 0,
      through: 2,
      uncertain: false,
      fromParent: false,
    } as const;
    const state = fromHistory(
      page({
        turns: [
          turn("a", { ordinal: 1, model: FABLE }),
          turn("b", { ordinal: 2, model: FABLE, guest: userGuest, handoff: full }),
          turn("c", { ordinal: 3, model: FABLE, handoff: full }),
        ],
        items: [item("1", "a", 1), item("2", "b", 2), item("3", "c", 3)],
      }),
    );
    const rows = conversationRows(state, []);
    const switches = rows.flatMap((r) => (r.kind === "switch" ? [r] : []));
    // The guest's turn has its header instead of a switch; the conversation's own model's next turn says what it
    // was handed (a whole package, yet no conversation of its that had to start over).
    assert.deepEqual(
      switches.map((r) => [r.turn.id, r.otherConversation]),
      [["c", true]],
    );
    assert.deepEqual(
      rows.flatMap((r) => (r.kind === "guest" ? [r.turn.id] : [])),
      ["b"],
    );
  });

  test("a guest's header goes above what it says, after the message that asked it; no switch around it", () => {
    const ask: Item = {
      id: "q",
      threadId: "t1",
      turnId: "b",
      ordinal: 2,
      createdAt: 2,
      updatedAt: 2,
      kind: "user_message",
      text: "you?",
      resources: [],
      origin: "user",
      taskId: null,
      references: [],
      guest: userGuest,
    };
    const state = fromHistory(
      page({
        turns: [
          turn("a", { ordinal: 1 }),
          turn("b", { ordinal: 2, model: FABLE, guest: userGuest }),
          turn("c", { ordinal: 3 }),
        ],
        items: [item("1", "a", 1), ask, item("2", "b", 3), item("3", "c", 4)],
      }),
    );
    const shape = conversationRows(state, []).map((r) =>
      r.kind === "item"
        ? `item:${r.item.id}`
        : r.kind === "turnEnd"
          ? `end:${r.turn.id}`
          : `${r.kind}:${"turn" in r ? (r.turn?.id ?? "") : ""}`,
    );
    assert.deepEqual(shape, ["item:1", "end:a", "item:q", "guest:b", "item:2", "end:b", "item:3", "end:c"]);
  });

  test("a guest that has said nothing yet still has its header, before its end or while it thinks", () => {
    // Its turn opens with the note the agent left it, which shows as the invitation's call, not as a message.
    const note: Item = {
      id: "n",
      threadId: "t1",
      turnId: "b",
      ordinal: 2,
      createdAt: 2,
      updatedAt: 2,
      kind: "user_message",
      text: "your view?",
      resources: [],
      origin: "agent",
      taskId: null,
      references: [],
      guest: agentGuest,
    };
    const running = fromHistory(
      page({
        turns: [
          turn("a"),
          turn("b", { ordinal: 2, model: FABLE, guest: agentGuest, status: "running", completedAt: null }),
        ],
        items: [item("1", "a", 1), note],
      }),
    );
    const rows = conversationRows(running, []);
    assert.equal(rows.at(-1)?.kind, "guest");
    assert.equal(thinkingTurn(running, rows)?.id, "b");
  });

  test("a delegation a guest makes goes under its header, also before it says anything", () => {
    const ask: Item = {
      id: "q",
      threadId: "t1",
      turnId: "b",
      ordinal: 2,
      createdAt: 2,
      updatedAt: 2,
      kind: "user_message",
      text: "you?",
      resources: [],
      origin: "user",
      taskId: null,
      references: [],
      guest: userGuest,
    };
    const call: Item = {
      id: "call",
      threadId: "t1",
      turnId: "b",
      ordinal: 3,
      createdAt: 3,
      updatedAt: 3,
      kind: "tool_call",
      tool: { kind: "mcp", server: "suco", tool: "delegate_task", input: {} },
      status: "completed",
      output: null,
    };
    const task = {
      id: "task1",
      requesterThreadId: "t1",
      childThreadId: "kid",
      title: "Review",
      task: "Review it",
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
      startedAt: 4,
      workMs: 0,
      resultTurnId: null,
      ordinal: 4,
      number: 1,
      waveId: "q",
      waveTitle: "q",
      waveStartedAt: 4,
      createdAt: 4,
      updatedAt: 4,
      completedAt: null,
    } as const;
    const guestTurn = turn("b", { ordinal: 2, model: FABLE, guest: userGuest });
    const rowKeys = (items: Item[], b: Turn) =>
      conversationRows(fromHistory(page({ turns: [turn("a"), b], items })), [], undefined, [task]).map((r) => r.key);
    assert.deepEqual(rowKeys([item("1", "a", 1), ask, call, item("r", "b", 5)], guestTurn), [
      "1",
      "end:a",
      "q",
      "guest:b",
      "task:task1",
      "r",
      "end:b",
    ]);
    const working = { ...guestTurn, status: "running", completedAt: null } as const;
    assert.deepEqual(rowKeys([item("1", "a", 1), ask, call], working), ["1", "end:a", "q", "guest:b", "task:task1"]);
  });

  test("the conversation's own model switched while guests spoke: the switch is from its own last turn", () => {
    const OPUS = { ...MODEL, model: "opus" } as const;
    const state = fromHistory(
      page({
        turns: [
          turn("a", { ordinal: 1 }),
          turn("b", { ordinal: 2, model: FABLE, guest: userGuest }),
          turn("c", { ordinal: 3, model: OPUS }),
        ],
        items: [item("1", "a", 1), item("2", "b", 2), item("3", "c", 3)],
      }),
    );
    const switches = conversationRows(state, []).flatMap((r) => (r.kind === "switch" ? [r] : []));
    assert.deepEqual(
      switches.map((r) => [r.turn.id, r.from?.model]),
      [["c", "m"]],
    );
  });

  test("an agent's invitation shows as its call, not as a message; queued, it still runs first", () => {
    const note: Item = {
      id: "n",
      threadId: "t1",
      turnId: "b",
      ordinal: 2,
      createdAt: 2,
      updatedAt: 2,
      kind: "user_message",
      text: "your view?",
      resources: [],
      origin: "agent",
      taskId: null,
      references: [],
      guest: agentGuest,
    };
    const state = fromHistory(
      page({ turns: [turn("a"), turn("b", { ordinal: 2, guest: agentGuest })], items: [item("1", "a", 1), note] }),
    );
    assert.ok(!conversationRows(state, []).some((r) => r.kind === "item" && r.item.id === "n"));
    const rows = queueRows([queued("inv", 1, { origin: "agent", guest: agentGuest }), queued("mine", 2)]);
    // Queued, it shows as a line of its own (`Queued.tsx`), where it runs: before what the user queued after it.
    assert.deepEqual(
      rows.map((r) => (r.kind === "queued" ? [r.entry.id, r.status] : [r.kind])),
      [
        ["inv", "next"],
        ["mine", "waiting"],
      ],
    );
  });

  test("an undo sends a message meant for another model back to it", () => {
    const [restore] = queueRestoreBatches([queued("g", 1, { guest: userGuest }), queued("p", 2)])[0]!;
    assert.deepEqual(restore?.modelOverride, FABLE);
    assert.equal(queueRestoreBatches([queued("p", 2)])[0]![0]!.modelOverride, undefined);
  });

  test("queueRestoreBatches preserves uiAction metadata on queued card submissions and omits it when absent", () => {
    const uiAction = {
      sourceItemId: "item-assistant-1",
      source: "fence" as const,
      blockIndex: 1,
      actionId: "confirm_plan",
    };
    const [withAction, plain] = queueRestoreBatches([queued("u-ui", 1, { uiAction }), queued("u-plain", 2)])[0]!;
    assert.deepEqual(withAction?.uiAction, uiAction);
    assert.notEqual(withAction?.uiAction, uiAction);
    assert.equal(plain?.uiAction, undefined);
    assert.equal(Object.hasOwn(plain!, "uiAction"), false);
  });
});

describe("rollback in the loaded record (PRD §7.2 D)", () => {
  test("the turns from the one rolled back to go with their items and requests; earlier ones stay", () => {
    let state = fromHistory(
      page({
        sequence: 10,
        turns: [turn("u1", { ordinal: 1 }), turn("u2", { ordinal: 2 }), turn("u3", { ordinal: 3 })],
        items: [item("a", "u1", 1), item("b", "u1", 2), item("c", "u2", 3), item("d", "u3", 5)],
        requests: [request("r1", "u1", 2), request("r2", "u2", 4), { ...request("r3", "u3", 6), turnId: null }],
      }),
    );
    state = applyConversationEvent(
      state,
      event("thread.rolledBack", {
        threadId: "t1",
        fromTurnOrdinal: 2,
        fromOrdinal: 3,
        conversations: [],
        contextClearPending: false,
        promoted: [],
        lastTaskNumber: null,
        rolledBackAt: 1,
      }),
    );
    assert.deepEqual([...state.turns.keys()], ["u1"]);
    assert.deepEqual([...state.items.keys()], ["a", "b"]);
    assert.deepEqual([...state.requests.keys()], ["r1"]);
    // Another thread's rollback leaves it as it is.
    const other = applyConversationEvent(
      state,
      event("thread.rolledBack", {
        threadId: "t2",
        fromTurnOrdinal: 1,
        fromOrdinal: 1,
        conversations: [],
        contextClearPending: false,
        promoted: [],
        lastTaskNumber: null,
        rolledBackAt: 1,
      }),
    );
    assert.equal(other, state);
  });

  test("turn.checklistUpdated updates ConversationState.turns and rowText indexes checklist only when expanded", () => {
    let state = fromHistory({
      sequence: 1,
      threadId: "t1",
      turns: [turn("u1", { status: "running", completedAt: null })],
      items: [item("m1", "u1", 1, "go")],
      requests: [],
      hasMore: false,
    });
    const checklist = {
      steps: [{ title: "独特步骤标题", status: "completed" as const }],
      explanation: "独特步骤说明",
      updatedAt: 150,
    };
    state = applyConversationEvent(state, event("turn.checklistUpdated", { threadId: "t1", turnId: "u1", checklist }));
    assert.deepEqual(state.turns.get("u1")?.checklist, checklist);

    const epRow: ConversationRow = {
      kind: "episode",
      key: "episode:e1",
      episodeId: "e1",
      live: false,
      spinning: false,
      summary: "用时 3 秒 · 完成 1 步",
      outcomes: [],
      steps: [],
      images: [],
      innerKeys: [],
      checklists: [checklist],
    };
    assert.equal(rowText(epRow, { isEpisodeOpen: () => false }).includes("独特步骤标题"), false);
    assert.equal(rowText(epRow, { isEpisodeOpen: () => false }).includes("独特步骤说明"), false);
    assert.equal(rowText(epRow, { isEpisodeOpen: () => true }).includes("独特步骤标题"), true);
    assert.equal(rowText(epRow, { isEpisodeOpen: () => true }).includes("独特步骤说明"), true);

    const snapRow: ConversationRow = {
      kind: "checklistSnapshot",
      key: "checklist:u1",
      turnId: "u1",
      summary: "步骤 1/1 · 已中断",
      failedLabel: null,
      checklist,
    };
    assert.equal(rowText(snapRow, { isChecklistSnapshotOpen: () => false }).includes("独特步骤标题"), false);
    assert.equal(rowText(snapRow, { isChecklistSnapshotOpen: () => true }).includes("独特步骤标题"), true);
    assert.equal(rowText(snapRow, { isChecklistSnapshotOpen: () => true }).includes("独特步骤说明"), true);
  });

  test("F-01: resumeQueuePlan returns thread permissionMode only when a paused entry is protected", () => {
    const baseEntry: QueueEntry = {
      id: "q1",
      threadId: "t1",
      text: "hello",
      resources: [],
      references: [],
      position: 1,
      steering: false,
      preparing: false,
      pausedAt: null,
      pauseReason: null,
      origin: "user",
      taskId: null,
      generation: null,
      guest: null,
      createdAt: 1,
    };
    const threads = new Map([["t1", { permissionMode: "ask" as const }]]) as unknown as Parameters<
      typeof resumeQueuePlan
    >[0]["threads"];

    assert.equal(resumeQueuePlan({ threads, queues: new Map() }, "t1").expectedPermissionMode, undefined);
    assert.equal(
      resumeQueuePlan({ threads, queues: new Map([["t1", [{ ...baseEntry, pausedAt: 10 }]]]) }, "t1")
        .expectedPermissionMode,
      undefined,
    );
    assert.equal(
      resumeQueuePlan({ threads, queues: new Map([["t1", [{ ...baseEntry, expectedPermissionMode: "plan" }]]]) }, "t1")
        .expectedPermissionMode,
      undefined,
    );
    assert.equal(
      resumeQueuePlan(
        { threads, queues: new Map([["t1", [{ ...baseEntry, pausedAt: 10, expectedPermissionMode: "plan" }]]]) },
        "t1",
      ).expectedPermissionMode,
      "ask",
    );

    // In-flight steering protected entry B + ordinary paused C: held banner shows only C, and confirmation must NOT derive from B
    const steeringProtectedB: QueueEntry = {
      ...baseEntry,
      id: "B",
      position: 1,
      steering: true,
      pausedAt: 10,
      pauseReason: "stopped",
      expectedPermissionMode: "plan",
    };
    const ordinaryPausedC: QueueEntry = {
      ...baseEntry,
      id: "C",
      position: 2,
      steering: false,
      pausedAt: 10,
      pauseReason: "stopped",
    };
    const heldMixed = queueRows([steeringProtectedB, ordinaryPausedC]).find((r) => r.kind === "queueHeld");
    assert.deepEqual(
      heldMixed?.kind === "queueHeld" ? heldMixed.held.map((e) => e.id) : [],
      ["C"],
      "held banner excludes in-flight steering entry B",
    );
    assert.equal(
      resumeQueuePlan({ threads, queues: new Map([["t1", [steeringProtectedB, ordinaryPausedC]]]) }, "t1")
        .expectedPermissionMode,
      undefined,
      "resumeQueuePlan must ignore in-flight steering protected entry B",
    );

    // Only in-flight steering protected B: no held banner, no permission confirmation
    assert.equal(
      queueRows([steeringProtectedB]).find((r) => r.kind === "queueHeld"),
      undefined,
    );
    assert.equal(
      resumeQueuePlan({ threads, queues: new Map([["t1", [steeringProtectedB]]]) }, "t1").expectedPermissionMode,
      undefined,
    );

    // In-flight steering protected B + held protected D: held shows only D, confirmation comes from D
    const heldProtectedD: QueueEntry = {
      ...baseEntry,
      id: "D",
      position: 3,
      steering: false,
      pausedAt: 10,
      pauseReason: "stopped",
      expectedPermissionMode: "plan",
    };
    const heldWithProtectedD = queueRows([steeringProtectedB, heldProtectedD]).find((r) => r.kind === "queueHeld");
    assert.deepEqual(heldWithProtectedD?.kind === "queueHeld" ? heldWithProtectedD.held.map((e) => e.id) : [], ["D"]);
    assert.equal(
      resumeQueuePlan({ threads, queues: new Map([["t1", [steeringProtectedB, heldProtectedD]]]) }, "t1")
        .expectedPermissionMode,
      "ask",
    );

    // R1-1: resumeQueuePlan returns exact held entryIds (in position order) + expectedPermissionMode
    assert.deepEqual(
      resumeQueuePlan({ threads, queues: new Map([["t1", [steeringProtectedB, ordinaryPausedC]]]) }, "t1"),
      { entryIds: ["C"] },
    );
    assert.deepEqual(resumeQueuePlan({ threads, queues: new Map([["t1", [steeringProtectedB]]]) }, "t1"), {
      entryIds: [],
    });
    assert.deepEqual(
      resumeQueuePlan(
        { threads, queues: new Map([["t1", [heldProtectedD, steeringProtectedB, ordinaryPausedC]]]) },
        "t1",
      ),
      { entryIds: ["C", "D"], expectedPermissionMode: "ask" },
    );
  });

  test("classifyHeldQueue and queueRows surface preparing and skill_unavailable entries cleanly", () => {
    const preparingEntry: QueueEntry = queued("q-prep", 1, { preparing: true });
    const waitingEntry: QueueEntry = queued("q-wait", 2);
    const prepRows = queueRows([waitingEntry, preparingEntry]);
    assert.deepEqual(
      prepRows.map((r) => (r.kind === "queued" ? [r.entry.id, r.status] : [r.kind])),
      [
        ["q-prep", "preparing"],
        ["q-wait", "next"],
      ],
    );

    const skillUnavailableEntry: QueueEntry = {
      id: "q-unavail",
      threadId: "t1",
      text: "$quick-note 待发送",
      resources: [],
      references: [],
      skills: [{ start: 0, end: 11, name: "quick-note", identity: `file:${"a".repeat(32)}` }],
      position: 1,
      steering: false,
      preparing: false,
      pausedAt: 10,
      pauseReason: "skill_unavailable",
      origin: "user",
      taskId: null,
      generation: null,
      guest: null,
      createdAt: 1,
    };
    const plainPaused: QueueEntry = {
      ...skillUnavailableEntry,
      id: "q-plain",
      text: "hello",
      skills: [],
      position: 2,
      pauseReason: "stopped",
    };

    const heldOnly = classifyHeldQueue([skillUnavailableEntry], "ask");
    assert.deepEqual(
      heldOnly.resumable.map((e) => e.id),
      ["q-unavail"],
    );
    assert.deepEqual(
      heldOnly.skillUnavailable.map((e) => e.id),
      ["q-unavail"],
    );

    const mixed = classifyHeldQueue([skillUnavailableEntry, plainPaused], "ask");
    assert.deepEqual(
      mixed.resumable.map((e) => e.id),
      ["q-unavail", "q-plain"],
    );
    assert.deepEqual(
      mixed.skillUnavailable.map((e) => e.id),
      ["q-unavail"],
    );

    const protectedUnavailable: QueueEntry = {
      ...skillUnavailableEntry,
      id: "q-unavail-protected",
      expectedPermissionMode: "plan",
    };
    const codexThread = {
      id: "t1",
      model: { provider: "codex", model: "gpt-6-luna", effort: null, speed: null, ultracode: false },
      permissionMode: "ask",
    } as never;
    const threads = new Map([["t1", codexThread]]);
    assert.deepEqual(
      resumeQueuePlan({ threads, queues: new Map([["t1", [protectedUnavailable, plainPaused]]]) }, "t1"),
      {
        entryIds: ["q-unavail-protected", "q-plain"],
        expectedPermissionMode: "ask",
      },
    );
  });

  test("Stage 5c-2 (M3-R2): conversationRows preserves live.truncated on streaming assistant rows until recorded completion", () => {
    const state = fromHistory(page({ turns: [turn("a", { status: "running", completedAt: null })], items: [] }));
    const truncatedLive: LiveItem = {
      threadId: "t1",
      turnId: "a",
      itemId: "live-trunc-1",
      kind: "assistant_message",
      text: '```suco-ui\n{"version":1,"fallbackText":"B","root":{"type":"text","content":"B"}}\n```',
      truncated: true,
    };

    const liveRows = conversationRows(state, [truncatedLive]);
    const liveRow = liveRows.find((r) => r.kind === "live" && r.live.itemId === "live-trunc-1");
    assert.ok(liveRow && liveRow.kind === "live");
    assert.equal(liveRow.live.truncated, true);

    const recordedItem: Item = {
      id: "live-trunc-1",
      threadId: "t1",
      turnId: "a",
      ordinal: 1,
      createdAt: 1,
      updatedAt: 2,
      kind: "assistant_message",
      text: [
        '```suco-ui\n{"version":1,"fallbackText":"A","root":{"type":"text","content":"A"}}\n```',
        '```suco-ui\n{"version":1,"fallbackText":"B","root":{"type":"text","content":"B"}}\n```',
      ].join("\n\n"),
    };
    const recordedState = fromHistory(
      page({ turns: [turn("a", { status: "completed", completedAt: 2 })], items: [recordedItem] }),
    );
    const finalizedRows = conversationRows(recordedState, []);
    const itemRow = finalizedRows.find((r) => r.kind === "item" && r.item.id === "live-trunc-1");
    assert.ok(itemRow && itemRow.kind === "item" && itemRow.item.kind === "assistant_message");
    assert.equal(
      finalizedRows.some((r) => r.kind === "live"),
      false,
    );
  });

  test("questionReply queue entries stay isolated from ordinary queue ordering, held banner, resume, and restore", () => {
    const steeringReply: QueueEntry = queued("qr-steer", 1, {
      steering: true,
      questionReply: { sourceItemId: "item-q1", questionIndices: [0] },
    });
    const uncertainReply: QueueEntry = queued("qr-uncertain", 2, {
      steering: false,
      pausedAt: 50,
      pauseReason: "steer_uncertain",
      questionReply: { sourceItemId: "item-q1", questionIndices: [1] },
    });
    const ordinaryNext: QueueEntry = queued("ord-1", 3);
    const ordinaryWait: QueueEntry = queued("ord-2", 4);
    const ordinaryHeld: QueueEntry = queued("ord-held", 5, { pausedAt: 60, pauseReason: "stopped" });

    assert.equal(isQuestionReplyEntry(steeringReply), true);
    assert.equal(isQuestionReplyEntry(uncertainReply), true);
    assert.equal(isQuestionReplyEntry(ordinaryNext), false);
    assert.equal(hasOrdinaryQueuedMessages([steeringReply, uncertainReply]), false);
    assert.equal(hasOrdinaryQueuedMessages([uncertainReply, ordinaryNext]), true);

    // Steering and uncertain question replies must not consume the "next" slot or enter QueueHeld.
    const rows = queueRows([steeringReply, uncertainReply, ordinaryNext, ordinaryWait]);
    assert.deepEqual(
      rows.map((r) => (r.kind === "queued" ? [r.entry.id, r.status] : [r.kind])),
      [
        ["qr-steer", "steering"],
        ["qr-uncertain", "paused"],
        ["ord-1", "next"],
        ["ord-2", "waiting"],
      ],
    );
    assert.equal(
      rows.some((r) => r.kind === "queueHeld"),
      false,
      "uncertain questionReply alone must not produce an ordinary queueHeld banner",
    );

    // Mixed with an ordinary held message: QueueHeld and resumeQueuePlan include ONLY ordinaryHeld.
    const mixedRows = queueRows([uncertainReply, ordinaryHeld]);
    const heldRow = mixedRows.find((r) => r.kind === "queueHeld");
    assert.ok(heldRow && heldRow.kind === "queueHeld");
    assert.deepEqual(
      heldRow.held.map((e) => e.id),
      ["ord-held"],
    );

    const threads = new Map([["t1", { permissionMode: "ask" as const }]]) as unknown as Parameters<
      typeof resumeQueuePlan
    >[0]["threads"];
    assert.deepEqual(resumeQueuePlan({ threads, queues: new Map([["t1", [uncertainReply]]]) }, "t1"), {
      entryIds: [],
    });
    assert.deepEqual(resumeQueuePlan({ threads, queues: new Map([["t1", [uncertainReply, ordinaryHeld]]]) }, "t1"), {
      entryIds: ["ord-held"],
    });

    // queueRestoreBatches strips any questionReply entry so undo can never turn one into a normal queued turn.
    const batches = queueRestoreBatches([uncertainReply, ordinaryHeld]);
    assert.deepEqual(
      batches.flat().map((e) => e.messageId),
      ["ord-held"],
    );
  });

  test("classifyHeldQueue, queueRows, and resumeQueuePlan hold provider_changed entries until explicit user resume", () => {
    const providerChangedEntry = queued("q-prov", 1, {
      pausedAt: 100,
      pauseReason: "provider_changed",
    });
    const ordinaryStopped = queued("q-stop", 2, { pausedAt: 101, pauseReason: "stopped" });

    assert.equal(isProviderChangedPause(providerChangedEntry.pauseReason), true);
    assert.equal(isProviderChangedPause(ordinaryStopped.pauseReason), false);
    assert.equal(isProviderChangedPause(null), false);

    const rows = queueRows([providerChangedEntry, ordinaryStopped]);
    assert.deepEqual(
      rows.map((r) =>
        r.kind === "queued"
          ? [r.entry.id, r.status]
          : r.kind === "queueHeld"
            ? [r.kind, r.held.map((e) => e.id)]
            : [r.kind],
      ),
      [
        ["q-prov", "paused"],
        ["q-stop", "paused"],
        ["queueHeld", ["q-prov", "q-stop"]],
      ],
    );

    const classified = classifyHeldQueue([providerChangedEntry, ordinaryStopped], "ask");
    assert.deepEqual(
      classified.providerChanged.map((e) => e.id),
      ["q-prov"],
    );
    assert.deepEqual(
      classified.resumable.map((e) => e.id),
      ["q-prov", "q-stop"],
    );

    const threads = new Map([["t1", { permissionMode: "ask" as const }]]) as unknown as Parameters<
      typeof resumeQueuePlan
    >[0]["threads"];
    assert.deepEqual(
      resumeQueuePlan({ threads, queues: new Map([["t1", [providerChangedEntry, ordinaryStopped]]]) }, "t1"),
      { entryIds: ["q-prov", "q-stop"] },
    );

    const restored = queueRestoreBatches([providerChangedEntry])[0]![0]!;
    assert.equal(restored.pauseReason, "provider_changed");
  });

  test("detached window (hasNewer) suppresses trailing turnEnd, future tasks, unrecorded live items, and thinkingTurn", () => {
    const t1 = turn("a", { ordinal: 1, completedAt: 200 });
    const t2 = turn("b", { ordinal: 2, completedAt: 400 });
    const t3 = turn("c", { ordinal: 3, status: "running", completedAt: null });
    const windowState = fromHistory({
      ...page({
        turns: [t1, t2],
        items: [item("a1", "a", 1), item("b1", "b", 2)],
        hasMore: false,
      }),
      hasNewer: true,
    });
    const inWindowTask = {
      id: "task-in",
      requesterThreadId: "t1",
      childThreadId: "c1",
      ordinal: 2,
      status: "completed",
    } as unknown as Task;
    const futureTask = {
      id: "task-future",
      requesterThreadId: "t1",
      childThreadId: "c2",
      ordinal: 99,
      status: "running",
    } as unknown as Task;

    const rows = conversationRows(windowState, [live("future-live", "c", "streaming tail")], undefined, [
      inWindowTask,
      futureTask,
    ]);
    // Turn "a" ended before turn "b" started, so "end:a" stays; trailing turn "b" is partialEnd so NO fake "end:b",
    // NO future task, and NO unrecorded tail live item.
    assert.deepEqual(
      rows.map((r) => r.key),
      ["a1", "end:a", "b1", "task:task-in"],
    );

    const runningWindow = fromHistory({
      ...page({
        turns: [t3],
        items: [{ ...item("c1", "c", 10), kind: "user_message" } as Item],
      }),
      hasNewer: true,
    });
    assert.equal(thinkingTurn(runningWindow, conversationRows(runningWindow, [])), null);
  });

  test("applyConversationEvent ignores newer tail writes on detached window and clears hasNewer when rollback reaches window", () => {
    let detached = fromHistory({
      ...page({
        sequence: 10,
        turns: [turn("a", { ordinal: 1 }), turn("b", { ordinal: 2 })],
        items: [item("a1", "a", 1), item("b1", "b", 2)],
        hasMore: false,
      }),
      hasNewer: true,
    });
    seq = 10;
    // New turn at tail is ignored on detached window.
    detached = applyConversationEvent(
      detached,
      event("turn.requested", {
        turn: turn("z", { ordinal: 10 }),
        message: { ...item("z1", "z", 50), kind: "user_message" },
      }),
    );
    assert.equal(detached.turns.has("z"), false);
    assert.equal(detached.items.has("z1"), false);

    // Out-of-window item beyond newestOrdinal is ignored, while in-window update applies.
    detached = applyConversationEvent(detached, event("item.recorded", { item: item("future", "z", 51) }));
    assert.equal(detached.items.has("future"), false);
    detached = applyConversationEvent(detached, event("item.recorded", { item: item("b1", "b", 2, "edited") }));
    assert.equal((detached.items.get("b1") as Extract<Item, { kind: "assistant_message" }>).text, "edited");

    // Rollback strictly beyond window+1 keeps hasNewer=true.
    detached = applyConversationEvent(
      detached,
      event("thread.rolledBack", {
        threadId: "t1",
        fromTurnOrdinal: 9,
        fromOrdinal: 40,
        conversations: [],
        contextClearPending: false,
        promoted: [],
        lastTaskNumber: null,
        rolledBackAt: 1,
      }),
    );
    assert.equal(detached.hasNewer, true);

    // Rollback reaching the window clears hasNewer (window is now live tail).
    detached = applyConversationEvent(
      detached,
      event("thread.rolledBack", {
        threadId: "t1",
        fromTurnOrdinal: 2,
        fromOrdinal: 2,
        conversations: [],
        contextClearPending: false,
        promoted: [],
        lastTaskNumber: null,
        rolledBackAt: 2,
      }),
    );
    assert.equal(detached.hasNewer, undefined);
    assert.deepEqual([...detached.items.keys()], ["a1"]);
  });

  test("artifact_delivery merges into Turn.deliveries, stays preserved across prependHistory, and emits no row", () => {
    const refRev1: ArtifactRef = {
      kind: "artifact_revision",
      environmentId: "00000000-0000-4000-8000-000000000001",
      artifactId: "10000000-0000-4000-8000-000000000001",
      revisionId: "20000000-0000-4000-8000-000000000001",
      manifestId: "30000000-0000-4000-8000-000000000001",
      entryPath: "demo.html",
      title: "Demo",
      artifactKind: "html",
      mime: "text/html",
      size: 100,
    };
    const refRev2: ArtifactRef = {
      ...refRev1,
      revisionId: "20000000-0000-4000-8000-000000000002",
      manifestId: "30000000-0000-4000-8000-000000000002",
    };
    const userItem: Item = {
      id: "u1",
      threadId: "t1",
      turnId: "a",
      ordinal: 1,
      createdAt: 1,
      updatedAt: 1,
      kind: "user_message",
      text: "make a demo",
      resources: [],
      origin: "user",
      taskId: null,
      references: [],
    };
    let state = fromHistory(
      page({
        sequence: 10,
        turns: [turn("a", { status: "running", completedAt: null })],
        items: [userItem],
      }),
    );
    seq = 10;
    const toolItem: Item = {
      id: "tool-1",
      threadId: "t1",
      turnId: "a",
      ordinal: 2,
      createdAt: 15,
      updatedAt: 18,
      kind: "tool_call",
      tool: { kind: "mcp", server: "suco", tool: "publish_artifact", input: {} },
      status: "completed",
      output: "ok",
    };
    const d1: Item = {
      id: "deliv-1",
      threadId: "t1",
      turnId: "a",
      ordinal: 3,
      createdAt: 20,
      updatedAt: 20,
      kind: "artifact_delivery",
      resources: [refRev1],
    };
    const d2: Item = {
      id: "deliv-2",
      threadId: "t1",
      turnId: "a",
      ordinal: 4,
      createdAt: 30,
      updatedAt: 30,
      kind: "artifact_delivery",
      resources: [refRev2],
    };
    state = applyConversationEvent(state, event("item.recorded", { item: toolItem }));
    state = applyConversationEvent(state, event("item.recorded", { item: d1 }));
    // Duplicate same item.recorded is strictly idempotent.
    const afterDup = applyConversationEvent(state, event("item.recorded", { item: d1 }));
    assert.equal(afterDup.turns.get("a")?.deliveries?.items[0]?.revisionCount, 1);
    assert.equal(afterDup.turns.get("a")?.deliveries?.total, 1);

    state = applyConversationEvent(afterDup, event("item.recorded", { item: d2 }));
    state = applyConversationEvent(state, event("item.recorded", { item: item("a1", "a", 5, "Done!") }));
    state = applyConversationEvent(
      state,
      event("turn.completed", {
        threadId: "t1",
        turnId: "a",
        status: "completed",
        error: null,
        usage: null,
        completedAt: 40,
      }),
    );

    const turnA = state.turns.get("a");
    assert.equal(turnA?.deliveries?.total, 1);
    assert.equal(turnA?.deliveries?.items.length, 1);
    assert.equal(turnA?.deliveries?.items[0]?.revisionId, refRev2.revisionId);
    assert.equal(turnA?.deliveries?.items[0]?.revisionCount, 2);

    // artifact_delivery stays in state.items for ordinal continuity, emits NO conversation row,
    // and never disrupts attachEnds on the final reply.
    assert.equal(state.items.has("deliv-1"), true);
    assert.equal(state.items.has("deliv-2"), true);
    const rawRows = conversationRows(state, []);
    assert.equal(
      rawRows.some((r) => r.key === "deliv-1" || r.key === "deliv-2"),
      false,
    );
    const attached = attachEnds(rawRows);
    const replyRow = attached.find((r) => r.kind === "item" && r.item.id === "a1");
    assert.ok(replyRow?.kind === "item" && replyRow.end?.id === "a");
    assert.equal(replyRow.end.deliveries?.items[0]?.revisionId, refRev2.revisionId);

    // prependHistory fills missing deliveries from an older page while preserving newer live deliveries.
    const withoutLiveDeliveries = fromHistory(
      page({
        sequence: 20,
        turns: [turn("a")],
        items: [item("a1", "a", 4, "Done!")],
        hasMore: true,
      }),
    );
    const olderWithDeliveries = page({
      sequence: 20,
      turns: [turn("a", { deliveries: turnA?.deliveries })],
      items: [userItem],
      hasMore: false,
    });
    const prepended = prependHistory(withoutLiveDeliveries, olderWithDeliveries);
    assert.equal(prepended.turns.get("a")?.deliveries?.items[0]?.revisionId, refRev2.revisionId);
  });

  test("M8: item.recorded and turn.completed adopt authoritative WS turnDeliveries while capture tools without turnDeliveries leave deliveries untouched", () => {
    const generatedImg: ArtifactRef = {
      kind: "artifact_revision",
      environmentId: "00000000-0000-4000-8000-000000000001",
      artifactId: "10000000-0000-4000-8000-000000000010",
      revisionId: "20000000-0000-4000-8000-000000000010",
      manifestId: "30000000-0000-4000-8000-000000000010",
      entryPath: "render.png",
      title: "Render",
      artifactKind: "image",
      mime: "image/png",
      size: 512,
    };
    const captureShot: ArtifactRef = {
      kind: "artifact_revision",
      environmentId: "00000000-0000-4000-8000-000000000001",
      artifactId: "10000000-0000-4000-8000-000000000099",
      revisionId: "20000000-0000-4000-8000-000000000099",
      manifestId: "30000000-0000-4000-8000-000000000099",
      entryPath: "capture.png",
      title: "Capture",
      artifactKind: "image",
      mime: "image/png",
      size: 256,
    };
    const authoritativeFromTool: TurnDeliveries = {
      items: [
        {
          artifactId: generatedImg.artifactId,
          revisionId: generatedImg.revisionId,
          ref: generatedImg,
          deliveryOrdinal: 2,
          deliveredAt: 20,
          revisionCount: 1,
        },
      ],
      total: 1,
    };
    const authoritativeOnComplete: TurnDeliveries = {
      items: authoritativeFromTool.items,
      total: 66,
    };
    let state = fromHistory(
      page({
        sequence: 30,
        turns: [turn("a", { status: "running", completedAt: null })],
        items: [],
      }),
    );
    seq = 30;

    // 1. Native deliverable tool_call completion carries authoritative WS turnDeliveries -> updates turn.deliveries.
    const nativeDeliverableTool: Item = {
      id: "tool-gen",
      threadId: "t1",
      turnId: "a",
      ordinal: 2,
      createdAt: 15,
      updatedAt: 20,
      kind: "tool_call",
      tool: { kind: "other", name: "image_generate", input: {} },
      status: "completed",
      output: "ok",
      resources: [generatedImg],
    };
    state = applyConversationEvent(
      state,
      event("item.recorded", { item: nativeDeliverableTool, turnDeliveries: authoritativeFromTool }),
    );
    assert.deepEqual(state.turns.get("a")?.deliveries, authoritativeFromTool);

    // 2. Non-deliverable capture tool_call without turnDeliveries must NOT pollute turn.deliveries.
    const captureTool: Item = {
      id: "tool-cap",
      threadId: "t1",
      turnId: "a",
      ordinal: 3,
      createdAt: 25,
      updatedAt: 26,
      kind: "tool_call",
      tool: { kind: "other", name: "browser_screenshot", input: {} },
      status: "completed",
      output: "captured",
      resources: [captureShot],
    };
    state = applyConversationEvent(state, event("item.recorded", { item: captureTool }));
    assert.deepEqual(state.turns.get("a")?.deliveries, authoritativeFromTool);

    // 3. turn.completed carrying authoritative turnDeliveries overwrites turn.deliveries (e.g. exact >64 count).
    state = applyConversationEvent(
      state,
      event("turn.completed", {
        threadId: "t1",
        turnId: "a",
        status: "completed",
        error: null,
        usage: null,
        completedAt: 40,
        turnDeliveries: authoritativeOnComplete,
      }),
    );
    assert.deepEqual(state.turns.get("a")?.deliveries, authoritativeOnComplete);

    // 4. R2-S1: Out-of-window tool_call completion (hasMore: true, ordinal < oldestOrdinal) still updates
    // authoritative turnDeliveries on an already-loaded turn without inserting the out-of-window item.
    const windowed = fromHistory(
      page({
        sequence: 50,
        turns: [turn("a", { status: "running", completedAt: null })],
        items: [item("later-msg", "a", 10, "working...")],
        hasMore: true,
      }),
    );
    seq = 50;
    const outOfWindowTool: Item = { ...nativeDeliverableTool, id: "tool-earlier", ordinal: 2 };
    const afterOutOfWindow = applyConversationEvent(
      windowed,
      event("item.recorded", { item: outOfWindowTool, turnDeliveries: authoritativeFromTool }),
    );
    assert.equal(afterOutOfWindow.items.has("tool-earlier"), false);
    assert.deepEqual(afterOutOfWindow.turns.get("a")?.deliveries, authoritativeFromTool);
  });
});
