import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { resourceKey } from "@suco/protocol";
import { assertEnvironmentConsistent, migrate } from "./db.ts";
import { MIGRATIONS } from "./migrations.ts";

test("migration 55 backfills deterministic handles for existing immutable resources, skips staged/deleted inputs and P5b, and preserves pin/FTS invariants", (t) => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());

  migrate(db, MIGRATIONS.slice(0, 54));
  const env = randomUUID();
  db.prepare("INSERT OR REPLACE INTO host_meta(key, value) VALUES ('environment_id', ?)").run(env);

  const model = JSON.stringify({ provider: "codex", model: "gpt-6" });
  db.prepare(
    "INSERT INTO workspaces(id, environment_id, project_id, kind, path, version, created_at, updated_at) VALUES ('w1', ?, NULL, 'scratch', '/tmp/suco-m55', 1, 100, 100)",
  ).run(env);
  db.prepare(
    `INSERT INTO threads(id, workspace_id, project_id, title, parent_thread_id, root_thread_id, depth, origin, model, permission_mode, created_at, updated_at)
     VALUES ('t1', 'w1', NULL, 'Thread', NULL, 't1', 0, 'user', ?, 'ask', 100, 100)`,
  ).run(model);
  db.prepare(
    `INSERT INTO turns(id, thread_id, workspace_id, ordinal, status, requested_by, model, created_at, started_at, completed_at)
     VALUES ('u1', 't1', 'w1', 1, 'completed', 'user', ?, 100, 100, 200)`,
  ).run(model);

  const digestA = "a".repeat(64);
  const digestB = "b".repeat(64);
  const digestSnap = "c".repeat(64);
  const insertBlob = db.prepare("INSERT INTO blobs(environment_id, digest, size, created_at) VALUES (?, ?, ?, ?)");
  insertBlob.run(env, digestA, 10, 100);
  insertBlob.run(env, digestB, 10, 100);
  insertBlob.run(env, digestSnap, 20, 100);

  // Seed resources with deliberate timestamp ties to verify (created_at ASC, kind_rank ASC, resource_key ASC).
  const artId = randomUUID();
  const revEarly = "10000000-0000-4000-8000-000000000001";
  const revTied = "20000000-0000-4000-8000-000000000002";
  const man1 = randomUUID();
  const man2 = randomUUID();

  db.exec("BEGIN; PRAGMA defer_foreign_keys = ON;");
  db.prepare(
    "INSERT INTO manifests(id, environment_id, entry_path, digest, total_size, created_at) VALUES (?, ?, 'a.html', ?, 10, 500)",
  ).run(man1, env, digestA);
  db.prepare(
    "INSERT INTO manifest_entries(manifest_id, environment_id, path, blob_digest, size, mime) VALUES (?, ?, 'a.html', ?, 10, 'text/html')",
  ).run(man1, env, digestA);
  db.prepare(
    "INSERT INTO manifests(id, environment_id, entry_path, digest, total_size, created_at) VALUES (?, ?, 'a.html', ?, 10, 1000)",
  ).run(man2, env, digestB);
  db.prepare(
    "INSERT INTO manifest_entries(manifest_id, environment_id, path, blob_digest, size, mime) VALUES (?, ?, 'a.html', ?, 10, 'text/html')",
  ).run(man2, env, digestB);
  db.prepare(
    "INSERT INTO artifacts(id, environment_id, thread_id, turn_id, title, kind, role, head_revision_id, created_at, updated_at) VALUES (?, ?, 't1', 'u1', 'A', 'html', 'deliverable', ?, 500, 1000)",
  ).run(artId, env, revTied);
  db.prepare(
    "INSERT INTO artifact_revisions(id, artifact_id, environment_id, manifest_id, parent_revision_id, author_kind, author_id, source_turn_id, created_at) VALUES (?, ?, ?, ?, NULL, 'agent', 'agent', 'u1', 500)",
  ).run(revEarly, artId, env, man1);
  db.prepare(
    "INSERT INTO artifact_revisions(id, artifact_id, environment_id, manifest_id, parent_revision_id, author_kind, author_id, source_turn_id, created_at) VALUES (?, ?, ?, ?, ?, 'agent', 'agent', 'u1', 1000)",
  ).run(revTied, artId, env, man2, revEarly);
  db.exec("COMMIT;");

  const committedInputId = "30000000-0000-4000-8000-000000000003";
  const stagedInputId = "40000000-0000-4000-8000-000000000004";
  const deletedInputId = "50000000-0000-4000-8000-000000000005";
  const insertInput = db.prepare(
    "INSERT INTO user_inputs(id, environment_id, blob_digest, media_kind, name, mime, size, state, created_at, committed_at, expires_at, actor_id) VALUES (?, ?, ?, 'file', ?, 'text/plain', 10, ?, ?, ?, ?, 'actor')",
  );
  insertInput.run(committedInputId, env, digestA, "committed.txt", "committed", 1000, 1000, null);
  insertInput.run(stagedInputId, env, digestA, "staged.txt", "staged", 900, null, 2000);
  insertInput.run(deletedInputId, env, digestA, "deleted.txt", "deleted", 800, 800, null);

  const snapPath = 'docs/报告 "v1".png';
  db.prepare(
    "INSERT INTO workspace_snapshots(environment_id, workspace_id, repo_path, digest, size, mime, mode, created_at) VALUES (?, 'w1', ?, ?, 20, 'image/png', NULL, 1000)",
  ).run(env, snapPath, digestSnap);

  // Pre-v55 assistant message mentioning the artifact (P5b must NOT synthesize historical artifact_delivery items).
  const historicalRef = {
    kind: "artifact_revision",
    environmentId: env,
    artifactId: artId,
    revisionId: revTied,
    manifestId: man2,
    entryPath: "a.html",
    title: "A",
    artifactKind: "html",
    mime: "text/html",
    size: 10,
  };
  db.prepare(
    "INSERT INTO items(id, thread_id, turn_id, ordinal, kind, content, created_at, updated_at) VALUES ('hist-msg', 't1', 'u1', 1, 'assistant_message', ?, 1000, 1000)",
  ).run(JSON.stringify({ kind: "assistant_message", text: "historical reply", resources: [historicalRef] }));

  migrate(db, MIGRATIONS);

  // Strict table + UNIQUE(environment_id, resource_key) autoindex (no redundant explicit index).
  assert.equal(
    (db.prepare("SELECT strict FROM pragma_table_list WHERE name = 'resource_handles'").get() as { strict: number })
      ?.strict,
    1,
  );
  assert.equal(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'resource_handles_env_key'").get(),
    undefined,
  );
  const handleIndexes = db.prepare("PRAGMA index_list('resource_handles')").all() as Array<{
    name: string;
    unique: number;
    origin: string;
  }>;
  assert.equal(handleIndexes.length, 1);
  assert.equal(handleIndexes[0]?.unique, 1);
  const handleIndexCols = db.prepare(`PRAGMA index_info('${handleIndexes[0]!.name}')`).all() as Array<{ name: string }>;
  assert.deepEqual(
    handleIndexCols.map((c) => c.name),
    ["environment_id", "resource_key"],
  );
  const handlePlan = db
    .prepare("EXPLAIN QUERY PLAN SELECT serial FROM resource_handles WHERE environment_id = ? AND resource_key = ?")
    .all(env, "k") as Array<{ detail: string }>;
  assert.match(handlePlan[0]?.detail ?? "", /USING (?:COVERING )?INDEX sqlite_autoindex_resource_handles_1/);

  // queue_entries has failed_assets persistence column.
  const queueColumns = db.prepare("PRAGMA table_info('queue_entries')").all() as Array<{ name: string }>;
  assert.ok(queueColumns.some((c) => c.name === "failed_assets"));

  // Deterministic backfill order:
  // 1: revEarly (created_at=500, rank=1)
  // 2: revTied (created_at=1000, rank=1)
  // 3: committedInputId (created_at=1000, rank=2)
  // 4: workspace_snapshot (created_at=1000, rank=3)
  // staged and deleted user_inputs must be excluded.
  const rows = db
    .prepare("SELECT serial, environment_id, resource_key, created_at FROM resource_handles ORDER BY serial ASC")
    .all() as Array<{ serial: number; environment_id: string; resource_key: string; created_at: number }>;

  const expectedKeys = [
    resourceKey({ environmentId: env, kind: "artifact_revision", revisionId: revEarly }),
    resourceKey({ environmentId: env, kind: "artifact_revision", revisionId: revTied }),
    resourceKey({ environmentId: env, kind: "user_input", inputId: committedInputId }),
    resourceKey({
      environmentId: env,
      kind: "workspace_file",
      workspaceId: "w1",
      repoPath: snapPath,
      digest: digestSnap,
    }),
  ];
  assert.deepEqual(
    rows.map((r) => ({ serial: r.serial, env: r.environment_id, key: r.resource_key })),
    expectedKeys.map((key, idx) => ({ serial: idx + 1, env, key })),
  );

  // P5b skipped: no historical artifact_delivery items synthesized.
  assert.equal(
    (db.prepare("SELECT count(*) n FROM items WHERE kind = 'artifact_delivery'").get() as { n: number }).n,
    0,
  );

  // New artifact_delivery item auto-pins via pin_item and is NOT indexed in items_fts.
  db.prepare(
    "INSERT INTO items(id, thread_id, turn_id, ordinal, kind, content, created_at, updated_at) VALUES ('deliv-1', 't1', 'u1', 2, 'artifact_delivery', ?, 1100, 1100)",
  ).run(JSON.stringify({ kind: "artifact_delivery", resources: [historicalRef] }));
  assert.equal(
    (
      db
        .prepare(
          "SELECT count(*) n FROM resource_pins WHERE owner_kind = 'item' AND owner_id = 'deliv-1' AND artifact_id = ?",
        )
        .get(artId) as { n: number }
    ).n,
    1,
  );
  const delivRowid = (db.prepare("SELECT rowid FROM items WHERE id = 'deliv-1'").get() as { rowid: number }).rowid;
  assert.equal(db.prepare("SELECT 1 FROM items_fts WHERE rowid = ?").get(delivRowid), undefined);

  // UserMessage & QueueEntry inlineAssets auto-pin and unpin via triggers.
  const inputRef = {
    kind: "user_input",
    environmentId: env,
    inputId: committedInputId,
    blobDigest: digestA,
    mediaKind: "file",
    name: "committed.txt",
    mime: "text/plain",
    size: 10,
  };
  db.prepare(
    "INSERT INTO items(id, thread_id, turn_id, ordinal, kind, content, created_at, updated_at) VALUES ('um-inline', 't1', 'u1', 3, 'user_message', ?, 1200, 1200)",
  ).run(
    JSON.stringify({
      kind: "user_message",
      text: "see ref",
      resources: [],
      inlineAssets: [{ target: "suco://ref/3-1", ref: inputRef }],
    }),
  );
  assert.equal(
    (
      db.prepare("SELECT count(*) n FROM resource_pins WHERE owner_kind = 'item' AND owner_id = 'um-inline'").get() as {
        n: number;
      }
    ).n,
    1,
  );
  db.prepare("DELETE FROM items WHERE id = 'um-inline'").run();
  assert.equal(
    (
      db.prepare("SELECT count(*) n FROM resource_pins WHERE owner_kind = 'item' AND owner_id = 'um-inline'").get() as {
        n: number;
      }
    ).n,
    0,
  );

  db.prepare(
    `INSERT INTO queue_entries(id, thread_id, text, resources, inline_assets, failed_assets, asset_binding_truncated, position, steering, paused_at, pause_reason, created_at)
     VALUES ('q-inline', 't1', 'queued', '[]', ?, ?, 1, 1, 0, NULL, NULL, 1300)`,
  ).run(
    JSON.stringify([{ target: "suco://ref/2-4", ref: historicalRef }]),
    JSON.stringify([{ target: "suco://ref/9-1", reason: "outside_scope" }]),
  );
  assert.equal(
    (
      db
        .prepare(
          "SELECT count(*) n FROM resource_pins WHERE owner_kind = 'queue' AND owner_id = 'q-inline' AND artifact_id = ?",
        )
        .get(artId) as { n: number }
    ).n,
    1,
  );
  assert.deepEqual(
    JSON.parse(
      String(
        (db.prepare("SELECT failed_assets FROM queue_entries WHERE id = 'q-inline'").get() as { failed_assets: string })
          .failed_assets,
      ),
    ),
    [{ target: "suco://ref/9-1", reason: "outside_scope" }],
  );
  db.prepare("DELETE FROM queue_entries WHERE id = 'q-inline'").run();
  assert.equal(
    (
      db.prepare("SELECT count(*) n FROM resource_pins WHERE owner_kind = 'queue' AND owner_id = 'q-inline'").get() as {
        n: number;
      }
    ).n,
    0,
  );

  // Environment consistency covers resource_handles.
  assertEnvironmentConsistent(db, env);
  db.prepare("INSERT INTO resource_handles(environment_id, resource_key, created_at) VALUES (?, 'foreign-key', 1)").run(
    randomUUID(),
  );
  assert.throws(() => assertEnvironmentConsistent(db, env), /resource_handles/);
});

test("migration 56 reconciles pre-final v55 databases missing failed_assets or carrying redundant resource_handles_env_key", (t) => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  migrate(db, MIGRATIONS.slice(0, 54));
  // Simulate an already-upgraded pre-final v55 DB (had explicit resource_handles_env_key, no failed_assets).
  db.exec(`
    CREATE TABLE resource_handles (
      serial INTEGER PRIMARY KEY AUTOINCREMENT,
      environment_id TEXT NOT NULL,
      resource_key TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      UNIQUE(environment_id, resource_key)
    ) STRICT;
    CREATE INDEX resource_handles_env_key ON resource_handles(environment_id, resource_key);
    ALTER TABLE queue_entries ADD COLUMN inline_assets TEXT;
    ALTER TABLE queue_entries ADD COLUMN asset_binding_truncated INTEGER NOT NULL DEFAULT 0 CHECK(asset_binding_truncated IN (0, 1));
    ALTER TABLE tasks ADD COLUMN total_deliverables INTEGER;
    ALTER TABLE tasks ADD COLUMN deliverables_truncated INTEGER NOT NULL DEFAULT 0 CHECK(deliverables_truncated IN (0, 1));
    PRAGMA user_version = 55;
  `);

  migrate(db, MIGRATIONS);

  const indexes = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'resource_handles'")
    .all() as Array<{ name: string }>;
  assert.equal(
    indexes.some((i) => i.name === "resource_handles_env_key"),
    false,
  );
  const cols = db.prepare("PRAGMA table_info(queue_entries)").all() as Array<{ name: string }>;
  assert.equal(
    cols.some((c) => c.name === "failed_assets"),
    true,
  );
});

test("migration 58 backfills live tasks and surviving task events without fabricating pruned history or resurrecting deleted tasks", (t) => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec("PRAGMA foreign_keys = ON;");
  migrate(db, MIGRATIONS.slice(0, 57));

  const target = JSON.stringify({ provider: "codex", model: "gpt-6", effort: null, speed: null, ultracode: false });
  const insertTask = db.prepare(
    `INSERT INTO tasks (
       id, requester_thread_id, child_thread_id, title, task, context, project_id, target, context_mode,
       permission_mode, source, generation, status, summary, error, outer_task_id, outer_generation,
       started_at, result_turn_id, ordinal, created_at, updated_at, completed_at, number, wave_id, wave_title,
       wave_started_at, work_ms
     ) VALUES (?, 'req', ?, ?, 'work', NULL, NULL, ?, 'task_only', 'ask', 'agent', ?, 'completed', NULL, NULL, ?, ?, 100, NULL, ?, 100, 200, 200, ?, ?, ?, 100, 50)`,
  );
  const addTask = (id: string, gen: number, outerId: string | null, outerGen: number | null, ord: number) =>
    insertTask.run(id, `child-${id}`, id, target, gen, outerId, outerGen, ord, ord, id, id);

  let seq = 0;
  const addEvent = (type: "task.created" | "task.changed", task: Record<string, unknown>) =>
    db
      .prepare("INSERT INTO events (event_id, type, payload, occurred_at, command_id) VALUES (?, ?, ?, ?, NULL)")
      .run(`ev-${++seq}`, type, JSON.stringify({ task }), 100 + seq);

  addTask("t-single", 1, null, null, 1);
  addTask("t-full", 3, "t-outer", 2, 2);
  addTask("t-partial", 3, null, null, 3);
  addTask("t-pruned", 4, "t-deleted-outer", 1, 4);
  addTask("t-reused", 2, null, null, 5);

  // Deleted task, malformed JSON, full multi-gen + corrupt half-pair, partially pruned gen 1, and old ID incarnation.
  addEvent("task.created", { id: "t-deleted", generation: 1, outerTaskId: "t-outer", outerGeneration: 1 });
  addEvent("task.changed", { id: "t-deleted", generation: 2, outerTaskId: null, outerGeneration: null });
  db.prepare(
    "INSERT INTO events (event_id, type, payload, occurred_at, command_id) VALUES ('ev-bad', 'task.changed', '{bad', 150, NULL)",
  ).run();
  addEvent("task.created", { id: "t-full", generation: 1, outerTaskId: "t-outer", outerGeneration: 1 });
  addEvent("task.changed", { id: "t-full", generation: 2, outerTaskId: null, outerGeneration: null });
  addEvent("task.changed", { id: "t-full", generation: 2, outerTaskId: "bad-half", outerGeneration: null });
  addEvent("task.changed", { id: "t-full", generation: 3, outerTaskId: "t-outer", outerGeneration: 2 });
  addEvent("task.changed", { id: "t-partial", generation: 2, outerTaskId: "t-deleted-outer", outerGeneration: 1 });
  addEvent("task.changed", { id: "t-partial", generation: 3, outerTaskId: null, outerGeneration: null });
  addEvent("task.created", { id: "t-reused", generation: 1, outerTaskId: "old-outer", outerGeneration: 1 });
  addEvent("task.changed", { id: "t-reused", generation: 2, outerTaskId: "old-outer", outerGeneration: 2 });
  addEvent("task.created", { id: "t-reused", generation: 1, outerTaskId: "new-outer", outerGeneration: 1 });
  addEvent("task.changed", { id: "t-reused", generation: 2, outerTaskId: null, outerGeneration: null });

  migrate(db, MIGRATIONS);

  const rows = (
    db
      .prepare(
        "SELECT task_id, generation, outer_task_id, outer_generation FROM task_generations ORDER BY task_id, generation",
      )
      .all() as Array<Record<string, unknown>>
  ).map((r) => ({ ...r }));

  assert.deepEqual(rows, [
    { task_id: "t-full", generation: 1, outer_task_id: "t-outer", outer_generation: 1 },
    { task_id: "t-full", generation: 2, outer_task_id: null, outer_generation: null },
    { task_id: "t-full", generation: 3, outer_task_id: "t-outer", outer_generation: 2 },
    { task_id: "t-partial", generation: 2, outer_task_id: "t-deleted-outer", outer_generation: 1 },
    { task_id: "t-partial", generation: 3, outer_task_id: null, outer_generation: null },
    { task_id: "t-pruned", generation: 4, outer_task_id: "t-deleted-outer", outer_generation: 1 },
    { task_id: "t-reused", generation: 1, outer_task_id: "new-outer", outer_generation: 1 },
    { task_id: "t-reused", generation: 2, outer_task_id: null, outer_generation: null },
    { task_id: "t-single", generation: 1, outer_task_id: null, outer_generation: null },
  ]);
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
});
