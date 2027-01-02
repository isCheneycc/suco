import { SucoTools } from "../delegation/tools.ts";
import { sideVersion } from "../orchestration/sideDecider.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import {
  ATTACHMENT_MAX_BYTES,
  type Command,
  type ResourceRef,
  type WorkspaceFileRef,
  resourceKey,
} from "@suco/protocol";
import { createRpcHandlers } from "../api/rpc.ts";
import { exportConversations } from "../export/markdown.ts";
import { ProviderRegistry } from "../harnesses/registry.ts";
import { Orchestrator } from "../orchestration/orchestrator.ts";
import { project } from "../orchestration/projector.ts";
import { SessionManager } from "../sessions/manager.ts";
import { openDatabase } from "../storage/db.ts";
import { makeTempDir } from "../temp.ts";
import { THREAD_DEFAULTS, confirm } from "../testing/fixtures.ts";
import { AttachmentIsFolder, AttachmentTooLarge, digestOf, IMAGE_MAX_BYTES, safeName } from "./files.ts";
import { STAGE_TTL } from "./store.ts";
import {
  assertActiveReferencesIntact,
  EnvironmentIntegrityError,
  PENDING_RESOURCE_REMOVALS_META_KEY,
  readPendingResourceRemovals,
} from "./sweep.ts";

const PNG = Buffer.from("89504e470d0a1a0a", "hex");
function setup(t: TestContext) {
  const dir = makeTempDir("suco-resources-");
  const db = openDatabase(":memory:");
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const o = new Orchestrator(db, { scratchRoot: join(dir, "scratch"), resourcesRoot: join(dir, "resources") });
  const s = o.resources;
  const part = (path: string, content: string) => ({
    path,
    upload: s.stageArtifact(Buffer.from(content), "host"),
    mime: path.endsWith("html") ? "text/html" : "text/plain",
  });
  const draft = (body: string) => ({ entryPath: "index.html", entries: [part("index.html", body)] });
  const providers = new ProviderRegistry([], { log: () => {}, quotaIntervalMs: 0 });
  const rpc = createRpcHandlers(o, providers, new SessionManager({ orchestrator: o, providers, log: () => {} }));
  const run = (command: Command) => o.dispatch({ commandId: randomUUID(), command });
  run({ type: "thread.create", threadId: "t", projectId: null, title: "", ...THREAD_DEFAULTS });
  const send = (resources: ResourceRef[], id = "m") =>
    run({ type: "thread.sendMessage", threadId: "t", messageId: id, text: "", resources });
  const complete = () => {
    const turnId = o.readModel.activeTurn("t")!.id;
    run({ type: "turn.markStarted", threadId: "t", turnId, nativeTurnId: "n", conversation: "c" });
    run({ type: "turn.markCompleted", threadId: "t", turnId, status: "completed", error: null, usage: null });
    return turnId;
  };
  const create = (body: string) =>
    rpc["artifacts.create"]({
      commandId: randomUUID(),
      threadId: "t",
      kind: "html",
      title: "page",
      draft: draft(body),
    });
  const drop = () => run({ type: "thread.delete", threadId: "t", confirmed: confirm(["t"]) });
  return { dir, db, o, s, rpc, send, complete, create, run, drop, part };
}

test("input is private while staged, checked on commit, readable from its own directory, and collectable", async (t) => {
  const { s, send, db, complete, drop } = setup(t);
  const input = await s.save("../shot.txt", "text/plain", PNG);
  assert.deepEqual(
    [input.kind, input.mediaKind, input.name, input.mime],
    ["user_input", "image", "shot.txt", "image/png"],
  );
  assert.throws(() => s.read(input), /uncommitted/);
  assert.equal(await s.verify(input, "other"), false);
  assert.throws(() => send([input, { ...input, name: "other" }]), /mismatched/);
  assert.throws(() => s.read(input), /uncommitted/);
  const unused = await s.save("unused.png", "", PNG);
  send([input]);
  assert.deepEqual(s.read(input), PNG);
  assert.deepEqual(readFileSync(s.pathOf(input)), PNG);
  assert.equal(existsSync(join(s.root, "artifacts")), false);
  assert.equal(db.prepare("SELECT count(*) n FROM blobs").get()?.n, 1);
  assert.throws(() => s.read(unused), /uncommitted/);
  const future = Date.now() + STAGE_TTL + 1;
  s.sweep(future);
  assert.equal(existsSync(s.stagingPath(unused)), false);
  assert.equal(await s.verify(unused), false);
  assert.deepEqual(s.read(input), PNG);
  complete();
  drop();
  const release = s.lease([input]);
  s.sweep(future);
  assert.deepEqual(s.read(input), PNG);
  release();
  s.sweep(future);
  assert.throws(() => s.read(input), /unknown/);
  assert.equal(db.prepare("SELECT count(*) n FROM blobs").get()?.n, 0);
});

test("only authorized, intact materialized inputs can be reused by path", async (t) => {
  const { s, send, complete, drop } = setup(t);
  const ref = await s.save("image.png", "image/png", PNG);
  send([ref]);
  const path = s.pathOf(ref);
  await assert.rejects(s.importFile(path), /managed/);
  let authorized = 0;
  const reuse = () =>
    s.importFile(path, undefined, "host", () => {
      authorized++;
    });
  assert.deepEqual(await reuse(), ref);
  assert.equal(authorized, 1);
  await assert.rejects(
    s.importFile(path, undefined, "host", () => {
      throw new Error("denied");
    }),
    /denied/,
  );
  const wrong = join(path, "..", "other.png");
  writeFileSync(wrong, PNG);
  await assert.rejects(
    s.importFile(wrong, undefined, "host", () => {}),
    /managed/,
  );
  chmodSync(path, 0o600);
  writeFileSync(path, Buffer.alloc(PNG.length));
  chmodSync(path, 0o400);
  await assert.rejects(reuse(), /mismatch/);
  complete();
  drop();
  assert.ok(existsSync(path));
  await assert.rejects(reuse(), /managed/);
});

test("import is an independent snapshot, refuses symlinks, folders, unsafe names and oversized content", async (t) => {
  const { s, dir, send } = setup(t);
  const path = join(dir, "report.pdf");
  writeFileSync(path, "%PDF");
  const file = await s.importFile(path);
  assert.equal(file.mime, "application/pdf");
  const link = join(dir, "alias");
  symlinkSync(path, link);
  await assert.rejects(s.importFile(link), /regular/);
  rmSync(path);
  await assert.rejects(s.importFile(dir), AttachmentIsFolder);
  await assert.rejects(s.save("big", "", new Uint8Array(ATTACHMENT_MAX_BYTES + 1)), AttachmentTooLarge);
  const large = await s.save("large", "", Buffer.concat([PNG, Buffer.alloc(IMAGE_MAX_BYTES)]));
  assert.deepEqual([large.mediaKind, large.mime], ["file", "image/png"]);
  assert.equal(s.content({ ref: large, purpose: "image" }, "host").bytes.length, large.size);
  assert.throws(() => s.content({ ref: large, purpose: "download" }, "host"), /uncommitted/);
  assert.equal(safeName("a/b\\c.txt"), "c.txt");
  assert.equal(safeName("..\0"), "attachment");
  assert.equal(safeName("line\nbreak.md"), "linebreak.md");
  const meta = await s.save("meta.json", "application/json", Buffer.from("{}"));
  send([file, meta]);
  assert.equal(s.read(file).toString(), "%PDF");
  assert.equal(s.read(meta).toString(), "{}");
  assert.throws(() => s.read({ ...file, blobDigest: meta.blobDigest }), /mismatch/);
});

test("a repeated workspace snapshot reuses the original MIME and mode without weakening pinned checks", (t) => {
  const { s, o, send } = setup(t);
  const w = o.readModel.requireWorkspace(o.readModel.thread("t")!.workspaceId);
  mkdirSync(w.path, { recursive: true });
  for (const mode of [undefined, 0o644]) {
    const name = mode === undefined ? "plain" : "mode";
    writeFileSync(join(w.path, name), "abc");
    const ref: WorkspaceFileRef = {
      kind: "workspace_file",
      workspaceId: w.id,
      environmentId: o.environmentId,
      repoPath: name,
      name,
      size: 3,
      mime: "text/plain",
      ...(mode === undefined ? {} : { mode }),
    };
    send([ref, { ...ref, mime: "text/markdown", mode: 0o755 }], name);
    const item = o.readModel.item(name);
    const refs = item?.kind === "user_message" ? item.resources : o.readModel.queue("t")[0]!.resources;
    assert.deepEqual(refs[1], refs[0]);
    assert.equal(s.read(refs[1]!).toString(), "abc");
    assert.throws(() => s.read({ ...refs[1]!, mime: "text/markdown" }), /unknown workspace snapshot/);
  }
});

test("a send that queues and starts the same message pins its workspace attachment in both events", (t) => {
  const { db, o, s, run, send } = setup(t);
  const workspace = o.readModel.requireWorkspace(o.readModel.thread("t")!.workspaceId);
  mkdirSync(workspace.path, { recursive: true });
  writeFileSync(join(workspace.path, "a.txt"), "hello");

  // Replay a legacy resume without permission confirmation. The next send will re-pause it and start immediately.
  run({
    type: "queue.restore",
    threadId: "t",
    entries: [
      {
        messageId: "old",
        text: "old",
        resources: [],
        references: [],
        position: 1,
        pauseReason: null,
        expectedPermissionMode: "plan",
      },
    ],
  });
  project(db, {
    sequence: o.events.headSequence() + 1,
    eventId: "legacy-resume",
    occurredAt: Date.now(),
    commandId: null,
    type: "queue.resumed",
    payload: { threadId: "t", entryIds: ["old"] },
  });
  const before = o.events.headSequence();
  send([
    {
      kind: "workspace_file",
      workspaceId: workspace.id,
      environmentId: o.environmentId,
      name: "a.txt",
      repoPath: "a.txt",
      size: 5,
      mime: "text/plain",
    },
  ]);

  const queued = o.events.readAfter(before, 10).find((event) => event.type === "queue.added");
  const sent = o.readModel.item("m");
  assert.ok(queued && sent?.kind === "user_message");
  assert.deepEqual(queued.payload.entry.resources, sent.resources);
  assert.deepEqual(o.readModel.queueEntry("old")?.resources, []);
  writeFileSync(join(workspace.path, "a.txt"), "later");
  assert.equal(s.read(sent.resources[0]!).toString(), "hello");
});

test("workspace snapshot is scoped to its thread's workspace, survives edits, never reads a replacement", (t) => {
  const { dir, s, o, send } = setup(t);
  const workspace = o.readModel.requireWorkspace(o.readModel.thread("t")!.workspaceId);
  mkdirSync(workspace.path, { recursive: true });
  const path = join(workspace.path, "file");
  writeFileSync(path, "abc");
  const file: WorkspaceFileRef = {
    kind: "workspace_file",
    workspaceId: workspace.id,
    environmentId: o.environmentId,
    name: "file",
    repoPath: "file",
    mime: "text/plain",
    size: 3,
  };
  assert.throws(() => send([{ ...file, workspaceId: "other" }]), /workspace/);
  assert.throws(() => send([{ ...file, repoPath: "../file" }]));
  symlinkSync(dir, join(workspace.path, "outside"));
  writeFileSync(join(dir, "file"), "bad");
  assert.throws(() => send([{ ...file, repoPath: "outside/file" }]), /outside/);
  send([file]);
  const m = o.readModel.item("m");
  assert.ok(m?.kind === "user_message");
  const pinned = m.resources[0]!;
  assert.ok(pinned.kind === "workspace_file" && pinned.digest);
  writeFileSync(path, "new");
  assert.equal(s.read(pinned).toString(), "abc");
  rmSync(join(s.root, "blobs", o.environmentId, pinned.digest));
  assert.throws(() => s.read(pinned), /ENOENT/);
  assert.throws(() => send([pinned], "resend"), /ENOENT/);
});

test("concurrent edits publish one immutable head, preserving the original fork, export, resend and bundle", async (t) => {
  const { s, create, rpc, run, send, complete, o, dir, db, part } = setup(t);
  const original = await create("old");
  send([original]);
  const turnId = complete();
  const params = {
    artifactId: original.artifactId,
    expectedHeadRevisionId: original.revisionId,
    draft: { entryPath: "index.html", entries: [part("index.html", "new"), part("lib/style.css", "body{}")] },
  };
  const [one, two] = await Promise.allSettled([
    rpc["artifacts.revise"]({ ...params, commandId: "r1" }),
    rpc["artifacts.revise"]({ ...params, commandId: "r2" }),
  ]);
  assert.equal(one.status, "fulfilled");
  assert.equal(two.status, "rejected");
  assert.equal(two.reason.code, "revision_conflict");
  assert.equal(readdirSync(join(s.root, "artifacts", original.artifactId)).length, 2);
  assert.equal(
    db.prepare("SELECT count(*) n FROM artifact_uploads WHERE id=?").get(params.draft.entries[0]!.upload.uploadId)?.n,
    1,
  );
  const latest = await rpc["artifacts.get"]({ artifactId: original.artifactId });
  assert.equal(latest.revisions.length, 2);
  assert.deepEqual(latest.ref, one.value);
  assert.equal(latest.headRevision.parentRevisionId, original.revisionId);
  assert.equal(s.manifest(original.manifestId).entries.length, 1);
  assert.equal(s.manifest(latest.ref.manifestId).entries.length, 2);
  assert.equal(s.read(latest.ref).toString(), "new");
  assert.equal(s.read(original).toString(), "old");
  assert.equal(
    readFileSync(join(s.root, "artifacts", original.artifactId, latest.ref.revisionId, "lib/style.css"), "utf8"),
    "body{}",
  );
  run({
    type: "thread.fork",
    sourceThreadId: "t",
    threadId: "fork",
    throughTurnId: turnId,
    title: "",
    asChild: false,
    conversations: [],
  });
  const copy = o.readModel.history("fork", null, 10).items[0];
  assert.ok(copy?.kind === "user_message");
  assert.deepEqual(copy.resources, [original]);
  const { folder } = await exportConversations(o.readModel, dir, undefined, undefined, undefined, s);
  for (const name of readdirSync(folder)) {
    const md = readFileSync(join(folder, name), "utf8");
    assert.ok(md.includes(original.revisionId) && !md.includes(latest.ref.revisionId));
  }
  send(copy.resources, "again");
  const digest = s.manifest(original.manifestId).entries[0]!.blobDigest;
  const path = join(s.root, "blobs", o.environmentId, digest);
  chmodSync(path, 0o600);
  writeFileSync(path, "bad");
  assert.throws(() => s.read(original), /digest mismatch/);
  assert.throws(() => send([original], "bad"), /digest mismatch/);
  await assert.rejects(exportConversations(o.readModel, dir, undefined, undefined, undefined, s), /digest mismatch/);
  await assert.rejects(rpc["thread.history"]({ threadId: "fork", beforeOrdinal: null, limit: 10 }), /digest mismatch/);
  rmSync(path);
  assert.throws(() => s.read(original), /ENOENT/);
  assert.equal(s.read(latest.ref).toString(), "new");
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
});

test("annotation and active preview outlive their source, expired lease releases the last revision", async (t) => {
  const { s, create, run, drop, db } = setup(t);
  const ref = await create("page");
  const now = Date.now();
  const { environmentId, artifactId, revisionId } = ref;
  run({
    type: "annotation.record",
    annotation: {
      id: randomUUID(),
      environmentId,
      artifactId,
      revisionId,
      filePath: "index.html",
      anchor: { line: 3 },
      body: "note",
      status: "open",
      authorId: "user",
      createdAt: now,
      updatedAt: now,
    },
  });
  drop();
  s.sweep();
  assert.equal(s.annotations(revisionId)[0]?.body, "note");
  assert.equal(s.read(ref).toString(), "page");
  db.prepare("INSERT INTO preview_sessions VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)").run(
    randomUUID(),
    environmentId,
    randomUUID(),
    randomUUID(),
    "user",
    artifactId,
    revisionId,
    "https://preview.invalid",
    "a".repeat(64),
    "[]",
    now + 1000,
    null,
    now,
  );
  db.exec("DELETE FROM annotations");
  s.sweep(now);
  assert.equal(s.read(ref).toString(), "page");
  s.sweep(now + 1001);
  assert.throws(() => s.read(ref), /unknown/);
  assert.equal(existsSync(join(s.root, "artifacts", artifactId)), false);
  for (const table of ["artifacts", "artifact_revisions", "manifests", "manifest_entries", "blobs"])
    assert.equal(db.prepare("SELECT count(*) n FROM " + table).get()?.n, 0);
});

test("queue alone retains a committed input, even after staging expiry", async (t) => {
  const { s, send, o } = setup(t);
  send([await s.save("one", "", PNG)]);
  const queued = await s.save("two", "", Buffer.from("queued"));
  send([queued], "q");
  assert.deepEqual(o.readModel.queue("t")[0]?.resources, [queued]);
  s.sweep(Date.now() + 2 * STAGE_TTL);
  assert.equal(s.read(queued).toString(), "queued");
});

test("a fork retains a deleted owner's old revision", async (t) => {
  const { s, create, run, send, complete, drop, o } = setup(t);
  const original = await create("first");
  send([original]);
  const turnId = complete();
  run({
    type: "thread.fork",
    sourceThreadId: "t",
    threadId: "fork",
    throughTurnId: turnId,
    title: "",
    asChild: false,
    conversations: [],
  });
  drop();
  s.sweep();
  const copy = o.readModel.history("fork", null, 10).items[0];
  assert.ok(copy?.kind === "user_message");
  assert.equal(s.read(copy.resources[0]!).toString(), "first");
  run({ type: "thread.delete", threadId: "fork", confirmed: confirm(["fork"]) });
  s.sweep();
  assert.throws(() => s.read(original), /unknown/);
});

test("restart re-opens committed bytes and never promotes an expired staged input", async (t) => {
  const dir = makeTempDir("suco-resources-restart-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "state.sqlite"),
    resourcesRoot = join(dir, "resources");
  const db = openDatabase(file),
    o = new Orchestrator(db, { resourcesRoot });
  o.dispatch({
    commandId: "c",
    command: { type: "thread.create", threadId: "t", projectId: null, title: "", ...THREAD_DEFAULTS },
  });
  const input = await o.resources.save("file.txt", "text/plain", Buffer.from("abc"));
  const pending = await o.resources.save("draft.txt", "text/plain", Buffer.from("abc"));
  o.dispatch({
    commandId: "s",
    command: { type: "thread.sendMessage", threadId: "t", messageId: "m", text: "", resources: [input] },
  });
  db.close();
  const again = openDatabase(file);
  t.after(() => again.close());
  const next = new Orchestrator(again, { resourcesRoot });
  next.resources.sweep(Date.now() + 2 * STAGE_TTL);
  const event = next.events.readAfter(0, 100).find((e) => e.type === "turn.requested");
  assert.ok(event?.type === "turn.requested" && event.payload.message.kind === "user_message");
  assert.equal(next.resources.read(event.payload.message.resources[0]!).toString(), "abc");
  assert.throws(() => next.resources.read(pending), /unknown/);
});

test("a duplicate queue restore cannot make unrelated staged bytes visible", async (t) => {
  const { s, send, run } = setup(t);
  send([await s.save("first", "", PNG)]);
  const pending = await s.save("never.txt", "text/plain", Buffer.from("never"));
  run({
    type: "queue.restore",
    threadId: "t",
    entries: [
      { messageId: "m", text: "ignored", resources: [pending], references: [], position: 0, pauseReason: null },
    ],
  });
  assert.throws(() => s.read(pending), /uncommitted/);
});

function side(t: TestContext, h = setup(t)) {
  const running = h.o.readModel.activeTurn("t");
  h.run({
    type: "side.open",
    threadId: "side",
    ownerThreadId: "t",
    anchor: {
      mainProvider: "codex",
      mainNativeId: null,
      throughTurnId: null,
      claudeMessageUuid: null,
      codexLastTurnId: null,
      throughOrdinal: h.o.readModel.nextItemOrdinal("t") - 1,
      mainTurnRunning: !!running,
      mainRunningPrompt: null,
      runningTurnId: running?.id ?? null,
      mainRunningPartial: null,
      contextAfter: 0,
    },
  });
  const version = () => sideVersion(h.o.readModel, h.o.readModel.thread("side")!);
  const promote = (expectedVersion: string) =>
    h.run({
      type: "side.promote",
      expectedVersion,
      sideThreadId: "side",
      threadId: "child",
      title: "child",
      conversations: [],
    });
  const draft = { entryPath: "page", entries: [h.part("page", "data")] };
  const create = () =>
    h.rpc["artifacts.create"]({ commandId: randomUUID(), threadId: "side", title: "page", kind: "html", draft });
  return { ...h, version, promote, create, draft };
}
test("side promotion transfers standalone artifacts and tool images with their revisions", async (t) => {
  const { s, o, run, create, promote, version, rpc, draft } = side(t);
  const page = await create();
  const threadId = "side";
  run({ type: "thread.sendMessage", threadId, messageId: "q", text: "go" });
  const turnId = o.readModel.activeTurn(threadId)!.id;
  run({ type: "turn.markStarted", threadId, turnId, nativeTurnId: "n", conversation: "c" });
  const image = s.saveImageSync({ threadId, turnId }, "pic", PNG)!;
  run({ type: "turn.markCompleted", threadId, turnId, status: "completed", error: null, usage: null });
  promote(version());
  s.sweep();
  assert.deepEqual(
    s
      .list("child")
      .map((a) => a.id)
      .toSorted(),
    [page.artifactId, image.artifactId].toSorted(),
  );
  assert.deepEqual(s.read(image), PNG);
  assert.equal(s.revision(image.artifactId, image.revisionId).sourceTurnId, turnId);
  const next = await rpc["artifacts.revise"]({
    commandId: randomUUID(),
    artifactId: page.artifactId,
    expectedHeadRevisionId: page.revisionId,
    draft,
  });
  assert.equal(s.revision(page.artifactId, next.revisionId).parentRevisionId, page.revisionId);
});
test("a new artifact or revision invalidates an earlier side destroy and promote confirmation", async (t) => {
  const { version, create, promote, run, rpc, draft } = side(t);
  const stale = (expectedVersion: string) => {
    assert.throws(() => promote(expectedVersion), /shared side chat changed/);
    assert.throws(() => run({ type: "side.destroy", threadId: "side", expectedVersion }), /shared side chat changed/);
  };
  const first = version();
  const page = await create();
  stale(first);
  const second = version();
  await rpc["artifacts.revise"]({
    commandId: randomUUID(),
    artifactId: page.artifactId,
    expectedHeadRevisionId: page.revisionId,
    draft,
  });
  stale(second);
});

test("taking back an old queued attachment or sent message grants a fresh edit window, then expires", async (t) => {
  const { s, db, send, run, complete } = setup(t);
  const input = await s.save("sent", "", Buffer.from("sent"));
  const queued = await s.save("queued", "", PNG);
  send([input]);
  send([queued], "q");
  db.exec("UPDATE user_inputs SET committed_at=1");
  run({ type: "queue.remove", threadId: "t", messageId: "q" });
  const fromTurnId = complete();
  run({ type: "thread.rollBack", threadId: "t", fromTurnId, scope: null, conversations: [] });
  s.sweep(Date.now() + 1000);
  assert.equal(s.read(input).toString(), "sent");
  assert.deepEqual(s.read(queued), PNG);
  send([input], "resend");
  s.sweep(Date.now() + STAGE_TTL + 1000);
  assert.throws(() => s.read(queued), /unknown/);
  assert.equal(s.read(input).toString(), "sent");
});

test("only the scratch fork that inherited a snapshot can restore and resend it after rollback", (t) => {
  const { s, o, send, complete, run } = setup(t);
  const w = o.readModel.requireWorkspace(o.readModel.thread("t")!.workspaceId);
  mkdirSync(w.path, { recursive: true });
  writeFileSync(join(w.path, "x"), "old");
  send([
    {
      kind: "workspace_file",
      name: "x",
      environmentId: o.environmentId,
      workspaceId: w.id,
      repoPath: "x",
      size: 3,
      mime: "text/plain",
    },
  ]);
  const throughTurnId = complete();
  run({
    type: "thread.fork",
    threadId: "fork",
    sourceThreadId: "t",
    throughTurnId,
    asChild: false,
    title: "",
    conversations: [],
  });
  const m = o.readModel.history("fork", null, 5).items[0];
  assert.ok(m?.kind === "user_message");
  const target = o.readModel.requireWorkspace(o.readModel.thread("fork")!.workspaceId);
  assert.notEqual(w.id, target.id);
  mkdirSync(target.path, { recursive: true });
  writeFileSync(join(target.path, "x"), "new");
  rmSync(join(w.path, "x"));
  run({ type: "thread.create", threadId: "other", projectId: null, title: "", ...THREAD_DEFAULTS });
  const replay = (threadId: string) =>
    run({ type: "thread.sendMessage", threadId, text: "", messageId: "again", resources: m.resources });
  assert.throws(() => replay("other"), /wrong workspace/);
  const fromTurnId = o.readModel.turnsFrom("fork")[0]!.id;
  run({ type: "thread.rollBack", threadId: "fork", fromTurnId, scope: null, conversations: [] });
  const restore = (threadId: string) =>
    run({
      type: "queue.restore",
      threadId,
      entries: [
        {
          messageId: "restored",
          resources: m.resources,
          text: "",
          position: 0,
          pauseReason: "stopped",
          references: [],
        },
      ],
    });
  assert.throws(() => restore("other"), /wrong workspace/);
  restore("fork");
  run({ type: "queue.remove", threadId: "fork", messageId: "restored" });
  replay("fork");
  assert.equal(s.read(m.resources[0]!).toString(), "old");
});
test("materialization refuses modified bundle dependencies and extra links", async (t) => {
  const { s, rpc, part } = setup(t);
  const page = await rpc["artifacts.create"]({
    commandId: randomUUID(),
    threadId: "t",
    title: "page",
    kind: "html",
    draft: { entryPath: "index.html", entries: [part("index.html", "hello"), part("src/style.css", "blue")] },
  });
  const dir = join(s.root, "artifacts", page.artifactId, page.revisionId);
  const path = join(dir, "src/style.css");
  chmodSync(path, 0o600);
  writeFileSync(path, "pink");
  assert.throws(() => s.materialize(page), /digest mismatch/);
  writeFileSync(path, "blue");
  symlinkSync(s.root, join(dir, "other"));
  assert.throws(() => s.materialize(page), /unexpected|unsafe/);
  rmSync(join(dir, "other"));
  rmSync(path);
  assert.throws(() => s.materialize(page), /missing|ENOENT/);
});
test("a rolled back artifact owner cannot accept a revision that GC will delete", async (t) => {
  const { s, run, rpc, part, send, complete } = setup(t);
  send([await s.save("x", "", PNG)]);
  const turnId = complete();
  const draft = { entryPath: "index.html", entries: [part("index.html", "hello")] };
  const page = await rpc["artifacts.create"]({
    commandId: randomUUID(),
    threadId: "t",
    turnId,
    title: "page",
    kind: "html",
    draft,
  });
  run({ type: "thread.rollBack", threadId: "t", fromTurnId: turnId, scope: null, conversations: [] });
  await assert.rejects(
    rpc["artifacts.revise"]({
      commandId: randomUUID(),
      artifactId: page.artifactId,
      expectedHeadRevisionId: page.revisionId,
      draft,
    }),
    /invalid artifact owner/,
  );
  s.sweep();
  assert.throws(() => s.read(page), /unknown/);
});

test("editing a history-only artifact keeps its exact revision through GC, but never through clear", async (t) => {
  const { s, o, db, run, create, send, complete, drop } = setup(t);
  const ref = await create("original");
  send([ref]);
  const throughTurnId = complete();
  run({
    type: "thread.fork",
    threadId: "fork",
    sourceThreadId: "t",
    throughTurnId,
    asChild: false,
    title: "",
    conversations: [],
  });
  drop();
  run({
    type: "thread.rollBack",
    threadId: "fork",
    fromTurnId: o.readModel.turnsFrom("fork")[0]!.id,
    scope: null,
    conversations: [],
  });
  s.sweep(Date.now() + 1000);
  assert.equal(s.read(ref).toString(), "original");
  run({ type: "data.clear", environmentId: o.environmentId, expectedScope: o.clearScope() });
  assert.equal(db.prepare("SELECT count(*) n FROM resource_edit_pins").get()?.n, 0);
  assert.throws(() => s.read(ref), /unknown/);
});

test("a decomposed filename must still be readable at the exact manifest path handed to the provider", async (t) => {
  const { rpc, part, s } = setup(t);
  const entryPath = "café.html";
  const dependency = "src/é.css";
  const page = await rpc["artifacts.create"]({
    commandId: randomUUID(),
    threadId: "t",
    title: "page",
    kind: "html",
    draft: { entryPath, entries: [part(entryPath, "page"), part(dependency, "css")] },
  });
  const dir = join(s.root, "artifacts", page.artifactId, page.revisionId);
  for (const file of [entryPath, dependency]) {
    const path = join(dir, file);
    const alternative = path.normalize("NFD");
    renameSync(path, alternative);
    // Some volumes resolve both spellings to one file. Others only honor the on-disk spelling.
    if (existsSync(path)) {
      const result = s.materialize(page);
      assert.equal(readFileSync(result.path, "utf8"), "page");
      assert.equal(readFileSync(join(dir, dependency), "utf8"), "css");
    } else assert.throws(() => s.materialize(page), /ENOENT|missing/);
    renameSync(alternative, path);
  }
});

for (const args of [{}, { ids: ["r1"] }, { ids: ["r1"], chunk: 0 }]) {
  test("R1-8 thread_read refuses damaged history " + JSON.stringify(args), async (t) => {
    const { s, o, send, complete } = setup(t);
    const ref = await s.save("a.png", "", PNG);
    send([ref]);
    complete();
    const tools = new SucoTools({
      orchestrator: o,
      providers: new ProviderRegistry([], { log: () => {}, quotaIntervalMs: 0 }),
      log: () => {},
    });
    await tools.call("t", "thread_read", args);
    rmSync(join(s.root, "blobs", o.environmentId, ref.blobDigest));
    await assert.rejects(tools.call("t", "thread_read", args), /ENOENT|resource_invalid/);
  });
}
for (const who of ["running", "side"]) {
  test("R1-9 promotion checks " + who + " history before commit", async (t) => {
    const h = setup(t);
    const { s, o, run } = h;
    const ref = await s.save("a.png", "", PNG);
    if (who === "running") h.send([ref]);
    const { promote, version } = side(t, h);
    if (who === "side") {
      run({ type: "thread.sendMessage", threadId: "side", messageId: "q", text: "go", resources: [ref] });
      const turnId = o.readModel.activeTurn("side")!.id;
      run({ type: "turn.markStarted", threadId: "side", turnId, nativeTurnId: "n", conversation: "c" });
      run({ type: "turn.markCompleted", threadId: "side", turnId, status: "completed", error: null, usage: null });
    }
    const expected = version();
    const path = join(s.root, "blobs", o.environmentId, ref.blobDigest);
    chmodSync(path, 0o600);
    writeFileSync(path, Buffer.alloc(PNG.length));
    assert.throws(() => promote(expected), /digest mismatch/);
    assert.ok(o.readModel.thread("side"));
    assert.ok(!o.readModel.thread("child"));
  });
}

test("3C R1-6: plain directories allow subfolders but reject nested checkout snapshots and local opens", async (t) => {
  const { dir, s, o, run } = setup(t);
  const root = join(dir, "plain");
  const nested = join(root, "sub", "checkout");
  mkdirSync(nested, { recursive: true });
  writeFileSync(join(nested, "x"), "x");
  run({ type: "project.create", projectId: "p", path: root, name: "project" });
  run({ type: "thread.create", threadId: "local", projectId: "p", title: "", ...THREAD_DEFAULTS });
  const workspaceId = o.readModel.thread("local")!.workspaceId;
  const ref: WorkspaceFileRef = {
    kind: "workspace_file",
    name: "x",
    environmentId: o.environmentId,
    workspaceId,
    repoPath: "sub/checkout/x",
    size: 1,
    mime: "text/plain",
  };
  assert.ok(s.resolveLocal(ref, () => {}).ok);
  assert.ok(await s.verify(ref, "host", workspaceId));
  mkdirSync(join(root, "sub", ".git", "objects"), { recursive: true });
  writeFileSync(join(root, "sub", ".git", "HEAD"), "ref: refs/heads/main\n");
  assert.deepEqual(
    s.resolveLocal(ref, () => {}),
    { ok: false, reason: "resource_tampered" },
  );
  assert.equal(await s.verify(ref, "host", workspaceId), false);
  assert.throws(
    () => run({ type: "thread.sendMessage", threadId: "local", messageId: "m", text: "", resources: [ref] }),
    /checkout/,
  );
});

test("a preview requires the committed input, exact metadata and an existing owner in this environment", async (t) => {
  const { s, send, run, complete, drop } = setup(t);
  const file = await s.save("notes.md", "text/markdown", Buffer.from("你好"));
  assert.throws(() => s.previewFile("t", file), /uncommitted/);
  send([file]);
  complete();
  const source = s.previewFile("t", file);
  assert.ok(source);
  assert.equal(source.read(0, source.size).toString(), "你好");
  run({ type: "thread.create", threadId: "other", projectId: null, title: "", ...THREAD_DEFAULTS });
  assert.ok(s.previewFile("other", file));
  assert.throws(() => s.previewFile("t", { ...file, name: "other.md" }), /mismatched/);
  drop();
  assert.equal(source.valid(), false);
});

test("preview stays valid after rollback until the committed input is collected", async (t) => {
  const { s, send, run, complete } = setup(t);
  const shared = await s.save("shared.md", "", Buffer.from("shared"));
  const queued = await s.save("queued.md", "", Buffer.from("queued"));
  send([shared]);
  send([shared, queued], "q");
  const a = s.previewFile("t", shared);
  const b = s.previewFile("t", queued);
  assert.ok(a && b);
  run({ type: "queue.remove", threadId: "t", messageId: "q" });
  assert.ok(b.valid() && a.valid());
  const fromTurnId = complete();
  run({ type: "thread.rollBack", threadId: "t", fromTurnId, scope: null, conversations: [] });
  assert.ok(a.valid());
  assert.equal(s.read(shared).toString(), "shared");
  s.sweep(Date.now() + 2 * STAGE_TTL);
  assert.ok(!a.valid() && !b.valid());
});

test("preview validity never scans message history and remains independent across forks", async (t) => {
  const { db, o, s, send, run, complete, drop } = setup(t);
  const file = await s.save("large.bin", "application/octet-stream", Buffer.from("payload"));
  // Start turn 1 without the file, then queue a message carrying the file.
  run({ type: "thread.sendMessage", threadId: "t", messageId: "m1", text: "turn 1" });
  send([file], "m2-queued");

  let fullScans = 0;
  let itemPrimaryChecks = 0;
  let queuePrimaryChecks = 0;
  const origPrepare = db.prepare.bind(db);
  db.prepare = ((sql: string) => {
    if (sql.includes("UNION ALL SELECT 'queue_entries'")) fullScans++;
    if (sql.includes("WHERE i.id=?1 AND i.thread_id=?2")) itemPrimaryChecks++;
    if (sql.includes("WHERE q.id=?1 AND q.thread_id=?2")) queuePrimaryChecks++;
    return origPrepare(sql);
  }) as typeof db.prepare;

  const preview = s.previewFile("t", file);
  assert.ok(preview);
  complete();
  assert.ok(preview.valid());
  assert.deepEqual([fullScans, itemPrimaryChecks, queuePrimaryChecks], [0, 0, 0]);
  const turn2 = complete();
  run({
    type: "thread.fork",
    threadId: "forked",
    sourceThreadId: "t",
    throughTurnId: turn2,
    title: "fork",
    asChild: false,
    conversations: [],
  });
  const forkPreview = s.previewFile("forked", file);
  assert.ok(forkPreview);
  assert.equal(forkPreview.valid(), true);

  // 4. Deleting the original thread immediately invalidates its preview while the fork stays valid.
  drop();
  assert.equal(o.readModel.thread("t"), undefined);
  assert.equal(preview.valid(), false);
  assert.equal(forkPreview.valid(), true);
});

test("R1-1 (A-01): sweep aborts with EnvironmentIntegrityError without deleting blobs or disk files when active message references missing user_inputs or blobs metadata", async (t) => {
  // Case 1: Active item references committed user_input (with blobDigest); user_inputs row is missing, blobs row & disk file exist
  {
    const { s, o, db, send } = setup(t);
    const ref = await s.save("important.txt", "text/plain", Buffer.from("keep-me-safe"));
    send([ref]);
    const materialized = s.materialize(ref).path;
    const blobPath = join(s.root, "blobs", o.environmentId, ref.blobDigest);
    assert.equal(existsSync(materialized), true);
    assert.equal(existsSync(blobPath), true);

    // Simulate lost user_inputs metadata while item still references ref and disk files are intact
    db.prepare("DELETE FROM user_inputs WHERE id = ?").run(ref.inputId);

    assert.throws(
      () => s.sweep(Date.now() + 2 * STAGE_TTL),
      (err: unknown) => err instanceof EnvironmentIntegrityError && /missing user_inputs metadata/.test(err.message),
    );
    assert.equal(
      db.prepare("SELECT 1 FROM blobs WHERE environment_id = ? AND digest = ?").get(o.environmentId, ref.blobDigest) !==
        undefined,
      true,
      "blobs metadata must NOT be deleted when active reference integrity check fails",
    );
    assert.equal(existsSync(blobPath), true, "blob file on disk must remain intact");
    assert.equal(existsSync(materialized), true, "materialized input file on disk must remain intact");
  }

  // Case 2: Both user_inputs AND blobs rows missing while item still references ref and disk files exist
  {
    const { s, o, db, send } = setup(t);
    const ref = await s.save("also-important.txt", "text/plain", Buffer.from("keep-me-too"));
    send([ref]);
    const materialized = s.materialize(ref).path;
    const blobPath = join(s.root, "blobs", o.environmentId, ref.blobDigest);

    db.prepare("DELETE FROM user_inputs WHERE id = ?").run(ref.inputId);
    db.prepare("DELETE FROM blobs WHERE environment_id = ? AND digest = ?").run(o.environmentId, ref.blobDigest);

    assert.throws(
      () => s.sweep(Date.now() + 2 * STAGE_TTL),
      (err: unknown) => err instanceof EnvironmentIntegrityError,
    );
    assert.equal(existsSync(blobPath), true, "blob file on disk must remain intact");
    assert.equal(existsSync(materialized), true, "materialized input file on disk must remain intact");
  }
});

test("A-01 (round-2 fix 3): sweep verifies manifest structure, digest, totalSize, and blob metadata with deduplication before deleting anything", async (t) => {
  // 1. Astra Probe 3: multi-file artifact (index.html + style.css) pinned in resource_edit_pins; deleting style.css entry aborts sweep with 0 DB/disk deletions
  {
    const { s, o, db, rpc, part } = setup(t);
    const ref = await rpc["artifacts.create"]({
      commandId: randomUUID(),
      threadId: "t",
      title: "example",
      kind: "html",
      draft: {
        entryPath: "index.html",
        entries: [part("index.html", "<h1>hi</h1>"), part("style.css", "body{color:red}")],
      },
    });
    const manifest = s.manifest(ref.manifestId);
    assert.equal(manifest.entries.length, 2);
    db.prepare("INSERT INTO resource_edit_pins VALUES(?,?,?,?)").run(
      "t",
      resourceKey(ref),
      JSON.stringify(ref),
      Date.now() + 60_000,
    );
    const cssEntry = manifest.entries.find((e) => e.path === "style.css")!;
    const cssBlobPath = join(s.root, "blobs", o.environmentId, cssEntry.blobDigest);
    assert.equal(existsSync(cssBlobPath), true);

    // Intact manifest sweeps cleanly and retains both blobs
    s.sweep();
    assert.equal(db.prepare("SELECT count(*) n FROM blobs").get()?.n, 2);
    assert.equal(existsSync(cssBlobPath), true);

    // Corrupt manifest by removing non-entry style.css row
    db.prepare("DELETE FROM manifest_entries WHERE manifest_id = ? AND path = 'style.css'").run(ref.manifestId);
    assert.throws(() => s.manifest(ref.manifestId), /manifest digest or size mismatch/);
    assert.throws(
      () => s.sweep(Date.now() + 2 * STAGE_TTL),
      (err: unknown) =>
        err instanceof EnvironmentIntegrityError && /manifest digest or size mismatch/.test(err.message),
    );
    assert.equal(db.prepare("SELECT count(*) n FROM blobs").get()?.n, 2, "style.css blob metadata must remain intact");
    assert.equal(existsSync(cssBlobPath), true, "style.css blob file on disk must remain intact");
  }

  // 2. Tampered entry size (totalSize mismatch) & tampered manifest digest both abort sweep before any deletion
  for (const kind of ["size", "digest"] as const) {
    const { s, o, db, rpc, part } = setup(t);
    const ref = await rpc["artifacts.create"]({
      commandId: randomUUID(),
      threadId: "t",
      title: `tamper-${kind}`,
      kind: "html",
      draft: {
        entryPath: "index.html",
        entries: [part("index.html", "hello"), part("style.css", "css")],
      },
    });
    const manifest = s.manifest(ref.manifestId);
    db.prepare("INSERT INTO resource_edit_pins VALUES(?,?,?,?)").run(
      "t",
      resourceKey(ref),
      JSON.stringify(ref),
      Date.now() + 60_000,
    );
    if (kind === "size") {
      db.prepare("UPDATE manifests SET total_size = total_size + 1 WHERE id = ?").run(ref.manifestId);
    } else {
      db.prepare("UPDATE manifests SET digest = ? WHERE id = ?").run("0".repeat(64), ref.manifestId);
    }
    assert.throws(
      () => s.sweep(Date.now() + 2 * STAGE_TTL),
      (err: unknown) =>
        err instanceof EnvironmentIntegrityError && /manifest digest or size mismatch/.test(err.message),
    );
    assert.equal(db.prepare("SELECT count(*) n FROM blobs").get()?.n, 2);
    for (const entry of manifest.entries) {
      assert.equal(existsSync(join(s.root, "blobs", o.environmentId, entry.blobDigest)), true);
    }
  }

  // 3. Live artifact owned only by a live thread (not in items/queue_entries/resource_edit_pins) is also protected
  {
    const { s, o, db, rpc, part } = setup(t);
    const ref = await rpc["artifacts.create"]({
      commandId: randomUUID(),
      threadId: "t",
      title: "thread-only",
      kind: "html",
      draft: {
        entryPath: "index.html",
        entries: [part("index.html", "page"), part("style.css", "body{}")],
      },
    });
    const cssEntry = s.manifest(ref.manifestId).entries.find((e) => e.path === "style.css")!;
    db.prepare("DELETE FROM manifest_entries WHERE manifest_id = ? AND path = 'style.css'").run(ref.manifestId);
    assert.throws(
      () => s.sweep(Date.now() + 2 * STAGE_TTL),
      (err: unknown) =>
        err instanceof EnvironmentIntegrityError && /manifest digest or size mismatch/.test(err.message),
    );
    assert.equal(db.prepare("SELECT count(*) n FROM blobs").get()?.n, 2);
    assert.equal(existsSync(join(s.root, "blobs", o.environmentId, cssEntry.blobDigest)), true);
  }

  // 4. Same manifest referenced multiple times is verified once (deduplicated) and intact sweep still collects unrelated expired drafts
  {
    const { s, o, db, rpc, part, send } = setup(t);
    const ref = await rpc["artifacts.create"]({
      commandId: randomUUID(),
      threadId: "t",
      title: "shared",
      kind: "html",
      draft: {
        entryPath: "index.html",
        entries: [part("index.html", "one"), part("style.css", "two")],
      },
    });
    send([ref], "m-item");
    send([ref], "m-queued");
    db.prepare("INSERT INTO resource_edit_pins VALUES(?,?,?,?)").run(
      "t",
      resourceKey(ref),
      JSON.stringify(ref),
      Date.now() + 60_000,
    );
    const expiredDraft = await s.save("expired.txt", "text/plain", Buffer.from("drop-me"));
    const expiredPath = s.stagingPath(expiredDraft);
    assert.equal(existsSync(expiredPath), true);

    let manifestEntryQueries = 0;
    const origPrepare = db.prepare.bind(db);
    db.prepare = ((sql: string) => {
      if (sql.includes("FROM manifest_entries WHERE manifest_id=?")) manifestEntryQueries++;
      return origPrepare(sql);
    }) as typeof db.prepare;
    try {
      assertActiveReferencesIntact(db, o.environmentId);
    } finally {
      db.prepare = origPrepare;
    }
    assert.equal(manifestEntryQueries, 1, "manifest verification must deduplicate by manifestId");

    s.sweep(Date.now() + 2 * STAGE_TTL);
    assert.equal(existsSync(expiredPath), false, "unrelated expired draft is still collected and pruned");
    assert.equal(s.read(ref).toString(), "one");
    assert.equal(s.revisionFile(ref.artifactId, ref.revisionId, "style.css").bytes.toString(), "two");
  }
});

function seedUnknownResourceFiles(root: string, envId: string) {
  const files = [
    join(root, "staging", "unknown-staging"),
    join(root, "blobs", envId, "f".repeat(64)),
    join(root, "inputs", "unknown-input", "doc.txt"),
    join(root, "snapshots", "unknown-snapshot", "snap.txt"),
    join(root, "artifacts", "unknown-artifact", "rev-1", "index.html"),
  ];
  for (const file of files) {
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, `keep:${file}`);
  }
  return files;
}

test("A-01 (round-2 fix 2): explicit pending_resource_removals preserves unknown disk files across control scenarios and cleans only verified targets", async (t) => {
  // 1. Control scenarios: empty DB, only settings.update, only unexpired draft, old clear_epoch + legacy boolean markers, mixed valid resources
  for (const scenario of [
    "empty-db",
    "only-settings",
    "unexpired-draft",
    "old-clear-epoch-and-legacy-flags",
    "mixed-valid-resources",
  ] as const) {
    const dir = makeTempDir(`suco-a01-ctrl-${scenario}-`);
    const db = openDatabase(":memory:");
    t.after(() => {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    });
    const o = new Orchestrator(db, { scratchRoot: join(dir, "scratch"), resourcesRoot: join(dir, "resources") });
    const s = o.resources;
    const unknown = seedUnknownResourceFiles(s.root, o.environmentId);

    if (scenario === "only-settings") {
      o.dispatch({ commandId: randomUUID(), command: { type: "settings.update", patch: { sendKey: "mod+enter" } } });
    } else if (scenario === "unexpired-draft") {
      await s.save("live-draft.txt", "text/plain", Buffer.from("still-fresh"));
    } else if (scenario === "old-clear-epoch-and-legacy-flags") {
      db.prepare("INSERT OR REPLACE INTO host_meta (key, value) VALUES ('clear_epoch', 'old-epoch')").run();
      db.prepare("INSERT OR REPLACE INTO host_meta (key, value) VALUES ('pending_sweep_prune', '1')").run();
      db.prepare("INSERT OR REPLACE INTO host_meta (key, value) VALUES ('resource_activity', '1')").run();
    } else if (scenario === "mixed-valid-resources") {
      o.dispatch({
        commandId: randomUUID(),
        command: { type: "thread.create", threadId: "t", projectId: null, title: "", ...THREAD_DEFAULTS },
      });
      const valid = await s.save("valid.txt", "text/plain", Buffer.from("valid-content"));
      o.dispatch({
        commandId: randomUUID(),
        command: { type: "thread.sendMessage", threadId: "t", messageId: "m1", text: "", resources: [valid] },
      });
      s.materialize(valid);
    }

    // Both initial sweep and subsequent periodic sweep must issue 0 deletions against unknown files
    const first = s.sweep(Date.now());
    const periodic = s.sweep(Date.now() + 1000);
    for (const res of [first, periodic]) {
      assert.equal(
        res.removed.some((p) => p.includes("unknown-") || p.endsWith("f".repeat(64))),
        false,
        `${scenario}: unknown files must never be removed`,
      );
      assert.equal(res.preservedUnknown.length, 5, `${scenario}: all 5 unknown entries reported for diagnostics`);
    }
    for (const file of unknown) {
      assert.equal(readFileSync(file, "utf8"), `keep:${file}`, `${scenario}: ${file} must remain untouched`);
    }
  }

  // 2. Expired draft mixed with unknown files: only the expired draft is removed; all unknown files remain intact
  {
    const { s, o } = setup(t);
    const unknown = seedUnknownResourceFiles(s.root, o.environmentId);
    const draft = await s.save("expiring.txt", "text/plain", Buffer.from("expire-me"));
    const stagedPath = s.stagingPath(draft);
    const result = s.sweep(Date.now() + 2 * STAGE_TTL);
    assert.equal(existsSync(stagedPath), false, "expired draft removed");
    assert.deepEqual(result.removed, [`staging/${draft.inputId}`]);
    assert.equal(result.preservedUnknown.length, 5);
    for (const file of unknown) assert.equal(readFileSync(file, "utf8"), `keep:${file}`);
  }

  // 3. save() and stageArtifact() record exact staging id before disk write and clear it atomically on commit
  {
    const { s, db } = setup(t);
    let saveCalls = 0;
    let sawSavePending = false;
    const saved = await s.save("window.txt", "text/plain", Buffer.from("w"), () => {
      saveCalls++;
      if (saveCalls === 3) {
        const pending = readPendingResourceRemovals(db);
        sawSavePending = (pending.staging?.length ?? 0) === 1;
      }
    });
    assert.equal(sawSavePending, true, "save() records pending staging id before commit transaction");
    assert.equal(
      db.prepare("SELECT value FROM host_meta WHERE key = ?").get(PENDING_RESOURCE_REMOVALS_META_KEY),
      undefined,
    );
    assert.equal(existsSync(s.stagingPath(saved)), true);

    let stageCalls = 0;
    let sawStagePending = false;
    s.stageArtifact(Buffer.from("art"), "host", () => {
      stageCalls++;
      if (stageCalls === 2) {
        const pending = readPendingResourceRemovals(db);
        sawStagePending = (pending.staging?.length ?? 0) === 1;
      }
    });
    assert.equal(sawStagePending, true, "stageArtifact() records pending staging id before commit transaction");
    assert.equal(
      db.prepare("SELECT value FROM host_meta WHERE key = ?").get(PENDING_RESOURCE_REMOVALS_META_KEY),
      undefined,
    );
  }

  // 4. Aborted artifact revise leaves exact artifactRevisions + new blob in pending_resource_removals; sweep cleans only the aborted revision
  {
    const { s, o, db, rpc, part } = setup(t);
    const unknown = seedUnknownResourceFiles(s.root, o.environmentId);
    const rev1 = await rpc["artifacts.create"]({
      commandId: randomUUID(),
      threadId: "t",
      title: "doc",
      kind: "html",
      draft: { entryPath: "index.html", entries: [part("index.html", "v1")] },
    });
    const draft2 = { entryPath: "index.html", entries: [part("index.html", "v2-aborted")] };
    assert.throws(
      () =>
        s.publish(
          {
            commandId: randomUUID(),
            artifactId: rev1.artifactId,
            expectedHeadRevisionId: rev1.revisionId,
            draft: draft2,
          },
          o.identity("host", {}),
          "user",
          () => {
            throw new Error("simulated-crash-before-dispatch");
          },
        ),
      /simulated-crash-before-dispatch/,
    );
    const pending = readPendingResourceRemovals(db);
    assert.equal(pending.artifactRevisions?.length, 1);
    assert.equal(pending.blobs?.length, 1);
    const abortedPair = pending.artifactRevisions![0]!;
    const abortedDir = join(s.root, "artifacts", ...abortedPair.split("/"));
    assert.equal(existsSync(abortedDir), true);

    const res = s.sweep();
    assert.equal(existsSync(abortedDir), false, "aborted revision directory is cleaned");
    assert.equal(res.removed.includes(`artifacts/${abortedPair}`), true);
    assert.equal(s.read(rev1).toString(), "v1", "committed rev1 remains intact");
    assert.equal(
      db.prepare("SELECT value FROM host_meta WHERE key = ?").get(PENDING_RESOURCE_REMOVALS_META_KEY),
      undefined,
    );
    for (const file of unknown) assert.equal(readFileSync(file, "utf8"), `keep:${file}`);
  }
});

test("R1-2 (A-01): expiring staged-only draft never deletes a same-digest blob file on disk while deleted materialized resources still clean their blobs", async (t) => {
  // 1. Old DB has only a staged draft + blobs metadata row; disk already holds a newer committed blob with the same digest
  {
    const { s, o, db } = setup(t);
    const body = Buffer.from("shared-payload-committed-later");
    const draft = await s.save("draft.txt", "text/plain", body);
    const stagedPath = s.stagingPath(draft);
    const blobPath = join(s.root, "blobs", o.environmentId, draft.blobDigest);
    assert.equal(existsSync(stagedPath), true);
    assert.equal(existsSync(blobPath), false, "save() only writes staging/, not blobs/");

    // Simulate newer disk state holding the materialized blob file with the exact same digest
    mkdirSync(join(blobPath, ".."), { recursive: true });
    writeFileSync(blobPath, body);

    const res = s.sweep(Date.now() + 2 * STAGE_TTL);
    assert.equal(existsSync(stagedPath), false, "expired staging file is removed");
    assert.equal(db.prepare("SELECT count(*) n FROM user_inputs").get()?.n, 0);
    assert.equal(db.prepare("SELECT count(*) n FROM blobs").get()?.n, 0);
    assert.deepEqual(res.removed, [`staging/${draft.inputId}`], "0 deletion attempts against blobs/<env>/<digest>");
    assert.equal(readFileSync(blobPath).equals(body), true, "same-digest disk blob stays intact");
    assert.equal(
      res.preservedUnknown.includes(`blobs/${o.environmentId}/${draft.blobDigest}`),
      true,
      "unmaterialized same-digest disk blob is reported in preservedUnknown",
    );
  }

  // 2. Materialized committed user_input, workspace_snapshot, and artifact still delete their disk blobs when collected
  {
    const { s, o, send, complete, drop, create } = setup(t);
    const committedInput = await s.save("committed.txt", "text/plain", Buffer.from("input-bytes"));
    send([committedInput], "m-in");
    const inputBlobPath = join(s.root, "blobs", o.environmentId, committedInput.blobDigest);
    assert.equal(existsSync(inputBlobPath), true);

    const w = o.readModel.requireWorkspace(o.readModel.thread("t")!.workspaceId);
    mkdirSync(w.path, { recursive: true });
    writeFileSync(join(w.path, "snap.txt"), "snap-bytes");
    const snapDigest = digestOf(Buffer.from("snap-bytes"));
    complete();
    send(
      [
        {
          kind: "workspace_file",
          name: "snap.txt",
          environmentId: o.environmentId,
          workspaceId: w.id,
          repoPath: "snap.txt",
          size: 10,
          mime: "text/plain",
        },
      ],
      "m-snap",
    );
    const snapBlobPath = join(s.root, "blobs", o.environmentId, snapDigest);
    assert.equal(existsSync(snapBlobPath), true);

    const artRef = await create("artifact-bytes");
    const artDigest = digestOf(Buffer.from("artifact-bytes"));
    const artBlobPath = join(s.root, "blobs", o.environmentId, artDigest);
    assert.equal(existsSync(artBlobPath), true);

    complete();
    drop();
    const res = s.sweep(Date.now() + 2 * STAGE_TTL);
    assert.equal(existsSync(inputBlobPath), false, "deleted committed user_input blob cleaned");
    assert.equal(existsSync(snapBlobPath), false, "deleted workspace_snapshot blob cleaned");
    assert.equal(existsSync(artBlobPath), false, "deleted artifact blob cleaned");
    assert.equal(existsSync(join(s.root, "artifacts", artRef.artifactId)), false);
    assert.equal(res.removed.includes(`blobs/${o.environmentId}/${committedInput.blobDigest}`), true);
    assert.equal(res.removed.includes(`blobs/${o.environmentId}/${snapDigest}`), true);
    assert.equal(res.removed.includes(`blobs/${o.environmentId}/${artDigest}`), true);
  }
});

test("R1-3 (A-01): failed artifact publish never deletes pre-existing unknown blobs or untouched entries in multi-entry publishes", async (t) => {
  // 1. Pre-existing unknown blob on disk (verified in preservedUnknown) -> publish reuses it and fails before creating revision dir -> 0 deletions on that blob
  {
    const { s, o, db, part } = setup(t);
    const existingBytes = Buffer.from("pre-existing-unknown-blob");
    const existingDigest = digestOf(existingBytes);
    const existingBlobPath = join(s.root, "blobs", o.environmentId, existingDigest);
    mkdirSync(join(existingBlobPath, ".."), { recursive: true });
    writeFileSync(existingBlobPath, existingBytes);

    const before = s.sweep();
    assert.equal(before.preservedUnknown.includes(`blobs/${o.environmentId}/${existingDigest}`), true);

    // Block artifacts directory with a regular file so publish fails right after reusing existingBlobPath and before creating revision dir
    writeFileSync(join(s.root, "artifacts"), "not-a-dir");
    const draft = { entryPath: "index.html", entries: [part("index.html", "pre-existing-unknown-blob")] };
    assert.throws(
      () =>
        s.publish(
          { commandId: randomUUID(), threadId: "t", title: "blocked", kind: "html", draft },
          o.identity("host", {}),
        ),
      /ENOTDIR|unsafe resource directory/,
    );
    const pending = readPendingResourceRemovals(db);
    assert.equal(
      pending.blobs?.includes(existingDigest) ?? false,
      false,
      "pre-existing unknown blob must NOT be registered in pending_resource_removals.blobs",
    );

    // Restore artifacts dir (remove blocker) and sweep -> existingBlobPath is still 100% untouched & preservedUnknown
    rmSync(join(s.root, "artifacts"));
    const after = s.sweep();
    assert.equal(after.removed.includes(`blobs/${o.environmentId}/${existingDigest}`), false);
    assert.equal(readFileSync(existingBlobPath).equals(existingBytes), true);
    assert.equal(after.preservedUnknown.includes(`blobs/${o.environmentId}/${existingDigest}`), true);
  }

  // 2. Multi-entry publish fails on entry 1 (corrupt pre-existing file) -> untouched entry 2's pre-existing blob is never registered or deleted
  {
    const { s, o, db, part } = setup(t);
    const entry1Bytes = Buffer.from("entry-one-body");
    const entry2Bytes = Buffer.from("entry-two-body");
    const entry1Digest = digestOf(entry1Bytes);
    const entry2Digest = digestOf(entry2Bytes);
    const blob1Path = join(s.root, "blobs", o.environmentId, entry1Digest);
    const blob2Path = join(s.root, "blobs", o.environmentId, entry2Digest);
    mkdirSync(join(blob1Path, ".."), { recursive: true });
    // Entry 1 has mismatched bytes on disk so publish() throws on entry 1 before ever reaching entry 2
    writeFileSync(blob1Path, "corrupted-1234");
    writeFileSync(blob2Path, entry2Bytes);

    const draft = {
      entryPath: "a.html",
      entries: [part("a.html", "entry-one-body"), part("b.css", "entry-two-body")],
    };
    assert.throws(
      () =>
        s.publish(
          { commandId: randomUUID(), threadId: "t", title: "multi-fail", kind: "html", draft },
          o.identity("host", {}),
        ),
      /digest mismatch/,
    );
    const pending = readPendingResourceRemovals(db);
    assert.equal(pending.blobs?.includes(entry1Digest) ?? false, false);
    assert.equal(pending.blobs?.includes(entry2Digest) ?? false, false);
    assert.equal(pending.artifactRevisions?.length ?? 0, 0);

    const after = s.sweep();
    assert.deepEqual(after.removed, []);
    assert.equal(readFileSync(blob2Path).equals(entry2Bytes), true, "untouched entry 2 blob stays intact");
    assert.equal(after.preservedUnknown.includes(`blobs/${o.environmentId}/${entry2Digest}`), true);
  }
});

test("R1-4 (A-01): orphaned artifact sweep deletes only known DB revisions and preserves unknown newer revisions on disk", async (t) => {
  const { s, drop, create } = setup(t);
  const r1 = await create("rev-1-body");
  const r1Dir = join(s.root, "artifacts", r1.artifactId, r1.revisionId);
  const unknownRevId = randomUUID();
  const r2File = join(s.root, "artifacts", r1.artifactId, unknownRevId, "index.html");
  mkdirSync(join(r2File, ".."), { recursive: true });
  writeFileSync(r2File, "newer-unknown-revision-body");

  // Before deleting thread: R2 is detected as unknown under the live artifact
  const beforeDrop = s.sweep();
  assert.equal(beforeDrop.preservedUnknown.includes(`artifacts/${r1.artifactId}/${unknownRevId}`), true);
  assert.equal(existsSync(r1Dir), true);

  // After deleting thread: sweep removes ONLY R1; R2 is untouched and still reported in preservedUnknown
  drop();
  const afterDrop = s.sweep();
  assert.equal(existsSync(r1Dir), false, "known orphaned revision R1 is removed");
  assert.equal(afterDrop.removed.includes(`artifacts/${r1.artifactId}/${r1.revisionId}`), true);
  assert.equal(afterDrop.removed.includes(`artifacts/${r1.artifactId}`), false);
  assert.equal(readFileSync(r2File, "utf8"), "newer-unknown-revision-body", "unknown revision R2 stays intact");
  assert.equal(
    afterDrop.preservedUnknown.includes(`artifacts/${r1.artifactId}/${unknownRevId}`),
    true,
    "preserved unknown revision R2 remains reported in preservedUnknown",
  );
});

test("R2-1 (A-01): parent artifact directory cleanup uses atomic non-recursive rmdir for empty dirs and legacy entries", async (t) => {
  // 1. Orphaned artifact with only known R1 removes R1 and its now-empty parent directory
  {
    const { s, drop, create } = setup(t);
    const r1 = await create("only-known-rev");
    const parentDir = join(s.root, "artifacts", r1.artifactId);
    const r1Dir = join(parentDir, r1.revisionId);
    assert.equal(existsSync(r1Dir), true);

    drop();
    const after = s.sweep();
    assert.equal(after.removed.includes(`artifacts/${r1.artifactId}/${r1.revisionId}`), true);
    assert.equal(existsSync(r1Dir), false);
    assert.equal(existsSync(parentDir), false, "empty parent artifact dir is atomically removed");
  }

  // 2. Legacy `pending_resource_removals.artifacts` entry removes empty dir and keeps non-empty dir intact
  {
    const { s, db } = setup(t);
    const emptyId = randomUUID();
    const nonEmptyId = randomUUID();
    const unknownRevId = randomUUID();
    const emptyDir = join(s.root, "artifacts", emptyId);
    const nonEmptyDir = join(s.root, "artifacts", nonEmptyId);
    const unknownFile = join(nonEmptyDir, unknownRevId, "index.html");
    mkdirSync(emptyDir, { recursive: true });
    mkdirSync(join(unknownFile, ".."), { recursive: true });
    writeFileSync(unknownFile, "concurrent-restored-rev");

    db.prepare("INSERT OR REPLACE INTO host_meta (key, value) VALUES (?, ?)").run(
      "pending_resource_removals",
      JSON.stringify({ artifacts: [emptyId, nonEmptyId] }),
    );

    const after = s.sweep();
    assert.equal(existsSync(emptyDir), false, "empty legacy artifact dir is removed");
    assert.equal(after.removed.includes(`artifacts/${emptyId}`), true);
    assert.equal(after.removed.includes(`artifacts/${nonEmptyId}`), false);
    assert.equal(readFileSync(unknownFile, "utf8"), "concurrent-restored-rev");
    assert.equal(after.preservedUnknown.includes(`artifacts/${nonEmptyId}/${unknownRevId}`), true);
  }
});

test("R1-5 (A-01): sweep aborts before any deletion when artifact head, parent chain, annotation, or active preview_session points to a missing revision", async (t) => {
  // 1. Live thread-owned artifact (no items/queue/pin refs) whose head_revision_id row is missing
  {
    const { s, o, db, rpc, part } = setup(t);
    const ref = await rpc["artifacts.create"]({
      commandId: randomUUID(),
      threadId: "t",
      title: "dangling-head",
      kind: "html",
      draft: {
        entryPath: "index.html",
        entries: [part("index.html", "<h1>head</h1>"), part("style.css", "body{}")],
      },
    });
    const manifest = s.manifest(ref.manifestId);
    db.exec("PRAGMA foreign_keys = OFF");
    db.prepare("DELETE FROM artifact_revisions WHERE id = ?").run(ref.revisionId);
    db.exec("PRAGMA foreign_keys = ON");

    assert.throws(
      () => s.sweep(Date.now() + 2 * STAGE_TTL),
      (err: unknown) => err instanceof EnvironmentIntegrityError && /head_revision_id.*missing/.test(err.message),
    );
    assert.equal(db.prepare("SELECT count(*) n FROM manifests").get()?.n, 1, "manifest row preserved");
    assert.equal(db.prepare("SELECT count(*) n FROM blobs").get()?.n, 2, "all blob rows preserved");
    for (const entry of manifest.entries) {
      assert.equal(existsSync(join(s.root, "blobs", o.environmentId, entry.blobDigest)), true);
    }
  }

  // 2. Dangling parent_revision_id in a 2-revision artifact
  {
    const { s, o, db, rpc, part } = setup(t);
    const rev1 = await rpc["artifacts.create"]({
      commandId: randomUUID(),
      threadId: "t",
      title: "chain",
      kind: "html",
      draft: { entryPath: "index.html", entries: [part("index.html", "v1")] },
    });
    const rev2 = await rpc["artifacts.revise"]({
      commandId: randomUUID(),
      artifactId: rev1.artifactId,
      expectedHeadRevisionId: rev1.revisionId,
      draft: { entryPath: "index.html", entries: [part("index.html", "v2")] },
    });
    const r1Digest = digestOf(Buffer.from("v1"));
    db.exec("PRAGMA foreign_keys = OFF");
    db.prepare("DELETE FROM artifact_revisions WHERE id = ?").run(rev1.revisionId);
    db.exec("PRAGMA foreign_keys = ON");

    assert.throws(
      () => s.sweep(Date.now() + 2 * STAGE_TTL),
      (err: unknown) => err instanceof EnvironmentIntegrityError && /parent_revision_id.*missing/.test(err.message),
    );
    assert.equal(db.prepare("SELECT count(*) n FROM manifests").get()?.n, 2);
    assert.equal(db.prepare("SELECT count(*) n FROM blobs").get()?.n, 2);
    assert.equal(existsSync(join(s.root, "blobs", o.environmentId, r1Digest)), true);
    assert.equal(s.revision(rev2.artifactId, rev2.revisionId).parentRevisionId, rev1.revisionId);
  }

  // 3. Dangling annotations.revision_id
  {
    const { s, o, db, rpc, part } = setup(t);
    const rev1 = await rpc["artifacts.create"]({
      commandId: randomUUID(),
      threadId: "t",
      title: "annotated",
      kind: "html",
      draft: { entryPath: "index.html", entries: [part("index.html", "note-v1")] },
    });
    const rev2 = await rpc["artifacts.revise"]({
      commandId: randomUUID(),
      artifactId: rev1.artifactId,
      expectedHeadRevisionId: rev1.revisionId,
      draft: { entryPath: "index.html", entries: [part("index.html", "note-v2")] },
    });
    const now = Date.now();
    db.prepare("INSERT INTO annotations VALUES(?,?,?,?,?,?,?,?,?,?,?)").run(
      randomUUID(),
      o.environmentId,
      rev1.artifactId,
      rev1.revisionId,
      "index.html",
      JSON.stringify({ line: 1 }),
      "keep",
      "user",
      "open",
      now,
      now,
    );
    db.exec("PRAGMA foreign_keys = OFF");
    db.prepare("DELETE FROM artifact_revisions WHERE id = ?").run(rev1.revisionId);
    db.prepare("UPDATE artifact_revisions SET parent_revision_id = NULL WHERE id = ?").run(rev2.revisionId);
    db.exec("PRAGMA foreign_keys = ON");

    assert.throws(
      () => s.sweep(now + 2 * STAGE_TTL),
      (err: unknown) =>
        err instanceof EnvironmentIntegrityError && /annotation.*missing artifact_revision/.test(err.message),
    );
    assert.equal(db.prepare("SELECT count(*) n FROM manifests").get()?.n, 2);
    assert.equal(db.prepare("SELECT count(*) n FROM blobs").get()?.n, 2);
  }

  // 4. Dangling active (unrevoked, unexpired) preview_sessions.revision_id
  {
    const { s, o, db, rpc, part } = setup(t);
    const rev1 = await rpc["artifacts.create"]({
      commandId: randomUUID(),
      threadId: "t",
      title: "previewed",
      kind: "html",
      draft: { entryPath: "index.html", entries: [part("index.html", "prev-v1")] },
    });
    const rev2 = await rpc["artifacts.revise"]({
      commandId: randomUUID(),
      artifactId: rev1.artifactId,
      expectedHeadRevisionId: rev1.revisionId,
      draft: { entryPath: "index.html", entries: [part("index.html", "prev-v2")] },
    });
    const now = Date.now();
    db.prepare("INSERT INTO preview_sessions VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)").run(
      randomUUID(),
      o.environmentId,
      randomUUID(),
      randomUUID(),
      "user",
      rev1.artifactId,
      rev1.revisionId,
      "https://preview.invalid",
      "a".repeat(64),
      "[]",
      now + 60_000,
      null,
      now,
    );
    db.exec("PRAGMA foreign_keys = OFF");
    db.prepare("DELETE FROM artifact_revisions WHERE id = ?").run(rev1.revisionId);
    db.prepare("UPDATE artifact_revisions SET parent_revision_id = NULL WHERE id = ?").run(rev2.revisionId);
    db.exec("PRAGMA foreign_keys = ON");

    assert.throws(
      () => s.sweep(now),
      (err: unknown) =>
        err instanceof EnvironmentIntegrityError && /preview_session.*missing artifact_revision/.test(err.message),
    );
    assert.equal(db.prepare("SELECT count(*) n FROM manifests").get()?.n, 2);
    assert.equal(db.prepare("SELECT count(*) n FROM blobs").get()?.n, 2);
  }
});

test("recording pins snapshot bytes, ignores CommonMark code and maps materialized images back to their revision", async (t) => {
  const { recordAssets } = await import("../sessions/recordAssets.ts");
  const { s, o, run, complete, drop, db } = setup(t);
  const w = o.readModel.requireWorkspace(o.readModel.thread("t")!.workspaceId);
  mkdirSync(w.path, { recursive: true });
  writeFileSync(join(w.path, "shot.png"), PNG);
  writeFileSync(join(w.path, "ignore.png"), PNG);
  run({ type: "thread.sendMessage", threadId: "t", messageId: "m", text: "show" });
  const turnId = o.readModel.activeTurn("t")!.id;
  const ref = s.saveImageSync({ threadId: "t", turnId }, "shot", PNG)!;
  assert.equal(ref.blobDigest, s.manifest(ref.manifestId).entries[0]!.blobDigest);
  const { blobDigest: _digest, ...legacy } = ref;
  assert.deepEqual(s.read(legacy), PNG);
  assert.throws(() => s.read({ ...ref, blobDigest: "f".repeat(64) }));
  const path = s.pathOf(ref);
  const text = [
    "`![skip](ignore.png)`",
    "~~~",
    "![skip](ignore.png)",
    "~~~",
    "![shot](shot.png)",
    "![tool](" + path + ")",
  ].join("\n");
  const content = recordAssets(s.assets, "t", turnId, text);
  assert.equal(content.resources?.length, 2);
  assert.deepEqual(content.resources?.[1], ref);
  assert.equal(s.assets.resolve(path, { threadId: "t" }).kind, "error");
  run({
    type: "item.record",
    threadId: "t",
    turnId,
    itemId: "answer",
    content: { kind: "assistant_message", text, ...content },
  });
  complete();
  rmSync(join(w.path, "shot.png"));
  run({
    type: "thread.fork",
    threadId: "fork",
    sourceThreadId: "t",
    throughTurnId: turnId,
    title: "fork",
    asChild: false,
    conversations: [],
  });
  drop();
  s.sweep(Date.now() + 2 * STAGE_TTL);
  assert.equal(db.prepare("SELECT count(*) n FROM resource_pins WHERE thread_id='fork'").get()?.n, 2);
  assert.deepEqual(s.read(content.resources![0]!), PNG);
  assert.ok(s.previewFile("fork", ref));
  assert.equal(s.ids().length, 1);
});

function collectStrings(value: unknown, out: string[] = []): string[] {
  if (typeof value === "string") {
    out.push(value);
  } else if (Array.isArray(value)) {
    for (const item of value) collectStrings(item, out);
  } else if (value && typeof value === "object") {
    for (const v of Object.values(value)) collectStrings(v, out);
  }
  return out;
}

const UUID_PATTERN = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

test("large images and images:false return a UUID-free file descriptor without localPath (M9)", async (t) => {
  const { VisualDelivery } = await import("../harnesses/visualDelivery.ts");
  const { s, send } = setup(t);
  const small = await s.save("small.png", "image/png", PNG);
  const bytes = Buffer.alloc(IMAGE_MAX_BYTES + 1);
  PNG.copy(bytes);
  const large = await s.save("large.png", "image/png", bytes);
  send([small, large]);
  const delivery = new VisualDelivery(s);

  const unsupported = delivery.view(s.assets.authorize(small), {
    threadId: "t",
    nativeThreadId: "session",
    images: false,
  });
  const smallHandle = s.formatShortRef(small)!;
  assert.deepEqual(unsupported, {
    ref: smallHandle,
    uri: smallHandle,
    status: "file",
    mime: "image/png",
    size: PNG.length,
    reason: "images_unsupported",
  });
  assert.equal("localPath" in unsupported, false);
  for (const str of collectStrings(unsupported)) {
    assert.doesNotMatch(str, UUID_PATTERN);
  }

  const oversized = delivery.view(s.assets.authorize(large), { threadId: "t", nativeThreadId: "session" });
  const largeHandle = s.formatShortRef(large)!;
  assert.deepEqual(oversized, {
    ref: largeHandle,
    uri: largeHandle,
    status: "file",
    mime: "image/png",
    size: bytes.length,
    reason: "cannot_inline_image",
  });
  assert.equal("localPath" in oversized, false);
  for (const str of collectStrings(oversized)) {
    assert.doesNotMatch(str, UUID_PATTERN);
  }
});

test("manifest members stay distinct for preview, local access, download and delivery", async (t) => {
  const { s, run, o, rpc, part } = setup(t);
  const { formatAssetUri, assetIdentityOf } = await import("@suco/protocol");
  const { recordAssets } = await import("../sessions/recordAssets.ts");
  run({ type: "thread.sendMessage", threadId: "t", messageId: "m", text: "show" });
  const turnId = o.readModel.activeTurn("t")!.id;
  const root = await rpc["artifacts.create"]({
    threadId: "t",
    commandId: randomUUID(),
    kind: "html",
    title: "page",
    draft: {
      entryPath: "index.html",
      entries: [
        part("index.html", "entry"),
        { path: "img/shot.png", upload: s.stageArtifact(PNG, "host"), mime: "image/png" },
      ],
    },
  });
  const uri = formatAssetUri(root) + "/img/shot.png";
  const path = join(s.root, "artifacts", root.artifactId, root.revisionId, "img/shot.png");
  const text = "[page](" + formatAssetUri(root) + ")\n\n![shot](" + uri + ")\n\n![shot](" + path + ")";
  const content = recordAssets(s.assets, "t", turnId, text);
  assert.deepEqual(content.embeddedAssets, [1, 2]);
  assert.deepEqual(recordAssets(s.assets, "t", turnId, "see [linked](" + uri + ")").embeddedAssets, []);
  assert.deepEqual(recordAssets(s.assets, "t", turnId, "[linked](" + uri + ")").embeddedAssets, [0]);
  const shot = content.resources![1]!;
  assert.equal(shot.mime, "image/png");
  assert.equal(shot.size, PNG.byteLength);
  assert.equal(formatAssetUri(shot), uri);
  assert.notEqual(assetIdentityOf(root), assetIdentityOf(shot));
  assert.deepEqual(content.resources![2], shot);
  assert.deepEqual(s.content({ ref: shot, purpose: "download" }).bytes, PNG);
  assert.deepEqual(s.previewFile("t", shot)?.read(0, 100), PNG);
  const local = s.resolveLocal(shot, () => {});
  assert.equal(local.ok && local.path, realpathSync.native(path));
  run({
    type: "item.record",
    threadId: "t",
    turnId,
    itemId: "a",
    content: { kind: "assistant_message", text, ...content },
  });
  // Formal deliverables fold per artifact_id (one entry per artifact, never duplicated by member references).
  assert.deepEqual(o.readModel.outputResources("t", { turnId }).map(formatAssetUri), [formatAssetUri(root)]);
  assert.throws(() => s.read({ ...shot, memberPath: "index.html" } as ResourceRef));
});

function flipUuidHex(id: string, positions: number[]) {
  const chars = [...id];
  for (const pos of positions) {
    const ch = chars[pos]!;
    chars[pos] = ch === "a" ? "b" : "a";
  }
  return chars.join("");
}

test("artifact URI and short-handle resolution classifies errors honestly and rejects UUID typos without fuzzy recovery (P3 & P5a)", async (t) => {
  const { formatAssetUri, formatShortRefHandle, parseAssetLocator } = await import("@suco/protocol");
  const { recordAssets, summaryWithAssetUris } = await import("../sessions/recordAssets.ts");
  const { s, run, o, rpc, db } = setup(t);
  run({
    type: "thread.create",
    threadId: "other",
    projectId: null,
    title: "other",
    model: { provider: "codex", model: "m", effort: null, speed: null, ultracode: false },
    permissionMode: "ask",
  });
  run({ type: "thread.sendMessage", threadId: "t", messageId: "m1", text: "publish" });
  const turnId = o.readModel.activeTurn("t")!.id;

  const v1 = await rpc["artifacts.create"]({
    threadId: "t",
    commandId: randomUUID(),
    kind: "image",
    title: "shot",
    draft: {
      entryPath: "shot.png",
      entries: [{ path: "shot.png", upload: s.stageArtifact(PNG, "host"), mime: "image/png" }],
    },
  });
  const v2 = await rpc["artifacts.revise"]({
    artifactId: v1.artifactId,
    expectedHeadRevisionId: v1.revisionId,
    commandId: randomUUID(),
    draft: {
      entryPath: "shot.png",
      entries: [{ path: "shot.png", upload: s.stageArtifact(PNG, "host"), mime: "image/png" }],
    },
  });
  const artB = await rpc["artifacts.create"]({
    threadId: "t",
    commandId: randomUUID(),
    kind: "image",
    title: "other-shot",
    draft: {
      entryPath: "b.png",
      entries: [{ path: "b.png", upload: s.stageArtifact(PNG, "host"), mime: "image/png" }],
    },
  });

  const v1Short = s.formatShortRef(v1)!;
  const v2Short = s.formatShortRef(v2)!;
  assert.match(v1Short, /^suco:\/\/ref\/\d+-\d$/);
  assert.match(v2Short, /^suco:\/\/ref\/\d+-\d$/);

  // Nonexistent artifact / revision -> invalid_reference; missing member path on existing authorized artifact -> resource_missing
  assert.deepEqual(s.assets.resolve(`suco://artifact/${randomUUID()}/${randomUUID()}`, { threadId: "t", turnId }), {
    kind: "error",
    reason: "invalid_reference",
  });
  assert.deepEqual(s.assets.resolve(`suco://artifact/${v1.artifactId}/${randomUUID()}`, { threadId: "t", turnId }), {
    kind: "error",
    reason: "invalid_reference",
  });
  assert.deepEqual(s.assets.resolve(`${formatAssetUri(v1)}/missing.png`, { threadId: "t", turnId }), {
    kind: "error",
    reason: "resource_missing",
  });
  assert.deepEqual(s.assets.resolve(`${v1Short}/missing.png`, { threadId: "t", turnId }), {
    kind: "error",
    reason: "resource_missing",
  });

  // Short handle resolution succeeds for owned artifact (root and member path), rejects bad Damm check digit & unknown serial.
  const resolvedShort = s.assets.resolve(v1Short, { threadId: "t", turnId });
  assert.equal(resolvedShort.kind, "resolved");
  if (resolvedShort.kind === "resolved") assert.deepEqual(resolvedShort.ref, v1);
  const resolvedEntryPath = s.assets.resolve(`${v1Short}/shot.png`, { threadId: "t", turnId });
  assert.equal(resolvedEntryPath.kind, "resolved");
  if (resolvedEntryPath.kind === "resolved") assert.deepEqual(resolvedEntryPath.ref, v1);
  // Multi-file artifact preserves explicit non-entry memberPath via short handle.
  const bundle = await rpc["artifacts.create"]({
    threadId: "t",
    commandId: randomUUID(),
    kind: "html",
    title: "bundle",
    draft: {
      entryPath: "index.html",
      entries: [
        { path: "index.html", upload: s.stageArtifact(Buffer.from("<p>hi</p>"), "host"), mime: "text/html" },
        { path: "img/shot.png", upload: s.stageArtifact(PNG, "host"), mime: "image/png" },
      ],
    },
  });
  const bundleShort = s.formatShortRef(bundle)!;
  const resolvedMember = s.assets.resolve(`${bundleShort}/img/shot.png`, { threadId: "t", turnId });
  assert.equal(resolvedMember.kind, "resolved");
  if (resolvedMember.kind === "resolved" && resolvedMember.ref.kind === "artifact_revision") {
    assert.equal(resolvedMember.ref.memberPath, "img/shot.png");
  }
  const parsedV1 = parseAssetLocator(v1Short);
  assert.equal(parsedV1.kind, "suco_ref");
  if (parsedV1.kind === "suco_ref") {
    const badCheck = `suco://ref/${parsedV1.serial}-${(parsedV1.check + 1) % 10}`;
    assert.deepEqual(s.assets.resolve(badCheck, { threadId: "t", turnId }), {
      kind: "error",
      reason: "invalid_reference",
    });
  }
  assert.deepEqual(s.assets.resolve(formatShortRefHandle(999_999), { threadId: "t", turnId }), {
    kind: "error",
    reason: "invalid_reference",
  });

  // P5a: 1-char and 2-char UUID typos are NEVER fuzzily recovered (always invalid_reference)
  const typo1ArtUri = `suco://artifact/${flipUuidHex(v1.artifactId, [0])}/${v1.revisionId}`;
  assert.deepEqual(s.assets.resolve(typo1ArtUri, { threadId: "t", turnId }), {
    kind: "error",
    reason: "invalid_reference",
  });
  const typo2RevUri = `suco://artifact/${v1.artifactId}/${flipUuidHex(v1.revisionId, [0, 1])}`;
  assert.deepEqual(s.assets.resolve(typo2RevUri, { threadId: "t", turnId }), {
    kind: "error",
    reason: "invalid_reference",
  });

  // recordAssets binds exact short handles, and summaryWithAssetUris rewrites markdown links, images, bare handles, and autolinks
  const mixedText = `![shot](${v1Short})\n[open](${v1Short})\n${v1Short}\n<${v1Short}>`;
  const rec = recordAssets(s.assets, "t", turnId, mixedText);
  assert.equal(rec.resources?.length, 1);
  assert.deepEqual(rec.resources?.[0], v1);
  assert.deepEqual(rec.assetTargets, [v1Short]);
  const canonicalV1 = formatAssetUri(v1);
  assert.equal(
    summaryWithAssetUris({ text: mixedText, ...rec }),
    `![shot](${canonicalV1})\n[open](${canonicalV1})\n${canonicalV1}\n<${canonicalV1}>`,
  );

  // Security boundaries:
  // 1) Cross-thread access is forbidden for BOTH canonical URIs and short handles when neither owned nor pinned
  assert.deepEqual(s.assets.resolve(formatAssetUri(v1), { threadId: "other" }), {
    kind: "error",
    reason: "outside_scope",
  });
  assert.deepEqual(s.assets.resolve(v1Short, { threadId: "other" }), {
    kind: "error",
    reason: "outside_scope",
  });
  // recordAssets on an unrelated thread must never create a pin from an unauthorized handle or URI,
  // while preserving honest failedAssets classification (S2) without leaking resource metadata.
  run({ type: "thread.sendMessage", threadId: "other", messageId: "m-other-unauth", text: "probe" });
  const otherTurnId = o.readModel.activeTurn("other")!.id;
  assert.deepEqual(
    recordAssets(s.assets, "other", otherTurnId, `![leak](${v1Short}) ![leak2](${formatAssetUri(v1)})`),
    {
      failedAssets: [
        { target: v1Short, reason: "outside_scope" },
        { target: formatAssetUri(v1), reason: "outside_scope" },
      ],
    },
  );
  // 2) Cross-artifact pairing (artB.artifactId + v1.revisionId) is rejected as invalid_reference
  assert.deepEqual(s.assets.resolve(`suco://artifact/${artB.artifactId}/${v1.revisionId}`, { threadId: "t", turnId }), {
    kind: "error",
    reason: "invalid_reference",
  });
  // 3) Non-owner thread with v1 pinned can resolve v1 (both URI and short handle), but NEVER unpinned v2
  run({ type: "thread.sendMessage", threadId: "other", messageId: "m-other", text: "pin v1", resources: [v1] });
  const pinnedExact = s.assets.resolve(formatAssetUri(v1), { threadId: "other" });
  assert.equal(pinnedExact.kind, "resolved");
  const pinnedShort = s.assets.resolve(v1Short, { threadId: "other" });
  assert.equal(pinnedShort.kind, "resolved");
  assert.deepEqual(s.assets.resolve(formatAssetUri(v2), { threadId: "other" }), {
    kind: "error",
    reason: "outside_scope",
  });
  assert.deepEqual(s.assets.resolve(v2Short, { threadId: "other" }), {
    kind: "error",
    reason: "outside_scope",
  });
  // 4) Materialized disk path enforces thread authorization and rejects typo paths
  const badMaterialized = join(s.root, "artifacts", flipUuidHex(v1.artifactId, [0]), v1.revisionId, "shot.png");
  assert.deepEqual(s.assets.resolve(badMaterialized, { threadId: "t", turnId, record: true }), {
    kind: "error",
    reason: "outside_scope",
  });
  const v2Materialized = join(s.root, "artifacts", v2.artifactId, v2.revisionId, "shot.png");
  assert.deepEqual(s.assets.resolve(v2Materialized, { threadId: "other", record: true }), {
    kind: "error",
    reason: "outside_scope",
  });
  // 5) Corrupt manifest metadata maps to deterministic outside_scope (non-retryable) and invokes onError
  db.prepare("UPDATE manifests SET digest = ? WHERE id = ?").run("0".repeat(64), v2.manifestId);
  let loggedError: unknown = null;
  assert.deepEqual(
    s.assets.resolve(formatAssetUri(v2), {
      threadId: "t",
      turnId,
      onError: (err) => {
        loggedError = err;
      },
    }),
    { kind: "error", reason: "outside_scope" },
  );
  assert.ok(loggedError !== null);
});

test("outputs keep deliverable artifacts and exclude tool captures regardless of provider tool name or message reference", async (t) => {
  const { s, o, rpc, run, send } = setup(t);
  send([await s.save("input.png", "image/png", PNG)]);
  const threadId = "t";
  const turnId = o.readModel.activeTurn(threadId)!.id;
  run({ type: "turn.markStarted", threadId, turnId, nativeTurnId: "n", conversation: "c" });
  const outputs = async () => (await rpc["artifacts.outputs"]({ threadId })).map((row) => row.ref);
  const preview = await rpc["artifacts.create"]({
    commandId: randomUUID(),
    threadId,
    turnId,
    title: "preview",
    kind: "image",
    draft: {
      entryPath: "preview.png",
      entries: [{ path: "preview.png", upload: s.stageArtifact(PNG, "host"), mime: "image/png" }],
    },
  });
  const publishedImageParams = {
    commandId: randomUUID(),
    threadId,
    turnId,
    title: "diagram.png",
    kind: "image" as const,
    draft: {
      entryPath: "diagram.png",
      entries: [{ path: "diagram.png", upload: s.stageArtifact(PNG, "agent"), mime: "image/png" }],
    },
  };
  const publishedImage = s.publish(publishedImageParams, o.identity("agent", publishedImageParams), "agent");
  const tool = (
    itemId: string,
    call:
      | { kind: "other"; name: string; category?: "image"; input: Record<string, unknown> }
      | { kind: "mcp"; server: string; tool: string; input: Record<string, unknown> },
    status: "completed" | "failed" | "interrupted",
    role: "deliverable" | "capture" = "capture",
  ) => {
    const ref = s.saveImageSync({ threadId, turnId }, itemId, PNG, role)!;
    run({
      type: "item.record",
      threadId,
      turnId,
      itemId,
      content: {
        kind: "tool_call",
        tool: call,
        status,
        output: null,
        resources: [ref],
      },
    });
    return ref;
  };
  const viewCapture = tool("screen", { kind: "other", name: "view_image", category: "image", input: {} }, "completed");
  const mcpCapture = tool("cua", { kind: "mcp", server: "cua_mcp", tool: "screenshot", input: {} }, "completed");
  const failedDrawing = tool(
    "failed",
    { kind: "other", name: "image_generation", category: "image", input: {} },
    "failed",
    "capture",
  );
  const interruptedDrawing = tool(
    "interrupted",
    { kind: "other", name: "image_generation", category: "image", input: {} },
    "interrupted",
    "capture",
  );
  assert.deepEqual(await outputs(), []);
  assert.deepEqual(s.read(preview), PNG);
  assert.deepEqual(s.read(mcpCapture), PNG);
  assert.equal(s.artifact(mcpCapture.artifactId).role, "capture");
  assert.equal(s.revision(mcpCapture.artifactId, mcpCapture.revisionId).authorKind, "system");
  // Any completed tool whose adapter marks its output as `deliverable` enters outputs without tool-name hardcoding
  const drawing = tool(
    "drawing",
    { kind: "other", name: "image_generation", category: "image", input: {} },
    "completed",
    "deliverable",
  );
  const futureProviderMedia = tool(
    "future-gen",
    { kind: "other", name: "render_diagram", input: {} },
    "completed",
    "deliverable",
  );
  assert.equal(s.artifact(drawing.artifactId).role, "deliverable");
  assert.equal(s.revision(drawing.artifactId, drawing.revisionId).authorKind, "system");
  assert.deepEqual(await outputs(), [futureProviderMedia, drawing]);
  run({
    type: "item.record",
    threadId,
    turnId,
    itemId: "answer",
    content: {
      kind: "assistant_message",
      phase: "commentary",
      text: "look",
      resources: [viewCapture, mcpCapture, failedDrawing, interruptedDrawing, drawing, publishedImage, preview],
    },
  });
  assert.deepEqual(await outputs(), [drawing, publishedImage, preview, futureProviderMedia]);
  assert.deepEqual(s.read(viewCapture), PNG);
  assert.deepEqual(s.read(mcpCapture), PNG);
  run({
    type: "item.record",
    threadId,
    turnId,
    itemId: "answer",
    content: { kind: "assistant_message", text: "replaced" },
  });
  assert.deepEqual(await outputs(), [futureProviderMedia, drawing]);
});

test("capture artifacts refuse revision and cross-thread outputs stay stable across source deletion, rollback, sweep, and retraction", async (t) => {
  const { s, o, rpc, run, send, drop } = setup(t);
  send([await s.save("input.png", "image/png", PNG)]);
  const threadId = "t";
  const turnId = o.readModel.activeTurn(threadId)!.id;
  run({ type: "turn.markStarted", threadId, turnId, nativeTurnId: "n", conversation: "c" });

  // Captures are immutable single-revision observations and cannot be revised into deliverables
  const rawShot = s.saveImageSync({ threadId, turnId }, "image-1", PNG, "capture")!;
  run({
    type: "item.record",
    threadId,
    turnId,
    itemId: "shot-tool",
    content: {
      kind: "tool_call",
      tool: { kind: "mcp", server: "cua_mcp", tool: "screenshot", input: {} },
      status: "completed",
      output: null,
      resources: [rawShot],
    },
  });
  const reviseParams = {
    commandId: randomUUID(),
    artifactId: rawShot.artifactId,
    expectedHeadRevisionId: rawShot.revisionId,
    sourceTurnId: turnId,
    draft: {
      entryPath: "annotated.png",
      entries: [{ path: "annotated.png", upload: s.stageArtifact(PNG, "agent"), mime: "image/png" }],
    },
  };
  assert.throws(
    () => s.publish(reviseParams, o.identity("agent", reviseParams), "agent"),
    /cannot revise a tool capture artifact/,
  );

  const generated = s.saveImageSync({ threadId, turnId }, "gen", PNG, "deliverable")!;
  run({
    type: "item.record",
    threadId,
    turnId,
    itemId: "gen-tool",
    content: {
      kind: "tool_call",
      tool: { kind: "other", name: "image_generation", category: "image", input: {} },
      status: "completed",
      output: null,
      resources: [generated],
    },
  });
  run({
    type: "item.record",
    threadId,
    turnId,
    itemId: "reply",
    content: { kind: "assistant_message", text: "shared", resources: [rawShot] },
  });
  assert.deepEqual(
    (await rpc["artifacts.outputs"]({ threadId })).map((row) => row.revisions.map((r) => r.ref)),
    [[generated]],
  );
  run({ type: "turn.markCompleted", threadId, turnId, status: "completed", error: null, usage: null });

  // A second source thread whose turn will be rolled back after sharing
  const rollbackSource = "src-rollback";
  run({ type: "thread.create", threadId: rollbackSource, projectId: null, title: "", ...THREAD_DEFAULTS });
  run({ type: "thread.sendMessage", threadId: rollbackSource, messageId: "rb-m1", text: "draw" });
  const rbTurn = o.readModel.activeTurn(rollbackSource)!.id;
  run({
    type: "turn.markStarted",
    threadId: rollbackSource,
    turnId: rbTurn,
    nativeTurnId: "rb-n",
    conversation: "rb-c",
  });
  const rbShot = s.saveImageSync({ threadId: rollbackSource, turnId: rbTurn }, "rb-shot", PNG, "capture")!;
  const rbGenerated = s.saveImageSync({ threadId: rollbackSource, turnId: rbTurn }, "rb-gen", PNG, "deliverable")!;
  run({
    type: "item.record",
    threadId: rollbackSource,
    turnId: rbTurn,
    itemId: "rb-shot-tool",
    content: {
      kind: "tool_call",
      tool: { kind: "mcp", server: "cua_mcp", tool: "screenshot", input: {} },
      status: "completed",
      output: null,
      resources: [rbShot],
    },
  });
  run({
    type: "item.record",
    threadId: rollbackSource,
    turnId: rbTurn,
    itemId: "rb-gen-tool",
    content: {
      kind: "tool_call",
      tool: { kind: "other", name: "image_generation", category: "image", input: {} },
      status: "completed",
      output: null,
      resources: [rbGenerated],
    },
  });
  run({
    type: "turn.markCompleted",
    threadId: rollbackSource,
    turnId: rbTurn,
    status: "completed",
    error: null,
    usage: null,
  });

  // Receiving thread references deliverables and captures from both source threads
  const otherThread = "other";
  run({ type: "thread.create", threadId: otherThread, projectId: null, title: "", ...THREAD_DEFAULTS });
  run({ type: "thread.sendMessage", threadId: otherThread, messageId: "m2", text: "hi" });
  const otherTurn = o.readModel.activeTurn(otherThread)!.id;
  run({ type: "turn.markStarted", threadId: otherThread, turnId: otherTurn, nativeTurnId: "n2", conversation: "c2" });
  run({
    type: "item.record",
    threadId: otherThread,
    turnId: otherTurn,
    itemId: "other-reply",
    content: { kind: "assistant_message", text: "forwarded", resources: [rawShot, generated, rbShot, rbGenerated] },
  });
  assert.deepEqual(
    (await rpc["artifacts.outputs"]({ threadId: otherThread })).map((row) => row.ref),
    [rbGenerated, generated],
  );

  // Delete source thread `t`, roll back `src-rollback`, and sweep unreferenced resources
  drop();
  run({ type: "thread.rollBack", threadId: rollbackSource, fromTurnId: rbTurn, scope: null, conversations: [] });
  s.sweep(Date.now() + STAGE_TTL + 1);

  assert.deepEqual(
    (await rpc["artifacts.outputs"]({ threadId: otherThread })).map((row) => row.ref),
    [rbGenerated, generated],
  );
  for (const ref of [rawShot, rbShot, generated, rbGenerated]) {
    const resolved = s.assets.resolve(`suco://artifact/${ref.artifactId}/${ref.revisionId}`, {
      threadId: otherThread,
    });
    assert.equal(resolved.kind, "resolved");
    assert.deepEqual(s.read(ref), PNG);
  }

  // Retracting references in the receiving thread removes them from outputs, revokes access, and allows GC sweep
  run({
    type: "item.record",
    threadId: otherThread,
    turnId: otherTurn,
    itemId: "other-reply",
    content: { kind: "assistant_message", text: "cleared" },
  });
  assert.deepEqual(await rpc["artifacts.outputs"]({ threadId: otherThread }), []);
  for (const ref of [rawShot, rbShot, generated, rbGenerated]) {
    assert.deepEqual(
      s.assets.resolve(`suco://artifact/${ref.artifactId}/${ref.revisionId}`, { threadId: otherThread }),
      { kind: "error", reason: "outside_scope" },
    );
  }
  s.sweep(Date.now() + STAGE_TTL + 2);
  for (const ref of [rawShot, rbShot, generated, rbGenerated]) {
    assert.equal(s.findRevision(ref.artifactId, ref.revisionId), null);
  }
});

test("outputs order by delivery, keep the newest delivered revision and follow rollback", async (t) => {
  const { o, s, rpc, run, create, part } = setup(t);
  const threadId = "t";
  const start = (messageId: string) => {
    run({ type: "thread.sendMessage", threadId, messageId, text: "go" });
    const turnId = o.readModel.activeTurn(threadId)!.id;
    run({ type: "turn.markStarted", threadId, turnId, nativeTurnId: messageId, conversation: "c" });
    return turnId;
  };
  const deliver = (turnId: string, itemId: string, ref: ResourceRef) =>
    run({
      type: "item.record",
      threadId,
      turnId,
      itemId,
      content: { kind: "assistant_message", text: "page", resources: [ref] },
    });
  const finish = (turnId: string) =>
    run({ type: "turn.markCompleted", threadId, turnId, status: "completed", error: null, usage: null });
  const turn = start("m1");
  const draft = await create("private draft");
  const revise = (expectedHeadRevisionId: string) =>
    rpc["artifacts.revise"]({
      commandId: randomUUID(),
      artifactId: draft.artifactId,
      expectedHeadRevisionId,
      draft: { entryPath: "index.html", entries: [part("index.html", "page"), part("style.css", "blue")] },
    });
  const first = await revise(draft.revisionId);
  deliver(turn, "member", { ...first, memberPath: "style.css", title: "style.css", mime: "text/plain", size: 4 });
  finish(turn);
  const nextTurn = start("m2");
  const next = await revise(first.revisionId);
  assert.deepEqual(
    s.outputs(threadId).map((r) => r.ref),
    [first],
  );
  deliver(nextTurn, "next", next);
  const other = await create("another");
  deliver(nextTurn, "other", other);
  assert.deepEqual(
    s.outputs(threadId).map((r) => r.ref),
    [other, next],
  );
  deliver(nextTurn, "compare", first);
  finish(nextTurn);
  assert.deepEqual(s.outputs(threadId)[0], {
    ref: next,
    updatedAt: o.readModel.item("compare")!.updatedAt,
    revisions: [first, next].map((ref) => ({ ref, createdAt: s.revision(ref.artifactId, ref.revisionId).createdAt })),
  });
  run({ type: "thread.rollBack", threadId, fromTurnId: nextTurn, scope: null, conversations: [] });
  assert.deepEqual(s.outputs(threadId), [
    {
      ref: first,
      updatedAt: o.readModel.item("member")!.updatedAt,
      revisions: [{ ref: first, createdAt: s.revision(first.artifactId, first.revisionId).createdAt }],
    },
  ]);
});

test("outputs in another thread never follow unshared edits or count attached inputs as deliveries", async (t) => {
  const { run, o, rpc, create, part } = setup(t);
  const shared = await create("public");
  const input = await create("context");
  const newer = await rpc["artifacts.revise"]({
    commandId: randomUUID(),
    artifactId: shared.artifactId,
    expectedHeadRevisionId: shared.revisionId,
    draft: { entryPath: "index.html", entries: [part("index.html", "private")] },
  });
  const threadId = "other";
  run({ type: "thread.create", threadId, projectId: null, title: "", ...THREAD_DEFAULTS });
  run({ type: "thread.sendMessage", threadId, messageId: "msg", text: "read", resources: [input] });
  const turnId = o.readModel.activeTurn(threadId)!.id;
  run({ type: "turn.markStarted", threadId, turnId, nativeTurnId: "n", conversation: "c" });
  run({
    type: "item.record",
    threadId,
    turnId,
    itemId: "answer",
    content: { kind: "assistant_message", text: "page", resources: [shared] },
  });
  const rows = await rpc["artifacts.outputs"]({ threadId });
  assert.deepEqual(
    rows.map((row) => row.ref),
    [shared],
  );
  assert.deepEqual(
    rows[0]!.revisions.map((r) => r.ref),
    [shared],
  );
  // Sharing a newer revision first and an older revision later still orders revisions by the revision chain.
  const outOfOrderThread = "out-of-order";
  run({ type: "thread.create", threadId: outOfOrderThread, projectId: null, title: "", ...THREAD_DEFAULTS });
  run({ type: "thread.sendMessage", threadId: outOfOrderThread, messageId: "m1", text: "share" });
  const t1 = o.readModel.activeTurn(outOfOrderThread)!.id;
  run({ type: "turn.markStarted", threadId: outOfOrderThread, turnId: t1, nativeTurnId: "n1", conversation: "c1" });
  run({
    type: "item.record",
    threadId: outOfOrderThread,
    turnId: t1,
    itemId: "share-newer",
    content: { kind: "assistant_message", text: "newer", resources: [newer] },
  });
  run({
    type: "item.record",
    threadId: outOfOrderThread,
    turnId: t1,
    itemId: "share-older",
    content: { kind: "assistant_message", text: "older", resources: [shared] },
  });
  const ordered = await rpc["artifacts.outputs"]({ threadId: outOfOrderThread });
  assert.deepEqual(ordered[0]!.ref, newer);
  assert.deepEqual(
    ordered[0]!.revisions.map((r) => r.ref),
    [shared, newer],
  );
});

test("P2 & P3: user_input and workspace_snapshot allocate handles, enforce unified thread isolation across managed and materialized paths, and recordInlineAssets/recordAssets flag truncation", async (t) => {
  const { formatAssetUri, threadReference } = await import("@suco/protocol");
  const { recordAssets, recordInlineAssets } = await import("../sessions/recordAssets.ts");
  const { dir, s, o, run } = setup(t);

  // Create a shared project workspace and bind "t", unrelated "other", and "chat-linked" to it.
  const repo = join(dir, "repo");
  mkdirSync(repo, { recursive: true });
  run({ type: "project.create", projectId: "proj-p2", name: "Repo", path: repo });
  run({ type: "thread.create", threadId: "owner-p2", projectId: "proj-p2", title: "Owner", ...THREAD_DEFAULTS });
  run({ type: "thread.create", threadId: "other", projectId: "proj-p2", title: "Other", ...THREAD_DEFAULTS });
  run({
    type: "thread.create",
    threadId: "chat-linked",
    projectId: "proj-p2",
    title: "ChatLinked",
    ...THREAD_DEFAULTS,
  });

  // 1. Commit a user_input on "owner-p2" -> handle allocated in the same transaction.
  const inputRef = await s.save("secret-input.png", "image/png", PNG);
  run({ type: "thread.sendMessage", threadId: "owner-p2", messageId: "m-in", text: "attached", resources: [inputRef] });
  const turnT = o.readModel.activeTurn("owner-p2")!;
  run({ type: "turn.markStarted", threadId: "owner-p2", turnId: turnT.id, nativeTurnId: "n-t", conversation: "c-t" });
  const inputShort = s.formatShortRef(inputRef);
  assert.ok(inputShort && /^suco:\/\/ref\/\d+-\d$/.test(inputShort));
  const inputMaterialized = s.pathOf(inputRef);

  // 2. Pin a workspace_snapshot on "owner-p2" -> handle allocated in the same transaction.
  writeFileSync(join(repo, "private-shot.png"), PNG);
  const recSnap = recordAssets(s.assets, "owner-p2", turnT.id, "![shot](private-shot.png)");
  assert.equal(recSnap.resources?.length, 1);
  const snapRef = recSnap.resources![0]!;
  assert.equal(snapRef.kind, "workspace_file");
  run({
    type: "item.record",
    threadId: "owner-p2",
    turnId: turnT.id,
    itemId: "a-snap",
    content: { kind: "assistant_message", text: "![shot](private-shot.png)", ...recSnap },
  });
  const snapShort = s.formatShortRef(snapRef);
  assert.ok(snapShort && /^suco:\/\/ref\/\d+-\d$/.test(snapShort));
  const snapMaterialized = s.pathOf(snapRef);

  // Give "chat-linked" a chat-only link to "owner-p2": must NEVER grant resource access.
  run({
    type: "thread.sendMessage",
    threadId: "chat-linked",
    messageId: "m-cl",
    text: threadReference("owner-p2"),
    sessionIds: ["owner-p2"],
  });
  const turnCL = o.readModel.activeTurn("chat-linked")!;

  // Owner thread resolves both managed & materialized paths.
  assert.equal(s.assets.resolve(inputShort, { threadId: "owner-p2" }).kind, "resolved");
  assert.equal(s.assets.resolve(formatAssetUri(inputRef), { threadId: "owner-p2" }).kind, "resolved");
  assert.equal(
    s.assets.resolve(inputMaterialized, { threadId: "owner-p2", turnId: turnT.id, record: true }).kind,
    "resolved",
  );
  assert.equal(s.assets.resolve(snapShort, { threadId: "owner-p2" }).kind, "resolved");
  assert.equal(s.assets.resolve(formatAssetUri(snapRef), { threadId: "owner-p2" }).kind, "resolved");
  assert.equal(
    s.assets.resolve(snapMaterialized, { threadId: "owner-p2", turnId: turnT.id, record: true }).kind,
    "resolved",
  );

  // Member paths on non-artifact short handles are rejected as invalid_reference.
  assert.deepEqual(s.assets.resolve(`${inputShort}/extra`, { threadId: "owner-p2" }), {
    kind: "error",
    reason: "invalid_reference",
  });
  assert.deepEqual(s.assets.resolve(`${snapShort}/extra`, { threadId: "owner-p2" }), {
    kind: "error",
    reason: "invalid_reference",
  });

  // Unrelated thread sharing the SAME workspace AND chat-only linked thread are denied on all 6 paths!
  const managedLocators: string[] = [inputShort, formatAssetUri(inputRef), snapShort, formatAssetUri(snapRef)];
  for (const unauthorizedThread of ["other", "chat-linked"]) {
    const uTurnId = unauthorizedThread === "chat-linked" ? turnCL.id : undefined;
    for (const locator of managedLocators) {
      assert.deepEqual(
        s.assets.resolve(locator, { threadId: unauthorizedThread }),
        { kind: "error", reason: "outside_scope" },
        `${unauthorizedThread} must not resolve ${locator}`,
      );
    }
    for (const matPath of [inputMaterialized, snapMaterialized]) {
      assert.deepEqual(
        s.assets.resolve(matPath, {
          threadId: unauthorizedThread,
          ...(uTurnId ? { turnId: uTurnId } : {}),
          record: true,
        }),
        { kind: "error", reason: "outside_scope" },
        `${unauthorizedThread} must not resolve materialized ${matPath}`,
      );
    }
  }

  // Same-tree child thread may render/inspect parent's resources, but purpose: "delegate" requires a direct pin.
  run({
    type: "task.delegate",
    taskId: "task-p2",
    threadId: "owner-p2",
    childThreadId: "child-p2",
    title: "Child",
    task: "inspect",
    summary: null,
    contextMode: "task_only",
    target: THREAD_DEFAULTS.model,
    permissionMode: THREAD_DEFAULTS.permissionMode,
    projectId: "proj-p2",
    writeScope: null,
    needsApproval: false,
  });
  assert.ok(o.readModel.thread("child-p2"));
  assert.equal(s.assets.resolve(inputShort, { threadId: "child-p2", purpose: "inspect" }).kind, "resolved");
  assert.equal(s.assets.resolve(snapShort, { threadId: "child-p2", purpose: "inspect" }).kind, "resolved");
  assert.deepEqual(s.assets.resolve(inputShort, { threadId: "child-p2", purpose: "delegate" }), {
    kind: "error",
    reason: "outside_scope",
  });
  assert.deepEqual(s.assets.resolve(snapShort, { threadId: "child-p2", purpose: "delegate" }), {
    kind: "error",
    reason: "outside_scope",
  });

  // 3. User message freezes inline short handles into inlineAssets without polluting UserMessage.resources.
  run({
    type: "turn.markCompleted",
    threadId: "owner-p2",
    turnId: turnT.id,
    status: "completed",
    error: null,
    usage: null,
  });
  run({
    type: "thread.sendMessage",
    threadId: "owner-p2",
    messageId: "m-inline",
    text: `Check ${inputShort} and ${snapShort}`,
  });
  const inlineTurn = o.readModel.activeTurn("owner-p2")!;
  const inlineItem = o.readModel.item("m-inline");
  assert.ok(inlineItem && inlineItem.kind === "user_message");
  assert.deepEqual(inlineItem.resources, []);
  assert.deepEqual(
    inlineItem.inlineAssets?.map((b) => b.target),
    [inputShort, snapShort],
  );
  assert.equal(inlineItem.assetBindingTruncated, undefined);

  // 4. Truncation flag when exceeding the 32-binding cap on both recordInlineAssets and recordAssets.
  const handles: string[] = [];
  for (let i = 0; i < 34; i++) {
    const img = s.saveImageSync({ threadId: "owner-p2", turnId: inlineTurn.id }, `cap-${i}`, PNG, "deliverable")!;
    handles.push(s.formatShortRef(img)!);
  }
  const bulkText = handles.map((h, idx) => `[a${idx}](${h})`).join(" ");
  const bulkInline = recordInlineAssets(s.assets, "owner-p2", inlineTurn.id, bulkText);
  assert.equal(bulkInline.inlineAssets?.length, 32);
  assert.equal(bulkInline.assetBindingTruncated, true);
  const bulkAssistant = recordAssets(s.assets, "owner-p2", inlineTurn.id, bulkText);
  assert.equal(bulkAssistant.resources?.length, 32);
  assert.equal(bulkAssistant.assetBindingTruncated, true);
});

test("M2: expired un-swept artifact edit_pin is denied across read_artifact, listAccessiblePage, assets.resolve, and transferSource while unexpired edit_pin succeeds", async (t) => {
  const { formatAssetUri } = await import("@suco/protocol");
  const { s, o, db, rpc, run, create } = setup(t);
  const providers = new ProviderRegistry([], { log: () => {}, quotaIntervalMs: 0 });
  const tools = new SucoTools({ orchestrator: o, providers, log: () => {} });

  const ref = await create("<h1>Shared via edit pin</h1>");
  const shortHandle = s.formatShortRef(ref)!;
  const longUri = formatAssetUri(ref);

  run({ type: "thread.create", threadId: "other", projectId: null, title: "Other", ...THREAD_DEFAULTS });
  const otherThread = o.readModel.thread("other")!;
  const key = resourceKey(ref);

  // Positive control: unexpired edit_pin grants read access across all paths.
  const futureExpiry = Date.now() + 60_000;
  db.prepare("INSERT INTO resource_edit_pins (thread_id, resource_key, ref, expires_at) VALUES (?, ?, ?, ?)").run(
    "other",
    key,
    JSON.stringify(ref),
    futureExpiry,
  );
  assert.equal(
    db
      .prepare(
        "SELECT count(*) AS n FROM resource_pins WHERE thread_id = 'other' AND owner_kind = 'edit_pin' AND resource_key = ?",
      )
      .get(key)?.n,
    1,
  );
  assert.equal(s.listAccessiblePage("other", 10, 0).items.length, 1);
  const listedLive = (await tools.call("other", "read_artifact", {})) as { artifacts: { ref: string }[] };
  assert.deepEqual(
    listedLive.artifacts.map((a) => a.ref),
    [shortHandle],
  );
  const readLive = (await tools.call("other", "read_artifact", { ref: shortHandle })) as { content: string };
  assert.equal(readLive.content, "<h1>Shared via edit pin</h1>");
  assert.equal(s.assets.resolve(shortHandle, { threadId: "other" }).kind, "resolved");
  assert.equal(s.assets.resolve(longUri, { threadId: "other" }).kind, "resolved");
  assert.deepEqual(s.assets.transferSource(shortHandle, otherThread), ref);
  assert.deepEqual(s.assets.transferSource(longUri, otherThread), ref);

  // Expire the edit_pin WITHOUT running sweep (the resource_pins row still exists).
  db.prepare("UPDATE resource_edit_pins SET expires_at = ? WHERE thread_id = 'other' AND resource_key = ?").run(
    Date.now() - 1000,
    key,
  );
  assert.equal(
    db
      .prepare(
        "SELECT count(*) AS n FROM resource_pins WHERE thread_id = 'other' AND owner_kind = 'edit_pin' AND resource_key = ?",
      )
      .get(key)?.n,
    1,
    "un-swept edit_pin row still present in resource_pins",
  );

  // Every read/resolve/transfer path must immediately reject the expired edit_pin.
  assert.deepEqual(s.listAccessiblePage("other", 10, 0).items, []);
  const listedExpired = (await tools.call("other", "read_artifact", {})) as { artifacts: { ref: string }[] };
  assert.deepEqual(listedExpired.artifacts, []);
  await assert.rejects(tools.call("other", "read_artifact", { ref: shortHandle }), /outside_scope/);
  assert.deepEqual(s.assets.resolve(shortHandle, { threadId: "other" }), { kind: "error", reason: "outside_scope" });
  assert.deepEqual(s.assets.resolve(longUri, { threadId: "other" }), { kind: "error", reason: "outside_scope" });
  assert.throws(() => s.assets.transferSource(shortHandle, otherThread), /unavailable/);
  assert.throws(() => s.assets.transferSource(longUri, otherThread), /unavailable/);
  // Owner thread remains unaffected.
  assert.equal((await rpc["artifacts.get"]({ artifactId: ref.artifactId })).ref.revisionId, ref.revisionId);
});

test("M4 & S2: markdownTargets ignores label text inside interactive nodes, separates presentedAssets/interactive from bare prose, and records deduplicated failedAssets", async (t) => {
  const { formatShortRefHandle } = await import("@suco/protocol");
  const { markdownTargets, recordAssets, recordInlineAssets } = await import("../sessions/recordAssets.ts");
  const { s, o, rpc, run, part } = setup(t);

  run({ type: "thread.create", threadId: "other", projectId: null, title: "Other", ...THREAD_DEFAULTS });
  run({ type: "thread.sendMessage", threadId: "t", messageId: "m-m4", text: "go" });
  const turnId = o.readModel.activeTurn("t")!.id;

  const docA = await rpc["artifacts.create"]({
    commandId: randomUUID(),
    threadId: "t",
    kind: "html",
    title: "DocA",
    draft: {
      entryPath: "index.html",
      entries: [part("index.html", "<h1>A</h1>"), part("sub.txt", "sub-body")],
    },
  });
  const docB = await rpc["artifacts.create"]({
    commandId: randomUUID(),
    threadId: "t",
    kind: "file",
    title: "DocB",
    draft: { entryPath: "b.txt", entries: [part("b.txt", "B")] },
  });
  const secretOther = await rpc["artifacts.create"]({
    commandId: randomUUID(),
    threadId: "other",
    kind: "file",
    title: "Secret",
    draft: { entryPath: "secret.txt", entries: [part("secret.txt", "secret")] },
  });

  const refA = s.formatShortRef(docA)!;
  const refB = s.formatShortRef(docB)!;
  const refAMember = `${refA}/sub.txt`;
  const refAMissing = `${refA}/nope.txt`;
  const refSecret = s.formatShortRef(secretOther)!;
  const refUnknown = formatShortRefHandle(999_999);
  const refBadCheck = "suco://ref/42-5";

  // 1. `[refA](refB)` and formatted `[**refA**](refB)` must NOT scan refA from link label text.
  const labelTargets = markdownTargets(`See [${refA}](${refB}) and [**${refSecret}**](${refB})`);
  assert.deepEqual([...labelTargets.entries()], [[refB, { embedded: false, interactive: true }]]);
  const labelRec = recordAssets(s.assets, "t", turnId, `See [${refA}](${refB})`);
  assert.deepEqual(labelRec.assetTargets, [refB]);
  assert.deepEqual(labelRec.presentedAssets, [0]);
  assert.equal(labelRec.failedAssets, undefined);

  // 1b. R2-M3: `[![alt](bad)](refA)` image-wrapped link is NOT interactive in assistant replies (`presentedAssets: []`).
  const imgLinkTargets = markdownTargets(`[![Preview](suco://ref/48)](${refA})`);
  assert.deepEqual(imgLinkTargets.get(refA), { embedded: false, interactive: false });
  const imgLinkRec = recordAssets(s.assets, "t", turnId, `[![Preview](suco://ref/48)](${refA})`);
  assert.deepEqual(imgLinkRec.assetTargets, [refA]);
  assert.deepEqual(imgLinkRec.presentedAssets, []);
  assert.deepEqual(imgLinkRec.failedAssets, [{ target: "suco://ref/48", reason: "invalid_reference" }]);

  // 2. Bare prose short handle binds resource, records explicitly empty `presentedAssets: []` and `interactive: false`.
  const bareRec = recordAssets(s.assets, "t", turnId, `Mentions ${refA} in plain prose.`);
  assert.deepEqual(bareRec.assetTargets, [refA]);
  assert.deepEqual(bareRec.presentedAssets, []);
  const bareInline = recordInlineAssets(s.assets, "t", turnId, `Mentions ${refA} in plain prose.`);
  assert.deepEqual(
    bareInline.inlineAssets?.map((b) => ({ target: b.target, interactive: b.interactive })),
    [{ target: refA, interactive: false }],
  );

  // 3. Mix of bare prose, explicit link, autolink, member link, and all three failure classes (deduplicated).
  const mixed = [
    `Bare ${refA}`,
    `Linked [doc](${refB})`,
    `Member [sub](${refAMember})`,
    `Autolink <${refB}>`,
    `Denied [x](${refSecret}) and ${refSecret}`,
    `Missing [m](${refAMissing})`,
    `Unknown ${refUnknown}`,
    `BadCheck [bad](${refBadCheck})`,
  ].join("\n");

  const mixedRec = recordAssets(s.assets, "t", turnId, mixed);
  assert.deepEqual(mixedRec.assetTargets, [refA, refB, refAMember]);
  // refA is bare-only (index 0 not interactive), refB (index 1) and refAMember (index 2) are interactive.
  assert.deepEqual(mixedRec.presentedAssets, [1, 2]);
  assert.deepEqual(mixedRec.failedAssets, [
    { target: refSecret, reason: "outside_scope" },
    { target: refAMissing, reason: "resource_missing" },
    { target: refUnknown, reason: "invalid_reference" },
    { target: refBadCheck, reason: "invalid_reference" },
  ]);

  const mixedInline = recordInlineAssets(s.assets, "t", turnId, mixed);
  assert.deepEqual(
    mixedInline.inlineAssets?.map((b) => ({ target: b.target, interactive: b.interactive })),
    [
      { target: refA, interactive: false },
      { target: refB, interactive: true },
      { target: refAMember, interactive: true },
    ],
  );
  assert.deepEqual(mixedInline.failedAssets, [
    { target: refSecret, reason: "outside_scope" },
    { target: refAMissing, reason: "resource_missing" },
    { target: refUnknown, reason: "invalid_reference" },
    { target: refBadCheck, reason: "invalid_reference" },
  ]);
});
