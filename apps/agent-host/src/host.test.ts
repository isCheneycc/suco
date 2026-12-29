import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { makeTempDir, processTempRoot } from "./temp.ts";
import { startHost } from "./host.ts";
import { DataDirLocked } from "./storage/lock.ts";
import { openDatabase } from "./storage/db.ts";
import { STAGE_TTL } from "./resources/store.ts";
import {
  collect,
  EnvironmentIntegrityError,
  PENDING_RESOURCE_REMOVALS_META_KEY,
  pruneFiles,
  readPendingResourceRemovals,
  recordPendingResourceRemovals,
} from "./resources/sweep.ts";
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
  const adapter = new FakeAdapter({
    fork: {},
    discovery: {
      models: [
        {
          id: THREAD_DEFAULTS.model.model,
          label: "Test title model",
          efforts: [],
          defaultEffort: null,
          speeds: [],
          isDefault: true,
        },
      ],
      commands: [],
      plugins: [],
    },
  });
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

test("A-01: missing DB with existing resources/worktrees/scratch aborts startup without creating DB or deleting files", async (t) => {
  const root = makeTempDir("suco-a01-missing-");
  t.after(() => rmSync(root, { recursive: true, force: true }));

  for (const [label, relPath] of [
    ["staging", "resources/staging/draft-1"],
    ["inputs", "resources/inputs/input-1/a.txt"],
    ["snapshots", "resources/snapshots/snap-1/b.txt"],
    ["artifacts", "resources/artifacts/art-1/rev-1/index.html"],
    ["blobs", "resources/blobs/22222222-2222-4222-8222-222222222222/deadbeef"],
    ["worktrees", "worktrees/22222222-2222-4222-8222-222222222222/wt-1/marker"],
    ["scratch", "scratch/t-old/marker"],
  ] as const) {
    const dir = join(root, label);
    const file = join(dir, relPath);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `keep-${label}`);
    const dbPath = join(dir, "state.sqlite");

    await assert.rejects(startHost({ ...memory, databasePath: dbPath }), /missing while existing/);
    assert.equal(existsSync(dbPath), false, `${label}: state.sqlite must not be created`);
    assert.equal(readFileSync(file, "utf8"), `keep-${label}`, `${label}: existing file must remain untouched`);
  }

  // Normal first start ignores host.log and empty resources/ subdirs
  const cleanDir = join(root, "clean-first");
  mkdirSync(join(cleanDir, "resources", "staging"), { recursive: true });
  writeFileSync(join(cleanDir, "host.log"), "boot log\n");
  const cleanHost = await startHost({ ...memory, databasePath: join(cleanDir, "state.sqlite") });
  await cleanHost.close();
  assert.equal(existsSync(join(cleanDir, "state.sqlite")), true);
});

test("A-01: same-env unknown disk resources are preserved with diagnostics; foreign-env/corrupt guards still abort; valid clear & draft expiry still sweep", async (t) => {
  const root = makeTempDir("suco-a01-sweep-");
  t.after(() => rmSync(root, { recursive: true, force: true }));

  // 1. Same-environment empty DB + unknown files across all subdirs -> startup & periodic sweep preserve 100% (0 deletions) and emit diagnostics
  {
    const dir = join(root, "same-env-orphan");
    mkdirSync(dir, { recursive: true });
    const dbPath = join(dir, "state.sqlite");
    const db = openDatabase(dbPath);
    const envId = String(db.prepare("SELECT value FROM host_meta WHERE key = 'environment_id'").get()?.value);
    db.close();

    const resourcesRoot = join(dir, "resources");
    const blobFile = join(resourcesRoot, "blobs", envId, "a".repeat(64));
    const stagingFile = join(resourcesRoot, "staging", "old-staging");
    const inputFile = join(resourcesRoot, "inputs", "old-input", "file.txt");
    const snapshotFile = join(resourcesRoot, "snapshots", "old-snapshot", "file.txt");
    const artifactFile = join(resourcesRoot, "artifacts", "old-artifact", "rev-1", "index.html");
    for (const [file, body] of [
      [blobFile, "precious-blob"],
      [stagingFile, "precious-staging"],
      [inputFile, "precious-input"],
      [snapshotFile, "precious-snapshot"],
      [artifactFile, "precious-artifact"],
    ] as const) {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, body);
    }

    // Direct pruneFiles preserves all unknown files with 0 deletions
    const reopened = openDatabase(dbPath);
    try {
      const direct = pruneFiles(reopened, resourcesRoot, envId);
      assert.deepEqual(direct.removed, []);
      assert.equal(direct.preservedUnknown.length, 5);
    } finally {
      reopened.close();
    }

    // Host startup + settings.update + periodic sweep preserve all unknown files with 0 deletions and emit diagnostic log
    const logs: string[] = [];
    const host = await startHost({
      ...memory,
      databasePath: dbPath,
      log: (...args) => logs.push(args.map(String).join(" ")),
    });
    try {
      assert.equal(
        logs.some((line) => line.includes("preserved 5 unverified disk entry(ies)")),
        true,
        `expected diagnostic log about preserved unverified entries, got: ${logs.join(" | ")}`,
      );
      host.orchestrator.dispatch({
        commandId: "settings-only-1",
        command: { type: "settings.update", patch: { sendKey: "mod+enter" } },
      });
      const periodic = host.resources.sweep(Date.now() + 2 * STAGE_TTL);
      assert.deepEqual(periodic.removed, []);
      assert.equal(periodic.preservedUnknown.length, 5);
    } finally {
      await host.close();
    }
    assert.equal(readFileSync(blobFile, "utf8"), "precious-blob");
    assert.equal(readFileSync(stagingFile, "utf8"), "precious-staging");
    assert.equal(readFileSync(inputFile, "utf8"), "precious-input");
    assert.equal(readFileSync(snapshotFile, "utf8"), "precious-snapshot");
    assert.equal(readFileSync(artifactFile, "utf8"), "precious-artifact");
  }

  // 2. Foreign-environment directory in resources/blobs or worktrees -> refuses startup & prune
  {
    const dir = join(root, "foreign-env-dir");
    mkdirSync(dir, { recursive: true });
    const dbPath = join(dir, "state.sqlite");
    const first = await startHost({ ...memory, databasePath: dbPath });
    const envId = first.environmentId;
    await first.close();

    const otherEnv = "33333333-3333-4333-8333-333333333333";
    assert.notEqual(envId, otherEnv);
    const foreignBlob = join(dir, "resources", "blobs", otherEnv, "b".repeat(64));
    mkdirSync(dirname(foreignBlob), { recursive: true });
    writeFileSync(foreignBlob, "foreign-blob");

    await assert.rejects(startHost({ ...memory, databasePath: dbPath }), /environment conflict in resources\/blobs/);
    assert.equal(readFileSync(foreignBlob, "utf8"), "foreign-blob");

    const db = openDatabase(dbPath);
    try {
      assert.throws(() => pruneFiles(db, join(dir, "resources"), envId), /environment conflict/);
      assert.equal(readFileSync(foreignBlob, "utf8"), "foreign-blob");
    } finally {
      db.close();
    }
  }

  // 3. Valid interrupted data.clear recovery finishes synchronously at startup; empty marker aborts startup
  {
    const dir = join(root, "interrupted-clear");
    mkdirSync(dir, { recursive: true });
    const dbPath = join(dir, "state.sqlite");
    const db = openDatabase(dbPath);
    const envId = String(db.prepare("SELECT value FROM host_meta WHERE key = 'environment_id'").get()?.value);
    const leftover = join(dir, "resources", "staging", "leftover-1");
    mkdirSync(dirname(leftover), { recursive: true });
    writeFileSync(leftover, "stale");

    // Whitespace marker must abort startup without deleting
    db.prepare("INSERT OR REPLACE INTO host_meta(key,value) VALUES ('clear_resource_removals', '   ')").run();
    db.close();
    await assert.rejects(startHost({ ...memory, databasePath: dbPath }), /clear_resource_removals.*empty/);
    assert.equal(readFileSync(leftover, "utf8"), "stale");

    // Valid marker completes clear synchronously at startup and cleans leftover
    const db2 = openDatabase(dbPath);
    db2.prepare("INSERT OR REPLACE INTO host_meta(key,value) VALUES ('clear_resource_removals', 'interrupted')").run();
    db2.prepare("INSERT OR REPLACE INTO host_meta(key,value) VALUES ('clear_epoch', 'epoch-1')").run();
    db2.close();
    const recovered = await startHost({ ...memory, databasePath: dbPath });
    assert.equal(recovered.environmentId, envId);
    assert.equal(existsSync(leftover), false, "valid interrupted clear removes leftover resources");
    assert.equal(recovered.orchestrator.events.meta("clear_resource_removals"), null);
    await recovered.close();
  }

  // 4. Fresh DB with only an uploaded draft (no events/command_receipts): after expiry, sweep collects & prunes it cleanly
  {
    const dir = join(root, "draft-only-expiry");
    mkdirSync(dir, { recursive: true });
    const dbPath = join(dir, "state.sqlite");
    const host = await startHost({ ...memory, databasePath: dbPath });
    try {
      const draft = await host.resources.save("draft.txt", "text/plain", new TextEncoder().encode("draft-body"));
      const stagedPath = host.resources.stagingPath(draft);
      assert.equal(existsSync(stagedPath), true);
      host.resources.sweep(Date.now() + 2 * STAGE_TTL);
      assert.equal(existsSync(stagedPath), false, "expired staged draft is pruned when collect() removed its metadata");
    } finally {
      await host.close();
    }
  }

  // 5. Corrupt pending_resource_removals JSON in host_meta aborts startup & prune without deleting
  {
    const dir = join(root, "corrupt-pending-removals");
    mkdirSync(dir, { recursive: true });
    const dbPath = join(dir, "state.sqlite");
    const db = openDatabase(dbPath);
    const envId = String(db.prepare("SELECT value FROM host_meta WHERE key = 'environment_id'").get()?.value);
    const file = join(dir, "resources", "staging", "keep-me");
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, "keep");
    db.prepare("INSERT OR REPLACE INTO host_meta (key, value) VALUES (?, '{not-json')").run(
      PENDING_RESOURCE_REMOVALS_META_KEY,
    );
    assert.throws(
      () => pruneFiles(db, join(dir, "resources"), envId),
      (err: unknown) => err instanceof EnvironmentIntegrityError && /corrupt JSON/.test(err.message),
    );
    db.close();
    await assert.rejects(startHost({ ...memory, databasePath: dbPath }), /corrupt JSON/);
    assert.equal(readFileSync(file, "utf8"), "keep");
  }
});

function seedUnknownSiblingFiles(resourcesRoot: string, envId: string) {
  const files = [
    [join(resourcesRoot, "staging", "sibling-unknown-staging"), "keep-staging"],
    [join(resourcesRoot, "blobs", envId, "e".repeat(64)), "keep-blob"],
    [join(resourcesRoot, "inputs", "old-in", "file.txt"), "keep-input"],
    [join(resourcesRoot, "snapshots", "old-snap", "file.txt"), "keep-snapshot"],
    [join(resourcesRoot, "artifacts", "old-art", "rev-1", "index.html"), "keep-artifact"],
  ] as const;
  for (const [file, body] of files) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, body);
  }
  return files;
}

test("R1-2 / R2-1 (A-01): interrupted first upload and interrupted expired-draft sweep remove ONLY their explicit targets on restart while preserving all unknown files", async (t) => {
  const root = makeTempDir("suco-r1-2-recovery-");
  t.after(() => rmSync(root, { recursive: true, force: true }));

  // 1. Interrupted first upload: staging/<id> written after pending_resource_removals registered, crashed before DB commit
  {
    const dir = join(root, "interrupted-first-upload");
    mkdirSync(dir, { recursive: true });
    const dbPath = join(dir, "state.sqlite");
    const first = await startHost({ ...memory, databasePath: dbPath });
    const envId = first.environmentId;
    const resourcesRoot = join(dir, "resources");
    const siblings = seedUnknownSiblingFiles(resourcesRoot, envId);
    const interruptedId = "11111111-1111-4111-8111-111111111111";
    const interruptedPath = join(resourcesRoot, "staging", interruptedId);
    writeFileSync(interruptedPath, "interrupted-upload");
    recordPendingResourceRemovals(first.db, { staging: [interruptedId] });
    await first.close();

    const restarted = await startHost({ ...memory, databasePath: dbPath });
    try {
      assert.equal(restarted.environmentId, envId);
      assert.equal(existsSync(interruptedPath), false, "only the interrupted upload staging file is cleaned");
      assert.equal(
        restarted.db.prepare("SELECT value FROM host_meta WHERE key = ?").get(PENDING_RESOURCE_REMOVALS_META_KEY),
        undefined,
        "pending_resource_removals cleared after recovery",
      );
      for (const [file, body] of siblings) {
        assert.equal(readFileSync(file, "utf8"), body, `unknown sibling ${file} must stay untouched`);
      }
    } finally {
      await restarted.close();
    }
  }

  // 2. Interrupted expired-draft sweep: collect() committed metadata deletions + pending_resource_removals, crashed before pruneFiles()
  {
    const dir = join(root, "interrupted-sweep");
    mkdirSync(dir, { recursive: true });
    const dbPath = join(dir, "state.sqlite");
    const first = await startHost({ ...memory, databasePath: dbPath });
    const envId = first.environmentId;
    const resourcesRoot = join(dir, "resources");
    const siblings = seedUnknownSiblingFiles(resourcesRoot, envId);
    const saved = await first.resources.save("expiring.txt", "text/plain", new TextEncoder().encode("exp-body"));
    const stagedPath = first.resources.stagingPath(saved);
    const deleted = collect(first.db, Date.now() + 2 * STAGE_TTL, [], envId);
    assert.ok(deleted > 0);
    // R1-2: staged-only drafts never materialized `blobs/<env>/<digest>` on disk, so only `staging` is registered
    assert.deepEqual(readPendingResourceRemovals(first.db), {
      staging: [saved.inputId],
    });
    // Crash before pruneFiles() ran: staging file is still on disk
    await first.close();
    assert.equal(existsSync(stagedPath), true);

    // Restarting Host finishes pruning ONLY the collected targets and clears pending_resource_removals
    const restarted = await startHost({ ...memory, databasePath: dbPath });
    try {
      assert.equal(existsSync(stagedPath), false, "interrupted sweep finishes pruning expired staging file on restart");
      assert.equal(
        restarted.db.prepare("SELECT value FROM host_meta WHERE key = ?").get(PENDING_RESOURCE_REMOVALS_META_KEY),
        undefined,
        "pending_resource_removals cleared after prune completes",
      );
      for (const [file, body] of siblings) {
        assert.equal(readFileSync(file, "utf8"), body, `unknown sibling ${file} must stay untouched`);
      }
    } finally {
      await restarted.close();
    }
  }

  // 3. Legacy boolean markers (pending_sweep_prune / resource_activity) and old clear_epoch never authorize deleting unknown files
  {
    const dir = join(root, "legacy-markers-ignored");
    mkdirSync(dir, { recursive: true });
    const dbPath = join(dir, "state.sqlite");
    const db = openDatabase(dbPath);
    const envId = String(
      (db.prepare("SELECT value FROM host_meta WHERE key = 'environment_id'").get() as { value: string }).value,
    );
    db.prepare("INSERT OR REPLACE INTO host_meta (key, value) VALUES ('pending_sweep_prune', '1')").run();
    db.prepare("INSERT OR REPLACE INTO host_meta (key, value) VALUES ('resource_activity', '1')").run();
    db.prepare("INSERT OR REPLACE INTO host_meta (key, value) VALUES ('clear_epoch', 'legacy-epoch')").run();
    db.close();

    const resourcesRoot = join(dir, "resources");
    const siblings = seedUnknownSiblingFiles(resourcesRoot, envId);
    const host = await startHost({ ...memory, databasePath: dbPath });
    try {
      const periodic = host.resources.sweep(Date.now() + 2 * STAGE_TTL);
      assert.deepEqual(periodic.removed, []);
      assert.equal(periodic.preservedUnknown.length, 5);
      for (const [file, body] of siblings) {
        assert.equal(readFileSync(file, "utf8"), body, `${file} must remain untouched despite legacy markers`);
      }
    } finally {
      await host.close();
    }
  }
});

test("R1-3 (A-02): startHost boots with fail-safe defaults on corrupt or future-version settings, rejects settings.update via RPC, and allows explicit data.clear recovery", async (t) => {
  const root = makeTempDir("suco-r1-3-settings-");
  t.after(() => rmSync(root, { recursive: true, force: true }));

  for (const [idx, [label, rawValue, expectedReason]] of (
    [
      ["corrupt-json", "{broken-json", "settings_corrupt"],
      [
        "future-v2",
        JSON.stringify({ schemaVersion: 2, defaultPermissionMode: "full" }),
        "settings_unsupported_version",
      ],
    ] as const
  ).entries()) {
    const dir = join(root, label);
    mkdirSync(dir, { recursive: true });
    const dbPath = join(dir, "state.sqlite");
    const seed = openDatabase(dbPath);
    seed.prepare("INSERT OR REPLACE INTO settings (id, value) VALUES (1, ?)").run(rawValue);
    seed.close();

    const logs: string[] = [];
    const customAdapter = new FakeAdapter({ provider: "custom-prov" });
    const host = await startHost({
      ...memory,
      portBase: 47820 + idx,
      databasePath: dbPath,
      adapters: () => [new FakeAdapter({ provider: "claude" }), customAdapter],
      log: (...parts) => logs.push(parts.map(String).join(" ")),
    });
    let socket: TestSocket | null = null;
    try {
      socket = await TestSocket.open(host.port, memory.secret);
      // 1. Host starts cleanly, logs original error, disables all known providers, and serves conservative snapshot
      assert.ok(
        logs.some((line) => line.includes("stored settings unreadable")),
        `${label}: logs unreadable settings diagnostic`,
      );
      assert.equal(host.providers.isDisabled("claude"), true);
      assert.equal(host.providers.isDisabled("custom-prov"), true);

      const snapMsg = await socket.snapshot();
      const snap = snapMsg.snapshot;
      assert.equal(snap.settings?.defaultPermissionMode, "plan");
      assert.equal(snap.settings?.delegationPermission, "ask");
      assert.equal(snap.settings?.retention, "forever");
      assert.equal(snap.settings?.titleModel, "off");
      assert.ok(snap.settings?.disabledProviders.includes("claude"));
      assert.ok(snap.settings?.disabledProviders.includes("custom-prov"));

      // 2. settings.update over RPC returns the exact stable reason and leaves DB row untouched
      const updResp = await socket.request("orchestration.dispatch", {
        commandId: `upd-${label}`,
        command: { type: "settings.update", patch: { sendKey: "mod+enter" } },
      });
      assert.equal(updResp.type, "responseError");
      assert.equal(updResp.error.reason, expectedReason);
      assert.equal(
        (host.db.prepare("SELECT value FROM settings WHERE id = 1").get() as { value: string }).value,
        rawValue,
        `${label}: raw DB row remains byte-for-byte untouched`,
      );

      // 3. Explicit data.clear over RPC succeeds and restores normal settings updates
      const previewResp = await socket.request("data.clearPreview", {});
      assert.equal(previewResp.type, "response");
      const clearPreview = RpcMethods["data.clearPreview"].result.parse(previewResp.result);
      const clearResp = await socket.request("orchestration.dispatch", {
        commandId: `clear-${label}`,
        command: { type: "data.clear", ...clearPreview },
      });
      assert.equal(clearResp.type, "response");
      assert.equal(host.orchestrator.readModel.inspectSettings().status, "ok");

      // Reopen a fresh socket (clear revokes the prior device session) and verify settings.update now succeeds
      socket.close();
      const socket2 = await TestSocket.open(host.port, memory.secret);
      try {
        const afterClear = await socket2.request("orchestration.dispatch", {
          commandId: `upd-ok-${label}`,
          command: { type: "settings.update", patch: { sendKey: "mod+enter" } },
        });
        assert.equal(afterClear.type, "response");
        assert.equal(host.orchestrator.readModel.settings().sendKey, "mod+enter");
      } finally {
        socket2.close();
      }
    } finally {
      socket?.close();
      await host.close();
    }
  }
});

test("only new environments seed full access, preserving legacy absence and user choices across restarts", async (t) => {
  const dir = makeTempDir("suco-permission-default-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const databasePath = join(dir, "state.sqlite");
  const first = await startHost({ ...memory, databasePath });
  try {
    assert.equal(first.orchestrator.readModel.settings().defaultPermissionMode, "full");
    first.orchestrator.dispatch({
      commandId: "user-choice",
      command: { type: "settings.update", patch: { defaultPermissionMode: "auto" } },
    });
  } finally {
    await first.close();
  }
  const reopened = await startHost({ ...memory, databasePath });
  try {
    assert.equal(reopened.orchestrator.readModel.settings().defaultPermissionMode, "auto");
  } finally {
    await reopened.close();
  }
  const legacyPath = join(dir, "legacy", "state.sqlite");
  mkdirSync(dirname(legacyPath));
  openDatabase(legacyPath).close();
  const legacy = await startHost({ ...memory, databasePath: legacyPath });
  try {
    assert.equal(legacy.orchestrator.readModel.inspectSettings().status, "missing");
    assert.equal(legacy.orchestrator.readModel.settings().defaultPermissionMode, "ask");
  } finally {
    await legacy.close();
  }
});
