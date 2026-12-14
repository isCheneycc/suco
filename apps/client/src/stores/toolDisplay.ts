// How a tool call reads in the message stream: what it did in a few plain words, never the tool's own name
// (`suco.task_status`, `ToolSearch`, `Read`…). Suco's own tools, Claude's and Codex's built-in ones by what they did,
// with the file, the pattern or the page they were given; another server's tool by its server and its name in words.
// The line a fold of calls shows (`toolGroups.ts`) takes its wording for Suco's tools from here too. Pure (no NSH
// imports) so node:test can cover it; the model names come from the caller.
import { type CommandAction, type ModelSelection, ProviderId, type ToolCall, type ToolCategory } from "@suco/protocol";

/** The icons a tool call shows (names of `components/Icon.tsx`). */
export type ToolIconKind =
  | "terminal"
  | "diff"
  | "search"
  | "folder"
  | "globe"
  | "rules"
  | "delegate"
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

const CHANGE_LABELS = { add: "新建", modify: "修改", delete: "删除", rename: "重命名" } as const;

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
  return words === "" ? "未命名工具" : words;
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
      return title === null ? "委派任务" : `委派「${clip(title)}」`;
    },
    icon: "delegate",
  },
  task_status: {
    label: () => "查看委派状态",
    icon: "delegate",
  },
  task_followup: {
    label: () => "继续委派任务",
    icon: "delegate",
  },
  task_cancel: {
    label: () => "停止委派任务",
    icon: "delegate",
  },
  thread_read: {
    label: () => "读取对话记录",
    icon: "rules",
  },
  invite_reply: {
    label: (input, options) => {
      const model = invitedModel(input, options);
      return model === null ? "邀请其他模型回复" : `邀请 ${model} 回复`;
    },
    icon: "chat",
  },
  report_to_parent: {
    label: (input) => {
      const summary = field(input, "summary");
      return summary === null ? "向父会话汇报" : `向父会话汇报：${clip(summary)}`;
    },
    icon: "back",
  },
  capabilities: {
    label: () => "查看可委派的模型",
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
const AGENTS = new Set(["Task", "Agent", "spawn_agent"]);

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
  | "tool",
  ToolActivity
> = {
  web: { kind: "web", liveLabel: "搜索网页", settledLabel: "搜索网页" },
  webFetch: { kind: "web", liveLabel: "访问网页", settledLabel: "访问网页" },
  read: { kind: "read", liveLabel: "读取文件", settledLabel: "读取文件" },
  search: { kind: "search", liveLabel: "查找代码", settledLabel: "查找代码" },
  edit: { kind: "edit", liveLabel: "修改文件", settledLabel: "修改文件" },
  command: { kind: "command", liveLabel: "运行命令", settledLabel: "运行命令" },
  imageView: { kind: "image", liveLabel: "查看图片", settledLabel: "查看图片" },
  imageGen: { kind: "image", liveLabel: "生成图片", settledLabel: "生成图片" },
  skill: { kind: "skill", liveLabel: "加载技能", settledLabel: "加载技能" },
  delegate: { kind: "delegate", liveLabel: "等待委派", settledLabel: "1 个委派" },
  tool: { kind: "tool", liveLabel: "调用工具", settledLabel: "调用工具" },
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
        if (actions.every((a) => a.type === "search" || a.type === "list")) return ACTIVITIES.search;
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
          return ACTIVITIES.delegate;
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
      if (AGENTS.has(tool.name)) return ACTIVITIES.delegate;
      return ACTIVITIES.tool;
    }
  }
}

/** Whether `tool` represents a native provider sub-agent (promoted to a first-class row outside tool batches). */
export function isNativeAgentTool(tool: ToolCall): boolean {
  return tool.kind === "other" && (tool.category === "agent" || AGENTS.has(tool.name));
}

function todoProgress(input: unknown): string {
  const todos = record(input).todos;
  if (!Array.isArray(todos) || todos.length === 0) return "更新待办";
  const done = todos.filter((t) => record(t).status === "completed").length;
  return `更新待办（${done}/${todos.length}）`;
}

/** `some(part)` with the part a call was given, `none` without one. */
const withPart = (part: string | null, some: (part: string) => string, none: string) =>
  part === null ? none : some(part);

/** Claude's and Codex's built-in tools that have no kind of their own, by what they did. */
function otherLabel(name: string, input: unknown): string {
  if (READS.has(name))
    return withPart(field(input, "file_path", "notebook_path", "path"), (p) => `读取 ${shortPath(p)}`, "读取文件");
  if (AGENTS.has(name))
    return withPart(field(input, "description", "prompt"), (d) => `子 Agent：${clip(d)}`, "启动子 Agent");
  switch (name) {
    case "view_image":
      return withPart(field(input, "path", "file_path"), (p) => `查看图片 ${shortPath(p)}`, "查看图片");
    case "Grep":
      return withPart(field(input, "pattern"), (p) => `搜索「${clip(p)}」`, "搜索内容");
    case "Glob":
      return withPart(field(input, "pattern"), (p) => `查找文件 ${clip(p)}`, "查找文件");
    case "LS":
      return withPart(field(input, "path"), (p) => `列出目录 ${shortPath(p)}`, "列出目录");
    case "WebFetch":
    case "open_page":
      return withPart(field(input, "url"), (u) => `访问 ${shortUrl(u)}`, "访问网页");
    case "find_in_page": {
      const url = field(input, "url");
      const pattern = field(input, "pattern");
      if (url && pattern) return `在 ${shortUrl(url)} 搜索「${clip(pattern)}」`;
      if (url) return `访问 ${shortUrl(url)}`;
      if (pattern) return `搜索「${clip(pattern)}」`;
      return "访问网页";
    }
    case "ToolSearch":
      return "加载工具";
    case "TodoWrite":
      return todoProgress(input);
    case "Skill":
      return withPart(field(input, "skill", "command", "name"), (s) => `使用技能 ${clip(s)}`, "使用技能");
    case "NotebookEdit":
      return withPart(field(input, "notebook_path"), (p) => `编辑笔记本 ${shortPath(p)}`, "编辑笔记本");
    case "AskUserQuestion":
      return "向你确认";
    case "EnterPlanMode":
      return "进入规划模式";
    case "ExitPlanMode":
      return "退出规划模式";
    case "image_generation":
      return "生成图片";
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
        return target ? `读取 ${shortPath(target)}` : "读取文件";
      }
      case "list":
        return only.path?.trim() ? `列出目录 ${shortPath(only.path)}` : "列出目录";
      case "search":
        if (only.query?.trim()) return `搜索「${clip(only.query.trim())}」`;
        if (only.path?.trim()) return `查找文件 ${shortPath(only.path)}`;
        return "搜索内容";
    }
  }
  if (actions.every((a) => a.type === "read")) {
    const first = actions[0]!;
    const target = first.path.trim() || first.name.trim();
    return target ? `读取 ${shortPath(target)} 等 ${actions.length} 个文件` : `读取 ${actions.length} 个文件`;
  }
  if (actions.every((a) => a.type === "list")) return `列出 ${actions.length} 个目录`;
  if (actions.every((a) => a.type === "search" || a.type === "list")) return `查找了 ${actions.length} 处`;
  return null;
}

const CATEGORY_ICONS: Record<ToolCategory, ToolIconKind> = {
  read: "rules",
  list: "folder",
  search: "search",
  web: "globe",
  image: "rules",
  skill: "tool",
  agent: "delegate",
  tool: "tool",
};

/** Strips a shell invocation wrapper (`/bin/zsh -lc "..."`, `bash -lc '...'`, `sh -c ...`) when present. */
export function unwrapShellCommand(command: string): string {
  const trimmed = command.trim();
  const wrapped =
    /^(?:(?:\/usr\/bin\/env\s+)?(?:\/(?:usr\/)?bin\/)?(?:ba|z|da)?sh)\s+-[a-zA-Z]*c\s+(['"])([\s\S]*)\1$/.exec(trimmed);
  if (!wrapped) return trimmed;
  const quote = wrapped[1]!;
  const body = wrapped[2]!;
  if (quote === "'") return body.replaceAll("'\\''", "'").trim();
  // Double-quoted shell wrapper: unescape \" \\ \$ \`
  return body.replace(/\\(["\\$`])/g, "$1").trim();
}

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
      return commandActionsLabel(tool.actions) ?? (displayCommand(tool) || "运行命令");
    }
    case "file_change": {
      const [only] = tool.changes;
      if (tool.changes.length === 1 && only) {
        return only.path.trim() === ""
          ? `${CHANGE_LABELS[only.change]}文件`
          : `${CHANGE_LABELS[only.change]} ${shortPath(only.path)}`;
      }
      return `改动 ${tool.changes.length} 个文件`;
    }
    case "web_search": {
      const query = tool.query.replace(/\s+/g, " ").trim();
      return query === "" ? "搜索网页" : `搜索 ${clip(query)}`;
    }
    case "mcp": {
      if (isSuco(tool)) return sucoTool(tool)?.label(tool.input, options) ?? `Suco：${humanizeName(tool.tool)}`;
      const server = tool.server.trim();
      return server === "" ? humanizeName(tool.tool) : `${server}：${humanizeName(tool.tool)}`;
    }
    case "other": {
      const title = tool.title?.replace(/\s+/g, " ").trim();
      if (title) return title;
      return otherLabel(tool.name, tool.input);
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
        if (actions.every((a) => a.type === "search" || a.type === "list")) return "search";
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
      if (AGENTS.has(tool.name) || tool.name.startsWith("collab_")) return "delegate";
      if (tool.name === "TodoWrite") return "list";
      if (tool.name === "NotebookEdit") return "diff";
      if (tool.name === "AskUserQuestion") return "chat";
      return "tool";
  }
}
