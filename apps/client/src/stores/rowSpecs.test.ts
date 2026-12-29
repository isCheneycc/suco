import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ContentBlockEnvelope, OpenUiSearchEntry } from "@suco/protocol/client";
import {
  countNativeUiCandidateFences,
  fingerprintOpenUiFenceBody,
  isCandidateFenceWithinSharedBudget,
} from "@suco/shared";
import type { ConversationRow } from "./conversation.ts";
import { countDocumentCustomBlocks, type MarkdownDocument } from "./fileLinks.ts";
import {
  CODE_FOLD_LINES,
  createStreamingFenceIndexTracker,
  isTrailingUnclosedFence,
  matchesFenceOccurrence,
  projectStreamingMarkdown,
  ROW_SPECS,
  rowCellKind,
  rowContainsKey,
  rowIsEmpty,
  rowOrdinal,
  rowPrefetchMarkdown,
  rowSearchableText,
  markdownFenceState,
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

function assistantRow(id: string, text: string, blocks?: readonly ContentBlockEnvelope[]): ConversationRow {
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
      createdAt: 2,
      updatedAt: 2,
    },
  };
}

describe("ROW_SPECS exhaustive descriptors", () => {
  test("covers all ConversationRow kinds and resolves cellKind, isEmpty, containsKey, prefetchMarkdown", () => {
    assert.equal(Object.keys(ROW_SPECS).length, 17);
    const activity: ConversationRow = {
      kind: "activity",
      key: "c1",
      turnId: "turn-1",
      ordinal: 4,
      innerKeys: ["c1", "c2"],
      live: false,
      title: "Viewed",
      count: "",
      recent: [],
      images: [],
    };
    assert.equal(rowCellKind(activity), "activity");
    assert.equal(rowContainsKey(activity, "c2"), true);
    assert.equal(rowIsEmpty(activity), false);
    assert.equal(rowPrefetchMarkdown(activity), null);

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

  test("M2 + M13: delegates to projectAssistantSearchText across legacy suco-ui fences and structured item.blocks with shared 4-block budget", () => {
    const text = [makeUiBlockFence(1), makeUiBlockFence(2), makeUiBlockFence(3)].join("\n\n");
    assert.equal(countNativeUiCandidateFences(text), 3);

    const blocks: ContentBlockEnvelope[] = [
      {
        type: "suco.ui",
        version: 1,
        payload: {
          version: 1,
          root: {
            type: "flowchart",
            nodes: [{ id: "n4", label: "FourthStaticFlowNode" }],
          },
        },
        fallbackText: "Block4Fallback",
      },
      // 5th native block exceeds the shared 4-block budget -> static flowchart must degrade to fallbackText only.
      {
        type: "suco.ui",
        version: 1,
        payload: {
          version: 1,
          root: {
            type: "flowchart",
            nodes: [{ id: "n5", label: "FifthOverBudgetFlowNode" }],
          },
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
    // Legacy dynamic fences project read-only fallbackText, not retired card internals.
    assert.ok(searchable.includes("FenceFallback-1"));
    assert.ok(searchable.includes("FenceFallback-3"));
    assert.equal(searchable.includes("FenceBody-3"), false);
    // 4th block within budget is a compliant static root flowchart -> projects node text.
    assert.ok(searchable.includes("FourthStaticFlowNode"));
    // 5th block exceeds shared 4-block budget -> projects fallbackText only.
    assert.equal(searchable.includes("FifthOverBudgetFlowNode"), false);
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

  test("streaming Markdown keeps a stable UI slot until closure and preserves the real source on handoff", () => {
    const intro = makeUiBlockFence(0) + "\r\n\r\nNext\r\n";
    const opener = intro + "```suco-ui";
    const body = '{"root":{"type":"text","content":"hello"}}';
    const open = opener + "\r\n" + body + "\r\n``";
    assert.equal(projectStreamingMarkdown(opener).text, opener);
    for (const eol of ["\n", "\r", "\r\n"]) {
      assert.equal(projectStreamingMarkdown(opener + eol + body).text, opener + eol);
    }
    const slot = projectStreamingMarkdown(opener + "\r\n");
    for (let i = slot.text.length; i <= open.length; i++) {
      assert.equal(projectStreamingMarkdown(open.slice(0, i)).text, slot.text);
    }
    const tracker = createStreamingFenceIndexTracker();
    const first = tracker.claim(slot, "suco-ui", "");
    assert.equal(first.index, 1);
    assert.equal(isTrailingUnclosedFence(slot, "suco-ui", "", first.index), true);
    const closed = open + "`";
    const next = projectStreamingMarkdown(closed);
    assert.equal(next.text, closed);
    assert.equal(tracker.claim(next, "suco-ui", body).index, 1);
    assert.equal(first.isActive(), false);
    assert.equal(projectStreamingMarkdown("> ~~~SUCO-UI\n> {").text, "> ~~~SUCO-UI\n");
    for (const other of [
      "plain suco-ui",
      '```json\n{"lang":"suco-ui"',
      "````md\n```suco-ui\n{}\n```",
      closed + "\nAfter",
    ]) {
      assert.equal(projectStreamingMarkdown(other).text, other);
    }
  });

  test("mixed quoted fences keep their slots across every split, including a partial quote marker", () => {
    const intro = makeUiBlockFence(0) + "\r\n\r\n~~~mermaid\nA-->B\n~~~\r\r";
    const opener = intro + "> > ~~~SUCO-UI";
    const open = opener + '\r\n> > {"root":{"type":"text","content":"x"}\n> > }\r> > ~~';
    const slot = { language: "suco-ui", occurrenceIndex: 1, code: "" };
    for (let cut = opener.length; cut <= open.length; cut++) {
      const current = projectStreamingMarkdown(open.slice(0, cut));
      assert.equal(current.text, open.slice(0, Math.min(cut, opener.length + 2)), `cut=${cut}`);
      assert.equal(markdownFenceState(current, slot), "open");
      assert.equal(markdownFenceState(current, { language: "mermaid", occurrenceIndex: 0, code: "A-->B" }), "closed");
    }
    const closed = projectStreamingMarkdown(open + "~");
    assert.equal(closed.text, open + "~");
    assert.equal(markdownFenceState(closed, slot), "stale");
    assert.equal(markdownFenceState(closed, { ...slot, code: '{"root":{"type":"text","content":"x"}\n}' }), "closed");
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
    assert.equal(isCandidateFenceWithinSharedBudget(src, "suco-ui", unmatched.index, true), false);
    assert.equal(isCandidateFenceWithinSharedBudget(src, "suco-ui", 0, true), true);
    const five = Array.from({ length: 5 }, (_, index) => makeUiBlockFence(index)).join("\n\n");
    assert.equal(isCandidateFenceWithinSharedBudget(five, "suco-ui", 3), true);
    assert.equal(isCandidateFenceWithinSharedBudget(five, "suco-ui", 4), false);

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

    const fourRealFences = [
      makeUiBlockFence(1),
      makeUiBlockFence(2),
      makeUiBlockFence(3),
      `\`\`\`suco-ui\n${JSON.stringify({
        version: 1,
        fallbackText: "Flow4Fallback",
        root: { type: "flowchart", nodes: [{ id: "n4", label: "FlowNode-4" }] },
      })}\n\`\`\``,
    ].join("\n\n");
    const row = assistantRow("a-4tick", `${exampleFence}\n\n${fourRealFences}`);

    // Folded by default: inner ```suco-ui past line 50 is NOT searchable, and all 4 real fences keep their full budget!
    const collapsed = rowSearchableText(row, { isCodeBlockOpen: () => false });
    assert.equal(collapsed.includes("ExampleCardAfterFold"), false);
    assert.equal(collapsed.includes("HiddenAfterFoldFallback"), false);
    assert.ok(collapsed.includes("FenceFallback-1"));
    assert.ok(collapsed.includes("FlowNode-4"), "4-backtick markdown example must not steal native block budget");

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
    // Literal JSON keys remain present (proving it stayed code text, not projected as a UI block).
    assert.ok(shortText.includes('"fallbackText":"ShortExampleFallback"'));
    assert.ok(shortText.includes("FlowNode-4"), "all 4 real blocks keep their native budget");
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
    assert.equal(claims.filter((c) => isCandidateFenceWithinSharedBudget(source, "suco-ui", c.index, true)).length, 1);

    // Releasing the first claim allows a subsequent replacement mount to cleanly reclaim slot 0.
    claims[0]!.release();
    const reclaimed = tracker.claim(source, "suco-ui", body);
    assert.equal(reclaimed.index, 0);
    reclaimed.release();
    for (const c of claims.slice(1)) c.release();
  });

  test("Stage 5.2: streaming tracker supports overlap-mount handoff for growing/closing unclosed fences while preserving R3-M2", () => {
    const tracker = createStreamingFenceIndexTracker();

    // 1. Growing trailing unclosed fence: new replacement node mounts BEFORE old node's cleanup(release).
    const body1 = '{"version":1,"root":{"type":"card","title":"Step 1"';
    const src1 = `\`\`\`suco-ui\n${body1}`;
    const c1 = tracker.claim(src1, "suco-ui", body1);
    assert.equal(c1.index, 0);

    const body2 = '{"version":1,"root":{"type":"card","title":"Step 1","children":[{"type":"text","content":"Hi"}]';
    const src2 = `\`\`\`suco-ui\n${body2}`;
    const c2 = tracker.claim(src2, "suco-ui", body2);
    assert.equal(c2.index, 0, "growing unclosed fence must keep slot 0 even before prior node releases");

    // Old node releases after replacement mounted; slot 0 stays owned by c2.
    c1.release();

    // 2. Closing backticks arrive; new closed node mounts BEFORE unclosed c2 releases.
    const bodyFinal =
      '{"version":1,"fallbackText":"ok","root":{"type":"card","title":"Step 1","children":[{"type":"text","content":"Hi"}]}}';
    const srcFinal = `\`\`\`suco-ui\n${bodyFinal}\n\`\`\``;
    const cFinal = tracker.claim(srcFinal, "suco-ui", bodyFinal);
    assert.equal(cFinal.index, 0, "closing handoff must inherit slot 0 before prior unclosed node releases");
    c2.release();

    // 3. Once closed, trailing prose growth MUST NOT allow a duplicate/entity-escaped fence to re-claim slot 0 (R3-M2).
    const srcWithProse = `${srcFinal}\n\n\`\`\`suco&#45;ui\n${bodyFinal}\n\`\`\`\nTrailing prose`;
    const dupClosed = tracker.claim(srcWithProse, "suco-ui", bodyFinal);
    assert.equal(dupClosed.index, -1, "closed slot 0 must reject overlapping duplicate claims even after text grows");
    cFinal.release();

    // 4. R3-M2 on UNCLOSED fence: same-snapshot entity-escaped duplicates cannot double-claim the unclosed slot.
    const tracker2 = createStreamingFenceIndexTracker();
    const unclosedDupBody = '{"version":1,"root":{"type":"text","content":"dup"}}';
    const unclosedAttack = [
      `\`\`\`suco&#45;ui\n${unclosedDupBody}\n\`\`\``,
      `\`\`\`suco&#45;ui\n${unclosedDupBody}\n\`\`\``,
      `\`\`\`suco-ui\n${unclosedDupBody}`,
    ].join("\n\n");
    const attackClaims = Array.from({ length: 3 }, () => tracker2.claim(unclosedAttack, "suco-ui", unclosedDupBody));
    assert.deepEqual(
      attackClaims.map((c) => c.index),
      [0, -1, -1],
    );
    for (const c of attackClaims) c.release();

    // 5. Two fences (closed slot 0 + growing unclosed slot 1): overlap growth of slot 1 stays on slot 1.
    const tracker3 = createStreamingFenceIndexTracker();
    const f0 = '{"version":1,"root":{"type":"text","content":"A"}}';
    const f1a = '{"version":1,"root":{"type":"text","content":"B"';
    const f1b = '{"version":1,"root":{"type":"text","content":"BC"';
    const twoA = `\`\`\`suco-ui\n${f0}\n\`\`\`\n\n\`\`\`suco-ui\n${f1a}`;
    const twoB = `\`\`\`suco-ui\n${f0}\n\`\`\`\n\n\`\`\`suco-ui\n${f1b}`;
    const s0 = tracker3.claim(twoA, "suco-ui", f0);
    const s1a = tracker3.claim(twoA, "suco-ui", f1a);
    const s1b = tracker3.claim(twoB, "suco-ui", f1b);
    assert.equal(s0.index, 0);
    assert.equal(s1a.index, 1);
    assert.equal(s1b.index, 1);
    s1a.release();
    s1b.release();
    s0.release();
  });

  test("Stage 5b-2 (M2): blocks unchanged-body 5th entity-escaped fence on slot 3 closure and preserves [0, 1] order on simultaneous grow-close + identical-body open", () => {
    // Astra counterexample 1: 3 closed fences + 1 unclosed fence with complete body -> [0, 1, 2, 3].
    // Next frame: fence 3 closes (body unchanged) + 5th entity-escaped `suco&#45;ui` with same body arrives -> MUST return -1!
    const tracker1 = createStreamingFenceIndexTracker();
    const b0 = '{"version":1,"fallbackText":"0","root":{"type":"text","content":"B0"}}';
    const b1 = '{"version":1,"fallbackText":"1","root":{"type":"text","content":"B1"}}';
    const b2 = '{"version":1,"fallbackText":"2","root":{"type":"text","content":"B2"}}';
    const b3 = '{"version":1,"fallbackText":"3","root":{"type":"text","content":"B3"}}';

    const frame1 = [
      `\`\`\`suco-ui\n${b0}\n\`\`\``,
      `\`\`\`suco-ui\n${b1}\n\`\`\``,
      `\`\`\`suco-ui\n${b2}\n\`\`\``,
      `\`\`\`suco-ui\n${b3}`,
    ].join("\n\n");

    const c0 = tracker1.claim(frame1, "suco-ui", b0);
    const c1 = tracker1.claim(frame1, "suco-ui", b1);
    const c2 = tracker1.claim(frame1, "suco-ui", b2);
    const c3 = tracker1.claim(frame1, "suco-ui", b3);
    assert.deepEqual([c0.index, c1.index, c2.index, c3.index], [0, 1, 2, 3]);

    const frame2 = `${frame1}\n\`\`\`\n\n\`\`\`suco&#45;ui\n${b3}\n\`\`\``;
    const c5Spoof = tracker1.claim(frame2, "suco-ui", b3);
    assert.equal(c5Spoof.index, -1, "entity-escaped 5th fence must NOT steal slot 3 when fence 3 body did not change");
    assert.equal(
      [c0, c1, c2, c3, c5Spoof].filter((c) => isCandidateFenceWithinSharedBudget(frame2, "suco-ui", c.index, true))
        .length,
      4,
    );
    c0.release();
    c1.release();
    c2.release();
    c3.release();
    c5Spoof.release();

    // Astra counterexample 2: fence 0 grows & closes while fence 1 opens with the exact same final body.
    // Replacement node for fence 0 mounts before old fence 0 releases -> takes 0 (stale takeover); new fence 1 takes 1!
    const tracker2 = createStreamingFenceIndexTracker();
    const partial0 = '{"version":1,"root":{"type":"text","content":"Same"';
    const finalSame = '{"version":1,"fallbackText":"same","root":{"type":"text","content":"Same"}}';
    const snapA = `\`\`\`suco-ui\n${partial0}`;
    const snapB = `\`\`\`suco-ui\n${finalSame}\n\`\`\`\n\n\`\`\`suco-ui\n${finalSame}`;

    const old0 = tracker2.claim(snapA, "suco-ui", partial0);
    assert.equal(old0.index, 0);

    const new0 = tracker2.claim(snapB, "suco-ui", finalSame);
    const new1 = tracker2.claim(snapB, "suco-ui", finalSame);
    assert.equal(new0.index, 0, "growing/closing fence 0 replacement must reclaim slot 0 before fence 1");
    assert.equal(new1.index, 1, "newly opened identical-body fence 1 must receive slot 1");

    // Delayed release of evicted old0 MUST be an idempotent no-op leaving new0 owning slot 0.
    old0.release();
    const extraDup = tracker2.claim(snapB, "suco-ui", finalSame);
    assert.equal(extraDup.index, -1, "slot 0 must stay owned by new0 after old0 releases");
    new0.release();
    new1.release();
  });

  test("Stage 5c-2 (M2-R2): revocable StreamingFenceClaim synchronously revokes entity-escaped slot 3 takeover and preserves exact 4-block invariant", () => {
    const tracker = createStreamingFenceIndexTracker();
    const bodyA = '{"version":1,"fallbackText":"A","root":{"type":"text","content":"A"}}';
    const bodyB = '{"version":1,"fallbackText":"B","root":{"type":"text","content":"B"}}';
    const bodyC = '{"version":1,"fallbackText":"C","root":{"type":"text","content":"C"}}';
    const bodyD = '{"version":1,"fallbackText":"D","root":{"type":"text","content":"D"}}';

    // Frame 1: 3 closed fences + entity-escaped `suco&#45;ui` D + real unclosed `suco-ui` D.
    const frame1 = [
      `\`\`\`suco-ui\n${bodyA}\n\`\`\``,
      `\`\`\`suco-ui\n${bodyB}\n\`\`\``,
      `\`\`\`suco-ui\n${bodyC}\n\`\`\``,
      `\`\`\`suco&#45;ui\n${bodyD}\n\`\`\``,
      `\`\`\`suco-ui\n${bodyD}`,
    ].join("\n\n");

    const c0 = tracker.claim(frame1, "suco-ui", bodyA);
    const c1 = tracker.claim(frame1, "suco-ui", bodyB);
    const c2 = tracker.claim(frame1, "suco-ui", bodyC);
    const c3Spoof = tracker.claim(frame1, "suco-ui", bodyD);
    const c4Pending = tracker.claim(frame1, "suco-ui", bodyD);

    assert.deepEqual([c0.index, c1.index, c2.index, c3Spoof.index, c4Pending.index], [0, 1, 2, 3, -1]);
    assert.equal(c3Spoof.isActive(), true);
    assert.equal(c4Pending.isActive(), false);

    let spoofRevokedEvents = 0;
    const unsubSpoof = c3Spoof.subscribeRevoke(() => {
      spoofRevokedEvents += 1;
      assert.equal(c3Spoof.isActive(), false, "isActive() must already be false when revoke listener runs");
    });

    // Frame 2: real unclosed `suco-ui` D appends trailing space and closes; entity-escaped block stays unchanged.
    const bodyDFinal = `${bodyD} `;
    const frame2 = [
      `\`\`\`suco-ui\n${bodyA}\n\`\`\``,
      `\`\`\`suco-ui\n${bodyB}\n\`\`\``,
      `\`\`\`suco-ui\n${bodyC}\n\`\`\``,
      `\`\`\`suco&#45;ui\n${bodyD}\n\`\`\``,
      `\`\`\`suco-ui\n${bodyDFinal}\n\`\`\``,
    ].join("\n\n");

    const c3Real = tracker.claim(frame2, "suco-ui", bodyDFinal);
    assert.equal(c3Real.index, 3);
    assert.equal(c3Real.isActive(), true);
    assert.equal(c3Spoof.isActive(), false, "entity-escaped claim on slot 3 must be synchronously revoked");
    assert.equal(spoofRevokedEvents, 1);

    const activeEligible = [c0, c1, c2, c3Spoof, c4Pending, c3Real].filter(
      (c) => c.isActive() && isCandidateFenceWithinSharedBudget(frame2, "suco-ui", c.index, true),
    );
    assert.equal(activeEligible.length, 4, "active eligible native blocks must stay strictly capped at 4");

    // Delayed release & unsubscribe on revoked claim are strictly idempotent and must not disturb c3Real.
    unsubSpoof();
    unsubSpoof();
    c3Spoof.release();
    c3Spoof.release();
    assert.equal(c3Real.isActive(), true);
    assert.equal(tracker.claim(frame2, "suco-ui", bodyDFinal).index, -1);

    // Subscribing after revocation returns a no-op unsubscribe without firing again.
    let lateCalls = 0;
    const lateUnsub = c3Spoof.subscribeRevoke(() => {
      lateCalls += 1;
    });
    lateUnsub();
    assert.equal(lateCalls, 0);

    // tracker.clear() synchronously revokes remaining active claims and is idempotent on repeat calls.
    let realRevokes = 0;
    c3Real.subscribeRevoke(() => {
      realRevokes += 1;
    });
    tracker.clear();
    tracker.clear();
    assert.equal(c0.isActive(), false);
    assert.equal(c3Real.isActive(), false);
    assert.equal(realRevokes, 1);
  });

  test("Stage 5c-2 (M2-R2): unclosed fence matching aligns with NSH single-trailing-newline strip for 0/1/2/3 trailing newlines", () => {
    const body = '{"version":1,"root":{"type":"card","title":"Live","children":[{"type":"text","content":"OK"}]';
    const tracker = createStreamingFenceIndexTracker();
    const claims: ReturnType<typeof tracker.claim>[] = [];

    for (const trailingNewlines of [0, 1, 2, 3]) {
      const sourceText = `\`\`\`suco-ui\n${body}${"\n".repeat(trailingNewlines)}`;
      // Matches NSH `incremental.rs:1304-1315`, which strips at most one trailing `\n` from streaming fence text.
      const nshCode = trailingNewlines > 0 ? `${body}${"\n".repeat(trailingNewlines - 1)}` : body;

      assert.equal(
        isTrailingUnclosedFence(sourceText, "suco-ui", nshCode, 0),
        true,
        `expected isTrailingUnclosedFence=true with ${trailingNewlines} trailing newlines`,
      );
      assert.equal(
        isTrailingUnclosedFence(sourceText, "suco-ui", nshCode),
        true,
        `expected indexless isTrailingUnclosedFence=true with ${trailingNewlines} trailing newlines`,
      );

      // Fresh tracker check for every trailing newline count.
      const isolated = createStreamingFenceIndexTracker();
      const single = isolated.claim(sourceText, "suco-ui", nshCode);
      assert.equal(single.index, 0, `expected index 0 for ${trailingNewlines} trailing newlines`);
      assert.equal(single.isActive(), true);
      single.release();

      // Continuous streaming check on one shared tracker (0 -> 1 keeps unchanged code; 2 & 3 advance code and revoke prior).
      if (trailingNewlines !== 1) {
        const nextClaim = tracker.claim(sourceText, "suco-ui", nshCode);
        assert.equal(nextClaim.index, 0, `progressive stream failed at ${trailingNewlines} trailing newlines`);
        assert.equal(nextClaim.isActive(), true);
        claims.push(nextClaim);
      }
    }

    assert.equal(claims.filter((c) => c.isActive()).length, 1);
    assert.equal(claims[claims.length - 1]!.isActive(), true);
    for (const c of claims) c.release();

    // Partial closing backticks after a trailing blank line also stay matched and unclosed.
    const withBlankAndPartialTick = `\`\`\`suco-ui\n${body}\n\n\``;
    const partialTracker = createStreamingFenceIndexTracker();
    const partialClaim = partialTracker.claim(withBlankAndPartialTick, "suco-ui", `${body}\n`);
    assert.equal(partialClaim.index, 0);
    assert.equal(isTrailingUnclosedFence(withBlankAndPartialTick, "suco-ui", `${body}\n`, 0), true);
    partialClaim.release();
  });

  test("Stage 4/5: rowSearchableText projects legacy read-only summaries and static root flowcharts without evaluating legacy expressions", () => {
    const fenceJson = JSON.stringify({
      version: 1,
      fallbackText: "Amdahl ReadOnly Summary",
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

    const row = assistantRow("a-readonly", text, blocks);
    const searchable = rowSearchableText(row);
    assert.ok(searchable.includes("Amdahl ReadOnly Summary"));
    assert.equal(searchable.includes("2.50x"), false);
    assert.ok(searchable.includes("VendorSkip"));
    assert.ok(searchable.includes("ProductFallback"));
    assert.equal(searchable.includes("Product=42"), false);
  });

  test("matchesFenceOccurrence suppresses stale truncated streaming snapshots on fence close while keeping in-place & broken-JSON closes active", () => {
    const partialCode = '{"version":1,"root":{"type":"text","content":"He';
    const finalCode = '{"version":1,"root":{"type":"text","content":"Hello"}}';
    const brokenCode = '{"version":1,"root":{"type":"text","content":"broken';

    const closedSource = `\`\`\`suco-ui\n${finalCode}\n\`\`\``;
    const closedWithTrailingProse = `${closedSource}\n\nDone!`;
    const brokenClosedSource = `\`\`\`suco-ui\n${brokenCode}\n\`\`\``;

    // Stale streaming snapshot whose body was superseded when closing backticks + tail JSON arrived -> false (suppressed).
    assert.equal(matchesFenceOccurrence(closedSource, "suco-ui", partialCode, 0), false);
    assert.equal(matchesFenceOccurrence(closedWithTrailingProse, "suco-ui", partialCode, 0), false);

    // Seamless in-place close where body did not change -> true (transitions without unmount).
    assert.equal(matchesFenceOccurrence(closedSource, "suco-ui", finalCode, 0), true);
    assert.equal(matchesFenceOccurrence(closedWithTrailingProse, "suco-ui", finalCode, 0), true);

    // Genuinely broken closed JSON still matches fence 0 -> true (degrades to fallback card normally).
    assert.equal(matchesFenceOccurrence(brokenClosedSource, "suco-ui", brokenCode, 0), true);

    // Out-of-bounds / negative indices and missing source -> false.
    assert.equal(matchesFenceOccurrence(closedSource, "suco-ui", finalCode, 1), false);
    assert.equal(matchesFenceOccurrence(closedSource, "suco-ui", finalCode, -1), false);
    assert.equal(matchesFenceOccurrence(undefined, "suco-ui", finalCode, 0), false);
  });

  test("OpenUI ⌘F search uses Host transient openUiSearch matching rawHash and hides raw DSL during streaming", () => {
    const body = '$rain = false\nroot = Card([Title("市集排班"), Text($rain ? "HIDDEN_RAIN" : "晴天外摆")])';
    const text = `排班摘要：\n\`\`\`openui\n${body}\n\`\`\``;
    const rawHash = fingerprintOpenUiFenceBody(body);
    const openUiSearch: OpenUiSearchEntry[] = [{ index: 0, rawHash, text: "市集排班 晴天外摆" }];

    const finalizedRow = assistantRow("a-openui", text);
    if (finalizedRow.kind === "item" && finalizedRow.item.kind === "assistant_message") {
      finalizedRow.item.openUiSearch = openUiSearch;
    }
    const searchable = rowSearchableText(finalizedRow);
    assert.ok(searchable.includes("排班摘要"));
    assert.ok(searchable.includes("市集排班 晴天外摆"));
    assert.equal(searchable.includes("HIDDEN_RAIN"), false);
    assert.equal(searchable.includes("$rain"), false);

    // Mismatched rawHash is ignored cleanly instead of leaking stale text.
    const mismatchedRow = assistantRow("a-openui-stale", text);
    if (mismatchedRow.kind === "item" && mismatchedRow.item.kind === "assistant_message") {
      mismatchedRow.item.openUiSearch = [{ index: 0, rawHash: "f:stale", text: "STALE_TEXT" }];
    }
    assert.equal(rowSearchableText(mismatchedRow).includes("STALE_TEXT"), false);

    // Streaming live openui message hides raw DSL from ⌘F.
    const liveRow: ConversationRow = {
      kind: "live",
      key: "live-openui",
      live: {
        threadId: "t1",
        turnId: "turn-2",
        itemId: "live-openui",
        kind: "assistant_message",
        text: `说明：\n\`\`\`openui\nroot = Title("STREAMING_RAW_DSL")`,
        truncated: false,
      },
    };
    const liveText = rowSearchableText(liveRow);
    assert.ok(liveText.includes("说明"));
    assert.equal(liveText.includes("STREAMING_RAW_DSL"), false);
  });

  test("collapsed live episode rowSearchableText covers header + visible preview entries (including command count and status notes) while excluding hidden steps", () => {
    const collapsedLiveEpisode: ConversationRow = {
      kind: "episode",
      key: "episode:u1",
      episodeId: "u1",
      live: true,
      spinning: true,
      summary: "正在处理",
      liveActivity: {
        mode: "working",
        action: "working",
        sourceId: null,
        display: { kind: "plain", actionKey: "working", text: "正在处理" },
        headline: "正在处理",
        runningCount: 1,
        spinning: true,
        preview: [
          {
            key: "c1",
            kind: "command_group",
            icon: "terminal",
            label: "运行 3 条命令",
            countDisplay: { before: "运行 ", count: 3, countText: "3", after: " 条命令", text: "运行 3 条命令" },
            status: "completed",
            statusLabel: null,
          },
          {
            key: "cFail",
            kind: "tool",
            icon: "diff",
            label: "修改 EpisodeRow.tsx",
            status: "failed",
            statusLabel: "失败",
          },
          {
            key: "live-reasoning:th2",
            kind: "reasoning",
            icon: "inProgress",
            label: "核对滚动窗口动画",
            status: "running",
            statusLabel: null,
            reasoningStepKey: "th2",
          },
        ],
      },
      outcomes: [],
      steps: [
        {
          kind: "tool",
          key: "cOld",
          liveOutput: null,
          item: {
            id: "cOld",
            threadId: "t1",
            turnId: "turn-1",
            ordinal: 1,
            createdAt: 1,
            updatedAt: 2,
            kind: "tool_call",
            tool: { kind: "other", name: "Read", input: { file_path: "src/ScrolledOutSecret.ts" } },
            status: "completed",
            output: "hidden-output",
          },
        },
        {
          kind: "tool",
          key: "cFail",
          liveOutput: null,
          item: {
            id: "cFail",
            threadId: "t1",
            turnId: "turn-1",
            ordinal: 2,
            createdAt: 3,
            updatedAt: 4,
            kind: "tool_call",
            tool: { kind: "file_change", changes: [{ path: "EpisodeRow.tsx", change: "modify" }] },
            status: "failed",
            output: "err",
          },
        },
      ],
      images: [],
      innerKeys: ["cOld", "cFail", "th2"],
    };

    const collapsedText = rowSearchableText(collapsedLiveEpisode, { isEpisodeOpen: () => false });
    assert.ok(collapsedText.includes("正在处理"));
    assert.ok(collapsedText.includes("运行 3 条命令"));
    assert.ok(collapsedText.includes("修改 EpisodeRow.tsx 失败"));
    assert.ok(collapsedText.includes("核对滚动窗口动画"));
    assert.equal(collapsedText.includes("ScrolledOutSecret.ts"), false, "scrolled-out step must stay hidden");
    assert.equal(collapsedText.includes("hidden-output"), false);

    // Expanded episode searches full expanded steps instead of the collapsed preview slice.
    const expandedText = rowSearchableText(collapsedLiveEpisode, { isEpisodeOpen: () => true });
    assert.ok(expandedText.includes("ScrolledOutSecret.ts"));
    assert.equal(expandedText.includes("核对滚动窗口动画"), false);
  });
});
