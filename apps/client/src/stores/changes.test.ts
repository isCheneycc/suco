import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { type ChangedFile, FILE_CONFLICT_SHOW_MS, type FileConflict } from "@suco/protocol";
import {
  diffRows,
  effectiveChangesScope,
  LatestRequests,
  otherTouchers,
  overlapEntries,
  patchLines,
  quoteLines,
  sameDiffTarget,
  scopeFiles,
  threadConflicts,
  touchAffectsThread,
} from "./changes.ts";
import {
  applyEvent,
  EMPTY_STATE,
  fileConflictKey,
  fromSnapshot,
  type OrchestrationState,
} from "./orchestrationState.ts";
import { thread } from "./testFixtures.ts";

const file = (path: string, touchers: string[] = [], mine = false): ChangedFile => ({
  path,
  oldPath: null,
  status: "modified",
  staged: false,
  unstaged: true,
  added: 1,
  removed: 0,
  binary: false,
  touchedBy: touchers.map((threadId, i) => ({ threadId, touchedAt: 100 - i })),
  mine,
});

const conflict = (threadId: string, otherThreadId: string, path: string, at: number): FileConflict => ({
  threadId,
  otherThreadId,
  projectId: "p1",
  path,
  touchedAt: at,
  otherTouchedAt: at,
  notifiedAt: null,
});

function state(conflicts: FileConflict[], archived: string[] = []): OrchestrationState {
  return {
    ...EMPTY_STATE,
    threads: new Map(["a", "b", "c"].map((id) => [id, thread(id, { archivedAt: archived.includes(id) ? 5 : null })])),
    fileConflicts: new Map(conflicts.map((c) => [fileConflictKey(c), c])),
  };
}

describe("changes Tab", () => {
  test("全部改动 lists every file; 本会话 those the conversation changed, by the Host's own record", () => {
    // b.ts: the conversation is past the eight latest who changed it, yet it did change it.
    const files = [file("a.ts", ["a"], true), file("b.ts", ["b"], true), file("c.ts", ["a"])];
    assert.deepEqual(
      scopeFiles(files, "all").map((f) => f.path),
      ["a.ts", "b.ts", "c.ts"],
    );
    assert.deepEqual(
      scopeFiles(files, "thread").map((f) => f.path),
      ["a.ts", "b.ts"],
    );
    assert.deepEqual(scopeFiles([file("c.ts")], "thread"), []);
    const s = state([]);
    assert.deepEqual(
      otherTouchers(file("x", ["a", "b", "gone"]), "a", s).map((t) => t.threadId),
      ["b"],
      "the conversation itself and deleted ones are left out",
    );
  });

  test("parallel edits by file, latest first, without archived or gone conversations or old ones", () => {
    const now = 10 * FILE_CONFLICT_SHOW_MS;
    const s = state(
      [
        conflict("a", "b", "x.ts", now - 10),
        conflict("a", "c", "x.ts", now - 5),
        conflict("a", "b", "y.ts", now - 1),
        conflict("a", "c", "archived.ts", now),
        conflict("a", "gone", "gone.ts", now),
        conflict("a", "b", "old.ts", now - FILE_CONFLICT_SHOW_MS - 1),
        conflict("b", "a", "x.ts", now - 10),
      ],
      [],
    );
    const groups = threadConflicts(s, "a", now);
    assert.deepEqual(
      groups.map((g) => [g.path, g.others.map((o) => o.threadId)]),
      [
        ["archived.ts", ["c"]],
        ["y.ts", ["b"]],
        ["x.ts", ["c", "b"]],
      ],
    );
    const archivedC = state([conflict("a", "c", "x.ts", now)], ["c"]);
    assert.deepEqual(threadConflicts(archivedC, "a", now), [], "an archived other conversation is not shown");
  });

  test("overlap scope falls back to all when overlaps clear, and overlapEntries joins live Git entries without dropping clean files", () => {
    assert.equal(effectiveChangesScope("overlap", true), "overlap");
    assert.equal(effectiveChangesScope("overlap", false), "all");
    assert.equal(effectiveChangesScope("thread", false), "thread");
    assert.equal(effectiveChangesScope("all", false), "all");

    const now = 10 * FILE_CONFLICT_SHOW_MS;
    const groups = threadConflicts(
      state([conflict("a", "b", "dirty.ts", now - 5), conflict("a", "c", "clean.ts", now - 1)]),
      "a",
      now,
    );
    const entries = overlapEntries(groups, [file("dirty.ts", ["a", "b"], true), file("unrelated.ts", ["a"], true)]);
    assert.deepEqual(
      entries.map((e) => [e.group.path, e.file?.path ?? null, e.group.others.map((o) => o.threadId)]),
      [
        ["clean.ts", null, ["c"]],
        ["dirty.ts", "dirty.ts", ["b"]],
      ],
    );
  });

  test("parallel edits follow the stream: added, told, and gone with their conversation or project", () => {
    let s = fromSnapshot({
      sequence: 0,
      workspaces: [],
      projects: [],
      groups: [],
      threads: [thread("a"), thread("b")],
      activeTurns: [],
      queue: [],
      pendingRequests: [],
      tasks: [],
      fileConflicts: [conflict("a", "b", "x.ts", 1)],
      composerStashes: [],
      settings: EMPTY_STATE.settings,
    });
    assert.equal(s.fileConflicts.size, 1);
    const header = { eventId: "e", occurredAt: 1, commandId: null };
    s = applyEvent(s, {
      ...header,
      sequence: 1,
      type: "files.touched",
      payload: {
        threadId: "b",
        projectId: "p1",
        turnId: null,
        source: "tool",
        paths: ["y.ts"],
        touchedAt: 2,
        conflicts: [conflict("b", "a", "y.ts", 2), conflict("a", "b", "y.ts", 2)],
      },
    });
    assert.equal(s.fileConflicts.size, 3);
    s = applyEvent(s, {
      ...header,
      sequence: 2,
      type: "files.conflictsNotified",
      payload: { threadId: "a", turnId: "u", conflicts: [{ otherThreadId: "b", path: "y.ts" }], notifiedAt: 9 },
    });
    assert.equal(
      s.fileConflicts.get(fileConflictKey({ threadId: "a", otherThreadId: "b", path: "y.ts" }))?.notifiedAt,
      9,
    );
    const deleted = applyEvent(s, { ...header, sequence: 3, type: "thread.deleted", payload: { threadId: "b" } });
    assert.equal(deleted.fileConflicts.size, 0, "both sides go with the conversation");
    const projectGone = applyEvent(s, {
      ...header,
      sequence: 3,
      type: "project.deleted",
      payload: { projectId: "p1" },
    });
    assert.equal(projectGone.fileConflicts.size, 0);
  });

  test("only the answer to the latest request per key is taken", () => {
    const latest = new LatestRequests();
    const first = latest.next("t1");
    const other = latest.next("t2");
    const second = latest.next("t1");
    assert.equal(latest.isLatest("t1", first), false);
    assert.equal(latest.isLatest("t1", second), true);
    assert.equal(latest.isLatest("t2", other), true);
    latest.forget("t2");
    assert.equal(latest.isLatest("t2", other), false);
  });

  test("a Git refresh keeps the diff target only for the same session, workspace and rename pair", () => {
    const query = { threadId: "a", workspaceId: "w", path: "new.ts", oldPath: "old.ts", revision: 1 };
    const refresh = { ...query, revision: 2 };
    assert.ok(sameDiffTarget(query, refresh));
    assert.ok(!sameDiffTarget(query, { ...refresh, threadId: "b" }));
    assert.ok(!sameDiffTarget(query, { ...refresh, workspaceId: "other" }));
    assert.ok(!sameDiffTarget(query, { ...refresh, path: "other.ts" }));
    assert.ok(!sameDiffTarget(query, { ...refresh, oldPath: null }));
  });

  test("a patch's rows and lines by side, for a diff's height and a note's quote", () => {
    const patch = [
      "diff --git a/f.ts b/f.ts",
      "index 1..2 100644",
      "--- a/f.ts",
      "+++ b/f.ts",
      "@@ -1,3 +1,3 @@ fn",
      " keep",
      "-old",
      "+new",
      " tail",
      "@@ -10,1 +10,2 @@",
      " ten",
      "+eleven",
      "\\ No newline at end of file",
      "",
    ].join("\n");
    assert.equal(diffRows(patch), 8);
    const lines = patchLines(patch);
    assert.equal(lines.new.get(2), "new");
    assert.equal(lines.old.get(2), "old");
    assert.equal(lines.new.get(11), "eleven");
    assert.equal(quoteLines(lines, "new", 1, 3), "keep\nnew\ntail");
    assert.equal(quoteLines(lines, "new", 5, 6), null, "lines the patch does not show");
    const added = patchLines("@@ -0,0 +1,2 @@\n+a\n+b\n");
    assert.deepEqual(
      [...added.new],
      [
        [1, "a"],
        [2, "b"],
      ],
    );
  });
});

test("cross-project conflict participants refresh their open changes", () => {
  const event = { projectId: "p2", conflicts: [conflict("other", "here", "sub/a", 2)] };
  assert.equal(touchAffectsThread("here", "p1", event), true);
  assert.equal(touchAffectsThread("unrelated", "p1", event), false);
  assert.equal(touchAffectsThread("same", "p2", event), true);
});
