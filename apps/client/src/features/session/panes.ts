// The conversations on screen as panes: the main one and the side panel's.
// Each pane's message list and composer say here what they can do; one window-level router sends Esc, the permission
// key and find to the pane that last took the focus (`activePane`, set by the panes' `onFocusIn`), so the side panel's
// Esc stops only its own conversation. The rules are in `stores/paneRouting.ts`.
import { cleanup, effect, type KeyBindingOptions, keymap, signal, untracked } from "nsh";
import { bindShortcuts } from "../../platform/shortcuts.ts";
import { closeTopModal, modalOpen } from "../../platform/modals.ts";
import { type FocusDomain, type Pane, type PaneKey, resolvePane, routePaneKey } from "../../stores/paneRouting.ts";
import { mainReadingPositions, sideFollowEndTracker } from "../../stores/readingPosition.ts";
import { createSendIntentTracker } from "../../stores/turnAnchor.ts";
import { panel, resetWorkbenchReadingPosition, shownTab, visibleConversation } from "../../stores/workbenchState.ts";

export type { Pane } from "../../stores/paneRouting.ts";

export interface ScrollToEndOptions {
  /** `"send"` yields to an already-active live turn anchor; `"manual"` (default) always jumps to the real bottom. */
  readonly reason?: "manual" | "send";
  readonly messageId?: string;
  readonly steer?: boolean;
}

/** What a pane's message list does for the keys: its find bar. */
export interface ListActions {
  /** Opens the find bar, or gives it the focus when it is open. */
  find: () => void;
  findOpen: () => boolean;
  /** Closes the find bar: `false` when it was not open. */
  dismissFind: () => boolean;
  /** Returns `false` if a late post-send scroll echo was superseded by user reading takeover. */
  shouldFollowSend?: (threadId: string, options: ScrollToEndOptions) => boolean;
  /** Scrolls to the end, where it follows the conversation again: only while it shows `threadId`. */
  toEnd: (threadId: string, options?: ScrollToEndOptions) => void;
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
export const activePane = signal<FocusDomain>("main");

const lists = new Map<Pane, ListActions>();
const composers = new Map<Pane, ComposerActions>();
const sendIntents: Record<Pane, ReturnType<typeof createSendIntentTracker>> = {
  main: createSendIntentTracker(),
  side: createSendIntentTracker(),
};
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

export const rightDomain = () => (visibleConversation() ? "side" : "workbench");

export function currentPane(): FocusDomain {
  return resolvePane(activePane(), shownTab() ? rightDomain() : null, panel().coversMain);
}

export function ownsKeys(pane: Pane): boolean {
  return currentPane() === pane;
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

/** Records an active interactive send before the RPC starts (persists across thread switches until finished/expired). */
export function notifyPaneSend(pane: Pane, threadId: string, messageId: string): void {
  sendIntents[pane].beginSend(threadId, messageId, Date.now());
}

/** Checks & marks `turn.requested` matching an active uncancelled send intent without deleting the intent before RPC completes. */
export function markPaneSendEvent(pane: Pane, threadId: string, messageId: string): boolean {
  return sendIntents[pane].markEventSeen(threadId, messageId, Date.now());
}

/** Cancels any active in-flight send intents for `(pane, threadId)` when the user scrolls, drags, searches, or locates. */
export function cancelPaneSendIntent(pane: Pane, threadId: string): void {
  sendIntents[pane].cancelActiveSends(threadId);
}

/** Cleans up an interactive send intent once its RPC settles (success or failure). */
export function finishPaneSend(pane: Pane, threadId: string, messageId: string): void {
  sendIntents[pane].finishSend(threadId, messageId);
}

/** Scrolls the pane's conversation to its end: a message sent while the user read further up shows where it went. */
export function scrollPaneToEnd(pane: Pane, threadId: string, options?: ScrollToEndOptions): void {
  const list = lists.get(pane);
  if (options?.reason === "send") {
    const allowedByIntent = sendIntents[pane].isRpcFollowAllowed(threadId, options.messageId, Date.now());
    if (!allowedByIntent || list?.shouldFollowSend?.(threadId, options) === false) {
      if (options.messageId !== undefined) sendIntents[pane].finishSend(threadId, options.messageId);
      return;
    }
    if (options.messageId !== undefined) sendIntents[pane].finishSend(threadId, options.messageId);
  }
  if (pane === "main") {
    mainReadingPositions.requestFollowEnd(threadId);
  } else {
    resetWorkbenchReadingPosition(threadId);
    sideFollowEndTracker.requestFollowEnd(threadId);
  }
  list?.toEnd(threadId, options);
}

/** Gives the pane's composer the focus (closing the side panel hands the keys back to the main one). */
export function focusPane(pane: Pane): void {
  activePane.set(pane);
  composers.get(pane)?.focus();
}

/** One key for one pane, after whatever floats over both. */
export function dispatchPaneKey(pane: FocusDomain, key: PaneKey): void {
  // An editor may still have native focus during a tab transition.
  if (pane !== untracked(currentPane)) return;
  const list = pane === "workbench" ? undefined : lists.get(pane);
  const route = routePaneKey(key, { pane, modal: untracked(modalOpen), findOpen: list?.findOpen() ?? false });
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
      currentComposer()?.cycleMode();
      return;
    case "dismissFind":
      // Back to the pane's composer, as the bar's close button does.
      if (list?.dismissFind()) currentComposer()?.focus();
      return;
    case "stop":
      currentComposer()?.stop();
      return;
  }
}

/** The composer of the pane with the keys. */
const currentComposer = () => {
  const pane = untracked(currentPane);
  return pane === "workbench" ? undefined : composers.get(pane);
};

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
