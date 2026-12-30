// Grok Build harness adapter over per-session `grok --no-auto-update agent --no-leader stdio` processes.
import { randomBytes } from "node:crypto";
import { stat } from "node:fs/promises";
import { automaticTitleModel, type ModelInfo, type PermissionMode, type Quota } from "@suco/protocol";
import { StructuredHostError } from "../../errors.ts";
import type { Log } from "../../log.ts";
import type { ProcessSupervisor } from "../../processes/supervisor.ts";
import type { RuntimeLaunchSpec } from "../../runtimes/contract.ts";
import { type AcpNotification, AcpRpcError, type AcpTransport } from "../acp/jsonRpcClient.ts";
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
  ResumeUnavailable,
  type SessionRuntime,
} from "../contract.ts";
import type { DetectionResult } from "../detection.ts";
import { createCliLogin } from "../login.ts";
import { grokRuntime } from "../runtimeSpecs.ts";
import { detectGrok, discoverGrokModels, grokEnv, grokQuota, probeGrokVersion } from "./cli.ts";
import { completeGrok } from "./complete.ts";
import { connectGrok, type GrokProcessOptions } from "./connection.ts";
import { isGrokResumeUnavailableError, sanitizeGrokError, sanitizeGrokLog } from "./mapping.ts";
import { GROK_PERMISSION_POLICIES } from "./permissions.ts";
import type { GrokMcpServerHttp, GrokSessionOpenResult } from "./protocol.ts";
import { GrokSession, type GrokSessionHost } from "./session.ts";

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

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

async function isExistingDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

export interface GrokAdapterOptions {
  processes: ProcessSupervisor;
  log: Log;
  path: () => Promise<string>;
  clientVersion: string;
  now?: () => number;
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

  readonly #options: GrokAdapterOptions;
  readonly #now: () => number;
  readonly #sessions = new Set<GrokSession>();
  readonly #sessionsByNativeId = new Map<string, GrokSession>();
  readonly #closing = new Map<string, Promise<void>>();
  readonly #opening = new Set<Promise<void>>();
  readonly #openingResumes = new Set<string>();
  readonly #commands = new Map<AbortController, Promise<unknown>>();
  readonly #failedTitleStops = new Set<AcpTransport>();
  #executable: string | null;
  #launch: RuntimeLaunchSpec | null | undefined;
  #ready: boolean;
  #models: ModelInfo[] | null = null;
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
    this.#launch = options?.launch;
    this.#ready = status.state === "ready";
    this.#executable = executable;
    return status;
  }

  async discover(): Promise<ProviderDiscovery> {
    if (!this.#ready) throw new Error("Grok Build is not ready (run detect first)");
    const executable = this.#executable ?? (this.#options.transportFactory ? "grok" : null);
    if (!executable) throw new Error("Grok Build is not available (run detect first)");
    const epoch = ++this.#catalogEpoch;
    const path = await this.#options.path();
    const env = { ...grokEnv(path), ...this.#launch?.env };
    const { client } = await connectGrok({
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
    });
    let discoveryError: unknown;
    let models: ModelInfo[] = [];
    try {
      models = await discoverGrokModels(client);
    } catch (error) {
      discoveryError = error;
      throw error;
    } finally {
      await client.close().catch((closeErr: unknown) => {
        this.#options.log("grok: closing discovery connection failed", closeErr);
        if (!discoveryError) throw closeErr;
      });
    }
    if (this.#catalogEpoch === epoch) this.#models = models;
    return { models, commands: null, plugins: null };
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
    const commands = Promise.allSettled(this.#commands.values());
    for (const controller of this.#commands.keys())
      controller.abort(new NonRetryableCompletionError("Grok adapter closed"));
    const retained = [...this.#failedTitleStops];
    const inFlight = [...this.#opening];
    const sessions = [...this.#sessions];
    const closingWaits = [...this.#closing.values()];
    const results = await Promise.allSettled([
      commands,
      ...retained.map(async (proc) => {
        await proc.close();
        this.#failedTitleStops.delete(proc);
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
