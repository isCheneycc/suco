import { antigravityRuntime } from "../runtimeSpecs.ts";
// Antigravity harness adapter over one shared `agy acp` process.
import type { DetectionResult } from "../detection.ts";
import {
  antigravityCommands,
  AntigravityInputCompiler,
  AntigravitySkillDiscovery,
  type AntigravitySkillHandle,
} from "./skills.ts";
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { realpath } from "node:fs/promises";
import type { InputPart } from "../../skills/contract.ts";
import { resolveMentionsWithDiscovery, SkillResolutionError } from "../../skills/resolver.ts";
import {
  Effort,
  type EffortSource,
  formatHostTurnError,
  HOST_TURN_ERROR_CODES,
  type McpLoginStart,
  type McpServer,
  type MessageSkillMention,
  type ModelInfo,
  type ModelSelection,
  type NativeCommand,
  type PermissionMode,
  type Quota,
  type RuleFile,
  type RuntimeAnswer,
  UnsupportedEffortError,
} from "@suco/protocol";
import { StructuredHostError } from "../../errors.ts";
import { makeTempDir } from "../../temp.ts";
import type { Log } from "../../log.ts";
import type { ProcessSupervisor } from "../../processes/supervisor.ts";
import { antigravityRuleFiles } from "../../rules/files.ts";
import {
  type AppliedPermissionMode,
  type CliVersionProbe,
  type CompleteOptions,
  type ForceStopResult,
  type CliDetectionOptions,
  type HarnessAdapter,
  type HarnessCapabilities,
  type HarnessEvent,
  lowestEffort,
  type OpenSessionInput,
  pickLightweightModel,
  type ProviderDiscovery,
  ResumeUnavailable,
  type RuleFileInput,
  type SessionRuntime,
  SteerRejected,
  type TurnInput,
} from "../contract.ts";
import { antigravityCommand } from "./commands.ts";
import { createCliLogin } from "../login.ts";
import { atLeastAsStrict } from "../permissions.ts";
import {
  ACP_SERVER_REQUEST_HANDLED,
  type AcpTransportFactory,
  AcpRpcError,
  AntigravityAcpClient,
  cleanAntigravityEnv,
} from "./acpClient.ts";
import { detectAntigravity, discoverAntigravity, probeAntigravityVersion, readAntigravityQuota } from "./cli.ts";
import {
  acpModeForPermission,
  AntigravitySessionMapper,
  type AntigravityUserInputMeta,
  encodeAntigravityGenericElicitationAnswer,
  encodeAntigravityUserInputAnswer,
  isAskQuestionToolCall,
  isAuthError,
  isChecklistStepToolCall,
  isReadOnlyToolCall,
  isResumeUnavailableError,
  isSucoMcpToolCall,
  mergeAcpUsage,
  parseAntigravityElicitation,
  permissionRuntimeRequest,
  pickAllowOnceOptionId,
  pickPermissionOptionId,
  pickRejectOnceOptionId,
  pickSingleAllowOptionId,
} from "./mapping.ts";
import {
  ACP_ERROR_CODES,
  type AcpMcpServerHttp,
  type AcpNotification,
  type AcpPromptContentBlock,
  type AcpServerRequest,
  type AcpTurnUsage,
  type AntigravitySessionMeta,
  type ElicitationCreateParams,
  type ElicitationCreateResult,
  type JsonRpcId,
  type RequestPermissionParams,
  type RequestPermissionResult,
  type SessionOpenResult,
  type SessionPromptResult,
} from "./protocol.ts";

const CLOSE_CALL_TIMEOUT_MS = 3_000;
const FORCE_STOP_WAIT_MS = 2_000;
const COMPLETE_TIMEOUT_MS = 30_000;
const DEFAULT_LIGHTWEIGHT_MODEL = "gemini-4-hydrogen";
const COMPLETE_SYSTEM_APPEND = "Reply with plain text only. Do not call any tools.";
const MCP_STATUS_UNSUPPORTED = "Antigravity ACP 暂不支持查询实时 MCP 服务状态，请在终端运行 agy 后使用 /mcp 查看";
const MCP_LOGIN_HINT = "请在终端运行 agy 后使用 /mcp 登录该服务";

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

async function within<T>(call: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      call,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms} ms`)), ms);
        timer.unref();
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function bounded(call: Promise<unknown>, ms = CLOSE_CALL_TIMEOUT_MS): Promise<void> {
  await within(call, ms, "close").catch(() => {});
}

export interface AntigravityAdapterOptions {
  processes: ProcessSupervisor;
  log: Log;
  path: () => Promise<string>;
  clientVersion: string;
  now?: () => number;
  logFile?: string;
  /** Override the passive skill roots in isolated tests. */
  home?: string;
  /** Optional custom ACP transport factory for tests. */
  transportFactory?: AcpTransportFactory;
  /** Optional CLI override for tests (skips real `agy` CLI detection/discovery). */
  executableOverride?: string;
  /** Optional timeout override for one-off `complete()` calls (defaults to 30_000 ms). */
  completeTimeoutMs?: number;
}

interface PendingAcpComplete {
  client: AntigravityAcpClient;
  sessionId: string;
  chunks: string[];
  supportsThoughtLevel: boolean | null;
  reject: (error: Error) => void;
}

export class AntigravityAdapter implements HarnessAdapter {
  readonly runtime;
  readonly login;
  readonly provider = "antigravity" as const;
  readonly displayName = "Antigravity";
  setup = {
    install: "curl -fsSL https://antigravity.google/cli/install.sh | bash",
    login: "",
    upgrade: "",
  };
  readonly capabilities: HarnessCapabilities = {
    steer: true,
    planMode: true,
    contextBreakdown: false,
    promptSuggestions: false,
    ultracode: false,
    directGoalClear: false,
    accent: "foreground",
    mcpStatus: false,
    mcpStatusHint: "暂不支持实时查询，可在终端运行 agy 后使用 /mcp 查看",
    mcpStatusHintCode: "antigravity_acp_unsupported",
    nativeModes: {
      plan: "plan",
      ask: "default",
      auto: "accept-edits",
      review: "auto",
      full: "default (会话内自动批准)",
    },
    nativeModeDescriptors: {
      full: { mode: "default", noteCode: "session_auto_approve" },
    },
  };
  readonly skillDiscovery: AntigravitySkillDiscovery;
  readonly inputCompiler = new AntigravityInputCompiler();

  readonly #options: AntigravityAdapterOptions;
  readonly #now: () => number;
  readonly #completeTimeoutMs: number;
  readonly #sessions = new Map<string, AntigravitySession>();
  readonly #completes = new Map<string, PendingAcpComplete>();
  /** Buffers `session/update` frames that arrive in the same read chunk as `session/new`/`resume`/`fork`, scoped per client instance. */
  readonly #earlyUpdates = new WeakMap<AntigravityAcpClient, Map<string, AcpNotification[]>>();
  readonly #closing = new Map<string, Promise<void>>();
  readonly #quotaListeners = new Set<(quota: Quota) => void>();
  private readonly commandListeners = new Set<(commands: NativeCommand[]) => void>();
  readonly #dying = new Set<AntigravityAcpClient>();
  #executable: string | null;
  #configuredPath: string | null = null;
  #version: string | null = null;
  #ready = false;
  #completeCwd: string | null = null;
  // Completions that are still opening have no session id in #completes yet.
  #openingCompletions = new AbortController();
  #client: Promise<AntigravityAcpClient> | null = null;
  #restarting: Promise<void> | null = null;
  #models: ModelInfo[] | null = null;
  private discoverEpoch = 0;
  constructor(options: AntigravityAdapterOptions) {
    this.#options = options;
    this.login = createCliLogin(options.processes, { shellPath: options.path, environment: cleanAntigravityEnv });
    this.runtime = antigravityRuntime({ ...options, now: options.now ?? Date.now });
    this.#now = options.now ?? Date.now;
    this.#completeTimeoutMs = options.completeTimeoutMs ?? COMPLETE_TIMEOUT_MS;
    this.#executable = options.executableOverride ?? null;
    this.#ready = Boolean(options.executableOverride || options.transportFactory);
    this.skillDiscovery = new AntigravitySkillDiscovery({
      home: options.home,
      readSessionCommands: (cwd, nativeThreadId) => {
        const session = this.#sessions.get(nativeThreadId);
        return session && session.cwd === cwd ? session.commands : null;
      },
      waitSessionCommands: (cwd, nativeThreadId, timeoutMs) => {
        const session = this.#sessions.get(nativeThreadId);
        return session && session.cwd === cwd ? session.waitForAvailableCommands(timeoutMs) : Promise.resolve(false);
      },
    });
  }

  notifySessionCommandsChanged(cwd: string, nativeThreadId: string): void {
    this.skillDiscovery.notifyInvalidated({ cwd, nativeThreadId });
  }

  ruleFiles(input: RuleFileInput): Promise<RuleFile[]> {
    return antigravityRuleFiles(input);
  }

  executable(): string | null {
    return this.#executable;
  }

  /** Leading slash commands stay in block 0 while handoff context follows in a trailing context block. */
  acceptsHandoff(_text: string): boolean {
    return true;
  }

  onCommandsChanged(listener: (commands: NativeCommand[]) => void): () => void {
    this.commandListeners.add(listener);
    return () => this.commandListeners.delete(listener);
  }

  probeVersion(): Promise<CliVersionProbe> {
    return probeAntigravityVersion(
      {
        processes: this.#options.processes,
        log: this.#options.log,
        path: this.#options.path,
        now: this.#now,
      },
      this.#configuredPath,
    );
  }

  async detect(options?: CliDetectionOptions): Promise<DetectionResult> {
    const { status, executable } = await detectAntigravity(
      {
        processes: this.#options.processes,
        log: this.#options.log,
        path: this.#options.path,
        now: this.#now,
      },
      options?.launch?.command,
    );
    const resolved = executable ? await realpath(executable).catch(() => executable) : null;
    const version = "version" in status ? status.version : null;
    this.discoverEpoch++;
    this.#models = null;
    if (this.#client && (executable !== this.#executable || (version && version !== this.#version))) {
      try {
        await options?.beforeSwitch?.();
      } catch (error) {
        this.#ready = false;
        return { state: "error", message: String(error), at: this.#now() };
      }
    }
    this.setup = {
      install: this.setup.install,
      login: executable ? (antigravityCommand(executable, "login") ?? "") : "",
      upgrade: executable && resolved ? (antigravityCommand(executable, "update", resolved) ?? "") : "",
    };
    this.#version = version;
    this.#ready = status.state === "ready";
    this.#configuredPath = options?.launch?.source === "system" ? null : (options?.launch?.command ?? null);
    this.#executable = executable;
    return status;
  }

  async discover(): Promise<ProviderDiscovery> {
    const executable = this.#executable;
    if (!executable) throw new Error("antigravity is not available (run detect first)");
    const epoch = ++this.discoverEpoch;
    // Publish passive global user skills immediately without waiting for slow `agy models` / `agy plugin list`.
    const passivePromise = antigravityCommands(null, () => null, this.#options.home)
      .then((res) => {
        if (this.discoverEpoch === epoch) {
          for (const listener of this.commandListeners) listener(res.commands);
        }
        return res.commands;
      })
      .catch(() => [] as NativeCommand[]);
    const [discovery, passiveCommands] = await Promise.all([
      discoverAntigravity(
        {
          processes: this.#options.processes,
          log: this.#options.log,
          path: this.#options.path,
          now: this.#now,
        },
        executable,
      ),
      passivePromise,
    ]);
    if (this.discoverEpoch === epoch) this.#models = discovery.models;
    return { ...discovery, commands: passiveCommands };
  }

  async commandsForDirectory(cwd: string | null, nativeThreadId?: string) {
    return antigravityCommands(
      cwd,
      () => {
        // ACP can announce, replace or clear the session's catalog while metadata is being read.
        const session = nativeThreadId ? this.#sessions.get(nativeThreadId) : undefined;
        return session && session.cwd === cwd ? session.commands : null;
      },
      this.#options.home,
    );
  }

  /**
   * Resolves explicitly selected skill mentions against Antigravity's live workspace + ACP session catalog
   * into ordered `InputPart<AntigravitySkillHandle>[]` for `AntigravityInputCompiler`.
   */
  async resolveTurnParts(
    cwd: string,
    nativeThreadId: string,
    text: string,
    mentions: readonly MessageSkillMention[] | undefined,
  ): Promise<InputPart<AntigravitySkillHandle>[]> {
    const resolved = await resolveMentionsWithDiscovery<AntigravitySkillHandle>(
      this.skillDiscovery,
      { cwd, nativeThreadId, home: this.#options.home, fresh: true },
      text,
      mentions,
    );
    if (!resolved.ok) throw new SkillResolutionError(resolved.error, resolved.failureKind);
    return resolved.parts;
  }

  async readQuota(): Promise<Quota> {
    const executable = this.#executable;
    if (!executable) {
      return {
        state: "unavailable",
        message: "antigravity is not available (run detect first)",
        updatedAt: this.#now(),
      };
    }
    return readAntigravityQuota(
      {
        processes: this.#options.processes,
        log: this.#options.log,
        path: this.#options.path,
        now: this.#now,
      },
      executable,
    );
  }

  onQuotaChanged(listener: (quota: Quota) => void): () => void {
    this.#quotaListeners.add(listener);
    return () => this.#quotaListeners.delete(listener);
  }

  async openSession(input: OpenSessionInput): Promise<SessionRuntime> {
    if (input.resume) await this.#closing.get(input.resume);
    if (input.side?.mainNativeId) await this.#closing.get(input.side.mainNativeId);
    await this.#restarting?.catch(() => {});
    input.authorizeNative?.();

    const client = await this.#ensureClient();
    input.authorizeNative?.();
    const mcpServers: AcpMcpServerHttp[] = input.suco
      ? [
          {
            type: "http",
            name: "suco",
            url: input.suco.url,
            headers: [{ name: "Authorization", value: `Bearer ${input.suco.token}` }],
          },
        ]
      : [];
    const meta: AntigravitySessionMeta | undefined = input.suco
      ? {
          antigravity: {
            eagerMcpServers: ["suco"],
            ...(input.suco.instructions ? { systemPrompt: { append: input.suco.instructions } } : {}),
          },
        }
      : undefined;

    let openResult: SessionOpenResult;
    if (input.side) {
      if (input.side.mainNativeId) {
        try {
          openResult = await client.request<SessionOpenResult>("session/fork", {
            sessionId: input.side.mainNativeId,
            cwd: input.cwd,
            mcpServers: [],
          });
        } catch (error) {
          if (error instanceof AcpRpcError) {
            throw new ResumeUnavailable(errorMessage(error), { cause: error });
          }
          throw error;
        }
      } else {
        openResult = await client.request<SessionOpenResult>("session/new", {
          cwd: input.cwd,
          mcpServers: [],
        });
      }
    } else if (input.resume) {
      try {
        openResult = await client.request<SessionOpenResult>("session/resume", {
          sessionId: input.resume,
          cwd: input.cwd,
          mcpServers,
          ...(meta ? { _meta: meta } : {}),
        });
      } catch (error) {
        if (error instanceof AcpRpcError && isResumeUnavailableError(error.code, error.rpcMessage)) {
          throw new ResumeUnavailable(errorMessage(error), { cause: error });
        }
        throw error;
      }
    } else {
      openResult = await client.request<SessionOpenResult>("session/new", {
        cwd: input.cwd,
        mcpServers,
        ...(meta ? { _meta: meta } : {}),
      });
    }

    const sessionId = openResult?.sessionId ?? input.resume;
    if (!sessionId) throw new Error("antigravity did not return a session id");

    const session = new AntigravitySession(this, client, sessionId, input, openResult);
    this.#sessions.set(sessionId, session);
    const clientEarly = this.#earlyUpdates.get(client);
    const early = clientEarly?.get(sessionId);
    if (early) {
      clientEarly!.delete(sessionId);
      for (const notification of early) session.handleNotification(notification);
    }
    try {
      await session.initializeSettings(
        input.selection,
        input.permissionMode,
        input.effortSource,
        input.authorizeNative,
      );
    } catch (error) {
      this.#sessions.delete(sessionId);
      await bounded(client.request("session/close", { sessionId }));
      throw error;
    }
    return session;
  }

  /**
   * One short plain-text answer over the shared `agy acp` process with no MCP servers, plan mode, and hard-denied
   * permission callbacks. Picks the lightest model (`gemini-4-hydrogen` fallback) and lowest effort when omitted.
   */
  async complete(prompt: string, options?: CompleteOptions): Promise<string> {
    const { signal } = this.#openingCompletions;
    await this.#restarting?.catch(() => {});
    signal.throwIfAborted();
    const client = await this.#ensureClient();
    signal.throwIfAborted();
    const timeoutMs = this.#completeTimeoutMs;
    const deadline = Date.now() + timeoutMs;
    const remainingMs = () => Math.max(1, deadline - Date.now());

    const picked = options?.model
      ? this.modelInfo(options.model)
      : (pickLightweightModel(this.#models ?? []) ?? undefined);
    const model = options?.model ?? picked?.id ?? DEFAULT_LIGHTWEIGHT_MODEL;
    const isNoEffort = model.startsWith("gemini-pro-orchestrator") || (picked ? picked.efforts.length === 0 : false);
    const effort: Effort | null = isNoEffort ? null : (options?.effort ?? lowestEffort(picked) ?? "low");

    const cwd = this.#ensureCompleteCwd();
    const openResult = await client.request<SessionOpenResult>(
      "session/new",
      {
        cwd,
        mcpServers: [],
        _meta: {
          antigravity: {
            systemPrompt: {
              append: COMPLETE_SYSTEM_APPEND,
            },
          },
        },
      },
      remainingMs(),
    );
    signal.throwIfAborted();
    const sessionId = openResult?.sessionId;
    if (!sessionId) throw new Error("antigravity did not return a session id for completion");

    let rejectExit!: (error: Error) => void;
    const exited = new Promise<never>((_, reject) => {
      rejectExit = reject;
    });
    exited.catch(() => {});

    const entry: PendingAcpComplete = {
      client,
      sessionId,
      chunks: [],
      supportsThoughtLevel: null,
      reject: rejectExit,
    };
    this.#syncCompleteConfigOptions(entry, openResult.configOptions);
    this.#completes.set(sessionId, entry);

    // Drain any early updates that arrived in the same stdout chunk right after `session/new`.
    const clientEarly = this.#earlyUpdates.get(client);
    const early = clientEarly?.get(sessionId);
    if (early) {
      clientEarly!.delete(sessionId);
      for (const notification of early) this.#handleCompleteNotification(entry, notification);
    }

    let promptStarted = false;
    let timer: NodeJS.Timeout | undefined;
    try {
      const timeoutPromise = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          if (promptStarted && client.alive) {
            client.notify("session/cancel", { sessionId });
          }
          reject(new Error(`antigravity completion timed out after ${timeoutMs} ms`));
        }, remainingMs());
        timer.unref();
      });
      timeoutPromise.catch(() => {});

      const race = <T>(work: Promise<T>): Promise<T> => {
        work.catch(() => {});
        return Promise.race([work, exited, timeoutPromise]);
      };

      const modelRes = await race(
        client.request<{ configOptions?: SessionOpenResult["configOptions"] }>(
          "session/set_config_option",
          { sessionId, configId: "model", value: model },
          remainingMs(),
        ),
      );
      if (Array.isArray(modelRes?.configOptions)) {
        this.#syncCompleteConfigOptions(entry, modelRes.configOptions);
      }

      if (effort !== null && entry.supportsThoughtLevel !== false) {
        try {
          await race(
            client.request(
              "session/set_config_option",
              { sessionId, configId: "thought_level", value: effort },
              remainingMs(),
            ),
          );
        } catch (error) {
          if (
            options?.effort == null &&
            error instanceof AcpRpcError &&
            error.code === ACP_ERROR_CODES.INVALID_PARAMS
          ) {
            this.#options.log(`antigravity: ignoring unsupported default thought_level for ${model} during complete`);
          } else {
            throw error;
          }
        }
      }

      await race(client.request("session/set_mode", { sessionId, modeId: "plan" }, remainingMs()));

      promptStarted = true;
      const result = await race(
        client.request<SessionPromptResult>(
          "session/prompt",
          { sessionId, prompt: [{ type: "text", text: prompt }] },
          0,
        ),
      );
      if (result?.stopReason === "cancelled" || result?.stopReason === "refusal") {
        throw new Error(`antigravity completion stopped with ${result.stopReason}`);
      }
      const text = entry.chunks.join("").trim();
      if (!text) throw new Error("antigravity completion ended without an answer");
      return text;
    } finally {
      clearTimeout(timer);
      this.#completes.delete(sessionId);
      this.#earlyUpdates.get(client)?.delete(sessionId);
      if (client.alive) {
        await bounded(client.request("session/close", { sessionId }));
      }
    }
  }

  #ensureCompleteCwd(): string {
    if (!this.#completeCwd) {
      this.#completeCwd = makeTempDir("suco-agy-complete-");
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
      this.#options.log("antigravity: removing completion directory failed", error);
    }
  }

  #syncCompleteConfigOptions(
    entry: PendingAcpComplete,
    configOptions: SessionOpenResult["configOptions"] | undefined,
  ): void {
    if (!Array.isArray(configOptions)) return;
    const thought = configOptions.find((opt) => opt.id === "thought_level" || opt.category === "thought_level");
    if (!thought) {
      entry.supportsThoughtLevel = false;
      return;
    }
    entry.supportsThoughtLevel = !Array.isArray(thought.options) || thought.options.length > 0;
  }

  #handleCompleteNotification(entry: PendingAcpComplete, n: AcpNotification): void {
    if (n.method !== "session/update") return;
    const update = n.params.update as Record<string, unknown> | undefined;
    if (!update) return;
    if (update.sessionUpdate === "config_option_update" && Array.isArray(update.configOptions)) {
      this.#syncCompleteConfigOptions(entry, update.configOptions as SessionOpenResult["configOptions"]);
      return;
    }
    if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
      if (entry.client.alive) {
        entry.client.notify("session/cancel", { sessionId: entry.sessionId });
      }
      entry.reject(new Error(`antigravity completion attempted forbidden tool "${String(update.name ?? "unknown")}"`));
      return;
    }
    if (update.sessionUpdate === "agent_message_chunk") {
      const content = update.content as { text?: unknown } | undefined;
      if (typeof content?.text === "string" && content.text) {
        entry.chunks.push(content.text);
      }
    }
  }

  restart(): Promise<void> {
    this.#restarting ??= this.#restart().finally(() => {
      this.#restarting = null;
    });
    return this.#restarting;
  }

  async #restart(): Promise<void> {
    for (const session of this.#sessions.values()) session.abandon();
    this.#sessions.clear();
    for (const [sessionId, complete] of this.#completes.entries()) {
      this.#completes.delete(sessionId);
      complete.reject(new Error("agy acp process restarted"));
    }
    const client = await this.#client?.catch(() => null);
    this.#client = null;
    if (client) this.#dying.add(client);
    for (const dying of this.#dying) {
      if (!(await dying.kill())) {
        throw new Error("the agy acp process or a command it ran is still running");
      }
      this.#dying.delete(dying);
    }
  }

  async close(): Promise<void> {
    const reason = new Error("antigravity adapter closed");
    this.#openingCompletions.abort(reason);
    for (const [sessionId, complete] of this.#completes.entries()) {
      this.#completes.delete(sessionId);
      complete.reject(reason);
    }
    try {
      for (const session of this.#sessions.values()) await session.close();
      const client = await this.#client?.catch(() => null);
      this.#client = null;
      await client?.close();
    } finally {
      this.#removeCompleteCwd();
      this.#openingCompletions = new AbortController();
    }
  }

  modelInfo(modelId: string): ModelInfo | undefined {
    return this.#models?.find((m) => m.id === modelId);
  }

  forget(sessionId: string): void {
    this.#sessions.delete(sessionId);
  }

  closing(sessionId: string, done: Promise<void>): void {
    const tracked = done.finally(() => {
      if (this.#closing.get(sessionId) === tracked) this.#closing.delete(sessionId);
    });
    this.#closing.set(sessionId, tracked);
  }

  log(...parts: unknown[]): void {
    this.#options.log(...parts);
  }

  #ensureClient(): Promise<AntigravityAcpClient> {
    if (!this.#ready) return Promise.reject(new Error("antigravity is not ready (run detect first)"));
    if (this.#client) return this.#client;
    const executable = this.#executable;
    if (!executable && !this.#options.transportFactory) {
      return Promise.reject(new Error("antigravity is not available (run detect first)"));
    }
    const starting = (async () => {
      const path = await this.#options.path();
      const client = await AntigravityAcpClient.start({
        executable: executable ?? "agy",
        env: cleanAntigravityEnv(path),
        processes: this.#options.processes,
        log: this.#options.log,
        clientVersion: this.#options.clientVersion,
        ...(this.#options.logFile ? { logFile: this.#options.logFile } : {}),
        ...(this.#options.transportFactory ? { transportFactory: this.#options.transportFactory } : {}),
      });
      client.onNotification((n) => this.#routeNotification(n, client));
      client.setServerRequestHandler((req) => this.#routeRequest(req, client));
      client.onExit((reason) => {
        this.#options.log(reason);
        if (this.#client === starting) this.#client = null;
        for (const session of this.#sessions.values()) {
          if (session.client === client) session.fail(reason);
        }
        for (const [sessionId, complete] of this.#completes.entries()) {
          if (complete.client !== client) continue;
          this.#completes.delete(sessionId);
          complete.reject(new Error(reason));
        }
      });
      return client;
    })();
    this.#client = starting;
    starting.catch(() => {
      if (this.#client === starting) this.#client = null;
    });
    return starting;
  }

  #routeNotification(n: AcpNotification, client: AntigravityAcpClient): void {
    if (n.method !== "session/update") return;
    const sessionId = typeof n.params.sessionId === "string" ? n.params.sessionId : null;
    if (!sessionId) return;
    const session = this.#sessions.get(sessionId);
    if (session?.client === client) {
      session.handleNotification(n);
      return;
    }
    const complete = this.#completes.get(sessionId);
    if (complete?.client === client) {
      this.#handleCompleteNotification(complete, n);
      return;
    }
    // Buffer updates arriving in the same stdout chunk right after session/new|resume|fork before openSession resumes.
    let clientEarly = this.#earlyUpdates.get(client);
    if (!clientEarly) {
      clientEarly = new Map();
      this.#earlyUpdates.set(client, clientEarly);
    }
    if (clientEarly.size >= 32 && !clientEarly.has(sessionId)) {
      const oldest = clientEarly.keys().next().value;
      if (oldest !== undefined) clientEarly.delete(oldest);
    }
    const queue = clientEarly.get(sessionId) ?? [];
    if (queue.length < 32) {
      queue.push(n);
      clientEarly.set(sessionId, queue);
    }
  }

  #routeRequest(request: AcpServerRequest, client: AntigravityAcpClient): Promise<unknown> {
    const sessionId = typeof request.params.sessionId === "string" ? request.params.sessionId : "";
    const complete = this.#completes.get(sessionId);
    if (complete?.client === client) {
      if (request.method === "session/request_permission") {
        const params = request.params as unknown as RequestPermissionParams;
        return Promise.resolve({
          outcome: {
            outcome: "selected",
            optionId: pickPermissionOptionId(params.options, "deny"),
          },
        } satisfies RequestPermissionResult);
      }
      if (request.method === "elicitation/create") {
        if (complete.client.alive) {
          complete.client.notify("session/cancel", { sessionId: complete.sessionId });
        }
        complete.reject(new Error("antigravity completion attempted elicitation"));
        return Promise.resolve({ action: "cancel" } satisfies ElicitationCreateResult);
      }
      return Promise.reject(new Error(`one-off completion does not allow ${request.method}`));
    }
    const session = this.#sessions.get(sessionId);
    if (session?.client !== client) {
      return Promise.reject(new Error(`no Suco Antigravity session for ${sessionId}`));
    }
    return session.handleServerRequest(request);
  }
}

type PendingAcpRequest =
  | {
      kind: "permission";
      rpcId: JsonRpcId;
      requestId: string;
      params: RequestPermissionParams;
      resolve: (result: unknown) => void;
      settled: boolean;
    }
  | {
      kind: "elicitation";
      rpcId: JsonRpcId;
      requestId: string;
      meta: AntigravityUserInputMeta | null;
      resolve: (result: unknown) => void;
      settled: boolean;
    };

interface PendingSteer {
  seq: number;
  supersedesSeq: number;
  inputId: string;
  /** Tool calls belonging to prompts before this steer (dynamically updated until `supersedesSeq` settles). */
  preSteerToolIds: Set<string>;
  confirmed: boolean;
  /** Marked synchronously when ACP returns an error response so same-chunk notifications never confirm a rejected steer. */
  rejected: boolean;
}

interface ActiveTurnState {
  turnId: string;
  lastSeq: number;
  activeSeq: number;
  inFlightSeqs: Set<number>;
  /** Populated synchronously when a prompt JSON-RPC response arrives (before any same-chunk notification). */
  syncResolvedSeqs: Set<number>;
  steeredOutSeqs: Set<number>;
  pendingSteers: Map<number, PendingSteer>;
  /** Set once a superseded earlier prompt resolved cleanly (`end_turn`), so a rejected steer still ends the turn completed. */
  supersededStopReason: string | null;
  accumulatedUsage: AcpTurnUsage | null;
  interrupting: boolean;
  settled: boolean;
  done: Promise<void>;
  resolveDone: () => void;
}

export class AntigravitySession implements SessionRuntime {
  readonly nativeThreadId: string;
  readonly canClearEffort = false;
  readonly #adapter: AntigravityAdapter;
  readonly #client: AntigravityAcpClient;
  readonly #mapper: AntigravitySessionMapper;
  readonly cwd: string;
  readonly #emit: (event: HarnessEvent) => void;
  readonly #pending = new Map<string, PendingAcpRequest>();
  #mode: PermissionMode;
  #modeSeq = 0;
  #preface: string | null;
  #activeTurn: ActiveTurnState | null = null;
  #closed = false;
  #supportsThoughtLevel: boolean | null = null;
  #appliedModel: string | null = null;
  #appliedEffort: Effort | null = null;
  #lastResolvedEffort: { effort: Effort | null; source: EffortSource } | null = null;
  readonly #commandsWaiters = new Set<(ready: boolean) => void>();

  constructor(
    adapter: AntigravityAdapter,
    client: AntigravityAcpClient,
    sessionId: string,
    input: OpenSessionInput,
    openResult: SessionOpenResult,
  ) {
    this.#adapter = adapter;
    this.#client = client;
    this.cwd = input.cwd;
    this.#mapper = new AntigravitySessionMapper((...parts) => adapter.log(...parts));
    this.nativeThreadId = sessionId;
    this.#emit = input.onEvent;
    // Never auto-approve as `full` before `initializeSettings` confirms ACP `session/set_mode`.
    this.#mode = input.permissionMode === "full" ? "ask" : input.permissionMode;
    this.#preface = input.side?.preface || null;
    this.#syncConfigOptions(openResult.configOptions);
  }

  get commands(): NativeCommand[] | null {
    return this.#mapper.availableCommands;
  }

  /** Resolves `true` once ACP delivers `available_commands_update` (including empty `[]`), or `false` on close/timeout. */
  waitForAvailableCommands(timeoutMs: number): Promise<boolean> {
    if (this.#mapper.availableCommands !== null) return Promise.resolve(true);
    if (this.#closed) return Promise.resolve(false);
    return new Promise((resolve) => {
      const done = (ready: boolean) => {
        clearTimeout(timer);
        this.#commandsWaiters.delete(done);
        resolve(ready);
      };
      const timer = setTimeout(() => done(false), Math.max(0, timeoutMs));
      timer.unref?.();
      this.#commandsWaiters.add(done);
    });
  }

  #resolveCommandsWaiters(ready: boolean): void {
    for (const waiter of this.#commandsWaiters) {
      waiter(ready);
    }
    this.#commandsWaiters.clear();
  }

  get client(): AntigravityAcpClient {
    return this.#client;
  }

  resolvedEffort(): { effort: Effort | null; source: EffortSource } | null {
    return this.#lastResolvedEffort;
  }

  async initializeSettings(
    selection: ModelSelection,
    mode: PermissionMode,
    effortSource?: EffortSource,
    authorizeNative?: () => void,
  ): Promise<void> {
    authorizeNative?.();
    await this.setModel(selection, {
      ...(effortSource ? { effortSource } : {}),
      ...(authorizeNative ? { authorizeNative } : {}),
    });
    authorizeNative?.();
    await this.setPermissionMode(mode);
    authorizeNative?.();
  }

  handleNotification(n: AcpNotification): void {
    if (this.#closed || n.method !== "session/update") return;
    const update = n.params.update as Record<string, unknown> | undefined;
    if (update?.sessionUpdate === "config_option_update" && Array.isArray(update.configOptions)) {
      this.#syncConfigOptions(update.configOptions as SessionOpenResult["configOptions"]);
      return;
    }
    // Emit `input.steered` synchronously BEFORE the steered reply/tool events so persisted history always orders
    // the steered user message ahead of the assistant's post-steer response.
    this.#confirmSteerFromUpdate(update);
    for (const event of this.#mapper.mapUpdate(update)) {
      this.#emit(event);
    }
    if (update?.sessionUpdate === "available_commands_update") {
      if (this.#mapper.availableCommands !== null) {
        this.#resolveCommandsWaiters(true);
      }
      this.#adapter.notifySessionCommandsChanged(this.cwd, this.nativeThreadId);
    }
  }

  async handleServerRequest(request: AcpServerRequest): Promise<unknown> {
    if (request.method === "elicitation/create") {
      return this.#handleElicitationRequest(request);
    }
    if (request.method !== "session/request_permission") {
      throw new Error(`unsupported ACP server request: ${request.method}`);
    }
    const params = request.params as unknown as RequestPermissionParams;
    const toolCall = params.toolCall;
    if (isChecklistStepToolCall(toolCall) && toolCall?.toolCallId) {
      this.#mapper.registerStepCall(toolCall.toolCallId, toolCall.args ?? toolCall.rawInput);
    }
    if (isAskQuestionToolCall(toolCall) && toolCall?.toolCallId) {
      this.#mapper.registerVerifiedQuestionCall(toolCall.toolCallId);
    }
    this.#confirmSteerFromPermission(toolCall?.toolCallId);

    // 0. Native `update_steps` & `ask_question` calls: auto-allow once across all permission modes (including plan and
    // read-only side chats) whenever ACP offers an explicit `allow_once` option; never fall back to `allow_always`.
    // For `ask_question`, if no usable single-use allow option exists (`plan` requires explicit `allow_once`; other
    // modes require `pickSingleAllowOptionId`), immediately reject/cancel before opening an approval card so Suco
    // never records an unexecutable "allowed" answer.
    const isStepControl = this.#isStepToolCall(toolCall);
    const isQuestionControl = this.#isQuestionToolCall(toolCall);
    const isNativeControl = isStepControl || isQuestionControl;
    if (isNativeControl) {
      const allowOnce = pickAllowOnceOptionId(params.options);
      if (allowOnce !== null) {
        return {
          outcome: { outcome: "selected", optionId: allowOnce },
        } satisfies RequestPermissionResult;
      }
      if (isQuestionControl && (this.#mode === "plan" || pickSingleAllowOptionId(params.options) === null)) {
        this.#mapper.markDeclined(toolCall?.toolCallId);
        const rejectOnce = pickRejectOnceOptionId(params.options);
        return (
          rejectOnce !== null
            ? { outcome: { outcome: "selected", optionId: rejectOnce } }
            : { outcome: { outcome: "cancelled" } }
        ) satisfies RequestPermissionResult;
      }
    }

    // 1. Suco MCP tools are always pre-approved (Suco enforces its own delegation & permission policy).
    if (isSucoMcpToolCall(toolCall)) {
      return {
        outcome: { outcome: "selected", optionId: pickPermissionOptionId(params.options, "allow") },
      } satisfies RequestPermissionResult;
    }

    // 2. Plan mode (and read-only side chat): hard-deny any non-read-only tool call in the callback layer.
    if (this.#mode === "plan" && !isReadOnlyToolCall(toolCall) && !isNativeControl) {
      this.#mapper.markDeclined(toolCall?.toolCallId);
      return {
        outcome: { outcome: "selected", optionId: pickPermissionOptionId(params.options, "deny") },
      } satisfies RequestPermissionResult;
    }

    // 3. Session-level full permission: ACP runs in "default" (avoiding ACP "auto"'s terminal sandbox) and this
    // callback auto-approves per-session without launching the shared process with --dangerously-skip-permissions.
    // Intercepted native control calls without `allow_once` never auto-escalate to `allow_always` here.
    if (this.#mode === "full" && !isNativeControl) {
      return {
        outcome: { outcome: "selected", optionId: pickPermissionOptionId(params.options, "allow") },
      } satisfies RequestPermissionResult;
    }

    // 4. Ask the user via Suco RuntimeRequest. `ask_question` never offers session-wide approval.
    const requestId = `${this.nativeThreadId}:${String(request.id)}`;
    const rawRuntimeRequest = permissionRuntimeRequest(params);
    const runtimeRequest =
      isQuestionControl && rawRuntimeRequest.kind === "tool_approval"
        ? { ...rawRuntimeRequest, allowForSession: false }
        : rawRuntimeRequest;
    return new Promise<unknown>((resolve) => {
      this.#pending.set(requestId, {
        kind: "permission",
        rpcId: request.id,
        requestId,
        params,
        resolve,
        settled: false,
      });
      this.#emit({
        type: "request.opened",
        turnId: this.#mapper.turnId,
        requestId,
        // The local guard tightens before ACP acknowledges a mode change.
        request:
          runtimeRequest.kind === "tool_approval"
            ? { ...runtimeRequest, effectivePermissionMode: this.#mode }
            : runtimeRequest,
      });
    });
  }

  #handleElicitationRequest(request: AcpServerRequest): Promise<unknown> {
    const params = request.params as unknown as ElicitationCreateParams;
    const toolCallId =
      params._meta && typeof params._meta.toolCallId === "string" ? params._meta.toolCallId : undefined;
    const { runtime, meta } = parseAntigravityElicitation(params);
    // Register UI deduplication ONLY after confirming native `ask_question` form shape (`meta !== null`),
    // and never promote `_meta.toolCallId` into verified permission identity.
    if (meta !== null && toolCallId) this.#mapper.registerQuestionDedup(toolCallId);
    this.#confirmSteerFromPermission(toolCallId);
    const requestId = `${this.nativeThreadId}:${String(request.id)}`;
    return new Promise<unknown>((resolve) => {
      this.#pending.set(requestId, {
        kind: "elicitation",
        rpcId: request.id,
        requestId,
        meta,
        resolve,
        settled: false,
      });
      this.#emit({
        type: "request.opened",
        turnId: this.#mapper.turnId,
        requestId,
        request: runtime,
      });
    });
  }

  async startTurn(input: TurnInput, authorize?: () => void): Promise<void> {
    if (this.#closed) throw new Error("antigravity session is closed");
    if (!this.#client.writable) throw new Error("agy acp process is not running");
    if (this.#activeTurn && !this.#activeTurn.settled) {
      throw new Error("antigravity session already has an active turn");
    }

    const parts = await this.#resolveParts(input);
    const blocks = this.#buildPromptBlocks(input, parts, { includePreface: true });
    if (this.#closed) throw new Error("antigravity session was closed before starting turn");
    if (!this.#client.writable) throw new Error("agy acp process is not running");

    authorize?.();
    this.#preface = null;
    const turnId = randomUUID();
    let resolveDone!: () => void;
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });
    const turn: ActiveTurnState = {
      turnId,
      lastSeq: 1,
      activeSeq: 1,
      inFlightSeqs: new Set([1]),
      syncResolvedSeqs: new Set(),
      steeredOutSeqs: new Set(),
      pendingSteers: new Map(),
      supersededStopReason: null,
      accumulatedUsage: null,
      interrupting: false,
      settled: false,
      done,
      resolveDone,
    };
    this.#activeTurn = turn;
    for (const event of this.#mapper.startTurn(turnId, input.inputId)) {
      this.#emit(event);
    }
    this.#dispatchPrompt(turn, 1, blocks);
  }

  async steerTurn(input: TurnInput, authorize?: () => void): Promise<void> {
    if (input.messageQuestionReply) {
      throw new SteerRejected("message question replies are not supported by antigravity");
    }
    const turn = this.#activeTurn;
    if (this.#closed || !turn || turn.settled) throw new SteerRejected();
    if (!this.#client.writable) throw new Error("agy acp process is not running");

    let parts: readonly InputPart<AntigravitySkillHandle>[];
    try {
      parts = await this.#resolveParts(input);
    } catch (error) {
      throw new SteerRejected(
        error instanceof Error ? error.message : String(error),
        error instanceof SkillResolutionError ? error.failureKind : "skill_check_failed",
      );
    }
    const blocks = this.#buildPromptBlocks(input, parts, { includePreface: false });
    if (this.#closed || this.#activeTurn !== turn || turn.settled) throw new SteerRejected();
    if (!this.#client.writable) throw new Error("agy acp process is not running");

    authorize?.();
    const previousSeq = turn.activeSeq;
    const nextSeq = ++turn.lastSeq;
    turn.pendingSteers.set(nextSeq, {
      seq: nextSeq,
      supersedesSeq: previousSeq,
      inputId: input.inputId,
      preSteerToolIds: new Set(this.#mapper.openToolIds),
      confirmed: false,
      rejected: false,
    });
    turn.steeredOutSeqs.add(previousSeq);
    turn.activeSeq = nextSeq;
    turn.inFlightSeqs.add(nextSeq);

    // Return immediately after dispatching so the thread's serial queue (e.g. tightening permissions to `plan`) is
    // never blocked behind ACP takeover. Delivery confirmation (`input.steered`) and late explicit rejections
    // (`input.steerRejected`) are emitted asynchronously once ACP proves acceptance or returns an RPC error.
    this.#dispatchPrompt(turn, nextSeq, blocks);
  }

  async interruptTurn(): Promise<void> {
    const turn = this.#activeTurn;
    if (!turn || turn.settled) return;
    turn.interrupting = true;
    this.#mapper.markInterrupting();
    this.#cancelPendingPermissions();
    this.#client.notify("session/cancel", { sessionId: this.nativeThreadId });
  }

  async forceStop(): Promise<ForceStopResult> {
    const turn = this.#activeTurn;
    if (turn && !turn.settled) {
      turn.interrupting = true;
      this.#mapper.markInterrupting();
    }
    this.#cancelPendingPermissions();
    if (!this.#client.alive) {
      await this.close();
      return "stopped";
    }
    try {
      this.#client.notify("session/cancel", { sessionId: this.nativeThreadId });
      await within(
        this.#client.request("session/close", { sessionId: this.nativeThreadId }),
        FORCE_STOP_WAIT_MS,
        "session/close",
      );
      if (turn && !turn.settled) {
        const settled = await Promise.race([
          turn.done.then(() => true),
          new Promise<false>((resolve) => {
            const timer = setTimeout(() => resolve(false), 500);
            timer.unref();
          }),
        ]);
        if (!settled) return "restart";
      }
      return "stopped";
    } catch (error) {
      this.#adapter.log(`antigravity session ${this.nativeThreadId}: forceStop failed: ${errorMessage(error)}`);
      return "restart";
    } finally {
      await this.close();
    }
  }

  async respondToRequest(requestId: string, answer: RuntimeAnswer): Promise<void> {
    const pending = this.#pending.get(requestId);
    if (!pending || pending.settled) throw new Error(`no open request ${requestId}`);
    pending.settled = true;
    this.#pending.delete(requestId);
    if (pending.kind === "elicitation") {
      const result: ElicitationCreateResult = pending.meta
        ? encodeAntigravityUserInputAnswer(pending.meta, answer)
        : encodeAntigravityGenericElicitationAnswer(answer);
      await this.#deliverPending(pending, result);
      return;
    }
    const toolCall = pending.params.toolCall;
    const isStepControl = this.#isStepToolCall(toolCall);
    const isQuestionControl = this.#isQuestionToolCall(toolCall);
    const questionAllowOnce = isQuestionControl ? pickAllowOnceOptionId(pending.params.options) : null;
    const blockedByPlan =
      this.#mode === "plan" &&
      !isSucoMcpToolCall(toolCall) &&
      !isReadOnlyToolCall(toolCall) &&
      !isStepControl &&
      !(isQuestionControl && questionAllowOnce !== null);
    let result: RequestPermissionResult;
    if (answer.kind === "approve" && !blockedByPlan) {
      if (isQuestionControl) {
        // `ask_question` is strictly single-use: never escalate to `allow_always`.
        const singleAllow = this.#mode === "plan" ? questionAllowOnce : pickSingleAllowOptionId(pending.params.options);
        if (singleAllow !== null && answer.scope === "once") {
          result = { outcome: { outcome: "selected", optionId: singleAllow } };
        } else {
          this.#mapper.markDeclined(toolCall?.toolCallId);
          const rejectOnce = pickRejectOnceOptionId(pending.params.options);
          result =
            rejectOnce !== null
              ? { outcome: { outcome: "selected", optionId: rejectOnce } }
              : { outcome: { outcome: "cancelled" } };
        }
      } else if (answer.scope === "session") {
        result = {
          outcome: {
            outcome: "selected",
            optionId: pickPermissionOptionId(pending.params.options, "allow_session"),
          },
        };
      } else {
        // Never escalate a user's single-use `"once"` approval into ACP's `allow_always`,
        // and never turn it into a persistent `reject_always` when `reject_once` is also absent.
        const singleAllow = pickSingleAllowOptionId(pending.params.options);
        if (singleAllow !== null) {
          result = {
            outcome: {
              outcome: "selected",
              optionId: singleAllow,
            },
          };
        } else {
          this.#mapper.markDeclined(toolCall?.toolCallId);
          const rejectOnce = pickRejectOnceOptionId(pending.params.options);
          result =
            rejectOnce !== null
              ? { outcome: { outcome: "selected", optionId: rejectOnce } }
              : { outcome: { outcome: "cancelled" } };
        }
      }
    } else {
      this.#mapper.markDeclined(toolCall?.toolCallId);
      result = {
        outcome: {
          outcome: "selected",
          optionId: pickPermissionOptionId(pending.params.options, "deny"),
        },
      };
    }
    await this.#deliverPending(pending, result);
  }

  async #deliverPending(pending: PendingAcpRequest, result: unknown): Promise<void> {
    const client = this.#client as AntigravityAcpClient & {
      reply?: (id: JsonRpcId, payload: unknown) => Promise<void>;
    };
    if (typeof client.reply === "function") {
      try {
        await client.reply(pending.rpcId, result);
      } finally {
        pending.resolve(ACP_SERVER_REQUEST_HANDLED);
      }
      return;
    }
    pending.resolve(result);
  }

  async setPermissionMode(mode: PermissionMode): Promise<AppliedPermissionMode> {
    const seq = ++this.#modeSeq;
    const tightening = mode !== this.#mode && atLeastAsStrict(mode, this.#mode);
    if (tightening) {
      // Tighten local callback handling immediately before awaiting ACP so permission requests arriving during
      // `session/set_mode` never auto-approve under a looser mode (e.g. full -> ask/plan). If ACP rejects the
      // change, keep the stricter guard until the turn stops or a later sync succeeds.
      this.#mode = mode;
      if (mode === "plan") {
        this.#denyPendingForPlan();
      }
    }
    const modeId = acpModeForPermission(mode);
    await this.#client.request("session/set_mode", {
      sessionId: this.nativeThreadId,
      modeId,
    });
    if (seq === this.#modeSeq) {
      this.#mode = mode;
      if (mode === "plan") {
        this.#denyPendingForPlan();
      }
    }
    return { current: this.#mode, next: this.#mode };
  }

  async setModel(
    selection: ModelSelection,
    options?: { effortSource?: EffortSource; authorizeNative?: () => void },
  ): Promise<void> {
    const prevModel = this.#appliedModel;
    const prevEffort = this.#appliedEffort;
    const prevSupportsThoughtLevel = this.#supportsThoughtLevel;
    const prevResolved = this.#lastResolvedEffort;
    options?.authorizeNative?.();
    const modelRes = await this.#client.request<{ configOptions?: SessionOpenResult["configOptions"] }>(
      "session/set_config_option",
      {
        sessionId: this.nativeThreadId,
        configId: "model",
        value: selection.model,
      },
    );
    options?.authorizeNative?.();
    const modelChanged = prevModel !== selection.model;
    const confirmedEffort = this.#syncModelSwitchConfigOptions(selection.model, modelRes?.configOptions, modelChanged);
    this.#appliedModel = selection.model;

    const catalogModel = this.#adapter.modelInfo(selection.model);
    const isOrchestrator =
      selection.model.startsWith("gemini-pro-orchestrator") ||
      (catalogModel ? catalogModel.efforts.length === 0 : false);
    const effectiveSource: EffortSource =
      options?.effortSource ?? (selection.effort !== null ? "explicit" : "unspecified");
    const isAuto = effectiveSource !== "explicit";
    const thoughtLevelUnavailable = isOrchestrator || this.#supportsThoughtLevel === false;

    const rollbackOrRestore = async () => {
      if (modelChanged) {
        const rolledBack = await this.#rollbackModel(prevModel, prevEffort, prevSupportsThoughtLevel, prevResolved);
        if (!rolledBack) {
          this.fail(`antigravity model switch to ${selection.model} partially failed; session invalidated`);
        }
      } else {
        this.#appliedEffort = prevEffort;
        this.#supportsThoughtLevel = prevSupportsThoughtLevel;
        this.#lastResolvedEffort = prevResolved;
      }
    };

    if (selection.effort !== null && thoughtLevelUnavailable) {
      if (!isAuto) {
        await rollbackOrRestore();
        throw new UnsupportedEffortError(selection.model, selection.effort, catalogModel?.efforts ?? []);
      }
      this.#appliedEffort = confirmedEffort;
      this.#lastResolvedEffort = {
        effort: confirmedEffort,
        source: confirmedEffort !== null ? "provider_default" : "unspecified",
      };
      return;
    }

    const effort = thoughtLevelUnavailable ? null : selection.effort;
    if (effort !== null) {
      try {
        await this.#client.request("session/set_config_option", {
          sessionId: this.nativeThreadId,
          configId: "thought_level",
          value: effort,
        });
        this.#appliedEffort = effort;
        this.#lastResolvedEffort = { effort, source: effectiveSource };
      } catch (error) {
        // Models without thought levels may reject automatic thought_level even if not listed in catalog yet.
        // Explicit effort selections never swallow INVALID_PARAMS.
        if (isAuto && error instanceof AcpRpcError && error.code === ACP_ERROR_CODES.INVALID_PARAMS) {
          this.#adapter.log(`antigravity: ignoring unsupported auto thought_level for ${selection.model}`);
          this.#appliedEffort = confirmedEffort;
          this.#lastResolvedEffort = {
            effort: confirmedEffort,
            source: confirmedEffort !== null ? "provider_default" : "unspecified",
          };
          return;
        }
        await rollbackOrRestore();
        throw error;
      }
    } else {
      // Effort omitted: skip sending thought_level and keep only what this response confirmed for this model.
      this.#appliedEffort = confirmedEffort;
      this.#lastResolvedEffort = {
        effort: confirmedEffort,
        source: confirmedEffort !== null ? "provider_default" : "unspecified",
      };
    }
  }

  async mcpServers(): Promise<McpServer[]> {
    throw new StructuredHostError("antigravity_mcp_status_unsupported", MCP_STATUS_UNSUPPORTED);
  }

  async mcpLogin(_server: string): Promise<McpLoginStart> {
    throw new StructuredHostError("antigravity_mcp_login_unsupported", MCP_LOGIN_HINT);
  }

  async mcpSubmitCallback(_server: string, _callbackUrl: string): Promise<void> {
    throw new StructuredHostError("antigravity_mcp_login_unsupported", MCP_LOGIN_HINT);
  }

  abandon(): void {
    this.#closed = true;
    this.#cancelPendingPermissions();
    if (this.#activeTurn && !this.#activeTurn.settled) {
      this.#activeTurn.pendingSteers.clear();
      this.#activeTurn.settled = true;
      this.#activeTurn.resolveDone();
      this.#activeTurn = null;
    }
  }

  fail(reason: string): void {
    if (this.#closed) return;
    this.#cancelPendingPermissions();
    if (this.#activeTurn && !this.#activeTurn.settled) {
      this.#activeTurn.pendingSteers.clear();
      this.#activeTurn.settled = true;
      this.#activeTurn.resolveDone();
      this.#activeTurn = null;
    }
    this.#emit({ type: "session.failed", message: reason });
    this.#closed = true;
    this.#resolveCommandsWaiters(false);
    this.#adapter.forget(this.nativeThreadId);
  }

  close(): Promise<void> {
    if (this.#closed) return Promise.resolve();
    this.#closed = true;
    this.#resolveCommandsWaiters(false);
    this.#adapter.forget(this.nativeThreadId);
    const done = this.#stop();
    this.#adapter.closing(this.nativeThreadId, done);
    return done;
  }

  async #stop(): Promise<void> {
    this.#cancelPendingPermissions();
    if (this.#activeTurn && !this.#activeTurn.settled) {
      this.#activeTurn.pendingSteers.clear();
      this.#activeTurn.interrupting = true;
      this.#client.notify("session/cancel", { sessionId: this.nativeThreadId });
    }
    if (this.#client.alive) {
      await bounded(this.#client.request("session/close", { sessionId: this.nativeThreadId }));
    }
  }

  #cancelPendingPermissions(): void {
    for (const [requestId, pending] of this.#pending) {
      if (pending.settled) continue;
      pending.settled = true;
      this.#pending.delete(requestId);
      pending.resolve(
        pending.kind === "elicitation"
          ? ({ action: "cancel" } satisfies ElicitationCreateResult)
          : ({ outcome: { outcome: "cancelled" } } satisfies RequestPermissionResult),
      );
      if (!this.#closed) this.#emit({ type: "request.resolved", requestId });
    }
    this.#pending.clear();
  }

  #isStepToolCall(toolCall: RequestPermissionParams["toolCall"]): boolean {
    if (typeof toolCall?.name === "string" && toolCall.name !== "") return isChecklistStepToolCall(toolCall);
    return this.#mapper.isStepToolCall(toolCall?.toolCallId);
  }

  #isQuestionToolCall(toolCall: RequestPermissionParams["toolCall"]): boolean {
    if (typeof toolCall?.name === "string" && toolCall.name !== "") return isAskQuestionToolCall(toolCall);
    return this.#mapper.isVerifiedQuestionToolCall(toolCall?.toolCallId);
  }

  #denyPendingForPlan(): void {
    for (const [requestId, pending] of this.#pending) {
      // Only deny non-read-only tool permissions; never touch in-flight `elicitation/create` / `user_input` prompts.
      if (pending.kind !== "permission" || pending.settled) continue;
      const toolCall = pending.params.toolCall;
      const isStepControl = this.#isStepToolCall(toolCall);
      const isQuestionControl = this.#isQuestionToolCall(toolCall);
      if (isSucoMcpToolCall(toolCall) || isReadOnlyToolCall(toolCall) || isStepControl) {
        continue;
      }
      if (isQuestionControl && pickAllowOnceOptionId(pending.params.options) !== null) {
        continue;
      }
      pending.settled = true;
      this.#pending.delete(requestId);
      this.#mapper.markDeclined(toolCall?.toolCallId);
      const rejectOnce = isQuestionControl ? pickRejectOnceOptionId(pending.params.options) : null;
      pending.resolve(
        isQuestionControl
          ? rejectOnce !== null
            ? { outcome: { outcome: "selected", optionId: rejectOnce } }
            : { outcome: { outcome: "cancelled" } }
          : {
              outcome: {
                outcome: "selected",
                optionId: pickPermissionOptionId(pending.params.options, "deny"),
              },
            },
      );
      if (!this.#closed) this.#emit({ type: "request.resolved", requestId });
    }
  }

  async #rollbackModel(
    prevModel: string | null,
    prevEffort: Effort | null,
    prevSupportsThoughtLevel: boolean | null,
    prevResolved: { effort: Effort | null; source: EffortSource } | null,
  ): Promise<boolean> {
    if (!prevModel || this.#closed || !this.#client.writable) return false;
    try {
      const res = await within(
        this.#client.request<{ configOptions?: SessionOpenResult["configOptions"] }>("session/set_config_option", {
          sessionId: this.nativeThreadId,
          configId: "model",
          value: prevModel,
        }),
        CLOSE_CALL_TIMEOUT_MS,
        "rollback model",
      );
      if (Array.isArray(res?.configOptions)) {
        this.#syncModelSwitchConfigOptions(prevModel, res.configOptions, true);
      } else {
        this.#supportsThoughtLevel = prevSupportsThoughtLevel;
      }
      if (prevEffort !== null && this.#supportsThoughtLevel !== false) {
        await within(
          this.#client.request("session/set_config_option", {
            sessionId: this.nativeThreadId,
            configId: "thought_level",
            value: prevEffort,
          }),
          CLOSE_CALL_TIMEOUT_MS,
          "rollback thought_level",
        );
      }
      this.#appliedModel = prevModel;
      this.#appliedEffort = prevEffort;
      this.#lastResolvedEffort = prevResolved;
      return true;
    } catch (error) {
      this.#adapter.log(
        `antigravity session ${this.nativeThreadId}: rolling back model failed: ${errorMessage(error)}`,
      );
      return false;
    }
  }

  /**
   * Parses `configOptions` returned by a `model` switch and returns the `thought_level.currentValue`
   * ONLY when the response explicitly matches `targetModel`. Never leaks a previous model's confirmed effort.
   */
  #syncModelSwitchConfigOptions(
    targetModel: string,
    configOptions: SessionOpenResult["configOptions"] | undefined,
    modelChanged: boolean,
  ): Effort | null {
    if (!Array.isArray(configOptions)) {
      if (modelChanged) this.#supportsThoughtLevel = null;
      return null;
    }
    const model = configOptions.find((opt) => opt.id === "model" || opt.category === "model");
    if (typeof model?.currentValue === "string" && model.currentValue && model.currentValue !== targetModel) {
      if (modelChanged) this.#supportsThoughtLevel = null;
      return null;
    }
    const thought = configOptions.find((opt) => opt.id === "thought_level" || opt.category === "thought_level");
    if (!thought) {
      this.#supportsThoughtLevel = false;
      return null;
    }
    this.#supportsThoughtLevel = !Array.isArray(thought.options) || thought.options.length > 0;
    if (!this.#supportsThoughtLevel) return null;
    const parsed = Effort.safeParse(thought.currentValue);
    return parsed.success ? parsed.data : null;
  }

  #syncConfigOptions(configOptions: SessionOpenResult["configOptions"]): void {
    if (!Array.isArray(configOptions)) return;
    const model = configOptions.find((opt) => opt.id === "model" || opt.category === "model");
    const reportedModel = typeof model?.currentValue === "string" && model.currentValue ? model.currentValue : null;
    if (reportedModel !== null) {
      this.#appliedModel = reportedModel;
    }
    const thought = configOptions.find((opt) => opt.id === "thought_level" || opt.category === "thought_level");
    if (!thought) {
      this.#supportsThoughtLevel = false;
      this.#appliedEffort = null;
      return;
    }
    this.#supportsThoughtLevel = !Array.isArray(thought.options) || thought.options.length > 0;
    if (!this.#supportsThoughtLevel) {
      this.#appliedEffort = null;
      return;
    }
    const parsed = Effort.safeParse(thought.currentValue);
    if (parsed.success) {
      this.#appliedEffort = parsed.data;
    }
  }

  /**
   * Synchronously confirms pending steers whose superseded prompt has already resolved once ACP emits genuinely new
   * post-handover content (message/thought chunk or a brand-new tool call, never completions of pre-steer tools).
   */
  #confirmSteerFromUpdate(update: Record<string, unknown> | undefined): void {
    const turn = this.#activeTurn;
    if (!turn || turn.settled || turn.pendingSteers.size === 0 || !update) return;
    const kind = typeof update.sessionUpdate === "string" ? update.sessionUpdate : "";
    const isContentChunk = kind === "agent_message_chunk" || kind === "agent_thought_chunk";
    const isToolEvent = kind === "tool_call" || kind === "tool_call_update";
    if (!isContentChunk && !isToolEvent) return;
    const toolCallId = typeof update.toolCallId === "string" ? update.toolCallId : null;
    for (const pending of turn.pendingSteers.values()) {
      if (pending.rejected) continue;
      if (!turn.syncResolvedSeqs.has(pending.supersedesSeq)) {
        // Any tool call started before `supersedesSeq` resolves belongs to the superseded prompt, even if it arrives
        // right after `steerTurn()` dispatched the new prompt.
        if (isToolEvent && toolCallId) pending.preSteerToolIds.add(toolCallId);
        continue;
      }
      // Ignore updates for tools that belonged to the superseded prompt.
      if (isToolEvent && (!toolCallId || pending.preSteerToolIds.has(toolCallId))) continue;
      this.#confirmSteer(turn, pending.seq);
    }
  }

  #confirmSteerFromPermission(toolCallId: string | undefined): void {
    const turn = this.#activeTurn;
    if (!turn || turn.settled || turn.pendingSteers.size === 0) return;
    for (const pending of turn.pendingSteers.values()) {
      if (pending.rejected) continue;
      if (!turn.syncResolvedSeqs.has(pending.supersedesSeq)) {
        if (toolCallId) pending.preSteerToolIds.add(toolCallId);
        continue;
      }
      if (toolCallId && pending.preSteerToolIds.has(toolCallId)) continue;
      this.#confirmSteer(turn, pending.seq);
    }
  }

  /**
   * When an intermediate steer prompt (`seq`) fails/rejects synchronously, relink any successor steer that depended on
   * it to `seq`'s own predecessor so a rejected `#2` never blocks `#3` from confirming ahead of `#3`'s first reply.
   */
  #relinkSteersPastRejected(turn: ActiveTurnState, rejectedSeq: number): void {
    const rejected = turn.pendingSteers.get(rejectedSeq);
    if (!rejected) return;
    rejected.rejected = true;
    for (const successor of turn.pendingSteers.values()) {
      if (successor.supersedesSeq !== rejectedSeq) continue;
      successor.supersedesSeq = rejected.supersedesSeq;
      for (const id of rejected.preSteerToolIds) successor.preSteerToolIds.add(id);
    }
  }

  #confirmSteer(turn: ActiveTurnState, seq: number): void {
    const pending = turn.pendingSteers.get(seq);
    if (!pending || pending.confirmed || pending.rejected) return;
    pending.confirmed = true;
    turn.pendingSteers.delete(seq);
    if (!this.#closed) {
      this.#emit({ type: "input.steered", turnId: turn.turnId, inputId: pending.inputId });
    }
  }

  async #resolveParts(input: TurnInput): Promise<readonly InputPart<AntigravitySkillHandle>[]> {
    if ((input.origin ?? "user") === "user" && input.parts) {
      return input.parts as readonly InputPart<AntigravitySkillHandle>[];
    }
    if ((input.origin ?? "user") === "user" && input.skills?.length) {
      return this.#adapter.resolveTurnParts(this.cwd, this.nativeThreadId, input.text, input.skills);
    }
    return input.text.length > 0 ? [{ kind: "text", text: input.text }] : [];
  }

  #buildPromptBlocks(
    input: TurnInput,
    parts: readonly InputPart<AntigravitySkillHandle>[],
    options: { includePreface: boolean },
  ): AcpPromptContentBlock[] {
    const preface = options.includePreface ? this.#preface : null;
    return this.#adapter.inputCompiler.compile({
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

  #dispatchPrompt(turn: ActiveTurnState, seq: number, prompt: AcpPromptContentBlock[]): void {
    void this.#client
      .request<SessionPromptResult>(
        "session/prompt",
        {
          sessionId: this.nativeThreadId,
          prompt,
        },
        0,
        (ok) => {
          if (ok) turn.syncResolvedSeqs.add(seq);
          else this.#relinkSteersPastRejected(turn, seq);
        },
      )
      .then(
        (result) => {
          turn.inFlightSeqs.delete(seq);
          turn.syncResolvedSeqs.add(seq);
          if (this.#closed || turn.settled || this.#activeTurn !== turn) return;

          // Only the steered prompt's own completion (or genuinely new post-handover content in `#confirmSteerFromUpdate`)
          // proves ACP accepted it; an earlier prompt resolving early does NOT confirm the successor steer by itself.
          this.#confirmSteer(turn, seq);

          turn.accumulatedUsage = mergeAcpUsage(turn.accumulatedUsage, result?.usage);

          // Concurrent steer makes prompt #1 resolve early (~8ms) with `end_turn` while prompt #2 takes over.
          // Swallow #1's early resolve and accumulate its partial usage until the latest steered prompt settles.
          if (seq !== turn.activeSeq && turn.steeredOutSeqs.has(seq)) {
            turn.supersededStopReason = result?.stopReason ?? "end_turn";
            return;
          }

          turn.settled = true;
          this.#activeTurn = null;
          turn.pendingSteers.clear();
          turn.resolveDone();
          const status = turn.interrupting || result?.stopReason === "cancelled" ? "interrupted" : "completed";
          for (const event of this.#mapper.finishTurn(status, null, turn.accumulatedUsage)) {
            this.#emit(event);
          }
        },
        (error: unknown) => {
          turn.inFlightSeqs.delete(seq);
          if (this.#closed || turn.settled || this.#activeTurn !== turn) return;

          const pendingSteer = turn.pendingSteers.get(seq);

          // An already-superseded prompt failed after steer took over: ignore it so the active prompt finishes cleanly.
          if (seq !== turn.activeSeq) {
            if (pendingSteer) {
              turn.pendingSteers.delete(seq);
              if (error instanceof AcpRpcError) {
                this.#emit({ type: "input.steerRejected", turnId: turn.turnId, inputId: pendingSteer.inputId });
              }
            }
            this.#adapter.log(
              `antigravity session ${this.nativeThreadId}: superseded prompt #${seq} rejected: ${errorMessage(error)}`,
            );
            return;
          }

          // If a concurrent steer prompt failed while an earlier prompt is still running, do NOT mark it delivered:
          // emit `input.steerRejected` on explicit RPC errors (keeping the item in the queue), and fall back to the
          // running prompt so the active turn completes cleanly. Non-RPC errors remain unconfirmed -> `steer_uncertain`.
          if (turn.inFlightSeqs.size > 0) {
            if (pendingSteer) {
              turn.pendingSteers.delete(seq);
              if (error instanceof AcpRpcError) {
                this.#emit({ type: "input.steerRejected", turnId: turn.turnId, inputId: pendingSteer.inputId });
              }
            }
            const fallbackSeq = Math.max(...turn.inFlightSeqs);
            turn.steeredOutSeqs.delete(fallbackSeq);
            turn.activeSeq = fallbackSeq;
            this.#adapter.log(
              `antigravity session ${this.nativeThreadId}: steered prompt #${seq} failed, keeping #${fallbackSeq}: ${errorMessage(error)}`,
            );
            return;
          }

          // No prompts remain in flight. If an unconfirmed steer was explicitly rejected AFTER the superseded prompt
          // had already resolved cleanly, report `input.steerRejected` (never delivered) and close the turn with the
          // earlier prompt's clean completion.
          if (pendingSteer) {
            turn.pendingSteers.delete(seq);
            if (error instanceof AcpRpcError) {
              this.#emit({ type: "input.steerRejected", turnId: turn.turnId, inputId: pendingSteer.inputId });
              if (turn.supersededStopReason !== null) {
                turn.settled = true;
                this.#activeTurn = null;
                turn.pendingSteers.clear();
                turn.resolveDone();
                const status =
                  turn.interrupting || turn.supersededStopReason === "cancelled" ? "interrupted" : "completed";
                for (const event of this.#mapper.finishTurn(status, null, turn.accumulatedUsage)) {
                  this.#emit(event);
                }
                return;
              }
            }
          }

          turn.settled = true;
          this.#activeTurn = null;
          turn.pendingSteers.clear();
          turn.resolveDone();
          const status = turn.interrupting ? "interrupted" : "failed";
          const formattedError =
            status === "interrupted"
              ? null
              : error instanceof AcpRpcError && isAuthError(error.code, error.rpcMessage)
                ? formatHostTurnError(HOST_TURN_ERROR_CODES.antigravityAuthExpired, error.rpcMessage)
                : errorMessage(error);
          for (const event of this.#mapper.finishTurn(status, formattedError, turn.accumulatedUsage)) {
            this.#emit(event);
          }
        },
      );
  }
}
