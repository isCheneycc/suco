import { deliverableOf, parseAssetLocator } from "@suco/protocol";
import { VisualDelivery, type VisualDeliveryPort } from "../harnesses/visualDelivery.ts";
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import {
  cutText,
  Effort,
  type EffortSource,
  MAX_DELEGATION_DEPTH,
  MAX_GUEST_CHAIN,
  type ModelSelection,
  PermissionMode,
  ProviderId,
  type ProviderSnapshot,
  resolveEffectiveDefaultEffort,
  resolveExecutionEffort,
  TASK_MAX_LENGTH,
  type Task,
  TaskContextMode,
  OUTSIDE_LISTED_MAX,
  PARENT_REPORT_SUMMARY_MAX_LENGTH,
  type Thread,
  type Turn,
  UnsupportedEffortError,
  WRITE_SCOPE_MAX,
  WorkspaceMode,
} from "@suco/protocol";
import type { Worktrees } from "../workspaces/worktree.ts";
import { z } from "zod";
import { atLeastAsStrict, delegatedMode } from "../harnesses/permissions.ts";
import type { ProviderRegistry } from "../harnesses/registry.ts";
import type { Log } from "../log.ts";
import type { Envelope, Orchestrator } from "../orchestration/orchestrator.ts";
import { reportMessageId } from "../orchestration/taskDecider.ts";
import { CommandRejected } from "../orchestration/types.ts";
import { CHUNK_UNITS, chunkCount, chunkOf, handoffRecords, renderRecord } from "../sessions/handoff.ts";
import { checkTurn, gatherChecks, normalizeWriteScope, type TurnChanges } from "./writeScope.ts";

// The Suco MCP tools every thread's agent gets. One endpoint for the whole Host; the bearer
// token says which thread calls. Suco's tools are pre-approved in both providers, so every check that
// matters (who owns a task, the depth limit, a looser permission mode) is made here.

/** What the tools expect, also the shape of the examples in their error messages (models guess arguments). */
const ModelTarget = z.strictObject({
  provider: ProviderId,
  model: z.string().min(1).optional(),
  effort: Effort.optional(),
});
const DelegateArgs = z.strictObject({
  workspaceMode: WorkspaceMode.optional(),
  task: z.string().trim().min(1).max(TASK_MAX_LENGTH),
  target: ModelTarget,
  title: z.string().trim().min(1).max(200).optional(),
  contextMode: TaskContextMode.optional(),
  summary: z.string().trim().min(1).max(TASK_MAX_LENGTH).optional(),
  permissionMode: PermissionMode.optional(),
  projectId: z.string().min(1).optional(),
  writeScope: z.array(z.string().max(500)).min(1).max(WRITE_SCOPE_MAX).optional(),
  clientRequestId: z.string().min(1).max(200).optional(),
});
const TaskArgs = z.strictObject({ taskId: z.string().min(1) });
const StatusArgs = z.strictObject({ taskId: z.string().min(1), replyId: z.string().min(1).optional() });
const FollowupArgs = z.strictObject({
  taskId: z.string().min(1),
  message: z.string().trim().min(1).max(TASK_MAX_LENGTH),
});
const InviteArgs = z.strictObject({
  target: ModelTarget,
  message: z.string().trim().min(1).max(TASK_MAX_LENGTH),
  clientRequestId: z.string().min(1).max(200).optional(),
});
const ReportArgs = z.strictObject({
  message: z.string().trim().min(1).max(TASK_MAX_LENGTH),
  summary: z.string().trim().min(1).max(PARENT_REPORT_SUMMARY_MAX_LENGTH).optional(),
  clientRequestId: z.string().min(1).max(200).optional(),
});
/** At most this many ids in one `thread_read`. */
const READ_IDS_MAX = 100;
const ReadArgs = z.strictObject({
  threadId: z.string().min(1).optional(),
  ids: z
    .array(z.string().regex(/^[re]\d+$/))
    .max(READ_IDS_MAX)
    .optional(),
  limit: z.number().int().min(1).max(100).optional(),
  chunk: z.number().int().min(0).max(1_000_000).optional(),
});
const NoArgs = z.strictObject({});

const STATIC_EXAMPLES: Record<string, string> = {
  task_followup: `{"taskId": "<taskId from delegate_task>", "message": "Also check the tests"}`,
  task_status: `{"taskId": "<taskId from delegate_task>"}`,
  task_cancel: `{"taskId": "<taskId from delegate_task>"}`,
  thread_read: `{"ids": ["r12", "r13"]}`,
  thread_read_chunk: `{"ids": ["r161"], "chunk": 3}`,
  report_to_parent: `{"message": "Findings: the login bug comes from the expired token check in src/auth.ts; fixed and tested.", "summary": "Login bug found and fixed"}`,
  capabilities: "{}",
};

function exampleTarget(snapshots: readonly ProviderSnapshot[], withEffort: boolean): Record<string, string> {
  const withModels =
    snapshots.find((s) => s.status.state === "ready" && (s.models?.length ?? 0) > 0) ??
    snapshots.find((s) => (s.models?.length ?? 0) > 0);
  const chosen = withModels ?? snapshots[0];
  const provider = chosen?.provider ?? "<provider from capabilities>";
  const models = chosen?.models ?? [];
  const modelInfo = models.find((m) => m.isDefault) ?? models[0];
  const target: Record<string, string> = {
    provider,
    model: modelInfo?.id ?? "<model id from capabilities>",
  };
  if (withEffort && modelInfo && modelInfo.efforts.length > 0) {
    target.effort = modelInfo.defaultEffort ?? modelInfo.efforts[0]!;
  }
  return target;
}

function exampleFor(tool: string, snapshots: readonly ProviderSnapshot[]): string {
  if (tool === "delegate_task") {
    return JSON.stringify({
      task: "Review the change in src/auth.ts for bugs and report them",
      target: exampleTarget(snapshots, true),
    });
  }
  if (tool === "invite_reply") {
    return JSON.stringify({
      target: exampleTarget(snapshots, false),
      message: "What do you think of the plan above? Point out the riskiest step.",
    });
  }
  return STATIC_EXAMPLES[tool] ?? "{}";
}

export interface McpTool {
  name: string;
  description: string;
  inputSchema: object;
}

function buildTools(snapshots: readonly ProviderSnapshot[]): McpTool[] {
  const providers = snapshots.map((s) => s.provider);
  const providerSchema = providers.length > 0 ? { type: "string", enum: [...providers] } : { type: "string" };
  return [
    {
      name: "delegate_task",
      description:
        "Hand a task to another model, which works on it in a child conversation of this one. Returns at once; do not wait or poll: end your turn. Suco messages you when it finishes. " +
        `Example: ${exampleFor("delegate_task", snapshots)}`,
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["task", "target"],
        properties: {
          task: {
            type: "string",
            description: "What to do, self-contained: the child does not see this conversation.",
          },
          target: {
            type: "object",
            additionalProperties: false,
            required: ["provider"],
            properties: {
              provider: providerSchema,
              model: {
                type: "string",
                description: "A model id from the capabilities tool; default: the provider's default.",
              },
              effort: { type: "string", enum: Effort.options },
            },
          },
          title: { type: "string", description: "A short name for the task (default: its first line)." },
          contextMode: {
            type: "string",
            enum: ["task_only", "with_summary"],
            description: "with_summary needs summary.",
          },
          summary: { type: "string", description: "A summary of the discussion so far, given before the task." },
          permissionMode: {
            type: "string",
            enum: PermissionMode.options,
            description: "Default: this conversation's. A looser one may need the user's approval.",
          },
          workspaceMode: {
            type: "string",
            enum: WorkspaceMode.options,
            description:
              "Share the current checkout by default. Choose worktree for a new branch and isolated working directory.",
          },
          projectId: { type: "string", description: "Another Suco project to run in (default: this one's)." },
          writeScope: {
            type: "array",
            items: { type: "string" },
            description:
              "Paths of the child's project folder it may change (folders or files, relative). The child is asked to stay inside; task_status lists changed files outside once it is done. Default: no limit beyond its permission mode.",
          },
          clientRequestId: { type: "string", description: "Makes a retried call create the task only once." },
        },
      },
    },
    {
      name: "task_followup",
      description: `Send more work on a task you delegated to the same child conversation (rework, a follow-up question). Example: ${STATIC_EXAMPLES.task_followup}`,
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["taskId", "message"],
        properties: { taskId: { type: "string" }, message: { type: "string" } },
      },
    },
    {
      name: "turn_assets",
      description:
        "List this turn's images and files, including screenshots from tools. Embed an image using ![alt](suco://...) or link a file using [label](suco://...).",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
    },
    {
      name: "view_resource",
      description:
        "See an immutable Suco image only when you need its pixels. Use the URI directly to show it to the user.",
      inputSchema: {
        type: "object",
        properties: { uri: { type: "string" } },
        required: ["uri"],
        additionalProperties: false,
      },
    },
    {
      name: "task_status",
      description: `The state and, once finished, the full result of a task you delegated; with replyId (an older Suco message may name one), that reply of its child conversation. Example: ${STATIC_EXAMPLES.task_status}`,
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["taskId"],
        properties: { taskId: { type: "string" }, replyId: { type: "string" } },
      },
    },
    {
      name: "task_cancel",
      description: `Stop a task you delegated, with everything it delegated in turn. Example: ${STATIC_EXAMPLES.task_cancel}`,
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["taskId"],
        properties: { taskId: { type: "string" } },
      },
    },
    {
      name: "invite_reply",
      description:
        "Hand another model the floor in this conversation for one reply: it is queued and answers once your turn ends (after any message queued before it), here in the main conversation, in its own words, with what was said so far (no child conversation, and this conversation's model stays yours). For its view, an answer or a comment the user should see from it directly. Work in the background or a review that must not see this conversation: delegate_task. Returns at once: end your turn and do not repeat or summarize its reply. " +
        `Example: ${exampleFor("invite_reply", snapshots)}`,
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["target", "message"],
        properties: {
          target: {
            type: "object",
            additionalProperties: false,
            required: ["provider"],
            properties: {
              provider: providerSchema,
              model: {
                type: "string",
                description: "A model id from the capabilities tool; default: the provider's default.",
              },
              effort: { type: "string", enum: Effort.options },
            },
          },
          message: {
            type: "string",
            description: "What you ask it, briefly: it sees this conversation, so do not restate it.",
          },
          clientRequestId: { type: "string", description: "Makes a retried call queue the reply only once." },
        },
      },
    },
    {
      name: "report_to_parent",
      description:
        "Send a report to the parent conversation, the one this conversation was started from: Suco queues it there for its agent, without interrupting it. Call it only when the user asks you here to send, sync or report progress or conclusions to the parent conversation; never on your own while discussing with the user. Write the report self-contained: the parent's agent has not seen this conversation. Once per turn. " +
        `Example: ${STATIC_EXAMPLES.report_to_parent}`,
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["message"],
        properties: {
          message: { type: "string", description: "The report, in your own words, for the parent's agent." },
          summary: {
            type: "string",
            description: `One line of what it says (at most ${PARENT_REPORT_SUMMARY_MAX_LENGTH} characters); the user sees it.`,
          },
          clientRequestId: { type: "string", description: "Makes a retried call send the report only once." },
        },
      },
    },
    {
      name: "thread_read",
      description:
        "Read records of this conversation, another one of the same task tree, or one the user named as [suco-thread:<id>]: by id (r<n>, e<n>, as a handoff package lists them), or the latest ones. " +
        `A long record is shown with its middle left out; read its text in blocks of ${CHUNK_UNITS} UTF-16 units with one id and a zero-based chunk, as the cut says. ` +
        `Example: ${STATIC_EXAMPLES.thread_read}; a block: ${STATIC_EXAMPLES.thread_read_chunk}`,
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          threadId: { type: "string" },
          ids: { type: "array", items: { type: "string", pattern: "^[re][0-9]+$" }, maxItems: READ_IDS_MAX },
          limit: { type: "integer", minimum: 1, maximum: 100, description: "How many of the latest records (no ids)." },
          chunk: {
            type: "integer",
            minimum: 0,
            description: `A zero-based block of ${CHUNK_UNITS} UTF-16 units of one record's text: give exactly one id.`,
          },
        },
      },
    },
    {
      name: "capabilities",
      description: "The models you can delegate to, and whether this conversation may delegate (nesting depth).",
      inputSchema: { type: "object", additionalProperties: false, properties: {} },
    },
  ];
}

/** Tools that hand out work: not offered below the depth limit. */
const DELEGATING = new Set(["delegate_task", "task_followup", "task_cancel", "task_status"]);

const RESULT_MAX_CHARS = 20_000;

/** An error the agent can act on: returned as a tool error, never thrown at the provider. */
export class ToolError extends Error {}

export interface SucoToolsOptions {
  worktrees?: Worktrees;
  orchestrator: Orchestrator;
  providers: ProviderRegistry;
  log: Log;
  newId?: () => string;
  /** The files changed during one of a task's turns, for its write scope; left out, task_status cannot tell. */
  turnChanges?: TurnChanges;
  /**
   * Where a thread's provider works (`sessions/cwd.ts`): records are rendered relative to it as in its handoff
   * packages, so a cut's range and `thread_read` chunks agree. Left out: paths stay absolute (tests).
   */
  cwdOf?: (thread: Thread) => string;
}

export class SucoTools {
  readonly #visual: VisualDeliveryPort;
  readonly #worktrees?: Worktrees;
  readonly #orchestrator: Orchestrator;
  readonly #providers: ProviderRegistry;
  readonly log: Log;
  readonly #newId: () => string;
  readonly #turnChanges: SucoToolsOptions["turnChanges"];
  readonly #cwdOf: SucoToolsOptions["cwdOf"];
  /** Tokens are valid for this Host's lifetime: sessions get a new one each time they open. */
  readonly #key = randomBytes(32);

  constructor(options: SucoToolsOptions) {
    this.#worktrees = options.worktrees;
    this.#orchestrator = options.orchestrator;
    this.#visual = new VisualDelivery(options.orchestrator.resources);
    this.#providers = options.providers;
    this.log = options.log;
    this.#newId = options.newId ?? randomUUID;
    this.#turnChanges = options.turnChanges;
    this.#cwdOf = options.cwdOf;
  }

  /** The thread's working directory as its handoff packages use it; "" when it cannot be told. */
  #cwd(thread: Thread): string {
    try {
      return this.#cwdOf?.(thread) ?? "";
    } catch {
      return "";
    }
  }

  /** `<thread id, base64url>.<HMAC>`: the thread is read back from the token, which only this Host can make. */
  tokenFor(threadId: string): string {
    const id = Buffer.from(threadId).toString("base64url");
    return `${id}.${this.#mac(id)}`;
  }

  threadOf(token: string): string | null {
    const dot = token.lastIndexOf(".");
    if (dot <= 0) return null;
    const id = token.slice(0, dot);
    const mac = Buffer.from(token.slice(dot + 1));
    const expected = Buffer.from(this.#mac(id));
    if (mac.length !== expected.length || !timingSafeEqual(mac, expected)) return null;
    const threadId = Buffer.from(id, "base64url").toString();
    return this.#orchestrator.readModel.thread(threadId) ? threadId : null;
  }

  #mac(id: string): string {
    return createHmac("sha256", this.#key).update(id).digest("base64url");
  }

  canDelegate(thread: Thread): boolean {
    return thread.depth < MAX_DELEGATION_DEPTH;
  }

  /** A child conversation reports to its parent; a side chat hands replies back from its panel instead. */
  canReport(thread: Thread): boolean {
    return thread.parentThreadId !== null && thread.origin !== "side";
  }

  list(threadId: string): McpTool[] {
    const thread = this.#orchestrator.readModel.thread(threadId);
    if (!thread) return [];
    const delegates = this.canDelegate(thread);
    const reports = this.canReport(thread);
    const enabled = this.#providers.snapshots().filter((s) => !this.#providers.isDisabled(s.provider));
    return buildTools(enabled).filter(
      (t) => (delegates || !DELEGATING.has(t.name)) && (reports || t.name !== "report_to_parent"),
    );
  }

  /**
   * What the agent is told about Suco (system prompt append, Codex developer instructions). `guest`: the model a
   * session speaks as a guest of the thread (`invite_reply`, a message the user sent it for one turn).
   */
  instructions(thread: Thread, guest: ModelSelection | null = null): string {
    const lines = [
      "You are running inside Suco, a desktop app that runs multiple coding agent conversations side by side.",
      'Suco gives you MCP tools (server "suco").',
      "Use turn_assets to get URIs for screenshots and other tool images. Show images with ![description](suco://...) and files with [name](suco://...) on their own lines, using the exact URIs in deliverables. Use view_resource only to inspect pixels.",
    ];
    if (guest) {
      lines.push(
        `- You are ${guest.provider}/${guest.model}, a guest in this conversation: its own model is ${thread.model.provider}/${thread.model.model}. The user or another model hands you the floor one reply at a time; each of your turns is such a reply. Answer that, in your own voice.`,
        "- Earlier turns come to you as historical records, each naming the model that wrote it: replies by other models are theirs, not yours, and the user's messages are the user's.",
        `- A message that names you (@<name>{suco-model:${guest.provider}/${guest.model}}, or suco-model-reply in place of suco-model) is addressed to you: answer it yourself; never invite_reply or delegate_task to yourself.`,
      );
    }
    if (this.canDelegate(thread)) {
      lines.push(
        "- Delegate with delegate_task when the project's rules (AGENTS.md, CLAUDE.md) say so, or when the user asks another model to do something.",
        "- After delegate_task returns, do not wait or poll: end your turn. Suco sends you a message when the task finishes; then call task_status and report the result itself, not only its status.",
        "- Rework or a follow-up question on the same task: task_followup. An independent review or re-check: a new delegate_task, so no conversation reviews its own work.",
        '- capabilities lists the models you can delegate to. Users name models and effort loosely ("Luna", "Opus", "高一点"): match them to the ids and effort values yourself, and ask only when a name fits several models.',
        "- The task text must be self-contained: the child does not see this conversation. When the child needs what was discussed here, pass contextMode with_summary with a summary of it.",
        '- A user message may name a model as @<name>{suco-model:<provider>/<model id>}. The message is still addressed to you: the user wants you to involve that model, with exactly that provider and model id, in the order and the roles the message gives. Work for it (implement, research, a review that should not see this conversation): delegate_task. Its view, an answer or a comment here ("what do you think", "你怎么看"): invite_reply, and do not answer for it. One message may ask for both: call both tools in the same turn (for example: delegate the implementation to one model and invite another to comment on the plan). Use the effort the user writes for it; otherwise leave effort out. Do not involve a model in other work just because it was mentioned.',
        "- The marker may be named suco-model-reply or suco-model-delegate (@<name>{suco-model-reply:<provider>/<model id>}): the user locked how to involve that model. suco-model-reply: invite_reply only, never delegate_task, whatever the wording; when that model is you, answer yourself instead. suco-model-delegate: delegate_task only, never invite_reply. Plain suco-model: decide from the wording as above.",
        "- To discuss something with a model in this conversation: invite_reply, and invite again when its reply raises something for you or another model to answer. For a back-and-forth in the background: delegate the question with your own view, then answer each result with task_followup until you agree or 5 rounds pass (unless the user says otherwise); then report where you ended up and any disagreement.",
        "- To let a child read a conversation the user named as [suco-thread:<id>], keep that marker in the task text.",
        '- When the project\'s rules or the user limit where a child may write, pass writeScope. Users say this in plain words ("只改文档", "don\'t touch the tests"): turn it into the project\'s paths yourself, looking at the project if needed; never ask the user for paths. When it is done, tell the user about any files task_status lists in outsideWriteScope without being asked.',
      );
    } else {
      lines.push("- This conversation is at the nesting limit and cannot delegate further.");
    }
    lines.push(
      `- invite_reply hands another model the floor here for one reply, queued after your turn: several calls reply in the order you make them. At most ${MAX_GUEST_CHAIN} invited replies until the user writes again, side by side or passed on; never invite the model you are, and not from a turn that works on a delegated task (report to its requester instead).`,
    );
    if (this.canReport(thread)) {
      lines.push(
        '- This conversation was started from another one, its parent. When the user asks you to send, sync or report progress or conclusions to it ("发给父会话", "同步给父会话", "汇报给主对话"), call report_to_parent once with a self-contained report for its agent and a one-line summary. Never call it unless the user asks for it, and not from a turn that works on a delegated task: that result goes back to the requester by itself when the turn ends.',
      );
    }
    lines.push(
      "- Records left out of a handoff package can be read with thread_read.",
      "- A user message may name another Suco conversation as [suco-thread:<id>]: read it with thread_read and that threadId when it matters.",
    );
    return lines.join("\n");
  }

  async call(threadId: string, name: string, args: unknown): Promise<unknown> {
    const read = this.#orchestrator.readModel;
    const thread = read.thread(threadId);
    if (!thread) throw new ToolError("this conversation no longer exists");
    if (!this.list(threadId).some((t) => t.name === name)) {
      throw new ToolError(`unknown tool ${name}${DELEGATING.has(name) ? " (this conversation cannot delegate)" : ""}`);
    }
    try {
      const snapshots = this.#providers.snapshots().filter((s) => !this.#providers.isDisabled(s.provider));
      switch (name) {
        case "delegate_task":
          return await this.#delegate(thread, parse(DelegateArgs, args, name, snapshots));
        case "task_followup":
          return this.#followup(thread, parse(FollowupArgs, args, name, snapshots));
        case "turn_assets": {
          parse(NoArgs, args ?? {}, name, snapshots);
          const turn = read.activeTurn(threadId) ?? read.latestTurn(threadId);
          return {
            deliverables: turn ? read.outputResources(threadId, { turnId: turn.id }, 32).map(deliverableOf) : [],
          };
        }
        case "view_resource": {
          const { uri } = parse(z.strictObject({ uri: z.string().max(8192) }), args, name, snapshots);
          const loc = parseAssetLocator(uri);
          if (
            loc.kind !== "suco_artifact" &&
            loc.kind !== "suco_input" &&
            !(loc.kind === "suco_workspace" && loc.digest)
          )
            throw new ToolError("Expected immutable Suco URI");
          const asset = this.#orchestrator.resources.assets.resolve(uri, { threadId });
          if (asset.kind !== "resolved") throw new ToolError("Image unavailable");
          const turn = read.activeTurn(threadId);
          const model = turn?.model ?? thread.model;
          const nativeThreadId =
            read.nativeThreadId(threadId, model.provider, turn?.guest ? model.model : null) ?? turn?.id ?? threadId;
          return this.#visual.view(asset, { threadId, nativeThreadId });
        }
        case "task_status":
          return this.#status(thread, parse(StatusArgs, args, name, snapshots));
        case "task_cancel":
          return this.#cancel(thread, parse(TaskArgs, args, name, snapshots).taskId);
        case "invite_reply":
          return this.#invite(thread, parse(InviteArgs, args, name, snapshots));
        case "report_to_parent":
          return this.#report(thread, parse(ReportArgs, args, name, snapshots));
        case "thread_read":
          return this.#read(thread, parse(ReadArgs, args, name, snapshots));
        case "capabilities":
          parse(NoArgs, args ?? {}, name, snapshots);
          return this.#capabilities(thread);
        default:
          throw new ToolError(`unknown tool ${name}`);
      }
    } catch (error) {
      if (error instanceof CommandRejected) throw new ToolError(`${error.code}: ${error.message}`);
      throw error;
    }
  }

  async #delegate(thread: Thread, args: z.infer<typeof DelegateArgs>) {
    const read = this.#orchestrator.readModel;
    if (thread.archivedAt !== null) throw new ToolError("this conversation is archived");
    const contextMode = args.contextMode ?? (args.summary ? "with_summary" : "task_only");
    if (contextMode === "with_summary" && !args.summary) {
      const enabled = this.#providers.snapshots().filter((s) => !this.#providers.isDisabled(s.provider));
      throw new ToolError(`contextMode with_summary needs summary. Example: ${exampleFor("delegate_task", enabled)}`);
    }
    const target = this.#target(thread, args.target);
    const projectId = args.projectId ?? thread.projectId;
    if (args.projectId && !read.project(args.projectId)) throw new ToolError(`no project ${args.projectId}`);
    // Retried with the same clientRequestId: the same task, created once.
    const taskId = args.clientRequestId
      ? `task-${createHash("sha256").update(`${thread.id}\n${args.clientRequestId}`).digest("hex").slice(0, 32)}`
      : `task-${this.#newId()}`;
    const existing = read.task(taskId);
    if (existing) {
      if ((existing.workspaceMode ?? "shared") !== (args.workspaceMode ?? "shared") || existing.projectId !== projectId)
        throw new ToolError("command_conflict: task workspace changed");
      return this.#created(existing);
    }
    let writeScope: string[] | null = null;
    if (args.writeScope) {
      if (projectId === null) throw new ToolError("writeScope needs a project: this conversation has none");
      const normal = normalizeWriteScope(args.writeScope);
      if ("error" in normal) throw new ToolError(normal.error);
      writeScope = normal;
    }
    const delegation = (workspaceId?: string): Envelope => {
      // Creating an isolated checkout yields to permission changes on the requester.
      const current = read.thread(thread.id);
      if (!current || current.archivedAt !== null)
        throw new ToolError("requesting conversation is no longer available");
      const permissionMode = delegatedMode(current.permissionMode, read.settings(), args.permissionMode ?? null);
      const needsApproval = !atLeastAsStrict(permissionMode, current.permissionMode);
      const title = args.title ?? firstLine(args.task);
      return {
        commandId: `suco:mcp:${this.#newId()}`,
        command: {
          type: "task.delegate",
          workspaceId,
          workspaceMode: args.workspaceMode,
          taskId,
          threadId: thread.id,
          childThreadId: `thread-${this.#newId()}`,
          title,
          task: args.task,
          summary: contextMode === "with_summary" ? (args.summary ?? null) : null,
          contextMode,
          target,
          permissionMode,
          projectId,
          writeScope,
          needsApproval,
        },
      };
    };
    // Commit the task together with its checkout. A rejected task takes the same guarded
    // cleanup path as a failed Git creation, before any other caller can bind this workspace.
    if (args.workspaceMode === "worktree") {
      if (!this.#worktrees || !projectId) throw new ToolError("isolated delegation requires a Git project");
      const create = {
        commandId: "suco:worktree:" + taskId,
        projectId,
        sourceWorkspaceId: projectId === thread.projectId ? thread.workspaceId : undefined,
      };
      const identity = this.#orchestrator.identity("thread:" + thread.id, { taskId, args });
      const { workspace } = await this.#worktrees.create(create, identity, undefined, delegation);
      const task = read.task(taskId);
      if (task) {
        if (task.workspaceId !== workspace.id) throw new ToolError("command_conflict: task workspace changed");
        return this.#created(task);
      }
      // Interrupted or failed work may have been preserved for manual cleanup. A retry
      // must never silently run in a checkout that was never bound to this task.
      throw new ToolError("command_conflict: isolated checkout has no matching task");
    } else this.#orchestrator.dispatch(delegation());
    return this.#created(read.task(taskId)!);
  }

  #created(task: Task) {
    const { effort, effortSource } = this.#taskExecution(task);
    return {
      taskId: task.id,
      childThreadId: task.childThreadId,
      status: task.status,
      generation: task.generation,
      effort,
      effortSource,
      next:
        task.status === "pending_approval"
          ? "Waiting for the user to approve the looser permission mode. End your turn now; Suco messages you when they decide."
          : "End your turn now; do not wait or poll. Suco messages you when the task finishes.",
    };
  }

  /**
   * Another model speaks next in this conversation, for one reply: queued behind the turn that calls
   * this, without a child conversation and without changing the conversation's model.
   */
  #invite(thread: Thread, args: z.infer<typeof InviteArgs>) {
    const read = this.#orchestrator.readModel;
    if (thread.archivedAt !== null) throw new ToolError("this conversation is archived");
    // Retried with the same clientRequestId: the same reply, queued once.
    const messageId = args.clientRequestId
      ? `invite-${createHash("sha256").update(`${thread.id}\n${args.clientRequestId}`).digest("hex").slice(0, 32)}`
      : `invite-${this.#newId()}`;
    // The command's id follows the message's: one accepted before is known by its receipt, even once it is gone
    // from the queue (withdrawn by a stop), so a retry never queues it again.
    const commandId = `suco:mcp:invite:${messageId}`;
    if (!read.messageIdTaken(messageId)) {
      if (this.#orchestrator.receipt(commandId))
        throw new ToolError(`the reply ${messageId} was withdrawn; not queued again`);
      const turn = read.activeTurn(thread.id);
      if (!turn) throw new ToolError("invite_reply works only while your turn runs");
      // Left out: the provider's default, not the model of this conversation (that would be inviting yourself).
      const target = this.#target(thread, args.target, false);
      this.#dispatch(
        { type: "thread.invite", threadId: thread.id, messageId, fromTurnId: turn.id, text: args.message, target },
        commandId,
      );
    }
    return this.#invited(messageId);
  }

  #invited(messageId: string) {
    const read = this.#orchestrator.readModel;
    const entry = read.queueEntry(messageId);
    const item = entry ? undefined : read.item(messageId);
    const guest = entry?.guest ?? (item?.kind === "user_message" ? item.guest : undefined);
    if (!guest) throw new ToolError(`the reply ${messageId} was withdrawn`);
    const turn = item ? read.turn(item.turnId) : undefined;
    const { effort, effortSource } = entry ? this.#expectedEffort(guest.model) : this.#effortForTurn(turn, guest.model);
    return {
      messageId,
      model: `${guest.model.provider}/${guest.model.model}`,
      effort,
      effortSource,
      status: entry ? "queued" : "started",
      inARow: guest.chain,
      next: "End your turn now. It replies here in this conversation once your turn ends and anything queued before it has run; do not repeat or summarize its reply.",
    };
  }

  /**
   * The user asked this child conversation's agent to report to its parent: one message from Suco on the
   * parent, from the turn running now. The command decides who may (a turn the user started, once).
   */
  #report(thread: Thread, args: z.infer<typeof ReportArgs>) {
    const read = this.#orchestrator.readModel;
    const turn = read.activeTurn(thread.id);
    if (!turn) throw new ToolError("report_to_parent works only while your turn runs");
    // Retried with the same clientRequestId in this turn: the same command, decided once (its receipt is stored).
    const commandId = args.clientRequestId
      ? `suco:mcp:report:${createHash("sha256").update(`${thread.id}\n${turn.id}\n${args.clientRequestId}`).digest("hex").slice(0, 32)}`
      : undefined;
    this.#dispatch(
      {
        type: "thread.reportToParent",
        threadId: thread.id,
        turnId: turn.id,
        message: args.message,
        ...(args.summary ? { summary: args.summary } : {}),
        ...(args.clientRequestId ? { clientRequestId: args.clientRequestId } : {}),
      },
      commandId,
    );
    const entry = read.queueEntry(reportMessageId(turn.id));
    return {
      parentThreadId: read.taskOfChild(thread.id)?.requesterThreadId ?? thread.parentThreadId,
      status: entry ? (entry.pausedAt === null ? "queued" : "held") : "started",
      next:
        entry?.pausedAt == null
          ? "Sent: the parent's agent reads it next. Tell the user it was sent; do not call report_to_parent again in this turn."
          : "Sent, held in the parent's queue until the user resumes it there (they stopped it). Tell the user; do not call report_to_parent again in this turn.",
    };
  }

  /**
   * The model to delegate to (or invite): checked against what the provider offers, so a guess fails with the list.
   * Left out, the conversation's own model when it is of that provider (`sameAsThread`), else the provider's default.
   */
  #target(thread: Thread, target: z.infer<typeof ModelTarget>, sameAsThread = true): ModelSelection {
    if (this.#providers.isDisabled(target.provider)) {
      throw new ToolError(this.#providers.disabledError(target.provider));
    }
    if (this.#providers.isUpdating(target.provider)) {
      throw new ToolError(this.#providers.updatingError(target.provider));
    }
    const snapshot = this.#providers.snapshot(target.provider);
    if (!snapshot || snapshot.status.state !== "ready") {
      throw new ToolError(`${target.provider} is not available (${snapshot?.status.state ?? "not configured"})`);
    }
    const models = snapshot.models ?? [];
    const sameProvider = sameAsThread && thread.model.provider === target.provider ? thread.model.model : undefined;
    const id = target.model ?? sameProvider ?? models.find((m) => m.isDefault)?.id ?? models[0]?.id;
    const model = models.find((m) => m.id === id);
    // An id the provider does not list may still be one it takes (Claude lists aliases, takes full ids): the
    // provider decides, and a refusal fails the child's turn with its own error, which the requester is told.
    if (!id) throw new ToolError(`name a model for ${target.provider}; models: ${models.map((m) => m.id).join(", ")}`);
    try {
      resolveExecutionEffort({
        explicit: target.effort ?? null,
        modelKnown: model !== undefined,
        provider: target.provider,
        model: id,
        resolvedModel: model?.resolvedModel,
        efforts: model?.efforts ?? [],
        defaultEffort: model?.defaultEffort ?? null,
        defaultEffortSource: model?.defaultEffortSource ?? null,
        overrides: this.#orchestrator.readModel.settings().effortOverrides,
      });
    } catch (error) {
      if (error instanceof UnsupportedEffortError) throw new ToolError(error.message);
      throw error;
    }
    return { provider: target.provider, model: id, effort: target.effort ?? null, speed: null, ultracode: false };
  }

  #followup(thread: Thread, args: z.infer<typeof FollowupArgs>) {
    const task = this.#owned(thread, args.taskId);
    const child = this.#orchestrator.readModel.thread(task.childThreadId);
    const provider = child?.model.provider ?? task.target.provider;
    if (this.#providers.isDisabled(provider)) {
      throw new ToolError(this.#providers.disabledError(provider));
    }
    if (this.#providers.isUpdating(provider)) {
      throw new ToolError(this.#providers.updatingError(provider));
    }
    this.#dispatch({
      type: "task.followup",
      taskId: task.id,
      messageId: `msg-${this.#newId()}`,
      message: args.message,
    });
    return this.#created(this.#orchestrator.readModel.task(task.id)!);
  }

  async #status(thread: Thread, args: z.infer<typeof StatusArgs>) {
    const read = this.#orchestrator.readModel;
    const task = this.#owned(thread, args.taskId);
    const finished = !["running", "pending_approval"].includes(task.status);
    // The reply that settled this generation, not whatever was said there since; or the one a sync from before
    // reports replaced it named (still queued when Suco was updated).
    let reply = task.resultTurnId ? read.lastReply(task.childThreadId, task.resultTurnId) : null;
    let replyTurnId: string | undefined;
    if (args.replyId) {
      const item = read.item(args.replyId);
      if (item?.threadId !== task.childThreadId || item.kind !== "assistant_message") {
        throw new ToolError(`reply ${args.replyId} is not one of task ${task.id}'s conversation`);
      }
      reply = item.text;
      replyTurnId = item.turnId;
    }
    const { model, effort, effortSource } = this.#taskExecution(task, replyTurnId);
    return {
      taskId: task.id,
      title: task.title,
      status: task.status,
      generation: task.generation,
      model,
      effort,
      effortSource,
      childThreadId: task.childThreadId,
      deliverables: (replyTurnId
        ? read.outputResources(task.childThreadId, { turnId: replyTurnId })
        : (task.resources ?? [])
      ).map(deliverableOf),
      result: reply === null ? null : cutText(reply, RESULT_MAX_CHARS, "…"),
      error: task.error,
      ...(task.writeScope ? { writeScope: task.writeScope } : {}),
      ...(finished && task.writeScope ? { outsideWriteScope: await this.#outside(task, task.writeScope) } : {}),
      ...(finished ? {} : { next: "Still running: end your turn; Suco messages you when it finishes." }),
    };
  }

  /**
   * The files a finished task changed outside its write scope: its turns' recorded checks, with the turns that ended
   * since checked now (their checks may still be on their way).
   */
  async #outside(task: Task, scope: readonly string[]) {
    const read = this.#orchestrator.readModel;
    const recorded = task.scopeCheck;
    const ended = read.taskTurnsAfter(task.childThreadId, task.id, recorded?.throughTurnId ?? null);
    // A stopped task whose turn has not ended yet: what it wrote is not known until it has.
    if (ended.some((t) => t.completedAt === null))
      return "pending: the task's last turn is still ending; ask again shortly";
    const turnChanges = this.#turnChanges;
    if (ended.length > 0 && !turnChanges) return "unknown: changes cannot be read on this Host";
    const later = turnChanges ? await Promise.all(ended.map((t) => checkTurn(task, t, scope, turnChanges))) : [];
    const { paths, more, error } = gatherChecks(recorded, later);
    if (paths.length === 0) return error === null ? "none" : `unknown: ${error}`;
    return {
      paths: paths.slice(0, OUTSIDE_LISTED_MAX),
      count: paths.length,
      ...(more ? { more: "and others not listed" } : {}),
      ...(error === null ? {} : { someTurnsUnchecked: error }),
    };
  }

  #cancel(thread: Thread, taskId: string) {
    const task = this.#owned(thread, taskId);
    this.#dispatch({ type: "task.cancel", taskId: task.id, generation: task.generation });
    return { taskId: task.id, status: this.#orchestrator.readModel.task(task.id)?.status ?? task.status };
  }

  /**
   * This conversation's records, another's of the same task tree (the user's conversation and what it spawned), or
   * those of a conversation the user referenced here with `@`.
   */
  #read(thread: Thread, args: z.infer<typeof ReadArgs>) {
    const read = this.#orchestrator.readModel;
    const target = args.threadId ? read.thread(args.threadId) : thread;
    const allowed =
      target && (target.rootThreadId === thread.rootThreadId || read.referencedThread(thread.id, target.id));
    if (!target || !allowed) {
      throw new ToolError(
        `no conversation ${args.threadId} in this task tree or referenced by the user here; leave out threadId to read this conversation. Example: ${STATIC_EXAMPLES.thread_read}`,
      );
    }
    if (args.chunk !== undefined) return this.#readChunk(target, thread, args.ids, args.chunk, args.limit);
    const source = args.ids
      ? read.recordsByRef(target.id, args.ids)
      : read.handoffSource(target.id, null, 0, Number.MAX_SAFE_INTEGER, args.limit ?? 20);
    this.#orchestrator.resources.validate(source.items);
    const records = handoffRecords(source, this.#cwd(target), target.id === thread.id ? {} : { threadId: target.id });
    // Asked for by id and not there: said, each with why, rather than left out silently.
    const found = new Set(records.map((r) => r.id));
    const missing = (args.ids ?? []).filter((id) => !found.has(id));
    return {
      threadId: target.id,
      title: target.title,
      records: records.map(renderRecord),
      ...(missing.length > 0
        ? {
            missing: missing.map((id) => ({
              id,
              reason: "no such record (a reasoning step, or not of this conversation)",
            })),
          }
        : {}),
    };
  }

  /** One block of a record's whole text (zero-based chunks of `CHUNK_UNITS` UTF-16 units). */
  #readChunk(target: Thread, reader: Thread, ids: readonly string[] | undefined, chunk: number, limit?: number) {
    const example = STATIC_EXAMPLES.thread_read_chunk;
    if (limit !== undefined) throw new ToolError(`chunk reads one record by id; leave out limit. Example: ${example}`);
    if (ids?.length !== 1) {
      throw new ToolError(`chunk needs exactly one id in ids (got ${ids?.length ?? 0}). Example: ${example}`);
    }
    const id = ids[0]!;
    const source = this.#orchestrator.readModel.recordsByRef(target.id, [id]);
    this.#orchestrator.resources.validate(source.items);
    const records = handoffRecords(source, this.#cwd(target), target.id === reader.id ? {} : { threadId: target.id });
    const record = records.find((r) => r.id === id);
    if (!record) {
      throw new ToolError(
        `no record ${id} in this conversation: ids come from a handoff package or an earlier thread_read. Example: ${example}`,
      );
    }
    const block = chunkOf(record.text, chunk);
    if (!block) {
      const count = chunkCount(record.text);
      throw new ToolError(
        `${id} has ${count} chunk(s) of ${CHUNK_UNITS} UTF-16 units (0–${count - 1}, ${record.text.length} units): chunk ${chunk} is past its end. Example: {"ids": ["${id}"], "chunk": ${count - 1}}`,
      );
    }
    const user = record.authorRole !== "assistant" && record.model === null;
    return {
      threadId: target.id,
      id: record.id,
      kind: record.kind,
      authorRole: record.authorRole,
      // The user's (and Suco's) words never carry the model of the turn they started.
      ...(user ? {} : { provider: record.provider, model: record.model }),
      content: record.content,
      unit: "utf16",
      start: block.start,
      endExclusive: block.endExclusive,
      totalLength: block.totalLength,
      nextChunk: block.nextChunk,
      text: block.text,
    };
  }

  #expectedEffort(selection: ModelSelection): { effort: Effort | null; effortSource: EffortSource } {
    const model = this.#providers.snapshot(selection.provider)?.models?.find((m) => m.id === selection.model);
    const overrides = this.#orchestrator.readModel.settings().effortOverrides;
    if (selection.effort !== null) {
      return { effort: selection.effort, effortSource: "explicit" };
    }
    const resolved = resolveEffectiveDefaultEffort({
      provider: selection.provider,
      model: selection.model,
      resolvedModel: model?.resolvedModel,
      modelKnown: model !== undefined,
      efforts: model?.efforts ?? [],
      defaultEffort: model?.defaultEffort ?? null,
      defaultEffortSource: model?.defaultEffortSource ?? null,
      overrides,
    });
    return { effort: resolved.effort, effortSource: resolved.source };
  }

  #historicalEffort(selection: ModelSelection): { effort: Effort | null; effortSource: EffortSource } {
    return selection.effort !== null
      ? { effort: selection.effort, effortSource: "explicit" }
      : { effort: null, effortSource: "unspecified" };
  }

  #effortForTurn(
    turn: Turn | undefined,
    fallbackSelection: ModelSelection,
    allowExpected = true,
  ): { effort: Effort | null; effortSource: EffortSource } {
    if (turn && turn.effortSource !== undefined) {
      return { effort: turn.appliedEffort ?? null, effortSource: turn.effortSource };
    }
    if (turn && turn.status !== "pending") {
      // Already started or completed legacy turn without recorded effortSource: never rewrite history with current settings.
      return this.#historicalEffort(turn.model);
    }
    return allowExpected
      ? this.#expectedEffort(turn?.model ?? fallbackSelection)
      : this.#historicalEffort(turn?.model ?? fallbackSelection);
  }

  #formatModel(selection: ModelSelection): string {
    return `${selection.provider}/${selection.model}`;
  }

  #executionForTurn(
    turn: Turn | undefined,
    fallbackSelection: ModelSelection,
    allowExpected = true,
  ): { model: string; effort: Effort | null; effortSource: EffortSource } {
    const selection = turn?.model ?? fallbackSelection;
    return {
      model: this.#formatModel(selection),
      ...this.#effortForTurn(turn, fallbackSelection, allowExpected),
    };
  }

  #taskExecution(
    task: Task,
    replyTurnId?: string,
  ): { model: string; effort: Effort | null; effortSource: EffortSource } {
    const read = this.#orchestrator.readModel;
    if (replyTurnId !== undefined) {
      const replyTurn = read.turn(replyTurnId);
      return this.#executionForTurn(replyTurn, task.target, false);
    }
    if (task.status === "pending_approval") {
      return { model: this.#formatModel(task.target), ...this.#expectedEffort(task.target) };
    }
    if (task.status === "denied") {
      return { model: this.#formatModel(task.target), ...this.#historicalEffort(task.target) };
    }
    const child = read.thread(task.childThreadId);
    const fallbackSelection = child?.model ?? task.target;
    if (task.status === "running") {
      const active = read.activeTurn(task.childThreadId);
      if (active && active.taskId === task.id && active.generation === task.generation) {
        return this.#executionForTurn(active, active.model, true);
      }
      const matching = read
        .turnsFrom(task.childThreadId)
        .filter((t) => t.taskId === task.id && t.generation === task.generation)
        .at(-1);
      if (matching) return this.#executionForTurn(matching, matching.model, true);
      return { model: this.#formatModel(fallbackSelection), ...this.#expectedEffort(fallbackSelection) };
    }
    if (task.resultTurnId !== null) {
      const resultTurn = read.turn(task.resultTurnId);
      return this.#executionForTurn(resultTurn, task.resultModel ?? fallbackSelection, false);
    }
    const matching = read
      .turnsFrom(task.childThreadId)
      .filter((t) => t.taskId === task.id && t.generation === task.generation)
      .at(-1);
    if (matching) return this.#executionForTurn(matching, matching.model, false);
    return { model: this.#formatModel(task.target), ...this.#historicalEffort(task.target) };
  }

  #capabilities(thread: Thread) {
    const overrides = this.#orchestrator.readModel.settings().effortOverrides;
    return {
      depth: thread.depth,
      maxDepth: MAX_DELEGATION_DEPTH,
      canDelegate: this.canDelegate(thread),
      permissionMode: thread.permissionMode,
      providers: this.#providers
        .snapshots()
        .filter((p) => !this.#providers.isDisabled(p.provider))
        .map((p) => ({
          provider: p.provider,
          state: p.status.state,
          models: (p.models ?? []).map((m) => {
            const effective = resolveEffectiveDefaultEffort({
              provider: p.provider,
              model: m.id,
              resolvedModel: m.resolvedModel,
              efforts: m.efforts,
              defaultEffort: m.defaultEffort,
              defaultEffortSource: m.defaultEffortSource ?? null,
              overrides,
            });
            return {
              id: m.id,
              label: m.label,
              efforts: m.efforts,
              default: m.isDefault,
              defaultEffort: m.defaultEffort,
              defaultEffortSource: m.defaultEffortSource ?? null,
              effectiveEffort: effective.effort,
              effectiveEffortSource: effective.source,
            };
          }),
        })),
    };
  }

  #owned(thread: Thread, taskId: string): Task {
    const task = this.#orchestrator.readModel.task(taskId);
    if (!task || task.requesterThreadId !== thread.id)
      throw new ToolError(`no task ${taskId} delegated by this conversation`);
    return task;
  }

  #dispatch(
    command: Parameters<Orchestrator["dispatch"]>[0]["command"],
    commandId = `suco:mcp:${this.#newId()}`,
  ): void {
    this.#orchestrator.dispatch({ commandId, command });
  }
}

function parse<T>(schema: z.ZodType<T>, args: unknown, tool: string, snapshots: readonly ProviderSnapshot[]): T {
  const result = schema.safeParse(args ?? {});
  if (result.success) return result.data;
  const issues = result.error.issues.map((i) => `${i.path.join(".") || "(arguments)"}: ${i.message}`).join("; ");
  throw new ToolError(`invalid arguments (${issues}). Expected arguments like ${exampleFor(tool, snapshots)}`);
}

function firstLine(text: string): string {
  const line = text.trim().split("\n")[0]!.trim();
  return cutText(line, 60, "…");
}
