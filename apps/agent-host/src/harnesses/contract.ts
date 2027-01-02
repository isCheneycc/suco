import type { ProviderRuntimeSpec, RuntimeLaunchSpec } from "../runtimes/contract.ts";
import type { DetectionResult } from "./detection.ts";
import type {
  ArtifactRole,
  AssistantMessagePhase,
  RpcResult,
  ChecklistStep,
  CommandAction,
  ConfiguredMcp,
  ContentBlockEnvelope,
  Effort,
  EffortSource,
  McpLoginStart,
  McpServer,
  MessageQuestion,
  MessageSkillMention,
  ModelInfo,
  ModelSelection,
  NativeCommand,
  PauseReason,
  PermissionMode,
  Plugin,
  ProviderId,
  ProviderSetup,
  ProviderSnapshot,
  Quota,
  ResetOutcome,
  RuleFile,
  RuntimeAnswer,
  RuntimeRequest,
  ThreadGoal,
  TokenUsage,
  ToolCall,
  ToolStatus,
  WorkspaceTrustState,
} from "@suco/protocol";
import { cutTextTail, isLightweightModel, TOOL_IMAGES_MAX } from "@suco/protocol";
import { isSupportedImageMime } from "@suco/shared";
import type { InputPart, SkillDiscovery } from "../skills/contract.ts";

// The harness adapter contract. Orchestration reads capabilities, never provider names.

export type HarnessCapabilities = ProviderSnapshot["capabilities"];

export interface ProviderDiscovery {
  models: ModelInfo[];
  /** Optional global preview, not an execution catalog. */
  commands: NativeCommand[] | null;
  /** `null` when the provider could not list them. */
  plugins: Plugin[] | null;
  /** Global static MCP server configuration, when the adapter lists it. */
  configuredMcp?: ConfiguredMcp;
}

export interface RuleFileInput {
  /** The thread's working folder; `null` for a conversation without a project (only user files apply). */
  cwd: string | null;
  home: string;
}

/** Explicit skill/command discovery contract: every adapter must either supply a discovery port or state why not. */
export type ProviderSkillSupport =
  | { readonly supported: true; readonly discovery: SkillDiscovery<unknown> }
  | { readonly supported: false; readonly reason: string };

export interface WorkspaceTrustCheck {
  state: WorkspaceTrustState;
  /** Canonical path that will be trusted (e.g. repository root or workspace folder). */
  targetPath: string | null;
  canGrant: boolean;
}

export interface WorkspaceTrustGrantOptions {
  home?: string;
  /** Synchronous authorization + checkout/target guard invoked immediately before persisting trust. */
  beforeWrite?: (resolvedTargetPath: string) => void;
}

/**
 * Thrown when a provider already persisted folder trust on disk/config, but the post-write verification
 * probe failed (or still reported untrusted). Callers must invalidate skills and schedule session reload
 * for `committedTargetPath` while surfacing the verification failure without auto-retrying the write.
 */
export class WorkspaceTrustVerificationError extends Error {
  override name = "WorkspaceTrustVerificationError";
  readonly committedTargetPath: string;

  constructor(message: string, committedTargetPath: string, options?: ErrorOptions) {
    super(message, options);
    this.committedTargetPath = committedTargetPath;
  }
}

/** Explicit folder-trust contract for providers that gate project rules, skills, hooks, or MCP on directory trust. */
export type ProviderWorkspaceTrustSupport =
  | { readonly supported: false }
  | {
      readonly supported: true;
      check(cwd: string, options?: { fresh?: boolean; home?: string }): Promise<WorkspaceTrustCheck>;
      grant(cwd: string, options?: WorkspaceTrustGrantOptions): Promise<{ targetPath: string }>;
    };

export type CliVersionProbe =
  | { state: "ok"; version: string; executable: string; fileIdentity?: string }
  | { state: "not_installed" }
  | { state: "error"; message: string; reason?: "provider_install_changed" };

/** A policy refusal or a possibly delivered one-off request must not trigger another model call. */
export class NonRetryableCompletionError extends Error {
  override name = "NonRetryableCompletionError";
}

export interface CompleteOptions {
  /** Specific model to run with; omitted lets the adapter pick its lightest model. */
  model?: string;
  /** Reasoning effort to request; omitted lets the adapter pick its lowest effort. */
  effort?: Effort | null;
  /** Service tier (e.g. Fast Mode); omitted uses standard/default tier. */
  speed?: string | null;
}

export { lowestEffort } from "@suco/protocol";

/**
 * Picks a provider's lightweight model for one-off tasks (such as conversation titles): prefers models whose id or
 * label contains a lightweight token (`mini`, `luna`, `hydrogen`, `flash`, `lite`), falling back to the
 * last model in the list (typically the smallest when catalogs list flagships first).
 */
export function pickLightweightModel(models: readonly ModelInfo[]): ModelInfo | null {
  if (models.length === 0) return null;
  return models.find(isLightweightModel) ?? models.at(-1) ?? models[0] ?? null;
}

export interface CliDetectionOptions {
  launch?: RuntimeLaunchSpec | null;
  /** The resolver already ran the provider-specific probe for this exact launch. */
  probedVersion?: string;
  /** Synchronous recheck after async preparation, before starting or adopting a candidate. */
  isCurrentInstallation?: () => boolean;
  /** A false result leaves the previous binding and catalog intact. The identity never leaves the Host. */
  beforeCommit?: (observed: DetectionResult, accountKey: string | null) => Promise<boolean>;
}

export interface HarnessAdapter {
  readonly runtime?: ProviderRuntimeSpec;
  /** Account detection can run against a candidate without attaching to a shared process. */
  readonly independentAccountProbe?: boolean;
  /** Discovery and quota spawn standalone CLIs. Stagger background probes across such adapters. */
  readonly staggerBackgroundProbes?: boolean;
  /**
   * Whether `openSession` can natively fork a main conversation for a side chat (`side.mainNativeId`).
   * Distinct from persistent history cuts (`forkConversation`). Absent or `false`: the Host opens a fresh
   * temporary side session with anchored main context directly.
   */
  readonly supportsSideFork?: boolean;
  /** Discovery reads a global static MCP server configuration list for `ProviderSnapshot.configuredMcp`. */
  readonly listsConfiguredMcp?: boolean;
  login?(input: { executable: string; signal: AbortSignal; authorize: () => void }): Promise<void>;
  readonly provider: ProviderId;
  /** Human-readable provider name shown in the UI (e.g. `"Codex"`, `"Antigravity"`). */
  readonly displayName: string;
  /** Optional terminal commands shown during onboarding when the CLI is missing, outdated, or signed out. */
  readonly setup?: ProviderSetup;
  readonly capabilities: HarnessCapabilities;
  /** Executable path discovered during `detect()`, when known (even if outdated or not logged in). */
  executable?(): string | null;
  /** Lightweight local CLI version probe (skips login check, server startup, discovery, and quota). */
  probeVersion?(): Promise<CliVersionProbe>;
  /** Instruction files this provider reads for the given working folder and user home. */
  ruleFiles(input: RuleFileInput): Promise<RuleFile[]>;
  /** Installed? Version? Logged in? Passive: starts no MCP servers or hooks. Never throws. */
  detect(options?: CliDetectionOptions): Promise<DetectionResult>;
  /** Models, commands, skills and plugins. Passive. Only called once `detect()` reported `ready`. */
  discover(): Promise<ProviderDiscovery>;
  /** Required explicit SPI declaration consumed by Host's `SkillCatalog` and `SkillResolver`. */
  readonly skills: ProviderSkillSupport;
  /** Required explicit declaration of whether this provider gates project context on folder trust. */
  readonly workspaceTrust: ProviderWorkspaceTrustSupport;
  /** Never throws: failures become `{ state: "unavailable" }`. */
  readQuota(): Promise<Quota>;
  redeemReset?(key: string, requestId: string, authorize: () => void): Promise<ResetOutcome | "changed">;
  /** Quota pushed by the provider while sessions run (e.g. Codex rateLimits/updated). */
  onQuotaChanged(listener: (quota: Quota) => void): () => void;
  /** Provider-wide updates only. Never publish session commands here. */
  onCommandsChanged?(listener: (commands: NativeCommand[]) => void): () => void;
  openSession(input: OpenSessionInput): Promise<SessionRuntime>;
  /**
   * Present when sessions share one provider process (Codex's app-server): ends it with everything it runs, so
   * every open session is gone (they report nothing more), and the next session starts a new one. The last
   * resort of a stop that `forceStop` could not make sure of.
   */
  restart?(): Promise<void>;
  /**
   * One short answer to `prompt` with no tools, project settings, MCP or hooks (e.g. a conversation's title).
   * When `options` omits `model` or `effort`, the adapter picks its lightest model and lowest effort.
   * Absent when the provider has no cheap way to do it.
   */
  complete?(prompt: string, options?: CompleteOptions, authorizeNative?: () => void): Promise<string>;
  /**
   * Whether a turn with this text can carry a handoff package; absent: always. Inline context can disrupt slash commands.
   */
  acceptsHandoff?(text: string): boolean;
  /**
   * Make a persistent copy through `upTo` for rollback or fork, leaving the original unchanged.
   * Throw `ResumeUnavailable` if the provider lacks the conversation or its required turn id or anchor.
   * Return an anchor mapping only when the copy renumbers entries. Omit this method if copying is unsupported.
   */
  forkConversation?(
    input: ForkConversationInput,
  ): Promise<{ nativeThreadId: string; anchors: Map<string, string> | null }>;
  /**
   * Reads a persisted provider conversation's goal by native id without resuming, opening, or re-binding a session.
   * Throws raw errors on failure. Absent when the provider does not keep goals outside an open session.
   */
  readGoal?(nativeThreadId: string): Promise<HarnessGoal | null>;
  /**
   * Clears a persisted provider conversation's goal by native id without opening or creating a session.
   * Absent when the provider ends a goal via a message instead.
   */
  clearGoal?(nativeThreadId: string, authorize?: () => void): Promise<void>;
  /** Releases shared resources (Codex's app-server process). */
  close(): Promise<void>;
}

export interface ForkConversationInput {
  /** Recheck the grant after waiting for the native thread or querying its archive status. */
  authorizeNative?: () => void;
  nativeThreadId: string;
  /** The folder the conversation works in. */
  cwd: string;
  /**
   * Where the copy ends: after this turn (its turn id or the last message's `anchor`). Always
   * given, as the conversation may have gone on meanwhile; one the provider cannot cut at fails the copy.
   */
  upTo: { nativeTurnId: string | null; anchor: string | null };
}

/**
 * `stopped`: nothing of the session's turn runs any more. `restart`: only `HarnessAdapter.restart` can make sure
 * (the provider's process is shared).
 */
export type ForceStopResult = "stopped" | "restart";

export interface OpenSessionInput {
  /** Suco thread id, for logs and Suco MCP routing. */
  threadId: string;
  cwd: string;
  /** Native thread/session to resume; `null` starts a new one. */
  resume: string | null;
  /** A read-only operation (MCP status) may not restore an archived provider thread. */
  readOnly?: boolean;
  authorizeNative?: () => void;
  selection: ModelSelection;
  /** Origin of `selection.effort` when resolved by the Host before opening the session. */
  effortSource?: EffortSource;
  /** Current user effort overrides, allowing adapters that refresh catalogs atomically (Codex) to re-resolve auto defaults. */
  effortOverrides?: Readonly<Record<string, Effort>>;
  permissionMode: PermissionMode;
  /**
   * Optional synchronous read of the thread's current effective permission mode from Host projections.
   * Used to enforce mid-turn permission tightening immediately before queued `setPermissionMode` calls drain.
   */
  currentPermissionMode?: () => PermissionMode | null;
  /**
   * Suco's own MCP server for this thread: its URL, the bearer token naming the thread, and
   * what the agent is told about it. Its tools are pre-approved: Suco checks every call itself.
   */
  suco: SucoServer | null;
  /** Receives every normalized event of this session, in order. */
  onEvent: (event: HarnessEvent) => void;
  /**
   * A side chat's session ("旁聊"): the Host never binds or resumes its native id (`resume` is
   * `null`). Use ephemeral sessions when supported. Some CLIs, including Grok, keep their own history.
   * Opened with `suco` null: a side chat delegates nothing.
   */
  side?: SideSessionInput;
}

export interface SideSessionInput {
  /**
   * The main conversation to fork as it is right now, a running turn included (the provider's own temporary fork,
   * only passed when the adapter declares `supportsSideFork: true`); `null`: a new temporary conversation, which the
   * Host hands what it needs to know. When the provider says the conversation cannot be forked, `openSession` throws
   * `ResumeUnavailable`.
   */
  mainNativeId: string | null;
  /** Goes before the first message (what the side chat is, the main turn still running), once. */
  preface: string | null;
}

/** The side chat's first message, after its preface. */
export function withSidePreface(text: string, parts: readonly (string | null)[]): string {
  const before = parts.filter((p): p is string => p !== null && p !== "");
  return before.length === 0 ? text : `${before.join("\n\n")}\n\n=== The user's side question ===\n${text}`;
}

export interface SucoServer {
  url: string;
  token: string;
  instructions: string;
}

/** `null`: the provider did not say which mode is in effect (treated as not strict enough). */
export interface AppliedPermissionMode {
  current: PermissionMode | null;
  next: PermissionMode | null;
}

export interface TurnMessageQuestionReply {
  /** Native turn id captured when the assistant message with questions arrived (never substituted). */
  targetNativeTurnId: string;
  /** Native item id captured when the assistant message with questions arrived (never hashed). */
  targetNativeItemId: string;
  /** Host-resolved answers ordered by ascending `questionIndex`. */
  answers: ReadonlyArray<{ questionIndex: number; question: string; answer: string }>;
}

export interface TurnInput {
  /** Suco's id for this input (message), echoed in events so the Host can match queue items. */
  inputId: string;
  /** Raw user message text (canonical `$name` syntax on v38); may be empty when there are attachments. */
  text: string;
  /** Who authored the input: only explicit user actions carry user authorization for goal mutations. */
  origin?: "user" | "agent" | "system";
  /** Explicitly user-selected skill mentions (UTF-16 offsets into `text`); never inferred from plain text. */
  skills?: readonly MessageSkillMention[];
  /** Optional Host-resolved ordered input parts (`text` + verified `skill` descriptors) for native compilation. */
  parts?: readonly InputPart<unknown>[];
  attachments: TurnAttachment[];
  /**
   * Optional parallel-edit conflict reminder kept in the context envelope rather than concatenated into `text`,
   * so native input compilers place it cleanly without recomputing UTF-16 mention offsets.
   */
  conflictReminder?: string | null;
  /**
   * What the conversation has not seen of the thread yet (another provider's turns), given to
   * the model before `text` as history, not as part of the request. Only on `startTurn`, for a provider without
   * `prepareHandoff`.
   */
  handoff?: HandoffPackage | null;
  /** Present only on targeted replies to message-attached structured questions (only via `steerTurn`). */
  messageQuestionReply?: TurnMessageQuestionReply;
}

/**
 * A handoff package: a header saying it is history and not a request, one entry per record (user messages as
 * the user's, everything else as the assistant's), and a footer listing what was left out.
 */
export interface HandoffPackage {
  header: string;
  records: { role: "user" | "assistant"; text: string }[];
  footer: string;
}

/** The package as one text. */
export function renderHandoff(pkg: HandoffPackage): string {
  return [pkg.header, ...pkg.records.map((r) => r.text), pkg.footer].join("\n\n");
}

/** For a provider that takes the package inline: it goes before the user's message. */
export function withHandoff(text: string, handoff: HandoffPackage | null | undefined): string {
  if (!handoff) return text;
  return `${renderHandoff(handoff)}\n\n=== New user message ===\n${text}`;
}

/**
 * A file sent with the input, where the Host keeps it. `image`: the provider shows it to the model as an image;
 * `file`: the model is told the path and reads it with its tools.
 */
export interface TurnAttachment {
  /** Pinned by the Host. Standalone provider probes can supply a local file without a stored resource. */
  expected?: { size: number; digest: string };
  kind: "image" | "file";
  name: string;
  mime: string;
  path: string;
}

/**
 * Each image's number among the images the user sees, in the order the user attached them (the composer's, which
 * "the first picture" or 图一 means; one removed, those after it move up), one too large to go as an image included.
 */
function imageNumbers(attachments: readonly TurnAttachment[]): Map<TurnAttachment, number> {
  const numbers = new Map<TurnAttachment, number>();
  for (const a of attachments) if (a.kind === "image" || isSupportedImageMime(a.mime)) numbers.set(a, numbers.size + 1);
  return numbers;
}

/**
 * An input's images, each with the line that goes right before it: its number among the images (`imageNumbers`)
 * and its name. The user does not see these lines: they are only in what the provider gets.
 */
export function numberedImages(attachments: readonly TurnAttachment[]): { label: string; image: TurnAttachment }[] {
  const numbers = imageNumbers(attachments);
  return attachments
    .filter((a) => a.kind === "image")
    .map((image) => ({ label: `Image ${numbers.get(image)} (${image.name}):`, image }));
}

/**
 * The text a provider gets for an input's file attachments, after the user's text (images go as images). An image
 * too large to go as one is a file here, under its number among the images.
 */
export function withFileAttachments(text: string, attachments: readonly TurnAttachment[]): string {
  const numbers = imageNumbers(attachments);
  const files = attachments.filter((a) => a.kind === "file");
  if (files.length === 0) return text;
  const list = files
    .map((a) => {
      const n = numbers.get(a);
      return n ? `- Image ${n} (${a.name}, too large to attach as an image): ${a.path}` : `- ${a.name}: ${a.path}`;
    })
    .join("\n");
  return `${text}${text ? "\n\n" : ""}Attached files (read them from these paths):\n${list}`;
}

/** Thrown by `steerTurn` when the input cannot be delivered to the running turn. */
export class SteerRejected extends Error {
  /** Optional pause reason when the steer should stay paused in queue instead of auto-dispatching. */
  readonly pauseReason: PauseReason | undefined;

  constructor(message = "no active turn to steer", pauseReason?: PauseReason) {
    super(message);
    this.name = "SteerRejected";
    this.pauseReason = pauseReason;
  }
}

/**
 * The adapter knows the native conversation or cut point is unavailable for resume or fork.
 * The Host may reconstruct context from local history. Auth, transport and other failures must propagate.
 */
export class ResumeUnavailable extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ResumeUnavailable";
  }
}

/** The launch policy expired before any prompt was sent. Throw only after the old process has been reclaimed. */
export class LaunchPermissionChanged extends Error {
  constructor() {
    super("The permission mode changed while opening the session");
    this.name = "LaunchPermissionChanged";
  }
}

/** `prepareHandoff` got no answer (a timeout, a lost connection): the provider may hold the package or not. */
export class HandoffDeliveryUnknown extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "HandoffDeliveryUnknown";
  }
}

/**
 * `startTurn` failed without the provider saying it refused the turn (no answer in time, the connection lost): the
 * turn may be running, so a stop must still make sure it is not.
 */
export class TurnDeliveryUnknown extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "TurnDeliveryUnknown";
  }
}

/**
 * Delivering a `RuntimeAnswer` to a provider failed.
 * - `failed`: definitely not written to the provider transport (e.g. session closed, stdin closed, secret vault missing).
 * - `uncertain`: a write error occurred while flushing to the provider transport, so delivery is unconfirmed.
 */
export class RequestDeliveryError extends Error {
  readonly state: "failed" | "uncertain";

  constructor(state: "failed" | "uncertain", message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "RequestDeliveryError";
    this.state = state;
  }
}

export interface SessionRuntime {
  /** Outstanding native work that needs this process even after the initiating RPC returned. */
  readonly busy?: boolean;
  /** Browser sign-in must keep its notification route even if the next turn requests another binding. */
  readonly mcpLoginPending?: boolean;
  /** Opening acknowledgement. Runtimes whose mode can drift also signal changes via session.permissionsChanged. */
  readonly appliedPermissionMode?: AppliedPermissionMode;
  /** True when the resolved policy must be selected at launch. Reopen before dispatching the next turn. */
  requiresReopenForPermissionMode?(mode: PermissionMode): boolean;
  /** Live processes owned and stoppable by this runtime only. */
  readonly localServices?: {
    list(): Promise<RpcResult<"localServices.list">>;
    stop(id: string, authorize: () => void): Promise<void>;
  };
  /** On-demand prediction from an already loaded turn. Never start a conversation for it. */
  predictPrompt?(nativeTurnId: string, signal: AbortSignal): Promise<string | null>;
  /** The provider's id for this conversation (e.g. Codex thread id), stored for resume. */
  readonly nativeThreadId: string;
  /** Starts a turn; resolves once the provider accepted it. Only call when no turn is running.
   * For both start and steer, recheck the device grant after any async preparation, before delivery.
   * A failed check is a definite refusal, never an unknown delivery. */
  startTurn(input: TurnInput, authorize?: () => void): Promise<void>;
  /**
   * Present when the provider takes a handoff package ahead of the turn (Codex injects it into the conversation):
   * the Host calls it before `startTurn`, which then carries no package. Otherwise the package goes with
   * `startTurn`.
   */
  prepareHandoff?(handoff: HandoffPackage): Promise<void>;

  /** Present when `capabilities.steer`: injects the input into the running turn. */
  steerTurn?(input: TurnInput, authorize?: () => void): Promise<void>;
  /**
   * Stops the running turn. The adapter closes any tool call the provider leaves open, and reports the turn's
   * end only once nothing of it runs any more (Codex leaves its commands running after an interrupt).
   */
  interruptTurn(): Promise<void>;
  /**
   * For a stop the provider did not confirm in time: ends the turn for sure, by force. The session is
   * not used afterwards, except to be closed.
   */
  forceStop(): Promise<ForceStopResult>;
  respondToRequest(requestId: string, answer: RuntimeAnswer): Promise<void>;
  /**
   * Pauses the Host-side auto-resolve timer for a non-blocking request (idempotent). Returns `true` when the request
   * is pending and has an active/pausable timer.
   */
  pauseRequestAutoResolve?(requestId: string): boolean;
  /** Resumes the Host-side auto-resolve timer after the last pausing client disconnects. */
  resumeRequestAutoResolve?(requestId: string): void;
  /**
   * Applies the mode as soon as the provider can. Resolves with what is in effect: `current` for the turn the
   * provider is running (or would start right now), `next` for the next turn; either may be a stricter fallback.
   * Throws when nothing could be applied.
   */
  setPermissionMode(mode: PermissionMode): Promise<AppliedPermissionMode>;
  setModel(
    selection: ModelSelection,
    options?: {
      effortSource?: EffortSource;
      effortOverrides?: Readonly<Record<string, Effort>>;
      /** Check the issuing device and active turn before continuing a multi-step native reconfiguration. */
      authorizeNative?: () => void;
    },
  ): Promise<void>;
  /**
   * True when the open session can safely clear a previously set non-null effort back to `null` in place
   * (e.g. Codex sends `effort` per turn). Absent or `false`: the Host resets the underlying session on `non-null -> null`.
   */
  readonly canClearEffort?: boolean;
  /**
   * Optional provider-confirmed execution effort for the current/latest configured turn (e.g. after Codex
   * epoch-atomic catalog resolution or Antigravity ignoring an unsupported automatic `thought_level`).
   */
  resolvedEffort?(): { effort: Effort | null; source: EffortSource } | null;
  /**
   * Present when the provider ends a goal outside a message (Codex, `thread/goal/clear`): it may stop
   * a running goal at once. Resolves once the provider took it; its end comes as `goal.updated`.
   */
  /**
   * Present when the provider supports reading a thread's goal explicitly (Codex, `thread/goal/get`).
   * Throws the provider's raw error on failure and emits `goal.updated` on success (even when `null`).
   */
  readGoal?(): Promise<HarnessGoal | null>;
  clearGoal?(): Promise<void>;
  /**
   * The provider keeps the goal with the conversation (Codex), so it outlives the session; otherwise it lives in the
   * session and goes when it closes.
   */
  readonly goalPersists?: boolean;
  /** Live status of the MCP servers this session sees. */
  mcpServers(): Promise<McpServer[]>;
  /** Starts an MCP server sign-in. Its end is reported as `mcp.loginCompleted`. */
  mcpLogin(server: string): Promise<McpLoginStart>;
  /** For a sign-in with `callbackExpected`: the redirect URL; resolves once the sign-in completed. */
  mcpSubmitCallback(server: string, callbackUrl: string): Promise<void>;
  close(): Promise<void>;
}

/** Normalized events. Item ids are the provider's, unique within a session. */
/**
 * An image a tool gave the agent: its bytes (base64, as the provider sent them), or the image file it looked at
 * (`base64`: the same image, should the file not be there). Adapters mark intentional generative outputs with
 * `role: "deliverable"`; observational captures (screenshots, `view_image`, generic MCP images) omit `role` and
 * default to `"capture"`.
 */
export type ToolImage =
  | { kind: "bytes"; base64: string; role?: ArtifactRole }
  | { kind: "file"; path: string; base64?: string; role?: ArtifactRole };

/**
 * The images among a tool result's content blocks, at most `TOOL_IMAGES_MAX`: MCP's (`{ type: "image", data }`) and
 * nested base64 blocks (`{ type: "image", source: { type: "base64", data } }`).
 */
export function toolImages(content: unknown): ToolImage[] {
  if (!Array.isArray(content)) return [];
  const images: ToolImage[] = [];
  for (const block of content) {
    if (!block || typeof block !== "object" || (block as { type?: unknown }).type !== "image") continue;
    const { data, source } = block as { data?: unknown; source?: { type?: unknown; data?: unknown } };
    const base64 = typeof data === "string" ? data : source?.type === "base64" ? source.data : undefined;
    if (typeof base64 === "string" && base64 !== "") images.push({ kind: "bytes", base64 });
  }
  return images.slice(0, TOOL_IMAGES_MAX);
}

export type HarnessEvent =
  | { type: "turn.started"; turnId: string; inputIds: string[] }
  /**
   * A native provider turn ended while the outer Suco turn remains open (e.g. between `/goal` continuation
   * rounds or while waiting on post-stop cleanup). Any live native-turn-scoped delivery targets expire at once.
   */
  | { type: "turn.nativeEnded"; turnId: string }
  | {
      type: "turn.completed";
      turnId: string;
      status: "completed" | "interrupted" | "failed";
      error: string | null;
      usage: TokenUsage | null;
      /** The provider's id of the last entry the turn left in the conversation, where a copy keeps it. */
      anchor?: string | null;
    }
  | { type: "message.delta"; turnId: string; itemId: string; text: string; phase?: AssistantMessagePhase }
  | {
      type: "message.completed";
      turnId: string;
      itemId: string;
      text: string;
      phase?: AssistantMessagePhase;
      blocks?: ContentBlockEnvelope[];
      questions?: MessageQuestion[];
    }
  | { type: "reasoning.delta"; turnId: string; itemId: string; text: string }
  | { type: "reasoning.completed"; turnId: string; itemId: string; text: string }
  | { type: "tool.started"; turnId: string; itemId: string; tool: ToolCall }
  | { type: "tool.output.delta"; turnId: string; itemId: string; text: string }
  | {
      type: "tool.completed";
      turnId: string;
      itemId: string;
      tool: ToolCall;
      status: ToolStatus;
      /** Tail of the output or the error, already truncated by the adapter. */
      output: string | null;
      /** Images in the result, for the Host to keep and show. */
      images?: ToolImage[];
    }
  | { type: "compaction.started"; turnId: string; itemId: string }
  | { type: "compaction.completed"; turnId: string; itemId: string }
  | { type: "input.steered"; turnId: string; inputId: string }
  | { type: "input.steerRejected"; turnId: string; inputId: string }
  | { type: "request.opened"; turnId: string | null; requestId: string; request: RuntimeRequest }
  | { type: "request.resolved"; requestId: string; status?: "cancelled" | "expired" }
  | { type: "mcp.updated"; servers: McpServer[] }
  | { type: "session.permissionsChanged" }
  | { type: "commands.updated"; names: string[] }
  | { type: "plugins.updated"; plugins: Plugin[] }
  | { type: "mcp.loginCompleted"; server: string; success: boolean; error: string | null }
  /** The conversation's goal changed; `null`: none any more (met, cleared). */
  | { type: "goal.updated"; goal: HarnessGoal | null }
  /** Provider-agnostic progress checklist snapshot for the running turn (empty `steps` clears it). */
  | { type: "checklist.updated"; turnId: string; steps: ChecklistStep[]; explanation: string | null }
  /** If execution may still be in flight, the Host must confirm forceStop before ending the failed turn. */
  | { type: "session.failed"; message: string; requiresForceStop?: true };

/** A goal as an adapter reports it (`ThreadGoal` without the provider, which the Host adds). */
export type HarnessGoal = Omit<ThreadGoal, "provider">;

/** Output kept on a tool call (last 2000 characters). */
export const TOOL_OUTPUT_LIMIT = 2000;
export const tail = (text: string, limit = TOOL_OUTPUT_LIMIT) =>
  text.length > limit ? `…${cutTextTail(text, limit)}` : text;

/** Parsed read-only command actions (`read` / `list` / `search`), excluding `unknown`. */
export type ReadOnlyCommandAction = Exclude<CommandAction, { type: "unknown" }>;

/** Host JSON UTF-16 length cap for stored tool inputs before preview fallback. */
export const TOOL_INPUT_LIMIT = 8 * 1024;
/** Target budget for provider-structured sub-agent payloads so they stay safely below `TOOL_INPUT_LIMIT`. */
export const TOOL_STRUCTURED_INPUT_BUDGET = 7 * 1024;
/** Unicode code point cap for human-readable command titles. */
export const COMMAND_TITLE_LIMIT = 160;

/** Clips `text` to at most `maxCodePoints` Unicode code points with a trailing `…`, scanning only the bounded prefix. */
export function clipCodePoints(text: string, maxCodePoints: number): string {
  if (text.length <= maxCodePoints) return text;
  if (maxCodePoints <= 0) return "";
  let count = 0;
  let prefixEnd = 0;
  const keep = maxCodePoints === 1 ? 1 : maxCodePoints - 1;
  for (let i = 0; i < text.length;) {
    const step = text.codePointAt(i)! > 0xffff ? 2 : 1;
    count++;
    if (count === keep) prefixEnd = i + step;
    if (count > maxCodePoints) {
      return maxCodePoints === 1 ? text.slice(0, prefixEnd) : `${text.slice(0, prefixEnd)}…`;
    }
    i += step;
  }
  return text;
}
