import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  TURN_DELIVERIES_MAX,
  type ArtifactRef,
  type InlineAssetBinding,
  type Item,
  type Turn,
  type TurnDeliveries,
  type UserInputRef,
  type WorkspaceFileRef,
} from "@suco/protocol/client";
import {
  mergeTurnDeliveries,
  mergeTurnDelivery,
  visibleIncomingAttachments,
  visibleTurnDeliveries,
} from "./turnDeliveries.ts";

const ENV_ID = "00000000-0000-4000-8000-000000000001";
const DIGEST_SAME = "a".repeat(64);

function makeArtifactRef(artifactNum: number, revNum: number, patch: Partial<ArtifactRef> = {}): ArtifactRef {
  const aHex = String(artifactNum).padStart(12, "0");
  const rHex = `${String(artifactNum).padStart(6, "0")}${String(revNum).padStart(6, "0")}`;
  return {
    kind: "artifact_revision",
    environmentId: ENV_ID,
    artifactId: `10000000-0000-4000-8000-${aHex}`,
    revisionId: `20000000-0000-4000-8000-${rHex}`,
    manifestId: `30000000-0000-4000-8000-${rHex}`,
    entryPath: `artifact-${artifactNum}.html`,
    title: `Artifact ${artifactNum}`,
    artifactKind: "html",
    mime: "text/html",
    size: 128,
    ...patch,
  };
}

function makeDeliveryItem(
  id: string,
  ordinal: number,
  ref: ArtifactRef,
  at = ordinal * 1000,
): Extract<Item, { kind: "artifact_delivery" }> {
  return {
    id,
    threadId: "t1",
    turnId: "turn-1",
    ordinal,
    createdAt: at,
    updatedAt: at,
    kind: "artifact_delivery",
    resources: [ref],
  };
}

function makeTurn(deliveries?: Turn["deliveries"]): Turn {
  return {
    id: "turn-1",
    threadId: "t1",
    ordinal: 1,
    status: "completed",
    workspaceId: "w1",
    workspaceVersion: 1,
    requestedBy: "user",
    model: { provider: "codex", model: "gpt-6", effort: null, speed: null, ultracode: false },
    freshContext: false,
    undoneAt: null,
    handoff: null,
    checklist: null,
    ...(deliveries ? { deliveries } : {}),
    taskId: null,
    generation: null,
    guest: null,
    nativeTurnId: null,
    interruptRequestedAt: null,
    error: null,
    usage: null,
    createdAt: 100,
    startedAt: 110,
    completedAt: 200,
  };
}

describe("turnDeliveries", () => {
  test("mergeTurnDelivery folds revisions idempotently, preserves ordinal order, and enforces 64-item cap", () => {
    const a1 = makeArtifactRef(1, 1);
    const b1 = makeArtifactRef(2, 1);
    const a2 = makeArtifactRef(1, 2);

    let d = mergeTurnDelivery(undefined, makeDeliveryItem("d1", 4, b1, 4000));
    d = mergeTurnDelivery(d, makeDeliveryItem("d0", 2, a1, 2000));
    assert.deepEqual(
      d.items.map((x) => [x.artifactId, x.deliveryOrdinal, x.revisionCount]),
      [
        [a1.artifactId, 2, 1],
        [b1.artifactId, 4, 1],
      ],
    );
    assert.equal(d.total, 2);

    // Exact duplicate delivery is strictly idempotent (same reference, no revisionCount bump).
    assert.equal(mergeTurnDelivery(d, makeDeliveryItem("d0", 2, a1, 2000)), d);

    // Revising artifact A updates ref/revision/ordinal, increments revisionCount, and keeps deliveryOrdinal ASC.
    d = mergeTurnDelivery(d, makeDeliveryItem("d2", 6, a2, 6000));
    assert.deepEqual(
      d.items.map((x) => [x.artifactId, x.revisionId, x.deliveryOrdinal, x.revisionCount]),
      [
        [b1.artifactId, b1.revisionId, 4, 1],
        [a2.artifactId, a2.revisionId, 6, 2],
      ],
    );
    assert.equal(d.total, 2);

    // Out-of-order stale delivery for A is ignored.
    assert.equal(mergeTurnDelivery(d, makeDeliveryItem("d0-old", 2, a1, 2000)), d);

    // Filling up to TURN_DELIVERIES_MAX tracks exact total while untruncated (`total === items.length`).
    let overflow: Turn["deliveries"];
    for (let i = 1; i <= TURN_DELIVERIES_MAX; i++) {
      overflow = mergeTurnDelivery(overflow, makeDeliveryItem(`m-${i}`, 100 + i, makeArtifactRef(100 + i, 1)));
    }
    assert.equal(overflow!.items.length, TURN_DELIVERIES_MAX);
    assert.equal(overflow!.total, TURN_DELIVERIES_MAX);

    // 65th distinct artifact transitions from untruncated (`64 === 64`) to truncated (`total: 65`, capped at 64 items).
    const art65Rev1 = makeArtifactRef(100 + TURN_DELIVERIES_MAX + 1, 1);
    const art65Rev2 = makeArtifactRef(100 + TURN_DELIVERIES_MAX + 1, 2);
    const after65 = mergeTurnDelivery(overflow, makeDeliveryItem("m-65-r1", 100 + TURN_DELIVERIES_MAX + 1, art65Rev1));
    assert.equal(after65.items.length, TURN_DELIVERIES_MAX);
    assert.equal(after65.total, TURN_DELIVERIES_MAX + 1);
    assert.equal(after65.items[0]!.deliveryOrdinal, 101);
    assert.equal(after65.items.at(-1)!.deliveryOrdinal, 100 + TURN_DELIVERIES_MAX);

    // Revising the unlisted 65th artifact while already truncated must NOT inflate `total` to 66 (waits for Host snapshot).
    const after65Rev2 = mergeTurnDelivery(
      after65,
      makeDeliveryItem("m-65-r2", 100 + TURN_DELIVERIES_MAX + 2, art65Rev2),
    );
    assert.equal(after65Rev2, after65);
    assert.equal(after65Rev2.total, TURN_DELIVERIES_MAX + 1);

    // Revising the 1st artifact (present in the first 64) still folds in place without inflating `total`.
    const art1Rev2 = makeArtifactRef(101, 2);
    const after1Rev2 = mergeTurnDelivery(
      after65Rev2,
      makeDeliveryItem("m-1-r2", 100 + TURN_DELIVERIES_MAX + 3, art1Rev2),
    );
    assert.equal(after1Rev2.items.length, TURN_DELIVERIES_MAX);
    assert.equal(after1Rev2.total, TURN_DELIVERIES_MAX + 1);
    const updatedArt1 = after1Rev2.items.find((entry) => entry.artifactId === art1Rev2.artifactId);
    assert.equal(updatedArt1?.revisionId, art1Rev2.revisionId);
    assert.equal(updatedArt1?.revisionCount, 2);
    assert.equal(after1Rev2.items.at(-1)?.artifactId, art1Rev2.artifactId);
  });

  test("mergeTurnDeliveries preserves live entries, complements missing DB entries, and replaces inflated totals with authoritative snapshots", () => {
    const a1 = makeArtifactRef(1, 1);
    const b1 = makeArtifactRef(2, 1);
    const dLive = mergeTurnDelivery(undefined, makeDeliveryItem("d2", 4, b1));
    const dDb = mergeTurnDelivery(undefined, makeDeliveryItem("d1", 2, a1));

    assert.equal(mergeTurnDeliveries(undefined, dDb), dDb);
    assert.equal(mergeTurnDeliveries(dLive, undefined), dLive);
    assert.equal(mergeTurnDeliveries(dLive, dLive), dLive);

    const merged = mergeTurnDeliveries(dLive, dDb)!;
    assert.deepEqual(
      merged.items.map((x) => x.artifactId),
      [a1.artifactId, b1.artifactId],
    );
    assert.equal(merged.total, 2);

    // Higher-ordinal authoritative snapshot replaces a stale inflated `current.total` instead of locking Math.max.
    let base64: TurnDeliveries | undefined;
    for (let i = 1; i <= TURN_DELIVERIES_MAX; i++) {
      base64 = mergeTurnDelivery(base64, makeDeliveryItem(`b-${i}`, i, makeArtifactRef(i, 1)));
    }
    const staleInflated: TurnDeliveries = { items: base64!.items, total: TURN_DELIVERIES_MAX + 6 };
    const authoritativeHigherOrdinal: TurnDeliveries = {
      items: [
        ...base64!.items.slice(1),
        {
          ...base64!.items[0]!,
          revisionId: makeArtifactRef(1, 2).revisionId,
          ref: makeArtifactRef(1, 2),
          deliveryOrdinal: 200,
          revisionCount: 2,
        },
      ],
      total: TURN_DELIVERIES_MAX + 1,
    };
    const replacedByOrdinal = mergeTurnDeliveries(staleInflated, authoritativeHigherOrdinal)!;
    assert.equal(replacedByOrdinal.total, TURN_DELIVERIES_MAX + 1);
    assert.equal(replacedByOrdinal.items.at(-1)?.deliveryOrdinal, 200);

    // Equal-watermark authoritative snapshot also clears an inflated total and accepts true higher totals.
    const authoritativeEqualWatermark: TurnDeliveries = { items: base64!.items, total: TURN_DELIVERIES_MAX + 1 };
    assert.equal(mergeTurnDeliveries(staleInflated, authoritativeEqualWatermark)!.total, TURN_DELIVERIES_MAX + 1);
    const authoritativeMore: TurnDeliveries = { items: base64!.items, total: TURN_DELIVERIES_MAX + 3 };
    assert.equal(mergeTurnDeliveries(authoritativeEqualWatermark, authoritativeMore)!.total, TURN_DELIVERIES_MAX + 3);

    // Older incoming snapshot (lower max deliveryOrdinal) must not regress a newer current total.
    const olderLowerOrdinal: TurnDeliveries = { items: base64!.items, total: TURN_DELIVERIES_MAX };
    assert.equal(mergeTurnDeliveries(replacedByOrdinal, olderLowerOrdinal)!.total, TURN_DELIVERIES_MAX + 1);

    // Same max ordinal with more actual items prefers the more complete snapshot's total.
    const sparseInflated: TurnDeliveries = { items: [dLive.items[0]!], total: 5 };
    const fullerSameOrdinal: TurnDeliveries = { items: [dDb.items[0]!, dLive.items[0]!], total: 2 };
    assert.equal(mergeTurnDeliveries(sparseInflated, fullerSameOrdinal)!.total, 2);
  });

  test("visibleTurnDeliveries deduplicates only interactive presented non-member (artifactId, revisionId) entries", () => {
    const imgA = makeArtifactRef(1, 1, {
      artifactKind: "image",
      entryPath: "a.png",
      mime: "image/png",
      blobDigest: DIGEST_SAME,
    });
    const imgB = makeArtifactRef(2, 1, {
      artifactKind: "image",
      entryPath: "b.png",
      mime: "image/png",
      blobDigest: DIGEST_SAME,
    });
    const bundle = makeArtifactRef(3, 2, {
      artifactKind: "bundle",
      entryPath: "index.html",
    });

    let deliveries = mergeTurnDelivery(undefined, makeDeliveryItem("d1", 2, imgA));
    deliveries = mergeTurnDelivery(deliveries, makeDeliveryItem("d2", 3, imgB));
    deliveries = mergeTurnDelivery(deliveries, makeDeliveryItem("d3", 4, bundle));
    const turn = makeTurn(deliveries);

    // Without finalReply, all formal deliverables remain visible.
    assert.deepEqual(
      visibleTurnDeliveries(turn, null).map((d) => d.artifactId),
      [imgA.artifactId, imgB.artifactId, bundle.artifactId],
    );

    // v57 message with `presentedAssets: []` (e.g. bare prose text or link-label citation `[suco://ref/1-3](...)`)
    // never hides formal deliverables even when `resources` holds exact non-member refs.
    assert.deepEqual(
      visibleTurnDeliveries(turn, {
        resources: [imgA, imgB, bundle],
        presentedAssets: [],
      }).map((d) => d.artifactId),
      [imgA.artifactId, imgB.artifactId, bundle.artifactId],
    );

    // v57 message with `presentedAssets: [0, 99]` hides ONLY `resources[0]` (imgA), ignoring out-of-range indices
    // and non-presented siblings (`imgB`, `bundle`) even when `imgB` shares identical bytes (`DIGEST_SAME`).
    assert.deepEqual(
      visibleTurnDeliveries(turn, {
        resources: [imgA, imgB, { ...bundle, memberPath: "styles.css", mime: "text/css" }],
        presentedAssets: [0, 2, 99],
      }).map((d) => d.artifactId),
      [imgB.artifactId, bundle.artifactId],
    );

    // Legacy pre-v57 message (`presentedAssets === undefined`): falls back to scanning `resources`,
    // matching only exact non-member `(artifactId, revisionId)` (never `imageIdentityOf`, member paths, or older revs).
    const legacyVisible = visibleTurnDeliveries(turn, {
      resources: [
        imgA,
        { ...bundle, memberPath: "styles.css", mime: "text/css" },
        makeArtifactRef(3, 1, { artifactKind: "bundle", entryPath: "index.html" }),
      ],
    });
    assert.deepEqual(
      legacyVisible.map((d) => d.artifactId),
      [imgB.artifactId, bundle.artifactId],
    );
  });

  test("visibleIncomingAttachments deducts only interactive non-member inline bindings without hiding bare prose or same-byte siblings", () => {
    const artA = makeArtifactRef(1, 1, {
      artifactKind: "image",
      entryPath: "a.png",
      mime: "image/png",
      blobDigest: DIGEST_SAME,
    });
    const artB = makeArtifactRef(2, 1, {
      artifactKind: "image",
      entryPath: "b.png",
      mime: "image/png",
      blobDigest: DIGEST_SAME,
    });
    const bundle = makeArtifactRef(3, 1, { artifactKind: "bundle", entryPath: "index.html" });
    const userInput: UserInputRef = {
      kind: "user_input",
      environmentId: ENV_ID,
      inputId: "40000000-0000-4000-8000-000000000001",
      blobDigest: DIGEST_SAME,
      mediaKind: "image",
      name: "shot.png",
      mime: "image/png",
      size: 128,
    };
    const wsFile: WorkspaceFileRef = {
      kind: "workspace_file",
      environmentId: ENV_ID,
      workspaceId: "w1",
      repoPath: "docs/spec.md",
      name: "spec.md",
      mime: "text/markdown",
      size: 64,
    };

    const resources = [artA, artB, bundle, userInput, wsFile];
    assert.equal(visibleIncomingAttachments(resources, undefined), resources);

    const inlineAssets: InlineAssetBinding[] = [
      // Interactive link/image binding deducts artA (must NOT deduct artB despite same digest).
      { target: "suco://ref/1-3", ref: artA, interactive: true },
      // Non-interactive binding (bare prose or link label) must NOT hide artB or wsFile.
      { target: "suco://ref/2-7", ref: artB, interactive: false },
      { target: "suco://ref/5-2", ref: wsFile, interactive: false },
      // Member-path interactive link must NOT hide top-level bundle.
      {
        target: "suco://ref/3-1/styles.css",
        ref: { ...bundle, memberPath: "styles.css", mime: "text/css" },
        interactive: true,
      },
      // Legacy binding without `interactive` field stays treated as interactive for backward compatibility.
      { target: "suco://ref/4-7", ref: userInput },
    ];
    const visible = visibleIncomingAttachments(resources, inlineAssets);
    assert.deepEqual(visible, [artB, bundle, wsFile]);
  });
});
