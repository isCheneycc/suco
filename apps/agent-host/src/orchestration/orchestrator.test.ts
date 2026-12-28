import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { Command, OrchestrationEvent, Thread } from "@suco/protocol";
import { openDatabase, transaction } from "../storage/db.ts";
import { Orchestrator } from "./orchestrator.ts";
import { project } from "./projector.ts";
import { ReadModel } from "./readModel.ts";
import { CommandRejected } from "./types.ts";
import { confirm, confirmCurrent, THREAD_DEFAULTS } from "../testing/fixtures.ts";

function setup() {
  let clock = 1_000;
  const db = openDatabase(":memory:");
  const orchestrator = new Orchestrator(db, { now: () => clock });
  let n = 0;
  const run = (command: Command) => orchestrator.dispatch({ commandId: `c${++n}`, command });
  return { db, orchestrator, run, tick: (ms = 1) => (clock += ms) };
}

const rejectedWith = (code: string) => (error: unknown) => error instanceof CommandRejected && error.code === code;

/** Child threads only come from delegation; tests insert them through the same append + project path. */
function insertChild(o: ReturnType<typeof setup>, id: string, parent: Thread) {
  const thread: Thread = {
    ...parent,
    id,
    parentThreadId: parent.id,
    rootThreadId: parent.rootThreadId,
    depth: parent.depth + 1,
    origin: "delegation",
    archivedAt: null,
    archivedWith: null,
  };
  transaction(o.db, () =>
    project(o.db, o.orchestrator.events.append({ type: "thread.created", payload: { thread } }, 1, null)),
  );
  return thread;
}

describe("orchestrator", () => {
  test("project and thread lifecycle updates the projections", () => {
    const o = setup();
    o.run({ type: "project.create", projectId: "p1", name: "suco", path: "/work/suco" });
    o.run({ type: "thread.create", threadId: "t1", projectId: "p1", title: "first", ...THREAD_DEFAULTS });
    o.run({ type: "thread.create", threadId: "t2", projectId: null, title: "", ...THREAD_DEFAULTS });
    o.tick();
    o.run({ type: "thread.rename", threadId: "t1", title: "renamed" });
    o.run({ type: "thread.setPinned", threadId: "t1", pinned: true });
    o.run({ type: "project.rename", projectId: "p1", name: "Suco" });

    const { projects, threads, sequence } = o.orchestrator.readModel.snapshot();
    assert.equal(sequence, 8);
    assert.deepEqual(projects, [
      { id: "p1", name: "Suco", defaultWorkspaceId: threads.find((t) => t.id === "t1")!.workspaceId, createdAt: 1000 },
    ]);
    assert.equal(threads.length, 2);
    const t1 = threads.find((t) => t.id === "t1")!;
    assert.equal(t1.title, "renamed");
    assert.equal(t1.pinnedAt, 1001);
    assert.equal(t1.rootThreadId, "t1");
    assert.equal(threads.find((t) => t.id === "t2")!.projectId, null);
  });

  test("a repeated commandId returns the stored result without new events", () => {
    const o = setup();
    const envelope = {
      commandId: "same",
      command: { type: "thread.create", threadId: "t1", projectId: null, title: "", ...THREAD_DEFAULTS } as const,
    };
    const first = o.orchestrator.dispatch(envelope);
    const second = o.orchestrator.dispatch(envelope);
    assert.deepEqual(first, { sequence: 2, duplicate: false });
    assert.deepEqual(second, { sequence: 2, duplicate: true });
    assert.equal(o.orchestrator.events.headSequence(), 2);
  });

  test("a rejected command writes nothing, and its commandId can be retried", () => {
    const o = setup();
    const create = {
      type: "thread.create",
      threadId: "t1",
      projectId: "missing",
      title: "",
      ...THREAD_DEFAULTS,
    } as const;
    assert.throws(
      () => o.orchestrator.dispatch({ commandId: "x", command: create }),
      rejectedWith("project_not_found"),
    );
    assert.equal(o.orchestrator.events.headSequence(), 0);
    assert.equal(o.db.prepare("SELECT count(*) AS n FROM command_receipts").get()!.n, 0);

    o.run({ type: "project.create", projectId: "missing", name: "now exists", path: "/p" });
    assert.equal(o.orchestrator.dispatch({ commandId: "x", command: create }).duplicate, false);
  });

  test("commands that change nothing produce no events", () => {
    const o = setup();
    o.run({ type: "thread.create", threadId: "t1", projectId: null, title: "a", ...THREAD_DEFAULTS });
    assert.deepEqual(o.run({ type: "thread.rename", threadId: "t1", title: "a" }), {
      sequence: null,
      duplicate: false,
    });
    assert.equal(o.run({ type: "thread.setPinned", threadId: "t1", pinned: false }).sequence, null);
    assert.equal(o.run({ type: "thread.unarchive", threadId: "t1" }).sequence, null);
    assert.equal(o.orchestrator.events.headSequence(), 2);
  });

  test("project rules: unique id and path", () => {
    const o = setup();
    o.run({ type: "project.create", projectId: "p1", name: "a", path: "/a" });
    assert.throws(
      () => o.run({ type: "project.create", projectId: "p1", name: "b", path: "/b" }),
      rejectedWith("project_exists"),
    );
    assert.throws(
      () => o.run({ type: "project.create", projectId: "p2", name: "b", path: "/a" }),
      rejectedWith("project_path_taken"),
    );
  });

  test("deleting a project deletes its threads (archived ones and all descendants too) first, nothing else", () => {
    const o = setup();
    o.run({ type: "project.create", projectId: "p1", name: "a", path: "/a" });
    o.run({ type: "project.create", projectId: "p2", name: "b", path: "/b" });
    o.run({ type: "thread.create", threadId: "t1", projectId: "p1", title: "", ...THREAD_DEFAULTS });
    o.run({ type: "thread.create", threadId: "t2", projectId: "p1", title: "", ...THREAD_DEFAULTS });
    o.run({ type: "thread.create", threadId: "other", projectId: "p2", title: "", ...THREAD_DEFAULTS });
    o.run({ type: "thread.create", threadId: "loose", projectId: null, title: "", ...THREAD_DEFAULTS });
    const child = insertChild(o, "child", o.orchestrator.readModel.thread("t1")!);
    insertChild(o, "elsewhere", { ...child, projectId: "p2" });
    o.run({ type: "thread.archive", threadId: "t2", includeChildren: false });
    const before = o.orchestrator.events.headSequence();

    o.run({
      type: "project.delete",
      projectId: "p1",
      confirmed: confirmCurrent(o.orchestrator.readModel, { type: "project.delete", projectId: "p1" }),
    });

    const deleted = o.orchestrator.events
      .readAfter(before, 100)
      .map((e) => (e.type === "thread.deleted" ? e.payload.threadId : e.type));
    assert.deepEqual(deleted, ["elsewhere", "child", "t1", "t2", "project.deleted", "workspace.removed"]);
    assert.deepEqual(
      o.orchestrator.readModel.projects().map((p) => p.id),
      ["p2"],
    );
    assert.deepEqual(
      o.orchestrator.readModel
        .threads()
        .map((t) => t.id)
        .toSorted(),
      ["loose", "other"],
    );
  });

  test("deleting a thread deletes every descendant, children before parents", () => {
    const o = setup();
    o.run({ type: "thread.create", threadId: "root", projectId: null, title: "", ...THREAD_DEFAULTS });
    o.run({ type: "thread.create", threadId: "else", projectId: null, title: "", ...THREAD_DEFAULTS });
    const root = o.orchestrator.readModel.thread("root")!;
    const child = insertChild(o, "child", root);
    insertChild(o, "grandchild", child);
    insertChild(o, "sibling", root);
    const before = o.orchestrator.events.headSequence();

    o.run({
      type: "thread.delete",
      threadId: "child",
      confirmed: confirmCurrent(o.orchestrator.readModel, { type: "thread.delete", threadId: "child" }),
    });
    const first = o.orchestrator.events
      .readAfter(before, 100)
      .map((e) => e.type === "thread.deleted" && e.payload.threadId);
    assert.deepEqual(first, ["grandchild", "child"]);

    o.run({
      type: "thread.delete",
      threadId: "root",
      confirmed: confirmCurrent(o.orchestrator.readModel, { type: "thread.delete", threadId: "root" }),
    });
    assert.deepEqual(
      o.orchestrator.readModel.threads().map((t) => t.id),
      ["else"],
    );
  });

  test("a descendant archived on its own survives its parent's delete, with everything under it", () => {
    const o = setup();
    o.run({ type: "project.create", projectId: "p1", name: "a", path: "/a" });
    o.run({ type: "project.create", projectId: "p2", name: "b", path: "/b" });
    o.run({ type: "thread.create", threadId: "root", projectId: "p1", title: "", ...THREAD_DEFAULTS });
    const root = o.orchestrator.readModel.thread("root")!;
    const kept = insertChild(o, "kept", { ...root, projectId: "p2" });
    insertChild(o, "underKept", kept);
    insertChild(o, "gone", root);
    o.run({ type: "thread.archive", threadId: "kept", includeChildren: false });

    assert.throws(
      () => o.run({ type: "thread.delete", threadId: "root", confirmed: confirm(["root", "gone", "kept"]) }),
      rejectedWith("deletion_scope_changed"),
      "only root and gone go",
    );
    assert.throws(
      () => o.run({ type: "thread.delete", threadId: "root", confirmed: confirm(["root", "kept"]) }),
      rejectedWith("deletion_scope_changed"),
      "same size, other set",
    );
    o.run({ type: "thread.delete", threadId: "root", confirmed: confirm(["gone", "root"]) });
    assert.deepEqual(
      o.orchestrator.readModel
        .threads()
        .map((t) => t.id)
        .toSorted(),
      ["kept", "underKept"],
    );
  });

  test("removing a project takes its archived threads, but keeps a descendant archived elsewhere", () => {
    const o = setup();
    o.run({ type: "project.create", projectId: "p1", name: "a", path: "/a" });
    o.run({ type: "project.create", projectId: "p2", name: "b", path: "/b" });
    o.run({ type: "thread.create", threadId: "t1", projectId: "p1", title: "", ...THREAD_DEFAULTS });
    o.run({ type: "thread.create", threadId: "old", projectId: "p1", title: "", ...THREAD_DEFAULTS });
    o.run({ type: "thread.archive", threadId: "old", includeChildren: false });
    const keptElsewhere = insertChild(o, "keptElsewhere", {
      ...o.orchestrator.readModel.thread("t1")!,
      projectId: "p2",
    });
    o.run({ type: "thread.archive", threadId: keptElsewhere.id, includeChildren: false });
    o.run({ type: "project.delete", projectId: "p1", confirmed: confirm(["t1", "old"]) });
    assert.deepEqual(
      o.orchestrator.readModel.threads().map((t) => t.id),
      ["keptElsewhere"],
    );
  });

  test("children archived together with their parent go with it; one archived alone before stays", () => {
    const o = setup();
    o.run({ type: "project.create", projectId: "p1", name: "a", path: "/a" });
    o.run({ type: "project.create", projectId: "p2", name: "b", path: "/b" });
    o.run({ type: "thread.create", threadId: "parent", projectId: "p1", title: "", ...THREAD_DEFAULTS });
    const parent = o.orchestrator.readModel.thread("parent")!;
    insertChild(o, "together", { ...parent, projectId: "p2" });
    insertChild(o, "alone", { ...parent, projectId: "p2" });
    // Same millisecond as the parent's archive: what counts is which command archived it, not when.
    o.run({ type: "thread.archive", threadId: "alone", includeChildren: false });
    o.run({ type: "thread.archive", threadId: "parent", includeChildren: true });
    assert.equal(o.orchestrator.readModel.thread("together")?.archivedWith, "parent");
    assert.equal(o.orchestrator.readModel.thread("alone")?.archivedWith, null);
    o.run({ type: "project.create", projectId: "p3", name: "c", path: "/c" });
    // An empty project's removal is confirmed with an empty set, and checked like any other.
    assert.throws(
      () => o.run({ type: "project.delete", projectId: "p2", confirmed: confirm([]) }),
      rejectedWith("deletion_scope_changed"),
    );
    o.run({ type: "project.delete", projectId: "p3", confirmed: confirm([]) });
    o.run({ type: "project.delete", projectId: "p1", confirmed: confirm(["parent", "together"]) });
    assert.deepEqual(
      o.orchestrator.readModel.threads().map((t) => t.id),
      ["alone"],
    );
  });

  test("unarchiving the parent alone does not make a child archived with it count as archived on its own", () => {
    const o = setup();
    o.run({ type: "thread.create", threadId: "parent", projectId: null, title: "", ...THREAD_DEFAULTS });
    insertChild(o, "child", o.orchestrator.readModel.thread("parent")!);
    o.run({ type: "thread.archive", threadId: "parent", includeChildren: true });
    o.tick(5);
    o.run({ type: "thread.unarchive", threadId: "parent" });
    o.run({ type: "thread.delete", threadId: "parent", confirmed: confirm(["parent", "child"]) });
    assert.deepEqual(o.orchestrator.readModel.threads(), []);
  });

  test("unarchiving a child clears what it was archived with", () => {
    const o = setup();
    o.run({ type: "thread.create", threadId: "parent", projectId: null, title: "", ...THREAD_DEFAULTS });
    insertChild(o, "child", o.orchestrator.readModel.thread("parent")!);
    o.run({ type: "thread.archive", threadId: "parent", includeChildren: true });
    o.run({ type: "thread.unarchive", threadId: "child" });
    assert.equal(o.orchestrator.readModel.thread("child")?.archivedWith, null);
    o.run({ type: "thread.archive", threadId: "child", includeChildren: false });
    o.run({ type: "thread.delete", threadId: "parent", confirmed: confirm(["parent"]) });
    assert.deepEqual(
      o.orchestrator.readModel.threads().map((t) => t.id),
      ["child"],
    );
  });

  test("archive with includeChildren archives every unarchived descendant, one event each", () => {
    const o = setup();
    o.run({ type: "thread.create", threadId: "root", projectId: null, title: "", ...THREAD_DEFAULTS });
    const root = o.orchestrator.readModel.thread("root")!;
    const child = insertChild(o, "child", root);
    insertChild(o, "grandchild", child);
    const sibling = insertChild(o, "sibling", root);
    o.run({ type: "thread.archive", threadId: "sibling", includeChildren: false });
    const before = o.orchestrator.events.headSequence();

    o.tick(5);
    o.run({ type: "thread.archive", threadId: "root", includeChildren: true });

    const archived = o.orchestrator.events
      .readAfter(before, 100)
      .map((e) => (e.type === "thread.archived" ? e.payload.threadId : e.type));
    assert.deepEqual(archived, ["root", "child", "grandchild"]);
    assert.ok(o.orchestrator.readModel.threads().every((t) => t.archivedAt !== null));
    assert.notEqual(o.orchestrator.readModel.thread(sibling.id)!.archivedAt, 1005, "already archived keeps its time");
  });

  test("archive without includeChildren leaves children alone", () => {
    const o = setup();
    o.run({ type: "thread.create", threadId: "root", projectId: null, title: "", ...THREAD_DEFAULTS });
    insertChild(o, "child", o.orchestrator.readModel.thread("root")!);
    o.run({ type: "thread.archive", threadId: "root", includeChildren: false });
    assert.equal(o.orchestrator.readModel.thread("child")!.archivedAt, null);
  });

  test("replaying the event log into an empty database rebuilds the same projections", () => {
    const o = setup();
    o.run({ type: "project.create", projectId: "p1", name: "a", path: "/a" });
    o.run({ type: "thread.create", threadId: "t1", projectId: "p1", title: "x", ...THREAD_DEFAULTS });
    o.run({ type: "thread.create", threadId: "t2", projectId: null, title: "y", ...THREAD_DEFAULTS });
    o.run({ type: "thread.setPinned", threadId: "t2", pinned: true });
    o.run({ type: "thread.archive", threadId: "t1", includeChildren: true });
    o.run({ type: "thread.unarchive", threadId: "t1" });
    o.run({
      type: "thread.delete",
      threadId: "t2",
      confirmed: confirmCurrent(o.orchestrator.readModel, { type: "thread.delete", threadId: "t2" }),
    });

    const fresh = openDatabase(":memory:");
    transaction(fresh, () => {
      for (const event of o.orchestrator.events.readAfter(0, 1000)) project(fresh, event);
    });
    const rebuilt = new ReadModel(fresh);
    assert.deepEqual(rebuilt.projects(), o.orchestrator.readModel.projects());
    assert.deepEqual(rebuilt.threads(), o.orchestrator.readModel.threads());
  });

  test("listeners get committed events in order; a throwing listener does not undo the commit", () => {
    const errors: unknown[] = [];
    const db = openDatabase(":memory:");
    const orchestrator = new Orchestrator(db, { onListenerError: (e) => errors.push(e) });
    const seen: OrchestrationEvent[] = [];
    orchestrator.onCommitted(() => {
      throw new Error("boom");
    });
    orchestrator.onCommitted((events) => seen.push(...events));
    const ack = orchestrator.dispatch({
      commandId: "c",
      command: { type: "thread.create", threadId: "t", projectId: null, title: "", ...THREAD_DEFAULTS },
    });
    assert.equal(ack.sequence, 2);
    assert.deepEqual(
      seen.map((e) => e.sequence),
      [1, 2],
    );
    assert.equal(errors.length, 1);
    assert.ok(orchestrator.readModel.thread("t"));
  });
});

describe("sidebar groups (DESIGN §3, v0.2 M7)", () => {
  test("create, rename, move in and out; repeats change nothing; unknown ones are refused", () => {
    const o = setup();
    o.run({ type: "project.create", projectId: "p1", name: "api", path: "/api" });
    o.run({ type: "project.create", projectId: "p2", name: "admin", path: "/admin" });
    o.run({ type: "thread.create", threadId: "t1", projectId: "p1", title: "退款接口", ...THREAD_DEFAULTS });
    o.run({ type: "thread.create", threadId: "t2", projectId: "p2", title: "退款弹窗", ...THREAD_DEFAULTS });
    o.tick();
    o.run({ type: "group.create", groupId: "g1", name: "支付改版" });
    o.tick();
    o.run({ type: "group.create", groupId: "g0", name: "调研" });
    assert.throws(() => o.run({ type: "group.create", groupId: "g1", name: "again" }), rejectedWith("group_exists"));
    const read = o.orchestrator.readModel;
    assert.deepEqual(
      read.groups().map((g) => g.id),
      ["g1", "g0"],
      "oldest first, as projects",
    );
    o.tick();
    o.run({ type: "group.rename", groupId: "g1", name: "退款" });
    assert.deepEqual(read.group("g1"), { id: "g1", name: "退款", createdAt: 1001, updatedAt: 1003 });
    assert.equal(o.run({ type: "group.rename", groupId: "g1", name: "退款" }).sequence, null);
    assert.throws(() => o.run({ type: "group.rename", groupId: "nope", name: "x" }), rejectedWith("group_not_found"));

    const before = read.thread("t1")!;
    o.run({ type: "thread.setGroup", threadId: "t1", groupId: "g1" });
    o.run({ type: "thread.setGroup", threadId: "t2", groupId: "g1" });
    assert.equal(read.thread("t1")!.groupId, "g1");
    assert.equal(read.thread("t1")!.projectId, "p1", "it still runs in its project");
    assert.equal(read.thread("t1")!.updatedAt, before.updatedAt, "moving is not activity");
    assert.equal(o.run({ type: "thread.setGroup", threadId: "t1", groupId: "g1" }).sequence, null);
    assert.throws(
      () => o.run({ type: "thread.setGroup", threadId: "t1", groupId: "nope" }),
      rejectedWith("group_not_found"),
    );
    assert.throws(
      () => o.run({ type: "thread.setGroup", threadId: "nope", groupId: "g1" }),
      rejectedWith("thread_not_found"),
    );
    assert.equal(read.thread("t1")!.groupId, "g1", "a refused move leaves it where it was");
    o.run({ type: "thread.setGroup", threadId: "t2", groupId: "g0" });
    o.run({ type: "thread.setGroup", threadId: "t2", groupId: null });
    assert.equal(read.thread("t2")!.groupId, null);
    assert.equal(o.run({ type: "thread.setGroup", threadId: "t2", groupId: null }).sequence, null);
  });

  test("deleting a group deletes no conversation: all of them, archived ones too, leave it", () => {
    const o = setup();
    o.run({ type: "group.create", groupId: "g", name: "g" });
    o.run({ type: "group.create", groupId: "keep", name: "keep" });
    for (const id of ["a", "b", "c"]) {
      o.run({ type: "thread.create", threadId: id, projectId: null, title: id, ...THREAD_DEFAULTS });
    }
    o.run({ type: "thread.setGroup", threadId: "a", groupId: "g" });
    o.run({ type: "thread.setGroup", threadId: "b", groupId: "g" });
    o.run({ type: "thread.setGroup", threadId: "c", groupId: "keep" });
    o.run({ type: "thread.archive", threadId: "b", includeChildren: false });
    const before = o.orchestrator.events.headSequence();
    o.run({ type: "group.delete", groupId: "g" });
    assert.deepEqual(
      o.orchestrator.events.readAfter(before, 10).map((e) => e.type),
      ["group.deleted"],
    );
    const read = o.orchestrator.readModel;
    assert.deepEqual(
      read.threads().map((t) => [t.id, t.groupId, t.archivedAt !== null]),
      [
        ["a", null, false],
        ["b", null, true],
        ["c", "keep", false],
      ],
    );
    assert.deepEqual(
      read.groups().map((g) => g.id),
      ["keep"],
    );
    assert.throws(() => o.run({ type: "group.delete", groupId: "g" }), rejectedWith("group_not_found"));
    // An archived conversation that comes back is in no group.
    o.run({ type: "thread.unarchive", threadId: "b" });
    assert.equal(read.thread("b")!.groupId, null);
  });

  test("new conversations, children and forks start in no group; deleting a grouped one leaves the group", () => {
    const o = setup();
    o.run({ type: "group.create", groupId: "g", name: "g" });
    o.run({ type: "thread.create", threadId: "root", projectId: null, title: "", ...THREAD_DEFAULTS });
    o.run({ type: "thread.setGroup", threadId: "root", groupId: "g" });
    o.run({
      type: "thread.create",
      threadId: "kid",
      projectId: null,
      title: "",
      parentThreadId: "root",
      ...THREAD_DEFAULTS,
    });
    const read = o.orchestrator.readModel;
    assert.equal(read.thread("kid")!.groupId, null, "a child hangs under its parent, in no group of its own");
    o.run({
      type: "thread.delete",
      threadId: "root",
      confirmed: confirmCurrent(read, { type: "thread.delete", threadId: "root" }),
    });
    assert.equal(read.thread("root"), undefined);
    assert.deepEqual(
      read.groups().map((g) => g.id),
      ["g"],
      "the group stays, empty",
    );
  });

  test("clearing local data removes the groups too", () => {
    const o = setup();
    o.run({ type: "group.create", groupId: "g", name: "g" });
    o.run({ type: "thread.create", threadId: "t", projectId: null, title: "", ...THREAD_DEFAULTS });
    o.run({ type: "thread.setGroup", threadId: "t", groupId: "g" });
    o.run({
      type: "data.clear",
      environmentId: o.orchestrator.environmentId,
      expectedScope: o.orchestrator.clearScope(),
    });
    const snapshot = o.orchestrator.readModel.snapshot();
    assert.deepEqual([snapshot.groups, snapshot.threads], [[], []]);
  });

  test("replaying the log into an empty database gives the same groups and threads", () => {
    const o = setup();
    o.run({ type: "project.create", projectId: "p", name: "p", path: "/p" });
    o.run({ type: "group.create", groupId: "g1", name: "one" });
    o.run({ type: "group.create", groupId: "g2", name: "two" });
    o.run({ type: "thread.create", threadId: "a", projectId: "p", title: "a", ...THREAD_DEFAULTS });
    o.run({ type: "thread.create", threadId: "b", projectId: null, title: "b", ...THREAD_DEFAULTS });
    o.run({ type: "thread.setGroup", threadId: "a", groupId: "g1" });
    o.run({ type: "thread.setGroup", threadId: "b", groupId: "g2" });
    o.run({ type: "group.rename", groupId: "g2", name: "renamed" });
    o.run({ type: "group.delete", groupId: "g2" });
    o.run({ type: "thread.setGroup", threadId: "b", groupId: "g1" });
    const fresh = openDatabase(":memory:");
    const replayed = new Orchestrator(fresh, { now: () => 0 });
    transaction(fresh, () => {
      for (const event of o.orchestrator.events.readAfter(0, 1000)) project(fresh, event);
    });
    const { groups, threads, projects } = o.orchestrator.readModel.snapshot();
    const again = replayed.readModel.snapshot();
    assert.deepEqual([again.groups, again.threads, again.projects], [groups, threads, projects]);
    assert.deepEqual(
      threads.map((t) => t.groupId),
      ["g1", "g1"],
    );
  });

  test("an @ effort on the current speaker runs once in its native conversation", () => {
    const o = setup();
    const model = { ...THREAD_DEFAULTS.model, effort: "high" as const };
    o.run({ type: "thread.create", threadId: "effort", projectId: null, title: "", ...THREAD_DEFAULTS, model });
    o.run({
      type: "thread.sendMessage",
      threadId: "effort",
      messageId: "question",
      text: "question",
      resources: [],
      modelOverride: { ...model, effort: "low" },
    });
    const turn = o.orchestrator.readModel.activeTurn("effort")!;
    assert.equal(turn.guest, null);
    assert.equal(turn.model.effort, "low");
    const input = o.orchestrator.readModel.turnInput(turn.id);
    assert.ok(input?.kind === "user_message");
    assert.equal(input.oneTurnBase?.effort, "high");
    o.run({
      type: "thread.sendMessage",
      threadId: "effort",
      messageId: "queued",
      text: "queued",
      resources: [],
      modelOverride: model,
    });
    o.run({ type: "thread.setModel", threadId: "effort", model: { ...model, effort: "low" } });
    o.run({
      type: "turn.markCompleted",
      threadId: "effort",
      turnId: turn.id,
      status: "completed",
      error: null,
      usage: null,
    });
    const next = o.orchestrator.readModel.activeTurn("effort")!;
    assert.equal(next.model.effort, "high");
    assert.equal(next.guest, null);
    assert.equal(o.orchestrator.readModel.thread("effort")?.model.effort, "low");
  });
  test("a native Codex retry keeps the one-turn effort and rechecks the main selection", () => {
    const o = setup();
    const model = { ...THREAD_DEFAULTS.model, provider: "codex", model: "astra", effort: "high" as const };
    const threadId = "retry";
    o.run({ type: "thread.create", threadId, projectId: null, title: "", model, permissionMode: "ask" });
    o.run({
      type: "thread.sendMessage",
      threadId,
      messageId: "asked",
      text: "question",
      resources: [],
      modelOverride: { ...model, effort: "low" },
    });
    const fail = () => {
      const turnId = o.orchestrator.readModel.activeTurn(threadId)!.id;
      o.run({
        type: "turn.markCompleted",
        threadId,
        turnId,
        status: "failed",
        usage: null,
        error: "thread/resume failed (-32600): thread [native-thread] already has an active writer",
      });
      return { type: "thread.retryCodex", threadId, turnId, mode: "fresh", expectedPermissionMode: "ask" } as const;
    };
    o.run(fail());
    const retried = o.orchestrator.readModel.activeTurn(threadId)!;
    assert.equal(retried.model.effort, "low");
    assert.equal(retried.guest, null);
    const again = fail();
    o.run({ type: "thread.setModel", threadId, model: { ...model, effort: "low" } });
    assert.throws(() => o.run(again), /stale Codex retry/);
  });
  test("thread.sendMessage with modelOverride matching thread.model ignores UI-only effortInherited metadata (R8-1)", () => {
    const o = setup();
    const baseModel = {
      provider: "antigravity" as const,
      model: "gemini-4-neon",
      effort: "high" as const,
      speed: null,
      ultracode: false,
    };
    o.run({
      type: "thread.create",
      threadId: "t-inherited",
      projectId: null,
      title: "",
      model: { ...baseModel, effortInherited: true },
      permissionMode: "ask",
    });
    o.run({
      type: "thread.sendMessage",
      threadId: "t-inherited",
      messageId: "m-1",
      text: "hello",
      resources: [],
      modelOverride: baseModel,
    });
    const turn = o.orchestrator.readModel.activeTurn("t-inherited");
    assert.ok(turn, "turn started");
    assert.equal(turn.guest, null, "matching model without effortInherited must not become a guest turn");
  });

  test("context_compaction updates in place, rejects late/regressing updates without affecting async tools, finalizes via closeTurn, and stays out of handoffSource", () => {
    const o = setup();
    o.run({ type: "thread.create", threadId: "t-cmp", projectId: null, title: "", ...THREAD_DEFAULTS });

    // Turn 1: running -> completed in place (same id & ordinal), rejects regression to running, preserved if turn fails later.
    o.run({ type: "thread.sendMessage", threadId: "t-cmp", messageId: "m1", text: "/compact", resources: [] });
    const turn1 = o.orchestrator.readModel.activeTurn("t-cmp")!;
    o.run({ type: "turn.markStarted", threadId: "t-cmp", turnId: turn1.id, nativeTurnId: "n1", conversation: null });
    o.run({
      type: "item.record",
      threadId: "t-cmp",
      turnId: turn1.id,
      itemId: "cmp1",
      content: { kind: "context_compaction", status: "running" },
    });
    const started = o.orchestrator.readModel.item("cmp1")!;
    assert.ok(started.kind === "context_compaction" && started.status === "running");

    o.run({
      type: "item.record",
      threadId: "t-cmp",
      turnId: turn1.id,
      itemId: "cmp1",
      content: { kind: "context_compaction", status: "completed" },
    });
    const completed = o.orchestrator.readModel.item("cmp1")!;
    assert.ok(completed.kind === "context_compaction" && completed.status === "completed");
    assert.equal(completed.ordinal, started.ordinal);

    // Late regression back to running is rejected.
    o.run({
      type: "item.record",
      threadId: "t-cmp",
      turnId: turn1.id,
      itemId: "cmp1",
      content: { kind: "context_compaction", status: "running" },
    });
    assert.equal(
      (o.orchestrator.readModel.item("cmp1") as Extract<typeof completed, { kind: "context_compaction" }>).status,
      "completed",
    );

    // Second running compaction in the same turn is finalized as `failed` when the turn fails, while cmp1 stays `completed`.
    o.run({
      type: "item.record",
      threadId: "t-cmp",
      turnId: turn1.id,
      itemId: "cmp2",
      content: { kind: "context_compaction", status: "running" },
    });
    o.run({
      type: "item.record",
      threadId: "t-cmp",
      turnId: turn1.id,
      itemId: "sub1",
      content: {
        kind: "tool_call",
        tool: { kind: "other", name: "spawn_agent", input: { agentPath: "/root/a" } },
        status: "completed",
        output: null,
      },
    });
    o.run({
      type: "turn.markCompleted",
      threadId: "t-cmp",
      turnId: turn1.id,
      status: "failed",
      error: "upstream error",
      usage: null,
    });
    const cmp1After = o.orchestrator.readModel.item("cmp1")!;
    const cmp2After = o.orchestrator.readModel.item("cmp2")!;
    assert.ok(cmp1After.kind === "context_compaction" && cmp1After.status === "completed");
    assert.ok(cmp2After.kind === "context_compaction" && cmp2After.status === "failed");

    // Late compaction update on closed turn is rejected, while async subagent tool_call update on closed turn still works.
    o.run({
      type: "item.record",
      threadId: "t-cmp",
      turnId: turn1.id,
      itemId: "cmp2",
      content: { kind: "context_compaction", status: "completed" },
    });
    o.run({
      type: "item.record",
      threadId: "t-cmp",
      turnId: turn1.id,
      itemId: "cmp-late",
      content: { kind: "context_compaction", status: "completed" },
    });
    assert.equal(
      (o.orchestrator.readModel.item("cmp2") as Extract<typeof cmp2After, { kind: "context_compaction" }>).status,
      "failed",
    );
    assert.equal(o.orchestrator.readModel.item("cmp-late"), undefined);

    o.run({
      type: "item.record",
      threadId: "t-cmp",
      turnId: turn1.id,
      itemId: "sub1",
      content: {
        kind: "tool_call",
        tool: { kind: "other", name: "spawn_agent", input: { agentPath: "/root/a", done: true } },
        status: "completed",
        output: "finished async",
      },
    });
    const subAfter = o.orchestrator.readModel.item("sub1")!;
    assert.ok(subAfter.kind === "tool_call" && subAfter.output === "finished async");

    // Turn 2: running compaction finalized as `interrupted` when turn completes without item/completed, and on host.recover.
    o.run({ type: "thread.sendMessage", threadId: "t-cmp", messageId: "m2", text: "go", resources: [] });
    const turn2 = o.orchestrator.readModel.activeTurn("t-cmp")!;
    o.run({ type: "turn.markStarted", threadId: "t-cmp", turnId: turn2.id, nativeTurnId: "n2", conversation: null });
    o.run({
      type: "item.record",
      threadId: "t-cmp",
      turnId: turn2.id,
      itemId: "cmp3",
      content: { kind: "context_compaction", status: "running" },
    });
    o.run({
      type: "turn.markCompleted",
      threadId: "t-cmp",
      turnId: turn2.id,
      status: "completed",
      error: null,
      usage: null,
    });
    const cmp3After = o.orchestrator.readModel.item("cmp3")!;
    assert.ok(cmp3After.kind === "context_compaction" && cmp3After.status === "interrupted");

    o.run({ type: "thread.sendMessage", threadId: "t-cmp", messageId: "m3", text: "go3", resources: [] });
    const turn3 = o.orchestrator.readModel.activeTurn("t-cmp")!;
    o.run({ type: "turn.markStarted", threadId: "t-cmp", turnId: turn3.id, nativeTurnId: "n3", conversation: null });
    o.run({
      type: "item.record",
      threadId: "t-cmp",
      turnId: turn3.id,
      itemId: "cmp4",
      content: { kind: "context_compaction", status: "running" },
    });
    o.run({ type: "host.recover" });
    const cmp4After = o.orchestrator.readModel.item("cmp4")!;
    assert.ok(cmp4After.kind === "context_compaction" && cmp4After.status === "interrupted");

    // Handoff source excludes all context_compaction items.
    const handoff = o.orchestrator.readModel.handoffSource("t-cmp", null, 0, 999, 100);
    assert.equal(
      handoff.items.some((i) => i.kind === "context_compaction"),
      false,
    );
  });
});
