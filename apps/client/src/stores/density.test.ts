import assert from "node:assert/strict";
import test from "node:test";
import { parseDensity, parseDensitySettings, resolveSurfaceDensity, ROW_DENSITY } from "./density.ts";

test("old or malformed preferences default safely, discarding unknown fields", () => {
  for (const value of [undefined, null, true, 1, "compact", [], {}, { sidebar: "dense", foo: 1 }]) {
    assert.deepEqual(parseDensitySettings(value), { sidebar: "default" });
  }
  for (const value of [false, "default", "COMPACT", ["compact"], { compact: true }]) {
    assert.equal(parseDensity(value), "default");
  }
});

test("saved sidebar density round trips without changing other surfaces", () => {
  const settings = parseDensitySettings(JSON.parse(JSON.stringify({ sidebar: "compact" })));
  assert.deepEqual(settings, { sidebar: "compact" });
  for (const surface of ["menu", "tree", "list"] as const) {
    assert.equal(resolveSurfaceDensity(settings, surface), "default");
  }
  const independent = parseDensitySettings({ sidebar: null, menu: "compact", tree: true, list: "compact" });
  assert.deepEqual(independent, { sidebar: "default", menu: "compact", tree: "default", list: "compact" });
  assert.equal(resolveSurfaceDensity(independent, "menu"), "compact");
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
