import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  activateTab,
  closeTab,
  collapse,
  createWorkbench,
  openTab,
  setOverview,
  toggleMaximized,
} from "./workbench.ts";
import { floatingOverviewThreadId, overviewThreadId, railOverflow, workbenchLayout } from "./workbenchLayout.ts";

const empty = createWorkbench("m");
const open = openTab(empty, { kind: "changes", sourceThreadId: "m" });
const wide = (s: typeof open) => workbenchLayout(s, 1280, 260, true);
const narrow = (s: typeof open) => workbenchLayout(s, 920, 260, true);

test("wide: overview, workbench, collapse, restore, maximize, last close", () => {
  assert.equal(wide(empty).width, 480);
  assert.ok(wide(empty).dockedOverview);
  assert.equal(workbenchLayout(empty, 1280, 260, false).docked, false);
  assert.equal(wide(open).width, 480);
  assert.ok(wide(open).allowPopover);
  const hidden = collapse(open);
  assert.ok(wide(hidden).restore && !wide(hidden).docked && !wide(hidden).allowPopover);
  const max = toggleMaximized(activateTab(hidden, open.activeTabId!));
  assert.ok(wide(max).maximized && !wide(max).allowPopover);
  assert.deepEqual(wide(closeTab(max, max.activeTabId!)), wide(empty));
});
test("retained tabs leave room for a docked overview without reopening the workbench", () => {
  const hidden = collapse(open);
  const dock = setOverview(hidden, true);
  const layout = workbenchLayout(dock, 1663, 264, false, 549);
  assert.ok(layout.dockedOverview && layout.restore && !layout.expanded && !layout.allowPopover);
  assert.equal(layout.width, 549);
  assert.equal(dock.tabs, open.tabs);
  assert.equal(dock.activeTabId, open.activeTabId);
  assert.equal(collapse(dock), dock);
  assert.ok(narrow(dock).allowPopover);
  assert.ok(wide(activateTab(dock, dock.activeTabId!)).expanded);
  assert.ok(!wide(setOverview(dock, false)).docked);
  assert.ok(!wide(closeTab(hidden, hidden.activeTabId!)).docked);
  const lastClosed = closeTab(open, open.activeTabId!);
  assert.ok(workbenchLayout(lastClosed, 1663, 264, false).dockedOverview);
  assert.equal(setOverview(lastClosed, false).mode, "inherit");
  assert.equal(collapse(empty), empty);
});
test("narrow: the overview floats and only the expanded workbench gets a drawer", () => {
  assert.ok(narrow(empty).allowPopover && !narrow(empty).drawer);
  assert.ok(narrow(open).drawer && !narrow(open).allowPopover && !narrow(open).docked);
  assert.ok(narrow(collapse(open)).allowPopover);
  const max = toggleMaximized(open);
  assert.ok(narrow(max).docked && !narrow(max).drawer);
  assert.deepEqual(narrow(closeTab(max, max.activeTabId!)), narrow(empty));
});
test("360pt main minimum clamps effective width without overwriting wide drag preferences", () => {
  for (const state of [null, empty, open, closeTab(open, open.activeTabId!)]) {
    assert.equal(workbenchLayout(state, 1100, 260, true, 600).width, 480);
    assert.equal(workbenchLayout(state, 1440, 260, true, 600).width, 600);
    assert.equal(workbenchLayout(state, 1512, 260, true, 850).width, 850);
    assert.equal(workbenchLayout(state, 1512, 260, true, 1000).width, 892);
    assert.equal(workbenchLayout(state, 1440, 260, true, 417).width, 417);
  }
});
test("overflow reserves the trigger only once, including gaps", () => {
  assert.equal(railOverflow([88, 88, 88], 270, 40), 0);
  assert.equal(railOverflow([88, 88, 88], 230, 40), 1);
  assert.equal(railOverflow([88, 88, 88], 220, 40), 2);
  assert.equal(railOverflow([88, 0, 88], 160, 40), 0);
});
const exists = (id: string) => id !== "gone";

describe("the overview popover's conversation", () => {
  test("a delegation's child conversation in the side panel, else the main one", () => {
    assert.equal(overviewThreadId("main", null, exists), "main");
    assert.equal(overviewThreadId("main", { kind: "delegation", threadId: "child" }, exists), "child");
    // A side chat is the main conversation's aside; a child no longer there falls back to the main one.
    assert.equal(overviewThreadId("main", { kind: "side", threadId: "aside" }, exists), "main");
    assert.equal(overviewThreadId("main", { kind: "delegation", threadId: "gone" }, exists), "main");
  });
});

describe("the floating overview's conversation", () => {
  test("the child conversation ⌘K pinned it to (closing the narrow window's side panel showing it), while it is there", () => {
    // The side panel closed: without the pin it would fall back to the main conversation.
    assert.equal(floatingOverviewThreadId("main", null, "child", exists), "child");
    assert.equal(floatingOverviewThreadId("main", null, "gone", exists), "main");
    assert.equal(floatingOverviewThreadId("main", null, null, exists), "main");
    assert.equal(floatingOverviewThreadId("main", { kind: "delegation", threadId: "child" }, null, exists), "child");
  });

  test("a side panel opened since says, not the pin (another delegation picked once the window widened)", () => {
    assert.equal(floatingOverviewThreadId("main", { kind: "delegation", threadId: "other" }, "child", exists), "other");
    assert.equal(floatingOverviewThreadId("main", { kind: "side", threadId: "aside" }, "child", exists), "main");
  });
});

test("opening the file tree leaves the dock and conversation widths unchanged", () => {
  const file = openTab(empty, {
    kind: "file",
    sourceThreadId: "m",
    key: {
      environmentId: "e",
      workspaceId: "w",
      checkoutId: null,
      resource: {
        kind: "workspace_file",
        workspaceId: "w",
        environmentId: "e",
        name: "a",
        repoPath: "a",
        size: 0,
        mime: "text/plain",
      },
    },
  });
  const tree = { ...file, treeOpen: true };
  assert.equal(wide(tree).width, 480);
  assert.equal(workbenchLayout(tree, 1280, 260, true, 460).width, 460);
  assert.equal(wide(openTab(tree, { kind: "changes", sourceThreadId: "m" })).width, 480);
  assert.equal(workbenchLayout(tree, 1100, 260, true).width, 480);
});
