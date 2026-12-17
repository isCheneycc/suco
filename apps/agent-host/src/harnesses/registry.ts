import { isDeepStrictEqual } from "node:util";
import { homedir } from "node:os";
import {
  resolveInherentDefaultEffort,
  type Effort,
  type ModelInfo,
  type NativeCommand,
  type ProviderId,
  type ProviderSnapshot,
  type ProviderUpdateInfo,
  type Quota,
  type RuleFile,
  type RpcParams,
  type RpcResult,
} from "@suco/protocol";
import { StructuredHostError } from "../errors.ts";
import type { Log } from "../log.ts";
import { mergeRuleFiles } from "../rules/files.ts";
import { SkillCatalog } from "../skills/catalog.ts";
import type { SkillDescriptor, SkillDiscovery } from "../skills/contract.ts";
import { hashNativeSkillIdentity } from "../skills/identity.ts";
import { SkillResolver } from "../skills/resolver.ts";
import { setupDiagnostic, type AntigravitySetup } from "./antigravity/setup.ts";
import { isNewerVersion, type ProviderCliUpdater } from "./cliUpdates.ts";
import { publicStatus } from "./detection.ts";
import { DetectionRecovery, type DetectionRecoveryOptions } from "./detectionRecovery.ts";
import type { HarnessAdapter } from "./contract.ts";
import { KNOWN_MODEL_DEFAULT_EFFORTS, lookupKnownModelDefault } from "./knownModelDefaults.ts";

export interface ProviderRegistryOptions {
  log: Log;
  now?: () => number;
  detectionRecovery?: DetectionRecoveryOptions;
  /** How often quota is re-read in the background; 0 disables. */
  quotaIntervalMs?: number;
  /** Automatically check upstream CLI versions in the background after detection and periodically. */
  autoCheckUpdates?: boolean;
  /** How often upstream CLI versions are re-checked in the background when `autoCheckUpdates` is enabled; 0 disables. */
  updateCheckIntervalMs?: number;
  /** Providers initially disabled in settings; their CLIs are not started at boot. */
  disabledProviders?: readonly ProviderId[];
  setupAntigravity?: AntigravitySetup;
  setupTimeoutMs?: number;
  antigravityCliPath?: string | null;
  invalidateShellPath?: () => void;
  /** Drains idle sessions and rejects if a turn is active. */
  beforeCliSwitch?: (provider: ProviderId) => Promise<void>;
  /** Checks upstream CLI versions and executes safe in-place CLI updates. */
  updater?: ProviderCliUpdater;
  /** Static table of official default reasoning efforts injected for models whose provider API omits them. */
  knownModelDefaults?: Readonly<Record<string, Effort>>;
  /** Short TTL (ms) for `SkillCatalog` workspace baselines (defaults to 5_000). */
  skillCacheTtlMs?: number;
}

export interface ProviderUpdateGuard {
  authorize?: () => void;
  activeTurns: () => number;
  closeIdleSessions: () => Promise<void>;
}

interface RefreshOptions {
  allowWhileUpdating?: boolean;
  skipAutoUpdateCheck?: boolean;
  reloadPath?: boolean;
}

interface InFlightUpdateCheck {
  updateEpoch: number;
  baselineVersion: string | null;
  baselineExec: string | null;
  probedLocal: boolean;
  /** Upgraded to `true` when a manual `checkUpdates` joins an in-flight quiet check so errors are written to snapshot. */
  reportErrors: boolean;
  promise: Promise<ProviderSnapshot | undefined>;
}

interface InFlightQuotaRead {
  epoch: number;
  promise: Promise<ProviderSnapshot | undefined>;
  resolve: (snapshot: ProviderSnapshot | undefined) => void;
}

const EMPTY_CATALOG = { models: null, commands: null, plugins: null, quota: null, discoveryError: null } as const;
const DEFAULT_QUOTA_INTERVAL_MS = 5 * 60 * 1000;
export const DEFAULT_UPDATE_CHECK_INTERVAL_MS = 3 * 60 * 60 * 1000;
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

function sameCommands(a: readonly NativeCommand[] | null, b: readonly NativeCommand[]): boolean {
  if (!a || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const left = a[i]!;
    const right = b[i]!;
    if (
      left.name !== right.name ||
      left.description !== right.description ||
      left.argumentHint !== right.argumentHint ||
      left.kind !== right.kind ||
      left.source !== right.source ||
      left.identity !== right.identity
    ) {
      return false;
    }
  }
  return true;
}

function statusVersion(status: ProviderSnapshot["status"]): string | null {
  return "version" in status ? status.version : null;
}

function statusExecutable(status: ProviderSnapshot["status"], adapter?: HarnessAdapter): string | null {
  if ("executable" in status) return status.executable;
  try {
    return adapter?.executable?.() ?? null;
  } catch {
    return null;
  }
}

/**
 * Holds the adapters and what is known about each provider (status, models, commands, quota), refreshes it,
 * and tells listeners about changes. Nothing here blocks the Host from starting: detection runs in the
 * background and the snapshot says "checking" meanwhile.
 */
export class ProviderRegistry {
  readonly #recovery: DetectionRecovery;
  readonly #adapters = new Map<ProviderId, HarnessAdapter>();
  readonly #snapshots = new Map<ProviderId, ProviderSnapshot>();
  readonly #disabled = new Set<ProviderId>();
  readonly #updating = new Set<ProviderId>();
  /** Monotonic per-provider generation bumped on toggle, refresh, and update to discard stale async writes. */
  readonly #epochs = new Map<ProviderId, number>();
  /** Separate generation for update checks so an unchanged ordinary refresh (e.g. quota refresh) does not drop an in-flight check. */
  readonly #updateEpochs = new Map<ProviderId, number>();
  readonly #commandEpochs = new Map<ProviderId, number>();
  readonly #inFlight = new Map<ProviderId, Promise<ProviderSnapshot>>();
  /** Resolves once an in-flight `refresh()` finishes its quota stage (or settles non-ready), without waiting on `discover()`. */
  readonly #refreshQuotaReady = new Map<ProviderId, Promise<ProviderSnapshot>>();
  /** Standalone quota-only refreshes deduplicated per provider and epoch (independent of full `#inFlight`). */
  readonly #quotaInFlight = new Map<ProviderId, InFlightQuotaRead>();
  readonly #updateChecksInFlight = new Map<ProviderId, InFlightUpdateCheck>();
  /** Providers whose current installed version/path has already settled an automatic or manual update check. */
  readonly #autoChecked = new Set<ProviderId>();
  readonly #listeners = new Set<(snapshot: ProviderSnapshot) => void>();
  readonly #unsubscribe: (() => void)[] = [];
  readonly skills: SkillCatalog;
  readonly skillResolver: SkillResolver;
  readonly #log: Log;
  readonly #now: () => number;
  readonly #quotaIntervalMs: number;
  readonly #autoCheckUpdates: boolean;
  readonly #updateCheckIntervalMs: number;
  readonly #updater: ProviderCliUpdater | null;
  readonly #invalidateShellPath: ProviderRegistryOptions["invalidateShellPath"];
  readonly #beforeCliSwitch: ProviderRegistryOptions["beforeCliSwitch"];
  readonly #reloadingPath = new Set<ProviderId>();
  #antigravityCliPath: string | null;
  #changingAntigravityPath = false;
  readonly #setupAntigravity?: AntigravitySetup;
  readonly #setupTimeoutMs: number;
  #setup: {
    owner: string;
    requestId: string;
    abort: AbortController;
    pending: Promise<RpcResult<"providers.setup">>;
  } | null = null;
  readonly #knownModelDefaults: Readonly<Record<string, Effort>>;
  #timer: NodeJS.Timeout | null = null;
  #updateTimer: NodeJS.Timeout | null = null;
  #started = false;
  #stopped = false;

  #epoch(provider: ProviderId): number {
    return this.#epochs.get(provider) ?? 0;
  }

  /**
   * Detaches any standalone quota read for `provider` from `#quotaInFlight` so later callers never join a stale
   * epoch. When `replacement` is provided (e.g. a full `refresh()`'s quota stage), existing waiters settle as soon
   * as `replacement` settles instead of hanging on the superseded read; otherwise they settle immediately.
   */
  #supersedeQuotaInFlight(provider: ProviderId, replacement?: Promise<ProviderSnapshot>): void {
    const existing = this.#quotaInFlight.get(provider);
    if (!existing) return;
    this.#quotaInFlight.delete(provider);
    if (replacement) {
      void replacement.then(
        (snapshot) => existing.resolve(snapshot),
        () => existing.resolve(this.#snapshots.get(provider)),
      );
    } else {
      existing.resolve(this.#snapshots.get(provider));
    }
  }

  #enrichModels(provider: ProviderId, models: readonly ModelInfo[]): ModelInfo[] {
    return models.map((model) => {
      const known = lookupKnownModelDefault(this.#knownModelDefaults, provider, model.id, model.resolvedModel);
      const { effort, source } = resolveInherentDefaultEffort(model.efforts, model.defaultEffort, known);
      return {
        ...model,
        defaultEffort: effort,
        defaultEffortSource: source,
      };
    });
  }

  #bumpEpoch(provider: ProviderId): number {
    const next = this.#epoch(provider) + 1;
    this.#epochs.set(provider, next);
    return next;
  }

  #updateEpoch(provider: ProviderId): number {
    return this.#updateEpochs.get(provider) ?? 0;
  }

  #bumpUpdateEpoch(provider: ProviderId): number {
    const next = this.#updateEpoch(provider) + 1;
    this.#updateEpochs.set(provider, next);
    return next;
  }

  constructor(adapters: readonly HarnessAdapter[], options: ProviderRegistryOptions) {
    this.#log = options.log;
    this.#recovery = new DetectionRecovery((provider) => {
      void this.#refresh(provider, {}, true);
    }, options.detectionRecovery);
    this.#now = options.now ?? Date.now;
    this.#quotaIntervalMs = options.quotaIntervalMs ?? DEFAULT_QUOTA_INTERVAL_MS;
    this.#autoCheckUpdates = options.autoCheckUpdates === true;
    this.#updateCheckIntervalMs = options.updateCheckIntervalMs ?? DEFAULT_UPDATE_CHECK_INTERVAL_MS;
    this.#updater = options.updater ?? null;
    this.#invalidateShellPath = options.invalidateShellPath;
    this.#beforeCliSwitch = options.beforeCliSwitch;
    this.#antigravityCliPath = options.antigravityCliPath ?? null;
    this.#setupAntigravity = options.setupAntigravity;
    this.#setupTimeoutMs = options.setupTimeoutMs ?? 180_000;
    this.#knownModelDefaults = options.knownModelDefaults ?? KNOWN_MODEL_DEFAULT_EFFORTS;
    this.skills = new SkillCatalog({ ttlMs: options.skillCacheTtlMs, now: this.#now });
    this.skillResolver = new SkillResolver(this.skills);
    for (const id of options.disabledProviders ?? []) this.#disabled.add(id);
    for (const adapter of adapters) {
      this.#adapters.set(adapter.provider, adapter);
      if (adapter.skillDiscovery) {
        this.skills.register(adapter.skillDiscovery);
      } else if (adapter.commandsForDirectory) {
        const discover = adapter.commandsForDirectory.bind(adapter);
        const fallbackDiscovery: SkillDiscovery<null> = {
          provider: adapter.provider,
          requiresWorkspace: false,
          async discoverWorkspace(ctx) {
            const res = await discover(ctx.cwd, ctx.nativeThreadId);
            const skills: SkillDescriptor<null>[] = res.commands.map((cmd) => ({
              name: cmd.name,
              description: cmd.description,
              argumentHint: cmd.argumentHint,
              kind: cmd.kind,
              source: cmd.source,
              identity: cmd.identity ?? hashNativeSkillIdentity(adapter.provider, cmd.source, cmd.name),
              handle: null,
            }));
            return { skills, error: res.error };
          },
        };
        this.skills.register(fallbackDiscovery);
      }
      this.#snapshots.set(adapter.provider, {
        provider: adapter.provider,
        displayName: adapter.displayName,
        setup: adapter.setup ?? null,
        status: { state: "checking" },
        executable: null,
        update: null,
        models: null,
        commands: null,
        plugins: null,
        discoveryError: null,
        quota: null,
        capabilities: adapter.capabilities,
        updatedAt: this.#now(),
      });
      this.#unsubscribe.push(adapter.onQuotaChanged((quota) => this.#setQuota(adapter.provider, quota)));
      if (adapter.onCommandsChanged) {
        this.#unsubscribe.push(adapter.onCommandsChanged((commands) => this.#setCommands(adapter.provider, commands)));
      }
    }
  }

  /** Starts detection for every enabled provider (in the background), periodic quota refresh, and quiet CLI update checks. */
  start(): void {
    this.#started = true;
    this.#stopped = false;
    for (const provider of this.#adapters.keys()) {
      if (!this.#disabled.has(provider)) void this.refresh(provider);
    }
    if (this.#timer) {
      clearInterval(this.#timer);
      this.#timer = null;
    }
    if (this.#quotaIntervalMs > 0) {
      this.#timer = setInterval(() => {
        for (const provider of this.#adapters.keys()) {
          if (!this.#disabled.has(provider) && !this.#updating.has(provider)) void this.refreshQuota(provider);
        }
      }, this.#quotaIntervalMs);
      this.#timer.unref();
    }
    if (this.#updateTimer) {
      clearInterval(this.#updateTimer);
      this.#updateTimer = null;
    }
    if (this.#autoCheckUpdates && this.#updater && this.#updateCheckIntervalMs > 0) {
      this.#updateTimer = setInterval(() => {
        for (const provider of this.#adapters.keys()) {
          if (!this.#disabled.has(provider) && !this.#updating.has(provider)) void this.checkUpdateQuiet(provider);
        }
      }, this.#updateCheckIntervalMs);
      this.#updateTimer.unref();
    }
  }

  async stop(): Promise<void> {
    this.#started = false;
    this.#stopped = true;
    if (this.#timer) {
      clearInterval(this.#timer);
      this.#timer = null;
    }
    if (this.#updateTimer) {
      clearInterval(this.#updateTimer);
      this.#updateTimer = null;
    }
    for (const unsubscribe of this.#unsubscribe) unsubscribe();
    this.#unsubscribe.length = 0;
    this.skills.close();
    for (const provider of this.#adapters.keys()) {
      this.#recovery.reset(provider);
      this.#bumpEpoch(provider);
      this.#bumpUpdateEpoch(provider);
      this.#supersedeQuotaInFlight(provider);
    }
    this.#setup?.abort.abort("cancelled");
    await this.#setup?.pending;
    await Promise.allSettled(this.#inFlight.values());
    await Promise.allSettled([...this.#adapters.values()].map((a) => a.close()));
  }

  adapter(provider: ProviderId): HarnessAdapter | undefined {
    return this.#adapters.get(provider);
  }

  snapshot(provider: ProviderId): ProviderSnapshot | undefined {
    return this.#snapshots.get(provider);
  }

  snapshots(): ProviderSnapshot[] {
    return [...this.#snapshots.values()];
  }

  /** Registered provider ids in registration order. */
  registeredProviders(): ProviderId[] {
    return [...this.#adapters.keys()];
  }

  isDisabled(provider: ProviderId): boolean {
    return this.#disabled.has(provider);
  }

  isUpdating(provider: ProviderId): boolean {
    return this.#updating.has(provider) || (provider === "antigravity" && this.#changingAntigravityPath);
  }

  #configuredPath(provider: ProviderId): string | null {
    return provider === "antigravity" ? this.#antigravityCliPath : null;
  }

  providerName(provider: ProviderId): string {
    return this.#snapshots.get(provider)?.displayName || provider;
  }

  disabledError(provider: ProviderId): string {
    const name = this.providerName(provider);
    return `${name} 已在设置中停用，请先到「设置 › 提供方」开启`;
  }

  updatingError(provider: ProviderId): string {
    const name = this.providerName(provider);
    return `${name} 正在更新中，请稍候完成后再试`;
  }

  disabledHostError(provider: ProviderId): StructuredHostError {
    return new StructuredHostError("provider_disabled", this.disabledError(provider), {
      name: this.providerName(provider),
    });
  }

  updatingHostError(provider: ProviderId): StructuredHostError {
    return new StructuredHostError("provider_updating", this.updatingError(provider), {
      name: this.providerName(provider),
    });
  }

  /**
   * Synchronizes the disabled provider set from persisted settings:
   * - Newly disabled providers stop background quota polling, wait for any in-flight detection to exit so it
   *   cannot spawn a late daemon, and then close idle adapters.
   * - Newly re-enabled providers immediately trigger `refresh()` when started.
   */
  async setDisabledProviders(
    ids: readonly ProviderId[],
    options: {
      antigravityCliPath?: string | null;
      refreshEnabled?: boolean;
      beforeCloseAdapter?: (provider: ProviderId) => Promise<void>;
      canCloseAdapter?: (provider: ProviderId) => boolean;
    } = {},
  ): Promise<void> {
    const next = new Set(ids);
    const newlyDisabled: ProviderId[] = [];
    const newlyEnabled: ProviderId[] = [];
    const pathChanged =
      options.antigravityCliPath !== undefined && options.antigravityCliPath !== this.#antigravityCliPath;
    if (pathChanged) {
      this.#antigravityCliPath = options.antigravityCliPath ?? null;
      this.#autoChecked.delete("antigravity");
      if (this.#adapters.has("antigravity")) {
        // Prevent a new turn or an update from using the previous binary while detection is pending.
        this.#changingAntigravityPath = this.#started && !next.has("antigravity") && options.refreshEnabled !== false;
        this.#update("antigravity", {
          status: { state: "checking" },
          executable: null,
          update: null,
          setup: null,
          ...EMPTY_CATALOG,
        });
      }
    }
    for (const provider of this.#adapters.keys()) {
      const was = this.#disabled.has(provider);
      const nowDisabled = next.has(provider);
      if (!was && nowDisabled) newlyDisabled.push(provider);
      else if (!nowDisabled && (was || (pathChanged && provider === "antigravity"))) newlyEnabled.push(provider);
    }
    this.#disabled.clear();
    for (const id of next) this.#disabled.add(id);
    for (const provider of newlyDisabled) {
      if (provider === "antigravity") {
        this.#changingAntigravityPath = false;
        this.#setup?.abort.abort("cancelled");
      }
      this.#autoChecked.delete(provider);
    }
    for (const provider of [...newlyDisabled, ...newlyEnabled]) {
      this.#recovery.reset(provider);
      this.#bumpEpoch(provider);
      this.#bumpUpdateEpoch(provider);
      this.#supersedeQuotaInFlight(provider);
    }

    if (options.refreshEnabled !== false && this.#started) {
      for (const provider of newlyEnabled) {
        if (!this.#disabled.has(provider) && !this.#updating.has(provider)) {
          // Wait for any stale in-flight refresh from before disable/re-enable before kicking off a fresh one.
          const prev = this.#inFlight.get(provider);
          if (prev) {
            void prev
              .catch(() => {})
              .finally(() => {
                if (!this.#stopped && !this.#disabled.has(provider) && !this.#updating.has(provider))
                  void this.refresh(provider, { reloadPath: true });
              });
          } else {
            void this.refresh(provider, { reloadPath: true });
          }
        }
      }
    }

    await Promise.allSettled(
      newlyDisabled.map(async (provider) => {
        // Wait for an in-flight `detect()` to exit first so it cannot start a shared app-server after close (R1-3).
        const running = this.#inFlight.get(provider);
        if (running) await running.catch(() => {});
        if (!this.#disabled.has(provider)) return;
        if (options.beforeCloseAdapter) {
          await options.beforeCloseAdapter(provider).catch((error: unknown) => {
            this.#log(`closing idle sessions for disabled provider ${provider} failed`, error);
          });
        }
        // Re-enabled while idle sessions were closing: do not close the adapter.
        if (!this.#disabled.has(provider)) return;
        if (options.canCloseAdapter && !options.canCloseAdapter(provider)) return;
        const adapter = this.#adapters.get(provider);
        if (!adapter) return;
        try {
          await adapter.close();
        } catch (error) {
          this.#log(`closing disabled provider ${provider} failed`, error);
        }
      }),
    );
  }

  /** Instruction files read by enabled registered adapters for `cwd`, aggregated and deduplicated in stable order. */
  async ruleFiles(cwd: string | null, home = homedir()): Promise<RuleFile[]> {
    const adapters = [...this.#adapters.values()].filter(
      (a) => !this.#disabled.has(a.provider) && typeof a.ruleFiles === "function",
    );
    const results = await Promise.allSettled(adapters.map((a) => a.ruleFiles!({ cwd, home })));
    const lists: RuleFile[][] = [];
    for (const [i, result] of results.entries()) {
      if (result.status === "fulfilled") {
        lists.push(result.value);
      } else {
        this.#log(`reading rule files for ${adapters[i]!.provider} failed`, result.reason);
      }
    }
    return mergeRuleFiles(lists);
  }

  onChange(listener: (snapshot: ProviderSnapshot) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /**
   * Re-detects, then rediscovers models/commands and re-reads quota concurrently.
   * Discovery and quota push independently as soon as each settles so a slow quota call never delays models.
   * Concurrent calls share one run.
   */
  refresh(provider: ProviderId, options: RefreshOptions = {}): Promise<ProviderSnapshot> {
    return this.#refresh(provider, options, false);
  }

  #refresh(provider: ProviderId, options: RefreshOptions, silent: boolean): Promise<ProviderSnapshot> {
    const running = this.#inFlight.get(provider);
    if (this.#stopped && this.#snapshots.has(provider)) return Promise.resolve(this.#snapshots.get(provider)!);
    if (running) {
      if (options.reloadPath && this.#invalidateShellPath && !this.#reloadingPath.has(provider)) {
        // A background run may already have captured the old PATH. Queue one fresh run behind it.
        return running.then((snapshot) => (this.#stopped ? snapshot : this.refresh(provider, options)));
      }
      if (!silent) this.#recovery.restartInFlight(provider);
      return running;
    }
    const adapter = this.#adapters.get(provider);
    if (!adapter) return Promise.reject(new Error(`unknown provider ${provider}`));
    if (this.#disabled.has(provider)) return Promise.resolve(this.#snapshots.get(provider)!);
    if (!options.allowWhileUpdating && this.#updating.has(provider)) {
      return Promise.resolve(this.#snapshots.get(provider)!);
    }
    if (!silent) this.#recovery.reset(provider);
    if (options.reloadPath) {
      this.#reloadingPath.add(provider);
      this.#invalidateShellPath?.();
    }
    const epoch = this.#bumpEpoch(provider);
    this.skills.invalidate(provider);
    const stillCurrent = () =>
      this.#epoch(provider) === epoch &&
      !this.#disabled.has(provider) &&
      (options.allowWhileUpdating || !this.#updating.has(provider));

    let settleQuotaStage!: (snapshot: ProviderSnapshot) => void;
    const quotaStage = new Promise<ProviderSnapshot>((resolve) => {
      settleQuotaStage = resolve;
    });
    const finishQuotaStage = (snapshot: ProviderSnapshot) => {
      if (this.#refreshQuotaReady.get(provider) === quotaStage) this.#refreshQuotaReady.delete(provider);
      settleQuotaStage(snapshot);
    };
    this.#refreshQuotaReady.set(provider, quotaStage);
    this.#supersedeQuotaInFlight(provider, quotaStage);

    const run = (async () => {
      try {
        const before = this.#snapshots.get(provider)!;
        const prevVersion = statusVersion(before.status);
        const prevExecutable = before.executable ?? statusExecutable(before.status, adapter);
        // The last discovery's failure (or empty catalog) is not this run's: clear both so callers see discovery
        // in flight (`models === null && discoveryError === null`) instead of a stale empty list.
        if (!silent) {
          this.#update(provider, {
            status: { state: "checking" },
            discoveryError: null,
            ...(before.models?.length === 0 ? { models: null } : {}),
          });
        }
        const result = await adapter.detect({
          configuredPath: this.#configuredPath(provider),
          beforeSwitch: async () => {
            if (!stillCurrent()) throw new Error("CLI detection superseded");
            // Block new turns while detaching sessions from the old shared server.
            const locked = this.#updating.has(provider);
            this.#updating.add(provider);
            try {
              await this.#beforeCliSwitch?.(provider);
              await adapter.close();
            } finally {
              if (!locked) this.#updating.delete(provider);
            }
          },
        });
        const status = publicStatus(result);
        const executable = statusExecutable(status, adapter);
        if (!stillCurrent()) {
          const current = this.#snapshots.get(provider)!;
          finishQuotaStage(current);
          return current;
        }
        if (provider === "antigravity") this.#changingAntigravityPath = false;
        if (result.state === "error" && result.transient) {
          this.#recovery.failed(provider, this.#updating.has(provider));
        } else {
          this.#recovery.reset(provider);
        }
        // A repeated failure with only a new timestamp shouldn't repaint the row or
        // invalidate an independent manual update check.
        if (
          silent &&
          status.state === "error" &&
          before.status.state === "error" &&
          status.message === before.status.message &&
          executable === before.executable &&
          isDeepStrictEqual(before.setup, adapter.setup ?? null)
        )
          return this.#snapshots.get(provider)!;
        const detectedVersion = statusVersion(status);
        const installChanged = detectedVersion !== prevVersion || executable !== prevExecutable;
        // Same executable path + partial upgrade that is still older than the last confirmed upstream release:
        // keep the pending update prompt so an offline follow-up check does not hide a still-valid upgrade (R2-4).
        const keepStillPendingUpdate =
          executable === prevExecutable &&
          detectedVersion !== null &&
          before.update != null &&
          !before.update.error &&
          before.update.hasUpdate &&
          isNewerVersion(detectedVersion, before.update.latestVersion);
        if (status.state !== "ready") {
          const invalidatesUpdate = installChanged || status.state === "not_installed" || status.state === "error";
          const clearUpdate =
            status.state === "not_installed" || status.state === "error" || (installChanged && !keepStillPendingUpdate);
          if (invalidatesUpdate) {
            this.#autoChecked.delete(provider);
            this.#bumpUpdateEpoch(provider);
          }
          const next = this.#update(provider, {
            status,
            executable,
            ...(clearUpdate ? { update: null } : {}),
            setup: adapter.setup ?? null,
            ...EMPTY_CATALOG,
          });
          if (detectedVersion !== null) this.#maybeAutoCheckUpdate(provider, installChanged, options);
          finishQuotaStage(next);
          return next;
        }
        if (installChanged) {
          this.#autoChecked.delete(provider);
          this.#bumpUpdateEpoch(provider);
        }
        const commandsEpochBefore = this.#commandEpochs.get(provider) ?? 0;
        const accountChanged =
          before.status.state === "ready" && before.status.account?.label !== status.account?.label;
        this.#update(provider, {
          status,
          executable,
          setup: adapter.setup ?? null,
          ...(installChanged || accountChanged ? EMPTY_CATALOG : {}),
          ...(installChanged && !keepStillPendingUpdate ? { update: null } : {}),
        });
        this.#maybeAutoCheckUpdate(provider, installChanged, options);

        const discoverTask = adapter.discover().then(
          (value) => {
            if (!stillCurrent()) return;
            const pushedDuringRefresh = (this.#commandEpochs.get(provider) ?? 0) !== commandsEpochBefore;
            this.#update(provider, {
              models: this.#enrichModels(provider, value.models),
              ...(pushedDuringRefresh ? {} : { commands: value.commands }),
              plugins: value.plugins,
              discoveryError: null,
            });
          },
          (error: unknown) => {
            if (!stillCurrent()) return;
            const pushedDuringRefresh = (this.#commandEpochs.get(provider) ?? 0) !== commandsEpochBefore;
            this.#update(provider, {
              models: null,
              ...(pushedDuringRefresh ? {} : { commands: null }),
              plugins: null,
              discoveryError: message(error),
            });
          },
        );

        const quotaTask = adapter
          .readQuota()
          .then(
            (quota) => {
              if (!stillCurrent()) return;
              this.#update(provider, { quota });
            },
            (error: unknown) => {
              if (!stillCurrent()) return;
              this.#update(provider, {
                quota: { state: "unavailable", message: message(error), updatedAt: this.#now() },
              });
            },
          )
          .finally(() => finishQuotaStage(this.#snapshots.get(provider)!));

        await Promise.allSettled([discoverTask, quotaTask]);
        return this.#snapshots.get(provider)!;
      } finally {
        finishQuotaStage(this.#snapshots.get(provider)!);
      }
    })().finally(() => {
      this.#reloadingPath.delete(provider);
      if (this.#inFlight.get(provider) === run) this.#inFlight.delete(provider);
    });
    this.#inFlight.set(provider, run);
    run.catch((error: unknown) => this.#log(`refreshing ${provider} failed`, error));
    return run;
  }

  /**
   * Quietly checks upstream CLI version for one installed, enabled, non-updating provider without re-running
   * full `detect()`, `discover()`, or `readQuota()`. When `probeLocal` is true (default for periodic checks),
   * runs the adapter's lightweight `--version` probe first so terminal upgrades are picked up without restarting Suco.
   */
  async checkUpdateQuiet(
    provider: ProviderId,
    options: { probeLocal?: boolean } = {},
  ): Promise<ProviderSnapshot | undefined> {
    const adapter = this.#adapters.get(provider);
    const snapshot = this.#snapshots.get(provider);
    if (!adapter || !snapshot || !this.#updater || this.#configuredPath(provider) || this.isUpdating(provider))
      return snapshot;
    if (this.#stopped || this.#disabled.has(provider)) return snapshot;
    const probeLocal = options.probeLocal !== false;
    const baselineVersion = statusVersion(snapshot.status);
    // Only classified transient failures may re-run detection. Periodic version
    // checks must not bypass recovery backoff or retry permanent account errors.
    if (!baselineVersion) return snapshot;
    const baselineExec = snapshot.executable ?? statusExecutable(snapshot.status, adapter);
    try {
      return await this.#runUpdateCheck(provider, {
        updateEpoch: this.#updateEpoch(provider),
        baselineVersion,
        baselineExec,
        probeLocal,
        quiet: true,
      });
    } catch (error) {
      this.#log(`quiet update check for ${provider} failed`, error);
      return this.#snapshots.get(provider);
    }
  }

  #maybeAutoCheckUpdate(
    provider: ProviderId,
    installChanged: boolean,
    options: { allowWhileUpdating?: boolean; skipAutoUpdateCheck?: boolean },
  ): void {
    if (
      !this.#autoCheckUpdates ||
      !this.#updater ||
      this.#stopped ||
      options.allowWhileUpdating ||
      options.skipAutoUpdateCheck
    ) {
      return;
    }
    if (!installChanged && this.#autoChecked.has(provider)) return;
    // `detect()` just read the local version and executable; no need to spawn `--version` again right away.
    void this.checkUpdateQuiet(provider, { probeLocal: false });
  }

  #runUpdateCheck(
    provider: ProviderId,
    params: {
      updateEpoch: number;
      baselineVersion: string | null;
      baselineExec: string | null;
      probeLocal: boolean;
      quiet: boolean;
    },
  ): Promise<ProviderSnapshot | undefined> {
    const existing = this.#updateChecksInFlight.get(provider);
    if (
      existing &&
      existing.updateEpoch === params.updateEpoch &&
      existing.baselineVersion === params.baselineVersion &&
      existing.baselineExec === params.baselineExec &&
      (!params.quiet || !params.probeLocal || existing.probedLocal)
    ) {
      if (!params.quiet) existing.reportErrors = true;
      return existing.promise;
    }

    const entry: InFlightUpdateCheck = {
      updateEpoch: params.updateEpoch,
      baselineVersion: params.baselineVersion,
      baselineExec: params.baselineExec,
      probedLocal: params.probeLocal,
      reportErrors: !params.quiet,
      promise: Promise.resolve(undefined),
    };
    const promise = (async () => {
      const adapter = this.#adapters.get(provider);
      let checkedVersion = params.baselineVersion;
      let checkedExec = params.baselineExec;
      let effectiveUpdateEpoch = params.updateEpoch;

      if (params.probeLocal && adapter?.probeVersion) {
        const probe = await adapter.probeVersion();
        if (
          this.#stopped ||
          this.#disabled.has(provider) ||
          this.#updating.has(provider) ||
          this.#updateEpoch(provider) !== params.updateEpoch
        ) {
          return this.#snapshots.get(provider);
        }
        if (probe.state === "error") {
          this.#log(`quiet version probe for ${provider} failed: ${probe.message}`);
          if (!entry.reportErrors) return this.#snapshots.get(provider);
        } else if (probe.state === "not_installed") {
          const cur = this.#snapshots.get(provider);
          if (cur?.update?.hasUpdate) this.#update(provider, { update: null });
          this.#autoChecked.delete(provider);
          void this.refresh(provider);
          return this.#snapshots.get(provider);
        } else if (probe.version !== params.baselineVersion || probe.executable !== params.baselineExec) {
          // Local CLI version or executable path changed in terminal: run full refresh so adapter `#executable`,
          // minimum-version checks, and status stay in sync before querying upstream (R2-1, R2-2).
          const hadInFlightRefresh = this.#inFlight.has(provider);
          let refreshed = await this.refresh(provider, { skipAutoUpdateCheck: true });
          if (this.#stopped || this.#disabled.has(provider) || this.#updating.has(provider)) {
            return this.#snapshots.get(provider);
          }
          // A concurrent detection owns its failure and any retry delay. A stale
          // version probe must not turn that failure into an immediate second check.
          if (
            hadInFlightRefresh &&
            (this.#updateEpoch(provider) !== params.updateEpoch || !statusVersion(refreshed.status))
          ) {
            return this.#snapshots.get(provider);
          }
          const refreshedExec = refreshed.executable ?? statusExecutable(refreshed.status, adapter);
          if (
            hadInFlightRefresh &&
            (statusVersion(refreshed.status) !== probe.version || refreshedExec !== probe.executable)
          ) {
            refreshed = await this.refresh(provider, { skipAutoUpdateCheck: true });
            if (this.#stopped || this.#disabled.has(provider) || this.#updating.has(provider)) {
              return this.#snapshots.get(provider);
            }
          }
          checkedVersion = statusVersion(refreshed.status);
          checkedExec = refreshed.executable ?? statusExecutable(refreshed.status, adapter);
          effectiveUpdateEpoch = this.#updateEpoch(provider);
          if (checkedVersion === null && !entry.reportErrors) {
            return refreshed;
          }
        }
      }

      let update: ProviderUpdateInfo;
      try {
        update = await this.#updater!.check(provider, checkedVersion, checkedExec);
      } catch (error) {
        if (!entry.reportErrors) {
          this.#log(`quiet update check for ${provider} failed`, error);
          return this.#snapshots.get(provider);
        }
        throw error;
      }

      // If an ordinary refresh (e.g. quota refresh) is momentarily in `checking`, wait for it to finish
      // before deciding whether this round's result is stale so unchanged refreshes never drop newly found updates.
      const inflightRefresh = this.#inFlight.get(provider);
      if (inflightRefresh && this.#snapshots.get(provider)?.status.state === "checking") {
        await inflightRefresh.catch(() => {});
      }

      const current = this.#snapshots.get(provider);
      const currentVersion = current ? statusVersion(current.status) : null;
      const currentExec = current ? (current.executable ?? statusExecutable(current.status, adapter)) : null;
      if (
        !this.#stopped &&
        current &&
        this.#updateEpoch(provider) === effectiveUpdateEpoch &&
        !this.#disabled.has(provider) &&
        !this.#updating.has(provider) &&
        currentVersion === checkedVersion &&
        currentExec === checkedExec
      ) {
        if (update.error !== null && !entry.reportErrors) {
          this.#log(`quiet update check for ${provider} failed: ${update.error}`);
          if (checkedVersion !== null) this.#autoChecked.add(provider);
          return current;
        }
        if (checkedVersion !== null) this.#autoChecked.add(provider);
        return this.#update(provider, { update });
      }
      return current;
    })().finally(() => {
      if (this.#updateChecksInFlight.get(provider) === entry) {
        this.#updateChecksInFlight.delete(provider);
      }
    });
    entry.promise = promise;
    this.#updateChecksInFlight.set(provider, entry);
    return promise;
  }

  /**
   * Re-checks status/models and upstream CLI release versions for one or all registered providers.
   * Disabled or updating providers are skipped; stale results whose epoch or version changed are discarded (R1-9).
   */
  async checkUpdates(provider?: ProviderId): Promise<ProviderSnapshot[]> {
    if (provider !== undefined && !this.#adapters.has(provider)) {
      throw new Error(`provider ${provider} is not configured on this Host`);
    }
    const targets = provider ? [provider] : this.registeredProviders();
    await Promise.all(
      targets.map(async (id) => {
        if (this.#disabled.has(id) || this.isUpdating(id)) return;
        const refreshed = await this.refresh(id, { skipAutoUpdateCheck: true, reloadPath: true });
        if (
          this.#stopped ||
          this.#disabled.has(id) ||
          this.#updating.has(id) ||
          !this.#updater ||
          this.#configuredPath(id)
        )
          return;
        const updateEpoch = this.#updateEpoch(id);
        const baselineVersion = statusVersion(refreshed.status);
        const baselineExec = refreshed.executable ?? statusExecutable(refreshed.status, this.#adapters.get(id));
        await this.#runUpdateCheck(id, {
          updateEpoch,
          baselineVersion,
          baselineExec,
          probeLocal: false,
          quiet: false,
        });
      }),
    );
    return this.snapshots();
  }

  disconnectSetup(owner: string): void {
    if (this.#setup?.owner === owner) this.#setup.abort.abort("cancelled");
  }

  /** Shares the update lock so settings, CLI updates and new turns cannot race an interactive setup. */
  async setup(
    { provider, action, requestId }: RpcParams<"providers.setup">,
    owner: string,
    guard: Pick<ProviderUpdateGuard, "authorize" | "activeTurns">,
  ): Promise<RpcResult<"providers.setup">> {
    const result = (outcome: RpcResult<"providers.setup">["outcome"]) => ({
      outcome,
      snapshot: this.#snapshots.get(provider)!,
    });
    if (action === "cancel") {
      if (this.#setup?.owner !== owner || this.#setup.requestId !== requestId) return result("failed");
      this.#setup.abort.abort("cancelled");
      return this.#setup.pending;
    }
    const setup = this.#setupAntigravity;
    if (!setup || this.#disabled.has(provider) || this.#stopped) return result("failed");
    if (this.isUpdating(provider) || guard.activeTurns()) return result("busy");
    this.#updating.add(provider);
    this.#recovery.pause(provider);
    this.#bumpUpdateEpoch(provider);
    const abort = new AbortController();
    const { signal } = abort;
    const timer = setTimeout(() => abort.abort("timeout"), this.#setupTimeoutMs);
    // A passive preflight may include an unrelated discovery. Cancelling must not wait for its deadline.
    const aborted = new Promise<never>((_, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
    const authorize = () => {
      signal.throwIfAborted();
      guard.authorize?.();
      if (this.#stopped || this.#disabled.has(provider) || guard.activeTurns())
        throw new Error("Setup no longer allowed");
    };
    const refresh = async () => {
      authorize();
      const next = await Promise.race([
        this.refresh(provider, { allowWhileUpdating: true, reloadPath: true }),
        aborted,
      ]);
      authorize();
      return next;
    };
    const pending = (async () => {
      let attempted = false;
      try {
        await Promise.race([this.#inFlight.get(provider), aborted]);
        const before = await refresh();
        const installed = (snapshot: ProviderSnapshot) =>
          snapshot.status.state === "ready" || (action === "install" && snapshot.status.state === "not_logged_in");
        if (installed(before)) return result("success");
        if (action === "install") {
          if (this.#antigravityCliPath || before.status.state !== "not_installed") return result("failed");
        } else if (before.status.state !== "not_logged_in" || !before.executable) {
          return result("failed");
        }
        attempted = true;
        await setup({ action, executable: before.executable ?? null, signal, authorize });
        const after = await refresh();
        const sameTarget = action === "install" || after.executable === before.executable;
        return result(sameTarget && installed(after) ? "success" : "failed");
      } catch (error) {
        // Installation or login can have committed before a failure or cancellation. Refresh passively
        // in the background, without holding the caller open beyond the cancellation/timeout.
        if (attempted && !this.#stopped && !this.#disabled.has(provider) && !this.#inFlight.has(provider)) {
          void this.refresh(provider, { allowWhileUpdating: true, reloadPath: true });
        }
        if (signal.aborted) return result(signal.reason === "timeout" ? "timeout" : "cancelled");
        // Never record login output, browser URLs or credentials.
        this.#log(`Antigravity ${action} failed`, setupDiagnostic(error));
        return result("failed");
      } finally {
        clearTimeout(timer);
        this.#setup = null;
        this.#updating.delete(provider);
        this.#recovery.resume(provider);
        if (!this.#stopped && !this.#disabled.has(provider) && this.snapshot(provider)?.status.state === "checking") {
          void this.refresh(provider);
        }
      }
    })();
    this.#setup = { owner, requestId, abort, pending };
    return pending;
  }

  /**
   * Updates one provider's CLI in place when its install source supports safe updating.
   * Acquires `#updating` synchronously before any await so new turns and RPCs are blocked while draining and updating (R1-2).
   */
  async updateProvider(
    provider: ProviderId,
    guard: ProviderUpdateGuard,
  ): Promise<{ snapshot: ProviderSnapshot; previousVersion: string | null; currentVersion: string | null }> {
    const adapter = this.#adapters.get(provider);
    if (!adapter) throw new Error(`provider ${provider} is not configured on this Host`);
    if (this.#disabled.has(provider)) throw this.disabledHostError(provider);
    if (!this.#updater || this.#configuredPath(provider)) {
      throw new StructuredHostError("provider_update_unavailable", "此 Host 未启用提供方 CLI 更新功能");
    }
    const name = this.providerName(provider);
    if (this.isUpdating(provider)) {
      throw new StructuredHostError("provider_update_in_progress", `${name} 正在更新中，请稍候`, { name });
    }

    // Refuse immediately when turns are already active BEFORE bumping epoch, so an in-flight refresh keeps settling (R2-1).
    const activeBeforeLock = guard.activeTurns();
    if (activeBeforeLock > 0) {
      throw new StructuredHostError(
        "provider_update_active_sessions",
        `当前有 ${activeBeforeLock} 个使用 ${name} 的会话正在运行，请先停止后再更新`,
        { name, count: activeBeforeLock },
      );
    }

    // Hold the per-provider update lock synchronously before any await so no new turn can open during drain/update.
    this.#updating.add(provider);
    this.#recovery.pause(provider);
    this.#bumpEpoch(provider);
    this.#bumpUpdateEpoch(provider);
    this.#supersedeQuotaInFlight(provider);
    try {
      // Wait for any in-flight refresh to exit before inspecting or closing the adapter.
      const prevRefresh = this.#inFlight.get(provider);
      if (prevRefresh) await prevRefresh.catch(() => {});

      const running = guard.activeTurns();
      if (running > 0) {
        throw new StructuredHostError(
          "provider_update_active_sessions",
          `当前有 ${running} 个使用 ${name} 的会话正在运行，请先停止后再更新`,
          { name, count: running },
        );
      }

      let current = this.#snapshots.get(provider)!;
      let executable = current.executable ?? statusExecutable(current.status, adapter);
      if (!executable) {
        current = await this.refresh(provider, { allowWhileUpdating: true });
        executable = current.executable ?? statusExecutable(current.status, adapter);
      }
      if (!executable) {
        throw new StructuredHostError("provider_update_not_installed", `${name} 尚未安装，无法直接更新`, { name });
      }
      const previousVersion = statusVersion(current.status);
      const plan = await this.#updater.inspect(provider, executable);
      if (!plan.canUpdate || !plan.exec) {
        if (plan.reasonCode) {
          throw new StructuredHostError(
            `provider_update_${plan.reasonCode}`,
            plan.reason || `${name} 当前安装方式不支持在 Suco 内直接更新`,
            { name, ...plan.reasonParams },
          );
        }
        if (plan.reason && plan.reason.trim()) {
          throw new Error(plan.reason);
        }
        throw new StructuredHostError(
          "provider_update_unsupported_install",
          `${name} 当前安装方式不支持在 Suco 内直接更新`,
          { name },
        );
      }

      guard.authorize?.();
      await guard.closeIdleSessions();

      // Re-check after draining idle sessions while `#updating` is held: zero turns can start now.
      const runningNow = guard.activeTurns();
      if (runningNow > 0) {
        throw new StructuredHostError(
          "provider_update_active_sessions",
          `当前有 ${runningNow} 个使用 ${name} 的会话正在运行，请先停止后再更新`,
          { name, count: runningNow },
        );
      }

      await adapter.close().catch((error: unknown) => this.#log(`closing ${provider} before update failed`, error));
      guard.authorize?.();
      await this.#updater.runUpdate(provider, plan);

      const refreshed = await this.refresh(provider, { allowWhileUpdating: true });
      const currentVersion = statusVersion(refreshed.status);
      const nextExec = refreshed.executable ?? statusExecutable(refreshed.status, adapter) ?? executable;
      const update = await this.#updater.check(provider, currentVersion, nextExec);
      if (currentVersion !== null && !this.#disabled.has(provider)) this.#autoChecked.add(provider);
      const finalSnapshot = this.#disabled.has(provider) ? refreshed : this.#update(provider, { update });
      return { snapshot: finalSnapshot, previousVersion, currentVersion };
    } finally {
      this.#updating.delete(provider);
      this.#recovery.resume(provider);
      this.#bumpEpoch(provider);
      this.#bumpUpdateEpoch(provider);
      // If an earlier `checking` refresh was invalidated and this update aborted before re-detecting, recover cleanly.
      if (!this.#disabled.has(provider) && this.#snapshots.get(provider)?.status.state === "checking") {
        void this.refresh(provider);
      }
    }
  }

  /**
   * Re-reads only quota for `provider` without switching status back to `checking` or waiting on slow `discover()`.
   * Deduplicates concurrent quota calls independently of full `refresh()`. When a full `refresh()` is currently in
   * its detect/quota stage, waits only for that quota stage to settle. When `reconnectIfNotReady` is true and the
   * provider is not `ready`, triggers a background `refresh()` and returns as soon as its quota stage (or non-ready
   * detection result) finishes.
   */
  refreshQuota(
    provider: ProviderId,
    options: { reconnectIfNotReady?: boolean } = {},
  ): Promise<ProviderSnapshot | undefined> {
    if (this.#disabled.has(provider) || this.#updating.has(provider)) {
      return Promise.resolve(this.#snapshots.get(provider));
    }
    const adapter = this.#adapters.get(provider);
    if (!adapter) return Promise.resolve(undefined);

    const refreshQuotaPending = this.#refreshQuotaReady.get(provider);
    if (refreshQuotaPending) return refreshQuotaPending;

    const current = this.#snapshots.get(provider);
    if (current?.status.state !== "ready") {
      if (!options.reconnectIfNotReady) return Promise.resolve(current);
      void this.refresh(provider, { reloadPath: true });
      return this.#refreshQuotaReady.get(provider) ?? Promise.resolve(this.#snapshots.get(provider));
    }

    const epoch = this.#epoch(provider);
    const running = this.#quotaInFlight.get(provider);
    if (running && running.epoch === epoch) return running.promise;

    let resolveEntry!: (snapshot: ProviderSnapshot | undefined) => void;
    const promise = new Promise<ProviderSnapshot | undefined>((resolve) => {
      resolveEntry = resolve;
    });
    const entry: InFlightQuotaRead = { epoch, promise, resolve: resolveEntry };
    this.#quotaInFlight.set(provider, entry);

    void (async () => {
      let quota: Quota;
      try {
        quota = await adapter.readQuota();
      } catch (error) {
        quota = { state: "unavailable", message: message(error), updatedAt: this.#now() };
      }
      // If `#supersedeQuotaInFlight` already detached this entry, the superseder owns resolving `entry.promise`
      // (immediately on disable/update/stop, or once the replacing full refresh's quota stage settles).
      if (this.#quotaInFlight.get(provider) !== entry) return;
      this.#quotaInFlight.delete(provider);
      if (this.#epoch(provider) !== epoch || this.#disabled.has(provider) || this.#updating.has(provider)) {
        entry.resolve(this.#snapshots.get(provider));
        return;
      }
      entry.resolve(this.#setQuota(provider, quota) ?? this.#snapshots.get(provider));
    })();
    return promise;
  }

  #setQuota(provider: ProviderId, quota: Quota): ProviderSnapshot | undefined {
    if (!this.#snapshots.has(provider) || this.#disabled.has(provider) || this.#updating.has(provider)) {
      return undefined;
    }
    return this.#update(provider, { quota });
  }

  #setCommands(provider: ProviderId, commands: NativeCommand[]): ProviderSnapshot | undefined {
    const current = this.#snapshots.get(provider);
    if (!current || current.status.state !== "ready" || this.#disabled.has(provider) || this.#updating.has(provider)) {
      return undefined;
    }
    this.#commandEpochs.set(provider, (this.#commandEpochs.get(provider) ?? 0) + 1);
    if (sameCommands(current.commands, commands)) return current;
    return this.#update(provider, { commands: commands.map((c) => ({ ...c })) });
  }

  #update(provider: ProviderId, patch: Partial<ProviderSnapshot>): ProviderSnapshot {
    const previous = this.#snapshots.get(provider)!;
    const next = { ...previous, ...patch, updatedAt: this.#now() };
    if (patch.status && patch.status.state !== previous.status.state) {
      const detail = "message" in patch.status ? `: ${patch.status.message}` : "";
      this.#log(`provider ${provider}: ${patch.status.state}${detail}`);
    }
    if (patch.discoveryError) this.#log(`provider ${provider}: discovery failed: ${patch.discoveryError}`);
    this.#snapshots.set(provider, next);
    for (const listener of this.#listeners) {
      try {
        listener(next);
      } catch (error) {
        this.#log("provider listener failed", error);
      }
    }
    return next;
  }
}
