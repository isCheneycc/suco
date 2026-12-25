import { claudeRuntime } from "../runtimeSpecs.ts";
import { accountCheckError, type DetectionResult } from "../detection.ts";
import { randomUUID } from "node:crypto";
import { readRegular } from "../../resources/files.ts";
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { isDeepStrictEqual } from "node:util";
import {
  type CanUseTool,
  type ElicitationResult,
  forkSession,
  getSessionInfo,
  getSessionMessages,
  type OnElicitation,
  type Options,
  type PermissionResult,
  type PermissionUpdate,
  type Query,
  query,
  type SDKUserMessage,
  type SpawnedProcess,
} from "@anthropic-ai/claude-agent-sdk";
import type {
  Effort,
  McpLoginStart,
  McpServer,
  ModelInfo,
  ModelSelection,
  PermissionMode,
  Quota,
  RuleFile,
  RuntimeAnswer,
  RuntimeRequest,
  TokenUsage,
} from "@suco/protocol";
import type { Log } from "../../log.ts";
import { type GroupRef, type ManagedProcess, mergeGroups, type ProcessSupervisor } from "../../processes/supervisor.ts";
import { claudeRuleFiles } from "../../rules/files.ts";
import {
  type AppliedPermissionMode,
  type CompleteOptions,
  type ForceStopResult,
  type ForkConversationInput,
  type HarnessAdapter,
  type HarnessCapabilities,
  type HarnessEvent,
  type OpenSessionInput,
  type ProviderDiscovery,
  numberedImages,
  ResumeUnavailable,
  type RuleFileInput,
  type SessionRuntime,
  type SideSessionInput,
  SIDE_READ_ONLY_DENIAL,
  sidePendingNote,
  SteerRejected,
  type TurnInput,
  withFileAttachments,
  withHandoff,
  withSidePreface,
} from "../contract.ts";
import { systemPath } from "../../runtimes/manager.ts";
import { CLAUDE_PERMISSION_MODES, STRICTER } from "../permissions.ts";
import { claudeQuotaFromRateLimitEvent, claudeQuotaFromUsage } from "../quota.ts";
import { compareVersions, MINIMUM_VERSIONS, readVersionOutput } from "../versions.ts";
import { claudeCommands, claudePlugins } from "./commands.ts";
import { contextCategories } from "./context.ts";
import { settleFastMode } from "./fastMode.ts";
import { InputQueue } from "./inputQueue.ts";
import { claudeMcpServers, claudeTool, ClaudeSessionMapper, readsAttachedFile } from "./mapping.ts";

/** How long a force-stopped CLI and its commands get to exit on SIGTERM before SIGKILL. */
const FORCE_STOP_GRACE_MS = 2000;

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (v && typeof v === "object" ? (v as Obj) : {});
/** Claude's permission modes back to Suco's. */
const SUCO_MODES = new Map(
  Object.entries(CLAUDE_PERMISSION_MODES).map(([suco, claude]) => [claude as string, suco as PermissionMode]),
);
const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

const CLAUDE_EFFORTS = new Set<string>(["low", "medium", "high", "xhigh", "max"]);
type ClaudeEffort = "low" | "medium" | "high" | "xhigh" | "max";
const DENIED = "The user declined this action in Suco.";

const CONTEXT_USAGE_TIMEOUT_MS = 2_000;

/**
 * What a read-only side chat may still ask to use: reading and looking things up. In `plan` Claude Code runs
 * these without asking; one that asks anyway (a path outside the folder) goes to the user as usual. Any other tool
 * that asks (an edit, a command, `ExitPlanMode`, an MCP tool) is refused at once.
 */
const SIDE_READ_ONLY_TOOLS = new Set([
  "Read",
  "Glob",
  "Grep",
  "LS",
  "NotebookRead",
  "WebFetch",
  "WebSearch",
  "TodoWrite",
  "ToolSearch",
  "AskUserQuestion",
  "ListMcpResourcesTool",
  "ReadMcpResourceTool",
  "Task",
  "Agent",
]);

/**
 * What goes before a side chat's first message: its preface, and the main conversation's latest message when
 * the fork does not hold it yet (Claude writes it to the transcript a moment after it is sent). Not when the transcript
 * cannot be read: the message then goes along, at worst twice.
 */
export async function sidePreface(files: SessionFiles, side: SideSessionInput, log: Log): Promise<(string | null)[]> {
  const parts = [side.preface];
  const { mainNativeId, pendingMessage, pendingMessageId } = side;
  if (!mainNativeId || !pendingMessage) return parts;
  const probe = pendingMessage.trim();
  if (probe === "") return parts;
  let held = false;
  try {
    const chain = await files.messages(mainNativeId);
    // By the id it was sent with, or by its whole text (wrapped in a handoff, or under an id of the transcript's own):
    // an earlier message that only starts the same does not count.
    held = chain.some(
      (m) =>
        m.type === "user" &&
        ((Boolean(pendingMessageId) && m.uuid === pendingMessageId) || transcriptText(m.message).includes(probe)),
    );
  } catch (error) {
    log(`claude: could not read session ${mainNativeId} before forking a side chat`, error);
  }
  if (!held) parts.push(sidePendingNote(pendingMessage));
  return parts;
}

/** A transcript message's text (its content as a string, or its text blocks). */
function transcriptText(entry: unknown): string {
  const content = obj(entry).content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((block) => str(obj(block).text) ?? "").join("\n");
}

export interface ClaudeAdapterOptions {
  processes: ProcessSupervisor;
  log: Log;
  path: () => Promise<string>;
  now?: () => number;
  /**
   * Whether Claude Code still has a session to resume (reads its session file, read-only); `null` when it cannot
   * tell. Defaults to the SDK's `getSessionInfo`.
   */
  sessionExists?: (sessionId: string, cwd: string) => Promise<boolean | null>;
  /** Claude Code's sessions on disk: defaults to the SDK's `getSessionMessages` and `forkSession`. */
  sessionFiles?: SessionFiles;
}

/** Reading and copying Claude Code's session transcripts (no CLI process). */
export interface SessionFiles {
  /** The main chain of a session's messages, oldest first; empty when there is no such session. */
  messages(sessionId: string): Promise<{ type: string; uuid: string; message: unknown }[]>;
  /** A copy of the session through `upToMessageId` (inclusive), with new uuids. */
  fork(sessionId: string, upToMessageId: string): Promise<string>;
}

const SDK_SESSION_FILES: SessionFiles = {
  messages: (sessionId) => getSessionMessages(sessionId),
  fork: async (sessionId, upToMessageId) => (await forkSession(sessionId, { upToMessageId })).sessionId,
};

/**
 * The copy's uuid for each message of the original a fork kept (`kept`, the original's chain up to the cut), from the
 * copy's chain (`copied`): the fork keeps their order and content and renumbers them. Empty when the two do
 * not line up message for message, so no uuid is guessed.
 */
export function forkedUuids(
  kept: readonly { type: string; uuid: string; message: unknown }[],
  copied: readonly { type: string; uuid: string; message: unknown }[],
): Map<string, string> {
  const map = new Map<string, string>();
  if (kept.length !== copied.length) return map;
  for (const [i, original] of kept.entries()) {
    const copy = copied[i]!;
    if (copy.type !== original.type || !isDeepStrictEqual(copy.message, original.message)) return new Map();
    map.set(original.uuid, copy.uuid);
  }
  return map;
}

/** Runtime methods of the SDK's Query that its 0.3.337 types do not declare. */
/** Control requests the CLI handles that the SDK's types do not declare yet (0.3.337). */
interface QueryExtras {
  getSettings?: () => Promise<unknown>;
  /** Response: `{ authUrl?, requiresUserAction, callbackExpected }`. */
  mcpAuthenticate?: (serverName: string) => Promise<unknown>;
  /** Resolves when the sign-in that produced the redirect completed. */
  mcpSubmitOAuthCallbackUrl?: (serverName: string, callbackUrl: string) => Promise<unknown>;
}

/**
 * Claude Code through the Agent SDK, driving the user's own `claude`. One session is one long-lived
 * `query()` in streaming input mode; the Host queues messages itself and pushes only when a turn should start
 * or a steer is intended, because anything pushed mid-turn joins that turn.
 */
export class ClaudeAdapter implements HarnessAdapter {
  readonly runtime;
  readonly provider = "claude" as const;
  readonly displayName = "Claude";
  readonly setup = {
    install: "npm install -g @anthropic-ai/claude-code",
    login: "claude",
    upgrade: "claude update",
  } as const;
  readonly capabilities: HarnessCapabilities = {
    steer: true,
    planMode: true,
    contextBreakdown: true,
    promptSuggestions: true,
    ultracode: true,
    directGoalClear: false,
    accent: "primary",
    mcpStatus: true,
    nativeModes: {
      plan: "plan",
      ask: "default",
      auto: "acceptEdits",
      review: "auto",
      full: "bypassPermissions",
    },
  };
  readonly #options: ClaudeAdapterOptions;
  readonly #now: () => number;
  readonly #quotaListeners = new Set<(quota: Quota) => void>();
  #executable: string | null = null;
  #quota: Quota | null = null;

  constructor(options: ClaudeAdapterOptions) {
    this.#options = options;
    this.runtime = claudeRuntime(options.processes);
    this.#now = options.now ?? Date.now;
  }

  ruleFiles(input: RuleFileInput): Promise<RuleFile[]> {
    return claudeRuleFiles(input);
  }

  async detect(options?: import("../contract.ts").CliDetectionOptions): Promise<DetectionResult> {
    let checkingAccount = false;
    try {
      const path = await this.#options.path();
      const executable =
        options?.launch === undefined ? systemPath(this.runtime.systemBinaryNames, path) : options.launch?.command;
      if (!executable) return { state: "not_installed", message: "claude was not found on the login shell's PATH" };
      const env = { ...process.env, PATH: path };
      const version = await this.#version(executable, env);
      if (!version.ok) return { state: "error", message: version.message, at: this.#now() };
      if (compareVersions(version.value, MINIMUM_VERSIONS.claude) < 0) {
        return { state: "version_too_old", version: version.value, minimum: MINIMUM_VERSIONS.claude, executable };
      }
      checkingAccount = true;
      const auth = await this.#options.processes.run({
        command: executable,
        args: ["auth", "status", "--json"],
        label: "claude auth status",
        env,
        timeoutMs: 15_000,
      });
      const diagnostic = () => `${auth.stderr}\n${auth.stdout}`;
      if (auth.timedOut) return accountCheckError("claude auth status timed out", this.#now(), diagnostic(), true);
      let status: Obj;
      try {
        status = obj(JSON.parse(auth.stdout));
      } catch {
        return accountCheckError(
          `claude auth status failed (${auth.code === null ? `signal ${auth.signal}` : `exit ${auth.code}`})`,
          this.#now(),
          auth.code === 0 ? "" : diagnostic(),
        );
      }
      if (status.loggedIn !== true) {
        return {
          state: "not_logged_in",
          version: version.value,
          message: "claude is not signed in (run `claude auth login`)",
        };
      }
      this.#executable = executable;
      const method = str(status.authMethod) ?? "";
      return {
        state: "ready",
        version: version.value,
        executable,
        account: {
          label: str(status.email),
          plan: str(status.subscriptionType),
          // Not on a subscription means requests are billed elsewhere (say so in the provider status).
          billing:
            status.apiProvider !== undefined && status.apiProvider !== "firstParty"
              ? "third_party"
              : method === "claude.ai"
                ? "subscription"
                : method
                  ? "api_key"
                  : "unknown",
        },
      };
    } catch (error) {
      if (checkingAccount) return accountCheckError(message(error), this.#now());
      return { state: "error", message: message(error), at: this.#now() };
    }
  }

  async discover(): Promise<ProviderDiscovery> {
    return this.#probe(async (q) => {
      const init = obj(await q.initializationResult());
      const supportsFast = Array.isArray(init.models) && init.models.some((m) => obj(m).supportsFastMode === true);
      // Waits for the account check only when some model could use it.
      const fast = supportsFast
        ? await settleFastMode(init, () => q.reinitialize())
        : { available: null, reason: null };
      const models: ModelInfo[] = (Array.isArray(init.models) ? init.models : []).map((raw) => {
        const m = obj(raw);
        const efforts = (Array.isArray(m.supportedEffortLevels) ? m.supportedEffortLevels : []).filter(
          (e): e is Effort => typeof e === "string" && CLAUDE_EFFORTS.has(e),
        );
        return {
          id: str(m.value) ?? "",
          label: str(m.displayName) ?? str(m.value) ?? "",
          efforts,
          defaultEffort: null,
          speeds:
            m.supportsFastMode === true
              ? [
                  {
                    id: "fast",
                    label: "Fast",
                    available: fast.available,
                    disabledReason: fast.reason,
                    extraBilling: true,
                  },
                ]
              : [],
          isDefault: m.value === "default",
          // `default` and `opus` are the same model under other names (SDK 0.3.337 `ModelInfo.resolvedModel`).
          resolvedModel: str(m.resolvedModel),
        };
      });
      // The plugins Claude Code loads: only a reload answers with them (no MCP server starts in a probe).
      const plugins = await q.reloadPlugins().then(
        (reloaded) => claudePlugins(reloaded.plugins),
        (error: unknown) => {
          this.#options.log("claude: listing plugins failed", error);
          return null;
        },
      );
      return { models, commands: claudeCommands(init.commands), plugins };
    });
  }

  async readQuota(): Promise<Quota> {
    try {
      const quota = await this.#probe(async (q) =>
        claudeQuotaFromUsage(
          await q.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true }),
          this.#now(),
        ),
      );
      this.#quota = quota;
      return quota;
    } catch (error) {
      return { state: "unavailable", message: message(error), updatedAt: this.#now() };
    }
  }

  onQuotaChanged(listener: (quota: Quota) => void): () => void {
    this.#quotaListeners.add(listener);
    return () => this.#quotaListeners.delete(listener);
  }

  async openSession(input: OpenSessionInput): Promise<SessionRuntime> {
    const executable = this.#requireExecutable();
    const path = await this.#options.path();
    // A session that is gone fails only once the first message is sent; caught here, the Host starts a new one
    // with the whole handoff instead.
    if (input.resume && (await this.#sessionExists(input.resume, input.cwd)) === false) {
      throw new ResumeUnavailable(`Claude Code has no session ${input.resume} to resume`);
    }
    const fork = input.side?.mainNativeId ?? null;
    if (fork && (await this.#sessionExists(fork, input.cwd)) === false) {
      throw new ResumeUnavailable(`Claude Code has no session ${fork} to fork a side chat from`);
    }
    const preface = input.side
      ? await sidePreface(this.#options.sessionFiles ?? SDK_SESSION_FILES, input.side, this.#options.log)
      : [];
    const session = new ClaudeSession(this, input, preface);
    session.start(this.sessionOptions(executable, path, input, session));
    return session;
  }

  #sessionExists(sessionId: string, cwd: string): Promise<boolean | null> {
    const check =
      this.#options.sessionExists ??
      // Searched in every project folder: Claude Code keys them by the folder it resolved, which may differ
      // from ours (symbolic links).
      ((id: string) => getSessionInfo(id).then((info) => info !== undefined));
    return check(sessionId, cwd).catch((error: unknown) => {
      this.#options.log(`claude: could not check session ${sessionId}, resuming it anyway`, error);
      return null;
    });
  }

  async close(): Promise<void> {}

  /**
   * A copy of a session with the SDK's own fork (reads and writes the transcript, no CLI process), cut
   * after the turn's last message (`upTo.anchor`, a transcript uuid). The copy's uuids are matched to the original's.
   */
  async forkConversation(
    input: ForkConversationInput,
  ): Promise<{ nativeThreadId: string; anchors: Map<string, string> | null }> {
    const files = this.#options.sessionFiles ?? SDK_SESSION_FILES;
    const { anchor } = input.upTo;
    if (anchor === null) throw new Error("the turn left no message id to cut the session at");
    const chain = await files.messages(input.nativeThreadId);
    const end = chain.findIndex((m) => m.uuid === anchor) + 1;
    if (end === 0) throw new Error(`Claude Code's session ${input.nativeThreadId} has no message ${anchor}`);
    const nativeThreadId = await files.fork(input.nativeThreadId, anchor);
    const anchors = forkedUuids(chain.slice(0, end), await files.messages(nativeThreadId));
    // Not what was read up to the cut: the copy is not taken (left on disk, unused).
    if (anchors.size === 0) {
      throw new Error(`the copy ${nativeThreadId} of Claude Code's session ${input.nativeThreadId} does not line up`);
    }
    return { nativeThreadId, anchors };
  }

  /** The package goes inline before the message, which a slash command must start. */
  acceptsHandoff(text: string): boolean {
    return !text.trimStart().startsWith("/");
  }

  /** Applies a rate_limit_event to the last quota read and tells listeners. */
  applyRateLimit(info: unknown): void {
    const next = claudeQuotaFromRateLimitEvent(this.#quota, info, this.#now());
    if (!next) return;
    this.#quota = next;
    for (const listener of this.#quotaListeners) listener(next);
  }

  sessionOptions(executable: string, path: string, input: OpenSessionInput, session: ClaudeSession): Options {
    const { selection } = input;
    return {
      pathToClaudeCodeExecutable: executable,
      spawnClaudeCodeProcess: (o) => session.attach(this.#spawn(o.command, o.args, o.cwd, o.env)),
      cwd: input.cwd,
      env: { ...process.env, PATH: path },
      model: selection.model,
      ...(selection.effort ? { effort: claudeEffort(selection.effort) } : {}),
      settingSources: ["user", "project", "local"],
      systemPrompt: {
        type: "preset",
        preset: "claude_code",
        ...(input.suco ? { append: input.suco.instructions } : {}),
      },
      // Suco's server comes on top of the user's own; its tools never ask: Suco checks each call itself.
      ...(input.suco
        ? {
            mcpServers: {
              suco: {
                type: "http" as const,
                url: input.suco.url,
                headers: { Authorization: `Bearer ${input.suco.token}` },
              },
            },
            allowedTools: ["mcp__suco__*"],
          }
        : {}),
      permissionMode: CLAUDE_PERMISSION_MODES[input.permissionMode],
      // Lets ⇧Tab switch to full access without restarting the session.
      allowDangerouslySkipPermissions: true,
      canUseTool: session.canUseTool,
      onElicitation: session.onElicitation,
      includePartialMessages: true,
      // Keep the SDK channel open. A session-only flag can mute it without losing the conversation.
      promptSuggestions: true,
      // Thinking summaries shown (the CLI omits the text by default): only the display, so each model keeps the
      // thinking it supports, non-adaptive ones included, and the user's own switch for thinking itself still holds.
      settings: {
        fastMode: selection.speed === "fast",
        ultracode: selection.ultracode,
        showThinkingSummaries: true,
        ...(input.promptSuggestions === false && { promptSuggestionEnabled: false }),
      },
      // A side chat is never kept: a temporary fork of the main conversation as it is, or a new one.
      ...(input.side
        ? {
            persistSession: false,
            ...(input.side.mainNativeId ? { resume: input.side.mainNativeId, forkSession: true } : {}),
          }
        : input.resume
          ? { resume: input.resume }
          : { sessionId: session.nativeThreadId }),
    };
  }

  /** A session's CLI and the process groups of the commands it started (they run in groups of their own). */
  processGroups(managed: ManagedProcess): Promise<GroupRef[]> {
    return this.#options.processes.treeGroups(managed);
  }

  /** Resolves with the groups still running. */
  stopProcessGroups(groups: readonly GroupRef[]): Promise<GroupRef[]> {
    return this.#options.processes.stopGroups(groups, FORCE_STOP_GRACE_MS);
  }

  #spawn(command: string, args: string[], cwd: string | undefined, env: NodeJS.ProcessEnv): ManagedProcess {
    const managed = this.#options.processes.spawn({
      command,
      args,
      cwd,
      env,
      label: "claude",
      stdio: ["pipe", "pipe", "pipe"],
    });
    const stderr: string[] = [];
    managed.child.stderr?.setEncoding("utf8");
    managed.child.stderr?.on("data", (chunk: string) => {
      stderr.push(chunk);
      if (stderr.length > 20) stderr.shift();
    });
    void managed.exited.then(({ code, signal }) => {
      // 143 = SIGTERM, how sessions are closed.
      if (code !== 0 && code !== null && code !== 143)
        this.#options.log(
          `claude exited (code ${code}${signal ? `, ${signal}` : ""}): ${stderr.join("").slice(-1000)}`,
        );
    });
    return managed;
  }

  async complete(prompt: string, options?: CompleteOptions): Promise<string> {
    const executable = this.#requireExecutable();
    const path = await this.#options.path();
    const q = query({
      prompt,
      options: {
        pathToClaudeCodeExecutable: executable,
        spawnClaudeCodeProcess: (o) => this.#spawn(o.command, o.args, o.cwd, o.env).child as unknown as SpawnedProcess,
        cwd: homedir(),
        model: options?.model ?? "haiku",
        ...(options?.effort ? { effort: claudeEffort(options.effort) } : {}),
        settingSources: [],
        persistSession: false,
        settings: { disableAllHooks: true, ...(options?.speed === "fast" ? { fastMode: true } : {}) },
        mcpServers: {},
        strictMcpConfig: true,
        tools: [],
        maxTurns: 1,
        env: { ...process.env, PATH: path, ENABLE_CLAUDEAI_MCP_SERVERS: "false" },
      },
    });
    try {
      for await (const answer of q) {
        if (answer.type !== "result") continue;
        if (answer.subtype === "success") return answer.result;
        throw new Error(`claude answered ${answer.subtype}`);
      }
      throw new Error("claude ended without an answer");
    } finally {
      q.close();
    }
  }

  /** A short-lived query that starts no MCP servers, hooks or session file (~180 ms). */
  async #probe<T>(fn: (q: Query) => Promise<T>): Promise<T> {
    const executable = this.#requireExecutable();
    const path = await this.#options.path();
    const input = new InputQueue();
    const q = query({
      prompt: input,
      options: {
        pathToClaudeCodeExecutable: executable,
        spawnClaudeCodeProcess: (o) => this.#spawn(o.command, o.args, o.cwd, o.env).child as unknown as SpawnedProcess,
        cwd: homedir(),
        settingSources: ["user"],
        persistSession: false,
        settings: { disableAllHooks: true, fastMode: true },
        mcpServers: {},
        strictMcpConfig: true,
        allowedTools: [],
        env: { ...process.env, PATH: path, ENABLE_CLAUDEAI_MCP_SERVERS: "false" },
      },
    });
    try {
      return await fn(q);
    } finally {
      input.close();
      q.close();
    }
  }

  async #version(
    executable: string,
    env: NodeJS.ProcessEnv,
  ): Promise<{ ok: true; value: string } | { ok: false; message: string }> {
    const result = await this.#options.processes.run({
      command: executable,
      args: ["--version"],
      label: "claude --version",
      env,
      timeoutMs: 15_000,
    });
    const parsed = readVersionOutput("claude --version", result);
    return "error" in parsed ? { ok: false, message: parsed.error } : { ok: true, value: parsed.version };
  }

  #requireExecutable(): string {
    if (!this.#executable) throw new Error("claude is not available (run detect first)");
    return this.#executable;
  }
}

function claudeEffort(effort: Effort): ClaudeEffort {
  if (!CLAUDE_EFFORTS.has(effort)) throw new Error(`Claude has no effort level "${effort}"`);
  return effort as ClaudeEffort;
}

interface Pending {
  kind: "tool" | "elicitation";
  resolve: (answer: RuntimeAnswer) => void;
}

export class ClaudeSession implements SessionRuntime {
  readonly nativeThreadId: string;
  readonly #adapter: ClaudeAdapter;
  readonly #emit: (event: HarnessEvent) => void;
  readonly #input = new InputQueue();
  readonly #mapper = new ClaudeSessionMapper(() => randomUUID());
  readonly #pending = new Map<string, Pending>();
  #query: (Query & QueryExtras) | null = null;
  /** The CLI process the SDK started for this session. */
  #process: ManagedProcess | null = null;
  /** What a failed `forceStop` could not end, kept for a retry (the CLI may be gone by then, its commands not). */
  #forceGroups: GroupRef[] = [];
  #forcing: Promise<ForceStopResult> | null = null;
  #closed = false;
  /** The files the user attached in this session: Claude reads them without asking (`readsAttachedFile`). */
  readonly #attached = new Set<string>();
  /** A side chat's session (`OpenSessionInput.side`): read-only in `plan` for sure (`canUseTool`). */
  readonly #side: boolean;
  /** The mode in effect as last applied (a side chat refuses changes in `plan`). */
  #mode: PermissionMode;
  /** What goes before the side chat's first message; `null` once it went (or for any other session). */
  #preface: (string | null)[] | null;

  constructor(adapter: ClaudeAdapter, input: OpenSessionInput, preface: (string | null)[] = []) {
    this.#adapter = adapter;
    this.#emit = input.onEvent;
    // A side chat's id is its own label only: the provider's temporary fork is never resumed by it.
    this.nativeThreadId = input.resume ?? randomUUID();
    this.#side = input.side !== undefined;
    this.#mode = input.permissionMode;
    this.#preface = preface.some((p) => p) ? preface : null;
  }

  start(options: Options): void {
    const q = query({ prompt: this.#input, options });
    this.#query = q;
    void (async () => {
      try {
        for await (const sdkMessage of q) {
          if (sdkMessage.type === "rate_limit_event") this.#adapter.applyRateLimit(sdkMessage.rate_limit_info);
          for (const event of this.#mapper.map(sdkMessage)) {
            if (event.type === "turn.completed" && event.usage && event.usage.contextTokens === null) {
              event.usage = await this.#withContextUse(q, event.usage);
            }
            this.#emit(event);
          }
        }
        if (!this.#closed) this.#fail("the Claude session ended unexpectedly");
      } catch (error) {
        if (!this.#closed) this.#fail(message(error));
      }
    })();
  }

  /**
   * The context in use after a turn, which Claude's result does not carry: `getContextUsage` summary (about 30 ms). Unknown when it fails or takes too long.
   */
  async #withContextUse(q: Query, usage: TokenUsage): Promise<TokenUsage> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), CONTEXT_USAGE_TIMEOUT_MS)));
    try {
      const context = await Promise.race([q.getContextUsage({ detail: "summary" }).catch(() => null), timeout]);
      if (!context || !(context.totalTokens >= 0) || !(context.maxTokens > 0)) return usage;
      return {
        ...usage,
        contextTokens: Math.round(context.totalTokens),
        contextWindow: Math.round(context.maxTokens),
        contextCategories: contextCategories(context.categories),
      };
    } finally {
      clearTimeout(timer);
    }
  }

  readonly canUseTool: CanUseTool = (toolName, input, options) => {
    if (readsAttachedFile(toolName, input, options, this.#attached, realPath))
      return Promise.resolve({ behavior: "allow", updatedInput: input });
    const toolUseId = str((options as Obj).toolUseID) ?? randomUUID();
    // A read-only side chat changes nothing, whatever the model insists on: not left to plan mode alone.
    if (this.#side && this.#mode === "plan" && !SIDE_READ_ONLY_TOOLS.has(toolName)) {
      this.#mapper.markDeclined(toolUseId);
      return Promise.resolve({ behavior: "deny", message: SIDE_READ_ONLY_DENIAL });
    }
    const request: RuntimeRequest =
      toolName === "ExitPlanMode"
        ? { kind: "plan_approval", plan: str(input.plan) ?? "" }
        : {
            kind: "tool_approval",
            tool: claudeTool(toolName, input),
            reason: str(options.decisionReason) ?? str(options.blockedPath),
            allowForSession: (options.suggestions?.length ?? 0) > 0,
          };
    return this.#ask(toolUseId, "tool", request, options.signal).then((answer): PermissionResult => {
      if (answer.kind === "approve") {
        const keep: PermissionUpdate[] | undefined = answer.scope === "session" ? options.suggestions : undefined;
        return { behavior: "allow", updatedInput: input, ...(keep ? { updatedPermissions: keep } : {}) };
      }
      this.#mapper.markDeclined(toolUseId);
      return { behavior: "deny", message: (answer.kind === "deny" && answer.message) || DENIED };
    });
  };

  readonly onElicitation: OnElicitation = (request, options) => {
    const runtime: RuntimeRequest = {
      kind: "elicitation",
      server: request.serverName,
      message: request.message,
      schema: request.requestedSchema ?? null,
      schemaTruncated: false,
      url: request.mode === "url" ? (request.url ?? null) : null,
    };
    return this.#ask(options.requestId, "elicitation", runtime, options.signal).then((answer): ElicitationResult => {
      if (answer.kind === "elicitation")
        return { action: answer.action, ...(answer.content ? { content: answer.content } : {}) };
      return answer.kind === "approve" ? { action: "accept", content: {} } : { action: "decline" };
    });
  };

  async startTurn(turnInput: TurnInput): Promise<void> {
    // A side chat's preface goes before its first message, not before a slash command (which must start the text).
    const prefaced = this.#preface !== null && !turnInput.text.trimStart().startsWith("/");
    const input = prefaced ? { ...turnInput, text: withSidePreface(turnInput.text, this.#preface!) } : turnInput;
    // Built first (it reads image attachments): a message that cannot be built is never reported as started.
    const sdkMessage = userMessage(input);
    if (prefaced) this.#preface = null;
    this.#attach(input);
    for (const event of this.#mapper.startTurn(randomUUID(), input.inputId, input.text)) this.#emit(event);
    this.#input.push(sdkMessage);
  }

  async steerTurn(input: TurnInput): Promise<void> {
    if (input.messageQuestionReply) {
      throw new SteerRejected("message question replies are not supported by claude");
    }
    if (!this.#mapper.turnId) throw new SteerRejected();
    this.#mapper.expectSteer(input.inputId);
    const sdkMessage = userMessage(input, "next");
    this.#attach(input);
    // 'next' joins the running turn after the current tool call.
    this.#input.push(sdkMessage);
  }

  #attach(input: TurnInput): void {
    for (const a of input.attachments) if (a.kind === "file") this.#attached.add(a.path);
  }

  async interruptTurn(): Promise<void> {
    if (!this.#mapper.turnId || !this.#query) return;
    this.#mapper.markInterrupting();
    await this.#query.interrupt();
  }

  async respondToRequest(requestId: string, answer: RuntimeAnswer): Promise<void> {
    const pending = this.#pending.get(requestId);
    if (!pending) throw new Error(`no open request ${requestId}`);
    this.#pending.delete(requestId);
    pending.resolve(answer);
    this.#emit({ type: "request.resolved", requestId });
  }

  /** Claude applies a mode to the running turn too, so `current` and `next` are the same. */
  async setPermissionMode(mode: PermissionMode): Promise<AppliedPermissionMode> {
    const q = this.#requireQuery();
    let candidate: PermissionMode | null = mode;
    let lastError: unknown = null;
    // e.g. full access when the user's Claude settings disable bypass: fall back stricter.
    while (candidate) {
      try {
        // The mode in effect is what Claude answers, not what was asked (SDK 0.3.337); none named: unconfirmed.
        const response = await q.setPermissionMode(CLAUDE_PERMISSION_MODES[candidate]);
        const applied = SUCO_MODES.get(str(obj(response).mode) ?? "") ?? null;
        // Unconfirmed counts as the stricter of the two for a side chat's guard: still read-only if `plan` was asked.
        this.#mode = applied ?? (candidate === "plan" ? "plan" : this.#mode);
        return { current: applied, next: applied };
      } catch (error) {
        lastError = error;
        candidate = STRICTER[candidate];
      }
    }
    throw new Error(`could not set any permission mode: ${message(lastError)}`);
  }

  async setPromptSuggestions(enabled: boolean): Promise<void> {
    // Remove our override on enable so the user's own Claude setting still wins.
    await this.#requireQuery().applyFlagSettings({ promptSuggestionEnabled: enabled ? null : false });
  }

  async setModel(selection: ModelSelection): Promise<void> {
    const q = this.#requireQuery();
    const effortLevel = selection.effort ? claudeEffort(selection.effort) : null;
    await q.setModel(selection.model);
    // effortLevel without ultracode turns ultracode off: always send both.
    await q.applyFlagSettings({ effortLevel, ultracode: selection.ultracode, fastMode: selection.speed === "fast" });
  }

  async mcpServers(): Promise<McpServer[]> {
    return claudeMcpServers(await this.#requireQuery().mcpServerStatus());
  }

  async mcpLogin(server: string): Promise<McpLoginStart> {
    const q = this.#requireQuery();
    if (!q.mcpAuthenticate) throw new Error("this Claude Code version cannot sign in to MCP servers from the SDK");
    const response = obj(await q.mcpAuthenticate(server));
    const authorizationUrl = str(response.authUrl);
    if (!authorizationUrl) {
      // Nothing to open: already signed in.
      this.#emit({ type: "mcp.loginCompleted", server, success: true, error: null });
      void this.#refreshMcp();
    }
    return { authorizationUrl, callbackExpected: response.callbackExpected === true };
  }

  async mcpSubmitCallback(server: string, callbackUrl: string): Promise<void> {
    const q = this.#requireQuery();
    if (!q.mcpSubmitOAuthCallbackUrl) throw new Error("this Claude Code version cannot take an MCP sign-in callback");
    try {
      await q.mcpSubmitOAuthCallbackUrl(server, callbackUrl);
    } catch (error) {
      this.#emit({ type: "mcp.loginCompleted", server, success: false, error: message(error) });
      throw error;
    }
    this.#emit({ type: "mcp.loginCompleted", server, success: true, error: null });
    void this.#refreshMcp();
  }

  async #refreshMcp(): Promise<void> {
    try {
      this.#emit({ type: "mcp.updated", servers: await this.mcpServers() });
    } catch {
      // Status stays as last reported; the client can ask again (mcp.status).
    }
  }

  /** Keeps the CLI process the SDK spawns, for `forceStop`. */
  attach(managed: ManagedProcess): SpawnedProcess {
    this.#process = managed;
    return managed.child as unknown as SpawnedProcess;
  }

  /**
   * Each session is its own CLI process: ending it, with the commands it started, stops the turn for sure.
   * The process tree is taken first (once the CLI exits, its commands are no longer found under it), then the
   * session is closed, so the CLI's end is not reported as the session failing.
   */
  forceStop(): Promise<ForceStopResult> {
    // Calls that overlap share one attempt: each would otherwise take and shrink the same groups.
    this.#forcing ??= this.#forceStop().finally(() => {
      this.#forcing = null;
    });
    return this.#forcing;
  }

  async #forceStop(): Promise<ForceStopResult> {
    const managed = this.#process;
    const found = managed ? await this.#adapter.processGroups(managed) : [];
    // Kept before the CLI is closed: once it exits, its commands are no longer found under it, so a failure
    // from here on must not lose them.
    this.#forceGroups = mergeGroups(this.#forceGroups, found);
    await this.close();
    if (this.#forceGroups.length > 0) this.#forceGroups = await this.#adapter.stopProcessGroups(this.#forceGroups);
    if (this.#forceGroups.length > 0) {
      throw new Error(`claude${managed ? ` (pid ${managed.pid})` : ""} or a command it started is still running`);
    }
    return "stopped";
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    for (const pending of this.#pending.values()) pending.resolve({ kind: "deny", message: null });
    this.#pending.clear();
    this.#input.close();
    this.#query?.close();
  }

  #ask(requestId: string, kind: Pending["kind"], request: RuntimeRequest, signal: AbortSignal): Promise<RuntimeAnswer> {
    return new Promise((resolve) => {
      this.#pending.set(requestId, { kind, resolve });
      signal.addEventListener(
        "abort",
        () => {
          // The CLI gave up on the request (turn interrupted): settle it and tell the Host.
          if (!this.#pending.delete(requestId)) return;
          resolve({ kind: "deny", message: null });
          this.#emit({ type: "request.resolved", requestId });
        },
        { once: true },
      );
      this.#emit({ type: "request.opened", turnId: this.#mapper.turnId, requestId, request });
    });
  }

  #fail(reason: string): void {
    this.#closed = true;
    this.#pending.clear();
    this.#emit({ type: "session.failed", message: reason });
  }

  #requireQuery(): Query & QueryExtras {
    if (!this.#query || this.#closed) throw new Error("the Claude session is closed");
    return this.#query;
  }
}

function realPath(path: string): string | null {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
}

function userMessage(input: TurnInput, priority?: "next"): SDKUserMessage {
  const withReminder = input.conflictReminder ? `${input.conflictReminder}\n\n${input.text}` : input.text;
  const text = withHandoff(withFileAttachments(withReminder, input.attachments), input.handoff);
  const images = numberedImages(input.attachments);
  // Images go as image blocks (read here, the CLI gets them inline), each after its number and name; everything
  // else as text.
  const content =
    images.length === 0
      ? text
      : [
          ...images.flatMap(({ label, image }) => [
            { type: "text" as const, text: label },
            {
              type: "image" as const,
              source: {
                type: "base64" as const,
                media_type: image.mime as "image/png" | "image/jpeg" | "image/gif" | "image/webp",
                data: readRegular(image.path, image.expected).toString("base64"),
              },
            },
          ]),
          ...(text ? [{ type: "text" as const, text }] : []),
        ];
  return {
    type: "user",
    message: { role: "user", content },
    parent_tool_use_id: null,
    uuid: input.inputId as SDKUserMessage["uuid"] & string,
    origin: { kind: "human" },
    ...(priority ? { priority } : {}),
  };
}
