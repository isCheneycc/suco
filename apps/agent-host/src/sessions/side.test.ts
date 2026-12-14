import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import { join } from "node:path";
import { rmSync } from "node:fs";
import { afterEach, describe, test } from "node:test";
import type { Command, Item, ModelSelection } from "@suco/protocol";
import { makeTempDir } from "../temp.ts";
import { createRpcHandlers } from "../api/rpc.ts";
import { type FakeAdapterOptions, FakeAdapter, type FakeSession } from "../harnesses/fake/adapter.ts";
import { ProviderRegistry } from "../harnesses/registry.ts";
import { Orchestrator } from "../orchestration/orchestrator.ts";
import { CommandRejected } from "../orchestration/types.ts";
import { openDatabase } from "../storage/db.ts";
import { confirmCurrent, TEST_MODEL, THREAD_DEFAULTS } from "../testing/fixtures.ts";
import { SessionManager } from "./manager.ts";
import { sidePreface } from "./side.ts";

// Side chats ("旁聊", `/side`) end to end: the RPC layer opens, closes and promotes them, the
// session manager runs them in temporary forks of the main conversation (never bound), and falls back to a new
// temporary conversation handed what it lacks when it cannot fork.

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
});

const CODEX: ModelSelection = { ...TEST_MODEL, provider: "codex", model: "gpt" };

async function setup(options: FakeAdapterOptions & { codex?: FakeAdapterOptions } = {}) {
  const db = openDatabase(":memory:");
  const scratchRoot = makeTempDir("suco-side-");
  const orchestrator = new Orchestrator(db, { scratchRoot });
  const claude = new FakeAdapter(options);
  const codex = new FakeAdapter({ injectHandoff: true, ...options.codex, provider: "codex" });
  const providers = new ProviderRegistry([claude, codex], { log: () => {}, quotaIntervalMs: 0 });
  await providers.refresh("claude");
  await providers.refresh("codex");
  const logs: string[] = [];
  const log = (...parts: unknown[]) => logs.push(parts.map(String).join(" "));
  const sessions = new SessionManager({
    orchestrator,
    providers,
    log,
    sucoServer: () => ({ url: "http://suco", token: "t", instructions: "suco" }),
  });
  sessions.start();
  cleanups.push(async () => {
    await sessions.stop();
    db.close();
    rmSync(scratchRoot, { recursive: true, force: true });
  });
  const rpc = createRpcHandlers(orchestrator, providers, sessions, { log });
  let n = 0;
  const run = (command: Command) => orchestrator.dispatch({ commandId: `c${++n}`, command });
  run({ type: "thread.create", threadId: "t1", projectId: null, title: "主对话", ...THREAD_DEFAULTS });
  const read = orchestrator.readModel;
  const send = async (threadId: string, text: string) => {
    run({ type: "thread.sendMessage", threadId, messageId: `${threadId}:${text}`, text });
    await sessions.idle();
  };
  const reply = async (session: FakeSession) => {
    session.reply(`re ${session.turns.at(-1)!.text.split("\n").at(-1)}`);
    await sessions.idle();
  };
  /** Sends and has the session that took it (the one now running a turn) reply. */
  const exchange = async (threadId: string, text: string, adapter: FakeAdapter = claude) => {
    await send(threadId, text);
    await reply(adapter.sessions.findLast((s) => s.turnId !== null)!);
  };
  const open = async (threadId = "t1") => {
    const { sideThreadId } = await rpc["thread.side.open"]({ commandId: randomUUID(), threadId });
    await sessions.idle();
    return sideThreadId;
  };
  const texts = (threadId: string) =>
    read.history(threadId, null, 100).items.map((i: Item) => ("text" in i ? i.text : i.kind));
  return { db, orchestrator, read, claude, codex, sessions, rpc, logs, run, send, reply, exchange, open, texts };
}

/** The package a session's turn went with (inline) or was handed ahead of (injected), as one text. */
const handedOff = (s: FakeSession, turn = s.turns.length - 1) => {
  const handoff = s.turns[turn]?.handoff ?? s.injected[turn] ?? null;
  return handoff ? [handoff.header, ...handoff.records.map((r) => r.text), handoff.footer].join("\n") : null;
};
const rejected = (code: string) => (error: unknown) => error instanceof CommandRejected && error.code === code;

describe("side chats (旁聊)", () => {
  test("open: a read-only thread under the conversation, its session a temporary fork of the main one, never bound", async () => {
    const h = await setup();
    await h.exchange("t1", "项目代号 LANTERN-91");
    const main = h.claude.sessions[0]!;
    const sideId = await h.open();

    const side = h.read.thread(sideId)!;
    assert.equal(side.workspaceId, h.read.thread("t1")!.workspaceId);
    assert.equal(side.origin, "side");
    assert.equal(side.parentThreadId, "t1");
    assert.equal(side.rootThreadId, "t1");
    assert.equal(side.permissionMode, "plan");
    assert.deepEqual(side.model, TEST_MODEL);
    const anchor = h.read.sideAnchor(sideId)!;
    assert.equal(anchor.mainNativeId, main.nativeThreadId);
    assert.equal(anchor.throughTurnId, h.read.turnsFrom("t1")[0]!.id);
    assert.equal(anchor.claudeMessageUuid, h.read.conversationTurns("t1", main.nativeThreadId)[0]!.anchor);
    assert.equal(anchor.mainTurnRunning, false);

    // Opened ahead of the first question: a fork of the main conversation, with no Suco tools.
    const fork = h.claude.sessions[1]!;
    assert.equal(fork.input.resume, null);
    assert.equal(fork.input.suco, null, "a side chat delegates nothing");
    assert.equal(fork.input.permissionMode, "plan");
    assert.equal(fork.input.side?.mainNativeId, main.nativeThreadId);
    assert.equal(fork.input.side?.pendingMessage, null);
    assert.match(fork.input.side?.preface ?? "", /side chat \(旁聊\)[\s\S]*read-only/);

    await h.exchange(sideId, "项目代号是什么？");
    assert.equal(h.claude.sessions.length, 2, "the prewarmed fork took the question");
    assert.equal(handedOff(fork), null, "the fork has the main conversation: nothing to hand it");
    await h.exchange(sideId, "再说一遍");
    assert.equal(fork.turns.length, 2, "follow-ups go on in the same fork");
    assert.equal(h.read.nativeThreadId(sideId, "claude"), undefined, "never bound: it cannot be resumed");
    assert.deepEqual(
      h.texts("t1"),
      ["项目代号 LANTERN-91", "re 项目代号 LANTERN-91"],
      "the main conversation is as it was",
    );
    assert.deepEqual(h.texts(sideId), ["项目代号是什么？", "re 项目代号是什么？", "再说一遍", "re 再说一遍"]);

    // Opened again: the same side chat, records and all.
    assert.equal(await h.open(), sideId);
  });

  test("while the main turn runs: its request and reply so far go before the question; a turn the provider has is checked", async () => {
    const h = await setup();
    await h.exchange("t1", "m1");
    await h.send("t1", "跑一个很长的任务");
    const main = h.claude.sessions[0]!;
    main.emit({ type: "message.delta", turnId: main.turnId!, itemId: "half", text: "已经完成了一半" });
    const sideId = await h.open();
    const fork = h.claude.sessions[1]!;
    assert.equal(h.read.sideAnchor(sideId)?.mainTurnRunning, true);
    assert.equal(h.read.sideAnchor(sideId)?.mainRunningPrompt, "跑一个很长的任务");
    assert.equal(h.read.sideAnchor(sideId)?.throughTurnId, h.read.turnsFrom("t1")[0]!.id, "the last finished turn");
    const preface = fork.input.side?.preface ?? "";
    assert.match(preface, /still running[\s\S]*跑一个很长的任务[\s\S]*not interrupted/);
    assert.match(preface, /已经完成了一半/);
    assert.equal(fork.input.side?.pendingMessage, "跑一个很长的任务", "Claude checks its transcript has it (S11 §5)");
    // The main turn is not held up by the side chat.
    await h.exchange(sideId, "它在做什么？");
    await h.reply(main);
    assert.equal(h.texts("t1").at(-1), "re 跑一个很长的任务");
    assert.equal(h.read.activeTurn("t1"), undefined);
  });

  test("a fork that fails: a new temporary conversation, handed the main conversation as it was", async () => {
    const h = await setup({ sideForkError: new Error("fake: no such session") });
    await h.exchange("t1", "项目代号 LANTERN-91");
    const sideId = await h.open();
    await h.exchange("t1", "后来的消息");
    await h.exchange(sideId, "项目代号是什么？");
    const fresh = h.claude.sessions.at(-1)!;
    assert.equal(fresh.input.side?.mainNativeId, null);
    const pkg = handedOff(fresh) ?? "";
    assert.match(pkg, /main conversation this side chat branches from/);
    assert.match(pkg, /LANTERN-91/);
    assert.doesNotMatch(pkg, /后来的消息/, "only what was there when the side chat opened");
    assert.doesNotMatch(pkg, /thread_read/, "a side chat has no Suco tools");
    assert.ok(h.logs.some((l) => l.includes("cannot fork")));
  });

  test("closed and opened again (or the Host restarted): a new session, handed the main conversation and the side chat so far", async () => {
    const h = await setup();
    await h.exchange("t1", "项目代号 LANTERN-91");
    const sideId = await h.open();
    await h.exchange(sideId, "q1");
    const fork = h.claude.sessions[1]!;
    await h.sessions.closeIdleProviderSessions("claude");
    await h.sessions.idle();
    assert.equal(fork.closed, true, "idle session is released");
    assert.deepEqual(h.texts(sideId), ["q1", "re q1"], "its records stay");

    await h.exchange(sideId, "q2");
    const next = h.claude.sessions.at(-1)!;
    assert.notEqual(next, fork);
    assert.equal(next.input.side?.mainNativeId, null, "its record is more than a fork would hold");
    const pkg = handedOff(next) ?? "";
    assert.match(pkg, /LANTERN-91/);
    assert.match(pkg, /q1[\s\S]*re q1/);
  });

  test("opened again after the main conversation went on: told of the main turn as it was when it opened", async () => {
    const h = await setup();
    await h.exchange("t1", "m1");
    await h.send("t1", "跑一个很长的任务");
    const main = h.claude.sessions[0]!;
    main.emit({ type: "message.delta", turnId: main.turnId!, itemId: "half", text: "已经完成了一半" });
    const sideId = await h.open();
    await h.exchange(sideId, "q1");
    await h.sessions.closeIdleProviderSessions("claude");
    await h.sessions.idle();
    await h.reply(main);
    await h.exchange("t1", "后来的请求");

    assert.equal(await h.open(), sideId);
    await h.exchange(sideId, "q2");
    const next = h.claude.sessions.at(-1)!;
    assert.equal(next.input.side?.mainNativeId, null);
    const preface = next.input.side?.preface ?? "";
    assert.match(preface, /still running[\s\S]*跑一个很长的任务/);
    assert.match(preface, /已经完成了一半/);
    assert.doesNotMatch(preface, /后来的请求/);
    assert.doesNotMatch(handedOff(next) ?? "", /后来的请求/);
  });

  test("an empty shared side chat is kept on reopen; a fork that fails later is not tried again", async () => {
    const h = await setup();
    await h.exchange("t1", "项目代号 LANTERN-91");
    const first = await h.open();
    const fork = h.claude.sessions.at(-1)!;
    await h.exchange("t1", "m2");
    const second = await h.open();
    assert.equal(second, first);
    assert.equal(fork.closed, false);

    // Claude's fork fails once its CLI runs (session.failed): the next session is a new temporary conversation.
    const again = h.claude.sessions.at(-1)!;
    assert.ok(again.input.side?.mainNativeId);
    again.emit({ type: "session.failed", message: "fake: no conversation to fork" });
    await h.sessions.idle();
    await h.exchange(second, "项目代号是什么？");
    const fresh = h.claude.sessions.at(-1)!;
    assert.notEqual(fresh, again);
    assert.equal(fresh.input.side?.mainNativeId, null);
    assert.match(handedOff(fresh) ?? "", /LANTERN-91/);
  });

  test("two opens at once of a conversation with none: one side chat, both given it", async () => {
    const h = await setup();
    await h.exchange("t1", "m1");
    const [a, b] = await Promise.all([
      h.rpc["thread.side.open"]({ commandId: randomUUID(), threadId: "t1" }),
      h.rpc["thread.side.open"]({ commandId: randomUUID(), threadId: "t1" }),
    ]);
    await h.sessions.idle();
    assert.equal(a.sideThreadId, b.sideThreadId);
    assert.ok(h.read.thread(a.sideThreadId));
    assert.equal(await h.open(), a.sideThreadId, "opened again with the conversation as it was: the same one");
  });

  test("two opens at once: one side chat, both given it", async () => {
    const h = await setup();
    await h.exchange("t1", "m1");
    const first = await h.open();
    await h.send(first, "还在跑");
    const [a, b] = await Promise.all([
      h.rpc["thread.side.open"]({ commandId: randomUUID(), threadId: "t1" }),
      h.rpc["thread.side.open"]({ commandId: randomUUID(), threadId: "t1" }),
    ]);
    await h.sessions.idle();
    assert.equal(a.sideThreadId, b.sideThreadId);
    assert.deepEqual(
      h.read
        .threads()
        .filter((t) => t.origin === "side")
        .map((t) => t.id),
      [a.sideThreadId],
    );
    // The decider holds to it too: a side chat replacing one that is no longer there is refused.
    assert.throws(
      () =>
        h.run({
          type: "side.open",
          threadId: "s-stale",
          ownerThreadId: "t1",
          anchor: h.read.sideAnchor(a.sideThreadId)!,
        }),
      rejected("side_invalid"),
    );
  });

  test("opened again: handed the main conversation as it was, not a reply filled in since nor a /clear since", async () => {
    const h = await setup();
    await h.exchange("t1", "项目代号 LANTERN-91");
    await h.send("t1", "跑一个很长的任务");
    const main = h.claude.sessions[0]!;
    main.emit({ type: "message.delta", turnId: main.turnId!, itemId: "half", text: "已经完成了一半" });
    const sideId = await h.open();
    await h.exchange(sideId, "q1");
    await h.sessions.closeIdleProviderSessions("claude");
    await h.sessions.idle();
    // The reply recorded when it started is filled in where it is, after the side chat opened.
    main.emit({
      type: "message.completed",
      turnId: main.turnId!,
      itemId: "half",
      text: "已经完成了一半，然后 SECRET-B",
    });
    await h.reply(main);
    h.run({ type: "thread.clearContext", threadId: "t1" });

    await h.exchange(sideId, "q2");
    const next = h.claude.sessions.at(-1)!;
    const pkg = handedOff(next) ?? "";
    assert.match(pkg, /LANTERN-91/, "a /clear since takes nothing away");
    assert.match(pkg, /跑一个很长的任务/);
    assert.doesNotMatch(pkg, /SECRET-B/);
    assert.match(next.input.side?.preface ?? "", /已经完成了一半/);
  });

  test("a session gone before the first question (idle): rebuilt as the side chat branched, not forked anew", async () => {
    const h = await setup();
    await h.exchange("t1", "项目代号 LANTERN-91");
    const sideId = await h.open();
    const fork = h.claude.sessions.at(-1)!;
    await h.sessions.closeIdleProviderSessions("claude");
    await h.sessions.idle();
    assert.equal(fork.closed, true);
    await h.exchange("t1", "后来的 m2");
    await h.exchange(sideId, "项目代号是什么？");
    const next = h.claude.sessions.at(-1)!;
    assert.equal(next.input.side?.mainNativeId, null, "the main conversation moved on: no fork of it as it is now");
    const pkg = handedOff(next) ?? "";
    assert.match(pkg, /LANTERN-91/);
    assert.doesNotMatch(pkg, /后来的 m2/);
  });

  test("on another provider: a new temporary conversation there, handed both (injected, as Codex takes it)", async () => {
    const h = await setup();
    await h.exchange("t1", "项目代号 LANTERN-91");
    const sideId = await h.open();
    await h.exchange(sideId, "q1");
    h.run({ type: "thread.setModel", threadId: sideId, model: CODEX });
    await h.exchange(sideId, "q2", h.codex);
    const codex = h.codex.sessions[0]!;
    assert.equal(codex.input.side?.mainNativeId, null);
    assert.equal(codex.input.permissionMode, "plan");
    const pkg = handedOff(codex) ?? "";
    assert.match(pkg, /LANTERN-91/);
    assert.match(pkg, /q1[\s\S]*re q1/);
    assert.equal(h.read.nativeThreadId(sideId, "codex"), undefined);
    assert.deepEqual(h.read.thread("t1")?.model, TEST_MODEL, "the main conversation's model stays");
  });

  test("Codex: the side chat forks the Codex conversation it was opened from", async () => {
    const h = await setup();
    h.run({ type: "thread.setModel", threadId: "t1", model: CODEX });
    await h.exchange("t1", "m1", h.codex);
    const sideId = await h.open();
    const fork = h.codex.sessions.at(-1)!;
    assert.equal(fork.input.side?.mainNativeId, h.codex.sessions[0]!.nativeThreadId);
    assert.deepEqual(h.read.thread(sideId)?.model, CODEX);
    const turn = h.read.conversationTurns("t1", h.codex.sessions[0]!.nativeThreadId)[0]!;
    assert.equal(h.read.sideAnchor(sideId)?.codexLastTurnId, turn.anchor ?? turn.turn.nativeTurnId);
  });

  test("新旁聊: reject a running or changed chat, then destroy explicitly and reopen", async () => {
    const h = await setup();
    await h.exchange("t1", "m1");
    const first = await h.open();
    await h.send(first, "还在跑");
    const destroy = async () => ({
      type: "side.destroy" as const,
      threadId: first,
      ...(await h.rpc["thread.side.preview"]({ threadId: first })),
    });
    const stale = await destroy();
    assert.throws(() => h.run(stale), rejected("thread_busy"));
    await h.reply(h.claude.sessions.at(-1)!);
    assert.throws(() => h.run(stale), rejected("deletion_scope_changed"));
    h.run(await destroy());
    const second = await h.open("t1");
    assert.notEqual(second, first);
    assert.equal(h.read.thread(first), undefined);
    assert.equal(h.read.sideChatOf("t1")?.id, second);
    assert.deepEqual(h.texts(second), []);
  });

  for (const broken of ["owner", "side"]) {
    test(`promotion checks the ${broken} resources before copying the provider conversation`, async () => {
      const h = await setup({ fork: {} });
      const store = h.orchestrator.resources;
      const input = await store.save("note.txt", "text/plain", Buffer.from("original"));
      const send = async (threadId: string) => {
        h.run({ type: "thread.sendMessage", threadId, messageId: randomUUID(), text: "read", resources: [input] });
        await h.sessions.idle();
        await h.reply(h.claude.sessions.at(-1)!);
      };
      if (broken === "owner") await send("t1");
      else await h.exchange("t1", "first");
      const sideThreadId = await h.open();
      if (broken === "side") await send(sideThreadId);
      rmSync(join(store.root, "blobs", input.environmentId, input.blobDigest));
      await assert.rejects(h.rpc["thread.side.promote"]({ commandId: randomUUID(), sideThreadId }), /ENOENT/);
      assert.equal(h.claude.forks.length, 0);
      assert.ok(h.read.thread(sideThreadId));
    });
  }

  test("转为子会话 (Claude): the main conversation copied through where it branched, then the side chat; it goes", async () => {
    const h = await setup({ fork: { renumber: true } });
    await h.exchange("t1", "m1");
    const sideId = await h.open();
    await h.exchange(sideId, "q1");
    await h.exchange("t1", "主对话后来的 m2");
    const sideSession = h.claude.sessions[1]!;

    const { threadId } = await h.rpc["thread.side.promote"]({ commandId: randomUUID(), sideThreadId: sideId });
    await h.sessions.idle();
    const child = h.read.thread(threadId)!;
    assert.equal(child.origin, "user");
    assert.equal(child.parentThreadId, "t1");
    assert.equal(child.depth, 0);
    assert.equal(child.permissionMode, "ask", "the conversation's, no longer read-only");
    assert.equal(child.title, "q1");
    assert.deepEqual(h.texts(threadId), ["m1", "re m1", "q1", "re q1"], "nothing the main conversation said later");
    assert.equal(h.read.thread(sideId), undefined);
    assert.equal(sideSession.closed, true);
    // The provider's own persistent copy, cut at where the side chat branched.
    const main = h.claude.sessions[0]!;
    assert.deepEqual(
      h.claude.forks.map((f) => [f.from, f.upTo.anchor]),
      [[main.nativeThreadId, h.read.conversationTurns("t1", main.nativeThreadId)[0]!.anchor]],
    );
    const copy = h.claude.forks[0]!.to;
    assert.equal(h.read.nativeThreadId(threadId, "claude"), copy);

    // Its first turn resumes the copy, handed the side chat's records the copy never saw.
    await h.exchange(threadId, "接着做");
    const resumed = h.claude.sessions.at(-1)!;
    assert.equal(resumed.input.resume, copy);
    assert.ok(resumed.input.suco, "a child conversation of the user's own, with Suco's tools");
    const pkg = handedOff(resumed) ?? "";
    assert.match(pkg, /q1[\s\S]*re q1/);
    assert.doesNotMatch(pkg, /m1/, "the copy has the main conversation already");
  });

  test("转为子会话 (Codex): the copy through the turn it branched at, the side chat injected into it", async () => {
    const h = await setup({ codex: { fork: {} } });
    h.run({ type: "thread.setModel", threadId: "t1", model: CODEX });
    await h.exchange("t1", "m1", h.codex);
    const sideId = await h.open();
    await h.exchange(sideId, "q1", h.codex);
    const { threadId } = await h.rpc["thread.side.promote"]({ commandId: randomUUID(), sideThreadId: sideId });
    assert.deepEqual(
      h.codex.forks.map((f) => f.upTo.nativeTurnId),
      [h.read.turnsFrom("t1")[0]!.nativeTurnId],
    );
    // Injected into the copy as the side chat turns into the child, before its first message.
    const resumed = h.codex.sessions.at(-1)!;
    assert.equal(resumed.input.resume, h.codex.forks[0]!.to);
    assert.equal(resumed.turns.length, 0);
    assert.equal(resumed.injected.length, 1);
    const pkg = [resumed.injected[0]!.header, ...resumed.injected[0]!.records.map((r) => r.text)].join("\n");
    assert.match(pkg, /q1[\s\S]*re q1/);
    assert.doesNotMatch(pkg, /m1/, "the copy has the main conversation already");
    const last = h.read.turnsFrom(threadId).at(-1)!;
    assert.equal(last.handoff?.uncertain, false);
    assert.equal(h.read.turnConversation(last.id), h.codex.forks[0]!.to);

    await h.exchange(threadId, "接着做", h.codex);
    assert.equal(h.codex.sessions.at(-1), resumed, "the session opened for it takes the first message");
    assert.equal(resumed.injected.length, 1, "nothing is handed over twice");
  });

  test("转为子会话 (Codex) with the child's first message sent while its session opens: handed over once", async () => {
    let hold: (() => void) | null = null;
    const h = await setup({
      codex: {
        fork: {},
        beforeOpen: () => (hold ? new Promise<void>((resolve) => (hold = resolve)) : Promise.resolve()),
      },
    });
    h.run({ type: "thread.setModel", threadId: "t1", model: CODEX });
    await h.exchange("t1", "m1", h.codex);
    const sideId = await h.open();
    await h.exchange(sideId, "q1", h.codex);
    hold = () => {};
    const promoting = h.rpc["thread.side.promote"]({ commandId: randomUUID(), sideThreadId: sideId });
    await new Promise((resolve) => setTimeout(resolve, 10));
    const child = h.read.threads().find((t) => t.origin === "user" && t.parentThreadId === "t1")!;
    h.run({ type: "thread.sendMessage", threadId: child.id, messageId: "first", text: "首问 FIRST-Q" });
    (hold as () => void)();
    hold = null;
    await promoting;
    await h.sessions.idle();
    const session = h.codex.sessions.at(-1)!;
    const injected = session.injected.map((p) => p.records.map((r) => r.text).join("\n")).join("\n");
    assert.match(injected, /q1[\s\S]*re q1/);
    assert.doesNotMatch(injected, /FIRST-Q/, "the message goes as the turn's own, not as history too");
    assert.equal(session.turns.length, 1);
    assert.match(session.turns[0]!.text, /FIRST-Q/);
  });

  test("转为子会话 (Codex) when the copy cannot take the records: the first message starts anew with the whole thread", async () => {
    let refuse = true;
    const h = await setup({
      codex: {
        fork: {},
        prepareGate: async () => {
          if (refuse) throw new Error("fake: refused");
        },
      },
    });
    h.run({ type: "thread.setModel", threadId: "t1", model: CODEX });
    await h.exchange("t1", "m1", h.codex);
    refuse = false;
    const sideId = await h.open();
    await h.exchange(sideId, "q1", h.codex);
    refuse = true;
    const { threadId } = await h.rpc["thread.side.promote"]({ commandId: randomUUID(), sideThreadId: sideId });
    assert.equal(h.read.turnsFrom(threadId).at(-1)!.handoff?.uncertain, true, "it may hold them: not resumed again");
    assert.ok(h.logs.some((l) => l.includes("handing the side chat's records over failed")));
    refuse = false;
    await h.exchange(threadId, "接着做", h.codex);
    const started = h.codex.sessions.at(-1)!;
    assert.equal(started.input.resume, null, "a new conversation");
    assert.match(handedOff(started) ?? "", /m1[\s\S]*q1[\s\S]*re q1/, "with the whole thread");
  });

  test("转为子会话 after opening it while the main turn ran: that turn's request comes along, not what it said later", async () => {
    const h = await setup({ fork: { renumber: true } });
    await h.exchange("t1", "m1");
    await h.send("t1", "跑一个很长的任务");
    const main = h.claude.sessions[0]!;
    main.emit({ type: "message.delta", turnId: main.turnId!, itemId: "half", text: "已经完成了一半" });
    const sideId = await h.open();
    assert.equal(h.read.sideAnchor(sideId)?.runningTurnId, h.read.activeTurn("t1")?.id);
    assert.equal(h.read.sideAnchor(sideId)?.mainRunningPartial, "已经完成了一半");
    await h.exchange(sideId, "q1");
    await h.reply(main);

    const { threadId } = await h.rpc["thread.side.promote"]({ commandId: randomUUID(), sideThreadId: sideId });
    await h.sessions.idle();
    // The request and the reply as far as the side chat saw it, not the reply finished later.
    assert.deepEqual(h.texts(threadId), ["m1", "re m1", "跑一个很长的任务", "已经完成了一半", "q1", "re q1"]);
    const turns = h.read.turnsFrom(threadId);
    assert.deepEqual(
      turns.map((t) => t.status),
      ["completed", "interrupted", "completed"],
    );
    assert.deepEqual(
      turns.map((t) => t.ordinal),
      turns.map((t) => t.ordinal).toSorted((a, b) => a - b),
    );
    await h.exchange(threadId, "接着做");
    const pkg = handedOff(h.claude.sessions.at(-1)!) ?? "";
    assert.match(pkg, /跑一个很长的任务[\s\S]*已经完成了一半[\s\S]*q1[\s\S]*re q1/);
    assert.doesNotMatch(pkg, /re 跑一个很长的任务/);
  });

  test("转为子会话 before the main conversation finished a turn: the side chat alone, in a new conversation", async () => {
    const h = await setup();
    const sideId = await h.open();
    await h.exchange(sideId, "q1");
    const { threadId } = await h.rpc["thread.side.promote"]({ commandId: randomUUID(), sideThreadId: sideId });
    assert.deepEqual(h.texts(threadId), ["q1", "re q1"]);
    assert.equal(h.read.nativeThreadId(threadId, "claude"), undefined);
  });

  test("refused: from a side chat, for an archived conversation, turning one into a child while it runs", async () => {
    const h = await setup();
    await h.exchange("t1", "m1");
    const sideId = await h.open();
    await assert.rejects(
      h.rpc["thread.side.open"]({ commandId: randomUUID(), threadId: sideId }),
      rejected("side_invalid"),
    );
    await h.send(sideId, "还在跑");
    await assert.rejects(
      h.rpc["thread.side.promote"]({ commandId: randomUUID(), sideThreadId: sideId }),
      rejected("thread_busy"),
    );
    await assert.rejects(
      h.rpc["thread.side.promote"]({ commandId: randomUUID(), sideThreadId: "t1" }),
      rejected("side_invalid"),
    );
    assert.throws(
      () => h.run({ type: "thread.setPromoted", threadId: sideId, promoted: true }),
      rejected("thread_not_delegated"),
    );
    assert.throws(
      () =>
        h.run({
          type: "thread.create",
          threadId: "c",
          projectId: null,
          title: "",
          parentThreadId: sideId,
          ...THREAD_DEFAULTS,
        }),
      rejected("side_invalid"),
    );
    h.run({ type: "thread.archive", threadId: "t1", includeChildren: false });
    await assert.rejects(
      h.rpc["thread.side.open"]({ commandId: randomUUID(), threadId: "t1" }),
      rejected("thread_archived"),
    );
  });

  test("deleting the conversation deletes its side chat, which the confirmation does not count", async () => {
    const h = await setup();
    await h.exchange("t1", "m1");
    const sideId = await h.open();
    await h.exchange(sideId, "q1");
    const fork = h.claude.sessions[1]!;
    const preview = await h.rpc["threads.deletionPreview"]({ kind: "thread", threadId: "t1" });
    assert.equal(preview.threads, 1);
    h.run({
      type: "thread.delete",
      threadId: "t1",
      confirmed: confirmCurrent(h.read, { type: "thread.delete", threadId: "t1" }),
    });
    await h.sessions.idle();
    assert.equal(h.read.thread(sideId), undefined);
    assert.equal(fork.closed, true);
  });

  test("never in search; its changes are not parallel edits; its first turn gets no generated title", async () => {
    const h = await setup();
    await h.exchange("t1", "主对话里的话");
    const sideId = await h.open();
    await h.exchange(sideId, "旁聊里的独特词 ZEPHYR");
    assert.deepEqual(h.read.searchMessages("ZEPHYR").hits, []);
    assert.ok(h.read.searchMessages("主对话里的话").hits.every((hit) => hit.threadId === "t1"));
    assert.ok(h.read.searchMessages("主对话里的话").hits.length > 0);
    h.run({ type: "project.create", projectId: "p", name: "p", path: "/p" });
    assert.deepEqual(
      h.orchestrator.dispatch({
        commandId: "touch",
        command: { type: "files.recordTouches", threadId: sideId, turnId: null, source: "tool", paths: ["a.ts"] },
      }).sequence,
      null,
    );
  });

  test("mid-turn anchor captures completed reply paragraphs plus streaming text, and never leaks later same-turn growth", async () => {
    const h = await setup({ fork: {} });
    await h.exchange("t1", "基线消息");
    await h.send("t1", "长任务");
    const main = h.claude.sessions[0]!;
    const turnId = main.turnId!;
    // Completed assistant paragraph recorded before a tool call, plus still-streaming text.
    main.emit({ type: "message.completed", turnId, itemId: "seg-1", text: "已完成段落 A" });
    main.emit({ type: "message.delta", turnId, itemId: "seg-2", text: "流式草稿 B" });
    await h.sessions.idle();

    const sideId = await h.open();
    const anchor = h.read.sideAnchor(sideId)!;
    assert.equal(anchor.mainRunningPartial, "已完成段落 A\n流式草稿 B");

    // Idle-close the side chat's prewarmed fork, then let the SAME main turn continue streaming & recording.
    await h.sessions.closeIdleProviderSessions("claude");
    await h.sessions.idle();
    main.emit({ type: "message.delta", turnId, itemId: "seg-2", text: "，锚点之后的新增 C" });
    main.emit({ type: "message.completed", turnId, itemId: "seg-3", text: "锚点之后的完成段 D" });
    await h.sessions.idle();

    // Asking the side chat now must NOT native-fork the newer main state; fallback uses only the saved anchor snapshot.
    await h.send(sideId, "你当时看到什么？");
    const sideSession = h.claude.sessions.at(-1)!;
    assert.equal(sideSession.input.side?.mainNativeId, null, "same-turn growth forbids native fork from current state");
    assert.match(sideSession.input.side?.preface ?? "", /已完成段落 A[\s\S]*流式草稿 B/);
    assert.doesNotMatch(sideSession.input.side?.preface ?? "", /新增 C|完成段 D/);
    await h.reply(sideSession);

    // Promote keeps BOTH completed paragraph A and streaming draft B, and drops C & D from after open.
    const { threadId: childId } = await h.rpc["thread.side.promote"]({ commandId: randomUUID(), sideThreadId: sideId });
    const childTexts = h.texts(childId).join("\n");
    assert.match(childTexts, /已完成段落 A[\s\S]*流式草稿 B/);
    assert.doesNotMatch(childTexts, /新增 C|完成段 D/);
    main.reply("主回合收尾");
    await h.sessions.idle();
  });

  test("legacy side anchor with null contextAfter keeps pre-/clear main history in fallback", async () => {
    const h = await setup();
    await h.exchange("t1", "清空前的关键上下文 PIONEER-7");
    const sideId = await h.open();
    // Simulate a legacy anchor written before `contextAfter` was populated.
    const anchor = h.read.sideAnchor(sideId)!;
    h.db
      .prepare("UPDATE threads SET side_anchor = ? WHERE id = ?")
      .run(JSON.stringify({ ...anchor, contextAfter: null }), sideId);
    await h.sessions.closeIdleProviderSessions("claude");
    await h.sessions.idle();

    // Main conversation runs `/clear` after the side chat opened.
    h.run({ type: "thread.clearContext", threadId: "t1" });
    await h.sessions.idle();

    await h.send(sideId, "之前说了什么？");
    const fallbackSession = h.claude.sessions.at(-1)!;
    assert.equal(fallbackSession.input.side?.mainNativeId, null);
    assert.match(handedOff(fallbackSession) ?? "", /PIONEER-7/, "pre-/clear main history stays in fallback");
    await h.reply(fallbackSession);
  });
});

describe("side chat preface", () => {
  test("says what a side chat is, read-only while it is, and that a running main turn is not interrupted", () => {
    const idle = sidePreface({ readOnly: false, running: null });
    assert.match(idle, /side chat/);
    assert.doesNotMatch(idle, /read-only|still running/);
    const busy = sidePreface({ readOnly: true, running: { prompt: "x".repeat(5000), partial: "" } });
    assert.match(busy, /read-only/);
    assert.match(busy, /still running/);
    assert.ok(busy.length < 2000, "the request is cut");
    assert.doesNotMatch(busy, /replied by then/);
  });
});

test("revoked side prewarm does not open a provider after waiting in the thread queue", async () => {
  const h = await setup();
  const side = await h.open();
  await h.sessions.closeIdleProviderSessions("claude");
  const count = h.claude.sessions.length;
  let revoked = false;
  const block = h.sessions.exclusive(side, async () => {
    revoked = true;
  });
  await h.rpc["thread.side.open"](
    { threadId: "t1", commandId: randomUUID() },
    {
      connectionId: "device",
      authorize() {
        if (revoked) throw new Error("revoked");
      },
    },
  );
  await block;
  await h.sessions.idle();
  assert.equal(h.claude.sessions.length, count);
});

test("revocation during opening the promoted runtime prevents provider injection", async () => {
  let revoked = false;
  let revokeDuringOpen = false;
  const h = await setup({
    codex: {
      fork: {},
      beforeOpen: async () => {
        if (revokeDuringOpen) revoked = true;
      },
    },
  });
  h.run({ type: "thread.setModel", threadId: "t1", model: CODEX });
  await h.exchange("t1", "main", h.codex);
  const sideThreadId = await h.open();
  await h.exchange(sideThreadId, "side", h.codex);
  revokeDuringOpen = true;
  const { threadId } = await h.rpc["thread.side.promote"](
    { commandId: randomUUID(), sideThreadId },
    {
      connectionId: "device",
      authorize() {
        if (revoked) throw new Error("revoked");
      },
    },
  );
  assert.equal(revoked, true);
  const promoted = h.codex.sessions.at(-1)!;
  assert.equal(promoted.input.threadId, threadId);
  assert.equal(promoted.injected.length, 0);
});
