import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import {
  formatShortRefHandle,
  resourceKey,
  TURN_DELIVERIES_MAX,
  type ArtifactPublication,
  type ArtifactRef,
  type ArtifactRole,
  type ResourceRef,
} from "@suco/protocol";
import { ReadModel } from "../orchestration/readModel.ts";
import { environmentId, openDatabase, transaction } from "../storage/db.ts";
import { isArtifactRevisionAuthorized } from "./access.ts";
import { digestOf } from "./files.ts";
import {
  allocateResourceHandle,
  deleteResourceHandles,
  lookupHandleKey,
  lookupHandleSerial,
  lookupHandleTarget,
  parseHandleKey,
} from "./handles.ts";
import { manifestDigest, projectPublication, reference, ResourceCatalog } from "./model.ts";

function setupDb() {
  const db = openDatabase(":memory:");
  const env = environmentId(db);
  const model = JSON.stringify({ provider: "codex", model: "gpt-6" });
  db.prepare(
    "INSERT INTO workspaces(id, environment_id, project_id, kind, path, version, created_at, updated_at) VALUES ('w1', ?, NULL, 'scratch', '/tmp/suco-test', 1, 100, 100)",
  ).run(env);
  db.prepare(
    `INSERT INTO threads(id, workspace_id, project_id, title, parent_thread_id, root_thread_id, depth, origin, model, permission_mode, created_at, updated_at)
     VALUES ('t1', 'w1', NULL, 'Main', NULL, 't1', 0, 'user', ?, 'ask', 100, 100)`,
  ).run(model);
  return { db, env, model };
}

function insertTurn(db: ReturnType<typeof openDatabase>, turnId: string, ordinal: number, model: string) {
  db.prepare(
    `INSERT INTO turns(id, thread_id, workspace_id, ordinal, status, requested_by, model, created_at, started_at, completed_at)
     VALUES (?, 't1', 'w1', ?, 'completed', 'user', ?, 100, 100, 200)`,
  ).run(turnId, ordinal, model);
}

function publishTestArtifact(
  db: ReturnType<typeof openDatabase>,
  env: string,
  opts: {
    artifactId?: string;
    parentRevisionId?: string | null;
    turnId?: string;
    title?: string;
    kind?: "html" | "image" | "file" | "bundle";
    role?: ArtifactRole;
    entryPath?: string;
    mime?: string;
    body?: string;
    createdAt?: number;
  } = {},
): { publication: ArtifactPublication; ref: ArtifactRef } {
  const artifactId = opts.artifactId ?? randomUUID();
  const revisionId = randomUUID();
  const manifestId = randomUUID();
  const entryPath = opts.entryPath ?? "index.html";
  const mime = opts.mime ?? "text/html";
  const body = opts.body ?? `body-${revisionId}`;
  const blobDigest = digestOf(body);
  const size = Buffer.byteLength(body);
  const createdAt = opts.createdAt ?? 1000;
  const entries = [{ path: entryPath, blobDigest, size, mime }];
  const publication: ArtifactPublication = {
    artifact: {
      id: artifactId,
      environmentId: env,
      threadId: "t1",
      turnId: opts.turnId ?? "turn-1",
      title: opts.title ?? entryPath,
      kind: opts.kind ?? "html",
      role: opts.role ?? "deliverable",
      headRevisionId: revisionId,
      createdAt,
      updatedAt: createdAt,
    },
    revision: {
      id: revisionId,
      artifactId,
      environmentId: env,
      manifestId,
      parentRevisionId: opts.parentRevisionId ?? null,
      authorKind: "agent",
      authorId: "agent",
      sourceTurnId: opts.turnId ?? "turn-1",
      createdAt,
    },
    manifest: {
      id: manifestId,
      environmentId: env,
      entryPath,
      digest: manifestDigest(entryPath, entries),
      totalSize: size,
      createdAt,
      entries,
    },
  };
  transaction(db, () => projectPublication(db, publication));
  return { publication, ref: reference(publication.artifact, publication.revision, publication.manifest) };
}

test("allocateResourceHandle is idempotent, strictly monotonic after deletion, and byte-identical to SQLite json_array keys", (t) => {
  const { db, env } = setupDb();
  t.after(() => db.close());

  const revId = randomUUID();
  const inputId = randomUUID();
  const digest = "a".repeat(64);
  const repoPath = 'dir/设计 "图" 😀.png';

  const revKeyJs = resourceKey({ environmentId: env, kind: "artifact_revision", revisionId: revId });
  const inputKeyJs = resourceKey({ environmentId: env, kind: "user_input", inputId });
  const snapKeyJs = resourceKey({
    environmentId: env,
    kind: "workspace_file",
    workspaceId: "w1",
    repoPath,
    digest,
  });

  const revKeySql = String(
    (
      db.prepare("SELECT json_array(?, 'artifact_revision', ?) AS k").get(env, revId) as {
        k: string;
      }
    ).k,
  );
  const inputKeySql = String(
    (
      db.prepare("SELECT json_array(?, 'user_input', ?) AS k").get(env, inputId) as {
        k: string;
      }
    ).k,
  );
  const snapKeySql = String(
    (
      db
        .prepare("SELECT json_array(?, 'workspace_file', json_array(?, ?, ?)) AS k")
        .get(env, "w1", repoPath, digest) as { k: string }
    ).k,
  );

  assert.equal(revKeySql, revKeyJs);
  assert.equal(inputKeySql, inputKeyJs);
  assert.equal(snapKeySql, snapKeyJs);

  const s1 = allocateResourceHandle(db, env, revKeyJs, 100);
  const s1Again = allocateResourceHandle(db, env, revKeyJs, 999);
  assert.equal(s1Again, s1);

  const s2 = allocateResourceHandle(db, env, inputKeyJs, 200);
  const s3 = allocateResourceHandle(db, env, snapKeyJs, 300);
  assert.equal(s2, s1 + 1);
  assert.equal(s3, s2 + 1);

  assert.equal(lookupHandleSerial(db, env, revKeyJs), s1);
  assert.equal(lookupHandleKey(db, env, s2), inputKeyJs);
  assert.equal(lookupHandleKey(db, "other-env", s2), null);
  assert.equal(lookupHandleKey(db, env, 0), null);
  assert.equal(lookupHandleKey(db, env, -1), null);

  // Typed reverse lookup decodes all three immutable resource kinds and rejects cross-env / malformed keys.
  assert.deepEqual(lookupHandleTarget(db, env, s1), { kind: "artifact_revision", revisionId: revId });
  assert.deepEqual(lookupHandleTarget(db, env, s2), { kind: "user_input", inputId });
  assert.deepEqual(lookupHandleTarget(db, env, s3), { kind: "workspace_file", workspaceId: "w1", repoPath, digest });
  assert.equal(lookupHandleTarget(db, "other-env", s1), null);
  assert.equal(lookupHandleTarget(db, env, 0), null);
  assert.equal(lookupHandleTarget(db, env, -1), null);
  assert.equal(lookupHandleTarget(db, env, 1.5), null);
  assert.equal(lookupHandleTarget(db, env, 999_999), null);

  assert.equal(parseHandleKey(env, "{not-json"), null);
  assert.equal(parseHandleKey(env, JSON.stringify({ kind: "artifact_revision" })), null);
  assert.equal(parseHandleKey(env, JSON.stringify([env, "artifact_revision"])), null);
  assert.equal(parseHandleKey(env, JSON.stringify([env, "artifact_revision", revId, "extra"])), null);
  assert.equal(parseHandleKey(env, JSON.stringify(["other-env", "artifact_revision", revId])), null);
  assert.equal(parseHandleKey(env, JSON.stringify([env, "unknown", revId])), null);
  assert.equal(parseHandleKey(env, JSON.stringify([env, "artifact_revision", 123])), null);
  assert.equal(parseHandleKey(env, JSON.stringify([env, "user_input", null])), null);
  assert.equal(parseHandleKey(env, JSON.stringify([env, "workspace_file", ["w1", repoPath]])), null);
  assert.equal(parseHandleKey(env, JSON.stringify([env, "workspace_file", ["w1", repoPath, digest, "extra"]])), null);
  assert.equal(parseHandleKey(env, JSON.stringify([env, "workspace_file", ["w1", 42, digest]])), null);

  // Deleting handles invalidates them immediately and AUTOINCREMENT never reuses deleted serials.
  const bulkKeys = Array.from({ length: 520 }, (_, i) =>
    resourceKey({
      environmentId: env,
      kind: "user_input",
      inputId: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
    }),
  );
  let maxBeforeDelete = s3;
  for (let i = 0; i < bulkKeys.length; i++) {
    maxBeforeDelete = allocateResourceHandle(db, env, bulkKeys[i]!, 400 + i);
  }
  assert.equal(deleteResourceHandles(db, env, [snapKeyJs, ...bulkKeys]), bulkKeys.length + 1);
  assert.equal(lookupHandleSerial(db, env, snapKeyJs), null);
  assert.equal(lookupHandleKey(db, env, s3), null);
  assert.equal(lookupHandleTarget(db, env, s3), null);

  const nextSerial = allocateResourceHandle(db, env, snapKeyJs, 5000);
  assert.ok(nextSerial > maxBeforeDelete, `expected strictly monotonic serial > ${maxBeforeDelete}, got ${nextSerial}`);
});

test("ResourceCatalog read-only handle helpers format memberPath without implicit allocation and outputs include artifact_delivery", (t) => {
  const { db, env, model } = setupDb();
  t.after(() => db.close());
  insertTurn(db, "turn-1", 1, model);
  const catalog = new ResourceCatalog(db, env);

  // projectPublication allocates handle in the same transaction.
  const { ref } = publishTestArtifact(db, env, {
    turnId: "turn-1",
    entryPath: "index.html",
    title: "Report",
  });
  const serial = catalog.handleSerialOf(ref);
  assert.ok(serial !== null && serial >= 1);
  assert.equal(catalog.formatShortRef(ref), formatShortRefHandle(serial));
  assert.equal(
    catalog.formatShortRef({ ...ref, memberPath: "assets/chart 1.png" }),
    formatShortRefHandle(serial, "assets/chart 1.png"),
  );
  assert.deepEqual(catalog.lookupHandleTarget(serial), { kind: "artifact_revision", revisionId: ref.revisionId });

  // Missing / live workspace_file (no digest) must return null without allocating rows.
  const countBefore = Number((db.prepare("SELECT count(*) n FROM resource_handles").get() as { n: number }).n);
  const missingInput: ResourceRef = {
    kind: "user_input",
    environmentId: env,
    inputId: randomUUID(),
    blobDigest: "b".repeat(64),
    mediaKind: "file",
    name: "missing.txt",
    mime: "text/plain",
    size: 10,
  };
  const liveWorkspace: ResourceRef = {
    kind: "workspace_file",
    environmentId: env,
    workspaceId: "w1",
    repoPath: "README.md",
    name: "README.md",
    mime: "text/markdown",
    size: 10,
  };
  assert.equal(catalog.handleSerialOf(missingInput), null);
  assert.equal(catalog.formatShortRef(missingInput), null);
  assert.equal(catalog.handleSerialOf(liveWorkspace), null);
  assert.equal(catalog.formatShortRef(liveWorkspace), null);
  const countAfter = Number((db.prepare("SELECT count(*) n FROM resource_handles").get() as { n: number }).n);
  assert.equal(countAfter, countBefore);

  // artifact_delivery item enters outputs(threadId), while capture artifact does not.
  db.prepare(
    "INSERT INTO items(id, thread_id, turn_id, ordinal, kind, content, created_at, updated_at) VALUES ('d1', 't1', 'turn-1', 2, 'artifact_delivery', ?, 1500, 1500)",
  ).run(JSON.stringify({ kind: "artifact_delivery", resources: [ref] }));

  const { ref: captureRef } = publishTestArtifact(db, env, {
    turnId: "turn-1",
    kind: "image",
    role: "capture",
    entryPath: "shot.png",
    mime: "image/png",
  });
  db.prepare(
    "INSERT INTO items(id, thread_id, turn_id, ordinal, kind, content, created_at, updated_at) VALUES ('cap1', 't1', 'turn-1', 3, 'tool_call', ?, 1600, 1600)",
  ).run(
    JSON.stringify({
      kind: "tool_call",
      tool: { kind: "other", name: "screenshot", category: "image", summary: "shot" },
      status: "completed",
      output: null,
      resources: [captureRef],
    }),
  );

  const outputs = catalog.outputs("t1");
  assert.equal(outputs.length, 1);
  assert.equal(outputs[0]?.ref.artifactId, ref.artifactId);
  assert.deepEqual(
    outputs[0]?.revisions.map((r) => r.ref),
    [outputs[0]?.ref],
  );
});

test("ResourceCatalog.turnDeliveries folds revisions per (turn, artifact), excludes captures/prose/incomplete tools, orders by deliveryOrdinal, and caps at 64 with accurate total", (t) => {
  const { db, env, model } = setupDb();
  t.after(() => db.close());
  insertTurn(db, "turn-1", 1, model);
  insertTurn(db, "turn-empty", 2, model);
  insertTurn(db, "turn-many", 3, model);
  const catalog = new ResourceCatalog(db, env);

  // Turn 1: Artifact A delivered twice (rev1 at ordinal 2, rev2 at ordinal 6), Artifact B once at ordinal 3,
  // completed native image gen Artifact C at ordinal 4, capture tool image D at ordinal 5,
  // running image gen Artifact E at ordinal 7, assistant_message mentioning Artifact F at ordinal 8.
  const { ref: aRev1 } = publishTestArtifact(db, env, {
    turnId: "turn-1",
    title: "Doc A",
    entryPath: "a.html",
    createdAt: 1000,
  });
  const { ref: bRev1 } = publishTestArtifact(db, env, {
    turnId: "turn-1",
    title: "Doc B",
    entryPath: "b.html",
    createdAt: 1100,
  });
  const { ref: cImg } = publishTestArtifact(db, env, {
    turnId: "turn-1",
    title: "Gen C",
    kind: "image",
    role: "deliverable",
    entryPath: "c.png",
    mime: "image/png",
    createdAt: 1200,
  });
  const { ref: dCapture } = publishTestArtifact(db, env, {
    turnId: "turn-1",
    title: "Shot D",
    kind: "image",
    role: "capture",
    entryPath: "d.png",
    mime: "image/png",
    createdAt: 1300,
  });
  const { ref: aRev2 } = publishTestArtifact(db, env, {
    artifactId: aRev1.artifactId,
    parentRevisionId: aRev1.revisionId,
    turnId: "turn-1",
    title: "Doc A",
    entryPath: "a.html",
    createdAt: 1400,
  });
  const { ref: eRunning } = publishTestArtifact(db, env, {
    turnId: "turn-1",
    title: "Running E",
    kind: "image",
    role: "deliverable",
    entryPath: "e.png",
    mime: "image/png",
    createdAt: 1500,
  });
  const { ref: fAssistantOnly } = publishTestArtifact(db, env, {
    turnId: "turn-1",
    title: "Prose F",
    entryPath: "f.html",
    createdAt: 1600,
  });

  const insertItem = db.prepare(
    "INSERT INTO items(id, thread_id, turn_id, ordinal, kind, content, created_at, updated_at) VALUES (?, 't1', ?, ?, ?, ?, ?, ?)",
  );
  insertItem.run(
    "i-a1",
    "turn-1",
    2,
    "artifact_delivery",
    JSON.stringify({ kind: "artifact_delivery", resources: [aRev1] }),
    1000,
    1000,
  );
  insertItem.run(
    "i-b1",
    "turn-1",
    3,
    "artifact_delivery",
    JSON.stringify({ kind: "artifact_delivery", resources: [bRev1] }),
    1100,
    1100,
  );
  insertItem.run(
    "i-c1",
    "turn-1",
    4,
    "tool_call",
    JSON.stringify({
      kind: "tool_call",
      tool: { kind: "other", name: "image_generation", category: "image", summary: "gen" },
      status: "completed",
      output: null,
      resources: [cImg],
    }),
    1200,
    1250,
  );
  insertItem.run(
    "i-d1",
    "turn-1",
    5,
    "tool_call",
    JSON.stringify({
      kind: "tool_call",
      tool: { kind: "other", name: "screenshot", category: "image", summary: "cap" },
      status: "completed",
      output: null,
      resources: [dCapture],
    }),
    1300,
    1300,
  );
  insertItem.run(
    "i-a2",
    "turn-1",
    6,
    "artifact_delivery",
    JSON.stringify({ kind: "artifact_delivery", resources: [aRev2] }),
    1400,
    1450,
  );
  insertItem.run(
    "i-e1",
    "turn-1",
    7,
    "tool_call",
    JSON.stringify({
      kind: "tool_call",
      tool: { kind: "other", name: "image_generation", category: "image", summary: "running" },
      status: "running",
      output: null,
      resources: [eRunning],
    }),
    1500,
    1500,
  );
  insertItem.run(
    "i-f1",
    "turn-1",
    8,
    "assistant_message",
    JSON.stringify({ kind: "assistant_message", text: "see F", resources: [fAssistantOnly] }),
    1600,
    1600,
  );

  // Turn 3: 66 distinct artifact deliveries to verify truncation at 64 with exact total = 66.
  const totalMany = TURN_DELIVERIES_MAX + 2;
  for (let i = 0; i < totalMany; i++) {
    const { ref } = publishTestArtifact(db, env, {
      turnId: "turn-many",
      title: `Many ${i}`,
      entryPath: `m${i}.html`,
      createdAt: 2000 + i,
    });
    insertItem.run(
      `i-many-${i}`,
      "turn-many",
      100 + i,
      "artifact_delivery",
      JSON.stringify({ kind: "artifact_delivery", resources: [ref] }),
      2000 + i,
      2000 + i,
    );
  }

  const deliveries = catalog.turnDeliveries("t1", ["turn-1", "turn-empty", "turn-many"]);
  assert.equal(deliveries.has("turn-empty"), false);

  const t1 = deliveries.get("turn-1");
  assert.ok(t1);
  assert.equal(t1.total, 3);
  assert.deepEqual(
    t1.items.map((d) => ({
      artifactId: d.artifactId,
      revisionId: d.revisionId,
      deliveryOrdinal: d.deliveryOrdinal,
      deliveredAt: d.deliveredAt,
      revisionCount: d.revisionCount,
    })),
    [
      {
        artifactId: bRev1.artifactId,
        revisionId: bRev1.revisionId,
        deliveryOrdinal: 3,
        deliveredAt: 1100,
        revisionCount: 1,
      },
      {
        artifactId: cImg.artifactId,
        revisionId: cImg.revisionId,
        deliveryOrdinal: 4,
        deliveredAt: 1250,
        revisionCount: 1,
      },
      {
        artifactId: aRev2.artifactId,
        revisionId: aRev2.revisionId,
        deliveryOrdinal: 6,
        deliveredAt: 1450,
        revisionCount: 2,
      },
    ],
  );
  // Image deliverable preserves blobDigest on ref.
  assert.equal(t1.items[1]?.ref.blobDigest, cImg.blobDigest);

  const tMany = deliveries.get("turn-many");
  assert.ok(tMany);
  assert.equal(tMany.total, totalMany);
  assert.equal(tMany.items.length, TURN_DELIVERIES_MAX);
  assert.equal(tMany.items[0]?.deliveryOrdinal, 100);
  assert.equal(tMany.items[TURN_DELIVERIES_MAX - 1]?.deliveryOrdinal, 100 + TURN_DELIVERIES_MAX - 1);
});

test("ResourceCatalog.turnDeliveries query plan drives from items_turn into resource_pins PK without scanning pins_thread", (t) => {
  const { db, env, model } = setupDb();
  t.after(() => db.close());

  // Seed enough turns and pins across the thread so ANALYZE statistics represent a populated conversation.
  for (let i = 1; i <= 20; i++) {
    const turnId = `turn-${i}`;
    insertTurn(db, turnId, i, model);
    const { ref } = publishTestArtifact(db, env, {
      turnId,
      title: `Doc ${i}`,
      entryPath: `d${i}.html`,
      createdAt: 1000 + i,
    });
    db.prepare(
      "INSERT INTO items(id, thread_id, turn_id, ordinal, kind, content, created_at, updated_at) VALUES (?, 't1', ?, ?, 'artifact_delivery', ?, ?, ?)",
    ).run(`i-${i}`, turnId, i * 2, JSON.stringify({ kind: "artifact_delivery", resources: [ref] }), 1000 + i, 1000 + i);
  }
  db.exec("ANALYZE");

  const catalog = new ResourceCatalog(db, env);
  const captured: Array<{ sql: string; args: unknown[] }> = [];
  const origPrepare = db.prepare.bind(db);
  Object.defineProperty(db, "prepare", {
    configurable: true,
    value: (sql: string) => {
      const stmt = origPrepare(sql);
      if (sql.includes("FROM items i")) {
        const origAll = stmt.all.bind(stmt);
        Object.defineProperty(stmt, "all", {
          configurable: true,
          value: (...args: unknown[]) => {
            captured.push({ sql, args });
            return origAll(...(args as Parameters<typeof origAll>));
          },
        });
      }
      return stmt;
    },
  });

  try {
    assert.equal(catalog.turnDeliveries("t1", ["turn-1"]).size, 1);
    assert.equal(catalog.turnDeliveries("t1", ["turn-1", "turn-2", "turn-3", "turn-4", "turn-5"]).size, 5);
  } finally {
    delete (db as unknown as Record<string, unknown>).prepare;
  }

  assert.equal(captured.length, 2);
  for (const { sql, args } of captured) {
    const plan = (origPrepare(`EXPLAIN QUERY PLAN ${sql}`).all(...(args as never[])) as Array<{ detail: string }>).map(
      (r) => r.detail,
    );
    assert.match(plan[0] ?? "", /SEARCH i USING INDEX items_turn \(turn_id=\?\)/);
    assert.match(
      plan[1] ?? "",
      /SEARCH p USING INDEX sqlite_autoindex_resource_pins_1 \(owner_kind=\? AND owner_id=\? AND thread_id=\?\)/,
    );
    assert.equal(
      plan.some(
        (line) => line.includes("pins_thread") || line.includes("sqlite_autoindex_items_2") || line.includes("SCAN"),
      ),
      false,
      `unexpected table/thread scan in plan: ${JSON.stringify(plan)}`,
    );
  }
});

test("ResourceCatalog denies expired edit_pin rows before sweep in pinnedRevisionIds and listAccessiblePage while allowing unexpired pins", (t) => {
  const { db, env, model } = setupDb();
  t.after(() => db.close());
  insertTurn(db, "turn-1", 1, model);
  db.prepare(
    `INSERT INTO threads(id, workspace_id, project_id, title, parent_thread_id, root_thread_id, depth, origin, model, permission_mode, created_at, updated_at)
     VALUES ('t2', 'w1', NULL, 'Reader', NULL, 't2', 0, 'user', ?, 'ask', 100, 100)`,
  ).run(model);

  const { ref: expiredOnlyRef } = publishTestArtifact(db, env, {
    turnId: "turn-1",
    title: "Expired Only",
    entryPath: "expired.html",
    createdAt: 1000,
  });
  const { ref: liveOnlyRef } = publishTestArtifact(db, env, {
    turnId: "turn-1",
    title: "Live Only",
    entryPath: "live.html",
    createdAt: 1100,
  });
  // Dual-revision artifact: older rev1 has an unexpired edit_pin, newer rev2 has an expired edit_pin.
  const { ref: mixedRev1 } = publishTestArtifact(db, env, {
    turnId: "turn-1",
    title: "Mixed",
    entryPath: "mixed.html",
    createdAt: 1200,
  });
  const { ref: mixedRev2 } = publishTestArtifact(db, env, {
    artifactId: mixedRev1.artifactId,
    parentRevisionId: mixedRev1.revisionId,
    turnId: "turn-1",
    title: "Mixed",
    entryPath: "mixed.html",
    createdAt: 1300,
  });

  const insertEditPin = db.prepare(
    "INSERT INTO resource_edit_pins(thread_id, resource_key, ref, expires_at) VALUES (?, ?, ?, ?)",
  );
  insertEditPin.run("t2", resourceKey(expiredOnlyRef), JSON.stringify(expiredOnlyRef), 2000);
  insertEditPin.run("t2", resourceKey(liveOnlyRef), JSON.stringify(liveOnlyRef), 3000);
  insertEditPin.run("t2", resourceKey(mixedRev1), JSON.stringify(mixedRev1), 3000);
  insertEditPin.run("t2", resourceKey(mixedRev2), JSON.stringify(mixedRev2), 2000);

  // Confirm all 4 unswept edit_pin rows still exist in resource_pins.
  assert.equal(
    (
      db.prepare("SELECT count(*) n FROM resource_pins WHERE thread_id = 't2' AND owner_kind = 'edit_pin'").get() as {
        n: number;
      }
    ).n,
    4,
  );

  const catalog = new ResourceCatalog(db, env);
  const readModel = new ReadModel(db, { environmentId: env });
  const readerThread = readModel.thread("t2")!;
  const expiredOnlyArtifact = catalog.artifact(expiredOnlyRef.artifactId);
  const liveOnlyArtifact = catalog.artifact(liveOnlyRef.artifactId);
  const mixedArtifact = catalog.artifact(mixedRev1.artifactId);

  // Before expiry (now = 1999): all pins readable; mixed artifact exposes newer rev2.
  assert.deepEqual(catalog.pinnedRevisionIds("t2", expiredOnlyRef.artifactId, 1999), [expiredOnlyRef.revisionId]);
  assert.deepEqual(catalog.pinnedRevisionIds("t2", mixedRev1.artifactId, 1999), [
    mixedRev2.revisionId,
    mixedRev1.revisionId,
  ]);
  assert.equal(
    isArtifactRevisionAuthorized(
      readModel,
      catalog,
      readerThread,
      expiredOnlyArtifact,
      expiredOnlyRef.revisionId,
      1999,
    ),
    true,
  );

  // At exact expiry boundary (now = 2000) and after (now = 2500): expired edit_pins are denied without sweep.
  for (const now of [2000, 2500]) {
    assert.deepEqual(catalog.pinnedRevisionIds("t2", expiredOnlyRef.artifactId, now), []);
    assert.deepEqual(catalog.pinnedRevisionIds("t2", liveOnlyRef.artifactId, now), [liveOnlyRef.revisionId]);
    assert.deepEqual(catalog.pinnedRevisionIds("t2", mixedRev1.artifactId, now), [mixedRev1.revisionId]);

    assert.equal(
      isArtifactRevisionAuthorized(
        readModel,
        catalog,
        readerThread,
        expiredOnlyArtifact,
        expiredOnlyRef.revisionId,
        now,
      ),
      false,
    );
    assert.equal(
      isArtifactRevisionAuthorized(readModel, catalog, readerThread, liveOnlyArtifact, liveOnlyRef.revisionId, now),
      true,
    );
    assert.equal(
      isArtifactRevisionAuthorized(readModel, catalog, readerThread, mixedArtifact, mixedRev2.revisionId, now),
      false,
    );
    assert.equal(
      isArtifactRevisionAuthorized(readModel, catalog, readerThread, mixedArtifact, mixedRev1.revisionId, now),
      true,
    );

    const page = catalog.listAccessiblePage("t2", 10, 0, { now });
    assert.deepEqual(
      page.items.map((item) => ({
        artifactId: item.artifact.id,
        visibleRevisionId: item.visibleRevisionId,
        visibleUpdatedAt: item.visibleUpdatedAt,
      })),
      [
        {
          artifactId: mixedRev1.artifactId,
          visibleRevisionId: mixedRev1.revisionId,
          visibleUpdatedAt: 1200,
        },
        {
          artifactId: liveOnlyRef.artifactId,
          visibleRevisionId: liveOnlyRef.revisionId,
          visibleUpdatedAt: 1100,
        },
      ],
    );
  }
});
