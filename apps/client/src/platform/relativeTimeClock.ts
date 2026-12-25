import { cleanup, effect, lifecycle, signal, untracked } from "nsh";
import { contentVisible } from "./visibility.ts";

/** Reference-counted 30s relative-time clock: ticks only while at least one visible timestamp is mounted and app is active. */
const RELATIVE_TIME_TICK_MS = 30_000;
const relativeTimeNow = signal(Date.now());
let relativeTimeUsers = 0;
let relativeTimeTimer: ReturnType<typeof setInterval> | null = null;

export function useRelativeTimeNow(): () => number {
  const visible = contentVisible();
  effect(() => {
    if (!visible() || lifecycle() !== "active") return;
    relativeTimeUsers++;
    if (relativeTimeTimer === null) {
      untracked(() => relativeTimeNow.set(Date.now()));
      relativeTimeTimer = setInterval(() => {
        relativeTimeNow.set(Date.now());
      }, RELATIVE_TIME_TICK_MS);
    }
    cleanup(() => {
      relativeTimeUsers--;
      if (relativeTimeUsers === 0 && relativeTimeTimer !== null) {
        clearInterval(relativeTimeTimer);
        relativeTimeTimer = null;
      }
    });
  });
  return relativeTimeNow;
}
