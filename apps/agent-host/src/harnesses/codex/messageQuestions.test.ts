import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { isWellFormedText } from "@suco/protocol";
import { type HarnessEvent, SteerRejected } from "../contract.ts";
import { CodexSession, formatCodexQuestionReply } from "./adapter.ts";
import { RpcError } from "./appServer.ts";
import { CodexThreadMapper, parseCodexMessageQuestions } from "./mapping.ts";
import { INVALID_PARAMS, INVALID_REQUEST } from "./protocol.ts";

const THREAD = "th-mq-1";

function makeGoal(status: string) {
  return {
    threadId: THREAD,
    objective: "finish",
    status,
    tokenBudget: null,
    tokensUsed: 0,
    timeUsedSeconds: 0,
    createdAt: 100,
    updatedAt: 100,
  };
}

function fakeSession(answers: Record<string, (params: Record<string, unknown>) => unknown> = {}) {
  const requests: { method: string; params: Record<string, unknown> }[] = [];
  const events: HarnessEvent[] = [];
  const logs: unknown[][] = [];
  const server = {
    request: async (method: string, params: Record<string, unknown>) => {
      requests.push({ method, params });
      const answer = answers[method];
      return answer ? answer(params) : {};
    },
  };
  const adapter = {
    log: (...parts: unknown[]) => logs.push(parts),
    forget: () => {},
    closing: () => {},
    resolveSelection: () => ({ model: "gpt-6-luna", effort: "low", serviceTier: "default" }),
  };
  const session = new CodexSession(adapter as never, server as never, THREAD, {
    threadId: "suco-mq-1",
    cwd: "/tmp",
    resume: null,
    selection: { provider: "codex", model: "gpt-6-luna", effort: "low", speed: null, ultracode: false } as never,
    permissionMode: "ask",
    suco: null,
    onEvent: (e) => events.push(e),
  });
  const notify = (method: string, params: Record<string, unknown>) =>
    session.handle({ method, params: { threadId: THREAD, ...params } } as never);
  return { session, requests, events, logs, notify };
}

describe("Codex async agentMessage.questions mapping", () => {
  test("maps valid async agentMessage questions (options and free-text) while preserving verbatim text", () => {
    const logs: unknown[][] = [];
    const mapper = new CodexThreadMapper(THREAD, null, (...p) => logs.push(p));
    mapper.map({
      method: "turn/started",
      params: { threadId: THREAD, turn: { id: "turn-1", status: "inProgress", items: [], error: null } },
    });

    const verbatimText = "Which approach?\n- Option A\n- Option B\n\nAny constraints?";
    const events = mapper.map({
      method: "item/completed",
      params: {
        threadId: THREAD,
        turnId: "turn-1",
        item: {
          type: "agentMessage",
          id: "call_async_1",
          text: verbatimText,
          phase: "final_answer",
          delivery: "async",
          questions: [
            { title: "Which approach?", options: ["Option A", "Option B"] },
            { title: "Any constraints?", options: null },
          ],
        },
      },
    });

    assert.equal(logs.length, 0);
    assert.deepEqual(events, [
      {
        type: "message.completed",
        turnId: "turn-1",
        itemId: "call_async_1",
        text: verbatimText,
        phase: "final",
        questions: [
          { title: "Which approach?", options: ["Option A", "Option B"] },
          { title: "Any constraints?", options: [] },
        ],
      },
    ]);
  });

  test("drops malformed, non-async, empty, secret, or oversized questions while preserving verbatim text", () => {
    const invalidCases: Array<{ name: string; item: Record<string, unknown> }> = [
      {
        name: "non-async delivery",
        item: { delivery: null, questions: [{ title: "Pick one?", options: ["A"] }] },
      },
      {
        name: "empty questions array",
        item: { delivery: "async", questions: [] },
      },
      {
        name: "blank title",
        item: { delivery: "async", questions: [{ title: "   \n ", options: null }] },
      },
      {
        name: "empty options array (must be null/undefined for free-text)",
        item: { delivery: "async", questions: [{ title: "Question?", options: [] }] },
      },
      {
        name: "blank option label",
        item: { delivery: "async", questions: [{ title: "Question?", options: ["A", "  "] }] },
      },
      {
        name: "secret question flag",
        item: { delivery: "async", questions: [{ title: "API key?", options: null, isSecret: true }] },
      },
      {
        name: "too many questions (>16)",
        item: {
          delivery: "async",
          questions: Array.from({ length: 17 }, (_, i) => ({ title: `Q${i}`, options: null })),
        },
      },
      {
        name: "lone surrogate in title",
        item: { delivery: "async", questions: [{ title: "bad \ud800 title", options: null }] },
      },
    ];

    for (const c of invalidCases) {
      const logs: unknown[][] = [];
      const mapper = new CodexThreadMapper(THREAD, null, (...p) => logs.push(p));
      mapper.map({
        method: "turn/started",
        params: { threadId: THREAD, turn: { id: "turn-1", status: "inProgress", items: [], error: null } },
      });
      const events = mapper.map({
        method: "item/completed",
        params: {
          threadId: THREAD,
          turnId: "turn-1",
          item: { type: "agentMessage", id: "call_bad", text: "Original fallback text", ...c.item },
        },
      });
      assert.equal(events.length, 1, c.name);
      const msg = events[0]!;
      assert.equal(msg.type, "message.completed", c.name);
      if (msg.type === "message.completed") {
        assert.equal(msg.text, "Original fallback text", c.name);
        assert.equal(msg.questions, undefined, c.name);
      }
      assert.ok(logs.length > 0, `expected drop log for ${c.name}`);
    }

    // Missing native turnId also refuses to attach questions.
    const mapperNoTurn = new CodexThreadMapper(THREAD);
    const noTurnEvents = mapperNoTurn.map({
      method: "item/completed",
      params: {
        threadId: THREAD,
        item: {
          type: "agentMessage",
          id: "call_noturn",
          text: "No turn",
          delivery: "async",
          questions: [{ title: "Pick?", options: ["A"] }],
        },
      },
    });
    assert.equal(noTurnEvents[0]?.type, "message.completed");
    if (noTurnEvents[0]?.type === "message.completed") {
      assert.equal(noTurnEvents[0].questions, undefined);
      assert.equal(noTurnEvents[0].text, "No turn");
    }

    // Plain async message with questions: null does not log a drop warning.
    const cleanLogs: unknown[][] = [];
    assert.equal(
      parseCodexMessageQuestions({ delivery: "async", questions: null }, (...p) => cleanLogs.push(p)),
      undefined,
    );
    assert.equal(cleanLogs.length, 0);
  });

  test("preserves existing RPC item/tool/requestUserInput behavior untouched (blocking, non-blocking, secret)", () => {
    const mapper = new CodexThreadMapper(THREAD);
    mapper.map({
      method: "turn/started",
      params: { threadId: THREAD, turn: { id: "turn-1", status: "inProgress", items: [], error: null } },
    });
    const req = mapper.request(
      {
        id: 7,
        method: "item/tool/requestUserInput",
        params: {
          threadId: THREAD,
          turnId: "turn-1",
          isBlocking: false,
          questions: [{ id: "tok", header: "Secret", question: "Enter token", isSecret: true, options: null }],
        },
      },
      1000,
      120_000,
    );
    assert.equal(req?.kind, "user_input");
    if (req?.kind === "user_input") {
      assert.equal(req.blocking, false);
      assert.equal(req.autoResolveAt, 121_000);
      assert.equal(req.questions[0]?.isSecret, true);
    }
  });
});

describe("formatCodexQuestionReply (Codex rust-v0.180.0 envelope)", () => {
  test("formats single and batched replies using original nativeItemId, 512-byte UTF-8 boundary, newline flattening, and model-field sigil escaping", () => {
    const longQuestion = `$skill @plugin ${"é\n".repeat(400)}🚀`;
    const nativeItemId = "$call_async_1@v1";
    const answer = 'Use $deploy and @repo\nwith "quotes"';

    const encoded = formatCodexQuestionReply(nativeItemId, [
      { questionIndex: 0, question: longQuestion, answer },
      { questionIndex: 2, question: "Second\r\nquestion?", answer: "Option B" },
    ]);

    assert.ok(encoded.startsWith("<send_user_message_question_reply>\n["));
    assert.ok(encoded.endsWith("]\n</send_user_message_question_reply>"));

    const jsonBody = encoded.slice(
      "<send_user_message_question_reply>\n".length,
      -"\n</send_user_message_question_reply>".length,
    );

    // Model-owned fields have `$` and `@` JSON-escaped, while user-owned `answer` preserves literal `$` and `@`.
    assert.ok(jsonBody.includes(String.raw`\u0024skill \u0040plugin`));
    assert.ok(jsonBody.includes(String.raw`\u0024call_async_1\u0040v1`));
    assert.ok(jsonBody.includes("Use $deploy and @repo"));

    const parsed = JSON.parse(jsonBody) as Array<{
      answer: string;
      question: string;
      questionItemId: string;
    }>;
    assert.equal(parsed.length, 2);
    assert.equal(parsed[0]!.questionItemId, JSON.stringify(["request_user_input_async", nativeItemId, 0]));
    assert.equal(parsed[0]!.answer, answer);
    assert.ok(Buffer.byteLength(parsed[0]!.question, "utf8") <= 512);
    assert.equal(parsed[0]!.question.includes("\n"), false);
    assert.equal(parsed[0]!.question.includes("\r"), false);
    assert.equal(isWellFormedText(parsed[0]!.question), true);

    assert.deepEqual(parsed[1], {
      answer: "Option B",
      question: "Second  question?",
      questionItemId: JSON.stringify(["request_user_input_async", nativeItemId, 2]),
    });
  });

  test("keeps surrogate pairs intact when truncating 4-byte emoji at the 512-byte boundary", () => {
    const emojiQuestion = `${"a".repeat(510)}🚀tail`;
    const encoded = formatCodexQuestionReply("call-emoji", [
      { questionIndex: 0, question: emojiQuestion, answer: "ok" },
    ]);
    const body = encoded.slice(
      "<send_user_message_question_reply>\n".length,
      -"\n</send_user_message_question_reply>".length,
    );
    const parsed = JSON.parse(body) as Array<{ question: string }>;
    assert.equal(parsed[0]!.question, "a".repeat(510));
    assert.equal(isWellFormedText(parsed[0]!.question), true);
  });

  test("falls back to Codex quoted plain-text format when questionItemId exceeds 512 UTF-8 bytes", () => {
    const hugeNativeId = "x".repeat(513);
    const withSigil = formatCodexQuestionReply(hugeNativeId, [
      { questionIndex: 0, question: "Use $foo or @bar?", answer: "Use $baz" },
    ]);
    assert.equal(withSigil, "> Re: Use $foo or @bar?\n\nUse $baz");

    const plain = formatCodexQuestionReply(hugeNativeId, [
      { questionIndex: 0, question: "Pick color?", answer: "Blue" },
      { questionIndex: 1, question: "Why?", answer: "Readable" },
    ]);
    assert.equal(plain, "> Pick color?\n\nBlue\n\n> Why?\n\nReadable");
  });
});

describe("CodexSession targeted steer & exact clientId confirmation", () => {
  test("sends expectedTurnId + clientUserMessageId, requires userMessage.clientId + matching turnId to confirm, and never confirms on RPC OK alone", async () => {
    const { session, requests, events, notify } = fakeSession({ "turn/steer": () => ({ turnId: "n1" }) });
    notify("turn/started", { turn: { id: "n1", status: "inProgress", items: [], error: null } });
    // Initial turn userMessage (no clientId)
    notify("item/started", {
      turnId: "n1",
      item: { type: "userMessage", id: "u-init", clientId: null, content: [] },
    });

    await session.steerTurn({
      inputId: "reply-1",
      text: "> Pick?\n\nOption A",
      origin: "user",
      attachments: [],
      messageQuestionReply: {
        targetNativeTurnId: "n1",
        targetNativeItemId: "call_q1",
        answers: [{ questionIndex: 0, question: "Pick?", answer: "Option A" }],
      },
    });

    // RPC resolved OK -> accepted ONLY, NOT confirmed yet.
    assert.equal(requests.length, 1);
    assert.equal(requests[0]!.method, "turn/steer");
    assert.equal(requests[0]!.params.expectedTurnId, "n1");
    assert.equal(requests[0]!.params.clientUserMessageId, "reply-1");
    assert.equal(
      events.some((e) => e.type === "input.steered"),
      false,
      "RPC success alone must not confirm delivery",
    );

    // Missing clientId and wrong clientId must NEVER confirm the targeted reply.
    notify("item/started", {
      turnId: "n1",
      item: { type: "userMessage", id: "u-no-id", clientId: null, content: [] },
    });
    notify("item/started", {
      turnId: "n1",
      item: { type: "userMessage", id: "u-wrong-id", clientId: "other-client-id", content: [] },
    });
    // Matching clientId on wrong turnId is also ignored.
    notify("item/started", {
      turnId: "n-other",
      item: { type: "userMessage", id: "u-wrong-turn", clientId: "reply-1", content: [] },
    });
    assert.equal(
      events.some((e) => e.type === "input.steered"),
      false,
    );

    // Exact matching clientId + active turnId confirms!
    notify("item/started", {
      turnId: "n1",
      item: { type: "userMessage", id: "u-exact", clientId: "reply-1", content: [] },
    });
    assert.deepEqual(
      events.filter((e) => e.type === "input.steered"),
      [{ type: "input.steered", turnId: "n1", inputId: "reply-1" }],
    );
  });

  test("mixed ordinary steer and targeted question reply confirm independently without FIFO cross-confirmation", async () => {
    const { session, events, notify } = fakeSession({ "turn/steer": () => ({ turnId: "n1" }) });
    notify("turn/started", { turn: { id: "n1", status: "inProgress", items: [], error: null } });
    notify("item/started", {
      turnId: "n1",
      item: { type: "userMessage", id: "u-init", clientId: null, content: [] },
    });

    // Queue ordinary steer first, then targeted question reply.
    await session.steerTurn({ inputId: "ord-1", text: "ordinary follow-up", origin: "user", attachments: [] });
    await session.steerTurn({
      inputId: "q-1",
      text: "> Q?\n\nA",
      origin: "user",
      attachments: [],
      messageQuestionReply: {
        targetNativeTurnId: "n1",
        targetNativeItemId: "call_q",
        answers: [{ questionIndex: 0, question: "Q?", answer: "A" }],
      },
    });

    // Unknown clientId AND anonymous (null) clientId must NOT shift ordinary steer while a targeted reply is pending (R4).
    notify("item/started", {
      turnId: "n1",
      item: { type: "userMessage", id: "u-stranger", clientId: "stranger-id", content: [] },
    });
    notify("item/started", {
      turnId: "n1",
      item: { type: "userMessage", id: "u-anon-while-targeted", clientId: null, content: [] },
    });
    assert.equal(events.filter((e) => e.type === "input.steered").length, 0);

    // Targeted reply confirms first by exact clientId without stealing ord-1.
    notify("item/started", {
      turnId: "n1",
      item: { type: "userMessage", id: "u-q1", clientId: "q-1", content: [] },
    });
    // Once no targeted reply is pending, legacy ordinary steer without clientId still confirms via FIFO.
    notify("item/started", {
      turnId: "n1",
      item: { type: "userMessage", id: "u-ord1", clientId: null, content: [] },
    });

    assert.deepEqual(
      events.filter((e) => e.type === "input.steered"),
      [
        { type: "input.steered", turnId: "n1", inputId: "q-1" },
        { type: "input.steered", turnId: "n1", inputId: "ord-1" },
      ],
    );
  });

  test("/goal round 2 (no initial userMessage) confirms targeted reply on the first userMessage, and round 1 end emits turn.nativeEnded", async () => {
    const { session, events, notify } = fakeSession({
      "thread/goal/set": () => ({ goal: makeGoal("active") }),
      "turn/steer": () => ({ turnId: "n2" }),
    });
    await session.startTurn({ inputId: "g-init", text: "/goal finish", attachments: [] });
    notify("turn/started", { turn: { id: "n1", status: "inProgress", items: [], error: null } });

    // Round 1 ends while goal stays active: emits turn.nativeEnded immediately (holding turn.completed).
    notify("turn/completed", { turn: { id: "n1", status: "completed", items: [], error: null } });
    assert.ok(
      events.some((e) => e.type === "turn.nativeEnded" && e.turnId === "n1"),
      "must emit turn.nativeEnded when goal round 1 ends",
    );
    assert.equal(
      events.some((e) => e.type === "turn.completed"),
      false,
      "outer Suco turn stays open across goal rounds",
    );

    // Round 2 starts autonomously (no initial userMessage).
    notify("turn/started", { turn: { id: "n2", status: "inProgress", items: [], error: null } });

    // Attempting to steer a reply targeting stale round 1 ("n1") is refused immediately without RPC.
    await assert.rejects(
      () =>
        session.steerTurn({
          inputId: "stale-r1",
          text: "> Old?\n\nNo",
          origin: "user",
          attachments: [],
          messageQuestionReply: {
            targetNativeTurnId: "n1",
            targetNativeItemId: "call_old",
            answers: [{ questionIndex: 0, question: "Old?", answer: "No" }],
          },
        }),
      SteerRejected,
    );

    // Replying to round 2 ("n2") succeeds and confirms on the VERY FIRST userMessage in round 2!
    await session.steerTurn({
      inputId: "reply-r2",
      text: "> Round 2?\n\nYes",
      origin: "user",
      attachments: [],
      messageQuestionReply: {
        targetNativeTurnId: "n2",
        targetNativeItemId: "call_r2",
        answers: [{ questionIndex: 0, question: "Round 2?", answer: "Yes" }],
      },
    });
    notify("item/started", {
      turnId: "n2",
      item: { type: "userMessage", id: "u-r2-first", clientId: "reply-r2", content: [] },
    });
    assert.deepEqual(
      events.filter((e) => e.type === "input.steered"),
      [{ type: "input.steered", turnId: "n2", inputId: "reply-r2" }],
    );
    // Clean up pending goal timers.
    notify("thread/goal/updated", { turnId: "n2", goal: makeGoal("complete") });
    notify("turn/completed", { turn: { id: "n2", status: "completed", items: [], error: null } });
  });

  test("turn/steer RpcError maps to SteerRejected while non-RpcError throws raw uncertain error", async () => {
    for (const code of [INVALID_REQUEST, INVALID_PARAMS]) {
      const { session, notify } = fakeSession({
        "turn/steer": () => {
          throw new RpcError("turn/steer", code, `rpc error ${code}`);
        },
      });
      notify("turn/started", { turn: { id: "n1", status: "inProgress", items: [], error: null } });
      await assert.rejects(
        () =>
          session.steerTurn({
            inputId: `rej-${code}`,
            text: "> Q?\n\nA",
            origin: "user",
            attachments: [],
            messageQuestionReply: {
              targetNativeTurnId: "n1",
              targetNativeItemId: "call_1",
              answers: [{ questionIndex: 0, question: "Q?", answer: "A" }],
            },
          }),
        SteerRejected,
      );
    }

    const { session, notify } = fakeSession({
      "turn/steer": () => {
        throw new Error("transport timeout");
      },
    });
    notify("turn/started", { turn: { id: "n1", status: "inProgress", items: [], error: null } });
    await assert.rejects(
      () =>
        session.steerTurn({
          inputId: "uncertain-1",
          text: "> Q?\n\nA",
          origin: "user",
          attachments: [],
          messageQuestionReply: {
            targetNativeTurnId: "n1",
            targetNativeItemId: "call_1",
            answers: [{ questionIndex: 0, question: "Q?", answer: "A" }],
          },
        }),
      (err: unknown) =>
        err instanceof Error && !(err instanceof SteerRejected) && /transport timeout/.test(err.message),
    );
  });

  test("B1: late item/completed after turn/completed drops questions while keeping text, and missing turnId never confirms targeted steer", async () => {
    const mapper = new CodexThreadMapper(THREAD);
    mapper.map({
      method: "turn/started",
      params: { threadId: THREAD, turn: { id: "n1", status: "inProgress", items: [], error: null } },
    });
    mapper.expectTargetedSteer("q-missing-turn", "n1");

    // Targeted userMessage omitting turnId must NOT confirm by falling back to active #turnId.
    const missingTurnEvents = mapper.map({
      method: "item/started",
      params: {
        threadId: THREAD,
        item: { type: "userMessage", id: "u-no-turn", clientId: "q-missing-turn", content: [] },
      },
    });
    assert.deepEqual(missingTurnEvents, []);

    // Explicit matching turnId confirms cleanly.
    const confirmedEvents = mapper.map({
      method: "item/started",
      params: {
        threadId: THREAD,
        turnId: "n1",
        item: { type: "userMessage", id: "u-with-turn", clientId: "q-missing-turn", content: [] },
      },
    });
    assert.deepEqual(confirmedEvents, [{ type: "input.steered", turnId: "n1", inputId: "q-missing-turn" }]);

    // Complete native turn n1 -> #turnId becomes null.
    mapper.map({
      method: "turn/completed",
      params: { threadId: THREAD, turn: { id: "n1", status: "completed", items: [], error: null } },
    });

    // Late item/completed carrying turnId "n1" keeps verbatim text but must NOT attach questions.
    const lateEvents = mapper.map({
      method: "item/completed",
      params: {
        threadId: THREAD,
        turnId: "n1",
        item: {
          type: "agentMessage",
          id: "call_late",
          text: "Late question text",
          phase: "final_answer",
          delivery: "async",
          questions: [{ title: "Still alive?", options: ["Yes", "No"] }],
        },
      },
    });
    assert.deepEqual(lateEvents, [
      {
        type: "message.completed",
        turnId: "n1",
        itemId: "call_late",
        text: "Late question text",
        phase: "final",
      },
    ]);
  });
});
