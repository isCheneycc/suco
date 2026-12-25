// How a tool call reads in the message stream: what it did in a few plain words, never the tool's own name
// (`suco.task_status`, `ToolSearch`, `Read`…). Suco's own tools, Claude's and Codex's built-in ones by what they did,
// with the file, the pattern or the page they were given; another server's tool by its server and its name in words.
// The line a fold of calls shows (`toolGroups.ts`) takes its wording for Suco's tools from here too. Pure (no NSH
// imports) so node:test can cover it; the model names come from the caller.
import {
  type CommandAction,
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

/** The icons a tool call shows (names of `components/Icon.tsx`). */
export type ToolIconKind =
  | "terminal"
  | "diff"
  | "search"
  | "folder"
  | "globe"
  | "rules"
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

/** Longest a pattern, a title or a page shows before it is cut. */
const MAX_PART = 48;

const changeLabel = (change: "add" | "modify" | "delete" | "rename") => tr(`tools.change.${change}`);
const changeFileLabel = (change: "add" | "modify" | "delete" | "rename") => tr(`tools.changeFile.${change}`);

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

/**
 * Classifies any provider's `ToolCall` into Suco's closed provider-agnostic activity set so live status lines and
 * settled episode titles never leak raw tool or MCP server names.
 */
export function toolActivity(tool: ToolCall): ToolActivity {
  switch (tool.kind) {
    case "command": {
      const actions = tool.actions;
      if (actions && actions.length > 0 && !actions.some((a) => a.type === "unknown")) {
        if (actions.every((a) => a.type === "read")) return ACTIVITIES.read;
        if (actions.every((a) => a.type === "read" || a.type === "search" || a.type === "list")) {
          return ACTIVITIES.search;
        }
      }
      return ACTIVITIES.command;
    }
    case "file_change":
      return ACTIVITIES.edit;
    case "web_search":
      return ACTIVITIES.web;
    case "mcp":
      return isSuco(tool) && tool.tool === "delegate_task" ? ACTIVITIES.delegate : ACTIVITIES.tool;
    case "other": {
      if (isNativeWorkflowTool(tool)) return ACTIVITIES.workflow;
      if (isNativeSubagentSpawn(tool)) return ACTIVITIES.subagent;
      if (tool.name === "collab_wait") return ACTIVITIES.subagentWait;
      if (
        tool.name === "collab_interacted" ||
        tool.name === "collab_sendInput" ||
        tool.name === "collab_sendMessage" ||
        tool.name === "collab_followupTask" ||
        tool.name === "collab_resumeAgent"
      ) {
        return ACTIVITIES.subagentContinue;
      }
      if (tool.name.startsWith("collab_")) return ACTIVITIES.subagentCollab;
      switch (tool.category) {
        case "read":
          return ACTIVITIES.read;
        case "search":
        case "list":
          return ACTIVITIES.search;
        case "web":
          return WEB_FETCHES.has(tool.name) ? ACTIVITIES.webFetch : ACTIVITIES.web;
        case "image":
          return tool.name === "image_generation" ? ACTIVITIES.imageGen : ACTIVITIES.imageView;
        case "skill":
          return ACTIVITIES.skill;
        case "agent":
          return ACTIVITIES.subagent;
        case "tool":
          return ACTIVITIES.tool;
      }
      if (READS.has(tool.name)) return ACTIVITIES.read;
      if (SEARCHES.has(tool.name)) return ACTIVITIES.search;
      if (WEB_FETCHES.has(tool.name)) return ACTIVITIES.webFetch;
      if (tool.name === "NotebookEdit") return ACTIVITIES.edit;
      if (tool.name === "view_image") return ACTIVITIES.imageView;
      if (tool.name === "image_generation") return ACTIVITIES.imageGen;
      if (tool.name === "Skill") return ACTIVITIES.skill;
      return ACTIVITIES.tool;
    }
  }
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

/** `some(part)` with the part a call was given, `none` without one. */
const withPart = (part: string | null, some: (part: string) => string, none: string) =>
  part === null ? none : some(part);

function subAgentDescOf(input: unknown): string | null {
  const collab = parseCodexCollabPayload(input);
  return (
    field(input, "Role", "role", "description", "Description") ??
    formatNativeAgentPath(collab?.agentPath) ??
    field(input, "Prompt", "prompt")
  );
}

/** Claude's and Codex's built-in tools that have no kind of their own, by what they did. */
function otherLabel(name: string, input: unknown, category?: ToolCategory): string {
  const syntheticTool: ToolCall = { kind: "other", name, input, ...(category ? { category } : {}) };
  if (READS.has(name))
    return withPart(
      field(input, "file_path", "notebook_path", "path"),
      (p) => tr("tools.other.readPath", { path: shortPath(p) }),
      tr("tools.other.readFile"),
    );
  if (isNativeWorkflowTool(syntheticTool))
    return withPart(
      field(input, "Description", "description"),
      (d) => tr("tools.other.workflowDesc", { desc: clip(d) }),
      tr("tools.other.runWorkflow"),
    );
  if (isNativeSubagentSpawn(syntheticTool))
    return withPart(
      subAgentDescOf(input),
      (d) => tr("tools.other.subAgentDesc", { desc: clip(d) }),
      tr("tools.other.startSubAgent"),
    );
  if (nativeAgentToolKind(syntheticTool) === "collab") {
    const collab = parseCodexCollabPayload(input);
    const desc = formatNativeAgentPath(collab?.agentPath) ?? collab?.prompt ?? field(input, "prompt");
    switch (name) {
      case "collab_wait":
        return tr("tools.other.waitSubAgent");
      case "collab_completed":
        return withPart(
          desc,
          (d) => tr("tools.other.subAgentCompletedNamed", { desc: clip(d) }),
          tr("tools.other.subAgentCompleted"),
        );
      case "collab_interrupted":
        return withPart(
          desc,
          (d) => tr("tools.other.subAgentInterruptedNamed", { desc: clip(d) }),
          tr("tools.other.subAgentInterrupted"),
        );
      case "collab_interacted":
      case "collab_sendInput":
      case "collab_sendMessage":
      case "collab_followupTask":
      case "collab_resumeAgent":
        return withPart(
          desc,
          (d) => tr("tools.other.continueSubAgentNamed", { desc: clip(d) }),
          tr("tools.other.continueSubAgent"),
        );
      case "collab_closeAgent":
      case "collab_interruptAgent":
        return tr("tools.other.stopSubAgent");
      case "collab_listAgents":
        return tr("tools.other.listSubAgents");
    }
  }
  switch (name) {
    case "view_image":
      return withPart(
        field(input, "path", "file_path"),
        (p) => tr("tools.other.viewImagePath", { path: shortPath(p) }),
        tr("tools.other.viewImage"),
      );
    case "Grep":
      return withPart(
        field(input, "pattern"),
        (p) => tr("tools.other.searchPattern", { pattern: clip(p) }),
        tr("tools.other.searchContent"),
      );
    case "Glob":
      return withPart(
        field(input, "pattern"),
        (p) => tr("tools.other.findFilesPattern", { pattern: clip(p) }),
        tr("tools.other.findFiles"),
      );
    case "LS":
      return withPart(
        field(input, "path"),
        (p) => tr("tools.other.listDirPath", { path: shortPath(p) }),
        tr("tools.other.listDir"),
      );
    case "WebFetch":
    case "open_page":
      return withPart(
        field(input, "url"),
        (u) => tr("tools.other.visitUrl", { url: shortUrl(u) }),
        tr("tools.other.visitWeb"),
      );
    case "find_in_page": {
      const url = field(input, "url");
      const pattern = field(input, "pattern");
      if (url && pattern) return tr("tools.other.searchOnUrl", { url: shortUrl(url), pattern: clip(pattern) });
      if (url) return tr("tools.other.visitUrl", { url: shortUrl(url) });
      if (pattern) return tr("tools.other.searchPattern", { pattern: clip(pattern) });
      return tr("tools.other.visitWeb");
    }
    case "ToolSearch":
      return tr("tools.other.loadTools");
    case "TodoWrite":
      return todoProgress(input);
    case "Skill":
      return withPart(
        field(input, "skill", "command", "name"),
        (s) => tr("tools.other.useSkillNamed", { skill: clip(s) }),
        tr("tools.other.useSkill"),
      );
    case "NotebookEdit":
      return withPart(
        field(input, "notebook_path"),
        (p) => tr("tools.other.editNotebookPath", { path: shortPath(p) }),
        tr("tools.other.editNotebook"),
      );
    case "AskUserQuestion":
      return tr("tools.other.askUser");
    case "EnterPlanMode":
      return tr("tools.other.enterPlanMode");
    case "ExitPlanMode":
      return tr("tools.other.exitPlanMode");
    case "image_generation":
      return tr("tools.other.generateImage");
    default:
      return humanizeName(name);
  }
}

/** Human-readable label for semantic `command.actions`, or `null` when actions are absent or contain unknown commands. */
function commandActionsLabel(actions: readonly CommandAction[] | undefined): string | null {
  if (!actions || actions.length === 0) return null;
  if (actions.some((a) => a.type === "unknown")) return null;
  if (actions.length === 1) {
    const only = actions[0]!;
    switch (only.type) {
      case "read": {
        const target = only.path.trim() || only.name.trim();
        return target ? tr("tools.other.readPath", { path: shortPath(target) }) : tr("tools.other.readFile");
      }
      case "list":
        return only.path?.trim()
          ? tr("tools.other.listDirPath", { path: shortPath(only.path) })
          : tr("tools.other.listDir");
      case "search":
        if (only.query?.trim()) return tr("tools.other.searchPattern", { pattern: clip(only.query.trim()) });
        if (only.path?.trim()) return tr("tools.other.findFilesPattern", { pattern: shortPath(only.path) });
        return tr("tools.other.searchContent");
    }
  }
  if (actions.every((a) => a.type === "read")) {
    const first = actions[0]!;
    const target = first.path.trim() || first.name.trim();
    return target
      ? tr("tools.other.readFilesWithFirst", { path: shortPath(target), count: actions.length })
      : trPlural("tools.other.readFilesCount.one", "tools.other.readFilesCount.other", actions.length);
  }
  if (actions.every((a) => a.type === "list")) {
    return trPlural("tools.other.listDirsCount.one", "tools.other.listDirsCount.other", actions.length);
  }
  if (actions.every((a) => a.type === "search" || a.type === "list")) {
    return trPlural("tools.other.searchedPlacesCount.one", "tools.other.searchedPlacesCount.other", actions.length);
  }
  return null;
}

const CATEGORY_ICONS: Record<ToolCategory, ToolIconKind> = {
  read: "rules",
  list: "folder",
  search: "search",
  web: "globe",
  image: "rules",
  skill: "tool",
  agent: "subagent",
  tool: "tool",
};

/** Clean command text for display: unwraps shell wrappers (`zsh -lc`), falling back to `actions[0].command` if needed. */
export function displayCommand(tool: Extract<ToolCall, { kind: "command" }>): string {
  const raw = unwrapShellCommand(tool.command);
  if (raw !== "") return raw;
  const firstUnknown = tool.actions?.find((a) => a.type === "unknown");
  if (firstUnknown && firstUnknown.type === "unknown") return unwrapShellCommand(firstUnknown.command);
  return "";
}

/** Whether a tool call falls back to showing its raw shell command and should render in monospace. */
export function toolIsMono(tool: ToolCall): boolean {
  if (tool.kind !== "command") return false;
  if (tool.title?.replace(/\s+/g, " ").trim()) return false;
  if (commandActionsLabel(tool.actions) !== null) return false;
  return displayCommand(tool) !== "";
}

/** A tool call's line in the message stream: what it did, in plain words. */
export function toolLabel(tool: ToolCall, options: ToolLabelOptions = {}): string {
  switch (tool.kind) {
    case "command": {
      const title = tool.title?.replace(/\s+/g, " ").trim();
      if (title) return title;
      return commandActionsLabel(tool.actions) ?? (displayCommand(tool) || tr("tools.activity.command"));
    }
    case "file_change": {
      const [only] = tool.changes;
      if (tool.changes.length === 1 && only) {
        return only.path.trim() === ""
          ? changeFileLabel(only.change)
          : tr("tools.changePath", { action: changeLabel(only.change), path: shortPath(only.path) });
      }
      return trPlural("tools.changedFilesCount.one", "tools.changedFilesCount.other", tool.changes.length);
    }
    case "web_search": {
      const query = tool.query.replace(/\s+/g, " ").trim();
      return query === "" ? tr("tools.activity.web") : tr("tools.other.searchWebQuery", { query: clip(query) });
    }
    case "mcp": {
      if (isComputerUse(tool)) return field(tool.input, "title") ?? tr("tools.computer.action");
      if (isSuco(tool)) {
        return (
          sucoTool(tool)?.label(tool.input, options) ?? tr("tools.suco.fallback", { name: humanizeName(tool.tool) })
        );
      }
      const server = tool.server.trim();
      return server === ""
        ? humanizeName(tool.tool)
        : tr("tools.mcpFallback", { server, name: humanizeName(tool.tool) });
    }
    case "other": {
      const rawTitle = tool.title?.replace(/\s+/g, " ").trim() || null;
      const title = rawTitle && !isGenericNativeToolTitle(rawTitle, tool.name) ? rawTitle : null;
      if (isNativeSubagentSpawn(tool)) {
        const desc = subAgentDescOf(tool.input) ?? title;
        return desc !== null ? tr("tools.other.subAgentDesc", { desc: clip(desc) }) : tr("tools.other.startSubAgent");
      }
      if (title) return title;
      return otherLabel(tool.name, tool.input, tool.category);
    }
  }
}

const SEARCH_ICONS = new Set(["Grep", "Glob"]);
const READ_ICONS = new Set(["Read", "NotebookRead", "view_image"]);

/** A tool call's icon, by what it does: a command's terminal, a search's magnifier, a page's globe… */
export function toolIconKind(tool: ToolCall): ToolIconKind {
  switch (tool.kind) {
    case "command": {
      const actions = tool.actions;
      if (actions && actions.length > 0 && !actions.some((a) => a.type === "unknown")) {
        if (actions.every((a) => a.type === "read")) return "rules";
        if (actions.every((a) => a.type === "list")) return "folder";
        if (actions.every((a) => a.type === "read" || a.type === "search" || a.type === "list")) return "search";
      }
      return "terminal";
    }
    case "file_change":
      return "diff";
    case "web_search":
      return "globe";
    case "mcp":
      return sucoTool(tool)?.icon ?? "tool";
    case "other":
      if (tool.category) return CATEGORY_ICONS[tool.category];
      if (tool.name === "LS") return "folder";
      if (SEARCH_ICONS.has(tool.name)) return "search";
      if (READ_ICONS.has(tool.name)) return "rules";
      if (WEB_FETCHES.has(tool.name)) return "globe";
      if (nativeAgentToolKind(tool) === "spawn" || nativeAgentToolKind(tool) === "collab") return "subagent";
      if (tool.name === "TodoWrite") return "list";
      if (tool.name === "NotebookEdit") return "diff";
      if (tool.name === "AskUserQuestion") return "chat";
      return "tool";
  }
}
