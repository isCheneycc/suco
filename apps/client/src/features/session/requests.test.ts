import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { RuntimeRequestRecord } from "@suco/protocol";
import { approvalNote, closedLabel, deliveryTone, toolRowStatus } from "./requests.ts";

const approval = (patch: Partial<RuntimeRequestRecord>): RuntimeRequestRecord => ({
  runtimeInstanceId: null,
  pendingVersion: 1,
  id: "r",
  threadId: "t",
  turnId: "a",
  ordinal: 1,
  request: {
    kind: "tool_approval",
    tool: { kind: "command", command: "ls", cwd: null },
    reason: null,
    allowForSession: true,
  },
  status: "pending",
  answer: null,
  createdAt: 1,
  closedAt: null,
  ...patch,
});

describe("approval note", () => {
  test("says nothing while it waits or once allowed, for the turn or the session", () => {
    assert.equal(approvalNote(approval({})), null);
    for (const scope of ["once", "session"] as const) {
      assert.equal(
        approvalNote(approval({ status: "answered", answer: { kind: "approve", scope }, closedAt: 2 })),
        null,
      );
    }
  });

  test("says how it ended otherwise", () => {
    assert.equal(
      approvalNote(approval({ status: "answered", answer: { kind: "deny", message: null }, closedAt: 2 })),
      "已拒绝",
    );
    assert.equal(approvalNote(approval({ status: "expired", closedAt: 2 })), "已失效");
    assert.equal(approvalNote(approval({ status: "cancelled", closedAt: 2 })), "已撤回");
  });

  test("the card's line still says an allowed approval was allowed", () => {
    const answered = approval({ status: "answered", answer: { kind: "approve", scope: "session" }, closedAt: 2 });
    assert.equal(closedLabel(answered), "已允许（本会话）");
  });
});

test("delivery errors highlight answered requests without overriding a withdrawn or expired request", () => {
  assert.equal(deliveryTone({ status: "answered", deliveryStatus: "failed" }), "text-destructive");
  assert.equal(deliveryTone({ status: "answered", deliveryStatus: "uncertain" }), "text-warning");
  assert.equal(deliveryTone({ status: "answered", deliveryStatus: "pending" }), "text-faint");
  assert.equal(deliveryTone({ status: "cancelled", deliveryStatus: "failed" }), "text-faint");
  assert.equal(deliveryTone({ status: "expired", deliveryStatus: "uncertain" }), "text-faint");
});

test("an interrupted tool and its approval delivery describe separate outcomes", () => {
  for (const answer of [
    { kind: "approve", scope: "once" },
    { kind: "deny", message: null },
  ] as const) {
    const failed = approval({ status: "answered", answer, deliveryStatus: "failed" });
    assert.deepEqual(toolRowStatus("interrupted", failed), {
      primary: { label: "已中断", tone: "text-faint" },
      delivery: { label: "发送失败", tone: "text-destructive" },
    });
    const uncertain = approval({ status: "answered", answer, deliveryStatus: "uncertain" });
    assert.equal(toolRowStatus("interrupted", uncertain).delivery?.label, "投递未确认");
    assert.equal(toolRowStatus("interrupted", approval({ status: "answered", answer })).delivery, null);
  }
});

test("an approval already shown as the primary status is never repeated", () => {
  const denied = approval({ status: "answered", answer: { kind: "deny", message: null }, deliveryStatus: "uncertain" });
  assert.deepEqual(toolRowStatus("running", denied), {
    primary: { label: "投递未确认", tone: "text-warning" },
    delivery: null,
  });
  assert.equal(toolRowStatus("running", approval({ status: "cancelled" })).primary?.label, "已撤回");
});
