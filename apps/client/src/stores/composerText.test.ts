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
  atModelEntries,
  atModelEntriesResult,
  browseHistory,
  carrySelection,
  countSkillTags,
  type DocNode,
  entryGroup,
  fileEntries,
  filterEntries,
  filterMenuEntries,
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
  serializeMessage,
  shouldTriggerAt,
  skillEntries,
  sliceSkillMentions,
  slashEntries,
  sourceDoc,
  sucoEntries,
  tagNode,
  threadTags,
  turnOverrideFor,
  withMentionEffort,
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
    sucoEntries([], selection("m1", null), { inConversation: true, sideSupported: false }).map((e) => e.label),
    ["/goal", "/compact", "/clear", "/fork"],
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

test("the / menu has Suco's commands, provider commands only at the start, then canonical $name skills", () => {
  const suco = sucoEntries(MODELS.slice(0, 1), selection("m1", null));
  const labels = (atStart: boolean) => slashEntries(COMMANDS, { atStart, suco }).map((e) => e.label);
  assert.deepEqual(labels(true), ["/model Haiku", "/fast", "/goal", "/review", "$deploy"]);
  // `/goal` is the whole message: only at its start.
  assert.deepEqual(labels(false), ["/model Haiku", "/fast", "$deploy"]);
  assert.deepEqual(
    skillEntries(COMMANDS).map((e) => e.label),
    ["$deploy"],
  );
  // Provider's own `/goal` is Suco's for all providers: listed once, as Suco's.
  assert.deepEqual(
    slashEntries([native("goal", "command")], { atStart: true, suco }).map((e) => e.label),
    ["/model Haiku", "/fast", "/goal"],
  );
  assert.deepEqual(
    slashEntries(null, { atStart: true, suco: [] }).map((e) => e.label),
    [],
  );
});

test("in the middle of a message, commands that work only at the start stay out, however the list reads", () => {
  const onlyCommands = [native("compact", "command"), native("model", "command")];
  assert.deepEqual(
    slashEntries(onlyCommands, { atStart: false, suco: [] }).map((e) => e.label),
    [],
  );
});

test("a skill's row shows its argument hint; picking it writes only the canonical $name skill", () => {
  const [skill] = slashEntries([{ ...native("deploy", "skill"), argumentHint: "<env>" }], {
    atStart: false,
    suco: [],
  });
  assert.ok(skill?.kind === "tag");
  assert.deepEqual([skill.label, skill.tag.text], ["$deploy <env>", "$deploy"]);
});

test("with nothing typed, a long list keeps some of every group: many commands do not hide the skills", () => {
  const many = [
    ...Array.from({ length: 60 }, (_, i) => native(`cmd${i}`, "command")),
    ...Array.from({ length: 40 }, (_, i) => native(`skill${i}`, "skill")),
  ];
  const shown = filterEntries(slashEntries(many, { atStart: true, suco: [] }), "");
  assert.equal(shown.length, 50);
  assert.deepEqual(
    [shown.filter((e) => entryGroup(e) === "原生命令").length, shown.filter((e) => entryGroup(e) === "Skills").length],
    [25, 25],
  );
  assert.deepEqual(
    [shown[0]!.label, shown[25]!.label],
    ["/cmd0", "$skill0"],
    "groups stay in order, each from its top",
  );
  const few = slashEntries(COMMANDS, { atStart: true, suco: [] });
  assert.deepEqual(filterEntries(few, ""), few);
});

test("skill prefixes outrank shorter word and substring matches before the menu limit on both $ and /", () => {
  const commands = [
    ...Array.from({ length: 60 }, (_, i) => native(`lark-${i}`, "skill")),
    native("review-agent", "skill"),
    native("animated-tutorial", "skill"),
  ];
  const skillOnly = skillEntries(commands);
  assert.equal(filterEntries(skillOnly, "")[0]?.label, "$lark-0");
  const dollarMatches = filterEntries(skillOnly, "a");
  assert.equal(dollarMatches.length, 50);
  assert.deepEqual(
    dollarMatches.slice(0, 3).map((e) => e.label),
    ["$animated-tutorial", "$review-agent", "$lark-0"],
  );

  // Adding Suco commands on `/` must keep `$animated-tutorial` ranked first before truncation.
  const suco = sucoEntries(MODELS, selection("m1", null), { inConversation: true });
  const slashMatches = filterEntries(slashEntries(commands, { atStart: false, suco }), "a");
  assert.equal(slashMatches.length, 50);
  assert.equal(slashMatches[0]?.label, "$animated-tutorial");
  assert.deepEqual(
    slashMatches
      .filter((e) => e.kind === "tag" && e.tag.kind === "skill")
      .slice(0, 3)
      .map((e) => e.label),
    ["$animated-tutorial", "$review-agent", "$lark-0"],
  );
});

test("mixed / and $ menus rank skills identically and ignore unmatched sibling commands", () => {
  const names = [
    "vercel:routing-middleware",
    "animation-performance",
    "vercel:runtime-cache",
    "ez-admin-new-module",
    "code-simplify",
    "impeccable",
    "imagegen",
    "animate",
  ];
  const expected = [
    "$imagegen",
    "$impeccable",
    "$animate",
    "$code-simplify",
    "$vercel:runtime-cache",
    "$animation-performance",
    "$ez-admin-new-module",
    "$vercel:routing-middleware",
  ];
  const commands = [native("review", "command"), ...names.map((name) => native(name, "skill"))];
  const suco = sucoEntries(
    [{ ...MODELS[0]!, id: "gpt-6.3-astra", label: "GPT-6.3-Astra" }],
    selection("gpt-6.3-astra", null),
    { inConversation: true },
  );

  assert.deepEqual(
    filterEntries(skillEntries(commands), "im").map((e) => e.label),
    expected,
  );
  assert.deepEqual(
    filterEntries(slashEntries(commands, { atStart: false, suco }), "im").map((e) => e.label),
    expected,
  );
  assert.deepEqual(
    filterEntries(slashEntries(commands, { atStart: true, suco }), "im").map((e) => e.label),
    expected,
  );

  // Invariant: adding an unmatched entry (`/clear`) never flips the relative order of matched skills.
  const pair = skillEntries([native("animate", "skill"), native("imagegen", "skill")]);
  const clear = sucoEntries([], selection("m1", null), { inConversation: true }).find((e) => e.label === "/clear")!;
  assert.deepEqual(
    filterEntries(pair, "im").map((e) => e.label),
    ["$imagegen", "$animate"],
  );
  assert.deepEqual(
    filterEntries([clear, ...pair], "im").map((e) => e.label),
    ["$imagegen", "$animate"],
  );
});

test("skill and native command search ranks canonical names, keeping argument hints display-only", () => {
  const commands = [
    ...["a-t", "cat", "cat:atlas", "attribution", "atom"].map((name) => native(name, "skill")),
    { ...native("at", "skill"), argumentHint: "<target>" },
    { ...native("run", "skill"), argumentHint: "<at>" },
    { ...native("check", "command"), argumentHint: "<at>" },
  ];
  assert.deepEqual(
    filterEntries(skillEntries(commands), "AT").map((e) => e.label),
    ["$at <target>", "$atom", "$attribution", "$cat:atlas", "$cat", "$a-t"],
  );
  assert.deepEqual(
    filterEntries(slashEntries(commands, { atStart: true, suco: [] }), "AT").map((e) => e.label),
    ["$at <target>", "$atom", "$attribution", "$cat:atlas", "$cat", "$a-t"],
  );
});

test("suco commands search prefix-stripped strings and rank naturally alongside skills", () => {
  const models: ModelInfo[] = [
    {
      id: "gpt-6.3-astra",
      label: "GPT-6.3-Astra",
      efforts: [],
      defaultEffort: null,
      speeds: [tier("fast", true), tier("turbo", true)],
      isDefault: true,
    },
  ];
  const suco = sucoEntries(models, selection("gpt-6.3-astra", "fast"), { inConversation: true, goal: true });
  const commands = [native("gpt-helper", "skill"), native("inspect-memory", "skill"), native("tiny-arm", "skill")];
  const mixed = slashEntries(commands, { atStart: true, suco });

  assert.deepEqual(
    filterEntries(mixed, "gpt").map((e) => e.label),
    ["$gpt-helper", "/model GPT-6.3-Astra"],
  );
  assert.deepEqual(
    filterEntries(mixed, "clear").map((e) => e.label),
    ["/clear", "/goal clear"],
  );
  assert.deepEqual(
    filterEntries(mixed, "modelgpt").map((e) => e.label),
    ["/model GPT-6.3-Astra"],
  );
  assert.deepEqual(
    filterEntries(mixed, "turbo").map((e) => e.label),
    ["/fast turbo"],
  );
  // Within subsequence tier, acronym word-start matches outrank shorter scattered letters.
  assert.deepEqual(
    filterEntries(mixed, "im").map((e) => e.label),
    ["$inspect-memory", "$tiny-arm"],
  );
  // Explicit `$` sigil in `/` narrows to skills in original order (or ranks skills with the remaining needle).
  assert.deepEqual(
    filterEntries(mixed, "$").map((e) => e.label),
    ["$gpt-helper", "$inspect-memory", "$tiny-arm"],
  );
  assert.deepEqual(
    filterEntries(mixed, "$gpt").map((e) => e.label),
    ["$gpt-helper"],
  );
});

test("filterMenuEntries reports exact truncation at 49, 50, and 51 items and preserves duplicate-skill order", () => {
  const make = (n: number) => skillEntries(Array.from({ length: n }, (_, i) => native(`item-${i}`, "skill")));
  assert.equal(filterMenuEntries(make(49), "").truncated, false);
  assert.equal(filterMenuEntries(make(50), "").truncated, false);
  assert.equal(filterMenuEntries(make(51), "").truncated, true);
  assert.equal(filterMenuEntries(make(49), "item").truncated, false);
  assert.equal(filterMenuEntries(make(50), "item").truncated, false);
  assert.equal(filterMenuEntries(make(51), "item").truncated, true);
  assert.equal(filterMenuEntries(make(51), "item").entries.length, 50);

  // Non-positive limits always return an empty slice and report truncation only when at least one item matched.
  assert.deepEqual(filterMenuEntries(make(5), "", 0), { entries: [], truncated: true });
  assert.deepEqual(filterMenuEntries(make(5), "", -1), { entries: [], truncated: true });
  assert.deepEqual(filterMenuEntries(make(5), "item", 0), { entries: [], truncated: true });
  assert.deepEqual(filterMenuEntries(make(5), "item", -1), { entries: [], truncated: true });
  assert.deepEqual(filterMenuEntries(make(5), "zz", 0), { entries: [], truncated: false });
  assert.deepEqual(filterMenuEntries(make(5), "zz", -1), { entries: [], truncated: false });

  const dupes = skillEntries([
    { ...native("deploy", "skill", "project"), identity: "file:proj" },
    { ...native("deploy", "skill", "user"), identity: "file:user" },
  ]);
  assert.deepEqual(
    filterEntries(dupes, "dep").map((e) => e.key),
    ["skill:deploy:file:proj", "skill:deploy:file:user"],
  );
});

test("entries filter by what was typed", () => {
  const entries = slashEntries(COMMANDS, { atStart: true, suco: [] });
  assert.deepEqual(
    filterEntries(entries, "dp").map((e) => e.label),
    ["$deploy"],
  );
});

const groups = () => slashEntries(COMMANDS, { atStart: true, suco: [] }).map(entryGroup);

test("menu groups: native commands, then skills", () => {
  assert.deepEqual(groups(), ["原生命令", "Skills"]);
  const [file] = fileEntries(["a.ts"]);
  assert.equal(entryGroup(file!), "文件");
});

test("a message writes each tag out, with paragraphs and line breaks as new lines", () => {
  const [file] = fileEntries(["src/host.ts"]);
  const skill = slashEntries(COMMANDS, { atStart: false, suco: [] }).at(-1);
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

test("pasted session links preserve adjacent targets and nested titles without @", () => {
  const raw = "读「评审「草案」」" + threadReference("a") + "「接口」" + threadReference("b");
  const doc = sourceDoc(messageHoles(raw, ["a", "b"], () => ""));
  assert.deepEqual(threadTags(doc), ["a", "b"]);
  assert.equal(messageText(doc), raw);
  assert.equal(shownText(raw, threadTags(doc)), "读「评审「草案」」「接口」");
  assert.deepEqual(threadTags(sourceDoc(messageHoles(raw, [], () => ""))), []);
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
  // A single @ locked to reply goes straight to it, following its own default regardless of the main effort.
  assert.deepEqual(go(picked(luna("reply"))), {
    model: { provider: "codex", model: "gpt-6-luna", effort: null, speed: null, ultracode: false },
    conflict: false,
  });
  const tagged = withMentionMode(withMentionEffort(luna(null), "low"), "reply");
  assert.equal(go(picked(tagged)).model?.effort, "low");
  assert.equal(withMentionEffort(tagged, null), luna("reply"));
  const ownLuna = { ...OWN, provider: "codex", model: "gpt-6-luna" };
  assert.deepEqual(oneTurnModel(ownLuna, null, tagged, [tagged], catalog).model, { ...ownLuna, effort: "low" });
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
  assert.deepEqual(go(picked(sol("reply")), { ...set, effort: "high" }), { model: set, conflict: false });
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

test("long skill metadata ends on a Unicode boundary without affecting the message", () => {
  const prefix = "a".repeat(1023);
  const tag = tagNode({ kind: "skill", text: "$deploy", label: "deploy", skillName: "deploy", detail: prefix + "🚀" });
  const msg = serializeMessage({ type: "doc", content: [{ type: "paragraph", content: [tag] }] });
  assert.equal(msg.text, "$deploy");
  assert.equal(msg.skills[0]?.description, prefix);
});

test("serializeMessage tracks exact UTF-16 canonical $name skill spans with emoji, leading blank lines, and ignores hand-typed $name", () => {
  const fileIdA = `file:${"a".repeat(32)}`;
  const fileIdB = `file:${"b".repeat(32)}`;
  const skillTag = tagNode({
    kind: "skill",
    text: "$deploy",
    label: "deploy",
    detail: "Deploy app",
    skillName: "deploy",
    skillSource: "repo",
    skillIdentity: fileIdA,
  });
  const secondTag = tagNode({
    kind: "skill",
    text: "$link",
    label: "link",
    detail: "Linked skill",
    skillName: "link",
    skillSource: "project",
    skillIdentity: fileIdB,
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
          secondTag,
          { type: "text", text: "   " },
        ],
      },
    ],
  };
  const { text, skills } = serializeMessage(doc);
  assert.equal(text, "🚀 $deploy vs $handtyped and $link");
  assert.equal(skills.length, 2, "hand-typed $handtyped must not produce a skill mention");
  assert.equal(text.slice(skills[0]!.start, skills[0]!.end), "$deploy");
  assert.equal(skills[0]!.name, "deploy");
  assert.equal(skills[0]!.description, "Deploy app");
  assert.equal(skills[0]!.identity, fileIdA);
  assert.equal(text.slice(skills[1]!.start, skills[1]!.end), "$link");
  assert.equal(skills[1]!.source, "project");
  assert.equal(skills[1]!.identity, fileIdB);

  // messageHoles restores persisted skills (including legacy `/name` or `@.../SKILL.md` syntax) as canonical `$name` tags
  const restored = sourceDoc(
    messageHoles(
      text,
      [],
      () => "Codex",
      () => undefined,
      skills,
    ),
  );
  const reserialized = serializeMessage(restored);
  assert.deepEqual(reserialized, { text, skills, skillTagCount: 2 });

  const legacyRestored = sourceDoc(
    messageHoles(
      "/deploy and @.agents/skills/link/SKILL.md",
      [],
      () => "Antigravity",
      () => undefined,
      [
        { start: 0, end: 7, name: "deploy", identity: fileIdA, source: "project", description: "Deploy app" },
        { start: 12, end: 41, name: "link", identity: fileIdB, source: "project", description: "Linked skill" },
      ],
    ),
  );
  const legacyReserialized = serializeMessage(legacyRestored);
  assert.equal(legacyReserialized.text, "$deploy and $link");
  assert.equal(legacyReserialized.skills.length, 2);
});

test("serializeMessage keeps identity and sliceSkillMentions shifts /side $foo cleanly", async () => {
  const { parseSideCommandParts } = await import("./sideChat.ts");
  const id = `file:${"a".repeat(32)}`;
  const foo = tagNode({
    kind: "skill",
    text: "$foo",
    label: "foo",
    detail: "Foo",
    skillName: "foo",
    skillSource: "project",
    skillIdentity: id,
  });

  const sideLeading: DocNode = {
    type: "doc",
    content: [{ type: "paragraph", content: [{ type: "text", text: "/side " }, foo, { type: "text", text: " hi" }] }],
  };
  const serialized = serializeMessage(sideLeading);
  assert.equal(serialized.text, "/side $foo hi");
  assert.equal(serialized.skills[0]?.identity, id);
  assert.equal(serialized.skills[0]?.source, "project");

  const parts = parseSideCommandParts(serialized.text);
  assert.deepEqual(parts, { question: "$foo hi", offset: 6 });
  const shifted = sliceSkillMentions(parts!.question, serialized.skills, parts!.offset);
  assert.equal(shifted.length, 1);
  assert.equal(shifted[0]?.start, 0);
  assert.equal(shifted[0]?.end, 4);
  assert.equal(parts!.question.slice(shifted[0]!.start, shifted[0]!.end), "$foo");
});

test("V1 & R1-11: serializeMessage preserves token boundaries around adjacent skill tags/text and reports skillTagCount", () => {
  const quickNote = tagNode({
    kind: "skill",
    text: "$quick-note",
    label: "quick-note",
    detail: "Demo",
    skillName: "quick-note",
  });
  const localDemo = tagNode({
    kind: "skill",
    text: "$local-demo",
    label: "local-demo",
    detail: "Demo",
    skillName: "local-demo",
  });
  const aaa = tagNode({
    kind: "skill",
    text: "$aaa",
    label: "aaa",
    detail: "",
    skillName: "aaa",
  });
  const codexA = tagNode({
    kind: "skill",
    text: "$emil-design-eng",
    label: "emil-design-eng",
    detail: "",
    skillName: "emil-design-eng",
  });

  // 1. Two adjacent skill tags (separator deleted in editor) serialize with a clean space
  const adjacentNative: DocNode = {
    type: "doc",
    content: [{ type: "paragraph", content: [quickNote, localDemo, { type: "text", text: " 检查" }] }],
  };
  const s1 = serializeMessage(adjacentNative);
  assert.equal(s1.text, "$quick-note $local-demo 检查");
  assert.equal(messageText(adjacentNative), "$quick-note $local-demo 检查");
  assert.equal(s1.skillTagCount, 2);
  assert.deepEqual(
    s1.skills.map((m) => [m.start, m.end, s1.text.slice(m.start, m.end)]),
    [
      [0, 11, "$quick-note"],
      [12, 23, "$local-demo"],
    ],
  );

  // 2. Skill tag directly adjacent to plain text never merges into `$aaaabc`
  const gluedText: DocNode = {
    type: "doc",
    content: [{ type: "paragraph", content: [aaa, { type: "text", text: "abc" }] }],
  };
  const s2 = serializeMessage(gluedText);
  assert.equal(s2.text, "$aaa abc");
  assert.equal(s2.skills[0]?.start, 0);
  assert.equal(s2.skills[0]?.end, 4);

  // 3. Adjacent `$name` tags separate while keeping natural CJK sentence punctuation
  const adjacentCodex: DocNode = {
    type: "doc",
    content: [{ type: "paragraph", content: [codexA, codexA, { type: "text", text: "。" }] }],
  };
  const s4 = serializeMessage(adjacentCodex);
  assert.equal(s4.text, "$emil-design-eng $emil-design-eng。");
  assert.equal(s4.skills.length, 2);
  assert.equal(s4.text.slice(s4.skills[1]!.start, s4.skills[1]!.end), "$emil-design-eng");

  // 4. Hand-typed plain text (no explicit skill tags) stays 100% untouched
  const handTyped: DocNode = {
    type: "doc",
    content: [{ type: "paragraph", content: [{ type: "text", text: "$quick-note$local-demo $aaaabc" }] }],
  };
  const s5 = serializeMessage(handTyped);
  assert.equal(s5.text, "$quick-note$local-demo $aaaabc");
  assert.deepEqual(s5.skills, []);
  assert.equal(s5.skillTagCount, 0);

  // 5. R1-11: 65 skill tags report skillTagCount = 65 so callers can block instead of silently truncating
  const manyDoc: DocNode = {
    type: "doc",
    content: [{ type: "paragraph", content: Array.from({ length: 65 }, () => codexA) }],
  };
  assert.equal(countSkillTags(manyDoc), 65);
  const s6 = serializeMessage(manyDoc);
  assert.equal(s6.skillTagCount, 65);
  assert.equal(s6.skills.length, 64);

  // 6. `/side` and `/btw` directly adjacent to an explicit skill tag serialize with clean spacing
  const adjacentSide: DocNode = {
    type: "doc",
    content: [
      { type: "paragraph", content: [{ type: "text", text: "/side" }, quickNote, { type: "text", text: " 正文" }] },
    ],
  };
  const sSide = serializeMessage(adjacentSide);
  assert.equal(sSide.text, "/side $quick-note 正文");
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
  const sBtw = serializeMessage(adjacentBtw);
  assert.equal(sBtw.text, "/btw $quick-note $local-demo 检查");
  assert.deepEqual(
    sBtw.skills.map((m) => [m.start, m.end, sBtw.text.slice(m.start, m.end)]),
    [
      [5, 16, "$quick-note"],
      [17, 28, "$local-demo"],
    ],
  );
});

test("R1-8: historical v37 @.../a..b/SKILL.md message restores into a Skill chip and detects partial skill loss on overlap", () => {
  const legacyText = "check @.agents/skills/a..b/SKILL.md now";
  const legacySkills = [{ start: 6, end: 35, name: "ab", source: "project" }];
  const restored = messageHoles(legacyText, [], () => "", undefined, legacySkills);
  assert.equal(restored.tags.length, 1);
  assert.equal(restored.tags[0]?.attrs?.kind, "skill");
  assert.equal(restored.tags[0]?.attrs?.label, "ab");
  const doc = sourceDoc(restored);
  const reserialized = serializeMessage(doc);
  assert.equal(reserialized.text, "check $ab now");
  assert.deepEqual(
    reserialized.skills.map((m) => [m.start, m.end, m.name]),
    [[6, 9, "ab"]],
  );

  // Multi-skill historical body where the first skill overlaps a model tag and is dropped during restoration:
  const overlapText = `@.agents/skills/a..b/SKILL.md ${modelMention("codex", "gpt-6-luna")} @.agents/skills/second/SKILL.md`;
  const firstEnd = "@.agents/skills/a..b/SKILL.md".length;
  const secondStart = overlapText.indexOf("@.agents/skills/second/SKILL.md");
  const overlapSkills = [
    { start: 0, end: firstEnd, name: "ab", source: "project" },
    { start: secondStart, end: overlapText.length, name: "second", source: "project" },
  ];
  const partialRestored = messageHoles(overlapText, [], () => "Codex", undefined, overlapSkills);
  const partialSerialized = serializeMessage(sourceDoc(partialRestored));
  assert.equal(partialSerialized.skills.length, 1);
});

const makeModel = (id: string, label: string): ModelInfo => ({
  id,
  label,
  efforts: [],
  defaultEffort: null,
  speeds: [],
  isDefault: false,
});

const MULTI_PROVIDER_MODELS = modelEntries([
  {
    provider: "claude",
    name: "Claude",
    models: [
      makeModel("claude-1", "Opus 4.6"),
      makeModel("claude-2", "Sonnet 4.6"),
      makeModel("claude-3", "Haiku 4.5"),
      makeModel("claude-4", "Opus 4.6 (1M)"),
    ],
  },
  {
    provider: "codex",
    name: "Codex",
    models: [
      makeModel("gpt-1", "GPT-6.1-Sol"),
      makeModel("gpt-2", "GPT-6.1-Luna"),
      makeModel("gpt-3", "GPT-6.1-Nova"),
      makeModel("gpt-4", "GPT-6.1 Terra"),
      makeModel("gpt-5", "GPT-6.2-Apex"),
    ],
  },
  {
    provider: "antigravity",
    name: "Antigravity",
    models: [
      makeModel("gemini-1", "Gemini 4 Neon"),
      makeModel("gemini-2", "Gemini 4 Carbon"),
      makeModel("gemini-3", "Gemini 4 Argon"),
      makeModel("gemini-4", "Gemini 4 Hydrogen"),
    ],
  },
]);

test("atModelEntries prioritizes available favorites in order without duplicates and tops each provider up to 3", () => {
  const favorites = [
    { provider: "codex" as const, model: "gpt-4" }, // 4th codex model — would be truncated without favorite priority
    { provider: "antigravity" as const, model: "gemini-4" }, // 4th antigravity model
    { provider: "codex" as const, model: "gpt-1" }, // 1st codex model
  ];
  const entries = atModelEntries(MULTI_PROVIDER_MODELS, favorites, "");
  assert.deepEqual(
    entries.map((e) => e.key),
    [
      // Favorites first in exact favorite order
      "model:codex:gpt-4",
      "model:antigravity:gemini-4",
      "model:codex:gpt-1",
      // Non-favorites top each provider up to 3 (counting favorites already shown)
      "model:claude:claude-1",
      "model:claude:claude-2",
      "model:claude:claude-3",
      "model:codex:gpt-2", // codex already has 2 favorites -> only 1 non-favorite added
      "model:antigravity:gemini-1", // antigravity has 1 favorite -> 2 non-favorites added
      "model:antigravity:gemini-2",
    ],
  );
  // Every entry is unique
  assert.equal(new Set(entries.map((e) => e.key)).size, entries.length);
});

test("atModelEntries keeps all favorites even when one provider has more than 3 favorites", () => {
  const favorites = [
    { provider: "codex" as const, model: "gpt-5" },
    { provider: "codex" as const, model: "gpt-4" },
    { provider: "codex" as const, model: "gpt-3" },
    { provider: "codex" as const, model: "gpt-2" },
  ];
  const entries = atModelEntries(MULTI_PROVIDER_MODELS, favorites, "");
  const codexKeys = entries.filter((e) => e.key.startsWith("model:codex:")).map((e) => e.key);
  assert.deepEqual(codexKeys, ["model:codex:gpt-5", "model:codex:gpt-4", "model:codex:gpt-3", "model:codex:gpt-2"]);
  assert.deepEqual(
    entries.slice(0, 4).map((e) => e.key),
    codexKeys,
  );
});

test("atModelEntries skips unavailable/missing/duplicate favorites without consuming provider quota", () => {
  const onlyClaudeAndCodex = modelEntries([
    {
      provider: "codex",
      name: "Codex",
      models: [
        makeModel("gpt-1", "GPT-6.1-Sol"),
        makeModel("gpt-2", "GPT-6.1-Luna"),
        makeModel("gpt-3", "GPT-6.1-Nova"),
        makeModel("gpt-4", "GPT-6.1 Terra"),
      ],
    },
  ]);
  const favorites = [
    { provider: "antigravity" as const, model: "gemini-4" }, // unavailable provider
    { provider: "codex" as const, model: "gpt-retired" }, // missing model id
    { provider: "codex" as const, model: "gpt-4" },
    { provider: "codex" as const, model: "gpt-4" }, // duplicate favorite
  ];
  const entries = atModelEntries(onlyClaudeAndCodex, favorites, "");
  assert.deepEqual(
    entries.map((e) => e.key),
    ["model:codex:gpt-4", "model:codex:gpt-1", "model:codex:gpt-2"],
  );
});

test("atModelEntries falls back to first 3 per provider when there are no favorites", () => {
  const entries = atModelEntries(MULTI_PROVIDER_MODELS, [], "");
  assert.deepEqual(
    entries.map((e) => e.key),
    [
      "model:claude:claude-1",
      "model:claude:claude-2",
      "model:claude:claude-3",
      "model:codex:gpt-1",
      "model:codex:gpt-2",
      "model:codex:gpt-3",
      "model:antigravity:gemini-1",
      "model:antigravity:gemini-2",
      "model:antigravity:gemini-3",
    ],
  );
});

test("atModelEntries ranks favorites ahead at equal search relevance while keeping every non-favorite searchable", () => {
  const favorites = [
    { provider: "codex" as const, model: "gpt-4" }, // "Codex GPT-6.1 Terra" (longer than "Codex GPT-6.1-Sol")
    { provider: "codex" as const, model: "gpt-1" }, // "Codex GPT-6.1-Sol"
    { provider: "antigravity" as const, model: "gemini-4" }, // "Antigravity Gemini 4 Hydrogen"
  ];
  // Searching "gpt-6.1" matches all four GPT-6.1 models with equal base relevance:
  // favorites appear first in favorite order even though "GPT-6.1 Terra" is longer than "GPT-6.1-Sol".
  const gptMatches = atModelEntries(MULTI_PROVIDER_MODELS, favorites, "gpt-6.1");
  assert.deepEqual(
    gptMatches.map((e) => e.key),
    ["model:codex:gpt-4", "model:codex:gpt-1", "model:codex:gpt-2", "model:codex:gpt-3"],
  );

  // Non-favorite models past the unfiltered top-3 cap remain searchable.
  const apexMatches = atModelEntries(MULTI_PROVIDER_MODELS, favorites, "apex");
  assert.deepEqual(
    apexMatches.map((e) => e.key),
    ["model:codex:gpt-5"],
  );

  // A strictly better match relevance still beats a lower-relevance favorite, while noisy cross-field
  // provider+model subsequences (e.g. `Antigravity` + `Pro` on `"gp"`) no longer produce false matches.
  const relevanceModels = modelEntries([
    {
      provider: "antigravity",
      name: "Antigravity",
      models: [makeModel("pro", "Pro"), makeModel("mega-gpt", "Mega GPT")],
    },
    {
      provider: "codex",
      name: "Codex",
      models: [makeModel("gpt", "GPT")],
    },
  ]);
  const relevance = atModelEntries(
    relevanceModels,
    [
      { provider: "antigravity", model: "pro" },
      { provider: "antigravity", model: "mega-gpt" },
    ],
    "gp",
  );
  assert.deepEqual(
    relevance.map((e) => e.key),
    ["model:codex:gpt", "model:antigravity:mega-gpt"],
  );

  // Lowercase length tiebreaking stays aligned with fuzzyScore for Unicode characters whose length expands on lowercasing.
  const unicodeModels = modelEntries([
    {
      provider: "codex",
      name: "Codex",
      models: [makeModel("dotted", "GPT-\u0130"), makeModel("ascii", "GPT-X")],
    },
  ]);
  assert.deepEqual(
    atModelEntries(unicodeModels, [], "gpt").map((e) => e.key),
    ["model:codex:ascii", "model:codex:dotted"],
  );
});

test("atModelEntriesResult ranks Grok models ahead of Grok Build third-party models and reports exact truncation", () => {
  const grokModels = modelEntries([
    {
      provider: "grok",
      name: "Grok Build",
      models: [
        makeModel("auto", "Auto"),
        makeModel("grok-4.7", "Grok 4.7"),
        makeModel("grok-4.6", "Grok 4.6"),
        makeModel("composer-2.5", "Composer 2.5"),
        makeModel("claude-opus-5.6", "Claude Opus 5.6"),
        makeModel("gpt-5.5", "GPT-5.5"),
        makeModel("kimi-k3", "Kimi K3"),
        makeModel("glm-5.2", "GLM 5.2"),
        ...Array.from({ length: 52 }, (_, i) => makeModel(`m-${i}`, `M${i}`)),
      ],
    },
  ]);

  const empty = atModelEntriesResult(grokModels, [], "");
  assert.deepEqual(
    empty.entries.map((e) => e.label),
    ["Auto", "Grok 4.7", "Grok 4.6"],
  );
  assert.equal(empty.truncated, false);

  const grok = atModelEntriesResult(grokModels, [{ provider: "grok", model: "auto" }], "grok");
  assert.deepEqual(
    grok.entries.map((e) => e.label),
    ["Grok 4.7", "Grok 4.6"],
  );
  assert.equal(grok.truncated, false);

  const fullProvider = atModelEntriesResult(grokModels, [], "grokbuild");
  assert.equal(fullProvider.entries.length, 50);
  assert.equal(fullProvider.truncated, true);
  assert.deepEqual(
    fullProvider.entries.slice(0, 5).map((e) => e.label),
    ["Auto", "Grok 4.7", "Grok 4.6", "Composer 2.5", "Claude Opus 5.6"],
  );
});

test("sucoEntries hides models from /model while keeping /fast working for an active hidden model via currentModel", () => {
  const hiddenActive: ModelInfo = {
    id: "claude-opus",
    label: "Opus",
    efforts: ["high"],
    defaultEffort: "high",
    speeds: [{ id: "fast", label: "Fast", available: true, disabledReason: null, extraBilling: false }],
    isDefault: true,
  };
  const visibleOther = makeModel("claude-sonnet", "Sonnet");
  const entries = sucoEntries(
    [visibleOther],
    { provider: "claude", model: hiddenActive.id, effort: null, speed: null, ultracode: false },
    { inConversation: true, currentModel: hiddenActive },
  );
  assert.deepEqual(
    entries.filter((e) => e.key.startsWith("suco:model:")).map((e) => e.key),
    ["suco:model:claude-sonnet"],
  );
  const fast = entries.find((e) => e.key === "suco:fast");
  assert.ok(fast, "active hidden model still exposes /fast");
});

test("editing restored text keeps only a confirmed one-turn @ effort", () => {
  const own = { ...OWN, provider: "codex", model: "gpt-6-luna", effort: "high" as const };
  const tag = withMentionEffort(luna("reply"), "low");
  const restore = (sentTo: ModelSelection | null) =>
    modelTagTexts(sourceDoc(messageHoles(tag + " new body", [], () => "Codex", undefined, [], sentTo)));
  assert.deepEqual(restore(null), []);
  assert.deepEqual(restore(own), []);
  assert.deepEqual(restore({ ...own, model: "other", effort: "low" }), []);
  const tags = restore({ ...own, effort: "low" });
  assert.equal(oneTurnModel(own, null, tag + " edited", tags, catalog).model?.effort, "low");
});
