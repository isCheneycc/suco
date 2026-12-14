import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { ATTACHMENT_FOLDER_REASON, type Command, RpcMethods } from "@suco/protocol";
import { makeTempDir } from "../temp.ts";
import { GitChangesReader } from "../git/changes.ts";
import { ProcessSupervisor } from "../processes/supervisor.ts";

import { FakeAdapter } from "../harnesses/fake/adapter.ts";
import { ProviderRegistry } from "../harnesses/registry.ts";
import { Orchestrator } from "../orchestration/orchestrator.ts";
import { CommandRejected } from "../orchestration/types.ts";
import { SessionManager } from "../sessions/manager.ts";
import { openDatabase } from "../storage/db.ts";
import { THREAD_DEFAULTS } from "../testing/fixtures.ts";
import { createRpcHandlers, finishClear, InvalidRequest } from "./rpc.ts";

const scratch = makeTempDir("suco-rpc-");
after(() => rmSync(scratch, { recursive: true, force: true }));

function setup() {
  const db = openDatabase(":memory:");
  const orchestrator = new Orchestrator(db, { scratchRoot: scratch });
  const providers = new ProviderRegistry([], { log: () => {}, quotaIntervalMs: 0 });
  // Not started: a requested turn stays pending, as one starting would.
  const sessions = new SessionManager({ orchestrator, providers, log: () => {} });
  const handlers = createRpcHandlers(orchestrator, providers, sessions);
  let n = 0;
  const run = (command: Command) => orchestrator.dispatch({ commandId: `c${++n}`, command });
  return { db, orchestrator, handlers, run };
}

const within = <T>(promise: Promise<T>, ms = 2000) =>
  Promise.race([promise, new Promise<never>((_, reject) => setTimeout(() => reject(new Error("timed out")), ms))]);

test("a clear refused for running turns comes back at once, and the Host keeps answering", async () => {
  const h = setup();
  h.run({ type: "thread.create", threadId: "t", projectId: null, title: "", ...THREAD_DEFAULTS });
  h.run({ type: "thread.sendMessage", threadId: "t", messageId: "m", text: "hi" });
  await assert.rejects(
    within(
      h.handlers["orchestration.dispatch"]({
        commandId: "clear-1",
        command: { type: "data.clear", ...(await h.handlers["data.clearPreview"]({})) },
      }),
    ),
    (error: unknown) => error instanceof CommandRejected && error.code === "threads_running",
  );
  const snapshot = await within(h.handlers["orchestration.snapshot"]({}));
  assert.equal(snapshot.threads.length, 1);
  h.db.close();
});

test("a clear prunes the log in its own commit; a retry answers from the receipt", async () => {
  const h = setup();
  h.run({ type: "thread.create", threadId: "t", projectId: null, title: "", ...THREAD_DEFAULTS });
  const envelope = {
    commandId: "clear-2",
    command: { type: "data.clear", ...(await h.handlers["data.clearPreview"]({})) },
  } as const;
  const ack = await h.handlers["orchestration.dispatch"](envelope);
  const events = h.orchestrator.events;
  assert.equal(events.oldestSequence(), events.headSequence(), "only the clear's last event is left");
  assert.equal(h.orchestrator.readModel.threads().length, 0);
  const retry = await h.handlers["orchestration.dispatch"](envelope);
  assert.deepEqual(retry, { sequence: ack.sequence, duplicate: true });
  h.db.close();
});

test("a clear removes the resources kept when it committed, by id; one added since stays through a retry", async () => {
  const h = setup();
  const store = h.orchestrator.resources;
  const old = await store.save("old.txt", "text/plain", new TextEncoder().encode("old"));
  const envelope = {
    commandId: "clear-3",
    command: { type: "data.clear", ...(await h.handlers["data.clearPreview"]({})) },
  } as const;
  await h.handlers["orchestration.dispatch"](envelope);
  assert.equal(await store.verify(old), false, "kept before the clear: gone");
  const fresh = await store.save("new.txt", "text/plain", new TextEncoder().encode("new"));
  await h.handlers["orchestration.dispatch"](envelope);
  assert.equal(await store.verify(fresh), true, "added after the clear: still there after the retry");
  h.db.close();
});

test("a clear cut short before its resources went finishes at the next start", async () => {
  const h = setup();
  const store = h.orchestrator.resources;
  const left = await store.save("left.txt", "text/plain", new TextEncoder().encode("left"));
  const other = await store.save("other.txt", "text/plain", new TextEncoder().encode("other"));
  h.db.prepare("DELETE FROM user_inputs WHERE id=?").run(left.inputId);
  h.orchestrator.events.setMeta("clear_resource_removals", "interrupted");
  await finishClear(h.orchestrator, store);
  assert.equal(await store.verify(left), false);
  assert.equal(await store.verify(other), true, "not on the clear's list");
  assert.equal(h.orchestrator.events.meta("clear_resource_removals"), null);
  h.db.close();
});

test("a folder is refused as an attachment with a reason the client acts on", async () => {
  const h = setup();
  const folder = mkdtempSync(join(scratch, "folder-"));
  await assert.rejects(
    h.handlers["resources.import"]({ path: folder }),
    (error: unknown) => error instanceof InvalidRequest && error.reason === ATTACHMENT_FOLDER_REASON,
  );
  h.db.close();
});

test("git changes: no project, a folder in no repository, and paths leading out of the folder refused", async () => {
  const db = openDatabase(":memory:");
  const orchestrator = new Orchestrator(db, { scratchRoot: scratch });
  const providers = new ProviderRegistry([], { log: () => {}, quotaIntervalMs: 0 });
  const sessions = new SessionManager({ orchestrator, providers, log: () => {} });
  const changes = new GitChangesReader({ supervisor: new ProcessSupervisor(openDatabase(":memory:"), () => {}) });
  const handlers = createRpcHandlers(orchestrator, providers, sessions, { changes });
  let n = 0;
  const run = (command: Command) => orchestrator.dispatch({ commandId: `c${++n}`, command });
  const folder = mkdtempSync(join(scratch, "plain-"));
  run({ type: "project.create", projectId: "p", name: "plain", path: folder });
  run({ type: "thread.create", threadId: "loose", projectId: null, title: "", ...THREAD_DEFAULTS });
  run({ type: "thread.create", threadId: "t", projectId: "p", title: "", ...THREAD_DEFAULTS });
  assert.deepEqual(await handlers["git.changes"]({ threadId: "loose" }), { state: "noProject" });
  assert.deepEqual(await handlers["git.changes"]({ threadId: "t" }), { state: "notRepo" });
  await assert.rejects(handlers["git.fileDiff"]({ threadId: "t", path: "a.txt" }), InvalidRequest);
  await assert.rejects(handlers["git.fileDiff"]({ threadId: "loose", path: "a.txt" }), InvalidRequest);
  const params = RpcMethods["git.fileDiff"].params;
  for (const path of ["../a", "/etc/passwd", "a/../../b", "a//b", "./a", "a\u0000b"]) {
    assert.equal(params.safeParse({ threadId: "t", path }).success, false, `refused: ${JSON.stringify(path)}`);
  }
  assert.equal(params.safeParse({ threadId: "t", path: "src/中文 name.ts", oldPath: null }).success, true);
  db.close();
});

test("queue.restore rejects when the first non-taken entry targets a disabled provider (R1-2)", async () => {
  const db = openDatabase(":memory:");
  const orchestrator = new Orchestrator(db, { scratchRoot: scratch });
  const codex = new FakeAdapter({ provider: "codex", displayName: "Codex" });
  const ag = new FakeAdapter({ provider: "antigravity", displayName: "Antigravity" });
  const providers = new ProviderRegistry([codex, ag], {
    log: () => {},
    quotaIntervalMs: 0,
    disabledProviders: ["antigravity"],
  });
  const sessions = new SessionManager({ orchestrator, providers, log: () => {} });
  const handlers = createRpcHandlers(orchestrator, providers, sessions);

  let n = 0;
  const run = (command: Command) => orchestrator.dispatch({ commandId: `c${++n}`, command });
  run({
    type: "thread.create",
    threadId: "t1",
    projectId: null,
    title: "",
    model: { provider: "codex", model: "gpt-6.2-sol", effort: null, speed: null, ultracode: false },
    permissionMode: "ask",
  });
  // Commit message m-old into history and finish its turn so m-old is `messageIdTaken` and thread is idle.
  run({ type: "thread.sendMessage", threadId: "t1", messageId: "m-old", text: "already sent" });
  const turn = orchestrator.readModel.activeTurn("t1")!;
  run({ type: "turn.markCompleted", threadId: "t1", turnId: turn.id, status: "completed", error: null, usage: null });

  // Restore batch where entry 0 is already taken (enabled codex) and entry 1 is new (disabled antigravity):
  // commit-boundary check shares decider selection and must reject entry 1 before dispatching `turn.requested`.
  await assert.rejects(
    handlers["orchestration.dispatch"]({
      commandId: "restore-1",
      command: {
        type: "queue.restore",
        threadId: "t1",
        entries: [
          {
            messageId: "m-old",
            text: "already sent",
            resources: [],
            references: [],
            position: 1,
            pauseReason: null,
            modelOverride: null,
          },
          {
            messageId: "m-disabled",
            text: "should be refused",
            resources: [],
            references: [],
            position: 2,
            pauseReason: null,
            modelOverride: {
              provider: "antigravity",
              model: "gemini-4-neon",
              effort: null,
              speed: null,
              ultracode: false,
            },
          },
        ],
      },
    }),
    InvalidRequest,
  );
  assert.equal(orchestrator.readModel.activeTurn("t1"), undefined);
  db.close();
});

test("clear immediately denies reads and re-use before the asynchronous attachment sweep", async (t) => {
  const h = setup();
  const store = h.orchestrator.resources;
  t.after(() => h.db.close());
  const image = await store.save("old.png", "image/png", Buffer.from("89504e47", "hex"));
  store.commit(image, "host", "");
  const path = store.pathOf(image);
  const remove = store.remove.bind(store);
  let during: unknown;
  store.remove = async () => {
    assert.throws(() => store.read(image), /unknown/);
    during = await store.verify(image);
    await assert.rejects(store.importFile(path), /cleared/);
    assert.equal(store.importImageSync({ threadId: "t", turnId: "u" }, path), null);
    await remove();
  };
  await h.handlers["orchestration.dispatch"]({
    commandId: "clear-deny",
    command: { type: "data.clear", ...(await h.handlers["data.clearPreview"]({})) },
  });
  assert.equal(during, false);
});
