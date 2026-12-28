// Unified memory pressure state machine and managed cache registry (DIP).
// Pure TS (no NSH imports) so `node:test` verifies hysteresis, cooldown, lifecycle fan-out, and scaling directly.

export type MemoryPressureLevel = "normal" | "high" | "critical";

export interface ManagedCache {
  readonly name: string;
  estimatedBytes?(): number;
  onThreadDeleted?(threadId: string): void;
  onTabClosed?(ownerId: string, tabId: number): void;
  /** Called on orchestration reset/clear; `liveThreadIds` is provided on full snapshot replacement, omitted on full clear. */
  onReset?(liveThreadIds?: ReadonlySet<string>): void;
  onClear?(): void;
  trim?(level: MemoryPressureLevel): void;
}

export interface MemoryGovernorThresholds {
  readonly highEnterBytes: number;
  readonly highExitBytes: number;
  readonly criticalEnterBytes: number;
  readonly criticalExitBytes: number;
  /** Minimum interval (ms) between non-escalation trims and base of exponential pressure backoff. */
  readonly trimCooldownMs: number;
  /** Upper bound (ms) for exponential backoff across repeated same-tier trims before recovery to normal. */
  readonly trimMaxCooldownMs: number;
  /** Minimum footprint growth (bytes) above the post-trim low-water mark required to resume trimming without escalating. */
  readonly trimGrowthBytes: number;
}

export interface MemoryGovernorCacheSnapshot {
  readonly name: string;
  readonly estimatedBytes: number | null;
}

export interface MemoryGovernorSnapshot {
  readonly level: MemoryPressureLevel;
  readonly lastFootprintBytes: number | null;
  readonly lastUpdatedAt: number | null;
  readonly lastTrimAt: number | null;
  readonly caches: readonly MemoryGovernorCacheSnapshot[];
  readonly totalEstimatedBytes: number;
}

export interface MemoryGovernorOptions {
  readonly thresholds?: Partial<MemoryGovernorThresholds>;
  readonly onError?: (source: string, error: unknown) => void;
}

const MIB = 1024 * 1024;

export const DEFAULT_MEMORY_THRESHOLDS: MemoryGovernorThresholds = {
  highEnterBytes: 220 * MIB,
  highExitBytes: 195 * MIB,
  criticalEnterBytes: 300 * MIB,
  criticalExitBytes: 265 * MIB,
  // 10s = 2x the 5s foreground sampling cadence; exponential backoff caps at 60s (10s -> 20s -> 40s -> 60s).
  trimCooldownMs: 10_000,
  trimMaxCooldownMs: 60_000,
  // 32 MiB sits alongside the 25/35 MiB hysteresis bands, absorbing +/-15 MiB native jitter while catching real growth.
  trimGrowthBytes: 32 * MIB,
};

const LEVEL_RANK: Record<MemoryPressureLevel, number> = {
  normal: 0,
  high: 1,
  critical: 2,
};

/** Idle TTL multiplier for hidden retained UI slots under memory pressure. */
export function slotIdleScaleForPressure(level: MemoryPressureLevel): number {
  switch (level) {
    case "normal":
      return 1;
    case "high":
      return 0.25;
    case "critical":
      return 0;
  }
}

/** Scales a slot pool's base idle timeout according to memory pressure (`Infinity` remains `Infinity`). */
export function effectiveSlotIdleMs(baseIdleMs: number, level: MemoryPressureLevel): number {
  if (!Number.isFinite(baseIdleMs)) return baseIdleMs;
  return Math.max(0, Math.round(baseIdleMs * slotIdleScaleForPressure(level)));
}

/** Budget tightening factor for conversation history cache pruning under memory pressure. */
export function conversationBudgetScaleForPressure(level: MemoryPressureLevel): number {
  switch (level) {
    case "normal":
      return 1;
    case "high":
      return 0.5;
    case "critical":
      return 0.25;
  }
}

function nextPressureLevel(
  current: MemoryPressureLevel,
  bytes: number,
  thresholds: MemoryGovernorThresholds,
): MemoryPressureLevel {
  switch (current) {
    case "normal":
      if (bytes >= thresholds.criticalEnterBytes) return "critical";
      if (bytes >= thresholds.highEnterBytes) return "high";
      return "normal";
    case "high":
      if (bytes >= thresholds.criticalEnterBytes) return "critical";
      if (bytes <= thresholds.highExitBytes) return "normal";
      return "high";
    case "critical":
      if (bytes <= thresholds.highExitBytes) return "normal";
      if (bytes <= thresholds.criticalExitBytes) return "high";
      return "critical";
  }
}

function defaultOnError(source: string, error: unknown): void {
  console.warn(`[memoryGovernor] ${source} failed:`, error);
}

export interface MemoryGovernor {
  registerManagedCache(cache: ManagedCache): () => void;
  registerMemoryPressureListener(listener: (level: MemoryPressureLevel) => void): () => void;
  reportMemoryFootprint(bytes: number, now?: number): MemoryPressureLevel;
  getMemoryPressureLevel(): MemoryPressureLevel;
  notifyThreadDeleted(threadId: string): void;
  notifyTabClosed(ownerId: string, tabId: number): void;
  notifyReset(liveThreadIds?: ReadonlySet<string>): void;
  notifyClear(): void;
  getMemoryGovernorSnapshot(): MemoryGovernorSnapshot;
}

export function createMemoryGovernor(options: MemoryGovernorOptions = {}): MemoryGovernor {
  const thresholds: MemoryGovernorThresholds = {
    ...DEFAULT_MEMORY_THRESHOLDS,
    ...options.thresholds,
  };
  const maxTrimCooldownMs = Math.max(thresholds.trimCooldownMs, thresholds.trimMaxCooldownMs);
  const onError = options.onError ?? defaultOnError;

  const caches = new Set<ManagedCache>();
  const listeners = new Set<(level: MemoryPressureLevel) => void>();
  let level: MemoryPressureLevel = "normal";
  let lastFootprintBytes: number | null = null;
  let lastUpdatedAt: number | null = null;
  let lastTrimAt: number | null = null;
  let trimCooldownAnchorAt: number | null = null;
  let trimBaselineBytes: number | null = null;
  let nextTrimCooldownMs = thresholds.trimCooldownMs;
  let reporting = false;
  let queuedReport: { bytes: number; now: number } | null = null;

  const runSafely = (label: string, fn: () => void) => {
    try {
      fn();
    } catch (error) {
      onError(label, error);
    }
  };

  const triggerTrim = (targetLevel: MemoryPressureLevel, now: number, footprintBytes: number) => {
    lastTrimAt = now;
    trimCooldownAnchorAt = now;
    trimBaselineBytes = footprintBytes;
    for (const cache of Array.from(caches)) {
      if (!cache.trim) continue;
      runSafely(`cache(${cache.name}).trim`, () => cache.trim!(targetLevel));
    }
  };

  return {
    registerManagedCache(cache) {
      caches.add(cache);
      return () => {
        caches.delete(cache);
      };
    },

    registerMemoryPressureListener(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    reportMemoryFootprint(bytes, now = Date.now()) {
      if (!Number.isFinite(bytes) || bytes < 0) return level;
      const timestamp = Number.isFinite(now) ? now : Date.now();
      if (reporting) {
        queuedReport = { bytes, now: timestamp };
        return level;
      }
      reporting = true;
      try {
        let current: { bytes: number; now: number } | null = { bytes, now: timestamp };
        while (current !== null) {
          const sample = current;
          queuedReport = null;
          const previous = level;
          const next = nextPressureLevel(previous, sample.bytes, thresholds);
          lastFootprintBytes = sample.bytes;
          lastUpdatedAt = sample.now;
          level = next;

          if (next !== previous) {
            for (const listener of Array.from(listeners)) {
              runSafely("pressureListener", () => listener(next));
            }
          }

          if (next === "normal") {
            trimBaselineBytes = null;
            nextTrimCooldownMs = thresholds.trimCooldownMs;
          } else if (LEVEL_RANK[next] > LEVEL_RANK[previous]) {
            nextTrimCooldownMs = thresholds.trimCooldownMs;
            triggerTrim(next, sample.now, sample.bytes);
          } else if (trimBaselineBytes === null) {
            // Pressure remained active across `notifyClear()`; establish baseline without trimming empty caches.
            trimBaselineBytes = sample.bytes;
          } else {
            if (sample.bytes < trimBaselineBytes) trimBaselineBytes = sample.bytes;
            if (trimCooldownAnchorAt !== null && sample.now < trimCooldownAnchorAt) {
              trimCooldownAnchorAt = sample.now;
            }
            const cooldownElapsed =
              trimCooldownAnchorAt === null || sample.now - trimCooldownAnchorAt >= nextTrimCooldownMs;
            const growthElapsed = sample.bytes - trimBaselineBytes >= thresholds.trimGrowthBytes;
            if (cooldownElapsed && growthElapsed) {
              nextTrimCooldownMs = Math.min(maxTrimCooldownMs, nextTrimCooldownMs * 2);
              triggerTrim(next, sample.now, sample.bytes);
            }
          }

          current = queuedReport;
        }
      } finally {
        queuedReport = null;
        reporting = false;
      }

      return level;
    },

    getMemoryPressureLevel() {
      return level;
    },

    notifyThreadDeleted(threadId) {
      for (const cache of Array.from(caches)) {
        if (!cache.onThreadDeleted) continue;
        runSafely(`cache(${cache.name}).onThreadDeleted`, () => cache.onThreadDeleted!(threadId));
      }
    },

    notifyTabClosed(ownerId, tabId) {
      for (const cache of Array.from(caches)) {
        if (!cache.onTabClosed) continue;
        runSafely(`cache(${cache.name}).onTabClosed`, () => cache.onTabClosed!(ownerId, tabId));
      }
    },

    notifyReset(liveThreadIds) {
      for (const cache of Array.from(caches)) {
        if (!cache.onReset) continue;
        runSafely(`cache(${cache.name}).onReset`, () => cache.onReset!(liveThreadIds));
      }
    },

    notifyClear() {
      lastTrimAt = null;
      trimCooldownAnchorAt = null;
      trimBaselineBytes = null;
      nextTrimCooldownMs = thresholds.trimCooldownMs;
      for (const cache of Array.from(caches)) {
        if (!cache.onClear) continue;
        runSafely(`cache(${cache.name}).onClear`, () => cache.onClear!());
      }
    },

    getMemoryGovernorSnapshot() {
      const cacheSnapshots: MemoryGovernorCacheSnapshot[] = [];
      let totalEstimatedBytes = 0;
      for (const cache of caches) {
        let estimated: number | null = null;
        if (cache.estimatedBytes) {
          runSafely(`cache(${cache.name}).estimatedBytes`, () => {
            const value = cache.estimatedBytes!();
            if (Number.isFinite(value) && value >= 0) {
              estimated = value;
              totalEstimatedBytes += value;
            }
          });
        }
        cacheSnapshots.push({ name: cache.name, estimatedBytes: estimated });
      }
      return {
        level,
        lastFootprintBytes,
        lastUpdatedAt,
        lastTrimAt,
        caches: cacheSnapshots,
        totalEstimatedBytes,
      };
    },
  };
}

const defaultGovernor = createMemoryGovernor();

export const registerManagedCache = (cache: ManagedCache): (() => void) => defaultGovernor.registerManagedCache(cache);
export const registerMemoryPressureListener = (listener: (level: MemoryPressureLevel) => void): (() => void) =>
  defaultGovernor.registerMemoryPressureListener(listener);
export const reportMemoryFootprint = (bytes: number, now?: number): MemoryPressureLevel =>
  defaultGovernor.reportMemoryFootprint(bytes, now);
export const getMemoryPressureLevel = (): MemoryPressureLevel => defaultGovernor.getMemoryPressureLevel();
export const notifyThreadDeleted = (threadId: string): void => defaultGovernor.notifyThreadDeleted(threadId);
export const notifyTabClosed = (ownerId: string, tabId: number): void =>
  defaultGovernor.notifyTabClosed(ownerId, tabId);
export const notifyReset = (liveThreadIds?: ReadonlySet<string>): void => defaultGovernor.notifyReset(liveThreadIds);
export const notifyClear = (): void => defaultGovernor.notifyClear();
export const getMemoryGovernorSnapshot = (): MemoryGovernorSnapshot => defaultGovernor.getMemoryGovernorSnapshot();
