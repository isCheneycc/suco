// Pure TS shared rules for unified inline image preview: raster extension classification, safe local
// relative image path validation, and pre-grouping Markdown AST reading-order gallery collection.
// Zero NSH imports so `node:test` can cover all rules directly.
import {
  assetIdentityOf,
  parseAssetLocator,
  resourceKey,
  type AssetLocator,
  type ContentTarget,
  type FailedAssetBinding,
  type InlineAssetBinding,
  type ResolvedAssetItem,
  type ResourceRef,
} from "@suco/protocol/client";
import { isSupportedImageMime } from "@suco/shared";
import { resolveAssetSync } from "./assets.ts";
import {
  ASSET_CARD_NODE,
  ASSET_CHIP_NODE,
  FILE_REF_NODE,
  isExternalWebUrl,
  isHostFilePath,
  linkTarget,
  type DocBlock,
  type DocCustomNode,
  type DocInline,
  type MarkdownDocument,
} from "./fileLinks.ts";

/**
 * Canonical image identity across `user_input`, pinned/unpinned `workspace_file`, and `artifact_revision`.
 * Normalizes `artifact_revision` member selection (`filePath ?? ref.memberPath ?? ref.entryPath`) so distinct
 * members of the same revision never collide while identical members share measurements and thumbnails.
 */
export function imageAssetKey(ref: ResourceRef, filePath?: string): string {
  if (ref.kind !== "artifact_revision") return assetIdentityOf(ref);
  const member = filePath ?? ref.memberPath ?? ref.entryPath;
  return JSON.stringify([resourceKey(ref), member]);
}

/**
 * Raster and common binary image extensions that route into Suco's unified image preview flow
 * and are eligible for automatic `openWithSystem` fallback when oversized (>20 MiB) or unsupported.
 * Explicitly excludes `.svg` (handled as source/Workbench in workspace or editor outside) and all
 * executable/document formats (`.command`, `.app`, `.sh`, `.html`, `.pdf`, etc.).
 */
const LOCAL_IMAGE_EXTENSIONS: ReadonlySet<string> = new Set([
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "heic",
  "heif",
  "avif",
  "bmp",
  "tif",
  "tiff",
  "ico",
  "icns",
  "psd",
]);

function pathBasename(path: string): string {
  if (!path || path.endsWith("/") || path.endsWith("\\")) return "";
  const slash = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  return slash >= 0 ? path.slice(slash + 1) : path;
}

/** Returns the lowercase file extension without leading dot, or `null` for directories, dotfiles, and extensionless names. */
function pathExtension(path: string): string | null {
  const base = pathBasename(path);
  const dot = base.lastIndexOf(".");
  if (dot <= 0 || dot === base.length - 1) return null;
  return base.slice(dot + 1).toLowerCase();
}

/** True when `path` ends with `.svg` (case-insensitive, excluding `.svg` dotfiles or directories). */
function isSvgPath(path: string): boolean {
  return pathExtension(path) === "svg";
}

/**
 * True when `path` (with no `:line` target) names a raster/binary image file eligible for unified
 * image preview. Files with a line anchor (`a.png:10`) and `.svg` files return `false`.
 */
export function isLocalImageFilePath(path: string, line?: number): boolean {
  if (line !== undefined) return false;
  const ext = pathExtension(path);
  return ext !== null && LOCAL_IMAGE_EXTENSIONS.has(ext);
}

/**
 * True when a `FILE_REF_NODE` represents a local image candidate:
 * - No `:line` anchor and never `.svg`
 * - Either has a raster image extension, or (`media === true` from Markdown image syntax AND has no file extension
 *   so magic-byte sniffing can inspect extensionless captures without pulling in `.pdf` or `.command` targets).
 */
export function isLocalFileRefImageCandidate(path: string, line: number | undefined, media: boolean): boolean {
  if (line !== undefined || !path || isSvgPath(path) || isExternalWebUrl(path)) return false;
  if (isLocalImageFilePath(path)) return true;
  return media && pathExtension(path) === null;
}

/**
 * True when Markdown image syntax (`media === true`) explicitly points to a non-image extension
 * (such as `![alt](evil.command)` or `![alt](report.pdf)`), excluding `.svg` and extensionless paths.
 * Used by both `FileRefNodeView` and `MarkdownAsset` to reject non-image media uniformly without
 * falling through to ordinary file launch or unnecessary native reads.
 */
export function isNonImageMediaTarget(path: string, line: number | undefined, media: boolean): boolean {
  if (!media || line !== undefined || !path || isSvgPath(path) || isExternalWebUrl(path)) return false;
  return pathExtension(path) !== null && !isLocalImageFilePath(path);
}

/**
 * Strict final-launch authorization before handing a local file to macOS's default application
 * (`openWithSystem`): requires BOTH the entry path AND the canonical physical target (`resolvedPath`)
 * to have an allowed raster image extension (failing closed when `resolvedPath` is null/unknown,
 * preventing symlinks like `latest.png -> evil.command` or unreadable targets from launching).
 */
export function canOpenImageWithSystem(entryPath: string, line?: number, resolvedPath?: string | null): boolean {
  if (!isLocalImageFilePath(entryPath, line)) return false;
  if (typeof resolvedPath !== "string" || !isLocalImageFilePath(resolvedPath)) {
    return false;
  }
  return true;
}

function resolveSyncInContext(context: MessageGalleryContext, raw: string, loc?: AssetLocator) {
  if (!context.threadId) return null;
  return resolveAssetSync(
    {
      threadId: context.threadId,
      turnId: context.turnId,
      workspacePath: context.workspacePath,
      assetWorkspaceId: context.assetWorkspaceId,
      recordedOnly: context.recordedOnly,
      resources: context.resources,
      assetTargets: context.assetTargets,
      inlineAssets: context.inlineAssets,
      failedAssets: context.failedAssets,
      assetBindingTruncated: context.assetBindingTruncated,
      raw,
      streaming: context.streaming,
    },
    loc,
  );
}

/**
 * Synchronously resolves an explicit link URL against persisted message asset bindings (for native
 * `link` nodes wrapping images like `[![thumb](small.png)](large.png)` so direct clicks reuse the
 * exact same immutable snapshot as gallery navigation).
 */
export function resolveBoundMessageImageLink(
  context: MessageGalleryContext,
  rawUrl: string,
): { readonly ref: ResourceRef; readonly mime: string; readonly filePath?: string } | null {
  if (context.pendingDelivery || !rawUrl || rawUrl.startsWith("suco://")) return null;
  const target = linkTarget(rawUrl);
  if (!target || target.line !== undefined || isSvgPath(target.path)) return null;
  const synced = resolveSyncInContext(context, rawUrl);
  if (synced?.kind !== "resolved" || !isSupportedImageMime(synced.mime)) return null;
  return { ref: synced.ref, mime: synced.mime, ...(synced.filePath ? { filePath: synced.filePath } : {}) };
}

function isSafeRelativePath(path: string): boolean {
  if (!path || path.startsWith("/") || path.startsWith("~") || path.endsWith("/")) return false;
  if (/[\\\p{Cc}]/u.test(path)) return false;
  return !path.split("/").includes("..");
}

/**
 * True when `raw` parses via `linkTarget` to a safe, line-less relative path with a raster image
 * extension (used to let `MarkdownAsset` recover workspace >20 MiB images from `outside_scope`).
 */
export function isSafeRelativeImageTarget(raw: string): boolean {
  const target = linkTarget(raw);
  if (!target || target.line !== undefined) return false;
  return isSafeRelativePath(target.path) && isLocalImageFilePath(target.path);
}

/** Matches loopback `127.0.0.1` URLs that the desktop preview can load directly. */
export const isPreviewableLoopbackUrl = (url: string): boolean => /^http:\/\/127\.0\.0\.1(:\d+)?\//.test(url);

/** Matches direct raster image URLs (`http(s)://...png|jpg|jpeg|gif|webp`). */
export const isRasterImageUrl = (url: string): boolean => /^[a-z]+:\/\/[^?#]+\.(png|jpe?g|gif|webp)([?#]|$)/i.test(url);

function normalizeLocalImagePathKey(path: string): string {
  return path.replace(/^(?:\.\/)+/, "");
}

/** Encodes each path segment of a workspace `repoPath` so `assets.resolve` preserves `%`, `#`, `:`, and spaces. */
export function encodeWorkspaceAssetTarget(repoPath: string): string {
  return repoPath.split("/").map(encodeURIComponent).join("/");
}

function fileNameFromImageTarget(raw: string, fallback = ""): string {
  const clean = raw.split(/[?#]/)[0] ?? raw;
  const base = pathBasename(clean);
  if (!base) return fallback || raw;
  try {
    return decodeURIComponent(base) || fallback || raw;
  } catch {
    return base || fallback || raw;
  }
}

export interface LocalImagePreloaded {
  readonly absolutePath: string;
  readonly resolvedPath?: string | null;
  readonly blobUrl: string;
  readonly mime: string;
  readonly size: number;
}

export type MessageGallerySlot =
  | {
      readonly kind: "bound";
      readonly rawUrl?: string;
      readonly attachment: ResourceRef;
      readonly filePath?: string;
      readonly mime: string;
      readonly live?: ContentTarget["live"];
      readonly tool?: boolean;
      readonly threadId?: string;
      readonly ticketUrl?: string;
      readonly ticketExpiresAt?: number;
    }
  | {
      readonly kind: "asset_locator";
      readonly rawUrl: string;
      readonly name: string;
      readonly threadId?: string;
      readonly previewThreadId?: string;
      readonly turnId?: string;
    }
  | {
      readonly kind: "local_path";
      readonly rawUrl: string;
      readonly rawPath: string;
      readonly name: string;
      readonly threadId?: string;
      readonly previewThreadId?: string;
      readonly turnId?: string;
      readonly preloaded?: LocalImagePreloaded;
    }
  | {
      readonly kind: "url";
      readonly rawUrl: string;
      readonly src: string;
      readonly name: string;
    };

export interface MessageGalleryContext {
  readonly threadId?: string;
  readonly previewThreadId?: string;
  readonly resolveThreadId?: string;
  readonly turnId?: string;
  readonly workspacePath?: string | null;
  readonly assetWorkspaceId?: string;
  readonly recordedOnly?: boolean;
  readonly streaming?: boolean;
  readonly pendingDelivery?: boolean;
  readonly resources?: readonly ResourceRef[];
  readonly assetTargets?: readonly string[];
  readonly inlineAssets?: readonly InlineAssetBinding[];
  readonly failedAssets?: readonly FailedAssetBinding[];
  readonly assetBindingTruncated?: boolean;
  /**
   * Optional synchronous cache peek for streaming `suco://` assets already resolved in the current view
   * (zero I/O; never consulted for unbound immutable locators once finalized).
   */
  readonly peekResolvedAsset?: (rawUrl: string) => ResolvedAssetItem | null;
}

function inlineLinkLabel(content: readonly DocInline[]): string {
  let out = "";
  for (const child of content) {
    switch (child.type) {
      case "text":
      case "keyboard":
        out += child.text;
        break;
      case "code":
        out += child.code;
        break;
      case "image":
        out += child.alt?.trim() || fileNameFromImageTarget(child.src);
        break;
      case "custom":
        out += child.content ? inlineLinkLabel(child.content) : (child.text ?? "");
        break;
      default:
        if ("content" in child && Array.isArray(child.content)) out += inlineLinkLabel(child.content);
        break;
    }
  }
  return out.trim();
}

/**
 * Walks a pre-grouping `MarkdownDocument` in reading order (including nested blockquotes, lists,
 * tables, details, custom containers, and footnotes) and collects a deduplicated sequence of image
 * gallery slots without performing any filesystem or network I/O.
 */
export function collectMessageGallery(
  doc: MarkdownDocument | undefined,
  context: MessageGalleryContext,
): MessageGallerySlot[] {
  if (!doc) return [];

  const slots: MessageGallerySlot[] = [];
  const seen = new Set<string>();
  const previewThreadId = context.previewThreadId ?? context.threadId;
  const liveThreadId = "resolveThreadId" in context ? context.resolveThreadId : context.threadId;

  const resolveBoundSync = (raw: string, loc?: AssetLocator) =>
    context.pendingDelivery ? null : resolveSyncInContext(context, raw, loc);

  const addBound = (
    rawUrl: string,
    ref: ResourceRef,
    mime: string,
    filePath?: string,
    live?: ContentTarget["live"],
  ): boolean => {
    if (!isSupportedImageMime(mime)) return false;
    const key = `bound:${imageAssetKey(ref, filePath)}`;
    if (!seen.has(key)) {
      seen.add(key);
      slots.push({
        kind: "bound",
        rawUrl,
        attachment: ref,
        ...(filePath ? { filePath } : {}),
        ...(live ? { live } : {}),
        mime,
        tool: true,
        threadId: previewThreadId,
      });
    }
    return true;
  };

  const addAssetLocator = (rawUrl: string, path: string, label?: string): boolean => {
    if (context.recordedOnly || context.pendingDelivery || !liveThreadId || !isLocalImageFilePath(path)) return false;
    const key = `asset:${rawUrl}`;
    if (!seen.has(key)) {
      seen.add(key);
      const name = label?.trim() || fileNameFromImageTarget(path, rawUrl);
      slots.push({
        kind: "asset_locator",
        rawUrl,
        name,
        threadId: liveThreadId,
        previewThreadId,
        turnId: context.turnId,
      });
    }
    return true;
  };

  const addLocalPath = (rawUrl: string, rawPath: string, label?: string): boolean => {
    if (context.recordedOnly || !liveThreadId) return false;
    if (!isHostFilePath(rawPath) && !isSafeRelativePath(rawPath)) return false;
    const key = `local:${normalizeLocalImagePathKey(rawPath)}`;
    if (!seen.has(key)) {
      seen.add(key);
      const name = label?.trim() || fileNameFromImageTarget(rawPath, rawUrl);
      slots.push({
        kind: "local_path",
        rawUrl,
        rawPath,
        name,
        threadId: liveThreadId,
        previewThreadId,
        turnId: context.turnId,
      });
    }
    return true;
  };

  const addLoopbackUrl = (rawUrl: string, label?: string): boolean => {
    if (!isPreviewableLoopbackUrl(rawUrl) || !isRasterImageUrl(rawUrl)) return false;
    const key = `url:${rawUrl}`;
    if (!seen.has(key)) {
      seen.add(key);
      const name = label?.trim() || fileNameFromImageTarget(rawUrl, rawUrl);
      slots.push({ kind: "url", rawUrl, src: rawUrl, name });
    }
    return true;
  };

  const handleAssetCandidate = (
    rawUrl: string,
    label: string | undefined,
    allowNonExtensionImage: boolean,
  ): boolean => {
    if (!rawUrl) return false;
    if (rawUrl.startsWith("suco://")) {
      const loc = parseAssetLocator(rawUrl, { streaming: context.streaming });
      const synced = resolveBoundSync(rawUrl, loc);
      if (synced?.kind === "resolved") {
        return addBound(rawUrl, synced.ref, synced.mime, synced.filePath);
      }
      // Enforce closed binding for finalized immutable locators and persisted failures.
      if (synced?.kind === "error") return false;
      if (loc.kind === "suco_workspace" && !loc.digest) {
        return addAssetLocator(rawUrl, loc.path, label);
      }
      if (context.streaming && loc.kind !== "incomplete_stream" && loc.kind !== "invalid") {
        const peeked = context.peekResolvedAsset?.(rawUrl);
        if (peeked?.kind === "resolved") {
          const live =
            peeked.ref.kind === "workspace_file" && peeked.revision
              ? { workspaceId: peeked.ref.workspaceId, revision: peeked.revision }
              : undefined;
          return addBound(rawUrl, peeked.ref, peeked.mime, peeked.filePath, live);
        }
      }
      return false;
    }
    if (isExternalWebUrl(rawUrl)) {
      return addLoopbackUrl(rawUrl, label);
    }
    const target = linkTarget(rawUrl);
    if (!target || target.line !== undefined || isSvgPath(target.path)) return false;
    const synced = resolveBoundSync(rawUrl);
    if (synced?.kind === "resolved") {
      return addBound(rawUrl, synced.ref, synced.mime, synced.filePath);
    }
    if (isLocalImageFilePath(target.path) || (allowNonExtensionImage && pathExtension(target.path) === null)) {
      return addLocalPath(rawUrl, target.path, label);
    }
    return false;
  };

  const handleFileRef = (node: DocCustomNode) => {
    const attrs = node.attributes ?? {};
    const line = attrs.line && attrs.line !== "" ? Number(attrs.line) : undefined;
    if (line !== undefined) return;
    const rawPath = attrs.path ?? node.text ?? "";
    if (!rawPath) return;
    const rawUrl = attrs.rawUrl ?? rawPath;
    if (isExternalWebUrl(rawUrl)) {
      addLoopbackUrl(rawUrl, node.text);
      return;
    }
    if (rawUrl.startsWith("suco://")) {
      if (!context.pendingDelivery) handleAssetCandidate(rawUrl, node.text, false);
      return;
    }
    if (!isSvgPath(rawPath)) {
      const synced = resolveBoundSync(rawUrl);
      if (synced?.kind === "resolved" && addBound(rawUrl, synced.ref, synced.mime, synced.filePath)) {
        return;
      }
    }
    if (!isLocalFileRefImageCandidate(rawPath, line, attrs.media === "1")) return;
    addLocalPath(rawUrl, rawPath, node.text);
  };

  const handleCustomNode = (node: DocCustomNode) => {
    if (node.name === ASSET_CARD_NODE || node.name === ASSET_CHIP_NODE) {
      if (!context.pendingDelivery) {
        handleAssetCandidate(node.attributes?.rawUrl ?? "", node.text, false);
      }
      return;
    }
    if (node.name === FILE_REF_NODE) {
      handleFileRef(node);
      return;
    }
    if (node.content) walkInlines(node.content);
    if (node.children) walkBlocks(node.children);
  };

  const walkInlines = (inlines: readonly DocInline[]) => {
    for (const node of inlines) {
      switch (node.type) {
        case "image":
          handleAssetCandidate(node.src, node.alt, true);
          break;
        case "link": {
          // Native links wrapping an image (`[![thumb](small.png)](suco://...)`) are non-interactive in
          // `pressLink` and excluded from Host `presentedAssets`; only promote non-`suco:` image destinations
          // (such as `[![thumb](small.png)](large.png)` or loopback image URLs).
          if (!node.url.startsWith("suco://")) {
            const label = inlineLinkLabel(node.content) || undefined;
            if (handleAssetCandidate(node.url, label, false)) break;
          }
          walkInlines(node.content);
          break;
        }
        case "custom":
          handleCustomNode(node);
          break;
        case "strong":
        case "emphasis":
        case "strikethrough":
        case "underline":
        case "superscript":
        case "subscript":
        case "small":
        case "highlight":
        case "textStyle":
          walkInlines(node.content);
          break;
        default:
          break;
      }
    }
  };

  const walkBlocks = (blocks: readonly DocBlock[]) => {
    for (const block of blocks) {
      switch (block.type) {
        case "paragraph":
        case "heading":
          walkInlines(block.content);
          break;
        case "blockquote":
          walkBlocks(block.children);
          break;
        case "list":
          for (const item of block.items) walkBlocks(item.children);
          break;
        case "table":
          for (const cell of block.head) walkInlines(cell.content);
          if (block.rows) {
            for (const row of block.rows) {
              for (const cell of row) walkInlines(cell.content);
            }
          }
          break;
        case "details":
          walkInlines(block.summary);
          walkBlocks(block.children);
          break;
        case "custom":
          handleCustomNode(block);
          break;
        case "codeBlock":
        case "math":
        case "rule":
          break;
      }
    }
  };

  walkBlocks(doc.blocks);
  if (doc.footnotes) {
    for (const footnote of doc.footnotes) walkBlocks(footnote.children);
  }
  return slots;
}

export interface OpenedMessageGalleryMatch {
  readonly rawUrl?: string;
  readonly rawPath?: string;
  readonly slot: MessageGallerySlot;
}

/**
 * Locates the clicked image inside `slots` (matching by canonical `imageAssetKey`, `rawUrl`,
 * normalized local path, workspace asset URI path, or direct URL) and replaces that slot in-place
 * with the hydrated/preloaded `match.slot`, preserving reading order and `PreviewOrigin` identity.
 * Appends when absent.
 */
export function buildOpenedMessageGallery(
  slots: readonly MessageGallerySlot[],
  match: OpenedMessageGalleryMatch,
): { readonly slots: readonly MessageGallerySlot[]; readonly index: number } {
  const next = slots.slice();
  const targetAssetKey =
    match.slot.kind === "bound" ? imageAssetKey(match.slot.attachment, match.slot.filePath) : undefined;

  let foundIndex = -1;
  if (targetAssetKey !== undefined) {
    foundIndex = next.findIndex(
      (slot) => slot.kind === "bound" && imageAssetKey(slot.attachment, slot.filePath) === targetAssetKey,
    );
  }
  if (foundIndex < 0 && match.rawUrl !== undefined) {
    foundIndex = next.findIndex((slot) => slot.rawUrl === match.rawUrl);
  }
  if (foundIndex < 0) {
    const candidatePath =
      match.rawPath ??
      (match.rawUrl ? linkTarget(match.rawUrl)?.path : undefined) ??
      (match.slot.kind === "bound" && match.slot.attachment.kind === "workspace_file"
        ? match.slot.attachment.repoPath
        : undefined);
    if (candidatePath) {
      const normalized = normalizeLocalImagePathKey(candidatePath);
      foundIndex = next.findIndex((slot) => {
        if (slot.kind === "local_path") return normalizeLocalImagePathKey(slot.rawPath) === normalized;
        if (slot.kind === "asset_locator") {
          const parsed = parseAssetLocator(slot.rawUrl);
          return parsed.kind === "suco_workspace" && normalizeLocalImagePathKey(parsed.path) === normalized;
        }
        if (slot.kind === "bound" && slot.attachment.kind === "workspace_file") {
          return normalizeLocalImagePathKey(slot.attachment.repoPath) === normalized;
        }
        return false;
      });
    }
  }
  if (foundIndex < 0 && match.slot.kind === "url") {
    const targetSrc = match.slot.src;
    foundIndex = next.findIndex((slot) => slot.kind === "url" && slot.src === targetSrc);
  }

  if (foundIndex >= 0) {
    const existing = next[foundIndex]!;
    next[foundIndex] =
      match.slot.kind === "bound" && match.slot.rawUrl === undefined && existing.rawUrl !== undefined
        ? { ...match.slot, rawUrl: existing.rawUrl }
        : match.slot;
    return { slots: next, index: foundIndex };
  }
  next.push(match.slot);
  return { slots: next, index: next.length - 1 };
}
