import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { PARENT_REPORT_PREFIX } from "@suco/protocol";
import { childNoticeText, queuedSystemNotice } from "./childNotice.ts";

describe("childNoticeText", () => {
  const report = `${PARENT_REPORT_PREFIX}t1 ("修登录"), claude/opus, sent at the user's request: a conversation.\nReport:\nDone`;

  test("a report names the child it came from, never Suco's text for the agent", () => {
    assert.equal(childNoticeText(report, "修登录"), "已收到「修登录」的汇报");
    assert.equal(childNoticeText(report, undefined), "已收到子会话的汇报");
    for (const line of [childNoticeText(report, "修登录"), childNoticeText(report, undefined)]) {
      assert.ok(!line.includes("[Suco]") && !line.includes("Report") && !line.includes("·"), line);
    }
  });

  test("a sync from before reports keeps its own words", () => {
    const sync = "[Suco] The user synced the latest reply of conversation t1 to you.";
    assert.equal(childNoticeText(sync, "修登录"), "已同步「修登录」的回复");
    assert.equal(childNoticeText(sync, undefined), "已同步子会话的回复");
  });
});

test("queued system notices distinguish denial, return, missing task and child reports", () => {
  assert.equal(queuedSystemNotice("next", { title: "校对", status: "failed" }, null), "「校对」已交回，本轮结束后处理");
  assert.equal(queuedSystemNotice("waiting", { title: "校对", status: "denied" }, null), "已拒绝委派「校对」，排队中");
  assert.equal(queuedSystemNotice("paused", undefined, null), "委派任务已交回，已暂停");
  const report = childNoticeText(PARENT_REPORT_PREFIX + "private", "校对");
  assert.equal(queuedSystemNotice("next", undefined, report), "已收到「校对」的汇报，本轮结束后处理");
});
