// One local stack per main conversation. No mounted views, loaded documents or answers live here.
import type { Thread } from "@suco/protocol/client";
import { initialTree, revealFile, type TreeView } from "./fileTree.ts";
import type { DelegationView } from "./delegations.ts";
import {
  isLiveWorkspaceFileTab,
  resourceIdentity,
  surfaceAllowsPreviewTab,
  surfaceCanReuseInstance,
  surfaceConversationId,
  surfaceKeepsFileTree,
  surfaceMatchesRequest,
  surfacePruneTargetThreadId,
  surfaceResetsOnPrune,
  surfaceSupportsFileMode,
  type FileMode,
  type ResourceKey,
  type ResourceKind,
  type SavedReadingPosition,
  type Tab,
  type TabRequest,
} from "./surfaceSpecs.ts";

export {
  resourceIdentity,
  type FileMode,
  type ResourceKey,
  type ResourceKind,
  type SavedReadingPosition,
  type Tab,
  type TabRequest,
};

export interface Workbench {
  ownerThreadId: string;
  tabs: readonly Tab[];
  activeTabId: number | null;
  previewTabId: number | null;
  nextId: number;
  // A retained tab need not occupy the right column. Only "inherit" follows the device setting.
  mode: "inherit" | "closed" | "overview" | "workbench";
  maximized: boolean;
  treeOpen: boolean;
  trees: ReadonlyMap<string, TreeView>;
  // The quick opener can return to a running side chat of a child even after its tab closed.
  lastSide: Extract<TabRequest, { kind: "side" }> | null;
  delegations: DelegationView;
  // Only the conversation currently bound to an instance may restore its reading position.
  positions: ReadonlyMap<number, SavedReadingPosition>;
}

export function createWorkbench(ownerThreadId: string): Workbench {
  return {
    ownerThreadId,
    tabs: [],
    activeTabId: null,
    previewTabId: null,
    nextId: 1,
    mode: "inherit",
    maximized: false,
    treeOpen: false,
    trees: new Map(),
    lastSide: null,
    positions: new Map(),
    delegations: { query: "", filter: "all", grouping: "wave", sort: "newest", toggled: new Set() },
  };
}

export const activeTab = (s: Workbench) => s.tabs.find((t) => t.id === s.activeTabId);

// Prepare the shared tree before publishing a new selection. Writing back from a mounting FileTree
// can re-enter the workbench's keyed tab render in NSH. Leave edits to the visible tree alone.
export function revealActiveFile(previous: Workbench, next: Workbench): Workbench {
  if (
    next.mode !== "workbench" ||
    !next.treeOpen ||
    (previous.mode === "workbench" && previous.treeOpen && previous.activeTabId === next.activeTabId)
  )
    return next;
  const tab = activeTab(next);
  if (!tab || !isLiveWorkspaceFileTab(tab)) return next;
  const { workspaceId, resource } = tab.key;
  const view = next.trees.get(workspaceId) ?? initialTree();
  const revealed = revealFile({ ...view, filter: "" }, resource.repoPath);
  return { ...next, trees: new Map(next.trees).set(workspaceId, revealed) };
}

export function conversationId(tab: Tab | undefined) {
  return surfaceConversationId(tab);
}

export function activateTab(s: Workbench, id: number): Workbench {
  return s.tabs.some((t) => t.id === id) ? { ...s, activeTabId: id, mode: "workbench" } : s;
}

export function saveFileMode(s: Workbench, id: number, mode: FileMode): Workbench {
  return {
    ...s,
    tabs: s.tabs.map((t) => (t.id === id && surfaceSupportsFileMode(t) ? { ...t, manualMode: mode } : t)),
  };
}

export function pinTab(s: Workbench, id: number): Workbench {
  return s.previewTabId === id ? { ...s, previewTabId: null } : s;
}

function withoutPosition(s: Workbench, id: number) {
  if (!s.positions.has(id)) return s.positions;
  const positions = new Map(s.positions);
  positions.delete(id);
  return positions;
}

export interface SavePositionMeta {
  readonly far?: boolean;
  readonly fresh?: boolean;
  readonly endMark?: { readonly message: string | null; readonly row: string | null } | null;
}

export function savePosition(
  s: Workbench,
  id: number,
  targetThreadId: string,
  y: number | null,
  anchor?: {
    readonly key: string;
    readonly offset: number;
    readonly memberKey?: string;
    readonly ordinal?: number;
  } | null,
  meta?: SavePositionMeta,
): Workbench {
  if (conversationId(s.tabs.find((t) => t.id === id)) !== targetThreadId) return s;
  const validY = y !== null && Number.isFinite(y) ? y : null;
  const validAnchor =
    anchor && anchor.key !== ""
      ? {
          key: anchor.key,
          offset: Number.isFinite(anchor.offset) ? anchor.offset : 0,
          ...(anchor.memberKey !== undefined && anchor.memberKey !== "" ? { memberKey: anchor.memberKey } : {}),
          ...(anchor.ordinal !== undefined && Number.isFinite(anchor.ordinal) && anchor.ordinal > 0
            ? { ordinal: Math.floor(anchor.ordinal) }
            : {}),
        }
      : null;
  if (validY === null && validAnchor === null) {
    const positions = withoutPosition(s, id);
    return positions === s.positions ? s : { ...s, positions };
  }
  const entry: SavedReadingPosition = {
    targetThreadId,
    y: validY,
    ...(validAnchor
      ? {
          anchorKey: validAnchor.key,
          anchorOffset: validAnchor.offset,
          ...(validAnchor.memberKey !== undefined ? { anchorMemberKey: validAnchor.memberKey } : {}),
          ...(validAnchor.ordinal !== undefined ? { anchorOrdinal: validAnchor.ordinal } : {}),
        }
      : {}),
    ...(meta?.far !== undefined ? { far: meta.far } : {}),
    ...(meta?.fresh !== undefined ? { fresh: meta.fresh } : {}),
    ...(meta?.endMark ? { endMessage: meta.endMark.message, endRow: meta.endMark.row } : {}),
  };
  return { ...s, positions: new Map(s.positions).set(id, entry) };
}

/**
 * Invalidates pixel `y` for saved positions whose history was evicted or trimmed while preserving row anchors.
 * Entries without a valid `anchorKey` are removed; returns the original workbench when unchanged.
 */
export function invalidateWorkbenchOffsets(s: Workbench, threadIds: ReadonlySet<string>): Workbench {
  if (threadIds.size === 0 || s.positions.size === 0) return s;
  let positions: Map<number, SavedReadingPosition> | null = null;
  for (const [id, pos] of s.positions) {
    if (!threadIds.has(pos.targetThreadId)) continue;
    if (pos.anchorKey !== undefined && pos.anchorKey !== "") {
      if (pos.y !== null) {
        positions ??= new Map(s.positions);
        positions.set(id, { ...pos, y: null });
      }
    } else {
      positions ??= new Map(s.positions);
      positions.delete(id);
    }
  }
  return positions === null ? s : { ...s, positions };
}

/** Removes all saved reading positions belonging to `threadId`; returns the original workbench when unchanged. */
export function clearWorkbenchReadingPositions(s: Workbench, threadId: string): Workbench {
  if (s.positions.size === 0) return s;
  let positions: Map<number, SavedReadingPosition> | null = null;
  for (const [id, pos] of s.positions) {
    if (pos.targetThreadId !== threadId) continue;
    positions ??= new Map(s.positions);
    positions.delete(id);
  }
  return positions === null ? s : { ...s, positions };
}

export const sideOwner = (source: Thread) => (source.origin === "side" ? source.parentThreadId : source.id);
export function matchesSide(parent: string, id: string, thread: Thread | undefined) {
  return (
    thread?.id === id && thread.origin === "side" && thread.archivedAt === null && thread.parentThreadId === parent
  );
}
export function draftDestination(owner: string, target: Thread): TabRequest | null {
  if (target.id === owner) return null;
  if (target.origin === "side")
    return target.parentThreadId
      ? { kind: "side", sourceThreadId: target.parentThreadId, targetThreadId: target.id }
      : null;
  return { kind: "delegations", sourceThreadId: owner, inspectedChildId: target.id };
}

export function openTab(s: Workbench, request: TabRequest, preview = false): Workbench {
  // A folder only stands in until the first file is opened.
  if (request.kind === "folder") {
    const file =
      s.tabs.find(
        (t) => isLiveWorkspaceFileTab(t) && t.key.workspaceId === request.workspaceId && t.id === s.activeTabId,
      ) ?? s.tabs.find((t) => isLiveWorkspaceFileTab(t) && t.key.workspaceId === request.workspaceId);
    if (file)
      return {
        ...activateTab(s, file.id),
        treeOpen: true,
        tabs: s.tabs.map((t) => (t === file ? { ...t, sourceThreadId: request.sourceThreadId } : t)),
      };
  }
  if (isLiveWorkspaceFileTab(request)) {
    const folder = s.tabs.find((t) => t.kind === "folder" && t.workspaceId === request.key.workspaceId);
    if (folder) s = { ...s, tabs: s.tabs.filter((t) => t !== folder), treeOpen: true };
  }
  const transient = surfaceAllowsPreviewTab(request) && preview;
  if (request.kind === "delegations" && request.inspectedChildId !== null) {
    const independent = s.tabs.find((t) => t.kind === "child" && t.targetThreadId === request.inspectedChildId);
    if (independent) return activateTab(s, independent.id);
  }
  if (request.kind === "child") {
    const inspecting = s.tabs.find((t) => t.kind === "delegations" && t.inspectedChildId === request.targetThreadId);
    if (inspecting) {
      const position = s.positions.get(inspecting.id);
      const detached = openTab(
        {
          ...s,
          tabs: s.tabs.map((t) => (t.id === inspecting.id ? { ...t, kind: "delegations", inspectedChildId: null } : t)),
          positions: withoutPosition(s, inspecting.id),
        },
        request,
      );
      return position
        ? savePosition(
            detached,
            detached.activeTabId!,
            position.targetThreadId,
            position.y,
            position.anchorKey !== undefined
              ? {
                  key: position.anchorKey,
                  offset: position.anchorOffset ?? 0,
                  ...(position.anchorMemberKey !== undefined ? { memberKey: position.anchorMemberKey } : {}),
                  ...(position.anchorOrdinal !== undefined ? { ordinal: position.anchorOrdinal } : {}),
                }
              : null,
            {
              ...(position.far !== undefined ? { far: position.far } : {}),
              ...(position.fresh !== undefined ? { fresh: position.fresh } : {}),
              ...(position.endMessage !== undefined || position.endRow !== undefined
                ? { endMark: { message: position.endMessage ?? null, row: position.endRow ?? null } }
                : {}),
            },
          )
        : detached;
    }
  }
  const existing = s.tabs.find((t) => surfaceMatchesRequest(t, request));
  const replace = existing ?? (transient ? s.tabs.find((t) => t.id === s.previewTabId) : undefined);
  // A singleton tab like `changes` or `side` retires its old instance when rebound to another target/source.
  const reuse = existing !== undefined && surfaceCanReuseInstance(existing, request);
  const id = reuse ? existing.id : s.nextId;
  const tab: Tab =
    "key" in request && existing && "key" in existing && !request.line && !request.mode && existing.manualMode
      ? { ...request, id, manualMode: existing.manualMode }
      : { ...request, id };
  if (tab.kind === "file" && (tab.line || existing?.lineRequestId)) {
    // Keep the sequence across plain opens so the next link cannot reuse an already handled request.
    tab.lineRequestId = (existing?.lineRequestId ?? 0) + (tab.line ? 1 : 0);
  }
  const reset = replace && (!reuse || conversationId(replace) !== conversationId(tab));
  return {
    ...s,
    mode: "workbench",
    treeOpen: request.kind === "folder" || s.treeOpen,
    activeTabId: id,
    lastSide: request.kind === "side" ? request : s.lastSide,
    nextId: reuse ? s.nextId : s.nextId + 1,
    tabs: replace ? s.tabs.map((t) => (t.id === replace.id ? tab : t)) : [...s.tabs, tab],
    previewTabId: transient && !existing ? id : !transient && s.previewTabId === id ? null : s.previewTabId,
    positions: reset ? withoutPosition(s, replace.id) : s.positions,
  };
}

export function closeTab(s: Workbench, id: number, overviewDefault = false): Workbench {
  const index = s.tabs.findIndex((t) => t.id === id);
  if (index < 0) return s;
  const tabs = s.tabs.filter((t) => t.id !== id);
  // Return to Overview after the last visible tab, without changing another session's
  // default or reopening a column that was already collapsed.
  let mode = s.mode;
  if (!tabs.length && mode !== "closed") mode = overviewDefault ? "inherit" : "overview";
  return {
    ...s,
    tabs,
    mode,
    treeOpen: s.treeOpen && tabs.some(surfaceKeepsFileTree),
    maximized: s.maximized && tabs.length > 0,
    activeTabId: s.activeTabId === id ? (tabs[Math.min(index, tabs.length - 1)]?.id ?? null) : s.activeTabId,
    previewTabId: s.previewTabId === id ? null : s.previewTabId,
    positions: withoutPosition(s, id),
  };
}

export function collapse(s: Workbench): Workbench {
  return s.mode === "workbench" ? { ...s, mode: "closed", maximized: false } : s;
}

/** Without tabs the user's explicit overview toggle sets the device default again. */
export function setOverview(s: Workbench, open: boolean): Workbench {
  const mode = !s.tabs.length ? "inherit" : open ? "overview" : "closed";
  return s.mode === mode ? s : { ...s, mode, maximized: false };
}

export function toggleMaximized(s: Workbench): Workbench {
  return s.mode === "workbench" ? { ...s, maximized: !s.maximized } : s;
}

/** Reconcile hidden tabs as well, without activating or reopening anything. */
export function pruneWorkbench(s: Workbench, exists: (id: string) => boolean, overviewDefault = false): Workbench {
  let next = s.lastSide && !exists(s.lastSide.targetThreadId) ? { ...s, lastSide: null } : s;
  for (const tab of s.tabs) {
    const target = surfacePruneTargetThreadId(tab);
    if (target === null || exists(target)) continue;
    next =
      surfaceResetsOnPrune(tab) && tab.kind === "delegations"
        ? {
            ...next,
            tabs: next.tabs.map((t) => (t.id === tab.id ? { ...tab, inspectedChildId: null } : t)),
            positions: withoutPosition(next, tab.id),
          }
        : closeTab(next, tab.id, overviewDefault);
  }
  return next;
}
