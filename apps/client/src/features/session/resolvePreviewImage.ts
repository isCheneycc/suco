// Shared resolution pipeline for lazy local-path and dynamic workspace asset-locator images.
// Used by both the click entry (`localImagePreview.ts`) and lightbox slide paging (`Images.tsx`).
import { untracked } from "nsh";
import { ATTACHMENT_MAX_BYTES, resourceContentPath, type ContentTarget, type ResourceRef } from "@suco/protocol/client";
import { isSupportedImageMime } from "@suco/shared";
import { Files } from "suco-native";
import { t } from "../../platform/i18n.ts";
import { connection, describeFailure } from "../../services/host.ts";
import { orchestration } from "../../stores/host.ts";
import {
  canOpenImageWithSystem,
  encodeWorkspaceAssetTarget,
  isLocalImageFilePath,
} from "../../stores/messageImages.ts";

export function hasLocalReadSession(): boolean {
  const cur = connection.resourceSession();
  return cur?.sameMachine === true && cur.scopes.includes("read");
}

type PreviewResolutionResult =
  | {
      readonly kind: "managed";
      readonly attachment: ResourceRef;
      readonly live?: ContentTarget["live"];
      readonly filePath?: string;
      readonly mime: string;
      readonly threadId: string;
      readonly ticketUrl?: string;
      readonly ticketExpiresAt?: number;
    }
  | {
      readonly kind: "local_bytes";
      readonly absolutePath: string;
      readonly resolvedPath: string | null;
      readonly mime: string;
      readonly size: number;
      readonly bytes: Uint8Array;
    }
  | {
      readonly kind: "degraded";
      readonly reasonKind: "too_large" | "unsupported";
      readonly absolutePath: string;
      readonly resolvedPath: string | null;
      readonly canOpenWithSystem: boolean;
      readonly remoteWorkspaceRef?: { readonly ref: ResourceRef; readonly revision?: string };
    }
  | {
      readonly kind: "ambiguous";
      readonly query: string;
    }
  | {
      readonly kind: "error";
      readonly message: string;
      readonly canRetry?: boolean;
      readonly missingWorkspaceFile?: boolean;
    };

function toManagedResult(
  item: Extract<import("@suco/protocol/client").ResolvedAssetItem, { kind: "resolved" }>,
  previewThreadId: string,
): Extract<PreviewResolutionResult, { kind: "managed" }> {
  const live =
    item.ref.kind === "workspace_file" && item.revision
      ? { workspaceId: item.ref.workspaceId, revision: item.revision }
      : undefined;
  const endpoint = connection.contentEndpoint();
  const ticketUrl =
    item.grant && endpoint ? "http://127.0.0.1:" + endpoint.port + resourceContentPath(item.grant.ticket) : undefined;
  return {
    kind: "managed",
    attachment: item.ref,
    live,
    filePath: item.filePath,
    mime: item.mime,
    threadId: previewThreadId,
    ticketUrl,
    ticketExpiresAt: item.grant?.expiresAt,
  };
}

function nativeReadErrorMessage(read: Awaited<ReturnType<typeof Files.readImage>>): {
  readonly message: string;
  readonly canRetry?: boolean;
} {
  switch (read.status) {
    case "missing":
      return { message: t("resources.reasons.resource_missing") };
    case "not_file":
      return { message: t("images.localNotFile") };
    case "permission_denied":
      return { message: t("resources.reasons.resource_revoked") };
    default:
      return {
        message: read.message
          ? t("images.loadFailedWithReason", { reason: read.message })
          : t("resources.reasons.resource_io_error"),
        canRetry: true,
      };
  }
}

/**
 * Shared zero-body execution-time probe (`maxBytes = 0`) before handing a local image file to
 * macOS's default application (`openWithSystem`), verifying readability, regular-file status,
 * and canonical physical target extension.
 */
export async function probeLocalImageOpenTarget(
  absolutePath: string,
): Promise<{ readonly ok: true; readonly resolvedPath: string } | { readonly ok: false; readonly reason: string }> {
  const probe = await Files.readImage(absolutePath, 0);
  if (probe.status !== "too_large" && probe.status !== "unsupported" && probe.status !== "ok") {
    return { ok: false, reason: nativeReadErrorMessage(probe).message };
  }
  if (!canOpenImageWithSystem(absolutePath, undefined, probe.resolvedPath) || !probe.resolvedPath) {
    return { ok: false, reason: t("images.unsupportedCannotPreview") };
  }
  return { ok: true, resolvedPath: probe.resolvedPath };
}

function classifyNativeReadFailure(
  read: Awaited<ReturnType<typeof Files.readImage>>,
  absolutePath: string,
  missingWorkspaceFile = false,
): PreviewResolutionResult {
  if (read.status === "too_large" || read.status === "unsupported") {
    return {
      kind: "degraded",
      reasonKind: read.status,
      absolutePath,
      resolvedPath: read.resolvedPath,
      canOpenWithSystem: canOpenImageWithSystem(absolutePath, undefined, read.resolvedPath),
    };
  }
  const err = nativeReadErrorMessage(read);
  return {
    kind: "error",
    message: err.message,
    ...(err.canRetry ? { canRetry: true } : {}),
    ...(read.status === "missing" ? { missingWorkspaceFile } : {}),
  };
}

interface ResolveLocalPreviewInput {
  readonly threadId?: string;
  readonly previewThreadId?: string;
  readonly turnId?: string;
  readonly rawPath: string;
}

/**
 * Resolves a local image path via a single Host `files.resolve` RPC, then either:
 * - workspace file (`resolved`): `files.stat` + permission verification via `Files.readImage` when oversized
 *   (>20 MiB) + `assets.resolve` for Host-managed preview;
 * - outside-workspace file (`outside_workspace`): `Files.readImage` on same-machine desktop.
 * Returns `null` if `isCurrent()` becomes false during any async boundary.
 */
export async function resolveLocalPreviewImage(
  input: ResolveLocalPreviewInput,
  isCurrent: () => boolean,
): Promise<PreviewResolutionResult | null> {
  const threadId = input.threadId;
  if (!threadId) return { kind: "error", message: t("message.cannotLocateWorkspace") };
  const previewThreadId = input.previewThreadId ?? threadId;

  try {
    const resolved = await connection.request("files.resolve", { threadId, path: input.rawPath });
    if (!isCurrent()) return null;

    switch (resolved.status) {
      case "resolved": {
        const stat = await connection.request("files.stat", { threadId, path: resolved.repoPath });
        if (!isCurrent()) return null;
        if (!stat.exists) {
          return {
            kind: "error",
            message: t("resources.reasons.resource_missing"),
            missingWorkspaceFile: true,
          };
        }
        if (stat.kind !== "file") {
          return { kind: "error", message: t("images.localNotFile") };
        }
        if (stat.size > ATTACHMENT_MAX_BYTES) {
          if (!hasLocalReadSession()) {
            return {
              kind: "degraded",
              reasonKind: "too_large",
              absolutePath: resolved.absolutePath,
              resolvedPath: null,
              canOpenWithSystem: false,
            };
          }
          // Verify open/read permissions and physical target extension before offering system handoff.
          const read = await Files.readImage(resolved.absolutePath, ATTACHMENT_MAX_BYTES);
          if (!isCurrent()) return null;
          if (read.status !== "ok") {
            return classifyNativeReadFailure(read, resolved.absolutePath, true);
          }
          // File shrank to <= ATTACHMENT_MAX_BYTES between stat and read: fall through to managed assets.resolve.
        }

        const items = await connection.request("assets.resolve", {
          threadId,
          turnId: input.turnId,
          targets: [encodeWorkspaceAssetTarget(resolved.repoPath)],
          includeImageTicket: true,
        });
        if (!isCurrent()) return null;
        const item = items[0];
        if (item?.kind === "resolved") {
          if (isSupportedImageMime(item.mime)) {
            return toManagedResult(item, previewThreadId);
          }
          return {
            kind: "degraded",
            reasonKind: "unsupported",
            absolutePath: resolved.absolutePath,
            resolvedPath: resolved.absolutePath,
            canOpenWithSystem:
              hasLocalReadSession() && canOpenImageWithSystem(resolved.absolutePath, undefined, resolved.absolutePath),
            remoteWorkspaceRef: { ref: item.ref, revision: item.revision },
          };
        }
        if (item?.kind === "error") {
          return {
            kind: "error",
            message: t(`resources.reasons.${item.reason}`),
            canRetry: item.reason === "resource_io_error",
          };
        }
        return { kind: "error", message: t("images.loadFailed"), canRetry: true };
      }

      case "outside_workspace": {
        if (!hasLocalReadSession()) {
          return { kind: "error", message: t("images.remoteLocalUnavailable") };
        }
        const read = await Files.readImage(resolved.absolutePath, ATTACHMENT_MAX_BYTES);
        if (!isCurrent()) return null;
        if (read.status === "ok") {
          if (!read.bytes || !read.mime) {
            return { kind: "error", message: t("images.loadFailed"), canRetry: true };
          }
          return {
            kind: "local_bytes",
            absolutePath: resolved.absolutePath,
            resolvedPath: read.resolvedPath,
            mime: read.mime,
            size: read.size ?? read.bytes.byteLength,
            bytes: read.bytes,
          };
        }
        return classifyNativeReadFailure(read, resolved.absolutePath, false);
      }

      case "ambiguous":
        return { kind: "ambiguous", query: resolved.query };

      case "missing":
        return {
          kind: "error",
          message: t("resources.reasons.resource_missing"),
          missingWorkspaceFile: true,
        };
    }
  } catch (error) {
    if (!isCurrent()) return null;
    return {
      kind: "error",
      message: t("images.loadFailedWithReason", { reason: describeFailure(error) }),
      canRetry: true,
    };
  }
}

interface ResolveAssetLocatorPreviewInput {
  readonly threadId?: string;
  readonly previewThreadId?: string;
  readonly turnId?: string;
  readonly rawUrl: string;
}

/**
 * Resolves a dynamic workspace `suco://workspace/<id>/<path>` locator directly through `assets.resolve`
 * (never via `files.resolve`) when navigated to inside the lightbox.
 */
export async function resolveAssetLocatorPreviewImage(
  input: ResolveAssetLocatorPreviewInput,
  isCurrent: () => boolean,
): Promise<PreviewResolutionResult | null> {
  const threadId = input.threadId;
  if (!threadId) return { kind: "error", message: t("message.cannotLocateWorkspace") };
  const previewThreadId = input.previewThreadId ?? threadId;

  try {
    const items = await connection.request("assets.resolve", {
      threadId,
      turnId: input.turnId,
      targets: [input.rawUrl],
      includeImageTicket: true,
    });
    if (!isCurrent()) return null;
    const item = items[0];
    if (item?.kind === "resolved") {
      if (isSupportedImageMime(item.mime)) {
        return toManagedResult(item, previewThreadId);
      }
      if (
        item.ref.kind === "workspace_file" &&
        hasLocalReadSession() &&
        isLocalImageFilePath(item.ref.repoPath) &&
        untracked(orchestration).threads.get(threadId)?.workspaceId === item.ref.workspaceId
      ) {
        const resolved = await connection.request("files.resolve", { threadId, path: item.ref.repoPath });
        if (!isCurrent()) return null;
        if (resolved.status === "resolved") {
          const probe = await Files.readImage(resolved.absolutePath, 0);
          if (!isCurrent()) return null;
          if (probe.status === "too_large" || probe.status === "unsupported" || probe.status === "ok") {
            return {
              kind: "degraded",
              reasonKind: "unsupported",
              absolutePath: resolved.absolutePath,
              resolvedPath: probe.resolvedPath,
              canOpenWithSystem: canOpenImageWithSystem(resolved.absolutePath, undefined, probe.resolvedPath),
              remoteWorkspaceRef: { ref: item.ref, revision: item.revision },
            };
          }
          return classifyNativeReadFailure(probe, resolved.absolutePath, true);
        }
      }
      return { kind: "error", message: t("images.unsupportedCannotPreview") };
    }
    if (item?.kind === "error") {
      return {
        kind: "error",
        message: t(`resources.reasons.${item.reason}`),
        canRetry: item.reason === "resource_io_error",
      };
    }
    return { kind: "error", message: t("images.loadFailed"), canRetry: true };
  } catch (error) {
    if (!isCurrent()) return null;
    return {
      kind: "error",
      message: t("images.loadFailedWithReason", { reason: describeFailure(error) }),
      canRetry: true,
    };
  }
}
