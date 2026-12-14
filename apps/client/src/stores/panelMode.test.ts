import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  dockedOverviewOnly,
  drawerShowsTab,
  floatingOverviewThreadId,
  overviewAsPopover,
  overviewPopoverAllowed,
  overviewThreadId,
  type PanelState,
  pressOverviewAction,
  rightHasOtherContent,
  rightPanelAction,
  showOverviewAction,
} from "./panelMode.ts";

const wide = (patch: Partial<PanelState> = {}): PanelState => ({
  compact: false,
  sideOpen: false,
  sideMaximized: false,
  rightOpen: false,
  rightTab: "overview",
  ...patch,
});
const narrow = (patch: Partial<PanelState> = {}): PanelState => wide({ compact: true, ...patch });

describe("where the overview shows", () => {
  test("wide, with the right column closed or holding the overview: docked", () => {
    for (const s of [wide(), wide({ rightOpen: true }), wide({ rightTab: "changes" })]) {
      assert.equal(rightHasOtherContent(s), false);
      assert.equal(overviewAsPopover(s), false);
    }
    assert.equal(dockedOverviewOnly(wide({ rightOpen: true })), true);
    assert.equal(dockedOverviewOnly(wide()), false);
  });

  test("wide, with something else in the right column: a popover", () => {
    for (const tab of ["delegations", "changes"] as const) {
      const s = wide({ rightOpen: true, rightTab: tab });
      assert.equal(rightHasOtherContent(s), true);
      assert.equal(overviewAsPopover(s), true);
      assert.equal(dockedOverviewOnly(s), false);
    }
    // The side panel over the docked overview (or over a closed right panel).
    for (const s of [wide({ sideOpen: true, rightOpen: true }), wide({ sideOpen: true })]) {
      assert.equal(overviewAsPopover(s), true);
      assert.equal(dockedOverviewOnly(s), false);
    }
  });

  test("narrow: always a popover, never docked", () => {
    for (const s of [narrow(), narrow({ rightOpen: true }), narrow({ rightTab: "changes", rightOpen: true })]) {
      assert.equal(overviewAsPopover(s), true);
      assert.equal(dockedOverviewOnly(s), false);
    }
    // A narrow window's drawer is the right panel's, not the docked column: no "other content" from it alone.
    assert.equal(rightHasOtherContent(narrow({ rightOpen: true, rightTab: "changes" })), false);
  });

  test("the popover goes while the side panel fills the main view (its tool is hidden)", () => {
    assert.equal(overviewPopoverAllowed(wide({ sideOpen: true }), false), true);
    assert.equal(overviewPopoverAllowed(wide({ sideOpen: true, sideMaximized: true }), false), false);
    assert.equal(overviewPopoverAllowed(narrow({ sideOpen: true, sideMaximized: true }), false), false);
    assert.equal(overviewPopoverAllowed(wide({ rightOpen: true }), false), false);
    assert.equal(overviewPopoverAllowed(narrow(), false), true);
  });

  test("the popover goes while a narrow window's right drawer covers the conversation", () => {
    // The side panel is that drawer in a narrow window (shrinking the window with it open beside the popover).
    assert.equal(overviewPopoverAllowed(narrow({ sideOpen: true }), false), false);
    assert.equal(overviewPopoverAllowed(narrow({ rightTab: "changes" }), true), false);
    assert.equal(overviewPopoverAllowed(narrow({ rightTab: "changes" }), false), true);
    // A wide window's right column is beside it, not over it.
    assert.equal(overviewPopoverAllowed(wide({ sideOpen: true }), true), true);
  });
});

describe("the overview tool", () => {
  test("docks the overview in a wide window with the right column closed, and puts it away again", () => {
    assert.deepEqual(pressOverviewAction(wide(), false), { kind: "dock", rightOpen: true });
    assert.deepEqual(pressOverviewAction(wide({ rightOpen: true }), false), { kind: "dock", rightOpen: false });
    // Another Tab picked under a closed right panel: the overview docks in its place.
    assert.deepEqual(pressOverviewAction(wide({ rightTab: "delegations" }), false), { kind: "dock", rightOpen: true });
  });

  test("toggles the popover, leaving the right column as it is, when it holds something else or the window is narrow", () => {
    const busy = wide({ rightOpen: true, rightTab: "changes" });
    assert.deepEqual(pressOverviewAction(busy, false), { kind: "popover", open: true });
    assert.deepEqual(pressOverviewAction(busy, true), { kind: "popover", open: false });
    assert.deepEqual(pressOverviewAction(wide({ sideOpen: true }), false), { kind: "popover", open: true });
    assert.deepEqual(pressOverviewAction(narrow(), false), { kind: "popover", open: true });
    assert.deepEqual(pressOverviewAction(narrow(), true), { kind: "popover", open: false });
  });

  test("⌘K shows it, never hides it, restoring a side panel that fills the view", () => {
    const dock = { kind: "dock", rightOpen: true, restoreSide: false, closeDrawer: false };
    assert.deepEqual(showOverviewAction(wide({ rightOpen: true }), false), dock);
    assert.deepEqual(showOverviewAction(wide(), false), dock);
    assert.deepEqual(showOverviewAction(narrow(), false), {
      kind: "popover",
      open: true,
      restoreSide: false,
      closeDrawer: false,
    });
    assert.deepEqual(showOverviewAction(wide({ sideOpen: true, sideMaximized: true }), false), {
      kind: "popover",
      open: true,
      restoreSide: true,
      closeDrawer: false,
    });
  });

  test("⌘K in a narrow window closes the right drawer over the conversation, so the popover shows", () => {
    const shown = { kind: "popover", open: true, restoreSide: false, closeDrawer: true };
    assert.deepEqual(showOverviewAction(narrow({ sideOpen: true }), false), shown);
    // Restored there, the side panel would be that drawer again: it closes instead.
    assert.deepEqual(showOverviewAction(narrow({ sideOpen: true, sideMaximized: true }), false), shown);
    assert.deepEqual(showOverviewAction(narrow({ rightTab: "changes" }), true), shown);
  });
});

describe("⌘⇧B", () => {
  test("closes the popover first", () => {
    assert.equal(rightPanelAction(wide({ rightOpen: true, rightTab: "changes" }), true), "closePopover");
    assert.equal(rightPanelAction(narrow(), true), "closePopover");
  });

  test("hides the side panel with the right panel under it", () => {
    assert.equal(rightPanelAction(wide({ sideOpen: true, rightOpen: true }), false), "closeSide");
    assert.equal(rightPanelAction(narrow({ sideOpen: true }), false), "closeSide");
  });

  test("narrow: the overview is the popover's, other Tabs the drawer's", () => {
    assert.equal(rightPanelAction(narrow(), false), "togglePopover");
    assert.equal(rightPanelAction(narrow({ rightTab: "delegations" }), false), "toggleDrawer");
  });

  test("wide: the docked right panel", () => {
    assert.equal(rightPanelAction(wide(), false), "toggleDocked");
    assert.equal(rightPanelAction(wide({ rightOpen: true, rightTab: "delegations" }), false), "toggleDocked");
  });
});

describe("the right drawer", () => {
  test("shows a narrow window's Tab, never the overview", () => {
    assert.equal(drawerShowsTab(narrow({ rightTab: "changes" }), true), true);
    assert.equal(drawerShowsTab(narrow({ rightTab: "overview" }), true), false);
    assert.equal(drawerShowsTab(narrow({ rightTab: "changes" }), false), false);
    assert.equal(drawerShowsTab(wide({ rightTab: "changes" }), true), false);
  });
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
