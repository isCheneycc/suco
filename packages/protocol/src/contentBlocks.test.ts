import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  CONTENT_BLOCK_FALLBACK_MAX_LENGTH,
  CONTENT_BLOCK_MAX_PAYLOAD_BYTES,
  CONTENT_BLOCK_MAX_VERSION,
  CONTENT_BLOCK_TYPE_MAX_LENGTH,
  CONTENT_BLOCKS_MAX_PER_MESSAGE,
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
  OPENUI_SEARCH_RAW_HASH_MAX_LENGTH,
  parseContentBlockEnvelope,
  parseHostMessage,
  parseRpcResult,
  PersistedAssistantMessageContent,
  PROTOCOL_VERSION,
  ProviderItemContent,
  QueueEntry,
  UI_BLOCK_FENCE_LANGUAGE,
  UI_BLOCK_TYPE,
  UI_BLOCK_VERSION,
  UI_FENCE_MAX_PER_MESSAGE,
  UiSubmittedActionRef,
} from "./client.ts";
import { Command, CommandRejectionCode, OrchestrationEvent } from "./index.ts";

describe("contentBlocks open envelope contract", () => {
  test("exports expected Intelligent UI constants on client entrypoint", () => {
    assert.equal(UI_BLOCK_TYPE, "suco.ui");
    assert.equal(UI_BLOCK_VERSION, 1);
    assert.equal(UI_BLOCK_FENCE_LANGUAGE, "suco-ui");
    assert.equal(CONTENT_BLOCKS_MAX_PER_MESSAGE, 8);
    assert.equal(CONTENT_BLOCK_MAX_PAYLOAD_BYTES, 64 * 1024);
  });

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

  test("M13: AssistantMessage.blocks is optional, caps at 8 blocks, accepts unknown types/versions, and keeps client/Host parity", () => {
    // Legacy assistant message without blocks remains valid with blocks === undefined.
    const legacy = ItemContent.parse({ kind: "assistant_message", text: "plain text" });
    assert.equal(legacy.kind, "assistant_message");
    if (legacy.kind === "assistant_message") {
      assert.equal(legacy.blocks, undefined);
    }

    const blocks = [
      {
        type: UI_BLOCK_TYPE,
        version: UI_BLOCK_VERSION,
        payload: { root: { type: "text", content: "hi" } },
        fallbackText: "hi",
      },
      {
        type: "vendor.future_map",
        version: 42,
        payload: { lat: 39.9, lng: 116.4, nested: [1, true, null] },
        fallbackText: "Beijing 39.9N 116.4E",
      },
    ];
    const itemPayload = {
      id: "i-blocks",
      threadId: "t1",
      turnId: "turn-1",
      ordinal: 1,
      createdAt: 1000,
      updatedAt: 1000,
      kind: "assistant_message" as const,
      text: "Summary below",
      blocks,
    };

    const parsedItem = Item.parse(itemPayload);
    assert.equal(parsedItem.kind, "assistant_message");
    if (parsedItem.kind === "assistant_message") {
      assert.deepEqual(parsedItem.blocks, blocks);
    }

    // Parity between client lazy orchestration event decoder, Host OrchestrationEvent, and thread.history RPC result.
    const rawEvent = {
      sequence: 7,
      eventId: "e7",
      occurredAt: 1000,
      commandId: null,
      type: "item.recorded",
      payload: { item: itemPayload },
    };
    assert.deepEqual(decodeOrchestrationEvent(rawEvent), OrchestrationEvent.parse(rawEvent));

    const historyRes = parseRpcResult("thread.history", {
      threadId: "t1",
      turns: [],
      items: [itemPayload],
      requests: [],
      hasMore: false,
    });
    assert.equal(historyRes.items.length, 1);

    // Rejects > 8 blocks or oversized payload inside blocks.
    const nineBlocks = Array.from({ length: CONTENT_BLOCKS_MAX_PER_MESSAGE + 1 }, (_, i) => ({
      type: "acme.note",
      version: 1,
      payload: { i },
      fallbackText: `note ${i}`,
    }));
    assert.equal(ItemContent.safeParse({ kind: "assistant_message", text: "x", blocks: nineBlocks }).success, false);
    assert.equal(
      ItemContent.safeParse({
        kind: "assistant_message",
        text: "x",
        blocks: [
          {
            type: "acme.huge",
            version: 1,
            payload: { s: "a".repeat(CONTENT_BLOCK_MAX_PAYLOAD_BYTES) },
            fallbackText: "huge",
          },
        ],
      }).success,
      false,
    );
  });

  test("Stage 5 (v53): removes precompiledUi & live.ui wire fields while preserving openUiSearch, legacy envelopes, and historical action refs", () => {
    assert.equal(PROTOCOL_VERSION, 54);
    assert.equal(UI_FENCE_MAX_PER_MESSAGE, 4);
    assert.equal(OPENUI_SEARCH_RAW_HASH_MAX_LENGTH, 64);

    // Unknown wire field `precompiledUi` is stripped by AssistantMessageContent / ItemContent / PersistedAssistantMessageContent.
    const legacyPre = [{ source: "fence", index: 0, rawHash: "f:1:0", result: { ok: true } }];
    const strippedWire = ItemContent.parse({
      kind: "assistant_message",
      text: "```suco-ui\n{}\n```",
      precompiledUi: legacyPre,
    });
    assert.equal("precompiledUi" in strippedWire, false);
    const strippedPersisted = PersistedAssistantMessageContent.parse({
      kind: "assistant_message",
      text: "hello",
      precompiledUi: legacyPre,
    });
    assert.equal("precompiledUi" in strippedPersisted, false);
    const strippedProvider = ProviderItemContent.parse({
      kind: "assistant_message",
      text: "hello",
      precompiledUi: legacyPre,
    });
    assert.equal("precompiledUi" in strippedProvider, false);
    const strippedCmd = Command.parse({
      type: "item.record",
      threadId: "t1",
      turnId: "turn-1",
      itemId: "i-1",
      content: { kind: "assistant_message", text: "hello", precompiledUi: legacyPre },
    });
    assert.equal(strippedCmd.type === "item.record" && "precompiledUi" in strippedCmd.content, false);

    // Retired `live.ui` HostMessage frame is rejected cleanly on protocol v53.
    assert.throws(() =>
      parseHostMessage({
        type: "live.ui",
        ui: { threadId: "t1", turnId: "turn-1", itemId: "item-1", entries: [] },
      }),
    );

    // Wire `item.recorded` and `thread.history` still round-trip `openUiSearch` symmetrically across Host & client.
    const itemWithOpenUi = {
      id: "i-openui",
      threadId: "t1",
      turnId: "turn-1",
      ordinal: 2,
      createdAt: 1000,
      updatedAt: 1000,
      kind: "assistant_message" as const,
      text: '```openui\nroot = Text("hi")\n```',
      openUiSearch: [{ index: 0, rawHash: "f:a:0123456789abcdef", text: "hi" }],
    };
    const rawEvent = {
      sequence: 8,
      eventId: "e8",
      occurredAt: 1000,
      commandId: null,
      type: "item.recorded",
      payload: { item: itemWithOpenUi },
    };
    assert.deepEqual(decodeOrchestrationEvent(rawEvent), OrchestrationEvent.parse(rawEvent));
    const historyRes = parseRpcResult("thread.history", {
      threadId: "t1",
      turns: [],
      items: [itemWithOpenUi],
      requests: [],
      hasMore: false,
    });
    const first = historyRes.items[0]!;
    assert.equal(first.kind, "assistant_message");
    if (first.kind === "assistant_message") {
      assert.deepEqual(first.openUiSearch, itemWithOpenUi.openUiSearch);
    }
  });

  test("Stage 3.1: UiSubmittedActionRef validates bounds and round-trips across sendMessage, QueueEntry, QueueRestoreEntry, and UserMessage", () => {
    const ref = {
      sourceItemId: "item-assistant-1",
      source: "fence" as const,
      blockIndex: 0,
      actionId: "confirm_storage.v1-a",
    };
    assert.deepEqual(UiSubmittedActionRef.parse(ref), ref);
    assert.deepEqual(UiSubmittedActionRef.parse({ ...ref, source: "block", blockIndex: 7, actionId: "a".repeat(64) }), {
      ...ref,
      source: "block",
      blockIndex: 7,
      actionId: "a".repeat(64),
    });

    for (const bad of [
      null,
      {},
      { ...ref, sourceItemId: "" },
      { ...ref, sourceItemId: "bad\uD800id" },
      { ...ref, source: "html" },
      { ...ref, blockIndex: -1 },
      { ...ref, blockIndex: 8 },
      { ...ref, blockIndex: 1.5 },
      { ...ref, actionId: "" },
      { ...ref, actionId: "_leading_underscore" },
      { ...ref, actionId: "-leading-dash" },
      { ...ref, actionId: "has space" },
      { ...ref, actionId: "a".repeat(65) },
    ]) {
      assert.equal(UiSubmittedActionRef.safeParse(bad).success, false, `should reject ${JSON.stringify(bad)}`);
    }

    const sendCmd = Command.parse({
      type: "thread.sendMessage",
      threadId: "t1",
      messageId: "m1",
      text: "Confirmed SQLite",
      uiAction: ref,
    });
    assert.equal(sendCmd.type, "thread.sendMessage");
    if (sendCmd.type === "thread.sendMessage") {
      assert.deepEqual(sendCmd.uiAction, ref);
    }

    const restoreCmd = Command.parse({
      type: "queue.restore",
      threadId: "t1",
      entries: [
        {
          messageId: "m2",
          text: "Confirmed SQLite",
          resources: [],
          references: [],
          position: 1,
          pauseReason: null,
          uiAction: ref,
        },
      ],
    });
    assert.equal(restoreCmd.type, "queue.restore");
    if (restoreCmd.type === "queue.restore") {
      assert.deepEqual(restoreCmd.entries[0]?.uiAction, ref);
    }

    const queued = QueueEntry.parse({
      id: "m2",
      threadId: "t1",
      text: "Confirmed SQLite",
      resources: [],
      position: 1,
      steering: false,
      pausedAt: null,
      pauseReason: null,
      uiAction: ref,
      createdAt: 1000,
    });
    assert.deepEqual(queued.uiAction, ref);

    const userItem = Item.parse({
      id: "m1",
      threadId: "t1",
      turnId: "turn-2",
      ordinal: 3,
      createdAt: 1000,
      updatedAt: 1000,
      kind: "user_message",
      text: "Confirmed SQLite",
      resources: [],
      uiAction: ref,
    });
    assert.equal(userItem.kind, "user_message");
    if (userItem.kind === "user_message") {
      assert.deepEqual(userItem.uiAction, ref);
    }

    const queueAddedEvent = {
      sequence: 10,
      eventId: "e10",
      occurredAt: 1000,
      commandId: "c10",
      type: "queue.added",
      payload: { entry: queued },
    };
    assert.deepEqual(decodeOrchestrationEvent(queueAddedEvent), OrchestrationEvent.parse(queueAddedEvent));

    assert.equal(CommandRejectionCode.parse("ui_action_already_submitted"), "ui_action_already_submitted");
    assert.equal(CommandRejectionCode.parse("ui_action_invalid"), "ui_action_invalid");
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
