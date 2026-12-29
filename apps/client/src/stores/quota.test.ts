import assert from "node:assert/strict";
import { test } from "node:test";
import type { ProviderSnapshot, QuotaWindow } from "@suco/protocol";
import {
  formatCredits,
  latestUpdatedAt,
  levelOf,
  minRemainingPercent,
  peakPercent,
  quotaBodyKind,
  quotaHeaderMeta,
  remainingPercent,
  resetText,
  resetSegments,
  cardTimeLeft,
  updatedText,
  windowLabel,
} from "./quota.ts";

const w = (durationMins: number | null, patch: Partial<QuotaWindow> = {}): QuotaWindow => ({
  id: "primary",
  durationMins,
  usedPercent: 10,
  resetsAt: null,
  scope: null,
  ...patch,
});

const snap = (quota: ProviderSnapshot["quota"]) => ({ quota }) as ProviderSnapshot;

const providerSnap = (
  provider: ProviderSnapshot["provider"],
  state: ProviderSnapshot["status"]["state"],
  quota: ProviderSnapshot["quota"],
) => ({ provider, status: { state }, quota }) as unknown as ProviderSnapshot;

test("window names from their length", () => {
  assert.equal(windowLabel(w(300)), "5 小时窗口");
  assert.equal(windowLabel(w(10080)), "本周");
  assert.equal(windowLabel(w(1440)), "今日");
  assert.equal(windowLabel(w(2880)), "2 天窗口");
  assert.equal(windowLabel(w(90)), "90 分钟窗口");
  assert.equal(windowLabel(w(null, { id: "weekly_opus" })), "weekly_opus");
  assert.equal(windowLabel(w(10080, { scope: "Opus" })), "本周（Opus）");
});

test("reset times", () => {
  const now = 1_000_000_000;
  const at = (mins: number) => now + mins * 60_000;
  assert.equal(resetText(null, now), null);
  assert.equal(resetText(at(-1), now), "即将重置");
  assert.equal(resetText(at(42), now), "42 分钟后重置");
  assert.equal(resetText(at(130), now), "2 小时 10 分后重置");
  assert.equal(resetText(at(120), now), "2 小时后重置");
  assert.equal(resetText(at(3 * 1440 + 125), now), "3 天 2 小时后重置");
  assert.equal(resetText(at(1440), now), "1 天后重置");
});

test("levels and the fullest window across providers that could be read", () => {
  assert.equal(levelOf(79), "normal");
  assert.equal(levelOf(80), "warning");
  assert.equal(levelOf(95), "danger");
  assert.equal(peakPercent(null), null);
  assert.equal(peakPercent([snap(null), snap({ state: "unavailable", message: "x", updatedAt: 0 })]), null);
  assert.equal(
    peakPercent([
      snap({
        state: "ok",
        plan: null,
        windows: [w(300, { usedPercent: 42 }), w(10080, { usedPercent: 61 })],
        credits: null,
        updatedAt: 0,
      }),
      snap({ state: "ok", plan: "pro", windows: [w(10080, { usedPercent: 29 })], credits: null, updatedAt: 0 }),
    ]),
    61,
  );
});

test("last updated", () => {
  assert.equal(updatedText(0, 30_000), "刚刚更新");
  assert.equal(updatedText(0, 5 * 60_000), "5 分钟前更新");
  assert.equal(updatedText(0, 3 * 3_600_000), "3 小时前更新");
});

test("latest updated timestamp across providers", () => {
  assert.equal(latestUpdatedAt(null), null);
  assert.equal(latestUpdatedAt([]), null);
  assert.equal(latestUpdatedAt([snap(null)]), null);
  assert.equal(
    latestUpdatedAt([
      snap(null),
      snap({ state: "unavailable", message: "err", updatedAt: 100 }),
      snap({ state: "ok", plan: "pro", windows: [], credits: null, updatedAt: 250 }),
    ]),
    250,
  );
  assert.equal(
    latestUpdatedAt([
      snap({ state: "unavailable", message: "err", updatedAt: 400 }),
      snap({ state: "ok", plan: "pro", windows: [], credits: null, updatedAt: 250 }),
    ]),
    400,
  );
});

test("formatCredits adds thousands separators and keeps up to two decimals", () => {
  assert.equal(formatCredits("62492.1"), "62,492.1");
  assert.equal(formatCredits(62492.1), "62,492.1");
  assert.equal(formatCredits("62492.00"), "62,492");
  assert.equal(formatCredits("62492.10"), "62,492.1");
  assert.equal(formatCredits("62492.156"), "62,492.16");
  assert.equal(formatCredits("10.075"), "10.08");
  assert.equal(formatCredits("-10.075"), "-10.08");
  assert.equal(formatCredits("9007199254740993"), "9,007,199,254,740,993");
  assert.equal(formatCredits("999.999"), "1,000");
  assert.equal(formatCredits("1000000"), "1,000,000");
  assert.equal(formatCredits("0"), "0");
  assert.equal(formatCredits("-0.001"), "0");
  assert.equal(formatCredits("-0.005"), "-0.01");
  assert.equal(formatCredits("-1234.5"), "-1,234.5");
  assert.equal(formatCredits(" 4120.5 "), "4,120.5");
  assert.equal(formatCredits("1.5e4"), "15,000");
  assert.equal(formatCredits("1e-7"), "0");
  assert.equal(formatCredits(""), "");
  assert.equal(formatCredits("   "), "   ");
  assert.equal(formatCredits("N/A"), "N/A");
  assert.equal(formatCredits(Number.NaN), "NaN");
  assert.equal(formatCredits(Number.POSITIVE_INFINITY), "Infinity");
});

test("remainingPercent clamps overage and negative input into [0, 100]", () => {
  assert.equal(remainingPercent(0), 100);
  assert.equal(remainingPercent(9), 91);
  assert.equal(remainingPercent(80), 20);
  assert.equal(remainingPercent(95), 5);
  assert.equal(remainingPercent(100), 0);
  assert.equal(remainingPercent(125), 0);
  assert.equal(remainingPercent(-10), 100);
});

test("minRemainingPercent returns the lowest remaining share across readable windows", () => {
  assert.equal(minRemainingPercent(null), null);
  assert.equal(minRemainingPercent([snap(null), snap({ state: "unavailable", message: "x", updatedAt: 0 })]), null);
  assert.equal(
    minRemainingPercent([snap({ state: "ok", plan: "pro", windows: [], credits: null, updatedAt: 0 })]),
    null,
  );
  assert.equal(
    minRemainingPercent([
      snap({
        state: "ok",
        plan: null,
        windows: [w(300, { usedPercent: 0 }), w(10080, { usedPercent: 9 })],
        credits: null,
        updatedAt: 0,
      }),
      snap({ state: "ok", plan: "pro", windows: [w(10080, { usedPercent: 29 })], credits: null, updatedAt: 0 }),
    ]),
    71,
  );
  assert.equal(
    minRemainingPercent([
      snap({
        state: "ok",
        plan: null,
        windows: [w(300, { usedPercent: 115 }), w(10080, { usedPercent: 40 })],
        credits: null,
        updatedAt: 0,
      }),
    ]),
    0,
  );
  assert.equal(
    minRemainingPercent([
      snap({
        state: "ok",
        plan: null,
        windows: [w(300, { usedPercent: -5 })],
        credits: null,
        updatedAt: 0,
      }),
    ]),
    100,
  );
});

test("quotaHeaderMeta omits loading text and preserves latest updatedAt during checking or cold start", () => {
  const readyOk = providerSnap("codex", "ready", {
    state: "ok",
    plan: "pro",
    windows: [],
    credits: null,
    updatedAt: 100_000,
  });
  const checkingStale = providerSnap("antigravity", "checking", {
    state: "ok",
    plan: null,
    windows: [],
    credits: null,
    updatedAt: 90_000,
  });
  const checkingCold = providerSnap("antigravity", "checking", null);
  const readyCold = providerSnap("codex", "ready", null);
  const disconnected = providerSnap("claude", "not_logged_in", null);

  const refreshedOk = providerSnap("codex", "ready", {
    state: "ok",
    plan: "pro",
    windows: [],
    credits: null,
    updatedAt: 395_000,
  });

  assert.equal(quotaHeaderMeta(null, [], 120_000), null);
  assert.equal(quotaHeaderMeta([], [], 120_000), null);
  assert.equal(quotaHeaderMeta([checkingCold], [checkingCold], 120_000), null);
  assert.equal(quotaHeaderMeta([readyCold], [readyCold], 120_000), null);
  assert.equal(quotaHeaderMeta([checkingStale], [checkingStale], 120_000), "刚刚更新");
  assert.equal(quotaHeaderMeta([readyOk, checkingStale], [readyOk, checkingStale], 120_000), "刚刚更新");
  assert.equal(quotaHeaderMeta([readyOk], [readyOk], 120_000), "刚刚更新");
  assert.equal(quotaHeaderMeta([readyOk], [readyOk], 400_000), "5 分钟前更新");
  // Holds pre-refresh timestamp while full refresh is in flight even after one provider settles.
  assert.equal(
    quotaHeaderMeta([refreshedOk, checkingStale], [refreshedOk, checkingStale], 400_000, 100_000),
    "5 分钟前更新",
  );
  assert.equal(quotaHeaderMeta([refreshedOk, checkingCold], [refreshedOk, checkingCold], 400_000, null), null);
  assert.equal(
    quotaHeaderMeta([refreshedOk, checkingStale], [refreshedOk, checkingStale], 400_000, undefined),
    "刚刚更新",
  );
  assert.equal(quotaHeaderMeta([disconnected], [disconnected], 120_000), null);
});

test("quotaBodyKind preserves existing ok/unavailable bodies during checking and shows loading only on cold start", () => {
  const okQuota = {
    state: "ok" as const,
    plan: "pro",
    windows: [w(300, { usedPercent: 25 })],
    credits: null,
    updatedAt: 100_000,
  };
  const unavailableQuota = { state: "unavailable" as const, message: "timeout", updatedAt: 100_000 };

  assert.equal(quotaBodyKind(providerSnap("antigravity", "ready", okQuota)), "ok");
  assert.equal(quotaBodyKind(providerSnap("antigravity", "checking", okQuota)), "ok");
  assert.equal(quotaBodyKind(providerSnap("antigravity", "ready", unavailableQuota)), "unavailable");
  assert.equal(quotaBodyKind(providerSnap("antigravity", "checking", unavailableQuota)), "unavailable");
  assert.equal(quotaBodyKind(providerSnap("antigravity", "checking", null)), "loading");
  assert.equal(quotaBodyKind(providerSnap("antigravity", "ready", null)), "loading");
  assert.equal(quotaBodyKind(providerSnap("antigravity", "not_logged_in", okQuota)), "disconnected");
  assert.equal(quotaBodyKind(providerSnap("antigravity", "not_installed", null)), "disconnected");
  assert.equal(quotaBodyKind(providerSnap("antigravity", "error", unavailableQuota)), "disconnected");
  assert.equal(quotaBodyKind(providerSnap("antigravity", "version_too_old", null)), "disconnected");

  // pendingSwitch.version preserves existing quota; account/source hides stale quota immediately.
  const versionPending = {
    ...providerSnap("antigravity", "ready", okQuota),
    pendingSwitch: { reason: "version", detectedVersion: "1.6.5" },
  } as ProviderSnapshot;
  const accountPending = {
    ...providerSnap("antigravity", "ready", okQuota),
    pendingSwitch: { reason: "account" },
  } as ProviderSnapshot;
  const sourcePending = {
    ...providerSnap("antigravity", "ready", okQuota),
    pendingSwitch: { reason: "source" },
  } as ProviderSnapshot;
  assert.equal(quotaBodyKind(versionPending), "ok");
  assert.equal(quotaBodyKind(accountPending), "rebind_pending");
  assert.equal(quotaBodyKind(sourcePending), "rebind_pending");
  assert.equal(peakPercent([versionPending]), 25);
  assert.equal(peakPercent([accountPending, sourcePending]), null);
  assert.equal(minRemainingPercent([accountPending]), null);
  assert.equal(latestUpdatedAt([versionPending]), 100_000);
  assert.equal(latestUpdatedAt([accountPending, sourcePending]), null);
  assert.equal(quotaHeaderMeta([accountPending], [accountPending], 120_000), null);
});

test("reset cells express remaining time independently of the quota level", () => {
  const hour = 3600000;
  assert.deepEqual(resetSegments(w(300, { resetsAt: 3.5 * hour }), 0), [1, 1, 1, 0.5, 0]);
  assert.deepEqual(resetSegments(w(10080, { resetsAt: 60 * hour }), 0), [1, 1, 0.5, 0, 0, 0, 0]);
  assert.deepEqual(resetSegments(w(300, { resetsAt: 10 * hour }), 0), [1, 1, 1, 1, 1]);
  assert.deepEqual(resetSegments(w(300), 0), []);
  assert.deepEqual(resetSegments(w(10080, { resetsAt: hour }), hour), []);
  assert.deepEqual(resetSegments(w(60, { resetsAt: hour }), 0), []);
  assert.equal(cardTimeLeft(75 * hour, 0), "剩余 3 天 3 小时");
});
