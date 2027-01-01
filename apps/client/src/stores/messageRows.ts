// The message stream's rows (`MessageList`), made once per change of what they are built from and, while only
// streamed text changes (every frame of a reply), patched: the streaming rows take the new text and the rest stay as
// they were. Built in full every frame, a long loaded history costs the frame more than it has (QuickJS: 2000 items
// about 6 ms, 4000 about 14 ms). Pure (no NSH imports) so node:test can cover it.
import type { LiveItem, QueueEntry, RuntimeRequestRecord, Task } from "@suco/protocol/client";
import {
  attachEnds,
  type ConversationEntry,
  type ConversationRow,
  type ConversationState,
  conversationRowsWithEvidence,
  hasAssistantContent,
  orderedEntries,
  queueRows,
  rowContainsKey,
} from "./conversation.ts";
import { groupActivities } from "./activityGroups.ts";
import { type DerivedEmbeddedImagesLookup, foldEpisodesWithMeta } from "./episodes.ts";
import { currentLocale } from "./i18n.ts";
import { patchLiveActivityPreviewReasoning } from "./liveActivity.ts";
import type { AppLocale } from "./locale.ts";
import type { ToolLabelOptions } from "./toolDisplay.ts";
import { groupTools, toolCallCounts, toolsSummary } from "./toolGroups.ts";
import { analyzeTurnSemantics } from "./turnSemantics.ts";

/**
 * Immutable row snapshot returned by `createRowSourceMemo()`.
 * Exposes `rows` for NSH array + `keyExtractor` diffing alongside `length` and `at(index)` for
 * `RowSlice` consumers such as `collectPrefetchMarkdown`.
 */
export interface MessageRowSnapshot {
  readonly rows: readonly ConversationRow[];
  readonly length: number;
  at(index: number): ConversationRow;
}

function createRowSnapshot(rows: readonly ConversationRow[]): MessageRowSnapshot {
  return {
    rows,
    length: rows.length,
    at(index: number) {
      return rows[index]!;
    },
  };
}

export const EMPTY_ROW_SNAPSHOT: MessageRowSnapshot = createRowSnapshot([]);

/** What the rows are built from, besides the streamed text. */
export interface RowInputs {
  state: ConversationState;
  entries: readonly ConversationEntry[];
  tasks: readonly Task[];
  /** The thread's requests still waiting, loaded or not. */
  pending: readonly RuntimeRequestRecord[];
  /** `/clear` sent and nothing since: the divider shows where the next message will start. */
  clearPending: boolean;
  queue: readonly QueueEntry[];
  /** Optional display label hooks (e.g. model names) forwarded into live activity projections. */
  labelOptions?: ToolLabelOptions;
  /** Optional UI-side lookup of images promoted to inline groups in finalized assistant replies. */
  derivedEmbeddedImages?: DerivedEmbeddedImagesLookup;
}

/** The rows in full: the conversation's, the row for the model at work, the divider and what waits to run. */
export function buildRows(inputs: RowInputs, live: Iterable<LiveItem>): ConversationRow[] {
  const detached = inputs.state.hasNewer === true;
  const effectiveLive: Iterable<LiveItem> = detached ? [] : live;
  const newestOrdinal =
    detached && inputs.entries.length > 0 ? inputs.entries[inputs.entries.length - 1]!.ordinal : null;
  const effectiveTasks = detached
    ? newestOrdinal === null
      ? []
      : inputs.tasks.filter((task) => task.ordinal <= newestOrdinal)
    : inputs.tasks;
  const effectivePending = detached
    ? inputs.pending.filter((request) => inputs.state.requests.has(request.id))
    : inputs.pending;
  const { rows: all, hiddenActivity } = conversationRowsWithEvidence(
    inputs.state,
    effectiveLive,
    inputs.entries,
    effectiveTasks,
  );
  const semantics = analyzeTurnSemantics(all, inputs.state, effectivePending, hiddenActivity);
  const grouped = groupTools(groupActivities(attachEnds(all, semantics), inputs.state, effectivePending));
  const { rows: shown, needsThinkingTurn } = foldEpisodesWithMeta(
    grouped,
    inputs.state,
    effectiveTasks,
    effectivePending,
    {
      labelOptions: inputs.labelOptions,
      semantics,
      derivedEmbeddedImages: inputs.derivedEmbeddedImages,
    },
  );
  // Only the enclosing fold may request these bodies. Use actual member IDs:
  // a turn can contain several folds separated by delegations or approvals.
  const runs = inputs.state.historyWorkRuns;
  if (runs?.length) {
    for (const row of shown) {
      if (row.kind !== "episode" && row.kind !== "tools") continue;
      const keys = new Set(row.kind === "episode" ? row.innerKeys : row.rows.map((inner) => inner.key));
      const owned = runs.filter((run) => keys.has(run.firstId) && keys.has(run.lastId));
      if (owned.length === 0) continue;
      row.historyWorkRuns = owned;
      if (row.kind === "tools") {
        const calls = row.rows.flatMap((inner) => {
          const item = inner.item;
          return item.kind === "tool_call" && toolCallCounts({ ...inner, item }) ? [item.tool] : [];
        });
        row.summary = toolsSummary(
          calls,
          owned.reduce((count, run) => count + run.toolCount - 2, 0),
        );
      }
    }
  }
  if (detached) return shown;
  // Always last when there is anything (empty when nothing is at work): the end the list follows keeps its rows.
  if (all.length > 0) shown.push({ kind: "thinking", key: "thinking", turn: needsThinkingTurn });
  if (inputs.clearPending) shown.push({ kind: "divider", key: "divider:next" });
  // What waits to run comes last, where it will run.
  shown.push(...queueRows(inputs.queue));
  return shown;
}

/**
 * Which live items of the thread there are and how they show: rows are built anew when this changes (a reply starts,
 * its text is recorded, a tool's output starts), patched while it does not.
 */
export function liveShape(state: ConversationState, live: readonly LiveItem[]): string {
  let shape = "";
  for (const item of live) {
    if (item.threadId !== state.threadId) continue;
    const recorded = state.items.get(item.itemId);
    // A recorded item shows its live text only while it has no recorded content (`conversationRows`, R2-M1).
    const shows =
      recorded === undefined
        ? "new"
        : recorded.kind === "assistant_message"
          ? !hasAssistantContent(recorded)
          : "text" in recorded
            ? recorded.text === ""
            : recorded.kind;
    shape += `${item.kind}:${item.itemId}:${item.turnId}:${shows}:${item.phase ?? ""}|`;
  }
  return shape;
}

/** Where a row with live text is: its position, and inside a tool fold or episode its step index. */
type Slot = { at: number; inFold?: number; inEpisode?: number };

function slots(rows: readonly ConversationRow[]): Map<string, Slot> {
  const out = new Map<string, Slot>();
  rows.forEach((row, at) => {
    if (row.kind === "live") out.set(row.key, { at });
    else if (row.kind === "item" && row.item.kind === "tool_call") out.set(row.key, { at });
    else if (row.kind === "tools") row.rows.forEach((inner, inFold) => out.set(inner.key, { at, inFold }));
    else if (row.kind === "episode") {
      row.steps.forEach((step, inEpisode) => {
        if (step.kind === "tool" || step.kind === "live_reasoning") {
          out.set(step.key, { at, inEpisode });
        }
      });
    }
  });
  return out;
}

/** `rows` with the streamed text of `live`: what `buildRows` gives for the same inputs, when the shape is the same. */
function patch(
  rows: readonly ConversationRow[],
  where: Map<string, Slot>,
  live: readonly LiveItem[],
  threadId: string,
  labelOptions?: ToolLabelOptions,
): { rows: ConversationRow[]; changed: boolean } {
  let out: ConversationRow[] | null = null;
  const setAt = (index: number, next: ConversationRow) => {
    out ??= rows.slice();
    out[index] = next;
  };
  for (const item of live) {
    if (item.threadId !== threadId) continue;
    const slot = where.get(item.itemId);
    if (!slot) continue;
    const row = (out ?? rows)[slot.at]!;
    if (slot.inEpisode !== undefined) {
      if (row.kind !== "episode") continue;
      const step = row.steps[slot.inEpisode]!;
      if (step.kind === "tool" && item.kind === "tool_output") {
        if (step.liveOutput === item.text) continue;
        const steps = row.steps.slice();
        steps[slot.inEpisode] = { ...step, liveOutput: item.text };
        setAt(slot.at, { ...row, steps });
      } else if (step.kind === "live_reasoning" && item.kind === "reasoning") {
        const steps = row.steps.slice();
        steps[slot.inEpisode] = { ...step, live: item };
        // Only patch the temporary reasoning preview entry; never overwrite the stable episode header (`summary` / `headline`).
        const liveActivity = row.live
          ? patchLiveActivityPreviewReasoning(row.liveActivity, step.key, item.text, steps, labelOptions)
          : row.liveActivity;
        setAt(slot.at, liveActivity === row.liveActivity ? { ...row, steps } : { ...row, liveActivity, steps });
      }
    } else if (slot.inFold !== undefined) {
      if (row.kind !== "tools" || item.kind !== "tool_output") continue;
      const inner = row.rows[slot.inFold]!;
      if (inner.liveOutput === item.text) continue;
      const folded = row.rows.slice();
      folded[slot.inFold] = { ...inner, liveOutput: item.text };
      setAt(slot.at, { ...row, rows: folded });
    } else if (row.kind === "live" && item.kind !== "tool_output") {
      // A new row each time: the live item is the same object, its text grown in place (`stores/host.ts`).
      setAt(slot.at, { ...row, live: item });
    } else if (row.kind === "item" && item.kind === "tool_output" && row.liveOutput !== item.text) {
      setAt(slot.at, { ...row, liveOutput: item.text });
    }
  }
  return out ? { rows: out, changed: true } : { rows: rows as ConversationRow[], changed: false };
}

/**
 * A memo of immutable row snapshots:
 * - Streaming `patch()` frames reuse unchanged row references (fresh objects only for streaming rows whose text
 *   grew) and return the prior snapshot when nothing changed.
 * - Full rebuilds run only when dependencies, thread, locale, or live shape change; `<List each={rows()}>` with
 *   `keyExtractor={(row) => row.key}` reconciles overlapping rows natively.
 */
export function createRowSourceMemo() {
  let last: {
    deps: readonly unknown[];
    threadId: string;
    shape: string;
    locale: AppLocale;
    snapshot: MessageRowSnapshot;
    where: Map<string, Slot>;
    labelOptions?: ToolLabelOptions;
  } | null = null;
  return (
    deps: readonly unknown[],
    state: ConversationState,
    inputs: () => RowInputs,
    live: readonly LiveItem[],
  ): MessageRowSnapshot => {
    const threadId = state.threadId;
    const detached = state.hasNewer === true;
    const effectiveLive = detached ? [] : live;
    const shape = detached ? "" : liveShape(state, effectiveLive);
    const locale = currentLocale();
    const prev = last && last.threadId === threadId && last.locale === locale ? last : null;
    if (prev && prev.shape === shape && sameDeps(prev.deps, deps)) {
      if (!shape) return prev.snapshot;
      const patched = patch(prev.snapshot.rows, prev.where, effectiveLive, threadId, prev.labelOptions);
      if (!patched.changed) return prev.snapshot;
      const snapshot = createRowSnapshot(patched.rows);
      last = { ...prev, snapshot };
      return snapshot;
    }
    const builtInputs = inputs();
    const rows = buildRows(builtInputs, effectiveLive);
    const where = slots(rows);
    const snapshot = rows.length === 0 ? EMPTY_ROW_SNAPSHOT : createRowSnapshot(rows);
    last = { deps, threadId, shape, locale, snapshot, where, labelOptions: builtInputs.labelOptions };
    return snapshot;
  };
}

/** Keep only recent conversations between native List mounts. History snapshots are immutable. */
export function createMessageRowCache(capacity = 6) {
  const recent = new Map<
    string,
    {
      state: ConversationState;
      entries: ConversationEntry[];
      source: ReturnType<typeof createRowSourceMemo>;
    }
  >();
  return {
    get(state: ConversationState, cacheKey = state.threadId) {
      let entry = recent.get(cacheKey);
      if (!entry) {
        entry = {
          state,
          entries: orderedEntries(state),
          source: createRowSourceMemo(),
        };
      } else if (entry.state !== state) {
        // Reuse the per-pane/thread memo closure across state updates.
        entry = { state, entries: orderedEntries(state), source: entry.source };
      }
      recent.delete(cacheKey);
      recent.set(cacheKey, entry);
      if (recent.size > capacity) recent.delete(recent.keys().next().value!);
      return entry;
    },
    size: () => recent.size,
    trim(maxEntries: number) {
      const limit = Math.max(0, Math.floor(maxEntries));
      while (recent.size > limit) {
        const oldest = recent.keys().next().value;
        if (oldest === undefined) break;
        recent.delete(oldest);
      }
    },
    releasePane: (key: string) => recent.delete(key),
    forget: (id: string) => {
      let removed = false;
      for (const [key, entry] of recent) {
        if (entry.state.threadId === id) {
          recent.delete(key);
          removed = true;
        }
      }
      return removed;
    },
    clear: () => recent.clear(),
  };
}

const sameDeps = (a: readonly unknown[], b: readonly unknown[]) =>
  a.length === b.length && a.every((value, i) => value === b[i]);

/** A row that is a message of its own, for "something new" while the user reads further up. */
export const isMessage = (row: ConversationRow): boolean =>
  (row.kind === "item" && (row.item.kind === "user_message" || row.item.kind === "assistant_message")) ||
  (row.kind === "live" && row.live.kind === "assistant_message") ||
  row.kind === "task" ||
  row.kind === "request" ||
  row.kind === "checklistSnapshot";

/** Rows after the conversation's own: the row for the model at work, the divider and what waits in the queue. */
const after = (row: ConversationRow) =>
  row.kind === "thinking" ||
  row.kind === "waiting" ||
  row.kind === "queued" ||
  row.kind === "queueHeld" ||
  row.key === "divider:next";

export type EndMark = { readonly message: string | null; readonly row: string | null };

/**
 * Where the end of the conversation is, to tell what comes after it from what loads before it: the last message
 * (including a newly created delegation inside a delegation wave), else (none loaded: a long turn's last page may
 * hold only its calls) the conversation's last row.
 */
export function endMark(rows: readonly ConversationRow[]): EndMark {
  let message: string | null = null;
  let row: string | null = null;
  for (let i = rows.length - 1; i >= 0 && (message === null || row === null); i--) {
    const r = rows[i]!;
    if (row === null && !after(r)) row = r.key;
    if (message === null) {
      if (isMessage(r)) message = r.key;
      else if (r.kind === "delegations") message = r.sources.at(-1)?.key ?? null;
    }
  }
  return { message, row };
}

function keyPosition(rows: readonly ConversationRow[], key: string): { row: number; sub: number } | null {
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i]!;
    if (r.key === key) return { row: i, sub: -1 };
    if (r.kind === "delegations") {
      const sub = r.sources.findIndex((source) => source.key === key);
      if (sub >= 0) return { row: i, sub };
    }
    if (rowContainsKey(r, key)) return { row: i, sub: -1 };
  }
  return null;
}

/**
 * Whether a message came at the end since `before` (the end as it was): the last message now is another one, after
 * the one there was, or after the last row there was when no message was loaded. Older pages loading above never
 * count; nor does the first load (nothing before).
 */
export function newMessageSince(rows: readonly ConversationRow[], before: EndMark | null, current?: EndMark): boolean {
  if (!before) return false;
  const now = (current ?? endMark(rows)).message;
  if (now === null || now === before.message) return false;
  const anchor = before.message ?? before.row;
  if (anchor === null) return false;
  const anchorPos = keyPosition(rows, anchor);
  const nowPos = keyPosition(rows, now);
  if (!anchorPos || !nowPos) return false;
  return anchorPos.row < nowPos.row || (anchorPos.row === nowPos.row && anchorPos.sub < nowPos.sub);
}
