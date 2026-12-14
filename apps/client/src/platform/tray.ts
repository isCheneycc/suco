// The menu-bar icon: a vector macOS template image (the system draws it in the menu bar's text color), sized
// like the other status icons.
import { Application, Tray } from "nsh/desktop";
import menuIcon from "../../assets/icons/SucoMenuTemplate.svg";
import { openSettings } from "../features/settings/actions.ts";
import { flushDrafts } from "./drafts.ts";
import { revealWindow } from "./menu.ts";

export function showTray() {
  Tray.set({
    icon: menuIcon,
    tooltip: "Suco",
    menu: [
      { label: "打开 Suco", onSelect: () => revealWindow() },
      { label: "设置…", onSelect: () => revealWindow(() => openSettings()) },
      { type: "separator" },
      { label: "退出 Suco", onSelect: () => void flushDrafts().finally(() => Application.quit()) },
    ],
  });
}
