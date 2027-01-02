import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ArtifactRef, RuntimeRequestRecord, Task } from "@suco/protocol";
import { EMPTY_STATE } from "./orchestrationState.ts";
import { thread, workspace } from "./testFixtures.ts";
import { defaultFileModeForKind } from "./surfaceSpecs.ts";
import {
  activateTab,
  sideOwner,
  matchesSide,
  draftDestination,
  followVersions,
  activeTab,
  closeTab,
  collapse,
  conversationId,
  createWorkbench,
  openTab,
  pinTab,
  pruneWorkbench,
  revealActiveFile,
  saveFileMode,
  showVersion,
  toggleMaximized,
  type ResourceKey,
  type TabRequest,
} from "./workbench.ts";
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

const version = (revisionId: string, patch: Partial<ArtifactRef> = {}): ArtifactRef => ({
  kind: "artifact_revision",
  environmentId: workspace.environmentId,
  artifactId: "report",
  revisionId,
  manifestId: "m",
  entryPath: "a.html",
  title: "a.html",
  artifactKind: "html",
  mime: "text/html",
  size: 1,
  ...patch,
});
const artifact = (revisionId: string, patch?: Partial<ArtifactRef>) =>
  file("", { resource: version(revisionId, patch) });
/** What the artifact tabs show, in order. */
const shownVersions = (s: typeof start) =>
  s.tabs.map((t) => ("key" in t && t.key.resource.kind === "artifact_revision" ? t.key.resource.revisionId : null));
const deliver = (s: typeof start, ...revisionIds: string[]) =>
  followVersions(s, () => [
    { ref: version(revisionIds.at(-1)!), revisions: revisionIds.map((id) => ({ ref: version(id) })) },
  ]);

describe("local workbench", () => {
  test("owner, source and target are independent. Rebinding the singleton side tab retires its old instance", () => {
    const a = openTab(start, side);
    assert.equal(a.ownerThreadId, "main");
    assert.equal(activeTab(a)?.sourceThreadId, "c2");
    assert.equal(conversationId(activeTab(a)), "aside");
    const b = openTab(openTab(a, changes), side);
    assert.equal(b.tabs.length, 2);
    assert.equal(b.activeTabId, a.activeTabId);
    const next = openTab(b, { ...side, targetThreadId: "fresh" });
    assert.notEqual(next.activeTabId, b.activeTabId);
    assert.equal(next.tabs.length, 2);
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
    s = openTab(s, child("b"));
    const independent = s.activeTabId!;
    assert.equal(s.tabs.length, 2);
    assert.equal(conversationId(s.tabs[0]), null);
    assert.equal(openTab(activateTab(s, list), inspect("b")).activeTabId, independent);
    assert.equal(openTab(s, child("b")).tabs.length, 2);
    s = openTab(s, inspect("a"));
    assert.equal(s.activeTabId, list);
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
  test("resources are scoped to environment, workspace and checkout", () => {
    let s = openTab(start, file("a"));
    for (const key of [{ environmentId: "remote" }, { workspaceId: "other" }, { checkoutId: "checkout" }]) {
      s = openTab(s, file("a", key));
    }
    assert.equal(s.tabs.length, 4);
  });
  test("an artifact's versions share one tab, its member files and other artifacts do not", () => {
    let s = openTab(openTab(openTab(start, artifact("v1")), changes), artifact("v2"));
    assert.deepEqual(shownVersions(s), ["v2", null]);
    assert.equal(s.activeTabId, s.tabs[0]?.id);
    s = openTab(s, artifact("v1", { memberPath: "data.json", mime: "application/json" }));
    s = openTab(s, artifact("v2", { memberPath: "data.json", mime: "application/json" }));
    s = openTab(s, artifact("v2", { artifactId: "other" }));
    assert.deepEqual(shownVersions(s), ["v2", null, "v1", "v2", "v2"]);
  });
  test("a tab on the newest version moves on with a delivery and one on an older version stays", () => {
    let s = deliver(openTab(start, artifact("v2")), "v1", "v2");
    assert.equal(deliver(s, "v1", "v2"), s);
    s = deliver(s, "v1", "v2", "v3");
    assert.deepEqual(shownVersions(s), ["v3"]);

    const older = deliver(showVersion(s, s.activeTabId!, version("v1")), "v1", "v2", "v3");
    assert.deepEqual(shownVersions(deliver(older, "v1", "v2", "v3", "v4")), ["v1"]);

    const back = deliver(showVersion(older, older.activeTabId!, version("v3")), "v1", "v2", "v3");
    assert.deepEqual(shownVersions(deliver(back, "v1", "v2", "v3", "v4")), ["v4"]);
  });
  test("a rolled back version gives way to the newest one left, which the tab follows again", () => {
    const s = deliver(deliver(openTab(start, artifact("v3")), "v1", "v2", "v3"), "v1", "v2");
    assert.deepEqual(shownVersions(s), ["v2"]);
    assert.deepEqual(shownVersions(deliver(s, "v1", "v2", "v4")), ["v4"]);
  });
  test("a version the list does not know yet stays until it arrives", () => {
    const opened = openTab(start, artifact("v3"));
    assert.equal(
      followVersions(opened, () => undefined),
      opened,
    );
    assert.equal(deliver(opened, "v1", "v2"), opened);
    assert.deepEqual(shownVersions(deliver(deliver(opened, "v1", "v2", "v3"), "v1", "v2", "v3", "v4")), ["v4"]);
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
