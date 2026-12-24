import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { notifyClear, notifyReset, notifyTabClosed, notifyThreadDeleted } from "./memoryGovernor.ts";
import type { Tab } from "./surfaceSpecs.ts";
import {
  clearAllWorkbenchSurfaceState,
  createWorkbenchSurfaceStore,
  deleteSurfaceStatesForOwner,
  deleteSurfaceStatesForTab,
  getSurfaceState,
  getWorkbenchTabKind,
  reportWorkbenchTabKind,
  saveHtmlViewMode,
  saveImageZoomScale,
  saveMarkdownScrollY,
  savePdfReadingPosition,
  sourceReadingTarget,
  surfaceStateKey,
} from "./workbenchSurfaceState.ts";

function workspaceTab(id: number, repoPath: string): Tab {
  return {
    id,
    kind: "file",
    sourceThreadId: "owner-1",
    key: {
      environmentId: "env-1",
      workspaceId: "ws-1",
      checkoutId: null,
      resource: {
        kind: "workspace_file",
        environmentId: "env-1",
        workspaceId: "ws-1",
        name: repoPath,
        repoPath,
        size: 100,
        mime: "application/octet-stream",
      },
    },
  };
}

describe("workbenchSurfaceState", () => {
  test("persists pdf, imageScale, markdownScrollY, and htmlMode across unmount and clears on tab/owner removal", () => {
    clearAllWorkbenchSurfaceState();
    const pdfKey = surfaceStateKey("owner-1", 10, "doc.pdf:rev1");
    const imgKey = surfaceStateKey("owner-1", 11, "pic.png:rev1");
    const mdKey = surfaceStateKey("owner-1", 12, "notes.md");
    const htmlKey = surfaceStateKey("owner-1", 13, "preview.html:rev1");
    const otherOwnerKey = surfaceStateKey("owner-2", 10, "other.pdf:rev1");

    savePdfReadingPosition(pdfKey, { page: 50, total: 120, zoom: 1.5 });
    saveImageZoomScale(imgKey, 2.25);
    saveMarkdownScrollY(mdKey, 480);
    saveHtmlViewMode(htmlKey, "source");
    savePdfReadingPosition(otherOwnerKey, { page: 3, total: 10, zoom: 1 });

    // Invalid inputs are ignored safely.
    saveImageZoomScale(imgKey, -1);
    saveImageZoomScale(imgKey, Number.NaN);
    saveMarkdownScrollY(mdKey, Number.POSITIVE_INFINITY);
    savePdfReadingPosition(pdfKey, { page: 0, total: 10, zoom: 1 });

    assert.deepEqual(getSurfaceState(pdfKey)?.pdf, { page: 50, total: 120, zoom: 1.5 });
    assert.equal(getSurfaceState(imgKey)?.imageScale, 2.25);
    assert.equal(getSurfaceState(mdKey)?.markdownScrollY, 480);
    assert.equal(getSurfaceState(htmlKey)?.htmlMode, "source");

    // Negative scroll offsets clamp to 0.
    saveMarkdownScrollY(mdKey, -24);
    assert.equal(getSurfaceState(mdKey)?.markdownScrollY, 0);

    deleteSurfaceStatesForTab("owner-1", 10);
    assert.equal(getSurfaceState(pdfKey), undefined);
    assert.equal(getSurfaceState(imgKey)?.imageScale, 2.25);
    assert.equal(getSurfaceState(mdKey)?.markdownScrollY, 0);
    assert.deepEqual(getSurfaceState(otherOwnerKey)?.pdf, { page: 3, total: 10, zoom: 1 });

    deleteSurfaceStatesForOwner("owner-1");
    assert.equal(getSurfaceState(imgKey), undefined);
    assert.equal(getSurfaceState(mdKey), undefined);
    assert.equal(getSurfaceState(htmlKey), undefined);
    assert.deepEqual(getSurfaceState(otherOwnerKey)?.pdf, { page: 3, total: 10, zoom: 1 });

    clearAllWorkbenchSurfaceState();
    assert.equal(getSurfaceState(otherOwnerKey), undefined);
  });

  test("source lines and folds stay with the tab and resource, independently of preview scroll", () => {
    const store = createWorkbenchSurfaceStore();
    const key = surfaceStateKey("owner", 1, "a.md");
    const other = surfaceStateKey("owner", 1, "b.md");
    const source = { topLine: 75, folds: [{ startLine: 3, endLine: 12 }] };
    store.saveMarkdownScrollY(key, 320);
    store.saveSourcePosition(key, source);
    store.saveSourcePosition(key, { topLine: -1, folds: [] });
    store.saveSourcePosition(other, { topLine: 0, folds: [] });
    assert.deepEqual(store.getState(key), { markdownScrollY: 320, source });
    assert.deepEqual(store.getState(other)?.source, { topLine: 0, folds: [] });
    assert.equal(store.getState(surfaceStateKey("owner", 2, "a.md")), undefined);
    store.deleteForTab("owner", 1);
    assert.equal(store.stateCount, 0);
  });

  test("a handled link restores the latest reading position until another link is opened", () => {
    const store = createWorkbenchSurfaceStore();
    const key = surfaceStateKey("owner", 1, "a.md");
    const target = (requestId?: number) => sourceReadingTarget(store.getState(key)?.source, requestId);
    assert.deepEqual(target(1), { kind: "link", requestId: 1 });
    store.saveSourcePosition(key, { topLine: 123, folds: [], handledLineRequestId: 1 });
    store.saveSourcePosition(surfaceStateKey("owner", 2, "b.ts"), { topLine: 20, folds: [] });
    assert.deepEqual(target(1), { kind: "restore", topLine: 123 });
    assert.deepEqual(target(), { kind: "restore", topLine: 123 });
    assert.deepEqual(target(2), { kind: "link", requestId: 2 });
    store.saveSourcePosition(key, { topLine: 0, folds: [], handledLineRequestId: 2 });
    assert.deepEqual(target(2), { kind: "restore", topLine: 0 });
  });

  test("R2-S5: isolates runtime-resolved viewer kinds per tab/resource identity and cleans up via MemoryGovernor", () => {
    clearAllWorkbenchSurfaceState();
    const tabA = workspaceTab(1, "blob-pdf");
    const tabB = workspaceTab(2, "blob-text");
    const mdKeyA = surfaceStateKey("owner-1", 1, "notes.md");
    const mdKeyB = surfaceStateKey("owner-1", 2, "guide.mdx");
    const owner2Key = surfaceStateKey("owner-2", 1, "other.md");

    reportWorkbenchTabKind("owner-1", tabA, "media");
    saveMarkdownScrollY(mdKeyA, 320);
    saveMarkdownScrollY(mdKeyB, 640);
    saveMarkdownScrollY(owner2Key, 900);

    assert.equal(getWorkbenchTabKind("owner-1", tabA), "media");
    assert.equal(getWorkbenchTabKind("owner-1", tabB), undefined);

    // MemoryGovernor tab-close fan-out cleans up tab 1 without touching tab 2 or owner-2.
    notifyTabClosed("owner-1", 1);
    assert.equal(getWorkbenchTabKind("owner-1", tabA), undefined);
    assert.equal(getSurfaceState(mdKeyA), undefined);
    assert.equal(getSurfaceState(mdKeyB)?.markdownScrollY, 640);
    assert.equal(getSurfaceState(owner2Key)?.markdownScrollY, 900);

    // MemoryGovernor thread-delete fan-out removes remaining entries for owner-1 only.
    notifyThreadDeleted("owner-1");
    assert.equal(getSurfaceState(mdKeyB), undefined);
    assert.equal(getSurfaceState(owner2Key)?.markdownScrollY, 900);

    // Reset with liveThreadIds prunes dead owners while preserving live ones.
    const liveKey = surfaceStateKey("owner-2", 1, "other.md");
    const deadKey = surfaceStateKey("owner-3", 5, "stale.md");
    saveMarkdownScrollY(deadKey, 120);
    notifyReset(new Set(["owner-2"]));
    assert.equal(getSurfaceState(liveKey)?.markdownScrollY, 900);
    assert.equal(getSurfaceState(deadKey), undefined);

    // Full clear removes everything.
    notifyClear();
    assert.equal(getSurfaceState(liveKey), undefined);
  });

  test("enforces bounded LRU eviction and pressure trimming on isolated store instances", () => {
    const store = createWorkbenchSurfaceStore({ maxStates: 2, maxResolvedKinds: 2 });
    const k1 = surfaceStateKey("o1", 1, "a.md");
    const k2 = surfaceStateKey("o1", 2, "b.md");
    const k3 = surfaceStateKey("o1", 3, "c.md");

    store.saveMarkdownScrollY(k1, 100);
    store.saveMarkdownScrollY(k2, 200);
    // Touch k1 so k2 becomes the least-recently-used entry.
    assert.equal(store.getState(k1)?.markdownScrollY, 100);
    store.saveMarkdownScrollY(k3, 300);

    assert.equal(store.stateCount, 2);
    assert.equal(store.getState(k2), undefined);
    assert.equal(store.getState(k1)?.markdownScrollY, 100);
    assert.equal(store.getState(k3)?.markdownScrollY, 300);

    store.trimTo(1, 1);
    assert.equal(store.stateCount, 1);
    assert.equal(store.getState(k3)?.markdownScrollY, 300);
  });
});
