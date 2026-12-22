import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  conversationBudgetScaleForPressure,
  createMemoryGovernor,
  DEFAULT_MEMORY_THRESHOLDS,
  effectiveSlotIdleMs,
  type MemoryPressureLevel,
  slotIdleScaleForPressure,
} from "./memoryGovernor.ts";

const MIB = 1024 * 1024;

describe("MemoryGovernor hysteresis and cooldown", () => {
  test("transitions across normal / high / critical with hysteresis bands", () => {
    const levels: MemoryPressureLevel[] = [];
    const gov = createMemoryGovernor();
    const unsub = gov.registerMemoryPressureListener((level) => levels.push(level));

    assert.equal(gov.getMemoryPressureLevel(), "normal");

    // Below highEnter (220 MiB) stays normal.
    assert.equal(gov.reportMemoryFootprint(219 * MIB, 1_000), "normal");
    // Crosses highEnter -> high.
    assert.equal(gov.reportMemoryFootprint(220 * MIB, 2_000), "high");
    // Drops to 200 MiB (still above highExit 195 MiB) -> stays high (hysteresis).
    assert.equal(gov.reportMemoryFootprint(200 * MIB, 3_000), "high");
    // Crosses criticalEnter (300 MiB) -> critical.
    assert.equal(gov.reportMemoryFootprint(300 * MIB, 4_000), "critical");
    // Drops to 270 MiB (above criticalExit 265 MiB) -> stays critical.
    assert.equal(gov.reportMemoryFootprint(270 * MIB, 5_000), "critical");
    // Drops to 265 MiB (<= criticalExit, > highExit) -> high.
    assert.equal(gov.reportMemoryFootprint(265 * MIB, 6_000), "high");
    // Drops to 195 MiB (<= highExit) -> normal.
    assert.equal(gov.reportMemoryFootprint(195 * MIB, 7_000), "normal");
    // Direct jump normal -> critical and direct drop critical -> normal.
    assert.equal(gov.reportMemoryFootprint(310 * MIB, 8_000), "critical");
    assert.equal(gov.reportMemoryFootprint(150 * MIB, 9_000), "normal");

    assert.deepEqual(levels, ["high", "critical", "high", "normal", "critical", "normal"]);

    unsub();
    gov.reportMemoryFootprint(250 * MIB, 10_000);
    assert.equal(levels.length, 6);
  });

  test("enforces trim cooldown while trimming immediately on escalation", () => {
    const trims: Array<{ level: MemoryPressureLevel; at: number }> = [];
    let currentNow = 0;
    const gov = createMemoryGovernor({ thresholds: { trimCooldownMs: 10_000 } });
    gov.registerManagedCache({
      name: "test-cache",
      trim(level) {
        trims.push({ level, at: currentNow });
      },
    });

    // Normal -> high triggers immediate trim.
    currentNow = 1_000;
    gov.reportMemoryFootprint(230 * MIB, currentNow);
    assert.deepEqual(trims, [{ level: "high", at: 1_000 }]);

    // Sustained high within cooldown does not trim again.
    currentNow = 5_000;
    gov.reportMemoryFootprint(240 * MIB, currentNow);
    assert.equal(trims.length, 1);

    // Escalation high -> critical bypasses cooldown and trims immediately.
    currentNow = 6_000;
    gov.reportMemoryFootprint(310 * MIB, currentNow);
    assert.deepEqual(trims, [
      { level: "high", at: 1_000 },
      { level: "critical", at: 6_000 },
    ]);

    // Sustained critical within cooldown does not re-trim.
    currentNow = 15_999;
    gov.reportMemoryFootprint(320 * MIB, currentNow);
    assert.equal(trims.length, 2);

    // Once cooldown elapses, sustained critical trims again.
    currentNow = 16_000;
    gov.reportMemoryFootprint(320 * MIB, currentNow);
    assert.equal(trims.length, 3);
    assert.deepEqual(trims[2], { level: "critical", at: 16_000 });

    // Recovery to normal never calls trim.
    currentNow = 30_000;
    gov.reportMemoryFootprint(150 * MIB, currentNow);
    assert.equal(trims.length, 3);
  });

  test("ignores invalid footprint samples without corrupting state", () => {
    const gov = createMemoryGovernor();
    assert.equal(gov.reportMemoryFootprint(Number.NaN, 100), "normal");
    assert.equal(gov.reportMemoryFootprint(Number.POSITIVE_INFINITY, 200), "normal");
    assert.equal(gov.reportMemoryFootprint(-10, 300), "normal");
    assert.equal(gov.getMemoryGovernorSnapshot().lastFootprintBytes, null);
    assert.equal(gov.getMemoryGovernorSnapshot().lastUpdatedAt, null);
  });

  test("serializes synchronous nested reportMemoryFootprint calls and coalesces to the latest sample", () => {
    const trace: string[] = [];
    const gov = createMemoryGovernor();
    let injected = false;

    gov.registerMemoryPressureListener((level) => {
      trace.push(`listener1:${level}`);
      if (!injected && level === "high") {
        injected = true;
        // First nested call escalates to critical; second overwrites with normal recovery (latest wins).
        gov.reportMemoryFootprint(310 * MIB, 1_100);
        gov.reportMemoryFootprint(150 * MIB, 1_200);
      }
    });
    gov.registerMemoryPressureListener((level) => {
      trace.push(`listener2:${level}`);
    });
    gov.registerManagedCache({
      name: "c1",
      trim(level) {
        trace.push(`trim:${level}`);
      },
    });

    // Outer call runs high fan-out (listeners + trim) completely before draining the coalesced latest nested sample (normal).
    const finalLevel = gov.reportMemoryFootprint(230 * MIB, 1_000);
    assert.equal(finalLevel, "normal");
    assert.equal(gov.getMemoryGovernorSnapshot().lastFootprintBytes, 150 * MIB);
    assert.equal(gov.getMemoryGovernorSnapshot().lastUpdatedAt, 1_200);
    assert.deepEqual(trace, ["listener1:high", "listener2:high", "trim:high", "listener1:normal", "listener2:normal"]);
  });
});

describe("MemoryGovernor cache registry and lifecycle fan-out", () => {
  test("dispatches lifecycle notifications and aggregates snapshot bytes", () => {
    const events: string[] = [];
    const gov = createMemoryGovernor();
    const unregisterA = gov.registerManagedCache({
      name: "alpha",
      estimatedBytes: () => 4096,
      onThreadDeleted: (id) => events.push(`alpha:del:${id}`),
      onTabClosed: (owner, tabId) => events.push(`alpha:tab:${owner}:${tabId}`),
      onReset: () => events.push("alpha:reset"),
      onClear: () => events.push("alpha:clear"),
      trim: (level) => events.push(`alpha:trim:${level}`),
    });
    gov.registerManagedCache({
      name: "beta",
      estimatedBytes: () => 1024,
      onThreadDeleted: (id) => events.push(`beta:del:${id}`),
    });
    gov.registerManagedCache({
      name: "gamma",
      onClear: () => events.push("gamma:clear"),
    });

    gov.notifyThreadDeleted("t1");
    gov.notifyTabClosed("owner-1", 7);
    gov.notifyReset();
    gov.reportMemoryFootprint(DEFAULT_MEMORY_THRESHOLDS.highEnterBytes, 5_000);
    gov.notifyClear();

    assert.deepEqual(events, [
      "alpha:del:t1",
      "beta:del:t1",
      "alpha:tab:owner-1:7",
      "alpha:reset",
      "alpha:trim:high",
      "alpha:clear",
      "gamma:clear",
    ]);

    const snap = gov.getMemoryGovernorSnapshot();
    assert.equal(snap.level, "high");
    assert.equal(snap.lastFootprintBytes, DEFAULT_MEMORY_THRESHOLDS.highEnterBytes);
    assert.equal(snap.lastUpdatedAt, 5_000);
    assert.equal(snap.lastTrimAt, null); // reset by notifyClear
    assert.equal(snap.totalEstimatedBytes, 5120);
    assert.deepEqual(snap.caches, [
      { name: "alpha", estimatedBytes: 4096 },
      { name: "beta", estimatedBytes: 1024 },
      { name: "gamma", estimatedBytes: null },
    ]);

    unregisterA();
    events.length = 0;
    gov.notifyThreadDeleted("t2");
    assert.deepEqual(events, ["beta:del:t2"]);
  });

  test("isolates errors in one cache so sibling caches still run", () => {
    const errors: string[] = [];
    const seen: string[] = [];
    const gov = createMemoryGovernor({ onError: (source) => errors.push(source) });
    gov.registerManagedCache({
      name: "broken",
      estimatedBytes: () => {
        throw new Error("boom");
      },
      onClear: () => {
        throw new Error("clear boom");
      },
    });
    gov.registerManagedCache({
      name: "healthy",
      estimatedBytes: () => 500,
      onClear: () => seen.push("healthy"),
    });

    gov.notifyClear();
    const snap = gov.getMemoryGovernorSnapshot();
    assert.deepEqual(seen, ["healthy"]);
    assert.equal(snap.totalEstimatedBytes, 500);
    assert.deepEqual(errors, ["cache(broken).onClear", "cache(broken).estimatedBytes"]);
  });

  test("forwards optional liveThreadIds set on notifyReset", () => {
    const received: Array<readonly string[] | null> = [];
    const gov = createMemoryGovernor();
    gov.registerManagedCache({
      name: "resettable",
      onReset(liveThreadIds) {
        received.push(liveThreadIds ? [...liveThreadIds].toSorted() : null);
      },
    });

    gov.notifyReset(new Set(["t2", "t1"]));
    gov.notifyReset();
    assert.deepEqual(received, [["t1", "t2"], null]);
  });
});

describe("pressure scaling helpers", () => {
  test("computes slot idle scales and conversation budget scales", () => {
    assert.equal(slotIdleScaleForPressure("normal"), 1);
    assert.equal(slotIdleScaleForPressure("high"), 0.25);
    assert.equal(slotIdleScaleForPressure("critical"), 0);

    assert.equal(effectiveSlotIdleMs(60_000, "normal"), 60_000);
    assert.equal(effectiveSlotIdleMs(60_000, "high"), 15_000);
    assert.equal(effectiveSlotIdleMs(60_000, "critical"), 0);
    assert.equal(effectiveSlotIdleMs(Number.POSITIVE_INFINITY, "critical"), Number.POSITIVE_INFINITY);

    assert.equal(conversationBudgetScaleForPressure("normal"), 1);
    assert.equal(conversationBudgetScaleForPressure("high"), 0.5);
    assert.equal(conversationBudgetScaleForPressure("critical"), 0.25);
  });
});
