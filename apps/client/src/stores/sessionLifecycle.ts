// Unified dependency-inversion lifecycle registry for in-flight Composer / session operations across both
// main and side/workbench panes (in-flight send, skill verification, stash RPC, IME composition).
// Allows Composer, WorkbenchPanel, and AppShell to share one single source of truth for busy protection
// without circular imports or duplicated busy definitions. Pure TS (no NSH imports) for `node:test`.

/** Idle delay (ms) before a hidden session behind Home / Archived is unmounted. */
export const HOME_HIDDEN_SESSION_IDLE_MS = 60_000;

/** Re-check interval (ms) when a hidden session or busy slot's deadline elapsed while a guard was still busy. */
export const HIDDEN_SESSION_RECHECK_MS = 5_000;

export type BusyGuardPane = "main" | "side";

interface ScopedGuard {
  readonly pane: BusyGuardPane;
  readonly threadId: string;
  readonly isBusy: () => boolean;
}

const scopedGuards = new Set<ScopedGuard>();
const legacyGuards = new Set<() => boolean>();
const changeListeners = new Set<() => void>();

/** Notifies subscribers (Composer, WorkbenchPanel, AppShell) that a busy guard may have changed state. */
export function notifySessionBusyChanged(): void {
  for (const listener of changeListeners) listener();
}

/** Subscribes to busy-state transitions reported by mounted session guards. */
export function onSessionBusyChange(listener: () => void): () => void {
  changeListeners.add(listener);
  return () => {
    changeListeners.delete(listener);
  };
}

/**
 * Registers a pane- and thread-scoped busy predicate (e.g. a main or side ComposerEditorSlot).
 * Automatically notifies subscribers on cleanup so pinned slots can schedule expiry immediately.
 */
export function registerSessionBusyGuard(pane: BusyGuardPane, threadId: string, isBusy: () => boolean): () => void {
  const entry: ScopedGuard = { pane, threadId, isBusy };
  scopedGuards.add(entry);
  return () => {
    if (scopedGuards.delete(entry)) notifySessionBusyChanged();
  };
}

/** Returns `true` when any guard registered for `(pane, threadId)` currently reports busy. */
export function isSessionBusy(pane: BusyGuardPane, threadId: string): boolean {
  for (const entry of scopedGuards) {
    if (entry.pane === pane && entry.threadId === threadId && entry.isBusy()) return true;
  }
  return false;
}

/** Registers an unscoped hidden-session teardown veto predicate. */
export function registerHiddenSessionGuard(isBusy: () => boolean): () => void {
  legacyGuards.add(isBusy);
  return () => {
    if (legacyGuards.delete(isBusy)) notifySessionBusyChanged();
  };
}

/** Returns `true` when no registered guard (across main pane, workbench side pane, or global) vetoes release. */
export function canReleaseHiddenSession(): boolean {
  for (const entry of scopedGuards) {
    if (entry.isBusy()) return false;
  }
  for (const isBusy of legacyGuards) {
    if (isBusy()) return false;
  }
  return true;
}
