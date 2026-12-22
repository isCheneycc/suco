// Samples process physical memory footprint via `suco-native` (`Memory.footprint()`, macOS `ri_phys_footprint`)
// and feeds `MemoryGovernor` without enabling NSH's FPS display link or performance HUD.
// Polls immediately on foreground entry (`windowOpen() && lifecycle() === "active"`) and every 5s thereafter;
// pauses cleanly whenever the window closes or leaves foreground.
import { cleanup, effect, lifecycle, signal, untracked } from "nsh";
import { Memory } from "suco-native";
import {
  getMemoryPressureLevel,
  type MemoryPressureLevel,
  registerMemoryPressureListener,
  reportMemoryFootprint,
} from "../stores/memoryGovernor.ts";
import { windowOpen } from "../stores/ui.ts";

const SAMPLE_INTERVAL_MS = 5_000;

/** Reactive view of the current `MemoryGovernor` pressure tier (`"normal" | "high" | "critical"`). */
export const memoryPressure = signal<MemoryPressureLevel>(getMemoryPressureLevel());

registerMemoryPressureListener((level) => {
  memoryPressure.set(level);
});

const appForeground = () => windowOpen() && lifecycle() === "active";

function sampleFootprint(): void {
  try {
    const bytes = Memory.footprint();
    if (typeof bytes === "number" && Number.isFinite(bytes) && bytes > 0) {
      untracked(() => {
        reportMemoryFootprint(bytes);
      });
    }
  } catch (error) {
    console.warn("[memoryMonitor] failed to read process memory footprint:", error);
  }
}

let started = false;

/**
 * Starts periodic foreground sampling of process physical footprint and reports valid readings to `MemoryGovernor`.
 * Safe to call multiple times; never turns failed or unavailable probes into 0 bytes.
 */
export function startMemoryMonitor(): void {
  if (started) return;
  started = true;

  effect(() => {
    if (!appForeground()) return;
    sampleFootprint();
    const timer = setInterval(sampleFootprint, SAMPLE_INTERVAL_MS);
    cleanup(() => clearInterval(timer));
  });
}
