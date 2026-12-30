import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import { join } from "node:path";
import { rmSync } from "node:fs";
import { afterEach, describe, test } from "node:test";
import type { Command, Item, ModelSelection } from "@suco/protocol";
import { makeTempDir } from "../temp.ts";
import { createRpcHandlers } from "../api/rpc.ts";
import { ResumeUnavailable } from "../harnesses/contract.ts";
import { type FakeAdapterOptions, FakeAdapter, type FakeSession } from "../harnesses/fake/adapter.ts";
import { ProviderRegistry } from "../harnesses/registry.ts";
import { Orchestrator } from "../orchestration/orchestrator.ts";
import { project as projectHostEvent } from "../orchestration/projector.ts";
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
  return {
    db,
    orchestrator,
    providers,
    read,
    claude,
    codex,
    sessions,
    rpc,
    logs,
    run,
    send,
    reply,
    exchange,
    open,
    texts,
  };
}

/** The package a session's turn went with (inline) or was handed ahead of (injected), as one text. */
const handedOff = (s: FakeSession, turn = s.turns.length - 1) => {
  const handoff = s.turns[turn]?.handoff ?? s.injected[turn] ?? null;
  return handoff ? [handoff.header, ...handoff.records.map((r) => r.text), handoff.footer].join("\n") : null;
};
const rejected = (code: string) => (error: unknown) => error instanceof CommandRejected && error.code === code;

describe("side chats (旁聊)", () => {
  test("workspace commands use the live side conversation, which has no persistent binding", async () => {
    const h = await setup();
    const seen: (string | undefined)[] = [];
    h.providers.skills.register({
      provider: CODEX.provider,
      async discover(ctx) {
        seen.push(ctx.nativeThreadId);
        return { skills: [], error: null };
      },
    });
    h.run({ type: "thread.setModel", threadId: "t1", model: CODEX });
    await h.exchange("t1", "main", h.codex);
    const threadId = await h.open();
    await h.send(threadId, "side");
    const side = h.codex.sessions.find((s) => s.input.threadId === threadId)!;
    assert.equal(h.read.nativeThreadId(threadId, CODEX.provider), undefined);
    await h.rpc["providers.workspaceCommands"]({ threadId, provider: CODEX.provider });
    assert.deepEqual(seen, [side.nativeThreadId]);
    await h.reply(side);
  });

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
    assert.equal(anchor.nativeCut?.anchor, h.read.conversationTurns("t1", main.nativeThreadId)[0]!.anchor);
    assert.equal(anchor.mainTurnRunning, false);

    // Opened ahead of the first question: a fork of the main conversation, with no Suco tools.
    const fork = h.claude.sessions[1]!;
    assert.equal(fork.input.resume, null);
    assert.equal(fork.input.suco, null, "a side chat delegates nothing");
    assert.equal(fork.input.permissionMode, "plan");
    assert.equal(fork.input.side?.mainNativeId, main.nativeThreadId);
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

  test("while the main turn runs: its request and reply so far go before the question", async () => {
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
    // The main turn is not held up by the side chat.
    await h.exchange(sideId, "它在做什么？");
    await h.reply(main);
    assert.equal(h.texts("t1").at(-1), "re 跑一个很长的任务");
    assert.equal(h.read.activeTurn("t1"), undefined);
  });

  test("a fork that reports ResumeUnavailable: a new temporary conversation, handed the main conversation as it was", async () => {
    const h = await setup({ sideForkError: new ResumeUnavailable("fake: no such session") });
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

  test("an adapter without supportsSideFork opens a fresh temporary side session directly with anchored context", async () => {
    const h = await setup({ supportsSideFork: false });
    await h.exchange("t1", "项目代号 LANTERN-91");
    const sideId = await h.open();
    // Prewarm already opened a fresh session directly (mainNativeId === null), without attempting a native fork.
    assert.equal(h.claude.sessions.length, 2);
    const prewarmed = h.claude.sessions[1]!;
    assert.equal(prewarmed.input.side?.mainNativeId, null);
    assert.equal(
      h.logs.some((l) => l.includes("cannot fork")),
      false,
      "known-incapable adapter takes the normal fresh-session path without fallback warnings",
    );
    await h.exchange("t1", "后来的消息");
    await h.exchange(sideId, "项目代号是什么？");
    assert.equal(h.claude.sessions.length, 2, "reused the prewarmed fresh side session");
    const pkg = handedOff(prewarmed) ?? "";
    assert.match(pkg, /LANTERN-91/);
    assert.doesNotMatch(pkg, /后来的消息/, "anchored context stops where the side chat opened");
  });

  test("a non-ResumeUnavailable side fork error propagates without fallback and does not poison future opens", async () => {
    const h = await setup({ sideForkError: new Error("transport disconnected") });
    await h.exchange("t1", "项目代号 LANTERN-91");
    const main = h.claude.sessions[0]!;
    const sideId = await h.open();
    // Prewarm failed with a transport error (not ResumeUnavailable) and did NOT fall back to a fresh session.
    assert.equal(h.claude.sessions.length, 1);
    assert.equal(
      h.logs.some((l) => l.includes("cannot fork")),
      false,
    );

    // Sending a message while the transport error persists fails the turn instead of masking it with a fresh session.
    await h.send(sideId, "第一次问");
    assert.equal(h.claude.sessions.length, 1);
    const failedTurn = h.read.turnsFrom(sideId).at(-1)!;
    assert.equal(failedTurn.status, "failed");
    assert.match(failedTurn.error ?? "", /transport disconnected/);

    // Once the transient failure clears, the next open still tries native fork (not mis-downgraded by earlier failure).
    h.claude.options.sideForkError = undefined;
    await h.exchange(sideId, "第二次问");
    const forked = h.claude.sessions.at(-1)!;
    assert.equal(forked.input.side?.mainNativeId, main.nativeThreadId);
    assert.doesNotMatch(
      handedOff(forked) ?? "",
      /LANTERN-91/,
      "native fork keeps main history natively instead of falling back to main handoff",
    );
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

  test("an empty shared side chat stays live while main moves on; after it drops, reopen uses the saved anchor", async () => {
    const h = await setup();
    await h.exchange("t1", "项目代号 LANTERN-91");
    const first = await h.open();
    const fork = h.claude.sessions.at(-1)!;
    await h.exchange("t1", "m2");
    const second = await h.open();
    assert.equal(second, first);
    assert.equal(fork.closed, false);

    // Once the live fork drops after the main conversation moved on, the next open builds from the saved anchor.
    assert.ok(fork.input.side?.mainNativeId);
    fork.emit({ type: "session.failed", message: "fake: connection lost" });
    await h.sessions.idle();
    await h.exchange(second, "项目代号是什么？");
    const fresh = h.claude.sessions.at(-1)!;
    assert.notEqual(fresh, fork);
    assert.equal(fresh.input.side?.mainNativeId, null);
    assert.match(handedOff(fresh) ?? "", /LANTERN-91/);
    assert.doesNotMatch(handedOff(fresh) ?? "", /\bm2\b/, "main messages after anchor stay excluded");
  });

  test("a prewarmed native side fork that drops with session.failed while main is unchanged still retries native fork", async () => {
    const h = await setup();
    await h.exchange("t1", "项目代号 LANTERN-91");
    const main = h.claude.sessions[0]!;
    const sideId = await h.open();
    const prewarmed = h.claude.sessions[1]!;
    assert.equal(prewarmed.input.side?.mainNativeId, main.nativeThreadId);

    // Ordinary disconnect before any side turn (and with main unchanged) must not silently disable native fork.
    prewarmed.emit({ type: "session.failed", message: "transport disconnected" });
    await h.sessions.idle();

    await h.exchange(sideId, "项目代号是什么？");
    const reopened = h.claude.sessions.at(-1)!;
    assert.notEqual(reopened, prewarmed);
    assert.equal(reopened.input.side?.mainNativeId, main.nativeThreadId);
    assert.equal(handedOff(reopened), null);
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

test("P1-03: thread.sendMessage enforces expectedPermissionMode atomically and preserves side chat permission & nesting rules", async () => {
  const h = await setup();
  const sideId = await h.open();
  assert.equal(h.read.thread(sideId)?.permissionMode, "plan");

  // 1. Matching expectedPermissionMode succeeds.
  h.run({
    type: "thread.sendMessage",
    threadId: sideId,
    messageId: "m-plan-ok",
    text: "read-only question",
    expectedPermissionMode: "plan",
  });
  await h.sessions.idle();
  await h.reply(h.claude.sessions.at(-1)!);
  assert.deepEqual(h.texts(sideId), ["read-only question", "re read-only question"]);

  // 2. User switches side chat to writable mode ("full"); reopening reuses the same side chat and preserves "full".
  h.run({ type: "thread.setPermissionMode", threadId: sideId, permissionMode: "full" });
  const reopened = await h.open();
  assert.equal(reopened, sideId);
  assert.equal(h.read.thread(sideId)?.permissionMode, "full");

  // 3. Mismatched expectedPermissionMode ("plan") is rejected atomically with zero side effects.
  const seqBefore = h.orchestrator.events.headSequence();
  assert.throws(
    () =>
      h.run({
        type: "thread.sendMessage",
        threadId: sideId,
        messageId: "m-mismatch",
        text: "must not send silently",
        expectedPermissionMode: "plan",
      }),
    rejected("permission_mode_changed"),
  );
  assert.equal(h.orchestrator.events.headSequence(), seqBefore, "atomic rejection writes no events");
  assert.equal(h.read.activeTurn(sideId), undefined);
  assert.equal(h.read.queue(sideId).length, 0);
  assert.equal(h.read.messageIdTaken("m-mismatch"), false);

  // 4. Matching expectedPermissionMode ("full") after explicit confirmation succeeds.
  h.run({
    type: "thread.sendMessage",
    threadId: sideId,
    messageId: "m-full-ok",
    text: "confirmed writable send",
    expectedPermissionMode: "full",
  });
  await h.sessions.idle();
  await h.reply(h.claude.sessions.at(-1)!);
  assert.deepEqual(h.texts(sideId), [
    "read-only question",
    "re read-only question",
    "confirmed writable send",
    "re confirmed writable send",
  ]);

  // 5. Omitting expectedPermissionMode remains backwards-compatible for ordinary sends.
  h.run({
    type: "thread.sendMessage",
    threadId: sideId,
    messageId: "m-no-guard",
    text: "plain send",
  });
  await h.sessions.idle();
  await h.reply(h.claude.sessions.at(-1)!);
  assert.equal(h.texts(sideId).at(-2), "plain send");

  // 6. Opening a nested side chat from a side chat is still refused.
  await assert.rejects(
    h.rpc["thread.side.open"]({ threadId: sideId, commandId: randomUUID() }),
    (err: unknown) =>
      (err as { reason?: string; code?: string }).reason === "side_invalid" ||
      (err as { code?: string }).code === "side_invalid",
  );
});

test("R1-4: queued expectedPermissionMode pauses on permission escalation until explicit resume, and pending turns are blocked before provider execution", async () => {
  // 1. Busy plan side chat: queued message with expectedPermissionMode="plan" pauses on switch to "full"
  // and does NOT run automatically when the active turn finishes; explicit queue.resume clears constraint and runs it.
  {
    const h = await setup();
    const sideId = await h.open();
    assert.equal(h.read.thread(sideId)?.permissionMode, "plan");

    // Start first turn (stays running while we queue the second).
    h.run({
      type: "thread.sendMessage",
      threadId: sideId,
      messageId: "m-first",
      text: "first turn",
      expectedPermissionMode: "plan",
    });
    await h.sessions.idle();
    const firstSession = h.claude.sessions.at(-1)!;
    assert.equal(firstSession.turns.length, 1);

    // Queue a second message constrained to "plan".
    h.run({
      type: "thread.sendMessage",
      threadId: sideId,
      messageId: "m-queued-plan",
      text: "must stay plan",
      expectedPermissionMode: "plan",
    });
    const queuedBefore = h.read.queueEntry("m-queued-plan");
    assert.equal(queuedBefore?.pausedAt, null);
    assert.equal(queuedBefore?.expectedPermissionMode, "plan");

    // Escalate side chat permission to "full" while first turn is running -> pauses queued entry in the same transaction.
    h.run({ type: "thread.setPermissionMode", threadId: sideId, permissionMode: "full" });
    const pausedAfter = h.read.queueEntry("m-queued-plan");
    assert.notEqual(pausedAfter?.pausedAt, null);
    assert.equal(pausedAfter?.pauseReason, "permission_changed");

    // Attempting queue.sendNow while permission mismatches is rejected.
    assert.throws(
      () => h.run({ type: "queue.sendNow", threadId: sideId, messageId: "m-queued-plan" }),
      rejected("permission_mode_changed"),
    );

    // Finish first turn -> queued entry must NOT auto-run under "full"!
    await h.reply(firstSession);
    await h.sessions.idle();
    assert.equal(h.read.activeTurn(sideId), undefined);
    assert.equal(h.read.queueEntry("m-queued-plan")?.pauseReason, "permission_changed");
    assert.equal(firstSession.turns.length, 1, "provider never received escalated queued message automatically");

    // User explicitly clicks resume with confirmed permission mode & entryIds -> rebinds expectedPermissionMode and runs it.
    assert.throws(() => h.run({ type: "queue.resume", threadId: sideId }), rejected("permission_mode_changed"));
    assert.throws(
      () => h.run({ type: "queue.resume", threadId: sideId, expectedPermissionMode: "full" }),
      rejected("permission_mode_changed"),
    );
    h.run({
      type: "queue.resume",
      threadId: sideId,
      entryIds: ["m-queued-plan"],
      expectedPermissionMode: "full",
    });
    await h.sessions.idle();
    assert.equal(firstSession.turns.length, 2, "explicit queue.resume runs the queued message");
    await h.reply(firstSession);
  }

  // 2. Idle plan side chat: pending turn created with expectedPermissionMode="plan", then permission switches to "full"
  // before provider startTurn executes -> SessionManager fails the turn before calling provider startTurn.
  {
    let armSwitch = false;
    let switched = false;
    let sideId = "";
    let h!: Awaited<ReturnType<typeof setup>>;
    h = await setup({
      beforeOpen: async () => {
        if (armSwitch && !switched) {
          switched = true;
          h.run({ type: "thread.setPermissionMode", threadId: sideId, permissionMode: "full" });
        }
      },
    });
    sideId = await h.open();
    // Close any prewarmed idle session so sendMessage enters beforeOpen while turn is still pending.
    await h.sessions.closeIdleProviderSessions("claude");
    armSwitch = true;
    const turnsBefore = h.claude.sessions.reduce((acc, s) => acc + s.turns.length, 0);

    h.run({
      type: "thread.sendMessage",
      threadId: sideId,
      messageId: "m-pending-race",
      text: "must not escalate in pending turn",
      expectedPermissionMode: "plan",
    });
    await h.sessions.idle();

    const turnsAfter = h.claude.sessions.reduce((acc, s) => acc + s.turns.length, 0);
    assert.equal(turnsAfter, turnsBefore, "provider startTurn was never called after permission escalated");
    const history = h.read.history(sideId, null, 20);
    const failedTurn = history.turns.find((t) => t.status === "failed");
    assert.ok(failedTurn, "pending turn failed atomically before provider execution");
    assert.match(String(failedTurn.error), /permission_mode_changed/);
    assert.equal(
      history.items.some((i) => i.id === "m-pending-race" && i.kind === "user_message"),
      true,
      "original user message stays visible in history",
    );
  }
});

test("R1-5: promoted child thread persists promotedFromSideId in projection and snapshot for cross-restart draft recovery", async () => {
  const h = await setup();
  const sideId = await h.open();
  await h.exchange(sideId, "side question");
  const { threadId } = await h.rpc["thread.side.promote"]({ commandId: randomUUID(), sideThreadId: sideId });
  assert.equal(h.read.thread(threadId)?.promotedFromSideId, sideId);
  const snap = h.read.snapshot(Date.now());
  const promoted = snap.threads.find((t) => t.id === threadId);
  assert.equal(promoted?.promotedFromSideId, sideId);
});

test("R1-4 (restore): withdrawing and undoing a queued message preserves expectedPermissionMode across permission switches in both orders", async () => {
  // Order A: queue (plan) -> withdraw -> undo (still plan) -> switch to full -> paused as permission_changed, never auto-runs.
  {
    const h = await setup();
    const sideId = await h.open();
    h.run({
      type: "thread.sendMessage",
      threadId: sideId,
      messageId: "m-run-a",
      text: "active",
      expectedPermissionMode: "plan",
    });
    await h.sessions.idle();
    const session = h.claude.sessions.at(-1)!;

    h.run({
      type: "thread.sendMessage",
      threadId: sideId,
      messageId: "m-q-a",
      text: "stay plan after undo",
      expectedPermissionMode: "plan",
    });
    const entry = h.read.queueEntry("m-q-a")!;
    h.run({ type: "queue.remove", threadId: sideId, messageId: "m-q-a" });
    h.run({
      type: "queue.restore",
      threadId: sideId,
      entries: [
        {
          messageId: entry.id,
          text: entry.text,
          resources: entry.resources,
          references: entry.references,
          position: entry.position,
          pauseReason: entry.pauseReason,
          expectedPermissionMode: entry.expectedPermissionMode,
        },
      ],
    });
    assert.equal(h.read.queueEntry("m-q-a")?.expectedPermissionMode, "plan");
    h.run({ type: "thread.setPermissionMode", threadId: sideId, permissionMode: "full" });
    assert.equal(h.read.queueEntry("m-q-a")?.pauseReason, "permission_changed");
    await h.reply(session);
    await h.sessions.idle();
    assert.equal(session.turns.length, 1, "restored entry must not auto-run under full after undo");
  }

  // Order B: queue (plan) -> withdraw -> switch to full -> undo -> restored directly paused as permission_changed, never auto-runs.
  {
    const h = await setup();
    const sideId = await h.open();
    h.run({
      type: "thread.sendMessage",
      threadId: sideId,
      messageId: "m-run-b",
      text: "active",
      expectedPermissionMode: "plan",
    });
    await h.sessions.idle();
    const session = h.claude.sessions.at(-1)!;

    h.run({
      type: "thread.sendMessage",
      threadId: sideId,
      messageId: "m-q-b",
      text: "undo after escalation",
      expectedPermissionMode: "plan",
    });
    const entry = h.read.queueEntry("m-q-b")!;
    h.run({ type: "queue.remove", threadId: sideId, messageId: "m-q-b" });
    h.run({ type: "thread.setPermissionMode", threadId: sideId, permissionMode: "full" });
    h.run({
      type: "queue.restore",
      threadId: sideId,
      entries: [
        {
          messageId: entry.id,
          text: entry.text,
          resources: entry.resources,
          references: entry.references,
          position: entry.position,
          pauseReason: entry.pauseReason,
          expectedPermissionMode: entry.expectedPermissionMode,
        },
      ],
    });
    assert.equal(h.read.queueEntry("m-q-b")?.expectedPermissionMode, "plan");
    assert.equal(h.read.queueEntry("m-q-b")?.pauseReason, "permission_changed");
    assert.notEqual(h.read.queueEntry("m-q-b")?.pausedAt, null);
    await h.reply(session);
    await h.sessions.idle();
    assert.equal(session.turns.length, 1, "restored entry after escalation must stay paused and never auto-run");
  }
});

test("F-01: resuming protected queued entries preserves expectedPermissionMode across subsequent permission switches, repeats, races, restarts, archive, undo, mixed entries, sendNow/steer, and legacy events", async () => {
  // 1. Core repro: plan side chat runs A, queues B & C with expectedPermissionMode="plan" -> switch to ask (pauses B & C)
  // -> finish A -> switch back to plan -> queue.resume(expectedPermissionMode="plan") -> B starts -> while B runs switch to full
  // -> finish B -> C MUST re-pause as permission_changed and never enter a new turn under full!
  {
    const h = await setup();
    const sideId = await h.open();
    assert.equal(h.read.thread(sideId)?.permissionMode, "plan");

    h.run({
      type: "thread.sendMessage",
      threadId: sideId,
      messageId: "m-a",
      text: "A",
      expectedPermissionMode: "plan",
    });
    await h.sessions.idle();
    const session = h.claude.sessions.at(-1)!;
    assert.equal(session.turns.length, 1);

    h.run({
      type: "thread.sendMessage",
      threadId: sideId,
      messageId: "m-b",
      text: "B",
      expectedPermissionMode: "plan",
    });
    h.run({
      type: "thread.sendMessage",
      threadId: sideId,
      messageId: "m-c",
      text: "C",
      expectedPermissionMode: "plan",
    });

    // Switch to ask -> pauses both B & C
    h.run({ type: "thread.setPermissionMode", threadId: sideId, permissionMode: "ask" });
    assert.equal(h.read.queueEntry("m-b")?.pauseReason, "permission_changed");
    assert.equal(h.read.queueEntry("m-c")?.pauseReason, "permission_changed");

    // Finish A -> neither B nor C runs
    await h.reply(session);
    assert.equal(session.turns.length, 1);

    // Switch back to plan and confirm resume under plan -> B starts, C remains queued & protected under plan
    h.run({ type: "thread.setPermissionMode", threadId: sideId, permissionMode: "plan" });
    h.run({ type: "queue.resume", threadId: sideId, expectedPermissionMode: "plan" });
    await h.sessions.idle();
    assert.equal(session.turns.length, 2);
    assert.equal(h.read.activeTurn(sideId)?.expectedPermissionMode, "plan");
    const cAfterResume = h.read.queueEntry("m-c");
    assert.equal(cAfterResume?.pausedAt, null);
    assert.equal(cAfterResume?.expectedPermissionMode, "plan");

    // While B runs, switch to full -> C immediately re-pauses as permission_changed
    h.run({ type: "thread.setPermissionMode", threadId: sideId, permissionMode: "full" });
    assert.equal(h.read.queueEntry("m-c")?.pauseReason, "permission_changed");
    assert.notEqual(h.read.queueEntry("m-c")?.pausedAt, null);
    assert.equal(h.read.queueEntry("m-c")?.expectedPermissionMode, "plan");

    // Finish B -> C must NOT start under full!
    await h.reply(session);
    assert.equal(session.turns.length, 2, "C must never auto-run under full after prior resume");
    assert.equal(h.read.activeTurn(sideId), undefined);
    assert.equal(h.read.queueEntry("m-c")?.pauseReason, "permission_changed");

    // Stale confirmation (plan) or omitted expectedPermissionMode is rejected atomically while thread is full
    const seqBefore = h.orchestrator.events.headSequence();
    assert.throws(
      () => h.run({ type: "queue.resume", threadId: sideId, expectedPermissionMode: "plan" }),
      rejected("permission_mode_changed"),
    );
    assert.throws(() => h.run({ type: "queue.resume", threadId: sideId }), rejected("permission_mode_changed"));
    assert.equal(h.orchestrator.events.headSequence(), seqBefore, "rejected resume writes no events");

    // Repeated switch: switch to ask, resume under ask with explicit entryIds, confirm C runs under ask
    h.run({ type: "thread.setPermissionMode", threadId: sideId, permissionMode: "ask" });
    assert.throws(
      () => h.run({ type: "queue.resume", threadId: sideId, expectedPermissionMode: "ask" }),
      rejected("permission_mode_changed"),
    );
    h.run({ type: "queue.resume", threadId: sideId, entryIds: ["m-c"], expectedPermissionMode: "ask" });
    await h.sessions.idle();
    assert.equal(session.turns.length, 3);
    assert.equal(h.read.activeTurn(sideId)?.expectedPermissionMode, "ask");
    await h.reply(session);
  }

  // 2. Mixed protected + ordinary entries, plus withdraw & undo after resume
  {
    const h = await setup();
    const sideId = await h.open();
    h.run({
      type: "thread.sendMessage",
      threadId: sideId,
      messageId: "m-1",
      text: "turn 1",
      expectedPermissionMode: "plan",
    });
    await h.sessions.idle();
    const session = h.claude.sessions.at(-1)!;

    // Queue protected P1, ordinary O1, and protected P2
    h.run({
      type: "thread.sendMessage",
      threadId: sideId,
      messageId: "m-p1",
      text: "P1",
      expectedPermissionMode: "plan",
    });
    h.run({ type: "thread.sendMessage", threadId: sideId, messageId: "m-o1", text: "O1" });
    h.run({
      type: "thread.sendMessage",
      threadId: sideId,
      messageId: "m-p2",
      text: "P2",
      expectedPermissionMode: "plan",
    });

    // Simulate Host restart: stop old SessionManager, run host.recover (pauses all 3), start fresh SessionManager
    await h.sessions.stop();
    h.run({ type: "host.recover" });
    const sessions2 = new SessionManager({
      orchestrator: h.orchestrator,
      providers: new ProviderRegistry([h.claude, h.codex], { log: () => {}, quotaIntervalMs: 0 }),
      log: () => {},
      sucoServer: () => ({ url: "http://suco", token: "t", instructions: "suco" }),
    });
    sessions2.start();
    cleanups.push(() => sessions2.stop());
    await sessions2.idle();
    assert.equal(h.read.queueEntry("m-p1")?.pauseReason, "host_restarted");
    assert.equal(h.read.queueEntry("m-o1")?.pauseReason, "host_restarted");
    assert.equal(h.read.queueEntry("m-p2")?.pauseReason, "host_restarted");

    // Switch to ask after restart -> omitting expectedPermissionMode or stale plan must fail closed
    h.run({ type: "thread.setPermissionMode", threadId: sideId, permissionMode: "ask" });
    assert.throws(() => h.run({ type: "queue.resume", threadId: sideId }), rejected("permission_mode_changed"));
    assert.throws(
      () => h.run({ type: "queue.resume", threadId: sideId, expectedPermissionMode: "plan" }),
      rejected("permission_mode_changed"),
    );

    // Resume confirming ask with explicit entryIds -> P1 runs (rebound to ask), O1 stays unprotected (undefined), P2 rebound to ask
    assert.throws(
      () => h.run({ type: "queue.resume", threadId: sideId, expectedPermissionMode: "ask" }),
      rejected("permission_mode_changed"),
    );
    h.run({
      type: "queue.resume",
      threadId: sideId,
      entryIds: ["m-p1", "m-o1", "m-p2"],
      expectedPermissionMode: "ask",
    });
    await sessions2.idle();
    const sessionAfterRecover = h.claude.sessions.at(-1)!;
    assert.equal(h.read.activeTurn(sideId)?.expectedPermissionMode, "ask");
    assert.equal(h.read.queueEntry("m-o1")?.expectedPermissionMode, undefined);
    assert.equal(h.read.queueEntry("m-p2")?.expectedPermissionMode, "ask");

    // Withdraw P2 and undo while still in ask -> P2 keeps expectedPermissionMode="ask"
    const p2Before = h.read.queueEntry("m-p2")!;
    h.run({ type: "queue.remove", threadId: sideId, messageId: "m-p2" });
    h.run({
      type: "queue.restore",
      threadId: sideId,
      entries: [
        {
          messageId: p2Before.id,
          text: p2Before.text,
          resources: p2Before.resources,
          references: p2Before.references,
          position: p2Before.position,
          pauseReason: p2Before.pauseReason,
          expectedPermissionMode: p2Before.expectedPermissionMode,
        },
      ],
    });
    assert.equal(h.read.queueEntry("m-p2")?.expectedPermissionMode, "ask");

    // Switch to full while P1 runs -> O1 (ordinary) stays unpaused, P2 (protected) pauses as permission_changed
    h.run({ type: "thread.setPermissionMode", threadId: sideId, permissionMode: "full" });
    assert.equal(h.read.queueEntry("m-o1")?.pausedAt, null, "ordinary entry is not spuriously paused");
    assert.equal(
      h.read.queueEntry("m-p2")?.pauseReason,
      "permission_changed",
      "protected entry pauses on switch to full",
    );

    // Finish P1 -> O1 runs automatically under full, P2 stays paused!
    sessionAfterRecover.reply("re P1");
    await sessions2.idle();
    assert.equal(h.read.activeTurn(sideId)?.expectedPermissionMode, undefined);
    sessionAfterRecover.reply("re O1");
    await sessions2.idle();
    assert.equal(h.read.activeTurn(sideId), undefined);
    assert.equal(h.read.queueEntry("m-p2")?.pauseReason, "permission_changed");
    assert.equal(session.closed || sessionAfterRecover.turns.length >= 2, true);
  }

  // 3. Archive + unarchive + permission change while archived
  {
    const h = await setup();
    const sideId = await h.open();
    h.run({
      type: "thread.sendMessage",
      threadId: sideId,
      messageId: "m-ar-1",
      text: "active",
      expectedPermissionMode: "plan",
    });
    await h.sessions.idle();
    const session = h.claude.sessions.at(-1)!;
    h.run({
      type: "thread.sendMessage",
      threadId: sideId,
      messageId: "m-ar-2",
      text: "queued 2",
      expectedPermissionMode: "plan",
    });
    h.run({
      type: "thread.sendMessage",
      threadId: sideId,
      messageId: "m-ar-3",
      text: "queued 3",
      expectedPermissionMode: "plan",
    });

    h.run({ type: "thread.archive", threadId: sideId, includeChildren: false });
    await h.reply(session);
    assert.equal(h.read.queueEntry("m-ar-2")?.pauseReason, "archived");
    assert.equal(h.read.queueEntry("m-ar-2")?.expectedPermissionMode, "plan");

    h.run({ type: "thread.setPermissionMode", threadId: sideId, permissionMode: "ask" });
    h.run({ type: "thread.unarchive", threadId: sideId });
    assert.throws(() => h.run({ type: "queue.resume", threadId: sideId }), rejected("permission_mode_changed"));
    assert.throws(
      () => h.run({ type: "queue.resume", threadId: sideId, expectedPermissionMode: "ask" }),
      rejected("permission_mode_changed"),
    );
    h.run({ type: "queue.resume", threadId: sideId, entryIds: ["m-ar-2", "m-ar-3"], expectedPermissionMode: "ask" });
    await h.sessions.idle();
    assert.equal(h.read.queueEntry("m-ar-3")?.expectedPermissionMode, "ask");
    h.run({ type: "thread.setPermissionMode", threadId: sideId, permissionMode: "full" });
    assert.equal(h.read.queueEntry("m-ar-3")?.pauseReason, "permission_changed");
    await h.reply(h.claude.sessions.at(-1)!);
    assert.equal(h.read.activeTurn(sideId), undefined, "m-ar-3 stays paused after m-ar-2 completes under full");
  }

  // 4. Steer checkDelivery race: sendNow starts steering under matching mode, permission changes before provider steerTurn delivers
  {
    const h = await setup();
    const sideId = await h.open();
    h.run({
      type: "thread.sendMessage",
      threadId: sideId,
      messageId: "m-st-1",
      text: "running",
      expectedPermissionMode: "plan",
    });
    await h.sessions.idle();
    const session = h.claude.sessions.at(-1)!;
    h.run({
      type: "thread.sendMessage",
      threadId: sideId,
      messageId: "m-st-2",
      text: "steer me",
      expectedPermissionMode: "plan",
    });

    // Intercept steerTurn to flip permissionMode right before checkDelivery() runs
    const origSteer = session.steerTurn.bind(session);
    session.steerTurn = async (input, authorize) => {
      h.run({ type: "thread.setPermissionMode", threadId: sideId, permissionMode: "full" });
      authorize?.();
      return origSteer(input);
    };

    h.run({ type: "queue.sendNow", threadId: sideId, messageId: "m-st-2" });
    await h.sessions.idle();
    assert.equal(session.steers.length, 0, "provider never received steer after permission changed before delivery");
    assert.equal(h.read.queueEntry("m-st-2")?.steering, false);
    assert.equal(h.read.queueEntry("m-st-2")?.pauseReason, "permission_changed");
    assert.equal(h.read.queueEntry("m-st-2")?.expectedPermissionMode, "plan");
    await h.reply(session);
    assert.equal(session.turns.length, 1, "rejected steer remains paused after active turn finishes");
  }

  // 5. Historical queue.resumed event without confirmedPermissionMode does not erase expected_permission_mode in DB projection
  {
    const h = await setup();
    const sideId = await h.open();
    h.run({
      type: "thread.sendMessage",
      threadId: sideId,
      messageId: "m-leg-1",
      text: "running",
      expectedPermissionMode: "plan",
    });
    await h.sessions.idle();
    h.run({
      type: "thread.sendMessage",
      threadId: sideId,
      messageId: "m-leg-2",
      text: "legacy",
      expectedPermissionMode: "plan",
    });
    h.run({ type: "thread.setPermissionMode", threadId: sideId, permissionMode: "ask" });
    assert.equal(h.read.queueEntry("m-leg-2")?.pauseReason, "permission_changed");

    // Apply legacy queue.resumed directly through Host projector (no confirmedPermissionMode)
    projectHostEvent(h.db, {
      sequence: 99999,
      eventId: "legacy-resume-1",
      occurredAt: Date.now(),
      commandId: null,
      type: "queue.resumed",
      payload: { threadId: sideId, entryIds: ["m-leg-2"] },
    });
    const afterLegacy = h.read.queueEntry("m-leg-2");
    assert.equal(afterLegacy?.pausedAt, null);
    assert.equal(afterLegacy?.pauseReason, null);
    assert.equal(afterLegacy?.expectedPermissionMode, "plan", "legacy event preserves expected_permission_mode");
    await h.reply(h.claude.sessions.at(-1)!);
  }
});

// Helper: creates an in-memory Orchestrator with a side chat in `plan` mode, turn A running,
// protected in-flight steering entry B (expectedPermissionMode="plan"), optional extra queued entries,
// then interrupts turn A.
function prepareInFlightSteerScenario(options: {
  withOrdinaryC?: boolean;
  withProtectedD?: boolean;
  switchToFull?: boolean;
}) {
  const db = openDatabase(":memory:");
  const o = new Orchestrator(db);
  const r = o.readModel;
  const id = "side-f01";
  let seq = 0;
  const run = (command: Parameters<typeof o.dispatch>[0]["command"]) =>
    o.dispatch({ commandId: `c-${++seq}`, command });

  run({ type: "thread.create", threadId: "parent", projectId: null, title: "", ...THREAD_DEFAULTS });
  run({
    type: "side.open",
    threadId: id,
    ownerThreadId: "parent",
    anchor: {
      mainProvider: "claude",
      mainNativeId: null,
      throughTurnId: null,
      claudeMessageUuid: null,
      codexLastTurnId: null,
      throughOrdinal: 0,
      mainTurnRunning: false,
      mainRunningPrompt: null,
      runningTurnId: null,
      mainRunningPartial: null,
      contextAfter: 0,
    },
  });
  assert.equal(r.thread(id)?.permissionMode, "plan");
  run({ type: "thread.sendMessage", threadId: id, messageId: "A", text: "A", expectedPermissionMode: "plan" });
  const turnId = r.activeTurn(id)!.id;
  run({ type: "turn.markStarted", threadId: id, turnId, nativeTurnId: "nA", conversation: "conv" });
  run({ type: "thread.sendMessage", threadId: id, messageId: "B", text: "B", expectedPermissionMode: "plan" });
  if (options.withOrdinaryC) {
    run({ type: "thread.sendMessage", threadId: id, messageId: "C", text: "C" });
  }
  if (options.withProtectedD) {
    run({ type: "thread.sendMessage", threadId: id, messageId: "D", text: "D", expectedPermissionMode: "plan" });
  }
  run({ type: "queue.sendNow", threadId: id, messageId: "B" });
  run({ type: "turn.interrupt", threadId: id, turnId });
  if (options.switchToFull !== false) {
    run({ type: "thread.setPermissionMode", threadId: id, permissionMode: "full" });
  }
  return { db, o, r, id, turnId, run };
}

test("F-01 (round-2 fix): queue.resume excludes in-flight steering entries across mixed queues, receipt orders, only-B, steered, and uncertain outcomes", async () => {
  // 1 & 2. Mixed queue (in-flight protected B + ordinary C) under both receipt orders
  for (const order of ["steerFailed-first", "turnCompleted-first"] as const) {
    const { db, o, r, id, turnId, run } = prepareInFlightSteerScenario({ withOrdinaryC: true });
    try {
      const beforeSeq = o.events.headSequence();
      run({ type: "queue.resume", threadId: id });
      const resumeEvents = o.events.readAfter(beforeSeq, 20);
      const resumed = resumeEvents.find((e) => e.type === "queue.resumed");
      assert.ok(resumed && resumed.type === "queue.resumed");
      assert.deepEqual(resumed.payload.entryIds, ["C"], `${order}: only C is resumed, never in-flight B`);
      assert.equal(resumed.payload.confirmedPermissionMode, undefined);

      const bAfterResume = r.queueEntry("B")!;
      assert.equal(bAfterResume.steering, true);
      assert.equal(bAfterResume.pauseReason, "stopped");
      assert.equal(bAfterResume.expectedPermissionMode, "plan");

      if (order === "steerFailed-first") {
        run({ type: "queue.markSteerFailed", threadId: id, messageId: "B" });
        run({ type: "turn.markCompleted", threadId: id, turnId, status: "interrupted", error: null, usage: null });
      } else {
        run({ type: "turn.markCompleted", threadId: id, turnId, status: "interrupted", error: null, usage: null });
        assert.equal(r.activeTurn(id), undefined, "thread waits for unresolved steer B before starting C");
        run({ type: "queue.markSteerFailed", threadId: id, messageId: "B" });
      }

      // B remains paused with permission_changed & plan; C starts next
      const bFinal = r.queueEntry("B")!;
      assert.equal(bFinal.steering, false);
      assert.notEqual(bFinal.pausedAt, null);
      assert.equal(bFinal.pauseReason, "permission_changed");
      assert.equal(bFinal.expectedPermissionMode, "plan");

      const nextTurn = r.activeTurn(id);
      assert.ok(nextTurn, `${order}: resumed ordinary C starts`);
      assert.equal(nextTurn.expectedPermissionMode, undefined);
      assert.deepEqual(
        r.history(id, null, 50).items.map((i) => (i.kind === "user_message" ? i.text : "")),
        ["A", "C"],
        `${order}: B must NOT enter history or run under full`,
      );
    } finally {
      db.close();
    }
  }

  // 3. Even if caller passes expectedPermissionMode="full" with entryIds=["D"], in-flight B is still excluded
  {
    const { db, o, r, id, turnId, run } = prepareInFlightSteerScenario({ withProtectedD: true });
    try {
      const beforeSeq = o.events.headSequence();
      run({ type: "queue.resume", threadId: id, entryIds: ["D"], expectedPermissionMode: "full" });
      const resumed = o.events.readAfter(beforeSeq, 20).find((e) => e.type === "queue.resumed");
      assert.ok(resumed && resumed.type === "queue.resumed");
      assert.deepEqual(resumed.payload.entryIds, ["D"]);
      assert.equal(resumed.payload.confirmedPermissionMode, "full");
      assert.equal(r.queueEntry("D")?.expectedPermissionMode, "full");
      assert.equal(r.queueEntry("B")?.steering, true);
      assert.equal(r.queueEntry("B")?.pauseReason, "stopped");
      assert.equal(r.queueEntry("B")?.expectedPermissionMode, "plan");

      run({ type: "queue.markSteerFailed", threadId: id, messageId: "B" });
      run({ type: "turn.markCompleted", threadId: id, turnId, status: "interrupted", error: null, usage: null });
      assert.equal(r.queueEntry("B")?.pauseReason, "permission_changed");
      assert.equal(r.queueEntry("B")?.expectedPermissionMode, "plan");
      assert.deepEqual(
        r.history(id, null, 50).items.map((i) => (i.kind === "user_message" ? i.text : "")),
        ["A", "D"],
      );
    } finally {
      db.close();
    }
  }

  // 4. Only in-flight B in queue: queue.resume is a safe no-op (even with expectedPermissionMode="full"), B stays paused
  {
    const { db, o, r, id, turnId, run } = prepareInFlightSteerScenario({});
    try {
      const beforeSeq = o.events.headSequence();
      run({ type: "queue.resume", threadId: id });
      run({ type: "queue.resume", threadId: id, expectedPermissionMode: "full" });
      assert.deepEqual(o.events.readAfter(beforeSeq, 20), [], "resume with only in-flight B emits zero events");
      assert.equal(r.queueEntry("B")?.steering, true);
      assert.equal(r.queueEntry("B")?.pauseReason, "stopped");
      assert.equal(r.queueEntry("B")?.expectedPermissionMode, "plan");

      run({ type: "queue.markSteerFailed", threadId: id, messageId: "B" });
      run({ type: "turn.markCompleted", threadId: id, turnId, status: "interrupted", error: null, usage: null });
      assert.equal(r.activeTurn(id), undefined, "no turn starts when only B is in queue");
      assert.equal(r.queueEntry("B")?.steering, false);
      assert.equal(r.queueEntry("B")?.pauseReason, "permission_changed");
      assert.equal(r.queueEntry("B")?.expectedPermissionMode, "plan");
    } finally {
      db.close();
    }
  }

  // 5. Same permission mode (stays plan): late steer failure preserves original stopped pause and does not auto-start B
  {
    const { db, r, id, turnId, run } = prepareInFlightSteerScenario({ withOrdinaryC: true, switchToFull: false });
    try {
      run({ type: "queue.resume", threadId: id });
      run({ type: "queue.markSteerFailed", threadId: id, messageId: "B" });
      run({ type: "turn.markCompleted", threadId: id, turnId, status: "interrupted", error: null, usage: null });
      assert.equal(r.queueEntry("B")?.steering, false);
      assert.notEqual(r.queueEntry("B")?.pausedAt, null);
      assert.equal(r.queueEntry("B")?.pauseReason, "stopped");
      assert.equal(r.queueEntry("B")?.expectedPermissionMode, "plan");
      assert.deepEqual(
        r.history(id, null, 50).items.map((i) => (i.kind === "user_message" ? i.text : "")),
        ["A", "C"],
      );
    } finally {
      db.close();
    }
  }

  // 6. Accepted steer (turn.markSteered): B is recorded in turn A once and not re-executed; resumed C runs next
  {
    const { db, r, id, turnId, run } = prepareInFlightSteerScenario({ withOrdinaryC: true });
    try {
      run({ type: "queue.resume", threadId: id });
      run({ type: "turn.markSteered", threadId: id, turnId, messageId: "B" });
      run({ type: "turn.markCompleted", threadId: id, turnId, status: "interrupted", error: null, usage: null });
      assert.equal(r.queueEntry("B"), undefined);
      assert.deepEqual(
        r.history(id, null, 50).items.map((i) => (i.kind === "user_message" ? i.text : "")),
        ["A", "B", "C"],
      );
      assert.equal(r.activeTurn(id)?.ordinal, 2);
    } finally {
      db.close();
    }
  }

  // 7. Uncertain steer (queue.markSteerUncertain): B stays paused as steer_uncertain with original plan guard
  {
    const { db, r, id, turnId, run } = prepareInFlightSteerScenario({});
    try {
      run({ type: "queue.resume", threadId: id });
      run({ type: "queue.markSteerUncertain", threadId: id, messageId: "B" });
      run({ type: "turn.markCompleted", threadId: id, turnId, status: "interrupted", error: null, usage: null });
      assert.equal(r.activeTurn(id), undefined);
      assert.equal(r.queueEntry("B")?.steering, false);
      assert.equal(r.queueEntry("B")?.pauseReason, "steer_uncertain");
      assert.equal(r.queueEntry("B")?.expectedPermissionMode, "plan");
    } finally {
      db.close();
    }
  }
});

test("R1-1 (F-01): queue.resume with explicit entryIds never piggybacks late-paused B across steerFailed/steerUncertain races, and unscoped cross-mode resume is rejected", () => {
  // 1 & 2. Client confirmed ONLY ["D"] under "full"; before queue.resume reaches Host, B settles via markSteerFailed or markSteerUncertain
  for (const lateEvent of ["steerFailed", "steerUncertain"] as const) {
    const { db, o, r, id, turnId, run } = prepareInFlightSteerScenario({ withProtectedD: true });
    try {
      // Simulate client computing resume scope when held=[D] (B is still steering)
      const clientConfirmedEntryIds = ["D"];
      const clientConfirmedMode = "full" as const;

      // Race: before queue.resume reaches Host, B becomes paused
      if (lateEvent === "steerFailed") {
        run({ type: "queue.markSteerFailed", threadId: id, messageId: "B" });
        assert.equal(r.queueEntry("B")?.pauseReason, "permission_changed");
      } else {
        run({ type: "queue.markSteerUncertain", threadId: id, messageId: "B" });
        assert.equal(r.queueEntry("B")?.pauseReason, "steer_uncertain");
      }
      assert.equal(r.queueEntry("B")?.steering, false);
      assert.notEqual(r.queueEntry("B")?.pausedAt, null);

      // Now client's in-flight queue.resume arrives with explicit entryIds=["D"]
      const seqBefore = o.events.headSequence();
      run({
        type: "queue.resume",
        threadId: id,
        entryIds: clientConfirmedEntryIds,
        expectedPermissionMode: clientConfirmedMode,
      });
      const resumed = o.events.readAfter(seqBefore, 20).find((e) => e.type === "queue.resumed");
      assert.ok(resumed && resumed.type === "queue.resumed");
      assert.deepEqual(resumed.payload.entryIds, ["D"], `${lateEvent}: only confirmed D may be resumed`);
      assert.equal(resumed.payload.confirmedPermissionMode, "full");

      // B must remain paused with original "plan" and its exact pauseReason
      const bAfter = r.queueEntry("B")!;
      assert.equal(bAfter.steering, false);
      assert.notEqual(bAfter.pausedAt, null);
      assert.equal(bAfter.expectedPermissionMode, "plan");
      assert.equal(bAfter.pauseReason, lateEvent === "steerFailed" ? "permission_changed" : "steer_uncertain");

      // Completing turn A starts ONLY D; B stays paused and never runs under full
      run({ type: "turn.markCompleted", threadId: id, turnId, status: "interrupted", error: null, usage: null });
      assert.equal(r.activeTurn(id)?.expectedPermissionMode, "full");
      assert.deepEqual(
        r.history(id, null, 50).items.map((i) => (i.kind === "user_message" ? i.text : "")),
        ["A", "D"],
        `${lateEvent}: B must never piggyback onto D's full confirmation`,
      );
      assert.equal(r.queueEntry("B")?.expectedPermissionMode, "plan");
      assert.notEqual(r.queueEntry("B")?.pausedAt, null);
    } finally {
      db.close();
    }
  }

  // 3. Unscoped queue.resume (missing entryIds) attempting cross-mode rebind is rejected with 0 events
  {
    const { db, o, r, id, run } = prepareInFlightSteerScenario({ withProtectedD: true });
    try {
      const seqBefore = o.events.headSequence();
      assert.throws(
        () => run({ type: "queue.resume", threadId: id, expectedPermissionMode: "full" }),
        rejected("permission_mode_changed"),
      );
      assert.equal(o.events.headSequence(), seqBefore, "unscoped cross-mode resume writes zero events");
      assert.equal(r.queueEntry("D")?.expectedPermissionMode, "plan");
      assert.notEqual(r.queueEntry("D")?.pausedAt, null);
    } finally {
      db.close();
    }
  }

  // 4. Unscoped queue.resume under the SAME permission mode remains backward compatible
  {
    const { db, o, r, id, run } = prepareInFlightSteerScenario({ withProtectedD: true, switchToFull: false });
    try {
      const seqBefore = o.events.headSequence();
      run({ type: "queue.resume", threadId: id, expectedPermissionMode: "plan" });
      const resumed = o.events.readAfter(seqBefore, 20).find((e) => e.type === "queue.resumed");
      assert.ok(resumed && resumed.type === "queue.resumed");
      assert.deepEqual(resumed.payload.entryIds, ["D"]);
      assert.equal(r.queueEntry("D")?.pausedAt, null);
      assert.equal(r.queueEntry("D")?.expectedPermissionMode, "plan");
    } finally {
      db.close();
    }
  }
});
