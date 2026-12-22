// One local stack per main conversation. No mounted views, loaded documents or answers live here.
import type { ResourceRef, Thread } from "@suco/protocol/client";
import { initialTree, revealFile, type TreeView } from "./fileTree.ts";
import type { DelegationView } from "./delegations.ts";

export interface ResourceKey {
  environmentId: string;
  workspaceId: string;
  checkoutId: string | null;
  resource: ResourceRef;
}

export function resourceIdentity(key: ResourceKey) {
  const r = key.resource;
  const scope = [key.environmentId, key.workspaceId, key.checkoutId, r.environmentId, r.kind];
  switch (r.kind) {
    case "artifact_revision":
      return JSON.stringify([...scope, r.artifactId, r.revisionId, r.manifestId, r.memberPath ?? r.entryPath]);
    case "user_input":
      return JSON.stringify([...scope, r.inputId, r.blobDigest]);
    case "workspace_file":
      return JSON.stringify([...scope, r.workspaceId, r.repoPath, r.digest]);
  }
}

export type ResourceKind = "file" | "image" | "pdf";
export type FileMode = "source" | "preview" | "diff";
type Destination =
  | { kind: "external"; previewSessionId: string; name: string; manualMode?: FileMode }
  | { kind: "delegations"; inspectedChildId: string | null }
  | { kind: "child"; targetThreadId: string }
  | { kind: "side"; targetThreadId: string }
  | { kind: "changes" }
  | { kind: "folder"; workspaceId: string; name: string }
  | {
      kind: ResourceKind;
      key: ResourceKey;
      liveRevision?: string;
      line?: number;
      mode?: FileMode;
      manualMode?: FileMode;
      tool?: boolean;
    };

export type TabRequest = Destination & { sourceThreadId: string };
export type Tab = TabRequest & { id: number };
export interface SavedReadingPosition {
  readonly targetThreadId: string;
  readonly y: number;
  /** Stable row key + in-row offset captured via `ListRef.measureScrollPosition()` for height-resilient restore. */
  readonly anchorKey?: string;
  readonly anchorOffset?: number;
}

export interface Workbench {
  ownerThreadId: string;
  tabs: readonly Tab[];
  activeTabId: number | null;
  previewTabId: number | null;
  nextId: number;
  open: boolean;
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
    open: false,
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
  if (!next.open || !next.treeOpen || (previous.open && previous.treeOpen && previous.activeTabId === next.activeTabId))
    return next;
  const tab = activeTab(next);
  if (tab?.kind !== "file" || tab.key.resource.kind !== "workspace_file" || tab.key.resource.digest) return next;
  const { workspaceId, resource } = tab.key;
  const view = next.trees.get(workspaceId) ?? initialTree();
  const revealed = revealFile({ ...view, filter: "" }, resource.repoPath);
  return { ...next, trees: new Map(next.trees).set(workspaceId, revealed) };
}

export function conversationId(tab: Tab | undefined) {
  if (tab?.kind === "delegations") return tab.inspectedChildId;
  return tab?.kind === "child" || tab?.kind === "side" ? tab.targetThreadId : null;
}

export function activateTab(s: Workbench, id: number): Workbench {
  return s.tabs.some((t) => t.id === id) ? { ...s, activeTabId: id, open: true } : s;
}

export function saveFileMode(s: Workbench, id: number, mode: FileMode): Workbench {
  return {
    ...s,
    tabs: s.tabs.map((t) => (t.id === id && ("key" in t || t.kind === "external") ? { ...t, manualMode: mode } : t)),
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

export function savePosition(
  s: Workbench,
  id: number,
  targetThreadId: string,
  y: number | null,
  anchor?: { key: string; offset: number } | null,
): Workbench {
  if (conversationId(s.tabs.find((t) => t.id === id)) !== targetThreadId) return s;
  const positions =
    y === null
      ? withoutPosition(s, id)
      : new Map(s.positions).set(id, {
          targetThreadId,
          y,
          ...(anchor ? { anchorKey: anchor.key, anchorOffset: anchor.offset } : {}),
        });
  return positions === s.positions ? s : { ...s, positions };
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
        (t) =>
          t.kind === "file" &&
          t.key.resource.kind === "workspace_file" &&
          !t.key.resource.digest &&
          t.key.workspaceId === request.workspaceId &&
          t.id === s.activeTabId,
      ) ??
      s.tabs.find(
        (t) =>
          t.kind === "file" &&
          t.key.resource.kind === "workspace_file" &&
          !t.key.resource.digest &&
          t.key.workspaceId === request.workspaceId,
      );
    if (file)
      return {
        ...activateTab(s, file.id),
        treeOpen: true,
        tabs: s.tabs.map((t) => (t === file ? { ...t, sourceThreadId: request.sourceThreadId } : t)),
      };
  }
  if (request.kind === "file" && request.key.resource.kind === "workspace_file" && !request.key.resource.digest) {
    const folder = s.tabs.find((t) => t.kind === "folder" && t.workspaceId === request.key.workspaceId);
    if (folder) s = { ...s, tabs: s.tabs.filter((t) => t !== folder), treeOpen: true };
  }
  const resource = "key" in request;
  const transient = resource && preview;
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
            position.anchorKey !== undefined ? { key: position.anchorKey, offset: position.anchorOffset ?? 0 } : null,
          )
        : detached;
    }
  }
  const existing = s.tabs.find((t) => {
    if (request.kind !== t.kind) return false;
    if (request.kind === "external") return t.kind === "external" && t.previewSessionId === request.previewSessionId;
    if (request.kind === "folder") return t.kind === "folder" && t.workspaceId === request.workspaceId;
    if (request.kind === "child") return t.kind === "child" && t.targetThreadId === request.targetThreadId;
    return !resource || ("key" in t && resourceIdentity(t.key) === resourceIdentity(request.key));
  });
  const replace = existing ?? (transient ? s.tabs.find((t) => t.id === s.previewTabId) : undefined);
  // A side tab can be rebound to a new conversation (including a side chat of a child).
  const reuse =
    existing &&
    !(existing.kind === "changes" && existing.sourceThreadId !== request.sourceThreadId) &&
    !(existing.kind === "side" && request.kind === "side" && existing.targetThreadId !== request.targetThreadId);
  const id = reuse ? existing.id : s.nextId;
  const tab =
    "key" in request && existing && "key" in existing && !request.line && !request.mode && existing.manualMode
      ? { ...request, id, manualMode: existing.manualMode }
      : { ...request, id };
  const reset = replace && (!reuse || conversationId(replace) !== conversationId(tab));
  return {
    ...s,
    open: true,
    treeOpen: request.kind === "folder" || s.treeOpen,
    activeTabId: id,
    lastSide: request.kind === "side" ? request : s.lastSide,
    nextId: reuse ? s.nextId : s.nextId + 1,
    tabs: replace ? s.tabs.map((t) => (t.id === replace.id ? tab : t)) : [...s.tabs, tab],
    previewTabId: transient && !existing ? id : !transient && s.previewTabId === id ? null : s.previewTabId,
    positions: reset ? withoutPosition(s, replace.id) : s.positions,
  };
}

export function closeTab(s: Workbench, id: number): Workbench {
  const index = s.tabs.findIndex((t) => t.id === id);
  if (index < 0) return s;
  const tabs = s.tabs.filter((t) => t.id !== id);
  return {
    ...s,
    tabs,
    open: s.open && tabs.length > 0,
    treeOpen: s.treeOpen && tabs.some((t) => t.kind === "file" || t.kind === "folder"),
    maximized: s.maximized && tabs.length > 0,
    activeTabId: s.activeTabId === id ? (tabs[Math.min(index, tabs.length - 1)]?.id ?? null) : s.activeTabId,
    previewTabId: s.previewTabId === id ? null : s.previewTabId,
    positions: withoutPosition(s, id),
  };
}

export function collapse(s: Workbench): Workbench {
  return { ...s, open: false, maximized: false };
}

export function toggleMaximized(s: Workbench): Workbench {
  return s.open ? { ...s, maximized: !s.maximized } : s;
}

/** Reconcile hidden tabs as well, without activating or reopening anything. */
export function pruneWorkbench(s: Workbench, exists: (id: string) => boolean): Workbench {
  let next = s.lastSide && !exists(s.lastSide.targetThreadId) ? { ...s, lastSide: null } : s;
  for (const tab of s.tabs) {
    const target =
      tab.kind === "changes" || "key" in tab || tab.kind === "external" || tab.kind === "folder"
        ? tab.sourceThreadId
        : conversationId(tab);
    if (target === null || exists(target)) continue;
    next =
      tab.kind === "delegations"
        ? {
            ...next,
            tabs: next.tabs.map((t) => (t.id === tab.id ? { ...tab, inspectedChildId: null } : t)),
            positions: withoutPosition(next, tab.id),
          }
        : closeTab(next, tab.id);
  }
  return next;
}
