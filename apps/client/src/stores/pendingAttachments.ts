import type { ResourceRef } from "@suco/protocol/client";
import { isSupportedImageMime } from "@suco/shared";

export type PendingAttachment =
  | { localId: number; name: string; status: "uploading"; localUrl?: string; isImage: boolean }
  | { localId: number; name: string; status: "ready"; attachment: ResourceRef; localUrl?: string }
  | { localId: number; name: string; status: "failed"; error: unknown };

const IMAGE_FILE_NAME_RE = /\.(png|jpe?g|gif|webp)$/i;

export const isImageFileName = (name: string): boolean => IMAGE_FILE_NAME_RE.test(name);

export function isPendingImage(entry: PendingAttachment): boolean {
  if (entry.status === "ready") return isSupportedImageMime(entry.attachment.mime);
  if (entry.status === "uploading") return entry.isImage;
  return false;
}

export function isHomeDraftImageAttachment(entry: PendingAttachment): boolean {
  return isPendingImage(entry) || (entry.status === "failed" && isImageFileName(entry.name));
}

export function pendingLocalUrl(entry: PendingAttachment): string | undefined {
  return entry.status === "uploading" || entry.status === "ready" ? entry.localUrl : undefined;
}

/**
 * Returns deduplicated `localUrl` strings from `dropped` that are no longer referenced by any
 * active (`uploading` or `ready`) entry in `remaining`.
 */
export function collectUnusedLocalUrls(
  dropped: readonly PendingAttachment[],
  remaining: Iterable<readonly PendingAttachment[]>,
): string[] {
  const active = new Set<string>();
  for (const list of remaining) {
    for (const entry of list) {
      const url = pendingLocalUrl(entry);
      if (url) active.add(url);
    }
  }
  const unused = new Set<string>();
  for (const entry of dropped) {
    const url = pendingLocalUrl(entry);
    if (url && !active.has(url)) unused.add(url);
  }
  return [...unused];
}
