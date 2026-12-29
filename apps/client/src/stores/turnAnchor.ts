// Scheme C ("静锚柔流" / Anchored Breath) turn growth-space state machine & geometry rules.
// Pure TS (zero `nsh` imports) so `node:test` can verify send-vs-anchor coordination, real-geometry
// footer maintenance, Episode collapse space absorption, fast-complete / post-complete overflow handoff
// to NSH native follow, user scroll/keyboard takeover, and safe orphan-footer cleanup.

export type TurnAnchorPhase = "following" | "positioning" | "anchored" | "holding" | "handoff" | "reading";

export interface TurnAnchorState {
  readonly phase: TurnAnchorPhase;
  /** Monotonic generation incremented on every new anchor or reset to reject stale async measurements. */
  readonly generation: number;
  readonly turnId: string | null;
  readonly userMessageId: string | null;
  /** True once Host reported `turn.completed` for `turnId`, kept independent from client positioning/layout settling. */
  readonly turnCompleted: boolean;
  /** Target top offset (pt) from viewport top for the anchored turn's user message row. */
  readonly topOffset: number;
  /** Current dynamic `<List footer>` height (pt) reserved below real content. */
  readonly footerHeight: number;
  /** True when user scrolled away while a short reply still held footer space; cleared once safe. */
  readonly orphanFooterPendingClear: boolean;
}

export const INITIAL_TURN_ANCHOR_STATE: TurnAnchorState = {
  phase: "following",
  generation: 0,
  turnId: null,
  userMessageId: null,
  turnCompleted: false,
  topOffset: 0,
  footerHeight: 0,
  orphanFooterPendingClear: false,
};

/** Fraction of viewport height reserved above the anchored user bubble so prior context stays visible. */
export const ANCHOR_TOP_RATIO = 0.16;
export const ANCHOR_TOP_MIN = 64;
export const ANCHOR_TOP_MAX = 156;
export const ANCHOR_BOTTOM_PAD = 24;
export const ANCHOR_MIN_GROWTH_BUDGET = 200;
/** Minimum natural prior content (as a fraction of viewport height) before anchoring is worth activating. */
export const ANCHOR_PRIOR_CONTENT_RATIO = 0.45;
/** Ignore sub-1.5pt footer adjustments to prevent layout oscillation. */
export const ANCHOR_HYSTERESIS_PT = 1.5;

/** True when the anchor owns scroll intent and `<List maintainVisibleContentPosition>` must be suspended. */
export function anchorOwnsScroll(state: TurnAnchorState): boolean {
  return state.phase === "positioning" || state.phase === "anchored" || state.phase === "holding";
}

/** True when the anchor's active phase represents normal following intent (never show "Back to End" button). */
export function anchorSuppressesAway(state: TurnAnchorState): boolean {
  return (
    state.phase === "positioning" ||
    state.phase === "anchored" ||
    state.phase === "holding" ||
    state.phase === "handoff"
  );
}

export interface StartTurnAnchorInput {
  readonly turnId: string;
  readonly userMessageId: string;
  readonly viewportHeight: number;
  /** Total `<List>` contentHeight reported BEFORE the new turn's rows were measured (may include prior footer). */
  readonly contentHeight: number;
  readonly reduceMotion: boolean;
}

export interface StartTurnAnchorResult {
  readonly state: TurnAnchorState;
  readonly activated: boolean;
}

/**
 * Evaluates whether a newly sent turn should enter anchored growth mode.
 * Short threads with ample existing space stay in normal `following` mode (clearing any stale footer).
 */
export function startTurnAnchor(state: TurnAnchorState, input: StartTurnAnchorInput): StartTurnAnchorResult {
  const nextGen = state.generation + 1;
  if (
    input.reduceMotion ||
    !Number.isFinite(input.viewportHeight) ||
    input.viewportHeight <= ANCHOR_MIN_GROWTH_BUDGET + ANCHOR_TOP_MIN + ANCHOR_BOTTOM_PAD
  ) {
    return {
      state: {
        ...INITIAL_TURN_ANCHOR_STATE,
        generation: nextGen,
      },
      activated: false,
    };
  }

  const naturalContentHeight = Math.max(0, input.contentHeight - state.footerHeight);
  if (naturalContentHeight < input.viewportHeight * ANCHOR_PRIOR_CONTENT_RATIO) {
    return {
      state: {
        ...INITIAL_TURN_ANCHOR_STATE,
        generation: nextGen,
      },
      activated: false,
    };
  }

  const topOffset = Math.max(
    ANCHOR_TOP_MIN,
    Math.min(ANCHOR_TOP_MAX, Math.round(input.viewportHeight * ANCHOR_TOP_RATIO)),
  );
  const growthBudget = Math.max(
    ANCHOR_MIN_GROWTH_BUDGET,
    Math.round(input.viewportHeight - topOffset - ANCHOR_BOTTOM_PAD),
  );

  return {
    state: {
      phase: "positioning",
      generation: nextGen,
      turnId: input.turnId,
      userMessageId: input.userMessageId,
      turnCompleted: false,
      topOffset,
      footerHeight: growthBudget,
      orphanFooterPendingClear: false,
    },
    activated: true,
  };
}

export type SendFollowDecision = "absorb_by_anchor" | "ignore_stale_send" | "jump_to_end";

/**
 * Coordinates Composer's post-RPC `scrollPaneToEnd` with live `turn.requested` anchoring and user reading takeover:
 * - If this send is actively anchored -> `"absorb_by_anchor"` (do not clobber `scrollToIndex`).
 * - If this send was already anchored/seen AND the user subsequently scrolled away (`phase === "reading"`)
 *   or explicitly invalidated the send (`userCancelledSend`) -> `"ignore_stale_send"` (never yank reader back).
 * - Otherwise -> `"jump_to_end"`.
 */
export function resolveSendFollowRequest(
  state: TurnAnchorState,
  options: { readonly messageId?: string; readonly steer?: boolean; readonly userCancelledSend?: boolean },
): SendFollowDecision {
  if (options.userCancelledSend) {
    return "ignore_stale_send";
  }
  if (options.messageId !== undefined && state.userMessageId === options.messageId) {
    if (anchorSuppressesAway(state)) return "absorb_by_anchor";
    if (state.phase === "reading") return "ignore_stale_send";
  }
  if (options.steer && anchorSuppressesAway(state)) {
    return "absorb_by_anchor";
  }
  if (anchorSuppressesAway(state) && (options.messageId === undefined || state.userMessageId === null)) {
    return "absorb_by_anchor";
  }
  return "jump_to_end";
}

/**
 * Marks the one-shot positioning glide complete so real footer geometry measurements can start.
 * Even if Host already reported `turn.completed` during positioning (`turnCompleted === true`),
 * transitions to `anchored` so the next real geometry sample decides cleanly between `holding` and `handoff`.
 */
export function completeAnchorPositioning(state: TurnAnchorState, generation: number): TurnAnchorState {
  if (state.generation !== generation || state.phase !== "positioning") return state;
  return { ...state, phase: "anchored" };
}

export interface FooterGeometrySample {
  readonly generation: number;
  /** Y coordinate of the bottom edge of the `<List>` viewport (page coordinates). */
  readonly viewportBottom: number;
  /** Y coordinate of the top edge of the `<List footer>` probe View (page coordinates). */
  readonly footerTop: number;
  /** Static bottom padding of the list content (already paid once above footer). */
  readonly bottomPadding: number;
  /** Whether the anchored turn is still actively generating content on the Host. */
  readonly turnActive: boolean;
}

export type FooterMeasureDecision =
  | { readonly kind: "noop"; readonly state: TurnAnchorState }
  | { readonly kind: "update_footer"; readonly state: TurnAnchorState }
  | {
      readonly kind: "handoff";
      readonly state: TurnAnchorState;
      /** How far (pt) real content already extended past the viewport bottom when growth space ran out. */
      readonly overshootPx: number;
    };

/**
 * Computes the next footer height strictly from measured real geometry:
 *   F = max(0, viewportBottom - footerTop - bottomPadding)
 * Allows `footerHeight` to both shrink (as prose grows) and expand (when an Episode collapses `-70pt`).
 * Whenever `F <= 0` while the user retains follow intent (`anchored` OR `holding`, including during final
 * 160ms pacer catch-up, finalized Markdown layout, structured block insertion, or failure card expansion),
 * emits explicit `handoff` so `<List>` restores native `maintainVisibleContentPosition` and syncs the bottom.
 */
export function applyFooterGeometry(state: TurnAnchorState, sample: FooterGeometrySample): FooterMeasureDecision {
  if (state.generation !== sample.generation) return { kind: "noop", state };
  if (state.phase !== "anchored" && state.phase !== "holding") return { kind: "noop", state };
  if (
    !Number.isFinite(sample.viewportBottom) ||
    !Number.isFinite(sample.footerTop) ||
    !Number.isFinite(sample.bottomPadding)
  ) {
    return { kind: "noop", state };
  }

  const completed = state.turnCompleted || !sample.turnActive;
  const rawRemaining = sample.viewportBottom - sample.footerTop - sample.bottomPadding;
  if (rawRemaining <= 0) {
    const overshootPx = Math.max(0, Math.round(-rawRemaining));
    return {
      kind: "handoff",
      state: {
        ...state,
        phase: "handoff",
        turnCompleted: completed,
        footerHeight: 0,
        orphanFooterPendingClear: false,
      },
      overshootPx,
    };
  }

  const nextFooter = Math.round(rawRemaining);
  const nextPhase: TurnAnchorPhase = completed ? "holding" : "anchored";
  if (
    nextPhase === state.phase &&
    completed === state.turnCompleted &&
    Math.abs(nextFooter - state.footerHeight) < ANCHOR_HYSTERESIS_PT
  ) {
    return { kind: "noop", state };
  }
  return {
    kind: "update_footer",
    state: {
      ...state,
      phase: nextPhase,
      turnCompleted: completed,
      footerHeight: nextFooter,
    },
  };
}

/**
 * Records that Host completed `turnId` WITHOUT interrupting an in-flight `positioning` animation.
 * The next geometry check after positioning settles transitions cleanly to `holding` (if breathing
 * space remains) or `handoff` (if real content already reached or exceeded the viewport bottom).
 */
export function onAnchoredTurnCompleted(state: TurnAnchorState, turnId: string): TurnAnchorState {
  if (state.turnId !== turnId || state.turnCompleted) return state;
  if (state.phase === "positioning" || state.phase === "anchored") {
    return { ...state, turnCompleted: true };
  }
  return state;
}

/** Completes the explicit overflow handoff once the list has settled back on the real bottom. */
export function completeAnchorHandoff(state: TurnAnchorState, generation: number): TurnAnchorState {
  if (state.generation !== generation || state.phase !== "handoff") return state;
  return { ...state, phase: "following", footerHeight: 0, orphanFooterPendingClear: false };
}

export interface ExternalScrollUpSample {
  readonly prevScrollY: number;
  readonly scrollY: number;
  readonly viewportHeight: number;
  readonly contentHeight: number;
  readonly followWithin: number;
}

/**
 * Detects non-wheel/non-drag upward user scrolling (e.g. macOS keyboard Page Up / Home / Up Arrow)
 * after anchoring has settled into `anchored` or `holding`.
 * Distinguishes true upward navigation (viewport pulls away from the bottom by `> followWithin`)
 * from native macOS bottom clamping when an Episode collapses (where `maxOffset - scrollY <= 2`).
 */
export function detectAnchorExternalScrollUp(state: TurnAnchorState, sample: ExternalScrollUpSample): boolean {
  if (state.phase !== "anchored" && state.phase !== "holding") return false;
  if (
    !Number.isFinite(sample.prevScrollY) ||
    !Number.isFinite(sample.scrollY) ||
    !Number.isFinite(sample.viewportHeight) ||
    !Number.isFinite(sample.contentHeight) ||
    sample.viewportHeight <= 0
  ) {
    return false;
  }
  if (sample.scrollY >= sample.prevScrollY - 4) return false;
  const maxOffset = Math.max(0, sample.contentHeight - sample.viewportHeight);
  return maxOffset - sample.scrollY > sample.followWithin;
}

export interface ScrollTakeoverGeometry {
  readonly scrollTop: number;
  readonly viewportHeight: number;
  readonly contentHeight: number;
}

/**
 * Releases anchor control immediately when the user scrolls up, drags, or keyboard-scrolls.
 * Preserves `userMessageId` so a late Composer RPC echo for the same send is recognized as stale.
 * Only clears `footerHeight` right away if removing it will not clamp/shift the current viewport
 * (`scrollTop + viewportHeight <= naturalContentHeight`); otherwise defers cleanup safely.
 */
export function releaseAnchorOnUserScroll(
  state: TurnAnchorState,
  geometry: ScrollTakeoverGeometry | null,
): TurnAnchorState {
  if (state.phase === "reading" && !state.orphanFooterPendingClear) return state;
  const nextGen = state.generation + 1;
  if (state.footerHeight <= 0) {
    return {
      ...state,
      phase: "reading",
      generation: nextGen,
      footerHeight: 0,
      orphanFooterPendingClear: false,
    };
  }
  if (geometry && canSafelyClearOrphanFooter(state.footerHeight, geometry)) {
    return {
      ...state,
      phase: "reading",
      generation: nextGen,
      footerHeight: 0,
      orphanFooterPendingClear: false,
    };
  }
  return {
    ...state,
    phase: "reading",
    generation: nextGen,
    orphanFooterPendingClear: true,
  };
}

export function canSafelyClearOrphanFooter(footerHeight: number, geometry: ScrollTakeoverGeometry): boolean {
  if (footerHeight <= 0) return true;
  if (
    !Number.isFinite(geometry.scrollTop) ||
    !Number.isFinite(geometry.viewportHeight) ||
    !Number.isFinite(geometry.contentHeight)
  ) {
    return false;
  }
  const naturalContentHeight = Math.max(0, geometry.contentHeight - footerHeight);
  return geometry.scrollTop + geometry.viewportHeight <= naturalContentHeight + 1;
}

/** Attempts to safely reclaim an orphaned footer while the user reads further up. */
export function tryClearOrphanFooter(state: TurnAnchorState, geometry: ScrollTakeoverGeometry): TurnAnchorState {
  if (!state.orphanFooterPendingClear || state.footerHeight <= 0) return state;
  if (!canSafelyClearOrphanFooter(state.footerHeight, geometry)) return state;
  return {
    ...state,
    footerHeight: 0,
    orphanFooterPendingClear: false,
  };
}

/** Explicit user jump-to-end, search/locate jump, or full reset clears anchor & footer immediately. */
export function resetTurnAnchor(
  state: TurnAnchorState,
  nextPhase: "following" | "reading" = "following",
): TurnAnchorState {
  return {
    ...INITIAL_TURN_ANCHOR_STATE,
    phase: nextPhase,
    generation: state.generation + 1,
  };
}

export const SEND_INTENT_TTL_MS = 10_000;

interface SendIntentEntry {
  readonly messageId: string;
  readonly atMs: number;
  eventSeen: boolean;
  cancelled: boolean;
}

export interface SendIntentTracker {
  /** Registers an active interactive send before the RPC resolves. */
  beginSend(threadId: string, messageId: string, nowMs: number): void;
  /**
   * Checks whether `turn.requested` matches an active, uncancelled send intent for `threadId`.
   * Marks `eventSeen = true` WITHOUT deleting the entry so subsequent scroll/find/locate before RPC completion
   * can still cancel the late RPC follow-end echo.
   */
  markEventSeen(threadId: string, messageId: string, nowMs: number): boolean;
  /** Marks every active send intent for `threadId` as cancelled when the user scrolls, drags, searches, or locates. */
  cancelActiveSends(threadId: string): void;
  /**
   * Checks whether a post-RPC `scrollPaneToEnd(..., { reason: "send", messageId })` is still allowed to move the viewport
   * or clear saved reading positions (works even if the user already switched to another thread before RPC returned).
   */
  isRpcFollowAllowed(threadId: string, messageId: string | undefined, nowMs: number): boolean;
  /** Cleans up a send intent once its RPC finishes (success or failure). */
  finishSend(threadId: string, messageId: string): void;
  /** Clears all entries for a deleted thread or full reset. */
  clearThread(threadId: string): void;
}

/**
 * Persistent per-pane send-intent tracker separating "live event arrived" (`eventSeen`) from
 * "RPC still has authority to move the viewport or overwrite reading position" (`!cancelled`).
 */
export function createSendIntentTracker(ttlMs = SEND_INTENT_TTL_MS): SendIntentTracker {
  const byThread = new Map<string, Map<string, SendIntentEntry>>();

  const pruneThread = (threadId: string, nowMs: number) => {
    const map = byThread.get(threadId);
    if (!map) return;
    for (const [id, entry] of map) {
      if (nowMs - entry.atMs > ttlMs) map.delete(id);
    }
    if (map.size === 0) byThread.delete(threadId);
  };

  return {
    beginSend(threadId, messageId, nowMs) {
      if (!threadId || !messageId) return;
      pruneThread(threadId, nowMs);
      let map = byThread.get(threadId);
      if (!map) {
        map = new Map();
        byThread.set(threadId, map);
      }
      map.set(messageId, { messageId, atMs: nowMs, eventSeen: false, cancelled: false });
      if (map.size > 16) {
        const oldest = map.keys().next().value;
        if (oldest !== undefined) map.delete(oldest);
      }
    },

    markEventSeen(threadId, messageId, nowMs) {
      if (!threadId || !messageId) return false;
      pruneThread(threadId, nowMs);
      const entry = byThread.get(threadId)?.get(messageId);
      if (!entry || entry.cancelled) return false;
      entry.eventSeen = true;
      return true;
    },

    cancelActiveSends(threadId) {
      const map = byThread.get(threadId);
      if (!map) return;
      for (const entry of map.values()) {
        entry.cancelled = true;
      }
    },

    isRpcFollowAllowed(threadId, messageId, nowMs) {
      if (!threadId || !messageId) return true;
      pruneThread(threadId, nowMs);
      const entry = byThread.get(threadId)?.get(messageId);
      if (!entry) return true;
      return !entry.cancelled;
    },

    finishSend(threadId, messageId) {
      const map = byThread.get(threadId);
      if (!map) return;
      map.delete(messageId);
      if (map.size === 0) byThread.delete(threadId);
    },

    clearThread(threadId) {
      byThread.delete(threadId);
    },
  };
}
