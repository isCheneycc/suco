// A sent message's text in pieces for display: models picked with `@` show as
// their provider's mark and name, skills and commands as tags; the rest is the text as the user sees it. Pure (no
// NSH imports) so node:test covers it.
import {
  type MentionMode,
  MENTION_MODES,
  type MessageSkillMention,
  modelMentionsIn,
  PICKED_MODEL_PATTERN,
  ProviderId,
  shownText,
  THREAD_REFERENCE_PATTERN,
  validateMessageSkillMentions,
} from "@suco/protocol";
import { type DocBlock, type DocInline, EXT_ICON_NODE, type MarkdownDocument } from "./fileLinks.ts";
import { tr } from "../../stores/i18n.ts";

export const SKILL_NODE = "skill";

export interface DisplaySkillMention {
  start: number;
  end: number;
  name: string;
  description?: string;
}

export interface PreparedSkillItem {
  raw: string;
  name: string;
  description: string;
}

export type MessageSegment =
  | { kind: "text"; text: string }
  /** `mode`: what the user locked it to (`;reply`, `;delegate`), when they did. */
  | { kind: "model"; provider: ProviderId; model: string; label: string; mode?: MentionMode }
  | { kind: "skill"; text: string };

/**
 * Besides a space or a line's start, these may come right before a command (the composer's `PREFIXES`). The run is
 * taken whole, paths included (`/review-tools/notes.md`, `/review-工具`), so only an exact name counts: failing that, a
 * full stop or colon closing it ends the sentence (`$deploy.`); a path under a command's name is a path.
 */
const COMMAND = /(^|[\s，。、：；！？（“‘([])([/$][\p{L}\p{N}_:./-]+)/gu;

/**
 * `message` in display pieces. `references`: the conversations it picked (their markers go, as `shownText` drops
 * them). `commands`: the commands and skills the conversation's provider has, as written (`/review`, `$deploy`): only
 * those become tags, so a path such as `/tmp` stays text.
 */
export function messageSegments(
  message: string,
  references: readonly string[],
  commands: ReadonlySet<string>,
): MessageSegment[] {
  const out: MessageSegment[] = [];
  const pushText = (raw: string) => {
    const text = shownText(raw, references);
    if (text === "") return;
    let last = 0;
    for (const m of text.matchAll(COMMAND)) {
      const command = commandIn(m[2]!, commands)?.command;
      if (command === undefined) continue;
      const start = m.index + m[1]!.length;
      if (start > last) out.push({ kind: "text", text: text.slice(last, start) });
      out.push({ kind: "skill", text: command });
      last = start + command.length;
    }
    if (last < text.length) out.push({ kind: "text", text: text.slice(last) });
  };
  let last = 0;
  for (const m of message.matchAll(PICKED_MODEL_PATTERN)) {
    pushText(message.slice(last, m.index));
    const label = m[1]!.trim();
    const mode = modelMentionsIn(m[0])[0]?.mode;
    out.push({
      kind: "model",
      provider: m[2] as ProviderId,
      model: m[3]!,
      label: label || m[3]!,
      ...(mode ? { mode } : {}),
    });
    last = m.index + m[0].length;
  }
  pushText(message.slice(last));
  // Neighbouring text pieces (around a dropped marker) read as one.
  return out.reduce<MessageSegment[]>((merged, s) => {
    const prev = merged.at(-1);
    if (s.kind === "text" && prev?.kind === "text")
      merged[merged.length - 1] = { kind: "text", text: prev.text + s.text };
    else merged.push(s);
    return merged;
  }, []);
}

/**
 * A sent message as the Markdown its bubble shows: the conversations it picked go (as `shownText` drops
 * their markers); picked models and commands stay, for `messageExtensions` to show.
 */
export function messageMarkdown(message: string, references: readonly string[]): string {
  return message.replace(THREAD_REFERENCE_PATTERN, (marker) =>
    references.some((id) => marker === `[suco-thread:${id}]`) ? "" : marker,
  );
}

/**
 * The bubble's Markdown syntax for what `messageSegments` shows as tags (Rust `regex` patterns, matched outside code
 * and links): `model` a picked model (groups 1–3: its name, provider and id), `skill` an explicit or legacy skill
 * sentinel, `command` a run as `COMMAND` takes it that starts with one of `commands` (group 1 what comes before it,
 * 2 the run: `commandIn` tells whether it is one).
 */
export function messageExtensions(
  commands: ReadonlySet<string>,
  skillKey?: string | null,
): { name: string; pattern: string }[] {
  const out: { name: string; pattern: string }[] = [
    { name: "model", pattern: PICKED_MODEL_PATTERN.source.replaceAll("\\/", "/") },
  ];
  if (skillKey) {
    out.push({ name: SKILL_NODE, pattern: `sucoskill${skillKey}x(\\d+)x` });
  }
  if (commands.size === 0) return out;
  const names = [...commands].map((c) => c.replace(/[.$]/g, (ch) => `\\${ch}`)).join("|");
  // `COMMAND` in Rust's syntax (where a `[` in a class opens a class of its own), its run starting with a name.
  const before = COMMAND.source.slice(0, COMMAND.source.indexOf(")(") + 1).replace("([]", "(\\[]");
  out.push({ name: "command", pattern: `${before}((?:${names})[\\p{L}\\p{N}_:./-]*)` });
  return out;
}

/** Validated persisted skill mentions mapped to read-only display spans. */
export function persistedSkillMentions(
  message: string,
  skills: readonly MessageSkillMention[] | undefined,
): DisplaySkillMention[] {
  if (!skills || skills.length === 0) return [];
  if (validateMessageSkillMentions(message, skills, { allowLegacySyntax: true }) !== null) return [];
  return skills.map((s) => ({
    start: s.start,
    end: s.end,
    name: s.name,
    ...(s.description ? { description: s.description } : {}),
  }));
}

const LEGACY_PREFIX_CHAR = /[\s，。、：；！？（“‘([]/u;
const LEGACY_URL = /\b(?:https?|file|mailto):\/\/\S+|\bmailto:\S+/gi;
const LEGACY_SKILL_FILE = /@\.agents?\/skills\/([a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,159})\/SKILL\.md/g;
const LEGACY_ASCII_CONT = /[a-zA-Z0-9_\\/-]/;
const LEGACY_PUNCT_CONT = /[a-zA-Z0-9_/-]/;

function hasLegacyBoundaryBefore(text: string, index: number): boolean {
  if (index === 0) return true;
  return LEGACY_PREFIX_CHAR.test(text[index - 1]!);
}

function hasLegacyBoundaryAfter(text: string, end: number): boolean {
  if (end >= text.length) return true;
  const next = text[end]!;
  if (LEGACY_ASCII_CONT.test(next)) return false;
  if ((next === "." || next === ":") && end + 1 < text.length && LEGACY_PUNCT_CONT.test(text[end + 1]!)) {
    return false;
  }
  // Reject path-like continuations such as `/review工具/notes.md` where `/` follows later in the same non-space run.
  let cursor = end;
  while (cursor < text.length && !/\s/.test(text[cursor]!)) {
    if (text[cursor] === "/" || text[cursor] === "\\") return false;
    cursor++;
  }
  return true;
}

function overlapsRange(list: readonly { start: number; end: number }[], start: number, end: number): boolean {
  return list.some((r) => start < r.end && r.start < end);
}

/**
 * Read-only legacy skill recognition for historical user messages stored before `skills` existed (`skills === undefined`).
 * Matches only:
 * 1) Strict `@.agents/skills/<name>/SKILL.md` (or `.agent`) paths when `allowSkillFilePath` is true (default `true`);
 * 2) Exact known skill names prefixed by `$` or `/` from the original turn's provider & workspace.
 * Never matches inside picked model markers, thread references, URLs, paths, or unknown tokens; Markdown code spans
 * and code blocks are automatically reverted during `hydrateSkillNodes`.
 */
export function legacySkillMentions(
  message: string,
  options: {
    prefixes?: readonly ("/" | "$")[];
    skills: readonly { name: string; description?: string }[];
    allowSkillFilePath?: boolean;
  },
): DisplaySkillMention[] {
  const excluded: { start: number; end: number }[] = [];
  for (const m of message.matchAll(PICKED_MODEL_PATTERN)) {
    excluded.push({ start: m.index, end: m.index + m[0].length });
  }
  for (const m of message.matchAll(THREAD_REFERENCE_PATTERN)) {
    excluded.push({ start: m.index, end: m.index + m[0].length });
  }
  for (const m of message.matchAll(LEGACY_URL)) {
    excluded.push({ start: m.index, end: m.index + m[0].length });
  }

  const byName = new Map<string, string | undefined>();
  for (const s of options.skills) {
    if (s.name && !byName.has(s.name)) byName.set(s.name, s.description);
  }

  const found: DisplaySkillMention[] = [];

  if (options.allowSkillFilePath ?? true) {
    for (const m of message.matchAll(LEGACY_SKILL_FILE)) {
      const start = m.index;
      const end = start + m[0].length;
      const name = m[1]!;
      if (!hasLegacyBoundaryBefore(message, start) || !hasLegacyBoundaryAfter(message, end)) continue;
      if (overlapsRange(excluded, start, end) || overlapsRange(found, start, end)) continue;
      const description = byName.get(name);
      found.push({ start, end, name, ...(description ? { description } : {}) });
    }
  }

  const known = [...byName.entries()]
    .filter(([name]) => name.length > 0 && !/^\d+$/.test(name))
    .toSorted((a, b) => b[0].length - a[0].length);

  if (known.length > 0) {
    const prefixes = options.prefixes ?? ["$", "/"];
    for (const prefix of prefixes) {
      for (let pos = message.indexOf(prefix); pos !== -1; pos = message.indexOf(prefix, pos + 1)) {
        if (!hasLegacyBoundaryBefore(message, pos)) continue;
        if (overlapsRange(excluded, pos, pos + 1) || overlapsRange(found, pos, pos + 1)) continue;
        for (const [name, description] of known) {
          const end = pos + 1 + name.length;
          if (!message.startsWith(name, pos + 1)) continue;
          if (!hasLegacyBoundaryAfter(message, end)) continue;
          if (overlapsRange(excluded, pos, end) || overlapsRange(found, pos, end)) continue;
          found.push({ start: pos, end, name, ...(description ? { description } : {}) });
          break;
        }
      }
    }
  }

  return found.toSorted((a, b) => a.start - b.start);
}

function freshSkillKey(within: string): string {
  for (;;) {
    const key = Math.random().toString(36).slice(2, 8);
    if (!within.includes(`sucoskill${key}x`)) return key;
  }
}

/**
 * Prepares user message Markdown with alphanumeric sentinels for validated persisted or legacy skill mentions
 * before stripping thread reference markers, preserving exact UTF-16 offsets into `message`.
 */
export function prepareSkillMarkdown(
  message: string,
  references: readonly string[],
  skills: readonly DisplaySkillMention[],
): { markdown: string; key: string | null; items: PreparedSkillItem[] } {
  if (skills.length === 0) {
    return { markdown: messageMarkdown(message, references), key: null, items: [] };
  }
  const key = freshSkillKey(message);
  const items: PreparedSkillItem[] = [];
  const sorted = skills.toSorted((a, b) => a.start - b.start);
  let out = "";
  let last = 0;
  for (const s of sorted) {
    if (s.start < last || s.end <= s.start || s.end > message.length) continue;
    if (s.start > last) out += messageMarkdown(message.slice(last, s.start), references);
    const raw = message.slice(s.start, s.end);
    const idx = items.push({ raw, name: s.name, description: s.description ?? "" }) - 1;
    out += `sucoskill${key}x${idx}x`;
    last = s.end;
  }
  if (last < message.length) out += messageMarkdown(message.slice(last), references);
  return { markdown: out, key: items.length > 0 ? key : null, items };
}

/**
 * Hydrates `skill` custom nodes in a parsed `MarkdownDocument` with their canonical name, description, and raw
 * text (for exact selection/copy offsets), and reverts any sentinel that landed inside code spans, code blocks,
 * math, links, or unparsed text back to its original raw slice.
 */
export function hydrateSkillNodes(
  doc: MarkdownDocument,
  items: readonly PreparedSkillItem[],
  skillKey: string | null,
): MarkdownDocument {
  if (!skillKey || items.length === 0) return doc;
  const pattern = new RegExp(`sucoskill${skillKey}x(\\d+)x`, "g");
  const revert = (value: string): string =>
    value.includes(`sucoskill${skillKey}x`)
      ? value.replace(pattern, (found, i: string) => items[Number(i)]?.raw ?? found)
      : value;

  const walkInline = (inline: DocInline): DocInline => {
    switch (inline.type) {
      case "text":
      case "keyboard":
        return { ...inline, text: revert(inline.text) };
      case "code":
        return { ...inline, code: revert(inline.code) };
      case "math":
        return { ...inline, tex: revert(inline.tex) };
      case "link":
        return { ...inline, url: revert(inline.url), content: inline.content.map(walkInline) };
      case "image":
        return {
          ...inline,
          src: revert(inline.src),
          ...(inline.alt !== undefined ? { alt: revert(inline.alt) } : {}),
        };
      case "strong":
      case "emphasis":
      case "strikethrough":
      case "underline":
      case "superscript":
      case "subscript":
      case "small":
      case "highlight":
      case "textStyle":
        return { ...inline, content: inline.content.map(walkInline) };
      case "custom": {
        if (inline.name === SKILL_NODE) {
          const idxStr = inline.attributes?.["1"];
          const item = idxStr !== undefined ? items[Number(idxStr)] : undefined;
          if (item) {
            return {
              ...inline,
              text: item.raw,
              attributes: {
                name: item.name,
                description: item.description,
              },
            };
          }
        }
        return inline.text !== undefined ? { ...inline, text: revert(inline.text) } : inline;
      }
      default:
        return inline;
    }
  };

  const walkBlock = (block: DocBlock): DocBlock => {
    switch (block.type) {
      case "paragraph":
      case "heading":
        return { ...block, content: block.content.map(walkInline) };
      case "blockquote":
        return { ...block, children: block.children.map(walkBlock) };
      case "list":
        return { ...block, items: block.items.map((item) => ({ ...item, children: item.children.map(walkBlock) })) };
      case "codeBlock":
        return { ...block, code: revert(block.code) };
      case "math":
        return { ...block, tex: revert(block.tex) };
      case "table":
        return {
          ...block,
          head: block.head.map((cell) => ({ ...cell, content: cell.content.map(walkInline) })),
          ...(block.rows
            ? {
                rows: block.rows.map((row) => row.map((cell) => ({ ...cell, content: cell.content.map(walkInline) }))),
              }
            : {}),
        };
      case "details":
        return {
          ...block,
          summary: block.summary.map(walkInline),
          children: block.children.map(walkBlock),
        };
      case "custom":
        return block.text !== undefined ? { ...block, text: revert(block.text) } : block;
      default:
        return block;
    }
  };

  return { ...doc, blocks: doc.blocks.map(walkBlock) };
}

/** The command a run (`COMMAND`'s second group) is, and what follows it in the run (a closing `.` or `:`); else `null`. */
export function commandIn(run: string, commands: ReadonlySet<string>): { command: string; rest: string } | null {
  const command = commands.has(run) ? run : run.replace(/[.:]+$/, "");
  return commands.has(command) ? { command, rest: run.slice(command.length) } : null;
}

/** A picked model's name without its provider's ("Claude Opus 5.5" → "Opus 5.5"): its logo says that. */
export function withoutProvider(label: string, providerName: string): string {
  const prefix = `${providerName} `;
  return label.startsWith(prefix) ? label.slice(prefix.length) : label;
}

type ModelSegment = Extract<MessageSegment, { kind: "model" }>;

/** The attribute of the HTML a copy from a sent message carries: where its models are in its text, encoded. */
const COPY_ATTR = "data-suco-copy";

/** A model in copied text: where its name is (UTF-16 offsets into the text) and which model it is. */
interface CopiedModel {
  from: number;
  to: number;
  provider: ProviderId;
  model: string;
  label: string;
  mode?: MentionMode;
}

const escapeHtml = (text: string) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

/**
 * What a copy of a sent message's pieces puts on the clipboard: the text, each model as `written` (its name as shown,
 * or `@` and its label), and HTML beside it marking where the models are, which Suco's composer pastes back as
 * models (`pastedSegments`); other apps take the text (spaces kept). `null` when the pieces hold no model: plain
 * text then.
 */
export function copyContent(
  segments: readonly MessageSegment[],
  written: (model: ModelSegment) => string,
): { text: string; html: string } | null {
  let text = "";
  const models: CopiedModel[] = [];
  for (const s of segments) {
    const piece = s.kind === "model" ? written(s) : s.text;
    if (s.kind === "model") {
      models.push({
        from: text.length,
        to: text.length + piece.length,
        provider: s.provider,
        model: s.model,
        label: s.label,
        ...(s.mode ? { mode: s.mode } : {}),
      });
    }
    text += piece;
  }
  if (models.length === 0) return null;
  const payload = encodeURIComponent(JSON.stringify({ models }));
  return { text, html: `<span style="white-space: pre-wrap" ${COPY_ATTR}="${payload}">${escapeHtml(text)}</span>` };
}

const isCopiedModel = (m: unknown): m is CopiedModel => {
  if (typeof m !== "object" || m === null) return false;
  const v = m as Record<string, unknown>;
  return (
    Number.isInteger(v.from) &&
    Number.isInteger(v.to) &&
    ProviderId.safeParse(v.provider).success &&
    typeof v.model === "string" &&
    typeof v.label === "string" &&
    (v.mode === undefined || MENTION_MODES.includes(v.mode as MentionMode))
  );
};

/**
 * Pasted text with its models back as models, when its HTML marks where they are (`copyContent`): the text is the
 * clipboard's, only the marked names become models, and `resolve` names each (`shown`: the text it covers) from what
 * the caller knows: the full label to show, or `null` when the text is not that model's name or the model is
 * unknown. `null`: no mark, paste as usual; `"text"`: a mark that does not hold, paste the text alone, since a model
 * tells the agent to involve it.
 */
export function pastedSegments(
  pasted: string,
  html: string,
  resolve: (model: { provider: ProviderId; model: string; shown: string }) => string | null,
): MessageSegment[] | "text" | null {
  const found = new RegExp(`${COPY_ATTR}="([^"]*)"`).exec(html);
  if (!found) return null;
  let data: unknown;
  try {
    data = JSON.parse(decodeURIComponent(found[1]!));
  } catch {
    return "text";
  }
  const models = typeof data === "object" && data !== null ? (data as { models?: unknown }).models : undefined;
  if (!Array.isArray(models) || models.length === 0 || !models.every(isCopiedModel)) return "text";
  const text = pasted.replaceAll("\r\n", "\n");
  const out: MessageSegment[] = [];
  let last = 0;
  for (const m of models) {
    if (m.from < last || m.to <= m.from || m.to > text.length) return "text";
    const label = resolve({ provider: m.provider, model: m.model, shown: text.slice(m.from, m.to) });
    if (label === null) return "text";
    if (m.from > last) out.push({ kind: "text", text: text.slice(last, m.from) });
    out.push({ kind: "model", provider: m.provider, model: m.model, label, ...(m.mode ? { mode: m.mode } : {}) });
    last = m.to;
  }
  if (last < text.length) out.push({ kind: "text", text: text.slice(last) });
  return out;
}

/**
 * The pieces of a selection in a sent message, as its bubble shows it: text as it is, each model as a space and its
 * name (`shortName`; the logo before it copies as nothing). `selection.start` is where it begins in the bubble's text,
 * where each logo may or may not count as a character: both readings are tried, and when both fit but select
 * differently the selection is taken as text. A model selected whole comes back as the model (without the bubble's
 * space before it), one in part as the text selected. `null` when the selection does not fit the message, or holds no
 * whole model.
 */
export function selectionSegments(
  segments: readonly MessageSegment[],
  selection: { text: string; start?: number },
  shortName: (model: ModelSegment) => string,
): MessageSegment[] | null {
  const start = selection.start;
  if (start === undefined || selection.text === "") return null;
  let shown = "";
  let models = 0;
  const logoOffsets: number[] = [];
  const pieces: { from: number; name: number; to: number; segment: MessageSegment }[] = [];
  for (const s of segments) {
    const piece = s.kind === "model" ? ` ${shortName(s)}` : s.text;
    // Where its logo would be if logos count: after the logos before it.
    if (s.kind === "model") logoOffsets.push(shown.length + models++);
    pieces.push({ from: shown.length, name: shown.length + 1, to: shown.length + piece.length, segment: s });
    shown += piece;
  }
  const read = (a: number): MessageSegment[] | undefined => {
    const b = a + selection.text.length;
    if (a < 0 || shown.slice(a, b) !== selection.text) return undefined;
    const out: MessageSegment[] = [];
    const text = (t: string) => {
      const prev = out.at(-1);
      if (prev?.kind === "text") out[out.length - 1] = { kind: "text", text: prev.text + t };
      else out.push({ kind: "text", text: t });
    };
    for (const p of pieces) {
      const [lo, hi] = [Math.max(a, p.from), Math.min(b, p.to)];
      if (lo >= hi) continue;
      // The space before a model's name is the bubble's, not the message's: it goes with the model.
      if (p.segment.kind === "model" && lo <= p.name && hi === p.to) out.push(p.segment);
      else text(shown.slice(lo, hi));
    }
    return out;
  };
  const logos = logoOffsets.filter((pos) => pos < start).length;
  const readings = [read(start), logos > 0 ? read(start - logos) : undefined].filter((r) => r !== undefined);
  if (readings.length === 0) return null;
  if (readings.length === 2 && JSON.stringify(readings[0]) !== JSON.stringify(readings[1])) return null;
  const result = readings[0]!;
  return result.some((s) => s.kind === "model") ? result : null;
}

const listBullet = (depth: number) => (depth === 0 ? "•" : depth === 1 ? "◦" : "▪");

/** Lines per `Text` chunk rendered by `CodeBlock` (`Message.tsx`). */
export const CODE_CHUNK_LINES = 40;

// Layout constants mirrored from `nsh-core` (`selection.rs:1646`), `nsh-base` (`text_view/view.rs:1580,3079,3081`),
// and Suco's `CodeBlock` (`Message.tsx:98-111`) so `documentSelectionSegments` matches NSH's `\n` vs `\n\n` breaks.
const BLOCK_BREAK = 8;
const BLOCK_GAP = 10.5;
const ITEM_GAP = 3.5;
const CODE_BLOCK_PAD = 9;
const CODE_INNER_GAP = 4;
const CODE_BUTTON_PAD = 2;
const ALERT_PAD = 13;
const TABLE_CELL_TOP_PAD = 8;
const TABLE_CELL_BOTTOM_PAD = 9;

export interface DocumentSelectionOptions {
  /** Whether a given code block is currently expanded (`isToggled(codeBlockKey(...))`). Defaults to `false`. */
  isCodeBlockExpanded?: (block: { language?: string; code: string }) => boolean;
  /** Line threshold above which `CodeBlock` folds (`CODE_FOLD_LINES`). Defaults to `50`. */
  foldLines?: number;
}

interface DocPiece {
  text: string;
  segment: MessageSegment;
}

/** One `<Text>` leaf in NSH's `SelectionTexts`, with the vertical geometry NSH uses to decide `\n` vs `\n\n`. */
interface SelectionEntry {
  pieces: DocPiece[];
  /** Vertical padding above this `<Text>` inside its enclosing block container(s). */
  topPad: number;
  /** Vertical padding below this `<Text>` inside its enclosing block container(s). */
  bottomPad: number;
  /** Flex gap between the preceding sibling container and this entry's container (ignored when `sameRow`). */
  gapAbove: number;
  /** True when this entry shares a horizontal row with the previous entry (table cells joined by `\t`). */
  sameRow?: boolean;
}

function pushDocText(out: DocPiece[], text: string) {
  if (text === "") return;
  out.push({ text, segment: { kind: "text", text } });
}

function flattenInlines(
  inlines: readonly DocInline[],
  shortName: (model: ModelSegment) => string,
  out: DocPiece[],
): void {
  for (const inline of inlines) {
    switch (inline.type) {
      case "text":
      case "keyboard":
        pushDocText(out, inline.text);
        break;
      case "code":
        pushDocText(out, inline.code);
        break;
      case "math":
        pushDocText(out, `$${inline.tex}$`);
        break;
      case "break":
        pushDocText(out, "\n");
        break;
      case "footnoteReference":
        pushDocText(out, String(inline.index));
        break;
      case "image":
        break;
      case "strong":
      case "emphasis":
      case "strikethrough":
      case "underline":
      case "superscript":
      case "subscript":
      case "small":
      case "highlight":
      case "textStyle":
      case "link":
        flattenInlines(inline.content, shortName, out);
        break;
      case "custom": {
        if (inline.name === EXT_ICON_NODE) break;
        if (inline.name === "model") {
          const attr = (i: string) => inline.attributes?.[i] ?? "";
          const parsedProvider = ProviderId.safeParse(attr("2"));
          const model = attr("3");
          if (parsedProvider.success && model !== "") {
            const label = attr("1").trim() || model;
            const mode = inline.text ? modelMentionsIn(inline.text)[0]?.mode : undefined;
            const segment: ModelSegment = {
              kind: "model",
              provider: parsedProvider.data,
              model,
              label,
              ...(mode ? { mode } : {}),
            };
            const shown = shortName(segment);
            if (shown !== "") out.push({ text: shown, segment });
            break;
          }
        }
        pushDocText(out, inline.text ?? "");
        break;
      }
    }
  }
}

function codeBlockEntries(
  block: { language?: string; code: string },
  options: DocumentSelectionOptions,
): SelectionEntry[] {
  const entries: SelectionEntry[] = [];
  if (block.language) {
    entries.push({
      pieces: [{ text: block.language, segment: { kind: "text", text: block.language } }],
      topPad: 0,
      bottomPad: 0,
      gapAbove: CODE_INNER_GAP,
    });
  }
  const foldLines = options.foldLines ?? 50;
  const lines = block.code.split("\n");
  const foldable = lines.length > foldLines;
  const expanded = options.isCodeBlockExpanded?.(block) ?? false;
  const folded = foldable && !expanded;
  const shown = folded ? lines.slice(0, foldLines) : lines;
  for (let i = 0; i < shown.length; i += CODE_CHUNK_LINES) {
    const chunk = shown.slice(i, i + CODE_CHUNK_LINES).join("\n");
    // `CodeBlock` renders `<Each of={chunks(shown())}><Text>{chunk}</Text></Each>`, so even an empty chunk
    // emits an empty `<Text>` that NSH preserves as a blank line when it sits between two non-empty texts.
    entries.push({
      pieces: chunk === "" ? [] : [{ text: chunk, segment: { kind: "text", text: chunk } }],
      topPad: 0,
      bottomPad: 0,
      gapAbove: CODE_INNER_GAP,
    });
  }
  if (foldable) {
    const label = folded ? tr("session.expandAllLines", { count: lines.length }) : tr("overview.collapse");
    entries.push({
      pieces: [{ text: label, segment: { kind: "text", text: label } }],
      topPad: CODE_BUTTON_PAD,
      bottomPad: CODE_BUTTON_PAD,
      gapAbove: CODE_INNER_GAP,
    });
  }
  if (entries.length > 0) {
    entries[0]!.topPad += CODE_BLOCK_PAD;
    entries[entries.length - 1]!.bottomPad += CODE_BLOCK_PAD;
  }
  return entries;
}

function collectBlock(
  block: DocBlock,
  listDepth: number,
  shortName: (model: ModelSegment) => string,
  options: DocumentSelectionOptions,
  out: SelectionEntry[],
): void {
  switch (block.type) {
    case "paragraph":
    case "heading": {
      const pieces: DocPiece[] = [];
      flattenInlines(block.content, shortName, pieces);
      if (pieces.length > 0) out.push({ pieces, topPad: 0, bottomPad: 0, gapAbove: 0 });
      break;
    }
    case "blockquote": {
      const childEntries: SelectionEntry[] = [];
      collectBlocks(block.children, BLOCK_GAP, listDepth, shortName, options, childEntries);
      if (childEntries.length === 0) break;
      if (block.alert) {
        childEntries[0]!.topPad += ALERT_PAD;
        childEntries[childEntries.length - 1]!.bottomPad += ALERT_PAD;
      }
      out.push(...childEntries);
      break;
    }
    case "list": {
      // NSH uses `ITEM_GAP` between sibling list items even in loose lists (`view.rs:1187`),
      // and `BLOCK_GAP` vs `ITEM_GAP` only between blocks inside each item (`view.rs:1340`).
      const itemInnerGap = block.loose ? BLOCK_GAP : ITEM_GAP;
      let hasPrevItem = false;
      for (let i = 0; i < block.items.length; i++) {
        const item = block.items[i]!;
        const itemEntries: SelectionEntry[] = [];
        collectBlocks(item.children, itemInnerGap, listDepth + 1, shortName, options, itemEntries);
        if (itemEntries.length === 0) continue;
        if (hasPrevItem) itemEntries[0]!.gapAbove = ITEM_GAP;
        if (item.checked === undefined && itemEntries[0]!.pieces.length > 0) {
          const marker = block.ordered ? `${(block.start ?? 1) + i}.` : listBullet(listDepth);
          if (marker.length <= 4) {
            itemEntries[0]!.pieces.unshift({ text: `${marker} `, segment: { kind: "text", text: `${marker} ` } });
          }
        }
        out.push(...itemEntries);
        hasPrevItem = true;
      }
      break;
    }
    case "codeBlock":
      out.push(...codeBlockEntries(block, options));
      break;
    case "math":
      if (block.tex !== "") {
        out.push({
          pieces: [{ text: block.tex, segment: { kind: "text", text: block.tex } }],
          topPad: 0,
          bottomPad: 0,
          gapAbove: 0,
        });
      }
      break;
    case "table": {
      const rows: DocInline[][][] = [];
      if (block.head.length > 0) rows.push(block.head.map((c) => c.content));
      if (block.rows) {
        for (const r of block.rows) rows.push(r.map((c) => c.content));
      }
      let hasPrevRow = false;
      for (let r = 0; r < rows.length; r++) {
        const row = rows[r]!;
        // `grid_cell` sets `py(8) + border_b_1()`, and `grid_frame` adds `border_t_1()` above row 0 (`view.rs:2163,2189`).
        const topPad = r === 0 ? TABLE_CELL_TOP_PAD + 1 : TABLE_CELL_TOP_PAD;
        const cellEntries: SelectionEntry[] = [];
        for (const cell of row) {
          const pieces: DocPiece[] = [];
          flattenInlines(cell, shortName, pieces);
          cellEntries.push({
            pieces,
            topPad,
            bottomPad: TABLE_CELL_BOTTOM_PAD,
            gapAbove: 0,
            sameRow: cellEntries.length > 0,
          });
        }
        if (cellEntries.length === 0) continue;
        if (hasPrevRow) cellEntries[0]!.gapAbove = 0;
        out.push(...cellEntries);
        hasPrevRow = true;
      }
      break;
    }
    case "details": {
      const summaryPieces: DocPiece[] = [];
      flattenInlines(block.summary, shortName, summaryPieces);
      const childEntries: SelectionEntry[] = [];
      collectBlocks(block.children, BLOCK_GAP, listDepth, shortName, options, childEntries);
      if (summaryPieces.length > 0) {
        out.push({ pieces: summaryPieces, topPad: 0, bottomPad: 0, gapAbove: 0 });
        if (childEntries.length > 0) childEntries[0]!.gapAbove = BLOCK_GAP;
      }
      out.push(...childEntries);
      break;
    }
    case "rule":
      break;
    case "custom":
      if (block.text) {
        out.push({
          pieces: [{ text: block.text, segment: { kind: "text", text: block.text } }],
          topPad: 0,
          bottomPad: 0,
          gapAbove: 0,
        });
      }
      break;
  }
}

function collectBlocks(
  blocks: readonly DocBlock[],
  containerGap: number,
  listDepth: number,
  shortName: (model: ModelSegment) => string,
  options: DocumentSelectionOptions,
  out: SelectionEntry[],
): void {
  let hasPrev = false;
  for (const block of blocks) {
    const blockEntries: SelectionEntry[] = [];
    collectBlock(block, listDepth, shortName, options, blockEntries);
    if (blockEntries.length === 0) continue;
    if (hasPrev) blockEntries[0]!.gapAbove = containerGap;
    out.push(...blockEntries);
    hasPrev = true;
  }
}

function entryText(entry: SelectionEntry): string {
  let out = "";
  for (const p of entry.pieces) out += p.text;
  return out;
}

/** The actual UTF-16 string that selectable Markdown offsets address, including
 * block gaps and table tabs. Keep it linear even for long file previews. */
export function markdownCopyText(doc: MarkdownDocument) {
  const entries: SelectionEntry[] = [];
  collectBlocks(doc.blocks, BLOCK_GAP, 0, (model) => model.label, {}, entries);
  const rows: { gap: boolean; cells: string[] }[] = [];
  for (const [i, entry] of entries.entries()) {
    const previous = entries[i - 1];
    if (!previous || !entry.sameRow)
      rows.push({ gap: !!previous && previous.bottomPad + entry.gapAbove + entry.topPad >= BLOCK_BREAK, cells: [] });
    rows.at(-1)!.cells.push(entryText(entry));
  }
  return rows
    .map(({ gap, cells }, i) => {
      const separator = i === 0 ? "" : gap && cells.length === 1 && rows[i - 1]!.cells.length === 1 ? "\n\n" : "\n";
      return separator + cells.join("\t");
    })
    .join("");
}

/**
 * Exact port of `nsh-core`'s `copy_offset` (`selection.rs:796-902`) for the start `(targetIdx, 0)` of a non-empty
 * entry: counts prefix row cell counts only up to `targetIdx`, so the first cell of a multi-column table row gets its
 * true prefix offset (not the whole row's cell count).
 */
function copyOffsetAt(entries: readonly SelectionEntry[], targetIdx: number): number {
  let total = 0;
  let prev: SelectionEntry | null = null;
  let prevRowCells = 0;
  let curRowCells = 0;
  let curRowGap = false;
  for (let i = 0; i <= targetIdx; i++) {
    const entry = entries[i]!;
    const len = entryText(entry).length;
    const empty = len === 0;
    if (empty && prev === null) continue;
    const partLen = empty || i === targetIdx ? 0 : len;
    if (prev === null) {
      prevRowCells = 0;
      curRowCells = 1;
      curRowGap = false;
      total += partLen;
    } else if (entry.sameRow) {
      curRowCells += 1;
      total += 1 + partLen;
    } else {
      if (curRowGap && curRowCells === 1 && prevRowCells === 1) total += 1;
      prevRowCells = curRowCells;
      curRowCells = 1;
      curRowGap = prev.bottomPad + entry.gapAbove + entry.topPad >= BLOCK_BREAK;
      total += 1 + partLen;
    }
    prev = entry;
  }
  if (curRowGap && curRowCells === 1 && prevRowCells === 1) total += 1;
  return total;
}

function appendSlicedPieces(entry: SelectionEntry, from: number, to: number, out: MessageSegment[]): void {
  const appendText = (t: string) => {
    if (t === "") return;
    const prevSeg = out.at(-1);
    if (prevSeg?.kind === "text") out[out.length - 1] = { kind: "text", text: prevSeg.text + t };
    else out.push({ kind: "text", text: t });
  };
  let pos = 0;
  for (const p of entry.pieces) {
    const pFrom = pos;
    const pTo = pos + p.text.length;
    pos = pTo;
    const lo = Math.max(from, pFrom);
    const hi = Math.min(to, pTo);
    if (lo >= hi) continue;
    if (p.segment.kind === "model" && lo === pFrom && hi === pTo) out.push(p.segment);
    else appendText(p.text.slice(lo - pFrom, hi - pFrom));
  }
}

/**
 * The pieces of a native selection in a sent message's rendered `TextViewDocument`: derives the exact copied text and
 * model UTF-16 spans from the same document passed to `TextView` (where NSH 0.9 `selection.start` already measures
 * copied UTF-16 length, empty-`copyText` attachments such as `↗` occupy 0 units, and `ModelPiece` carries
 * `copyText={shortName}`). Mirrors NSH's prefix `copy_offset` and `SelectionModel::rows` (`selection.rs:675-902`)
 * across blocks, list items, tables, and `CodeBlock` padding/folding so Markdown links, bare URLs, loose lists,
 * tables, and code blocks before `@model` never skew offsets or collide with hand-written model names.
 */
export function documentSelectionSegments(
  doc: MarkdownDocument,
  selection: { text: string; start?: number },
  shortName: (model: ModelSegment) => string,
  options: DocumentSelectionOptions = {},
): MessageSegment[] | null {
  const start = selection.start;
  if (start === undefined || selection.text === "") return null;
  const entries: SelectionEntry[] = [];
  collectBlocks(doc.blocks, BLOCK_GAP, 0, shortName, options, entries);

  const nextNonEmpty = (fromIdx: number): number => {
    for (let j = fromIdx; j < entries.length; j++) {
      if (entryText(entries[j]!).length > 0) return j;
    }
    return -1;
  };

  // Locate the unique first selected entry & offset matching `selection.start` (`selection.rs:580,734,800-813`).
  let startEntry = -1;
  let startOff = 0;
  let lastNonEmptyEnd: number | null = null;
  for (let i = 0; i < entries.length; i++) {
    const len = entryText(entries[i]!).length;
    if (len === 0) {
      const emptyStart = lastNonEmptyEnd === null ? 0 : lastNonEmptyEnd + 1;
      if (start === emptyStart) {
        const next = nextNonEmpty(i + 1);
        if (next !== -1) {
          startEntry = next;
          startOff = 0;
          break;
        }
      }
      continue;
    }
    const base = copyOffsetAt(entries, i);
    if (start >= base && start < base + len) {
      startEntry = i;
      startOff = start - base;
      break;
    }
    if (start === base + len) {
      // A drag starting at the end of entry `i` drops `i`'s empty range (`from == to`) and begins at the next entry.
      const next = nextNonEmpty(i + 1);
      if (next !== -1) {
        startEntry = next;
        startOff = 0;
        break;
      }
    }
    if (base > start) break;
    lastNonEmptyEnd = base + len;
  }
  if (startEntry === -1) return null;

  // Walk forward from `(startEntry, startOff)` building `SelectionModel::rows` to match `selection.text`.
  const rows: { gapAbove: boolean; cells: { idx: number; from: number; text: string }[] }[] = [];
  let prev: SelectionEntry | null = null;
  for (let endEntry = startEntry; endEntry < entries.length; endEntry++) {
    const entry = entries[endEntry]!;
    const full = entryText(entry);
    const from = endEntry === startEntry ? startOff : 0;
    const cell = { idx: endEntry, from, text: full.slice(from) };
    if (prev === null) {
      rows.push({ gapAbove: false, cells: [cell] });
    } else if (entry.sameRow) {
      rows[rows.length - 1]!.cells.push(cell);
    } else {
      const visualGap = prev.bottomPad + entry.gapAbove + entry.topPad;
      rows.push({ gapAbove: visualGap >= BLOCK_BREAK, cells: [cell] });
    }
    prev = entry;

    if (full.length === 0) continue;

    // Build copied text up to the start of `endEntry` using the current rows' cell counts (`selection.rs:675-717`).
    let prefix = "";
    for (let r = 0; r < rows.length; r++) {
      const row = rows[r]!;
      if (r > 0) {
        const blockBreak = row.gapAbove && row.cells.length === 1 && rows[r - 1]!.cells.length === 1;
        prefix += blockBreak ? "\n\n" : "\n";
      }
      const isLastRow = r === rows.length - 1;
      const cellCount = isLastRow ? row.cells.length - 1 : row.cells.length;
      for (let c = 0; c < cellCount; c++) {
        if (c > 0) prefix += "\t";
        prefix += row.cells[c]!.text;
      }
      if (isLastRow && row.cells.length > 1) prefix += "\t";
    }

    if (prefix.length >= selection.text.length) break;
    if (!selection.text.startsWith(prefix)) continue;
    const rem = selection.text.slice(prefix.length);
    if (!cell.text.startsWith(rem)) continue;

    // Exact match: emit MessageSegments across the matched rows.
    const out: MessageSegment[] = [];
    const appendText = (t: string) => {
      if (t === "") return;
      const prevSeg = out.at(-1);
      if (prevSeg?.kind === "text") out[out.length - 1] = { kind: "text", text: prevSeg.text + t };
      else out.push({ kind: "text", text: t });
    };
    for (let r = 0; r < rows.length; r++) {
      const row = rows[r]!;
      if (r > 0) {
        const blockBreak = row.gapAbove && row.cells.length === 1 && rows[r - 1]!.cells.length === 1;
        appendText(blockBreak ? "\n\n" : "\n");
      }
      for (let c = 0; c < row.cells.length; c++) {
        if (c > 0) appendText("\t");
        const rc = row.cells[c]!;
        const to = rc.idx === endEntry ? rc.from + rem.length : rc.from + rc.text.length;
        appendSlicedPieces(entries[rc.idx]!, rc.from, to, out);
      }
    }
    return out.some((s) => s.kind === "model") ? out : null;
  }
  return null;
}
