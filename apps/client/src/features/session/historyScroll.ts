// Bridges native pixel geometry and the reader's bounded windows. Only a thumb gesture
// may seek to another window. Regular scrolling stays entirely on the native list.
import { cleanup, computed, effect, signal, untracked } from "nsh";
import { type ConversationRow, type ConversationState, highestOrdinal } from "../../stores/conversation.ts";
import { conversations } from "../../stores/conversations.ts";
import { stateHasNewer } from "../../stores/historyAnchor.ts";
import { createHistoryScrollNavigation } from "../../stores/historyScrollNavigation.ts";
import type { HistoryWindow } from "../../stores/historyPaging.ts";
import type { HistoryReader } from "../../stores/historyReader.ts";
import {
  type HistoryScrollMetrics,
  historyScrollbarRange,
  historyScrollMetrics,
} from "../../stores/historyScrollbar.ts";
import { HISTORY_SCROLL_INTERVAL } from "./historyPaging.ts";

type Visible = { key: string; index: number } | undefined;
interface ScrollView {
  threadId: string;
  active(): boolean;
  ready(): boolean;
  state(): ConversationState | null;
  reader: HistoryReader;
  rows(): readonly ConversationRow[];
  first(): Visible;
  last(): Visible;
  window(): HistoryWindow;
  begin(): void;
  land(ordinal: number, atStart: boolean): void;
  finish(): void;
  jumpToEnd(): void;
}

export function createHistoryScroll(view: ScrollView) {
  // The shared tail may be evicted while this reader is detached. Keep its last known
  // ordinal, never the tail rows or a new denominator derived from the current page.
  const total = computed<number | null>((previous) => {
    const state = view.state();
    if (!view.active() || !state) return previous ?? null;
    if (!stateHasNewer(state)) return highestOrdinal(state);
    const tail = conversations().get(view.threadId);
    return tail?.status === "ready" ? highestOrdinal(tail.state) : (previous ?? null);
  });
  const enabled = computed<boolean>((previous) => {
    const state = view.state();
    if (!state || !view.active() || !total()) return false;
    // Don't switch scrollbar types when the last page of a medium session fits in memory.
    return previous === true || state.hasMore || stateHasNewer(state);
  });
  const geometryVersion = signal(0);
  const range = computed(() => {
    const first = view.first();
    const last = view.last();
    const state = view.state();
    if (!first || !last || !state) return null;
    const rows = view.rows();
    // Viewability and the new row array can arrive one native frame apart.
    if (rows[first.index]?.key !== first.key || rows[last.index]?.key !== last.key) return null;
    return historyScrollbarRange(rows, first.index, last.index, state);
  });
  const live = computed<HistoryScrollMetrics | null>((previous) => {
    if (!enabled()) return null;
    const state = view.state();
    const totalOrdinal = total();
    const visible = range();
    if (!state || !totalOrdinal || !visible) return previous ?? null;
    geometryVersion();
    return (
      historyScrollMetrics({
        ...visible,
        ...view.window(),
        totalOrdinal,
        hasMore: state.hasMore,
        hasNewer: stateHasNewer(state),
      }) ??
      previous ??
      null
    );
  });

  // Freeze the scale for this gesture and keep the released thumb in place until the
  // requested page lands. A superseding navigation must also cancel the reader's seek.
  const pending = signal<HistoryScrollMetrics | null>(null);
  const navigation = createHistoryScrollNavigation({
    reader: view.reader,
    load: () => untracked(view.reader.load),
    active: () => untracked(view.active),
    ready: () => untracked(view.ready),
    begin: view.begin,
    finish: view.finish,
    land: view.land,
    jumpToEnd: view.jumpToEnd,
    pending: (metrics) => pending.set(metrics),
    interval: HISTORY_SCROLL_INTERVAL,
    nextFrame(run) {
      const frame = requestAnimationFrame(run);
      return () => cancelAnimationFrame(frame);
    },
  });
  cleanup(navigation.cancel);
  effect(() => {
    if (view.ready()) navigation.ready();
  });

  return {
    // Leave native navigation available until the overlay actually has a thumb.
    enabled: () => (pending() ?? live()) !== null,
    metrics: () => (view.active() ? (pending() ?? live()) : null),
    geometry() {
      if (untracked(enabled)) geometryVersion.set(untracked(geometryVersion) + 1);
    },
    start() {
      const metrics = untracked(live);
      const count = untracked(total);
      if (metrics && count) navigation.start(metrics, count);
      else navigation.cancel();
    },
    move: navigation.move,
    release: navigation.release,
    cancelDrag: navigation.cancelDrag,
    cancel: navigation.cancel,
    retry: navigation.retry,
  };
}
