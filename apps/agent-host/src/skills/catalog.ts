import { homedir } from "node:os";
import type { NativeCommand, ProviderId } from "@suco/protocol";
import {
  type SkillDescriptor,
  type SkillDiscovery,
  type SkillDiscoveryContext,
  type SkillInvalidationScope,
  toNativeCommand,
} from "./contract.ts";
import { parseSkillIdentityTier, redactSkillPaths } from "./identity.ts";

const DEFAULT_TTL_MS = 5_000;

interface BaselineEntry {
  skills: SkillDescriptor<unknown>[];
  error: string | null;
  fingerprint: string | null;
  fetchedAt: number;
}

export interface SkillCatalogOptions {
  ttlMs?: number;
  now?: () => number;
}

export interface SkillCatalogListResult<H = unknown> {
  skills: SkillDescriptor<H>[];
  commands: NativeCommand[];
  error: string | null;
}

function cacheKey(provider: ProviderId, cwd: string | null): string {
  return `${provider}\0${cwd ?? "<global>"}`;
}

/** Default session overlay merger: overlay wins by name, preserving strong file identities without silent downgrade. */
export function defaultMergeOverlay<H>(
  baseline: readonly SkillDescriptor<H>[],
  overlay: readonly SkillDescriptor<H>[],
): SkillDescriptor<H>[] {
  const byName = new Map<string, SkillDescriptor<H>>();
  for (const item of baseline) {
    if (!byName.has(item.name)) byName.set(item.name, item);
  }
  const merged = new Map<string, SkillDescriptor<H>>();
  for (const cmd of overlay) {
    if (merged.has(cmd.name)) continue;
    const base = byName.get(cmd.name);
    if (base && parseSkillIdentityTier(cmd.identity) !== "file" && parseSkillIdentityTier(base.identity) === "file") {
      // Overlay announced a command whose exact name was discovered on disk in the same workspace/user roots:
      // keep overlay's handle and description (falling back to disk description), never inventing a fake path.
      merged.set(cmd.name, {
        ...cmd,
        description: cmd.description || base.description,
        source: cmd.source ?? base.source,
      });
    } else {
      merged.set(cmd.name, cmd);
    }
  }
  return [...merged.values()];
}

function sanitizeDiscoveryError(error: unknown, ctx: SkillDiscoveryContext): Error {
  const raw = error instanceof Error ? error.message : String(error);
  const redacted = redactSkillPaths(raw, [ctx.cwd, ctx.home ?? homedir()]);
  return new Error(redacted, { cause: error });
}

/**
 * Two-level skill catalog cache:
 * - Level 1: Workspace (or global) baseline snapshot with short TTL + directory stat fingerprint + single-flight,
 *   protected by invalidation generations and monotonic write sequence numbers so stale fetches never overwrite
 *   newer snapshots.
 * - Level 2: Synchronous provider session overlay (e.g. Antigravity ACP `available_commands_update`), never mutating
 *   the workspace baseline and strictly distinguishing `overlay === null` (not announced) from `overlay === []`.
 */
export class SkillCatalog {
  readonly #discoveries = new Map<ProviderId, SkillDiscovery<unknown>>();
  readonly #baselines = new Map<string, BaselineEntry>();
  readonly #inFlight = new Map<string, Promise<BaselineEntry>>();
  readonly #generations = new Map<string, number>();
  readonly #providerGenerations = new Map<ProviderId, number>();
  readonly #latestWrittenSeq = new Map<string, number>();
  #requestSeq = 0;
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
    if (scope.cwd !== undefined) {
      const key = cacheKey(provider, scope.cwd);
      this.#generations.set(key, (this.#generations.get(key) ?? 0) + 1);
      this.#baselines.delete(key);
      const flightPrefix = `${key}\0`;
      for (const fKey of this.#inFlight.keys()) {
        if (fKey.startsWith(flightPrefix)) this.#inFlight.delete(fKey);
      }
    } else {
      this.#providerGenerations.set(provider, (this.#providerGenerations.get(provider) ?? 0) + 1);
      const prefix = `${provider}\0`;
      for (const key of this.#baselines.keys()) {
        if (key.startsWith(prefix)) this.#baselines.delete(key);
      }
      for (const fKey of this.#inFlight.keys()) {
        if (fKey.startsWith(prefix)) this.#inFlight.delete(fKey);
      }
    }
    for (const listener of this.#listeners) listener(provider, scope);
  }

  close(): void {
    for (const unsub of this.#unsubscribes) unsub();
    this.#unsubscribes.length = 0;
    this.#baselines.clear();
    this.#inFlight.clear();
    this.#generations.clear();
    this.#providerGenerations.clear();
    this.#latestWrittenSeq.clear();
    this.#listeners.clear();
  }

  async list<H = unknown>(provider: ProviderId, ctx: SkillDiscoveryContext): Promise<SkillCatalogListResult<H>> {
    const discovery = this.#discoveries.get(provider) as SkillDiscovery<H> | undefined;
    if (!discovery) {
      throw new Error(`skill discovery is unavailable for ${provider}`);
    }
    if (discovery.requiresWorkspace && ctx.cwd === null) {
      throw new Error(`${provider} workspace required`);
    }

    const baseline = await this.#readBaseline(discovery, ctx);
    let skills = baseline.skills as SkillDescriptor<H>[];

    if (discovery.readSessionOverlay) {
      const overlay = ctx.nativeThreadId ? discovery.readSessionOverlay(ctx.cwd, ctx.nativeThreadId) : null;
      if (overlay !== null) {
        skills = discovery.mergeSessionOverlay
          ? discovery.mergeSessionOverlay(skills, overlay)
          : defaultMergeOverlay(skills, overlay);
      } else if (ctx.requireSessionOverlay) {
        throw new Error(`live session command catalog is unavailable for ${provider}`);
      }
    }

    return {
      skills,
      commands: skills.map(toNativeCommand),
      error: baseline.error,
    };
  }

  async #readBaseline<H>(discovery: SkillDiscovery<H>, ctx: SkillDiscoveryContext): Promise<BaselineEntry> {
    const key = cacheKey(discovery.provider, ctx.cwd);
    const cached = this.#baselines.get(key);
    const now = this.#now();

    if (!ctx.fresh && cached && now - cached.fetchedAt < this.#ttlMs) {
      if (!discovery.fingerprintWorkspace || cached.fingerprint === null) {
        return cached;
      }
      const currentFp = await discovery.fingerprintWorkspace({ cwd: ctx.cwd, home: ctx.home }).catch(() => null);
      if (currentFp !== null && currentFp === cached.fingerprint) {
        return cached;
      }
    }

    const keyGen = this.#generations.get(key) ?? 0;
    const providerGen = this.#providerGenerations.get(discovery.provider) ?? 0;
    const flightKey = `${key}\0${ctx.fresh ? "fresh" : "normal"}\0${ctx.home ?? ""}\0${providerGen}:${keyGen}`;
    const existing = this.#inFlight.get(flightKey);
    if (existing) return existing;

    const seq = ++this.#requestSeq;
    const promise = (async (): Promise<BaselineEntry> => {
      let result;
      try {
        result = await discovery.discoverWorkspace(ctx);
      } catch (error) {
        throw sanitizeDiscoveryError(error, ctx);
      }
      const sanitizedError =
        result.error !== null && result.error.length > 0
          ? redactSkillPaths(result.error, [ctx.cwd, ctx.home ?? homedir()])
          : null;
      const entry: BaselineEntry = {
        skills: result.skills as SkillDescriptor<unknown>[],
        error: sanitizedError,
        fingerprint: result.fingerprint ?? null,
        fetchedAt: this.#now(),
      };
      const stillCurrentGen =
        (this.#generations.get(key) ?? 0) === keyGen &&
        (this.#providerGenerations.get(discovery.provider) ?? 0) === providerGen;
      const latestSeq = this.#latestWrittenSeq.get(key) ?? 0;
      if (stillCurrentGen && seq > latestSeq) {
        this.#latestWrittenSeq.set(key, seq);
        this.#baselines.set(key, entry);
      }
      return entry;
    })().finally(() => {
      if (this.#inFlight.get(flightKey) === promise) this.#inFlight.delete(flightKey);
    });

    this.#inFlight.set(flightKey, promise);
    return promise;
  }
}
