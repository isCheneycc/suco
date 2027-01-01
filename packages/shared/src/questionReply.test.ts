import assert from "node:assert/strict";
import { test } from "node:test";
import { formatQuestionReplyText, parseQuestionReplyText } from "./questionReply.ts";

test("existing history and recovered drafts keep line quotes, including blank and nested lines", () => {
  const answer = "Windows\r\n\n> a quoted paragraph\n\nDetails";
  const history = `> Target?\n>\n> > OS\n\n${answer}`;
  assert.equal(formatQuestionReplyText([{ question: "Target?\r\n\r> OS\n", answer }]), history);
  assert.deepEqual(parseQuestionReplyText(history, 1), [{ question: "Target?\n\n> OS", answer }]);
});

test("multi-question replies preserve paragraphs, inline quotes and trailing line breaks", () => {
  const entries = [
    { question: "Threshold?", answer: "> 10" },
    { question: "Which target?\n\nPick one", answer: "macOS\n> note\n\nrelease profile\n" },
    { question: "Notes?", answer: "First paragraph\n\nSecond paragraph\n\n> trailing note" },
  ];
  assert.deepEqual(parseQuestionReplyText(formatQuestionReplyText(entries), entries.length), entries);
});

test("ambiguous quoted paragraphs, missing answers and malformed headings keep their raw text", () => {
  for (const text of [
    "> Q1\n\nA1\n\n> quote\n\nmore\n\n> Q2\n\nA2",
    "> Q1\n\nA1\n\n> Q2\n\n> quote\n\nmore",
    "> Q1\n\nA1",
    "> Q1\n\n> Q2\n\nA2",
    "> Q1\n\nA1\n\n> Q2\n\n  ",
    "> Q1\nnot quoted\n\nA1\n\n> Q2\n\nA2",
  ])
    assert.equal(parseQuestionReplyText(text, 2), null, text);
});
