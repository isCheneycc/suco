// What the composer's menus offer and what a message says. Pure (no NSH imports) so node:test covers
// it: the editor keeps picked entries as inline tags, and a message is its text with each tag written out the way
// the provider understands it.
import {
  cutText,
  type Effort,
  type MentionMode,
  type MessageSkillMention,
  type ModelInfo,
  modelMention,
  MODEL_MENTION_PATTERN,
  modelMentionsIn,
  type ModelSelection,
  type NativeCommand,
  PICKED_MODEL_PATTERN,
  type ProviderId,
  SKILL_DESCRIPTION_MAX_LENGTH,
  validateMessageSkillMentions,
} from "@suco/protocol/client";
import { compareNameMatches, matchName, NAME_MATCH_RANK, type NameMatch, scanMarkdownFences } from "@suco/shared";
import type { FavoriteModel } from "./favoriteModels.ts";
import { NO_GAP_LEFT_CHARS } from "./fileLinks.ts";
import { tr } from "./i18n.ts";
import { sessionSpans, withoutProvider } from "./mentions.ts";
import { type SearchableModel, searchModels } from "./modelSearch.ts";

/**
 * An inline tag in the composer: a provider command, a skill, a file, a model named for delegation (`@model`), or
 * another conversation linked by pasting its copied session ID.
 */
export interface ComposerTag {
  kind: "command" | "skill" | "file" | "model" | "thread";
  /** What the message says for it (`/review`, `$deploy`, `@src/host.ts`). */
  text: string;
  /** What the tag shows. For `skill`: canonical name without `$`/`/` prefix or path. */
  label: string;
  /** Shown over the tag: a file's full path, a command/skill's description (a tag can be looked at). */
  detail: string;
  /** `thread` tags: the conversation named. */
  threadId?: string;
  /**
   * `model` tags made again from a message's text or a paste, not picked in this composer: their lock still tells the
   * agent how to involve the model, but never sends the message straight to it until the user sets
   * the lock again.
   */
  restored?: boolean;
  /** `skill` tags: canonical skill name (without `$` prefix). */
  skillName?: string;
  /** `skill` tags: provider-reported source (`"repo"`, `"project"`, `"user"`, `"plugin:..."`, etc.). */
  skillSource?: string | null;
  /** `skill` tags: Host-computed opaque three-tier identity (`file:` / `native:` / `session:`). */
  skillIdentity?: string | null;
}

/** What one of Suco's own commands does; picked from the menu, it acts at once and sends nothing. */
export type SucoAction =
  | { type: "model"; model: string }
  | { type: "speed"; speed: string | null }
  /** `/compact`: the provider summarizes the conversation so far. */
  | { type: "compact" }
  /** `/clear`: the next message starts a new provider conversation. */
  | { type: "clear" }
  /** `/fork`: a new conversation with this one's record so far; the dialog asks where it goes. */
  | { type: "fork" }
  | { type: "worktree" }
  /** `/side` (`/btw`): this conversation's read-only side chat, in the side panel. */
  | { type: "side" }
  /** `/goal`: puts `/goal ` in the composer for the condition; the message sets the goal. */
  | { type: "goal" }
  /** `/goal clear`: ends the conversation's goal. */
  | { type: "endGoal" };

export type MenuEntry =
  | {
      kind: "suco";
      key: string;
      label: string;
      detail: string;
      action: SucoAction;
      /** Works as the whole message only (`/goal`): offered at its start. */
      atStart?: boolean;
    }
  | {
      kind: "tag";
      key: string;
      label: string;
      detail: string;
      tag: ComposerTag;
      provider?: ProviderId;
      /** The group title, when not the tag kind's own. */
      group?: string;
      /** What typing matches besides the label: a model's provider, which its row shows as a logo only. */
      search?: string;
    };

/** The group title a menu entry shows under. */
export function entryGroup(entry: MenuEntry): string {
  if (entry.kind === "suco") {
    return entry.action.type === "model" ? tr("composerMenu.group.models") : tr("composerMenu.group.suco");
  }
  if (entry.group) return entry.group;
  switch (entry.tag.kind) {
    case "command":
      return tr("composerMenu.group.native");
    case "skill":
      return tr("composerMenu.group.skills");
    case "model":
      return tr("composerMenu.group.model");
    case "file":
      return tr("composerMenu.group.file");
    case "thread":
      return tr("composerMenu.group.thread");
  }
}

export type MenuTrigger = "slash" | "skill" | "at";

export const MENU_LIMIT = 50;

/** Models of each provider the `@` list shows before anything is typed, so files still show below them. */
export const MODELS_UNFILTERED = 3;

/** Characters that may sit right before `@`: whitespace, non-quote opening/sentence punctuation, or CJK text. */
const AT_PREFIX = /^[\s，。、：；！？（([]$/u;
const AT_CJK = /^(?:\p{Script=Han}|\p{Script=Hiragana}|\p{Script=Katakana}|\p{Script=Hangul})$/u;
/** Quotes and closing/sentence punctuation that end or disqualify an `@` query immediately. */
const AT_QUERY_FORBIDDEN = /["'`“”‘’「」『』《》)）\]，。、：；！？]/;

/**
 * Whether typing `@` after `prevChar` (the single Unicode character before `@`, or `""` at line/block start or right
 * after a tag) with `query` should keep the `@` mention menu active. Allows CJK mid-sentence `@` (`让@Sol`) while
 * excluding quoted literals (`"@"`, `“@”`), emails (`user@example.com`), and queries containing quotes or punctuation.
 */
export function shouldTriggerAt(prevChar: string, query: string): boolean {
  if (prevChar !== "" && !AT_PREFIX.test(prevChar) && !AT_CJK.test(prevChar)) return false;
  return !AT_QUERY_FORBIDDEN.test(query);
}

/** Inline context directly around a tag insertion range in a composer textblock. */
export interface TagSurrounding {
  /** Single Unicode character immediately before the insertion start (`""` at block/line start). */
  beforeChar: string;
  /** True when immediately preceded by another inline tag atom. */
  beforeTag?: boolean;
  /** Single Unicode character immediately after the insertion end (`""` at block/line end or before a non-text node). */
  afterChar?: string;
}

const HORIZONTAL_SPACE = /^[\p{Zs}\t]$/u;

/**
 * Whether inserting an inline tag needs an automatic leading and/or trailing space.
 * Leading space is added after plain text (e.g. CJK `和@Gemini`) or another tag, and skipped at line/block starts,
 * after whitespace, or after opening brackets/quotes and fullwidth CJK punctuation (`NO_GAP_LEFT_CHARS`).
 * Trailing space is omitted when horizontal whitespace already sits immediately after the insertion range.
 */
export function tagInsertionSpaces(surrounding: TagSurrounding): { leading: boolean; trailing: boolean } {
  const leading =
    surrounding.beforeTag === true ||
    (surrounding.beforeChar !== "" &&
      !/\s/u.test(surrounding.beforeChar) &&
      !NO_GAP_LEFT_CHARS.has(surrounding.beforeChar));
  const trailing = !HORIZONTAL_SPACE.test(surrounding.afterChar ?? "");
  return { leading, trailing };
}

/**
 * Suco's commands: `/model <name>` for each of the provider's models, `/fast` to choose among the model's
 * available speed tiers, `/goal`, and in a conversation
 * that exists `/compact`, `/clear`, `/fork`, `/side` with `/btw`, and `/goal clear` while it has a goal. A side
 * chat (`side`) has the model's alone.
 */
export function sucoEntries(
  models: readonly ModelInfo[],
  selection: ModelSelection,
  options: {
    inConversation: boolean;
    goal?: boolean;
    side?: boolean;
    /** Whether opening a side chat is supported for the active conversation (defaults to true). */
    sideSupported?: boolean;
    worktree?: "enable" | "cancel";
    /** Full catalog metadata for `selection.model` so `/fast` still works when the active model is hidden from `/model`. */
    currentModel?: ModelInfo;
  } = {
    inConversation: false,
  },
): MenuEntry[] {
  const entries: MenuEntry[] = models.map((m) => ({
    kind: "suco",
    key: `suco:model:${m.id}`,
    label: `/model ${m.label}`,
    detail: m.id === selection.model ? tr("composerMenu.currentModel") : tr("composerMenu.switchModel"),
    action: { type: "model", model: m.id },
  }));
  const info = options.currentModel ?? models.find((m) => m.id === selection.model);
  const current = selection.speed ? info?.speeds.find((t) => t.id === selection.speed) : undefined;
  const tiers = info?.speeds ?? [];
  const multi = tiers.length > 1;
  if (selection.speed !== null) {
    entries.push({
      kind: "suco",
      key: "suco:fast",
      label: multi ? `/fast ${tr("picker.standard")}` : "/fast",
      detail: tr("composerMenu.turnOffSpeed", { label: current?.label ?? selection.speed }),
      action: { type: "speed", speed: null },
    });
  }
  for (const tier of tiers) {
    if (tier.available === false || tier.id === selection.speed) continue;
    entries.push({
      kind: "suco",
      key: multi ? `suco:fast:${tier.id}` : "suco:fast",
      label: multi ? `/fast ${tier.label}` : "/fast",
      detail: tr("composerMenu.turnOnSpeed", { label: tier.label }),
      action: { type: "speed", speed: tier.id },
    });
  }
  if (!options.inConversation && options.worktree)
    entries.unshift({
      key: "suco:worktree",
      kind: "suco",
      label: "/worktree",
      detail: options.worktree === "enable" ? tr("branchPicker.new") : tr("branchPicker.cancel"),
      action: { type: "worktree" },
    });
  if (options.side) return entries;
  entries.push({
    kind: "suco",
    key: "suco:goal",
    label: "/goal",
    detail: tr("composerMenu.goalDetail"),
    action: { type: "goal" },
    atStart: true,
  });
  if (options.inConversation && options.goal) {
    entries.push({
      kind: "suco",
      key: "suco:goal-clear",
      label: "/goal clear",
      detail: tr("composerMenu.endGoalDetail"),
      action: { type: "endGoal" },
      atStart: true,
    });
  }
  if (options.inConversation) {
    entries.push(
      {
        kind: "suco",
        key: "suco:compact",
        label: "/compact",
        detail: tr("composerMenu.compactDetail"),
        action: { type: "compact" },
      },
      {
        kind: "suco",
        key: "suco:clear",
        label: "/clear",
        detail: tr("composerMenu.clearDetail"),
        action: { type: "clear" },
      },
      {
        kind: "suco",
        key: "suco:fork",
        label: "/fork",
        detail: tr("composerMenu.forkDetail"),
        action: { type: "fork" },
      },
      ...(options.sideSupported !== false
        ? [
            {
              kind: "suco" as const,
              key: "suco:side",
              label: "/side",
              detail: tr("composerMenu.sideDetail"),
              action: { type: "side" as const },
            },
            {
              kind: "suco" as const,
              key: "suco:btw",
              label: "/btw",
              detail: tr("composerMenu.sideDetail"),
              action: { type: "side" as const },
            },
          ]
        : []),
    );
  }
  return entries;
}

/** Canonical serialized form of a skill tag in message text (`$name`). */
export function skillText(name: string): string {
  return `$${name}`;
}

function skillEntry(command: NativeCommand): MenuEntry {
  const text = skillText(command.name);
  const baseDetail = command.description || tr("composerMenu.skillFallback");
  return {
    kind: "tag",
    key: `skill:${command.name}:${command.identity ?? command.source ?? ""}`,
    label: command.argumentHint ? `${text} ${command.argumentHint}` : text,
    detail: command.source
      ? tr("composerMenu.skillSource", { detail: baseDetail, source: command.source })
      : baseDetail,
    tag: {
      kind: "skill",
      text,
      label: command.name,
      detail: command.description,
      skillName: command.name,
      skillSource: command.source,
      skillIdentity: command.identity ?? null,
    },
  };
}

/** Only the provider's skills, serialized as canonical `$name` (used when typing `$` on every provider). */
export function skillEntries(commands: readonly NativeCommand[] | null): MenuEntry[] {
  const entries: MenuEntry[] = [];
  for (const command of commands ?? []) {
    if (command.kind === "skill") entries.push(skillEntry(command));
  }
  return entries;
}

/** Provider commands Suco offers as its own (`sucoEntries`), for all providers alike: not listed twice. */
const SUCO_COVERED_COMMANDS = new Set(["goal"]);

/** The provider's own commands. */
function nativeCommandEntries(commands: readonly NativeCommand[] | null): MenuEntry[] {
  return (commands ?? [])
    .filter((c) => c.kind === "command" && !SUCO_COVERED_COMMANDS.has(c.name))
    .map((command) => {
      const text = `/${command.name}`;
      return {
        kind: "tag",
        key: `command:${command.name}`,
        label: command.argumentHint ? `${text} ${command.argumentHint}` : text,
        detail: command.description || tr("composerMenu.commandFallback"),
        tag: { kind: "command", text, label: text, detail: command.description },
      };
    });
}

/**
 * The `/` menu, Suco's unified menu for commands and skills: Suco's commands, then the provider's own
 * commands, then skills (always serialized as canonical `$name`). Provider commands only work at the start
 * of a message, so they are offered only there; skills anywhere. `commands`: `null` while the provider has not
 * reported them yet.
 */
export function slashEntries(
  commands: readonly NativeCommand[] | null,
  options: { atStart: boolean; suco: readonly MenuEntry[] },
): MenuEntry[] {
  const entries: MenuEntry[] = options.suco.filter((e) => options.atStart || !(e.kind === "suco" && e.atStart));
  if (options.atStart) entries.push(...nativeCommandEntries(commands));
  entries.push(...skillEntries(commands));
  return entries;
}

/** A file shows as its name, with its path beside it (the same name may be in several folders). */
export function fileEntries(paths: readonly string[]): MenuEntry[] {
  return paths.map((path) => {
    const name = path.slice(path.lastIndexOf("/") + 1);
    return {
      kind: "tag",
      key: `file:${path}`,
      label: name,
      detail: path,
      tag: { kind: "file", text: `@${path}`, label: name, detail: path },
    };
  });
}

/**
 * `@model`: the ready providers' models, named as the model picker names them. The message still goes to
 * this conversation's model; the mention tells it exactly which model the user means (`modelMention`).
 */
export function modelEntries(
  providers: readonly { provider: ProviderId; name: string; models: readonly ModelInfo[] }[],
): MenuEntry[] {
  return providers.flatMap((p) =>
    p.models.map((m): MenuEntry => {
      // The row and the tag show the provider's logo, so only the model's name; the message keeps both for the agent.
      const full = `${p.name} ${m.label}`;
      return {
        kind: "tag",
        key: `model:${p.provider}:${m.id}`,
        label: m.label,
        detail: "",
        provider: p.provider,
        search: full,
        tag: { kind: "model", text: `@${full}${modelMention(p.provider, m.id)}`, label: m.label, detail: p.name },
      };
    }),
  );
}

/** A model tag's text (`@Label{suco-model:…}`): the mode the user locked it to, `null` for "the agent decides". */
export function mentionModeOf(text: string): MentionMode | null {
  return modelMentionsIn(text)[0]?.mode ?? null;
}

/** A model tag's text locked to `mode` (`null`: back to the agent deciding), its name and model kept. */
export function withMentionMode(text: string, mode: MentionMode | null): string {
  const found = modelMentionsIn(text)[0];
  if (!found) return text;
  return text.replace(new RegExp(MODEL_MENTION_PATTERN.source), () =>
    modelMention(found.provider, found.model, mode, found.effort),
  );
}

export function withMentionEffort(text: string, effort: Effort | null): string {
  const found = modelMentionsIn(text)[0];
  if (!found) return text;
  return text.replace(new RegExp(MODEL_MENTION_PATTERN.source), () =>
    modelMention(found.provider, found.model, found.mode, effort),
  );
}

/** The provider and model a model tag's text names. */
export function mentionedModelOf(text: string): { provider: ProviderId; model: string } | null {
  const found = modelMentionsIn(text)[0];
  return found ? { provider: found.provider, model: found.model } : null;
}

/**
 * `selection` moved to another model (`info`: its catalog entry, when known): effort, speed and cyber are per model,
 * kept only where the new model has them, else its default.
 */
export function carrySelection(
  selection: ModelSelection,
  provider: ProviderId,
  model: string,
  info: ModelInfo | undefined,
): ModelSelection {
  const cyber =
    selection.cyber && (info?.cyberPrograms?.length ?? 0) > 1 && info!.cyberPrograms!.includes(selection.cyber)
      ? selection.cyber
      : null;
  return {
    provider,
    model,
    effort: selection.effort && info?.efforts.includes(selection.effort) ? selection.effort : null,
    speed:
      selection.provider === provider &&
      selection.model === model &&
      selection.speed &&
      info?.speeds.some((x) => x.id === selection.speed && x.available !== false)
        ? selection.speed
        : null,
    ultracode: false,
    ...(cyber !== null ? { cyber } : selection.cyber !== undefined ? { cyber: null } : {}),
  };
}

/** Same provider and model (effort and speed aside): one speaker. */
const sameSpeaker = (a: { provider: ProviderId; model: string }, b: { provider: ProviderId; model: string }) =>
  a.provider === b.provider && a.model === b.model;

/**
 * The texts of a document's model tags (`@model`) the user picked or locked here, in order: not what the text spells,
 * nor tags made again from a message's text (`restored`).
 */
export function modelTagTexts(doc: DocNode): string[] {
  const found: string[] = [];
  const walk = (node: DocNode) => {
    if (
      node.type === TAG_NODE &&
      node.attrs?.kind === "model" &&
      node.attrs.restored !== true &&
      typeof node.attrs.text === "string"
    ) {
      found.push(node.attrs.text);
    }
    for (const child of node.content ?? []) walk(child);
  };
  walk(doc);
  return found;
}

/**
 * What a message goes to for one turn, `null` for the conversation's own model: the model the user
 * set for this turn (`override`, "本轮 → X"), else the one model it names when the user picked it as a tag (`tags`:
 * the document's model tag texts) locked to reply in place, and the text names no other (a marker typed or pasted
 * as text is no pick); carried over from the conversation's model, and only a model the catalog knows (`info`). Effort
 * follows the tag or the target default, independently of the main picker. `conflict`: both are set and differ; the explicit one
 * wins.
 */
export function oneTurnModel(
  own: ModelSelection,
  override: ModelSelection | null,
  text: string,
  tags: readonly string[],
  info: (provider: ProviderId, model: string) => ModelInfo | undefined,
): { model: ModelSelection | null; conflict: boolean } {
  const picked = tags.flatMap((t) => modelMentionsIn(t));
  const sole =
    picked.length === 1 && picked[0]!.mode === "reply" && modelMentionsIn(text).length === 1 ? picked[0]! : null;
  if (override && !sameSpeaker(override, own)) {
    return {
      model: sole && sameSpeaker(sole, override) ? { ...override, effort: sole.effort ?? null } : override,
      conflict: sole !== null && !sameSpeaker(sole, override),
    };
  }
  const entry = sole ? info(sole.provider, sole.model) : undefined;
  if (!sole || !entry) return { model: null, conflict: false };
  const effort = sole.effort ?? null;
  if (sameSpeaker(sole, own)) return { model: { ...own, effort }, conflict: false };
  return {
    model: { ...carrySelection(own, sole.provider, sole.model, entry), effort },
    conflict: false,
  };
}

/** A model picked for this turn alone: none when it is the conversation's own (as the Host takes it). */
export function turnOverrideFor(own: ModelSelection, picked: ModelSelection | null): ModelSelection | null {
  return picked && !sameSpeaker(picked, own) ? picked : null;
}

/** The conversations a document references (conversation tags: the `@` menu no longer offers them), each once. */
export function threadTags(doc: DocNode): string[] {
  const found = new Set<string>();
  const walk = (node: DocNode) => {
    if (node.type === TAG_NODE && node.attrs?.kind === "thread" && typeof node.attrs.threadId === "string") {
      found.add(node.attrs.threadId);
    }
    for (const child of node.content ?? []) walk(child);
  };
  walk(doc);
  return [...found];
}

/**
 * `@` menu models for `query`, returning both the bounded slice and whether more eligible models matched:
 * - Empty `query`: all available favorites first (in favorite order), then non-favorite models topping each provider
 *   up to `perProvider` (counting favorites already shown for that provider), capped at `MENU_LIMIT`.
 * - Non-empty `query`: ranked via the shared `searchModels` kernel (model names strictly ahead of provider names,
 *   favorites breaking ties at equal relevance, partial-provider noise suppressed when strong model matches exist).
 */
export function atModelEntriesResult(
  entries: readonly MenuEntry[],
  favorites: readonly FavoriteModel[],
  query: string,
  perProvider = MODELS_UNFILTERED,
): FilteredMenuEntries {
  const byKey = new Map<string, MenuEntry>();
  for (const entry of entries) {
    if (!byKey.has(entry.key)) byKey.set(entry.key, entry);
  }
  const uniqueEntries = [...byKey.values()];
  if (query === "") {
    const favEntries: MenuEntry[] = [];
    const favKeys = new Set<string>();
    for (const fav of favorites) {
      const key = `model:${fav.provider}:${fav.model}`;
      if (favKeys.has(key)) continue;
      const entry = byKey.get(key);
      if (!entry) continue;
      favKeys.add(key);
      favEntries.push(entry);
    }
    const otherEntries = uniqueEntries.filter((entry) => !favKeys.has(entry.key));
    const shown: Record<string, number> = {};
    const result: MenuEntry[] = [];
    for (const entry of favEntries) {
      const provider = entry.kind === "tag" ? (entry.provider ?? "") : "";
      shown[provider] = (shown[provider] ?? 0) + 1;
      result.push(entry);
    }
    for (const entry of otherEntries) {
      const provider = entry.kind === "tag" ? (entry.provider ?? "") : "";
      if ((shown[provider] ?? 0) >= perProvider) continue;
      shown[provider] = (shown[provider] ?? 0) + 1;
      result.push(entry);
    }
    return { entries: result.slice(0, MENU_LIMIT), truncated: result.length > MENU_LIMIT };
  }
  const searchable: SearchableModel<MenuEntry>[] = [];
  for (const entry of uniqueEntries) {
    if (entry.kind !== "tag" || !entry.provider) continue;
    searchable.push({
      item: entry,
      provider: entry.provider,
      providerName: entry.tag.detail,
      label: entry.label,
      key: entry.key,
    });
  }
  const { items, truncated } = searchModels(searchable, query, {
    favorites,
    limit: MENU_LIMIT,
    partialProviderLimit: perProvider,
  });
  return { entries: items, truncated };
}

/** `@` menu models for `query` (see `atModelEntriesResult` for exact truncation metadata). */
export function atModelEntries(
  entries: readonly MenuEntry[],
  favorites: readonly FavoriteModel[],
  query: string,
  perProvider = MODELS_UNFILTERED,
): MenuEntry[] {
  return atModelEntriesResult(entries, favorites, query, perProvider).entries;
}

export interface FilteredMenuEntries {
  entries: MenuEntry[];
  /** True only when more matching entries existed than `limit` allowed. */
  truncated: boolean;
}

/**
 * Searchable canonical text and optional display trigger sigil for a menu entry.
 * Skills and native commands search their canonical name only (keeping argument hints display-only);
 * Suco commands search the prefix-stripped command string (including model/speed/subcommand terms).
 */
function entrySearchTarget(entry: MenuEntry): { prefix: string; text: string } {
  if (entry.kind === "suco") {
    return { prefix: "/", text: entry.label.startsWith("/") ? entry.label.slice(1) : entry.label };
  }
  if (entry.tag.kind === "skill") {
    return { prefix: "$", text: entry.tag.skillName ?? entry.tag.label };
  }
  if (entry.tag.kind === "command") {
    const raw = entry.tag.text;
    return { prefix: "/", text: raw.startsWith("/") ? raw.slice(1) : raw };
  }
  return { prefix: "", text: entry.search || entry.label };
}

/**
 * Filters and ranks menu entries against `query` using the same five-tier name matcher regardless of what
 * other entry kinds sit in the list, then truncates to `limit` and reports whether any match was omitted.
 * With nothing typed, a list too long to show whole keeps some of every group (60 commands must not hide the skills).
 */
export function filterMenuEntries(
  entries: readonly MenuEntry[],
  query: string,
  limit = MENU_LIMIT,
): FilteredMenuEntries {
  const cap = limit > 0 ? Math.floor(limit) : 0;
  if (query === "") {
    return { entries: someOfEachGroup(entries, cap), truncated: entries.length > cap };
  }
  const matches: { entry: MenuEntry; match: NameMatch; index: number }[] = [];
  entries.forEach((entry, index) => {
    const { prefix, text } = entrySearchTarget(entry);
    const needle = prefix && query.startsWith(prefix) ? query.slice(prefix.length) : query;
    if (needle === "") {
      // Query is the entry's exact display sigil (e.g. `/$`): keep all entries of that kind in original order.
      matches.push({
        entry,
        match: { kind: "prefix", rank: NAME_MATCH_RANK.prefix, subsequenceScore: 0, length: 0 },
        index,
      });
      return;
    }
    const match = matchName(text, needle);
    if (match !== null) matches.push({ entry, match, index });
  });
  matches.sort((a, b) => compareNameMatches(a.match, b.match) || a.index - b.index);
  return {
    entries: groupByFirstAppearance(matches.slice(0, cap).map((m) => m.entry)),
    truncated: matches.length > cap,
  };
}

/**
 * Clusters entries by `entryGroup` in order of each group's first appearance while preserving the relative order
 * inside each group. Keeps the overall best match at index 0 and ensures every group heading renders at most once.
 */
function groupByFirstAppearance(entries: readonly MenuEntry[]): MenuEntry[] {
  const byGroup = new Map<string, MenuEntry[]>();
  for (const entry of entries) {
    const group = entryGroup(entry);
    const bucket = byGroup.get(group);
    if (bucket) bucket.push(entry);
    else byGroup.set(group, [entry]);
  }
  const grouped: MenuEntry[] = [];
  for (const bucket of byGroup.values()) grouped.push(...bucket);
  return grouped;
}

/**
 * Entries matching what was typed after the trigger, best first. Files come filtered from the Host already. With
 * nothing typed, a list too long to show whole keeps some of every group (60 commands must not hide the skills).
 */
export function filterEntries(entries: readonly MenuEntry[], query: string): MenuEntry[] {
  return filterMenuEntries(entries, query).entries;
}

/** At most `limit` of `entries`, in order, places shared out among their groups in turn. */
function someOfEachGroup(entries: readonly MenuEntry[], limit: number): MenuEntry[] {
  if (entries.length <= limit) return [...entries];
  const groups: MenuEntry[][] = [];
  for (const entry of entries) {
    const last = groups.at(-1);
    if (last && entryGroup(last[0]!) === entryGroup(entry)) last.push(entry);
    else groups.push([entry]);
  }
  const taken = groups.map(() => 0);
  // One place to each group in turn, skipping a group once it is all in.
  let left = limit;
  while (left > 0 && taken.some((n, i) => n < groups[i]!.length)) {
    for (let i = 0; i < groups.length && left > 0; i++) {
      if (taken[i]! < groups[i]!.length) {
        taken[i]!++;
        left--;
      }
    }
  }
  return groups.flatMap((group, i) => group.slice(0, taken[i]));
}

/** A node of the editor's document as JSON (the shape of NSH's `RichNodeJSON`). */
export interface DocNode {
  type: string;
  attrs?: Record<string, unknown>;
  content?: DocNode[];
  text?: string;
  marks?: { type: string; attrs?: Record<string, unknown> }[];
}

export const TRIGGER_PREFIXES = [" ", "，", "。", "、", "：", "；", "！", "？", "（", "(", "["];

/** Pasted local commands keep the user's inline tags and punctuation. Ignore blank trailing paragraphs. */
export function consumeWorktreeCommand(doc: DocNode): DocNode | null {
  const blocks = doc.content ?? [];
  const meaningful = (n: DocNode) => n.type !== "hardBreak" && (n.type !== "text" || !!n.text?.trim());
  let i = blocks.length - 1;
  while (i >= 0 && blocks[i]?.type === "paragraph" && !(blocks[i]?.content ?? []).some(meaningful)) i--;
  const last = blocks[i];
  if (last?.type !== "paragraph" || !last.content) return null;
  const line = last.content;
  const end = line.findLastIndex(meaningful);
  const tail = line[end];
  if (tail?.type !== "text" || !tail.text || tail.marks?.length) return null;
  const match = /\/worktree\s*$/i.exec(tail.text);
  if (!match) return null;
  const prev =
    match.index > 0
      ? tail.text[match.index - 1]
      : line[end - 1]?.type === "hardBreak"
        ? "\n"
        : line[end - 1]?.text?.at(-1);
  if (prev === undefined ? end > 0 : !TRIGGER_PREFIXES.includes(prev) && !/\s/.test(prev)) return null;
  const text = tail.text.slice(0, match.index).trimEnd();
  const content = line.slice(0, end);
  if (text) content.push({ ...tail, text });
  else if (content.at(-1)?.type === "hardBreak") content.pop();
  const before = blocks.slice(0, i);
  if (content.length || !before.length) before.push({ ...last, content });
  return { ...doc, content: before };
}

export const TAG_NODE = "tag";

/** Whether a document has tags (what ↑ could not rebuild from the text alone, `stores/sentDocs.ts`). */
export function hasTags(doc: DocNode): boolean {
  return doc.type === TAG_NODE || (doc.content ?? []).some(hasTags);
}

/** Whether a document holds any visible text or inline tag (excludes pure whitespace and empty block containers). */
export function hasVisibleContent(doc: DocNode): boolean {
  if (doc.type === TAG_NODE) return typeof doc.attrs?.text === "string" && doc.attrs.text.trim() !== "";
  if (doc.type === "text") return (doc.text ?? "").trim() !== "";
  return (doc.content ?? []).some(hasVisibleContent);
}

/** A ProseMirror/NSH pasted slice shape (structurally compatible with `RichSliceJSON`). */
export interface DocSlice {
  content?: DocNode[];
  openStart?: number;
  openEnd?: number;
}

/** The editor JSON for a tag. */
export function tagNode(tag: ComposerTag): DocNode {
  return { type: TAG_NODE, attrs: { ...tag } };
}

/**
 * NSH's Markdown for the starter schema (`starterSchema()`), passed in so this module stays pure: `serialize` writes a
 * document as Markdown (text that would read as syntax escaped), `parse` reads Markdown into one.
 */
export interface MarkdownCodec {
  serialize(doc: DocNode): string;
  parse(markdown: string): DocNode;
}

/**
 * The message a document says, each tag written out. A formatting composer's (`codec`): Markdown, as
 * NSH writes it (`MarkdownCodec`), paragraphs one after another as lines. A source composer's (no `codec`): its lines
 * as typed, Markdown or not.
 */
export function messageText(doc: DocNode, codec?: MarkdownCodec): string {
  return filled(holes(doc, codec));
}

/**
 * What a message sends of a composer's text: no blank lines before it, no space after it. Space at its start stays
 * (four spaces open Markdown's indented code).
 */
export function sendableText(text: string): string {
  return text.replace(/^(?:[ \t]*\r?\n)+/, "").trimEnd();
}

/**
 * A document's text (`messageText`) with each tag a placeholder (`key` tells its placeholders from typed text), and
 * the tags in order: the form a document takes between the formatting and the source composer.
 */
export interface Holes {
  text: string;
  tags: DocNode[];
  key: string;
}

/** A placeholder: letters and digits, which Markdown neither reads nor escapes. */
const hole = (key: string, i: number) => `sucotag${key}x${i}x`;
const holePattern = (key: string) => new RegExp(`sucotag${key}x(\\d+)x`, "g");

/** A slash command waits for the running turn to end: it is never steered (as the Host decides). */
export const isSlashCommand = (text: string): boolean => text.trimStart().startsWith("/");

/**
 * A message's text (its Markdown) as `holes` makes a document of it, for a message whose document is not remembered
 * (`stores/sentDocs.ts`): the conversations of `references` where it names them as the composer does (`「title」` or
 * legacy `@「title」` right before the marker), and the models it picked, are tags again, so that it says what it
 * said; other markers stay text. A conversation goes before a model whose text overlaps it (its reference must not
 * be lost). The title may hold 「」 itself; `threadTitle` (the conversation's title now, when known) marks where it
 * starts when it holds `「` or legacy `@「` too. `providerName`: the provider as a model's tag names it.
 */
export function messageHoles(
  message: string,
  references: readonly string[],
  providerName: (provider: ProviderId) => string,
  threadTitle: (threadId: string) => string | undefined = () => undefined,
  skills?: readonly MessageSkillMention[],
  sentTo?: ModelSelection | null,
): Holes {
  type Found = { start: number; end: number; tag: ComposerTag };
  const threads: Found[] = sessionSpans(message, references, threadTitle).map(({ start, end, label, id }) => ({
    start,
    end,
    tag: { kind: "thread", text: message.slice(start, end), label, detail: "", threadId: id },
  }));
  const overlapsThreads = (start: number, end: number) => threads.some((t) => start < t.end && t.start < end);
  // Only revive a reply pick if the persisted one-turn destination confirms the exact tag.
  // A marker in ordinary text never acquires routing authority through editing or recall.
  const mentions = sentTo ? modelMentionsIn(message) : [];
  const sole = mentions.length === 1 ? mentions[0] : undefined;
  const confirmed = !!(
    sentTo &&
    sole?.mode === "reply" &&
    sameSpeaker(sole, sentTo) &&
    (sole.effort ?? null) === sentTo.effort
  );
  const models: Found[] = [];
  for (const m of message.matchAll(PICKED_MODEL_PATTERN)) {
    const end = m.index + m[0].length;
    if (overlapsThreads(m.index, end)) continue;
    const name = providerName(m[2] as ProviderId);
    const label = withoutProvider(m[1]!.trim() || m[3]!, name);
    models.push({ start: m.index, end, tag: { kind: "model", text: m[0], label, detail: name, restored: !confirmed } });
  }
  const overlapsTaken = (start: number, end: number) =>
    overlapsThreads(start, end) || models.some((m) => start < m.end && m.start < end);
  const skillTags: Found[] = [];
  if (
    skills &&
    skills.length > 0 &&
    validateMessageSkillMentions(message, skills, { allowLegacySyntax: true }) === null
  ) {
    for (const s of skills) {
      if (overlapsTaken(s.start, s.end)) continue;
      skillTags.push({
        start: s.start,
        end: s.end,
        tag: {
          kind: "skill",
          text: skillText(s.name),
          label: s.name,
          detail: s.description ?? "",
          skillName: s.name,
          skillSource: s.source ?? null,
          skillIdentity: s.identity ?? null,
        },
      });
    }
  }
  const key = freshKey(message);
  const tags: DocNode[] = [];
  let text = "";
  let last = 0;
  for (const { start, end, tag } of [...threads, ...models, ...skillTags].toSorted((a, b) => a.start - b.start)) {
    if (start < last) continue; // inside one already taken
    text += message.slice(last, start) + hole(key, tags.push(tagNode(tag)) - 1);
    last = end;
  }
  return { text: text + message.slice(last), tags, key };
}

/** `doc`'s text with its tags as placeholders (`Holes`); `codec`: it is a formatting composer's document. */
export function holes(doc: DocNode, codec?: MarkdownCodec): Holes {
  const key = freshKey(JSON.stringify(doc));
  const tags: DocNode[] = [];
  const swap = (node: DocNode): DocNode =>
    node.type === TAG_NODE
      ? { type: "text", text: hole(key, tags.push(node) - 1), ...(node.marks ? { marks: node.marks } : {}) }
      : node.content
        ? { ...node, content: node.content.map(swap) }
        : node;
  const swapped = swap(doc);
  const text = codec ? tidy(codec.serialize(asLines(swapped))) : plainText(swapped);
  return { text, tags, key };
}

const SKILL_LEFT_BOUNDARY_DOLLAR = /[\s，。、：；！？（“‘([]$/;
const SKILL_RIGHT_BOUNDARY_DOLLAR = /^[\s,.;:!?)\]}>，。！？；：、）】》」』]/;

function needsSpaceBeforeSkill(out: string, replacement: string, prevWasTag: boolean): boolean {
  if (out.length === 0) return false;
  if (prevWasTag) return !/\s$/.test(out);
  if (replacement.startsWith("/") || replacement.startsWith("@")) return !/\s$/.test(out);
  if (replacement.startsWith("$")) return !SKILL_LEFT_BOUNDARY_DOLLAR.test(out);
  return false;
}

function needsSpaceAfterSkill(nextChar: string, nextIsHole: boolean, replacement: string): boolean {
  if (nextIsHole) return true;
  if (nextChar === "") return false;
  if (replacement.startsWith("/") || replacement.startsWith("@")) return !/\s/.test(nextChar);
  if (replacement.startsWith("$")) return !SKILL_RIGHT_BOUNDARY_DOLLAR.test(nextChar);
  return false;
}

function fillHoles(
  { text, tags, key }: Holes,
  workspaceKey?: string,
): {
  text: string;
  rawMentions: MessageSkillMention[];
  skillTagCount: number;
} {
  const matches = [...text.matchAll(holePattern(key))];
  if (matches.length === 0) return { text, rawMentions: [], skillTagCount: 0 };
  let out = "";
  let last = 0;
  let prevWasTag = false;
  let skillTagCount = 0;
  const rawMentions: MessageSkillMention[] = [];
  for (let idx = 0; idx < matches.length; idx++) {
    const m = matches[idx]!;
    if (m.index > last) {
      out += text.slice(last, m.index);
      prevWasTag = false;
    }
    const tag = tags[Number(m[1])];
    const replacement = typeof tag?.attrs?.text === "string" ? tag.attrs.text : tag ? "" : m[0];
    const isSkill = tag?.attrs?.kind === "skill";
    if (isSkill) {
      skillTagCount += 1;
      if (needsSpaceBeforeSkill(out, replacement, prevWasTag)) {
        out += " ";
      }
    }
    const start = out.length;
    out += replacement;
    const end = out.length;
    if (tag && isSkill) {
      const mention = skillMentionFromTag(tag, start, end, replacement, workspaceKey);
      if (mention) rawMentions.push(mention);
      const afterIdx = m.index + m[0].length;
      const nextMatch = matches[idx + 1];
      const nextIsHole = nextMatch !== undefined && nextMatch.index === afterIdx;
      const nextChar = afterIdx < text.length ? text[afterIdx]! : "";
      if (needsSpaceAfterSkill(nextChar, nextIsHole, replacement)) {
        out += " ";
      }
    }
    prevWasTag = tag !== undefined;
    last = m.index + m[0].length;
  }
  if (last < text.length) out += text.slice(last);
  return { text: out, rawMentions, skillTagCount };
}

/** Counts explicit inline `skill` tags anywhere in `doc`. */
export function countSkillTags(doc: DocNode): number {
  if (doc.type === TAG_NODE) return doc.attrs?.kind === "skill" ? 1 : 0;
  let count = 0;
  for (const child of doc.content ?? []) count += countSkillTags(child);
  return count;
}

/** The text with each placeholder written out as its tag says, keeping explicit skill token boundaries intact. */
export function filled(h: Holes): string {
  return fillHoles(h).text;
}

const OPAQUE_IDENTITY_RE = /^(?:file|native|session):[a-f0-9]{16,64}$/;

function skillMentionFromTag(
  tag: DocNode,
  start: number,
  end: number,
  raw: string,
  workspaceKey?: string,
): MessageSkillMention | null {
  const attrs = tag.attrs;
  if (attrs?.kind !== "skill") return null;
  const rawName =
    typeof attrs.skillName === "string" && attrs.skillName.length > 0
      ? attrs.skillName
      : typeof attrs.label === "string"
        ? attrs.label.replace(/^[$/]/, "")
        : "";
  if (!rawName || raw !== skillText(rawName)) return null;
  const source = typeof attrs.skillSource === "string" && attrs.skillSource.length > 0 ? attrs.skillSource : undefined;
  const identity =
    typeof attrs.skillIdentity === "string" && OPAQUE_IDENTITY_RE.test(attrs.skillIdentity)
      ? attrs.skillIdentity
      : undefined;
  // A pasted or moved tag without a portable identity keeps its text. Never rebind it by name.
  if (
    workspaceKey !== undefined &&
    !identity?.startsWith("file:") &&
    ((attrs.skillWorkspace != null && attrs.skillWorkspace !== workspaceKey) ||
      (attrs.pastedSkill === true && (!attrs.skillWorkspace || !identity)))
  )
    return null;
  const description =
    typeof attrs.detail === "string" && attrs.detail.length > 0
      ? cutText(attrs.detail, SKILL_DESCRIPTION_MAX_LENGTH)
      : undefined;
  return {
    start,
    end,
    name: rawName,
    ...(identity ? { identity } : {}),
    ...(source ? { source } : {}),
    ...(description ? { description } : {}),
  };
}

/**
 * Shifts explicit skill mentions when slicing a known prefix of length `offset` from a message (e.g. stripping
 * `/side ` or `/btw ` into `question`). Avoids generic prefix/suffix diff ambiguity when both strings begin with `/`.
 */
export function sliceSkillMentions(
  question: string,
  mentions: readonly MessageSkillMention[],
  offset: number,
): MessageSkillMention[] {
  if (mentions.length === 0 || question.length === 0) return [];
  const endLimit = offset + question.length;
  const out: MessageSkillMention[] = [];
  for (const m of mentions) {
    if (m.start < offset || m.end > endLimit) continue;
    const shifted: MessageSkillMention = { ...m, start: m.start - offset, end: m.end - offset };
    if (validateMessageSkillMentions(question, [...out, shifted]) === null) {
      out.push(shifted);
    }
  }
  return out;
}

/**
 * Serializes `doc` into the final sendable message text (`sendableText`) together with exact UTF-16
 * `[start, end)` spans for explicitly picked `skill` tags. Preserves necessary token boundaries around
 * explicit skill tags (so adjacent tags or tag+text never merge into a broken command) while leaving
 * hand-typed plain text completely untouched.
 */
export function serializeMessage(
  doc: DocNode,
  codec?: MarkdownCodec,
  workspaceKey?: string,
): { text: string; skills: MessageSkillMention[]; skillTagCount: number } {
  const { text: out, rawMentions, skillTagCount } = fillHoles(holes(doc, codec), workspaceKey);
  const leadingTrim = /^(?:[ \t]*\r?\n)+/.exec(out)?.[0].length ?? 0;
  const trimmed = out.slice(leadingTrim).trimEnd();
  const skills: MessageSkillMention[] = [];
  for (const mention of rawMentions) {
    const shifted: MessageSkillMention = {
      ...mention,
      start: mention.start - leadingTrim,
      end: mention.end - leadingTrim,
    };
    if (validateMessageSkillMentions(trimmed, [...skills, shifted]) === null) {
      skills.push(shifted);
    }
  }
  return { text: trimmed, skills, skillTagCount };
}

/** A source composer's text: its paragraphs as lines, as typed. */
function plainText(doc: DocNode): string {
  const write = (node: DocNode, out: string[]) => {
    if (node.type === "text") out.push(node.text ?? "");
    else if (node.type === "hardBreak") out.push("\n");
    else for (const child of node.content ?? []) write(child, out);
  };
  return (doc.content ?? [])
    .map((block) => {
      const out: string[] = [];
      write(block, out);
      return out.join("");
    })
    .join("\n");
}

/**
 * Paragraphs that follow one another as one, a line each (and a line break as a line): Markdown would set them
 * apart by blank lines, while the user wrote lines.
 */
function asLines(node: DocNode): DocNode {
  if (!node.content || node.type === "codeBlock") return node;
  if (node.type === "paragraph") {
    return { ...node, content: node.content.map((k) => (k.type === "hardBreak" ? { type: "text", text: "\n" } : k)) };
  }
  const content: DocNode[] = [];
  for (const child of node.content.map(asLines)) {
    const prev = content.at(-1);
    if (child.type === "paragraph" && prev?.type === "paragraph") {
      content[content.length - 1] = {
        ...prev,
        content: [...(prev.content ?? []), { type: "text", text: "\n" }, ...(child.content ?? [])],
      };
    } else content.push(child);
  }
  return { ...node, content };
}

/** A code span, not after a backslash (an escaped backtick opens none). */
const CODE_SPAN = /(?<!\\)(`+)(?!`)[^\n]*?(?<!`)\1(?!`)/g;
/** An escaped `_` inside a word (`snake\_case`): never emphasis, so the escape only gets in the reader's way. */
const INTRAWORD_UNDERSCORE = /(?<=[\p{L}\p{N}])\\_(?=[\p{L}\p{N}])/gu;
/**
 * A table row as the formatting composer writes it: it has no tables, so a row is text (`paragraphsFromLines`
 * escapes it whole), its pipes escaped.
 */
const ESCAPED_ROW = /^\s{0,3}\\\|/;
/** An escaped ASCII punctuation character. */
const ESCAPED = /\\([!-/:-@[-`{-~])/g;

/**
 * Follows fenced code down a text's lines: called with each line in turn (its text inside `depth` quotes), it says
 * whether the line is a fence or code in one (to leave as it is). A fence closes on a line of its own character, at
 * least as long, in as many quotes as it opened in.
 */
function fenceTracker(): (line: string, depth?: number) => boolean {
  let open: { marker: string; depth: number } | null = null;
  return (line, depth = 0) => {
    const marker = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
    if (open !== null) {
      const closes =
        marker && depth === open.depth && marker[0] === open.marker[0] && marker.length >= open.marker.length;
      if (closes && line.trim() === marker) open = null;
      return true;
    }
    if (marker) open = { marker, depth };
    return marker !== undefined;
  };
}

/** A key for placeholders (`hole`, the empty-line one) that `within` does not already hold. */
function freshKey(within: string): string {
  for (;;) {
    const key = Math.random().toString(36).slice(2, 8);
    if (!within.includes(`sucotag${key}x`) && !within.includes(`sucoblank${key}x`)) return key;
  }
}

/**
 * NSH's Markdown made easier to read where nothing changes for Markdown: no trailing blank lines, `snake_case` as
 * typed, and a table typed as lines a table again (set apart from a line after it, which it would take as a row).
 * Code is left as it is.
 */
function tidy(markdown: string): string {
  const inCode = fenceTracker();
  const out: { line: string; code: boolean }[] = [];
  let rowBefore = false;
  for (const line of markdown.replace(/\s+$/, "").split("\n")) {
    if (inCode(line)) {
      out.push({ line, code: true });
      rowBefore = false;
      continue;
    }
    const row = ESCAPED_ROW.test(line);
    if (rowBefore && !row && line.trim() !== "") out.push({ line: "", code: false });
    // A row back as typed: every escape NSH added goes (the row was text).
    const text = row ? line.replace(ESCAPED, "$1") : outsideCode(line, (t) => t.replace(INTRAWORD_UNDERSCORE, "_"));
    out.push({ line: text, code: false });
    rowBefore = row;
  }
  // A blank line between two items makes a list loose (its items spaced as paragraphs): NSH writes one around a list
  // inside an item (items of different depths), the user typed a tight one. Lists side by side stay apart.
  const depth = (i: number) => {
    const at = out[i];
    return at && !at.code ? LIST_ITEM.exec(at.line)?.[0].search(/\S/) : undefined;
  };
  const nesting = (i: number) => {
    const [above, below] = [depth(i - 1), depth(i + 1)];
    return above !== undefined && below !== undefined && above !== below;
  };
  return out
    .filter(({ line, code }, i) => code || line !== "" || !nesting(i))
    .map(({ line }) => line)
    .join("\n");
}

/** A list item's first line. */
const LIST_ITEM = /^\s*([-*+]|\d+[.)])\s/;

/**
 * ↑ and ↓ in an empty composer go through the messages sent before. `position`: how far back the
 * composer shows (`null`: not browsing). Returns the new position and the text to show (`""` past the newest).
 */
export function browseHistory(
  sent: readonly string[],
  position: number | null,
  key: "up" | "down",
): { position: number | null; text: string } | null {
  if (sent.length === 0) return null;
  if (key === "up") {
    const next = position === null ? 0 : Math.min(position + 1, sent.length - 1);
    return { position: next, text: sent[sent.length - 1 - next]! };
  }
  if (position === null) return null;
  if (position === 0) return { position: null, text: "" };
  return { position: position - 1, text: sent[sent.length - position]! };
}

/** `nodes` with each placeholder in their text back as its tag (a tag takes no marks). */
function fillInline(nodes: readonly DocNode[], { tags, key }: Holes): DocNode[] {
  if (tags.length === 0) return [...nodes];
  return nodes.flatMap((node): DocNode[] => {
    if (node.type !== "text" || !node.text?.includes(`sucotag${key}x`)) {
      return [node.content ? { ...node, content: fillInline(node.content, { text: "", tags, key }) } : node];
    }
    const out: DocNode[] = [];
    let last = 0;
    for (const m of node.text.matchAll(holePattern(key))) {
      if (m.index > last) out.push({ ...node, text: node.text.slice(last, m.index) });
      const tag = tags[Number(m[1])];
      if (tag) out.push(tag);
      last = m.index + m[0].length;
    }
    if (last < node.text.length) out.push({ ...node, text: node.text.slice(last) });
    return out;
  });
}

/** The source composer's document for `from`: a paragraph per line, the tags back. */
export function sourceDoc(from: Holes): DocNode {
  return {
    type: "doc",
    content: from.text.split("\n").map((line) => ({
      type: "paragraph",
      ...(line ? { content: fillInline([{ type: "text", text: line }], from) } : {}),
    })),
  };
}

/** The formatting composer's document for `from` (Markdown source): its lines read as Markdown, the tags back. */
export function formattedDoc(from: Holes, codec: MarkdownCodec): DocNode {
  const emptyLine = `sucoblank${from.key}x`;
  const doc = codec.parse(paragraphsFromLines(from.text, emptyLine));
  const content = (doc.content ?? []).map((block) =>
    block.type === "paragraph" && block.content?.length === 1 && block.content[0]!.text === emptyLine
      ? { type: "paragraph" }
      : block,
  );
  return { ...doc, content: fillInline(content, from) };
}

/** Markdown text (a message brought back, a suggestion) as `holes` without tags. */
export function textHoles(text: string): Holes {
  return { text, tags: [], key: freshKey(text) };
}

/** A line that starts a Markdown block of its own (a list item, quote, heading, fence, rule or table row). */
const BLOCK_LINE = /^\s{0,3}([-*+]\s|\d+[.)]\s|>|#{1,6}(\s|$)|```|~~~|\||([-*_])(\s*\3){2,}\s*$)/;
const CONTAINER_LINE = /^\s{0,3}([-*+]\s|\d+[.)]\s|>)/;

/** A table row: the formatting composer has no tables. */
const TABLE_ROW = /^\s{0,3}\|/;
/** What the formatting composer cannot hold, an image or a footnote: escaped, it stays as text rather than going. */
const UNHELD = /(?<!\\)(!\[|\[\^)/g;

/** `line` with `edit` applied outside its code spans. */
function outsideCode(line: string, edit: (text: string) => string): string {
  let out = "";
  let last = 0;
  for (const m of line.matchAll(CODE_SPAN)) {
    out += edit(line.slice(last, m.index)) + m[0];
    last = m.index + m[0].length;
  }
  return out + edit(line.slice(last));
}

const keepAsText = (line: string) =>
  outsideCode(line, (text) => text.replace(UNHELD, (found) => (found === "![" ? "!\\[" : "\\[^")));

/** ASCII punctuation, which a backslash makes text in Markdown. */
const PUNCTUATION = /[!-/:-@[-`{-~]/g;
/** Indented code (four spaces or a tab), or a line continuing a paragraph. */
const INDENTED = /^( {4}|\t)/;

/**
 * Source lines as the formatting composer reads them: two plain lines in a row are two paragraphs (as `messageText`
 * writes paragraphs), not one, and a blank line between them an empty paragraph (written as `emptyLine`, which the
 * caller turns into one); inside a list, a quote or code the lines stay as written. What it cannot hold stays text: a
 * table's rows as lines (`tidy` makes them a table again), an image, a footnote.
 */
export function paragraphsFromLines(text: string, emptyLine = ""): string {
  const out: string[] = [];
  const inCode = fenceTracker();
  let container = false;
  let plainBefore = false;
  let blanks = 0;
  /** A paragraph goes on: the last line was its text (blank lines since end it). */
  let paragraph = false;
  /** The last line that was not blank was in a list or a quote. */
  let lastInContainer = false;
  const flush = () => {
    for (; blanks > 0; blanks--) out.push("");
  };
  for (const line of text.split("\n")) {
    if (inCode(line)) {
      flush();
      out.push(line);
      plainBefore = false;
      paragraph = false;
      lastInContainer = false;
      continue;
    }
    if (line.trim() === "") {
      container = false;
      blanks++;
      continue;
    }
    if (INDENTED.test(line)) {
      // Indented code (it cannot break into a paragraph or a list) as written, nothing escaped in it; else the text
      // goes on the paragraph or item before it, as text.
      const code: boolean = !lastInContainer && (blanks > 0 || !paragraph);
      flush();
      out.push(code ? line : keepAsText(line));
      plainBefore = false;
      paragraph = !code;
      continue;
    }
    const row = TABLE_ROW.test(line);
    if (!row && BLOCK_LINE.test(line)) {
      flush();
      container = CONTAINER_LINE.test(line);
      out.push(keepAsText(line));
      plainBefore = false;
      paragraph = false;
      lastInContainer = container;
      continue;
    }
    if (plainBefore && !container) {
      // Blank lines between two plain ones: empty paragraphs, which Markdown would fold into one paragraph break.
      if (emptyLine) for (; blanks > 0; blanks--) out.push("", emptyLine);
      if (blanks === 0) out.push("");
    }
    flush();
    out.push(row ? line.replace(PUNCTUATION, "\\$&") : keepAsText(line));
    plainBefore = true;
    paragraph = true;
    lastInContainer = container;
  }
  flush();
  return out.join("\n");
}

/** Quote markers at a line's start. */
const QUOTE = /^\s{0,3}(>\s?)+/;
const quoted = (line: string) => line.replace(QUOTE, "");
const quoteDepth = (line: string) => (QUOTE.exec(line)?.[0].match(/>/g) ?? []).length;

/** Code lines in the source editor, keeping list/quote fence boundaries aligned with the reader. */
export function sourceCodeLines(lines: readonly string[]): Set<number> {
  const code = new Set<number>();
  if (lines.some((line) => line.includes("```") || line.includes("~~~"))) {
    let index = 0;
    for (const part of scanMarkdownFences(lines.join("\n"))) {
      if (part.kind === "fence") {
        for (let n = 0; n < part.rawLines.length; n++) code.add(index++);
      } else index++;
    }
  }
  let paragraph = false;
  let listIndent = 0;
  let depth = 0;
  for (const [index, line] of lines.entries()) {
    const nextDepth = quoteDepth(line);
    if (nextDepth !== depth) {
      depth = nextDepth;
      paragraph = false;
      listIndent = 0;
    }
    const body = quoted(line);
    if (!body.trim()) {
      paragraph = false;
      continue;
    }
    // A marker on the opening fence also owns the indentation of subsequent list prose.
    const marker = /^ {0,3}(?:[-*+]|\d+[.)])[ \t]+/.exec(body);
    if (marker) listIndent = marker[0].length;
    else if (body.search(/\S/) < listIndent) listIndent = 0;
    const content = body.slice(listIndent);
    if (code.has(index)) paragraph = false;
    else if (INDENTED.test(content)) {
      if (!paragraph) code.add(index);
    } else paragraph = !BLOCK_LINE.test(content);
  }
  return code;
}

/**
 * Markdown for showing: a line followed by another (not a new block) keeps its break, which Markdown would drop;
 * in a quote too. Code and tables are left alone.
 */
export function displayMarkdown(text: string): string {
  const lines = text.split("\n");
  const inCode = fenceTracker();
  return lines
    .map((line, i) => {
      if (inCode(quoted(line), quoteDepth(line))) return line;
      const next = lines[i + 1];
      const breaks =
        next !== undefined &&
        quoted(line).trim() !== "" &&
        quoted(next).trim() !== "" &&
        !BLOCK_LINE.test(quoted(next)) &&
        (!QUOTE.test(next) || QUOTE.test(line)) &&
        !/^\s{0,3}\|/.test(line);
      return breaks && !/ {2}$/.test(line) ? `${line}  ` : line;
    })
    .join("\n");
}
