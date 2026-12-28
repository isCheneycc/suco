import { createHash } from "node:crypto";
import { currentResetWindows, type Quota, type QuotaWindow } from "@suco/protocol";
import { z } from "zod";

const num = z.number().finite();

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
