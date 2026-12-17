import assert from "node:assert/strict";
import test from "node:test";
import { parseDensity, resolveSurfaceDensity, ROW_DENSITY } from "./density.ts";

test("old or malformed density values default safely", () => {
  for (const value of [undefined, null, true, 1, false, "default", "COMPACT", ["compact"], { compact: true }]) {
    assert.equal(parseDensity(value), "default");
  }
  assert.equal(parseDensity("compact"), "compact");
  for (const surface of ["menu", "tree", "list"] as const) {
    assert.equal(resolveSurfaceDensity({ sidebar: "compact" }, surface), "default");
  }
  assert.equal(resolveSurfaceDensity({ sidebar: "default", menu: "compact" }, "menu"), "compact");
});

test("adjacent rows keep at least 4pt (compact 2pt) between fills, including virtual cells", () => {
  for (const [surface, sizes] of Object.entries(ROW_DENSITY)) {
    assert.ok(sizes.compact.minHeight < sizes.default.minHeight, surface);
    assert.ok(sizes.compact.itemSize < sizes.default.itemSize, surface);
    for (const density of ["default", "compact"] as const) {
      const { style, itemSize, inset, minHeight } = sizes[density];
      const minimum = density === "default" ? 4 : 2;
      assert.ok(2 * style.marginVertical >= minimum, surface);
      assert.ok(itemSize - minHeight >= minimum, surface);
      assert.equal(style.marginVertical, inset);
      assert.equal(itemSize, style.minHeight + 2 * inset);
    }
  }
});

test("multi-line sidebar cards, menu choices and detailed lists also tighten", () => {
  const { sidebar, menu, list } = ROW_DENSITY;
  for (const key of ["parentHeight", "childHeight", "modelHeight"] as const) {
    assert.ok(sidebar.compact[key] < sidebar.default[key]);
    assert.ok(sidebar.compact[key] >= 38);
  }
  assert.ok(menu.compact.choiceHeight < menu.default.choiceHeight);
  assert.ok(list.compact.detailHeight < list.default.detailHeight);
});
