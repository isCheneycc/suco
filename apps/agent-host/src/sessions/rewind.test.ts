import { captureHandler } from "../checkpoints/capture.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, test } from "node:test";
import type { Command, Item, ModelSelection } from "@suco/protocol";
import { FORK_TITLE_SUFFIX } from "@suco/shared";
import { makeTempDir } from "../temp.ts";
import { createRpcHandlers } from "../api/rpc.ts";
import { Checkpoints, type FileChange } from "../checkpoints/checkpoints.ts";
import { TOOL_TOUCHES_EFFECT, touchesReactor, toolTouchesHandler, TURN_TOUCHES_EFFECT } from "../git/touches.ts";
import { EffectWorker } from "../orchestration/effects.ts";
import { ProcessSupervisor } from "../processes/supervisor.ts";
import { ResumeUnavailable } from "../harnesses/contract.ts";
import { type FakeAdapterOptions, FakeAdapter, type FakeSession } from "../harnesses/fake/adapter.ts";
import { ProviderRegistry } from "../harnesses/registry.ts";
import { Orchestrator } from "../orchestration/orchestrator.ts";
import { project } from "../orchestration/projector.ts";
import { ReadModel } from "../orchestration/readModel.ts";
import { CommandRejected } from "../orchestration/types.ts";
import { openDatabase, transaction } from "../storage/db.ts";
import { TEST_MODEL, THREAD_DEFAULTS } from "../testing/fixtures.ts";
import { SessionManager } from "./manager.ts";

// Rollback and fork end to end: through the RPC layer, which cuts the provider conversations, and the
// session manager, which runs the next turn in what is bound then.

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
});

const CODEX: ModelSelection = { ...TEST_MODEL, provider: "codex", model: "gpt" };

interface SetupOptions extends FakeAdapterOptions {
  codex?: FakeAdapterOptions;
  /** A project folder for the thread, with these checkpoints for the RPC layer. */
  onRestore?: (turnId: string) => Promise<void>;
}

async function setup(options: SetupOptions = {}) {
  const db = openDatabase(":memory:");
  const scratchRoot = makeTempDir("suco-rewind-");
  const orchestrator = new Orchestrator(db, { scratchRoot, reactor: touchesReactor });
  const claude = new FakeAdapter(options);
  const codex = options.codex ? new FakeAdapter({ ...options.codex, provider: "codex" }) : null;
  const providers = new ProviderRegistry(codex ? [claude, codex] : [claude], { log: () => {}, quotaIntervalMs: 0 });
  await providers.refresh("claude");
  if (codex) await providers.refresh("codex");
  const logs: string[] = [];
  const log = (...parts: unknown[]) => logs.push(parts.map(String).join(" "));
  const checkpoints = new Checkpoints({
    supervisor: new ProcessSupervisor(db, log),
    log,
  });
  const effects = new EffectWorker(db, orchestrator, {
    handlers: {
      [TOOL_TOUCHES_EFFECT]: toolTouchesHandler(orchestrator),
      [TURN_TOUCHES_EFFECT]: captureHandler(orchestrator, checkpoints, (id) => sessions.endSaved(id)),
    },
  });
  if (options.onRestore) effects.start();
  const sessions = new SessionManager({ orchestrator, providers, log, checkpoints });
  sessions.start();
  cleanups.push(async () => {
    await sessions.stop();
    await effects.stop();
    db.close();
    rmSync(scratchRoot, { recursive: true, force: true });
  });
  const rpc = createRpcHandlers(orchestrator, providers, sessions, {
    log,
    restoreHook: async (phase, turnId) => {
      if (phase === "writing") await options.onRestore?.(turnId);
    },
    checkpoints,
  });
  let n = 0;
  const run = (command: Command) => orchestrator.dispatch({ commandId: `c${++n}`, command });
  let projectId: string | null = null;
  if (options.onRestore) {
    execFileSync("git", ["init", "-q"], { cwd: scratchRoot });
    writeFileSync(join(scratchRoot, "a.txt"), "before");
    run({ type: "project.create", projectId: "p1", name: "p", path: scratchRoot });
    projectId = "p1";
  }
  run({ type: "thread.create", threadId: "t1", projectId, title: "", ...THREAD_DEFAULTS });
  const read = orchestrator.readModel;
  const send = async (messageId: string, threadId = "t1") => {
    run({ type: "thread.sendMessage", threadId, messageId, text: messageId });
    await sessions.idle();
  };
  /** The latest session of `adapter` replies "re <message>" to its running turn. */
  const reply = async (adapter: FakeAdapter = claude) => {
    const session = adapter.sessions.at(-1)!;
    if (options.onRestore) {
      writeFileSync(join(scratchRoot, "a.txt"), session.turnId!);
      session.emit({
        type: "tool.completed",
        turnId: session.turnId!,
        itemId: randomUUID(),
        tool: { kind: "file_change", changes: [{ path: "a.txt", change: "modify" }] },
        status: "completed",
        output: "",
      });
    }
    session.reply(`re ${session.turns.at(-1)!.text}`);
    await sessions.idle();
    await effects.idle();
  };
  const exchange = async (messageId: string, adapter: FakeAdapter = claude, threadId = "t1") => {
    await send(messageId, threadId);
    await reply(adapter);
  };
  const texts = (threadId = "t1") =>
    read.history(threadId, null, 100).items.map((i: Item) => `${i.ordinal}:${"text" in i ? i.text : i.kind}`);
  const turnOf = (threadId: string, ordinal: number) => read.turnsFrom(threadId).find((t) => t.ordinal === ordinal)!;
  const setModel = (model: ModelSelection, threadId = "t1") => run({ type: "thread.setModel", threadId, model });
  return {
    db,
    orchestrator,
    read,
    claude,
    codex,
    providers,
    sessions,
    rpc,
    logs,
    run,
    send,
    reply,
    exchange,
    texts,
    turnOf,
    setModel,
  };
}

type Harness = Awaited<ReturnType<typeof setup>>;

/** A promise and what settles it, for a step to wait on the test. */
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

/** Previews a rollback and confirms it, as the dialog does. */
async function rollBack(h: Harness, threadId: string, fromTurnId: string, operationId = randomUUID()) {
  const { scope } = await h.rpc["thread.rollbackPreview"]({ threadId, fromTurnId });
  return h.rpc["thread.rollback"]({ threadId, fromTurnId, scope, operationId, planId: null });
}

/** The handoff a session's turn went with, as one text (`null`: none). */
const handedOff = (s: FakeSession, turn = s.turns.length - 1) => {
  const handoff = s.turns[turn]?.handoff;
  return handoff ? [handoff.header, ...handoff.records.map((r) => r.text), handoff.footer].join("\n") : null;
};
const rejected = (code: string) => (error: unknown) => error instanceof CommandRejected && error.code === code;

describe("rollback (PRD §7.2 D)", () => {
  test("Claude: the session is copied up to the kept turn's last message; the next turn resumes the copy", async () => {
    const h = await setup({ fork: { renumber: true } });
    await h.exchange("m1");
    await h.exchange("m2");
    await h.exchange("m3");
    const original = h.claude.sessions[0]!;
    const second = h.turnOf("t1", 2);

    const { scope, ...preview } = await h.rpc["thread.rollbackPreview"]({ threadId: "t1", fromTurnId: second.id });
    assert.deepEqual(preview, {
      turns: 2,
      messages: 4,
      files: null,
      filesUnavailable: null,
      frozenRestore: null,
    });
    const confirmed = { threadId: "t1", fromTurnId: second.id, scope, operationId: "op1", planId: null };
    assert.deepEqual(await h.rpc["thread.rollback"](confirmed), { files: null });
    assert.deepEqual(h.claude.forks, [
      {
        from: original.nativeThreadId,
        to: `${original.nativeThreadId}~fork1`,
        upTo: { nativeTurnId: "fake-turn-1", anchor: "anchor-fake-turn-1" },
      },
    ]);
    assert.deepEqual(h.texts(), ["1:m1", "2:re m1"]);
    assert.equal(h.read.nativeThreadId("t1", "claude"), `${original.nativeThreadId}~fork1`);
    assert.deepEqual(
      h.read.conversationTurns("t1", `${original.nativeThreadId}~fork1`).map((t) => t.anchor),
      ["anchor-fake-turn-1'"],
      "the copy renumbered its messages: the kept turn's cut point as the copy has it",
    );
    await h.sessions.idle();
    assert.equal(original.closed, true, "the session on the old conversation is closed");

    await h.send("m4");
    const resumed = h.claude.sessions[1]!;
    assert.equal(resumed.input.resume, `${original.nativeThreadId}~fork1`);
    assert.equal(handedOff(resumed), null, "the copy has seen what is kept: nothing to hand over");
    assert.equal(h.read.activeTurn("t1")?.ordinal, 4);
    assert.deepEqual(h.texts(), ["1:m1", "2:re m1", "7:m4"]);
  });

  test("Codex: the thread is copied through the kept turn's own id", async () => {
    const h = await setup({ codex: { fork: {} } });
    h.setModel(CODEX);
    await h.exchange("m1", h.codex!);
    await h.exchange("m2", h.codex!);
    await rollBack(h, "t1", h.turnOf("t1", 2).id);
    const from = h.codex!.sessions[0]!.nativeThreadId;
    assert.deepEqual(h.codex!.forks, [
      { from, to: `${from}~fork1`, upTo: { nativeTurnId: "fake-turn-1", anchor: "anchor-fake-turn-1" } },
    ]);
    assert.equal(h.read.nativeThreadId("t1", "codex"), `${from}~fork1`);
    await h.send("m3");
    assert.equal(h.codex!.sessions[1]!.input.resume, `${from}~fork1`);
    assert.equal(handedOff(h.codex!.sessions[1]!), null);
  });

  test("a copy that reports ResumeUnavailable lets the conversation go: the next one is handed only what was kept", async () => {
    const h = await setup({ fork: { forkError: new ResumeUnavailable("conversation gone") } });
    await h.exchange("m1");
    await h.exchange("SECRET-TO-FORGET");
    await rollBack(h, "t1", h.turnOf("t1", 2).id);
    assert.equal(h.read.nativeThreadId("t1", "claude"), undefined);
    assert.ok(
      h.logs.some((l) => l.includes("letting it go") && l.includes("conversation gone")),
      h.logs.join("\n"),
    );
    await h.send("m3");
    const fresh = h.claude.sessions[1]!;
    assert.equal(fresh.input.resume, null, "a new conversation");
    const handoff = handedOff(fresh)!;
    assert.ok(handoff.includes("[r1] user: m1") && handoff.includes("[r2] reply (claude/fake-model): re m1"), handoff);
    assert.ok(!handoff.includes("SECRET-TO-FORGET"), "nothing of what went");
  });

  test("a non-ResumeUnavailable copy failure propagates instead of silently dropping the native conversation", async () => {
    const h = await setup({ fork: { forkError: new Error("disk full") } });
    await h.exchange("m1");
    await h.exchange("m2");
    const originalNative = h.read.nativeThreadId("t1", "claude");
    await assert.rejects(rollBack(h, "t1", h.turnOf("t1", 2).id), /disk full/);
    assert.equal(h.read.nativeThreadId("t1", "claude"), originalNative, "native binding stays intact on real failure");
    assert.equal(h.read.turnsFrom("t1").length, 2, "rollback did not commit after real copy failure");
  });

  test("across providers: only conversations that saw what goes are cut; one with nothing kept is let go", async () => {
    const h = await setup({ fork: { renumber: true }, codex: { fork: {} } });
    await h.exchange("m1");
    await h.exchange("m2");
    h.setModel(CODEX);
    await h.exchange("m3", h.codex!);
    const claudeConversation = h.claude.sessions[0]!.nativeThreadId;

    // Back to before the Codex turn: Claude saw none of it and stays; Codex kept nothing and is let go.
    await rollBack(h, "t1", h.turnOf("t1", 3).id);
    assert.deepEqual(h.claude.forks, []);
    assert.deepEqual(h.codex!.forks, []);
    assert.equal(h.read.nativeThreadId("t1", "claude"), claudeConversation);
    assert.equal(h.read.nativeThreadId("t1", "codex"), undefined);

    h.setModel(TEST_MODEL);
    await h.send("m4");
    const back = h.claude.sessions.at(-1)!;
    assert.equal(back.input.resume, claudeConversation, "its own conversation, as it was");
    assert.equal(handedOff(back), null, "it missed nothing that is kept");
    await h.reply();

    // Codex again: a new conversation, handed the Claude record (the discarded Codex turn is gone).
    h.setModel(CODEX);
    await h.send("m5");
    const codex = h.codex!.sessions[1]!;
    assert.equal(codex.input.resume, null);
    const handoff = handedOff(codex)!;
    assert.ok(handoff.includes("user: m4") && !handoff.includes("re m3"), handoff);
  });

  test("rolled back to the first turn after /clear: the clear is pending again and the next turn starts anew", async () => {
    const h = await setup({ fork: { renumber: true } });
    await h.exchange("m1");
    h.run({ type: "thread.clearContext", threadId: "t1" });
    await h.sessions.idle();
    await h.exchange("m2");
    await rollBack(h, "t1", h.turnOf("t1", 2).id);
    assert.equal(h.read.thread("t1")?.contextClearPending, true);
    assert.equal(h.read.nativeThreadId("t1", "claude"), undefined, "the conversation after the clear kept nothing");
    await h.send("m3");
    const fresh = h.claude.sessions.at(-1)!;
    assert.equal(fresh.input.resume, null);
    assert.equal(handedOff(fresh), null, "a fresh context: nothing from before the clear");
    assert.equal(h.read.activeTurn("t1")?.freshContext, true);
  });

  test("refused while a turn runs; the files go back only as previewed", async () => {
    const restored: string[] = [];
    const changes: FileChange[] = [{ path: "a.txt", action: "restore" }];

    const h = await setup({
      fork: { renumber: true },
      onRestore: async (turnId) => {
        restored.push(turnId);
      },
    });
    await h.exchange("m1");
    await h.send("m2");
    const running = h.read.activeTurn("t1")!;
    await assert.rejects(
      h.rpc["thread.rollbackPreview"]({ threadId: "t1", fromTurnId: running.id }),
      rejected("thread_busy"),
    );
    await h.reply();

    const preview = await h.rpc["thread.rollbackPreview"]({ threadId: "t1", fromTurnId: running.id });
    assert.ok(preview.files?.planId);
    assert.deepEqual(preview.files.files, changes);
    const confirmed = { threadId: "t1", fromTurnId: running.id, scope: preview.scope, operationId: "op1" };
    await assert.rejects(h.rpc["thread.rollback"]({ ...confirmed, planId: "stale" }), /工作区文件已变化/);
    assert.equal(h.read.turnsFrom("t1").length, 2, "nothing rolled back");
    assert.deepEqual(restored, []);
    const done = await h.rpc["thread.rollback"]({ ...confirmed, planId: preview.files!.planId });
    assert.deepEqual(done.files, { files: changes, total: 1 });
    assert.deepEqual(restored, [running.id]);
    assert.equal(h.read.turnsFrom("t1").length, 1);
  });

  test("refused when the conversation recorded more since the preview; nothing is cut", async () => {
    const h = await setup({ fork: { renumber: true } });
    await h.exchange("m1");
    await h.exchange("m2");
    const second = h.turnOf("t1", 2);
    const preview = await h.rpc["thread.rollbackPreview"]({ threadId: "t1", fromTurnId: second.id });
    await h.exchange("m3");
    await assert.rejects(
      h.rpc["thread.rollback"]({
        threadId: "t1",
        fromTurnId: second.id,
        scope: preview.scope,
        operationId: "op1",
        planId: null,
      }),
      rejected("rollback_scope_changed"),
    );
    assert.equal(h.read.turnsFrom("t1").length, 3, "nothing rolled back");
    assert.deepEqual(h.claude.forks, [], "no conversation copied");
  });

  test("a turn sent and stopped while the conversations are copied is not rolled back with the rest", async () => {
    const copying = deferred();
    const release = deferred();
    const h = await setup({
      fork: {
        renumber: true,
        gate: () => {
          copying.resolve();
          return release.promise;
        },
      },
    });
    await h.exchange("m1");
    await h.exchange("m2");
    const second = h.turnOf("t1", 2);
    const { scope } = await h.rpc["thread.rollbackPreview"]({ threadId: "t1", fromTurnId: second.id });
    const rolling = h.rpc["thread.rollback"]({
      threadId: "t1",
      fromTurnId: second.id,
      scope,
      operationId: "op1",
      planId: null,
    });
    await copying.promise;
    // Another window: a message, stopped before its turn could start (the rollback holds the thread's chain).
    h.run({ type: "thread.sendMessage", threadId: "t1", messageId: "m3", text: "m3" });
    h.run({ type: "turn.interrupt", threadId: "t1", turnId: h.read.activeTurn("t1")!.id });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(h.read.turnsFrom("t1").at(-1)?.status, "interrupted", "the thread is idle again");
    release.resolve();
    await assert.rejects(rolling, rejected("rollback_scope_changed"));
    assert.deepEqual(
      h.texts().filter((t) => t.endsWith("m3")),
      ["5:m3"],
      "the message sent meanwhile stays",
    );
    assert.equal(h.read.turnsFrom("t1").length, 3, "nothing rolled back");
  });

  test("a rollback in progress is not reported as frozen", async () => {
    const restoring = deferred();
    const release = deferred();
    const h = await setup({
      fork: { renumber: true },
      onRestore: async () => {
        restoring.resolve();
        await release.promise;
      },
    });
    await h.exchange("m1");
    await h.exchange("m2");
    await h.exchange("m3");
    const third = h.turnOf("t1", 3);
    const preview = await h.rpc["thread.rollbackPreview"]({ threadId: "t1", fromTurnId: third.id });
    assert.equal(preview.frozenRestore, null);
    const rolling = h.rpc["thread.rollback"]({
      threadId: "t1",
      fromTurnId: third.id,
      scope: preview.scope,
      operationId: "op1",
      planId: preview.files!.planId,
    });
    await restoring.promise;
    const meanwhile = await h.rpc["thread.rollbackPreview"]({ threadId: "t1", fromTurnId: third.id });
    assert.equal(meanwhile.frozenRestore, null, "running, not cut off");
    release.resolve();
    await rolling;

    const second = h.turnOf("t1", 2);
    const after = await h.rpc["thread.rollbackPreview"]({ threadId: "t1", fromTurnId: second.id });
    assert.equal(after.frozenRestore, null);
  });

  test("a retry of a confirmed rollback whose answer was lost succeeds without rolling back again", async () => {
    const h = await setup({ fork: { renumber: true } });
    await h.exchange("m1");
    await h.exchange("m2");
    await h.exchange("m3");
    const third = h.turnOf("t1", 3);
    const { scope } = await h.rpc["thread.rollbackPreview"]({ threadId: "t1", fromTurnId: third.id });
    const confirmed = { threadId: "t1", fromTurnId: third.id, scope, operationId: "op1", planId: null };
    await h.rpc["thread.rollback"](confirmed);
    const events = h.orchestrator.events.readAfter(0, 10_000).length;
    assert.deepEqual(await h.rpc["thread.rollback"](confirmed), { files: null });
    assert.equal(h.orchestrator.events.readAfter(0, 10_000).length, events, "nothing more committed");
    assert.equal(h.claude.forks.length, 1, "copied once");
    assert.equal(h.read.turnsFrom("t1").length, 2);
  });

  test("thread.rollbackStatus waits for an in-flight rollback before reporting committed vs not_started", async () => {
    let markRestoring!: () => void;
    let releaseRestore!: () => void;
    const restoring = new Promise<void>((resolve) => {
      markRestoring = resolve;
    });
    const release = new Promise<void>((resolve) => {
      releaseRestore = resolve;
    });
    const h = await setup({
      fork: { renumber: true },
      onRestore: async () => {
        markRestoring();
        await release;
      },
    });
    await h.exchange("m1");
    await h.exchange("m2");
    const second = h.turnOf("t1", 2);
    const preview = await h.rpc["thread.rollbackPreview"]({ threadId: "t1", fromTurnId: second.id });
    assert.deepEqual(await h.rpc["thread.rollbackStatus"]({ threadId: "t1", operationId: "op1" }), {
      status: "not_started",
    });
    const rolling = h.rpc["thread.rollback"]({
      threadId: "t1",
      fromTurnId: second.id,
      scope: preview.scope,
      operationId: "op1",
      planId: preview.files!.planId,
    });
    await restoring;
    const { environmentId, expectedScope } = await h.rpc["data.clearPreview"]({});
    await assert.rejects(
      h.rpc["orchestration.dispatch"]({
        commandId: randomUUID(),
        command: { type: "data.clear", environmentId, expectedScope },
      }),
      { code: "threads_running" },
    );
    let settled = false;
    const status = h.rpc["thread.rollbackStatus"]({ threadId: "t1", operationId: "op1" }).then((r) => {
      settled = true;
      return r;
    });
    await new Promise((done) => setTimeout(done, 15));
    assert.equal(settled, false, "must wait behind the in-flight rollback in sessions.exclusive");
    releaseRestore();
    await rolling;
    assert.deepEqual(await status, { status: "committed" });
    assert.deepEqual(await h.rpc["thread.rollbackStatus"]({ threadId: "t1", operationId: "other" }), {
      status: "not_started",
    });
  });

  test("what went keeps its places: new records never take a discarded position or turn ordinal", async () => {
    const h = await setup({ fork: { renumber: true } });
    await h.exchange("m1");
    await h.exchange("m2");
    await rollBack(h, "t1", h.turnOf("t1", 2).id);
    assert.equal(h.read.recordsByRef("t1", ["r3"]).items.length, 0, "a reference to a record that went finds nothing");
    await h.exchange("m3");
    assert.deepEqual(h.texts(), ["1:m1", "2:re m1", "5:m3", "6:re m3"]);
    assert.deepEqual(
      h.read.turnsFrom("t1").map((t) => t.ordinal),
      [1, 3],
    );
    assert.equal(h.read.recordsByRef("t1", ["r3"]).items.length, 0);
  });
});

describe("fork (PRD §7.2 E)", () => {
  test("a child conversation with the record through the turn, in a copy of the session; the source is untouched", async () => {
    const h = await setup({ fork: { renumber: true } });
    await h.exchange("m1");
    await h.exchange("m2");
    await h.exchange("m3");
    const source = h.claude.sessions[0]!;
    const result = await h.rpc["thread.fork"]({
      commandId: randomUUID(),
      threadId: "f1",
      sourceThreadId: "t1",
      throughTurnId: h.turnOf("t1", 2).id,
      title: " ",
      asChild: true,
    });
    assert.deepEqual(result, { throughTurnId: h.turnOf("t1", 2).id });
    const fork = h.read.thread("f1")!;
    assert.deepEqual([fork.parentThreadId, fork.depth, fork.title], ["t1", 0, `m1${FORK_TITLE_SUFFIX}`]);
    assert.deepEqual(h.texts("f1"), ["1:m1", "2:re m1", "3:m2", "4:re m2"]);
    assert.deepEqual(h.claude.forks, [
      {
        from: source.nativeThreadId,
        to: `${source.nativeThreadId}~fork1`,
        upTo: { nativeTurnId: "fake-turn-2", anchor: "anchor-fake-turn-2" },
      },
    ]);
    assert.equal(h.read.nativeThreadId("t1", "claude"), source.nativeThreadId, "the source keeps its own");
    assert.equal(h.read.turnsFrom("t1").length, 3);
    assert.equal(source.closed, false);

    await h.send("f-m", "f1");
    const forked = h.claude.sessions.at(-1)!;
    assert.equal(forked.input.resume, `${source.nativeThreadId}~fork1`);
    assert.equal(handedOff(forked), null, "the copy remembers what came before");
  });

  test("while the source runs, it goes through the latest finished turn and never cuts at the running one", async () => {
    const h = await setup({ codex: { fork: {} } });
    h.setModel(CODEX);
    await h.exchange("m1", h.codex!);
    await h.send("m2");
    const running = h.read.activeTurn("t1")!;
    await assert.rejects(
      h.rpc["thread.fork"]({
        commandId: randomUUID(),
        threadId: "f1",
        sourceThreadId: "t1",
        throughTurnId: running.id,
        title: "",
        asChild: false,
      }),
      rejected("turn_not_finished"),
    );
    await h.rpc["thread.fork"]({
      commandId: randomUUID(),
      threadId: "f1",
      sourceThreadId: "t1",
      throughTurnId: null,
      title: "",
      asChild: true,
    });
    assert.deepEqual(
      h.codex!.forks.map((f) => f.upTo.nativeTurnId),
      ["fake-turn-1"],
      "through the finished turn, not the running one",
    );
    assert.deepEqual(h.texts("f1"), ["1:m1", "2:re m1"]);
    assert.equal(h.read.activeTurn("t1")?.id, running.id, "the source's turn goes on");
  });

  test("records a copied conversation never saw (another provider's) go with the fork's first turn", async () => {
    const h = await setup({ fork: { renumber: true }, codex: { fork: {} } });
    await h.exchange("m1");
    h.setModel(CODEX);
    await h.exchange("m2", h.codex!);
    h.setModel(TEST_MODEL);
    await h.rpc["thread.fork"]({
      commandId: randomUUID(),
      threadId: "f1",
      sourceThreadId: "t1",
      throughTurnId: null,
      title: "",
      asChild: true,
    });
    assert.equal(h.read.thread("f1")!.workspaceId, h.read.thread("t1")!.workspaceId);
    // Each cut after its own last turn, though neither saw anything later: either may go on while it is copied.
    assert.deepEqual(
      [...h.claude.forks, ...h.codex!.forks].map((f) => f.upTo),
      [
        { nativeTurnId: "fake-turn-1", anchor: "anchor-fake-turn-1" },
        { nativeTurnId: "fake-turn-1", anchor: "anchor-fake-turn-1" },
      ],
    );
    await h.send("f-m", "f1");
    const forked = h.claude.sessions.at(-1)!;
    assert.equal(forked.input.resume, `${h.claude.sessions[0]!.nativeThreadId}~fork1`);
    const handoff = handedOff(forked)!;
    assert.ok(handoff.includes("[r3] user: m2") && handoff.includes("[r4] reply (codex/gpt): re m2"), handoff);
    assert.ok(!handoff.includes("[r1]"), "nothing the Claude copy has");
  });

  test("an independent fork of a conversation with no project works in a folder of its own: nothing is copied", async () => {
    const h = await setup({ fork: { renumber: true } });
    await h.exchange("m1");
    await h.rpc["thread.fork"]({
      commandId: randomUUID(),
      threadId: "f1",
      sourceThreadId: "t1",
      throughTurnId: null,
      title: "",
      asChild: false,
    });
    assert.deepEqual(h.claude.forks, []);
    assert.equal(h.read.nativeThreadId("f1", "claude"), undefined);
    await h.send("f-m", "f1");
    const forked = h.claude.sessions.at(-1)!;
    assert.notEqual(h.read.thread("f1")!.workspaceId, h.read.thread("t1")!.workspaceId);
    assert.equal(h.read.activeTurn("f1")!.workspaceId, h.read.thread("f1")!.workspaceId);
    assert.notEqual(forked.input.cwd, h.claude.sessions[0]!.input.cwd);
    assert.ok(handedOff(forked)!.includes("[r1] user: m1"), "handed the whole record instead");
  });

  test("a provider that cannot copy leaves the fork to start anew with the whole record", async () => {
    const h = await setup();
    assert.equal(h.claude.forkConversation, undefined);
    await h.exchange("m1");
    await h.rpc["thread.fork"]({
      commandId: randomUUID(),
      threadId: "f1",
      sourceThreadId: "t1",
      throughTurnId: null,
      title: "mine",
      asChild: false,
    });
    assert.equal(h.read.thread("f1")?.title, "mine");
    assert.equal(h.read.nativeThreadId("f1", "claude"), undefined);
    assert.equal(
      h.logs.some((l) => l.includes("could not copy")),
      false,
      "incapable provider skips forkConversation directly without error logs",
    );
    await h.send("f-m", "f1");
    const handoff = handedOff(h.claude.sessions.at(-1)!)!;
    assert.ok(handoff.includes("[r1] user: m1"), handoff);
  });

  test("replaying the log after forks and rollbacks rebuilds the same record", async () => {
    const h = await setup({ fork: { renumber: true } });
    await h.exchange("m1");
    await h.exchange("m2");
    await h.rpc["thread.fork"]({
      commandId: randomUUID(),
      threadId: "f1",
      sourceThreadId: "t1",
      throughTurnId: null,
      title: "",
      asChild: true,
    });
    await rollBack(h, "t1", h.turnOf("t1", 2).id);
    const fresh = openDatabase(":memory:");
    transaction(fresh, () => {
      for (const event of h.orchestrator.events.readAfter(0, 10_000)) project(fresh, event);
    });
    const rebuilt = new ReadModel(fresh);
    for (const id of ["t1", "f1"]) {
      const { sequence: _a, ...was } = h.read.history(id, null, 100);
      const { sequence: _b, ...now } = rebuilt.history(id, null, 100);
      assert.deepEqual(now, was);
      assert.deepEqual(rebuilt.conversations(id), h.read.conversations(id));
    }
  });
});
