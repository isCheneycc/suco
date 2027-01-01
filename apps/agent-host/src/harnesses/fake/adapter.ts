import type { DetectionResult } from "../detection.ts";
import type {
  McpLoginStart,
  McpServer,
  ModelSelection,
  NativeCommand,
  PermissionMode,
  ProviderId,
  ProviderSetup,
  Quota,
  RuleFile,
  RuntimeAnswer,
  RuntimeRequest,
} from "@suco/protocol";
import {
  type AppliedPermissionMode,
  type CliVersionProbe,
  type ForceStopResult,
  type HandoffPackage,
  type HarnessAdapter,
  type HarnessCapabilities,
  type HarnessEvent,
  type OpenSessionInput,
  type ProviderDiscovery,
  type ProviderSkillSupport,
  type ProviderWorkspaceTrustSupport,
  ResumeUnavailable,
  type RuleFileInput,
  type SessionRuntime,
  SteerRejected,
  type TurnInput,
} from "../contract.ts";
import type { SkillDiscovery } from "../../skills/contract.ts";

// A scripted adapter for Host integration tests (AGENTS.md: no real CLI in `pnpm test`). Tests drive each turn
// through a FakeSession: emit events, wait for answers to requests, end the turn.

export interface FakeAdapterOptions {
  provider?: ProviderId;
  displayName?: string;
  setup?: ProviderSetup;
  ruleFiles?: (input: RuleFileInput) => Promise<RuleFile[]>;
  skills?: ProviderSkillSupport;
  skillDiscovery?: SkillDiscovery<unknown>;
  workspaceTrust?: ProviderWorkspaceTrustSupport;
  status?: DetectionResult;
  discovery?: ProviderDiscovery;
  quota?: Quota;
  capabilities?: Partial<HarnessCapabilities>;
  /** Called for every turn start; drive the turn through the session. */
  onTurn?: (session: FakeSession, input: TurnInput) => void;
  /** Optional custom handler for steerTurn (defaults to recording and emitting `input.steered` immediately). */
  onSteer?: (session: FakeSession, input: TurnInput) => void | Promise<void>;
  /** Make openSession fail. */
  openError?: Error;
  /** Awaited at the start of openSession (a slow session start). */
  beforeOpen?: () => Promise<void>;
  /** `false`: interruptTurn returns without ending the turn (a provider that never confirms the stop). */
  interruptEndsTurn?: boolean;
  /** interruptTurn never resolves (a provider call that hangs). */
  interruptHangs?: boolean;
  /** setPermissionMode throws for these modes. */
  rejectModes?: PermissionMode[];
  /** Awaited at the start of setModel (a slow reconfiguration). */
  beforeSetModel?: () => Promise<void>;
  /** What forceStop reports (default `stopped`); `restart` needs `sharedProcess`. */
  forceStopResult?: ForceStopResult;
  /** How many forceStop calls throw (processes that would not die) before they work. */
  forceStopFailures?: number;
  /** Sessions share one provider process, which `restart` ends (Codex); otherwise there is no restart. */
  sharedProcess?: boolean;
  /** Awaited at the start of startTurn (a provider slow to take the turn; reject it to fail the start). */
  startTurnGate?: () => Promise<void>;
  /** Awaited at the start of forceStop (a slow forced stop). */
  forceStopGate?: () => Promise<void>;
  /** How many restart calls throw (a process that would not die) before they work. */
  restartFailures?: number;
  /** openSession throws ResumeUnavailable for these native ids (a conversation the provider no longer has). */
  unresumable?: string[];
  /** The handoff goes inline, so a slash command cannot carry one. */
  inlineHandoff?: boolean;
  /** Like Codex: the handoff is injected ahead of the turn (`prepareHandoff`); awaited there when set. */
  injectHandoff?: boolean;
  prepareGate?: () => Promise<void>;
  /**
   * Like both providers: conversations can be copied (`forkConversation`). `renumber`: the copy gets new anchors.
   * Otherwise the anchors stay unchanged. `forkError`: the copy fails. `gate`: the copy waits for it.
   */
  fork?: { renumber?: boolean; forkError?: Error; gate?: () => Promise<void> };
  /** Whether the adapter supports natively forking a main conversation for side chats (defaults to `true`). */
  supportsSideFork?: boolean;
  /** A side chat's temporary fork of the main conversation fails (`OpenSessionInput.side.mainNativeId`). */
  sideForkError?: Error;
}

/** A conversation copy the fake made (`FakeAdapter.forks`). */
export interface FakeFork {
  from: string;
  to: string;
  upTo: { nativeTurnId: string | null; anchor: string | null };
}

export const FAKE_READY: DetectionResult = {
  state: "ready",
  version: "9.9.9",
  executable: "/fake/bin/cli",
  account: { label: "fake@example.com", plan: "test", billing: "subscription" },
};

export class FakeAdapter implements HarnessAdapter {
  readonly provider: ProviderId;
  readonly displayName: string;
  readonly setup?: ProviderSetup;
  readonly supportsSideFork: boolean;
  readonly capabilities: HarnessCapabilities;
  readonly ruleFiles: (input: RuleFileInput) => Promise<RuleFile[]>;
  readonly skills: ProviderSkillSupport;
  readonly workspaceTrust: ProviderWorkspaceTrustSupport;
  readonly sessions: FakeSession[] = [];
  readonly #options: FakeAdapterOptions;
  readonly #quotaListeners = new Set<(quota: Quota) => void>();
  readonly #commandListeners = new Set<(commands: NativeCommand[]) => void>();
  /** Native turn ids count across sessions, as a provider's are unique: a new session's turn is never an old one's. */
  #turns = 0;
  detectCalls = 0;

  /** The live options: tests may change them between turns. */
  get options(): FakeAdapterOptions {
    return this.#options;
  }

  constructor(options: FakeAdapterOptions = {}) {
    this.#options = options;
    if (options.sharedProcess) this.restart = () => this.#restart();
    this.ruleFiles = options.ruleFiles ?? (async () => []);
    this.skills = options.skills
      ? options.skills
      : options.skillDiscovery
        ? { supported: true, discovery: options.skillDiscovery }
        : { supported: false, reason: "Fake adapter has no skill discovery" };
    this.workspaceTrust = options.workspaceTrust ?? { supported: false };
    if (options.fork) this.forkConversation = (input) => this.#forkConversation(input);
    this.supportsSideFork = options.supportsSideFork ?? true;
    this.provider = options.provider ?? "claude";
    this.displayName = options.displayName ?? `${this.provider[0]!.toUpperCase()}${this.provider.slice(1)}`;
    if (options.setup) this.setup = options.setup;
    this.capabilities = {
      steer: true,
      permissionModes: ["plan", "ask", "auto", "review", "full"],
      contextBreakdown: false,
      promptSuggestions: false,
      ultracode: false,
      directGoalClear: this.provider === "codex",
      accent: "foreground",
      mcpStatus: true,
      ...options.capabilities,
    };
  }

  /** While set, detect() waits for it (a slow provider check). */
  detectGate: Promise<void> | null = null;
  probeVersion?: () => Promise<CliVersionProbe>;

  async detect(): Promise<DetectionResult> {
    this.detectCalls++;
    await this.detectGate;
    return this.#options.status ?? FAKE_READY;
  }

  async discover(): Promise<ProviderDiscovery> {
    return this.#options.discovery ?? { models: [], commands: [], plugins: [] };
  }

  async readQuota(): Promise<Quota> {
    return this.#options.quota ?? { state: "ok", plan: "test", windows: [], credits: null, updatedAt: 0 };
  }

  onQuotaChanged(listener: (quota: Quota) => void): () => void {
    this.#quotaListeners.add(listener);
    return () => this.#quotaListeners.delete(listener);
  }

  pushQuota(quota: Quota): void {
    for (const listener of this.#quotaListeners) listener(quota);
  }

  onCommandsChanged(listener: (commands: NativeCommand[]) => void): () => void {
    this.#commandListeners.add(listener);
    return () => this.#commandListeners.delete(listener);
  }

  pushCommands(commands: NativeCommand[]): void {
    for (const listener of this.#commandListeners) listener(commands);
  }

  async openSession(input: OpenSessionInput): Promise<SessionRuntime> {
    await this.#options.beforeOpen?.();
    if (this.#options.openError) throw this.#options.openError;
    if (input.resume && this.#options.unresumable?.includes(input.resume)) {
      throw new ResumeUnavailable(`fake: no conversation ${input.resume}`);
    }
    if (input.side?.mainNativeId && !this.supportsSideFork) {
      throw new Error(`fake: ${this.provider} does not support native side fork`);
    }
    if (input.side?.mainNativeId && this.#options.sideForkError) throw this.#options.sideForkError;
    const session = new FakeSession(input, this.capabilities.steer, this.#options.onTurn, () => ++this.#turns);
    session.anchors = this.anchorsSeen;
    session.interruptEndsTurn = this.#options.interruptEndsTurn ?? true;
    session.options = this.#options;
    if (this.#options.injectHandoff) {
      session.prepareHandoff = async (handoff) => {
        await this.#options.prepareGate?.();
        session.injected.push(handoff);
      };
    }
    this.sessions.push(session);
    return session;
  }

  /** How many times restart() ran. */
  restarts = 0;
  /** Awaited at the start of restart (a slow process exit). */
  restartGate: Promise<void> | null = null;

  /** With `sharedProcess`: every open session is gone, as when Codex's shared app-server is ended. */
  restart?: () => Promise<void>;

  async #restart(): Promise<void> {
    this.restarts++;
    await this.restartGate;
    if (this.restarts <= (this.#options.restartFailures ?? 0)) throw new Error("fake: the process survived");
    for (const session of this.sessions) {
      session.closed = true;
      session.turnId = null;
    }
  }

  acceptsHandoff(text: string): boolean {
    return !this.#options.inlineHandoff || !text.trimStart().startsWith("/");
  }

  readonly forks: FakeFork[] = [];

  forkConversation?: HarnessAdapter["forkConversation"];

  async #forkConversation(input: {
    nativeThreadId: string;
    cwd: string;
    upTo: { nativeTurnId: string | null; anchor: string | null };
  }): Promise<{ nativeThreadId: string; anchors: Map<string, string> | null }> {
    const fork = this.#options.fork;
    if (!fork) throw new Error("fake: this provider cannot copy a conversation");
    if (fork.forkError) throw fork.forkError;
    await fork.gate?.();
    const cut = fork.renumber ? input.upTo.anchor : input.upTo.nativeTurnId;
    if (cut === null) throw new ResumeUnavailable("fake: nothing to cut at");
    const to = `${input.nativeThreadId}~fork${this.forks.length + 1}`;
    this.forks.push({ from: input.nativeThreadId, to, upTo: input.upTo });
    // Renumbered: every anchor `a` becomes `a'` (the fake's turns end with anchors `anchor-<native turn>`).
    const anchors = fork.renumber ? new Map(this.anchorsSeen.map((a) => [a, `${a}'`])) : null;
    return { nativeThreadId: to, anchors };
  }

  /** Anchors the fake's sessions gave their turns (`reply`, `end`). */
  readonly anchorsSeen: string[] = [];

  /** Optional test hooks for provider-level persisted goal RPCs (`thread.goal.get` / `clear`). */
  readGoal?: HarnessAdapter["readGoal"];
  clearGoal?: HarnessAdapter["clearGoal"];

  async close(): Promise<void> {}
}

let nextNative = 0;

export class FakeSession implements SessionRuntime {
  readonly nativeThreadId: string;
  readonly input: OpenSessionInput;
  readonly turns: TurnInput[] = [];
  /** The permission mode in effect when each turn started. */
  readonly turnModes: PermissionMode[] = [];
  readonly steers: TurnInput[] = [];
  readonly answers = new Map<string, RuntimeAnswer>();
  readonly answerHistory: Array<{ requestId: string; answer: RuntimeAnswer }> = [];
  respondError: Error | null = null;
  readonly pausedRequests = new Set<string>();
  pauseCalls = 0;
  resumeCalls = 0;
  selection: ModelSelection;
  mode: PermissionMode;
  interrupts = 0;
  interruptEndsTurn = true;
  options: FakeAdapterOptions = {};
  closed = false;
  /** Whether the goal outlives the session (Codex's does); tests set it. */
  goalPersists = false;
  turnId: string | null = null;
  prepareHandoff?: (handoff: HandoffPackage) => Promise<void>;
  /** Packages taken through `prepareHandoff`. */
  readonly injected: HandoffPackage[] = [];
  readonly #steer: boolean;
  readonly #onTurn?: (session: FakeSession, input: TurnInput) => void;
  readonly #waiters = new Map<string, (answer: RuntimeAnswer) => void>();
  readonly #nextTurn: () => number;

  constructor(
    input: OpenSessionInput,
    steer: boolean,
    onTurn?: (session: FakeSession, input: TurnInput) => void,
    nextTurn?: () => number,
  ) {
    let turns = 0;
    this.#nextTurn = nextTurn ?? (() => ++turns);
    this.input = input;
    this.nativeThreadId = input.resume ?? `fake-native-${++nextNative}`;
    this.selection = input.selection;
    this.mode = input.permissionMode;
    this.#steer = steer;
    this.#onTurn = onTurn;
  }

  emit(event: HarnessEvent): void {
    this.input.onEvent(event);
  }

  async startTurn(input: TurnInput, authorize?: () => void): Promise<void> {
    await this.options.startTurnGate?.();
    authorize?.();
    if (this.turnId) throw new Error("fake: a turn is already running");
    this.turns.push(input);
    this.turnModes.push(this.mode);
    this.turnId = `fake-turn-${this.#nextTurn()}`;
    this.emit({ type: "turn.started", turnId: this.turnId, inputIds: [input.inputId] });
    this.#onTurn?.(this, input);
  }

  async steerTurn(input: TurnInput, authorize?: () => void): Promise<void> {
    if (!this.#steer || !this.turnId) throw new SteerRejected();
    authorize?.();
    this.steers.push(input);
    if (this.options.onSteer) {
      await this.options.onSteer(this, input);
      return;
    }
    this.emit({ type: "input.steered", turnId: this.turnId, inputId: input.inputId });
  }

  async interruptTurn(): Promise<void> {
    this.interrupts++;
    if (this.options.interruptHangs) return new Promise(() => {});
    if (this.turnId && this.interruptEndsTurn) this.end("interrupted");
  }

  /** Emits message.completed and turn.completed for the running turn. */
  reply(text: string): void {
    const turnId = this.#requireTurn();
    this.emit({ type: "message.completed", turnId, itemId: `${turnId}:reply`, text });
    this.end("completed");
  }

  end(status: "completed" | "interrupted" | "failed", error: string | null = null): void {
    const turnId = this.#requireTurn();
    this.turnId = null;
    // An anchor of its own (`FakeAdapter.forkConversation` renumbers them).
    const anchor = `anchor-${turnId}`;
    this.anchors?.push(anchor);
    this.emit({ type: "turn.completed", turnId, status, error, usage: null, anchor });
  }

  /** Where `end` records the anchors it gives (the adapter's `anchorsSeen`). */
  anchors: string[] | null = null;

  /** Opens a request and resolves with the Host's answer. */
  ask(requestId: string, request: RuntimeRequest): Promise<RuntimeAnswer> {
    return new Promise((resolve) => {
      this.#waiters.set(requestId, resolve);
      this.emit({ type: "request.opened", turnId: this.turnId, requestId, request });
    });
  }

  async respondToRequest(requestId: string, answer: RuntimeAnswer): Promise<void> {
    if (this.respondError) throw this.respondError;
    const waiter = this.#waiters.get(requestId);
    if (!waiter) throw new Error(`fake: no open request ${requestId}`);
    this.#waiters.delete(requestId);
    this.answers.set(requestId, answer);
    this.answerHistory.push({ requestId, answer });
    this.emit({ type: "request.resolved", requestId });
    waiter(answer);
  }

  pauseRequestAutoResolve(requestId: string): boolean {
    this.pauseCalls++;
    if (!this.#waiters.has(requestId)) return false;
    this.pausedRequests.add(requestId);
    return true;
  }

  resumeRequestAutoResolve(requestId: string): void {
    this.resumeCalls++;
    this.pausedRequests.delete(requestId);
  }

  setModeCalls = 0;
  readonly modesSet: PermissionMode[] = [];

  async setPermissionMode(mode: PermissionMode): Promise<AppliedPermissionMode> {
    this.setModeCalls++;
    this.modesSet.push(mode);
    if (this.options.rejectModes?.includes(mode)) throw new Error(`fake: ${mode} refused`);
    this.mode = mode;
    return { current: mode, next: mode };
  }

  async setModel(selection: ModelSelection): Promise<void> {
    await this.options.beforeSetModel?.();
    this.selection = selection;
  }

  async mcpServers(): Promise<McpServer[]> {
    return [];
  }

  readonly logins: string[] = [];
  readonly callbacks: { server: string; callbackUrl: string }[] = [];

  async mcpLogin(server: string): Promise<McpLoginStart> {
    this.logins.push(server);
    return { authorizationUrl: `https://auth.example/${server}`, callbackExpected: true };
  }

  async mcpSubmitCallback(server: string, callbackUrl: string): Promise<void> {
    this.callbacks.push({ server, callbackUrl });
    this.emit({ type: "mcp.loginCompleted", server, success: true, error: null });
  }

  /** How many times forceStop() ran. */
  forceStops = 0;

  async forceStop(): Promise<ForceStopResult> {
    this.forceStops++;
    await this.options.forceStopGate?.();
    if (this.forceStops <= (this.options.forceStopFailures ?? 0)) throw new Error("fake: processes survived");
    const result = this.options.forceStopResult ?? "stopped";
    if (result === "stopped") this.turnId = null;
    this.closed = true;
    return result;
  }

  async close(): Promise<void> {
    this.closed = true;
  }

  #requireTurn(): string {
    if (!this.turnId) throw new Error("fake: no running turn");
    return this.turnId;
  }
}
