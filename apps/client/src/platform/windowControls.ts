// The room the system's window controls (macOS's traffic lights) take at the window's top left, with the title bar
// hidden (App.tsx): top bars that start at the window's left edge leave it free. nsh/base's TitleBar did not pad
// for them in practice (NSH 0.8.1), so the bars pad themselves.
import { titleBar, windowState } from "nsh/desktop";

/** The traffic lights' width at the default offset, and the gap after them, when the window does not report it. */
const FALLBACK = 78;

/** Points to leave free at the left of a bar at the window's top left edge: none in full screen. */
export function controlsInset(): number {
  if (windowState()?.mode === "fullScreen") return 0;
  const left = titleBar().left;
  return left > 0 ? left + 8 : FALLBACK;
}
