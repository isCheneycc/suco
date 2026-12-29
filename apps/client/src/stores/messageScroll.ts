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

/** Bounded retry count when `expectEnd()` stops short of the bottom before exposing the real away state. */
export const MAX_END_SETTLE_RETRIES = 3;

/** Settle-check timer delay (ms) after `expectEnd()` or an ignored settling scroll report. */
export const END_SETTLE_CHECK_DELAY_MS = 160;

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
  | { readonly kind: "retry_end" }
  | { readonly kind: "defer"; readonly away: boolean; readonly far: boolean; readonly offsetY: number }
  | {
      readonly kind: "apply";
      readonly away: boolean;
      readonly far: boolean;
      readonly offsetY: number;
      readonly endFailed?: boolean;
    };

export type SettleDecision =
  | { readonly kind: "noop" }
  | { readonly kind: "settled_unchanged" }
  | { readonly kind: "retry_end" }
  | {
      readonly kind: "apply";
      readonly away: boolean;
      readonly far: boolean;
      readonly offsetY: number;
      readonly endFailed?: boolean;
    };

export interface MessageScrollTracker {
  /** Arms settling and end-following mode for `initialScrollAtEnd` or an explicit `scrollToEnd`. */
  expectEnd(): void;
  /** Whether the tracker is currently waiting for an `expectEnd()` operation to settle at the end. */
  isSettling(): boolean;
  /** Exits settling and end-following mode immediately (e.g. before programmatic `scrollToIndex` / `scrollToOffset`). */
  release(): void;
  /** Marks the start of a user drag (trackpad gesture or scrollbar thumb grab) and exits settling/following mode. */
  userScrollStart(): void;
  /** Marks the end of a user drag phase (`onScrollDragEnd`). */
  userScrollEnd(): void;
  /** Immediately exits settling and end-following mode on an upward vertical wheel gesture. */
  userWheelUp(): void;
  /** Feeds viewport height from `<List onLayout>` so cold mounts without `onScroll` still have geometry. */
  setViewportHeight(height: number): { readonly shouldArmSettleCheck: boolean };
  /** Clears cached geometry when the underlying `<List>` instance is replaced or unmounted. */
  resetGeometry(): void;
  /** Resets transient tracking state when the list's pane becomes inactive (keeps same-instance geometry). */
  deactivate(): void;
  /** Evaluates an incoming `onScroll` sample against the current `away` state and timestamp. */
  onScroll(sample: ScrollMetrics, currentlyAway: boolean, nowMs: number): ScrollDecision;
  /** Records updated content height from `onContentSizeChange` and tells whether a settle check should be armed. */
  onContentSizeChange(contentHeight: number): { readonly shouldArmSettleCheck: boolean };
  /** Closed-loop evaluation on `onScrollEnd`: clears dragging and reconciles settling or steady-state stop point. */
  onScrollEnd(offsetY: number, nowMs: number): SettleDecision;
  /** Closed-loop evaluation when the settle timer fires after `expectEnd()` with no further settling `onScroll`. */
  onSettleTimeout(nowMs: number): SettleDecision;
}

interface TrackerOptions {
  readonly followWithin?: number;
  readonly far?: number;
  readonly settleWindowMs?: number;
  readonly maxEndSettleRetries?: number;
}

export function createMessageScrollTracker(options: TrackerOptions = {}): MessageScrollTracker {
  const followWithin = options.followWithin ?? FOLLOW_WITHIN;
  const far = options.far ?? FAR;
  const settleWindowMs = options.settleWindowMs ?? END_SETTLE_WINDOW_MS;
  const maxEndSettleRetries = options.maxEndSettleRetries ?? MAX_END_SETTLE_RETRIES;

  let followingEnd = false;
  let settling = false;
  let settleFirstScrollAt: number | null = null;
  let settleRetries = 0;
  let dragging = false;
  let last: { y: number; maxOffset: number; overshot: boolean; deferred: boolean } | null = null;
  let lastSample: ScrollMetrics | null = null;
  let knownContentHeight: number | null = null;
  let knownViewportHeight: number | null = null;

  const evaluateDistance = (y: number, contentHeight: number, viewportHeight: number) => {
    const rawMax = contentHeight - viewportHeight;
    const fits = rawMax <= EPSILON;
    const maxOffset = Math.max(0, rawMax);
    const distance = rawMax - y;
    const overshot = !fits && distance < -EPSILON;
    const away = !fits && distance > followWithin;
    const isFar = !fits && distance > far;
    const atEnd = fits || (distance <= followWithin && !overshot);
    return { rawMax, fits, maxOffset, distance, overshot, away, isFar, atEnd };
  };

  const resolveSettlingStop = (
    offsetY: number,
    contentHeight: number,
    viewportHeight: number,
    nowMs: number,
  ): SettleDecision => {
    const { overshot, isFar, atEnd } = evaluateDistance(offsetY, contentHeight, viewportHeight);
    if (overshot) {
      // Negative distance overshoot during settling: wait for the true clamped/re-measured stop point.
      return { kind: "noop" };
    }
    if (atEnd) {
      settling = false;
      settleFirstScrollAt = null;
      settleRetries = 0;
      return { kind: "apply", away: false, far: false, offsetY };
    }
    if (settleRetries < maxEndSettleRetries) {
      settleRetries += 1;
      settling = true;
      settleFirstScrollAt = nowMs;
      return { kind: "retry_end" };
    }
    followingEnd = false;
    settling = false;
    settleFirstScrollAt = null;
    settleRetries = 0;
    return { kind: "apply", away: true, far: isFar, offsetY, endFailed: true };
  };

  return {
    expectEnd() {
      followingEnd = true;
      settling = true;
      settleFirstScrollAt = null;
      settleRetries = 0;
      dragging = false;
      last = null;
    },
    isSettling() {
      return settling;
    },
    release() {
      followingEnd = false;
      settling = false;
      settleFirstScrollAt = null;
      settleRetries = 0;
      last = null;
    },
    userScrollStart() {
      dragging = true;
      followingEnd = false;
      settling = false;
      settleFirstScrollAt = null;
      settleRetries = 0;
    },
    userScrollEnd() {
      dragging = false;
    },
    userWheelUp() {
      followingEnd = false;
      settling = false;
      settleFirstScrollAt = null;
      settleRetries = 0;
      last = null;
    },
    setViewportHeight(height) {
      if (!Number.isFinite(height) || height <= 0) return { shouldArmSettleCheck: false };
      knownViewportHeight = height;
      if (lastSample !== null) {
        lastSample = { ...lastSample, viewportHeight: height };
      }
      if ((!settling && !followingEnd) || dragging || knownContentHeight === null) {
        return { shouldArmSettleCheck: false };
      }
      const offsetY = lastSample?.y ?? 0;
      const { away } = evaluateDistance(offsetY, knownContentHeight, height);
      return { shouldArmSettleCheck: away };
    },
    resetGeometry() {
      last = null;
      lastSample = null;
      knownContentHeight = null;
      knownViewportHeight = null;
    },
    deactivate() {
      dragging = false;
      followingEnd = false;
      settling = false;
      settleFirstScrollAt = null;
      settleRetries = 0;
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

      lastSample = {
        y: sample.y,
        contentHeight: sample.contentHeight,
        viewportHeight: sample.viewportHeight,
      };
      knownContentHeight = sample.contentHeight;
      knownViewportHeight = sample.viewportHeight;

      const {
        maxOffset,
        overshot,
        away: isAway,
        isFar,
        atEnd,
      } = evaluateDistance(sample.y, sample.contentHeight, sample.viewportHeight);
      const prev = last;
      last = { y: sample.y, maxOffset, overshot, deferred: false };

      if (settling) {
        if (atEnd) {
          settling = false;
          settleFirstScrollAt = null;
          settleRetries = 0;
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
        if (userScrolledUp) {
          followingEnd = false;
          settling = false;
          settleFirstScrollAt = null;
          settleRetries = 0;
          return {
            kind: "apply",
            away: isAway,
            far: isFar,
            offsetY: sample.y,
          };
        }
        if (overshot) {
          settling = false;
          settleFirstScrollAt = null;
          settleRetries = 0;
          return { kind: "apply", away: false, far: false, offsetY: sample.y };
        }
        const expiredDecision = resolveSettlingStop(sample.y, sample.contentHeight, sample.viewportHeight, nowMs);
        if (expiredDecision.kind === "retry_end" || expiredDecision.kind === "apply") {
          return expiredDecision;
        }
        return { kind: "ignore" };
      }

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
      if (isAway) {
        followingEnd = false;
      }
      return { kind: "apply", away: isAway, far: isFar, offsetY: sample.y };
    },
    onContentSizeChange(contentHeight) {
      if (!Number.isFinite(contentHeight) || contentHeight < 0) {
        return { shouldArmSettleCheck: false };
      }
      knownContentHeight = contentHeight;
      if (lastSample !== null) {
        lastSample = { ...lastSample, contentHeight };
      }
      if ((!settling && !followingEnd) || dragging || knownViewportHeight === null || knownViewportHeight <= 0) {
        return { shouldArmSettleCheck: false };
      }
      const offsetY = lastSample?.y ?? 0;
      const { away } = evaluateDistance(offsetY, contentHeight, knownViewportHeight);
      return { shouldArmSettleCheck: away };
    },
    onScrollEnd(offsetY, nowMs) {
      dragging = false;
      if (
        !Number.isFinite(offsetY) ||
        knownContentHeight === null ||
        knownViewportHeight === null ||
        knownViewportHeight <= 0
      ) {
        return { kind: "noop" };
      }
      const contentHeight = knownContentHeight;
      const viewportHeight = knownViewportHeight;
      const { maxOffset, overshot, away, isFar, atEnd } = evaluateDistance(offsetY, contentHeight, viewportHeight);

      if (!settling && last?.deferred === true && Math.abs(offsetY - last.y) <= EPSILON && !atEnd) {
        // Keep the caller's 80 ms stale-growth deferral active when `onScrollEnd` reports the same stale offset.
        return { kind: "noop" };
      }

      const prevY = lastSample?.y ?? null;
      const prevMaxOffset = last?.maxOffset ?? null;
      lastSample = { y: offsetY, contentHeight, viewportHeight };
      last = { y: offsetY, maxOffset, overshot, deferred: false };

      if (settling) {
        return resolveSettlingStop(offsetY, contentHeight, viewportHeight, nowMs);
      }
      if (followingEnd) {
        const scrolledUpAtSameSize =
          prevY !== null &&
          prevMaxOffset !== null &&
          Math.abs(maxOffset - prevMaxOffset) <= EPSILON &&
          offsetY < prevY - EPSILON;
        if (!scrolledUpAtSameSize) {
          return resolveSettlingStop(offsetY, contentHeight, viewportHeight, nowMs);
        }
        followingEnd = false;
      }
      if (away) {
        followingEnd = false;
      }
      return { kind: "apply", away, far: isFar, offsetY };
    },
    onSettleTimeout(nowMs) {
      if ((!settling && !followingEnd) || dragging) {
        return { kind: "noop" };
      }
      if (knownContentHeight === null || knownViewportHeight === null || knownViewportHeight <= 0) {
        if (!settling) return { kind: "noop" };
        settling = false;
        settleFirstScrollAt = null;
        settleRetries = 0;
        return { kind: "settled_unchanged" };
      }
      const offsetY = lastSample?.y ?? 0;
      return resolveSettlingStop(offsetY, knownContentHeight, knownViewportHeight, nowMs);
    },
  };
}
