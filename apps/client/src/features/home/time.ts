// Short relative times for lists ("刚刚", "3 分钟前", "昨天", "12月3日"), and the exact time they stand for.
// Pure, for node:test.

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

const sameDay = (a: Date, b: Date) =>
  a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();

export function relativeTime(at: number, now: number): string {
  const ago = now - at;
  if (ago < MINUTE) return "刚刚";
  if (ago < HOUR) return `${Math.floor(ago / MINUTE)} 分钟前`;
  const then = new Date(at);
  const today = new Date(now);
  if (sameDay(then, today)) return `${Math.floor(ago / HOUR)} 小时前`;
  const yesterday = new Date(now);
  yesterday.setDate(yesterday.getDate() - 1);
  if (sameDay(then, yesterday)) return "昨天";
  if (then.getFullYear() === today.getFullYear()) return `${then.getMonth() + 1}月${then.getDate()}日`;
  return `${then.getFullYear()}年${then.getMonth() + 1}月${then.getDate()}日`;
}

const pad = (n: number) => String(n).padStart(2, "0");

/** The date and time to the minute ("12月3日 09:05"), with the year when it is not this year's. */
export function exactTime(at: number, now: number): string {
  const then = new Date(at);
  const day = `${then.getMonth() + 1}月${then.getDate()}日 ${pad(then.getHours())}:${pad(then.getMinutes())}`;
  return then.getFullYear() === new Date(now).getFullYear() ? day : `${then.getFullYear()}年${day}`;
}
