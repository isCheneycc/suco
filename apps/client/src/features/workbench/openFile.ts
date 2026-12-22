import { type FileResolution, type ResourceRef } from "@suco/protocol/client";
import { connection, describeFailure } from "../../services/host.ts";
import { batch, signal, untracked, type PressEvent } from "nsh";
import { showWorkbenchTab } from "../../layouts/panels.ts";
import { openInEditor } from "../../platform/editor.ts";
import { t } from "../../platform/i18n.ts";
import { deviceCache, orchestration } from "../../stores/host.ts";
import { showToast } from "../../stores/toast.ts";
import { ownerId, shownTab, updateWorkbench, workbench } from "../../stores/workbenchState.ts";
import { pinTab } from "../../stores/workbench.ts";
import { doublePress, initialTree, type FilePress } from "../../stores/fileTree.ts";
import { createFileResolveCache, createLatestRequestGuard } from "../../stores/fileResolveCache.ts";
import { changesOf } from "../changes/data.ts";
import { executeResourceAction } from "../resources/executor.ts";
import { workspaceTarget } from "../resources/registry.ts";

export const fileFocus = signal(0);
function binding(threadId: string) {
  const state = orchestration();
  const thread = state.threads.get(threadId);
  return thread && state.workspaces.get(thread.workspaceId);
}
export function browseFiles(sourceThreadId: string, filter?: string) {
  const w = binding(sourceThreadId);
  if (!w) return showToast(t("resources.reasons.workspace_unavailable"), { tone: "error" });
  const name =
    (w.kind === "local" && w.projectId && orchestration().projects.get(w.projectId)?.name) ||
    (w.kind === "scratch" ? t("workbench.sessionFolder") : w.path.split("/").at(-1)) ||
    t("workbench.browseFiles");
  batch(() => {
    showWorkbenchTab({ kind: "folder", sourceThreadId, workspaceId: w.id, name });
    if (filter !== undefined) {
      updateWorkbench((s) => ({
        ...s,
        trees: new Map(s.trees).set(w.id, { ...(s.trees.get(w.id) ?? initialTree()), filter: filter.slice(0, 500) }),
      }));
    }
  });
}

const resolvedCache = createFileResolveCache();
const openGuard = createLatestRequestGuard<string | null>();
deviceCache.onClear(() => {
  resolvedCache.clear();
  openGuard.invalidate();
});

function resolveCacheKey(threadId: string, path: string): string {
  const w = binding(threadId);
  const changes = changesOf(threadId);
  const changesRevision = changes?.status === "ready" ? changes.revision : 0;
  return JSON.stringify([threadId, w?.id ?? "", w?.version ?? 0, changesRevision, untracked(fileFocus), path]);
}

export async function resolveThreadFile(threadId: string, path: string): Promise<FileResolution> {
  const session = connection.resourceSession();
  const key = resolveCacheKey(threadId, path);
  const identity = session?.identity;
  const captured = deviceCache.capture();
  return resolvedCache.resolve(
    key,
    () => connection.request("files.resolve", { threadId, path }),
    () => Boolean(identity) && captured() && connection.resourceSession()?.identity === identity,
  );
}

/** Uncached `files.resolve` request (bypasses both TTL cache and in-flight deduplication) for execution-time checks. */
export function resolveThreadFileFresh(threadId: string, path: string): Promise<FileResolution> {
  return connection.request("files.resolve", { threadId, path });
}

export type FilePressSnapshot = {
  modifiers: { alt?: boolean; shift?: boolean };
  clickCount?: number;
  pagePosition?: { x: number; y: number };
};

function snapshotPressEvent(event?: PressEvent): FilePressSnapshot | undefined {
  if (!event) return undefined;
  return {
    modifiers: { alt: event.modifiers.alt, shift: event.modifiers.shift },
    clickCount: event.clickCount,
    pagePosition: event.pagePosition ? { x: event.pagePosition.x, y: event.pagePosition.y } : undefined,
  };
}

export async function openResolvedFile(
  sourceThreadId: string,
  path: string,
  options: { event?: PressEvent; line?: number; pinned?: boolean } = {},
) {
  const press = snapshotPressEvent(options.event);
  const owner = untracked(ownerId);
  const identity = connection.resourceSession()?.identity;
  const token = openGuard.begin(owner, identity, deviceCache.capture());
  const stillCurrent = () =>
    owner !== null && token.isCurrent(untracked(ownerId), connection.resourceSession()?.identity);
  try {
    const resolved = await resolveThreadFile(sourceThreadId, path);
    if (!stillCurrent()) return;
    switch (resolved.status) {
      case "resolved":
        openFile(sourceThreadId, resolved.repoPath, press, options.line, false, options.pinned);
        return;
      case "ambiguous":
        browseFiles(sourceThreadId, resolved.query);
        showToast(t("message.multipleFilesFound"));
        return;
      case "missing":
        showToast(t("message.fileNotFoundInWorkspace"), { tone: "error" });
        return;
      case "outside_workspace": {
        const fresh = await resolveThreadFileFresh(sourceThreadId, resolved.absolutePath);
        if (!stillCurrent()) return;
        const session = connection.resourceSession();
        if (!session?.sameMachine || !session.scopes.includes("read")) {
          showToast(t("message.cannotLocateWorkspace"), { tone: "error" });
          return;
        }
        if (fresh.status === "outside_workspace" && fresh.absolutePath === resolved.absolutePath) {
          void openInEditor(fresh.absolutePath, null, options.line);
        } else if (fresh.status === "missing") {
          showToast(t("message.fileNotFoundInWorkspace"), { tone: "error" });
        } else {
          showToast(t("resources.openFailed", { reason: t("resources.reasons.resource_tampered") }), {
            tone: "error",
          });
        }
        return;
      }
    }
  } catch (error) {
    if (stillCurrent()) showToast(describeFailure(error), { tone: "error" });
  }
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
  event?: PressEvent | FilePressSnapshot,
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
  const press =
    event?.clickCount && event.pagePosition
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
