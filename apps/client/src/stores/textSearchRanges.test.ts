import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { MarkdownDocument } from "./fileLinks.ts";
import {
  computeDrawableTextSpans,
  findDocumentSearchRanges,
  findTextSearchRanges,
  MAX_TEXT_VIEW_SEARCH_MATCHES,
} from "./textSearchRanges.ts";

describe("findTextSearchRanges", () => {
  test("returns empty for blank query or empty text", () => {
    assert.deepEqual(findTextSearchRanges("hello world", ""), []);
    assert.deepEqual(findTextSearchRanges("hello world", "   "), []);
    assert.deepEqual(findTextSearchRanges("", "hello"), []);
    assert.deepEqual(findTextSearchRanges("hello", "hello", 0), []);
  });

  test("finds case-insensitive non-overlapping UTF-16 ranges", () => {
    const text = "Suco runs suco-ui in SUCO.";
    const ranges = findTextSearchRanges(text, "  suco ");
    assert.deepEqual(ranges, [
      { start: 0, end: 4 },
      { start: 10, end: 14 },
      { start: 21, end: 25 },
    ]);
    assert.deepEqual(
      ranges.map((r) => text.slice(r.start, r.end)),
      ["Suco", "suco", "SUCO"],
    );
  });

  test("does not overlap repeated patterns like 'aa' in 'aaaaa'", () => {
    assert.deepEqual(findTextSearchRanges("aaaaa", "aa"), [
      { start: 0, end: 2 },
      { start: 2, end: 4 },
    ]);
  });

  test("preserves exact UTF-16 indices across CJK and emoji surrogate pairs", () => {
    const text = "🚀 性能测试：Suco 内存优化 🚀 Suco";
    const ranges = findTextSearchRanges(text, "suco");
    assert.equal(ranges.length, 2);
    for (const r of ranges) {
      assert.equal(text.slice(r.start, r.end), "Suco");
    }
    const rocketRanges = findTextSearchRanges(text, "🚀");
    assert.equal(rocketRanges.length, 2);
    for (const r of rocketRanges) {
      assert.equal(r.end - r.start, 2);
      assert.equal(text.slice(r.start, r.end), "🚀");
    }
  });

  test("caps matches at MAX_TEXT_VIEW_SEARCH_MATCHES to bound single-character queries", () => {
    const text = "a".repeat(500);
    const ranges = findTextSearchRanges(text, "a");
    assert.equal(ranges.length, MAX_TEXT_VIEW_SEARCH_MATCHES);
    assert.deepEqual(ranges[0], { start: 0, end: 1 });
    assert.deepEqual(ranges.at(-1), {
      start: MAX_TEXT_VIEW_SEARCH_MATCHES - 1,
      end: MAX_TEXT_VIEW_SEARCH_MATCHES,
    });
  });

  test("S4: handles Turkish dotted I and Greek final sigma ('İΟΣ' matched by 'ος') without full-text offset arrays", () => {
    const turkish = "prefix \u0130stanbul Suco end";
    const tRanges = findTextSearchRanges(turkish, "suco");
    assert.equal(tRanges.length, 1);
    assert.equal(turkish.slice(tRanges[0]!.start, tRanges[0]!.end), "Suco");

    // Whole-string "\u0130\u039F\u03A3".toLowerCase() -> "i\u0307\u03BF\u03C2" (final sigma ς),
    // which per-character lowercase would miss ("οσ" != "ος").
    const greekWithTurkish = "\u0130\u039F\u03A3 and \u0130\u039F\u03A3";
    const gRanges = findTextSearchRanges(greekWithTurkish, "\u03BF\u03C2");
    assert.equal(gRanges.length, 2);
    assert.deepEqual(
      gRanges.map((r) => greekWithTurkish.slice(r.start, r.end)),
      ["\u039F\u03A3", "\u039F\u03A3"],
    );
  });
});

describe("M6 + R2-M3: findDocumentSearchRanges (exact NSH plain_text cursor & drawable prose quota)", () => {
  test("R2-M3: Paragraph 'Header' + indented codeBlock '  return x;' + Paragraph 'return x;' hits prose [21, 27) only", () => {
    // Exact NSH `Document::plain_text` output: "Header" (0..6), "\n\n" (6..8), "  return x;" (8..19), "\n\n" (19..21), "return x;" (21..30)
    const plainText = "Header\n\n  return x;\n\nreturn x;";
    const doc: MarkdownDocument = {
      blocks: [
        { type: "paragraph", content: [{ type: "text", text: "Header" }] },
        // Trailing '\n' in codeBlock.code is trimmed by NSH `code.trim_end_matches('\n')`.
        { type: "codeBlock", language: "ts", code: "  return x;\n" },
        { type: "paragraph", content: [{ type: "text", text: "return x;" }] },
      ],
    };

    const ranges = findDocumentSearchRanges(plainText, doc, "return");
    assert.deepEqual(ranges, [{ start: 21, end: 27 }]);
    assert.equal(plainText.slice(21, 27), "return");
  });

  test("skips non-drawable code blocks so 200 code hits never exhaust the 128-match quota before prose", () => {
    const codeBody = Array.from({ length: 200 }, () => "return value;").join("\n");
    const prose = "The function will return the cached result and return quickly.";
    const plainText = `${codeBody}\n\n${prose}`;
    const doc: MarkdownDocument = {
      blocks: [
        { type: "codeBlock", language: "ts", code: codeBody },
        { type: "paragraph", content: [{ type: "text", text: prose }] },
      ],
    };

    const ranges = findDocumentSearchRanges(plainText, doc, "return");
    assert.equal(ranges.length, 2);
    const proseOffset = codeBody.length + 2;
    assert.deepEqual(ranges, [
      { start: proseOffset + prose.indexOf("return"), end: proseOffset + prose.indexOf("return") + 6 },
      { start: proseOffset + prose.lastIndexOf("return"), end: proseOffset + prose.lastIndexOf("return") + 6 },
    ]);
    for (const r of ranges) {
      assert.equal(plainText.slice(r.start, r.end), "return");
    }
  });

  test("R2-M3: matches exact NSH cursor across inline math, code spans, custom blocks, lists, tables, rules, and footnotes", () => {
    const customJson = '{"type":"text","content":"Summary x end"}';
    // Exact NSH `Document::plain_text` concatenation:
    // Block 0 (paragraph): "See " + "x + 1" (math) + " " + "x" (code) + " for x" -> 0..17
    // "\n\n" -> 17..19
    // Block 1 (rule): "" -> 19..19
    // "\n\n" -> 19..21
    // Block 2 (custom): customJson -> 21..21+customJson.length
    // "\n\n"
    // Block 3 (list): "item x\nnext x"
    // "\n\n"
    // Block 4 (table): "col x\tval\nbody x\t1"
    // "\n\n"
    // Footnote (not marked by NSH search::mark): "footnote x"
    const b0 = "See x + 1 x for x";
    const b3 = "item x\nsecond x";
    const b4 = "col x\tval\nbody x\t1";
    const fn = "footnote x";
    const plainText = `${b0}\n\n\n\n${customJson}\n\n${b3}\n\n${b4}\n\n${fn}`;
    const doc: MarkdownDocument = {
      blocks: [
        {
          type: "paragraph",
          content: [
            { type: "text", text: "See " },
            { type: "math", tex: "x + 1" },
            { type: "text", text: " " },
            { type: "code", code: "x" },
            { type: "text", text: " for x" },
          ],
        },
        { type: "rule" },
        { type: "custom", name: "suco-ui", text: customJson },
        {
          type: "list",
          items: [
            { children: [{ type: "paragraph", content: [{ type: "text", text: "item x" }] }] },
            { children: [{ type: "paragraph", content: [{ type: "text", text: "second x" }] }] },
          ],
        },
        {
          type: "table",
          head: [{ content: [{ type: "text", text: "col x" }] }, { content: [{ type: "text", text: "val" }] }],
          rows: [[{ content: [{ type: "text", text: "body x" }] }, { content: [{ type: "text", text: "1" }] }]],
        },
      ],
      footnotes: [{ label: "1", index: 1, children: [{ type: "paragraph", content: [{ type: "text", text: fn }] }] }],
    };

    const spans = computeDrawableTextSpans(plainText, doc);
    assert.ok(spans.length >= 6);
    const ranges = findDocumentSearchRanges(plainText, doc, "x");
    // Expected drawable `x` hits ONLY:
    // 1. b0 trailing " for x" (index 16)
    // 2. b3 "item x"
    // 3. b3 "second x"
    // 4. b4 "col x"
    // 5. b4 "body x"
    // Excluded: math "x + 1", inline code "x", customJson "x", footnote "footnote x".
    assert.equal(ranges.length, 5);
    assert.equal(ranges[0]!.start, 16);
    for (const r of ranges) {
      assert.equal(plainText.slice(r.start, r.end), "x");
      assert.ok(r.start < plainText.length - fn.length, "footnote matches are unmarked by NSH search::mark");
    }
  });

  test("returns empty when matches exist only inside non-drawable code blocks", () => {
    const doc: MarkdownDocument = {
      blocks: [{ type: "codeBlock", language: "ts", code: "const needle = 1;" }],
    };
    assert.deepEqual(findDocumentSearchRanges("const needle = 1;", doc, "needle"), []);
  });
});
