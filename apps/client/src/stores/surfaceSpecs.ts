// Single source of truth for workbench surface classification, tab identity, and hidden-slot retention (DIP).
// Pure TS (zero NSH imports, zero dependencies on other stores) so `workbench.ts`, `workbenchSlots.ts`,
// `workbenchSurfaceState.ts`, and `features/workbench/*` form a strict acyclic DAG covered by `node:test`.
import type { ArtifactRef, ResourceRef } from "@suco/protocol/client";

export interface ResourceKey {
  environmentId: string;
  workspaceId: string;
  checkoutId: string | null;
  resource: ResourceRef;
}

export function resourceIdentity(key: ResourceKey): string {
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

type ResourceDestination<K extends ResourceKind = ResourceKind> = K extends ResourceKind
  ? {
      kind: K;
      key: ResourceKey;
      liveRevision?: string;
      line?: number;
      mode?: FileMode;
      manualMode?: FileMode;
      tool?: boolean;
      /** Whether an artifact tab moves on with new deliveries. Unset until the delivered versions are known. */
      followsLatest?: boolean;
    }
  : never;

type Destination =
  | { kind: "external"; previewSessionId: string; name: string; manualMode?: FileMode }
  | { kind: "delegations"; inspectedChildId: string | null }
  | { kind: "child"; targetThreadId: string }
  | { kind: "side"; targetThreadId: string }
  | { kind: "changes" }
  | { kind: "folder"; workspaceId: string; name: string }
  | ResourceDestination;

export type TabRequest = Destination & { sourceThreadId: string };
export type Tab = TabRequest & {
  id: number;
  /** Increments on explicit line links, including repeat clicks on the same line. */
  lineRequestId?: number;
};
export type TabOf<K extends Tab["kind"]> = Extract<Tab, { kind: K }>;
export type TabRequestOf<K extends TabRequest["kind"]> = Extract<TabRequest, { kind: K }>;

/** An artifact's own document, as opposed to a member file inside its bundle. */
export function isArtifactEntry(resource: ResourceRef | null | undefined): resource is ArtifactRef {
  if (!resource || resource.kind !== "artifact_revision") return false;
  return resource.memberPath === undefined || resource.memberPath === resource.entryPath;
}

/** An artifact keeps one tab across its versions. Everything else is matched by its exact resource. */
function tabIdentity(key: ResourceKey): string {
  const r = key.resource;
  if (!isArtifactEntry(r)) return resourceIdentity(key);
  return JSON.stringify([key.environmentId, key.workspaceId, key.checkoutId, r.environmentId, r.kind, r.artifactId]);
}

/** A tab showing an artifact's own document. */
export type ArtifactTab = TabOf<"file" | "image" | "pdf"> & { key: { resource: ArtifactRef } };

export function isArtifactTab(tab: Tab): tab is ArtifactTab {
  return "key" in tab && isArtifactEntry(tab.key.resource);
}

export const SHARED_FILE_SLOT = "workspace-file";
export const SHARED_DELEGATIONS_SLOT = "delegations";
export const SHARED_CHANGES_SLOT = "changes";

export type WorkbenchRetentionClass = "conversation" | "grace-heavy" | "unmount";

/** Runtime-resolved viewer kind reported by `FileArea` / `MediaViewer` / `HtmlSandboxSurface` once loaded. */
export type WorkbenchResolvedKind = "media" | "text" | "binary" | "html_artifact";

/** Single-source preview content classification across slot retention, FileArea, MediaViewer, and HtmlSandboxSurface. */
export type PreviewContentKind = "markdown" | "table" | "image" | "pdf" | "html_artifact" | "binary" | "code";

const MARKDOWN_EXTENSIONS = new Set(["md", "markdown", "mdx"]);
const TABLE_EXTENSIONS = new Set(["csv", "tsv"]);
// Raster image extensions rendered by `ImageViewer`; `.svg` is XML text and intentionally stays `"code"`.
const IMAGE_EXTENSIONS = new Set(["png", "jpg", "jpeg", "gif", "webp", "bmp", "ico", "heic", "avif"]);

export function normalizeMime(mime: string | null | undefined): string {
  if (!mime) return "";
  return mime.split(";", 1)[0]!.trim().toLowerCase();
}

export function lowerExtension(name: string): string {
  const slash = Math.max(name.lastIndexOf("/"), name.lastIndexOf("\\"));
  const base = slash >= 0 ? name.slice(slash + 1) : name;
  const dot = base.lastIndexOf(".");
  return dot > 0 && dot < base.length - 1 ? base.slice(dot + 1).toLowerCase() : "";
}

/** Resolves CSV/TSV delimiter from MIME and filename extension (`text/tab-separated-values` or `.tsv` -> `"\t"`). */
export function tableDelimiterFor(name: string, mime?: string | null): "\t" | "," {
  const normalized = normalizeMime(mime);
  if (normalized === "text/tab-separated-values") return "\t";
  if (normalized === "text/csv") return ",";
  return lowerExtension(name) === "tsv" ? "\t" : ",";
}

/**
 * Strict security boundary: ONLY Host CSP-sandboxed `artifact_revision` entries whose primary MIME is `text/html`
 * (and targeting the entry document, not a non-entry member file) are eligible for `HtmlSandboxSurface`.
 * Ordinary workspace `.html`/`.htm` files NEVER satisfy this predicate and always render as read-only source text.
 */
export function isHtmlArtifactResource(resource: ResourceRef | null | undefined): resource is ArtifactRef {
  return isArtifactEntry(resource) && normalizeMime(resource.mime) === "text/html";
}

export function isHtmlArtifactTab(tab: Tab): tab is ArtifactTab {
  return "key" in tab && isHtmlArtifactResource(tab.key.resource);
}

export interface PreviewClassifyInput {
  readonly name: string;
  readonly mime?: string | null;
  readonly resource?: ResourceRef | null;
  /** Present once `files.read` or `preview.openFile` settles; `undefined` during static pre-load classification. */
  readonly binary?: boolean;
  readonly tabKind?: Tab["kind"];
}

/**
 * Unified preview/file content classifier (SSOT).
 * Replaces separate extension/MIME checks previously duplicated across `workbenchSlots.ts`, `FileArea.tsx`,
 * and `MediaViewer.tsx`.
 */
export function classifyPreviewContent(input: PreviewClassifyInput): PreviewContentKind {
  const mime = normalizeMime(input.mime ?? input.resource?.mime);
  if (isHtmlArtifactResource(input.resource)) return "html_artifact";

  const ext = lowerExtension(input.name);
  if (input.tabKind === "pdf" || mime === "application/pdf") return "pdf";
  if (input.binary !== false && ext === "pdf") return "pdf";

  if (input.tabKind === "image" || (mime.startsWith("image/") && mime !== "image/svg+xml")) return "image";
  if (input.binary === undefined && IMAGE_EXTENSIONS.has(ext)) return "image";

  if (input.binary === true) return "binary";

  if (MARKDOWN_EXTENSIONS.has(ext) || mime.includes("markdown")) return "markdown";
  if (TABLE_EXTENSIONS.has(ext) || mime === "text/csv" || mime === "text/tab-separated-values") return "table";

  return "code";
}

function resourceClassificationName(resource: ResourceRef): string {
  switch (resource.kind) {
    case "artifact_revision":
      return resource.memberPath ?? resource.entryPath;
    case "workspace_file":
      return resource.repoPath || resource.name;
    case "user_input":
      return resource.name;
  }
}

/** Classifies a resource-backed or external workbench tab into its `PreviewContentKind`. */
export function classifyTabPreviewContent(
  tab: Tab,
  overrides?: { name?: string; mime?: string | null; binary?: boolean },
): PreviewContentKind {
  if ("key" in tab) {
    return classifyPreviewContent({
      name: overrides?.name ?? resourceClassificationName(tab.key.resource),
      mime: overrides?.mime ?? tab.key.resource.mime,
      resource: tab.key.resource,
      binary: overrides?.binary,
      tabKind: tab.kind,
    });
  }
  if (tab.kind === "external") {
    return classifyPreviewContent({
      name: overrides?.name ?? tab.name,
      mime: overrides?.mime,
      binary: overrides?.binary,
      tabKind: tab.kind,
    });
  }
  return "code";
}

export function isRichTextPreviewKind(kind: PreviewContentKind): kind is "markdown" | "table" {
  return kind === "markdown" || kind === "table";
}

export function isMediaPreviewKind(kind: PreviewContentKind): kind is "image" | "pdf" {
  return kind === "image" || kind === "pdf";
}

export function defaultFileModeForKind(kind: PreviewContentKind, line?: number): "preview" | "source" {
  if (kind === "html_artifact") return "preview";
  return isRichTextPreviewKind(kind) && !line ? "preview" : "source";
}

export interface FileModeSegmentSpec {
  readonly id: FileMode;
  readonly labelKey: "workbench.preview" | "workbench.table" | "workbench.source" | "workbench.diff";
}

/** Shared mode-switcher descriptors for `FileArea`, `MediaViewer`, and `HtmlSandboxSurface`. */
export function fileModeSegments(
  kind: PreviewContentKind,
  options: { hasDiff?: boolean; isMedia?: boolean } = {},
): FileModeSegmentSpec[] {
  if (kind === "html_artifact") {
    return [
      { id: "preview", labelKey: "workbench.preview" },
      { id: "source", labelKey: "workbench.source" },
    ];
  }
  const media = options.isMedia ?? isMediaPreviewKind(kind);
  const items: FileModeSegmentSpec[] = [];
  if (!media && isRichTextPreviewKind(kind)) {
    items.push({ id: "preview", labelKey: kind === "markdown" ? "workbench.preview" : "workbench.table" });
  }
  items.push({ id: "source", labelKey: media ? "workbench.preview" : "workbench.source" });
  if (options.hasDiff) {
    items.push({ id: "diff", labelKey: "workbench.diff" });
  }
  return items;
}

export type LiveWorkspaceFileTab = Extract<Tab, { kind: "file" }> & {
  key: ResourceKey & { resource: Extract<ResourceRef, { kind: "workspace_file" }> };
};

export type LiveWorkspaceFileRequest = Extract<TabRequest, { kind: "file" }> & {
  key: ResourceKey & { resource: Extract<ResourceRef, { kind: "workspace_file" }> };
};

/** True for a live workspace file tab/request (no digest / liveRevision) that shares the singleton `SHARED_FILE_SLOT`. */
export function isLiveWorkspaceFileTab(tab: Tab): tab is LiveWorkspaceFileTab;
export function isLiveWorkspaceFileTab(tab: TabRequest): tab is LiveWorkspaceFileRequest;
export function isLiveWorkspaceFileTab(tab: Tab | TabRequest): boolean {
  return (
    tab.kind === "file" && !tab.liveRevision && tab.key.resource.kind === "workspace_file" && !tab.key.resource.digest
  );
}

function uniqueSlotKey(ownerId: string, tab: Tab, convId: string | null): string {
  // `HtmlSandboxSurface` loads another version in place. The other viewers read their resource once.
  const mountedRevision =
    "key" in tab && tab.key.resource.kind === "artifact_revision" && !isHtmlArtifactTab(tab)
      ? tab.key.resource.revisionId
      : null;
  return JSON.stringify([
    ownerId,
    tab.id,
    convId,
    tab.sourceThreadId,
    "key" in tab ? tab.line : null,
    "key" in tab ? tab.mode : null,
    "liveRevision" in tab ? (tab.liveRevision ?? null) : null,
    mountedRevision,
  ]);
}

function fileRetentionClass(tab: TabOf<"file">, resolvedKind?: WorkbenchResolvedKind): WorkbenchRetentionClass {
  if (resolvedKind === "media" || resolvedKind === "html_artifact") return "unmount";
  const contentKind = classifyTabPreviewContent(tab);
  if (contentKind === "html_artifact" || contentKind === "pdf" || contentKind === "image") return "unmount";
  if (contentKind === "markdown") {
    const effectiveMode = tab.manualMode ?? tab.mode;
    return effectiveMode === "source" || effectiveMode === "diff" ? "grace-heavy" : "unmount";
  }
  return "grace-heavy";
}

function externalRetentionClass(tab: TabOf<"external">, resolvedKind?: WorkbenchResolvedKind): WorkbenchRetentionClass {
  if (resolvedKind === "media" || resolvedKind === "html_artifact") return "unmount";
  const contentKind = classifyTabPreviewContent(tab);
  if (contentKind === "pdf" || contentKind === "image") return "unmount";
  if (contentKind === "markdown") {
    return tab.manualMode === "source" || tab.manualMode === "diff" ? "grace-heavy" : "unmount";
  }
  return "grace-heavy";
}

export interface SurfaceSpec<K extends Tab["kind"] = Tab["kind"]> {
  readonly kind: K;
  readonly retentionClass: (tab: TabOf<K>, resolvedKind?: WorkbenchResolvedKind) => WorkbenchRetentionClass;
  readonly slotKey: (ownerId: string, tab: TabOf<K>) => string;
  readonly conversationId: (tab: TabOf<K>) => string | null;
  readonly supportsFileMode: boolean;
  readonly keepsFileTree: boolean;
  readonly allowsPreviewTab: boolean;
  readonly matchesRequest: (existing: TabOf<K>, request: TabRequestOf<K>) => boolean;
  readonly canReuseInstance: (existing: TabOf<K>, request: TabRequestOf<K>) => boolean;
  readonly pruneTargetThreadId: (tab: TabOf<K>) => string | null;
  readonly resetOnPrune: boolean;
  /** Resource-scoped key segment for `workbenchSurfaceState` runtime kind tracking (never a shared slot key). */
  readonly stateKindKeyPart: (tab: TabOf<K>) => string;
}

export const SURFACE_SPECS = {
  file: {
    kind: "file",
    retentionClass: fileRetentionClass,
    slotKey: (ownerId, tab) => (isLiveWorkspaceFileTab(tab) ? SHARED_FILE_SLOT : uniqueSlotKey(ownerId, tab, null)),
    conversationId: () => null,
    supportsFileMode: true,
    keepsFileTree: true,
    allowsPreviewTab: true,
    matchesRequest: (existing, request) => tabIdentity(existing.key) === tabIdentity(request.key),
    canReuseInstance: () => true,
    pruneTargetThreadId: (tab) => tab.sourceThreadId,
    resetOnPrune: false,
    stateKindKeyPart: (tab) => resourceIdentity(tab.key),
  },
  image: {
    kind: "image",
    retentionClass: () => "unmount",
    slotKey: (ownerId, tab) => uniqueSlotKey(ownerId, tab, null),
    conversationId: () => null,
    supportsFileMode: true,
    keepsFileTree: false,
    allowsPreviewTab: true,
    matchesRequest: (existing, request) => tabIdentity(existing.key) === tabIdentity(request.key),
    canReuseInstance: () => true,
    pruneTargetThreadId: (tab) => tab.sourceThreadId,
    resetOnPrune: false,
    stateKindKeyPart: (tab) => resourceIdentity(tab.key),
  },
  pdf: {
    kind: "pdf",
    retentionClass: () => "unmount",
    slotKey: (ownerId, tab) => uniqueSlotKey(ownerId, tab, null),
    conversationId: () => null,
    supportsFileMode: true,
    keepsFileTree: false,
    allowsPreviewTab: true,
    matchesRequest: (existing, request) => tabIdentity(existing.key) === tabIdentity(request.key),
    canReuseInstance: () => true,
    pruneTargetThreadId: (tab) => tab.sourceThreadId,
    resetOnPrune: false,
    stateKindKeyPart: (tab) => resourceIdentity(tab.key),
  },
  external: {
    kind: "external",
    retentionClass: externalRetentionClass,
    slotKey: (ownerId, tab) => uniqueSlotKey(ownerId, tab, null),
    conversationId: () => null,
    supportsFileMode: true,
    keepsFileTree: false,
    allowsPreviewTab: false,
    matchesRequest: (existing, request) => existing.previewSessionId === request.previewSessionId,
    canReuseInstance: () => true,
    pruneTargetThreadId: (tab) => tab.sourceThreadId,
    resetOnPrune: false,
    stateKindKeyPart: (tab) => `external:${tab.previewSessionId}`,
  },
  folder: {
    kind: "folder",
    retentionClass: () => "unmount",
    slotKey: (ownerId, tab) => uniqueSlotKey(ownerId, tab, null),
    conversationId: () => null,
    supportsFileMode: false,
    keepsFileTree: true,
    allowsPreviewTab: false,
    matchesRequest: (existing, request) => existing.workspaceId === request.workspaceId,
    canReuseInstance: () => true,
    pruneTargetThreadId: (tab) => tab.sourceThreadId,
    resetOnPrune: false,
    stateKindKeyPart: (tab) => `folder:${tab.workspaceId}`,
  },
  delegations: {
    kind: "delegations",
    retentionClass: (tab) => (tab.inspectedChildId !== null ? "conversation" : "unmount"),
    slotKey: (ownerId, tab) =>
      tab.inspectedChildId === null ? SHARED_DELEGATIONS_SLOT : uniqueSlotKey(ownerId, tab, tab.inspectedChildId),
    conversationId: (tab) => tab.inspectedChildId,
    supportsFileMode: false,
    keepsFileTree: false,
    allowsPreviewTab: false,
    matchesRequest: () => true,
    canReuseInstance: () => true,
    pruneTargetThreadId: (tab) => tab.inspectedChildId,
    resetOnPrune: true,
    stateKindKeyPart: () => "delegations",
  },
  child: {
    kind: "child",
    retentionClass: () => "conversation",
    slotKey: (ownerId, tab) => uniqueSlotKey(ownerId, tab, tab.targetThreadId),
    conversationId: (tab) => tab.targetThreadId,
    supportsFileMode: false,
    keepsFileTree: false,
    allowsPreviewTab: false,
    matchesRequest: (existing, request) => existing.targetThreadId === request.targetThreadId,
    canReuseInstance: () => true,
    pruneTargetThreadId: (tab) => tab.targetThreadId,
    resetOnPrune: false,
    stateKindKeyPart: (tab) => `child:${tab.targetThreadId}`,
  },
  side: {
    kind: "side",
    retentionClass: () => "conversation",
    slotKey: (ownerId, tab) => uniqueSlotKey(ownerId, tab, tab.targetThreadId),
    conversationId: (tab) => tab.targetThreadId,
    supportsFileMode: false,
    keepsFileTree: false,
    allowsPreviewTab: false,
    matchesRequest: () => true,
    canReuseInstance: (existing, request) => existing.targetThreadId === request.targetThreadId,
    pruneTargetThreadId: (tab) => tab.targetThreadId,
    resetOnPrune: false,
    stateKindKeyPart: (tab) => `side:${tab.targetThreadId}`,
  },
  changes: {
    kind: "changes",
    retentionClass: () => "grace-heavy",
    slotKey: () => SHARED_CHANGES_SLOT,
    conversationId: () => null,
    supportsFileMode: false,
    keepsFileTree: false,
    allowsPreviewTab: false,
    matchesRequest: () => true,
    canReuseInstance: (existing, request) => existing.sourceThreadId === request.sourceThreadId,
    pruneTargetThreadId: (tab) => tab.sourceThreadId,
    resetOnPrune: false,
    stateKindKeyPart: () => "changes",
  },
} as const satisfies { [K in Tab["kind"]]: SurfaceSpec<K> };

type AnySurfaceSpec = SurfaceSpec<Tab["kind"]>;

function specForKind(kind: Tab["kind"]): AnySurfaceSpec {
  return SURFACE_SPECS[kind] as unknown as AnySurfaceSpec;
}

export function surfaceRetentionClass(tab: Tab, resolvedKind?: WorkbenchResolvedKind): WorkbenchRetentionClass {
  return specForKind(tab.kind).retentionClass(tab, resolvedKind);
}

export function surfaceSlotKey(ownerId: string, tab: Tab): string {
  return specForKind(tab.kind).slotKey(ownerId, tab);
}

export function isSharedWorkbenchSlot(slotKey: string): boolean {
  return slotKey === SHARED_FILE_SLOT || slotKey === SHARED_DELEGATIONS_SLOT || slotKey === SHARED_CHANGES_SLOT;
}

export function surfaceConversationId(tab: Tab | undefined): string | null {
  return tab ? specForKind(tab.kind).conversationId(tab) : null;
}

export function surfaceSupportsFileMode(tab: Tab | TabRequest): boolean {
  return specForKind(tab.kind).supportsFileMode;
}

export function surfaceKeepsFileTree(tab: Tab | TabRequest): boolean {
  return specForKind(tab.kind).keepsFileTree;
}

export function surfaceAllowsPreviewTab(request: TabRequest): boolean {
  return specForKind(request.kind).allowsPreviewTab;
}

export function surfaceMatchesRequest(existing: Tab, request: TabRequest): boolean {
  if (existing.kind !== request.kind) return false;
  return specForKind(existing.kind).matchesRequest(existing, request);
}

export function surfaceCanReuseInstance(existing: Tab, request: TabRequest): boolean {
  if (existing.kind !== request.kind) return false;
  return specForKind(existing.kind).canReuseInstance(existing, request);
}

export function surfacePruneTargetThreadId(tab: Tab): string | null {
  return specForKind(tab.kind).pruneTargetThreadId(tab);
}

export function surfaceResetsOnPrune(tab: Tab): boolean {
  return specForKind(tab.kind).resetOnPrune;
}

export function surfaceStateKindKeyPart(tab: Tab): string {
  return specForKind(tab.kind).stateKindKeyPart(tab);
}
