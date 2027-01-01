import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import type { Command, Item, LiveSession, MessageQuestion, OrchestrationEvent, PermissionMode } from "@suco/protocol";
import { createRpcHandlers, InvalidRequest } from "../api/rpc.ts";
import { SteerRejected, type TurnInput } from "../harnesses/contract.ts";
import { FakeAdapter, type FakeSession } from "../harnesses/fake/adapter.ts";
import { ProviderRegistry } from "../harnesses/registry.ts";
import { type LiveMessage, SessionManager } from "../sessions/manager.ts";
import { openDatabase } from "../storage/db.ts";
import { makeTempDir } from "../temp.ts";
import { Orchestrator } from "./orchestrator.ts";
import { CommandRejected } from "./types.ts";

const quiet = () => {};
const CODEX_MODEL = { provider: "codex" as const, model: "gpt-6-luna", effort: null, speed: null, ultracode: false };
const CLAUDE_MODEL = { provider: "claude" as const, model: "opus", effort: null, speed: null, ultracode: false };

const SAMPLE_QUESTIONS: MessageQuestion[] = [
  { title: "Which target should I build?", options: ["iOS", "macOS"] },
  { title: "Any extra notes?", options: [] },
];

interface Harness {
  dbPath: string;
  tempDir: string;
  orchestrator: Orchestrator;
  providers: ProviderRegistry;
  codex: FakeAdapter;
  claude: FakeAdapter;
  sessions: SessionManager;
  rpc: ReturnType<typeof createRpcHandlers>;
  events: OrchestrationEvent[];
  live: LiveMessage[];
  dispatch: (command: Command, commandId?: string) => Promise<void>;
  close: () => Promise<void>;
}

async function setup(options?: {
  onTurn?: (session: FakeSession, input: TurnInput) => void;
  onSteer?: (session: FakeSession, input: TurnInput) => void | Promise<void>;
  steerSettleMs?: number;
  dbPath?: string;
}): Promise<Harness> {
  const tempDir = makeTempDir("suco-mq-test-");
  const dbPath = options?.dbPath ?? join(tempDir, "state.sqlite");
  const db = openDatabase(dbPath);
  const orchestrator = new Orchestrator(db, { scratchRoot: join(tempDir, "scratch") });
  const codex = new FakeAdapter({
    provider: "codex",
    onTurn: options?.onTurn,
    onSteer: options?.onSteer,
    fork: {},
  });
  const claude = new FakeAdapter({ provider: "claude", fork: { renumber: true } });
  const providers = new ProviderRegistry([codex, claude], { log: quiet, quotaIntervalMs: 0 });
  await providers.refresh("codex");
  await providers.refresh("claude");
  const sessions = new SessionManager({
    orchestrator,
    providers,
    log: quiet,
    steerSettleMs: options?.steerSettleMs ?? 10_000,
  });
  sessions.start();
  const rpc = createRpcHandlers(orchestrator, providers, sessions, { log: quiet });
  const events: OrchestrationEvent[] = [];
  orchestrator.onCommitted((batch) => events.push(...batch));
  const live: LiveMessage[] = [];
  sessions.onLive((msg) => live.push(msg));

  let seq = 0;
  const dispatch = async (command: Command, commandId = `cmd-${++seq}`) => {
    await rpc["orchestration.dispatch"]({ commandId, command: command as never });
  };

  return {
    dbPath,
    tempDir,
    orchestrator,
    providers,
    codex,
    claude,
    sessions,
    rpc,
    events,
    live,
    dispatch,
    close: async () => {
      await sessions.stop();
      await providers.stop();
      db.close();
      rmSync(tempDir, { recursive: true, force: true });
    },
  };
}

function liveSessionOf(h: Harness, threadId: string): LiveSession | undefined {
  return h.sessions.liveState().sessions.find((s) => s.threadId === threadId);
}

async function createThreadWithRunningQuestion(
  h: Harness,
  opts?: {
    threadId?: string;
    model?: typeof CODEX_MODEL | typeof CLAUDE_MODEL;
    permissionMode?: PermissionMode;
    modelOverride?: typeof CODEX_MODEL;
    questions?: MessageQuestion[];
    nativeItemId?: string;
    expectedPermissionMode?: PermissionMode;
  },
) {
  const threadId = opts?.threadId ?? "t1";
  const permissionMode = opts?.permissionMode ?? "ask";
  await h.dispatch({
    type: "thread.create",
    threadId,
    projectId: null,
    title: "",
    model: opts?.model ?? CODEX_MODEL,
    permissionMode,
  });
  await h.dispatch({
    type: "thread.sendMessage",
    threadId,
    messageId: `u-start-${threadId}`,
    text: "Start working",
    ...(opts?.modelOverride ? { modelOverride: opts.modelOverride } : {}),
    ...(opts?.expectedPermissionMode ? { expectedPermissionMode: opts.expectedPermissionMode } : {}),
  });
  await h.sessions.idle();
  const adapter = (opts?.modelOverride ?? opts?.model ?? CODEX_MODEL).provider === "codex" ? h.codex : h.claude;
  const session = adapter.sessions.at(-1)!;
  const nativeTurnId = session.turnId!;
  const nativeItemId = opts?.nativeItemId ?? "call_async_q1";
  const questions = opts?.questions ?? SAMPLE_QUESTIONS;
  const text = "Which target should I build?\n- iOS\n- macOS\n\nAny extra notes?";
  session.emit({
    type: "message.completed",
    turnId: nativeTurnId,
    itemId: nativeItemId,
    text,
    phase: "final",
    questions,
  });
  const activeTurn = h.orchestrator.readModel.activeTurn(threadId)!;
  const sourceItemId = liveSessionOf(h, threadId)!.messageQuestions![0]!.sourceItemId;
  return { threadId, session, nativeTurnId, nativeItemId, activeTurn, sourceItemId, text };
}

describe("Message-attached structured questions vertical slice", () => {
  test("end-to-end live snapshot, incremental updates, option & text replies, confirmation, and no re-pop from history", async () => {
    let releaseConfirm: (() => void) | null = null;
    const heldInputs: TurnInput[] = [];
    const h = await setup({
      onSteer: async (_session, input) => {
        heldInputs.push(input);
        await new Promise<void>((resolve) => {
          releaseConfirm = resolve;
        });
      },
    });
    try {
      const longNativeItemId = `call_async_${"z".repeat(140)}`;
      const { threadId, session, nativeTurnId, nativeItemId, activeTurn, sourceItemId, text } =
        await createThreadWithRunningQuestion(h, { nativeItemId: longNativeItemId });

      // When nativeItemId exceeds itemIdFor's 128-char limit, Suco hashes sourceItemId while keeping raw nativeItemId internally.
      assert.ok(sourceItemId.length <= 128);
      assert.notEqual(sourceItemId, `${activeTurn.id}:${longNativeItemId}`);

      // Live snapshot and incremental live.session expose active questions with Suco IDs only.
      const snap = liveSessionOf(h, threadId)!;
      assert.equal(snap.messageQuestions?.length, 1);
      assert.deepEqual(snap.messageQuestions![0], {
        sourceItemId,
        turnId: activeTurn.id,
        ordinal: h.orchestrator.readModel.item(sourceItemId)!.ordinal,
        questions: SAMPLE_QUESTIONS,
        answeredIndices: [],
      });
      assert.ok(
        h.live.some((m) => m.type === "live.session" && m.session.messageQuestions?.[0]?.sourceItemId === sourceItemId),
      );

      // Submit answer for Q0 (option index 1 -> "macOS"), held in-flight before confirmation.
      await h.dispatch({
        type: "thread.replyMessageQuestion",
        threadId,
        sourceItemId,
        messageId: "ans-q0",
        expectedPermissionMode: "ask",
        answers: [{ questionIndex: 0, kind: "option", optionIndex: 1 }],
      });

      // Wait until steerTurn is invoked.
      await new Promise((r) => setImmediate(r));
      assert.equal(heldInputs.length, 1);
      assert.deepEqual(heldInputs[0]!.messageQuestionReply, {
        targetNativeTurnId: nativeTurnId,
        targetNativeItemId: nativeItemId,
        answers: [{ questionIndex: 0, question: "Which target should I build?", answer: "macOS" }],
      });

      // Unconfirmed reply is in-flight in queue (NOT marked answered yet).
      const queuedQ0 = h.orchestrator.readModel.queueEntry("ans-q0")!;
      assert.equal(queuedQ0.steering, true);
      assert.deepEqual(queuedQ0.questionReply, { sourceItemId, questionIndices: [0] });
      assert.equal(queuedQ0.text, "> Which target should I build?\n\nmacOS");
      assert.deepEqual(liveSessionOf(h, threadId)!.messageQuestions![0]!.answeredIndices, []);

      // Duplicate answer to Q0 while in-flight is rejected with question_in_flight.
      await assert.rejects(
        () =>
          h.dispatch({
            type: "thread.replyMessageQuestion",
            threadId,
            sourceItemId,
            messageId: "ans-q0-dup",
            expectedPermissionMode: "ask",
            answers: [{ questionIndex: 0, kind: "option", optionIndex: 0 }],
          }),
        (err: unknown) => err instanceof CommandRejected && err.code === "question_in_flight",
      );

      // Concurrent reply to Q1 (free-text) is allowed while Q0 is in-flight.
      await h.dispatch({
        type: "thread.replyMessageQuestion",
        threadId,
        sourceItemId,
        messageId: "ans-q1",
        expectedPermissionMode: "ask",
        answers: [{ questionIndex: 1, kind: "text", text: "Keep bundle small" }],
      });

      // Release Q0 steer RPC, then emit exact input.steered confirmation.
      releaseConfirm!();
      releaseConfirm = null;
      session.emit({ type: "input.steered", turnId: nativeTurnId, inputId: "ans-q0" });
      await new Promise((r) => setImmediate(r));

      // Q0 is now confirmed; Q1 is in-flight; live snapshot shows answeredIndices: [0].
      const steeredQ0 = h.orchestrator.readModel.item("ans-q0") as Extract<Item, { kind: "user_message" }>;
      assert.equal(steeredQ0.kind, "user_message");
      assert.equal(steeredQ0.steered, true);
      assert.deepEqual(steeredQ0.questionReply, { sourceItemId, questionIndices: [0] });
      assert.equal(steeredQ0.text, "> Which target should I build?\n\nmacOS");
      assert.deepEqual(liveSessionOf(h, threadId)!.messageQuestions![0]!.answeredIndices, [0]);

      // Re-answering Q0 is rejected with question_already_answered.
      await assert.rejects(
        () =>
          h.dispatch({
            type: "thread.replyMessageQuestion",
            threadId,
            sourceItemId,
            messageId: "ans-q0-again",
            expectedPermissionMode: "ask",
            answers: [{ questionIndex: 0, kind: "option", optionIndex: 0 }],
          }),
        (err: unknown) => err instanceof CommandRejected && err.code === "question_already_answered",
      );

      // Release and confirm Q1 -> all questions answered -> group removed from LiveSession.messageQuestions.
      releaseConfirm!();
      session.emit({ type: "input.steered", turnId: nativeTurnId, inputId: "ans-q1" });
      await h.sessions.idle();
      assert.equal(liveSessionOf(h, threadId)!.messageQuestions, undefined);

      // Complete turn -> history preserves verbatim assistant text + questions, while LiveSession has no active questions.
      session.end("completed");
      await h.sessions.idle();
      const history = await h.rpc["thread.history"]({ threadId, beforeOrdinal: null, limit: 50 });
      const assistant = history.items.find((i) => i.id === sourceItemId);
      assert.equal(assistant?.kind, "assistant_message");
      if (assistant?.kind === "assistant_message") {
        assert.equal(assistant.text, text);
        assert.deepEqual(assistant.questions, SAMPLE_QUESTIONS);
      }
      assert.equal(liveSessionOf(h, threadId)!.messageQuestions, undefined);
    } finally {
      await h.close();
    }
  });

  test("validation & security: rejects out-of-bounds indices, option on text-only question, cross-thread/missing sources, permission mismatch, and disabled provider", async () => {
    const h = await setup();
    try {
      const { threadId, sourceItemId } = await createThreadWithRunningQuestion(h, {
        expectedPermissionMode: "ask",
      });

      // Another thread cannot reference t1's sourceItemId.
      await h.dispatch({
        type: "thread.create",
        threadId: "t2",
        projectId: null,
        title: "",
        model: CODEX_MODEL,
        permissionMode: "ask",
      });
      await assert.rejects(
        () =>
          h.dispatch({
            type: "thread.replyMessageQuestion",
            threadId: "t2",
            sourceItemId,
            messageId: "cross-thread",
            expectedPermissionMode: "ask",
            answers: [{ questionIndex: 0, kind: "option", optionIndex: 0 }],
          }),
        (err: unknown) => err instanceof CommandRejected && err.code === "question_not_found",
      );

      // Missing sourceItemId & user_message sourceItemId -> question_not_found.
      for (const badSource of ["no-such-item", "u-start-t1"]) {
        await assert.rejects(
          () =>
            h.dispatch({
              type: "thread.replyMessageQuestion",
              threadId,
              sourceItemId: badSource,
              messageId: `bad-${badSource}`,
              expectedPermissionMode: "ask",
              answers: [{ questionIndex: 0, kind: "option", optionIndex: 0 }],
            }),
          (err: unknown) => err instanceof CommandRejected && err.code === "question_not_found",
        );
      }

      // Out-of-bounds questionIndex, out-of-bounds optionIndex, option on free-text question -> answer_invalid.
      const invalidAnswers = [
        [{ questionIndex: 2, kind: "text" as const, text: "oob" }],
        [{ questionIndex: 0, kind: "option" as const, optionIndex: 2 }],
        [{ questionIndex: 1, kind: "option" as const, optionIndex: 0 }],
      ];
      for (let i = 0; i < invalidAnswers.length; i++) {
        await assert.rejects(
          () =>
            h.dispatch({
              type: "thread.replyMessageQuestion",
              threadId,
              sourceItemId,
              messageId: `invalid-${i}`,
              expectedPermissionMode: "ask",
              answers: invalidAnswers[i]!,
            }),
          (err: unknown) => err instanceof CommandRejected && err.code === "answer_invalid",
        );
      }

      // Wrong expectedPermissionMode -> permission_mode_changed.
      await assert.rejects(
        () =>
          h.dispatch({
            type: "thread.replyMessageQuestion",
            threadId,
            sourceItemId,
            messageId: "perm-mismatch",
            expectedPermissionMode: "full",
            answers: [{ questionIndex: 0, kind: "option", optionIndex: 0 }],
          }),
        (err: unknown) => err instanceof CommandRejected && err.code === "permission_mode_changed",
      );

      // Disabled provider is blocked at the RPC commit boundary.
      await h.providers.setDisabledProviders(["codex"]);
      await assert.rejects(
        () =>
          h.dispatch({
            type: "thread.replyMessageQuestion",
            threadId,
            sourceItemId,
            messageId: "disabled-codex",
            expectedPermissionMode: "ask",
            answers: [{ questionIndex: 0, kind: "option", optionIndex: 0 }],
          }),
        (err: unknown) => err instanceof InvalidRequest && err.reason === "provider_disabled",
      );
      await h.providers.setDisabledProviders([]);

      // Idempotent commandId retry returns duplicate without double-sending.
      await h.dispatch(
        {
          type: "thread.replyMessageQuestion",
          threadId,
          sourceItemId,
          messageId: "idemp-1",
          expectedPermissionMode: "ask",
          answers: [{ questionIndex: 0, kind: "option", optionIndex: 0 }],
        },
        "cmd-idemp",
      );
      await h.sessions.idle();
      const ack = await h.rpc["orchestration.dispatch"]({
        commandId: "cmd-idemp",
        command: {
          type: "thread.replyMessageQuestion",
          threadId,
          sourceItemId,
          messageId: "idemp-1",
          expectedPermissionMode: "ask",
          answers: [{ questionIndex: 0, kind: "option", optionIndex: 0 }],
        },
      });
      assert.equal(ack.duplicate, true);
      assert.equal(h.codex.sessions.at(-1)!.steers.length, 1);
    } finally {
      await h.close();
    }
  });

  test("SteerRejected clears occupancy, emits queue.removed(reason: steer_rejected), and never falls back to starting a turn", async () => {
    let rejectNext = true;
    const h = await setup({
      onSteer: async (session, input) => {
        if (rejectNext) {
          rejectNext = false;
          throw new SteerRejected("turn busy or rejected");
        }
        session.emit({ type: "input.steered", turnId: session.turnId!, inputId: input.inputId });
      },
    });
    try {
      const { threadId, sourceItemId, session } = await createThreadWithRunningQuestion(h);
      await h.dispatch({
        type: "thread.replyMessageQuestion",
        threadId,
        sourceItemId,
        messageId: "ans-rej",
        expectedPermissionMode: "ask",
        answers: [{ questionIndex: 0, kind: "option", optionIndex: 0 }],
      });
      await h.sessions.idle();

      // Queue entry removed with reason: "steer_rejected", NOT paused, NOT answered, NO new turn started.
      assert.equal(h.orchestrator.readModel.queueEntry("ans-rej"), undefined);
      assert.ok(
        h.events.some(
          (e) => e.type === "queue.removed" && e.payload.entryId === "ans-rej" && e.payload.reason === "steer_rejected",
        ),
      );
      assert.deepEqual(liveSessionOf(h, threadId)!.messageQuestions![0]!.answeredIndices, []);
      assert.equal(h.orchestrator.readModel.turnsFrom(threadId).length, 1);

      // User can immediately retry with preserved draft and a new messageId!
      await h.dispatch({
        type: "thread.replyMessageQuestion",
        threadId,
        sourceItemId,
        messageId: "ans-retry",
        expectedPermissionMode: "ask",
        answers: [{ questionIndex: 0, kind: "option", optionIndex: 0 }],
      });
      await h.sessions.idle();
      assert.deepEqual(liveSessionOf(h, threadId)!.messageQuestions![0]!.answeredIndices, [0]);

      session.end("completed");
      await h.sessions.idle();
    } finally {
      await h.close();
    }
  });

  test("uncertain reply does not mark answered, is locked against edit/sendNow/resume/adopt, is dismissible via queue.remove, and never blocks subsequent turns", async () => {
    let mode: "timeout" | "confirm" = "timeout";
    const h = await setup({
      onSteer: async (session, input) => {
        if (mode === "timeout") throw new Error("RPC timed out");
        session.emit({ type: "input.steered", turnId: session.turnId!, inputId: input.inputId });
      },
    });
    try {
      const { threadId, sourceItemId, session } = await createThreadWithRunningQuestion(h);
      await h.dispatch({
        type: "thread.replyMessageQuestion",
        threadId,
        sourceItemId,
        messageId: "ans-uncertain",
        expectedPermissionMode: "ask",
        answers: [{ questionIndex: 0, kind: "option", optionIndex: 0 }],
      });
      await h.sessions.idle();

      const paused = h.orchestrator.readModel.queueEntry("ans-uncertain")!;
      assert.equal(paused.steering, false);
      assert.equal(paused.pauseReason, "steer_uncertain");
      assert.deepEqual(liveSessionOf(h, threadId)!.messageQuestions![0]!.answeredIndices, []);

      // Re-answering Q0 while uncertain is refused with question_reply_uncertain.
      await assert.rejects(
        () =>
          h.dispatch({
            type: "thread.replyMessageQuestion",
            threadId,
            sourceItemId,
            messageId: "ans-uncertain-dup",
            expectedPermissionMode: "ask",
            answers: [{ questionIndex: 0, kind: "option", optionIndex: 1 }],
          }),
        (err: unknown) => err instanceof CommandRejected && err.code === "question_reply_uncertain",
      );

      // Centralized queue exclusions: edit, sendNow, and explicit resume all reject with message_locked.
      await assert.rejects(
        () => h.dispatch({ type: "queue.edit", threadId, messageId: "ans-uncertain", text: "hacked" }),
        (err: unknown) => err instanceof CommandRejected && err.code === "message_locked",
      );
      await assert.rejects(
        () => h.dispatch({ type: "queue.sendNow", threadId, messageId: "ans-uncertain" }),
        (err: unknown) => err instanceof CommandRejected && err.code === "message_locked",
      );
      await assert.rejects(
        () => h.dispatch({ type: "queue.resume", threadId, entryIds: ["ans-uncertain"] }),
        (err: unknown) => err instanceof CommandRejected && err.code === "message_locked",
      );

      // Implicit queue.resume ignores the uncertain question reply (leaves it paused).
      await h.dispatch({ type: "queue.resume", threadId });
      assert.equal(h.orchestrator.readModel.queueEntry("ans-uncertain")?.pauseReason, "steer_uncertain");

      // turn.adopt ignores question reply entries.
      h.orchestrator.dispatch({
        commandId: "internal:adopt-test",
        command: {
          type: "turn.adopt",
          threadId,
          turnId: "adopted-turn",
          nativeTurnId: "n-adopted",
          messageIds: ["ans-uncertain"],
          model: CODEX_MODEL,
          conversation: session.nativeThreadId,
        },
      });
      assert.equal(h.orchestrator.readModel.turn("adopted-turn"), undefined);

      // Dismissing via queue.remove clears uncertain state and allows re-answering while turn is still live!
      await h.dispatch({ type: "queue.remove", threadId, messageId: "ans-uncertain" });
      assert.equal(h.orchestrator.readModel.queueEntry("ans-uncertain"), undefined);
      mode = "confirm";
      await h.dispatch({
        type: "thread.replyMessageQuestion",
        threadId,
        sourceItemId,
        messageId: "ans-after-dismiss",
        expectedPermissionMode: "ask",
        answers: [{ questionIndex: 0, kind: "option", optionIndex: 1 }],
      });
      await h.sessions.idle();
      assert.deepEqual(liveSessionOf(h, threadId)!.messageQuestions![0]!.answeredIndices, [0]);

      // Leave Q1 uncertain and finish the turn: subsequent ordinary message MUST NOT be blocked!
      mode = "timeout";
      await h.dispatch({
        type: "thread.replyMessageQuestion",
        threadId,
        sourceItemId,
        messageId: "ans-q1-uncertain",
        expectedPermissionMode: "ask",
        answers: [{ questionIndex: 1, kind: "text", text: "Maybe" }],
      });
      await h.sessions.idle();
      session.end("completed");
      await h.sessions.idle();

      await h.dispatch({
        type: "thread.sendMessage",
        threadId,
        messageId: "next-ordinary",
        text: "Move on to next turn",
      });
      await h.sessions.idle();
      assert.equal(h.orchestrator.readModel.turnsFrom(threadId).length, 2);
      assert.equal(h.orchestrator.readModel.activeTurn(threadId)?.status, "running");
      assert.equal(h.orchestrator.readModel.queueEntry("ans-q1-uncertain")?.pauseReason, "steer_uncertain");
      session.end("completed");
      await h.sessions.idle();
    } finally {
      await h.close();
    }
  });

  test("accepted-but-unconfirmed reply settles immediately on turn.completed (no 10s wait) and advances queued ordinary messages", async () => {
    const h = await setup({
      // Accept steerTurn RPC without emitting input.steered.
      onSteer: async () => {},
      steerSettleMs: 60_000,
    });
    try {
      const { threadId, sourceItemId, session } = await createThreadWithRunningQuestion(h);
      await h.dispatch({
        type: "thread.replyMessageQuestion",
        threadId,
        sourceItemId,
        messageId: "ans-unconfirmed",
        expectedPermissionMode: "ask",
        answers: [{ questionIndex: 0, kind: "option", optionIndex: 0 }],
      });
      await h.sessions.idle();
      assert.equal(h.orchestrator.readModel.queueEntry("ans-unconfirmed")?.steering, true);

      // Queue an ordinary follow-up message behind the running turn.
      await h.dispatch({
        type: "thread.sendMessage",
        threadId,
        messageId: "queued-ordinary",
        text: "Run after this turn",
      });

      // Completing the turn immediately settles ans-unconfirmed to steer_uncertain AND starts queued-ordinary!
      session.end("completed");
      await h.sessions.idle();

      assert.equal(h.orchestrator.readModel.queueEntry("ans-unconfirmed")?.pauseReason, "steer_uncertain");
      assert.equal(h.orchestrator.readModel.turnsFrom(threadId).length, 2);
      assert.equal(h.orchestrator.readModel.activeTurn(threadId)?.status, "running");
      session.end("completed");
      await h.sessions.idle();
    } finally {
      await h.close();
    }
  });

  test("/goal multi-native-turn rotation expires old questions, settles unconfirmed replies, handles in-flight RPC race, and allows round 2 questions", async () => {
    let steerMode: "accept" | "hold_reject" | "hold_ok" | "confirm" = "accept";
    let releaseRpc: (() => void) | null = null;
    const h = await setup({
      onSteer: async (session, input) => {
        if (steerMode === "accept") return;
        if (steerMode === "confirm") {
          session.emit({ type: "input.steered", turnId: session.turnId!, inputId: input.inputId });
          return;
        }
        await new Promise<void>((resolve) => {
          releaseRpc = resolve;
        });
        if (steerMode === "hold_reject") throw new SteerRejected("stale native turn");
      },
    });
    try {
      const {
        threadId,
        session,
        nativeTurnId: n1,
        sourceItemId: q1Id,
      } = await createThreadWithRunningQuestion(h, {
        nativeItemId: "call_r1",
      });

      // Submit an accepted-but-unconfirmed reply to Q1[0].
      await h.dispatch({
        type: "thread.replyMessageQuestion",
        threadId,
        sourceItemId: q1Id,
        messageId: "r1-ans0",
        expectedPermissionMode: "ask",
        answers: [{ questionIndex: 0, kind: "option", optionIndex: 0 }],
      });
      await h.sessions.idle();

      // Also start an in-flight RPC for Q1[1] that is still awaiting Codex's response when n1 ends.
      steerMode = "hold_reject";
      await h.dispatch({
        type: "thread.replyMessageQuestion",
        threadId,
        sourceItemId: q1Id,
        messageId: "r1-ans1",
        expectedPermissionMode: "ask",
        answers: [{ questionIndex: 1, kind: "text", text: "In flight" }],
      });
      await new Promise((r) => setImmediate(r));

      // Native round 1 ends while outer Suco turn stays open (`/goal`).
      session.emit({ type: "turn.nativeEnded", turnId: n1 });

      // Q1 immediately removed from LiveSession; r1-ans0 immediately settled to steer_uncertain.
      assert.equal(liveSessionOf(h, threadId)!.messageQuestions, undefined);
      assert.equal(h.orchestrator.readModel.queueEntry("r1-ans0")?.pauseReason, "steer_uncertain");
      // r1-ans1 is still awaiting its RPC response (so -32600 can still cleanly reject it).
      assert.equal(h.orchestrator.readModel.queueEntry("r1-ans1")?.steering, true);

      // Replying to Q1 after round 1 ended fails immediately at RPC commit boundary with question_expired.
      await assert.rejects(
        () =>
          h.dispatch({
            type: "thread.replyMessageQuestion",
            threadId,
            sourceItemId: q1Id,
            messageId: "r1-late",
            expectedPermissionMode: "ask",
            answers: [{ questionIndex: 0, kind: "option", optionIndex: 1 }],
          }),
        (err: unknown) => err instanceof CommandRejected && err.code === "question_expired",
      );

      // Now RPC for r1-ans1 resolves with SteerRejected -> cleanly removed with reason: "steer_rejected"!
      releaseRpc!();
      releaseRpc = null;
      await h.sessions.idle();
      assert.equal(h.orchestrator.readModel.queueEntry("r1-ans1"), undefined);
      assert.ok(
        h.events.some(
          (e) => e.type === "queue.removed" && e.payload.entryId === "r1-ans1" && e.payload.reason === "steer_rejected",
        ),
      );

      // Round 2 starts autonomously on the same outer Suco turn!
      const n2 = "fake-turn-goal-r2";
      session.turnId = n2;
      session.emit({ type: "turn.started", turnId: n2, inputIds: [] });
      session.emit({
        type: "message.completed",
        turnId: n2,
        itemId: "call_r2",
        text: "Round 2 question?",
        questions: [{ title: "Proceed with deploy?", options: ["Yes", "No"] }],
      });
      const q2Id = liveSessionOf(h, threadId)!.messageQuestions![0]!.sourceItemId;

      // Test in-flight RPC resolving OK *after* n2 ends -> immediately settles to steer_uncertain!
      steerMode = "hold_ok";
      await h.dispatch({
        type: "thread.replyMessageQuestion",
        threadId,
        sourceItemId: q2Id,
        messageId: "r2-race-ok",
        expectedPermissionMode: "ask",
        answers: [{ questionIndex: 0, kind: "option", optionIndex: 0 }],
      });
      await new Promise((r) => setImmediate(r));
      session.emit({ type: "turn.nativeEnded", turnId: n2 });
      releaseRpc!();
      await h.sessions.idle();
      assert.equal(h.orchestrator.readModel.queueEntry("r2-race-ok")?.pauseReason, "steer_uncertain");

      session.end("completed");
      await h.sessions.idle();
    } finally {
      await h.close();
    }
  });

  test("interrupt immediately clears active questions; guest Codex turn allows replies while live and expires when done", async () => {
    const h = await setup();
    try {
      // Main thread runs on Claude, guest turn runs on Codex!
      const { threadId, sourceItemId, session, nativeTurnId, nativeItemId } = await createThreadWithRunningQuestion(h, {
        model: CLAUDE_MODEL,
        modelOverride: CODEX_MODEL,
        nativeItemId: "call_guest_q",
      });

      assert.equal(liveSessionOf(h, threadId)!.messageQuestions?.[0]?.sourceItemId, sourceItemId);
      await h.dispatch({
        type: "thread.replyMessageQuestion",
        threadId,
        sourceItemId,
        messageId: "guest-ans0",
        expectedPermissionMode: "ask",
        answers: [{ questionIndex: 0, kind: "option", optionIndex: 0 }],
      });
      await h.sessions.idle();

      assert.equal(session.steers.length, 1);
      assert.equal(session.steers[0]!.messageQuestionReply?.targetNativeTurnId, nativeTurnId);
      assert.equal(session.steers[0]!.messageQuestionReply?.targetNativeItemId, nativeItemId);
      const guestMsg = h.orchestrator.readModel.item("guest-ans0") as Extract<Item, { kind: "user_message" }>;
      assert.equal(guestMsg.guest?.model.provider, "codex");
      assert.deepEqual(guestMsg.questionReply, { sourceItemId, questionIndices: [0] });

      // Interrupt immediately clears remaining active questions and refuses new replies.
      const activeTurn = h.orchestrator.readModel.activeTurn(threadId)!;
      session.interruptEndsTurn = false;
      await h.dispatch({ type: "turn.interrupt", threadId, turnId: activeTurn.id });
      assert.equal(liveSessionOf(h, threadId)!.messageQuestions, undefined);
      await assert.rejects(
        () =>
          h.dispatch({
            type: "thread.replyMessageQuestion",
            threadId,
            sourceItemId,
            messageId: "guest-after-interrupt",
            expectedPermissionMode: "ask",
            answers: [{ questionIndex: 1, kind: "text", text: "too late" }],
          }),
        (err: unknown) => err instanceof CommandRejected && err.code === "question_expired",
      );
      session.end("interrupted");
      await h.sessions.idle();
    } finally {
      await h.close();
    }
  });

  test("host.recover converts in-flight question reply to steer_uncertain without resending, and fork/rollback/side.promote maintain questionReply integrity", async () => {
    const tempDir = makeTempDir("suco-mq-recover-");
    const dbPath = join(tempDir, "state.sqlite");
    const db1 = openDatabase(dbPath);
    try {
      const orch1 = new Orchestrator(db1, { scratchRoot: join(tempDir, "scratch") });
      const codex1 = new FakeAdapter({
        provider: "codex",
        // Accept RPC without confirming so entry stays steering: true across Host crash/restart.
        onSteer: async () => {},
        fork: {},
      });
      const providers1 = new ProviderRegistry([codex1], { log: quiet, quotaIntervalMs: 0 });
      await providers1.refresh("codex");
      const sessions1 = new SessionManager({ orchestrator: orch1, providers: providers1, log: quiet });
      sessions1.start();
      const rpc1 = createRpcHandlers(orch1, providers1, sessions1, { log: quiet });

      await rpc1["orchestration.dispatch"]({
        commandId: "c1",
        command: {
          type: "thread.create",
          threadId: "t1",
          projectId: null,
          title: "",
          model: CODEX_MODEL,
          permissionMode: "ask",
        },
      });
      await rpc1["orchestration.dispatch"]({
        commandId: "c2",
        command: { type: "thread.sendMessage", threadId: "t1", messageId: "u1", text: "go" },
      });
      await sessions1.idle();
      const s1 = codex1.sessions[0]!;
      s1.emit({
        type: "message.completed",
        turnId: s1.turnId!,
        itemId: "call_rec",
        text: "Q?",
        questions: [{ title: "Q?", options: ["Yes", "No"] }],
      });
      const sourceItemId = sessions1.liveState().sessions[0]!.messageQuestions![0]!.sourceItemId;
      await rpc1["orchestration.dispatch"]({
        commandId: "c3",
        command: {
          type: "thread.replyMessageQuestion",
          threadId: "t1",
          sourceItemId,
          messageId: "q-inflight",
          expectedPermissionMode: "ask",
          answers: [{ questionIndex: 0, kind: "option", optionIndex: 0 }],
        },
      });
      await sessions1.idle();
      assert.equal(orch1.readModel.queueEntry("q-inflight")?.steering, true);

      // Simulate abrupt Host stop (no clean turn completion) and cold reopen + host.recover!
      await sessions1.stop();
      await providers1.stop();
      db1.close();

      const db2 = openDatabase(dbPath);
      try {
        const orch2 = new Orchestrator(db2, { scratchRoot: join(tempDir, "scratch") });
        const codex2 = new FakeAdapter({ provider: "codex", fork: {} });
        const providers2 = new ProviderRegistry([codex2], { log: quiet, quotaIntervalMs: 0 });
        await providers2.refresh("codex");
        orch2.dispatch({ commandId: "internal:recover", command: { type: "host.recover" } });
        const sessions2 = new SessionManager({ orchestrator: orch2, providers: providers2, log: quiet });
        sessions2.start();
        const rpc2 = createRpcHandlers(orch2, providers2, sessions2, { log: quiet });

        // After restart: q-inflight is steer_uncertain, NOT resent, NOT answered, no active questions!
        const recovered = orch2.readModel.queueEntry("q-inflight")!;
        assert.equal(recovered.steering, false);
        assert.equal(recovered.pauseReason, "steer_uncertain");
        assert.deepEqual(recovered.questionReply, { sourceItemId, questionIndices: [0] });
        assert.equal(codex2.sessions.length, 0);
        assert.equal(sessions2.liveState().sessions.length, 0);

        // Rolling back turn 1 removes the paused questionReply referencing the rolled-back item.
        const turn1 = orch2.readModel.turnsFrom("t1")[0]!;
        const preview = await rpc2["thread.rollbackPreview"]({ threadId: "t1", fromTurnId: turn1.id });
        await rpc2["thread.rollback"]({
          threadId: "t1",
          fromTurnId: turn1.id,
          scope: preview.scope,
          operationId: "op-rb-1",
          planId: null,
        });
        assert.equal(orch2.readModel.queueEntry("q-inflight"), undefined);

        // Start a fresh turn, confirm a question reply, then fork -> forked user_message rewrites sourceItemId!
        await rpc2["orchestration.dispatch"]({
          commandId: "c4",
          command: { type: "thread.sendMessage", threadId: "t1", messageId: "u2", text: "fresh" },
        });
        await sessions2.idle();
        const s2 = codex2.sessions[0]!;
        s2.emit({
          type: "message.completed",
          turnId: s2.turnId!,
          itemId: "call_fork",
          text: "Fork Q?",
          questions: [{ title: "Fork Q?", options: ["A"] }],
        });
        const forkSourceId = sessions2.liveState().sessions[0]!.messageQuestions![0]!.sourceItemId;
        await rpc2["orchestration.dispatch"]({
          commandId: "c5",
          command: {
            type: "thread.replyMessageQuestion",
            threadId: "t1",
            sourceItemId: forkSourceId,
            messageId: "ans-fork",
            expectedPermissionMode: "ask",
            answers: [{ questionIndex: 0, kind: "option", optionIndex: 0 }],
          },
        });
        await sessions2.idle();
        s2.end("completed");
        await sessions2.idle();

        const turn2 = orch2.readModel.turnsFrom("t1").at(-1)!;
        await rpc2["thread.fork"]({
          commandId: "c6",
          threadId: "t1-fork",
          sourceThreadId: "t1",
          throughTurnId: turn2.id,
          title: "Forked",
          asChild: false,
        });
        const forkedItems = orch2.readModel.history("t1-fork", null, 50).items;
        const forkedAssistant = forkedItems.find((i) => i.kind === "assistant_message" && i.questions?.length);
        const forkedUser = forkedItems.find((i) => i.kind === "user_message" && i.questionReply !== undefined);
        assert.ok(forkedAssistant && forkedUser && forkedUser.kind === "user_message");
        assert.equal(forkedUser.questionReply!.sourceItemId, forkedAssistant.id);
        assert.notEqual(forkedUser.questionReply!.sourceItemId, forkSourceId);

        // Side chat with a paused uncertain questionReply strips it on side.promote (never transfers to child).
        const opened = await rpc2["thread.side.open"]({ commandId: "c7", threadId: "t1" });
        const sideId = opened.sideThreadId;
        codex2.options.onSteer = async () => {
          throw new Error("side timeout");
        };
        await rpc2["orchestration.dispatch"]({
          commandId: "c8",
          command: { type: "thread.sendMessage", threadId: sideId, messageId: "su1", text: "side ask" },
        });
        await sessions2.idle();
        const sideSession = codex2.sessions.at(-1)!;
        sideSession.emit({
          type: "message.completed",
          turnId: sideSession.turnId!,
          itemId: "call_side",
          text: "Side Q?",
          questions: [{ title: "Side Q?", options: ["X"] }],
        });
        const sideSourceId = sessions2.liveState().sessions.find((s) => s.threadId === sideId)!
          .messageQuestions![0]!.sourceItemId;
        await rpc2["orchestration.dispatch"]({
          commandId: "c9",
          command: {
            type: "thread.replyMessageQuestion",
            threadId: sideId,
            sourceItemId: sideSourceId,
            messageId: "side-uncertain",
            expectedPermissionMode: "plan",
            answers: [{ questionIndex: 0, kind: "option", optionIndex: 0 }],
          },
        });
        await sessions2.idle();
        sideSession.end("completed");
        await sessions2.idle();
        assert.equal(orch2.readModel.queueEntry("side-uncertain")?.pauseReason, "steer_uncertain");

        const promoted = await rpc2["thread.side.promote"]({ commandId: "c10", sideThreadId: sideId });
        assert.deepEqual(orch2.readModel.queue(promoted.threadId), []);

        await sessions2.stop();
        await providers2.stop();
      } finally {
        db2.close();
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test("pre-delivery permission change re-check refuses delivery cleanly without calling steerTurn", async () => {
    let releaseBlocker: (() => void) | null = null;
    const h = await setup({
      onSteer: async (session, input) => {
        if (input.inputId === "blocker-steer") {
          await new Promise<void>((resolve) => {
            releaseBlocker = resolve;
          });
          session.emit({ type: "input.steered", turnId: session.turnId!, inputId: input.inputId });
          return;
        }
        session.emit({ type: "input.steered", turnId: session.turnId!, inputId: input.inputId });
      },
    });
    try {
      const { threadId, sourceItemId, session } = await createThreadWithRunningQuestion(h);

      // Occupy the thread's serial execution chain with an ordinary steer.
      await h.dispatch({
        type: "thread.sendMessage",
        threadId,
        messageId: "blocker-steer",
        text: "hold chain",
        steer: true,
      });
      await new Promise((r) => setImmediate(r));

      // Submit question reply while permissionMode is "ask" (commits while chain is busy).
      await h.dispatch({
        type: "thread.replyMessageQuestion",
        threadId,
        sourceItemId,
        messageId: "ans-perm-race",
        expectedPermissionMode: "ask",
        answers: [{ questionIndex: 0, kind: "option", optionIndex: 0 }],
      });

      // Permission mode changes to "full" BEFORE the queued #steer executes!
      await h.dispatch({ type: "thread.setPermissionMode", threadId, permissionMode: "full" });
      releaseBlocker!();
      await h.sessions.idle();

      // #steer re-verified permissionMode and rejected cleanly without calling runtime.steerTurn for ans-perm-race!
      assert.equal(
        session.steers.some((s) => s.inputId === "ans-perm-race"),
        false,
        "provider must never receive a question reply after permission mode changed",
      );
      assert.equal(h.orchestrator.readModel.queueEntry("ans-perm-race"), undefined);
      assert.ok(
        h.events.some(
          (e) =>
            e.type === "queue.removed" &&
            e.payload.entryId === "ans-perm-race" &&
            e.payload.reason === "steer_rejected",
        ),
      );
      session.end("completed");
      await h.sessions.idle();
    } finally {
      await h.close();
    }
  });

  test("R1: replying inside an agent-invited guest turn records user guest without invite metadata, survives thread model match, and is not withdrawn by interrupt", async () => {
    let confirmSteer = true;
    const h = await setup({
      onSteer: async (session, input) => {
        if (confirmSteer) session.emit({ type: "input.steered", turnId: session.turnId!, inputId: input.inputId });
      },
    });
    try {
      await h.dispatch({
        type: "thread.create",
        threadId: "t-inv",
        projectId: null,
        title: "",
        model: CLAUDE_MODEL,
        permissionMode: "ask",
      });
      await h.dispatch({
        type: "thread.sendMessage",
        threadId: "t-inv",
        messageId: "u-main",
        text: "Ask codex to weigh in",
      });
      await h.sessions.idle();
      const mainTurn = h.orchestrator.readModel.activeTurn("t-inv")!;
      // Agent invites Codex as guest speaker.
      h.orchestrator.dispatch({
        commandId: "internal:invite-1",
        command: {
          type: "thread.invite",
          threadId: "t-inv",
          fromTurnId: mainTurn.id,
          messageId: "inv-codex",
          target: CODEX_MODEL,
          text: "Your turn, Codex",
        },
      });
      h.claude.sessions[0]!.end("completed");
      await h.sessions.idle();

      const guestTurn = h.orchestrator.readModel.activeTurn("t-inv")!;
      assert.equal(guestTurn.guest?.invitedBy, "agent");
      const codexSession = h.codex.sessions[0]!;
      codexSession.emit({
        type: "message.completed",
        turnId: codexSession.turnId!,
        itemId: "call_inv_q",
        text: "Which option?",
        questions: SAMPLE_QUESTIONS,
      });
      const sourceItemId = liveSessionOf(h, "t-inv")!.messageQuestions![0]!.sourceItemId;

      // Even if thread.model is switched to match the guest model mid-turn, guest speaker identity stays non-null!
      await h.dispatch({ type: "thread.setModel", threadId: "t-inv", model: CODEX_MODEL });

      // Q0 confirmed reply must persist user-authored guest with cleared invitation metadata.
      await h.dispatch({
        type: "thread.replyMessageQuestion",
        threadId: "t-inv",
        sourceItemId,
        messageId: "ans-inv-0",
        expectedPermissionMode: "ask",
        answers: [{ questionIndex: 0, kind: "option", optionIndex: 0 }],
      });
      await h.sessions.idle();
      const confirmed = h.orchestrator.readModel.item("ans-inv-0") as Extract<Item, { kind: "user_message" }>;
      assert.deepEqual(confirmed.guest, {
        model: CODEX_MODEL,
        invitedBy: "user",
        inviter: null,
        fromTurnId: null,
        chain: 0,
        requestId: null,
        asOf: 0,
      });

      // Q1 stays accepted-unconfirmed; pressing interrupt must NOT withdraw it as an agent invitation.
      confirmSteer = false;
      await h.dispatch({
        type: "thread.replyMessageQuestion",
        threadId: "t-inv",
        sourceItemId,
        messageId: "ans-inv-1",
        expectedPermissionMode: "ask",
        answers: [{ questionIndex: 1, kind: "text", text: "keep me" }],
      });
      await h.sessions.idle();
      codexSession.interruptEndsTurn = false;
      await h.dispatch({ type: "turn.interrupt", threadId: "t-inv", turnId: guestTurn.id });
      const stillInQueue = h.orchestrator.readModel.queueEntry("ans-inv-1");
      assert.ok(stillInQueue, "interrupt must not withdraw user question reply inside an agent-invited guest turn");
      assert.equal(stillInQueue.guest?.invitedBy, "user");
      codexSession.end("interrupted");
      await h.sessions.idle();
    } finally {
      await h.close();
    }
  });

  test("R3: loosening thread permissionMode does not block ordinary queue.sendNow into a turn started with expectedPermissionMode", async () => {
    const h = await setup();
    try {
      const { threadId, session } = await createThreadWithRunningQuestion(h, {
        permissionMode: "ask",
        expectedPermissionMode: "ask",
      });
      // Queue an ordinary message while running, then loosen thread permission from ask -> full.
      await h.dispatch({
        type: "thread.sendMessage",
        threadId,
        messageId: "ord-q",
        text: "ordinary follow-up",
      });
      await h.dispatch({ type: "thread.setPermissionMode", threadId, permissionMode: "full" });
      await h.sessions.idle();

      // Ordinary queue.sendNow must still deliver cleanly instead of failing with queue.steerFailed.
      await h.dispatch({ type: "queue.sendNow", threadId, messageId: "ord-q" });
      await h.sessions.idle();

      assert.ok(session.steers.some((s) => s.inputId === "ord-q"));
      const steered = h.orchestrator.readModel.item("ord-q") as Extract<Item, { kind: "user_message" }> | undefined;
      assert.equal(steered?.kind, "user_message");
      assert.equal(steered?.steered, true);
      session.end("completed");
      await h.sessions.idle();
    } finally {
      await h.close();
    }
  });

  test("B2: ordinary steerSettleMs timer never prematurely settles an in-flight question steer RPC after outer turn.completed", async () => {
    let releaseQuestionRpc: (() => void) | null = null;
    const h = await setup({
      steerSettleMs: 12,
      onSteer: async (_session, input) => {
        if (input.messageQuestionReply) {
          await new Promise<void>((resolve) => {
            releaseQuestionRpc = resolve;
          });
          throw new SteerRejected("turn already completed");
        }
        // Ordinary steer accepted without confirmation so `#armSteerSettle` definitely arms!
      },
    });
    try {
      const { threadId, sourceItemId, session } = await createThreadWithRunningQuestion(h);

      // Send an unconfirmed ordinary steer first, then an in-flight targeted question steer.
      await h.dispatch({
        type: "thread.sendMessage",
        threadId,
        messageId: "ord-unconfirmed",
        text: "ordinary steer",
        steer: true,
      });
      await h.sessions.idle();

      await h.dispatch({
        type: "thread.replyMessageQuestion",
        threadId,
        sourceItemId,
        messageId: "q-slow-reject",
        expectedPermissionMode: "ask",
        answers: [{ questionIndex: 0, kind: "option", optionIndex: 0 }],
      });
      await new Promise((r) => setImmediate(r));

      // Outer turn completes while q-slow-reject RPC is still held; wait for steerSettleMs to pause ord-unconfirmed.
      let unsubscribePaused: (() => void) | undefined;
      const ordinaryPaused = new Promise<void>((resolve) => {
        unsubscribePaused = h.orchestrator.onCommitted((batch) => {
          if (
            batch.some(
              (e) =>
                e.type === "queue.paused" &&
                e.payload.reason === "steer_uncertain" &&
                e.payload.entryIds.includes("ord-unconfirmed"),
            )
          ) {
            unsubscribePaused?.();
            unsubscribePaused = undefined;
            resolve();
          }
        });
      });
      try {
        session.end("completed");
        await ordinaryPaused;
      } finally {
        unsubscribePaused?.();
      }

      // Ordinary steer settled by steerSettleMs timer, while q-slow-reject is STILL in-flight (not preempted!).
      assert.equal(h.orchestrator.readModel.queueEntry("ord-unconfirmed")?.pauseReason, "steer_uncertain");
      assert.equal(h.orchestrator.readModel.queueEntry("q-slow-reject")?.steering, true);

      // Now q-slow-reject RPC rejects explicitly -> cleanly emits queue.removed(reason: "steer_rejected")!
      releaseQuestionRpc!();
      await h.sessions.idle();
      assert.equal(h.orchestrator.readModel.queueEntry("q-slow-reject"), undefined);
      assert.ok(
        h.events.some(
          (e) =>
            e.type === "queue.removed" &&
            e.payload.entryId === "q-slow-reject" &&
            e.payload.reason === "steer_rejected",
        ),
      );
    } finally {
      await h.close();
    }
  });

  test("S1 + S2: questionAnswers never enters persisted event payloads, rollback/duplicate do not fire steers, and RPC keeps decider rejection precedence", async () => {
    const h = await setup();
    try {
      const { threadId, sourceItemId, session } = await createThreadWithRunningQuestion(h);

      // S1 rollback: a batch whose second command fails rolls back completely without notifying listeners or steering.
      assert.throws(
        () =>
          h.orchestrator.dispatchAll([
            {
              commandId: "rb-1",
              command: {
                type: "thread.replyMessageQuestion",
                threadId,
                sourceItemId,
                messageId: "ans-rolled-back",
                expectedPermissionMode: "ask",
                answers: [{ questionIndex: 0, kind: "option", optionIndex: 0 }],
              },
            },
            {
              commandId: "rb-2",
              command: {
                type: "thread.setPermissionMode",
                threadId: "no-such-thread",
                permissionMode: "full",
              },
            },
          ]),
        (err: unknown) => err instanceof CommandRejected && err.code === "thread_not_found",
      );
      await h.sessions.idle();
      assert.equal(session.steers.length, 0);
      assert.equal(h.orchestrator.readModel.queueEntry("ans-rolled-back"), undefined);

      // Commit a valid reply and verify persisted event payload carries ONLY `{ threadId, entryId }` (no questionAnswers).
      await h.dispatch(
        {
          type: "thread.replyMessageQuestion",
          threadId,
          sourceItemId,
          messageId: "ans-clean",
          expectedPermissionMode: "ask",
          answers: [{ questionIndex: 0, kind: "option", optionIndex: 0 }],
        },
        "cmd-s1-clean",
      );
      await h.sessions.idle();
      assert.equal(session.steers.length, 1);

      const persistedEvents = h.orchestrator.events.readAfter(0, 100);
      const steerEvent = persistedEvents.find(
        (e) => e.type === "queue.steerRequested" && e.payload.entryId === "ans-clean",
      );
      assert.ok(steerEvent);
      assert.deepEqual(steerEvent.payload, { threadId, entryId: "ans-clean" });
      assert.equal("questionAnswers" in steerEvent, false);

      // Duplicate commandId replays receipt without re-delivering steer.
      const dup = await h.rpc["orchestration.dispatch"]({
        commandId: "cmd-s1-clean",
        command: {
          type: "thread.replyMessageQuestion",
          threadId,
          sourceItemId,
          messageId: "ans-clean",
          expectedPermissionMode: "ask",
          answers: [{ questionIndex: 0, kind: "option", optionIndex: 0 }],
        },
      });
      assert.equal(dup.duplicate, true);
      await h.sessions.idle();
      assert.equal(session.steers.length, 1);

      // S2 error precedence: native turn expires while permissionMode also mismatches -> permission_mode_changed wins!
      session.emit({ type: "turn.nativeEnded", turnId: session.turnId! });
      await assert.rejects(
        () =>
          h.dispatch({
            type: "thread.replyMessageQuestion",
            threadId,
            sourceItemId,
            messageId: "ans-prec",
            expectedPermissionMode: "full",
            answers: [{ questionIndex: 1, kind: "text", text: "mismatch" }],
          }),
        (err: unknown) => err instanceof CommandRejected && err.code === "permission_mode_changed",
      );
      // Matching permissionMode after native turn ended -> question_expired at RPC boundary!
      await assert.rejects(
        () =>
          h.dispatch({
            type: "thread.replyMessageQuestion",
            threadId,
            sourceItemId,
            messageId: "ans-exp",
            expectedPermissionMode: "ask",
            answers: [{ questionIndex: 1, kind: "text", text: "expired" }],
          }),
        (err: unknown) => err instanceof CommandRejected && err.code === "question_expired",
      );

      session.end("completed");
      await h.sessions.idle();
    } finally {
      await h.close();
    }
  });
});
