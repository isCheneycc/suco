import { samplePrompt } from "./prediction.ts";
import { createCliLogin } from "../login.ts";
import { codexRuntime } from "../runtimeSpecs.ts";
import { accountCheckError, DiscoveryError, discoveryCheckError, type DetectionResult } from "../detection.ts";
import { rmSync } from "node:fs";
import { lstat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { isDeepStrictEqual } from "node:util";
import type { RuntimeLaunchSpec } from "../../runtimes/contract.ts";
import {
  parseGoalCommand,
  resetEligibility,
  ResetOutcome,
  resolveEffectiveDefaultEffort,
  resolveExecutionEffort,
  type Effort,
  type EffortSource,
  type McpLoginStart,
  type McpServer,
  type MessageSkillMention,
  type ModelInfo,
  type ModelSelection,
  type NativeCommand,
  type PermissionMode,
  type Plugin,
  type Quota,
  type RuleFile,
  type RuntimeAnswer,
  type RuntimeRequest,
} from "@suco/protocol";
import { type InputPart, toNativeCommand } from "../../skills/contract.ts";
import { resolveMentionsWithDiscovery } from "../../skills/resolver.ts";
import { CodexInputCompiler, CodexSkillDiscovery, type CodexSkillHandle } from "./skills.ts";
import { makeTempDir } from "../../temp.ts";
import type { Log } from "../../log.ts";
import type { ProcessSupervisor } from "../../processes/supervisor.ts";
import { codexRuleFiles } from "../../rules/files.ts";
import { contains } from "../../workspaces/checkoutIdentity.ts";
import { normalizeTrustFolderPath, resolveCanonicalDirectory } from "../workspaceTrustPath.ts";
import {
  type AppliedPermissionMode,
  type CliVersionProbe,
  type CompleteOptions,
  type CliDetectionOptions,
  type HarnessAdapter,
  type HarnessCapabilities,
  type HarnessEvent,
  type HarnessGoal,
  lowestEffort,
  type OpenSessionInput,
  pickLightweightModel,
  type ProviderDiscovery,
  type ProviderSkillSupport,
  type ProviderWorkspaceTrustSupport,
  type ForceStopResult,
  type ForkConversationInput,
  HandoffDeliveryUnknown,
  type HandoffPackage,
  ResumeUnavailable,
  type RuleFileInput,
  type SessionRuntime,
  SteerRejected,
  TurnDeliveryUnknown,
  type TurnInput,
  type SideSessionInput,
  type WorkspaceTrustGrantOptions,
  WorkspaceTrustVerificationError,
} from "../contract.ts";
import { systemPath } from "../../runtimes/manager.ts";
import { CODEX_EXECUTION_POLICIES, codexPermissionOverrides } from "../permissions.ts";
import { codexQuota, codexQuotaRead } from "../quota.ts";
import { compareVersions, MINIMUM_VERSIONS, readVersionOutput } from "../versions.ts";
import {
  archiveIdle,
  forkPreservingArchive,
  restoreOwned,
  useConversation,
  type ArchiveIdleOptions,
  type ArchiveOwnership,
} from "./archive.ts";
import { CodexTerminals } from "./terminals.ts";
import { CODEX_SERVER_REQUEST_HANDLED, CodexAppServer, RpcError } from "./appServer.ts";
import { agentMessagePhaseOf, CODEX_NON_BLOCKING_TIMEOUT_MS, codexGoal, CodexThreadMapper } from "./mapping.ts";
import {
  INVALID_PARAMS,
  INVALID_REQUEST,
  METHOD_NOT_FOUND,
  type Notification,
  type ServerRequest,
  type UserInput,
} from "./protocol.ts";

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (v && typeof v === "object" ? (v as Obj) : {});
const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
const arr = (v: unknown): Obj[] => (Array.isArray(v) ? v.map(obj) : []);

/** Internal account identity for Host lifecycle checks; never exposed in snapshots or logs. */
function codexAccountKey(account: Obj): string | null {
  const type = str(account.type)?.trim();
  if (!type) return null;
  const rawId = account.accountId ?? account.userId ?? account.id;
  const id = typeof rawId === "string" || typeof rawId === "number" ? String(rawId).trim() : "";
  if (id) return `${type}:id:${id}`;
  const email = str(account.email)?.trim().toLowerCase();
  if (email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return `${type}:email:${email}`;
  return null;
}

/** The account feature flag behind each Codex service tier (`experimentalFeature/list`). */
const TIER_FEATURES: Record<string, string> = { priority: "fast_mode", ultrafast: "ultrafast_mode" };
/** Best-effort calls on close: never wait long, never throw (the app-server may be gone already). */
const CLOSE_CALL_TIMEOUT_MS = 5000;
/** Default bound for one-off lightweight completion turns (conversation titles). */
const COMPLETE_TIMEOUT_MS = 30_000;
/** Default idle timeout before stopping the shared `codex app-server` when no work is active. */
const DEFAULT_IDLE_SERVER_MS = 60_000;
const COMPLETE_INSTRUCTIONS = "Reply with plain text only. Do not run any tools.";
async function bounded(call: Promise<unknown>): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([
    call.catch(() => {}),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, CLOSE_CALL_TIMEOUT_MS);
      timer.unref();
    }),
  ]);
  clearTimeout(timer);
}
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Turn statuses that mean Codex is done with it; anything else (or none) may still be running. */
const TERMINAL_TURN_STATUSES = new Set(["completed", "interrupted", "failed"]);
/**
 * A goal turn that ended with the goal still active: how long Codex has to start the next round itself before the
 * goal's run is taken for ended. The rounds are one turn to Suco.
 */
const GOAL_CONTINUE_WAIT_MS = 10_000;
/** After `thread/goal/set`, how long Codex has to start working on the goal before probing status. */
const GOAL_START_WAIT_MS = 30_000;
/** Maximum native thread goal round entries remembered across idle session closes. */
const GOAL_ROUNDS_MAX = 200;
const SYNTHETIC_GOAL_TURN_PREFIX = "suco-goal-";

/** `call`, rejected when it takes longer than CLOSE_CALL_TIMEOUT_MS. */
async function within<T>(call: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      call,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("codex did not answer in time")), CLOSE_CALL_TIMEOUT_MS);
        timer.unref();
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

const EFFORTS = new Set<string>(["low", "medium", "high", "xhigh", "max", "ultra"]);
const TRUST_RPC_TIMEOUT_MS = 15_000;

/** Finds the nearest `.git` directory or file (regular repo, nested repo, or worktree) at or above `canonicalDir`. */
export async function findCodexGitRoot(canonicalDir: string): Promise<string | null> {
  let dir = canonicalDir;
  for (;;) {
    try {
      await lstat(join(dir, ".git"));
      return dir;
    } catch {
      // No `.git` at this level.
    }
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

export interface CodexTrustResolution {
  state: "trusted" | "untrusted";
  targetPath: string;
}

/**
 * Resolves Codex 0.180.0's native project trust semantics for `canonicalCwd`:
 * - Checks `projects[canonicalCwd]` first; if absent and inside a git repo (`gitRoot !== null`), checks
 *   `projects[gitRoot]`. Never inherits arbitrary ancestor directories outside `gitRoot` or for non-git folders.
 * - Never reports `"trusted"` if `config/read` returned any project layer with a `disabledReason`.
 * - Duplicate normalized project keys with conflicting levels fail closed (`"untrusted"` wins).
 * - Target path to grant: `canonicalCwd` when `canonicalCwd` itself carries an explicit non-trusted entry
 *   (so granting overrides it), otherwise `gitRoot ?? canonicalCwd`.
 */
export function resolveCodexProjectTrust(options: {
  projects: unknown;
  layers?: unknown;
  canonicalCwd: string;
  gitRoot: string | null;
}): CodexTrustResolution {
  const cwdKey = normalizeTrustFolderPath(options.canonicalCwd);
  const rawGitRoot = options.gitRoot !== null ? normalizeTrustFolderPath(options.gitRoot) : null;
  const gitRootKey = rawGitRoot !== null && contains(rawGitRoot, cwdKey) ? rawGitRoot : null;

  const byPath = new Map<string, string>();
  if (options.projects && typeof options.projects === "object" && !Array.isArray(options.projects)) {
    for (const [rawKey, rawValue] of Object.entries(options.projects as Record<string, unknown>)) {
      const level = str(obj(rawValue).trust_level)?.trim();
      if (!level) continue;
      const key = normalizeTrustFolderPath(rawKey);
      const existing = byPath.get(key);
      if (existing !== undefined && existing !== level) {
        byPath.set(key, "untrusted");
      } else {
        byPath.set(key, level);
      }
    }
  }

  const cwdLevel = byPath.get(cwdKey);
  const rootLevel = gitRootKey !== null && gitRootKey !== cwdKey ? byPath.get(gitRootKey) : undefined;
  const hasExplicitCwdNonTrust = cwdLevel !== undefined && cwdLevel !== "trusted";
  const targetPath = hasExplicitCwdNonTrust ? cwdKey : (gitRootKey ?? cwdKey);

  const hasDisabledProjectLayer =
    Array.isArray(options.layers) &&
    options.layers.some((layer) => {
      const l = obj(layer);
      return str(obj(l.name).type) === "project" && Boolean(str(l.disabledReason)?.trim());
    });

  const projectsTrusted =
    cwdLevel !== undefined ? cwdLevel === "trusted" : rootLevel !== undefined ? rootLevel === "trusted" : false;

  return {
    state: projectsTrusted && !hasDisabledProjectLayer ? "trusted" : "untrusted",
    targetPath,
  };
}
const SANDBOX_MODES = {
  readOnly: "read-only",
  workspaceWrite: "workspace-write",
  dangerFullAccess: "danger-full-access",
} as const;

export interface CodexAdapterOptions {
  processes: ProcessSupervisor;
  log: Log;
  /** The login shell's PATH (`loginShellPath`), resolved once by the caller. */
  path: () => Promise<string>;
  clientVersion: string;
  now?: () => number;
  /** Optional timeout override for one-off `complete()` calls (defaults to 30_000 ms). */
  completeTimeoutMs?: number;
  /** Optional timeout override for non-blocking `user_input` auto-resolve (defaults to 120_000 ms). */
  nonBlockingTimeoutMs?: number;
  /** Idle timeout (ms) before closing the shared `codex app-server` when no work is active; 0 disables (defaults to 60_000 ms). */
  idleServerMs?: number;
}

interface CompleteMessageBuffer {
  phase: "commentary" | "final" | null;
  deltas: string;
  completed: string | null;
}

interface PendingCodexComplete {
  server: CodexAppServer;
  threadId: string;
  turnId: string | null;
  messages: Map<string, CompleteMessageBuffer>;
  aborted: boolean;
  settled: boolean;
  resolve: (text: string) => void;
  reject: (error: Error) => void;
}

/**
 * Codex through one shared `codex app-server` process. Every thread and turn passes model, effort,
 * service tier, approval and sandbox explicitly: otherwise the user's config.toml (approval "never", full
 * access, Fast) would be inherited.
 */
export class CodexAdapter implements HarnessAdapter {
  readonly runtime;
  readonly login;
  readonly supportsSideFork = true;
  readonly provider = "codex" as const;
  readonly displayName = "Codex";
  readonly setup = {
    install: "npm install -g @openai/codex",
    login: "codex login",
    upgrade: "",
  } as const;
  readonly capabilities: HarnessCapabilities = {
    steer: true,
    permissionModes: ["plan", "ask", "auto", "review", "full"],
    permissionActivation: "next_turn",
    writableScope: "workspace",
    contextBreakdown: false,
    promptSuggestions: true,
    ultracode: false,
    directGoalClear: true,
    accent: "foreground",
    mcpStatus: true,
    nativeModes: Object.fromEntries(
      Object.entries(CODEX_EXECUTION_POLICIES).map(([mode, { sandbox, approvalPolicy, approvalsReviewer }]) => {
        const approval = typeof approvalPolicy === "string" ? approvalPolicy : "granular";
        return [mode, SANDBOX_MODES[sandbox] + " + " + (approvalsReviewer === "user" ? approval : approvalsReviewer)];
      }),
    ),
  };
  readonly skillDiscovery: CodexSkillDiscovery;
  readonly skills: ProviderSkillSupport;
  readonly workspaceTrust: ProviderWorkspaceTrustSupport;
  readonly inputCompiler = new CodexInputCompiler();
  readonly #options: CodexAdapterOptions;
  readonly #now: () => number;
  readonly #completeTimeoutMs: number;
  readonly #idleServerMs: number;
  readonly #sessions = new Map<string, CodexSession>();
  readonly #completes = new Map<string, PendingCodexComplete>();
  /** Last known goal per native thread, so idle close / reopen preserves the round count (`iterations`). */
  readonly #goalRounds = new Map<string, HarnessGoal>();
  readonly #nativeWork = new Map<string, Promise<void>>();
  archiveOwnership?: ArchiveOwnership;
  releaseIdleNative?: (nativeThreadId: string) => Promise<void>;
  /** Sessions still closing, by native thread: resuming that thread waits, so a late unsubscribe cannot hit it. */
  readonly #closing = new Map<string, Promise<void>>();
  readonly #quotaListeners = new Set<(quota: Quota) => void>();
  readonly #commandListeners = new Set<(commands: NativeCommand[]) => void>();
  #executable: string | null = null;
  #launch?: RuntimeLaunchSpec | null;
  #completeCwd: string | null = null;
  // Queued native work and completions still opening must not outlive close().
  #lifetime = new AbortController();
  #closeGeneration = 0;
  #server: Promise<CodexAppServer> | null = null;
  #liveServer: CodexAppServer | null = null;
  #serverLaunch: { executable: string; argsPrefix: readonly string[]; env: Readonly<Record<string, string>> } | null =
    null;
  readonly #candidateServers = new Set<CodexAppServer>();
  #idleTimer: NodeJS.Timeout | null = null;
  /** An intentional idle close in progress: `#ensureServer()`, `restart()`, and `close()` wait for it. */
  #idleClosing: Promise<void> | null = null;
  #closingAdapter = false;
  #activeOps = 0;
  readonly #intentionalExits = new WeakSet<CodexAppServer>();
  /** A restart in progress: new sessions wait for it, other callers share it. */
  #restarting: Promise<void> | null = null;
  /** App-servers a restart set out to end and has not confirmed gone yet. */
  readonly #dying = new Set<CodexAppServer>();
  #models: ModelInfo[] | null = null;
  #catalogEpoch = 0;
  #detecting: Promise<void> | null = null;
  #discoverPromise: { epoch: number; promise: Promise<ProviderDiscovery> } | null = null;

  #invalidateCatalog(): void {
    this.#catalogEpoch++;
    this.#models = null;
    this.#discoverPromise = null;
  }

  #cancelIdleTimer(): void {
    if (this.#idleTimer) {
      clearTimeout(this.#idleTimer);
      this.#idleTimer = null;
    }
  }

  #isIdle(server: CodexAppServer): boolean {
    return (
      this.#idleServerMs > 0 &&
      !this.#closingAdapter &&
      this.#idleClosing === null &&
      this.#restarting === null &&
      this.#sessions.size === 0 &&
      this.#completes.size === 0 &&
      this.#nativeWork.size === 0 &&
      this.#closing.size === 0 &&
      this.#detecting === null &&
      this.#discoverPromise === null &&
      this.#activeOps === 0 &&
      this.#dying.size === 0 &&
      server.alive &&
      server.inFlightCount === 0
    );
  }

  #scheduleIdleCloseIfReady(): void {
    const expectedServer = this.#server;
    const server = this.#liveServer;
    if (!expectedServer || !server || !this.#isIdle(server)) return;
    if (this.#idleTimer) return;
    const timer = setTimeout(() => {
      if (this.#idleTimer === timer) this.#idleTimer = null;
      this.#closeIdleServer(server, expectedServer);
    }, this.#idleServerMs);
    timer.unref();
    this.#idleTimer = timer;
  }

  #closeIdleServer(server: CodexAppServer, expectedServer: Promise<CodexAppServer>): void {
    if (this.#server !== expectedServer || this.#liveServer !== server || !this.#isIdle(server)) return;
    this.#cancelIdleTimer();
    this.#server = null;
    this.#liveServer = null;
    this.#serverLaunch = null;
    this.#intentionalExits.add(server);
    const closing = (async () => {
      try {
        await server.close();
      } catch (error) {
        this.#options.log("codex: idle app-server close failed", error);
      }
    })().finally(() => {
      if (this.#idleClosing === closing) this.#idleClosing = null;
    });
    this.#idleClosing = closing;
  }

  async #withServerOp<T>(work: () => Promise<T>): Promise<T> {
    this.#activeOps++;
    this.#cancelIdleTimer();
    try {
      return await work();
    } finally {
      this.#activeOps--;
      this.#scheduleIdleCloseIfReady();
    }
  }

  constructor(options: CodexAdapterOptions) {
    this.#options = options;
    this.runtime = codexRuntime(options.processes, options.path);
    this.login = createCliLogin(options.processes, { shellPath: options.path });
    this.#now = options.now ?? Date.now;
    this.#completeTimeoutMs = options.completeTimeoutMs ?? COMPLETE_TIMEOUT_MS;
    this.#idleServerMs = options.idleServerMs ?? DEFAULT_IDLE_SERVER_MS;
    this.skillDiscovery = new CodexSkillDiscovery((cwd) =>
      this.#withServerOp(async () => {
        const server = await this.#ensureServer();
        return server.request("skills/list", { cwds: cwd === null ? [] : [cwd], forceReload: true });
      }),
    );
    this.skills = { supported: true, discovery: this.skillDiscovery };
    this.workspaceTrust = {
      supported: true,
      check: (cwd) => this.#checkWorkspaceTrust(cwd),
      grant: (cwd, opts) => this.#grantWorkspaceTrust(cwd, opts),
    };
  }

  async #readCodexTrustState(server: CodexAppServer, canonicalCwd: string, gitRoot: string | null) {
    const res = obj(
      await server.request("config/read", { cwd: canonicalCwd, includeLayers: true }, TRUST_RPC_TIMEOUT_MS),
    );
    if (!res.config || typeof res.config !== "object" || Array.isArray(res.config)) {
      throw new Error("codex config/read returned an invalid config");
    }
    return resolveCodexProjectTrust({
      projects: obj(res.config).projects,
      layers: res.layers,
      canonicalCwd,
      gitRoot,
    });
  }

  async #checkWorkspaceTrust(cwd: string) {
    const canonicalCwd = await resolveCanonicalDirectory(cwd);
    const gitRoot = await findCodexGitRoot(canonicalCwd);
    const resolved = await this.#withServerOp(async () => {
      const server = await this.#ensureServer();
      return this.#readCodexTrustState(server, canonicalCwd, gitRoot);
    });
    return { state: resolved.state, targetPath: resolved.targetPath, canGrant: true };
  }

  async #grantWorkspaceTrust(cwd: string, options?: WorkspaceTrustGrantOptions): Promise<{ targetPath: string }> {
    const canonicalCwd = await resolveCanonicalDirectory(cwd);
    const gitRoot = await findCodexGitRoot(canonicalCwd);
    const grantedTarget = await this.#withServerOp(async () => {
      const server = await this.#ensureServer();
      const before = await this.#readCodexTrustState(server, canonicalCwd, gitRoot);
      const targetPath = await resolveCanonicalDirectory(before.targetPath);
      options?.beforeWrite?.(targetPath);

      const res = obj(
        await server.request(
          "config/value/write",
          {
            keyPath: `projects.${JSON.stringify(targetPath)}.trust_level`,
            value: "trusted",
            mergeStrategy: "upsert",
          },
          TRUST_RPC_TIMEOUT_MS,
        ),
      );
      if (res.status !== "ok") {
        if (res.status === "okOverridden") {
          const detail = str(obj(res.overriddenMetadata).message) ?? "managed policy prevented trusting this folder";
          throw new Error(`Codex folder trust was overridden: ${detail}`);
        }
        throw new Error(`Codex config/value/write returned unexpected status: ${JSON.stringify(res.status)}`);
      }

      // Write is already committed in Codex's config; notify skills and carry committedTargetPath if verification fails.
      this.skillDiscovery.notifyInvalidated();
      let after: CodexTrustResolution;
      try {
        after = await this.#readCodexTrustState(server, canonicalCwd, gitRoot);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        throw new WorkspaceTrustVerificationError(
          `Codex folder trust was saved for "${targetPath}", but post-write verification failed: ${detail}`,
          targetPath,
          { cause: error },
        );
      }
      if (after.state !== "trusted") {
        throw new WorkspaceTrustVerificationError(
          `Codex still reports "${targetPath}" as untrusted after config/value/write`,
          targetPath,
        );
      }
      return targetPath;
    });
    return { targetPath: grantedTarget };
  }

  ruleFiles(input: RuleFileInput): Promise<RuleFile[]> {
    return codexRuleFiles({ cwd: input.cwd, codexHome: process.env.CODEX_HOME || join(input.home, ".codex") });
  }

  executable(): string | null {
    return this.#executable;
  }

  async probeVersion(): Promise<CliVersionProbe> {
    try {
      const path = await this.#options.path();
      const executable =
        this.#launch && this.#launch.source !== "system"
          ? this.#launch.command
          : systemPath(this.runtime.systemBinaryNames, path);
      if (!executable) return { state: "not_installed" };
      const result = await this.#options.processes.run({
        command: executable,
        args: [...(this.#launch?.argsPrefix ?? []), "--version"],
        label: "codex --version",
        env: { ...process.env, PATH: path, ...this.#launch?.env },
        timeoutMs: 15_000,
      });
      const parsed = readVersionOutput("codex --version", result);
      if ("error" in parsed) return { state: "error", message: parsed.error };
      return { state: "ok", version: parsed.version, executable };
    } catch (error) {
      return { state: "error", message: error instanceof Error ? error.message : String(error) };
    }
  }

  async detect(options?: CliDetectionOptions): Promise<DetectionResult> {
    // Unconditional callers expect immediate catalog invalidation so concurrent turns wait for re-discovery.
    // When `beforeCommit` or `isCurrentInstallation` is supplied, preserve the existing binding and catalog until allowed.
    if (!options?.beforeCommit && !options?.isCurrentInstallation) this.#invalidateCatalog();
    this.#activeOps++;
    this.#cancelIdleTimer();
    const lifetime = this.#lifetime.signal;
    const work = (async (): Promise<DetectionResult> => {
      let checkingAccount = false;
      let candidateServer: CodexAppServer | null = null;
      let observed: DetectionResult;
      let accountKey: string | null = null;
      let executable: string | null = null;
      const candidateLaunch = options?.launch;
      try {
        const path = await this.#options.path();
        executable =
          candidateLaunch === undefined
            ? systemPath(this.runtime.systemBinaryNames, path)
            : (candidateLaunch?.command ?? null);
        if (!executable) {
          observed = { state: "not_installed", message: "codex was not found on the login shell's PATH" };
        } else {
          let version: string | null =
            candidateLaunch && typeof options?.probedVersion === "string" && options.probedVersion.length > 0
              ? options.probedVersion
              : null;
          if (!version) {
            const result = await this.#options.processes.run({
              command: executable,
              args: [...(candidateLaunch?.argsPrefix ?? []), "--version"],
              label: "codex --version",
              env: { ...process.env, PATH: path, ...candidateLaunch?.env },
              timeoutMs: 15_000,
            });
            const parsed = readVersionOutput("codex --version", result);
            if ("error" in parsed) {
              observed = { state: "error", message: parsed.error, at: this.#now() };
            } else {
              version = parsed.version;
            }
          }
          if (!version) {
            // `observed` already populated with the version probe error.
          } else if (compareVersions(version, MINIMUM_VERSIONS.codex) < 0) {
            observed = { state: "version_too_old", version, minimum: MINIMUM_VERSIONS.codex, executable };
          } else {
            checkingAccount = true;
            const reuseExisting = this.#server !== null && this.#matchesServerLaunch(executable, candidateLaunch);
            let server: CodexAppServer;
            if (reuseExisting) {
              server = await this.#ensureServer();
            } else {
              if (this.#idleClosing) {
                await this.#idleClosing;
                lifetime.throwIfAborted();
              }
              if (options?.isCurrentInstallation?.() === false) {
                return {
                  state: "error",
                  message: "CLI installation changed before starting candidate server",
                  at: this.#now(),
                };
              }
              candidateServer = await this.#startCandidateServer(executable, candidateLaunch, path, lifetime);
              server = candidateServer;
            }
            const account = obj(obj(await server.request("account/read", { refreshToken: false })).account);
            if (!account.type) {
              observed = {
                state: "not_logged_in",
                version,
                message: "codex has no signed-in account (run `codex login`)",
              };
            } else {
              accountKey = codexAccountKey(account);
              observed = {
                state: "ready",
                version,
                executable,
                account: {
                  label: str(account.email),
                  plan: str(account.planType),
                  billing:
                    account.type === "chatgpt" ? "subscription" : account.type === "apiKey" ? "api_key" : "unknown",
                },
              };
            }
          }
        }
      } catch (error) {
        observed = checkingAccount
          ? accountCheckError(message(error), this.#now())
          : { state: "error", message: message(error), at: this.#now() };
        accountKey = null;
      }

      try {
        if (observed!.state !== "ready" && candidateServer) {
          const toClose = candidateServer;
          candidateServer = null;
          await this.#closeCandidateServer(toClose);
        }
        const closeGenBeforeCommit = this.#closeGeneration;
        if (options?.beforeCommit) {
          try {
            const allowed = await options.beforeCommit(observed!, accountKey);
            if (!allowed) return observed!;
          } catch (error) {
            return { state: "error", message: message(error), at: this.#now() };
          }
        }
        if (options?.isCurrentInstallation?.() === false) {
          return observed!;
        }
        this.#launch = candidateLaunch;
        this.#executable = executable;
        // Invalidate after `account/read` (and commit approval) so no prior-workspace catalog can linger.
        this.#invalidateCatalog();
        if (
          candidateServer &&
          observed!.state === "ready" &&
          executable &&
          this.#closeGeneration === closeGenBeforeCommit &&
          !this.#server &&
          candidateServer.alive &&
          !this.#closingAdapter
        ) {
          const adopted = candidateServer;
          candidateServer = null;
          this.#candidateServers.delete(adopted);
          const holder = Promise.resolve(adopted);
          const serverLaunch = {
            executable,
            argsPrefix: [...(candidateLaunch?.argsPrefix ?? [])],
            env: { ...candidateLaunch?.env },
          };
          this.#server = holder;
          this.#serverLaunch = serverLaunch;
          this.#attachServer(adopted, holder);
        }
        return observed!;
      } finally {
        if (candidateServer) {
          await this.#closeCandidateServer(candidateServer);
        }
      }
    })();
    const tracked = work.then(
      () => {},
      () => {},
    );
    this.#detecting = tracked;
    void tracked.finally(() => {
      if (this.#detecting === tracked) this.#detecting = null;
      this.#activeOps--;
      this.#scheduleIdleCloseIfReady();
    });
    return work;
  }

  onCommandsChanged(listener: (commands: NativeCommand[]) => void): () => void {
    this.#commandListeners.add(listener);
    return () => this.#commandListeners.delete(listener);
  }

  /**
   * Resolves explicitly selected skill mentions against Codex's own `skills/list` for `cwd` into
   * ordered `InputPart<CodexSkillHandle>[]` for `CodexInputCompiler`.
   */
  async resolveTurnParts(
    cwd: string,
    text: string,
    mentions: readonly MessageSkillMention[] | undefined,
  ): Promise<InputPart<CodexSkillHandle>[]> {
    return resolveMentionsWithDiscovery<CodexSkillHandle>(this.skillDiscovery, { cwd, fresh: true }, text, mentions);
  }

  /**
   * Lists installed plugins via `plugin/installed` to avoid pulling the entire remote marketplace catalog
   * (~120+ MB via unfiltered `plugin/list`). Falls back to local-only `plugin/list` only when the server
   * reports `-32601` (Method not found), and never calls unfiltered `plugin/list`.
   */
  async #listInstalledPlugins(server: CodexAppServer): Promise<unknown> {
    try {
      return await server.request("plugin/installed", { cwds: [] });
    } catch (error) {
      if (!(error instanceof RpcError) || error.code !== METHOD_NOT_FOUND) throw error;
      try {
        return await server.request("plugin/list", { cwds: [], marketplaceKinds: ["local"] });
      } catch (fallbackError) {
        if (fallbackError instanceof RpcError && fallbackError.code === INVALID_PARAMS) {
          this.#options.log("codex plugin/list local fallback unsupported", fallbackError);
          return { marketplaces: [] };
        }
        throw fallbackError;
      }
    }
  }

  discover(): Promise<ProviderDiscovery> {
    const epoch = this.#catalogEpoch;
    if (this.#discoverPromise && this.#discoverPromise.epoch === epoch) {
      return this.#discoverPromise.promise;
    }
    this.#activeOps++;
    this.#cancelIdleTimer();
    const promise = (async (): Promise<ProviderDiscovery> => {
      try {
        const server = await this.#ensureServer();
        const [commands, modelList, pluginList, features] = await Promise.all([
          this.skillDiscovery.discover({ cwd: null, fresh: true }).then(
            ({ skills }) => {
              const globalSkills = skills.map(toNativeCommand);
              // Another request may have failed first, allowing a retry in the same epoch.
              if (this.#discoverPromise?.promise === promise) {
                for (const listener of this.#commandListeners) listener(globalSkills);
              }
              return globalSkills;
            },
            (error: unknown) => {
              // A failed global preview must not discard the model catalog needed to open a session.
              this.#options.log("codex global skill preview failed", error);
              return null;
            },
          ),
          server.request("model/list", { includeHidden: false }),
          this.#listInstalledPlugins(server),
          // Whether the account may use each speed tier; without it a tier's availability stays unknown.
          server.request("experimentalFeature/list", { limit: 500 }).catch((error: unknown) => {
            this.#options.log("codex experimentalFeature/list failed", error);
            return null;
          }),
        ]);
        const featureEnabled = new Map(
          arr(obj(features).data).map((f) => [str(f.name) ?? "", f.enabled === true] as const),
        );
        const models = parseCodexModels(modelList, featureEnabled);
        if (this.#catalogEpoch === epoch) this.#models = models;
        const plugins: Plugin[] = arr(obj(pluginList).marketplaces)
          .flatMap((marketplace) => arr(marketplace.plugins))
          .filter((plugin) => plugin.installed === true && plugin.enabled !== false)
          .map((plugin) => ({
            id: str(plugin.id) ?? "",
            name: str(obj(plugin.interface).displayName) ?? str(plugin.name) ?? "",
            version: str(plugin.version) ?? str(plugin.localVersion),
          }));
        return { models, commands, plugins };
      } catch (error) {
        if (this.#catalogEpoch === epoch) this.#models = null;
        if (error instanceof DiscoveryError) throw error;
        const msg = message(error);
        throw discoveryCheckError(
          msg,
          msg,
          /\b(?:model\/list|plugin\/(?:installed|list)) timed out\b/i.test(msg),
          error,
        );
      }
    })().finally(() => {
      if (this.#discoverPromise?.promise === promise) this.#discoverPromise = null;
      this.#activeOps--;
      this.#scheduleIdleCloseIfReady();
    });
    this.#discoverPromise = { epoch, promise };
    return promise;
  }

  /**
   * Resolves `selection` against an atomic, current-epoch model catalog snapshot whenever the turn depends on
   * catalog metadata (explicit Cyber program, model `defaultEffort`, or speed-tier availability). Shares the
   * same-epoch `discover()` promise with `ProviderRegistry` and returns the resolved parameters directly so a
   * concurrent refresh cannot clear `#models` between waiting and resolving.
   */
  async resolveSelectionFresh(
    selection: ModelSelection,
    options: {
      requireCyber?: boolean;
      effortSource?: EffortSource;
      overrides?: Readonly<Record<string, Effort>>;
    } = {},
  ): Promise<CodexResolvedSelection> {
    const requireCyber = options.requireCyber !== false;
    const isAutoEffort =
      selection.effort === null || (options.effortSource !== undefined && options.effortSource !== "explicit");
    const needsCatalog = (requireCyber && selection.cyber != null) || isAutoEffort || selection.speed !== null;
    const resolveOpts = { effortSource: options.effortSource, overrides: options.overrides };
    if (!needsCatalog) return resolveCodexSelection(selection, this.#models, resolveOpts);
    const cached = this.#models;
    if (cached !== null) return resolveCodexSelection(selection, cached, resolveOpts);
    for (let attempt = 0; attempt < 4; attempt++) {
      if (this.#detecting) {
        await this.#detecting;
        const afterDetect = this.#models;
        if (afterDetect !== null) return resolveCodexSelection(selection, afterDetect, resolveOpts);
      }
      const startEpoch = this.#catalogEpoch;
      const discovered = await this.discover();
      if (this.#catalogEpoch === startEpoch) {
        return resolveCodexSelection(selection, discovered.models, resolveOpts);
      }
      const latest = this.#models;
      if (latest !== null) return resolveCodexSelection(selection, latest, resolveOpts);
    }
    throw new Error("codex model catalog is unavailable for the current account");
  }

  async readQuota(): Promise<Quota> {
    try {
      return await this.#withServerOp(async () => {
        const server = await this.#ensureServer();
        const result = obj(await server.request("account/rateLimits/read", null));
        return codexQuotaRead(result, this.#now()).quota;
      });
    } catch (error) {
      return { state: "unavailable", message: message(error), updatedAt: this.#now() };
    }
  }

  #redeeming = false;

  async redeemReset(key: string, requestId: string, authorize: () => void): Promise<ResetOutcome | "changed"> {
    if (this.#redeeming) return "changed";
    this.#redeeming = true;
    try {
      return await this.#withServerOp(async () => {
        const server = await this.#ensureServer();
        const result = obj(await server.request("account/rateLimits/read", null));
        const { quota, creditId } = codexQuotaRead(result, this.#now());
        if (quota.state !== "ok") throw new Error(quota.message);
        const card = quota.resetCredits?.next;
        if (!creditId || card?.key !== key || resetEligibility(card, quota.windows, this.#now()) !== "eligible")
          return "changed";
        authorize();
        const response = obj(
          await server.request("account/rateLimitResetCredit/consume", { creditId, idempotencyKey: requestId }),
        );
        return ResetOutcome.parse(response.outcome);
      });
    } finally {
      this.#redeeming = false;
    }
  }

  onQuotaChanged(listener: (quota: Quota) => void): () => void {
    this.#quotaListeners.add(listener);
    return () => this.#quotaListeners.delete(listener);
  }

  /** Serialize by source id, including side forks. A failed operation never poisons later requests. */
  async #serial<T>(id: string, work: () => Promise<T>): Promise<T> {
    this.#cancelIdleTimer();
    const previous = this.#nativeWork.get(id);
    const lifetime = this.#lifetime.signal;
    const result = (async () => {
      await previous;
      await this.#closing.get(id);
      if (this.#restarting) await this.#restarting;
      lifetime.throwIfAborted();
      if (this.#dying.size) throw new Error("codex app-server restart incomplete");
      return work();
    })();
    const tail = result.then(
      () => {},
      () => {},
    );
    this.#nativeWork.set(id, tail);
    try {
      return await result;
    } finally {
      if (this.#nativeWork.get(id) === tail) this.#nativeWork.delete(id);
      this.#scheduleIdleCloseIfReady();
    }
  }

  hasActiveSession(nativeThreadId: string): boolean {
    return this.#sessions.has(nativeThreadId);
  }

  async #releaseLocalSession(id: string, release?: () => Promise<void>): Promise<boolean> {
    const session = this.#sessions.get(id);
    if (session?.busy) return false;
    if (session) await (release ? release() : this.releaseIdleNative?.(id));
    await this.#closing.get(id);
    return !this.#sessions.has(id);
  }

  syncArchive(
    id: string,
    archived: boolean,
    current: () => boolean,
    release: () => Promise<void>,
    options?: ArchiveIdleOptions,
  ): Promise<boolean> {
    return this.#serial(id, async () => {
      if (!current()) return true;
      const ownership = this.archiveOwnership;
      if (!ownership) throw new Error("Codex archive ownership unavailable");
      const server = await this.#ensureServer();
      if (!archived) {
        await restoreOwned(server, id, ownership, current);
        return true;
      }
      return archiveIdle(server, id, ownership, current, () => this.#releaseLocalSession(id, release), options);
    });
  }

  /** Best-effort diagnostics. Only the supervisor's verified orphan check may signal a process. */
  async #checkWriter(server: CodexAppServer, id: string, authorize?: () => void): Promise<void> {
    const { processes, log } = this.#options;
    if (process.platform !== "darwin" || !/^[0-9a-f-]{36}$/i.test(id)) {
      log("codex: resume writer conflict, owner unknown");
      return;
    }
    const home = this.#launch?.env?.CODEX_HOME || process.env.CODEX_HOME || join(homedir(), ".codex");
    try {
      const result = await processes.run({
        command: "/usr/sbin/lsof",
        args: ["-nP", "-FpR", join(home, "thread-writer-locks", id + ".lock")],
        label: "Codex writer lookup",
        timeoutMs: 750,
        maxOutputBytes: 2048,
      });
      const owner = /^p(\d+)\nR(\d+)$/m.exec(result.stdout);
      if (result.timedOut || result.code !== 0 || !owner || result.stdout.match(/^p/gm)?.length !== 1) {
        log("codex: resume writer conflict, owner unknown");
        return;
      }
      const pid = Number(owner[1]);
      log("codex: resume writer conflict", { pid, parentPid: Number(owner[2]), currentServer: server.pid === pid });
      if (pid !== server.pid && !this.#lifetime.signal.aborted && this.#liveServer === server) {
        authorize?.();
        processes.reapOrphans({ pid, label: "codex app-server" });
      }
    } catch (error) {
      log("codex: writer lookup unavailable", error instanceof Error ? error.name : "unknown");
    }
  }

  async openSession(input: OpenSessionInput): Promise<SessionRuntime> {
    const source = input.side?.mainNativeId ?? input.resume;
    if (source) return this.#serial(source, () => this.#open(input));
    if (this.#restarting) await this.#restarting;
    return this.#open(input);
  }

  async #open(input: OpenSessionInput): Promise<SessionRuntime> {
    return this.#withServerOp(async () => {
      input.authorizeNative?.();
      const server = await this.#ensureServer();
      const settings = await this.resolveSelectionFresh(input.selection, {
        requireCyber: false,
        effortSource: input.effortSource,
        overrides: input.effortOverrides,
      });
      const common = codexThreadParams(input, settings);
      if (!input.resume) input.authorizeNative?.();
      if (input.side) return this.#openSide(server, input, common);
      let resumed: unknown;
      const resumeId = input.resume;
      if (resumeId) {
        resumed = await useConversation(
          server,
          resumeId,
          "thread/resume",
          { threadId: resumeId, ...common, excludeTurns: true },
          this.archiveOwnership,
          {
            readOnly: input.readOnly,
            authorizeNative: input.authorizeNative,
            onWriterConflict: () => this.#checkWriter(server, resumeId, input.authorizeNative),
          },
        );
      }
      const result = obj(input.resume ? resumed : await server.request("thread/start", common));
      const threadId = str(obj(result.thread).id);
      if (input.resume && threadId !== input.resume) throw new Error("Codex did not resume the requested thread");
      if (!threadId) throw new Error("codex did not return a thread id");
      const session = new CodexSession(
        this,
        server,
        threadId,
        input,
        resumed ? (this.#goalRounds.get(threadId) ?? null) : null,
        null,
        {
          nonBlockingTimeoutMs: this.#options.nonBlockingTimeoutMs,
          now: this.#now,
        },
      );
      this.#sessions.set(threadId, session);
      // Codex keeps a goal with the conversation: one set before is still there.
      if (resumed) void session.loadGoal();
      return session;
    });
  }

  /**
   * A side chat's session: a temporary fork of the main thread on this same app-server (`ephemeral` needs
   * `excludeTurns`, or Codex refuses with -32600), read-only in `plan` through the sandbox like any thread, or a new
   * temporary thread. Nothing of it is written to disk; it is gone with the app-server.
   */
  async #openSide(server: CodexAppServer, input: OpenSessionInput, common: Record<string, unknown>) {
    const side = input.side!;
    const { method, params } = codexSideRequest(side, common);
    const result = side.mainNativeId
      ? await forkPreservingArchive(server, side.mainNativeId, params, this.archiveOwnership, {
          readOnly: input.readOnly,
          authorizeNative: input.authorizeNative,
          releaseSession: () => this.#releaseLocalSession(side.mainNativeId!),
          hasActiveSession: (nativeId) => this.hasActiveSession(nativeId),
        })
      : await server.request(method, params);
    const threadId = str(obj(obj(result).thread).id);
    if (!threadId) throw new Error("codex did not return the side chat's thread id");
    const session = new CodexSession(this, server, threadId, input, null, side.preface, {
      nonBlockingTimeoutMs: this.#options.nonBlockingTimeoutMs,
      now: this.#now,
    });
    this.#sessions.set(threadId, session);
    return session;
  }

  /** Remembers the latest goal snapshot for `nativeThreadId` so reopen preserves round counts. */
  rememberGoal(nativeThreadId: string, goal: HarnessGoal | null): void {
    this.#goalRounds.delete(nativeThreadId);
    if (!goal) return;
    this.#goalRounds.set(nativeThreadId, goal);
    if (this.#goalRounds.size > GOAL_ROUNDS_MAX) {
      const oldest = this.#goalRounds.keys().next().value;
      if (oldest !== undefined) this.#goalRounds.delete(oldest);
    }
  }

  /** Reads a persisted Codex thread's goal directly by native id without resuming or re-binding a session. */
  async readGoal(nativeThreadId: string): Promise<HarnessGoal | null> {
    return this.#serial(nativeThreadId, async () => {
      const open = this.#sessions.get(nativeThreadId);
      if (open) return open.readGoal();
      const server = await this.#ensureServer();
      const result = obj(await server.request("thread/goal/get", { threadId: nativeThreadId }));
      const goal = codexGoal(result.goal, this.#goalRounds.get(nativeThreadId) ?? null);
      this.rememberGoal(nativeThreadId, goal);
      return goal;
    });
  }

  /** Clears a persisted Codex thread's goal directly by native id without opening a new session. */
  async clearGoal(nativeThreadId: string, authorize?: () => void): Promise<void> {
    return this.#serial(nativeThreadId, async () => {
      authorize?.();
      const open = this.#sessions.get(nativeThreadId);
      if (open) return open.clearGoal();
      const server = await this.#ensureServer();
      authorize?.();
      await server.request("thread/goal/clear", { threadId: nativeThreadId, origin: "user" });
      this.rememberGoal(nativeThreadId, null);
    });
  }

  /**
   * A persistent copy of a Codex thread through one of its turns (`thread/fork` with `lastTurnId`): read
   * from disk, the original untouched, turn ids kept. Never through a turn still in progress (Codex refuses one): the
   * Host cuts only after finished turns.
   */
  async forkConversation(
    input: ForkConversationInput,
  ): Promise<{ nativeThreadId: string; anchors: Map<string, string> | null }> {
    // Merged multi-round goal turns record the final completed native turn id in `anchor`.
    const lastTurnId = input.upTo.anchor ?? input.upTo.nativeTurnId;
    if (lastTurnId === null || lastTurnId.startsWith(SYNTHETIC_GOAL_TURN_PREFIX)) {
      throw new ResumeUnavailable("the turn has no Codex turn id to cut the thread at");
    }
    return this.#serial(input.nativeThreadId, async () => {
      input.authorizeNative?.();
      const server = await this.#ensureServer();
      const result = obj(
        await forkPreservingArchive(
          server,
          input.nativeThreadId,
          {
            threadId: input.nativeThreadId,
            ephemeral: false,
            excludeTurns: true,
            lastTurnId,
          },
          this.archiveOwnership,
          {
            authorizeNative: input.authorizeNative,
            releaseSession: () => this.#releaseLocalSession(input.nativeThreadId),
            hasActiveSession: (nativeId) => this.hasActiveSession(nativeId),
          },
        ),
      );
      const threadId = str(obj(result.thread).id);
      if (!threadId) throw new Error("codex did not return the copy's thread id");
      // Loaded by the fork, with no session on it yet: let go, and a session resuming it waits for that (`#closing`).
      this.closing(threadId, bounded(server.request("thread/unsubscribe", { threadId })));
      return { nativeThreadId: threadId, anchors: null };
    });
  }

  /**
   * One short plain-text answer on an ephemeral in-memory thread of the shared app-server (zero disk session files).
   * Runs inside an isolated empty temp directory with tools, user MCP servers, apps, plugins, web search, and hooks
   * disabled at the provider execution layer. Picks the lightest discovered model and lowest effort when omitted.
   */
  async complete(prompt: string, options?: CompleteOptions, authorizeNative?: () => void): Promise<string> {
    return this.#withServerOp(async () => {
      const { signal } = this.#lifetime;
      await this.#restarting?.catch(() => {});
      signal.throwIfAborted();
      authorizeNative?.();
      const server = await this.#ensureServer();
      signal.throwIfAborted();
      authorizeNative?.();
      const { model, effort, serviceTier } = await this.#resolveCompleteOptions(options);
      signal.throwIfAborted();
      authorizeNative?.();
      const timeoutMs = this.#completeTimeoutMs;
      const cwd = this.#ensureCompleteCwd();
      const config = await this.#completeThreadConfig(server, cwd, effort, timeoutMs);
      signal.throwIfAborted();
      authorizeNative?.();
      const started = obj(
        await server.request(
          "thread/start",
          {
            ephemeral: true,
            cwd,
            model,
            serviceTier,
            approvalPolicy: "untrusted",
            approvalsReviewer: "user",
            sandbox: "read-only",
            environments: [],
            config,
            developerInstructions: COMPLETE_INSTRUCTIONS,
          },
          timeoutMs,
        ),
      );
      signal.throwIfAborted();
      const threadId = str(obj(started.thread).id);
      if (!threadId) throw new Error("codex did not return a thread id for completion");

      let entry!: PendingCodexComplete;
      const done = new Promise<string>((resolve, reject) => {
        entry = {
          server,
          threadId,
          turnId: null,
          messages: new Map(),
          aborted: false,
          settled: false,
          resolve: (text) => {
            if (entry.settled) return;
            entry.settled = true;
            resolve(text);
          },
          reject: (error) => {
            if (entry.settled) return;
            entry.settled = true;
            reject(error);
          },
        };
      });
      // Prevent unhandled rejection if `done` settles before we await it (e.g. server exit during turn/start).
      done.catch(() => {});
      this.#completes.set(threadId, entry);

      let timedOut = false;
      let timer: NodeJS.Timeout | undefined;
      try {
        signal.throwIfAborted();
        authorizeNative?.();
        timer = setTimeout(() => {
          timedOut = true;
          entry.reject(new Error(`codex completion timed out after ${timeoutMs} ms`));
        }, timeoutMs);
        timer.unref();
        const turnRes = obj(
          await server.request(
            "turn/start",
            {
              threadId,
              input: [{ type: "text", text: prompt, text_elements: [] }],
              model,
              effort,
              summary: "none",
              serviceTier,
              approvalPolicy: "untrusted",
              approvalsReviewer: "user",
              sandboxPolicy: { type: "readOnly", networkAccess: false },
              environments: [],
            },
            timeoutMs,
          ),
        );
        entry.turnId ??= str(obj(turnRes.turn).id);
        return await done;
      } finally {
        clearTimeout(timer);
        this.#completes.delete(threadId);
        if ((timedOut || entry.aborted) && entry.turnId && server.alive) {
          await bounded(server.request("turn/interrupt", { threadId, turnId: entry.turnId }));
        }
        if (server.alive) {
          await bounded(server.request("thread/unsubscribe", { threadId }));
        }
      }
    });
  }

  #ensureCompleteCwd(): string {
    if (!this.#completeCwd) {
      this.#completeCwd = makeTempDir("suco-codex-complete-");
    }
    return this.#completeCwd;
  }

  #removeCompleteCwd(): void {
    if (!this.#completeCwd) return;
    const dir = this.#completeCwd;
    this.#completeCwd = null;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch (error) {
      this.#options.log("codex: removing completion directory failed", error);
    }
  }

  /**
   * Builds per-thread Codex config overrides that disable shell/exec tools, web search, hooks, apps, plugins,
   * multi-agent tools, project docs, and every user-configured MCP server from `config/read` (fail-closed if
   * `config/read` fails so user MCP servers cannot silently stay enabled).
   */
  async #completeThreadConfig(
    server: CodexAppServer,
    cwd: string,
    effort: Effort | null,
    timeoutMs: number,
  ): Promise<Record<string, unknown>> {
    const readRes = obj(await server.request("config/read", { cwd, includeLayers: false }, timeoutMs));
    const mcpServers = obj(obj(readRes.config).mcp_servers);
    const config: Record<string, unknown> = {
      model_reasoning_effort: effort,
      model_reasoning_summary: "none",
      web_search: "disabled",
      project_doc_max_bytes: 0,
      include_environment_context: false,
      include_apps_instructions: false,
      "features.codex_hooks": false,
      "features.shell_tool": false,
      "features.unified_exec": false,
      "features.apps": false,
      "features.multi_agent": false,
      "features.plugins": false,
      "apps._default.enabled": false,
    };
    for (const name of Object.keys(mcpServers)) {
      config[`mcp_servers.${name}.enabled`] = false;
    }
    return config;
  }

  async #resolveCompleteOptions(options?: CompleteOptions): Promise<{
    model: string;
    effort: Effort | null;
    serviceTier: string;
  }> {
    let models = this.#models;
    const needsCatalog = !options?.model || options.effort == null;
    if (needsCatalog && models === null) {
      if (this.#detecting) {
        await this.#detecting;
        models = this.#models;
      }
      if (models === null) {
        try {
          const discovered = await this.discover();
          models = discovered.models;
        } catch (error) {
          if (!options?.model) throw error;
          this.#options.log("codex: discover failed during complete with explicit model", error);
        }
      }
    }
    const modelInfo = options?.model
      ? models?.find((m) => m.id === options.model)
      : ((models ? pickLightweightModel(models) : null) ?? undefined);
    const model = options?.model ?? modelInfo?.id;
    if (!model) throw new Error("codex has no available model for completion");
    const effort = options?.effort ?? lowestEffort(modelInfo) ?? modelInfo?.defaultEffort ?? null;
    const serviceTier = options?.speed ?? "default";
    return { model, effort, serviceTier };
  }

  /**
   * Ends the shared app-server with every command it runs (the last resort of a forced stop). Its
   * sessions are dropped without a word: the Host has already detached them. The next session starts a new one.
   */
  restart(): Promise<void> {
    this.#cancelIdleTimer();
    // One at a time: a second caller shares the first one's outcome instead of finding nothing left to end.
    this.#restarting ??= this.#restart().finally(() => {
      this.#restarting = null;
    });
    return this.#restarting;
  }

  async #restart(): Promise<void> {
    this.#cancelIdleTimer();
    this.#invalidateCatalog();
    for (const session of this.#sessions.values()) session.abandon();
    this.#sessions.clear();
    for (const [threadId, complete] of this.#completes.entries()) {
      this.#completes.delete(threadId);
      complete.reject(new Error("codex app-server restarted"));
    }
    const pendingServer = this.#server;
    this.#server = null;
    this.#liveServer = null;
    this.#serverLaunch = null;
    const server = await pendingServer?.catch(() => null);
    if (server) this.#dying.add(server);
    await this.#idleClosing;
    // An app-server a failed attempt could not end is tried again, until it is gone.
    for (const dying of this.#dying) {
      if (!(await dying.kill())) throw new Error("the codex app-server or a command it ran is still running");
      this.#dying.delete(dying);
    }
  }

  async close(): Promise<void> {
    this.#closeGeneration++;
    this.#closingAdapter = true;
    this.#cancelIdleTimer();
    const reason = new Error("codex adapter closed");
    this.#lifetime.abort(reason);
    this.#invalidateCatalog();
    for (const [threadId, complete] of this.#completes.entries()) {
      this.#completes.delete(threadId);
      complete.reject(reason);
    }
    try {
      for (const session of this.#sessions.values()) await session.close();
      const pendingServer = this.#server;
      this.#server = null;
      this.#liveServer = null;
      this.#serverLaunch = null;
      const server = await pendingServer?.catch(() => null);
      if (server) {
        this.#intentionalExits.add(server);
        await server.close();
      }
      const candidates = [...this.#candidateServers];
      this.#candidateServers.clear();
      for (const candidate of candidates) {
        this.#intentionalExits.add(candidate);
        await candidate.close().catch(() => {});
      }
      await this.#idleClosing;
    } finally {
      this.#closingAdapter = false;
      this.#removeCompleteCwd();
      this.#lifetime = new AbortController();
    }
  }

  /** Model, effort, tier and optional Cyber program to send. Validates speed tier and Cyber against the catalog. */
  resolveSelection(
    selection: ModelSelection,
    options?: { effortSource?: EffortSource; overrides?: Readonly<Record<string, Effort>> },
  ): CodexResolvedSelection {
    return resolveCodexSelection(selection, this.#models, options);
  }

  log(...parts: unknown[]): void {
    this.#options.log(...parts);
  }

  forget(threadId: string): void {
    this.#sessions.delete(threadId);
    this.#scheduleIdleCloseIfReady();
  }

  /** Tracks a closing session until it is done (see `#closing`). */
  closing(threadId: string, done: Promise<void>): void {
    this.#cancelIdleTimer();
    const tracked = done.finally(() => {
      if (this.#closing.get(threadId) === tracked) this.#closing.delete(threadId);
      this.#scheduleIdleCloseIfReady();
    });
    this.#closing.set(threadId, tracked);
  }

  #matchesServerLaunch(executable: string, launch: RuntimeLaunchSpec | null | undefined): boolean {
    const current = this.#serverLaunch;
    if (!current || current.executable !== executable) return false;
    return (
      isDeepStrictEqual(current.argsPrefix, launch?.argsPrefix ?? []) &&
      isDeepStrictEqual(current.env, launch?.env ?? {})
    );
  }

  async #startCandidateServer(
    executable: string,
    launch: RuntimeLaunchSpec | null | undefined,
    path: string,
    lifetime: AbortSignal,
  ): Promise<CodexAppServer> {
    if (this.#idleClosing) {
      await this.#idleClosing;
      lifetime.throwIfAborted();
    }
    const server = await CodexAppServer.start({
      executable,
      argsPrefix: launch?.argsPrefix,
      env: { ...process.env, PATH: path, ...launch?.env },
      processes: this.#options.processes,
      log: this.#options.log,
      clientVersion: this.#options.clientVersion,
      onRpcChange: (inFlight) => {
        if (inFlight > 0) this.#cancelIdleTimer();
        else this.#scheduleIdleCloseIfReady();
      },
    });
    if (lifetime.aborted) {
      this.#intentionalExits.add(server);
      await server.close().catch(() => {});
      lifetime.throwIfAborted();
    }
    this.#candidateServers.add(server);
    return server;
  }

  async #closeCandidateServer(server: CodexAppServer): Promise<void> {
    this.#candidateServers.delete(server);
    this.#intentionalExits.add(server);
    await server.close().catch(() => {});
  }

  #attachServer(server: CodexAppServer, holder: Promise<CodexAppServer>): void {
    this.#liveServer = server;
    // Everything is tied to this app-server: an old one still exiting must not touch a newer one's sessions.
    server.onNotification((n) => this.#route(n, server));
    server.setServerRequestHandler((request) => this.#routeRequest(request, server));
    server.onExit((reason) => {
      const intentional = this.#intentionalExits.has(server);
      if (!intentional) this.#options.log(reason);
      if (this.#server === holder) {
        this.#server = null;
        this.#serverLaunch = null;
        if (this.#liveServer === server) this.#liveServer = null;
        this.#cancelIdleTimer();
        if (!intentional) this.#invalidateCatalog();
      } else if (this.#liveServer === server) {
        this.#liveServer = null;
      }
      if (intentional) return;
      for (const session of this.#sessions.values()) {
        if (session.server === server) session.fail(reason); // fail() deletes; Map iteration allows that
      }
      for (const [threadId, complete] of this.#completes.entries()) {
        if (complete.server !== server) continue;
        this.#completes.delete(threadId);
        complete.reject(new Error(reason));
      }
    });
    this.#scheduleIdleCloseIfReady();
  }

  #ensureServer(): Promise<CodexAppServer> {
    this.#cancelIdleTimer();
    const lifetime = this.#lifetime.signal;
    if (lifetime.aborted) {
      return Promise.reject(lifetime.reason instanceof Error ? lifetime.reason : new Error("codex adapter closed"));
    }
    if (this.#server) return this.#server;
    const executable = this.#executable;
    if (!executable) return Promise.reject(new Error("codex is not available (run detect first)"));
    const launchArgsPrefix = [...(this.#launch?.argsPrefix ?? [])];
    const launchEnv = { ...this.#launch?.env };
    const waitIdleClose = this.#idleClosing;
    let starting!: Promise<CodexAppServer>;
    starting = (async () => {
      if (waitIdleClose) {
        await waitIdleClose;
        lifetime.throwIfAborted();
        if (this.#server !== starting) throw new Error("codex app-server startup cancelled");
      }
      const currentExec = this.#executable;
      if (!currentExec) throw new Error("codex is not available (run detect first)");
      const path = await this.#options.path();
      lifetime.throwIfAborted();
      const server = await CodexAppServer.start({
        executable: currentExec,
        argsPrefix: launchArgsPrefix,
        env: { ...process.env, PATH: path, ...launchEnv },
        processes: this.#options.processes,
        log: this.#options.log,
        clientVersion: this.#options.clientVersion,
        onRpcChange: (inFlight) => {
          if (inFlight > 0) this.#cancelIdleTimer();
          else this.#scheduleIdleCloseIfReady();
        },
      });
      if (lifetime.aborted || this.#server !== starting) {
        this.#intentionalExits.add(server);
        await server.close();
        lifetime.throwIfAborted();
        throw new Error("codex app-server startup superseded");
      }
      this.#attachServer(server, starting);
      return server;
    })();
    this.#server = starting;
    this.#serverLaunch = { executable, argsPrefix: launchArgsPrefix, env: launchEnv };
    starting.catch(() => {
      if (this.#server === starting) {
        this.#server = null;
        this.#serverLaunch = null;
      }
    });
    return starting;
  }

  #route(n: Notification, server: CodexAppServer): void {
    if (n.method === "account/rateLimits/updated") {
      if (server !== this.#liveServer) return;
      const quota = codexQuota(n.params.rateLimits, this.#now());
      for (const listener of this.#quotaListeners) listener(quota);
      return;
    }
    if (n.method === "mcpServer/oauthLogin/completed") {
      // May come without a threadId: each session checks whether it started that sign-in.
      for (const session of this.#sessions.values()) if (session.server === server) session.loginCompleted(n.params);
      return;
    }
    const threadId = str(n.params.threadId);
    const complete = threadId ? this.#completes.get(threadId) : undefined;
    if (complete?.server === server) {
      this.#routeCompleteNotification(complete, n);
      return;
    }
    const session = threadId ? this.#sessions.get(threadId) : undefined;
    if (session?.server === server) session.handle(n);
  }

  #routeCompleteNotification(complete: PendingCodexComplete, n: Notification): void {
    switch (n.method) {
      case "turn/started":
        complete.turnId ??= str(obj(n.params.turn).id);
        return;
      case "item/started": {
        const item = obj(n.params.item);
        const type = str(item.type);
        if (type === "agentMessage") {
          const itemId = str(item.id);
          if (itemId) {
            const existing = complete.messages.get(itemId);
            const phase = agentMessagePhaseOf(item.phase) ?? existing?.phase ?? null;
            complete.messages.set(itemId, {
              phase,
              deltas: existing?.deltas ?? "",
              completed: existing?.completed ?? null,
            });
          }
          return;
        }
        if (type !== "userMessage" && type !== "reasoning") {
          // Any tool item started despite execution-layer lockdown aborts immediately.
          complete.aborted = true;
          complete.reject(new Error(`codex completion attempted forbidden item "${type ?? "unknown"}"`));
        }
        return;
      }
      case "item/agentMessage/delta": {
        const delta = str(n.params.delta);
        if (!delta) return;
        const itemId = str(n.params.itemId) ?? "__default__";
        const existing = complete.messages.get(itemId);
        if (existing) {
          existing.deltas += delta;
        } else {
          complete.messages.set(itemId, { phase: null, deltas: delta, completed: null });
        }
        return;
      }
      case "item/completed": {
        const item = obj(n.params.item);
        if (item.type !== "agentMessage") return;
        const itemId = str(item.id) ?? "__default__";
        const text = str(item.text);
        const existing = complete.messages.get(itemId);
        const phase = agentMessagePhaseOf(item.phase) ?? existing?.phase ?? null;
        complete.messages.set(itemId, {
          phase,
          deltas: existing?.deltas ?? "",
          completed: text ?? existing?.completed ?? null,
        });
        return;
      }
      case "turn/completed": {
        const turn = obj(n.params.turn);
        const status = str(turn.status);
        if (status !== "completed") {
          const detail = turn.error ? (str(obj(turn.error).message) ?? JSON.stringify(turn.error)) : status;
          complete.reject(new Error(`codex completion ${status ?? "failed"}${detail ? `: ${detail}` : ""}`));
          return;
        }
        const text = pickCodexCompleteText(complete.messages);
        if (!text) {
          complete.reject(new Error("codex completion ended without an answer"));
          return;
        }
        complete.resolve(text);
        return;
      }
      default:
        return;
    }
  }

  #routeRequest(request: ServerRequest, server: CodexAppServer): Promise<unknown> {
    const threadId = str(request.params.threadId) ?? "";
    const complete = this.#completes.get(threadId);
    if (complete?.server === server) {
      return Promise.reject(new Error(`one-off completion thread ${threadId} does not allow ${request.method}`));
    }
    const session = this.#sessions.get(threadId);
    if (session?.server !== server)
      return Promise.reject(new Error(`no Suco session for thread ${String(request.params.threadId)}`));
    return session.handleRequest(request);
  }
}

interface PendingRequest {
  request: ServerRequest;
  resolve: (result: unknown) => void;
  settled: boolean;
  timer: NodeJS.Timeout | null;
  deadline: number | null;
  remainingMs: number | null;
  paused: boolean;
}

/** Exported for tests (a fake app-server drives it); the adapter makes them. */
export class CodexSession implements SessionRuntime {
  readonly localServices: CodexTerminals;
  readonly #commandTurns = new Map<string, string>();
  /** One Suco turn may span several native rounds of a goal. */
  readonly #runTurns = new Set<string>();
  readonly nativeThreadId: string;
  readonly goalPersists = true;
  readonly #adapter: CodexAdapter;
  readonly #server: CodexAppServer;
  /**
   * A turn handed to Codex (turn/start sent) whose end has not been reported, with its id once known (from
   * turn/start's answer or turn/started): a forced stop must not take it for none.
   */
  #handedOver: { turnId: string | null } | null = null;
  readonly #mapper: CodexThreadMapper;
  readonly #cwd: string;
  readonly #emit: (event: HarnessEvent) => void;
  readonly #pending = new Map<string, PendingRequest>();
  /** An in-flight start buffers completions until Codex supplies its login ID (null on older versions). */
  readonly #logins = new Map<string, Obj[] | string | null>();
  /** Successful sign-ins whose refreshed inventory has yet to arrive. */
  readonly #loginRefresh = new Map<string, NonNullable<McpServer["login"]>>();
  /** Monotonic sequence for `mcpServerStatus/list` so an older list finishing late never overwrites a newer one. */
  #mcpListSeq = 0;
  #mcpAppliedListSeq = 0;
  #selection: ModelSelection;
  #mode: PermissionMode;
  /** The mode of the turn handed over and not yet completed; `null` when none is. */
  #turnMode: PermissionMode | null = null;
  /** The `#turnEpoch` captured when `#turnMode` was armed; mismatching `#turnEpoch` means stop/reset intervened. */
  #turnModeEpoch: number | null = null;
  /** Optional live Host projection read so queued permission tightenings block auto-approval immediately. */
  readonly #currentPermissionMode: (() => PermissionMode | null) | undefined;
  /** True while this session was opened only for read-only inspection (e.g. MCP status) and has not started a turn. */
  #readOnlyOpen: boolean;
  /** The native turn the Host asked to stop: its end is reported once its commands are gone too. */
  #stopping: string | null = null;
  #closed = false;
  /**
   * A goal turn's end held back while Codex may start the goal's next round (`GOAL_CONTINUE_WAIT_MS`), so the
   * rounds are one turn to the Host; sent once the goal is no longer active, the wait is over, or a stop comes.
   */
  #goalEnd: { event: Extract<HarnessEvent, { type: "turn.completed" }>; timer: NodeJS.Timeout } | null = null;
  /** A goal round Codex starts after a stop ended the run is interrupted at once (until the next turn Suco starts). */
  #goalStopped = false;
  /** True while a stop between goal rounds (or before round 1) is waiting on Codex pause + turn + command checks. */
  #goalStopping = false;
  /** True once `#stopGoalWait` has confirmed the goal is no longer active on Codex. */
  #goalPauseDone = false;
  /** Late `turn.completed` held while `thread/goal/set(paused)` is still in flight so stop confirmation converges once. */
  #goalStoppedEvent: Extract<HarnessEvent, { type: "turn.completed" }> | null = null;
  /** Monotonic epoch incremented on start, stop, forceStop, or close so a stale pre-dispatch await never dispatches. */
  #turnEpoch = 0;
  /** Waits for the turn a `/goal` message's `thread/goal/set` makes Codex start (stoppable while pending). */
  #goalStart: { inputId: string; timer: NodeJS.Timeout } | null = null;
  #goalPolling = false;
  /** What goes before a side chat's first message (`SideSessionInput.preface`); `null` once it went. */
  #preface: string | null;
  readonly #nonBlockingTimeoutMs: number;
  readonly #now: () => number;
  readonly canClearEffort = true;
  #effortSource: EffortSource | undefined;
  #effortOverrides: Readonly<Record<string, Effort>> | undefined;
  #lastResolvedEffort: { effort: Effort | null; source: EffortSource } | null = null;

  constructor(
    adapter: CodexAdapter,
    server: CodexAppServer,
    threadId: string,
    input: OpenSessionInput,
    initialGoal: HarnessGoal | null = null,
    preface: string | null = null,
    options: { nonBlockingTimeoutMs?: number; now?: () => number } = {},
  ) {
    this.#preface = preface || null;
    this.#nonBlockingTimeoutMs = options.nonBlockingTimeoutMs ?? CODEX_NON_BLOCKING_TIMEOUT_MS;
    this.#now = options.now ?? Date.now;
    this.#adapter = adapter;
    this.#server = server;
    this.nativeThreadId = threadId;
    this.localServices = new CodexTerminals(server, threadId);
    this.#mapper = new CodexThreadMapper(
      threadId,
      initialGoal,
      (...parts) => this.#adapter.log(...parts),
      (name) => (this.#logins.has(name) ? "pending" : this.#loginRefresh.get(name)),
    );
    this.#cwd = input.cwd;
    this.#emit = input.onEvent;
    this.#selection = input.selection;
    this.#effortSource = input.effortSource;
    this.#effortOverrides = input.effortOverrides;
    this.#mode = input.permissionMode;
    this.#currentPermissionMode = input.currentPermissionMode;
    this.#readOnlyOpen = input.readOnly === true;
  }

  resolvedEffort(): { effort: Effort | null; source: EffortSource } | null {
    return this.#lastResolvedEffort;
  }

  async predictPrompt(nativeTurnId: string, signal: AbortSignal): Promise<string | null> {
    if (this.#closed || this.#mapper.turnId !== null) return null;
    return samplePrompt(this.#server, this.nativeThreadId, nativeTurnId, signal);
  }

  get server(): CodexAppServer {
    return this.#server;
  }

  #emitAndTrack(event: HarnessEvent): void {
    // Only completions reported to Suco end the run. Between goal rounds the
    // native completion is held, so its commands still belong to this run.
    if (event.type === "turn.completed") this.#runTurns.clear();
    if (event.type === "goal.updated") this.#adapter.rememberGoal?.(this.nativeThreadId, event.goal);
    this.#emit(event);
  }

  #scheduleGoalContinue(event: Extract<HarnessEvent, { type: "turn.completed" }>): void {
    if (this.#goalEnd) clearTimeout(this.#goalEnd.timer);
    const timer = setTimeout(() => {
      void this.#pollGoalContinue();
    }, GOAL_CONTINUE_WAIT_MS);
    timer.unref();
    this.#goalEnd = { event, timer };
  }

  #scheduleGoalStart(inputId: string): void {
    if (this.#goalStart) clearTimeout(this.#goalStart.timer);
    const timer = setTimeout(() => {
      void this.#pollGoalStart(inputId);
    }, GOAL_START_WAIT_MS);
    timer.unref();
    this.#goalStart = { inputId, timer };
  }

  async #findInProgressTurn(): Promise<{ found: true; id: string | null } | null> {
    const page = obj(
      await within(
        this.#server.request("thread/turns/list", {
          threadId: this.nativeThreadId,
          limit: 5,
          itemsView: "notLoaded",
        }),
      ),
    );
    const list = Array.isArray(page.data) ? page.data.map(obj) : [];
    const active = list.find((t) => t.status !== undefined && !TERMINAL_TURN_STATUSES.has(String(t.status)));
    return active ? { found: true, id: str(active.id) } : null;
  }

  async #hasInProgressTurn(): Promise<boolean> {
    return (await this.#findInProgressTurn()) !== null;
  }

  /**
   * Probes Codex after a pause between goal rounds: keeps the Suco turn open and stoppable while the goal is still
   * active or another turn is already running, and ends the Suco turn only once Codex confirms a terminal state.
   */
  async #pollGoalContinue(): Promise<void> {
    const held = this.#goalEnd;
    if (this.#closed || !held || this.#goalPolling) return;
    this.#goalPolling = true;
    try {
      const [goalRes, running] = await Promise.all([
        within(this.#server.request("thread/goal/get", { threadId: this.nativeThreadId })).then(obj),
        this.#hasInProgressTurn(),
      ]);
      if (this.#closed || this.#goalEnd !== held) return;
      for (const e of this.#mapper.takeGoal(goalRes.goal)) this.#emitAndTrack(e);
      if (this.#mapper.goal?.status !== "active" && !running) {
        this.#endGoalRun();
        return;
      }
      if (this.#goalEnd === held && !this.#goalStopped) this.#scheduleGoalContinue(held.event);
    } catch (error) {
      this.#adapter.log(`codex thread ${this.nativeThreadId}: polling goal continuation failed: ${message(error)}`);
      if (!this.#closed && this.#goalEnd === held && !this.#goalStopped) this.#scheduleGoalContinue(held.event);
    } finally {
      this.#goalPolling = false;
    }
  }

  /** Probes Codex when a `/goal` set has not emitted `turn/started` yet; stays stoppable while active. */
  async #pollGoalStart(inputId: string): Promise<void> {
    if (this.#closed || this.#goalStart?.inputId !== inputId || this.#mapper.turnId !== null || this.#goalPolling) {
      return;
    }
    this.#goalPolling = true;
    try {
      const [goalRes, running] = await Promise.all([
        within(this.#server.request("thread/goal/get", { threadId: this.nativeThreadId })).then(obj),
        this.#hasInProgressTurn(),
      ]);
      if (this.#closed || this.#goalStart?.inputId !== inputId || this.#mapper.turnId !== null) return;
      for (const e of this.#mapper.takeGoal(goalRes.goal)) this.#emitAndTrack(e);
      if (this.#mapper.goal?.status !== "active" && !running) {
        this.#goalStart = null;
        this.#emptyTurn(inputId);
        return;
      }
      if (this.#goalStart?.inputId === inputId && !this.#goalStopped) this.#scheduleGoalStart(inputId);
    } catch (error) {
      this.#adapter.log(`codex thread ${this.nativeThreadId}: polling goal start failed: ${message(error)}`);
      if (!this.#closed && this.#goalStart?.inputId === inputId && !this.#goalStopped) {
        this.#scheduleGoalStart(inputId);
      }
    } finally {
      this.#goalPolling = false;
    }
  }

  handle(n: Notification): void {
    if (n.method === "item/started" || n.method === "item/completed") {
      const item = obj(n.params.item);
      if (item.type === "commandExecution" && typeof item.id === "string" && typeof n.params.turnId === "string") {
        if (n.method === "item/started") this.#commandTurns.set(item.id, n.params.turnId);
        else this.#commandTurns.delete(item.id);
      }
    }
    for (const event of this.#mapper.map(n)) {
      if (event.type === "turn.started") {
        if (!this.#goalStopped || this.#goalStopping) this.#runTurns.add(event.turnId);
        if (this.#goalStart) clearTimeout(this.#goalStart.timer);
        this.#goalStart = null;
        if (this.#handedOver) this.#handedOver.turnId = event.turnId;
        if (this.#goalEnd) {
          // The goal's next round: part of the turn the Host still has running (keep `#turnMode` intact!).
          clearTimeout(this.#goalEnd.timer);
          this.#goalEnd = null;
        } else if (this.#goalStopped) {
          if (this.#goalStopping) {
            this.#stopping = event.turnId;
            if (event.inputIds.length > 0) this.#emitAndTrack(event);
            void within(
              this.#server.request("turn/interrupt", { threadId: this.nativeThreadId, turnId: event.turnId }),
            ).catch((error: unknown) => {
              this.#adapter.log(
                `codex thread ${this.nativeThreadId}: interrupting late goal round ${event.turnId} failed: ${message(error)}`,
              );
            });
            continue;
          }
          if (event.inputIds.length === 0) {
            void within(
              this.#server.request("turn/interrupt", { threadId: this.nativeThreadId, turnId: event.turnId }),
            ).catch((error: unknown) => {
              this.#adapter.log(
                `codex thread ${this.nativeThreadId}: interrupting unexpected goal round ${event.turnId} failed: ${message(error)}`,
              );
            });
            continue;
          }
        }
      }
      if (event.type === "turn.completed") {
        // Persist the actual native turn id in `anchor` so fork/rollback after multi-round goals includes every round.
        const withAnchor: Extract<HarnessEvent, { type: "turn.completed" }> = { ...event, anchor: event.turnId };
        if (this.#handedOver?.turnId === event.turnId) this.#handedOver = null;
        if (event.turnId === this.#stopping) {
          this.#stopping = null;
          this.#turnMode = null;
          this.#turnModeEpoch = null;
          this.#emitAndTrack({ type: "turn.nativeEnded", turnId: event.turnId });
          if (this.#goalStopping && !this.#goalPauseDone) {
            // Pause has not been confirmed yet: hold this completion until `#stopGoalWait` finishes verifying pause.
            this.#goalStoppedEvent = withAnchor;
            continue;
          }
          void this.#reportStopped(withAnchor);
          continue;
        }
        if (event.status === "completed" && this.#mapper.goal?.status === "active" && !this.#goalStopped) {
          // Retain `#turnMode` across goal continuation rounds so tightening permissions interrupts accurately.
          this.#emitAndTrack({ type: "turn.nativeEnded", turnId: event.turnId });
          this.#scheduleGoalContinue(withAnchor);
          continue;
        }
        this.#turnMode = null;
        this.#turnModeEpoch = null;
        this.#emitAndTrack(withAnchor);
        continue;
      }
      if (event.type === "request.resolved") {
        // Server withdrew the request: disarm its timer and settle atomically without writing a stale reply.
        this.#dropPending(event.requestId);
        this.#emitAndTrack(event);
        continue;
      }
      this.#emitAndTrack(event);
      // A goal that is no longer active ends a run waiting for its next round.
      if (event.type === "goal.updated" && event.goal?.status !== "active") this.#endGoalRun();
    }
  }

  /** Sends the held end of a goal's run (`#goalEnd`), with `status` when a stop ended it. */
  #endGoalRun(status?: "interrupted"): void {
    const held = this.#goalEnd;
    if (!held) return;
    clearTimeout(held.timer);
    this.#goalEnd = null;
    this.#turnMode = null;
    this.#turnModeEpoch = null;
    if (!this.#closed) this.#emitAndTrack(status ? { ...held.event, status, error: null } : held.event);
  }

  /** Explicitly reads the goal Codex keeps with the conversation; throws raw errors and always syncs state. */
  async readGoal(): Promise<HarnessGoal | null> {
    const result = obj(await this.#server.request("thread/goal/get", { threadId: this.nativeThreadId }));
    const events = this.#mapper.takeGoal(result.goal, true);
    if (!this.#closed) for (const event of events) this.#emitAndTrack(event);
    return this.#mapper.goal;
  }

  /** Background read on session resume: logs failures instead of failing openSession. */
  async loadGoal(): Promise<void> {
    try {
      await this.readGoal();
    } catch (error) {
      this.#adapter.log(`codex thread ${this.nativeThreadId}: reading its goal failed: ${message(error)}`);
    }
  }

  async clearGoal(): Promise<void> {
    if (!this.#goalStopping) this.#goalStopped = false;
    await this.#server.request("thread/goal/clear", { threadId: this.nativeThreadId, origin: "user" });
    // Codex says so with thread/goal/cleared too; a goal it no longer had is none either.
    for (const event of this.#mapper.takeGoal(null, true)) this.#emitAndTrack(event);
    if (this.#goalStart) {
      const { inputId, timer } = this.#goalStart;
      clearTimeout(timer);
      this.#goalStart = null;
      this.#emptyTurn(inputId);
    }
    this.#endGoalRun();
  }

  /**
   * A message's turn that Codex does not run (a goal cleared, asked about, or one Codex did not start working on):
   * started and ended at once, so the Host's queue goes on.
   */
  #emptyTurn(inputId: string, status: "completed" | "interrupted" = "completed"): void {
    this.#mapper.cancelTurn();
    this.#turnMode = null;
    this.#turnModeEpoch = null;
    this.#handedOver = null;
    const turnId = `${SYNTHETIC_GOAL_TURN_PREFIX}${inputId}`;
    this.#emitAndTrack({ type: "turn.started", turnId, inputIds: [inputId] });
    this.#emitAndTrack({ type: "turn.completed", turnId, status, error: null, usage: null, anchor: null });
  }

  /**
   * `/goal`: `/goal <objective>` syncs thread settings then sets the goal
   * and Codex starts working on it by itself; `/goal clear` ends it; `/goal` alone reads it (propagating errors).
   */
  async #goal(
    input: TurnInput,
    command: NonNullable<ReturnType<typeof parseGoalCommand>>,
    settings: { model: string; effort: string | null; serviceTier: string | null },
    epoch: number,
    onDispatched: () => void,
  ): Promise<void> {
    const goalOrigin = input.origin === "agent" || input.origin === "system" ? "automatic" : "user";
    if (command.kind === "set") {
      // Apply the current model, effort, service tier and permission mode before Codex starts the goal turn(s).
      // Kept before `onDispatched()` so a settings timeout fails cleanly without claiming a turn was handed over.
      await this.#server.request("thread/settings/update", {
        threadId: this.nativeThreadId,
        model: settings.model,
        effort: settings.effort,
        summary: CODEX_REASONING_SUMMARY,
        serviceTier: settings.serviceTier,
        ...codexPermissionOverrides(this.#turnMode ?? this.#mode, this.#cwd, settings.model, settings.effort),
      });
      // A stop, forceStop, or close arrived while settings were in flight: never dispatch `thread/goal/set`.
      if (this.#closed || this.#turnEpoch !== epoch) {
        throw new Error("turn stopped before goal was dispatched");
      }
      onDispatched();
      const result = obj(
        await this.#server.request("thread/goal/set", {
          threadId: this.nativeThreadId,
          origin: goalOrigin,
          objective: command.condition,
          status: "active",
        }),
      );
      if (this.#closed || this.#turnEpoch !== epoch) return;
      for (const event of this.#mapper.takeGoal(result.goal)) this.#emitAndTrack(event);
      // Codex started the turn already, or will; poll until active turns/goal reach a terminal state.
      if (this.#mapper.turnId === null && !this.#goalStart) {
        this.#scheduleGoalStart(input.inputId);
      }
      return;
    }
    if (command.kind === "clear") {
      await this.#server.request("thread/goal/clear", { threadId: this.nativeThreadId, origin: goalOrigin });
      for (const event of this.#mapper.takeGoal(null, true)) this.#emitAndTrack(event);
    } else {
      await this.readGoal();
    }
    this.#emptyTurn(input.inputId);
  }

  /**
   * Pauses the goal and confirms no continuation turn or background terminal is still running before reporting
   * `interrupted`. Leaving the turn open on any failure lets the Host's stop deadline escalate to `forceStop`.
   */
  async #stopGoalWait(
    fallback: Extract<HarnessEvent, { type: "turn.completed" }>,
    emptyInputId?: string,
  ): Promise<void> {
    this.#goalPauseDone = false;
    this.#goalStoppedEvent = null;
    try {
      try {
        const res = obj(
          await within(
            this.#server.request("thread/goal/set", {
              threadId: this.nativeThreadId,
              origin: "user",
              status: "paused",
            }),
          ),
        );
        if (!this.#closed) {
          for (const e of this.#mapper.takeGoal(res.goal)) this.#emitAndTrack(e);
        }
      } catch (pauseError) {
        // The goal may already have ended/cleared right as the user pressed Stop: verify before giving up.
        const current = obj(await within(this.#server.request("thread/goal/get", { threadId: this.nativeThreadId })));
        if (!this.#closed) {
          for (const e of this.#mapper.takeGoal(current.goal, true)) this.#emitAndTrack(e);
        }
        if (this.#mapper.goal?.status === "active") throw pauseError;
      }
      if (this.#closed || !this.#goalStopping) return;
      if (this.#mapper.goal?.status === "active") {
        this.#adapter.log(`codex thread ${this.nativeThreadId}: goal remained active after pause`);
        return;
      }
      // Pause is confirmed: any subsequent or already-stashed turn completion may now finish through `#reportStopped`.
      this.#goalPauseDone = true;
      if (this.#mapper.turnId !== null) {
        if (this.#stopping !== this.#mapper.turnId) {
          const liveId = this.#mapper.turnId;
          this.#stopping = liveId;
          await within(this.#server.request("turn/interrupt", { threadId: this.nativeThreadId, turnId: liveId }));
        }
        return;
      }
      const stashed = this.#goalStoppedEvent;
      if (stashed) {
        this.#goalStoppedEvent = null;
        await this.#reportStopped(stashed);
        return;
      }
      const running = await this.#findInProgressTurn();
      if (this.#closed || !this.#goalStopping) return;
      if (running) {
        if (running.id) {
          this.#stopping = running.id;
          await within(this.#server.request("turn/interrupt", { threadId: this.nativeThreadId, turnId: running.id }));
        }
        return;
      }
      if (!(await this.#endCommands(fallback.turnId))) {
        this.#adapter.log(`codex thread ${this.nativeThreadId}: commands of the stopped goal are still running`);
        return;
      }
      if (this.#closed || !this.#goalStopping || this.#mapper.turnId !== null) return;
      this.#goalStopping = false;
      this.#goalPauseDone = false;
      this.#goalStoppedEvent = null;
      this.#stopping = null;
      this.#turnMode = null;
      this.#turnModeEpoch = null;
      this.#handedOver = null;
      if (emptyInputId !== undefined) this.#emptyTurn(emptyInputId, "interrupted");
      else this.#emitAndTrack({ ...fallback, status: "interrupted", error: null });
    } catch (error) {
      this.#adapter.log(`codex thread ${this.nativeThreadId}: confirming goal stop failed: ${message(error)}`);
    }
  }

  /**
   * Codex ends an interrupted turn but leaves the commands it started running (still so in 0.172): they are
   * ended before the turn's end is reported, so a stopped turn is really stopped. When that fails the
   * end is not reported, and the Host's stop deadline goes on to `forceStop`.
   */
  async #reportStopped(event: Extract<HarnessEvent, { type: "turn.completed" }>): Promise<void> {
    if (await this.#endCommands(event.turnId)) {
      this.#goalStopping = false;
      this.#goalPauseDone = false;
      this.#goalStoppedEvent = null;
      this.#handedOver = null;
      if (!this.#closed) this.#emitAndTrack(event);
    } else {
      this.#adapter.log(`codex thread ${this.nativeThreadId}: commands of the stopped turn are still running`);
    }
  }

  /** A later interrupt must not take down a service started in a previous turn. */
  async #endCommands(turnId?: string | null): Promise<boolean> {
    try {
      const items = turnId && this.#commandTurns.size ? new Set<string>() : undefined;
      if (items) {
        for (const [id, turn] of this.#commandTurns) {
          if (turn === turnId || this.#runTurns.has(turn)) items.add(id);
        }
      }
      await this.localServices.endCommands(items);
      return true;
    } catch (error) {
      this.#adapter.log(`codex thread ${this.nativeThreadId}: ending its commands failed: ${message(error)}`);
      return false;
    }
  }

  handleRequest(request: ServerRequest): Promise<unknown> {
    const now = this.#now();
    const runtime = this.#mapper.request(request, now, this.#nonBlockingTimeoutMs);
    // Request kinds Suco does not show yet (or invalid/stale user_input) are refused rather than left hanging.
    if (!runtime) return Promise.reject(new Error(`Suco does not support ${request.method} yet`));
    if (this.#shouldAutoApproveInFullMode(request, runtime)) {
      return Promise.resolve(codexAnswer(request, { kind: "approve", scope: "once" }));
    }
    const requestId = this.#mapper.requestId(request.id);
    const nonBlocking = runtime.kind === "user_input" && !runtime.blocking;
    const deadline = nonBlocking ? (runtime.autoResolveAt ?? now + this.#nonBlockingTimeoutMs) : null;
    return new Promise((resolve) => {
      const pending: PendingRequest = {
        request,
        resolve,
        settled: false,
        timer: null,
        deadline,
        remainingMs: deadline === null ? null : Math.max(1, deadline - now),
        paused: false,
      };
      if (nonBlocking && pending.remainingMs !== null) {
        pending.timer = setTimeout(() => {
          void this.#onNonBlockingTimeout(requestId);
        }, pending.remainingMs);
        pending.timer.unref();
      }
      this.#pending.set(requestId, pending);
      this.#emit({ type: "request.opened", turnId: this.#mapper.turnId, requestId, request: runtime });
    });
  }

  /**
   * Auto-accepts Codex tool approvals that `granular` still forwards during an active `full`-access turn:
   * - plain MCP tool-call approval elicitations (`codex_approval_kind === "mcp_tool_call"`), and
   * - non-managed command execution approvals (`item/commandExecution/requestApproval`, e.g. Codex's `rm -f`
   *   heuristic), excluding `humanCommand` checkpoints, managed-network prompts, and prompts that omit `"accept"`.
   * Plain form/URL elicitations, `user_input`, and `fileChange` approvals always remain interactive.
   */
  #shouldAutoApproveInFullMode(request: ServerRequest, runtime: RuntimeRequest): boolean {
    if (runtime.kind !== "tool_approval") return false;
    const isMcpToolCall = request.method === "mcpServer/elicitation/request";
    const isCommandApproval = request.method === "item/commandExecution/requestApproval";
    if (!isMcpToolCall && !isCommandApproval) return false;
    if (
      this.#closed ||
      this.#readOnlyOpen ||
      this.#stopping !== null ||
      this.#goalStopping ||
      this.#goalStopped ||
      this.#goalEnd !== null
    ) {
      return false;
    }
    // Require an active turn started in `full`, current session mode `full`, and live Host projection `full`:
    // - tightening mid-turn (`full` -> stricter) stops auto-approving immediately even while queued behind steer/RPC;
    // - loosening mid-turn (stricter -> `full`) keeps the running turn stricter until the next turn starts;
    // - stopping before native `turnId` arrives bumps `#turnEpoch`, blocking auto-approval immediately;
    // - idle gaps between turns (`#turnMode === null`) never auto-approve late requests from older turns.
    if (this.#mode !== "full" || this.#turnMode !== "full") return false;
    if (this.#turnModeEpoch === null || this.#turnModeEpoch !== this.#turnEpoch) return false;
    if (this.#currentPermissionMode && this.#currentPermissionMode() !== "full") return false;
    const activeTurnId = this.#mapper.turnId ?? this.#handedOver?.turnId ?? null;
    if (activeTurnId === null) return false;
    if (isCommandApproval) {
      const kind = request.params.kind;
      if (kind !== undefined && kind !== "command" && kind !== "writeStdin") return false;
      if (request.params.networkApprovalContext !== undefined && request.params.networkApprovalContext !== null) {
        return false;
      }
      const decisions = request.params.availableDecisions;
      if (
        decisions !== undefined &&
        decisions !== null &&
        (!Array.isArray(decisions) || !decisions.includes("accept"))
      ) {
        return false;
      }
      const requestTurnId = str(request.params.turnId);
      if (!requestTurnId || requestTurnId !== activeTurnId) return false;
      return true;
    }
    if (request.params.turnId !== undefined && request.params.turnId !== null) {
      const requestTurnId = str(request.params.turnId);
      if (!requestTurnId || requestTurnId !== activeTurnId) return false;
    }
    return true;
  }

  /** Pauses a non-blocking `user_input` request's Host auto-resolve timer (idempotent). */
  pauseRequestAutoResolve(requestId: string): boolean {
    const pending = this.#pending.get(requestId);
    if (!pending || pending.settled || pending.deadline === null) return false;
    if (!pending.paused) {
      if (pending.timer) clearTimeout(pending.timer);
      pending.timer = null;
      pending.remainingMs = Math.max(1, pending.deadline - this.#now());
      pending.paused = true;
    }
    return true;
  }

  /** Resumes a paused non-blocking `user_input` request's auto-resolve timer after all pausing clients disconnect. */
  resumeRequestAutoResolve(requestId: string): void {
    const pending = this.#pending.get(requestId);
    if (!pending || pending.settled || !pending.paused) return;
    pending.paused = false;
    const delay = pending.remainingMs ?? this.#nonBlockingTimeoutMs;
    pending.deadline = this.#now() + delay;
    pending.timer = setTimeout(() => {
      void this.#onNonBlockingTimeout(requestId);
    }, delay);
    pending.timer.unref();
  }

  async #onNonBlockingTimeout(requestId: string): Promise<void> {
    const pending = this.#claimPending(requestId);
    if (!pending) return;
    // Synchronously commit `expired` ownership in Host BEFORE awaiting stdio write so no concurrent manual
    // `request.respond` can record `answered` while `{ answers: {} }` is in flight to Codex.
    if (!this.#closed) {
      this.#emit({ type: "request.resolved", requestId, status: "expired" });
    }
    await this.#deliverPending(pending, { answers: {} }).catch((error: unknown) => {
      this.#adapter.log(`codex thread ${this.nativeThreadId}: auto-resolving ${requestId} failed: ${message(error)}`);
    });
  }

  /** Atomically claims `requestId` so timeout, user answer, withdrawal, interrupt, and close never double-write. */
  #claimPending(requestId: string): PendingRequest | null {
    const pending = this.#pending.get(requestId);
    if (!pending || pending.settled) return null;
    pending.settled = true;
    if (pending.timer) clearTimeout(pending.timer);
    pending.timer = null;
    this.#pending.delete(requestId);
    return pending;
  }

  /** Drops a server-resolved pending request without sending a reply over stdio. */
  #dropPending(requestId: string): void {
    const pending = this.#claimPending(requestId);
    if (!pending) return;
    pending.resolve(CODEX_SERVER_REQUEST_HANDLED);
  }

  /** Writes `payload` for a claimed request via `server.reply` when available (surfacing transport write errors). */
  async #deliverPending(pending: PendingRequest, payload: unknown): Promise<void> {
    const server = this.#server as CodexAppServer & {
      reply?: (id: string | number, result: unknown) => Promise<void>;
    };
    if (typeof server.reply === "function") {
      try {
        await server.reply(pending.request.id, payload);
      } finally {
        pending.resolve(CODEX_SERVER_REQUEST_HANDLED);
      }
      return;
    }
    pending.resolve(payload);
  }

  #clearPendingTimers(): void {
    for (const pending of this.#pending.values()) {
      pending.settled = true;
      if (pending.timer) clearTimeout(pending.timer);
      pending.timer = null;
    }
    this.#pending.clear();
  }

  /** History ahead of the turn (one message for the header, one per record, one for the footer). */
  async prepareHandoff(handoff: HandoffPackage): Promise<void> {
    try {
      await this.#server.request("thread/inject_items", {
        threadId: this.nativeThreadId,
        items: codexHandoffItems(handoff),
      });
    } catch (error) {
      // Refused: nothing was added. No answer: it may have been, so the Host must not hand it to this thread again.
      if (error instanceof RpcError) throw error;
      throw new HandoffDeliveryUnknown(message(error), { cause: error });
    }
  }

  async startTurn(input: TurnInput, authorize?: () => void): Promise<void> {
    const epoch = ++this.#turnEpoch;
    const selection = this.#selection;
    const goal = input.attachments.length === 0 ? parseGoalCommand(input.text) : null;
    const isCompact = !goal && input.text.trim() === "/compact" && input.attachments.length === 0;
    const isNoEffortCommand = isCompact || (goal !== null && goal.kind !== "set");
    // `/compact` only needs `threadId`; regular turns and `/goal` resolve from an atomic catalog snapshot.
    const resolveOpts = { effortSource: this.#effortSource, overrides: this.#effortOverrides };
    const settings = isCompact
      ? null
      : this.#adapter.resolveSelectionFresh
        ? await this.#adapter.resolveSelectionFresh(selection, { requireCyber: !goal, ...resolveOpts })
        : this.#adapter.resolveSelection(selection, resolveOpts);
    if (this.#closed || this.#turnEpoch !== epoch) {
      throw new Error("turn stopped before dispatch");
    }
    // /goal accepts an objective string, so any skill references stay in the original text.
    const parts: readonly InputPart<CodexSkillHandle>[] = isCompact || goal ? [] : await this.#resolveParts(input);
    const compiledInput = isCompact || goal ? [] : this.#compileInput(input, parts, { includePreface: true });
    if (this.#closed || this.#turnEpoch !== epoch) {
      throw new Error("turn stopped before dispatch");
    }
    authorize?.();
    this.#lastResolvedEffort = isNoEffortCommand
      ? { effort: null, source: "unspecified" }
      : settings && settings.effortSource !== undefined
        ? { effort: settings.effort, source: settings.effortSource }
        : null;
    this.#runTurns.clear();
    this.#mapper.expectTurn(input.inputId);
    this.#readOnlyOpen = false;
    this.#turnMode = this.#mode;
    this.#turnModeEpoch = epoch;
    this.#goalStopped = false;
    this.#goalStopping = false;
    this.#goalPauseDone = false;
    this.#goalStoppedEvent = null;
    const handedOver = { turnId: null as string | null };
    let dispatched = false;
    const markDispatched = () => {
      // /goal can wait for thread/settings/update. A revoked grant must fail before claiming delivery.
      authorize?.();
      dispatched = true;
      this.#handedOver = handedOver;
    };
    try {
      if (goal) {
        await this.#goal(input, goal, settings!, epoch, markDispatched);
        return;
      }
      // `/compact` is Codex's own operation, not text for the model; it runs as a turn of its own.
      if (isCompact) {
        markDispatched();
        await this.#server.request("thread/compact/start", { threadId: this.nativeThreadId });
        return;
      }
      markDispatched();
      const preface = this.#preface;
      const result = await this.#server.request("turn/start", {
        threadId: this.nativeThreadId,
        input: compiledInput,
        model: settings!.model,
        effort: settings!.effort,
        summary: CODEX_REASONING_SUMMARY,
        serviceTier: settings!.serviceTier,
        ...(settings!.cyberAccessProgram ? { cyberAccessProgram: settings!.cyberAccessProgram } : {}),
        ...codexPermissionOverrides(this.#turnMode, this.#cwd, settings!.model, settings!.effort),
      });
      handedOver.turnId ??= str(obj(obj(result).turn).id);
      if (preface !== null) this.#preface = null;
    } catch (error) {
      // Only a timeout/lost answer AFTER a turn-starting request was sent may hide a running turn.
      // Pre-dispatch failures (such as `thread/settings/update` timing out) and explicit RpcErrors never started one.
      if (dispatched && !(error instanceof RpcError)) throw new TurnDeliveryUnknown(message(error), { cause: error });
      this.#mapper.cancelTurn();
      this.#turnMode = null;
      this.#turnModeEpoch = null;
      if (this.#handedOver === handedOver) this.#handedOver = null;
      throw error;
    }
  }

  async steerTurn(input: TurnInput, authorize?: () => void): Promise<void> {
    if (input.messageQuestionReply) {
      const reply = input.messageQuestionReply;
      const targetTurnId = reply.targetNativeTurnId;
      if (this.#closed || !targetTurnId || this.#mapper.turnId !== targetTurnId) {
        throw new SteerRejected("target turn is no longer active");
      }
      const encoded = formatCodexQuestionReply(reply.targetNativeItemId, reply.answers);
      authorize?.();
      this.#mapper.expectTargetedSteer(input.inputId, targetTurnId);
      try {
        await this.#server.request("turn/steer", {
          threadId: this.nativeThreadId,
          expectedTurnId: targetTurnId,
          clientUserMessageId: input.inputId,
          input: [{ type: "text", text: encoded, text_elements: [] }],
        });
      } catch (error) {
        this.#mapper.cancelTargetedSteer(input.inputId);
        // Any explicit JSON-RPC error from Codex means the targeted steer was definitely rejected.
        if (error instanceof RpcError) throw new SteerRejected(error.message);
        throw error;
      }
      return;
    }
    const turnId = this.#mapper.turnId;
    if (!turnId) throw new SteerRejected();
    let compiledInput: UserInput[];
    try {
      const parts = await this.#resolveParts(input);
      compiledInput = this.#compileInput(input, parts, { includePreface: false });
    } catch (error) {
      throw new SteerRejected(message(error));
    }
    if (this.#closed || this.#mapper.turnId !== turnId) throw new SteerRejected();
    authorize?.();
    this.#mapper.expectSteer(input.inputId);
    try {
      await this.#server.request("turn/steer", {
        threadId: this.nativeThreadId,
        expectedTurnId: turnId,
        clientUserMessageId: input.inputId,
        input: compiledInput,
      });
    } catch (error) {
      this.#mapper.cancelSteer(input.inputId);
      // The turn ended between our check and the request: the Host queues the input instead.
      if (error instanceof RpcError && error.code === INVALID_REQUEST) throw new SteerRejected(error.message);
      throw error;
    }
  }

  async interruptTurn(): Promise<void> {
    // Invalidate any pre-dispatch `startTurn` (e.g. awaiting `thread/settings/update`) so it cannot dispatch after stop.
    this.#turnEpoch++;
    for (const [requestId, pending] of this.#pending) {
      if (pending.request.method !== "item/tool/requestUserInput") continue;
      const claimed = this.#claimPending(requestId);
      if (!claimed) continue;
      void this.#deliverPending(claimed, { answers: {} }).catch(() => {});
      if (!this.#closed) this.#emit({ type: "request.resolved", requestId });
    }
    if (this.#goalEnd) {
      // Between two rounds of a goal: pause the goal, confirm no continuation started, and clean commands first.
      const held = this.#goalEnd;
      clearTimeout(held.timer);
      this.#goalEnd = null;
      this.#goalStopped = true;
      this.#goalStopping = true;
      this.#stopping = held.event.turnId;
      await this.#stopGoalWait(held.event);
      return;
    }
    if (this.#goalStart) {
      // Waiting for Codex to start the goal's first turn: pause, verify no turn started, and clean commands first.
      const { inputId, timer } = this.#goalStart;
      clearTimeout(timer);
      this.#goalStart = null;
      this.#goalStopped = true;
      this.#goalStopping = true;
      await this.#stopGoalWait(
        {
          type: "turn.completed",
          turnId: `${SYNTHETIC_GOAL_TURN_PREFIX}${inputId}`,
          status: "interrupted",
          error: null,
          usage: null,
          anchor: null,
        },
        inputId,
      );
      return;
    }
    if (this.#goalStopping) {
      const liveId = this.#mapper.turnId;
      if (!liveId) return;
      this.#stopping = liveId;
      await this.#server.request("turn/interrupt", { threadId: this.nativeThreadId, turnId: liveId });
      return;
    }
    // Before turn/started, turn/start's answer may already have named the turn.
    const turnId = this.#mapper.turnId ?? this.#handedOver?.turnId ?? null;
    if (!turnId) return; // not known yet: the Host's stop deadline goes on to forceStop
    this.#stopping = turnId;
    await this.#server.request("turn/interrupt", { threadId: this.nativeThreadId, turnId });
  }

  /**
   * The app-server is shared, so ending it is the last resort: first end the thread's commands and
   * check with Codex that the turn is no longer in progress (and no active goal can spawn another). `restart` when
   * any of those cannot be made sure of.
   */
  async forceStop(): Promise<ForceStopResult> {
    this.#turnEpoch++;
    const turnId = this.#mapper.turnId ?? this.#handedOver?.turnId ?? this.#stopping;
    try {
      if (!(await this.#endCommands(turnId))) return "restart";
      if (this.#goalStopping || this.#mapper.goal?.status === "active") {
        const goalRes = obj(await within(this.#server.request("thread/goal/get", { threadId: this.nativeThreadId })));
        if (codexGoal(goalRes.goal, this.#mapper.goal)?.status === "active") return "restart";
      }
      // Handed over without an id to check by: Codex may be running it, unless a goal stop already confirmed
      // the goal is no longer active and no turn is running.
      if (turnId === null) {
        if (this.#goalStopping) return (await this.#findInProgressTurn()) ? "restart" : "stopped";
        return this.#handedOver ? "restart" : "stopped";
      }
      const page = obj(
        await within(
          this.#server.request("thread/turns/list", {
            threadId: this.nativeThreadId,
            limit: 10,
            itemsView: "notLoaded",
          }),
        ),
      );
      const turns = (Array.isArray(page.data) ? page.data : []).map(obj);
      if (turns.some((t) => t.status !== undefined && !TERMINAL_TURN_STATUSES.has(String(t.status)))) {
        return "restart";
      }
      const turn = turns.find((t) => t.id === turnId);
      return TERMINAL_TURN_STATUSES.has(String(turn?.status)) ? "stopped" : "restart";
    } catch (error) {
      this.#adapter.log(`codex thread ${this.nativeThreadId}: checking the forced stop failed: ${message(error)}`);
      return "restart";
    } finally {
      await this.close();
    }
  }

  async respondToRequest(requestId: string, answer: RuntimeAnswer): Promise<void> {
    const pending = this.#claimPending(requestId);
    if (!pending) throw new Error(`no open request ${requestId}`);
    await this.#deliverPending(pending, codexAnswer(pending.request, answer));
  }

  /**
   * Overrides go with the next turn/start, so a turn handed over keeps the mode it started with until it
   * ends (from turn/start, before Codex even reports turn/started): the Host stops it when that is looser than
   * the user now wants.
   */
  async setPermissionMode(mode: PermissionMode): Promise<AppliedPermissionMode> {
    this.#mode = mode;
    return { current: this.#turnMode ?? mode, next: mode };
  }

  async setModel(
    selection: ModelSelection,
    options?: { effortSource?: EffortSource; effortOverrides?: Readonly<Record<string, Effort>> },
  ): Promise<void> {
    this.#adapter.resolveSelection(selection, {
      effortSource: options?.effortSource,
      overrides: options?.effortOverrides,
    }); // validates before anything changes
    this.#selection = selection;
    this.#effortSource = options?.effortSource;
    this.#effortOverrides = options?.effortOverrides;
  }

  async mcpServers(): Promise<McpServer[]> {
    return (await this.#fetchMcpServers()).servers;
  }

  async #fetchMcpServers(): Promise<{ servers: McpServer[]; applied: boolean }> {
    const seq = ++this.#mcpListSeq;
    const startPushSeq = this.#mapper.mcpPushSeq;
    const seenCursors = new Set<string>();
    const collected: Obj[] = [];
    let cursor: string | null = null;
    while (true) {
      // With a threadId this lists the thread's servers without starting new ones.
      const result = obj(
        await this.#server.request("mcpServerStatus/list", {
          threadId: this.nativeThreadId,
          detail: "toolsAndAuthOnly",
          ...(cursor !== null ? { cursor } : {}),
        }),
      );
      if (this.#closed || seq <= this.#mcpAppliedListSeq) {
        return { servers: this.#mapper.mcpServers(), applied: false };
      }
      if (!Array.isArray(result.data)) {
        throw new Error("codex mcpServerStatus/list returned invalid data");
      }
      for (const entry of result.data) collected.push(obj(entry));
      const nextCursor = str(result.nextCursor);
      if (!nextCursor) break;
      if (seenCursors.has(nextCursor)) {
        throw new Error("codex mcpServerStatus/list returned a repeated cursor");
      }
      seenCursors.add(nextCursor);
      cursor = nextCursor;
    }
    this.#mcpAppliedListSeq = seq;
    this.#loginRefresh.clear();
    return { servers: this.#mapper.replaceMcpServers(collected, startPushSeq), applied: true };
  }

  #emitMcpLoginState(server?: string): void {
    const servers = this.#mapper.mcpServers();
    if (servers.some((s) => (server === undefined ? s.login === "refresh_failed" : s.name === server))) {
      this.#emit({ type: "mcp.updated", servers });
    }
  }

  async mcpLogin(server: string): Promise<McpLoginStart> {
    if (this.#closed) throw new Error("codex session closed");
    if (this.#logins.has(server) || this.#loginRefresh.get(server) === "pending") {
      return { authorizationUrl: null, callbackExpected: false };
    }
    const early: Obj[] = [];
    this.#logins.set(server, early);
    this.#emitMcpLoginState(server);
    try {
      const result = obj(
        await this.#server.request("mcpServer/oauth/login", { name: server, threadId: this.nativeThreadId }),
      );
      if (this.#closed) throw new Error("codex session closed");
      const authorizationUrl = str(result.authorizationUrl);
      if (!authorizationUrl) throw new Error(`codex returned no authorization URL for ${server}`);
      this.#logins.set(server, str(result.loginId));
      // readline can dispatch the response and completion in one chunk, before the await resumes.
      for (const completion of early) this.loginCompleted(completion);
      return { authorizationUrl: this.#logins.has(server) ? authorizationUrl : null, callbackExpected: false };
    } catch (error) {
      if (this.#logins.get(server) === early) {
        this.#logins.delete(server);
        this.#emitMcpLoginState(server);
      }
      throw error;
    }
  }

  async mcpSubmitCallback(): Promise<void> {
    throw new Error("Codex completes MCP sign-in on its own; there is no callback to submit");
  }

  loginCompleted(params: Obj): void {
    if (this.#closed) return;
    const server = str(params.name) ?? "";
    const loginId = this.#logins.get(server);
    if (loginId === undefined) return;
    const threadId = str(params.threadId);
    if (threadId && threadId !== this.nativeThreadId) return;
    if (Array.isArray(loginId)) {
      loginId.push(params);
      return;
    }
    if (loginId && str(params.loginId) && str(params.loginId) !== loginId) return;
    this.#logins.delete(server);
    const success = params.success === true;
    if (success) this.#loginRefresh.set(server, "pending");
    else this.#emitMcpLoginState(server);
    this.#emit({
      type: "mcp.loginCompleted",
      server,
      success,
      error: success ? null : (str(params.error) ?? "sign-in failed"),
    });
    // Any list started before login completed is stale; supersede it before refreshing.
    this.#mcpAppliedListSeq = this.#mcpListSeq;
    const refreshSeq = this.#mcpListSeq + 1;
    void this.#fetchMcpServers().then(
      ({ servers, applied }) => {
        if (applied && !this.#closed) this.#emit({ type: "mcp.updated", servers });
      },
      () => {
        // A later completed login supersedes this refresh for every server in the session.
        if (this.#closed || refreshSeq <= this.#mcpAppliedListSeq || !this.#loginRefresh.size) return;
        for (const name of this.#loginRefresh.keys()) this.#loginRefresh.set(name, "refresh_failed");
        this.#emitMcpLoginState();
      },
    );
  }

  /** The adapter is ending the app-server on the Host's behalf: nothing more is reported. */
  abandon(): void {
    this.#turnEpoch++;
    this.#clearGoalTimers();
    this.#logins.clear();
    this.#loginRefresh.clear();
    this.#closed = true;
    this.#clearPendingTimers();
  }

  /** The app-server died: open requests are void, the running turn is lost. */
  fail(reason: string): void {
    if (this.#closed) return;
    this.#turnEpoch++;
    this.#clearGoalTimers();
    this.#logins.clear();
    this.#loginRefresh.clear();
    this.#clearPendingTimers();
    this.#emit({ type: "session.failed", message: reason });
    this.#closed = true;
    this.#adapter.forget(this.nativeThreadId);
  }

  /**
   * The app-server is shared, so closing a session must stop its work explicitly: a running turn would go on
   * (and keep editing files) after the Host forgot it. Interrupts it, then unsubscribes from the thread.
   */
  close(): Promise<void> {
    if (this.#closed) return Promise.resolve();
    this.#turnEpoch++;
    this.#clearGoalTimers();
    this.#logins.clear();
    this.#loginRefresh.clear();
    this.#closed = true;
    this.#adapter.forget(this.nativeThreadId);
    const done = this.#stop();
    this.#adapter.closing(this.nativeThreadId, done);
    return done;
  }

  get mcpLoginPending(): boolean {
    return this.#logins.size > 0;
  }

  get busy(): boolean {
    return !!(
      this.#mapper.turnId ||
      this.#pending.size ||
      this.mcpLoginPending ||
      this.#goalStart ||
      this.#goalEnd ||
      this.#goalStopping
    );
  }

  #clearGoalTimers(): void {
    if (this.#goalEnd) clearTimeout(this.#goalEnd.timer);
    this.#goalEnd = null;
    if (this.#goalStart) clearTimeout(this.#goalStart.timer);
    this.#goalStart = null;
    this.#goalStopping = false;
    this.#goalPauseDone = false;
    this.#goalStoppedEvent = null;
  }

  async #stop(): Promise<void> {
    // Answer what is still open so Codex is not left waiting on a client that is gone.
    for (const requestId of this.#pending.keys()) {
      const pending = this.#claimPending(requestId);
      if (!pending) continue;
      const fallback =
        pending.request.method === "item/tool/requestUserInput"
          ? { answers: {} }
          : codexAnswer(pending.request, { kind: "deny", message: null });
      void this.#deliverPending(pending, fallback).catch(() => {});
    }
    const turnId = this.#mapper.turnId;
    if (turnId) {
      await bounded(this.#server.request("turn/interrupt", { threadId: this.nativeThreadId, turnId }));
    }
    if (this.#commandTurns.size) await this.#endCommands();
    await bounded(this.#server.request("thread/unsubscribe", { threadId: this.nativeThreadId }));
  }

  async #resolveParts(input: TurnInput): Promise<readonly InputPart<CodexSkillHandle>[]> {
    if ((input.origin ?? "user") === "user" && input.parts) {
      return input.parts as readonly InputPart<CodexSkillHandle>[];
    }
    if ((input.origin ?? "user") === "user" && input.skills?.length) {
      return this.#adapter.resolveTurnParts(this.#cwd, input.text, input.skills);
    }
    return input.text.length > 0 ? [{ kind: "text", text: input.text }] : [];
  }

  #compileInput(
    input: TurnInput,
    parts: readonly InputPart<CodexSkillHandle>[],
    options: { includePreface: boolean },
  ): UserInput[] {
    const preface = options.includePreface ? this.#preface : null;
    const compiler = this.#adapter.inputCompiler ?? new CodexInputCompiler();
    return compiler.compile({
      userText: input.text,
      parts,
      envelope: {
        handoff: input.handoff,
        sidePreface: preface !== null ? [preface] : undefined,
        conflictReminder: input.conflictReminder,
        attachments: input.attachments,
      },
    });
  }
}

/** Extracts unique, valid cyber access program identifiers from `model/list`'s `availableAccessPrograms`. */
export function extractCyberPrograms(raw: unknown): string[] | undefined {
  const list = obj(raw).cyber;
  if (!Array.isArray(list)) return undefined;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const entry of list) {
    if (typeof entry !== "string") continue;
    const trimmed = entry.trim();
    if (!trimmed || trimmed.length > 64 || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out.length > 0 ? out : undefined;
}

/** Converts Codex `model/list` and `experimentalFeature/list` results into Suco's `ModelInfo[]`. */
export function parseCodexModels(modelList: unknown, featureEnabled: ReadonlyMap<string, boolean>): ModelInfo[] {
  return arr(obj(modelList).data)
    .filter((m) => m.hidden !== true)
    .map((m) => {
      const cyberPrograms = extractCyberPrograms(m.availableAccessPrograms);
      return {
        id: str(m.id) ?? str(m.model) ?? "",
        label: str(m.displayName) ?? str(m.id) ?? "",
        efforts: arr(m.supportedReasoningEfforts)
          .map((e) => str(e.reasoningEffort))
          .filter((e): e is Effort => e !== null && EFFORTS.has(e)),
        defaultEffort: EFFORTS.has(str(m.defaultReasoningEffort) ?? "") ? (m.defaultReasoningEffort as Effort) : null,
        speeds: arr(m.serviceTiers).map((t) => {
          const id = str(t.id) ?? "";
          const feature = TIER_FEATURES[id];
          const enabled = feature === undefined ? undefined : featureEnabled.get(feature);
          return {
            id,
            label: str(t.name) ?? id,
            ...(id === "priority" ? { aliases: ["fast"] } : {}),
            available: enabled ?? null,
            disabledReason: enabled === false ? `${feature}_disabled` : null,
            extraBilling: false,
          };
        }),
        isDefault: m.isDefault === true,
        ...(cyberPrograms ? { cyberPrograms } : {}),
      };
    });
}

export interface CodexResolvedSelection {
  model: string;
  effort: Effort | null;
  effortSource: EffortSource;
  serviceTier: string;
  cyberAccessProgram: string | null;
}

/** Resolves model, effort, service tier and optional Cyber program against discovered Codex models. */
export function resolveCodexSelection(
  selection: ModelSelection,
  models: readonly ModelInfo[] | null,
  options: { effortSource?: EffortSource; overrides?: Readonly<Record<string, Effort>> } = {},
): CodexResolvedSelection {
  const model = models?.find((m) => m.id === selection.model);
  const tier = selection.speed === null ? undefined : model?.speeds.find((s) => s.id === selection.speed);
  if (selection.speed !== null && model && !tier) {
    throw new Error(`${selection.model} has no speed tier "${selection.speed}"`);
  }
  // A tier the account cannot use would be dropped silently and run at standard speed.
  if (tier?.available === false) {
    throw new Error(`speed tier "${tier.id}" is not available on this account (${tier.disabledReason})`);
  }
  // An explicit effort keeps config.toml's model_reasoning_effort out of Suco's threads.
  const isAutoEffort = options.effortSource !== undefined && options.effortSource !== "explicit";
  const resolvedEffort = isAutoEffort
    ? options.overrides !== undefined
      ? resolveEffectiveDefaultEffort({
          provider: "codex",
          model: selection.model,
          resolvedModel: model?.resolvedModel,
          modelKnown: model !== undefined,
          efforts: model?.efforts ?? [],
          defaultEffort: model?.defaultEffort ?? null,
          defaultEffortSource: model?.defaultEffortSource ?? (model?.defaultEffort ? "provider_default" : null),
          overrides: options.overrides,
        })
      : selection.effort !== null && (!model || model.efforts.includes(selection.effort))
        ? { effort: selection.effort, source: options.effortSource! }
        : resolveEffectiveDefaultEffort({
            provider: "codex",
            model: selection.model,
            resolvedModel: model?.resolvedModel,
            modelKnown: model !== undefined,
            efforts: model?.efforts ?? [],
            defaultEffort: model?.defaultEffort ?? null,
            defaultEffortSource: model?.defaultEffortSource ?? (model?.defaultEffort ? "provider_default" : null),
          })
    : resolveExecutionEffort({
        explicit: selection.effort,
        modelKnown: model !== undefined,
        provider: "codex",
        model: selection.model,
        resolvedModel: model?.resolvedModel,
        efforts: model?.efforts ?? [],
        defaultEffort: model?.defaultEffort ?? null,
        defaultEffortSource: model?.defaultEffortSource ?? (model?.defaultEffort ? "provider_default" : null),
        overrides: options.overrides,
      });
  // Forward Cyber when explicitly selected (including `"standard"`) and advertised for this model/account.
  // Omitted (`undefined` / `null`) preserves Codex's automatic behavior.
  const rawCyber = selection.cyber ?? null;
  const cyberAccessProgram = rawCyber !== null && model?.cyberPrograms?.includes(rawCyber) ? rawCyber : null;
  return {
    model: selection.model,
    effort: resolvedEffort.effort,
    effortSource: resolvedEffort.source,
    serviceTier: selection.speed ?? "default",
    cyberAccessProgram,
  };
}

/**
 * Reasoning summaries asked for on every thread and turn, whatever config.toml says (codex-cli 0.174.0: `"auto"` |
 * `"concise"` | `"detailed"` | `"none"`). `auto` lets the API pick the level; checked on gpt-6-luna and gpt-6.2-sol
 * (2026-12-09), where a turn with nothing to summarize just sends no summary.
 */
export const CODEX_REASONING_SUMMARY = "auto";

/** The settings `thread/start`, `thread/resume` and `thread/fork` (a side chat's included) all start a thread with. */
export function codexThreadParams(
  input: Pick<OpenSessionInput, "cwd" | "permissionMode" | "suco">,
  settings: { model: string; effort: string | null; serviceTier: string },
): Record<string, unknown> {
  const overrides = codexPermissionOverrides(input.permissionMode, input.cwd, settings.model, settings.effort);
  return {
    cwd: input.cwd,
    model: settings.model,
    serviceTier: settings.serviceTier,
    approvalPolicy: overrides.approvalPolicy,
    approvalsReviewer: overrides.approvalsReviewer,
    sandbox: SANDBOX_MODES[overrides.sandboxPolicy.type],
    config: {
      model_reasoning_effort: settings.effort,
      model_reasoning_summary: CODEX_REASONING_SUMMARY,
      // Suco's server on top of the user's own; its tools are approved up front (no elicitation per call).
      ...(input.suco
        ? {
            "mcp_servers.suco.url": input.suco.url,
            "mcp_servers.suco.http_headers.Authorization": `Bearer ${input.suco.token}`,
            "mcp_servers.suco.default_tools_approval_mode": "approve",
          }
        : {}),
    },
    ...(input.suco ? { developerInstructions: input.suco.instructions } : {}),
  };
}

/**
 * How a side chat's thread starts: a temporary fork of the main thread, which `ephemeral` allows only
 * with `excludeTurns` (else -32600), or a new temporary thread; the thread's settings (model, tier, approval, sandbox,
 * effort) passed as for any thread.
 */
export function codexSideRequest(
  side: SideSessionInput,
  common: Record<string, unknown>,
): { method: "thread/fork" | "thread/start"; params: Record<string, unknown> } {
  return side.mainNativeId
    ? { method: "thread/fork", params: { threadId: side.mainNativeId, ...common, ephemeral: true, excludeTurns: true } }
    : { method: "thread/start", params: { ...common, ephemeral: true } };
}

/** `thread/inject_items` items for a handoff package (Responses API messages). */
export function codexHandoffItems(pkg: HandoffPackage): unknown[] {
  return [
    responseMessage("user", pkg.header),
    ...pkg.records.map((r) => responseMessage(r.role, r.text)),
    responseMessage("user", pkg.footer),
  ];
}

function responseMessage(role: "user" | "assistant", text: string) {
  return { type: "message", role, content: [{ type: role === "user" ? "input_text" : "output_text", text }] };
}

const CODEX_QUESTION_FIELD_MAX_BYTES = 512;
const CODEX_QUESTION_REPLY_OPEN = "<send_user_message_question_reply>";
const CODEX_QUESTION_REPLY_CLOSE = "</send_user_message_question_reply>";

/** Truncates `text` to at most `maxBytes` UTF-8 bytes at a valid Unicode scalar boundary. */
function truncateUtf8Bytes(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  let bytes = 0;
  let end = 0;
  while (end < text.length) {
    const codePoint = text.codePointAt(end)!;
    const charBytes = codePoint <= 0x7f ? 1 : codePoint <= 0x7ff ? 2 : codePoint <= 0xffff ? 3 : 4;
    if (bytes + charBytes > maxBytes) break;
    bytes += charBytes;
    end += codePoint > 0xffff ? 2 : 1;
  }
  return text.slice(0, end);
}

function escapeCodexModelJsonField(value: string): string {
  // Codex core scans raw message text for `$` / `@` mentions; escape model-authored JSON fields only.
  return JSON.stringify(value).replace(/\$/g, "\\u0024").replace(/@/g, "\\u0040");
}

function quoteCodexQuestion(question: string): string {
  const prefix = question.includes("$") || question.includes("@") ? "> Re: " : "> ";
  const lines = question.replace(/\r\n/g, "\n").split("\n");
  if (lines.length > 1 && lines.at(-1) === "") lines.pop();
  return lines.map((line, i) => (i === 0 ? `${prefix}${line}` : line.length > 0 ? `> ${line}` : ">")).join("\n");
}

/**
 * Formats one or more answers to Codex 0.180+ `request_user_input_async` questions using the official
 * `<send_user_message_question_reply>` JSON array envelope (matching `AnsweredQuestion` / `async_question_reply.rs`).
 * Falls back to Codex's quoted plain-text format if any `questionItemId` exceeds 512 UTF-8 bytes.
 */
export function formatCodexQuestionReply(
  nativeItemId: string,
  answers: ReadonlyArray<{ questionIndex: number; question: string; answer: string }>,
): string {
  const prepared = answers.map((entry) => ({
    questionId: JSON.stringify(["request_user_input_async", nativeItemId, entry.questionIndex]),
    question: truncateUtf8Bytes(entry.question, CODEX_QUESTION_FIELD_MAX_BYTES).replace(/[\n\r]/g, " "),
    answer: entry.answer,
  }));
  if (prepared.some((entry) => Buffer.byteLength(entry.questionId, "utf8") > CODEX_QUESTION_FIELD_MAX_BYTES)) {
    return prepared.map((entry) => `${quoteCodexQuestion(entry.question)}\n\n${entry.answer}`).join("\n\n");
  }
  const entries = prepared.map(
    (entry) =>
      `{"answer":${JSON.stringify(entry.answer)},"question":${escapeCodexModelJsonField(entry.question)},"questionItemId":${escapeCodexModelJsonField(entry.questionId)}}`,
  );
  return `${CODEX_QUESTION_REPLY_OPEN}\n[${entries.join(",")}]\n${CODEX_QUESTION_REPLY_CLOSE}`;
}

/** The JSON-RPC result Codex expects for an approval, elicitation, or `requestUserInput` answer (0.177.1). */
export function codexAnswer(request: ServerRequest, answer: RuntimeAnswer): unknown {
  if (request.method === "item/tool/requestUserInput") {
    if (answer.kind !== "user_input" || answer.action !== "submit") return { answers: {} };
    const rawQuestions = Array.isArray(request.params.questions) ? request.params.questions.map(obj) : [];
    const answers: Record<string, { answers: string[] }> = {};
    for (const q of rawQuestions) {
      const id = str(q.id);
      if (!id || !Object.hasOwn(answer.answers, id)) continue;
      const entry = answer.answers[id];
      if (!entry) continue;
      const rawOptions = Array.isArray(q.options) ? q.options.map(obj) : [];
      const isTextOnly = rawOptions.length === 0;
      const hasText = entry.text !== null && entry.text.trim() !== "";
      if (isTextOnly) {
        if (hasText) answers[id] = { answers: [`user_note: ${entry.text}`] };
        continue;
      }
      if (entry.optionIds.length === 1) {
        const optionId = entry.optionIds[0]!;
        const matched = rawOptions.find((o) => str(o.label) === optionId);
        answers[id] = { answers: [str(matched?.label) ?? optionId] };
      } else if (Boolean(q.isOther) && entry.optionIds.length === 0 && hasText) {
        answers[id] = { answers: ["None of the above", `user_note: ${entry.text}`] };
      }
    }
    return { answers };
  }
  if (request.method === "mcpServer/elicitation/request") {
    if (answer.kind === "elicitation") return { action: answer.action, content: answer.content, _meta: null };
    return answer.kind === "approve"
      ? { action: "accept", content: {}, _meta: null }
      : { action: "decline", content: null, _meta: null };
  }
  if (answer.kind === "approve") return { decision: answer.scope === "session" ? "acceptForSession" : "accept" };
  return { decision: "decline" };
}

/**
 * Picks the final answer text from per-item `agentMessage` buffers collected during a one-off Codex completion:
 * prefers the last non-empty `final_answer` item, then the last non-empty unphased item. `commentary`-only turns
 * return `""` so process narration is never written as a conversation title.
 */
export function pickCodexCompleteText(messages: ReadonlyMap<string, CompleteMessageBuffer>): string {
  let lastFinal = "";
  let lastUnphased = "";
  for (const msg of messages.values()) {
    const text = (msg.completed ?? msg.deltas).trim();
    if (!text) continue;
    if (msg.phase === "final") lastFinal = text;
    else if (msg.phase !== "commentary") lastUnphased = text;
  }
  return lastFinal || lastUnphased;
}
