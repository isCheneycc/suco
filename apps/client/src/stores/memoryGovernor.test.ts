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

function recordTrims(
  samples: readonly (readonly [atMs: number, mib: number])[],
  options?: Parameters<typeof createMemoryGovernor>[0],
) {
  const trims: Array<{ level: MemoryPressureLevel; at: number }> = [];
  let now = 0;
  const gov = createMemoryGovernor(options);
  gov.registerManagedCache({
    name: "probe",
    trim(level) {
      trims.push({ level, at: now });
    },
  });
  const levels: MemoryPressureLevel[] = [];
  for (const [atMs, mib] of samples) {
    now = atMs;
    levels.push(gov.reportMemoryFootprint(mib * MIB, atMs));
  }
  return { gov, trims, levels };
}

describe("MemoryGovernor hysteresis and cooldown", () => {
  test("transitions across normal / high / critical with hysteresis bands", () => {
    const levels: MemoryPressureLevel[] = [];
    const gov = createMemoryGovernor();
    const unsub = gov.registerMemoryPressureListener((level) => levels.push(level));

    assert.equal(gov.getMemoryPressureLevel(), "normal");

    const series: readonly [number, number, MemoryPressureLevel][] = [
      [1_000, 219, "normal"], // below highEnter (220 MiB)
      [2_000, 220, "high"], // crosses highEnter
      [3_000, 200, "high"], // stays high above highExit (195 MiB)
      [4_000, 300, "critical"], // crosses criticalEnter (300 MiB)
      [5_000, 270, "critical"], // stays critical above criticalExit (265 MiB)
      [6_000, 265, "high"], // <= criticalExit, > highExit
      [7_000, 195, "normal"], // <= highExit
      [8_000, 310, "critical"], // direct jump normal -> critical
      [9_000, 150, "normal"], // direct drop critical -> normal
    ];
    for (const [atMs, mib, expected] of series) {
      assert.equal(gov.reportMemoryFootprint(mib * MIB, atMs), expected);
    }

    assert.deepEqual(levels, ["high", "critical", "high", "normal", "critical", "normal"]);

    unsub();
    gov.reportMemoryFootprint(250 * MIB, 10_000);
    assert.equal(levels.length, 6);
  });

  test("enforces minimum interval and growth gate while trimming immediately on escalation", () => {
    const { trims } = recordTrims(
      [
        [1_000, 230], // normal -> high: immediate trim
        [5_000, 270], // within 10s cooldown: blocked despite +40 MiB
        [6_000, 310], // high -> critical: escalation bypasses cooldown/growth
        [16_000, 320], // +10 MiB (< 32 MiB): blocked after cooldown
        [15_999, 342], // >= 32 MiB growth but within cooldown
        [16_000, 342], // cooldown elapsed + >= 32 MiB growth: resumes trim
        [30_000, 150], // recovery to normal never trims
      ],
      { thresholds: { trimCooldownMs: 10_000, trimMaxCooldownMs: 60_000, trimGrowthBytes: 32 * MIB } },
    );

    assert.deepEqual(trims, [
      { level: "high", at: 1_000 },
      { level: "critical", at: 6_000 },
      { level: "critical", at: 16_000 },
    ]);
  });

  test("eliminates periodic 10s re-trims on a steady 380 MiB plateau and small jitter", () => {
    const plateau: Array<[number, number]> = [];
    for (let t = 0; t <= 60_000; t += 5_000) plateau.push([t, 380]);
    const jitter = [368, 392, 370, 395, 372, 390].map((mib, i): [number, number] => [65_000 + i * 5_000, mib]);

    const { trims, levels } = recordTrims([...plateau, ...jitter]);
    assert.ok(levels.every((level) => level === "critical"));
    assert.deepEqual(trims, [{ level: "critical", at: 0 }]);
  });

  test("resumes trimming after drop-then-rise within the same tier or after de-escalation", () => {
    const { trims, levels } = recordTrims([
      [0, 380], // enter critical -> trim #1 (baseline 380)
      [5_000, 320], // drops within critical -> baseline 320
      [10_000, 351], // +31 MiB (< 32 MiB) -> still quiet
      [15_000, 352], // +32 MiB above trough 320 (still < 380) -> trim #2, backoff 20s
      [20_000, 250], // de-escalates critical -> high, baseline 250, no trim
      [35_000, 282], // +32 MiB inside high after 20s -> trim #3 at high
    ]);

    assert.deepEqual(levels, ["critical", "critical", "critical", "critical", "high", "high"]);
    assert.deepEqual(trims, [
      { level: "critical", at: 0 },
      { level: "critical", at: 15_000 },
      { level: "high", at: 35_000 },
    ]);
  });

  test("backs off exponentially across repeated same-tier growth trims and resets on normal recovery or escalation", () => {
    const { trims } = recordTrims([
      [0, 310], // escalation -> trim #1 (next 10s)
      [10_000, 342], // +32 MiB @ +10s -> trim #2 (next 20s)
      [29_999, 380], // blocked (< 20s)
      [30_000, 380], // @ +20s -> trim #3 (next 40s)
      [69_999, 420], // blocked (< 40s)
      [70_000, 420], // @ +40s -> trim #4 (caps at 60s)
      [129_999, 460], // blocked (< 60s)
      [130_000, 460], // @ +60s -> trim #5
      [135_000, 150], // normal recovery resets baseline and backoff
      [140_000, 225], // re-enter high -> trim #6 (fresh 10s)
      [150_000, 260], // +35 MiB @ +10s -> trim #7 (proves reset from 60s)
      [152_000, 305], // high -> critical -> trim #8 (resets backoff to 10s)
      [162_000, 340], // +35 MiB @ +10s -> trim #9
    ]);

    assert.deepEqual(
      trims.map((item) => item.at),
      [0, 10_000, 30_000, 70_000, 130_000, 140_000, 150_000, 152_000, 162_000],
    );
  });

  test("handles notifyClear under active pressure without spurious re-trim and guards backward clock skew", () => {
    const trims: number[] = [];
    let currentNow = 0;
    const gov = createMemoryGovernor();
    gov.registerManagedCache({
      name: "clear-cache",
      trim() {
        trims.push(currentNow);
      },
    });

    currentNow = 10_000;
    gov.reportMemoryFootprint(320 * MIB, currentNow);
    gov.notifyClear();
    assert.equal(gov.getMemoryGovernorSnapshot().lastTrimAt, null);

    // Steady sample after clear only re-anchors baseline; growth resumes; backward clock jump re-anchors cooldown
    // without mutating diagnostic `lastTrimAt`.
    const observedAfterClear: Array<readonly [number, number | null]> = [];
    for (const [atMs, mib] of [
      [15_000, 320],
      [20_000, 352],
      [5_000, 390],
      [25_000, 390],
    ] as const) {
      currentNow = atMs;
      gov.reportMemoryFootprint(mib * MIB, atMs);
      observedAfterClear.push([trims.length, gov.getMemoryGovernorSnapshot().lastTrimAt]);
    }
    assert.deepEqual(trims, [10_000, 20_000, 25_000]);
    assert.deepEqual(observedAfterClear, [
      [1, null],
      [2, 20_000],
      [2, 20_000],
      [3, 25_000],
    ]);

    // Same-tier backward clock jump on a fresh episode keeps `lastTrimAt` at the last real trim until cooldown elapses.
    const gov2 = createMemoryGovernor();
    let trimCount = 0;
    gov2.registerManagedCache({
      name: "skew-cache",
      trim() {
        trimCount++;
      },
    });
    const observedSkew: Array<readonly [number, number | null]> = [];
    for (const [atMs, mib] of [
      [20_000, 380],
      [5_000, 380],
      [10_000, 412],
      [15_000, 412],
    ] as const) {
      gov2.reportMemoryFootprint(mib * MIB, atMs);
      observedSkew.push([trimCount, gov2.getMemoryGovernorSnapshot().lastTrimAt]);
    }
    assert.deepEqual(observedSkew, [
      [1, 20_000],
      [1, 20_000],
      [1, 20_000],
      [2, 15_000],
    ]);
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
