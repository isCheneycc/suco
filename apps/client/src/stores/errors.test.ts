import assert from "node:assert/strict";
import { test } from "node:test";
import { formatHostTurnError, HOST_TURN_ERROR_CODES } from "@suco/protocol";
import { deferredError, describeError, formatTurnError, parseNetworkTurnError } from "./errors.ts";
import { tr, withFallbackLocale } from "./i18n.ts";

test("describeError preserves diagnostic-reason context and falls back to localized known codes", () => {
  for (const locale of ["zh-CN", "en"] as const) {
    withFallbackLocale(locale, () => {
      // Fixed reasons replace the raw message completely.
      const fixedBase = describeError({ reason: "restore_frozen" });
      assert.notEqual(fixedBase, "restore_frozen");
      assert.equal(describeError({ reason: "restore_frozen", message: "raw detail" }), fixedBase);

      // Diagnostic reasons append non-redundant raw context in parentheses.
      const diagBase = describeError({ reason: "workspace_in_use" });
      assert.notEqual(diagBase, "workspace_in_use");
      assert.equal(
        describeError({ reason: "workspace_in_use", message: "remove managed worktrees" }),
        `${diagBase} (remove managed worktrees)`,
      );
      assert.equal(describeError({ reason: "workspace_in_use", message: "workspace_in_use" }), diagBase);

      // Known error codes fall back to localized labels and preserve non-redundant raw diagnostics.
      const codeBase = describeError({ code: "forbidden" });
      assert.notEqual(codeBase, "forbidden");
      assert.equal(
        describeError({ code: "forbidden", message: "missing write scope" }),
        `${codeBase} (missing write scope)`,
      );
      assert.equal(describeError({ code: "forbidden", message: "forbidden" }), codeBase);

      // Transport/timeout codes fall back to localized label only when raw message is absent.
      const timeoutBase = describeError({ code: "timeout" });
      assert.notEqual(timeoutBase, "timeout");
      assert.ok(timeoutBase.length > 0);
    });
  }

  assert.notEqual(
    withFallbackLocale("zh-CN", () => describeError({ reason: "workspace_in_use" })),
    withFallbackLocale("en", () => describeError({ reason: "workspace_in_use" })),
  );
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

test("describeError routes valid ConnectionErrorDescriptor details through formatConnectionError and ignores malformed ones", () => {
  const validDetail = {
    kind: "pending_failed",
    method: "resources.import",
    cause: { kind: "spawn_failed", code: "ENOENT", error: "spawn node ENOENT" },
  } as const;
  const zh = withFallbackLocale("zh-CN", () => describeError({ message: "raw fallback", detail: validDetail }));
  const en = withFallbackLocale("en", () => describeError({ message: "raw fallback", detail: validDetail }));
  assert.notEqual(zh, "raw fallback");
  assert.notEqual(en, "raw fallback");
  assert.notEqual(zh, en);
  for (const out of [zh, en]) {
    assert.ok(out.includes("resources.import") && out.includes("ENOENT") && out.includes("spawn node ENOENT"));
  }

  for (const badDetail of [
    { kind: "unknown" },
    { kind: "incompatible", failure: "not_a_real_failure" },
    { kind: "pending_failed", method: "x", cause: { kind: "spawn_failed", code: "ENOENT" } },
  ]) {
    assert.equal(describeError({ message: "raw fallback", detail: badDetail }), "raw fallback");
  }
});

test("describeError falls back to raw message on missing required reasonParams and substitutes plural counts", () => {
  withFallbackLocale("en", () => {
    // Missing or empty required params fall back to the raw message instead of leaking placeholders.
    assert.equal(
      describeError({ reason: "provider_update_timeout", reasonParams: {}, message: "raw timeout" }),
      "raw timeout",
    );
    assert.equal(
      describeError({ reason: "provider_rebind_required", reasonParams: { name: "" }, message: "raw rebind" }),
      "raw rebind",
    );
    assert.equal(describeError({ reason: "provider_update_timeout", message: "raw timeout" }), "raw timeout");
    assert.equal(describeError({ reason: "provider_update_timeout", reasonParams: {} }), "provider_update_timeout");

    // Valid params substitute into the localized template rather than returning the raw fallback.
    const timeoutText = describeError({
      reason: "provider_update_timeout",
      reasonParams: { seconds: 120 },
      message: "raw timeout",
    });
    assert.notEqual(timeoutText, "raw timeout");
    assert.ok(timeoutText.includes("120"));

    // Plural count substitution distinguishes singular vs plural in English and falls back when count is invalid.
    const oneSession = describeError({
      reason: "provider_update_active_sessions",
      reasonParams: { name: "Codex", count: 1 },
      message: "raw active",
    });
    const threeSessions = describeError({
      reason: "provider_update_active_sessions",
      reasonParams: { name: "Codex", count: 3 },
      message: "raw active",
    });
    assert.notEqual(oneSession, "raw active");
    assert.match(oneSession, /\b1\b.*\bCodex\b.*\bsession\b/);
    assert.match(threeSessions, /\b3\b.*\bCodex\b.*\bsessions\b/);
    assert.equal(
      describeError({
        reason: "provider_update_active_sessions",
        reasonParams: { name: "Codex", count: Number.NaN },
        message: "raw active",
      }),
      "raw active",
    );
    assert.equal(
      describeError({
        reason: "provider_update_active_sessions",
        reasonParams: { name: "Codex" },
        message: "raw active",
      }),
      "raw active",
    );
  });

  const zhPlural = withFallbackLocale("zh-CN", () =>
    describeError({
      reason: "provider_update_active_sessions",
      reasonParams: { name: "Codex", count: 2 },
      message: "raw active",
    }),
  );
  assert.notEqual(zhPlural, "raw active");
  assert.ok(zhPlural.includes("2") && zhPlural.includes("Codex"));
});

test("MCP sign-in identifies the original provider even on a failed guest turn", () => {
  const stored = formatHostTurnError(HOST_TURN_ERROR_CODES.mcpLoginPending, "Codex");
  const failure = { reason: "mcp_login_pending", reasonParams: { name: "Codex" }, message: stored };
  const zh = withFallbackLocale("zh-CN", () => {
    const expected = tr("errors.reason.mcp_login_pending", { name: "Codex" });
    assert.equal(describeError(failure), expected);
    assert.equal(formatTurnError(stored, "antigravity"), expected);
    assert.equal(formatTurnError(stored, "codex"), expected);
    return expected;
  });
  const en = withFallbackLocale("en", () => {
    const expected = tr("errors.reason.mcp_login_pending", { name: "Codex" });
    assert.equal(formatTurnError(stored, "grok"), expected);
    return expected;
  });
  assert.notEqual(zh, en);
});

test("formatTurnError localizes Antigravity auth expiration in canonical and legacy forms while keeping raw errors", () => {
  const canonical = formatHostTurnError(HOST_TURN_ERROR_CODES.antigravityAuthExpired, "401 unauthenticated");
  const whitespaceDetail = " 401\n   (trace)\n";
  const canonicalWhitespace = formatHostTurnError(HOST_TURN_ERROR_CODES.antigravityAuthExpired, whitespaceDetail);
  const legacy = "Antigravity 登录状态已失效，请在终端运行 agy login 重新登录（401 unauthenticated）";
  const enExpected = withFallbackLocale("en", () => {
    const expected = tr("message.antigravityAuthExpiredWithDetail", { detail: "401 unauthenticated" });
    assert.equal(formatTurnError(canonical), expected);
    assert.equal(
      formatTurnError(canonicalWhitespace),
      tr("message.antigravityAuthExpiredWithDetail", { detail: whitespaceDetail }),
    );
    assert.equal(formatTurnError(legacy), expected);
    assert.equal(formatTurnError("HTTP 500 upstream failure"), "HTTP 500 upstream failure");
    assert.equal(formatTurnError(null), null);
    return expected;
  });
  const zhExpected = withFallbackLocale("zh-CN", () => {
    const expected = tr("message.antigravityAuthExpiredWithDetail", { detail: "401 unauthenticated" });
    assert.equal(formatTurnError(canonical), expected);
    return expected;
  });
  assert.notEqual(enExpected, zhExpected);

  // R1-3: non-Antigravity provider errors matching the template stay verbatim.
  withFallbackLocale("en", () => {
    assert.equal(formatTurnError(canonical, "antigravity"), enExpected);
    assert.equal(formatTurnError(legacy, "antigravity"), enExpected);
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
  const simpleZh = withFallbackLocale("zh-CN", () => {
    const out = describeError(simple);
    assert.equal(out, tr("resources.disabledOffline"));
    return out;
  });
  const simpleEn = withFallbackLocale("en", () => {
    const out = describeError(simple);
    assert.equal(out, tr("resources.disabledOffline"));
    return out;
  });
  assert.notEqual(simpleZh, simpleEn);

  const rawCause = new Error("PDF syntax error token=secret-nonce-99");
  const wrapped = deferredError("workbench.pdfLoadFailedWithError", {
    cause: rawCause,
    redact: "secret-nonce-99",
  });
  const wrappedZh = withFallbackLocale("zh-CN", () => {
    const out = describeError(wrapped);
    assert.equal(out, tr("workbench.pdfLoadFailedWithError", { error: "PDF syntax error token=…" }));
    return out;
  });
  const wrappedEn = withFallbackLocale("en", () => {
    const out = describeError(wrapped);
    assert.equal(out, tr("workbench.pdfLoadFailedWithError", { error: "PDF syntax error token=…" }));
    return out;
  });
  assert.notEqual(wrappedZh, wrappedEn);

  // Nested structured Host error inside deferredError also re-translates dynamically.
  const nested = deferredError("workbench.pdfLoadFailedWithError", {
    cause: { code: "forbidden", message: "missing read scope" },
  });
  const nestedZh = withFallbackLocale("zh-CN", () => {
    const out = describeError(nested);
    assert.equal(
      out,
      tr("workbench.pdfLoadFailedWithError", { error: `${tr("errors.code.forbidden")} (missing read scope)` }),
    );
    return out;
  });
  const nestedEn = withFallbackLocale("en", () => {
    const out = describeError(nested);
    assert.equal(
      out,
      tr("workbench.pdfLoadFailedWithError", { error: `${tr("errors.code.forbidden")} (missing read scope)` }),
    );
    return out;
  });
  assert.notEqual(nestedZh, nestedEn);

  // R1-4: raw diagnostic whitespace (leading/trailing spaces and newlines) stays verbatim while blank messages stay empty.
  const spacedRaw = "  original\n  detail\n";
  withFallbackLocale("en", () => {
    assert.equal(describeError(new Error(spacedRaw)), spacedRaw);
    assert.equal(
      describeError({ code: "forbidden", message: spacedRaw }),
      `${tr("errors.code.forbidden")} (${spacedRaw})`,
    );
    assert.equal(describeError({ code: "forbidden", message: "   \n  " }), tr("errors.code.forbidden"));
    assert.equal(
      describeError(deferredError("workbench.pdfLoadFailedWithError", { cause: new Error(spacedRaw) })),
      tr("workbench.pdfLoadFailedWithError", { error: spacedRaw }),
    );
  });
});

test("only Host-tagged network failures are localized, preserving provider diagnostics", () => {
  const detail = "  ECONNRESET\n  upstream reset (EOF)\n";
  const tagged = formatHostTurnError(HOST_TURN_ERROR_CODES.network, detail);
  assert.deepEqual(parseNetworkTurnError(tagged), { detail });
  assert.equal(parseNetworkTurnError(detail), null);
  assert.equal(formatTurnError(detail, "codex"), detail);

  for (const locale of ["zh-CN", "en"] as const) {
    withFallbackLocale(locale, () => {
      assert.equal(formatTurnError(tagged, "codex"), tr("message.networkInterruptedWithDetail", { detail }));
      const blank = formatHostTurnError(HOST_TURN_ERROR_CODES.network, "  ");
      assert.equal(formatTurnError(blank, "grok"), tr("message.networkInterrupted"));
    });
  }
});
