import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { cssEaseInOut, RING_PERIOD_MS, sampleRunningRing } from "./runningRing.ts";

const approx = (actual: number, expected: number, eps = 1e-6) => {
  assert.ok(Math.abs(actual - expected) <= eps, `expected ${actual} ≈ ${expected} (±${eps})`);
};

describe("runningRing", () => {
  test("scales geometry proportionally to the 18x18 SVG viewBox and rejects invalid sizes", () => {
    assert.equal(sampleRunningRing(0, 0, false), null);
    assert.equal(sampleRunningRing(-4, 0, false), null);
    assert.equal(sampleRunningRing(Number.NaN, 0, false), null);

    const frame = sampleRunningRing(14, 0, false)!;
    approx(frame.center, 7);
    approx(frame.radius, 14 * (6.75 / 18));
    approx(frame.lineWidth, 14 * (2 / 18));
  });

  test("cssEaseInOut matches CSS cubic-bezier(0.42, 0, 0.58, 1) endpoints and symmetry", () => {
    assert.equal(cssEaseInOut(0), 0);
    approx(cssEaseInOut(0.5), 0.5);
    assert.equal(cssEaseInOut(1), 1);
    approx(cssEaseInOut(0.25) + cssEaseInOut(0.75), 1);
    assert.ok(cssEaseInOut(0.25) < 0.25, "eases in slower than linear");
    assert.ok(cssEaseInOut(0.75) > 0.75, "eases out faster before slowing");
  });

  test("0%, 50%, and 100% phases match thread-running.svg dash lengths and orbit midpoint", () => {
    const start = sampleRunningRing(18, 0, false)!;
    approx(start.endAngle - start.startAngle, 7 / 6.75);
    approx((start.startAngle + start.endAngle) / 2, 0);

    const mid = sampleRunningRing(18, RING_PERIOD_MS / 2, false)!;
    approx(mid.endAngle - mid.startAngle, 26 / 6.75);
    approx((mid.startAngle + mid.endAngle) / 2, Math.PI);

    const end = sampleRunningRing(18, RING_PERIOD_MS, false)!;
    approx(end.endAngle - end.startAngle, 7 / 6.75);
    approx((end.startAngle + end.endAngle) / 2, 0);

    // Quarter cycle: midpoint at π/2, eased half-way between dash 7 and 26 -> 16.5.
    const quarter = sampleRunningRing(18, RING_PERIOD_MS / 4, false)!;
    approx(quarter.endAngle - quarter.startAngle, 16.5 / 6.75);
    approx((quarter.startAngle + quarter.endAngle) / 2, Math.PI / 2);

    // Negative elapsed time wraps cleanly without NaN or inverted arcs.
    const wrapped = sampleRunningRing(18, -RING_PERIOD_MS / 2, false)!;
    approx(wrapped.startAngle, mid.startAngle);
    approx(wrapped.endAngle, mid.endAngle);
  });

  test("reduced motion draws the exact static SVG arc (dash 21, dashoffset -17, rotated 180deg)", () => {
    const still = sampleRunningRing(18, 420, true)!;
    approx(still.startAngle, 17 / 6.75 + Math.PI);
    approx(still.endAngle, 38 / 6.75 + Math.PI);
    approx(still.endAngle - still.startAngle, 21 / 6.75);
  });
});
