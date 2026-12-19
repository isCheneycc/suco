import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  RING_DELTA_HALF_SPAN,
  RING_MIN_HALF_SPAN,
  RING_STILL_END_ANGLE,
  RING_STILL_START_ANGLE,
  runningRingGeometry,
} from "./runningRing.ts";

const approx = (actual: number, expected: number, eps = 1e-6) => {
  assert.ok(Math.abs(actual - expected) <= eps, `expected ${actual} ≈ ${expected} (±${eps})`);
};

describe("runningRing", () => {
  test("scales geometry proportionally to the 18x18 SVG viewBox and rejects invalid sizes", () => {
    assert.equal(runningRingGeometry(0), null);
    assert.equal(runningRingGeometry(-4), null);
    assert.equal(runningRingGeometry(Number.NaN), null);

    const frame = runningRingGeometry(14)!;
    approx(frame.center, 7);
    approx(frame.radius, 14 * (6.75 / 18));
    approx(frame.lineWidth, 14 * (2 / 18));
  });

  test("arc constants match thread-running.svg dash lengths and reduced-motion static arc", () => {
    approx(RING_MIN_HALF_SPAN * 2, 7 / 6.75);
    approx((RING_MIN_HALF_SPAN + RING_DELTA_HALF_SPAN) * 2, 26 / 6.75);
    approx(RING_STILL_START_ANGLE, 17 / 6.75 + Math.PI);
    approx(RING_STILL_END_ANGLE, 38 / 6.75 + Math.PI);
    approx(RING_STILL_END_ANGLE - RING_STILL_START_ANGLE, 21 / 6.75);
  });
});
