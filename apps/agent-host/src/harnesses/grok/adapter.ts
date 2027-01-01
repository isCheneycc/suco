// Grok Build harness adapter over per-session `grok --no-auto-update agent --no-leader stdio` processes.
import { randomBytes } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  automaticTitleModel,
  type MessageSkillMention,
  type ModelInfo,
  type NativeCommand,
  type PermissionMode,
  type Quota,
  type RuleFile,
} from "@suco/protocol";
import { StructuredHostError } from "../../errors.ts";
import type { Log } from "../../log.ts";
import type { ProcessSupervisor } from "../../processes/supervisor.ts";
import type { RuntimeLaunchSpec } from "../../runtimes/contract.ts";
import { type InputPart, toNativeCommand } from "../../skills/contract.ts";
import { resolveMentionsWithDiscovery } from "../../skills/resolver.ts";
import { contains } from "../../workspaces/checkoutIdentity.ts";
import { parseAcpAvailableCommands } from "../acp/commands.ts";
import { type AcpJsonRpcClient, type AcpNotification, AcpRpcError, type AcpTransport } from "../acp/jsonRpcClient.ts";
import {
  type CliDetectionOptions,
  type CliVersionProbe,
  type CompleteOptions,
  type HarnessAdapter,
  type HarnessCapabilities,
  LaunchPermissionChanged,
  lowestEffort,
  NonRetryableCompletionError,
  type OpenSessionInput,
  type ProviderDiscovery,
  type ProviderSkillSupport,
  type ProviderWorkspaceTrustSupport,
  ResumeUnavailable,
  type RuleFileInput,
  type SessionRuntime,
  type WorkspaceTrustGrantOptions,
  WorkspaceTrustVerificationError,
} from "../contract.ts";
import { DiscoveryError, discoveryCheckError, type DetectionResult } from "../detection.ts";
import { createCliLogin } from "../login.ts";
import { grokRuntime } from "../runtimeSpecs.ts";
import { resolveCanonicalDirectory } from "../workspaceTrustPath.ts";
import { detectGrok, discoverGrokModels, grokEnv, grokQuota, probeGrokVersion } from "./cli.ts";
import { completeGrok } from "./complete.ts";
import { connectGrok, type GrokProcessOptions } from "./connection.ts";
import { isGrokResumeUnavailableError, sanitizeGrokError, sanitizeGrokLog } from "./mapping.ts";
import { GROK_PERMISSION_POLICIES } from "./permissions.ts";
import { GROK_ACP_ERROR_CODES, type GrokMcpServerHttp, type GrokSessionOpenResult } from "./protocol.ts";
import { GrokSession, type GrokSessionHost } from "./session.ts";
import {
  GrokInputCompiler,
  GrokSkillDiscovery,
  grokRuleFilesFromInspect,
  parseGrokInspectJson,
  type GrokInspectResult,
  type GrokSkillHandle,
} from "./skills.ts";
import { grantGrokFolderTrust } from "./trust.ts";

const GROK_PERMISSION_MODES = Object.keys(GROK_PERMISSION_POLICIES) as PermissionMode[];
const GROK_NATIVE_MODES = Object.fromEntries(
  GROK_PERMISSION_MODES.map((mode) => {
    const policy = GROK_PERMISSION_POLICIES[mode];
    return [mode, policy.acp === "ask" ? `${policy.acp} + read-only` : policy.permission];
  }),
) as Record<PermissionMode, string>;

function assertOpenGrant(permissionMode: PermissionMode, currentPermissionMode?: () => PermissionMode | null): void {
  if (!currentPermissionMode) return;
  const liveGrant = currentPermissionMode();
  if (liveGrant === null) {
    throw new Error("Grok session permission grant was revoked");
  }
  if (liveGrant !== permissionMode) {
    throw new LaunchPermissionChanged();
  }
}

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

const NON_TRANSIENT_GROK_DISCOVERY_CODES = new Set<number>([
  GROK_ACP_ERROR_CODES.AUTH_REQUIRED,
  GROK_ACP_ERROR_CODES.RATE_LIMITED,
  GROK_ACP_ERROR_CODES.INVALID_REQUEST,
  GROK_ACP_ERROR_CODES.METHOD_NOT_FOUND,
  GROK_ACP_ERROR_CODES.INVALID_PARAMS,
]);
const NON_TRANSIENT_GROK_RPC_MESSAGE = /\b(?:unauthenticated|auth(?:entication)?\s+required|rate\s*limit(?:ed)?)\b/i;

function classifyGrokDiscoveryError(error: unknown): DiscoveryError {
  if (error instanceof DiscoveryError) return error;
  const msg = errorMessage(error);
  if (
    error instanceof AcpRpcError &&
    (NON_TRANSIENT_GROK_DISCOVERY_CODES.has(error.code) || NON_TRANSIENT_GROK_RPC_MESSAGE.test(error.rpcMessage))
  ) {
    return new DiscoveryError(msg, { transient: false, cause: error });
  }
  return discoveryCheckError(msg, msg, /\b_x\.ai\/models\/list timed out\b/i.test(msg), error);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

const INSPECT_CACHE_TTL_MS = 5_000;
const INSPECT_MAX_OUTPUT_BYTES = 2 * 1024 * 1024;
const INSPECT_TIMEOUT_MS = 15_000;

async function isExistingDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

async function fallbackGrokUserRuleFiles(home: string): Promise<RuleFile[]> {
  for (const name of ["AGENTS.md", "Agents.md"]) {
    const candidate = join(home, ".grok", name);
    try {
      const info = await stat(candidate);
      if (info.isFile()) {
        const canonical = await realpath(candidate).catch(() => candidate);
        return [{ path: canonical, scope: "user", providers: ["grok"] }];
      }
    } catch {
      // absent
    }
  }
  return [];
}

interface InspectCacheSlot {
  home: string;
  cached?: { value: GrokInspectResult; expires: number };
  pending?: { fresh: boolean; promise: Promise<GrokInspectResult> };
}

export interface GrokAdapterOptions {
  processes: ProcessSupervisor;
  log: Log;
  path: () => Promise<string>;
  clientVersion: string;
  now?: () => number;
  /** Override user home directory for isolated tests (affects `inspect`, `ruleFiles`, and `workspaceTrust`). */
  home?: string;
  /** Optional injectable `grok inspect --json` stub for tests. */
  inspect?: (cwd: string, options: { env: NodeJS.ProcessEnv; signal?: AbortSignal }) => Promise<GrokInspectResult>;
  /** Optional injectable ACP transport factory for unit/integration tests. */
  transportFactory?: (options: { cwd: string; permissionMode: PermissionMode | null }) => AcpTransport;
  /** Optional executable override for tests that bypass `detect()`. */
  executableOverride?: string;
}

export class GrokAdapter implements HarnessAdapter, GrokSessionHost {
  readonly runtime;
  readonly independentAccountProbe = true;
  readonly staggerBackgroundProbes = true;
  readonly supportsSideFork = false;
  readonly login;
  readonly provider = "grok" as const;
  readonly displayName = "Grok Build";
  readonly setup = {
    install: "curl -fsSL https://x.ai/cli/unified/install.sh | bash",
    login: "grok login --oauth",
    upgrade: "grok update",
  } as const;
  readonly capabilities: HarnessCapabilities = {
    steer: false,
    permissionModes: GROK_PERMISSION_MODES,
    permissionActivation: "next_turn",
    writableScope: "provider_policy",
    contextBreakdown: false,
    promptSuggestions: false,
    ultracode: false,
    directGoalClear: false,
    accent: "foreground",
    mcpStatus: false,
    nativeModes: GROK_NATIVE_MODES,
    nativeModeDescriptors: {
      full: { mode: GROK_PERMISSION_POLICIES.full.permission, noteCode: "session_auto_approve" },
    },
  };

  readonly skillDiscovery: GrokSkillDiscovery;
  readonly skills: ProviderSkillSupport;
  readonly workspaceTrust: ProviderWorkspaceTrustSupport;
  readonly inputCompiler = new GrokInputCompiler();

  readonly #options: GrokAdapterOptions;
  readonly #now: () => number;
  readonly #sessions = new Set<GrokSession>();
  readonly #sessionsByNativeId = new Map<string, GrokSession>();
  readonly #closing = new Map<string, Promise<void>>();
  readonly #opening = new Set<Promise<void>>();
  readonly #openingResumes = new Set<string>();
  readonly #commands = new Map<AbortController, Promise<unknown>>();
  readonly #commandListeners = new Set<(commands: NativeCommand[]) => void>();
  readonly #inspectCache = new Map<string, InspectCacheSlot>();
  readonly #failedTitleStops = new Set<AcpTransport>();
  readonly #failedDiscoveryStops = new Set<AcpJsonRpcClient>();
  #executable: string | null;
  #launch: RuntimeLaunchSpec | null | undefined;
  #ready: boolean;
  #models: ModelInfo[] | null = null;
  #initCommands: NativeCommand[] | null = null;
  #catalogEpoch = 0;
  #detectSeq = 0;
  #closeGeneration = 0;

  constructor(options: GrokAdapterOptions) {
    this.#options = options;
    this.#now = options.now ?? Date.now;
    this.runtime = grokRuntime(options.processes, options.path);
    this.login = createCliLogin(options.processes, {
      args: ["--no-auto-update", "login", "--oauth"],
      shellPath: options.path,
      environment: grokEnv,
    });
    this.#executable = options.executableOverride ?? null;
    this.#ready = Boolean(options.executableOverride);
    this.skillDiscovery = new GrokSkillDiscovery({
      home: options.home,
      runInspect: (cwd, opts) => this.#inspect(cwd, opts),
      readSessionCommands: (cwd, nativeThreadId) => {
        const session = this.#sessionsByNativeId.get(nativeThreadId);
        if (!session || session.cwd !== cwd) return null;
        return { commands: session.commands, confirmed: session.hasSessionCommands };
      },
      readInitCommands: () => this.#initCommands,
    });
    this.skills = { supported: true, discovery: this.skillDiscovery };
    this.workspaceTrust = {
      supported: true,
      check: (cwd, opts) => this.#checkWorkspaceTrust(cwd, opts),
      grant: (cwd, opts) => this.#grantWorkspaceTrust(cwd, opts),
    };
  }

  #resolveHome(override?: string): string {
    return override ?? this.#launch?.env?.HOME ?? this.#options.home ?? homedir();
  }

  #invalidateInspectCache(home?: string): void {
    if (home === undefined) {
      this.#inspectCache.clear();
      return;
    }
    for (const [key, slot] of this.#inspectCache) {
      if (slot.home === home) this.#inspectCache.delete(key);
    }
  }

  async #inspect(cwd: string | null, options: { fresh?: boolean; home?: string } = {}): Promise<GrokInspectResult> {
    const inspectCwd = cwd === null ? "/" : await realpath(cwd).catch(() => cwd);
    const home = this.#resolveHome(options.home);
    const fresh = Boolean(options.fresh);
    const key = JSON.stringify([inspectCwd, home]);
    const now = this.#now();
    const slot: InspectCacheSlot = this.#inspectCache.get(key) ?? { home };
    if (slot.pending && (!fresh || slot.pending.fresh)) return slot.pending.promise;
    if (!fresh && slot.cached && slot.cached.expires > now) return slot.cached.value;
    for (const [k, v] of this.#inspectCache) {
      if (!v.pending && (!v.cached || v.cached.expires <= now)) this.#inspectCache.delete(k);
    }
    const generation = this.#closeGeneration;
    const promise = this.#runInspect(inspectCwd, home);
    delete slot.cached;
    slot.pending = { fresh, promise };
    this.#inspectCache.set(key, slot);
    try {
      const value = await promise;
      if (slot.pending?.promise === promise && generation === this.#closeGeneration) {
        slot.cached = { value, expires: this.#now() + INSPECT_CACHE_TTL_MS };
      }
      return value;
    } finally {
      if (slot.pending?.promise === promise) {
        delete slot.pending;
        if (!slot.cached && this.#inspectCache.get(key) === slot) this.#inspectCache.delete(key);
      }
    }
  }

  async #runInspect(inspectCwd: string, home: string): Promise<GrokInspectResult> {
    if (this.#options.inspect) {
      const path = await this.#options.path();
      const env = { ...grokEnv(path), ...this.#launch?.env, HOME: home };
      return this.#options.inspect(inspectCwd, { env });
    }
    return this.#command(async ({ processes, executable, env }, signal) => {
      const result = await processes.run({
        command: executable,
        args: ["--no-auto-update", "inspect", "--json"],
        cwd: inspectCwd,
        env: { ...env, HOME: home },
        signal,
        label: "grok inspect",
        timeoutMs: INSPECT_TIMEOUT_MS,
        maxOutputBytes: INSPECT_MAX_OUTPUT_BYTES,
      });
      if (result.timedOut) throw new Error("grok inspect timed out");
      if (result.code !== 0) {
        const stderr = result.stderr.trim();
        throw new Error(stderr ? `grok inspect failed: ${stderr}` : `grok inspect exited with code ${result.code}`);
      }
      return parseGrokInspectJson(result.stdout);
    });
  }

  async #resolveValidatedTrustTarget(canonicalCwd: string, projectRoot: string | null): Promise<string> {
    if (!projectRoot) return canonicalCwd;
    const canonicalRoot = await resolveCanonicalDirectory(projectRoot);
    if (!contains(canonicalRoot, canonicalCwd)) {
      throw new Error("Grok inspect reported a projectRoot outside the active workspace hierarchy");
    }
    return canonicalRoot;
  }

  async #checkWorkspaceTrust(cwd: string, options?: { fresh?: boolean; home?: string }) {
    const canonicalCwd = await resolveCanonicalDirectory(cwd);
    const home = this.#resolveHome(options?.home);
    const inspected = await this.#inspect(canonicalCwd, { fresh: options?.fresh, home });
    let targetPath: string;
    try {
      targetPath = await this.#resolveValidatedTrustTarget(canonicalCwd, inspected.projectRoot);
    } catch (error) {
      this.#invalidateInspectCache(home);
      throw error;
    }
    return {
      state: inspected.projectTrusted ? ("trusted" as const) : ("untrusted" as const),
      targetPath,
      canGrant: true,
    };
  }

  async #grantWorkspaceTrust(cwd: string, options?: WorkspaceTrustGrantOptions): Promise<{ targetPath: string }> {
    const canonicalCwd = await resolveCanonicalDirectory(cwd);
    const home = this.#resolveHome(options?.home);
    const before = await this.#inspect(canonicalCwd, { fresh: true, home });
    let targetPath: string;
    try {
      targetPath = await this.#resolveValidatedTrustTarget(canonicalCwd, before.projectRoot);
    } catch (error) {
      this.#invalidateInspectCache(home);
      throw error;
    }
    const savedTargetPath = await grantGrokFolderTrust(targetPath, {
      home,
      now: this.#now,
      beforeWrite: options?.beforeWrite,
    });
    this.#invalidateInspectCache(home);
    this.skillDiscovery.notifyInvalidated();
    let after: GrokInspectResult;
    try {
      after = await this.#inspect(canonicalCwd, { fresh: true, home });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new WorkspaceTrustVerificationError(
        `Grok folder trust was saved for "${savedTargetPath}", but post-write verification failed: ${detail}`,
        savedTargetPath,
        { cause: error },
      );
    }
    if (!after.projectTrusted) {
      throw new WorkspaceTrustVerificationError(
        `Grok Build still reports "${savedTargetPath}" as untrusted after updating trusted_folders.toml`,
        savedTargetPath,
      );
    }
    return { targetPath: savedTargetPath };
  }

  async ruleFiles(input: RuleFileInput): Promise<RuleFile[]> {
    const home = input.home;
    const canInspect = Boolean((this.#ready && this.#executable) || this.#options.inspect);
    if (!canInspect) {
      return fallbackGrokUserRuleFiles(home);
    }
    try {
      const inspected = await this.#inspect(input.cwd, { home });
      return await grokRuleFilesFromInspect(inspected, input.cwd);
    } catch (error) {
      this.#options.log("grok: reading ruleFiles via inspect failed, falling back to ~/.grok/AGENTS.md", error);
      return fallbackGrokUserRuleFiles(home);
    }
  }

  onCommandsChanged(listener: (commands: NativeCommand[]) => void): () => void {
    this.#commandListeners.add(listener);
    return () => this.#commandListeners.delete(listener);
  }

  notifySessionCommandsChanged(cwd: string, nativeThreadId: string): void {
    this.skillDiscovery.notifyInvalidated({ cwd, nativeThreadId });
  }

  resolveTurnParts(
    cwd: string,
    nativeThreadId: string,
    text: string,
    mentions: readonly MessageSkillMention[] | undefined,
  ): Promise<InputPart<GrokSkillHandle>[]> {
    return resolveMentionsWithDiscovery<GrokSkillHandle>(
      this.skillDiscovery,
      { cwd, nativeThreadId, home: this.#resolveHome(), fresh: true },
      text,
      mentions,
    );
  }

  executable(): string | null {
    return this.#executable;
  }

  async probeVersion(): Promise<CliVersionProbe> {
    try {
      const path = await this.#options.path();
      const env = { ...grokEnv(path), ...this.#launch?.env };
      const configured =
        this.#launch === undefined
          ? this.#options.executableOverride
          : this.#launch === null
            ? null
            : this.#launch.source === "system"
              ? undefined
              : this.#launch.command;
      return await probeGrokVersion(this.#options.processes, env, configured);
    } catch (error) {
      return { state: "error", message: errorMessage(error) };
    }
  }

  async detect(options?: CliDetectionOptions): Promise<DetectionResult> {
    const seq = ++this.#detectSeq;
    let status: DetectionResult;
    let executable: string | null = null;
    let accountKey: string | null = null;
    try {
      const path = await this.#options.path();
      const env = { ...grokEnv(path), ...options?.launch?.env };
      // `launch: null` explicitly means the resolver found no binary.
      const configured = options?.launch === undefined ? undefined : (options.launch?.command ?? null);
      const probedVersion =
        options?.launch && typeof options.probedVersion === "string" && options.probedVersion.length > 0
          ? options.probedVersion
          : undefined;
      const detected = await detectGrok(this.#options.processes, env, configured, probedVersion, this.#now);
      status = detected.status;
      executable = detected.executable;
      accountKey = detected.status.state === "ready" ? detected.accountKey : null;
    } catch (error) {
      status = { state: "error", message: errorMessage(error), at: this.#now() };
      executable = null;
      accountKey = null;
    }
    if (seq !== this.#detectSeq) return status;

    if (options?.beforeCommit) {
      try {
        const allowed = await options.beforeCommit(status, accountKey);
        if (!allowed) return status;
      } catch (error) {
        return { state: "error", message: errorMessage(error), at: this.#now() };
      }
      if (seq !== this.#detectSeq) return status;
    }
    if (options?.isCurrentInstallation?.() === false) return status;

    this.#catalogEpoch++;
    this.#models = null;
    this.#initCommands = null;
    this.#inspectCache.clear();
    this.#launch = options?.launch;
    this.#ready = status.state === "ready";
    this.#executable = executable;
    return status;
  }

  async discover(): Promise<ProviderDiscovery> {
    if (!this.#ready) throw new Error("Grok Build is not ready (run detect first)");
    const executable = this.#executable ?? (this.#options.transportFactory ? "grok" : null);
    if (!executable) throw new Error("Grok Build is not available (run detect first)");
    let pendingCleanupError: unknown;
    for (const stale of this.#failedDiscoveryStops) {
      try {
        await stale.close();
        this.#failedDiscoveryStops.delete(stale);
      } catch (closeErr) {
        this.#options.log("grok: closing retained discovery connection failed", closeErr);
        pendingCleanupError ??= closeErr;
      }
    }
    if (this.#failedDiscoveryStops.size > 0) {
      throw new DiscoveryError("Grok discovery cleanup is pending", {
        transient: false,
        cause: pendingCleanupError,
      });
    }
    const epoch = ++this.#catalogEpoch;
    const path = await this.#options.path();
    const env = { ...grokEnv(path), ...this.#launch?.env };
    let client: AcpJsonRpcClient;
    let initCommands: NativeCommand[] | null = null;
    let connectCloseError: unknown;
    try {
      const connected = await connectGrok({
        processes: this.#options.processes,
        log: this.#options.log,
        executable,
        env,
        cwd: "/",
        permissionMode: null,
        clientVersion: this.#options.clientVersion,
        ...(this.#options.transportFactory
          ? { transportFactory: () => this.#options.transportFactory!({ cwd: "/", permissionMode: null }) }
          : {}),
        onCloseFailure: (failedClient, closeErr) => {
          this.#options.log("grok: closing discovery connection failed", closeErr);
          this.#failedDiscoveryStops.add(failedClient);
          connectCloseError = closeErr;
        },
      });
      client = connected.client;
      initCommands = parseAcpAvailableCommands(connected.handshake._meta?.availableCommands, "grok");
      if (this.#catalogEpoch === epoch) this.#initCommands = initCommands;
    } catch (error) {
      const classified = classifyGrokDiscoveryError(error);
      if (connectCloseError !== undefined && classified.transient) {
        throw new DiscoveryError(classified.message, { transient: false, cause: connectCloseError });
      }
      throw classified;
    }
    const passiveCommandsPromise = this.skillDiscovery
      .discover({ cwd: null, fresh: true })
      .then(({ skills }) => {
        const commands = skills.map(toNativeCommand);
        if (this.#catalogEpoch === epoch) {
          for (const listener of this.#commandListeners) listener(commands);
        }
        return commands;
      })
      .catch((err: unknown) => {
        if (!this.#options.transportFactory || this.#options.inspect) {
          this.#options.log("grok: global skill preview failed", err);
        }
        const fallback = initCommands ?? [];
        if (this.#catalogEpoch === epoch && fallback.length > 0) {
          for (const listener of this.#commandListeners) listener(fallback);
        }
        return fallback;
      });
    let discoveryError: DiscoveryError | undefined;
    let closeError: unknown;
    let models: ModelInfo[] = [];
    try {
      models = await discoverGrokModels(client);
    } catch (error) {
      discoveryError = classifyGrokDiscoveryError(error);
    } finally {
      try {
        await client.close();
      } catch (closeErr) {
        this.#options.log("grok: closing discovery connection failed", closeErr);
        this.#failedDiscoveryStops.add(client);
        closeError = closeErr;
      }
    }
    if (discoveryError) {
      await passiveCommandsPromise.catch(() => {});
      if (closeError !== undefined && discoveryError.transient) {
        throw new DiscoveryError(discoveryError.message, { transient: false, cause: closeError });
      }
      throw discoveryError;
    }
    if (closeError !== undefined) {
      await passiveCommandsPromise.catch(() => {});
      throw closeError;
    }
    const commands = await passiveCommandsPromise;
    if (this.#catalogEpoch === epoch) this.#models = models;
    return { models, commands, plugins: null };
  }

  async #command<T>(run: (launch: Omit<GrokProcessOptions, "cwd">, signal: AbortSignal) => Promise<T>): Promise<T> {
    const generation = this.#closeGeneration;
    const path = await this.#options.path();
    if (generation !== this.#closeGeneration || !this.#ready || !this.#executable) {
      throw new Error("Grok Build is not ready");
    }
    const controller = new AbortController();
    const task = run(
      {
        processes: this.#options.processes,
        log: this.#options.log,
        executable: this.#executable,
        env: { ...grokEnv(path), ...this.#launch?.env },
      },
      controller.signal,
    );
    this.#commands.set(controller, task);
    try {
      const value = await task;
      controller.signal.throwIfAborted();
      return value;
    } finally {
      this.#commands.delete(controller);
    }
  }

  async readQuota(): Promise<Quota> {
    try {
      return await this.#command(async ({ processes, executable, env }, signal) => {
        const result = await processes.run({
          command: executable,
          args: ["--no-auto-update", "usage", "--json"],
          cwd: "/",
          env,
          signal,
          label: "grok usage",
          timeoutMs: 20_000,
          maxOutputBytes: 32_768,
        });
        return grokQuota(result, this.#now());
      });
    } catch {
      return { state: "unavailable", message: "Could not read Grok plan usage", updatedAt: this.#now() };
    }
  }

  async complete(prompt: string, options?: CompleteOptions, authorizeNative?: () => void): Promise<string> {
    authorizeNative?.();
    const selection = options?.model
      ? options
      : automaticTitleModel([{ provider: this.provider, models: this.#models }]);
    const model = selection?.model ?? "default";
    const effort = options?.effort ?? lowestEffort(this.modelInfo(model));
    return this.#command((launch, signal) => {
      authorizeNative?.();
      if (this.#failedTitleStops.size) throw new NonRetryableCompletionError("Grok title cleanup is pending");
      return completeGrok(
        launch,
        prompt,
        { model, effort },
        signal,
        (proc) => this.#failedTitleStops.add(proc),
        authorizeNative,
      );
    });
  }

  onQuotaChanged(_listener: (quota: Quota) => void): () => void {
    return () => {};
  }

  async openSession(input: OpenSessionInput): Promise<SessionRuntime> {
    if (!Object.hasOwn(GROK_PERMISSION_POLICIES, input.permissionMode)) {
      throw new StructuredHostError(
        "permission_mode_unsupported",
        `Grok Build does not support permission mode "${input.permissionMode}"`,
      );
    }
    if (input.side?.mainNativeId) {
      throw new Error("Grok Build does not support forking a main conversation for side chats");
    }
    if (input.side && input.resume !== null) {
      throw new Error("Grok Build side chats cannot resume a persisted session");
    }
    if (!this.#ready) throw new Error("Grok Build is not ready (run detect first)");
    const executable = this.#executable ?? (this.#options.transportFactory ? "grok" : null);
    if (!executable) throw new Error("Grok Build is not available (run detect first)");

    input.authorizeNative?.();
    assertOpenGrant(input.permissionMode, input.currentPermissionMode);

    const closeGen = this.#closeGeneration;
    let releaseOpening!: () => void;
    const openingToken = new Promise<void>((resolve) => {
      releaseOpening = resolve;
    });
    this.#opening.add(openingToken);

    const resumeId = input.side ? null : input.resume;
    let resumeLocked = false;
    try {
      if (resumeId) {
        if (this.#openingResumes.has(resumeId)) {
          throw new Error(`Grok session ${resumeId} is already open`);
        }
        this.#openingResumes.add(resumeId);
        resumeLocked = true;

        while (this.#closing.has(resumeId)) {
          await this.#closing.get(resumeId);
        }
        if (this.#closeGeneration !== closeGen) {
          throw new Error("Grok adapter was closed while opening session");
        }
        const existing = this.#sessionsByNativeId.get(resumeId);
        if (existing) {
          if (!existing.pendingReclaim) {
            throw new Error(`Grok session ${resumeId} is already open`);
          }
          // Serial on-demand reclamation retry for a previously closed session whose tool groups lingered.
          // Never spawn a replacement process unless cleanup succeeds and removes the stale entry.
          await existing.close();
          if (this.#closeGeneration !== closeGen) {
            throw new Error("Grok adapter was closed while opening session");
          }
          if (this.#sessionsByNativeId.has(resumeId)) {
            throw new Error(`Grok session ${resumeId} is still waiting for cleanup`);
          }
        }
      }

      input.authorizeNative?.();
      assertOpenGrant(input.permissionMode, input.currentPermissionMode);
      const path = await this.#options.path();
      if (this.#closeGeneration !== closeGen) {
        throw new Error("Grok adapter was closed while opening session");
      }
      input.authorizeNative?.();
      assertOpenGrant(input.permissionMode, input.currentPermissionMode);

      const env = { ...grokEnv(path), ...this.#launch?.env };
      const allowSuco = Boolean(input.suco) && input.permissionMode !== "plan" && !input.side;
      const sucoToken = input.suco?.token;
      const sessionLog = sanitizeGrokLog(this.#options.log, sucoToken);
      let connected: Awaited<ReturnType<typeof connectGrok>>;
      try {
        connected = await connectGrok({
          processes: this.#options.processes,
          log: sessionLog,
          executable,
          env,
          cwd: input.cwd,
          permissionMode: input.permissionMode,
          clientVersion: this.#options.clientVersion,
          ...(sucoToken ? { sucoToken } : {}),
          ...(this.#options.transportFactory
            ? {
                transportFactory: () =>
                  this.#options.transportFactory!({ cwd: input.cwd, permissionMode: input.permissionMode }),
              }
            : {}),
        });
      } catch (error) {
        throw sanitizeGrokError(error, sucoToken);
      }
      const { client, handshake } = connected;

      const earlyNotifications: AcpNotification[] = [];
      const detachEarly = client.onNotification((notification) => {
        if (earlyNotifications.length < 64) earlyNotifications.push(notification);
      });
      // Fail closed on any server request arriving before `GrokSession` takes over.
      client.setServerRequestHandler(async (req) => {
        throw new Error(`unexpected Grok ACP server request before session ready: ${req.method}`);
      });

      let session: GrokSession | null = null;
      try {
        if (this.#closeGeneration !== closeGen) {
          throw new Error("Grok adapter was closed while opening session");
        }
        input.authorizeNative?.();
        assertOpenGrant(input.permissionMode, input.currentPermissionMode);

        let sucoServerName: string | null = null;
        let mcpServers: GrokMcpServerHttp[] = [];
        if (allowSuco && input.suco) {
          if (handshake.agentCapabilities?.mcpCapabilities?.http !== true) {
            throw new Error("Grok CLI does not advertise HTTP MCP support required for Suco tools");
          }
          sucoServerName = `suco_${randomBytes(6).toString("hex")}`;
          mcpServers = [
            {
              type: "http",
              name: sucoServerName,
              url: input.suco.url,
              headers: [{ name: "Authorization", value: `Bearer ${input.suco.token}` }],
            },
          ];
        }

        let openResult: unknown;
        if (resumeId) {
          if (!handshake.agentCapabilities?.sessionCapabilities?.resume) {
            throw new Error("Grok CLI does not advertise session/resume capability");
          }
          try {
            openResult = await client.request<GrokSessionOpenResult>("session/resume", {
              sessionId: resumeId,
              cwd: input.cwd,
              mcpServers,
            });
          } catch (error) {
            if (error instanceof AcpRpcError) {
              const cwdExists = await isExistingDirectory(input.cwd);
              if (isGrokResumeUnavailableError(error.code, error.rpcMessage, { cwdExists })) {
                throw new ResumeUnavailable(errorMessage(error), { cause: error });
              }
            }
            throw error;
          }
        } else {
          openResult = await client.request<GrokSessionOpenResult>("session/new", {
            cwd: input.cwd,
            mcpServers,
          });
        }

        if (!isPlainObject(openResult)) {
          throw new Error("Grok CLI returned an invalid session open response");
        }
        const typedOpen = openResult as GrokSessionOpenResult;
        let sessionId: string;
        if (resumeId) {
          if (typedOpen.sessionId === undefined) {
            sessionId = resumeId;
          } else if (typeof typedOpen.sessionId === "string" && typedOpen.sessionId === resumeId) {
            sessionId = typedOpen.sessionId;
          } else {
            throw new Error(
              `Grok CLI returned mismatched or invalid sessionId on session/resume (expected "${resumeId}")`,
            );
          }
        } else {
          if (typeof typedOpen.sessionId !== "string" || typedOpen.sessionId.trim() === "") {
            throw new Error("Grok CLI did not return a valid session id");
          }
          sessionId = typedOpen.sessionId;
        }
        if (this.#sessionsByNativeId.has(sessionId)) {
          throw new Error(`Grok session ${sessionId} is already open`);
        }

        detachEarly();
        session = new GrokSession({
          host: this,
          client,
          sessionId,
          input,
          openResult: typedOpen,
          sucoServerName,
          initialCommands: parseAcpAvailableCommands(handshake._meta?.availableCommands, "grok"),
        });
        session.attachClientListeners(earlyNotifications);
        this.#sessions.add(session);
        this.#sessionsByNativeId.set(sessionId, session);

        await session.initializeSettings(
          input.selection,
          input.permissionMode,
          input.effortSource,
          input.authorizeNative,
        );

        if (this.#closeGeneration !== closeGen) {
          throw new Error("Grok adapter was closed while opening session");
        }
        input.authorizeNative?.();
        assertOpenGrant(input.permissionMode, input.currentPermissionMode);
        return session;
      } catch (error) {
        detachEarly();
        let cleanupError: unknown = null;
        if (session) {
          try {
            await session.close();
          } catch (closeErr) {
            sessionLog("grok: closing failed session failed", closeErr);
            cleanupError = closeErr;
          }
        } else {
          await client.prepareClose().catch((prepErr: unknown) => {
            sessionLog("grok: prepareClose on failed client failed", prepErr);
          });
          try {
            await client.close();
          } catch (closeErr) {
            sessionLog("grok: closing failed client failed", closeErr);
            cleanupError = closeErr;
          }
        }
        // Only allow `LaunchPermissionChanged` or `ResumeUnavailable` to trigger Host auto-retry/fallback
        // once the old process is confirmed reclaimed.
        if ((error instanceof LaunchPermissionChanged || error instanceof ResumeUnavailable) && cleanupError !== null) {
          throw sanitizeGrokError(cleanupError, sucoToken);
        }
        throw sanitizeGrokError(error, sucoToken);
      }
    } finally {
      if (resumeLocked && resumeId) this.#openingResumes.delete(resumeId);
      this.#opening.delete(openingToken);
      releaseOpening();
    }
  }

  async close(): Promise<void> {
    this.#closeGeneration++;
    this.#inspectCache.clear();
    const commands = Promise.allSettled(this.#commands.values());
    for (const controller of this.#commands.keys())
      controller.abort(new NonRetryableCompletionError("Grok adapter closed"));
    const retained = [...this.#failedTitleStops];
    const retainedDiscovery = [...this.#failedDiscoveryStops];
    const inFlight = [...this.#opening];
    const sessions = [...this.#sessions];
    const closingWaits = [...this.#closing.values()];
    const results = await Promise.allSettled([
      commands,
      ...retained.map(async (proc) => {
        await proc.close();
        this.#failedTitleStops.delete(proc);
      }),
      ...retainedDiscovery.map(async (client) => {
        await client.close();
        this.#failedDiscoveryStops.delete(client);
      }),
      ...sessions.map((session) => session.close()),
      ...inFlight,
      ...closingWaits,
    ]);
    // Drain any session that registered right before `#closeGeneration` took effect.
    const remaining = [...this.#sessions];
    if (remaining.length > 0) {
      results.push(...(await Promise.allSettled(remaining.map((session) => session.close()))));
    }
    const firstFailure = results.find((r): r is PromiseRejectedResult => r.status === "rejected");
    if (firstFailure) throw firstFailure.reason;
    if (this.#failedTitleStops.size) throw new Error("Grok title process cleanup failed");
    if (this.#failedDiscoveryStops.size) throw new Error("Grok discovery process cleanup failed");
  }

  modelInfo(modelId: string): ModelInfo | undefined {
    return this.#models?.find((m) => m.id === modelId);
  }

  forget(session: GrokSession): void {
    this.#sessions.delete(session);
    if (this.#sessionsByNativeId.get(session.nativeThreadId) === session) {
      this.#sessionsByNativeId.delete(session.nativeThreadId);
    }
  }

  closing(sessionId: string, done: Promise<void>): void {
    const tracked = done
      .catch(() => {})
      .finally(() => {
        if (this.#closing.get(sessionId) === tracked) this.#closing.delete(sessionId);
      });
    this.#closing.set(sessionId, tracked);
  }

  log(...parts: unknown[]): void {
    this.#options.log(...parts);
  }
}
