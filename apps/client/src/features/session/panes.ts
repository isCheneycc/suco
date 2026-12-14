// The conversations on screen as panes: the main one and the side panel's.
// Each pane's message list and composer say here what they can do; one window-level router sends Esc, the permission
// key and find to the pane that last took the focus (`activePane`, set by the panes' `onFocusIn`), so the side panel's
// Esc stops only its own conversation. The rules are in `stores/paneRouting.ts`.
import { cleanup, effect, type KeyBindingOptions, keymap, signal, untracked } from "nsh";
import { bindShortcuts } from "../../platform/shortcuts.ts";
import { closeTopModal, modalOpen } from "../../platform/modals.ts";
import { type Pane, type PaneKey, resolvePane, routePaneKey } from "../../stores/paneRouting.ts";
import { sideMaximized, sideView } from "../../stores/ui.ts";

export type { Pane } from "../../stores/paneRouting.ts";

/** What a pane's message list does for the keys: its find bar. */
export interface ListActions {
  /** Opens the find bar, or gives it the focus when it is open. */
  find: () => void;
  findOpen: () => boolean;
  /** Closes the find bar: `false` when it was not open. */
  dismissFind: () => boolean;
  /** Scrolls to the end, where it follows the conversation again: only while it shows `threadId`. */
  toEnd: (threadId: string) => void;
}

/** What a pane's composer does for the keys. */
export interface ComposerActions {
  editorFocused: () => boolean;
  /** Esc: stops the pane's turn (or the tasks it delegated), never another conversation's. */
  stop: () => void;
  cycleMode: () => void;
  focus: () => void;
  modelMenu: () => void;
}

/** The pane that last took the focus (its `onFocusIn`), or was opened or closed on purpose. */
export const activePane = signal<Pane>("main");

const lists = new Map<Pane, ListActions>();
const composers = new Map<Pane, ComposerActions>();
/** Bumped as a pane's actions come and go, for what reads whether a pane is there. */
const registered = signal(0);

function register<T>(map: Map<Pane, T>, pane: Pane, actions: T): void {
  map.set(pane, actions);
  registered.set(untracked(registered) + 1);
  // Switching the side panel's conversation mounts the next one's before the last one's goes: only its own goes.
  cleanup(() => {
    if (map.get(pane) !== actions) return;
    map.delete(pane);
    registered.set(untracked(registered) + 1);
  });
}

/** Called while the list renders; its actions go with it. */
export const registerPaneList = (pane: Pane, actions: ListActions) => register(lists, pane, actions);
/** Called while the composer renders; its actions go with it. */
export const registerPaneComposer = (pane: Pane, actions: ComposerActions) => register(composers, pane, actions);

/** The pane keys go to now: the side one when it fills the view or while active & shown. */
export function currentPane(): Pane {
  registered();
  return resolvePane(activePane(), composers.has("side"), sideView() !== null && sideMaximized());
}

/** Whether `pane` is currently visible (not hidden behind a maximized side panel or closed). */
export function paneVisible(pane: Pane): boolean {
  const sideFills = sideView() !== null && sideMaximized();
  return pane === "main" ? !sideFills : sideView() !== null;
}

/** Whether `pane`'s in-conversation find bar (`⌘F`) is currently open. */
export function paneFindOpen(pane: Pane): boolean {
  registered();
  return lists.get(pane)?.findOpen() ?? false;
}

/** The editor owns Enter and Escape while focused. */
export function paneEditorFocused(pane: Pane): boolean {
  registered();
  return composers.get(pane)?.editorFocused() ?? false;
}

/** Scrolls the pane's conversation to its end: a message sent while the user read further up shows where it went. */
export function scrollPaneToEnd(pane: Pane, threadId: string): void {
  lists.get(pane)?.toEnd(threadId);
}

/** Gives the pane's composer the focus (closing the side panel hands the keys back to the main one). */
export function focusPane(pane: Pane): void {
  activePane.set(pane);
  composers.get(pane)?.focus();
}

/** One key for one pane, after whatever floats over both. */
export function dispatchPaneKey(pane: Pane, key: PaneKey): void {
  const list = lists.get(pane);
  const route = routePaneKey(key, { modal: untracked(modalOpen), findOpen: list?.findOpen() ?? false });
  switch (route) {
    case "closeModal":
      closeTopModal();
      return;
    case "blocked":
      return;
    case "find":
      list?.find();
      return;
    case "cycleMode":
      composers.get(pane)?.cycleMode();
      return;
    case "dismissFind":
      // Back to the pane's composer, as the bar's close button does.
      if (list?.dismissFind()) composers.get(pane)?.focus();
      return;
    case "stop":
      composers.get(pane)?.stop();
      return;
  }
}

/** The composer of the pane with the keys. */
const currentComposer = () => composers.get(untracked(currentPane));

const routeToCurrent = (key: PaneKey) => () => dispatchPaneKey(untracked(currentPane), key);

/** Over a focused control too (an editor keeps ⌘F otherwise). */
const OVER_FOCUSED = { when: "always", overFocused: true } satisfies KeyBindingOptions;

/**
 * The router's window-level keys, bound once (`AppShell`): Esc, the permission key and find, and the composer keys
 * that go to one composer (focus, the model menu). Bound first, so a dialog's or a menu's own Esc, bound later while
 * it shows, comes first. An editor with the focus handles Esc and ⇧Tab itself and sends them here with its pane.
 */
export function bindPaneKeys(): void {
  keymap.bind({ escape: routeToCurrent("escape") });
  // Left to a dialog's own fields while one shows (⇧Tab moves focus; ⌘L and ⌘/ must not steal focus or open behind it).
  bindShortcuts(
    {
      permission: routeToCurrent("permission"),
      focusComposer: () => currentComposer()?.focus(),
      modelMenu: () => currentComposer()?.modelMenu(),
    },
    undefined,
    () => !modalOpen(),
  );
  bindShortcuts({ find: routeToCurrent("find") }, OVER_FOCUSED);
}

/**
 * While a pane's find field has the focus (and no input method composes in it), its Esc and permission key go
 * through the router for that pane: the field would keep them to itself otherwise. Bound while it renders.
 */
export function bindFocusedFindKeys(pane: Pane, active: () => boolean): void {
  effect(() => {
    if (!active()) return;
    cleanup(keymap.bind("escape", () => dispatchPaneKey(pane, "escape"), OVER_FOCUSED));
  });
  bindShortcuts({ permission: () => dispatchPaneKey(pane, "permission") }, OVER_FOCUSED, active);
}
