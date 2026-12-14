// Dialogs open over the window, newest last: while one shows, Esc closes it and never
// reaches a conversation (stop), and the conversations' keys (find, the permission mode) leave it alone. A dialog
// marks itself with `<ModalMark>` beside its `<Dialog>`, inside what mounts it only while it is open.
import { cleanup, effect, keymap, signal, untracked } from "nsh";
import { createModalDismissTracker } from "./modalDismiss.ts";

interface Modal {
  close: () => void;
}

const open = signal<readonly Modal[]>([]);
/** Monotonically incremented each time a `<ModalMark>` mounts so earlier native floating popups can dismiss. */
const openedSeq = signal(0);

/** A dialog shows. */
export const modalOpen = () => open().length > 0;

/** Monotonic epoch incremented each time a modal opens (unchanged on close). */
export const modalOpenedSeq = () => openedSeq();

/**
 * Dismisses a native floating popup (NSPanel: Popover, Menu, ContextMenu, Select, RichEditor bubbleMenu) when a newer
 * modal opens after the popup became open, while leaving popups opened inside an already-open modal intact.
 */
export function dismissOnNewModal(isOpen: () => boolean, close: () => void): void {
  const tracker = createModalDismissTracker();
  effect(() => {
    if (tracker.sync(isOpen(), openedSeq())) untracked(close);
  });
}

/** Closes the newest dialog; `false` when none shows. */
export function closeTopModal(): boolean {
  const top = untracked(open).at(-1);
  top?.close();
  return top !== undefined;
}

/**
 * Marks the dialog it sits beside as open while it is mounted, and Esc closes it in one press, from its own text
 * fields too (`closeOnEscape` never sees it, and a field would otherwise keep Esc to itself). A binding made
 * later inside the dialog (a menu, a key being recorded) takes Esc first.
 */
export function ModalMark(props: { onClose: () => void }) {
  const modal: Modal = { close: () => props.onClose() };
  open.set([...untracked(open), modal]);
  openedSeq.set(untracked(openedSeq) + 1);
  const unbind = keymap.bind("escape", modal.close, { when: "always", overFocused: true });
  cleanup(() => {
    unbind();
    open.set(untracked(open).filter((m) => m !== modal));
  });
  return null;
}
