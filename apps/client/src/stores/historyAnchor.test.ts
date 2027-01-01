import assert from "node:assert/strict";
import { test } from "node:test";
import type { Item, Task, ThreadHistory, Turn } from "@suco/protocol";
import { fromHistory, orderedEntries } from "./conversation.ts";
import { rowEntryOrdinalRange } from "./historyAnchor.ts";
import { buildRows } from "./messageRows.ts";

const turn = (id: string, ordinal: number, patch: Partial<Turn> = {}) =>
  ({
    id,
    threadId: "t1",
    ordinal,
    status: "completed",
    requestedBy: "user",
    undoneAt: null,
    checklist: null,
    ...patch,
  }) as Turn;

const item = (id: string, ordinal: number, extra: Record<string, unknown>) =>
  ({ id, threadId: "t1", turnId: "t1", ordinal, createdAt: ordinal, updatedAt: ordinal, ...extra }) as Item;

const user = (id: string, ordinal: number) =>
  item(id, ordinal, { kind: "user_message", text: id, resources: [], origin: "user", references: [] });

const followup = (id: string, ordinal: number, generation: number) =>
  item(id, ordinal, {
    kind: "tool_call",
    tool: { kind: "mcp", server: "suco", tool: "task_followup", input: { taskId: "k1", message: "next" } },
    status: "completed",
    output: JSON.stringify({ taskId: "k1", generation, status: "running" }),
  });

const rowsOf = (page: Partial<ThreadHistory> & { turns: Turn[]; items: Item[] }, tasks: Task[] = []) => {
  const state = fromHistory({ sequence: 1, threadId: "t1", hasMore: false, requests: [], ...page });
  return {
    state,
    rows: buildRows({ state, entries: orderedEntries(state), tasks, pending: [], clearPending: false, queue: [] }, []),
  };
};

test("rowEntryOrdinalRange spans merged delegation wave and follow-up ordinals", () => {
  const turns = [turn("t1", 1, { status: "failed", error: "boom" })];
  const tasks = [
    {
      id: "k1",
      requesterThreadId: "t1",
      childThreadId: "c-k1",
      title: "k1",
      status: "completed",
      generation: 3,
      ordinal: 2,
      waveId: "u1",
    } as Task,
  ];
  const first = followup("first", 3, 2);
  const last = followup("last", 4, 3);

  const partial = rowsOf({ turns, items: [first], hasMore: true }, tasks).rows;
  assert.deepEqual(rowEntryOrdinalRange(partial.find((r) => r.key === "delegations:followup:first")!), {
    min: 3,
    max: 3,
  });

  const merged = rowsOf({ turns, items: [user("u1", 1), first, last] }, tasks).rows;
  assert.deepEqual(rowEntryOrdinalRange(merged.find((r) => r.key === "delegations:task:k1")!), { min: 2, max: 4 });
});
