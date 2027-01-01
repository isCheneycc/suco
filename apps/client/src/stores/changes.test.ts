import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { type ChangedFile, FILE_CONFLICT_SHOW_MS, type FileConflict, type GitChanges } from "@suco/protocol";
import {
  type ChangesLoad,
  type ChangesRouteTarget,
  createSingleFlight,
  diffRows,
  isTransientChangesError,
  LatestRequests,
  orchestrationEventChangesImpact,
  ownershipEventAffectsThread,
  patchLines,
  quoteLines,
  resolveFreshInventoryFile,
  threadConflicts,
} from "./changes.ts";
import {
  applyEvent,
  EMPTY_STATE,
  fileConflictKey,
  fromSnapshot,
  type OrchestrationState,
} from "./orchestrationState.ts";
import { thread, workspace } from "./testFixtures.ts";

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

const fileEntry = (path: string): ChangedFile => ({
  path,
  oldPath: null,
  status: "modified",
  staged: false,
  unstaged: true,
  added: 1,
  removed: 1,
  binary: false,
  touchedBy: [],
  mine: true,
});

const readyChanges = (files: ChangedFile[], total = files.length): GitChanges => ({
  state: "ready",
  top: "/repo",
  branch: "main",
  head: "1234567",
  files,
  summary: { total, mine: files.length, added: 1, removed: 1 },
  total,
  truncated: total > files.length,
});

describe("changes Tab", () => {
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

describe("changes routing, single-flight, and fresh lookup", () => {
  const wsMain = { ...workspace, id: "w-main", projectId: "p1", path: "/Users/dev/Repo", checkoutId: null };
  const wsOtherLocal = { ...workspace, id: "w-other", projectId: "p2", path: "/Users/dev/Repo-2", checkoutId: null };
  const wsAlias = { ...workspace, id: "w-alias", projectId: "p3", path: "/tmp/link-repo", checkoutId: null };
  const wsNested = { ...workspace, id: "w-nested", projectId: "p4", path: "/Users/dev/repo/sub", checkoutId: null };
  const wsWorktree = {
    ...workspace,
    id: "w-wt",
    projectId: "p1",
    kind: "worktree" as const,
    managed: true,
    path: "/Users/dev/.suco/wt/1",
    checkoutId: "ck-wt",
  };
  const wsScratch = {
    ...workspace,
    id: "w-scratch",
    projectId: null,
    kind: "scratch" as const,
    path: "/Users/dev/.suco/scratch/s",
    checkoutId: null,
  };

  const s: OrchestrationState = {
    ...EMPTY_STATE,
    workspaces: new Map([wsMain, wsOtherLocal, wsAlias, wsNested, wsWorktree, wsScratch].map((w) => [w.id, w])),
    threads: new Map([
      ["t-main", thread("t-main", { projectId: "p1", workspaceId: "w-main" })],
      [
        "t-child",
        thread("t-child", {
          projectId: "p1",
          workspaceId: "w-main",
          parentThreadId: "t-main",
          rootThreadId: "t-main",
          depth: 1,
          origin: "delegation",
        }),
      ],
      ["t-other", thread("t-other", { projectId: "p2", workspaceId: "w-other" })],
      [
        "t-wt",
        thread("t-wt", { projectId: "p1", workspaceId: "w-wt", parentThreadId: "t-main", origin: "delegation" }),
      ],
      ["t-scratch", thread("t-scratch", { projectId: null, workspaceId: "w-scratch" })],
    ]),
  };

  const healthyMain: ChangesRouteTarget = {
    threadId: "t-main",
    projectId: "p1",
    workspaceId: "w-main",
    watchHealthy: true,
    watchCheckoutId: "ck-main",
    watchTop: "/Users/dev/Repo",
  };
  const h = { sequence: 1, eventId: "e", occurredAt: 1, commandId: null };
  const turnDone = (threadId: string) => ({
    ...h,
    type: "turn.completed" as const,
    payload: {
      threadId,
      turnId: "u",
      status: "completed" as const,
      error: null,
      usage: null,
      completedAt: 2,
      nativeAnchor: null,
    },
  });
  const touched = (threadId: string, projectId: string) => ({
    ...h,
    type: "files.touched" as const,
    payload: {
      threadId,
      projectId,
      turnId: "u",
      source: "tool" as const,
      paths: ["a.ts"],
      touchedAt: 2,
      conflicts: [],
    },
  });
  const undone = (threadId: string) => ({
    ...h,
    type: "turn.undone" as const,
    payload: { threadId, turnId: "u", undoneAt: 2 },
  });
  const deleted = (threadId: string) => ({
    ...h,
    type: "thread.deleted" as const,
    payload: { threadId },
  });

  test("ownershipChanged skips unrelated checkouts/scratch and catches aliases, nesting, and unknown payloads", () => {
    const confirmedNonGit: ChangesRouteTarget = {
      ...healthyMain,
      watchHealthy: false,
      watchTop: null,
      watchCheckoutId: null,
    };
    const cases: readonly [string, ChangesRouteTarget, { workspaceId?: string; checkoutId?: string }, boolean][] = [
      ["unknown payload", healthyMain, {}, true],
      ["same checkout alias", healthyMain, { workspaceId: "w-alias", checkoutId: "ck-main" }, true],
      ["nested repo path", healthyMain, { workspaceId: "w-nested", checkoutId: "ck-sub" }, true],
      ["unrelated checkout", healthyMain, { workspaceId: "w-other", checkoutId: "ck-other" }, false],
      ["unrelated worktree", healthyMain, { workspaceId: "w-wt", checkoutId: "ck-wt" }, false],
      ["unrelated scratch", healthyMain, { workspaceId: "w-scratch", checkoutId: "ck-s" }, false],
      // Confirmed non-Git (watchTop: null) skips unrelated workspaces while keeping same-workspace, nested, and unknown metadata.
      ["non-git unrelated", confirmedNonGit, { workspaceId: "w-other", checkoutId: "ck-other" }, false],
      ["non-git skips checkout alias", confirmedNonGit, { workspaceId: "w-alias", checkoutId: "ck-main" }, false],
      ["non-git same workspace", confirmedNonGit, { workspaceId: "w-main", checkoutId: "ck-new" }, true],
      ["non-git nested path", confirmedNonGit, { workspaceId: "w-nested", checkoutId: "ck-sub" }, true],
      ["non-git unknown metadata", confirmedNonGit, {}, true],
    ];
    for (const [label, target, payload, expected] of cases) {
      assert.equal(ownershipEventAffectsThread(target, { turnId: "u", ...payload }, s), expected, label);
    }
  });

  test("separates healthy Git watches from non-Git/pending fallback and prevents unrelated local project churn", () => {
    const pendingMain: ChangesRouteTarget = {
      ...healthyMain,
      watchHealthy: false,
      watchCheckoutId: undefined,
      watchTop: undefined,
    };
    const scratchTarget: ChangesRouteTarget = {
      threadId: "t-scratch",
      projectId: null,
      workspaceId: "w-scratch",
      watchHealthy: false,
    };

    const cases: readonly [
      string,
      ChangesRouteTarget,
      Parameters<typeof orchestrationEventChangesImpact>[1],
      { content: boolean; inventory: boolean },
      OrchestrationState?,
      OrchestrationState?,
    ][] = [
      // Healthy Git watch: turn.completed does not re-trigger content or inventory; files.touched updates ownership only.
      ["healthy turn.completed", healthyMain, turnDone("t-main"), { content: false, inventory: false }],
      ["healthy child touched", healthyMain, touched("t-child", "p1"), { content: false, inventory: true }],
      // Another unrelated local project (checkoutId = null) must NEVER trigger main's content or inventory.
      ["unrelated local touched", healthyMain, touched("t-other", "p2"), { content: false, inventory: false }],
      ["unrelated worktree touched", healthyMain, touched("t-wt", "p1"), { content: false, inventory: false }],
      // Pending / failed watch keeps turn & touch fallback for same workspace, still ignoring unrelated local projects.
      ["pending same workspace", pendingMain, turnDone("t-main"), { content: true, inventory: true }],
      ["pending unrelated local", pendingMain, turnDone("t-other"), { content: false, inventory: false }],
      // Non-Git / scratch thread keeps content updates without inventory fetches.
      ["scratch turn.completed", scratchTarget, turnDone("t-scratch"), { content: true, inventory: false }],
      // Undo, rollback, and deletion (via prevState) stay routed without touching unrelated projects.
      ["undo child", healthyMain, undone("t-child"), { content: true, inventory: true }],
      ["undo unrelated", healthyMain, undone("t-other"), { content: false, inventory: false }],
      [
        "delete child via prevState",
        healthyMain,
        deleted("t-child"),
        { content: false, inventory: true },
        applyEvent(s, deleted("t-child")),
        s,
      ],
      [
        "delete unrelated via prevState",
        healthyMain,
        deleted("t-other"),
        { content: false, inventory: false },
        applyEvent(s, deleted("t-other")),
        s,
      ],
    ];
    for (const [label, target, event, expected, nextState = s, prevState] of cases) {
      assert.deepEqual(orchestrationEventChangesImpact(target, event, nextState, prevState), expected, label);
    }
  });

  test("single-flight shares one promise, coalesces trailing reads, upgrades manual, and stops on fatal/cancel", async () => {
    let cv = 1;
    let upgraded = 0;
    const runs: { mode: string; cv: number; resolve: (keepGoing: boolean) => void }[] = [];
    const flight = createSingleFlight(
      (mode, captured) =>
        new Promise<boolean>((resolve) => {
          runs.push({ mode, cv: captured, resolve });
        }),
      () => cv,
      { onManualUpgrade: () => upgraded++ },
    );

    const p1 = flight.run("background");
    cv = 2;
    const p2 = flight.run("background");
    const p3 = flight.run("manual");
    assert.equal(p1, p2);
    assert.equal(p1, p3);
    assert.equal(upgraded, 1);
    assert.equal(runs.length, 1);
    assert.equal(flight.capturedVersion, 1);
    assert.equal(flight.hasTail, true);

    runs[0]!.resolve(true);
    await Promise.resolve();
    assert.equal(runs.length, 2);
    assert.equal(runs[1]!.mode, "manual");
    assert.equal(runs[1]!.cv, 2);

    // Fatal return (`false`) drops queued tail reads immediately.
    void flight.run("background");
    runs[1]!.resolve(false);
    await p1;
    assert.equal(runs.length, 2);
    assert.equal(flight.active, false);

    // Cancel prevents stale completions from spawning trailing reads.
    const stale = flight.run("background");
    void flight.run("manual");
    flight.cancel();
    runs[2]!.resolve(true);
    await stale;
    assert.equal(runs.length, 3);
  });

  test("transient error check is strict fail-closed and fresh lookup guards bindingKey & truncation", () => {
    const transientCases: readonly [unknown, boolean][] = [
      [{ code: "timeout" }, true],
      [{ code: "connection_lost" }, true],
      [{ code: "invalid_params", message: "workspace checkout changed during Git read" }, true],
      [{ code: "invalid_params", message: "Unable to create index.lock" }, true],
      [{ code: "invalid_params", message: "cannot read git changes: git ls-tree timed out: " }, true],
      // Permission, internal, binding/path, and real git exit failures must never stay silent.
      [{ code: "forbidden" }, false],
      [{ code: "internal", message: "boom" }, false],
      [{ code: "invalid_params", message: "git status exited with 128: fatal: not a git repo" }, false],
      [{ code: "invalid_params", message: "workspace is unavailable" }, false],
    ];
    for (const [error, expected] of transientCases) {
      assert.equal(isTransientChangesError(error), expected);
    }

    const a = fileEntry("src/a.ts");
    const load: ChangesLoad = {
      status: "ready",
      changes: readyChanges([a]),
      bindingKey: "bind-1",
      manualRefreshing: false,
      backgroundError: null,
      contentVersion: 5,
    };
    const lookup = (overrides: Partial<Parameters<typeof resolveFreshInventoryFile>[0]> = {}) =>
      resolveFreshInventoryFile({
        load,
        bindingKey: "bind-1",
        path: "src/a.ts",
        contentVersion: 5,
        activeInventory: true,
        pendingForContent: false,
        ...overrides,
      });
    assert.deepEqual(lookup(), { kind: "hit", file: a });
    assert.deepEqual(lookup({ path: "src/clean.ts", activeInventory: false }), { kind: "hit", file: null });
    // Same contentVersion but different bindingKey must NEVER reuse stale inventory.
    assert.deepEqual(lookup({ bindingKey: "bind-2", activeInventory: false }), { kind: "fetch" });
    // Truncated inventory miss falls back to single-file fetch; pending active inventory waits to avoid double-read.
    assert.deepEqual(lookup({ load: { ...load, changes: readyChanges([a], 600) }, path: "src/other.ts" }), {
      kind: "fetch",
    });
    assert.deepEqual(lookup({ contentVersion: 6, pendingForContent: true }), { kind: "wait" });
  });
});
