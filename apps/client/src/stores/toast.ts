import { deviceCache } from "./host.ts";
// One toast at a time, at the bottom of the window (Toast with undo).
import { signal } from "nsh";

export interface ToastAction {
  label: string;
  run: () => void;
}

export interface ToastMessage {
  id: number;
  text: string;
  tone: "neutral" | "error";
  action: ToastAction | null;
}

const SHOW_MS = 5000;
const ERROR_SHOW_MS = 8000;
/** How long a dismissed toast takes to go (its exit motion in `ToastHost`) before it is taken away. */
export const TOAST_EXIT_MS = 150;

export const toast = signal<ToastMessage | null>(null);
/** The shown toast is going: it fades out, then `toast` is cleared. */
export const toastLeaving = signal(false);
let nextId = 0;
let timer: ReturnType<typeof setTimeout> | null = null;

/** Shows a toast in place of the current one; returns its id (for `dismissToast`). */
export function showToast(text: string, options: { tone?: "neutral" | "error"; action?: ToastAction } = {}): number {
  const message: ToastMessage = { id: ++nextId, text, tone: options.tone ?? "neutral", action: options.action ?? null };
  toast.set(message);
  toastLeaving.set(false);
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => dismissToast(message.id), message.tone === "error" ? ERROR_SHOW_MS : SHOW_MS);
  return message.id;
}

/** Starts the shown toast's exit (the one of `id`, if given); it is taken away once that has played. Whether this
 * call started it (not when it was going already, or another toast shows). */
export function dismissToast(id?: number): boolean {
  const current = toast();
  if (current === null || toastLeaving() || (id !== undefined && current.id !== id)) return false;
  if (timer) clearTimeout(timer);
  toastLeaving.set(true);
  timer = setTimeout(() => {
    timer = null;
    toastLeaving.set(false);
    toast.set(null);
  }, TOAST_EXIT_MS);
  return true;
}

deviceCache.onClear(() => {
  if (timer) clearTimeout(timer);
  timer = null;
  toast.set(null);
  toastLeaving.set(false);
});
