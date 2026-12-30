import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { RuntimeRequestRecord, Task } from "@suco/protocol";
import { EMPTY_STATE } from "./orchestrationState.ts";
import { thread, workspace } from "./testFixtures.ts";
import { defaultFileModeForKind } from "./surfaceSpecs.ts";
import {
  activateTab,
  sideOwner,
  matchesSide,
  draftDestination,
  activeTab,
  clearWorkbenchReadingPositions,
  closeTab,
  collapse,
  conversationId,
  createWorkbench,
  invalidateWorkbenchOffsets,
  openTab,
  pinTab,
  pruneWorkbench,
  revealActiveFile,
  savePosition,
  saveFileMode,
  toggleMaximized,
  type ResourceKey,
  type TabRequest,
} from "./workbench.ts";
import { afterTreeSelection, fileTreePlacement, workbenchLayout } from "./workbenchLayout.ts";
import { workbenchRequests } from "./workbenchRequests.ts";

const start = createWorkbench("main");
const changes = { kind: "changes", sourceThreadId: "main" } as const;
const side = { kind: "side", sourceThreadId: "c2", targetThreadId: "aside" } as const;
const inspect = (id: string | null): TabRequest => ({
  kind: "delegations",
  sourceThreadId: "main",
  inspectedChildId: id,
});
const child = (id: string): TabRequest => ({ kind: "child", sourceThreadId: "main", targetThreadId: id });
function file(repoPath: string, patch: Partial<ResourceKey> = {}): TabRequest {
  return {
    kind: "file",
    sourceThreadId: "c1",
    key: {
      environmentId: workspace.environmentId,
      workspaceId: "w",
      checkoutId: null,
      resource: {
        kind: "workspace_file",
        environmentId: workspace.environmentId,
        workspaceId: "w",
        repoPath,
        name: repoPath,
        mime: "text/plain",
        size: 4,
      },
      ...patch,
    },
  };
}

describe("local workbench", () => {
  test("owner, source and target are independent. Rebinding the singleton side tab retires its old instance", () => {
    const a = openTab(start, side);
    assert.equal(a.ownerThreadId, "main");
    assert.equal(activeTab(a)?.sourceThreadId, "c2");
    assert.equal(conversationId(activeTab(a)), "aside");
    const saved = savePosition(a, a.activeTabId!, "aside", 320);
    const b = openTab(openTab(saved, changes), side);
    assert.equal(b.tabs.length, 2);
    assert.equal(b.activeTabId, a.activeTabId);
    assert.equal(b.positions.get(a.activeTabId!)?.y, 320);
    const next = openTab(b, { ...side, targetThreadId: "fresh" });
    assert.notEqual(next.activeTabId, b.activeTabId);
    assert.equal(next.tabs.length, 2);
    assert.equal(next.positions.size, 0);
    assert.equal(savePosition(next, a.activeTabId!, "aside", 0), next);
    assert.equal(createWorkbench("another").tabs.length, 0);
    assert.equal(start.tabs.length, 0);
    const closed = closeTab(a, a.activeTabId!);
    assert.deepEqual(closed.lastSide, side);
    assert.equal(pruneWorkbench(closed, () => false).lastSide, null);
  });
  test("a changes tab opened from a child overview rebinds without reusing the main view", () => {
    const main = openTab(start, changes);
    const childChanges = openTab(main, { kind: "changes", sourceThreadId: "child" });
    assert.equal(childChanges.tabs.length, 1);
    assert.notEqual(main.activeTabId, childChanges.activeTabId);
    assert.equal(activeTab(childChanges)?.sourceThreadId, "child");
    assert.equal(pruneWorkbench(childChanges, (id) => id !== "child").tabs.length, 0);
  });
  test("closing and pruning the last tab agree on the device default and preserve a collapsed column", () => {
    const s = openTab(start, child("a"));
    for (const visible of [true, false]) {
      const manual = closeTab(s, s.activeTabId!, visible);
      const pruned = pruneWorkbench(s, () => false, visible);
      assert.equal(manual.mode, visible ? "inherit" : "overview");
      assert.equal(pruned.mode, manual.mode);
      assert.equal(pruneWorkbench(collapse(s), () => false, visible).mode, "closed");
      assert.equal(closeTab(collapse(s), s.activeTabId!, visible).mode, "closed");
    }
  });
  test("inspection and promoted child are exclusive, existing child is reused from the list", () => {
    let s = openTab(start, inspect("a"));
    const list = s.activeTabId!;
    s = openTab(s, inspect("b"));
    assert.equal(s.activeTabId, list);
    assert.equal(conversationId(activeTab(s)), "b");
    s = openTab(savePosition(s, list, "b", 31), child("b"));
    const independent = s.activeTabId!;
    assert.equal(s.positions.get(independent)?.y, 31);
    assert.equal(s.positions.has(list), false);
    assert.equal(s.tabs.length, 2);
    assert.equal(conversationId(s.tabs[0]), null);
    assert.equal(openTab(activateTab(s, list), inspect("b")).activeTabId, independent);
    assert.equal(openTab(s, child("b")).tabs.length, 2);
    s = openTab(s, inspect("a"));
    assert.equal(s.activeTabId, list);
    assert.equal(savePosition(s, list, "b", 45), s);
    assert.equal(conversationId(activeTab(openTab(s, inspect(null)))), null);
  });
  test("switches, collapse and restoring preserve the stack. Closing chooses the right neighbor first", () => {
    const a = openTab(openTab(openTab(start, changes), side), child("a"));
    const [first, second, last] = a.tabs;
    const hidden = collapse(toggleMaximized(a));
    assert.ok(!hidden.maximized && hidden.mode === "closed");
    assert.equal(hidden.tabs, a.tabs);
    assert.equal(activateTab(hidden, 999), hidden);
    const middle = activateTab(hidden, second!.id);
    assert.equal(middle.mode, "workbench");
    const right = closeTab(middle, second!.id);
    assert.equal(right.activeTabId, last!.id);
    assert.equal(closeTab(right, first!.id).activeTabId, last!.id);
    const left = closeTab(toggleMaximized(right), last!.id);
    assert.equal(left.activeTabId, first!.id);
    assert.ok(left.maximized);
    const empty = closeTab(left, first!.id);
    assert.ok(empty.mode === "overview" && !empty.maximized);
    assert.equal(empty.activeTabId, null);
    assert.equal(closeTab(empty, first!.id), empty);
    assert.equal(toggleMaximized(empty), empty);
  });
  test("preview replacement keeps its slot with a new instance, inspection and pinned tabs leave it alone", () => {
    let s = openTab(start, file("a"), true);
    const old = s.activeTabId!;
    s = openTab(openTab(s, inspect("a"), true), child("a"));
    assert.equal(s.previewTabId, old);
    s = openTab(s, file("b"), true);
    const replacement = s.activeTabId!;
    assert.notEqual(replacement, old);
    assert.equal(s.tabs[0]?.id, replacement);
    assert.equal(s.previewTabId, replacement);
    assert.equal(s.tabs.length, 3);
    assert.equal(pinTab(s, old), s);
    s = pinTab(s, replacement);
    assert.equal(s.previewTabId, null);
    s = openTab(s, file("c"), true);
    const transient = s.previewTabId!;
    s = openTab(s, file("b"), true);
    assert.equal(s.activeTabId, replacement);
    assert.equal(s.previewTabId, transient);
    assert.equal(closeTab(s, transient).previewTabId, null);
    const pinned = openTab(s, file("c"));
    assert.equal(pinned.previewTabId, null);
    assert.equal(pinned.activeTabId, transient);
  });
  test("resources are scoped to environment, workspace, checkout and immutable revision", () => {
    let s = openTab(start, file("a"));
    for (const key of [{ environmentId: "remote" }, { workspaceId: "other" }, { checkoutId: "checkout" }]) {
      s = openTab(s, file("a", key));
    }
    assert.equal(s.tabs.length, 4);
    for (const revisionId of ["v1", "v2", "v2"]) {
      s = openTab(
        s,
        file("a", {
          resource: {
            kind: "artifact_revision",
            environmentId: workspace.environmentId,
            artifactId: "a",
            revisionId,
            manifestId: "m",
            entryPath: "a",
            title: "a",
            artifactKind: "file",
            mime: "text/plain",
            size: 1,
          },
        }),
      );
    }
    assert.equal(s.tabs.length, 6);
  });
  test("deleting a hidden conversation prunes its tab or returns to the list without reopening", () => {
    const a = collapse(openTab(openTab(openTab(start, side), inspect("a")), child("b")));
    const b = pruneWorkbench(a, () => false);
    assert.equal(b.mode, "closed");
    assert.equal(b.tabs.length, 1);
    assert.equal(activeTab(b)?.kind, "delegations");
    assert.equal(conversationId(activeTab(b)), null);
    assert.equal(
      pruneWorkbench(b, () => true),
      b,
    );
    assert.equal(pruneWorkbench(toggleMaximized(openTab(start, side)), () => false).maximized, false);
  });
});

const request = (threadId: string) =>
  ({ threadId, status: "pending", request: { kind: "tool_approval" } }) as RuntimeRequestRecord;

test("pending requests link to live child and side targets with no tab or history subscription", () => {
  const threads = [
    thread("m"),
    thread("c", { origin: "delegation", parentThreadId: "m" }),
    thread("s", { origin: "side", parentThreadId: "c" }),
    thread("gone", { origin: "side", parentThreadId: "m", archivedAt: 2 }),
  ];
  const task = { requesterThreadId: "m", childThreadId: "c" } as Task;
  const state = {
    ...EMPTY_STATE,
    threads: new Map(threads.map((t) => [t.id, t])),
    tasks: new Map([["a", task]]),
    pendingRequests: new Map(["m", "c", "s", "gone", "deleted"].map((id) => [id, [request(id), request(id)]])),
  };
  assert.deepEqual(workbenchRequests(state), [
    { kind: "child", task, targetThreadId: "c" },
    { kind: "side", sourceThreadId: "c", targetThreadId: "s" },
  ]);
  state.pendingRequests.clear();
  state.pendingRequests.set("s", [
    { ...request("s"), request: { kind: "user_input", blocking: false } } as RuntimeRequestRecord,
  ]);
  assert.equal(workbenchRequests(state)[0]?.targetThreadId, "s");
  state.pendingRequests.clear();
  assert.deepEqual(workbenchRequests(state), []);
});

test("folder placeholder turns into a file, subsequent browse reuses its tab and keeps tree state", () => {
  const folder = { kind: "folder", workspaceId: "w", sourceThreadId: "c1", name: "project" } as const;
  const placeholder = openTab(start, folder);
  const opened = openTab(placeholder, file("a"), true);
  assert.equal(opened.tabs.length, 1);
  assert.equal(activeTab(opened)?.kind, "file");
  assert.equal(opened.treeOpen, true);
  const again = openTab({ ...opened, treeOpen: false }, folder);
  assert.equal(activeTab(again)?.id, opened.activeTabId);
  assert.equal(again.treeOpen, true);
  const pinned = openTab(again, file("b"));
  assert.equal(pinned.tabs.length, 2);
  assert.equal(pinned.previewTabId, opened.activeTabId);
  assert.equal(pruneWorkbench(pinned, (id) => id !== "c1").tabs.length, 0);
  assert.equal(openTab(start, file("a"), true).treeOpen, false);
});

test("R1-4 browse reuses the file but transfers the source between conversations in either direction", () => {
  const source = openTab(start, { ...file("a"), sourceThreadId: "main" }, true);
  const folder = { kind: "folder", workspaceId: "w", sourceThreadId: "c1", name: "project" } as const;
  const childBrowse = openTab(source, folder);
  assert.equal(activeTab(childBrowse)?.sourceThreadId, "c1");
  assert.equal(childBrowse.previewTabId, source.previewTabId);
  assert.equal(activeTab(openTab(childBrowse, { ...folder, sourceThreadId: "main" }))?.sourceThreadId, "main");
});

test("R1-5/R1-7 file quotes and diff drafts target the originating conversation and its own aside", () => {
  const delegate = thread("delegate", { origin: "delegation", parentThreadId: "main" });
  const aside = thread("reply", { origin: "side", parentThreadId: delegate.id });
  const other = thread("recent", { origin: "side", parentThreadId: "main" });
  assert.equal(sideOwner(delegate), delegate.id);
  assert.equal(sideOwner(aside), delegate.id);
  assert.ok(matchesSide(delegate.id, aside.id, aside));
  assert.ok(!matchesSide(delegate.id, aside.id, other));
  assert.ok(!matchesSide(delegate.id, other.id, other));
  assert.ok(!matchesSide(delegate.id, aside.id, { ...aside, origin: "delegation" }));
  assert.ok(!matchesSide(delegate.id, aside.id, { ...aside, archivedAt: 1 }));
  assert.deepEqual(draftDestination("main", aside), {
    kind: "side",
    sourceThreadId: "delegate",
    targetThreadId: "reply",
  });
  assert.deepEqual(draftDestination("main", delegate), {
    kind: "delegations",
    sourceThreadId: "main",
    inspectedChildId: "delegate",
  });
  assert.equal(draftDestination("main", thread("main")), null);
});

test("manual viewer mode belongs to the tab instance, survives activation but never transfers on preview replacement", () => {
  const state = openTab(start, file("a.md"), true);
  const id = state.activeTabId!;
  const saved = saveFileMode(state, id, "source");
  const restored = activeTab(activateTab(openTab(saved, changes), id));
  assert.ok(restored && "key" in restored && restored.manualMode === "source");
  const next = activeTab(openTab(saved, file("b.md"), true));
  assert.ok(next && "key" in next && next.manualMode === undefined);
});

test("activating a pinned source tab preserves its link, reopening the same link issues a new jump", () => {
  const markdown = file("a.md");
  assert.ok(markdown.kind === "file");
  const link = { ...markdown, line: 42 };
  const opened = openTab(start, link);
  const first = activeTab(opened);
  assert.ok(first?.kind === "file" && first.lineRequestId !== undefined);
  const switched = openTab(opened, file("b.ts"));
  const back = activateTab(switched, first.id);
  const restored = activeTab(back);
  assert.ok(restored?.kind === "file");
  assert.equal(restored.lineRequestId, first.lineRequestId);
  assert.equal(restored.line, 42);
  assert.equal(defaultFileModeForKind("markdown", restored.line), "source");

  const clicked = activeTab(openTab(back, link));
  assert.notEqual(clicked?.lineRequestId, first.lineRequestId);
  const preview = saveFileMode(back, first.id, "preview");
  assert.equal(activeTab(preview)?.lineRequestId, first.lineRequestId);
  const next = activeTab(openTab(openTab(preview, markdown), link));
  assert.ok(next?.kind === "file" && next.lineRequestId !== undefined);
  assert.equal(next.id, first.id);
  assert.equal(next.manualMode, undefined);
  assert.notEqual(next.lineRequestId, first.lineRequestId);
});

test("selecting a file reveals its parents before mount, without undoing later input or changing other workspaces", () => {
  const other = { filter: "other", expanded: new Set(["vendor"]) };
  const folder = openTab(start, { kind: "folder", workspaceId: "w", sourceThreadId: "c1", name: "project" });
  const searching = {
    ...folder,
    trees: new Map([
      ["w", { filter: "csv", expanded: new Set(["src"]) }],
      ["other", other],
    ]),
  };
  const next = revealActiveFile(searching, openTab(searching, file("data/weekly/a.csv"), true));
  assert.deepEqual(next.trees.get("w"), { filter: "", expanded: new Set(["src", "data", "data/weekly"]) });
  assert.equal(next.trees.get("other"), other);
  assert.equal(searching.trees.get("w")?.filter, "csv");
  const edited = { ...next, trees: searching.trees };
  assert.equal(revealActiveFile(next, edited), edited);
  const closed = { ...edited, treeOpen: false };
  assert.deepEqual(revealActiveFile(closed, edited).trees, next.trees);
  const pinned = revealActiveFile(next, openTab(next, file("test/b.ts")));
  assert.ok(pinned.trees.get("w")?.expanded.has("test"));
  assert.equal(pinned.previewTabId, next.activeTabId);
  assert.equal(revealActiveFile(pinned, closeTab(pinned, pinned.activeTabId!)).activeTabId, next.activeTabId);
});

test("first file uses its destination width, including the fixed outer drawer and a manually widened split", () => {
  const folder = openTab(start, { kind: "folder", workspaceId: "w", sourceThreadId: "c1", name: "project" });
  const opened = openTab(folder, file("README.md"), true);
  const layout = (s: typeof start, width: number) => workbenchLayout(s, width, 260, true);
  assert.equal(layout(folder, 1440).width, 480);
  assert.equal(fileTreePlacement(layout(opened, 1440)), "drawer");
  assert.equal(fileTreePlacement(workbenchLayout(opened, 1440, 260, true, 620)), "split");
  assert.equal(fileTreePlacement(workbenchLayout(opened, 1055, 0, true, 620)), "drawer");
  assert.equal(fileTreePlacement(layout(opened, 860)), "drawer");
  assert.equal(fileTreePlacement(layout(opened, 1440), 519), "drawer");
  assert.equal(fileTreePlacement(layout(opened, 1440), 520), "split");
  assert.equal(fileTreePlacement(layout(opened, 1440), 0), null);
  assert.equal(fileTreePlacement(layout(toggleMaximized(opened), 860), 450), "split");
});

test("directory selection dismisses overlays including a pinned open or a reselect, keeping the wide tree", () => {
  const folder = openTab(start, { kind: "folder", workspaceId: "w", sourceThreadId: "c1", name: "project" });
  const opened = openTab(folder, file("README.md"), true);
  const narrow = workbenchLayout(opened, 1055, 260, true);
  const wide = workbenchLayout(opened, 1440, 260, true, 620);
  assert.equal(afterTreeSelection(opened, "folder", narrow).treeOpen, false);
  assert.equal(afterTreeSelection(opened, "folder", wide).treeOpen, true);
  assert.equal(afterTreeSelection(opened, "split", wide), opened);
  const reselected = afterTreeSelection(openTab(opened, file("README.md"), true), "drawer", narrow);
  assert.equal(reselected.activeTabId, opened.activeTabId);
  assert.equal(reselected.treeOpen, false);
  const pinned = afterTreeSelection(openTab(opened, file("data/metrics.csv")), "drawer", narrow);
  assert.equal(pinned.treeOpen, false);
  assert.notEqual(pinned.activeTabId, pinned.previewTabId);
  assert.equal(pinned.previewTabId, opened.activeTabId);
});

test("detaching an inspected child from delegations preserves both scroll offset and row anchor", () => {
  let w = createWorkbench("owner");
  w = openTab(w, { kind: "delegations", sourceThreadId: "owner", inspectedChildId: "child-1" });
  const delTabId = w.activeTabId!;
  w = savePosition(w, delTabId, "child-1", 420, { key: "item:m-5", offset: 18 });
  const detached = openTab(w, { kind: "child", sourceThreadId: "owner", targetThreadId: "child-1" });
  const childPos = detached.positions.get(detached.activeTabId!);
  assert.deepEqual(childPos, { targetThreadId: "child-1", y: 420, anchorKey: "item:m-5", anchorOffset: 18 });
});

test("M4/N2/S2: preserves anchor-only reading positions across trim invalidation, savePosition, and child detachment", () => {
  let w = createWorkbench("owner");
  w = openTab(w, { kind: "delegations", sourceThreadId: "owner", inspectedChildId: "child-1" });
  const delTabId = w.activeTabId!;
  w = savePosition(
    w,
    delTabId,
    "child-1",
    null,
    { key: "item:m-9", offset: 22 },
    { far: true, fresh: true, endMark: { message: "item:m-30", row: "item:m-31" } },
  );
  // Anchor-only position (y: null) must be retained instead of deleted.
  assert.deepEqual(w.positions.get(delTabId), {
    targetThreadId: "child-1",
    y: null,
    anchorKey: "item:m-9",
    anchorOffset: 22,
    far: true,
    fresh: true,
    endMessage: "item:m-30",
    endRow: "item:m-31",
  });

  // Detaching the inspected child transfers anchor-only position + far/fresh/endMark intact.
  const detached = openTab(w, { kind: "child", sourceThreadId: "owner", targetThreadId: "child-1" });
  const childTabId = detached.activeTabId!;
  assert.deepEqual(detached.positions.get(childTabId), {
    targetThreadId: "child-1",
    y: null,
    anchorKey: "item:m-9",
    anchorOffset: 22,
    far: true,
    fresh: true,
    endMessage: "item:m-30",
    endRow: "item:m-31",
  });

  // Deleting occurs only when both y and anchor are invalid/empty.
  const cleared = savePosition(detached, childTabId, "child-1", null, null);
  assert.equal(cleared.positions.has(childTabId), false);

  // invalidateWorkbenchOffsets clears pixel y while keeping anchored entries and removing offset-only entries.
  let multi = createWorkbench("owner");
  multi = openTab(multi, { kind: "side", sourceThreadId: "owner", targetThreadId: "side-anchored" });
  const sideTabId = multi.activeTabId!;
  multi = savePosition(
    multi,
    sideTabId,
    "side-anchored",
    880,
    { key: "item:s-4", offset: 12 },
    { far: true, fresh: false, endMark: { message: "item:s-9", row: "item:s-9" } },
  );
  multi = openTab(multi, { kind: "child", sourceThreadId: "owner", targetThreadId: "child-offset-only" });
  const offsetOnlyTabId = multi.activeTabId!;
  multi = savePosition(multi, offsetOnlyTabId, "child-offset-only", 640);
  multi = openTab(multi, { kind: "child", sourceThreadId: "owner", targetThreadId: "child-untouched" });
  const untouchedTabId = multi.activeTabId!;
  multi = savePosition(multi, untouchedTabId, "child-untouched", 510, { key: "item:u-2", offset: 6 });

  assert.equal(invalidateWorkbenchOffsets(multi, new Set(["other-thread"])), multi);
  const invalidated = invalidateWorkbenchOffsets(multi, new Set(["side-anchored", "child-offset-only"]));
  assert.deepEqual(invalidated.positions.get(sideTabId), {
    targetThreadId: "side-anchored",
    y: null,
    anchorKey: "item:s-4",
    anchorOffset: 12,
    far: true,
    fresh: false,
    endMessage: "item:s-9",
    endRow: "item:s-9",
  });
  assert.equal(invalidated.positions.has(offsetOnlyTabId), false);
  assert.deepEqual(invalidated.positions.get(untouchedTabId), multi.positions.get(untouchedTabId));
  // Repeating invalidation when y is already null is a no-op returning the exact same workbench reference.
  assert.equal(invalidateWorkbenchOffsets(invalidated, new Set(["side-anchored"])), invalidated);

  // clearWorkbenchReadingPositions drops only the target thread's saved positions.
  assert.equal(clearWorkbenchReadingPositions(invalidated, "missing"), invalidated);
  const afterReset = clearWorkbenchReadingPositions(invalidated, "side-anchored");
  assert.equal(afterReset.positions.has(sideTabId), false);
  assert.deepEqual(afterReset.positions.get(untouchedTabId), multi.positions.get(untouchedTabId));

  // Preserves anchorMemberKey and anchorOrdinal across savePosition, invalidation, and child detachment.
  let anchored = createWorkbench("owner");
  anchored = openTab(anchored, { kind: "delegations", sourceThreadId: "owner", inspectedChildId: "child-2" });
  const inspectTabId = anchored.activeTabId!;
  anchored = savePosition(anchored, inspectTabId, "child-2", 600, {
    key: "ep:2",
    offset: 16,
    memberKey: "item:inner-42",
    ordinal: 42,
  });
  const afterInv = invalidateWorkbenchOffsets(anchored, new Set(["child-2"]));
  assert.deepEqual(afterInv.positions.get(inspectTabId), {
    targetThreadId: "child-2",
    y: null,
    anchorKey: "ep:2",
    anchorOffset: 16,
    anchorMemberKey: "item:inner-42",
    anchorOrdinal: 42,
  });
  const promoted = openTab(afterInv, { kind: "child", sourceThreadId: "owner", targetThreadId: "child-2" });
  assert.deepEqual(promoted.positions.get(promoted.activeTabId!), {
    targetThreadId: "child-2",
    y: null,
    anchorKey: "ep:2",
    anchorOffset: 16,
    anchorMemberKey: "item:inner-42",
    anchorOrdinal: 42,
  });
});
