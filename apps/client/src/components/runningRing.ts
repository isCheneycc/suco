// Pure geometry constants for `DotMatrix`'s running ring (no NSH imports, covered by node:test).
// Mirrors the `thread-running.svg` spec: 18x18 viewBox, r=6.75, stroke=2, 1.6s linear orbit + ease-in-out symmetric
// arc stretch between dash 7 and dash 26, plus the static arc (dash 21, dashoffset -17) under reduced motion.

const VIEWBOX = 18;
const BASE_RADIUS = 6.75;
const BASE_STROKE = 2;

export const RING_PERIOD_MS = 1600;
export const RING_TRACK_ALPHA = 0.2;

const MIN_DASH = 7;
const MAX_DASH = 26;
const STILL_OFFSET = 17;
const STILL_DASH = 21;

export const RING_MIN_HALF_SPAN = MIN_DASH / BASE_RADIUS / 2;
export const RING_DELTA_HALF_SPAN = (MAX_DASH - MIN_DASH) / BASE_RADIUS / 2;
export const RING_STILL_START_ANGLE = STILL_OFFSET / BASE_RADIUS + Math.PI;
export const RING_STILL_END_ANGLE = (STILL_OFFSET + STILL_DASH) / BASE_RADIUS + Math.PI;

export interface RunningRingGeometry {
  center: number;
  radius: number;
  lineWidth: number;
}

/** Computes the ring's canvas geometry scaled to `size`. Returns `null` for non-positive or non-finite sizes. */
export function runningRingGeometry(size: number): RunningRingGeometry | null {
  if (!Number.isFinite(size) || size <= 0) return null;
  return {
    center: size / 2,
    radius: size * (BASE_RADIUS / VIEWBOX),
    lineWidth: size * (BASE_STROKE / VIEWBOX),
  };
}
