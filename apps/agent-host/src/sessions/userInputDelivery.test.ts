import { randomUUID } from "node:crypto";
import { sideVersion } from "../orchestration/sideDecider.ts";
import { requestTarget } from "@suco/protocol";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, test } from "node:test";
import type { ClientCommand, OrchestrationEvent, RuntimeAnswer, RuntimeRequest } from "@suco/protocol";
import { makeTempDir } from "../temp.ts";
import { createRpcHandlers } from "../api/rpc.ts";
import { RequestDeliveryError } from "../harnesses/contract.ts";
import { FakeAdapter, type FakeSession } from "../harnesses/fake/adapter.ts";
import { ProviderRegistry } from "../harnesses/registry.ts";
import { Orchestrator } from "../orchestration/orchestrator.ts";
import { CommandRejected } from "../orchestration/types.ts";
import { DatabaseSync } from "node:sqlite";
import { openDatabase, migrate } from "../storage/db.ts";
import { MIGRATIONS } from "../storage/migrations.ts";
import { THREAD_DEFAULTS } from "../testing/fixtures.ts";
import { SessionManager } from "./manager.ts";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).toReversed()) await fn();
});

const SECRET_TOKEN = "sk-ant-secret-plaintext-999999";

const secretPrompt: Extract<RuntimeRequest, { kind: "user_input" }> = {
  kind: "user_input",
  blocking: true,
  questions: [
    {
      id: "q_mode",
      header: "环境",
      question: "部署到哪个环境？",
      mode: "single",
      options: [
        { id: "staging", label: "预发" },
        { id: "prod", label: "生产" },
      ],
      allowOther: false,
      isSecret: false,
      required: true,
    },
    {
      id: "q_secret",
      header: "密钥",
      question: "请输入部署令牌",
      mode: "text",
      options: [],
      allowOther: false,
      isSecret: true,
      required: true,
    },
  ],
};

async function setupRpc() {
  const db = openDatabase(":memory:");
  const scratchRoot = makeTempDir("suco-secret-rpc-");
  const orchestrator = new Orchestrator(db, { scratchRoot });
  const adapter = new FakeAdapter();
  const providers = new ProviderRegistry([adapter], { log: () => {}, quotaIntervalMs: 0 });
  await providers.refresh("claude");
  const logs: string[] = [];
  const events: OrchestrationEvent[] = [];
  orchestrator.onCommitted((batch) => events.push(...batch));

  const sessions = new SessionManager({
    orchestrator,
    providers,
    log: (...parts) => logs.push(parts.map(String).join(" ")),
  });
  sessions.start();

  const handlers = createRpcHandlers(orchestrator, providers, sessions, {
    log: (...parts) => logs.push(parts.map(String).join(" ")),
  });

  cleanups.push(async () => {
    await sessions.stop();
    db.close();
    rmSync(scratchRoot, { recursive: true, force: true });
  });

  let seq = 0;
  const dispatch = (command: ClientCommand, connectionId = "conn-1") =>
    handlers["orchestration.dispatch"]({ commandId: `cmd-${++seq}`, command }, { connectionId });

  await dispatch({ type: "thread.create", threadId: "t1", projectId: null, title: "Secret test", ...THREAD_DEFAULTS });
  await dispatch({ type: "thread.sendMessage", threadId: "t1", messageId: "m1", text: "deploy please" });
  await sessions.idle();
  const session = adapter.sessions[0] as FakeSession;
  assert.ok(session);

  const latestPendingId = () => {
    const req = orchestrator.readModel.pendingRequests("t1").at(-1);
    assert.ok(req, "expected a pending request on t1");
    return req.id;
  };

  return { db, orchestrator, sessions, handlers, session, events, logs, dispatch, latestPendingId };
}

describe("user_input end-to-end isSecret zero-disk redaction & single-channel delivery", () => {
  test("delivers plaintext once to provider while SQLite events/requests/outbox, WS events, and logs hold only redacted shell", async () => {
    const h = await setupRpc();
    const askPromise = h.session.ask("native-secret-1", secretPrompt);
    await h.sessions.idle();
    const requestId = h.latestPendingId();

    const rawAnswer: RuntimeAnswer = {
      kind: "user_input",
      action: "submit",
      answers: {
        q_mode: { optionIds: ["staging"], text: null },
        q_secret: { optionIds: [], text: SECRET_TOKEN },
      },
    };

    const ack = await h.dispatch({
      type: "request.respond",
      threadId: "t1",
      requestId,
      ...requestTarget(h.orchestrator.readModel.request(requestId)!),
      answer: rawAnswer,
    });
    assert.equal(ack.duplicate, false);

    // 1. Provider received exact plaintext ONCE.
    const delivered = await askPromise;
    assert.deepEqual(delivered, rawAnswer);
    assert.equal(h.session.answerHistory.length, 1);

    // 1b. Delivery status persisted as "delivered" (never contains plaintext).
    assert.equal(h.orchestrator.readModel.request(requestId)?.deliveryStatus, "delivered");

    // 2. Vault was consumed & erased immediately after delivery.
    assert.equal(h.sessions.secretVault.size, 0);

    // 3. SQLite tables (events, runtime_requests, outbox) contain ZERO plaintext!
    const eventPayloads = h.db.prepare("SELECT payload FROM events").all() as Array<{ payload: string }>;
    const reqRows = h.db.prepare("SELECT request, answer FROM runtime_requests").all() as Array<{
      request: string;
      answer: string | null;
    }>;
    const outboxRows = h.db.prepare("SELECT payload FROM outbox").all() as Array<{ payload: string }>;
    for (const row of eventPayloads) assert.equal(row.payload.includes(SECRET_TOKEN), false);
    for (const row of reqRows) {
      assert.equal(row.request.includes(SECRET_TOKEN), false);
      assert.equal((row.answer ?? "").includes(SECRET_TOKEN), false);
    }
    for (const row of outboxRows) assert.equal(row.payload.includes(SECRET_TOKEN), false);

    // 4. Broadcast event & readModel carry the safe redacted answer.
    const answeredEvent = h.events.find((e) => e.type === "request.answered");
    assert.ok(answeredEvent && answeredEvent.type === "request.answered");
    assert.equal(JSON.stringify(answeredEvent).includes(SECRET_TOKEN), false);
    assert.deepEqual(answeredEvent.payload.answer, {
      kind: "user_input",
      action: "submit",
      answers: {
        q_mode: { optionIds: ["staging"], text: null },
        q_secret: { optionIds: [], text: null, redacted: true },
      },
    });
    const stored = h.orchestrator.readModel.request(requestId);
    assert.deepEqual(stored?.answer, answeredEvent.payload.answer);

    // 5. Logs contain ZERO plaintext.
    assert.equal(h.logs.join("\n").includes(SECRET_TOKEN), false);
  });

  test("rejects client-forged redacted flag and cleans vault if orchestrator rejects", async () => {
    const h = await setupRpc();
    void h.session.ask("native-secret-2", secretPrompt);
    await h.sessions.idle();
    const requestId = h.latestPendingId();

    await assert.rejects(
      () =>
        h.dispatch({
          type: "request.respond",
          threadId: "t1",
          requestId,
          ...requestTarget(h.orchestrator.readModel.request(requestId)!),
          answer: {
            kind: "user_input",
            action: "submit",
            answers: {
              q_mode: { optionIds: ["staging"], text: null },
              q_secret: { optionIds: [], text: null, redacted: true },
            },
          },
        }),
      (err: unknown) => err instanceof CommandRejected && err.code === "answer_invalid",
    );
    assert.equal(h.sessions.secretVault.size, 0);
  });

  test("missing vault entry (e.g. simulated Host restart) refuses to forward redacted shell to provider", async () => {
    const h = await setupRpc();
    void h.session.ask("native-secret-3", secretPrompt);
    await h.sessions.idle();
    const requestId = h.latestPendingId();

    // Dispatch a redacted answer directly to orchestrator (bypassing RPC vault population, as if recovered post-restart).
    h.orchestrator.dispatch({
      commandId: "direct-cmd",
      command: {
        type: "request.respond",
        threadId: "t1",
        requestId,
        ...requestTarget(h.orchestrator.readModel.request(requestId)!),
        answer: {
          kind: "user_input",
          action: "submit",
          answers: {
            q_mode: { optionIds: ["prod"], text: null },
            q_secret: { optionIds: [], text: null, redacted: true },
          },
        },
      },
    });

    await assert.rejects(
      () => h.sessions.awaitRequestDelivery(requestId),
      (err: unknown) => err instanceof RequestDeliveryError && err.state === "failed",
    );
    // Provider must NEVER receive the redacted empty shell!
    assert.equal(h.session.answerHistory.length, 0);
  });

  test("surfaces transport write failure (failed / uncertain) to RPC caller instead of swallowing", async () => {
    const h = await setupRpc();
    void h.session.ask("native-err-1", secretPrompt);
    await h.sessions.idle();
    const requestId = h.latestPendingId();
    h.session.respondError = new RequestDeliveryError("uncertain", "write broke mid-flush");

    await assert.rejects(
      () =>
        h.dispatch({
          type: "request.respond",
          threadId: "t1",
          requestId,
          ...requestTarget(h.orchestrator.readModel.request(requestId)!),
          answer: {
            kind: "user_input",
            action: "submit",
            answers: {
              q_mode: { optionIds: ["prod"], text: null },
              q_secret: { optionIds: [], text: SECRET_TOKEN },
            },
          },
        }),
      (err: unknown) => err instanceof RequestDeliveryError && err.state === "uncertain",
    );
    // Vault is still cleared after take!
    assert.equal(h.sessions.secretVault.size, 0);
  });

  test("request.pauseAutoResolve is idempotent per connection and resumes only when last pausing client disconnects", async () => {
    const h = await setupRpc();
    const nonBlocking: Extract<RuntimeRequest, { kind: "user_input" }> = {
      kind: "user_input",
      blocking: false,
      autoResolveAt: Date.now() + 120_000,
      questions: [
        {
          id: "q1",
          header: null,
          question: "可选追问",
          mode: "text",
          options: [],
          allowOther: false,
          isSecret: false,
          required: true,
        },
      ],
    };
    void h.session.ask("native-nb-1", nonBlocking);
    await h.sessions.idle();
    const requestId = h.latestPendingId();

    const r1 = await h.handlers["request.pauseAutoResolve"]({ threadId: "t1", requestId }, { connectionId: "conn-A" });
    assert.deepEqual(r1, { paused: true });
    assert.equal(h.session.pauseCalls, 1);

    // Repeated call from same connection and second connection stay paused without redundant provider calls.
    const r2 = await h.handlers["request.pauseAutoResolve"]({ threadId: "t1", requestId }, { connectionId: "conn-A" });
    const r3 = await h.handlers["request.pauseAutoResolve"]({ threadId: "t1", requestId }, { connectionId: "conn-B" });
    assert.deepEqual(r2, { paused: true });
    assert.deepEqual(r3, { paused: true });
    assert.equal(h.session.pauseCalls, 1);
    assert.equal(h.session.resumeCalls, 0);

    // First client disconnects -> still held by conn-B, must NOT resume yet.
    h.sessions.onClientDisconnected("conn-A");
    assert.equal(h.session.resumeCalls, 0);

    // Last pausing client disconnects -> timer resumes!
    h.sessions.onClientDisconnected("conn-B");
    assert.equal(h.session.resumeCalls, 1);
    assert.equal(h.session.pausedRequests.has("native-nb-1"), false);
  });

  test("R1-3: retrying same commandId after failed/uncertain delivery rethrows delivery error (never returns fake success receipt) and host.recover marks pending delivery uncertain", async () => {
    const h = await setupRpc();
    void h.session.ask("native-r1-3", secretPrompt);
    await h.sessions.idle();
    const requestId = h.latestPendingId();
    h.session.respondError = new RequestDeliveryError("uncertain", "pipe broken");

    const command = {
      type: "request.respond" as const,
      threadId: "t1",
      requestId,
      ...requestTarget(h.orchestrator.readModel.request(requestId)!),
      answer: {
        kind: "user_input" as const,
        action: "submit" as const,
        answers: {
          q_mode: { optionIds: ["prod"], text: null },
          q_secret: { optionIds: [], text: SECRET_TOKEN },
        },
      },
    };
    const envelope = { commandId: "cmd-retry-same", command };

    // First attempt fails with uncertain and persists deliveryStatus = "uncertain".
    await assert.rejects(
      () => h.handlers["orchestration.dispatch"](envelope, { connectionId: "conn-1" }),
      (err: unknown) => err instanceof RequestDeliveryError && err.state === "uncertain",
    );
    assert.equal(h.orchestrator.readModel.request(requestId)?.deliveryStatus, "uncertain");

    // Retrying the EXACT SAME commandId MUST NOT return a fake success receipt; it rethrows uncertain without resending!
    await assert.rejects(
      () => h.handlers["orchestration.dispatch"](envelope, { connectionId: "conn-1" }),
      (err: unknown) => err instanceof RequestDeliveryError && err.state === "uncertain",
    );
    assert.equal(h.session.answerHistory.length, 0);

    // host.recover transitions any answered request stuck in `deliveryStatus: "pending"` to `"uncertain"`.
    h.orchestrator.dispatch({
      commandId: "cmd-open-rec",
      command: {
        type: "request.record",
        runtimeInstanceId: "00000000-0000-4000-a000-000000000001",
        threadId: "t1",
        turnId: null,
        requestId: "r-rec",
        request: secretPrompt,
      },
    });
    h.db
      .prepare(
        "UPDATE runtime_requests SET status = 'answered', answer = ?, delivery_status = 'pending', closed_at = 999 WHERE id = 'r-rec'",
      )
      .run(JSON.stringify({ kind: "user_input", action: "decline", answers: {} }));
    h.orchestrator.dispatch({ commandId: "cmd-recover", command: { type: "host.recover" } });
    assert.equal(h.orchestrator.readModel.request("r-rec")?.deliveryStatus, "uncertain");
  });

  test("R1-3 (R2): rollback deleting request row or unpersisted pending delivery NEVER turns same-commandId retry into fake success", async () => {
    const h = await setupRpc();
    void h.session.ask("native-r2-rb", secretPrompt);
    await h.sessions.idle();
    const requestId = h.latestPendingId();
    h.session.respondError = new RequestDeliveryError("failed", "transport closed");

    const envelope = {
      commandId: "cmd-fail-then-rollback",
      command: {
        type: "request.respond" as const,
        threadId: "t1",
        requestId,
        ...requestTarget(h.orchestrator.readModel.request(requestId)!),
        answer: {
          kind: "user_input" as const,
          action: "submit" as const,
          answers: {
            q_mode: { optionIds: ["staging"], text: null },
            q_secret: { optionIds: [], text: SECRET_TOKEN },
          },
        },
      },
    };
    await assert.rejects(
      () => h.handlers["orchestration.dispatch"](envelope, { connectionId: "conn-1" }),
      (err: unknown) => err instanceof RequestDeliveryError && err.state === "failed",
    );

    // Case 1: Delete the runtime_requests row (as rollback does) -> same-commandId retry STILL throws delivery_failed!
    h.db.prepare("DELETE FROM runtime_requests WHERE id = ?").run(requestId);
    assert.equal(h.orchestrator.readModel.request(requestId), undefined);
    await assert.rejects(
      () => h.handlers["orchestration.dispatch"](envelope, { connectionId: "conn-1" }),
      (err: unknown) => err instanceof RequestDeliveryError && err.state === "failed",
    );

    // Case 2: If receipt & row remained stuck at `pending` (e.g. terminal write failed) with no live delivery promise,
    // retrying same commandId MUST throw `delivery_uncertain`, NEVER return `{ duplicate: true }`!
    h.db
      .prepare("UPDATE command_receipts SET delivery_status = 'pending' WHERE command_id = ?")
      .run(envelope.commandId);
    await assert.rejects(
      () => h.handlers["orchestration.dispatch"](envelope, { connectionId: "conn-1" }),
      (err: unknown) => err instanceof RequestDeliveryError && err.state === "uncertain",
    );
  });

  test("R2-3: fork rejects when an answered request in the fork range still has deliveryStatus === 'pending'", async () => {
    const h = await setupRpc();
    const turn = h.orchestrator.readModel.activeTurn("t1")!;
    h.orchestrator.dispatch({
      commandId: "cmd-rec-fork",
      command: {
        type: "request.record",
        runtimeInstanceId: "00000000-0000-4000-a000-000000000001",
        threadId: "t1",
        turnId: turn.id,
        requestId: "req-fork-1",
        request: secretPrompt,
      },
    });
    h.db
      .prepare(
        "UPDATE runtime_requests SET status = 'answered', answer = ?, delivery_status = 'pending', closed_at = 2000 WHERE id = 'req-fork-1'",
      )
      .run(JSON.stringify({ kind: "user_input", action: "decline", answers: {} }));
    h.session.reply("done");
    await h.sessions.idle();

    // Direct thread.fork while delivery is still `pending` MUST be rejected with `thread_busy`!
    assert.throws(
      () =>
        h.orchestrator.dispatch({
          commandId: "cmd-fork-fail",
          command: {
            type: "thread.fork",
            threadId: "t-forked",
            sourceThreadId: "t1",
            throughTurnId: turn.id,
            title: "Forked",
            asChild: false,
            conversations: [],
          },
        }),
      (err: unknown) => err instanceof CommandRejected && err.code === "thread_busy",
    );

    // Once delivery settles (`delivered`), fork succeeds and copies `delivered`!
    h.orchestrator.dispatch({
      commandId: "cmd-mark-deliv",
      command: { type: "request.markDelivery", threadId: "t1", requestId: "req-fork-1", status: "delivered" },
    });
    h.orchestrator.dispatch({
      commandId: "cmd-fork-ok",
      command: {
        type: "thread.fork",
        threadId: "t-forked",
        sourceThreadId: "t1",
        throughTurnId: turn.id,
        title: "Forked",
        asChild: false,
        conversations: [],
      },
    });
    const forkedHistory = h.orchestrator.readModel.history("t-forked", null, 20);
    assert.equal(forkedHistory.requests.length, 1);
    assert.equal(forkedHistory.requests[0]?.deliveryStatus, "delivered");
  });

  test("R1-3 (R3): upgrading a v27 DB with failed+rolled-back delivery or unconfirmable legacy receipt NEVER returns fake success", async () => {
    const dir = makeTempDir("suco-v27-upgrade-");
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    // Build a v27 database (before command_receipts.delivery_status existed).
    const db = new DatabaseSync(":memory:");
    db.exec("PRAGMA foreign_keys = ON;");
    migrate(db, MIGRATIONS.slice(0, 27));
    cleanups.push(() => db.close());

    // Simulate a v27 `request.respond` whose delivery failed (`request.deliveryUpdated: failed`) and whose
    // `runtime_requests` row was later deleted by rollback, PLUS an unconfirmable legacy pre-v27 receipt.
    db.prepare(
      `INSERT INTO events (event_id, type, payload, occurred_at, command_id)
       VALUES (?, 'request.answered', ?, 1000, ?)`,
    ).run(
      "ev-ans-1",
      JSON.stringify({
        threadId: "t1",
        requestId: "req-v27-fail",
        answer: { kind: "deny", message: null },
        answeredAt: 1000,
      }),
      "cmd-v27-fail",
    );
    db.prepare(
      `INSERT INTO events (event_id, type, payload, occurred_at, command_id)
       VALUES (?, 'request.deliveryUpdated', ?, 1001, ?)`,
    ).run("ev-deliv-1", JSON.stringify({ threadId: "t1", requestId: "req-v27-fail", status: "failed" }), "cmd-deliv-1");
    db.prepare(
      `INSERT INTO command_receipts (command_id, command_type, last_sequence, committed_at)
       VALUES ('cmd-v27-fail', 'request.respond', 1, 1000)`,
    ).run();

    db.prepare(
      `INSERT INTO events (event_id, type, payload, occurred_at, command_id)
       VALUES (?, 'request.answered', ?, 1002, ?)`,
    ).run(
      "ev-ans-2",
      JSON.stringify({
        threadId: "t1",
        requestId: "req-legacy-unknown",
        answer: { kind: "deny", message: null },
        answeredAt: 1002,
      }),
      "cmd-legacy-unknown",
    );
    db.prepare(
      `INSERT INTO command_receipts (command_id, command_type, last_sequence, committed_at)
       VALUES ('cmd-legacy-unknown', 'request.respond', 3, 1002)`,
    ).run();

    // Upgrade to latest (v28 + v29 backfill) and run `host.recover`.
    migrate(db, MIGRATIONS);
    db.prepare("INSERT INTO host_meta (key, value) VALUES ('environment_id', ?)").run(randomUUID());
    const orchestrator = new Orchestrator(db, { scratchRoot: join(dir, "scratch") });
    orchestrator.dispatch({ commandId: "cmd-recover-upgrade", command: { type: "host.recover" } });

    assert.equal(orchestrator.receiptDeliveryStatus("cmd-v27-fail"), "failed");
    assert.equal(orchestrator.receiptDeliveryStatus("cmd-legacy-unknown"), "uncertain");

    const adapter = new FakeAdapter();
    const providers = new ProviderRegistry([adapter], { log: () => {}, quotaIntervalMs: 0 });
    await providers.refresh("claude");
    const sessions = new SessionManager({
      orchestrator,
      providers,
      log: () => {},
    });
    sessions.start();
    cleanups.push(async () => {
      await sessions.stop();
    });
    const handlers = createRpcHandlers(orchestrator, providers, sessions, {
      log: () => {},
    });

    // Retrying the failed+rolled-back v27 commandId has no authenticated digest and must conflict, NOT `{ duplicate: true }`!
    await assert.rejects(
      () =>
        handlers["orchestration.dispatch"](
          {
            commandId: "cmd-v27-fail",
            command: {
              type: "request.respond",
              threadId: "t1",
              requestId: "req-v27-fail",
              runtimeInstanceId: "00000000-0000-4000-a000-000000000001",
              pendingVersion: 1,
              answer: { kind: "deny", message: null },
            },
          },
          { connectionId: "conn-1" },
        ),
      (err: unknown) => err instanceof CommandRejected && err.code === "command_conflict",
    );

    // Retrying the unconfirmable legacy receipt must likewise conflict, NOT `{ duplicate: true }`!
    await assert.rejects(
      () =>
        handlers["orchestration.dispatch"](
          {
            commandId: "cmd-legacy-unknown",
            command: {
              type: "request.respond",
              threadId: "t1",
              requestId: "req-legacy-unknown",
              runtimeInstanceId: "00000000-0000-4000-a000-000000000001",
              pendingVersion: 1,
              answer: { kind: "deny", message: null },
            },
          },
          { connectionId: "conn-1" },
        ),
      (err: unknown) => err instanceof CommandRejected && err.code === "command_conflict",
    );
  });

  test("R2-3 (R3): side.promote rejects while an answered request in the side chat still has deliveryStatus === 'pending'", async () => {
    const h = await setupRpc();
    h.session.reply("main done");
    await h.sessions.idle();

    const opened = await h.handlers["thread.side.open"](
      { commandId: randomUUID(), threadId: "t1" },
      { connectionId: "conn-1" },
    );
    const sideId = opened.sideThreadId;
    // Start a turn in the side chat, attach an answered request with `delivery_status = 'pending'`, and finish the turn.
    h.orchestrator.dispatch({
      commandId: "cmd-side-msg",
      command: {
        type: "thread.sendMessage",
        threadId: sideId,
        messageId: "m-side-1",
        text: "side question",
        resources: [],
      },
    });
    const sideTurn = h.orchestrator.readModel.activeTurn(sideId)!;
    h.orchestrator.dispatch({
      commandId: "cmd-side-req",
      command: {
        type: "request.record",
        runtimeInstanceId: "00000000-0000-4000-a000-000000000001",
        threadId: sideId,
        turnId: sideTurn.id,
        requestId: "req-side-1",
        request: secretPrompt,
      },
    });
    h.db
      .prepare(
        "UPDATE runtime_requests SET status = 'answered', answer = ?, delivery_status = 'pending', closed_at = 2000 WHERE id = 'req-side-1'",
      )
      .run(JSON.stringify({ kind: "user_input", action: "decline", answers: {} }));
    h.orchestrator.dispatch({
      commandId: "cmd-side-done",
      command: {
        type: "turn.markCompleted",
        threadId: sideId,
        turnId: sideTurn.id,
        status: "completed",
        error: null,
        usage: null,
      },
    });

    // Direct `side.promote` while side chat's request is still `pending` MUST be rejected with `thread_busy`!
    assert.throws(
      () =>
        h.orchestrator.dispatch({
          commandId: "cmd-promote-busy",
          command: {
            type: "side.promote",
            expectedVersion: sideVersion(h.orchestrator.readModel, h.orchestrator.readModel.thread(sideId)!),
            sideThreadId: sideId,
            threadId: "t-promoted",
            title: "Promoted",
            conversations: [],
          },
        }),
      (err: unknown) => err instanceof CommandRejected && err.code === "thread_busy",
    );

    // Once delivery settles (`delivered`), `side.promote` succeeds and moves the `delivered` request cleanly!
    h.orchestrator.dispatch({
      commandId: "cmd-side-deliv",
      command: { type: "request.markDelivery", threadId: sideId, requestId: "req-side-1", status: "delivered" },
    });
    h.orchestrator.dispatch({
      commandId: "cmd-promote-ok",
      command: {
        type: "side.promote",
        expectedVersion: sideVersion(h.orchestrator.readModel, h.orchestrator.readModel.thread(sideId)!),
        sideThreadId: sideId,
        threadId: "t-promoted",
        title: "Promoted",
        conversations: [],
      },
    });
    assert.equal(h.orchestrator.readModel.request("req-side-1")?.threadId, "t-promoted");
    assert.equal(h.orchestrator.readModel.request("req-side-1")?.deliveryStatus, "delivered");
  });

  test("R4-1: migration 29 backfills 2,000 legacy receipts across 50,000 events in a single pass well under startup timeout", () => {
    const db = new DatabaseSync(":memory:");
    db.exec("PRAGMA foreign_keys = ON;");
    migrate(db, MIGRATIONS.slice(0, 28));
    cleanups.push(() => db.close());

    db.exec("BEGIN IMMEDIATE");
    const insEv = db.prepare(
      "INSERT INTO events (event_id, type, payload, occurred_at, command_id) VALUES (?, ?, ?, ?, ?)",
    );
    const insRc = db.prepare(
      "INSERT INTO command_receipts (command_id, command_type, last_sequence, committed_at) VALUES (?, 'request.respond', ?, ?)",
    );
    for (let i = 0; i < 46_000; i++) {
      insEv.run(`ev-noise-${i}`, "turn.completed", "{}", 1000 + i, null);
    }
    for (let i = 0; i < 2_000; i++) {
      const cmdId = `cmd-bulk-${i}`;
      const reqId = `req-bulk-${i}`;
      insEv.run(
        `ev-ans-${i}`,
        "request.answered",
        JSON.stringify({
          threadId: "t1",
          requestId: reqId,
          answer: { kind: "deny", message: null },
          answeredAt: 50_000 + i,
        }),
        50_000 + i,
        cmdId,
      );
      if (i % 2 === 0) {
        insEv.run(
          `ev-deliv-${i}`,
          "request.deliveryUpdated",
          JSON.stringify({ threadId: "t1", requestId: reqId, status: i % 4 === 0 ? "delivered" : "failed" }),
          60_000 + i,
          null,
        );
      }
      insRc.run(cmdId, 46_001 + i, 50_000 + i);
    }
    db.exec("COMMIT");

    const startedAt = performance.now();
    migrate(db, MIGRATIONS);
    const elapsedMs = performance.now() - startedAt;

    db.prepare("INSERT INTO host_meta (key, value) VALUES ('environment_id', ?)").run(randomUUID());
    const orchestrator = new Orchestrator(db);
    assert.equal(orchestrator.receiptDeliveryStatus("cmd-bulk-0"), "delivered");
    assert.equal(orchestrator.receiptDeliveryStatus("cmd-bulk-2"), "failed");
    assert.equal(orchestrator.receiptDeliveryStatus("cmd-bulk-1"), "uncertain");
    assert.ok(elapsedMs < 2_000, `migration 29 took ${elapsedMs.toFixed(1)}ms, expected < 2000ms`);
  });
});
