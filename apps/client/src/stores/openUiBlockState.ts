// Pure TS MemoryGovernor-managed bounded LRU store for native OpenUI block recovery state,
// atomic `OpenUiSnapshot` state machine, graded event verification, single-source `resolveOpenUiFence`,
// unified Markdown `"openui"` slot normalization, shared 4-block budget / version scanning, and Host
// `openUiSearch` lookup. Zero NSH imports so `node:test` verifies every invariant directly.
import {
  isOpenUiSearchEntry,
  OPENUI_FENCE_LANGUAGE,
  type OpenUiSearchEntry,
  type UiSubmittedActionSource,
} from "@suco/protocol/client";
import {
  type OpenUiFenceVersionStatus,
  scanNativeUiCandidateFences,
  UI_BLOCK_MAX_NATIVE_BLOCKS_PER_MESSAGE,
  UI_BLOCK_MAX_RAW_BYTES,
  utf8ByteLength,
} from "@suco/shared";
import { ByteBudgetLruCache } from "./boundedCache.ts";
import type { DocBlock, DocFootnote, MarkdownDocument } from "./fileLinks.ts";
import { registerManagedCache } from "./memoryGovernor.ts";

export { OPENUI_FENCE_LANGUAGE };
export const OPENUI_BRIDGE_VERSION = 1 as const;
export const OPENUI_BLOCK_STATE_MAX_ENTRIES = 64;
export const OPENUI_BLOCK_STATE_MAX_BYTES = 1024 * 1024;
export const OPENUI_BLOCK_STATE_MAX_ITEM_BYTES = 64 * 1024;

export type OpenUiPhase = "streaming" | "final";
export type OpenUiTheme = "light" | "dark";
export type OpenUiProgramStateName = "waiting" | "accepted" | "rejected";
export type OpenUiFailureCode =
  | "missing_root"
  | "unsupported_dynamic_root"
  | "audit_unavailable"
  | "policy_violation"
  | "invalid_snapshot"
  | "unsupported_bridge_version";

export interface OpenUiSnapshot {
  readonly bridgeVersion: 1;
  readonly blockId: string;
  readonly instanceId: number;
  readonly revision: number;
  readonly contentRevision: number;
  readonly source: string;
  readonly phase: OpenUiPhase;
  readonly readOnly: boolean;
  readonly canSubmit: boolean;
  readonly theme: OpenUiTheme;
  readonly submittedActionIds: readonly string[];
  readonly pendingActionIds: readonly string[];
  readonly initialStateJson: string | null;
}

export interface OpenUiSnapshotInput {
  readonly blockId: string;
  readonly source: string;
  readonly phase: OpenUiPhase;
  readonly readOnly: boolean;
  readonly canSubmit: boolean;
  readonly theme: OpenUiTheme;
  readonly submittedActionIds: readonly string[];
  readonly pendingActionIds: readonly string[];
  /** Explicit instance reset (e.g. user reset or leaving recorded-only state into a restorable interactive view). */
  readonly reset?: boolean;
  /** Lazy cache loader invoked ONLY when creating a new restorable non-readOnly finalized instance. */
  readonly loadInitialState?: () => string | null;
}

export interface OpenUiFenceSlice {
  readonly index: number;
  readonly budgetIndex: number;
  readonly withinBudget: boolean;
  readonly version: OpenUiFenceVersionStatus;
  readonly info: string;
  readonly code: string;
  readonly closed: boolean;
}

export interface ResolveOpenUiFenceInput {
  readonly slice: OpenUiFenceSlice | undefined;
  readonly occurrenceIndex: number;
  readonly isMessageStreaming: boolean;
  readonly isClaimActive: boolean;
  readonly isLiveTruncated: boolean;
  readonly isRecordedOnly: boolean;
  readonly hasActionPort: boolean;
}

export interface OpenUiFenceDescriptor {
  readonly occurrenceIndex: number;
  readonly source: string;
  readonly phase: OpenUiPhase;
  readonly readOnly: boolean;
  readonly canSubmit: boolean;
  readonly recordedOnly: boolean;
  readonly allowOwnerStateKey: boolean;
}

export type ResolvedOpenUiFence =
  | { readonly kind: "pending" }
  | { readonly kind: "stale" }
  | { readonly kind: "unmatched" }
  | { readonly kind: "unsupported"; readonly reason: string; readonly raw: string }
  | { readonly kind: "ready"; readonly descriptor: OpenUiFenceDescriptor };

export interface OpenUiStatusCheckShape {
  readonly blockId: string;
  readonly instanceId: number;
  readonly revision: number;
  readonly contentRevision: number;
  readonly state: OpenUiProgramStateName;
  readonly failureCode?: OpenUiFailureCode | null;
}

const EMPTY_ACTION_IDS: readonly string[] = Object.freeze([]);

let nextGlobalOpenUiInstanceId = 1;

/** Process-global monotonic native instance id allocator (never resets to 1 on component remount). */
export function allocOpenUiInstanceId(): number {
  return nextGlobalOpenUiInstanceId++;
}

function sameStringList(a: readonly string[], b: readonly string[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function freezeActionIds(ids: readonly string[]): readonly string[] {
  if (ids.length === 0) return EMPTY_ACTION_IDS;
  return ids.slice();
}

/**
 * Pure atomic transition producing the next complete `OpenUiSnapshot`:
 * - Allocates a new `instanceId` (resetting `revision = 1, contentRevision = 1`) ONLY on first mount,
 *   `blockId` change, or explicit `reset` (e.g. leaving recorded-only state into a restorable interactive view).
 * - Preserves `instanceId` across streaming chunks, trailing newline normalization, fence closure
 *   (`phase: "streaming" -> "final"`), message completion (`readOnly: true -> false`), archive/unarchive
 *   (`canSubmit`), theme changes, and submit lock updates.
 * - Reads `loadInitialState()` at most once when allocating a new restorable non-readOnly finalized instance;
 *   same-instance updates keep `prev.initialStateJson` (consumed at most once per `instanceId` in Swift).
 */
export function transitionOpenUiSnapshot(
  prev: OpenUiSnapshot | null,
  input: OpenUiSnapshotInput,
  allocInstanceId: () => number = allocOpenUiInstanceId,
): OpenUiSnapshot {
  const needsNewInstance = prev === null || prev.blockId !== input.blockId || input.reset === true;
  if (needsNewInstance) {
    const initialStateJson =
      !input.readOnly && input.phase === "final" ? normalizeOpenUiStateJson(input.loadInitialState?.() ?? null) : null;
    return {
      bridgeVersion: OPENUI_BRIDGE_VERSION,
      blockId: input.blockId,
      instanceId: allocInstanceId(),
      revision: 1,
      contentRevision: 1,
      source: input.source,
      phase: input.phase,
      readOnly: input.readOnly,
      canSubmit: input.canSubmit,
      theme: input.theme,
      submittedActionIds: freezeActionIds(input.submittedActionIds),
      pendingActionIds: freezeActionIds(input.pendingActionIds),
      initialStateJson,
    };
  }

  const submittedSame = sameStringList(prev.submittedActionIds, input.submittedActionIds);
  const pendingSame = sameStringList(prev.pendingActionIds, input.pendingActionIds);
  if (
    prev.source === input.source &&
    prev.phase === input.phase &&
    prev.readOnly === input.readOnly &&
    prev.canSubmit === input.canSubmit &&
    prev.theme === input.theme &&
    submittedSame &&
    pendingSame
  ) {
    return prev;
  }

  const contentChanged = prev.source !== input.source || prev.phase !== input.phase;
  return {
    bridgeVersion: OPENUI_BRIDGE_VERSION,
    blockId: prev.blockId,
    instanceId: prev.instanceId,
    revision: prev.revision + 1,
    contentRevision: contentChanged ? prev.contentRevision + 1 : prev.contentRevision,
    source: input.source,
    phase: input.phase,
    readOnly: input.readOnly,
    canSubmit: input.canSubmit,
    theme: input.theme,
    submittedActionIds: submittedSame ? prev.submittedActionIds : freezeActionIds(input.submittedActionIds),
    pendingActionIds: pendingSame ? prev.pendingActionIds : freezeActionIds(input.pendingActionIds),
    initialStateJson: prev.initialStateJson,
  };
}

/**
 * Single authoritative resolver for fenced ```` ```openui ```` blocks.
 * Eliminates dual-source fallback to `block.code` or single-language budget guesses when `slice` is absent:
 * returns `pending` during streaming and `unmatched` once finalized.
 */
export function resolveOpenUiFence(input: ResolveOpenUiFenceInput): ResolvedOpenUiFence {
  if (!input.isClaimActive) {
    return { kind: "stale" };
  }
  if (!Number.isInteger(input.occurrenceIndex) || input.occurrenceIndex < 0 || !input.slice) {
    return input.isMessageStreaming ? { kind: "pending" } : { kind: "unmatched" };
  }

  const { slice } = input;
  if (slice.version.kind === "pending") {
    return { kind: "pending" };
  }
  if (slice.version.kind === "unsupported") {
    return {
      kind: "unsupported",
      reason: `unsupported_openui_version:${slice.version.info}`,
      raw: slice.code,
    };
  }
  if (!slice.withinBudget) {
    return {
      kind: "unsupported",
      reason: `budget_exceeded:${UI_BLOCK_MAX_NATIVE_BLOCKS_PER_MESSAGE}`,
      raw: slice.code,
    };
  }
  if (isOpenUiSourceOversized(slice.code)) {
    return {
      kind: "unsupported",
      reason: "openui_oversized",
      raw: slice.code,
    };
  }

  const phase: OpenUiPhase = input.isMessageStreaming && !slice.closed ? "streaming" : "final";
  const isFinalizedUnclosed = !input.isMessageStreaming && !slice.closed;
  const readOnly = input.isMessageStreaming || input.isRecordedOnly || input.isLiveTruncated || isFinalizedUnclosed;
  const canSubmit = !readOnly && input.hasActionPort;

  return {
    kind: "ready",
    descriptor: {
      occurrenceIndex: slice.index,
      source: slice.code,
      phase,
      readOnly,
      canSubmit,
      recordedOnly: input.isRecordedOnly,
      allowOwnerStateKey: !input.isLiveTruncated,
    },
  };
}

function isPartialClosingFence(line: string, fenceChar: "`" | "~", fenceLen: number): boolean {
  const match = /^[ ]{0,3}(`+|~+)[ \t]*$/.exec(line);
  return match !== null && match[1]![0] === fenceChar && match[1]!.length < fenceLen;
}

export { utf8ByteLength };

/** True when an OpenUI fence body exceeds the per-block 64 KiB UTF-8 raw byte cap. */
export function isOpenUiSourceOversized(code: string, maxBytes = UI_BLOCK_MAX_RAW_BYTES): boolean {
  if (code.length > maxBytes) return true;
  if (code.length * 3 <= maxBytes) return false;
  return utf8ByteLength(code) > maxBytes;
}

/**
 * Extracts all `openui` fenced blocks from Markdown in document order (0-based), sharing the
 * per-message 4-block native budget with `suco-ui` fences via `scanNativeUiCandidateFences`,
 * classifying format version (`v1` / `pending` / `unsupported`), and stripping incomplete
 * trailing closing backticks/tildes while streaming.
 */
export function scanOpenUiFences(text: string, streaming = true): readonly OpenUiFenceSlice[] {
  if (!text || (!text.includes("```") && !text.includes("~~~")) || !/openui/i.test(text)) {
    return [];
  }
  const out: OpenUiFenceSlice[] = [];
  for (const candidate of scanNativeUiCandidateFences(text, { streaming })) {
    if (candidate.kind !== OPENUI_FENCE_LANGUAGE) continue;
    const seg = candidate.segment;
    let bodyLines = seg.body;
    if (!seg.closed && bodyLines.length > 0 && isPartialClosingFence(bodyLines.at(-1)!, seg.fenceChar, seg.fenceLen)) {
      bodyLines = bodyLines.slice(0, -1);
    }
    out.push({
      index: candidate.occurrenceIndex,
      budgetIndex: candidate.budgetIndex,
      withinBudget: candidate.withinBudget,
      version: candidate.openUiVersion ?? { kind: "unsupported", info: seg.info },
      info: seg.info,
      code: bodyLines.join("\n"),
      closed: seg.closed,
    });
  }
  return out;
}

/**
 * Resolves Host-attached transient `openUiSearch` text for one finalized `openui` fence,
 * verifying both wire shape (`isOpenUiSearchEntry`) and exact `rawHash` parity (Option 3a).
 */
export function resolveOpenUiSearchText(
  entries: readonly OpenUiSearchEntry[] | undefined,
  occurrenceIndex: number,
  rawHash: string,
): string | null {
  if (!entries || entries.length === 0) return null;
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (isOpenUiSearchEntry(entry) && entry.index === occurrenceIndex && entry.rawHash === rawHash) {
      return entry.text;
    }
  }
  return null;
}

// ---------- Unified Markdown `"openui"` Strict Sequential Alignment & Normalization ----------

export interface NormalizeOpenUiDocumentOptions {
  readonly streaming?: boolean;
  readonly prevBlocks?: readonly DocBlock[];
  readonly prevFootnotes?: readonly DocFootnote[];
}

const normalizeLineEndings = (value: string): string => value.replace(/\r\n?/g, "\n");
const stripOneTrailingNewline = (value: string): string => (value.endsWith("\n") ? value.slice(0, -1) : value);

function stripTrailingPartialFenceLine(normalized: string): string | null {
  const withoutEol = stripOneTrailingNewline(normalized);
  const lastNl = withoutEol.lastIndexOf("\n");
  const lastLine = lastNl === -1 ? withoutEol : withoutEol.slice(lastNl + 1);
  if (!/^[ ]{0,3}(?:`+|~+)[ \t]*$/.test(lastLine)) return null;
  return lastNl === -1 ? "" : withoutEol.slice(0, lastNl);
}

/**
 * Verifies whether a raw Markdown AST `"openui"` custom node `(blockText, blockMeta)` matches
 * a scanned `OpenUiFenceSlice`, tolerating CRLF/CR normalization and NSH's single trailing-newline
 * strip. Trailing partial closing backticks/tildes are tolerated ONLY when `allowPartialClosingFence`
 * is explicitly true (the last slot while streaming an unclosed fence).
 */
export function matchesOpenUiBlockSlice(
  blockText: string,
  blockMeta: string | undefined,
  slice: OpenUiFenceSlice,
  allowPartialClosingFence: boolean,
): boolean {
  if ((blockMeta ?? "").trim() !== slice.info.trim()) return false;
  const normText = normalizeLineEndings(blockText);
  const normCode = normalizeLineEndings(slice.code);
  if (
    normText === normCode ||
    stripOneTrailingNewline(normText) === normCode ||
    stripOneTrailingNewline(normCode) === normText
  ) {
    return true;
  }
  if (allowPartialClosingFence) {
    const trimmed = stripTrailingPartialFenceLine(normText);
    if (trimmed !== null && (trimmed === normCode || stripOneTrailingNewline(normCode) === trimmed)) {
      return true;
    }
  }
  return false;
}

/** Counts block-level `"openui"` custom slots across `blocks`, recursing into nested containers. */
export function countOpenUiCustomSlots(blocks: readonly DocBlock[]): number {
  let count = 0;
  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i]!;
    if (block.type === "custom" && block.name === OPENUI_FENCE_LANGUAGE) {
      count += 1;
    } else if (block.type === "blockquote" || block.type === "details") {
      count += countOpenUiCustomSlots(block.children);
    } else if (block.type === "list") {
      for (const item of block.items) count += countOpenUiCustomSlots(item.children);
    } else if (block.type === "custom" && block.children) {
      count += countOpenUiCustomSlots(block.children);
    }
  }
  return count;
}

function collectOpenUiCustomSlots(blocks: readonly DocBlock[], out: Extract<DocBlock, { type: "custom" }>[]): void {
  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i]!;
    if (block.type === "custom" && block.name === OPENUI_FENCE_LANGUAGE) {
      out.push(block);
    } else if (block.type === "blockquote" || block.type === "details") {
      collectOpenUiCustomSlots(block.children, out);
    } else if (block.type === "list") {
      for (const item of block.items) collectOpenUiCustomSlots(item.children, out);
    } else if (block.type === "custom" && block.children) {
      collectOpenUiCustomSlots(block.children, out);
    }
  }
}

function countOpenUiFootnoteSlots(footnotes: readonly DocFootnote[] | undefined): number {
  if (!footnotes || footnotes.length === 0) return 0;
  let count = 0;
  for (let i = 0; i < footnotes.length; i++) {
    count += countOpenUiCustomSlots(footnotes[i]!.children);
  }
  return count;
}

function isMatchingNormalizedOpenUiSlot(
  block: DocBlock | undefined,
  occurrenceAttr: string,
  expectedAttrVal: string,
): block is Extract<DocBlock, { type: "custom" }> {
  if (!block || block.type !== "custom" || block.name !== OPENUI_FENCE_LANGUAGE) return false;
  if (
    block.text !== undefined ||
    block.data !== undefined ||
    block.children !== undefined ||
    block.content !== undefined
  ) {
    return false;
  }
  const attrs = block.attributes;
  if (!attrs) return false;
  const keys = Object.keys(attrs);
  return keys.length === 1 && keys[0] === occurrenceAttr && attrs[occurrenceAttr] === expectedAttrVal;
}

function sameBlockContainerShell(a: DocBlock, b: DocBlock): boolean {
  if (a.type !== b.type) return false;
  if (a.type === "blockquote" && b.type === "blockquote") {
    return a.alert === b.alert;
  }
  if (a.type === "details" && b.type === "details") {
    return a.open === b.open && a.summary === b.summary;
  }
  if (a.type === "list" && b.type === "list") {
    return a.ordered === b.ordered && a.start === b.start && a.loose === b.loose;
  }
  if (a.type === "custom" && b.type === "custom") {
    return (
      a.name === b.name &&
      a.text === b.text &&
      a.data === b.data &&
      a.content === b.content &&
      a.attributes === b.attributes
    );
  }
  return false;
}

function rewriteOpenUiBlocks<TBlock extends DocBlock>(
  blocks: readonly TBlock[],
  occurrenceAttr: string,
  nextAttrValue: () => string,
  prevBlocks?: readonly DocBlock[],
): TBlock[] {
  const out: TBlock[] = [];
  let matchesRaw = true;
  let matchesPrev = prevBlocks !== undefined && prevBlocks.length === blocks.length;

  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i]!;
    const prev = prevBlocks?.[i];
    let nextBlock: TBlock = block;

    if (block.type === "custom" && block.name === OPENUI_FENCE_LANGUAGE) {
      const attrVal = nextAttrValue();
      if (isMatchingNormalizedOpenUiSlot(prev, occurrenceAttr, attrVal)) {
        nextBlock = prev as TBlock;
      } else if (isMatchingNormalizedOpenUiSlot(block, occurrenceAttr, attrVal)) {
        nextBlock = block;
      } else {
        nextBlock = {
          type: "custom",
          name: OPENUI_FENCE_LANGUAGE,
          attributes: { [occurrenceAttr]: attrVal },
        } as TBlock;
      }
    } else if (block.type === "blockquote" || block.type === "details") {
      const prevChildren = prev && prev.type === block.type ? prev.children : undefined;
      const nextChildren = rewriteOpenUiBlocks(block.children, occurrenceAttr, nextAttrValue, prevChildren);
      if (nextChildren === block.children) {
        nextBlock = block;
      } else if (
        prev &&
        prev.type === block.type &&
        prev.children === nextChildren &&
        sameBlockContainerShell(block, prev)
      ) {
        nextBlock = prev as TBlock;
      } else {
        nextBlock = { ...block, children: nextChildren } as TBlock;
      }
    } else if (block.type === "list") {
      const prevItems = prev && prev.type === "list" ? prev.items : undefined;
      let itemsMatchRaw = true;
      let itemsMatchPrev = prevItems !== undefined && prevItems.length === block.items.length;
      const nextItems = block.items.map((item, idx) => {
        const prevItem = prevItems?.[idx];
        const nextChildren = rewriteOpenUiBlocks(item.children, occurrenceAttr, nextAttrValue, prevItem?.children);
        let nextItem = item;
        if (nextChildren !== item.children) {
          if (prevItem && prevItem.children === nextChildren && prevItem.checked === item.checked) {
            nextItem = prevItem;
          } else {
            nextItem = { ...item, children: nextChildren };
          }
        }
        if (nextItem !== item) itemsMatchRaw = false;
        if (nextItem !== prevItem) itemsMatchPrev = false;
        return nextItem;
      });
      if (itemsMatchRaw) {
        nextBlock = block;
      } else if (itemsMatchPrev && prev && prev.type === "list" && sameBlockContainerShell(block, prev)) {
        nextBlock = prev as TBlock;
      } else {
        nextBlock = { ...block, items: nextItems } as TBlock;
      }
    } else if (block.type === "custom" && block.children) {
      const prevChildren = prev && prev.type === "custom" && prev.name === block.name ? prev.children : undefined;
      const nextChildren = rewriteOpenUiBlocks(block.children, occurrenceAttr, nextAttrValue, prevChildren);
      if (nextChildren === block.children) {
        nextBlock = block;
      } else if (
        prev &&
        prev.type === "custom" &&
        prev.children === nextChildren &&
        sameBlockContainerShell(block, prev)
      ) {
        nextBlock = prev as TBlock;
      } else {
        nextBlock = { ...block, children: nextChildren } as TBlock;
      }
    }

    if (nextBlock !== block) matchesRaw = false;
    if (nextBlock !== prev) matchesPrev = false;
    out.push(nextBlock);
  }

  if (matchesPrev && prevBlocks) return prevBlocks as TBlock[];
  if (matchesRaw) return blocks as TBlock[];
  return out;
}

const alwaysUnmatchedSlotAttr = () => "-1";

function rewriteOpenUiFootnotesToUnmatched<TFootnote extends DocFootnote>(
  footnotes: readonly TFootnote[],
  occurrenceAttr: string,
  prevFootnotes?: readonly DocFootnote[],
): TFootnote[] {
  const out: TFootnote[] = [];
  let matchesRaw = true;
  let matchesPrev = prevFootnotes !== undefined && prevFootnotes.length === footnotes.length;

  for (let i = 0; i < footnotes.length; i++) {
    const fn = footnotes[i]!;
    const prevFn = prevFootnotes?.[i];
    const nextChildren = rewriteOpenUiBlocks(fn.children, occurrenceAttr, alwaysUnmatchedSlotAttr, prevFn?.children);
    let nextFn: TFootnote = fn;
    if (nextChildren !== fn.children) {
      if (prevFn && prevFn.children === nextChildren && prevFn.label === fn.label && prevFn.index === fn.index) {
        nextFn = prevFn as TFootnote;
      } else {
        nextFn = { ...fn, children: nextChildren };
      }
    }
    if (nextFn !== fn) matchesRaw = false;
    if (nextFn !== prevFn) matchesPrev = false;
    out.push(nextFn);
  }

  if (matchesPrev && prevFootnotes) return prevFootnotes as TFootnote[];
  if (matchesRaw) return footnotes as TFootnote[];
  return out;
}

/**
 * Unified strict sequential alignment and sourceless slot normalization for both streaming and
 * finalized Markdown documents:
 * - All `"openui"` custom blocks inside `doc.footnotes` unconditionally map to `"-1"` (never
 *   participating in body `slices` allocation).
 * - Body `"openui"` slots in `doc.blocks` are strictly verified 1:1 in document order against
 *   `slices` (allowing only a single trailing unclosed `pending` opener slice during streaming).
 *   Non-last slots may never bind to an unclosed slice; any count, `meta`, or `text` mismatch
 *   atomically rejects the entire body batch to `"-1"` (recoverable on the next valid streaming frame).
 * - Reuses unchanged block references from `options.prevBlocks` / `options.prevFootnotes` for
 *   minimal `<TextView>` churn.
 */
export function normalizeOpenUiDocument<TDoc extends MarkdownDocument>(
  doc: TDoc,
  occurrenceAttr: string,
  slices: readonly OpenUiFenceSlice[],
  options?: NormalizeOpenUiDocumentOptions,
): TDoc {
  const mainSlots: Extract<DocBlock, { type: "custom" }>[] = [];
  collectOpenUiCustomSlots(doc.blocks, mainSlots);
  const footnoteSlotCount = countOpenUiFootnoteSlots(doc.footnotes);
  if (mainSlots.length === 0 && footnoteSlotCount === 0) return doc;

  const streaming = options?.streaming === true;
  let expectedSlices: readonly OpenUiFenceSlice[] | null = null;
  if (mainSlots.length > 0) {
    if (!streaming) {
      if (mainSlots.length === slices.length) {
        expectedSlices = slices;
      }
    } else if (mainSlots.length === slices.length) {
      expectedSlices = slices;
    } else if (slices.length === mainSlots.length + 1) {
      const lastSlice = slices[slices.length - 1]!;
      if (!lastSlice.closed && lastSlice.version.kind === "pending") {
        expectedSlices = slices.slice(0, -1);
      }
    }
  }

  let assignedIndices: number[];
  if (mainSlots.length === 0) {
    assignedIndices = [];
  } else if (expectedSlices !== null) {
    let allValid = true;
    for (let i = 0; i < mainSlots.length; i++) {
      const slot = mainSlots[i]!;
      const slice = expectedSlices[i]!;
      const isLast = i === mainSlots.length - 1;
      if (!isLast && !slice.closed) {
        allValid = false;
        break;
      }
      const allowPartialClosingFence = isLast && streaming && !slice.closed;
      if (!matchesOpenUiBlockSlice(slot.text ?? "", slot.attributes?.meta, slice, allowPartialClosingFence)) {
        allValid = false;
        break;
      }
    }
    assignedIndices = allValid ? expectedSlices.map((s) => s.index) : mainSlots.map(() => -1);
  } else {
    assignedIndices = mainSlots.map(() => -1);
  }

  let bodyCursor = 0;
  const nextBlocks =
    mainSlots.length > 0
      ? rewriteOpenUiBlocks(
          doc.blocks,
          occurrenceAttr,
          () => String(assignedIndices[bodyCursor++]!),
          options?.prevBlocks,
        )
      : doc.blocks;
  const nextFootnotes =
    footnoteSlotCount > 0 && doc.footnotes
      ? rewriteOpenUiFootnotesToUnmatched(doc.footnotes, occurrenceAttr, options?.prevFootnotes)
      : doc.footnotes;

  if (nextBlocks === doc.blocks && nextFootnotes === doc.footnotes) return doc;
  return {
    ...doc,
    blocks: nextBlocks,
    ...(nextFootnotes !== undefined ? { footnotes: nextFootnotes } : {}),
  };
}

// ---------- Graded Event Verification & Degradation Predicates ----------

/**
 * Strict guard for `status` and `error` events: requires exact `blockId + instanceId + revision` match.
 */
export function isOpenUiDiagnosticEventAllowed(
  snapshot: OpenUiSnapshot,
  event: { readonly blockId?: unknown; readonly instanceId?: unknown; readonly revision?: unknown } | null | undefined,
): boolean {
  if (!event) return false;
  return (
    typeof event.blockId === "string" &&
    event.blockId === snapshot.blockId &&
    typeof event.instanceId === "number" &&
    event.instanceId === snapshot.instanceId &&
    typeof event.revision === "number" &&
    event.revision === snapshot.revision
  );
}

/**
 * Guard for `stateChange` events: verifies `blockId + instanceId` and `!readOnly && phase === "final"`.
 * Intentionally ignores `revision` so theme toggles or submit-lock updates never drop live slider drags.
 */
export function isOpenUiStateChangeEventAllowed(
  snapshot: OpenUiSnapshot,
  event: { readonly blockId?: unknown; readonly instanceId?: unknown } | null | undefined,
): boolean {
  if (!event || snapshot.readOnly || snapshot.phase !== "final") return false;
  return (
    typeof event.blockId === "string" &&
    event.blockId === snapshot.blockId &&
    typeof event.instanceId === "number" &&
    event.instanceId === snapshot.instanceId
  );
}

/**
 * Guard for `action` events (`submit` / `open_file` / `open_url`): verifies `blockId + instanceId + contentRevision`
 * plus live permissions (`!readOnly`, `phase === "final"`, and `canSubmit` for `"submit"`), without dropping valid
 * clicks due to theme changes.
 */
export function isOpenUiActionEventAllowed(
  snapshot: OpenUiSnapshot,
  event:
    | {
        readonly blockId?: unknown;
        readonly instanceId?: unknown;
        readonly contentRevision?: unknown;
        readonly type?: unknown;
      }
    | null
    | undefined,
): boolean {
  if (!event || snapshot.readOnly || snapshot.phase !== "final") return false;
  if (
    typeof event.blockId !== "string" ||
    event.blockId !== snapshot.blockId ||
    typeof event.instanceId !== "number" ||
    event.instanceId !== snapshot.instanceId ||
    typeof event.contentRevision !== "number" ||
    event.contentRevision !== snapshot.contentRevision
  ) {
    return false;
  }
  if (event.type === "submit" && !snapshot.canSubmit) {
    return false;
  }
  return true;
}

/**
 * Pure degradation predicate driven exclusively by native availability and explicit `status.state === "rejected"`,
 * completely decoupled from layout height and settle timers. Matches `(blockId, instanceId, contentRevision)` so
 * already-rejected blocks do not flash-remount on theme toggles.
 */
export function shouldOpenUiDegrade(
  snapshot: OpenUiSnapshot,
  nativeAvailable: boolean,
  acceptedStatus: OpenUiStatusCheckShape | null,
): boolean {
  if (!nativeAvailable) return true;
  if (!acceptedStatus) return false;
  if (
    acceptedStatus.blockId !== snapshot.blockId ||
    acceptedStatus.instanceId !== snapshot.instanceId ||
    acceptedStatus.contentRevision !== snapshot.contentRevision
  ) {
    return false;
  }
  return acceptedStatus.state === "rejected";
}

export type OpenUiBlockSourceKind = UiSubmittedActionSource;

/**
 * Builds a stable, content-independent ownership key for a mounted native OpenUI block:
 * `${threadId}\0${itemId}\0${source}\0${blockIndex}`.
 * Returns `null` when either `threadId` or `itemId` is missing/blank or contains NUL bytes
 * (anonymous surfaces keep state strictly view-local and never share cache entries).
 */
export function openUiBlockStateKey(
  threadId: string | undefined,
  itemId: string | undefined,
  source: OpenUiBlockSourceKind,
  blockIndex: number,
): string | null {
  const tid = threadId?.trim();
  const oid = itemId?.trim();
  if (!tid || !oid || tid.includes("\0") || oid.includes("\0")) return null;
  const safeIndex = Number.isFinite(blockIndex) ? Math.max(0, Math.floor(blockIndex)) : 0;
  return `${tid}\0${oid}\0${source}\0${safeIndex}`;
}

/**
 * Validates that an incoming serialized OpenUI state payload is a JSON object within byte budget.
 * Returns normalized string or `null` when empty/invalid/oversized.
 */
export function normalizeOpenUiStateJson(
  stateJson: unknown,
  maxBytes = OPENUI_BLOCK_STATE_MAX_ITEM_BYTES,
): string | null {
  if (typeof stateJson !== "string") return null;
  const trimmed = stateJson.trim();
  if (trimmed === "" || trimmed === "{}") return null;
  if (trimmed.length * 2 > maxBytes) return null;
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
    return trimmed;
  } catch {
    return null;
  }
}

export interface OpenUiBlockStateStoreOptions {
  readonly maxEntries?: number;
  readonly maxBytes?: number;
  readonly maxItemBytes?: number;
}

export interface OpenUiBlockStateStore {
  get(key: string | null): string | null;
  set(key: string | null, stateJson: string | null): boolean;
  delete(key: string | null): boolean;
  deleteThread(threadId: string): number;
  reset(liveThreadIds?: ReadonlySet<string>): void;
  clear(): void;
  size(): number;
  estimatedBytes(): number;
}

function isValidStoreKey(key: string | null | undefined): key is string {
  if (!key) return false;
  const firstSep = key.indexOf("\0");
  if (firstSep <= 0) return false;
  const secondSep = key.indexOf("\0", firstSep + 1);
  return secondSep > firstSep + 1;
}

function threadOfKey(key: string): string {
  const sep = key.indexOf("\0");
  return sep > 0 ? key.slice(0, sep) : "";
}

/** Creates an isolated bounded LRU cache for serialized native OpenUI block state JSON. */
export function createOpenUiBlockStateStore(options: OpenUiBlockStateStoreOptions = {}): OpenUiBlockStateStore {
  const maxEntries = Math.max(1, Math.floor(options.maxEntries ?? OPENUI_BLOCK_STATE_MAX_ENTRIES));
  const maxBytes = Math.max(1024, Math.floor(options.maxBytes ?? OPENUI_BLOCK_STATE_MAX_BYTES));
  const maxItemBytes = Math.max(
    256,
    Math.min(maxBytes, Math.floor(options.maxItemBytes ?? OPENUI_BLOCK_STATE_MAX_ITEM_BYTES)),
  );

  // Single source of truth: ByteBudgetLruCache owns eviction and `deleteWhere` filtering with zero stale key index (S2).
  const cache = new ByteBudgetLruCache<string>({ maxEntries, maxBytes, maxItemBytes });

  return {
    get(key) {
      if (!isValidStoreKey(key)) return null;
      return cache.get(key) ?? null;
    },
    set(key, stateJson) {
      if (!isValidStoreKey(key)) return false;
      const normalized = normalizeOpenUiStateJson(stateJson, maxItemBytes);
      if (normalized === null) {
        return cache.delete(key);
      }
      const bytes = 64 + key.length * 2 + normalized.length * 2;
      if (bytes > maxItemBytes) {
        return cache.delete(key);
      }
      cache.set(key, normalized, bytes);
      return true;
    },
    delete(key) {
      if (!isValidStoreKey(key)) return false;
      return cache.delete(key);
    },
    deleteThread(threadId) {
      if (!threadId) return 0;
      return cache.deleteWhere((key) => threadOfKey(key) === threadId);
    },
    reset(liveThreadIds) {
      if (!liveThreadIds) {
        cache.clear();
        return;
      }
      cache.deleteWhere((key) => !liveThreadIds.has(threadOfKey(key)));
    },
    clear() {
      cache.clear();
    },
    size() {
      return cache.size;
    },
    estimatedBytes() {
      return cache.totalBytes;
    },
  };
}

const defaultOpenUiBlockStateStore = createOpenUiBlockStateStore();

// Unsubmitted OpenUI form snapshots are already strictly bounded (64 entries / 1 MiB / 64 KiB per item LRU)
// and reclaimed on thread deletion, reset, and clear; omit `trim` so high/critical memory pressure never drops user input.
registerManagedCache({
  name: "openUi.state",
  estimatedBytes: () => defaultOpenUiBlockStateStore.estimatedBytes(),
  onThreadDeleted: (threadId) => defaultOpenUiBlockStateStore.deleteThread(threadId),
  onReset: (liveThreadIds) => defaultOpenUiBlockStateStore.reset(liveThreadIds),
  onClear: () => defaultOpenUiBlockStateStore.clear(),
});

export function loadOpenUiBlockState(key: string | null): string | null {
  return defaultOpenUiBlockStateStore.get(key);
}

export function saveOpenUiBlockState(key: string | null, stateJson: string | null): boolean {
  return defaultOpenUiBlockStateStore.set(key, stateJson);
}

export function deleteOpenUiBlockState(key: string | null): boolean {
  return defaultOpenUiBlockStateStore.delete(key);
}
