import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { ClientCommand, ComposerStash } from "@suco/protocol";
import { STAGE_TTL } from "../resources/store.ts";
import { openDatabase } from "../storage/db.ts";
import { makeTempDir } from "../temp.ts";
import { Orchestrator } from "./orchestrator.ts";
import { CommandRejected } from "./types.ts";

const PNG = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000000020001e221bc330000000049454e44ae426082",
  "hex",
);
const MODEL = { provider: "codex" as const, model: "gpt-6.2-sol", effort: null, speed: null, ultracode: false };
const DOC = (text: string) => ({
  source: false,
  json: {
    type: "doc",
    content: text ? [{ type: "paragraph", content: [{ type: "text", text }] }] : [{ type: "paragraph" }],
  },
});

function createEnv(t: test.TestContext) {
  const dir = makeTempDir("suco-stash-test-");
  const dbPath = join(dir, "state.sqlite");
  const scratchRoot = join(dir, "scratch");
  const resourcesRoot = join(dir, "resources");
  const draftsRoot = join(dir, "drafts");
  let now = Date.now();
  let db = openDatabase(dbPath, scratchRoot);
  let orchestrator = new Orchestrator(db, {
    scratchRoot,
    resourcesRoot,
    draftsRoot,
    now: () => now,
  });
  t.after(() => {
    orchestrator.resources.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const dispatch = (command: ClientCommand, actorId = "device-a") =>
    orchestrator.dispatch({
      commandId: randomUUID(),
      command,
      identity: orchestrator.identity(actorId, command),
    });
  const reopen = () => {
    orchestrator.resources.close();
    db.close();
    db = openDatabase(dbPath, scratchRoot);
    orchestrator = new Orchestrator(db, {
      scratchRoot,
      resourcesRoot,
      draftsRoot,
      now: () => now,
    });
  };
  return {
    get db() {
      return db;
    },
    get orchestrator() {
      return orchestrator;
    },
    advance(ms: number) {
      now += ms;
    },
    now: () => now,
    dispatch,
    reopen,
  };
}

test("stash.create commits staged attachments, survives >48h sweep and Host restart, and can be popped and sent to another thread", async (t) => {
  const env = createEnv(t);
  const img = await env.orchestrator.resources.save("shot.png", "image/png", PNG, undefined, "device-a");
  const txt = await env.orchestrator.resources.save(
    "notes.txt",
    "text/plain",
    Buffer.from("hello"),
    undefined,
    "device-a",
  );

  // Attachment-only stash is valid and commits staged user_inputs into durable blobs.
  env.dispatch({
    type: "stash.create",
    stashId: "stash-1",
    doc: DOC(""),
    text: "",
    resources: [img, txt],
    source: { kind: "home", threadId: null, projectId: null, title: "", workspaceKey: "home:d1::" },
  });

  // Staged user_inputs became committed and pinned by owner_kind='stash'.
  assert.equal(env.db.prepare("SELECT count(*) n FROM user_inputs WHERE state='committed'").get()?.n, 2);
  assert.equal(
    env.db.prepare("SELECT count(*) n FROM resource_pins WHERE owner_kind='stash' AND owner_id='stash-1'").get()?.n,
    2,
  );

  // Advance well past 24h STAGE_TTL and run sweep: stash and its attachments must remain intact.
  env.advance(3 * STAGE_TTL);
  env.orchestrator.resources.sweep(env.now());
  assert.deepEqual(env.orchestrator.resources.read(img), PNG);
  assert.deepEqual(env.orchestrator.resources.read(txt), Buffer.from("hello"));

  // Simulate full Host restart (close & reopen SQLite).
  env.reopen();
  const snap = env.orchestrator.readModel.snapshot(env.now());
  assert.equal(snap.composerStashes.length, 1);
  assert.equal(snap.composerStashes[0]!.id, "stash-1");
  assert.equal(snap.composerStashes[0]!.resources.length, 2);

  // Pop the stash (stash.delete) — duplicate delete must fail with stash_not_found.
  env.dispatch({ type: "stash.delete", stashId: "stash-1" });
  assert.throws(
    () => env.dispatch({ type: "stash.delete", stashId: "stash-1" }),
    (error: unknown) => error instanceof CommandRejected && error.code === "stash_not_found",
  );

  // Immediately sweeping after popping a >48h old stash must STILL keep resources via 24h stash_resource_pins grace pin.
  env.orchestrator.resources.sweep(env.now());
  assert.deepEqual(env.orchestrator.resources.read(img), PNG);

  // Sending the popped attachment in another thread commits cleanly (even from a different actor/session after restart).
  env.dispatch({
    type: "thread.create",
    threadId: "thread-b",
    projectId: null,
    title: "Session B",
    model: MODEL,
    permissionMode: "ask",
  });
  env.dispatch(
    {
      type: "thread.sendMessage",
      threadId: "thread-b",
      messageId: "msg-1",
      text: "see attached",
      resources: [img, txt],
    },
    "device-b",
  );
  // Advance past grace expiry and sweep: attachments stay alive because thread-b now pins them.
  env.advance(2 * STAGE_TTL);
  env.orchestrator.resources.sweep(env.now());
  assert.deepEqual(env.orchestrator.resources.read(img), PNG);
});

test("stash.delete allows stash.restore (Undo) within grace window, and abandoned attachments are swept after 24h", async (t) => {
  const env = createEnv(t);
  const file = await env.orchestrator.resources.save(
    "a.txt",
    "text/plain",
    Buffer.from("secret"),
    undefined,
    "device-a",
  );

  env.dispatch({
    type: "stash.create",
    stashId: "s-undo",
    doc: DOC("Draft to keep"),
    text: "Draft to keep",
    resources: [file],
    source: { kind: "thread", threadId: "t1", projectId: null, title: "Thread A", workspaceKey: "thread:t1:w1:" },
  });
  const saved: ComposerStash = env.orchestrator.readModel.stash("s-undo")!;
  assert.ok(saved);

  // Delete after 48h, run sweep, then Undo (stash.restore) — must recover exact stash & re-pin permanently.
  env.advance(2 * STAGE_TTL);
  env.dispatch({ type: "stash.delete", stashId: "s-undo" });
  env.orchestrator.resources.sweep(env.now());
  assert.equal(env.orchestrator.readModel.stash("s-undo"), undefined);

  env.dispatch({ type: "stash.restore", stash: saved });
  assert.deepEqual(env.orchestrator.readModel.stash("s-undo"), saved);
  // Idempotent duplicate restore is a no-op.
  env.dispatch({ type: "stash.restore", stash: saved });

  // Delete again and let 24h grace period expire without restoring -> sweep reclaims user_input & blob.
  env.dispatch({ type: "stash.delete", stashId: "s-undo" });
  env.advance(STAGE_TTL + 1000);
  env.orchestrator.resources.sweep(env.now());
  assert.equal(env.db.prepare("SELECT count(*) n FROM user_inputs").get()?.n, 0);
  assert.equal(env.db.prepare("SELECT count(*) n FROM blobs").get()?.n, 0);
  // Restoring after resource was swept fails cleanly instead of producing a broken stash.
  assert.throws(
    () => env.dispatch({ type: "stash.restore", stash: saved }),
    (error: unknown) => error instanceof CommandRejected && error.code === "resource_invalid",
  );
});

test("stash.create rejects empty content and data.clear removes all stashes without leaving grace pins", async (t) => {
  const env = createEnv(t);
  assert.throws(
    () =>
      env.dispatch({
        type: "stash.create",
        stashId: "empty",
        doc: DOC("   "),
        text: "   ",
        resources: [],
        source: { kind: "home", threadId: null, projectId: null, title: "" },
      }),
    (error: unknown) => error instanceof CommandRejected && error.code === "empty_message",
  );

  const img = await env.orchestrator.resources.save("x.png", "image/png", PNG, undefined, "device-a");
  env.dispatch({
    type: "stash.create",
    stashId: "s-clear",
    doc: DOC("will clear"),
    text: "will clear",
    resources: [img],
    source: { kind: "home", threadId: null, projectId: null, title: "" },
  });
  assert.equal(env.orchestrator.readModel.composerStashes().length, 1);

  env.dispatch({
    type: "data.clear",
    environmentId: env.orchestrator.environmentId,
    expectedScope: env.orchestrator.clearScope(),
  });
  assert.equal(env.orchestrator.readModel.composerStashes().length, 0);
  assert.equal(env.db.prepare("SELECT count(*) n FROM stash_resource_pins").get()?.n, 0);
  assert.equal(env.db.prepare("SELECT count(*) n FROM resource_pins").get()?.n, 0);
});
