// Pure client-side translation of stable Host RPC & connection error codes.
// Preserves raw third-party and diagnostic messages for unknown errors.
import { HOST_TURN_ERROR_CODES, parseHostTurnError, type ProviderId } from "@suco/protocol/client";
import { formatConnectionError, isConnectionErrorDescriptor } from "../services/connectionErrors.ts";
import { tr, trPlural } from "./i18n.ts";

/** A locale-key failure stored raw in persistent UI state and translated lazily at display time. */
export interface DeferredLocaleError {
  readonly i18nKey: string;
  readonly params?: Readonly<Record<string, string | number>>;
  /** Optional raw error translated lazily via `describeError` and interpolated as `%{error}`. */
  readonly cause?: unknown;
  /** Optional secret token (e.g. preview nonce) redacted from the formatted `cause`. */
  readonly redact?: string;
}

export function deferredError(
  i18nKey: string,
  options?: { params?: Readonly<Record<string, string | number>>; cause?: unknown; redact?: string },
): DeferredLocaleError {
  return options ? { i18nKey, ...options } : { i18nKey };
}

function isDeferredLocaleError(value: unknown): value is DeferredLocaleError {
  return (
    value !== null &&
    typeof value === "object" &&
    "i18nKey" in value &&
    typeof (value as DeferredLocaleError).i18nKey === "string"
  );
}

export interface ErrorLike {
  code?: string;
  reason?: string | null;
  reasonParams?: Readonly<Record<string, string | number>> | null;
  message?: string;
  detail?: unknown;
}

/** Reasons whose Host message is always a fixed 1-to-1 localized sentence (safe to replace completely). */
const FIXED_REASON_KEYS: Readonly<Record<string, string>> = {
  restore_frozen: "errors.reason.restore_frozen",
  restore_expired: "errors.reason.restore_expired",
  restore_busy: "errors.reason.restore_busy",
  restore_conflict: "errors.reason.restore_conflict",
  restore_snapshot: "errors.reason.restore_snapshot",
  restore_external: "errors.reason.restore_external",
  restore_unknown: "errors.reason.restore_unknown",
  restore_limit: "errors.reason.restore_limit",
  restore_stale: "errors.reason.restore_stale",
  antigravity_mcp_status_unsupported: "errors.reason.antigravity_mcp_status_unsupported",
  antigravity_mcp_login_unsupported: "errors.reason.antigravity_mcp_login_unsupported",
  provider_install_changed: "errors.reason.provider_install_changed",
  provider_update_unavailable: "errors.reason.provider_update_unavailable",
  resource_invalid: "errors.reason.resource_invalid",
  session_unavailable: "errors.reason.session_unavailable",
  permission_mode_changed: "errors.reason.permission_mode_changed",
  permission_mode_unsupported: "errors.reason.permission_mode_unsupported",
  settings_corrupt: "errors.reason.settings_corrupt",
  settings_unsupported_version: "errors.reason.settings_unsupported_version",
  ui_action_already_submitted: "errors.reason.ui_action_already_submitted",
  ui_action_invalid: "errors.reason.ui_action_invalid",
  question_not_found: "errors.reason.question_not_found",
  question_expired: "errors.reason.question_expired",
  question_already_answered: "errors.reason.question_already_answered",
  question_in_flight: "errors.reason.question_in_flight",
  question_reply_uncertain: "errors.reason.question_reply_uncertain",
};

/** Parameterized Host reasons with exact 1-to-1 localized sentences; falls back to raw `message` if params are missing. */
const PARAMETERIZED_REASON_SPECS: Readonly<Record<string, { key: string; required: readonly string[] }>> = {
  mcp_status_unsupported: { key: "errors.reason.mcp_status_unsupported", required: ["name"] },
  mcp_login_unsupported: { key: "errors.reason.mcp_login_unsupported", required: ["name"] },
  mcp_login_pending: { key: "errors.reason.mcp_login_pending", required: ["name"] },
  provider_disabled: { key: "errors.reason.provider_disabled", required: ["name"] },
  provider_updating: { key: "errors.reason.provider_updating", required: ["name"] },
  provider_rebind_required: { key: "errors.reason.provider_rebind_required", required: ["name"] },
  provider_runtime_busy: { key: "errors.reason.provider_runtime_busy", required: ["name"] },
  provider_update_in_progress: { key: "errors.reason.provider_update_in_progress", required: ["name"] },
  provider_update_not_installed: { key: "errors.reason.provider_update_not_installed", required: ["name"] },
  provider_update_unsupported_install: { key: "errors.reason.provider_update_unsupported_install", required: ["name"] },
  provider_update_timeout: { key: "errors.reason.provider_update_timeout", required: ["seconds"] },
};

/**
 * Reasons reused across multiple Host operations (e.g. `workspace_in_use` for managed worktree deletion
 * vs. active operations) where the raw Host `message` carries actionable diagnostic context that must be preserved.
 */
const DIAGNOSTIC_REASON_KEYS: Readonly<Record<string, string>> = {
  environment_mismatch: "errors.reason.environment_mismatch",
  deletion_scope_changed: "errors.reason.deletion_scope_changed",
  thread_busy: "errors.reason.thread_busy",
  thread_archived: "errors.reason.thread_archived",
  thread_not_found: "errors.reason.thread_not_found",
  workspace_in_use: "errors.reason.workspace_in_use",
  empty_message: "errors.reason.empty_message",
  threads_running: "errors.reason.threads_running",
};

const KNOWN_CODE_KEYS: Readonly<Record<string, string>> = {
  unauthorized: "errors.code.unauthorized",
  forbidden: "errors.code.forbidden",
  not_found: "errors.code.not_found",
  timeout: "errors.code.timeout",
  connection_lost: "errors.code.connection_lost",
  upload_failed: "errors.code.upload_failed",
};

function hasParams(
  params: Readonly<Record<string, string | number>> | null | undefined,
  required: readonly string[],
): params is Readonly<Record<string, string | number>> {
  if (!params) return false;
  return required.every((field) => {
    if (!Object.hasOwn(params, field)) return false;
    const value = params[field];
    return typeof value === "number" || (typeof value === "string" && value.length > 0);
  });
}

/** Translates a known stable error reason/code into the active UI language while preserving diagnostic context. */
export function describeError(error: unknown): string {
  if (isDeferredLocaleError(error)) {
    if (error.cause !== undefined) {
      const formattedCause = describeError(error.cause);
      const safeCause = error.redact ? formattedCause.replaceAll(error.redact, "…") : formattedCause;
      return tr(error.i18nKey, { ...error.params, error: safeCause });
    }
    return tr(error.i18nKey, error.params);
  }
  if (error && typeof error === "object") {
    const { code, reason, reasonParams, message, detail } = error as ErrorLike;
    if (isConnectionErrorDescriptor(detail)) return formatConnectionError(detail);
    const raw = typeof message === "string" && message.trim() ? message : "";
    if (reason && Object.hasOwn(FIXED_REASON_KEYS, reason)) {
      return tr(FIXED_REASON_KEYS[reason]!);
    }
    if (reason === "provider_update_active_sessions") {
      if (
        hasParams(reasonParams, ["name", "count"]) &&
        typeof reasonParams.count === "number" &&
        Number.isFinite(reasonParams.count)
      ) {
        return trPlural(
          "errors.reason.provider_update_active_sessions.one",
          "errors.reason.provider_update_active_sessions.other",
          reasonParams.count,
          { name: String(reasonParams.name) },
        );
      }
      if (raw) return raw;
    }
    if (reason && Object.hasOwn(PARAMETERIZED_REASON_SPECS, reason)) {
      const spec = PARAMETERIZED_REASON_SPECS[reason]!;
      if (hasParams(reasonParams, spec.required)) {
        return tr(spec.key, reasonParams);
      }
      if (raw) return raw;
    }
    if (reason && Object.hasOwn(DIAGNOSTIC_REASON_KEYS, reason)) {
      const label = tr(DIAGNOSTIC_REASON_KEYS[reason]!);
      return raw && raw.trim() !== reason ? `${label} (${raw})` : label;
    }
    if (reason) return raw ? `${reason}: ${raw}` : reason;
    if (code && Object.hasOwn(KNOWN_CODE_KEYS, code)) {
      if (raw && (code === "connection_lost" || code === "timeout" || code === "upload_failed")) {
        return raw;
      }
      const label = tr(KNOWN_CODE_KEYS[code]!);
      return raw && raw.trim() !== code ? `${label} (${raw})` : label;
    }
    if (raw) return raw;
  }
  return error instanceof Error ? error.message : String(error);
}

function networkErrorFrom(parsed: ReturnType<typeof parseHostTurnError>): { detail: string } | null {
  if (parsed?.code !== HOST_TURN_ERROR_CODES.network) return null;
  return { detail: parsed.detail.trim() ? parsed.detail : "" };
}

/**
 * Parses a structured Host network turn error via `parseHostTurnError`.
 * Never infers network errors from arbitrary plain text, tool messages, or keywords.
 */
export function parseNetworkTurnError(error: string | null | undefined): { detail: string } | null {
  return error ? networkErrorFrom(parseHostTurnError(error)) : null;
}

/**
 * Translates known Host-generated turn/task failure markers while keeping raw third-party errors verbatim.
 * When `provider` is supplied, only Antigravity turns/tasks are matched against the Antigravity auth marker.
 */
export function formatTurnError(error: string | null | undefined, provider?: ProviderId | null): string | null {
  if (!error) return null;
  const parsed = parseHostTurnError(error);
  if (parsed?.code === HOST_TURN_ERROR_CODES.mcpLoginPending) {
    return tr("errors.reason.mcp_login_pending", { name: parsed.detail });
  }
  const network = networkErrorFrom(parsed);
  if (network) {
    return network.detail
      ? tr("message.networkInterruptedWithDetail", { detail: network.detail })
      : tr("message.networkInterrupted");
  }
  if (provider !== undefined && provider !== null && provider !== "antigravity") return error;
  if (parsed?.code === HOST_TURN_ERROR_CODES.antigravityAuthExpired) {
    return parsed.detail
      ? tr("message.antigravityAuthExpiredWithDetail", { detail: parsed.detail })
      : tr("message.antigravityAuthExpired");
  }
  return error;
}
