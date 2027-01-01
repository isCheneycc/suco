import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { PermissionMode } from "@suco/protocol";
import {
  canContinueRunningTurn,
  describeInvalidAppliedPermission,
  describeUnsupportedPermission,
  satisfiesPermissionMode,
} from "./permissionSupport.ts";

describe("permissionSupport", () => {
  test("satisfiesPermissionMode enforces strictness without null acceptance or silent plan degradation", () => {
    const order = PermissionMode.options;
    for (const requested of order) {
      assert.equal(satisfiesPermissionMode(null, requested), false);
      for (const actual of order) {
        const expected =
          order.indexOf(actual) <= order.indexOf(requested) && (actual !== "plan" || requested === "plan");
        assert.equal(satisfiesPermissionMode(actual, requested), expected, `actual=${actual}, requested=${requested}`);
      }
    }
  });

  test("canContinueRunningTurn stops looser, unconfirmed, and newly degraded writable turns while letting running plan turns finish on loosen", () => {
    assert.equal(canContinueRunningTurn("full", "full", "ask"), false);
    assert.equal(canContinueRunningTurn("full", "ask", "ask"), true);
    assert.equal(canContinueRunningTurn("full", "plan", "ask"), false);
    assert.equal(canContinueRunningTurn("full", null, "ask"), false);
    assert.equal(canContinueRunningTurn("ask", "ask", "full"), true);
    assert.equal(canContinueRunningTurn("plan", "plan", "full"), true);
    assert.equal(canContinueRunningTurn(null, "plan", "full"), false);
    assert.equal(canContinueRunningTurn("full", "full", "plan"), false);
    assert.equal(canContinueRunningTurn("full", "plan", "plan"), true);
  });

  test("unsupported diagnostics state reason and available modes without suggesting self-escalation", () => {
    const grokMsg = describeUnsupportedPermission("grok", "ask", {
      kind: "unsupported",
      reason: "not_supported",
      supported: ["full"],
      displayName: "Grok",
    });
    assert.match(grokMsg, /Grok \(grok\)/);
    assert.match(grokMsg, /"ask"/);
    assert.match(grokMsg, /supported permission modes: full/);
    assert.doesNotMatch(grokMsg, /escalat|switch to|use full|pass permissionMode|request full|retry with/i);

    const degradeMsg = describeUnsupportedPermission("dual", "auto", {
      kind: "unsupported",
      reason: "would_degrade_to_plan",
      supported: ["plan", "full"],
      displayName: "Dual",
    });
    assert.match(degradeMsg, /read-only "plan"/);
    assert.match(degradeMsg, /supported permission modes: plan, full/);
    assert.doesNotMatch(degradeMsg, /escalat|switch to|use full|pass permissionMode|request full|retry with/i);

    const emptyMsg = describeUnsupportedPermission("empty", "full", {
      kind: "unsupported",
      reason: "not_supported",
      supported: [],
      displayName: "Empty",
    });
    assert.match(emptyMsg, /supported permission modes: none/);

    assert.match(describeInvalidAppliedPermission("p", "ask", null), /did not confirm/);
    assert.match(describeInvalidAppliedPermission("p", "auto", "plan"), /read-only "plan"/);
    assert.match(describeInvalidAppliedPermission("p", "ask", "full"), /looser than/);
  });
});
