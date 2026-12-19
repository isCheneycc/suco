import type { LiveDelta } from "@suco/protocol";

export const DEFAULT_LIVE_DELTA_COALESCE_MS = 16;
/** Flush early if a single item accumulates large bursts (e.g. noisy command output) well below FRAME_BUDGET. */
export const DEFAULT_LIVE_DELTA_MAX_CHARS = 64 * 1024;

export interface LiveDeltaCoalescerOptions {
  windowMs?: number;
  maxChars?: number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

/**
 * Coalesces bursts of `live.delta` messages per `(threadId, turnId, itemId, kind)` over a short frame window
 * (default 16ms) before WebSocket serialization. Callers must invoke `flush()` synchronously before sending
 * any non-delta live message, orchestration event batch, or initial `live` snapshot to preserve strict ordering.
 */
export class LiveDeltaCoalescer {
  readonly #emit: (delta: LiveDelta) => void;
  readonly #windowMs: number;
  readonly #maxChars: number;
  readonly #setTimer: (fn: () => void, ms: number) => unknown;
  readonly #clearTimer: (handle: unknown) => void;
  readonly #pending = new Map<string, LiveDelta>();
  #timer: unknown = null;

  constructor(emit: (delta: LiveDelta) => void, options: LiveDeltaCoalescerOptions = {}) {
    this.#emit = emit;
    this.#windowMs = options.windowMs ?? DEFAULT_LIVE_DELTA_COALESCE_MS;
    this.#maxChars = options.maxChars ?? DEFAULT_LIVE_DELTA_MAX_CHARS;
    this.#setTimer =
      options.setTimer ??
      ((fn, ms) => {
        const handle = setTimeout(fn, ms);
        handle.unref?.();
        return handle;
      });
    this.#clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  }

  get pendingCount(): number {
    return this.#pending.size;
  }

  push(delta: LiveDelta): void {
    if (this.#windowMs <= 0) {
      this.#emit(delta);
      return;
    }
    const key = `${delta.threadId}\0${delta.turnId}\0${delta.itemId}\0${delta.kind}`;
    const existing = this.#pending.get(key);
    if (existing) {
      if (existing.phase !== delta.phase) {
        // Preserve phase transitions in exact causal order.
        this.flush();
        this.#pending.set(key, { ...delta });
        this.#schedule();
        return;
      }
      const combined = existing.text + delta.text;
      if (combined.length >= this.#maxChars) {
        existing.text = combined;
        this.flush();
        return;
      }
      existing.text = combined;
      return;
    }
    if (delta.text.length >= this.#maxChars) {
      this.flush();
      this.#emit(delta);
      return;
    }
    this.#pending.set(key, { ...delta });
    this.#schedule();
  }

  flush(): void {
    this.#cancelTimer();
    if (this.#pending.size === 0) return;
    const batch = [...this.#pending.values()];
    this.#pending.clear();
    for (const delta of batch) this.#emit(delta);
  }

  clear(): void {
    this.#cancelTimer();
    this.#pending.clear();
  }

  #schedule(): void {
    if (this.#timer !== null) return;
    this.#timer = this.#setTimer(() => {
      this.#timer = null;
      this.flush();
    }, this.#windowMs);
  }

  #cancelTimer(): void {
    if (this.#timer === null) return;
    const handle = this.#timer;
    this.#timer = null;
    this.#clearTimer(handle);
  }
}
