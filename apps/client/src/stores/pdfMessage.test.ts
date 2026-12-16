import assert from "node:assert/strict";
import { test } from "node:test";
import { pdfMessage } from "./pdfMessage.ts";
import { formatQuote } from "./fileQuote.ts";

test("only bounded messages from the current PDF page can supply text and coordinates for a quote", () => {
  const proof = "x".repeat(43);
  const selected = { type: "selection", proof, page: 3, text: "sample", x: 0, y: 1, width: 200, height: 18 };
  const parse = (extra: object) => pdfMessage(JSON.stringify({ ...selected, ...extra }), proof, 3);
  assert.deepEqual(parse({}), selected);
  for (const bad of [
    { proof: "a".repeat(43) },
    { page: 2 },
    { page: 0 },
    { width: 0 },
    { height: -1 },
    { x: 1e8 },
    { text: " " },
    { text: "x".repeat(8001) },
    { action: "send" },
  ])
    assert.equal(parse(bad), null);
  assert.equal(pdfMessage("bad", proof, 3), null);
  assert.equal(pdfMessage(JSON.stringify({ type: "ready", proof, page: 5, total: 4, zoom: 100 }), proof, null), null);
  assert.equal(
    formatQuote("page.pdf", { page: 3, text: "sample", start: null, end: null }),
    "`page.pdf p.3`\n```\nsample\n```",
  );
});

test("long PDF selections warn for the active page only and never split a surrogate pair", () => {
  const proof = "a".repeat(43);
  const warning = { type: "oversized", proof, page: 1 };
  const parse = (m: object) => pdfMessage(JSON.stringify(m), proof, 1);
  assert.deepEqual(parse(warning), warning);
  assert.equal(parse({ ...warning, page: 2 }), null);
  assert.equal(parse({ ...warning, proof: "b".repeat(43) }), null);
  assert.equal(parse({ ...warning, text: "partial" }), null);
  const select = (text: string) => parse({ ...warning, type: "selection", text, x: 1, y: 1, width: 10, height: 10 });
  assert.ok(select("a".repeat(7998) + "😀"));
  assert.equal(select("a".repeat(7999) + "😀"), null);
  assert.equal(select("a".repeat(7999) + "\ud83d"), null);
});
