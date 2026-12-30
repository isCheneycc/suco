import { homedir } from "node:os";
import type { NativeCommand, ProviderId } from "@suco/protocol";
import {
  type SkillDiscoveryResult,
  type SkillDiscovery,
  type SkillDiscoveryContext,
  type SkillInvalidationScope,
  toNativeCommand,
} from "./contract.ts";
import { redactSkillPaths } from "./identity.ts";

const DEFAULT_TTL_MS = 5_000;

interface CacheSlot {
  provider: ProviderId;
  cwd: string | null;
  nativeThreadId?: string;
  cached?: { result: SkillDiscoveryResult; expires: number };
  pending?: { fresh: boolean; request: Promise<SkillDiscoveryResult> };
}

export interface SkillCatalogOptions {
  ttlMs?: number;
  now?: () => number;
}

export interface SkillCatalogListResult<H = unknown> extends SkillDiscoveryResult<H> {
  commands: NativeCommand[];
}

function sanitizeDiscoveryError(error: unknown, ctx: SkillDiscoveryContext): Error {
  const raw = error instanceof Error ? error.message : String(error);
  const redacted = redactSkillPaths(raw, [ctx.cwd, ctx.home ?? homedir()]);
  return new Error(redacted, { cause: error });
}

/** Cache the adapter's effective catalog for exactly one target. Execution always rechecks. */
export class SkillCatalog {
  readonly #discoveries = new Map<ProviderId, SkillDiscovery<unknown>>();
  readonly #slots = new Map<string, CacheSlot>();
  readonly #unsubscribes: Array<() => void> = [];
  readonly #listeners = new Set<(provider: ProviderId, scope: SkillInvalidationScope) => void>();
  readonly #ttlMs: number;
  readonly #now: () => number;

  constructor(options: SkillCatalogOptions = {}) {
    this.#ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
    this.#now = options.now ?? Date.now;
  }

  register<H>(discovery: SkillDiscovery<H>): void {
    this.#discoveries.set(discovery.provider, discovery as SkillDiscovery<unknown>);
    if (discovery.onInvalidate) {
      const unsub = discovery.onInvalidate((scope) => {
        this.invalidate(discovery.provider, scope);
      });
      this.#unsubscribes.push(unsub);
    }
  }

  discovery<H = unknown>(provider: ProviderId): SkillDiscovery<H> | undefined {
    return this.#discoveries.get(provider) as SkillDiscovery<H> | undefined;
  }

  has(provider: ProviderId): boolean {
    return this.#discoveries.has(provider);
  }

  onInvalidated(listener: (provider: ProviderId, scope: SkillInvalidationScope) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  invalidate(provider: ProviderId, scope: SkillInvalidationScope = {}): void {
    for (const [key, slot] of this.#slots) {
      if (slot.provider !== provider) continue;
      if (scope.cwd !== undefined && scope.cwd !== slot.cwd) continue;
      if (scope.nativeThreadId !== undefined && scope.nativeThreadId !== slot.nativeThreadId) continue;
      this.#slots.delete(key);
    }
    for (const listener of this.#listeners) listener(provider, scope);
  }

  close(): void {
    for (const unsub of this.#unsubscribes) unsub();
    this.#unsubscribes.length = 0;
    this.#slots.clear();
    this.#listeners.clear();
  }

  async list<H = unknown>(
    provider: ProviderId,
    ctx: SkillDiscoveryContext,
    validateListing?: () => void,
  ): Promise<SkillCatalogListResult<H>> {
    const discovery = this.#discoveries.get(provider) as SkillDiscovery<H> | undefined;
    if (!discovery) {
      throw new Error(`skill discovery is unavailable for ${provider}`);
    }
    const result = (await this.#query(discovery, ctx, validateListing)) as SkillDiscoveryResult<H>;
    return { ...result, commands: result.skills.map(toNativeCommand) };
  }

  async #query(
    discovery: SkillDiscovery,
    ctx: SkillDiscoveryContext,
    validateListing?: () => void,
  ): Promise<SkillDiscoveryResult> {
    const { provider } = discovery;
    const { cwd, nativeThreadId } = ctx;
    const key = JSON.stringify([provider, cwd, !!ctx.scratch, nativeThreadId, ctx.runtimeInstanceId, ctx.home]);
    const now = this.#now();
    const slot: CacheSlot = this.#slots.get(key) ?? { provider, cwd, nativeThreadId };
    if (slot.pending && (!ctx.fresh || slot.pending.fresh)) return slot.pending.request;
    if (!ctx.fresh && slot.cached && slot.cached.expires > now) return slot.cached.result;
    for (const [k, v] of this.#slots) if (!v.pending && (!v.cached || v.cached.expires <= now)) this.#slots.delete(k);
    // A newer refresh replaces this slot. Late completions never populate a replacement.
    // Every waiter must see the original scan's workspace check before it can use the result.
    const request = this.#discover(discovery, ctx).then((result) => {
      validateListing?.();
      return result;
    });
    delete slot.cached;
    slot.pending = { fresh: !!ctx.fresh, request };
    this.#slots.set(key, slot);
    try {
      const result = await request;
      if (slot.pending?.request === request && !result.error && !result.pendingSession) {
        slot.cached = { result, expires: this.#now() + this.#ttlMs };
      }
      return result;
    } finally {
      if (slot.pending?.request === request) {
        delete slot.pending;
        if (!slot.cached && this.#slots.get(key) === slot) this.#slots.delete(key);
      }
    }
  }

  async #discover(discovery: SkillDiscovery, ctx: SkillDiscoveryContext) {
    try {
      const result = await discovery.discover(ctx);
      return {
        ...result,
        error: result.error ? redactSkillPaths(result.error, [ctx.cwd, ctx.home ?? homedir()]) : null,
      };
    } catch (error) {
      throw sanitizeDiscoveryError(error, ctx);
    }
  }
}
