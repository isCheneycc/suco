// Pure sidebar drag-and-drop geometry, hit validation, drop-plan resolution, and session state machine.
// Zero NSH imports so all drag rules and controller transitions are exhaustively testable under `node:test`.
import { isPlainObject } from "./clientStorage.ts";
import { groupKey, NO_PROJECT_GROUP, SIDEBAR_PAGE_SIZE, type SidebarRow } from "./sidebarModel.ts";
import {
  type DropSide,
  mergeVisibleOrder,
  reorderIds,
  reorderVisibleIds,
  type SidebarOrderStore,
} from "./sidebarOrder.ts";

export type SidebarSectionKind = "group" | "project" | "noProject";

/** Minimal JSON-serializable drag payload carried via NSH `dragValue`. */
export type SidebarDragPayload =
  | { readonly kind: "project"; readonly projectId: string }
  | { readonly kind: "group"; readonly groupId: string }
  | { readonly kind: "thread"; readonly threadId: string; readonly containerKey: string };

export interface RowDragMeta {
  readonly rowKey: string;
  readonly rowKind: SidebarRow["kind"];
  readonly sectionKind: SidebarSectionKind;
  readonly sectionId: string;
  readonly containerKey: string;
  readonly blockFirstKey: string;
  readonly blockLastKey: string;
  /** First row key of the immediately following section block (if any), used to canonicalize inter-section seams. */
  readonly nextBlockFirstKey: string | null;
  readonly indexInBlock: number;
  readonly blockLength: number;
  /** For thread rows: the top-level parent thread id this row belongs to (itself if `level === 0`). */
  readonly anchorId: string | null;
  /** For thread rows: the last visible row key in this parent-child cluster. */
  readonly clusterLastKey: string | null;
  readonly threadLevel: number;
}

export interface SidebarDragIndex {
  readonly rows: ReadonlyMap<string, RowDragMeta>;
  readonly projectIds: readonly string[];
  readonly groupIds: readonly string[];
  readonly visibleTopThreads: ReadonlyMap<string, readonly string[]>;
}

export interface SidebarDropPlan {
  readonly kind: SidebarDragPayload["kind"];
  readonly targetId: string;
  readonly side: DropSide;
  /** Only set for `kind === "thread"`. */
  readonly containerKey?: string;
  /** Row key that hosts the visual insertion line. */
  readonly lineRowKey: string;
  readonly lineEdge: DropSide;
  /** True for project/group section boundaries (aligns line in the taller header gap). */
  readonly isSectionEdge: boolean;
}

/** Runtime type guard for NSH's `value: unknown` delivered to `canDrop` / `onDrag*` / `onDrop`. */
export function parseSidebarDragPayload(value: unknown): SidebarDragPayload | null {
  if (!isPlainObject(value)) return null;
  if (value.kind === "project" && typeof value.projectId === "string" && value.projectId !== "") {
    return { kind: "project", projectId: value.projectId };
  }
  if (value.kind === "group" && typeof value.groupId === "string" && value.groupId !== "") {
    return { kind: "group", groupId: value.groupId };
  }
  if (
    value.kind === "thread" &&
    typeof value.threadId === "string" &&
    value.threadId !== "" &&
    typeof value.containerKey === "string" &&
    value.containerKey !== ""
  ) {
    return { kind: "thread", threadId: value.threadId, containerKey: value.containerKey };
  }
  return null;
}

/**
 * Builds a lookup index over the main (non-pinned) sidebar rows in two linear passes.
 * Encapsulates section blocks and expanded parent-child clusters without polluting `SidebarRow`.
 */
export function buildSidebarDragIndex(rows: readonly SidebarRow[]): SidebarDragIndex {
  const projectIds: string[] = [];
  const groupIds: string[] = [];
  const visibleTopThreads = new Map<string, string[]>();

  interface MutableBlock {
    sectionKind: SidebarSectionKind;
    sectionId: string;
    containerKey: string;
    rowKeys: string[];
    nextBlockFirstKey: string | null;
  }

  let currentBlock: MutableBlock | null = null;
  let currentAnchorId: string | null = null;
  const clusterLastKeyByAnchor = new Map<string, string>();
  const rowEntries: Array<{
    row: SidebarRow;
    block: MutableBlock;
    indexInBlock: number;
    anchorId: string | null;
  }> = [];

  for (const row of rows) {
    if (row.kind === "pinnedHeader") {
      currentBlock = null;
      currentAnchorId = null;
      continue;
    }
    if (row.kind === "groupHeader") {
      groupIds.push(row.group.id);
      if (currentBlock) currentBlock.nextBlockFirstKey = row.key;
      currentBlock = {
        sectionKind: "group",
        sectionId: row.group.id,
        containerKey: groupKey(row.group.id),
        rowKeys: [],
        nextBlockFirstKey: null,
      };
      currentAnchorId = null;
    } else if (row.kind === "projectHeader") {
      projectIds.push(row.project.id);
      if (currentBlock) currentBlock.nextBlockFirstKey = row.key;
      currentBlock = {
        sectionKind: "project",
        sectionId: row.project.id,
        containerKey: row.project.id,
        rowKeys: [],
        nextBlockFirstKey: null,
      };
      currentAnchorId = null;
    } else if (row.kind === "noProjectHeader") {
      if (currentBlock) currentBlock.nextBlockFirstKey = row.key;
      currentBlock = {
        sectionKind: "noProject",
        sectionId: NO_PROJECT_GROUP,
        containerKey: NO_PROJECT_GROUP,
        rowKeys: [],
        nextBlockFirstKey: null,
      };
      currentAnchorId = null;
    }

    if (!currentBlock) continue;
    const indexInBlock = currentBlock.rowKeys.length;
    currentBlock.rowKeys.push(row.key);

    let anchorId: string | null = null;
    if (row.kind === "thread") {
      if (row.level === 0) {
        currentAnchorId = row.thread.id;
        anchorId = row.thread.id;
        const list = visibleTopThreads.get(currentBlock.containerKey);
        if (list) list.push(row.thread.id);
        else visibleTopThreads.set(currentBlock.containerKey, [row.thread.id]);
      } else {
        anchorId = currentAnchorId;
      }
      if (anchorId !== null) clusterLastKeyByAnchor.set(anchorId, row.key);
    } else {
      currentAnchorId = null;
    }

    rowEntries.push({ row, block: currentBlock, indexInBlock, anchorId });
  }

  const rowMap = new Map<string, RowDragMeta>();
  for (const { row, block, indexInBlock, anchorId } of rowEntries) {
    const blockLength = block.rowKeys.length;
    rowMap.set(row.key, {
      rowKey: row.key,
      rowKind: row.kind,
      sectionKind: block.sectionKind,
      sectionId: block.sectionId,
      containerKey: block.containerKey,
      blockFirstKey: block.rowKeys[0]!,
      blockLastKey: block.rowKeys[blockLength - 1]!,
      nextBlockFirstKey: block.nextBlockFirstKey,
      indexInBlock,
      blockLength,
      anchorId,
      clusterLastKey: anchorId !== null ? (clusterLastKeyByAnchor.get(anchorId) ?? row.key) : null,
      threadLevel: row.kind === "thread" ? row.level : 0,
    });
  }

  return { rows: rowMap, projectIds, groupIds, visibleTopThreads };
}

/**
 * Returns the drag payload for a main-list row, or `undefined` when non-draggable.
 * Child rows (`level > 0`), `noProjectHeader`, `pinnedHeader`, `empty`, `groupEmpty`, `more`,
 * and rows currently being renamed are never draggable.
 */
export function dragPayloadForRow(
  index: SidebarDragIndex,
  row: SidebarRow,
  renamingThreadId: string | null,
): SidebarDragPayload | undefined {
  switch (row.kind) {
    case "projectHeader":
      return { kind: "project", projectId: row.project.id };
    case "groupHeader":
      return { kind: "group", groupId: row.group.id };
    case "thread": {
      if (row.level > 0 || row.thread.id === renamingThreadId) return undefined;
      const meta = index.rows.get(row.key);
      if (!meta) return undefined;
      return { kind: "thread", threadId: row.thread.id, containerKey: meta.containerKey };
    }
    default:
      return undefined;
  }
}

/**
 * Whether `rowKey` is an eligible drop target for `payload` (`canDrop` predicate).
 * Accepting rows in the same section/container lets `resolveSidebarDrop` suppress no-op seams
 * cleanly while still holding hover ownership inside the list.
 */
export function canAcceptSidebarDrop(index: SidebarDragIndex, rowKey: string, payload: SidebarDragPayload): boolean {
  const meta = index.rows.get(rowKey);
  if (!meta) return false;
  switch (payload.kind) {
    case "project":
      return meta.sectionKind === "project";
    case "group":
      return meta.sectionKind === "group";
    case "thread":
      return meta.containerKey === payload.containerKey;
  }
}

/** Deadzone fraction on the outer edge of an adjacent section block to prevent accidental swaps on brush. */
const ADJACENT_SECTION_EDGE_DEADZONE = 0.2;

function resolveSectionDrop(
  kind: "project" | "group",
  orderedIds: readonly string[],
  draggedId: string,
  meta: RowDragMeta,
  y: number,
  height: number,
): SidebarDropPlan | null {
  const targetId = meta.sectionId;
  if (targetId === draggedId) return null;
  const srcIdx = orderedIds.indexOf(draggedId);
  const dstIdx = orderedIds.indexOf(targetId);
  if (srcIdx < 0 || dstIdx < 0) return null;

  const h = height > 0 ? height : 1;
  const ratio = Math.min(1, Math.max(0, y / h));

  let side: DropSide;
  if (dstIdx === srcIdx + 1) {
    // Immediately below source: "before" is a no-op; target "after" once past the top edge buffer.
    if (meta.indexInBlock === 0 && ratio < ADJACENT_SECTION_EDGE_DEADZONE) return null;
    side = "after";
  } else if (dstIdx === srcIdx - 1) {
    // Immediately above source: "after" is a no-op; target "before" once above the bottom edge buffer.
    if (meta.indexInBlock === meta.blockLength - 1 && ratio > 1 - ADJACENT_SECTION_EDGE_DEADZONE) return null;
    side = "before";
  } else {
    const progress = (meta.indexInBlock + ratio) / meta.blockLength;
    side = progress < 0.5 ? "before" : "after";
  }

  // Canonicalize inter-section seams onto the following section header's `before` edge (which owns the
  // `headerSpace` gap) so `after(section[k])` and `before(section[k+1])` share one single visual anchor.
  const useNextHeader = side === "after" && meta.nextBlockFirstKey !== null;
  return {
    kind,
    targetId,
    side,
    lineRowKey: side === "before" ? meta.blockFirstKey : (meta.nextBlockFirstKey ?? meta.blockLastKey),
    lineEdge: useNextHeader ? "before" : side,
    isSectionEdge: true,
  };
}

/**
 * Resolves pointer coordinates `(y, height)` over `rowKey` into a concrete drop plan,
 * or `null` when dropping here is forbidden or equivalent to the source's current position.
 */
export function resolveSidebarDrop(
  index: SidebarDragIndex,
  rowKey: string,
  payload: SidebarDragPayload,
  y: number,
  height: number,
): SidebarDropPlan | null {
  const meta = index.rows.get(rowKey);
  if (!meta) return null;

  if (payload.kind === "project") {
    if (meta.sectionKind !== "project") return null;
    return resolveSectionDrop("project", index.projectIds, payload.projectId, meta, y, height);
  }

  if (payload.kind === "group") {
    if (meta.sectionKind !== "group") return null;
    return resolveSectionDrop("group", index.groupIds, payload.groupId, meta, y, height);
  }

  // Thread drag: same container only.
  if (meta.containerKey !== payload.containerKey) return null;
  const visibleTopIds = index.visibleTopThreads.get(payload.containerKey);
  if (!visibleTopIds || visibleTopIds.length === 0) return null;
  const srcIdx = visibleTopIds.indexOf(payload.threadId);
  if (srcIdx < 0) return null;

  let targetId: string | null = null;
  let side: DropSide | null = null;

  if (meta.rowKind === "projectHeader" || meta.rowKind === "groupHeader" || meta.rowKind === "noProjectHeader") {
    // Hovering own section header targets the top of the container.
    if (visibleTopIds[0] === payload.threadId) return null;
    targetId = visibleTopIds[0]!;
    side = "before";
  } else if (meta.rowKind === "more") {
    // Hovering "Show more" targets the end of the currently visible page without auto-expanding.
    const lastVisible = visibleTopIds[visibleTopIds.length - 1]!;
    if (lastVisible === payload.threadId) return null;
    targetId = lastVisible;
    side = "after";
  } else if (meta.rowKind === "thread" && meta.anchorId !== null) {
    if (meta.anchorId === payload.threadId) return null;
    targetId = meta.anchorId;
    if (meta.threadLevel > 0) {
      // Never insert between an expanded parent and its children; snap after the entire cluster.
      side = "after";
    } else {
      const h = height > 0 ? height : 1;
      side = y < h / 2 ? "before" : "after";
    }
  } else {
    return null;
  }

  const dstIdx = visibleTopIds.indexOf(targetId);
  if (dstIdx < 0) return null;
  if (side === "before" && dstIdx === srcIdx + 1) return null;
  if (side === "after" && dstIdx === srcIdx - 1) return null;

  // Canonicalize intra-container seams onto the following row's `before` edge when one exists so
  // `after(thread[k])` and `before(thread[k+1])` mount on the exact same cell and never jump or paint under selection.
  let lineRowKey: string;
  let lineEdge: DropSide;
  if (side === "before") {
    lineRowKey = `thread:${targetId}`;
    lineEdge = "before";
  } else {
    const nextTopId = visibleTopIds[dstIdx + 1];
    if (nextTopId !== undefined) {
      lineRowKey = `thread:${nextTopId}`;
      lineEdge = "before";
    } else if (index.rows.has(`more:${payload.containerKey}`)) {
      lineRowKey = `more:${payload.containerKey}`;
      lineEdge = "before";
    } else {
      const targetMeta = index.rows.get(`thread:${targetId}`);
      lineRowKey = targetMeta?.clusterLastKey ?? `thread:${targetId}`;
      lineEdge = "after";
    }
  }

  return {
    kind: "thread",
    targetId,
    side,
    containerKey: payload.containerKey,
    lineRowKey,
    lineEdge,
    isSectionEdge: false,
  };
}

/** Whether `rowKey` belongs to the currently dragged block (dims source project/group or parent+children). */
export function isRowDimmedByDrag(
  index: SidebarDragIndex,
  rowKey: string,
  activeDrag: SidebarDragPayload | null,
): boolean {
  if (!activeDrag) return false;
  const meta = index.rows.get(rowKey);
  if (!meta) return false;
  switch (activeDrag.kind) {
    case "project":
      return meta.sectionKind === "project" && meta.sectionId === activeDrag.projectId;
    case "group":
      return meta.sectionKind === "group" && meta.sectionId === activeDrag.groupId;
    case "thread":
      return meta.anchorId === activeDrag.threadId;
  }
}

/** Snapshot of active UI drag state emitted by `createSidebarDragController`. */
export interface SidebarDragViewState {
  readonly active: SidebarDragPayload | null;
  readonly plan: SidebarDropPlan | null;
}

export const IDLE_DRAG_VIEW: SidebarDragViewState = Object.freeze({ active: null, plan: null });

/** Cancelable leave scheduler; defaults to a zero-delay macrotask so NSH's per-event microtask drain never clears state between `DragLeave` and `DragEnter`. */
export type LeaveScheduler = (fn: () => void) => () => void;

const defaultScheduleLeave: LeaveScheduler = (fn) => {
  const timer = setTimeout(fn, 0);
  return () => clearTimeout(timer);
};

/** Injectable collaborators for `createSidebarDragController` (Dependency Inversion). */
export interface SidebarDragControllerDeps {
  getIndex(): SidebarDragIndex;
  /** Returns all ordered project ids (including hidden empty projects) so reordering preserves hidden order. */
  getAllProjectIds?(): readonly string[];
  /** Returns all ordered top-level thread ids in `containerKey` (including rows past the "Show more" page). */
  getAllContainerThreadIds(containerKey: string): readonly string[];
  /** Current pagination limit for `containerKey` (defaults to `SIDEBAR_PAGE_SIZE`). */
  getContainerPageLimit?(containerKey: string): number;
  /** Ensures `containerKey`'s local pagination limit is at least `minLimit` after reordering an extra `keepVisible` row. */
  ensureContainerPageLimit?(containerKey: string, minLimit: number): void;
  orderStore: SidebarOrderStore;
  onStateChange(state: SidebarDragViewState): void;
  /** Invoked right before committing an actual reorder (e.g. to configure `LayoutAnimation`). */
  onBeforeCommit?(movedRowKey: string): void;
  /** Override cancelable leave scheduler in tests. Defaults to `setTimeout(fn, 0)`. */
  scheduleLeave?: LeaveScheduler;
}

/** Structural equality for `SidebarDragPayload`, accepting `null` or `undefined`. */
export function sameSidebarDragPayload(
  a: SidebarDragPayload | null | undefined,
  b: SidebarDragPayload | null | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b || a.kind !== b.kind) return false;
  if (a.kind === "project" && b.kind === "project") return a.projectId === b.projectId;
  if (a.kind === "group" && b.kind === "group") return a.groupId === b.groupId;
  if (a.kind === "thread" && b.kind === "thread") {
    return a.threadId === b.threadId && a.containerKey === b.containerKey;
  }
  return false;
}

function samePlan(a: SidebarDropPlan | null, b: SidebarDropPlan | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.kind === b.kind &&
    a.targetId === b.targetId &&
    a.side === b.side &&
    a.containerKey === b.containerKey &&
    a.lineRowKey === b.lineRowKey &&
    a.lineEdge === b.lineEdge &&
    a.isSectionEdge === b.isSectionEdge
  );
}

/**
 * Coordinates NSH's target-side drag events (`onDragEnter`/`onDragOver`/`onDragLeave`/`onDrop`)
 * across list rows and the fallback list surface without relying on source-side `onDragStart`/`onDragEnd`.
 *
 * Uses a cancelable zero-delay macrotask for leave resets because NSH drains JS microtasks after each
 * individual `dispatch_event()` (`DragLeave` -> `run_jobs()` -> `DragEnter`), whereas macrotasks run only
 * after the entire native event batch completes.
 */
export function createSidebarDragController(deps: SidebarDragControllerDeps) {
  const schedule = deps.scheduleLeave ?? defaultScheduleLeave;
  let cancelPendingLeave: (() => void) | null = null;
  let state: SidebarDragViewState = IDLE_DRAG_VIEW;

  const clearPendingLeave = () => {
    if (!cancelPendingLeave) return;
    const cancel = cancelPendingLeave;
    cancelPendingLeave = null;
    cancel();
  };

  const setState = (next: SidebarDragViewState) => {
    if (sameSidebarDragPayload(state.active, next.active) && samePlan(state.plan, next.plan)) return;
    state = next;
    deps.onStateChange(state);
  };

  const scheduleReset = () => {
    clearPendingLeave();
    cancelPendingLeave = schedule(() => {
      cancelPendingLeave = null;
      setState(IDLE_DRAG_VIEW);
    });
  };

  const reset = () => {
    clearPendingLeave();
    setState(IDLE_DRAG_VIEW);
  };

  const commitPlan = (payload: SidebarDragPayload, plan: SidebarDropPlan) => {
    const index = deps.getIndex();
    if (payload.kind === "project" && plan.kind === "project") {
      const nextVisible = reorderIds(index.projectIds, payload.projectId, plan.targetId, plan.side);
      if (nextVisible === index.projectIds) return;
      const allIds = deps.getAllProjectIds?.();
      const next = allIds ? mergeVisibleOrder(allIds, nextVisible) : nextVisible;
      if (allIds && next === allIds) return;
      deps.onBeforeCommit?.(`header:${payload.projectId}`);
      deps.orderStore.reorderProjects(next);
      return;
    }
    if (payload.kind === "group" && plan.kind === "group") {
      const next = reorderIds(index.groupIds, payload.groupId, plan.targetId, plan.side);
      if (next === index.groupIds) return;
      deps.onBeforeCommit?.(`header:${groupKey(payload.groupId)}`);
      deps.orderStore.reorderGroups(next);
      return;
    }
    if (payload.kind === "thread" && plan.kind === "thread" && plan.containerKey) {
      const allIds = deps.getAllContainerThreadIds(plan.containerKey);
      const visibleIds = index.visibleTopThreads.get(plan.containerKey) ?? allIds;
      const limit = deps.getContainerPageLimit?.(plan.containerKey) ?? SIDEBAR_PAGE_SIZE;
      const { ids: next, minVisibleLimit } = reorderVisibleIds(
        allIds,
        visibleIds,
        limit,
        payload.threadId,
        plan.targetId,
        plan.side,
      );
      if (next === allIds && minVisibleLimit === null) return;
      deps.onBeforeCommit?.(`thread:${payload.threadId}`);
      if (minVisibleLimit !== null) deps.ensureContainerPageLimit?.(plan.containerKey, minVisibleLimit);
      if (next !== allIds) deps.orderStore.reorderThreads(plan.containerKey, next);
    }
  };

  return {
    canDropOnSurface(value: unknown): boolean {
      return parseSidebarDragPayload(value) !== null;
    },
    canDropOnRow(rowKey: string, value: unknown): boolean {
      const payload = parseSidebarDragPayload(value);
      return payload !== null && canAcceptSidebarDrop(deps.getIndex(), rowKey, payload);
    },
    enterSurface(value: unknown) {
      const payload = parseSidebarDragPayload(value);
      if (!payload) return;
      clearPendingLeave();
      setState({ active: payload, plan: null });
    },
    overSurface(value: unknown) {
      const payload = parseSidebarDragPayload(value);
      if (!payload) return;
      clearPendingLeave();
      setState({ active: payload, plan: null });
    },
    leaveSurface() {
      scheduleReset();
    },
    dropOnSurface() {
      reset();
    },
    enterRow(_rowKey: string, value: unknown) {
      const payload = parseSidebarDragPayload(value);
      if (!payload) return;
      clearPendingLeave();
      // Preserve existing plan for the same drag payload until the accompanying `overRow`
      // (dispatched immediately in the same native tick) computes the exact `(y, height)` plan.
      const keepPlan = sameSidebarDragPayload(state.active, payload) ? state.plan : null;
      setState({ active: payload, plan: keepPlan });
    },
    overRow(rowKey: string, value: unknown, y: number, height: number) {
      const payload = parseSidebarDragPayload(value);
      if (!payload) return;
      clearPendingLeave();
      const plan = resolveSidebarDrop(deps.getIndex(), rowKey, payload, y, height);
      setState({ active: payload, plan });
    },
    leaveRow() {
      scheduleReset();
    },
    dropOnRow(rowKey: string, value: unknown, y: number, height: number) {
      const payload = parseSidebarDragPayload(value);
      const plan = payload ? resolveSidebarDrop(deps.getIndex(), rowKey, payload, y, height) : null;
      reset();
      if (payload && plan) commitPlan(payload, plan);
    },
    reset,
  };
}
