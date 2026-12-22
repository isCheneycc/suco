import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { Tab } from "./workbench.ts";
import {
  nextWorkbenchSlotExpiryAt,
  updateWorkbenchSlots,
  WORKBENCH_CONVERSATION_IDLE_MS,
  WORKBENCH_HEAVY_GRACE_MS,
  workbenchSlotKey,
  workbenchTabRetentionClass,
  type WorkbenchSlot,
  type WorkbenchSlots,
} from "./workbenchSlots.ts";

const keepAll = () => true;

function fileTab(
  id: number,
  path: string,
  sourceThreadId = "t1",
  options: {
    kind?: "file" | "image" | "pdf";
    liveRevision?: string;
    mode?: "source" | "preview" | "diff";
    mime?: string;
  } = {},
): Tab {
  const kind = options.kind ?? "file";
  const mime =
    options.mime ??
    (kind === "pdf"
      ? "application/pdf"
      : kind === "image"
        ? "image/png"
        : path.endsWith(".md")
          ? "text/markdown"
          : "text/typescript");
  return {
    id,
    kind,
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
        mime,
        size: 128,
      },
    },
    mode: options.mode ?? (path.endsWith(".md") ? "preview" : "source"),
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

describe("workbenchTabRetentionClass", () => {
  test("classifies tabs into conversation, grace-heavy, and immediate-unmount tiers", () => {
    assert.equal(workbenchTabRetentionClass(sideTab(1, "s1")), "conversation");
    assert.equal(workbenchTabRetentionClass(childTab(2, "c1")), "conversation");
    assert.equal(
      workbenchTabRetentionClass({ id: 3, kind: "delegations", sourceThreadId: "t1", inspectedChildId: "c1" }),
      "conversation",
    );
    assert.equal(
      workbenchTabRetentionClass({ id: 4, kind: "delegations", sourceThreadId: "t1", inspectedChildId: null }),
      "unmount",
    );
    assert.equal(workbenchTabRetentionClass(changesTab(5)), "grace-heavy");
    assert.equal(workbenchTabRetentionClass(fileTab(6, "app.ts")), "grace-heavy");
    assert.equal(workbenchTabRetentionClass(fileTab(7, "notes.md")), "unmount");
    assert.equal(workbenchTabRetentionClass(fileTab(8, "notes.md", "t1", { mode: "source" })), "grace-heavy");
    assert.equal(workbenchTabRetentionClass(fileTab(9, "report.pdf", "t1", { kind: "pdf" })), "unmount");
    assert.equal(workbenchTabRetentionClass(fileTab(10, "shot.png", "t1", { kind: "image" })), "unmount");
    assert.equal(workbenchTabRetentionClass(fileTab(11, "guide.mdx", "t1", { mode: "preview" })), "unmount");
    assert.equal(workbenchTabRetentionClass(fileTab(12, "guide.mdx", "t1", { mode: "source" })), "grace-heavy");
    // Workspace .html files stay source code (grace-heavy), while Host HTML artifacts unmount immediately.
    assert.equal(workbenchTabRetentionClass(fileTab(13, "index.html", "t1", { mime: "text/html" })), "grace-heavy");
    const htmlArtifactTab: Tab = {
      id: 14,
      kind: "file",
      sourceThreadId: "t1",
      key: {
        environmentId: "env-1",
        workspaceId: "ws-1",
        checkoutId: null,
        resource: {
          kind: "artifact_revision",
          environmentId: "env-1",
          artifactId: "11111111-1111-4111-8111-111111111111",
          revisionId: "22222222-2222-4222-8222-222222222222",
          manifestId: "33333333-3333-4333-8333-333333333333",
          entryPath: "preview.html",
          title: "Preview",
          artifactKind: "html",
          mime: "text/html",
          size: 512,
        },
      },
    };
    assert.equal(workbenchTabRetentionClass(htmlArtifactTab), "unmount");
    assert.equal(workbenchTabRetentionClass({ ...htmlArtifactTab, manualMode: "source" }), "unmount");
  });
});

describe("updateWorkbenchSlots", () => {
  test("keeps at most 1 hidden conversation (60s) and 1 grace heavy viewer (8s), and unmounts media/markdown immediately", () => {
    let state: WorkbenchSlots | undefined;

    const md = fileTab(1, "notes.md");
    const ts = fileTab(2, "app.ts");
    const s1 = sideTab(3, "side-1");
    const ch1 = childTab(4, "child-1");
    const c1 = changesTab(5);
    const pdf = fileTab(6, "report.pdf", "t1", { kind: "pdf" });

    // Markdown preview unmounts immediately when hidden.
    state = updateWorkbenchSlots(state, { ownerId: "t1", tab: md }, 1, keepAll, { now: 1_000 });
    state = updateWorkbenchSlots(state, { ownerId: "t1", tab: s1 }, 1, keepAll, { now: 2_000 });
    assert.equal(state.slots.filter(Boolean).length, 1);
    assert.equal(state.slots[state.active]?.tab, s1);

    // Switch to changes: side-1 stays hot in hidden conversation bucket (60s TTL).
    state = updateWorkbenchSlots(state, { ownerId: "t1", tab: c1 }, 1, keepAll, { now: 3_000 });
    assert.equal(state.slots.filter(Boolean).length, 2);
    assert.equal(nextWorkbenchSlotExpiryAt(state), 3_000 + WORKBENCH_CONVERSATION_IDLE_MS);

    // Switch to code file: changes enters grace-heavy bucket (8s TTL), side-1 stays in conversation bucket.
    state = updateWorkbenchSlots(state, { ownerId: "t1", tab: ts }, 1, keepAll, { now: 4_000 });
    assert.equal(state.slots.filter(Boolean).length, 3);
    assert.equal(nextWorkbenchSlotExpiryAt(state), 4_000 + WORKBENCH_HEAVY_GRACE_MS);

    // After 8s grace expires: changes unmounts while side-1 remains warm.
    state = updateWorkbenchSlots(state, { ownerId: "t1", tab: ts }, 1, keepAll, {
      now: 4_000 + WORKBENCH_HEAVY_GRACE_MS,
    });
    assert.equal(state.slots.filter(Boolean).length, 2);
    assert.ok(state.slots.some((s) => s?.tab === s1));
    assert.ok(!state.slots.some((s) => s?.tab === c1));

    // Opening PDF then switching to child-1 unmounts PDF immediately and enforces max 1 hidden conversation.
    state = updateWorkbenchSlots(state, { ownerId: "t1", tab: pdf }, 1, keepAll, { now: 15_000 });
    state = updateWorkbenchSlots(state, { ownerId: "t1", tab: ch1 }, 1, keepAll, { now: 16_000 });
    assert.ok(!state.slots.some((s) => s?.tab === pdf));
    // Now switching to md makes ch1 hidden; side-1 (older hidden conversation) must be evicted so max 1 hidden conv stays.
    state = updateWorkbenchSlots(state, { ownerId: "t1", tab: md }, 1, keepAll, { now: 17_000 });
    assert.ok(state.slots.some((s) => s?.tab === ch1));
    assert.ok(!state.slots.some((s) => s?.tab === s1));
  });

  test("prunes closed tabs, foreign-owner side tabs, and stale epochs immediately", () => {
    const ts = fileTab(1, "app.ts");
    const s1 = sideTab(2, "side-1");
    let state = updateWorkbenchSlots(undefined, { ownerId: "t1", tab: ts }, 1, () => true, { now: 1_000 });
    state = updateWorkbenchSlots(state, { ownerId: "t1", tab: s1 }, 1, () => true, { now: 2_000 });
    assert.equal(state.slots.filter(Boolean).length, 2);

    // Switch back to file while side tab was closed (no longer resident).
    const openKeys = new Set([workbenchSlotKey("t1", ts)]);
    const isResident = (slot: WorkbenchSlot) => openKeys.has(slot.slotKey);
    state = updateWorkbenchSlots(state, { ownerId: "t1", tab: ts }, 1, isResident, { now: 3_000 });
    assert.equal(state.active, 0);
    assert.equal(state.slots[1], null);

    // No active tab + nothing resident empties the pool cleanly.
    state = updateWorkbenchSlots(state, null, 1, () => false, { now: 4_000 });
    assert.equal(state.active, -1);
    assert.deepEqual(state.slots, [null, null, null]);

    // Epoch bump discards previous slots even if resident would return true.
    state = updateWorkbenchSlots(undefined, { ownerId: "t1", tab: ts }, 1, () => true, { now: 5_000 });
    state = updateWorkbenchSlots(state, { ownerId: "t1", tab: s1 }, 2, () => true, { now: 6_000 });
    assert.equal(state.active, 0);
    assert.equal(state.slots[0]?.tab, s1);
    assert.equal(state.slots[1], null);
  });

  test("returns previous reference unchanged when active tab and resident slots are identical", () => {
    const ts = fileTab(1, "app.ts");
    const first = updateWorkbenchSlots(undefined, { ownerId: "t1", tab: ts }, 1, () => true, { now: 1_000 });
    const second = updateWorkbenchSlots(first, { ownerId: "t1", tab: ts }, 1, () => true, { now: 2_000 });
    assert.equal(second, first);
  });

  test("distinct liveRevision values produce distinct slot keys so retained media previews reload", () => {
    const rev1 = fileTab(1, "report.pdf", "t1", { kind: "pdf", liveRevision: "rev-1" });
    const rev2 = fileTab(1, "report.pdf", "t1", { kind: "pdf", liveRevision: "rev-2" });
    assert.notEqual(workbenchSlotKey("t1", rev1), workbenchSlotKey("t1", rev2));

    let state = updateWorkbenchSlots(undefined, { ownerId: "t1", tab: rev1 }, 1, () => true, { now: 1_000 });
    state = updateWorkbenchSlots(state, { ownerId: "t1", tab: changesTab(2) }, 1, () => true, { now: 2_000 });
    // Switching away from PDF already unmounted rev-1 immediately; reopening rev-2 mounts fresh.
    const openKeys = new Set([workbenchSlotKey("t1", rev2), workbenchSlotKey("t1", changesTab(2))]);
    state = updateWorkbenchSlots(state, { ownerId: "t1", tab: rev2 }, 1, (s) => openKeys.has(s.slotKey), {
      now: 3_000,
    });
    assert.equal(state.slots[state.active]?.slotKey, workbenchSlotKey("t1", rev2));
    assert.equal(state.slots.filter((s) => s?.slotKey === workbenchSlotKey("t1", rev1)).length, 0);
  });

  test("S3: classifies workspace/external PDF and image tabs as unmount via extension or resolvedKind", () => {
    // Workspace files opened via `workspaceTarget` default to application/octet-stream before `files.read`.
    const wsPdf = fileTab(1, "spec.pdf", "t1", { mime: "application/octet-stream" });
    const wsPng = fileTab(2, "diagram.png", "t1", { mime: "application/octet-stream" });
    const extPdf: Tab = { kind: "external", id: 3, sourceThreadId: "t1", previewSessionId: "ps-1", name: "report.PDF" };
    const extensionlessFile = fileTab(4, "blob", "t1", { mime: "application/octet-stream" });

    assert.equal(workbenchTabRetentionClass(wsPdf), "unmount");
    assert.equal(workbenchTabRetentionClass(wsPng), "unmount");
    assert.equal(workbenchTabRetentionClass(extPdf), "unmount");
    // Extensionless unknown file stays grace-heavy until runtime resolution identifies it as media.
    assert.equal(workbenchTabRetentionClass(extensionlessFile), "grace-heavy");
    assert.equal(workbenchTabRetentionClass(extensionlessFile, "media"), "unmount");
  });

  test("scales hidden-slot TTL under memory pressure while never evicting active or busy slots", () => {
    const s1 = sideTab(1, "side-1");
    const c1 = changesTab(2);
    let state = updateWorkbenchSlots(undefined, { ownerId: "t1", tab: s1 }, 1, keepAll, { now: 1_000 });
    state = updateWorkbenchSlots(state, { ownerId: "t1", tab: c1 }, 1, keepAll, { now: 2_000 });

    // Under high pressure (0.25x): 60s conversation TTL shrinks to 15s.
    assert.equal(nextWorkbenchSlotExpiryAt(state, { idleScale: 0.25 }), 2_000 + WORKBENCH_CONVERSATION_IDLE_MS * 0.25);

    // Under critical pressure (0x): non-busy hidden slot evicts immediately, active stays.
    const evicted = updateWorkbenchSlots(state, { ownerId: "t1", tab: c1 }, 1, keepAll, {
      now: 2_500,
      idleScale: 0,
    });
    assert.equal(evicted.slots.filter(Boolean).length, 1);
    assert.equal(evicted.slots[evicted.active]?.tab, c1);

    // Under critical pressure (0x), a busy hidden side chat stays pinned.
    const busyPinned = updateWorkbenchSlots(state, { ownerId: "t1", tab: c1 }, 1, keepAll, {
      now: 2_500,
      idleScale: 0,
      isBusy: (slot) => slot.tab === s1,
    });
    assert.equal(busyPinned.slots.filter(Boolean).length, 2);
    assert.ok(busyPinned.slots.some((s) => s?.tab === s1));
  });
});
