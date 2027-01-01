import assert from "node:assert/strict";
import { test } from "node:test";
import {
  FailedAssetBinding as ClientFailedAssetBinding,
  FailedAssetReason as ClientFailedAssetReason,
} from "./client.ts";
import {
  ArtifactDeliveryContent,
  dammCheckDigit,
  deliverableOf,
  FailedAssetBinding,
  FailedAssetReason,
  formatShortRefHandle,
  InlineAssetBinding,
  isImmutableAssetLocator,
  Item,
  ItemContent,
  parseAssetLocator,
  parseShortRefId,
  PersistedAssistantMessageContent,
  ProviderItemContent,
  QueueEntry,
  ResolvedAssetItem,
  Task,
  Turn,
  TurnDeliveries,
  type ArtifactRef,
} from "./index.ts";

const ENV_ID = "80000000-1111-4111-8111-111111111110";
const ARTIFACT_ID = "80000000-1111-4111-8111-111111111111";
const REVISION_ID = "80000000-1111-4111-8111-111111111112";
const MANIFEST_ID = "80000000-1111-4111-8111-111111111113";

const sampleArtifactRef: ArtifactRef = {
  kind: "artifact_revision",
  environmentId: ENV_ID,
  artifactId: ARTIFACT_ID,
  revisionId: REVISION_ID,
  manifestId: MANIFEST_ID,
  entryPath: "index.html",
  title: "Preview",
  artifactKind: "html",
  mime: "text/html",
  size: 128,
};

test("dammCheckDigit matches reference vector and catches 100% of single-digit substitutions and adjacent transpositions", () => {
  assert.equal(dammCheckDigit("572"), 4);
  assert.equal(dammCheckDigit("5724"), 0);

  for (const bad of ["", " ", "12a", "-5", "1.2", "١٢"]) {
    assert.throws(() => dammCheckDigit(bad), RangeError, `expected RangeError for ${JSON.stringify(bad)}`);
  }

  const samples = [
    ...Array.from({ length: 250 }, (_, i) => i + 1),
    572,
    1000,
    987654,
    1234567890,
    Number.MAX_SAFE_INTEGER,
  ];

  for (const serial of samples) {
    const digits = String(serial);
    const check = dammCheckDigit(digits);
    const token = `${digits}-${check}`;
    assert.deepEqual(parseShortRefId(token), { serial, check });

    const full = `${digits}${check}`;

    // Every single-digit substitution across serial digits and check digit must fail.
    for (let pos = 0; pos < full.length; pos++) {
      for (let d = 0; d <= 9; d++) {
        const ch = String(d);
        if (full[pos] === ch) continue;
        const mutated = full.slice(0, pos) + ch + full.slice(pos + 1);
        const mutatedToken = `${mutated.slice(0, -1)}-${mutated.slice(-1)}`;
        assert.equal(
          parseShortRefId(mutatedToken),
          null,
          `single-digit substitution ${token} -> ${mutatedToken} must fail`,
        );
      }
    }

    // Every adjacent transposition (including swapping the last serial digit with the check digit) must fail.
    for (let pos = 0; pos < full.length - 1; pos++) {
      if (full[pos] === full[pos + 1]) continue;
      const swapped = full.slice(0, pos) + full[pos + 1]! + full[pos]! + full.slice(pos + 2);
      const swappedToken = `${swapped.slice(0, -1)}-${swapped.slice(-1)}`;
      assert.equal(parseShortRefId(swappedToken), null, `adjacent transposition ${token} -> ${swappedToken} must fail`);
    }
  }
});

test("formatShortRefHandle and parseShortRefId enforce integer bounds, leading-zero rejection, and memberPath encoding", () => {
  const check48 = dammCheckDigit("48");
  assert.equal(formatShortRefHandle(48), `suco://ref/48-${check48}`);
  assert.equal(
    formatShortRefHandle(48, "assets/设计 图#1.png"),
    `suco://ref/48-${check48}/assets/%E8%AE%BE%E8%AE%A1%20%E5%9B%BE%231.png`,
  );

  const maxCheck = dammCheckDigit(String(Number.MAX_SAFE_INTEGER));
  assert.deepEqual(parseShortRefId(`${Number.MAX_SAFE_INTEGER}-${maxCheck}`), {
    serial: Number.MAX_SAFE_INTEGER,
    check: maxCheck,
  });

  // Overflow past MAX_SAFE_INTEGER is rejected even with valid Damm check digit.
  const overflowDigits = "9007199254740992";
  assert.equal(parseShortRefId(`${overflowDigits}-${dammCheckDigit(overflowDigits)}`), null);

  for (const badSerial of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => formatShortRefHandle(badSerial), RangeError);
  }
  for (const badPath of ["", "../secret", "/abs/path", "a\\b", "a//b"]) {
    assert.throws(() => formatShortRefHandle(1, badPath), RangeError);
  }
  for (const badToken of ["0-0", `048-${check48}`, "48", "48-", "-48-0", ` 48-${check48}`, `48-${check48} `, "48-80"]) {
    assert.equal(parseShortRefId(badToken), null, `expected null for ${JSON.stringify(badToken)}`);
  }
});

test("parseAssetLocator supports suco://ref with strict streaming safety against partial numeric prefixes", () => {
  const check48 = dammCheckDigit("48");
  const validUri = formatShortRefHandle(48);
  const validMemberUri = formatShortRefHandle(48, "charts/Q1 report.png");

  assert.deepEqual(parseAssetLocator(validUri), { kind: "suco_ref", serial: 48, check: check48 });
  assert.deepEqual(parseAssetLocator(validUri, { streaming: true }), { kind: "suco_ref", serial: 48, check: check48 });
  assert.deepEqual(parseAssetLocator(validMemberUri), {
    kind: "suco_ref",
    serial: 48,
    check: check48,
    path: "charts/Q1 report.png",
  });

  // Unclosed streaming prefixes must never resolve to serial 48.
  const badOrPartial = [
    "suco://ref",
    "suco://ref/",
    "suco://ref/48",
    "suco://ref/48-",
    `suco://ref/48-${(check48 + 1) % 10}`,
    `suco://ref/048-${check48}`,
    `suco://ref/48%2D${check48}`,
    `${validUri}/`,
    `${validUri}/a%2Fb.png`,
    `${validUri}/../escape.png`,
    `${validUri}/partial%2`,
    `${validUri}?digest=${"0".repeat(64)}`,
    `${validUri}?`,
    `${validUri}#section`,
  ];
  for (const raw of badOrPartial) {
    assert.deepEqual(parseAssetLocator(raw, { streaming: true }), { kind: "incomplete_stream" }, `streaming: ${raw}`);
    assert.deepEqual(parseAssetLocator(raw, { streaming: false }), { kind: "invalid" }, `final: ${raw}`);
  }
});

test("protocol v57 asset and delivery contracts retain new fields without stripping and enforce boundaries", () => {
  // Both root and client entrypoints export FailedAssetReason & FailedAssetBinding.
  assert.equal(ClientFailedAssetReason, FailedAssetReason);
  assert.equal(ClientFailedAssetBinding, FailedAssetBinding);

  // deliverableOf formats canonical URI by default and attaches `ref` when a short handle is supplied.
  assert.deepEqual(deliverableOf(sampleArtifactRef), {
    uri: `suco://artifact/${ARTIFACT_ID}/${REVISION_ID}`,
    name: "Preview",
    mime: "text/html",
    size: 128,
  });
  assert.deepEqual(deliverableOf(sampleArtifactRef, formatShortRefHandle(42)), {
    ref: formatShortRefHandle(42),
    uri: formatShortRefHandle(42),
    name: "Preview",
    mime: "text/html",
    size: 128,
  });
  assert.equal(isImmutableAssetLocator(parseAssetLocator(formatShortRefHandle(42))), true);
  assert.equal(isImmutableAssetLocator(parseAssetLocator(`suco://artifact/${ARTIFACT_ID}/${REVISION_ID}`)), true);
  assert.equal(isImmutableAssetLocator(parseAssetLocator(`suco://input/${ARTIFACT_ID}`)), true);
  assert.equal(isImmutableAssetLocator(parseAssetLocator(`suco://workspace/ws-1/a.ts?digest=${"a".repeat(64)}`)), true);
  assert.equal(isImmutableAssetLocator(parseAssetLocator("suco://workspace/ws-1/a.ts")), false);
  assert.equal(isImmutableAssetLocator(parseAssetLocator("src/app.ts")), false);

  // FailedAssetBinding rejects truncation reason and unknown keys; ResolvedAssetItem retains binding_truncated.
  const failedOutside = FailedAssetBinding.parse({ target: formatShortRefHandle(9), reason: "outside_scope" });
  assert.deepEqual(failedOutside, { target: formatShortRefHandle(9), reason: "outside_scope" });
  assert.equal(FailedAssetReason.safeParse("binding_truncated").success, false);
  assert.equal(FailedAssetBinding.safeParse({ ...failedOutside, extra: 1 }).success, false);
  assert.deepEqual(ResolvedAssetItem.parse({ kind: "error", reason: "binding_truncated" }), {
    kind: "error",
    reason: "binding_truncated",
  });

  // InlineAssetBinding preserves optional `interactive` flag and rejects unknown keys.
  const interactiveBinding = InlineAssetBinding.parse({
    target: formatShortRefHandle(1),
    ref: sampleArtifactRef,
    interactive: true,
  });
  assert.equal(interactiveBinding.interactive, true);
  assert.equal(
    InlineAssetBinding.parse({ target: formatShortRefHandle(2), ref: sampleArtifactRef }).interactive,
    undefined,
  );
  assert.equal(InlineAssetBinding.safeParse({ ...interactiveBinding, extra: true }).success, false);

  // ArtifactDeliveryContent is in ItemContent/Item, strictly excluded from ProviderItemContent, and requires 1-tuple.
  const deliveryContent = { kind: "artifact_delivery", resources: [sampleArtifactRef] };
  assert.deepEqual(ItemContent.parse(deliveryContent), deliveryContent);
  assert.equal(ProviderItemContent.safeParse(deliveryContent).success, false);
  assert.equal(ArtifactDeliveryContent.safeParse({ kind: "artifact_delivery", resources: [] }).success, false);
  assert.equal(
    ArtifactDeliveryContent.safeParse({ kind: "artifact_delivery", resources: [sampleArtifactRef, sampleArtifactRef] })
      .success,
    false,
  );

  // Turn.deliveries preserves bounded items and authoritative total.
  const deliveries = TurnDeliveries.parse({
    items: [
      {
        artifactId: ARTIFACT_ID,
        revisionId: REVISION_ID,
        ref: sampleArtifactRef,
        deliveryOrdinal: 3,
        deliveredAt: 2000,
        revisionCount: 2,
      },
    ],
    total: 66,
  });
  const turn = Turn.parse({
    workspaceId: "w1",
    workspaceVersion: 1,
    id: "turn-1",
    threadId: "t1",
    ordinal: 1,
    status: "completed",
    requestedBy: "user",
    model: { provider: "codex", model: "gpt-6", effort: null, speed: null },
    deliveries,
    nativeTurnId: null,
    interruptRequestedAt: null,
    error: null,
    usage: null,
    createdAt: 1000,
    startedAt: 1000,
    completedAt: 2000,
  });
  assert.deepEqual(turn.deliveries, deliveries);

  // UserMessageContent, PersistedAssistantMessageContent, and QueueEntry retain inline/presented/failed asset fields.
  const userItem = Item.parse({
    id: "i1",
    threadId: "t1",
    turnId: "turn-1",
    ordinal: 1,
    createdAt: 1,
    updatedAt: 1,
    kind: "user_message",
    text: "see ref",
    resources: [],
    inlineAssets: [interactiveBinding],
    failedAssets: [failedOutside],
    assetBindingTruncated: true,
  });
  assert.equal(userItem.kind, "user_message");
  if (userItem.kind === "user_message") {
    assert.deepEqual(userItem.inlineAssets, [interactiveBinding]);
    assert.deepEqual(userItem.failedAssets, [failedOutside]);
    assert.equal(userItem.assetBindingTruncated, true);
  }

  const assistant = PersistedAssistantMessageContent.parse({
    kind: "assistant_message",
    text: "ok",
    resources: [sampleArtifactRef],
    presentedAssets: [0],
    failedAssets: [failedOutside],
    assetBindingTruncated: true,
  });
  assert.deepEqual(assistant.presentedAssets, [0]);
  assert.deepEqual(assistant.failedAssets, [failedOutside]);
  assert.equal(assistant.assetBindingTruncated, true);
  assert.equal(
    PersistedAssistantMessageContent.safeParse({ kind: "assistant_message", text: "ok", presentedAssets: [-1] })
      .success,
    false,
  );
  assert.equal(
    PersistedAssistantMessageContent.safeParse({ kind: "assistant_message", text: "ok", presentedAssets: [32] })
      .success,
    false,
  );

  const queued = QueueEntry.parse({
    id: "q1",
    threadId: "t1",
    text: "hi",
    resources: [],
    inlineAssets: [interactiveBinding],
    failedAssets: [failedOutside],
    assetBindingTruncated: true,
    position: 1,
    steering: false,
    pausedAt: null,
    pauseReason: null,
    createdAt: 1,
  });
  assert.deepEqual(queued.inlineAssets, [interactiveBinding]);
  assert.deepEqual(queued.failedAssets, [failedOutside]);
  assert.equal(queued.assetBindingTruncated, true);

  // Task deliverable overflow metadata is retained.
  const task = Task.parse({
    id: "task-1",
    requesterThreadId: "t1",
    childThreadId: "t2",
    title: "Gen",
    task: "generate images",
    context: null,
    projectId: null,
    target: { provider: "codex", model: "gpt-6", effort: null, speed: null },
    contextMode: "task_only",
    permissionMode: "ask",
    source: "agent",
    generation: 1,
    status: "completed",
    summary: "done",
    error: null,
    outerTaskId: null,
    outerGeneration: null,
    startedAt: 1,
    resultTurnId: "u1",
    ordinal: 2,
    number: 1,
    waveId: "w1",
    waveTitle: "Gen",
    waveStartedAt: 1,
    createdAt: 1,
    updatedAt: 2,
    completedAt: 2,
    resources: [sampleArtifactRef],
    totalDeliverables: 18,
    deliverablesTruncated: true,
  });
  assert.equal(task.totalDeliverables, 18);
  assert.equal(task.deliverablesTruncated, true);
});
