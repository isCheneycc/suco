import { type ResourceRef } from "@suco/protocol";
import { connection, describeFailure } from "../../services/host.ts";
import { signal, type PressEvent } from "nsh";
import { showWorkbenchTab } from "../../layouts/panels.ts";
import { t } from "../../platform/i18n.ts";
import { deviceCache, orchestration } from "../../stores/host.ts";
import { showToast } from "../../stores/toast.ts";
import { ownerId, shownTab, updateWorkbench, workbench } from "../../stores/workbenchState.ts";
import { pinTab } from "../../stores/workbench.ts";
import { doublePress, type FilePress } from "../../stores/fileTree.ts";
import { executeResourceAction } from "../resources/executor.ts";
import { workspaceTarget } from "../resources/registry.ts";

export const fileFocus = signal(0);
function binding(threadId: string) {
  const state = orchestration();
  const thread = state.threads.get(threadId);
  return thread && state.workspaces.get(thread.workspaceId);
}
export function browseFiles(sourceThreadId: string) {
  const w = binding(sourceThreadId);
  if (!w) return showToast(t("resources.reasons.workspace_unavailable"), { tone: "error" });
  const name =
    (w.kind === "local" && w.projectId && orchestration().projects.get(w.projectId)?.name) ||
    (w.kind === "scratch" ? t("workbench.sessionFolder") : w.path.split("/").at(-1)) ||
    t("workbench.browseFiles");
  showWorkbenchTab({ kind: "folder", sourceThreadId, workspaceId: w.id, name });
}

let previous: (FilePress & { tabId: number; owner: string }) | null = null;
deviceCache.onClear(() => {
  previous = null;
});

// The row may be gone by the second press (folder -> split, or changes -> source).
// The surviving panel still knows which preview took its place.
export function pinSecondPress(event: PressEvent) {
  const first = previous;
  if (
    !first ||
    !event.clickCount ||
    event.modifiers.alt ||
    ownerId() !== first.owner ||
    shownTab()?.id !== first.tabId ||
    workbench()?.previewTabId !== first.tabId
  )
    return false;
  if (!doublePress(first, { key: first.key, pagePosition: event.pagePosition, time: Date.now() })) return false;
  previous = null;
  updateWorkbench((s) => pinTab(s, first.tabId));
  return true;
}

export function openFile(
  sourceThreadId: string,
  path: string,
  event?: PressEvent,
  line?: number,
  diff = false,
  pinned = false,
) {
  const w = binding(sourceThreadId);
  const owner = ownerId();
  const resource = w && workspaceTarget(w, path.replace(/^\.\//, "").normalize("NFC"));
  if (!resource || !w || !owner) return false;
  if (event?.modifiers.alt) {
    void executeResourceAction({ ref: resource, surface: "changes_list" }, "open_editor");
    return true;
  }
  const key = { environmentId: w.environmentId, workspaceId: w.id, checkoutId: w.checkoutId, resource };
  const press = event?.clickCount
    ? { key: JSON.stringify([owner, w.id, resource.repoPath]), pagePosition: event.pagePosition, time: Date.now() }
    : null;
  const pin = pinned || event?.modifiers.shift || (press && doublePress(previous, press));
  showWorkbenchTab(
    { kind: "file", sourceThreadId, key, ...(line ? { line } : {}), ...(diff ? { mode: "diff" } : {}) },
    !pin,
  );
  const tabId = workbench()?.previewTabId;
  previous = press && tabId && shownTab()?.id === tabId ? { ...press, owner, tabId } : null;
  return true;
}

export function openAttachment(
  sourceThreadId: string,
  resource: ResourceRef,
  pinned = false,
  tool = false,
  liveRevision?: string,
) {
  const w = binding(sourceThreadId);
  if (!w || !ownerId() || w.environmentId !== resource.environmentId) {
    showToast(t("workbench.noAccessFile"), { tone: "error" });
    return false;
  }
  const key = { environmentId: w.environmentId, workspaceId: w.id, checkoutId: w.checkoutId, resource };
  showWorkbenchTab({ kind: "file", sourceThreadId, key, tool, ...(liveRevision ? { liveRevision } : {}) }, !pinned);
  return true;
}

export function revokeFile(previewSessionId: string) {
  void connection
    .request("preview.revokeSession", { previewSessionId })
    .catch((error) => console.warn("preview revoke", describeFailure(error)));
}

export async function pickExternal(sourceThreadId: string) {
  const owner = ownerId();
  const identity = connection.resourceSession()?.identity;
  try {
    const picked = await connection.request(
      "preview.openFile",
      { threadId: sourceThreadId, source: { kind: "pick", title: t("workbench.previewExternalFile") } },
      { timeoutMs: 125000 },
    );
    if (!picked) return;
    if (
      !owner ||
      owner !== ownerId() ||
      !binding(sourceThreadId) ||
      identity !== connection.resourceSession()?.identity
    ) {
      revokeFile(picked.id);
      return;
    }
    showWorkbenchTab({ kind: "external", sourceThreadId, name: picked.name, previewSessionId: picked.id });
  } catch (error) {
    if (owner === ownerId())
      showToast(t("workbench.cannotPreviewWithError", { error: describeFailure(error) }), { tone: "error" });
  }
}
