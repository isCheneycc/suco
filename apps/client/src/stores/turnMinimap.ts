import type { ConversationRow } from "./conversation.ts";
import { CONVERSATION_WIDTH_MAX_PX, type ConversationWidth } from "./uiPreferences.ts";

export interface TurnMinimapItem {
  readonly id: string;
  readonly rowKey: string;
  readonly rowIndex: number;
  readonly rawUserText: string;
  readonly rawAssistantText: string | null;
}

export interface MinimapLayoutInput {
  readonly turnCount: number;
  readonly listWidth: number;
  readonly listHeight: number;
  readonly conversationWidth: ConversationWidth;
}

export interface MinimapLayout {
  readonly railLeft: number;
  readonly railTop: number;
  readonly railHeight: number;
  readonly markCount: number;
}

/** Shared viewport ratio used by both click-to-jump (`viewPosition`) and reading-baseline tracking. */
export const MINIMAP_ANCHOR_RATIO = 0.12;
const MIN_TURN_COUNT = 2;
const MIN_LEFT_GUTTER = 44;
const MIN_LIST_HEIGHT = 200;
const MAX_PREVIEW_SCAN_CHARS = 4096;

/**
 * Classifies a row for minimap user turns:
 * - returns the `user_message` item when it starts a tracked turn
 * - returns `null` for an internal system wake (resets the current turn so its replies do not attach to the prior turn)
 * - returns `undefined` for all other rows
 */
function minimapUserItem(row: ConversationRow) {
  if (row.kind !== "item" || row.item.kind !== "user_message") return undefined;
  return row.item.origin === "system" ? null : row.item;
}

/** Whether a conversation row starts a tracked user turn in the minimap (excludes internal system wakes). */
export function isMinimapUserRow(row: ConversationRow): boolean {
  return minimapUserItem(row) != null;
}

/**
 * Extracts loaded user turns and each turn's latest non-empty assistant text (persisted or live).
 * Keeps raw string references without regex cleaning so scrolling and streaming stay O(n) and cheap.
 */
export function deriveMinimapTurns(rows: readonly ConversationRow[]): TurnMinimapItem[] {
  const turns: TurnMinimapItem[] = [];
  let current: {
    id: string;
    rowKey: string;
    rowIndex: number;
    rawUserText: string;
    rawAssistantText: string | null;
  } | null = null;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    const userItem = minimapUserItem(row);
    if (userItem !== undefined) {
      if (userItem === null) {
        current = null;
        continue;
      }
      current = {
        id: userItem.id,
        rowKey: row.key,
        rowIndex: i,
        rawUserText: userItem.text,
        rawAssistantText: null,
      };
      turns.push(current);
      continue;
    }
    if (current === null) continue;
    if (row.kind === "item" && row.item.kind === "assistant_message") {
      if (row.item.text.trim() !== "") current.rawAssistantText = row.item.text;
    } else if (row.kind === "live" && row.live.kind === "assistant_message") {
      if (row.live.text.trim() !== "") current.rawAssistantText = row.live.text;
    }
  }
  return turns;
}

function sliceBeforeSurrogate(text: string, limit: number): string {
  let end = limit;
  if (end > 0) {
    const last = text.charCodeAt(end - 1);
    if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  }
  return text.slice(0, end);
}

/**
 * Lightweight plain-text preview formatter invoked lazily for the single hovered turn.
 * Strips common Markdown syntax, collapses whitespace, and truncates without splitting UTF-16 surrogate pairs.
 */
export function formatMinimapPreview(raw: string | null, maxChars = 160): string | null {
  if (raw === null || maxChars <= 0) return null;
  const trimmedStart = raw.trimStart();
  if (trimmedStart === "") return null;
  const scanLimit = Math.max(maxChars * 16, MAX_PREVIEW_SCAN_CHARS);
  const sample = trimmedStart.length > scanLimit ? sliceBeforeSurrogate(trimmedStart, scanLimit) : trimmedStart;
  const cleaned = sample
    .replace(/^[ \t]*(?:`{3,}|~{3,})[^\r\n]*$/gm, " ")
    .replace(/^[ \t]*#{1,6}[ \t]+/gm, "")
    .replace(/!?\[([^\]\r\n]*)\]\([^)\r\n]*\)/g, "$1")
    .replace(/`+/g, "")
    .replace(/\*\*\*([^\r\n]+?)\*\*\*/g, "$1")
    .replace(/\*\*([^\r\n]+?)\*\*/g, "$1")
    .replace(/(^|[^\w])__([^\r\n]+?)__(?=$|[^\w])/g, "$1$2")
    .replace(/\*([^\s*](?:[^*\r\n]*[^\s*])?)\*/g, "$1")
    .replace(/(^|[^\w])_([^\s_](?:[^_\r\n]*[^\s_])?)_(?=$|[^\w])/g, "$1$2")
    .replace(/~~([^\r\n]+?)~~/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned === "") return null;
  if (cleaned.length <= maxChars) return cleaned;
  if (maxChars <= 1) return "…";
  return `${sliceBeforeSurrogate(cleaned, maxChars - 1).trimEnd()}…`;
}

/** Fast viewport-space check (independent of `rows`) so narrow or full-width views skip turn derivation completely. */
export function hasMinimapSpace(listWidth: number, listHeight: number, conversationWidth: ConversationWidth): boolean {
  if (!Number.isFinite(listWidth) || !Number.isFinite(listHeight) || listWidth <= 0 || listHeight < MIN_LIST_HEIGHT) {
    return false;
  }
  const laneMax = CONVERSATION_WIDTH_MAX_PX[conversationWidth];
  const leftGutter = Math.max(0, (listWidth - Math.min(listWidth, laneMax)) / 2);
  return leftGutter >= MIN_LEFT_GUTTER;
}

/** Computes left-gutter rail geometry, or `null` when turns or viewport space cannot fit without intruding on text. */
export function computeMinimapLayout(input: MinimapLayoutInput): MinimapLayout | null {
  const { turnCount, listWidth, listHeight, conversationWidth } = input;
  if (turnCount < MIN_TURN_COUNT || !hasMinimapSpace(listWidth, listHeight, conversationWidth)) {
    return null;
  }
  const laneMax = CONVERSATION_WIDTH_MAX_PX[conversationWidth];
  const leftGutter = Math.max(0, (listWidth - Math.min(listWidth, laneMax)) / 2);
  const railHeight = Math.min((turnCount - 1) * 8, Math.max(64, listHeight - 160));
  const railTop = Math.round((listHeight - railHeight) / 2);
  const railLeft = Math.min(18, Math.max(10, Math.floor((leftGutter - 24) / 2)));
  const markCount = Math.min(turnCount, Math.max(2, Math.floor(railHeight / 5) + 1));
  return { railLeft, railTop, railHeight, markCount };
}

/** Maps a turn index in `[0, turnCount - 1]` to its rendered mark index in `[0, markCount - 1]`. */
export function minimapMarkIndex(turnIndex: number, turnCount: number, markCount: number): number {
  if (turnCount <= 1 || markCount <= 1) return 0;
  const clamped = Math.max(0, Math.min(turnCount - 1, turnIndex));
  if (markCount >= turnCount) return clamped;
  return Math.round((clamped / (turnCount - 1)) * (markCount - 1));
}

/** Maps a pointer Y offset relative to the rail top into a clamped turn index in `[0, turnCount - 1]`. */
export function minimapTurnIndexFromY(localY: number, railHeight: number, turnCount: number): number {
  if (turnCount <= 1 || railHeight <= 0 || !Number.isFinite(localY)) return 0;
  const ratio = Math.max(0, Math.min(1, localY / railHeight));
  return Math.max(0, Math.min(turnCount - 1, Math.round(ratio * (turnCount - 1))));
}

/** Binary-searches the latest turn whose `rowIndex <= firstVisibleRowIndex`; falls back to `0` above the first turn. */
export function minimapCurrentTurnIndex(
  turns: readonly { readonly rowIndex: number }[],
  firstVisibleRowIndex: number | null,
): number | null {
  if (turns.length === 0 || firstVisibleRowIndex === null) return null;
  if (firstVisibleRowIndex < turns[0]!.rowIndex) return 0;
  let lo = 0;
  let hi = turns.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (turns[mid]!.rowIndex <= firstVisibleRowIndex) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}
