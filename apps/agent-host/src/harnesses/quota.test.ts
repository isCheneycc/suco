import assert from "node:assert/strict";
import { test } from "node:test";
import { codexQuota, codexQuotaRead } from "./quota.ts";

const NOW = 1_800_000_000_000;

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
