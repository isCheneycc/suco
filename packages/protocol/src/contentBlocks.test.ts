import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  CONTENT_BLOCK_FALLBACK_MAX_LENGTH,
  CONTENT_BLOCK_MAX_PAYLOAD_BYTES,
  CONTENT_BLOCK_MAX_VERSION,
  CONTENT_BLOCK_TYPE_MAX_LENGTH,
  decodeOrchestrationEvent,
  FORBIDDEN_UI_ACTION_IDS,
  getContentBlockEnvelopeSchema,
  getOpenUiSearchEntrySchema,
  isContentBlockEnvelope,
  isOpenUiSearchEntry,
  isSafeUiActionId,
  isUiActionSlashCommand,
  isUiBlockEnvelope,
  isUiSubmittedActionRef,
  isValidContentBlockPayload,
  isValidContentBlockType,
  Item,
  ItemContent,
  OPENUI_FENCE_LANGUAGE,
  OPENUI_FORMAT_VERSION,
  OPENUI_SEARCH_MAX_PER_MESSAGE,
  parseContentBlockEnvelope,
  PersistedAssistantMessageContent,
  ProviderItemContent,
  UI_BLOCK_TYPE,
  UI_BLOCK_VERSION,
  UiSubmittedActionRef,
} from "./client.ts";
import { OrchestrationEvent } from "./index.ts";

describe("contentBlocks open envelope contract", () => {
  test("validates namespaced types and rejects malformed or prototype-polluting types", () => {
    for (const valid of ["suco.ui", "suco.chart-v2", "vendor_ext.widget1", "plain"]) {
      assert.equal(isValidContentBlockType(valid), true, valid);
    }
    for (const invalid of [
      "",
      " ",
      "Suco.ui",
      "1block",
      ".suco.ui",
      "suco..ui",
      "suco.ui.",
      "suco ui",
      "__proto__",
      "constructor",
      "prototype",
      "a".repeat(CONTENT_BLOCK_TYPE_MAX_LENGTH + 1),
      null,
      123,
    ]) {
      assert.equal(isValidContentBlockType(invalid), false, String(invalid));
    }
  });

  test("accepts known UI envelopes, unknown future block types, and newer versions with fallbackText", () => {
    const uiEnv = {
      type: UI_BLOCK_TYPE,
      version: UI_BLOCK_VERSION,
      payload: { root: { type: "text", content: "Hello" } },
      fallbackText: "Hello",
    };
    assert.equal(isContentBlockEnvelope(uiEnv), true);
    assert.equal(isUiBlockEnvelope(uiEnv), true);
    assert.deepEqual(parseContentBlockEnvelope(uiEnv), uiEnv);
    assert.deepEqual(getContentBlockEnvelopeSchema().parse(uiEnv), uiEnv);

    // Future version of suco.ui still validates as a ContentBlockEnvelope so older clients can degrade to fallbackText.
    const futureUi = {
      type: UI_BLOCK_TYPE,
      version: 99,
      payload: { futureField: true },
      fallbackText: "Upgrade Suco to view interactive chart",
      extraMetadata: "stripped-by-parser",
    };
    assert.equal(isContentBlockEnvelope(futureUi), true);
    assert.equal(isUiBlockEnvelope(futureUi), true);
    assert.deepEqual(parseContentBlockEnvelope(futureUi), {
      type: UI_BLOCK_TYPE,
      version: 99,
      payload: { futureField: true },
      fallbackText: "Upgrade Suco to view interactive chart",
    });

    // Unknown block type validates cleanly and is not misidentified as a UI block.
    const unknownType = {
      type: "acme.canvas",
      version: 1,
      payload: null,
      fallbackText: "Canvas summary",
    };
    assert.equal(isContentBlockEnvelope(unknownType), true);
    assert.equal(isUiBlockEnvelope(unknownType), false);
    assert.deepEqual(getContentBlockEnvelopeSchema().parse(unknownType), unknownType);
  });

  test("enforces 64 KiB JSON-serialized payload cap (including control-char escaping) and rejects non-JSON payloads", () => {
    assert.equal(isValidContentBlockPayload({ ok: "x".repeat(1000) }), true);
    // 11,000 control characters expand to 66,000+ bytes as `\u0001` in JSON (> 64 KiB).
    assert.equal(isValidContentBlockPayload({ escaped: "\u0001".repeat(11_000) }), false);
    assert.equal(isValidContentBlockPayload({ big: "a".repeat(CONTENT_BLOCK_MAX_PAYLOAD_BYTES) }), false);
    assert.equal(isValidContentBlockPayload({ badNum: Number.NaN }), false);
    assert.equal(isValidContentBlockPayload({ badNum: Number.POSITIVE_INFINITY }), false);
    assert.equal(isValidContentBlockPayload({ lone: "\uD800" }), false);
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    assert.equal(isValidContentBlockPayload(circular), false);
  });

  test("rejects malformed envelopes, lone surrogates, oversized fallbackText, and prototype tricks", () => {
    const schema = getContentBlockEnvelopeSchema();
    const invalidCases: unknown[] = [
      null,
      undefined,
      "suco.ui",
      [],
      {},
      { type: "suco.ui", version: 0, payload: {}, fallbackText: "" },
      { type: "suco.ui", version: 1.5, payload: {}, fallbackText: "" },
      { type: "suco.ui", version: CONTENT_BLOCK_MAX_VERSION + 1, payload: {}, fallbackText: "" },
      { type: "suco.ui", version: 1, fallbackText: "" },
      { type: "suco.ui", version: 1, payload: undefined, fallbackText: "" },
      { type: "suco.ui", version: 1, payload: { big: "a".repeat(CONTENT_BLOCK_MAX_PAYLOAD_BYTES) }, fallbackText: "" },
      { type: "suco.ui", version: 1, payload: {}, fallbackText: "bad\uD800surrogate" },
      {
        type: "suco.ui",
        version: 1,
        payload: {},
        fallbackText: "x".repeat(CONTENT_BLOCK_FALLBACK_MAX_LENGTH + 1),
      },
      { type: "constructor", version: 1, payload: {}, fallbackText: "x" },
    ];
    for (const bad of invalidCases) {
      assert.equal(isContentBlockEnvelope(bad), false, `guard should reject ${JSON.stringify(bad)}`);
      assert.equal(parseContentBlockEnvelope(bad), null, `parser should reject ${JSON.stringify(bad)}`);
      assert.equal(schema.safeParse(bad).success, false, `zod schema should reject ${JSON.stringify(bad)}`);
    }

    // Inherited prototype properties must never satisfy envelope validation.
    const inherited = Object.create({ type: "suco.ui", version: 1, payload: {}, fallbackText: "ok" });
    assert.equal(isContentBlockEnvelope(inherited), false);
    assert.equal(parseContentBlockEnvelope(inherited), null);
  });

  test("Stage 3b: FORBIDDEN_UI_ACTION_IDS, isSafeUiActionId, isUiActionSlashCommand, isUiSubmittedActionRef, partialSnapshot, and clearedQueueUiActionIds", () => {
    const expectedForbidden = [
      "__proto__",
      "constructor",
      "prototype",
      "toString",
      "valueOf",
      "hasOwnProperty",
      "isPrototypeOf",
      "propertyIsEnumerable",
      "toLocaleString",
      "__defineGetter__",
      "__defineSetter__",
      "__lookupGetter__",
      "__lookupSetter__",
    ];
    assert.equal(FORBIDDEN_UI_ACTION_IDS.size, 13);
    for (const key of expectedForbidden) {
      assert.equal(FORBIDDEN_UI_ACTION_IDS.has(key), true, `missing forbidden key ${key}`);
      assert.equal(isSafeUiActionId(key), false, `isSafeUiActionId should reject ${key}`);
      const candidate = { sourceItemId: "item-1", source: "fence", blockIndex: 0, actionId: key };
      assert.equal(isUiSubmittedActionRef(candidate), false, `zero-zod guard should reject ${key}`);
      assert.equal(UiSubmittedActionRef.safeParse(candidate).success, false, `zod schema should reject ${key}`);
    }

    assert.equal(isSafeUiActionId("confirm_storage.v1-a"), true);
    assert.equal(isSafeUiActionId(""), false);
    assert.equal(isSafeUiActionId(123), false);

    // Source-specific blockIndex bounds: fence 0..3, block 0..7.
    for (const good of [
      { sourceItemId: "item-1", source: "fence", blockIndex: 0, actionId: "ok" },
      { sourceItemId: "item-1", source: "fence", blockIndex: 3, actionId: "ok" },
      { sourceItemId: "item-1", source: "block", blockIndex: 0, actionId: "ok" },
      { sourceItemId: "item-1", source: "block", blockIndex: 7, actionId: "ok" },
    ]) {
      assert.equal(isUiSubmittedActionRef(good), true, `guard should accept ${JSON.stringify(good)}`);
      assert.equal(UiSubmittedActionRef.safeParse(good).success, true, `zod should accept ${JSON.stringify(good)}`);
    }
    for (const bad of [
      { sourceItemId: "item-1", source: "fence", blockIndex: 4, actionId: "ok" },
      { sourceItemId: "item-1", source: "fence", blockIndex: 7, actionId: "ok" },
      { sourceItemId: "item-1", source: "block", blockIndex: 8, actionId: "ok" },
      { sourceItemId: "item-1", source: "fence", blockIndex: -1, actionId: "ok" },
      { sourceItemId: "item-1", source: "fence", blockIndex: 0.5, actionId: "ok" },
    ]) {
      assert.equal(isUiSubmittedActionRef(bad), false, `guard should reject ${JSON.stringify(bad)}`);
      assert.equal(UiSubmittedActionRef.safeParse(bad).success, false, `zod should reject ${JSON.stringify(bad)}`);
    }

    // Slash command helper only flags leading `/` (ignoring leading whitespace), allowing mid-sentence paths.
    assert.equal(isUiActionSlashCommand("/clear"), true);
    assert.equal(isUiActionSlashCommand("  \t /compact now"), true);
    assert.equal(isUiActionSlashCommand("\n/side topic"), true);
    assert.equal(isUiActionSlashCommand("采用 /src/app.ts 方案"), false);
    assert.equal(isUiActionSlashCommand("Run pnpm test"), false);
    assert.equal(isUiActionSlashCommand("   "), false);

    // AssistantMessageContent & PersistedAssistantMessageContent accept optional `partialSnapshot: true` (and reject false).
    assert.equal(
      PersistedAssistantMessageContent.parse({ kind: "assistant_message", text: "partial", partialSnapshot: true })
        .partialSnapshot,
      true,
    );
    assert.equal(
      PersistedAssistantMessageContent.parse({ kind: "assistant_message", text: "normal" }).partialSnapshot,
      undefined,
    );
    assert.equal(
      PersistedAssistantMessageContent.safeParse({
        kind: "assistant_message",
        text: "bad",
        partialSnapshot: false,
      }).success,
      false,
    );
    const partialItem = Item.parse({
      id: "a-partial",
      threadId: "t1",
      turnId: "turn-1",
      ordinal: 2,
      createdAt: 1000,
      updatedAt: 1000,
      kind: "assistant_message",
      text: "partial",
      partialSnapshot: true,
    });
    assert.equal(partialItem.kind === "assistant_message" && partialItem.partialSnapshot, true);

    // thread.rolledBack accepts optional `clearedQueueUiActionIds` while staying backward-compatible without it.
    const rollbackBase = {
      sequence: 11,
      eventId: "e11",
      occurredAt: 2000,
      commandId: "c11",
      type: "thread.rolledBack",
      payload: {
        threadId: "t1",
        fromTurnOrdinal: 2,
        fromOrdinal: 3,
        conversations: [],
        contextClearPending: false,
        promoted: [],
        lastTaskNumber: null,
        rolledBackAt: 2000,
      },
    };
    assert.deepEqual(decodeOrchestrationEvent(rollbackBase), OrchestrationEvent.parse(rollbackBase));
    const rollbackWithCleared = {
      ...rollbackBase,
      payload: { ...rollbackBase.payload, clearedQueueUiActionIds: ["q1", "q2"] },
    };
    const decodedRollback = decodeOrchestrationEvent(rollbackWithCleared);
    assert.deepEqual(decodedRollback, OrchestrationEvent.parse(rollbackWithCleared));
    assert.deepEqual(
      decodedRollback && decodedRollback.type === "thread.rolledBack"
        ? decodedRollback.payload.clearedQueueUiActionIds
        : null,
      ["q1", "q2"],
    );
  });

  test("OpenUI Phase 2 (v52/v53): openuiFence action source and transient openUiSearch validate bounds and strip on persistence", () => {
    assert.equal(OPENUI_FENCE_LANGUAGE, "openui");
    assert.equal(OPENUI_FORMAT_VERSION, 1);
    assert.equal(OPENUI_SEARCH_MAX_PER_MESSAGE, 4);

    const openUiRef = {
      sourceItemId: "item-openui-1",
      source: "openuiFence" as const,
      blockIndex: 3,
      actionId: "confirm_shift",
    };
    assert.equal(isUiSubmittedActionRef(openUiRef), true);
    assert.deepEqual(UiSubmittedActionRef.parse(openUiRef), openUiRef);

    // Rejects out-of-range blockIndex (>= 4) for openuiFence
    const badIndexRef = { ...openUiRef, blockIndex: 4 };
    assert.equal(isUiSubmittedActionRef(badIndexRef), false);
    assert.equal(UiSubmittedActionRef.safeParse(badIndexRef).success, false);

    // OpenUiSearchEntry validation and parity between zero-Zod guard and Zod schema
    const searchSchema = getOpenUiSearchEntrySchema();
    const validEntry = { index: 0, rawHash: "f:10:0123456789abcdef", text: "Shift Schedule" };
    assert.equal(isOpenUiSearchEntry(validEntry), true);
    assert.deepEqual(searchSchema.parse(validEntry), validEntry);
    for (const bad of [
      { ...validEntry, index: -1 },
      { ...validEntry, index: 4 },
      { ...validEntry, rawHash: "" },
      { ...validEntry, text: "\ud800" },
      { ...validEntry, text: 123 },
    ]) {
      assert.equal(isOpenUiSearchEntry(bad), false);
      assert.equal(searchSchema.safeParse(bad).success, false);
    }

    // Wire AssistantMessageContent preserves openUiSearch while Persisted/Provider/item.record strip it
    const wire = ItemContent.parse({
      kind: "assistant_message",
      text: '```openui\nroot = Col([Title("Hi")])\n```',
      openUiSearch: [validEntry],
    });
    assert.deepEqual(wire.kind === "assistant_message" ? wire.openUiSearch : null, [validEntry]);

    const persisted = PersistedAssistantMessageContent.parse({
      kind: "assistant_message",
      text: "hi",
      openUiSearch: [validEntry],
    });
    assert.equal("openUiSearch" in persisted, false);

    const provider = ProviderItemContent.parse({
      kind: "assistant_message",
      text: "hi",
      openUiSearch: [validEntry],
    });
    assert.equal("openUiSearch" in provider, false);
  });
});
