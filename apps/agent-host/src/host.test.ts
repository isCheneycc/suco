import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, realpathSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { makeTempDir, processTempRoot } from "./temp.ts";
import { startHost } from "./host.ts";
import { DataDirLocked } from "./storage/lock.ts";
import { FakeAdapter } from "./harnesses/fake/adapter.ts";
import { TITLE_EFFECT } from "./sessions/titles.ts";
import { SCOPE_CHECK_EFFECT } from "./delegation/writeScope.ts";
import { RpcMethods } from "@suco/protocol";
import { newSecret, TestSocket } from "./testing/hostClient.ts";
import { deferred, THREAD_DEFAULTS } from "./testing/fixtures.ts";

const memory = { secret: newSecret(), databasePath: ":memory:", portBase: 47800, log: () => {} };

test("an attachment import cannot recreate a closed in-memory Host's storage", async (t) => {
  const dir = makeTempDir("suco-source-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const source = join(dir, "import.txt");
  writeFileSync(source, "import");
  const before = readdirSync(processTempRoot());
  const host = await startHost(memory);
  t.after(() => host.close());
  const importing = host.resources.importFile(source);
  const [kept] = await Promise.all([importing, host.close()]);
  assert.equal(existsSync(host.resources.stagingPath(kept)), false);
  await assert.rejects(host.resources.importFile(source), /closed/);
  await assert.rejects(host.resources.save("late.txt", "", new Uint8Array()), /closed/);
  assert.deepEqual(readdirSync(processTempRoot()), before);
});

test("in-memory Hosts isolate their defaults and release just their own files on close", async (t) => {
  const first = await startHost(memory);
  t.after(() => first.close());
  const second = await startHost(memory);
  t.after(() => second.close());
  const paths = await Promise.all(
    [first, second].map(async (host) => {
      host.orchestrator.dispatch({
        commandId: "create",
        command: { type: "thread.create", threadId: "t1", projectId: null, title: "", ...THREAD_DEFAULTS },
      });
      const cwd = await host.sessions.workingDirectory(host.orchestrator.readModel.thread("t1")!);
      const file = await host.resources.save("a.txt", "text/plain", new Uint8Array([1]));
      return { cwd, attachment: host.resources.stagingPath(file) };
    }),
  );
  const [one, two] = paths;
  assert.ok(one && two);
  assert.notEqual(first.environmentId, second.environmentId);
  assert.notEqual(one.cwd, two.cwd);
  await first.close();
  assert.equal(existsSync(dirname(dirname(one.cwd))), false);
  assert.equal(existsSync(one.attachment), false);
  assert.ok(existsSync(two.cwd) && existsSync(two.attachment));
});

test("failed startup releases defaults and closing never removes caller-supplied storage", async (t) => {
  const before = readdirSync(processTempRoot());
  await assert.rejects(
    startHost({
      ...memory,
      adapters: () => {
        throw new Error("adapter setup failed");
      },
    }),
    /adapter setup failed/,
  );
  assert.deepEqual(readdirSync(processTempRoot()), before);
  const resourcesRoot = makeTempDir("suco-custom-");
  t.after(() => rmSync(resourcesRoot, { recursive: true, force: true }));
  const withCustomRoot = readdirSync(processTempRoot());
  const host = await startHost({ ...memory, resourcesRoot });
  t.after(() => host.close());
  const file = await host.resources.save("keep.txt", "text/plain", new Uint8Array([1]));
  await host.close();
  assert.ok(existsSync(host.resources.stagingPath(file)));
  assert.deepEqual(readdirSync(processTempRoot()), withCustomRoot);
});

test("a file database is always locked: a second Host on it fails until the first one closes", async () => {
  const dir = makeTempDir("suco-lock-");
  after(() => rmSync(dir, { recursive: true, force: true }));
  const options = { secret: newSecret(), databasePath: join(dir, "state.sqlite"), portBase: 47700, log: () => {} };

  const first = await startHost(options);
  await assert.rejects(startHost({ ...options, mode: "daemon" }), DataDirLocked);
  await first.close();

  const second = await startHost({ ...options, mode: "daemon" });
  assert.equal(second.environmentId, first.environmentId);
  assert.notEqual(second.hostInstanceId, first.hostInstanceId);
  assert.equal(second.orchestrator.events.meta("environment_id"), first.environmentId);
  await assert.rejects(startHost(options), DataDirLocked);
  await second.close();
});

test("independent directories get distinct identities and corrupt metadata never silently changes identity", async (t) => {
  const dirs = [makeTempDir("suco-env-a-"), makeTempDir("suco-env-b-")];
  t.after(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));
  const start = (index: number) => startHost({ ...memory, databasePath: join(dirs[index]!, "state.sqlite") });
  const a = await start(0);
  await a.close();
  const b = await start(1);
  assert.notEqual(a.environmentId, b.environmentId);
  b.db.exec("UPDATE host_meta SET value='corrupt' WHERE key='environment_id'");
  await b.close();
  await assert.rejects(start(1), /Invalid UUID/);
});

test("a symlink to the database file is the same database and the same lock", async () => {
  const dir = makeTempDir("suco-lock-link-");
  after(() => rmSync(dir, { recursive: true, force: true }));
  const real = join(dir, "state.sqlite");
  const base = { secret: newSecret(), portBase: 47750, log: () => {} };

  const first = await startHost({ ...base, databasePath: real });
  symlinkSync(real, join(dir, "alias.sqlite"));
  await assert.rejects(startHost({ ...base, databasePath: join(dir, "alias.sqlite") }), DataDirLocked);
  await first.close();
});

test("the first rollback preview sees file touches even while the earlier title effect is blocked", async (t) => {
  const root = realpathSync(makeTempDir("suco-title-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q"], { cwd: root });
  writeFileSync(join(root, "a"), "before");
  execFileSync("git", ["add", "a"], { cwd: root });
  const adapter = new FakeAdapter({ fork: {} });
  const title = deferred();
  const started = deferred();
  Object.assign(adapter, {
    complete: async () => {
      started.resolve();
      await title.promise;
      return "stale generated title";
    },
  });
  const host = await startHost({
    ...memory,
    adapters: () => [adapter],
    titles: true,
  });
  host.orchestrator.dispatch({
    commandId: "settings",
    command: { type: "settings.update", patch: { titleModel: THREAD_DEFAULTS.model } },
  });
  t.after(async () => {
    title.resolve();
    await host.close();
  });
  await host.providers.refresh("claude");
  const socket = await TestSocket.open(host.port, memory.secret);
  const threadId = "t";
  host.orchestrator.dispatch({
    commandId: "p",
    command: { type: "project.create", projectId: "p", name: "p", path: root },
  });
  host.orchestrator.dispatch({
    commandId: "t",
    command: { type: "thread.create", threadId, projectId: "p", title: "go", ...THREAD_DEFAULTS },
  });
  host.orchestrator.dispatch({
    commandId: "m",
    command: { type: "thread.sendMessage", threadId, messageId: "m", text: "go" },
  });
  await host.sessions.idle();
  const session = adapter.sessions[0]!;
  const fromTurnId = host.orchestrator.readModel.activeTurn(threadId)!.id;
  writeFileSync(join(root, "a"), "after");
  session.emit({
    type: "tool.completed",
    itemId: "edit",
    turnId: session.turnId!,
    tool: { kind: "file_change", changes: [{ path: "a", change: "modify" }] },
    status: "completed",
    output: "",
  });
  await host.effects.idle();
  session.reply("done");
  await started.promise;
  const preview = await socket.request("thread.rollbackPreview", { threadId, fromTurnId });
  assert.ok(preview.type === "response");
  const result = RpcMethods["thread.rollbackPreview"].result.parse(preview.result);
  assert.equal(result.filesUnavailable, null);
  assert.deepEqual(result.files?.files, [{ path: "a", action: "restore" }]);
  assert.equal(host.db.prepare("SELECT status FROM outbox WHERE kind = ?").get(SCOPE_CHECK_EFFECT)?.status, "done");
  const rolledBack = await socket.request("thread.rollback", {
    threadId,
    fromTurnId,
    scope: result.scope,
    planId: result.files!.planId,
    operationId: "rollback",
  });
  assert.equal(rolledBack.type, "response");
  assert.equal(host.orchestrator.readModel.turn(fromTurnId), undefined);
  const beforeTitle = host.orchestrator.events.headSequence();
  title.resolve();
  await host.effects.idle();
  assert.equal(host.orchestrator.readModel.thread(threadId)?.title, "go");
  assert.equal(host.orchestrator.events.headSequence(), beforeTitle);
  assert.equal(host.db.prepare("SELECT status FROM outbox WHERE kind = ?").get(TITLE_EFFECT)?.status, "done");
  socket.close();
});
