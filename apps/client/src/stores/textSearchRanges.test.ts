import assert from "node:assert/strict";
import { test } from "node:test";
import type { MarkdownDocument } from "./fileLinks.ts";
import { findDocumentSearchRanges, MAX_TEXT_VIEW_SEARCH_MATCHES } from "./textSearchRanges.ts";

const para = (text: string): MarkdownDocument => ({
  blocks: [{ type: "paragraph", content: [{ type: "text", text }] }],
});

const matchTexts = (text: string, query: string) =>
  findDocumentSearchRanges(text, para(text), query).map((r) => text.slice(r.start, r.end));

test("findDocumentSearchRanges maps Turkish İ expansion, Greek final sigma, and emoji + CJK UTF-16 offsets", () => {
  assert.deepEqual(matchTexts("prefix \u0130stanbul Suco end", "suco"), ["Suco"]);
  assert.deepEqual(matchTexts("\u0130\u039F\u03A3 and \u0130\u039F\u03A3", "\u03BF\u03C2"), [
    "\u039F\u03A3",
    "\u039F\u03A3",
  ]);

  const mixed = "🚀 性能测试：Suco 🚀 Suco";
  assert.deepEqual(matchTexts(mixed, "suco"), ["Suco", "Suco"]);
  const rockets = findDocumentSearchRanges(mixed, para(mixed), "🚀");
  assert.deepEqual(
    rockets.map((r) => [r.end - r.start, mixed.slice(r.start, r.end)]),
    [
      [2, "🚀"],
      [2, "🚀"],
    ],
  );
});

test("findDocumentSearchRanges caps matches at MAX_TEXT_VIEW_SEARCH_MATCHES and excludes non-searchable code blocks", () => {
  const repeated = "a".repeat(MAX_TEXT_VIEW_SEARCH_MATCHES + 50);
  assert.equal(findDocumentSearchRanges(repeated, para(repeated), "a").length, MAX_TEXT_VIEW_SEARCH_MATCHES);

  const codeOnly: MarkdownDocument = {
    blocks: [{ type: "codeBlock", language: "ts", code: "const needle = 1;" }],
  };
  assert.deepEqual(findDocumentSearchRanges("const needle = 1;", codeOnly, "needle"), []);
});
