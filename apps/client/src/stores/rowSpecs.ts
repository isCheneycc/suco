// Layer 1 of the extensible conversation content-stream architecture (DIP): compile-time exhaustive semantic
// descriptors (`ROW_SPECS`) for every `ConversationRow["kind"]`. Pure TS (zero NSH imports, type-only import of
// `conversation.ts`) so `conversation.ts`, `messagePrefetch.ts`, and `MessageList.tsx` delegate here with zero cycles.
import {
  type ContentBlockEnvelope,
  type Item,
  type ModelSelection,
  type PrecompiledUiEntry,
  resourceName,
  displayReferences,
  shownText,
  type Turn,
  type TurnChecklist,
  UI_BLOCK_FENCE_LANGUAGE,
  UI_BLOCK_TYPE,
  UI_BLOCK_VERSION,
} from "@suco/protocol/client";
import {
  type MarkdownFenceSegment,
  projectAssistantSearchText,
  scanMarkdownFences,
  UI_BLOCK_MAX_NATIVE_BLOCKS_PER_MESSAGE,
  type UiBlockCompileResult,
} from "@suco/shared";
import type { ConversationRow, EpisodeDelegation, EpisodeStep } from "./conversation.ts";
import { tr, trPlural } from "./i18n.ts";
import { requestSearchableText } from "./requestSpecs.ts";
import { displayCommand, toolLabel } from "./toolDisplay.ts";
import { compileUiBlockCached, resolvePrecompiledUiResult } from "./uiBlockRuntime.ts";

export { scanMarkdownFences, type MarkdownFenceSegment as MarkdownSegment };

/** Maximum delegations shown before collapsing the remainder behind `另有 N 个委派`. */
export const EPISODE_DELEGATION_PREVIEW_LIMIT = 3;

/** Longer code blocks show their first lines until expanded (`CodeBlock`, `Markdown.tsx`). */
export const CODE_FOLD_LINES = 50;

/** Synthetic reveal key for matching checklist snapshots rendered at the top of an expanded episode. */
export const EPISODE_CHECKLIST_REVEAL_KEY = "__episode_checklist__";

/** Same provider and model; effort and speed changes are not a switch. */
export function sameModel(a: ModelSelection, b: ModelSelection): boolean {
  return a.provider === b.provider && a.model === b.model;
}

/** Whether a `switch` row has neither a model change nor a non-routine handoff note (renders at zero height). */
export function isSwitchRowEmpty(turn: Turn, from: ModelSelection | null, otherConversation: boolean): boolean {
  const moved = from !== null && !sameModel(from, turn.model);
  if (moved) return false;
  const handoff = turn.handoff;
  if (handoff?.uncertain || handoff?.fromParent) return false;
  if (handoff?.mode === "full" && !otherConversation) return false;
  return true;
}

function episodeDelegationPriority(entry: EpisodeDelegation): number {
  if (entry.superseded) return 2;
  switch (entry.task.status) {
    case "failed":
    case "pending_approval":
    case "denied":
    case "interrupted":
      return 0;
    case "running":
      return 1;
    case "completed":
    case "cancelled":
      return 2;
  }
}

/**
 * Orders an episode's delegations when overflowing `EPISODE_DELEGATION_PREVIEW_LIMIT` so attention-needed and running
 * tasks surface first while preserving chronological order within each tier. Keeps pure chronological order when all
 * delegations already fit within the preview limit.
 */
export function orderEpisodeDelegations(delegations: readonly EpisodeDelegation[]): readonly EpisodeDelegation[] {
  if (delegations.length <= EPISODE_DELEGATION_PREVIEW_LIMIT) return delegations;
  return delegations
    .map((entry, index) => ({ entry, index, priority: episodeDelegationPriority(entry) }))
    .toSorted((a, b) => a.priority - b.priority || a.index - b.index)
    .map((item) => item.entry);
}

/** Delegations currently visible outside the episode fold, respecting the `> 3` overflow toggle. */
export function visibleEpisodeDelegations(
  delegations: readonly EpisodeDelegation[],
  expanded: boolean,
): readonly EpisodeDelegation[] {
  const ordered = orderEpisodeDelegations(delegations);
  return !expanded && ordered.length > EPISODE_DELEGATION_PREVIEW_LIMIT
    ? ordered.slice(0, EPISODE_DELEGATION_PREVIEW_LIMIT)
    : ordered;
}

/** Strips leading Markdown headings/lists/quotes and inline bold/italic/code markers from a single reasoning line. */
function cleanReasoningLine(raw: string): string {
  let line = raw.trim();
  if (line === "") return "";
  if (/^[\s`~*#\-_=|>]+$/.test(line)) return "";
  let prev = "";
  while (line !== prev) {
    prev = line;
    line = line
      .replace(/^#{1,6}\s+/, "")
      .replace(/^>\s*/, "")
      .replace(/^(?:[-*+]|\d+[.)])\s+/, "")
      .trim();
  }
  line = line
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*([^*]+)\*/g, "$1");
  line = line.replace(/^[*_#`~-]+\s*/, "").replace(/\s*[*_#`~]+$/, "");
  line = line.replace(/\s+/g, " ").trim();
  if (/^[\s`~*#\-_=|>]+$/.test(line)) return "";
  return line;
}

function latestReasoningLine(text: string): string | null {
  const lines = text.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const cleaned = cleanReasoningLine(lines[i]!);
    if (cleaned !== "") return cleaned;
  }
  return null;
}

/**
 * Single-line summary for `Reasoning`:
 * - `streaming`: latest meaningful non-empty line (or `"正在思考…"` before any text arrives)
 * - settled: first meaningful non-empty line (or `"思考过程"` when empty)
 */
export function reasoningPreview(text: string, streaming = false): string {
  if (streaming) return latestReasoningLine(text) ?? tr("conversation.thinkingEllipsis");
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const cleaned = cleanReasoningLine(lines[i]!);
    if (cleaned !== "") return cleaned;
  }
  return tr("conversation.reasoningProcess");
}

/** Single-line live activity label while reasoning streams: `思考：<latest non-empty line>` or `正在思考`. */
export function liveReasoningLabel(text: string): string {
  const line = latestReasoningLine(text);
  return line === null ? tr("conversation.thinking") : tr("conversation.thinkingWithLine", { line });
}

/** A short hash of a text (FNV-1a), to tell code blocks apart without keeping their text twice. */
function hashCode(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36);
}

/**
 * A code block's key in a message: which message, and the block's language and code (two blocks the same in one
 * message open together; no others do). Shared by `CodeBlock` (`Markdown.tsx`) and `⌘F` visibility filtering.
 */
export const codeBlockKey = (owner: string, block: { language?: string; code: string }): string =>
  `code:${owner}:${block.language ?? ""}:${block.code.length}:${hashCode(block.code)}`;

/** Which collapsible regions and inner items are currently expanded (`⌘F` searches only visible text). */
export interface FindVisibility {
  isEpisodeOpen?: (episodeId: string, innerKeys: readonly string[]) => boolean;
  /** Whether a delegation wave's `> 3` overflow list is expanded (`false` when omitted). */
  isEpisodeDelegationsOpen?: (groupId: string) => boolean;
  isToolsOpen?: (rowKeys: readonly string[]) => boolean;
  isToolOpen?: (itemId: string) => boolean;
  isReasoningOpen?: (itemId: string) => boolean;
  isCodeBlockOpen?: (key: string) => boolean;
  /** Standalone `DelegationBlock` cards default to open until folded (`true` when omitted). */
  isDelegationOpen?: (taskId: string) => boolean;
  /** Standalone `checklistSnapshot` rows default to collapsed (`false` when omitted). */
  isChecklistSnapshotOpen?: (turnId: string) => boolean;
}

const normalizeLineEndings = (value: string): string => value.replace(/\r\n/g, "\n");
const stripOneTrailingNewline = (value: string): string => (value.endsWith("\n") ? value.slice(0, -1) : value);

/**
 * Matches a scanned fence body against NSH's streaming `node.text` / `block.code` (`incremental.rs:1304-1315`),
 * which strips at most one trailing `\n`. Comparing exact normalized text or stripping at most one trailing `\n`
 * keeps 0/1/2/3+ trailing blank lines aligned without losing extra newlines on either side.
 */
function matchesBodyText(candidate: string, normalizedTarget: string): boolean {
  const normalized = normalizeLineEndings(candidate);
  return normalized === normalizedTarget || stripOneTrailingNewline(normalized) === normalizedTarget;
}

/** True when a trailing line looks like an incomplete closing fence (e.g. `` ` `` or `` `` `` for ```` ``` ````). */
function isPartialClosingFenceLine(line: string, fenceChar: "`" | "~", fenceLen: number): boolean {
  const m = /^[ ]{0,3}(`+|~+)[ \t]*$/.exec(line);
  return m !== null && m[1]![0] === fenceChar && m[1]!.length < fenceLen;
}

type MarkdownFence = Extract<MarkdownFenceSegment, { kind: "fence" }>;

/**
 * Matches an unclosed trailing fence's body against NSH's streaming `node.text` / `block.code`, tolerating
 * NSH's single trailing-newline strip as well as partial closing backtick/tilde tails (`0`, `1`, or `2` chars)
 * that NSH auto-closes during streaming (M4 / M2-R2).
 */
export function matchesStreamingFenceBody(seg: MarkdownFence, code: string): boolean {
  const normalizedTarget = normalizeLineEndings(code);
  if (matchesBodyText(seg.body.join("\n"), normalizedTarget)) return true;
  if (seg.closed || seg.body.length === 0) return false;
  const lastLine = seg.body.at(-1)!;
  if (!isPartialClosingFenceLine(lastLine, seg.fenceChar, seg.fenceLen)) return false;
  return matchesBodyText(seg.body.slice(0, -1).join("\n"), normalizedTarget);
}

/** Counts total fenced blocks of `language` (default `suco-ui`) in `text`, for shared per-message native budget (M2/M13). */
export function countUiFences(text: string, language: string = UI_BLOCK_FENCE_LANGUAGE): number {
  if (!text.includes("```") && !text.includes("~~~")) return 0;
  const targetLang = language.toLowerCase();
  if (!text.toLowerCase().includes(targetLang)) return 0;
  let count = 0;
  for (const seg of scanMarkdownFences(text)) {
    if (seg.kind === "fence" && seg.language?.toLowerCase() === targetLang) count += 1;
  }
  return count;
}

export interface StreamingMarkdown {
  readonly text: string;
  /** Present when projection already needed a scan. Other languages are scanned on demand. */
  readonly fences?: readonly MarkdownFence[];
}

function streamingFences(source: string | StreamingMarkdown): readonly MarkdownFence[] {
  if (typeof source !== "string" && source.fences) return source.fences;
  const text = typeof source === "string" ? source : source.text;
  return scanMarkdownFences(text, { streaming: true }).filter((seg) => seg.kind === "fence");
}

/** Project the Markdown and the corresponding fence bodies together so TextView,
 * occurrence claims and the live preview all see the same snapshot. */
export function projectStreamingMarkdown(text: string): StreamingMarkdown {
  if ((!text.includes("```") && !text.includes("~~~")) || !/suco-ui/i.test(text)) return { text };
  const fences = streamingFences(text);
  const tail = fences.at(-1);
  if (!tail || tail.closed || tail.language?.toLowerCase() !== UI_BLOCK_FENCE_LANGUAGE) return { text, fences };

  // NSH holds back an unterminated opening line as a partial language name.
  // Keep its newline so TextView mounts the slot, leaving body updates to the Host.
  return {
    text: text.slice(0, tail.openerEnd),
    fences: [...fences.slice(0, -1), { ...tail, rawLines: tail.rawLines.slice(0, 1), body: [] }],
  };
}

export function isTrailingUnclosedFence(
  source: string | StreamingMarkdown | undefined,
  language: string,
  code: string,
  occurrenceIndex?: number,
): boolean {
  if (!source) return false;
  const fences = streamingFences(source);
  const last = fences.at(-1);
  const targetLang = language.toLowerCase();
  if (!last || last.closed || last.language?.toLowerCase() !== targetLang) return false;
  if (occurrenceIndex !== undefined) return last.occurrenceIndex === occurrenceIndex;

  // Without an index, an earlier identical block makes this match ambiguous.
  return (
    matchesStreamingFenceBody(last, code) &&
    !fences.some(
      (seg) => seg.closed && seg.language?.toLowerCase() === targetLang && matchesStreamingFenceBody(seg, code),
    )
  );
}

export function matchesFenceOccurrence(
  source: string | StreamingMarkdown | undefined,
  language: string,
  code: string,
  occurrenceIndex: number,
): boolean {
  if (!source || !Number.isInteger(occurrenceIndex) || occurrenceIndex < 0) return false;
  const targetLang = language.toLowerCase();
  const fence = streamingFences(source).find(
    (seg) => seg.occurrenceIndex === occurrenceIndex && seg.language?.toLowerCase() === targetLang,
  );
  return !!fence && matchesStreamingFenceBody(fence, code);
}

/** A displaced claim may briefly outlive its TextView block on takeover. */
export function streamingFenceState(
  source: StreamingMarkdown,
  { language, code, occurrenceIndex }: { language: string; code: string; occurrenceIndex: number },
): "open" | "closed" | "stale" {
  if (isTrailingUnclosedFence(source, language, code, occurrenceIndex >= 0 ? occurrenceIndex : undefined))
    return "open";
  if (occurrenceIndex >= 0 && !matchesFenceOccurrence(source, language, code, occurrenceIndex)) return "stale";
  return "closed";
}

/**
 * Returns true iff a resolved fence `occurrenceIndex` is eligible for native rendering under the shared per-message
 * budget (R2-M5): negative/unresolved indices (`-1`) MUST degrade to `fallbackText` instead of claiming slot 0.
 */
export function isNativeFenceBudgetEligible(occurrenceIndex: number): boolean {
  return (
    Number.isInteger(occurrenceIndex) &&
    occurrenceIndex >= 0 &&
    occurrenceIndex < UI_BLOCK_MAX_NATIVE_BLOCKS_PER_MESSAGE
  );
}

export interface StreamingFenceClaim {
  /** Resolved 0-based fence occurrence index, or `-1` when the fence cannot be reliably matched to source (R2-M5). */
  readonly index: number;
  /** False once released, cleared, or synchronously revoked by a replacement claim on the same slot (M2-R2). */
  readonly isActive: () => boolean;
  /** Subscribes to synchronous revocation; returns an idempotent unsubscribe callback (no-op if already inactive). */
  readonly subscribeRevoke: (listener: () => void) => () => void;
  readonly release: () => void;
}

export interface StreamingFenceIndexTracker {
  claim(source: string | StreamingMarkdown, language: string, code: string): StreamingFenceClaim;
  clear(): void;
}

const NOOP = () => {};

const INACTIVE_STREAMING_FENCE_CLAIM: StreamingFenceClaim = {
  index: -1,
  isActive: () => false,
  subscribeRevoke: () => NOOP,
  release: NOOP,
};

interface StreamingFenceClaimEntry {
  readonly token: symbol;
  readonly normalizedCode: string;
  readonly wasUnclosed: boolean;
  readonly sourceLength: number;
  active: boolean;
  readonly revokeListeners: Set<() => void>;
}

function revokeStreamingClaimEntry(entry: StreamingFenceClaimEntry): void {
  if (!entry.active) return;
  entry.active = false;
  if (entry.revokeListeners.size === 0) return;
  const listeners = Array.from(entry.revokeListeners);
  entry.revokeListeners.clear();
  for (const listener of listeners) {
    listener();
  }
}

/**
 * Pure per-message revocable streaming fence occurrence tracker (M4 / M5 / R2-M5 / M2-R2):
 * matches mounted streaming fenced blocks to their 0-based position in `sourceText` while enforcing at most one
 * active claim per slot (hard 4-block native budget). When an unclosed slot grows and a replacement claim takes over,
 * every displaced claim is synchronously revoked (`isActive() -> false` + `subscribeRevoke` callbacks) before the new
 * claim is returned, and any delayed `release()` on the revoked claim is strictly idempotent.
 */
export function createStreamingFenceIndexTracker(): StreamingFenceIndexTracker {
  const claimsByLang = new Map<string, Map<number, Map<symbol, StreamingFenceClaimEntry>>>();

  return {
    claim(source, language, code) {
      const langKey = language.toLowerCase();
      const sourceLength = typeof source === "string" ? source.length : source.text.length;
      const fences = streamingFences(source);
      if (fences.length === 0) {
        return INACTIVE_STREAMING_FENCE_CLAIM;
      }

      let claims = claimsByLang.get(langKey);
      if (!claims) {
        claims = new Map();
        claimsByLang.set(langKey, claims);
      }

      // Prefer replacing a stale open block over claiming a free slot with identical code.
      // A claim is stale only if the source grew and its old body no longer matches.
      let chosen: MarkdownFence | undefined;
      let displaced: StreamingFenceClaimEntry[] | null = null;
      for (const seg of fences) {
        if (seg.language?.toLowerCase() !== langKey || !matchesStreamingFenceBody(seg, code)) continue;
        const existing = claims.get(seg.occurrenceIndex);
        if (!existing || existing.size === 0) {
          // Keep the first free match unless a mounted slot needs to be replaced.
          chosen ??= seg;
          continue;
        }
        let allStale = true;
        for (const entry of existing.values()) {
          if (
            sourceLength <= entry.sourceLength ||
            !entry.wasUnclosed ||
            matchesStreamingFenceBody(seg, entry.normalizedCode)
          ) {
            allStale = false;
            break;
          }
        }
        if (allStale) {
          chosen = seg;
          displaced = Array.from(existing.values());
          break;
        }
      }

      if (!chosen) {
        return INACTIVE_STREAMING_FENCE_CLAIM;
      }

      const token = Symbol();
      const entry: StreamingFenceClaimEntry = {
        token,
        normalizedCode: normalizeLineEndings(code),
        wasUnclosed: !chosen.closed,
        sourceLength,
        active: true,
        revokeListeners: new Set(),
      };
      const claimedIndex = chosen.occurrenceIndex;
      let map = claims.get(claimedIndex);
      if (!map || displaced !== null) {
        map = new Map();
        claims.set(claimedIndex, map);
      }
      map.set(token, entry);

      // Invariant 1: synchronously revoke displaced claims before returning the new claim.
      if (displaced !== null) {
        for (const stale of displaced) {
          revokeStreamingClaimEntry(stale);
        }
      }

      const claimedMap = claims;
      return {
        index: claimedIndex,
        isActive: () => entry.active,
        subscribeRevoke: (listener) => {
          if (!entry.active) return NOOP;
          entry.revokeListeners.add(listener);
          return () => {
            entry.revokeListeners.delete(listener);
          };
        },
        release: () => {
          // Invariant 2: delayed release on an already-revoked or released claim is strictly idempotent.
          if (!entry.active) {
            entry.revokeListeners.clear();
            return;
          }
          entry.active = false;
          entry.revokeListeners.clear();
          const m = claimedMap.get(claimedIndex);
          if (!m) return;
          m.delete(token);
          if (m.size === 0) claimedMap.delete(claimedIndex);
        },
      };
    },
    clear() {
      const toRevoke: StreamingFenceClaimEntry[] = [];
      for (const claims of claimsByLang.values()) {
        for (const map of claims.values()) {
          for (const entry of map.values()) {
            toRevoke.push(entry);
          }
        }
      }
      claimsByLang.clear();
      for (const entry of toRevoke) {
        revokeStreamingClaimEntry(entry);
      }
    },
  };
}

/** Formats a non-`suco-ui` code block for visible search, folding lines past `CODE_FOLD_LINES` unless expanded. */
function formatFoldedCodeFence(code: string, language: string, owner: string, visibility: FindVisibility): string {
  const lines = code.split("\n");
  const key = codeBlockKey(owner, { language: language || undefined, code });
  const folded = lines.length > CODE_FOLD_LINES && !visibility.isCodeBlockOpen?.(key);
  const shown = folded ? lines.slice(0, CODE_FOLD_LINES).join("\n") : code;
  return language ? `${language}\n${shown}` : shown;
}

/** Single-pass code-fence folding for `user_message` search (user messages do not render `suco-ui` blocks). */
function foldUserCodeFences(text: string, owner: string, visibility: FindVisibility): string {
  if (!text.includes("```") && !text.includes("~~~")) return text;
  const out: string[] = [];
  for (const seg of scanMarkdownFences(text)) {
    if (seg.kind === "text") {
      out.push(seg.raw.endsWith("\r") ? seg.raw.slice(0, -1) : seg.raw);
      continue;
    }
    out.push(formatFoldedCodeFence(seg.body.join("\n"), seg.language ?? "", owner, visibility));
  }
  return out.join("\n");
}

/**
 * Single-pass visible search projection for assistant messages (R2-S1):
 * delegates to `@suco/shared` `projectAssistantSearchText` with `formatNonUiCodeFence` so ordinary code fences
 * (including 4-backtick Markdown examples containing inner ```` ```suco-ui ```` snippets) are folded in the same
 * scan without ever being re-parsed as `suco-ui` blocks.
 */
function visibleAssistantText(
  text: string,
  owner: string,
  visibility: FindVisibility,
  blocks?: readonly ContentBlockEnvelope[],
  streaming = false,
  precompiledUi?: readonly PrecompiledUiEntry[],
): string {
  const hasPrecompiled = !streaming && precompiledUi !== undefined && precompiledUi.length > 0;
  let fenceIndex = 0;
  const eligibleBlockIndices: number[] = [];
  if (hasPrecompiled && blocks && blocks.length > 0) {
    for (let i = 0; i < blocks.length; i++) {
      const b = blocks[i]!;
      if (b.type === UI_BLOCK_TYPE && b.version === UI_BLOCK_VERSION) {
        eligibleBlockIndices.push(i);
      }
    }
  }
  let blockCursor = 0;

  const compile = hasPrecompiled
    ? (input: string | unknown): UiBlockCompileResult => {
        if (typeof input === "string") {
          const idx = fenceIndex++;
          return resolvePrecompiledUiResult(precompiledUi, "fence", idx, input) ?? compileUiBlockCached(input);
        }
        const blockIdx = eligibleBlockIndices[blockCursor++];
        if (blockIdx !== undefined && blocks && blocks[blockIdx] === input) {
          return resolvePrecompiledUiResult(precompiledUi, "block", blockIdx, input) ?? compileUiBlockCached(input);
        }
        return compileUiBlockCached(input);
      }
    : compileUiBlockCached;

  return projectAssistantSearchText(text, blocks, {
    maxNativeBlocks: UI_BLOCK_MAX_NATIVE_BLOCKS_PER_MESSAGE,
    streaming,
    compile,
    ...(!streaming
      ? {
          formatNonUiCodeFence: (code: string, language: string) =>
            formatFoldedCodeFence(code, language, owner, visibility),
        }
      : {}),
  });
}

function toolItemText(item: Extract<Item, { kind: "tool_call" }>, liveOutput?: string | null): string {
  const parts = [toolLabel(item.tool)];
  if (item.tool.kind === "command") {
    const shown = displayCommand(item.tool);
    if (shown !== "") parts.push(shown);
    if (item.tool.command.trim() !== "" && item.tool.command.trim() !== shown) parts.push(item.tool.command);
  }
  if (item.tool.kind === "file_change") parts.push(...item.tool.changes.map((c) => c.path));
  const output = liveOutput ?? item.output;
  if (output) parts.push(output);
  return parts.join("\n");
}

function reasoningVisibleText(id: string, text: string, streaming: boolean, visibility: FindVisibility): string {
  const preview = reasoningPreview(text, streaming);
  return visibility.isReasoningOpen?.(id) ? [preview, text].join("\n") : preview;
}

function checklistVisibleText(checklist: TurnChecklist): string {
  return [...(checklist.explanation ? [checklist.explanation] : []), ...checklist.steps.map((s) => s.title)].join("\n");
}

function episodeStepText(step: EpisodeStep, visibility: FindVisibility): string {
  switch (step.kind) {
    case "commentary":
      return visibleAssistantText(
        step.item.text,
        step.item.id,
        visibility,
        step.item.blocks,
        false,
        step.item.precompiledUi,
      );
    case "reasoning":
      return reasoningVisibleText(step.item.id, step.item.text, false, visibility);
    case "live_reasoning":
      return reasoningVisibleText(step.live.itemId, step.live.text, true, visibility);
    case "tool":
      return visibility.isToolOpen?.(step.item.id)
        ? toolItemText(step.item, step.liveOutput)
        : toolLabel(step.item.tool);
    case "request":
      return requestSearchableText(step.request);
    default:
      return "";
  }
}

/** Structural recycling pool key for NSH `<List>` cells (`features/session/rowRegistry.tsx`). */
export type CellKind =
  | "assistant"
  | "user"
  | "reasoning"
  | "tool_call"
  | "live"
  | "request"
  | "turnEnd"
  | "divider"
  | "switch"
  | "guest"
  | "task"
  | "waiting"
  | "thinking"
  | "queued"
  | "queueHeld"
  | "activity"
  | "tools"
  | "delegations"
  | "episode"
  | "checklistSnapshot";

export type ConversationRowOf<K extends ConversationRow["kind"]> = Extract<ConversationRow, { kind: K }>;

export interface RowSpec<K extends ConversationRow["kind"] = ConversationRow["kind"]> {
  readonly kind: K;
  readonly cellKind: (row: ConversationRowOf<K>) => CellKind;
  readonly isEmpty?: (row: ConversationRowOf<K>) => boolean;
  readonly containsKey: (row: ConversationRowOf<K>, key: string) => boolean;
  readonly searchableText: (row: ConversationRowOf<K>, visibility: FindVisibility) => string;
  readonly prefetchMarkdown?: (row: ConversationRowOf<K>) => string | null;
}

export const ROW_SPECS = {
  item: {
    kind: "item",
    cellKind(row) {
      switch (row.item.kind) {
        case "assistant_message":
          return "assistant";
        case "reasoning":
          return "reasoning";
        case "user_message":
          return "user";
        case "tool_call":
          return "tool_call";
      }
    },
    containsKey: (row, key) => row.key === key,
    searchableText(row, visibility) {
      const item = row.item;
      if (item.kind === "tool_call") {
        return visibility.isToolOpen?.(item.id) ? toolItemText(item, row.liveOutput) : toolLabel(item.tool);
      }
      if (item.kind === "reasoning") {
        return reasoningVisibleText(item.id, item.text, false, visibility);
      }
      if (item.kind === "user_message") {
        return [
          foldUserCodeFences(shownText(item.text, displayReferences(item)), item.id, visibility),
          ...item.resources.map(resourceName),
        ].join(" ");
      }
      return visibleAssistantText(item.text, item.id, visibility, item.blocks, false, item.precompiledUi);
    },
    prefetchMarkdown(row) {
      return row.item.kind === "assistant_message" && row.item.text.length > 0 ? row.item.text : null;
    },
  },
  request: {
    kind: "request",
    cellKind: () => "request",
    containsKey: (row, key) => row.key === key,
    searchableText: (row) => requestSearchableText(row.request),
  },
  live: {
    kind: "live",
    cellKind(row) {
      if (row.live.kind === "assistant_message") return "assistant";
      if (row.live.kind === "reasoning") return "reasoning";
      return "live";
    },
    containsKey: (row, key) => row.key === key,
    searchableText(row, visibility) {
      if (row.live.kind === "reasoning") {
        return reasoningVisibleText(row.live.itemId, row.live.text, true, visibility);
      }
      if (row.live.kind === "assistant_message") {
        if (row.live.text.toLowerCase().includes(UI_BLOCK_FENCE_LANGUAGE)) {
          return visibleAssistantText(row.live.text, row.live.itemId, visibility, undefined, true);
        }
        return row.live.text;
      }
      return "";
    },
  },
  turnEnd: {
    kind: "turnEnd",
    cellKind: () => "turnEnd",
    containsKey: (row, key) => row.key === key,
    searchableText: () => "",
  },
  divider: {
    kind: "divider",
    cellKind: () => "divider",
    containsKey: (row, key) => row.key === key,
    searchableText: () => "",
  },
  switch: {
    kind: "switch",
    cellKind: () => "switch",
    isEmpty: (row) => isSwitchRowEmpty(row.turn, row.from, row.otherConversation),
    containsKey: (row, key) => row.key === key,
    searchableText: () => "",
  },
  guest: {
    kind: "guest",
    cellKind: () => "guest",
    containsKey: (row, key) => row.key === key,
    searchableText: () => "",
  },
  task: {
    kind: "task",
    cellKind: () => "task",
    containsKey: (row, key) => row.key === key,
    searchableText(row, visibility) {
      if (row.superseded) return row.task.title;
      return (visibility.isDelegationOpen?.(row.task.id) ?? true)
        ? [row.task.title, row.task.summary ?? "", row.task.error ?? ""].filter(Boolean).join("\n")
        : row.task.title;
    },
  },
  thinking: {
    kind: "thinking",
    cellKind: () => "thinking",
    isEmpty: (row) => row.turn === null,
    containsKey: (row, key) => row.key === key,
    searchableText: () => "",
  },
  waiting: {
    kind: "waiting",
    cellKind: () => "waiting",
    containsKey: (row, key) => row.key === key,
    searchableText: () => "",
  },
  queued: {
    kind: "queued",
    cellKind: () => "queued",
    containsKey: (row, key) => row.key === key,
    searchableText: () => "",
  },
  queueHeld: {
    kind: "queueHeld",
    cellKind: () => "queueHeld",
    containsKey: (row, key) => row.key === key,
    searchableText: () => "",
  },
  activity: {
    kind: "activity",
    cellKind: () => "activity",
    containsKey: (row, key) => row.innerKeys.includes(key),
    searchableText: (row) =>
      [[row.title, row.count].filter(Boolean).join(" "), ...row.recent.map((s) => s.label)].join("\n"),
  },
  tools: {
    kind: "tools",
    cellKind: () => "tools",
    containsKey: (row, key) => row.key === key || row.rows.some((inner) => inner.key === key),
    searchableText(row, visibility) {
      return visibility.isToolsOpen?.(row.rows.map((r) => r.key))
        ? [row.summary, ...row.rows.map((inner) => rowSearchableText(inner, visibility))].join("\n")
        : row.summary;
    },
  },
  delegations: {
    kind: "delegations",
    cellKind: () => "delegations",
    containsKey: (row, key) => row.key === key || row.delegations.some((entry) => entry.key === key),
    searchableText(row, visibility) {
      return visibleEpisodeDelegations(row.delegations, visibility.isEpisodeDelegationsOpen?.(row.groupId) === true)
        .map((entry) => entry.task.title)
        .join("\n");
    },
  },
  episode: {
    kind: "episode",
    cellKind: () => "episode",
    containsKey: (row, key) => row.key === key || row.innerKeys.includes(key),
    searchableText(row, visibility) {
      const checklists = row.checklists ?? [];
      const hasBody = row.steps.length > 0 || checklists.length > 0;
      const head = row.checklistFailed
        ? `${row.summary}\n${trPlural("checklist.failedSteps.one", "checklist.failedSteps.other", row.checklistFailed)}`
        : row.summary;
      if (hasBody && visibility.isEpisodeOpen?.(row.episodeId, row.innerKeys)) {
        return [
          head,
          ...checklists.map(checklistVisibleText),
          ...row.steps.map((step) => episodeStepText(step, visibility)),
        ].join("\n");
      }
      if (row.live && row.liveActivity && row.liveActivity.tail.length > 0) {
        return [head, ...row.liveActivity.tail.map((entry) => entry.label)].join("\n");
      }
      return head;
    },
  },
  checklistSnapshot: {
    kind: "checklistSnapshot",
    cellKind: () => "checklistSnapshot",
    containsKey: (row, key) => row.key === key,
    searchableText(row, visibility) {
      const head = row.failedLabel ? `${row.summary}\n${row.failedLabel}` : row.summary;
      return visibility.isChecklistSnapshotOpen?.(row.turnId)
        ? [head, checklistVisibleText(row.checklist)].join("\n")
        : head;
    },
  },
} as const satisfies { [K in ConversationRow["kind"]]: RowSpec<K> };

type AnyRowSpec = RowSpec<ConversationRow["kind"]>;

function specFor(row: ConversationRow): AnyRowSpec {
  return ROW_SPECS[row.kind] as unknown as AnyRowSpec;
}

/** Resolves the structural `<List>` recycling `CellKind` for `row`. */
export function rowCellKind(row: ConversationRow): CellKind {
  return specFor(row).cellKind(row);
}

/** Whether `row` currently renders zero height (omits vertical padding in `MessageList`). */
export function rowIsEmpty(row: ConversationRow): boolean {
  return specFor(row).isEmpty?.(row) ?? false;
}

/** Whether `row` is, or contains (inside a tools fold, delegation wave, or work episode), an entry with `key`. */
export function rowContainsKey(row: ConversationRow, key: string): boolean {
  return specFor(row).containsKey(row, key);
}

/** The currently visible text a row shows, for find in conversation (`⌘F`). Collapsed bodies are excluded. */
export function rowSearchableText(row: ConversationRow, visibility: FindVisibility = {}): string {
  return specFor(row).searchableText(row, visibility);
}

/** Finalized Markdown string eligible for lookahead `documentCache` prefetch, or `null`. */
export function rowPrefetchMarkdown(row: ConversationRow): string | null {
  return specFor(row).prefetchMarkdown?.(row) ?? null;
}

/**
 * Comparable history ordinal of a loaded `ConversationRow` (R2-M2): aligns local `⌘F` hits with Host
 * `thread.search` remote ordinals so stepping past a collapsed/invisible remote candidate never skips
 * same-page loaded local hits in either direction. Returns `undefined` for live/queued/synthetic tail rows.
 */
export function rowOrdinal(row: ConversationRow, turns?: ReadonlyMap<string, Turn>): number | undefined {
  switch (row.kind) {
    case "item":
      return row.item.ordinal;
    case "request":
      return row.request.ordinal;
    case "activity":
      return row.ordinal;
    case "tools": {
      let max: number | undefined;
      for (const r of row.rows) {
        if (max === undefined || r.item.ordinal > max) max = r.item.ordinal;
      }
      return max;
    }
    case "episode": {
      let max: number | undefined;
      for (const step of row.steps) {
        let ord: number | undefined;
        if (step.kind === "commentary" || step.kind === "reasoning" || step.kind === "tool" || step.kind === "wake") {
          ord = step.item.ordinal;
        } else if (step.kind === "request") {
          ord = step.request.ordinal;
        } else if (step.kind === "switch") {
          ord = step.turn.ordinal;
        }
        if (ord !== undefined && (max === undefined || ord > max)) max = ord;
      }
      return max;
    }
    case "turnEnd":
    case "switch":
    case "guest":
      return row.turn.ordinal;
    case "checklistSnapshot":
      return turns?.get(row.turnId)?.ordinal;
    default:
      return undefined;
  }
}

/**
 * For an expanded `episode` row matching a `⌘F` query, returns the inner reveal key (`step.key`, or
 * `EPISODE_CHECKLIST_REVEAL_KEY` when a checklist matches) so the internal scroll view can bring it into view.
 * Returns `null` when collapsed, unmatched, or only the header matches.
 */
export function findEpisodeMatchKey(
  row: Extract<ConversationRow, { kind: "episode" }>,
  query: string,
  visibility: FindVisibility = {},
): string | null {
  const q = query.trim().toLowerCase();
  if (q === "") return null;
  const checklists = row.checklists ?? [];
  if (
    (row.steps.length === 0 && checklists.length === 0) ||
    !visibility.isEpisodeOpen?.(row.episodeId, row.innerKeys)
  ) {
    return null;
  }
  for (const checklist of checklists) {
    if (checklistVisibleText(checklist).toLowerCase().includes(q)) return EPISODE_CHECKLIST_REVEAL_KEY;
  }
  for (const step of row.steps) {
    if (episodeStepText(step, visibility).toLowerCase().includes(q)) return step.key;
  }
  return null;
}

/** The positions in `rows` whose currently visible text contains `query`, ignoring case; none for an empty query. */
export function findRows(rows: readonly ConversationRow[], query: string, visibility: FindVisibility = {}): number[] {
  const q = query.trim().toLowerCase();
  if (q === "") return [];
  const found: number[] = [];
  rows.forEach((row, i) => {
    if (rowSearchableText(row, visibility).toLowerCase().includes(q)) found.push(i);
  });
  return found;
}
