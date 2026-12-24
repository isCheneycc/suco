import { createHash } from "node:crypto";
import { currentResetWindows, type Quota, type QuotaWindow } from "@suco/protocol";
import { z } from "zod";

// Quota normalization. Claude's get_usage is an experimental API with undeclared fields and Codex's plans differ
// in which windows exist, so everything is parsed loosely and missing data stays missing: a window that
// cannot be read is left out, never reported as 0 %.

const FIVE_HOURS = 300;
const WEEK = 10_080;

const num = z.number().finite();
const ClaudeWindow = z.looseObject({ utilization: num.nullish(), resets_at: z.string().nullish() }).nullish();
const ClaudeUsage = z.looseObject({
  subscription_type: z.string().nullish(),
  rate_limits_available: z.boolean().nullish(),
  rate_limits: z
    .looseObject({
      five_hour: ClaudeWindow,
      seven_day: ClaudeWindow,
      model_scoped: z
        .array(
          z.looseObject({
            display_name: z.string().nullish(),
            utilization: num.nullish(),
            resets_at: z.string().nullish(),
          }),
        )
        .nullish(),
    })
    .nullish(),
});

const isoToMs = (iso: string | null | undefined) => {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
};

/** From Claude's `get_usage` control response (percent 0–100, ISO reset times). */
export function claudeQuotaFromUsage(raw: unknown, now: number): Quota {
  const parsed = ClaudeUsage.safeParse(raw);
  if (!parsed.success)
    return { state: "unavailable", message: `unexpected get_usage shape: ${parsed.error.message}`, updatedAt: now };
  const usage = parsed.data;
  if (usage.rate_limits_available === false || !usage.rate_limits) {
    return { state: "unavailable", message: "this account reports no rate limits", updatedAt: now };
  }
  const windows: QuotaWindow[] = [];
  const add = (id: string, durationMins: number, w: z.infer<typeof ClaudeWindow>, scope: string | null = null) => {
    if (w?.utilization === null || w?.utilization === undefined) return;
    windows.push({ id, durationMins, usedPercent: w.utilization, resetsAt: isoToMs(w.resets_at), scope });
  };
  add("five_hour", FIVE_HOURS, usage.rate_limits.five_hour);
  add("seven_day", WEEK, usage.rate_limits.seven_day);
  for (const scoped of usage.rate_limits.model_scoped ?? []) {
    const name = scoped.display_name ?? "model";
    add(`seven_day:${name}`, WEEK, scoped, name);
  }
  return { state: "ok", plan: usage.subscription_type ?? null, windows, credits: null, updatedAt: now };
}

const UnifiedWindow = z.looseObject({ utilization: num.nullish(), resetsAt: num.nullish() });
const RateLimitInfo = z.looseObject({ unifiedWindows: z.record(z.string(), UnifiedWindow).nullish() });

/**
 * Updates windows from a `rate_limit_event` (utilization 0–1, epoch seconds). Returns `null` when the event
 * carries nothing usable or there is no readable quota to update.
 */
export function claudeQuotaFromRateLimitEvent(
  current: Quota | null,
  rateLimitInfo: unknown,
  now: number,
): Quota | null {
  const info = RateLimitInfo.safeParse(rateLimitInfo);
  if (!info.success || !info.data.unifiedWindows || current?.state !== "ok") return null;
  const durations: Record<string, number> = { five_hour: FIVE_HOURS, seven_day: WEEK };
  const windows = [...current.windows];
  let changed = false;
  for (const [id, w] of Object.entries(info.data.unifiedWindows)) {
    if (w.utilization === null || w.utilization === undefined) continue;
    const next: QuotaWindow = {
      id,
      durationMins: durations[id] ?? null,
      usedPercent: Math.round(w.utilization * 1000) / 10,
      resetsAt: w.resetsAt ? w.resetsAt * 1000 : null,
      scope: null,
    };
    const index = windows.findIndex((existing) => existing.id === id);
    if (index >= 0) windows[index] = { ...next, durationMins: windows[index]!.durationMins ?? next.durationMins };
    else windows.push(next);
    changed = true;
  }
  return changed ? { ...current, windows, updatedAt: now } : null;
}

const CodexWindow = z
  .looseObject({ usedPercent: num, windowDurationMins: num.nullish(), resetsAt: num.nullish() })
  .nullish();
const CodexSnapshot = z.looseObject({
  limitId: z.string().nullish(),
  primary: CodexWindow,
  secondary: CodexWindow,
  credits: z
    .looseObject({ hasCredits: z.boolean().nullish(), unlimited: z.boolean().nullish(), balance: z.string().nullish() })
    .nullish(),
  planType: z.string().nullish(),
});

/** From Codex's `account/rateLimits/read` result or an `account/rateLimits/updated` snapshot. */
export function codexQuota(snapshot: unknown, now: number): Quota {
  const parsed = CodexSnapshot.safeParse(snapshot);
  if (!parsed.success)
    return { state: "unavailable", message: `unexpected rate limit shape: ${parsed.error.message}`, updatedAt: now };
  const s = parsed.data;
  const windows: QuotaWindow[] = [];
  for (const [slot, w] of [
    ["primary", s.primary],
    ["secondary", s.secondary],
  ] as const) {
    if (!w) continue;
    windows.push({
      id: `${s.limitId ?? "codex"}:${slot}`,
      durationMins: w.windowDurationMins ?? null,
      usedPercent: w.usedPercent,
      resetsAt: w.resetsAt ? w.resetsAt * 1000 : null,
      scope: null,
    });
  }
  const credits =
    s.credits?.hasCredits && s.credits.balance !== null && s.credits.balance !== undefined
      ? { balance: s.credits.balance, unlimited: s.credits.unlimited ?? false }
      : null;
  return { state: "ok", plan: s.planType ?? null, windows, credits, updatedAt: now };
}

const CodexCards = z.object({
  availableCount: z.int().nonnegative(),
  credits: z
    .array(
      z.object({
        id: z.string().min(1),
        status: z.string(),
        resetType: z.string(),
        expiresAt: z.int().nonnegative().max(8_640_000_000_000).nullable(),
      }),
    )
    .nullish(),
});

/** Full reads alone carry card details. Never derive a count from the potentially truncated list. */
export function codexQuotaRead(result: Record<string, unknown>, now: number) {
  const quota = codexQuota(result.rateLimits, now);
  if (quota.state !== "ok" || result.rateLimitResetCredits == null) return { quota, creditId: null };
  const parsed = CodexCards.safeParse(result.rateLimitResetCredits);
  if (!parsed.success) throw new Error("Invalid Codex reset credits: " + parsed.error.message);
  const { availableCount, credits } = parsed.data;
  const first =
    availableCount > 0
      ? credits
          ?.filter(
            (c) =>
              c.status === "available" &&
              c.resetType === "codexRateLimits" &&
              (c.expiresAt === null || c.expiresAt * 1000 > now),
          )
          .toSorted((a, b) => (a.expiresAt ?? Infinity) - (b.expiresAt ?? Infinity))[0]
      : undefined;
  // A reset may still be allowed by a second window after the first rolls over.
  // Bind consent to the covered cycles while allowing ongoing usage within each cycle.
  const cycles = currentResetWindows(quota.windows, now).map((w) => [w.id, w.durationMins, w.resetsAt]);
  const next = first
    ? {
        key: createHash("sha256")
          .update(JSON.stringify([result.accountId, first.id, first.expiresAt, cycles]))
          .digest("hex"),
        expiresAt: first.expiresAt === null ? null : first.expiresAt * 1000,
      }
    : null;
  return { quota: { ...quota, resetCredits: { availableCount, next } }, creditId: first?.id ?? null };
}
