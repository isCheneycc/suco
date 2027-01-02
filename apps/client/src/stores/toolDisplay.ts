// Single semantic source of truth for how tool calls and context compactions display across the message stream:
// icon, activity category, settled/expanded label, live single-line structured display, monospace hint, generic-command
// merge eligibility, and expandability all derive from `describeTool` so live, expanded, folded, and search surfaces
// never drift out of sync. Pure (no NSH imports) so `node:test` covers every branch.
import {
  type CommandAction,
  type ContextCompactionStatus,
  type Item,
  type ModelSelection,
  ProviderId,
  type ToolCall,
  type ToolCategory,
} from "@suco/protocol/client";
import { unwrapShellCommand } from "@suco/shared";
import { tr, trPlural } from "./i18n.ts";
import {
  formatNativeAgentPath,
  isGenericNativeToolTitle,
  isNativeSubagentSpawn,
  isNativeWorkflowTool,
  nativeAgentToolKind,
  parseCodexCollabPayload,
} from "./nativeAgents.ts";

export { unwrapShellCommand };

/** The icons a tool call or activity shows (names of `components/Icon.tsx`). */
export type ToolIconKind =
  | "terminal"
  | "diff"
  | "search"
  | "folder"
  | "globe"
  | "rules"
  | "fileMedia"
  | "delegate"
  | "subagent"
  | "list"
  | "chat"
  | "back"
  | "tool";

export interface ToolLabelOptions {
  /** A model's name for display (`stores/modelNames.ts`); the model id without it. */
  modelName?: (selection: Pick<ModelSelection, "provider" | "model">) => string;
}

/** Private-use sentinel substituted into a localized template so store code splits before/slot/after without UI parsing. */
export const LIVE_SLOT_MARKER = "\uE000SUCO_SLOT\uE001";

/**
 * Single localized structured display representation for live activity headlines.
 * Both visible rendering segments (`before` / `target` or `countText` / `after`) and plain/search text (`text`)
 * are derived from the exact same localized template.
 */
export type LiveHeadlineDisplay =
  | {
      readonly kind: "plain";
      readonly actionKey: string;
      readonly text: string;
    }
  | {
      readonly kind: "target";
      readonly actionKey: string;
      readonly before: string;
      readonly target: string;
      readonly after: string;
      readonly text: string;
    }
  | {
      readonly kind: "count";
      readonly actionKey: "command_count";
      readonly before: string;
      readonly count: number;
      readonly countText: string;
      readonly after: string;
      readonly text: string;
    };

export function plainHeadlineDisplay(actionKey: string, text: string): LiveHeadlineDisplay {
  return { kind: "plain", actionKey, text };
}

export function targetHeadlineDisplay(
  actionKey: string,
  renderedWithMarker: string,
  target: string,
): LiveHeadlineDisplay {
  const idx = renderedWithMarker.indexOf(LIVE_SLOT_MARKER);
  if (idx < 0) return { kind: "plain", actionKey, text: renderedWithMarker };
  const before = renderedWithMarker.slice(0, idx);
  const after = renderedWithMarker.slice(idx + LIVE_SLOT_MARKER.length);
  return {
    kind: "target",
    actionKey,
    before,
    target,
    after,
    text: `${before}${target}${after}`,
  };
}

export function countHeadlineDisplay(renderedWithMarker: string, count: number): LiveHeadlineDisplay {
  const countText = String(count);
  const idx = renderedWithMarker.indexOf(LIVE_SLOT_MARKER);
  if (idx < 0) return { kind: "plain", actionKey: "command_count", text: renderedWithMarker };
  const before = renderedWithMarker.slice(0, idx);
  const after = renderedWithMarker.slice(idx + LIVE_SLOT_MARKER.length);
  return {
    kind: "count",
    actionKey: "command_count",
    before,
    count,
    countText,
    after,
    text: `${before}${countText}${after}`,
  };
}

/** Localized label for a persisted `context_compaction` item across standalone milestone rows and search. */
export function compactionLabel(status: ContextCompactionStatus, superseded = false): string {
  switch (status) {
    case "running":
      return tr(superseded ? "conversation.contextCompaction" : "conversation.compactingContext");
    case "completed":
      return tr("conversation.contextCompacted");
    case "failed":
      return tr("conversation.compactionFailed");
    case "interrupted":
      return tr("conversation.compactionInterrupted");
  }
}

/** Localized label for a merged run of consecutive successful generic shell commands (N >= 1). */
export function commandGroupLabel(count: number): string {
  return trPlural("tools.command.ranCount.one", "tools.command.ranCount.other", count);
}

/**
 * Localized structured count display for a live preview generic-command group (N >= 1), using
 * `tools.command.runningCount` so the wording stays identical while running and once completed.
 */
export function commandRunningCountDisplay(count: number): Extract<LiveHeadlineDisplay, { kind: "count" }> | null {
  const display = countHeadlineDisplay(
    trPlural("tools.command.runningCount.one", "tools.command.runningCount.other", count, {
      count: LIVE_SLOT_MARKER,
    }),
    count,
  );
  return display.kind === "count" ? display : null;
}

/** Longest a pattern, a title or a page shows before it is cut. */
const MAX_PART = 48;

const changeLabel = (change: "add" | "modify" | "delete" | "rename") => tr(`tools.change.${change}`);
const changeFileLabel = (change: "add" | "modify" | "delete" | "rename") => tr(`tools.changeFile.${change}`);

function liveEditPlain(change: "add" | "modify" | "delete" | "rename"): string {
  switch (change) {
    case "add":
      return tr("tools.live.editChange.add");
    case "modify":
      return tr("tools.live.editChange.modify");
    case "delete":
      return tr("tools.live.editChange.delete");
    case "rename":
      return tr("tools.live.editChange.rename");
  }
}

function liveEditTarget(change: "add" | "modify" | "delete" | "rename", target: string): LiveHeadlineDisplay {
  switch (change) {
    case "add":
      return targetHeadlineDisplay(
        "edit_add",
        tr("tools.live.editChangeTarget.add", { target: LIVE_SLOT_MARKER }),
        target,
      );
    case "modify":
      return targetHeadlineDisplay(
        "edit_modify",
        tr("tools.live.editChangeTarget.modify", { target: LIVE_SLOT_MARKER }),
        target,
      );
    case "delete":
      return targetHeadlineDisplay(
        "edit_delete",
        tr("tools.live.editChangeTarget.delete", { target: LIVE_SLOT_MARKER }),
        target,
      );
    case "rename":
      return targetHeadlineDisplay(
        "edit_rename",
        tr("tools.live.editChangeTarget.rename", { target: LIVE_SLOT_MARKER }),
        target,
      );
  }
}

const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

/** A non-empty string at `key` of `input`, trimmed and on one line; `null` otherwise. */
function field(input: unknown, ...keys: string[]): string | null {
  const r = record(input);
  for (const key of keys) {
    const value = r[key];
    if (typeof value !== "string") continue;
    const line = value.replace(/\s+/g, " ").trim();
    if (line !== "") return line;
  }
  return null;
}

export function isComputerUse(tool: ToolCall): boolean {
  return tool.kind === "mcp" && tool.server === "cua_repl" && tool.tool === "js";
}

export function isImageView(tool: ToolCall): boolean {
  return tool.kind === "other" && tool.name === "view_image";
}

/** `text` cut to `max` characters, with an ellipsis when cut. */
export function clip(text: string, max = MAX_PART): string {
  const chars = [...text];
  return chars.length <= max ? text : `${chars.slice(0, max - 1).join("")}…`;
}

/** A path's last two parts (`src/app.ts`), or its name alone when it has one part. */
export function shortPath(path: string): string {
  const parts = path.split(/[\\/]+/).filter((p) => p !== "");
  return clip(parts.slice(-2).join("/") || path);
}

/** A page's host (`docs.example.com`), or the address cut short when it is not one. */
function shortUrl(url: string): string {
  const match = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]+)/i.exec(url);
  return clip(match ? match[1]! : url);
}

/** A tool's name in words: `get_issue` → `get issue`, `list-items` → `list items`. */
export function humanizeName(name: string): string {
  const words = name.replace(/[_-]+/g, " ").replace(/\s+/g, " ").trim();
  return words === "" ? tr("tools.unnamed") : words;
}

/** Suco's MCP tools (`delegation/tools.ts`): each one's line and icon when expanded. */
interface SucoTool {
  label: (input: unknown, options: ToolLabelOptions) => string;
  icon: ToolIconKind;
}

function invitedModel(input: unknown, options: ToolLabelOptions): string | null {
  const target = record(record(input).target);
  const provider = field(target, "provider");
  const model = field(target, "model");
  if (model === null) return null;
  if (!provider || !ProviderId.safeParse(provider).success) return clip(model);
  return clip(options.modelName?.({ provider, model }) ?? model);
}

const SUCO_TOOLS: Record<string, SucoTool> = {
  delegate_task: {
    label: (input) => {
      const title = field(input, "title");
      return title === null ? tr("tools.suco.delegate") : tr("tools.suco.delegateNamed", { title: clip(title) });
    },
    icon: "delegate",
  },
  task_status: {
    label: () => tr("tools.suco.taskStatus"),
    icon: "delegate",
  },
  task_followup: {
    label: () => tr("tools.suco.taskFollowup"),
    icon: "delegate",
  },
  task_cancel: {
    label: () => tr("tools.suco.taskCancel"),
    icon: "delegate",
  },
  thread_info: { label: () => tr("tools.suco.threadInfo"), icon: "chat" },
  thread_send: { label: () => tr("tools.suco.threadSend"), icon: "chat" },
  thread_read: {
    label: () => tr("tools.suco.threadRead"),
    icon: "rules",
  },
  invite_reply: {
    label: (input, options) => {
      const model = invitedModel(input, options);
      return model === null ? tr("tools.suco.inviteReply") : tr("tools.suco.inviteReplyModel", { model });
    },
    icon: "chat",
  },
  report_to_parent: {
    label: (input) => {
      const summary = field(input, "summary");
      return summary === null
        ? tr("tools.suco.reportToParent")
        : tr("tools.suco.reportToParentSummary", { summary: clip(summary) });
    },
    icon: "back",
  },
  capabilities: {
    label: () => tr("tools.suco.capabilities"),
    icon: "delegate",
  },
};
// The name the task asked for as well as the tool's own.
SUCO_TOOLS.task_continue = SUCO_TOOLS.task_followup!;

const isSuco = (tool: ToolCall): boolean => tool.kind === "mcp" && tool.server === "suco";

/** Suco's own tool behind `tool`, when it is one Suco knows. */
const sucoTool = (tool: ToolCall): SucoTool | undefined =>
  tool.kind === "mcp" && isSuco(tool) && Object.hasOwn(SUCO_TOOLS, tool.tool) ? SUCO_TOOLS[tool.tool] : undefined;

const READS = new Set(["Read", "NotebookRead"]);
const SEARCHES = new Set(["Grep", "Glob", "LS"]);
const WEB_FETCHES = new Set(["WebFetch", "open_page", "find_in_page"]);
const SEARCH_ICONS = new Set(["Grep", "Glob"]);
const READ_ICONS = new Set(["Read", "NotebookRead"]);

/** Closed provider-agnostic activity categories used for live single-line status and settled episode titles. */
export type ActivityKind =
  | "thinking"
  | "web"
  | "read"
  | "search"
  | "edit"
  | "command"
  | "image"
  | "skill"
  | "delegate"
  | "subagent"
  | "workflow"
  | "tool";

export type ToolActivityKind = Exclude<ActivityKind, "thinking">;

export interface ToolActivity {
  kind: ToolActivityKind;
  /** Live working label while this tool runs. */
  liveLabel: string;
  /** Settled short title when an episode consists solely of this activity. */
  settledLabel: string;
}

const ACTIVITIES: Record<
  | "web"
  | "webFetch"
  | "read"
  | "search"
  | "edit"
  | "command"
  | "imageView"
  | "imageGen"
  | "skill"
  | "delegate"
  | "subagent"
  | "subagentWait"
  | "subagentContinue"
  | "subagentCollab"
  | "workflow"
  | "tool",
  ToolActivity
> = {
  web: {
    kind: "web",
    get liveLabel() {
      return tr("tools.activity.web");
    },
    get settledLabel() {
      return tr("tools.activity.web");
    },
  },
  webFetch: {
    kind: "web",
    get liveLabel() {
      return tr("tools.activity.webFetch");
    },
    get settledLabel() {
      return tr("tools.activity.webFetch");
    },
  },
  read: {
    kind: "read",
    get liveLabel() {
      return tr("tools.activity.read");
    },
    get settledLabel() {
      return tr("tools.activity.read");
    },
  },
  search: {
    kind: "search",
    get liveLabel() {
      return tr("tools.activity.search");
    },
    get settledLabel() {
      return tr("tools.activity.search");
    },
  },
  edit: {
    kind: "edit",
    get liveLabel() {
      return tr("tools.activity.edit");
    },
    get settledLabel() {
      return tr("tools.activity.edit");
    },
  },
  command: {
    kind: "command",
    get liveLabel() {
      return tr("tools.activity.command");
    },
    get settledLabel() {
      return tr("tools.activity.command");
    },
  },
  imageView: {
    kind: "image",
    get liveLabel() {
      return tr("tools.activity.imageView");
    },
    get settledLabel() {
      return tr("tools.activity.imageView");
    },
  },
  imageGen: {
    kind: "image",
    get liveLabel() {
      return tr("tools.activity.imageGen");
    },
    get settledLabel() {
      return tr("tools.activity.imageGen");
    },
  },
  skill: {
    kind: "skill",
    get liveLabel() {
      return tr("tools.activity.skill");
    },
    get settledLabel() {
      return tr("tools.activity.skill");
    },
  },
  delegate: {
    kind: "delegate",
    get liveLabel() {
      return tr("tools.activity.delegateLive");
    },
    get settledLabel() {
      return tr("tools.activity.delegateSettled");
    },
  },
  subagent: {
    kind: "subagent",
    get liveLabel() {
      return tr("tools.activity.subagentLive");
    },
    get settledLabel() {
      return tr("tools.activity.subagentSettled");
    },
  },
  subagentWait: {
    kind: "subagent",
    get liveLabel() {
      return tr("tools.activity.subagentWait");
    },
    get settledLabel() {
      return tr("tools.activity.subagentWait");
    },
  },
  subagentContinue: {
    kind: "subagent",
    get liveLabel() {
      return tr("tools.activity.subagentContinue");
    },
    get settledLabel() {
      return tr("tools.activity.subagentContinue");
    },
  },
  subagentCollab: {
    kind: "subagent",
    get liveLabel() {
      return tr("tools.activity.subagentCollab");
    },
    get settledLabel() {
      return tr("tools.activity.subagentCollab");
    },
  },
  workflow: {
    kind: "workflow",
    get liveLabel() {
      return tr("tools.activity.workflowLive");
    },
    get settledLabel() {
      return tr("tools.activity.workflowSettled");
    },
  },
  tool: {
    kind: "tool",
    get liveLabel() {
      return tr("tools.activity.tool");
    },
    get settledLabel() {
      return tr("tools.activity.tool");
    },
  },
};

const CATEGORY_ICONS: Record<ToolCategory, ToolIconKind> = {
  read: "rules",
  list: "folder",
  search: "search",
  web: "globe",
  image: "fileMedia",
  skill: "tool",
  agent: "subagent",
  tool: "tool",
};

/** Unified semantic description for one `ToolCall`, driving icon, category, label, live headline, and command merging. */
export interface ToolSemantics {
  readonly activity: ToolActivity;
  readonly icon: ToolIconKind;
  readonly label: string;
  readonly liveDisplay: LiveHeadlineDisplay;
  /** True only for opaque/technical shell commands without trusted title or structured read-only actions. */
  readonly isGenericCommand: boolean;
  /** Whether the primary label displays raw code and should render in monospace. */
  readonly isMono: boolean;
}

/** Whether `tool` represents a native provider sub-agent (promoted to a first-class row outside tool batches). */
export function isNativeAgentTool(tool: ToolCall): boolean {
  return isNativeSubagentSpawn(tool);
}

function todoProgress(input: unknown): string {
  const todos = record(input).todos;
  if (!Array.isArray(todos) || todos.length === 0) return tr("tools.other.todoUpdate");
  const done = todos.filter((t) => record(t).status === "completed").length;
  return tr("tools.other.todoUpdateProgress", { done, total: todos.length });
}

function subAgentDescOf(input: unknown): string | null {
  const collab = parseCodexCollabPayload(input);
  return (
    field(input, "Role", "role", "description", "Description") ??
    formatNativeAgentPath(collab?.agentPath) ??
    field(input, "Prompt", "prompt")
  );
}

/**
 * Single semantic analyzer for structured read-only `command.actions` (including mixed `read + search` / `read + list`).
 * Returns `null` when actions are absent or contain any `unknown` command.
 */
function describeReadOnlyCommandActions(actions: readonly CommandAction[] | undefined): {
  activity: ToolActivity;
  icon: ToolIconKind;
  label: string;
  liveDisplay: LiveHeadlineDisplay;
} | null {
  if (!actions || actions.length === 0) return null;
  if (actions.some((a) => a.type === "unknown")) return null;

  if (actions.every((a) => a.type === "read")) {
    if (actions.length === 1) {
      const only = actions[0]!;
      const rawTarget = only.path.trim() || only.name.trim();
      const target = rawTarget ? shortPath(rawTarget) : null;
      return {
        activity: ACTIVITIES.read,
        icon: "rules",
        label: target ? tr("tools.other.readPath", { path: target }) : tr("tools.other.readFile"),
        liveDisplay: target
          ? targetHeadlineDisplay("read", tr("tools.live.readingTarget", { target: LIVE_SLOT_MARKER }), target)
          : plainHeadlineDisplay("read", tr("tools.live.reading")),
      };
    }
    const first = actions[0]!;
    const rawTarget = first.path.trim() || first.name.trim();
    const target = rawTarget ? shortPath(rawTarget) : null;
    return {
      activity: ACTIVITIES.read,
      icon: "rules",
      label: target
        ? tr("tools.other.readFilesWithFirst", { path: target, count: actions.length })
        : trPlural("tools.other.readFilesCount.one", "tools.other.readFilesCount.other", actions.length),
      liveDisplay: target
        ? targetHeadlineDisplay(
            "read_multi",
            tr("tools.live.readingFilesWithFirst", { target: LIVE_SLOT_MARKER, count: actions.length }),
            target,
          )
        : plainHeadlineDisplay(
            "read_multi",
            trPlural("tools.live.readingFilesCount.one", "tools.live.readingFilesCount.other", actions.length),
          ),
    };
  }

  if (actions.every((a) => a.type === "list")) {
    if (actions.length === 1) {
      const only = actions[0]!;
      const target = only.path?.trim() ? shortPath(only.path) : null;
      return {
        activity: ACTIVITIES.search,
        icon: "folder",
        label: target ? tr("tools.other.listDirPath", { path: target }) : tr("tools.other.listDir"),
        liveDisplay: target
          ? targetHeadlineDisplay("list", tr("tools.live.listingDirTarget", { target: LIVE_SLOT_MARKER }), target)
          : plainHeadlineDisplay("list", tr("tools.live.listingDir")),
      };
    }
    return {
      activity: ACTIVITIES.search,
      icon: "folder",
      label: trPlural("tools.other.listDirsCount.one", "tools.other.listDirsCount.other", actions.length),
      liveDisplay: plainHeadlineDisplay(
        "list_multi",
        trPlural("tools.live.listingDirsCount.one", "tools.live.listingDirsCount.other", actions.length),
      ),
    };
  }

  // Every remaining pure read-only combination (`search`, `search + list`, `read + search`, `read + list`, `read + search + list`).
  if (actions.every((a) => a.type === "read" || a.type === "search" || a.type === "list")) {
    if (actions.length === 1 && actions[0]!.type === "search") {
      const only = actions[0]!;
      const query = only.query?.trim() ? clip(only.query.trim()) : null;
      if (query) {
        return {
          activity: ACTIVITIES.search,
          icon: "search",
          label: tr("tools.other.searchPattern", { pattern: query }),
          liveDisplay: targetHeadlineDisplay(
            "search_pattern",
            tr("tools.live.searchingPattern", { target: LIVE_SLOT_MARKER }),
            query,
          ),
        };
      }
      const path = only.path?.trim() ? shortPath(only.path) : null;
      if (path) {
        return {
          activity: ACTIVITIES.search,
          icon: "search",
          label: tr("tools.other.findFilesPattern", { pattern: path }),
          liveDisplay: targetHeadlineDisplay(
            "find_files",
            tr("tools.live.findingFilesTarget", { target: LIVE_SLOT_MARKER }),
            path,
          ),
        };
      }
      return {
        activity: ACTIVITIES.search,
        icon: "search",
        label: tr("tools.other.searchContent"),
        liveDisplay: plainHeadlineDisplay("search", tr("tools.live.searchingCode")),
      };
    }
    return {
      activity: ACTIVITIES.search,
      icon: "search",
      label: trPlural("tools.other.searchedPlacesCount.one", "tools.other.searchedPlacesCount.other", actions.length),
      liveDisplay: plainHeadlineDisplay(
        "search_multi",
        trPlural("tools.live.searchingPlacesCount.one", "tools.live.searchingPlacesCount.other", actions.length),
      ),
    };
  }

  return null;
}

function defaultLiveForActivity(activity: ToolActivity): LiveHeadlineDisplay {
  switch (activity.kind) {
    case "read":
      return plainHeadlineDisplay("read", tr("tools.live.reading"));
    case "search":
      return plainHeadlineDisplay("search", tr("tools.live.searchingCode"));
    case "web":
      return activity === ACTIVITIES.webFetch
        ? plainHeadlineDisplay("web_fetch", tr("tools.live.visitingWeb"))
        : plainHeadlineDisplay("web_search", tr("tools.live.searchingWeb"));
    case "edit":
      return plainHeadlineDisplay("edit", tr("tools.live.editingFiles"));
    case "command":
      return plainHeadlineDisplay("command", tr("tools.live.runningCommand"));
    case "image":
      return activity === ACTIVITIES.imageGen
        ? plainHeadlineDisplay("image_gen", tr("tools.live.generatingImage"))
        : plainHeadlineDisplay("image_view", tr("tools.live.viewingImage"));
    case "skill":
      return plainHeadlineDisplay("skill", tr("tools.live.loadingSkill"));
    case "delegate":
      return plainHeadlineDisplay("delegate", tr("conversation.waitingDelegation"));
    case "subagent":
      return plainHeadlineDisplay("subagent", tr("tools.live.startingSubAgent"));
    case "workflow":
      return plainHeadlineDisplay("workflow", tr("tools.live.runningWorkflow"));
    case "tool":
      return plainHeadlineDisplay("tool", tr("tools.live.usingTools"));
  }
}

function describeOtherTool(tool: Extract<ToolCall, { kind: "other" }>): ToolSemantics {
  const { name, input, category } = tool;
  const rawTitle = tool.title?.replace(/\s+/g, " ").trim() || null;
  const trustedTitle = rawTitle && !isGenericNativeToolTitle(rawTitle, name) ? rawTitle : null;

  // Image viewing always shows clean "查看图片" / "View image" without path suffix and uses the media icon.
  if (isImageView(tool)) {
    return {
      activity: ACTIVITIES.imageView,
      icon: "fileMedia",
      label: tr("tools.other.viewImage"),
      liveDisplay: plainHeadlineDisplay("image_view", tr("tools.live.viewingImage")),
      isGenericCommand: false,
      isMono: false,
    };
  }
  if (name === "image_generation") {
    return {
      activity: ACTIVITIES.imageGen,
      icon: "fileMedia",
      label: tr("tools.other.generateImage"),
      liveDisplay: plainHeadlineDisplay("image_gen", tr("tools.live.generatingImage")),
      isGenericCommand: false,
      isMono: false,
    };
  }

  if (isNativeWorkflowTool(tool)) {
    const icon: ToolIconKind = category ? CATEGORY_ICONS[category] : "tool";
    const desc = field(input, "Description", "description");
    if (trustedTitle) {
      return {
        activity: ACTIVITIES.workflow,
        icon,
        label: trustedTitle,
        liveDisplay: plainHeadlineDisplay("titled_workflow", trustedTitle),
        isGenericCommand: false,
        isMono: false,
      };
    }
    const clipped = desc ? clip(desc) : null;
    return {
      activity: ACTIVITIES.workflow,
      icon,
      label: clipped ? tr("tools.other.workflowDesc", { desc: clipped }) : tr("tools.other.runWorkflow"),
      liveDisplay: clipped
        ? targetHeadlineDisplay(
            "workflow",
            tr("tools.live.runningWorkflowTarget", { target: LIVE_SLOT_MARKER }),
            clipped,
          )
        : plainHeadlineDisplay("workflow", tr("tools.live.runningWorkflow")),
      isGenericCommand: false,
      isMono: false,
    };
  }

  if (isNativeSubagentSpawn(tool)) {
    const desc = subAgentDescOf(input) ?? trustedTitle;
    const clipped = desc ? clip(desc) : null;
    return {
      activity: ACTIVITIES.subagent,
      icon: category ? CATEGORY_ICONS[category] : "subagent",
      label: clipped ? tr("tools.other.subAgentDesc", { desc: clipped }) : tr("tools.other.startSubAgent"),
      liveDisplay: clipped
        ? targetHeadlineDisplay(
            "subagent",
            tr("tools.live.startingSubAgentTarget", { target: LIVE_SLOT_MARKER }),
            clipped,
          )
        : plainHeadlineDisplay("subagent", tr("tools.live.startingSubAgent")),
      isGenericCommand: false,
      isMono: false,
    };
  }

  if (nativeAgentToolKind(tool) === "collab") {
    const collab = parseCodexCollabPayload(input);
    const desc = formatNativeAgentPath(collab?.agentPath) ?? collab?.prompt ?? field(input, "prompt");
    const clipped = desc ? clip(desc) : null;
    const icon: ToolIconKind = category ? CATEGORY_ICONS[category] : "subagent";
    switch (name) {
      case "collab_wait":
        return {
          activity: ACTIVITIES.subagentWait,
          icon,
          label: trustedTitle ?? tr("tools.other.waitSubAgent"),
          liveDisplay: trustedTitle
            ? plainHeadlineDisplay("titled_subagent", trustedTitle)
            : plainHeadlineDisplay("subagent_wait", tr("tools.live.waitingSubAgent")),
          isGenericCommand: false,
          isMono: false,
        };
      case "collab_interacted":
      case "collab_sendInput":
      case "collab_sendMessage":
      case "collab_followupTask":
      case "collab_resumeAgent":
        return {
          activity: ACTIVITIES.subagentContinue,
          icon,
          label:
            trustedTitle ??
            (clipped ? tr("tools.other.continueSubAgentNamed", { desc: clipped }) : tr("tools.other.continueSubAgent")),
          liveDisplay: trustedTitle
            ? plainHeadlineDisplay("titled_subagent", trustedTitle)
            : clipped
              ? targetHeadlineDisplay(
                  "subagent_continue",
                  tr("tools.live.continuingSubAgentTarget", { target: LIVE_SLOT_MARKER }),
                  clipped,
                )
              : plainHeadlineDisplay("subagent_continue", tr("tools.live.continuingSubAgent")),
          isGenericCommand: false,
          isMono: false,
        };
      case "collab_completed":
        return {
          activity: ACTIVITIES.subagentCollab,
          icon,
          label:
            trustedTitle ??
            (clipped
              ? tr("tools.other.subAgentCompletedNamed", { desc: clipped })
              : tr("tools.other.subAgentCompleted")),
          liveDisplay: plainHeadlineDisplay("subagent_collab", trustedTitle ?? tr("tools.live.subAgentCollab")),
          isGenericCommand: false,
          isMono: false,
        };
      case "collab_interrupted":
        return {
          activity: ACTIVITIES.subagentCollab,
          icon,
          label:
            trustedTitle ??
            (clipped
              ? tr("tools.other.subAgentInterruptedNamed", { desc: clipped })
              : tr("tools.other.subAgentInterrupted")),
          liveDisplay: plainHeadlineDisplay("subagent_collab", trustedTitle ?? tr("tools.live.subAgentCollab")),
          isGenericCommand: false,
          isMono: false,
        };
      case "collab_closeAgent":
      case "collab_interruptAgent":
        return {
          activity: ACTIVITIES.subagentCollab,
          icon,
          label: trustedTitle ?? tr("tools.other.stopSubAgent"),
          liveDisplay: plainHeadlineDisplay("subagent_stop", trustedTitle ?? tr("tools.live.stoppingSubAgent")),
          isGenericCommand: false,
          isMono: false,
        };
      case "collab_listAgents":
        return {
          activity: ACTIVITIES.subagentCollab,
          icon,
          label: trustedTitle ?? tr("tools.other.listSubAgents"),
          liveDisplay: plainHeadlineDisplay("subagent_list", trustedTitle ?? tr("tools.live.listingSubAgents")),
          isGenericCommand: false,
          isMono: false,
        };
      default:
        return {
          activity: ACTIVITIES.subagentCollab,
          icon,
          label: trustedTitle ?? humanizeName(name),
          liveDisplay: plainHeadlineDisplay("subagent_collab", trustedTitle ?? tr("tools.live.subAgentCollab")),
          isGenericCommand: false,
          isMono: false,
        };
    }
  }

  // Resolve base activity and icon once from category + built-in tool name.
  let activity: ToolActivity;
  if (category) {
    switch (category) {
      case "read":
        activity = ACTIVITIES.read;
        break;
      case "search":
      case "list":
        activity = ACTIVITIES.search;
        break;
      case "web":
        activity = WEB_FETCHES.has(name) ? ACTIVITIES.webFetch : ACTIVITIES.web;
        break;
      case "image":
        activity = ACTIVITIES.imageView;
        break;
      case "skill":
        activity = ACTIVITIES.skill;
        break;
      case "agent":
        activity = ACTIVITIES.subagent;
        break;
      case "tool":
        activity = ACTIVITIES.tool;
        break;
    }
  } else if (READS.has(name)) {
    activity = ACTIVITIES.read;
  } else if (SEARCHES.has(name)) {
    activity = ACTIVITIES.search;
  } else if (WEB_FETCHES.has(name)) {
    activity = ACTIVITIES.webFetch;
  } else if (name === "NotebookEdit") {
    activity = ACTIVITIES.edit;
  } else if (name === "Skill") {
    activity = ACTIVITIES.skill;
  } else {
    activity = ACTIVITIES.tool;
  }

  let icon: ToolIconKind;
  if (category) {
    icon = CATEGORY_ICONS[category];
  } else if (name === "LS") {
    icon = "folder";
  } else if (SEARCH_ICONS.has(name)) {
    icon = "search";
  } else if (READ_ICONS.has(name)) {
    icon = "rules";
  } else if (WEB_FETCHES.has(name)) {
    icon = "globe";
  } else if (name === "TodoWrite") {
    icon = "list";
  } else if (name === "NotebookEdit") {
    icon = "diff";
  } else if (name === "AskUserQuestion") {
    icon = "chat";
  } else {
    icon = "tool";
  }

  if (trustedTitle) {
    return {
      activity,
      icon,
      label: trustedTitle,
      liveDisplay: plainHeadlineDisplay(`titled_${activity.kind}`, trustedTitle),
      isGenericCommand: false,
      isMono: false,
    };
  }

  if (READS.has(name)) {
    const raw = field(input, "file_path", "notebook_path", "path");
    const target = raw ? shortPath(raw) : null;
    return {
      activity,
      icon,
      label: target ? tr("tools.other.readPath", { path: target }) : tr("tools.other.readFile"),
      liveDisplay: target
        ? targetHeadlineDisplay("read", tr("tools.live.readingTarget", { target: LIVE_SLOT_MARKER }), target)
        : plainHeadlineDisplay("read", tr("tools.live.reading")),
      isGenericCommand: false,
      isMono: false,
    };
  }

  switch (name) {
    case "Grep": {
      const raw = field(input, "pattern");
      const target = raw ? clip(raw) : null;
      return {
        activity,
        icon,
        label: target ? tr("tools.other.searchPattern", { pattern: target }) : tr("tools.other.searchContent"),
        liveDisplay: target
          ? targetHeadlineDisplay(
              "search_pattern",
              tr("tools.live.searchingPattern", { target: LIVE_SLOT_MARKER }),
              target,
            )
          : plainHeadlineDisplay("search", tr("tools.live.searchingCode")),
        isGenericCommand: false,
        isMono: false,
      };
    }
    case "Glob": {
      const raw = field(input, "pattern");
      const target = raw ? clip(raw) : null;
      return {
        activity,
        icon,
        label: target ? tr("tools.other.findFilesPattern", { pattern: target }) : tr("tools.other.findFiles"),
        liveDisplay: target
          ? targetHeadlineDisplay(
              "find_files",
              tr("tools.live.findingFilesTarget", { target: LIVE_SLOT_MARKER }),
              target,
            )
          : plainHeadlineDisplay("find_files", tr("tools.live.findingFiles")),
        isGenericCommand: false,
        isMono: false,
      };
    }
    case "LS": {
      const raw = field(input, "path");
      const target = raw ? shortPath(raw) : null;
      return {
        activity,
        icon,
        label: target ? tr("tools.other.listDirPath", { path: target }) : tr("tools.other.listDir"),
        liveDisplay: target
          ? targetHeadlineDisplay("list", tr("tools.live.listingDirTarget", { target: LIVE_SLOT_MARKER }), target)
          : plainHeadlineDisplay("list", tr("tools.live.listingDir")),
        isGenericCommand: false,
        isMono: false,
      };
    }
    case "WebFetch":
    case "open_page": {
      const raw = field(input, "url");
      const target = raw ? shortUrl(raw) : null;
      return {
        activity,
        icon,
        label: target ? tr("tools.other.visitUrl", { url: target }) : tr("tools.other.visitWeb"),
        liveDisplay: target
          ? targetHeadlineDisplay("web_fetch", tr("tools.live.visitingUrl", { target: LIVE_SLOT_MARKER }), target)
          : plainHeadlineDisplay("web_fetch", tr("tools.live.visitingWeb")),
        isGenericCommand: false,
        isMono: false,
      };
    }
    case "find_in_page": {
      const urlRaw = field(input, "url");
      const patternRaw = field(input, "pattern");
      const url = urlRaw ? shortUrl(urlRaw) : null;
      const pattern = patternRaw ? clip(patternRaw) : null;
      if (url && pattern) {
        return {
          activity,
          icon,
          label: tr("tools.other.searchOnUrl", { url, pattern }),
          liveDisplay: targetHeadlineDisplay(
            "find_in_page",
            tr("tools.live.searchingOnUrl", { url, target: LIVE_SLOT_MARKER }),
            pattern,
          ),
          isGenericCommand: false,
          isMono: false,
        };
      }
      if (url) {
        return {
          activity,
          icon,
          label: tr("tools.other.visitUrl", { url }),
          liveDisplay: targetHeadlineDisplay(
            "web_fetch",
            tr("tools.live.visitingUrl", { target: LIVE_SLOT_MARKER }),
            url,
          ),
          isGenericCommand: false,
          isMono: false,
        };
      }
      if (pattern) {
        return {
          activity,
          icon,
          label: tr("tools.other.searchPattern", { pattern }),
          liveDisplay: targetHeadlineDisplay(
            "search_pattern",
            tr("tools.live.searchingPattern", { target: LIVE_SLOT_MARKER }),
            pattern,
          ),
          isGenericCommand: false,
          isMono: false,
        };
      }
      return {
        activity,
        icon,
        label: tr("tools.other.visitWeb"),
        liveDisplay: plainHeadlineDisplay("web_fetch", tr("tools.live.visitingWeb")),
        isGenericCommand: false,
        isMono: false,
      };
    }
    case "ToolSearch":
      return {
        activity,
        icon,
        label: tr("tools.other.loadTools"),
        liveDisplay: plainHeadlineDisplay("load_tools", tr("tools.live.loadingTools")),
        isGenericCommand: false,
        isMono: false,
      };
    case "TodoWrite":
      return {
        activity,
        icon,
        label: todoProgress(input),
        liveDisplay: plainHeadlineDisplay("todo", tr("tools.live.updatingTodos")),
        isGenericCommand: false,
        isMono: false,
      };
    case "Skill": {
      const raw = field(input, "skill", "command", "name");
      const target = raw ? clip(raw) : null;
      return {
        activity,
        icon,
        label: target ? tr("tools.other.useSkillNamed", { skill: target }) : tr("tools.other.useSkill"),
        liveDisplay: target
          ? targetHeadlineDisplay("skill", tr("tools.live.usingSkillTarget", { target: LIVE_SLOT_MARKER }), target)
          : plainHeadlineDisplay("skill", tr("tools.live.loadingSkill")),
        isGenericCommand: false,
        isMono: false,
      };
    }
    case "NotebookEdit": {
      const raw = field(input, "notebook_path");
      const target = raw ? shortPath(raw) : null;
      return {
        activity,
        icon,
        label: target ? tr("tools.other.editNotebookPath", { path: target }) : tr("tools.other.editNotebook"),
        liveDisplay: target
          ? targetHeadlineDisplay(
              "edit_notebook",
              tr("tools.live.editingNotebookTarget", { target: LIVE_SLOT_MARKER }),
              target,
            )
          : plainHeadlineDisplay("edit_notebook", tr("tools.live.editingNotebook")),
        isGenericCommand: false,
        isMono: false,
      };
    }
    case "AskUserQuestion":
      return {
        activity,
        icon,
        label: tr("tools.other.askUser"),
        liveDisplay: plainHeadlineDisplay("ask_user", tr("tools.other.askUser")),
        isGenericCommand: false,
        isMono: false,
      };
    case "EnterPlanMode":
      return {
        activity,
        icon,
        label: tr("tools.other.enterPlanMode"),
        liveDisplay: plainHeadlineDisplay("plan_mode", tr("tools.other.enterPlanMode")),
        isGenericCommand: false,
        isMono: false,
      };
    case "ExitPlanMode":
      return {
        activity,
        icon,
        label: tr("tools.other.exitPlanMode"),
        liveDisplay: plainHeadlineDisplay("plan_mode", tr("tools.other.exitPlanMode")),
        isGenericCommand: false,
        isMono: false,
      };
    default:
      return {
        activity,
        icon,
        label: humanizeName(name),
        liveDisplay: defaultLiveForActivity(activity),
        isGenericCommand: false,
        isMono: false,
      };
  }
}

/**
 * Single semantic resolver for any `ToolCall`.
 * Drives `toolActivity`, `toolIconKind`, `toolLabel`, `toolIsMono`, `isGenericCommandTool`, and `classifyToolActivity`.
 */
export function describeTool(tool: ToolCall, options: ToolLabelOptions = {}): ToolSemantics {
  switch (tool.kind) {
    case "command": {
      const trustedTitle = tool.title?.replace(/\s+/g, " ").trim() || null;
      const readOnly = describeReadOnlyCommandActions(tool.actions);
      if (readOnly) {
        return {
          activity: readOnly.activity,
          icon: readOnly.icon,
          label: trustedTitle ?? readOnly.label,
          liveDisplay: trustedTitle
            ? plainHeadlineDisplay(`titled_${readOnly.activity.kind}`, trustedTitle)
            : readOnly.liveDisplay,
          isGenericCommand: false,
          isMono: false,
        };
      }
      if (trustedTitle) {
        return {
          activity: ACTIVITIES.command,
          icon: "terminal",
          label: trustedTitle,
          liveDisplay: plainHeadlineDisplay("titled_command", trustedTitle),
          isGenericCommand: false,
          isMono: false,
        };
      }
      return {
        activity: ACTIVITIES.command,
        icon: "terminal",
        label: tr("tools.command.generic"),
        liveDisplay: plainHeadlineDisplay("command", tr("tools.live.runningCommand")),
        isGenericCommand: true,
        isMono: false,
      };
    }
    case "file_change": {
      const [only] = tool.changes;
      if (tool.changes.length === 1 && only) {
        const target = only.path.trim() !== "" ? shortPath(only.path) : null;
        return {
          activity: ACTIVITIES.edit,
          icon: "diff",
          label: target
            ? tr("tools.changePath", { action: changeLabel(only.change), path: target })
            : changeFileLabel(only.change),
          liveDisplay: target
            ? liveEditTarget(only.change, target)
            : plainHeadlineDisplay(`edit_${only.change}`, liveEditPlain(only.change)),
          isGenericCommand: false,
          isMono: false,
        };
      }
      const count = tool.changes.length;
      return {
        activity: ACTIVITIES.edit,
        icon: "diff",
        label: trPlural("tools.changedFilesCount.one", "tools.changedFilesCount.other", count),
        liveDisplay:
          count > 0
            ? plainHeadlineDisplay(
                "edit_multi",
                trPlural("tools.live.editingFilesCount.one", "tools.live.editingFilesCount.other", count),
              )
            : plainHeadlineDisplay("edit", tr("tools.live.editingFiles")),
        isGenericCommand: false,
        isMono: false,
      };
    }
    case "web_search": {
      const query = tool.query.replace(/\s+/g, " ").trim();
      const target = query !== "" ? clip(query) : null;
      return {
        activity: ACTIVITIES.web,
        icon: "globe",
        label: target ? tr("tools.other.searchWebQuery", { query: target }) : tr("tools.activity.web"),
        liveDisplay: target
          ? targetHeadlineDisplay(
              "web_search",
              tr("tools.live.searchingWebTarget", { target: LIVE_SLOT_MARKER }),
              target,
            )
          : plainHeadlineDisplay("web_search", tr("tools.live.searchingWeb")),
        isGenericCommand: false,
        isMono: false,
      };
    }
    case "mcp": {
      if (isComputerUse(tool)) {
        const label = field(tool.input, "title") ?? tr("tools.computer.action");
        return {
          activity: ACTIVITIES.tool,
          icon: "tool",
          label,
          liveDisplay: plainHeadlineDisplay("computer", label),
          isGenericCommand: false,
          isMono: false,
        };
      }
      if (isSuco(tool)) {
        const known = sucoTool(tool);
        const activity = tool.tool === "delegate_task" ? ACTIVITIES.delegate : ACTIVITIES.tool;
        const label = known?.label(tool.input, options) ?? tr("tools.suco.fallback", { name: humanizeName(tool.tool) });
        return {
          activity,
          icon: known?.icon ?? "tool",
          label,
          liveDisplay: plainHeadlineDisplay(
            tool.tool === "delegate_task" ? "delegate" : `suco_${tool.tool}`,
            known ? label : tr("tools.live.usingTools"),
          ),
          isGenericCommand: false,
          isMono: false,
        };
      }
      const server = tool.server.trim();
      const label =
        server === "" ? humanizeName(tool.tool) : tr("tools.mcpFallback", { server, name: humanizeName(tool.tool) });
      return {
        activity: ACTIVITIES.tool,
        icon: "tool",
        label,
        liveDisplay: plainHeadlineDisplay("tool", tr("tools.live.usingTools")),
        isGenericCommand: false,
        isMono: false,
      };
    }
    case "other":
      return describeOtherTool(tool);
  }
}

/**
 * Classifies any provider's `ToolCall` into Suco's closed provider-agnostic activity set so live status lines and
 * settled episode titles never leak raw tool or MCP server names.
 */
export function toolActivity(tool: ToolCall): ToolActivity {
  return describeTool(tool).activity;
}

/** Clean command text for expanded details and search: unwraps shell wrappers (`zsh -lc`), falling back to `actions[0].command`. */
export function displayCommand(tool: Extract<ToolCall, { kind: "command" }>): string {
  const raw = unwrapShellCommand(tool.command);
  if (raw !== "") return raw;
  const firstUnknown = tool.actions?.find((a) => a.type === "unknown");
  if (firstUnknown && firstUnknown.type === "unknown") return unwrapShellCommand(firstUnknown.command);
  return "";
}

/** Whether a tool call renders its primary label in monospace (opaque shell commands now degrade to plain localized labels). */
export function toolIsMono(tool: ToolCall): boolean {
  return describeTool(tool).isMono;
}

/** Whether a tool call is an opaque/generic shell command eligible for consecutive command merging and live ordinal counting. */
export function isGenericCommandTool(tool: ToolCall): boolean {
  return describeTool(tool).isGenericCommand;
}

/** A tool call's line in the message stream: what it did, in plain words. */
export function toolLabel(tool: ToolCall, options: ToolLabelOptions = {}): string {
  return describeTool(tool, options).label;
}

/** A tool call's icon, by what it does: a command's terminal, a search's magnifier, a page's globe… */
export function toolIconKind(tool: ToolCall): ToolIconKind {
  return describeTool(tool).icon;
}

/**
 * Whether expanding a `ToolCallRow` actually reveals detail content (raw command, changed files, or non-empty
 * output). Row headers already render failed/declined/interrupted and approval statuses, so empty rows stay
 * non-expandable instead of opening a blank "no output" box.
 */
export function toolHasExpandableDetails(
  item: Extract<Item, { kind: "tool_call" }>,
  liveOutput: string | null = null,
): boolean {
  if (item.tool.kind === "command" && displayCommand(item.tool) !== "") return true;
  if (item.tool.kind === "file_change" && item.tool.changes.length > 0) return true;
  if (item.outputDeferred) return true;
  const output = liveOutput ?? item.output;
  if (output !== null && output.trim() !== "") return true;
  return false;
}
