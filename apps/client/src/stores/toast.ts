import { deviceCache } from "./host.ts";
// One toast at a time, at the bottom of the window (Toast with undo).
import { signal, untracked } from "nsh";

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
/** Minimum remaining visibility after the pointer leaves a hovered toast so it never vanishes abruptly. */
const RESUME_MIN_MS = 1500;
/** How long a dismissed toast takes to go (its exit motion in `ToastHost`) before it is taken away. */
export const TOAST_EXIT_MS = 150;

export const toast = signal<ToastMessage | null>(null);
/** The shown toast is going: it fades out, then `toast` is cleared. */
export const toastLeaving = signal(false);
let nextId = 0;
let timer: ReturnType<typeof setTimeout> | null = null;
let pausedId: number | null = null;
let remainingMs = 0;
let startedAt = 0;

/** Shows a toast in place of the current one; returns its id (for `dismissToast`). */
export function showToast(
  text: string,
  options: { tone?: "neutral" | "error"; action?: ToastAction; durationMs?: number } = {},
): number {
  const message: ToastMessage = { id: ++nextId, text, tone: options.tone ?? "neutral", action: options.action ?? null };
  const duration = options.durationMs ?? (message.tone === "error" ? ERROR_SHOW_MS : SHOW_MS);
  toast.set(message);
  toastLeaving.set(false);
  pausedId = null;
  remainingMs = duration;
  startedAt = Date.now();
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => dismissToast(message.id), duration);
  return message.id;
}

/** Pauses auto-dismiss while the pointer hovers over the toast (e.g. while deciding to press Undo). */
export function pauseToast(id: number): void {
  const current = untracked(toast);
  if (current === null || current.id !== id || untracked(toastLeaving) || pausedId === id) return;
  pausedId = id;
  if (timer) {
    clearTimeout(timer);
    timer = null;
    remainingMs = Math.max(RESUME_MIN_MS, remainingMs - (Date.now() - startedAt));
  }
}

/** Resumes auto-dismiss after the pointer leaves the toast. */
export function resumeToast(id: number): void {
  if (pausedId !== id) return;
  pausedId = null;
  const current = untracked(toast);
  if (current === null || current.id !== id || untracked(toastLeaving)) return;
  const delay = Math.max(RESUME_MIN_MS, remainingMs);
  startedAt = Date.now();
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => dismissToast(id), delay);
}

/** Starts the shown toast's exit (the one of `id`, if given); it is taken away once that has played. Whether this
 * call started it (not when it was going already, or another toast shows). */
export function dismissToast(id?: number): boolean {
  const current = untracked(toast);
  if (current === null || untracked(toastLeaving) || (id !== undefined && current.id !== id)) return false;
  pausedId = null;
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
  pausedId = null;
  if (timer) clearTimeout(timer);
  timer = null;
  toast.set(null);
  toastLeaving.set(false);
});
