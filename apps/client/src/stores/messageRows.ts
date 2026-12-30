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
import { foldEpisodesWithMeta } from "./episodes.ts";
import { currentLocale } from "./i18n.ts";
import { patchLiveActivityPreviewReasoning } from "./liveActivity.ts";
import type { AppLocale } from "./locale.ts";
import type { ToolLabelOptions } from "./toolDisplay.ts";
import { groupTools, toolCallCounts, toolsSummary } from "./toolGroups.ts";
import { analyzeTurnSemantics } from "./turnSemantics.ts";

export type RowSplice = readonly [at: number, removed: number, inserted: number];

const SNAPSHOT_ID = Symbol("MessageRowSnapshotId");
const SNAPSHOT_META = Symbol("MessageRowSnapshotMeta");

interface SnapshotMeta {
  readonly threadId: string;
  readonly locale: AppLocale;
}

/**
 * Immutable indexed row snapshot compatible with NSH 0.10.0 `ReadonlyListSource<ConversationRow>`.
 * Stores only the prior snapshot's identity symbol and `(threadId, locale)` scope (never a strong parent
 * reference chain) so old streaming snapshots are garbage-collected immediately while skipped or
 * cache-rebuilt snapshots from the same thread/locale can still reconcile incrementally without clearing
 * NSH's measured row heights.
 */
export interface MessageRowSnapshot {
  readonly [SNAPSHOT_ID]: symbol;
  readonly [SNAPSHOT_META]: SnapshotMeta | null;
  readonly rows: readonly ConversationRow[];
  readonly length: number;
  at(index: number): ConversationRow;
  spliceFrom(
    previous: readonly ConversationRow[] | { readonly length: number; at(index: number): ConversationRow },
  ): RowSplice | undefined;
}

function createRowSnapshot(
  rows: readonly ConversationRow[],
  meta: SnapshotMeta | null,
  expectedParentId: symbol | null,
  span: RowSplice | undefined,
): MessageRowSnapshot {
  const id = Symbol("rows");
  return {
    [SNAPSHOT_ID]: id,
    [SNAPSHOT_META]: meta,
    rows,
    get length() {
      return rows.length;
    },
    at(index: number) {
      return rows[index]!;
    },
    spliceFrom(previous) {
      if (typeof previous !== "object" || previous === null || !(SNAPSHOT_ID in previous)) {
        return undefined;
      }
      const prev = previous as MessageRowSnapshot;
      if (prev[SNAPSHOT_ID] === id) return NOOP_SPLICE;
      if (expectedParentId !== null && prev[SNAPSHOT_ID] === expectedParentId) {
        return span;
      }
      const prevMeta = prev[SNAPSHOT_META];
      if (
        meta === null ||
        prevMeta === null ||
        prevMeta.threadId !== meta.threadId ||
        prevMeta.locale !== meta.locale
      ) {
        return undefined;
      }
      return reconcileRowRebuild(prev.rows, rows);
    },
  };
}

export const EMPTY_ROW_SNAPSHOT: MessageRowSnapshot = createRowSnapshot([], null, null, undefined);

const NOOP_SPLICE: RowSplice = [0, 0, 0];

/**
 * Computes structural prefix/suffix splice against `prev` strictly by stable `row.key` so `loadOlder()`
 * head-prepend anchoring and O(1) structural diffs stay intact even while tail rows stream.
 */
function reconcileRowRebuild(
  prev: readonly ConversationRow[],
  next: readonly ConversationRow[],
): RowSplice | undefined {
  if (prev.length === 0 || next.length === 0) return undefined;

  let prefix = 0;
  const maxPrefix = Math.min(prev.length, next.length);
  while (prefix < maxPrefix && prev[prefix]!.key === next[prefix]!.key) prefix++;

  let suffix = 0;
  const maxSuffix = Math.min(prev.length - prefix, next.length - prefix);
  while (suffix < maxSuffix && prev[prev.length - 1 - suffix]!.key === next[next.length - 1 - suffix]!.key) {
    suffix++;
  }

  const removed = prev.length - prefix - suffix;
  const inserted = next.length - prefix - suffix;
  if (removed === 0 && inserted === 0) return NOOP_SPLICE;
  if (prefix === 0 && suffix === 0) return undefined;
  return [prefix, removed, inserted] as const;
}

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
 * A memo of row snapshots (`ReadonlyListSource<ConversationRow>` + exact `spliceFrom` spans):
 * - Streaming `patch()` frames emit a new snapshot with `[0, 0, 0]` (zero structural diff; NSH refreshes only
 *   bound cells whose row reference changed) and reuse the prior snapshot when nothing changed.
 * - Full rebuilds compute structural splices by stable `row.key` (keeping `loadOlder()` head-prepend anchors intact
 *   even while a tail `live` row or `episode` is streaming) while refreshing changed rows in place.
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
    const meta: SnapshotMeta = { threadId, locale };
    const prev = last && last.threadId === threadId && last.locale === locale ? last : null;
    if (prev && prev.shape === shape && sameDeps(prev.deps, deps)) {
      if (!shape) return prev.snapshot;
      const patched = patch(prev.snapshot.rows, prev.where, effectiveLive, threadId, prev.labelOptions);
      if (!patched.changed) return prev.snapshot;
      const snapshot = createRowSnapshot(patched.rows, meta, prev.snapshot[SNAPSHOT_ID], NOOP_SPLICE);
      last = { ...prev, snapshot };
      return snapshot;
    }
    const builtInputs = inputs();
    const rows = buildRows(builtInputs, effectiveLive);
    const where = slots(rows);
    const span = prev ? reconcileRowRebuild(prev.snapshot.rows, rows) : undefined;
    const snapshot =
      rows.length === 0
        ? EMPTY_ROW_SNAPSHOT
        : createRowSnapshot(rows, meta, prev ? prev.snapshot[SNAPSHOT_ID] : null, span);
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
        // Keep the per-pane/thread source memo across state updates so `spliceFrom` links appends & prepends.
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

/** The newest created/followed-up delegation key inside a delegation wave row (chronological order, unaffected by status reordering). */
function lastDelegationKey(row: ConversationRow): string | null {
  if (row.kind !== "delegations" || row.delegations.length === 0) return null;
  for (let i = row.delegations.length - 1; i >= 0; i--) {
    const entry = row.delegations[i]!;
    if (entry.key.startsWith("task:") || entry.key.startsWith("followup:")) return entry.key;
  }
  return null;
}

/**
 * Where the end of the conversation is, to tell what comes after it from what loads before it: the last message
 * (including a newly created delegation inside a delegation wave), else (none loaded: a long turn's last page may
 * hold only its calls) the conversation's last row.
 */
export function endMark(rows: readonly ConversationRow[]): { message: string | null; row: string | null } {
  let message: string | null = null;
  let row: string | null = null;
  for (let i = rows.length - 1; i >= 0 && (message === null || row === null); i--) {
    const r = rows[i]!;
    if (row === null && !after(r)) row = r.key;
    if (message === null) {
      if (isMessage(r)) message = r.key;
      else {
        const delegated = lastDelegationKey(r);
        if (delegated !== null) message = delegated;
      }
    }
  }
  return { message, row };
}

function keyPosition(rows: readonly ConversationRow[], key: string): { row: number; sub: number } | null {
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i]!;
    if (r.key === key) return { row: i, sub: -1 };
    if (r.kind === "delegations") {
      const sub = r.delegations.findIndex((d) => d.key === key);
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
export function newMessageSince(rows: readonly ConversationRow[], before: ReturnType<typeof endMark> | null): boolean {
  if (!before) return false;
  const now = endMark(rows).message;
  if (now === null || now === before.message) return false;
  const anchor = before.message ?? before.row;
  if (anchor === null) return false;
  const anchorPos = keyPosition(rows, anchor);
  const nowPos = keyPosition(rows, now);
  if (!anchorPos || !nowPos) return false;
  return anchorPos.row < nowPos.row || (anchorPos.row === nowPos.row && anchorPos.sub < nowPos.sub);
}
