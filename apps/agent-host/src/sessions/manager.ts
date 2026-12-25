import { VisualDelivery } from "../harnesses/visualDelivery.ts";
import { recordAssets } from "./recordAssets.ts";
import { createHash, randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { dirname, resolve as resolvePath } from "node:path";
import { fileKeys, fileVersion, resolveCheckout } from "../workspaces/checkoutIdentity.ts";
import { isDeepStrictEqual } from "node:util";
import {
  type AssistantMessagePhase,
  CONTENT_BLOCKS_MAX_PER_MESSAGE,
  type ContentBlockEnvelope,
  type Effort,
  type EffortSource,
  HOST_STOP_REASONS,
  type ResourceRef,
  type ArtifactRef,
  resolveExecutionEffort,
  type Command,
  FILE_TOUCHES_MAX,
  type FileConflict,
  INTERNAL_COMMAND_ID_PREFIX,
  ITEM_TEXT_MAX_LENGTH,
  LIVE_ITEM_SNAPSHOT_BYTES,
  type LiveDelta,
  type LiveItem,
  type LiveItemKind,
  type LiveSession,
  type McpLoginResult,
  type McpLoginStart,
  type McpServer,
  type MessageQuestion,
  type ModelSelection,
  type OrchestrationEvent,
  parseContentBlockEnvelope,
  type PermissionMode,
  type Plugin,
  type ProviderId,
  type ThreadGoal,
  type ProviderStatus,
  type RuntimeAnswer,
  type RuntimeRequest,
  type Thread,
  TOOL_IMAGES_MAX,
  type Turn,
  type ToolCall,
  toWellFormedText,
} from "@suco/protocol";
import { extractCodexAsyncTerminalUpdate, mergeCodexAgentStateIntoSpawnInput } from "@suco/shared";
import {
  type ForceStopResult,
  HandoffDeliveryUnknown,
  type HarnessEvent,
  renderHandoff,
  RequestDeliveryError,
  ResumeUnavailable,
  type SessionRuntime,
  type SideSessionInput,
  type SucoServer,
  type TurnAttachment,
  SteerRejected,
  TurnDeliveryUnknown,
  TOOL_OUTPUT_LIMIT,
  type ToolImage,
  tail,
} from "../harnesses/contract.ts";
import { RestoreGate } from "../checkpoints/restoreSafety.ts";
import { endCheckpoint } from "../checkpoints/checkpoints.ts";
import { atLeastAsStrict } from "../harnesses/permissions.ts";
import { turnPermission } from "../orchestration/turnPermissions.ts";
import { extractCauseNativeIds, redactNativeIds } from "../harnesses/redact.ts";
import type { ProviderRegistry } from "../harnesses/registry.ts";
import type { InputPart } from "../skills/contract.ts";
import type { Log } from "../log.ts";
import type { ResolvedMessageQuestionAnswer } from "../orchestration/messageQuestions.ts";
import type { CommittedLocalData, Orchestrator } from "../orchestration/orchestrator.ts";
import { sideAnchorMoved } from "../orchestration/sideDecider.ts";
import { CommandRejected } from "../orchestration/types.ts";
import { hasRedactedSecretAnswer } from "../orchestration/userInputValidation.ts";
import { threadCwd } from "./cwd.ts";
import { SecretAnswerVault } from "./secretVault.ts";
import {
  estimateTokens,
  GUEST_HANDOFF_BUDGET_TOKENS,
  HANDOFF_BUDGET_TOKENS,
  HANDOFF_MAX_BYTES,
  HANDOFF_SOURCE_LIMIT,
  handoffBudget,
  handoffRecords,
  parentHeader,
  type Selection,
  selectHandoff,
  sideHeader,
} from "./handoff.ts";
import { sidePreface } from "./side.ts";

type HandoffPlan = Selection & { mode: "full" | "delta"; after: number; through: number; fromParent: boolean };
/**
 * A parent summary still to go with a child conversation's turn: its parent's records in (`after`, `through`] that the
 * provider conversation `conversation` has not seen (`null`: none of them). A side chat's main conversation, for a
 * session that is no fork of it as it is (or a fork missing some of it), is handed the same way (`header`).
 */
interface SummaryDue {
  parent: Thread;
  after: number;
  through: number;
  conversation?: string | null;
  header?: string;
  /**
   * A turn of the parent's that was still running at `through` (a side chat's anchor): only its messages go, as its
   * other records may have been filled in since.
   */
  runningTurnId?: string | null;
}
/** Rounding of the token estimate over the parts of a package put together. */
const MERGE_SLACK_TOKENS = 8;
/** Between a parent summary and the thread's own records in one package: whose ids follow. */
const OWN_RECORDS_HEADER =
  "=== Suco handoff: earlier in this conversation (ids below are this conversation's), not a new request ===";

// Runs what the Orchestrator decided against the provider sessions, and turns what the sessions report back
// into commands. Harness calls are made at most once and are never replayed: a
// Host that dies mid-turn cannot know what the provider already did, so the next Host ends those turns as
// interrupted and pauses the queues (`host.recover`) instead of starting them again. Work for one thread runs
// strictly in order; threads run independently.

export type LiveMessage =
  | { type: "live.session"; session: LiveSession }
  | { type: "live.delta"; delta: LiveDelta; isFirstDelta?: boolean }
  | { type: "live.mcpLogin"; result: McpLoginResult };

export interface SessionManagerOptions {
  orchestrator: Orchestrator;
  providers: ProviderRegistry;
  log: Log;
  /**
   * Keeps an image a tool gave the agent, to show it with the tool (`index`: its place among the tool's images);
   * `null` when it cannot be kept. Without it, tools' images are left out (tests).
   */
  keepToolImage?: (image: ToolImage, index: number, owner: { threadId: string; turnId: string }) => ArtifactRef | null;
  /** Saves the working tree before each turn, for "undo this turn"; none in tests. */
  checkpoints?: {
    save(cwd: string, turnId: string): Promise<boolean>;
    drop?(cwd: string, turnId: string): Promise<void>;
  };
  /**
   * Suco's MCP server as a thread's sessions get it; none when absent (tests). `guest`: the model the session
   * speaks as a guest of the thread, `null` for the thread's own.
   */
  sucoServer?: (thread: Thread, guest: ModelSelection | null) => SucoServer | null;
  /** A provider session with no turn and no open request closes after this long. */
  idleCloseMs?: number;
  /** After stop, how long the provider gets to end the turn before the Host ends it and drops the session. */
  interruptTimeoutMs?: number;
  /**
   * After a turn ends, how long a "send now" the provider accepted may stay unconfirmed before the Host treats
   * it as uncertain (paused, for the user to decide).
   */
  steerSettleMs?: number;
  /** Volatile in-memory vault for plaintext answers of `isSecret` questions. */
  secretVault?: SecretAnswerVault;
  newId?: () => string;
}

const DEFAULT_IDLE_CLOSE_MS = 15 * 60 * 1000;
const DEFAULT_INTERRUPT_TIMEOUT_MS = 15_000;
const noop = () => {};
/** How long stopping the Host waits for forced stops and restarts under way. */
const SHUTDOWN_WAIT_MS = 20_000;
const sleep = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms).unref();
  });
/** How long a forced stop (ending the provider's processes, checking with it) may take before it counts as failed. */
const FORCE_STOP_TIMEOUT_MS = 15_000;
/** How much longer `stopTurns` waits than the stop deadline and a forced stop before giving up on a turn. */
const STOP_WAIT_GRACE_MS = 2000;
const DEFAULT_STEER_SETTLE_MS = 10_000;
/** Native turn ids of dropped sessions remembered per thread, so their late events are not misfiled. */
const ABANDONED_TURNS_KEPT = 50;
/** Tool input kept on an item (Claude's Write carries whole files; MCP calls can be large). */
const TOOL_INPUT_LIMIT = 8 * 1024;
const COMMAND_TEXT_LIMIT = 64 * 1024;
/** A request's message or reason; an elicitation form's schema. */
const REQUEST_TEXT_LIMIT = 64 * 1024;
/** A form schema kept whole up to this size (forms are small; this keeps every request far below a frame). */
const REQUEST_SCHEMA_BYTES = 1024 * 1024;
const NAME_LIMIT = 1024;
const PATH_LIMIT = 4096;
const FILE_CHANGES_KEPT = 500;
/** Encoded size of a stored file list's entries (the array syntax and the "… N more" entry come on top). */
const FILE_LIST_BYTES = 512 * 1024;
/** Tool output a live item keeps while the command runs. */
const LIVE_TOOL_OUTPUT_LIMIT = 4 * TOOL_OUTPUT_LIMIT;
/** A turn the provider did not confirm stopping in time, which the Host then stopped by force. */
/** A conversation to resume whose context would pass this share of its window with the handoff starts anew. */
const CONTEXT_FILL_LIMIT = 0.85;

export const FORCE_STOPPED = HOST_STOP_REASONS.forceStopped;
/** A turn ended because its provider's shared process was restarted to force another turn's stop. */
export const PROVIDER_RESTARTED = HOST_STOP_REASONS.providerRestarted;

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Who speaks in a turn: a guest model, or (`null`) the thread's own. */
const speaker = (guest: Turn["guest"]) => (guest ? `${guest.model.provider}/${guest.model.model}` : null);

/**
 * What the provider gets as the turn's message: the user's words as written; a note the thread's agent left a guest
 * (`invite_reply`) says who handed it the floor, so the guest does not take it for the user's.
 */
export function providerText(turn: Turn, text: string): string {
  const guest = turn.guest;
  if (guest?.invitedBy !== "agent") return text;
  const inviter = guest.inviter ? `${guest.inviter.provider}/${guest.inviter.model}` : "the conversation's agent";
  return (
    `[Suco: ${inviter} handed you the floor in this conversation for one reply. You are ` +
    `${guest.model.provider}/${guest.model.model}; answer in your own voice. Its note to you:]\n${text}`
  );
}

/** Turns `endOverlapped` remembers. */
const OVERLAPPED_KEPT = 1000;

/** Parallel edits named one per line in a turn's message, at most this many. */
const REMINDER_MAX_LINES = 10;

/**
 * What the agent is told of parallel edits: each file and the conversation that changed it, the latest
 * first; past `REMINDER_MAX_LINES`, how many more.
 */
export function conflictReminder(conflicts: readonly FileConflict[], titleOf: (threadId: string) => string): string {
  const lines = conflicts
    .slice(0, REMINDER_MAX_LINES)
    .map(
      (c) =>
        `[Suco: file ${c.path} was recently modified by conversation ${JSON.stringify(titleOf(c.otherThreadId) || "untitled")}]`,
    );
  const more = conflicts.length - REMINDER_MAX_LINES;
  if (more > 0) lines.push(`[Suco: ${more} more files were recently modified by other conversations]`);
  return lines.join("\n");
}

/** `work`, rejected when it takes longer than `ms`. */
async function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`no result within ${ms} ms`)), ms);
        timer.unref();
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

interface StopState {
  threadId: string;
  provider: ProviderId | null;
  phase: "forcing" | "restart" | "failed" | "held";
  runtime: SessionRuntime | null;
  /** Set when the turn ends as failed with this error once stopped (a start the provider never answered). */
  failure: string | null;
  /** The last restart that was to end it failed. */
  restartFailed?: boolean;
}

interface ActiveQuestionBinding {
  sourceItemId: string;
  turnId: string;
  ordinal: number;
  nativeTurnId: string;
  nativeItemId: string;
  runtimeInstanceId: string;
  provider: ProviderId;
  guestModel: string | null;
  questions: MessageQuestion[];
  answeredIndices: number[];
}

interface PendingQuestionSteer {
  nativeTurnId: string;
  turnId: string;
  /** True while `runtime.steerTurn(...)` RPC is still awaiting its response. */
  inFlight: boolean;
  /** Native turn ended or rotated while `inFlight` was true; settle once the RPC completes. */
  expired: boolean;
}

interface ThreadState {
  threadId: string;
  /**
   * The provider's events held while the files at the end of a project's turn are saved (`#saveEnd`): they come
   * after that turn's end and are handled, in order, once it is marked completed. `null`: not holding.
   */
  held: HarnessEvent[] | null;
  /** The turn whose end snapshot `held` is waiting on; `null` when not holding. */
  heldTurnId: string | null;
  /**
   * A package that went inline with the turn's message (Claude), confirmed only once the provider shows it has the
   * message (output for the turn); until then it stays pending, as if the Host stopped before it arrived.
   */
  handoffAwaiting: { turnId: string; confirm: () => void } | null;
  /** Serializes this thread's harness calls. */
  chain: Promise<void>;
  runtime: SessionRuntime | null;
  /** Bumped whenever the runtime is replaced, so a dropped session's late events are ignored. */
  generation: number;
  runtimeInstanceId: string | null;
  provider: ProviderId | null;
  /**
   * The model the open (or opening) session speaks as a guest of the thread (a provider conversation of its own per model); `null`: the thread's own conversation for `provider`.
   */
  guestModel: string | null;
  selection: ModelSelection | null;
  /** Resolved model selection (including effective execution effort) currently applied on `runtime`. */
  appliedSelection: ModelSelection | null;
  appliedEffortSource: EffortSource | null;
  appliedEffortOverrides: Readonly<Record<string, Effort>> | null;
  appliedMode: PermissionMode | null;
  /** Why the last permission change failed, for the turn it blocks. */
  modeError: string | null;
  /** What the provider said the next turn gets; `null` also when it did not say. */
  nextMode: PermissionMode | null;
  /** The mode settled for the next turn (see `#applyMode`); a new mode is asked for once. */
  modeFor: PermissionMode | null;
  opening: boolean;
  /** Suco turn we called startTurn for and whose `turn.started` has not arrived yet. */
  expecting: { turnId: string; messageId: string; appliedEffort: Effort | null; effortSource: EffortSource } | null;
  /** The Suco turn the provider is running. */
  current: string | null;
  turnsByNative: Map<string, string>;
  requestsByNative: Map<string, string>;
  nativeRequests: Map<string, string>;
  live: Map<string, LiveItem>;
  /**
   * Replies and reasonings a confirmed steer split while they streamed, by their first item's id: the item their
   * text goes to now, and whether it is done (kept until the turn ends, so a repeated completion changes nothing).
   */
  segments: Map<string, { itemId: string; index: number; done: boolean; recordedIds: string[] }>;
  mcpServers: McpServer[] | null;
  /** Kept when the session closes: what the thread's provider loads changes only with its settings. */
  plugins: { provider: ProviderId; list: Plugin[] } | null;
  commandNames?: { provider: ProviderId; names: string[] };
  /** The active provider conversation's goal; cached per native thread id. */
  goal: ThreadGoal | null;
  /** Which native conversation `goal` belongs to (`null` when none). */
  goalNativeId: string | null;
  /** Last known goal by native thread id, so `/clear`, rollback rebinds, and guest sessions never share stale cache. */
  goalsByNative: Map<string, ThreadGoal>;
  suggestion: { turnId: string; text: string } | null;
  /** One opportunity per completed turn, consumed by the first visible composer or native push. */
  prediction?: { turnId: string; nativeTurnId: string; controller?: AbortController };
  idleTimer: NodeJS.Timeout | null;
  stopTimer: NodeJS.Timeout | null;
  steerTimer: NodeJS.Timeout | null;
  /** Messages handed to the provider's steer and not yet confirmed (`input.steered` or an adopted turn). */
  steersSent: Set<string>;
  /** Automatic queue starts inherit the grant that supplied the runnable input. Recovery pauses all
   * entries, and an explicit resume supplies a new grant. Never store credentials in the event log. */
  queueGrants: Map<string, () => void>;
  /** The turn each of those steers was sent into. */
  steerTurns: Map<string, string>;
  /** Deliverable message-attached question groups bound to the currently active native turn, keyed by `sourceItemId`. */
  activeQuestions: Map<string, ActiveQuestionBinding>;
  /** Accepted or in-flight targeted message-question steers (separate from ordinary `steersSent`), keyed by `messageId`. */
  questionSteers: Map<string, PendingQuestionSteer>;
  /** The turn `#startTurn` is preparing (session, model, mode), before the provider has it. */
  starting: string | null;
  /** Native turns of sessions the Host gave up on; resuming the same native thread must not adopt their events. */
  abandoned: string[];
  /**
   * A side chat's session: what of its main conversation the open session still has to be handed (the first turn that
   * can take a package takes it). `null`: nothing, or not a side chat.
   */
  sideContext: SummaryDue | null;
  /**
   * A side chat's fork of its main conversation: the open session is one (`open`), or one failed after it opened
   * (`failed`: Claude's fork fails once the CLI runs), so the next session starts a new temporary conversation instead.
   */
  sideFork: "open" | "failed" | null;
}

export class SessionManager {
  readonly #visual: VisualDelivery;
  readonly restoreGate = new RestoreGate();
  readonly secretVault: SecretAnswerVault;
  readonly #orchestrator: Orchestrator;
  readonly #providers: ProviderRegistry;
  readonly #log: Log;
  readonly #keepToolImage: SessionManagerOptions["keepToolImage"] | null;
  /** Turns whose end was saved while the provider had started the next one (`endOverlapped`), oldest first. */
  readonly #overlapped = new Set<string>();
  readonly #checkpoints: SessionManagerOptions["checkpoints"] | null;
  readonly #endSaves = new Map<string, Promise<boolean>>();
  readonly #sucoServer: SessionManagerOptions["sucoServer"] | null;
  readonly #idleCloseMs: number;
  readonly #interruptTimeoutMs: number;
  readonly #steerSettleMs: number;
  readonly #newId: () => string;
  readonly #threads = new Map<string, ThreadState>();
  readonly #listeners = new Set<(message: LiveMessage) => void>();
  /** Work started with `#now`, so `idle()` can wait for it. */
  readonly #inFlight = new Set<Promise<void>>();
  /** Also covers RPCs and queued turns, neither of which necessarily runs in #inFlight. */
  readonly #scratchCreates = new Set<Promise<string | undefined>>();
  /**
   * Turns past a plain stop, by turn id. From here only the stop machinery ends them: not the plain stop path,
   * a failed start or anything their dropped session still reports. All stay active, so nothing deletes them.
   * - `forcing`: a forced stop is running;
   * - `restart`: only restarting the provider's shared process (Codex) makes sure; it waits for the user while
   * other sessions run on it;
   * - `failed`: the forced stop failed (its processes are still there), with the runtime to try again;
   * - `held`: another thread's turn a provider restart ends (its queue is paused); kept after a failed restart.
   */
  readonly #stops = new Map<string, StopState>();
  /** The restart in progress per provider: one at a time, shared by every caller. */
  readonly #restarts = new Map<ProviderId, Promise<void>>();
  /** Told when a thread's stop can go no further by itself (`restart`, `failed`, `held`). */
  readonly #blockedListeners = new Set<(threadId: string) => void>();
  /** In-flight provider answer deliveries by requestId, awaited by the originating `request.respond` RPC. */
  readonly #deliveries = new Map<string, Promise<void>>();
  /** Client connection ids holding an auto-resolve pause per non-blocking requestId. */
  readonly #pausedByClients = new Map<string, { threadId: string; clients: Set<string> }>();
  #unsubscribe: (() => void) | null = null;
  #stopped = false;

  constructor(options: SessionManagerOptions) {
    this.secretVault = options.secretVault ?? new SecretAnswerVault();
    this.#orchestrator = options.orchestrator;
    this.#visual = new VisualDelivery(options.orchestrator.resources);
    this.#providers = options.providers;
    this.#log = options.log;
    this.#keepToolImage = options.keepToolImage ?? null;
    this.#checkpoints = options.checkpoints ?? null;
    this.#sucoServer = options.sucoServer ?? null;
    this.#idleCloseMs = options.idleCloseMs ?? DEFAULT_IDLE_CLOSE_MS;
    this.#interruptTimeoutMs = options.interruptTimeoutMs ?? DEFAULT_INTERRUPT_TIMEOUT_MS;
    this.#steerSettleMs = options.steerSettleMs ?? DEFAULT_STEER_SETTLE_MS;
    this.#newId = options.newId ?? randomUUID;
  }

  /** Starts reacting to commits. Run `host.recover` before this, so no stale turn gets started. */
  start(): void {
    this.#stopped = false;
    this.#unsubscribe = this.#orchestrator.onCommitted((events, authorize, local) => {
      for (const event of events) this.#react(event, authorize, local);
    });
  }

  /** Closes every provider session. Turns still running end as interrupted on the next start. */
  async stop(): Promise<void> {
    this.#stopped = true;
    this.#unsubscribe?.();
    this.secretVault.clearAll();
    this.#pausedByClients.clear();
    const states = [...this.#threads.values()];
    for (const state of states) this.#clearTimers(state);
    // Forced stops and restarts under way finish before the providers close (they check #stopped and end early);
    // bounded, since a hung provider call must not hold the Host's exit.
    await Promise.race([Promise.allSettled(this.#inFlight), sleep(SHUTDOWN_WAIT_MS)]);
    // A recursive mkdir completing after teardown would recreate the scratch root. Drain just those writes,
    // not entire thread queues (a provider can hang). #cwd refuses new ones once stopping.
    await Promise.allSettled([...states.map((state) => this.#drop(state)), ...this.#scratchCreates]);
  }

  /**
   * Stops the pending or running turns of these threads (pausing their queues, as stop does) and resolves once
   * each has ended, or after the stop deadline, a forced stop and a grace period. A turn still active then waits
   * for its provider's restart (`restartNeeded`). Deleting threads waits for this first (running ones are stopped, then deleted).
   */
  async stopTurns(
    threadIds: readonly string[],
    maxWaitMs = this.#interruptTimeoutMs + FORCE_STOP_TIMEOUT_MS + STOP_WAIT_GRACE_MS,
  ): Promise<void> {
    const read = this.#orchestrator.readModel;
    /** Turn id → thread id, for turns that may still end by themselves. */
    const waiting = new Map<string, string>();
    for (const threadId of threadIds) {
      const turn = read.activeTurn(threadId);
      if (turn && !this.#isBlocked(threadId)) waiting.set(turn.id, threadId);
    }
    if (waiting.size === 0) return;
    let wake: () => void = noop;
    const done = new Promise<void>((resolve) => (wake = resolve));
    const unsubscribe = this.#orchestrator.onCommitted((events) => {
      for (const event of events) if (event.type === "turn.completed") waiting.delete(event.payload.turnId);
      if (waiting.size === 0) wake();
    });
    // A stop that now waits for a restart, or failed, will not end by itself: no point waiting for it.
    const onBlocked = (threadId: string) => {
      for (const [turnId, owner] of waiting) if (owner === threadId) waiting.delete(turnId);
      if (waiting.size === 0) wake();
    };
    this.#blockedListeners.add(onBlocked);
    // The stop deadline ends every turn by itself; this only guards against a turn that never ends.
    const timer = setTimeout(wake, Math.max(0, maxWaitMs));
    timer.unref();
    try {
      for (const [turnId, threadId] of waiting) {
        if (read.activeTurn(threadId)?.id === turnId)
          this.#dispatch({ type: "turn.interrupt", threadId, turnId, withTasks: false });
      }
      // A turn that was still opening ends inside the dispatch above.
      if (waiting.size > 0) await done;
    } finally {
      unsubscribe();
      this.#blockedListeners.delete(onBlocked);
      clearTimeout(timer);
    }
  }

  /** Whether any of these threads has a forced stop that failed (`retryFailedStops`). */
  stopFailed(threadIds: readonly string[]): boolean {
    return threadIds.some((id) => this.#stopOf(id)?.phase === "failed");
  }

  /** Tries the failed forced stops of these threads again; resolves with whether none is failed any more. */
  retryFailedStops(threadIds: readonly string[]): Promise<boolean> {
    return this.#track(
      (async () => {
        for (const threadId of new Set(threadIds)) {
          const turn = this.#orchestrator.readModel.activeTurn(threadId);
          const failed = turn ? this.#stops.get(turn.id) : undefined;
          if (!turn || failed?.phase !== "failed") continue;
          await this.#forceStop(this.#state(threadId), turn.id, failed.provider, failed.runtime, failed.failure);
        }
        return !this.stopFailed(threadIds);
      })(),
    );
  }

  /** The stop state of the thread's active turn. */
  #stopOf(threadId: string): StopState | undefined {
    const turn = this.#orchestrator.readModel.activeTurn(threadId);
    return turn ? this.#stops.get(turn.id) : undefined;
  }

  /** Whether the thread's stop waits for something other than itself. */
  #isBlocked(threadId: string): boolean {
    const phase = this.#stopOf(threadId)?.phase;
    return phase !== undefined && phase !== "forcing";
  }

  #blocked(threadId: string): void {
    this.#emitStop(threadId);
    for (const listener of this.#blockedListeners) listener(threadId);
  }

  /** The thread's stop state changed: its live session carries it. */
  #emitStop(threadId: string): void {
    const state = this.#threads.get(threadId);
    if (state) this.#emitSession(state);
  }

  /** Work the Host's stop waits for (forced stops, retries, restarts), whoever started it. */
  #track<T>(work: Promise<T>): Promise<T> {
    const tracked = work.then(noop, noop);
    this.#inFlight.add(tracked);
    void tracked.finally(() => this.#inFlight.delete(tracked));
    return work;
  }

  /**
   * When a turn of these threads waits for its provider's restart (a forced stop that needs it, or held by a
   * restart that failed): the provider, and how many turns of other threads run on it, which it would interrupt.
   */
  restartNeeded(threadIds: readonly string[]): { provider: ProviderId; othersRunning: number } | null {
    const ids = new Set(threadIds);
    for (const id of ids) {
      const stop = this.#stopOf(id);
      if (stop?.provider && (stop.phase === "restart" || stop.phase === "held")) {
        return { provider: stop.provider, othersRunning: this.#runningOn(stop.provider, ids).length };
      }
    }
    return null;
  }

  /**
   * Restarts the provider's shared process to make sure of the stops waiting for it. Every other
   * turn running on it ends interrupted with its queue paused, as a stop does. One restart at a time per
   * provider: a caller arriving meanwhile shares it (and asks again if its stop still waits afterwards).
   */
  restartProvider(provider: ProviderId): Promise<void> {
    if (this.#stopped) return Promise.reject(new Error("the Host is stopping"));
    let running = this.#restarts.get(provider);
    if (!running) {
      running = this.#track(this.#restartProvider(provider)).finally(() => this.#restarts.delete(provider));
      this.#restarts.set(provider, running);
    }
    return running;
  }

  async #restartProvider(provider: ProviderId): Promise<void> {
    const adapter = this.#providers.adapter(provider);
    if (!adapter?.restart) throw new Error(`${provider} has no shared process to restart`);
    this.#log(`restarting ${provider} to force a stop`);
    // Pinned by turn before the first await: those already past a stop on it, and every other running one,
    // held from now on. A turn starting later is not this restart's to end.
    const covered = [...this.#stops].filter(([, stop]) => stop.provider === provider).map(([turnId]) => turnId);
    // Taken over with new entries: a forced stop still under way then finds its entry gone and drops its result,
    // since the turn now ends with the restart (its phase keeps which reason it ends with).
    for (const turnId of covered) {
      const stop = this.#stops.get(turnId)!;
      this.#stops.set(turnId, {
        ...stop,
        phase: stop.phase === "forcing" ? "restart" : stop.phase,
        restartFailed: false,
      });
    }
    const others = this.#runningOn(provider, new Set());
    for (const turn of others) {
      this.#stops.set(turn.id, { threadId: turn.threadId, provider, phase: "held", runtime: null, failure: null });
    }
    const pinned = [...covered, ...others.map((t) => t.id)];
    const affected = new Set(pinned.map((turnId) => this.#stops.get(turnId)!.threadId));
    // Every session on it goes with it, an opening one too (its generation moves on, so its late result is
    // dropped): detached first, so nothing they still report lands.
    for (const state of this.#threads.values()) {
      if (state.provider !== provider && !affected.has(state.threadId)) continue;
      this.#clearTimers(state);
      this.#settleSteers(state, this.#detach(state).steers);
    }
    // As a stop: their queues pause now; the turns end with the restart.
    for (const turn of others)
      this.#dispatch({ type: "turn.interrupt", threadId: turn.threadId, turnId: turn.id, withTasks: false });
    // Every pinned turn now waits for this restart: a delete waiting on one of them asks or fails now.
    for (const thread of affected) this.#blocked(thread);
    // On failure every pinned turn stays as it is (held or waiting): the next attempt takes them up again.
    try {
      await adapter.restart();
    } catch (error) {
      for (const turnId of pinned) {
        const stop = this.#stops.get(turnId);
        if (stop) stop.restartFailed = true;
      }
      for (const thread of affected) this.#emitStop(thread);
      throw error;
    }
    if (this.#stopped) return; // the next Host start ends them (host.recover)
    for (const turnId of pinned) {
      const stop = this.#stops.get(turnId);
      if (!stop) continue;
      this.#stops.delete(turnId);
      this.#endStopped(this.#state(stop.threadId), turnId, stop);
    }
  }

  /** Active turns on `provider`, except those of `except` and those already past a stop. */
  #runningOn(provider: ProviderId, except: ReadonlySet<string>) {
    return this.#orchestrator.readModel
      .activeTurns()
      .filter((t) => t.model.provider === provider && !except.has(t.threadId) && !this.#stops.has(t.id));
  }

  /** Restarts when stops wait for it and nothing else runs on the provider: no one to ask. */
  async #restartIfAlone(provider: ProviderId): Promise<void> {
    if (this.#stopped) return;
    const waiting = [...this.#stops.values()].some(
      (stop) => stop.provider === provider && (stop.phase === "restart" || stop.phase === "held"),
    );
    if (!waiting || this.#runningOn(provider, new Set()).length > 0) return;
    await this.restartProvider(provider);
  }

  /** Only an open, non-guest session can advertise commands. Side conversations are never persisted. */
  commandSessionId(threadId: string, provider: ProviderId): string | undefined {
    const state = this.#threads.get(threadId);
    return state?.provider === provider && state.guestModel === null ? state.runtime?.nativeThreadId : undefined;
  }

  /** Re-verifies that a queued entry's device authorization grant is still valid before dequeueing. */
  verifyQueueGrant(threadId: string, entryId: string): void {
    this.#threads.get(threadId)?.queueGrants.get(entryId)?.();
  }

  /** Whether `sourceItemId` still has a live, deliverable native question binding on `threadId`'s active session. */
  hasDeliverableQuestion(threadId: string, sourceItemId: string): boolean {
    const state = this.#threads.get(threadId);
    if (!state) return false;
    return (
      this.#deliverableQuestionBinding(state, sourceItemId, this.#orchestrator.readModel.activeTurn(threadId)) !== null
    );
  }

  /**
   * Returns the live native question binding if `sourceItemId` is still deliverable on `state`'s active runtime,
   * native turn, and speaker; otherwise `null`. Single source of truth for RPC pre-check and `#steer` boundaries.
   */
  #deliverableQuestionBinding(
    state: ThreadState,
    sourceItemId: string,
    active: Turn | undefined,
    expected?: ActiveQuestionBinding,
  ): ActiveQuestionBinding | null {
    if (!state.runtime?.steerTurn || !state.runtimeInstanceId) return null;
    const binding = state.activeQuestions.get(sourceItemId);
    if (!binding || (expected !== undefined && binding !== expected)) return null;
    if (
      !active ||
      active.id !== binding.turnId ||
      active.status !== "running" ||
      active.interruptRequestedAt !== null ||
      state.current !== active.id
    ) {
      return null;
    }
    if (
      binding.runtimeInstanceId !== state.runtimeInstanceId ||
      binding.provider !== state.provider ||
      binding.guestModel !== state.guestModel ||
      state.turnsByNative.get(binding.nativeTurnId) !== active.id
    ) {
      return null;
    }
    return binding;
  }

  /**
   * Ensures the target provider session is open inside the thread's serialized execution chain before queue skill
   * preparation reads a live session overlay (e.g. Antigravity ACP `available_commands_update`), while enforcing
   * the queued entry's device authorization grant and active `prepareId` across every async boundary.
   */
  async prepareCommandSession(
    threadId: string,
    selection: ModelSelection,
    options: { guest: boolean; entryId: string; prepareId: string },
  ): Promise<string | undefined> {
    if (this.#stopped) throw new Error("the Host is shutting down");
    const state = this.#state(threadId);
    return new Promise((resolve, reject) => {
      this.#enqueue(state, async () => {
        try {
          const verifyPrepare = (): void => {
            if (this.#stopped || this.#threads.get(threadId) !== state) {
              throw new Error("the session was closed while preparing");
            }
            const currentThread = this.#orchestrator.readModel.thread(threadId);
            if (!currentThread || currentThread.archivedAt !== null) {
              throw new Error("thread is no longer available");
            }
            if (this.#orchestrator.readModel.activeTurn(threadId) !== undefined) {
              throw new Error("a turn is already active");
            }
            const currentEntry = this.#orchestrator.readModel.queueEntry(options.entryId);
            if (
              !currentEntry ||
              currentEntry.threadId !== threadId ||
              !currentEntry.preparing ||
              currentEntry.pausedAt !== null ||
              currentEntry.steering ||
              this.#orchestrator.readModel.queuePrepareId(currentEntry.id) !== options.prepareId
            ) {
              throw new Error("queue preparation was superseded");
            }
            state.queueGrants.get(options.entryId)?.();
          };
          verifyPrepare();
          const currentThread = this.#orchestrator.readModel.thread(threadId)!;
          const runtime = await this.#ensureSession(state, currentThread, selection, {
            guest: options.guest,
            authorize: verifyPrepare,
          });
          verifyPrepare();
          if (!this.#orchestrator.readModel.activeTurn(threadId)) this.#armIdle(state);
          resolve(runtime.nativeThreadId);
        } catch (error) {
          reject(error instanceof Error ? error : new Error(String(error)));
        }
      });
    });
  }

  /** Number of active (pending/running) turns currently running on `provider`. */
  activeTurnsForProvider(provider: ProviderId): number {
    return this.#orchestrator.readModel.activeTurns().filter((t) => t.model.provider === provider).length;
  }

  /** Called under the adapter's native lock. Never await the session chain here: a new open can be waiting on that lock. */
  async releaseIdleCodex(threadId: string, nativeThreadId: string): Promise<void> {
    const state = this.#threads.get(threadId);
    if (
      !state ||
      state.provider !== "codex" ||
      state.runtime?.nativeThreadId !== nativeThreadId ||
      state.current ||
      state.expecting ||
      state.starting ||
      state.opening ||
      state.requestsByNative.size ||
      this.#isBlocked(threadId) ||
      this.#orchestrator.readModel.activeTurn(threadId)
    )
      return;
    this.#clearIdle(state);
    await this.#drop(state);
  }

  /** Closes idle sessions bound to `provider` (used when disabling or before updating its CLI). */
  async closeIdleProviderSessions(provider: ProviderId): Promise<void> {
    const targets = [...this.#threads.values()].filter((s) => s.provider === provider);
    await Promise.allSettled(
      targets.map(
        (state) =>
          new Promise<void>((resolve) => {
            this.#enqueue(state, async () => {
              try {
                if (
                  state.provider === provider &&
                  state.runtime &&
                  !state.current &&
                  !state.expecting &&
                  !state.starting &&
                  !state.opening &&
                  state.requestsByNative.size === 0 &&
                  !this.#orchestrator.readModel.activeTurn(state.threadId)
                ) {
                  await this.#drop(state);
                }
              } finally {
                resolve();
              }
            });
          }),
      ),
    );
  }

  /** Resolves once every thread's queued harness work has run (tests). */
  async idle(): Promise<void> {
    for (;;) {
      const chains = [...this.#threads.values()].map((s) => s.chain);
      await Promise.all([...chains, ...this.#inFlight]);
      if (this.#inFlight.size === 0 && [...this.#threads.values()].every((s, i) => s.chain === chains[i])) return;
    }
  }

  onLive(listener: (message: LiveMessage) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /** Everything a new `live` subscriber needs. */
  liveState(): { sessions: LiveSession[]; items: LiveItem[] } {
    const states = [...this.#threads.values()];
    return {
      sessions: states.map((s) => this.#session(s)),
      items: states.flatMap((s) =>
        [...s.live.values()].map((item) => {
          const text = tailBytes(item.text, LIVE_ITEM_SNAPSHOT_BYTES);
          return text === item.text ? item : { ...item, text, truncated: true };
        }),
      ),
    };
  }

  #assertProviderAvailable(provider: ProviderId): void {
    if (this.#providers.isDisabled(provider)) throw this.#providers.disabledHostError(provider);
    if (this.#providers.isUpdating(provider)) throw this.#providers.updatingHostError(provider);
  }

  #clearPrediction(state: ThreadState): void {
    if (!state.prediction && !state.suggestion) return;
    state.prediction?.controller?.abort();
    state.prediction = undefined;
    state.suggestion = null;
    this.#emitSession(state);
  }

  #offerPrediction(state: ThreadState, turnId: string): void {
    const runtime = state.runtime;
    if (!runtime || (!runtime.predictPrompt && !runtime.setPromptSuggestions)) return;
    const read = this.#orchestrator.readModel;
    const turn = read.latestTurn(state.threadId);
    if (
      !turn ||
      turn.id !== turnId ||
      turn.status !== "completed" ||
      !turn.nativeTurnId ||
      turn.requestedBy !== "user" ||
      turn.taskId ||
      turn.guest ||
      turn.undoneAt !== null ||
      turn.interruptRequestedAt !== null ||
      !read.settings().promptSuggestions
    )
      return;
    const thread = read.thread(state.threadId);
    if (
      !thread ||
      thread.archivedAt !== null ||
      thread.model.provider !== state.provider ||
      (runtime.predictPrompt && thread.origin === "side") ||
      read.queue(state.threadId).length
    )
      return;
    const input = read.latestTurnUserMessage(turnId);
    if (input?.kind !== "user_message" || input.text.trimStart().startsWith("/")) return;
    state.prediction = { turnId, nativeTurnId: turn.nativeTurnId };
    if (runtime.predictPrompt) this.#emitSession(state);
  }

  /** Only a visible empty composer requests a sample. No resume, queue wait or retry. */
  predictPrompt(threadId: string, turnId: string): void {
    const state = this.#threads.get(threadId);
    const prediction = state?.prediction;
    const runtime = state?.runtime;
    if (
      this.#stopped ||
      !state ||
      !runtime?.predictPrompt ||
      !prediction ||
      prediction.turnId !== turnId ||
      prediction.controller ||
      !state.provider
    )
      return;
    this.#assertProviderAvailable(state.provider);
    const controller = new AbortController();
    prediction.controller = controller;
    void runtime
      .predictPrompt(prediction.nativeTurnId, controller.signal)
      .catch((error: unknown) => {
        if (!controller.signal.aborted) this.#log(`prompt prediction failed for thread ${threadId}`, error);
        return null;
      })
      .then((text) => {
        if (state.prediction !== prediction || this.#stopped) return;
        state.prediction = undefined;
        if (text) state.suggestion = { turnId, text };
        this.#emitSession(state);
      });
  }

  localServices(threadId: string): SessionRuntime["localServices"] {
    return this.#threads.get(threadId)?.runtime?.localServices;
  }

  /** Live MCP status of the thread's provider session, opening the session if needed. */
  async mcpStatus(threadId: string): Promise<McpServer[]> {
    const state = this.#state(threadId);
    const runtime = await this.#openForThread(state, undefined, true);
    const servers = await runtime.mcpServers();
    state.mcpServers = servers;
    this.#emitSession(state);
    return servers;
  }

  /**
   * Reads the main conversation's goal without resuming, opening, re-binding, or touching an active guest runtime.
   * Propagates raw provider errors so callers never mistake a failure for "no goal".
   */
  async getGoal(threadId: string): Promise<ThreadGoal | null> {
    const thread = this.#orchestrator.readModel.thread(threadId);
    if (!thread) throw new Error(`thread ${threadId} not found`);
    const state = this.#state(threadId);
    const provider = thread.model.provider;
    this.#assertProviderAvailable(provider);
    const mainRuntime =
      state.runtime && state.provider === provider && state.guestModel === null ? state.runtime : null;
    const targetNativeId =
      mainRuntime?.nativeThreadId ?? this.#orchestrator.readModel.nativeThreadId(threadId, provider, null) ?? null;
    if (!targetNativeId) return null;
    const adapter = this.#providers.adapter(provider);
    let rawGoal: Omit<ThreadGoal, "provider"> | null;
    if (mainRuntime?.readGoal) {
      rawGoal = await mainRuntime.readGoal();
    } else if (adapter?.readGoal) {
      rawGoal = await adapter.readGoal(targetNativeId);
    } else {
      return state.goalsByNative.get(targetNativeId) ?? null;
    }
    const mapped: ThreadGoal | null = rawGoal ? { ...rawGoal, provider } : null;
    // Only cache/publish under the pinned native id; never overwrite a guest session's live state.
    if (this.#threads.get(threadId) !== state) return mapped;
    const stillBound =
      this.#orchestrator.readModel.nativeThreadId(threadId, provider, null) === targetNativeId ||
      (state.runtime?.nativeThreadId === targetNativeId && state.guestModel === null);
    if (stillBound) {
      if (mapped) state.goalsByNative.set(targetNativeId, mapped);
      else state.goalsByNative.delete(targetNativeId);
      if (
        state.goalNativeId === targetNativeId ||
        (state.runtime === null && !state.opening && state.guestModel === null && state.goalNativeId === null)
      ) {
        state.goalNativeId = targetNativeId;
        state.goal = mapped;
        this.#emitSession(state);
      }
    }
    return mapped;
  }

  /**
   * Ends the main conversation's goal by pinned native id (`thread.goal.clear`), without touching a guest runtime
   * or opening a fresh native conversation when none is bound (e.g. after `/clear`).
   */
  async clearGoal(threadId: string, authorize?: () => void): Promise<void> {
    authorize?.();
    const thread = this.#orchestrator.readModel.thread(threadId);
    if (!thread) throw new Error(`thread ${threadId} not found`);
    const state = this.#state(threadId);
    const provider = thread.model.provider;
    this.#assertProviderAvailable(provider);
    const mainRuntime =
      state.runtime && state.provider === provider && state.guestModel === null ? state.runtime : null;
    const targetNativeId =
      mainRuntime?.nativeThreadId ?? this.#orchestrator.readModel.nativeThreadId(threadId, provider, null) ?? null;
    if (!targetNativeId) {
      if (state.guestModel === null && state.goalNativeId === null && state.goal !== null) {
        state.goal = null;
        this.#emitSession(state);
      }
      return;
    }
    const adapter = this.#providers.adapter(provider);
    if (mainRuntime?.clearGoal) {
      await mainRuntime.clearGoal();
    } else if (adapter?.clearGoal) {
      await adapter.clearGoal(targetNativeId, () => {
        authorize?.();
        this.#assertProviderAvailable(provider);
        const read = this.#orchestrator.readModel;
        if (
          this.#stopped ||
          this.#threads.get(threadId) !== state ||
          read.thread(threadId)?.model.provider !== provider ||
          read.nativeThreadId(threadId, provider) !== targetNativeId
        )
          throw new Error("the goal's conversation changed while waiting");
      });
    } else {
      throw new Error("this provider ends a goal with the /goal clear message");
    }
    if (this.#threads.get(threadId) !== state) return;
    state.goalsByNative.delete(targetNativeId);
    if (state.goalNativeId === targetNativeId) {
      state.goal = null;
      this.#emitSession(state);
    }
  }

  async mcpLogin(threadId: string, server: string, authorize?: () => void): Promise<McpLoginStart> {
    const state = this.#state(threadId);
    const runtime = await this.#openForThread(state, authorize);
    authorize?.();
    return runtime.mcpLogin(server);
  }

  async mcpSubmitCallback(threadId: string, server: string, callbackUrl: string): Promise<void> {
    const state = this.#state(threadId);
    if (!state.runtime) throw new Error("no sign-in in progress: the thread's session is closed");
    const targetProvider = state.provider ?? this.#orchestrator.readModel.thread(threadId)?.model.provider;
    if (targetProvider) this.#assertProviderAvailable(targetProvider);
    await state.runtime.mcpSubmitCallback(server, callbackUrl);
  }

  /** The thread's open session, opened (in the thread's order) with its current model when there is none. */
  #openForThread(state: ThreadState, authorize?: () => void, readOnly = false): Promise<SessionRuntime> {
    if (this.#stopped) return Promise.reject(new Error("the Host is shutting down"));
    return new Promise((resolve, reject) => {
      this.#enqueue(state, async () => {
        try {
          authorize?.();
          const thread = this.#orchestrator.readModel.thread(state.threadId);
          if (!thread) throw new Error(`thread ${state.threadId} not found`);
          const targetProvider = state.runtime && state.provider ? state.provider : thread.model.provider;
          this.#assertProviderAvailable(targetProvider);
          // The open session as it is: a running turn's session must not be swapped for the next turn's model.
          const runtime =
            state.runtime ?? (await this.#ensureSession(state, thread, thread.model, { authorize, readOnly }));
          if (this.#threads.get(state.threadId) !== state) throw new Error(`thread ${state.threadId} was deleted`);
          if (!this.#orchestrator.readModel.activeTurn(state.threadId)) this.#armIdle(state);
          resolve(runtime);
        } catch (error) {
          reject(error instanceof Error ? error : new Error(String(error)));
        }
      });
    });
  }

  // ---------- reacting to decisions ----------

  #react(event: OrchestrationEvent, authorize?: () => void, local?: CommittedLocalData): void {
    switch (event.type) {
      case "settings.changed": {
        const { settings, patch } = event.payload;
        for (const state of this.#threads.values()) {
          if (!settings.promptSuggestions || (state.provider && settings.disabledProviders.includes(state.provider))) {
            this.#clearPrediction(state);
          }
          if (
            (state.opening || state.runtime?.setPromptSuggestions) &&
            (!patch || patch.promptSuggestions !== undefined)
          ) {
            this.#enqueue(state, async () => {
              await state.runtime?.setPromptSuggestions?.(this.#orchestrator.readModel.settings().promptSuggestions);
            });
          }
        }
        return;
      }
      case "thread.modelSet":
      case "turn.undone": {
        const state = this.#threads.get(event.payload.threadId);
        if (state) this.#clearPrediction(state);
        return;
      }
      case "queue.added": {
        const { entry } = event.payload;
        const state = this.#threads.get(entry.threadId);
        if (state) this.#clearPrediction(state);
        if (authorize && entry.pausedAt === null) this.#state(entry.threadId).queueGrants.set(entry.id, authorize);
        return;
      }
      case "queue.edited": {
        const { threadId, entryId } = event.payload;
        if (authorize && this.#orchestrator.readModel.queueEntry(entryId)?.pausedAt === null) {
          this.#state(threadId).queueGrants.set(entryId, authorize);
        }
        return;
      }
      case "queue.resumed":
      case "queue.paused": {
        const { threadId, entryIds } = event.payload;
        const grants = this.#state(threadId).queueGrants;
        for (const id of entryIds) {
          if (event.type === "queue.resumed" && authorize) grants.set(id, authorize);
          else grants.delete(id);
        }
        return;
      }
      case "queue.removed":
        this.#threads.get(event.payload.threadId)?.queueGrants.delete(event.payload.entryId);
        return;
      case "turn.steered": {
        const state = this.#threads.get(event.payload.threadId);
        if (!state) return;
        state.queueGrants.delete(event.payload.message.id);
        const ref = event.payload.message.kind === "user_message" ? event.payload.message.questionReply : undefined;
        if (ref) {
          const binding = state.activeQuestions.get(ref.sourceItemId);
          if (binding) {
            const answered = this.#orchestrator.readModel.messageQuestionStates(
              event.payload.threadId,
              ref.sourceItemId,
            ).answered;
            const answeredIndices = [...answered].toSorted((a, b) => a - b);
            if (answeredIndices.length >= binding.questions.length) {
              state.activeQuestions.delete(ref.sourceItemId);
            } else {
              binding.answeredIndices = answeredIndices;
            }
            this.#emitSession(state);
          }
        }
        return;
      }
      case "turn.requested": {
        const { turn, message } = event.payload;
        const state = this.#state(turn.threadId);
        const grant = state.queueGrants.get(message.id) ?? authorize;
        state.queueGrants.delete(message.id);
        this.#clearIdle(state);
        this.#clearPrediction(state);
        this.#enqueue(state, () => this.#start(state, turn.id, grant));
        return;
      }
      case "turn.interruptRequested": {
        // Not queued behind the thread's other work: stop must work while a session is still opening (the
        // start then sees the request and does not run) or a provider call hangs.
        const state = this.#state(event.payload.threadId);
        let clearedQuestions = false;
        for (const [itemId, binding] of state.activeQuestions) {
          if (binding.turnId === event.payload.turnId) {
            state.activeQuestions.delete(itemId);
            clearedQuestions = true;
          }
        }
        if (clearedQuestions) this.#emitSession(state);
        this.#now(state, () => this.#interrupt(state, event.payload.turnId));
        return;
      }
      case "queue.steerRequested": {
        const state = this.#state(event.payload.threadId);
        const { entryId } = event.payload;
        if (authorize) state.queueGrants.set(entryId, authorize);
        // A later pause clears the runnable queue grant, but cannot release this pending steer.
        const grant = state.queueGrants.get(entryId);
        const questionPayload = local?.questionAnswers?.get(entryId);
        this.#enqueue(state, () => this.#steer(state, entryId, grant, questionPayload));
        return;
      }
      case "request.answered": {
        const { threadId, requestId, answer } = event.payload;
        this.#pausedByClients.delete(requestId);
        // Suco's own delegation approvals are executed inside the decider, never delivered to a provider.
        if (this.#orchestrator.readModel.request(requestId)?.request.kind === "delegation_approval") return;
        const state = this.#threads.get(threadId);
        // Single delivery entry point for all provider requests (never duplicated via outbox).
        const delivery = this.#respond(state, threadId, requestId, answer, event.commandId);
        this.#deliveries.set(requestId, delivery);
        const tracked = delivery
          .catch((error: unknown) => {
            this.#log(`answering request ${requestId} failed: ${errorText(error)}`);
          })
          .finally(() => {
            this.#inFlight.delete(tracked);
            queueMicrotask(() => {
              if (this.#deliveries.get(requestId) === delivery) this.#deliveries.delete(requestId);
            });
          });
        this.#inFlight.add(tracked);
        return;
      }
      case "thread.permissionModeSet": {
        const state = this.#threads.get(event.payload.threadId);
        if (!state?.runtime) return;
        const chosen = event.payload.permissionMode;
        this.#enqueue(state, async () => {
          // Superseded by a later change (or already applied by a turn start): sending it would loosen a
          // running Claude turn for a moment before the newer mode lands.
          if (this.#orchestrator.readModel.thread(state.threadId)?.permissionMode !== chosen) return;
          const mode = this.#modeFor(state.current ?? state.expecting?.turnId ?? state.starting, chosen);
          if (state.modeFor === mode && atLeastAsStrict(state.appliedMode, mode)) return;
          await this.#applyMode(state, mode);
          // A turn already with the provider still runs under a looser mode than the user just chose (refused,
          // or Codex, whose overrides wait for the next turn): stop it rather than let it go on. A turn not handed
          // over yet checks the mode itself before it starts.
          if (atLeastAsStrict(state.appliedMode, mode) || (!state.current && !state.expecting)) return;
          this.#log(`thread ${state.threadId}: ${mode} is not in effect for the running turn, stopping it`);
          // Only this turn: the tasks it delegated were allowed on their own and run on.
          this.#dispatch({
            type: "turn.interrupt",
            threadId: state.threadId,
            turnId: state.current ?? state.expecting!.turnId,
            withTasks: false,
          });
        });
        return;
      }
      case "turn.completed": {
        // The last other turn on a provider ended: stops waiting for its restart need not ask any more.
        for (const provider of new Set([...this.#stops.values()].map((stop) => stop.provider))) {
          if (provider) this.#background(() => this.#restartIfAlone(provider));
        }
        const state = this.#threads.get(event.payload.threadId);
        if (!state) return;
        const { turnId } = event.payload;
        this.#expireQuestions(state, (q) => q.turnId === turnId);
        // Ended without output: its package stays pending (the conversation is not resumed again).
        if (state.handoffAwaiting?.turnId === turnId) state.handoffAwaiting = null;
        if (state.current === turnId) state.current = null;
        if (state.expecting?.turnId === turnId) state.expecting = null;
        // What the next turn gets is now what is in effect.
        if (state.nextMode && state.appliedMode !== state.nextMode) {
          state.appliedMode = state.nextMode;
          this.#emitSession(state);
        }
        for (const [id, item] of state.live) if (item.turnId === turnId) state.live.delete(id);
        for (const id of state.segments.keys()) if (id.startsWith(`${turnId}:`)) state.segments.delete(id);
        if (state.stopTimer) clearTimeout(state.stopTimer);
        state.stopTimer = null;
        this.#armIdle(state);
        if (event.payload.status === "completed") this.#offerPrediction(state, turnId);
        return;
      }
      case "thread.archived": {
        const state = this.#threads.get(event.payload.threadId);
        if (state) {
          this.#clearPrediction(state);
          this.#armIdle(state, 0);
        }
        return;
      }
      case "thread.contextCleared": {
        // `/clear`: the open session is the old conversation. Closed before anything else runs on
        // the thread, so the next turn opens a new one (the binding to resume is gone).
        const state = this.#threads.get(event.payload.threadId);
        if (!state) return;
        this.#clearPrediction(state);
        const hadGoal = state.goal !== null || state.goalsByNative.size > 0;
        state.goal = null;
        state.goalNativeId = null;
        state.goalsByNative.clear();
        if (!state.runtime) {
          // One still opening resumes the old conversation: superseded, so it closes when it arrives.
          if (state.opening) {
            state.generation++;
            state.opening = false;
            state.provider = null;
            state.guestModel = null;
            this.#emitSession(state);
          } else if (hadGoal) {
            this.#emitSession(state);
          }
          return;
        }
        this.#clearIdle(state);
        const runtime = this.#detach(state).runtime;
        if (runtime) this.#enqueue(state, () => this.#close(state, runtime));
        return;
      }
      case "thread.rolledBack": {
        this.secretVault.clearThread(event.payload.threadId);
        this.#clearThreadPauses(event.payload.threadId);
        // A provider conversation the rollback cut or let go: the open session is on the old one, which
        // still holds the turns that went. Closed before anything else runs, so the next turn opens what is bound now.
        const state = this.#threads.get(event.payload.threadId);
        if (!state) return;
        this.#clearPrediction(state);
        const cut = new Set(event.payload.conversations.map((c) => c.from));
        for (const id of cut) state.goalsByNative.delete(id);
        const goalCleared = state.goalNativeId !== null && cut.has(state.goalNativeId);
        if (goalCleared) {
          state.goal = null;
          state.goalNativeId = null;
        }
        if (!state.runtime) {
          if (state.opening) {
            state.generation++;
            state.opening = false;
            state.provider = null;
            state.guestModel = null;
            this.#emitSession(state);
          } else if (goalCleared) {
            this.#emitSession(state);
          }
          return;
        }
        if (!cut.has(state.runtime.nativeThreadId)) {
          if (goalCleared) this.#emitSession(state);
          return;
        }
        this.#clearIdle(state);
        const runtime = this.#detach(state).runtime;
        if (runtime) this.#enqueue(state, () => this.#close(state, runtime));
        return;
      }
      case "thread.deleted": {
        const state = this.#threads.get(event.payload.threadId);
        this.secretVault.clearThread(event.payload.threadId);
        this.#clearThreadPauses(event.payload.threadId);
        if (!state) return;
        this.#clearTimers(state);
        // Detached right away so nothing else lands on it; closing stops the provider's running turn too.
        const runtime = this.#detach(state).runtime;
        this.#threads.delete(state.threadId);
        if (runtime) this.#now(state, () => this.#close(state, runtime));
        return;
      }
      default:
        return;
    }
  }

  async #start(state: ThreadState, turnId: string, authorize?: () => void): Promise<void> {
    try {
      await this.#startTurn(state, turnId, authorize);
    } finally {
      // A turn that ended without starting (stopped, failed) leaves an open session idle.
      if (!this.#stopped && !this.#orchestrator.readModel.activeTurn(state.threadId)) this.#armIdle(state);
    }
  }

  /** Read the turn's own grant even if a newer generation is already pending. */
  #modeFor(turnId: string | null, mode: PermissionMode): PermissionMode {
    const read = this.#orchestrator.readModel;
    const turn = turnId ? read.turn(turnId) : undefined;
    return turnPermission(read, mode, turn);
  }

  async #startTurn(state: ThreadState, turnId: string, authorize?: () => void): Promise<void> {
    const read = this.#orchestrator.readModel;
    /** Still the turn to start now? Re-checked after every await: stop, delete or a dropped session win. */
    const stillWanted = (generation?: number): boolean => {
      if (this.#stopped) return false;
      const turn = read.turn(turnId);
      if (!turn || turn.status !== "pending") return false;
      if (this.#stops.has(turnId)) return false; // past a plain stop: the stop machinery ends it
      if (turn.interruptRequestedAt !== null) {
        this.#complete(state, turnId, "interrupted", null);
        return false;
      }
      return generation === undefined || state.generation === generation;
    };
    if (!stillWanted()) return;
    const turn = read.turn(turnId)!;
    const thread = read.thread(turn.threadId);
    const message = read.turnInput(turnId);
    if (!thread || !message || message.kind !== "user_message") return;
    // A guest speaks in a provider conversation of its own, never the thread's. A side chat has
    // its temporary session only.
    const guest = turn.guest !== null && thread.origin !== "side";
    const checkExpectedPermission = () => {
      if (turn.expectedPermissionMode == null) return;
      const currentMode = read.thread(thread.id)?.permissionMode ?? thread.permissionMode;
      if (currentMode !== turn.expectedPermissionMode) {
        throw new Error(
          `permission_mode_changed: thread permissionMode is ${currentMode}, expected ${turn.expectedPermissionMode}`,
        );
      }
    };
    const incoming = message.session?.kind === "incoming" ? message.session : null;
    const text = incoming
      ? `Message from Suco session ${JSON.stringify(incoming.fromTitle)} (${incoming.fromId}). ${incoming.replyTo ? "This is a reply. Report back to the user; do not reply automatically." : "To answer, call thread_send once with replyTo " + JSON.stringify(message.id) + "."}\n\n${message.text}`
      : providerText(turn, message.text);
    // From here a failing session ends this turn even before the provider knows about it (session.failed).
    state.starting = turnId;
    try {
      authorize?.();
      checkExpectedPermission();
      const workspace = read.requireWorkspace(turn.workspaceId);
      if (
        workspace.environmentId !== this.#orchestrator.environmentId ||
        workspace.id !== thread.workspaceId ||
        workspace.version !== turn.workspaceVersion
      )
        throw new Error("turn workspace changed");
      await this.restoreGate.wait(workspace);
      const cwd = threadCwd(read, thread);
      if (this.#orchestrator.restorePlans.hasFrozen()) await this.#orchestrator.restorePlans.checkWriter(workspace);
      if (!stillWanted()) return;
      authorize?.();
      // Decided before the session opens: whether the conversation to resume can take the package at all.
      const carries = this.#providers.adapter(turn.model.provider)?.acceptsHandoff?.(text) !== false;
      // The retry sends the original input itself. Do not inject it and its refusal again as history.
      const retry = message.codexRetry;
      const beforeInput = retry?.before ?? message.ordinal;
      const fresh =
        retry?.mode === "fresh" || (carries && this.#outgrowsContext(state, thread, turn, beforeInput, text, cwd));
      const openOptions = {
        authorize,
        beforeNative: () => {
          if (!stillWanted()) throw new Error("turn cancelled while opening");
          checkExpectedPermission();
        },
        guest,
        fresh,
      };
      let runtime = await this.#ensureSession(state, thread, turn.model, openOptions);
      let generation = state.generation;
      authorize?.();
      // Before the provider can change anything. A checkpoint that cannot be saved does not hold the turn back:
      // undoing it is then unavailable (and says why).
      // Only a project's folder: a scratch folder may sit inside some repository that is not the user's work.
      if (this.#checkpoints && thread.projectId !== null) {
        // The files at the end of the thread's turns before are saved first: this turn's changes are never theirs.
        const before = [...this.#endSaves].filter(([id]) => read.turn(id)?.threadId === thread.id).map(([, s]) => s);
        await Promise.all(before);
        await this.#checkpoints
          .save(await this.#cwd(thread), turnId)
          .catch((error: unknown) => this.#log(`thread ${thread.id}: checkpoint before turn ${turnId} failed`, error));
      }
      // What the conversation has not seen of the thread goes with the message. Only this turn
      // runs on the thread, so what it is picked from cannot change before the message goes.
      // A child conversation started with its parent's summary takes it, once, with whatever of its own
      // the conversation has not seen.
      // The thread's own records then take half the turn's budget at most, the summary the rest.
      // A side chat's session is handed what it lacks of the main conversation instead (`sideContext`), once.
      // Recomputed whenever the start loop reopens the runtime (e.g. clearing an effort override mid-start)
      // so the handoff package and target conversation always match the live native session.
      const computeHandoff = (activeRuntime: SessionRuntime) => {
        const latestThread = read.thread(thread.id) ?? thread;
        const nextSideDue = latestThread.origin === "side" ? state.sideContext : null;
        const nextDue = carries
          ? latestThread.origin === "side"
            ? nextSideDue
            : this.#summaryDue(latestThread)
          : null;
        const budget = handoffBudget(text, guest ? GUEST_HANDOFF_BUDGET_TOKENS : HANDOFF_BUDGET_TOKENS);
        const own = carries
          ? this.#selectHandoff(
              latestThread.id,
              activeRuntime.nativeThreadId,
              beforeInput,
              text,
              cwd,
              nextDue ? budget / 2 : budget,
            )
          : null;
        return {
          sideDue: nextSideDue,
          handoff: nextDue ? this.#withParentSummary(nextDue, own, budget) : own,
          conversation: activeRuntime.nativeThreadId,
        };
      };
      let { sideDue, handoff, conversation: handoffConversation } = computeHandoff(runtime);
      const markHandoff = (step: "pending" | "confirmed" | "cleared"): boolean => {
        if (!handoff) return true;
        const { mode, included: records, omitted, tokens, after, through, fromParent } = handoff;
        return this.#dispatch({
          type: "turn.markHandoff",
          threadId: thread.id,
          turnId,
          conversation: handoffConversation,
          handoff:
            step === "cleared"
              ? null
              : { mode, records, omitted, tokens, after, through, uncertain: step === "pending", fromParent },
        });
      };
      let handedOver = false;
      let resolved = this.#resolveSelection(turn.model);
      let resetForClearEffort = false;
      const rawUserSkills =
        message.origin === "user" && message.skills?.length && text === message.text ? message.skills : undefined;
      let resolvedParts: InputPart<unknown>[] | undefined;
      let resolvedSkillKey: string | null = null;
      // Configure until a pass needs no await: the model (with current effort overrides), then the permission mode
      // (it may change while the model is being set, and must hold when the message goes), then a handoff the
      // provider takes ahead of the turn, and finally skill resolution (so any stop, permission change, or runtime
      // swap during async skill lookup is re-verified synchronously before setting `expecting` or delivering).
      for (;;) {
        if (!stillWanted(generation) || state.runtime !== runtime) return;
        authorize?.();
        resolved = this.#resolveSelection(turn.model);
        if (
          !resetForClearEffort &&
          state.appliedSelection !== null &&
          state.appliedSelection.effort !== null &&
          resolved.effort === null &&
          runtime.canClearEffort !== true
        ) {
          resetForClearEffort = true;
          runtime = await this.#ensureSession(state, thread, turn.model, openOptions);
          generation = state.generation;
          handedOver = false;
          resolvedSkillKey = null;
          ({ sideDue, handoff, conversation: handoffConversation } = computeHandoff(runtime));
          continue;
        }
        const selectionChanged =
          !isDeepStrictEqual(state.appliedSelection, resolved.applied) ||
          state.appliedEffortSource !== resolved.source ||
          (resolved.applied.provider === "codex" &&
            !isDeepStrictEqual(state.appliedEffortOverrides, resolved.overrides));
        if (selectionChanged) {
          await runtime.setModel(resolved.applied, {
            effortSource: resolved.source,
            effortOverrides: resolved.overrides,
          });
          state.selection = resolved.requested;
          state.appliedSelection = resolved.applied;
          state.appliedEffortSource = resolved.source;
          state.appliedEffortOverrides = resolved.overrides;
          continue;
        }
        checkExpectedPermission();
        const mode = this.#modeFor(turn.id, read.thread(thread.id)?.permissionMode ?? thread.permissionMode);
        if (state.modeFor !== mode) {
          // One attempt per mode: settled means the next turn runs under it or stricter; otherwise fail.
          await this.#applyMode(state, mode);
          if (state.modeFor !== mode) {
            throw new Error(`could not apply permission mode ${mode}: ${state.modeError ?? "refused by the provider"}`);
          }
          continue;
        }
        if (handoff && runtime.prepareHandoff && !handedOver) {
          // Pending before it goes, confirmed once the provider has it (kept even if the turn then fails), cleared
          // when refused. Left pending (no answer, the Host stopped, the confirmation not stored): the
          // conversation is never resumed again, so the package cannot land in it twice.
          if (!markHandoff("pending")) throw new Error("could not record the handoff package before handing it over");
          try {
            await runtime.prepareHandoff(handoff.package);
          } catch (error) {
            if (error instanceof HandoffDeliveryUnknown) {
              if (state.runtime === runtime) await this.#drop(state);
            } else markHandoff("cleared");
            throw error;
          }
          handedOver = true;
          if (sideDue && state.sideContext === sideDue) state.sideContext = null;
          if (!markHandoff("confirmed")) {
            if (state.runtime === runtime) await this.#drop(state);
            throw new Error("could not record the handoff package the provider took");
          }
          continue;
        }
        if (rawUserSkills && this.#providers.skills.has(turn.model.provider)) {
          const skillKey = `${turn.model.provider}\0${cwd}\0${runtime.nativeThreadId}`;
          if (resolvedSkillKey !== skillKey) {
            const skillResolution = await this.#providers.skillResolver.resolveMentions(
              turn.model.provider,
              { cwd, nativeThreadId: runtime.nativeThreadId, fresh: true },
              text,
              rawUserSkills,
            );
            if (!skillResolution.ok) throw new Error(skillResolution.error);
            resolvedParts = skillResolution.parts;
            resolvedSkillKey = skillKey;
            continue;
          }
        }
        break;
      }
      // Parallel edits its agent has not been told of go before the message, this once; the thread's
      // history keeps the user's words only. Read and marked with no await before the message goes.
      const reminder = this.#conflictReminder(thread.id, turnId, message.text);
      // The turn runs under what the provider said the next turn gets.
      state.appliedMode = state.nextMode;
      state.expecting = {
        turnId,
        messageId: message.id,
        appliedEffort: resolved.effort,
        effortSource: resolved.source,
      };
      const inlineHandoff = !handedOver ? handoff : null;
      const inline = inlineHandoff !== null;
      // Same steps for a package that goes with the message; no await between this and the hand-over.
      if (inline && !markHandoff("pending"))
        throw new Error("could not record the handoff package before handing it over");
      // In the provider's input queue is not yet in its conversation: confirmed by the turn's first output, which
      // may come before startTurn returns.
      if (inline) state.handoffAwaiting = { turnId, confirm: () => markHandoff("confirmed") };
      try {
        // Adapters can yield during preparation. Recheck at their actual delivery boundary
        // even for internal turns with no issuing device.
        const checkDelivery = () => {
          authorize?.();
          checkExpectedPermission();
          threadCwd(read, thread);
        };
        checkDelivery();
        await runtime.startTurn(
          {
            inputId: message.id,
            text,
            origin: message.origin,
            ...(rawUserSkills ? { skills: rawUserSkills } : {}),
            ...(resolvedParts ? { parts: resolvedParts } : {}),
            ...(reminder !== null ? { conflictReminder: reminder } : {}),
            attachments: this.#turnAttachments(message.resources),
            ...(inlineHandoff ? { handoff: inlineHandoff.package } : {}),
          },
          checkDelivery,
        );
      } catch (error) {
        if (state.handoffAwaiting?.turnId === turnId) state.handoffAwaiting = null;
        if (inline && !(error instanceof TurnDeliveryUnknown)) markHandoff("cleared");
        throw error;
      }
      if (inline && sideDue && state.sideContext === sideDue) state.sideContext = null;
    } catch (error) {
      // No answer to the start: the provider may be running the turn, so it ends only once a forced stop made sure
      // it is not. Stopped meanwhile: the stop's deadline goes on to force it (its late events
      // still map). Otherwise forced at once, and it then ends as failed with this error.
      if (error instanceof TurnDeliveryUnknown && !this.#stops.has(turnId)) {
        // The turn already ended (its events came before the late timeout): nothing to make sure of.
        if (this.#orchestrator.readModel.activeTurn(state.threadId)?.id !== turnId) {
          this.#log(`starting turn ${turnId}: no answer in time, but it already ended`, error);
          return;
        }
        this.#log(`starting turn ${turnId}: no answer from the provider, making sure it does not run`, error);
        if (state.stopTimer !== null) return;
        const provider = state.provider;
        const dropped = this.#detach(state);
        this.#settleSteers(state, dropped.steers);
        this.#now(state, () =>
          this.#forceStop(state, turnId, provider, dropped.runtime, this.#redactError(state, errorText(error), error)),
        );
        return;
      }
      if (state.expecting?.turnId === turnId) state.expecting = null;
      this.#log(`starting turn ${turnId} failed`, error);
      // Past a plain stop (a restart failed its opening session on purpose, or it waits for one): the stop
      // machinery ends the turn, not this.
      if (!this.#stops.has(turnId)) this.#complete(state, turnId, "failed", errorText(error), error);
    } finally {
      if (state.starting === turnId) state.starting = null;
    }
  }

  /**
   * The handoff for a turn whose message has `ordinal`, to the provider conversation `conversation` (`null`: one
   * not started yet): the records of the current context (after any `/clear`) before the message that it has not
   * seen. `null`: nothing to hand off.
   */
  #selectHandoff(
    threadId: string,
    conversation: string | null,
    ordinal: number,
    text: string,
    cwd: string,
    budget: number = handoffBudget(text),
  ): HandoffPlan | null {
    const read = this.#orchestrator.readModel;
    const start = read.contextStart(threadId);
    if (start >= ordinal) return null;
    const source = read.handoffSource(threadId, conversation, start - 1, ordinal, HANDOFF_SOURCE_LIMIT);
    this.#orchestrator.resources.validate(source.items);
    const selection = selectHandoff(handoffRecords(source, cwd), budget, source.older);
    if (!selection) return null;
    const seen = conversation !== null && read.conversationSeen(threadId, conversation, start);
    return { ...selection, mode: seen ? "delta" : "full", after: start - 1, through: ordinal - 1, fromParent: false };
  }

  /**
   * The package for the first turn that can take one in a child conversation started with its parent's summary
   * (`Thread.parentSummaryThrough`, until a turn took it): the parent's records in that range, picked as a handoff is,
   * ahead of `own` (what the conversation has not seen of the thread itself, a failed first turn's message say), both
   * within the turn's one budget. The summary covers none of the thread's own positions, so the thread's later
   * handoffs never pack it again. Without a summary due (started blank, taken, cleared, the parent gone or with
   * nothing to pass on): `own`.
   */
  #withParentSummary(due: SummaryDue, own: HandoffPlan | null, budget: number): HandoffPlan | null {
    const read = this.#orchestrator.readModel;
    const { parent, after, through } = due;
    const found = read.handoffSource(parent.id, due.conversation ?? null, after, through + 1, HANDOFF_SOURCE_LIMIT);
    const running = due.runningTurnId ?? null;
    const source =
      running === null
        ? found
        : {
            ...found,
            items: found.items.filter((i) => i.turnId !== running || i.kind === "user_message"),
            requests: found.requests.filter((r) => r.turnId !== running),
            errors: found.errors.filter((e) => e.turn.id !== running),
          };
    this.#orchestrator.resources.validate(source.items);
    const records = handoffRecords(source, this.#cwdPath(parent), { threadId: parent.id });
    // What `own` takes in the package (its header is left out there, so this is at most what it takes), with room for
    // the line between them; the summary gets the rest of the turn's budget and of the byte limit.
    const encoder = new TextEncoder();
    const ownText = own ? `${renderHandoff(own.package)}\n\n${OWN_RECORDS_HEADER}\n\n` : "";
    const summary = selectHandoff(
      records,
      budget - estimateTokens(ownText) - (own ? MERGE_SLACK_TOKENS : 0),
      source.older,
      due.header ?? parentHeader(parent),
      HANDOFF_MAX_BYTES - encoder.encode(ownText).length,
    );
    // Nothing of it fits: it waits for a turn with more room.
    if (!summary || summary.included === 0) return own;
    const pkg = own
      ? {
          header: summary.package.header,
          records: [
            ...summary.package.records,
            { role: "user" as const, text: summary.package.footer },
            { role: "user" as const, text: OWN_RECORDS_HEADER },
            ...own.package.records,
          ],
          footer: own.package.footer,
        }
      : summary.package;
    return {
      ...(own ?? { mode: "full" as const, after: 0, through: 0 }),
      package: pkg,
      included: (own?.included ?? 0) + summary.included,
      omitted: (own?.omitted ?? 0) + summary.omitted,
      tokens: estimateTokens(renderHandoff(pkg)),
      fromParent: true,
    };
  }

  /**
   * The parent summary a child conversation still has to take (`Thread.parentSummaryThrough`): none when started
   * blank, already taken, cleared, its parent gone, or its range not known (a thread from before migration 18 kept
   * where the summary starts: never sent, rather than one reaching back past the parent's `/clear`).
   */
  #summaryDue(thread: Thread): SummaryDue | null {
    const read = this.#orchestrator.readModel;
    const { parentSummaryThrough: through, parentSummaryAfter: after } = thread;
    const parent = thread.parentThreadId === null ? undefined : read.thread(thread.parentThreadId);
    if (through === null || after === null || !parent || read.parentSummaryTaken(thread.id)) return null;
    return { parent, after, through };
  }

  /** The provider conversation took a package without confirming it (`HandoffDeliveryUnknown`): not resumed. */
  #untrusted(threadId: string, provider: ProviderId, guestModel: string | null): boolean {
    const read = this.#orchestrator.readModel;
    const conversation = read.nativeThreadId(threadId, provider, guestModel);
    return conversation !== undefined && read.handoffUncertain(threadId, conversation);
  }

  /**
   * Whether the conversation to resume would not hold its handoff: its context, as its last turn left it, plus
   * the package passes most of the window. Then a new conversation gets the whole thread instead.
   */
  #outgrowsContext(
    state: ThreadState,
    thread: Thread,
    turn: Turn,
    ordinal: number,
    text: string,
    cwd: string,
  ): boolean {
    const { provider } = turn.model;
    const guestModel = turn.guest ? turn.model.model : null;
    const read = this.#orchestrator.readModel;
    // The open session's conversation, or the one to resume: either may have a backlog to take (a slash command
    // went without its package).
    const conversation =
      state.runtime && state.provider === provider && state.guestModel === guestModel
        ? state.runtime.nativeThreadId
        : read.nativeThreadId(thread.id, provider, guestModel);
    if (!conversation) return false;
    // That conversation's own use: a guest's small one says nothing about the thread's main one, nor the reverse.
    // A model of the same provider set since runs on in it with the window the provider reports (no table of our own).
    const use = read.lastContextUse(thread.id, conversation);
    if (!use) return false;
    const isGuest = turn.guest !== null && thread.origin !== "side";
    const budget = handoffBudget(text, isGuest ? GUEST_HANDOFF_BUDGET_TOKENS : HANDOFF_BUDGET_TOKENS);
    const delta = this.#selectHandoff(thread.id, conversation, ordinal, text, cwd, budget);
    if (!delta || delta.mode !== "delta") return false;
    const outgrows = use.tokens + delta.tokens > use.window * CONTEXT_FILL_LIMIT;
    if (outgrows) this.#log(`thread ${thread.id}: the ${provider} conversation would overflow, starting a new one`);
    return outgrows;
  }

  #resolveSelection(selection: ModelSelection): {
    requested: ModelSelection;
    applied: ModelSelection;
    effort: Effort | null;
    source: EffortSource;
    overrides: Readonly<Record<string, Effort>>;
  } {
    const overrides = this.#orchestrator.readModel.settings().effortOverrides;
    const modelInfo = this.#providers.snapshot(selection.provider)?.models?.find((m) => m.id === selection.model);
    const { effort, source } = resolveExecutionEffort({
      explicit: selection.effort,
      modelKnown: modelInfo !== undefined,
      provider: selection.provider,
      model: selection.model,
      resolvedModel: modelInfo?.resolvedModel,
      efforts: modelInfo?.efforts ?? [],
      defaultEffort: modelInfo?.defaultEffort ?? null,
      defaultEffortSource: modelInfo?.defaultEffortSource ?? null,
      overrides,
    });
    return {
      requested: selection,
      applied: { ...selection, effort },
      effort,
      source,
      overrides,
    };
  }

  async #ensureSession(
    state: ThreadState,
    thread: Thread,
    selection: ModelSelection,
    options: {
      fresh?: boolean;
      guest?: boolean;
      authorize?: () => void;
      beforeNative?: () => void;
      readOnly?: boolean;
    } = {},
  ): Promise<SessionRuntime> {
    this.#assertProviderAvailable(selection.provider);
    const initialResolved = this.#resolveSelection(selection);
    // A guest's conversation is its own per model; the thread's own is one per provider, whatever model it runs.
    const guestModel = options.guest === true ? selection.model : null;
    // A conversation that may hold a package twice is never used again, whichever way it would be.
    const fresh = options.fresh === true || this.#untrusted(thread.id, selection.provider, guestModel);
    const readOnlyCodex = options.readOnly && selection.provider === "codex";
    if (readOnlyCodex && fresh) throw new Error("cannot inspect MCP status after an unconfirmed Codex handoff");
    if (state.runtime && state.provider === selection.provider && state.guestModel === guestModel) {
      const avoid = this.#orchestrator.readModel.handoffUncertain(thread.id, state.runtime.nativeThreadId);
      const mustResetToClearEffort =
        !options.readOnly &&
        state.appliedSelection !== null &&
        state.appliedSelection.effort !== null &&
        initialResolved.effort === null &&
        state.runtime.canClearEffort !== true;
      if (!fresh && !avoid && !mustResetToClearEffort) return state.runtime;
    }
    // A different provider or conversation (the thread's own or a guest's), or a new one: the open session goes.
    options.authorize?.();
    if (state.runtime) await this.#drop(state);
    options.authorize?.();
    const adapter = this.#providers.adapter(selection.provider);
    if (!adapter) throw new Error(`provider ${selection.provider} is not configured on this Host`);
    // Bound before any await: deleting the thread (or dropping its session) meanwhile cancels this open.
    const before = state.generation;
    const cancelled = () => state.generation !== before || this.#threads.get(state.threadId) !== state;
    let snapshot = this.#providers.snapshot(selection.provider);
    if (snapshot?.status.state === "checking") snapshot = await this.#providers.refresh(selection.provider);
    if (snapshot && snapshot.status.state !== "ready") {
      throw new Error(`${selection.provider} is not ready: ${describeStatus(snapshot.status)}`);
    }
    if (cancelled()) throw new Error("the session was closed while opening");
    options.authorize?.();
    // Re-resolve after any catalog refresh above so `openSession` receives freshly discovered defaults.
    const resolved = this.#resolveSelection(selection);
    const generation = ++state.generation;
    // A side chat is never resumed: each session is a temporary fork (or a new temporary conversation).
    const side = thread.origin === "side" ? this.#sideSession(thread, selection, state.sideFork === "failed") : null;
    const resume =
      fresh || side
        ? null
        : (this.#orchestrator.readModel.nativeThreadId(thread.id, selection.provider, guestModel) ?? null);
    if (readOnlyCodex && !side && !resume && this.#orchestrator.readModel.thread(thread.id)?.archivedAt !== null)
      throw new Error("cannot open a new Codex conversation for an archived session");
    state.opening = true;
    state.provider = selection.provider;
    state.guestModel = guestModel;
    // Live goal always tracks the main conversation (never a guest runtime) so display and `/goal` RPCs stay aligned.
    if (guestModel === null) {
      state.goalNativeId = resume;
      state.goal = resume ? (state.goalsByNative.get(resume) ?? null) : null;
    }
    this.#emitSession(state);
    try {
      const openingMode = this.#modeFor(state.starting, thread.permissionMode);
      const cwd = await this.#cwd(thread).then((dir) => {
        if (this.#stopped || state.generation !== generation) throw new Error("the session was closed while opening");
        return dir;
      });
      const open = (resumeId: string | null, sideInput: SideSessionInput | null = side?.input ?? null) => {
        // Re-check immediately before every `adapter.openSession` (after async `#cwd` mkdir and on fallback retries) (R1-3).
        this.#assertProviderAvailable(selection.provider);
        options.authorize?.();
        // Each attempt has its own identity, including retries within the same generation.
        const binding = randomUUID();
        state.runtimeInstanceId = binding;
        return adapter.openSession({
          threadId: thread.id,
          cwd,
          resume: resumeId,
          readOnly: options.readOnly,
          promptSuggestions: this.#orchestrator.readModel.settings().promptSuggestions,
          authorizeNative: () => {
            options.authorize?.();
            options.beforeNative?.();
            this.#assertProviderAvailable(selection.provider);
            if (this.#stopped || state.generation !== generation || this.#threads.get(thread.id) !== state)
              throw new Error("the session was closed while opening");
          },
          selection: resolved.applied,
          effortSource: resolved.source,
          effortOverrides: resolved.overrides,
          permissionMode: openingMode,
          currentPermissionMode: () => {
            if (this.#stopped || state.generation !== generation || state.runtimeInstanceId !== binding) return null;
            const latest = this.#orchestrator.readModel.thread(thread.id);
            if (!latest) return null;
            return this.#modeFor(state.current ?? state.expecting?.turnId ?? state.starting, latest.permissionMode);
          },
          // A side chat delegates nothing: no Suco server.
          suco: side ? null : (this.#sucoServer?.(thread, guestModel === null ? null : selection) ?? null),
          ...(sideInput ? { side: sideInput } : {}),
          onEvent: (event) => {
            if (state.generation !== generation || state.runtimeInstanceId !== binding) return;
            if (state.held) {
              // Record overlap right when the provider starts a next turn during `#saveEnd`, before a forced stop can
              // discard `held`, and drop the end ref so restarts do not blame the earlier turn for its writes.
              if (event.type === "turn.started" && state.heldTurnId !== null) {
                this.#markOverlapped(state.threadId, state.heldTurnId);
              }
              state.held.push(event);
            } else this.#onHarnessEvent(state, event);
          },
        });
      };
      const runtime = await open(resume).catch((error: unknown) => {
        // A transport or archive recovery failure must not silently replace the native history.
        if (readOnlyCodex || (selection.provider === "codex" && !(error instanceof ResumeUnavailable))) throw error;
        // A side chat's fork failed (the main conversation gone, the provider refused): a new temporary conversation,
        // handed the main conversation as it was when the side chat opened.
        if (side?.input.mainNativeId && side.fallback && state.generation === generation) {
          this.#log(
            `side chat ${thread.id}: cannot fork the ${selection.provider} conversation, starting a new one`,
            error,
          );
          const { context, preface } = side.fallback;
          side.context = context;
          side.forked = false;
          return open(null, { mainNativeId: null, preface, pendingMessage: null });
        }
        // The old conversation is gone: a new one, which the turn's handoff then gives the whole thread.
        if (!(error instanceof ResumeUnavailable) || resume === null || state.generation !== generation) throw error;
        this.#log(
          `thread ${thread.id}: cannot resume ${selection.provider} conversation ${resume}, starting a new one`,
          error,
        );
        return open(null);
      });
      // A status read cannot replace a binding that changed during the open, or bind a new thread
      // to an archived session (which would immediately schedule a native archive).
      if (readOnlyCodex && !side) {
        const read = this.#orchestrator.readModel;
        const bound = read.nativeThreadId(thread.id, selection.provider, guestModel) ?? null;
        const canBind = resume ? runtime.nativeThreadId === resume : read.thread(thread.id)?.archivedAt === null;
        if (bound !== resume || !canBind) {
          await runtime.close();
          throw new Error("cannot replace the Codex conversation while inspecting MCP status");
        }
      }
      if (
        state.generation !== generation ||
        this.#stopped ||
        this.#providers.isDisabled(selection.provider) ||
        this.#providers.isUpdating(selection.provider)
      ) {
        await runtime.close().catch((error: unknown) => this.#log("closing a superseded session failed", error));
        this.#assertProviderAvailable(selection.provider);
        throw new Error("the session was closed while opening");
      }
      // An interrupt can land while thread/start is in flight, before there is a runtime to stop.
      if (options.authorize || options.beforeNative) {
        try {
          options.authorize?.();
          options.beforeNative?.();
        } catch (error) {
          await runtime
            .close()
            .catch((closeErr: unknown) => this.#log("closing an unauthorized session failed", closeErr));
          throw error;
        }
      }
      state.runtime = runtime;
      state.selection = resolved.requested;
      state.appliedSelection = resolved.applied;
      state.appliedEffortSource = resolved.source;
      state.appliedEffortOverrides = resolved.overrides;
      state.appliedMode = openingMode;
      state.nextMode = openingMode;
      state.modeFor = openingMode;
      state.modeError = null;
      if (guestModel === null && state.goalNativeId !== runtime.nativeThreadId) {
        state.goalNativeId = runtime.nativeThreadId;
        state.goal = state.goalsByNative.get(runtime.nativeThreadId) ?? null;
      }
      state.sideContext = side?.context ?? null;
      if (side) state.sideFork = side.forked ? "open" : state.sideFork === "failed" ? "failed" : null;
      // A side chat's temporary conversation cannot be resumed after its session: never bound.
      if (!side) {
        this.#dispatch({
          type: "thread.bindNative",
          threadId: thread.id,
          provider: selection.provider,
          nativeThreadId: runtime.nativeThreadId,
          guestModel,
        });
      }
      return runtime;
    } catch (error) {
      if (state.generation === generation) {
        state.runtimeInstanceId = null;
        state.provider = null;
        state.guestModel = null;
      }
      throw error;
    } finally {
      if (state.generation === generation) state.opening = false;
      this.#emitSession(state);
    }
  }

  /**
   * How a side chat's next session opens: a temporary fork of its main conversation as it is now, when
   * the main conversation runs on this provider with a conversation of its own, the side chat has no record that fork
   * lacks and no fork of it failed (`noFork`); else a new temporary conversation, handed the main conversation as it was
   * when the side chat opened (`fallback`, also when the fork fails: its preface tells of the main turn running then)
   * and, as for any turn, the side chat's own records. `context`: what of the main conversation the session is handed
   * (a fork only what its conversation has not seen, usually nothing).
   */
  #sideSession(
    thread: Thread,
    selection: ModelSelection,
    noFork: boolean,
  ): {
    input: SideSessionInput;
    context: SummaryDue | null;
    fallback: { context: SummaryDue; preface: string } | null;
    forked: boolean;
  } {
    const read = this.#orchestrator.readModel;
    const main = thread.parentThreadId === null ? undefined : read.thread(thread.parentThreadId);
    const anchor = read.sideAnchor(thread.id);
    const readOnly = thread.permissionMode === "plan";
    // As the side chat opened: the main conversation since then is none of a new temporary conversation's business.
    const anchored = sidePreface({
      readOnly,
      running: anchor?.mainTurnRunning
        ? { prompt: anchor.mainRunningPrompt, partial: anchor.mainRunningPartial ?? "" }
        : null,
    });
    if (!main) {
      return {
        input: { mainNativeId: null, preface: anchored, pendingMessage: null },
        context: null,
        fallback: null,
        forked: false,
      };
    }
    const now = read.nextItemOrdinal(main.id) - 1;
    const through = Math.min(anchor?.throughOrdinal ?? now, now);
    const currentAfter = main.contextClearPending ? now : read.contextStart(main.id) - 1;
    // The main conversation as it was then: its context then (a `/clear` since takes nothing away), up to
    // the anchor, a turn running then by its messages only (the preface has what it had replied).
    const fallback = {
      context: {
        parent: main,
        // Even a legacy anchor with `contextAfter: null` keeps pre-`/clear` history by looking up contextStart at `through`.
        after: Math.min(anchor?.contextAfter ?? read.contextStart(main.id, through) - 1, through),
        through,
        conversation: null,
        header: sideHeader(main),
        runningTurnId: anchor?.runningTurnId ?? null,
      },
      preface: anchored,
    };
    const ownBefore = read.turnsFrom(thread.id).some((t) => t.startedAt !== null);
    const active = read.activeTurn(main.id);
    const currentRunningReply = active ? this.runningReply(main.id, active.id) : undefined;
    // A fork has the main conversation as it is now: only while that is still what the side chat branched from.
    const moved = anchor !== null && sideAnchorMoved(read, main.id, anchor, currentRunningReply);
    const mainNativeId =
      main.model.provider === selection.provider && !ownBefore && !main.contextClearPending && !noFork && !moved
        ? (read.nativeThreadId(main.id, selection.provider) ?? null)
        : null;
    if (mainNativeId === null) {
      return {
        input: { mainNativeId: null, preface: anchored, pendingMessage: null },
        context: fallback.context,
        fallback: null,
        forked: false,
      };
    }
    const input = active ? read.turnInput(active.id) : undefined;
    const running = input?.kind === "user_message" ? input.text : null;
    // Keep the fork preface strictly bound to the saved anchor snapshot when present (never leak post-anchor output).
    const preface =
      anchor !== null
        ? anchored
        : sidePreface({
            readOnly,
            running: active ? { prompt: running, partial: currentRunningReply ?? "" } : null,
          });
    return {
      input: {
        mainNativeId,
        preface,
        // Only a turn the provider has: a pending one's message is unseen by the fork, and handed over (`context`).
        pendingMessage: active?.status === "running" ? running : null,
        pendingMessageId: active?.status === "running" && input ? input.id : null,
      },
      context: {
        parent: main,
        after: currentAfter,
        through: now,
        conversation: mainNativeId,
        header: sideHeader(main),
      },
      fallback,
      forked: true,
    };
  }

  /**
   * Combined reply snapshot of a running turn: already-recorded assistant replies (e.g. paragraphs before a tool call)
   * followed by any unrecorded live streaming text, deduped by item id.
   */
  runningReply(threadId: string, turnId: string): string {
    const liveById = new Map<string, string>();
    for (const item of this.#threads.get(threadId)?.live.values() ?? []) {
      if (item.turnId === turnId && item.kind === "assistant_message" && item.text !== "") {
        liveById.set(item.itemId, item.text);
      }
    }
    const parts: string[] = [];
    for (const r of this.#orchestrator.readModel.turnAssistantReplies(turnId)) {
      // Streaming items are pre-recorded with empty text to hold their ordinal; prefer recorded text once completed.
      const text = r.text !== "" ? r.text : (liveById.get(r.id) ?? "");
      liveById.delete(r.id);
      if (text !== "") parts.push(text);
    }
    for (const text of liveById.values()) parts.push(text);
    return parts.join("\n");
  }

  /**
   * Opens a side chat's session ahead of its first message (a Claude CLI takes seconds to start), forking
   * the main conversation as it is now. A failure is only logged: the first message opens one again.
   */
  prewarmSide(threadId: string, authorize?: () => void): void {
    const thread = this.#orchestrator.readModel.thread(threadId);
    if (!thread || thread.origin !== "side") return;
    const state = this.#state(threadId);
    void this.#openForThread(state, authorize).catch((error: unknown) =>
      this.#log(`side chat ${threadId}: opening its session ahead failed`, error),
    );
  }

  /**
   * A side chat just became the child conversation `threadId` ("转为子会话"): its session opens on the copy
   * of the main conversation it holds, and a provider that takes history ahead of a turn (Codex `thread/inject_items`)
   * is handed what the copy lacks (the side chat's records, the main turn that ran when it opened) now; another
   * provider takes them with the first message. Called right after the promotion: what it hands over is what the
   * thread held then; once a message for the child came meanwhile, its turn hands everything over instead. Never
   * throws: whatever was not handed over goes with the first turn.
   */
  async handOffPromoted(threadId: string, authorize?: () => void): Promise<void> {
    const read = this.#orchestrator.readModel;
    const thread = read.thread(threadId);
    if (!thread || read.nativeThreadId(threadId, thread.model.provider) === undefined) return;
    const last = read.turnsFrom(threadId).at(-1);
    const before = read.nextItemOrdinal(threadId);
    if (!last) return;
    await this.exclusive(threadId, async () => {
      const current = read.thread(threadId);
      if (!current || read.activeTurn(threadId)) return;
      const state = this.#state(threadId);
      authorize?.();
      const runtime = await this.#ensureSession(state, current, current.model, { authorize });
      if (read.activeTurn(threadId)) return;
      this.#armIdle(state);
      if (!runtime.prepareHandoff || read.turnsFrom(threadId).at(-1)?.id !== last.id) return;
      const conversation = runtime.nativeThreadId;
      const handoff = this.#selectHandoff(threadId, conversation, before, "", this.#cwdPath(current));
      if (!handoff) return;
      const { mode, included: records, omitted, tokens, after, through } = handoff;
      const mark = (step: "pending" | "confirmed") =>
        this.#dispatch({
          type: "turn.markHandoff",
          threadId,
          turnId: last.id,
          conversation,
          handoff: { mode, records, omitted, tokens, after, through, uncertain: step === "pending", fromParent: false },
        });
      // Pending first, so a package that may have landed is never handed to it again. Not cleared when refused: the
      // mark gives the turn this conversation, which would count the records as seen; left pending instead, the copy
      // is not resumed again and the first message starts a new conversation with the whole thread.
      authorize?.();
      if (!mark("pending")) return;
      try {
        authorize?.();
        await runtime.prepareHandoff(handoff.package);
      } catch (error) {
        if (state.runtime === runtime) await this.#drop(state);
        throw error;
      }
      if (!mark("confirmed") && state.runtime === runtime) await this.#drop(state);
    }).catch((error: unknown) => this.#log(`thread ${threadId}: handing the side chat's records over failed`, error));
  }

  #turnAttachments(resources: readonly ResourceRef[]): TurnAttachment[] {
    return resources.map((ref) => this.#visual.attachment(ref));
  }

  /** Runs `work` in the thread's chain, so no turn of the thread starts meanwhile (undoing a turn's files). */
  exclusive<T>(threadId: string, work: () => Promise<T>): Promise<T> {
    const state = this.#state(threadId);
    return new Promise<T>((resolve, reject) => {
      if (this.#stopped) reject(new Error("the Host is stopping"));
      this.#enqueue(state, () => work().then(resolve, reject));
    });
  }

  /** Where the thread's provider works: its project's folder, or a scratch folder of its own (created here). */
  workingDirectory(thread: Thread): Promise<string> {
    return this.#cwd(thread);
  }

  async #cwd(thread: Thread): Promise<string> {
    const dir = this.#cwdPath(thread);
    const workspace = this.#orchestrator.readModel.requireWorkspace(thread.workspaceId);
    if (workspace.kind === "scratch") {
      if (this.#stopped) throw new Error("the Host is stopping");
      const creating = mkdir(dir, { recursive: true });
      this.#scratchCreates.add(creating);
      try {
        await creating;
        this.#orchestrator.resources.workspaceFiles.observe(workspace);
      } finally {
        this.#scratchCreates.delete(creating);
      }
    }
    return dir;
  }

  /** Where `#cwd` puts the thread, without creating anything. */
  #cwdPath(thread: Thread): string {
    return threadCwd(this.#orchestrator.readModel, thread);
  }

  workingPath(thread: Pick<Thread, "workspaceId">): string {
    return threadCwd(this.#orchestrator.readModel, thread);
  }

  async #interrupt(state: ThreadState, turnId: string): Promise<void> {
    const turn = this.#orchestrator.readModel.turn(turnId);
    if (!turn || (turn.status !== "pending" && turn.status !== "running")) return;
    // Already past a plain stop: a forced stop, a restart or a retry ends it.
    if (this.#stops.has(turnId)) return;
    const runtime = state.runtime;
    if (!runtime || (state.current !== turnId && state.expecting?.turnId !== turnId)) {
      // Nothing runs at the provider for this turn yet (still opening, or start failed): the start sees the
      // stop and does not run.
      return this.#complete(state, turnId, "interrupted", null);
    }
    // Armed before asking the provider: the deadline counts from the user's stop, not from the reply.
    const generation = state.generation;
    if (state.stopTimer) clearTimeout(state.stopTimer);
    state.stopTimer = setTimeout(() => {
      state.stopTimer = null;
      this.#log(`turn ${turnId}: no confirmation ${this.#interruptTimeoutMs} ms after stop, stopping it by force`);
      this.#forceNow(state, turnId, generation);
    }, this.#interruptTimeoutMs);
    state.stopTimer.unref();
    // Not awaited: the timer above handles a provider that never answers, and nothing waits on this call.
    runtime.interruptTurn().catch((error: unknown) => this.#log(`interrupting turn ${turnId} failed`, error));
  }

  /** Stops the turn by force now, unless it already ended or is past a plain stop. */
  #forceNow(state: ThreadState, turnId: string, generation: number): void {
    const still = this.#orchestrator.readModel.turn(turnId);
    if (!still || (still.status !== "pending" && still.status !== "running") || this.#stops.has(turnId)) return;
    // Detach first: ending the turn may start the next one, which must get a fresh session.
    const provider = state.provider;
    const dropped = state.generation === generation ? this.#detach(state) : null;
    if (dropped) this.#settleSteers(state, dropped.steers);
    this.#now(state, () => this.#forceStop(state, turnId, provider, dropped?.runtime ?? null));
  }

  /**
   * "Force stop": the thread's running turn is stopped by force at once, without waiting out the
   * provider's confirmation; a turn not stopped yet is stopped as a plain stop would (its queue pauses) first.
   * The caller then waits with `stopTurns` and decides on a restart as for a delete.
   */
  forceStopNow(threadId: string, turnId: string): void {
    const turn = this.#orchestrator.readModel.activeTurn(threadId);
    if (!turn || turn.id !== turnId || this.#stops.has(turn.id)) return;
    if (turn.interruptRequestedAt === null) this.#dispatch({ type: "turn.interrupt", threadId, turnId });
    const state = this.#threads.get(threadId);
    // No session (never opened, or already detached): the plain stop above ends the turn.
    if (!state) return;
    if (state.stopTimer) clearTimeout(state.stopTimer);
    state.stopTimer = null;
    this.#forceNow(state, turn.id, state.generation);
  }

  /**
   * A stop must take effect. Claude's session is its own CLI, ended with its commands; Codex's commands
   * are ended and the turn checked with Codex, and when that cannot make sure, its shared app-server is
   * restarted: at once when nothing else runs on it, otherwise once the user agrees (`restartProvider`).
   */
  async #forceStop(
    state: ThreadState,
    turnId: string,
    provider: ProviderId | null,
    runtime: SessionRuntime | null,
    failure: string | null = null,
  ): Promise<void> {
    if (this.#stopped) return; // the next Host start ends the turn (host.recover)
    const redactedFailure = this.#redactError(state, failure);
    const stop: StopState = { threadId: state.threadId, provider, phase: "forcing", runtime, failure: redactedFailure };
    this.#stops.set(turnId, stop);
    this.#emitStop(state.threadId);
    let result: ForceStopResult | "failed" = "stopped";
    if (runtime) {
      try {
        result = await withTimeout(runtime.forceStop(), FORCE_STOP_TIMEOUT_MS);
      } catch (error) {
        this.#log(`forcing turn ${turnId} to stop failed`, error);
        result = provider && this.#providers.adapter(provider)?.restart ? "restart" : "failed";
      }
    }
    // A restart meanwhile took the turn over (and ended it), or the Host is stopping: this result is stale.
    if (this.#stops.get(turnId) !== stop || this.#stopped) return;
    if (result === "stopped") {
      this.#stops.delete(turnId);
      return this.#endStopped(state, turnId, stop);
    }
    if (result === "failed" || !provider) {
      // Not ended: its processes may be running. It stays active, so nothing deletes it, until a retry works.
      stop.phase = "failed";
      this.#blocked(state.threadId);
      return;
    }
    stop.phase = "restart";
    this.#blocked(state.threadId);
    try {
      await this.#restartIfAlone(provider);
    } catch (error) {
      this.#log(`restarting ${provider} failed`, error);
    }
  }

  /** Ends a turn its forced stop or a restart made sure of. */
  #endStopped(state: ThreadState, turnId: string, stop: StopState): void {
    this.#emitStop(state.threadId);
    if (stop.failure !== null) return this.#complete(state, turnId, "failed", stop.failure);
    this.#complete(state, turnId, "interrupted", stop.phase === "held" ? PROVIDER_RESTARTED : FORCE_STOPPED);
  }

  async #steer(
    state: ThreadState,
    messageId: string,
    authorize?: () => void,
    questionPayload?: readonly ResolvedMessageQuestionAnswer[],
  ): Promise<void> {
    const read = this.#orchestrator.readModel;
    const entry = read.queueEntry(messageId);
    if (!entry?.steering) return;
    const runtime = state.runtime;
    const active = read.activeTurn(entry.threadId);
    const questionRef = entry.questionReply;
    try {
      if (!runtime?.steerTurn || !active || (state.current !== active.id && state.expecting?.turnId !== active.id)) {
        throw new SteerRejected();
      }
      // Only into a turn of the same speaker (the thread's own model, or the same guest): the turn may have changed
      // since the steer was decided (one the provider adopted), and a message never goes to a model not meant for it.
      if (speaker(entry.guest) !== speaker(active.guest)) throw new SteerRejected();
      const binding = questionRef ? this.#deliverableQuestionBinding(state, questionRef.sourceItemId, active) : null;
      if (questionRef && (!questionPayload || questionPayload.length === 0 || !binding)) {
        throw new SteerRejected("question is no longer active for delivery");
      }
      const checkDelivery = () => {
        const current = read.queueEntry(messageId);
        const latestTurn = read.activeTurn(entry.threadId);
        const latestThread = read.thread(entry.threadId);
        if (
          !current?.steering ||
          current.pausedAt !== null ||
          !latestTurn ||
          latestTurn.id !== active.id ||
          latestTurn.interruptRequestedAt !== null ||
          !latestThread ||
          latestThread.archivedAt !== null ||
          (current.expectedPermissionMode != null && latestThread.permissionMode !== current.expectedPermissionMode) ||
          (questionRef &&
            ((latestTurn.expectedPermissionMode != null &&
              latestThread.permissionMode !== latestTurn.expectedPermissionMode) ||
              state.runtime !== runtime ||
              this.#deliverableQuestionBinding(state, questionRef.sourceItemId, latestTurn, binding!) === null))
        ) {
          throw new SteerRejected();
        }
        try {
          if (questionRef) this.#assertProviderAvailable(active.model.provider);
          authorize?.();
          threadCwd(read, active);
        } catch (error) {
          // No provider input was sent. Preserve the grant on the queued message for any automatic start.
          throw new SteerRejected(this.#redactError(state, errorText(error), error) ?? undefined);
        }
      };
      checkDelivery();
      let resolvedSteerParts = undefined;
      if (
        !questionRef &&
        entry.origin === "user" &&
        entry.skills?.length &&
        this.#providers.skills.has(active.model.provider)
      ) {
        const cwd = threadCwd(read, active);
        let resolved;
        try {
          resolved = await this.#providers.skillResolver.resolveMentions(
            active.model.provider,
            { cwd, nativeThreadId: runtime.nativeThreadId, fresh: true },
            entry.text,
            entry.skills,
          );
        } catch (error) {
          throw new SteerRejected(this.#redactError(state, errorText(error), error) ?? undefined, "skill_check_failed");
        }
        if (!resolved.ok) {
          throw new SteerRejected(resolved.error, resolved.failureKind);
        }
        resolvedSteerParts = resolved.parts;
        checkDelivery();
      }
      // Targeted question steers stay outside `steersSent` so ordinary `#armSteerSettle` timers never race their RPC.
      if (questionRef && binding) {
        state.questionSteers.set(entry.id, {
          nativeTurnId: binding.nativeTurnId,
          turnId: active.id,
          inFlight: true,
          expired: false,
        });
      } else {
        state.steersSent.add(entry.id);
        state.steerTurns.set(entry.id, active.id);
      }
      try {
        await runtime.steerTurn(
          {
            inputId: entry.id,
            text: entry.text,
            origin: entry.origin,
            ...(!questionRef && entry.origin === "user" && entry.skills?.length ? { skills: entry.skills } : {}),
            ...(resolvedSteerParts ? { parts: resolvedSteerParts } : {}),
            attachments: questionRef ? [] : this.#turnAttachments(entry.resources),
            ...(questionRef && binding && questionPayload
              ? {
                  messageQuestionReply: {
                    targetNativeTurnId: binding.nativeTurnId,
                    targetNativeItemId: binding.nativeItemId,
                    answers: questionPayload,
                  },
                }
              : {}),
          },
          checkDelivery,
        );
      } finally {
        const pendingQuestion = questionRef ? state.questionSteers.get(entry.id) : undefined;
        if (pendingQuestion) pendingQuestion.inFlight = false;
      }
      const pendingQuestion = questionRef ? state.questionSteers.get(entry.id) : undefined;
      if (pendingQuestion?.expired) {
        state.questionSteers.delete(entry.id);
        this.#settleSteers(state, [entry.id]);
      }
    } catch (error) {
      if (questionRef) {
        state.questionSteers.delete(entry.id);
      } else {
        state.steersSent.delete(entry.id);
        state.steerTurns.delete(entry.id);
      }
      if (error instanceof SteerRejected) {
        this.#dispatch({
          type: "queue.markSteerFailed",
          threadId: entry.threadId,
          messageId,
          ...(error.pauseReason ? { pauseReason: error.pauseReason } : {}),
        });
      } else {
        // A timeout or a broken session: the provider may have taken it. Sending it again could repeat it.
        this.#log(`steering with ${messageId} failed`, error);
        this.#dispatch({ type: "queue.markSteerUncertain", threadId: entry.threadId, messageId });
      }
    }
  }

  ownsRequest(threadId: string, requestId: string, binding: string | null): boolean {
    const state = this.#threads.get(threadId);
    const native = state?.nativeRequests.get(requestId);
    return Boolean(
      binding &&
      state?.runtime &&
      state.runtimeInstanceId === binding &&
      native &&
      state.requestsByNative.get(native) === requestId,
    );
  }

  /** Awaits the in-flight provider delivery started when `request.answered` committed, surfacing write errors. */
  async awaitRequestDelivery(requestId: string): Promise<void> {
    const pending = this.#deliveries.get(requestId);
    if (!pending) return;
    this.#deliveries.delete(requestId);
    await pending;
  }

  /** Pauses a non-blocking request's Host auto-resolve countdown for `clientId` (idempotent). */
  pauseAutoResolve(threadId: string, requestId: string, clientId: string): boolean {
    const state = this.#threads.get(threadId);
    const nativeId = state?.nativeRequests.get(requestId);
    if (!state?.runtime?.pauseRequestAutoResolve || !nativeId) return false;
    const req = this.#orchestrator.readModel.request(requestId);
    if (!req || req.threadId !== threadId || req.status !== "pending") return false;
    let entry = this.#pausedByClients.get(requestId);
    if (entry) {
      entry.clients.add(clientId);
      return true;
    }
    const paused = state.runtime.pauseRequestAutoResolve(nativeId);
    if (!paused) return false;
    entry = { threadId, clients: new Set([clientId]) };
    this.#pausedByClients.set(requestId, entry);
    return true;
  }

  /** Resumes any non-blocking auto-resolve countdown whose last pausing client connection just closed. */
  onClientDisconnected(clientId: string): void {
    for (const [requestId, entry] of this.#pausedByClients) {
      if (!entry.clients.delete(clientId) || entry.clients.size > 0) continue;
      this.#pausedByClients.delete(requestId);
      const state = this.#threads.get(entry.threadId);
      const nativeId = state?.nativeRequests.get(requestId);
      if (state?.runtime?.resumeRequestAutoResolve && nativeId) {
        state.runtime.resumeRequestAutoResolve(nativeId);
      }
    }
  }

  #clearThreadPauses(threadId: string): void {
    for (const [requestId, entry] of this.#pausedByClients) {
      if (entry.threadId === threadId) this.#pausedByClients.delete(requestId);
    }
  }

  async #respond(
    state: ThreadState | undefined,
    threadId: string,
    requestId: string,
    answer: RuntimeAnswer,
    commandId: string | null,
  ): Promise<void> {
    const recordDelivery = (status: "delivered" | "failed" | "uncertain"): void => {
      if (commandId) {
        try {
          this.#orchestrator.setReceiptDelivery(commandId, status);
        } catch (error) {
          this.#log(`recording receipt delivery ${status} for ${requestId} failed: ${errorText(error)}`);
        }
      }
      if (this.#stopped) return;
      const ok = this.#dispatch({ type: "request.markDelivery", threadId, requestId, status });
      if (!ok) {
        this.#log(`recording projection delivery ${status} for ${requestId} was skipped or failed`);
      }
    };
    let effective = answer;
    if (hasRedactedSecretAnswer(answer)) {
      const secret = this.secretVault.take(requestId, commandId);
      if (!secret) {
        recordDelivery("failed");
        throw new RequestDeliveryError(
          "failed",
          `secret answer for request ${requestId} is unavailable in memory and will not be resent`,
        );
      }
      effective = secret;
    }
    const native = state?.nativeRequests.get(requestId);
    if (
      !state ||
      !native ||
      !state.runtime ||
      !this.ownsRequest(threadId, requestId, this.#orchestrator.readModel.request(requestId)?.runtimeInstanceId ?? null)
    ) {
      recordDelivery("failed");
      throw new RequestDeliveryError(
        "failed",
        `answer to request ${requestId} could not be delivered: its session is gone`,
      );
    }
    state.nativeRequests.delete(requestId);
    state.requestsByNative.delete(native);
    try {
      await state.runtime.respondToRequest(native, effective);
      recordDelivery("delivered");
    } catch (error) {
      if (error instanceof RequestDeliveryError) {
        recordDelivery(error.state);
        const message = this.#redactError(state, error.message, error) ?? error.message;
        if (message !== error.message) throw new RequestDeliveryError(error.state, message, { cause: error });
        throw error;
      }
      recordDelivery("uncertain");
      const message = this.#redactError(state, errorText(error), error) ?? errorText(error);
      throw new RequestDeliveryError("uncertain", message, { cause: error });
    }
  }

  /**
   * Asks the provider for `mode` once. Afterwards `appliedMode` is what the running (or an immediate) turn has,
   * `nextMode` what the next turn gets, and `modeFor` is `mode` when that next turn runs under it or something
   * stricter (a stricter fallback, or a refused loosening that leaves the stricter mode in place); otherwise
   * `null`, and the next turn must not start.
   */
  async #applyMode(state: ThreadState, mode: PermissionMode): Promise<void> {
    if (!state.runtime) return;
    try {
      const { current, next } = await state.runtime.setPermissionMode(mode);
      state.appliedMode = current;
      state.nextMode = next;
      state.modeError = null;
      if (next !== mode) this.#log(`thread ${state.threadId}: ${mode} not available, using ${next}`);
    } catch (error) {
      state.modeError = this.#redactError(state, errorText(error), error);
      this.#log(`setting permission mode ${mode} failed`, error);
    }
    state.modeFor = atLeastAsStrict(state.nextMode, mode) ? mode : null;
    this.#emitSession(state);
  }

  // ---------- what the provider reports ----------

  #onHarnessEvent(state: ThreadState, event: HarnessEvent): void {
    const threadId = state.threadId;
    const awaiting = state.handoffAwaiting;
    if (awaiting && "turnId" in event && event.turnId !== null && event.type !== "turn.started") {
      const produced =
        event.type === "turn.completed"
          ? event.status === "completed"
          : event.type !== "turn.nativeEnded" &&
            event.type !== "input.steered" &&
            event.type !== "input.steerRejected" &&
            event.type !== "request.opened";
      const eventTurnId =
        event.type === "checklist.updated"
          ? state.abandoned.includes(event.turnId)
            ? null
            : (state.turnsByNative.get(event.turnId) ?? null)
          : this.#turnOf(state, event.turnId);
      if (produced && eventTurnId === awaiting.turnId) {
        state.handoffAwaiting = null;
        awaiting.confirm();
      }
    }
    switch (event.type) {
      case "turn.started": {
        const expected = state.expecting;
        if (expected && (event.inputIds.length === 0 || event.inputIds.includes(expected.messageId))) {
          state.expecting = null;
          state.current = expected.turnId;
          state.turnsByNative.set(event.turnId, expected.turnId);
          this.#expireQuestions(state, (q) => q.nativeTurnId !== event.turnId);
          const confirmed = state.runtime?.resolvedEffort?.();
          const appliedEffort = confirmed ? confirmed.effort : expected.appliedEffort;
          const effortSource = confirmed ? confirmed.source : expected.effortSource;
          this.#dispatch({
            type: "turn.markStarted",
            threadId,
            turnId: expected.turnId,
            nativeTurnId: event.turnId,
            conversation: state.runtime?.nativeThreadId ?? null,
            appliedEffort,
            effortSource,
          });
          // A stop that came before the provider had a turn id (Codex) could not reach it: deliver it now.
          if (this.#orchestrator.readModel.turn(expected.turnId)?.interruptRequestedAt != null) {
            const runtime = state.runtime;
            if (runtime) {
              this.#now(state, () =>
                runtime.interruptTurn().catch((error: unknown) => this.#log("late interrupt failed", error)),
              );
            }
          }
          return;
        }
        // A turn we did not start: a steer that landed just after the previous turn ended. It becomes a new turn,
        // or part of the turn the Host started meanwhile.
        for (const id of event.inputIds) {
          state.steersSent.delete(id);
          state.steerTurns.delete(id);
        }
        const model = state.selection ?? this.#orchestrator.readModel.thread(threadId)?.model;
        if (event.inputIds.length > 0 && model) {
          const adoptedEffort =
            state.runtime?.resolvedEffort?.() ??
            (state.appliedEffortSource !== null
              ? { effort: state.appliedSelection?.effort ?? null, source: state.appliedEffortSource }
              : null);
          this.#dispatch({
            type: "turn.adopt",
            threadId,
            turnId: this.#newId(),
            nativeTurnId: event.turnId,
            messageIds: event.inputIds,
            model,
            conversation: state.runtime?.nativeThreadId ?? null,
            ...(adoptedEffort ? { appliedEffort: adoptedEffort.effort, effortSource: adoptedEffort.source } : {}),
          });
        }
        const active = this.#orchestrator.readModel.activeTurn(threadId);
        if (active) {
          state.current = active.id;
          state.turnsByNative.set(event.turnId, active.id);
          this.#expireQuestions(state, (q) => q.nativeTurnId !== event.turnId);
        }
        return;
      }
      case "turn.nativeEnded": {
        if (state.abandoned.includes(event.turnId)) return;
        this.#expireQuestions(state, (q) => q.nativeTurnId === event.turnId);
        return;
      }
      case "turn.completed": {
        const turnId = this.#turnOf(state, event.turnId);
        if (!turnId) return;
        this.#expireQuestions(state, (q) => q.nativeTurnId === event.turnId || q.turnId === turnId);
        state.turnsByNative.delete(event.turnId);
        const complete = () => {
          this.#dispatch({
            type: "turn.markCompleted",
            threadId,
            turnId,
            status: event.status,
            error: this.#redactError(state, event.error),
            usage: event.usage,
            nativeAnchor: event.anchor ?? null,
          });
          // A steer the provider accepted but never confirmed blocks the queue (it might still start a turn):
          // give it a moment, then let the user decide.
          if (state.steersSent.size > 0) this.#armSteerSettle(state);
        };
        // A turn in a project ends once its files are saved: nobody woken by its end (a task's requester, the next
        // turn) can write in between.
        const saving = this.#saveEnd(threadId, turnId);
        if (!saving) {
          complete();
          return;
        }
        // What the provider says next (a turn it starts for a message that just missed this one) waits: it is about
        // the next turn, which must not be taken for this one while this one is still active.
        const held: HarnessEvent[] = [];
        state.held = held;
        state.heldTurnId = turnId;
        // Tracked like other work in flight (`idle`), and done even while stopping: the turn must end.
        const done = saving.then(async () => {
          // Wait for any overlapped end ref to be dropped before marking the turn completed (so a restart cannot see it).
          if (this.#overlapped.has(turnId)) await this.endSaved(turnId);
          // Detached meanwhile (a forced stop ended the turn, a new session may be holding its own): nothing of
          // this session is left to complete or replay.
          if (state.held !== held) return;
          state.held = null;
          state.heldTurnId = null;
          complete();
          while (held.length > 0 && state.held === null) this.#onHarnessEvent(state, held.shift()!);
          // Another scoped turn ended among them and holds again: the rest go before what it holds, in its own
          // queue (its save knows that one).
          if (state.held !== null) (state.held as HarnessEvent[]).unshift(...held);
        });
        this.#inFlight.add(done);
        void done.finally(() => this.#inFlight.delete(done));
        return;
      }
      case "message.delta":
        return this.#delta(state, event.turnId, event.itemId, "assistant_message", event.text, event.phase);
      case "reasoning.delta":
        return this.#delta(state, event.turnId, event.itemId, "reasoning", event.text);
      case "tool.output.delta":
        return this.#delta(state, event.turnId, event.itemId, "tool_output", event.text);
      case "message.completed": {
        const blocks = capBlocks(event.blocks);
        return this.#record(state, event.turnId, event.itemId, {
          kind: "assistant_message",
          text: capText(event.text),
          ...(event.phase ? { phase: event.phase } : {}),
          ...(blocks ? { blocks } : {}),
          ...(event.questions?.length ? { questions: event.questions } : {}),
        });
      }
      case "reasoning.completed":
        return this.#record(state, event.turnId, event.itemId, {
          kind: "reasoning",
          text: capText(event.text),
        });
      case "tool.started":
        if (this.#handleAsyncSubAgentTerminal(state, event.turnId, event.tool, false)) return;
        return this.#record(state, event.turnId, event.itemId, {
          kind: "tool_call",
          tool: capTool(event.tool),
          status: "running",
          output: null,
        });
      case "tool.completed": {
        if (this.#handleAsyncSubAgentTerminal(state, event.turnId, event.tool, true)) return;
        const keep = event.tool.kind === "mcp" && event.tool.server === "suco" ? null : this.#keepToolImage;
        const turnId = this.#turnOf(state, event.turnId);
        const images =
          keep && turnId
            ? (event.images ?? [])
                .slice(0, TOOL_IMAGES_MAX)
                .flatMap((image, i) => keep(image, i, { threadId, turnId }) ?? [])
            : [];
        return this.#record(state, event.turnId, event.itemId, {
          kind: "tool_call",
          tool: capTool(event.tool),
          status: event.status,
          output: event.output === null ? null : tail(event.output),
          ...(images.length > 0 ? { resources: images } : {}),
        });
      }
      case "input.steered": {
        // The confirmation may come after its turn ended (the native turn's mapping is gone by then): fall back to
        // the turn the steer was sent into. Forget the steer only once the confirmation is committed.
        if (state.abandoned.includes(event.turnId)) return;
        const pendingQuestion = state.questionSteers.get(event.inputId);
        if (pendingQuestion && pendingQuestion.nativeTurnId !== event.turnId) return;
        const turnId =
          pendingQuestion?.turnId ??
          state.turnsByNative.get(event.turnId) ??
          state.steerTurns.get(event.inputId) ??
          this.#turnOf(state, event.turnId);
        if (turnId && this.#dispatch({ type: "turn.markSteered", threadId, turnId, messageId: event.inputId })) {
          state.steersSent.delete(event.inputId);
          state.steerTurns.delete(event.inputId);
          state.questionSteers.delete(event.inputId);
          this.#splitAtSteer(state, turnId);
        }
        return;
      }
      case "input.steerRejected": {
        if (state.abandoned.includes(event.turnId)) return;
        state.steersSent.delete(event.inputId);
        state.steerTurns.delete(event.inputId);
        state.questionSteers.delete(event.inputId);
        this.#dispatch({ type: "queue.markSteerFailed", threadId, messageId: event.inputId });
        return;
      }
      case "request.opened": {
        if (!state.runtimeInstanceId) return;
        const previous = state.requestsByNative.get(event.requestId);
        if (previous) {
          state.nativeRequests.delete(previous);
          this.#dispatch({ type: "request.markCancelled", threadId, requestId: previous });
        }
        const requestId = this.#newId();
        state.requestsByNative.set(event.requestId, requestId);
        state.nativeRequests.set(requestId, event.requestId);
        this.#clearIdle(state);
        this.#dispatch({
          type: "request.record",
          runtimeInstanceId: state.runtimeInstanceId,
          threadId,
          turnId: (event.turnId && this.#turnOf(state, event.turnId)) ?? state.current,
          requestId,
          request: capRequest(event.request, state.appliedMode),
        });
        return;
      }
      case "request.resolved": {
        const requestId = state.requestsByNative.get(event.requestId);
        if (!requestId) return;
        state.requestsByNative.delete(event.requestId);
        state.nativeRequests.delete(requestId);
        this.secretVault.clearRequest(requestId);
        this.#pausedByClients.delete(requestId);
        // A no-op when the user answered it; otherwise the provider withdrew it (or Host auto-resolve expired it).
        this.#dispatch({
          type: "request.markCancelled",
          threadId,
          requestId,
          ...(event.status ? { status: event.status } : {}),
        });
        return;
      }
      case "mcp.updated":
        state.mcpServers = event.servers;
        this.#emitSession(state);
        return;
      case "commands.updated":
        if (state.provider) state.commandNames = { provider: state.provider, names: event.names };
        this.#emitSession(state);
        return;
      case "plugins.updated":
        if (state.provider) state.plugins = { provider: state.provider, list: event.plugins };
        this.#emitSession(state);
        return;
      case "mcp.loginCompleted":
        this.#emit({
          type: "live.mcpLogin",
          result: { threadId, server: event.server, success: event.success, error: event.error },
        });
        return;
      case "goal.updated": {
        if (state.guestModel !== null) return;
        const provider = state.provider;
        const nativeId = state.runtime?.nativeThreadId ?? state.goalNativeId;
        const next = event.goal && provider ? { ...event.goal, provider } : null;
        if (nativeId) {
          if (next) state.goalsByNative.set(nativeId, next);
          else state.goalsByNative.delete(nativeId);
        }
        state.goalNativeId = nativeId;
        state.goal = next;
        this.#emitSession(state);
        return;
      }
      case "checklist.updated": {
        // Require an established native -> Suco turn binding (covers `/goal` multi-turn merges too)
        // without falling back to another turn that is only just starting (`state.expecting`).
        if (state.abandoned.includes(event.turnId)) return;
        const turnId = state.turnsByNative.get(event.turnId);
        if (!turnId) return;
        this.#dispatch({
          type: "turn.setChecklist",
          threadId,
          turnId,
          steps: event.steps,
          explanation: event.explanation,
        });
        return;
      }
      case "prompt.suggested": {
        if (!state.prediction || state.runtime?.predictPrompt) return;
        state.suggestion = { turnId: state.prediction.turnId, text: event.text };
        state.prediction = undefined;
        this.#emitSession(state);
        return;
      }
      case "session.failed": {
        this.#log(`thread ${threadId}: session failed: ${event.message}`);
        if (state.sideFork === "open") state.sideFork = "failed";
        const turnId = state.current ?? state.expecting?.turnId ?? state.starting;
        const { steers } = this.#detach(state);
        if (turnId) this.#complete(state, turnId, "failed", event.message);
        this.#settleSteers(state, steers);
        return;
      }
      default:
        return;
    }
  }

  /**
   * Handles async sub-agent terminal notifications (`collab_completed` / `collab_interrupted`) that arrive
   * after their originating parent turn has already ended: updates the originating turn's existing `spawn_agent`
   * item in place (preserving its ordinal so conversation chronology is never disrupted) and never falls back to
   * a newer active turn. Returns `true` when the event was intercepted (updated or safely dropped).
   */
  #handleAsyncSubAgentTerminal(
    state: ThreadState,
    nativeTurnId: string,
    tool: ToolCall,
    applyUpdate: boolean,
  ): boolean {
    if (tool.kind !== "other" || (tool.name !== "collab_completed" && tool.name !== "collab_interrupted")) {
      return false;
    }
    if (state.turnsByNative.has(nativeTurnId)) return false;
    if (!applyUpdate || !nativeTurnId || state.abandoned.includes(nativeTurnId)) return true;
    const originTurn = this.#orchestrator.readModel.turnByNativeId(state.threadId, nativeTurnId);
    if (!originTurn) return true;
    const update = extractCodexAsyncTerminalUpdate(tool.name, tool.input);
    if (!update) return true;

    for (const item of this.#orchestrator.readModel.turnToolItems(originTurn.id)) {
      if (item.tool.kind !== "other" || item.tool.name !== "spawn_agent") continue;
      const mergedInput = mergeCodexAgentStateIntoSpawnInput(item.tool.input, update, Date.now());
      if (!mergedInput) continue;
      const updatedTool: ToolCall = { ...item.tool, input: mergedInput };
      this.#dispatch({
        type: "item.record",
        threadId: state.threadId,
        turnId: originTurn.id,
        itemId: item.id,
        content: {
          kind: "tool_call",
          tool: capTool(updatedTool),
          status: item.status,
          output: item.output,
          ...(item.resources ? { resources: item.resources } : {}),
        },
      });
    }
    return true;
  }

  #turnOf(state: ThreadState, nativeTurnId: string): string | null {
    if (state.abandoned.includes(nativeTurnId)) return null;
    return state.turnsByNative.get(nativeTurnId) ?? state.current ?? state.expecting?.turnId ?? null;
  }

  #delta(
    state: ThreadState,
    nativeTurnId: string,
    nativeItemId: string,
    kind: LiveItemKind,
    text: string,
    phase?: AssistantMessagePhase,
  ): void {
    const turnId = this.#turnOf(state, nativeTurnId);
    if (!turnId || text.length === 0) return;
    const first = itemIdFor(turnId, nativeItemId);
    const segment = kind === "tool_output" ? undefined : state.segments.get(first);
    if (segment?.done) return;
    const itemId = segment?.itemId ?? first;
    const clean = toWellFormedText(text);
    const existing = state.live.get(itemId);
    const resolvedPhase = kind === "assistant_message" ? (phase ?? existing?.phase) : undefined;
    // Recorded empty when it starts, so it keeps its place in the thread: a message steered in while it streams
    // comes after it, also once the history is read back. Its text comes when it completes.
    if (!existing && kind !== "tool_output" && !this.#orchestrator.readModel.item(itemId)) {
      this.#dispatch({
        type: "item.record",
        threadId: state.threadId,
        turnId,
        itemId,
        content:
          kind === "assistant_message" && resolvedPhase
            ? { kind: "assistant_message", text: "", phase: resolvedPhase }
            : { kind, text: "" },
      });
    }
    const combined = (existing?.text ?? "") + clean;
    const limit = kind === "tool_output" ? LIVE_TOOL_OUTPUT_LIMIT : ITEM_TEXT_MAX_LENGTH;
    state.live.set(itemId, {
      threadId: state.threadId,
      turnId,
      itemId,
      kind,
      text: combined.length > limit ? combined.slice(-limit) : combined,
      ...(resolvedPhase ? { phase: resolvedPhase } : {}),
      truncated: (existing?.truncated ?? false) || combined.length > limit,
    });
    this.#emit({
      type: "live.delta",
      delta: {
        threadId: state.threadId,
        turnId,
        itemId,
        kind,
        text: clean,
        ...(resolvedPhase ? { phase: resolvedPhase } : {}),
      },
      isFirstDelta: existing === undefined,
    });
  }

  #record(
    state: ThreadState,
    nativeTurnId: string,
    nativeItemId: string,
    content: Extract<Command, { type: "item.record" }>["content"],
  ): void {
    const turnId = this.#turnOf(state, nativeTurnId);
    if (!turnId) return;
    const first = itemIdFor(turnId, nativeItemId);
    const segment = content.kind === "tool_call" ? undefined : state.segments.get(first);
    if (segment && content.kind !== "tool_call") {
      // Split by a steer: each part holds what streamed into it, as the user saw it. The provider's full text is
      // not cut up to match: it can join the parts differently (Codex puts line breaks between summary parts).
      if (segment.done) return;
      segment.done = true;
      const live = state.live.get(segment.itemId);
      state.live.delete(segment.itemId);
      const phase = content.kind === "assistant_message" ? content.phase : undefined;
      const blocks = content.kind === "assistant_message" ? content.blocks : undefined;
      const questions = content.kind === "assistant_message" ? content.questions : undefined;
      if (phase) {
        for (const prevId of segment.recordedIds) {
          const prev = this.#orchestrator.readModel.item(prevId);
          if (prev?.kind === "assistant_message" && prev.phase !== phase) {
            this.#dispatch({
              type: "item.record",
              threadId: state.threadId,
              turnId,
              itemId: prevId,
              content: {
                kind: "assistant_message",
                text: prev.text,
                phase,
                ...(prev.blocks ? { blocks: prev.blocks } : {}),
                ...(prev.questions ? { questions: prev.questions } : {}),
              },
            });
          }
        }
      }
      if (!live && !blocks?.length && !questions?.length && !this.#orchestrator.readModel.item(segment.itemId)) return;
      const segmentedContent: Extract<Command, { type: "item.record" }>["content"] =
        content.kind === "assistant_message"
          ? {
              kind: "assistant_message",
              text: live ? streamedText(live) : "",
              ...(phase ? { phase } : {}),
              ...(blocks ? { blocks } : {}),
              ...(questions ? { questions } : {}),
            }
          : { kind: content.kind, text: live ? streamedText(live) : "" };
      if (
        this.#dispatch({
          type: "item.record",
          threadId: state.threadId,
          turnId,
          itemId: segment.itemId,
          content: segmentedContent,
        })
      ) {
        this.#registerActiveQuestions(state, turnId, segment.itemId, nativeTurnId, nativeItemId, segmentedContent);
      }
      return;
    }
    if (content.kind !== "tool_call" || content.status !== "running") state.live.delete(first);
    // Observe the destination before yielding to outbox work. A later lookup of the same
    // spelling cannot prove where a removed or replaced symlink used to point.
    let physicalKeys: string[] | undefined;
    let fileVersions: string[] | undefined;
    if (
      content.kind === "tool_call" &&
      content.status === "completed" &&
      content.tool.kind === "file_change" &&
      content.tool.changes.length <= FILE_TOUCHES_MAX
    ) {
      try {
        const read = this.#orchestrator.readModel;
        const turn = read.turn(turnId);
        if (turn) {
          const checkout = resolveCheckout(read.requireWorkspace(turn.workspaceId));
          const paths = content.tool.changes.map(({ change, path }) => {
            const full = resolvePath(checkout.workspaceRoot.realpath, path);
            // A missing non-deletion or a vanished parent cannot establish a historical destination.
            realpathSync.native(change === "delete" ? dirname(full) : full);
            return full;
          });
          physicalKeys = fileKeys(checkout, paths).map((k) => k.physicalKey);
          fileVersions = paths.map(fileVersion);
        }
      } catch (error) {
        this.#log(`turn ${turnId}: unable to establish tool file identities`, error);
      }
    }
    if (
      this.#dispatch({
        type: "item.record",
        threadId: state.threadId,
        turnId,
        itemId: first,
        content,
        ...(physicalKeys ? { physicalKeys } : {}),
        ...(fileVersions ? { fileVersions } : {}),
      })
    ) {
      this.#registerActiveQuestions(state, turnId, first, nativeTurnId, nativeItemId, content);
    }
  }

  #registerActiveQuestions(
    state: ThreadState,
    turnId: string,
    itemId: string,
    nativeTurnId: string,
    nativeItemId: string,
    content: Extract<Command, { type: "item.record" }>["content"],
  ): void {
    if (content.kind !== "assistant_message" || !content.questions || content.questions.length === 0) return;
    if (!nativeTurnId || !nativeItemId || !state.runtime?.steerTurn || !state.runtimeInstanceId || !state.provider) {
      return;
    }
    if (state.current !== turnId || state.turnsByNative.get(nativeTurnId) !== turnId) return;
    const turn = this.#orchestrator.readModel.turn(turnId);
    if (!turn || turn.status !== "running" || turn.interruptRequestedAt !== null) return;
    const item = this.#orchestrator.readModel.item(itemId);
    if (!item || item.kind !== "assistant_message" || !item.questions || item.questions.length === 0) return;
    const answered = this.#orchestrator.readModel.messageQuestionStates(state.threadId, itemId).answered;
    const answeredIndices = [...answered].toSorted((a, b) => a - b);
    if (answeredIndices.length >= item.questions.length) return;
    state.activeQuestions.set(itemId, {
      sourceItemId: itemId,
      turnId,
      ordinal: item.ordinal,
      nativeTurnId,
      nativeItemId,
      runtimeInstanceId: state.runtimeInstanceId,
      provider: state.provider,
      guestModel: state.guestModel,
      questions: item.questions,
      answeredIndices,
    });
    this.#emitSession(state);
  }

  #expireQuestions(state: ThreadState, match: (q: { nativeTurnId: string; turnId: string }) => boolean): void {
    let changed = false;
    for (const [itemId, binding] of state.activeQuestions) {
      if (match(binding)) {
        state.activeQuestions.delete(itemId);
        changed = true;
      }
    }
    const toSettle: string[] = [];
    for (const [messageId, pending] of state.questionSteers) {
      if (!match(pending)) continue;
      if (pending.inFlight) {
        pending.expired = true;
      } else {
        state.questionSteers.delete(messageId);
        toSettle.push(messageId);
      }
    }
    if (changed) this.#emitSession(state);
    if (toSettle.length > 0) this.#settleSteers(state, toSettle);
  }

  /**
   * A steer was confirmed: replies and reasonings of its turn still streaming keep what they have so far, recorded
   * now, and what the provider sends after goes to a new item, recorded (with its place) when its text starts, so
   * it comes after the steered message (甲, the steer, 乙).
   */
  #splitAtSteer(state: ThreadState, turnId: string): void {
    const firstOf = new Map([...state.segments].map(([first, segment]) => [segment.itemId, first]));
    for (const [itemId, item] of state.live) {
      if (item.turnId !== turnId || item.kind === "tool_output") continue;
      const recorded = this.#dispatch({
        type: "item.record",
        threadId: state.threadId,
        turnId,
        itemId,
        content:
          item.kind === "assistant_message" && item.phase
            ? { kind: "assistant_message", text: streamedText(item), phase: item.phase }
            : { kind: item.kind, text: streamedText(item) },
      });
      if (!recorded) continue;
      state.live.delete(itemId);
      const first = firstOf.get(itemId) ?? itemId;
      const previous = state.segments.get(first);
      const index = (previous?.index ?? 1) + 1;
      const recordedIds = previous ? [...previous.recordedIds, itemId] : [itemId];
      state.segments.set(first, { itemId: segmentItemId(turnId, first, index), index, done: false, recordedIds });
    }
  }

  // ---------- plumbing ----------

  /**
   * A turn in a project ended: the files as they are now, saved at once, so what it changed is told from what it left
   * and nothing written after it, however late it is looked at (the write-scope check of a task; the files it changed). A turn the provider ends is marked completed once they are saved; one the Host ends itself (a
   * failure, a forced stop) does not wait, but the thread's next turn does (`#startTurn`).
   */
  #saveEnd(threadId: string, turnId: string): Promise<boolean> | null {
    if (this.#overlapped.has(turnId)) return null;
    const existing = this.#endSaves.get(turnId);
    if (existing) return existing;
    const thread = this.#orchestrator.readModel.thread(threadId);
    const checkpoints = this.#checkpoints;
    if (!checkpoints || !thread || thread.projectId === null) return null;
    const saving = this.workingDirectory(thread)
      .then((cwd) => checkpoints.save(cwd, endCheckpoint(turnId)))
      .catch((error: unknown) => {
        this.#log(`thread ${threadId}: saving the files at the end of turn ${turnId} failed`, error);
        return false;
      });
    this.#endSaves.set(turnId, saving);
    void saving.finally(() => {
      if (this.#endSaves.get(turnId) === saving) this.#endSaves.delete(turnId);
    });
    return saving;
  }

  /** Drops an overlapped end checkpoint once its in-flight save settles, persisting the overlap across restarts. */
  #dropEnd(threadId: string, turnId: string): void {
    const checkpoints = this.#checkpoints;
    const thread = this.#orchestrator.readModel.thread(threadId);
    if (!checkpoints?.drop || !thread || thread.projectId === null) return;
    const drop = checkpoints.drop.bind(checkpoints);
    const prev = this.#endSaves.get(turnId);
    const dropping = (prev ? prev.catch(() => false) : Promise.resolve(true))
      .then(async (saved) => {
        if (!saved) return false;
        await drop(await this.workingDirectory(thread), endCheckpoint(turnId));
        return false;
      })
      .catch((error: unknown) => {
        this.#log(`thread ${threadId}: dropping the overlapped end of turn ${turnId} failed`, error);
        return false;
      });
    this.#endSaves.set(turnId, dropping);
    const tracked = dropping.then(noop);
    this.#inFlight.add(tracked);
    void tracked.finally(() => {
      if (this.#endSaves.get(turnId) === dropping) this.#endSaves.delete(turnId);
      this.#inFlight.delete(tracked);
    });
  }

  /**
   * The note of parallel edits due for the thread, marked as told; `null` when none are due, or for a
   * slash command (it must stay the message's first word).
   */
  #conflictReminder(threadId: string, turnId: string, message: string): string | null {
    if (message.trimStart().startsWith("/")) return null;
    const read = this.#orchestrator.readModel;
    const due = read.dueFileConflicts(threadId);
    if (due.length === 0) return null;
    const told = due.slice(0, FILE_TOUCHES_MAX);
    // Not marked as told: not told now either, so the next turn tells it once.
    const marked = this.#dispatch({
      type: "files.markConflictsNotified",
      threadId,
      turnId,
      conflicts: told.map((c) => ({ otherThreadId: c.otherThreadId, path: c.path, otherTouchedAt: c.otherTouchedAt })),
    });
    return marked ? conflictReminder(told, (id) => read.thread(id)?.title ?? "") : null;
  }

  #markOverlapped(threadId: string, turnId: string): void {
    const first = !this.#overlapped.has(turnId);
    this.#overlapped.add(turnId);
    // Only recent turns are asked about (their effects run right after they end).
    if (this.#overlapped.size > OVERLAPPED_KEPT) this.#overlapped.delete(this.#overlapped.values().next().value!);
    if (first) this.#dropEnd(threadId, turnId);
  }

  /**
   * Whether the provider started the thread's next turn while the files at the end of `turnId` were being saved
   * (`#saveEnd`): the files saved may hold what that turn wrote. Its end checkpoint ref is also dropped.
   */
  endOverlapped(turnId: string): boolean {
    return this.#overlapped.has(turnId);
  }

  /** Settles once the files at the end of `turnId` are saved (or dropped if overlapped), if under way (`#saveEnd`). */
  async endSaved(turnId: string): Promise<void> {
    for (;;) {
      const pending = this.#endSaves.get(turnId);
      if (!pending) return;
      await pending;
    }
  }

  #redactError(state: ThreadState, text: string | null, error?: unknown): string | null {
    if (text === null) return null;
    const ids = new Set(this.#orchestrator.readModel.knownNativeThreadIds(state.threadId));
    if (state.runtime?.nativeThreadId) ids.add(state.runtime.nativeThreadId);
    if (error !== undefined) {
      for (const id of extractCauseNativeIds(error)) ids.add(id);
    }
    return redactNativeIds(text, ids);
  }

  #complete(
    state: ThreadState,
    turnId: string,
    status: "completed" | "interrupted" | "failed",
    error: string | null,
    cause?: unknown,
  ) {
    this.#saveEnd(state.threadId, turnId);
    this.#dispatch({
      type: "turn.markCompleted",
      threadId: state.threadId,
      turnId,
      status,
      error: this.#redactError(state, error, cause),
      usage: null,
    });
  }

  /** Commits an internal command; returns whether it was accepted. A refusal is logged, never thrown. */
  #dispatch(command: Command): boolean {
    if (command.type === "item.record" && command.content.kind === "assistant_message") {
      try {
        const previous = this.#orchestrator.readModel.item(command.itemId);
        const assets =
          previous?.kind === "assistant_message" && previous.text === command.content.text && previous.resources
            ? {
                resources: previous.resources,
                assetTargets: previous.assetTargets,
                embeddedAssets: previous.embeddedAssets,
              }
            : recordAssets(
                this.#orchestrator.resources.assets,
                command.threadId,
                command.turnId,
                command.content.text,
                (error) => this.#log("recording message asset failed", error),
              );
        command = { ...command, content: { ...command.content, ...assets } };
      } catch (error) {
        this.#log("recording message assets failed", error);
      }
    }
    try {
      this.#orchestrator.dispatch({
        commandId: `${INTERNAL_COMMAND_ID_PREFIX}session:${this.#newId()}`,
        command: wellFormed(command),
      });
      return true;
    } catch (error) {
      if (error instanceof CommandRejected) this.#log(`${command.type} refused: ${error.message}`);
      else this.#log(`${command.type} failed`, error);
      return false;
    }
  }

  #state(threadId: string): ThreadState {
    let state = this.#threads.get(threadId);
    if (!state) {
      state = {
        threadId,
        chain: Promise.resolve(),
        runtime: null,
        generation: 0,
        runtimeInstanceId: null,
        provider: null,
        guestModel: null,
        selection: null,
        appliedSelection: null,
        appliedEffortSource: null,
        appliedEffortOverrides: null,
        appliedMode: null,
        opening: false,
        expecting: null,
        current: null,
        turnsByNative: new Map(),
        requestsByNative: new Map(),
        nativeRequests: new Map(),
        live: new Map(),
        segments: new Map(),
        mcpServers: null,
        plugins: null,
        goal: null,
        goalNativeId: null,
        goalsByNative: new Map(),
        suggestion: null,
        idleTimer: null,
        stopTimer: null,
        steerTimer: null,
        steersSent: new Set(),
        queueGrants: new Map(),
        steerTurns: new Map(),
        activeQuestions: new Map(),
        questionSteers: new Map(),
        handoffAwaiting: null,
        held: null,
        heldTurnId: null,
        starting: null,
        abandoned: [],
        modeError: null,
        nextMode: null,
        modeFor: null,
        sideContext: null,
        sideFork: null,
      };
      this.#threads.set(threadId, state);
    }
    return state;
  }

  #enqueue(state: ThreadState, work: () => Promise<void>): void {
    if (this.#stopped) return;
    state.chain = state.chain.then(work).catch((error: unknown) => this.#log(`thread ${state.threadId}`, error));
  }

  /** Runs `work` right away, outside the thread's chain. */
  /** Like `#now`, for work that belongs to no single thread. */
  #background(work: () => Promise<void>): void {
    if (this.#stopped) return;
    const running = work()
      .catch((error: unknown) => this.#log("background work failed", error))
      .finally(() => this.#inFlight.delete(running));
    this.#inFlight.add(running);
  }

  #now(state: ThreadState, work: () => Promise<void>): void {
    if (this.#stopped) return;
    const running = work()
      .catch((error: unknown) => this.#log(`thread ${state.threadId}`, error))
      .finally(() => this.#inFlight.delete(running));
    this.#inFlight.add(running);
  }

  /** Closes the session (if any) and forgets everything tied to it. */
  async #drop(state: ThreadState): Promise<void> {
    const { runtime, steers } = this.#detach(state);
    if (!this.#stopped) this.#settleSteers(state, steers);
    if (runtime) await this.#close(state, runtime);
  }

  /**
   * Forgets the session at once (no await), so nothing new reaches it and its late events are ignored. Returns
   * it for closing, with the steers it never confirmed.
   */
  #detach(state: ThreadState): { runtime: SessionRuntime | null; steers: string[] } {
    const runtime = state.runtime;
    const current = state.current ? this.#orchestrator.readModel.turn(state.current)?.nativeTurnId : null;
    const abandoned = [...state.turnsByNative.keys(), ...(current ? [current] : [])];
    state.abandoned = [...state.abandoned, ...abandoned].slice(-ABANDONED_TURNS_KEPT);
    const steers = [...state.steersSent, ...state.questionSteers.keys()];
    state.prediction?.controller?.abort();
    state.prediction = undefined;
    state.runtime = null;
    state.runtimeInstanceId = null;
    state.generation++;
    // What the old session said while a turn's files were being saved goes with it (`#saveEnd`).
    state.held = null;
    state.heldTurnId = null;
    state.provider = null;
    const wasGuest = state.guestModel !== null;
    state.guestModel = null;
    state.selection = null;
    state.appliedSelection = null;
    state.appliedEffortSource = null;
    state.appliedEffortOverrides = null;
    state.appliedMode = null;
    state.nextMode = null;
    state.modeFor = null;
    state.mcpServers = null;
    // A goal that lived in the main session goes with it (Claude's); Codex keeps its own keyed by native thread id.
    if (!wasGuest && runtime && !runtime.goalPersists) {
      state.goalsByNative.delete(runtime.nativeThreadId);
      if (state.goalNativeId === runtime.nativeThreadId) {
        state.goal = null;
        state.goalNativeId = null;
      }
    }
    state.expecting = null;
    state.current = null;
    state.sideContext = null;
    state.turnsByNative.clear();
    state.requestsByNative.clear();
    state.nativeRequests.clear();
    this.secretVault.clearThread(state.threadId);
    this.#clearThreadPauses(state.threadId);
    state.steersSent.clear();
    state.steerTurns.clear();
    state.activeQuestions.clear();
    state.questionSteers.clear();
    state.live.clear();
    state.segments.clear();
    if (state.steerTimer) clearTimeout(state.steerTimer);
    state.steerTimer = null;
    this.#emitSession(state);
    return { runtime, steers };
  }

  async #close(state: ThreadState, runtime: SessionRuntime): Promise<void> {
    try {
      await runtime.close();
    } catch (error) {
      this.#log(`closing the session of ${state.threadId} failed`, error);
    }
  }

  /** Steers whose fate is unknown wait, paused, for the user to resend or delete them. */
  #settleSteers(state: ThreadState, messageIds: readonly string[]): void {
    for (const messageId of messageIds) {
      this.#dispatch({ type: "queue.markSteerUncertain", threadId: state.threadId, messageId });
    }
  }

  #armSteerSettle(state: ThreadState): void {
    if (state.steerTimer) clearTimeout(state.steerTimer);
    const generation = state.generation;
    state.steerTimer = setTimeout(() => {
      state.steerTimer = null;
      if (state.generation !== generation) return;
      // Still unconfirmed and no turn took them: the provider is not going to say.
      if (this.#orchestrator.readModel.activeTurn(state.threadId)) return;
      const steers = [...state.steersSent];
      state.steersSent.clear();
      state.steerTurns.clear();
      this.#settleSteers(state, steers);
    }, this.#steerSettleMs);
    state.steerTimer.unref();
  }

  /** Closes the session after `delay` if the thread still has no turn and no open request by then. */
  #armIdle(state: ThreadState, delay = this.#idleCloseMs): void {
    this.#clearIdle(state);
    if (!state.runtime || this.#stopped) return;
    state.idleTimer = setTimeout(() => {
      state.idleTimer = null;
      const read = this.#orchestrator.readModel;
      if (read.activeTurn(state.threadId) || read.pendingRequests(state.threadId).length > 0) return;
      this.#enqueue(state, async () => {
        if (read.activeTurn(state.threadId)) return;
        const runtime = state.runtime;
        if (runtime?.localServices) {
          let keep: boolean;
          try {
            keep = (await runtime.localServices.list()).services.length > 0;
          } catch (error) {
            this.#log("Cannot check local services before idle close", error);
            keep = true;
          }
          if (
            state.runtime !== runtime ||
            read.activeTurn(state.threadId) ||
            read.pendingRequests(state.threadId).length
          )
            return;
          if (keep) return this.#armIdle(state);
        }
        await this.#drop(state);
      });
    }, delay);
    state.idleTimer.unref();
  }

  #clearIdle(state: ThreadState): void {
    if (state.idleTimer) clearTimeout(state.idleTimer);
    state.idleTimer = null;
  }

  #clearTimers(state: ThreadState): void {
    this.#clearIdle(state);
    if (state.stopTimer) clearTimeout(state.stopTimer);
    state.stopTimer = null;
    if (state.steerTimer) clearTimeout(state.steerTimer);
    state.steerTimer = null;
  }

  #session(state: ThreadState): LiveSession {
    const messageQuestions =
      state.activeQuestions.size > 0
        ? [...state.activeQuestions.values()]
            .toSorted((a, b) => a.ordinal - b.ordinal)
            .map((q) => ({
              sourceItemId: q.sourceItemId,
              turnId: q.turnId,
              ordinal: q.ordinal,
              questions: q.questions,
              answeredIndices: q.answeredIndices,
            }))
        : undefined;
    return {
      threadId: state.threadId,
      runtimeInstanceId: state.runtimeInstanceId,
      state: state.opening ? "opening" : state.runtime ? "open" : "closed",
      provider: state.provider,
      appliedPermissionMode: state.appliedMode,
      mcpServers: state.mcpServers,
      plugins: state.plugins,
      ...(state.commandNames && { commandNames: state.commandNames }),
      goal: state.goal,
      ...(state.runtime?.predictPrompt && state.prediction && { predictionTurnId: state.prediction.turnId }),
      suggestion: state.suggestion,
      stop: this.#liveStop(state.threadId),
      ...(messageQuestions ? { messageQuestions } : {}),
    };
  }

  #liveStop(threadId: string): LiveSession["stop"] {
    const stop = this.#stopOf(threadId);
    return stop ? { phase: stop.phase, provider: stop.provider, restartFailed: stop.restartFailed ?? false } : null;
  }

  #emitSession(state: ThreadState): void {
    this.#emit({ type: "live.session", session: this.#session(state) });
  }

  #emit(message: LiveMessage): void {
    for (const listener of this.#listeners) {
      try {
        listener(message);
      } catch (error) {
        this.#log("live listener failed", error);
      }
    }
  }
}

/**
 * The item a reply's `index`th part (after `index - 1` confirmed steers) goes to. `itemIdFor` ids are the turn and
 * `:`, so the `#` right after the turn keeps these apart from any provider item id.
 */
export function segmentItemId(turnId: string, first: string, index: number): string {
  // Always a digest of the whole first id: mixing digests and plain ids could map two items to one.
  return `${turnId}#${index}:${createHash("sha256").update(first).digest("hex").slice(0, 32)}`;
}

/** Item ids are the Suco turn plus the provider's item id (unique within a session), so retries map to one item. */
export function itemIdFor(turnId: string, nativeItemId: string): string {
  const id = `${turnId}:${nativeItemId}`;
  return id.length <= 128 ? id : `${turnId}:${createHash("sha256").update(nativeItemId).digest("hex").slice(0, 32)}`;
}

/** The end of `text` within `maxBytes` of UTF-8, starting on a whole character. */
export function tailBytes(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text) <= maxBytes) return text;
  // At most 4 bytes per code point and at least 1: start from a slice that surely fits, then grow it.
  let start = Math.max(0, text.length - maxBytes);
  while (start > 0 && Buffer.byteLength(text.slice(start - 1)) <= maxBytes) start--;
  while (Buffer.byteLength(text.slice(start)) > maxBytes) start++;
  // Never start on the second half of a surrogate pair.
  const code = text.charCodeAt(start);
  if (code >= 0xdc00 && code <= 0xdfff) start++;
  return text.slice(start);
}

/** Keeps every stored request small enough to travel in one frame whole. */
function capRequest(request: RuntimeRequest, effectivePermissionMode: PermissionMode | null): RuntimeRequest {
  switch (request.kind) {
    case "tool_approval":
      return {
        ...request,
        effectivePermissionMode:
          request.effectivePermissionMode === undefined ? effectivePermissionMode : request.effectivePermissionMode,
        tool: capTool(request.tool),
        reason: request.reason && capText(request.reason, REQUEST_TEXT_LIMIT),
      };
    case "plan_approval":
      return { ...request, plan: capText(request.plan) };
    case "elicitation": {
      const schema = JSON.stringify(request.schema) ?? "null";
      const truncated = request.schemaTruncated || Buffer.byteLength(schema) > REQUEST_SCHEMA_BYTES;
      return {
        ...request,
        server: capText(request.server, NAME_LIMIT),
        message: capText(request.message, REQUEST_TEXT_LIMIT),
        schema: truncated ? { preview: schema.slice(0, TOOL_INPUT_LIMIT) } : request.schema,
        schemaTruncated: truncated,
        url: request.url && capText(request.url, REQUEST_TEXT_LIMIT),
      };
    }
    case "user_input":
      return request;
    default:
      return request;
  }
}

const jsonBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value) ?? "null");

/**
 * At most `limit` characters and about 2 × `limit` bytes once JSON-encoded (plus the cut marker): escaping can
 * make a character take 6 bytes on the wire, and every stored field must keep its event within one frame.
 */
const TRUNCATED_START = "[truncated]…\n";

/** What streamed into a live item, for its record: one that kept only its end (over the limit) says so first. */
function streamedText(item: LiveItem): string {
  if (!item.truncated) return capText(item.text);
  return (
    TRUNCATED_START + capText(item.text.slice(TRUNCATED_START.length), ITEM_TEXT_MAX_LENGTH - TRUNCATED_START.length)
  );
}

function capText(text: string, limit = ITEM_TEXT_MAX_LENGTH): string {
  const maxBytes = 2 * limit;
  if (text.length <= limit && jsonBytes(text) <= maxBytes) return text;
  let cut = Math.min(text.length, limit);
  while (cut > 0 && jsonBytes(text.slice(0, cut)) > maxBytes) cut = Math.floor(cut * 0.75);
  const code = text.charCodeAt(cut - 1);
  if (code >= 0xd800 && code <= 0xdbff) cut--; // do not split a surrogate pair
  return `${text.slice(0, cut)}\n…[truncated]`;
}

/** Keeps stored tool calls small: long commands are cut, large inputs become a preview. */
function capInput(input: unknown): unknown {
  const json = JSON.stringify(input) ?? "null";
  return json.length > TOOL_INPUT_LIMIT ? { truncated: true, preview: json.slice(0, TOOL_INPUT_LIMIT) } : input;
}

function capCommandAction(action: NonNullable<Extract<ToolCall, { kind: "command" }>["actions"]>[number]) {
  switch (action.type) {
    case "read":
      return { type: "read" as const, name: capText(action.name, NAME_LIMIT), path: capText(action.path, PATH_LIMIT) };
    case "list":
      return { type: "list" as const, path: action.path === null ? null : capText(action.path, PATH_LIMIT) };
    case "search":
      return {
        type: "search" as const,
        query: action.query === null ? null : capText(action.query, REQUEST_TEXT_LIMIT),
        path: action.path === null ? null : capText(action.path, PATH_LIMIT),
      };
    case "unknown":
      return { type: "unknown" as const, command: capText(action.command, COMMAND_TEXT_LIMIT) };
  }
}

const COMMAND_ACTIONS_KEPT = 32;

function capTool(tool: ToolCall): ToolCall {
  switch (tool.kind) {
    case "command": {
      const { actions: rawActions, ...rest } = tool;
      return {
        ...rest,
        command: capText(tool.command, COMMAND_TEXT_LIMIT),
        cwd: tool.cwd && capText(tool.cwd, PATH_LIMIT),
        ...(tool.title !== undefined ? { title: capText(tool.title, REQUEST_TEXT_LIMIT) } : {}),
        // Omit `actions` when exceeding the cap rather than truncating silently, so a mixed command with an `unknown`
        // tail action is never misclassified as pure read/search by the client.
        ...(rawActions !== undefined && rawActions.length <= COMMAND_ACTIONS_KEPT
          ? { actions: rawActions.map(capCommandAction) }
          : {}),
      };
    }
    case "file_change": {
      const changes: typeof tool.changes = [];
      let bytes = 0;
      for (const change of tool.changes) {
        if (changes.length >= FILE_CHANGES_KEPT) break;
        const capped = { ...change, path: capText(change.path, PATH_LIMIT) };
        bytes += jsonBytes(capped);
        if (bytes > FILE_LIST_BYTES) break;
        changes.push(capped);
      }
      const more = tool.changes.length - changes.length;
      // The approval still covers every file; the list shown says how many were left out.
      if (more > 0) changes.push({ path: `… ${more} more`, change: "modify" });
      return { ...tool, changes };
    }
    case "mcp":
      return {
        ...tool,
        server: capText(tool.server, NAME_LIMIT),
        tool: capText(tool.tool, NAME_LIMIT),
        input: capInput(tool.input),
      };
    case "web_search":
      return { ...tool, query: capText(tool.query, REQUEST_TEXT_LIMIT) };
    case "other":
      return {
        ...tool,
        name: capText(tool.name, NAME_LIMIT),
        input: capInput(tool.input),
        ...(tool.title !== undefined ? { title: capText(tool.title, REQUEST_TEXT_LIMIT) } : {}),
      };
    default:
      return tool;
  }
}

const CAP_BLOCK_MAX_DEPTH = 33; // 1 for ContentBlockEnvelope root + 32 for protocol payload depth limit
// 32,768 covers a legal 64 KiB compact JSON array (`[0,0,...]`), plus 4 nodes for envelope root/type/version/fallbackText.
const CAP_BLOCK_MAX_NODES = 32_768 + 4;

function capBlocks(raw: readonly ContentBlockEnvelope[] | undefined): ContentBlockEnvelope[] | undefined {
  if (!raw || raw.length === 0) return undefined;
  const out: ContentBlockEnvelope[] = [];
  for (const entry of raw) {
    if (out.length >= CONTENT_BLOCKS_MAX_PER_MESSAGE) break;
    const sanitized = wellFormedBounded(entry, CAP_BLOCK_MAX_DEPTH, CAP_BLOCK_MAX_NODES);
    if (!sanitized.ok) continue;
    const normalized = parseContentBlockEnvelope(sanitized.value);
    if (normalized) out.push(normalized);
  }
  return out.length > 0 ? out : undefined;
}

/**
 * Bounded, cycle-safe lone-surrogate sanitizer for untrusted structured block envelopes (R3-S1).
 * Prevents stack overflow or huge allocations before protocol validation runs.
 */
function wellFormedBounded(
  root: unknown,
  maxDepth: number,
  maxNodes: number,
): { ok: true; value: unknown } | { ok: false } {
  const seen = new Set<object>();
  let visited = 0;

  const visit = (value: unknown, depth: number): { ok: true; value: unknown } | { ok: false } => {
    if (++visited > maxNodes) return { ok: false };
    if (typeof value === "string") return { ok: true, value: toWellFormedText(value) };
    if (value === null || typeof value !== "object") return { ok: true, value };
    if (depth > maxDepth || seen.has(value)) return { ok: false };
    seen.add(value);
    try {
      if (Array.isArray(value)) {
        const copy: unknown[] = [];
        for (let i = 0; i < value.length; i++) {
          const item = visit(value[i], depth + 1);
          if (!item.ok) return item;
          copy.push(item.value);
        }
        return { ok: true, value: copy };
      }
      const copy: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value)) {
        const item = visit(v, depth + 1);
        if (!item.ok) return item;
        Object.defineProperty(copy, toWellFormedText(k), {
          value: item.value,
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
      return { ok: true, value: copy };
    } finally {
      seen.delete(value);
    }
  };

  return visit(root, 0);
}

/** Provider text is stored as is, except lone surrogates (SQLite would rewrite them, S-R1-7). */
function wellFormed<T>(value: T): T {
  if (typeof value === "string") return toWellFormedText(value) as T;
  if (Array.isArray(value)) return value.map(wellFormed) as T;
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, wellFormed(v)])) as T;
  }
  return value;
}

function describeStatus(status: ProviderStatus): string {
  switch (status.state) {
    case "not_installed":
    case "not_logged_in":
      return `${status.state}: ${status.message}`;
    case "version_too_old":
      return `version ${status.version} is older than ${status.minimum}`;
    case "error":
      return status.message;
    default:
      return status.state;
  }
}
