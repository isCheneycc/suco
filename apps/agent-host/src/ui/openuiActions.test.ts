import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { UI_BLOCK_MAX_RAW_BYTES } from "@suco/shared";
import { validateOpenUiFenceSubmitAction, type OpenUiFenceSubmitValidationResult } from "./openuiActions.ts";

const SAMPLE_OPENUI_BODY = 'root = Col([Text("值班表"), SubmitButton("确认", "go", "确认")])';
const SAMPLE_LEGACY_FENCE =
  '~~~suco-ui\n{"version":1,"fallbackText":"旧摘要","root":{"type":"text","content":"旧正文"}}\n~~~';
const SAMPLE_OPENUI_FENCE = `~~~openui\n${SAMPLE_OPENUI_BODY}\n~~~`;
const SAMPLE_MERMAID_FENCE = "~~~mermaid\nflowchart LR\nA[登记] --> B[提交]\n~~~";

const BASELINE_ACTION_SAMPLES: ReadonlyArray<{
  readonly name: string;
  readonly text: string;
  readonly expected: readonly [OpenUiFenceSubmitValidationResult, OpenUiFenceSubmitValidationResult];
}> = [
  {
    name: "plain",
    text: `${SAMPLE_OPENUI_FENCE}\n\n${SAMPLE_OPENUI_FENCE}`,
    expected: [{ ok: true }, { ok: true }],
  },
  {
    name: "mixed",
    text: `${SAMPLE_OPENUI_FENCE}\n\n${SAMPLE_MERMAID_FENCE}\n\n${SAMPLE_OPENUI_FENCE}`,
    expected: [{ ok: true }, { ok: true }],
  },
  {
    name: "overflow",
    text: [
      SAMPLE_LEGACY_FENCE,
      SAMPLE_LEGACY_FENCE,
      SAMPLE_LEGACY_FENCE,
      SAMPLE_LEGACY_FENCE,
      SAMPLE_OPENUI_FENCE,
    ].join("\n\n"),
    expected: [
      { ok: false, reason: "openui_fence_over_budget" },
      { ok: false, reason: "openui_fence_not_found" },
    ],
  },
  {
    name: "unknown",
    text: [
      SAMPLE_LEGACY_FENCE,
      SAMPLE_LEGACY_FENCE,
      "~~~openui v2\nroot = Text(1)\n~~~",
      SAMPLE_LEGACY_FENCE,
      SAMPLE_OPENUI_FENCE,
    ].join("\n\n"),
    expected: [
      { ok: false, reason: "openui_fence_unsupported_version" },
      { ok: false, reason: "openui_fence_over_budget" },
    ],
  },
  {
    name: "open",
    text: `~~~openui\n${SAMPLE_OPENUI_BODY}`,
    expected: [
      { ok: false, reason: "openui_fence_unclosed" },
      { ok: false, reason: "openui_fence_not_found" },
    ],
  },
  {
    name: "legacy",
    text: SAMPLE_LEGACY_FENCE,
    expected: [
      { ok: false, reason: "openui_fence_not_found" },
      { ok: false, reason: "openui_fence_not_found" },
    ],
  },
  {
    name: "footnote",
    text: `内容[^1]\n\n[^1]: 说明\n\n    ~~~openui\n    ${SAMPLE_OPENUI_BODY}\n    ~~~`,
    expected: [
      { ok: false, reason: "openui_fence_not_found" },
      { ok: false, reason: "openui_fence_not_found" },
    ],
  },
];

describe("Narrow OpenUI Host action declaration verifier (openuiActions)", () => {
  test("matches all 7 mixed-budget baseline samples for blockIndex 0 and 1", () => {
    for (const sample of BASELINE_ACTION_SAMPLES) {
      assert.deepEqual(
        validateOpenUiFenceSubmitAction(sample.text, 0, "go"),
        sample.expected[0],
        `${sample.name} block 0 mismatch`,
      );
      assert.deepEqual(
        validateOpenUiFenceSubmitAction(sample.text, 1, "go"),
        sample.expected[1],
        `${sample.name} block 1 mismatch`,
      );
    }
  });

  test("rejects unsafe actionIds, invalid blockIndex, undeclared/ambiguous actions, and oversized/malformed sources", () => {
    assert.deepEqual(validateOpenUiFenceSubmitAction(SAMPLE_OPENUI_FENCE, 0, ""), {
      ok: false,
      reason: "invalid_action_id",
    });
    assert.deepEqual(validateOpenUiFenceSubmitAction(SAMPLE_OPENUI_FENCE, 0, "bad id!"), {
      ok: false,
      reason: "invalid_action_id",
    });
    assert.deepEqual(validateOpenUiFenceSubmitAction(SAMPLE_OPENUI_FENCE, -1, "go"), {
      ok: false,
      reason: "openui_fence_not_found",
    });
    assert.deepEqual(validateOpenUiFenceSubmitAction(SAMPLE_OPENUI_FENCE, 0.5, "go"), {
      ok: false,
      reason: "openui_fence_not_found",
    });
    assert.deepEqual(validateOpenUiFenceSubmitAction(SAMPLE_OPENUI_FENCE, Number.NaN, "go"), {
      ok: false,
      reason: "openui_fence_not_found",
    });
    assert.deepEqual(validateOpenUiFenceSubmitAction(SAMPLE_OPENUI_FENCE, 0, "not_declared"), {
      ok: false,
      reason: "openui_action_not_declared",
    });

    // Dynamic + static SubmitButton collision rejects the whole block cleanly without leaking AST details.
    const ambiguous = [
      "```openui",
      '$dyn = "go"',
      'root = Col([SubmitButton("A", "go", "A"), SubmitButton("B", $dyn, "B")])',
      "```",
    ].join("\n");
    assert.deepEqual(validateOpenUiFenceSubmitAction(ambiguous, 0, "go"), {
      ok: false,
      reason: "openui_action_not_declared",
    });

    // Oversized OpenUI fence body (> 64 KiB) is rejected before AST parsing.
    const oversized = `\`\`\`openui\nroot = Col([Text("${"x".repeat(UI_BLOCK_MAX_RAW_BYTES + 32)}"), SubmitButton("Go", "go", "Go")])\n\`\`\``;
    assert.deepEqual(validateOpenUiFenceSubmitAction(oversized, 0, "go"), {
      ok: false,
      reason: "source_too_large",
    });

    // Duplicate statement overwrite inside a closed fence fails strict validation.
    const dupStmt = [
      "```openui",
      "root = Col([btn])",
      'btn = SubmitButton("A", "go", "A")',
      'btn = SubmitButton("B", "go2", "B")',
      "```",
    ].join("\n");
    assert.deepEqual(validateOpenUiFenceSubmitAction(dupStmt, 0, "go"), {
      ok: false,
      reason: "duplicate_statement:btn",
    });
  });
});
