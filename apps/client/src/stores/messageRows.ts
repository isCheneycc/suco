// The message stream's rows (`MessageList`), made once per change of what they are built from and, while only
// streamed text changes (every frame of a reply), patched: the streaming rows take the new text and the rest stay as
// they were. Built in full every frame, a long loaded history costs the frame more than it has (QuickJS: 2000 items
// about 6 ms, 4000 about 14 ms). Pure (no NSH imports) so node:test can cover it.
import type { LiveItem, QueueEntry, RuntimeRequestRecord, Task } from "@suco/protocol";
import {
  attachEnds,
  type ConversationEntry,
  type ConversationRow,
  type ConversationState,
  conversationRows,
  orderedEntries,
  queueRows,
  rowContainsKey,
  thinkingTurn,
  toolRunning,
} from "./conversation.ts";
import { foldEpisodes, liveReasoningLabel } from "./episodes.ts";
import { currentLocale } from "./i18n.ts";
import type { AppLocale } from "./locale.ts";
import { groupTools } from "./toolGroups.ts";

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
}

/** The rows in full: the conversation's, the row for the model at work, the divider and what waits to run. */
export function buildRows(inputs: RowInputs, live: Iterable<LiveItem>): ConversationRow[] {
  const all = conversationRows(inputs.state, live, inputs.entries, inputs.tasks);
  const thinking = thinkingTurn(inputs.state, all, inputs.pending);
  const grouped = groupTools(attachEnds(all));
  const shown = foldEpisodes(grouped, inputs.state, inputs.tasks, inputs.pending);
  const liveEpisodeShown = shown.some((r) => r.kind === "episode" && r.live);
  // Always last when there is anything (empty when nothing is at work): the end the list follows keeps its rows.
  if (all.length > 0) shown.push({ kind: "thinking", key: "thinking", turn: liveEpisodeShown ? null : thinking });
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
    // A recorded item shows its live text only while its own text is empty (`conversationRows`).
    const shows = recorded === undefined ? "new" : "text" in recorded ? recorded.text === "" : recorded.kind;
    shape += `${item.kind}:${item.itemId}:${item.turnId}:${shows}:${item.phase ?? ""}|`;
  }
  return shape;
}

/** Where a row with live text is: its position, and inside a tool fold or episode its step index. */
type Slot = { at: number; inFold?: number; inEpisode?: number; updatesSummary?: boolean };

function slots(rows: readonly ConversationRow[]): Map<string, Slot> {
  const out = new Map<string, Slot>();
  rows.forEach((row, at) => {
    if (row.kind === "live") out.set(row.key, { at });
    else if (row.kind === "item" && row.item.kind === "tool_call") out.set(row.key, { at });
    else if (row.kind === "tools") row.rows.forEach((inner, inFold) => out.set(inner.key, { at, inFold }));
    else if (row.kind === "episode") {
      const hasRunningTool = row.steps.some((s) => s.kind === "tool" && toolRunning(s.item, s.approval));
      let lastReasoningIdx = -1;
      for (let i = row.steps.length - 1; i >= 0; i--) {
        if (row.steps[i]!.kind === "live_reasoning") {
          lastReasoningIdx = i;
          break;
        }
      }
      row.steps.forEach((step, inEpisode) => {
        if (step.kind === "tool") {
          out.set(step.key, { at, inEpisode });
        } else if (step.kind === "live_reasoning") {
          const updatesSummary =
            row.live &&
            !hasRunningTool &&
            inEpisode === lastReasoningIdx &&
            row.summary === liveReasoningLabel(step.live.text);
          out.set(step.key, { at, inEpisode, updatesSummary });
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
) {
  const out = rows.slice();
  for (const item of live) {
    if (item.threadId !== threadId) continue;
    const slot = where.get(item.itemId);
    if (!slot) continue;
    const row = out[slot.at]!;
    if (slot.inEpisode !== undefined) {
      if (row.kind !== "episode") continue;
      const step = row.steps[slot.inEpisode]!;
      if (step.kind === "tool" && item.kind === "tool_output") {
        if (step.liveOutput === item.text) continue;
        const steps = row.steps.slice();
        steps[slot.inEpisode] = { ...step, liveOutput: item.text };
        out[slot.at] = { ...row, steps };
      } else if (step.kind === "live_reasoning" && item.kind === "reasoning") {
        const steps = row.steps.slice();
        steps[slot.inEpisode] = { ...step, live: item };
        const summary = slot.updatesSummary ? liveReasoningLabel(item.text) : row.summary;
        out[slot.at] = { ...row, summary, steps };
      }
    } else if (slot.inFold !== undefined) {
      if (row.kind !== "tools" || item.kind !== "tool_output") continue;
      const inner = row.rows[slot.inFold]!;
      if (inner.liveOutput === item.text) continue;
      const folded = row.rows.slice();
      folded[slot.inFold] = { ...inner, liveOutput: item.text };
      out[slot.at] = { ...row, rows: folded };
    } else if (row.kind === "live" && item.kind !== "tool_output") {
      // A new row each time: the live item is the same object, its text grown in place (`stores/host.ts`).
      out[slot.at] = { ...row, live: item };
    } else if (row.kind === "item" && item.kind === "tool_output" && row.liveOutput !== item.text) {
      out[slot.at] = { ...row, liveOutput: item.text };
    }
  }
  return out;
}

/**
 * A memo of the rows: `deps` are what the inputs come from (compared by identity: the conversation's state, its
 * entries, the orchestration state the tasks, requests and queue are read from); `inputs` is called only when they
 * or the live shape change.
 */
export function createRowMemo() {
  let last: {
    deps: readonly unknown[];
    shape: string;
    locale: AppLocale;
    rows: ConversationRow[];
    where: Map<string, Slot>;
  } | null = null;
  return (
    deps: readonly unknown[],
    state: ConversationState,
    inputs: () => RowInputs,
    live: readonly LiveItem[],
  ): ConversationRow[] => {
    const shape = liveShape(state, live);
    const locale = currentLocale();
    if (last && last.shape === shape && last.locale === locale && sameDeps(last.deps, deps)) {
      if (!shape) return last.rows;
      const rows = patch(last.rows, last.where, live, state.threadId);
      last = { ...last, rows };
      return rows;
    }
    const rows = buildRows(inputs(), live);
    last = { deps, shape, locale, rows, where: slots(rows) };
    return rows;
  };
}

/** Keep only recent conversations between native List mounts. History snapshots are immutable. */
export function createMessageRowCache(capacity = 6) {
  const recent = new Map<
    string,
    { state: ConversationState; entries: ConversationEntry[]; memo: ReturnType<typeof createRowMemo> }
  >();
  return {
    get(state: ConversationState) {
      const id = state.threadId;
      let entry = recent.get(id);
      if (entry?.state !== state) entry = { state, entries: orderedEntries(state), memo: createRowMemo() };
      recent.delete(id);
      recent.set(id, entry);
      if (recent.size > capacity) recent.delete(recent.keys().next().value!);
      return entry;
    },
    forget: (id: string) => recent.delete(id),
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

/**
 * Where the end of the conversation is, to tell what comes after it from what loads before it: the last message,
 * else (none loaded: a long turn's last page may hold only its calls) the conversation's last row.
 */
export function endMark(rows: readonly ConversationRow[]): { message: string | null; row: string | null } {
  let message: string | null = null;
  let row: string | null = null;
  for (let i = rows.length - 1; i >= 0 && (message === null || row === null); i--) {
    const r = rows[i]!;
    if (row === null && !after(r)) row = r.key;
    if (message === null && isMessage(r)) message = r.key;
  }
  return { message, row };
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
  const at = rows.findIndex((r) => rowContainsKey(r, anchor));
  return at >= 0 && at < rows.findIndex((r) => r.key === now);
}
