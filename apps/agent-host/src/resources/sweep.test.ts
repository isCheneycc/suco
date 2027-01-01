import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { test } from "node:test";
import { resourceKey, type ArtifactPublication } from "@suco/protocol";
import { environmentId, openDatabase, transaction } from "../storage/db.ts";
import { makeTempDir } from "../temp.ts";
import { digestOf } from "./files.ts";
import { allocateResourceHandle, lookupHandleKey, lookupHandleSerial } from "./handles.ts";
import { manifestDigest, projectPublication } from "./model.ts";
import { assertResourceEnvironment, collectDetails, resetResources } from "./sweep.ts";

function makePublication(
  env: string,
  opts: { artifactId?: string; parentRevisionId?: string | null; body: string; createdAt: number },
): ArtifactPublication {
  const artifactId = opts.artifactId ?? randomUUID();
  const revisionId = randomUUID();
  const manifestId = randomUUID();
  const digest = digestOf(opts.body);
  const size = Buffer.byteLength(opts.body);
  const entries = [{ path: "index.html", blobDigest: digest, size, mime: "text/html" }];
  return {
    artifact: {
      id: artifactId,
      environmentId: env,
      threadId: "t1",
      turnId: null,
      title: "Demo",
      kind: "html",
      role: "deliverable",
      headRevisionId: revisionId,
      createdAt: opts.createdAt,
      updatedAt: opts.createdAt,
    },
    revision: {
      id: revisionId,
      artifactId,
      environmentId: env,
      manifestId,
      parentRevisionId: opts.parentRevisionId ?? null,
      authorKind: "agent",
      authorId: "agent",
      sourceTurnId: null,
      createdAt: opts.createdAt,
    },
    manifest: {
      id: manifestId,
      environmentId: env,
      entryPath: "index.html",
      digest: manifestDigest("index.html", entries),
      totalSize: size,
      createdAt: opts.createdAt,
      entries,
    },
  };
}

test("collectDetails deletes resource_handles for collected artifacts, user_inputs, and workspace_snapshots without reusing serials", (t) => {
  const db = openDatabase(":memory:");
  t.after(() => db.close());
  const env = environmentId(db);
  const now = 10_000_000_000;
  const old = now - 100_000_000;

  // 1. Orphaned 2-revision artifact (no thread row -> no turn_origin pin, no item pin)
  const pub1 = makePublication(env, { body: "v1", createdAt: old });
  const pub2 = makePublication(env, {
    artifactId: pub1.artifact.id,
    parentRevisionId: pub1.revision.id,
    body: "v2",
    createdAt: old + 1,
  });
  transaction(db, () => {
    projectPublication(db, pub1);
    projectPublication(db, pub2);
  });
  const rev1Key = resourceKey({ environmentId: env, kind: "artifact_revision", revisionId: pub1.revision.id });
  const rev2Key = resourceKey({ environmentId: env, kind: "artifact_revision", revisionId: pub2.revision.id });
  const sRev1 = lookupHandleSerial(db, env, rev1Key)!;
  const sRev2 = lookupHandleSerial(db, env, rev2Key)!;
  assert.ok(sRev1 > 0 && sRev2 > sRev1);

  // 2. Expired unpinned committed user_input + state='deleted' user_input + live pinned committed user_input
  const blobInput = digestOf("input-bytes");
  const blobLive = digestOf("live-bytes");
  const blobSnap = digestOf("snap-bytes");
  const insBlob = db.prepare("INSERT INTO blobs(environment_id, digest, size, created_at) VALUES (?, ?, ?, ?)");
  insBlob.run(env, blobInput, 11, old);
  insBlob.run(env, blobLive, 10, old);
  insBlob.run(env, blobSnap, 10, old);

  const expiredInputId = randomUUID();
  const deletedInputId = randomUUID();
  const liveInputId = randomUUID();
  const insInput = db.prepare(
    "INSERT INTO user_inputs(id, environment_id, blob_digest, media_kind, name, mime, size, state, created_at, committed_at, expires_at, actor_id) VALUES (?, ?, ?, 'file', ?, 'text/plain', ?, ?, ?, ?, NULL, 'actor')",
  );
  insInput.run(expiredInputId, env, blobInput, "old.txt", 11, "committed", old, old);
  insInput.run(deletedInputId, env, blobInput, "del.txt", 11, "deleted", old, old);
  insInput.run(liveInputId, env, blobLive, "live.txt", 10, "committed", now, now);

  const expiredInputKey = resourceKey({ environmentId: env, kind: "user_input", inputId: expiredInputId });
  const deletedInputKey = resourceKey({ environmentId: env, kind: "user_input", inputId: deletedInputId });
  const liveInputKey = resourceKey({ environmentId: env, kind: "user_input", inputId: liveInputId });
  const sExpiredInput = allocateResourceHandle(db, env, expiredInputKey, old);
  const sDeletedInput = allocateResourceHandle(db, env, deletedInputKey, old);
  const sLiveInput = allocateResourceHandle(db, env, liveInputKey, now);

  // 3. Expired unpinned workspace_snapshot
  db.prepare(
    "INSERT INTO workspace_snapshots(environment_id, workspace_id, repo_path, digest, size, mime, mode, created_at) VALUES (?, 'w1', 'src/a.ts', ?, 10, 'text/plain', NULL, ?)",
  ).run(env, blobSnap, old);
  const snapKey = resourceKey({
    environmentId: env,
    kind: "workspace_file",
    workspaceId: "w1",
    repoPath: "src/a.ts",
    digest: blobSnap,
  });
  const sSnap = allocateResourceHandle(db, env, snapKey, old);

  const maxSerialBeforeCollect = Math.max(sRev1, sRev2, sExpiredInput, sDeletedInput, sLiveInput, sSnap);

  // Run GC collectDetails
  transaction(db, () => collectDetails(db, now, [], env));

  // Collected resources' handles are gone immediately; live resource handle survives.
  for (const [key, serial] of [
    [rev1Key, sRev1],
    [rev2Key, sRev2],
    [expiredInputKey, sExpiredInput],
    [deletedInputKey, sDeletedInput],
    [snapKey, sSnap],
  ] as const) {
    assert.equal(lookupHandleSerial(db, env, key), null, `handle for ${key} must be deleted`);
    assert.equal(lookupHandleKey(db, env, serial), null, `serial ${serial} must be invalidated`);
  }
  assert.equal(lookupHandleSerial(db, env, liveInputKey), sLiveInput);
  assert.equal(lookupHandleKey(db, env, sLiveInput), liveInputKey);

  // Allocating a brand-new handle never reuses any collected serial.
  const freshKey = resourceKey({ environmentId: env, kind: "user_input", inputId: randomUUID() });
  const freshSerial = allocateResourceHandle(db, env, freshKey, now + 1);
  assert.ok(freshSerial > maxSerialBeforeCollect, `expected ${freshSerial} > ${maxSerialBeforeCollect}`);

  // resetResources clears handle rows without resetting sqlite_sequence high-water mark.
  resetResources(db);
  assert.equal((db.prepare("SELECT count(*) n FROM resource_handles").get() as { n: number }).n, 0);
  const afterResetSerial = allocateResourceHandle(db, env, freshKey, now + 2);
  assert.ok(afterResetSerial > freshSerial, `expected ${afterResetSerial} > ${freshSerial}`);
});

test("assertResourceEnvironment fails closed when resource_handles contains a foreign environment_id", (t) => {
  const dir = makeTempDir("suco-sweep-handles-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = openDatabase(":memory:");
  t.after(() => db.close());
  const env = environmentId(db);

  assertResourceEnvironment(db, dir, env);
  db.prepare("INSERT INTO resource_handles(environment_id, resource_key, created_at) VALUES (?, 'k', 1)").run(
    randomUUID(),
  );
  assert.throws(() => assertResourceEnvironment(db, dir, env), /resource_handles/);
});
