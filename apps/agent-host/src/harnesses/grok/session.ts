// Per-session Grok Build ACP runtime (one isolated `grok agent stdio` process per active session).
import { randomUUID } from "node:crypto";
import {
  atLeastAsStrict,
  Effort,
  type EffortSource,
  type McpLoginStart,
  type McpServer,
  type MessageSkillMention,
  type ModelInfo,
  type ModelSelection,
  type NativeCommand,
  type PermissionMode,
  type RuntimeAnswer,
  UnsupportedEffortError,
} from "@suco/protocol";
import { StructuredHostError } from "../../errors.ts";
import type { Log } from "../../log.ts";
import type { InputPart } from "../../skills/contract.ts";
import { parseAcpAvailableCommands } from "../acp/commands.ts";
import { type AcpJsonRpcClient, AcpRpcError } from "../acp/jsonRpcClient.ts";
import {
  type AppliedPermissionMode,
  type ForceStopResult,
  type HarnessEvent,
  LaunchPermissionChanged,
  type OpenSessionInput,
  type SessionRuntime,
  type TurnInput,
} from "../contract.ts";
import { satisfiesPermissionMode } from "../permissionSupport.ts";
import { GrokApprovalController } from "./approvals.ts";
import {
  classifyGrokStopReason,
  extractGrokUsage,
  formatGrokTurnError,
  GrokSessionMapper,
  normalizeGrokToolCallId,
  redactGrokSecret,
  sanitizeGrokError,
  sanitizeGrokLog,
} from "./mapping.ts";
import { GROK_PERMISSION_POLICIES } from "./permissions.ts";
import { GrokInputCompiler, type GrokSkillHandle } from "./skills.ts";
import {
  GROK_ACP_ERROR_CODES,
  type AcpNotification,
  type AcpServerRequest,
  type GrokConfigOption,
  type GrokPromptContentBlock,
  type GrokRequestPermissionParams,
  type GrokSessionOpenResult,
  type GrokSessionPromptResult,
  type GrokSessionSetConfigOptionResult,
  type GrokSessionSetModelResult,
} from "./protocol.ts";

const CLOSE_CALL_TIMEOUT_MS = 3_000;
const CONTROL_CALL_TIMEOUT_MS = 60_000;
const MCP_STATUS_UNSUPPORTED = "Grok Build does not support live MCP server status queries";
const MCP_LOGIN_UNSUPPORTED = "Grok Build does not support interactive MCP login through Suco";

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

function promptErrorDetail(result: GrokSessionPromptResult | null | undefined): string | null {
  if (!result || typeof result !== "object") return null;
  const raw = result as Record<string, unknown>;
  const meta = result._meta && typeof result._meta === "object" ? result._meta : null;
  for (const candidate of [raw.error, raw.message, raw.reason, meta?.error, meta?.message, meta?.reason]) {
    if (typeof candidate === "string" && candidate.trim() !== "") return candidate.trim();
  }
  return null;
}

function assertControlResult(result: unknown): asserts result is Record<string, unknown> {
  if (!result || typeof result !== "object" || Array.isArray(result)) {
    throw new Error("Invalid Grok ACP control response");
  }
}

/** A successful empty object acknowledges set_mode. Any reported mode must agree with `expectedMode`. */
function conflictingAckMode(raw: Record<string, unknown>, expectedMode: string): string | null {
  const modes =
    raw.modes && typeof raw.modes === "object" && !Array.isArray(raw.modes)
      ? (raw.modes as Record<string, unknown>)
      : null;
  for (const candidate of [raw.currentModeId, raw.modeId, modes?.currentModeId]) {
    if (candidate === undefined) continue;
    if (typeof candidate !== "string" || !candidate.trim()) throw new Error("Invalid Grok ACP mode response");
    if (candidate.trim() !== expectedMode) return candidate.trim();
  }
  return null;
}

export interface GrokSessionHost {
  modelInfo(modelId: string): ModelInfo | undefined;
  forget(session: GrokSession): void;
  closing(sessionId: string, done: Promise<void>): void;
  log(...parts: unknown[]): void;
  notifySessionCommandsChanged?(cwd: string, nativeThreadId: string): void;
  resolveTurnParts?(
    cwd: string,
    nativeThreadId: string,
    text: string,
    mentions: readonly MessageSkillMention[] | undefined,
  ): Promise<InputPart<GrokSkillHandle>[]>;
  readonly inputCompiler?: GrokInputCompiler;
}

export interface GrokSessionConfig {
  host: GrokSessionHost;
  client: AcpJsonRpcClient;
  sessionId: string;
  input: OpenSessionInput;
  openResult: GrokSessionOpenResult;
  sucoServerName: string | null;
  /** Commands advertised in `initialize._meta.availableCommands` before the first `available_commands_update`. */
  initialCommands?: NativeCommand[] | null;
  /** Optional RPC timeout override for control calls (`set_model`/`set_config_option`/`set_mode`) in tests. */
  controlTimeoutMs?: number;
}

interface ActiveTurnState {
  turnId: string;
  interrupting: boolean;
  /** Set synchronously via `onSyncSettled` when `session/prompt` settles, closing the same-batch approval window. */
  promptSettled: boolean;
  settled: boolean;
}

function parseReasoningEffortConfig(configOptions: readonly GrokConfigOption[] | undefined): {
  found: boolean;
  efforts: Effort[] | null;
  current: Effort | null;
  rawCurrent: string | null;
} {
  if (!Array.isArray(configOptions)) return { found: false, efforts: null, current: null, rawCurrent: null };
  const option = configOptions.find(
    (opt) =>
      opt?.id === "reasoning_effort" || opt?.category === "reasoning_effort" || opt?.category === "thought_level",
  );
  if (!option) return { found: false, efforts: null, current: null, rawCurrent: null };
  const efforts = Array.isArray(option.options)
    ? option.options.flatMap((entry: { value?: unknown }) => {
        const parsed = Effort.safeParse(entry?.value);
        return parsed.success ? [parsed.data] : [];
      })
    : null;
  const rawCurrent =
    typeof option.currentValue === "string" && option.currentValue.trim() !== "" ? option.currentValue.trim() : null;
  const currentParsed = rawCurrent !== null ? Effort.safeParse(rawCurrent) : null;
  return {
    found: true,
    efforts,
    current: currentParsed?.success ? currentParsed.data : null,
    rawCurrent,
  };
}

export class GrokSession implements SessionRuntime {
  readonly nativeThreadId: string;
  readonly canClearEffort = false;
  readonly cwd: string;
  readonly #host: GrokSessionHost;
  readonly #log: Log;
  readonly #client: AcpJsonRpcClient;
  readonly #mapper: GrokSessionMapper;
  readonly #approvals: GrokApprovalController;
  readonly #emit: (event: HarnessEvent) => void;
  readonly #currentPermissionMode: (() => PermissionMode | null) | undefined;
  readonly #launchMode: PermissionMode;
  readonly #expectedAcpMode: string;
  readonly #sucoServerName: string | null;
  readonly #sucoToken: string | null;
  readonly #controlTimeoutMs: number;
  #pendingInstructions: string | null;
  #pendingSidePreface: string | null;
  readonly #initialCommands: NativeCommand[] | null;
  #availableCommands: NativeCommand[] | null = null;
  #initialized = false;
  #tightened = false;
  #currentAcpMode: string | null;
  #modeEpoch = 0;
  #permissionSeq = 0;
  #appliedModel: string | null;
  #appliedEffort: Effort | null = null;
  #effortRevision = 0;
  #supportedEfforts: Effort[] | null = null;
  #lastResolvedEffort: { effort: Effort | null; source: EffortSource } | null = null;
  #activeTurn: ActiveTurnState | null = null;
  #startingTurn: { interrupted: boolean } | null = null;
  #closed = false;
  #failed = false;
  #reclaimed = false;
  #forceStopping = false;
  #closePromise: Promise<void> | null = null;
  #forceStopPromise: Promise<ForceStopResult> | null = null;
  #unsubscribeNotification: (() => void) | null = null;
  #unsubscribeExit: (() => void) | null = null;

  constructor(config: GrokSessionConfig) {
    this.#host = config.host;
    this.#sucoToken = config.input.suco?.token ?? null;
    this.#log = sanitizeGrokLog((...parts) => config.host.log(...parts), this.#sucoToken);
    this.#client = config.client;
    this.nativeThreadId = config.sessionId;
    this.cwd = config.input.cwd;
    this.#emit = config.input.onEvent;
    this.#currentPermissionMode = config.input.currentPermissionMode;
    this.#launchMode = config.input.permissionMode;
    this.#expectedAcpMode = GROK_PERMISSION_POLICIES[this.#launchMode].acp;
    const isSide = Boolean(config.input.side);
    const allowSuco = this.#launchMode !== "plan" && !isSide;
    this.#sucoServerName = allowSuco ? config.sucoServerName : null;
    this.#controlTimeoutMs = config.controlTimeoutMs ?? CONTROL_CALL_TIMEOUT_MS;
    this.#pendingInstructions =
      allowSuco && config.input.suco?.instructions?.trim() ? config.input.suco.instructions : null;
    this.#pendingSidePreface = config.input.side?.preface?.trim() ? config.input.side.preface : null;
    this.#initialCommands = config.initialCommands ?? null;
    this.#mapper = new GrokSessionMapper(this.#sucoServerName);
    this.#approvals = new GrokApprovalController({
      sessionId: config.sessionId,
      emit: this.#emit,
      markDeclined: (toolCallId) => this.#mapper.markDeclined(toolCallId),
    });
    // Start fail-closed until `initializeSettings` confirms the expected native ACP mode and model settings.
    this.#currentAcpMode =
      typeof config.openResult.modes?.currentModeId === "string" && config.openResult.modes.currentModeId.trim() !== ""
        ? config.openResult.modes.currentModeId.trim()
        : null;
    this.#appliedModel =
      typeof config.openResult.models?.currentModelId === "string" && config.openResult.models.currentModelId
        ? config.openResult.models.currentModelId
        : null;
    const effortConfig = parseReasoningEffortConfig(config.openResult.configOptions);
    if (effortConfig.found) {
      this.#supportedEfforts = effortConfig.efforts;
      this.#appliedEffort = effortConfig.current;
    }
  }

  get appliedPermissionMode(): AppliedPermissionMode {
    return this.#isModeConfirmed()
      ? { current: this.#launchMode, next: this.#launchMode }
      : { current: null, next: null };
  }

  requiresReopenForPermissionMode(mode: PermissionMode): boolean {
    return mode !== this.#launchMode;
  }

  get client(): AcpJsonRpcClient {
    return this.#client;
  }

  get commands(): NativeCommand[] | null {
    return this.#availableCommands ?? this.#initialCommands;
  }

  /** True only after this live session has received an ACP `available_commands_update` notification. */
  get hasSessionCommands(): boolean {
    return this.#availableCommands !== null;
  }

  /** True once this session has been closed/failed while underlying process reclamation has not yet succeeded. */
  get pendingReclaim(): boolean {
    return this.#closed && !this.#reclaimed;
  }

  resolvedEffort(): { effort: Effort | null; source: EffortSource } | null {
    if (this.#lastResolvedEffort && this.#lastResolvedEffort.effort !== this.#appliedEffort) {
      return { effort: this.#appliedEffort, source: this.#appliedEffort === null ? "unspecified" : "provider_default" };
    }
    return this.#lastResolvedEffort;
  }

  #recordNativeMode(mode: string | null): void {
    const confirmed = this.#isModeConfirmed();
    this.#currentAcpMode = mode;
    const nowConfirmed = this.#isModeConfirmed();
    if (confirmed && !nowConfirmed) {
      this.#approvals.cancelAll("declined", { emitResolved: !this.#closed });
    }
    if (confirmed !== nowConfirmed) this.#emit({ type: "session.permissionsChanged" });
  }

  attachClientListeners(earlyNotifications: readonly AcpNotification[] = []): void {
    this.#unsubscribeNotification?.();
    this.#unsubscribeExit?.();
    this.#unsubscribeNotification = this.#client.onNotification((n) => this.handleNotification(n));
    this.#client.setServerRequestHandler((req) => this.handleServerRequest(req));
    this.#unsubscribeExit = this.#client.onExit((reason) => this.fail(reason));
    for (const notification of earlyNotifications) {
      this.handleNotification(notification);
    }
  }

  async initializeSettings(
    selection: ModelSelection,
    mode: PermissionMode,
    effortSource?: EffortSource,
    authorizeNative?: () => void,
  ): Promise<void> {
    authorizeNative?.();
    if (!Object.hasOwn(GROK_PERMISSION_POLICIES, mode)) {
      throw new StructuredHostError(
        "permission_mode_unsupported",
        `Grok Build does not support permission mode "${mode}"`,
      );
    }
    if (mode !== this.#launchMode) {
      throw new Error(`Grok session launch mode mismatch (launched "${this.#launchMode}", requested "${mode}")`);
    }
    this.#assertOpenGrant();
    // Missing or non-matching native ACP mode MUST be explicitly switched and confirmed before allowing use.
    await this.#confirmExpectedAcpMode(authorizeNative);
    authorizeNative?.();
    this.#assertOpenGrant();
    await this.setModel(selection, {
      ...(effortSource ? { effortSource } : {}),
      ...(authorizeNative ? { authorizeNative } : {}),
    });
    if (this.#currentAcpMode !== this.#expectedAcpMode) {
      throw new Error(
        `Grok native mode changed to "${this.#currentAcpMode ?? "unknown"}" during session initialization`,
      );
    }
    if (authorizeNative) {
      try {
        authorizeNative();
      } catch (error) {
        await this.#failAndReclaim("Grok session authorization revoked during initialization");
        throw error;
      }
    }
    this.#assertOpenGrant();
    this.#initialized = true;
  }

  handleNotification(n: AcpNotification): void {
    if (this.#closed) return;
    if (n.method === "turn_completed" || n.method === "session/turn_completed") {
      const sid = typeof n.params.sessionId === "string" ? n.params.sessionId : null;
      if (sid && sid !== this.nativeThreadId) return;
      this.#mapper.recordTurnCompleted(n.params);
      return;
    }
    if (n.method !== "session/update") return;
    const sid = typeof n.params.sessionId === "string" ? n.params.sessionId : null;
    if (sid && sid !== this.nativeThreadId) return;
    const update = n.params.update as Record<string, unknown> | undefined;
    if (!update) return;
    if (update.sessionUpdate === "available_commands_update") {
      const parsed = parseAcpAvailableCommands(update.availableCommands, "grok");
      if (parsed !== null) {
        this.#availableCommands = parsed;
        this.#emit({ type: "commands.updated", names: parsed.map((command) => command.name) });
        this.#host.notifySessionCommandsChanged?.(this.cwd, this.nativeThreadId);
      }
      return;
    }
    if (update.sessionUpdate === "config_option_update" && Array.isArray(update.configOptions)) {
      const parsed = parseReasoningEffortConfig(update.configOptions as GrokConfigOption[]);
      if (parsed.found) {
        this.#effortRevision++;
        this.#supportedEfforts = parsed.efforts;
        this.#appliedEffort = parsed.current;
      }
      return;
    }
    if (update.sessionUpdate === "current_mode_update") {
      const nextMode =
        typeof update.currentModeId === "string" && update.currentModeId.trim() !== ""
          ? update.currentModeId.trim()
          : null;
      this.#modeEpoch++;
      // If a read-only `plan` session drifts out of native ACP `ask` (or becomes unknown) during an active turn,
      // the CLI may autonomously execute tools without asking permission. Synchronously revoke and escalate to Host forceStop.
      if (
        this.#launchMode === "plan" &&
        this.#activeTurn &&
        !this.#activeTurn.settled &&
        !this.#activeTurn.promptSettled &&
        nextMode !== this.#expectedAcpMode
      ) {
        this.#abortReadOnlyDrift(nextMode);
        return;
      }
      this.#recordNativeMode(nextMode);
      return;
    }
    const toolId = normalizeGrokToolCallId(update.toolCallId);
    const wasCommand = this.#mapper.openTool(toolId)?.kind === "command";
    const events = this.#mapper.mapUpdate(update);
    // The first tool_call can be sparse. Capture once when it becomes a running command,
    // while its CLI parent can still establish ownership of a separate process group.
    if (!wasCommand && this.#mapper.openTool(toolId)?.kind === "command") void this.#prepareCloseSafe();
    for (const event of events) {
      if (event.type === "tool.completed") {
        this.#approvals.cancelForToolCall(event.itemId, { emitResolved: !this.#closed });
      }
      this.#emit(event);
    }
  }

  async handleServerRequest(request: AcpServerRequest): Promise<unknown> {
    if (request.method !== "session/request_permission") {
      throw new Error(`unsupported Grok ACP server request: ${request.method}`);
    }
    const params = request.params as unknown as GrokRequestPermissionParams;
    // Re-read the live Host grant and native mode confirmation on every callback.
    const currentGrant = this.#currentPermissionMode ? this.#currentPermissionMode() : this.#launchMode;
    const toolCallId = normalizeGrokToolCallId(params.toolCall?.toolCallId);
    const activeTurn =
      this.#activeTurn && !this.#activeTurn.settled && !this.#activeTurn.promptSettled ? this.#activeTurn : null;
    return this.#approvals.handleRequest(request.id, params, {
      expectedSessionId: this.nativeThreadId,
      launchMode: this.#launchMode,
      modeConfirmed: this.#isModeConfirmed(),
      currentGrant,
      hasActiveTurn: activeTurn !== null,
      turnId: activeTurn?.turnId ?? null,
      interrupting: Boolean(activeTurn?.interrupting),
      closed: this.#closed,
      sucoServerName: this.#sucoServerName,
      existingTool: this.#mapper.openTool(toolCallId),
      sucoToolTrust: this.#mapper.sucoToolTrust(toolCallId),
      onToolObserved: (id, mergedTool, payload, resolved) =>
        this.#mapper.observeToolCallTrust(id, mergedTool, payload, resolved),
    });
  }

  async startTurn(input: TurnInput, authorize?: () => void): Promise<void> {
    if (this.#closed) throw new Error("Grok session is closed");
    if (!this.#client.writable) throw new Error("grok agent stdio is not running");
    if (!this.#initialized) throw new Error("Grok session is not initialized");
    if (this.#startingTurn || (this.#activeTurn && !this.#activeTurn.settled)) {
      throw new Error("Grok session already has an active turn");
    }
    this.#assertGrantForStart();

    const starting = { interrupted: false };
    this.#startingTurn = starting;
    const checkStart = () => {
      if (starting.interrupted || this.#closed) throw new Error("Grok turn cancelled before delivery");
      authorize?.();
      this.#assertGrantForStart();
    };
    try {
      // If native mode drifted away from the expected ACP mode, re-confirm before dispatching any prompt.
      if (this.#currentAcpMode !== this.#expectedAcpMode) {
        await this.#confirmExpectedAcpMode(checkStart);
      }
      const target = this.#lastResolvedEffort;
      if (target?.source === "explicit" && target.effort !== this.#appliedEffort) {
        // The Host can reuse its requested selection, but the CLI can change it between turns.
        checkStart();
        try {
          if (!target.effort) throw new Error("Grok reasoning_effort is unknown");
          await this.#writeEffort(target.effort);
          checkStart();
          if (this.#appliedEffort !== target.effort) throw new Error("Grok reasoning_effort changed before delivery");
        } catch (error) {
          await this.#failAndReclaim("Grok could not reconfirm the selected reasoning_effort");
          throw this.#sanitizeError(error);
        }
      }
      const parts = await this.#resolveParts(input);
      checkStart();
      const compiler = this.#host.inputCompiler ?? new GrokInputCompiler();
      const blocks = compiler.compile(
        {
          userText: input.text,
          parts,
          envelope: {
            handoff: input.handoff,
            sidePreface: this.#pendingSidePreface ? [this.#pendingSidePreface] : undefined,
            conflictReminder: input.conflictReminder,
            attachments: input.attachments,
          },
        },
        {
          sucoInstructions: this.#pendingInstructions,
          sucoServerName: this.#sucoServerName,
        },
      );
      if (this.#closed) throw new Error("Grok session was closed before starting turn");
      if (!this.#client.writable) throw new Error("grok agent stdio is not running");
      if (this.#currentAcpMode !== this.#expectedAcpMode) {
        throw new Error(
          `Grok native mode is not confirmed as ${this.#expectedAcpMode} (current: "${this.#currentAcpMode ?? "unknown"}")`,
        );
      }

      checkStart();
      const turnId = randomUUID();
      const turn: ActiveTurnState = {
        turnId,
        interrupting: false,
        promptSettled: false,
        settled: false,
      };
      this.#activeTurn = turn;
      for (const event of this.#mapper.startTurn(turnId, input.inputId)) {
        this.#emit(event);
      }
      if (this.#closed || turn.settled) return;
      if (turn.interrupting) {
        turn.settled = true;
        this.#activeTurn = null;
        for (const event of this.#mapper.finishTurn("interrupted", null, null)) this.#emit(event);
        return;
      }
      this.#pendingInstructions = null;
      this.#pendingSidePreface = null;
      this.#dispatchPrompt(turn, blocks);
    } finally {
      this.#startingTurn = null;
    }
  }

  async interruptTurn(): Promise<void> {
    if (this.#startingTurn) this.#startingTurn.interrupted = true;
    const turn = this.#activeTurn;
    if (!turn || turn.settled || turn.interrupting) return;
    if (this.#closed || !this.#client.writable) {
      throw new Error("grok agent stdio is not writable; cannot cancel turn");
    }
    // Revoke permission immediately. The first cancel can itself make the CLI exit, so remember
    // its process groups before writing, and never cancel a subsequent turn after the await.
    turn.interrupting = true;
    this.#mapper.markInterrupting();
    this.#approvals.cancelAll("cancelled", { emitResolved: !this.#closed, turnId: turn.turnId });
    await this.#prepareCloseSafe();
    if (this.#closed || turn.settled || this.#activeTurn !== turn) return;
    this.#client.notify("session/cancel", { sessionId: this.nativeThreadId });
    if (!this.#client.writable) {
      throw new Error("failed to deliver session/cancel to Grok CLI");
    }
  }

  forceStop(): Promise<ForceStopResult> {
    if (this.#reclaimed) return Promise.resolve("stopped");
    if (this.#forceStopPromise) return this.#forceStopPromise;
    const work = this.#doForceStop().finally(() => {
      if (this.#forceStopPromise === work) this.#forceStopPromise = null;
    });
    this.#forceStopPromise = work;
    this.#host.closing(
      this.nativeThreadId,
      work.then(
        () => {},
        () => {},
      ),
    );
    return work;
  }

  async #doForceStop(): Promise<ForceStopResult> {
    this.#forceStopping = true;
    const wasClosed = this.#closed;
    const turn = this.#activeTurn;
    if (turn && !turn.settled) {
      turn.interrupting = true;
      this.#mapper.markInterrupting();
      turn.settled = true;
      this.#activeTurn = null;
    }
    this.#approvals.cancelAll("cancelled", { emitResolved: !wasClosed });
    this.#closed = true;
    this.#cleanupListeners();
    await this.#prepareCloseSafe();
    if (this.#client.writable) {
      this.#client.notify("session/cancel", { sessionId: this.nativeThreadId });
    }
    try {
      await this.#reclaimClient();
    } catch (error) {
      throw this.#sanitizeError(error);
    }
    return "stopped";
  }

  async respondToRequest(requestId: string, answer: RuntimeAnswer): Promise<void> {
    await this.#approvals.respond(
      requestId,
      answer,
      {
        canApprove: (turnId) => {
          if (!this.#isModeConfirmed()) return false;
          if (this.#launchMode === "plan") return false;
          const turn = this.#activeTurn;
          if (!turn || turn.settled || turn.promptSettled || turn.interrupting || turn.turnId !== turnId) return false;
          const liveGrant = this.#currentPermissionMode ? this.#currentPermissionMode() : this.#launchMode;
          return liveGrant !== null && liveGrant !== "plan" && atLeastAsStrict(this.#launchMode, liveGrant);
        },
      },
      (rpcId, result) => this.#client.reply(rpcId, result),
    );
  }

  async setPermissionMode(mode: PermissionMode): Promise<AppliedPermissionMode> {
    const reqSeq = ++this.#permissionSeq;
    if (!Object.hasOwn(GROK_PERMISSION_POLICIES, mode)) {
      throw new StructuredHostError(
        "permission_mode_unsupported",
        `Grok Build does not support permission mode "${mode}"`,
      );
    }
    if (mode !== this.#launchMode) {
      if (!atLeastAsStrict(this.#launchMode, mode)) {
        // Tightening below launch mode: invalidate confirmation immediately, bump mode epoch so stale
        // `set_mode` ACKs cannot override it, and cancel/decline any pending user approval prompts.
        const wasConfirmed = this.#isModeConfirmed();
        this.#modeEpoch++;
        this.#tightened = true;
        this.#approvals.cancelAll("declined", { emitResolved: !this.#closed });
        if (wasConfirmed) this.#emit({ type: "session.permissionsChanged" });
        throw new Error(
          `Grok Build requires reopening the session to tighten permission mode from "${this.#launchMode}" to "${mode}"`,
        );
      }
      // Loosening beyond launch mode: never adopt wider permissions in-place; keep running safely at launch mode.
      throw new Error(
        `Grok Build requires reopening the session to change permission mode from "${this.#launchMode}" to "${mode}"`,
      );
    }
    if (this.#closed) throw new Error("Grok session is closed");
    if (!this.#client.writable) throw new Error("grok agent stdio is not running");
    if (!this.#initialized) throw new Error("Grok session is not initialized");
    this.#assertLiveGrantMatchesLaunchMode();
    const wasConfirmed = this.#isModeConfirmed();
    if (this.#currentAcpMode !== this.#expectedAcpMode) {
      await this.#confirmExpectedAcpMode();
    }
    if (this.#permissionSeq !== reqSeq) {
      throw new Error("Grok permission mode changed concurrently");
    }
    if (this.#closed) throw new Error("Grok session was closed while setting permission mode");
    if (this.#currentAcpMode !== this.#expectedAcpMode) {
      throw new Error(`Grok native mode changed to "${this.#currentAcpMode ?? "unknown"}"`);
    }
    this.#assertLiveGrantMatchesLaunchMode();
    this.#tightened = false;
    if (!wasConfirmed && this.#isModeConfirmed()) {
      this.#emit({ type: "session.permissionsChanged" });
    }
    return { current: this.#launchMode, next: this.#launchMode };
  }

  async setModel(
    selection: ModelSelection,
    options?: {
      effortSource?: EffortSource;
      effortOverrides?: Readonly<Record<string, Effort>>;
      authorizeNative?: () => void;
    },
  ): Promise<void> {
    if (this.#closed) throw new Error("Grok session is closed");
    if (!this.#client.writable) throw new Error("grok agent stdio is not running");

    const previousModel = this.#appliedModel;
    const previousEffort = this.#appliedEffort;
    const catalog = this.#host.modelInfo(selection.model);
    const { model, effort } = selection;
    const source = options?.effortSource ?? (effort !== null ? "explicit" : "unspecified");
    const explicit = source === "explicit";
    const authorize = options?.authorizeNative;
    authorize?.();
    if (explicit && effort !== null && catalog && !catalog.efforts.includes(effort)) {
      throw new UnsupportedEffortError(model, effort, catalog.efforts);
    }

    // Even re-selecting the same model can reset its effort. A partial configuration is only
    // reusable after confirming the previous settings, including on a same-model rejection.
    let modelWritten = false;
    try {
      await this.#writeModel(model);
      modelWritten = true;
      authorize?.();
      if (effort !== null) {
        const known = this.#supportedEfforts ?? catalog?.efforts;
        if (known && !known.includes(effort)) {
          if (explicit) throw new UnsupportedEffortError(model, effort, known);
        } else {
          try {
            await this.#writeEffort(effort);
          } catch (error) {
            if (
              explicit ||
              !(error instanceof AcpRpcError) ||
              (error.code !== GROK_ACP_ERROR_CODES.INVALID_PARAMS &&
                error.code !== GROK_ACP_ERROR_CODES.METHOD_NOT_FOUND)
            ) {
              throw error;
            }
            this.#log(`grok: ignoring unsupported automatic reasoning_effort for ${model}`);
          }
          authorize?.();
          if (explicit && this.#appliedEffort !== effort) {
            throw new UnsupportedEffortError(model, effort, this.#supportedEfforts ?? known ?? []);
          }
        }
      }
      this.#lastResolvedEffort = {
        effort: this.#appliedEffort,
        source:
          this.#appliedEffort === null ? "unspecified" : this.#appliedEffort === effort ? source : "provider_default",
      };
    } catch (error) {
      // A refused first write is atomic. Never issue a compensating write after a timeout,
      // malformed reply or authorization loss. A late result could race it.
      if (modelWritten && (error instanceof AcpRpcError || error instanceof UnsupportedEffortError)) {
        const restored = await this.#rollbackModel(previousModel, previousEffort, authorize);
        if (!restored) await this.#failAndReclaim("Grok could not restore the previous model configuration");
      } else if (!(error instanceof AcpRpcError)) {
        await this.#failAndReclaim(`Grok model configuration could not be confirmed: ${errorMessage(error)}`);
      }
      throw this.#sanitizeError(error);
    }
  }

  async #writeModel(model: string, timeout = this.#controlTimeoutMs): Promise<void> {
    const before = this.#effortRevision;
    let atReply = before;
    const result = await this.#client.request<GrokSessionSetModelResult>(
      "session/set_model",
      { sessionId: this.nativeThreadId, modelId: model },
      timeout,
      () => {
        atReply = this.#effortRevision;
      },
    );
    assertControlResult(result);
    // A native notification can arrive in the same stdout batch, after the ACK but before this await resumes.
    if (atReply === this.#effortRevision) {
      if (Array.isArray(result.configOptions)) {
        const parsed = parseReasoningEffortConfig(result.configOptions);
        this.#supportedEfforts = parsed.found ? parsed.efforts : [];
        this.#appliedEffort = parsed.current;
      } else if (this.#appliedModel !== model && before === atReply) {
        this.#supportedEfforts = null;
        this.#appliedEffort = null;
      }
    }
    this.#appliedModel = model;
  }

  async #writeEffort(effort: Effort, timeout = this.#controlTimeoutMs): Promise<void> {
    let atReply = this.#effortRevision;
    const result = await this.#client.request<GrokSessionSetConfigOptionResult>(
      "session/set_config_option",
      { sessionId: this.nativeThreadId, configId: "reasoning_effort", value: effort },
      timeout,
      () => {
        atReply = this.#effortRevision;
      },
    );
    const parsed = parseReasoningEffortConfig(result?.configOptions);
    if (parsed.rawCurrent === null) throw new Error("Grok did not confirm the applied reasoning_effort");
    if (atReply !== this.#effortRevision) return;
    this.#supportedEfforts = parsed.efforts;
    this.#appliedEffort = parsed.current;
  }

  async #rollbackModel(model: string | null, effort: Effort | null, authorize?: () => void): Promise<boolean> {
    if (!model || this.#closed || !this.#client.writable) return false;
    try {
      authorize?.();
      await this.#writeModel(model, CLOSE_CALL_TIMEOUT_MS);
      authorize?.();
      if (effort !== null) {
        await this.#writeEffort(effort, CLOSE_CALL_TIMEOUT_MS);
        authorize?.();
      }
      return this.#appliedEffort === effort;
    } catch (error) {
      this.#log(`grok session ${this.nativeThreadId}: rolling back model failed: ${errorMessage(error)}`);
      return false;
    }
  }

  async mcpServers(): Promise<McpServer[]> {
    throw new StructuredHostError("grok_mcp_status_unsupported", MCP_STATUS_UNSUPPORTED);
  }

  async mcpLogin(_server: string): Promise<McpLoginStart> {
    throw new StructuredHostError("grok_mcp_login_unsupported", MCP_LOGIN_UNSUPPORTED);
  }

  async mcpSubmitCallback(_server: string, _callbackUrl: string): Promise<void> {
    throw new StructuredHostError("grok_mcp_login_unsupported", MCP_LOGIN_UNSUPPORTED);
  }

  fail(reason: string): void {
    if (this.#closed || this.#failed) return;
    this.#approvals.cancelAll("cancelled", { emitResolved: true });
    this.#failed = true;
    this.#closed = true;
    if (this.#activeTurn && !this.#activeTurn.settled) {
      this.#activeTurn.settled = true;
      this.#activeTurn = null;
    }
    this.#cleanupListeners();
    this.#emit({ type: "session.failed", message: this.#sanitize(reason) });
    // Even when `!client.alive`, detached tool process groups may still be alive.
    // Always reclaim via `close()` before forgetting this session from the adapter registry.
    void this.close().catch((error: unknown) => {
      this.#log(`grok session ${this.nativeThreadId}: failed to reclaim process after fail`, error);
    });
  }

  close(): Promise<void> {
    if (this.#reclaimed) return Promise.resolve();
    if (this.#forceStopPromise) return this.#forceStopPromise.then(() => {});
    if (this.#closePromise) return this.#closePromise;
    const done = this.#stop();
    this.#closePromise = done;
    this.#host.closing(this.nativeThreadId, done);
    return done;
  }

  async #confirmExpectedAcpMode(authorizeNative?: () => void): Promise<void> {
    if (this.#closed) throw new Error("Grok session is closed");
    if (!this.#client.writable) throw new Error("grok agent stdio is not running");
    if (this.#currentAcpMode === this.#expectedAcpMode) return;

    authorizeNative?.();
    const epoch = ++this.#modeEpoch;
    let ackMode: string | null;
    try {
      const res = await this.#client.request(
        "session/set_mode",
        { sessionId: this.nativeThreadId, modeId: this.#expectedAcpMode },
        this.#controlTimeoutMs,
      );
      assertControlResult(res);
      ackMode = conflictingAckMode(res, this.#expectedAcpMode);
    } catch (error) {
      if (!(error instanceof AcpRpcError)) {
        await this.#failAndReclaim(`Grok session/set_mode outcome unknown: ${errorMessage(error)}`);
      }
      throw this.#sanitizeError(error);
    }

    if (ackMode !== null) {
      if (this.#modeEpoch === epoch) this.#recordNativeMode(ackMode);
      throw new Error(`Grok refused ${this.#expectedAcpMode} mode (active mode: "${ackMode}")`);
    }

    // Never let a stale ACK overwrite a newer `current_mode_update` or mode tightening.
    if (this.#modeEpoch !== epoch) {
      if (this.#currentAcpMode !== this.#expectedAcpMode) {
        throw new Error(
          `Grok native mode changed to "${this.#currentAcpMode ?? "unknown"}" while confirming ${this.#expectedAcpMode} mode`,
        );
      }
    } else {
      this.#recordNativeMode(this.#expectedAcpMode);
    }

    if (authorizeNative) {
      try {
        authorizeNative();
      } catch (error) {
        await this.#failAndReclaim("Grok session authorization revoked after native mode write");
        throw error;
      }
    }
  }

  #abortReadOnlyDrift(nextMode: string | null): void {
    const wasConfirmed = this.#isModeConfirmed();
    this.#currentAcpMode = nextMode;
    this.#approvals.cancelAll("declined", { emitResolved: !this.#closed });
    this.#failed = true;
    this.#closed = true;
    if (this.#activeTurn && !this.#activeTurn.settled) {
      this.#activeTurn.interrupting = true;
      this.#mapper.markInterrupting();
      this.#activeTurn.settled = true;
      this.#activeTurn = null;
    }
    this.#cleanupListeners();
    if (wasConfirmed) this.#emit({ type: "session.permissionsChanged" });
    this.#emit({
      type: "session.failed",
      message: this.#sanitize(
        `Grok read-only session drifted from "${this.#expectedAcpMode}" to "${nextMode ?? "unknown"}" during an active turn`,
      ),
      requiresForceStop: true,
    });
    // Host normally takes over synchronously via `runtime.forceStop()`. If the event was buffered
    // (e.g. during a checkpoint hold), start the same shared idempotent `forceStop()` promise so the CLI
    // cannot keep running; never spawn an overlapping `close()` and never swallow failures for later callers.
    if (!this.#forceStopPromise) {
      void this.forceStop().catch(() => {});
    }
  }

  async #failAndReclaim(reason: string): Promise<void> {
    if (!this.#failed) {
      this.#approvals.cancelAll("cancelled", { emitResolved: !this.#closed });
      this.#failed = true;
      this.#closed = true;
      if (this.#activeTurn && !this.#activeTurn.settled) {
        this.#activeTurn.settled = true;
        this.#activeTurn = null;
      }
      this.#cleanupListeners();
      this.#emit({ type: "session.failed", message: this.#sanitize(reason) });
    }
    try {
      await this.close();
    } catch (error) {
      this.#log(`grok session ${this.nativeThreadId}: reclaiming invalidated process failed`, error);
    }
  }

  async #prepareCloseSafe(): Promise<void> {
    try {
      await this.#client.prepareClose();
    } catch (error) {
      this.#log(`grok session ${this.nativeThreadId}: prepareClose failed`, error);
    }
  }

  async #reclaimClient(): Promise<void> {
    await this.#client.close();
    if (!this.#reclaimed) {
      this.#reclaimed = true;
      this.#host.forget(this);
    }
  }

  async #stop(): Promise<void> {
    const wasClosed = this.#closed;
    this.#approvals.cancelAll("cancelled", { emitResolved: !wasClosed });
    this.#closed = true;
    const hadActiveTurn = Boolean(this.#activeTurn && !this.#activeTurn.settled);
    if (this.#activeTurn && !this.#activeTurn.settled) {
      this.#activeTurn.interrupting = true;
      this.#activeTurn.settled = true;
      this.#activeTurn = null;
    }
    this.#cleanupListeners();
    // Snapshot tool process groups BEFORE any graceful cancel/close that might let the CLI exit early.
    await this.#prepareCloseSafe();
    if (hadActiveTurn && this.#client.writable) {
      this.#client.notify("session/cancel", { sessionId: this.nativeThreadId });
    }
    if (!this.#forceStopping && this.#client.alive && this.#client.writable) {
      await within(
        this.#client.request("session/close", { sessionId: this.nativeThreadId }),
        CLOSE_CALL_TIMEOUT_MS,
        "session/close",
      ).catch((error: unknown) => {
        this.#log(`grok session ${this.nativeThreadId}: session/close failed`, error);
      });
    }
    try {
      // Unconditionally run `client.close()` even when `!client.alive` so saved tool groups are reclaimed.
      await this.#reclaimClient();
    } catch (error) {
      // Keep registered and allow retry when tool subprocesses are still alive.
      this.#closePromise = null;
      throw this.#sanitizeError(error);
    }
  }

  #cleanupListeners(): void {
    this.#unsubscribeNotification?.();
    this.#unsubscribeNotification = null;
    this.#unsubscribeExit?.();
    this.#unsubscribeExit = null;
    this.#client.setServerRequestHandler(null);
  }

  #isModeConfirmed(): boolean {
    if (this.#closed || this.#failed || !this.#initialized || this.#tightened) return false;
    if (this.#currentAcpMode !== this.#expectedAcpMode) return false;
    if (this.#currentPermissionMode) {
      const live = this.#currentPermissionMode();
      if (live === null || !atLeastAsStrict(this.#launchMode, live)) return false;
    }
    return true;
  }

  #assertOpenGrant(): void {
    if (!this.#currentPermissionMode) return;
    const live = this.#currentPermissionMode();
    if (live === null) {
      throw new Error("Grok session permission grant was revoked");
    }
    if (live !== this.#launchMode) {
      throw new LaunchPermissionChanged();
    }
  }

  #assertLiveGrantMatchesLaunchMode(): void {
    if (!this.#currentPermissionMode) return;
    const live = this.#currentPermissionMode();
    if (live === null) {
      throw new Error("Grok session permission grant was revoked");
    }
    if (!satisfiesPermissionMode(this.#launchMode, live)) {
      throw new StructuredHostError(
        "permission_mode_unsupported",
        `Grok session launched in "${this.#launchMode}" cannot run under "${live}"`,
      );
    }
  }

  #assertGrantForStart(): void {
    if (this.#tightened) {
      throw new Error(`Grok session permission mode "${this.#launchMode}" was tightened and requires reopening`);
    }
    this.#assertLiveGrantMatchesLaunchMode();
  }

  #sanitize(text: string): string {
    return redactGrokSecret(text, this.#sucoToken);
  }

  #sanitizeError(error: unknown): unknown {
    return sanitizeGrokError(error, this.#sucoToken);
  }

  async #resolveParts(input: TurnInput): Promise<readonly InputPart<GrokSkillHandle>[]> {
    if ((input.origin ?? "user") === "user" && input.parts) {
      return input.parts as readonly InputPart<GrokSkillHandle>[];
    }
    if ((input.origin ?? "user") === "user" && input.skills?.length && this.#host.resolveTurnParts) {
      return this.#host.resolveTurnParts(this.cwd, this.nativeThreadId, input.text, input.skills);
    }
    return input.text.length > 0 ? [{ kind: "text", text: input.text }] : [];
  }

  #dispatchPrompt(turn: ActiveTurnState, prompt: GrokPromptContentBlock[]): void {
    // Do NOT apply a 60s timeout: tool turns routinely run longer. Settle only on response, cancel, or exit.
    void this.#client
      .request<GrokSessionPromptResult>(
        "session/prompt",
        {
          sessionId: this.nativeThreadId,
          prompt,
        },
        0,
        () => {
          // Stop authorizing permission callbacks synchronously inside stdout parsing as soon as
          // `session/prompt` finishes, preventing trailing frames in the same batch from being approved.
          turn.promptSettled = true;
          this.#approvals.cancelAll("cancelled", { emitResolved: !this.#closed, turnId: turn.turnId });
        },
      )
      .then(
        (result) => {
          if (this.#closed || turn.settled || this.#activeTurn !== turn) return;
          turn.settled = true;
          this.#activeTurn = null;
          this.#approvals.cancelAll("cancelled", { emitResolved: !this.#closed, turnId: turn.turnId });
          const rawStopReason =
            typeof result?.stopReason === "string" && result.stopReason.trim() !== ""
              ? result.stopReason
              : this.#mapper.turnStopReason;
          const detail = promptErrorDetail(result) ?? this.#mapper.turnErrorDetail;
          const outcome = classifyGrokStopReason(rawStopReason, turn.interrupting, detail);
          const formattedError = outcome.error ? this.#sanitize(outcome.error) : null;
          const promptUsage = extractGrokUsage(result?.usage ?? result?._meta?.usage);
          for (const event of this.#mapper.finishTurn(outcome.status, formattedError, promptUsage)) {
            this.#emit(event);
          }
        },
        (error: unknown) => {
          if (this.#closed || turn.settled || this.#activeTurn !== turn) return;
          turn.settled = true;
          this.#activeTurn = null;
          this.#approvals.cancelAll("cancelled", { emitResolved: !this.#closed, turnId: turn.turnId });
          const status = turn.interrupting ? "interrupted" : "failed";
          const formattedError = status === "interrupted" ? null : this.#sanitize(formatGrokTurnError(error));
          for (const event of this.#mapper.finishTurn(status, formattedError, null)) {
            this.#emit(event);
          }
        },
      );
  }
}
