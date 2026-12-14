// Pure modal-epoch tracker for dismissing native floating popups (Popover, Menu, ContextMenu, Select, RichEditor
// bubbleMenu) whenever a newer modal dialog opens over them, without dismissing popups opened inside an already-open
// modal (such as Choice or ModelPicker inside SettingsDialog). Kept pure (no NSH imports) so node:test covers it.

export interface ModalDismissTracker {
  /**
   * Synchronizes the popup's open state against the current modal-open sequence `seq`.
   * Returns `true` when the popup was already open at an earlier epoch (`seq > openedAt`) and should be dismissed.
   */
  sync(isOpen: boolean, seq: number): boolean;
}

export function createModalDismissTracker(): ModalDismissTracker {
  let openedAt: number | null = null;
  return {
    sync(isOpen: boolean, seq: number): boolean {
      if (!isOpen) {
        openedAt = null;
        return false;
      }
      if (openedAt === null) {
        openedAt = seq;
        return false;
      }
      if (seq > openedAt) {
        openedAt = null;
        return true;
      }
      return false;
    },
  };
}
