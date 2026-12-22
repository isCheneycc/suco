// Lightweight serializable state for workbench media viewers that unmount immediately when hidden
// (PDF page/zoom, image zoom scale, and per-tab/resource runtime-resolved viewer kind for retention classification).
// Stores ONLY plain numbers/strings — never WebView, Image, Blob URL, or preview grant references.
// Pure TS (no NSH imports) so `node:test` covers every eviction and cleanup invariant directly.
import { resourceIdentity, type Tab } from "./workbench.ts";

export interface PdfReadingPosition {
  readonly page: number;
  readonly total: number;
  readonly zoom: number;
}

export interface MediaViewState {
  readonly pdf?: PdfReadingPosition;
  readonly imageScale?: number;
}

/** Runtime-resolved viewer kind reported by `FileArea` / `MediaViewer` once `files.read` / `preview.openFile` settles. */
export type WorkbenchResolvedKind = "media" | "text" | "binary";

const MAX_MEDIA_STATES = 32;
const MAX_RESOLVED_KINDS = 64;

const mediaStates = new Map<string, MediaViewState>();
const resolvedTabKinds = new Map<string, WorkbenchResolvedKind>();

function touchMediaState(key: string, value: MediaViewState): void {
  mediaStates.delete(key);
  mediaStates.set(key, value);
  while (mediaStates.size > MAX_MEDIA_STATES) {
    const oldest = mediaStates.keys().next().value;
    if (oldest === undefined) break;
    mediaStates.delete(oldest);
  }
}

/** Builds a stable persistence key scoped to `(ownerId, tabId, sourceKey)` (e.g. resource identity + revision). */
export function mediaStateKey(ownerId: string, tabId: number, sourceKey: string): string {
  return JSON.stringify([ownerId, tabId, sourceKey]);
}

/**
 * Builds a resource-specific identity key for runtime viewer-kind classification (never the shared
 * `"workspace-file"` slot key, so switching files inside a shared slot cannot leak a prior file's kind).
 */
export function workbenchTabKindKey(ownerId: string, tab: Tab): string {
  const resourcePart =
    "key" in tab ? resourceIdentity(tab.key) : tab.kind === "external" ? `external:${tab.previewSessionId}` : tab.kind;
  return JSON.stringify([ownerId, tab.id, resourcePart]);
}

export function getMediaViewState(key: string): MediaViewState | undefined {
  const existing = mediaStates.get(key);
  if (!existing) return undefined;
  mediaStates.delete(key);
  mediaStates.set(key, existing);
  return existing;
}

export function savePdfReadingPosition(key: string, pdf: PdfReadingPosition): void {
  const prev = mediaStates.get(key);
  touchMediaState(key, { ...prev, pdf });
}

export function saveImageZoomScale(key: string, imageScale: number): void {
  if (!Number.isFinite(imageScale) || imageScale <= 0) return;
  const prev = mediaStates.get(key);
  touchMediaState(key, { ...prev, imageScale });
}

/** Removes persisted media positions and resolved viewer kinds belonging to a closed tab of `ownerId`. */
export function deleteMediaStatesForTab(ownerId: string, tabId: number): void {
  const prefix = JSON.stringify([ownerId, tabId]).slice(0, -1) + ",";
  for (const key of mediaStates.keys()) {
    if (key.startsWith(prefix)) mediaStates.delete(key);
  }
  for (const key of resolvedTabKinds.keys()) {
    if (key.startsWith(prefix)) resolvedTabKinds.delete(key);
  }
}

/** Removes persisted media positions and resolved viewer kinds belonging to a deleted owner thread. */
export function deleteMediaStatesForOwner(ownerId: string): void {
  const prefix = JSON.stringify([ownerId]).slice(0, -1) + ",";
  for (const key of mediaStates.keys()) {
    if (key.startsWith(prefix)) mediaStates.delete(key);
  }
  for (const key of resolvedTabKinds.keys()) {
    if (key.startsWith(prefix)) resolvedTabKinds.delete(key);
  }
}

/** Reports the actual runtime viewer kind resolved for `(ownerId, tab)` (DIP for retention policy). */
export function reportWorkbenchTabKind(ownerId: string, tab: Tab, kind: WorkbenchResolvedKind): void {
  const key = workbenchTabKindKey(ownerId, tab);
  resolvedTabKinds.delete(key);
  resolvedTabKinds.set(key, kind);
  while (resolvedTabKinds.size > MAX_RESOLVED_KINDS) {
    const oldest = resolvedTabKinds.keys().next().value;
    if (oldest === undefined) break;
    resolvedTabKinds.delete(oldest);
  }
}

export function getWorkbenchTabKind(ownerId: string, tab: Tab): WorkbenchResolvedKind | undefined {
  return resolvedTabKinds.get(workbenchTabKindKey(ownerId, tab));
}

export function clearAllWorkbenchMediaState(): void {
  mediaStates.clear();
  resolvedTabKinds.clear();
}
