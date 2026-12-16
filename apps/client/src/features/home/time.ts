// Short relative times for lists ("刚刚" / "Just now", "3 分钟前" / "3 mins ago", "昨天" / "Yesterday",
// "12月3日" / "Dec 3"), and the exact time they stand for. Pure, for node:test.
import { currentLocale, tr, trPlural } from "../../stores/i18n.ts";
import type { AppLocale } from "../../stores/locale.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const EN_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;

const sameDay = (a: Date, b: Date) =>
  a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();

function formatMonthDay(date: Date, locale: AppLocale, includeYear: boolean): string {
  if (locale === "en") {
    const base = `${EN_MONTHS[date.getMonth()]} ${date.getDate()}`;
    return includeYear ? `${base}, ${date.getFullYear()}` : base;
  }
  const base = `${date.getMonth() + 1}月${date.getDate()}日`;
  return includeYear ? `${date.getFullYear()}年${base}` : base;
}

export function relativeTime(at: number, now: number, locale: AppLocale = currentLocale()): string {
  const ago = now - at;
  if (ago < MINUTE) return locale === currentLocale() ? tr("time.justNow") : locale === "en" ? "Just now" : "刚刚";
  if (ago < HOUR) {
    const count = Math.floor(ago / MINUTE);
    if (locale === currentLocale()) return trPlural("time.minutesAgo.one", "time.minutesAgo.other", count);
    return locale === "en" ? (count === 1 ? "1 min ago" : `${count} mins ago`) : `${count} 分钟前`;
  }
  const then = new Date(at);
  const today = new Date(now);
  if (sameDay(then, today)) {
    const count = Math.floor(ago / HOUR);
    if (locale === currentLocale()) return trPlural("time.hoursAgo.one", "time.hoursAgo.other", count);
    return locale === "en" ? (count === 1 ? "1 hr ago" : `${count} hrs ago`) : `${count} 小时前`;
  }
  const yesterday = new Date(now);
  yesterday.setDate(yesterday.getDate() - 1);
  if (sameDay(then, yesterday)) {
    return locale === currentLocale() ? tr("time.yesterday") : locale === "en" ? "Yesterday" : "昨天";
  }
  return formatMonthDay(then, locale, then.getFullYear() !== today.getFullYear());
}

const pad = (n: number) => String(n).padStart(2, "0");

/** The date and time to the minute ("12月3日 09:05" / "Dec 3, 09:05"), with the year when it is not this year's. */
export function exactTime(at: number, now: number, locale: AppLocale = currentLocale()): string {
  const then = new Date(at);
  const includeYear = then.getFullYear() !== new Date(now).getFullYear();
  const clock = `${pad(then.getHours())}:${pad(then.getMinutes())}`;
  const day = formatMonthDay(then, locale, includeYear);
  return locale === "en" ? `${day}, ${clock}` : `${day} ${clock}`;
}
