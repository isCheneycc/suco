import type { ProviderSnapshot } from "@suco/protocol";
import type { RuntimeObservation } from "../runtimes/contract.ts";

type Boundary = Exclude<NonNullable<ProviderSnapshot["pendingSwitch"]>["reason"], "version">;

// A CLI can add or omit the stable id between releases. Only compare evidence
// available on both sides. A display name alone never identifies an account.
function principal(key: string | null, label?: string | null) {
  if (!key) return null;
  const fallback = /^(?:[^:]+:)?email:(.+)$/.exec(key)?.[1];
  const email = (fallback ?? label)?.trim().toLowerCase();
  return {
    id: fallback ? null : key,
    email: email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : null,
  };
}

/** One instance per provider. Session ownership remains with SessionManager. */
export class ProviderLifecycle {
  #users = 0;
  #accepted?: RuntimeObservation;
  #account: ReturnType<typeof principal> = null;
  #release?: () => void;
  #pauseRequired = false;

  #wake: () => void;
  #ready: Promise<void> | null = null;
  #identityEpoch = 0;
  #blocked: Boundary | null = null;
  #changedAt: number | null = null;
  #pending = false;
  #wakeQueued = false;
  #released = false;

  constructor(wake: () => void) {
    this.#wake = wake;
  }

  get accepted() {
    return this.#accepted;
  }

  changed(candidate: RuntimeObservation) {
    const prev = this.#accepted;
    return (
      !!prev &&
      (prev.version !== candidate.version ||
        prev.launch?.source !== candidate.launch?.source ||
        prev.launch?.displayPath !== candidate.launch?.displayPath ||
        prev.launch?.command !== candidate.launch?.command ||
        prev.resolvedPath !== candidate.resolvedPath ||
        prev.fileIdentity !== candidate.fileIdentity)
    );
  }

  accountChanged(key: string | null, label?: string | null) {
    const next = principal(key, label);
    const prev = this.#account;
    if (prev?.id && next?.id) return prev.id !== next.id;
    return !!prev?.email && !!next?.email && prev.email !== next.email;
  }

  accept(installation: RuntimeObservation | undefined, key: string | null, ready: boolean, label?: string | null) {
    this.#accepted = installation;
    if (ready) {
      // Work prepared during the blocked interval must also fail once the new binding is ready.
      if (this.#blocked) this.#identityEpoch++;
      const next = principal(key, label);
      if (!this.#blocked && next && this.#account) {
        if (next.email && next.email === this.#account.email) next.id ??= this.#account.id;
        if (next.id && next.id === this.#account.id) next.email ??= this.#account.email;
      }
      if (next || this.#blocked) this.#account = next;
      this.#blocked = null;
    }
    this.clearPending();
  }

  get occupied() {
    return this.#users !== 0;
  }

  get verification() {
    return this.#ready;
  }

  get identityEpoch() {
    return this.#identityEpoch;
  }

  get changedAt() {
    return this.#changedAt;
  }

  get blocked() {
    return this.#blocked;
  }

  get pending() {
    return this.#pending;
  }

  invalidateIdentity(reason: Boundary, now: number, pause: () => void) {
    if (!this.#blocked) {
      this.#identityEpoch++;
      this.#changedAt = now;
      this.#blocked = reason;
      this.#pauseRequired = true;
    }
    // A failed queue transaction must be retried before a new identity is admitted.
    if (this.#pauseRequired) {
      pause();
      this.#pauseRequired = false;
    }
  }

  /** Never await a session chain after acquiring this gate. Resolve even on failed detection:
   * callers must re-check the published status and their own authorization after waking. */
  beginVerification() {
    if (this.#ready || this.occupied) throw new Error("Provider is in use");
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.#ready = gate;
    this.#release = release;
  }

  endVerification() {
    this.#ready = null;
    this.#release?.();
    this.#release = undefined;
  }

  async withOperation<T>(check: () => void, run: () => Promise<T>): Promise<T> {
    while (this.#ready) await this.#ready;
    check();
    this.#users++;
    try {
      return await run();
    } finally {
      if (--this.#users === 0) this.notifyIdle();
    }
  }

  defer() {
    this.#pending = true;
  }

  clearPending() {
    this.#pending = false;
    this.#released = false;
  }

  /** A release during an in-flight check must survive until that check is out of the registry. */
  notifyIdle() {
    if (!this.#pending) return;
    this.#released = true;
    this.flush();
  }

  flush() {
    if (!this.#released || this.#wakeQueued || this.occupied) return;
    this.#wakeQueued = true;
    queueMicrotask(() => {
      this.#wakeQueued = false;
      if (this.#released && !this.occupied) this.#wake();
    });
  }
}
