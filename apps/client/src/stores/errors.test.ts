import assert from "node:assert/strict";
import { test } from "node:test";
import { formatHostTurnError, HOST_TURN_ERROR_CODES } from "@suco/protocol";
import { deferredError, describeError, formatTurnError } from "./errors.ts";
import { withFallbackLocale } from "./i18n.ts";

test("describeError translates stable reason and code fields in both zh-CN and en while preserving shared-reason diagnostics", () => {
  withFallbackLocale("zh-CN", () => {
    assert.equal(
      describeError({ reason: "restore_frozen", message: "raw" }),
      "上次文件恢复未完成，请先核对文件后再操作",
    );
    assert.equal(
      describeError({ reason: "permission_mode_changed", message: "raw" }),
      "会话权限已变更，消息未发送，请确认后重试",
    );
    assert.equal(
      describeError({ reason: "permission_mode_unsupported", message: "raw" }),
      "当前模型不支持所选权限模式，请调整权限或更换模型后重试",
    );
    assert.equal(
      describeError({ reason: "settings_corrupt", message: "raw" }),
      "本地设置文件已损坏，未覆盖原数据，请检查后重试",
    );
    assert.equal(
      describeError({ reason: "settings_unsupported_version", message: "raw" }),
      "本地设置版本不受当前版本支持，未覆盖原数据",
    );
    assert.equal(
      describeError({ reason: "ui_action_already_submitted", message: "raw duplicate" }),
      "该交互操作已提交，无需重复发送",
    );
    assert.equal(
      describeError({ reason: "ui_action_invalid", message: "raw invalid source" }),
      "无法提交该交互操作：源消息不可用",
    );
    assert.equal(
      describeError({ reason: "question_not_found", message: "raw missing" }),
      "找不到对应的问题消息，无法提交回答",
    );
    assert.equal(
      describeError({ reason: "question_expired", message: "raw expired" }),
      "当前回答窗口已过期，未能直接提交",
    );
    assert.equal(
      describeError({ reason: "question_already_answered", message: "raw answered" }),
      "该问题已确认回答，无需重复提交",
    );
    assert.equal(
      describeError({ reason: "question_in_flight", message: "raw in flight" }),
      "该问题的回答正在发送中，请稍候",
    );
    assert.equal(
      describeError({ reason: "question_reply_uncertain", message: "raw uncertain" }),
      "该问题存在未确认送达的回答，请先解除后再重试",
    );
    assert.equal(describeError({ reason: "thread_busy" }), "当前会话正在运行，请等待结束后再试");
    assert.equal(
      describeError({ reason: "workspace_in_use", message: "remove managed worktrees before deleting the project" }),
      "工作区正在使用中 (remove managed worktrees before deleting the project)",
    );
    assert.equal(describeError({ reason: "workspace_in_use" }), "工作区正在使用中");
    assert.equal(describeError({ code: "forbidden" }), "无权限执行此操作");
    assert.equal(
      describeError({ code: "forbidden", message: "missing write scope" }),
      "无权限执行此操作 (missing write scope)",
    );
  });

  withFallbackLocale("en", () => {
    assert.equal(
      describeError({ reason: "restore_frozen", message: "raw" }),
      "The previous file restore did not finish. Verify your files before continuing.",
    );
    assert.equal(
      describeError({ reason: "permission_mode_changed", message: "raw" }),
      "Session permission changed. Message was not sent; review and try again.",
    );
    assert.equal(
      describeError({ reason: "permission_mode_unsupported", message: "raw" }),
      "The selected model does not support this permission mode. Adjust permissions or switch models and try again.",
    );
    assert.equal(
      describeError({ reason: "settings_corrupt", message: "raw" }),
      "Local settings data is corrupted. Existing data was not overwritten; check and try again.",
    );
    assert.equal(
      describeError({ reason: "settings_unsupported_version", message: "raw" }),
      "Local settings version is not supported by this version. Existing data was not overwritten.",
    );
    assert.equal(
      describeError({ reason: "ui_action_already_submitted", message: "raw duplicate" }),
      "This action has already been submitted",
    );
    assert.equal(
      describeError({ reason: "ui_action_invalid", message: "raw invalid source" }),
      "Could not submit this action because its source message is unavailable",
    );
    assert.equal(
      describeError({ reason: "question_not_found", message: "raw missing" }),
      "Could not find the source question message to submit this answer",
    );
    assert.equal(
      describeError({ reason: "question_expired", message: "raw expired" }),
      "This question is no longer active and could not be submitted directly",
    );
    assert.equal(
      describeError({ reason: "question_already_answered", message: "raw answered" }),
      "This question has already been answered",
    );
    assert.equal(
      describeError({ reason: "question_in_flight", message: "raw in flight" }),
      "An answer to this question is already being sent",
    );
    assert.equal(
      describeError({ reason: "question_reply_uncertain", message: "raw uncertain" }),
      "This question has an unconfirmed reply; dismiss it first before replying again",
    );
    assert.equal(describeError({ reason: "thread_busy" }), "This session is currently running. Wait for it to finish.");
    assert.equal(
      describeError({ reason: "workspace_in_use", message: "remove managed worktrees before deleting the project" }),
      "Workspace is in use (remove managed worktrees before deleting the project)",
    );
    assert.equal(describeError({ reason: "workspace_in_use" }), "Workspace is in use");
    assert.equal(describeError({ code: "forbidden" }), "Permission denied");
    assert.equal(
      describeError({ code: "forbidden", message: "missing write scope" }),
      "Permission denied (missing write scope)",
    );
  });
});

test("describeError preserves unknown reasons and raw third-party diagnostic errors", () => {
  withFallbackLocale("en", () => {
    assert.equal(
      describeError({ reason: "provider_quota_custom", message: "429 Too Many Requests" }),
      "provider_quota_custom: 429 Too Many Requests",
    );
    assert.equal(describeError({ code: "timeout", message: "RPC timed out after 10s" }), "RPC timed out after 10s");
    assert.equal(describeError({ code: "upload_failed", message: "HTTP 413" }), "HTTP 413");
    assert.equal(describeError({ message: "HTTP 503", detail: "upstream unavailable" }), "HTTP 503");
    assert.equal(
      describeError({ message: "Bad gateway", detail: { kind: "custom_third_party", info: 42 } }),
      "Bad gateway",
    );
    assert.equal(describeError(new Error("ECONNREFUSED 127.0.0.1:4321")), "ECONNREFUSED 127.0.0.1:4321");
  });
});

test("describeError re-translates structured request/connection error details after locale switch while keeping diagnostics", () => {
  const incompatibleErr = {
    code: "connection_lost",
    message: "无法验证本次启动的后台服务",
    detail: { kind: "incompatible", failure: "launch" } as const,
  };
  const pendingSpawnErr = {
    code: "connection_lost",
    message: "resources.import: 无法启动后台服务（ENOENT）：spawn node ENOENT",
    detail: {
      kind: "pending_failed",
      method: "resources.import",
      cause: { kind: "spawn_failed", code: "ENOENT", error: "spawn node ENOENT" },
    } as const,
  };
  const timeoutErr = {
    code: "timeout",
    message: "请求 providers.refresh 超时（120 秒）",
    detail: { kind: "request_timeout", method: "providers.refresh", seconds: 120 } as const,
  };

  assert.equal(
    withFallbackLocale("en", () => describeError(incompatibleErr)),
    "Could not verify the launched background host",
  );
  assert.equal(
    withFallbackLocale("zh-CN", () => describeError(incompatibleErr)),
    "无法验证本次启动的后台服务",
  );
  assert.equal(
    withFallbackLocale("en", () => describeError(pendingSpawnErr)),
    "resources.import: Could not start background host (ENOENT): spawn node ENOENT",
  );
  assert.equal(
    withFallbackLocale("en", () => describeError(timeoutErr)),
    "providers.refresh timed out after 120s",
  );
});

test("describeError translates Host MCP/CLI update structured reasons with pluralization and safe fallback", () => {
  const reasonParams = { name: "Grok Build" };
  assert.equal(
    withFallbackLocale("zh-CN", () =>
      describeError({ reason: "mcp_status_unsupported", reasonParams, message: "raw" }),
    ),
    "Grok Build 暂不支持实时查询 MCP 服务状态",
  );
  withFallbackLocale("en", () => {
    assert.equal(
      describeError({ reason: "mcp_login_unsupported", reasonParams, message: "raw" }),
      "Grok Build does not support MCP sign-in through Suco.",
    );
    assert.equal(
      describeError({ reason: "antigravity_mcp_status_unsupported", message: "legacy zh" }),
      "Antigravity ACP does not support live MCP status queries. Run agy in your terminal and use /mcp to check.",
    );
    assert.equal(
      describeError({ reason: "antigravity_mcp_login_unsupported", message: "legacy zh" }),
      "Run agy in your terminal and use /mcp to sign in to this server.",
    );
    assert.equal(
      describeError({ reason: "provider_disabled", reasonParams: { name: "Codex" }, message: "legacy" }),
      "Codex is disabled in Settings. Enable it in Settings › Providers first.",
    );
    assert.equal(
      describeError({ reason: "provider_updating", reasonParams: { name: "Codex" }, message: "legacy" }),
      "Codex is currently updating. Please wait until it finishes.",
    );
    assert.equal(
      describeError({ reason: "provider_rebind_required", reasonParams: { name: "Antigravity" }, message: "legacy" }),
      "Antigravity account or installation source changed. Try again after Suco reconnects.",
    );
    assert.equal(
      describeError({ reason: "provider_runtime_busy", reasonParams: { name: "Codex" }, message: "legacy" }),
      "Codex still has running tasks or local services. Try again when idle.",
    );
    assert.equal(
      describeError({ reason: "provider_rebind_required", reasonParams: {}, message: "raw rebind" }),
      "raw rebind",
    );
    assert.equal(describeError({ reason: "provider_runtime_busy", reasonParams: {}, message: "raw busy" }), "raw busy");
    assert.equal(
      describeError({ reason: "provider_update_unavailable", message: "legacy" }),
      "Provider CLI updates are not enabled on this Host.",
    );
    assert.equal(
      describeError({
        reason: "provider_update_in_progress",
        reasonParams: { name: "Antigravity" },
        message: "legacy",
      }),
      "Antigravity is already updating. Please wait.",
    );
    assert.equal(
      describeError({
        reason: "provider_update_active_sessions",
        reasonParams: { name: "Codex", count: 1 },
        message: "legacy",
      }),
      "1 Codex session is currently running. Stop it before updating.",
    );
    assert.equal(
      describeError({
        reason: "provider_update_active_sessions",
        reasonParams: { name: "Codex", count: 3 },
        message: "legacy",
      }),
      "3 Codex sessions are currently running. Stop them before updating.",
    );
    assert.equal(
      describeError({ reason: "provider_update_not_installed", reasonParams: { name: "Codex" }, message: "legacy" }),
      "Codex is not installed and cannot be updated in-app.",
    );
    assert.equal(
      describeError({
        reason: "provider_update_unsupported_install",
        reasonParams: { name: "Codex" },
        message: "legacy",
      }),
      "Codex cannot be updated in-app with its current installation method.",
    );
    assert.equal(
      describeError({ reason: "provider_update_timeout", reasonParams: { seconds: 120 }, message: "legacy" }),
      "Update timed out after 120 seconds.",
    );
    assert.equal(
      describeError({ reason: "provider_update_managed_by", message: "legacy" }),
      "provider_update_managed_by: legacy",
    );
    // Missing required reasonParams safely falls back to raw message.
    assert.equal(
      describeError({ reason: "provider_update_timeout", reasonParams: {}, message: "raw timeout" }),
      "raw timeout",
    );
  });

  withFallbackLocale("zh-CN", () => {
    assert.equal(
      describeError({
        reason: "provider_update_active_sessions",
        reasonParams: { name: "Codex", count: 2 },
        message: "legacy",
      }),
      "当前有 2 个使用 Codex 的会话正在运行，请先停止后再更新",
    );
    assert.equal(
      describeError({ reason: "provider_rebind_required", reasonParams: { name: "Antigravity" }, message: "legacy" }),
      "Antigravity 账号或安装来源已变化，请等提供方重连后再试",
    );
    assert.equal(
      describeError({ reason: "provider_runtime_busy", reasonParams: { name: "Codex" }, message: "legacy" }),
      "Codex 仍有任务或本地服务在运行，请等空闲后再试",
    );
  });
});

test("MCP sign-in identifies the original provider even on a failed guest turn", () => {
  const stored = formatHostTurnError(HOST_TURN_ERROR_CODES.mcpLoginPending, "Codex");
  const failure = { reason: "mcp_login_pending", reasonParams: { name: "Codex" }, message: stored };
  withFallbackLocale("zh-CN", () => {
    const expected = "Codex 正在等待 MCP 登录，请在浏览器中完成登录后重试";
    assert.equal(describeError(failure), expected);
    assert.equal(formatTurnError(stored, "antigravity"), expected);
    assert.equal(formatTurnError(stored, "codex"), expected);
  });
  withFallbackLocale("en", () => {
    assert.equal(
      formatTurnError(stored, "grok"),
      "Codex is waiting for MCP sign-in. Complete it in your browser, then try again.",
    );
  });
});

test("formatTurnError localizes Antigravity auth expiration in canonical and legacy forms while keeping raw errors", () => {
  const canonical = formatHostTurnError(HOST_TURN_ERROR_CODES.antigravityAuthExpired, "401 unauthenticated");
  const whitespaceDetail = " 401\n   (trace)\n";
  const canonicalWhitespace = formatHostTurnError(HOST_TURN_ERROR_CODES.antigravityAuthExpired, whitespaceDetail);
  const legacy = "Antigravity 登录状态已失效，请在终端运行 agy login 重新登录（401 unauthenticated）";
  withFallbackLocale("en", () => {
    assert.equal(
      formatTurnError(canonical),
      "Antigravity sign-in expired. Run agy login in your terminal to sign in again (401 unauthenticated).",
    );
    assert.equal(
      formatTurnError(canonicalWhitespace),
      `Antigravity sign-in expired. Run agy login in your terminal to sign in again (${whitespaceDetail}).`,
    );
    assert.equal(
      formatTurnError(legacy),
      "Antigravity sign-in expired. Run agy login in your terminal to sign in again (401 unauthenticated).",
    );
    assert.equal(formatTurnError("HTTP 500 upstream failure"), "HTTP 500 upstream failure");
    assert.equal(formatTurnError(null), null);
  });
  withFallbackLocale("zh-CN", () => {
    assert.equal(
      formatTurnError(canonical),
      "Antigravity 登录状态已失效，请在终端运行 agy login 重新登录（401 unauthenticated）",
    );
  });

  // R1-3: non-Antigravity provider errors matching the template stay verbatim.
  withFallbackLocale("en", () => {
    assert.equal(
      formatTurnError(canonical, "antigravity"),
      "Antigravity sign-in expired. Run agy login in your terminal to sign in again (401 unauthenticated).",
    );
    assert.equal(
      formatTurnError(legacy, "antigravity"),
      "Antigravity sign-in expired. Run agy login in your terminal to sign in again (401 unauthenticated).",
    );
    assert.equal(formatTurnError(legacy, "codex"), legacy);
    assert.equal(formatTurnError(legacy, "claude"), legacy);
  });
  withFallbackLocale("zh-CN", () => {
    assert.equal(formatTurnError(canonical, "codex"), canonical);
    assert.equal(formatTurnError(canonical, "claude"), canonical);
  });
});

test("deferredError re-translates lazily across locale switches while preserving raw diagnostics and redaction", () => {
  const simple = deferredError("resources.disabledOffline");
  assert.equal(
    withFallbackLocale("zh-CN", () => describeError(simple)),
    "未连接到后台服务",
  );
  assert.equal(
    withFallbackLocale("en", () => describeError(simple)),
    "Not connected to background service",
  );

  const rawCause = new Error("PDF syntax error token=secret-nonce-99");
  const wrapped = deferredError("workbench.pdfLoadFailedWithError", {
    cause: rawCause,
    redact: "secret-nonce-99",
  });
  assert.equal(
    withFallbackLocale("zh-CN", () => describeError(wrapped)),
    "加载 PDF 失败：PDF syntax error token=…",
  );
  assert.equal(
    withFallbackLocale("en", () => describeError(wrapped)),
    "Failed to load PDF: PDF syntax error token=…",
  );

  // Nested structured Host error inside deferredError also re-translates dynamically.
  const nested = deferredError("workbench.pdfLoadFailedWithError", {
    cause: { code: "forbidden", message: "missing read scope" },
  });
  assert.equal(
    withFallbackLocale("zh-CN", () => describeError(nested)),
    "加载 PDF 失败：无权限执行此操作 (missing read scope)",
  );
  assert.equal(
    withFallbackLocale("en", () => describeError(nested)),
    "Failed to load PDF: Permission denied (missing read scope)",
  );

  // R1-4: raw diagnostic whitespace (leading/trailing spaces and newlines) stays verbatim while blank messages stay empty.
  const spacedRaw = "  original\n  detail\n";
  assert.equal(
    withFallbackLocale("en", () => describeError(new Error(spacedRaw))),
    spacedRaw,
  );
  assert.equal(
    withFallbackLocale("en", () => describeError({ code: "forbidden", message: spacedRaw })),
    `Permission denied (${spacedRaw})`,
  );
  assert.equal(
    withFallbackLocale("en", () => describeError({ code: "forbidden", message: "   \n  " })),
    "Permission denied",
  );
  assert.equal(
    withFallbackLocale("en", () =>
      describeError(deferredError("workbench.pdfLoadFailedWithError", { cause: new Error(spacedRaw) })),
    ),
    `Failed to load PDF: ${spacedRaw}`,
  );
});
