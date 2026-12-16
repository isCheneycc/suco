import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type ModelInfo,
  modelMention,
  type ModelSelection,
  type NativeCommand,
  shownText,
  threadReference,
} from "@suco/protocol";
import {
  browseHistory,
  carrySelection,
  type DocNode,
  entryGroup,
  fileEntries,
  filterEntries,
  formattedDoc,
  hasTags,
  hasVisibleContent,
  holes,
  isSlashCommand,
  type MarkdownCodec,
  mentionedModelOf,
  mentionModeOf,
  messageHoles,
  messageText,
  modelEntries,
  modelTagTexts,
  oneTurnModel,
  sendableText,
  shouldTriggerAt,
  slashEntries,
  sourceDoc,
  sucoEntries,
  tagNode,
  threadTags,
  turnOverrideFor,
  withMentionMode,
} from "./composerText.ts";

const native = (name: string, kind: "skill" | "command", source: string | null = null): NativeCommand => ({
  name,
  description: `${name} description`,
  argumentHint: null,
  kind,
  source,
});
const COMMANDS = [native("review", "command"), native("deploy", "skill", "project")];

const tier = (id: string, available: boolean | null) => ({
  id,
  label: id === "fast" ? "Fast" : id,
  available,
  disabledReason: null,
  extraBilling: false,
});
const MODELS: ModelInfo[] = [
  { id: "m1", label: "Haiku", efforts: [], defaultEffort: null, speeds: [tier("fast", true)], isDefault: true },
  { id: "m2", label: "Opus", efforts: [], defaultEffort: null, speeds: [tier("fast", false)], isDefault: false },
];
const selection = (model: string, speed: string | null): ModelSelection => ({
  provider: "claude",
  model,
  effort: null,
  speed,
  ultracode: false,
});

const show = (entries: ReturnType<typeof sucoEntries>) => entries.map((e) => `${e.label}|${e.detail}`);

test("Suco's commands switch among the provider's models and turn the first usable speed tier on or off", () => {
  assert.deepEqual(show(sucoEntries(MODELS, selection("m1", null))), [
    "/model Haiku|当前模型",
    "/model Opus|切换模型",
    "/fast|开启 Fast",
    "/goal|设定目标，持续工作直到达成",
  ]);
  assert.deepEqual(show(sucoEntries(MODELS, selection("m1", "fast"))).at(-2), "/fast|关闭 Fast");
  assert.equal(show(sucoEntries(MODELS, selection("m2", null))).length, 3, "no tier this account can use");
  assert.deepEqual(
    sucoEntries([], selection("m1", null), { inConversation: true }).map((e) => e.label),
    ["/goal", "/compact", "/clear", "/fork", "/side", "/btw"],
  );
  assert.deepEqual(
    sucoEntries([], selection("m1", null), { inConversation: true, goal: true }).map((e) => e.label),
    ["/goal", "/goal clear", "/compact", "/clear", "/fork", "/side", "/btw"],
  );
});

test("/side and /btw open the same side chat; inside a side chat only the model's commands are offered", () => {
  const entries = sucoEntries(MODELS, selection("m1", null), { inConversation: true });
  const side = entries.filter((e) => e.label === "/side" || e.label === "/btw");
  assert.deepEqual(
    side.map((e) => [e.label, e.detail, e.kind === "suco" ? e.action : null]),
    [
      ["/side", "打开默认只读的旁聊，不污染主对话", { type: "side" }],
      ["/btw", "打开默认只读的旁聊，不污染主对话", { type: "side" }],
    ],
  );
  assert.deepEqual(
    show(sucoEntries(MODELS, selection("m1", null), { inConversation: true, side: true })),
    ["/model Haiku|当前模型", "/model Opus|切换模型", "/fast|开启 Fast"],
    "no /goal, /clear, /fork or /side in a side chat",
  );
  assert.ok(
    !show(sucoEntries(MODELS, selection("m1", null))).some((e) => e.startsWith("/side")),
    "not on the home page",
  );
});

test("the / menu has Suco's commands, provider commands only at the start, then skills in the provider's form", () => {
  const suco = sucoEntries(MODELS.slice(0, 1), selection("m1", null));
  const labels = (atStart: boolean, prefix: "/" | "$") =>
    slashEntries(prefix, COMMANDS, { atStart, suco }).map((e) => e.label);
  assert.deepEqual(labels(true, "/"), ["/model Haiku", "/fast", "/goal", "/review", "/deploy"]);
  // `/goal` is the whole message: only at its start.
  assert.deepEqual(labels(false, "/"), ["/model Haiku", "/fast", "/deploy"]);
  assert.deepEqual(labels(true, "$"), ["/model Haiku", "/fast", "/goal", "/review", "$deploy"]);
  // Provider's own `/goal` is Suco's for all providers: listed once, as Suco's.
  assert.deepEqual(
    slashEntries("/", [native("goal", "command")], { atStart: true, suco }).map((e) => e.label),
    ["/model Haiku", "/fast", "/goal"],
  );
  assert.deepEqual(
    slashEntries("/", null, { atStart: true, suco: [] }).map((e) => e.label),
    [],
  );
});

test("in the middle of a message, commands that work only at the start stay out, however the list reads", () => {
  const onlyCommands = [native("compact", "command"), native("model", "command")];
  assert.deepEqual(
    slashEntries("/", onlyCommands, { atStart: false, suco: [] }).map((e) => e.label),
    [],
  );
});

test("a skill's row shows its argument hint; picking it writes only the skill", () => {
  const [skill] = slashEntries("/", [{ ...native("deploy", "skill"), argumentHint: "<env>" }], {
    atStart: false,
    suco: [],
  });
  assert.ok(skill?.kind === "tag");
  assert.deepEqual([skill.label, skill.tag.text], ["/deploy <env>", "/deploy"]);
});

test("with nothing typed, a long list keeps some of every group: many commands do not hide the skills", () => {
  const many = [
    ...Array.from({ length: 60 }, (_, i) => native(`cmd${i}`, "command")),
    ...Array.from({ length: 40 }, (_, i) => native(`skill${i}`, "skill")),
  ];
  const shown = filterEntries(slashEntries("/", many, { atStart: true, suco: [] }), "");
  assert.equal(shown.length, 50);
  assert.deepEqual(
    [shown.filter((e) => entryGroup(e) === "原生命令").length, shown.filter((e) => entryGroup(e) === "Skills").length],
    [25, 25],
  );
  assert.deepEqual(
    [shown[0]!.label, shown[25]!.label],
    ["/cmd0", "/skill0"],
    "groups stay in order, each from its top",
  );
  const few = slashEntries("/", COMMANDS, { atStart: true, suco: [] });
  assert.deepEqual(filterEntries(few, ""), few);
});

test("entries filter by what was typed", () => {
  const entries = slashEntries("/", COMMANDS, { atStart: true, suco: [] });
  assert.deepEqual(
    filterEntries(entries, "dp").map((e) => e.label),
    ["/deploy"],
  );
});

const groups = (prefix: "/" | "$") => slashEntries(prefix, COMMANDS, { atStart: true, suco: [] }).map(entryGroup);

test("menu groups: native commands, then skills", () => {
  assert.deepEqual(groups("/"), ["原生命令", "Skills"]);
  assert.deepEqual(groups("$"), ["原生命令", "Skills"]);
  const [file] = fileEntries(["a.ts"]);
  assert.equal(entryGroup(file!), "文件");
});

test("a message writes each tag out, with paragraphs and line breaks as new lines", () => {
  const [file] = fileEntries(["src/host.ts"]);
  const skill = slashEntries("$", COMMANDS, { atStart: false, suco: [] }).at(-1);
  assert.ok(file?.kind === "tag" && skill?.kind === "tag");
  assert.deepEqual([file.label, file.detail, file.tag.label], ["host.ts", "src/host.ts", "host.ts"]);
  const doc = {
    type: "doc",
    content: [
      { type: "paragraph", content: [tagNode(skill.tag), { type: "text", text: " look at " }, tagNode(file.tag)] },
      {
        type: "paragraph",
        content: [{ type: "text", text: "line" }, { type: "hardBreak" }, { type: "text", text: "two" }],
      },
      { type: "paragraph" },
    ],
  };
  assert.equal(messageText(doc), "$deploy look at @src/host.ts\nline\ntwo\n");
});

test("history goes back from the newest message and forward to an empty composer", () => {
  const sent = ["one", "two", "three"];
  let step = browseHistory(sent, null, "up");
  assert.deepEqual(step, { position: 0, text: "three" });
  step = browseHistory(sent, step!.position, "up");
  assert.deepEqual(step, { position: 1, text: "two" });
  assert.deepEqual(browseHistory(sent, 2, "up"), { position: 2, text: "one" });
  assert.deepEqual(browseHistory(sent, 1, "down"), { position: 0, text: "three" });
  assert.deepEqual(browseHistory(sent, 0, "down"), { position: null, text: "" });
  assert.equal(browseHistory(sent, null, "down"), null);
  assert.equal(browseHistory([], null, "up"), null);
});

test("conversation tags: their ids are the message's references; only those markers are hidden", () => {
  const tag = {
    kind: "thread",
    text: `@「Plan」${threadReference("t1")}`,
    label: "Plan",
    detail: "",
    threadId: "t1",
  } as const;
  const doc: DocNode = {
    type: "doc",
    content: [{ type: "paragraph", content: [{ type: "text", text: "see " }, tagNode(tag), tagNode(tag)] }],
  };
  assert.deepEqual(threadTags(doc), ["t1"]);
  const text = messageText(doc);
  assert.equal(shownText(text, ["t1"]), "see @「Plan」@「Plan」");
  const pasted = `log: ${threadReference("other")}`;
  assert.equal(shownText(pasted, ["t1"]), pasted, "a marker the user did not pick stays as written");
});

test("model tags: the message names the exact model for the agent; the user sees only its name", () => {
  const info: ModelInfo = { ...MODELS[1]!, id: "claude-opus-5-5[1m]", label: "Opus 5.5" };
  const [entry] = modelEntries([{ provider: "claude", name: "Claude", models: [info] }]);
  assert.ok(entry?.kind === "tag");
  // The row and the tag carry the provider's logo: the name alone shows, while typing the provider still finds it.
  assert.deepEqual([entry.label, entry.tag.label], ["Opus 5.5", "Opus 5.5"]);
  assert.deepEqual(
    filterEntries([entry], "claude").map((e) => e.label),
    ["Opus 5.5"],
  );
  const doc: DocNode = {
    type: "doc",
    content: [
      {
        type: "paragraph",
        content: [{ type: "text", text: "ask " }, tagNode(entry.tag), { type: "text", text: " which model it is" }],
      },
    ],
  };
  const text = messageText(doc);
  assert.equal(text, `ask @Claude Opus 5.5${modelMention("claude", "claude-opus-5-5[1m]")} which model it is`);
  assert.equal(shownText(text, []), "ask @Claude Opus 5.5 which model it is");
  assert.ok(hasTags(doc));
  assert.ok(!hasTags({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text }] }] }));
});

test("a message whose document is not remembered gets its picked models and conversations back as tags", () => {
  const luna = modelMention("codex", "gpt-6-luna");
  const raw = `ask @Codex Luna${luna} about @「Plan」${threadReference("t1")} and ${threadReference("x")}`;
  const from = messageHoles(raw, ["t1"], (p) => (p === "codex" ? "Codex" : "Claude"));
  assert.equal(from.tags.length, 2, "the model and the referenced conversation; the other marker stays text");
  assert.deepEqual(
    from.tags.map((t) => [t.attrs?.kind, t.attrs?.label, t.attrs?.detail, t.attrs?.threadId]),
    [
      ["model", "Luna", "Codex", undefined],
      ["thread", "Plan", "", "t1"],
    ],
  );
  const doc = sourceDoc(from);
  assert.equal(messageText(doc), raw, "sent unchanged, it says what it said");
  assert.deepEqual(threadTags(doc), ["t1"]);
  assert.equal(messageHoles("plain **text**", [], () => "").text, "plain **text**");
  // A title with 「」 of its own (the composer wrote it as it was).
  const quoted = `看 @「评审「草案」」${threadReference("t2")} 再说`;
  const back = messageHoles(quoted, ["t2"], () => "");
  assert.deepEqual(
    back.tags.map((t) => t.attrs?.label),
    ["评审「草案」"],
  );
  assert.equal(messageText(sourceDoc(back)), quoted);
  // A title holding what looks like a model, or `@「`: the reference is kept, the title whole when known.
  const modelish = `@「示例${modelMention("codex", "x")}」${threadReference("t1")}`;
  assert.deepEqual(
    messageHoles(modelish, ["t1"], () => "Codex").tags.map((t) => [t.attrs?.kind, t.attrs?.threadId]),
    [["thread", "t1"]],
  );
  const inner = `@「A@「B」${threadReference("t1")}`;
  assert.equal(
    messageHoles(
      inner,
      ["t1"],
      () => "",
      () => "A@「B",
    ).tags[0]?.attrs?.label,
    "A@「B",
  );
  assert.equal(
    messageText(
      sourceDoc(
        messageHoles(
          inner,
          ["t1"],
          () => "",
          () => "A@「B",
        ),
      ),
    ),
    inner,
  );
});

test("a slash command is told apart from text with a slash in it", () => {
  assert.ok(isSlashCommand("  /compact"));
  assert.ok(!isSlashCommand("see /tmp/x"));
});

test("a model tag locks to reply in place or to delegate, and back to the agent deciding", () => {
  const auto = `@Codex Luna${modelMention("codex", "gpt-6-luna")}`;
  assert.equal(mentionModeOf(auto), null);
  const reply = withMentionMode(auto, "reply");
  assert.equal(reply, `@Codex Luna${modelMention("codex", "gpt-6-luna", "reply")}`);
  assert.equal(mentionModeOf(reply), "reply");
  assert.equal(mentionModeOf(withMentionMode(reply, "delegate")), "delegate");
  assert.equal(withMentionMode(withMentionMode(reply, "delegate"), null), auto);
  assert.deepEqual(mentionedModelOf(reply), { provider: "codex", model: "gpt-6-luna" });
  assert.equal(withMentionMode("@src/host.ts", "reply"), "@src/host.ts", "not a model: as it is");
});

/** Markdown as a plain codec: a paragraph a line (enough to carry tags between the two views). */
const plainCodec: MarkdownCodec = {
  serialize: (doc) => (doc.content ?? []).map((b) => (b.content ?? []).map((n) => n.text ?? "").join("")).join("\n\n"),
  parse: (markdown) => ({
    type: "doc",
    content: markdown
      .split(/\n\n/)
      .map((line) => ({ type: "paragraph", ...(line ? { content: [{ type: "text", text: line }] } : {}) })),
  }),
};

test("a locked model tag keeps its lock between the formatting and the source composer, and when brought back", () => {
  const tag = tagNode({
    kind: "model",
    text: `@Codex Luna${modelMention("codex", "gpt-6-luna", "reply")}`,
    label: "Luna",
    detail: "Codex",
  });
  const doc: DocNode = {
    type: "doc",
    content: [{ type: "paragraph", content: [{ type: "text", text: "问 " }, tag, { type: "text", text: " 怎么看" }] }],
  };
  const said = messageText(doc);
  const source = sourceDoc(holes(doc, plainCodec));
  assert.equal(messageText(source), said);
  const formatted = formattedDoc(holes(source), plainCodec);
  assert.equal(messageText(formatted, plainCodec), said);
  // A message brought back from its text alone (no document remembered): the lock is in its tag's text.
  const back = messageHoles(said, [], () => "Codex");
  assert.equal(mentionModeOf(String(back.tags[0]?.attrs?.text)), "reply");
  assert.equal(back.tags[0]?.attrs?.label, "Luna");
  assert.equal(messageText(sourceDoc(back)), said);
});

const OWN: ModelSelection = { provider: "claude", model: "opus", effort: "high", speed: "fast", ultracode: true };
const LUNA_INFO: ModelInfo = {
  id: "gpt-6-luna",
  label: "GPT-6 Luna",
  efforts: ["low", "high"],
  defaultEffort: "low",
  speeds: [],
  isDefault: false,
};
const catalog = (_p: string, model: string) => (model === "gpt-6-luna" ? LUNA_INFO : undefined);

const luna = (mode: "reply" | "delegate" | null) => `@Luna${modelMention("codex", "gpt-6-luna", mode)}`;
const sol = (mode: "reply" | null) => `@Sol${modelMention("codex", "gpt-6.2-sol", mode)}`;

/** A message of `@` tags as the composer writes it: its text, and the tags' texts. */
const picked = (...tags: string[]) => ({ text: `${tags.join(" 和 ")} 你怎么看`, tags });

test("one turn's model: the model set for it, else a single @ tag locked to reply; never the conversation's own", () => {
  const go = (m: { text: string; tags: string[] }, set: ModelSelection | null = null) =>
    oneTurnModel(OWN, set, m.text, m.tags, catalog);
  // A single @ locked to reply goes straight to it, its effort carried over where it has it, no speed it lacks.
  assert.deepEqual(go(picked(luna("reply"))), {
    model: { provider: "codex", model: "gpt-6-luna", effort: "high", speed: null, ultracode: false },
    conflict: false,
  });
  // Left to the agent, locked to delegate, or with another model named too: the conversation's model routes it.
  assert.equal(go(picked(luna(null))).model, null);
  assert.equal(go(picked(luna("delegate"))).model, null);
  assert.equal(go(picked(luna("reply"), sol(null))).model, null);
  assert.equal(go(picked(luna("reply"), luna("reply"))).model, null);
  // A marker in the text that is no tag (typed, pasted as text, an example in code) picks nothing, alone or beside
  // a tag.
  const typed = `请解释这个协议片段 ${modelMention("codex", "gpt-6-luna", "reply")}`;
  assert.equal(oneTurnModel(OWN, null, typed, [], catalog).model, null);
  assert.equal(oneTurnModel(OWN, null, `${luna("reply")} ${typed}`, [luna("reply")], catalog).model, null);
  // The conversation's own model named, or one the catalog does not list: an ordinary message.
  assert.equal(go(picked(`@Opus${modelMention("claude", "opus", "reply")}`)).model, null);
  assert.equal(go(picked(`@X${modelMention("codex", "gone", "reply")}`)).model, null);
  // "本轮 → X" wins over a single @ locked to another model, and says so.
  const set: ModelSelection = { provider: "codex", model: "gpt-6.2-sol", effort: null, speed: null, ultracode: false };
  assert.deepEqual(go(picked(luna("reply")), set), { model: set, conflict: true });
  assert.deepEqual(go(picked(sol("reply")), set), { model: set, conflict: false });
  assert.deepEqual(oneTurnModel(OWN, set, "plain", [], catalog), { model: set, conflict: false });
  // Set to the conversation's own model (effort aside): nothing to override.
  assert.equal(oneTurnModel(OWN, { ...OWN, effort: "low" }, "plain", [], catalog).model, null);
});

const modelTag = (text: string) => tagNode({ kind: "model", text, label: "x", detail: "Codex" });

test("a document's model tags are what the user picked, in order", () => {
  const doc: DocNode = {
    type: "doc",
    content: [
      { type: "paragraph", content: [modelTag(luna("reply")), { type: "text", text: ` ${sol(null)} typed` }] },
      {
        type: "paragraph",
        content: [tagNode({ kind: "file", text: "@a.ts", label: "a.ts", detail: "a.ts" }), modelTag(sol(null))],
      },
    ],
  };
  assert.deepEqual(modelTagTexts(doc), [luna("reply"), sol(null)]);
});

test("a model picked for one turn that is the conversation's own is no override; carrying keeps what fits", () => {
  assert.equal(turnOverrideFor(OWN, { ...OWN, effort: null }), null);
  assert.equal(turnOverrideFor(OWN, null), null);
  const carried = carrySelection(OWN, "codex", "gpt-6-luna", LUNA_INFO);
  assert.deepEqual(turnOverrideFor(OWN, carried), carried);
  assert.deepEqual(carrySelection({ ...OWN, effort: "max" }, "codex", "gpt-6-luna", LUNA_INFO).effort, null);
  assert.equal(carrySelection(OWN, "claude", "haiku", undefined, true).ultracode, true);
  assert.equal(carrySelection(OWN, "claude", "haiku", undefined, false).ultracode, false);
  assert.equal(carrySelection(OWN, "gemini", "gemini-4-pro", undefined, true).ultracode, true);

  // Cyber is carried only when the target model offers Cyber choice (>1 tier) and includes it; otherwise reset to null.
  const WITH_CYBER: ModelSelection = { ...OWN, provider: "codex", model: "gpt-6.2-sol", cyber: "daybreakBlue" };
  const CYBER_TARGET: ModelInfo = {
    ...LUNA_INFO,
    id: "gpt-6.2-astra",
    cyberPrograms: ["standard", "daybreakBlue", "daybreakRed"],
  };
  const STANDARD_ONLY: ModelInfo = { ...LUNA_INFO, cyberPrograms: ["standard"] };
  assert.equal(carrySelection(WITH_CYBER, "codex", "gpt-6.2-astra", CYBER_TARGET).cyber, "daybreakBlue");
  assert.equal(
    carrySelection({ ...WITH_CYBER, cyber: "standard" }, "codex", "gpt-6.2-astra", CYBER_TARGET).cyber,
    "standard",
  );
  assert.equal(carrySelection(WITH_CYBER, "codex", "gpt-6-luna", STANDARD_ONLY).cyber, null);
  assert.equal(carrySelection({ ...WITH_CYBER, cyber: "standard" }, "codex", "gpt-6-luna", STANDARD_ONLY).cyber, null);
  assert.equal(carrySelection(WITH_CYBER, "antigravity", "gemini-4-neon", undefined).cyber, null);
});

test("a model tag made again from a message's text keeps its lock for the agent, but sends nothing straight to it", () => {
  // Typed as text in the source composer and queued; "edit" brings it back from its text alone.
  const text = `问 ${luna("reply")} 怎么看`;
  const back = messageHoles(text, [], () => "Codex");
  assert.equal(back.tags[0]?.attrs?.restored, true);
  const doc = sourceDoc(back);
  assert.equal(messageText(doc), text, "the agent still reads the lock");
  assert.deepEqual(modelTagTexts(doc), []);
  assert.equal(oneTurnModel(OWN, null, messageText(doc), modelTagTexts(doc), catalog).model, null);
  // The user sets the lock again on it: their own pick.
  const relocked: DocNode = JSON.parse(JSON.stringify(doc).replace('"restored":true', '"restored":false'));
  assert.equal(
    oneTurnModel(OWN, null, messageText(relocked), modelTagTexts(relocked), catalog).model?.model,
    "gpt-6-luna",
  );
});

test("empty, whitespace-only, and empty block documents have no sendable content", () => {
  assert.equal(sendableText(""), "");
  assert.equal(sendableText("   \t\u00a0 "), "");
  assert.equal(sendableText("\n\n  \r\n\t "), "");
  assert.equal(sendableText("  \n\n    code  "), "    code");

  assert.equal(hasVisibleContent({ type: "doc", content: [{ type: "paragraph" }] }), false);
  assert.equal(
    hasVisibleContent({
      type: "doc",
      content: [
        { type: "paragraph", content: [{ type: "text", text: "  \t\u00a0" }] },
        { type: "paragraph", content: [{ type: "hardBreak" }] },
      ],
    }),
    false,
  );
  assert.equal(
    hasVisibleContent({
      type: "doc",
      content: [{ type: "bulletList", content: [{ type: "listItem", content: [{ type: "paragraph" }] }] }],
    }),
    false,
  );
  assert.equal(
    hasVisibleContent({
      type: "doc",
      content: [{ type: "blockquote", content: [{ type: "paragraph", content: [{ type: "text", text: " " }] }] }],
    }),
    false,
  );
  assert.equal(
    hasVisibleContent({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "hi" }] }] }),
    true,
  );
  assert.equal(
    hasVisibleContent({
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [tagNode({ kind: "file", text: "@a.ts", label: "a.ts", detail: "a.ts" })],
        },
      ],
    }),
    true,
  );
});

test("shouldTriggerAt allows start, whitespace, non-quote punctuation, and CJK before @, but rejects quotes and ASCII words", () => {
  for (const prev of ["", " ", "\n", "，", "。", "（", "(", "[", "让", "あ", "ア", "한"]) {
    assert.equal(shouldTriggerAt(prev, ""), true, `allow prev=${JSON.stringify(prev)}`);
    assert.equal(shouldTriggerAt(prev, "Sol"), true, `allow prev=${JSON.stringify(prev)} with query`);
  }
  for (const prev of ['"', "'", "`", "“", "‘", "「", "『", "《", "r", "9", "_", ".", "-", "/", "\\"]) {
    assert.equal(shouldTriggerAt(prev, ""), false, `reject prev=${JSON.stringify(prev)}`);
  }
});

test("shouldTriggerAt rejects queries containing quotes or non-query punctuation", () => {
  assert.equal(shouldTriggerAt(" ", "src/app.ts"), true);
  assert.equal(shouldTriggerAt("让", "Sol"), true);
  for (const query of ['"', '"功能', "a'", "`x", "”", "功能，继续", "Sol）", "a]"]) {
    assert.equal(shouldTriggerAt(" ", query), false, `reject query=${JSON.stringify(query)}`);
  }
});

test("an unadvertised skill link serializes as an explicit project file, never as a slash command", () => {
  const command: NativeCommand = {
    ...native("publish", "skill", "project"),
    kind: "skillFile",
    path: ".agents/skills/publish/SKILL.md",
  };
  const [entry] = filterEntries(slashEntries("/", [command], { atStart: true, suco: [] }), "pub");
  assert.ok(entry?.kind === "tag");
  const [ordinary] = slashEntries("/", [native("publish", "skill", "project")], { atStart: true, suco: [] });
  assert.ok(ordinary?.kind === "tag");
  assert.deepEqual({ ...entry, tag: { ...entry.tag, text: ordinary.tag.text } }, ordinary);
  assert.equal(
    messageText({ type: "doc", content: [{ type: "paragraph", content: [tagNode(entry.tag)] }] }),
    "@.agents/skills/publish/SKILL.md",
  );
  assert.deepEqual(slashEntries("$", [command], { atStart: true, suco: [] }), []);
});
