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
  countSkillTags,
  type DocNode,
  entryGroup,
  fileEntries,
  filterEntries,
  formattedDoc,
  hasTags,
  hasVisibleContent,
  holes,
  isSlashCommand,
  leadingCommandZone,
  leadingSkillTagIndices,
  type MarkdownCodec,
  mentionedModelOf,
  mentionModeOf,
  messageHoles,
  messageText,
  modelEntries,
  modelTagTexts,
  moveSkillTagsToLeading,
  oneTurnModel,
  sendableText,
  serializeMessage,
  shouldTriggerAt,
  sliceSkillMentions,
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
  assert.equal(entry.label, ordinary.label);
  assert.equal(entry.detail, ordinary.detail);
  assert.equal(entry.tag.label, "publish");
  assert.equal(ordinary.tag.label, "publish");
  assert.equal(entry.tag.skillKind, "skillFile");
  assert.equal(entry.tag.skillPath, ".agents/skills/publish/SKILL.md");
  assert.notEqual(entry.key, ordinary.key);
  assert.equal(
    messageText({ type: "doc", content: [{ type: "paragraph", content: [tagNode(entry.tag)] }] }),
    "@.agents/skills/publish/SKILL.md",
  );
  assert.deepEqual(slashEntries("$", [command], { atStart: true, suco: [] }), []);
});

test("serializeMessage tracks exact UTF-16 skill spans with emoji, leading blank lines, and ignores hand-typed $name", () => {
  const skillTag = tagNode({
    kind: "skill",
    text: "$deploy",
    label: "deploy",
    detail: "Deploy app",
    skillName: "deploy",
    skillKind: "skill",
    skillSource: "repo",
    skillProvider: "codex",
  });
  const fileTag = tagNode({
    kind: "skill",
    text: "@.agents/skills/link/SKILL.md",
    label: "link",
    detail: "Linked skill",
    skillName: "link",
    skillKind: "skillFile",
    skillSource: "project",
    skillPath: ".agents/skills/link/SKILL.md",
    skillProvider: "codex",
  });
  const doc: DocNode = {
    type: "doc",
    content: [
      { type: "paragraph" },
      {
        type: "paragraph",
        content: [
          { type: "text", text: "🚀 " },
          skillTag,
          { type: "text", text: " vs $handtyped and " },
          fileTag,
          { type: "text", text: "   " },
        ],
      },
    ],
  };
  const { text, skills } = serializeMessage(doc);
  assert.equal(text, "🚀 $deploy vs $handtyped and @.agents/skills/link/SKILL.md");
  assert.equal(skills.length, 2, "hand-typed $handtyped must not produce a skill mention");
  assert.equal(text.slice(skills[0]!.start, skills[0]!.end), "$deploy");
  assert.equal(skills[0]!.name, "deploy");
  assert.equal(skills[0]!.display?.description, "Deploy app");
  assert.equal(text.slice(skills[1]!.start, skills[1]!.end), "@.agents/skills/link/SKILL.md");
  assert.deepEqual(skills[1]!.invocation, {
    kind: "skillFile",
    path: ".agents/skills/link/SKILL.md",
    source: "project",
    provider: "codex",
  });

  // messageHoles restores persisted skills as skill tags
  const restored = sourceDoc(
    messageHoles(
      text,
      [],
      () => "Codex",
      () => undefined,
      skills,
      "codex",
    ),
  );
  const reserialized = serializeMessage(restored);
  assert.deepEqual(reserialized, { text, skills, skillTagCount: 2 });
});

test("leadingCommandZone and moveSkillTagsToLeading place mid-sentence native skills into the leading chain cleanly", () => {
  const a = tagNode({ kind: "skill", text: "/a", label: "a", detail: "", skillName: "a", skillKind: "skill" });
  const b = tagNode({ kind: "skill", text: "/b", label: "b", detail: "", skillName: "b", skillKind: "skill" });
  const ext = tagNode({
    kind: "skill",
    text: "@.agents/skills/ext/SKILL.md",
    label: "ext",
    detail: "",
    skillName: "ext",
    skillKind: "skillFile",
    skillPath: ".agents/skills/ext/SKILL.md",
  });

  // Non-paragraph first block returns null
  const headingDoc: DocNode = { type: "doc", content: [{ type: "heading", content: [{ type: "text", text: "Hi" }] }] };
  assert.equal(leadingCommandZone(headingDoc), null);
  assert.equal(moveSkillTagsToLeading(headingDoc, new Set([0])), null);

  // Mid-sentence skill moves before body while preserving existing leading chain order
  const midDoc: DocNode = {
    type: "doc",
    content: [
      { type: "paragraph", content: [a, { type: "text", text: " please " }, b, { type: "text", text: " and " }, ext] },
    ],
  };
  assert.deepEqual([...leadingSkillTagIndices(midDoc)], [0]);
  const zone = leadingCommandZone(midDoc);
  assert.deepEqual(zone, { insertPos: 3, needsLeadingSpace: false, hasFollowingBody: true });

  const moved = moveSkillTagsToLeading(midDoc, new Set([1]));
  assert.ok(moved);
  assert.deepEqual([...leadingSkillTagIndices(moved)], [0, 1]);
  assert.equal(messageText(moved), "/a /b please and @.agents/skills/ext/SKILL.md");
});

test("R1-1 & R1-3: serializeMessage keeps identity/provider, leadingCommandZone preserves /side prefix, and sliceSkillMentions shifts /side /foo cleanly", async () => {
  const { parseSideCommandParts } = await import("../../stores/sideChat.ts");
  const id = `file:${"a".repeat(32)}`;
  const foo = tagNode({
    kind: "skill",
    text: "/foo",
    label: "foo",
    detail: "Foo",
    skillName: "foo",
    skillKind: "skill",
    skillSource: "project",
    skillProvider: "antigravity",
    skillIdentity: id,
  });

  // 1. /side /fo -> insertPos stays after `/side `, never at position 1
  const typingSide: DocNode = {
    type: "doc",
    content: [{ type: "paragraph", content: [{ type: "text", text: "/side /fo" }] }],
  };
  assert.deepEqual(leadingCommandZone(typingSide), {
    insertPos: 7,
    needsLeadingSpace: false,
    hasFollowingBody: true,
  });

  // 2. /side /foo hi -> foo is recognized in leading command zone and keeps identity + provider
  const sideLeading: DocNode = {
    type: "doc",
    content: [{ type: "paragraph", content: [{ type: "text", text: "/side " }, foo, { type: "text", text: " hi" }] }],
  };
  assert.deepEqual([...leadingSkillTagIndices(sideLeading)], [0]);
  const serialized = serializeMessage(sideLeading);
  assert.equal(serialized.text, "/side /foo hi");
  assert.equal(serialized.skills[0]?.invocation.identity, id);
  assert.equal(serialized.skills[0]?.invocation.provider, "antigravity");

  // 3. Exact offset shifting preserves leading `/foo` (no common-prefix `/` collision!)
  const parts = parseSideCommandParts(serialized.text);
  assert.deepEqual(parts, { question: "/foo hi", offset: 6 });
  const shifted = sliceSkillMentions(parts!.question, serialized.skills, parts!.offset);
  assert.equal(shifted.length, 1);
  assert.equal(shifted[0]?.start, 0);
  assert.equal(shifted[0]?.end, 4);
  assert.equal(parts!.question.slice(shifted[0]!.start, shifted[0]!.end), "/foo");

  // 4. moveSkillTagsToLeading preserves `/btw ` prefix ahead of moved native skill
  const btwMid: DocNode = {
    type: "doc",
    content: [{ type: "paragraph", content: [{ type: "text", text: "/btw please " }, foo] }],
  };
  const moved = moveSkillTagsToLeading(btwMid, new Set([0]));
  assert.ok(moved);
  assert.equal(messageText(moved), "/btw /foo please ");
  assert.deepEqual([...leadingSkillTagIndices(moved)], [0]);

  // R1-3: standalone `/side` line (even after leading blank paragraphs or hardBreaks) returns null
  const multilineSide: DocNode = {
    type: "doc",
    content: [
      { type: "paragraph", content: [{ type: "text", text: "/side" }] },
      { type: "paragraph", content: [{ type: "text", text: "/fo" }] },
    ],
  };
  assert.equal(leadingCommandZone(multilineSide), null);
  assert.equal(moveSkillTagsToLeading(multilineSide, new Set([0])), null);

  const blankThenMultilineSide: DocNode = {
    type: "doc",
    content: [
      { type: "paragraph" },
      { type: "paragraph", content: [{ type: "text", text: "/side" }] },
      { type: "paragraph", content: [{ type: "text", text: "/fo" }] },
    ],
  };
  assert.equal(leadingCommandZone(blankThenMultilineSide), null);
  assert.equal(moveSkillTagsToLeading(blankThenMultilineSide, new Set([0])), null);

  const blankThenInlineSide: DocNode = {
    type: "doc",
    content: [{ type: "paragraph" }, { type: "paragraph", content: [{ type: "text", text: "/side hello /fo" }] }],
  };
  // Blank paragraph size is 2, second paragraph opens at 2 -> contentStart=3, "/side " len=6 -> insertPos=9
  assert.deepEqual(leadingCommandZone(blankThenInlineSide), {
    insertPos: 9,
    needsLeadingSpace: false,
    hasFollowingBody: true,
  });

  const hardBreakThenStandaloneSide: DocNode = {
    type: "doc",
    content: [
      {
        type: "paragraph",
        content: [
          { type: "hardBreak" },
          { type: "text", text: "/side" },
          { type: "hardBreak" },
          { type: "text", text: "/fo" },
        ],
      },
    ],
  };
  assert.equal(leadingCommandZone(hardBreakThenStandaloneSide), null);

  // R2-1: leading space before `/foo` disqualifies it from leadingSkillTagIndices, and moveSkillTagsToLeading strips orphaned space to column 0
  const spacedLeading: DocNode = {
    type: "doc",
    content: [{ type: "paragraph", content: [{ type: "text", text: " " }, foo, { type: "text", text: " hello" }] }],
  };
  assert.deepEqual([...leadingSkillTagIndices(spacedLeading)], []);
  const fixed = moveSkillTagsToLeading(spacedLeading, new Set([0]));
  assert.ok(fixed);
  assert.equal(messageText(fixed), "/foo hello");
  assert.deepEqual([...leadingSkillTagIndices(fixed)], [0]);

  // R3-1: moveSkillTagsToLeading preserves independent body indentation (e.g. 4-space indented Markdown code)
  const indentedCodeWithTrailingSkill: DocNode = {
    type: "doc",
    content: [{ type: "paragraph", content: [{ type: "text", text: "    code " }, foo] }],
  };
  const movedIndented = moveSkillTagsToLeading(indentedCodeWithTrailingSkill, new Set([0]));
  assert.ok(movedIndented);
  assert.equal(messageText(movedIndented), "/foo     code ");
  assert.deepEqual([...leadingSkillTagIndices(movedIndented)], [0]);

  // Multiline indented code followed by trailing skill on paragraph 2 preserves all 4 leading spaces
  const multilineIndented: DocNode = {
    type: "doc",
    content: [
      { type: "paragraph", content: [{ type: "text", text: "    code" }] },
      { type: "paragraph", content: [foo] },
    ],
  };
  const movedMultiline = moveSkillTagsToLeading(multilineIndented, new Set([0]));
  assert.ok(movedMultiline);
  assert.equal(messageText(movedMultiline), "/foo     code\n");

  // Moving a tag adjacent to text without a preceding space does not glue words together
  const noLeadingSpaceTag: DocNode = {
    type: "doc",
    content: [{ type: "paragraph", content: [{ type: "text", text: "hello" }, foo, { type: "text", text: " world" }] }],
  };
  const movedAdjacent = moveSkillTagsToLeading(noLeadingSpaceTag, new Set([0]));
  assert.ok(movedAdjacent);
  assert.equal(messageText(movedAdjacent), "/foo hello world");

  // R1-3: full-width space and CRLF after `/side` stay rejected (never moved ahead of `/side`)
  const fullWidthSide: DocNode = {
    type: "doc",
    content: [
      { type: "paragraph", content: [{ type: "text", text: "/side\u3000" }] },
      { type: "paragraph", content: [foo] },
    ],
  };
  assert.equal(leadingCommandZone(fullWidthSide), null);
  assert.equal(moveSkillTagsToLeading(fullWidthSide, new Set([0])), null);

  const crlfSide: DocNode = {
    type: "doc",
    content: [{ type: "paragraph", content: [{ type: "text", text: "/side\r\n" }, foo] }],
  };
  assert.equal(leadingCommandZone(crlfSide), null);
  assert.equal(moveSkillTagsToLeading(crlfSide, new Set([0])), null);

  const leadingCrlfSide: DocNode = {
    type: "doc",
    content: [{ type: "paragraph", content: [{ type: "text", text: "\r\n/side hello " }, foo] }],
  };
  assert.equal(leadingCommandZone(leadingCrlfSide), null);
  assert.equal(moveSkillTagsToLeading(leadingCrlfSide, new Set([0])), null);

  // R3-2: moving a leading-space skill ahead of body `/side` must NOT promote body `/side` into side-chat routing
  const bodySideAfterSpacedSkill: DocNode = {
    type: "doc",
    content: [
      { type: "paragraph", content: [{ type: "text", text: " " }, foo, { type: "text", text: " /side hello" }] },
    ],
  };
  assert.equal(parseSideCommandParts(messageText(bodySideAfterSpacedSkill)), null);
  const movedBodySide = moveSkillTagsToLeading(bodySideAfterSpacedSkill, new Set([0]));
  assert.ok(movedBodySide);
  assert.equal(messageText(movedBodySide), "/foo /side hello");
  assert.equal(parseSideCommandParts(messageText(movedBodySide)), null);

  // R4-1: full-width space first paragraph is NOT stripped by serializeMessage, so paragraph 2 `/foo` must NOT pass
  // leadingSkillTagIndices; moving `/foo` places it at column 0 of the sent text; Unicode-blank before `/side` stays null.
  const fullWidthBlankThenSkill: DocNode = {
    type: "doc",
    content: [
      { type: "paragraph", content: [{ type: "text", text: "\u3000" }] },
      { type: "paragraph", content: [foo] },
    ],
  };
  assert.deepEqual([...leadingSkillTagIndices(fullWidthBlankThenSkill)], []);
  const movedFromFullWidth = moveSkillTagsToLeading(fullWidthBlankThenSkill, new Set([0]));
  assert.ok(movedFromFullWidth);
  assert.deepEqual([...leadingSkillTagIndices(movedFromFullWidth)], [0]);
  const serializedMoved = serializeMessage(movedFromFullWidth);
  assert.equal(serializedMoved.text, "/foo");
  assert.equal(serializedMoved.skills[0]?.start, 0);
  assert.equal(serializedMoved.skills[0]?.end, 4);

  const fullWidthBlankThenSide: DocNode = {
    type: "doc",
    content: [
      { type: "paragraph", content: [{ type: "text", text: "\u3000" }] },
      { type: "paragraph", content: [{ type: "text", text: "/side hello " }, foo] },
    ],
  };
  assert.equal(leadingCommandZone(fullWidthBlankThenSide), null);
  assert.equal(moveSkillTagsToLeading(fullWidthBlankThenSide, new Set([0])), null);
});

test("V1 & R1-11: serializeMessage preserves token boundaries around adjacent skill tags/text and reports skillTagCount", () => {
  const quickNote = tagNode({
    kind: "skill",
    text: "/quick-note",
    label: "quick-note",
    detail: "Demo",
    skillName: "quick-note",
    skillKind: "skill",
    skillProvider: "antigravity",
  });
  const localDemo = tagNode({
    kind: "skill",
    text: "/local-demo",
    label: "local-demo",
    detail: "Demo",
    skillName: "local-demo",
    skillKind: "skill",
    skillProvider: "antigravity",
  });
  const aaa = tagNode({
    kind: "skill",
    text: "/aaa",
    label: "aaa",
    detail: "",
    skillName: "aaa",
    skillKind: "skill",
    skillProvider: "antigravity",
  });
  const ext = tagNode({
    kind: "skill",
    text: "@.agents/skills/yunxiao-publish/SKILL.md",
    label: "yunxiao-publish",
    detail: "",
    skillName: "yunxiao-publish",
    skillKind: "skillFile",
    skillPath: ".agents/skills/yunxiao-publish/SKILL.md",
    skillProvider: "antigravity",
  });
  const codexA = tagNode({
    kind: "skill",
    text: "$emil-design-eng",
    label: "emil-design-eng",
    detail: "",
    skillName: "emil-design-eng",
    skillKind: "skill",
    skillProvider: "codex",
  });

  // 1. Two adjacent Antigravity native skill tags (separator deleted in editor) serialize with a clean space
  const adjacentNative: DocNode = {
    type: "doc",
    content: [{ type: "paragraph", content: [quickNote, localDemo, { type: "text", text: " 检查" }] }],
  };
  const s1 = serializeMessage(adjacentNative);
  assert.equal(s1.text, "/quick-note /local-demo 检查");
  assert.equal(messageText(adjacentNative), "/quick-note /local-demo 检查");
  assert.equal(s1.skillTagCount, 2);
  assert.deepEqual(
    s1.skills.map((m) => [m.start, m.end, s1.text.slice(m.start, m.end)]),
    [
      [0, 11, "/quick-note"],
      [12, 23, "/local-demo"],
    ],
  );

  // 2. Native skill tag directly adjacent to plain text never merges into `/aaaabc`
  const gluedText: DocNode = {
    type: "doc",
    content: [{ type: "paragraph", content: [aaa, { type: "text", text: "abc" }] }],
  };
  const s2 = serializeMessage(gluedText);
  assert.equal(s2.text, "/aaa abc");
  assert.equal(s2.skills[0]?.start, 0);
  assert.equal(s2.skills[0]?.end, 4);

  // 3. External skillFile tag adjacent to text separates cleanly on both sides
  const gluedFile: DocNode = {
    type: "doc",
    content: [{ type: "paragraph", content: [{ type: "text", text: "检查" }, ext, { type: "text", text: "步骤" }] }],
  };
  const s3 = serializeMessage(gluedFile);
  assert.equal(s3.text, "检查 @.agents/skills/yunxiao-publish/SKILL.md 步骤");
  assert.equal(s3.text.slice(s3.skills[0]!.start, s3.skills[0]!.end), "@.agents/skills/yunxiao-publish/SKILL.md");

  // 4. Codex `$name` adjacent to another tag or word separates, while keeping natural CJK sentence punctuation
  const adjacentCodex: DocNode = {
    type: "doc",
    content: [{ type: "paragraph", content: [codexA, codexA, { type: "text", text: "。" }] }],
  };
  const s4 = serializeMessage(adjacentCodex);
  assert.equal(s4.text, "$emil-design-eng $emil-design-eng。");
  assert.equal(s4.skills.length, 2);
  assert.equal(s4.text.slice(s4.skills[1]!.start, s4.skills[1]!.end), "$emil-design-eng");

  // 5. Hand-typed plain text (no explicit skill tags) stays 100% untouched
  const handTyped: DocNode = {
    type: "doc",
    content: [{ type: "paragraph", content: [{ type: "text", text: "/quick-note/local-demo /aaaabc" }] }],
  };
  const s5 = serializeMessage(handTyped);
  assert.equal(s5.text, "/quick-note/local-demo /aaaabc");
  assert.deepEqual(s5.skills, []);
  assert.equal(s5.skillTagCount, 0);

  // 6. R1-11: 65 skill tags report skillTagCount = 65 so callers can block instead of silently truncating
  const manyDoc: DocNode = {
    type: "doc",
    content: [{ type: "paragraph", content: Array.from({ length: 65 }, () => codexA) }],
  };
  assert.equal(countSkillTags(manyDoc), 65);
  const s6 = serializeMessage(manyDoc);
  assert.equal(s6.skillTagCount, 65);
  assert.equal(s6.skills.length, 64);

  // 7. R2-3: `/side` and `/btw` directly adjacent to an explicit skill tag (separator deleted in editor)
  // still recognize the routing prefix, leading command zone, serialization, and shifted side-chat spans.
  const adjacentSide: DocNode = {
    type: "doc",
    content: [
      { type: "paragraph", content: [{ type: "text", text: "/side" }, quickNote, { type: "text", text: " 正文" }] },
    ],
  };
  assert.deepEqual([...leadingSkillTagIndices(adjacentSide)], [0]);
  assert.deepEqual(leadingCommandZone(adjacentSide), {
    insertPos: 8,
    needsLeadingSpace: false,
    hasFollowingBody: true,
  });
  const sSide = serializeMessage(adjacentSide);
  assert.equal(sSide.text, "/side /quick-note 正文");
  assert.equal(sSide.skills[0]?.start, 6);
  assert.equal(sSide.skills[0]?.end, 17);

  const adjacentBtw: DocNode = {
    type: "doc",
    content: [
      {
        type: "paragraph",
        content: [{ type: "text", text: "/btw" }, quickNote, localDemo, { type: "text", text: "检查" }],
      },
    ],
  };
  assert.deepEqual([...leadingSkillTagIndices(adjacentBtw)], [0, 1]);
  const sBtw = serializeMessage(adjacentBtw);
  assert.equal(sBtw.text, "/btw /quick-note /local-demo 检查");
  assert.deepEqual(
    sBtw.skills.map((m) => [m.start, m.end, sBtw.text.slice(m.start, m.end)]),
    [
      [5, 16, "/quick-note"],
      [17, 28, "/local-demo"],
    ],
  );
  const movedAdjacentSide = moveSkillTagsToLeading(
    {
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [{ type: "text", text: "/side" }, quickNote, { type: "text", text: " 检查 " }, localDemo],
        },
      ],
    },
    new Set([1]),
  );
  assert.ok(movedAdjacentSide);
  assert.equal(serializeMessage(movedAdjacentSide).text, "/side /quick-note /local-demo 检查");
  assert.deepEqual([...leadingSkillTagIndices(movedAdjacentSide)], [0, 1]);
});
