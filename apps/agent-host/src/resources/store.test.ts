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
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { ATTACHMENT_MAX_BYTES, type Command, type ResourceRef, type WorkspaceFileRef } from "@suco/protocol";
import { createRpcHandlers } from "../api/rpc.ts";
import { exportConversations } from "../export/markdown.ts";
import { ProviderRegistry } from "../harnesses/registry.ts";
import { Orchestrator } from "../orchestration/orchestrator.ts";
import { SessionManager } from "../sessions/manager.ts";
import { openDatabase } from "../storage/db.ts";
import { makeTempDir } from "../temp.ts";
import { THREAD_DEFAULTS, confirm } from "../testing/fixtures.ts";
import { AttachmentIsFolder, AttachmentTooLarge, IMAGE_MAX_BYTES, safeName } from "./files.ts";
import { STAGE_TTL } from "./store.ts";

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
