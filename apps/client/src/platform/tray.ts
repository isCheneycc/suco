// The menu-bar icon: a vector macOS template image (the system draws it in the menu bar's text color), sized
// like the other status icons.
import { effect, untracked } from "nsh";
import { Application, Tray } from "nsh/desktop";
import menuIcon from "../../assets/icons/SucoMenuTemplate.svg";
import { dispatchCommand } from "../stores/commandBus.ts";
import { onboardingOpen } from "../stores/onboardingState.ts";
import { flushDrafts } from "./drafts.ts";
import { t } from "./i18n.ts";
import { revealWindow } from "./menu.ts";

let started = false;

export function showTray() {
  if (started) return;
  started = true;
  effect(() => {
    const onboarding = onboardingOpen();
    Tray.set({
      icon: menuIcon,
      tooltip: "Suco",
      menu: [
        { label: t("tray.open"), onSelect: () => revealWindow() },
        {
          label: t("tray.settings"),
          disabled: onboarding,
          onSelect: () => {
            if (!untracked(onboardingOpen)) revealWindow(() => dispatchCommand("openSettings"));
          },
        },
        { type: "separator" },
        { label: t("tray.quit"), onSelect: () => void flushDrafts().finally(() => Application.quit()) },
      ],
    });
  });
}
