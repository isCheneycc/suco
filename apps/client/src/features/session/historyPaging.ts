// One per mounted message list. The conversation owns the page; this view owns only the
// right to request another one. In particular, an edge callback isn't itself scroll intent.
import { cleanup, computed, effect, signal, untracked, type ListRef } from "nsh";
import type { ConversationRow } from "../../stores/conversation.ts";
import {
  loadOlder,
  hasConversationTrimBaseline,
  readersAtEnd,
  onConversationInvalidated,
  protectVisibleHistory,
  trimConversation,
  type ConversationLoad,
} from "../../stores/conversations.ts";
import {
  historyIsDeep,
  historyNeedsTrim,
  historyStep,
  HISTORY_IDLE_MS,
  HISTORY_TAIL,
  createHistoryBoundary,
  needsEmptyHistoryRecovery,
  visibleHistoryFloor,
  type HistoryDemand,
  type HistoryWindow,
} from "../../stores/historyPaging.ts";
import { getMemoryPressureLevel } from "../../stores/memoryGovernor.ts";

// Content-size notifications can precede the corresponding throttled offset.
export const HISTORY_SCROLL_INTERVAL = 50;

interface HistoryView {
  threadId: string;
  active(): boolean;
  ready(): boolean;
  load(): ConversationLoad | undefined;
  rows(): readonly ConversationRow[];
  list(): ListRef | undefined;
  window(): HistoryWindow;
  navigating(): boolean;
  reading(): boolean;
  canTrim(): boolean;
  settled(): boolean;
  restore(index: number, offset: number): void;
}

export function createHistoryPaging(view: HistoryView) {
  const paused = signal<"limit" | "critical" | null>(null);
  const spacer = signal(0);
  const expanded = signal(false);
  const atEnd = signal(false);
  const firstVisible = signal<{ key: string; index: number } | undefined>(undefined);
  let frame: number | undefined;
  let demand: { kind: HistoryDemand; pages: number } | null = null;
  let lastUp = -Infinity;
  let disposed = false;
  const boundary = createHistoryBoundary();
  const loading = computed(() => {
    const current = view.load();
    return current?.status === "ready" && current.loadingOlder;
  });
  let settle: ReturnType<typeof setTimeout> | undefined;
  let ownership = 0;

  function cancel() {
    ownership++;
    boundary.clear();
    demand = null;
    if (frame !== undefined) cancelAnimationFrame(frame);
    frame = undefined;
  }

  function schedule() {
    if (!demand || untracked(loading) || settle !== undefined || frame !== undefined || disposed) return;
    frame = requestAnimationFrame(() => {
      frame = undefined;
      untracked(advance);
    });
  }

  function advance() {
    const current = view.load();
    const intent = demand;
    if (
      !intent ||
      !view.active() ||
      !view.ready() ||
      view.navigating() ||
      current?.status !== "ready" ||
      !current.state.hasMore ||
      (current.olderError !== null && !(intent.kind === "explicit" && intent.pages === 0))
    ) {
      cancel();
      return;
    }
    if (current.loadingOlder || settle !== undefined) return;
    const window = view.window();
    const pressure =
      getMemoryPressureLevel() === "critical" ? "critical" : historyIsDeep(current.state) ? "deep" : "normal";
    const step = historyStep(intent.kind, intent.pages, { ...window, empty: empty() }, pressure);
    if (step === "wait") return;
    if (step !== "load") {
      paused.set(step === "pause" ? (pressure === "critical" ? "critical" : "limit") : null);
      cancel();
      return;
    }

    paused.set(null);
    intent.pages++;
    void loadOlder(view.threadId);
  }

  function observeBoundary() {
    if (!demand || demand.kind === "opening" || !untracked(loading)) return;
    const window = view.window();
    const rows = view.rows();
    const list = view.list();
    if (!list) return;
    boundary.observe(rows, window, untracked(firstVisible), () => list.measureScrollPosition().catch(() => null));
    if (rows.length && window.content > 0 && window.content < window.viewport && !untracked(spacer)) {
      spacer.set(window.viewport - window.content);
    }
  }

  // Observe the shared request, including a locate taken over by an upward gesture.
  let before: number | null = null;
  effect(() => {
    const inFlight = loading();
    untracked(() => {
      const current = view.load();
      if (inFlight && current?.status === "ready") {
        before = current.state.oldestOrdinal;
        observeBoundary();
        return;
      }
      const previous = before;
      before = null;
      if (previous === null || current?.status !== "ready") return;
      if (current.olderError === null && current.state.oldestOrdinal !== previous) {
        expanded.set(true);
        if (view.active() && view.ready() && demand && !view.navigating()) {
          const version = ownership;
          void boundary.merged(view.rows()).then((anchor) => {
            if (anchor && !disposed && version === ownership && view.active() && view.ready() && !view.navigating()) {
              view.restore(anchor.index, anchor.offset);
            }
          });
        }
      } else {
        boundary.clear();
        spacer.set(0);
      }
      // Wait for the native offset even if this page left the folded height unchanged.
      if (settle !== undefined) clearTimeout(settle);
      settle = setTimeout(() => {
        settle = undefined;
        geometry();
      }, HISTORY_SCROLL_INTERVAL);
    });
  });

  function upward(explicit = false) {
    const now = Date.now();
    const fresh = now - lastUp > 220;
    lastUp = now;
    if (explicit || fresh || demand?.kind === "opening" || (!demand && !untracked(paused))) {
      demand = { kind: explicit ? "explicit" : "up", pages: 0 };
    }
    observeBoundary();
    schedule();
  }

  function geometry() {
    observeBoundary();
    const { top, viewport, content } = view.window();
    if (viewport > 0 && content > 0) {
      // Keep just the already visible empty space. Discard it as the user scrolls it off screen.
      const gap = untracked(spacer);
      if (gap > 0 && !untracked(loading) && settle === undefined)
        spacer.set(Math.min(gap, Math.max(0, top + viewport - content)));
      atEnd.set(content - top - viewport <= 1 && untracked(spacer) === 0);
    }
    schedule();
  }

  function reset() {
    cancel();
    paused.set(null);
    spacer.set(0);
    expanded.set(false);
  }

  effect(() => {
    if (!view.active() || !view.ready()) return;
    // Initial item estimates can exceed a screen even if all actual rows fit.
    const version = ownership;
    const timer = setTimeout(() => {
      if (ownership !== version || demand) return;
      demand = { kind: "opening", pages: 0 };
      schedule();
    }, HISTORY_SCROLL_INTERVAL);
    cleanup(() => {
      clearTimeout(timer);
      cancel();
      spacer.set(0);
      atEnd.set(false);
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
      if (!demand) demand = { kind: "opening", pages: 0 };
      schedule();
    }
  });
  cleanup(
    onConversationInvalidated(({ evicted, trimmed }) => {
      if (trimmed.includes(view.threadId) || evicted.includes(view.threadId)) reset();
    }),
  );
  effect(() => {
    if (!view.active()) return;
    cleanup(
      protectVisibleHistory(view.threadId, atRest, () => {
        const visible = firstVisible();
        if (!visible || !atRest() || !view.settled()) return null;
        return visibleHistoryFloor(view.rows(), visible.key);
      }),
    );
  });
  function atRest() {
    return view.ready() && atEnd() && !view.reading() && view.canTrim() && firstVisible() !== undefined;
  }
  // The native tracker settles without a reactive write. Check it at expiry, not while arming.
  const idle = () =>
    view.active() &&
    atRest() &&
    !loading() &&
    (expanded() || hasConversationTrimBaseline(view.threadId)) &&
    readersAtEnd(view.threadId);
  effect(() => {
    if (!idle()) return;
    const timer = setTimeout(() => {
      if (disposed || !idle() || !view.settled()) return;
      const current = view.load();
      // A failed page still has a retry at its cursor until a successful trim replaces it.
      if (current?.status !== "ready") return;
      if (historyNeedsTrim(current.state)) trimConversation(view.threadId, HISTORY_TAIL);
      else if (hasConversationTrimBaseline(view.threadId)) trimConversation(view.threadId);
    }, HISTORY_IDLE_MS);
    cleanup(() => clearTimeout(timer));
  });
  cleanup(() => {
    disposed = true;
    if (settle !== undefined) clearTimeout(settle);
    cancel();
  });

  return {
    paused,
    spacer,
    adjusting: () => settle !== undefined,
    schedule,
    geometry,
    upward,
    cancel,
    visible(token: { item: ConversationRow; index: number } | undefined) {
      const old = untracked(firstVisible);
      if (token?.item.key === old?.key && token?.index === old?.index) return;
      firstVisible.set(token && { key: token.item.key, index: token.index });
      observeBoundary();
    },
  };
}
