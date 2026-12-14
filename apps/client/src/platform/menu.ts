// The native macOS application menu: Settings under the app menu, conversation/project/group actions
// under File, and the standard Edit and Window roles so custom menus do not drop platform editing or window keys.
import { effect } from "nsh";
import { Menu, Window } from "nsh/desktop";
import { openPalette } from "../features/palette/actions.ts";
import { openAddProject } from "../features/projects/actions.ts";
import { openSettings } from "../features/settings/actions.ts";
import { openNewGroup } from "../features/threads/actions.ts";
import { openHome, windowOpen } from "../stores/ui.ts";
import { recordingShortcut, shortcuts } from "./shortcuts.ts";

/** Brings the main window forward (reopening it when closed to the menu bar) and runs `action` once it is open. */
export function revealWindow(action?: () => void): void {
  if (!windowOpen()) {
    windowOpen.set(true);
    // Opened just now, the window is there on the next turn.
    setTimeout(() => {
      Window.get("main")?.focus();
      action?.();
    }, 0);
    return;
  }
  Window.get("main")?.focus();
  action?.();
}

/** Keeps the application menu in sync with the user's shortcuts; drops custom shortcuts while recording one. */
export function startApplicationMenu(): void {
  effect(() => {
    const recording = recordingShortcut() !== null;
    const keys = shortcuts();
    // Idempotent actions keep their shortcuts on the native menu; ⌘K toggles the palette in keymap (AppShell and
    // Composer), so "搜索与命令…" leaves its menu shortcut unset to avoid double-triggering or breaking close.
    const settingsShortcut = recording ? null : keys.settings;
    const newChatShortcut = recording ? null : keys.newChat;
    Menu.setApplicationMenu([
      {
        label: "Suco",
        submenu: [
          { role: "about" },
          { type: "separator" },
          {
            label: "设置…",
            ...(settingsShortcut ? { shortcut: settingsShortcut } : {}),
            onSelect: () => revealWindow(() => openSettings()),
          },
          { type: "separator" },
          { role: "hide" },
          { role: "hideOthers" },
          { role: "showAll" },
          { type: "separator" },
          { role: "quit" },
        ],
      },
      {
        label: "文件",
        submenu: [
          {
            label: "新对话",
            ...(newChatShortcut ? { shortcut: newChatShortcut } : {}),
            onSelect: () => revealWindow(openHome),
          },
          { label: "搜索与命令…", onSelect: () => revealWindow(openPalette) },
          { type: "separator" },
          { label: "添加项目…", onSelect: () => revealWindow(() => openAddProject()) },
          { label: "新建分组…", onSelect: () => revealWindow(() => openNewGroup()) },
          { type: "separator" },
          { role: "close" },
        ],
      },
      {
        label: "编辑",
        submenu: [
          { role: "undo" },
          { role: "redo" },
          { type: "separator" },
          { role: "cut" },
          { role: "copy" },
          { role: "paste" },
          { role: "selectAll" },
        ],
      },
      {
        label: "窗口",
        submenu: [{ role: "minimize" }, { role: "zoom" }, { role: "toggleFullScreen" }],
      },
    ]);
  });
}
