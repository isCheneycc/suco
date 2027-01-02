import { randomUUID } from "node:crypto";
import { isWellFormedText, ITEM_TEXT_MAX_LENGTH, requestTarget, resourceKey } from "@suco/protocol";
import { LiveItem } from "@suco/protocol/client";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, test } from "node:test";
import type { Command, Item, ProviderStatus, RuntimeRequest } from "@suco/protocol";
import { makeTempDir } from "../temp.ts";
import { createRpcHandlers } from "../api/rpc.ts";

import { type FakeAdapterOptions, FakeAdapter, type FakeSession } from "../harnesses/fake/adapter.ts";
import { ProviderRegistry } from "../harnesses/registry.ts";
import { HOST_RESTARTED } from "../orchestration/conversationDecider.ts";
import { Orchestrator } from "../orchestration/orchestrator.ts";
import { CommandRejected } from "../orchestration/types.ts";
import { project } from "../orchestration/projector.ts";
import { DatabaseSync } from "node:sqlite";
import { migrate, openDatabase, transaction } from "../storage/db.ts";
import { MIGRATIONS } from "../storage/migrations.ts";
import { confirm, confirmCurrent, deferred, TEST_MODEL, THREAD_DEFAULTS } from "../testing/fixtures.ts";
import { HandoffDeliveryUnknown, TurnDeliveryUnknown } from "../harnesses/contract.ts";
import { FORCE_STOPPED, type LiveMessage, PROVIDER_RESTARTED, SessionManager } from "./manager.ts";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
});

interface SetupOptions extends FakeAdapterOptions {
  idleCloseMs?: number;
  interruptTimeoutMs?: number;
  steerSettleMs?: number;
  /** A second provider, Codex, with these options. */
  codex?: FakeAdapterOptions;
  checkpoints?: {
    save(cwd: string, turnId: string): Promise<boolean>;
    drop?(cwd: string, turnId: string): Promise<void>;
  };
}

async function setup(options: SetupOptions = {}) {
  const db = openDatabase(":memory:");
  const scratchRoot = makeTempDir("suco-scratch-");
  const orchestrator = new Orchestrator(db, { scratchRoot });
  const adapter = new FakeAdapter(options);
  const codex = options.codex ? new FakeAdapter({ ...options.codex, provider: "codex" }) : null;
  const providers = new ProviderRegistry(codex ? [adapter, codex] : [adapter], { log: () => {}, quotaIntervalMs: 0 });
  await providers.refresh("claude");
  if (codex) await providers.refresh("codex");
  const logs: string[] = [];
  const sessions = new SessionManager({
    orchestrator,
    providers,
    log: (...parts) => logs.push(parts.map(String).join(" ")),
    keepToolImage: (image, index, owner) =>
      image.kind === "bytes"
        ? orchestrator.resources.saveImageSync(
            owner,
            "image-" + index,
            Buffer.from(image.base64, "base64"),
            image.role ?? "capture",
          )
        : null,
    idleCloseMs: options.idleCloseMs,
    interruptTimeoutMs: options.interruptTimeoutMs,
    steerSettleMs: options.steerSettleMs,
    checkpoints: options.checkpoints,
  });
  sessions.start();
  const live: LiveMessage[] = [];
  sessions.onLive((message) => live.push(message));
  cleanups.push(async () => {
    await sessions.stop();
    db.close();
    rmSync(scratchRoot, { recursive: true, force: true });
  });

  let n = 0;
  const run = (command: Command) => orchestrator.dispatch({ commandId: `c${++n}`, command });
  run({ type: "thread.create", threadId: "t1", projectId: null, title: "", ...THREAD_DEFAULTS });
  const read = orchestrator.readModel;
  /** Sends a message and waits until the session has acted on it. */
  const send = async (messageId: string, text = messageId, threadId = "t1") => {
    run({ type: "thread.sendMessage", threadId, messageId, text });
    await sessions.idle();
  };
  const session = (i = 0): FakeSession => {
    const s = adapter.sessions[i];
    assert.ok(s, `session ${i} exists`);
    return s;
  };
  const items = (threadId = "t1"): Item[] => read.history(threadId, null, 100).items;
  return {
    db,
    orchestrator,
    read,
    adapter,
    codex,
    providers,
    sessions,
    scratchRoot,
    logs,
    live,
    run,
    send,
    session,
    items,
  };
}

const rejectedWith = (code: string) => (error: unknown) => error instanceof CommandRejected && error.code === code;
const short = (t: string) => (t.length > 20 ? `${t[0]}×${t.length}` : t);
const texts = (items: Item[]) =>
  items.map((i) =>
    "text" in i
      ? `${i.kind}:${i.text}`
      : i.kind === "artifact_delivery"
        ? `${i.kind}:${i.resources[0]?.artifactId ?? ""}`
        : `${i.kind}:${i.status}`,
  );
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
const waitForLive = (sessions: SessionManager, match: (message: LiveMessage) => boolean): Promise<void> =>
  new Promise<void>((resolve) => {
    const off = sessions.onLive((message) => {
      if (!match(message)) return;
      off();
      resolve();
    });
  });

describe("session manager", () => {
  test("stop drains scratch creation before teardown and refuses late requests", async () => {
    const h = await setup();
    const thread = h.read.thread("t1")!;
    let created = false;
    const creating = h.sessions.workingDirectory(thread).then(() => {
      created = true;
    });
    await h.sessions.stop();
    const createdAtStop = created;
    await creating;
    assert.ok(createdAtStop, "stop returned while mkdir was still pending");
    rmSync(h.scratchRoot, { recursive: true });
    await assert.rejects(h.sessions.workingDirectory(thread), /stopping/);
    assert.equal(existsSync(h.scratchRoot), false);
  });

  test("a queued turn released after teardown cannot recreate scratch", { timeout: 3000 }, async () => {
    const h = await setup();
    const thread = h.read.thread("t1")!;
    await h.sessions.workingDirectory(thread);
    await h.sessions.restoreGate.run(h.read.requireWorkspace(thread.workspaceId), async () => {
      h.run({ type: "thread.sendMessage", threadId: "t1", messageId: "m1", text: "hello" });
      await Promise.resolve(); // Let the queued turn reach the restore gate.
      await h.sessions.stop();
      rmSync(h.scratchRoot, { recursive: true });
    });
    await h.sessions.idle();
    assert.equal(existsSync(h.scratchRoot), false);
    assert.equal(h.adapter.sessions.length, 0);
  });

  test("a message on an idle thread opens a session, runs a turn and records the reply", async () => {
    const h = await setup();
    await h.send("m1", "hello");
    const s = h.session();
    assert.equal(s.input.resume, null);
    assert.equal(dirname(s.input.cwd), h.scratchRoot, "no project: a directory of its own under Suco's scratch root");
    assert.deepEqual(s.input.selection, TEST_MODEL);
    assert.equal(s.input.permissionMode, "ask");
    assert.deepEqual(s.turns, [{ inputId: "m1", text: "hello", origin: "user", attachments: [] }]);
    const turn = h.read.activeTurn("t1");
    assert.equal(turn?.status, "running");
    assert.equal(turn?.nativeTurnId, "fake-turn-1");
    assert.equal(h.read.nativeThreadId("t1", "claude"), s.nativeThreadId);

    s.reply("hi there");
    assert.equal(h.read.activeTurn("t1"), undefined);
    const history = h.read.history("t1", null, 10);
    assert.equal(history.turns[0]?.status, "completed");
    assert.deepEqual(texts(history.items), ["user_message:hello", "assistant_message:hi there"]);
    assert.equal(history.items[1]?.id, `${turn?.id}:fake-turn-1:reply`);
  });

  test("messages sent while a turn runs queue up and start one by one when it ends", async () => {
    const h = await setup();
    await h.send("m1");
    await h.send("m2");
    await h.send("m3");
    assert.deepEqual(
      h.read.queue("t1").map((e) => e.id),
      ["m2", "m3"],
    );
    h.session().reply("r1");
    await h.sessions.idle();
    assert.deepEqual(
      h.session().turns.map((t) => t.inputId),
      ["m1", "m2"],
    );
    assert.deepEqual(
      h.read.queue("t1").map((e) => e.id),
      ["m3"],
    );
    h.session().reply("r2");
    await h.sessions.idle();
    h.session().reply("r3");
    await h.sessions.idle();
    assert.equal(h.adapter.sessions.length, 1, "one session serves every turn");
    assert.deepEqual(texts(h.items()), [
      "user_message:m1",
      "assistant_message:r1",
      "user_message:m2",
      "assistant_message:r2",
      "user_message:m3",
      "assistant_message:r3",
    ]);
  });

  test("queued messages can be edited and removed, not once they are being sent", async () => {
    const h = await setup({ capabilities: { steer: true } });
    await h.send("m1");
    await h.send("m2");
    await h.send("m3");
    h.run({ type: "queue.edit", threadId: "t1", messageId: "m2", text: "edited" });
    h.run({ type: "queue.remove", threadId: "t1", messageId: "m3" });
    assert.deepEqual(
      h.read.queue("t1").map((e) => [e.id, e.text]),
      [["m2", "edited"]],
    );
    assert.throws(
      () => h.run({ type: "queue.remove", threadId: "t1", messageId: "m3" }),
      rejectedWith("message_not_found"),
    );
    assert.throws(
      () => h.run({ type: "thread.sendMessage", threadId: "t1", messageId: "m1", text: "x" }),
      rejectedWith("message_exists"),
    );
  });

  test("stop interrupts the turn and pauses the queue until the user resumes it", async () => {
    const h = await setup();
    await h.send("m1");
    await h.send("m2");
    h.run({ type: "turn.interrupt", threadId: "t1", turnId: h.read.activeTurn("t1")!.id });
    await h.sessions.idle();
    assert.equal(h.session().interrupts, 1);
    const [turn] = h.read.history("t1", null, 10).turns;
    assert.equal(turn?.status, "interrupted");
    assert.notEqual(turn?.interruptRequestedAt, null);
    assert.equal(h.read.activeTurn("t1"), undefined, "the paused message did not start");
    assert.notEqual(h.read.queue("t1")[0]?.pausedAt, null);

    // A new message still runs; the paused one keeps waiting.
    await h.send("m3");
    assert.deepEqual(
      h.session().turns.map((t) => t.inputId),
      ["m1", "m3"],
    );
    h.session().reply("r3");
    await h.sessions.idle();
    assert.equal(h.read.activeTurn("t1"), undefined);

    h.run({ type: "queue.resume", threadId: "t1" });
    await h.sessions.idle();
    assert.deepEqual(
      h.session().turns.map((t) => t.inputId),
      ["m1", "m3", "m2"],
    );
    assert.deepEqual(h.read.queue("t1"), []);
  });

  test("stop while the session is still opening ends the turn without starting it", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const h = await setup({ beforeOpen: () => gate });
    h.run({ type: "thread.sendMessage", threadId: "t1", messageId: "m1", text: "x" });
    await new Promise((resolve) => setImmediate(resolve));
    h.run({ type: "turn.interrupt", threadId: "t1", turnId: h.read.activeTurn("t1")!.id });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(h.read.history("t1", null, 10).turns[0]?.status, "interrupted", "ended before the session opened");
    release();
    await h.sessions.idle();
    assert.deepEqual(h.session().turns, [], "never started");
  });

  test("a stop the provider never confirms is forced: the session is stopped by force and dropped", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const h = await setup({ interruptEndsTurn: false, interruptTimeoutMs: 20 });
    await h.send("m1");
    h.run({ type: "turn.interrupt", threadId: "t1", turnId: h.read.activeTurn("t1")!.id });
    await h.sessions.idle();
    assert.equal(h.read.activeTurn("t1")?.status, "running");
    t.mock.timers.tick(20);
    await h.sessions.idle();
    const [turn] = h.read.history("t1", null, 10).turns;
    assert.equal(turn?.status, "interrupted");
    assert.equal(turn?.error, FORCE_STOPPED);
    assert.equal(h.session().forceStops, 1);
    assert.equal(h.session().closed, true);
    assert.equal(h.adapter.restarts, 0, "its own process: no restart");
    // The provider's late completion is ignored: the session was replaced.
    h.session().emit({ type: "turn.completed", turnId: "fake-turn-1", status: "completed", error: null, usage: null });
    assert.equal(h.read.history("t1", null, 10).turns[0]?.status, "interrupted");
  });

  test("a message sent to steer joins the running turn at once; a slash command still waits", async () => {
    const h = await setup();
    await h.send("m1");
    h.run({ type: "thread.sendMessage", threadId: "t1", messageId: "m2", text: "also do this", steer: true });
    h.run({ type: "thread.sendMessage", threadId: "t1", messageId: "m3", text: "/compact", steer: true });
    await h.sessions.idle();
    assert.deepEqual(
      h.session().steers.map((t) => t.inputId),
      ["m2"],
    );
    assert.deepEqual(
      h.read.queue("t1").map((e) => [e.id, e.steering]),
      [["m3", false]],
    );
  });

  test("undoing a clear brings the held messages back where they were, still held", async () => {
    const h = await setup();
    await h.send("m1");
    await h.send("m2");
    await h.send("m3");
    h.run({ type: "turn.interrupt", threadId: "t1", turnId: h.read.activeTurn("t1")!.id });
    await h.sessions.idle();
    const held = h.read.queue("t1");
    const pauseReasons = held.map((e) => e.pauseReason);
    for (const e of held) h.run({ type: "queue.remove", threadId: "t1", messageId: e.id });
    const restore = held.map((e) => ({
      messageId: e.id,
      text: e.text,
      resources: e.resources,
      references: e.references,
      position: e.position,
      pauseReason: e.pauseReason,
    }));
    h.run({ type: "queue.restore", threadId: "t1", entries: restore });
    await h.sessions.idle();
    assert.equal(h.read.activeTurn("t1"), undefined, "the idle thread did not start them");
    assert.deepEqual(
      h.read.queue("t1").map((e) => [e.id, e.position, e.pauseReason, e.pausedAt !== null]),
      held.map((e, i) => [e.id, e.position, pauseReasons[i], true]),
    );
    // Sent twice (a second undo): what is back already stays as it is.
    h.run({ type: "queue.restore", threadId: "t1", entries: restore });
    assert.equal(h.read.queue("t1").length, 2);
  });

  test("an undone withdraw comes back to its place; on an idle thread it runs", async () => {
    const h = await setup();
    await h.send("m1");
    await h.send("m2");
    await h.send("m3");
    const [m2] = h.read.queue("t1");
    h.run({ type: "queue.remove", threadId: "t1", messageId: "m2" });
    const back = {
      messageId: "m2",
      text: m2!.text,
      resources: m2!.resources,
      references: m2!.references,
      position: m2!.position,
      pauseReason: null,
    };
    h.run({ type: "queue.restore", threadId: "t1", entries: [back] });
    assert.deepEqual(
      h.read.queue("t1").map((e) => e.id),
      ["m2", "m3"],
      "before the one queued after it",
    );
    // An undo sent in several commands that decided on the end goes there, its place free or not.
    h.run({ type: "queue.remove", threadId: "t1", messageId: "m2" });
    h.run({ type: "queue.restore", threadId: "t1", entries: [back], atEnd: true });
    assert.deepEqual(
      h.read.queue("t1").map((e) => e.id),
      ["m3", "m2"],
    );
    h.run({ type: "queue.remove", threadId: "t1", messageId: "m2" });
    h.run({ type: "queue.restore", threadId: "t1", entries: [back] });
    // Its place taken meanwhile: it goes after the others.
    h.run({ type: "queue.remove", threadId: "t1", messageId: "m3" });
    h.run({ type: "queue.remove", threadId: "t1", messageId: "m2" });
    await h.send("m4");
    const m4 = h.read.queue("t1")[0]!;
    h.run({ type: "queue.restore", threadId: "t1", entries: [{ ...back, position: m4.position }] });
    assert.deepEqual(
      h.read.queue("t1").map((e) => e.id),
      ["m4", "m2"],
    );
    // Idle: the first that may run starts.
    h.session().reply("r1");
    await h.sessions.idle();
    h.run({ type: "queue.remove", threadId: "t1", messageId: "m2" });
    h.session().reply("r4");
    await h.sessions.idle();
    assert.equal(h.read.activeTurn("t1"), undefined);
    h.run({ type: "queue.restore", threadId: "t1", entries: [back] });
    await h.sessions.idle();
    assert.deepEqual(
      h.session().turns.map((t) => t.inputId),
      ["m1", "m4", "m2"],
    );
  });

  test("a message sent to steer an idle thread starts a turn", async () => {
    const h = await setup();
    h.run({ type: "thread.sendMessage", threadId: "t1", messageId: "m1", text: "go", steer: true });
    await h.sessions.idle();
    assert.equal(h.read.activeTurn("t1")?.status, "running");
    assert.deepEqual(h.read.queue("t1"), []);
  });

  test("send now steers the running turn; the message joins it", async () => {
    const h = await setup();
    await h.send("m1");
    await h.send("m2");
    h.run({ type: "queue.sendNow", threadId: "t1", messageId: "m2" });
    await h.sessions.idle();
    assert.deepEqual(
      h.session().steers.map((t) => t.inputId),
      ["m2"],
    );
    assert.deepEqual(h.read.queue("t1"), []);
    const turnId = h.read.activeTurn("t1")?.id;
    assert.deepEqual(
      h.items().map((i) => [i.id, i.turnId, i.kind === "user_message" && i.steered === true]),
      [
        ["m1", turnId, false],
        ["m2", turnId, true],
      ],
      "the steered message says so; the one that opened the turn does not",
    );
  });

  test("resources go with the message, queued or not, and a message needs text or one", async () => {
    const h = await setup();
    const { resources } = h.orchestrator;
    const image = await resources.save("shot.png", "image/png", Buffer.from("89504e47", "hex"));
    const file = await resources.save("notes.md", "text/markdown", Buffer.from("note"));
    h.run({ type: "thread.sendMessage", threadId: "t1", messageId: "m1", text: "", resources: [image] });
    await h.sessions.idle();
    h.run({ type: "thread.sendMessage", threadId: "t1", messageId: "m2", text: "see", resources: [file] });
    assert.deepEqual(h.read.queue("t1")[0]?.resources, [file]);
    assert.throws(
      () => h.run({ type: "thread.sendMessage", threadId: "t1", messageId: "m3", text: "  " }),
      rejectedWith("empty_message"),
    );
    h.session().end("completed");
    await h.sessions.idle();
    assert.deepEqual(
      h.session().turns.map((t) => [t.text, t.attachments]),
      [
        ["", [{ kind: "image", name: "shot.png", mime: "image/png", ...resources.materialize(image) }]],
        ["see", [{ kind: "file", name: "notes.md", mime: "text/markdown", ...resources.materialize(file) }]],
      ],
    );
    const first = h.items().find((i) => i.id === "m1");
    assert.ok(first?.kind === "user_message");
    assert.deepEqual(first.resources, [image]);
  });

  test("a message may only carry resources the Host keeps", async () => {
    const h = await setup();
    const { resources } = h.orchestrator;
    const rpc = createRpcHandlers(h.orchestrator, h.providers, h.sessions);
    const kept = await resources.save("a.txt", "text/plain", new TextEncoder().encode("a"));
    const send = (messageId: string, attachment: typeof kept) =>
      rpc["orchestration.dispatch"]({
        commandId: `send-${messageId}`,
        command: { type: "thread.sendMessage", threadId: "t1", messageId, text: "x", resources: [attachment] },
      });
    await assert.rejects(send("m1", { ...kept, name: "../../etc/passwd" }), rejectedWith("resource_invalid"));
    await send("m2", kept);
    await h.sessions.idle();
    assert.equal(h.read.item("m2")?.kind, "user_message");
    await assert.rejects(rpc["resources.import"]({ path: "relative.txt" }), /absolute/);
  });

  test("/clear waits while a send-now is unconfirmed: it may still join the old conversation", async () => {
    const h = await setup();
    await h.send("m1");
    const s = h.session();
    s.steerTurn = async (input) => {
      s.steers.push(input); // accepted, never confirmed
    };
    await h.send("m2");
    h.run({ type: "queue.sendNow", threadId: "t1", messageId: "m2" });
    await h.sessions.idle();
    s.end("completed");
    await h.sessions.idle();
    assert.throws(() => h.run({ type: "thread.clearContext", threadId: "t1" }), rejectedWith("thread_busy"));
  });

  test("/clear starts a new provider conversation for the next turn, after a divider", async () => {
    const h = await setup();
    await h.send("m1");
    assert.throws(() => h.run({ type: "thread.clearContext", threadId: "t1" }), rejectedWith("thread_busy"));
    h.session().reply("done");
    await h.sessions.idle();
    const before = h.session(0).nativeThreadId;
    h.run({ type: "thread.clearContext", threadId: "t1" });
    await h.sessions.idle();
    assert.equal(h.read.thread("t1")?.contextClearPending, true);
    assert.equal(h.read.nativeThreadId("t1", "claude"), undefined);
    await h.send("m2");
    const fresh = h.session(1);
    assert.equal(fresh.input.resume, null, "not the old conversation");
    assert.notEqual(fresh.nativeThreadId, before);
    assert.equal(h.read.latestTurn("t1")?.freshContext, true);
    assert.equal(h.read.thread("t1")?.contextClearPending, false);
  });

  test("a reply streaming when a steer is confirmed splits around the steered message", async () => {
    const h = await setup();
    await h.send("m1");
    const turnId = h.session().turnId!;
    h.session().emit({ type: "message.delta", turnId, itemId: "r1", text: "Working on" });
    await h.send("m2");
    h.run({ type: "queue.sendNow", threadId: "t1", messageId: "m2" });
    await h.sessions.idle();
    assert.deepEqual(texts(h.items()), ["user_message:m1", "assistant_message:Working on", "user_message:m2"]);
    h.session().emit({ type: "message.delta", turnId, itemId: "r1", text: " it" });
    await h.send("m3");
    h.run({ type: "queue.sendNow", threadId: "t1", messageId: "m3" });
    await h.sessions.idle();
    h.session().emit({ type: "message.delta", turnId, itemId: "r1", text: " now." });
    h.session().emit({ type: "message.completed", turnId, itemId: "r1", text: "Working on it now." });
    await h.sessions.idle();
    assert.deepEqual(texts(h.items()), [
      "user_message:m1",
      "assistant_message:Working on",
      "user_message:m2",
      "assistant_message: it",
      "user_message:m3",
      "assistant_message: now.",
    ]);
  });

  test("each part of a split reply keeps what streamed into it", async () => {
    const h = await setup();
    await h.send("m1");
    const turnId = h.session().turnId!;
    const steer = async (id: string) => {
      await h.send(id);
      h.run({ type: "queue.sendNow", threadId: "t1", messageId: id });
      await h.sessions.idle();
    };
    // Reasoning summary parts stream back to back but complete joined by a line break (Codex).
    h.session().emit({ type: "reasoning.delta", turnId, itemId: "s1", text: "甲" });
    h.session().emit({ type: "reasoning.delta", turnId, itemId: "s1", text: "乙" });
    // A long reply: its parts are each within the item limit, the whole is not.
    h.session().emit({ type: "message.delta", turnId, itemId: "r1", text: "A".repeat(600_000) });
    await steer("m2");
    h.session().emit({ type: "reasoning.delta", turnId, itemId: "s1", text: "丙" });
    h.session().emit({ type: "reasoning.completed", turnId, itemId: "s1", text: "甲\n乙丙" });
    h.session().emit({ type: "message.delta", turnId, itemId: "r1", text: "B".repeat(600_000) });
    h.session().emit({
      type: "message.completed",
      turnId,
      itemId: "r1",
      text: "A".repeat(600_000) + "B".repeat(600_000),
    });
    // A provider item whose id looks like a part's.
    h.session().emit({ type: "message.delta", turnId, itemId: "r1#2", text: "other" });
    h.session().emit({ type: "message.completed", turnId, itemId: "r1#2", text: "other" });
    // A completion delivered again changes nothing.
    h.session().emit({
      type: "message.completed",
      turnId,
      itemId: "r1",
      text: "A".repeat(600_000) + "B".repeat(600_000),
    });
    await h.sessions.idle();
    assert.deepEqual(
      texts(h.items()).map((t) => {
        const [kind, ...rest] = t.split(":");
        return `${kind}:${short(rest.join(":"))}`;
      }),
      [
        "user_message:m1",
        "reasoning:甲乙",
        "assistant_message:A×600000",
        "user_message:m2",
        "reasoning:丙",
        "assistant_message:B×600000",
        "assistant_message:other",
      ],
    );
  });

  test("steer-split assistant messages preserve phase on every segment, even when the tail segment is empty", async () => {
    const h = await setup();
    await h.send("m1");
    const turnId = h.session().turnId!;
    const steer = async (id: string) => {
      await h.send(id);
      h.run({ type: "queue.sendNow", threadId: "t1", messageId: id });
      await h.sessions.idle();
    };
    // Case 1: split with non-empty tail segment, completes with phase "final".
    h.session().emit({ type: "message.delta", turnId, itemId: "r1", text: "Part A" });
    await steer("m2");
    h.session().emit({ type: "message.delta", turnId, itemId: "r1", text: " Part B" });
    h.session().emit({ type: "message.completed", turnId, itemId: "r1", text: "Part A Part B", phase: "final" });

    // Case 2: split right before completion so tail segment is empty, completes with phase "commentary".
    h.session().emit({ type: "message.delta", turnId, itemId: "r2", text: "Step 1" });
    await steer("m3");
    h.session().emit({ type: "message.completed", turnId, itemId: "r2", text: "Step 1", phase: "commentary" });
    await h.sessions.idle();

    const replies = h
      .items()
      .filter((i): i is Extract<typeof i, { kind: "assistant_message" }> => i.kind === "assistant_message");
    assert.deepEqual(
      replies.map((r) => [r.text, r.phase]),
      [
        ["Part A", "final"],
        [" Part B", "final"],
        ["Step 1", "commentary"],
      ],
    );
  });

  test("R2-M1: message.completed forwards structured blocks on direct, blocks-only, and steer-split completion paths", async () => {
    const h = await setup();
    await h.send("m1");
    const turnId = h.session().turnId!;
    const steer = async (id: string) => {
      h.run({ type: "thread.sendMessage", threadId: "t1", messageId: id, text: id, steer: true });
      await h.sessions.idle();
      h.session().emit({ type: "input.steered", turnId, inputId: id });
      await h.sessions.idle();
    };

    const uiBlock = {
      type: "suco.ui",
      version: 1,
      payload: { root: { type: "text", content: "Widget" } },
      fallbackText: "Widget fallback",
    };
    const unknownBlock = {
      type: "vendor.future_card",
      version: 3,
      payload: { opaque: true },
      fallbackText: "Future card fallback",
    };

    // 1. Direct message.completed with text + blocks (including unknown block type and lone surrogate sanitization).
    h.session().emit({
      type: "message.completed",
      turnId,
      itemId: "b-direct",
      text: "Summary",
      blocks: [uiBlock, { ...unknownBlock, fallbackText: "Bad \uD800 fallback" }],
    });

    // 2. Blocks-only message (text === "" and blocks.length > 0, no prior delta) must not be dropped.
    h.session().emit({
      type: "message.completed",
      turnId,
      itemId: "b-only",
      text: "",
      blocks: [unknownBlock],
    });

    // 3. Steer-split message completing with empty post-steer text and blocks must record the tail segment with blocks.
    h.session().emit({ type: "message.delta", turnId, itemId: "b-steer", text: "Before steer" });
    await steer("m2");
    h.session().emit({
      type: "message.completed",
      turnId,
      itemId: "b-steer",
      text: "Before steer",
      phase: "final",
      blocks: [uiBlock],
    });
    await h.sessions.idle();

    const replies = h
      .items()
      .filter((i): i is Extract<typeof i, { kind: "assistant_message" }> => i.kind === "assistant_message");
    assert.deepEqual(
      replies.map((r) => ({ text: r.text, phase: r.phase, blocks: r.blocks })),
      [
        {
          text: "Summary",
          phase: undefined,
          blocks: [uiBlock, { ...unknownBlock, fallbackText: "Bad \uFFFD fallback" }],
        },
        {
          text: "",
          phase: undefined,
          blocks: [unknownBlock],
        },
        {
          text: "Before steer",
          phase: "final",
          blocks: undefined,
        },
        {
          text: "",
          phase: "final",
          blocks: [uiBlock],
        },
      ],
    );

    // 4. R3-S1 + R4-M1 + R4-S1: deeply nested (6,000 levels) or circular payloads drop safely without RangeError,
    //    `__proto__` own keys stay intact as own properties (never stripped or mutating prototype), and 64 KiB
    //    boundary arrays (32,767 zeros) pass while sibling valid blocks survive.
    let deep: unknown = 1;
    for (let i = 0; i < 6_000; i++) deep = [deep];
    const cyclic: unknown[] = [];
    cyclic.push(cyclic);
    const protoPayload = JSON.parse('{"__proto__":{"x":1},"ok":true}') as unknown;
    const maxLegalZeros = Array.from({ length: 32_767 }, () => 0);
    h.session().emit({
      type: "message.completed",
      turnId,
      itemId: "b-malicious",
      text: "Safe sibling",
      blocks: [
        { type: "vendor.deep", version: 1, payload: deep, fallbackText: "too deep" },
        { type: "vendor.cycle", version: 1, payload: cyclic, fallbackText: "cyclic" },
        { type: "vendor.proto", version: 1, payload: protoPayload, fallbackText: "proto preserved" },
        { type: "vendor.max64k", version: 1, payload: maxLegalZeros, fallbackText: "64k legal" },
        uiBlock,
      ],
    });
    await h.sessions.idle();
    const safeReply = h
      .items()
      .find(
        (i): i is Extract<typeof i, { kind: "assistant_message" }> =>
          i.kind === "assistant_message" && i.text === "Safe sibling",
      );
    assert.ok(safeReply?.blocks);
    assert.equal(safeReply.blocks.length, 3);
    assert.equal(safeReply.blocks[0]?.type, "vendor.proto");
    assert.equal(Object.hasOwn(safeReply.blocks[0]?.payload as object, "__proto__"), true);
    assert.equal(Object.getPrototypeOf(safeReply.blocks[0]?.payload), Object.prototype);
    assert.equal(safeReply.blocks[1]?.type, "vendor.max64k");
    assert.equal((safeReply.blocks[1]!.payload as number[]).length, 32_767);
    assert.deepEqual(safeReply.blocks[2], uiBlock);
  });

  test("streaming message.delta phase propagates to live.delta, liveState snapshot, and empty placeholder item", async () => {
    const h = await setup();
    await h.send("m1");
    const turnId = h.session().turnId!;
    h.session().emit({ type: "message.delta", turnId, itemId: "c1", text: "先看", phase: "commentary" });
    h.session().emit({ type: "message.delta", turnId, itemId: "c1", text: "配置。" });

    const deltas = h.live.filter((m) => m.type === "live.delta" && m.delta.kind === "assistant_message");
    assert.equal(deltas.length, 2);
    assert.equal(deltas[0]!.type === "live.delta" && deltas[0]!.delta.phase, "commentary");
    assert.equal(deltas[1]!.type === "live.delta" && deltas[1]!.delta.phase, "commentary");

    const liveSnap = h.sessions.liveState().items.find((i) => i.kind === "assistant_message");
    assert.equal(liveSnap?.phase, "commentary");
    assert.equal(liveSnap?.text, "先看配置。");

    const placeholder = h.items().find((i) => i.kind === "assistant_message");
    assert.ok(placeholder?.kind === "assistant_message" && placeholder.phase === "commentary");
  });

  test("command tool persistence preserves valid read-only actions and omits mixed unknown actions", async () => {
    const h = await setup();
    await h.send("m1");
    const turnId = h.session().turnId!;
    const readOnly = [{ type: "read" as const, name: "a.ts", path: "src/a.ts" }];
    const mixed = [...readOnly, { type: "unknown" as const, command: "rm -rf /tmp/x" }];
    h.session().emit({
      type: "tool.completed",
      turnId,
      itemId: "t-ok",
      tool: { kind: "command", command: "cat src/a.ts", cwd: null, actions: readOnly },
      status: "completed",
      output: null,
    });
    h.session().emit({
      type: "tool.completed",
      turnId,
      itemId: "t-mixed",
      tool: { kind: "command", command: "cat src/a.ts && rm -rf /tmp/x", cwd: null, actions: mixed },
      status: "completed",
      output: null,
    });
    await h.sessions.idle();

    const tools = h
      .items()
      .filter((i): i is Extract<typeof i, { kind: "tool_call" }> => i.kind === "tool_call")
      .map((i) => i.tool);
    assert.ok(tools[0]?.kind === "command");
    assert.deepEqual(tools[0].actions, readOnly);
    assert.ok(tools[1]?.kind === "command");
    assert.equal("actions" in tools[1], false);
  });

  test("a part that kept only its end says so, and parts of different items stay apart", async () => {
    const h = await setup();
    await h.send("m1");
    const turnId = h.session().turnId!;
    // A long provider id and one shaped like a digest: their parts must not share an item.
    const ids = ["a".repeat(120), "0123456789abcdef0123456789abcdef"];
    for (const id of ids) h.session().emit({ type: "message.delta", turnId, itemId: id, text: "before" });
    await h.send("m2");
    h.run({ type: "queue.sendNow", threadId: "t1", messageId: "m2" });
    await h.sessions.idle();
    // Place a surrogate pair across the `TRUNCATED_START.length` (13) cut point in the 1M-unit tail.
    const cutPrefixLen = "[truncated]…\n".length - 1;
    h.session().emit({
      type: "message.delta",
      turnId,
      itemId: ids[0]!,
      text: `START${"A".repeat(cutPrefixLen)}🚀${"X".repeat(ITEM_TEXT_MAX_LENGTH - cutPrefixLen - 2)}`,
    });
    h.session().emit({ type: "message.delta", turnId, itemId: ids[1]!, text: "after" });
    for (const id of ids) h.session().emit({ type: "message.completed", turnId, itemId: id, text: "ignored" });
    await h.sessions.idle();
    const replies = h.items().flatMap((i) => (i.kind === "assistant_message" ? [i.text] : []));
    assert.equal(replies.length, 4);
    assert.deepEqual(replies.slice(0, 2), ["before", "before"]);
    assert.ok(replies[2]!.startsWith("[truncated]…\nX") && !replies[2]!.includes("START"));
    assert.ok(replies[2]!.length <= ITEM_TEXT_MAX_LENGTH);
    assert.equal(isWellFormedText(replies[2]!), true);
    assert.equal(replies[3], "after");
  });

  test("a reply that ends right after a steer adds nothing after the steered message", async () => {
    const h = await setup();
    await h.send("m1");
    const turnId = h.session().turnId!;
    h.session().emit({ type: "message.delta", turnId, itemId: "r1", text: "Done." });
    await h.send("m2");
    h.run({ type: "queue.sendNow", threadId: "t1", messageId: "m2" });
    await h.sessions.idle();
    h.session().emit({ type: "message.completed", turnId, itemId: "r1", text: "Done." });
    await h.sessions.idle();
    assert.deepEqual(texts(h.items()), ["user_message:m1", "assistant_message:Done.", "user_message:m2"]);
  });

  test("force stop does not touch a turn started after the one the user chose", async () => {
    const h = await setup({ interruptEndsTurn: false, interruptHangs: true, interruptTimeoutMs: 60_000 });
    const rpc = createRpcHandlers(h.orchestrator, h.providers, h.sessions);
    await h.send("m1");
    const first = h.read.activeTurn("t1")!.id;
    h.session().end("completed");
    await h.sessions.idle();
    await h.send("m2");
    assert.notEqual(h.read.activeTurn("t1")?.id, first);
    assert.deepEqual(
      await rpc["turn.forceStop"]({
        commandId: randomUUID(),
        threadId: "t1",
        turnId: first,
        restartInterrupting: null,
      }),
      {
        outcome: "stopped",
      },
    );
    assert.ok(h.read.activeTurn("t1"), "the later turn keeps running");
    assert.equal(h.session(0).forceStops, 0);
  });

  test("send now falls back to the front of the queue when the provider cannot steer", async () => {
    const h = await setup({ capabilities: { steer: false } });
    await h.send("m1");
    await h.send("m2");
    await h.send("m3");
    h.run({ type: "queue.sendNow", threadId: "t1", messageId: "m3" });
    await h.sessions.idle();
    assert.deepEqual(
      h.read.queue("t1").map((e) => [e.id, e.steering]),
      [
        ["m3", false],
        ["m2", false],
      ],
    );
    h.session().reply("r1");
    await h.sessions.idle();
    assert.deepEqual(
      h.session().turns.map((t) => t.inputId),
      ["m1", "m3"],
    );
  });

  test("a steer the provider runs as its own turn after the previous one ended is adopted as a new turn", async () => {
    const h = await setup();
    await h.send("m1");
    await h.send("m2");
    await h.send("later");
    const s = h.session();
    // Accepted, but the provider only gets to it after the turn ends (Claude's steer race).
    s.steerTurn = async (input) => {
      s.steers.push(input);
    };
    h.run({ type: "queue.sendNow", threadId: "t1", messageId: "m2" });
    await h.sessions.idle();
    s.end("completed");
    await h.sessions.idle();
    assert.equal(
      h.read.activeTurn("t1"),
      undefined,
      "neither the steering message nor the one behind it starts while the steer is unresolved",
    );
    s.emit({ type: "turn.started", turnId: "native-late", inputIds: ["m2"] });
    const adopted = h.read.activeTurn("t1");
    assert.equal(adopted?.status, "running");
    assert.equal(adopted?.nativeTurnId, "native-late");
    assert.deepEqual(
      h.read.queue("t1").map((e) => e.id),
      ["later"],
    );
    s.emit({ type: "message.completed", turnId: "native-late", itemId: "late", text: "done" });
    s.emit({ type: "turn.completed", turnId: "native-late", status: "completed", error: null, usage: null });
    await h.sessions.idle();
    assert.deepEqual(texts(h.items()).slice(0, 3), ["user_message:m1", "user_message:m2", "assistant_message:done"]);
    assert.deepEqual(
      s.turns.map((t) => t.inputId),
      ["m1", "later"],
      "then the queue goes on",
    );
  });

  test("a steer whose fate is unknown pauses instead of blocking the queue or being sent twice", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const h = await setup({ steerSettleMs: 10 });
    await h.send("m1");
    await h.send("m2");
    await h.send("m3");
    const s = h.session();
    s.steerTurn = async (input) => {
      s.steers.push(input);
    };
    h.run({ type: "queue.sendNow", threadId: "t1", messageId: "m2" });
    await h.sessions.idle();
    s.end("completed");
    t.mock.timers.tick(10);
    await h.sessions.idle();
    const m2 = h.read.queueEntry("m2");
    assert.equal(m2?.steering, false);
    assert.equal(m2?.pauseReason, "steer_uncertain");
    assert.deepEqual(
      s.turns.map((turn) => turn.inputId),
      ["m1", "m3"],
      "the rest of the queue goes on; the uncertain one waits",
    );

    // The session dies before confirming another steer: same outcome, no stuck "sending" message.
    h.run({ type: "queue.sendNow", threadId: "t1", messageId: "m2" });
    await h.sessions.idle();
    s.emit({ type: "session.failed", message: "gone" });
    const again = h.read.queueEntry("m2");
    assert.equal(again?.steering, false);
    assert.equal(again?.pauseReason, "steer_uncertain");
    h.run({ type: "queue.remove", threadId: "t1", messageId: "m2" });
    assert.equal(h.read.queueEntry("m2"), undefined, "the user can delete it");
  });

  test("a permission change that cannot be applied blocks the next turn and stops a running one", async () => {
    const h = await setup({ rejectModes: ["plan"] });
    await h.send("m1");
    h.session().reply("r1");
    h.run({ type: "thread.setPermissionMode", threadId: "t1", permissionMode: "plan" });
    await h.send("m2");
    const [, turn] = h.read.history("t1", null, 10).turns;
    assert.equal(turn?.status, "failed");
    assert.match(turn?.error ?? "", /could not apply permission mode plan: fake: plan refused/);
    assert.deepEqual(
      h.session().turns.map((t) => t.inputId),
      ["m1"],
      "never delivered under the looser mode",
    );

    h.run({ type: "thread.setPermissionMode", threadId: "t1", permissionMode: "ask" });
    await h.send("m3");
    assert.equal(h.read.activeTurn("t1")?.status, "running");
    h.run({ type: "thread.setPermissionMode", threadId: "t1", permissionMode: "plan" });
    await h.sessions.idle();
    assert.equal(h.read.activeTurn("t1"), undefined, "the running turn was stopped");
    assert.equal(h.session().interrupts, 1);
  });

  test("stop while the model is being reconfigured keeps the message from reaching the provider", async () => {
    let release!: () => void;
    const h = await setup({ beforeSetModel: () => new Promise<void>((resolve) => (release = resolve)) });
    await h.send("m1");
    h.session().reply("r1");
    h.run({ type: "thread.setModel", threadId: "t1", model: { ...TEST_MODEL, model: "other" } });
    h.run({ type: "thread.sendMessage", threadId: "t1", messageId: "m2", text: "x" });
    await new Promise((resolve) => setImmediate(resolve));
    h.run({ type: "turn.interrupt", threadId: "t1", turnId: h.read.activeTurn("t1")!.id });
    release();
    await h.sessions.idle();
    assert.equal(h.read.history("t1", null, 10).turns[1]?.status, "interrupted");
    assert.deepEqual(
      h.session().turns.map((t) => t.inputId),
      ["m1"],
    );
  });

  test("an unconfirmed stop times out from the stop itself; the next message gets a fresh session", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const h = await setup({ interruptEndsTurn: false, interruptHangs: true, interruptTimeoutMs: 20 });
    await h.send("m1");
    h.run({ type: "turn.interrupt", threadId: "t1", turnId: h.read.activeTurn("t1")!.id });
    await h.send("m2");
    t.mock.timers.tick(20);
    await h.sessions.idle();
    const [first] = h.read.history("t1", null, 10).turns;
    assert.equal(first?.error, FORCE_STOPPED);
    assert.equal(h.adapter.sessions.length, 2, "the stuck session was replaced");
    assert.deepEqual(
      h.session(1).turns.map((turn) => turn.inputId),
      ["m2"],
    );
    assert.equal(h.read.activeTurn("t1")?.status, "running");
    // Late events of the abandoned native turn do not land in the new one.
    h.session(1).emit({ type: "message.completed", turnId: "fake-turn-1", itemId: "ghost", text: "late" });
    assert.ok(!texts(h.items()).includes("assistant_message:late"));
  });

  test("a session opened for a turn that was stopped meanwhile still closes when idle", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const openEntered = deferred();
    const openGate = deferred();
    const h = await setup({
      beforeOpen: async () => {
        openEntered.resolve();
        await openGate.promise;
      },
      idleCloseMs: 10,
    });
    h.run({ type: "thread.sendMessage", threadId: "t1", messageId: "m1", text: "x" });
    await openEntered.promise;
    h.run({ type: "turn.interrupt", threadId: "t1", turnId: h.read.activeTurn("t1")!.id });
    openGate.resolve();
    await h.sessions.idle();
    t.mock.timers.tick(10);
    await h.sessions.idle();
    assert.equal(h.session().closed, true);
  });

  test("threads without a project get a directory of their own, whatever their id", async () => {
    const h = await setup();
    h.run({ type: "thread.create", threadId: "../escape", projectId: null, title: "", ...THREAD_DEFAULTS });
    await h.send("m1", "x", "../escape");
    assert.equal(dirname(h.session().input.cwd), h.scratchRoot);
  });

  test("MCP sign-in goes through the thread's session and its end is pushed live", async () => {
    const h = await setup();
    const start = await h.sessions.mcpLogin("t1", "linear");
    assert.deepEqual(start, { authorizationUrl: "https://auth.example/linear", callbackExpected: true });
    await h.sessions.mcpSubmitCallback("t1", "linear", "http://localhost/cb?code=1");
    assert.deepEqual(h.session().callbacks, [{ server: "linear", callbackUrl: "http://localhost/cb?code=1" }]);
    assert.deepEqual(
      h.live.filter((m) => m.type === "live.mcpLogin").map((m) => m.type === "live.mcpLogin" && m.result),
      [{ threadId: "t1", server: "linear", success: true, error: null }],
    );
  });

  test("a stricter mode chosen while the model is being set applies before the message goes", async () => {
    let release!: () => void;
    const h = await setup({ beforeSetModel: () => new Promise<void>((resolve) => (release = resolve)) });
    h.run({ type: "thread.setPermissionMode", threadId: "t1", permissionMode: "full" });
    await h.send("m1");
    h.session().reply("r1");
    h.run({ type: "thread.setModel", threadId: "t1", model: { ...TEST_MODEL, model: "other" } });
    h.run({ type: "thread.sendMessage", threadId: "t1", messageId: "m2", text: "x" });
    await new Promise((resolve) => setImmediate(resolve));
    h.run({ type: "thread.setPermissionMode", threadId: "t1", permissionMode: "plan" });
    release();
    await h.sessions.idle();
    assert.deepEqual(h.session().turnModes, ["full", "plan"]);
  });

  test("a session that fails while a turn is being prepared fails that turn instead of leaving it pending", async () => {
    let release!: () => void;
    const h = await setup({ beforeSetModel: () => new Promise<void>((resolve) => (release = resolve)) });
    await h.send("m1");
    h.session().reply("r1");
    h.run({ type: "thread.setModel", threadId: "t1", model: { ...TEST_MODEL, model: "other" } });
    h.run({ type: "thread.sendMessage", threadId: "t1", messageId: "m2", text: "x" });
    await new Promise((resolve) => setImmediate(resolve));
    h.session().emit({ type: "session.failed", message: "claude exited" });
    release();
    await h.sessions.idle();
    const second = h.read.history("t1", null, 10).turns[1];
    assert.equal(second?.status, "failed");
    assert.equal(second?.error, "claude exited");
    assert.deepEqual(
      h.session().turns.map((t) => t.inputId),
      ["m1"],
    );
  });

  test("an adopted steer turn records the model of the session that runs it, not the next turn's choice", async () => {
    const h = await setup();
    await h.send("m1");
    await h.send("m2");
    const s = h.session();
    s.steerTurn = async (input) => {
      s.steers.push(input);
    };
    h.run({ type: "queue.sendNow", threadId: "t1", messageId: "m2" });
    await h.sessions.idle();
    h.run({ type: "thread.setModel", threadId: "t1", model: { ...TEST_MODEL, provider: "codex", model: "gpt" } });
    s.end("completed");
    s.emit({ type: "turn.started", turnId: "native-late", inputIds: ["m2"] });
    assert.deepEqual(h.read.activeTurn("t1")?.model, TEST_MODEL);
  });

  test("a steer confirmed after its turn ended still joins that turn and the queue goes on", async () => {
    const h = await setup({ steerSettleMs: 1000 });
    await h.send("m1");
    await h.send("m2");
    await h.send("m3");
    const s = h.session();
    s.steerTurn = async (input) => {
      s.steers.push(input);
    };
    h.run({ type: "queue.sendNow", threadId: "t1", messageId: "m2" });
    await h.sessions.idle();
    const first = h.read.activeTurn("t1")!.id;
    s.end("completed");
    s.emit({ type: "input.steered", turnId: "fake-turn-1", inputId: "m2" });
    await h.sessions.idle();
    assert.equal(h.read.item("m2")?.turnId, first, h.logs.join("\n"));
    assert.deepEqual(
      s.turns.map((t) => t.inputId),
      ["m1", "m3"],
    );
  });

  test("requests page with items, so a turn with many of them can still be read back", async () => {
    const h = await setup();
    await h.send("m1");
    for (let i = 0; i < 5; i++) void h.session().ask(`r${i}`, { kind: "plan_approval", plan: `p${i}` });
    h.session().reply("done");
    const page = h.read.history("t1", null, 3);
    assert.equal(page.items.length + page.requests.length, 3);
    assert.equal(page.hasMore, true);
    const all = h.read.history("t1", null, 100);
    assert.deepEqual(
      [...all.items.map((i) => i.ordinal), ...all.requests.map((r) => r.ordinal)].toSorted((a, b) => a - b),
      [1, 2, 3, 4, 5, 6, 7],
      "one sequence for items and requests",
    );
  });

  test("MCP calls reuse the running turn's session even when the next turn is set to another provider", async () => {
    const h = await setup();
    await h.send("m1");
    h.run({ type: "thread.setModel", threadId: "t1", model: { ...TEST_MODEL, provider: "codex", model: "gpt" } });
    assert.deepEqual(await h.sessions.mcpStatus("t1"), []);
    assert.equal(h.session().closed, false);
    assert.equal(h.read.activeTurn("t1")?.status, "running");
  });

  test("deleting a thread while its provider is being checked cancels the session that was about to open", async () => {
    const h = await setup();
    let release!: () => void;
    h.adapter.detectGate = new Promise<void>((resolve) => (release = resolve));
    void h.providers.refresh("claude");
    const login = h.sessions.mcpLogin("t1", "linear");
    await new Promise((resolve) => setImmediate(resolve));
    h.run({
      type: "thread.delete",
      threadId: "t1",
      confirmed: confirmCurrent(h.read, { type: "thread.delete", threadId: "t1" }),
    });
    release();
    await assert.rejects(login, /closed while opening|deleted/);
    assert.equal(h.adapter.sessions.length, 0);
  });

  test("a refused loosening keeps the stricter mode without retrying, and the turn still runs", async () => {
    const h = await setup({ rejectModes: ["full"] });
    await h.send("m1");
    h.session().reply("r1");
    h.run({ type: "thread.setPermissionMode", threadId: "t1", permissionMode: "full" });
    await h.sessions.idle();
    const callsAfterChange = h.session().setModeCalls;
    await h.send("m2");
    h.session().reply("r2");
    await h.send("m3");
    assert.equal(h.session().setModeCalls, callsAfterChange, "asked once, not once per turn");
    assert.deepEqual(h.session().turnModes, ["ask", "ask", "ask"], "ran under the stricter mode it already had");
  });

  test("an elicitation form too large to store whole can be declined but not accepted", async () => {
    const h = await setup();
    await h.send("m1");
    const huge = {
      type: "object",
      properties: { pick: { type: "string", enum: ["x".repeat(2_000_000)] } },
      required: ["pick"],
    };
    const answer = h.session().ask("e", {
      kind: "elicitation",
      server: "srv",
      message: "fill",
      schema: huge,
      schemaTruncated: false,
      url: null,
    });
    const [request] = h.read.pendingRequests("t1");
    assert.ok(request?.request.kind === "elicitation" && request.request.schemaTruncated);
    const respond = (action: "accept" | "decline") =>
      h.run({
        type: "request.respond",
        threadId: "t1",
        requestId: request.id,
        ...requestTarget(request),
        answer: { kind: "elicitation", action, content: null },
      });
    assert.throws(() => respond("accept"), rejectedWith("answer_invalid"));
    respond("decline");
    await h.sessions.idle();
    assert.deepEqual(await answer, { kind: "elicitation", action: "decline", content: null });
  });

  test("stored tool calls are bounded: long file lists keep a count of what was left out", async () => {
    const h = await setup();
    await h.send("m1");
    const s = h.session();
    const changes = Array.from({ length: 2000 }, (_, i) => ({ path: `/p/${i}`, change: "modify" as const }));
    s.emit({ type: "tool.started", turnId: s.turnId!, itemId: "fc", tool: { kind: "file_change", changes } });
    const item = h.items().find((i) => i.kind === "tool_call");
    assert.ok(item?.kind === "tool_call" && item.tool.kind === "file_change");
    assert.equal(item.tool.changes.length, 501);
    assert.equal(item.tool.changes.at(-1)?.path, "… 1500 more");
  });

  test("stored text is bounded by its encoded size, not only its length", async () => {
    const h = await setup();
    await h.send("m1");
    const s = h.session();
    // Control characters take 6 bytes each once JSON-encoded.
    const paths = Array.from({ length: 500 }, (_, i) => ({
      path: `${i}${"\u0001".repeat(4000)}`,
      change: "add" as const,
    }));
    s.emit({ type: "tool.started", turnId: s.turnId!, itemId: "fc", tool: { kind: "file_change", changes: paths } });
    s.reply("\u0001".repeat(900_000));
    for (const item of h.items()) assert.ok(Buffer.byteLength(JSON.stringify(item)) < 2.2 * 1024 * 1024, item.kind);
    const head = h.orchestrator.events.headSequence();
    for (const event of h.orchestrator.events.readAfter(0, head)) {
      assert.ok(Buffer.byteLength(JSON.stringify(event)) < 4 * 1024 * 1024, event.type);
    }
  });

  test("completed file_change with oversize path records omission sentinel without physical file identities", async () => {
    const h = await setup();
    await h.send("m1");
    const cwd = await h.sessions.workingDirectory(h.read.thread("t1")!);
    writeFileSync(join(cwd, "ok.txt"), "ok");
    // Decoy matching the sentinel verifies the guard skips realpathSync rather than merely catching ENOENT.
    writeFileSync(join(cwd, "… 1 more"), "decoy");
    const s = h.session();
    s.emit({
      type: "tool.completed",
      turnId: s.turnId!,
      itemId: "fc-oversize",
      tool: {
        kind: "file_change",
        changes: [
          { path: "ok.txt", change: "modify" },
          { path: "x".repeat(5000), change: "modify" },
        ],
      },
      status: "completed",
      output: null,
    });
    await h.sessions.idle();

    const item = h.items().find((i) => i.kind === "tool_call");
    assert.ok(item?.kind === "tool_call" && item.tool.kind === "file_change");
    assert.deepEqual(item.tool.changes, [
      { path: "ok.txt", change: "modify" },
      { path: "… 1 more", change: "modify" },
    ]);

    const head = h.orchestrator.events.headSequence();
    const recorded = h.orchestrator.events
      .readAfter(0, head)
      .find((e) => e.type === "item.recorded" && e.payload.item.id === item.id);
    assert.ok(recorded?.type === "item.recorded");
    assert.equal(recorded.payload.physicalKeys, undefined);
    assert.equal(recorded.payload.fileVersions, undefined);
    assert.equal(
      h.logs.some((line) => line.includes("unable to establish tool file identities")),
      false,
    );
  });

  test("a permission change superseded before it runs is never sent", async () => {
    let release!: () => void;
    const h = await setup({ beforeSetModel: () => new Promise<void>((resolve) => (release = resolve)) });
    await h.send("m1");
    h.session().reply("r1");
    h.run({ type: "thread.setModel", threadId: "t1", model: { ...TEST_MODEL, model: "other" } });
    h.run({ type: "thread.sendMessage", threadId: "t1", messageId: "m2", text: "x" });
    await new Promise((resolve) => setImmediate(resolve));
    h.run({ type: "thread.setPermissionMode", threadId: "t1", permissionMode: "full" });
    h.run({ type: "thread.setPermissionMode", threadId: "t1", permissionMode: "plan" });
    release();
    await h.sessions.idle();
    assert.ok(!h.session().modesSet.includes("full"), `sent: ${h.session().modesSet.join(", ")}`);
    assert.deepEqual(h.session().turnModes, ["ask", "plan"]);
  });

  test("new subscribers recover an entire live reply even after more than 64 KiB of missed deltas", async () => {
    const h = await setup();
    await h.send("m1");
    const turnId = h.session().turnId!;
    const emit = (text: string) => h.session().emit({ type: "message.delta", turnId, itemId: "c1", text });
    const snapshot = () => LiveItem.parse(h.sessions.liveState().items[0]);
    const prefix = "x".repeat(10_000);
    emit(prefix);
    const before = snapshot();
    const delta = "x".repeat(70_000) + "结束🎬";
    emit(delta);
    const after = snapshot();
    assert.equal(before.text, prefix);
    assert.equal(after.truncated, false);
    assert.equal(after.text, prefix + delta);
    emit("y".repeat(ITEM_TEXT_MAX_LENGTH));
    const limited = snapshot();
    assert.ok(limited.truncated);
    assert.equal(limited.text, "y".repeat(ITEM_TEXT_MAX_LENGTH));
  });

  test("send now on an idle thread starts the message; slash commands are never steered", async () => {
    const h = await setup();
    await h.send("m1");
    await h.send("m2");
    h.run({ type: "turn.interrupt", threadId: "t1", turnId: h.read.activeTurn("t1")!.id });
    await h.sessions.idle();
    h.run({ type: "queue.sendNow", threadId: "t1", messageId: "m2" });
    await h.sessions.idle();
    assert.deepEqual(
      h.session().turns.map((t) => t.inputId),
      ["m1", "m2"],
    );
    await h.send("cmd", "/compact");
    assert.throws(
      () => h.run({ type: "queue.sendNow", threadId: "t1", messageId: "cmd" }),
      rejectedWith("steer_unsupported"),
    );
  });

  test("approvals: the answer reaches the provider; a mismatched answer is refused", async () => {
    let answer: Promise<unknown> | undefined;
    const request: RuntimeRequest = {
      kind: "tool_approval",
      tool: {
        kind: "command",
        command: "rm -rf build",
        cwd: null,
        actions: [{ type: "unknown", command: "rm -rf build" }],
      },
      reason: null,
      allowForSession: false,
    };
    const h = await setup({
      onTurn: (session) => {
        answer = session.ask("native-req", request);
      },
    });
    await h.send("m1");
    const [pending] = h.read.pendingRequests("t1");
    assert.ok(pending);
    assert.deepEqual(pending.request, {
      ...request,
      tool: { kind: "command", command: "rm -rf build", cwd: null },
      effectivePermissionMode: "ask",
    });
    h.run({ type: "thread.setPermissionMode", threadId: "t1", permissionMode: "full" });
    await h.sessions.idle();
    assert.deepEqual(h.read.request(pending.id)?.request, pending.request);
    assert.equal(pending.turnId, h.read.activeTurn("t1")?.id);
    const respond = (a: Extract<Command, { type: "request.respond" }>["answer"]) =>
      h.run({ type: "request.respond", threadId: "t1", requestId: pending.id, ...requestTarget(pending), answer: a });

    assert.throws(() => respond({ kind: "approve", scope: "session" }), rejectedWith("answer_invalid"));
    assert.throws(
      () => respond({ kind: "elicitation", action: "accept", content: null }),
      rejectedWith("answer_invalid"),
    );
    respond({ kind: "approve", scope: "once" });
    await h.sessions.idle();
    assert.deepEqual(await answer, { kind: "approve", scope: "once" });
    const record = h.read.request(pending.id);
    assert.equal(record?.status, "answered", "the provider's resolved notice does not overwrite the answer");
    assert.deepEqual(record?.answer, { kind: "approve", scope: "once" });
    assert.throws(() => respond({ kind: "deny", message: null }), rejectedWith("request_not_pending"));
  });

  test("a request still open when its turn ends expires; one the provider withdraws is cancelled", async () => {
    const h = await setup();
    await h.send("m1");
    const s = h.session();
    void s.ask("a", { kind: "plan_approval", plan: "do it" });
    void s.ask("b", { kind: "plan_approval", plan: "do more" });
    const byPlan = (plan: string) =>
      h.read.pendingRequests("t1").find((r) => r.request.kind === "plan_approval" && r.request.plan === plan)!;
    const a = byPlan("do it");
    const b = byPlan("do more");
    s.emit({ type: "request.resolved", requestId: "b" });
    assert.equal(h.read.request(b.id)?.status, "cancelled");
    s.end("completed");
    assert.equal(h.read.request(a.id)?.status, "expired");
    assert.deepEqual(h.read.pendingRequests(), []);
  });

  test("tool calls are recorded while running and when done; open ones end interrupted with the turn", async () => {
    const h = await setup();
    await h.send("m1");
    const s = h.session();
    const turnId = s.turnId!;
    const bash = { kind: "command", command: "ls", cwd: null } as const;
    s.emit({ type: "tool.started", turnId, itemId: "tool-1", tool: bash });
    s.emit({ type: "tool.output.delta", turnId, itemId: "tool-1", text: "a\n" });
    s.emit({ type: "tool.completed", turnId, itemId: "tool-1", tool: bash, status: "completed", output: "a\n" });
    s.emit({ type: "tool.started", turnId, itemId: "tool-2", tool: { kind: "other", name: "Read", input: { x: 1 } } });
    s.end("interrupted");
    assert.deepEqual(texts(h.items()).slice(1), ["tool_call:completed", "tool_call:interrupted"]);
  });

  test("a tool's images are kept and recorded with it; the ones that cannot be kept are left out", async () => {
    const h = await setup();
    await h.send("m1");
    const s = h.session();
    const turnId = s.turnId!;
    const shot = { kind: "mcp", server: "browser", tool: "screenshot", input: {} } as const;
    s.emit({ type: "tool.started", turnId, itemId: "tool-1", tool: shot });
    s.emit({
      type: "tool.completed",
      turnId,
      itemId: "tool-1",
      tool: shot,
      status: "completed",
      output: "taken",
      images: [
        { kind: "bytes", base64: "bad" },
        { kind: "bytes", base64: "iVBORw==" },
        { kind: "file", path: "/nowhere.png" },
      ],
    });
    const tool = h.items().find((i) => i.kind === "tool_call");
    assert.ok(tool?.kind === "tool_call");
    assert.deepEqual(
      tool.resources?.map((a) => a.kind),
      ["artifact_revision"],
    );
    h.orchestrator.resources.sweep();
    assert.deepEqual(h.orchestrator.resources.read(tool.resources![0]!), Buffer.from("89504e47", "hex"));
  });

  test("streaming text is live only; the live state forgets it once recorded", async () => {
    const h = await setup();
    await h.send("m1");
    const s = h.session();
    const turnId = s.turnId!;
    s.emit({ type: "message.delta", turnId, itemId: "msg", text: "Hel" });
    s.emit({ type: "message.delta", turnId, itemId: "msg", text: "lo" });
    const sucoTurn = h.read.activeTurn("t1")!.id;
    assert.deepEqual(
      h.sessions.liveState().items.map((i) => [i.itemId, i.text]),
      [[`${sucoTurn}:msg`, "Hello"]],
    );
    assert.deepEqual(
      h.live.filter((m) => m.type === "live.delta").map((m) => m.type === "live.delta" && m.delta.text),
      ["Hel", "lo"],
    );
    s.emit({ type: "message.completed", turnId, itemId: "msg", text: "Hello" });
    assert.deepEqual(h.sessions.liveState().items, []);
    assert.equal(h.read.item(`${sucoTurn}:msg`)?.kind, "assistant_message");
  });

  test("model output with lone surrogates is stored with U+FFFD instead of being refused", async () => {
    const h = await setup();
    await h.send("m1");
    h.session().reply("bad \uD800 text");
    assert.deepEqual(texts(h.items()).at(-1), "assistant_message:bad � text");
  });

  test("a session that cannot open, or a provider that is not ready, fails the turn with the raw error", async () => {
    const broken = await setup({ openError: new Error("spawn claude ENOENT") });
    await broken.send("m1");
    const [turn] = broken.read.history("t1", null, 10).turns;
    assert.equal(turn?.status, "failed");
    assert.equal(turn?.error, "spawn claude ENOENT");

    const status: ProviderStatus = { state: "not_logged_in", version: "9", message: "run claude login" };
    const loggedOut = await setup({ status });
    await loggedOut.send("m1");
    assert.match(loggedOut.read.history("t1", null, 10).turns[0]?.error ?? "", /not_logged_in: run claude login/);
    assert.equal(loggedOut.adapter.sessions.length, 0);
  });

  test("a crashed session fails its turn; the next turn resumes the same native thread", async () => {
    const h = await setup();
    await h.send("m1");
    const native = h.session().nativeThreadId;
    h.session().emit({ type: "session.failed", message: "claude exited (code 1)" });
    const [turn] = h.read.history("t1", null, 10).turns;
    assert.equal(turn?.status, "failed");
    assert.equal(turn?.error, "claude exited (code 1)");
    await h.send("m2");
    assert.equal(h.adapter.sessions.length, 2);
    assert.equal(h.session(1).input.resume, native);
  });

  test("permission changes reach the open session at once; model changes apply from the next turn", async () => {
    const h = await setup();
    await h.send("m1");
    h.run({ type: "thread.setPermissionMode", threadId: "t1", permissionMode: "full" });
    const opus = { ...TEST_MODEL, model: "other-model", effort: "high" } as const;
    h.run({ type: "thread.setModel", threadId: "t1", model: opus });
    await h.sessions.idle();
    assert.equal(h.session().mode, "full");
    assert.deepEqual(h.session().selection, TEST_MODEL);
    h.session().reply("r1");
    await h.send("m2");
    assert.deepEqual(h.session().selection, opus);
    assert.deepEqual(h.read.activeTurn("t1")?.model, opus);
    const appliedModes = h.live
      .filter((m) => m.type === "live.session")
      .map((m) => m.type === "live.session" && m.session.appliedPermissionMode);
    assert.equal(appliedModes.at(-1), "full");
  });

  test("an idle session closes after the idle timeout and the next turn resumes it", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const h = await setup({ idleCloseMs: 10 });
    await h.send("m1");
    h.session().reply("r1");
    t.mock.timers.tick(10);
    await h.sessions.idle();
    assert.equal(h.session().closed, true);
    await h.send("m2");
    assert.equal(h.session(1).input.resume, h.session().nativeThreadId);
  });

  test("the plugins a session loaded stay with the thread, named by provider, after the session closes", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const h = await setup({ idleCloseMs: 10 });
    await h.send("m1");
    const list = [{ id: "review-kit", name: "review-kit", version: "1.2.0" }];
    h.session().emit({ type: "plugins.updated", plugins: list });
    h.session().reply("r1");
    t.mock.timers.tick(10);
    await h.sessions.idle();
    assert.equal(h.session().closed, true);
    const last = h.live.filter((m) => m.type === "live.session" && m.session.threadId === "t1").at(-1);
    assert.ok(last?.type === "live.session");
    assert.equal(last.session.state, "closed");
    assert.deepEqual(last.session.plugins, { provider: TEST_MODEL.provider, list });
  });

  test("a goal the session reports shows on the live session, with its provider; it goes with a Claude session", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const h = await setup({ idleCloseMs: 10 });
    await h.send("m1", "/goal tests pass");
    const goal = { condition: "tests pass", status: "active" as const, iterations: 2, lastReason: "1 fails", setAt: 5 };
    h.session().emit({ type: "goal.updated", goal });
    const lastSession = () => {
      const last = h.live.filter((m) => m.type === "live.session" && m.session.threadId === "t1").at(-1);
      assert.ok(last?.type === "live.session");
      return last.session;
    };
    assert.deepEqual(lastSession().goal, { ...goal, provider: TEST_MODEL.provider });
    h.session().reply("r1");
    t.mock.timers.tick(10);
    await h.sessions.idle();
    assert.equal(lastSession().state, "closed");
    assert.equal(lastSession().goal, null, "Claude's goal lives in its session");
    // One the provider keeps with the conversation (Codex) stays after the session closes.
    await h.send("m2");
    h.session(1).goalPersists = true;
    h.session(1).emit({ type: "goal.updated", goal: { ...goal, status: "paused" } });
    h.session(1).reply("r2");
    t.mock.timers.tick(10);
    await h.sessions.idle();
    assert.equal(lastSession().state, "closed");
    assert.equal(lastSession().goal?.status, "paused");
    // thread.goal.clear: a provider without a way to end it outside a message says so.
    const rpc = createRpcHandlers(h.orchestrator, h.providers, h.sessions);
    await assert.rejects(rpc["thread.goal.clear"]({ threadId: "t1" }), /\/goal clear/);
    // /clear drops the persisted goal cache keyed by the old native conversation, even after idle close.
    h.run({ type: "thread.clearContext", threadId: "t1" });
    await h.sessions.idle();
    assert.equal(lastSession().goal, null, "old persisted goal must not leak past /clear");
    assert.deepEqual(await rpc["thread.goal.get"]({ threadId: "t1" }), { goal: null });
    // Clearing goal when no native conversation is bound is a no-op (does not open a fresh session).
    const openedBefore = h.adapter.sessions.length;
    await rpc["thread.goal.clear"]({ threadId: "t1" });
    assert.equal(h.adapter.sessions.length, openedBefore);
  });

  test("thread.goal.get and clear pin the main native id while a guest runs and never re-bind on read error", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const h = await setup({ idleCloseMs: 20 });
    const rpc = createRpcHandlers(h.orchestrator, h.providers, h.sessions);
    const readCalls: string[] = [];
    const clearCalls: string[] = [];
    let mainGoal = {
      condition: "main objective",
      status: "paused" as const,
      iterations: 3,
      lastReason: null,
      setAt: 9,
    };
    let readShouldFail = false;
    h.adapter.readGoal = async (nativeId) => {
      readCalls.push(nativeId);
      if (readShouldFail) throw new Error("resume refused");
      return mainGoal;
    };
    h.adapter.clearGoal = async (nativeId) => {
      clearCalls.push(nativeId);
    };

    // Bind main conversation with an active main goal, then let a guest model open its own session on the same provider.
    await h.send("m-main", "hello");
    const mainNative = h.session(0).nativeThreadId;
    h.session(0).goalPersists = true;
    h.session(0).emit({ type: "goal.updated", goal: mainGoal });
    h.session(0).reply("main ok");
    const guestModel = { ...TEST_MODEL, model: "claude-guest-model" };
    h.run({
      type: "thread.sendMessage",
      threadId: "t1",
      messageId: "m-guest",
      text: "guest check",
      modelOverride: guestModel,
    });
    await h.sessions.idle();
    const guestSession = h.session(1);
    assert.notEqual(guestSession.nativeThreadId, mainNative);
    const guestGoal = {
      condition: "guest goal",
      status: "active" as const,
      iterations: 1,
      lastReason: null,
      setAt: 12,
    };
    guestSession.emit({ type: "goal.updated", goal: guestGoal });
    const lastGoal = () => {
      const last = h.live.filter((m) => m.type === "live.session" && m.session.threadId === "t1").at(-1);
      return last?.type === "live.session" ? last.session.goal : null;
    };
    assert.equal(lastGoal()?.condition, "main objective", "guest goal.updated must never overwrite main live display");

    // Reading & clearing thread goal while guest runtime is open target ONLY the main native id.
    const got = await rpc["thread.goal.get"]({ threadId: "t1" });
    assert.equal(got.goal?.condition, "main objective");
    assert.deepEqual(readCalls, [mainNative]);
    assert.equal(lastGoal()?.condition, "main objective");

    await rpc["thread.goal.clear"]({ threadId: "t1" });
    assert.deepEqual(clearCalls, [mainNative]);
    assert.equal(lastGoal(), null, "clearing main goal clears the main live display");

    // Unbound main + active guest: clearGoal leaves guest display intact without opening or clearing anything.
    guestSession.reply("guest done");
    t.mock.timers.tick(20);
    await h.sessions.idle();

    // Cold read failure returns raw error and never opens/re-binds a fresh native thread.
    readShouldFail = true;
    const openedBefore = h.adapter.sessions.length;
    await assert.rejects(rpc["thread.goal.get"]({ threadId: "t1" }), /resume refused/);
    assert.equal(h.adapter.sessions.length, openedBefore, "read-only goal query must not open or resume a session");
    assert.equal(h.read.nativeThreadId("t1", TEST_MODEL.provider, null), mainNative, "binding stays unchanged");

    // New thread whose main conversation is unbound while a guest runtime has a goal.
    h.run({
      type: "thread.create",
      threadId: "t2",
      projectId: null,
      title: "",
      model: TEST_MODEL,
      permissionMode: "ask",
    });
    h.run({
      type: "thread.sendMessage",
      threadId: "t2",
      messageId: "m-t2-guest",
      text: "guest only",
      modelOverride: guestModel,
    });
    await h.sessions.idle();
    const t2Guest = h.adapter.sessions.at(-1)!;
    t2Guest.emit({ type: "goal.updated", goal: guestGoal });
    const t2Goal = () => {
      const last = h.live.filter((m) => m.type === "live.session" && m.session.threadId === "t2").at(-1);
      return last?.type === "live.session" ? last.session.goal : null;
    };
    assert.equal(t2Goal(), null, "guest goal never leaks into an unbound thread's live display");
    const clearsBefore = clearCalls.length;
    await rpc["thread.goal.clear"]({ threadId: "t2" });
    assert.equal(clearCalls.length, clearsBefore);
    t2Guest.reply("done");
  });

  test("deleting a thread closes its session and removes its turns, items, queue and requests", async () => {
    const h = await setup();
    await h.send("m1");
    await h.send("m2");
    void h.session().ask("r", { kind: "plan_approval", plan: "p" });
    const rpc = createRpcHandlers(h.orchestrator, h.providers, h.sessions);
    await rpc["orchestration.dispatch"]({
      commandId: "del",
      command: {
        type: "thread.delete",
        threadId: "t1",
        confirmed: confirmCurrent(h.read, { type: "thread.delete", threadId: "t1" }),
      },
    });
    await h.sessions.idle();
    assert.equal(h.session().closed, true);
    for (const table of ["turns", "items", "queue_entries", "runtime_requests", "provider_threads"]) {
      assert.deepEqual(
        { table, ...(h.db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as object) },
        { table, n: 0 },
      );
    }
  });

  test("deleting a parent thread stops the running turn of its child thread", async () => {
    const h = await setup();
    // Child threads only come from delegation; insert one through the same append + project path.
    const parent = h.read.thread("t1")!;
    const child = { ...parent, id: "child", parentThreadId: "t1", depth: 1, origin: "delegation" as const };
    transaction(h.db, () =>
      project(h.db, h.orchestrator.events.append({ type: "thread.created", payload: { thread: child } }, 1, null)),
    );
    await h.send("m1", "work", "child");
    assert.equal(h.read.activeTurn("child")?.status, "running");
    assert.throws(
      () =>
        h.run({
          type: "thread.delete",
          threadId: "t1",
          confirmed: confirmCurrent(h.read, { type: "thread.delete", threadId: "t1" }),
        }),
      rejectedWith("threads_running"),
    );
    const rpc = createRpcHandlers(h.orchestrator, h.providers, h.sessions);
    await rpc["orchestration.dispatch"]({
      commandId: "del",
      command: {
        type: "thread.delete",
        threadId: "t1",
        confirmed: confirmCurrent(h.read, { type: "thread.delete", threadId: "t1" }),
      },
    });
    await h.sessions.idle();
    assert.equal(h.session().closed, true);
    assert.equal(h.read.thread("child"), undefined);
  });

  test("deleting a thread stops its running turn first, then deletes it", async () => {
    const h = await setup();
    const rpc = createRpcHandlers(h.orchestrator, h.providers, h.sessions);
    await h.send("m1");
    const seen: string[] = [];
    h.orchestrator.onCommitted((events) => seen.push(...events.map((e) => e.type)));
    await rpc["orchestration.dispatch"]({
      commandId: "del-1",
      command: { type: "thread.delete", threadId: "t1", confirmed: confirm(["t1"]) },
    });
    assert.ok(seen.indexOf("turn.completed") >= 0, "the turn ended");
    assert.ok(seen.indexOf("turn.completed") < seen.indexOf("thread.deleted"), "stopped before the delete");
    assert.equal(h.read.thread("t1"), undefined);
  });

  test("a stop the provider does not confirm is forced before the delete, which then goes through", async () => {
    const h = await setup({ interruptEndsTurn: false, interruptHangs: true, interruptTimeoutMs: 20 });
    const rpc = createRpcHandlers(h.orchestrator, h.providers, h.sessions);
    await h.send("m1");
    const seen: string[] = [];
    h.orchestrator.onCommitted((events) => seen.push(...events.map((e) => e.type)));
    await rpc["orchestration.dispatch"]({
      commandId: "del",
      command: { type: "thread.delete", threadId: "t1", confirmed: confirm(["t1"]) },
    });
    assert.equal(h.session().forceStops, 1);
    assert.ok(seen.indexOf("turn.completed") < seen.indexOf("thread.deleted"), "stopped before the delete");
    assert.equal(h.read.thread("t1"), undefined);
  });

  test("a forced stop that needs the provider restarted restarts it at once when nothing else runs on it", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const h = await setup({
      interruptEndsTurn: false,
      interruptHangs: true,
      interruptTimeoutMs: 20,
      forceStopResult: "restart",
      sharedProcess: true,
    });
    await h.send("m1");
    h.run({ type: "turn.interrupt", threadId: "t1", turnId: h.read.activeTurn("t1")!.id });
    t.mock.timers.tick(20);
    await h.sessions.idle();
    assert.equal(h.adapter.restarts, 1);
    const [turn] = h.read.history("t1", null, 10).turns;
    assert.deepEqual([turn?.status, turn?.error], ["interrupted", FORCE_STOPPED]);
  });

  test("a restart that would interrupt other sessions waits for the user: a delete names them, then they end like a stop", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const h = await setup({
      interruptEndsTurn: false,
      interruptHangs: true,
      interruptTimeoutMs: 20,
      forceStopResult: "restart",
      sharedProcess: true,
    });
    const rpc = createRpcHandlers(h.orchestrator, h.providers, h.sessions);
    h.run({ type: "thread.create", threadId: "other", projectId: null, title: "", ...THREAD_DEFAULTS });
    await h.send("m1");
    await h.send("m2", "work", "other");
    await h.send("m3", "queued", "other");
    h.run({ type: "turn.interrupt", threadId: "t1", turnId: h.read.activeTurn("t1")!.id });
    t.mock.timers.tick(20);
    await h.sessions.idle();
    assert.equal(h.adapter.restarts, 0, "the other session is running: the user decides");
    assert.ok(h.read.activeTurn("t1"), "not stopped yet: it stays running");
    const preview = await rpc["threads.deletionPreview"]({ kind: "thread", threadId: "t1" });
    assert.deepEqual(preview.restart, { provider: "claude", othersRunning: 1 });
    const del = (commandId: string, restartInterrupting: number | null) =>
      rpc["orchestration.dispatch"]({
        commandId,
        command: { type: "thread.delete", threadId: "t1", confirmed: confirm(["t1"], restartInterrupting) },
      });
    await assert.rejects(del("del-1", null), rejectedWith("restart_required"));
    assert.ok(h.read.thread("t1"));
    await del("del-2", 1);
    assert.equal(h.adapter.restarts, 1);
    assert.equal(h.read.thread("t1"), undefined);
    const [other] = h.read.history("other", null, 10).turns;
    assert.deepEqual([other?.status, other?.error], ["interrupted", PROVIDER_RESTARTED]);
    assert.deepEqual(
      h.read.queue("other").map((e) => e.pauseReason),
      ["stopped"],
      "its queue waits for the user",
    );
  });

  test("a restart waiting for the user happens by itself once the other sessions are done", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const h = await setup({
      interruptEndsTurn: false,
      interruptHangs: true,
      interruptTimeoutMs: 20,
      forceStopResult: "restart",
      sharedProcess: true,
    });
    h.run({ type: "thread.create", threadId: "other", projectId: null, title: "", ...THREAD_DEFAULTS });
    await h.send("m1");
    await h.send("m2", "work", "other");
    h.run({ type: "turn.interrupt", threadId: "t1", turnId: h.read.activeTurn("t1")!.id });
    t.mock.timers.tick(20);
    await h.sessions.idle();
    assert.equal(h.adapter.restarts, 0);
    h.session(1).end("completed");
    await h.sessions.idle();
    assert.equal(h.adapter.restarts, 1);
    assert.equal(h.read.activeTurn("t1"), undefined);
  });

  test("a forced stop that fails keeps the turn and refuses the delete until a retry stops it", async () => {
    const h = await setup({
      interruptEndsTurn: false,
      interruptHangs: true,
      interruptTimeoutMs: 20,
      forceStopFailures: 2,
    });
    const rpc = createRpcHandlers(h.orchestrator, h.providers, h.sessions);
    await h.send("m1");
    const del = (commandId: string) =>
      rpc["orchestration.dispatch"]({
        commandId,
        command: { type: "thread.delete", threadId: "t1", confirmed: confirm(["t1"]) },
      });
    // The stop by force fails, and so does the retry the delete makes.
    await assert.rejects(del("del-1"), rejectedWith("stop_failed"));
    assert.equal(h.session().forceStops, 2);
    assert.ok(h.read.activeTurn("t1"), "not ended: its processes may be running");
    assert.ok(h.read.thread("t1"));
    // The next attempt works.
    await del("del-2");
    assert.equal(h.read.thread("t1"), undefined);
  });

  test("a delete that runs into a needed restart asks at once, without waiting out the stop", async () => {
    const h = await setup({
      interruptEndsTurn: false,
      interruptHangs: true,
      interruptTimeoutMs: 20,
      forceStopResult: "restart",
      sharedProcess: true,
    });
    const rpc = createRpcHandlers(h.orchestrator, h.providers, h.sessions);
    h.run({ type: "thread.create", threadId: "other", projectId: null, title: "", ...THREAD_DEFAULTS });
    await h.send("m1");
    await h.send("m2", "work", "other");
    const started = Date.now();
    await assert.rejects(
      rpc["orchestration.dispatch"]({
        commandId: "del",
        command: { type: "thread.delete", threadId: "t1", confirmed: confirm(["t1"]) },
      }),
      rejectedWith("restart_required"),
    );
    assert.ok(Date.now() - started < 5000, "not the 17 s wait for a turn to end");
  });

  test("a restart ends a session that was still opening as interrupted, and starts nothing behind it", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const openEntered = deferred();
    const openGate = deferred();
    let opens = 0;
    const h = await setup({
      interruptEndsTurn: false,
      interruptHangs: true,
      interruptTimeoutMs: 20,
      forceStopResult: "restart",
      sharedProcess: true,
      beforeOpen: async () => {
        if (++opens !== 2) return;
        openEntered.resolve();
        await openGate.promise;
      },
    });
    h.run({ type: "thread.create", threadId: "other", projectId: null, title: "", ...THREAD_DEFAULTS });
    await h.send("m1");
    h.run({ type: "thread.sendMessage", threadId: "other", messageId: "m2", text: "opening" });
    h.run({ type: "thread.sendMessage", threadId: "other", messageId: "m3", text: "queued" });
    await openEntered.promise;
    const restartWaiting = waitForLive(
      h.sessions,
      (m) => m.type === "live.session" && m.session.threadId === "t1" && m.session.stop?.phase === "restart",
    );
    h.run({ type: "turn.interrupt", threadId: "t1", turnId: h.read.activeTurn("t1")!.id });
    // Not idle(): the other session's open is held back on purpose.
    t.mock.timers.tick(20);
    await restartWaiting;
    await flush();
    assert.equal(h.adapter.restarts, 0, "the other session counts as running: the user decides");
    await h.sessions.restartProvider("claude");
    openGate.resolve();
    await h.sessions.idle();
    const [other] = h.read.history("other", null, 10).turns;
    assert.deepEqual([other?.status, other?.error], ["interrupted", PROVIDER_RESTARTED]);
    assert.equal(h.read.activeTurn("other"), undefined, "the queued message did not start");
    assert.deepEqual(
      h.read.queue("other").map((e) => [e.text, e.pauseReason]),
      [["queued", "stopped"]],
    );
  });

  test("a start the provider fails late does not end a turn that waits for a restart", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const startEntered = deferred();
    let failStart!: (error: Error) => void;
    let starts = 0;
    const h = await setup({
      interruptEndsTurn: false,
      interruptHangs: true,
      interruptTimeoutMs: 20,
      forceStopResult: "restart",
      sharedProcess: true,
      // t1's start hangs, then fails after its stop already went to "waits for a restart".
      startTurnGate: () => {
        if (++starts !== 2) return Promise.resolve();
        startEntered.resolve();
        return new Promise<void>((_, reject) => (failStart = reject));
      },
    });
    const rpc = createRpcHandlers(h.orchestrator, h.providers, h.sessions);
    h.run({ type: "thread.create", threadId: "other", projectId: null, title: "", ...THREAD_DEFAULTS });
    await h.send("m0", "work", "other");
    h.run({ type: "thread.sendMessage", threadId: "t1", messageId: "m1", text: "slow" });
    await startEntered.promise;
    const restartWaiting = waitForLive(
      h.sessions,
      (m) => m.type === "live.session" && m.session.threadId === "t1" && m.session.stop?.phase === "restart",
    );
    h.run({ type: "turn.interrupt", threadId: "t1", turnId: h.read.activeTurn("t1")!.id });
    t.mock.timers.tick(20);
    await restartWaiting;
    assert.deepEqual(h.sessions.restartNeeded(["t1"]), { provider: "claude", othersRunning: 1 });
    failStart(new Error("turn/start timed out"));
    await h.sessions.idle();
    assert.ok(h.read.activeTurn("t1"), "still waiting for the restart");
    await assert.rejects(
      rpc["orchestration.dispatch"]({
        commandId: "del",
        command: { type: "thread.delete", threadId: "t1", confirmed: confirm(["t1"]) },
      }),
      rejectedWith("restart_required"),
    );
  });

  test("a start with no answer, stopped meanwhile, is forced by the stop's deadline instead of taken for failed", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const startEntered = deferred();
    let failStart!: (error: Error) => void;
    const h = await setup({
      interruptEndsTurn: false,
      interruptHangs: true,
      interruptTimeoutMs: 60,
      startTurnGate: () => {
        startEntered.resolve();
        return new Promise<void>((_, reject) => (failStart = reject));
      },
    });
    h.run({ type: "thread.sendMessage", threadId: "t1", messageId: "m1", text: "slow" });
    await startEntered.promise;
    h.run({ type: "turn.interrupt", threadId: "t1", turnId: h.read.activeTurn("t1")!.id });
    assert.equal(h.adapter.sessions[0]!.interrupts, 1);
    failStart(new TurnDeliveryUnknown("turn/start timed out"));
    await h.sessions.idle();
    assert.ok(h.read.activeTurn("t1"), "it may be running: not ended as failed");
    assert.equal(h.adapter.sessions[0]!.forceStops, 0);
    t.mock.timers.tick(60);
    await h.sessions.idle();
    assert.equal(h.adapter.sessions[0]!.forceStops, 1, "the deadline forced it");
    assert.equal(h.read.activeTurn("t1"), undefined);
  });

  test("a start with no answer and no stop is forced at once, then fails: a delete cannot pass it by", async () => {
    const startEntered = deferred();
    const forceEntered = deferred();
    const forceGate = deferred();
    let failStart!: (error: Error) => void;
    const h = await setup({
      startTurnGate: () => {
        startEntered.resolve();
        return new Promise<void>((_, reject) => (failStart = reject));
      },
      forceStopGate: async () => {
        forceEntered.resolve();
        await forceGate.promise;
      },
    });
    const rpc = createRpcHandlers(h.orchestrator, h.providers, h.sessions);
    h.run({ type: "thread.sendMessage", threadId: "t1", messageId: "m1", text: "slow" });
    await startEntered.promise;
    failStart(new TurnDeliveryUnknown("turn/start timed out"));
    await forceEntered.promise;
    assert.ok(h.read.activeTurn("t1"), "it may be running: not ended until made sure of");
    assert.equal(h.adapter.sessions[0]!.forceStops, 1);
    // A delete meanwhile waits for the forced stop, then goes through.
    let deletedDone = false;
    const deleted = rpc["orchestration.dispatch"]({
      commandId: "del",
      command: { type: "thread.delete", threadId: "t1", confirmed: confirm(["t1"]) },
    }).then(() => {
      deletedDone = true;
    });
    await flush();
    assert.equal(deletedDone, false);
    assert.ok(h.read.activeTurn("t1"), "not deleted while it may run");
    forceGate.resolve();
    await deleted;
    assert.equal(h.read.thread("t1"), undefined);
  });

  test("a start with no answer ends as failed with its error once its forced stop made sure", async () => {
    const startEntered = deferred();
    let failStart!: (error: Error) => void;
    const h = await setup({
      startTurnGate: () => {
        startEntered.resolve();
        return new Promise<void>((_, reject) => (failStart = reject));
      },
    });
    h.run({ type: "thread.sendMessage", threadId: "t1", messageId: "m1", text: "slow" });
    await startEntered.promise;
    failStart(new TurnDeliveryUnknown("turn/start timed out"));
    await h.sessions.idle();
    const [turn] = h.read.history("t1", null, 10).turns;
    assert.equal(turn?.status, "failed");
    assert.equal(turn?.error, "turn/start timed out");
  });

  test("a start whose answer comes too late, after its turn already ended, forces nothing", async () => {
    const h = await setup({
      onTurn: (session) => {
        session.reply("done");
        throw new TurnDeliveryUnknown("turn/start timed out");
      },
    });
    await h.send("m1");
    await h.sessions.idle();
    const [turn] = h.read.history("t1", null, 10).turns;
    assert.equal(turn?.status, "completed");
    assert.equal(h.adapter.sessions[0]!.forceStops, 0);
    assert.equal(h.adapter.sessions.length, 1, "the session is kept");
  });

  test("force stop stops a turn the provider does not confirm at once, without waiting out the deadline", async () => {
    const h = await setup({ interruptEndsTurn: false, interruptHangs: true, interruptTimeoutMs: 60_000 });
    const rpc = createRpcHandlers(h.orchestrator, h.providers, h.sessions);
    await h.send("m1");
    await h.send("m2"); // queued behind it
    const started = Date.now();
    assert.deepEqual(
      await rpc["turn.forceStop"]({
        commandId: randomUUID(),
        threadId: "t1",
        turnId: h.read.activeTurn("t1")!.id,
        restartInterrupting: null,
      }),
      {
        outcome: "stopped",
      },
    );
    assert.ok(Date.now() - started < 5000, "did not wait for the provider's confirmation");
    assert.equal(h.read.activeTurn("t1"), undefined);
    assert.equal(h.session().forceStops, 1);
    const [turn] = h.read.history("t1", null, 10).turns;
    assert.equal(turn?.status, "interrupted");
    assert.equal(turn?.error, FORCE_STOPPED);
    assert.equal(h.read.queue("t1")[0]?.pauseReason, "stopped", "stopped as a plain stop: the queue paused");
    const phases = h.live
      .filter((m) => m.type === "live.session" && m.session.threadId === "t1")
      .map((m) => (m.type === "live.session" ? (m.session.stop?.phase ?? null) : null));
    assert.ok(phases.includes("forcing"), "the live session showed the forced stop");
    assert.equal(phases.at(-1), null, "and cleared it once the turn ended");
  });

  test("force stop that needs a restart interrupting others says how many, then restarts once confirmed", async () => {
    const h = await setup({
      interruptEndsTurn: false,
      interruptHangs: true,
      interruptTimeoutMs: 60_000,
      forceStopResult: "restart",
      sharedProcess: true,
    });
    const rpc = createRpcHandlers(h.orchestrator, h.providers, h.sessions);
    h.run({ type: "thread.create", threadId: "other", projectId: null, title: "", ...THREAD_DEFAULTS });
    await h.send("m1");
    await h.send("m2", "work", "other");
    assert.deepEqual(
      await rpc["turn.forceStop"]({
        commandId: randomUUID(),
        threadId: "t1",
        turnId: h.read.activeTurn("t1")!.id,
        restartInterrupting: null,
      }),
      {
        outcome: "restart_required",
        provider: "claude",
        othersRunning: 1,
      },
    );
    assert.ok(h.read.activeTurn("t1"), "still running until the user agrees");
    assert.equal(h.adapter.restarts, 0);
    assert.deepEqual(
      await rpc["turn.forceStop"]({
        commandId: randomUUID(),
        threadId: "t1",
        turnId: h.read.activeTurn("t1")!.id,
        restartInterrupting: 1,
      }),
      { outcome: "stopped" },
    );
    assert.equal(h.adapter.restarts, 1);
    assert.equal(h.read.activeTurn("other"), undefined, "the other session was interrupted by the restart");
    const [other] = h.read.history("other", null, 10).turns;
    assert.equal(other?.error, PROVIDER_RESTARTED);
  });

  test("a forced stop that returns after a restart ended its turn changes nothing", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const secondForceEntered = deferred();
    const secondForceGate = deferred();
    let forced = 0;
    const h = await setup({
      interruptEndsTurn: false,
      interruptHangs: true,
      interruptTimeoutMs: 20,
      forceStopResult: "restart",
      sharedProcess: true,
      forceStopGate: async () => {
        if (++forced !== 2) return;
        secondForceEntered.resolve();
        await secondForceGate.promise;
      },
    });
    h.run({ type: "thread.create", threadId: "other", projectId: null, title: "", ...THREAD_DEFAULTS });
    await h.send("m1");
    await h.send("m2", "work", "other");
    const t1Waiting = waitForLive(
      h.sessions,
      (m) => m.type === "live.session" && m.session.threadId === "t1" && m.session.stop?.phase === "restart",
    );
    h.run({ type: "turn.interrupt", threadId: "t1", turnId: h.read.activeTurn("t1")!.id });
    t.mock.timers.tick(20);
    await t1Waiting;
    h.run({ type: "turn.interrupt", threadId: "other", turnId: h.read.activeTurn("other")!.id }); // its forced stop hangs
    t.mock.timers.tick(20);
    await secondForceEntered.promise;
    await h.sessions.restartProvider("claude");
    assert.equal(h.read.activeTurn("other"), undefined, "ended by the restart");
    secondForceGate.resolve();
    await h.sessions.idle();
    assert.equal(h.sessions.restartNeeded(["other"]), null, "the stale result did not bring it back");
    // Its next turn stops as any turn does.
    await h.send("m3", "again", "other");
    h.run({ type: "turn.interrupt", threadId: "other", turnId: h.read.activeTurn("other")!.id });
    await h.sessions.idle();
    assert.ok(h.adapter.sessions.at(-1)!.interrupts > 0);
  });

  test("a forced stop that returns while a restart is under way leaves the turn to the restart", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const forceEntered = deferred();
    const forceGate = deferred();
    const h = await setup({
      interruptEndsTurn: false,
      interruptHangs: true,
      interruptTimeoutMs: 20,
      sharedProcess: true,
      forceStopGate: async () => {
        forceEntered.resolve();
        await forceGate.promise;
      },
    });
    await h.send("m1");
    const forceSettled = deferred();
    const origForceStop = h.session().forceStop.bind(h.session());
    h.session().forceStop = async () => {
      try {
        return await origForceStop();
      } finally {
        forceSettled.resolve();
      }
    };
    h.run({ type: "turn.interrupt", threadId: "t1", turnId: h.read.activeTurn("t1")!.id });
    t.mock.timers.tick(20);
    await forceEntered.promise; // its forced stop hangs
    const restartGate = deferred();
    h.adapter.restartGate = restartGate.promise;
    const restart = h.sessions.restartProvider("claude");
    forceGate.resolve(); // answers "stopped" while the restart, which took the turn over, is not done
    await forceSettled.promise;
    await flush();
    assert.ok(h.read.activeTurn("t1"), "the restart ends it, not the stale result");
    restartGate.resolve();
    await restart;
    assert.equal(h.read.activeTurn("t1"), undefined);
    assert.equal(h.adapter.restarts, 1);
  });

  test("a restart taking over a forced stop wakes a delete waiting on it, also when the restart fails", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const forceEntered = deferred();
    const forceGate = deferred();
    const h = await setup({
      interruptEndsTurn: false,
      interruptHangs: true,
      interruptTimeoutMs: 20,
      sharedProcess: true,
      restartFailures: 1,
      forceStopGate: async () => {
        forceEntered.resolve();
        await forceGate.promise;
      },
    });
    await h.send("m1");
    h.run({ type: "turn.interrupt", threadId: "t1", turnId: h.read.activeTurn("t1")!.id });
    t.mock.timers.tick(20);
    await forceEntered.promise; // its forced stop hangs
    let woke = false;
    const waiting = h.sessions.stopTurns(["t1"], 10_000).then(() => (woke = true));
    await flush();
    assert.equal(woke, false, "waits on the forced stop");
    await assert.rejects(h.sessions.restartProvider("claude"));
    await waiting;
    assert.equal(woke, true, "the turn waits for a restart now: the delete asks instead of waiting out its time");
    assert.deepEqual(h.sessions.restartNeeded(["t1"]), { provider: "claude", othersRunning: 0 });
    forceGate.resolve();
    await h.sessions.idle();
  });

  test("after a failed restart, a turn it held can be deleted on its own once the restart is confirmed", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const h = await setup({
      interruptEndsTurn: false,
      interruptHangs: true,
      interruptTimeoutMs: 20,
      forceStopResult: "restart",
      sharedProcess: true,
      restartFailures: 1,
    });
    const rpc = createRpcHandlers(h.orchestrator, h.providers, h.sessions);
    h.run({ type: "thread.create", threadId: "other", projectId: null, title: "", ...THREAD_DEFAULTS });
    await h.send("m1");
    await h.send("m2", "work", "other");
    const t1Waiting = waitForLive(
      h.sessions,
      (m) => m.type === "live.session" && m.session.threadId === "t1" && m.session.stop?.phase === "restart",
    );
    h.run({ type: "turn.interrupt", threadId: "t1", turnId: h.read.activeTurn("t1")!.id });
    t.mock.timers.tick(20);
    await t1Waiting;
    await assert.rejects(h.sessions.restartProvider("claude"), /survived/);
    assert.deepEqual(h.sessions.restartNeeded(["other"]), { provider: "claude", othersRunning: 0 });
    await rpc["orchestration.dispatch"]({
      commandId: "del",
      command: { type: "thread.delete", threadId: "other", confirmed: confirm(["other"]) },
    });
    assert.equal(h.adapter.restarts, 2);
    assert.equal(h.read.thread("other"), undefined);
    assert.equal(h.read.activeTurn("t1"), undefined, "the retried restart ended t1 too");
  });

  test("stopping the Host waits for a restart under way", async () => {
    const h = await setup({ sharedProcess: true });
    const restartGate = deferred();
    h.adapter.restartGate = restartGate.promise;
    const restart = h.sessions.restartProvider("claude");
    assert.equal(h.adapter.restarts, 1);
    let stopped = false;
    const stop = h.sessions.stop().then(() => (stopped = true));
    await flush();
    assert.equal(stopped, false);
    restartGate.resolve();
    await Promise.all([restart, stop]);
    assert.equal(stopped, true);
  });

  test("restarts asked for at the same time share one", async () => {
    const h = await setup({
      interruptEndsTurn: false,
      interruptHangs: true,
      interruptTimeoutMs: 20,
      forceStopResult: "restart",
      sharedProcess: true,
    });
    let release!: () => void;
    h.adapter.restartGate = new Promise<void>((resolve) => (release = resolve));
    const first = h.sessions.restartProvider("claude");
    const second = h.sessions.restartProvider("claude");
    release();
    await Promise.all([first, second]);
    assert.equal(h.adapter.restarts, 1);
  });

  test("a delete resent while the first is still stopping turns joins it and gets the same result", async () => {
    const h = await setup();
    const rpc = createRpcHandlers(h.orchestrator, h.providers, h.sessions);
    await h.send("m1");
    const envelope = {
      commandId: "del",
      command: { type: "thread.delete" as const, threadId: "t1", confirmed: confirm(["t1"]) },
    };
    const [first, second] = await Promise.all([
      rpc["orchestration.dispatch"](envelope),
      rpc["orchestration.dispatch"](envelope),
    ]);
    assert.deepEqual(first, second);
    assert.equal(h.read.thread("t1"), undefined);
    assert.deepEqual(await rpc["orchestration.dispatch"](envelope), { ...first, duplicate: true });
  });

  test("another command under the id of one still being prepared is refused, not given its result", async () => {
    const h = await setup();
    const rpc = createRpcHandlers(h.orchestrator, h.providers, h.sessions);
    h.run({ type: "thread.create", threadId: "t2", projectId: null, title: "", ...THREAD_DEFAULTS });
    await h.send("m1");
    const del = (threadId: string) =>
      rpc["orchestration.dispatch"]({
        commandId: "del",
        command: { type: "thread.delete", threadId, confirmed: confirm([threadId]) },
      });
    const first = del("t1");
    await assert.rejects(del("t2"), { code: "command_conflict" });
    await first;
    assert.equal(h.read.thread("t1"), undefined);
    assert.ok(h.read.thread("t2"));
  });

  test("a thread of the set that starts a turn while another is being stopped is stopped too before the delete", async () => {
    const h = await setup();
    const rpc = createRpcHandlers(h.orchestrator, h.providers, h.sessions);
    h.run({ type: "project.create", projectId: "p", name: "p", path: h.scratchRoot });
    h.run({ type: "thread.create", threadId: "a", projectId: "p", title: "", ...THREAD_DEFAULTS });
    h.run({ type: "thread.create", threadId: "b", projectId: "p", title: "", ...THREAD_DEFAULTS });
    await h.send("m1", "work", "a");
    // While a's stop is pending, b starts a turn.
    const off = h.orchestrator.onCommitted((events) => {
      if (events.some((e) => e.type === "turn.interruptRequested")) {
        off();
        h.run({ type: "thread.sendMessage", threadId: "b", messageId: "m2", text: "late" });
      }
    });
    const seen: string[] = [];
    h.orchestrator.onCommitted((events) =>
      seen.push(...events.map((e) => (e.type === "turn.completed" ? `completed:${e.payload.threadId}` : e.type))),
    );
    await rpc["orchestration.dispatch"]({
      commandId: "del",
      command: {
        type: "project.delete",
        projectId: "p",
        confirmed: confirmCurrent(h.read, { type: "project.delete", projectId: "p" }),
      },
    });
    assert.ok(seen.includes("completed:b"), "b's turn was stopped");
    assert.ok(seen.indexOf("completed:b") < seen.indexOf("thread.deleted"));
    assert.equal(h.read.project("p"), undefined);
  });

  test("a set that grows while it is being stopped is refused without stopping the new thread", async () => {
    const h = await setup();
    const rpc = createRpcHandlers(h.orchestrator, h.providers, h.sessions);
    h.run({ type: "project.create", projectId: "p", name: "p", path: h.scratchRoot });
    h.run({ type: "thread.create", threadId: "a", projectId: "p", title: "", ...THREAD_DEFAULTS });
    await h.send("m1", "work", "a");
    const off = h.orchestrator.onCommitted((events) => {
      if (events.some((e) => e.type === "turn.interruptRequested")) {
        off();
        h.run({ type: "thread.create", threadId: "b", projectId: "p", title: "", ...THREAD_DEFAULTS });
        h.run({ type: "thread.sendMessage", threadId: "b", messageId: "m2", text: "late" });
      }
    });
    await assert.rejects(
      rpc["orchestration.dispatch"]({
        commandId: "del",
        command: { type: "project.delete", projectId: "p", confirmed: confirm(["a"]) },
      }),
      rejectedWith("deletion_scope_changed"),
    );
    assert.ok(h.read.activeTurn("b"), "b was not confirmed, so it keeps running");
    assert.ok(h.read.project("p"));
  });

  test("a delete whose confirmed set no longer matches is refused before anything stops", async () => {
    const h = await setup();
    const rpc = createRpcHandlers(h.orchestrator, h.providers, h.sessions);
    await h.send("m1");
    await assert.rejects(
      rpc["orchestration.dispatch"]({
        commandId: "del-1",
        command: { type: "thread.delete", threadId: "t1", confirmed: confirm(["t1", "other"]) },
      }),
      rejectedWith("deletion_scope_changed"),
    );
    assert.equal(h.read.activeTurn("t1")?.status, "running", "nothing was stopped");
  });

  test("archived threads take no new messages", async () => {
    const h = await setup();
    h.run({ type: "thread.archive", threadId: "t1", includeChildren: false });
    assert.throws(
      () => h.run({ type: "thread.sendMessage", threadId: "t1", messageId: "m1", text: "x" }),
      rejectedWith("thread_archived"),
    );
  });

  test("a Host restart ends running turns, expires requests and pauses queues", async () => {
    const h = await setup({ capabilities: { steer: false } });
    await h.send("m1");
    await h.send("m2");
    await h.send("m3");
    void h.session().ask("r", { kind: "plan_approval", plan: "p" });
    h.session().emit({
      type: "tool.started",
      turnId: h.session().turnId!,
      itemId: "tool",
      tool: { kind: "command", command: "sleep 9", cwd: null },
    });
    await h.sessions.stop();
    h.run({ type: "host.recover" });
    const [turn] = h.read.history("t1", null, 10).turns;
    assert.equal(turn?.status, "interrupted");
    assert.equal(turn?.error, HOST_RESTARTED);
    assert.deepEqual(h.read.pendingRequests(), []);
    assert.equal(texts(h.items()).at(-1), "tool_call:interrupted");
    assert.deepEqual(
      h.read.queue("t1").map((e) => e.pausedAt !== null),
      [true, true],
    );
    assert.equal(h.read.activeTurn("t1"), undefined, "nothing restarts by itself");
  });

  test("history pages back by item from the latest, with the turns and requests of those items", async () => {
    const h = await setup({ onTurn: (session, input) => session.reply(`re ${input.text}`) });
    for (const id of ["a", "b", "c"]) await h.send(id);
    const page = h.read.history("t1", null, 3);
    assert.deepEqual(texts(page.items), ["assistant_message:re b", "user_message:c", "assistant_message:re c"]);
    assert.deepEqual(
      page.turns.map((t) => t.ordinal),
      [2, 3],
      "a turn split across pages comes with both",
    );
    assert.equal(page.hasMore, true);
    const older = h.read.history("t1", page.items[0]!.ordinal, 10);
    assert.deepEqual(texts(older.items), ["user_message:a", "assistant_message:re a", "user_message:b"]);
    assert.equal(older.hasMore, false);
  });
});

type Harness = Awaited<ReturnType<typeof setup>>;
const codexSession = (h: Harness, i = 0): FakeSession => {
  const s = h.codex?.sessions[i];
  assert.ok(s, `codex session ${i} exists`);
  return s;
};
/** The handoff package a session's turn went with, as one text. */
const handedOff = (s: FakeSession, turn = s.turns.length - 1) => {
  const handoff = s.turns[turn]?.handoff;
  return handoff ? [handoff.header, ...handoff.records.map((r) => r.text), handoff.footer].join("\n") : null;
};

const CODEX = { ...TEST_MODEL, provider: "codex" as const, model: "gpt" };
const switchTo = (h: Harness, model: typeof TEST_MODEL) => h.run({ type: "thread.setModel", threadId: "t1", model });

describe("parallel edits in the next message (PRD §4.9)", () => {
  test("a project turn ends once its files are saved, and the next turn starts after that save", async () => {
    const saves: string[] = [];
    const endEntered = deferred();
    const endGate = deferred();
    const h = await setup({
      checkpoints: {
        save: async (_cwd, id) => {
          saves.push(id);
          if (id.endsWith(":end")) {
            endEntered.resolve();
            await endGate.promise;
          }
          return true;
        },
      },
    });
    h.run({ type: "project.create", projectId: "p1", name: "app", path: h.scratchRoot });
    h.run({ type: "thread.create", threadId: "pa", projectId: "p1", title: "A", ...THREAD_DEFAULTS });
    await h.send("m1", "one", "pa");
    const first = h.read.activeTurn("pa")!.id;
    h.run({ type: "thread.sendMessage", threadId: "pa", messageId: "m2", text: "two" });
    h.session().reply("done");
    await endEntered.promise;
    assert.equal(h.read.turn(first)?.status, "running", "not completed while its files are being saved");
    assert.deepEqual(saves, [first, `${first}:end`]);
    endGate.resolve();
    await h.sessions.idle();
    assert.equal(h.read.turn(first)?.status, "completed");
    const second = h.read.activeTurn("pa")!.id;
    assert.deepEqual(saves, [first, `${first}:end`, second], "the next turn's checkpoint after the end was saved");
  });

  test("a provider turn started while the end was being saved: that end cannot be told apart as the turn's", async () => {
    const endEntered = deferred();
    const endGate = deferred();
    const dropped: string[] = [];
    const h = await setup({
      checkpoints: {
        save: async (_cwd, id) => {
          if (id.endsWith(":end")) {
            endEntered.resolve();
            await endGate.promise;
          }
          return true;
        },
        drop: async (_cwd, id) => {
          dropped.push(id);
        },
      },
    });
    h.run({ type: "project.create", projectId: "p1", name: "app", path: h.scratchRoot });
    h.run({ type: "thread.create", threadId: "pa", projectId: "p1", title: "A", ...THREAD_DEFAULTS });
    await h.send("m1", "one", "pa");
    const first = h.read.activeTurn("pa")!.id;
    await h.send("m2", "two", "pa");
    const s = h.session();
    s.steerTurn = async (input) => {
      s.steers.push(input);
    };
    h.run({ type: "queue.sendNow", threadId: "pa", messageId: "m2" });
    await h.sessions.idle();
    s.end("completed");
    await endEntered.promise;
    // The steer runs as the provider's own next turn while the end is still being saved.
    s.emit({ type: "turn.started", turnId: "native-late", inputIds: ["m2"] });
    endGate.resolve();
    await h.sessions.idle();
    assert.equal(h.read.turn(first)?.status, "completed");
    assert.equal(h.sessions.endOverlapped(first), true);
    assert.deepEqual(dropped, [`${first}:end`], "the overlapped end ref is dropped so a restart cannot read it");
  });

  test("forced stop during an overlapped end save keeps the overlap, drops the ref, and does not re-save", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const endEntered = deferred();
    const endGate = deferred();
    const saves: string[] = [];
    const dropped: string[] = [];
    const h = await setup({
      interruptEndsTurn: false,
      interruptTimeoutMs: 20,
      checkpoints: {
        save: async (_cwd, id) => {
          saves.push(id);
          if (id.endsWith(":end")) {
            endEntered.resolve();
            await endGate.promise;
          }
          return true;
        },
        drop: async (_cwd, id) => {
          dropped.push(id);
        },
      },
    });
    h.run({ type: "project.create", projectId: "p1", name: "app", path: h.scratchRoot });
    h.run({ type: "thread.create", threadId: "pa", projectId: "p1", title: "A", ...THREAD_DEFAULTS });
    await h.send("m1", "one", "pa");
    const first = h.read.activeTurn("pa")!.id;
    const s = h.session();
    s.end("completed");
    await endEntered.promise;
    s.emit({ type: "turn.started", turnId: "native-late", inputIds: [] });
    // Force-stop while the end save is still blocked: detaches the session and clears held events.
    const turnEnded = new Promise<void>((resolve) => {
      const off = h.orchestrator.onCommitted((events) => {
        if (!events.some((e) => e.type === "turn.completed" && e.payload.turnId === first)) return;
        off();
        resolve();
      });
    });
    h.run({ type: "turn.interrupt", threadId: "pa", turnId: h.read.activeTurn("pa")!.id });
    t.mock.timers.tick(20);
    await turnEnded;
    assert.equal(h.read.turn(first)?.status, "interrupted");
    assert.equal(h.sessions.endOverlapped(first), true);
    assert.deepEqual(saves, [first, `${first}:end`], "forced stop must not start a second end save");
    const waiting = h.sessions.endSaved(first);
    endGate.resolve();
    await waiting;
    await h.sessions.idle();
    assert.deepEqual(dropped, [`${first}:end`]);
    assert.deepEqual(saves, [first, `${first}:end`]);
  });

  test("a reminder whose mark as told is refused is not sent, and stays due", async () => {
    const h = await setup();
    h.run({ type: "project.create", projectId: "p1", name: "app", path: h.scratchRoot });
    h.run({ type: "thread.create", threadId: "pa", projectId: "p1", title: "A", ...THREAD_DEFAULTS });
    h.run({ type: "thread.create", threadId: "pb", projectId: "p1", title: "B", ...THREAD_DEFAULTS });
    h.run({ type: "files.recordTouches", threadId: "pa", turnId: null, source: "tool", paths: ["x.ts"] });
    h.run({ type: "files.recordTouches", threadId: "pb", turnId: null, source: "tool", paths: ["x.ts"] });
    const dispatch = h.orchestrator.dispatch.bind(h.orchestrator);
    h.orchestrator.dispatch = (envelope) => {
      if (envelope.command.type === "files.markConflictsNotified") throw new Error("disk full");
      return dispatch(envelope);
    };
    await h.send("m1", "go", "pb");
    assert.equal(h.session().turns[0]?.text, "go");
    assert.equal(h.read.dueFileConflicts("pb").length, 1);
  });

  test("told once before the user's words, never stored in the history; slash commands go as they are", async () => {
    const h = await setup();
    h.run({ type: "project.create", projectId: "p1", name: "app", path: h.scratchRoot });
    h.run({ type: "thread.create", threadId: "pa", projectId: "p1", title: "Fix login", ...THREAD_DEFAULTS });
    h.run({ type: "thread.create", threadId: "pb", projectId: "p1", title: "Refactor", ...THREAD_DEFAULTS });
    h.run({ type: "files.recordTouches", threadId: "pa", turnId: null, source: "tool", paths: ["src/auth.ts"] });
    h.run({ type: "files.recordTouches", threadId: "pb", turnId: null, source: "tool", paths: ["src/auth.ts"] });
    await h.send("m1", "/compact", "pb");
    assert.equal(h.session().turns[0]?.text, "/compact", "a slash command stays the message's first word");
    assert.equal(h.session().turns[0]?.conflictReminder, undefined);
    h.session().reply("done");
    await h.sessions.idle();
    await h.send("m2", "carry on", "pb");
    assert.equal(h.session().turns[1]?.text, "carry on");
    assert.equal(
      h.session().turns[1]?.conflictReminder,
      '[Suco: file src/auth.ts was recently modified by conversation "Fix login"]',
    );
    assert.deepEqual(h.read.dueFileConflicts("pb"), []);
    assert.equal(h.read.dueFileConflicts("pa").length, 1, "the other side is told in its own next turn");
    h.session().reply("ok");
    await h.sessions.idle();
    await h.send("m3", "and again", "pb");
    assert.equal(h.session().turns[2]?.text, "and again", "told once");
    assert.equal(h.session().turns[2]?.conflictReminder, undefined, "told once");
    const said = h
      .items("pb")
      .filter((i) => i.kind === "user_message")
      .map((i) => ("text" in i ? i.text : ""));
    assert.deepEqual(said, ["/compact", "carry on", "and again"], "the history keeps the user's words only");
  });
});

describe("cross-provider handoff", () => {
  test("a new provider gets the whole thread; going back resumes with only what it missed", async () => {
    const h = await setup({ codex: {} });
    await h.send("m1", "the codeword is MANGO");
    h.session().reply("noted");
    await h.sessions.idle();
    await h.send("m2", "and the budget is 7342");
    h.session().reply("ok");
    await h.sessions.idle();
    assert.equal(
      h.session().turns.every((t) => t.handoff === undefined),
      true,
      "same provider: nothing to hand off",
    );

    switchTo(h, CODEX);
    await h.send("m3", "what was the codeword?");
    const codex = codexSession(h);
    assert.equal(codex.input.resume, null);
    const full = handedOff(codex)!;
    for (const text of [
      "[r1] user: the codeword is MANGO",
      "[r2] reply (claude/fake-model): noted",
      "[r4] reply (claude/fake-model): ok",
    ]) {
      assert.ok(full.includes(text), `${text} in\n${full}`);
    }
    assert.ok(!full.includes("what was the codeword"), "the turn's own message is not history");
    assert.equal(codex.turns[0]?.text, "what was the codeword?");
    const handedTurn = h.read.activeTurn("t1")!;
    assert.deepEqual(
      { ...h.read.turn(handedTurn.id)?.handoff, tokens: 0 },
      { mode: "full", records: 4, omitted: 0, tokens: 0, after: 0, through: 4, uncertain: true, fromParent: false },
      "pending until the provider answers",
    );
    codex.reply("MANGO");
    assert.equal(h.read.turn(handedTurn.id)?.handoff?.uncertain, false);
    await h.sessions.idle();

    switchTo(h, TEST_MODEL);
    await h.send("m4", "anything new?");
    const claude = h.session(1);
    assert.equal(claude.input.resume, h.session(0).nativeThreadId, "resumes its own conversation");
    const delta = handedOff(claude)!;
    assert.ok(
      delta.includes("[r5] user: what was the codeword?") && delta.includes("[r6] reply (codex/gpt): MANGO"),
      delta,
    );
    assert.ok(!delta.includes("[r1]"), "nothing it saw itself");
    assert.equal(h.read.turn(h.read.activeTurn("t1")!.id)?.handoff?.mode, "delta");
    claude.reply("no");
    await h.sessions.idle();

    await h.send("m5", "thanks");
    assert.equal(h.session(1).turns.at(-1)?.handoff, undefined, "caught up: nothing more");
  });

  test("after /clear only what came since is handed off", async () => {
    const h = await setup({ codex: {} });
    await h.send("m1", "OLD SECRET");
    h.session().reply("ok");
    await h.sessions.idle();
    h.run({ type: "thread.clearContext", threadId: "t1" });
    await h.sessions.idle();
    await h.send("m2", "fresh start");
    h.session(1).reply("hi");
    await h.sessions.idle();
    switchTo(h, CODEX);
    await h.send("m3", "go on");
    const text = handedOff(codexSession(h))!;
    assert.ok(text.includes("fresh start") && !text.includes("OLD SECRET"), text);
  });

  test("a conversation the provider no longer has: a new one with the whole thread", async () => {
    const h = await setup({ codex: {} });
    await h.send("m1", "remember PELICAN");
    h.session().reply("ok");
    await h.sessions.idle();
    switchTo(h, CODEX);
    await h.send("m2", "hi codex");
    codexSession(h).reply("hello");
    await h.sessions.idle();
    h.adapter.options.unresumable = [h.session(0).nativeThreadId];
    switchTo(h, TEST_MODEL);
    await h.send("m3", "back");
    const claude = h.session(1);
    assert.equal(claude.input.resume, null);
    const text = handedOff(claude)!;
    assert.ok(text.includes("remember PELICAN") && text.includes("hello"), text);
    assert.equal(h.read.turn(h.read.activeTurn("t1")!.id)?.handoff?.mode, "full");
    assert.equal(h.read.nativeThreadId("t1", "claude"), claude.nativeThreadId);
    assert.ok(h.logs.some((l) => l.includes("cannot resume")));
  });

  test("read-only MCP status never replaces a non-Codex conversation on ResumeUnavailable, and real open failures never fall back", async () => {
    const h = await setup();
    await h.send("m1", "remember PELICAN");
    const original = h.session(0).nativeThreadId;
    h.session(0).reply("ok");
    await h.sessions.idle();
    await h.sessions.closeIdleProviderSessions("claude");
    await h.sessions.idle();

    // 1. Read-only MCP status must not fall back to a fresh session on ResumeUnavailable.
    h.adapter.options.unresumable = [original];
    await assert.rejects(h.sessions.mcpStatus("t1"), /no conversation/);
    assert.equal(h.read.nativeThreadId("t1", "claude"), original, "read-only query kept existing binding");
    assert.equal(h.adapter.sessions.length, 1);

    // 2. Non-ResumeUnavailable open error (e.g. transport/auth) fails the turn instead of falling back to fresh.
    h.adapter.options.unresumable = undefined;
    h.adapter.options.openError = new Error("auth expired");
    await h.send("m2", "continue");
    assert.equal(h.adapter.sessions.length, 1);
    assert.equal(
      h.read.nativeThreadId("t1", "claude"),
      original,
      "binding preserved across non-ResumeUnavailable failure",
    );
    const failed = h.read.turnsFrom("t1").at(-1)!;
    assert.equal(failed.status, "failed");
    assert.match(failed.error ?? "", /auth expired/);

    // 3. Clearing the real error resumes the original native conversation (not mis-downgraded).
    h.adapter.options.openError = undefined;
    await h.send("m3", "retry");
    assert.equal(h.session(1).input.resume, original);
    h.session(1).reply("resumed");
    await h.sessions.idle();
  });

  test("a slash command that cannot carry the package leaves it for the next message", async () => {
    const h = await setup({ inlineHandoff: true, codex: {} });
    await h.send("m1", "start");
    h.session().reply("ok");
    await h.sessions.idle();
    switchTo(h, CODEX);
    await h.send("m2", "codex part");
    codexSession(h).reply("CODEX SAID THIS");
    await h.sessions.idle();
    switchTo(h, TEST_MODEL);
    await h.send("m3", "/compact");
    const claude = h.session(1);
    assert.equal(claude.turns[0]?.handoff, undefined);
    claude.reply("compacted");
    await h.sessions.idle();
    await h.send("m4", "continue");
    const text = handedOff(claude)!;
    assert.ok(text.includes("CODEX SAID THIS"), text);
  });

  test("a conversation too full for the package starts anew with the whole thread", async () => {
    const h = await setup({ codex: {} });
    await h.send("m1", "first");
    const s = h.session();
    s.emit({ type: "message.completed", turnId: s.turnId!, itemId: "r", text: "ok" });
    s.turnId = null;
    s.emit({
      type: "turn.completed",
      turnId: "fake-turn-1",
      status: "completed",
      error: null,
      usage: { inputTokens: 1, cachedInputTokens: 0, outputTokens: 1, contextTokens: 9_000, contextWindow: 10_000 },
    });
    await h.sessions.idle();
    switchTo(h, CODEX);
    await h.send("m2", `long ${"x".repeat(8_000)}`);
    codexSession(h).reply("y".repeat(4_000));
    await h.sessions.idle();
    switchTo(h, TEST_MODEL);
    await h.send("m3", "back");
    const claude = h.session(1);
    assert.equal(claude.input.resume, null);
    assert.equal(h.read.turn(h.read.activeTurn("t1")!.id)?.handoff?.mode, "full");
  });

  test("/clear, then the same provider: its own turns are never handed back to it", async () => {
    const h = await setup();
    await h.send("m1", "old");
    h.session().reply("ok");
    await h.sessions.idle();
    h.run({ type: "thread.clearContext", threadId: "t1" });
    await h.sessions.idle();
    await h.send("m2", "fresh");
    h.session(1).reply("hi");
    await h.sessions.idle();
    await h.send("m3", "again");
    assert.equal(h.session(1).turns.at(-1)?.handoff, undefined);
  });

  test("after a slash command, the next package has only what the conversation missed, not its own turn", async () => {
    const h = await setup({ inlineHandoff: true, codex: {} });
    await h.send("m1", "start");
    h.session().reply("ok");
    await h.sessions.idle();
    switchTo(h, CODEX);
    await h.send("m2", "codex part");
    codexSession(h).reply("CODEX SAID THIS");
    await h.sessions.idle();
    switchTo(h, TEST_MODEL);
    await h.send("m3", "/compact");
    h.session(1).reply("CLAUDE COMPACTED");
    await h.sessions.idle();
    await h.send("m4", "continue");
    const text = handedOff(h.session(1))!;
    assert.ok(text.includes("CODEX SAID THIS"), text);
    assert.ok(!text.includes("CLAUDE COMPACTED") && !text.includes("/compact"), text);
  });

  test("injected ahead of the turn: a stop during the injection keeps the turn from starting", async () => {
    const prepareEntered = deferred();
    const prepareGate = deferred();
    const h = await setup({
      codex: {
        injectHandoff: true,
        prepareGate: async () => {
          prepareEntered.resolve();
          await prepareGate.promise;
        },
      },
    });
    await h.send("m1", "start");
    h.session().reply("ok");
    await h.sessions.idle();
    switchTo(h, CODEX);
    h.run({ type: "thread.sendMessage", threadId: "t1", messageId: "m2", text: "go" });
    await prepareEntered.promise;
    h.run({ type: "turn.interrupt", threadId: "t1", turnId: h.read.activeTurn("t1")!.id });
    prepareGate.resolve();
    await h.sessions.idle();
    const codex = codexSession(h);
    assert.equal(codex.injected.length, 1);
    assert.equal(codex.turns.length, 0, "no turn after the stop");
    assert.equal(h.read.history("t1", null, 10).turns[1]?.status, "interrupted");
  });

  test("injected but the turn refused: the conversation keeps it and is not handed it again", async () => {
    let refuse = true;
    const h = await setup({
      codex: {
        injectHandoff: true,
        startTurnGate: async () => {
          if (refuse) throw new Error("refused");
        },
      },
    });
    await h.send("m1", "remember MANGO");
    h.session().reply("ok");
    await h.sessions.idle();
    switchTo(h, CODEX);
    await h.send("m2", "first try");
    const codex = codexSession(h);
    assert.equal(codex.injected.length, 1);
    assert.equal(h.read.history("t1", null, 10).turns[1]?.status, "failed");
    refuse = false;
    await h.send("m3", "second try");
    const second = codex.injected.slice(1).map((p) => p.records.map((r) => r.text).join("\n"));
    assert.ok(
      second.every((text) => !text.includes("remember MANGO")),
      second.join("\n---\n"),
    );
  });

  test("a turn that ends before its handoff is recorded still counts as seen", async () => {
    // Inline (Claude-like): the package is recorded once startTurn returns, here after the turn already ended.
    const h = await setup({ codex: { onTurn: (session) => session.reply("CODEX REPLY") } });
    await h.send("m1", "a");
    h.session().reply("ok");
    await h.sessions.idle();
    switchTo(h, CODEX);
    await h.send("m2", "b");
    await h.sessions.idle();
    const turn = h.read.history("t1", null, 10).turns[1]!;
    assert.equal(turn.status, "completed");
    assert.equal(turn.handoff?.records, 2);
    await h.send("m3", "c");
    assert.equal(codexSession(h).turns.at(-1)?.handoff, undefined, "nothing more to hand off to codex");
  });

  test("a slash command on a nearly full conversation still goes to that conversation", async () => {
    const h = await setup({ inlineHandoff: true, codex: {} });
    await h.send("m1", "first");
    const s = h.session();
    s.emit({ type: "message.completed", turnId: s.turnId!, itemId: "r", text: "ok" });
    s.turnId = null;
    s.emit({
      type: "turn.completed",
      turnId: "fake-turn-1",
      status: "completed",
      error: null,
      usage: { inputTokens: 1, cachedInputTokens: 0, outputTokens: 1, contextTokens: 9_000, contextWindow: 10_000 },
    });
    await h.sessions.idle();
    switchTo(h, CODEX);
    await h.send("m2", `long ${"x".repeat(8_000)}`);
    codexSession(h).reply("y".repeat(4_000));
    await h.sessions.idle();
    switchTo(h, TEST_MODEL);
    await h.send("m3", "/compact");
    assert.equal(h.session(1).input.resume, s.nativeThreadId, "the conversation to compact");
  });

  test("a package the provider never confirmed: that conversation is not resumed again", async () => {
    let unknown = true;
    const h = await setup({
      codex: {
        injectHandoff: true,
        prepareGate: async () => {
          if (unknown) throw new HandoffDeliveryUnknown("timed out");
        },
      },
    });
    await h.send("m1", "a");
    h.session().reply("ok");
    await h.sessions.idle();
    switchTo(h, CODEX);
    await h.send("m2", "b");
    const first = codexSession(h);
    assert.equal(h.read.history("t1", null, 10).turns[1]?.status, "failed");
    assert.equal(first.closed, true);
    unknown = false;
    await h.send("m3", "c");
    const second = codexSession(h, 1);
    assert.equal(second.input.resume, null, "a new conversation");
    assert.equal(h.read.turn(h.read.activeTurn("t1")!.id)?.handoff?.mode, "full");
  });

  test("a conversation left unconfirmed is not reused through an MCP call either", async () => {
    let unknown = true;
    const h = await setup({
      codex: {
        injectHandoff: true,
        prepareGate: async () => {
          if (unknown) throw new HandoffDeliveryUnknown("timed out");
        },
      },
    });
    await h.send("m1", "FIRST");
    h.session().reply("ok");
    await h.sessions.idle();
    switchTo(h, CODEX);
    await h.send("m2", "b");
    unknown = false;
    const previous = h.read.nativeThreadId("t1", "codex");
    await assert.rejects(h.sessions.mcpStatus("t1"), /unconfirmed Codex handoff/);
    assert.equal(h.read.nativeThreadId("t1", "codex"), previous, "only a write may replace the binding");
    assert.equal(h.codex!.sessions.length, 1);
    await h.send("m3", "c");
    const last = h.codex!.sessions.at(-1)!;
    assert.equal(last.input.resume, null, "a new conversation");
    assert.ok(
      handedOff(last)?.includes("FIRST") ?? last.injected.at(-1)?.records.some((r) => r.text.includes("FIRST")),
    );
    assert.equal(h.read.turn(h.read.activeTurn("t1")!.id)?.handoff?.mode, "full");
  });

  test("a package taken but not recorded as taken: that conversation is not handed it again", async () => {
    const h = await setup({ codex: { injectHandoff: true } });
    await h.send("m1", "FIRST");
    h.session().reply("ok");
    await h.sessions.idle();
    switchTo(h, CODEX);
    const dispatch = h.orchestrator.dispatch.bind(h.orchestrator);
    let failConfirm = true;
    h.orchestrator.dispatch = (envelope) => {
      const c = envelope.command;
      if (failConfirm && c.type === "turn.markHandoff" && c.handoff && !c.handoff.uncertain) {
        failConfirm = false;
        throw new Error("disk full");
      }
      return dispatch(envelope);
    };
    await h.send("m2", "b");
    assert.equal(h.read.history("t1", null, 10).turns[1]?.status, "failed");
    await h.send("m3", "c");
    const sessions = h.codex!.sessions;
    assert.equal(sessions.length, 2);
    assert.equal(sessions[1]!.input.resume, null);
    assert.equal(sessions[0]!.injected.length, 1, "the first conversation got it once");
  });

  test("after a slash command, the first message with the backlog checks the window too", async () => {
    const h = await setup({ inlineHandoff: true, codex: {} });
    await h.send("m1", "first");
    const s = h.session();
    s.emit({ type: "message.completed", turnId: s.turnId!, itemId: "r", text: "ok" });
    s.turnId = null;
    s.emit({
      type: "turn.completed",
      turnId: "fake-turn-1",
      status: "completed",
      error: null,
      usage: { inputTokens: 1, cachedInputTokens: 0, outputTokens: 1, contextTokens: 9_000, contextWindow: 10_000 },
    });
    await h.sessions.idle();
    switchTo(h, CODEX);
    await h.send("m2", `long ${"x".repeat(8_000)}`);
    codexSession(h).reply("y".repeat(4_000));
    await h.sessions.idle();
    switchTo(h, TEST_MODEL);
    await h.send("m3", "/help");
    h.session(1).end("completed");
    await h.sessions.idle();
    await h.send("m4", "now the backlog");
    const last = h.adapter.sessions.at(-1)!;
    assert.equal(last.input.resume, null, "a new conversation for the backlog");
    assert.equal(h.read.turn(h.read.activeTurn("t1")!.id)?.handoff?.mode, "full");
  });

  test("an inline package stays pending until the provider shows it has the message", async () => {
    const h = await setup({ codex: {} });
    await h.send("m1", "FIRST");
    h.session().reply("ok");
    await h.sessions.idle();
    switchTo(h, CODEX);
    await h.send("m2", "b");
    const turnId = h.read.activeTurn("t1")!.id;
    assert.equal(h.read.turn(turnId)?.handoff?.uncertain, true, "queued, not yet seen");
    codexSession(h).emit({ type: "message.delta", turnId: codexSession(h).turnId!, itemId: "x", text: "hi" });
    assert.equal(h.read.turn(turnId)?.handoff?.uncertain, false);
  });

  test("an inline package whose turn ends without output stays pending: that conversation is not resumed", async () => {
    const h = await setup({ codex: {} });
    await h.send("m1", "FIRST");
    h.session().reply("ok");
    await h.sessions.idle();
    switchTo(h, CODEX);
    await h.send("m2", "b");
    codexSession(h).end("failed", "crashed");
    await h.sessions.idle();
    await h.send("m3", "c");
    const last = h.codex!.sessions.at(-1)!;
    assert.equal(last.input.resume, null);
    assert.ok(handedOff(last)?.includes("FIRST"));
  });

  test("a read cut short counts every kind of record it leaves out, plans included", async () => {
    const h = await setup();
    await h.send("m1", "request");
    const s = h.session();
    void s.ask("p1", { kind: "plan_approval", plan: "the plan" });
    for (let i = 0; i < 4; i++) {
      s.emit({ type: "message.completed", turnId: s.turnId!, itemId: `a${i}`, text: `reply ${i}` });
    }
    s.end("completed");
    await h.sessions.idle();
    const source = h.read.handoffSource("t1", null, 0, 100, 3);
    // 6 candidates (request, 4 replies): the newest 3 read, the request brought along, the plan counted.
    assert.deepEqual(
      source.items.map((i) => i.ordinal),
      [1, 4, 5, 6],
    );
    assert.equal(source.requests.length, 0);
    assert.deepEqual(source.older, { count: 2, items: { from: 1, to: 3 }, errors: null });
  });

  test("a flood of bookkeeping tool calls does not push the latest request out of the package", async () => {
    const h = await setup({ codex: {} });
    await h.send("m1", "first request");
    h.session().reply("OLD REPLY");
    await h.sessions.idle();
    await h.send("m2", "LATEST REQUEST");
    const s = h.session();
    for (let i = 0; i < 2_100; i++) {
      s.emit({
        type: "tool.completed",
        turnId: s.turnId!,
        itemId: `ts${i}`,
        tool: { kind: "other", name: "ToolSearch", input: {} },
        status: "completed",
        output: null,
      });
    }
    s.reply("done");
    await h.sessions.idle();
    switchTo(h, CODEX);
    await h.send("m3", "go");
    const text = handedOff(codexSession(h))!;
    assert.ok(text.includes("LATEST REQUEST") && text.includes("OLD REPLY"), text);
    assert.match(text, /nothing omitted/);
  });

  test("guest turns use the tighter 6k handoff budget while main switches keep the 16k budget", async () => {
    const h = await setup({ codex: {} });
    // Build ~12k estimated tokens of history (each reply ~800 tokens: 3200 ASCII chars).
    for (let i = 1; i <= 15; i++) {
      await h.send(`m${i}`, `question ${i}`);
      h.session().reply(`answer ${i} ${"a".repeat(3_200)}`);
      await h.sessions.idle();
    }

    // 1. Guest reply ("直接回复"): packed within 6k tokens and leaves older records omitted with thread_read index.
    const guestMsg = "guest-1";
    h.orchestrator.dispatch({
      commandId: `cmd-${guestMsg}`,
      command: {
        type: "thread.sendMessage",
        threadId: "t1",
        messageId: guestMsg,
        text: "quick opinion",
        modelOverride: CODEX,
      },
    });
    await h.sessions.idle();
    const guestTurn = h.read.activeTurn("t1")!;
    assert.ok(guestTurn.guest !== null, "guest turn");
    assert.ok(guestTurn.handoff !== null, "guest turn received handoff");
    assert.ok(guestTurn.handoff.tokens <= 6_000, `guest handoff ${guestTurn.handoff.tokens} <= 6000`);
    assert.ok(guestTurn.handoff.omitted > 0, "guest handoff omits older turns beyond 6k");
    codexSession(h).reply("looks good");
    await h.sessions.idle();

    // 2. Main model switch to CODEX: gets the full 16k budget and carries significantly more history (> 6k tokens).
    switchTo(h, CODEX);
    await h.send("main-switch", "take over");
    const mainTurn = h.read.activeTurn("t1")!;
    assert.equal(mainTurn.guest, null, "main turn");
    assert.ok(mainTurn.handoff !== null, "main switch received handoff");
    assert.ok(mainTurn.handoff.tokens > 6_000, `main switch ${mainTurn.handoff.tokens} > 6000`);
    assert.ok(mainTurn.handoff.tokens <= 16_000, `main switch ${mainTurn.handoff.tokens} <= 16000`);
    assert.ok(mainTurn.handoff.records > guestTurn.handoff.records, "main switch carries more records than guest");
  });

  test("guest #outgrowsContext aligns with the 6k guest delta budget", async () => {
    const h = await setup({ codex: {} });
    await h.send("m1", "init");
    h.session().reply("ok");
    await h.sessions.idle();

    // First guest turn establishes a native codex guest conversation with tight context window (10k, 85% = 8500).
    h.orchestrator.dispatch({
      commandId: "cmd-g1",
      command: {
        type: "thread.sendMessage",
        threadId: "t1",
        messageId: "g1",
        text: "first guest",
        modelOverride: CODEX,
      },
    });
    await h.sessions.idle();
    const gSession = codexSession(h);
    const firstNative = gSession.nativeThreadId;
    gSession.emit({ type: "message.completed", turnId: gSession.turnId!, itemId: "gr1", text: "guest ok" });
    gSession.turnId = null;
    gSession.emit({
      type: "turn.completed",
      turnId: "fake-turn-1",
      status: "completed",
      error: null,
      // 3_000 used + 6_000 max guest delta > 8_500 (85% of 10_000); whereas 2_000 used + 6_000 <= 8_500.
      // Use 2_000 used so a 6k guest delta fits (<= 8_500) whereas a 16k delta (~10k) would overflow (> 8_500)!
      usage: { inputTokens: 1, cachedInputTokens: 0, outputTokens: 1, contextTokens: 2_000, contextWindow: 10_000 },
    });
    await h.sessions.idle();

    // Add ~10k tokens on main conversation while guest did not participate.
    for (let i = 2; i <= 14; i++) {
      await h.send(`m${i}`, `main ${i}`);
      h.adapter.sessions.at(-1)!.reply(`reply ${i} ${"b".repeat(3_200)}`);
      await h.sessions.idle();
    }

    // Second guest turn: with 6k guest budget, 2_000 + <=6_000 <= 8_500 -> resumes existing guest session as delta!
    // (If #outgrowsContext mistakenly used 16k, 2_000 + ~10_000 > 8_500 would have forced a fresh session.)
    h.orchestrator.dispatch({
      commandId: "cmd-g2",
      command: {
        type: "thread.sendMessage",
        threadId: "t1",
        messageId: "g2",
        text: "second guest",
        modelOverride: CODEX,
      },
    });
    await h.sessions.idle();
    const gTurn2 = h.read.activeTurn("t1")!;
    assert.equal(codexSession(h).nativeThreadId, firstNative, "resumed guest session because 6k delta fits");
    assert.equal(gTurn2.handoff?.mode, "delta");
    assert.ok(gTurn2.handoff!.tokens <= 6_000, `guest delta ${gTurn2.handoff!.tokens} <= 6000`);
  });
});

test("migration 8: turns that ran count as seen by the conversation still bound to their provider", () => {
  const db = new DatabaseSync(":memory:");
  try {
    migrate(db, MIGRATIONS.slice(0, 7));
    db.exec(`
      INSERT INTO turns (id, thread_id, ordinal, status, requested_by, model, created_at, started_at)
        VALUES ('a', 't', 1, 'completed', 'user', '{"provider":"claude","model":"m"}', 1, 1),
               ('b', 't', 2, 'failed', 'user', '{"provider":"claude","model":"m"}', 1, NULL);
      INSERT INTO provider_threads (thread_id, provider, native_thread_id, updated_at) VALUES ('t', 'claude', 'native-1', 1);
    `);
    migrate(db, MIGRATIONS);
    const rows = db.prepare("SELECT id, conversation FROM turns ORDER BY id").all();
    assert.deepEqual(
      rows.map((r) => ({ ...r })),
      [
        { id: "a", conversation: "native-1" },
        { id: "b", conversation: null },
      ],
    );
  } finally {
    db.close();
  }
});

test("replaying old events: a turn started before conversations were recorded runs in the one bound then", () => {
  const db = openDatabase(":memory:");
  try {
    const orchestrator = new Orchestrator(db);
    orchestrator.dispatch({
      commandId: "c1",
      command: { type: "thread.create", threadId: "t", projectId: null, title: "", ...THREAD_DEFAULTS },
    });
    orchestrator.dispatch({
      commandId: "c2",
      command: { type: "thread.sendMessage", threadId: "t", messageId: "m", text: "hi" },
    });
    const turnId = orchestrator.readModel.activeTurn("t")!.id;
    transaction(db, () => {
      project(db, {
        sequence: 1_000,
        type: "thread.nativeBound",
        occurredAt: 1,
        commandId: "x1",
        payload: { threadId: "t", provider: "claude", nativeThreadId: "native-1", guestModel: null },
      } as never);
      project(db, {
        sequence: 1_001,
        type: "turn.started",
        occurredAt: 2,
        commandId: "x2",
        payload: { threadId: "t", turnId, nativeTurnId: "n", startedAt: 2, conversation: null },
      } as never);
    });
    const row = db.prepare("SELECT conversation FROM turns WHERE id = ?").get(turnId) as { conversation: string };
    assert.equal(row.conversation, "native-1");
  } finally {
    db.close();
  }
});

const FABLE = { ...TEST_MODEL, model: "fable" };
/** Sends `text` for `model` to speak in one turn (`modelOverride`) and waits until the session acted on it. */
const sendTo = async (h: Harness, messageId: string, model: typeof TEST_MODEL, text = messageId) => {
  h.run({ type: "thread.sendMessage", threadId: "t1", messageId, text, modelOverride: model });
  await h.sessions.idle();
};
/** Ends the session's turn with a reply and the context use the provider reports. */
const replyUsing = (s: FakeSession, text: string, contextTokens: number, contextWindow: number) => {
  const turnId = s.turnId!;
  s.emit({ type: "message.completed", turnId, itemId: `${turnId}:reply`, text });
  s.turnId = null;
  s.emit({
    type: "turn.completed",
    turnId,
    status: "completed",
    error: null,
    usage: { inputTokens: 1, cachedInputTokens: 0, outputTokens: 1, contextTokens, contextWindow },
  });
};

describe("guests (one-turn model, ARCHITECTURE §7.1)", () => {
  test("same provider: a guest speaks in a conversation of its own, the thread's model stays, and back home it catches up", async () => {
    const h = await setup();
    await h.send("m1", "the codeword is MANGO");
    h.session(0).reply("noted");
    await h.sessions.idle();

    await sendTo(h, "m2", FABLE, "Fable, your view?");
    const guest = h.session(1);
    assert.equal(guest.input.resume, null, "never the thread's own conversation");
    assert.deepEqual(guest.input.selection, FABLE);
    assert.ok(h.session(0).closed, "the thread's session made way");
    assert.deepEqual(h.read.thread("t1")?.model, TEST_MODEL, "the thread's model stays");
    const turn = h.read.activeTurn("t1")!;
    assert.deepEqual([turn.model.model, turn.guest?.invitedBy, turn.guest?.chain], ["fable", "user", 0]);
    const full = handedOff(guest)!;
    assert.ok(full.includes("[r2] reply (claude/fake-model): noted"), full);
    assert.equal(h.read.turn(turn.id)?.handoff?.mode, "full");
    assert.deepEqual(h.read.guestThreads("t1"), [
      { provider: "claude", model: "fable", nativeThreadId: guest.nativeThreadId },
    ]);
    assert.equal(h.read.nativeThreadId("t1", "claude"), h.session(0).nativeThreadId, "the main binding is untouched");
    guest.reply("looks fine");
    await h.sessions.idle();

    await h.send("m3", "back to you");
    const home = h.session(2);
    assert.equal(home.input.resume, h.session(0).nativeThreadId, "resumes the thread's own conversation");
    assert.deepEqual(home.input.selection, TEST_MODEL);
    const delta = handedOff(home)!;
    assert.ok(delta.includes("[r3] user (to claude/fable, for this one reply): Fable, your view?"), delta);
    assert.ok(delta.includes("[r4] reply (claude/fable): looks fine"), delta);
    assert.ok(!delta.includes("[r1]"), "nothing it saw itself");
    home.reply("ok");
    await h.sessions.idle();

    await sendTo(h, "m4", FABLE, "again?");
    const again = h.session(3);
    assert.equal(again.input.resume, guest.nativeThreadId, "the guest's own conversation again");
    const catchUp = handedOff(again)!;
    assert.ok(catchUp.includes("[r5] user: back to you") && catchUp.includes("[r6] reply (claude/fake-model): ok"));
    assert.ok(!catchUp.includes("[r4]"), "nothing it said itself");
  });

  test("another provider as a guest: its conversation is a guest one, not the thread's for that provider", async () => {
    const h = await setup({ codex: {} });
    await h.send("m1", "hi");
    h.session(0).reply("hello");
    await h.sessions.idle();
    await sendTo(h, "m2", CODEX, "codex, thoughts?");
    const guest = codexSession(h);
    guest.reply("some");
    await h.sessions.idle();
    assert.equal(h.read.nativeThreadId("t1", "codex"), undefined, "no main codex conversation");
    assert.equal(h.read.nativeThreadId("t1", "codex", "gpt"), guest.nativeThreadId);

    // Switching the thread to codex for good starts its own codex conversation, not the guest's.
    switchTo(h, CODEX);
    await h.send("m3", "now you are the main model");
    const main = codexSession(h, 1);
    assert.equal(main.input.resume, null);
    assert.equal(h.read.nativeThreadId("t1", "codex"), main.nativeThreadId);
    assert.ok(handedOff(main)!.includes("[r4] reply (codex/gpt): some"));
  });

  test("/clear and deleting forget the guests' conversations too", async () => {
    const h = await setup();
    await sendTo(h, "m1", FABLE);
    h.session(0).reply("guest reply");
    await h.sessions.idle();
    assert.equal(h.read.guestThreads("t1").length, 1);
    h.run({ type: "thread.clearContext", threadId: "t1" });
    assert.deepEqual(h.read.guestThreads("t1"), []);
    await sendTo(h, "m2", FABLE);
    assert.equal(h.session(1).input.resume, null, "a new guest conversation after /clear");
    h.session(1).reply("again");
    await h.sessions.idle();
    assert.equal(h.read.guestThreads("t1").length, 1);
    h.run({ type: "thread.delete", threadId: "t1", confirmed: confirm(["t1"]) });
    assert.equal(h.db.prepare("SELECT count(*) AS n FROM guest_threads").get()?.n, 0);
  });

  test("context use is the conversation's own: a full guest does not make the thread's own start over", async () => {
    const h = await setup();
    await h.send("m1", "start");
    replyUsing(h.session(0), "ok", 100, 1_000);
    await h.sessions.idle();
    await sendTo(h, "m2", FABLE);
    replyUsing(h.session(1), "a long answer", 990, 1_000);
    await h.sessions.idle();
    await h.send("m3", "go on");
    assert.equal(h.session(2).input.resume, h.session(0).nativeThreadId, "resumed: its own use is low");
    assert.equal(h.read.turn(h.read.activeTurn("t1")!.id)?.handoff?.mode, "delta");
  });

  test("context use is the conversation's own: a nearly full thread conversation starts over though its guest is small", async () => {
    const h = await setup();
    await h.send("m1", "start");
    replyUsing(h.session(0), "ok", 999_990, 1_000_000);
    await h.sessions.idle();
    await sendTo(h, "m2", FABLE);
    replyUsing(h.session(1), "short", 10, 1_000_000);
    await h.sessions.idle();
    await h.send("m3", "go on");
    assert.equal(h.session(2).input.resume, null, "would overflow: a new conversation with the whole thread");
    assert.equal(h.read.turn(h.read.activeTurn("t1")!.id)?.handoff?.mode, "full");
  });

  test("same provider, the thread's model set for good: the open conversation takes it, a refusal fails the turn as said", async () => {
    let refuse: Error | null = null;
    const h = await setup({
      beforeSetModel: async () => {
        if (refuse) throw refuse;
      },
    });
    await h.send("m1", "start");
    h.session(0).reply("ok");
    await h.sessions.idle();
    switchTo(h, FABLE);
    await h.send("m2", "with fable now");
    assert.equal(h.adapter.sessions.length, 1, "no new conversation: setModel on the open one");
    assert.deepEqual(h.session(0).selection, FABLE);
    assert.equal(h.session(0).turns.at(-1)?.handoff, undefined, "nothing to hand over");
    h.session(0).reply("fine");
    await h.sessions.idle();

    refuse = new Error("model claude-small cannot hold this conversation: 300000 tokens > 200000 window");
    switchTo(h, { ...TEST_MODEL, model: "claude-small" });
    await h.send("m3", "and now?");
    const failed = h.read.latestTurn("t1")!;
    assert.equal(failed.status, "failed");
    assert.equal(failed.error, refuse.message, "the provider's own words");
  });

  test("steering: never into a turn of another speaker; a message for the running guest joins it", async () => {
    const h = await setup();
    await h.send("m1", "start");
    h.run({
      type: "thread.sendMessage",
      threadId: "t1",
      messageId: "g1",
      text: "fable?",
      steer: true,
      modelOverride: FABLE,
    });
    await h.sessions.idle();
    assert.equal(h.read.queueEntry("g1")?.steering, false, "waits for the turn instead");
    assert.throws(
      () => h.run({ type: "queue.sendNow", threadId: "t1", messageId: "g1" }),
      rejectedWith("steer_unsupported"),
    );
    h.session(0).reply("main done");
    await h.sessions.idle();
    const guest = h.session(1);
    assert.deepEqual(
      guest.turns.map((t) => t.inputId),
      ["g1"],
    );

    h.run({ type: "thread.sendMessage", threadId: "t1", messageId: "p1", text: "plain", steer: true });
    await h.sessions.idle();
    assert.equal(h.read.queueEntry("p1")?.steering, false, "a plain message does not go to the guest");
    h.run({
      type: "thread.sendMessage",
      threadId: "t1",
      messageId: "g2",
      text: "more",
      steer: true,
      modelOverride: FABLE,
    });
    await h.sessions.idle();
    assert.deepEqual(
      guest.steers.map((t) => t.inputId),
      ["g2"],
      "same guest: steered in",
    );
  });

  test("the thread's own model given as the override is a plain message", async () => {
    const h = await setup();
    await sendTo(h, "m1", TEST_MODEL);
    assert.equal(h.read.activeTurn("t1")?.guest, null);
    assert.equal(h.read.guestThreads("t1").length, 0);
  });

  test("a queued guest message keeps its model through edit, withdraw and undo, and a restart", async () => {
    const h = await setup();
    await h.send("m1", "start");
    await sendTo(h, "g1", FABLE, "for fable");
    h.run({ type: "queue.edit", threadId: "t1", messageId: "g1", text: "for fable, edited" });
    assert.equal(h.read.queueEntry("g1")?.guest?.model.model, "fable");
    const entry = h.read.queueEntry("g1")!;
    h.run({ type: "queue.remove", threadId: "t1", messageId: "g1" });
    h.run({
      type: "queue.restore",
      threadId: "t1",
      entries: [
        {
          messageId: "g1",
          text: entry.text,
          resources: [],
          references: [],
          position: entry.position,
          pauseReason: null,
          modelOverride: FABLE,
        },
      ],
    });
    assert.deepEqual(h.read.queueEntry("g1")?.guest, {
      model: FABLE,
      invitedBy: "user",
      inviter: null,
      fromTurnId: null,
      chain: 0,
      requestId: null,
      asOf: 0,
    });
    // A Host restart: the running turn ends, the queue waits; resumed, the guest message still goes to its model.
    h.run({ type: "host.recover" });
    assert.equal(h.read.queueEntry("g1")?.pauseReason, "host_restarted");
    h.run({ type: "queue.resume", threadId: "t1" });
    await h.sessions.idle();
    assert.deepEqual(h.read.activeTurn("t1")?.model, FABLE);
    assert.equal(h.adapter.sessions.at(-1)?.turns[0]?.text, "for fable, edited");
  });
});

test("no steer while it is unknown which turn would take it: a steer still unresolved after its turn ended", () => {
  const db = openDatabase(":memory:");
  try {
    const orchestrator = new Orchestrator(db);
    let n = 0;
    const run = (command: Command) => orchestrator.dispatch({ commandId: `c${++n}`, command });
    run({ type: "thread.create", threadId: "t", projectId: null, title: "", ...THREAD_DEFAULTS });
    run({ type: "thread.sendMessage", threadId: "t", messageId: "m", text: "hi" });
    run({ type: "thread.sendMessage", threadId: "t", messageId: "s", text: "steer", steer: true });
    assert.equal(orchestrator.readModel.queueEntry("s")?.steering, true);
    const turnId = orchestrator.readModel.activeTurn("t")!.id;
    run({ type: "turn.markCompleted", threadId: "t", turnId, status: "completed", error: null, usage: null });
    // The provider may still run "s" as a turn of its own, of whichever speaker its session has: this one waits.
    run({ type: "thread.sendMessage", threadId: "t", messageId: "p", text: "plain", steer: true });
    assert.equal(orchestrator.readModel.queueEntry("p")?.steering, false);
  } finally {
    db.close();
  }
});

test("SessionManager routes checklist.updated via turnsByNative (including /goal multi-turn merges) and drops unbound/stale updates", async () => {
  const h = await setup();
  await h.send("m1", "start work");
  const session = h.session(0);
  const sucoTurn1 = h.read.activeTurn("t1")!;
  const nativeTurn1 = sucoTurn1.nativeTurnId!;
  assert.ok(nativeTurn1);

  // Normal turn checklist update via established nativeTurnId binding.
  session.emit({
    type: "checklist.updated",
    turnId: nativeTurn1,
    steps: [{ title: "第一步", status: "in_progress" }],
    explanation: "规划中",
  });
  assert.equal(h.read.activeTurn("t1")?.checklist?.steps[0]?.title, "第一步");

  // Unbound native turnId is ignored (never mistakenly attached to active/starting turn).
  session.emit({
    type: "checklist.updated",
    turnId: "turn-unbound",
    steps: [{ title: "误绑定", status: "failed" }],
    explanation: null,
  });
  assert.equal(h.read.activeTurn("t1")?.checklist?.steps[0]?.title, "第一步");

  // `/goal` continuation starts a second native turn ("turn-goal-2") merged into the SAME Suco turn.
  session.emit({ type: "turn.started", turnId: "turn-goal-2", inputIds: [] });
  session.emit({
    type: "checklist.updated",
    turnId: "turn-goal-2",
    steps: [
      { title: "第一步", status: "completed" },
      { title: "第二步", status: "in_progress" },
    ],
    explanation: null,
  });
  assert.equal(h.read.turn(sucoTurn1.id)?.checklist?.steps.length, 2);
  assert.equal(h.read.turn(sucoTurn1.id)?.checklist?.steps[1]?.title, "第二步");

  // Complete turn 1: a late checklist.updated for nativeTurn1 must NOT overwrite or leak onto a later turn.
  session.reply("done");
  await h.sessions.idle();
  assert.equal(h.read.turn(sucoTurn1.id)?.status, "completed");

  const staleBefore = h.read.turn(sucoTurn1.id)?.checklist;
  session.emit({
    type: "checklist.updated",
    turnId: nativeTurn1,
    steps: [{ title: "迟到", status: "failed" }],
    explanation: null,
  });
  assert.deepEqual(h.read.turn(sucoTurn1.id)?.checklist, staleBefore);
});

test("SessionManager resolves effortOverrides per turn, records appliedEffort/effortSource on turn.started, and resets non-clearable sessions on non-null -> null", async () => {
  const h = await setup({
    discovery: {
      models: [
        {
          id: TEST_MODEL.model,
          label: "Opus 5.5",
          efforts: ["low", "medium", "high", "max"],
          defaultEffort: null,
          speeds: [],
          isDefault: true,
        },
      ],
      commands: [],
      plugins: null,
    },
  });

  // 1. No override: Claude model has unspecified default effort.
  await h.send("m1", "turn 1");
  assert.equal(h.session(0).selection.effort, null);
  const t1 = h.read.activeTurn("t1")!;
  assert.equal(t1.model.effort, null);
  assert.equal(t1.appliedEffort, null);
  assert.equal(t1.effortSource, "unspecified");
  h.session(0).reply("ok 1");
  await h.sessions.idle();

  // 2. Setting a provider override applies on the next turn even though thread.model.effort stays null.
  h.run({ type: "settings.update", patch: { effortOverrides: { claude: "high" } } });
  await h.send("m2", "turn 2");
  assert.equal(h.adapter.sessions.length, 1, "null -> non-null updates in place via setModel");
  assert.equal(h.session(0).selection.effort, "high");
  const t2 = h.read.activeTurn("t1")!;
  assert.equal(t2.model.effort, null, "requested ModelSelection.effort remains null");
  assert.equal(t2.appliedEffort, "high");
  assert.equal(t2.effortSource, "override_provider");
  h.session(0).reply("ok 2");
  await h.sessions.idle();

  // 3. Model-level override supersedes provider override.
  h.run({
    type: "settings.update",
    patch: { effortOverrides: { [`claude/${TEST_MODEL.model}`]: "max" } },
  });
  await h.send("m3", "turn 3");
  assert.equal(h.adapter.sessions.length, 1);
  assert.equal(h.session(0).selection.effort, "max");
  const t3 = h.read.activeTurn("t1")!;
  assert.equal(t3.appliedEffort, "max");
  assert.equal(t3.effortSource, "override_model");
  h.session(0).reply("ok 3");
  await h.sessions.idle();

  // 4. Revoking both overrides returns effort to null: session cannot clear effort in place, so underlying session resets cleanly.
  h.run({
    type: "settings.update",
    patch: { effortOverrides: { claude: null, [`claude/${TEST_MODEL.model}`]: null } },
  });
  await h.send("m4", "turn 4");
  assert.equal(h.adapter.sessions.length, 2, "non-null -> null resets underlying session when canClearEffort is false");
  assert.equal(h.session(0).closed, true);
  assert.equal(h.session(1).input.resume, h.session(0).nativeThreadId, "re-opened session resumes native conversation");
  assert.equal(h.session(1).selection.effort, null);
  const t4 = h.read.activeTurn("t1")!;
  assert.equal(t4.appliedEffort, null);
  assert.equal(t4.effortSource, "unspecified");
  h.session(1).reply("ok 4");
  await h.sessions.idle();
});

test("R1-4: revoking effortOverrides during checkpoint save reopens side chat runtime and recomputes handoff for the new native session", async () => {
  let resolveEntered!: () => void;
  const checkpointEntered = new Promise<void>((resolve) => {
    resolveEntered = resolve;
  });
  let releaseCheckpoint!: () => void;
  const checkpointGate = new Promise<void>((resolve) => {
    releaseCheckpoint = resolve;
  });
  let blockNextCheckpoint = false;
  const projectDir = makeTempDir("suco-r1-4-");
  cleanups.push(() => rmSync(projectDir, { recursive: true, force: true }));

  const h = await setup({
    discovery: {
      models: [
        {
          id: TEST_MODEL.model,
          label: "Opus 5.5",
          efforts: ["low", "medium", "high"],
          defaultEffort: null,
          speeds: [],
          isDefault: true,
        },
      ],
      commands: [],
      plugins: null,
    },
    checkpoints: {
      save: async () => {
        if (blockNextCheckpoint) {
          blockNextCheckpoint = false;
          resolveEntered();
          await checkpointGate;
        }
        return true;
      },
    },
  });

  // Create a project-bound main thread with one completed turn so the side chat has main context to carry.
  h.run({ type: "project.create", projectId: "p-r1-4", name: "Proj", path: projectDir });
  h.run({ type: "thread.create", threadId: "main-1", projectId: "p-r1-4", title: "Main", ...THREAD_DEFAULTS });
  await h.send("u1", "main context fact", "main-1");
  const mainSession = h.session(0);
  mainSession.reply("main reply fact");
  await h.sessions.idle();
  const mainTurns = h.read.turnsFrom("main-1");
  const lastMainTurn = mainTurns.at(-1)!;
  const lastMainItem = h.read.history("main-1", null, 100).items.at(-1)!;

  // Enable a non-null provider effort override and open a side chat on main-1.
  h.run({ type: "settings.update", patch: { effortOverrides: { claude: "high" } } });
  h.run({
    type: "side.open",
    threadId: "side-1",
    ownerThreadId: "main-1",
    anchor: {
      mainProvider: "claude",
      mainNativeId: mainSession.nativeThreadId,
      throughTurnId: lastMainTurn.id,
      claudeMessageUuid: null,
      codexLastTurnId: null,
      throughOrdinal: lastMainItem.ordinal,
      mainTurnRunning: false,
      mainRunningPrompt: null,
      runningTurnId: null,
      mainRunningPartial: null,
      contextAfter: null,
    },
  });

  // Side chat turn 1 runs with override "high".
  await h.send("s1", "side question 1", "side-1");
  const sideSession1 = h.adapter.sessions.find((s) => s.input.threadId === "side-1")!;
  assert.equal(sideSession1.selection.effort, "high");
  sideSession1.reply("side answer 1");
  await h.sessions.idle();

  // Side chat turn 2 blocks inside checkpoints.save: revoke the override while checkpoint is in flight!
  blockNextCheckpoint = true;
  h.run({ type: "thread.sendMessage", threadId: "side-1", messageId: "s2", text: "side question 2" });
  await checkpointEntered;

  h.run({ type: "settings.update", patch: { effortOverrides: { claude: null } } });
  releaseCheckpoint();
  await h.sessions.idle();

  // Runtime was reopened for the side chat with effort=null AND received freshly recomputed handoff bound to the NEW native session.
  const sideSessions = h.adapter.sessions.filter((s) => s.input.threadId === "side-1");
  assert.equal(sideSessions.length, 2, "side chat runtime reopened to clear non-null effort");
  const sideSession2 = sideSessions[1]!;
  assert.equal(sideSession1.closed, true);
  assert.equal(sideSession2.selection.effort, null);
  assert.notEqual(sideSession2.nativeThreadId, sideSession1.nativeThreadId);
  assert.equal(sideSession2.turns.length, 1);
  assert.ok(
    sideSession2.turns[0]!.handoff,
    "reopened side chat runtime must receive freshly recomputed handoff containing prior turns",
  );
  assert.match(
    sideSession2.turns[0]!.handoff!.records.map((r) => r.text).join("\n"),
    /side question 1/,
    "recomputed handoff carries side chat turn 1 into the new native session",
  );
  const turn2 = h.read.activeTurn("side-1")!;
  assert.equal(turn2.appliedEffort, null);
  assert.equal(turn2.effortSource, "unspecified");
  sideSession2.reply("side answer 2");
  await h.sessions.idle();
});

test("SessionManager updates originating turn spawn_agent in place when async subAgentActivity completion arrives after turn ends", async () => {
  const h = await setup();
  await h.send("m1", "spawn background subagent");
  const session = h.session(0);
  const turn1 = h.read.activeTurn("t1")!;
  const nativeTurn1 = turn1.nativeTurnId!;
  assert.ok(nativeTurn1);

  session.emit({
    type: "tool.completed",
    turnId: nativeTurn1,
    itemId: "spawn-1",
    status: "completed",
    output: null,
    tool: {
      kind: "other",
      name: "spawn_agent",
      input: {
        prompt: null,
        model: "gpt-6.1-terra",
        reasoningEffort: "medium",
        agentPath: "/root/bg",
        receiverThreadIds: ["sub-bg-1"],
        agentsStates: { "sub-bg-1": { status: "running", message: null } },
      },
    },
  });
  const beforeTools = h.read.turnToolItems(turn1.id);
  assert.equal(beforeTools.length, 1);
  const originalOrdinal = beforeTools[0]!.ordinal;

  // Complete turn 1 and start turn 2.
  session.reply("launched background worker");
  await h.sessions.idle();
  assert.equal(h.read.turn(turn1.id)?.status, "completed");

  await h.send("m2", "follow-up turn while subagent completes");
  const turn2 = h.read.activeTurn("t1")!;
  assert.notEqual(turn2.id, turn1.id);

  // Async completion for turn 1 arrives while turn 2 is active: updates turn 1's spawn_agent in place,
  // preserves ordinal, and adds zero items to turn 2.
  session.emit({
    type: "tool.completed",
    turnId: nativeTurn1,
    itemId: "subagent-completed-bg-1",
    status: "completed",
    output: null,
    tool: {
      kind: "other",
      name: "collab_completed",
      input: {
        prompt: null,
        model: null,
        agentPath: "/root/bg",
        eventAt: 555_000,
        receiverThreadIds: ["sub-bg-1"],
        agentsStates: { "sub-bg-1": { status: "completed", message: null } },
      },
    },
  });

  const afterTurn1Tools = h.read.turnToolItems(turn1.id);
  assert.equal(afterTurn1Tools.length, 1);
  assert.equal(afterTurn1Tools[0]!.ordinal, originalOrdinal);
  const updatedInput =
    afterTurn1Tools[0]!.tool.kind === "other" ? (afterTurn1Tools[0]!.tool.input as Record<string, unknown>) : {};
  assert.deepEqual(updatedInput.agentsStates, {
    "sub-bg-1": { status: "completed", message: null, eventAt: 555_000 },
  });
  assert.equal(h.read.turnToolItems(turn2.id).length, 0, "async completion must never attach to turn 2");

  // Unknown nativeTurnId is safely dropped (also never leaks into turn 2).
  session.emit({
    type: "tool.completed",
    turnId: "native-turn-does-not-exist",
    itemId: "subagent-completed-unknown",
    status: "completed",
    output: null,
    tool: {
      kind: "other",
      name: "collab_completed",
      input: {
        prompt: null,
        model: null,
        receiverThreadIds: ["sub-bg-1"],
        agentsStates: { "sub-bg-1": { status: "interrupted", message: null } },
      },
    },
  });
  assert.equal(h.read.turnToolItems(turn2.id).length, 0);

  session.reply("done turn 2");
  await h.sessions.idle();
});

describe("next prompt suggestions", () => {
  test("one on-demand sample of the completed native turn, never added to history", async () => {
    const h = await setup({ codex: {} });
    switchTo(h, CODEX);
    await h.send("m1");
    const s = h.codex!.sessions[0]!;
    const calls: string[] = [];
    Object.assign(s, {
      predictPrompt: async (id: string) => {
        calls.push(id);
        return "修复类型错误";
      },
    });
    const native = s.turnId;
    s.reply("Found errors");
    const live = () => h.sessions.liveState().sessions[0]!;
    const id = h.read.latestTurn("t1")!.id;
    assert.equal(live().predictionTurnId, id);
    h.sessions.predictPrompt("t1", "stale");
    assert.equal(calls.length, 0);
    h.sessions.predictPrompt("t1", id);
    h.sessions.predictPrompt("t1", id);
    await h.sessions.idle();
    assert.deepEqual(calls, [native]);
    assert.deepEqual(live().suggestion, { turnId: id, text: "修复类型错误" });
    assert.equal(live().predictionTurnId, undefined);
    assert.equal(h.items().length, 2);
    await h.send("m2");
    assert.equal(live().suggestion, null);
    await h.send("queued");
    s.reply("queued next");
    assert.equal(live().predictionTurnId, undefined);
  });

  for (const action of ["disable", "send", "clear"] as const) {
    test(`${action} cancels pending sampling and rejects stale replies`, async () => {
      const h = await setup({ codex: {} });
      switchTo(h, CODEX);
      await h.send("m1");
      const s = h.codex!.sessions[0]!;
      let release!: (text: string) => void;
      const result = new Promise<string>((resolve) => (release = resolve));
      let signal: AbortSignal | undefined;
      Object.assign(s, {
        predictPrompt: (_: string, stop: AbortSignal) => {
          signal = stop;
          return result;
        },
      });
      s.reply("done");
      h.sessions.predictPrompt("t1", h.read.latestTurn("t1")!.id);
      if (action === "disable") h.run({ type: "settings.update", patch: { promptSuggestions: false } });
      else if (action === "send") await h.send("m2");
      else h.run({ type: "thread.clearContext", threadId: "t1" });
      assert.ok(signal?.aborted);
      release("stale");
      await h.sessions.idle();
      assert.equal(h.sessions.liveState().sessions[0]?.suggestion, null);
    });
  }

  test("compaction events update in place and steer segmentation only splits text items", async () => {
    const h = await setup({ codex: {} });
    switchTo(h, CODEX);
    await h.send("m1", "work");
    const s = h.codex!.sessions[0]!;
    const nativeTurnId = s.turnId!;
    s.emit({ type: "compaction.started", turnId: nativeTurnId, itemId: "cmp-native" });
    s.emit({ type: "message.delta", turnId: nativeTurnId, itemId: "msg-1", text: "part 1" });
    await h.send("m2", "steered note");
    h.run({ type: "queue.sendNow", threadId: "t1", messageId: "m2" });
    await h.sessions.idle();
    s.emit({ type: "input.steered", turnId: nativeTurnId, inputId: "m2" });
    s.emit({ type: "compaction.completed", turnId: nativeTurnId, itemId: "cmp-native" });
    s.emit({ type: "message.delta", turnId: nativeTurnId, itemId: "msg-1", text: "part 2" });
    s.emit({ type: "message.completed", turnId: nativeTurnId, itemId: "msg-1", text: "part 1part 2" });
    s.emit({ type: "turn.completed", turnId: nativeTurnId, status: "completed", error: null, usage: null });
    await h.sessions.idle();

    const compactions = h.items().filter((i) => i.kind === "context_compaction");
    assert.equal(compactions.length, 1);
    assert.equal(compactions[0]!.status, "completed");
    const replies = h.items().filter((i) => i.kind === "assistant_message");
    assert.deepEqual(
      replies.map((r) => r.text),
      ["part 1", "part 2"],
    );
  });

  test("tool.completed persists adapter-declared deliverable images only when completed and keeps captures out of outputs", async () => {
    const h = await setup({ codex: {} });
    switchTo(h, CODEX);
    await h.send("m1", "capture and generate");
    const s = h.codex!.sessions[0]!;
    const nativeTurnId = s.turnId!;
    const pngBase64 = Buffer.from("89504e470d0a1a0a", "hex").toString("base64");
    const captureImg = [{ kind: "bytes" as const, base64: pngBase64 }];
    const deliverableImg = [{ kind: "bytes" as const, base64: pngBase64, role: "deliverable" as const }];

    s.emit({
      type: "tool.completed",
      turnId: nativeTurnId,
      itemId: "cua-shot",
      tool: { kind: "mcp", server: "cua_mcp", tool: "screenshot", input: {} },
      status: "completed",
      output: null,
      images: captureImg,
    });
    s.emit({
      type: "tool.completed",
      turnId: nativeTurnId,
      itemId: "failed-deliverable",
      tool: { kind: "other", name: "image_generation", category: "image", input: {} },
      status: "failed",
      output: null,
      images: deliverableImg,
    });
    s.emit({
      type: "tool.completed",
      turnId: nativeTurnId,
      itemId: "native-gen",
      tool: { kind: "other", name: "render_art", input: {} },
      status: "completed",
      output: null,
      images: deliverableImg,
    });

    const toolItems = h.items().filter((i) => i.kind === "tool_call");
    const refOf = (nativeId: string) => {
      const item = toolItems.find((i) => i.id.endsWith(`:${nativeId}`));
      const ref = item?.resources?.[0];
      assert.ok(ref && ref.kind === "artifact_revision", `expected artifact_revision for ${nativeId}`);
      return ref;
    };
    const shotRef = refOf("cua-shot");
    const failedRef = refOf("failed-deliverable");
    const nativeGenRef = refOf("native-gen");

    assert.equal(h.orchestrator.resources.artifact(shotRef.artifactId).role, "capture");
    assert.equal(h.orchestrator.resources.artifact(failedRef.artifactId).role, "capture");
    assert.equal(h.orchestrator.resources.artifact(nativeGenRef.artifactId).role, "deliverable");
    // Authorship remains `system` across all Host-captured tool images (not overloaded for role)
    assert.equal(h.orchestrator.resources.revision(shotRef.artifactId, shotRef.revisionId).authorKind, "system");
    assert.equal(
      h.orchestrator.resources.revision(nativeGenRef.artifactId, nativeGenRef.revisionId).authorKind,
      "system",
    );

    const uri = (r: typeof shotRef) => `suco://artifact/${r.artifactId}/${r.revisionId}`;
    s.emit({
      type: "message.completed",
      turnId: nativeTurnId,
      itemId: "reply-1",
      text: `![shot](${uri(shotRef)})\n![failed](${uri(failedRef)})\n![gen](${uri(nativeGenRef)})`,
    });
    s.emit({ type: "turn.completed", turnId: nativeTurnId, status: "completed", error: null, usage: null });
    await h.sessions.idle();

    assert.deepEqual(
      h.orchestrator.resources.outputs("t1").map((row) => row.ref.revisionId),
      [nativeGenRef.revisionId],
    );
  });
});

test("M3: replaying a zero-binding assistant message or backfilling phase on a segmented item never resurrects bindings or creates new pins", async () => {
  const h = await setup({ codex: {} });
  switchTo(h, CODEX);
  const resources = h.orchestrator.resources;
  const png = Buffer.from(
    "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082",
    "hex",
  );

  // Create another thread holding an artifact inaccessible to t1 at first.
  h.run({ type: "thread.create", threadId: "other", projectId: null, title: "Other", ...THREAD_DEFAULTS });
  const otherUpload = resources.stageArtifact(png, "agent");
  const otherParams = {
    commandId: "m3-other-secret",
    threadId: "other",
    title: "secret.png",
    kind: "image" as const,
    draft: { entryPath: "secret.png", entries: [{ path: "secret.png", mime: "image/png", upload: otherUpload }] },
  };
  const otherImg = resources.publish(otherParams, h.orchestrator.identity("agent", otherParams), "agent");
  const secretHandle = resources.formatShortRef(otherImg)!;

  const ws = h.read.requireWorkspace(h.read.thread("t1")!.workspaceId);
  mkdirSync(ws.path, { recursive: true });
  const lateFilePath = join(ws.path, "late.png");

  await h.send("m1", "check");
  const s = h.codex!.sessions[0]!;
  const nativeTurnId = s.turnId!;

  // 1. Direct replay of a zero-binding assistant message (both unauthorized short ref and missing workspace file).
  const zeroText = `See [secret](${secretHandle}) and ![late](late.png)`;
  s.emit({ type: "message.completed", turnId: nativeTurnId, itemId: "zero-msg", text: zeroText });
  const turnId = h.read.activeTurn("t1")!.id;
  const zeroItemId = `${turnId}:zero-msg`;
  const beforeReplay = h.read.item(zeroItemId);
  assert.ok(beforeReplay && beforeReplay.kind === "assistant_message");
  assert.equal(beforeReplay.resources, undefined);
  assert.deepEqual(beforeReplay.failedAssets, [{ target: secretHandle, reason: "outside_scope" }]);

  // 2. Segmented message: stream segment 1 (zero-binding, no phase), split on steer.
  const segText = `Part 1 [secret](${secretHandle}) ![late](late.png)`;
  s.emit({ type: "message.delta", turnId: nativeTurnId, itemId: "seg-msg", text: segText });
  await h.send("m-steer", "steer now");
  h.run({ type: "queue.sendNow", threadId: "t1", messageId: "m-steer" });
  await h.sessions.idle();
  s.emit({ type: "input.steered", turnId: nativeTurnId, inputId: "m-steer" });
  const seg1Id = `${turnId}:seg-msg`;
  const seg1Before = h.read.item(seg1Id);
  assert.ok(seg1Before && seg1Before.kind === "assistant_message");
  assert.equal(seg1Before.phase, undefined);
  assert.equal(seg1Before.resources, undefined);
  assert.deepEqual(seg1Before.failedAssets, [{ target: secretHandle, reason: "outside_scope" }]);

  // Now create late.png AND grant t1 read access to otherImg via an edit pin!
  writeFileSync(lateFilePath, png);
  h.db
    .prepare("INSERT INTO resource_edit_pins (thread_id, resource_key, ref, expires_at) VALUES (?, ?, ?, ?)")
    .run(
      "t1",
      JSON.stringify([resources.environmentId, "artifact_revision", otherImg.revisionId]),
      JSON.stringify(otherImg),
      Date.now() + 60_000,
    );
  const itemPinsBefore = (
    h.db.prepare("SELECT count(*) AS n FROM resource_pins WHERE thread_id = 't1' AND owner_kind = 'item'").get() as {
      n: number;
    }
  ).n;

  // Replay the exact same zero-binding itemId + text, AND complete seg-msg with phase: "final" (backfilling seg1).
  s.emit({ type: "message.completed", turnId: nativeTurnId, itemId: "zero-msg", text: zeroText });
  s.emit({ type: "message.delta", turnId: nativeTurnId, itemId: "seg-msg", text: "Part 2 plain" });
  s.emit({
    type: "message.completed",
    turnId: nativeTurnId,
    itemId: "seg-msg",
    text: `${segText}Part 2 plain`,
    phase: "final",
  });
  s.emit({ type: "turn.completed", turnId: nativeTurnId, status: "completed", error: null, usage: null });
  await h.sessions.idle();

  const afterReplay = h.read.item(zeroItemId);
  assert.ok(afterReplay && afterReplay.kind === "assistant_message");
  assert.equal(afterReplay.resources, undefined);
  assert.deepEqual(afterReplay.failedAssets, [{ target: secretHandle, reason: "outside_scope" }]);

  const seg1After = h.read.item(seg1Id);
  assert.ok(seg1After && seg1After.kind === "assistant_message");
  assert.equal(seg1After.phase, "final");
  assert.equal(seg1After.resources, undefined);
  assert.deepEqual(seg1After.failedAssets, [{ target: secretHandle, reason: "outside_scope" }]);

  const itemPinsAfter = (
    h.db.prepare("SELECT count(*) AS n FROM resource_pins WHERE thread_id = 't1' AND owner_kind = 'item'").get() as {
      n: number;
    }
  ).n;
  assert.equal(itemPinsAfter, itemPinsBefore, "no new item resource_pins created on replay or phase backfill");
});

test("M5: queue.edit incrementally updates inlineAssets/failedAssets/pins and queue.restore recovers trusted undo bindings without resurrecting unbound refs", async () => {
  const h = await setup();
  const resources = h.orchestrator.resources;
  const png = Buffer.from(
    "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082",
    "hex",
  );
  h.run({ type: "thread.create", threadId: "other", projectId: null, title: "Other", ...THREAD_DEFAULTS });

  await h.send("m1", "keep turn 1 busy");
  const turn1 = h.read.activeTurn("t1")!;
  const refA = resources.saveImageSync({ threadId: "t1", turnId: turn1.id }, "a", png, "deliverable")!;
  const refB = resources.saveImageSync({ threadId: "t1", turnId: turn1.id }, "b", png, "deliverable")!;
  const uploadC = resources.stageArtifact(png, "agent");
  const paramsC = {
    commandId: "m5-other-c",
    threadId: "other",
    title: "c.png",
    kind: "image" as const,
    draft: { entryPath: "c.png", entries: [{ path: "c.png", mime: "image/png", upload: uploadC }] },
  };
  const refC = resources.publish(paramsC, h.orchestrator.identity("agent", paramsC), "agent");
  const shortA = resources.formatShortRef(refA)!;
  const shortB = resources.formatShortRef(refB)!;
  const shortC = resources.formatShortRef(refC)!;

  const queuePinRevs = (entryId: string) =>
    (
      h.db
        .prepare(
          "SELECT json_extract(ref_json, '$.revisionId') AS rev FROM resource_pins WHERE thread_id = 't1' AND owner_kind = 'queue' AND owner_id = ? ORDER BY rev",
        )
        .all(entryId) as { rev: string }[]
    ).map((r) => r.rev);

  // 1. Queue message q1 referencing authorized A and unauthorized C.
  h.run({
    type: "thread.sendMessage",
    threadId: "t1",
    messageId: "q1",
    text: `Check [A](${shortA}) and [C](${shortC})`,
  });
  const q1Init = h.read.queueEntry("q1")!;
  assert.deepEqual(
    q1Init.inlineAssets?.map((b) => ({
      target: b.target,
      rev: b.ref.kind === "artifact_revision" ? b.ref.revisionId : "",
      interactive: b.interactive,
    })),
    [{ target: shortA, rev: refA.revisionId, interactive: true }],
  );
  assert.deepEqual(q1Init.failedAssets, [{ target: shortC, reason: "outside_scope" }]);
  assert.deepEqual(queuePinRevs("q1"), [refA.revisionId]);

  // Grant t1 access to C AFTER q1 was queued!
  h.db
    .prepare("INSERT INTO resource_edit_pins (thread_id, resource_key, ref, expires_at) VALUES (?, ?, ?, ?)")
    .run(
      "t1",
      JSON.stringify([resources.environmentId, "artifact_revision", refC.revisionId]),
      JSON.stringify(refC),
      Date.now() + 60_000,
    );

  // 2. Edit q1: replace A -> B while keeping C (C must stay failed, never resurrect!).
  h.run({
    type: "queue.edit",
    threadId: "t1",
    messageId: "q1",
    text: `Check [B](${shortB}) and [C](${shortC})`,
  });
  const q1Edited = h.read.queueEntry("q1")!;
  assert.deepEqual(
    q1Edited.inlineAssets?.map((b) => ({
      target: b.target,
      rev: b.ref.kind === "artifact_revision" ? b.ref.revisionId : "",
      interactive: b.interactive,
    })),
    [{ target: shortB, rev: refB.revisionId, interactive: true }],
  );
  assert.deepEqual(q1Edited.failedAssets, [{ target: shortC, reason: "outside_scope" }]);
  assert.deepEqual(queuePinRevs("q1"), [refB.revisionId]);

  // 3. Edit q1 removing B completely -> inlineAssets & queue pins clear while C stays failed.
  h.run({
    type: "queue.edit",
    threadId: "t1",
    messageId: "q1",
    text: `Only [C](${shortC})`,
  });
  assert.equal(h.read.queueEntry("q1")?.inlineAssets, undefined);
  assert.deepEqual(h.read.queueEntry("q1")?.failedAssets, [{ target: shortC, reason: "outside_scope" }]);
  assert.deepEqual(queuePinRevs("q1"), []);

  // 4. Edit q1 adding B back (as bare text -> interactive: false), then remove and restore!
  const textBeforeRemove = `With bare ${shortB} and [C](${shortC})`;
  h.run({
    type: "queue.edit",
    threadId: "t1",
    messageId: "q1",
    text: textBeforeRemove,
  });
  assert.deepEqual(
    h.read.queueEntry("q1")?.inlineAssets?.map((b) => ({ target: b.target, interactive: b.interactive })),
    [{ target: shortB, interactive: false }],
  );
  assert.deepEqual(queuePinRevs("q1"), [refB.revisionId]);

  const snapshotPos = h.read.queueEntry("q1")!.position;
  h.run({ type: "queue.remove", threadId: "t1", messageId: "q1" });
  assert.equal(h.read.queueEntry("q1"), undefined);
  assert.deepEqual(queuePinRevs("q1"), []);

  // Tampered text on restore must NOT match the undo snapshot and conservatively yields empty bindings.
  h.run({
    type: "queue.restore",
    threadId: "t1",
    entries: [
      {
        messageId: "q-tampered",
        text: `Spoofed [B](${shortB}) [C](${shortC})`,
        resources: [],
        references: [],
        position: snapshotPos + 10,
        pauseReason: null,
      },
    ],
  });
  assert.equal(h.read.queueEntry("q-tampered")?.inlineAssets, undefined);
  assert.equal(h.read.queueEntry("q-tampered")?.failedAssets, undefined);
  h.run({ type: "queue.remove", threadId: "t1", messageId: "q-tampered" });

  // Exact restore of q1 recovers B and failed C from server undo snapshot (C still never resurrects).
  h.run({
    type: "queue.restore",
    threadId: "t1",
    entries: [
      {
        messageId: "q1",
        text: textBeforeRemove,
        resources: [],
        references: [],
        position: snapshotPos,
        pauseReason: null,
      },
    ],
  });
  const q1Restored = h.read.queueEntry("q1")!;
  assert.deepEqual(
    q1Restored.inlineAssets?.map((b) => ({ target: b.target, interactive: b.interactive })),
    [{ target: shortB, interactive: false }],
  );
  assert.deepEqual(q1Restored.failedAssets, [{ target: shortC, reason: "outside_scope" }]);
  assert.deepEqual(queuePinRevs("q1"), [refB.revisionId]);

  // 5. Complete turn 1 so restored q1 dequeues into turn 2 with exact bindings and item pin.
  h.session().reply("turn 1 done");
  await h.sessions.idle();
  const dequeued = h.read.item("q1");
  assert.ok(dequeued && dequeued.kind === "user_message");
  assert.deepEqual(
    dequeued.inlineAssets?.map((b) => ({ target: b.target, interactive: b.interactive })),
    [{ target: shortB, interactive: false }],
  );
  assert.deepEqual(dequeued.failedAssets, [{ target: shortC, reason: "outside_scope" }]);
  const itemPinRevs = (
    h.db
      .prepare(
        "SELECT json_extract(ref_json, '$.revisionId') AS rev FROM resource_pins WHERE thread_id = 't1' AND owner_kind = 'item' AND owner_id = 'q1'",
      )
      .all() as { rev: string }[]
  ).map((r) => r.rev);
  assert.deepEqual(itemPinRevs, [refB.revisionId]);
});

test("R2-M1 & R2-M2: queue.restore rechecks live thread auth (rejecting expired edit_pin) and deduplicates same-batch duplicate messageIds matching decider", async () => {
  const h = await setup();
  h.run({ type: "thread.create", threadId: "owner", projectId: null, title: "Owner", ...THREAD_DEFAULTS });
  h.run({ type: "thread.create", threadId: "guest", projectId: null, title: "Guest", ...THREAD_DEFAULTS });

  const upload = h.orchestrator.resources.stageArtifact(Buffer.from("secret artifact"), "agent:owner");
  const refOwned = h.orchestrator.resources.publish(
    {
      commandId: `cmd-r2-m1-${randomUUID()}`,
      threadId: "owner",
      title: "Owned",
      kind: "file",
      draft: { entryPath: "owned.txt", entries: [{ path: "owned.txt", mime: "text/plain", upload }] },
    },
    h.orchestrator.identity("agent:owner", { k: "r2-m1" }),
    "agent",
  );
  const shortOwned = h.orchestrator.resources.formatShortRef(refOwned)!;

  // Give guest a temporary unexpired edit_pin so guest can legitimately queue a reference to refOwned.
  const now = Date.now();
  const keyOwned = resourceKey(refOwned);
  h.db
    .prepare("INSERT INTO resource_edit_pins(thread_id, resource_key, ref, expires_at) VALUES (?, ?, ?, ?)")
    .run("guest", keyOwned, JSON.stringify(refOwned), now + 60_000);

  // Start a turn on guest so subsequent sends queue.
  h.run({ type: "thread.sendMessage", threadId: "guest", messageId: "g-m1", text: "busy" });
  await h.sessions.idle();

  const origText = `Check [Owned](${shortOwned})`;
  h.run({ type: "thread.sendMessage", threadId: "guest", messageId: "g-q1", text: origText });
  assert.equal(h.read.queueEntry("g-q1")?.inlineAssets?.length, 1);

  // Remove g-q1 -> creates undo snapshot + edit_pin.
  const pos1 = h.read.queueEntry("g-q1")!.position;
  h.run({ type: "queue.remove", threadId: "guest", messageId: "g-q1" });

  // R2-M2 (a): same messageId with tampered text must NOT match undo snapshot.
  h.run({
    type: "queue.restore",
    threadId: "guest",
    entries: [
      { messageId: "g-q1", text: "Altered text", resources: [], references: [], position: pos1, pauseReason: null },
    ],
  });
  assert.equal(h.read.queueEntry("g-q1")?.text, "Altered text");
  assert.equal(h.read.queueEntry("g-q1")?.inlineAssets, undefined);
  h.run({ type: "queue.remove", threadId: "guest", messageId: "g-q1" });

  // Re-create & withdraw g-q2 for duplicate-id batch tests.
  h.run({ type: "thread.sendMessage", threadId: "guest", messageId: "g-q2", text: origText });
  const pos2 = h.read.queueEntry("g-q2")!.position;
  h.run({ type: "queue.remove", threadId: "guest", messageId: "g-q2" });

  // R2-M2 (b): duplicate messageId in ONE batch with altered text FIRST and original text SECOND ->
  // restored entry takes altered text and MUST have NO stolen binding from the second entry.
  h.run({
    type: "queue.restore",
    threadId: "guest",
    entries: [
      { messageId: "g-q2", text: "Altered first", resources: [], references: [], position: pos2, pauseReason: null },
      { messageId: "g-q2", text: origText, resources: [], references: [], position: pos2 + 1, pauseReason: null },
    ],
  });
  assert.equal(h.read.queueEntry("g-q2")?.text, "Altered first");
  assert.equal(h.read.queueEntry("g-q2")?.inlineAssets, undefined);
  assert.equal(
    h.db
      .prepare("SELECT 1 FROM resource_pins WHERE thread_id = 'guest' AND owner_kind = 'queue' AND owner_id = 'g-q2'")
      .get(),
    undefined,
  );

  // R2-M2 (c) & R2-M1 positive control: duplicate messageId with ORIGINAL text FIRST while edit_pin is still valid ->
  // restores cleanly with binding.
  h.run({ type: "thread.sendMessage", threadId: "guest", messageId: "g-q3", text: origText });
  const pos3 = h.read.queueEntry("g-q3")!.position;
  h.run({ type: "queue.remove", threadId: "guest", messageId: "g-q3" });
  h.run({
    type: "queue.restore",
    threadId: "guest",
    entries: [
      { messageId: "g-q3", text: origText, resources: [], references: [], position: pos3, pauseReason: null },
      {
        messageId: "g-q3",
        text: "Altered second",
        resources: [],
        references: [],
        position: pos3 + 1,
        pauseReason: null,
      },
    ],
  });
  assert.equal(h.read.queueEntry("g-q3")?.text, origText);
  assert.equal(h.read.queueEntry("g-q3")?.inlineAssets?.length, 1);

  // R2-M1: withdraw g-q3, expire guest's edit_pin WITHOUT running sweep, then restore g-q3 ->
  // expired edit_pin must NOT re-grant access; restore drops inlineAssets, records outside_scope, adds no queue pin.
  h.run({ type: "queue.remove", threadId: "guest", messageId: "g-q3" });
  h.db
    .prepare("UPDATE resource_edit_pins SET expires_at = ? WHERE thread_id = 'guest' AND resource_key = ?")
    .run(now - 1000, keyOwned);
  h.run({
    type: "queue.restore",
    threadId: "guest",
    entries: [{ messageId: "g-q3", text: origText, resources: [], references: [], position: pos3, pauseReason: null }],
  });
  const expiredRestored = h.read.queueEntry("g-q3")!;
  assert.equal(expiredRestored.inlineAssets, undefined);
  assert.deepEqual(expiredRestored.failedAssets, [{ target: shortOwned, reason: "outside_scope" }]);
  assert.equal(
    h.db
      .prepare("SELECT 1 FROM resource_pins WHERE thread_id = 'guest' AND owner_kind = 'queue' AND owner_id = 'g-q3'")
      .get(),
    undefined,
  );
  assert.deepEqual(h.orchestrator.resources.assets.resolve(shortOwned, { threadId: "guest" }), {
    kind: "error",
    reason: "outside_scope",
  });

  // S1: authorized queue.restore whose blob fails integrity check records `outside_scope` (via shared
  // `classifyAssetResolveError`) rather than misreporting `resource_missing`, and adds no queue pin.
  h.run({ type: "thread.sendMessage", threadId: "owner", messageId: "o-m1", text: "owner busy" });
  await h.sessions.idle();
  h.run({ type: "thread.sendMessage", threadId: "owner", messageId: "o-q-tamper", text: origText });
  const posTamper = h.read.queueEntry("o-q-tamper")!.position;
  assert.equal(h.read.queueEntry("o-q-tamper")?.inlineAssets?.length, 1);
  h.run({ type: "queue.remove", threadId: "owner", messageId: "o-q-tamper" });
  const blobDigest = h.orchestrator.resources.manifest(refOwned.manifestId).entries[0]!.blobDigest;
  const blobPath = join(h.orchestrator.resources.root, "blobs", h.orchestrator.resources.environmentId, blobDigest);
  rmSync(blobPath);
  writeFileSync(blobPath, "tampered-bytes");
  h.run({
    type: "queue.restore",
    threadId: "owner",
    entries: [
      {
        messageId: "o-q-tamper",
        text: origText,
        resources: [],
        references: [],
        position: posTamper,
        pauseReason: null,
      },
    ],
  });
  const tamperedRestored = h.read.queueEntry("o-q-tamper")!;
  assert.equal(tamperedRestored.inlineAssets, undefined);
  assert.deepEqual(tamperedRestored.failedAssets, [{ target: shortOwned, reason: "outside_scope" }]);
  assert.equal(
    h.db
      .prepare(
        "SELECT 1 FROM resource_pins WHERE thread_id = 'owner' AND owner_kind = 'queue' AND owner_id = 'o-q-tamper'",
      )
      .get(),
    undefined,
  );
});
