import { z } from "zod";
import { DelegationInputs } from "./resources.ts";

/** One live provider binding. Host-owned delegation approvals have no provider binding. */
export const RuntimeInstanceId = z.uuid();
export type RuntimeInstanceId = z.infer<typeof RuntimeInstanceId>;
export const RequestTarget = z.object({
  runtimeInstanceId: RuntimeInstanceId.nullable(),
  pendingVersion: z.number().int().positive(),
});
export type RequestTarget = z.infer<typeof RequestTarget>;
export function requestTarget({ runtimeInstanceId, pendingVersion }: RequestTarget): RequestTarget {
  return { runtimeInstanceId, pendingVersion };
}
import { Timestamp } from "./ids.ts";
import { ModelSelection, PermissionMode } from "./providers.ts";
import { text } from "./text.ts";

// What a running turn produces, normalized across providers: tool calls, requests that
// need the user, and token usage. Used by the Host's adapters and orchestration events.

/** Limits for normalized interactive user-input requests and answers (`kind: "user_input"`). */
export const USER_INPUT_QUESTIONS_MAX = 16;
export const USER_INPUT_OPTIONS_MAX = 32;
export const USER_INPUT_ID_MAX_LENGTH = 128;
export const USER_INPUT_LABEL_MAX_LENGTH = 256;
export const USER_INPUT_TEXT_MAX_LENGTH = 4096;
export const USER_INPUT_ANSWER_TEXT_MAX_LENGTH = 8192;
export const USER_INPUT_MAX_BYTES = 64 * 1024;

const FORBIDDEN_RECORD_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/** Pure UTF-8 byte length (no Node `Buffer` or DOM `TextEncoder` dependency, QuickJS-safe). */
export function utf8ByteLength(value: string): number {
  let bytes = 0;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < value.length) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

const UserInputId = text()
  .min(1)
  .max(USER_INPUT_ID_MAX_LENGTH)
  .refine((id) => !FORBIDDEN_RECORD_KEYS.has(id), "id must not be a reserved prototype key");

export const UserInputOption = z.object({
  id: UserInputId,
  label: text().min(1).max(USER_INPUT_LABEL_MAX_LENGTH),
  description: text().max(USER_INPUT_TEXT_MAX_LENGTH).nullable().optional(),
  preview: text().max(USER_INPUT_TEXT_MAX_LENGTH).nullable().optional(),
});
export type UserInputOption = z.infer<typeof UserInputOption>;

export const UserInputMode = z.enum(["single", "multiple", "text"]);
export type UserInputMode = z.infer<typeof UserInputMode>;

export const UserInputQuestionFallback = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("question_number"), number: z.number().int().positive() }),
  z.object({ kind: z.literal("reply_prompt") }),
]);
export type UserInputQuestionFallback = z.infer<typeof UserInputQuestionFallback>;

export const UserInputQuestion = z.object({
  id: UserInputId,
  header: text().max(USER_INPUT_LABEL_MAX_LENGTH).nullable().default(null),
  question: text().min(1).max(USER_INPUT_TEXT_MAX_LENGTH),
  /** Present only when the Host synthesized a fallback `question` because the provider omitted a title/description. */
  questionFallback: UserInputQuestionFallback.optional(),
  mode: UserInputMode,
  options: z.array(UserInputOption).max(USER_INPUT_OPTIONS_MAX).default([]),
  allowOther: z.boolean().default(false),
  isSecret: z.boolean().default(false),
  required: z.boolean().default(true),
});
export type UserInputQuestion = z.infer<typeof UserInputQuestion>;

export const UserInputQuestionAnswer = z.object({
  optionIds: z.array(UserInputId).max(USER_INPUT_OPTIONS_MAX).default([]),
  text: text().max(USER_INPUT_ANSWER_TEXT_MAX_LENGTH).nullable().default(null),
  redacted: z.boolean().optional(),
});
export type UserInputQuestionAnswer = z.infer<typeof UserInputQuestionAnswer>;

export const FileChangeKind = z.enum(["add", "modify", "delete", "rename"]);

/** Provider-agnostic semantic category for `other` tool calls (grouping and icons). */
export const ToolCategory = z.enum(["read", "list", "search", "web", "image", "skill", "agent", "tool"]);
export type ToolCategory = z.infer<typeof ToolCategory>;

/** Provider-agnostic parsed sub-actions of a shell command execution. */
export const CommandAction = z.discriminatedUnion("type", [
  z.object({ type: z.literal("read"), name: z.string(), path: z.string() }),
  z.object({ type: z.literal("list"), path: z.string().nullable() }),
  z.object({ type: z.literal("search"), query: z.string().nullable(), path: z.string().nullable() }),
  z.object({ type: z.literal("unknown"), command: z.string() }),
]);
export type CommandAction = z.infer<typeof CommandAction>;

export const ToolCall = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("command"),
    command: z.string(),
    cwd: z.string().nullable(),
    /** Optional human-readable description supplied by the provider. */
    title: z.string().optional(),
    /** Optional parsed semantic actions carried by the command. */
    actions: z.array(CommandAction).optional(),
  }),
  z.object({
    kind: z.literal("file_change"),
    changes: z.array(z.object({ path: z.string(), change: FileChangeKind })),
  }),
  z.object({ kind: z.literal("mcp"), server: z.string(), tool: z.string(), input: z.unknown() }),
  z.object({ kind: z.literal("web_search"), query: z.string() }),
  /** Anything else (Read, Grep, sub-agents, future provider tools), optionally normalized with `title` and `category`. */
  z.object({
    kind: z.literal("other"),
    name: z.string(),
    input: z.unknown(),
    title: z.string().optional(),
    category: ToolCategory.optional(),
  }),
]);
export type ToolCall = z.infer<typeof ToolCall>;

export const ToolStatus = z.enum(["completed", "failed", "declined", "interrupted"]);
export type ToolStatus = z.infer<typeof ToolStatus>;

/** Something the agent is waiting on the user for. */
export const RuntimeRequest = z
  .discriminatedUnion("kind", [
    /** Run a tool (command, file edit, MCP tool, …). `allowForSession`: the provider can remember the approval. */
    z.object({
      kind: z.literal("tool_approval"),
      /** At request time, never inferred from the parent thread or a subsequent mode switch. */
      effectivePermissionMode: PermissionMode.nullable().optional(),
      tool: ToolCall,
      reason: z.string().nullable(),
      allowForSession: z.boolean(),
    }),
    /** Leave plan mode and execute this plan. */
    z.object({ kind: z.literal("plan_approval"), plan: z.string() }),
    /**
     * The delegation requires higher permissions or an extra-billing speed tier.
     * Asked by Suco itself, not a provider: it outlives the turn and a Host restart.
     */
    z.object({
      kind: z.literal("delegation_approval"),
      /** Selected at submission, retained while pending. Separate from the task's returned deliverables. */
      inputResources: DelegationInputs.optional(),
      taskId: z.string(),
      title: z.string(),
      task: z.string(),
      target: ModelSelection,
      permissionMode: PermissionMode,
      requesterMode: PermissionMode,
      /** Catalog label captured when the delegation was requested, even across Host restarts. */
      extraBillingSpeed: z.string().min(1).optional(),
      /** Where the child runs (`null`: a scratch folder). */
      projectId: z.string().nullable().default(null),
      /**
       * A new task's conversations to pass on, as counted when it was asked for (at most `MESSAGE_REFERENCES_MAX`,
       * 20); absent in requests from before they were kept, and for a follow-up (see `followup`).
       */
      references: z.array(z.string()).max(20).optional(),
      /**
       * Chat-only session links (`session.kind === "links"`) passed to a new task, settled at request time so
       * approval pauses preserve structured `referencedThreads` without escalating them into `references`.
       */
      sessionLinks: z.array(z.string()).max(20).optional(),
      /**
       * A follow-up to a task whose child runs looser than the requester now: approving queues this message, with the
       * conversations it passes on as counted when it was asked for (at most `MESSAGE_REFERENCES_MAX`, 20; absent in
       * requests from before they were kept).
       */
      followup: z
        .object({
          messageId: z.string(),
          message: z.string(),
          references: z.array(z.string()).max(20).optional(),
          sessionLinks: z.array(z.string()).max(20).optional(),
        })
        .nullable()
        .default(null),
    }),
    /**
     * An MCP server asks for input (elicitation): a form described by `schema`, or a page to open (`url`, e.g. an
     * OAuth sign-in).
     */
    z.object({
      kind: z.literal("elicitation"),
      server: z.string(),
      message: z.string(),
      schema: z.unknown(),
      /**
       * The form was too large to store whole (`schema` holds a preview): it can be declined or cancelled, not
       * filled in, since required fields may be missing from what the user sees.
       */
      schemaTruncated: z.boolean(),
      url: z.string().nullable(),
    }),
    /**
     * Normalized interactive agent prompt (Codex `item/tool/requestUserInput`, Antigravity native `ask_question`): 1–16 structured questions with single/multiple choice, free text, or secret input.
     */
    z.object({
      kind: z.literal("user_input"),
      questions: z.array(UserInputQuestion).min(1).max(USER_INPUT_QUESTIONS_MAX),
      blocking: z.boolean().default(true),
      /** Non-null when Host enforces an idle auto-resolve deadline (e.g. Codex `isBlocking: false` 120s). */
      autoResolveAt: Timestamp.nullable().optional(),
      /** Optional top-level framing text when distinct from per-question prompts. */
      promptMessage: text().max(USER_INPUT_TEXT_MAX_LENGTH).nullable().optional(),
    }),
  ])
  .superRefine((value, ctx) => {
    if (value.kind !== "user_input") return;
    const questionIds = new Set<string>();
    for (let i = 0; i < value.questions.length; i++) {
      const q = value.questions[i]!;
      if (questionIds.has(q.id)) {
        ctx.addIssue({
          code: "custom",
          path: ["questions", i, "id"],
          message: `duplicate question id "${q.id}"`,
        });
      }
      questionIds.add(q.id);
      const optionIds = new Set<string>();
      for (let j = 0; j < q.options.length; j++) {
        const opt = q.options[j]!;
        if (optionIds.has(opt.id)) {
          ctx.addIssue({
            code: "custom",
            path: ["questions", i, "options", j, "id"],
            message: `duplicate option id "${opt.id}" in question "${q.id}"`,
          });
        }
        optionIds.add(opt.id);
      }
    }
    const bytes = utf8ByteLength(JSON.stringify(value));
    if (bytes > USER_INPUT_MAX_BYTES) {
      ctx.addIssue({
        code: "custom",
        message: `user_input request exceeds ${USER_INPUT_MAX_BYTES} byte limit (${bytes} bytes)`,
      });
    }
  });
export type RuntimeRequest = z.infer<typeof RuntimeRequest>;

const UserInputAnswersMap = z
  .unknown()
  .superRefine((raw, ctx) => {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return;
    for (const key of Object.keys(raw as Record<string, unknown>)) {
      if (FORBIDDEN_RECORD_KEYS.has(key)) {
        ctx.addIssue({
          code: "custom",
          path: [key],
          message: `answer key "${key}" is forbidden`,
        });
      }
    }
  })
  .pipe(z.record(UserInputId, UserInputQuestionAnswer));

export const RuntimeAnswer = z
  .discriminatedUnion("kind", [
    z.object({ kind: z.literal("approve"), scope: z.enum(["once", "session"]) }),
    z.object({ kind: z.literal("deny"), message: z.string().max(2000).nullable() }),
    z.object({
      kind: z.literal("elicitation"),
      action: z.enum(["accept", "decline", "cancel"]),
      /** MCP elicitation values are primitives or string lists. */
      content: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.array(z.string())])).nullable(),
    }),
    z.object({
      kind: z.literal("user_input"),
      action: z.enum(["submit", "decline", "cancel"]),
      answers: UserInputAnswersMap.default({}),
    }),
  ])
  .superRefine((value, ctx) => {
    if (value.kind !== "user_input") return;
    for (const key of Object.keys(value.answers)) {
      if (FORBIDDEN_RECORD_KEYS.has(key)) {
        ctx.addIssue({
          code: "custom",
          path: ["answers", key],
          message: `answer key "${key}" is forbidden`,
        });
      }
    }
    const bytes = utf8ByteLength(JSON.stringify(value));
    if (bytes > USER_INPUT_MAX_BYTES) {
      ctx.addIssue({
        code: "custom",
        message: `user_input answer exceeds ${USER_INPUT_MAX_BYTES} byte limit (${bytes} bytes)`,
      });
    }
  });
export type RuntimeAnswer = z.infer<typeof RuntimeAnswer>;

/**
 * A provider-reported category of context tokens with an optional stable id.
 */
export const ContextCategory = z.object({
  id: z.string().max(64).nullable(),
  name: z.string().max(120),
  tokens: z.number().int().nonnegative(),
});
export type ContextCategory = z.infer<typeof ContextCategory>;

export const TokenUsage = z.object({
  inputTokens: z.number().int().nonnegative(),
  cachedInputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  /** Tokens in the context window after this turn, when the provider reports it. */
  contextTokens: z.number().int().nonnegative().nullable(),
  contextWindow: z.number().int().positive().nullable(),
  /** What those tokens are, by kind, when the provider says; absent otherwise and in turns from before. */
  contextCategories: z.array(ContextCategory).max(32).optional(),
});
export type TokenUsage = z.infer<typeof TokenUsage>;
