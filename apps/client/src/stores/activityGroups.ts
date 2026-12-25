// Project contiguous tool activity before ordinary tool folds can absorb its image-less calls.
// Only the ordered item stream determines membership. Live deltas never change the visible step text.
import type { Item, RuntimeRequestRecord } from "@suco/protocol/client";
import type { ConversationRow, ConversationState } from "./conversation.ts";
import { tr, trPlural } from "./i18n.ts";
import { isPendingBlockingRequest } from "./requestSpecs.ts";
import { isComputerUse, toolLabel } from "./toolDisplay.ts";
import { callStatus } from "./toolGroups.ts";

type Call = Extract<Item, { kind: "tool_call" }>;
type CallRow = Extract<ConversationRow, { kind: "item" }> & { item: Call };

function isActivityCall(row: ConversationRow): row is CallRow {
  return row.kind === "item" && row.item.kind === "tool_call" && isComputerUse(row.item.tool);
}

function computerApproval({ request }: RuntimeRequestRecord) {
  // Codex can ask for a nested operation (e.g. get_app_state) under a different name than js.
  return request.kind === "tool_approval" && request.tool.kind === "mcp" && request.tool.server === "cua_repl";
}

function deliveredApproval(record: RuntimeRequestRecord) {
  return record.status === "answered" && record.answer?.kind === "approve" && record.deliveryStatus === "delivered";
}

function bridgesActivity(row: ConversationRow, turnId: string) {
  if (row.kind === "request") {
    return row.request.turnId === turnId && computerApproval(row.request) && deliveredApproval(row.request);
  }
  return (
    (row.kind === "item" && row.item.kind === "reasoning" && row.item.turnId === turnId) ||
    (row.kind === "live" && row.live.kind === "reasoning" && row.live.turnId === turnId)
  );
}

export function groupActivities(
  rows: readonly ConversationRow[],
  state: ConversationState,
  pending: readonly RuntimeRequestRecord[],
): readonly ConversationRow[] {
  if (!rows.some(isActivityCall)) return rows;
  const blocked = new Set<string>();
  const awaitingApproval = new Set<string>();
  for (const r of [...state.requests.values(), ...pending]) {
    if (r.turnId === null || !isPendingBlockingRequest(r)) continue;
    blocked.add(r.turnId);
    if (computerApproval(r)) awaitingApproval.add(r.turnId);
  }
  const out: ConversationRow[] = [];
  for (let i = 0; i < rows.length;) {
    const first = rows[i]!;
    if (!isActivityCall(first)) {
      out.push(first);
      i++;
      continue;
    }
    const { turnId } = first.item;
    const calls: Call[] = [];
    let cursor = i;
    let last = i;
    let running = false;
    while (cursor < rows.length) {
      const row = rows[cursor]!;
      if (bridgesActivity(row, turnId)) {
        cursor++;
        continue;
      }
      if (!isActivityCall(row) || row.item.turnId !== turnId) break;
      // Same-name decisions may have already been attached to the tool by conversationRows.
      if (row.approval && !deliveredApproval(row.approval)) break;
      const status = callStatus(row);
      if (status !== "completed" && status !== "running") break;
      running ||= status === "running";
      calls.push(row.item);
      last = ++cursor;
    }
    if (!calls.length) {
      // Keep the original tool row, including output and approval details, outside both folds.
      out.push({ ...first, standalone: true });
      i++;
      continue;
    }
    const turn = state.turns.get(turnId);
    const active =
      turn !== undefined &&
      (turn.status === "running" || turn.status === "pending") &&
      turn.interruptRequestedAt === null;
    const atTail = cursor === rows.length && active;
    // Bridge trailing reasoning only while the activity is still the live frontier.
    const end = atTail ? cursor : last;
    const waiting = running && awaitingApproval.has(turnId);
    const live = active && (running ? !waiting : atTail && !blocked.has(turnId));
    const images = calls.flatMap((call) =>
      (call.resources ?? []).map((ref, index) => ({ key: call.id + ":" + index, ref })),
    );
    out.push({
      kind: "activity",
      key: first.key,
      turnId,
      live,
      innerKeys: rows.slice(i, end).map((r) => r.key),
      ordinal: calls.at(-1)!.ordinal,
      title: waiting ? tr("tools.computer.waiting") : live ? tr("tools.computer.viewing") : tr("tools.computer.viewed"),
      count: images.length ? trPlural("tools.computer.images.one", "tools.computer.images.other", images.length) : "",
      recent: calls
        .slice(-3)
        .map((call) => ({ key: call.id, label: toolLabel(call.tool), image: !!call.resources?.length })),
      images,
    });
    i = end;
  }
  return out;
}
