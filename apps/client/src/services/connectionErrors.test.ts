import assert from "node:assert/strict";
import { test } from "node:test";
import { withFallbackLocale } from "../stores/i18n.ts";
import { type ConnectionErrorDescriptor, describeConnectionError, formatConnectionError } from "./connectionErrors.ts";

test("connection error descriptors translate at display time even when created before locale switch", () => {
  const spawnFailed: ConnectionErrorDescriptor = { kind: "spawn_failed", code: "ENOENT", error: "spawn node ENOENT" };
  const incompatible: ConnectionErrorDescriptor = { kind: "incompatible", failure: "launch" };
  const closed: ConnectionErrorDescriptor = { kind: "socket_closed", code: 1006, reason: "abnormal" };

  // Suppose the failure occurred while fallback locale was zh-CN, then the UI switched to English:
  const cachedZh = withFallbackLocale("zh-CN", () => formatConnectionError(spawnFailed));
  assert.equal(cachedZh, "无法启动后台服务（ENOENT）：spawn node ENOENT");

  assert.equal(
    withFallbackLocale("en", () => describeConnectionError(cachedZh, spawnFailed)),
    "Could not start background host (ENOENT): spawn node ENOENT",
  );
  assert.equal(
    withFallbackLocale("en", () => describeConnectionError(null, incompatible)),
    "Could not verify the launched background host",
  );
  assert.equal(
    withFallbackLocale("zh-CN", () => describeConnectionError(null, incompatible)),
    "无法验证本次启动的后台服务",
  );
  assert.equal(
    withFallbackLocale("en", () => describeConnectionError(null, closed)),
    "Disconnected from background host (1006: abnormal)",
  );
});

test("describeConnectionError falls back to raw error string when no descriptor is attached", () => {
  assert.equal(describeConnectionError("raw failure"), "raw failure");
  assert.equal(describeConnectionError(null, null), null);
});

test("formatConnectionError translates request lifecycle descriptors across zh-CN and en", () => {
  const cases: readonly { detail: ConnectionErrorDescriptor; zh: string; en: string }[] = [
    { detail: { kind: "closed" }, zh: "连接已关闭", en: "Connection closed" },
    { detail: { kind: "not_connected" }, zh: "未连接到后台服务", en: "Not connected to background host" },
    { detail: { kind: "replaced" }, zh: "旧连接已被替换", en: "Previous connection replaced" },
    {
      detail: { kind: "request_timeout", method: "thread.history", seconds: 30 },
      zh: "thread.history 超过 30 秒无响应",
      en: "thread.history timed out after 30s",
    },
    {
      detail: { kind: "pending_failed", method: "orchestration.dispatch", cause: { kind: "replaced" } },
      zh: "orchestration.dispatch: 旧连接已被替换",
      en: "orchestration.dispatch: Previous connection replaced",
    },
  ];
  for (const c of cases) {
    assert.equal(
      withFallbackLocale("zh-CN", () => formatConnectionError(c.detail)),
      c.zh,
    );
    assert.equal(
      withFallbackLocale("en", () => formatConnectionError(c.detail)),
      c.en,
    );
  }
});
