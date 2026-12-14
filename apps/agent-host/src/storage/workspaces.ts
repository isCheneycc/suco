import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { EnvironmentId } from "@suco/protocol";
import { EventStore } from "../orchestration/eventStore.ts";
import { project } from "../orchestration/projector.ts";
import { initialWorkspace, localId, scratchId, scratchPath } from "../workspaces/binding.ts";

export function defaultScratchRoot(db: DatabaseSync) {
  const file = db.location();
  return file ? join(dirname(file), "scratch") : join(tmpdir(), `suco-scratch-${randomUUID()}`);
}

// Called inside migration 32's transaction, before the orchestrator opens the environment.
export function migrateWorkspaces(db: DatabaseSync, scratchRoot = defaultScratchRoot(db)) {
  db.exec(`
    CREATE TABLE workspaces (
      id TEXT PRIMARY KEY, environment_id TEXT NOT NULL, project_id TEXT,
      kind TEXT NOT NULL CHECK(kind IN ('local','scratch','worktree')),
      path TEXT NOT NULL, version INTEGER NOT NULL CHECK(version >= 1),
      source_workspace_id TEXT, base_ref TEXT, branch TEXT,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      CHECK ((kind = 'scratch') = (project_id IS NULL)),
      UNIQUE(environment_id, kind, path)
    ) STRICT;
    ALTER TABLE projects ADD COLUMN default_workspace_id TEXT;
    ALTER TABLE threads ADD COLUMN workspace_id TEXT;
    CREATE INDEX threads_workspace ON threads(workspace_id);
    ALTER TABLE turns ADD COLUMN workspace_id TEXT;
    ALTER TABLE turns ADD COLUMN workspace_version INTEGER CHECK(workspace_version >= 1);
    ALTER TABLE file_touches ADD COLUMN file_key TEXT;
    ALTER TABLE file_touches ADD COLUMN physical_key TEXT;
    CREATE INDEX touches_file ON file_touches(file_key, touched_at);
    CREATE INDEX touches_physical ON file_touches(physical_key, touched_at);
  `);
  const projects = db.prepare("SELECT id, path, created_at FROM projects").all();
  const roots = db
    .prepare(
      "SELECT root_thread_id, min(created_at) AS created_at FROM threads WHERE project_id IS NULL GROUP BY root_thread_id",
    )
    .all();
  if (!projects.length && !roots.length) return;
  db.prepare("INSERT OR IGNORE INTO host_meta(key,value) VALUES ('environment_id',?)").run(randomUUID());
  const env = EnvironmentId.parse(db.prepare("SELECT value FROM host_meta WHERE key='environment_id'").get()?.value);
  // Preserve a sequence-addressable baseline even after a migrated thread and its project have been deleted.
  const events = new EventStore(db);
  const create = (workspace: ReturnType<typeof initialWorkspace>) => {
    project(db, events.append({ type: "workspace.created", payload: { workspace } }, Date.now(), null));
  };
  for (const p of projects) {
    const id = localId(String(p.id));
    create(initialWorkspace(env, id, String(p.id), String(p.path), Number(p.created_at)));
    db.prepare("UPDATE projects SET default_workspace_id=? WHERE id=?").run(id, p.id!);
  }
  db.exec(
    "UPDATE threads SET workspace_id=(SELECT default_workspace_id FROM projects WHERE id=threads.project_id) WHERE project_id IS NOT NULL",
  );
  for (const row of roots) {
    const root = String(row.root_thread_id);
    const id = scratchId(root);
    create(initialWorkspace(env, id, null, scratchPath(scratchRoot, root), Number(row.created_at)));
    db.prepare("UPDATE threads SET workspace_id=? WHERE root_thread_id=? AND project_id IS NULL").run(id, root);
  }
  db.exec(
    "UPDATE turns SET workspace_id=(SELECT workspace_id FROM threads WHERE id=turns.thread_id), workspace_version=1",
  );
}
