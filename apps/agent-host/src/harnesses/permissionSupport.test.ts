import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { PermissionMode } from "@suco/protocol";
import {
  canContinueRunningTurn,
  checkProviderPermission,
  describeInvalidAppliedPermission,
  describeUnsupportedPermission,
  openingAppliedPermissionMode,
  satisfiesPermissionMode,
  type PermissionCapabilityLookup,
} from "./permissionSupport.ts";

function lookup(
  entries: Record<string, { permissionModes: readonly PermissionMode[]; displayName?: string }>,
): PermissionCapabilityLookup {
  return {
    adapter(provider) {
      const entry = entries[provider];
      if (!entry) return undefined;
      return {
        displayName: entry.displayName ?? provider,
        capabilities: {
          steer: false,
          permissionModes: [...entry.permissionModes],
          contextBreakdown: false,
          promptSuggestions: false,
          ultracode: false,
          directGoalClear: false,
          accent: "foreground",
          mcpStatus: false,
        },
      };
    },
  };
}

describe("permissionSupport", () => {
  test("checkProviderPermission classifies unknown, exact, stricter, not_supported, and would_degrade_to_plan", () => {
    const providers = lookup({
      grok: { permissionModes: ["full"], displayName: "Grok" },
      dual: { permissionModes: ["plan", "full"], displayName: "Dual" },
      stricter: { permissionModes: ["ask", "full"], displayName: "Stricter" },
      none: { permissionModes: [], displayName: "None" },
    });

    assert.deepEqual(checkProviderPermission(providers, "missing", "ask"), { kind: "unknown_provider" });

    assert.deepEqual(checkProviderPermission(providers, "grok", "full"), {
      kind: "supported",
      resolution: { kind: "exact", mode: "full" },
      mode: "full",
      supported: ["full"],
      displayName: "Grok",
    });

    for (const mode of ["plan", "ask", "auto", "review"] as const) {
      assert.deepEqual(checkProviderPermission(providers, "grok", mode), {
        kind: "unsupported",
        reason: "not_supported",
        supported: ["full"],
        displayName: "Grok",
      });
    }

    assert.deepEqual(checkProviderPermission(providers, "dual", "auto"), {
      kind: "unsupported",
      reason: "would_degrade_to_plan",
      supported: ["plan", "full"],
      displayName: "Dual",
    });
    assert.deepEqual(checkProviderPermission(providers, "dual", "plan"), {
      kind: "supported",
      resolution: { kind: "exact", mode: "plan" },
      mode: "plan",
      supported: ["plan", "full"],
      displayName: "Dual",
    });

    assert.deepEqual(checkProviderPermission(providers, "stricter", "auto"), {
      kind: "supported",
      resolution: { kind: "stricter", mode: "ask" },
      mode: "ask",
      supported: ["ask", "full"],
      displayName: "Stricter",
    });

    assert.deepEqual(checkProviderPermission(providers, "none", "full"), {
      kind: "unsupported",
      reason: "not_supported",
      supported: [],
      displayName: "None",
    });
  });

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

  test("openingAppliedPermissionMode defaults to the passed target mode unless runtime reports an explicit value", () => {
    assert.deepEqual(openingAppliedPermissionMode("ask", undefined), { current: "ask", next: "ask" });
    assert.deepEqual(openingAppliedPermissionMode("auto", { current: "ask", next: "ask" }), {
      current: "ask",
      next: "ask",
    });
    assert.deepEqual(openingAppliedPermissionMode("ask", { current: null, next: null }), {
      current: null,
      next: null,
    });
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
