// Whether Claude's fast mode can serve this account. The discovery probe opts in (`fastMode: true`), so the CLI's
// answer is about the account (e.g. `extra_usage_disabled`), not the opt-in. Right after start the account check is
// still running: `fast_mode_state: "off"` with no reason; the reason comes about a second later and only a fresh
// `reinitialize()` shows it (CLI 2.1.337: 1.2 s, each re-read about 10 ms).

export type FastModeAvailability = { available: boolean | null; reason: string | null };

const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
const field = (v: unknown, key: string): unknown =>
  v && typeof v === "object" ? (v as Record<string, unknown>)[key] : undefined;

/** Re-reads until the check is in, for at most `budgetMs`; then `available: null` (unknown, a turn finds out). */
export async function settleFastMode(
  first: unknown,
  reread: () => Promise<unknown>,
  options: { budgetMs?: number; intervalMs?: number; wait?: (ms: number) => Promise<void> } = {},
): Promise<FastModeAvailability> {
  const { budgetMs = 5_000, intervalMs = 300 } = options;
  const wait = options.wait ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  let init = first;
  for (let waited = 0; ; waited += intervalMs) {
    const reason = str(field(init, "fast_mode_disabled_reason"));
    const state = str(field(init, "fast_mode_state"));
    if (reason !== null && reason !== "pending") return { available: false, reason };
    // A CLI that does not report the state: only the reason tells (none: available).
    if (state === null) return { available: reason === null ? true : null, reason: null };
    if (state === "on" || state === "cooldown") return { available: true, reason: null };
    if (waited >= budgetMs) return { available: null, reason: null };
    await wait(intervalMs);
    init = await reread();
  }
}
