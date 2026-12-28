import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ContentBlockEnvelope } from "@suco/protocol/client";
import {
  countAssistantNativeUiFences,
  isCandidateFenceWithinSharedBudget,
  planAssistantStructuredBlocks,
  resolveContentBlockFallbackDisplayText,
} from "./contentBlocks.ts";

describe("client structured content block planning and fallback helpers", () => {
  test("counts suco-ui + openui body candidate fences while ignoring Mermaid, regular code, and indented footnotes", () => {
    const md = [
      '~~~suco-ui\n{"version":1,"fallbackText":"Legacy","root":{"type":"text","content":"Legacy"}}\n~~~',
      "~~~mermaid\nflowchart LR\nA[Start] --> B[End]\n~~~",
      '~~~openui v2\nroot = Text("Future")\n~~~',
      "```ts\nconst x = 1;\n```",
      '~~~openui\nroot = Title("Active")\n~~~',
      "内容[^1]",
      "",
      "[^1]: 说明",
      "",
      "    ~~~openui",
      '    root = Title("Footnote")',
      "    ~~~",
    ].join("\n\n");

    // 1 suco-ui + 1 openui v2 (still occupies shared slot) + 1 openui = 3; Mermaid, ts, and footnote excluded.
    assert.equal(countAssistantNativeUiFences(md), 3);
  });

  test("preserves original block indices and separates unknown types/versions from the 4-block legacy quota", () => {
    const blocks: ContentBlockEnvelope[] = [
      { type: "future.block", version: 5, payload: {}, fallbackText: "未知结构摘要" },
      { type: "suco.ui", version: 2, payload: {}, fallbackText: "未知版本摘要" },
      { type: "suco.ui", version: 1, payload: {}, fallbackText: "旧块 A" },
      { type: "suco.ui", version: 1, payload: {}, fallbackText: "旧块 B" },
    ];
    const bodyWithThreeCandidates = [
      '```suco-ui\n{"version":1,"fallbackText":"0","root":{"type":"text","content":"0"}}\n```',
      '```openui\nroot = Title("1")\n```',
      '```openui v2\nroot = Title("2")\n```',
    ].join("\n\n");

    const planned = planAssistantStructuredBlocks(blocks, bodyWithThreeCandidates);
    assert.deepEqual(
      planned.map((entry) => ({ kind: entry.kind, blockIndex: entry.blockIndex })),
      [
        { kind: "unsupported_type", blockIndex: 0 },
        { kind: "unsupported_version", blockIndex: 1 },
        { kind: "legacy_ui_v1", blockIndex: 2 },
        { kind: "legacy_ui_v1_over_budget", blockIndex: 3 },
      ],
    );
  });

  test("suppresses raw JSON fallback snippets while preserving explicit human fallback summaries", () => {
    const raw = '{"version":1,"root":{"type":"unknown"}}';
    assert.equal(resolveContentBlockFallbackDisplayText(raw, raw), "");
    assert.equal(resolveContentBlockFallbackDisplayText("  Human summary  ", raw), "Human summary");
    assert.equal(resolveContentBlockFallbackDisplayText("   ", raw), "");
  });

  test("checks shared 4-block native fence budget independently of OpenUI runtime state", () => {
    const mixed = [
      '```suco-ui\n{"root":{"type":"text","content":"A"}}\n```',
      '```suco-ui\n{"root":{"type":"text","content":"B"}}\n```',
      '```openui v1\nroot = Title("Slot 2")\n```',
      '```openui v2\nroot = Title("Slot 3 Future")\n```',
      '```openui\nroot = Title("Slot 4 Over Budget")\n```',
      '```suco-ui\n{"root":{"type":"text","content":"Slot 5 Over Budget"}}\n```',
    ].join("\n\n");

    assert.equal(isCandidateFenceWithinSharedBudget(mixed, "suco-ui", 0, false), true);
    assert.equal(isCandidateFenceWithinSharedBudget(mixed, "suco-ui", 1, false), true);
    assert.equal(isCandidateFenceWithinSharedBudget(mixed, "suco-ui", 2, false), false);
    assert.equal(isCandidateFenceWithinSharedBudget(mixed, "openui", 0, false), true);
    assert.equal(isCandidateFenceWithinSharedBudget(mixed, "openui", 1, false), true);
    assert.equal(isCandidateFenceWithinSharedBudget(mixed, "openui", 2, false), false);
  });
});
