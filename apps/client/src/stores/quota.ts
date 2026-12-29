// How quota reads in the app: window names, reset times and how close to the limit the closest window
// is. Pure (no NSH imports) so node:test can cover it.
import type { ProviderSnapshot, QuotaWindow } from "@suco/protocol/client";
import { tr, trPlural } from "./i18n.ts";
import { isProviderRebindPending } from "./providerMeta.ts";

/** A window at or past this share is shown in the warning color, at `QUOTA_DANGER` in the danger color. */
export const QUOTA_WARNING = 80;
export const QUOTA_DANGER = 95;

const HOUR = 60;
const DAY = 24 * HOUR;
const WEEK = 7 * DAY;

/** "5 小时窗口", "本周"…, from the window's length; the provider's id when it gave none. */
export function windowLabel(w: QuotaWindow): string {
  const mins = w.durationMins;
  let label: string;
  if (mins === null) label = w.id;
  else if (mins === WEEK) label = tr("quota.windowWeek");
  else if (mins === DAY) label = tr("quota.windowDay");
  else if (mins % DAY === 0) label = trPlural("quota.windowDays.one", "quota.windowDays.other", mins / DAY);
  else if (mins % HOUR === 0) label = trPlural("quota.windowHours.one", "quota.windowHours.other", mins / HOUR);
  else label = trPlural("quota.windowMins.one", "quota.windowMins.other", mins);
  return w.scope ? tr("quota.windowWithScope", { label, scope: w.scope }) : label;
}

/** Five hourly cells or seven daily cells. Unknown schedules retain their textual fallback. */
export function resetSegments(w: QuotaWindow, now: number): number[] {
  const count = w.durationMins === WEEK ? 7 : w.durationMins === 5 * HOUR ? 5 : 0;
  if (!count || !w.resetsAt || w.resetsAt <= now) return [];
  const left = (w.resetsAt - now) / (count === 7 ? 86_400_000 : 3_600_000);
  return Array.from({ length: count }, (_, i) => Math.min(1, Math.max(0, left - i)));
}

/** A short duration for the card tooltip, independent of the automatic reset schedule. */
export function cardTimeLeft(expiresAt: number, now: number): string {
  const total = Math.max(0, Math.ceil((expiresAt - now) / 60_000));
  const hours = Math.floor(total / HOUR);
  const mins = total % HOUR;
  const duration =
    hours >= 24
      ? tr("quota.card.daysLeft", { days: Math.floor(hours / 24), hours: hours % 24 })
      : hours
        ? tr("quota.card.hoursLeft", { hours, mins })
        : tr("quota.card.minsLeft", { mins });
  return tr("quota.card.remaining", { duration });
}

/** "2 小时 10 分后重置"; `null` when the provider gave no time. */
export function resetText(resetsAt: number | null, now: number): string | null {
  if (resetsAt === null) return null;
  const mins = Math.ceil((resetsAt - now) / 60_000);
  if (mins <= 0) return tr("quota.resetSoon");
  if (mins < HOUR) return trPlural("quota.resetMins.one", "quota.resetMins.other", mins);
  if (mins < DAY) {
    const m = mins % HOUR;
    return m === 0
      ? trPlural("quota.resetHours.one", "quota.resetHours.other", mins / HOUR)
      : tr("quota.resetHoursMins", { hours: Math.floor(mins / HOUR), mins: m });
  }
  const days = Math.floor(mins / DAY);
  const hours = Math.floor((mins % DAY) / HOUR);
  return hours === 0
    ? trPlural("quota.resetDays.one", "quota.resetDays.other", days)
    : tr("quota.resetDaysHours", { days, hours });
}

export type QuotaLevel = "normal" | "warning" | "danger";

export function levelOf(percent: number): QuotaLevel {
  if (percent >= QUOTA_DANGER) return "danger";
  if (percent >= QUOTA_WARNING) return "warning";
  return "normal";
}

/** Remaining share `[0, 100]` derived from a window's `usedPercent` (clamped for overage or negative input). */
export function remainingPercent(usedPercent: number): number {
  return Math.min(100, Math.max(0, 100 - usedPercent));
}

/** The fullest window across the providers whose quota could be read; `null` when none could. */
export function peakPercent(snapshots: readonly ProviderSnapshot[] | null): number | null {
  let peak: number | null = null;
  for (const s of snapshots ?? []) {
    if (isProviderRebindPending(s) || s.quota?.state !== "ok") continue;
    for (const w of s.quota.windows) if (peak === null || w.usedPercent > peak) peak = w.usedPercent;
  }
  return peak;
}

/** The lowest remaining share across readable provider windows, or `null` when none exist. */
export function minRemainingPercent(snapshots: readonly ProviderSnapshot[] | null): number | null {
  const peak = peakPercent(snapshots);
  return peak === null ? null : remainingPercent(peak);
}

/** "3 分钟前更新". */
export function updatedText(updatedAt: number, now: number): string {
  const mins = Math.floor((now - updatedAt) / 60_000);
  if (mins < 1) return tr("quota.updatedJustNow");
  if (mins < HOUR) return trPlural("quota.updatedMins.one", "quota.updatedMins.other", mins);
  if (mins < DAY) return trPlural("quota.updatedHours.one", "quota.updatedHours.other", Math.floor(mins / HOUR));
  return trPlural("quota.updatedDays.one", "quota.updatedDays.other", Math.floor(mins / DAY));
}

/** Most recent quota `updatedAt` across `snapshots`, or `null` when none have a quota reading yet. */
export function latestUpdatedAt(snapshots: readonly ProviderSnapshot[] | null): number | null {
  let latest: number | null = null;
  for (const s of snapshots ?? []) {
    if (isProviderRebindPending(s)) continue;
    const at = s.quota?.updatedAt;
    if (at !== undefined && (latest === null || at > latest)) latest = at;
  }
  return latest;
}

export type QuotaBodyKind = "loading" | "disconnected" | "rebind_pending" | "unavailable" | "ok" | "none";

/**
 * Which body state a provider quota card renders. Keeps existing `ok` / `unavailable` content visible even if
 * `status.state` briefly enters `"checking"` during a background full refresh, preventing card height jumps,
 * while hiding stale quota immediately when an account/source rebind is pending.
 */
export function quotaBodyKind(snapshot: ProviderSnapshot): QuotaBodyKind {
  if (isProviderRebindPending(snapshot)) return "rebind_pending";
  const state = snapshot.status.state;
  if (state !== "ready" && state !== "checking") return "disconnected";
  if (snapshot.quota?.state === "ok") return "ok";
  if (snapshot.quota?.state === "unavailable") return "unavailable";
  if (state === "checking" || snapshot.quota === null) return "loading";
  return "none";
}

/**
 * Header status line for the quota popover: the latest aggregated `updatedAt` across active providers, or `null`
 * before providers load or when no active provider has a quota reading yet. Pass `frozenUpdatedAt` while a full
 * refresh is in flight to hold the pre-refresh timestamp until every provider settles.
 */
export function quotaHeaderMeta(
  allProviders: readonly ProviderSnapshot[] | null,
  active: readonly ProviderSnapshot[],
  now: number,
  frozenUpdatedAt?: number | null,
): string | null {
  if (allProviders === null || active.length === 0) return null;
  const target = frozenUpdatedAt !== undefined ? frozenUpdatedAt : latestUpdatedAt(active);
  return target !== null ? updatedText(target, now) : null;
}

const MAX_DECIMAL_EXPONENT = 100;

/**
 * Formats a decimal credit balance with thousands separators and up to 2 decimals using exact decimal string
 * arithmetic (avoiding IEEE-754 integer precision loss and binary rounding drift); falls back to raw input on failure.
 */
export function formatCredits(balance: string | number): string {
  const original = String(balance);
  if (typeof balance === "number" && !Number.isFinite(balance)) return original;
  const trimmed = original.trim();
  if (trimmed === "") return original;
  const match = /^([+-])?(?:(\d+)(?:\.(\d*))?|\.(\d+))(?:[eE]([+-]?\d+))?$/.exec(trimmed);
  if (!match) return original;
  const negative = match[1] === "-";
  const rawInt = match[2] ?? "0";
  const rawFrac = match[3] ?? match[4] ?? "";
  const exp = match[5] ? Number(match[5]) : 0;
  if (!Number.isSafeInteger(exp) || Math.abs(exp) > MAX_DECIMAL_EXPONENT) return original;

  const digits = rawInt + rawFrac;
  const point = rawInt.length + exp;
  let intPart: string;
  let fracPart: string;
  if (point <= 0) {
    intPart = "0";
    fracPart = "0".repeat(-point) + digits;
  } else if (point >= digits.length) {
    intPart = digits + "0".repeat(point - digits.length);
    fracPart = "";
  } else {
    intPart = digits.slice(0, point);
    fracPart = digits.slice(point);
  }
  intPart = intPart.replace(/^0+(?=\d)/, "") || "0";

  let keptFrac = fracPart.slice(0, 2).padEnd(2, "0");
  const roundDigit = fracPart.length > 2 ? fracPart.charCodeAt(2) - 48 : 0;
  if (roundDigit >= 5) {
    const combined = (intPart + keptFrac).split("");
    let carry = 1;
    for (let i = combined.length - 1; i >= 0 && carry > 0; i--) {
      const sum = combined[i]!.charCodeAt(0) - 48 + carry;
      if (sum === 10) {
        combined[i] = "0";
      } else {
        combined[i] = String(sum);
        carry = 0;
      }
    }
    if (carry > 0) combined.unshift("1");
    const next = combined.join("");
    intPart = next.slice(0, next.length - 2) || "0";
    keptFrac = next.slice(next.length - 2);
  }

  const cleanFrac = keptFrac.replace(/0+$/, "");
  const isZero = intPart === "0" && cleanFrac === "";
  const grouped = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const sign = negative && !isZero ? "-" : "";
  return cleanFrac ? `${sign}${grouped}.${cleanFrac}` : `${sign}${grouped}`;
}
