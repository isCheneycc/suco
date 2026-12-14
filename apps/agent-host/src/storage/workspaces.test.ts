import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { realpathSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { OrchestrationSnapshot } from "@suco/protocol";
import { project as projectEvent } from "../orchestration/projector.ts";
import { ReadModel } from "../orchestration/readModel.ts";
import { Orchestrator } from "../orchestration/orchestrator.ts";
import { threadCwd } from "../sessions/cwd.ts";
import { makeTempDir } from "../temp.ts";
import { confirm, THREAD_DEFAULTS } from "../testing/fixtures.ts";
import { migrate, openDatabase } from "./db.ts";
import { MIGRATIONS } from "./migrations.ts";

test("migration 32 preserves project and task-tree workspace bindings across a v31 upgrade and restart", (t) => {
  const base = makeTempDir("suco-migration32-");
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const dbPath = join(base, "old.sqlite");
  const old = new DatabaseSync(dbPath);
  migrate(old, MIGRATIONS.slice(0, 31));
  const environmentId = randomUUID();
  old.prepare("INSERT INTO host_meta VALUES ('environment_id',?)").run(environmentId);
  old.exec(`
 INSERT INTO projects VALUES('p','name','/project',1,2);
 INSERT INTO threads(id,project_id,title,parent_thread_id,root_thread_id,depth,origin,created_at,updated_at)
 VALUES ('a','p','a',NULL,'a',0,'user',1,2),('b','p','b','a','a',1,'delegation',2,3),
 ('loose',NULL,'c',NULL,'loose',0,'user',3,4),('side',NULL,'d','loose','loose',0,'side',4,5);
 INSERT INTO turns(id,thread_id,ordinal,status,requested_by,model,created_at)
 SELECT 'turn-'||id,id,1,'completed','user',model,created_at FROM threads;`);
  // Exercise the migration sequence explicitly. Runtime startup preserves legacy environments for rollback.
  migrate(old, MIGRATIONS);
  old.close();
  const db = openDatabase(dbPath);
  assert.equal(db.prepare("PRAGMA user_version").get()?.user_version, MIGRATIONS.length);
  const read = new Orchestrator(db).readModel;
  const { projects, workspaces, threads } = OrchestrationSnapshot.parse(read.snapshot());
  assert.equal(workspaces.length, 2);
  const project = projects[0]!;
  assert.ok(!("path" in project));
  assert.equal(read.requireWorkspace(project.defaultWorkspaceId).path, "/project");
  assert.equal(read.requireWorkspace(project.defaultWorkspaceId).environmentId, environmentId);
  const scratch = read.requireWorkspace(read.thread("loose")!.workspaceId);
  const hash = createHash("sha256").update("loose").digest("hex").slice(0, 32);
  assert.equal(scratch.path, join(realpathSync(base), "scratch", hash));
  for (const thread of threads) {
    assert.equal(thread.workspaceId, thread.projectId === null ? scratch.id : project.defaultWorkspaceId);
    const turn = read.turn("turn-" + thread.id)!;
    assert.deepEqual([turn.workspaceId, turn.workspaceVersion], [thread.workspaceId, 1]);
  }
  db.close();
  const restart = openDatabase(dbPath);
  assert.deepEqual(new Orchestrator(restart).readModel.workspaces(), workspaces);
  restart.close();
});

test("fresh v32 uses Workspace exclusively and never deletes a user's local directory", (t) => {
  const base = makeTempDir("suco-local-");
  const db = openDatabase(":memory:");
  t.after(() => {
    db.close();
    rmSync(base, { recursive: true, force: true });
  });
  const o = new Orchestrator(db);
  const read = o.readModel;
  assert.deepEqual(read.snapshot().workspaces, []);
  const path = join(base, "repo");
  mkdirSync(path);
  writeFileSync(join(path, "keep"), "owned");
  o.dispatch({ commandId: "1", command: { type: "project.create", projectId: "p", name: "repo", path } });
  o.dispatch({
    commandId: "2",
    command: { type: "thread.create", threadId: "t", projectId: "p", title: "t", ...THREAD_DEFAULTS },
  });
  const thread = read.thread("t")!;
  db.exec("UPDATE projects SET path='/unusable-history'");
  assert.equal(threadCwd(read, thread), path);
  assert.equal(read.projectByPath(path)?.id, "p");
  assert.equal(read.projectByPath("/unusable-history"), undefined);
  o.dispatch({ commandId: "3", command: { type: "project.delete", projectId: "p", confirmed: confirm(["t"]) } });
  assert.equal(read.workspace(thread.workspaceId), undefined);
  assert.throws(() => threadCwd(read, thread), /missing workspace/);
  assert.equal(readFileSync(join(path, "keep"), "utf8"), "owned");
});

test("a scratch directory may also be a local project in v31 and v32", (t) => {
  const base = realpathSync(makeTempDir("suco-migration32-"));
  const db = new DatabaseSync(join(base, "old.sqlite"));
  t.after(() => {
    db.close();
    rmSync(base, { recursive: true, force: true });
  });
  migrate(db, MIGRATIONS.slice(0, 31));
  const root = join(base, "scratch");
  const path = join(root, createHash("sha256").update("s").digest("hex").slice(0, 32));
  db.prepare("INSERT INTO projects VALUES ('p','project',?,1,1)").run(path);
  db.exec(
    "INSERT INTO threads(id,project_id,title,root_thread_id,depth,origin,created_at,updated_at) VALUES ('s',NULL,'s','s',0,'user',1,1)",
  );
  migrate(db, MIGRATIONS);
  const o = new Orchestrator(db, { scratchRoot: root });
  const read = o.readModel;
  assert.deepEqual(
    read
      .workspaces()
      .map((w) => w.kind)
      .toSorted(),
    ["local", "scratch"],
  );
  o.dispatch({ commandId: "del", command: { type: "project.delete", projectId: "p", confirmed: confirm([]) } });
  o.dispatch({ commandId: "create", command: { type: "project.create", projectId: "q", name: "again", path } });
  assert.equal(read.projectByPath(path)?.id, "q");
  assert.equal(threadCwd(read, read.thread("s")!), path);
});

test("deleted v31 threads retain the workspace at the time of their post-upgrade edit", (t) => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  migrate(db, MIGRATIONS.slice(0, 31));
  db.exec(`
  INSERT INTO projects VALUES ('p','project','/peer',1,1);
  INSERT INTO threads(id,project_id,title,root_thread_id,depth,origin,created_at,updated_at) VALUES ('b','p','b','b',0,'user',1,1);
  INSERT INTO events(event_id,type,payload,occurred_at) VALUES ('created','thread.created','{"thread":{"id":"b","projectId":"p","rootThreadId":"b"}}',1);`);
  migrate(db, MIGRATIONS);
  const o = new Orchestrator(db);
  const read = o.readModel;
  const workspace = read.requireWorkspace(read.thread("b")!.workspaceId);
  o.dispatch({
    commandId: "write",
    command: { type: "files.recordTouches", threadId: "b", turnId: null, paths: ["sub/a"], source: "tool" },
  });
  const sequence = o.events.headSequence();
  o.dispatch({ commandId: "del", command: { type: "project.delete", projectId: "p", confirmed: confirm(["b"]) } });
  assert.equal(read.workspace(workspace.id), undefined);
  assert.deepEqual(read.formerWorkspace("b", sequence), workspace);
});

test("replay from sequence zero rebuilds both legacy project and scratch bindings from the migration baseline", (t) => {
  const source = new DatabaseSync(":memory:");
  const target = openDatabase(":memory:");
  t.after(() => {
    source.close();
    target.close();
  });
  migrate(source, MIGRATIONS.slice(0, 31));
  source.exec(`INSERT INTO projects VALUES('p','Project','/repo',1,1);
    INSERT INTO threads(id,project_id,title,root_thread_id,depth,origin,created_at,updated_at)
    VALUES ('a','p','a','a',0,'user',1,1),('b',NULL,'b','b',0,'user',1,1);`);
  const event = source.prepare("INSERT INTO events(event_id,type,payload,occurred_at) VALUES(?,?,?,1)");
  event.run(
    randomUUID(),
    "project.created",
    JSON.stringify({ project: { id: "p", name: "Project", path: "/repo", createdAt: 1 } }),
  );
  for (const id of ["a", "b"]) {
    event.run(
      randomUUID(),
      "thread.created",
      JSON.stringify({
        thread: {
          id,
          projectId: id === "a" ? "p" : null,
          title: id,
          parentThreadId: null,
          rootThreadId: id,
          depth: 0,
          origin: "user",
          pinnedAt: null,
          archivedAt: null,
          createdAt: 1,
          updatedAt: 1,
        },
      }),
    );
  }
  migrate(source, MIGRATIONS);
  const { events, readModel } = new Orchestrator(source);
  const replay = new ReadModel(target);
  for (const entry of events.readAfter(0, 100)) projectEvent(target, entry);
  assert.equal(replay.workspaces().length, 2);
  assert.deepEqual(replay.workspaces(), readModel.workspaces());
  for (const id of ["a", "b"]) {
    const workspace = replay.requireWorkspace(replay.thread(id)!.workspaceId);
    assert.equal(workspace.id, readModel.thread(id)!.workspaceId);
    assert.equal(workspace.kind, id === "a" ? "local" : "scratch");
  }
  assert.equal(replay.requireWorkspace(replay.project("p")!.defaultWorkspaceId).path, "/repo");
});
