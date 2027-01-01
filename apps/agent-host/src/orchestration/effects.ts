import { type Command, INTERNAL_COMMAND_ID_PREFIX } from "@suco/protocol";
import { markFileEffectFailed, markFileEffectSettled } from "../checkpoints/fileEvidence.ts";
import { type Database, transaction } from "../storage/db.ts";
import type { Orchestrator } from "./orchestrator.ts";

export interface EffectContext {
  /** Outbox row id; stable across retries, useful as an idempotency key towards external systems. */
  effectId: number;
  attempt: number;
  maxAttempts?: number;
  now?: number;
  /** Timestamp when this outbox row first threw `EffectDeferred` in the current worker run, or `null`. */
  firstDeferredAt?: number | null;
}

/**
 * Runs one side effect. Delivery is at least once (a Host crash after the effect but before it is marked done
 * runs it again), so handlers must be idempotent towards the outside world. The commands it returns commit in
 * one transaction together with marking the effect done: either all of them land and the effect never runs
 * again, or none do and the next attempt starts from scratch.
 */
export type EffectHandler = (payload: unknown, context: EffectContext) => Promise<Command[] | void>;

export interface EffectWorkerOptions {
  handlers: Record<string, EffectHandler>;
  /** Runnable rows of these kinds start first, independently of slower handlers already in flight. */
  localKinds?: readonly string[];
  now?: () => number;
  /** Delay before retry number `attempt` (1-based). */
  retryDelayMs?: (attempt: number) => number;
  maxAttempts?: number;
  log?: (message: string) => void;
}

interface OutboxRow {
  id: number;
  kind: string;
  payload: string;
  source_sequence: number | null;
  attempts: number;
}

const defaultRetryDelay = (attempt: number) => Math.min(250 * 2 ** (attempt - 1), 30_000);

/**
 * Thrown by an effect handler when a prerequisite (such as provider detection or model discovery) is still in
 * flight. Reschedules the outbox row without consuming failure retry attempts until `maxWaitMs` has elapsed
 * since the row first deferred in this worker run.
 */
export class EffectDeferred extends Error {
  readonly availableAt?: number;
  readonly delayMs: number;
  readonly maxWaitMs: number;

  constructor(message: string, options: { availableAt?: number; delayMs?: number; maxWaitMs?: number } = {}) {
    super(message);
    this.name = "EffectDeferred";
    this.availableAt = options.availableAt;
    this.delayMs = options.delayMs ?? 2_000;
    this.maxWaitMs = options.maxWaitMs ?? 60_000;
  }
}

/**
 * Thrown by an effect handler when a failure is deterministic and unrecoverable (e.g., safety refusal on
 * external state divergence). Transitions the outbox row straight to terminal `failed` without further retries.
 */
export class EffectPermanentError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "EffectPermanentError";
  }
}

interface Lane {
  filter: string;
  draining: Promise<void> | null;
  again: boolean;
  timer: NodeJS.Timeout | null;
}

const createLane = (filter: string): Lane => ({ filter, draining: null, again: false, timer: null });

/**
 * Drains disjoint sets of outbox rows: FIFO within each lane, one handler per lane. Pending rows survive a crash and
 * are picked up when the next Host starts. Failed effects are retried with backoff, then parked as `failed`.
 */
export class EffectWorker {
  readonly #db: Database;
  readonly #orchestrator: Orchestrator;
  readonly #handlers: Record<string, EffectHandler>;
  readonly #now: () => number;
  readonly #retryDelay: (attempt: number) => number;
  readonly #maxAttempts: number;
  readonly #log: (message: string) => void;
  /** Outbox row id → timestamp of first `EffectDeferred` in this run, so waiting does not burn failure attempts. */
  readonly #deferred = new Map<number, number>();
  readonly #lanes: Lane[];
  readonly #localKinds: readonly string[];
  #stopped = false;
  #unsubscribe: (() => void) | null = null;

  constructor(db: Database, orchestrator: Orchestrator, options: EffectWorkerOptions) {
    this.#db = db;
    this.#orchestrator = orchestrator;
    this.#handlers = options.handlers;
    this.#localKinds = [...(options.localKinds ?? [])];
    const kinds = this.#localKinds.map(() => "?").join(",");
    this.#lanes = kinds
      ? [createLane(`AND kind IN (${kinds})`), createLane(`AND kind NOT IN (${kinds})`)]
      : [createLane("")];
    this.#now = options.now ?? Date.now;
    this.#retryDelay = options.retryDelayMs ?? defaultRetryDelay;
    this.#maxAttempts = options.maxAttempts ?? 5;
    this.#log = options.log ?? (() => {});
  }

  start(): void {
    this.#stopped = false;
    this.#unsubscribe = this.#orchestrator.onCommitted(() => this.wake());
    this.wake();
  }

  /** Stops scheduling and waits for all in-flight handlers. */
  async stop(): Promise<void> {
    this.#stopped = true;
    this.#unsubscribe?.();
    for (const lane of this.#lanes) {
      if (lane.timer) clearTimeout(lane.timer);
      lane.timer = null;
    }
    await this.idle();
    this.#deferred.clear();
  }

  /** Re-arms pending rows waiting on `EffectDeferred` so they re-check immediately when a prerequisite settles. */
  wakeDeferred(kind?: string): void {
    if (this.#stopped || this.#deferred.size === 0) return;
    const now = this.#now();
    const stmt = kind
      ? this.#db.prepare("UPDATE outbox SET available_at = ? WHERE id = ? AND status = 'pending' AND kind = ?")
      : this.#db.prepare("UPDATE outbox SET available_at = ? WHERE id = ? AND status = 'pending'");
    let woke = false;
    for (const id of this.#deferred.keys()) {
      const info = kind ? stmt.run(now, id, kind) : stmt.run(now, id);
      if (info.changes > 0) woke = true;
      // An environment clear or a newer native lifecycle intent may have discarded this row.
      else if (!this.#db.prepare("SELECT 1 FROM outbox WHERE id=?").get(id)) this.#deferred.delete(id);
    }
    if (woke) this.wake();
  }

  /** Resolves when the outbox has no runnable rows left (for tests and shutdown). */
  async idle(): Promise<void> {
    while (this.#lanes.some((lane) => lane.draining)) {
      await Promise.all(this.#lanes.map((lane) => lane.draining));
    }
  }

  wake(): void {
    for (const lane of this.#lanes) this.#wake(lane);
  }

  #wake(lane: Lane): void {
    if (this.#stopped) return;
    if (lane.draining) {
      lane.again = true;
      return;
    }
    // Publish the promise before invoking a handler: a synchronous commit can wake us recursively.
    lane.draining = Promise.resolve()
      .then(() => this.#drain(lane))
      .finally(() => {
        lane.draining = null;
        if (lane.again) {
          lane.again = false;
          this.#wake(lane);
        }
      });
  }

  async #drain(lane: Lane): Promise<void> {
    while (!this.#stopped) {
      const row = this.#db
        .prepare(
          `SELECT id, kind, payload, source_sequence, attempts FROM outbox WHERE status = 'pending' AND available_at <= ? ${lane.filter} ORDER BY id LIMIT 1`,
        )
        .get(this.#now(), ...this.#localKinds) as OutboxRow | undefined;
      if (!row) {
        this.#scheduleNext(lane);
        return;
      }
      await this.#run(row);
    }
  }

  async #run(row: OutboxRow): Promise<void> {
    const attempt = row.attempts + 1;
    const handler = this.#handlers[row.kind];
    try {
      if (!handler) throw new Error(`no handler for effect kind "${row.kind}"`);
      const commands =
        (await handler(JSON.parse(row.payload), {
          effectId: row.id,
          attempt,
          maxAttempts: this.#maxAttempts,
          now: this.#now(),
          firstDeferredAt: this.#deferred.get(row.id) ?? null,
        })) ?? [];
      // Clearing an environment or inline compensation may have already finalized or discarded this row.
      // A handler already in flight must not reintroduce old data or overwrite a terminal state.
      if (!this.#db.prepare("SELECT 1 FROM outbox WHERE id=? AND status='pending'").get(row.id)) {
        this.#deferred.delete(row.id);
        return;
      }
      // The attempt number keeps ids unique across retries; a rolled-back attempt leaves no receipts behind.
      const envelopes = commands.map((command, i) => ({
        commandId: `${INTERNAL_COMMAND_ID_PREFIX}effect:${row.id}:${attempt}:${i}`,
        command,
      }));
      this.#orchestrator.dispatchAll(envelopes, () => {
        const info = this.#db
          .prepare(
            "UPDATE outbox SET status = 'done', attempts = ?, last_error = NULL, updated_at = ? WHERE id = ? AND status = 'pending'",
          )
          .run(attempt, this.#now(), row.id);
        if (info.changes > 0) markFileEffectSettled(this.#db, row);
      });
      this.#deferred.delete(row.id);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const now = this.#now();
      if (error instanceof EffectDeferred) {
        const firstAt = this.#deferred.get(row.id) ?? now;
        if (now - firstAt < error.maxWaitMs) {
          const availableAt = error.availableAt ?? now + error.delayMs;
          this.#deferred.set(row.id, firstAt);
          this.#log(`effect ${row.id} (${row.kind}) waiting (${availableAt - now} ms): ${message}`);
          this.#db
            .prepare(
              "UPDATE outbox SET last_error = ?, available_at = ?, updated_at = ? WHERE id = ? AND status = 'pending'",
            )
            .run(message, availableAt, now, row.id);
          return;
        }
      }
      this.#deferred.delete(row.id);
      if (!handler || error instanceof EffectPermanentError || attempt >= this.#maxAttempts) {
        this.#log(`effect ${row.id} (${row.kind}) failed for good after ${attempt} attempt(s): ${message}`);
        transaction(this.#db, () => {
          const info = this.#db
            .prepare(
              "UPDATE outbox SET status = 'failed', attempts = ?, last_error = ?, updated_at = ? WHERE id = ? AND status = 'pending'",
            )
            .run(attempt, message, now, row.id);
          if (info.changes > 0) markFileEffectFailed(this.#db, row);
        });
      } else {
        const delay = this.#retryDelay(attempt);
        this.#log(`effect ${row.id} (${row.kind}) attempt ${attempt} failed, retry in ${delay} ms: ${message}`);
        this.#db
          .prepare(
            "UPDATE outbox SET attempts = ?, last_error = ?, available_at = ?, updated_at = ? WHERE id = ? AND status = 'pending'",
          )
          .run(attempt, message, now + delay, now, row.id);
      }
    }
  }

  /** Arms a timer for the earliest pending row that is not runnable yet (a retry waiting out its backoff). */
  #scheduleNext(lane: Lane): void {
    if (lane.timer) clearTimeout(lane.timer);
    lane.timer = null;
    const next = this.#db
      .prepare(`SELECT min(available_at) AS at FROM outbox WHERE status = 'pending' ${lane.filter}`)
      .get(...this.#localKinds) as {
      at: number | null;
    };
    if (next.at === null || this.#stopped) return;
    lane.timer = setTimeout(() => this.#wake(lane), Math.max(0, next.at - this.#now()));
    lane.timer.unref();
  }
}
