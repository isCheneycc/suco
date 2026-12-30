// One per mounted message list. The history reader owns the window; this view owns only the
// right to request older/newer pages and schedule settled trims. An edge callback isn't itself scroll intent.
import { cleanup, computed, effect, signal, untracked, type ListRef } from "nsh";
import { highestOrdinal, type ConversationRow, type ConversationState } from "../../stores/conversation.ts";
import type { HistoryReader, HistoryViewportRange } from "../../stores/historyReader.ts";
import type { ConversationLoad } from "../../stores/conversations.ts";
import { type FoldExpansionCheck, stateHasNewer, visibleProtectionOrdinalRange } from "../../stores/historyAnchor.ts";
import {
  createHistoryBoundary,
  didHistoryAdvance,
  HISTORY_TRIM_SETTLE_MS,
  type HistoryDemand,
  type HistoryDirection,
  type HistoryPressure,
  type HistoryWindow,
  historyIsDeep,
  historyStep,
  needsEmptyHistoryRecovery,
  needsForcedAnchorRestore,
} from "../../stores/historyPaging.ts";
import { getMemoryPressureLevel } from "../../stores/memoryGovernor.ts";

// Content-size notifications can precede the corresponding throttled offset.
export const HISTORY_SCROLL_INTERVAL = 50;

interface HistoryView {
  reader: HistoryReader;
  active(): boolean;
  ready(): boolean;
  load(): ConversationLoad | undefined;
  rows(): readonly ConversationRow[];
  list(): ListRef | undefined;
  window(): HistoryWindow;
  navigating(): boolean;
  canTrim(): boolean;
  settled(): boolean;
  foldVisibility: FoldExpansionCheck;
  restore(index: number, offset: number): void;
  onFoldMerged?(beforeRows: readonly ConversationRow[], afterRows: readonly ConversationRow[]): void;
  onTrimmed(
    anchorRow: ConversationRow,
    anchorIndex: number,
    anchorOffset: number,
    afterRows: readonly ConversationRow[],
    headTrimmed: boolean,
  ): void;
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
  if (level === "high" || historyIsDeep(state)) return "high";
  return "normal";
}

export function createHistoryPaging(view: HistoryView) {
  const spacer = signal(0);
  const firstVisible = signal<{ key: string; index: number } | undefined>(undefined);
  const lastVisible = signal<{ key: string; index: number } | undefined>(undefined);
  const trimActivity = signal(0);
  let frame: number | undefined;
  let demand: { dir: HistoryDirection; kind: HistoryDemand; pages: number } | null = null;
  let burstCappedDir: HistoryDirection | null = null;
  const lastGestureAt: Record<HistoryDirection, number> = { older: -Infinity, newer: -Infinity };
  let disposed = false;
  let trimming = false;
  let trimInFlight = false;
  const boundary = createHistoryBoundary();
  const loadingDir = computed<HistoryDirection | null>(() => {
    const current = view.load();
    if (current?.status !== "ready") return null;
    if (current.loadingOlder) return "older";
    if (current.loadingNewer === true) return "newer";
    return null;
  });
  const loading = computed(() => loadingDir() !== null);
  let settle: ReturnType<typeof setTimeout> | undefined;
  let ownership = 0;

  function bumpTrimActivity() {
    trimActivity.set(untracked(trimActivity) + 1);
  }

  function cancel() {
    ownership++;
    boundary.clear();
    demand = null;
    if (frame !== undefined) cancelAnimationFrame(frame);
    frame = undefined;
  }

  function schedule() {
    if (!demand || untracked(loading) || settle !== undefined || trimming || frame !== undefined || disposed) return;
    frame = requestAnimationFrame(() => {
      frame = undefined;
      untracked(advance);
    });
  }

  function reliableViewport(dir: HistoryDirection, owner: number): HistoryViewportRange | undefined {
    // Called at merge time. A local search jump or a reverse gesture can take
    // ownership while the RPC is pending, even if the old rows still exist.
    if (disposed || owner !== ownership || !view.active() || !view.ready() || view.navigating()) return undefined;
    const first = untracked(firstVisible);
    const last = untracked(lastVisible);
    const currentRows = untracked(view.rows);
    if (!first || !last || currentRows.length === 0) return undefined;
    if (currentRows[first.index]?.key !== first.key || currentRows[last.index]?.key !== last.key) {
      return undefined;
    }
    const currentLoad = untracked(view.load);
    const hasNewer = currentLoad?.status === "ready" ? stateHasNewer(currentLoad.state) : false;
    return (
      visibleProtectionOrdinalRange(currentRows, first.index, last.index, {
        direction: dir,
        hasNewer,
        ...view.foldVisibility,
      }) ?? undefined
    );
  }

  function advance() {
    const current = view.load();
    const intent = demand;
    if (!intent || !view.active() || !view.ready() || view.navigating() || trimming || current?.status !== "ready") {
      cancel();
      return;
    }
    if (current.loadingOlder || current.loadingNewer === true || settle !== undefined) return;

    if (intent.kind === "opening") {
      if (intent.dir === "older" && !current.state.hasMore) {
        if (stateHasNewer(current.state)) {
          intent.dir = "newer";
        } else {
          cancel();
          return;
        }
      } else if (intent.dir === "newer" && !stateHasNewer(current.state)) {
        cancel();
        return;
      }
    }

    const dir = intent.dir;
    const hasDir = dir === "older" ? current.state.hasMore : stateHasNewer(current.state);
    const dirError = dir === "older" ? current.olderError : (current.newerError ?? null);
    if (!hasDir || (dirError !== null && !(intent.kind === "explicit" && intent.pages === 0))) {
      cancel();
      return;
    }

    const window = view.window();
    const pressure = currentPressure(current.state);
    const step = historyStep(intent.kind, intent.pages, { ...window, empty: empty() }, pressure);
    if (step === "wait") return;
    if (step !== "load") {
      if (step === "pause") burstCappedDir = dir;
      else if (burstCappedDir === dir) burstCappedDir = null;
      cancel();
      return;
    }

    burstCappedDir = null;
    intent.pages++;
    // Capture scroll position before triggering a page load that may simultaneously trim the far edge.
    observeBoundary(dir);
    const owner = ownership;
    const viewport = intent.kind === "opening" ? undefined : () => reliableViewport(dir, owner);
    if (dir === "older") {
      void view.reader.loadOlder(viewport);
    } else {
      void view.reader.loadNewer(viewport);
    }
  }

  function observeBoundary(dir?: HistoryDirection) {
    const activeDir = dir ?? untracked(loadingDir);
    if (!demand || demand.kind === "opening" || activeDir === null) return;
    const window = view.window();
    const rows = view.rows();
    const list = view.list();
    if (!list) return;
    boundary.observe(rows, window, untracked(firstVisible), () => list.measureScrollPosition().catch(() => null));
    if (
      activeDir === "older" &&
      rows.length &&
      window.content > 0 &&
      window.content < window.viewport &&
      !untracked(spacer)
    ) {
      spacer.set(window.viewport - window.content);
    }
  }

  // Observe serial older/newer page loads, verify cursor progress, preserve expanded fold keys,
  // and restore measured anchors when a fold key changed or when far-edge trimming moved the head.
  let activeLoad: {
    dir: HistoryDirection;
    beforeOldest: number | null;
    beforeNewest: number | null;
    beforeRows: readonly ConversationRow[];
  } | null = null;
  effect(() => {
    const dir = loadingDir();
    untracked(() => {
      const current = view.load();
      if (dir !== null && current?.status === "ready") {
        activeLoad = {
          dir,
          beforeOldest: current.state.oldestOrdinal,
          beforeNewest: highestOrdinal(current.state),
          beforeRows: view.rows(),
        };
        observeBoundary(dir);
        return;
      }
      const previous = activeLoad;
      activeLoad = null;
      if (previous === null || current?.status !== "ready") return;
      const err = previous.dir === "older" ? current.olderError : (current.newerError ?? null);
      const stillHasMore = previous.dir === "older" ? current.state.hasMore : stateHasNewer(current.state);
      const afterOldest = current.state.oldestOrdinal;
      const afterNewest = highestOrdinal(current.state);
      const beforeCursor = previous.dir === "older" ? previous.beforeOldest : previous.beforeNewest;
      const afterCursor = previous.dir === "older" ? afterOldest : afterNewest;
      const advanced = err === null && didHistoryAdvance(previous.dir, beforeCursor, afterCursor, stillHasMore);
      const afterRows = view.rows();
      if (err === null) {
        view.onFoldMerged?.(previous.beforeRows, afterRows);
      }
      const forceExact =
        err === null &&
        needsForcedAnchorRestore(
          { oldest: previous.beforeOldest, newest: previous.beforeNewest },
          { oldest: afterOldest, newest: afterNewest },
        );
      if (advanced || forceExact) {
        if (view.active() && view.ready() && (demand || forceExact) && !view.navigating()) {
          const version = ownership;
          void boundary.merged(afterRows, { forceExact }).then((anchor) => {
            if (anchor && !disposed && version === ownership && view.active() && view.ready() && !view.navigating()) {
              view.restore(anchor.index, anchor.offset);
            }
          });
        }
      } else {
        boundary.clear();
        spacer.set(0);
        if (err === null) {
          // Guard against stalled no-op responses looping without making progress.
          burstCappedDir = previous.dir;
          cancel();
        }
      }
      bumpTrimActivity();
      // Wait for the native offset even if this page left the folded height unchanged.
      if (settle !== undefined) clearTimeout(settle);
      settle = setTimeout(() => {
        settle = undefined;
        trimming = false;
        geometry();
      }, HISTORY_SCROLL_INTERVAL);
    });
  });

  function browse(dir: HistoryDirection, options?: BrowseOptions) {
    const now = Date.now();
    const explicit = options?.explicit === true;
    const fresh = explicit || options?.discrete === true || now - lastGestureAt[dir] > 220;
    lastGestureAt[dir] = now;
    if (demand && demand.dir !== dir) cancel();
    if (explicit || fresh || demand?.kind === "opening" || (!demand && burstCappedDir !== dir)) {
      if (explicit || fresh) burstCappedDir = null;
      demand = {
        dir,
        kind: explicit ? "explicit" : dir === "older" ? "up" : "down",
        pages: 0,
      };
    }
    bumpTrimActivity();
    observeBoundary(dir);
    schedule();
  }

  /** Bounded single-page recovery when the user expands a truncated boundary `episode` / `tools` fold. */
  function recoverFold(dir: HistoryDirection) {
    if (!view.active() || !view.ready() || view.navigating() || trimming || untracked(loading)) return;
    cancel();
    burstCappedDir = null;
    demand = { dir, kind: "explicit", pages: 0 };
    observeBoundary(dir);
    schedule();
  }

  function geometry() {
    if (trimming) return;
    observeBoundary();
    const { top, viewport, content } = view.window();
    if (viewport > 0 && content > 0) {
      // Keep just the already visible empty space. Discard it as the user scrolls it off screen.
      const gap = untracked(spacer);
      if (gap > 0 && !untracked(loading) && settle === undefined) {
        spacer.set(Math.min(gap, Math.max(0, top + viewport - content)));
      }
    }
    bumpTrimActivity();
    schedule();
  }

  function reset() {
    cancel();
    burstCappedDir = null;
    spacer.set(0);
  }

  // Fill the initial viewport automatically across all pressure tiers when content is shorter than one screen.
  effect(() => {
    if (!view.active() || !view.ready()) return;
    const version = ownership;
    const timer = setTimeout(() => {
      if (ownership !== version || demand || trimming) return;
      const current = untracked(view.load);
      if (current?.status !== "ready") return;
      const dir: HistoryDirection | null = current.state.hasMore
        ? "older"
        : stateHasNewer(current.state)
          ? "newer"
          : null;
      if (dir === null) return;
      demand = { dir, kind: "opening", pages: 0 };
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
      if (!demand) demand = { dir: "older", kind: "opening", pages: 0 };
      schedule();
    }
  });

  // Settled trim: once the view stops moving and no navigation is active, measure the first visible row,
  // pass the fold-aware visible [firstOrdinal, lastOrdinal] to `reader.trim`, and restore the first row's offset if trimmed.
  const canScheduleTrim = () =>
    view.active() &&
    view.ready() &&
    !loading() &&
    !view.navigating() &&
    view.canTrim() &&
    firstVisible() !== undefined &&
    lastVisible() !== undefined;

  effect(() => {
    trimActivity();
    const currentLoad = view.load();
    if (!canScheduleTrim() || currentLoad?.status !== "ready") return;
    const timer = setTimeout(() => {
      if (disposed || !canScheduleTrim() || trimming || trimInFlight || !view.settled()) return;
      // A wheel event away from the edge waits for a possible follow-up scroll
      // sample. Once settled, this idle demand must no longer pin the whole window.
      if (demand) {
        if (demand.pages !== 0 || (demand.kind !== "up" && demand.kind !== "down")) return;
        cancel();
      }
      const latest = untracked(view.load);
      if (latest?.status !== "ready") return;
      const stateSnapshot = latest.state;
      const first = untracked(firstVisible);
      const last = untracked(lastVisible);
      const list = view.list();
      const beforeRows = untracked(view.rows);
      if (!first || !last || !list || beforeRows.length === 0) return;
      if (beforeRows[first.index]?.key !== first.key || beforeRows[last.index]?.key !== last.key) return;
      const version = ownership;
      trimInFlight = true;
      void list
        .measureScrollPosition()
        .catch(() => null)
        .then((pos) => {
          trimInFlight = false;
          if (
            disposed ||
            version !== ownership ||
            !canScheduleTrim() ||
            demand !== null ||
            trimming ||
            !view.settled()
          ) {
            return;
          }
          const nowLoad = untracked(view.load);
          if (nowLoad?.status !== "ready" || nowLoad.state !== stateSnapshot) return;
          const currentRows = untracked(view.rows);
          const curFirst = untracked(firstVisible);
          const curLast = untracked(lastVisible);
          if (!curFirst || !curLast || currentRows.length === 0) return;

          // Never crop the top without a trustworthy in-row offset. The next
          // scroll sample will retry if the list was relaid out during measurement.
          if (!pos || !Number.isInteger(pos.index) || !Number.isFinite(pos.offset)) return;
          if (curFirst !== first || curLast !== last || beforeRows[pos.index]?.key !== currentRows[pos.index]?.key)
            return;
          const { index: anchorIndex, offset: anchorOffset } = pos;
          const anchorRow = currentRows[anchorIndex];
          if (!anchorRow) return;

          const range = visibleProtectionOrdinalRange(currentRows, curFirst.index, curLast.index, {
            hasNewer: stateHasNewer(stateSnapshot),
            extraIndex: anchorIndex,
            ...view.foldVisibility,
          });
          if (!range) return;
          const beforeOldest = stateSnapshot.oldestOrdinal;
          const changed = view.reader.trim(range.firstOrdinal, range.lastOrdinal);
          if (!changed) return;

          const afterLoad = untracked(view.load);
          const afterOldest = afterLoad?.status === "ready" ? afterLoad.state.oldestOrdinal : null;
          const headTrimmed = beforeOldest !== null && afterOldest !== null && afterOldest > beforeOldest;

          cancel();
          const trimOwner = ownership;
          trimming = true;
          if (settle !== undefined) clearTimeout(settle);
          settle = setTimeout(() => {
            settle = undefined;
            trimming = false;
            schedule();
          }, HISTORY_SCROLL_INTERVAL);

          queueMicrotask(() => {
            if (disposed || ownership !== trimOwner || !untracked(view.active) || !untracked(view.ready)) return;
            view.onTrimmed(anchorRow, anchorIndex, anchorOffset, untracked(view.rows), headTrimmed);
          });
        });
    }, HISTORY_TRIM_SETTLE_MS);
    cleanup(() => clearTimeout(timer));
  });

  cleanup(() => {
    disposed = true;
    if (settle !== undefined) clearTimeout(settle);
    cancel();
  });

  return {
    spacer,
    firstVisible,
    lastVisible,
    adjusting: () => settle !== undefined || trimming,
    schedule,
    geometry,
    browse,
    recoverFold,
    cancel,
    reset,
    visible(tokens: readonly { item: ConversationRow; index: number }[]) {
      if (tokens.length === 0) {
        if (untracked(firstVisible) !== undefined) firstVisible.set(undefined);
        if (untracked(lastVisible) !== undefined) lastVisible.set(undefined);
        return;
      }
      let first = tokens[0]!;
      let last = tokens[0]!;
      for (let i = 1; i < tokens.length; i++) {
        const token = tokens[i]!;
        if (token.index < first.index) first = token;
        if (token.index > last.index) last = token;
      }
      const oldFirst = untracked(firstVisible);
      const oldLast = untracked(lastVisible);
      let changed = false;
      if (first.item.key !== oldFirst?.key || first.index !== oldFirst?.index) {
        firstVisible.set({ key: first.item.key, index: first.index });
        changed = true;
      }
      if (last.item.key !== oldLast?.key || last.index !== oldLast?.index) {
        lastVisible.set({ key: last.item.key, index: last.index });
        changed = true;
      }
      if (changed) {
        bumpTrimActivity();
        observeBoundary();
      }
    },
  };
}
