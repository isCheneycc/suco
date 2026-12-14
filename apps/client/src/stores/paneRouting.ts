// Which conversation a key acts on when two show at once: the main one and
// the side panel's. Esc, the permission key (⇧Tab) and find (⌘F) go through one router to the pane that last took the
// focus, after what floats over both: a dialog open takes Esc (and keeps the others from reaching a conversation).
// Pure, for node:test; `features/session/panes.ts` binds the keys and holds what each pane can do.

export type Pane = "main" | "side";
export type PaneKey = "escape" | "permission" | "find";
export type PaneRoute = "closeModal" | "blocked" | "dismissFind" | "stop" | "cycleMode" | "find";

/**
 * What `key` does: with a dialog open, Esc closes it and the others do nothing; else Esc closes the pane's find bar
 * first, then stops the pane's turn; the permission key changes the pane's mode; find opens (or focuses) its find bar.
 */
export function routePaneKey(key: PaneKey, context: { modal: boolean; findOpen: boolean }): PaneRoute {
  if (context.modal) return key === "escape" ? "closeModal" : "blocked";
  switch (key) {
    case "escape":
      return context.findOpen ? "dismissFind" : "stop";
    case "permission":
      return "cycleMode";
    case "find":
      return "find";
  }
}

/** The pane keys go to: the side one while it fills the view (hiding main) or when active & shown; else main. */
export const resolvePane = (active: Pane, sideShown: boolean, sideMaximized = false): Pane =>
  sideShown && (sideMaximized || active === "side") ? "side" : "main";

/** The id `step` places from `current` in `ids` (no wrapping); `null` at either end or when `current` is not there. */
export function stepThrough(ids: readonly string[], current: string, step: 1 | -1): string | null {
  const at = ids.indexOf(current);
  if (at < 0) return null;
  return ids[at + step] ?? null;
}
