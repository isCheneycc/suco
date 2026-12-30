// Feature-facing image thumbnail identity, size tier selection, and eligibility policy (zero NSH imports).
import {
  assetIdentityOf,
  resourceKey,
  resourceVersion,
  type ContentTarget,
  type ResourceRef,
} from "@suco/protocol/client";
import {
  SUPPORTED_THUMBNAIL_MIMES,
  THUMBNAIL_SOURCE_MAX_BYTES,
  THUMBNAIL_TIER_MAX_PX,
  type ThumbnailDescriptor,
  type ThumbnailTier,
} from "../../stores/thumbnailCache.ts";

export {
  SUPPORTED_THUMBNAIL_MIMES,
  THUMBNAIL_SOURCE_MAX_BYTES,
  THUMBNAIL_TIER_MAX_PX,
  type ThumbnailDescriptor,
  type ThumbnailTier,
};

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

/** Selects the display size tier for an `ImageThumb` box so thumbnails stay crisp on 2x displays without oversizing. */
export function selectThumbnailTier(options: {
  full?: boolean;
  width?: number;
  height: number;
  square?: boolean;
}): ThumbnailTier {
  if (options.full) return "inline";
  if (options.width !== undefined && Math.max(options.width, options.height) > 280) return "inline";
  if (options.height > 140) return "inline";
  return "compact";
}

/**
 * Resolves an immutable thumbnail descriptor for a managed attachment, or `null` when the image must bypass
 * the cross-ticket thumbnail cache (draft `localUrl`, live workspace file, unpinned file without digest,
 * unsupported MIME, or oversized source above `THUMBNAIL_SOURCE_MAX_BYTES`).
 */
export function resolveThumbnailDescriptor(input: {
  attachment: ResourceRef;
  live?: ContentTarget["live"];
  filePath?: string;
  localUrl?: string;
  mime?: string;
  tier: ThumbnailTier;
}): ThumbnailDescriptor | null {
  if (input.localUrl || input.live) return null;
  const ref = input.attachment;
  const version = resourceVersion(ref);
  if (!version) return null;
  const mime = input.mime ?? ref.mime;
  if (!SUPPORTED_THUMBNAIL_MIMES.has(mime)) return null;

  const defaultMember = ref.kind === "artifact_revision" ? (ref.memberPath ?? ref.entryPath) : "";
  const memberPath = ref.kind === "artifact_revision" ? (input.filePath ?? defaultMember) : "";
  const isDifferentArtifactMember =
    ref.kind === "artifact_revision" && input.filePath !== undefined && input.filePath !== defaultMember;
  const sourceBytes = isDifferentArtifactMember ? null : ref.size;
  if (sourceBytes !== null && (sourceBytes <= 0 || sourceBytes > THUMBNAIL_SOURCE_MAX_BYTES)) {
    return null;
  }

  return {
    envId: ref.environmentId,
    assetKey: imageAssetKey(ref, input.filePath),
    version,
    memberPath,
    kind: ref.kind,
    mime,
    sourceBytes,
    tier: input.tier,
    maxPixelSize: THUMBNAIL_TIER_MAX_PX[input.tier],
  };
}
