import { test } from "node:test";
import assert from "node:assert/strict";
import { markdownCopyText } from "../features/session/mentions.ts";
import { formatQuote, markdownQuote } from "./fileQuote.ts";

test("quote includes location and uses fences longer than selected ticks", () => {
  assert.equal(formatQuote("src/a.ts", { text: "```", start: 7, end: 9 }), "`src/a.ts:7-9`\n````\n```\n````");
  assert.equal(formatQuote("a", { text: "hi", start: 1, end: 1 }), "`a:1`\n```\nhi\n```");
});
test("Markdown selection spanning formatted text and repeated labels", () => {
  assert.deepEqual(
    markdownQuote("# A\n\n**hello** [there](url)\nnext", "hello there\nnext", 3, "A\n\nhello there\nnext"),
    {
      text: "hello there\nnext",
      start: 3,
      end: 4,
    },
  );
  assert.equal(markdownQuote("same\nlong intervening text\nsame", "same", 27).start, 3);
});

test("R1-6 a link inside inline code cannot redirect a selection to a different paragraph", () => {
  const copied = "foo\n\n[x](foo)";
  const quote = markdownQuote("foo\n\n`[x](foo)`", "foo", copied.lastIndexOf("foo"), copied);
  assert.equal(formatQuote("file.md", quote), "`file.md`\n```\nfoo\n```");
  assert.equal(markdownQuote("unique", "unique", 1, "unique").start, null);
});

test("R1-6 source lines use the rendered selection offset; ambiguous selections omit line numbers", () => {
  const heading = { type: "heading" as const, level: 6 as const, content: [{ type: "text" as const, text: "A" }] };
  const copied = markdownCopyText({ blocks: [heading, heading] });
  assert.equal(copied, "A\n\nA");
  assert.deepEqual(markdownQuote("###### A\n\n###### A", "A", 3, copied), { text: "A", start: 3, end: 3 });
  assert.deepEqual(markdownQuote("**A**\n\n[A](long-url)", "A", 3, "A\n\nA"), { text: "A", start: 3, end: 3 });
  assert.equal(markdownQuote("same\nlong intervening text\nsame", "same", 25).start, null);
  assert.equal(formatQuote("file.md", markdownQuote("# A\n\n# A", "A")), "`file.md`\n```\nA\n```");
  assert.deepEqual(markdownQuote("## A", "unknown", 0, "unknown"), { text: "unknown", start: null, end: null });
});
