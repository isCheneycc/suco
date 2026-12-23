import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  CONTENT_BLOCK_FALLBACK_MAX_LENGTH,
  CONTENT_BLOCK_MAX_PAYLOAD_BYTES,
  CONTENT_BLOCK_MAX_VERSION,
  CONTENT_BLOCK_TYPE_MAX_LENGTH,
  CONTENT_BLOCKS_MAX_PER_MESSAGE,
  decodeOrchestrationEvent,
  getContentBlockEnvelopeSchema,
  getPrecompiledUiEntrySchema,
  isContentBlockEnvelope,
  isPrecompiledUiEntry,
  isUiBlockEnvelope,
  isValidContentBlockPayload,
  isValidContentBlockType,
  Item,
  ItemContent,
  parseContentBlockEnvelope,
  parseRpcResult,
  PersistedAssistantMessageContent,
  PRECOMPILED_UI_MAX_PER_MESSAGE,
  PRECOMPILED_UI_RAW_HASH_MAX_LENGTH,
  ProviderItemContent,
  UI_BLOCK_FENCE_LANGUAGE,
  UI_BLOCK_TYPE,
  UI_BLOCK_VERSION,
} from "./client.ts";
import { Command, OrchestrationEvent } from "./index.ts";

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

  test("Stage 1.1: PrecompiledUiEntry & AssistantMessage.precompiledUi stay lightweight, bounded, require rawHash, strip on persistence, and maintain client/Host parity", () => {
    assert.equal(PRECOMPILED_UI_MAX_PER_MESSAGE, 4);
    assert.equal(PRECOMPILED_UI_RAW_HASH_MAX_LENGTH, 64);
    const schema = getPrecompiledUiEntrySchema();

    const validEntries = [
      {
        source: "fence" as const,
        index: 0,
        rawHash: "f:2:0123456789abcdef",
        result: { ok: true, doc: { version: 1 }, searchText: "ok", estimatedBytes: 100 },
      },
      {
        source: "block" as const,
        index: 7,
        rawHash: "b:a:fedcba9876543210",
        result: { ok: false, reason: "invalid_json", fallbackText: "fallback" },
      },
    ];
    for (const entry of validEntries) {
      assert.equal(isPrecompiledUiEntry(entry), true);
      assert.deepEqual(schema.parse(entry), entry);
    }

    // Rejects invalid source, out-of-bounds index, missing/oversized/lone-surrogate rawHash, non-plain/missing ok result, and prototype keys.
    for (const bad of [
      null,
      {},
      { source: "other", index: 0, rawHash: "f:1:0", result: { ok: true } },
      { source: "fence", index: -1, rawHash: "f:1:0", result: { ok: true } },
      { source: "fence", index: 4, rawHash: "f:1:0", result: { ok: true } },
      { source: "block", index: 8, rawHash: "b:1:0", result: { ok: true } },
      { source: "fence", index: 0.5, rawHash: "f:1:0", result: { ok: true } },
      { source: "fence", index: 0, result: { ok: true } },
      { source: "fence", index: 0, rawHash: "", result: { ok: true } },
      { source: "fence", index: 0, rawHash: "a".repeat(PRECOMPILED_UI_RAW_HASH_MAX_LENGTH + 1), result: { ok: true } },
      { source: "fence", index: 0, rawHash: "bad\uD800hash", result: { ok: true } },
      { source: "fence", index: 0, rawHash: "f:1:0", result: null },
      { source: "fence", index: 0, rawHash: "f:1:0", result: {} },
      { source: "fence", index: 0, rawHash: "f:1:0", result: { ok: "yes" } },
      JSON.parse('{"source":"fence","index":0,"rawHash":"f:1:0","result":{"ok":true,"constructor":"pwn"}}'),
      JSON.parse('{"source":"fence","index":0,"rawHash":"f:1:0","result":{"ok":true,"__proto__":{}}}'),
    ]) {
      assert.equal(isPrecompiledUiEntry(bad), false, `guard should reject ${JSON.stringify(bad)}`);
      assert.equal(schema.safeParse(bad).success, false, `zod should reject ${JSON.stringify(bad)}`);
    }

    // Direct guard rejects own __proto__ on outer object; zod z.object strips unknown outer keys safely.
    const outerProto = JSON.parse(
      '{"source":"fence","index":0,"rawHash":"f:1:0","result":{"ok":true},"__proto__":{}}',
    ) as Record<string, unknown>;
    assert.equal(isPrecompiledUiEntry(outerProto), false);
    const stripped = schema.parse(outerProto);
    assert.equal(Object.hasOwn(stripped, "__proto__"), false);

    // M7: PersistedAssistantMessageContent / ProviderItemContent / item.record strip transient `precompiledUi`.
    const persistedParsed = PersistedAssistantMessageContent.parse({
      kind: "assistant_message",
      text: "hello",
      precompiledUi: validEntries,
    });
    assert.equal("precompiledUi" in persistedParsed, false);
    const providerParsed = ProviderItemContent.parse({
      kind: "assistant_message",
      text: "hello",
      precompiledUi: validEntries,
    });
    assert.equal("precompiledUi" in providerParsed, false);
    const cmdParsed = Command.parse({
      type: "item.record",
      threadId: "t1",
      turnId: "turn-1",
      itemId: "i-1",
      content: { kind: "assistant_message", text: "hello", precompiledUi: validEntries },
    });
    assert.equal(cmdParsed.type === "item.record" && "precompiledUi" in cmdParsed.content, false);

    // Legacy assistant message without precompiledUi remains valid with precompiledUi === undefined.
    const plain = ItemContent.parse({ kind: "assistant_message", text: "plain" });
    assert.equal(plain.kind === "assistant_message" && plain.precompiledUi, undefined);

    const itemWithPrecompiled = {
      id: "i-pre",
      threadId: "t1",
      turnId: "turn-1",
      ordinal: 2,
      createdAt: 1000,
      updatedAt: 1000,
      kind: "assistant_message" as const,
      text: "```suco-ui\n{}\n```",
      precompiledUi: validEntries,
    };

    const rawEvent = {
      sequence: 8,
      eventId: "e8",
      occurredAt: 1000,
      commandId: null,
      type: "item.recorded",
      payload: { item: itemWithPrecompiled },
    };
    assert.deepEqual(decodeOrchestrationEvent(rawEvent), OrchestrationEvent.parse(rawEvent));

    const historyRes = parseRpcResult("thread.history", {
      threadId: "t1",
      turns: [],
      items: [itemWithPrecompiled],
      requests: [],
      hasMore: false,
    });
    assert.equal(historyRes.items.length, 1);
    const first = historyRes.items[0]!;
    assert.equal(first.kind, "assistant_message");
    if (first.kind === "assistant_message") {
      assert.deepEqual(first.precompiledUi, validEntries);
    }

    // Rejects > 4 precompiledUi entries.
    const fiveEntries = Array.from({ length: PRECOMPILED_UI_MAX_PER_MESSAGE + 1 }, (_, i) => ({
      source: "block" as const,
      index: i,
      rawHash: `b:1:${i}`,
      result: { ok: true },
    }));
    assert.equal(
      ItemContent.safeParse({ kind: "assistant_message", text: "x", precompiledUi: fiveEntries }).success,
      false,
    );
  });
});
