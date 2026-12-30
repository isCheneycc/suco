import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test, type TestContext } from "node:test";
import type { Command } from "@suco/protocol";
import { createRpcHandlers } from "../../api/rpc.ts";
import { ViewAuthorizer } from "../../api/view.ts";
import { CODEX_ARCHIVE } from "../../orchestration/codexArchives.ts";
import { EffectWorker } from "../../orchestration/effects.ts";
import { Orchestrator } from "../../orchestration/orchestrator.ts";
import { ProcessSupervisor } from "../../processes/supervisor.ts";
import { codexArchiveHandler } from "../../sessions/codexArchives.ts";
import { SessionManager } from "../../sessions/manager.ts";
import { openDatabase } from "../../storage/db.ts";
import { makeTempDir } from "../../temp.ts";
import { confirmCurrent, deferred, TEST_MODEL } from "../../testing/fixtures.ts";
import { type OpenSessionInput, ResumeUnavailable } from "../contract.ts";
import { extractCauseNativeIds } from "../redact.ts";
import { ProviderRegistry } from "../registry.ts";
import { CodexAdapter } from "./adapter.ts";
import { CodexAppServer, RpcError } from "./appServer.ts";

const model = { ...TEST_MODEL, provider: "codex", effort: "low" as const };
const input: OpenSessionInput = {
  threadId: "t",
  cwd: "/w",
  resume: "a",
  selection: model,
  permissionMode: "ask",
  suco: null,
  onEvent() {},
};
const fork = { nativeThreadId: "a", cwd: "/w", upTo: { nativeTurnId: "n", anchor: null } };
const side = { ...input, resume: null, side: { mainNativeId: "a", preface: null } };
type Params = Record<string, unknown>;

/** Real adapter and event store, only the stdio peer is scripted. */
async function setup(t: TestContext, ready = true) {
  const dir = makeTempDir("suco-archive-");
  writeFileSync(join(dir, "codex"), "#!/bin/sh\necho codex-cli 0.177.3\n", { mode: 0o700 });
  const db = openDatabase(":memory:");
  let now = Date.now();
  const o = new Orchestrator(db, { now: () => now, scratchRoot: dir });
  const processes = new ProcessSupervisor(db, () => {});
  const adapter = new CodexAdapter({ processes, path: async () => dir, log: () => {}, clientVersion: "test" });
  const providers = new ProviderRegistry([adapter], { log: () => {} });
  const sessions = new SessionManager({ orchestrator: o, providers, log: () => {} });
  const archived = new Set<string>();
  const calls: { method: string; params: Params }[] = [];
  const overrides = new Map<string, (p: Params) => unknown>();
  const server = {
    onNotification() {},
    onExit() {},
    setServerRequestHandler() {},
    async close() {},
    async request(method: string, params: Params) {
      calls.push({ method, params });
      if (overrides.has(method)) return overrides.get(method)!(params);
      if (method === "account/read") return { account: { type: "chatgpt" } };
      if (method === "mcpServerStatus/list") return { data: [], nextCursor: null };
      if (!method.startsWith("thread/")) return {};
      const id = String(params.threadId);
      const thread = { id, status: { type: "idle" }, updatedAt: "2026-12-16T00:00:00Z" };
      switch (method) {
        case "thread/list": {
          const ids = (params.includedThreadIds ?? []) as string[];
          return {
            data: ids
              .filter((i) => archived.has(i) === params.archived)
              .map((value) => ({ id: value, updatedAt: "2026-12-16T00:00:00Z" })),
            nextCursor: null,
          };
        }
        case "thread/read":
          return { thread };
        case "thread/goal/get":
          return { goal: null };
        case "thread/queue/list":
        case "thread/backgroundTerminals/list":
          return { data: [], nextCursor: null };
        case "thread/archive":
          archived.add(id);
          return {};
        case "thread/unarchive":
          archived.delete(id);
          return { thread };
        case "thread/resume":
        case "thread/fork":
          if (archived.has(id)) throw new RpcError(method, -32600, `session ${id} is archived`);
          return { thread: { id: method === "thread/resume" ? id : "copy" } };
        default:
          return {};
      }
    },
  };
  t.mock.method(CodexAppServer, "start", async () => server);
  const worker = new EffectWorker(db, o, {
    now: () => now,
    handlers: {
      [CODEX_ARCHIVE]: codexArchiveHandler(
        o.codexArchives,
        providers,
        (tid, id) => sessions.releaseIdleCodex(tid, id),
        () => now,
      ),
    },
  });
  t.after(async () => {
    await worker.stop();
    await sessions.stop();
    await providers.stop();
    await processes.stopAll();
    db.close();
    rmSync(dir, { force: true, recursive: true });
  });
  if (ready) assert.equal((await providers.refresh("codex")).status.state, "ready");
  let n = 0;
  const run = (command: Command) => o.dispatch({ commandId: `c${++n}`, command });
  const create = (threadId: string) =>
    run({ type: "thread.create", threadId, title: "", model, permissionMode: "ask", projectId: null });
  const bind = (nativeThreadId: string, guestModel: string | null = null, threadId = "t") =>
    run({ type: "thread.bindNative", provider: "codex", threadId, nativeThreadId, guestModel });
  const archive = () => run({ type: "thread.archive", threadId: "t", includeChildren: false });
  const restore = () => run({ type: "thread.unarchive", threadId: "t" });
  const advance = (ms: number) => {
    now += ms;
  };
  const drain = async (ms = 0) => {
    now += ms;
    worker.wake();
    await worker.idle();
  };
  const count = (name: string) => calls.filter((c) => c.method === "thread/" + name).length;
  const pending = () => db.prepare("SELECT * FROM outbox WHERE status='pending' AND kind=?").all(CODEX_ARCHIVE);
  const delegate = () => {
    run({
      type: "task.delegate",
      taskId: "task",
      threadId: "t",
      childThreadId: "child",
      title: "task",
      task: "work",
      summary: null,
      contextMode: "task_only",
      target: model,
      permissionMode: "ask",
      projectId: null,
      needsApproval: false,
    });
    bind("child-id", null, "child");
  };
  function finish(threadId: string) {
    const turnId = o.readModel.activeTurn(threadId)!.id;
    run({ type: "turn.markCompleted", threadId, turnId, status: "completed", error: null, usage: null });
    return turnId;
  }
  create("t");
  bind("a");
  return {
    dir,
    db,
    o,
    run,
    create,
    bind,
    archive,
    restore,
    advance,
    worker,
    drain,
    pending,
    delegate,
    finish,
    adapter,
    providers,
    sessions,
    archived,
    calls,
    overrides,
    count,
  };
}

for (const mode of ["delete", "clear", "replace", "archive"]) {
  test(`${mode} collects only affected main and guest slots in the projection transaction`, async (t) => {
    const h = await setup(t);
    h.bind("b", "guest");
    h.bind("a");
    h.run({ type: "thread.bindNative", threadId: "t", provider: "claude", nativeThreadId: "foreign" });
    assert.equal(h.pending().length, 0);
    assert.throws(
      () =>
        h.o.dispatchAll([{ commandId: "rollback", command: { type: "thread.clearContext", threadId: "t" } }], () => {
          assert.equal(h.pending().length, 2);
          throw new Error("abort");
        }),
      /abort/,
    );
    assert.equal(h.pending().length, 0);
    if (mode === "delete")
      h.run({
        type: "thread.delete",
        threadId: "t",
        confirmed: confirmCurrent(h.o.readModel, { type: "thread.delete", threadId: "t" }),
      });
    if (mode === "clear") h.run({ type: "thread.clearContext", threadId: "t" });
    if (mode === "replace") {
      h.bind("c");
      h.bind("d", "guest");
    }
    if (mode === "archive") h.archive();
    assert.equal(h.pending().length, 2);
    await h.drain();
    assert.deepEqual(h.archived, new Set(["a", "b"]));
    if (mode === "archive") {
      h.restore();
      await h.drain();
      assert.equal(h.archived.size, 0);
      assert.equal(h.count("unarchive"), 2);
    }
  });
}

test("shared native id, stale archive, external archive and data.clear", async (t) => {
  const h = await setup(t);
  h.create("second");
  h.bind("a", "guest", "second");
  h.archive();
  await h.drain();
  assert.equal(h.count("archive"), 0);
  h.restore();
  h.bind("b");
  h.archive();
  h.restore();
  await h.drain();
  assert.equal(h.count("archive"), 0);
  h.archived.add("b");
  h.archive();
  await h.drain();
  h.restore();
  await h.drain();
  assert.equal(h.count("unarchive"), 0);
  h.archive();
  h.o.codexArchives.claim("b");
  h.run({ type: "data.clear", environmentId: h.o.environmentId, expectedScope: h.o.clearScope() });
  assert.equal(h.pending().length, 0);
  assert.equal(h.o.codexArchives.owns("b"), false);
});

test("a normal fork leaves the source alone, a rollback archives only what was cut", async (t) => {
  const h = await setup(t);
  const turn = (messageId: string) => {
    h.run({ type: "thread.sendMessage", threadId: "t", messageId, text: "hello" });
    const turnId = h.o.readModel.activeTurn("t")!.id;
    h.run({ type: "turn.markStarted", threadId: "t", turnId, nativeTurnId: messageId, conversation: "a" });
    return h.finish("t");
  };
  const first = turn("m1"),
    second = turn("m2");
  const cut = { provider: "codex", guestModel: null, from: "a", to: "b", anchors: [] };
  h.run({
    type: "thread.fork",
    threadId: "f",
    sourceThreadId: "t",
    throughTurnId: first,
    title: "",
    asChild: false,
    conversations: [cut],
  });
  assert.equal(h.pending().length, 0);
  h.run({
    type: "thread.rollBack",
    threadId: "t",
    fromTurnId: second,
    scope: null,
    conversations: [{ ...cut, to: "c" }],
  });
  await h.drain();
  assert.deepEqual([...h.archived], ["a"]);
});

for (const next of ["followup", "promote", "early", "message"]) {
  test(`terminal delegation: ${next} preserves the child and cancels obsolete work`, async (t) => {
    const h = await setup(t);
    h.delegate();
    h.finish("child");
    assert.equal(h.pending().length, 1);
    await h.drain();
    assert.equal(h.count("archive"), 0);
    if (next !== "early") {
      await h.drain(31_000);
      assert.equal(h.archived.has("child-id"), true);
    }
    assert.equal(h.o.readModel.thread("child")?.archivedAt, null);
    assert.equal(h.o.readModel.nativeThreadId("child", "codex"), "child-id");
    if (next === "promote") h.run({ type: "thread.setPromoted", threadId: "child", promoted: true });
    else if (next === "message")
      h.run({ type: "thread.sendMessage", threadId: "child", messageId: "u", text: "hello" });
    else h.run({ type: "task.followup", taskId: "task", messageId: "next", message: "more" });
    await h.drain(60_000);
    assert.equal(h.archived.size, 0);
    assert.equal(h.count("archive"), next === "early" ? 0 : 1);
    assert.equal(h.o.readModel.taskOfChild("child")?.id, "task");
  });
}

test("a rollback promoting a child restores its native thread even though its task is gone", async (t) => {
  const h = await setup(t);
  h.run({ type: "thread.sendMessage", threadId: "t", messageId: "p", text: "delegate" });
  const turnId = h.o.readModel.activeTurn("t")!.id;
  h.run({ type: "turn.markStarted", threadId: "t", turnId, nativeTurnId: "n", conversation: "a" });
  h.delegate();
  h.run({ type: "task.cancel", taskId: "task", generation: 1 });
  h.finish("t");
  if (h.o.readModel.activeTurn("child")) h.finish("child");
  await h.drain(31_000);
  assert.equal(h.archived.has("child-id"), true);
  h.run({
    type: "thread.rollBack",
    threadId: "t",
    fromTurnId: turnId,
    scope: null,
    conversations: [{ provider: "codex", guestModel: null, from: "a", to: null, anchors: [] }],
  });
  await h.drain();
  assert.ok(h.o.readModel.thread("child")?.promotedAt);
  assert.equal(h.archived.has("child-id"), false);
});

test("not-ready and disabled providers keep work pending without starting a process", async (t) => {
  const h = await setup(t, false);
  h.archive();
  await h.drain();
  assert.equal(h.pending()[0]?.attempts, 0);
  assert.ok(Number(h.pending()[0]?.available_at) > Date.now());
  await h.providers.setDisabledProviders(["codex"]);
  await h.drain(31_000);
  assert.equal(h.calls.length, 0);
  assert.equal(h.pending()[0]?.attempts, 0);
  await h.providers.setDisabledProviders([]);
  await h.providers.refresh("codex");
  await h.drain(31_000);
  assert.equal(h.count("archive"), 1);
});

test("active and unrecognized goals, child agents, pending queue and background work postpone cleanup", async (t) => {
  const h = await setup(t);
  h.archive();
  for (const goal of [{ status: "paused" }, { status: "future" }, undefined]) {
    h.overrides.set("thread/goal/get", () => ({ goal }));
    await h.drain(31_000);
    assert.equal(h.count("archive"), 0);
  }
  h.overrides.set("thread/goal/get", () => ({ goal: { status: "complete" } }));
  for (const method of ["thread/backgroundTerminals/list", "thread/queue/list", "thread/list"]) {
    h.overrides.set(method, (p) => ({
      data: p.includedThreadIds ? [] : [{ id: "sub", status: { type: "active" } }],
      nextCursor: null,
    }));
    await h.drain(31_000);
    assert.equal(h.count("archive"), 0);
    h.overrides.delete(method);
  }
  await h.drain(31_000);
  assert.equal(h.count("archive"), 1);
});

test("lost archive reply is reconciled by exact id on retry, without a second write", async (t) => {
  const h = await setup(t);
  h.archive();
  h.overrides.set("thread/archive", () => {
    h.archived.add("a");
    throw new Error("lost reply");
  });
  await h.drain();
  assert.match(String(h.pending()[0]?.last_error), /lost reply/);
  await h.drain(1000);
  assert.equal(h.count("archive"), 1);
  assert.equal(h.pending().length, 0);
  h.restore();
  await h.drain();
  assert.equal(h.count("unarchive"), 1);
});

test("same-id archive, resume, side fork, persistent fork and goal reads wait for each other", async (t) => {
  const h = await setup(t);
  const entered = deferred(),
    gate = deferred();
  h.overrides.set("thread/archive", async () => {
    entered.resolve();
    await gate.promise;
    h.archived.add("a");
  });
  h.archive();
  const pending = h.drain();
  await entered.promise;
  const resume = h.adapter.openSession(input),
    temporary = h.adapter.openSession(side),
    persistent = h.adapter.forkConversation(fork);
  const goal = h.adapter.readGoal("a");
  await h.adapter.readGoal("other");
  assert.equal(h.count("resume") + h.count("fork") + h.count("unarchive"), 0);
  gate.resolve();
  await Promise.all([pending, resume, temporary, persistent, goal]);
  assert.equal(h.count("unarchive"), 1);
  assert.deepEqual(
    h.calls.map((c) => c.method).filter((m) => ["thread/unarchive", "thread/resume", "thread/fork"].includes(m)),
    ["thread/unarchive", "thread/resume", "thread/fork", "thread/fork"],
  );
});

test("a late restore during the safety check prevents the archive RPC", async (t) => {
  const h = await setup(t);
  h.overrides.set("thread/goal/get", () => {
    h.restore();
    return { goal: null };
  });
  h.archive();
  await h.drain();
  assert.equal(h.count("archive"), 0);
});

test("read-only MCP status and goal lookups never unarchive or replace the native binding", async (t) => {
  const h = await setup(t);
  h.archived.add("a");
  h.o.codexArchives.claim("a");
  await assert.rejects(h.sessions.mcpStatus("t"), /archived/);
  await h.sessions.getGoal("t");
  assert.equal(h.count("unarchive") + h.count("start"), 0);
  assert.equal(h.o.readModel.nativeThreadId("t", "codex"), "a");
});

test("resume and both forks retry their identical parameters only after confirming archive", async (t) => {
  const h = await setup(t);
  for (const open of [
    () => h.adapter.openSession(input),
    () => h.adapter.openSession(side),
    () => h.adapter.forkConversation(fork),
  ]) {
    h.archived.add("a");
    h.calls.length = 0;
    await open();
    const uses = h.calls.filter((c) => c.method === "thread/resume" || c.method === "thread/fork");
    assert.equal(uses.length, 2);
    assert.deepEqual(uses[0], uses[1]);
    assert.equal(h.count("unarchive"), 1);
  }
});

test("only a confirmed archive permits recovery, and errors during recovery never signal lost history", async (t) => {
  const h = await setup(t);
  const missing = new RpcError("thread/resume", -32600, "thread not found");
  const refuse = () => {
    throw missing;
  };
  h.overrides.set("thread/resume", refuse);
  h.overrides.set("thread/list", () => ({ data: [{ id: "other" }] }));
  await assert.rejects(h.adapter.openSession(input), ResumeUnavailable);
  assert.equal(h.count("unarchive"), 0);
  h.overrides.set("thread/resume", () => {
    throw new RpcError("thread/resume", -32600, "database is locked");
  });
  await assert.rejects(h.adapter.openSession(input), RpcError);
  h.overrides.set("thread/resume", refuse);
  h.overrides.delete("thread/list");
  h.archived.add("a");
  h.overrides.set("thread/unarchive", () => {
    throw new RpcError("thread/unarchive", -32600, "restore failed");
  });
  await assert.rejects(h.adapter.openSession(input), RpcError);
  assert.equal(h.count("unarchive"), 1);
  assert.equal(h.count("start"), 0);
  assert.deepEqual(h.calls.filter((c) => c.method === "thread/list").at(-1)?.params, {
    includedThreadIds: ["a"],
    archived: true,
    modelProviders: [],
  });
});

test("delayed work survives reopening SQLite, including a SIGKILL after archive but before done", async (t) => {
  const h = await setup(t);
  h.delegate();
  h.finish("child");
  const path = join(h.dir, "state.sqlite");
  const at = Number(h.pending()[0]?.available_at);
  h.db.prepare("VACUUM INTO ?").run(path);
  const before = openDatabase(path);
  const o = new Orchestrator(before);
  const first = new EffectWorker(before, o, {
    now: () => at - 1,
    handlers: {
      [CODEX_ARCHIVE]: codexArchiveHandler(o.codexArchives, h.providers, async () => {}),
    },
  });
  first.start();
  await first.idle();
  await first.stop();
  assert.equal(h.count("archive"), 0);
  // Simulate the durable state after sending the RPC, with no outbox acknowledgement.
  o.codexArchives.claim("child-id");
  h.archived.add("child-id");
  before.close();
  const db = openDatabase(path);
  const recovered = new Orchestrator(db, { now: () => at });
  const worker = new EffectWorker(db, recovered, {
    now: () => at,
    handlers: {
      [CODEX_ARCHIVE]: codexArchiveHandler(recovered.codexArchives, h.providers, async () => {}),
    },
  });
  try {
    worker.start();
    await worker.idle();
    assert.equal(db.prepare("SELECT status FROM outbox WHERE kind=?").get(CODEX_ARCHIVE)?.status, "done");
    assert.equal(h.count("archive"), 0);
    assert.equal(h.count("list"), 1);
    recovered.dispatch({
      commandId: "later",
      command: { type: "task.followup", taskId: "task", messageId: "fu", message: "more" },
    });
    await worker.idle();
    assert.equal(h.count("unarchive"), 1);
  } finally {
    await worker.stop();
    db.close();
  }
});

test("archive waits for pending approvals, delivery and active child tasks", async (t) => {
  const h = await setup(t);
  const req = { threadId: "t", requestId: "r", runtimeInstanceId: "00000000-0000-4000-a000-000000000001" };
  h.run({ type: "request.record", ...req, turnId: null, request: { kind: "plan_approval", plan: "plan" } });
  h.archive();
  await h.drain();
  assert.equal(h.count("archive"), 0);
  h.run({ type: "request.respond", ...req, pendingVersion: 1, answer: { kind: "deny", message: null } });
  await h.drain(31_000);
  assert.equal(h.count("archive"), 0);
  h.run({ type: "request.markDelivery", threadId: "t", requestId: "r", status: "delivered" });
  h.restore();
  h.delegate();
  h.archive();
  await h.drain(31_000);
  assert.equal(h.count("archive"), 0);
  h.run({ type: "task.cancel", taskId: "task", generation: 1 });
  await h.drain(31_000);
  assert.ok(h.archived.has("a"));
});

test("an active session is released only when idle and a future open resumes its original binding", async (t) => {
  const h = await setup(t);
  await h.sessions.mcpStatus("t");
  h.run({ type: "thread.sendMessage", threadId: "t", messageId: "m", text: "hello" });
  h.archive();
  await h.drain();
  assert.equal(h.count("archive"), 0);
  h.finish("t");
  await h.drain(31_000);
  assert.equal(h.count("unsubscribe"), 1);
  assert.equal(h.count("archive"), 1);
  h.restore();
  await h.drain();
  await h.sessions.mcpStatus("t");
  assert.equal(h.count("resume"), 2);
  assert.equal(h.count("start"), 0);
});

test("failed or missing archive lookups never acknowledge the pending effect", async (t) => {
  const h = await setup(t);
  h.archive();
  h.overrides.set("thread/list", () => {
    throw new Error("lookup failed");
  });
  await h.drain();
  assert.match(String(h.pending()[0]?.last_error), /lookup failed/);
  h.overrides.delete("thread/list");
  h.overrides.set("thread/read", () => {
    throw new RpcError("thread/read", -32600, "thread not found");
  });
  await h.drain(1000);
  assert.match(String(h.pending()[0]?.last_error), /thread not found/);
  assert.equal(h.count("archive"), 0);
});

test("revocation during the archive lookup prevents the external write", async (t) => {
  const h = await setup(t);
  let granted = true;
  h.archived.add("a");
  h.o.codexArchives.claim("a");
  h.overrides.set("thread/list", () => {
    granted = false;
    return { data: [{ id: "a" }] };
  });
  await assert.rejects(
    h.adapter.openSession({
      ...input,
      authorizeNative: () => {
        if (!granted) throw new Error("revoked");
      },
    }),
    /revoked/,
  );
  assert.equal(h.count("unarchive") + h.count("resume"), 0);

  // Fork tries thread/fork first; if a non-explicit refusal triggers thread/list and auth is revoked during lookup,
  // neither thread/unarchive nor a rearchive outbox row is written.
  granted = true;
  h.calls.length = 0;
  h.overrides.set("thread/fork", () => {
    throw new RpcError("thread/fork", -32600, "thread not found");
  });
  await assert.rejects(
    h.adapter.forkConversation({
      ...fork,
      authorizeNative: () => {
        if (!granted) throw new Error("revoked");
      },
    }),
    /revoked/,
  );
  assert.equal(h.count("fork"), 1);
  assert.equal(h.count("unarchive"), 0);
  assert.equal(h.pending().length, 0);
});

test("read-only MCP status never replaces an uncertain handoff or schedules its archive", async (t) => {
  const h = await setup(t);
  h.run({ type: "thread.sendMessage", threadId: "t", messageId: "m", text: "hello" });
  const turnId = h.finish("t");
  h.run({
    type: "turn.markHandoff",
    threadId: "t",
    turnId,
    conversation: "a",
    handoff: {
      mode: "full",
      records: 1,
      omitted: 0,
      tokens: 0,
      after: 0,
      through: 1,
      uncertain: true,
      fromParent: false,
    },
  });
  h.overrides.set("thread/start", () => ({ thread: { id: "replacement" } }));
  await assert.rejects(h.sessions.mcpStatus("t"), /handoff/);
  assert.equal(h.o.readModel.nativeThreadId("t", "codex"), "a");
  assert.equal(h.count("start") + h.pending().length, 0);
});

for (const change of ["revoke", "rebind", "disable"]) {
  test(`offline goal clear rechecks after a queued wait: ${change}`, async (t) => {
    const h = await setup(t);
    const handlers = createRpcHandlers(h.o, h.providers, h.sessions);
    const entered = deferred(),
      gate = deferred();
    h.overrides.set("thread/goal/get", async () => {
      entered.resolve();
      await gate.promise;
      return { goal: null };
    });
    const read = h.adapter.readGoal("a");
    await entered.promise;
    let allowed = true;
    const clear = handlers["thread.goal.clear"](
      { threadId: "t" },
      {
        connectionId: "test",
        authorize: () => {
          if (!allowed) throw new Error("revoked");
        },
      },
    );
    if (change === "revoke") allowed = false;
    if (change === "rebind") h.bind("new");
    if (change === "disable") await h.providers.setDisabledProviders(["codex"], { canCloseAdapter: () => false });
    gate.resolve();
    await read;
    await assert.rejects(clear, change === "revoke" ? /revoked/ : Error);
    assert.equal(h.count("goal/clear"), 0);
  });
}

test("locked, timeout and connection errors never restore a matching external archive", async (t) => {
  const h = await setup(t);
  h.archived.add("a");
  for (const message of ["database is locked", "connection closed", "request timed out"]) {
    const refusal = new RpcError("thread/resume", -32600, message);
    h.overrides.set("thread/resume", () => {
      throw refusal;
    });
    await assert.rejects(h.adapter.openSession(input), (e) => e === refusal);
  }
  assert.equal(h.count("resume"), 3);
  assert.equal(h.count("unarchive"), 0);
  assert.ok(h.archived.has("a"));
});

for (const mismatch of [true, false]) {
  test(`archive diagnostics omit native locators from events and history, mismatched restore: ${mismatch}`, async (t) => {
    const h = await setup(t);
    const id = "private-native-locator";
    h.bind(id);
    h.o.codexArchives.claim(id);
    if (mismatch) {
      h.archived.add(id);
      h.overrides.set("thread/unarchive", () => ({ thread: { id: "wrong" } }));
    } else h.overrides.set("thread/list", () => ({ data: [] }));
    h.sessions.start();
    h.run({ type: "thread.sendMessage", threadId: "t", messageId: "m", text: "test" });
    await h.sessions.idle();
    const completed = h.o.events.readAfter(0, 100).find((e) => e.type === "turn.completed");
    assert.equal(completed?.payload.status, "failed");
    assert.match(String(completed?.payload.error), /Codex/);
    assert.doesNotMatch(JSON.stringify(completed), /private-native-locator/);
    assert.doesNotMatch(JSON.stringify(h.o.readModel.history("t", null, 100)), /private-native-locator/);
    assert.equal(h.o.readModel.nativeThreadId("t", "codex"), id);
  });
}

test("read-only status cannot create an archive task on a previously unbound archived session", async (t) => {
  const h = await setup(t);
  h.create("unbound");
  h.run({ type: "thread.archive", threadId: "unbound", includeChildren: false });
  await assert.rejects(h.sessions.mcpStatus("unbound"), /archived session/);
  assert.equal(h.count("start") + h.pending().length, 0);
});

function failWriter(h: Awaited<ReturnType<typeof setup>>, guest = false) {
  h.run({
    type: "thread.sendMessage",
    threadId: "t",
    messageId: "locked",
    text: "only once",
    ...(guest ? { modelOverride: { ...model, model: "guest" } } : {}),
  });
  return refuseWriter(h);
}

function refuseWriter(h: Awaited<ReturnType<typeof setup>>) {
  const turnId = h.o.readModel.activeTurn("t")!.id;
  h.run({
    type: "turn.markCompleted",
    threadId: "t",
    turnId,
    status: "failed",
    error: "thread/resume failed (-32600): thread [native-thread] already has an active writer",
    usage: null,
  });
  return { type: "thread.retryCodex", threadId: "t", turnId, mode: "fresh", expectedPermissionMode: "ask" } as const;
}

test("a stopped Codex rebuild discards a late native thread without rebinding or sending", async (t) => {
  const h = await setup(t);
  const retry = failWriter(h);
  const opening = deferred();
  const release = deferred();
  h.overrides.set("thread/start", async () => {
    opening.resolve();
    await release.promise;
    return { thread: { id: "too-late" } };
  });
  h.sessions.start();
  h.run(retry);
  await opening.promise;
  const turnId = h.o.readModel.activeTurn("t")!.id;
  h.run({ type: "turn.interrupt", threadId: "t", turnId });
  release.resolve();
  await h.sessions.idle();
  assert.equal(h.o.readModel.turn(turnId)?.status, "interrupted");
  assert.equal(h.o.readModel.nativeThreadId("t", "codex"), "a");
  assert.ok(h.calls.some((c) => c.method === "thread/unsubscribe" && c.params.threadId === "too-late"));
  assert.ok(!h.calls.some((c) => c.method === "turn/start"));
});

test("a Codex retry checks the current main model and permission at commit", async (t) => {
  const h = await setup(t);
  const retry = failWriter(h);
  for (const next of [TEST_MODEL, { ...model, model: "another" }, { ...model, speed: "priority" }]) {
    h.run({ type: "thread.setModel", threadId: "t", model: next });
    assert.throws(() => h.run(retry), /stale/);
  }
  h.run({ type: "thread.setModel", threadId: "t", model });
  h.run({ type: "thread.setPermissionMode", threadId: "t", permissionMode: "full" });
  assert.throws(() => h.run({ ...retry, expectedPermissionMode: "full" }), /permission mode/);
  assert.equal(h.o.readModel.latestTurn("t")?.id, retry.turnId);
});

test("a Codex retry cannot infer a missing legacy permission from the current settings", async (t) => {
  const h = await setup(t);
  const retry = failWriter(h);
  // Simulate a pre-upgrade turn with no snapshot in this in-memory database.
  h.db
    .prepare("UPDATE items SET content = json_remove(content, '$.codexRetryPermission') WHERE turn_id = ?")
    .run(retry.turnId);
  assert.throws(() => h.run(retry), /permission mode/);
  assert.equal(h.o.readModel.latestTurn("t")?.id, retry.turnId);
});

test("a user-selected Codex guest keeps its own conversation after the main model changes", async (t) => {
  const h = await setup(t);
  const retry = failWriter(h, true);
  h.run({ type: "thread.setModel", threadId: "t", model: TEST_MODEL });
  h.run({ ...retry, mode: "resume" });
  assert.equal(h.o.readModel.activeTurn("t")?.guest?.model.model, "guest");
  assert.equal(h.o.readModel.thread("t")?.model.provider, "claude");
});

test("handoff after multiple writer refusals contains one delivered request and preserves visible attempts", async (t) => {
  const h = await setup(t);
  const retry = failWriter(h);
  h.run({ ...retry, mode: "resume" });
  const fresh = refuseWriter(h);
  h.run(fresh);
  const turnId = h.o.readModel.activeTurn("t")!.id;
  h.run({ type: "turn.markStarted", threadId: "t", turnId, conversation: "new", nativeTurnId: "sent" });
  h.finish("t");
  h.run({ type: "thread.setModel", threadId: "t", model: TEST_MODEL });
  const read = h.o.readModel;
  const before = read.nextItemOrdinal("t");
  const full = read.handoffSource("t", null, 0, before, 100);
  assert.deepEqual(
    full.items.map((i) => i.turnId),
    [turnId],
  );
  assert.deepEqual(full.errors, []);
  assert.deepEqual(read.handoffSource("t", "new", 0, before, 100).items, []);
  assert.equal(read.history("t", null, 100).turns.length, 3);
  assert.equal(read.handoffSource("t", null, 0, 2, 100).errors.length, 1);
});

test("stopping during Codex writer backoff prevents another native attempt", async (t) => {
  const h = await setup(t);
  const refused = deferred();
  h.sessions.start();
  h.overrides.set("thread/resume", () => {
    refused.resolve();
    throw new RpcError("thread/resume", -32600, "thread a already has an active writer");
  });
  h.run({ type: "thread.sendMessage", threadId: "t", messageId: "stop", text: "cancel" });
  await refused.promise;
  const turnId = h.o.readModel.activeTurn("t")!.id;
  h.run({ type: "turn.interrupt", threadId: "t", turnId });
  await h.sessions.idle();
  assert.equal(h.o.readModel.turn(turnId)?.status, "interrupted");
  assert.equal(h.count("resume"), 1);
  assert.ok(!h.calls.some((c) => c.method === "turn/start"));
});

test("a short Codex writer conflict retries only resume and rechecks authorization", async (t) => {
  const h = await setup(t);
  let attempts = 0;
  let checks = 0;
  h.overrides.set("thread/resume", () => {
    if (++attempts === 1) throw new RpcError("thread/resume", -32600, "thread a already has an active writer");
    return { thread: { id: "a" } };
  });
  const runtime = await h.adapter.openSession({
    ...input,
    authorizeNative: () => {
      checks++;
    },
  });
  assert.equal(runtime.nativeThreadId, "a");
  assert.equal(attempts, 2);
  assert.ok(checks >= 3);
  assert.equal(h.count("start"), 0);
});

for (const mode of ["resume", "fresh"] as const) {
  test(`only a current failed Codex resume can be retried once in ${mode} mode`, async (t) => {
    const h = await setup(t);
    h.run({ type: "thread.sendMessage", threadId: "t", messageId: "earlier", text: "prior context" });
    const earlier = h.o.readModel.activeTurn("t")!;
    h.run({ type: "turn.markStarted", threadId: "t", turnId: earlier.id, conversation: "a", nativeTurnId: "n" });
    h.finish("t");
    h.sessions.start();
    h.overrides.set("thread/resume", () => {
      throw new RpcError("thread/resume", -32600, "thread a already has an active writer");
    });
    h.run({ type: "thread.sendMessage", threadId: "t", messageId: "first", text: "keep this request" });
    await h.sessions.idle();
    const failed = h.o.readModel.latestTurn("t")!;
    assert.equal(failed.status, "failed");
    assert.equal(h.count("resume"), 3);
    assert.equal(h.count("start"), 0);
    h.overrides.delete("thread/resume");
    h.overrides.set("thread/start", () => ({ thread: { id: "new" } }));
    h.overrides.set("turn/start", () => ({ turn: { id: "reply" } }));
    const retry = {
      type: "thread.retryCodex",
      threadId: "t",
      turnId: failed.id,
      mode,
      expectedPermissionMode: "ask",
    } as const;
    assert.throws(() => h.run({ ...retry, turnId: "other" }), /stale/);
    assert.throws(() => h.run({ ...retry, expectedPermissionMode: "full" }), /permission mode/);
    h.run(retry);
    assert.throws(() => h.run(retry), /stale/);
    await h.sessions.idle();
    assert.equal(h.count("resume"), mode === "resume" ? 4 : 3);
    assert.equal(h.count("start"), mode === "fresh" ? 1 : 0);
    assert.equal(h.o.readModel.nativeThreadId("t", "codex", null), mode === "fresh" ? "new" : "a");
    const starts = h.calls.filter((c) => c.method === "turn/start");
    const injections = JSON.stringify(h.calls.filter((c) => c.method === "thread/inject_items"));
    if (mode === "fresh") assert.match(injections, /prior context/);
    assert.doesNotMatch(injections, /keep this request/);
    assert.equal(starts.length, 1);
    assert.equal(JSON.stringify(starts[0]!.params).split("keep this request").length, 2);
  });
}

test("an active writer on another app-server blocks resume and defers archive until the lock is released", async (t) => {
  const h = await setup(t);
  const message = "thread a already has an active writer";
  const refusal = new RpcError("thread/resume", -32600, message);
  h.overrides.set("thread/resume", () => {
    throw refusal;
  });
  await assert.rejects(h.adapter.openSession(input), (error) => error === refusal);
  h.overrides.set("thread/archive", () => {
    throw new RpcError("thread/archive", -32600, message);
  });
  h.archive();
  await h.drain();
  assert.match(String(h.pending()[0]?.last_error), /active writer/);
  assert.equal(h.pending()[0]?.attempts, 0);
  assert.equal(h.o.codexArchives.owns("a"), false);
  h.overrides.delete("thread/archive");
  await h.drain(31_000);
  assert.ok(h.archived.has("a"));
});

test("P1-01: archiving pauses queued messages in the same transaction so native archive converges and unarchive never auto-runs them", async (t) => {
  const h = await setup(t);
  h.run({ type: "thread.sendMessage", threadId: "t", messageId: "mA", text: "turn A" });
  const turnA = h.o.readModel.activeTurn("t")!.id;
  h.run({ type: "turn.markStarted", threadId: "t", turnId: turnA, nativeTurnId: "nA", conversation: "a" });
  h.run({ type: "thread.sendMessage", threadId: "t", messageId: "mB", text: "queued B" });
  assert.equal(h.o.readModel.queueEntry("mB")?.pausedAt, null);

  // Archiving pauses B in the same transaction while A is still running.
  h.archive();
  const pausedB = h.o.readModel.queueEntry("mB");
  assert.ok(pausedB?.pausedAt !== null);
  assert.equal(pausedB?.pauseReason, "archived");
  await h.drain();
  assert.equal(h.count("archive"), 0, "active turn A still blocks native archive");

  // Completing A allows native archive to converge without leaving B blocking it.
  h.finish("t");
  await h.drain(31_000);
  assert.ok(h.archived.has("a"), "Codex native archive converges once A completes");
  assert.equal(h.pending().length, 0);

  // Editing or removing a queued entry on an archived thread is refused.
  assert.throws(
    () => h.run({ type: "queue.edit", threadId: "t", messageId: "mB", text: "edited" }),
    (err: unknown) => (err as { code?: string }).code === "thread_archived",
  );
  assert.throws(
    () => h.run({ type: "queue.remove", threadId: "t", messageId: "mB" }),
    (err: unknown) => (err as { code?: string }).code === "thread_archived",
  );

  // Unarchiving keeps B paused; sending C runs C immediately while B stays paused.
  h.restore();
  await h.drain();
  assert.equal(h.archived.has("a"), false);
  assert.equal(h.o.readModel.activeTurn("t"), undefined);
  assert.equal(h.o.readModel.queueEntry("mB")?.pauseReason, "archived");

  h.run({ type: "thread.sendMessage", threadId: "t", messageId: "mC", text: "new C" });
  const turnC = h.o.readModel.activeTurn("t");
  assert.ok(turnC);
  const itemsAfterC = h.o.readModel.history("t", null, 50).items;
  assert.ok(
    itemsAfterC.some((e) => e.id === "mC"),
    "C starts immediately ahead of paused B",
  );
  assert.equal(h.o.readModel.queueEntry("mB")?.pauseReason, "archived");

  h.finish("t");
  assert.equal(h.o.readModel.activeTurn("t"), undefined, "B still stays paused after C finishes");

  // Explicit resume runs B exactly once.
  h.run({ type: "queue.resume", threadId: "t" });
  const turnB = h.o.readModel.activeTurn("t");
  assert.ok(turnB);
  assert.equal(h.o.readModel.queue("t").length, 0);
  h.finish("t");
  const mBItems = h.o.readModel.history("t", null, 50).items.filter((e) => e.id === "mB");
  assert.equal(mBItems.length, 1);
});

test("P1-01: archiving preserves existing pause reasons, leaves in-flight steer intact, and pauses failed steer on archived thread", async (t) => {
  const h = await setup(t);
  h.run({ type: "thread.sendMessage", threadId: "t", messageId: "m1", text: "turn 1" });
  const turn1 = h.o.readModel.activeTurn("t")!.id;
  h.run({ type: "turn.markStarted", threadId: "t", turnId: turn1, nativeTurnId: "n1", conversation: "a" });
  // Entry with pre-existing steer_uncertain pause reason.
  h.run({ type: "thread.sendMessage", threadId: "t", messageId: "mUnc", text: "uncertain", steer: true });
  h.run({ type: "queue.markSteerUncertain", threadId: "t", messageId: "mUnc" });
  assert.equal(h.o.readModel.queueEntry("mUnc")?.pauseReason, "steer_uncertain");
  // Entry currently steering in flight.
  h.run({ type: "thread.sendMessage", threadId: "t", messageId: "mSteer", text: "steering", steer: true });
  // Plain unpaused queued entry.
  h.run({ type: "thread.sendMessage", threadId: "t", messageId: "mPlain", text: "plain" });

  h.archive();
  assert.equal(h.o.readModel.queueEntry("mUnc")?.pauseReason, "steer_uncertain", "existing pauseReason is preserved");
  assert.equal(h.o.readModel.queueEntry("mSteer")?.steering, true, "in-flight steer is not touched");
  assert.equal(h.o.readModel.queueEntry("mSteer")?.pausedAt, null);
  assert.equal(h.o.readModel.queueEntry("mPlain")?.pauseReason, "archived");

  // While steer is still in flight, native archive waits.
  h.finish("t");
  await h.drain(31_000);
  assert.equal(h.count("archive"), 0, "in-flight steer still blocks native archive");

  // When the in-flight steer fails on an archived thread, it becomes paused with reason 'archived' and archive converges.
  h.run({ type: "queue.markSteerFailed", threadId: "t", messageId: "mSteer" });
  assert.equal(h.o.readModel.queueEntry("mSteer")?.steering, false);
  assert.equal(h.o.readModel.queueEntry("mSteer")?.pauseReason, "archived");
  await h.drain(31_000);
  assert.ok(h.archived.has("a"), "native archive converges after failed steer pauses");

  // Host restart keeps all paused entries intact without losing messages.
  h.run({ type: "host.recover" });
  assert.deepEqual(
    h.o.readModel.queue("t").map((e) => [e.id, e.pauseReason]),
    [
      ["mSteer", "archived"],
      ["mUnc", "steer_uncertain"],
      ["mPlain", "archived"],
    ],
  );
});

test("P1-01: in-flight steer succeeding on archived thread records steered message and lets archive converge", async (t) => {
  const h = await setup(t);
  h.run({ type: "thread.sendMessage", threadId: "t", messageId: "m1", text: "turn 1" });
  const turn1 = h.o.readModel.activeTurn("t")!.id;
  h.run({ type: "turn.markStarted", threadId: "t", turnId: turn1, nativeTurnId: "n1", conversation: "a" });
  h.run({ type: "thread.sendMessage", threadId: "t", messageId: "mSteer", text: "steered", steer: true });
  h.archive();
  assert.equal(h.o.readModel.queueEntry("mSteer")?.steering, true);
  h.run({ type: "turn.markSteered", threadId: "t", turnId: turn1, messageId: "mSteer" });
  assert.equal(h.o.readModel.queueEntry("mSteer"), undefined);
  h.finish("t");
  await h.drain(31_000);
  assert.ok(h.archived.has("a"));
  assert.ok(h.o.readModel.history("t", null, 50).items.some((e) => e.id === "mSteer"));
});

test("P1-01: archiving with children and threads.archiveIdle pause descendant queues", async (t) => {
  const h = await setup(t);
  h.run({
    type: "thread.create",
    threadId: "child1",
    parentThreadId: "t",
    title: "",
    model,
    permissionMode: "ask",
    projectId: null,
  });
  h.run({ type: "thread.sendMessage", threadId: "child1", messageId: "cm1", text: "running" });
  h.run({ type: "thread.sendMessage", threadId: "child1", messageId: "cm2", text: "queued" });
  h.run({ type: "thread.archive", threadId: "t", includeChildren: true });
  assert.equal(h.o.readModel.queueEntry("cm2")?.pauseReason, "archived");

  // Also test threads.archiveIdle on root + descendant.
  h.create("idleRoot");
  h.run({
    type: "thread.create",
    threadId: "idleChild",
    parentThreadId: "idleRoot",
    title: "",
    model,
    permissionMode: "ask",
    projectId: null,
  });
  h.run({ type: "thread.sendMessage", threadId: "idleChild", messageId: "ic1", text: "run" });
  h.run({ type: "thread.sendMessage", threadId: "idleChild", messageId: "ic2", text: "queued" });
  h.run({ type: "settings.update", patch: { retention: "30" } });
  h.finish("idleChild");
  h.finish("idleChild");
  h.run({ type: "thread.sendMessage", threadId: "idleChild", messageId: "ic3", text: "run3" });
  const t3 = h.o.readModel.activeTurn("idleChild")!.id;
  h.run({ type: "thread.sendMessage", threadId: "idleChild", messageId: "ic4", text: "queued4" });
  h.run({ type: "turn.interrupt", threadId: "idleChild", turnId: t3 });
  h.finish("idleChild");
  assert.equal(h.o.readModel.queueEntry("ic4")?.pauseReason, "stopped");
  // Force an unpaused entry on idleRoot to verify archiveIdle invokes pauseQueueForArchive too.
  h.db
    .prepare(
      `INSERT INTO queue_entries (id, thread_id, text, resources, position, steering, paused_at, pause_reason, created_at, origin, task_id, generation, message_references, guest)
       VALUES ('ir-q', 'idleRoot', 'stale', '[]', 1, 0, NULL, NULL, 1, 'user', NULL, NULL, '[]', NULL)`,
    )
    .run();
  await h.drain(31 * 24 * 60 * 60 * 1000);
  h.run({ type: "threads.archiveIdle" });
  assert.ok(h.o.readModel.thread("idleRoot")?.archivedAt !== null);
  assert.ok(h.o.readModel.thread("idleChild")?.archivedAt !== null);
  assert.equal(h.o.readModel.queueEntry("ir-q")?.pauseReason, "archived");
  assert.equal(h.o.readModel.queueEntry("ic4")?.pauseReason, "stopped", "preserves existing pauseReason");
});

test("P1-02: direct thread/fork success has zero archive side effects even when Suco owns archive marker", async (t) => {
  const h = await setup(t);
  h.archive();
  await h.drain();
  assert.ok(h.archived.has("a"));
  assert.equal(h.o.codexArchives.owns("a"), true);
  h.calls.length = 0;

  // Simulate Codex supporting thread/fork directly on an archived thread.
  h.overrides.set("thread/fork", () => ({ thread: { id: "direct-copy" } }));
  const res = await h.adapter.forkConversation(fork);
  assert.equal(res.nativeThreadId, "direct-copy");
  assert.equal(h.count("fork"), 1);
  assert.equal(h.count("unarchive"), 0);
  assert.equal(h.count("archive"), 0);
  assert.ok(h.archived.has("a"));
  assert.equal(h.o.codexArchives.owns("a"), true);
  assert.equal(h.pending().length, 0);
});

for (const kind of ["fork", "side"] as const) {
  test(`P1-02: ${kind} preserves Suco-owned, Codex-manual, and unarchived source states and ownership`, async (t) => {
    const h = await setup(t);
    const runOp = () => (kind === "fork" ? h.adapter.forkConversation(fork) : h.adapter.openSession(side));

    // 1. Originally unarchived source: direct fork succeeds, stays unarchived, no ownership claimed.
    await runOp();
    assert.equal(h.archived.has("a"), false);
    assert.equal(h.o.codexArchives.owns("a"), false);
    assert.equal(h.count("unarchive") + h.count("archive"), 0);

    // 2. Suco-archived source: archived state and ownership are preserved after temporary unarchive.
    h.archive();
    await h.drain();
    assert.ok(h.archived.has("a"));
    assert.equal(h.o.codexArchives.owns("a"), true);
    h.calls.length = 0;

    await runOp();
    assert.ok(h.archived.has("a"), "Suco-archived source remains archived");
    assert.equal(h.o.codexArchives.owns("a"), true, "Suco archive ownership is preserved");
    assert.equal(h.count("unarchive"), 1);
    assert.equal(h.count("archive"), 1);
    assert.equal(h.pending().length, 0);

    // 3. Codex manually archived source (while Suco thread is NOT archived): stays archived and never claims ownership.
    h.restore();
    await h.drain();
    assert.equal(h.o.readModel.thread("t")?.archivedAt, null);
    assert.equal(h.o.codexArchives.owns("a"), false);
    h.archived.add("a");
    h.calls.length = 0;

    await runOp();
    assert.ok(h.archived.has("a"), "Codex manually archived source is restored to archived");
    assert.equal(h.o.codexArchives.owns("a"), false, "manual archive ownership is never polluted");
    assert.equal(h.count("unarchive"), 1);
    assert.equal(h.count("archive"), 1);
    assert.equal(h.pending().length, 0);
  });
}

test("P1-02: failed fork retry still restores source archive state", async (t) => {
  const h = await setup(t);
  h.archive();
  await h.drain();
  h.calls.length = 0;

  let forkAttempts = 0;
  h.overrides.set("thread/fork", () => {
    forkAttempts++;
    if (forkAttempts === 1) throw new RpcError("thread/fork", -32600, "session a is archived");
    throw new RpcError("thread/fork", -32600, "fork failed after unarchive");
  });

  await assert.rejects(h.adapter.forkConversation(fork), /fork failed after unarchive/);
  assert.ok(h.archived.has("a"), "source rearchived even when fork fails");
  assert.equal(h.o.codexArchives.owns("a"), true);
  assert.equal(h.pending().length, 0);
});

test("P1-02: lost unarchive reply and lost rearchive reply converge safely via outbox", async (t) => {
  const h = await setup(t);
  h.archive();
  await h.drain();
  h.calls.length = 0;

  // 1. Lost unarchive reply (Codex did unarchive, reply dropped; inline rearchive also fails transiently).
  h.overrides.set("thread/unarchive", () => {
    h.archived.delete("a");
    throw new Error("unarchive reply lost");
  });
  h.overrides.set("thread/archive", () => {
    throw new Error("inline rearchive unreachable");
  });
  await assert.rejects(h.adapter.forkConversation(fork), /unarchive reply lost/);
  assert.equal(h.archived.has("a"), false);
  assert.equal(h.pending().length, 1);
  assert.match(String(h.pending()[0]?.last_error), /inline rearchive unreachable/);

  // Once transport recovers, EffectWorker converges the pending rearchive without losing ownership.
  h.overrides.delete("thread/unarchive");
  h.overrides.delete("thread/archive");
  await h.drain();
  assert.ok(h.archived.has("a"));
  assert.equal(h.o.codexArchives.owns("a"), true);
  assert.equal(h.pending().length, 0);

  // 2. Lost rearchive reply (Codex actually archived it, reply dropped): retry reconciles via thread/list(archived:true).
  h.calls.length = 0;
  h.overrides.set("thread/archive", () => {
    h.archived.add("a");
    throw new Error("rearchive reply lost");
  });
  await h.adapter.forkConversation(fork);
  assert.equal(h.pending().length, 1);
  assert.match(String(h.pending()[0]?.last_error), /rearchive reply lost/);
  assert.equal(h.count("archive"), 1);

  h.overrides.delete("thread/archive");
  await h.drain(1000);
  assert.equal(h.count("archive"), 1, "idempotent retry reconciles via listed(true) with no second archive RPC");
  assert.equal(h.pending().length, 0);
  assert.ok(h.archived.has("a"));
  assert.equal(h.o.codexArchives.owns("a"), true);
});

test("P1-02: crash during temporary unarchive recovers after SQLite reopen and host.recover, immune to supersede", async (t) => {
  const h = await setup(t);
  h.archived.add("a"); // Codex manually archived (hadOwnership = false)
  const handle = h.o.codexArchives.beginRearchive("a", "2026-12-16T00:00:00Z");
  // Simulate crash right after thread/unarchive succeeded before finally could run.
  h.archived.delete("a");
  // Ordinary supersede for another intent on the same nativeThreadId must never delete the rearchive row.
  h.o.codexArchives.supersede({ threadId: "t", nativeThreadId: "a", reason: "archived" });
  assert.equal(h.pending().length, 1);
  // Defer its available_at far in the future to verify host.recover re-arms rearchive immediately.
  h.o.codexArchives.recordRearchiveError(handle.effectId, "delayed before crash", 60_000);

  const dbPath = join(h.dir, "rearchive-crash.sqlite");
  h.db.prepare("VACUUM INTO ?").run(dbPath);
  const db = openDatabase(dbPath);
  const recovered = new Orchestrator(db);
  recovered.dispatch({ commandId: "recover-1", command: { type: "host.recover" } });
  const worker = new EffectWorker(db, recovered, {
    handlers: {
      [CODEX_ARCHIVE]: codexArchiveHandler(recovered.codexArchives, h.providers, async () => {}),
    },
  });
  try {
    worker.start();
    await worker.idle();
    assert.ok(h.archived.has("a"), "rearchive converged immediately after crash recovery");
    assert.equal(recovered.codexArchives.owns("a"), false, "manual archive ownership stays unclaimed after recovery");
    const row = db.prepare("SELECT status FROM outbox WHERE id=?").get(handle.effectId) as { status: string };
    assert.equal(row.status, "done");
  } finally {
    await worker.stop();
    db.close();
  }
});

test("P1-02: concurrent user unarchive or turn.requested cancels rearchive with exact ownership handling", async (t) => {
  const h = await setup(t);

  // 1. Suco-archived source: user unarchives thread during fork -> cancels rearchive and releases ownership.
  h.archive();
  await h.drain();
  assert.equal(h.o.codexArchives.owns("a"), true);
  h.calls.length = 0;

  let attempt = 0;
  h.overrides.set("thread/fork", () => {
    attempt++;
    if (attempt === 1) throw new RpcError("thread/fork", -32600, "session a is archived");
    h.restore();
    return { thread: { id: "copy-1" } };
  });
  await h.adapter.forkConversation(fork);
  assert.equal(h.archived.has("a"), false, "concurrent unarchive prevents rearchive");
  assert.equal(h.o.codexArchives.owns("a"), true, "R1-1: ownership stays claimed until restore confirms unarchived");
  assert.equal(h.count("archive"), 0);
  // Drain the restore intent too: restore confirms unarchived and releases ownership.
  await h.drain();
  assert.equal(h.o.codexArchives.owns("a"), false, "Suco ownership released once restore confirms unarchived");
  assert.equal(h.pending().length, 0);

  // 2. Codex manually archived source (Suco unarchived): user sends a message (turn.requested) during fork ->
  // defers as busy while unbound, then cancels rearchive once bound to the same native thread.
  h.archived.add("a");
  h.calls.length = 0;
  attempt = 0;
  h.overrides.set("thread/fork", () => {
    attempt++;
    if (attempt === 1) throw new RpcError("thread/fork", -32600, "session a is archived");
    h.run({ type: "thread.sendMessage", threadId: "t", messageId: "concurrent-m", text: "go" });
    return { thread: { id: "copy-2" } };
  });
  await h.adapter.forkConversation(fork);
  assert.equal(h.archived.has("a"), false, "concurrent pending turn defers rearchive as busy");
  assert.equal(h.o.codexArchives.owns("a"), false);
  assert.equal(h.count("archive"), 0);
  assert.equal(h.pending().length, 1, "R1-2: stays pending (busy) until turn binds its native conversation");
  const pendingTurn = h.o.readModel.activeTurn("t")!;
  h.run({ type: "turn.markStarted", threadId: "t", turnId: pendingTurn.id, conversation: "a", nativeTurnId: "nt-1" });
  await h.drain(30_000);
  assert.equal(h.archived.has("a"), false, "bound to same native thread -> obsolete, never rearchived");
  assert.equal(h.pending().length, 0);
});

test("P1-02: uncertain rearchive state (fingerprint mismatch) fails terminally without blind archive", async (t) => {
  const h = await setup(t);
  h.archive();
  await h.drain();
  h.calls.length = 0;

  // Simulate updatedAt changing between unarchive and rearchive check.
  h.overrides.set("thread/unarchive", () => {
    h.archived.delete("a");
    return { thread: { id: "a", status: { type: "idle" }, updatedAt: "2026-12-16T00:00:00Z" } };
  });
  h.overrides.set("thread/read", () => ({
    thread: { id: "a", status: { type: "idle" }, updatedAt: "2026-12-16T00:05:00Z" },
  }));

  await h.adapter.forkConversation(fork);
  assert.equal(h.archived.has("a"), false, "never blindly rearchives when external fingerprint changed");
  assert.equal(h.count("archive"), 0);
  assert.equal(h.pending().length, 0, "RearchiveRefusedError transitions inline row straight to terminal failed");
  const failed = h.db
    .prepare("SELECT status, attempts, last_error FROM outbox WHERE kind = ? ORDER BY id DESC LIMIT 1")
    .get(CODEX_ARCHIVE) as { status: string; attempts: number; last_error: string } | undefined;
  assert.equal(failed?.status, "failed");
  assert.equal(failed?.attempts, 1);
  assert.match(String(failed?.last_error), /changed while temporarily unarchived/);
});

test("P2-03: shared errors redact known native thread IDs on write and outbound views without altering user/model text", async (t) => {
  const h = await setup(t);
  const nativeId = "test-native-locator-99";
  h.bind(nativeId);

  // Simulate Codex write-lock refusal containing the native thread ID.
  h.overrides.set("thread/resume", () => {
    throw new RpcError("thread/resume", -32600, `thread ${nativeId} already has an active writer`);
  });
  h.sessions.start();
  h.run({
    type: "thread.sendMessage",
    threadId: "t",
    messageId: "m-user",
    text: `user mentioned ${nativeId} directly`,
  });
  await h.sessions.idle();

  // 1. Persisted turn.completed event and history redact the native ID in error while keeping code & reason.
  const completed = h.o.events.readAfter(0, 100).find((e) => e.type === "turn.completed");
  assert.equal(completed?.payload.status, "failed");
  assert.match(String(completed?.payload.error), /thread\/resume failed \(-32600\)/);
  assert.match(String(completed?.payload.error), /already has an active writer/);
  assert.match(String(completed?.payload.error), /\[native-thread\]/);
  assert.doesNotMatch(String(completed?.payload.error), new RegExp(nativeId));

  // User message text is never altered.
  const handlers = createRpcHandlers(h.o, h.providers, h.sessions);
  const history = await handlers["thread.history"]({ threadId: "t", beforeOrdinal: null, limit: 50 });
  const userItem = history.items.find((i) => i.id === "m-user");
  assert.equal(userItem?.kind === "user_message" ? userItem.text : null, `user mentioned ${nativeId} directly`);
  assert.doesNotMatch(String(history.turns[0]?.error), new RegExp(nativeId));

  // 2. Outbound ViewAuthorizer redacts even pre-existing legacy turn.completed errors for read-only devices.
  const readOnlyView = new ViewAuthorizer(
    {
      sessionId: "s-ro",
      environmentId: h.o.environmentId,
      subjectId: "readonly-device",
      deviceId: "readonly-device",
      deviceName: "Read-only",
      scopes: ["read"],
      authVersion: 1,
      createdAt: 1,
      expiresAt: Date.now() + 60_000,
      revokedAt: null,
      lastSeenAt: 1,
    },
    (threadId) => h.o.readModel.knownNativeThreadIds(threadId),
  );
  const legacyEvent = {
    ...completed!,
    payload: {
      ...completed!.payload,
      error: `thread/resume failed (-32600): thread ${nativeId} already has an active writer`,
    },
  };
  const outbound = readOnlyView.event(legacyEvent);
  assert.ok(outbound && outbound.type === "turn.completed");
  assert.doesNotMatch(String(outbound.payload.error), new RegExp(nativeId));
  assert.match(String(outbound.payload.error), /\[native-thread\] already has an active writer/);
});

test("R1-1: checkRearchive never prematurely releases ownership so restore still unarchives Codex on failed unarchive or lost rearchive reply", async (t) => {
  // Case 1: temporary unarchive fails + concurrent user thread.unarchive -> Codex is still archived, restore must run and unarchive it.
  {
    const h = await setup(t);
    h.archive();
    await h.drain();
    assert.ok(h.archived.has("a"));
    assert.equal(h.o.codexArchives.owns("a"), true);

    h.overrides.set("thread/unarchive", () => {
      h.restore();
      throw new Error("temporary unarchive failed");
    });
    await assert.rejects(h.adapter.forkConversation(fork), /temporary unarchive failed/);
    // Codex is STILL archived and Suco MUST still own "a" so `restore` outbox runs.
    assert.ok(h.archived.has("a"));
    assert.equal(h.o.codexArchives.owns("a"), true, "ownership preserved for restore handler");

    h.overrides.delete("thread/unarchive");
    await h.drain();
    assert.equal(h.archived.has("a"), false, "restore unarchived Codex");
    assert.equal(h.o.codexArchives.owns("a"), false, "ownership released only after restore confirmed");
    assert.equal(h.pending().length, 0);
  }

  // Case 2: inline rearchive actually archived Codex but reply was lost + concurrent user thread.unarchive -> restore still unarchives Codex.
  {
    const h = await setup(t);
    h.archive();
    await h.drain();
    assert.ok(h.archived.has("a"));
    assert.equal(h.o.codexArchives.owns("a"), true);

    h.overrides.set("thread/archive", () => {
      h.archived.add("a");
      throw new Error("rearchive reply lost");
    });
    await h.adapter.forkConversation(fork);
    assert.ok(h.archived.has("a"));
    assert.equal(h.pending().length, 1);

    // User unarchives while rearchive row is still pending.
    h.restore();
    h.overrides.delete("thread/archive");
    await h.drain(1000);
    assert.equal(h.archived.has("a"), false, "restore unarchived Codex after lost rearchive reply");
    assert.equal(h.o.codexArchives.owns("a"), false, "ownership released after restore");
    assert.equal(h.pending().length, 0);
  }
});

test("R1-2: manual archive compensation ignores unrelated provider/guest turns and Suco unarchive, deferring pending unbound turns until bound", async (t) => {
  // Case 1: Manually archived Codex source + concurrent Claude turn & different Codex guest turn -> rearchive still converges.
  {
    const h = await setup(t);
    h.archived.add("a");
    assert.equal(h.o.codexArchives.owns("a"), false);
    const handle = h.o.codexArchives.beginRearchive("a", "2026-12-16T00:00:00Z");
    h.archived.delete("a");

    // 1a. Switch thread model to Claude and complete a Claude turn.
    const claudeModel = { provider: "claude", model: "claude-sonnet", effort: null, speed: null, ultracode: false };
    h.run({ type: "thread.setModel", threadId: "t", model: claudeModel });
    h.run({ type: "thread.sendMessage", threadId: "t", messageId: "m-claude", text: "ask claude" });
    const claudeTurn = h.o.readModel.activeTurn("t")!;
    h.run({
      type: "turn.markStarted",
      threadId: "t",
      turnId: claudeTurn.id,
      conversation: "claude-native-1",
      nativeTurnId: "cn1",
    });
    h.run({
      type: "turn.markCompleted",
      threadId: "t",
      turnId: claudeTurn.id,
      status: "completed",
      error: null,
      usage: null,
    });

    // 1b. Run a Codex guest turn on a different guest model bound to a different native thread.
    const guestModel = { provider: "codex", model: "other-codex", effort: null, speed: null, ultracode: false };
    h.bind("guest-native-2", "other-codex", "t");
    h.run({
      type: "thread.sendMessage",
      threadId: "t",
      messageId: "m-guest",
      text: "ask guest",
      modelOverride: guestModel,
    });
    const guestTurn = h.o.readModel.activeTurn("t")!;
    h.run({
      type: "turn.markStarted",
      threadId: "t",
      turnId: guestTurn.id,
      conversation: "guest-native-2",
      nativeTurnId: "gn1",
    });
    h.run({
      type: "turn.markCompleted",
      threadId: "t",
      turnId: guestTurn.id,
      status: "completed",
      error: null,
      usage: null,
    });

    assert.equal(h.o.codexArchives.checkRearchive(handle, "a"), "ready");
    await h.drain(30_000);
    assert.ok(h.archived.has("a"), "manually archived Codex thread is rearchived after unrelated turns");
    assert.equal(h.o.codexArchives.owns("a"), false, "never claims ownership for manual archive");
  }

  // Case 2: Manually archived source also Suco-archived + Suco thread.unarchive -> rearchive still converges with owns=false.
  {
    const h = await setup(t);
    h.archived.add("a");
    h.archive();
    await h.drain();
    // Already archived before Suco tried -> Suco does not own it.
    assert.equal(h.o.codexArchives.owns("a"), false);

    let attempt = 0;
    h.overrides.set("thread/fork", () => {
      attempt++;
      if (attempt === 1) throw new RpcError("thread/fork", -32600, "session a is archived");
      h.restore();
      return { thread: { id: "copy-manual" } };
    });
    await h.adapter.forkConversation(fork);
    assert.ok(h.archived.has("a"), "Suco unarchive must not cancel manual Codex archive compensation");
    assert.equal(h.o.codexArchives.owns("a"), false);
  }

  // Case 3: Pending unbound Codex turn targeting `a` returns busy, then becomes obsolete once bound to `a`.
  {
    const h = await setup(t);
    h.archived.add("a");
    const handle = h.o.codexArchives.beginRearchive("a", "2026-12-16T00:00:00Z");
    h.archived.delete("a");

    h.run({ type: "thread.sendMessage", threadId: "t", messageId: "m-codex", text: "use codex" });
    const codexTurn = h.o.readModel.activeTurn("t")!;
    assert.equal(h.o.codexArchives.checkRearchive(handle, "a"), "busy");

    h.run({ type: "turn.markStarted", threadId: "t", turnId: codexTurn.id, conversation: "a", nativeTurnId: "nt-a" });
    assert.equal(h.o.codexArchives.checkRearchive(handle, "a"), "obsolete");
  }
});

test("R1-3: pre-unarchive fingerprint is persisted on explicit refusal, catches external turns after lost unarchive reply, and refuses missing fingerprints", async (t) => {
  // Case 1 & 2: Explicit refusal captures pre-unarchive fingerprint before unarchive;
  // lost unarchive reply + external Codex turn changes updatedAt before restart -> recovery refuses blind rearchive.
  {
    const h = await setup(t);
    h.archived.add("a");
    h.overrides.set("thread/unarchive", () => {
      h.archived.delete("a");
      throw new Error("unarchive reply lost");
    });
    h.overrides.set("thread/archive", () => {
      throw new Error("unreachable inline");
    });
    await assert.rejects(h.adapter.forkConversation(fork), /unarchive reply lost/);

    // Verify fingerprint was persisted BEFORE unarchive even though unarchive threw.
    const row = h.pending()[0] as { payload: string } | undefined;
    assert.ok(row);
    const payload = JSON.parse(row.payload) as { fingerprint?: string | null };
    assert.equal(payload.fingerprint, "2026-12-16T00:00:00Z");

    // External Codex client runs a turn, bumping updatedAt before recovery runs.
    h.overrides.delete("thread/unarchive");
    h.overrides.delete("thread/archive");
    h.overrides.set("thread/read", () => ({
      thread: { id: "a", status: { type: "idle" }, updatedAt: "2026-12-16T01:00:00Z" },
    }));
    await h.drain(1000);
    assert.equal(
      h.archived.has("a"),
      false,
      "external fingerprint change blocks blind rearchive after lost unarchive reply",
    );
    assert.equal(h.pending().length, 0, "EffectPermanentError transitions row straight to failed on first attempt");
    const failed1 = h.db
      .prepare("SELECT status, attempts, last_error FROM outbox WHERE kind = ? ORDER BY id DESC LIMIT 1")
      .get(CODEX_ARCHIVE) as { status: string; attempts: number; last_error: string } | undefined;
    assert.equal(failed1?.status, "failed");
    assert.equal(failed1?.attempts, 1);
    assert.match(String(failed1?.last_error), /changed while temporarily unarchived/);
  }

  // Case 3: A persisted rearchive row with null fingerprint (or missing read fingerprint) fails terminally on first attempt.
  {
    const h = await setup(t);
    h.o.codexArchives.beginRearchive("a", null);
    await h.drain(30_000);
    assert.equal(h.archived.has("a"), false, "never blindly rearchives when persisted fingerprint is null");
    assert.equal(h.pending().length, 0);
    const failed2 = h.db
      .prepare("SELECT status, attempts, last_error FROM outbox WHERE kind = ? ORDER BY id DESC LIMIT 1")
      .get(CODEX_ARCHIVE) as { status: string; attempts: number; last_error: string } | undefined;
    assert.equal(failed2?.status, "failed");
    assert.equal(failed2?.attempts, 1);
    assert.match(String(failed2?.last_error), /cannot verify Codex thread fingerprint/);
  }
});

describe("F-02: pre-unarchive gates and terminal failure handling on fork and side open", () => {
  for (const kind of ["fork", "side"] as const) {
    for (const sourceMode of ["suco_archived", "manual_archived"] as const) {
      test(`${kind} (${sourceMode}): aborts before unarchive when fingerprint is missing/invalid, thread/read fails, or durable tracking is missing/fails`, async (t) => {
        const h = await setup(t);
        const nativeId = "secret-codex-native-99";
        h.bind(nativeId);
        if (sourceMode === "suco_archived") {
          h.archive();
          await h.drain();
          assert.equal(h.o.codexArchives.owns(nativeId), true);
        } else {
          await h.drain();
          h.archived.add(nativeId);
          assert.equal(h.o.codexArchives.owns(nativeId), false);
        }
        const runOp = () =>
          kind === "fork"
            ? h.adapter.forkConversation({ ...fork, nativeThreadId: nativeId })
            : h.adapter.openSession({ ...side, side: { ...side.side!, mainNativeId: nativeId } });

        // 1. Missing or invalid updatedAt (whitespace / NaN / missing) in both thread/list and thread/read -> abort before unarchive
        for (const badUpdatedAt of [undefined, "", "   ", Number.NaN, Number.POSITIVE_INFINITY]) {
          h.calls.length = 0;
          h.overrides.set("thread/list", () => ({ data: [{ id: nativeId, updatedAt: badUpdatedAt }] }));
          h.overrides.set("thread/read", () => ({
            thread: { id: nativeId, status: { type: "idle" }, updatedAt: badUpdatedAt },
          }));
          let caught: unknown;
          try {
            await runOp();
          } catch (err) {
            caught = err;
          }
          assert.ok(caught instanceof Error, "must reject when fingerprint cannot be verified");
          assert.equal(caught instanceof ResumeUnavailable, false, "must not downgrade to ResumeUnavailable");
          assert.match(caught.message, /fingerprint/i);
          assert.doesNotMatch(caught.message, new RegExp(nativeId), "error message must not leak nativeThreadId");
          assert.ok(
            extractCauseNativeIds(caught).includes(nativeId),
            "nativeThreadId remains extractable for redaction",
          );
          assert.equal(h.count("unarchive"), 0, "must never call thread/unarchive without valid fingerprint");
          assert.equal(h.pending().length, 0, "must not write outbox row when pre-gate aborts");
          assert.ok(h.archived.has(nativeId), "source remains archived");
        }

        // 2. thread/read throws when thread/list lacks updatedAt -> abort before unarchive and preserve readError in cause
        h.calls.length = 0;
        const readErr = new RpcError("thread/read", -32600, "read unavailable");
        h.overrides.set("thread/list", () => ({ data: [{ id: nativeId }] }));
        h.overrides.set("thread/read", () => {
          throw readErr;
        });
        let readCaught: unknown;
        try {
          await runOp();
        } catch (err) {
          readCaught = err;
        }
        assert.ok(readCaught instanceof Error);
        assert.equal(readCaught instanceof ResumeUnavailable, false);
        assert.doesNotMatch(readCaught.message, new RegExp(nativeId));
        assert.ok(extractCauseNativeIds(readCaught).includes(nativeId));
        assert.deepEqual((readCaught as { errors?: unknown[] }).errors, [readErr]);
        assert.equal(h.count("unarchive"), 0);
        assert.equal(h.pending().length, 0);
        assert.ok(h.archived.has(nativeId));

        // 3. Valid numeric updatedAt in thread/read (when list lacks it) passes Gate 2, but missing durable ownership aborts Gate 3
        h.calls.length = 0;
        h.overrides.set("thread/list", () => ({ data: [{ id: nativeId }] }));
        h.overrides.set("thread/read", () => ({
          thread: { id: nativeId, status: { type: "idle" }, updatedAt: 1700000000 },
        }));
        const savedOwnership = h.adapter.archiveOwnership;
        h.adapter.archiveOwnership = {
          owns: () => false,
          claim: () => {},
          release: () => {},
        };
        try {
          await assert.rejects(runOp(), /durable rearchive tracking is unavailable/);
          assert.equal(h.count("unarchive"), 0, "Gate 3 aborts before unarchive when durable tracking is missing");
          assert.ok(h.archived.has(nativeId));
        } finally {
          h.adapter.archiveOwnership = savedOwnership;
        }

        // 4. beginRearchive throwing aborts Gate 3 before unarchive
        h.calls.length = 0;
        const origBegin = h.o.codexArchives.beginRearchive.bind(h.o.codexArchives);
        h.o.codexArchives.beginRearchive = () => {
          throw new Error("sqlite disk full");
        };
        try {
          await assert.rejects(runOp(), /sqlite disk full/);
          assert.equal(h.count("unarchive"), 0, "Gate 3 aborts before unarchive when beginRearchive fails");
          assert.equal(h.pending().length, 0);
          assert.ok(h.archived.has(nativeId));
        } finally {
          h.o.codexArchives.beginRearchive = origBegin;
        }
      });
    }
  }

  test("transient rearchive failures retry up to maxAttempts and stop in terminal failed state (no infinite retry)", async (t) => {
    const h = await setup(t);
    h.archive();
    await h.drain();
    h.calls.length = 0;

    h.overrides.set("thread/archive", () => {
      throw new Error("transient transport hiccup");
    });
    await h.adapter.forkConversation(fork);
    assert.equal(h.pending().length, 1);

    // Exhaust all 5 attempts in EffectWorker
    for (let i = 0; i < 6; i++) {
      await h.drain(60_000);
    }
    assert.equal(h.pending().length, 0, "stopped retrying after maxAttempts");
    const row = h.db
      .prepare("SELECT status, attempts, last_error FROM outbox WHERE kind = ? ORDER BY id DESC LIMIT 1")
      .get(CODEX_ARCHIVE) as { status: string; attempts: number; last_error: string } | undefined;
    assert.equal(row?.status, "failed");
    assert.equal(row?.attempts, 5);
    assert.match(String(row?.last_error), /transient transport hiccup/);
    // 1 inline attempt + 5 worker attempts = 6 total, no infinite retries
    const archiveCountAtTerminal = h.count("archive");
    await h.drain(60_000);
    assert.equal(h.count("archive"), archiveCountAtTerminal, "terminal failed row never retries again");
  });

  test("R1-4 (F-02): concurrent EffectWorker wake during paused fork never overwrites inline failed rearchive state with done", async (t) => {
    // Case 1: Unrelated commit wakes EffectWorker while thread/fork is paused; initial 30s delay prevents premature
    // pickup, and after fork returns with fingerprint mismatch the row remains terminally failed.
    {
      const h = await setup(t);
      h.archive();
      await h.drain();
      h.calls.length = 0;
      h.worker.start();

      const forkEntered = deferred();
      const releaseFork = deferred();
      let forkAttempt = 0;
      h.overrides.set("thread/fork", async () => {
        forkAttempt++;
        if (forkAttempt === 1) throw new RpcError("thread/fork", -32600, "session a is archived");
        forkEntered.resolve();
        await releaseFork.promise;
        return { thread: { id: "copy-r1-4-a" } };
      });
      // External modification changes updatedAt before inline compensation checks fingerprint.
      h.overrides.set("thread/read", () => ({
        thread: { id: "a", status: { type: "idle" }, updatedAt: "2026-12-16T05:00:00Z" },
      }));

      const forking = h.adapter.forkConversation(fork);
      await forkEntered.promise;

      // Trigger an unrelated orchestrator commit (which wakes EffectWorker while fork is paused).
      h.run({ type: "thread.rename", threadId: "t", title: "Concurrent Rename" });
      await h.worker.idle();

      // Still pending with future available_at (not picked up prematurely by worker).
      assert.equal(h.pending().length, 1);

      releaseFork.resolve();
      await forking;
      await h.drain(60_000);

      const row = h.db
        .prepare("SELECT status, last_error FROM outbox WHERE kind = ? ORDER BY id DESC LIMIT 1")
        .get(CODEX_ARCHIVE) as { status: string; last_error: string | null } | undefined;
      assert.equal(row?.status, "failed", "inline fingerprint mismatch stays failed");
      assert.match(String(row?.last_error), /changed while temporarily unarchived/);
      assert.equal(h.archived.has("a"), false);
    }

    // Case 2: Even if EffectWorker is already in flight on the rearchive row (queued on the per-id lock inside
    // syncArchive after 30s elapsed) and inline compensation marks the row failed before the worker finishes,
    // EffectWorker.#run must never overwrite terminal failed -> done or clear last_error.
    {
      const h = await setup(t);
      h.archive();
      await h.drain();
      h.calls.length = 0;
      h.worker.start();

      const forkEntered = deferred();
      const releaseFork = deferred();
      const workerEnteredSyncArchive = deferred();
      let forkAttempt = 0;
      h.overrides.set("thread/fork", async () => {
        forkAttempt++;
        if (forkAttempt === 1) throw new RpcError("thread/fork", -32600, "session a is archived");
        forkEntered.resolve();
        await releaseFork.promise;
        return { thread: { id: "copy-r1-4-b" } };
      });
      h.overrides.set("thread/read", () => ({
        thread: { id: "a", status: { type: "idle" }, updatedAt: "2026-12-16T06:00:00Z" },
      }));

      const origSyncArchive = h.adapter.syncArchive.bind(h.adapter);
      h.adapter.syncArchive = (...args) => {
        workerEnteredSyncArchive.resolve();
        return origSyncArchive(...args);
      };

      try {
        const forking = h.adapter.forkConversation(fork);
        await forkEntered.promise;

        // Advance clock past initial 30s delay and wake worker via unrelated commit so worker picks up the row
        // and blocks on the per-id mutex inside syncArchive while fork is still in flight.
        h.advance(30_001);
        h.run({ type: "thread.rename", threadId: "t", title: "Slow Fork Wake" });
        await workerEnteredSyncArchive.promise;

        // Now let fork finish; inline compensateRearchive hits fingerprint mismatch and marks the outbox row failed,
        // then releases the per-id lock so the queued worker wakes up, sees obsolete, and returns normally.
        releaseFork.resolve();
        await forking;
        await h.worker.idle();

        const afterWorkerFinish = h.db
          .prepare("SELECT status, last_error FROM outbox WHERE kind = ? ORDER BY id DESC LIMIT 1")
          .get(CODEX_ARCHIVE) as { status: string; last_error: string | null } | undefined;
        assert.equal(afterWorkerFinish?.status, "failed", "EffectWorker must not overwrite failed row with done");
        assert.match(String(afterWorkerFinish?.last_error), /changed while temporarily unarchived/);
        assert.equal(h.archived.has("a"), false);
      } finally {
        h.adapter.syncArchive = origSyncArchive;
      }
    }
  });
});

test("forkConversation sends excludeTurns: true with ephemeral: false and lastTurnId (preferring anchor)", async (t) => {
  const h = await setup(t);
  const direct = await h.adapter.forkConversation(fork);
  assert.deepEqual(direct, { nativeThreadId: "copy", anchors: null });
  assert.deepEqual(h.calls.find((c) => c.method === "thread/fork")?.params, {
    threadId: "a",
    ephemeral: false,
    excludeTurns: true,
    lastTurnId: "n",
  });
  assert.ok(h.calls.some((c) => c.method === "thread/unsubscribe" && c.params.threadId === "copy"));

  h.calls.length = 0;
  await h.adapter.forkConversation({ ...fork, upTo: { nativeTurnId: "n", anchor: "anchor-last" } });
  assert.deepEqual(h.calls.find((c) => c.method === "thread/fork")?.params, {
    threadId: "a",
    ephemeral: false,
    excludeTurns: true,
    lastTurnId: "anchor-last",
  });
});
