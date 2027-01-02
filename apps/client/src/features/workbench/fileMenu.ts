import { Clipboard, platform, untracked } from "nsh";
import { Menu as DesktopMenu } from "nsh/desktop";
import { openInEditor, openWithSystem, revealInFinder } from "../../platform/editor.ts";
import { t } from "../../platform/i18n.ts";
import { connection, describeFailure } from "../../services/host.ts";
import { probeLocalImageOpenTarget } from "../session/resolvePreviewImage.ts";
import {
  buildFileTreeMenu,
  buildInlineFileMenu,
  type FileTreeMenuAction,
  type InlineFileMenuAction,
  type InlineFileMenuItem,
  type InlineFileMenuState,
} from "../../stores/fileContextMenu.ts";
import { createLatestRequestGuard } from "../../stores/fileResolveCache.ts";
import { deviceCache, orchestration } from "../../stores/host.ts";
import { threadWorkspacePath } from "../../stores/orchestrationState.ts";
import { showToast } from "../../stores/toast.ts";
import { ownerId } from "../../stores/workbenchState.ts";
import { executeResourceAction } from "../resources/executor.ts";
import { workspaceTarget } from "../resources/registry.ts";
import { browseFiles, resolveThreadFile, resolveThreadFileFresh } from "./openFile.ts";

const fileContextMenuGuard = createLatestRequestGuard<string | null>();
export const invalidateFileMenu = fileContextMenuGuard.invalidate;
deviceCache.onClear(invalidateFileMenu);

interface LocalMenuSessionGuard {
  sessionIdentity: object | undefined;
  valid: () => boolean;
}

function captureMenuSession(): LocalMenuSessionGuard {
  return {
    sessionIdentity: connection.resourceSession()?.identity,
    valid: deviceCache.capture(),
  };
}

function verifyLocalMenuSession(
  guard: LocalMenuSessionGuard,
  requireMac: boolean,
): "resource_revoked" | "remote_environment" | null {
  const current = connection.resourceSession();
  if (
    !guard.valid() ||
    !guard.sessionIdentity ||
    !current ||
    current.identity !== guard.sessionIdentity ||
    !current.scopes.includes("read")
  ) {
    return "resource_revoked";
  }
  if (!current.sameMachine || (requireMac && platform.name !== "macos")) {
    return "remote_environment";
  }
  return null;
}

export function copyPathWithToast(value: string, relative: boolean) {
  void Clipboard.writeText(value).then(
    (result) => {
      if (result === "failed") showToast(t("resources.copyFailed"), { tone: "error" });
      else showToast(relative ? t("resources.copiedRelativePath") : t("resources.copiedPath"));
    },
    () => showToast(t("resources.copyFailed"), { tone: "error" }),
  );
}

function isSameMachine() {
  return connection.resourceSession()?.sameMachine === true;
}

function activeWorkspace(workspaceId: string) {
  const workspace = orchestration().workspaces.get(workspaceId);
  const session = connection.resourceSession();
  if (!workspace || workspace.deliveryState === "removed") return null;
  if (!session || workspace.environmentId !== session.environmentId) return null;
  return workspace;
}

function activeThreadWorkspace(threadId: string) {
  const thread = orchestration().threads.get(threadId);
  return thread ? activeWorkspace(thread.workspaceId) : null;
}

async function executeVerifiedOutsideAction(
  kind: "reveal" | "open_editor" | "open_system",
  absolutePath: string,
  line: number | undefined,
  guard: LocalMenuSessionGuard,
  threadId?: string,
): Promise<void> {
  const fail = (reason: string) =>
    showToast(kind === "reveal" ? t("resources.revealFailed", { reason }) : t("resources.openFailed", { reason }), {
      tone: "error",
    });
  const denial = verifyLocalMenuSession(guard, kind === "reveal");
  if (denial) {
    fail(t(`resources.reasons.${denial}`));
    return;
  }
  if (threadId) {
    if (!activeThreadWorkspace(threadId)) {
      fail(t("resources.reasons.workspace_unavailable"));
      return;
    }
    try {
      const fresh = await resolveThreadFileFresh(threadId, absolutePath);
      const postDenial = verifyLocalMenuSession(guard, kind === "reveal");
      if (postDenial) {
        fail(t(`resources.reasons.${postDenial}`));
        return;
      }
      if (!activeThreadWorkspace(threadId)) {
        fail(t("resources.reasons.workspace_unavailable"));
        return;
      }
      if (fresh.status !== "outside_workspace" || fresh.absolutePath !== absolutePath) {
        const why =
          fresh.status === "missing"
            ? t("resources.reasons.resource_missing")
            : t("resources.reasons.resource_tampered");
        fail(why);
        return;
      }
    } catch (error) {
      if (guard.valid()) fail(describeFailure(error));
      return;
    }
  }
  if (kind === "reveal") {
    void revealInFinder(absolutePath);
    return;
  }
  if (kind === "open_system") {
    try {
      const probe = await probeLocalImageOpenTarget(absolutePath);
      const postProbeDenial = verifyLocalMenuSession(guard, false);
      if (postProbeDenial) {
        fail(t(`resources.reasons.${postProbeDenial}`));
        return;
      }
      if (threadId && !activeThreadWorkspace(threadId)) {
        fail(t("resources.reasons.workspace_unavailable"));
        return;
      }
      if (!probe.ok) {
        fail(probe.reason);
        return;
      }
      openWithSystem(absolutePath);
    } catch (error) {
      if (guard.valid()) fail(describeFailure(error));
    }
    return;
  }
  void openInEditor(absolutePath, null, line);
}

function executeInlineAction(action: InlineFileMenuAction | null, guard: LocalMenuSessionGuard, threadId?: string) {
  if (!action) return;
  switch (action.kind) {
    case "reveal_workspace": {
      const workspace = threadId ? activeThreadWorkspace(threadId) : null;
      const ref = workspace ? workspaceTarget(workspace, action.repoPath) : null;
      if (!ref) {
        showToast(t("resources.revealFailed", { reason: t("resources.reasons.workspace_unavailable") }), {
          tone: "error",
        });
        return;
      }
      void executeResourceAction({ ref, surface: "changes_list" }, "reveal_in_finder", { retryLocal: true });
      return;
    }
    case "open_workspace_editor": {
      const workspace = threadId ? activeThreadWorkspace(threadId) : null;
      const ref = workspace ? workspaceTarget(workspace, action.repoPath) : null;
      if (!ref) {
        showToast(t("resources.openFailed", { reason: t("resources.reasons.workspace_unavailable") }), {
          tone: "error",
        });
        return;
      }
      void executeResourceAction({ ref, surface: "changes_list" }, "open_editor", {
        retryLocal: true,
        line: action.line,
      });
      return;
    }
    case "reveal_path":
      void executeVerifiedOutsideAction("reveal", action.absolutePath, undefined, guard, threadId);
      return;
    case "open_editor":
      void executeVerifiedOutsideAction("open_editor", action.absolutePath, action.line, guard, threadId);
      return;
    case "open_system":
      void executeVerifiedOutsideAction("open_system", action.absolutePath, undefined, guard, threadId);
      return;
    case "copy_path":
      copyPathWithToast(action.text, action.relative);
      return;
    case "browse_ambiguous":
      if (threadId) {
        browseFiles(threadId, action.query);
        showToast(t("message.multipleFilesFound"));
      }
      return;
    case "report_error":
      showToast(action.message, { tone: "error" });
      return;
  }
}

function popupInlineItems(
  items: readonly InlineFileMenuItem[],
  pagePosition: { x: number; y: number },
  guard: LocalMenuSessionGuard,
  threadId?: string,
) {
  void DesktopMenu.popup(
    items.map((item) => ({
      label: item.label,
      disabled: item.disabled,
      onSelect: () => executeInlineAction(item.action, guard, threadId),
    })),
    pagePosition,
  );
}

/** Shows a read-only menu that only copies the raw path (never queries Host `files.resolve` or opens local files). */
export function openReadOnlyCopyMenu(options: {
  path: string;
  line?: number;
  folder: string | null;
  pagePosition: { x: number; y: number };
}): void {
  invalidateFileMenu();
  const guard = captureMenuSession();
  popupInlineItems(
    buildInlineFileMenu({
      rawPath: options.path,
      line: options.line,
      folder: options.folder,
      sameMachine: false,
      isMac: platform.name === "macos",
      state: { kind: "missing" },
    }),
    options.pagePosition,
    guard,
  );
}

export async function openInlineFileContextMenu(options: {
  path: string;
  line?: number;
  folder: string | null;
  threadId?: string;
  pagePosition: { x: number; y: number };
  isCurrent?: () => boolean;
}): Promise<void> {
  const { path, line, threadId, pagePosition } = options;
  const isMac = platform.name === "macos";
  const effectiveFolder = () =>
    threadId ? (threadWorkspacePath(orchestration(), threadId) ?? options.folder) : options.folder;

  if (!threadId) {
    invalidateFileMenu();
    const guard = captureMenuSession();
    popupInlineItems(
      buildInlineFileMenu({
        rawPath: path,
        line,
        folder: effectiveFolder(),
        sameMachine: isSameMachine(),
        isMac,
        state: { kind: "fallback" },
      }),
      pagePosition,
      guard,
    );
    return;
  }

  const owner = untracked(ownerId);
  const identity = connection.resourceSession()?.identity;
  const valid = deviceCache.capture();
  const token = fileContextMenuGuard.begin(owner, identity, valid);
  const stillCurrent = () =>
    (options.isCurrent?.() ?? true) && token.isCurrent(untracked(ownerId), connection.resourceSession()?.identity);
  const guard: LocalMenuSessionGuard = { sessionIdentity: identity, valid };

  try {
    const resolved = await resolveThreadFile(threadId, path);
    if (!stillCurrent()) return;
    const state: InlineFileMenuState =
      resolved.status === "resolved"
        ? { kind: "resolved", repoPath: resolved.repoPath, absolutePath: resolved.absolutePath }
        : resolved.status === "outside_workspace"
          ? { kind: "outside_workspace", absolutePath: resolved.absolutePath }
          : resolved.status === "ambiguous"
            ? { kind: "ambiguous", query: resolved.query }
            : { kind: "missing" };
    popupInlineItems(
      buildInlineFileMenu({
        rawPath: path,
        line,
        folder: effectiveFolder(),
        sameMachine: isSameMachine(),
        isMac,
        state,
      }),
      pagePosition,
      guard,
      threadId,
    );
  } catch (error) {
    if (!stillCurrent()) return;
    popupInlineItems(
      buildInlineFileMenu({
        rawPath: path,
        line,
        folder: effectiveFolder(),
        sameMachine: isSameMachine(),
        isMac,
        state: { kind: "error", message: describeFailure(error) },
      }),
      pagePosition,
      guard,
      threadId,
    );
  }
}

function executeTreeAction(action: FileTreeMenuAction | null, guard: LocalMenuSessionGuard, workspaceId: string) {
  if (!action) return;
  switch (action.kind) {
    case "reveal_workspace": {
      const workspace = activeWorkspace(workspaceId);
      const ref = workspace ? workspaceTarget(workspace, action.repoPath) : null;
      if (!ref) {
        showToast(t("resources.revealFailed", { reason: t("resources.reasons.workspace_unavailable") }), {
          tone: "error",
        });
        return;
      }
      void executeResourceAction({ ref, surface: "changes_list" }, "reveal_in_finder", { retryLocal: true });
      return;
    }
    case "reveal_path": {
      const denial = verifyLocalMenuSession(guard, true);
      if (denial) {
        showToast(t("resources.revealFailed", { reason: t(`resources.reasons.${denial}`) }), { tone: "error" });
        return;
      }
      if (!activeWorkspace(workspaceId)) {
        showToast(t("resources.revealFailed", { reason: t("resources.reasons.workspace_unavailable") }), {
          tone: "error",
        });
        return;
      }
      void revealInFinder(action.absolutePath);
      return;
    }
    case "open_workspace_editor": {
      const workspace = activeWorkspace(workspaceId);
      const ref = workspace ? workspaceTarget(workspace, action.repoPath) : null;
      if (!ref) {
        showToast(t("resources.openFailed", { reason: t("resources.reasons.workspace_unavailable") }), {
          tone: "error",
        });
        return;
      }
      void executeResourceAction({ ref, surface: "changes_list" }, "open_editor", { retryLocal: true });
      return;
    }
    case "copy_path":
      copyPathWithToast(action.text, action.relative);
      return;
  }
}

export function openFileTreeContextMenu(options: {
  workspaceId: string;
  kind: "file" | "directory";
  symlink?: boolean;
  repoPath: string;
  pagePosition: { x: number; y: number };
}): void {
  invalidateFileMenu();
  const guard = captureMenuSession();
  const workspace = orchestration().workspaces.get(options.workspaceId);
  const usableWorkspace = activeWorkspace(options.workspaceId);
  const items = buildFileTreeMenu({
    kind: options.kind,
    symlink: options.symlink,
    repoPath: options.repoPath,
    workspacePath: workspace?.path,
    sameMachine: Boolean(usableWorkspace) && isSameMachine(),
    isMac: platform.name === "macos",
  });
  void DesktopMenu.popup(
    items.map((item) => ({
      label: item.label,
      disabled: item.disabled,
      onSelect: () => executeTreeAction(item.action, guard, options.workspaceId),
    })),
    options.pagePosition,
  );
}
