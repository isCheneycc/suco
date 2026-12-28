import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { fingerprintOpenUiFenceBody } from "@suco/shared";
import type { MarkdownDocument } from "./fileLinks.ts";
import { notifyClear, notifyReset, notifyThreadDeleted, reportMemoryFootprint } from "./memoryGovernor.ts";
import {
  allocOpenUiInstanceId,
  countOpenUiCustomSlots,
  createOpenUiBlockStateStore,
  isOpenUiActionEventAllowed,
  isOpenUiDiagnosticEventAllowed,
  isOpenUiSourceOversized,
  isOpenUiStateChangeEventAllowed,
  loadOpenUiBlockState,
  normalizeOpenUiDocument,
  normalizeOpenUiStateJson,
  OPENUI_BLOCK_STATE_MAX_BYTES,
  OPENUI_BLOCK_STATE_MAX_ENTRIES,
  OPENUI_BLOCK_STATE_MAX_ITEM_BYTES,
  OPENUI_BRIDGE_VERSION,
  openUiBlockStateKey,
  type OpenUiFenceSlice,
  type OpenUiSnapshot,
  resolveOpenUiFence,
  resolveOpenUiSearchText,
  saveOpenUiBlockState,
  scanOpenUiFences,
  shouldOpenUiDegrade,
  transitionOpenUiSnapshot,
} from "./openUiBlockState.ts";
import { findDocumentSearchRanges } from "./textSearchRanges.ts";

function mkSlice(index: number, code: string, info = "", closed = true): OpenUiFenceSlice {
  return {
    index,
    budgetIndex: index,
    withinBudget: true,
    version: { kind: "supported", version: 1 },
    info,
    code,
    closed,
  };
}

describe("openUiBlockState", () => {
  test("anchors block state keys cleanly and rejects anonymous or NUL-injected identifiers", () => {
    assert.equal(openUiBlockStateKey("t1", "m1", "fence", 0), "t1\u0000m1\u0000fence\u00000");
    assert.equal(openUiBlockStateKey("t1", "m1", "block", 2.9), "t1\u0000m1\u0000block\u00002");
    assert.equal(openUiBlockStateKey("", "m1", "fence", 0), null);
    assert.equal(openUiBlockStateKey("t1", "   ", "fence", 0), null);
    assert.equal(openUiBlockStateKey("t\u00001", "m1", "fence", 0), null);
    assert.equal(openUiBlockStateKey("t1", "m\u00001", "fence", 0), null);
  });

  test("normalizes valid JSON objects and rejects non-objects, empty objects, and oversized payloads", () => {
    assert.equal(normalizeOpenUiStateJson('{"$count":4}'), '{"$count":4}');
    assert.equal(normalizeOpenUiStateJson("  {}  "), null);
    assert.equal(normalizeOpenUiStateJson("[]"), null);
    assert.equal(normalizeOpenUiStateJson("not json"), null);
    assert.equal(normalizeOpenUiStateJson('{"$big":"' + "a".repeat(200) + '"}', 128), null);
  });

  test("enforces block isolation, LRU/byte capacity, thread cleanup, reset, and clear without pressure trim", () => {
    assert.equal(OPENUI_BLOCK_STATE_MAX_ENTRIES, 64);
    assert.equal(OPENUI_BLOCK_STATE_MAX_BYTES, 1024 * 1024);
    assert.equal(OPENUI_BLOCK_STATE_MAX_ITEM_BYTES, 64 * 1024);

    const store = createOpenUiBlockStateStore({ maxEntries: 4, maxBytes: 4096, maxItemBytes: 1024 });
    assert.equal("trim" in store, false);

    const k1 = openUiBlockStateKey("t1", "m1", "fence", 0)!;
    const k2 = openUiBlockStateKey("t1", "m1", "fence", 1)!;
    const k3 = openUiBlockStateKey("t2", "m1", "fence", 0)!;

    assert.equal(store.set(k1, '{"$step":1}'), true);
    assert.equal(store.set(k2, '{"$step":2}'), true);
    assert.equal(store.set(k3, '{"$step":3}'), true);
    assert.equal(store.get(k1), '{"$step":1}');
    assert.equal(store.get(k2), '{"$step":2}');
    assert.equal(store.get(k3), '{"$step":3}');

    // Anonymous keys are never stored.
    assert.equal(store.set(null, '{"$x":1}'), false);
    assert.equal(store.size(), 3);

    // Oversized single item is rejected without evicting existing entries.
    const kBig = openUiBlockStateKey("t2", "m-big", "fence", 0)!;
    assert.equal(store.set(kBig, `{"$big":"${"x".repeat(600)}"}`), false);
    assert.equal(store.size(), 3);

    // Deleting one thread leaves other threads intact.
    assert.equal(store.deleteThread("t1"), 2);
    assert.equal(store.get(k1), null);
    assert.equal(store.get(k2), null);
    assert.equal(store.get(k3), '{"$step":3}');

    // Reset with liveThreadIds keeps only live threads; reset without args clears all.
    store.set(k1, '{"$step":9}');
    store.reset(new Set(["t2"]));
    assert.equal(store.get(k1), null);
    assert.equal(store.get(k3), '{"$step":3}');
    store.reset();
    assert.equal(store.size(), 0);

    // Clear removes all entries.
    store.set(k3, '{"$step":4}');
    store.clear();
    assert.equal(store.size(), 0);

    // Evicted entries via LRU cap leave zero stale thread index entries and report accurate deleteThread counts.
    for (let i = 0; i < 8; i++) {
      store.set(openUiBlockStateKey("t-evict", `m-${i}`, "openuiFence", 0)!, `{"$n":${i}}`);
    }
    assert.equal(store.size(), 4);
    assert.equal(store.get(openUiBlockStateKey("t-evict", "m-0", "openuiFence", 0)!), null);
    assert.equal(store.get(openUiBlockStateKey("t-evict", "m-7", "openuiFence", 0)!), '{"$n":7}');
    assert.equal(store.deleteThread("t-evict"), 4);
    assert.equal(store.size(), 0);
    assert.equal(store.estimatedBytes(), 0);

    // Byte-cap eviction removes oldest entries even when count is below maxEntries.
    const byteStore = createOpenUiBlockStateStore({ maxEntries: 10, maxBytes: 1024, maxItemBytes: 512 });
    for (let i = 0; i < 4; i++) {
      assert.equal(
        byteStore.set(openUiBlockStateKey("t-byte", `m-${i}`, "openuiFence", 0)!, `{"$v":"${"a".repeat(160)}"}`),
        true,
      );
    }
    assert.ok(byteStore.estimatedBytes() <= 1024);
    assert.ok(byteStore.size() < 4);
    assert.equal(byteStore.get(openUiBlockStateKey("t-byte", "m-0", "openuiFence", 0)!), null);
    assert.notEqual(byteStore.get(openUiBlockStateKey("t-byte", "m-3", "openuiFence", 0)!), null);
  });

  test("preserves unsubmitted OpenUI snapshots across high/critical memory pressure while honoring lifecycle cleanup", () => {
    const MIB = 1024 * 1024;
    const keyA = openUiBlockStateKey("t-pressure-a", "m1", "openuiFence", 0)!;
    const keyB = openUiBlockStateKey("t-pressure-b", "m1", "openuiFence", 0)!;
    try {
      assert.equal(saveOpenUiBlockState(keyA, '{"$draft":"keep-me"}'), true);
      assert.equal(saveOpenUiBlockState(keyB, '{"$draft":"keep-b"}'), true);

      // High pressure, critical 380 MiB 0..60s plateau, and subsequent +40 MiB growth trim must all preserve state.
      assert.equal(reportMemoryFootprint(240 * MIB, 0), "high");
      assert.equal(loadOpenUiBlockState(keyA), '{"$draft":"keep-me"}');
      for (let t = 5_000; t <= 60_000; t += 5_000) {
        assert.equal(reportMemoryFootprint(380 * MIB, t), "critical");
      }
      assert.equal(reportMemoryFootprint(420 * MIB, 70_000), "critical");
      assert.equal(loadOpenUiBlockState(keyA), '{"$draft":"keep-me"}');
      assert.equal(loadOpenUiBlockState(keyB), '{"$draft":"keep-b"}');

      // Explicit lifecycle events still reclaim OpenUI state cleanly.
      notifyThreadDeleted("t-pressure-a");
      assert.equal(loadOpenUiBlockState(keyA), null);
      assert.equal(loadOpenUiBlockState(keyB), '{"$draft":"keep-b"}');

      notifyReset(new Set(["other-thread"]));
      assert.equal(loadOpenUiBlockState(keyB), null);

      assert.equal(saveOpenUiBlockState(keyB, '{"$draft":"again"}'), true);
      notifyClear();
      assert.equal(loadOpenUiBlockState(keyB), null);
    } finally {
      notifyClear();
      reportMemoryFootprint(0, 80_000);
    }
  });

  test("allocOpenUiInstanceId is process-global monotonic and never resets across remounts", () => {
    const a = allocOpenUiInstanceId();
    const b = allocOpenUiInstanceId();
    const c = allocOpenUiInstanceId();
    assert.ok(a > 0);
    assert.equal(b, a + 1);
    assert.equal(c, b + 1);
  });

  test("transitionOpenUiSnapshot preserves instanceId across 3-block sequential streaming closure, message end, theme, and lock changes", () => {
    const full = [
      "```openui",
      'root = Col([Title("小费计算器", "md"), Slider($bill, 50, 500, 10)])',
      "$bill = 100",
      "```",
      "",
      "```openui",
      'root = Col([Title("给植物浇水", "md"), Select($plant, ["绿萝", "多肉"])])',
      '$plant = "绿萝"',
      "```",
      "",
      "```openui",
      'root = Col([Title("通勤预算", "md"), SubmitButton("确认", "confirm_commute", "确认方案")])',
      "```",
    ].join("\n");

    let nextId = 100;
    const alloc = () => nextId++;
    const snapshots: (OpenUiSnapshot | null)[] = [null, null, null];
    const initialInstanceIds: (number | null)[] = [null, null, null];

    // Character-by-character streaming across all 3 blocks: instanceId must NEVER change on stream chunks or fence closure.
    for (let len = 1; len <= full.length; len++) {
      const slices = scanOpenUiFences(full.slice(0, len), true);
      for (let idx = 0; idx < 3; idx++) {
        const s = slices.find((x) => x.index === idx);
        if (!s || s.version.kind !== "supported") continue;
        const next = transitionOpenUiSnapshot(
          snapshots[idx]!,
          {
            blockId: `t1\u0000m1\u0000openuiFence\u0000${idx}`,
            source: s.code,
            phase: s.closed ? "final" : "streaming",
            readOnly: true,
            canSubmit: false,
            theme: "dark",
            submittedActionIds: [],
            pendingActionIds: [],
          },
          alloc,
        );
        snapshots[idx] = next;
        if (initialInstanceIds[idx] === null) {
          initialInstanceIds[idx] = next.instanceId;
        } else {
          assert.equal(next.instanceId, initialInstanceIds[idx], `block ${idx} instanceId must stay constant`);
        }
      }
    }

    assert.deepEqual(initialInstanceIds, [100, 101, 102]);

    // Message finishes (`readOnly: true -> false`, `canSubmit: true`): same instanceId, contentRevision unchanged.
    const b2BeforeEnd = snapshots[2]!;
    const b2Interactive = transitionOpenUiSnapshot(
      b2BeforeEnd,
      {
        blockId: b2BeforeEnd.blockId,
        source: b2BeforeEnd.source,
        phase: "final",
        readOnly: false,
        canSubmit: true,
        theme: "dark",
        submittedActionIds: [],
        pendingActionIds: [],
      },
      alloc,
    );
    assert.equal(b2Interactive.instanceId, 102);
    assert.equal(b2Interactive.revision, b2BeforeEnd.revision + 1);
    assert.equal(b2Interactive.contentRevision, b2BeforeEnd.contentRevision);

    // Identical input returns exact same reference without bumping revision.
    const sameRef = transitionOpenUiSnapshot(
      b2Interactive,
      {
        blockId: b2Interactive.blockId,
        source: b2Interactive.source,
        phase: "final",
        readOnly: false,
        canSubmit: true,
        theme: "dark",
        submittedActionIds: [],
        pendingActionIds: [],
      },
      alloc,
    );
    assert.strictEqual(sameRef, b2Interactive);

    // Theme toggle, submit lock, and archive (`canSubmit: false`) all preserve instanceId AND contentRevision.
    const afterTheme = transitionOpenUiSnapshot(
      b2Interactive,
      {
        blockId: b2Interactive.blockId,
        source: b2Interactive.source,
        phase: "final",
        readOnly: false,
        canSubmit: true,
        theme: "light",
        submittedActionIds: ["confirm_commute"],
        pendingActionIds: [],
      },
      alloc,
    );
    assert.equal(afterTheme.instanceId, 102);
    assert.equal(afterTheme.revision, b2Interactive.revision + 1);
    assert.equal(afterTheme.contentRevision, b2Interactive.contentRevision);
    assert.equal(afterTheme.bridgeVersion, OPENUI_BRIDGE_VERSION);
  });

  test("transitionOpenUiSnapshot loads initialStateJson only once on new restorable finalized instance and resets on blockId change or explicit reset", () => {
    let nextId = 1;
    const alloc = () => nextId++;
    let cacheValue: string | null = '{"$bill":220}';
    let loadCalls = 0;
    const loadInitialState = () => {
      loadCalls += 1;
      return cacheValue;
    };

    // Finalized read-only (e.g. recordedOnly) mount must NOT load persisted state.
    const recorded = transitionOpenUiSnapshot(
      null,
      {
        blockId: "t1\u0000m1\u0000openuiFence\u00000",
        source: 'root = Col([Text("Hi")])',
        phase: "final",
        readOnly: true,
        canSubmit: false,
        theme: "light",
        submittedActionIds: [],
        pendingActionIds: [],
        loadInitialState,
      },
      alloc,
    );
    assert.equal(recorded.instanceId, 1);
    assert.equal(recorded.initialStateJson, null);
    assert.equal(loadCalls, 0);

    // Exiting recorded-only via explicit `reset: true` allocates a new instance and reads cache once.
    const interactive = transitionOpenUiSnapshot(
      recorded,
      {
        blockId: recorded.blockId,
        source: recorded.source,
        phase: "final",
        readOnly: false,
        canSubmit: true,
        theme: "light",
        submittedActionIds: [],
        pendingActionIds: [],
        reset: true,
        loadInitialState,
      },
      alloc,
    );
    assert.equal(interactive.instanceId, 2);
    assert.equal(interactive.revision, 1);
    assert.equal(interactive.contentRevision, 1);
    assert.equal(interactive.initialStateJson, '{"$bill":220}');
    assert.equal(loadCalls, 1);

    // Subsequent theme / lock / source updates on the SAME instanceId never re-read cache.
    cacheValue = '{"$bill":999}';
    const afterTheme = transitionOpenUiSnapshot(
      interactive,
      {
        blockId: interactive.blockId,
        source: interactive.source,
        phase: "final",
        readOnly: false,
        canSubmit: true,
        theme: "dark",
        submittedActionIds: ["submit_1"],
        pendingActionIds: [],
        loadInitialState,
      },
      alloc,
    );
    assert.equal(afterTheme.instanceId, 2);
    assert.equal(afterTheme.initialStateJson, '{"$bill":220}');
    assert.equal(loadCalls, 1);

    // Recycling to another blockId allocates a new instanceId and reads the new block's cache once.
    const recycled = transitionOpenUiSnapshot(
      afterTheme,
      {
        blockId: "t1\u0000m2\u0000openuiFence\u00000",
        source: 'root = Col([Text("Other")])',
        phase: "final",
        readOnly: false,
        canSubmit: true,
        theme: "dark",
        submittedActionIds: [],
        pendingActionIds: [],
        loadInitialState,
      },
      alloc,
    );
    assert.equal(recycled.instanceId, 3);
    assert.equal(recycled.revision, 1);
    assert.equal(recycled.contentRevision, 1);
    assert.equal(recycled.initialStateJson, '{"$bill":999}');
    assert.equal(loadCalls, 2);
  });

  test("graded callback guards enforce per-event-type validation and shouldOpenUiDegrade ignores height/settled", () => {
    const snap: OpenUiSnapshot = {
      bridgeVersion: 1,
      blockId: "t1\u0000m1\u0000openuiFence\u00000",
      instanceId: 7,
      revision: 5,
      contentRevision: 2,
      source: 'root = Col([Text("Hi")])',
      phase: "final",
      readOnly: false,
      canSubmit: true,
      theme: "dark",
      submittedActionIds: [],
      pendingActionIds: [],
      initialStateJson: null,
    };

    // status/error require exact blockId + instanceId + revision.
    assert.equal(isOpenUiDiagnosticEventAllowed(snap, { blockId: snap.blockId, instanceId: 7, revision: 5 }), true);
    assert.equal(isOpenUiDiagnosticEventAllowed(snap, { blockId: snap.blockId, instanceId: 7, revision: 4 }), false);
    assert.equal(isOpenUiDiagnosticEventAllowed(snap, { blockId: snap.blockId, instanceId: 6, revision: 5 }), false);
    assert.equal(isOpenUiDiagnosticEventAllowed(snap, { blockId: "other", instanceId: 7, revision: 5 }), false);

    // stateChange validates blockId + instanceId + !readOnly && phase === "final" (immune to theme/lock revision changes).
    assert.equal(isOpenUiStateChangeEventAllowed(snap, { blockId: snap.blockId, instanceId: 7 }), true);
    assert.equal(isOpenUiStateChangeEventAllowed(snap, { blockId: snap.blockId, instanceId: 6 }), false);
    assert.equal(
      isOpenUiStateChangeEventAllowed({ ...snap, readOnly: true }, { blockId: snap.blockId, instanceId: 7 }),
      false,
    );
    assert.equal(
      isOpenUiStateChangeEventAllowed({ ...snap, phase: "streaming" }, { blockId: snap.blockId, instanceId: 7 }),
      false,
    );

    // action validates blockId + instanceId + contentRevision + live permissions (immune to theme revision changes).
    assert.equal(
      isOpenUiActionEventAllowed(snap, {
        blockId: snap.blockId,
        instanceId: 7,
        contentRevision: 2,
        type: "submit",
      }),
      true,
    );
    assert.equal(
      isOpenUiActionEventAllowed(snap, {
        blockId: snap.blockId,
        instanceId: 7,
        contentRevision: 1,
        type: "submit",
      }),
      false,
    );
    // Archived thread (`canSubmit: false`) blocks `submit` while still allowing `open_file` / `open_url`.
    const archivedSnap: OpenUiSnapshot = { ...snap, canSubmit: false };
    assert.equal(
      isOpenUiActionEventAllowed(archivedSnap, {
        blockId: snap.blockId,
        instanceId: 7,
        contentRevision: 2,
        type: "submit",
      }),
      false,
    );
    assert.equal(
      isOpenUiActionEventAllowed(archivedSnap, {
        blockId: snap.blockId,
        instanceId: 7,
        contentRevision: 2,
        type: "open_file",
      }),
      true,
    );

    // shouldOpenUiDegrade is driven strictly by native availability and explicit `state === "rejected"`.
    assert.equal(shouldOpenUiDegrade(snap, false, null), true);
    assert.equal(shouldOpenUiDegrade(snap, true, null), false);
    assert.equal(
      shouldOpenUiDegrade(snap, true, {
        blockId: snap.blockId,
        instanceId: 7,
        revision: 5,
        contentRevision: 2,
        state: "waiting",
      }),
      false,
    );
    assert.equal(
      shouldOpenUiDegrade(snap, true, {
        blockId: snap.blockId,
        instanceId: 7,
        revision: 5,
        contentRevision: 2,
        state: "accepted",
      }),
      false,
    );
    const rejectedStatus = {
      blockId: snap.blockId,
      instanceId: 7,
      revision: 5,
      contentRevision: 2,
      state: "rejected" as const,
      failureCode: "missing_root" as const,
    };
    assert.equal(shouldOpenUiDegrade(snap, true, rejectedStatus), true);
    // Theme toggle bumps `revision` to 6 without changing `contentRevision`: stays degraded without remount flash.
    assert.equal(shouldOpenUiDegrade({ ...snap, revision: 6, theme: "light" }, true, rejectedStatus), true);
    // New `contentRevision` clears old rejection.
    assert.equal(shouldOpenUiDegrade({ ...snap, revision: 6, contentRevision: 3 }, true, rejectedStatus), false);
  });

  test("resolveOpenUiFence enforces single source of truth across stale, missing, pending, unsupported, budget, oversized, and ready states", () => {
    const validSlice: OpenUiFenceSlice = {
      index: 0,
      budgetIndex: 0,
      withinBudget: true,
      version: { kind: "supported" as const, version: 1 as const },
      info: "",
      code: 'root = Title("Ok")',
      closed: true,
    };

    // Stale claim is suppressed immediately.
    assert.deepEqual(
      resolveOpenUiFence({
        slice: validSlice,
        occurrenceIndex: 0,
        isMessageStreaming: true,
        isClaimActive: false,
        isLiveTruncated: false,
        isRecordedOnly: false,
        hasActionPort: false,
      }),
      { kind: "stale" },
    );

    // Missing slice NEVER falls back to block.code: streaming -> pending, finalized -> unmatched.
    assert.deepEqual(
      resolveOpenUiFence({
        slice: undefined,
        occurrenceIndex: 0,
        isMessageStreaming: true,
        isClaimActive: true,
        isLiveTruncated: false,
        isRecordedOnly: false,
        hasActionPort: false,
      }),
      { kind: "pending" },
    );
    assert.deepEqual(
      resolveOpenUiFence({
        slice: undefined,
        occurrenceIndex: 0,
        isMessageStreaming: false,
        isClaimActive: true,
        isLiveTruncated: false,
        isRecordedOnly: false,
        hasActionPort: true,
      }),
      { kind: "unmatched" },
    );
    assert.deepEqual(
      resolveOpenUiFence({
        slice: validSlice,
        occurrenceIndex: -1,
        isMessageStreaming: false,
        isClaimActive: true,
        isLiveTruncated: false,
        isRecordedOnly: false,
        hasActionPort: true,
      }),
      { kind: "unmatched" },
    );

    // Pending version waits silently; unsupported version degrades with exact reason.
    assert.deepEqual(
      resolveOpenUiFence({
        slice: { ...validSlice, version: { kind: "pending" }, closed: false },
        occurrenceIndex: 0,
        isMessageStreaming: true,
        isClaimActive: true,
        isLiveTruncated: false,
        isRecordedOnly: false,
        hasActionPort: false,
      }),
      { kind: "pending" },
    );
    assert.deepEqual(
      resolveOpenUiFence({
        slice: { ...validSlice, version: { kind: "unsupported", info: "v2" } },
        occurrenceIndex: 0,
        isMessageStreaming: false,
        isClaimActive: true,
        isLiveTruncated: false,
        isRecordedOnly: false,
        hasActionPort: true,
      }),
      { kind: "unsupported", reason: "unsupported_openui_version:v2", raw: validSlice.code },
    );

    // Over shared 4-block budget degrades with budget_exceeded:4.
    assert.deepEqual(
      resolveOpenUiFence({
        slice: { ...validSlice, budgetIndex: 4, withinBudget: false },
        occurrenceIndex: 0,
        isMessageStreaming: false,
        isClaimActive: true,
        isLiveTruncated: false,
        isRecordedOnly: false,
        hasActionPort: true,
      }),
      { kind: "unsupported", reason: "budget_exceeded:4", raw: validSlice.code },
    );

    // Over 64 KiB cap degrades with openui_oversized.
    const huge = "a".repeat(64 * 1024 + 10);
    assert.deepEqual(
      resolveOpenUiFence({
        slice: { ...validSlice, code: huge },
        occurrenceIndex: 0,
        isMessageStreaming: false,
        isClaimActive: true,
        isLiveTruncated: false,
        isRecordedOnly: false,
        hasActionPort: true,
      }),
      { kind: "unsupported", reason: "openui_oversized", raw: huge },
    );

    // Closed fence while rest of message is still streaming -> phase: "final", readOnly: true, canSubmit: false.
    assert.deepEqual(
      resolveOpenUiFence({
        slice: validSlice,
        occurrenceIndex: 0,
        isMessageStreaming: true,
        isClaimActive: true,
        isLiveTruncated: false,
        isRecordedOnly: false,
        hasActionPort: true,
      }),
      {
        kind: "ready",
        descriptor: {
          occurrenceIndex: 0,
          source: validSlice.code,
          phase: "final",
          readOnly: true,
          canSubmit: false,
          recordedOnly: false,
          allowOwnerStateKey: true,
        },
      },
    );

    // Finalized unclosed fence -> phase: "final", readOnly: true.
    assert.deepEqual(
      resolveOpenUiFence({
        slice: { ...validSlice, closed: false },
        occurrenceIndex: 0,
        isMessageStreaming: false,
        isClaimActive: true,
        isLiveTruncated: false,
        isRecordedOnly: false,
        hasActionPort: true,
      }),
      {
        kind: "ready",
        descriptor: {
          occurrenceIndex: 0,
          source: validSlice.code,
          phase: "final",
          readOnly: true,
          canSubmit: false,
          recordedOnly: false,
          allowOwnerStateKey: true,
        },
      },
    );

    // Finalized interactive with actionPort -> phase: "final", readOnly: false, canSubmit: true.
    assert.deepEqual(
      resolveOpenUiFence({
        slice: validSlice,
        occurrenceIndex: 0,
        isMessageStreaming: false,
        isClaimActive: true,
        isLiveTruncated: false,
        isRecordedOnly: false,
        hasActionPort: true,
      }),
      {
        kind: "ready",
        descriptor: {
          occurrenceIndex: 0,
          source: validSlice.code,
          phase: "final",
          readOnly: false,
          canSubmit: true,
          recordedOnly: false,
          allowOwnerStateKey: true,
        },
      },
    );
  });

  test("normalizeOpenUiDocument aligns nested body containers strictly in order, always maps footnotes to -1, and preserves ⌘F offsets", () => {
    const slices: OpenUiFenceSlice[] = [
      mkSlice(0, 'root = Title("top")', "v1"),
      mkSlice(1, 'root = Title("quoted")'),
      mkSlice(2, 'root = Title("list")'),
      mkSlice(3, 'root = Title("details")'),
      mkSlice(4, 'root = Title("nested")'),
    ];

    const rawDoc: MarkdownDocument = {
      blocks: [
        { type: "paragraph", content: [{ type: "text", text: "Intro keyword" }] },
        {
          type: "custom",
          name: "openui",
          text: 'root = Title("top")',
          attributes: { meta: "v1", __sucoBlockIndex: "0" },
        },
        {
          type: "custom",
          name: "suco-ui",
          text: '{"root":{"type":"text","content":"keep"}}',
          attributes: { __sucoBlockIndex: "0" },
        },
        {
          type: "blockquote",
          children: [{ type: "custom", name: "openui", text: 'root = Title("quoted")\n' }],
        },
        {
          type: "list",
          items: [{ children: [{ type: "custom", name: "openui", text: 'root = Title("list")' }] }],
        },
        {
          type: "details",
          summary: [{ type: "text", text: "Details" }],
          children: [{ type: "custom", name: "openui", text: 'root = Title("details")' }],
        },
        {
          type: "custom",
          name: "wrapper",
          children: [{ type: "custom", name: "openui", text: 'root = Title("nested")' }],
        },
        { type: "paragraph", content: [{ type: "text", text: "Outro keyword" }] },
      ],
      footnotes: [
        {
          label: "1",
          index: 1,
          children: [{ type: "custom", name: "openui", text: 'root = Title("top")' }],
        },
      ],
    };

    const normalized = normalizeOpenUiDocument(rawDoc, "__sucoBlockIndex", slices);
    assert.notStrictEqual(normalized, rawDoc);
    assert.equal(countOpenUiCustomSlots(normalized.blocks), 5);
    assert.deepEqual(normalized.blocks[1], {
      type: "custom",
      name: "openui",
      attributes: { __sucoBlockIndex: "0" },
    });
    // Non-openui custom extensions stay completely intact.
    assert.strictEqual(normalized.blocks[2], rawDoc.blocks[2]);
    assert.deepEqual((normalized.blocks[3] as { children: unknown[] }).children[0], {
      type: "custom",
      name: "openui",
      attributes: { __sucoBlockIndex: "1" },
    });
    assert.deepEqual((normalized.blocks[4] as { items: { children: unknown[] }[] }).items[0]!.children[0], {
      type: "custom",
      name: "openui",
      attributes: { __sucoBlockIndex: "2" },
    });
    assert.deepEqual((normalized.blocks[5] as { children: unknown[] }).children[0], {
      type: "custom",
      name: "openui",
      attributes: { __sucoBlockIndex: "3" },
    });
    assert.deepEqual((normalized.blocks[6] as { children: unknown[] }).children[0], {
      type: "custom",
      name: "openui",
      attributes: { __sucoBlockIndex: "4" },
    });
    // Footnotes ALWAYS map to "-1" and never borrow body slices (even with identical code).
    assert.deepEqual(normalized.footnotes![0]!.children[0], {
      type: "custom",
      name: "openui",
      attributes: { __sucoBlockIndex: "-1" },
    });

    // Zero ⌘F offset drift on aligned normalized document containing sourceless `openui` custom block.
    const simpleSlices = [mkSlice(0, 'root = Title("target hidden in DSL")')];
    const simpleDoc: MarkdownDocument = normalizeOpenUiDocument(
      {
        blocks: [
          { type: "paragraph", content: [{ type: "text", text: "Alpha target" }] },
          { type: "custom", name: "openui", text: 'root = Title("target hidden in DSL")' },
          { type: "paragraph", content: [{ type: "text", text: "Omega target" }] },
        ],
      },
      "__sucoBlockIndex",
      simpleSlices,
    );
    const plainText = "Alpha target\n\n\n\nOmega target";
    const ranges = findDocumentSearchRanges(plainText, simpleDoc, "target");
    assert.deepEqual(
      ranges.map((r) => plainText.slice(r.start, r.end)),
      ["target", "target"],
    );
    assert.deepEqual(ranges, [
      { start: 6, end: 12 },
      { start: 22, end: 28 },
    ]);
  });

  test("M2: enforces strict sequential alignment, footnote -1, raw HTML/math skipping, pending tail, recovery, structural sharing, and atomic rejection", () => {
    // 1. HTML comment with same-content fence + indented footnote: scanner skips both (`slices` is empty), footnote -> "-1".
    const commentAndIndentedFootnoteMd = [
      "<!--",
      "```openui",
      'root = Title("Hidden")',
      "```",
      "-->",
      "",
      "See note[^1].",
      "",
      "[^1]:",
      "    ```openui",
      '    root = Title("Hidden")',
      "    ```",
    ].join("\n");
    const hiddenSlices = scanOpenUiFences(commentAndIndentedFootnoteMd, false);
    assert.equal(hiddenSlices.length, 0);
    const hiddenDoc = normalizeOpenUiDocument(
      {
        blocks: [{ type: "paragraph", content: [{ type: "text", text: "See note" }] }],
        footnotes: [
          {
            label: "1",
            index: 1,
            children: [{ type: "custom", name: "openui", text: 'root = Title("Hidden")' }],
          },
        ],
      },
      "__sucoBlockIndex",
      hiddenSlices,
    );
    assert.deepEqual(hiddenDoc.footnotes![0]!.children[0], {
      type: "custom",
      name: "openui",
      attributes: { __sucoBlockIndex: "-1" },
    });

    // 2. Raw HTML `<pre>` and `$$$` math blocks before a real body fence: scanner skips both, body binds `"0"`.
    const htmlAndMathMd = [
      "<pre>",
      "```openui",
      'root = Title("Inside pre")',
      "```",
      "</pre>",
      "",
      "$$$",
      "```openui",
      'root = Title("Inside math")',
      "```",
      "$$$",
      "",
      "```openui",
      'root = Title("Real body")',
      "```",
    ].join("\n");
    const htmlAndMathSlices = scanOpenUiFences(htmlAndMathMd, false);
    assert.equal(htmlAndMathSlices.length, 1);
    assert.equal(htmlAndMathSlices[0]!.index, 0);
    const htmlAndMathDoc = normalizeOpenUiDocument(
      {
        blocks: [{ type: "custom", name: "openui", text: 'root = Title("Real body")' }],
      },
      "__sucoBlockIndex",
      htmlAndMathSlices,
    );
    assert.deepEqual(htmlAndMathDoc.blocks[0], {
      type: "custom",
      name: "openui",
      attributes: { __sucoBlockIndex: "0" },
    });

    // 3. Same streaming batch `[closed empty fence, newly opened empty fence]` -> `[0, 1]`,
    //    followed by content growing in block 1 -> stays `[0, 1]` and reuses block 0's object reference via `prevBlocks`.
    const emptyPairMd = ["```openui", "```", "", "```openui", ""].join("\n");
    const emptyPairSlices = scanOpenUiFences(emptyPairMd, true);
    assert.equal(emptyPairSlices.length, 2);
    assert.equal(emptyPairSlices[0]!.closed, true);
    assert.equal(emptyPairSlices[1]!.closed, false);

    const frame1 = normalizeOpenUiDocument(
      {
        blocks: [
          { type: "custom", name: "openui", text: "" },
          { type: "custom", name: "openui", text: "" },
        ],
      },
      "__sucoBlockIndex",
      emptyPairSlices,
      { streaming: true },
    );
    assert.deepEqual(frame1.blocks, [
      { type: "custom", name: "openui", attributes: { __sucoBlockIndex: "0" } },
      { type: "custom", name: "openui", attributes: { __sucoBlockIndex: "1" } },
    ]);

    const grownMd = ["```openui", "```", "", "```openui", 'root = Title("Live")', "``"].join("\n");
    const grownSlices = scanOpenUiFences(grownMd, true);
    const frame2 = normalizeOpenUiDocument(
      {
        blocks: [
          { type: "custom", name: "openui", text: "" },
          { type: "custom", name: "openui", text: 'root = Title("Live")\n``' },
        ],
      },
      "__sucoBlockIndex",
      grownSlices,
      { streaming: true, prevBlocks: frame1.blocks },
    );
    assert.deepEqual(frame2.blocks, frame1.blocks);
    // Structural sharing: block 0 AND block 1 reuse exact references from `prevBlocks`.
    assert.strictEqual(frame2.blocks[0], frame1.blocks[0]);
    assert.strictEqual(frame2.blocks[1], frame1.blocks[1]);
    assert.strictEqual(frame2.blocks, frame1.blocks);

    // 4. Streaming trailing `pending` opener line (`slices.length === mainSlots.length + 1`):
    //    preserves already-validated prefix `[0]`.
    const pendingTailMd = ["```openui", 'root = Title("First")', "```", "", "```openui"].join("\n");
    const pendingTailSlices = scanOpenUiFences(pendingTailMd, true);
    assert.equal(pendingTailSlices.length, 2);
    assert.deepEqual(pendingTailSlices[1]!.version, { kind: "pending" });
    const pendingTailDoc = normalizeOpenUiDocument(
      {
        blocks: [{ type: "custom", name: "openui", text: 'root = Title("First")' }],
      },
      "__sucoBlockIndex",
      pendingTailSlices,
      { streaming: true },
    );
    assert.deepEqual(pendingTailDoc.blocks, [
      { type: "custom", name: "openui", attributes: { __sucoBlockIndex: "0" } },
    ]);

    // 5. Streaming transient mismatch -> atomic `"-1"`, followed by automatic recovery on the next valid frame!
    const mismatchFrame = normalizeOpenUiDocument(
      {
        blocks: [
          { type: "custom", name: "openui", text: 'root = Title("A")' },
          { type: "custom", name: "openui", text: 'root = Title("Stale")' },
        ],
      },
      "__sucoBlockIndex",
      [mkSlice(0, 'root = Title("A")'), mkSlice(1, 'root = Title("B")', "", false)],
      { streaming: true },
    );
    // Atomic rejection: even block 0 becomes "-1" because the batch failed verification.
    assert.deepEqual(mismatchFrame.blocks, [
      { type: "custom", name: "openui", attributes: { __sucoBlockIndex: "-1" } },
      { type: "custom", name: "openui", attributes: { __sucoBlockIndex: "-1" } },
    ]);

    const recoveredFrame = normalizeOpenUiDocument(
      {
        blocks: [
          { type: "custom", name: "openui", text: 'root = Title("A")' },
          { type: "custom", name: "openui", text: 'root = Title("B")' },
        ],
      },
      "__sucoBlockIndex",
      [mkSlice(0, 'root = Title("A")'), mkSlice(1, 'root = Title("B")', "", false)],
      { streaming: true, prevBlocks: mismatchFrame.blocks },
    );
    assert.deepEqual(recoveredFrame.blocks, [
      { type: "custom", name: "openui", attributes: { __sucoBlockIndex: "0" } },
      { type: "custom", name: "openui", attributes: { __sucoBlockIndex: "1" } },
    ]);

    // 6. Count mismatch / order conflict / non-last unclosed slice atomically rejects entire body batch to "-1".
    const countConflict = normalizeOpenUiDocument(
      {
        blocks: [{ type: "custom", name: "openui", text: 'root = Title("A")' }],
      },
      "__sucoBlockIndex",
      [mkSlice(0, 'root = Title("A")'), mkSlice(1, 'root = Title("B")')],
    );
    assert.deepEqual(countConflict.blocks, [
      { type: "custom", name: "openui", attributes: { __sucoBlockIndex: "-1" } },
    ]);

    const nonLastUnclosed = normalizeOpenUiDocument(
      {
        blocks: [
          { type: "custom", name: "openui", text: 'root = Title("A")' },
          { type: "custom", name: "openui", text: 'root = Title("B")' },
        ],
      },
      "__sucoBlockIndex",
      [mkSlice(0, 'root = Title("A")', "", false), mkSlice(1, 'root = Title("B")', "", true)],
      { streaming: true },
    );
    assert.deepEqual(nonLastUnclosed.blocks, [
      { type: "custom", name: "openui", attributes: { __sucoBlockIndex: "-1" } },
      { type: "custom", name: "openui", attributes: { __sucoBlockIndex: "-1" } },
    ]);

    // 7. Duplicate identical body blocks naturally align strictly in order `[0, 1]`.
    const dupBodyDoc = normalizeOpenUiDocument(
      {
        blocks: [
          { type: "custom", name: "openui", text: 'root = Title("Twin")' },
          { type: "custom", name: "openui", text: 'root = Title("Twin")' },
        ],
      },
      "__sucoBlockIndex",
      [mkSlice(0, 'root = Title("Twin")'), mkSlice(1, 'root = Title("Twin")')],
    );
    assert.deepEqual(dupBodyDoc.blocks, [
      { type: "custom", name: "openui", attributes: { __sucoBlockIndex: "0" } },
      { type: "custom", name: "openui", attributes: { __sucoBlockIndex: "1" } },
    ]);
  });

  test("scans multiple streaming and closed openui fences while stripping partial closing backticks", () => {
    const md = [
      "Intro prose",
      "",
      "```openui",
      'root = Col([Title("Block 1")])',
      "```",
      "",
      "Middle prose",
      "",
      "```openui",
      'root = Col([Title("Block 2")])',
      "``",
    ].join("\n");

    const slices = scanOpenUiFences(md, true);
    assert.equal(slices.length, 2);
    assert.deepEqual(slices[0], {
      index: 0,
      budgetIndex: 0,
      withinBudget: true,
      version: { kind: "supported", version: 1 },
      info: "",
      code: 'root = Col([Title("Block 1")])',
      closed: true,
    });
    assert.deepEqual(slices[1], {
      index: 1,
      budgetIndex: 1,
      withinBudget: true,
      version: { kind: "supported", version: 1 },
      info: "",
      code: 'root = Col([Title("Block 2")])',
      closed: false,
    });
  });

  test("shares 4-block budget with suco-ui, detects pending/v1/v2 versions, checks UTF-8 size cap, and resolves Host openUiSearch by rawHash", () => {
    const mixed = [
      '```suco-ui\n{"root":{"type":"text","content":"A"}}\n```',
      '```suco-ui\n{"root":{"type":"text","content":"B"}}\n```',
      '```openui v1\nroot = Title("Slot 2")\n```',
      '```openui v2\nroot = Title("Slot 3 Future")\n```',
      '```openui\nroot = Title("Slot 4 Over Budget")\n```',
      '```suco-ui\n{"root":{"type":"text","content":"Slot 5 Over Budget"}}\n```',
    ].join("\n\n");

    const openUiSlices = scanOpenUiFences(mixed, false);
    assert.equal(openUiSlices.length, 3);
    assert.equal(openUiSlices[0]!.budgetIndex, 2);
    assert.equal(openUiSlices[0]!.withinBudget, true);
    assert.deepEqual(openUiSlices[0]!.version, { kind: "supported", version: 1 });
    assert.equal(openUiSlices[1]!.budgetIndex, 3);
    assert.equal(openUiSlices[1]!.withinBudget, true);
    assert.deepEqual(openUiSlices[1]!.version, { kind: "unsupported", info: "v2" });
    assert.equal(openUiSlices[2]!.budgetIndex, 4);
    assert.equal(openUiSlices[2]!.withinBudget, false);

    // Unterminated opener line while streaming stays pending until newline arrives.
    const pendingSlices = scanOpenUiFences("Intro\n```openui", true);
    assert.equal(pendingSlices.length, 1);
    assert.deepEqual(pendingSlices[0]!.version, { kind: "pending" });

    // Oversized UTF-8 cap check (64 KiB).
    assert.equal(isOpenUiSourceOversized("a".repeat(64 * 1024)), false);
    assert.equal(isOpenUiSourceOversized("a".repeat(64 * 1024 + 1)), true);
    assert.equal(isOpenUiSourceOversized("排".repeat(22_000)), true);

    // Host openUiSearch lookup verifies exact index + rawHash.
    const body = 'root = Title("市集")';
    const hash = fingerprintOpenUiFenceBody(body);
    const entries = [{ index: 0, rawHash: hash, text: "市集" }];
    assert.equal(resolveOpenUiSearchText(entries, 0, hash), "市集");
    assert.equal(resolveOpenUiSearchText(entries, 0, "f:wrong"), null);
    assert.equal(resolveOpenUiSearchText(entries, 1, hash), null);
  });
});
