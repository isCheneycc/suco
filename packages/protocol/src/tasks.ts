import { ResourceRef, TASK_DELIVERABLES_MAX } from "./resources.ts";
import { z } from "zod";
import { Id, Timestamp } from "./ids.ts";
import { Effort, EffortSource, ModelSelection, PermissionMode, type ProviderId } from "./providers.ts";
import { text } from "./text.ts";

// Delegated tasks: a thread's agent hands work to a child thread, which runs on its own;
// when it finishes, the requester is woken to read the result.

/** Task text; longer context goes through files or `thread_read`. */
export const TASK_MAX_LENGTH = 64 * 1024;
/** What the delegation block shows of the result; the whole reply stays in the child thread. */
export const TASK_SUMMARY_MAX_LENGTH = 2_000;
/** At most this long, the short summary a child conversation's agent may give with `report_to_parent`. */
export const PARENT_REPORT_SUMMARY_MAX_LENGTH = 500;
/**
 * How the message Suco queues on the parent for `report_to_parent` (`thread.reportToParent`) starts. Its text is for
 * the parent's agent: the client shows a line naming the child it came from instead.
 */
export const PARENT_REPORT_PREFIX = "[Suco] Report from conversation ";
export const isParentReport = (message: string): boolean => message.startsWith(PARENT_REPORT_PREFIX);
/** How much of the user's message names a wave (`Task.waveTitle`). */
export const TASK_WAVE_TITLE_MAX_LENGTH = 120;
/** Delegation depth below a thread the user started (fixed at 2 in v0.1). */
export const MAX_DELEGATION_DEPTH = 2;

/**
 * Where a delegated task may write: paths relative to the child's project folder, folders or files. v0.1
 * asks for it in the task and checks each of the child's turns once it ended (`ScopeCheck`); it does not block writes
 * elsewhere.
 */
export const WRITE_SCOPE_MAX = 20;
export const WriteScope = z.array(text().min(1).max(500)).min(1).max(WRITE_SCOPE_MAX);
export type WriteScope = z.infer<typeof WriteScope>;
/** Files outside a write scope a check keeps at most (`more` says there were others). */
export const SCOPE_PATHS_MAX = 500;
/** Of those, what `task_status` lists (it counts all of them). */
export const OUTSIDE_LISTED_MAX = 50;

/**
 * What a task with a write scope changed outside it so far: each of its child's turns checked once it ended, from the
 * checkpoint before it to the files saved at its end (edits by others before or after a turn do not count), the files
 * gathered over all of them. `throughTurnId`: the last turn checked. `error`: why the latest turn that could not be
 * checked could not (e.g. not a git repository); the others still count.
 */
export const ScopeCheck = z.object({
  throughTurnId: Id.nullable().default(null),
  paths: z.array(z.string()).max(SCOPE_PATHS_MAX),
  more: z.boolean().default(false),
  error: text().max(2000).nullable(),
});
export type ScopeCheck = z.infer<typeof ScopeCheck>;

/**
 * `pending_approval`: waiting for approval of higher permissions or an extra-billing speed tier.
 * `running`: the child works on it (or on a follow-up), or waits for tasks it delegated itself. The rest are final
 * for the current generation; a follow-up makes it `running` again.
 */
export const TaskStatus = z.enum([
  "pending_approval",
  "running",
  "completed",
  "failed",
  "interrupted",
  "cancelled",
  "denied",
]);
export type TaskStatus = z.infer<typeof TaskStatus>;
export const ACTIVE_TASK_STATUSES: readonly TaskStatus[] = ["pending_approval", "running"];

/** `task_only`: the task text alone. `with_summary`: plus a summary of the discussion, written by the requester. */
export const TaskContextMode = z.enum(["task_only", "with_summary"]);
export type TaskContextMode = z.infer<typeof TaskContextMode>;

/**
 * Where the delegation came from: `user` when the message the requester's agent was working on names the
 * target with `@model` (`modelMention`), else `agent`. Tasks before v0.1's `@` mentions were `user` when the client
 * created them directly.
 */
export const TaskSource = z.enum(["agent", "user"]);
export type TaskSource = z.infer<typeof TaskSource>;

export const WorkspaceMode = z.enum(["shared", "worktree"]);
export const Task = z.object({
  resources: z.array(ResourceRef).max(TASK_DELIVERABLES_MAX).optional(),
  /** Total distinct deliverables produced in the settled generation (may exceed `TASK_DELIVERABLES_MAX` on native image overflow). */
  totalDeliverables: z.number().int().nonnegative().optional(),
  /** True when the settled generation exceeded `TASK_DELIVERABLES_MAX` and `resources` was truncated. */
  deliverablesTruncated: z.literal(true).optional(),
  workspaceMode: WorkspaceMode.optional(),
  workspaceId: Id.optional(),
  id: Id,
  requesterThreadId: Id,
  /** Created once the task may run (right away, or when the user approves). */
  childThreadId: Id,
  title: text().max(200),
  task: text().min(1).max(TASK_MAX_LENGTH),
  /** `with_summary`: the requester's summary of the discussion, given to the child before the task. */
  context: text().max(TASK_MAX_LENGTH).nullable(),
  /** Where the child runs (the requester's project unless the agent named another). */
  projectId: Id.nullable(),
  target: ModelSelection,
  /** Model/speed snapshot for this generation only. Never changes the child setting. */
  followupModel: ModelSelection.optional(),
  contextMode: TaskContextMode,
  permissionMode: PermissionMode,
  /** Where the child may write (`WriteScope`), `null`: anywhere its permission mode allows. */
  writeScope: WriteScope.nullable().default(null),
  /** What the turns checked so far changed outside `writeScope`; `null` until the first is checked. */
  scopeCheck: ScopeCheck.nullable().default(null),
  source: TaskSource,
  /** Bumped by every follow-up and by cancel: a result or wake-up of an older generation is stale. */
  generation: z.number().int().positive(),
  status: TaskStatus,
  /** Start of the child's last reply for the current generation, once it finished. */
  summary: z.string().max(TASK_SUMMARY_MAX_LENGTH).nullable(),
  /** The raw error of a failed generation. */
  error: z.string().nullable(),
  /**
   * The task the requester itself was working on when it delegated, and that task's generation: this one belongs
   * to it, so the requester's task waits for this one's result before it hands back. `null`
   * for a delegation the user made, or one made outside a task.
   */
  outerTaskId: Id.nullable(),
  outerGeneration: z.number().int().positive().nullable(),
  /** When the current generation started running (`null` while it waits for approval). */
  startedAt: Timestamp.nullable(),
  /** Accumulated active work duration across completed generations, in milliseconds. */
  workMs: z.number().int().nonnegative().default(0),
  /** The child's turn whose reply is the current result: the one that settled the generation. */
  resultTurnId: Id.nullable(),
  /** Actual model selection executed by `resultTurnId`, when recorded or differing from `target`. */
  resultModel: ModelSelection.optional(),
  /** Actual reasoning effort applied to `resultTurnId`, when recorded. */
  resultAppliedEffort: Effort.nullable().optional(),
  /** How `resultAppliedEffort` was resolved for `resultTurnId`, when recorded. */
  resultEffortSource: EffortSource.optional(),
  /** Position in the requester's thread (the item/request sequence): where the delegation block shows. */
  ordinal: z.number().int().positive(),
  /**
   * `#N`: the task's number in its task tree (the conversation the user started and everything delegated below it),
   * given in creation order and kept: deleting tasks leaves the others' numbers as they are, and a new task never
   * gets one that was used. `0` only in an event replayed from before numbers were kept, for a task deleted since.
   */
  number: z.number().int().nonnegative(),
  /**
   * The wave the task belongs to (the delegations Tab groups by it): what set the work going, the user's message to
   * the conversation that delegated (later turns of the same request, a wake-up, count too), or the outer task's
   * wave for a task delegated while working on one, so a task chain stays together. Opaque: the id of that message,
   * or of the task itself when no request of the user's led to it.
   */
  waveId: Id,
  /** How the wave reads: the start of the user's message, or the task's title when the wave is the task's own. */
  waveTitle: z.string().max(TASK_WAVE_TITLE_MAX_LENGTH),
  /** When the wave began (the message was sent, or the task created). */
  waveStartedAt: Timestamp,
  createdAt: Timestamp,
  updatedAt: Timestamp,
  completedAt: Timestamp.nullable(),
});
export type Task = z.infer<typeof Task>;

/**
 * How a message names another conversation the user linked by pasting its copied session ID into the
 * composer: the agent reads it with Suco's `thread_read`, which allows it because the user's own message
 * names it. The client hides the marker.
 */
export function threadReference(threadId: string): string {
  return `[suco-thread:${threadId}]`;
}
/** Matches `threadReference` markers (global: for `replace`). */
export const THREAD_REFERENCE_PATTERN = /\[suco-thread:[^\]\s]+\]/g;

/** The conversations `message` names with `threadReference` markers, each once, in order. */
export function threadReferencesIn(message: string): string[] {
  const ids = [...message.matchAll(THREAD_REFERENCE_PATTERN)].map((m) => m[0].slice("[suco-thread:".length, -1));
  return [...new Set(ids)];
}

/**
 * What the user locked a picked model to: `reply` to answer in this conversation
 * (`invite_reply`), `delegate` to work in the background (`delegate_task`). Without one, the agent decides.
 */
export const MENTION_MODES = ["reply", "delegate"] as const;
export type MentionMode = (typeof MENTION_MODES)[number];

/**
 * How a message names a model the user picked with `@`: the message still goes to the conversation's own
 * model, which involves exactly this one where the user asks it to; `mode`, when the user locked how, in the marker's
 * name (`{suco-model-reply:…}`, `{suco-model-delegate:…}`), so a model id is always the rest, whatever it holds.
 * Braces, not brackets: model ids may have them (`[1m]`). The client hides the marker.
 */
export function modelMention(
  provider: ProviderId,
  model: string,
  mode: MentionMode | null = null,
  effort: Effort | null = null,
): string {
  return `{suco-model${mode ? `-${mode}` : ""}${effort ? `;effort=${effort}` : ""}:${provider}/${model}}`;
}
// Keep metadata before the colon. Model ids may themselves contain slashes, brackets or semicolons.
const efforts = Effort.options.join("|");
const prefix = String.raw`\{suco-model(?:-reply|-delegate)?(?:;effort=(?:${efforts}))?:`;
const target = String.raw`([a-z0-9][a-z0-9_-]*)\/([^}\s]+)\}`;
export const MODEL_MENTION_PATTERN = new RegExp(prefix + String.raw`[^}\s]+\}`, "g");
// Captures mode, effort, provider, model.
const MODEL_MENTION_PARTS = new RegExp(
  String.raw`\{suco-model(?:-(reply|delegate))?(?:;effort=(${efforts}))?:` + target,
  "g",
);
// The native markdown renderer depends on the stable label, provider, model capture order.
export const PICKED_MODEL_PATTERN = new RegExp(String.raw`@([^@\n{]*?)` + prefix + target, "g");

/** A model a message names (`modelMention`). */
export interface ModelMention {
  provider: ProviderId;
  model: string;
  mode: MentionMode | null;
  effort?: Effort;
}

/** The models `message` names with `modelMention` markers, in order, each time it names one. */
export function modelMentionsIn(message: string): ModelMention[] {
  return [...message.matchAll(MODEL_MENTION_PARTS)].map((m) => ({
    provider: m[3] as ProviderId,
    model: m[4]!,
    ...(m[2] ? { effort: m[2] as Effort } : {}),
    mode: (m[1] as MentionMode | undefined) ?? null,
  }));
}

/**
 * A user message as the user sees it: model mentions and the markers of the conversations they picked
 * (`references`) left out. Other text that looks like a conversation marker stays as written; without
 * `references` (a draft, a task text), every marker goes.
 */
export function shownText(message: string, references?: readonly string[]): string {
  return message
    .replace(MODEL_MENTION_PATTERN, "")
    .replace(THREAD_REFERENCE_PATTERN, (marker) =>
      !references || references.some((id) => marker === threadReference(id)) ? "" : marker,
    );
}
