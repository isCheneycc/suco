import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import type { Command, CommandEnvelope } from "@suco/protocol";
import type { CliDetectionOptions } from "../harnesses/contract.ts";
import { FAKE_READY, FakeAdapter } from "../harnesses/fake/adapter.ts";
import { startHost } from "../host.ts";
import { THREAD_DEFAULTS } from "../testing/fixtures.ts";
import { newSecret } from "../testing/hostClient.ts";
import { createRpcHandlers } from "./rpc.ts";

class Accounts extends FakeAdapter {
  key = "original";
  override async detect(options?: CliDetectionOptions) {
    await options?.beforeCommit?.(FAKE_READY, this.key);
    return FAKE_READY;
  }
}

test("a running turn can finish after an account change; resuming its queue requires the new account to be ready", async (t) => {
  const adapter = new Accounts();
  const host = await startHost({
    secret: newSecret(),
    databasePath: ":memory:",
    log: () => {},
    quotaIntervalMs: 0,
    adapters: () => [adapter],
    portBase: 48123,
  });
  t.after(() => host.close());
  const { providers, sessions, orchestrator } = host;
  const dispatch = createRpcHandlers(orchestrator, providers, sessions)["orchestration.dispatch"];
  let seq = 0;
  const send = (command: CommandEnvelope["command"]) => dispatch({ commandId: "test-" + ++seq, command });
  const threadId = "thread";
  const say = (text: string) => send({ type: "thread.sendMessage", threadId, messageId: text, text });
  const resume = () => send({ type: "queue.resume", threadId, entryIds: ["two"] });
  await providers.refresh(adapter.provider);
  await send({ type: "thread.create", threadId, projectId: null, title: "", ...THREAD_DEFAULTS });
  await say("one");
  await sessions.idle();
  await say("two");
  await say("three");
  const restore = (messageId: string, pauseReason: "stopped" | null) =>
    send({
      type: "queue.restore",
      threadId,
      entries: [
        { messageId, text: messageId, resources: [], references: [], position: 4, pauseReason, modelOverride: null },
      ],
    });
  await restore("stopped", "stopped");
  adapter.key = "replacement";
  await providers.refresh(adapter.provider);
  assert.deepEqual(providers.snapshot(adapter.provider)?.pendingSwitch, { reason: "account" });
  const queue = () => orchestrator.readModel.queue(threadId).map((e) => [e.text, e.pauseReason]);
  assert.deepEqual(queue(), [
    ["two", "provider_changed"],
    ["three", "provider_changed"],
    ["stopped", "stopped"],
  ]);
  await assert.rejects(say("late"), { reason: "provider_rebind_required" });
  await assert.rejects(resume(), { reason: "provider_rebind_required" });
  await assert.rejects(send({ type: "queue.resume", threadId, entryIds: ["stopped"] }), {
    reason: "provider_rebind_required",
  });
  await assert.rejects(restore("restored", null), { reason: "provider_rebind_required" });
  adapter.sessions[0]!.reply("finished on original");
  await sessions.idle();
  await setImmediate();
  await sessions.idle();
  assert.equal(providers.snapshot(adapter.provider)?.pendingSwitch, undefined);
  assert.equal(orchestrator.readModel.activeTurn(threadId), undefined);
  assert.equal(adapter.sessions[0]!.turns.length, 1);
  await resume();
  await sessions.idle();
  assert.deepEqual(queue(), [
    ["three", "provider_changed"],
    ["stopped", "stopped"],
  ]);
  assert.equal(adapter.sessions.length, 2);
  assert.equal(adapter.sessions[1]!.turns.length, 1);
  adapter.sessions[1]!.reply("confirmed on replacement");
  await sessions.idle();
});

test("two live bindings and a queued follow-up drain naturally before a single provider restart", async (t) => {
  let version = "1.6.4";
  let closes = 0;
  class Local extends FakeAdapter {
    readonly runtime = {
      provider: this.provider,
      systemBinaryNames: ["test-cli"],
      minimumVersion: "1.5.26",
      distribution: null,
      resolveSystem: async () => process.execPath,
      probeVersion: async () => version,
    };
    readonly independentAccountProbe = true;
    override async detect(options?: CliDetectionOptions) {
      const result = { ...FAKE_READY, version: options!.probedVersion!, executable: process.execPath };
      await options?.beforeCommit?.(result, "user");
      return result;
    }
    override async close() {
      closes++;
    }
  }
  const adapter = new Local();
  const host = await startHost({
    secret: newSecret(),
    databasePath: ":memory:",
    log: () => {},
    quotaIntervalMs: 0,
    adapters: () => [adapter],
  });
  t.after(() => host.close());
  const { providers, sessions, orchestrator } = host;
  let seq = 0;
  const run = (command: CommandEnvelope["command"]) => orchestrator.dispatch({ commandId: "cmd-" + ++seq, command });
  await providers.refresh(adapter.provider);
  for (const threadId of ["a", "b"]) {
    run({ type: "thread.create", threadId, projectId: null, title: "", ...THREAD_DEFAULTS });
    run({ type: "thread.sendMessage", threadId, text: "initial", messageId: "user-" + threadId });
    await sessions.idle();
  }
  run({ type: "thread.sendMessage", threadId: "b", text: "queued", messageId: "followup" });
  version = "1.6.5";
  await providers.refresh(adapter.provider);
  assert.equal(providers.snapshot(adapter.provider)?.pendingSwitch?.reason, "version");
  assert.equal(sessions.activeTurnsForProvider(adapter.provider), 2);
  adapter.sessions[0]!.reply("done");
  adapter.sessions[1]!.reply("done");
  await sessions.idle();
  assert.equal(adapter.sessions[1]!.turns.length, 2);
  assert.equal(closes, 0);
  version = "1.6.6";
  adapter.sessions[1]!.reply("done");
  await sessions.idle();
  await setImmediate();
  await sessions.idle();
  assert.equal(sessions.hasProviderBindings(adapter.provider), false);
  assert.equal(closes, 1);
  const snapshot = providers.snapshot(adapter.provider)!;
  assert.equal(snapshot.pendingSwitch, undefined);
  assert.ok(snapshot.status.state === "ready" && snapshot.status.version === version);
});

for (const timing of ["blocked", "reconnected"] as const) {
  test("a delegated result arriving while the requester is " + timing + " needs explicit consent", async (t) => {
    const parent = new Accounts();
    const child = new FakeAdapter({ provider: "other" });
    const host = await startHost({
      secret: newSecret(),
      databasePath: ":memory:",
      log: () => {},
      quotaIntervalMs: 0,
      adapters: () => [parent, child],
    });
    t.after(() => host.close());
    const { sessions, orchestrator, providers } = host;
    await Promise.all([providers.refresh(parent.provider), providers.refresh(child.provider)]);
    let seq = 0;
    const run = (command: Command) => orchestrator.dispatch({ commandId: "test-" + ++seq, command });
    const threadId = "parent";
    run({ type: "thread.create", threadId, projectId: null, title: "", ...THREAD_DEFAULTS });
    run({ type: "thread.sendMessage", threadId, text: "delegate this", messageId: "first" });
    await sessions.idle();
    run({
      type: "task.delegate",
      taskId: "job",
      threadId,
      childThreadId: "worker",
      title: "job",
      task: "go",
      summary: null,
      contextMode: "task_only",
      target: { ...THREAD_DEFAULTS.model, provider: child.provider },
      permissionMode: "ask",
      projectId: null,
      needsApproval: false,
    });
    await sessions.idle();
    const finishParent = async () => {
      parent.sessions[0]!.reply("waiting");
      await sessions.idle();
      await setImmediate();
    };
    if (timing === "reconnected") await finishParent();
    parent.key = "replacement";
    await providers.refresh(parent.provider);
    assert.equal(
      providers.snapshot(parent.provider)?.pendingSwitch?.reason,
      timing === "blocked" ? "account" : undefined,
    );
    child.sessions[0]!.reply("private result");
    await sessions.idle();
    if (timing === "blocked") await finishParent();
    await sessions.idle();
    const held = orchestrator.readModel.queue(threadId);
    assert.deepEqual(
      held.map((e) => [e.origin, e.taskId, e.pauseReason]),
      [["system", "job", "provider_changed"]],
    );
    assert.equal(orchestrator.readModel.activeTurn(threadId), undefined);
    assert.equal(parent.sessions.length, 1);
    const dispatch = createRpcHandlers(orchestrator, providers, sessions)["orchestration.dispatch"];
    await dispatch({ commandId: "resume", command: { type: "queue.resume", threadId, entryIds: [held[0]!.id] } });
    await sessions.idle();
    assert.equal(parent.sessions.length, 2);
    parent.sessions[1]!.reply("received with consent");
    await sessions.idle();
  });
}

test("cross-await identity epoch change during prepare rejects sendMessage even after rebind completes", async (t) => {
  const adapter = new Accounts();
  const host = await startHost({
    secret: newSecret(),
    databasePath: ":memory:",
    log: () => {},
    quotaIntervalMs: 0,
    adapters: () => [adapter],
  });
  t.after(() => host.close());
  const { providers, sessions, orchestrator, resources } = host;
  await providers.refresh(adapter.provider);
  const dispatch = createRpcHandlers(orchestrator, providers, sessions)["orchestration.dispatch"];
  await dispatch({
    commandId: "create-t",
    command: { type: "thread.create", threadId: "t-epoch", projectId: null, title: "", ...THREAD_DEFAULTS },
  });
  const attachment = await resources.save("note.txt", "text/plain", new TextEncoder().encode("secret"));
  const stagedPath = resources.stagingPath(attachment);
  const blobPath = join(resources.root, "blobs", host.environmentId, attachment.blobDigest);
  assert.equal(existsSync(stagedPath), true);
  assert.equal(existsSync(blobPath), false);

  // While prepare() awaits resources.verify, the provider switches accounts and finishes rebinding
  // (no active turns, so pendingSwitch clears immediately, leaving only identityEpoch advanced).
  const origVerify = resources.verify.bind(resources);
  let switched = false;
  resources.verify = async (...args) => {
    const ok = await origVerify(...args);
    if (!switched) {
      switched = true;
      adapter.key = "replacement";
      await providers.refresh(adapter.provider);
      assert.equal(providers.snapshot(adapter.provider)?.pendingSwitch, undefined);
    }
    return ok;
  };

  const seqBefore = orchestrator.events.headSequence();
  await assert.rejects(
    dispatch({
      commandId: "send-across-rebind",
      command: {
        type: "thread.sendMessage",
        threadId: "t-epoch",
        messageId: "m-across",
        text: "with attachment",
        resources: [attachment],
      },
    }),
    { reason: "provider_rebind_required" },
  );
  assert.equal(switched, true);
  assert.equal(orchestrator.events.headSequence(), seqBefore, "must commit 0 events on epoch mismatch");
  assert.equal(orchestrator.readModel.activeTurn("t-epoch"), undefined);
  assert.equal(existsSync(stagedPath), true, "rejected send must keep upload staged");
  assert.equal(existsSync(blobPath), false, "rejected send must not publish formal blob on disk");

  // Retrying with the same staged attachment after rebind succeeds and pins the blob once.
  await dispatch({
    commandId: "send-after-rebind",
    command: {
      type: "thread.sendMessage",
      threadId: "t-epoch",
      messageId: "m-across",
      text: "with attachment",
      resources: [attachment],
    },
  });
  assert.equal(existsSync(blobPath), true);
  assert.equal(resources.read(attachment).toString(), "secret");
  await sessions.idle();
  adapter.sessions.at(-1)!.reply("done");
  await sessions.idle();
});
