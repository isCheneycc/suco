import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { type Command, FILE_CONFLICT_SHOW_MS, FILE_CONFLICT_WINDOW_MS, type Thread } from "@suco/protocol";
import { openDatabase, transaction } from "../storage/db.ts";
import { confirmCurrent, THREAD_DEFAULTS } from "../testing/fixtures.ts";
import { Orchestrator } from "./orchestrator.ts";
import { project } from "./projector.ts";

const MINUTE = 60_000;

function setup() {
  let clock = 10 * MINUTE;
  const db = openDatabase(":memory:");
  const orchestrator = new Orchestrator(db, { now: () => clock });
  let n = 0;
  const run = (command: Command) => orchestrator.dispatch({ commandId: `c${++n}`, command });
  run({ type: "project.create", projectId: "p1", name: "app", path: "/work/app" });
  for (const id of ["a", "b", "c"]) {
    run({ type: "thread.create", threadId: id, projectId: "p1", title: `conv ${id}`, ...THREAD_DEFAULTS });
  }
  const touch = (
    threadId: string,
    paths: string[],
    source: "tool" | "checkpoint" = "tool",
    turnId: string | null = null,
  ) => run({ type: "files.recordTouches", threadId, turnId, source, paths });
  const read = orchestrator.readModel;
  const count = (table: string) => (db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;
  return { db, orchestrator, read, run, touch, count, tick: (ms: number) => (clock += ms), now: () => clock };
}

/** A child conversation inserted through the same append + project path the decider's events take. */
function insertChild(o: ReturnType<typeof setup>, id: string, parentId: string) {
  const parent = o.read.thread(parentId)!;
  const thread: Thread = {
    ...parent,
    id,
    title: `child ${id}`,
    parentThreadId: parent.id,
    rootThreadId: parent.rootThreadId,
    depth: parent.depth + 1,
    origin: "delegation",
  };
  transaction(o.db, () =>
    project(o.db, o.orchestrator.events.append({ type: "thread.created", payload: { thread } }, o.now(), null)),
  );
}

describe("file touches and parallel edits (PRD §4.9)", () => {
  test("each conversation's latest change per file is kept; a thread without a project or gone records nothing", () => {
    const o = setup();
    o.touch("a", ["src/x.ts", "src/x.ts", "README.md"]);
    o.tick(MINUTE);
    o.touch("a", ["src/x.ts"]);
    assert.equal(o.read.fileTouch("a", "src/x.ts")?.touchedAt, 11 * MINUTE);
    assert.equal(o.read.fileTouch("a", "README.md")?.touchedAt, 10 * MINUTE);
    o.run({ type: "thread.create", threadId: "loose", projectId: null, title: "", ...THREAD_DEFAULTS });
    assert.equal(o.touch("loose", ["x"]).sequence, null, "no project: nothing");
    assert.equal(o.touch("missing", ["x"]).sequence, null, "gone: nothing, never refused (an effect retries refusals)");
  });

  test("paths that lead out of the project folder are refused by the command's schema", () => {
    const o = setup();
    for (const bad of ["../etc/passwd", "/etc/passwd", "a/../../b", "a//b", "./a", ""]) {
      assert.throws(() => o.touch("a", [bad]), `refused: ${bad}`);
    }
  });

  test("two conversations changing one file within the window: a parallel edit for each, due to be told", () => {
    const o = setup();
    o.touch("a", ["src/x.ts"]);
    o.tick(10 * MINUTE);
    const ack = o.touch("b", ["src/x.ts", "src/y.ts"]);
    const [event] = o.orchestrator.events.readAfter(ack.sequence! - 1, 1);
    assert.equal(event?.type, "files.touched");
    const conflicts = event?.type === "files.touched" ? event.payload.conflicts : [];
    assert.deepEqual(
      conflicts.map((c) => [c.threadId, c.otherThreadId, c.path, c.touchedAt, c.otherTouchedAt, c.notifiedAt]),
      [
        ["b", "a", "src/x.ts", 20 * MINUTE, 10 * MINUTE, null],
        ["a", "b", "src/x.ts", 10 * MINUTE, 20 * MINUTE, null],
      ],
    );
    assert.deepEqual(
      o.read.dueFileConflicts("a").map((c) => c.otherThreadId),
      ["b"],
    );
    assert.deepEqual(
      o.read.dueFileConflicts("b").map((c) => c.path),
      ["src/x.ts"],
    );
    assert.deepEqual(o.read.dueFileConflicts("c"), []);
  });

  test("outside the window, of an archived conversation, or of a conversation and its child: no parallel edit", () => {
    const o = setup();
    o.touch("a", ["old.ts"]);
    o.tick(FILE_CONFLICT_WINDOW_MS + 1);
    o.touch("b", ["old.ts"]);
    assert.deepEqual(o.read.dueFileConflicts("b"), [], "too long ago");

    o.run({ type: "thread.archive", threadId: "c", includeChildren: false });
    o.touch("c", ["arch.ts"]);
    o.touch("a", ["arch.ts"]);
    assert.deepEqual(o.read.dueFileConflicts("a"), [], "the other one is archived");

    insertChild(o, "a1", "a");
    insertChild(o, "a11", "a1");
    o.touch("a11", ["tree.ts"]);
    o.touch("a", ["tree.ts"]);
    o.touch("a1", ["tree.ts"]);
    assert.deepEqual(o.read.dueFileConflicts("a"), [], "a conversation and those under it work in turn");
    assert.deepEqual(o.read.dueFileConflicts("a11"), []);
    insertChild(o, "a2", "a");
    o.touch("a2", ["tree.ts"]);
    assert.deepEqual(
      o.read
        .dueFileConflicts("a2")
        .map((c) => c.otherThreadId)
        .toSorted(),
      ["a1", "a11"],
      "two children of one conversation (siblings, and a sibling's child) do edit in parallel",
    );
  });

  test("told once: marked in the turn's message, due again only after the other conversation changes it again", () => {
    const o = setup();
    o.touch("a", ["x.ts"]);
    o.tick(MINUTE);
    o.touch("b", ["x.ts"]);
    const due = o.read.dueFileConflicts("a");
    o.run({
      type: "files.markConflictsNotified",
      threadId: "a",
      turnId: "turn-1",
      conflicts: due.map((c) => ({ otherThreadId: c.otherThreadId, path: c.path, otherTouchedAt: c.otherTouchedAt })),
    });
    assert.deepEqual(o.read.dueFileConflicts("a"), []);
    assert.equal(o.read.fileConflict("a", "b", "x.ts")?.notifiedAt, 11 * MINUTE);
    // A change of its own does not make it due again; the other conversation's does.
    o.tick(MINUTE);
    o.touch("a", ["x.ts"]);
    assert.deepEqual(o.read.dueFileConflicts("a"), []);
    assert.equal(o.read.dueFileConflicts("b").length, 1, "b is due: a changed it after b's change");
    o.tick(MINUTE);
    o.touch("b", ["x.ts"]);
    assert.equal(o.read.dueFileConflicts("a").length, 1);
    // A stale mark (the other changed it again since it was read) leaves it due.
    const stale = o.run({
      type: "files.markConflictsNotified",
      threadId: "a",
      turnId: "turn-2",
      conflicts: [{ otherThreadId: "b", path: "x.ts", otherTouchedAt: 11 * MINUTE }],
    });
    assert.equal(stale.sequence, null);
    assert.equal(o.read.dueFileConflicts("a").length, 1);
  });

  test("a turn's compared files: its own tool records stay, another conversation's tool changes meanwhile are theirs", () => {
    const o = setup();
    o.run({ type: "thread.sendMessage", threadId: "a", messageId: "m1", text: "go" });
    const turnId = o.read.activeTurn("a")!.id;
    o.tick(MINUTE);
    o.touch("a", ["own.ts"], "tool", turnId);
    o.tick(MINUTE);
    o.touch("b", ["theirs.ts"], "tool", null);
    o.tick(MINUTE);
    o.touch("a", ["own.ts", "theirs.ts", "shell.ts"], "checkpoint", turnId);
    assert.equal(o.read.fileTouch("a", "own.ts")?.source, "tool");
    assert.equal(o.read.fileTouch("a", "own.ts")?.touchedAt, 11 * MINUTE, "the tool's record is kept as it was");
    assert.equal(o.read.fileTouch("a", "theirs.ts"), undefined, "b's tool changed it while the turn ran");
    assert.equal(o.read.fileTouch("a", "shell.ts")?.source, "checkpoint");
    // A rerun of the same turn's check (the effect ran twice) records nothing new.
    const again = o.touch("a", ["own.ts", "shell.ts"], "checkpoint", turnId);
    assert.equal(again.sequence, null);
  });

  test("a turn's tool record that lands after its compared files still marks the file the conversation's own", () => {
    const o = setup();
    o.run({ type: "thread.sendMessage", threadId: "a", messageId: "m1", text: "go" });
    const turnId = o.read.activeTurn("a")!.id;
    o.run({ type: "thread.sendMessage", threadId: "b", messageId: "m2", text: "go" });
    const bTurn = o.read.activeTurn("b")!.id;
    const toolAt = o.now() + MINUTE;
    o.tick(2 * MINUTE);
    o.touch("a", ["x.ts"], "checkpoint", turnId);
    // The tool's effect failed and ran again after the turn's compared files were recorded.
    o.run({ type: "files.recordTouches", threadId: "a", turnId, source: "tool", paths: ["x.ts"], touchedAt: toolAt });
    assert.equal(o.read.fileTouch("a", "x.ts")?.source, "tool");
    assert.equal(o.read.fileTouch("a", "x.ts")?.touchedAt, o.now(), "the later time stays");
    assert.equal(o.read.fileTouch("a", "x.ts")?.toolAt, toolAt, "the tool keeps its own time");
    // b's turn ran meanwhile: a's tool changed the file, so it is not b's.
    o.touch("b", ["x.ts"], "checkpoint", bTurn);
    assert.equal(o.read.fileTouch("b", "x.ts"), undefined);
    // Another turn's older record still leaves the newer one.
    o.run({
      type: "files.recordTouches",
      threadId: "a",
      turnId: "older",
      source: "tool",
      paths: ["x.ts"],
      touchedAt: toolAt,
    });
    assert.equal(o.read.fileTouch("a", "x.ts")?.turnId, turnId);
  });

  test("a late tool record merged into a later checkpoint keeps its own time so a later parallel turn keeps its conflict", () => {
    const o = setup();
    o.run({ type: "thread.sendMessage", threadId: "a", messageId: "m1", text: "go" });
    const aTurn = o.read.activeTurn("a")!.id;
    const toolAt = o.now() + MINUTE; // 11m: when a's tool actually wrote
    o.tick(90_000); // 11.5m: b starts AFTER a's tool write
    o.run({ type: "thread.sendMessage", threadId: "b", messageId: "m2", text: "go" });
    const bTurn = o.read.activeTurn("b")!.id;
    o.tick(90_000); // 13m: a ends and saves checkpoint
    o.touch("a", ["x.ts"], "checkpoint", aTurn);
    // a's late tool record lands after the checkpoint, merging source='tool' while touchedAt stays 13m.
    o.run({
      type: "files.recordTouches",
      threadId: "a",
      turnId: aTurn,
      source: "tool",
      paths: ["x.ts"],
      touchedAt: toolAt,
    });
    assert.equal(o.read.fileTouch("a", "x.ts")?.touchedAt, 13 * MINUTE);
    assert.equal(o.read.fileTouch("a", "x.ts")?.toolAt, toolAt);
    o.tick(MINUTE); // 14m: b finishes and changed x.ts itself via shell
    o.touch("b", ["x.ts"], "checkpoint", bTurn);
    assert.equal(o.read.fileTouch("b", "x.ts")?.source, "checkpoint");
    assert.deepEqual(
      o.read.dueFileConflicts("b").map((c) => [c.otherThreadId, c.path]),
      [["a", "x.ts"]],
    );
  });

  test("who changed each file, latest first; a deleted conversation or project takes its rows", () => {
    const o = setup();
    o.touch("a", ["x.ts"]);
    o.tick(MINUTE);
    o.touch("b", ["x.ts", "y.ts"]);
    assert.deepEqual(
      [...o.read.fileTouchers("p1", ["x.ts", "y.ts", "z.ts"])].map(([path, by]) => [path, by.map((t) => t.threadId)]),
      [
        ["x.ts", ["b", "a"]],
        ["y.ts", ["b"]],
      ],
    );
    assert.deepEqual([...o.read.fileTouchedBy("a", ["x.ts", "y.ts"])], ["x.ts"], "what a itself changed");
    assert.equal(o.count("file_conflicts"), 2);
    o.run({
      type: "thread.delete",
      threadId: "b",
      confirmed: confirmCurrent(o.read, { type: "thread.delete", threadId: "b" }),
    });
    assert.equal(o.count("file_conflicts"), 0, "both sides go with the conversation");
    assert.deepEqual([...o.read.fileTouchers("p1", ["x.ts", "y.ts"]).keys()], ["x.ts"]);
    o.run({
      type: "project.delete",
      projectId: "p1",
      confirmed: confirmCurrent(o.read, { type: "project.delete", projectId: "p1" }),
    });
    assert.equal(o.count("file_touches"), 0);
  });

  test("a late record keeps its own time: the window is measured from it, and it never replaces a newer change", () => {
    const o = setup();
    const at = o.now();
    o.touch("a", ["x.ts"]);
    o.tick(2 * FILE_CONFLICT_WINDOW_MS);
    // b's change happened right after a's, but its effect ran an hour later (a Host restart).
    o.run({
      type: "files.recordTouches",
      threadId: "b",
      turnId: null,
      source: "tool",
      paths: ["x.ts"],
      touchedAt: at + MINUTE,
    });
    assert.equal(o.read.fileTouch("b", "x.ts")?.touchedAt, at + MINUTE);
    assert.equal(o.read.dueFileConflicts("b").length, 1, "within the window of when it happened");
    // A change long after a's (now) whose effect came first, then an older one: the newer stays.
    o.touch("c", ["y.ts"]);
    o.run({ type: "files.recordTouches", threadId: "c", turnId: null, source: "tool", paths: ["y.ts"], touchedAt: at });
    assert.equal(o.read.fileTouch("c", "y.ts")?.touchedAt, o.now());
    // A time in the future is taken as now.
    o.run({
      type: "files.recordTouches",
      threadId: "c",
      turnId: null,
      source: "tool",
      paths: ["z.ts"],
      touchedAt: o.now() + 99 * MINUTE,
    });
    assert.equal(o.read.fileTouch("c", "z.ts")?.touchedAt, o.now());
  });

  test("many files with long paths and parallel edits go out as several events, each within a frame's budget", () => {
    const o = setup();
    const paths = Array.from({ length: 500 }, (_, i) => `${"深".repeat(1300)}/${i}.ts`);
    for (const other of ["b", "c"]) {
      o.run({ type: "files.recordTouches", threadId: other, turnId: null, source: "tool", paths });
    }
    const before = o.orchestrator.events.headSequence();
    o.touch("a", paths);
    const events = o.orchestrator.events.readAfter(before, 1000);
    assert.ok(events.length > 1, `${events.length} events`);
    for (const event of events) assert.ok(Buffer.byteLength(JSON.stringify(event)) < 2 * 1024 * 1024);
    const touched = events.flatMap((e) => (e.type === "files.touched" ? e.payload.paths : []));
    assert.equal(touched.length, 500);
    assert.equal(o.read.dueFileConflicts("a").length, 1000);
  });

  test("the snapshot carries the parallel edits still on show", () => {
    const o = setup();
    o.touch("a", ["x.ts"]);
    o.touch("b", ["x.ts"]);
    assert.equal(o.read.snapshot(o.now()).fileConflicts.length, 2);
    assert.equal(o.read.snapshot(o.now() + FILE_CONFLICT_SHOW_MS + 1).fileConflicts.length, 0);
  });
});
