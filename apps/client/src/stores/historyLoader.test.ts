import assert from "node:assert/strict";
import { test } from "node:test";
import type { OrchestrationEvent, ThreadHistory } from "@suco/protocol";
import type { ConversationState } from "./conversation.ts";
import { checkHistoryProgress, createHistoryLoader, STALLED_HISTORY } from "./historyLoader.ts";
import { didHistoryAdvance, needsEmptyHistoryRecovery } from "./historyPaging.ts";

function setup() {
  const reads: {
    id: string;
    done: (sequence: number, patch?: Partial<ThreadHistory>) => void;
    fail: (error: unknown) => void;
  }[] = [];
  const ready = new Map<string, ConversationState>();
  const warmed: { id: string; state: ConversationState }[] = [];
  const loading: string[] = [];
  const failures: unknown[] = [];
  const loader = createHistoryLoader(
    (id) =>
      new Promise<ThreadHistory>((resolve, fail) =>
        reads.push({
          id,
          fail,
          done: (sequence, patch) =>
            resolve({ threadId: id, turns: [], items: [], requests: [], hasMore: false, sequence, ...patch }),
        }),
      ),
    {
      loading: (id) => loading.push(id),
      ready: (id, state) => ready.set(id, state),
      failed: (_, error) => failures.push(error),
      warmed: (id, state) => warmed.push({ id, state }),
    },
  );
  return { loader, reads, ready, warmed, loading, failures };
}

test("only one speculative request runs, opening promotes it and other opens remain independent", async () => {
  const { loader, reads, ready, loading } = setup();
  const a = loader.load("a", true);
  await loader.load("b", true);
  await loader.load("a");
  await loader.load("a");
  const b = loader.load("b");
  assert.deepEqual(
    reads.map((r) => r.id),
    ["a", "b"],
  );
  assert.deepEqual(loading, ["a", "b"]);
  reads[1]!.done(10);
  await b;
  reads[0]!.done(2);
  await a;
  assert.equal(ready.get("b")?.sequence, 10);
  assert.equal(ready.get("a")?.sequence, 2);
});

test("a warm page holds changes during and after reading without publishing until opened", async () => {
  const { loader, reads, ready, loading } = setup();
  const item = (sequence: number) =>
    loader.event({
      sequence,
      type: "item.recorded",
      payload: {
        item: { id: String(sequence), threadId: "a", kind: "assistant_message", ordinal: sequence, text: "reply" },
      },
    } as OrchestrationEvent);
  const request = loader.load("a", true);
  item(2);
  item(4);
  reads[0]!.done(3);
  await request;
  item(5);
  assert.equal(ready.size, 0);
  await loader.load("a");
  assert.deepEqual(loading, []);
  assert.equal(reads.length, 1);
  assert.deepEqual([...ready.get("a")!.items.keys()], ["4", "5"]);
});

test("deletion and reset discard late pages, a speculative failure does not poison a subsequent open", async () => {
  const { loader, reads, ready, failures } = setup();
  const deleted = loader.load("a", true);
  loader.event({ type: "thread.deleted", sequence: 1, payload: { threadId: "a" } } as OrchestrationEvent);
  const stale = loader.load("a");
  loader.reset();
  const failed = loader.load("a", true);
  reads[2]!.fail(new Error("offline"));
  await failed;
  const open = loader.load("a");
  reads[0]!.done(1);
  reads[1]!.done(2);
  await Promise.all([deleted, stale]);
  assert.equal(ready.size, 0);
  assert.deepEqual(failures, []);
  const denied = new Error("forbidden");
  reads[3]!.fail(denied);
  await open;
  assert.deepEqual(failures, [denied]);
});

test("only the most recently prefetched page is retained and invokes warmed callback", async () => {
  const { loader, reads, ready, warmed } = setup();
  for (const id of ["a", "b"]) {
    const work = loader.load(id, true);
    reads.at(-1)!.done(1);
    await work;
  }
  assert.deepEqual(
    warmed.map((entry) => entry.id),
    ["a", "b"],
  );
  await loader.load("b");
  assert.equal(ready.get("b")?.sequence, 1);
  const open = loader.load("a");
  assert.equal(reads.length, 3);
  reads[2]!.done(4);
  await open;
  assert.equal(ready.get("a")?.sequence, 4);
  // Non-speculative load must not trigger warmed.
  assert.equal(warmed.length, 2);
});

test("didHistoryAdvance checks strict older cursor progress", () => {
  assert.equal(didHistoryAdvance(100, 50, true), true);
  assert.equal(didHistoryAdvance(100, 100, true), false);
  assert.equal(didHistoryAdvance(100, 120, true), false);
  assert.equal(didHistoryAdvance(100, null, true), false);
  assert.equal(didHistoryAdvance(100, 100, false), true);
  assert.equal(didHistoryAdvance(null, 50, true), true);
});

test("every non-terminal page must supply a strictly older cursor, and speculative stalls cannot be promoted as empty", async () => {
  for (const [before, oldestOrdinal] of [
    [null, null],
    [20, null],
    [20, 20],
    [20, 21],
  ] as const) {
    assert.throws(
      () => checkHistoryProgress({ hasMore: true, oldestOrdinal }, before),
      (e) => e === STALLED_HISTORY,
    );
  }
  checkHistoryProgress({ hasMore: true, oldestOrdinal: 10 }, 20);
  checkHistoryProgress({ hasMore: false, oldestOrdinal: 20 }, 20);
  checkHistoryProgress({ hasMore: false, oldestOrdinal: null }, null);

  const { loader, reads, ready, warmed, failures } = setup();
  const warm = loader.load("thread", true);
  reads[0]!.done(0, { hasMore: true });
  await warm;
  assert.equal(ready.size, 0);
  assert.equal(warmed.length, 0);
  assert.deepEqual(failures, []);

  const open = loader.load("thread");
  reads[1]!.done(0, { hasMore: true });
  await open;
  assert.equal(ready.size, 0);
  assert.deepEqual(failures, [STALLED_HISTORY]);

  const retry = loader.load("thread");
  reads[2]!.done(0, { hasMore: false });
  await retry;
  assert.equal(ready.get("thread")?.hasMore, false);
});

test("needsEmptyHistoryRecovery distinguishes rollback from forward trim", () => {
  assert.equal(needsEmptyHistoryRecovery(501, 501), true);
  assert.equal(needsEmptyHistoryRecovery(501, 450), true);
  assert.equal(needsEmptyHistoryRecovery(501, 550), false);
  assert.equal(needsEmptyHistoryRecovery(null, 401), false);
});
