// Unified entry points for opening message images (Host-bound, live workspace, loopback URL, and
// outside-workspace local files) inside Suco's image lightbox with reading-order `←` / `→` galleries.
import { untracked } from "nsh";
import { ATTACHMENT_MAX_BYTES, type ContentTarget, type ResourceRef } from "@suco/protocol/client";
import { openWithSystem } from "../../platform/editor.ts";
import { t } from "../../platform/i18n.ts";
import { connection } from "../../services/host.ts";
import { resolveAssetFileSource, type AssetThreadBindingInput } from "../../stores/fileContextMenu.ts";
import { linkTarget } from "../../stores/fileLinks.ts";
import { deviceCache } from "../../stores/host.ts";
import {
  buildOpenedMessageGallery,
  canOpenImageWithSystem,
  isLocalImageFilePath,
  resolveBoundMessageImageLink,
  type MessageGalleryContext,
  type MessageGallerySlot,
} from "../../stores/messageImages.ts";
import { showToast } from "../../stores/toast.ts";
import { ownerId } from "../../stores/workbenchState.ts";
import { browseFiles, openAttachment } from "../workbench/openFile.ts";
import {
  beginPreviewIntent,
  isImageUrl,
  openPreview,
  previewable,
  type PreviewImage,
  type PreviewOrigin,
} from "./Images.tsx";
import { resolveLocalPreviewImage } from "./resolvePreviewImage.ts";

function toPreviewImages(slots: readonly MessageGallerySlot[]): PreviewImage[] {
  return slots.map((slot): PreviewImage => {
    switch (slot.kind) {
      case "bound":
        return {
          attachment: slot.attachment,
          live: slot.live,
          filePath: slot.filePath,
          mime: slot.mime,
          tool: slot.tool,
          threadId: slot.threadId,
          ticketUrl: slot.ticketUrl,
          ticketExpiresAt: slot.ticketExpiresAt,
        };
      case "asset_locator":
      case "local_path":
        return slot;
      case "url":
        return { src: slot.src, name: slot.name };
    }
  });
}

export interface OpenMessageImageTarget {
  readonly attachment: ResourceRef;
  readonly rawUrl?: string;
  readonly live?: ContentTarget["live"];
  readonly filePath?: string;
  readonly mime?: string;
  readonly tool?: boolean;
  readonly threadId?: string;
  readonly ticketUrl?: string;
  readonly ticketExpiresAt?: number;
}

/**
 * Opens an already-resolved Host-managed image in-place within the owning message's reading-order gallery,
 * preserving shared-element `PreviewOrigin` flight animation and hydrated live/ticket state.
 */
export function openResolvedMessageImage(
  collectGallery: (() => readonly MessageGallerySlot[]) | undefined,
  target: OpenMessageImageTarget,
  origin?: PreviewOrigin,
): void {
  const slots = collectGallery?.() ?? [];
  const opened = buildOpenedMessageGallery(slots, {
    rawUrl: target.rawUrl,
    slot: {
      kind: "bound",
      rawUrl: target.rawUrl,
      attachment: target.attachment,
      filePath: target.filePath,
      mime: target.mime ?? target.attachment.mime,
      live: target.live,
      tool: target.tool ?? true,
      threadId: target.threadId,
      ticketUrl: target.ticketUrl,
      ticketExpiresAt: target.ticketExpiresAt,
    },
  });
  openPreview(toPreviewImages(opened.slots), opened.index, origin);
}

/** Opens a loopback `http://127.0.0.1/...` image URL within the owning message's reading-order gallery. */
export function openMessageUrlImage(
  collectGallery: (() => readonly MessageGallerySlot[]) | undefined,
  url: string,
  name: string,
): void {
  const slots = collectGallery?.() ?? [];
  const opened = buildOpenedMessageGallery(slots, {
    rawUrl: url,
    slot: { kind: "url", rawUrl: url, src: url, name },
  });
  openPreview(toPreviewImages(opened.slots), opened.index);
}

interface OpenLocalImageOptions {
  /** Thread ID authorized for Host `files.resolve` / `files.stat` / `assets.resolve`. */
  readonly threadId?: string;
  /** Thread ID owning Workbench preview/pinning (defaults to `threadId`). */
  readonly previewThreadId?: string;
  readonly turnId?: string;
  readonly rawUrl: string;
  readonly rawPath: string;
  readonly name: string;
  /** Lazily collects the owning message's reading-order image gallery (zero render-time work). */
  readonly collectGallery?: () => readonly MessageGallerySlot[];
}

/**
 * Unified native `<TextView onLinkPress>` handler shared by assistant replies (`Markdown.tsx`) and user
 * bubbles (`Message.tsx`): handles loopback raster images, bound image snapshot reuse, `recordedOnly`
 * protection across ALL local file targets (including non-image wrapped links like `[![t](a.png)](a.ts)`),
 * live local image preview, and delegates external/non-image links to `fallback`.
 */
export function openMessageLink(options: {
  readonly url: string;
  readonly name: string;
  readonly context: MessageGalleryContext & AssetThreadBindingInput;
  readonly collectGallery: () => readonly MessageGallerySlot[];
  readonly openBoundImage: (target: OpenMessageImageTarget, origin?: PreviewOrigin) => void;
  readonly fallback: (url: string, resolveThreadId: string | undefined) => void;
}): void {
  const { url, name, context, collectGallery, openBoundImage, fallback } = options;
  if (isImageUrl(url) && previewable(url)) {
    openMessageUrlImage(collectGallery, url, name);
    return;
  }
  const { previewThreadId, resolveThreadId } = resolveAssetFileSource(context);
  const file = linkTarget(url);
  if (file) {
    const bound = resolveBoundMessageImageLink(context, url);
    if (bound) {
      openBoundImage({
        attachment: bound.ref,
        rawUrl: url,
        filePath: bound.filePath,
        mime: bound.mime,
        threadId: previewThreadId,
        tool: true,
      });
      return;
    }
    if (context.recordedOnly || !resolveThreadId) {
      showToast(t("resources.reasons.workspace_unavailable"), { tone: "error" });
      return;
    }
    if (isLocalImageFilePath(file.path, file.line)) {
      void openLocalImagePreview({
        threadId: resolveThreadId,
        previewThreadId,
        turnId: context.turnId,
        rawUrl: url,
        rawPath: file.path,
        name,
        collectGallery,
      });
      return;
    }
  }
  fallback(url, resolveThreadId);
}

/**
 * Unified click entry for local image links (outside-workspace images, workspace >20 MiB images,
 * unsupported-format images, and user-bubble local image links):
 * - Captures the message gallery snapshot synchronously at click time (preventing virtual-list reuse races)
 *   and binds to the shared preview intent epoch (invalidated by any preview open, close, or cache clear).
 * - Resolves via the shared `resolveLocalPreviewImage` pipeline (single `files.resolve`).
 * - Transfers `blob:` URL ownership safely to `openPreview`, revoking on cancellation or exception.
 * - Degrades readable oversized (>20 MiB) or unsupported-format regular image files directly to toast +
 *   `openWithSystem` without opening an empty lightbox (checking both entry and symlink target extensions).
 */
export async function openLocalImagePreview(options: OpenLocalImageOptions): Promise<void> {
  // Capture gallery snapshot synchronously at click time before any async hop can recycle the message row.
  const gallerySnapshot = options.collectGallery?.() ?? [];
  const owner = untracked(ownerId);
  const identity = connection.resourceSession()?.identity;
  const valid = deviceCache.capture();
  const intent = beginPreviewIntent();
  const stillCurrent = () =>
    intent.isCurrent() &&
    valid() &&
    owner === untracked(ownerId) &&
    identity === connection.resourceSession()?.identity;

  const threadId = options.threadId;
  if (!threadId) {
    showToast(t("message.cannotLocateWorkspace"), { tone: "error" });
    return;
  }
  const previewThreadId = options.previewThreadId ?? threadId;
  const maxMb = ATTACHMENT_MAX_BYTES / 1048576;

  const resolved = await resolveLocalPreviewImage(
    {
      threadId,
      previewThreadId,
      turnId: options.turnId,
      rawPath: options.rawPath,
    },
    stillCurrent,
  );
  if (!resolved || !stillCurrent()) return;

  switch (resolved.kind) {
    case "local_bytes": {
      const blobUrl = URL.createObjectURL(new Blob([resolved.bytes], { type: resolved.mime }));
      let transferred = false;
      try {
        if (!stillCurrent()) return;
        const opened = buildOpenedMessageGallery(gallerySnapshot, {
          rawUrl: options.rawUrl,
          rawPath: options.rawPath,
          slot: {
            kind: "local_path",
            rawUrl: options.rawUrl,
            rawPath: options.rawPath,
            name: options.name,
            threadId,
            previewThreadId,
            turnId: options.turnId,
            preloaded: {
              absolutePath: resolved.absolutePath,
              resolvedPath: resolved.resolvedPath,
              blobUrl,
              mime: resolved.mime,
              size: resolved.size,
            },
          },
        });
        const previewImages = toPreviewImages(opened.slots);
        if (!stillCurrent()) return;
        openPreview(previewImages, opened.index);
        transferred = true;
      } finally {
        if (!transferred) URL.revokeObjectURL(blobUrl);
      }
      return;
    }

    case "managed": {
      const opened = buildOpenedMessageGallery(gallerySnapshot, {
        rawUrl: options.rawUrl,
        rawPath: options.rawPath,
        slot: {
          kind: "bound",
          rawUrl: options.rawUrl,
          attachment: resolved.attachment,
          filePath: resolved.filePath,
          mime: resolved.mime,
          live: resolved.live,
          tool: true,
          threadId: resolved.threadId,
          ticketUrl: resolved.ticketUrl,
          ticketExpiresAt: resolved.ticketExpiresAt,
        },
      });
      openPreview(toPreviewImages(opened.slots), opened.index);
      return;
    }

    case "degraded":
      if (resolved.reasonKind === "too_large") {
        if (resolved.canOpenWithSystem) {
          showToast(t("images.tooLargeOpenedExternally", { maxMb }));
          openWithSystem(resolved.absolutePath);
        } else {
          showToast(t("images.tooLargeCannotPreview", { maxMb }), { tone: "error" });
        }
        return;
      }
      if (resolved.canOpenWithSystem) {
        showToast(t("images.unsupportedOpenedExternally"));
        openWithSystem(resolved.absolutePath);
      } else if (
        resolved.remoteWorkspaceRef &&
        canOpenImageWithSystem(resolved.absolutePath, undefined, resolved.resolvedPath)
      ) {
        openAttachment(
          previewThreadId,
          resolved.remoteWorkspaceRef.ref,
          false,
          false,
          resolved.remoteWorkspaceRef.revision,
        );
      } else {
        showToast(t("images.unsupportedCannotPreview"), { tone: "error" });
      }
      return;

    case "ambiguous":
      browseFiles(previewThreadId, resolved.query);
      showToast(t("message.multipleFilesFound"));
      return;

    case "error":
      showToast(resolved.missingWorkspaceFile ? t("message.fileNotFoundInWorkspace") : resolved.message, {
        tone: "error",
      });
      return;
  }
}
