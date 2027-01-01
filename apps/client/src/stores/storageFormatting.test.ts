import assert from "node:assert/strict";
import { test } from "node:test";
import type { MaintenanceCompactResult, RpcResult } from "@suco/protocol/client";
import { tr, withFallbackLocale } from "./i18n.ts";
import { describeCompactResult, describeStorageHint, formatByteSize } from "./storageFormatting.ts";

const MIB = 1024 * 1024;
const GIB = 1024 * MIB;

const makeStorageInfo = (overrides: Partial<RpcResult<"storage.info">> = {}): RpcResult<"storage.info"> => ({
  environmentId: "11111111-1111-4111-8111-111111111111",
  dbBytes: 200 * MIB,
  walBytes: 24 * MIB,
  freelistBytes: 0,
  autoVacuum: "none",
  ftsBackfillPending: false,
  freeDiskBytes: 20 * GIB,
  requiredCompactBytes: 464 * MIB,
  activeTurns: 0,
  restoring: false,
  ...overrides,
});

const OK_COMPACT: Extract<MaintenanceCompactResult, { ok: true }> = {
  ok: true,
  beforeBytes: GIB,
  afterBytes: 600 * MIB,
  reclaimedBytes: 424 * MIB,
  autoVacuum: "incremental",
  prunedEvents: 12_000,
  prunedOutbox: 50,
  prunedReceipts: 4000,
  ftsRebuildScheduled: true,
};
const err = (message: string) => ({ tone: "error" as const, message });
const failed = (message: string) => describeCompactResult({ ok: false, code: "failed", message });

test("formatByteSize clamps non-finite/negative inputs and promotes 1024 and rounding boundaries", () => {
  for (const n of [-100, Number.NaN, Number.POSITIVE_INFINITY, 0]) assert.equal(formatByteSize(n), "0 B");
  for (const [input, expected] of [
    [1023, "1023 B"],
    [1023.6, "1.00 KB"],
    [1536, "1.50 KB"],
    [9.999 * 1024, "10.0 KB"],
    [99.96 * 1024, "100 KB"],
    [1023.6 * 1024, "1.00 MB"],
    [2 * 1024 * GIB, "2.00 TB"],
  ] as const) {
    assert.equal(formatByteSize(input), expected);
  }
});

test("describeStorageHint sums db+wal bytes, applies legacy vs incremental thresholds, and appends FTS suffix", () => {
  const size = "224 MB";
  withFallbackLocale("en", () => {
    const cases: readonly [Partial<RpcResult<"storage.info">>, string][] = [
      [{ freelistBytes: MIB - 1 }, tr("settings.data.storageHintLegacy", { size })],
      [
        { autoVacuum: "full", freelistBytes: 12 * MIB },
        tr("settings.data.storageHintLegacyReclaimable", { size, reclaimable: "12.0 MB" }),
      ],
      [
        { autoVacuum: "incremental", freelistBytes: 16 * MIB - 1 },
        tr("settings.data.storageHintIncremental", { size }),
      ],
      [
        { autoVacuum: "incremental", freelistBytes: 32 * MIB, ftsBackfillPending: true },
        tr("settings.data.storageHintWithFts", {
          base: tr("settings.data.storageHintIncrementalReclaimable", { size, reclaimable: "32.0 MB" }),
        }),
      ],
    ];
    for (const [overrides, expected] of cases) assert.equal(describeStorageHint(makeStorageInfo(overrides)), expected);
  });
});

test("describeCompactResult handles positive vs negative reclaim, partial disk params, timeout, and fallbacks", () => {
  const diskErr = { ok: false, code: "insufficient_disk_space", message: "full", requiredBytes: 2 * GIB } as const;
  withFallbackLocale("en", () => {
    assert.deepEqual(describeCompactResult(OK_COMPACT), {
      tone: "info",
      message: tr("settings.data.compactDoneReclaimed", { reclaimed: "424 MB", before: "1.00 GB", after: "600 MB" }),
    });
    assert.deepEqual(
      describeCompactResult({
        ...OK_COMPACT,
        beforeBytes: 600 * MIB,
        afterBytes: 620 * MIB,
        reclaimedBytes: -20 * MIB,
      }),
      { tone: "info", message: tr("settings.data.compactDone", { size: "620 MB" }) },
    );
    const space = tr("settings.data.compactErrorDiskSpace", { required: "2.00 GB", available: "512 MB" });
    assert.deepEqual(describeCompactResult({ ...diskErr, availableBytes: 512 * MIB }), err(space));
    assert.deepEqual(describeCompactResult(diskErr), err(tr("settings.data.compactErrorDiskSpaceUnknown")));
    assert.deepEqual(failed("timeout"), err(tr("settings.data.compactErrorTimeout")));
    assert.deepEqual(failed("SQLITE_IOERR"), err(tr("settings.data.compactFailed", { error: "SQLITE_IOERR" })));
    assert.deepEqual(failed("   "), err(tr("settings.data.compactFailed", { error: tr("common.unknownReason") })));
  });
});
