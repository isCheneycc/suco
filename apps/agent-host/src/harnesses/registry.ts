import { isDeepStrictEqual } from "node:util";
import { homedir } from "node:os";
import {
  resolveInherentDefaultEffort,
  type ConfiguredMcp,
  type Effort,
  type ModelInfo,
  type NativeCommand,
  type ProviderId,
  type ProviderSnapshot,
  type ProviderUpdateInfo,
  type Quota,
  type RuleFile,
  type ProviderRuntimePreference,
  type RuntimeProgress,
  type RpcResult,
} from "@suco/protocol";
import { StructuredHostError } from "../errors.ts";
import type { Log } from "../log.ts";
import { mergeRuleFiles } from "../rules/files.ts";
import { SkillCatalog } from "../skills/catalog.ts";
import { SkillResolver } from "../skills/resolver.ts";
import { inspectExternal } from "../runtimes/cliUpdate.ts";
import type {
  ExternalTarget,
  RuntimeUpdater,
  RuntimeResolver,
  RuntimeLaunchSpec,
  RuntimeObservation,
  RuntimeAction,
} from "../runtimes/contract.ts";
import { compareSemver, isNewerVersion } from "@suco/shared";
import { compareVersions } from "./versions.ts";
import {
  describeProviderStatus,
  isTransientDetectionFailure,
  isTransientDiscoveryError,
  publicStatus,
  type DetectionResult,
} from "./detection.ts";
import { ProviderLifecycle } from "./providerLifecycle.ts";
import { DetectionRecovery, type DetectionRecoveryOptions } from "./detectionRecovery.ts";
import type { HarnessAdapter, ProviderSkillSupport, ProviderWorkspaceTrustSupport } from "./contract.ts";
import { KNOWN_MODEL_DEFAULT_EFFORTS, lookupKnownModelDefault } from "./knownModelDefaults.ts";

const DEFAULT_RUNTIME_PREFERENCE = { mode: "system" } as const;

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
  resolver?: RuntimeResolver;
  activate?: (provider: ProviderId) => void;
  setupTimeoutMs?: number;
  providerRuntimes?: Record<string, ProviderRuntimePreference>;
  invalidateShellPath?: () => void;
  /** Attempts to drain idle bindings without holding the provider gate. */
  beforeCliSwitch?: (provider: ProviderId) => Promise<void>;
  /** Synchronous ownership checks, including a second check after idle bindings have drained. */
  activeTurns?: (provider: ProviderId) => number;
  hasBindings?: (provider: ProviderId) => boolean;
  onIdentityChange?: (provider: ProviderId) => void;
  /** Checks upstream CLI versions and executes safe in-place CLI updates. */
  updater?: RuntimeUpdater;
  /** Static table of official default reasoning efforts injected for models whose provider API omits them. */
  knownModelDefaults?: Readonly<Record<string, Effort>>;
  /** Short TTL (ms) for `SkillCatalog` workspace baselines (defaults to 5_000). */
  skillCacheTtlMs?: number;
}

export interface ProviderUpdateGuard {
  targetId?: string;
  authorize?: () => void;
  activeTurns: () => number;
  closeIdleSessions: () => Promise<void>;
}

interface RefreshOptions {
  allowWhileUpdating?: boolean;
  skipAutoUpdateCheck?: boolean;
  reloadPath?: boolean;
  observation?: RuntimeObservation;
  startup?: boolean;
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

function installedVersion(snapshot: ProviderSnapshot): string | null {
  return snapshot.pendingSwitch?.reason === "version"
    ? snapshot.pendingSwitch.detectedVersion
    : statusVersion(snapshot.status);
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
  readonly #probeFailures = new Map<ProviderId, string>();
  readonly #lifecycles = new Map<ProviderId, ProviderLifecycle>();
  readonly #activeTurns: (provider: ProviderId) => number;
  readonly #hasBindings: (provider: ProviderId) => boolean;
  readonly #onIdentityChange: ProviderRegistryOptions["onIdentityChange"];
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
  readonly #updater: RuntimeUpdater | null;
  readonly #invalidateShellPath: ProviderRegistryOptions["invalidateShellPath"];
  readonly #beforeCliSwitch: ProviderRegistryOptions["beforeCliSwitch"];
  readonly #reloadingPath = new Set<ProviderId>();
  #preferences: Record<string, ProviderRuntimePreference>;
  readonly #resolver?: RuntimeResolver;
  readonly #activate?: ProviderRegistryOptions["activate"];
  readonly #leases = new Map<string, () => void>();
  readonly #changing = new Set<string>();
  readonly #setupTimeoutMs: number;
  readonly #operations = new Map<
    string,
    {
      owner: string;
      requestId: string;
      abort: AbortController;
      pending: Promise<RpcResult<"providers.installRuntime">>;
    }
  >();
  readonly #knownModelDefaults: Readonly<Record<string, Effort>>;
  #timer: NodeJS.Timeout | null = null;
  #updateTimer: NodeJS.Timeout | null = null;
  #started = false;
  #stopped = false;

  // Share one slot across startup and periodic CLI probes. Discovery and quota still
  // publish independently within a startup refresh. A quota poll joins a pending refresh
  // and a new refresh supersedes a poll, so each provider has at most one waiter.
  readonly #startupDetecting = new Set<ProviderId>();
  readonly #probeWaiting = new Map<ProviderId, (ownsSlot: boolean) => void>();
  #probeSlotBusy = false;

  // Both immediate demand and invalidation must unblock a pending refresh. The existing
  // epoch check decides whether to run discovery immediately or abandon the stale result.
  #leaveProbeQueue(provider: ProviderId): void {
    this.#startupDetecting.delete(provider);
    const resume = this.#probeWaiting.get(provider);
    this.#probeWaiting.delete(provider);
    resume?.(false);
  }

  #expediteStartupProbes(provider: ProviderId): void {
    // A session may need the startup catalog. Standalone quota polls can keep waiting.
    if (this.#refreshQuotaReady.has(provider)) this.#leaveProbeQueue(provider);
  }

  #acquireProbeSlot(provider: ProviderId): Promise<boolean> {
    if (!this.#probeSlotBusy) {
      this.#probeSlotBusy = true;
      return Promise.resolve(true);
    }
    return new Promise((resolve) => this.#probeWaiting.set(provider, resolve));
  }

  #releaseProbeSlot(): void {
    const next = this.#probeWaiting.entries().next();
    if (next.done) {
      this.#probeSlotBusy = false;
      return;
    }
    const [provider, resume] = next.value;
    this.#probeWaiting.delete(provider);
    resume(true);
  }

  #configuredMcp(provider: ProviderId, value: ConfiguredMcp | null = null) {
    return this.#adapters.get(provider)?.listsConfiguredMcp ? { configuredMcp: value } : {};
  }

  #emptyCatalog(provider: ProviderId) {
    return { ...EMPTY_CATALOG, ...this.#configuredMcp(provider) };
  }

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
    this.#leaveProbeQueue(provider);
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
    this.#activeTurns = options.activeTurns ?? (() => 0);
    this.#hasBindings = options.hasBindings ?? (() => false);
    this.#onIdentityChange = options.onIdentityChange;
    this.#preferences = options.providerRuntimes ?? {};
    this.#resolver = options.resolver;
    this.#activate = options.activate;
    this.#setupTimeoutMs = options.setupTimeoutMs ?? 480000;
    this.#knownModelDefaults = options.knownModelDefaults ?? KNOWN_MODEL_DEFAULT_EFFORTS;
    this.skills = new SkillCatalog({ ttlMs: options.skillCacheTtlMs, now: this.#now });
    this.skillResolver = new SkillResolver(this.skills);
    for (const id of options.disabledProviders ?? []) this.#disabled.add(id);
    for (const adapter of adapters) {
      this.#lifecycles.set(adapter.provider, new ProviderLifecycle(() => this.#retryIdle(adapter.provider)));
      this.#adapters.set(adapter.provider, adapter);
      if (adapter.skills?.supported) {
        this.skills.register(adapter.skills.discovery);
      }
      this.#snapshots.set(adapter.provider, {
        provider: adapter.provider,
        displayName: adapter.displayName,
        runtime: adapter.runtime
          ? {
              mode: this.#preferences[adapter.provider]?.mode ?? DEFAULT_RUNTIME_PREFERENCE.mode,
              source: null,
              managedSupported: !!adapter.runtime.distribution,
              updateCommand: null,
              loginSupported: !!adapter.login,
              customNames: [...(adapter.runtime.customNames ?? adapter.runtime.systemBinaryNames)],
              executable: null,
              managedVersion: null,
              previousVersion: null,
              progress: null,
            }
          : undefined,
        setup: adapter.setup ?? null,
        status: { state: "checking" },
        executable: null,
        update: null,
        ...this.#emptyCatalog(adapter.provider),
        capabilities: { ...adapter.capabilities, titleGeneration: typeof adapter.complete === "function" },
        updatedAt: this.#now(),
      });
      this.#unsubscribe.push(
        adapter.onQuotaChanged((quota) => {
          // Codex rolling notifications carry usage only. A full read replaces (or clears) the card summary.
          const previous = this.#snapshots.get(adapter.provider)?.quota;
          if (
            adapter.provider === "codex" &&
            quota.state === "ok" &&
            previous?.state === "ok" &&
            previous.resetCredits &&
            !quota.resetCredits
          ) {
            quota = { ...quota, resetCredits: previous.resetCredits };
          }
          this.#setQuota(adapter.provider, quota);
        }),
      );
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
      if (!this.#disabled.has(provider)) void this.#refresh(provider, { startup: true }, false);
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
    for (const op of this.#operations.values()) op.abort.abort("cancelled");
    await Promise.allSettled([...this.#operations.values()].map((op) => op.pending));
    await Promise.allSettled(this.#inFlight.values());
    await Promise.allSettled([...this.#adapters.values()].map((a) => a.close()));
    for (const release of this.#leases.values()) release();
    this.#leases.clear();
  }

  adapter(provider: ProviderId): HarnessAdapter | undefined {
    return this.#adapters.get(provider);
  }

  skillSupport(provider: ProviderId): ProviderSkillSupport | undefined {
    return this.#adapters.get(provider)?.skills;
  }

  workspaceTrustSupport(provider: ProviderId): ProviderWorkspaceTrustSupport | undefined {
    return this.#adapters.get(provider)?.workspaceTrust;
  }

  #lifecycle(provider: ProviderId): ProviderLifecycle {
    const lifecycle = this.#lifecycles.get(provider);
    if (!lifecycle) {
      if (this.isDisabled(provider)) throw this.disabledHostError(provider);
      throw new Error(`provider ${provider} is not configured on this Host`);
    }
    return lifecycle;
  }

  identityEpoch(provider: ProviderId): number {
    return this.#lifecycles.get(provider)?.identityEpoch ?? 0;
  }

  identityChangedSince(provider: ProviderId, createdAt: number): boolean {
    const life = this.#lifecycles.get(provider);
    return !!life?.blocked || (life?.changedAt != null && createdAt <= life.changedAt);
  }

  /** Releasing a paused message is a consent boundary even if a different provider will run first. */
  assertIdentity(provider: ProviderId, expectedIdentity?: number): void {
    const lifecycle = this.#lifecycle(provider);
    if (lifecycle.blocked || (expectedIdentity !== undefined && expectedIdentity !== lifecycle.identityEpoch)) {
      throw new StructuredHostError("provider_rebind_required", "Provider account or installation changed", {
        name: this.providerName(provider),
      });
    }
  }

  /** Controls on existing turns use their original binding, never this new-content check. */
  assertAdmission(provider: ProviderId, expectedIdentity?: number): void {
    if (this.#stopped) throw new Error("Host is shutting down");
    if (this.isDisabled(provider)) throw this.disabledHostError(provider);
    if (this.isUpdating(provider)) throw this.updatingHostError(provider);
    this.assertIdentity(provider, expectedIdentity);
    const status = this.snapshot(provider)?.status;
    if (status && status.state !== "ready" && status.state !== "checking") {
      throw new Error(`${provider} is not ready: ${describeProviderStatus(status)}`);
    }
  }

  assertRuntimeIdle(provider: ProviderId, afterDrain = false) {
    const life = this.#lifecycle(provider);
    if (life.occupied || life.verification || (afterDrain && this.#hasBindings(provider))) {
      throw new StructuredHostError("provider_runtime_busy", "The provider is still in use", {
        name: this.providerName(provider),
      });
    }
  }

  async awaitAdmission(provider: ProviderId, expectedIdentity = this.identityEpoch(provider)): Promise<void> {
    const lifecycle = this.#lifecycle(provider);
    while (lifecycle.verification) await lifecycle.verification;
    this.assertAdmission(provider, expectedIdentity);
    this.#expediteStartupProbes(provider);
  }

  withOperation<T>(
    provider: ProviderId,
    run: () => Promise<T>,
    expectedIdentity = this.identityEpoch(provider),
    priority: "interactive" | "background" = "interactive",
  ): Promise<T> {
    return this.#lifecycle(provider).withOperation(() => {
      this.assertAdmission(provider, expectedIdentity);
      if (priority === "interactive") this.#expediteStartupProbes(provider);
    }, run);
  }

  notifyIdle(provider: ProviderId): void {
    this.#lifecycles.get(provider)?.notifyIdle();
  }

  #retryIdle(provider: ProviderId) {
    const life = this.#lifecycle(provider);
    if (
      !life.pending ||
      this.#stopped ||
      this.isDisabled(provider) ||
      this.isUpdating(provider) ||
      this.#inFlight.has(provider) ||
      this.#operations.has(provider) ||
      this.#activeTurns(provider) ||
      life.occupied
    )
      return;
    life.clearPending();
    void this.#refresh(provider, { reloadPath: true }, true);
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
    return this.#updating.has(provider) || this.#changing.has(provider);
  }

  validatePreference(provider: string, pref: ProviderRuntimePreference) {
    if (this.isUpdating(provider) || this.#operations.has(provider)) throw this.updatingHostError(provider);
    if (!this.#resolver) throw new Error("Missing runtime resolver");
    this.#resolver.validate(provider, pref);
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
      providerRuntimes?: Record<string, ProviderRuntimePreference>;
      refreshEnabled?: boolean;
      beforeCloseAdapter?: (provider: ProviderId) => Promise<void>;
      canCloseAdapter?: (provider: ProviderId) => boolean;
    } = {},
  ): Promise<void> {
    const next = new Set(ids);
    const newlyDisabled: ProviderId[] = [];
    const newlyEnabled: ProviderId[] = [];
    const previous = this.#preferences;
    if (options.providerRuntimes) this.#preferences = options.providerRuntimes;
    for (const provider of this.#adapters.keys()) {
      const was = this.#disabled.has(provider);
      const nowDisabled = next.has(provider);
      const changed = !isDeepStrictEqual(
        previous[provider] ?? DEFAULT_RUNTIME_PREFERENCE,
        this.#preferences[provider] ?? DEFAULT_RUNTIME_PREFERENCE,
      );
      if (changed) {
        this.#autoChecked.delete(provider);
        if (this.#started && !nowDisabled && options.refreshEnabled !== false) this.#changing.add(provider);
        const runtime = this.snapshot(provider)?.runtime;
        this.#update(provider, {
          status: { state: "checking" },
          pendingSwitch: undefined,
          executable: null,
          update: null,
          setup: null,
          ...this.#emptyCatalog(provider),
          runtime: runtime
            ? {
                ...runtime,
                mode: this.#preferences[provider]?.mode ?? DEFAULT_RUNTIME_PREFERENCE.mode,
                source: null,
                executable: null,
                updateCommand: null,
                externalUpdate: undefined,
              }
            : undefined,
        });
      }
      if (!was && nowDisabled) newlyDisabled.push(provider);
      else if (!nowDisabled && (was || changed)) newlyEnabled.push(provider);
    }
    this.#disabled.clear();
    for (const id of next) this.#disabled.add(id);
    for (const provider of newlyDisabled) {
      this.#changing.delete(provider);
      this.#lifecycle(provider).clearPending();
      const snapshot = this.snapshot(provider);
      if (snapshot?.pendingSwitch || snapshot?.configuredMcp) {
        this.#update(provider, { pendingSwitch: undefined, ...this.#configuredMcp(provider) });
      }
      this.#operations.get(provider)?.abort.abort("cancelled");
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
        if (
          this.#lifecycle(provider).occupied ||
          this.#activeTurns(provider) ||
          this.#hasBindings(provider) ||
          (options.canCloseAdapter && !options.canCloseAdapter(provider))
        )
          return;
        const adapter = this.#adapters.get(provider);
        if (!adapter) return;
        try {
          await adapter.close();
          this.#leases.get(provider)?.();
          this.#leases.delete(provider);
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
    const results = await Promise.allSettled(adapters.map((a) => a.ruleFiles({ cwd, home })));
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

  #bindUpdate(adapter: HarnessAdapter, runtime: NonNullable<ProviderSnapshot["runtime"]>, version: string | null) {
    const { source, executable } = runtime;
    const spec = adapter.runtime;
    const next: typeof runtime = { ...runtime, externalUpdate: undefined, updateCommand: null };
    if (!spec || !version || !executable || (source !== "system" && source !== "custom")) return next;
    try {
      const entry = inspectExternal(spec, executable, source, version);
      const accepted = this.#lifecycle(adapter.provider).accepted;
      if (
        accepted &&
        (accepted.version !== version || (accepted.fileIdentity && entry?.fileIdentity !== accepted.fileIdentity))
      )
        return next;
      next.updateCommand = entry?.plan.manualCommand ?? null;
      if (entry?.plan.run) {
        next.externalUpdate = {
          mode: entry.plan.checkLatest || spec.distribution ? "direct" : "checkAndUpdate",
          targetId: entry.identity,
        };
      }
    } catch (error) {
      this.#log("CLI update detection failed: " + executable, error);
    }
    return next;
  }

  #markIdentity(provider: ProviderId, reason: "account" | "source") {
    const life = this.#lifecycle(provider);
    life.invalidateIdentity(reason, this.#now(), () => {
      this.skills.invalidate(provider);
      this.#bumpUpdateEpoch(provider);
      this.#autoChecked.delete(provider);
      const runtime = this.snapshot(provider)?.runtime;
      this.#update(provider, {
        ...this.#emptyCatalog(provider),
        pendingSwitch: { reason },
        runtime: runtime && { ...runtime, externalUpdate: undefined, updateCommand: null },
        update: null,
      });
      this.#onIdentityChange?.(provider);
    });
  }

  /** Drain before acquiring the gate: an idle close can itself be behind a queued turn. */
  async #beginSwitch(provider: ProviderId, current: () => boolean): Promise<boolean> {
    const life = this.#lifecycle(provider);
    const busy = () => life.occupied || this.#activeTurns(provider) > 0;
    // Register the retry before yielding, even on the fast busy path. A turn can finish in that gap.
    life.defer();
    if (busy() || !current()) return false;
    await this.#beforeCliSwitch?.(provider);
    if (!current() || busy() || this.#hasBindings(provider)) return false;
    life.clearPending();
    life.beginVerification();
    return true;
  }

  #postpone(before: ProviderSnapshot, candidate: RuntimeObservation | undefined, result?: DetectionResult) {
    const { provider } = before;
    const life = this.#lifecycle(provider);
    life.defer();
    const unavailable =
      result &&
      (result.state === "not_logged_in" || result.state === "not_installed" || result.state === "version_too_old");
    const version = candidate?.version ?? (result && statusVersion(result));
    const pendingSwitch = unavailable
      ? undefined
      : life.blocked
        ? { reason: life.blocked }
        : version
          ? { reason: "version" as const, detectedVersion: version }
          : undefined;
    const old = this.snapshot(provider)!;
    const runtime = old.runtime && { ...old.runtime, externalUpdate: undefined, updateCommand: null };
    const keepUpdate =
      !life.blocked && !!version && before.update?.hasUpdate && isNewerVersion(version, before.update.latestVersion);
    this.#bumpUpdateEpoch(provider);
    this.#autoChecked.delete(provider);
    this.#update(provider, {
      runtime,
      pendingSwitch,
      update: keepUpdate ? before.update : null,
      status: unavailable ? publicStatus(result) : before.status,
      ...(unavailable || life.blocked ? this.#emptyCatalog(provider) : {}),
    });
  }

  /** The resolver observes an installation, the adapter verifies the account. Neither observation
   * may replace a live binding until all previous users have left. Only this refresh owns the gate. */
  async #detectBinding(
    adapter: HarnessAdapter,
    before: ProviderSnapshot,
    options: RefreshOptions,
    current: () => boolean,
    detached = false,
  ): Promise<
    | {
        result: DetectionResult;
        runtime: ProviderSnapshot["runtime"];
        rebound: boolean;
        installChangedDuringProbe?: boolean;
        replacement?: RuntimeObservation;
      }
    | undefined
  > {
    const provider = adapter.provider;
    const life = this.#lifecycle(provider);
    let runtime = before.runtime;
    let observation: RuntimeObservation | undefined;
    let launch: RuntimeLaunchSpec | null | undefined;
    let releaseCandidate: (() => void) | undefined;
    let rebound = detached;
    let deferred = false;
    let accountKey: string | null = null;
    const wasReady = before.status.state === "ready";
    let repeatAccountProbe = false;
    let replaced = false;
    let replacement: RuntimeObservation | undefined;
    // Adapter callbacks may return a status even if they refused to commit.
    // Latch a mismatch so even a rapid rollback cannot resurrect this probe.
    const isCurrentInstallation = () => {
      if (!current()) return false;
      if (observation && !this.#resolver!.isCurrent(observation)) replaced = true;
      return !replaced;
    };
    const checkInstallation = () => {
      if (!isCurrentInstallation()) {
        throw new StructuredHostError("provider_install_changed", "CLI changed during verification");
      }
    };
    const postpone = (result?: DetectionResult) => {
      deferred = true;
      if (current()) this.#postpone(before, observation, result);
    };
    // Absence has no inode to validate. A package manager may restore the entry
    // while we drain sessions or close the old process. Reuse the fresh probe
    // on the single retry instead of running the CLI a second time.
    const confirmMissing = async () => {
      const pref = this.#preferences[provider] ?? DEFAULT_RUNTIME_PREFERENCE;
      const latest = await this.#resolver!.observe(provider, pref);
      if (latest.launch) {
        replacement = latest;
        throw new StructuredHostError("provider_install_changed", "CLI restored during verification");
      }
    };
    const switchBinding = async (observed?: DetectionResult) => {
      if (rebound) return true;
      if (!options.allowWhileUpdating) {
        const drained = await this.#beginSwitch(provider, current);
        if (current() && wasReady && observation?.launch === null) await confirmMissing();
        checkInstallation();
        if (!drained) {
          postpone(observed);
          return false;
        }
        rebound = true;
        await adapter.close();
        this.#leases.get(provider)?.();
        this.#leases.delete(provider);
        if (current() && wasReady && observation?.launch === null) await confirmMissing();
        checkInstallation();
      }
      rebound = true;
      return current();
    };
    try {
      if (adapter.runtime && this.#resolver && runtime) {
        const pref = this.#preferences[provider] ?? DEFAULT_RUNTIME_PREFERENCE;
        observation = options.observation ?? (await this.#resolver.observe(provider, pref));
        launch = observation.launch;
        if (!current()) return;
        checkInstallation();
        if (launch?.source === "managed") releaseCandidate = this.#resolver.lease(provider, launch);
        runtime = {
          ...runtime,
          mode: pref.mode,
          source: launch?.source ?? null,
          executable: launch?.displayPath ?? null,
          ...this.#resolver.installed(provider),
        };
        const prior = life.accepted?.launch;
        if (
          prior &&
          launch &&
          (prior.source !== launch.source || (prior.source === "custom" && prior.displayPath !== launch.displayPath))
        ) {
          this.#markIdentity(provider, "source");
        }
      }
      const changed = this.#changing.has(provider) || !!(observation && life.changed(observation));
      if (life.blocked) this.#markIdentity(provider, life.blocked);
      if (changed && !life.blocked) {
        // Retire the old target immediately. An upstream response cannot authorize a local replacement.
        this.#bumpUpdateEpoch(provider);
        if (before.runtime)
          this.#update(provider, {
            runtime: { ...before.runtime, externalUpdate: undefined, updateCommand: null },
            update: null,
          });
      }
      // A shared server (e.g. Codex) can only inspect the new account after the old server closes.
      // Missing and obsolete CLIs are classified without opening a server.
      const usable =
        launch &&
        observation?.version &&
        adapter.runtime &&
        compareVersions(observation.version, adapter.runtime.minimumVersion) >= 0;
      if ((changed || life.blocked) && !adapter.independentAccountProbe && (usable || !observation)) {
        if (!(await switchBinding())) return;
      }
      if (!current()) return;
      const detect = async () => {
        checkInstallation();
        const result = await adapter.detect({
          launch,
          isCurrentInstallation,
          probedVersion: observation?.version ?? undefined,
          beforeCommit: async (observed, key) => {
            if (!isCurrentInstallation()) return false;
            accountKey = key;
            if (
              life.accountChanged(key, observed.state === "ready" ? observed.account?.label : null) ||
              (wasReady && observed.state === "not_logged_in")
            ) {
              this.#markIdentity(provider, "account");
            }
            if (observed.state === "error" && !rebound) return false;
            if (!rebound && (changed || life.blocked || (wasReady && observed.state !== "ready"))) {
              if (!(await switchBinding(observed))) return false;
              if (observed.state === "ready" && !adapter.independentAccountProbe) {
                // A changed account was observed on the server we just closed. Verify its replacement too.
                repeatAccountProbe = true;
                return false;
              }
            }
            return isCurrentInstallation();
          },
        });
        checkInstallation();
        return result;
      };
      let result = await detect();
      if (repeatAccountProbe && current()) result = await detect();
      if (deferred || !current()) return;
      if (result.state !== "error") {
        life.accept(
          observation,
          accountKey,
          result.state === "ready",
          result.state === "ready" ? result.account?.label : null,
        );
      }
      if (result.state !== "error" || rebound || !life.accepted) {
        this.#leases.get(provider)?.();
        this.#leases.delete(provider);
        if (releaseCandidate) this.#leases.set(provider, releaseCandidate);
        releaseCandidate = undefined;
      }
      return { result, runtime, rebound };
    } catch (error) {
      if (!current()) return;
      return {
        result: { state: "error", at: this.#now(), message: message(error) },
        runtime,
        rebound,
        replacement,
        installChangedDuringProbe:
          replaced || (error instanceof StructuredHostError && error.reason === "provider_install_changed"),
      };
    } finally {
      releaseCandidate?.();
    }
  }

  /**
   * Re-detects, then rediscovers models/commands and re-reads quota concurrently.
   * Discovery and quota push independently as soon as each settles so a slow quota call never delays models.
   * Concurrent calls share one run.
   */
  refresh(provider: ProviderId, options: RefreshOptions = {}): Promise<ProviderSnapshot> {
    return this.#refresh(provider, options, false);
  }

  /** A failed manual observation must not be reported as a successful check of the retained version. */
  async recheck(provider: ProviderId): Promise<ProviderSnapshot> {
    const snapshot = await this.refresh(provider, { reloadPath: true });
    const error = this.#probeFailures.get(provider);
    if (error) throw new Error(error);
    return snapshot;
  }

  #refresh(provider: ProviderId, options: RefreshOptions, silent: boolean): Promise<ProviderSnapshot> {
    const running = this.#inFlight.get(provider);
    if (this.#stopped && this.#snapshots.has(provider)) return Promise.resolve(this.#snapshots.get(provider)!);
    if (running) {
      if (!options.startup) this.#leaveProbeQueue(provider);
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
    if (options.startup && adapter.staggerBackgroundProbes) this.#startupDetecting.add(provider);
    const life = this.#lifecycle(provider);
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

    let recoveryOutcome: "reset" | "failed" = "reset";
    const run = (async () => {
      let ownsProbeSlot = false;
      try {
        const before = this.#snapshots.get(provider)!;
        const prevVersion = statusVersion(before.status);
        const prevExecutable = before.executable ?? statusExecutable(before.status, adapter);
        // Keep usable bindings visible while a passive observation is in progress.
        const keepReady =
          before.status.state === "ready" && (!!adapter.runtime || !!life.blocked) && !options.allowWhileUpdating;
        if (!silent && !keepReady) {
          this.#update(provider, {
            status: { state: "checking" },
            ...(before.runtime
              ? { runtime: { ...before.runtime, updateCommand: null, externalUpdate: undefined } }
              : {}),
            discoveryError: null,
            ...(before.models?.length === 0 ? { models: null } : {}),
          });
        }
        let detected = await this.#detectBinding(adapter, before, options, stillCurrent);
        if (detected?.installChangedDuringProbe && stillCurrent()) {
          // Retry observation once, never the installation. If already detached,
          // keep the admission gate held and do not drain the session chains again.
          if (!detected.rebound) life.endVerification();
          detected = await this.#detectBinding(
            adapter,
            before,
            { ...options, observation: detected.replacement },
            stillCurrent,
            detected.rebound,
          );
        }
        if (!stillCurrent()) return this.#snapshots.get(provider)!;
        this.#changing.delete(provider);
        const lastFailure = this.#probeFailures.get(provider);
        this.#probeFailures.delete(provider);
        if (!detected) return this.#snapshots.get(provider)!;
        const { result, rebound } = detected;
        let { runtime } = detected;
        const status = publicStatus(result);
        const executable = runtime ? runtime.executable : statusExecutable(status, adapter);
        if (
          result.state === "error" &&
          keepReady &&
          !rebound &&
          !life.blocked &&
          (detected.installChangedDuringProbe ||
            result.transient ||
            isTransientDetectionFailure(result.message, /timed out|timeout/i.test(result.message)))
        ) {
          this.#probeFailures.set(provider, result.message);
          if (result.transient) recoveryOutcome = "failed";
          const current = this.#snapshots.get(provider)!;
          const nextRuntime = current.runtime && {
            ...current.runtime,
            updateCommand: null,
            externalUpdate: undefined,
          };
          if (
            silent &&
            lastFailure === result.message &&
            current.update?.error === result.message &&
            current.update.latestVersion === null &&
            !current.update.hasUpdate &&
            !current.update.canUpdate &&
            isDeepStrictEqual(current.runtime, nextRuntime)
          ) {
            return current;
          }
          this.#log(`provider ${provider} observation failed: ${result.message}`);
          this.#bumpUpdateEpoch(provider);
          return this.#update(provider, {
            runtime: nextRuntime,
            update: {
              latestVersion: null,
              hasUpdate: false,
              canUpdate: false,
              checkedAt: this.#now(),
              error: result.message,
            },
          });
        }
        this.skills.invalidate(provider);
        // The visible symlink and CLI version can both stay the same across a Node switch.
        // Rebind locally on every detection, never as part of an async upstream response.
        if (runtime)
          runtime = this.#bindUpdate(
            adapter,
            {
              ...runtime,
              progress: this.snapshot(provider)?.runtime?.progress ?? null,
            },
            statusVersion(status),
          );
        if (result.state === "error" && result.transient) {
          recoveryOutcome = "failed";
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
        const installChanged =
          rebound || !!before.pendingSwitch || detectedVersion !== prevVersion || executable !== prevExecutable;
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
            pendingSwitch: undefined,
            runtime,
            executable,
            ...(clearUpdate ? { update: null } : keepStillPendingUpdate ? { update: before.update } : {}),
            setup: adapter.setup ?? null,
            ...this.#emptyCatalog(provider),
          });
          if (detectedVersion !== null && !life.blocked) this.#maybeAutoCheckUpdate(provider, installChanged, options);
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
        const latest = this.#snapshots.get(provider)!;
        const clearLastFailure = Boolean(lastFailure && latest.update?.error === lastFailure);
        const unchangedReadyHeader =
          silent &&
          latest.status.state === "ready" &&
          !installChanged &&
          !accountChanged &&
          !latest.pendingSwitch &&
          isDeepStrictEqual(latest.status, status) &&
          isDeepStrictEqual(latest.runtime, runtime) &&
          latest.executable === executable &&
          isDeepStrictEqual(latest.setup, adapter.setup ?? null) &&
          !clearLastFailure;
        if (!unchangedReadyHeader) {
          this.#update(provider, {
            status,
            pendingSwitch: undefined,
            runtime,
            executable,
            setup: adapter.setup ?? null,
            ...(installChanged || accountChanged ? this.#emptyCatalog(provider) : {}),
            ...(installChanged
              ? { update: keepStillPendingUpdate ? before.update : null }
              : clearLastFailure
                ? { update: null }
                : {}),
          });
        }
        life.endVerification();
        this.#maybeAutoCheckUpdate(provider, installChanged, options);

        if (this.#startupDetecting.delete(provider)) {
          ownsProbeSlot = await this.#acquireProbeSlot(provider);
        }
        if (!stillCurrent()) return this.#snapshots.get(provider)!;

        const discoverTask = adapter.discover().then(
          (value) => {
            if (!stillCurrent()) return;
            recoveryOutcome = "reset";
            const pushedDuringRefresh = (this.#commandEpochs.get(provider) ?? 0) !== commandsEpochBefore;
            this.#update(provider, {
              models: this.#enrichModels(provider, value.models),
              ...(pushedDuringRefresh ? {} : { commands: value.commands }),
              plugins: value.plugins,
              ...this.#configuredMcp(provider, value.configuredMcp),
              discoveryError: null,
            });
          },
          (error: unknown) => {
            if (!stillCurrent()) return;
            recoveryOutcome = isTransientDiscoveryError(error) ? "failed" : "reset";
            const pushedDuringRefresh = (this.#commandEpochs.get(provider) ?? 0) !== commandsEpochBefore;
            const discoveryError = message(error);
            const current = this.#snapshots.get(provider)!;
            const nextCommands = pushedDuringRefresh ? current.commands : null;
            const nextMcp = adapter.listsConfiguredMcp ? null : current.configuredMcp;
            if (
              silent &&
              current.discoveryError === discoveryError &&
              current.models === null &&
              current.plugins === null &&
              current.commands === nextCommands &&
              current.configuredMcp === nextMcp
            ) {
              return;
            }
            this.#update(provider, {
              models: null,
              ...(pushedDuringRefresh ? {} : { commands: null }),
              plugins: null,
              ...this.#configuredMcp(provider),
              discoveryError,
            });
          },
        );

        const publishQuota = (quota: Quota) => {
          if (!stillCurrent()) return;
          const currentQuota = this.#snapshots.get(provider)?.quota;
          if (
            silent &&
            quota.state === "unavailable" &&
            currentQuota?.state === "unavailable" &&
            currentQuota.message === quota.message
          ) {
            return;
          }
          this.#update(provider, { quota });
        };
        const quotaTask = adapter
          .readQuota()
          .then(
            (quota) => publishQuota(quota),
            (error: unknown) => publishQuota({ state: "unavailable", message: message(error), updatedAt: this.#now() }),
          )
          .finally(() => finishQuotaStage(this.#snapshots.get(provider)!));

        await Promise.allSettled([discoverTask, quotaTask]);
        return this.#snapshots.get(provider)!;
      } finally {
        this.#startupDetecting.delete(provider);
        if (ownsProbeSlot) this.#releaseProbeSlot();
        life.endVerification();
        finishQuotaStage(this.#snapshots.get(provider)!);
      }
    })().finally(() => {
      this.#reloadingPath.delete(provider);
      if (this.#inFlight.get(provider) === run) this.#inFlight.delete(provider);
      if (!this.#stopped && stillCurrent()) {
        if (recoveryOutcome === "failed") {
          this.#recovery.failed(provider, this.#updating.has(provider) || this.#operations.has(provider));
        } else {
          this.#recovery.reset(provider);
        }
      }
      this.#lifecycle(provider).flush();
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
    if (!adapter || !snapshot || !this.#updater || this.isUpdating(provider)) return snapshot;
    if (this.#stopped || this.#disabled.has(provider)) return snapshot;
    const probeLocal = options.probeLocal !== false;
    const baselineVersion = installedVersion(snapshot);
    // Only classified transient failures may re-run detection. Periodic version
    // checks must not bypass recovery backoff or retry permanent account errors.
    if (!baselineVersion || (this.#lifecycle(provider).blocked && !probeLocal)) return snapshot;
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

      if (params.probeLocal && adapter?.runtime && this.#resolver) {
        const life = this.#lifecycle(provider);
        this.#invalidateShellPath?.();
        const observation = await this.#resolver.observe(
          provider,
          this.#preferences[provider] ?? DEFAULT_RUNTIME_PREFERENCE,
        );
        if (
          this.#stopped ||
          this.isDisabled(provider) ||
          this.isUpdating(provider) ||
          params.updateEpoch !== this.#updateEpoch(provider)
        )
          return this.snapshot(provider);
        if (life.changed(observation) || life.pending || life.blocked) {
          // A concurrent full detection owns its result. Never apply an older observation on top.
          const refreshed = await this.#refresh(provider, { observation, skipAutoUpdateCheck: true }, true);
          if (this.#stopped || this.isDisabled(provider) || this.isUpdating(provider) || life.blocked)
            return this.snapshot(provider);
          checkedVersion = installedVersion(refreshed);
          checkedExec = observation.launch?.displayPath ?? null;
          if (!checkedVersion || checkedVersion !== observation.version) return refreshed;
          effectiveUpdateEpoch = this.#updateEpoch(provider);
        } else {
          const local = this.snapshot(provider);
          if (local?.runtime && local.status.state !== "checking") {
            const runtime = this.#bindUpdate(adapter, local.runtime, observation.version);
            if (!isDeepStrictEqual(runtime, local.runtime)) this.#update(provider, { runtime });
          }
        }
      } else if (params.probeLocal && adapter?.probeVersion) {
        const probe = await adapter.probeVersion();
        if (
          this.#stopped ||
          this.#disabled.has(provider) ||
          this.#updating.has(provider) ||
          this.#updateEpoch(provider) !== params.updateEpoch
        ) {
          return this.#snapshots.get(provider);
        }
        const local = this.snapshot(provider);
        if (local?.runtime && local.status.state !== "checking") {
          const runtime = this.#bindUpdate(
            adapter,
            local.runtime,
            probe.state === "ok" && probe.executable === local.runtime.executable ? probe.version : null,
          );
          if (
            runtime.updateCommand !== local.runtime.updateCommand ||
            !isDeepStrictEqual(runtime.externalUpdate, local.runtime.externalUpdate)
          )
            this.#update(provider, { runtime });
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
        update = await this.#updater!.check(
          provider,
          checkedVersion,
          checkedExec,
          this.snapshot(provider)?.runtime?.source ?? null,
        );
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
      const currentVersion = current ? installedVersion(current) : null;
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
        return this.#recordUpdate(current, update);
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

  /** A failed recheck reports the error without hiding a known, still-applicable external update. */
  #recordUpdate(snapshot: ProviderSnapshot, update: ProviderUpdateInfo) {
    const confirmed = snapshot.update;
    if (
      update.error &&
      snapshot.runtime?.externalUpdate &&
      confirmed?.hasUpdate &&
      !confirmed.error &&
      isNewerVersion(installedVersion(snapshot), confirmed.latestVersion)
    ) {
      return this.#update(snapshot.provider, { update: { ...confirmed, recheckError: update.error } });
    }
    return this.#update(snapshot.provider, { update });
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
        if (this.#stopped || this.#disabled.has(id) || this.#updating.has(id) || !this.#updater) return;
        if (this.#lifecycle(id).blocked || this.#probeFailures.has(id)) return;
        const updateEpoch = this.#updateEpoch(id);
        const baselineVersion = installedVersion(refreshed);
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

  disconnectSetup(owner: string) {
    for (const op of this.#operations.values()) if (op.owner === owner) op.abort.abort("cancelled");
  }

  async updateProvider(
    provider: string,
    guard: ProviderUpdateGuard,
    action: RuntimeAction | "login" | "cancel" = "install",
    owner = "",
    requestId = "",
  ): Promise<RpcResult<"providers.installRuntime">> {
    const adapter = this.adapter(provider);
    if (!adapter) throw new Error("Unknown provider");
    const before = this.snapshot(provider)!;
    const previousVersion = statusVersion(before.status);
    const result = (outcome: RpcResult<"providers.installRuntime">["outcome"]) => {
      const snapshot = this.snapshot(provider)!;
      return { snapshot, previousVersion, currentVersion: statusVersion(snapshot.status), outcome };
    };
    const running = this.#operations.get(provider);
    if (action === "cancel") {
      if (!running || owner !== running.owner || requestId !== running.requestId) return result("failed");
      const phase = before.runtime?.progress?.phase;
      if (phase === "switch" || phase === "refresh") return result("failed");
      running.abort.abort("cancelled");
      return running.pending;
    }
    if (this.#disabled.has(provider)) throw this.disabledHostError(provider);
    if (this.isUpdating(provider) || running) throw this.updatingHostError(provider);
    const runtime = before.runtime;
    if (action === "update" && guard.targetId !== runtime?.externalUpdate?.targetId)
      throw new StructuredHostError("provider_install_changed", "CLI installation changed");
    const external: ExternalTarget | undefined =
      action === "update" &&
      runtime?.externalUpdate &&
      runtime.executable &&
      (runtime.source === "system" || runtime.source === "custom")
        ? { source: runtime.source, executable: runtime.executable, identity: runtime.externalUpdate.targetId }
        : undefined;
    if (
      (action === "login" ? !adapter.login : !this.#updater) ||
      ((action === "rollback" || (action === "update" && !external)) && before.runtime?.source !== "managed")
    )
      throw new StructuredHostError("provider_update_unavailable", "CLI operation unavailable");
    const abort = new AbortController();
    const signal = abort.signal;
    const authorize = () => {
      signal.throwIfAborted();
      guard.authorize?.();
      if (this.#stopped || this.#disabled.has(provider)) throw this.disabledHostError(provider);
      if (
        external &&
        (this.#changing.has(provider) ||
          this.snapshot(provider)?.runtime?.externalUpdate?.targetId !== external.identity)
      )
        throw new StructuredHostError("provider_install_changed", "CLI installation changed");
      const count = guard.activeTurns();
      const name = this.providerName(provider);
      if (count)
        throw new StructuredHostError(
          "provider_update_active_sessions",
          "当前有 " + count + " 个使用 " + name + " 的会话正在运行，请先停止后再更新",
          { name, count },
        );
      this.assertRuntimeIdle(provider);
    };
    authorize();
    const progress = (value: RuntimeProgress | null) => {
      const current = this.snapshot(provider)?.runtime;
      if (current) this.#update(provider, { runtime: { ...current, progress: value } });
    };
    let locked = false;
    let rechecked = false;
    const drain = async () => {
      authorize();
      if (this.isUpdating(provider)) throw this.updatingHostError(provider);
      locked = true;
      this.#updating.add(provider);
      this.#bumpEpoch(provider);
      this.#bumpUpdateEpoch(provider);
      this.#supersedeQuotaInFlight(provider);
      await this.#inFlight.get(provider);
      authorize();
      await guard.closeIdleSessions();
      authorize();
      this.assertRuntimeIdle(provider, true);
      await adapter.close();
      this.#leases.get(provider)?.();
      this.#leases.delete(provider);
      authorize();
    };
    this.#recovery.pause(provider);
    const timer = setTimeout(() => abort.abort("timeout"), this.#setupTimeoutMs);
    const pending = Promise.resolve().then(async () => {
      try {
        // Refuse protected local services before staging a download. The transaction rechecks
        // after staging because turns and native operations may start while it is in progress.
        if (this.#hasBindings(provider)) {
          authorize();
          await guard.closeIdleSessions();
          authorize();
          this.assertRuntimeIdle(provider, true);
        }
        if (action === "login") {
          await drain();
          const executable = before.executable;
          if (!executable || before.status.state !== "not_logged_in") return result("failed");
          progress({ phase: "login" });
          await adapter.login!({ executable, signal, authorize });
          authorize();
        } else {
          if (external) this.#invalidateShellPath?.();
          await this.#updater!.runUpdate(provider, {
            external,
            action,
            signal,
            currentVersion: previousVersion,
            progress,
            authorize,
            drain,
            activate: () => this.#activate?.(provider),
          });
        }
        clearTimeout(timer);
        progress({ phase: "refresh" });
        const after = await this.refresh(provider, {
          allowWhileUpdating: true,
          reloadPath: true,
          skipAutoUpdateCheck: true,
        });
        rechecked = true;
        if (action === "login")
          return result(
            after.status.state === "ready" && after.executable === before.executable ? "success" : "failed",
          );
        if (after.status.state !== "ready" && after.status.state !== "not_logged_in") return result("failed");
        const version = statusVersion(after.status);
        if (
          external &&
          (after.runtime?.source !== external.source ||
            after.executable !== external.executable ||
            !previousVersion ||
            !version ||
            (compareSemver(version, previousVersion) ?? -1) < 0)
        )
          return result("failed");
        const update = await this.#updater!.check(
          provider,
          version,
          after.executable ?? null,
          after.runtime?.source ?? null,
        );
        const confirmed = before.update;
        const stillPending =
          external && confirmed?.hasUpdate && !confirmed.error && isNewerVersion(version, confirmed.latestVersion);
        if (!this.isDisabled(provider) && !this.#stopped) this.#recordUpdate(after, update);
        if (external && version === previousVersion && (stillPending || update.hasUpdate)) return result("failed");
        return result("success");
      } catch (error) {
        if (signal.aborted) return result(signal.reason === "timeout" ? "timeout" : "cancelled");
        if (action === "login" && !(error instanceof StructuredHostError)) return result("failed");
        throw error;
      } finally {
        clearTimeout(timer);
        this.#operations.delete(provider);
        if (locked) this.#updating.delete(provider);
        this.#recovery.resume(provider);
        this.#lifecycle(provider).flush();
        progress(null);
        if (
          locked &&
          !this.#stopped &&
          !this.isDisabled(provider) &&
          (!rechecked ||
            this.#changing.has(provider) ||
            this.snapshot(provider)?.status.state === "checking" ||
            signal.aborted)
        )
          void this.refresh(provider);
      }
    });
    this.#operations.set(provider, { owner, requestId, abort, pending });
    return pending;
  }

  async refreshAfterReset() {
    // Do not join a poll started before the redemption.
    const pending = this.#refreshQuotaReady.get("codex") ?? this.#quotaInFlight.get("codex")?.promise;
    if (pending) await pending;
    const snapshot = await this.refreshQuota("codex");
    return snapshot?.status.state === "ready" && !this.isUpdating("codex") && snapshot.quota?.state === "ok";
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
    if (refreshQuotaPending) {
      if (options.reconnectIfNotReady) this.#leaveProbeQueue(provider);
      return refreshQuotaPending;
    }

    const current = this.#snapshots.get(provider);
    if (current?.status.state !== "ready" || this.#lifecycle(provider).blocked) {
      if (!options.reconnectIfNotReady) return Promise.resolve(current);
      void this.refresh(provider, { reloadPath: true });
      return this.#refreshQuotaReady.get(provider) ?? Promise.resolve(this.#snapshots.get(provider));
    }
    if (options.reconnectIfNotReady && current.discoveryError !== null) {
      if (this.#inFlight.has(provider)) {
        this.#recovery.restartInFlight(provider);
      } else {
        void this.refresh(provider, { reloadPath: true });
        return this.#refreshQuotaReady.get(provider) ?? Promise.resolve(this.#snapshots.get(provider));
      }
    }

    const epoch = this.#epoch(provider);
    const running = this.#quotaInFlight.get(provider);
    if (running && running.epoch === epoch) {
      if (options.reconnectIfNotReady) this.#leaveProbeQueue(provider);
      return running.promise;
    }

    let resolveEntry!: (snapshot: ProviderSnapshot | undefined) => void;
    const promise = new Promise<ProviderSnapshot | undefined>((resolve) => {
      resolveEntry = resolve;
    });
    const entry: InFlightQuotaRead = { epoch, promise, resolve: resolveEntry };
    this.#quotaInFlight.set(provider, entry);

    void (async () => {
      let quota: Quota;
      const ownsProbeSlot =
        adapter.staggerBackgroundProbes && !options.reconnectIfNotReady && (await this.#acquireProbeSlot(provider));
      try {
        // A disable, stop or full refresh may have detached the poll while it was queued.
        if (this.#quotaInFlight.get(provider) !== entry) return;
        // Maintenance is superseded by a full refresh. A stalled quota read must not own the runtime.
        quota = await adapter.readQuota();
      } catch (error) {
        quota = { state: "unavailable", message: message(error), updatedAt: this.#now() };
      } finally {
        if (ownsProbeSlot) this.#releaseProbeSlot();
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
    if (
      this.snapshot(provider)?.status.state !== "ready" ||
      this.#lifecycle(provider).blocked ||
      this.#lifecycle(provider).verification ||
      this.isDisabled(provider) ||
      this.isUpdating(provider)
    ) {
      return undefined;
    }
    return this.#update(provider, { quota });
  }

  #setCommands(provider: ProviderId, commands: NativeCommand[]): ProviderSnapshot | undefined {
    const current = this.#snapshots.get(provider);
    if (
      !current ||
      current.status.state !== "ready" ||
      this.#lifecycle(provider).blocked ||
      this.#lifecycle(provider).verification ||
      this.isDisabled(provider) ||
      this.isUpdating(provider)
    ) {
      return undefined;
    }
    this.#commandEpochs.set(provider, (this.#commandEpochs.get(provider) ?? 0) + 1);
    if (sameCommands(current.commands, commands)) return current;
    return this.#update(provider, { commands: commands.map((c) => ({ ...c })) });
  }

  #update(provider: ProviderId, patch: Partial<ProviderSnapshot>): ProviderSnapshot {
    const previous = this.#snapshots.get(provider)!;
    const next = { ...previous, ...patch, updatedAt: this.#now() };
    // A delayed release check cannot grant update capability to a different installation.
    if (next.update && next.runtime?.source && next.runtime.source !== "managed")
      next.update = { ...next.update, canUpdate: !!next.runtime.externalUpdate };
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
