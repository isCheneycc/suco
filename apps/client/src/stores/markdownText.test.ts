import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type DocNode,
  displayMarkdown,
  formattedDoc,
  holes,
  type MarkdownCodec,
  messageText,
  paragraphsFromLines,
  sendableText,
  sourceDoc,
  textHoles,
} from "./composerText.ts";

const text = (t: string, ...marks: string[]): DocNode => ({
  type: "text",
  text: t,
  ...(marks.length ? { marks: marks.map((type) => ({ type })) } : {}),
});
const para = (...content: DocNode[]): DocNode => ({ type: "paragraph", content });
const doc = (...content: DocNode[]): DocNode => ({ type: "doc", content });
const tag = (t: string): DocNode => ({ type: "tag", attrs: { kind: "model", text: t, label: "Luna" } });
const item = (...content: DocNode[]): DocNode => ({ type: "listItem", content });
const LUNA = "@Luna{suco-model:codex/gpt-6-luna}";
const texts = (n: DocNode) => (n.content ?? []).map((k) => k.text).join("");

/** Stands in for NSH's codec: hands back `markdown` (or the text of what it was given), keeps what it was given. */
function fakeCodec(markdown?: string, parsed?: DocNode) {
  const seen: { serialized: DocNode[]; parsed: string[] } = { serialized: [], parsed: [] };
  const codec: MarkdownCodec = {
    serialize: (d) => {
      seen.serialized.push(d);
      if (markdown !== undefined) return markdown;
      const all: string[] = [];
      const walk = (n: DocNode) => (n.text !== undefined ? all.push(n.text) : (n.content ?? []).forEach(walk));
      walk(d);
      return all.join("");
    },
    parse: (md) => {
      seen.parsed.push(md);
      return parsed ?? doc();
    },
  };
  return { codec, seen };
}

test("formatted: paragraphs in a row go to the writer as lines of one, line breaks too; tags as placeholders", () => {
  const { codec, seen } = fakeCodec("x");
  messageText(
    doc(
      para(text("a")),
      para(),
      para(text("b"), { type: "hardBreak" }, text("c")),
      { type: "codeBlock", content: [text("keep\nlines")] },
      { type: "blockquote", content: [para(text("q1")), para(text("q2"))] },
      { type: "bulletList", content: [item(para(text("one")), para(tag(LUNA)))] },
    ),
    codec,
  );
  const sent = seen.serialized[0]!;
  assert.equal(sent.content!.length, 4, "the three paragraphs are one");
  assert.equal(texts(sent.content![0]!), "a\n\nb\nc");
  assert.deepEqual(sent.content![1], { type: "codeBlock", content: [text("keep\nlines")] });
  assert.equal(texts(sent.content![2]!.content![0]!), "q1\nq2");
  const inItem = texts(sent.content![3]!.content![0]!.content![0]!);
  assert.match(inItem, /^one\nsucotag[0-9a-z]*x0x$/);
});

test("formatted: the writer's Markdown with its tags written out, easier to read where Markdown reads the same", () => {
  const written = [
    "ask sucotagKEYx0x about snake\\_case, 中\\_文 and \\_lead `a\\_b` \\*x\\* 1\\. not a list",
    "",
    "```",
    "x\\_y",
    "```",
    "",
    "\\| a \\| b \\|",
    "\\|---\\|---\\|",
    "",
    "",
  ].join("\n");
  const d = doc(para(text("ask "), tag(LUNA)));
  // The placeholder's key is random: put the one this run uses into the writer's answer.
  const codec: MarkdownCodec = {
    serialize: (sent) => {
      const key = /sucotag([0-9a-z]*)x0x/.exec(JSON.stringify(sent))![1]!;
      return written.replace("KEY", key);
    },
    parse: () => doc(),
  };
  assert.equal(
    messageText(d, codec),
    [
      `ask ${LUNA} about snake_case, 中_文 and \\_lead \`a\\_b\` \\*x\\* 1\\. not a list`,
      "",
      "```",
      "x\\_y",
      "```",
      "",
      "| a | b |",
      "|---|---|",
    ].join("\n"),
  );
});

test("formatted: a typed table is set apart from the line after it; a list inside an item stays tight", () => {
  const written = [
    "\\| a \\| b \\|",
    "\\|---\\|---\\|",
    "after",
    "",
    "- one",
    "",
    "  - deep",
    "",
    "- two",
    "",
    "1. side by side",
    "",
    "```",
    "- in code",
    "",
    "  - stays",
    "```",
  ].join("\n");
  assert.equal(
    messageText(doc(para(text("x"))), fakeCodec(written).codec),
    [
      "| a | b |",
      "|---|---|",
      "",
      "after",
      "",
      "- one",
      "  - deep",
      "- two",
      "",
      "1. side by side",
      "",
      "```",
      "- in code",
      "",
      "  - stays",
      "```",
    ].join("\n"),
  );
});

test("source: the lines as typed, nothing escaped", () => {
  const d = doc(para(text("**b** a*b "), tag(LUNA)), para(), para(text("snake_case")));
  assert.equal(messageText(d), `**b** a*b ${LUNA}\n\nsnake_case`);
});

test("switching views keeps the content, tags included", () => {
  const rendered = doc(para(text("hi "), text("there", "bold"), text(" "), tag(LUNA)), para(text("next")));
  // Formatted to source: the writer's Markdown, a paragraph per line, the tag back where it was.
  const toSource = holes(rendered, fakeCodec().codec);
  const source = sourceDoc(toSource);
  assert.deepEqual(source, doc(para(text("hi there "), tag(LUNA)), para(text("next"))));
  // Source to formatted: plain lines become paragraphs for the reader; its placeholders become the tags again.
  const back = holes(source);
  const placeholder = back.text.slice("hi there ".length, back.text.indexOf("\n"));
  const { codec, seen } = fakeCodec(undefined, doc(para(text("hi "), text("there", "bold"), text(` ${placeholder}!`))));
  assert.deepEqual(
    formattedDoc(back, codec),
    doc(para(text("hi "), text("there", "bold"), text(" "), tag(LUNA), text("!"))),
  );
  assert.deepEqual(seen.parsed, [`hi there ${placeholder}\n\nnext`]);
});

test("text brought back has no tags: what looks like a placeholder stays text", () => {
  const { codec } = fakeCodec(undefined, doc(para(text("see sucotagnonex0x"))));
  assert.deepEqual(formattedDoc(textHoles("see sucotagnonex0x"), codec), doc(para(text("see sucotagnonex0x"))));
  assert.deepEqual(sourceDoc(textHoles("a\n\nb")), doc(para(text("a")), { type: "paragraph" }, para(text("b"))));
});

test("source lines: lists, quotes and code keep their lines", () => {
  assert.equal(paragraphsFromLines("- a\n- b\nlazy\n\nplain\nplain2"), "- a\n- b\nlazy\n\nplain\n\nplain2");
  assert.equal(paragraphsFromLines("```\nx\ny\n```\nz"), "```\nx\ny\n```\nz");
});

test("source lines: a blank line between plain lines is an empty paragraph; indented code keeps its lines", () => {
  assert.equal(paragraphsFromLines("甲\n乙\n\n丙\n\n\n丁", "E"), "甲\n\n乙\n\nE\n\n丙\n\nE\n\nE\n\n丁");
  assert.equal(paragraphsFromLines("甲\n\n乙"), "甲\n\n乙");
  assert.equal(paragraphsFromLines("text\n\n    code1\n    code2\nafter", "E"), "text\n\n    code1\n    code2\nafter");
  assert.equal(paragraphsFromLines("- a\n\nplain", "E"), "- a\n\nplain");
  // Read back: the empty-line paragraphs become empty ones.
  const { codec, seen } = fakeCodec(undefined, doc(para(text("甲")), para(text("sucoblankkx")), para(text("乙"))));
  assert.deepEqual(
    formattedDoc({ text: "甲\n\n乙", tags: [], key: "k" }, codec),
    doc(para(text("甲")), { type: "paragraph" }, para(text("乙"))),
  );
  assert.deepEqual(seen.parsed, ["甲\n\nsucoblankkx\n\n乙"]);
  // Code indented four spaces is as written, nothing escaped in it.
  assert.equal(paragraphsFromLines('    const s = "![x](y)";'), '    const s = "![x](y)";');
  assert.equal(paragraphsFromLines("text\n\n    ![x](y)"), "text\n\n    ![x](y)");
  // Indented right after a paragraph or in a list it goes on that text (not code): what the composer cannot hold is
  // still kept as text.
  assert.equal(paragraphsFromLines("请检查下图\n    ![部署图](deploy.png)"), "请检查下图\n    !\\[部署图](deploy.png)");
  assert.equal(paragraphsFromLines("- item\n\n    ![x](y)"), "- item\n\n    !\\[x](y)");
});

test("placeholders never take text the user wrote: a key the text does not hold", () => {
  const typed = "甲\n\nsucoblanknonex\n\nsucotagnonex0x";
  const { key } = textHoles(typed);
  assert.ok(!typed.includes(`sucoblank${key}x`) && !typed.includes(`sucotag${key}x`));
  const { codec } = fakeCodec(undefined, doc(para(text("甲")), para(text("sucoblanknonex"))));
  assert.deepEqual(formattedDoc(textHoles(typed), codec), doc(para(text("甲")), para(text("sucoblanknonex"))));
});

test("formatted: a row comes back as typed, its cell's escaped pipe too", () => {
  const written = "\\| a \\\\\\| b \\| \\*\\*c\\*\\* \\|";
  assert.equal(messageText(doc(para(text("x"))), fakeCodec(written).codec), "| a \\| b | **c** |");
});

test("what a message sends: no blank lines before it or space after it, its indentation kept", () => {
  assert.equal(sendableText("\n  \n    code\n    more  \n\n"), "    code\n    more");
  assert.equal(sendableText("  \n "), "");
});

test("source lines the formatting composer cannot hold stay text: tables, images, footnotes (not in code)", () => {
  // A row is text whole: its punctuation escaped, a `\|` inside a cell kept apart from the column's `|`.
  assert.equal(paragraphsFromLines("| a | b |\n|---|"), "\\| a \\| b \\|\n\n\\|\\-\\-\\-\\|");
  assert.equal(paragraphsFromLines("| a \\| b | c |"), "\\| a \\\\\\| b \\| c \\|");
  assert.equal(paragraphsFromLines("see ![x](y.png) and `![k](z)` [^1]"), "see !\\[x](y.png) and `![k](z)` \\[^1]");
  assert.equal(paragraphsFromLines("```\n| a |\n```"), "```\n| a |\n```");
  // A fence closes on its own character, at least as long: three backticks inside four are code.
  assert.equal(paragraphsFromLines("````\n```\n````\n| a |"), "````\n```\n````\n\\| a \\|");
});

test("shown Markdown keeps a single line break; blocks and code are left alone", () => {
  assert.equal(displayMarkdown("line one\nline two\n- item\n- item2"), "line one  \nline two\n- item\n- item2");
  assert.equal(displayMarkdown("```\na\nb\n```"), "```\na\nb\n```");
  assert.equal(displayMarkdown("| a | b |\n|---|---|"), "| a | b |\n|---|---|");
  assert.equal(displayMarkdown("> q1\n> q2\nlazy\n\nplain\n> new quote"), "> q1  \n> q2  \nlazy\n\nplain\n> new quote");
  assert.equal(displayMarkdown("````\n```\na\nb\n````\nc\nd"), "````\n```\na\nb\n````\nc  \nd");
  assert.equal(displayMarkdown("> ```\n> x\n> y\n> ```"), "> ```\n> x\n> y\n> ```");
  // A fence closes only in as many quotes as it opened in: a quoted fence line inside code is code.
  assert.equal(displayMarkdown("```\n> ```\nalpha\nbeta\n```\nc\nd"), "```\n> ```\nalpha\nbeta\n```\nc  \nd");
});
