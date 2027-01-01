import {
  ASSET_BINDINGS_MAX,
  ArtifactRef,
  FailedAssetBinding,
  InlineAssetBinding,
  MESSAGE_MAX_ATTACHMENTS,
  ResourceRef,
  TurnDeliveries,
} from "./resources.ts";
export { MESSAGE_MAX_ATTACHMENTS } from "./resources.ts";
import { z } from "zod";
import {
  CONTENT_BLOCKS_MAX_PER_MESSAGE,
  getContentBlockEnvelopeSchema,
  getOpenUiSearchEntrySchema,
  OPENUI_SEARCH_MAX_PER_MESSAGE,
  UiSubmittedActionRef,
} from "./contentBlocks.ts";
import { RequestTarget } from "./runtime.ts";
import { Id, Timestamp } from "./ids.ts";
import { Effort, EffortSource, ModelSelection, PermissionMode, ProviderId } from "./providers.ts";
import { RuntimeAnswer, RuntimeRequest, TokenUsage, ToolCall, ToolStatus, utf8ByteLength } from "./runtime.ts";
import { isWellFormedText, text } from "./text.ts";

// What a thread holds besides its metadata: turns, the items inside them (messages, reasoning, tool calls), the
// Host-owned message queue, and requests waiting on the user. All persisted as projections;
// streaming text is pushed separately on the `live` stream and only stored once complete.

/** A message the user sends (larger pastes become resources). */
export const MESSAGE_MAX_LENGTH = 200_000;
/** Text kept on one assistant message or reasoning item; longer output is cut with a marker. */
export const ITEM_TEXT_MAX_LENGTH = 1_000_000;

export const MessageText = text().min(1).max(MESSAGE_MAX_LENGTH);
/** A message's text when it may carry only resources: the decider requires one or the other. */
export const MessageBody = text().max(MESSAGE_MAX_LENGTH);

/** Larger files are refused; pasted text above 32 KiB becomes an attachment. */
export const PASTE_ATTACHMENT_BYTES = 32 * 1024;
/** `resources.import`'s refusal reason (`RpcError.reason`) for a folder: it is added as a project instead. */
export const ATTACHMENT_FOLDER_REASON = "folder";

export const MessageResources = z.array(ResourceRef).max(MESSAGE_MAX_ATTACHMENTS);

/**
 * The `error` of an `interrupted` turn the Host ended itself: stopped by force when the provider did not
 * confirm the stop, or ended because its provider's shared process restarted to force another turn's stop.
 * Clients match these to show their own wording.
 */
export const HOST_STOP_REASONS = {
  forceStopped: "The provider did not confirm the stop in time; Suco stopped it by force",
  providerRestarted: "The provider was restarted to force another session's stop",
} as const;

/**
 * Structured `error` markers a Host adapter may persist on a failed turn (e.g. Antigravity auth expiry).
 * Keeps readable English text in logs, handoffs, and older clients while allowing lazy client translation.
 */
export const HOST_TURN_ERROR_CODES = {
  antigravityAuthExpired: "antigravity_auth_expired",
  mcpLoginPending: "mcp_login_pending",
  network: "network",
} as const;
export type HostTurnErrorCode = (typeof HOST_TURN_ERROR_CODES)[keyof typeof HOST_TURN_ERROR_CODES];

const ANTIGRAVITY_AUTH_EXPIRED_EN_PREFIX = "Antigravity authentication expired; run `agy login` in your terminal";
const ANTIGRAVITY_AUTH_EXPIRED_LEGACY_ZH = /^Antigravity 登录状态已失效，请在终端运行 agy login 重新登录（([\s\S]*)）$/;

const MCP_LOGIN_PENDING_SUFFIX = " is waiting for MCP sign-in. Complete it in your browser, then try again.";

const NETWORK_ERROR_EN_PREFIX = `[suco:${HOST_TURN_ERROR_CODES.network}] Network connection to the provider failed`;

export function formatHostTurnError(code: HostTurnErrorCode, detail?: string | null): string {
  if (code === HOST_TURN_ERROR_CODES.mcpLoginPending) return (detail || "The provider") + MCP_LOGIN_PENDING_SUFFIX;
  const prefix =
    code === HOST_TURN_ERROR_CODES.antigravityAuthExpired
      ? ANTIGRAVITY_AUTH_EXPIRED_EN_PREFIX
      : code === HOST_TURN_ERROR_CODES.network
        ? NETWORK_ERROR_EN_PREFIX
        : null;
  if (prefix) return detail ? `${prefix} (${detail})` : prefix;
  return detail && detail.length > 0 ? detail : code;
}

export function parseHostTurnError(
  error: string | null | undefined,
): { code: HostTurnErrorCode; detail: string } | null {
  if (!error) return null;
  if (error.endsWith(MCP_LOGIN_PENDING_SUFFIX) && error.length > MCP_LOGIN_PENDING_SUFFIX.length) {
    return { code: HOST_TURN_ERROR_CODES.mcpLoginPending, detail: error.slice(0, -MCP_LOGIN_PENDING_SUFFIX.length) };
  }
  if (error === ANTIGRAVITY_AUTH_EXPIRED_EN_PREFIX) {
    return { code: HOST_TURN_ERROR_CODES.antigravityAuthExpired, detail: "" };
  }
  if (error.startsWith(`${ANTIGRAVITY_AUTH_EXPIRED_EN_PREFIX} (`) && error.endsWith(")")) {
    return {
      code: HOST_TURN_ERROR_CODES.antigravityAuthExpired,
      detail: error.slice(ANTIGRAVITY_AUTH_EXPIRED_EN_PREFIX.length + 2, -1),
    };
  }
  if (error === NETWORK_ERROR_EN_PREFIX) {
    return { code: HOST_TURN_ERROR_CODES.network, detail: "" };
  }
  if (
    error.startsWith(`${NETWORK_ERROR_EN_PREFIX} (`) &&
    error.endsWith(")") &&
    error.length > NETWORK_ERROR_EN_PREFIX.length + 3
  ) {
    return {
      code: HOST_TURN_ERROR_CODES.network,
      detail: error.slice(NETWORK_ERROR_EN_PREFIX.length + 2, -1),
    };
  }
  const legacy = ANTIGRAVITY_AUTH_EXPIRED_LEGACY_ZH.exec(error);
  if (legacy) {
    return { code: HOST_TURN_ERROR_CODES.antigravityAuthExpired, detail: legacy[1] ?? "" };
  }
  return null;
}

export const TurnStatus = z.enum(["pending", "running", "completed", "interrupted", "failed"]);
export type TurnStatus = z.infer<typeof TurnStatus>;
export const ACTIVE_TURN_STATUSES: readonly TurnStatus[] = ["pending", "running"];

/**
 * Who started a turn: the user; the agent of the thread that delegated to this one (a task or its follow-up); or
 * the Host itself (a wake-up after a delegated task finished).
 */
export const TurnRequester = z.enum(["user", "agent", "system"]);
export type TurnRequester = z.infer<typeof TurnRequester>;

/**
 * What the Host handed to the turn's provider from the thread's earlier turns that it had not seen: `full` for a provider conversation that starts here, `delta` for one that resumes after another provider
 * worked on the thread. Counts are records of Suco's history; `tokens` is the Host's estimate of the package.
 */
export const TurnHandoff = z.object({
  mode: z.enum(["full", "delta"]),
  records: z.number().int().nonnegative(),
  omitted: z.number().int().nonnegative(),
  tokens: z.number().int().nonnegative(),
  /** The thread positions it covered: (`after`, `through`], minus what the conversation already had. */
  after: z.number().int().nonnegative(),
  through: z.number().int().nonnegative(),
  /**
   * Being handed over, or the provider never confirmed it (no answer in time, the Host stopped): the conversation
   * may or may not hold it, so it is never resumed again; the next turn starts a new one with the whole thread.
   */
  uncertain: z.boolean().default(false),
  /**
   * The package holds the parent conversation's records, not this thread's: the first turn of a child conversation
   * started with its parent's summary (`Thread.parentSummaryThrough`). It covers none of this thread's positions.
   */
  fromParent: z.boolean().default(false),
});
export type TurnHandoff = z.infer<typeof TurnHandoff>;

/**
 * Agent invitations (`invite_reply`) a thread takes for one request of the user's (or one task), queued or run, side by
 * side or one after another, before the next is refused.
 */
export const MAX_GUEST_CHAIN = 5;

/**
 * A turn another model speaks in, for this turn only: `model` instead of the thread's
 * own (`thread.model` stays), in a provider conversation of that model's own, never the thread's main one.
 * `invitedBy`: the user sent the message straight to it, or the thread's agent handed it the floor (Suco MCP
 * `invite_reply`).
 */
export const GuestTurn = z.object({
  model: ModelSelection,
  invitedBy: z.enum(["user", "agent"]),
  /** The model of the turn that invited it (`agent`); `null` for the user's own. */
  inviter: ModelSelection.nullable(),
  /** That turn (`agent`); `null` for the user's own. */
  fromTurnId: Id.nullable(),
  /** Agent invitations for the request it answers, up to this one (`MAX_GUEST_CHAIN`); 0 for the user's own. */
  chain: z.number().int().nonnegative(),
  /**
   * `agent`: the request the invitation answers (the user's message, steered ones included, or a task's), carried
   * along a relay of invitations; its invitations are counted together and its wave goes on. `null` for the user's own.
   */
  requestId: Id.nullable().default(null),
  /** `agent`: the thread position as of that request (what the inviting turn had taken); 0 for the user's own. */
  asOf: z.number().int().nonnegative().default(0),
});
export type GuestTurn = z.infer<typeof GuestTurn>;

/** Maximum steps kept in one turn's checklist snapshot. */
export const CHECKLIST_STEPS_MAX = 64;
/** Maximum UTF-16 length of a single checklist step title. */
export const CHECKLIST_STEP_TITLE_MAX_LENGTH = 512;
/** Maximum UTF-16 length of an optional checklist explanation. */
export const CHECKLIST_EXPLANATION_MAX_LENGTH = 2048;

export const ChecklistStepStatus = z.enum(["pending", "in_progress", "completed", "skipped", "failed"]);
export type ChecklistStepStatus = z.infer<typeof ChecklistStepStatus>;

export const ChecklistStep = z.object({
  title: z
    .string()
    .trim()
    .min(1)
    .max(CHECKLIST_STEP_TITLE_MAX_LENGTH)
    .refine(isWellFormedText, "must be well-formed Unicode (no lone surrogates)"),
  status: ChecklistStepStatus,
});
export type ChecklistStep = z.infer<typeof ChecklistStep>;

/**
 * Provider-agnostic progress checklist snapshot for a turn (Codex `turn/plan/updated`, Antigravity `update_steps`).
 * `null` on `Turn` means no non-empty checklist has been set for the turn; clearing a non-empty checklist with
 * `steps: []` persists `{ steps: [], explanation: null, updatedAt }` so crash recovery still retains `updatedAt`.
 */
export const TurnChecklist = z.object({
  steps: z.array(ChecklistStep).max(CHECKLIST_STEPS_MAX),
  explanation: text().max(CHECKLIST_EXPLANATION_MAX_LENGTH).nullable().default(null),
  updatedAt: Timestamp,
});
export type TurnChecklist = z.infer<typeof TurnChecklist>;

export const Turn = z.object({
  workspaceId: Id,
  workspaceVersion: z.number().int().positive(),
  id: Id,
  threadId: Id,
  /** 1-based position in the thread. */
  ordinal: z.number().int().positive(),
  /** `pending`: committed, the provider has not started it yet. */
  status: TurnStatus,
  requestedBy: TurnRequester,
  /** The model the turn was requested with. */
  model: ModelSelection,
  /** Reasoning effort actually applied when this turn started (`null`: unspecified / model has no effort tiers). */
  appliedEffort: Effort.nullable().optional(),
  /** How `appliedEffort` was chosen (`explicit`, `override_model`, `override_provider`, `provider_default`, `known_default`, `unspecified`). */
  effortSource: EffortSource.optional(),
  /** The first turn after `/clear`: a new provider conversation, shown after a divider. */
  freshContext: z.boolean().default(false),
  /** Its file changes were undone from its checkpoint. */
  undoneAt: Timestamp.nullable().default(null),
  /** Set once the turn went to its provider with a handoff package (a provider switch). */
  handoff: TurnHandoff.nullable().default(null),
  /** Latest step checklist snapshot reported during this turn (`null`: never reported). */
  checklist: TurnChecklist.nullable().default(null),
  /** Bounded per-turn formal deliverable summary (`thread.history` read projection only; not a `turns` column). */
  deliveries: TurnDeliveries.optional(),
  /**
   * The delegated task this turn works on, and which follow-up of it: when it ends, the task's
   * requester is woken. `null`: a turn of the thread's own (the user chatting in a child thread wakes no one).
   */
  taskId: Id.nullable().default(null),
  generation: z.number().int().positive().nullable().default(null),
  /** Set when another model speaks for this turn only; `model` is then that model. */
  guest: GuestTurn.nullable().default(null),
  /** Optional permission mode required when this turn was requested; prevents silent escalation before execution. */
  expectedPermissionMode: PermissionMode.nullable().optional(),
  /** The provider's id for the turn, once started. */
  nativeTurnId: z.string().nullable(),
  /** Set when the user pressed stop; the turn ends once the provider confirms. */
  interruptRequestedAt: Timestamp.nullable(),
  /** Raw error for `failed` (and the reason for an `interrupted` turn the Host ended itself). */
  error: z.string().nullable(),
  usage: TokenUsage.nullable(),
  createdAt: Timestamp,
  startedAt: Timestamp.nullable(),
  completedAt: Timestamp.nullable(),
});
export type Turn = z.infer<typeof Turn>;

/** Codex refuses the resume before a turn starts. Includes errors saved by earlier Hosts. */
export function isCodexWriterConflict(error: string | null): boolean {
  return error !== null && /^thread\/resume failed \(-32600\): thread \S+ already has an active writer$/.test(error);
}

/** Execution-relevant model settings equality (ignores UI-only `effortInherited` and treats `cyber: null`/`undefined` alike). */
export function sameEffectiveModel(a: ModelSelection, b: ModelSelection): boolean {
  return (
    a.provider === b.provider &&
    a.model === b.model &&
    a.effort === b.effort &&
    a.speed === b.speed &&
    (a.cyber ?? null) === (b.cyber ?? null)
  );
}

/** Steers cannot change the running model's execution settings. */
export function canSteerInto(active: Turn | undefined, guest: GuestTurn | null): boolean {
  if (!active) return false;
  if (!guest) return !active.guest;
  return (active.guest !== null || guest.invitedBy === "user") && sameEffectiveModel(active.model, guest.model);
}

export function canRetryCodex(turn: Turn): boolean {
  return (
    turn.status === "failed" &&
    turn.model.provider === "codex" &&
    turn.requestedBy === "user" &&
    turn.startedAt === null &&
    turn.nativeTurnId === null &&
    turn.undoneAt === null &&
    turn.taskId === null &&
    (!turn.guest || turn.guest.invitedBy === "user") &&
    isCodexWriterConflict(turn.error)
  );
}

export const ToolItemStatus = z.enum(["running", ...ToolStatus.options]);
export type ToolItemStatus = z.infer<typeof ToolItemStatus>;

export const ContextCompactionStatus = z.enum(["running", "completed", "failed", "interrupted"]);
export type ContextCompactionStatus = z.infer<typeof ContextCompactionStatus>;

/**
 * Who wrote a message the thread received: the user; the agent of the thread that delegated to it; or
 * Suco itself (a delegated task finished, the user declined a delegation).
 */
export const MessageOrigin = z.enum(["user", "agent", "system"]);
export type MessageOrigin = z.infer<typeof MessageOrigin>;

/** Conversations a message references with `@`: at most this many. */
export const MESSAGE_REFERENCES_MAX = 20;
export const MessageReferences = z.array(Id).max(MESSAGE_REFERENCES_MAX);

/** Explicitly selected skill mentions on a user message: at most this many. */
export const MESSAGE_SKILLS_MAX = 64;
export const SKILL_NAME_MAX_LENGTH = 160;
export const SKILL_SOURCE_MAX_LENGTH = 160;
export const SKILL_DESCRIPTION_MAX_LENGTH = 1024;

export const OpaqueSkillIdentity = text()
  .min(1)
  .max(128)
  .regex(/^(?:file|native|session):[a-f0-9]{16,64}$/, "must be an opaque Host-issued skill identity");
export type OpaqueSkillIdentity = z.infer<typeof OpaqueSkillIdentity>;

/**
 * One explicit skill selection inside a user message. `start` and `end` are UTF-16 code-unit offsets
 * (`[start, end)`) into the final persisted message `text` (canonical v38 form: `$name`).
 * Provider-private invocation handles and host paths never appear here.
 */
export const MessageSkillMention = z
  .object({
    start: z.number().int().nonnegative(),
    end: z.number().int().positive(),
    name: text().min(1).max(SKILL_NAME_MAX_LENGTH),
    /** Host-issued opaque identity (`file:` / `native:` / `session:`) for cross-provider resolution. */
    identity: OpaqueSkillIdentity.optional(),
    /** Optional display/disambiguation source label (e.g. `repo`, `project`, `user`, `plugin:figma`). */
    source: text().min(1).max(SKILL_SOURCE_MAX_LENGTH).nullable().optional(),
    /** Display-only description captured at selection time; never used for invocation. */
    description: text().max(SKILL_DESCRIPTION_MAX_LENGTH).optional(),
  })
  .refine((m) => m.start < m.end, "skill mention end must exceed start");
export type MessageSkillMention = z.infer<typeof MessageSkillMention>;

export const MessageSkillMentions = z.array(MessageSkillMention).max(MESSAGE_SKILLS_MAX);

/** Legacy v37 persisted mention shape kept read-only for SQLite row and event-log upcasting. */
const LegacyPersistedSkillMention = z
  .object({
    start: z.number().int().nonnegative(),
    end: z.number().int().positive(),
    name: text().min(1).max(SKILL_NAME_MAX_LENGTH),
    display: z.object({ description: text().max(SKILL_DESCRIPTION_MAX_LENGTH).optional() }).optional(),
    invocation: z.object({
      kind: z.enum(["skill", "skillFile"]),
      path: text().min(1).max(512).optional(),
      source: text().min(1).max(SKILL_SOURCE_MAX_LENGTH).nullable().optional(),
      provider: ProviderId.optional(),
      identity: OpaqueSkillIdentity.optional(),
    }),
  })
  .refine((m) => m.start < m.end, "skill mention end must exceed start");

export const PersistedSkillMention = z.union([MessageSkillMention, LegacyPersistedSkillMention]);
export type PersistedSkillMention = z.infer<typeof PersistedSkillMention>;

/**
 * Normalizes a persisted v37 or v38 skill mention list into canonical v38 `MessageSkillMention[]`,
 * strictly preserving `undefined` (pre-skill legacy records) vs `[]` (explicitly empty).
 */
export function normalizePersistedSkillMentions(raw: unknown): MessageSkillMention[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw)) return undefined;
  const out: MessageSkillMention[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const v38 = MessageSkillMention.safeParse(item);
    if (v38.success && !("invocation" in item)) {
      out.push(v38.data);
      continue;
    }
    const legacy = LegacyPersistedSkillMention.safeParse(item);
    if (legacy.success) {
      const m = legacy.data;
      out.push({
        start: m.start,
        end: m.end,
        name: m.name,
        ...(m.invocation.identity !== undefined ? { identity: m.invocation.identity } : {}),
        ...(m.invocation.source !== undefined ? { source: m.invocation.source } : {}),
        ...(m.display?.description !== undefined ? { description: m.display.description } : {}),
      });
    }
  }
  return out;
}

const isHighSurrogateCode = (code: number) => code >= 0xd800 && code <= 0xdbff;
const isLowSurrogateCode = (code: number) => code >= 0xdc00 && code <= 0xdfff;

function splitsSurrogate(body: string, offset: number): boolean {
  return (
    offset > 0 &&
    offset < body.length &&
    isHighSurrogateCode(body.charCodeAt(offset - 1)) &&
    isLowSurrogateCode(body.charCodeAt(offset))
  );
}

function isLegacyAtSkillSlice(slice: string): boolean {
  if (!slice.startsWith("@") || !slice.endsWith("/SKILL.md")) return false;
  const rel = slice.slice(1);
  if (rel.startsWith("/") || rel.startsWith("~") || rel.includes("\\")) return false;
  for (let i = 0; i < rel.length; i++) {
    const code = rel.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return false;
  }
  const segments = rel.split("/");
  return segments.length >= 2 && segments.every((seg) => seg.length > 0 && seg !== "." && seg !== "..");
}

export interface ValidateSkillMentionsOptions {
  /** Allow historical v37 `/name` and `@<relative>/SKILL.md` slices on read/restore/edit paths. */
  allowLegacySyntax?: boolean;
}

/**
 * Validates that `mentions` are ordered, non-overlapping, within bounds of `body` (UTF-16 code units),
 * respect surrogate boundaries, and match the exact slice of `body` (`$name`, or legacy `/name`/`@.../SKILL.md`
 * when `allowLegacySyntax` is enabled).
 * Returns a diagnostic reason string when invalid, or `null` when valid.
 */
export function validateMessageSkillMentions(
  body: string,
  mentions: readonly MessageSkillMention[],
  options: ValidateSkillMentionsOptions = {},
): string | null {
  if (mentions.length > MESSAGE_SKILLS_MAX) {
    return `too many skill mentions (${mentions.length} > ${MESSAGE_SKILLS_MAX})`;
  }
  let prevEnd = 0;
  for (let i = 0; i < mentions.length; i++) {
    const m = mentions[i]!;
    if (!Number.isInteger(m.start) || !Number.isInteger(m.end) || m.start < 0 || m.end <= m.start) {
      return `skill mention #${i} has invalid range [${m.start}, ${m.end})`;
    }
    if (m.end > body.length) {
      return `skill mention #${i} range [${m.start}, ${m.end}) exceeds text length ${body.length}`;
    }
    if (m.start < prevEnd) {
      return `skill mention #${i} overlaps or is out of order (${m.start} < ${prevEnd})`;
    }
    if (splitsSurrogate(body, m.start) || splitsSurrogate(body, m.end)) {
      return `skill mention #${i} splits a UTF-16 surrogate pair`;
    }
    const slice = body.slice(m.start, m.end);
    const matchesCanonical = slice === `$${m.name}`;
    const matchesLegacy = options.allowLegacySyntax === true && (slice === `/${m.name}` || isLegacyAtSkillSlice(slice));
    if (!matchesCanonical && !matchesLegacy) {
      return `skill mention #${i} slice ${JSON.stringify(slice)} does not match skill ${JSON.stringify(m.name)}`;
    }
    prevEnd = m.end;
  }
  return null;
}

/**
 * Rebases existing skill mentions after a plain-text edit from `prevText` to `nextText` using the maximal
 * common prefix/suffix splice. Mentions wholly before or after the edited region shift cleanly; mentions
 * overlapping the edited region or failing consistency validation are dropped.
 */
export function rebaseSkillMentions(
  prevText: string,
  nextText: string,
  mentions: readonly MessageSkillMention[],
  options: ValidateSkillMentionsOptions = { allowLegacySyntax: true },
): MessageSkillMention[] {
  if (mentions.length === 0) return [];
  if (prevText === nextText) {
    return validateMessageSkillMentions(nextText, mentions, options) === null ? [...mentions] : [];
  }
  const maxPrefix = Math.min(prevText.length, nextText.length);
  let prefix = 0;
  while (prefix < maxPrefix && prevText.charCodeAt(prefix) === nextText.charCodeAt(prefix)) prefix++;
  // Avoid splitting a surrogate pair at the boundary.
  if (splitsSurrogate(prevText, prefix) || splitsSurrogate(nextText, prefix)) prefix--;
  const maxSuffix = Math.min(prevText.length - prefix, nextText.length - prefix);
  let suffix = 0;
  while (
    suffix < maxSuffix &&
    prevText.charCodeAt(prevText.length - 1 - suffix) === nextText.charCodeAt(nextText.length - 1 - suffix)
  ) {
    suffix++;
  }
  if (splitsSurrogate(prevText, prevText.length - suffix) || splitsSurrogate(nextText, nextText.length - suffix)) {
    suffix--;
  }
  const prevTailStart = prevText.length - suffix;
  const delta = nextText.length - prevText.length;
  const rebased: MessageSkillMention[] = [];
  for (const m of mentions) {
    let nextMention: MessageSkillMention | null = null;
    if (m.end <= prefix) {
      nextMention = m;
    } else if (m.start >= prevTailStart) {
      nextMention = { ...m, start: m.start + delta, end: m.end + delta };
    }
    if (nextMention && validateMessageSkillMentions(nextText, [...rebased, nextMention], options) === null) {
      rebased.push(nextMention);
    }
  }
  return rebased;
}

/** User-selected links and a delivered message have different authority. Neither grants artifact access. */
export const SessionContext = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("links"), ownerId: Id, ids: MessageReferences }),
  z.object({ kind: z.literal("incoming"), fromId: Id, fromTitle: z.string(), fromTurnId: Id, replyTo: Id.optional() }),
]);
export type SessionContext = z.infer<typeof SessionContext>;

export function displayReferences(message: {
  references: readonly string[];
  session?: SessionContext;
}): readonly string[] {
  return message.session?.kind === "links" ? message.session.ids : message.references;
}

/** Limits for provider-agnostic message-attached structured questions (e.g. Codex async agentMessage questions). */
export const MESSAGE_QUESTIONS_MAX = 16;
export const MESSAGE_QUESTION_OPTIONS_MAX = 32;
export const MESSAGE_QUESTION_TITLE_MAX_LENGTH = 4096;
export const MESSAGE_QUESTION_OPTION_MAX_LENGTH = 512;
export const MESSAGE_QUESTION_ANSWER_MAX_LENGTH = 8192;
export const MESSAGE_QUESTIONS_MAX_BYTES = 64 * 1024;

export const MessageQuestionOption = text()
  .min(1)
  .max(MESSAGE_QUESTION_OPTION_MAX_LENGTH)
  .refine((value) => value.trim().length > 0, "question option must not be blank");

export const MessageQuestion = z.object({
  title: text()
    .min(1)
    .max(MESSAGE_QUESTION_TITLE_MAX_LENGTH)
    .refine((value) => value.trim().length > 0, "question title must not be blank"),
  /** Suggested answers in display order; empty means free-text only. */
  options: z.array(MessageQuestionOption).max(MESSAGE_QUESTION_OPTIONS_MAX).default([]),
});
export type MessageQuestion = z.infer<typeof MessageQuestion>;

export const MessageQuestions = z
  .array(MessageQuestion)
  .min(1)
  .max(MESSAGE_QUESTIONS_MAX)
  .superRefine((questions, ctx) => {
    const bytes = utf8ByteLength(JSON.stringify(questions));
    if (bytes > MESSAGE_QUESTIONS_MAX_BYTES) {
      ctx.addIssue({
        code: "custom",
        message: `message questions exceed ${MESSAGE_QUESTIONS_MAX_BYTES} byte limit (${bytes} bytes)`,
      });
    }
  });
export type MessageQuestions = z.infer<typeof MessageQuestions>;

/** Associates a targeted reply message with its source assistant message and answered 0-based question indices. */
export const QuestionReplyRef = z.strictObject({
  sourceItemId: Id,
  questionIndices: z
    .array(
      z
        .number()
        .int()
        .nonnegative()
        .max(MESSAGE_QUESTIONS_MAX - 1),
    )
    .min(1)
    .max(MESSAGE_QUESTIONS_MAX)
    .superRefine((indices, ctx) => {
      const seen = new Set<number>();
      for (let i = 0; i < indices.length; i++) {
        const idx = indices[i]!;
        if (seen.has(idx)) {
          ctx.addIssue({
            code: "custom",
            path: [i],
            message: `duplicate questionIndex ${idx}`,
          });
        }
        seen.add(idx);
      }
    }),
});
export type QuestionReplyRef = z.infer<typeof QuestionReplyRef>;

export const MessageQuestionAnswerItem = z.discriminatedUnion("kind", [
  z.strictObject({
    questionIndex: z
      .number()
      .int()
      .nonnegative()
      .max(MESSAGE_QUESTIONS_MAX - 1),
    kind: z.literal("option"),
    optionIndex: z
      .number()
      .int()
      .nonnegative()
      .max(MESSAGE_QUESTION_OPTIONS_MAX - 1),
  }),
  z.strictObject({
    questionIndex: z
      .number()
      .int()
      .nonnegative()
      .max(MESSAGE_QUESTIONS_MAX - 1),
    kind: z.literal("text"),
    text: text()
      .min(1)
      .max(MESSAGE_QUESTION_ANSWER_MAX_LENGTH)
      .refine((value) => value.trim().length > 0, "answer text must not be blank"),
  }),
]);
export type MessageQuestionAnswerItem = z.infer<typeof MessageQuestionAnswerItem>;

const UserMessageContent = z.object({
  kind: z.literal("user_message"),
  /** Ceiling granted to this generation, independent of later follow-ups. Host-generated only. */
  delegationGrant: PermissionMode.optional(),
  /** Main selection at dispatch when a one-turn pick reused the same native conversation.
   * Distinguishes an intentional effort override from a later change to the main picker. */
  oneTurnBase: ModelSelection.optional(),
  /** Permission at request time for a Codex retry when the initial send had no strict precondition. */
  codexRetryPermission: PermissionMode.optional(),
  /** Original request position across repeated retries, so handoff never repeats the request itself. */
  codexRetry: z.object({ mode: z.enum(["resume", "fresh"]), before: z.number().int().positive() }).optional(),
  text: text(),
  resources: MessageResources,
  /** Closed inline asset bindings extracted from prose (never mixed into `resources` attachments). */
  inlineAssets: z.array(InlineAssetBinding).max(ASSET_BINDINGS_MAX).optional(),
  /** Persisted failure reasons for `suco://` candidates rejected at persistence time. */
  failedAssets: z.array(FailedAssetBinding).max(ASSET_BINDINGS_MAX).optional(),
  /** True when inline asset targets exceeded the per-message binding cap and some targets were left unbound. */
  assetBindingTruncated: z.literal(true).optional(),
  origin: MessageOrigin.default("user"),
  /** The delegated task the message is about: the task itself or a follow-up (`agent`), a finished one (`system`). */
  taskId: Id.nullable().default(null),
  /**
   * Conversations the user linked for this message (by pasting a copied session ID): the thread's agent may
   * read them. Set only from what the user sent (`thread.sendMessage`), and on a delegated task's message from
   * the ones its requester has that the task names, never from text alone.
   */
  references: MessageReferences.default([]),
  session: SessionContext.optional(),
  /**
   * Explicitly selected skill mentions in `text`. Omitted (`undefined`) on legacy records from before
   * skill mentions were persisted; empty array (`[]`) on new user messages with no selected skills.
   */
  skills: MessageSkillMentions.optional(),
  /** Steered into a turn already running, rather than the message that started it. */
  steered: z.boolean().optional(),
  /** For another model to speak in one turn (its turn's `guest`); an `agent` one is the inviting agent's note. */
  guest: GuestTurn.optional(),
  /** Generative UI card action that originated this user message (used for cross-restart submitted-state locking). */
  uiAction: UiSubmittedActionRef.optional(),
  /** Targeted reply metadata linking this steered user message to its source assistant question message. */
  questionReply: QuestionReplyRef.optional(),
});

/** Provider-reported phase of an assistant message (`commentary` for work narration, `final` for final answer). */
export const AssistantMessagePhase = z.enum(["commentary", "final"]);
export type AssistantMessagePhase = z.infer<typeof AssistantMessagePhase>;

/**
 * Persisted assistant message content (stored in SQLite `events` / `items` via `item.record`):
 * intentionally excludes transient wire-only `openUiSearch` so `Command.parse` strips it before persistence (M7).
 */
export const PersistedAssistantMessageContent = z.object({
  resources: z.array(ResourceRef).max(ASSET_BINDINGS_MAX).optional(),
  embeddedAssets: z
    .array(
      z
        .int()
        .min(0)
        .max(ASSET_BINDINGS_MAX - 1),
    )
    .max(ASSET_BINDINGS_MAX)
    .optional(),
  /** Indices into `resources` that correspond to explicit Markdown link/image targets (used for delivery deduplication). */
  presentedAssets: z
    .array(
      z
        .int()
        .min(0)
        .max(ASSET_BINDINGS_MAX - 1),
    )
    .max(ASSET_BINDINGS_MAX)
    .optional(),
  assetTargets: z.array(text().max(8192)).max(ASSET_BINDINGS_MAX).optional(),
  /** Persisted failure reasons for `suco://` candidates rejected at persistence time. */
  failedAssets: z.array(FailedAssetBinding).max(ASSET_BINDINGS_MAX).optional(),
  /** True when inline asset targets exceeded the per-message binding cap and some targets were left unbound. */
  assetBindingTruncated: z.literal(true).optional(),
  kind: z.literal("assistant_message"),
  text: text(),
  phase: AssistantMessagePhase.optional(),
  /** Optional structured content blocks (e.g. legacy `suco.ui` or future envelopes); unknown types/versions degrade to `fallbackText`. */
  blocks: z.array(getContentBlockEnvelopeSchema()).max(CONTENT_BLOCKS_MAX_PER_MESSAGE).optional(),
  /** Optional non-secret structured questions attached by the provider; original `text` is never rewritten. */
  questions: MessageQuestions.optional(),
  /** True when synthesized from a running turn's partial stream during `side.promote` (read-only snapshot). */
  partialSnapshot: z.literal(true).optional(),
});
export type PersistedAssistantMessageContent = z.infer<typeof PersistedAssistantMessageContent>;

/** Wire-transport assistant message content (`Item`, `thread.history`, WS `item.recorded`): may carry transient `openUiSearch`. */
export const AssistantMessageContent = PersistedAssistantMessageContent.extend({
  /**
   * Optional transient Host-projected initial visible text for ```` ```openui ```` fences (max 4).
   * Wire-only search projection attached at Host read/push boundaries; never persisted into SQLite.
   */
  openUiSearch: z.array(getOpenUiSearchEntrySchema()).max(OPENUI_SEARCH_MAX_PER_MESSAGE).optional(),
});
export type AssistantMessageContent = z.infer<typeof AssistantMessageContent>;
const ReasoningContent = z.object({ kind: z.literal("reasoning"), text: text() });
/** At most this many images of a tool's result are kept (the rest are left out). */
export const TOOL_IMAGES_MAX = 8;

const PersistedToolCallContent = z.object({
  kind: z.literal("tool_call"),
  tool: ToolCall,
  status: ToolItemStatus,
  /** Tail of the output or the error (last 2000 characters). */
  output: text().nullable(),
  /** Images the tool gave the agent (a screenshot, an image file it looked at), kept as resources to show. */
  resources: z.array(ArtifactRef).max(TOOL_IMAGES_MAX).optional(),
});

const ToolCallContent = PersistedToolCallContent.extend({
  /** History projection only. A nonempty stored output was omitted and can be read with toolOutput: "full". */
  outputDeferred: z.literal(true).optional(),
});

export const ContextCompactionContent = z.object({
  kind: z.literal("context_compaction"),
  status: ContextCompactionStatus,
});
export type ContextCompactionContent = z.infer<typeof ContextCompactionContent>;

/** First-class Host-generated delivery fact committed alongside `artifact.published` (never reported by providers). */
export const ArtifactDeliveryContent = z.strictObject({
  kind: z.literal("artifact_delivery"),
  resources: z.tuple([ArtifactRef]),
});
export type ArtifactDeliveryContent = z.infer<typeof ArtifactDeliveryContent>;

/** The part of an item that varies by kind; the Host adds ids, ordering and timestamps. */
export const ItemContent = z.discriminatedUnion("kind", [
  UserMessageContent,
  AssistantMessageContent,
  ReasoningContent,
  ToolCallContent,
  ContextCompactionContent,
  ArtifactDeliveryContent,
]);
export type ItemContent = z.infer<typeof ItemContent>;
/** Content a provider reports for a turn. Neither search projections nor deferred markers are persisted. */
export const ProviderItemContent = z.discriminatedUnion("kind", [
  PersistedAssistantMessageContent,
  ReasoningContent,
  PersistedToolCallContent,
  ContextCompactionContent,
]);
export type ProviderItemContent = z.infer<typeof ProviderItemContent>;

export const ItemMeta = z.object({
  id: Id,
  threadId: Id,
  turnId: Id,
  /** Position in the thread, across turns. */
  ordinal: z.number().int().positive(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export const Item = z.intersection(ItemMeta, ItemContent);
export type Item = z.infer<typeof Item>;

/**
 * Why a queued message waits for the user: they stopped the turn, the Host restarted, a "send now" may or may
 * not have reached the provider (its session failed before confirming), the conversation was archived, the
 * permission mode changed, skill verification failed, a cross-session delivery awaits release, or the target
 * provider's account/runtime source changed.
 */
export const PauseReason = z.enum([
  "stopped",
  "host_restarted",
  "steer_uncertain",
  "archived",
  "permission_changed",
  "skill_unavailable",
  "skill_check_failed",
  "awaiting_release",
  "provider_changed",
]);
export type PauseReason = z.infer<typeof PauseReason>;

/** A message waiting for the running turn to end. */
export const QueueEntry = z.object({
  /** Becomes the user message's item id once it runs. */
  id: Id,
  threadId: Id,
  text: MessageBody,
  resources: MessageResources,
  /** Closed inline asset bindings preserved across queueing until materialized into `user_message`. */
  inlineAssets: z.array(InlineAssetBinding).max(ASSET_BINDINGS_MAX).optional(),
  /** Persisted failure reasons for `suco://` candidates rejected at queueing/edit time. */
  failedAssets: z.array(FailedAssetBinding).max(ASSET_BINDINGS_MAX).optional(),
  /** True when inline asset targets exceeded the per-message binding cap. */
  assetBindingTruncated: z.literal(true).optional(),
  /** Lower runs first. */
  position: z.number().int(),
  /** "Send now" is being injected into the running turn; skipped when picking the next turn. */
  steering: z.boolean(),
  /** Front-of-queue entry whose explicit skills are being asynchronously verified before turn creation. */
  preparing: z.boolean().default(false),
  /** Set by stop or a Host restart: skipped until the user resumes the queue. */
  pausedAt: Timestamp.nullable(),
  pauseReason: PauseReason.nullable(),
  origin: MessageOrigin.default("user"),
  /**
   * `agent`: the delegated task this message carries (the task or a follow-up), with its `generation`. `system`: the
   * finished task it reports; dropped instead of delivered once that task moved on (a newer follow-up, cancelled).
   */
  taskId: Id.nullable().default(null),
  generation: z.number().int().positive().nullable().default(null),
  /** As the message's `references`. */
  references: MessageReferences.default([]),
  session: SessionContext.optional(),
  /** Explicitly selected skill mentions; omitted (`undefined`) on legacy entries, `[]` when explicitly empty. */
  skills: MessageSkillMentions.optional(),
  /** For another model to speak in the turn it starts (an `agent` one: queued by `invite_reply`, locked as tasks are). */
  guest: GuestTurn.nullable().default(null),
  /** Optional permission mode required when queued; pauses on permission change until user explicitly resumes. */
  expectedPermissionMode: PermissionMode.nullable().optional(),
  /** Generative UI card action that originated this queued message (preserved across dequeue and restart). */
  uiAction: UiSubmittedActionRef.optional(),
  /** Targeted reply metadata for an in-flight or uncertain message-question reply (never auto-dispatched as a turn). */
  questionReply: QuestionReplyRef.optional(),
  createdAt: Timestamp,
});
export type QueueEntry = z.infer<typeof QueueEntry>;

/** A targeted question reply must never be scheduled as an ordinary queued follow-up. */
export function isQuestionReplyEntry(entry: QueueEntry): entry is QueueEntry & { questionReply: QuestionReplyRef } {
  return entry.questionReply !== undefined;
}

/**
 * `answered`: the user replied. `cancelled`: the provider withdrew it (turn interrupted, tool timed out).
 * `expired`: its turn or session ended before an answer (including a Host restart).
 */
export const RequestStatus = z.enum(["pending", "answered", "cancelled", "expired"]);
export type RequestStatus = z.infer<typeof RequestStatus>;

/**
 * Provider delivery outcome for an answered request (carries no answer text):
 * - `pending`: answer committed locally, provider write still in flight
 * - `delivered`: provider write confirmed
 * - `failed`: provider write failed before transmission (or secret vault unavailable)
 * - `uncertain`: write failed mid-stream or Host restarted while delivery was in flight
 */
export const RequestDeliveryStatus = z.enum(["pending", "delivered", "failed", "uncertain"]);
export type RequestDeliveryStatus = z.infer<typeof RequestDeliveryStatus>;

export const RuntimeRequestRecord = RequestTarget.extend({
  id: Id,
  threadId: Id,
  turnId: Id.nullable(),
  /** Position in the thread, in the same sequence as items (history pages over both). */
  ordinal: z.number().int().positive(),
  request: RuntimeRequest,
  status: RequestStatus,
  answer: RuntimeAnswer.nullable(),
  /** Delivery status of an answered request; `null`/omitted on pending/closed or pre-v21 rows. */
  deliveryStatus: RequestDeliveryStatus.nullable().optional(),
  createdAt: Timestamp,
  closedAt: Timestamp.nullable(),
});
export type RuntimeRequestRecord = z.infer<typeof RuntimeRequestRecord>;
