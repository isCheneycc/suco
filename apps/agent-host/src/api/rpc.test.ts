import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { WorkspaceFileAccess } from "../files/workspaceFileAccess.ts";
import { FileIndex } from "../files/fileIndex.ts";
import { GitStatusReader } from "../git/status.ts";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  symlinkSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { setImmediate } from "node:timers/promises";
import {
  ATTACHMENT_FOLDER_REASON,
  type Command,
  type ModelSelection,
  type ProviderId,
  RpcMethods,
} from "@suco/protocol";
import { makeTempDir } from "../temp.ts";
import { GitChangesReader } from "../git/changes.ts";
import { ProcessSupervisor } from "../processes/supervisor.ts";

import { CodexSkillDiscovery } from "../harnesses/codex/skills.ts";
import { WorkspaceTrustVerificationError } from "../harnesses/contract.ts";
import { FakeAdapter } from "../harnesses/fake/adapter.ts";
import { ProviderRegistry } from "../harnesses/registry.ts";
import { Orchestrator } from "../orchestration/orchestrator.ts";
import { project as projectHostEvent } from "../orchestration/projector.ts";
import { CommandRejected } from "../orchestration/types.ts";
import { SessionManager } from "../sessions/manager.ts";
import { openDatabase } from "../storage/db.ts";
import { deferred, THREAD_DEFAULTS } from "../testing/fixtures.ts";
import { resolveCheckout } from "../workspaces/checkoutIdentity.ts";
import { createRpcHandlers, finishClear, InvalidRequest } from "./rpc.ts";
import { LocalAuth } from "./auth.ts";
import { Forbidden } from "./view.ts";

const scratch = makeTempDir("suco-rpc-");
after(() => rmSync(scratch, { recursive: true, force: true }));

function setup(adapters: FakeAdapter[] = []) {
  const db = openDatabase(":memory:");
  const orchestrator = new Orchestrator(db, { scratchRoot: scratch });
  const providers = new ProviderRegistry(adapters, { log: () => {}, quotaIntervalMs: 0 });
  // Not started: a requested turn stays pending, as one starting would.
  const sessions = new SessionManager({ orchestrator, providers, log: () => {} });
  const handlers = createRpcHandlers(orchestrator, providers, sessions);
  let n = 0;
  const run = (command: Command) => orchestrator.dispatch({ commandId: `c${++n}`, command });
  return { db, orchestrator, providers, sessions, handlers, run };
}

test("reading historical skills preserves the startup queue but opening the command menu expedites probes", async (t) => {
  const active = Object.assign(new FakeAdapter({ provider: "antigravity" }), { staggerBackgroundProbes: true });
  const queued = Object.assign(new FakeAdapter({ provider: "grok" }), { staggerBackgroundProbes: true });
  const quota = deferred();
  active.readQuota = async () => {
    await quota.promise;
    return { state: "ok", plan: null, windows: [], credits: null, updatedAt: 1 };
  };
  const h = setup([active, queued]);
  t.after(async () => {
    quota.resolve();
    await h.providers.stop();
    h.db.close();
  });
  h.providers.start();
  await setImmediate();
  const target = { provider: queued.provider, projectId: null };
  const lookup = h.handlers["providers.workspaceCommands"];
  assert.equal(h.providers.snapshot(queued.provider)?.status.state, "ready");
  assert.equal(h.providers.snapshot(queued.provider)?.quota, null);
  await lookup({ ...target, fresh: false });
  await setImmediate();
  assert.equal(h.providers.snapshot(queued.provider)?.quota, null);
  assert.equal(h.providers.snapshot(queued.provider)?.models, null);

  await lookup({ ...target, fresh: true });
  await setImmediate();
  assert.equal(h.providers.snapshot(queued.provider)?.quota?.state, "ok");
  assert.deepEqual(h.providers.snapshot(queued.provider)?.models, []);
  assert.equal(queued.detectCalls, 1);
});

test("Codex skills resolve a home project or bound thread and never publish a shared catalog", async (t) => {
  const target = RpcMethods["providers.workspaceCommands"].params;
  for (const invalid of [
    {},
    { projectId: "a" },
    { provider: "invalid id", projectId: "a" },
    { provider: "codex", cwd: "/tmp" },
    { provider: "antigravity", projectId: "a", threadId: "t" },
    { provider: "antigravity", projectId: "a", cwd: "/tmp" },
  ])
    assert.equal(target.safeParse(invalid).success, false);
  const adapter = new FakeAdapter({
    provider: "codex",
    displayName: "Codex",
    skillDiscovery: {
      provider: "codex" as const,
      async discover(ctx: { cwd: string | null }) {
        return {
          skills: [
            {
              name: "publish",
              description: ctx.cwd ?? "",
              kind: "skill" as const,
              source: "repo",
              argumentHint: null,
              identity: `file:${"a".repeat(32)}`,
              handle: null,
            },
          ],
          error: null,
        };
      },
    },
  });
  const h = setup([adapter]);
  t.after(async () => {
    await h.providers.stop();
    h.db.close();
  });
  await h.providers.refresh("codex");
  const lookup = h.handlers["providers.workspaceCommands"];
  const a = realpathSync(mkdtempSync(join(scratch, "skills-a-")));
  const b = realpathSync(mkdtempSync(join(scratch, "skills-b-")));
  h.run({ type: "project.create", projectId: "a", name: "a", path: a });
  h.run({ type: "project.create", projectId: "b", name: "b", path: b });
  h.run({ type: "thread.create", threadId: "t", projectId: "a", title: "", ...THREAD_DEFAULTS });
  assert.equal((await lookup({ provider: "codex", threadId: "t" })).commands[0]?.description, a);
  assert.equal((await lookup({ provider: "codex", projectId: "b" })).commands[0]?.description, b);
  assert.deepEqual(h.providers.snapshot("codex")?.commands, []);
  await assert.rejects(lookup({ provider: "codex", threadId: "missing" }), InvalidRequest);
  assert.equal((await lookup({ provider: "codex", projectId: null })).commands[0]?.name, "publish");
  await assert.rejects(lookup({ provider: "unknown", projectId: "a" }), InvalidRequest);
  const restored = lookup({ provider: "codex", threadId: "t" });
  renameSync(a, a + "-moved");
  renameSync(a + "-moved", a);
  await assert.rejects(restored, /workspace checkout changed/);
  const pending = lookup({ provider: "codex", threadId: "t" });
  renameSync(a, a + "-moved");
  symlinkSync(b, a);
  await assert.rejects(pending);
  await assert.rejects(lookup({ provider: "codex", projectId: "a" }));
});

test("scratch and home refresh global Codex skills without inheriting the launch repository or creating scratch", async (t) => {
  let installed = false;
  const discovery = new CodexSkillDiscovery(async (cwd) => {
    assert.equal(cwd, null);
    return {
      data: [
        {
          cwd: "/launch",
          skills: [
            { name: "wrong", path: "/launch/wrong", scope: "repo" },
            ...(installed ? [{ name: "published", path: "/global/published", scope: "user" }] : []),
          ],
        },
      ],
    };
  });
  const h = setup([new FakeAdapter({ provider: "codex", displayName: "Codex", skillDiscovery: discovery })]);
  t.after(async () => {
    await h.providers.stop();
    h.db.close();
  });
  await h.providers.refresh("codex");
  h.run({ type: "thread.create", threadId: "empty", projectId: null, title: "", ...THREAD_DEFAULTS });
  const thread = h.orchestrator.readModel.thread("empty")!;
  const dir = h.sessions.workingPath(thread);
  assert.equal(existsSync(dir), false);
  const lookup = h.handlers["providers.workspaceCommands"];
  for (const target of [
    { provider: "codex", threadId: thread.id },
    { provider: "codex", projectId: null },
  ]) {
    installed = false;
    assert.deepEqual((await lookup(target)).commands, []);
    installed = true;
    const result = await lookup({ ...target, fresh: true });
    assert.deepEqual(
      result.commands.map((c) => c.name),
      ["published"],
    );
    installed = false;
    assert.deepEqual((await lookup({ ...target, fresh: true })).commands, []);
  }
  assert.equal(existsSync(dir), false);
});

test("slow skill discovery ignores sibling churn without retrying, rejects real moves for concurrent waiters, and clears cache", async (t) => {
  const parent = realpathSync(mkdtempSync(join(scratch, "skills-parent-")));
  const decoyParent = realpathSync(mkdtempSync(join(scratch, "skills-decoy-")));
  const root = join(parent, "repo");
  const decoyRoot = join(decoyParent, "repo");
  mkdirSync(root);
  mkdirSync(decoyRoot);

  let reads = 0;
  let swapTarget: readonly [string, string] | null = null;
  let siblingChurn = true;
  let restoredGate: ReturnType<typeof deferred> | null = null;
  let releaseGate: ReturnType<typeof deferred> | null = null;
  const adapter = new FakeAdapter({
    provider: "codex",
    displayName: "Codex",
    skillDiscovery: {
      provider: "codex" as const,
      async discover(ctx: { cwd: string | null }) {
        reads++;
        let name = "real-skill";
        if (siblingChurn) {
          t.mock.timers.tick(600);
          mkdirSync(join(parent, "sibling-" + reads));
        } else if (swapTarget) {
          const [from, to] = swapTarget;
          renameSync(from, from + "-moved");
          symlinkSync(to, from);
          name = realpathSync(ctx.cwd!) === decoyRoot ? "foreign-skill" : "unexpected";
          unlinkSync(from);
          renameSync(from + "-moved", from);
          restoredGate?.resolve();
          await releaseGate?.promise;
        } else if (releaseGate) {
          restoredGate?.resolve();
          await releaseGate.promise;
        }
        return {
          skills: [
            {
              name,
              description: "",
              kind: "skill" as const,
              source: "repo",
              argumentHint: null,
              identity: `file:${"b".repeat(32)}`,
              handle: null,
            },
          ],
          error: null,
        };
      },
    },
  });
  const h = setup([adapter]);
  t.after(async () => {
    await h.providers.stop();
    h.db.close();
  });
  await h.providers.refresh("codex");
  h.run({ type: "project.create", projectId: "p", name: "p", path: root });
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const lookup = (fresh = false) =>
    h.handlers["providers.workspaceCommands"]({ provider: "codex", projectId: "p", fresh });

  assert.deepEqual(
    (await lookup()).commands.map((c) => c.name),
    ["real-skill"],
  );
  assert.equal(reads, 1);

  mkdirSync(join(parent, "sibling-after"));
  assert.deepEqual(
    (await lookup()).commands.map((c) => c.name),
    ["real-skill"],
  );
  assert.equal(reads, 1);

  // Healthy concurrent lookups still coalesce onto a single discovery scan.
  siblingChurn = false;
  h.providers.skills.invalidate("codex");
  restoredGate = deferred();
  releaseGate = deferred();
  const okA = lookup();
  await restoredGate.promise;
  const okB = lookup();
  releaseGate.resolve();
  assert.deepEqual(
    (await Promise.all([okA, okB])).map((r) => r.commands.map((c) => c.name)),
    [["real-skill"], ["real-skill"]],
  );
  assert.equal(reads, 2);

  // Real ancestor/root move-and-restore rejects A and coalesced B (started after restore), and C recovers.
  for (const pair of [
    [parent, decoyParent],
    [root, decoyRoot],
  ] as const) {
    h.providers.skills.invalidate("codex");
    swapTarget = pair;
    restoredGate = deferred();
    releaseGate = deferred();
    const a = lookup();
    await restoredGate.promise;
    const readsBeforeB: number = reads;
    const b = lookup(false);
    await setImmediate();
    assert.equal(reads, readsBeforeB, "concurrent B must coalesce onto A's pending discovery");
    releaseGate.resolve();
    await assert.rejects(a, /workspace checkout changed during skill discovery/);
    await assert.rejects(b, /workspace checkout changed during skill discovery/);
    swapTarget = null;
    restoredGate = null;
    releaseGate = null;
    assert.deepEqual(
      (await lookup(false)).commands.map((c) => c.name),
      ["real-skill"],
    );
  }
});

test("workspace commands select the requested provider and reject unauthorized or unavailable results", async (t) => {
  const nativeId = `file:${"c".repeat(32)}`;
  const adapter = new FakeAdapter({
    provider: "example-acp",
    displayName: "Example ACP",
    skillDiscovery: {
      provider: "example-acp" as const,
      async discover(ctx: { cwd: string | null }) {
        return {
          skills: [
            {
              name: "native",
              description: ctx.cwd ?? "home",
              kind: "skill" as const,
              source: "example-acp",
              argumentHint: null,
              identity: nativeId,
              handle: null,
            },
          ],
          error: null,
        };
      },
    },
  });
  const h = setup([adapter]);
  t.after(async () => {
    await h.providers.stop();
    h.db.close();
  });
  await h.providers.refresh("example-acp");
  const lookup = h.handlers["providers.workspaceCommands"];
  const cwd = realpathSync(mkdtempSync(join(scratch, "example-")));
  h.run({ type: "project.create", projectId: "example", name: "example", path: cwd });
  h.run({ type: "thread.create", threadId: "thread", projectId: "example", title: "", ...THREAD_DEFAULTS });
  const provider = "example-acp";
  assert.equal((await lookup({ provider, projectId: null })).commands[0]?.description, "home");
  assert.equal((await lookup({ provider, threadId: "thread" })).commands[0]?.description, cwd);
  assert.equal((await lookup({ provider, threadId: "thread" })).commands[0]?.identity, nativeId);
  await assert.rejects(lookup({ provider: "codex", threadId: "thread" }), InvalidRequest);
  await assert.rejects(
    lookup(
      { provider, projectId: "example" },
      {
        connectionId: "test",
        authorize() {
          throw new Forbidden("revoked");
        },
      },
    ),
    Forbidden,
  );
});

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
  const supervisor = new ProcessSupervisor(db, () => {});
  const changes = new GitChangesReader({ supervisor });
  const git = new GitStatusReader({ supervisor, log: () => {} });
  const handlers = createRpcHandlers(orchestrator, providers, sessions, { changes, git });
  let n = 0;
  const run = (command: Command) => orchestrator.dispatch({ commandId: `c${++n}`, command });
  const folder = realpathSync(mkdtempSync(join(scratch, "plain-")));
  run({ type: "project.create", projectId: "p", name: "plain", path: folder });
  run({ type: "thread.create", threadId: "loose", projectId: null, title: "", ...THREAD_DEFAULTS });
  run({ type: "thread.create", threadId: "t", projectId: "p", title: "", ...THREAD_DEFAULTS });
  assert.deepEqual(await handlers["git.changes"]({ threadId: "loose" }), { state: "noProject" });
  assert.deepEqual(await handlers["git.changes"]({ threadId: "t" }), { state: "notRepo" });
  assert.equal(await handlers["git.branchInfo"]({ threadId: "loose" }), null);
  assert.equal(await handlers["git.branchInfo"]({ threadId: "t" }), null);
  const workspaceId = orchestrator.readModel.thread("t")!.workspaceId;
  assert.deepEqual(
    await handlers["git.watchChanges"](
      { threadId: "t", workspaceId, enabled: true },
      { connectionId: "test", setGitWatch: () => {} },
    ),
    { top: null, checkoutId: null },
  );
  git.close();
  for (const method of ["git.fileDiff", "git.fileChange"] as const) {
    for (const threadId of ["t", "loose"])
      await assert.rejects(handlers[method]({ threadId, workspaceId, path: "a.txt" }), InvalidRequest);
    await assert.rejects(handlers[method]({ threadId: "t", workspaceId: "wrong", path: "a.txt" }), /not bound/);
    const params = RpcMethods[method].params;
    for (const path of ["../a", "/etc/passwd", "a/../../b", "a//b", "./a", "a\u0000b"]) {
      assert.equal(
        params.safeParse({ threadId: "t", workspaceId, path }).success,
        false,
        `refused: ${JSON.stringify(path)}`,
      );
    }
    assert.ok(params.safeParse({ threadId: "t", workspaceId, path: "src/中文 name.ts" }).success);
    assert.ok(!params.safeParse({ threadId: "t", path: "a.txt" }).success);
  }
  db.close();
});

test("Git reads and watches refuse a project root redirected into another checkout", async (t) => {
  const db = openDatabase(":memory:");
  const supervisor = new ProcessSupervisor(db, () => {});
  const git = new GitStatusReader({ supervisor, log: () => {} });
  t.after(async () => {
    git.close();
    await supervisor.stopAll();
    db.close();
  });
  const orchestrator = new Orchestrator(db, { scratchRoot: scratch });
  const providers = new ProviderRegistry([], { log: () => {}, quotaIntervalMs: 0 });
  const sessions = new SessionManager({ orchestrator, providers, log: () => {} });
  const handlers = createRpcHandlers(orchestrator, providers, sessions, {
    changes: new GitChangesReader({ supervisor }),
    files: new FileIndex({ supervisor }),
    git,
  });
  const parent = realpathSync(mkdtempSync(join(scratch, "root-")));
  const redirect = realpathSync(mkdtempSync(join(scratch, "other-")));
  const root = join(parent, "repo");
  const other = join(redirect, "repo");
  for (const cwd of [root, other]) {
    mkdirSync(cwd);
    execFileSync("git", ["init", "-q"], { cwd });
  }
  const threadId = "bound";
  orchestrator.dispatch({ commandId: "p", command: { type: "project.create", projectId: "p", name: "p", path: root } });
  orchestrator.dispatch({
    commandId: "t",
    command: { type: "thread.create", threadId, projectId: "p", title: "", ...THREAD_DEFAULTS },
  });
  const workspaceId = orchestrator.readModel.thread(threadId)!.workspaceId;
  const query = { threadId, workspaceId, path: "x" };
  assert.equal((await handlers["git.branchInfo"]({ projectId: "p" }))?.atRoot, true);
  assert.equal((await handlers["git.branchInfo"]({ threadId }))?.atRoot, true);
  await assert.rejects(handlers["git.branchInfo"]({ projectId: "unknown" }), InvalidRequest);
  await assert.rejects(handlers["git.branchInfo"]({ threadId: "unknown" }), InvalidRequest);
  const expectedCheckout = resolveCheckout({ environmentId: orchestrator.environmentId, path: root, kind: "local" });
  let stopWatch: (() => void) | undefined;
  const watchCtx = {
    connectionId: "test",
    setGitWatch: (_id: string, subscribe?: (notify: (top: string) => void) => () => void) => {
      stopWatch?.();
      stopWatch = subscribe?.(() => {});
    },
  };
  assert.deepEqual(await handlers["git.watchChanges"]({ threadId, workspaceId, enabled: true }, watchCtx), {
    top: root,
    checkoutId: expectedCheckout.checkoutId,
  });
  assert.deepEqual(await handlers["git.watchChanges"]({ threadId, workspaceId, enabled: false }, watchCtx), {
    top: null,
    checkoutId: null,
  });
  // Redirect either the root itself or its parent after Host authorization, then restore
  // it before the RPC sees the result. Moving a parent leaves the root's own ctime intact.
  writeFileSync(join(other, "x"), "foreign content");
  const run = supervisor.run.bind(supervisor);
  let revoked = false;
  const revokeOnRun = t.mock.method(supervisor, "run", async (request: Parameters<typeof run>[0]) => {
    revoked = true;
    return run(request);
  });
  await assert.rejects(
    handlers["git.branchInfo"](
      { threadId },
      {
        connectionId: "test",
        authorize: () => {
          if (revoked) throw new Forbidden("revoked mid-read");
        },
      },
    ),
    Forbidden,
  );
  revokeOnRun.mock.restore();
  for (const [from, to] of [
    [parent, redirect],
    [root, other],
  ] as const) {
    let redirected = false;
    const hook = t.mock.method(supervisor, "run", async (request: Parameters<typeof run>[0]) => {
      if (redirected) return run(request);
      redirected = true;
      renameSync(from, from + "-moved");
      symlinkSync(to, from);
      try {
        return await run(request);
      } finally {
        unlinkSync(from);
        renameSync(from + "-moved", from);
      }
    });
    for (const read of [
      () => handlers["git.changes"]({ threadId }),
      () => handlers["git.status"]({ threadId }),
      () => handlers["git.branchInfo"]({ projectId: "p" }),
      () => handlers["git.branchInfo"]({ threadId }),
      () => handlers["git.fileChange"](query),
      () => handlers["git.fileDiff"](query),
    ]) {
      redirected = false;
      await assert.rejects(read(), /workspace checkout changed/);
      assert.ok(redirected);
      assert.equal(realpathSync(root), root);
    }
    hook.mock.restore();
  }
  const pending = handlers["git.changes"]({ threadId });
  renameSync(root, root + "-moved");
  symlinkSync(other, root);
  await assert.rejects(pending, InvalidRequest);
  assert.equal(supervisor.runningCount, 0);
  await assert.rejects(handlers["git.changes"]({ threadId }), InvalidRequest);
  await assert.rejects(handlers["git.fileChange"](query), InvalidRequest);
  await assert.rejects(handlers["git.fileDiff"](query), InvalidRequest);
  await assert.rejects(
    handlers["git.watchChanges"](
      { threadId, workspaceId, enabled: true },
      { connectionId: "test", setGitWatch: () => assert.fail("redirected watch") },
    ),
    InvalidRequest,
  );
  unlinkSync(root);
  renameSync(other, root);
  for (const read of [
    () => handlers["git.changes"]({ threadId }),
    () => handlers["git.branchInfo"]({ threadId }),
    () => handlers["git.fileDiff"](query),
    () => handlers["git.fileChange"](query),
    () => handlers["files.search"]({ threadId, projectId: null, query: "x", limit: 10 }),
    () => handlers["files.search"]({ threadId: null, projectId: "p", query: "x", limit: 10 }),
  ])
    await assert.rejects(read());
  assert.equal(supervisor.runningCount, 0);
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

test("workspace file RPCs only read the conversation binding, including scratch; reject aliases and root replacement", async (t) => {
  const { run, handlers, db, orchestrator } = setup();
  t.after(() => db.close());
  const path = realpathSync(mkdtempSync(join(scratch, "plain-")));
  run({ type: "project.create", projectId: "p", name: "plain", path });
  run({ type: "thread.create", threadId: "t", projectId: "p", title: "", ...THREAD_DEFAULTS });
  run({ type: "thread.create", threadId: "s", projectId: null, title: "", ...THREAD_DEFAULTS });
  const threadId = "t";
  for (const name of ["files.context", "files.listDir", "files.stat", "files.read"] as const) {
    assert.equal(RpcMethods[name].scope, "read");
    assert.ok(!RpcMethods[name].params.safeParse({ threadId, workspaceId: "other", path: "x" }).success);
  }
  await assert.rejects(handlers["files.context"]({ threadId: "missing" }), InvalidRequest);
  const context = await handlers["files.context"]({ threadId });
  assert.equal(context.workspaceId, orchestrator.readModel.thread(threadId)!.workspaceId);
  assert.equal(context.git, false);
  assert.notEqual((await handlers["files.context"]({ threadId: "s" })).workspaceId, context.workspaceId);
  writeFileSync(join(path, "readme.md"), "你好");
  const query = { threadId, path: "readme.md" };
  const result = await handlers["files.read"](query);
  assert.ok("text" in result && result.text === "你好");
  assert.deepEqual(await handlers["files.read"]({ ...query, ifRevision: result.revision }), { notModified: true });
  assert.deepEqual(await handlers["files.stat"](query), {
    exists: true,
    revision: result.revision,
    size: 6,
    mime: "text/markdown",
    kind: "file",
  });
  assert.deepEqual(await handlers["files.read"]({ ...query, threadId: "s" }), { missing: true });
  assert.deepEqual(await handlers["files.stat"]({ ...query, path: "gone" }), { exists: false });
  const download = {
    purpose: "download" as const,
    live: { threadId, revision: result.revision },
    ref: {
      kind: "workspace_file" as const,
      workspaceId: context.workspaceId,
      environmentId: context.environmentId,
      repoPath: "readme.md",
      name: "readme.md",
      size: 0,
      mime: "application/octet-stream",
    },
  };
  assert.ok(RpcMethods["resources.grantRead"].params.safeParse(download).success);
  assert.ok(!RpcMethods["resources.grantRead"].params.safeParse({ ...download, purpose: "image" }).success);
  assert.equal(orchestrator.resources.content(download).bytes.toString(), "你好");
  assert.throws(() => orchestrator.resources.content({ ...download, live: { ...download.live, threadId: "s" } }));
  writeFileSync(join(path, "readme.md"), "version two");
  assert.throws(() => orchestrator.resources.content(download));
  const moved = path + "-old";
  renameSync(path, moved);
  symlinkSync(moved, path);
  await assert.rejects(handlers["files.listDir"]({ threadId, dir: "" }));
  unlinkSync(path);
  mkdirSync(path);
  writeFileSync(join(path, "readme.md"), "replacement");
  await assert.rejects(handlers["files.read"](query), /unsafe/);
});

test("R2-1 an inaccessible child does not hide readable siblings or grant access to its contents", async (t) => {
  const { run, handlers, db } = setup();
  t.after(() => db.close());
  const path = realpathSync(mkdtempSync(join(scratch, "permissions-")));
  const blocked = join(path, "blocked");
  mkdirSync(blocked);
  writeFileSync(join(blocked, "secret"), "private");
  writeFileSync(join(path, "plain"), "visible");
  chmodSync(blocked, 0o000);
  t.after(() => chmodSync(blocked, 0o700));
  const threadId = "t";
  run({ type: "project.create", projectId: "p", name: "plain", path });
  run({ type: "thread.create", threadId, projectId: "p", title: "", ...THREAD_DEFAULTS });
  const page = await handlers["files.listDir"]({ threadId, dir: "", limit: 1 });
  assert.deepEqual(
    page.entries.map((entry) => entry.name),
    ["plain"],
  );
  assert.equal(page.cursor, null);
  await assert.rejects(handlers["files.listDir"]({ threadId, dir: "blocked" }), Forbidden);
  await assert.rejects(handlers["files.read"]({ threadId, path: "blocked/secret" }), Forbidden);
});

test("R1-1 and R1-3 managed resource storage and nested checkouts stay outside file browsing", async (t) => {
  const root = realpathSync(mkdtempSync(join(scratch, "boundaries-")));
  const db = openDatabase(":memory:");
  t.after(() => db.close());
  const orchestrator = new Orchestrator(db, { scratchRoot: scratch, resourcesRoot: join(root, "resources") });
  const providers = new ProviderRegistry([], { log: () => {}, quotaIntervalMs: 0 });
  const sessions = new SessionManager({ orchestrator, providers, log: () => {} });
  const files = new FileIndex({ supervisor: new ProcessSupervisor(db, () => {}) });
  const handlers = createRpcHandlers(orchestrator, providers, sessions, { files });
  const threadId = "t";
  orchestrator.dispatch({ commandId: "p", command: { type: "project.create", projectId: "p", name: "p", path: root } });
  orchestrator.dispatch({
    commandId: "t",
    command: { type: "thread.create", threadId, projectId: "p", title: "", ...THREAD_DEFAULTS },
  });
  const context = await handlers["files.context"]({ threadId });
  for (const dir of ["resources", "nested"]) {
    mkdirSync(join(root, dir), { recursive: true });

    const path = dir + "/private.txt";
    writeFileSync(join(root, path), "private");
    const before = new WorkspaceFileAccess()
      .bind(orchestrator.readModel.requireWorkspace(context.workspaceId))
      .stat(path);
    assert.ok(before.exists);
    const raw = before.revision;
    if (dir === "nested") mkdirSync(join(root, dir, ".git"));
    const query = { threadId, path };
    await assert.rejects(handlers["files.listDir"]({ threadId, dir }));
    await assert.rejects(handlers["files.stat"]({ threadId, path: dir }));
    await assert.rejects(handlers["files.stat"](query));
    await assert.rejects(handlers["files.read"](query));
    assert.throws(() =>
      orchestrator.resources.content({
        purpose: "download",
        live: { threadId, revision: raw },
        ref: {
          kind: "workspace_file",
          workspaceId: context.workspaceId,
          environmentId: context.environmentId,
          repoPath: path,
          name: "private.txt",
          size: 0,
          mime: "application/octet-stream",
        },
      }),
    );
  }
  assert.deepEqual((await handlers["files.listDir"]({ threadId, dir: "" })).entries, []);
  const search = files.search.bind(files);
  let searchCalls = 0;
  t.mock.method(files, "search", async (...args: Parameters<typeof search>) => {
    searchCalls++;
    mkdirSync(root + "-sibling-" + searchCalls);
    return search(...args);
  });
  assert.deepEqual(
    (await handlers["files.search"]({ threadId, projectId: null, query: "private", limit: 10 })).paths,
    [],
  );
  assert.equal(searchCalls, 1, "unrelated sibling churn must not cause extra search retries");
});

test("files.search refreshes top-level changes without fresh, ignores sibling churn, rejects real moves without reusing cache, and rechecks auth", async (t) => {
  const db = openDatabase(":memory:");
  const supervisor = new ProcessSupervisor(db, () => {});
  t.after(async () => {
    await supervisor.stopAll();
    db.close();
  });
  const orchestrator = new Orchestrator(db, { scratchRoot: scratch });
  const providers = new ProviderRegistry([], { log: () => {}, quotaIntervalMs: 0 });
  const sessions = new SessionManager({ orchestrator, providers, log: () => {} });
  const files = new FileIndex({ supervisor });
  const handlers = createRpcHandlers(orchestrator, providers, sessions, { files });

  const parent = realpathSync(mkdtempSync(join(scratch, "search-parent-")));
  const decoyParent = realpathSync(mkdtempSync(join(scratch, "search-decoy-")));
  const root = join(parent, "repo");
  const decoyRoot = join(decoyParent, "repo");
  mkdirSync(root);
  mkdirSync(decoyRoot);
  writeFileSync(join(root, "one.txt"), "one");
  writeFileSync(join(decoyRoot, "foreign.txt"), "foreign");

  const threadId = "t-search";
  orchestrator.dispatch({ commandId: "p", command: { type: "project.create", projectId: "p", name: "p", path: root } });
  orchestrator.dispatch({
    commandId: "t",
    command: { type: "thread.create", threadId, projectId: "p", title: "", ...THREAD_DEFAULTS },
  });
  const search = (fresh = false, ctx?: Parameters<(typeof handlers)["files.search"]>[1]) =>
    handlers["files.search"]({ threadId, projectId: null, query: "", limit: 10, fresh }, ctx);

  const run = supervisor.run.bind(supervisor);
  let gitSpawns = 0;
  let swapTarget: readonly [string, string] | null = null;
  let swapped = false;
  let createInsideDuringRead = false;
  let restoredGate: ReturnType<typeof deferred> | null = null;
  let releaseGate: ReturnType<typeof deferred> | null = null;
  t.mock.method(supervisor, "run", async (spec: Parameters<typeof run>[0]) => {
    gitSpawns++;
    if (createInsideDuringRead) {
      createInsideDuringRead = false;
      writeFileSync(join(root, "mid.txt"), "mid");
    }
    if (swapTarget && !swapped) {
      swapped = true;
      const [from, to] = swapTarget;
      renameSync(from, from + "-moved");
      symlinkSync(to, from);
      let output: Awaited<ReturnType<typeof run>>;
      try {
        output = await run(spec);
      } finally {
        unlinkSync(from);
        renameSync(from + "-moved", from);
      }
      restoredGate?.resolve();
      await releaseGate?.promise;
      return output;
    }
    if (!swapTarget && releaseGate && !spec.args?.includes("--deleted")) {
      restoredGate?.resolve();
      await releaseGate.promise;
    }
    return run(spec);
  });

  // 1. Non-git root: top-level create/rename refreshes immediately without fresh:true; sibling churn keeps cache warm.
  assert.deepEqual((await search()).paths, ["one.txt"]);
  const spawnsAfterCold = gitSpawns;
  mkdirSync(join(parent, "unrelated-sibling"));
  assert.deepEqual((await search()).paths, ["one.txt"]);
  assert.equal(gitSpawns, spawnsAfterCold, "unrelated sibling churn must not invalidate FileIndex cache");

  writeFileSync(join(root, "two.txt"), "two");
  assert.deepEqual((await search()).paths, ["one.txt", "two.txt"]);
  renameSync(join(root, "one.txt"), join(root, "renamed.txt"));
  assert.deepEqual((await search()).paths, ["renamed.txt", "two.txt"]);

  // Creating a top-level file during a search is not treated as a workspace switch.
  createInsideDuringRead = true;
  assert.ok((await search(true)).paths.includes("two.txt"));
  assert.ok((await search()).paths.includes("mid.txt"));

  // 2. Real git repo: healthy concurrent searches coalesce onto one scan.
  execFileSync("git", ["init", "-q"], { cwd: root });
  execFileSync("git", ["init", "-q"], { cwd: decoyRoot });
  files.invalidate(root);
  restoredGate = deferred();
  releaseGate = deferred();
  const spawnsBeforeCoalesce = gitSpawns;
  const okA = search();
  await restoredGate.promise;
  const okB = search();
  await setImmediate();
  assert.equal(gitSpawns - spawnsBeforeCoalesce, 2, "concurrent searches share a single git ls-files pair");
  releaseGate.resolve();
  assert.deepEqual((await okA).paths.toSorted(), ["mid.txt", "renamed.txt", "two.txt"]);
  assert.deepEqual((await okB).paths.toSorted(), ["mid.txt", "renamed.txt", "two.txt"]);
  restoredGate = null;
  releaseGate = null;

  // 3. Ancestor move-and-restore rejects A and coalesced B (started after restore), and C recovers.
  files.invalidate(root);
  swapTarget = [parent, decoyParent];
  swapped = false;
  restoredGate = deferred();
  releaseGate = deferred();
  const a = search();
  await restoredGate.promise;
  const spawnsBeforeB = gitSpawns;
  const b = search(false);
  await setImmediate();
  assert.equal(gitSpawns, spawnsBeforeB, "concurrent B must coalesce onto A's pending FileIndex listing");
  releaseGate.resolve();
  await assert.rejects(a, /workspace checkout changed during file search/);
  await assert.rejects(b, /workspace checkout changed during file search/);
  swapTarget = null;
  restoredGate = null;
  releaseGate = null;
  assert.deepEqual((await search()).paths.toSorted(), ["mid.txt", "renamed.txt", "two.txt"]);

  // Root move-and-restore also rejects and never reuses the discarded listing.
  files.invalidate(root);
  swapTarget = [root, decoyRoot];
  swapped = false;
  await assert.rejects(search(), /workspace checkout changed during file search/);
  assert.equal(swapped, true);
  swapTarget = null;
  assert.deepEqual((await search()).paths.toSorted(), ["mid.txt", "renamed.txt", "two.txt"]);

  // 4. Post-read authorization recheck still rejects with Forbidden when revoked mid-search.
  let authChecks = 0;
  await assert.rejects(
    search(true, {
      connectionId: "test",
      authorize() {
        authChecks++;
        if (authChecks === 2) throw new Forbidden("revoked");
      },
    }),
    Forbidden,
  );
  assert.equal(authChecks, 2);
});

function modelFor(provider: ProviderId): ModelSelection {
  return {
    ...THREAD_DEFAULTS.model,
    provider,
    model: provider === "antigravity" ? "gemini-4-neon" : "gpt-6.2-sol",
  };
}

function createProviderTestRig(disabledProviders: readonly ProviderId[] = []) {
  const db = openDatabase(":memory:");
  const orchestrator = new Orchestrator(db, { scratchRoot: scratch });
  const adapters = (["codex", "antigravity"] as const).map(
    (provider) => new FakeAdapter({ provider, displayName: provider }),
  );
  const gates = new Map<ProviderId, { entered: () => void; release: Promise<void> }>();
  const updater = {
    check: async () => ({
      latestVersion: "9.9.9",
      hasUpdate: false,
      canUpdate: true,
      installKind: "npm-prefix" as const,
      reason: null,
      checkedAt: 1,
      error: null,
    }),
    runUpdate: async (provider: ProviderId, tx: import("../runtimes/contract.ts").RuntimeTransaction) => {
      await tx.drain();
      const gate = gates.get(provider);
      gate?.entered();
      await gate?.release;
    },
  };
  const providers = new ProviderRegistry(adapters, {
    log: () => {},
    quotaIntervalMs: 0,
    disabledProviders,
    updater,
  });
  const sessions = new SessionManager({ orchestrator, providers, log: () => {} });
  const handlers = createRpcHandlers(orchestrator, providers, sessions);
  let seq = 0;
  const run = (command: Command) => orchestrator.dispatch({ commandId: `c-${++seq}`, command });

  async function startUpdating(provider: ProviderId): Promise<() => Promise<void>> {
    await providers.refresh(provider);
    let entered!: () => void;
    const enteredPromise = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let release!: () => void;
    const releasePromise = new Promise<void>((resolve) => {
      release = resolve;
    });
    gates.set(provider, { entered, release: releasePromise });
    const updating = providers.updateProvider(provider, {
      activeTurns: () => 0,
      closeIdleSessions: async () => {},
    });
    await enteredPromise;
    return async () => {
      release();
      await updating;
      gates.delete(provider);
    };
  }

  return { db, orchestrator, providers, sessions, handlers, run, startUpdating };
}

function setupMixedPausedQueue(
  headProvider: ProviderId,
  targetProvider: ProviderId,
  disabledProviders: readonly ProviderId[] = [],
) {
  const rig = createProviderTestRig(disabledProviders);
  const threadId = "t-mixed";
  rig.run({
    type: "thread.create",
    threadId,
    projectId: null,
    title: "",
    ...THREAD_DEFAULTS,
    model: modelFor(headProvider),
  });
  rig.run({ type: "thread.sendMessage", threadId, messageId: "A", text: "A" });
  const turnId = rig.orchestrator.readModel.activeTurn(threadId)!.id;
  rig.run({ type: "turn.markStarted", threadId, turnId, nativeTurnId: "nA", conversation: "conv" });
  rig.run({ type: "thread.sendMessage", threadId, messageId: "B", text: "B" });
  rig.run({
    type: "thread.sendMessage",
    threadId,
    messageId: "D",
    text: "D",
    modelOverride: modelFor(targetProvider),
  });
  rig.run({ type: "queue.sendNow", threadId, messageId: "B" });
  rig.run({ type: "turn.interrupt", threadId, turnId });
  rig.run({ type: "queue.markSteerFailed", threadId, messageId: "B" });
  rig.run({ type: "turn.markCompleted", threadId, turnId, status: "interrupted", error: null, usage: null });
  return { ...rig, threadId };
}

test("queue.resume checks availability of the actually scheduled entry across mixed providers", async () => {
  const pairs: ReadonlyArray<readonly [ProviderId, ProviderId]> = [
    ["codex", "antigravity"],
    ["antigravity", "codex"],
  ];

  for (const [headProvider, targetProvider] of pairs) {
    // 1. Only head provider disabled -> resuming target entry D succeeds, B stays paused.
    {
      const rig = setupMixedPausedQueue(headProvider, targetProvider, [headProvider]);
      try {
        await rig.handlers["orchestration.dispatch"]({
          commandId: `resume-head-disabled-${headProvider}`,
          command: { type: "queue.resume", threadId: rig.threadId, entryIds: ["D"] },
        });
        const active = rig.orchestrator.readModel.activeTurn(rig.threadId);
        assert.equal(active?.status, "pending");
        assert.equal(active?.model.provider, targetProvider);
        assert.deepEqual(
          rig.orchestrator.readModel.queue(rig.threadId).map((e) => [e.id, e.pauseReason]),
          [["B", "stopped"]],
        );
      } finally {
        await rig.providers.stop();
        rig.db.close();
      }
    }

    // 2. Only target provider disabled -> rejected before commit with 0 events; retry after re-enabling starts D.
    {
      const rig = setupMixedPausedQueue(headProvider, targetProvider, [targetProvider]);
      try {
        const seqBefore = rig.orchestrator.events.headSequence();
        await assert.rejects(
          rig.handlers["orchestration.dispatch"]({
            commandId: `resume-target-disabled-${targetProvider}`,
            command: { type: "queue.resume", threadId: rig.threadId, entryIds: ["D"] },
          }),
          (error: unknown) => error instanceof InvalidRequest && error.reason === "provider_disabled",
        );
        assert.equal(rig.orchestrator.events.headSequence(), seqBefore, "rejected resume commits 0 events");
        assert.equal(rig.orchestrator.readModel.activeTurn(rig.threadId), undefined);
        assert.deepEqual(
          rig.orchestrator.readModel.queue(rig.threadId).map((e) => [e.id, e.pauseReason]),
          [
            ["B", "stopped"],
            ["D", "stopped"],
          ],
        );

        await rig.providers.setDisabledProviders([]);
        await rig.handlers["orchestration.dispatch"]({
          commandId: `resume-target-disabled-${targetProvider}`,
          command: { type: "queue.resume", threadId: rig.threadId, entryIds: ["D"] },
        });
        const active = rig.orchestrator.readModel.activeTurn(rig.threadId);
        assert.equal(active?.status, "pending");
        assert.equal(active?.model.provider, targetProvider);
        assert.deepEqual(
          rig.orchestrator.readModel.queue(rig.threadId).map((e) => [e.id, e.pauseReason]),
          [["B", "stopped"]],
        );
      } finally {
        await rig.providers.stop();
        rig.db.close();
      }
    }

    // 3. Only target provider updating -> rejected before commit with 0 events; retry after update finishes starts D.
    {
      const rig = setupMixedPausedQueue(headProvider, targetProvider);
      let finishUpdating: (() => Promise<void>) | undefined;
      try {
        finishUpdating = await rig.startUpdating(targetProvider);
        assert.equal(rig.providers.isUpdating(targetProvider), true);
        const seqBefore = rig.orchestrator.events.headSequence();
        await assert.rejects(
          rig.handlers["orchestration.dispatch"]({
            commandId: `resume-target-updating-${targetProvider}`,
            command: { type: "queue.resume", threadId: rig.threadId, entryIds: ["D"] },
          }),
          (error: unknown) => error instanceof InvalidRequest && error.reason === "provider_updating",
        );
        assert.equal(rig.orchestrator.events.headSequence(), seqBefore, "updating rejection commits 0 events");
        assert.equal(rig.orchestrator.readModel.activeTurn(rig.threadId), undefined);
        assert.deepEqual(
          rig.orchestrator.readModel.queue(rig.threadId).map((e) => [e.id, e.pauseReason]),
          [
            ["B", "stopped"],
            ["D", "stopped"],
          ],
        );

        await finishUpdating();
        finishUpdating = undefined;
        assert.equal(rig.providers.isUpdating(targetProvider), false);

        await rig.handlers["orchestration.dispatch"]({
          commandId: `resume-target-updating-${targetProvider}`,
          command: { type: "queue.resume", threadId: rig.threadId, entryIds: ["D"] },
        });
        const active = rig.orchestrator.readModel.activeTurn(rig.threadId);
        assert.equal(active?.status, "pending");
        assert.equal(active?.model.provider, targetProvider);
        assert.deepEqual(
          rig.orchestrator.readModel.queue(rig.threadId).map((e) => [e.id, e.pauseReason]),
          [["B", "stopped"]],
        );
      } finally {
        if (finishUpdating) await finishUpdating();
        await rig.providers.stop();
        rig.db.close();
      }
    }

    // 4. Both providers enabled -> only D starts, B remains paused.
    {
      const rig = setupMixedPausedQueue(headProvider, targetProvider);
      try {
        await rig.handlers["orchestration.dispatch"]({
          commandId: `resume-both-enabled-${headProvider}`,
          command: { type: "queue.resume", threadId: rig.threadId, entryIds: ["D"] },
        });
        const active = rig.orchestrator.readModel.activeTurn(rig.threadId);
        assert.equal(active?.status, "pending");
        assert.equal(active?.model.provider, targetProvider);
        assert.deepEqual(
          rig.orchestrator.readModel.queue(rig.threadId).map((e) => [e.id, e.pauseReason]),
          [["B", "stopped"]],
        );
      } finally {
        await rig.providers.stop();
        rig.db.close();
      }
    }

    // 5. Multi-entry resume (`entryIds: ["D", "B"]`) follows queue order (main-model B first, not entryIds order).
    {
      const rig = setupMixedPausedQueue(headProvider, targetProvider, [headProvider]);
      try {
        const seqBefore = rig.orchestrator.events.headSequence();
        await assert.rejects(
          rig.handlers["orchestration.dispatch"]({
            commandId: `resume-multi-head-disabled-${headProvider}`,
            command: { type: "queue.resume", threadId: rig.threadId, entryIds: ["D", "B"] },
          }),
          (error: unknown) => error instanceof InvalidRequest && error.reason === "provider_disabled",
        );
        assert.equal(
          rig.orchestrator.events.headSequence(),
          seqBefore,
          "no event committed when main-model head B is disabled",
        );
        assert.equal(rig.orchestrator.readModel.activeTurn(rig.threadId), undefined);
        assert.deepEqual(
          rig.orchestrator.readModel.queue(rig.threadId).map((e) => [e.id, e.pauseReason]),
          [
            ["B", "stopped"],
            ["D", "stopped"],
          ],
        );
      } finally {
        await rig.providers.stop();
        rig.db.close();
      }
    }
    {
      const rig = setupMixedPausedQueue(headProvider, targetProvider, [targetProvider]);
      try {
        await rig.handlers["orchestration.dispatch"]({
          commandId: `resume-multi-head-enabled-${headProvider}`,
          command: { type: "queue.resume", threadId: rig.threadId, entryIds: ["D", "B"] },
        });
        const active = rig.orchestrator.readModel.activeTurn(rig.threadId);
        assert.equal(active?.status, "pending");
        assert.equal(active?.model.provider, headProvider);
        assert.deepEqual(
          rig.orchestrator.readModel.queue(rig.threadId).map((e) => [e.id, e.pauseReason]),
          [["D", null]],
        );
      } finally {
        await rig.providers.stop();
        rig.db.close();
      }
    }
  }
});

test("queue.resume does not falsely reject disabled providers when queue is empty", async () => {
  const rig = createProviderTestRig(["codex"]);
  try {
    rig.run({
      type: "thread.create",
      threadId: "t-empty",
      projectId: null,
      title: "",
      ...THREAD_DEFAULTS,
      model: modelFor("codex"),
    });
    await rig.handlers["orchestration.dispatch"]({
      commandId: "resume-empty",
      command: { type: "queue.resume", threadId: "t-empty" },
    });
    assert.equal(rig.orchestrator.readModel.activeTurn("t-empty"), undefined);
  } finally {
    await rig.providers.stop();
    rig.db.close();
  }
});

test("queue.resume does not falsely reject disabled providers when entryIds misses all paused entries", async () => {
  const rig = setupMixedPausedQueue("codex", "antigravity", ["codex"]);
  try {
    await rig.handlers["orchestration.dispatch"]({
      commandId: "resume-miss",
      command: { type: "queue.resume", threadId: rig.threadId, entryIds: ["missing"] },
    });
    assert.equal(rig.orchestrator.readModel.activeTurn(rig.threadId), undefined);
    assert.deepEqual(
      rig.orchestrator.readModel.queue(rig.threadId).map((e) => [e.id, e.pauseReason]),
      [
        ["B", "stopped"],
        ["D", "stopped"],
      ],
    );
  } finally {
    await rig.providers.stop();
    rig.db.close();
  }
});

test("queue.resume does not falsely reject disabled providers when only unpaused entry is a staleWake", async () => {
  const rig = createProviderTestRig(["codex"]);
  try {
    rig.run({
      type: "thread.create",
      threadId: "t-stale",
      projectId: null,
      title: "",
      ...THREAD_DEFAULTS,
      model: modelFor("codex"),
    });
    rig.run({
      type: "task.delegate",
      threadId: "t-stale",
      taskId: "task-1",
      childThreadId: "child-1",
      title: "sub",
      task: "do work",
      summary: null,
      contextMode: "task_only",
      target: modelFor("codex"),
      permissionMode: "ask",
      projectId: null,
      needsApproval: false,
    });
    // Parent starts a turn so child completion queues a wake-up instead of starting it immediately.
    rig.run({ type: "thread.sendMessage", threadId: "t-stale", messageId: "A", text: "A" });
    const parentTurnId = rig.orchestrator.readModel.activeTurn("t-stale")!.id;
    const childTurnId = rig.orchestrator.readModel.activeTurn("child-1")!.id;
    rig.run({
      type: "turn.markCompleted",
      threadId: "child-1",
      turnId: childTurnId,
      status: "completed",
      error: null,
      usage: null,
    });
    assert.equal(rig.orchestrator.readModel.queue("t-stale").length, 1);
    // Interrupt parent without cancelling tasks so the wake-up pauses as "stopped".
    rig.run({ type: "turn.interrupt", threadId: "t-stale", turnId: parentTurnId, withTasks: false });
    // Bump task generation via follow-up so the paused gen-1 wake-up becomes stale.
    rig.run({ type: "task.followup", taskId: "task-1", messageId: "f-1", message: "more work" });
    rig.run({
      type: "turn.markCompleted",
      threadId: "t-stale",
      turnId: parentTurnId,
      status: "interrupted",
      error: null,
      usage: null,
    });
    assert.equal(rig.orchestrator.readModel.activeTurn("t-stale"), undefined);
    assert.equal(rig.orchestrator.readModel.queue("t-stale")[0]?.origin, "system");
    assert.notEqual(rig.orchestrator.readModel.queue("t-stale")[0]?.pausedAt, null);

    await rig.handlers["orchestration.dispatch"]({
      commandId: "resume-stale-wake",
      command: { type: "queue.resume", threadId: "t-stale" },
    });
    assert.equal(rig.orchestrator.readModel.activeTurn("t-stale"), undefined);
    assert.deepEqual(rig.orchestrator.readModel.queue("t-stale"), []);
  } finally {
    await rig.providers.stop();
    rig.db.close();
  }
});

test("queue.resume does not falsely reject disabled providers when unpaused entry is skipped for permission mismatch", async () => {
  const rig = createProviderTestRig(["codex"]);
  try {
    rig.run({
      type: "thread.create",
      threadId: "t-perm-skip",
      projectId: null,
      title: "",
      ...THREAD_DEFAULTS,
      model: modelFor("codex"),
      permissionMode: "plan",
    });
    rig.run({
      type: "thread.sendMessage",
      threadId: "t-perm-skip",
      messageId: "A",
      text: "A",
      expectedPermissionMode: "plan",
    });
    const turnId = rig.orchestrator.readModel.activeTurn("t-perm-skip")!.id;
    rig.run({
      type: "thread.sendMessage",
      threadId: "t-perm-skip",
      messageId: "B",
      text: "B",
      expectedPermissionMode: "plan",
    });
    rig.run({ type: "thread.setPermissionMode", threadId: "t-perm-skip", permissionMode: "full" });
    rig.run({
      type: "turn.markCompleted",
      threadId: "t-perm-skip",
      turnId,
      status: "completed",
      error: null,
      usage: null,
    });
    // Simulate an unpaused entry still carrying the prior permission mode (e.g. legacy queue.resumed).
    projectHostEvent(rig.db, {
      sequence: 99999,
      eventId: "legacy-resume-perm-skip",
      occurredAt: Date.now(),
      commandId: null,
      type: "queue.resumed",
      payload: { threadId: "t-perm-skip", entryIds: ["B"] },
    });
    assert.equal(rig.orchestrator.readModel.queueEntry("B")?.pausedAt, null);
    assert.equal(rig.orchestrator.readModel.queueEntry("B")?.expectedPermissionMode, "plan");

    await rig.handlers["orchestration.dispatch"]({
      commandId: "resume-perm-skip",
      command: { type: "queue.resume", threadId: "t-perm-skip", entryIds: [] },
    });
    assert.equal(rig.orchestrator.readModel.activeTurn("t-perm-skip"), undefined);
    assert.equal(rig.orchestrator.readModel.queueEntry("B")?.pauseReason, "permission_changed");
  } finally {
    await rig.providers.stop();
    rig.db.close();
  }
});

test("queue.resume does not falsely reject disabled providers while thread has an active turn", async () => {
  const rig = createProviderTestRig(["antigravity"]);
  try {
    rig.run({
      type: "thread.create",
      threadId: "t-active",
      projectId: null,
      title: "",
      ...THREAD_DEFAULTS,
      model: modelFor("codex"),
    });
    rig.run({ type: "thread.sendMessage", threadId: "t-active", messageId: "A", text: "A" });
    const turnId = rig.orchestrator.readModel.activeTurn("t-active")!.id;
    rig.run({
      type: "thread.sendMessage",
      threadId: "t-active",
      messageId: "D",
      text: "D",
      modelOverride: modelFor("antigravity"),
    });
    rig.run({ type: "turn.interrupt", threadId: "t-active", turnId });
    assert.equal(rig.orchestrator.readModel.activeTurn("t-active")?.id, turnId);
    assert.equal(rig.orchestrator.readModel.queueEntry("D")?.pauseReason, "stopped");

    await rig.handlers["orchestration.dispatch"]({
      commandId: "resume-while-active",
      command: { type: "queue.resume", threadId: "t-active", entryIds: ["D"] },
    });
    assert.equal(rig.orchestrator.readModel.activeTurn("t-active")?.id, turnId);
    assert.equal(rig.orchestrator.readModel.queueEntry("D")?.pausedAt, null);
  } finally {
    await rig.providers.stop();
    rig.db.close();
  }
});

test("queue.resume does not falsely reject disabled providers while thread has an in-flight steering entry", async () => {
  const rig = createProviderTestRig(["antigravity"]);
  try {
    rig.run({
      type: "thread.create",
      threadId: "t-steering",
      projectId: null,
      title: "",
      ...THREAD_DEFAULTS,
      model: modelFor("codex"),
    });
    rig.run({ type: "thread.sendMessage", threadId: "t-steering", messageId: "A", text: "A" });
    const turnId = rig.orchestrator.readModel.activeTurn("t-steering")!.id;
    rig.run({ type: "turn.markStarted", threadId: "t-steering", turnId, nativeTurnId: "nA", conversation: "conv" });
    rig.run({ type: "thread.sendMessage", threadId: "t-steering", messageId: "B", text: "B" });
    rig.run({
      type: "thread.sendMessage",
      threadId: "t-steering",
      messageId: "D",
      text: "D",
      modelOverride: modelFor("antigravity"),
    });
    rig.run({ type: "queue.sendNow", threadId: "t-steering", messageId: "B" });
    rig.run({ type: "turn.interrupt", threadId: "t-steering", turnId });
    rig.run({
      type: "turn.markCompleted",
      threadId: "t-steering",
      turnId,
      status: "interrupted",
      error: null,
      usage: null,
    });
    assert.equal(rig.orchestrator.readModel.activeTurn("t-steering"), undefined);
    assert.equal(rig.orchestrator.readModel.queueEntry("B")?.steering, true);
    assert.equal(rig.orchestrator.readModel.queueEntry("D")?.pauseReason, "stopped");

    await rig.handlers["orchestration.dispatch"]({
      commandId: "resume-while-steering",
      command: { type: "queue.resume", threadId: "t-steering", entryIds: ["D"] },
    });
    assert.equal(rig.orchestrator.readModel.activeTurn("t-steering"), undefined);
    assert.equal(rig.orchestrator.readModel.queueEntry("D")?.pausedAt, null);
  } finally {
    await rig.providers.stop();
    rig.db.close();
  }
});

test("F-01 permission and scope rejections in queue.resume are not masked by disabled providers", async () => {
  const rig = createProviderTestRig(["codex", "antigravity"]);
  try {
    const threadId = "t-f01-mask";
    rig.run({
      type: "thread.create",
      threadId,
      projectId: null,
      title: "",
      ...THREAD_DEFAULTS,
      model: modelFor("codex"),
      permissionMode: "plan",
    });
    rig.run({
      type: "thread.sendMessage",
      threadId,
      messageId: "A",
      text: "A",
      expectedPermissionMode: "plan",
    });
    const turnId = rig.orchestrator.readModel.activeTurn(threadId)!.id;
    rig.run({
      type: "thread.sendMessage",
      threadId,
      messageId: "D",
      text: "D",
      modelOverride: modelFor("antigravity"),
      expectedPermissionMode: "plan",
    });
    rig.run({ type: "thread.setPermissionMode", threadId, permissionMode: "full" });
    rig.run({
      type: "turn.markCompleted",
      threadId,
      turnId,
      status: "completed",
      error: null,
      usage: null,
    });

    const seqBefore = rig.orchestrator.events.headSequence();
    const cases: ReadonlyArray<{ id: string; command: Extract<Command, { type: "queue.resume" }> }> = [
      {
        id: "f01-missing-entryIds",
        command: { type: "queue.resume", threadId, expectedPermissionMode: "full" },
      },
      {
        id: "f01-mismatched-mode",
        command: { type: "queue.resume", threadId, entryIds: ["D"], expectedPermissionMode: "plan" },
      },
      {
        id: "f01-missing-mode",
        command: { type: "queue.resume", threadId, entryIds: ["D"] },
      },
    ];

    for (const c of cases) {
      await assert.rejects(
        rig.handlers["orchestration.dispatch"]({ commandId: c.id, command: c.command }),
        (error: unknown) => error instanceof CommandRejected && error.code === "permission_mode_changed",
      );
    }
    assert.equal(rig.orchestrator.events.headSequence(), seqBefore, "F-01 rejections commit 0 events");
    assert.equal(rig.orchestrator.readModel.activeTurn(threadId), undefined);
    assert.equal(rig.orchestrator.readModel.queueEntry("D")?.pauseReason, "permission_changed");
  } finally {
    await rig.providers.stop();
    rig.db.close();
  }
});

test("providers.workspaceCommands exposes unsupportedReason and optional workspaceTrust without failing on trust probe errors", async (t) => {
  let trustState: "trusted" | "untrusted" = "untrusted";
  let trustThrows = false;
  const trustedProvider = new FakeAdapter({
    provider: "grok",
    displayName: "Grok Build",
    skillDiscovery: {
      provider: "grok",
      async discover() {
        return {
          skills: [
            {
              name: "review",
              description: "Review",
              argumentHint: null,
              kind: "skill",
              source: "user",
              identity: `file:${"d".repeat(32)}`,
              handle: null,
            },
          ],
          error: null,
        };
      },
    },
    workspaceTrust: {
      supported: true,
      async check(cwd) {
        if (trustThrows) throw new Error("inspect unavailable");
        return { state: trustState, targetPath: cwd, canGrant: true };
      },
      async grant(cwd, options) {
        options?.beforeWrite?.(cwd);
        trustState = "trusted";
        return { targetPath: cwd };
      },
    },
  });
  const unsupportedSkills = new FakeAdapter({
    provider: "no-skills",
    displayName: "No Skills",
    skills: { supported: false, reason: "Provider has no skill catalog" },
    workspaceTrust: { supported: false },
  });

  const h = setup([trustedProvider, unsupportedSkills]);
  t.after(async () => {
    await h.providers.stop();
    h.db.close();
  });
  await Promise.all([h.providers.refresh("grok"), h.providers.refresh("no-skills")]);
  const repo = realpathSync(mkdtempSync(join(scratch, "ws-cmd-trust-")));
  h.run({ type: "project.create", projectId: "p1", name: "p1", path: repo });
  h.run({ type: "thread.create", threadId: "t-scratch", projectId: null, title: "", ...THREAD_DEFAULTS });

  const unsupported = await h.handlers["providers.workspaceCommands"]({ provider: "no-skills", projectId: "p1" });
  assert.deepEqual(unsupported.commands, []);
  assert.equal(unsupported.error, null);
  assert.equal(unsupported.unsupportedReason, "Provider has no skill catalog");

  const untrusted = await h.handlers["providers.workspaceCommands"]({ provider: "grok", projectId: "p1" });
  assert.equal(untrusted.commands[0]?.name, "review");
  assert.equal(untrusted.workspaceTrust, "untrusted");

  const scratchRes = await h.handlers["providers.workspaceCommands"]({ provider: "grok", threadId: "t-scratch" });
  assert.equal(scratchRes.workspaceTrust, undefined);

  trustThrows = true;
  const resilient = await h.handlers["providers.workspaceCommands"]({
    provider: "grok",
    projectId: "p1",
    fresh: true,
  });
  assert.equal(resilient.commands[0]?.name, "review");
  assert.equal(resilient.workspaceTrust, undefined);
});

test("providers.workspaceTrust and providers.trustWorkspace enforce bound workspaces, local desktop auth, and safe session reload", async (t) => {
  const sampleToken = "a".repeat(64);
  for (const invalid of [
    {},
    { provider: "grok", cwd: "/tmp" },
    { provider: "grok", threadId: "t", projectId: "p" },
    { provider: "grok", projectId: null },
  ]) {
    assert.equal(RpcMethods["providers.workspaceTrust"].params.safeParse(invalid).success, false);
    assert.equal(
      RpcMethods["providers.trustWorkspace"].params.safeParse({ ...invalid, confirmationToken: sampleToken }).success,
      false,
    );
  }
  assert.equal(
    RpcMethods["providers.trustWorkspace"].params.safeParse({ provider: "grok", projectId: "p" }).success,
    false,
  );
  assert.equal(
    RpcMethods["providers.trustWorkspace"].params.safeParse({
      provider: "grok",
      projectId: "p",
      confirmationToken: "not-a-sha256",
    }).success,
    false,
  );

  let trusted = false;
  let discoveryCalls = 0;
  const grantedPaths: string[] = [];
  const grok = new FakeAdapter({
    provider: "grok",
    displayName: "Grok Build",
    skillDiscovery: {
      provider: "grok",
      async discover() {
        discoveryCalls++;
        return {
          skills: [
            {
              name: trusted ? "project-skill" : "user-skill",
              description: "",
              argumentHint: null,
              kind: "skill",
              source: trusted ? "project" : "user",
              identity: `file:${"e".repeat(32)}`,
              handle: null,
            },
          ],
          error: null,
        };
      },
    },
    workspaceTrust: {
      supported: true,
      async check(cwd) {
        return { state: trusted ? "trusted" : "untrusted", targetPath: cwd, canGrant: true };
      },
      async grant(cwd, options) {
        options?.beforeWrite?.(cwd);
        grantedPaths.push(cwd);
        trusted = true;
        return { targetPath: cwd };
      },
    },
  });
  const agy = new FakeAdapter({
    provider: "antigravity",
    displayName: "Antigravity",
    workspaceTrust: { supported: false },
  });

  const db = openDatabase(":memory:");
  const orchestrator = new Orchestrator(db, { scratchRoot: scratch });
  const providers = new ProviderRegistry([grok, agy], { log: () => {}, quotaIntervalMs: 0 });
  const sessions = new SessionManager({ orchestrator, providers, log: () => {} });
  const auth = new LocalAuth("test-secret", Date.now, db);
  const handlers = createRpcHandlers(orchestrator, providers, sessions, { auth });
  t.after(async () => {
    await sessions.stop();
    await providers.stop();
    db.close();
  });
  await Promise.all([providers.refresh("grok"), providers.refresh("antigravity")]);
  sessions.start();

  const localSession = auth.createSession();
  const localView = auth.device(localSession.sessionId, localSession.authVersion)!;
  const localCtx = {
    connectionId: "local-1",
    localDesktop: true,
    view: localView,
    authorize: (extra?: readonly ("read" | "write" | "exec" | "approve" | "mount" | "export" | "admin")[]) =>
      auth.authorize(localView, extra ?? ["read", "write"]),
  };

  let n = 0;
  const run = (command: Command) => orchestrator.dispatch({ commandId: `wt-${++n}`, command });
  const repoA = realpathSync(mkdtempSync(join(scratch, "trust-a-")));
  const repoB = realpathSync(mkdtempSync(join(scratch, "trust-b-")));
  const grokModel: ModelSelection = { provider: "grok", model: "grok-4", effort: null, speed: null, ultracode: false };
  run({ type: "project.create", projectId: "pa", name: "pa", path: repoA });
  run({ type: "project.create", projectId: "pb", name: "pb", path: repoB });
  run({
    type: "thread.create",
    threadId: "t-scratch",
    projectId: null,
    title: "",
    ...THREAD_DEFAULTS,
    model: grokModel,
  });
  run({
    type: "thread.create",
    threadId: "t-idle-a",
    projectId: "pa",
    title: "",
    ...THREAD_DEFAULTS,
    model: grokModel,
  });
  run({
    type: "thread.create",
    threadId: "t-busy-a",
    projectId: "pa",
    title: "",
    ...THREAD_DEFAULTS,
    model: grokModel,
  });
  run({
    type: "thread.create",
    threadId: "t-idle-b",
    projectId: "pb",
    title: "",
    ...THREAD_DEFAULTS,
    model: grokModel,
  });

  // Scratch and unsupported providers report not_applicable with null confirmationToken.
  assert.deepEqual(await handlers["providers.workspaceTrust"]({ provider: "grok", threadId: "t-scratch" }, localCtx), {
    state: "not_applicable",
    canGrant: false,
    targetPath: null,
    confirmationToken: null,
  });
  assert.deepEqual(await handlers["providers.workspaceTrust"]({ provider: "antigravity", projectId: "pa" }, localCtx), {
    state: "not_applicable",
    canGrant: false,
    targetPath: null,
    confirmationToken: null,
  });
  const untrustedCheck = await handlers["providers.workspaceTrust"]({ provider: "grok", projectId: "pa" }, localCtx);
  assert.equal(untrustedCheck.state, "untrusted");
  assert.equal(untrustedCheck.canGrant, true);
  assert.equal(untrustedCheck.targetPath, repoA);
  assert.match(untrustedCheck.confirmationToken ?? "", /^[a-f0-9]{64}$/);
  const confirmationToken = untrustedCheck.confirmationToken!;

  // Remote / non-local callers are forbidden from granting trust.
  await assert.rejects(
    handlers["providers.trustWorkspace"]({ provider: "grok", projectId: "pa", confirmationToken }),
    Forbidden,
  );
  await assert.rejects(
    handlers["providers.trustWorkspace"](
      { provider: "grok", projectId: "pa", confirmationToken },
      { ...localCtx, localDesktop: false },
    ),
    Forbidden,
  );

  // Scratch and unsupported providers are rejected for trustWorkspace.
  await assert.rejects(
    handlers["providers.trustWorkspace"]({ provider: "grok", threadId: "t-scratch", confirmationToken }, localCtx),
    InvalidRequest,
  );
  await assert.rejects(
    handlers["providers.trustWorkspace"]({ provider: "antigravity", projectId: "pa", confirmationToken }, localCtx),
    InvalidRequest,
  );

  // Prime skill cache, open idle sessions in repoA and repoB, and start an active turn in t-busy-a.
  assert.equal(
    (await handlers["providers.workspaceCommands"]({ provider: "grok", projectId: "pa" })).commands[0]?.name,
    "user-skill",
  );
  assert.equal(discoveryCalls, 1);

  run({ type: "thread.sendMessage", threadId: "t-idle-a", messageId: "m-idle-a", text: "hi" });
  run({ type: "thread.sendMessage", threadId: "t-idle-b", messageId: "m-idle-b", text: "hi" });
  run({ type: "thread.sendMessage", threadId: "t-busy-a", messageId: "m-busy-a", text: "working" });
  await sessions.idle();
  const sIdleA = grok.sessions.find((s) => s.input.threadId === "t-idle-a")!;
  const sIdleB = grok.sessions.find((s) => s.input.threadId === "t-idle-b")!;
  const sBusyA = grok.sessions.find((s) => s.input.threadId === "t-busy-a")!;
  sIdleA.reply("done a");
  sIdleB.reply("done b");
  await sessions.idle();
  assert.equal(sIdleA.closed, false);
  assert.equal(sIdleB.closed, false);
  assert.notEqual(sBusyA.turnId, null);

  // Grant trust for repoA: closes idle session in repoA, preserves busy session in repoA and idle session in repoB.
  const grantResult = await handlers["providers.trustWorkspace"](
    { provider: "grok", projectId: "pa", confirmationToken },
    localCtx,
  );
  assert.deepEqual(grantResult, {
    trusted: true,
    reopenedSessions: 1,
    activeSessionPendingReload: true,
  });
  assert.deepEqual(grantedPaths, [repoA]);
  assert.equal(sIdleA.closed, true, "idle session in trusted workspace must close to reload trust");
  assert.equal(sBusyA.closed, false, "running session must never be killed on trust grant");
  assert.equal(sIdleB.closed, false, "unrelated workspace session must remain open");

  // Once trusted, workspaceTrust returns confirmationToken: null.
  assert.deepEqual(await handlers["providers.workspaceTrust"]({ provider: "grok", projectId: "pa" }, localCtx), {
    state: "trusted",
    canGrant: true,
    targetPath: repoA,
    confirmationToken: null,
  });

  // Skill cache was invalidated so next lookup sees newly unlocked project-skill.
  const afterCmds = await handlers["providers.workspaceCommands"]({ provider: "grok", projectId: "pa" });
  assert.equal(afterCmds.commands[0]?.name, "project-skill");
  assert.equal(afterCmds.workspaceTrust, "trusted");
  assert.equal(discoveryCalls, 2);

  // M5: when the busy turn finishes, the stale session closes and an immediate next message runs on a fresh session.
  sBusyA.reply("finished");
  run({ type: "thread.sendMessage", threadId: "t-busy-a", messageId: "m-busy-a-next", text: "after trust" });
  await sessions.idle();
  assert.equal(sBusyA.closed, true, "previously busy session must close after turn completes");
  const busySessions = grok.sessions.filter((s) => s.input.threadId === "t-busy-a");
  assert.equal(busySessions.length, 2);
  const reloadedBusySession = busySessions[1]!;
  assert.notEqual(reloadedBusySession, sBusyA);
  assert.notEqual(reloadedBusySession.turnId, null);
  reloadedBusySession.reply("reloaded ok");
  await sessions.idle();
});

test("providers.trustWorkspace blocks target drift and checkout swap before writing and reloads grantedTargetPath scope", async (t) => {
  const repoRoot = realpathSync(mkdtempSync(join(scratch, "trust-scope-")));
  const subA = join(repoRoot, "sub-a");
  const subB = join(repoRoot, "sub-b");
  mkdirSync(subA);
  mkdirSync(subB);

  let currentTarget = subA;
  let trusted = false;
  let writes = 0;
  let discoveryCalls = 0;
  let grantPause: { entered: ReturnType<typeof deferred>; release: ReturnType<typeof deferred> } | null = null;

  const grok = new FakeAdapter({
    provider: "grok",
    displayName: "Grok Build",
    skillDiscovery: {
      provider: "grok",
      async discover() {
        discoveryCalls++;
        return {
          skills: [
            {
              name: trusted ? "repo-skill" : "user-skill",
              description: "",
              argumentHint: null,
              kind: "skill",
              source: trusted ? "project" : "user",
              identity: `file:${"f".repeat(32)}`,
              handle: null,
            },
          ],
          error: null,
        };
      },
    },
    workspaceTrust: {
      supported: true,
      async check() {
        return { state: trusted ? "trusted" : "untrusted", targetPath: currentTarget, canGrant: true };
      },
      async grant(_cwd, options) {
        if (grantPause) {
          grantPause.entered.resolve();
          await grantPause.release.promise;
        }
        options?.beforeWrite?.(currentTarget);
        writes++;
        trusted = true;
        return { targetPath: currentTarget };
      },
    },
  });

  const db = openDatabase(":memory:");
  const orchestrator = new Orchestrator(db, { scratchRoot: scratch });
  const providers = new ProviderRegistry([grok], { log: () => {}, quotaIntervalMs: 0 });
  const sessions = new SessionManager({ orchestrator, providers, log: () => {} });
  const auth = new LocalAuth("test-secret", Date.now, db);
  const handlers = createRpcHandlers(orchestrator, providers, sessions, { auth });
  t.after(async () => {
    await sessions.stop();
    await providers.stop();
    db.close();
  });
  await providers.refresh("grok");
  sessions.start();

  const localSession = auth.createSession();
  const localView = auth.device(localSession.sessionId, localSession.authVersion)!;
  const localCtx = {
    connectionId: "local-scope-1",
    localDesktop: true,
    view: localView,
    authorize: (extra?: readonly ("read" | "write" | "exec" | "approve" | "mount" | "export" | "admin")[]) =>
      auth.authorize(localView, extra ?? ["read", "write"]),
  };

  let n = 0;
  const run = (command: Command) => orchestrator.dispatch({ commandId: `wts-${++n}`, command });
  const grokModel: ModelSelection = { provider: "grok", model: "grok-4", effort: null, speed: null, ultracode: false };
  run({ type: "project.create", projectId: "p-sub-a", name: "sub-a", path: subA });
  run({ type: "project.create", projectId: "p-sub-b", name: "sub-b", path: subB });
  run({
    type: "thread.create",
    threadId: "t-sub-a",
    projectId: "p-sub-a",
    title: "",
    ...THREAD_DEFAULTS,
    model: grokModel,
  });
  run({
    type: "thread.create",
    threadId: "t-sub-b",
    projectId: "p-sub-b",
    title: "",
    ...THREAD_DEFAULTS,
    model: grokModel,
  });

  // 1. Confirmation target drifts between workspaceTrust preview and trustWorkspace commit -> rejected before write.
  const previewA = await handlers["providers.workspaceTrust"]({ provider: "grok", projectId: "p-sub-a" }, localCtx);
  assert.equal(previewA.targetPath, subA);
  const tokenForSubA = previewA.confirmationToken!;
  currentTarget = repoRoot;
  await assert.rejects(
    handlers["providers.trustWorkspace"](
      { provider: "grok", projectId: "p-sub-a", confirmationToken: tokenForSubA },
      localCtx,
    ),
    (err: unknown) => err instanceof InvalidRequest && /reconfirm/i.test(err.message),
  );
  assert.equal(writes, 0);

  // 2. Workspace checkout swaps on disk during async preparation before beforeWrite -> rejected before write.
  const previewRoot = await handlers["providers.workspaceTrust"]({ provider: "grok", projectId: "p-sub-a" }, localCtx);
  assert.equal(previewRoot.targetPath, repoRoot);
  const tokenForRoot = previewRoot.confirmationToken!;
  const entered = deferred();
  const release = deferred();
  grantPause = { entered, release };
  const swapGrant = handlers["providers.trustWorkspace"](
    { provider: "grok", projectId: "p-sub-a", confirmationToken: tokenForRoot },
    localCtx,
  );
  await entered.promise;
  const movedAside = join(repoRoot, "sub-a-moved");
  renameSync(subA, movedAside);
  mkdirSync(subA);
  release.resolve();
  await assert.rejects(
    swapGrant,
    (err: unknown) => err instanceof InvalidRequest && /workspace (checkout|path) changed/i.test(err.message),
  );
  assert.equal(writes, 0);
  grantPause = null;
  // Restore original directory inode so subsequent project checks use the bound checkout again.
  rmSync(subA, { recursive: true, force: true });
  renameSync(movedAside, subA);

  // 3. Successful grant on repoRoot closes idle sessions and invalidates skills across sibling sub-workspaces.
  const finalPreview = await handlers["providers.workspaceTrust"]({ provider: "grok", projectId: "p-sub-a" }, localCtx);
  assert.equal(
    (await handlers["providers.workspaceCommands"]({ provider: "grok", projectId: "p-sub-b" })).commands[0]?.name,
    "user-skill",
  );
  assert.equal(discoveryCalls, 1);

  run({ type: "thread.sendMessage", threadId: "t-sub-a", messageId: "m-sub-a", text: "hi a" });
  run({ type: "thread.sendMessage", threadId: "t-sub-b", messageId: "m-sub-b", text: "hi b" });
  await sessions.idle();
  const sSubA = grok.sessions.find((s) => s.input.threadId === "t-sub-a")!;
  const sSubB = grok.sessions.find((s) => s.input.threadId === "t-sub-b")!;
  sSubA.reply("ok a");
  sSubB.reply("ok b");
  await sessions.idle();

  const granted = await handlers["providers.trustWorkspace"](
    { provider: "grok", projectId: "p-sub-a", confirmationToken: finalPreview.confirmationToken! },
    localCtx,
  );
  assert.deepEqual(granted, {
    trusted: true,
    reopenedSessions: 2,
    activeSessionPendingReload: false,
  });
  assert.equal(writes, 1);
  assert.equal(sSubA.closed, true);
  assert.equal(sSubB.closed, true, "sibling workspace under grantedTargetPath must also close idle session");

  const subBCmds = await handlers["providers.workspaceCommands"]({ provider: "grok", projectId: "p-sub-b" });
  assert.equal(subBCmds.commands[0]?.name, "repo-skill");
  assert.equal(discoveryCalls, 2);
});

test("providers.trustWorkspace invalidates skills and reloads sessions even when post-write verification fails, and respects pendingTrustReload on MCP/localServices", async (t) => {
  const repoRoot = realpathSync(mkdtempSync(join(scratch, "trust-verify-err-")));
  let trusted = false;
  let writes = 0;
  let discoveryCalls = 0;
  let hasLocalService = true;

  const codex = new FakeAdapter({
    provider: "codex",
    displayName: "Codex",
    capabilities: { mcpStatus: true },
    skillDiscovery: {
      provider: "codex",
      async discover() {
        discoveryCalls++;
        return {
          skills: [
            {
              name: trusted ? "trusted-skill" : "untrusted-skill",
              description: "",
              argumentHint: null,
              kind: "skill",
              source: trusted ? "project" : "user",
              identity: `file:${"e".repeat(32)}`,
              handle: null,
            },
          ],
          error: null,
        };
      },
    },
    workspaceTrust: {
      supported: true,
      async check() {
        return { state: trusted ? "trusted" : "untrusted", targetPath: repoRoot, canGrant: true };
      },
      async grant(_cwd, options) {
        options?.beforeWrite?.(repoRoot);
        writes++;
        // Simulate committed write followed by transient post-write verification failure.
        trusted = true;
        throw new WorkspaceTrustVerificationError("post-write read timed out", repoRoot);
      },
    },
  });

  const db = openDatabase(":memory:");
  const orchestrator = new Orchestrator(db, { scratchRoot: scratch });
  const providers = new ProviderRegistry([codex], { log: () => {}, quotaIntervalMs: 0 });
  const sessions = new SessionManager({ orchestrator, providers, log: () => {} });
  const auth = new LocalAuth("test-secret", Date.now, db);
  const handlers = createRpcHandlers(orchestrator, providers, sessions, { auth });
  t.after(async () => {
    await sessions.stop();
    await providers.stop();
    db.close();
  });

  await providers.refresh("codex");
  sessions.start();

  let seq = 0;
  const run = (command: Command) => orchestrator.dispatch({ commandId: `ctv-${++seq}`, command });
  run({ type: "project.create", projectId: "p-v", name: "RepoV", path: repoRoot });
  const model: ModelSelection = { provider: "codex", model: "fake-1", effort: null, speed: null, ultracode: false };
  run({
    type: "thread.create",
    threadId: "t-idle",
    projectId: "p-v",
    title: "Idle",
    model,
    permissionMode: "ask",
  });
  run({
    type: "thread.create",
    threadId: "t-svc",
    projectId: "p-v",
    title: "WithService",
    model,
    permissionMode: "ask",
  });

  // Prime both sessions and skills cache.
  run({ type: "thread.sendMessage", threadId: "t-idle", messageId: "m-idle-1", text: "hi" });
  run({ type: "thread.sendMessage", threadId: "t-svc", messageId: "m-svc-1", text: "hi" });
  await sessions.idle();
  const sIdle = codex.sessions.find((s) => s.input.threadId === "t-idle")!;
  const sSvc = codex.sessions.find((s) => s.input.threadId === "t-svc")!;
  Object.assign(sSvc, {
    localServices: {
      list: async () => ({
        watch: false,
        services: hasLocalService
          ? [{ id: "srv-1", pid: 1, port: 3000, label: "dev", url: "http://127.0.0.1:3000" }]
          : [],
      }),
      stop: async () => {},
    },
  });
  sIdle.reply("ok");
  sSvc.reply("ok");
  await sessions.idle();

  const localSession = auth.createSession();
  const localView = auth.device(localSession.sessionId, localSession.authVersion)!;
  const localCtx = {
    connectionId: "local-verify-err-1",
    localDesktop: true,
    view: localView,
    authorize: (extra?: readonly ("read" | "write" | "exec" | "approve" | "mount" | "export" | "admin")[]) =>
      auth.authorize(localView, extra ?? ["read", "write"]),
  };
  assert.equal(
    (await handlers["providers.workspaceCommands"]({ provider: "codex", projectId: "p-v" })).commands[0]?.name,
    "untrusted-skill",
  );
  assert.equal(discoveryCalls, 1);

  const preview = await handlers["providers.workspaceTrust"]({ provider: "codex", projectId: "p-v" }, localCtx);
  assert.equal(preview.state, "untrusted");

  // Grant commits on disk then throws WorkspaceTrustVerificationError -> RPC still errors (no retry),
  // BUT skills cache is invalidated, idle session closes, and local-service session stays alive with pending reload.
  await assert.rejects(
    handlers["providers.trustWorkspace"](
      { provider: "codex", projectId: "p-v", confirmationToken: preview.confirmationToken! },
      localCtx,
    ),
    /post-write read timed out/,
  );
  assert.equal(writes, 1);
  assert.equal(sIdle.closed, true, "idle session must close even when post-write verification fails");
  assert.equal(sSvc.closed, false, "session with active local services must stay alive");

  // Skills cache was invalidated so next read picks up trusted skills immediately.
  assert.equal(
    (await handlers["providers.workspaceCommands"]({ provider: "codex", projectId: "p-v" })).commands[0]?.name,
    "trusted-skill",
  );
  assert.equal(discoveryCalls, 2);

  // While local service is still running, next turn preserves the runtime without killing the service.
  run({ type: "thread.sendMessage", threadId: "t-svc", messageId: "m-svc-2", text: "still running" });
  await sessions.idle();
  assert.equal(sSvc.closed, false, "next turn must not kill running local services solely for trust reload");
  sSvc.reply("ok2");
  await sessions.idle();

  // Once local service stops, an MCP read (`readOnly`/`mcpOperation`) no longer reuses the stale runtime
  // and reopens cleanly on the updated trust state.
  hasLocalService = false;
  await handlers["mcp.status"]({ threadId: "t-svc" }, localCtx);
  assert.equal(sSvc.closed, true, "MCP read must drop pendingTrustReload runtime once local services stop");
});

test("M3: assets.resolve enforces closed-turn binding protection on finished turns while staying dynamic on active turns and turnless lookups", async (t) => {
  const db = openDatabase(":memory:");
  const orchestrator = new Orchestrator(db, { scratchRoot: scratch });
  const providers = new ProviderRegistry([], { log: () => {}, quotaIntervalMs: 0 });
  const sessions = new SessionManager({ orchestrator, providers, log: () => {} });
  const auth = new LocalAuth("test-secret", Date.now, db);
  const handlers = createRpcHandlers(orchestrator, providers, sessions, { auth });
  t.after(async () => {
    await sessions.stop();
    await providers.stop();
    db.close();
  });

  const session = auth.createSession();
  const view = auth.device(session.sessionId, session.authVersion)!;
  const ctx = {
    connectionId: "closed-turn-1",
    localDesktop: true,
    view,
    authorize: (extra?: readonly ("read" | "write" | "exec" | "approve" | "mount" | "export" | "admin")[]) =>
      auth.authorize(view, extra ?? ["read"]),
  };

  let n = 0;
  const run = (command: Command) => orchestrator.dispatch({ commandId: `ct-${++n}`, command });
  const png = Buffer.from(
    "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082",
    "hex",
  );
  run({ type: "thread.create", threadId: "t1", projectId: null, title: "T1", ...THREAD_DEFAULTS });
  run({ type: "thread.create", threadId: "other", projectId: null, title: "Other", ...THREAD_DEFAULTS });

  const savePng = (threadId: string, name: string) => {
    const upload = orchestrator.resources.stageArtifact(png, "agent");
    const params = {
      commandId: `seed-img-${++n}`,
      threadId,
      title: `${name}.png`,
      kind: "image" as const,
      draft: { entryPath: `${name}.png`, entries: [{ path: `${name}.png`, mime: "image/png", upload }] },
    };
    return orchestrator.resources.publish(params, orchestrator.identity("agent", params), "agent");
  };
  const boundRef = savePng("t1", "bound");
  const userBoundRef = savePng("t1", "u-bound");
  const unauthRef = savePng("other", "unauth");
  const laterRef = savePng("t1", "later");
  const shortBound = orchestrator.resources.formatShortRef(boundRef)!;
  const shortUserBound = orchestrator.resources.formatShortRef(userBoundRef)!;
  const shortUnauth = orchestrator.resources.formatShortRef(unauthRef)!;
  const shortLater = orchestrator.resources.formatShortRef(laterRef)!;

  // Turn 1: user binds shortUserBound and fails shortUnauth; assistant binds shortBound and fails shortUnauth; neither binds shortLater.
  run({
    type: "thread.sendMessage",
    threadId: "t1",
    messageId: "m1",
    text: `Check [u](${shortUserBound}) and [no](${shortUnauth})`,
  });
  const turn1Id = orchestrator.readModel.activeTurn("t1")!.id;
  run({ type: "turn.markStarted", threadId: "t1", turnId: turn1Id, nativeTurnId: "nt1", conversation: null });
  run({
    type: "item.record",
    threadId: "t1",
    turnId: turn1Id,
    itemId: "a1",
    content: {
      kind: "assistant_message",
      text: `Bound [a](${shortBound}), denied [no](${shortUnauth}), unbound ${shortLater}`,
      resources: [boundRef],
      assetTargets: [shortBound],
      embeddedAssets: [],
      presentedAssets: [0],
      failedAssets: [{ target: shortUnauth, reason: "outside_scope" }],
    },
  });
  run({
    type: "turn.markCompleted",
    threadId: "t1",
    turnId: turn1Id,
    status: "completed",
    error: null,
    usage: null,
  });

  // Grant t1 access to unauthRef AFTER turn 1 closed!
  db.prepare("INSERT INTO resource_edit_pins (thread_id, resource_key, ref, expires_at) VALUES (?, ?, ?, ?)").run(
    "t1",
    JSON.stringify([orchestrator.environmentId, "artifact_revision", unauthRef.revisionId]),
    JSON.stringify(unauthRef),
    Date.now() + 60_000,
  );

  // Closed turn 1 must resolve only bound refs, return persisted failedAssets reasons, and reject unbound refs without consulting resource_handles.
  const closedRes = await handlers["assets.resolve"](
    {
      threadId: "t1",
      turnId: turn1Id,
      targets: [shortBound, shortUserBound, shortUnauth, shortLater],
      includeImageTicket: true,
    },
    ctx,
  );
  assert.equal(closedRes[0]?.kind, "resolved");
  assert.ok(closedRes[0]?.kind === "resolved" && closedRes[0].grant?.ticket);
  assert.equal(closedRes[1]?.kind, "resolved");
  assert.deepEqual(closedRes[2], { kind: "error", reason: "outside_scope" });
  assert.deepEqual(closedRes[3], { kind: "error", reason: "invalid_reference" });

  // Truncated closed turn returns binding_truncated for unbound suco_ref targets.
  run({ type: "thread.sendMessage", threadId: "t1", messageId: "m2", text: "truncated turn" });
  const turn2Id = orchestrator.readModel.activeTurn("t1")!.id;
  run({ type: "turn.markStarted", threadId: "t1", turnId: turn2Id, nativeTurnId: "nt2", conversation: null });
  run({
    type: "item.record",
    threadId: "t1",
    turnId: turn2Id,
    itemId: "a2",
    content: {
      kind: "assistant_message",
      text: `Truncated ${shortLater}`,
      assetBindingTruncated: true,
    },
  });
  run({
    type: "turn.markCompleted",
    threadId: "t1",
    turnId: turn2Id,
    status: "completed",
    error: null,
    usage: null,
  });
  const truncRes = await handlers["assets.resolve"]({ threadId: "t1", turnId: turn2Id, targets: [shortLater] }, ctx);
  assert.deepEqual(truncRes, [{ kind: "error", reason: "binding_truncated" }]);

  // Turnless lookup AND active running turn continue resolving short handles dynamically.
  const turnlessRes = await handlers["assets.resolve"]({ threadId: "t1", targets: [shortLater, shortUnauth] }, ctx);
  assert.equal(turnlessRes[0]?.kind, "resolved");
  assert.equal(turnlessRes[1]?.kind, "resolved");

  run({ type: "thread.sendMessage", threadId: "t1", messageId: "m3", text: "active turn" });
  const turn3Id = orchestrator.readModel.activeTurn("t1")!.id;
  run({ type: "turn.markStarted", threadId: "t1", turnId: turn3Id, nativeTurnId: "nt3", conversation: null });
  const activeRes = await handlers["assets.resolve"](
    { threadId: "t1", turnId: turn3Id, targets: [shortLater, shortUnauth] },
    ctx,
  );
  assert.equal(activeRes[0]?.kind, "resolved");
  assert.equal(activeRes[1]?.kind, "resolved");
});
