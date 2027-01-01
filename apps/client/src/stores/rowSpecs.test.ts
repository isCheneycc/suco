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
  projectStreamingMarkdown,
  rowContainsKey,
  rowIsEmpty,
  rowOrdinal,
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

function textBody(label: string): string {
  return JSON.stringify({ version: 1, fallbackText: label, root: { type: "text", content: label } });
}

function uiFence(body: string, closed = true, lang = "suco-ui"): string {
  return closed ? `\`\`\`${lang}\n${body}\n\`\`\`` : `\`\`\`${lang}\n${body}`;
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

describe("ROW_SPECS descriptors", () => {
  test("resolves aggregated-row member lookup and switch row visibility", () => {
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
    assert.equal(rowContainsKey(activity, "c2"), true);
    assert.equal(rowContainsKey(activity, "other"), false);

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

  test("M2 + M13: delegates to projectAssistantSearchText across legacy suco-ui fences and structured item.blocks with shared 4-block budget without evaluating legacy expressions", () => {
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

    // Within-budget legacy expression fences and structured blocks project fallbackText without evaluating expressions.
    const exprFence = `\`\`\`suco-ui\n${JSON.stringify({
      version: 1,
      fallbackText: "Amdahl ReadOnly Summary",
      initialState: { p: 0.8, cores: 4 },
      computed: { speedup: "1 / ((1 - p) + p / cores)" },
      root: { type: "metric", label: "Amdahl", value: "{{fixed(speedup, 2)}}x" },
    })}\n\`\`\``;
    const exprBlocks: ContentBlockEnvelope[] = [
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
    const exprSearchable = rowSearchableText(assistantRow("a-readonly", exprFence, exprBlocks));
    assert.ok(exprSearchable.includes("Amdahl ReadOnly Summary"));
    assert.equal(exprSearchable.includes("2.50x"), false);
    assert.ok(exprSearchable.includes("VendorSkip"));
    assert.ok(exprSearchable.includes("ProductFallback"));
    assert.equal(exprSearchable.includes("Product=42"), false);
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
    assert.equal(markdownFenceState(slot, { language: "suco-ui", occurrenceIndex: first.index, code: "" }), "open");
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

  test("streaming tracker prevents duplicate and entity-escaped fences from double-consuming budget slots", () => {
    const dupBody = textBody("dup");
    // Closed fence + 5 entity-escaped duplicates: only slot 0 is claimed; releasing permits clean reclaim.
    const closedSource = [
      uiFence(dupBody),
      ...Array.from({ length: 5 }, () => uiFence(dupBody, true, "suco&#45;ui")),
    ].join("\n\n");
    const tracker = createStreamingFenceIndexTracker();
    const closedClaims = Array.from({ length: 6 }, () => tracker.claim(closedSource, "suco-ui", dupBody));
    assert.deepEqual(
      closedClaims.map((c) => c.index),
      [0, -1, -1, -1, -1, -1],
    );
    assert.equal(
      closedClaims.filter((c) => isCandidateFenceWithinSharedBudget(closedSource, "suco-ui", c.index, true)).length,
      1,
    );
    closedClaims[0]!.release();
    const reclaimed = tracker.claim(closedSource, "suco-ui", dupBody);
    assert.equal(reclaimed.index, 0);
    reclaimed.release();
    for (const c of closedClaims.slice(1)) c.release();

    // Unclosed fence + same-snapshot entity-escaped duplicates cannot double-claim the unclosed slot.
    const unclosedSource = [
      uiFence(dupBody, true, "suco&#45;ui"),
      uiFence(dupBody, true, "suco&#45;ui"),
      uiFence(dupBody, false),
    ].join("\n\n");
    const unclosedTracker = createStreamingFenceIndexTracker();
    const unclosedClaims = Array.from({ length: 3 }, () => unclosedTracker.claim(unclosedSource, "suco-ui", dupBody));
    assert.deepEqual(
      unclosedClaims.map((c) => c.index),
      [0, -1, -1],
    );
    for (const c of unclosedClaims) c.release();

    // 3 closed fences + 1 unclosed fence closing with unchanged body + 5th entity-escaped fence -> stays capped at 4.
    const bodies = ["B0", "B1", "B2", "B3"].map(textBody);
    const frame1 = [uiFence(bodies[0]!), uiFence(bodies[1]!), uiFence(bodies[2]!), uiFence(bodies[3]!, false)].join(
      "\n\n",
    );
    const budgetTracker = createStreamingFenceIndexTracker();
    const active = bodies.map((b) => budgetTracker.claim(frame1, "suco-ui", b));
    assert.deepEqual(
      active.map((c) => c.index),
      [0, 1, 2, 3],
    );
    const frame2 = `${frame1}\n\`\`\`\n\n${uiFence(bodies[3]!, true, "suco&#45;ui")}`;
    const spoof5 = budgetTracker.claim(frame2, "suco-ui", bodies[3]!);
    assert.equal(spoof5.index, -1);
    assert.equal(
      [...active, spoof5].filter((c) => isCandidateFenceWithinSharedBudget(frame2, "suco-ui", c.index, true)).length,
      4,
    );
    for (const c of [...active, spoof5]) c.release();
  });

  test("streaming tracker preserves slot ownership across growth, closure, and old-to-new consumer handoff", () => {
    const tracker = createStreamingFenceIndexTracker();
    const partial1 = '{"version":1,"root":{"type":"card","title":"Step 1"';
    const partial2 = '{"version":1,"root":{"type":"card","title":"Step 1","children":[{"type":"text","content":"Hi"}]';
    const finalBody =
      '{"version":1,"fallbackText":"ok","root":{"type":"card","title":"Step 1","children":[{"type":"text","content":"Hi"}]}}';

    // Growing unclosed fence and closing backticks hand off slot 0 before prior consumer releases.
    const c1 = tracker.claim(uiFence(partial1, false), "suco-ui", partial1);
    const c2 = tracker.claim(uiFence(partial2, false), "suco-ui", partial2);
    assert.deepEqual([c1.index, c2.index], [0, 0]);
    c1.release();

    const srcFinal = uiFence(finalBody);
    const cFinal = tracker.claim(srcFinal, "suco-ui", finalBody);
    assert.equal(cFinal.index, 0);
    c2.release();

    // Once closed, trailing prose growth must not let a duplicate entity-escaped fence re-claim slot 0.
    const srcWithProse = `${srcFinal}\n\n${uiFence(finalBody, true, "suco&#45;ui")}\nTrailing prose`;
    assert.equal(tracker.claim(srcWithProse, "suco-ui", finalBody).index, -1);
    cFinal.release();

    // Simultaneous grow-close of fence 0 + newly opened fence 1 with identical final body keeps [0, 1] order
    // and delayed release of evicted old0 stays an idempotent no-op.
    const handoffTracker = createStreamingFenceIndexTracker();
    const partial0 = '{"version":1,"root":{"type":"text","content":"Same"';
    const finalSame = textBody("Same");
    const snapB = [uiFence(finalSame), uiFence(finalSame, false)].join("\n\n");
    const old0 = handoffTracker.claim(uiFence(partial0, false), "suco-ui", partial0);
    const new0 = handoffTracker.claim(snapB, "suco-ui", finalSame);
    const new1 = handoffTracker.claim(snapB, "suco-ui", finalSame);
    assert.deepEqual([old0.index, new0.index, new1.index], [0, 0, 1]);
    old0.release();
    assert.equal(handoffTracker.claim(snapB, "suco-ui", finalSame).index, -1);
    new0.release();
    new1.release();

    // Closed slot 0 + growing unclosed slot 1 keeps replacement on slot 1.
    const multiTracker = createStreamingFenceIndexTracker();
    const f0 = textBody("A");
    const f1a = '{"version":1,"root":{"type":"text","content":"B"';
    const f1b = '{"version":1,"root":{"type":"text","content":"BC"';
    const twoA = [uiFence(f0), uiFence(f1a, false)].join("\n\n");
    const twoB = [uiFence(f0), uiFence(f1b, false)].join("\n\n");
    const s0 = multiTracker.claim(twoA, "suco-ui", f0);
    const s1a = multiTracker.claim(twoA, "suco-ui", f1a);
    const s1b = multiTracker.claim(twoB, "suco-ui", f1b);
    assert.deepEqual([s0.index, s1a.index, s1b.index], [0, 1, 1]);
    s1a.release();
    s1b.release();
    s0.release();
  });

  test("preempting an authorized slot synchronously revokes the displaced claim with zero dual-active overlap", () => {
    const tracker = createStreamingFenceIndexTracker();
    const [bodyA, bodyB, bodyC, bodyD] = ["A", "B", "C", "D"].map(textBody) as [string, string, string, string];

    const frame1 = [
      uiFence(bodyA),
      uiFence(bodyB),
      uiFence(bodyC),
      uiFence(bodyD, true, "suco&#45;ui"),
      uiFence(bodyD, false),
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
    let sawDualActiveDuringPreemption = false;
    const unsubSpoof = c3Spoof.subscribeRevoke(() => {
      spoofRevokedEvents += 1;
      if (c3Spoof.isActive()) sawDualActiveDuringPreemption = true;
    });

    // Frame 2: real 5th fence appends trailing space and closes, preempting slot 3 from the entity-escaped spoof.
    const bodyDFinal = `${bodyD} `;
    const frame2 = [
      uiFence(bodyA),
      uiFence(bodyB),
      uiFence(bodyC),
      uiFence(bodyD, true, "suco&#45;ui"),
      uiFence(bodyDFinal),
    ].join("\n\n");

    const c3Real = tracker.claim(frame2, "suco-ui", bodyDFinal);
    assert.equal(c3Real.index, 3);
    assert.equal(c3Real.isActive(), true);
    assert.equal(c3Spoof.isActive(), false);
    assert.equal(spoofRevokedEvents, 1);
    assert.equal(sawDualActiveDuringPreemption, false);

    const activeSlot3 = [c3Spoof, c3Real].filter((c) => c.isActive());
    assert.equal(activeSlot3.length, 1, "slot 3 must never have two simultaneously active claims");
    const activeEligible = [c0, c1, c2, c3Spoof, c4Pending, c3Real].filter(
      (c) => c.isActive() && isCandidateFenceWithinSharedBudget(frame2, "suco-ui", c.index, true),
    );
    assert.equal(activeEligible.length, 4, "active eligible native blocks must stay strictly capped at 4");

    // Delayed release/unsubscribe and late subscribe on the revoked claim stay idempotent without disturbing c3Real.
    unsubSpoof();
    unsubSpoof();
    c3Spoof.release();
    c3Spoof.release();
    assert.equal(c3Real.isActive(), true);
    assert.equal(tracker.claim(frame2, "suco-ui", bodyDFinal).index, -1);

    let lateCalls = 0;
    c3Spoof.subscribeRevoke(() => {
      lateCalls += 1;
    })();
    assert.equal(lateCalls, 0);

    // tracker.clear() synchronously revokes all remaining active claims once.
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
