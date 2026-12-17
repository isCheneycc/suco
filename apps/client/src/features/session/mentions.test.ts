import assert from "node:assert/strict";
import { test } from "node:test";
import { modelMention, threadReference } from "@suco/protocol";
import {
  commandIn,
  copyContent,
  documentSelectionSegments,
  hydrateSkillNodes,
  legacySkillMentions,
  markdownCopyText,
  messageExtensions,
  messageMarkdown,
  type MessageSegment,
  messageSegments,
  pastedSegments,
  persistedSkillMentions,
  prepareSkillMarkdown,
  selectionSegments,
  SKILL_NODE,
} from "./mentions.ts";
import { type MarkdownDocument, transformDocument } from "./fileLinks.ts";

const NONE = new Set<string>();

test("a picked model shows as its name; the text around it as written", () => {
  const text = `先让 @Claude Opus 5.5${modelMention("claude", "claude-opus-5-5[1m]")} 看看，再交给 @Codex GPT-6-Luna${modelMention("codex", "gpt-6-luna")}`;
  assert.deepEqual(messageSegments(text, [], NONE), [
    { kind: "text", text: "先让 " },
    { kind: "model", provider: "claude", model: "claude-opus-5-5[1m]", label: "Claude Opus 5.5" },
    { kind: "text", text: " 看看，再交给 " },
    { kind: "model", provider: "codex", model: "gpt-6-luna", label: "Codex GPT-6-Luna" },
  ]);
});

test("an @ the user typed earlier is not taken into a model's name", () => {
  const text = `mail a@b.c @Claude Haiku 5.5${modelMention("claude", "haiku")}`;
  assert.deepEqual(
    messageSegments(text, [], NONE).map((s) => (s.kind === "model" ? s.label : s.kind === "text" ? s.text : "")),
    ["mail a@b.c ", "Claude Haiku 5.5"],
  );
});

test("known commands and skills become tags where a command can start; paths and unknown words stay text", () => {
  const commands = new Set(["/review", "$deploy"]);
  assert.deepEqual(messageSegments("/review 这个改动，然后$deploy，别动 /tmp/x 和 /reviewer", [], commands), [
    { kind: "skill", text: "/review" },
    { kind: "text", text: " 这个改动，然后$deploy，别动 /tmp/x 和 /reviewer" },
  ]);
  assert.deepEqual(messageSegments("然后 $deploy。", [], commands), [
    { kind: "text", text: "然后 " },
    { kind: "skill", text: "$deploy" },
    { kind: "text", text: "。" },
  ]);
});

test("a command's name ends where the word does: a path under it stays text, a full stop after it does not count", () => {
  const commands = new Set(["/review", "$deploy"]);
  const paths =
    "打开 /review/notes.md、/review.md、/review-tools/notes.md、/review-工具/notes.md 和 /review.d/notes.md";
  assert.deepEqual(messageSegments(paths, [], commands), [{ kind: "text", text: paths }]);
  assert.deepEqual(messageSegments("运行 $deploy.", [], commands), [
    { kind: "text", text: "运行 " },
    { kind: "skill", text: "$deploy" },
    { kind: "text", text: "." },
  ]);
  assert.deepEqual(messageSegments("跑 /build- 看看", [], new Set(["/build-"])), [
    { kind: "text", text: "跑 " },
    { kind: "skill", text: "/build-" },
    { kind: "text", text: " 看看" },
  ]);
});

test("picked conversations' markers go as in the shown text; others stay", () => {
  const text = `看 @「计划」${threadReference("t1")} 和 ${threadReference("t2")}`;
  assert.deepEqual(messageSegments(text, ["t1"], NONE), [
    { kind: "text", text: `看 @「计划」 和 ${threadReference("t2")}` },
  ]);
});

const MIXED = `先让 @Claude Sonnet 5.5${modelMention("claude", "sonnet")} 说你好，再让 @Codex GPT-6.2-Sol${modelMention("codex", "sol")} 说我在`;
const short = (m: { label: string }) => m.label.replace(/^(Claude|Codex) /, "");
const kinds = (out: MessageSegment[] | null) =>
  out?.map((s) => (s.kind === "model" ? `<${s.provider}/${s.model}>` : s.kind === "text" ? s.text : "")) ?? null;

/** A copy mark naming one Claude model over the first ten characters. */
const mark = (model: string, label: string) =>
  `<span data-suco-copy="${encodeURIComponent(JSON.stringify({ models: [{ from: 0, to: 10, provider: "claude", model, label }] }))}">x</span>`;
/** A Claude model picked with `@`, as the message text holds it. */
const tag = (label: string, id: string) => `@Claude ${label}${modelMention("claude", id)}`;

const NAMES: Record<string, string> = { "claude/sonnet": "Sonnet 5.5", "codex/sol": "GPT-6.2-Sol", "claude/o3": "o3" };
const PROVIDERS: Record<string, string> = { claude: "Claude", codex: "Codex" };
/** As the composer resolves a marked model: from the catalog, written as its name or `@` and its full name. */
const resolve = (m: { provider: string; model: string; shown: string }) => {
  const name = NAMES[`${m.provider}/${m.model}`];
  if (!name) return null;
  const full = `${PROVIDERS[m.provider]} ${name}`;
  return m.shown === name || m.shown === `@${full}` ? full : null;
};

test("Suco's copy of a message pastes its models back; other content, or marks that do not hold, paste as text", () => {
  const segments = messageSegments(MIXED, [], new Set());
  const copy = copyContent(segments, (m) => `@${m.label}`)!;
  assert.equal(copy.text, "先让 @Claude Sonnet 5.5 说你好，再让 @Codex GPT-6.2-Sol 说我在");
  assert.match(copy.html, /white-space: pre-wrap/);
  assert.deepEqual(pastedSegments(copy.text, copy.html, resolve), segments);
  assert.deepEqual(pastedSegments(copy.text, copy.html.replace("data-suco", "x data-suco"), resolve), segments);
  // Another app's copy replaces the HTML; the same words without the mark are text.
  assert.equal(pastedSegments("Sonnet 5.5", "<b>Sonnet 5.5</b>", resolve), null);
  assert.equal(pastedSegments("Sonnet 5.5", "", resolve), null);
  // A mark that does not hold for the clipboard's text, or names a model not known: the text alone.
  assert.equal(
    pastedSegments("先让 @Claude Sonnet 5.6 说你好，再让 @Codex GPT-6.2-Sol 说我在", copy.html, resolve),
    "text",
  );
  assert.equal(pastedSegments(copy.text, copy.html.replace("sonnet", "other"), resolve), "text");
  assert.equal(pastedSegments(copy.text, '<span data-suco-copy="%7Bnot json">', resolve), "text");
  assert.equal(copyContent([{ kind: "text", text: "a  b" }], short), null, "no model: plain text");
});

test("the text pasted is the clipboard's: a forged mark cannot put other words in", () => {
  const forged = `<span data-suco-copy="${encodeURIComponent(
    JSON.stringify({ models: [{ from: 0, to: 10, provider: "claude", model: "sonnet", label: "Claude Sonnet 5.5" }] }),
  )}">x</span>`;
  // It holds only where the clipboard's own text is that model's name.
  assert.deepEqual(kinds(pastedSegments("Sonnet 5.5 来", forged, resolve) as MessageSegment[]), [
    "<claude/sonnet>",
    " 来",
  ]);
  assert.equal(pastedSegments("rm -rf / 来", forged, resolve), "text");
});

test("a mark naming one model over another's name is not trusted, and the catalog names the tag", () => {
  // The text says Sonnet 5.5, the mark names o3: the text alone.
  assert.equal(pastedSegments("Sonnet 5.5", mark("o3", "Claude Sonnet 5.5"), resolve), "text");
  // Another label in the mark: the tag shows the catalog's.
  assert.deepEqual(pastedSegments("Sonnet 5.5", mark("sonnet", "Claude Something Else"), resolve), [
    { kind: "model", provider: "claude", model: "sonnet", label: "Claude Sonnet 5.5" },
  ]);
});

test("a selection in a bubble: models selected whole come back, one selected in part stays text", () => {
  const segments = messageSegments(MIXED, [], new Set());
  // The bubble shows: "先让 " + " Sonnet 5.5" + " 说你好，再让 " + " GPT-6.2-Sol" + " 说我在".
  const shown = "先让  Sonnet 5.5 说你好，再让  GPT-6.2-Sol 说我在";
  assert.deepEqual(kinds(selectionSegments(segments, { text: shown, start: 0 }, short)), [
    "先让 ",
    "<claude/sonnet>",
    " 说你好，再让 ",
    "<codex/sol>",
    " 说我在",
  ]);
  const at = shown.indexOf("GPT-6.2-Sol");
  assert.deepEqual(kinds(selectionSegments(segments, { text: "GPT-6.2-Sol 说", start: at }, short)), [
    "<codex/sol>",
    " 说",
  ]);
  // Logos counted as characters before the selection.
  assert.deepEqual(kinds(selectionSegments(segments, { text: "GPT-6.2-Sol", start: at + 2 }, short)), ["<codex/sol>"]);
  assert.equal(selectionSegments(segments, { text: "6.2-Sol 说", start: at + 4 }, short), null, "part of a name");
  assert.equal(selectionSegments(segments, { text: "GPT-6.2-Sol" }, short), null, "start unknown");
  assert.equal(selectionSegments(segments, { text: "GPT-6.2-Sol", start: 0 }, short), null, "not there");
});

test("when both readings of the logos fit but select different words, the selection is text", () => {
  // Three models, a hand-written "o3", then "o3" picked as a model right after it.
  const sonnet = tag("Sonnet 5.5", "sonnet");
  const segments = messageSegments(`${sonnet}${sonnet}${sonnet} o3${tag("o3", "o3")}`, [], new Set());
  const shown = " Sonnet 5.5 Sonnet 5.5 Sonnet 5.5 o3 o3";
  const written = shown.indexOf("o3");
  // The hand-written "o3" with the three logos counted before it: without them that start is the picked "o3".
  assert.equal(shown.slice(written + 3, written + 5), "o3");
  assert.equal(selectionSegments(segments, { text: "o3", start: written + 3 }, short), null);
  // Logos not counted: the hand-written one alone fits, which is text.
  assert.equal(selectionSegments(segments, { text: "o3", start: written }, short), null);
});

test("the same words written by hand and picked as a model: the selection's place tells which", () => {
  const segments = messageSegments(
    `Sonnet 5.5 很好，让 @Claude Sonnet 5.5${modelMention("claude", "sonnet")} 来`,
    [],
    new Set(),
  );
  const shown = "Sonnet 5.5 很好，让  Sonnet 5.5 来";
  assert.equal(selectionSegments(segments, { text: "Sonnet 5.5", start: 0 }, short), null, "the hand-written one");
  const picked = shown.lastIndexOf("Sonnet 5.5");
  assert.deepEqual(kinds(selectionSegments(segments, { text: "Sonnet 5.5", start: picked }, short)), [
    "<claude/sonnet>",
  ]);
});

test("a sent message's Markdown: picked conversations go, models and commands stay for the bubble's syntax", () => {
  assert.equal(
    messageMarkdown("@「P」[suco-thread:t1] and [suco-thread:t2] @L{suco-model:codex/x}", ["t1"]),
    "@「P」 and [suco-thread:t2] @L{suco-model:codex/x}",
  );
  assert.deepEqual(messageExtensions(new Set()), [
    {
      name: "model",
      pattern: "@([^@\\n{]*?)\\{suco-model(?:-reply|-delegate)?:([a-z0-9][a-z0-9_-]*)/([^}\\s]+)\\}",
    },
  ]);
  const command = messageExtensions(new Set(["/review", "$deploy", "/a.b"]))[1]!;
  assert.equal(command.pattern, "(^|[\\s，。、：；！？（“‘(\\[])((?:/review|\\$deploy|/a\\.b)[\\p{L}\\p{N}_:./-]*)");
});

test("which command a run is: the exact name, or the name and a closing full stop or colon", () => {
  const commands = new Set(["/review", "$deploy"]);
  assert.deepEqual(commandIn("/review", commands), { command: "/review", rest: "" });
  assert.deepEqual(commandIn("$deploy.", commands), { command: "$deploy", rest: "." });
  assert.equal(commandIn("/review-tools", commands), null);
  assert.equal(commandIn("/review/notes.md", commands), null);
});

test("a picked model's lock shows in its piece and survives a copy pasted back", () => {
  const text = `问 @Codex Luna${modelMention("codex", "gpt-6-luna", "reply")} 和 @Codex Sol${modelMention("codex", "sol")}`;
  const segments = messageSegments(text, [], NONE);
  assert.deepEqual(segments[1], {
    kind: "model",
    provider: "codex",
    model: "gpt-6-luna",
    label: "Codex Luna",
    mode: "reply",
  });
  assert.deepEqual(segments[3], { kind: "model", provider: "codex", model: "sol", label: "Codex Sol" });
  const copy = copyContent(segments, (m) => `@${m.label}`)!;
  const back = pastedSegments(copy.text, copy.html, ({ shown }) => shown.slice(1));
  assert.deepEqual(back, segments);
  // A mark with a mode Suco does not know is not trusted.
  const forged = copy.html.replace(encodeURIComponent('"reply"'), encodeURIComponent('"shout"'));
  assert.equal(
    pastedSegments(copy.text, forged, ({ shown }) => shown.slice(1)),
    "text",
  );
});

const modelCustom = (label: string, provider: "claude" | "codex", model: string, mode?: "reply" | "delegate") => ({
  type: "custom" as const,
  name: "model",
  text: `@${label}${modelMention(provider, model, mode)}`,
  attributes: { "1": label, "2": provider, "3": model },
});

test("documentSelectionSegments restores a picked model after a Markdown external link", () => {
  const doc = transformDocument(
    {
      blocks: [
        {
          type: "paragraph",
          content: [
            { type: "link", url: "https://a.dev", content: [{ type: "text", text: "文档" }] },
            { type: "text", text: " " },
            modelCustom("Codex o3", "codex", "o3"),
          ],
        },
      ],
    },
    { files: false },
  );
  const picked = documentSelectionSegments(doc, { text: "文档 o3", start: 0 }, short);
  assert.ok(picked);
  assert.deepEqual(kinds(picked), ["文档 ", "<codex/o3>"]);
  const copied = copyContent(picked, short)!;
  assert.equal(copied.text, "文档 o3");
  const restored = pastedSegments(copied.text, copied.html, ({ shown }) => `Codex ${shown}`);
  assert.deepEqual(restored, [
    { kind: "text", text: "文档 " },
    { kind: "model", provider: "codex", model: "o3", label: "Codex o3" },
  ]);
});

test("documentSelectionSegments distinguishes hand-written and picked o3 after three bare HTTPS links without false ambiguity", () => {
  const doc = transformDocument(
    {
      blocks: [
        {
          type: "paragraph",
          content: [
            { type: "link", url: "https://a.dev", content: [{ type: "text", text: "https://a.dev" }] },
            { type: "text", text: " " },
            { type: "link", url: "https://b.dev", content: [{ type: "text", text: "https://b.dev" }] },
            { type: "text", text: " " },
            { type: "link", url: "https://c.dev", content: [{ type: "text", text: "https://c.dev" }] },
            { type: "text", text: " o3 " },
            modelCustom("Codex o3", "codex", "o3"),
          ],
        },
      ],
    },
    { files: false },
  );
  const shown = "https://a.dev https://b.dev https://c.dev o3 o3";
  const handStart = shown.indexOf("o3");
  const pickedStart = shown.lastIndexOf("o3");
  assert.equal(documentSelectionSegments(doc, { text: "o3", start: handStart }, short), null, "hand-written o3");
  assert.deepEqual(kinds(documentSelectionSegments(doc, { text: "o3", start: pickedStart }, short)), ["<codex/o3>"]);
});

test("documentSelectionSegments handles multi-line hard breaks, lists, commands, and lock modes", () => {
  const doc: MarkdownDocument = transformDocument(
    {
      blocks: [
        {
          type: "paragraph",
          content: [
            { type: "text", text: "第一行：只回复 OK。" },
            { type: "break" },
            { type: "text", text: "第二行：这个标签仅用于测试显示，请勿委派。 " },
            modelCustom("Codex GPT-6-Luna", "codex", "gpt-6-luna", "reply"),
          ],
        },
      ],
    },
    { files: false },
  );
  const full = "第一行：只回复 OK。\n第二行：这个标签仅用于测试显示，请勿委派。 GPT-6-Luna";
  const picked = documentSelectionSegments(doc, { text: full, start: 0 }, short);
  assert.ok(picked);
  assert.deepEqual(picked, [
    { kind: "text", text: "第一行：只回复 OK。\n第二行：这个标签仅用于测试显示，请勿委派。 " },
    { kind: "model", provider: "codex", model: "gpt-6-luna", label: "Codex GPT-6-Luna", mode: "reply" },
  ]);
  const copied = copyContent(picked, short)!;
  assert.equal(copied.text, full);

  // Two paragraphs separated by a block break (`\n\n`) and a command custom node before the model.
  const multiDoc: MarkdownDocument = {
    blocks: [
      { type: "paragraph", content: [{ type: "text", text: "首段" }] },
      {
        type: "list",
        items: [
          {
            children: [
              {
                type: "paragraph",
                content: [
                  { type: "custom", name: "command", text: "/review", attributes: { "1": "", "2": "/review" } },
                  { type: "text", text: " " },
                  modelCustom("Claude Sonnet 5.5", "claude", "sonnet"),
                ],
              },
            ],
          },
        ],
      },
    ],
  };
  const multiShown = "首段\n\n• /review Sonnet 5.5";
  const modelAt = multiShown.indexOf("Sonnet 5.5");
  assert.deepEqual(kinds(documentSelectionSegments(multiDoc, { text: "Sonnet 5.5", start: modelAt }, short)), [
    "<claude/sonnet>",
  ]);
  assert.equal(
    documentSelectionSegments(multiDoc, { text: "Sonnet", start: modelAt }, short),
    null,
    "partial model name stays plain text",
  );
});

test("documentSelectionSegments matches NSH item gap in loose lists (single newline between items, double inside)", () => {
  const doc: MarkdownDocument = {
    blocks: [
      {
        type: "list",
        loose: true,
        items: [
          { children: [{ type: "paragraph", content: [{ type: "text", text: "a" }] }] },
          { children: [{ type: "paragraph", content: [{ type: "text", text: "b" }] }] },
          { children: [{ type: "paragraph", content: [{ type: "text", text: "c" }] }] },
          {
            children: [
              {
                type: "paragraph",
                content: [
                  { type: "text", text: "x " },
                  modelCustom("Codex o3", "codex", "o3", "delegate"),
                  { type: "text", text: " o3" },
                ],
              },
            ],
          },
        ],
      },
    ],
  };
  const shown = "• a\n• b\n• c\n• x o3 o3";
  const pickedStart = shown.indexOf("o3");
  const handStart = shown.lastIndexOf("o3");
  assert.equal(pickedStart, 16);
  assert.equal(handStart, 19);
  assert.deepEqual(documentSelectionSegments(doc, { text: "o3", start: pickedStart }, short), [
    { kind: "model", provider: "codex", model: "o3", label: "Codex o3", mode: "delegate" },
  ]);
  assert.equal(documentSelectionSegments(doc, { text: "o3", start: handStart }, short), null);

  // Two paragraphs inside a single loose list item keep `\n\n`, while the next item still follows `\n`.
  const twoParaLoose: MarkdownDocument = {
    blocks: [
      {
        type: "list",
        loose: true,
        items: [
          {
            children: [
              { type: "paragraph", content: [{ type: "text", text: "p1" }] },
              { type: "paragraph", content: [{ type: "text", text: "p2" }] },
            ],
          },
          { children: [{ type: "paragraph", content: [modelCustom("Codex o3", "codex", "o3")] }] },
        ],
      },
    ],
  };
  const twoParaShown = "• p1\n\np2\n• o3";
  assert.deepEqual(
    kinds(documentSelectionSegments(twoParaLoose, { text: "o3", start: twoParaShown.indexOf("o3") }, short)),
    ["<codex/o3>"],
  );
});

const alwaysExpanded = () => true;

const codeEndItem = (): { children: MarkdownDocument["blocks"] } => ({
  children: [
    { type: "paragraph", content: [{ type: "text", text: "a" }] },
    { type: "codeBlock", language: "ts", code: "x" },
  ],
});

test("documentSelectionSegments accounts for CodeBlock language header, fold state, list-end padding, and empty chunks", () => {
  const doc: MarkdownDocument = {
    blocks: [
      { type: "codeBlock", language: "ts", code: "a" },
      {
        type: "paragraph",
        content: [{ type: "text", text: "o3 " }, modelCustom("Codex o3", "codex", "o3")],
      },
    ],
  };
  const shown = "ts\na\n\no3 o3";
  assert.equal(shown.indexOf("o3"), 6);
  assert.equal(shown.lastIndexOf("o3"), 9);
  assert.equal(documentSelectionSegments(doc, { text: "o3", start: 6 }, short), null, "hand-written o3");
  assert.deepEqual(kinds(documentSelectionSegments(doc, { text: "o3", start: 9 }, short)), ["<codex/o3>"]);

  // Long code block: folded shows first 2 lines + `展开全部 4 行`; expanded shows all 4 lines + `收起`.
  const longCode = "l1\nl2\nl3\nl4";
  const longDoc: MarkdownDocument = {
    blocks: [
      { type: "codeBlock", language: "py", code: longCode },
      { type: "paragraph", content: [{ type: "text", text: "o3 " }, modelCustom("Codex o3", "codex", "o3")] },
    ],
  };
  const foldedShown = "py\nl1\nl2\n展开全部 4 行\n\no3 o3";
  assert.equal(
    documentSelectionSegments(longDoc, { text: "o3", start: foldedShown.indexOf("o3") }, short, { foldLines: 2 }),
    null,
  );
  assert.deepEqual(
    kinds(
      documentSelectionSegments(longDoc, { text: "o3", start: foldedShown.lastIndexOf("o3") }, short, { foldLines: 2 }),
    ),
    ["<codex/o3>"],
  );

  const expandedShown = "py\nl1\nl2\nl3\nl4\n收起\n\no3 o3";
  assert.equal(
    documentSelectionSegments(longDoc, { text: "o3", start: expandedShown.indexOf("o3") }, short, {
      isCodeBlockExpanded: alwaysExpanded,
      foldLines: 2,
    }),
    null,
  );
  assert.deepEqual(
    kinds(
      documentSelectionSegments(longDoc, { text: "o3", start: expandedShown.lastIndexOf("o3") }, short, {
        isCodeBlockExpanded: alwaysExpanded,
        foldLines: 2,
      }),
    ),
    ["<codex/o3>"],
  );

  // List items ending with a CodeBlock: bottom padding (9pt) + ITEM_GAP (3.5pt) >= BLOCK_BREAK (8pt) => `\n\n`.
  const listWithCode: MarkdownDocument = {
    blocks: [
      {
        type: "list",
        items: [
          codeEndItem(),
          codeEndItem(),
          codeEndItem(),
          {
            children: [
              {
                type: "paragraph",
                content: [{ type: "text", text: "x o3 " }, modelCustom("Codex o3", "codex", "o3")],
              },
            ],
          },
        ],
      },
    ],
  };
  const listCodeShown = "• a\n\nts\nx\n\n• a\n\nts\nx\n\n• a\n\nts\nx\n\n• x o3 o3";
  assert.equal(listCodeShown.indexOf("o3"), 37);
  assert.equal(listCodeShown.lastIndexOf("o3"), 40);
  assert.equal(
    documentSelectionSegments(listWithCode, { text: "o3", start: 37 }, short),
    null,
    "hand-written o3 after code-ending list items",
  );
  assert.deepEqual(kinds(documentSelectionSegments(listWithCode, { text: "o3", start: 40 }, short)), ["<codex/o3>"]);

  // Empty code blocks with language headers: the rendered empty `<Text>` chunk between the language header
  // and the next block stays a blank line in NSH's copy offset (`ts\n\n\n` per block).
  const emptyCodeDoc: MarkdownDocument = {
    blocks: [
      { type: "codeBlock", language: "ts", code: "" },
      { type: "codeBlock", language: "ts", code: "" },
      { type: "codeBlock", language: "ts", code: "" },
      {
        type: "paragraph",
        content: [{ type: "text", text: "o3 " }, modelCustom("Codex o3", "codex", "o3")],
      },
    ],
  };
  const emptyCodeShown = "ts\n\n\nts\n\n\nts\n\n\no3 o3";
  assert.equal(emptyCodeShown.indexOf("o3"), 15);
  assert.equal(emptyCodeShown.lastIndexOf("o3"), 18);
  assert.equal(
    documentSelectionSegments(emptyCodeDoc, { text: "o3", start: 15 }, short),
    null,
    "hand-written o3 after empty language-tagged code blocks",
  );
  assert.deepEqual(kinds(documentSelectionSegments(emptyCodeDoc, { text: "o3", start: 18 }, short)), ["<codex/o3>"]);
});

test("documentSelectionSegments matches NSH single-column table breaks and prefix offset on multi-column table first cell", () => {
  // Single-column table: each cell has py(8)+border_b_1(), so adjacent rows separate by `\n\n`.
  const oneColTable: MarkdownDocument = {
    blocks: [
      {
        type: "table",
        head: [{ content: [{ type: "text", text: "a" }] }],
        rows: [
          [{ content: [{ type: "text", text: "b" }] }],
          [{ content: [{ type: "text", text: "c" }] }],
          [{ content: [{ type: "text", text: "d" }] }],
        ],
      },
      {
        type: "paragraph",
        content: [{ type: "text", text: "o3 " }, modelCustom("Codex o3", "codex", "o3")],
      },
    ],
  };
  const oneColShown = "a\n\nb\n\nc\n\nd\n\no3 o3";
  assert.equal(oneColShown.indexOf("o3"), 12);
  assert.equal(oneColShown.lastIndexOf("o3"), 15);
  assert.equal(
    documentSelectionSegments(oneColTable, { text: "o3", start: 12 }, short),
    null,
    "hand-written o3 after single-column table",
  );
  assert.deepEqual(kinds(documentSelectionSegments(oneColTable, { text: "o3", start: 15 }, short)), ["<codex/o3>"]);

  // Multi-column table after a paragraph: selecting cell 0 alone has prefix start=3 (`a\n\n`),
  // selecting across both cells of the header row has `a\no3\tb` starting at 0, and selecting
  // from paragraph through cell 0 alone has `a\n\no3` starting at 0.
  const twoColTable: MarkdownDocument = {
    blocks: [
      { type: "paragraph", content: [{ type: "text", text: "a" }] },
      {
        type: "table",
        head: [{ content: [modelCustom("Codex o3", "codex", "o3")] }, { content: [{ type: "text", text: "b" }] }],
        rows: [[{ content: [{ type: "text", text: "c" }] }, { content: [{ type: "text", text: "d" }] }]],
      },
    ],
  };
  assert.deepEqual(kinds(documentSelectionSegments(twoColTable, { text: "o3", start: 3 }, short)), ["<codex/o3>"]);
  assert.deepEqual(kinds(documentSelectionSegments(twoColTable, { text: "o3\tb", start: 3 }, short)), [
    "<codex/o3>",
    "\tb",
  ]);
  assert.deepEqual(kinds(documentSelectionSegments(twoColTable, { text: "a\n\no3", start: 0 }, short)), [
    "a\n\n",
    "<codex/o3>",
  ]);
  assert.deepEqual(kinds(documentSelectionSegments(twoColTable, { text: "a\no3\tb", start: 0 }, short)), [
    "a\n",
    "<codex/o3>",
    "\tb",
  ]);
  // Dragging from the end of paragraph `a` (start=1) to the end of cell 0 (`o3`): NSH drops `a`'s empty range.
  assert.deepEqual(kinds(documentSelectionSegments(twoColTable, { text: "o3", start: 1 }, short)), ["<codex/o3>"]);

  // Single-column table containing completely empty rows between non-empty texts: NSH keeps each empty row's break.
  const emptyRowTable: MarkdownDocument = {
    blocks: [
      {
        type: "table",
        head: [{ content: [{ type: "text", text: "a" }] }],
        rows: [[{ content: [] }], [{ content: [] }]],
      },
      {
        type: "paragraph",
        content: [{ type: "text", text: "o3, " }, modelCustom("Codex o3", "codex", "o3")],
      },
    ],
  };
  assert.equal(
    documentSelectionSegments(emptyRowTable, { text: "o3", start: 7 }, short),
    null,
    "hand-written o3 after table with empty rows",
  );
  assert.deepEqual(kinds(documentSelectionSegments(emptyRowTable, { text: "o3", start: 11 }, short)), ["<codex/o3>"]);
});

test("legacySkillMentions handles CJK/punctuation boundaries and excludes paths, URLs, currency, env vars, and unknown words", () => {
  const skills = [
    { name: "emil-design-eng", description: "Design" },
    { name: "deploy", description: "Deploy" },
    { name: "deploy-prod", description: "Prod" },
    { name: "review", description: "Review" },
  ];

  // Codex `$name` with adjacent CJK and punctuation, excluding `$100`, `$HOME`, URLs, and paths
  const codexText =
    "请用 $emil-design-eng这个skill，还有 $deploy-prod. 价格 $100 和 $HOME 以及 https://a.com/$deploy 和 foo/$deploy";
  const codexFound = legacySkillMentions(codexText, { prefixes: ["$"], skills, allowSkillFilePath: false });
  assert.deepEqual(
    codexFound.map((m) => [m.name, codexText.slice(m.start, m.end)]),
    [
      ["emil-design-eng", "$emil-design-eng"],
      ["deploy-prod", "$deploy-prod"],
    ],
  );

  // Antigravity strict `@.agents/skills/<name>/SKILL.md` + `/review`, excluding `/review/notes.md`, `/review-工具`, `/review工具/notes.md`, `/tmp`
  const agyText =
    "使用 @.agents/skills/my-skill/SKILL.md帮我看，加上 /review！但不是 /review/notes.md 或 /review-工具 或 /review工具/notes.md 或 /tmp 或 @.agents/skills/bad/README.md";
  const agyFound = legacySkillMentions(agyText, {
    skills: [...skills, { name: "my-skill", description: "My skill" }],
  });
  assert.deepEqual(
    agyFound.map((m) => [m.name, agyText.slice(m.start, m.end), m.description]),
    [
      ["my-skill", "@.agents/skills/my-skill/SKILL.md", "My skill"],
      ["review", "/review", "Review"],
    ],
  );
});

test("prepareSkillMarkdown + hydrateSkillNodes preserve raw copyText, revert sentinels inside code, and keep selection offsets exact", () => {
  const raw = "请用 $deploy 和 @Codex o3{suco-model:codex:o3} 看下 `$deploy`";
  const persisted = persistedSkillMentions(raw, [{ start: 3, end: 10, name: "deploy", description: "Deploy app" }]);
  const prepared = prepareSkillMarkdown(raw, [], persisted);
  assert.ok(prepared.key);
  const sentinel = `sucoskill${prepared.key}x0x`;
  assert.ok(prepared.markdown.includes(sentinel));
  assert.ok(messageExtensions(new Set(), prepared.key).some((e) => e.name === SKILL_NODE));

  const parsed: MarkdownDocument = {
    blocks: [
      {
        type: "paragraph",
        content: [
          { type: "text", text: "请用 " },
          { type: "custom", name: SKILL_NODE, text: sentinel, attributes: { "1": "0" } },
          { type: "text", text: " 和 " },
          modelCustom("Codex o3", "codex", "o3"),
          { type: "text", text: " 看下 " },
          { type: "code", code: sentinel },
        ],
      },
      { type: "codeBlock", code: `echo ${sentinel}` },
    ],
  };

  const hydrated = hydrateSkillNodes(parsed, prepared.items, prepared.key);
  const para = hydrated.blocks[0];
  assert.ok(para?.type === "paragraph");
  const skillNode = para.content[1];
  assert.ok(skillNode?.type === "custom" && skillNode.name === SKILL_NODE);
  assert.equal(skillNode.text, "$deploy", "raw copyText preserved for selection offsets");
  assert.deepEqual(skillNode.attributes, { name: "deploy", description: "Deploy app" });
  const codeInline = para.content[5];
  assert.ok(codeInline?.type === "code" && codeInline.code === "$deploy", "code span sentinel reverted");
  const codeBlk = hydrated.blocks[1];
  assert.ok(codeBlk?.type === "codeBlock" && codeBlk.code === "echo $deploy", "code block sentinel reverted");

  assert.equal(markdownCopyText(hydrated).startsWith("请用 $deploy 和 Codex o3 看下 $deploy"), true);
  const sel = documentSelectionSegments(hydrated, { text: "请用 $deploy 和 o3", start: 0 }, short);
  assert.deepEqual(kinds(sel), ["请用 $deploy 和 ", "<codex/o3>"]);
});

test("UserMessage inline image/file chips keep skill hydration, image sentinel reversion, and documentSelectionSegments offsets exact", () => {
  const raw =
    "看 ![应用](app.png) 和 [报告](report.pdf) 用 $deploy 给 @Codex o3{suco-model:codex:o3}，图 `![$deploy]($deploy.png)`";
  const deployStart = raw.indexOf("$deploy");
  const persisted = persistedSkillMentions(raw, [
    { start: deployStart, end: deployStart + "$deploy".length, name: "deploy", description: "Deploy app" },
  ]);
  const prepared = prepareSkillMarkdown(raw, [], persisted);
  assert.ok(prepared.key);
  const sentinel = `sucoskill${prepared.key}x0x`;

  const parsed: MarkdownDocument = {
    blocks: [
      {
        type: "paragraph",
        content: [
          { type: "text", text: "看 " },
          { type: "image", src: "app.png", alt: "应用" },
          { type: "text", text: " 和 " },
          { type: "link", url: "report.pdf", content: [{ type: "text", text: "报告" }] },
          { type: "text", text: " 用 " },
          { type: "custom", name: SKILL_NODE, text: sentinel, attributes: { "1": "0" } },
          { type: "text", text: " 给 " },
          modelCustom("Codex o3", "codex", "o3"),
          { type: "text", text: " " },
          { type: "image", src: `${sentinel}.png`, alt: sentinel },
        ],
      },
    ],
  };

  const hydrated = hydrateSkillNodes(parsed, prepared.items, prepared.key);
  const doc = transformDocument(hydrated, { files: false, inlineFileLinks: true });
  const para = doc.blocks[0];
  assert.equal(para?.type, "paragraph");
  if (para?.type === "paragraph") {
    const revertedImg = para.content[9];
    assert.equal(revertedImg?.type, "custom");
    if (revertedImg?.type === "custom") {
      assert.equal(revertedImg.text, "$deploy");
      assert.equal(revertedImg.attributes?.path, "$deploy.png");
      assert.equal(revertedImg.attributes?.category, "media");
    }
  }

  const shown = "看 应用 和 报告 用 $deploy 给 o3 $deploy";
  const picked = documentSelectionSegments(doc, { text: shown, start: 0 }, short);
  assert.ok(picked);
  assert.deepEqual(kinds(picked), ["看 应用 和 报告 用 $deploy 给 ", "<codex/o3>", " $deploy"]);
  const copied = copyContent(picked, short)!;
  assert.equal(copied.text, shown);
  const restored = pastedSegments(copied.text, copied.html, ({ shown: s }) => `Codex ${s}`);
  assert.deepEqual(restored, [
    { kind: "text", text: "看 应用 和 报告 用 $deploy 给 " },
    { kind: "model", provider: "codex", model: "o3", label: "Codex o3" },
    { kind: "text", text: " $deploy" },
  ]);
});
