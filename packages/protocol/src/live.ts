import { z } from "zod";
import {
  AssistantMessagePhase,
  ITEM_TEXT_MAX_LENGTH,
  MESSAGE_QUESTIONS_MAX,
  MessageQuestions,
} from "./conversation.ts";
import { RuntimeInstanceId } from "./runtime.ts";
import { Id } from "./ids.ts";
import { McpServer, PermissionMode, Plugin, ProviderId } from "./providers.ts";

// The `live` stream: what is happening right now and is not (yet) persisted. Streaming
// text arrives as deltas; the item is stored with its full text when it completes (`item.recorded`), and a
// turn's live items are done once `turn.completed` arrives. Nothing here survives a Host restart.

export const LiveItemKind = z.enum(["assistant_message", "reasoning", "tool_output"]);
export type LiveItemKind = z.infer<typeof LiveItemKind>;

/** Streaming tool preview retained on both ends, in UTF-16 code units. */
export const LIVE_TOOL_OUTPUT_LIMIT = 8000;

export const LiveItem = z.object({
  threadId: Id,
  turnId: Id,
  /** The id the item will have once recorded. */
  itemId: Id,
  kind: LiveItemKind,
  text: z.string(),
  /** Optional provider-reported message phase while streaming (`commentary` vs `final`). */
  phase: AssistantMessagePhase.optional(),
  /** Only the per-kind limit was exceeded, or the snapshot came from an older Host. */
  truncated: z.boolean(),
});
export type LiveItem = z.infer<typeof LiveItem>;

/** Keep the same tail on both sides of the stream. A delta can exceed the window by itself. */
export function appendLiveText(
  kind: LiveItemKind,
  previous: Pick<LiveItem, "text" | "truncated"> | undefined,
  delta: string,
): Pick<LiveItem, "text" | "truncated"> {
  const limit = kind === "tool_output" ? LIVE_TOOL_OUTPUT_LIMIT : ITEM_TEXT_MAX_LENGTH;
  const prefix = previous?.text ?? "";
  const excess = prefix.length + delta.length - limit;
  if (excess <= 0) return { text: prefix + delta, truncated: previous?.truncated ?? false };
  const suffix = delta.length >= limit ? delta.slice(-limit) : prefix.slice(excess) + delta;
  const first = suffix.charCodeAt(0);
  return { text: first >= 0xdc00 && first <= 0xdfff ? suffix.slice(1) : suffix, truncated: true };
}

/**
 * What a goal (`/goal`) is doing: `active` (the agent keeps working towards it), or Codex's own pauses:
 * `paused` (the user or an interruption paused it), `blocked` (the agent reported it cannot go on), `usage_limited`
 * (the account's usage limit), `budget_limited` (its token budget ran out). A goal met or cleared is no goal.
 */
export const GoalStatus = z.enum(["active", "paused", "blocked", "usage_limited", "budget_limited"]);
export type GoalStatus = z.infer<typeof GoalStatus>;

/** The thread's goal as its provider reports it. */
export const ThreadGoal = z.object({
  provider: ProviderId,
  /** The objective, as the user wrote it. */
  condition: z.string(),
  status: GoalStatus,
  /** Rounds worked towards it: turns since the objective was set. */
  iterations: z.number().int().nonnegative(),
  /** Why the last check found it not met, `null` when none said. */
  lastReason: z.string().nullable(),
  /** When it was set, ms since the epoch. */
  setAt: z.number(),
});
export type ThreadGoal = z.infer<typeof ThreadGoal>;

/** The words after `/goal` that end the goal rather than set one. */
export const GOAL_CLEAR_WORDS: readonly string[] = ["clear", "stop", "off", "reset", "none", "cancel"];

export type GoalCommand = { kind: "set"; condition: string } | { kind: "clear" } | { kind: "status" };

/**
 * What a message that is a `/goal` command asks for (one provider writes it as the other does): `/goal <condition>`
 * sets a goal, `/goal clear` (or another of `GOAL_CLEAR_WORDS`) ends it, `/goal` alone asks how it stands. `null`:
 * not a `/goal` command (`/goals`, text before it).
 */
export function parseGoalCommand(text: string): GoalCommand | null {
  const match = /^\/goal(?:\s+([\s\S]*))?$/.exec(text.trim());
  if (!match) return null;
  const rest = (match[1] ?? "").trim();
  if (rest === "") return { kind: "status" };
  if (GOAL_CLEAR_WORDS.includes(rest.toLowerCase())) return { kind: "clear" };
  return { kind: "set", condition: rest };
}

/**
 * Live answerable structured questions emitted by an active native turn (`LiveSession.messageQuestions`).
 * Holds only Suco identifiers (never native turn/item ids) and disappears automatically when answered,
 * when the originating native turn ends or rotates (including `/goal`), or when the session closes/restarts.
 */
export const ActiveMessageQuestionGroup = z.object({
  sourceItemId: Id,
  turnId: Id,
  ordinal: z.number().int().positive(),
  questions: MessageQuestions,
  /** 0-based question indices already confirmed answered for `sourceItemId`. */
  answeredIndices: z
    .array(
      z
        .number()
        .int()
        .nonnegative()
        .max(MESSAGE_QUESTIONS_MAX - 1),
    )
    .max(MESSAGE_QUESTIONS_MAX)
    .default([]),
});
export type ActiveMessageQuestionGroup = z.infer<typeof ActiveMessageQuestionGroup>;

export const LiveSession = z.object({
  runtimeInstanceId: RuntimeInstanceId.nullable(),
  threadId: Id,
  /** The provider session behind the thread; it opens on the first turn and closes when idle. */
  state: z.enum(["opening", "open", "closed"]),
  provider: ProviderId.nullable(),
  /** The mode the provider actually applied; stricter than the thread's when it fell back. */
  appliedPermissionMode: PermissionMode.nullable(),
  /** `null`: not reported yet. */
  mcpServers: z.array(McpServer).nullable(),
  /**
   * The plugins the thread's last session of `provider` loaded, kept
   * after it closes. `null`: none reported since the Host started.
   */
  plugins: z.object({ provider: ProviderId, list: z.array(Plugin) }).nullable(),
  /** Names announced by this session, for sent messages only. Never use as a workspace catalog. */
  commandNames: z.object({ provider: ProviderId, names: z.array(z.string()) }).optional(),
  /**
   * The goal of the thread's provider conversation. Codex keeps this goal after its session closes.
   */
  goal: ThreadGoal.nullable().default(null),
  /** The visible empty composer can request one sample for this completed turn. */
  predictionTurnId: Id.optional(),
  /** Reply suggestion for the thread's latest turn. */
  suggestion: z.object({ turnId: Id, text: z.string() }).nullable(),
  /**
   * Active non-secret message-attached question groups currently answerable on this live session, ordered by
   * `ordinal`. Omitted when none are open; clients should derive dock eligibility from here (never history replay).
   */
  messageQuestions: z.array(ActiveMessageQuestionGroup).optional(),
  /**
   * The running turn's stop when the provider did not confirm it: `forcing` (Suco is stopping it by
   * force), `restart` (only restarting the provider makes sure, which interrupts other sessions: the user decides,
   * `turn.forceStop`), `held` (waits for a restart another session's stop needs), `failed` (not even forcing
   * worked; `turn.forceStop` tries again). `null`: no such stop. A closed session can still have one.
   */
  stop: z
    .object({
      phase: z.enum(["forcing", "restart", "held", "failed"]),
      provider: ProviderId.nullable(),
      /** The last restart meant to end it failed: `turn.forceStop` tries again (a `held` turn too). */
      restartFailed: z.boolean().default(false),
    })
    .nullable()
    .default(null),
});
export type LiveSession = z.infer<typeof LiveSession>;

export const LiveDelta = z.object({
  threadId: Id,
  turnId: Id,
  itemId: Id,
  kind: LiveItemKind,
  /** Appended to the item's text. */
  text: z.string(),
  /** Optional provider-reported message phase when known before completion. */
  phase: AssistantMessagePhase.optional(),
});
export type LiveDelta = z.infer<typeof LiveDelta>;

/**
 * How an MCP sign-in started: open `authorizationUrl` in the browser, then paste the page it lands on back
 * (`mcp.submitCallback`) if `callbackExpected`. `null`: nothing to open (already signed in); the end follows.
 */
export const McpLoginStart = z.object({ authorizationUrl: z.string().nullable(), callbackExpected: z.boolean() });
export type McpLoginStart = z.infer<typeof McpLoginStart>;

/** The end of an MCP sign-in; `error` is the provider's raw message. */
export const McpLoginResult = z.object({
  threadId: Id,
  server: z.string(),
  success: z.boolean(),
  error: z.string().nullable(),
});
export type McpLoginResult = z.infer<typeof McpLoginResult>;
