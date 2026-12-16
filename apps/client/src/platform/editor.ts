// Opens a file in the user's own editor: Suco has none of its own. The editor comes from the
// settings: the app macOS opens the file type with (Suco's native `Files.open`, as NSH's `openUrl` takes no `file:`
// URL), or an editor by its URL scheme (granted in nsh.json `capabilities.openUrl`).
import { openUrl } from "nsh";
import type { Editor } from "@suco/protocol";
import { Files } from "suco-native";
import { orchestration } from "../stores/host.ts";
import { showToast } from "../stores/toast.ts";
import { t } from "./i18n.ts";

export function editorName(editor: Editor): string {
  switch (editor) {
    case "system":
      return t("editor.systemDefault");
    case "vscode":
      return "VS Code";
    case "cursor":
      return "Cursor";
    case "zed":
      return "Zed";
  }
}

/** Path segments escaped, slashes kept. */
const encodePath = (path: string) => path.split("/").map(encodeURIComponent).join("/");

/** An editor's link to the file (`vscode://file/abs/path:12`). */
export function editorUrl(editor: Exclude<Editor, "system">, path: string, line?: number): string {
  return `${editor}://file${encodePath(path)}${line === undefined ? "" : `:${line}`}`;
}

const reason = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Opens a file or folder with the app macOS gives it (Finder for a folder); says so when it cannot. */
export function openWithSystem(path: string): void {
  Files.open(path).catch((error: unknown) =>
    showToast(t("editor.openFailed", { error: reason(error) }), { tone: "error" }),
  );
}

/** `path` absolute, or relative to `base` (the thread's folder); a relative path without a base cannot open. */
export async function openInEditor(
  path: string,
  base: string | null,
  line?: number,
  evidence?: string,
): Promise<void | string | null> {
  const absolute = path.startsWith("/")
    ? path
    : base === null || path.startsWith("~")
      ? null
      : `${base.replace(/\/+$/, "")}/${path.replace(/^\.\//, "")}`;
  if (absolute === null) {
    showToast(t("editor.unknownFolder", { path }), { tone: "error" });
    return;
  }
  const editor = orchestration().settings.editor;
  if (evidence !== undefined) return Files.openResource(absolute, evidence, editor);
  try {
    if (editor === "system") {
      await Files.open(absolute);
      return;
    }
    const { opened } = await openUrl(editorUrl(editor, absolute, line));
    if (!opened) showToast(t("editor.appNotFound", { editor: editorName(editor) }), { tone: "error" });
  } catch {
    showToast(t("editor.systemFailed"), { tone: "error" });
  }
}
