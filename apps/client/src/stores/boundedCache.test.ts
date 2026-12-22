import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  ByteBudgetLruCache,
  CHANGES_CACHE_LIMIT,
  CharBudgetLruCache,
  CONVERSATION_CACHE_LIMIT,
  DOCUMENT_CACHE_MAX_CHARS,
  DOCUMENT_CACHE_MAX_ENTRIES,
  DOCUMENT_CACHE_MAX_ITEM_CHARS,
  ProtectedLruOrder,
  touchMapLru,
  touchSetLru,
  trimMapLru,
  trimSetLru,
} from "./boundedCache.ts";

describe("ProtectedLruOrder", () => {
  test("evicts oldest unprotected entries down to maxUnprotected and respects recency touches", () => {
    const order = new ProtectedLruOrder();
    const map = new Map<string, { status: string }>();

    for (let i = 1; i <= CONVERSATION_CACHE_LIMIT + 3; i++) {
      const id = `t-${i}`;
      map.set(id, { status: "ready" });
      order.touch(id);
    }
    // Touch the oldest entry so t-2 becomes the true LRU entry.
    order.touch("t-1");

    const { next, evicted } = order.prune(map, () => false, CONVERSATION_CACHE_LIMIT);
    assert.deepEqual(evicted, ["t-2", "t-3", "t-4"]);
    assert.equal(next.size, CONVERSATION_CACHE_LIMIT);
    assert.equal(next.has("t-1"), true);
    assert.equal(next.has("t-2"), false);
    assert.equal(order.keys().length, CONVERSATION_CACHE_LIMIT);
  });

  test("never evicts protected entries even when protected count exceeds maxUnprotected", () => {
    const order = new ProtectedLruOrder();
    const map = new Map<string, { status: "loading" | "ready"; loadingOlder?: boolean; active?: boolean }>();

    // 4 protected entries (main view, side chat, loading, active turn) + 3 cold entries with limit = 2.
    const entries: Array<[string, { status: "loading" | "ready"; loadingOlder?: boolean; active?: boolean }]> = [
      ["main", { status: "ready", active: true }],
      ["side", { status: "ready", active: true }],
      ["cold-1", { status: "ready" }],
      ["loading-1", { status: "loading" }],
      ["cold-2", { status: "ready" }],
      ["older-1", { status: "ready", loadingOlder: true }],
      ["cold-3", { status: "ready" }],
    ];
    for (const [id, val] of entries) {
      map.set(id, val);
      order.touch(id);
    }

    const { next, evicted } = order.prune(
      map,
      (_id, v) => v.active === true || v.status === "loading" || v.loadingOlder === true,
      2,
    );
    assert.deepEqual(evicted, ["cold-1"]);
    assert.equal(next.has("main"), true);
    assert.equal(next.has("side"), true);
    assert.equal(next.has("loading-1"), true);
    assert.equal(next.has("older-1"), true);
    assert.equal(next.has("cold-2"), true);
    assert.equal(next.has("cold-3"), true);
    assert.equal(next.has("cold-1"), false);
  });

  test("returns the exact same Map reference when nothing is evicted", () => {
    const order = new ProtectedLruOrder();
    const map = new Map<string, string>([
      ["a", "1"],
      ["b", "2"],
    ]);
    order.touch("a");
    order.touch("b");

    const { next, evicted } = order.prune(map, () => false, CHANGES_CACHE_LIMIT);
    assert.equal(next, map);
    assert.deepEqual(evicted, []);
  });

  test("evicts previously protected entry once protection is lifted", () => {
    const order = new ProtectedLruOrder();
    const subscribed = new Set(["s-1"]);
    const map = new Map<string, { status: "ready" | "loading"; refreshing?: boolean }>();

    map.set("s-1", { status: "ready" });
    order.touch("s-1");
    for (let i = 1; i <= 3; i++) {
      map.set(`c-${i}`, { status: "ready" });
      order.touch(`c-${i}`);
    }

    // While subscribed, s-1 is protected and all 3 cold entries stay when limit is 3.
    const first = order.prune(map, (id, v) => subscribed.has(id) || v.status === "loading" || v.refreshing === true, 3);
    assert.deepEqual(first.evicted, []);
    assert.equal(first.next.has("s-1"), true);

    // Once unsubscribed, s-1 is the oldest unprotected entry and gets evicted immediately.
    subscribed.delete("s-1");
    const second = order.prune(
      first.next,
      (id, v) => subscribed.has(id) || v.status === "loading" || v.refreshing === true,
      3,
    );
    assert.deepEqual(second.evicted, ["s-1"]);
    assert.equal(second.next.has("s-1"), false);
    assert.equal(second.next.size, 3);
  });

  test("cleans stale order entries and treats untracked map keys as oldest", () => {
    const order = new ProtectedLruOrder();
    order.touch("ghost");
    order.touch("warm");
    const map = new Map<string, number>([
      ["untracked", 1],
      ["warm", 2],
    ]);

    const { next, evicted } = order.prune(map, () => false, 1);
    assert.deepEqual(evicted, ["untracked"]);
    assert.deepEqual([...next.keys()], ["warm"]);
    assert.deepEqual(order.keys(), ["warm"]);
  });

  test("delete and clear remove tracked keys cleanly", () => {
    const order = new ProtectedLruOrder();
    order.touch("a");
    order.touch("b");
    order.delete("a");
    assert.deepEqual(order.keys(), ["b"]);
    order.clear();
    assert.deepEqual(order.keys(), []);
  });
});

describe("CharBudgetLruCache", () => {
  test("enforces default budget constants sensibly", () => {
    assert.equal(DOCUMENT_CACHE_MAX_ENTRIES, 128);
    assert.equal(DOCUMENT_CACHE_MAX_CHARS, 256_000);
    assert.equal(DOCUMENT_CACHE_MAX_ITEM_CHARS, 128_000);
  });

  test("enforces both entry count and cumulative character budget with LRU order", () => {
    const cache = new CharBudgetLruCache<string>({ maxEntries: 3, maxChars: 100, maxItemChars: 60 });

    assert.equal(cache.set("a", "A", 40), true);
    assert.equal(cache.set("b", "B", 40), true);
    // Refresh "a" so "b" becomes LRU.
    assert.equal(cache.get("a"), "A");
    // Adding "c" (40 chars) exceeds maxChars=100 (80+40=120), so "b" must be evicted while "a" stays.
    assert.equal(cache.set("c", "C", 40), true);
    assert.equal(cache.get("b"), undefined);
    assert.equal(cache.get("a"), "A");
    assert.equal(cache.get("c"), "C");
    assert.equal(cache.totalChars, 80);

    // Adding two small items exceeds maxEntries=3 (current order: a, c -> add d -> 3 items; add e -> evicts a).
    assert.equal(cache.set("d", "D", 10), true);
    assert.equal(cache.size, 3);
    assert.equal(cache.totalChars, 90);

    assert.equal(cache.set("e", "E", 10), true);
    assert.equal(cache.size, 3);
    assert.equal(cache.get("a"), undefined);
    assert.equal(cache.get("c"), "C");
    assert.equal(cache.get("d"), "D");
    assert.equal(cache.get("e"), "E");
    assert.equal(cache.totalChars, 60);
  });

  test("bypasses caching oversized documents without wiping existing hot entries", () => {
    const cache = new CharBudgetLruCache<string>({ maxEntries: 10, maxChars: 200, maxItemChars: 100 });
    cache.set("hot-1", "H1", 50);
    cache.set("hot-2", "H2", 50);

    let created = 0;
    const huge = cache.getOrCreate("huge", 150, () => {
      created++;
      return "HUGE_DOC";
    });
    assert.equal(huge, "HUGE_DOC");
    assert.equal(created, 1);
    assert.equal(cache.size, 2);
    assert.equal(cache.totalChars, 100);
    assert.equal(cache.get("hot-1"), "H1");
    assert.equal(cache.get("hot-2"), "H2");
    assert.equal(cache.get("huge"), undefined);
  });

  test("overwriting an existing key updates char accounting accurately and clear resets everything", () => {
    const cache = new CharBudgetLruCache<string>({ maxEntries: 5, maxChars: 100, maxItemChars: 80 });
    cache.set("k", "v1", 30);
    assert.equal(cache.totalChars, 30);
    cache.set("k", "v2", 50);
    assert.equal(cache.size, 1);
    assert.equal(cache.totalChars, 50);
    assert.equal(cache.get("k"), "v2");

    // Replacing an existing key with an oversized value drops the stale entry cleanly.
    assert.equal(cache.set("k", "huge", 90), false);
    assert.equal(cache.size, 0);
    assert.equal(cache.totalChars, 0);

    cache.set("x", "X", 20);
    assert.equal(cache.size, 1);
    cache.clear();
    assert.equal(cache.size, 0);
    assert.equal(cache.totalChars, 0);
  });

  test("getOrCreate hits cache on repeat calls and refreshes recency", () => {
    const cache = new CharBudgetLruCache<{ id: number }>({ maxEntries: 2, maxChars: 100, maxItemChars: 50 });
    let builds = 0;
    const first = cache.getOrCreate("doc-1", 20, () => ({ id: ++builds }));
    const second = cache.getOrCreate("doc-1", 20, () => ({ id: ++builds }));
    assert.equal(first, second);
    assert.equal(builds, 1);

    cache.getOrCreate("doc-2", 20, () => ({ id: ++builds }));
    // Touch doc-1 again so doc-2 is evicted when doc-3 arrives.
    assert.equal(
      cache.getOrCreate("doc-1", 20, () => ({ id: ++builds })),
      first,
    );
    cache.getOrCreate("doc-3", 20, () => ({ id: ++builds }));
    assert.equal(cache.get("doc-2"), undefined);
    assert.equal(cache.get("doc-1"), first);
  });
});

describe("ByteBudgetLruCache", () => {
  test("enforces byte budget and oversized bypass cleanly", () => {
    const cache = new ByteBudgetLruCache<string>({ maxEntries: 4, maxBytes: 1_000, maxItemBytes: 600 });
    assert.equal(cache.set("a", "A", 400), true);
    assert.equal(cache.set("b", "B", 400), true);
    assert.equal(cache.totalBytes, 800);
    // Oversized item bypasses without evicting warm entries.
    assert.equal(cache.set("huge", "H", 700), false);
    assert.equal(cache.size, 2);
    assert.equal(cache.totalBytes, 800);
    // Adding 400B evicts oldest ("a").
    assert.equal(cache.set("c", "C", 400), true);
    assert.equal(cache.get("a"), undefined);
    assert.equal(cache.get("b"), "B");
    assert.equal(cache.get("c"), "C");
    assert.equal(cache.totalBytes, 800);

    // trimTo shrinks oldest-first to fit new bounds.
    assert.equal(cache.trimTo(1, 500), 1);
    assert.equal(cache.get("b"), undefined);
    assert.equal(cache.get("c"), "C");
    assert.equal(cache.totalBytes, 400);

    // deleteWhere removes matching keys and updates byte accounting.
    cache.set("t1:a", "A", 100);
    cache.set("t2:b", "B", 150);
    assert.equal(
      cache.deleteWhere((k) => k.startsWith("t1:")),
      1,
    );
    assert.equal(cache.get("t1:a"), undefined);
    assert.equal(cache.get("t2:b"), "B");
    assert.equal(cache.totalBytes, 550);
  });
});

describe("Map/Set LRU helpers", () => {
  test("touchMapLru / trimMapLru and touchSetLru / trimSetLru enforce capacity oldest-first", () => {
    const map = new Map<string, number>();
    touchMapLru(map, "a", 1, 2);
    touchMapLru(map, "b", 2, 2);
    touchMapLru(map, "a", 10, 2);
    assert.deepEqual(touchMapLru(map, "c", 3, 2), ["b"]);
    assert.deepEqual(
      [...map.entries()],
      [
        ["a", 10],
        ["c", 3],
      ],
    );
    assert.deepEqual(trimMapLru(map, 1), ["a"]);
    assert.deepEqual([...map.keys()], ["c"]);

    const set = new Set<string>();
    touchSetLru(set, "x", 2);
    touchSetLru(set, "y", 2);
    touchSetLru(set, "x", 2);
    assert.deepEqual(touchSetLru(set, "z", 2), ["y"]);
    assert.deepEqual([...set], ["x", "z"]);
    assert.deepEqual(trimSetLru(set, 1), ["x"]);
    assert.deepEqual([...set], ["z"]);
  });
});
