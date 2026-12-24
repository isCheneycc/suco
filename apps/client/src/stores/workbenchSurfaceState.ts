// Unified serializable per-tab surface state store for workbench views that unmount immediately when hidden
// (PDF page/zoom, image zoom scale, Markdown scroll offset, source line and folds, HTML sandbox mode, and runtime-resolved viewer kind).
// Replaces both `workbenchMediaState.ts` and the separate `markdownScrollOffsets` Map in `FileViewers.tsx`,
// and registers with `MemoryGovernor` so tab closes, thread deletions, resets, clears, and pressure trims clean up
// every entry automatically. Stores ONLY serializable view data — never WebView, Image, Blob URL, or grants.
// Pure TS (no NSH imports) so `node:test` covers every persistence, eviction, and cleanup invariant directly.
import { registerManagedCache } from "./memoryGovernor.ts";
import { surfaceStateKindKeyPart, type Tab, type WorkbenchResolvedKind } from "./surfaceSpecs.ts";

export interface PdfReadingPosition {
  readonly page: number;
  readonly total: number;
  readonly zoom: number;
}

export interface SourceReadingPosition {
  readonly topLine: number;
  readonly folds: readonly { startLine: number; endLine: number }[];
  readonly handledLineRequestId?: number;
}

export function sourceReadingTarget(saved: SourceReadingPosition | undefined, requestId: number | undefined) {
  return requestId !== undefined && requestId !== saved?.handledLineRequestId
    ? ({ kind: "link", requestId } as const)
    : ({ kind: "restore", topLine: saved?.topLine ?? 0 } as const);
}

export type HtmlViewMode = "preview" | "source";

export interface WorkbenchSurfaceState {
  readonly pdf?: PdfReadingPosition;
  readonly imageScale?: number;
  readonly markdownScrollY?: number;
  readonly source?: SourceReadingPosition;
  readonly htmlMode?: HtmlViewMode;
}

export interface WorkbenchSurfaceStoreOptions {
  readonly maxStates?: number;
  readonly maxResolvedKinds?: number;
}

const DEFAULT_MAX_STATES = 48;
const DEFAULT_MAX_RESOLVED_KINDS = 64;

/** Builds a stable persistence key scoped to `(ownerId, tabId, sourceKey)`. */
export function surfaceStateKey(ownerId: string, tabId: number, sourceKey: string): string {
  return JSON.stringify([ownerId, tabId, sourceKey]);
}

/**
 * Builds a resource-specific identity key for runtime viewer-kind classification (never the shared
 * `"workspace-file"` slot key, so switching files inside a shared slot cannot leak a prior file's kind).
 */
export function workbenchTabKindKey(ownerId: string, tab: Tab): string {
  return JSON.stringify([ownerId, tab.id, surfaceStateKindKeyPart(tab)]);
}

function ownerIdFromKey(key: string): string | null {
  try {
    const parsed: unknown = JSON.parse(key);
    return Array.isArray(parsed) && typeof parsed[0] === "string" ? parsed[0] : null;
  } catch {
    return null;
  }
}

export interface WorkbenchSurfaceStore {
  readonly stateCount: number;
  readonly resolvedKindCount: number;
  getState(key: string): WorkbenchSurfaceState | undefined;
  savePdfPosition(key: string, pdf: PdfReadingPosition): void;
  saveImageScale(key: string, imageScale: number): void;
  saveMarkdownScrollY(key: string, y: number): void;
  saveSourcePosition(key: string, source: SourceReadingPosition): void;
  saveHtmlMode(key: string, mode: HtmlViewMode): void;
  reportTabKind(ownerId: string, tab: Tab, kind: WorkbenchResolvedKind): void;
  getTabKind(ownerId: string, tab: Tab): WorkbenchResolvedKind | undefined;
  deleteForTab(ownerId: string, tabId: number): void;
  deleteForOwner(ownerId: string): void;
  pruneOwners(liveThreadIds: ReadonlySet<string>): void;
  trimTo(maxStates: number, maxResolvedKinds: number): void;
  estimatedBytes(): number;
  clear(): void;
}

function evictOverflow<V>(map: Map<string, V>, limit: number): void {
  const cap = Math.max(0, Math.floor(limit));
  while (map.size > cap) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

export function createWorkbenchSurfaceStore(options: WorkbenchSurfaceStoreOptions = {}): WorkbenchSurfaceStore {
  const maxStates = Math.max(1, Math.floor(options.maxStates ?? DEFAULT_MAX_STATES));
  const maxResolvedKinds = Math.max(1, Math.floor(options.maxResolvedKinds ?? DEFAULT_MAX_RESOLVED_KINDS));

  const states = new Map<string, WorkbenchSurfaceState>();
  const resolvedKinds = new Map<string, WorkbenchResolvedKind>();

  const touchState = (key: string, value: WorkbenchSurfaceState) => {
    states.delete(key);
    states.set(key, value);
    evictOverflow(states, maxStates);
  };

  return {
    get stateCount() {
      return states.size;
    },
    get resolvedKindCount() {
      return resolvedKinds.size;
    },

    getState(key) {
      const existing = states.get(key);
      if (!existing) return undefined;
      states.delete(key);
      states.set(key, existing);
      return existing;
    },

    savePdfPosition(key, pdf) {
      if (
        !Number.isFinite(pdf.page) ||
        !Number.isFinite(pdf.total) ||
        !Number.isFinite(pdf.zoom) ||
        pdf.page < 1 ||
        pdf.total < 1 ||
        pdf.zoom <= 0
      ) {
        return;
      }
      touchState(key, { ...states.get(key), pdf });
    },

    saveImageScale(key, imageScale) {
      if (!Number.isFinite(imageScale) || imageScale <= 0) return;
      touchState(key, { ...states.get(key), imageScale });
    },

    saveMarkdownScrollY(key, y) {
      if (!Number.isFinite(y)) return;
      touchState(key, { ...states.get(key), markdownScrollY: Math.max(0, y) });
    },

    saveSourcePosition(key, source) {
      if (!Number.isInteger(source.topLine) || source.topLine < 0) return;
      touchState(key, { ...states.get(key), source });
    },

    saveHtmlMode(key, htmlMode) {
      touchState(key, { ...states.get(key), htmlMode });
    },

    reportTabKind(ownerId, tab, kind) {
      const key = workbenchTabKindKey(ownerId, tab);
      resolvedKinds.delete(key);
      resolvedKinds.set(key, kind);
      evictOverflow(resolvedKinds, maxResolvedKinds);
    },

    getTabKind(ownerId, tab) {
      return resolvedKinds.get(workbenchTabKindKey(ownerId, tab));
    },

    deleteForTab(ownerId, tabId) {
      const prefix = JSON.stringify([ownerId, tabId]).slice(0, -1) + ",";
      for (const key of states.keys()) {
        if (key.startsWith(prefix)) states.delete(key);
      }
      for (const key of resolvedKinds.keys()) {
        if (key.startsWith(prefix)) resolvedKinds.delete(key);
      }
    },

    deleteForOwner(ownerId) {
      const prefix = JSON.stringify([ownerId]).slice(0, -1) + ",";
      for (const key of states.keys()) {
        if (key.startsWith(prefix)) states.delete(key);
      }
      for (const key of resolvedKinds.keys()) {
        if (key.startsWith(prefix)) resolvedKinds.delete(key);
      }
    },

    pruneOwners(liveThreadIds) {
      for (const key of states.keys()) {
        const owner = ownerIdFromKey(key);
        if (owner === null || !liveThreadIds.has(owner)) states.delete(key);
      }
      for (const key of resolvedKinds.keys()) {
        const owner = ownerIdFromKey(key);
        if (owner === null || !liveThreadIds.has(owner)) resolvedKinds.delete(key);
      }
    },

    trimTo(nextMaxStates, nextMaxResolvedKinds) {
      evictOverflow(states, nextMaxStates);
      evictOverflow(resolvedKinds, nextMaxResolvedKinds);
    },

    estimatedBytes() {
      let bytes = states.size * 128 + resolvedKinds.size * 64;
      for (const state of states.values()) bytes += (state.source?.folds.length ?? 0) * 32;
      return bytes;
    },

    clear() {
      states.clear();
      resolvedKinds.clear();
    },
  };
}

const defaultStore = createWorkbenchSurfaceStore();

registerManagedCache({
  name: "workbench.surfaceState",
  estimatedBytes: () => defaultStore.estimatedBytes(),
  onTabClosed: (ownerId, tabId) => defaultStore.deleteForTab(ownerId, tabId),
  onThreadDeleted: (ownerId) => defaultStore.deleteForOwner(ownerId),
  onReset: (liveThreadIds) => {
    if (!liveThreadIds) defaultStore.clear();
    else defaultStore.pruneOwners(liveThreadIds);
  },
  onClear: () => defaultStore.clear(),
  trim: (level) => {
    if (level === "critical") defaultStore.trimTo(8, 16);
    else if (level === "high") defaultStore.trimTo(24, 32);
  },
});

export const getSurfaceState = (key: string): WorkbenchSurfaceState | undefined => defaultStore.getState(key);
export const savePdfReadingPosition = (key: string, pdf: PdfReadingPosition): void =>
  defaultStore.savePdfPosition(key, pdf);
export const saveImageZoomScale = (key: string, imageScale: number): void =>
  defaultStore.saveImageScale(key, imageScale);
export const saveMarkdownScrollY = (key: string, y: number): void => defaultStore.saveMarkdownScrollY(key, y);
export const saveSourcePosition = (key: string, source: SourceReadingPosition): void =>
  defaultStore.saveSourcePosition(key, source);
export const saveHtmlViewMode = (key: string, mode: HtmlViewMode): void => defaultStore.saveHtmlMode(key, mode);
export const reportWorkbenchTabKind = (ownerId: string, tab: Tab, kind: WorkbenchResolvedKind): void =>
  defaultStore.reportTabKind(ownerId, tab, kind);
export const getWorkbenchTabKind = (ownerId: string, tab: Tab): WorkbenchResolvedKind | undefined =>
  defaultStore.getTabKind(ownerId, tab);
export const deleteSurfaceStatesForTab = (ownerId: string, tabId: number): void =>
  defaultStore.deleteForTab(ownerId, tabId);
export const deleteSurfaceStatesForOwner = (ownerId: string): void => defaultStore.deleteForOwner(ownerId);
export const clearAllWorkbenchSurfaceState = (): void => defaultStore.clear();
