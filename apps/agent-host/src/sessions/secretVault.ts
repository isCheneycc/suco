// Volatile in-memory vault for plaintext `user_input` answers that contain `isSecret: true` questions.
// Plaintext answers live strictly in RAM between RPC validation and the single provider delivery,
// are erased immediately upon consumption, rollback, session close, or TTL expiry, and are never persisted.
import type { RuntimeAnswer } from "@suco/protocol";

export const DEFAULT_SECRET_VAULT_TTL_MS = 5 * 60 * 1000;

interface VaultEntry {
  readonly threadId: string;
  readonly requestId: string;
  readonly commandId: string;
  readonly answer: RuntimeAnswer;
  readonly expiresAt: number;
}

export class SecretAnswerVault {
  readonly #entries = new Map<string, VaultEntry>();
  readonly #now: () => number;
  readonly #ttlMs: number;

  constructor(options: { now?: () => number; ttlMs?: number } = {}) {
    this.#now = options.now ?? Date.now;
    this.#ttlMs = options.ttlMs ?? DEFAULT_SECRET_VAULT_TTL_MS;
  }

  get size(): number {
    this.#prune();
    return this.#entries.size;
  }

  store(threadId: string, requestId: string, commandId: string, answer: RuntimeAnswer): void {
    this.#prune();
    const key = entryKey(requestId, commandId);
    this.#entries.set(key, {
      threadId,
      requestId,
      commandId,
      answer,
      expiresAt: this.#now() + this.#ttlMs,
    });
  }

  /** Consumes and immediately erases the plaintext answer for `(requestId, commandId)`. */
  take(requestId: string, commandId: string | null | undefined): RuntimeAnswer | undefined {
    this.#prune();
    if (commandId) {
      const key = entryKey(requestId, commandId);
      const entry = this.#entries.get(key);
      if (!entry) return undefined;
      this.#entries.delete(key);
      return entry.answer;
    }
    for (const [key, entry] of this.#entries) {
      if (entry.requestId === requestId) {
        this.#entries.delete(key);
        return entry.answer;
      }
    }
    return undefined;
  }

  delete(requestId: string, commandId: string): void {
    this.#entries.delete(entryKey(requestId, commandId));
  }

  clearRequest(requestId: string): void {
    for (const [key, entry] of this.#entries) {
      if (entry.requestId === requestId) this.#entries.delete(key);
    }
  }

  clearThread(threadId: string): void {
    for (const [key, entry] of this.#entries) {
      if (entry.threadId === threadId) this.#entries.delete(key);
    }
  }

  clearAll(): void {
    this.#entries.clear();
  }

  #prune(): void {
    const now = this.#now();
    for (const [key, entry] of this.#entries) {
      if (entry.expiresAt <= now) this.#entries.delete(key);
    }
  }
}

function entryKey(requestId: string, commandId: string): string {
  return `${requestId}\0${commandId}`;
}
