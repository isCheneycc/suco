import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { Tab } from "./workbench.ts";
import { updateWorkbenchSlots, workbenchSlotKey, type WorkbenchSlot, type WorkbenchSlots } from "./workbenchSlots.ts";

const keepAll = () => true;

function fileTab(
  id: number,
  path: string,
  sourceThreadId = "t1",
  options: { kind?: "file" | "image" | "pdf"; liveRevision?: string } = {},
): Tab {
  return {
    id,
    kind: options.kind ?? "file",
    sourceThreadId,
    ...(options.liveRevision ? { liveRevision: options.liveRevision } : {}),
    key: {
      environmentId: "env-1",
      workspaceId: "ws-1",
      checkoutId: null,
      resource: {
        kind: "workspace_file",
        environmentId: "env-1",
        workspaceId: "ws-1",
        repoPath: path,
        name: path.split("/").at(-1) ?? path,
        mime: options.kind === "pdf" ? "application/pdf" : "text/markdown",
        size: 128,
      },
    },
    mode: "preview",
  };
}

function sideTab(id: number, targetThreadId: string, sourceThreadId = "t1"): Tab {
  return { id, kind: "side", sourceThreadId, targetThreadId };
}

function changesTab(id: number, sourceThreadId = "t1"): Tab {
  return { id, kind: "changes", sourceThreadId };
}

function childTab(id: number, targetThreadId: string, sourceThreadId = "t1"): Tab {
  return { id, kind: "child", sourceThreadId, targetThreadId };
}

describe("updateWorkbenchSlots", () => {
  test("keeps shared file/changes shells and side chat mounted across tab switches", () => {
    let state: WorkbenchSlots | undefined;

    const f1 = fileTab(1, "notes.md");
    const s1 = sideTab(2, "side-1");
    const c1 = changesTab(3);
    const f2 = fileTab(4, "README.md");

    state = updateWorkbenchSlots(state, { ownerId: "t1", tab: f1 }, 1, keepAll);
    assert.equal(state.active, 0);
    assert.equal(state.slots[0]?.slotKey, "workspace-file");

    // Switch to side chat: file stays hot in slot 0, side mounts in slot 1.
    state = updateWorkbenchSlots(state, { ownerId: "t1", tab: s1 }, 1, keepAll);
    assert.equal(state.active, 1);
    assert.equal(state.slots[0]?.slotKey, "workspace-file");
    assert.equal(state.slots[1]?.tab, s1);

    // Switch to changes: mounts in slot 2, slots 0 and 1 stay intact.
    state = updateWorkbenchSlots(state, { ownerId: "t1", tab: c1 }, 1, keepAll);
    assert.equal(state.active, 2);
    assert.equal(state.slots[0]?.slotKey, "workspace-file");
    assert.equal(state.slots[1]?.tab, s1);
    assert.equal(state.slots[2]?.slotKey, "changes");

    // Switch to another workspace file: reuses slot 0 in place with updated tab ref!
    const sideSlotBefore = state.slots[1];
    state = updateWorkbenchSlots(state, { ownerId: "t1", tab: f2 }, 1, keepAll);
    assert.equal(state.active, 0);
    assert.equal(state.slots[0]?.tab, f2);
    assert.equal(state.slots[1], sideSlotBefore);

    // Switch to a 4th distinct view (child session): evicts LRU (slot 1: side chat) while keeping slot 0 & slot 2.
    const ch1 = childTab(5, "child-1");
    state = updateWorkbenchSlots(state, { ownerId: "t1", tab: ch1 }, 1, keepAll);
    assert.equal(state.active, 1);
    assert.equal(state.slots[0]?.tab, f2);
    assert.equal(state.slots[1]?.tab, ch1);
    assert.equal(state.slots[2]?.slotKey, "changes");
  });

  test("prunes closed tabs, foreign-owner side tabs, and stale epochs immediately", () => {
    const f1 = fileTab(1, "notes.md");
    const s1 = sideTab(2, "side-1");
    let state = updateWorkbenchSlots(undefined, { ownerId: "t1", tab: f1 }, 1, () => true);
    state = updateWorkbenchSlots(state, { ownerId: "t1", tab: s1 }, 1, () => true);
    assert.equal(state.slots.filter(Boolean).length, 2);

    // Switch back to file while side tab was closed (no longer resident).
    const openKeys = new Set([workbenchSlotKey("t1", f1)]);
    const isResident = (slot: WorkbenchSlot) => openKeys.has(slot.slotKey);
    state = updateWorkbenchSlots(state, { ownerId: "t1", tab: f1 }, 1, isResident);
    assert.equal(state.active, 0);
    assert.equal(state.slots[1], null);

    // No active tab + nothing resident empties the pool cleanly.
    state = updateWorkbenchSlots(state, null, 1, () => false);
    assert.equal(state.active, -1);
    assert.deepEqual(state.slots, [null, null, null]);

    // Epoch bump discards previous slots even if resident would return true.
    state = updateWorkbenchSlots(undefined, { ownerId: "t1", tab: f1 }, 1, () => true);
    state = updateWorkbenchSlots(state, { ownerId: "t1", tab: s1 }, 2, () => true);
    assert.equal(state.active, 0);
    assert.equal(state.slots[0]?.tab, s1);
    assert.equal(state.slots[1], null);
  });

  test("returns previous reference unchanged when active tab and resident slots are identical", () => {
    const f1 = fileTab(1, "notes.md");
    const first = updateWorkbenchSlots(undefined, { ownerId: "t1", tab: f1 }, 1, () => true);
    const second = updateWorkbenchSlots(first, { ownerId: "t1", tab: f1 }, 1, () => true);
    assert.equal(second, first);
  });

  test("distinct liveRevision values produce distinct slot keys so retained media previews reload", () => {
    const rev1 = fileTab(1, "report.pdf", "t1", { kind: "pdf", liveRevision: "rev-1" });
    const rev2 = fileTab(1, "report.pdf", "t1", { kind: "pdf", liveRevision: "rev-2" });
    assert.notEqual(workbenchSlotKey("t1", rev1), workbenchSlotKey("t1", rev2));

    let state = updateWorkbenchSlots(undefined, { ownerId: "t1", tab: rev1 }, 1, () => true);
    state = updateWorkbenchSlots(state, { ownerId: "t1", tab: changesTab(2) }, 1, () => true);
    // Reopening the same tab id with a newer liveRevision evicts the stale rev-1 slot (no longer open) and mounts rev-2.
    const openKeys = new Set([workbenchSlotKey("t1", rev2), workbenchSlotKey("t1", changesTab(2))]);
    state = updateWorkbenchSlots(state, { ownerId: "t1", tab: rev2 }, 1, (s) => openKeys.has(s.slotKey));
    assert.equal(state.slots[state.active]?.slotKey, workbenchSlotKey("t1", rev2));
    assert.equal(state.slots.filter((s) => s?.slotKey === workbenchSlotKey("t1", rev1)).length, 0);
  });
});
