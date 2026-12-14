import assert from "node:assert/strict";
import { test } from "node:test";
import { GROUP_NAME_MAX_LENGTH } from "@suco/protocol";
import { groupNameError, shortName, threadsInGroup } from "./groups.ts";
import { EMPTY_STATE } from "./orchestrationState.ts";
import { thread } from "./testFixtures.ts";

test("a group name is trimmed and checked as the Host checks it", () => {
  assert.equal(groupNameError(""), "请输入分组名称");
  assert.equal(groupNameError("   "), "请输入分组名称");
  assert.equal(groupNameError(" 支付改版 "), null);
  assert.equal(groupNameError("a".repeat(GROUP_NAME_MAX_LENGTH)), null);
  assert.equal(groupNameError(` ${"a".repeat(GROUP_NAME_MAX_LENGTH)} `), null, "spaces around it do not count");
  assert.equal(groupNameError("a".repeat(GROUP_NAME_MAX_LENGTH + 1)), "分组名称不能超过 60 字");
});

test("a name in an alert's title is cut by width, never in half a character", () => {
  assert.equal(shortName("M7验证A"), "M7验证A", "fits: whole");
  assert.equal(shortName("支付改版退款"), "支付改版退款", "12 wide: whole");
  assert.equal(shortName("支付改版退款弹窗"), "支付改版退…");
  assert.equal(shortName("Payments revamp"), "Payments r…");
  assert.equal(shortName("a😀b😀c😀d😀e😀"), "a😀b😀c😀d…", "pairs stay whole");
  assert.equal(shortName("长".repeat(60)).length, 6);
});

test("a group holds its conversations, archived ones too", () => {
  const state = {
    ...EMPTY_STATE,
    threads: new Map([
      ["a", thread("a", { groupId: "g" })],
      ["b", thread("b", { groupId: "g", archivedAt: 5 })],
      ["c", thread("c", { groupId: "other" })],
      ["d", thread("d")],
    ]),
  };
  assert.equal(threadsInGroup(state, "g"), 2);
  assert.equal(threadsInGroup(state, "none"), 0);
});
