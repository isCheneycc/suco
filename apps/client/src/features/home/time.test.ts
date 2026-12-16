import assert from "node:assert/strict";
import { test } from "node:test";
import { exactTime, relativeTime } from "./time.ts";

const at = (y: number, m: number, d: number, h = 12, min = 0) => new Date(y, m, d, h, min).getTime();

test("relative times step from just now to a date", () => {
  const now = new Date(2026, 11, 6, 15, 0).getTime();
  assert.equal(relativeTime(now - 30_000, now), "刚刚");
  assert.equal(relativeTime(now - 5 * 60_000, now), "5 分钟前");
  assert.equal(relativeTime(at(2026, 11, 6, 9), now), "6 小时前");
  assert.equal(relativeTime(at(2026, 11, 5, 23), now), "昨天");
  assert.equal(relativeTime(at(2026, 10, 30), now), "11月30日");
  assert.equal(relativeTime(at(2025, 0, 2), now), "2025年1月2日");
});

test("exact times read to the minute, with the year only when it is another one", () => {
  const now = new Date(2026, 11, 6, 15, 0).getTime();
  assert.equal(exactTime(at(2026, 11, 6, 9, 5), now), "12月6日 09:05");
  assert.equal(exactTime(at(2026, 0, 31, 23, 59), now), "1月31日 23:59");
  assert.equal(exactTime(at(2025, 11, 31, 0, 0), now), "2025年12月31日 00:00");
});

test("relative and exact times format correctly in English including singular/plural and cross-day/cross-year dates", () => {
  const now = new Date(2026, 11, 6, 15, 0).getTime();
  assert.equal(relativeTime(now - 30_000, now, "en"), "Just now");
  assert.equal(relativeTime(now - 60_000, now, "en"), "1 min ago");
  assert.equal(relativeTime(now - 5 * 60_000, now, "en"), "5 mins ago");
  assert.equal(relativeTime(at(2026, 11, 6, 14), now, "en"), "1 hr ago");
  assert.equal(relativeTime(at(2026, 11, 6, 9), now, "en"), "6 hrs ago");
  assert.equal(relativeTime(at(2026, 11, 5, 23), now, "en"), "Yesterday");
  assert.equal(relativeTime(at(2026, 10, 30), now, "en"), "Nov 30");
  assert.equal(relativeTime(at(2025, 0, 2), now, "en"), "Jan 2, 2025");

  assert.equal(exactTime(at(2026, 11, 6, 9, 5), now, "en"), "Dec 6, 09:05");
  assert.equal(exactTime(at(2026, 0, 31, 23, 59), now, "en"), "Jan 31, 23:59");
  assert.equal(exactTime(at(2025, 11, 31, 0, 0), now, "en"), "Dec 31, 2025, 00:00");
});
