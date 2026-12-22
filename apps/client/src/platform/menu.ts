// The native macOS application menu: Check for Updates and Settings under the app menu, conversation/project/group actions
// under File, and the standard Edit and Window roles so custom menus do not drop platform editing or window keys.
import { effect, untracked } from "nsh";
import { Menu, Window } from "nsh/desktop";
import { onboardingOpen } from "../features/onboarding/actions.ts";
import { openPalette } from "../features/palette/actions.ts";
import { openAddProject } from "../features/projects/actions.ts";
import { openSettings } from "../features/settings/actions.ts";
import { openNewGroup } from "../features/threads/actions.ts";
import { openHome, windowOpen } from "../stores/ui.ts";
import { t } from "./i18n.ts";
import { recordingShortcut, shortcuts } from "./shortcuts.ts";
import { checkForUpdatesNow, openReleaseNotes, updatesConfigured } from "./updates.ts";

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

const runWhenReady = (action: () => void) => () => {
  if (untracked(onboardingOpen)) return;
  revealWindow(action);
};

/** Keeps the application menu in sync with the user's shortcuts; drops custom shortcuts while recording or onboarding. */
export function startApplicationMenu(): void {
  effect(() => {
    const recording = recordingShortcut() !== null;
    const onboarding = onboardingOpen();
    const keys = shortcuts();
    // Idempotent actions keep their shortcuts on the native menu; ⌘K toggles the palette in keymap (AppShell and
    // Composer), so "搜索与命令…" leaves its menu shortcut unset to avoid double-triggering or breaking close.
    const settingsShortcut = recording || onboarding ? null : keys.settings;
    const newChatShortcut = recording || onboarding ? null : keys.newChat;
    Menu.setApplicationMenu([
      {
        label: "Suco",
        submenu: [
          { role: "about" },
          ...(updatesConfigured()
            ? [
                {
                  label: t("menu.checkUpdates"),
                  disabled: onboarding,
                  onSelect: runWhenReady(checkForUpdatesNow),
                },
              ]
            : []),
          {
            label: t("menu.releaseNotes"),
            disabled: onboarding,
            onSelect: runWhenReady(openReleaseNotes),
          },
          { type: "separator" },
          {
            label: t("menu.settings"),
            disabled: onboarding,
            ...(settingsShortcut ? { shortcut: settingsShortcut } : {}),
            onSelect: runWhenReady(() => openSettings()),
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
        label: t("menu.file"),
        submenu: [
          {
            label: t("menu.newSession"),
            disabled: onboarding,
            ...(newChatShortcut ? { shortcut: newChatShortcut } : {}),
            onSelect: runWhenReady(openHome),
          },
          { label: t("menu.commandPalette"), disabled: onboarding, onSelect: runWhenReady(openPalette) },
          { type: "separator" },
          { label: t("menu.addProject"), disabled: onboarding, onSelect: runWhenReady(() => openAddProject()) },
          { label: t("menu.newGroup"), disabled: onboarding, onSelect: runWhenReady(() => openNewGroup()) },
          { type: "separator" },
          { role: "close" },
        ],
      },
      {
        label: t("menu.edit"),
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
        label: t("menu.window"),
        submenu: [{ role: "minimize" }, { role: "zoom" }, { role: "toggleFullScreen" }],
      },
    ]);
  });
}
