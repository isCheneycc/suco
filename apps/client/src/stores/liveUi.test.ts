import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { LiveUiUpdate, PrecompiledUiEntry } from "@suco/protocol/client";
import { precompileStreamingAssistantUiBlocks } from "@suco/shared";
import {
  clearAllLiveUi,
  createLiveUiStore,
  deleteLiveUiItem,
  deleteLiveUiThread,
  deleteLiveUiTurn,
  estimatedLiveUiBytes,
  estimateLiveUiUpdateBytes,
  getLiveUi,
  getLiveUiVersion,
  isVerifiedLiveUiEntry,
  LIVE_UI_MAX_ENTRIES,
  onLiveUiChange,
  resolveLiveUiForItem,
  setLiveUi,
} from "./liveUi.ts";
import { getMemoryGovernorSnapshot, notifyClear, notifyReset, notifyThreadDeleted } from "./memoryGovernor.ts";

function makePartialEntries(label: string, padChars = 0): readonly PrecompiledUiEntry[] {
  const extra = padChars > 0 ? "x".repeat(padChars) : "";
  const raw = `\`\`\`suco-ui\n{"version":1,"root":{"type":"card","title":"${label}","children":[{"type":"text","content":"${label}${extra}"}]`;
  const compiled = precompileStreamingAssistantUiBlocks(raw);
  assert.equal(compiled.length, 1);
  assert.equal(compiled[0]!.partial, true);
  return compiled;
}

function makeUpdate(
  threadId: string,
  turnId: string,
  itemId: string,
  entries: readonly PrecompiledUiEntry[],
): LiveUiUpdate {
  return { threadId, turnId, itemId, entries: [...entries] };
}

describe("liveUi store", () => {
  test("bounded LRU evicts oldest items past maxEntries and refreshes recency on get()", () => {
    const store = createLiveUiStore({ maxEntries: 3 });
    const e1 = makePartialEntries("one");
    const e2 = makePartialEntries("two");
    const e3 = makePartialEntries("three");
    const e4 = makePartialEntries("four");

    assert.equal(store.set(makeUpdate("t1", "turn1", "item1", e1)), true);
    assert.equal(store.set(makeUpdate("t1", "turn1", "item2", e2)), true);
    assert.equal(store.set(makeUpdate("t1", "turn1", "item3", e3)), true);
    assert.equal(store.size(), 3);

    // Touch item1 so item2 becomes LRU.
    assert.deepEqual(store.get("item1"), e1);

    assert.equal(store.set(makeUpdate("t1", "turn1", "item4", e4)), true);
    assert.equal(store.size(), 3);
    assert.equal(store.get("item2"), undefined, "oldest untouched item must be evicted");
    assert.deepEqual(store.get("item1"), e1);
    assert.deepEqual(store.get("item3"), e3);
    assert.deepEqual(store.get("item4"), e4);
  });

  test("enforces per-item and total byte budgets without leaving stale entries behind", () => {
    const small = makePartialEntries("s", 10);
    const smallUpdate = makeUpdate("t1", "turn1", "i1", small);
    const singleBytes = estimateLiveUiUpdateBytes(smallUpdate);
    assert.ok(singleBytes > 100);

    // Total budget fits 2 items, not 3; single-item cap allows small but rejects big.
    const store = createLiveUiStore({
      maxEntries: 16,
      maxBytes: Math.max(1024, singleBytes * 2 + 16),
      maxItemBytes: singleBytes + 64,
    });

    assert.equal(store.set(makeUpdate("t1", "turn1", "i1", small)), true);
    assert.equal(store.set(makeUpdate("t1", "turn1", "i2", small)), true);
    assert.equal(store.size(), 2);

    // Third small item evicts i1 to remain inside total byte budget.
    assert.equal(store.set(makeUpdate("t1", "turn1", "i3", small)), true);
    assert.equal(store.get("i1"), undefined);
    assert.ok(store.get("i2") !== undefined);
    assert.ok(store.get("i3") !== undefined);
    assert.ok(store.estimatedBytes() <= Math.max(1024, singleBytes * 2 + 16));

    // Oversized update for an existing item drops stale data instead of keeping stale partial.
    const huge = makePartialEntries("huge", 4000);
    assert.equal(store.set(makeUpdate("t1", "turn1", "i2", huge)), true);
    assert.equal(store.get("i2"), undefined);

    // Oversized update for an absent item is a no-op returning false.
    const versionBefore = store.version();
    assert.equal(store.set(makeUpdate("t1", "turn1", "i-missing", huge)), false);
    assert.equal(store.version(), versionBefore);
  });

  test("empty entries array deletes existing item cleanly and is a no-op when absent", () => {
    const store = createLiveUiStore();
    const entries = makePartialEntries("partial-a");
    let mutations = 0;
    const unsub = store.onChange(() => {
      mutations += 1;
    });

    assert.equal(store.set(makeUpdate("t1", "turn1", "i1", [])), false);
    assert.equal(mutations, 0);

    assert.equal(store.set(makeUpdate("t1", "turn1", "i1", entries)), true);
    assert.equal(mutations, 1);
    assert.ok(store.get("i1") !== undefined);

    assert.equal(store.set(makeUpdate("t1", "turn1", "i1", [])), true);
    assert.equal(mutations, 2);
    assert.equal(store.get("i1"), undefined);
    assert.equal(store.size(), 0);
    assert.equal(store.estimatedBytes(), 0);

    // Second empty update does not spuriously bump version.
    assert.equal(store.set(makeUpdate("t1", "turn1", "i1", [])), false);
    assert.equal(mutations, 2);
    unsub();
  });

  test("supports precise cleanup by item, turn, thread, reset(liveThreadIds), and pressure trim", () => {
    const store = createLiveUiStore({ maxEntries: 6 });
    const e = makePartialEntries("card");

    store.set(makeUpdate("t1", "turn1", "i1", e));
    store.set(makeUpdate("t1", "turn1", "i2", e));
    store.set(makeUpdate("t1", "turn2", "i3", e));
    store.set(makeUpdate("t2", "turn1", "i4", e));
    store.set(makeUpdate("t3", "turn1", "i5", e));
    assert.equal(store.size(), 5);

    assert.equal(store.deleteItem("i1"), true);
    assert.equal(store.deleteItem("i1"), false);
    assert.equal(store.get("i1"), undefined);

    assert.equal(store.deleteTurn("t1", "turn1"), 1);
    assert.equal(store.get("i2"), undefined);
    assert.ok(store.get("i3") !== undefined);

    assert.equal(store.deleteThread("t1"), 1);
    assert.equal(store.get("i3"), undefined);

    // Reset retaining only t2 drops t3.
    assert.equal(store.reset(new Set(["t2"])), 1);
    assert.ok(store.get("i4") !== undefined);
    assert.equal(store.get("i5"), undefined);

    // Populate to full capacity (6) -> trim("high") halves to <= 3, trim("critical") clears all.
    for (let k = 0; k < 5; k++) {
      store.set(makeUpdate("t2", "turn2", `fill-${k}`, e));
    }
    assert.equal(store.size(), 6);
    assert.equal(store.trim("normal"), 0);
    assert.equal(store.size(), 6);

    const highEvicted = store.trim("high");
    assert.ok(highEvicted >= 3);
    assert.ok(store.size() <= 3);

    const critEvicted = store.trim("critical");
    assert.ok(critEvicted > 0);
    assert.equal(store.size(), 0);
    assert.equal(store.estimatedBytes(), 0);
  });

  test("default singleton integrates with MemoryGovernor (uiBlock.live) and lifecycle hooks", () => {
    clearAllLiveUi();
    const e = makePartialEntries("gov");
    let changes = 0;
    const unsub = onLiveUiChange(() => {
      changes += 1;
    });

    try {
      const startVer = getLiveUiVersion();
      setLiveUi(makeUpdate("t-gov-1", "turn-a", "item-a", e));
      setLiveUi(makeUpdate("t-gov-1", "turn-b", "item-b", e));
      setLiveUi(makeUpdate("t-gov-2", "turn-c", "item-c", e));
      assert.equal(getLiveUiVersion(), startVer + 3);
      assert.equal(changes, 3);
      assert.ok(estimatedLiveUiBytes() > 0);

      const snapshot = getMemoryGovernorSnapshot();
      const cacheSnap = snapshot.caches.find((c) => c.name === "uiBlock.live");
      assert.ok(cacheSnap, "uiBlock.live must be registered with MemoryGovernor");
      assert.equal(cacheSnap.estimatedBytes, estimatedLiveUiBytes());

      // notifyThreadDeleted removes only t-gov-1 entries.
      notifyThreadDeleted("t-gov-1");
      assert.equal(getLiveUi("item-a"), undefined);
      assert.equal(getLiveUi("item-b"), undefined);
      assert.ok(getLiveUi("item-c") !== undefined);

      // notifyReset with empty liveThreadIds drops remaining thread.
      notifyReset(new Set(["t-other"]));
      assert.equal(getLiveUi("item-c"), undefined);
      assert.equal(estimatedLiveUiBytes(), 0);

      // Direct singleton helpers + notifyClear.
      setLiveUi(makeUpdate("t-gov-3", "turn-d", "item-d", e));
      setLiveUi(makeUpdate("t-gov-3", "turn-e", "item-e", e));
      assert.equal(deleteLiveUiItem("item-d"), true);
      assert.equal(deleteLiveUiTurn("t-gov-3", "turn-e"), 1);
      setLiveUi(makeUpdate("t-gov-4", "turn-f", "item-f", e));
      assert.equal(deleteLiveUiThread("t-gov-4"), 1);

      for (let i = 0; i < LIVE_UI_MAX_ENTRIES + 4; i++) {
        setLiveUi(makeUpdate("t-gov-cap", "turn-cap", `cap-${i}`, e));
      }
      assert.equal(getLiveUi("cap-0"), undefined, "default singleton must cap entries at LIVE_UI_MAX_ENTRIES (16)");
      assert.ok(getLiveUi(`cap-${LIVE_UI_MAX_ENTRIES + 3}`) !== undefined);

      notifyClear();
      assert.equal(estimatedLiveUiBytes(), 0);
    } finally {
      unsub();
      clearAllLiveUi();
    }
  });

  test("S5: ingest validates batch invariants, strips 250k unknown padding fields, and bills canonical bytes accurately", () => {
    const store = createLiveUiStore();
    const rawEntries = makePartialEntries("padded");
    const baseEntry = rawEntries[0]!;
    const hugePadding = "P".repeat(250_000);
    const paddedEntry = {
      ...baseEntry,
      padding: hugePadding,
      result: {
        ...(baseEntry.result as Record<string, unknown>),
        padding: hugePadding,
      },
    } as unknown as PrecompiledUiEntry;

    const paddedUpdate = makeUpdate("t-s5", "turn-s5", "item-s5", [paddedEntry]);
    const cleanUpdate = makeUpdate("t-s5", "turn-s5", "item-s5", rawEntries);
    // Raw unprojected update estimator still detects the huge unknown padding honestly.
    assert.ok(estimateLiveUiUpdateBytes(paddedUpdate) > 900_000);

    assert.equal(store.set(paddedUpdate), true);
    const stored = store.get("item-s5");
    assert.ok(stored && stored.length === 1);
    assert.equal(Object.hasOwn(stored[0]!, "padding"), false, "outer padding must be stripped");
    assert.equal(
      Object.hasOwn(stored[0]!.result as Record<string, unknown>, "padding"),
      false,
      "result padding must be stripped",
    );
    assert.equal(store.estimatedBytes(), estimateLiveUiUpdateBytes(cleanUpdate));
    assert.ok(store.estimatedBytes() < 20_000, `canonical bytes should stay small, got ${store.estimatedBytes()}`);

    // Batch invariants: non-fence source, duplicate/non-increasing index, and non-tail partial are rejected.
    const twoFenceMd = [
      '```suco-ui\n{"version":1,"fallbackText":"c0","root":{"type":"text","content":"C0"}}\n```',
      '```suco-ui\n{"version":1,"fallbackText":"c1","root":{"type":"text","content":"C1"}}\n```',
    ].join("\n\n");
    const closedPair = precompileStreamingAssistantUiBlocks(twoFenceMd);
    assert.equal(closedPair.length, 2);

    const badBlockSource = { ...structuredClone(closedPair[0]!), source: "block" } as unknown as PrecompiledUiEntry;
    const nonTailPartial = { ...structuredClone(rawEntries[0]!), index: 0 };
    const dupIndex = { ...structuredClone(closedPair[1]!), index: 1 };
    const tampered = structuredClone(closedPair[1]!);
    if (tampered.result.ok) (tampered.result.doc as { nodeCount: number }).nodeCount = 999;

    // [badBlockSource, nonTailPartial(not last), closedPair[1], dupIndex(not strictly increasing), tampered]
    assert.equal(
      store.set(
        makeUpdate("t-s5", "turn-s5", "item-batch", [
          badBlockSource,
          nonTailPartial,
          closedPair[1]!,
          dupIndex,
          tampered,
        ]),
      ),
      true,
    );
    const filtered = store.get("item-batch");
    assert.ok(filtered && filtered.length === 1);
    assert.equal(filtered[0]!.index, 1);
    assert.equal(filtered[0]!.partial, undefined);

    // All-invalid update clears any previously stored entry for that itemId.
    assert.equal(store.set(makeUpdate("t-s5", "turn-s5", "item-batch", [badBlockSource, tampered])), true);
    assert.equal(store.get("item-batch"), undefined);
  });

  test("S6 + M3: emits per-itemId change lists, marks verified canonical entries, and blocks truncated live snapshots", () => {
    const store = createLiveUiStore({ maxEntries: 2 });
    const events: (readonly string[] | null)[] = [];
    const unsub = store.onChange((affected) => events.push(affected));
    const e1 = makePartialEntries("a");
    const e2 = makePartialEntries("b");
    const e3 = makePartialEntries("c");

    try {
      // Raw uningested entry is NOT marked verified.
      assert.equal(isVerifiedLiveUiEntry(e1[0]), false);

      store.set(makeUpdate("t1", "turn1", "item-a", e1));
      store.set(makeUpdate("t2", "turn2", "item-b", e2));
      // Evicts item-a while inserting item-c -> reports both affected itemIds.
      store.set(makeUpdate("t3", "turn3", "item-c", e3));
      store.deleteItem("item-b");
      store.clear();

      assert.deepEqual(events, [["item-a"], ["item-b"], ["item-c", "item-a"], ["item-b"], null]);

      // Stored canonical entries are marked verified (WeakSet) and frozen; external clones are NOT verified.
      store.set(makeUpdate("t1", "turn1", "item-v", e1));
      const stored = store.get("item-v");
      assert.ok(stored && stored.length === 1);
      assert.equal(isVerifiedLiveUiEntry(stored[0]), true);
      assert.equal(Object.isFrozen(stored[0]), true);
      assert.equal(Object.isFrozen(stored[0]!.result), true);
      assert.equal(isVerifiedLiveUiEntry(structuredClone(stored[0])), false);

      // M3: truncated live snapshots (prefix > 64 KiB dropped) MUST ignore live.ui entries to avoid fence index drift.
      const lookup = (id: string) => store.get(id);
      assert.equal(resolveLiveUiForItem("item-v", { truncated: true }, lookup), undefined);
      assert.deepEqual(resolveLiveUiForItem("item-v", { truncated: false }, lookup), stored);
      assert.deepEqual(resolveLiveUiForItem("item-v", undefined, lookup), stored);
      assert.equal(resolveLiveUiForItem(undefined, { truncated: false }, lookup), undefined);
    } finally {
      unsub();
    }
  });
});
