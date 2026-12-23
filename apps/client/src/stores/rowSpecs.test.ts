import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ContentBlockEnvelope, PrecompiledUiEntry } from "@suco/protocol/client";
import { precompileAssistantUiBlocks } from "@suco/shared";
import type { ConversationRow } from "./conversation.ts";
import { countDocumentCustomBlocks, type MarkdownDocument } from "./fileLinks.ts";
import {
  CODE_FOLD_LINES,
  countUiFences,
  createStreamingFenceIndexTracker,
  isNativeFenceBudgetEligible,
  isTrailingUnclosedFence,
  ROW_SPECS,
  rowCellKind,
  rowContainsKey,
  rowIsEmpty,
  rowOrdinal,
  rowPrefetchMarkdown,
  rowSearchableText,
} from "./rowSpecs.ts";

const MODEL_A = { provider: "codex" as const, model: "gpt-6", effort: null, speed: null, ultracode: false };
const MODEL_B = { provider: "claude" as const, model: "claude-opus", effort: null, speed: null, ultracode: false };

function makeUiBlockFence(n: number): string {
  return `\`\`\`suco-ui\n${JSON.stringify({
    version: 1,
    fallbackText: `FenceFallback-${n}`,
    root: { type: "card", title: `FenceCard-${n}`, children: [{ type: "text", content: `FenceBody-${n}` }] },
  })}\n\`\`\``;
}

function makeTurn(overrides: Record<string, unknown> = {}) {
  return {
    id: "turn-1",
    threadId: "t1",
    ordinal: 1,
    status: "completed" as const,
    model: MODEL_A,
    workspaceId: "w1",
    permissionMode: "auto" as const,
    guest: null,
    handoff: null,
    freshContext: false,
    error: null,
    usage: null,
    interruptRequestedAt: null,
    undoneAt: null,
    createdAt: 1,
    startedAt: 1,
    completedAt: 2,
    ...overrides,
  };
}

function assistantRow(
  id: string,
  text: string,
  blocks?: readonly ContentBlockEnvelope[],
  precompiledUi?: readonly PrecompiledUiEntry[],
): ConversationRow {
  return {
    kind: "item",
    key: id,
    turn: undefined,
    liveOutput: null,
    item: {
      id,
      threadId: "t1",
      turnId: "turn-1",
      ordinal: 2,
      kind: "assistant_message",
      text,
      ...(blocks ? { blocks: [...blocks] } : {}),
      ...(precompiledUi ? { precompiledUi: [...precompiledUi] } : {}),
      createdAt: 2,
      updatedAt: 2,
    },
  };
}

describe("ROW_SPECS exhaustive descriptors", () => {
  test("covers all 16 ConversationRow kinds and resolves cellKind, isEmpty, containsKey, prefetchMarkdown", () => {
    assert.equal(Object.keys(ROW_SPECS).length, 16);

    const aRow = assistantRow("a1", "hello markdown");
    assert.equal(rowCellKind(aRow), "assistant");
    assert.equal(rowIsEmpty(aRow), false);
    assert.equal(rowContainsKey(aRow, "a1"), true);
    assert.equal(rowContainsKey(aRow, "other"), false);
    assert.equal(rowPrefetchMarkdown(aRow), "hello markdown");

    const liveAssistant: ConversationRow = {
      kind: "live",
      key: "live-a",
      live: {
        threadId: "t1",
        turnId: "turn-1",
        itemId: "live-a",
        kind: "assistant_message",
        text: "streaming",
        truncated: false,
      },
    };
    assert.equal(rowCellKind(liveAssistant), "assistant");
    assert.equal(rowPrefetchMarkdown(liveAssistant), null);

    const emptyThinking: ConversationRow = { kind: "thinking", key: "thinking", turn: null };
    const activeThinking: ConversationRow = { kind: "thinking", key: "thinking", turn: makeTurn() as never };
    assert.equal(rowIsEmpty(emptyThinking), true);
    assert.equal(rowIsEmpty(activeThinking), false);

    const emptySwitch: ConversationRow = {
      kind: "switch",
      key: "switch:1",
      turn: makeTurn() as never,
      from: MODEL_A,
      otherConversation: false,
    };
    const modelChangedSwitch: ConversationRow = {
      kind: "switch",
      key: "switch:2",
      turn: makeTurn({ model: MODEL_B }) as never,
      from: MODEL_A,
      otherConversation: false,
    };
    const fullHandoffSwitch: ConversationRow = {
      kind: "switch",
      key: "switch:3",
      turn: makeTurn({ handoff: { mode: "full", uncertain: false, fromParent: false } }) as never,
      from: MODEL_A,
      otherConversation: false,
    };
    assert.equal(rowIsEmpty(emptySwitch), true);
    assert.equal(rowIsEmpty(modelChangedSwitch), false);
    assert.equal(rowIsEmpty(fullHandoffSwitch), false);
  });

  test("M2 + M13: delegates to projectAssistantSearchText across fenced suco-ui and structured item.blocks with shared 4-block budget", () => {
    const text = [makeUiBlockFence(1), makeUiBlockFence(2), makeUiBlockFence(3)].join("\n\n");
    assert.equal(countUiFences(text), 3);

    const blocks: ContentBlockEnvelope[] = [
      {
        type: "suco.ui",
        version: 1,
        payload: {
          version: 1,
          root: { type: "metric", label: "FourthNativeMetric", value: "99%" },
        },
        fallbackText: "Block4Fallback",
      },
      // 5th native block exceeds the shared 4-block budget -> must degrade to fallbackText only.
      {
        type: "suco.ui",
        version: 1,
        payload: {
          version: 1,
          root: { type: "metric", label: "FifthOverBudgetMetric", value: "100%" },
        },
        fallbackText: "Block5FallbackOnly",
      },
      // Unknown future type -> degrades cleanly to fallbackText.
      {
        type: "vendor.future",
        version: 2,
        payload: { secret: "should-not-search" },
        fallbackText: "FutureVendorFallback",
      },
    ];

    const row = assistantRow("a-mixed", text, blocks);
    const searchable = rowSearchableText(row);
    assert.ok(searchable.includes("FenceCard-1"));
    assert.ok(searchable.includes("FenceBody-3"));
    assert.ok(searchable.includes("FourthNativeMetric"));
    assert.equal(searchable.includes("FifthOverBudgetMetric"), false);
    assert.ok(searchable.includes("Block5FallbackOnly"));
    assert.ok(searchable.includes("FutureVendorFallback"));
    assert.equal(searchable.includes("should-not-search"), false);
  });

  test("degrades malformed ```suco-ui blocks to fallbackText for search without throwing", () => {
    const row = assistantRow(
      "a-bad-ui",
      '```suco-ui\n{"type":"suco.ui","version":99,"payload":{},"fallbackText":"Fallback Chart Summary"}\n```',
    );
    const searchable = rowSearchableText(row);
    assert.ok(searchable.includes("Fallback Chart Summary"));
  });

  test("M4: isTrailingUnclosedFence handles 0/1/2 partial closing backticks and disambiguates duplicate blocks by occurrenceIndex", () => {
    const json = '{"type":"card","title":"Same"}';

    // 0, 1, and 2 trailing closing backticks are ALL still unclosed while streaming!
    assert.equal(isTrailingUnclosedFence(`\`\`\`suco-ui\n${json}`, "suco-ui", json, 0), true);
    assert.equal(isTrailingUnclosedFence(`\`\`\`suco-ui\n${json}\n\``, "suco-ui", json, 0), true);
    assert.equal(isTrailingUnclosedFence(`\`\`\`suco-ui\n${json}\n\`\``, "suco-ui", json, 0), true);
    // Without occurrenceIndex, partial backticks are also recognized as matching the unclosed trailing fence.
    assert.equal(isTrailingUnclosedFence(`\`\`\`suco-ui\n${json}\n\``, "suco-ui", json), true);
    assert.equal(isTrailingUnclosedFence(`\`\`\`suco-ui\n${json}\n\`\``, "suco-ui", json), true);

    // Once the 3rd closing backtick arrives, the fence is closed!
    assert.equal(isTrailingUnclosedFence(`\`\`\`suco-ui\n${json}\n\`\`\``, "suco-ui", json, 0), false);

    // Duplicate identical blocks: block 0 is closed, block 1 is still streaming unclosed!
    const dupStreaming = `\`\`\`suco-ui\n${json}\n\`\`\`\n\n\`\`\`suco-ui\n${json}\n\`\``;
    assert.equal(isTrailingUnclosedFence(dupStreaming, "suco-ui", json, 0), false);
    assert.equal(isTrailingUnclosedFence(dupStreaming, "suco-ui", json, 1), true);
  });

  test("R2-M5: unresolved streaming fence returns -1 (ineligible for native budget) and finalized AST counts custom blocks accurately", () => {
    const tracker = createStreamingFenceIndexTracker();
    const json1 = '{"version":1,"root":{"type":"text","content":"A"}}';
    const json2 = '{"version":1,"root":{"type":"text","content":"B"}}';
    const src = `\`\`\`suco-ui\n${json1}\n\`\`\`\n\n\`\`\`suco-ui\n${json2}`;

    const c0 = tracker.claim(src, "suco-ui", json1);
    const c1 = tracker.claim(src, "suco-ui", json2);
    assert.equal(c0.index, 0);
    assert.equal(c1.index, 1);

    // Unmatched payload must return -1 (NEVER 0!) so it cannot bypass the 4-block native budget.
    const unmatched = tracker.claim(src, "suco-ui", '{"version":1,"root":{"type":"text","content":"UNMATCHED"}}');
    assert.equal(unmatched.index, -1);
    assert.equal(isNativeFenceBudgetEligible(-1), false);
    assert.equal(isNativeFenceBudgetEligible(0), true);
    assert.equal(isNativeFenceBudgetEligible(3), true);
    assert.equal(isNativeFenceBudgetEligible(4), false);

    c0.release();
    c1.release();

    // Finalized AST count walks nested containers while ignoring ordinary code blocks.
    const doc: MarkdownDocument = {
      blocks: [
        { type: "codeBlock", language: "markdown", code: "```suco-ui\n{}\n```" },
        { type: "custom", name: "suco-ui", text: json1 },
        {
          type: "blockquote",
          children: [{ type: "custom", name: "suco-ui", text: json2 }],
        },
        {
          type: "list",
          items: [{ children: [{ type: "custom", name: "other-ext", text: "x" }] }],
        },
      ],
    };
    assert.equal(countDocumentCustomBlocks(doc, "suco-ui"), 2);
    assert.equal(rowOrdinal(assistantRow("ord-check", "hi")), 2);
  });

  test("R2-S1: single-pass search does not re-parse inner ```suco-ui inside 4-backtick markdown examples or steal native budget", () => {
    const exampleFence = [
      "````markdown",
      ...Array.from({ length: CODE_FOLD_LINES }, (_, i) => `example-line-${i}`),
      "```suco-ui",
      JSON.stringify({
        version: 1,
        fallbackText: "HiddenAfterFoldFallback",
        root: { type: "card", title: "ExampleCardAfterFold", children: [] },
      }),
      "```",
      "````",
    ].join("\n");

    const fourRealFences = [makeUiBlockFence(1), makeUiBlockFence(2), makeUiBlockFence(3), makeUiBlockFence(4)].join(
      "\n\n",
    );
    const row = assistantRow("a-4tick", `${exampleFence}\n\n${fourRealFences}`);

    // Folded by default: inner ```suco-ui past line 50 is NOT searchable, and all 4 real fences keep their full budget!
    const collapsed = rowSearchableText(row, { isCodeBlockOpen: () => false });
    assert.equal(collapsed.includes("ExampleCardAfterFold"), false);
    assert.equal(collapsed.includes("HiddenAfterFoldFallback"), false);
    assert.ok(collapsed.includes("FenceCard-1"));
    assert.ok(collapsed.includes("FenceCard-4"), "4-backtick markdown example must not steal native block budget");

    // Short 4-backtick example stays literal code text (never compiled as UI block or stealing budget).
    const shortExample = [
      "````markdown",
      "```suco-ui",
      JSON.stringify({
        version: 1,
        fallbackText: "ShortExampleFallback",
        root: { type: "card", title: "ShortExampleTitle", children: [] },
      }),
      "```",
      "````",
    ].join("\n");
    const shortRow = assistantRow("a-4tick-short", `${shortExample}\n\n${fourRealFences}`);
    const shortText = rowSearchableText(shortRow);
    // Literal JSON keys remain present (proving it stayed code text, not compiled into searchText-only extraction).
    assert.ok(shortText.includes('"fallbackText":"ShortExampleFallback"'));
    assert.ok(shortText.includes("FenceCard-4"), "all 4 real blocks still compile natively");
  });

  test("R3-M2: streaming tracker never double-claims the same budget slot for duplicate or entity-escaped fences", () => {
    const body = JSON.stringify({
      version: 1,
      fallbackText: "dup",
      root: { type: "text", content: "dup" },
    });
    const source = [
      "```suco-ui\n" + body + "\n```",
      ...Array.from({ length: 5 }, () => "```suco&#45;ui\n" + body + "\n```"),
    ].join("\n\n");

    const tracker = createStreamingFenceIndexTracker();
    const claims = Array.from({ length: 6 }, () => tracker.claim(source, "suco-ui", body));
    assert.deepEqual(
      claims.map((c) => c.index),
      [0, -1, -1, -1, -1, -1],
    );
    assert.equal(claims.filter((c) => isNativeFenceBudgetEligible(c.index)).length, 1);

    // Releasing the first claim allows a subsequent replacement mount to cleanly reclaim slot 0.
    claims[0]!.release();
    const reclaimed = tracker.claim(source, "suco-ui", body);
    assert.equal(reclaimed.index, 0);
    reclaimed.release();
    for (const c of claims.slice(1)) c.release();
  });

  test("Stage 1.2: rowSearchableText consumes valid item.precompiledUi (including computed values) and falls back cleanly on tampered entries", () => {
    const fenceJson = JSON.stringify({
      version: 1,
      initialState: { p: 0.8, cores: 4 },
      computed: { speedup: "1 / ((1 - p) + p / cores)" },
      root: { type: "metric", label: "Amdahl", value: "{{fixed(speedup, 2)}}x" },
    });
    const text = `\`\`\`suco-ui\n${fenceJson}\n\`\`\``;
    const blocks: ContentBlockEnvelope[] = [
      { type: "vendor.noop", version: 1, payload: {}, fallbackText: "VendorSkip" },
      {
        type: "suco.ui",
        version: 1,
        payload: {
          version: 1,
          initialState: { a: 6, b: 7 },
          computed: { prod: "a * b" },
          root: { type: "text", content: "Product={{prod}}" },
        },
        fallbackText: "ProductFallback",
      },
    ];
    const precompiled = precompileAssistantUiBlocks(text, blocks);
    assert.equal(precompiled.length, 2);

    // Tamper the first entry's nodeCount so it must fall back to local compilation, while entry #2 hits Host IR.
    const partiallyTampered = structuredClone(precompiled);
    if (partiallyTampered[0]!.result.ok) {
      (partiallyTampered[0]!.result.doc as { nodeCount: number }).nodeCount = 999;
    }

    const row = assistantRow("a-precompiled", text, blocks, partiallyTampered);
    const searchable = rowSearchableText(row);
    assert.ok(searchable.includes("2.50x"));
    assert.ok(searchable.includes("VendorSkip"));
    assert.ok(searchable.includes("Product=42"));

    // M6 regression: mismatched rawHash (e.g. shifted fence entry from another block) falls back to local compile!
    const otherFenceText = `\`\`\`suco-ui\n${JSON.stringify({
      version: 1,
      root: { type: "text", content: "WrongShiftedText" },
    })}\n\`\`\``;
    const wrongPrecompiled = precompileAssistantUiBlocks(otherFenceText);
    const misalignedRow = assistantRow("a-misaligned", text, undefined, wrongPrecompiled);
    const misalignedSearch = rowSearchableText(misalignedRow);
    assert.ok(misalignedSearch.includes("2.50x"));
    assert.equal(misalignedSearch.includes("WrongShiftedText"), false);
  });
});
