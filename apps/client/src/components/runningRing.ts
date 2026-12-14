// Pure geometry and timing for `DotMatrix`'s running ring (no NSH imports, covered by node:test).
// Mirrors the `thread-running.svg` spec: 18x18 viewBox, r=6.75, stroke=2, 1.6s linear orbit + ease-in-out symmetric
// arc stretch between dash 7 and dash 26, plus the static arc (dash 21, dashoffset -17) under reduced motion.

const TAU = Math.PI * 2;
const VIEWBOX = 18;
const BASE_RADIUS = 6.75;
const BASE_STROKE = 2;

export const RING_PERIOD_MS = 1600;
export const RING_TRACK_ALPHA = 0.2;

const MIN_DASH = 7;
const MAX_DASH = 26;
const STILL_OFFSET = 17;
const STILL_DASH = 21;

export interface RunningRingFrame {
  center: number;
  radius: number;
  lineWidth: number;
  startAngle: number;
  endAngle: number;
}

/** Evaluates CSS `ease-in-out` (`cubic-bezier(0.42, 0, 0.58, 1)`) for progress `x` in `[0, 1]`. */
export function cssEaseInOut(x: number): number {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  // Solve B_x(t) = x via Newton-Raphson; B_x'(t) > 0 everywhere on [0, 1].
  const cx1 = 0.42;
  const cx2 = 0.58;
  let t = x;
  for (let i = 0; i < 6; i++) {
    const u = 1 - t;
    const bx = 3 * u * u * t * cx1 + 3 * u * t * t * cx2 + t * t * t;
    const dbx = 3 * u * u * cx1 + 6 * u * t * (cx2 - cx1) + 3 * t * t * (1 - cx2);
    t = Math.min(1, Math.max(0, t - (bx - x) / dbx));
  }
  return t * t * (3 - 2 * t);
}

/**
 * Computes the ring's canvas geometry and active arc angles at `elapsedMs` (or the static reduced-motion arc when
 * `reducedMotion` is true). Returns `null` for non-positive or non-finite sizes.
 */
export function sampleRunningRing(size: number, elapsedMs: number, reducedMotion: boolean): RunningRingFrame | null {
  if (!Number.isFinite(size) || size <= 0) return null;
  const center = size / 2;
  const radius = size * (BASE_RADIUS / VIEWBOX);
  const lineWidth = size * (BASE_STROKE / VIEWBOX);

  if (reducedMotion) {
    return {
      center,
      radius,
      lineWidth,
      startAngle: STILL_OFFSET / BASE_RADIUS + Math.PI,
      endAngle: (STILL_OFFSET + STILL_DASH) / BASE_RADIUS + Math.PI,
    };
  }

  const safeElapsed = Number.isFinite(elapsedMs) ? elapsedMs : 0;
  const phase = (((safeElapsed % RING_PERIOD_MS) + RING_PERIOD_MS) % RING_PERIOD_MS) / RING_PERIOD_MS;
  // Matches `suco-stretch` (0%->50% ease-in-out stretch, 50%->100% ease-in-out contract) around the rotating midpoint.
  const k = phase <= 0.5 ? cssEaseInOut(phase * 2) : 1 - cssEaseInOut((phase - 0.5) * 2);
  const dash = MIN_DASH + (MAX_DASH - MIN_DASH) * k;
  const span = dash / BASE_RADIUS;
  const arcCenter = phase * TAU;

  return {
    center,
    radius,
    lineWidth,
    startAngle: arcCenter - span / 2,
    endAngle: arcCenter + span / 2,
  };
}
