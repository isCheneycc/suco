// The ⌘K palette: what it lists for a query, in which groups and order,
// and the search of every conversation's messages it asks the Host for (only the latest query's answer counts).
// Pure (no NSH imports) so node:test covers it; the palette passes the state in and runs the actions.
import type { MessageSearchHit, Project, Workspace, ProviderId, Task, Thread } from "@suco/protocol/client";
import { fuzzyScore } from "@suco/shared";
import type { FavoriteModel } from "./favoriteModels.ts";
import { currentLocale, tr } from "./i18n.ts";
import { searchModels } from "./modelSearch.ts";
import { fallbackProviderName } from "./providerMeta.ts";
import { type Bindings, DEFAULT_BINDINGS } from "./shortcuts.ts";
import { isDelegated, isSide, type SidebarMode } from "./sidebarModel.ts";

export const PALETTE_GROUPS = {
  get delegations() {
    return tr("search.groupDelegations");
  },
  get threads() {
    return tr("search.groupThreads");
  },
  get projects() {
    return tr("search.groupProjects");
  },
  get messages() {
    return tr("search.groupMessages");
  },
  get models() {
    return tr("search.groupModels");
  },
  get actions() {
    return tr("search.groupActions");
  },
  get settings() {
    return tr("search.groupSettings");
  },
};
export type PaletteGroup = keyof typeof PALETTE_GROUPS;

export type SettingsSectionId =
  | "general"
  | "appearance"
  | "conversation"
  | "providers"
  | "models"
  | "shortcuts"
  | "permissions"
  | "notifications"
  | "data"
  | "about";
export const SETTINGS_SECTION_LABELS: Record<SettingsSectionId, string> = {
  get general() {
    return tr("settings.sections.general");
  },
  get appearance() {
    return tr("settings.sections.appearance");
  },
  get conversation() {
    return tr("settings.sections.conversation");
  },
  get providers() {
    return tr("settings.sections.providers");
  },
  get models() {
    return tr("settings.sections.models");
  },
  get shortcuts() {
    return tr("settings.sections.shortcuts");
  },
  get permissions() {
    return tr("settings.sections.permissions");
  },
  get notifications() {
    return tr("settings.sections.notifications");
  },
  get data() {
    return tr("search.settingsDataLabel");
  },
  get about() {
    return tr("settings.sections.about");
  },
};
/** English and other words the settings entries also match. */
const SETTINGS_KEYWORDS: Record<SettingsSectionId, string[]> = {
  general: ["settings", "general", "language", "语言", "通用", "设置"],
  appearance: ["settings", "appearance", "theme", "font", "accent", "color", "外观", "主题", "字号", "强调色", "设置"],
  conversation: ["settings", "conversation", "send", "title", "对话", "标题", "设置"],
  providers: [
    "settings",
    "provider",
    "providers",
    "cli",
    "codex",
    "antigravity",
    "agy",
    "grok",
    "grok build",
    "update",
    "提供方",
    "更新",
    "设置",
  ],
  models: [
    "settings",
    "model",
    "models",
    "effort",
    "reasoning",
    "picker",
    "hide",
    "show",
    "模型",
    "推理强度",
    "模型选择器",
    "显示",
    "隐藏",
    "设置",
  ],
  shortcuts: ["settings", "shortcuts", "keyboard", "keys", "hotkey", "快捷键", "按键", "设置"],
  permissions: ["settings", "permissions", "approval", "权限", "审批", "设置"],
  notifications: ["settings", "notifications", "notify", "sound", "通知", "提醒", "提示音", "设置"],
  data: ["settings", "data", "privacy", "export", "数据", "导出", "清除", "设置"],
  about: ["settings", "about", "version", "update", "关于", "版本", "更新", "设置"],
};

export type PaletteCommand =
  | "newChat"
  | "addProject"
  | "archived"
  | "quota"
  | "toggleSidebar"
  | "toggleRight"
  | "tabOverview"
  | "tabDelegations"
  | "tabChanges"
  | "browseFiles"
  | "closeOthers"
  | "closeAll"
  | "fork"
  | "openSide"
  | "newGroup"
  | "sidebarGrouped"
  | "sidebarByProject"
  | "appearanceSystem"
  | "appearanceLight"
  | "appearanceDark"
  | "releaseNotes";

export type PaletteAction =
  | { kind: "openThread"; threadId: string }
  /** A delegation's child conversation, in the side panel over its conversation. */
  | { kind: "openTask"; taskId: string }
  | { kind: "locateTask"; taskId: string }
  /** Lists the sidebar by project and shows this one's conversations (finding one by its project). */
  | { kind: "revealProject"; projectId: string }
  | { kind: "openMessage"; threadId: string; itemId: string; ordinal: number }
  /** `key`: the model's entry in the composer's `@` list (`modelEntries`). */
  | { kind: "mentionModel"; key: string }
  | { kind: "command"; command: PaletteCommand }
  | { kind: "settings"; section: SettingsSectionId }
  | { kind: "retrySearch" }
  /** A line that says how the message search stands: nothing to do. */
  | { kind: "none" };

/** What a row shows besides its label. */
export interface PaletteRow {
  /** An icon by name (`components/Icon.tsx`), or the provider's mark. */
  icon?: string;
  provider?: ProviderId;
  /** Before the title, in figures: a delegation's `#N`. */
  number?: number;
  title: string;
  /** After the title, quieter: a project, a model, the conversation a message is in. */
  detail?: string;
  /** A tag at the end (`已归档`, why a delegation opens its parent instead). */
  tag?: string;
  /** Where the query is in the title (a message's snippet). */
  match?: { start: number; length: number } | null;
  /** A line about the search (loading, nothing, failed): not a result. */
  status?: "loading" | "empty" | "failed" | "forbidden" | "more";
}

export interface PaletteEntry {
  id: string;
  group: PaletteGroup;
  /** What screen readers say, and what `Command` matches (it does not filter here: `filterable={false}`). */
  label: string;
  shortcut?: string;
  disabled?: boolean;
  checked?: boolean;
  row: PaletteRow;
  action: PaletteAction;
}

/** The search of every conversation's messages, for the latest query. */
export type MessageSearch =
  | { phase: "idle" }
  | { phase: "loading"; query: string }
  | { phase: "ready"; query: string; hits: readonly MessageSearchHit[]; hasMore: boolean }
  /** `error`: the Host's or the connection's message, as it came. */
  | { phase: "failed"; query: string; error: string }
  | { phase: "forbidden"; query: string; error: string };

export interface ModelChoice {
  key: string;
  provider: ProviderId;
  /** Provider's user-facing display name ("Grok Build", "Codex"). Derived from `full` when omitted. */
  providerName?: string;
  /** The model's name as the catalog lists it ("GPT-6 Luna"). */
  label: string;
  /** With its provider's ("Codex GPT-6 Luna"). */
  full: string;
  /** Its id, which the query matches too. */
  id: string;
}

export interface PaletteInput {
  query: string;
  view: { kind: "home" } | { kind: "thread"; thread: Thread } | { kind: "archived" };
  threads: readonly Thread[];
  projects: ReadonlyMap<string, Project>;
  workspaces: ReadonlyMap<string, Workspace>;
  /** Tasks of the open conversation's tree (its root and everything below it), with the model label each shows. */
  tasks: readonly { task: Task; model: string; childExists: boolean }[];
  /** The models the open composer can name, `null` where none can be (no composer, the nesting limit). */
  models: readonly ModelChoice[] | null;
  /** User-starred models prioritized at equal relevance in the models group. */
  favorites?: readonly FavoriteModel[];
  messages: MessageSearch;
  appearance: "system" | "light" | "dark";
  /** The right panel exists here (a conversation is open). */
  rightPanel: boolean;
  rightShown?: boolean;
  tabCount?: number;
  /** "分叉会话" (`/fork`) is offered for the open conversation. */
  fork?: boolean;
  /** "打开旁聊" (`/side`) is offered for the open conversation. */
  side?: boolean;
  /** The shortcuts' keys as the user set them (settings › shortcuts); the defaults when not given. */
  shortcuts?: Bindings;
  /** How the sidebar lists conversations now; `grouped` when not given. */
  sidebarMode?: SidebarMode;
  /** Empty projects currently hidden from the sidebar (still listed with a tag; choosing one restores it). */
  hiddenProjects?: ReadonlySet<string>;
}

/** Conversations an empty query lists: the latest active ones. */
export const RECENT_THREADS = 6;
const THREAD_LIMIT = 8;
const DELEGATION_LIMIT = 100;
const MODEL_LIMIT = 12;
const PROJECT_LIMIT = 6;
const untitled = () => tr("session.untitled");
const commaSep = () => (currentLocale() === "en" ? ", " : "，");

/** `#12`, `12` or a lone `#`: a delegation's number (`null` for `#`), else `undefined`. */
export function delegationNumber(query: string): number | null | undefined {
  const m = /^#?(\d{1,9})$/.exec(query) ?? (query === "#" ? ["#", ""] : null);
  if (!m) return undefined;
  return m[1] === "" ? null : Number(m[1]);
}

/**
 * The query the message search runs for `query`, `null` for none: an empty one, or one that names a delegation by
 * its number (`#12`), which the palette answers itself.
 */
export function messageQueryOf(query: string): string | null {
  const q = query.trim();
  if (q === "" || /^#\d*$/.test(q)) return null;
  return q;
}

const lower = (s: string) => s.toLowerCase();

/** How well a fixed entry matches: 3 its label is the query, 2 starts with it, 1 holds it, 0 a keyword does. */
function wordMatch(label: string, keywords: readonly string[], query: string): number | null {
  const l = lower(label);
  const q = lower(query);
  if (l === q) return 3;
  if (l.startsWith(q)) return 2;
  if (l.includes(q)) return 1;
  return keywords.some((k) => lower(k).includes(q)) ? 0 : null;
}

function delegationEntries(input: PaletteInput, query: string): PaletteEntry[] {
  if (input.view.kind !== "thread" || input.tasks.length === 0 || query === "") return [];
  const wanted = delegationNumber(query);
  let picked: (typeof input.tasks)[number][];
  if (wanted !== undefined) {
    const digits = wanted === null ? "" : String(wanted);
    picked = input.tasks
      .filter((t) => String(t.task.number).startsWith(digits) && t.task.number > 0)
      .toSorted((a, b) =>
        a.task.number === wanted ? -1 : b.task.number === wanted ? 1 : a.task.number - b.task.number,
      );
  } else {
    picked = input.tasks
      .map((t) => ({ t, score: fuzzyScore(`#${t.task.number} ${t.task.title} ${t.model}`, query) }))
      .filter((s) => s.score !== null)
      .toSorted((a, b) => b.score! - a.score! || b.t.task.number - a.t.task.number)
      .map((s) => s.t);
  }
  const out: PaletteEntry[] = [];
  for (const { task, model, childExists } of picked.slice(0, DELEGATION_LIMIT)) {
    const exact = wanted === task.number;
    out.push({
      id: `task:${task.id}`,
      group: "delegations",
      label: `#${task.number} ${task.title}`,
      row: {
        provider: task.target.provider,
        number: task.number,
        title: task.title,
        detail: model,
        // Without its child conversation (not made yet, or deleted) it opens where it was delegated.
        ...(childExists ? {} : { tag: tr("search.locateInMain") }),
      },
      action: childExists ? { kind: "openTask", taskId: task.id } : { kind: "locateTask", taskId: task.id },
    });
    if (exact && childExists) {
      const locateTitle = tr("search.locateTaskInMain", { number: task.number });
      out.push({
        id: `locate:${task.id}`,
        group: "delegations",
        label: locateTitle,
        row: { icon: "back", title: locateTitle },
        action: { kind: "locateTask", taskId: task.id },
      });
    }
  }
  return out;
}

/** The conversations the palette finds: the user's, and delegations they brought into the sidebar or pinned. */
const listed = (t: Thread) => !isSide(t) && (!isDelegated(t) || t.promotedAt !== null || t.pinnedAt !== null);

function threadEntries(input: PaletteInput, query: string): PaletteEntry[] {
  const projectName = (t: Thread) => (t.projectId ? (input.projects.get(t.projectId)?.name ?? "") : "");
  const candidates = input.threads.filter(listed);
  let picked: Thread[];
  if (query === "") {
    picked = candidates
      .filter((t) => t.archivedAt === null)
      .toSorted((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, RECENT_THREADS);
  } else {
    picked = candidates
      .map((t) => ({ t, score: fuzzyScore(`${t.title || untitled()} ${projectName(t)}`, query) }))
      .filter((s) => s.score !== null)
      // Active ones first, then by how well they match, then the latest.
      .toSorted(
        (a, b) =>
          Number(a.t.archivedAt !== null) - Number(b.t.archivedAt !== null) ||
          b.score! - a.score! ||
          b.t.updatedAt - a.t.updatedAt,
      )
      .slice(0, THREAD_LIMIT)
      .map((s) => s.t);
  }
  const archivedLabel = tr("sidebar.archived");
  const sep = commaSep();
  return picked.map((t) => {
    const project = projectName(t);
    const archived = t.archivedAt !== null;
    const title = t.title || untitled();
    return {
      id: `thread:${t.id}`,
      group: "threads",
      label: [title, project, archived ? archivedLabel : ""].filter(Boolean).join(sep),
      row: {
        icon: "chat",
        title,
        ...(project ? { detail: project } : {}),
        ...(archived ? { tag: archivedLabel } : {}),
      },
      action: { kind: "openThread", threadId: t.id },
    };
  });
}

/** Projects whose name or folder matches a query: choosing one lists the sidebar by project and shows it there. */
function projectEntries(input: PaletteInput, query: string): PaletteEntry[] {
  if (query === "") return [];
  const sep = commaSep();
  const hiddenLabel = tr("sidebar.hidden");
  return [...input.projects.values()]
    .map((p) => {
      const path = input.workspaces.get(p.defaultWorkspaceId)?.path ?? "";
      return { p, path, score: fuzzyScore(`${p.name} ${path}`, query) };
    })
    .filter((s) => s.score !== null)
    .toSorted((a, b) => b.score! - a.score! || a.p.createdAt - b.p.createdAt)
    .slice(0, PROJECT_LIMIT)
    .map(({ p, path }) => {
      const hidden = input.hiddenProjects?.has(p.id) ?? false;
      return {
        id: `project:${p.id}`,
        group: "projects" as const,
        label: [p.name, path, hidden ? hiddenLabel : ""].filter(Boolean).join(sep),
        row: { icon: "folder", title: p.name, detail: path, ...(hidden ? { tag: hiddenLabel } : {}) },
        action: { kind: "revealProject" as const, projectId: p.id },
      };
    });
}

function messageEntries(input: PaletteInput, query: string): PaletteEntry[] {
  const search = input.messages;
  if (messageQueryOf(query) === null || search.phase === "idle") return [];
  const status = (row: PaletteRow, action: PaletteAction = { kind: "none" }): PaletteEntry => ({
    // Each state its own id: a row is drawn once per id.
    id: `messages:${row.status}:${search.phase === "ready" ? "" : search.query}`,
    group: "messages",
    label: row.title,
    disabled: action.kind === "none",
    row,
    action,
  });
  switch (search.phase) {
    case "loading":
      return [status({ icon: "search", title: tr("search.searchingMessages"), status: "loading" })];
    case "failed":
      return [
        status(
          {
            icon: "warning",
            title: tr("search.searchMessagesFailed", { error: search.error }),
            tag: tr("common.retry"),
            status: "failed",
          },
          { kind: "retrySearch" },
        ),
      ];
    case "forbidden":
      return [status({ icon: "lock", title: tr("search.searchMessagesForbidden"), status: "forbidden" })];
    case "ready": {
      const threads = new Map(input.threads.map((t) => [t.id, t]));
      const hits = search.hits.filter((h) => threads.has(h.threadId));
      if (hits.length === 0)
        return [status({ icon: "search", title: tr("search.noMatchingMessages"), status: "empty" })];
      const archivedLabel = tr("sidebar.archived");
      const sep = commaSep();
      const rows = hits.map((h): PaletteEntry => {
        const thread = threads.get(h.threadId)!;
        const title = thread.title || untitled();
        const archived = thread.archivedAt !== null;
        return {
          id: `message:${h.itemId}`,
          group: "messages",
          label: `${h.snippet}${sep}${title}`,
          row: {
            icon: "chat",
            title: h.snippet,
            match: h.match,
            detail: title,
            ...(archived ? { tag: archivedLabel } : {}),
          },
          action: { kind: "openMessage", threadId: h.threadId, itemId: h.itemId, ordinal: h.ordinal },
        };
      });
      if (search.hasMore) rows.push(status({ icon: "info", title: tr("search.moreMessagesHint"), status: "more" }));
      return rows;
    }
  }
}

function choiceProviderName(choice: ModelChoice): string {
  if (choice.providerName !== undefined) return choice.providerName;
  const suffix = ` ${choice.label}`;
  if (choice.full.endsWith(suffix)) return choice.full.slice(0, -suffix.length);
  return fallbackProviderName(choice.provider);
}

function modelEntriesFor(input: PaletteInput, query: string): PaletteEntry[] {
  if (!input.models || query === "") return [];
  const { items } = searchModels(
    input.models.map((m) => ({
      item: m,
      provider: m.provider,
      providerName: choiceProviderName(m),
      label: m.label,
      id: m.id,
      key: m.key,
    })),
    query,
    { favorites: input.favorites, limit: MODEL_LIMIT, matchId: true },
  );
  return items.map((m) => ({
    id: `model:${m.key}`,
    group: "models" as const,
    label: `@${m.full}`,
    row: { provider: m.provider, title: `@${m.label}` },
    action: { kind: "mentionModel" as const, key: m.key },
  }));
}

interface Fixed {
  id: string;
  label: string;
  keywords: string[];
  icon: string;
  shortcut?: string;
  checked?: boolean;
  action: PaletteAction;
}

const command = (name: PaletteCommand): PaletteAction => ({ kind: "command", command: name });

function actionList(input: PaletteInput): Fixed[] {
  const keys = input.shortcuts ?? DEFAULT_BINDINGS;
  /** The entry's key, none when the user cleared it. */
  const shortcut = (id: "newChat" | "quota" | "sidebar" | "rightPanel") => (keys[id] ? { shortcut: keys[id] } : {});
  const list: Fixed[] = [
    {
      id: "newChat",
      label: tr("search.actionNewSession"),
      keywords: ["new", "session", "chat", "新对话", "新建会话"],
      icon: "plus",
      ...shortcut("newChat"),
      action: command("newChat"),
    },
  ];
  if (input.side) {
    list.push({
      id: "openSide",
      label: tr("search.actionOpenSide"),
      keywords: ["/side", "/btw", "side", "side chat", "btw", "旁聊"],
      icon: "chat",
      action: command("openSide"),
    });
  }
  if (input.fork) {
    list.push({
      id: "fork",
      label: tr("search.actionFork"),
      keywords: ["/fork", "fork", "fork session", "branch", "分叉"],
      icon: "branch",
      action: command("fork"),
    });
  }
  const mode = input.sidebarMode ?? "grouped";
  const sidebarView = ["sidebar", "view", "侧栏", "侧边栏", "视图"];
  list.push(
    {
      id: "addProject",
      label: tr("search.actionAddProject"),
      keywords: ["project", "folder", "add", "添加项目", "新建项目", "项目"],
      icon: "folder",
      action: command("addProject"),
    },
    {
      id: "newGroup",
      label: tr("search.actionNewGroup"),
      keywords: ["group", "folder", "分组", "文件夹"],
      icon: "list",
      action: command("newGroup"),
    },
    {
      id: "sidebarGrouped",
      label: tr("search.actionSidebarGrouped"),
      keywords: [...sidebarView, "group", "folder", "分组"],
      icon: "list",
      checked: mode === "grouped",
      action: command("sidebarGrouped"),
    },
    {
      id: "sidebarByProject",
      label: tr("search.actionSidebarByProject"),
      keywords: [...sidebarView, "project", "repo", "项目", "仓库"],
      icon: "folder",
      checked: mode === "byProject",
      action: command("sidebarByProject"),
    },
    {
      id: "archived",
      label: tr("search.actionArchived"),
      keywords: ["archive", "archived", "archived sessions", "归档", "已归档"],
      icon: "archive",
      action: command("archived"),
    },
    {
      id: "quota",
      label: tr("search.actionQuota"),
      keywords: ["quota", "usage", "额度", "用量"],
      icon: "gauge",
      ...shortcut("quota"),
      action: command("quota"),
    },
    {
      id: "toggleSidebar",
      label: tr("search.actionToggleSidebar"),
      keywords: ["sidebar", "侧栏", "侧边栏"],
      icon: "sidebar",
      ...shortcut("sidebar"),
      action: command("toggleSidebar"),
    },
  );
  if (input.rightPanel) {
    list.push(
      {
        id: "toggleRight",
        label: input.rightShown ? tr("search.actionCollapseRight") : tr("search.actionExpandRight"),
        keywords: ["panel", "right", "workbench", "侧栏", "右侧栏", "工作台"],
        icon: "rightPanel",
        ...shortcut("rightPanel"),
        action: command("toggleRight"),
      },
      {
        id: "tabOverview",
        label: tr("search.actionTabOverview"),
        keywords: ["overview", "概览"],
        icon: "info",
        action: command("tabOverview"),
      },
      {
        id: "tabDelegations",
        label: tr("search.actionTabDelegations"),
        keywords: ["delegations", "委派"],
        icon: "delegate",
        action: command("tabDelegations"),
      },
      {
        id: "browseFiles",
        label: tr("search.actionBrowseFiles"),
        keywords: ["files", "folder", "文件", "文件夹", "目录"],
        icon: "folder",
        action: command("browseFiles"),
      },
      {
        id: "tabChanges",
        label: tr("search.actionTabChanges"),
        keywords: ["changes", "diff", "git", "改动", "变更"],
        icon: "diff",
        action: command("tabChanges"),
      },
    );
    if ((input.tabCount ?? 0) > 1)
      list.push({
        id: "closeOthers",
        label: tr("search.actionCloseOthers"),
        keywords: ["close others", "tabs", "关闭其他标签"],
        icon: "closeOthers",
        action: command("closeOthers"),
      });
    if ((input.tabCount ?? 0) > 0)
      list.push({
        id: "closeAll",
        label: tr("search.actionCloseAll"),
        keywords: ["close all", "tabs", "关闭全部标签"],
        icon: "close",
        action: command("closeAll"),
      });
  }
  const theme = ["appearance", "theme", "外观", "主题"];
  list.push(
    {
      id: "appearanceSystem",
      label: tr("search.actionAppearanceSystem"),
      keywords: [...theme, "system", "auto"],
      icon: "laptop",
      checked: input.appearance === "system",
      action: command("appearanceSystem"),
    },
    {
      id: "appearanceLight",
      label: tr("search.actionAppearanceLight"),
      keywords: [...theme, "light", "浅色"],
      icon: "sun",
      checked: input.appearance === "light",
      action: command("appearanceLight"),
    },
    {
      id: "appearanceDark",
      label: tr("search.actionAppearanceDark"),
      keywords: [...theme, "dark", "深色"],
      icon: "moon",
      checked: input.appearance === "dark",
      action: command("appearanceDark"),
    },
    {
      id: "releaseNotes",
      label: tr("search.actionReleaseNotes"),
      keywords: [
        "changelog",
        "release notes",
        "release",
        "notes",
        "whats new",
        "updates",
        "更新日志",
        "更新内容",
        "版本说明",
      ],
      icon: "fileText",
      action: command("releaseNotes"),
    },
  );
  return list;
}

const SETTINGS_ICONS: Record<SettingsSectionId, string> = {
  general: "gear",
  appearance: "palette",
  conversation: "chat",
  providers: "terminal",
  models: "list",
  shortcuts: "keyboard",
  permissions: "lock",
  notifications: "bell",
  data: "shield",
  about: "info",
};

function settingsList(): Fixed[] {
  return (Object.keys(SETTINGS_SECTION_LABELS) as SettingsSectionId[]).map((section) => ({
    id: section,
    label: SETTINGS_SECTION_LABELS[section],
    keywords: SETTINGS_KEYWORDS[section],
    icon: SETTINGS_ICONS[section],
    action: { kind: "settings", section },
  }));
}

/** Fixed entries matching `query` (all for an empty one), best first, and how well the best one matched. */
function fixedEntries(
  group: PaletteGroup,
  list: readonly Fixed[],
  query: string,
): { entries: PaletteEntry[]; best: number } {
  const scored = list
    .map((f, index) => ({ f, index, score: query === "" ? 0 : wordMatch(f.label, f.keywords, query) }))
    .filter((s) => s.score !== null)
    .toSorted((a, b) => b.score! - a.score! || a.index - b.index);
  return {
    best: scored[0]?.score ?? -1,
    entries: scored.map(({ f }) => ({
      id: `${group}:${f.id}`,
      group,
      label: f.label,
      ...(f.shortcut ? { shortcut: f.shortcut } : {}),
      ...(f.checked !== undefined ? { checked: f.checked } : {}),
      row: { icon: f.icon, title: f.label },
      action: f.action,
    })),
  };
}

/**
 * What the palette lists for `input.query`, in order. An empty query: the latest conversations, then the actions
 * and the settings. Typing: the open conversation's delegations (by `#N`, title or model), the actions and the
 * settings (the group whose best entry matches better first), the models to hand the message to, the projects, the
 * conversations, then the messages the Host found.
 */
export function paletteEntries(input: PaletteInput): PaletteEntry[] {
  const query = input.query.trim();
  const actions = fixedEntries("actions", actionList(input), query);
  const settings = fixedEntries("settings", settingsList(), query);
  if (query === "") return [...threadEntries(input, ""), ...actions.entries, ...settings.entries];
  const fixed = settings.best > actions.best ? [settings, actions] : [actions, settings];
  const found = [
    ...delegationEntries(input, query),
    ...fixed.flatMap((f) => f.entries),
    ...modelEntriesFor(input, query),
    ...projectEntries(input, query),
    ...threadEntries(input, query),
  ];
  const messages = messageEntries(input, query);
  // Nothing anywhere: the palette's own empty state says so, not a lone "no messages" line.
  if (found.length === 0 && messages.length === 1 && messages[0]!.row.status === "empty") return [];
  return [...found, ...messages];
}

/** How a failed search reads: kept apart when this connection may not search at all. */
export interface SearchFailure {
  forbidden: boolean;
  message: string;
}

export interface MessageSearcherOptions {
  request: (query: string) => Promise<{ hits: MessageSearchHit[]; hasMore: boolean }>;
  classify: (error: unknown) => SearchFailure;
  onChange: (state: MessageSearch) => void;
  /** How long typing pauses before the Host is asked. */
  delayMs: number;
  setTimer?: (run: () => void, ms: number) => unknown;
  clearTimer?: (timer: unknown) => void;
}

/**
 * Searches messages for the query typed last: a new query (or closing the palette) makes every answer still on its
 * way stale, and a stale answer is dropped. The state says "loading" from the first key, through the pause.
 */
export function createMessageSearcher(options: MessageSearcherOptions) {
  const setTimer = options.setTimer ?? ((run, ms) => setTimeout(run, ms));
  const clearTimer = options.clearTimer ?? ((timer) => clearTimeout(timer as ReturnType<typeof setTimeout>));
  let generation = 0;
  let timer: unknown = null;
  let current: string | null = null;
  const stop = () => {
    if (timer !== null) clearTimer(timer);
    timer = null;
  };
  const run = (query: string, mine: number) => {
    timer = null;
    options.request(query).then(
      (result) => {
        if (mine === generation)
          options.onChange({ phase: "ready", query, hits: result.hits, hasMore: result.hasMore });
      },
      (error: unknown) => {
        if (mine !== generation) return;
        const failure = options.classify(error);
        options.onChange({ phase: failure.forbidden ? "forbidden" : "failed", query, error: failure.message });
      },
    );
  };
  const start = (query: string, delayMs: number) => {
    stop();
    const mine = ++generation;
    current = query;
    options.onChange({ phase: "loading", query });
    if (delayMs <= 0) run(query, mine);
    else timer = setTimer(() => run(query, mine), delayMs);
  };
  return {
    /** The palette's query changed: search for it after the pause (nothing for an empty one or a `#N`). */
    update(query: string) {
      const q = messageQueryOf(query);
      if (q === current) return;
      if (q === null) {
        stop();
        generation++;
        current = null;
        options.onChange({ phase: "idle" });
        return;
      }
      start(q, options.delayMs);
    },
    /** Asks again at once, for the same query (after a failure). */
    retry() {
      if (current !== null) start(current, 0);
    },
    /** The palette closed: nothing on its way counts any more. */
    reset() {
      stop();
      generation++;
      current = null;
      options.onChange({ phase: "idle" });
    },
  };
}
