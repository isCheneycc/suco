// One per mounted message list. The history reader owns the contiguous suffix; this view owns only
// the right to request older pages while browsing. An edge callback isn't itself scroll intent.
import { cleanup, computed, context, effect, signal, untracked, type ListRef, type WheelEvent } from "nsh";
import type { ConversationRow, ConversationState } from "../../stores/conversation.ts";
import { type ConversationLoad, onConversationInvalidated } from "../../stores/conversations.ts";
import {
  createHistoryBoundary,
  createOpeningBudget,
  didHistoryAdvance,
  type HistoryDemand,
  type HistoryPressure,
  type HistoryWindow,
  historyIsDeep,
  historyStep,
  needsEmptyHistoryRecovery,
} from "../../stores/historyPaging.ts";
import type { HistoryReader } from "../../stores/historyReader.ts";
import { getMemoryPressureLevel, registerManagedCache } from "../../stores/memoryGovernor.ts";
import { createPositionReveal } from "./viewportFollow.ts";

// Content-size notifications can precede the corresponding throttled offset.
export const HISTORY_SCROLL_INTERVAL = 50;
const LOADING_HINT_DELAY_MS = 180;

// NSH sends wheel observations to the nearest listener, even when scrolling
// falls through to the outer list. Share the input type, never paging intent.
export const historyWheel = context<(event: WheelEvent) => void>(() => {});

// A cached suffix can outlive its list and can be shared by more than one pane.
// Keep only its counters here. Look them up again after a trim, even in a retained slot.
const openingBudgets = new Map<string, ReturnType<typeof createOpeningBudget>>();
onConversationInvalidated(({ evicted, trimmed }) => {
  for (const id of evicted) openingBudgets.delete(id);
  for (const id of trimmed) openingBudgets.delete(id);
});
registerManagedCache({
  name: "session.historyPaging",
  onReset: () => openingBudgets.clear(),
  onClear: () => openingBudgets.clear(),
});

function openingBudgetFor(threadId: string) {
  let budget = openingBudgets.get(threadId);
  if (!budget) {
    budget = createOpeningBudget();
    openingBudgets.set(threadId, budget);
  }
  return budget;
}

interface HistoryView {
  reader: HistoryReader;
  active(): boolean;
  ready(): boolean;
  away(): boolean;
  finding(): boolean;
  trackQuestions: boolean;
  load(): ConversationLoad | undefined;
  rows(): readonly ConversationRow[];
  list(): ListRef | undefined;
  window(): HistoryWindow;
  navigating(): boolean;
  holdingThumb(): boolean;
  restore(index: number, offset: number): void;
  onFoldMerged?(beforeRows: readonly ConversationRow[], afterRows: readonly ConversationRow[]): void;
}

export interface BrowseOptions {
  /** Explicit retry (e.g. Retry button on error state). */
  readonly explicit?: boolean;
  /** Discrete user input (keyboard key press or fresh drag) that starts a fresh burst immediately. */
  readonly discrete?: boolean;
}

function currentPressure(state: ConversationState): HistoryPressure {
  const level = getMemoryPressureLevel();
  if (level === "critical") return "critical";
  if (level === "high") return "high";
  if (historyIsDeep(state)) return "deep";
  return "normal";
}

export function createHistoryPaging(view: HistoryView) {
  const spacer = signal(0);
  let firstVisible: { index: number; key: string } | undefined;
  let frame: number | undefined;
  const demand = signal<HistoryDemand | null>(null);
  let burstPages = 0;
  let pause: { resumeAt: number | null } | null = null;
  let lastGestureAt = -Infinity;
  let disposed = false;
  const boundary = createHistoryBoundary();
  const loading = computed(() => {
    const current = view.load();
    return current?.status === "ready" && current.loadingOlder;
  });
  // Silent opening prefetch never shows a loading indicator (even past 180ms).
  // Once active upward scrolling or explicit retry owns the wait (and thumb is released), hint at a real wait.
  const showLoading = signal(false);
  effect(() => {
    showLoading.set(false);
    const kind = demand();
    if (!loading() || view.holdingThumb() || (kind !== "up" && kind !== "explicit")) return;
    const timer = setTimeout(() => showLoading.set(true), LOADING_HINT_DELAY_MS);
    cleanup(() => clearTimeout(timer));
  });
  let settle: ReturnType<typeof setTimeout> | undefined;
  let ownership = 0;
  let restoreGen = 0;
  let lastBudget: ReturnType<typeof createOpeningBudget> | undefined;

  function setDemand(kind: HistoryDemand | null) {
    // A new burst of the same kind resets its quota without restarting the loading hint.
    burstPages = 0;
    demand.set(kind);
  }

  // The first page may collapse to a handful of rows. Don't present that
  // provisional top position while opening fills the viewport underneath it.
  // Once filled, further prefetch for upward scrolling never hides the list.
  const opening = createPositionReveal(view.active);
  function beginOpening() {
    const current = untracked(view.load);
    if (current?.status === "ready" && current.state.hasMore && !current.olderError) opening.hold();
    else opening.release();
  }
  function cancel() {
    if (untracked(view.active) || !untracked(view.ready)) opening.release();
    ownership++;
    restoreGen++;
    boundary.clear();
    setDemand(null);
    pause = null;
    if (untracked(loading) && untracked(spacer) > 0) spacer.set(0);
    if (frame !== undefined) cancelAnimationFrame(frame);
    frame = undefined;
  }

  function schedule() {
    if (!untracked(demand) || untracked(loading) || settle !== undefined || frame !== undefined || disposed) return;
    frame = requestAnimationFrame(() => {
      frame = undefined;
      untracked(advance);
    });
  }

  function advance() {
    const current = view.load();
    const intent = untracked(demand);
    if (!intent || !view.active() || !view.ready() || view.navigating() || current?.status !== "ready") {
      cancel();
      return;
    }
    // A deliberate upward drag can fetch now. The reader holds the merge until release
    // so the native scrollbar keeps the same range throughout the drag.
    if ((view.holdingThumb() && intent !== "up") || current.loadingOlder || settle !== undefined) return;
    if (!current.state.hasMore || (current.olderError !== null && !(intent === "explicit" && burstPages === 0))) {
      cancel();
      return;
    }

    const window = view.window();
    if (intent === "opening") {
      lastBudget = openingBudgetFor(current.state.threadId);
      const step = lastBudget.take(
        { ...window, empty: empty() },
        current.state,
        getMemoryPressureLevel(),
        !view.away() && !view.finding(),
        view.trackQuestions ? view.rows() : null,
      );
      if (step === "wait") return;
      if (step === "stop") {
        cancel();
        return;
      }
      if (step === "prefetch") opening.release();
      void view.reader.loadOlder();
      return;
    }

    const pressure = currentPressure(current.state);
    const step = historyStep(intent, burstPages, { ...window, empty: empty() }, pressure);
    if (step === "wait") return;
    if (step !== "load") {
      cancel();
      if (step === "pause" && intent === "up") {
        pause = {
          resumeAt: window.top > 0 && window.viewport > 0 ? Math.max(0, window.top - window.viewport / 2) : null,
        };
      }
      return;
    }

    burstPages++;
    observeBoundary(true);
    void view.reader.loadOlder();
  }

  // Only measure at the point of fetching and while an older page is in flight.
  // A wheel event can be many screens away from the top edge.
  function observeBoundary(fetching = false) {
    const intent = untracked(demand);
    if (!intent || intent === "opening" || (!fetching && !untracked(loading))) return;
    const window = view.window();
    const rows = view.rows();
    const list = view.list();
    if (!list) return;
    boundary.observe(rows, window, firstVisible, () => list.measureScrollPosition().catch(() => null));
    if (rows.length > 0 && window.content > 0 && window.content < window.viewport && !untracked(spacer)) {
      spacer.set(window.viewport - window.content);
    }
  }

  // Observe serial older-page loads, verify backward cursor progress, preserve expanded fold keys,
  // and restore measured anchors only when NSH cannot preserve the top row natively (e.g. a boundary
  // fold merged under a new key, short-page spacer, or oversized diff exceeding NSH's key-diff limit).
  let activeLoad: {
    beforeOldest: number | null;
    beforeRows: readonly ConversationRow[];
  } | null = null;
  effect(() => {
    const isLoading = loading();
    untracked(() => {
      const current = view.load();
      if (isLoading && current?.status === "ready") {
        restoreGen++;
        activeLoad = {
          beforeOldest: current.state.oldestOrdinal,
          beforeRows: view.rows(),
        };
        observeBoundary(true);
        return;
      }
      const previous = activeLoad;
      activeLoad = null;
      if (previous === null) return;
      if (current?.status !== "ready") {
        boundary.clear();
        spacer.set(0);
        return;
      }
      const err = current.olderError;
      const advanced =
        err === null && didHistoryAdvance(previous.beforeOldest, current.state.oldestOrdinal, current.state.hasMore);
      const afterRows = view.rows();
      if (err === null) {
        view.onFoldMerged?.(previous.beforeRows, afterRows);
      }
      if (advanced) {
        if (view.active() && view.ready() && untracked(demand) && !view.navigating()) {
          const version = ownership;
          const gen = restoreGen;
          void boundary.merged(afterRows).then((anchor) => {
            if (
              !anchor ||
              disposed ||
              version !== ownership ||
              gen !== restoreGen ||
              !view.active() ||
              !view.ready() ||
              view.navigating() ||
              untracked(loading)
            ) {
              return;
            }
            const targetKey = afterRows[anchor.index]?.key;
            if (targetKey === undefined || untracked(view.rows)[anchor.index]?.key !== targetKey) {
              return;
            }
            view.restore(anchor.index, anchor.offset);
          });
        } else {
          boundary.clear();
        }
      } else {
        boundary.clear();
        spacer.set(0);
        if (err === null) {
          // Guard against stalled no-op responses looping without making progress.
          cancel();
          pause = { resumeAt: null };
        }
      }
      // Wait for the native offset even if this page left the folded height unchanged.
      if (settle !== undefined) clearTimeout(settle);
      settle = setTimeout(() => {
        settle = undefined;
        geometry();
      }, HISTORY_SCROLL_INTERVAL);
    });
  });

  function browse(options?: BrowseOptions) {
    opening.release();
    restoreGen++;
    const now = Date.now();
    const explicit = options?.explicit === true;
    const fresh = explicit || options?.discrete === true || now - lastGestureAt > 220;
    lastGestureAt = now;
    const intent = untracked(demand);
    if (fresh || intent === "opening" || (!intent && pause === null)) {
      pause = null;
      setDemand(explicit ? "explicit" : "up");
    }
    if (untracked(loading)) observeBoundary();
    schedule();
  }

  function geometry() {
    observeBoundary();
    const { top, viewport, content } = view.window();
    if (viewport > 0 && content > 0) {
      // Momentum can consume a burst of short pages after the last wheel event.
      // Only the native offset advances this threshold, never a resize or a stationary wheel.
      if (pause?.resumeAt != null && top <= pause.resumeAt) {
        pause = null;
        setDemand("up");
      }
      if (content >= viewport) opening.release();
      // Keep just the already visible empty space. Discard it as the user scrolls it off screen.
      const gap = untracked(spacer);
      if (gap > 0 && !untracked(loading) && settle === undefined) {
        spacer.set(Math.min(gap, Math.max(0, top + viewport - content)));
      }
    }
    schedule();
  }

  // Silently fill initial viewport and establish pressure-scaled upward headroom on open.
  effect(() => {
    if (!view.active() || !view.ready()) return;
    // A busy workbench slot can stay mounted through a trim. Its old budget was invalidated.
    const load = untracked(view.load);
    if (
      lastBudget &&
      load?.status === "ready" &&
      openingBudgets.get(load.state.threadId) !== lastBudget &&
      !untracked(view.away) &&
      !untracked(view.navigating)
    ) {
      beginOpening();
    }
    const version = ownership;
    const timer = setTimeout(() => {
      if (ownership !== version || untracked(demand)) return;
      const current = untracked(view.load);
      if (current?.status !== "ready" || !current.state.hasMore) {
        opening.release();
        return;
      }
      setDemand("opening");
      schedule();
    }, HISTORY_SCROLL_INTERVAL);
    cleanup(() => {
      clearTimeout(timer);
      cancel();
      spacer.set(0);
    });
  });

  // Observe the transition, not every empty page. Repeated empty responses share one budget.
  const empty = computed(() => view.rows().length === 0);
  let lastNonempty: number | null = null;
  effect(() => {
    if (!view.active() || !view.ready()) {
      lastNonempty = null;
      return;
    }
    const current = view.load();
    if (current?.status !== "ready") return;
    if (!empty()) {
      lastNonempty = current.state.oldestOrdinal;
      return;
    }
    const previous = lastNonempty;
    lastNonempty = null;
    if (
      current.state.hasMore &&
      current.olderError === null &&
      needsEmptyHistoryRecovery(previous, current.state.oldestOrdinal)
    ) {
      openingBudgetFor(current.state.threadId).recoverEmpty();
      if (!untracked(demand)) setDemand("opening");
      schedule();
    }
  });

  cleanup(() => {
    disposed = true;
    if (settle !== undefined) clearTimeout(settle);
    cancel();
  });

  return {
    filling: opening.pending,
    showLoading,
    beginOpening,
    spacer,
    adjusting: () => settle !== undefined,
    schedule,
    geometry,
    browse,
    cancel,
    visible(first: { index: number; key: string } | undefined) {
      if (!first) {
        firstVisible = undefined;
        return;
      }
      if (first.key !== firstVisible?.key || first.index !== firstVisible?.index) {
        firstVisible = first;
        observeBoundary();
      }
    },
  };
}
