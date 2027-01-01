// Pure storage-size formatting and localized copy for database compaction (no NSH imports, usable in node:test).
import type { MaintenanceCompactResult, RpcResult } from "@suco/protocol/client";
import { tr } from "./i18n.ts";

const KIB = 1024;
const BYTE_UNITS = ["B", "KB", "MB", "GB", "TB"] as const;
const LEGACY_RECLAIMABLE_THRESHOLD_BYTES = 1024 * 1024;
const INCREMENTAL_RECLAIMABLE_THRESHOLD_BYTES = 16 * 1024 * 1024;

/** Formats byte counts using 1024-based units (`B`, `KB`, `MB`, `GB`, `TB`), clamping negative or non-finite values to `0 B`. */
export function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  let value = bytes;
  let unit = 0;
  while (value >= KIB && unit < BYTE_UNITS.length - 1) {
    value /= KIB;
    unit++;
  }
  if (unit === 0) {
    const rounded = Math.round(value);
    if (rounded >= KIB) return `1.00 ${BYTE_UNITS[1]}`;
    return `${rounded} B`;
  }
  let decimals = value < 10 ? 2 : value < 100 ? 1 : 0;
  let rounded = Number(value.toFixed(decimals));
  if (rounded >= KIB && unit < BYTE_UNITS.length - 1) {
    value /= KIB;
    unit++;
    decimals = value < 10 ? 2 : value < 100 ? 1 : 0;
    rounded = Number(value.toFixed(decimals));
  } else if (decimals === 2 && rounded >= 10) {
    decimals = 1;
    rounded = Number(value.toFixed(decimals));
  } else if (decimals === 1 && rounded >= 100) {
    decimals = 0;
    rounded = Number(value.toFixed(decimals));
  }
  return `${rounded.toFixed(decimals)} ${BYTE_UNITS[unit]}`;
}

/** Summarizes current SQLite storage usage, auto-vacuum mode, reclaimable space, and background FTS rebuild state. */
export function describeStorageHint(info: RpcResult<"storage.info">): string {
  const size = formatByteSize(info.dbBytes + info.walBytes);
  const base =
    info.autoVacuum !== "incremental"
      ? info.freelistBytes >= LEGACY_RECLAIMABLE_THRESHOLD_BYTES
        ? tr("settings.data.storageHintLegacyReclaimable", {
            size,
            reclaimable: formatByteSize(info.freelistBytes),
          })
        : tr("settings.data.storageHintLegacy", { size })
      : info.freelistBytes >= INCREMENTAL_RECLAIMABLE_THRESHOLD_BYTES
        ? tr("settings.data.storageHintIncrementalReclaimable", {
            size,
            reclaimable: formatByteSize(info.freelistBytes),
          })
        : tr("settings.data.storageHintIncremental", { size });

  return info.ftsBackfillPending ? tr("settings.data.storageHintWithFts", { base }) : base;
}

interface CompactResultFeedback {
  readonly tone: "info" | "error";
  readonly message: string;
}

/** Maps a structured database compaction outcome to localized toast tone and copy, preserving raw diagnostics on unknown failures. */
export function describeCompactResult(result: MaintenanceCompactResult): CompactResultFeedback {
  if (result.ok) {
    const message =
      result.reclaimedBytes > 0
        ? tr("settings.data.compactDoneReclaimed", {
            reclaimed: formatByteSize(result.reclaimedBytes),
            before: formatByteSize(result.beforeBytes),
            after: formatByteSize(result.afterBytes),
          })
        : tr("settings.data.compactDone", {
            size: formatByteSize(result.afterBytes),
          });
    return { tone: "info", message };
  }

  switch (result.code) {
    case "data_dir_locked":
      return { tone: "error", message: tr("settings.data.compactErrorLocked") };
    case "environment_mismatch":
      return { tone: "error", message: tr("settings.data.compactErrorEnvMismatch") };
    case "insufficient_disk_space":
      if (typeof result.requiredBytes === "number" && typeof result.availableBytes === "number") {
        return {
          tone: "error",
          message: tr("settings.data.compactErrorDiskSpace", {
            required: formatByteSize(result.requiredBytes),
            available: formatByteSize(result.availableBytes),
          }),
        };
      }
      return { tone: "error", message: tr("settings.data.compactErrorDiskSpaceUnknown") };
    case "database_invalid":
      return {
        tone: "error",
        message: result.message.trim()
          ? tr("settings.data.compactErrorDatabaseInvalidWithDetail", { error: result.message })
          : tr("settings.data.compactErrorDatabaseInvalid"),
      };
    case "failed":
      if (result.message.trim() === "timeout") {
        return { tone: "error", message: tr("settings.data.compactErrorTimeout") };
      }
      return {
        tone: "error",
        message: tr("settings.data.compactFailed", {
          error: result.message.trim() ? result.message : tr("common.unknownReason"),
        }),
      };
  }
}
