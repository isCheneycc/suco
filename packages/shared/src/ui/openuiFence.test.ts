import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  countNativeUiCandidateFences,
  fingerprintOpenUiFenceBody,
  isCandidateFenceWithinSharedBudget,
  parseOpenUiFenceVersion,
  planStructuredContentBlocks,
  scanMarkdownFences,
  scanNativeUiCandidateFences,
} from "./fence.ts";
import { projectAssistantSearchText } from "./search.ts";
import { MAX_MARKDOWN_CONTAINER_DEPTH } from "./types.ts";

describe("OpenUI fence versioning, shared native budget, and search projection", () => {
  test("parses OpenUI fence info string versions and holds streaming unterminated opener lines", () => {
    assert.deepEqual(parseOpenUiFenceVersion(""), { kind: "supported", version: 1 });
    assert.deepEqual(parseOpenUiFenceVersion("v1"), { kind: "supported", version: 1 });
    assert.deepEqual(parseOpenUiFenceVersion("  V1  "), { kind: "supported", version: 1 });
    assert.deepEqual(parseOpenUiFenceVersion("v2"), { kind: "unsupported", info: "v2" });
    assert.deepEqual(parseOpenUiFenceVersion("v1 extra"), { kind: "unsupported", info: "v1 extra" });

    // Streaming: unterminated opener line must stay pending so `openui` is never prematurely treated as v1 before ` v2`.
    assert.deepEqual(parseOpenUiFenceVersion("", { streaming: true, openerTerminated: false }), { kind: "pending" });
    assert.deepEqual(parseOpenUiFenceVersion("", { streaming: true, openerTerminated: true }), {
      kind: "supported",
      version: 1,
    });

    const partialOpener = scanMarkdownFences("```openui", { streaming: true });
    assert.equal(partialOpener.length, 1);
    assert.equal(partialOpener[0]?.kind, "fence");
    if (partialOpener[0]?.kind === "fence") {
      assert.equal(partialOpener[0].openerTerminated, false);
      assert.equal(partialOpener[0].info, "");
    }

    const terminatedV2 = scanMarkdownFences("```openui v2\nroot = Col([])\n", { streaming: true });
    assert.equal(terminatedV2[0]?.kind, "fence");
    if (terminatedV2[0]?.kind === "fence") {
      assert.equal(terminatedV2[0].openerTerminated, true);
      assert.equal(terminatedV2[0].info, "v2");
    }
  });

  test("shares 4-block native budget across mixed suco-ui and openui fences while preserving language-specific identity", () => {
    const md = [
      '```suco-ui\n{"version":1,"fallbackText":"Flow 0","root":{"type":"text","content":"Flow 0"}}\n```',
      '```openui v2\nroot = Col([Text("Future v2")])\n```',
      '```openui\nroot = Col([Text("OpenUI 1")])\n```',
      '```suco-ui\n{"version":1,"fallbackText":"Flow 1","root":{"type":"text","content":"Flow 1"}}\n```',
      '```openui\nroot = Col([Text("Over budget OpenUI 2")])\n```',
      '```suco-ui\n{"version":1,"fallbackText":"Over budget Flow 2","root":{"type":"text","content":"Over budget Flow 2"}}\n```',
    ].join("\n\n");

    const candidates = scanNativeUiCandidateFences(md);
    assert.equal(candidates.length, 6);
    assert.deepEqual(
      candidates.map((c) => ({
        kind: c.kind,
        budgetIndex: c.budgetIndex,
        withinBudget: c.withinBudget,
        occurrenceIndex: c.occurrenceIndex,
        version: c.openUiVersion?.kind,
      })),
      [
        { kind: "suco-ui", budgetIndex: 0, withinBudget: true, occurrenceIndex: 0, version: undefined },
        // Unsupported v2 still consumes budget slot 1 so subsequent blocks do not shift eligibility
        { kind: "openui", budgetIndex: 1, withinBudget: true, occurrenceIndex: 0, version: "unsupported" },
        { kind: "openui", budgetIndex: 2, withinBudget: true, occurrenceIndex: 1, version: "supported" },
        { kind: "suco-ui", budgetIndex: 3, withinBudget: true, occurrenceIndex: 1, version: undefined },
        { kind: "openui", budgetIndex: 4, withinBudget: false, occurrenceIndex: 2, version: "supported" },
        { kind: "suco-ui", budgetIndex: 5, withinBudget: false, occurrenceIndex: 2, version: undefined },
      ],
    );

    // Shared eligibility helper matches candidate scan for both fence languages.
    assert.equal(isCandidateFenceWithinSharedBudget(md, "suco-ui", 0, false), true);
    assert.equal(isCandidateFenceWithinSharedBudget(md, "suco-ui", 1, false), true);
    assert.equal(isCandidateFenceWithinSharedBudget(md, "suco-ui", 2, false), false);
    assert.equal(isCandidateFenceWithinSharedBudget(md, "openui", 0, false), true);
    assert.equal(isCandidateFenceWithinSharedBudget(md, "openui", 1, false), true);
    assert.equal(isCandidateFenceWithinSharedBudget(md, "openui", 2, false), false);
    assert.equal(isCandidateFenceWithinSharedBudget(md, "suco-ui", -1, false), false);
    assert.equal(isCandidateFenceWithinSharedBudget(md, "suco-ui", 1.5, false), false);
    assert.equal(isCandidateFenceWithinSharedBudget(md, "suco-ui", Number.NaN, false), false);
    assert.equal(isCandidateFenceWithinSharedBudget(md, "suco-ui", 0, false, 0), false);
    assert.equal(isCandidateFenceWithinSharedBudget(md, "suco-ui", 0, false, -2), false);
    assert.equal(isCandidateFenceWithinSharedBudget(md, "suco-ui", 0, false, Number.NaN), false);
    assert.equal(isCandidateFenceWithinSharedBudget(undefined, "suco-ui", 3, false), true);
    assert.equal(isCandidateFenceWithinSharedBudget(undefined, "suco-ui", 4, false), false);
    assert.equal(isCandidateFenceWithinSharedBudget(undefined, "suco-ui", 1, false, 2), true);
    assert.equal(isCandidateFenceWithinSharedBudget(undefined, "suco-ui", 2, false, 2), false);

    // S1: 512 legacy fences short-circuit occurrenceIndex >= maxNativeBlocks without rescanning the full document per fence.
    const manyLegacy = Array.from(
      { length: 512 },
      (_, i) => `\`\`\`suco-ui\n{"version":1,"fallbackText":"Item ${i}"}\n\`\`\``,
    ).join("\n\n");
    for (let i = 0; i < 512; i++) {
      assert.equal(isCandidateFenceWithinSharedBudget(manyLegacy, "suco-ui", i, false), i < 4);
    }
  });

  test("fingerprintOpenUiFenceBody normalizes line endings and separates versions", () => {
    const lf = fingerprintOpenUiFenceBody('root = Col([\n  Title("Hi")\n])', 1);
    const crlf = fingerprintOpenUiFenceBody('root = Col([\r\n  Title("Hi")\r\n])', 1);
    const v2 = fingerprintOpenUiFenceBody('root = Col([\n  Title("Hi")\n])', 2);
    assert.equal(lf, crlf);
    assert.notEqual(lf, v2);
  });

  test("projectAssistantSearchText invokes projectOpenUi only for supported in-budget OpenUI fences", () => {
    const seen: number[] = [];
    const md = [
      "Intro prose.",
      '```openui v2\nroot = Col([Title("Unsupported")])\n```',
      '```openui\nroot = Col([Title("Visible Shift Plan")])\n```',
      "Outro prose.",
    ].join("\n\n");

    const projected = projectAssistantSearchText(md, undefined, {
      projectOpenUi: (code, occurrenceIndex, rawHash, version) => {
        seen.push(occurrenceIndex);
        assert.equal(version.kind, "supported");
        assert.equal(rawHash, fingerprintOpenUiFenceBody(code, 1));
        return "Visible Shift Plan";
      },
    });
    assert.deepEqual(seen, [1]);
    assert.ok(projected.includes("Intro prose."));
    assert.ok(projected.includes("Visible Shift Plan"));
    assert.ok(projected.includes("Outro prose."));
    assert.ok(!projected.includes("Unsupported"));
  });

  test("R2-M5 / R2-S1 / SF-5: scanMarkdownFences normalizes standalone CR, enforces container depth 32/33, and delegates 4-backtick examples in one pass", () => {
    const sixCrFences = Array.from(
      { length: 6 },
      (_, i) =>
        `\`\`\`suco-ui\r{"version":1,"fallbackText":"Fb-${i + 1}","root":{"type":"flowchart","nodes":[{"id":"a","label":"Block-${i + 1}"}]}}\r\`\`\``,
    ).join("\r");
    const crFences = scanMarkdownFences(sixCrFences).filter((s) => s.kind === "fence");
    assert.equal(crFences.length, 6);
    const projectedCr = projectAssistantSearchText(sixCrFences);
    assert.equal(projectedCr.includes("Block-1"), true);
    assert.equal(projectedCr.includes("Block-4"), true);
    assert.equal(projectedCr.includes("Block-5"), false);
    assert.equal(projectedCr.includes("Fb-5"), true);
    assert.equal(projectedCr.includes("Fb-6"), true);

    const fourBacktickExample = [
      "How to embed a widget:",
      "````markdown",
      "```suco-ui",
      '{"version":1,"fallbackText":"InnerDocSummary","root":{"type":"text","content":"InnerDocBody"}}',
      "```",
      "````",
      "```suco-ui",
      '{"version":1,"fallbackText":"RealWidgetSummary","root":{"type":"text","content":"RealWidgetBody"}}',
      "```",
    ].join("\n");
    const seenNonUi: Array<{ language: string; code: string }> = [];
    const projected4 = projectAssistantSearchText(fourBacktickExample, undefined, {
      formatNonUiCodeFence(code, language) {
        seenNonUi.push({ language, code });
        return `[folded:${language}] ${code.split("\n")[0]}`;
      },
    });
    assert.equal(seenNonUi.length, 1);
    assert.equal(seenNonUi[0]!.language, "markdown");
    assert.equal(projected4.includes("[folded:markdown] ```suco-ui"), true);
    assert.equal(projected4.includes("InnerDocSummary"), false);
    assert.equal(projected4.includes("RealWidgetSummary"), true);
    assert.equal(projected4.includes("RealWidgetBody"), false);

    // SF-5: container nesting cap accepts depth 32 and downgrades depth 33 to plain text.
    const prefix32 = "> ".repeat(MAX_MARKDOWN_CONTAINER_DEPTH);
    const prefix33 = "> ".repeat(MAX_MARKDOWN_CONTAINER_DEPTH + 1);
    const at32 = `${prefix32}\`\`\`openui\n${prefix32}root = Text("ok")\n${prefix32}\`\`\``;
    const at33 = `${prefix33}\`\`\`openui\n${prefix33}root = Text("overflow")\n${prefix33}\`\`\``;
    assert.equal(scanNativeUiCandidateFences(at32).length, 1);
    assert.equal(scanNativeUiCandidateFences(at33).length, 0);
  });

  test("M2: scanMarkdownFences skips fences inside HTML comments, raw HTML blocks, and math blocks while keeping details/inline math", () => {
    const md = [
      "<!--",
      "```openui",
      'root = Title("HIDDEN_COMMENT_UI")',
      "```",
      "-->",
      "",
      "<pre>",
      "```suco-ui",
      '{"version":1,"fallbackText":"RAW_PRE_UI","root":{"type":"text","content":"RAW_PRE_UI"}}',
      "```",
      "</pre>",
      "",
      "$$$",
      "```openui",
      'root = Title("MATH_BLOCK_UI")',
      "```",
      "$$",
      "still in 3-dollar math",
      "$$$",
      "",
      "<details><summary>Expand</summary>",
      "",
      "```openui",
      'root = Title("VISIBLE_DETAILS_UI")',
      "```",
      "",
      "</details>",
      "",
      "Inline math $$a + b$$ before real block:",
      "```openui",
      'root = Title("VISIBLE_PROSE_UI")',
      "```",
    ].join("\n");

    const candidates = scanNativeUiCandidateFences(md);
    assert.equal(candidates.length, 2);
    assert.deepEqual(
      candidates.map((c) => ({
        kind: c.kind,
        occurrenceIndex: c.occurrenceIndex,
        budgetIndex: c.budgetIndex,
        code: c.segment.body.join("\n"),
      })),
      [
        { kind: "openui", occurrenceIndex: 0, budgetIndex: 0, code: 'root = Title("VISIBLE_DETAILS_UI")' },
        { kind: "openui", occurrenceIndex: 1, budgetIndex: 1, code: 'root = Title("VISIBLE_PROSE_UI")' },
      ],
    );

    // Search projection omits hidden HTML comment lines (never indexing commented-out OpenUI source),
    // while Markdown export still receives all raw text segments.
    const rawSegments = scanMarkdownFences(md);
    assert.ok(rawSegments.some((s) => s.kind === "text" && s.hidden === true && s.raw.includes("HIDDEN_COMMENT_UI")));

    const projected = projectAssistantSearchText(md, undefined, {
      projectOpenUi: (code) => code,
    });
    assert.equal(projected.includes("HIDDEN_COMMENT_UI"), false);
    assert.ok(projected.includes("VISIBLE_DETAILS_UI"));
    assert.ok(projected.includes("VISIBLE_PROSE_UI"));
  });

  test("M2: HTML comment inside blockquote exits cleanly when quote ends", () => {
    const md = [
      "> <!-- unclosed comment inside quote",
      "> ```openui",
      '> root = Title("QUOTED_COMMENT")',
      "> ```",
      "",
      "```openui",
      'root = Title("AFTER_QUOTE")',
      "```",
    ].join("\n");

    const candidates = scanNativeUiCandidateFences(md);
    assert.equal(candidates.length, 1);
    assert.equal(candidates[0]!.occurrenceIndex, 0);
    assert.equal(candidates[0]!.segment.body.join("\n"), 'root = Title("AFTER_QUOTE")');
  });

  test("unifies candidate fence counting and structured block planning across Mermaid, footnotes, unknown versions, and mixed budgets", () => {
    const mixedWithMermaid = [
      '~~~openui\nroot = Col([Text("值班表"), SubmitButton("确认", "go", "确认")])\n~~~',
      "~~~mermaid\nflowchart LR\nA[登记] --> B[提交]\n~~~",
      '~~~openui\nroot = Col([Text("值班表"), SubmitButton("确认", "go", "确认")])\n~~~',
    ].join("\n\n");

    // Mermaid never consumes the native UI quota or shifts OpenUI occurrence indices.
    assert.equal(countNativeUiCandidateFences(mixedWithMermaid), 2);
    const mixedCandidates = scanNativeUiCandidateFences(mixedWithMermaid);
    assert.deepEqual(
      mixedCandidates.map((c) => ({
        kind: c.kind,
        budgetIndex: c.budgetIndex,
        occurrenceIndex: c.occurrenceIndex,
        withinBudget: c.withinBudget,
      })),
      [
        { kind: "openui", budgetIndex: 0, occurrenceIndex: 0, withinBudget: true },
        { kind: "openui", budgetIndex: 1, occurrenceIndex: 1, withinBudget: true },
      ],
    );

    // Indented footnote fences are not top-level candidates and do not consume structured block budget.
    const footnoteMd = '内容[^1]\n\n[^1]: 说明\n\n    ~~~openui\n    root = Text("Footnote")\n    ~~~';
    assert.equal(countNativeUiCandidateFences(footnoteMd), 0);

    // Unknown types and unsupported versions preserve original array index without consuming the 4-block legacy quota.
    const blocks = [
      { type: "future.block", version: 5, payload: {}, fallbackText: "未知结构摘要" },
      { type: "suco.ui", version: 2, payload: {}, fallbackText: "v2 摘要" },
      {
        type: "suco.ui",
        version: 1,
        payload: { version: 1, fallbackText: "legacy 0", root: { type: "text", content: "Legacy 0" } },
        fallbackText: "legacy 0",
      },
      {
        type: "suco.ui",
        version: 1,
        payload: { version: 1, fallbackText: "legacy 1", root: { type: "text", content: "Legacy 1" } },
        fallbackText: "legacy 1",
      },
      {
        type: "suco.ui",
        version: 1,
        payload: { version: 1, fallbackText: "legacy 2", root: { type: "text", content: "Legacy 2" } },
        fallbackText: "legacy 2",
      },
    ];
    const planned = planStructuredContentBlocks(blocks, countNativeUiCandidateFences(mixedWithMermaid));
    assert.deepEqual(
      planned.map((p) => ({ kind: p.kind, blockIndex: p.blockIndex })),
      [
        { kind: "unsupported_type", blockIndex: 0 },
        { kind: "unsupported_version", blockIndex: 1 },
        { kind: "legacy_ui_v1", blockIndex: 2 },
        { kind: "legacy_ui_v1", blockIndex: 3 },
        { kind: "legacy_ui_v1_over_budget", blockIndex: 4 },
      ],
    );

    const projected = projectAssistantSearchText(mixedWithMermaid, blocks, {
      projectOpenUi: () => "值班表\n确认",
    });
    assert.ok(projected.includes("值班表\n确认"));
    assert.ok(projected.includes("~~~mermaid"));
    assert.ok(projected.includes("未知结构摘要"));
    assert.ok(projected.includes("v2 摘要"));
    assert.ok(projected.includes("legacy 0"));
    assert.ok(projected.includes("legacy 1"));
    assert.ok(projected.includes("legacy 2"));
    assert.equal(projected.includes("Legacy 0"), false);
    assert.equal(projected.includes("Legacy 1"), false);
    assert.equal(projected.includes("Legacy 2"), false);
  });

  test("streaming search reserves the unfinished fence slot before projecting structured blocks", () => {
    const blocks = [
      {
        type: "suco.ui",
        version: 1,
        fallbackText: "静态图摘要",
        payload: {
          version: 1,
          root: {
            type: "flowchart",
            nodes: [
              { id: "a", label: "节点A" },
              { id: "b", label: "节点B" },
            ],
            edges: [{ from: "a", to: "b" }],
          },
        },
      },
    ];
    const prefix = '~~~openui\nroot = Text("a")\n~~~\n\n'.repeat(3);
    assert.match(projectAssistantSearchText(prefix, blocks, { streaming: true }), /节点A/);
    for (const language of ["openui", "suco-ui"]) {
      const text = prefix + "~~~" + language + "\npartial";
      assert.equal(projectAssistantSearchText(text, blocks, { streaming: true }).trim(), "静态图摘要");
    }
  });
});
