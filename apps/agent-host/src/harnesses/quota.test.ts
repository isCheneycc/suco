import assert from "node:assert/strict";
import { test } from "node:test";
import { claudeQuotaFromRateLimitEvent, claudeQuotaFromUsage, codexQuota, codexQuotaRead } from "./quota.ts";

const NOW = 1_800_000_000_000;

// Recorded provider quota response shapes (trimmed).
const claudeUsage = {
  subscription_type: "max",
  rate_limits_available: true,
  rate_limits: {
    five_hour: { utilization: 25, utilization_precise: 25, resets_at: "2026-12-05T19:09:59.718533+00:00" },
    seven_day: { utilization: 57, resets_at: "2026-12-07T14:59:59.718560+00:00" },
    seven_day_opus: null,
    model_scoped: [{ display_name: "Fable", utilization: 17, resets_at: "2026-12-08T00:00:00+00:00" }],
    cinder_cove: null,
  },
};

test("Claude get_usage: percent windows with ISO resets, including per-model weekly limits", () => {
  const quota = claudeQuotaFromUsage(claudeUsage, NOW);
  assert.ok(quota.state === "ok");
  assert.equal(quota.plan, "max");
  assert.deepEqual(
    quota.windows.map((w) => [w.id, w.durationMins, w.usedPercent, w.scope]),
    [
      ["five_hour", 300, 25, null],
      ["seven_day", 10080, 57, null],
      ["seven_day:Fable", 10080, 17, "Fable"],
    ],
  );
  assert.equal(quota.windows[0]!.resetsAt, Date.parse("2026-12-05T19:09:59.718533+00:00"));
});

test("Claude get_usage without limits or with an unexpected shape is unavailable, never 0 %", () => {
  assert.equal(claudeQuotaFromUsage({ rate_limits_available: false }, NOW).state, "unavailable");
  assert.equal(claudeQuotaFromUsage("garbage", NOW).state, "unavailable");
  const missing = claudeQuotaFromUsage({ rate_limits: { five_hour: { utilization: null } } }, NOW);
  assert.ok(missing.state === "ok");
  assert.deepEqual(missing.windows, [], "an unreadable window is left out");
});

test("rate_limit_event updates windows from 0–1 utilization and epoch seconds", () => {
  const base = claudeQuotaFromUsage(claudeUsage, NOW);
  const event = {
    status: "allowed",
    unifiedWindows: {
      five_hour: { utilization: 0.26, resetsAt: 1796497800, status: "allowed" },
      seven_day: { utilization: 0.57, resetsAt: 1796655600 },
    },
  };
  const next = claudeQuotaFromRateLimitEvent(base, event, NOW + 1);
  assert.ok(next?.state === "ok");
  assert.equal(next.windows.find((w) => w.id === "five_hour")!.usedPercent, 26);
  assert.equal(next.windows.find((w) => w.id === "five_hour")!.resetsAt, 1796497800 * 1000);
  assert.equal(next.windows.length, 3, "the per-model window is kept");
  assert.equal(claudeQuotaFromRateLimitEvent(base, { status: "allowed" }, NOW), null, "nothing usable");
  assert.equal(claudeQuotaFromRateLimitEvent(null, event, NOW), null, "nothing to update");
});

test("Codex: only the windows the plan has (Pro: weekly only), plus credits", () => {
  const quota = codexQuota(
    {
      limitId: "codex",
      primary: { usedPercent: 29, windowDurationMins: 10080, resetsAt: 1796889199 },
      secondary: null,
      credits: { hasCredits: true, unlimited: false, balance: "62500.0000000000" },
      planType: "pro",
    },
    NOW,
  );
  assert.deepEqual(quota, {
    state: "ok",
    plan: "pro",
    windows: [{ id: "codex:primary", durationMins: 10080, usedPercent: 29, resetsAt: 1796889199000, scope: null }],
    credits: { balance: "62500.0000000000", unlimited: false },
    updatedAt: NOW,
  });
  assert.equal(codexQuota({ primary: { usedPercent: "high" } }, NOW).state, "unavailable");
});

test("Codex resets: skip expired, unknown and spent cards, select earliest expiry and protect opaque ids", () => {
  const row = { id: "permanent", status: "available", resetType: "codexRateLimits", expiresAt: null };
  const date = NOW / 1000;
  const read = (credits: unknown, accountId = "a") =>
    codexQuotaRead({ accountId, rateLimits: {}, rateLimitResetCredits: { availableCount: 6, credits } }, NOW);
  const cards = [
    row,
    { ...row, expiresAt: date + 30, id: "later" },
    { ...row, expiresAt: date + 10, id: "chosen" },
    { ...row, expiresAt: date },
    { ...row, expiresAt: date + 2, status: "redeeming" },
    { ...row, expiresAt: date + 3, resetType: "unknown" },
  ];
  const { quota, creditId } = read(cards);
  assert.ok(quota.state === "ok" && quota.resetCredits?.next);
  assert.equal(creditId, "chosen");
  assert.equal(quota.resetCredits.next.expiresAt, NOW + 10000);
  assert.equal(quota.resetCredits.availableCount, 6);
  assert.ok(!JSON.stringify(quota).includes("chosen"));
  assert.notDeepEqual(read(cards, "b").quota, quota);
  assert.equal(read([row]).creditId, "permanent");
  const missing = read(null).quota;
  assert.ok(missing.state === "ok");
  assert.deepEqual(missing.resetCredits, { availableCount: 6, next: null });
});
