import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { Tab } from "./workbench.ts";
import {
  clearAllWorkbenchMediaState,
  deleteMediaStatesForOwner,
  deleteMediaStatesForTab,
  getMediaViewState,
  getWorkbenchTabKind,
  mediaStateKey,
  reportWorkbenchTabKind,
  saveImageZoomScale,
  savePdfReadingPosition,
} from "./workbenchMediaState.ts";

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

describe("workbenchMediaState", () => {
  test("persists PDF page/zoom and image zoom scale across unmount and clears on tab/owner removal", () => {
    clearAllWorkbenchMediaState();
    const pdfKey = mediaStateKey("owner-1", 10, "doc.pdf:rev1");
    const imgKey = mediaStateKey("owner-1", 11, "pic.png:rev1");
    const otherOwnerKey = mediaStateKey("owner-2", 10, "other.pdf:rev1");

    savePdfReadingPosition(pdfKey, { page: 50, total: 120, zoom: 1.5 });
    saveImageZoomScale(imgKey, 2.25);
    savePdfReadingPosition(otherOwnerKey, { page: 3, total: 10, zoom: 1 });

    assert.deepEqual(getMediaViewState(pdfKey)?.pdf, { page: 50, total: 120, zoom: 1.5 });
    assert.equal(getMediaViewState(imgKey)?.imageScale, 2.25);

    deleteMediaStatesForTab("owner-1", 10);
    assert.equal(getMediaViewState(pdfKey), undefined);
    assert.equal(getMediaViewState(imgKey)?.imageScale, 2.25);
    assert.deepEqual(getMediaViewState(otherOwnerKey)?.pdf, { page: 3, total: 10, zoom: 1 });

    deleteMediaStatesForOwner("owner-1");
    assert.equal(getMediaViewState(imgKey), undefined);
    assert.deepEqual(getMediaViewState(otherOwnerKey)?.pdf, { page: 3, total: 10, zoom: 1 });

    clearAllWorkbenchMediaState();
    assert.equal(getMediaViewState(otherOwnerKey), undefined);
  });

  test("R2-S5: isolates runtime-resolved viewer kinds per tab/resource identity and cleans up on tab close", () => {
    clearAllWorkbenchMediaState();
    const tabA = workspaceTab(1, "blob-pdf");
    const tabB = workspaceTab(2, "blob-text");

    reportWorkbenchTabKind("owner-1", tabA, "media");
    assert.equal(getWorkbenchTabKind("owner-1", tabA), "media");
    // Another workspace file sharing the `"workspace-file"` slot must NOT inherit tabA's media kind.
    assert.equal(getWorkbenchTabKind("owner-1", tabB), undefined);

    deleteMediaStatesForTab("owner-1", 1);
    assert.equal(getWorkbenchTabKind("owner-1", tabA), undefined);
  });
});
