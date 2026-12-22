import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ORB_CYCLE_MS, ORB_STILL_SECONDS, projectThinkingOrb, thinkingOrbRings } from "./thinkingOrb.ts";

describe("projectThinkingOrb", () => {
  it("returns empty for non-positive or non-finite sizes", () => {
    assert.deepEqual(projectThinkingOrb(0, 0), []);
    assert.deepEqual(projectThinkingOrb(-16, 1), []);
    assert.deepEqual(projectThinkingOrb(Number.NaN, 1), []);
  });

  it("produces deterministic back-to-front dots inside canvas bounds across mark sizes", () => {
    for (const size of [14, 16, 24, 64]) {
      for (const t of [0, ORB_STILL_SECONDS, 3.2, 11.7]) {
        const points = projectThinkingOrb(size, t);
        assert.ok(points.length > 0);
        const traces = points.filter((p) => p.kind === "trace");
        const particles = points.filter((p) => p.kind === "particle");
        assert.ok(traces.length > 0);
        assert.ok(particles.length > 0);

        for (let i = 0; i < points.length; i++) {
          const p = points[i]!;
          assert.ok(p.x - p.radius >= 0 && p.x + p.radius <= size, `x out of bounds at size=${size}`);
          assert.ok(p.y - p.radius >= 0 && p.y + p.radius <= size, `y out of bounds at size=${size}`);
          assert.ok(p.radius > 0 && Number.isFinite(p.radius));
          assert.ok(p.ink >= 0 && p.ink <= 1);
          assert.ok(p.alpha > 0 && p.alpha <= 1);
          if (i > 0) assert.ok(p.z >= points[i - 1]!.z, "points must be sorted far to near");
        }
      }
    }

    assert.deepEqual(projectThinkingOrb(16, ORB_STILL_SECONDS), projectThinkingOrb(16, ORB_STILL_SECONDS));
  });

  it("gives nearer particles larger radii and stronger ink/opacity than farther particles", () => {
    const particles = projectThinkingOrb(24, ORB_STILL_SECONDS).filter((p) => p.kind === "particle");
    const farthest = particles[0]!;
    const nearest = particles[particles.length - 1]!;
    assert.ok(nearest.z > farthest.z);
    assert.ok(nearest.radius > farthest.radius);
    assert.ok(nearest.ink > farthest.ink);
    assert.ok(nearest.alpha >= farthest.alpha);
  });

  it("fills the mark without clipping the outer edge of any orbit or particle", () => {
    const times = [ORB_STILL_SECONDS, Number.MAX_VALUE, ...Array.from({ length: 120 }, (_, i) => i * 0.37)];
    for (const size of [14, 16, 24, 64]) {
      for (const t of times) {
        const points = projectThinkingOrb(size, t);
        const reach = Math.max(...points.map((p) => Math.hypot(p.x - size / 2, p.y - size / 2) + p.radius));
        assert.ok(reach > size * 0.41 && reach < size / 2, `reach=${reach}, size=${size}, t=${t}`);
      }
    }
  });

  it("advances particle positions as time progresses", () => {
    const a = projectThinkingOrb(24, 0.5).filter((p) => p.kind === "particle");
    const b = projectThinkingOrb(24, 1.5).filter((p) => p.kind === "particle");
    assert.equal(a.length, b.length);
    const moved = a.some((p, i) => Math.hypot(p.x - b[i]!.x, p.y - b[i]!.y) > 0.5);
    assert.ok(moved);
  });
});

describe("thinkingOrbRings (native AnimatedValue geometry)", () => {
  it("returns empty for invalid sizes and keeps all orbits and particles within canvas bounds", () => {
    assert.deepEqual(thinkingOrbRings(0), []);
    assert.deepEqual(thinkingOrbRings(-8), []);
    assert.deepEqual(thinkingOrbRings(Number.NaN), []);
    assert.ok(ORB_CYCLE_MS > 0);

    for (const size of [13, 14, 16, 24, 64]) {
      const rings = thinkingOrbRings(size);
      assert.ok(rings.length >= 4);
      for (const ring of rings) {
        assert.ok(ring.radius > 0 && ring.radius + ring.particleRadius < size / 2);
        assert.ok(ring.aspect > 0 && ring.aspect <= 1);
        assert.ok(Number.isInteger(ring.turns) && ring.turns !== 0);
        assert.ok(ring.particleCount >= 2);
        assert.ok(ring.traceAlpha > 0 && ring.traceAlpha <= 1);
        assert.ok(ring.ink >= 0 && ring.ink <= 1);
      }
    }
  });
});
