import { formatFileTargetPath } from "./fileLinks.ts";
import { relativePosixPath, resolveEditorPath, workspaceAbsolutePath } from "./filePaths.ts";
import { tr } from "./i18n.ts";
import { isLocalImageFilePath } from "./messageImages.ts";

export interface AssetThreadBindingInput {
  /** Authoritative thread owning the message/summary's workspace (never substituted with `previewThreadId`). */
  sourceThreadId?: string;
  /** Thread used for asset lookups (may fall back to `previewThreadId` for recorded delegation snapshots). */
  threadId?: string;
  /** Thread owning the Workbench panel where an opened attachment should appear. */
  previewThreadId?: string;
  /** When true (e.g. removed worktree summary), live filesystem resolution against any checkout is forbidden. */
  recordedOnly?: boolean;
}

/**
 * Separates the Workbench preview owner (`previewThreadId`) from the authoritative file-resolution source
 * (`resolveThreadId`). Never redirects a `recordedOnly` or sourceless delegation summary into the requester thread.
 */
export function resolveAssetFileSource(context: AssetThreadBindingInput): {
  previewThreadId: string;
  resolveThreadId: string | undefined;
} {
  const previewThreadId = context.previewThreadId ?? context.threadId ?? "";
  if (context.recordedOnly) return { previewThreadId, resolveThreadId: undefined };
  if (context.sourceThreadId !== undefined) {
    return { previewThreadId, resolveThreadId: context.sourceThreadId || undefined };
  }
  // When `previewThreadId` is set without an explicit `sourceThreadId`, never guess that `threadId` is the source.
  if (context.previewThreadId) return { previewThreadId, resolveThreadId: undefined };
  return { previewThreadId, resolveThreadId: context.threadId || undefined };
}

export type InlineFileMenuState =
  | { kind: "resolved"; repoPath: string; absolutePath: string }
  | { kind: "outside_workspace"; absolutePath: string }
  | { kind: "ambiguous"; query: string }
  | { kind: "missing" }
  | { kind: "fallback" }
  | { kind: "error"; message: string };

export type InlineFileMenuAction =
  | { kind: "reveal_workspace"; repoPath: string; absolutePath: string }
  | { kind: "open_workspace_editor"; repoPath: string; absolutePath: string; line?: number }
  | { kind: "reveal_path"; absolutePath: string }
  | { kind: "open_editor"; absolutePath: string; line?: number }
  | { kind: "open_system"; absolutePath: string }
  | { kind: "copy_path"; text: string; relative: boolean }
  | { kind: "browse_ambiguous"; query: string }
  | { kind: "report_error"; message: string };

export interface InlineFileMenuItem {
  id: "reveal_in_finder" | "open_editor" | "open_system" | "copy_path" | "copy_relative_path";
  label: string;
  disabled: boolean;
  action: InlineFileMenuAction | null;
}

export interface BuildInlineFileMenuInput {
  rawPath: string;
  line?: number;
  folder: string | null;
  sameMachine: boolean;
  isMac: boolean;
  state: InlineFileMenuState;
}

function withLine(path: string, line?: number): string {
  return formatFileTargetPath(line !== undefined ? { path, line } : { path });
}

function isRelativeInput(rawPath: string): boolean {
  return !rawPath.startsWith("/") && !rawPath.startsWith("~/");
}

/**
 * Builds the native right-click menu plan for inline file links in messages.
 * Finder reveal comes first (matching `ResourceActionMenu` on macOS); in-workspace files use Host-verified
 * workspace actions (`reveal_workspace` / `open_workspace_editor`), while copy actions remain available even
 * when the target sits outside the current workspace or cannot be resolved to a local file.
 */
export function buildInlineFileMenu(input: BuildInlineFileMenuInput): InlineFileMenuItem[] {
  const { rawPath, line, folder, sameMachine, isMac, state } = input;
  const canReveal = sameMachine && isMac;
  const relOpts = { darwin: isMac };
  const revealLabel = tr("resources.action.reveal_in_finder");
  const editorLabel = tr("message.openInEditor");
  const defaultAppLabel = tr("images.openWithDefaultApp");
  const copyPathLabel = tr("message.copyPath");
  const copyRelativeLabel = tr("message.copyRelativePath");

  switch (state.kind) {
    case "resolved":
      return [
        {
          id: "reveal_in_finder",
          label: revealLabel,
          disabled: !canReveal,
          action: canReveal
            ? { kind: "reveal_workspace", repoPath: state.repoPath, absolutePath: state.absolutePath }
            : null,
        },
        {
          id: "open_editor",
          label: editorLabel,
          disabled: !sameMachine,
          action: sameMachine
            ? { kind: "open_workspace_editor", repoPath: state.repoPath, absolutePath: state.absolutePath, line }
            : null,
        },
        {
          id: "copy_path",
          label: copyPathLabel,
          disabled: false,
          action: { kind: "copy_path", text: withLine(state.absolutePath, line), relative: false },
        },
        {
          id: "copy_relative_path",
          label: copyRelativeLabel,
          disabled: false,
          action: { kind: "copy_path", text: withLine(state.repoPath, line), relative: true },
        },
      ];

    case "outside_workspace": {
      const relative = relativePosixPath(folder, state.absolutePath, relOpts);
      const openImageWithDefaultApp = isLocalImageFilePath(state.absolutePath, line);
      return [
        {
          id: "reveal_in_finder",
          label: revealLabel,
          disabled: !canReveal,
          action: canReveal ? { kind: "reveal_path", absolutePath: state.absolutePath } : null,
        },
        openImageWithDefaultApp
          ? {
              id: "open_system",
              label: defaultAppLabel,
              disabled: !sameMachine,
              action: sameMachine ? { kind: "open_system", absolutePath: state.absolutePath } : null,
            }
          : {
              id: "open_editor",
              label: editorLabel,
              disabled: !sameMachine,
              action: sameMachine ? { kind: "open_editor", absolutePath: state.absolutePath, line } : null,
            },
        {
          id: "copy_path",
          label: copyPathLabel,
          disabled: false,
          action: { kind: "copy_path", text: withLine(state.absolutePath, line), relative: false },
        },
        ...(relative !== null
          ? [
              {
                id: "copy_relative_path" as const,
                label: copyRelativeLabel,
                disabled: false,
                action: { kind: "copy_path" as const, text: withLine(relative, line), relative: true },
              },
            ]
          : []),
      ];
    }

    case "ambiguous":
      return [
        {
          id: "reveal_in_finder",
          label: revealLabel,
          disabled: !canReveal,
          action: canReveal ? { kind: "browse_ambiguous", query: state.query } : null,
        },
        {
          id: "open_editor",
          label: editorLabel,
          disabled: !sameMachine,
          action: sameMachine ? { kind: "browse_ambiguous", query: state.query } : null,
        },
        {
          id: "copy_path",
          label: copyPathLabel,
          disabled: false,
          action: { kind: "browse_ambiguous", query: state.query },
        },
        {
          id: "copy_relative_path",
          label: copyRelativeLabel,
          disabled: false,
          action: { kind: "browse_ambiguous", query: state.query },
        },
      ];

    case "missing": {
      const relative = isRelativeInput(rawPath) ? rawPath : relativePosixPath(folder, rawPath, relOpts);
      return [
        { id: "reveal_in_finder", label: revealLabel, disabled: true, action: null },
        { id: "open_editor", label: editorLabel, disabled: true, action: null },
        {
          id: "copy_path",
          label: copyPathLabel,
          disabled: false,
          action: { kind: "copy_path", text: withLine(rawPath, line), relative: false },
        },
        ...(relative !== null
          ? [
              {
                id: "copy_relative_path" as const,
                label: copyRelativeLabel,
                disabled: false,
                action: { kind: "copy_path" as const, text: withLine(relative, line), relative: true },
              },
            ]
          : []),
      ];
    }

    case "fallback": {
      const abs = resolveEditorPath(rawPath, folder);
      const relative = isRelativeInput(rawPath) ? rawPath : abs ? relativePosixPath(folder, abs, relOpts) : null;
      const openImageWithDefaultApp = isLocalImageFilePath(abs ?? rawPath, line);
      return [
        {
          id: "reveal_in_finder",
          label: revealLabel,
          disabled: !(canReveal && abs !== null),
          action: canReveal && abs !== null ? { kind: "reveal_path", absolutePath: abs } : null,
        },
        openImageWithDefaultApp
          ? {
              id: "open_system",
              label: defaultAppLabel,
              disabled: !(sameMachine && abs !== null),
              action: sameMachine && abs !== null ? { kind: "open_system", absolutePath: abs } : null,
            }
          : {
              id: "open_editor",
              label: editorLabel,
              disabled: !(sameMachine && abs !== null),
              action: sameMachine && abs !== null ? { kind: "open_editor", absolutePath: abs, line } : null,
            },
        {
          id: "copy_path",
          label: copyPathLabel,
          disabled: false,
          action: { kind: "copy_path", text: withLine(abs ?? rawPath, line), relative: false },
        },
        ...(relative !== null
          ? [
              {
                id: "copy_relative_path" as const,
                label: copyRelativeLabel,
                disabled: false,
                action: { kind: "copy_path" as const, text: withLine(relative, line), relative: true },
              },
            ]
          : []),
      ];
    }

    case "error": {
      const abs = resolveEditorPath(rawPath, folder);
      const relative = isRelativeInput(rawPath) ? rawPath : abs ? relativePosixPath(folder, abs, relOpts) : null;
      return [
        {
          id: "reveal_in_finder",
          label: revealLabel,
          disabled: !canReveal,
          action: canReveal ? { kind: "report_error", message: state.message } : null,
        },
        {
          id: "open_editor",
          label: editorLabel,
          disabled: !sameMachine,
          action: sameMachine ? { kind: "report_error", message: state.message } : null,
        },
        {
          id: "copy_path",
          label: copyPathLabel,
          disabled: false,
          action: { kind: "copy_path", text: withLine(rawPath, line), relative: false },
        },
        ...(relative !== null
          ? [
              {
                id: "copy_relative_path" as const,
                label: copyRelativeLabel,
                disabled: false,
                action: { kind: "copy_path" as const, text: withLine(relative, line), relative: true },
              },
            ]
          : []),
      ];
    }
  }
}

export type FileTreeMenuAction =
  | { kind: "reveal_workspace"; repoPath: string; absolutePath: string }
  | { kind: "reveal_path"; absolutePath: string }
  | { kind: "open_workspace_editor"; repoPath: string; absolutePath: string }
  | { kind: "copy_path"; text: string; relative: boolean };

export interface FileTreeMenuItem {
  id: "reveal_in_finder" | "open_editor" | "copy_path" | "copy_relative_path";
  label: string;
  disabled: boolean;
  action: FileTreeMenuAction | null;
}

export interface BuildFileTreeMenuInput {
  kind: "file" | "directory";
  symlink?: boolean;
  repoPath: string;
  workspacePath: string | null | undefined;
  sameMachine: boolean;
  isMac: boolean;
}

/**
 * Builds the native right-click menu plan for Workbench `FileTree` file and directory rows.
 * Regular workspace files use Host-verified `reveal_workspace` / `open_workspace_editor`; directories and
 * symlinks fall back to local Finder reveal (`reveal_path`).
 */
export function buildFileTreeMenu(input: BuildFileTreeMenuInput): FileTreeMenuItem[] {
  const { kind, symlink, repoPath, workspacePath, sameMachine, isMac } = input;
  const abs = workspaceAbsolutePath(workspacePath, repoPath);
  const canReveal = sameMachine && isMac && abs !== null;
  const regularFile = kind === "file" && !symlink;

  const items: FileTreeMenuItem[] = [
    {
      id: "reveal_in_finder",
      label: tr("resources.action.reveal_in_finder"),
      disabled: !canReveal,
      action:
        canReveal && abs !== null
          ? regularFile
            ? { kind: "reveal_workspace", repoPath, absolutePath: abs }
            : { kind: "reveal_path", absolutePath: abs }
          : null,
    },
  ];

  if (regularFile) {
    const canOpen = sameMachine && abs !== null;
    items.push({
      id: "open_editor",
      label: tr("message.openInEditor"),
      disabled: !canOpen,
      action: canOpen && abs !== null ? { kind: "open_workspace_editor", repoPath, absolutePath: abs } : null,
    });
  }

  items.push(
    {
      id: "copy_path",
      label: tr("message.copyPath"),
      disabled: abs === null,
      action: abs !== null ? { kind: "copy_path", text: abs, relative: false } : null,
    },
    {
      id: "copy_relative_path",
      label: tr("message.copyRelativePath"),
      disabled: false,
      action: { kind: "copy_path", text: repoPath, relative: true },
    },
  );

  return items;
}
