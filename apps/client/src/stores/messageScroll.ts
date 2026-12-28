// Guards message-list scroll-away state against NSH 0.10.1's stale `(offset, contentSize)` scroll reports.
//
// Upstream NSH 0.10.1 defect:
// When a `<List initialScrollAtEnd>` mounts (or `scrollToEnd` runs while cells re-measure), NSH commits
// `Command::ScrollTo` against `estimatedItemSize` and `MountItem::ScrollBy` after real cell heights are
// measured, updating `core`'s `scroll.content` synchronously. `nsh-platform-macos` reports `Message::Scroll`
// after each item, and `nsh-engine` pairs the earlier `offset` (`applied < issued`) with the newer
// `scroll.content` and dispatches the first event immediately while throttling the settled event behind
// `scrollEventThrottle` (50 ms). Without this guard, `BackToEnd` (`↓`) flashes on session switches whenever
// measured height exceeds estimated height by more than `FAR` (or `FOLLOW_WITHIN` while a turn runs).

/** Within this distance of the end (pt), the list follows the conversation as it grows. */
export const FOLLOW_WITHIN = 24;

/** With nothing at work, the back-to-end button shows only this far up (pt). */
export const FAR = 200;

/** Maximum time after the first scroll report to wait for `initialScrollAtEnd` / `scrollToEnd` to settle. */
export const END_SETTLE_WINDOW_MS = 400;

/** One-throttle-window deferral (ms) to absorb steady-state stale `ScrollBy` reports after content/viewport growth. */
export const STALE_GROWTH_DEFER_MS = 80;

const EPSILON = 1;

export interface ScrollMetrics {
  readonly y: number;
  readonly contentHeight: number;
  readonly viewportHeight: number;
}

export type ScrollDecision =
  | { readonly kind: "ignore" }
  | { readonly kind: "defer"; readonly away: boolean; readonly far: boolean; readonly offsetY: number }
  | { readonly kind: "apply"; readonly away: boolean; readonly far: boolean; readonly offsetY: number };

export interface MessageScrollTracker {
  /** Arms settling mode for `initialScrollAtEnd` or an explicit `scrollToEnd`. */
  expectEnd(): void;
  /** Exits settling mode immediately (e.g. before programmatic `scrollToIndex` / `scrollToOffset`). */
  release(): void;
  /** Marks the start of a user drag (trackpad gesture or scrollbar thumb grab) and exits settling mode. */
  userScrollStart(): void;
  /** Marks the end of a user drag or scroll phase. */
  userScrollEnd(): void;
  /** Resets transient tracking state when the list's pane becomes inactive. */
  deactivate(): void;
  /** Evaluates an incoming `onScroll` sample against the current `away` state and timestamp. */
  onScroll(sample: ScrollMetrics, currentlyAway: boolean, nowMs: number): ScrollDecision;
}

interface TrackerOptions {
  readonly followWithin?: number;
  readonly far?: number;
  readonly settleWindowMs?: number;
}

export function createMessageScrollTracker(options: TrackerOptions = {}): MessageScrollTracker {
  const followWithin = options.followWithin ?? FOLLOW_WITHIN;
  const far = options.far ?? FAR;
  const settleWindowMs = options.settleWindowMs ?? END_SETTLE_WINDOW_MS;

  let settling = false;
  let settleFirstScrollAt: number | null = null;
  let dragging = false;
  let last: { y: number; maxOffset: number; overshot: boolean; deferred: boolean } | null = null;

  return {
    expectEnd() {
      settling = true;
      settleFirstScrollAt = null;
      dragging = false;
      last = null;
    },
    release() {
      settling = false;
      settleFirstScrollAt = null;
      last = null;
    },
    userScrollStart() {
      dragging = true;
      settling = false;
      settleFirstScrollAt = null;
    },
    userScrollEnd() {
      dragging = false;
    },
    deactivate() {
      dragging = false;
      settling = false;
      settleFirstScrollAt = null;
      last = null;
    },
    onScroll(sample, currentlyAway, nowMs) {
      if (
        !Number.isFinite(sample.y) ||
        !Number.isFinite(sample.contentHeight) ||
        !Number.isFinite(sample.viewportHeight) ||
        sample.viewportHeight <= 0
      ) {
        return { kind: "ignore" };
      }

      const rawMax = sample.contentHeight - sample.viewportHeight;
      const fits = rawMax <= EPSILON;
      const maxOffset = Math.max(0, rawMax);
      const distance = rawMax - sample.y;
      const overshot = !fits && distance < -EPSILON;
      const atEnd = fits || (distance <= followWithin && !overshot);
      const prev = last;
      last = { y: sample.y, maxOffset, overshot, deferred: false };

      if (settling) {
        if (atEnd) {
          settling = false;
          settleFirstScrollAt = null;
          return { kind: "apply", away: false, far: false, offsetY: sample.y };
        }
        // A notched mouse wheel or keyboard scroll does not fire `onScrollDragStart`, but moves `y` upward
        // while `maxOffset` stays constant from a valid (non-overshot) previous offset.
        const userScrolledUp =
          prev !== null &&
          !prev.overshot &&
          Math.abs(maxOffset - prev.maxOffset) <= EPSILON &&
          sample.y < prev.y - EPSILON;
        if (settleFirstScrollAt === null) settleFirstScrollAt = nowMs;
        const expired = nowMs - settleFirstScrollAt >= settleWindowMs;
        if (!userScrolledUp && !expired) {
          return { kind: "ignore" };
        }
        settling = false;
        settleFirstScrollAt = null;
        return {
          kind: "apply",
          away: !fits && distance > followWithin,
          far: !fits && distance > far,
          offsetY: sample.y,
        };
      }

      const isAway = !fits && distance > followWithin;
      const isFar = !fits && distance > far;
      if (!currentlyAway && !dragging && isAway && prev !== null) {
        const growth = maxOffset > prev.maxOffset + EPSILON && sample.y >= prev.y - EPSILON;
        // An animated end-follow can span several reports at the same content height.
        // Renew the caller's short timeout only while the list keeps moving toward the end.
        const following = prev.deferred && sample.y > prev.y && maxOffset >= prev.maxOffset - EPSILON;
        if (growth || following) {
          last.deferred = true;
          return { kind: "defer", away: isAway, far: isFar, offsetY: sample.y };
        }
      }
      return { kind: "apply", away: isAway, far: isFar, offsetY: sample.y };
    },
  };
}
