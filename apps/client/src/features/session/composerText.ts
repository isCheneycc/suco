// What the composer's menus offer and what a message says. Pure (no NSH imports) so node:test covers
// it: the editor keeps picked entries as inline tags, and a message is its text with each tag written out the way
// the provider understands it.
import {
  isSafeRelativeSkillPath,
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
  threadReference,
  validateMessageSkillMentions,
} from "@suco/protocol";
import { fuzzyFilter } from "@suco/shared";
import type { ProviderSkillPrefix } from "../../stores/providerMeta.ts";
import { tr } from "../../stores/i18n.ts";
import { withoutProvider } from "./mentions.ts";

/**
 * An inline tag in the composer: a provider command, a skill, a file, a model named for delegation (`@model`), or
 * another conversation for the agent to read (`@` a conversation).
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
  /** `skill` tags: canonical skill name (without prefix/path). */
  skillName?: string;
  /** `skill` tags: invocation kind (`"skill"` vs project-relative `"skillFile"`). */
  skillKind?: "skill" | "skillFile";
  /** `skill` tags: provider-reported source (`"repo"`, `"project"`, `"user"`, pluginId…). */
  skillSource?: string | null;
  /** `skill` tags: project-relative path when `skillKind === "skillFile"`. */
  skillPath?: string | null;
  /** `skill` tags: Host-computed opaque file identity (in-memory/draft only, never persisted on messages). */
  skillIdentity?: string | null;
  /** `skill` tags: provider active when this tag was picked or last resolved. */
  skillProvider?: ProviderId | null;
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
  if (entry.kind === "suco") return tr("composerMenu.group.suco");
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

/**
 * Suco's commands: `/model <name>` for each of the provider's models, `/fast` to turn the model's first speed
 * tier the account can use on or off, `/goal` (both providers write it as Claude Code does), and in a conversation
 * that exists `/compact`, `/clear`, `/fork`, `/side` with `/btw`, and `/goal clear` while it has a goal. A side
 * chat (`side`) has the model's alone.
 */
export function sucoEntries(
  models: readonly ModelInfo[],
  selection: ModelSelection,
  options: { inConversation: boolean; goal?: boolean; side?: boolean; worktree?: "enable" | "cancel" } = {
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
  const info = models.find((m) => m.id === selection.model);
  const current = selection.speed ? info?.speeds.find((t) => t.id === selection.speed) : undefined;
  const tier = info?.speeds.find((t) => t.available !== false);
  if (selection.speed !== null) {
    entries.push({
      kind: "suco",
      key: "suco:fast",
      label: "/fast",
      detail: tr("composerMenu.turnOffSpeed", { label: current?.label ?? selection.speed }),
      action: { type: "speed", speed: null },
    });
  } else if (tier) {
    entries.push({
      kind: "suco",
      key: "suco:fast",
      label: "/fast",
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
      {
        kind: "suco",
        key: "suco:side",
        label: "/side",
        detail: tr("composerMenu.sideDetail"),
        action: { type: "side" },
      },
      {
        kind: "suco",
        key: "suco:btw",
        label: "/btw",
        detail: tr("composerMenu.sideDetail"),
        action: { type: "side" },
      },
    );
  }
  return entries;
}

/** How the provider calls a skill from the text (`/` or `$` from `capabilities.skillPrefix`). */
export function skillText(skillPrefix: ProviderSkillPrefix, name: string): string {
  return `${skillPrefix}${name}`;
}

function skillEntry(skillPrefix: ProviderSkillPrefix, command: NativeCommand, provider?: ProviderId): MenuEntry {
  const text = skillText(skillPrefix, command.name);
  const baseDetail = command.description || tr("composerMenu.skillFallback");
  return {
    kind: "tag",
    key:
      command.kind === "skillFile"
        ? `skillFile:${command.name}:${command.path}`
        : `skill:${command.name}:${command.source ?? ""}`,
    label: command.argumentHint ? `${text} ${command.argumentHint}` : text,
    detail: command.source
      ? tr("composerMenu.skillSource", { detail: baseDetail, source: command.source })
      : baseDetail,
    tag: {
      kind: "skill",
      text: command.kind === "skillFile" ? `@${command.path}` : text,
      label: command.name,
      detail: command.description,
      skillName: command.name,
      skillKind: command.kind === "skillFile" ? "skillFile" : "skill",
      skillSource: command.source,
      skillPath: command.kind === "skillFile" ? command.path : null,
      skillIdentity: command.identity ?? null,
      skillProvider: provider ?? null,
    },
  };
}

/** Only the provider's skills, prefixed with `skillPrefix` (used when typing `$` on `$`-prefixed providers). */
export function skillEntries(
  skillPrefix: ProviderSkillPrefix,
  commands: readonly NativeCommand[] | null,
  provider?: ProviderId,
): MenuEntry[] {
  const entries: MenuEntry[] = [];
  for (const command of commands ?? []) {
    if (command.kind === "skill" || (command.kind === "skillFile" && skillPrefix === "/"))
      entries.push(skillEntry(skillPrefix, command, provider));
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
 * commands, then skills, picked in the provider's form (`skillPrefix`). Provider commands only work at the start
 * of a message, so they are offered only there; skills anywhere. `commands`: `null` while the provider has not
 * reported them yet.
 */
export function slashEntries(
  skillPrefix: ProviderSkillPrefix,
  commands: readonly NativeCommand[] | null,
  options: { atStart: boolean; suco: readonly MenuEntry[]; provider?: ProviderId },
): MenuEntry[] {
  const entries: MenuEntry[] = options.suco.filter((e) => options.atStart || !(e.kind === "suco" && e.atStart));
  if (options.atStart) entries.push(...nativeCommandEntries(commands));
  entries.push(...skillEntries(skillPrefix, commands, options.provider));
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
  return text.replace(new RegExp(MODEL_MENTION_PATTERN.source), modelMention(found.provider, found.model, mode));
}

/** The provider and model a model tag's text names. */
export function mentionedModelOf(text: string): { provider: ProviderId; model: string } | null {
  const found = modelMentionsIn(text)[0];
  return found ? { provider: found.provider, model: found.model } : null;
}

/**
 * `selection` moved to another model (`info`: its catalog entry, when known): effort, speed and cyber are per model,
 * kept only where the new model has them, else its default; Ultracode is kept only when the target provider declares
 * `capabilities.ultracode`.
 */
export function carrySelection(
  selection: ModelSelection,
  provider: ProviderId,
  model: string,
  info: ModelInfo | undefined,
  supportsUltracode = false,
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
      selection.speed && info?.speeds.some((x) => x.id === selection.speed && x.available !== false)
        ? selection.speed
        : null,
    ultracode: supportsUltracode ? selection.ultracode : false,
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
 * as text is no pick); carried over from the conversation's model, and only a model the catalog knows (`info`). A
 * model that is the conversation's own is no other model. `conflict`: both are set and differ; the explicit one
 * wins.
 */
export function oneTurnModel(
  own: ModelSelection,
  override: ModelSelection | null,
  text: string,
  tags: readonly string[],
  info: (provider: ProviderId, model: string) => ModelInfo | undefined,
  supportsUltracode: (provider: ProviderId) => boolean = () => false,
): { model: ModelSelection | null; conflict: boolean } {
  const picked = tags.flatMap((t) => modelMentionsIn(t));
  const sole =
    picked.length === 1 && picked[0]!.mode === "reply" && modelMentionsIn(text).length === 1 ? picked[0]! : null;
  if (override && !sameSpeaker(override, own)) {
    return { model: override, conflict: sole !== null && !sameSpeaker(sole, override) };
  }
  const entry = sole ? info(sole.provider, sole.model) : undefined;
  if (!sole || !entry || sameSpeaker(sole, own)) return { model: null, conflict: false };
  return {
    model: carrySelection(own, sole.provider, sole.model, entry, supportsUltracode(sole.provider)),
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
 * Entries matching what was typed after the trigger, best first. Files come filtered from the Host already. With
 * nothing typed, a list too long to show whole keeps some of every group (60 commands must not hide the skills).
 */
export function filterEntries(entries: readonly MenuEntry[], query: string): MenuEntry[] {
  if (query === "") return someOfEachGroup(entries, MENU_LIMIT);
  return fuzzyFilter(entries, query, (e) => (e.kind === "tag" && e.search) || e.label, MENU_LIMIT);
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

/** Whether a document contains at least one inline skill tag. */
export function hasSkillTags(doc: DocNode): boolean {
  return (doc.type === TAG_NODE && doc.attrs?.kind === "skill") || (doc.content ?? []).some(hasSkillTags);
}

const isLeadingCommandTag = (node: DocNode): boolean =>
  node.type === TAG_NODE &&
  (node.attrs?.kind === "command" || (node.attrs?.kind === "skill" && node.attrs.skillKind !== "skillFile"));

/**
 * Suco side-chat routing prefix (`/side ` or `/btw ` with Unicode horizontal whitespace, matching `parseSideCommandParts`'s
 * `\s` whitespace class while staying on a single line) that stays ahead of the question's leading command zone.
 */
const SIDE_ROUTING_PREFIX = /^[^\S\r\n]*\/(?:side|btw)[^\S\r\n]+/i;
/** Standalone `/side` or `/btw` line with optional horizontal whitespace (or followed immediately by CR/LF in the same node). */
const STANDALONE_SIDE_ONLY = /^[^\S\r\n]*\/(?:side|btw)[^\S\r\n]*$/i;
const STANDALONE_SIDE_WITH_NEWLINE = /^[^\S\r\n]*\/(?:side|btw)[^\S\r\n]*[\r\n]/i;

function sideRoutingPrefixLength(children: readonly DocNode[]): number {
  const firstChild = children[0];
  if (firstChild?.type !== "text" || typeof firstChild.text !== "string") return 0;
  const withSpace = SIDE_ROUTING_PREFIX.exec(firstChild.text)?.[0].length ?? 0;
  if (withSpace > 0) return withSpace;
  // R2-3: `/side` or `/btw` directly followed by an explicit skill tag (e.g. user deleted the space after `/side`)
  // still serializes with a separating space via `fillHoles`, so treat the bare `/side` text node as the routing prefix.
  if (
    STANDALONE_SIDE_ONLY.test(firstChild.text) &&
    children[1]?.type === TAG_NODE &&
    children[1].attrs?.kind === "skill"
  ) {
    return firstChild.text.length;
  }
  return 0;
}

function isStandaloneSideChildren(children: readonly DocNode[]): boolean {
  if (children.length === 0) return false;
  let leadingText = "";
  let nextIdx = 0;
  while (nextIdx < children.length) {
    const cur = children[nextIdx]!;
    if (cur.type !== "text" || typeof cur.text !== "string") break;
    leadingText += cur.text;
    nextIdx += 1;
  }
  if (leadingText === "") return false;
  if (STANDALONE_SIDE_WITH_NEWLINE.test(leadingText)) return true;
  if (!STANDALONE_SIDE_ONLY.test(leadingText)) return false;
  return nextIdx >= children.length || children[nextIdx]?.type === "hardBreak";
}

/** Matches blank paragraphs that `sendableText` actually strips (`/^(?:[ \t]*\r?\n)+/`). */
function isAsciiBlankParagraph(block: DocNode | undefined): boolean {
  if (!block || block.type !== "paragraph") return false;
  for (const child of block.content ?? []) {
    if (child.type === "hardBreak") continue;
    if (child.type !== "text" || typeof child.text !== "string" || !/^[ \t]*$/.test(child.text)) {
      return false;
    }
  }
  return true;
}

function blankParagraphDocSize(block: DocNode): number {
  let size = 2; // paragraph opening + closing tokens
  for (const child of block.content ?? []) {
    if (child.type === "hardBreak") size += 1;
    else if (child.type === "text" && typeof child.text === "string") size += child.text.length;
  }
  return size;
}

/**
 * Mirrors `sendableText`'s exact ASCII leading-blank-line stripping (`/^(?:[ \t]*\r?\n)+/`) across empty/ASCII-blank
 * paragraphs and leading `hardBreak` runs, returning the first effective line's block index, child start index, and
 * ProseMirror document offset. Returns `null` if:
 * - a non-paragraph block precedes content;
 * - the first effective text node begins with a raw embedded CR/LF; or
 * - Unicode-only whitespace (not stripped by `sendableText`, e.g. `\u3000\n`) precedes a `/side` or `/btw` command
 *   (which `parseSideCommandParts` still treats as side-chat routing, so inserting ahead of it would change the recipient).
 */
function firstEffectiveLine(
  doc: DocNode,
): { block: DocNode; blockIndex: number; childStart: number; contentStart: number } | null {
  const blocks = doc.content ?? [];
  let offset = 0;
  let found: { block: DocNode; blockIndex: number; childStart: number; contentStart: number } | null = null;
  for (let idx = 0; idx < blocks.length; idx++) {
    const block = blocks[idx]!;
    if (block.type !== "paragraph") return null;
    if (!isAsciiBlankParagraph(block)) {
      const children = block.content ?? [];
      let childStart = 0;
      let innerOffset = 0;
      while (childStart < children.length) {
        const cur = children[childStart]!;
        if (cur.type === "hardBreak") {
          childStart += 1;
          innerOffset += 1;
          continue;
        }
        if (
          cur.type === "text" &&
          typeof cur.text === "string" &&
          /^[ \t]*$/.test(cur.text) &&
          children[childStart + 1]?.type === "hardBreak"
        ) {
          innerOffset += cur.text.length + 1;
          childStart += 2;
          continue;
        }
        if (cur.type === "text" && typeof cur.text === "string" && /^[^\S\r\n]*[\r\n]/.test(cur.text)) {
          return null;
        }
        break;
      }
      found = { block, blockIndex: idx, childStart, contentStart: offset + 1 + innerOffset };
      break;
    }
    offset += blankParagraphDocSize(block);
  }
  if (!found) {
    const first = blocks[0];
    if (!first || first.type !== "paragraph") return null;
    found = { block: first, blockIndex: 0, childStart: 0, contentStart: 1 };
  }
  const effectiveChildren = (found.block.content ?? []).slice(found.childStart);
  if (
    sideRoutingPrefixLength(effectiveChildren) === 0 &&
    !isStandaloneSideChildren(effectiveChildren) &&
    /^\s*\/(?:side|btw)(?:\s|$)/i.test(messageText(doc))
  ) {
    return null;
  }
  return found;
}

/**
 * Computes the ProseMirror insertion position at the end of the leading command chain of the first effective line
 * (used when a provider declares `skillPosition: "leading"` and the user picks a native slash skill mid-sentence).
 * Preserves a leading `/side ` or `/btw ` Suco routing prefix (even after leading blank lines) so native skills enter
 * the start of the side question rather than ahead of `/side`. Returns `null` when the first block is not a paragraph
 * or the first effective line is a standalone `/side` / `/btw` line before a line break.
 */
export function leadingCommandZone(
  doc: DocNode,
): { insertPos: number; needsLeadingSpace: boolean; hasFollowingBody: boolean } | null {
  const effective = firstEffectiveLine(doc);
  if (!effective) return null;
  const children = (effective.block.content ?? []).slice(effective.childStart);
  if (isStandaloneSideChildren(children)) return null;
  const routeLen = sideRoutingPrefixLength(children);
  const zoneStart = effective.contentStart + routeLen;
  let pos = effective.contentStart;
  let lastTagEnd = zoneStart;
  let lastWasTag = false;
  let sawLeadingTag = false;
  let i = 0;
  if (routeLen > 0) {
    const firstText = children[0]!.text!;
    pos += routeLen;
    if (firstText.length > routeLen) {
      // Body text starts immediately after `/side ` inside the same text node.
      return { insertPos: zoneStart, needsLeadingSpace: false, hasFollowingBody: true };
    }
    i = 1;
  }
  for (; i < children.length; i++) {
    const child = children[i]!;
    if (isLeadingCommandTag(child)) {
      pos += 1;
      lastTagEnd = pos;
      lastWasTag = true;
      sawLeadingTag = true;
      continue;
    }
    if (child.type === "text" && typeof child.text === "string") {
      if (sawLeadingTag && /^[ \t]+$/.test(child.text)) {
        pos += child.text.length;
        lastWasTag = false;
        continue;
      }
      const leadingWs = /^[ \t]+/.exec(child.text)?.[0].length ?? 0;
      if (sawLeadingTag && leadingWs > 0) {
        return { insertPos: pos + leadingWs, needsLeadingSpace: false, hasFollowingBody: true };
      }
      break;
    }
    break;
  }
  const hasTrailingBlocks = (doc.content?.length ?? 0) > effective.blockIndex + 1;
  if (!sawLeadingTag) {
    const hasBody = i < children.length || hasTrailingBlocks;
    return { insertPos: zoneStart, needsLeadingSpace: false, hasFollowingBody: hasBody };
  }
  const hasMore = i < children.length || hasTrailingBlocks;
  return {
    insertPos: lastWasTag ? lastTagEnd : pos,
    needsLeadingSpace: lastWasTag,
    hasFollowingBody: hasMore,
  };
}

/**
 * Returns the 0-based indices (among all skill tags in `doc`) of skill tags that sit inside the leading command
 * chain of the first effective line (starting strictly at column 0, or directly after a single-line `/side ` / `/btw `
 * routing prefix). Leading spaces before the first native tag disqualify it (R2-1) so Antigravity never sends
 * an indented non-command string.
 */
export function leadingSkillTagIndices(doc: DocNode): ReadonlySet<number> {
  const result = new Set<number>();
  const effective = firstEffectiveLine(doc);
  if (!effective) return result;
  const children = (effective.block.content ?? []).slice(effective.childStart);
  if (isStandaloneSideChildren(children)) return result;
  const routeLen = sideRoutingPrefixLength(children);
  let i = 0;
  if (routeLen > 0) {
    if (children[0]!.text!.length > routeLen) return result;
    i = 1;
  }
  let skillIdx = 0;
  let sawLeadingTag = false;
  for (; i < children.length; i++) {
    const child = children[i]!;
    if (child.type === TAG_NODE && child.attrs?.kind === "skill") {
      if (child.attrs.skillKind === "skillFile") break;
      result.add(skillIdx++);
      sawLeadingTag = true;
      continue;
    }
    if (child.type === TAG_NODE && child.attrs?.kind === "command") {
      sawLeadingTag = true;
      continue;
    }
    if (sawLeadingTag && child.type === "text" && typeof child.text === "string" && /^[ \t]+$/.test(child.text)) {
      continue;
    }
    break;
  }
  return result;
}

/**
 * Moves the selected skill tags (by 0-based skill-tag index) to the end of the leading command chain of the first
 * effective line (preserving any leading `/side ` or `/btw ` routing prefix and preserving independent body text
 * indentation such as 4-space Markdown code), keeping their relative order and all other content. Returns `null` if
 * the first effective block is not a paragraph or is a standalone `/side` / `/btw` line.
 */
export function moveSkillTagsToLeading(doc: DocNode, indices: ReadonlySet<number>): DocNode | null {
  if (indices.size === 0) return doc;
  const effective = firstEffectiveLine(doc);
  if (!effective) return null;
  const effectiveChildren = (effective.block.content ?? []).slice(effective.childStart);
  if (isStandaloneSideChildren(effectiveChildren)) return null;
  const extracted: DocNode[] = [];
  let skillIdx = 0;
  const stripContainer = (nodes: readonly DocNode[], startAt: number, routePrefixLen: number): DocNode[] => {
    const out: DocNode[] = nodes.slice(0, startAt);
    let i = startAt;
    if (routePrefixLen > 0 && i < nodes.length && nodes[i]?.type === "text" && typeof nodes[i]?.text === "string") {
      const first = nodes[i]!;
      out.push({ ...first, text: first.text!.slice(0, routePrefixLen) });
      const tail = first.text!.slice(routePrefixLen);
      const restNodes = tail ? [{ ...first, text: tail }, ...nodes.slice(i + 1)] : nodes.slice(i + 1);
      return [...out, ...stripInline(restNodes)];
    }
    return [...out, ...stripInline(nodes.slice(i))];
  };
  const stripInline = (nodes: readonly DocNode[]): DocNode[] => {
    const out: DocNode[] = [];
    let trimNextSeparatorSpace = false;
    for (const child of nodes) {
      if (child.type === TAG_NODE && child.attrs?.kind === "skill") {
        const idx = skillIdx++;
        if (indices.has(idx)) {
          extracted.push(child);
          // Drop only an orphaned pure-whitespace prefix sitting right at line start before this stripped tag
          // (e.g. ` [foo] hello`), never touching independent body text indentation (e.g. `    code [foo]`).
          while (
            out.length > 0 &&
            out.every((n) => n.type === "text" && typeof n.text === "string" && /^[^\S\r\n]+$/.test(n.text))
          ) {
            out.pop();
          }
          const prev = out.at(-1);
          const prevEndsWithSpace = prev?.type === "text" && typeof prev.text === "string" && /[ \t]$/.test(prev.text);
          trimNextSeparatorSpace = out.length === 0 || prevEndsWithSpace;
          continue;
        }
        trimNextSeparatorSpace = false;
        out.push(child);
        continue;
      }
      if (
        trimNextSeparatorSpace &&
        child.type === "text" &&
        typeof child.text === "string" &&
        child.text.startsWith(" ")
      ) {
        trimNextSeparatorSpace = false;
        const rest = child.text.slice(1);
        if (rest !== "") out.push({ ...child, text: rest });
        continue;
      }
      trimNextSeparatorSpace = false;
      out.push(child.content ? { ...child, content: stripContainer(child.content, 0, 0) } : child);
    }
    return out;
  };
  const origRouteLen = sideRoutingPrefixLength(effectiveChildren);
  const strippedBlocks = (doc.content ?? []).map((block, idx) => {
    if (!block.content) return block;
    if (idx === effective.blockIndex) {
      return { ...block, content: stripContainer(block.content, effective.childStart, origRouteLen) };
    }
    return { ...block, content: stripContainer(block.content, 0, 0) };
  });
  if (extracted.length === 0) return doc;
  const targetPara = strippedBlocks[effective.blockIndex];
  if (!targetPara || targetPara.type !== "paragraph") return null;
  const allChildren = [...(targetPara.content ?? [])];
  const leadingBlanks = allChildren.slice(0, effective.childStart);
  const children = allChildren.slice(effective.childStart);
  // Preserve ONLY a routing prefix that already existed before stripping (R3-2: never promote body `/side` after stripping).
  const routePrefix: DocNode[] = [];
  if (origRouteLen > 0 && children[0]?.type === "text" && typeof children[0].text === "string") {
    const firstNode = children[0]!;
    const full = firstNode.text!;
    routePrefix.push({ ...firstNode, text: full.slice(0, origRouteLen) });
    if (full.length > origRouteLen) {
      children[0] = { ...firstNode, text: full.slice(origRouteLen) };
    } else {
      children.shift();
    }
  }
  // Find end of existing leading command chain in targetPara (after optional routePrefix, no leading spaces before first tag)
  let insertAt = 0;
  let sawLeadingTag = false;
  let lastWasTag = false;
  while (insertAt < children.length) {
    const child = children[insertAt]!;
    if (isLeadingCommandTag(child)) {
      sawLeadingTag = true;
      lastWasTag = true;
      insertAt++;
      continue;
    }
    if (sawLeadingTag && child.type === "text" && typeof child.text === "string" && /^[ \t]+$/.test(child.text)) {
      lastWasTag = false;
      insertAt++;
      continue;
    }
    break;
  }
  const before = sawLeadingTag ? children.slice(0, insertAt) : [];
  const after = sawLeadingTag ? children.slice(insertAt) : children;
  const afterStartsWithSingleSeparator =
    sawLeadingTag &&
    lastWasTag &&
    after[0]?.type === "text" &&
    typeof after[0].text === "string" &&
    /^ [^ \t]/.test(after[0].text);
  const prefixNodes: DocNode[] = [];
  if (sawLeadingTag && lastWasTag) prefixNodes.push({ type: "text", text: " " });
  extracted.forEach((tag, idx) => {
    prefixNodes.push(tag);
    if (idx < extracted.length - 1 || !afterStartsWithSingleSeparator) {
      prefixNodes.push({ type: "text", text: " " });
    }
  });
  strippedBlocks[effective.blockIndex] = {
    ...targetPara,
    content: [...leadingBlanks, ...routePrefix, ...before, ...prefixNodes, ...after],
  };
  return { ...doc, content: strippedBlocks };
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
 * (`stores/sentDocs.ts`): the conversations of `references` where it names them as the composer does (`@「title」`
 * right before the marker), and the models it picked, are tags again, so that it says what it said; other markers
 * stay text. A conversation goes before a model whose text overlaps it (its reference must not be lost). The title
 * may hold 「」 itself; `threadTitle` (the conversation's title now, when known) marks where it starts when it holds
 * `@「` too. `providerName`: the provider as a model's tag names it.
 */
export function messageHoles(
  message: string,
  references: readonly string[],
  providerName: (provider: ProviderId) => string,
  threadTitle: (threadId: string) => string | undefined = () => undefined,
  skills?: readonly MessageSkillMention[],
  originProvider?: ProviderId,
): Holes {
  type Found = { start: number; end: number; tag: ComposerTag };
  const threads: Found[] = [];
  for (const threadId of new Set(references)) {
    const marker = threadReference(threadId);
    const title = threadTitle(threadId);
    for (let at = message.indexOf(marker); at !== -1; at = message.indexOf(marker, at + marker.length)) {
      const before = message.slice(0, at);
      const open =
        title !== undefined && before.endsWith(`@「${title}」`) ? at - title.length - 3 : before.lastIndexOf("@「");
      if (open === -1 || !before.endsWith("」") || at - open < 3 || before.slice(open).includes("\n")) continue;
      const end = at + marker.length;
      const label = message.slice(open + 2, at - 1);
      threads.push({
        start: open,
        end,
        tag: { kind: "thread", text: message.slice(open, end), label, detail: "", threadId },
      });
    }
  }
  const overlapsThreads = (start: number, end: number) => threads.some((t) => start < t.end && t.start < end);
  const models: Found[] = [];
  for (const m of message.matchAll(PICKED_MODEL_PATTERN)) {
    const end = m.index + m[0].length;
    if (overlapsThreads(m.index, end)) continue;
    const name = providerName(m[2] as ProviderId);
    const label = withoutProvider(m[1]!.trim() || m[3]!, name);
    models.push({ start: m.index, end, tag: { kind: "model", text: m[0], label, detail: name, restored: true } });
  }
  const overlapsTaken = (start: number, end: number) =>
    overlapsThreads(start, end) || models.some((m) => start < m.end && m.start < end);
  const skillTags: Found[] = [];
  if (skills && skills.length > 0 && validateMessageSkillMentions(message, skills) === null) {
    for (const s of skills) {
      if (overlapsTaken(s.start, s.end)) continue;
      skillTags.push({
        start: s.start,
        end: s.end,
        tag: {
          kind: "skill",
          text: message.slice(s.start, s.end),
          label: s.name,
          detail: s.display?.description ?? "",
          skillName: s.name,
          skillKind: s.invocation.kind,
          skillSource: s.invocation.source ?? null,
          skillPath: s.invocation.kind === "skillFile" ? s.invocation.path : null,
          skillIdentity: s.invocation.identity ?? null,
          skillProvider: s.invocation.provider ?? originProvider ?? null,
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

function fillHoles({ text, tags, key }: Holes): {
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
      const mention = skillMentionFromTag(tag, start, end, replacement);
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

const OPAQUE_IDENTITY_RE = /^[a-z0-9]+:[a-f0-9]{16,64}$/;

function skillMentionFromTag(tag: DocNode, start: number, end: number, raw: string): MessageSkillMention | null {
  const attrs = tag.attrs;
  if (attrs?.kind !== "skill") return null;
  const rawName =
    typeof attrs.skillName === "string" && attrs.skillName.length > 0
      ? attrs.skillName
      : typeof attrs.label === "string"
        ? attrs.label.replace(/^[$/]/, "")
        : "";
  if (!rawName) return null;
  const source = typeof attrs.skillSource === "string" && attrs.skillSource.length > 0 ? attrs.skillSource : undefined;
  const provider =
    typeof attrs.skillProvider === "string" && attrs.skillProvider.length > 0
      ? (attrs.skillProvider as ProviderId)
      : undefined;
  const identity =
    typeof attrs.skillIdentity === "string" && OPAQUE_IDENTITY_RE.test(attrs.skillIdentity)
      ? attrs.skillIdentity
      : undefined;
  const description =
    typeof attrs.detail === "string" && attrs.detail.length > 0
      ? attrs.detail.slice(0, SKILL_DESCRIPTION_MAX_LENGTH)
      : undefined;
  const isFile = attrs.skillKind === "skillFile" || (raw.startsWith("@") && typeof attrs.skillPath === "string");
  if (isFile) {
    const path = typeof attrs.skillPath === "string" ? attrs.skillPath : raw.slice(1);
    if (!isSafeRelativeSkillPath(path) || raw !== `@${path}`) return null;
    return {
      start,
      end,
      name: rawName,
      ...(description ? { display: { description } } : {}),
      invocation: {
        kind: "skillFile",
        path,
        ...(source ? { source } : {}),
        ...(provider ? { provider } : {}),
        ...(identity ? { identity } : {}),
      },
    };
  }
  if (raw !== `/${rawName}` && raw !== `$${rawName}`) return null;
  return {
    start,
    end,
    name: rawName,
    ...(description ? { display: { description } } : {}),
    invocation: {
      kind: "skill",
      ...(source ? { source } : {}),
      ...(provider ? { provider } : {}),
      ...(identity ? { identity } : {}),
    },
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
): { text: string; skills: MessageSkillMention[]; skillTagCount: number } {
  const { text: out, rawMentions, skillTagCount } = fillHoles(holes(doc, codec));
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
