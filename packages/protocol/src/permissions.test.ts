import assert from "node:assert/strict";
import { test } from "node:test";
import { atLeastAsStrict, resolvePermissionMode } from "./permissions.ts";
import { PermissionMode, ProviderCapabilities } from "./providers.ts";

test("resolve every ceiling against every set of advertised modes without widening or losing write intent", () => {
  const order: PermissionMode[] = ["plan", "ask", "auto", "review", "full"];
  assert.deepEqual(PermissionMode.options, order);
  for (const requested of order) {
    for (let mask = 0; mask < 2 ** order.length; mask++) {
      const modes = order.filter((_, i) => mask & (1 << i)).toReversed();
      const expected = modes.find(
        (m) => order.indexOf(m) <= order.indexOf(requested) && (m === "plan") === (requested === "plan"),
      );
      const decision = resolvePermissionMode(requested, modes);
      if (expected) {
        assert.deepEqual(decision, { kind: expected === requested ? "exact" : "stricter", mode: expected });
        assert.ok(atLeastAsStrict(expected, requested));
      } else {
        assert.equal(decision.kind, "unsupported");
      }
    }
  }
});

test("missing or unknown capabilities never imply full access", () => {
  const caps = { steer: false, contextBreakdown: false, promptSuggestions: false, ultracode: false };
  assert.equal(ProviderCapabilities.safeParse(caps).success, false);
  assert.equal(ProviderCapabilities.safeParse({ ...caps, permissionModes: ["future"] }).success, false);
  assert.deepEqual(resolvePermissionMode("auto", ["plan", "full"]), {
    kind: "unsupported",
    reason: "would_degrade_to_plan",
  });
});
