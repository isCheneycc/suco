import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { QueueEntry, QueueRestoreEntry, ResourceRef, UiSubmittedActionRef } from "@suco/protocol";
import {
  isEligibleLegacyUiUndoEntry,
  isLegacyUiActionSource,
  legacyUiUndoDigestFromQueueEntry,
  legacyUiUndoDigestFromRestoreEntry,
  LegacyUiUndoStore,
} from "./legacyUiUndo.ts";

const SAMPLE_MODEL = {
  provider: "codex" as const,
  model: "gpt-5.4",
  effort: "medium" as const,
  speed: null,
  ultracode: false,
};

const SAMPLE_RESOURCE: ResourceRef = {
  kind: "user_input",
  environmentId: "00000000-0000-4000-8000-000000000001",
  inputId: "00000000-0000-4000-8000-000000000002",
  blobDigest: "a".repeat(64),
  mime: "text/plain",
  size: 12,
  mediaKind: "file",
  name: "spec.txt",
};

function makeQueueEntry(overrides: Partial<QueueEntry> = {}): QueueEntry {
  const uiAction: UiSubmittedActionRef = {
    sourceItemId: "a1",
    source: "fence",
    blockIndex: 0,
    actionId: "confirm_storage",
  };
  return {
    id: "m1",
    threadId: "t1",
    text: "Proceed with SQLite",
    resources: [],
    references: [],
    position: 1,
    steering: false,
    preparing: false,
    pausedAt: null,
    pauseReason: null,
    origin: "user",
    taskId: null,
    generation: null,
    guest: null,
    uiAction,
    createdAt: 1_000,
    ...overrides,
  };
}

function toRestoreEntry(entry: QueueEntry): QueueRestoreEntry {
  return {
    messageId: entry.id,
    text: entry.text,
    resources: [...entry.resources],
    references: [...entry.references],
    ...(entry.session?.kind === "links" ? { sessionIds: [...entry.session.ids] } : {}),
    ...(entry.skills !== undefined ? { skills: [...entry.skills] } : {}),
    position: entry.position,
    pauseReason: entry.pauseReason,
    ...(entry.guest?.invitedBy === "user" ? { modelOverride: { ...entry.guest.model } } : {}),
    ...(entry.expectedPermissionMode ? { expectedPermissionMode: entry.expectedPermissionMode } : {}),
    ...(entry.uiAction !== undefined ? { uiAction: { ...entry.uiAction } } : {}),
  };
}

describe("LegacyUiUndoStore", () => {
  test("classifies legacy sources and eligible user queue entries strictly", () => {
    assert.equal(isLegacyUiActionSource("fence"), true);
    assert.equal(isLegacyUiActionSource("block"), true);
    assert.equal(isLegacyUiActionSource("openuiFence"), false);

    assert.equal(isEligibleLegacyUiUndoEntry(makeQueueEntry()), true);
    assert.equal(
      isEligibleLegacyUiUndoEntry(
        makeQueueEntry({
          uiAction: { sourceItemId: "a1", source: "block", blockIndex: 1, actionId: "apply" },
        }),
      ),
      true,
    );
    assert.equal(
      isEligibleLegacyUiUndoEntry(
        makeQueueEntry({
          uiAction: { sourceItemId: "a1", source: "openuiFence", blockIndex: 0, actionId: "approve" },
        }),
      ),
      false,
    );
    assert.equal(isEligibleLegacyUiUndoEntry(makeQueueEntry({ uiAction: undefined })), false);
    assert.equal(isEligibleLegacyUiUndoEntry(makeQueueEntry({ origin: "agent" })), false);
    assert.equal(isEligibleLegacyUiUndoEntry(makeQueueEntry({ origin: "system" })), false);
    assert.equal(
      isEligibleLegacyUiUndoEntry(makeQueueEntry({ questionReply: { sourceItemId: "a1", questionIndices: [0] } })),
      false,
    );
    assert.equal(
      isEligibleLegacyUiUndoEntry(
        makeQueueEntry({
          session: { kind: "incoming", fromId: "t2", fromTitle: "Other", fromTurnId: "turn-2" },
        }),
      ),
      false,
    );
  });

  test("canonical digest aligns queue entry and queueRestoreBatches payload and rejects any single-field tampering", () => {
    const entry = makeQueueEntry({
      text: "Use $deploy with [suco-thread:t2]",
      resources: [SAMPLE_RESOURCE],
      references: [],
      session: { kind: "links", ownerId: "t1", ids: ["t2"] },
      skills: [{ name: "deploy", start: 4, end: 11 }],
      pausedAt: 1_500,
      pauseReason: "stopped",
      guest: {
        model: SAMPLE_MODEL,
        invitedBy: "user",
        inviter: null,
        fromTurnId: null,
        chain: 0,
        requestId: null,
        asOf: 0,
      },
      expectedPermissionMode: "ask",
    });
    const restore = toRestoreEntry(entry);

    assert.equal(
      legacyUiUndoDigestFromQueueEntry(entry as QueueEntry & { uiAction: UiSubmittedActionRef }),
      legacyUiUndoDigestFromRestoreEntry("t1", restore as QueueRestoreEntry & { uiAction: UiSubmittedActionRef }),
    );

    // Reordered keys in nested objects produce the identical digest; position changes do not alter content identity.
    const reorderedRestore: QueueRestoreEntry = {
      ...restore,
      position: 99,
      resources: [
        {
          name: SAMPLE_RESOURCE.name,
          mediaKind: SAMPLE_RESOURCE.mediaKind,
          size: SAMPLE_RESOURCE.size,
          mime: SAMPLE_RESOURCE.mime,
          blobDigest: SAMPLE_RESOURCE.blobDigest,
          inputId: SAMPLE_RESOURCE.inputId,
          environmentId: SAMPLE_RESOURCE.environmentId,
          kind: SAMPLE_RESOURCE.kind,
        },
      ],
      modelOverride: {
        speed: null,
        effort: "medium",
        model: "gpt-5.4",
        provider: "codex",
        ultracode: false,
      },
      uiAction: {
        actionId: "confirm_storage",
        blockIndex: 0,
        source: "fence",
        sourceItemId: "a1",
      },
    };
    assert.equal(
      legacyUiUndoDigestFromQueueEntry(entry as QueueEntry & { uiAction: UiSubmittedActionRef }),
      legacyUiUndoDigestFromRestoreEntry(
        "t1",
        reorderedRestore as QueueRestoreEntry & { uiAction: UiSubmittedActionRef },
      ),
    );

    const store = new LegacyUiUndoStore({ ttlMs: 10_000, maxEntries: 16, maxBytes: 16_384 });
    const tx = store.beginTransaction();
    tx.stageRecord(entry, 2_000);
    tx.commit();

    assert.equal(store.matches("t1", restore, 2_000), true);
    // Cross-thread mismatch
    assert.equal(store.matches("t2", restore, 2_000), false);
    // Single-field tampering on every semantic field
    const tamperedVariants: QueueRestoreEntry[] = [
      { ...restore, messageId: "m-other" },
      { ...restore, text: `${restore.text}!` },
      { ...restore, resources: [] },
      { ...restore, resources: [{ ...SAMPLE_RESOURCE, name: "other.txt" }] },
      { ...restore, references: ["t2"] },
      { ...restore, sessionIds: [] },
      { ...restore, sessionIds: ["t3"] },
      { ...restore, skills: undefined },
      { ...restore, skills: [] },
      { ...restore, skills: [{ name: "other", start: 4, end: 11 }] },
      { ...restore, pauseReason: null },
      { ...restore, pauseReason: "host_restarted" },
      { ...restore, modelOverride: null },
      { ...restore, modelOverride: { ...SAMPLE_MODEL, effort: "high" } },
      { ...restore, expectedPermissionMode: null },
      { ...restore, expectedPermissionMode: "full" },
      { ...restore, uiAction: { ...restore.uiAction!, actionId: "other_action" } },
      { ...restore, uiAction: { ...restore.uiAction!, blockIndex: 1 } },
      { ...restore, uiAction: { ...restore.uiAction!, source: "block" } },
      { ...restore, uiAction: { ...restore.uiAction!, sourceItemId: "a2" } },
    ];
    for (const variant of tamperedVariants) {
      assert.equal(
        store.matches("t1", variant, 2_000),
        false,
        `tampered variant should fail: ${JSON.stringify(variant)}`,
      );
    }
  });

  test("enforces TTL expiration without mutating state during read-only matches", () => {
    const store = new LegacyUiUndoStore({ ttlMs: 5_000, maxEntries: 16, maxBytes: 16_384 });
    const entry = makeQueueEntry({ id: "m1" });
    const restore = toRestoreEntry(entry);

    const tx = store.beginTransaction();
    tx.stageRecord(entry, 10_000);
    tx.commit();

    assert.equal(store.size, 1);
    assert.equal(store.matches("t1", restore, 14_999), true);
    assert.equal(store.matches("t1", restore, 15_000), false);
    assert.equal(store.matches("t1", restore, 20_000), false);
    // Read-only matches did not mutate store size; next write prunes expired entries.
    assert.equal(store.size, 1);

    const entry2 = makeQueueEntry({ id: "m2" });
    const tx2 = store.beginTransaction();
    tx2.stageRecord(entry2, 15_000);
    tx2.commit();
    assert.equal(store.size, 1);
    assert.equal(store.matches("t1", toRestoreEntry(entry2), 15_000), true);
  });

  test("enforces maxEntries and maxBytes FIFO eviction and rejects oversized single records", () => {
    // maxEntries = 2
    const byCount = new LegacyUiUndoStore({ ttlMs: 60_000, maxEntries: 2, maxBytes: 64 * 1024 });
    const e1 = makeQueueEntry({ id: "m1" });
    const e2 = makeQueueEntry({ id: "m2" });
    const e3 = makeQueueEntry({ id: "m3" });
    const txCount = byCount.beginTransaction();
    txCount.stageRecord(e1, 1_000);
    txCount.stageRecord(e2, 1_010);
    txCount.stageRecord(e3, 1_020);
    txCount.commit();

    assert.equal(byCount.size, 2);
    assert.equal(byCount.matches("t1", toRestoreEntry(e1), 1_030), false);
    assert.equal(byCount.matches("t1", toRestoreEntry(e2), 1_030), true);
    assert.equal(byCount.matches("t1", toRestoreEntry(e3), 1_030), true);

    // Measure single record size, then set maxBytes to hold at most 2 records.
    const probe = new LegacyUiUndoStore({ ttlMs: 60_000, maxEntries: 10, maxBytes: 64 * 1024 });
    const probeTx = probe.beginTransaction();
    probeTx.stageRecord(e1, 1_000);
    probeTx.commit();
    const oneRecordBytes = probe.totalBytes;
    assert.ok(oneRecordBytes > 0);

    const byBytes = new LegacyUiUndoStore({ ttlMs: 60_000, maxEntries: 10, maxBytes: oneRecordBytes * 2 });
    const txBytes = byBytes.beginTransaction();
    txBytes.stageRecord(e1, 1_000);
    txBytes.stageRecord(e2, 1_010);
    txBytes.stageRecord(e3, 1_020);
    txBytes.commit();

    assert.equal(byBytes.size, 2);
    assert.ok(byBytes.totalBytes <= oneRecordBytes * 2);
    assert.equal(byBytes.matches("t1", toRestoreEntry(e1), 1_030), false);
    assert.equal(byBytes.matches("t1", toRestoreEntry(e2), 1_030), true);
    assert.equal(byBytes.matches("t1", toRestoreEntry(e3), 1_030), true);

    // Single record exceeding maxBytes is rejected cleanly.
    const tiny = new LegacyUiUndoStore({ ttlMs: 60_000, maxEntries: 10, maxBytes: oneRecordBytes - 1 });
    const txTiny = tiny.beginTransaction();
    txTiny.stageRecord(e1, 1_000);
    txTiny.commit();
    assert.equal(tiny.size, 0);
    assert.equal(tiny.totalBytes, 0);
    assert.equal(tiny.matches("t1", toRestoreEntry(e1), 1_000), false);
  });

  test("transaction staging isolates uncommitted additions, consumptions, prunes, and clears until commit", () => {
    const store = new LegacyUiUndoStore({ ttlMs: 60_000, maxEntries: 16, maxBytes: 16_384 });
    const e1 = makeQueueEntry({ id: "m1" });
    const e2 = makeQueueEntry({
      id: "m2",
      uiAction: { sourceItemId: "a2", source: "block", blockIndex: 0, actionId: "apply" },
    });

    // Rolled-back addition never leaks to store.
    const abortedAdd = store.beginTransaction();
    abortedAdd.stageRecord(e1, 1_000);
    assert.equal(abortedAdd.matches("t1", toRestoreEntry(e1), 1_000), true);
    assert.equal(store.matches("t1", toRestoreEntry(e1), 1_000), false);
    assert.equal(store.size, 0);

    // Committed addition becomes visible.
    const committedAdd = store.beginTransaction();
    committedAdd.stageRecord(e1, 1_000);
    committedAdd.stageRecord(e2, 1_000);
    committedAdd.commit();
    committedAdd.commit(); // idempotent
    assert.equal(store.size, 2);

    // Rolled-back consumption, source prune, and clear do not alter committed state.
    const abortedConsume = store.beginTransaction();
    abortedConsume.stageConsume("t1", "m1");
    assert.equal(abortedConsume.matches("t1", toRestoreEntry(e1), 1_010), false);
    abortedConsume.stagePruneMissingSources("t1", (id) => id === "a1");
    assert.equal(abortedConsume.matches("t1", toRestoreEntry(e2), 1_010), false);
    abortedConsume.stageClear();
    assert.equal(store.size, 2);
    assert.equal(store.matches("t1", toRestoreEntry(e1), 1_010), true);
    assert.equal(store.matches("t1", toRestoreEntry(e2), 1_010), true);

    // Committed source prune removes only entries whose source item disappeared.
    const pruneTx = store.beginTransaction();
    pruneTx.stagePruneMissingSources("t1", (id) => id === "a1");
    pruneTx.commit();
    assert.equal(store.size, 1);
    assert.equal(store.matches("t1", toRestoreEntry(e1), 1_020), true);
    assert.equal(store.matches("t1", toRestoreEntry(e2), 1_020), false);

    // Committed thread delete drops remaining thread entries and zeros bytes.
    const deleteTx = store.beginTransaction();
    deleteTx.stageDeleteThread("t1");
    deleteTx.commit();
    assert.equal(store.size, 0);
    assert.equal(store.totalBytes, 0);
  });
});
