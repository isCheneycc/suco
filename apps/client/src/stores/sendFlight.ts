// Pre-sample once per send, including the exact phase boundaries.
export const SEND_FLIGHT_DURATION_MS = 580;
const xSpan = 0.31;
const yDelay = 0.1;
const yArrivalEnd = 0.74;
const yOvershootMaxPx = 4.2; // Distance-scaled nominal bump; long flights peak ~3.1pt above the target.
const yOvershootRatio = 0.011;
const minScale = 0.77;
const squeezePeak = 0.31;
const bloomEnd = 0.86;
const bloomOvershoot = 0.003;
// Exact maximum of u^2 * (1 - u)^3 occurs at u = 2/5.
const smoothBumpPeak = (2 / 5) ** 2 * (3 / 5) ** 3;

const bezierPoint = (t: number, a: number, b: number) => 3 * t * (1 - t) * ((1 - t) * a + t * b) + t * t * t;

function cubicBezier(x1: number, y1: number, x2: number, y2: number) {
  return (x: number) => {
    if (x <= 0) return 0;
    if (x >= 1) return 1;
    let lo = 0;
    let hi = 1;
    for (let i = 0; i < 18; i++) {
      const t = (lo + hi) / 2;
      if (bezierPoint(t, x1, x2) < x) lo = t;
      else hi = t;
    }
    return bezierPoint((lo + hi) / 2, y1, y2);
  };
}

const xEase = cubicBezier(0.32, 0.48, 0.24, 1);
const yEase = cubicBezier(0.22, 0.78, 0.24, 1);
const squeezeEase = cubicBezier(0.36, 0, 0.64, 1);
const bloomEase = cubicBezier(0.36, 0.12, 0.34, 1);

// Smooth cubic-tailed bell (u^2 * (1 - u)^3, normalized to peak 1) so velocity and acceleration taper to 0 at t = 1.
function smoothOvershoot(t: number) {
  if (t <= 0 || t >= 1) return 0;
  return (t * t * (1 - t) ** 3) / smoothBumpPeak;
}

export interface SendFlightGeometry {
  startW: number;
  startBottom: number;
  endRight: number;
  endBottom: number;
  endW: number;
  endH: number;
}

export function isSendFlightEligible(g: SendFlightGeometry): boolean {
  return (
    Object.values(g).every(Number.isFinite) &&
    g.startW >= g.endW &&
    g.endW > 0 &&
    g.endH > 0 &&
    g.endH <= 240 &&
    g.startBottom >= g.endBottom - 12
  );
}

export function resolveFlightTargetBottom(target: {
  listTop: number;
  listHeight: number;
  topOffset: number | null;
  bubbleTop: number;
  rowTop: number;
  rowHeight: number;
  endH: number;
}): number | null {
  const { listTop, listHeight, topOffset, bubbleTop, rowTop, rowHeight, endH } = target;
  if (topOffset !== null) return listTop + topOffset + (bubbleTop - rowTop) + endH;

  // An unanchored queue row may still be scrolling its status line into view.
  const listBottom = listTop + listHeight;
  const bubbleBottom = bubbleTop + endH;
  const rowBottom = rowTop + rowHeight;
  const rowFitsBottom = rowHeight > listHeight ? bubbleBottom <= listBottom + 1 : rowBottom <= listBottom + 1;
  if (bubbleTop < listTop - 1 || bubbleBottom > listBottom + 1 || !rowFitsBottom) return null;
  return bubbleBottom;
}

export function buildSendFlightCurves(g: SendFlightGeometry, steps = 96) {
  const times = new Set([0, yDelay, xSpan, squeezePeak, 0.34, yArrivalEnd, bloomEnd, 1]);
  for (let i = 1; i < steps; i++) times.add(i / steps);
  const inputRange = [...times].toSorted((a, b) => a - b);
  const curve = (sample: (t: number) => number) => ({ inputRange, outputRange: inputRange.map(sample) });
  const deltaY = g.startBottom - g.endBottom;
  const yOvershoot = deltaY > 0 ? Math.min(yOvershootMaxPx, deltaY * yOvershootRatio) : 0;
  return {
    slideX: curve((t) => (g.startW - g.endW) * xEase(t / xSpan)),
    translateY: curve((t) => {
      if (t === 1) return 0;
      const climb = yEase((t - yDelay) / (yArrivalEnd - yDelay));
      const bounce = smoothOvershoot((t - 0.34) / 0.66);
      return deltaY * (1 - climb) - bounce * yOvershoot;
    }),
    scale: curve((t) => {
      if (t <= squeezePeak) return 1 - (1 - minScale) * squeezeEase(t / squeezePeak);
      const bloom = bloomEase((t - squeezePeak) / (bloomEnd - squeezePeak));
      const bump = smoothOvershoot((t - squeezePeak) / (1 - squeezePeak));
      return minScale + (1 - minScale) * bloom + bump * bloomOvershoot;
    }),
  };
}

interface Intent {
  threadId: string;
  messageId: string;
  generation: number;
}

interface Target {
  topOffset: number | null;
  waiting: boolean;
}

export type FlightState<Origin, Event extends Target, Flight> =
  | (Intent & { phase: "origin"; origin: Origin; expiresAt: number })
  | (Intent & { phase: "measuring"; origin: Origin; target: Event; expiresAt: number })
  | (Intent & { phase: "active"; waiting: boolean; flight: Flight });

// One coordinator per SessionBody. Only the current generation can consume or release its slot.
// Hidden id is derived from phase, so cancellation, replacement and expiry cannot leak a hidden row.
export function createSendFlightCoordinator<Origin, Event extends Target, Flight>(
  changed: (next: FlightState<Origin, Event, Flight> | null) => void,
) {
  type State = FlightState<Origin, Event, Flight>;
  let current: State | null = null;
  let generation = 0;
  function set(next: State | null) {
    current = next;
    changed(next);
  }
  function cancel(gen: number) {
    if (current?.generation === gen) set(null);
  }
  function cancelMessage(threadId: string, messageId: string) {
    if (current?.threadId === threadId && current.messageId === messageId) set(null);
  }
  function expire(now: number) {
    if (current && current.phase !== "active" && now >= current.expiresAt) set(null);
  }
  return {
    beginOrigin(threadId: string, messageId: string, origin: Origin, now: number) {
      set({
        threadId,
        messageId,
        generation: ++generation,
        phase: "origin",
        origin,
        expiresAt: now + 1500,
      });
      return generation;
    },
    armEvent(threadId: string, messageId: string, target: Event, now: number) {
      expire(now);
      if (current?.phase !== "origin" || current.threadId !== threadId || current.messageId !== messageId) return;
      set({ ...current, phase: "measuring", target, expiresAt: now + 450 });
    },
    startActive(gen: number, flight: Flight, now: number) {
      expire(now);
      if (current?.phase !== "measuring" || current.generation !== gen) return;
      const { threadId, messageId, target } = current;
      set({ threadId, messageId, generation: gen, phase: "active", waiting: target.waiting, flight });
    },
    releaseOrigin(gen: number) {
      if (current?.phase === "origin") cancel(gen);
    },
    cancel,
    cancelMessage,
    cancelStartedMessage(threadId: string, messageId: string) {
      if (current?.phase !== "origin") cancelMessage(threadId, messageId);
    },
    cancelThread(threadId: string) {
      if (current?.threadId === threadId) set(null);
    },
    cancelAll() {
      if (current) set(null);
    },
  };
}
