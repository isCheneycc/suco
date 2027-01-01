import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { groupKey } from "./sidebarModel.ts";
import {
  EMPTY_SIDEBAR_ORDER,
  forgetThreadOrder,
  isSidebarOrderEmpty,
  mergeVisibleOrder,
  parseSidebarOrder,
  promoteThreadInOrderedContainer,
  removeGroupFromOrder,
  removeProjectFromOrder,
  reorderIds,
  reorderVisibleIds,
  serializeSidebarOrder,
  sortByManualOrder,
  withGroupOrder,
  withProjectOrder,
  withThreadOrder,
} from "./sidebarOrder.ts";

const byCreatedAsc = (x: { createdAt: number }, y: { createdAt: number }) => x.createdAt - y.createdAt;
const byCreatedDesc = (x: { createdAt: number }, y: { createdAt: number }) => y.createdAt - x.createdAt;

describe("sidebarOrder", () => {
  test("parses and serializes sparsely while sanitizing malformed or duplicate entries", () => {
    assert.equal(isSidebarOrderEmpty(EMPTY_SIDEBAR_ORDER), true);
    assert.equal(serializeSidebarOrder(EMPTY_SIDEBAR_ORDER), undefined);
    assert.equal(parseSidebarOrder(null), EMPTY_SIDEBAR_ORDER);
    assert.equal(parseSidebarOrder([]), EMPTY_SIDEBAR_ORDER);
    assert.equal(
      parseSidebarOrder({ projects: ["", 1], groups: null, threads: { "": ["a"], p1: [] } }),
      EMPTY_SIDEBAR_ORDER,
    );

    const parsed = parseSidebarOrder({
      projects: ["p2", "p1", "p2", "", 42],
      groups: ["g2", "g1"],
      threads: {
        p1: ["t3", "t1", "t3", ""],
        empty: [null, ""],
        "": ["ignored"],
      },
    });
    assert.deepEqual(parsed, {
      projects: ["p2", "p1"],
      groups: ["g2", "g1"],
      threads: { p1: ["t3", "t1"] },
    });
    assert.deepEqual(serializeSidebarOrder(parsed), {
      projects: ["p2", "p1"],
      groups: ["g2", "g1"],
      threads: { p1: ["t3", "t1"] },
    });
  });

  test("sortByManualOrder puts unlisted projects/groups at tail and unlisted threads at head", () => {
    const items = [
      { id: "a", createdAt: 10 },
      { id: "b", createdAt: 20 },
      { id: "c", createdAt: 30 },
      { id: "d", createdAt: 40 },
    ];
    assert.deepEqual(
      sortByManualOrder(items, ["c", "a"], byCreatedAsc, "tail").map((x) => x.id),
      ["c", "a", "b", "d"],
    );
    assert.deepEqual(
      sortByManualOrder(items, ["b", "a"], byCreatedDesc, "head").map((x) => x.id),
      ["d", "c", "b", "a"],
    );
    assert.deepEqual(
      sortByManualOrder(items, undefined, byCreatedAsc, "tail").map((x) => x.id),
      ["a", "b", "c", "d"],
    );
  });

  test("reorderIds moves items accurately and preserves reference on no-op or invalid moves", () => {
    const base = ["a", "b", "c", "d"];
    assert.deepEqual(reorderIds(base, "a", "c", "after"), ["b", "c", "a", "d"]);
    assert.deepEqual(reorderIds(base, "d", "b", "before"), ["a", "d", "b", "c"]);
    assert.deepEqual(reorderIds(base, "a", "d", "after"), ["b", "c", "d", "a"]);
    assert.deepEqual(reorderIds(base, "d", "a", "before"), ["d", "a", "b", "c"]);

    // Adjacent no-ops return exact same reference
    assert.equal(reorderIds(base, "a", "b", "before"), base);
    assert.equal(reorderIds(base, "b", "a", "after"), base);
    assert.equal(reorderIds(base, "a", "a", "before"), base);
    assert.equal(reorderIds(base, "missing", "b", "before"), base);
    assert.equal(reorderIds(base, "a", "missing", "after"), base);
  });

  test("mergeVisibleOrder slots reordered visible items back while anchoring hidden items at their original indices", () => {
    const full = ["c", "b", "a"];
    assert.deepEqual(mergeVisibleOrder(full, ["a", "c"]), ["a", "b", "c"]);
    // No-op returns exact same reference
    assert.equal(mergeVisibleOrder(full, ["c", "a"]), full);

    // Multiple hidden items at head, middle, and tail stay at indices 0, 2, 5
    const mixed = ["h1", "a", "h2", "b", "c", "h3"];
    assert.deepEqual(mergeVisibleOrder(mixed, ["c", "a", "b"]), ["h1", "c", "h2", "a", "b", "h3"]);

    // Empty or unknown visible list leaves full unchanged by reference
    assert.equal(mergeVisibleOrder(full, []), full);
    assert.equal(mergeVisibleOrder(full, ["unknown"]), full);
  });

  test("mutation helpers return same reference on unchanged order and prune empty containers", () => {
    let order = withProjectOrder(EMPTY_SIDEBAR_ORDER, ["p2", "p1"]);
    assert.equal(withProjectOrder(order, ["p2", "p1"]), order);

    order = withGroupOrder(order, ["g2", "g1"]);
    assert.equal(withGroupOrder(order, ["g2", "g1"]), order);

    order = withThreadOrder(order, "p1", ["t2", "t1"]);
    assert.equal(withThreadOrder(order, "p1", ["t2", "t1"]), order);

    const cleared = withThreadOrder(order, "p1", []);
    assert.deepEqual(cleared.threads, {});
    assert.equal(withThreadOrder(cleared, "p1", []), cleared);

    const forgotten = forgetThreadOrder(order, "t1");
    assert.deepEqual(forgotten.threads, { p1: ["t2"] });
    assert.equal(forgetThreadOrder(forgotten, "absent"), forgotten);
  });

  test("reorderVisibleIds respects page limit and handles keepVisible items without losing rows", () => {
    const all = ["a", "b", "c", "d", "e", "f"];
    const visible = ["a", "b", "c", "e"];

    // Regular move within [0, limit): leaves hidden d,f and distant keepVisible e untouched
    const regular = reorderVisibleIds(all, visible, 3, "a", "b", "after");
    assert.deepEqual(regular, { ids: ["b", "a", "c", "d", "e", "f"], minVisibleLimit: null });

    // Moving regular item onto keepVisible item past limit: reorders visible set and requests limit = 4
    const ontoExtra = reorderVisibleIds(all, visible, 3, "a", "e", "after");
    assert.deepEqual(ontoExtra, { ids: ["b", "c", "e", "a", "d", "f"], minVisibleLimit: 4 });

    // Moving keepVisible item at exact boundary index === limit (even with no hidden items) bumps limit so C stays visible
    const boundary = reorderVisibleIds(["a", "b", "c", "d"], ["a", "b", "c", "d"], 3, "d", "a", "before");
    assert.deepEqual(boundary, { ids: ["d", "a", "b", "c"], minVisibleLimit: 4 });

    // No-op preserves exact reference and null limit
    const noop = reorderVisibleIds(all, visible, 3, "e", "c", "after");
    assert.equal(noop.ids, all);
    assert.equal(noop.minVisibleLimit, null);
  });

  test("promoteThreadInOrderedContainer, removeProjectFromOrder, and removeGroupFromOrder keep sparse invariants", () => {
    // Untouched container is never populated
    assert.equal(
      promoteThreadInOrderedContainer(EMPTY_SIDEBAR_ORDER, "p1", "old", ["new", "old"]),
      EMPTY_SIDEBAR_ORDER,
    );

    const manual = {
      projects: ["p2", "p1"],
      groups: ["g2", "g1"],
      threads: {
        p1: ["b", "a"],
        p2: ["t3"],
        [groupKey("g1")]: ["t4"],
      },
    };

    // Ordered container promotes returning item ahead of newer unlisted items
    const promoted = promoteThreadInOrderedContainer(manual, "p1", "c", ["d", "c", "b", "a"]);
    assert.deepEqual(promoted.threads.p1, ["c", "d", "b", "a"]);

    const afterProjDel = removeProjectFromOrder(promoted, "p2");
    assert.deepEqual(afterProjDel.projects, ["p1"]);
    assert.equal("p2" in afterProjDel.threads, false);

    const afterGroupDel = removeGroupFromOrder(afterProjDel, "g1", groupKey("g1"));
    assert.deepEqual(afterGroupDel.groups, ["g2"]);
    assert.equal(groupKey("g1") in afterGroupDel.threads, false);

    // Pruning everything returns canonical EMPTY_SIDEBAR_ORDER
    const onlyProj = withProjectOrder(EMPTY_SIDEBAR_ORDER, ["p1"]);
    assert.equal(removeProjectFromOrder(onlyProj, "p1"), EMPTY_SIDEBAR_ORDER);
  });
});
