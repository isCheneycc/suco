// Main-pane TurnMinimap viewport state and reading-baseline tracker: shares the 12% viewport
// anchor ratio with click-to-jump, reuses MessageList's historyWindow, and measures only
// visible user rows after the first visible row's turn.
import { type Accessor, effect, signal, untracked, type ListRef, type ViewRef } from "nsh";
import type { HistoryWindow } from "../../stores/historyPaging.ts";
import { MINIMAP_ANCHOR_RATIO, minimapCurrentTurnIndex, type TurnMinimapItem } from "../../stores/turnMinimap.ts";

const AT_BOTTOM_EPSILON_PT = 4;
const BASELINE_EPSILON_PT = 1;

export function createMinimapViewport(source: {
  readonly list: () => ListRef | undefined;
  readonly scrollWindow: () => HistoryWindow;
}) {
  const size = signal({ width: 0, height: 0 }, { equals: (a, b) => a.width === b.width && a.height === b.height });
  const visibleRange = signal<{ readonly first: number; readonly last: number } | null>(null, {
    equals: (a, b) => a === b || (a !== null && b !== null && a.first === b.first && a.last === b.last),
  });
  const version = signal(0, { equals: false });
  const refs = new Map<string, ViewRef>();
  const invalidate = () => version.set(0);

  return {
    size: size as Accessor<{ readonly width: number; readonly height: number }>,
    visibleRange: visibleRange as Accessor<{ readonly first: number; readonly last: number } | null>,
    version: version as Accessor<number>,
    list: source.list,
    scrollWindow: source.scrollWindow,
    rowRef: (rowKey: string) => refs.get(rowKey),
    setSize: (width: number, height: number) => size.set({ width, height }),
    setVisibleRange: visibleRange.set,
    invalidate,
    register(rowKey: string, node: ViewRef) {
      if (refs.get(rowKey) === node) return;
      refs.set(rowKey, node);
      invalidate();
    },
    unregister(rowKey: string, node: ViewRef) {
      if (refs.get(rowKey) !== node) return;
      refs.delete(rowKey);
      invalidate();
    },
  };
}

export type MinimapViewport = Pick<
  ReturnType<typeof createMinimapViewport>,
  "size" | "visibleRange" | "version" | "list" | "scrollWindow" | "rowRef"
>;
export type MinimapRowRegistrar = Pick<ReturnType<typeof createMinimapViewport>, "register" | "unregister">;

interface MeasuredRect {
  readonly bounds: { readonly size: { readonly height: number } };
  readonly pagePosition: { readonly y: number };
}

interface MeasureTarget {
  readonly turnIndex: number;
  readonly rowKey: string;
  readonly node: ViewRef;
}

function isAtBottom(window: HistoryWindow): boolean {
  return (
    Number.isFinite(window.viewport) &&
    Number.isFinite(window.content) &&
    Number.isFinite(window.top) &&
    window.viewport > 0 &&
    window.content > 0 &&
    window.content - window.viewport - window.top <= AT_BOTTOM_EPSILON_PT
  );
}

function measureNode(node: ViewRef) {
  return node.measure().catch(() => null);
}

function resolveBaselineTurn(
  baseTurn: number,
  targets: readonly MeasureTarget[],
  listRect: MeasuredRect | null,
  rowRects: readonly (MeasuredRect | null)[],
): number | null {
  if (
    !listRect ||
    !Number.isFinite(listRect.pagePosition.y) ||
    !Number.isFinite(listRect.bounds.size.height) ||
    listRect.bounds.size.height <= 0
  ) {
    return null;
  }
  const baselineY = listRect.pagePosition.y + listRect.bounds.size.height * MINIMAP_ANCHOR_RATIO + BASELINE_EPSILON_PT;
  let resolved = baseTurn;
  for (let i = 0; i < targets.length; i++) {
    const rect = rowRects[i];
    if (!rect || !Number.isFinite(rect.pagePosition.y)) return null;
    if (rect.pagePosition.y <= baselineY) resolved = targets[i]!.turnIndex;
  }
  return resolved;
}

export function createMinimapReadingTracker(options: {
  readonly enabled: () => boolean;
  readonly turns: () => readonly TurnMinimapItem[];
  readonly turnCount: () => number;
  readonly viewport: MinimapViewport;
}): () => number | null {
  const { viewport } = options;
  const currentTurnIndex = signal<number | null>(null);

  let state: "idle" | "pending" | "dirty" = "idle";
  let rafId: number | null = null;
  let gen = 0;

  const cancel = () => {
    gen++;
    state = "idle";
    if (rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
  };

  const schedule = () => {
    if (!untracked(options.enabled)) return;
    if (state !== "idle") {
      state = "dirty";
      return;
    }
    if (rafId !== null) return;
    rafId = requestAnimationFrame(() => {
      rafId = null;
      sync();
    });
  };

  const applyMeasurement = (
    list: ListRef,
    allTurns: readonly TurnMinimapItem[],
    range: { readonly first: number; readonly last: number },
    baseTurn: number,
    targets: readonly MeasureTarget[],
    listRect: MeasuredRect | null,
    rowRects: readonly (MeasuredRect | null)[],
  ) => {
    const currentTurns = untracked(options.turns);
    if (currentTurns.length === 0) {
      currentTurnIndex.set(null);
      return;
    }
    if (viewport.list() !== list) {
      if (viewport.list()) schedule();
      return;
    }
    if (isAtBottom(untracked(viewport.scrollWindow))) {
      currentTurnIndex.set(currentTurns.length - 1);
      return;
    }

    const sameTurns = currentTurns === allTurns;
    if (
      (!sameTurns && currentTurns[baseTurn]?.rowKey !== allTurns[baseTurn]!.rowKey) ||
      targets.some(
        (t) => (!sameTurns && currentTurns[t.turnIndex]?.rowKey !== t.rowKey) || viewport.rowRef(t.rowKey) !== t.node,
      )
    ) {
      schedule();
      return;
    }

    const resolved = resolveBaselineTurn(baseTurn, targets, listRect, rowRects);
    if (resolved === null) return;

    const currentRange = untracked(viewport.visibleRange);
    if (currentRange === null) {
      currentTurnIndex.set(null);
      return;
    }
    if (currentRange !== range || !sameTurns) {
      const currentBase = minimapCurrentTurnIndex(currentTurns, currentRange.first);
      if (
        currentBase === null ||
        resolved < currentBase ||
        (resolved > currentBase && currentTurns[resolved]!.rowIndex > currentRange.last)
      ) {
        schedule();
        return;
      }
    }

    currentTurnIndex.set(resolved);
  };

  const sync = () => {
    if (!untracked(options.enabled)) return;
    const allTurns = untracked(options.turns);
    if (allTurns.length === 0) {
      currentTurnIndex.set(null);
      return;
    }
    if (isAtBottom(untracked(viewport.scrollWindow))) {
      currentTurnIndex.set(allTurns.length - 1);
      return;
    }

    const range = untracked(viewport.visibleRange);
    const baseTurn = minimapCurrentTurnIndex(allTurns, range?.first ?? null);
    if (range === null || baseTurn === null) {
      currentTurnIndex.set(null);
      return;
    }

    const list = viewport.list();
    if (!list) {
      currentTurnIndex.set(baseTurn);
      return;
    }

    const targets: MeasureTarget[] = [];
    for (let i = baseTurn + 1; i < allTurns.length && allTurns[i]!.rowIndex <= range.last; i++) {
      const rowKey = allTurns[i]!.rowKey;
      const node = viewport.rowRef(rowKey);
      if (node) targets.push({ turnIndex: i, rowKey, node });
    }
    if (targets.length === 0) {
      currentTurnIndex.set(baseTurn);
      return;
    }

    const pending = Promise.all([measureNode(list), ...targets.map((target) => measureNode(target.node))]);
    const mine = ++gen;
    state = "pending";

    void pending.then(([listRect, ...rowRects]) => {
      if (mine !== gen) return;
      const wasDirty = state === "dirty";
      state = "idle";
      if (!untracked(options.enabled)) return;
      if (wasDirty) schedule();
      applyMeasurement(list, allTurns, range, baseTurn, targets, listRect ?? null, rowRects);
    });
  };

  effect(() => {
    if (!options.enabled()) return;
    return cancel;
  });

  effect(() => {
    if (!options.enabled()) return;
    options.turnCount();
    viewport.visibleRange();
    viewport.version();
    viewport.scrollWindow();
    schedule();
  });

  return currentTurnIndex;
}
