import type { ProviderId } from "@suco/protocol";

export interface DetectionRecoveryOptions {
  delayMs?: (attempt: number, provider: ProviderId) => number;
  schedule?: (delayMs: number, callback: () => void) => () => void;
}

const BACKOFF_MS = [3_000, 5_000, 15_000, 30_000, 60_000, 60_000];
const defaultDelay = (attempt: number) => BACKOFF_MS[attempt] ?? 5 * 60_000;
function scheduleTimeout(delayMs: number, callback: () => void) {
  const timer = setTimeout(callback, delayMs);
  timer.unref();
  return () => clearTimeout(timer);
}

interface Recovery {
  attempt: number;
  cancel?: () => void;
}

/** One-shot timers only. The owner reports the next failure after detection settles. */
export class DetectionRecovery {
  readonly #pending = new Map<ProviderId, Recovery>();
  readonly #retry: (provider: ProviderId) => void;
  readonly #delayMs: NonNullable<DetectionRecoveryOptions["delayMs"]>;
  readonly #schedule: NonNullable<DetectionRecoveryOptions["schedule"]>;

  constructor(retry: (provider: ProviderId) => void, options: DetectionRecoveryOptions = {}) {
    this.#retry = retry;
    this.#delayMs = options.delayMs ?? defaultDelay;
    this.#schedule = options.schedule ?? scheduleTimeout;
  }

  reset(provider: ProviderId): void {
    this.#pending.get(provider)?.cancel?.();
    this.#pending.delete(provider);
  }

  /** A manual check joining an active retry shares its result, starting fresh on the next failure. */
  restartInFlight(provider: ProviderId): void {
    const entry = this.#pending.get(provider);
    if (entry && !entry.cancel) entry.attempt = 0;
  }

  /** Keep the failure known while an upgrade/setup owns the CLI, even if it aborts before re-detection. */
  pause(provider: ProviderId): void {
    if (!this.#pending.has(provider)) return;
    this.reset(provider);
    this.#pending.set(provider, { attempt: 0 });
  }

  failed(provider: ProviderId, paused = false): void {
    const attempt = this.#pending.get(provider)?.attempt ?? 0;
    this.reset(provider);
    this.#pending.set(provider, { attempt });
    if (!paused) this.resume(provider);
  }

  resume(provider: ProviderId): void {
    const entry = this.#pending.get(provider);
    if (!entry || entry.cancel) return;
    entry.cancel = this.#schedule(this.#delayMs(entry.attempt, provider), () => {
      if (this.#pending.get(provider) !== entry) return;
      this.#pending.set(provider, { attempt: entry.attempt + 1 });
      this.#retry(provider);
    });
  }
}
