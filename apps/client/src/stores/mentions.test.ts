import assert from "node:assert/strict";
import { test } from "node:test";
import { modelMention, threadReference } from "@suco/protocol";
import type { MarkdownDocument } from "./fileLinks.ts";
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
  SKILL_NODE,
} from "./mentions.ts";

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

test("a sent message's Markdown: picked conversations go, models and commands stay for the bubble's syntax", () => {
  assert.equal(
    messageMarkdown("@「P」[suco-thread:t1] and [suco-thread:t2] @L{suco-model:codex/x}", ["t1"]),
    "@「P」 and [suco-thread:t2] @L{suco-model:codex/x}",
  );
  const [model] = messageExtensions(new Set());
  assert.equal(model?.name, "model");
  for (const marker of ["{suco-model:codex/x}", "{suco-model-reply;effort=high:codex/x}"]) {
    assert.deepEqual(new RegExp(model!.pattern).exec("@L" + marker)?.slice(1), ["L", "codex", "x"]);
  }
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

test("documentSelectionSegments distinguishes hand-written and picked o3 in plain text", () => {
  const doc: MarkdownDocument = {
    blocks: [
      {
        type: "paragraph",
        content: [{ type: "text", text: "o3 " }, modelCustom("Codex o3", "codex", "o3")],
      },
    ],
  };
  assert.equal(documentSelectionSegments(doc, { text: "o3", start: 0 }, short), null, "hand-written o3");
  assert.deepEqual(kinds(documentSelectionSegments(doc, { text: "o3", start: 3 }, short)), ["<codex/o3>"]);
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

test("prepareSkillMarkdown + hydrateSkillNodes preserve raw copyText and revert sentinels inside code and images", () => {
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
          { type: "image", src: `${sentinel}.png`, alt: `icon ${sentinel}` },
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
  const imageNode = para.content[6];
  assert.ok(imageNode?.type === "image");
  assert.equal(imageNode.src, "$deploy.png", "image src sentinel reverted");
  assert.equal(imageNode.alt, "icon $deploy", "image alt sentinel reverted");
  const codeBlk = hydrated.blocks[1];
  assert.ok(codeBlk?.type === "codeBlock" && codeBlk.code === "echo $deploy", "code block sentinel reverted");

  assert.equal(markdownCopyText(hydrated).startsWith("请用 $deploy 和 Codex o3 看下 $deploy"), true);
  const sel = documentSelectionSegments(hydrated, { text: "请用 $deploy 和 o3", start: 0 }, short);
  assert.deepEqual(kinds(sel), ["请用 $deploy 和 ", "<codex/o3>"]);
});

test("a copied @ keeps both its role and effort without exposing metadata in plain text", () => {
  const segments = messageSegments(
    "@Claude Sonnet 5.5" + modelMention("claude", "sonnet", "delegate", "high"),
    [],
    NONE,
  );
  const copy = copyContent(segments, (m) => "@" + m.label)!;
  assert.equal(copy.text, "@Claude Sonnet 5.5");
  assert.deepEqual(pastedSegments(copy.text, copy.html, resolve), [
    {
      kind: "model",
      provider: "claude",
      model: "sonnet",
      label: "Claude Sonnet 5.5",
      mode: "delegate",
      effort: "high",
    },
  ]);
});
