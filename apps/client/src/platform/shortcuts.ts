// The keys of the app's shortcuts (settings › shortcuts), kept per device: what binds them where they
// apply (`bindShortcuts`), what menus and tooltips show for them, and the one heard outside the window (global
// summon, the system's global shortcut). While a shortcut is being recorded none is bound, so its keys reach the
// recorder. The rules are in `stores/shortcuts.ts`.
import { cleanup, effect, type KeyBindingOptions, keymap, signal, Storage, untracked } from "nsh";
import { GlobalShortcut, Window } from "nsh/desktop";
import {
  type Bindings,
  createShortcutsStorageController,
  DEFAULT_BINDINGS,
  type ShortcutId,
} from "../stores/shortcuts.ts";
import { windowOpen } from "../stores/ui.ts";

export const shortcuts = signal<Bindings>(DEFAULT_BINDINGS);
/** The shortcut whose new key is being recorded (settings); `null` while none is. */
export const recordingShortcut = signal<ShortcutId | null>(null);

const controller = createShortcutsStorageController(Storage, {
  onRecovered: (recovered) => shortcuts.set(recovered),
});

/** Restores the saved keys; a missing or unreadable entry keeps the defaults. */
export async function loadShortcuts(): Promise<void> {
  const loaded = await controller.load();
  if (loaded.status === "read_error") {
    console.log("[client] ignoring unreadable saved shortcuts:", loaded.message);
    return;
  }
  if (loaded.status === "unsupported_version") {
    console.log("[client] ignoring saved shortcuts:", loaded.message);
    return;
  }
  if (loaded.status === "invalid_format") {
    console.log(`[client] ignoring invalid saved shortcuts (${loaded.reason})`);
    return;
  }
  if (loaded.status === "ok") shortcuts.set(loaded.bindings);
}

/** Uses `bindings` from now on; the promise settles once they are saved (rejects when they cannot be). */
export async function setShortcuts(bindings: Bindings): Promise<void> {
  const prev = untracked(shortcuts);
  const persisted = await controller.save(bindings, prev);
  shortcuts.set(persisted);
}

/** The shortcut's key as menus and hints show it (`⌘N`), `null` when it has none. */
export function shortcutLabel(id: ShortcutId): string | null {
  const keys = shortcuts()[id];
  return keys === null ? null : keymap.label(keys);
}

/** `label（⌘N）` for a tooltip, or the label alone when the shortcut has no key. */
export function withShortcut(label: string, id: ShortcutId): string {
  const keys = shortcutLabel(id);
  return keys === null ? label : `${label}（${keys}）`;
}

/**
 * Binds each handler to its shortcut's key, bound again whenever the keys change and let go while one is being
 * recorded (or while `active` says no). Bound while a component renders, it goes with the component.
 */
export function bindShortcuts(
  handlers: Partial<Record<ShortcutId, () => void>>,
  options?: KeyBindingOptions,
  active?: () => boolean,
): void {
  effect(() => {
    if (recordingShortcut() !== null || (active && !active())) return;
    const keys = shortcuts();
    const map: Record<string, () => void> = {};
    for (const [id, handler] of Object.entries(handlers) as [ShortcutId, () => void][]) {
      const k = keys[id];
      if (k !== null) map[k] = handler;
    }
    if (Object.keys(map).length === 0) return;
    try {
      cleanup(keymap.bind(map, options));
    } catch (error) {
      // Keys are checked before they are kept; one NSH still refuses is left unbound, the rest stay bound.
      console.log("[client] could not bind shortcuts:", error instanceof Error ? error.message : error);
    }
  });
}

/** Asks the composer on screen to take the focus (global summon, ⌘L): a new number each time. */
export const composerFocusRequest = signal(0);

/** Shows the main window in front, its composer focused. */
export function summon(): void {
  windowOpen.set(true);
  // Opened just now, the window is there on the next turn.
  setTimeout(() => {
    Window.get("main")?.focus();
    composerFocusRequest.set(composerFocusRequest() + 1);
  }, 0);
}

/**
 * Whether global summon is heard outside the window: `off` (no key), `pending` (asked), `active`, `taken` (the
 * system refused it: another app holds the key), or `failed` with NSH's error.
 */
export type SummonState = { kind: "off" | "pending" | "active" | "taken" } | { kind: "failed"; error: string };
export const summonState = signal<SummonState>({ kind: "off" });

/** Registers global summon's key with the system, again whenever it changes; given back while one is recorded. */
export function startGlobalShortcut(): void {
  effect(() => {
    const keys = shortcuts().summon;
    if (keys === null || recordingShortcut() !== null) {
      summonState.set({ kind: "off" });
      return;
    }
    let current = true;
    summonState.set({ kind: "pending" });
    GlobalShortcut.register(keys, summon).then(
      (taken) => {
        if (current) summonState.set({ kind: taken ? "active" : "taken" });
      },
      (error: unknown) => {
        if (current) summonState.set({ kind: "failed", error: error instanceof Error ? error.message : String(error) });
      },
    );
    cleanup(() => {
      current = false;
      GlobalShortcut.unregister(keys);
    });
  });
}
