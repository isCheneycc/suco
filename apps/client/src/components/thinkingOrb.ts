// Pure 3D orbital particle-sphere math for `ThinkingOrb` (no NSH imports, covered by node:test).
// Builds a Fibonacci-distributed set of tilted orbital planes across the unit hemisphere, animates satellites along
// each ring with shell-dependent angular velocities, and projects them with weak perspective into the target size.

const TAU = Math.PI * 2;
const GOLDEN_ANGLE = Math.PI * (3 - Math.sqrt(5));
const GOLDEN_RATIO_CONJ = (Math.sqrt(5) - 1) / 2;

const RING_COUNT = 11;
/** Camera distance in unit-sphere radii for weak-perspective depth scaling. */
const CAMERA_DISTANCE = 5.2;
/** Subtle camera elevation and roll so orbits read as 3D interwoven ellipses from frame 1. */
const CAMERA_PITCH = 0.32;
const CAMERA_ROLL = -0.14;
const SIN_PITCH = Math.sin(CAMERA_PITCH);
const COS_PITCH = Math.cos(CAMERA_PITCH);
const SIN_ROLL = Math.sin(CAMERA_ROLL);
const COS_ROLL = Math.cos(CAMERA_ROLL);

/** Static timestamp (seconds) rendered when reduced motion is enabled. */
export const ORB_STILL_SECONDS = 0.85;

/** Seamless full-cycle period (ms) for native `AnimatedValue`-driven orb motion (zero JS ticks). */
export const ORB_CYCLE_MS = 6_000;

export interface NativeOrbRing {
  readonly radius: number;
  readonly aspect: number;
  readonly tilt: number;
  /** Signed integer revolutions per cycle so wrapping `1 -> 0` is seamless. */
  readonly turns: number;
  readonly phaseOffset: number;
  readonly particleCount: number;
  readonly particleRadius: number;
  readonly traceWidth: number;
  readonly traceDash: readonly [number, number];
  readonly traceAlpha: number;
  readonly ink: number;
}

const NATIVE_RING_SPECS = [
  { shellFrac: 0.14, aspect: 0.72, tilt: -0.45, turns: 2, particleCount: 2, ink: 0.84 },
  { shellFrac: 0.34, aspect: 0.42, tilt: 0.62, turns: -2, particleCount: 2, ink: 0.9 },
  { shellFrac: 0.54, aspect: 0.56, tilt: 1.52, turns: 1, particleCount: 3, ink: 0.94 },
  { shellFrac: 0.72, aspect: 0.36, tilt: 2.38, turns: -1, particleCount: 3, ink: 0.98 },
  { shellFrac: 0.88, aspect: 0.64, tilt: 0.12, turns: 1, particleCount: 3, ink: 0.92 },
  { shellFrac: 1.0, aspect: 0.48, tilt: -1.18, turns: -1, particleCount: 2, ink: 0.86 },
] as const;

/**
 * Pure geometry for the native zero-JS-tick `AnimatedValue`-driven `<Canvas>` `ThinkingOrb`.
 * Produces interwoven tilted orbital ellipses and satellite parameters guaranteed to stay within `[0, size]`.
 */
export function thinkingOrbRings(size: number): NativeOrbRing[] {
  if (!Number.isFinite(size) || size <= 0) return [];
  const dotScale = Math.sqrt(size / 16);
  const traceWidth = Math.max(0.32, 0.38 * dotScale);
  const dashDot = Math.max(0.45, 0.5 * dotScale);
  const dashGap = Math.max(1.25, 1.65 * dotScale);

  return NATIVE_RING_SPECS.map((spec, idx) => {
    const radius = (0.24 + 0.18 * spec.shellFrac) * size;
    const particleRadius = Math.max(0.35, Math.min(size * 0.055, (0.4 + 0.2 * (1 - spec.shellFrac)) * dotScale));
    return {
      radius,
      aspect: spec.aspect,
      tilt: spec.tilt,
      turns: spec.turns,
      phaseOffset: idx * GOLDEN_ANGLE + 0.4,
      particleCount: spec.particleCount,
      particleRadius,
      traceWidth,
      traceDash: [dashDot, dashGap] as const,
      traceAlpha: 0.24 + 0.12 * spec.shellFrac,
      ink: spec.ink,
    };
  });
}

interface OrbitRing {
  /** Radius in normalized sphere units [0.44, 0.95]. */
  radius: number;
  /** Orthonormal basis vectors spanning the ring's tilted plane. */
  px: number;
  py: number;
  pz: number;
  qx: number;
  qy: number;
  qz: number;
  /** Number of faint guide dots evenly placed around the ring. */
  traceCount: number;
  /** Number of orbiting particles on this ring. */
  particleCount: number;
  /** Signed angular velocity in radians per second. */
  angularSpeed: number;
  /** Initial angular phase offset in radians. */
  phaseOffset: number;
}

export interface OrbPoint {
  x: number;
  y: number;
  z: number;
  radius: number;
  /** Contrast intensity in [0, 1] (1 = strongest foreground ink). */
  ink: number;
  /** Opacity in [0, 1]. */
  alpha: number;
  kind: "trace" | "particle";
}

function buildRings(): readonly OrbitRing[] {
  const rings: OrbitRing[] = [];
  for (let i = 0; i < RING_COUNT; i++) {
    // Exact Fibonacci sampling over the upper hemisphere: uniform solid-angle coverage of orbital plane normals
    // from gentle near-equatorial rings through steep diagonal planes, with zero clumping or hollow core.
    const inclination = Math.acos(1 - (i + 0.5) / RING_COUNT);
    const ascendingNode = i * GOLDEN_ANGLE;

    // Low-discrepancy shell radius in [0.44, 0.95] so inner and outer rings interleave evenly.
    const shellFrac = ((i + 1) * GOLDEN_RATIO_CONJ) % 1;
    const radius = 0.44 + 0.51 * shellFrac;

    const cosO = Math.cos(ascendingNode);
    const sinO = Math.sin(ascendingNode);
    const cosI = Math.cos(inclination);
    const sinI = Math.sin(inclination);

    // Local ring plane basis: p along the line of nodes, q tilted by inclination.
    const px = cosO;
    const py = 0;
    const pz = -sinO;
    const qx = sinO * cosI;
    const qy = sinI;
    const qz = cosO * cosI;

    const traceCount = Math.round(28 + 14 * shellFrac);
    const particleCount = shellFrac < 0.35 ? 2 : shellFrac < 0.75 ? 3 : 4;
    const direction = i % 2 === 0 ? 1 : -1;
    // Inner orbits turn slightly faster than outer ones.
    const angularSpeed = direction * (0.72 + 0.56 * (1 - shellFrac));
    const phaseOffset = i * GOLDEN_ANGLE + 0.6;

    rings.push({
      radius,
      px,
      py,
      pz,
      qx,
      qy,
      qz,
      traceCount,
      particleCount,
      angularSpeed,
      phaseOffset,
    });
  }
  return rings;
}

const ORBIT_RINGS = buildRings();

/**
 * Projects all ring guide dots and orbiting particles into a `size × size` square canvas at `elapsedSeconds`,
 * ordered back-to-front by camera depth so nearer dots paint over farther ones.
 */
export function projectThinkingOrb(size: number, elapsedSeconds: number): OrbPoint[] {
  if (!Number.isFinite(size) || size <= 0) return [];
  const t = Number.isFinite(elapsedSeconds) ? elapsedSeconds : 0;

  const center = size / 2;
  // Maximum projected distance at ring radius r is r / sqrt(1 - (r / cameraDistance)^2).
  // For r <= 0.95 this puts centers within 0.435 * size, plus at most 0.049 * size for dots at 14pt and up.
  const sphereScale = size * 0.45;
  // Sublinear optical compensation: crisp fine dots at 14–16pt while staying airy at 24–64pt.
  const dotScale = Math.sqrt(size / 16);

  const yaw = t * 0.24;
  const sinYaw = Math.sin(yaw);
  const cosYaw = Math.cos(yaw);

  const points: OrbPoint[] = [];

  const projectPoint = (wx: number, wy: number, wz: number) => {
    // 1) Spin the whole sphere slowly around Y.
    const rx = wx * cosYaw + wz * sinYaw;
    const rz = -wx * sinYaw + wz * cosYaw;
    // 2) Apply fixed camera pitch (around X) and slight roll (around Z).
    const py = wy * COS_PITCH - rz * SIN_PITCH;
    const pz = wy * SIN_PITCH + rz * COS_PITCH;
    const cx = rx * COS_ROLL - py * SIN_ROLL;
    const cy = rx * SIN_ROLL + py * COS_ROLL;
    // 3) Weak perspective projection into [0, size].
    const perspective = CAMERA_DISTANCE / (CAMERA_DISTANCE - pz);
    const x = center + cx * sphereScale * perspective;
    const y = center - cy * sphereScale * perspective;
    return { x, y, z: pz, perspective };
  };

  for (const ring of ORBIT_RINGS) {
    const r = ring.radius;

    // Guide dots forming the faint orbital track.
    for (let k = 0; k < ring.traceCount; k++) {
      const angle = (k / ring.traceCount) * TAU;
      const ca = Math.cos(angle) * r;
      const sa = Math.sin(angle) * r;
      const p = projectPoint(ring.px * ca + ring.qx * sa, ring.py * ca + ring.qy * sa, ring.pz * ca + ring.qz * sa);
      const depth = Math.min(1, Math.max(0, (p.z / r + 1) / 2));
      points.push({
        x: p.x,
        y: p.y,
        z: p.z,
        radius: Math.max(0.15, 0.18 * dotScale * p.perspective),
        ink: 0.38 + 0.14 * depth,
        alpha: 0.22 + 0.36 * depth,
        kind: "trace",
      });
    }

    // Orbiting particles traveling along the ring.
    const period = TAU / Math.abs(ring.angularSpeed);
    const headAngle = ring.phaseOffset + (t % period) * ring.angularSpeed;
    for (let m = 0; m < ring.particleCount; m++) {
      const angle = headAngle + (m / ring.particleCount) * TAU;
      const ca = Math.cos(angle) * r;
      const sa = Math.sin(angle) * r;
      const p = projectPoint(ring.px * ca + ring.qx * sa, ring.py * ca + ring.qy * sa, ring.pz * ca + ring.qz * sa);
      const depth = Math.min(1, Math.max(0, (p.z / r + 1) / 2));
      points.push({
        x: p.x,
        y: p.y,
        z: p.z,
        radius: Math.max(0.22, (0.23 + 0.36 * depth) * dotScale * p.perspective),
        ink: 0.76 + 0.24 * depth,
        alpha: 0.8 + 0.2 * depth,
        kind: "particle",
      });
    }
  }

  return points.toSorted((a, b) => a.z - b.z);
}
