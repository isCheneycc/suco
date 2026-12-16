import assert from "node:assert/strict";
import { test } from "node:test";
import {
  isSafeRelativeSkillPath,
  Item,
  MESSAGE_SKILLS_MAX,
  MessageSkillMention,
  QueueEntry,
  rebaseSkillMentions,
  validateMessageSkillMentions,
} from "./conversation.ts";

test("isSafeRelativeSkillPath allows project-relative SKILL.md paths and rejects traversal or absolute paths", () => {
  assert.equal(isSafeRelativeSkillPath(".agents/skills/demo/SKILL.md"), true);
  assert.equal(isSafeRelativeSkillPath(".agent/skills/my_skill-1.0/SKILL.md"), true);
  assert.equal(isSafeRelativeSkillPath("/abs/path/SKILL.md"), false);
  assert.equal(isSafeRelativeSkillPath("../escape/SKILL.md"), false);
  assert.equal(isSafeRelativeSkillPath(".agents/skills/../escape/SKILL.md"), false);
  assert.equal(isSafeRelativeSkillPath(".agents\\skills\\demo\\SKILL.md"), false);
  assert.equal(isSafeRelativeSkillPath(".agents/skills/demo/README.md"), false);
  assert.equal(isSafeRelativeSkillPath(""), false);
});

test("validateMessageSkillMentions enforces UTF-16 bounds, order, non-overlap, surrogates, and slice consistency", () => {
  const emojiText = "🚀 $deploy and /review plus @.agents/skills/link/SKILL.md";
  const deployStart = emojiText.indexOf("$deploy");
  const reviewStart = emojiText.indexOf("/review");
  const linkStart = emojiText.indexOf("@.agents/skills/link/SKILL.md");

  const valid: MessageSkillMention[] = [
    { start: deployStart, end: deployStart + "$deploy".length, name: "deploy", invocation: { kind: "skill" } },
    { start: reviewStart, end: reviewStart + "/review".length, name: "review", invocation: { kind: "skill" } },
    {
      start: linkStart,
      end: linkStart + "@.agents/skills/link/SKILL.md".length,
      name: "link",
      invocation: { kind: "skillFile", path: ".agents/skills/link/SKILL.md", source: "project" },
    },
  ];
  assert.equal(validateMessageSkillMentions(emojiText, valid), null);

  // Surrogate pair split (rocket is 2 UTF-16 code units at indices 0..2)
  assert.ok(
    validateMessageSkillMentions(emojiText, [{ start: 1, end: 4, name: "x", invocation: { kind: "skill" } }]) !== null,
  );

  // Out of bounds
  assert.ok(
    validateMessageSkillMentions("$deploy", [{ start: 0, end: 99, name: "deploy", invocation: { kind: "skill" } }]) !==
      null,
  );

  // Overlapping / unsorted
  assert.ok(validateMessageSkillMentions(emojiText, [valid[1]!, valid[0]!]) !== null);
  assert.ok(
    validateMessageSkillMentions("$deploy", [
      { start: 0, end: 7, name: "deploy", invocation: { kind: "skill" } },
      { start: 0, end: 7, name: "deploy", invocation: { kind: "skill" } },
    ]) !== null,
  );

  // Slice mismatch (claims skill "other" over "$deploy")
  assert.ok(
    validateMessageSkillMentions("$deploy", [{ start: 0, end: 7, name: "other", invocation: { kind: "skill" } }]) !==
      null,
  );

  // Exceeds MESSAGE_SKILLS_MAX
  const many = Array.from({ length: MESSAGE_SKILLS_MAX + 1 }, (_, i) => ({
    start: i * 3,
    end: i * 3 + 2,
    name: "a",
    invocation: { kind: "skill" as const },
  }));
  const manyText = Array.from({ length: MESSAGE_SKILLS_MAX + 1 }, () => "$a").join(" ");
  assert.ok(validateMessageSkillMentions(manyText, many) !== null);
});

test("rebaseSkillMentions shifts unaffected spans and drops edited spans", () => {
  const prev = "/side $alpha and $beta please";
  const mentions: MessageSkillMention[] = [
    { start: 6, end: 12, name: "alpha", invocation: { kind: "skill" } },
    { start: 17, end: 22, name: "beta", invocation: { kind: "skill" } },
  ];

  // Removing `/side ` shifts both mentions by -6
  const rebasedSide = rebaseSkillMentions(prev, "$alpha and $beta please", mentions);
  assert.deepEqual(
    rebasedSide.map((m) => [m.name, m.start, m.end]),
    [
      ["alpha", 0, 6],
      ["beta", 11, 16],
    ],
  );

  // Editing inside `$alpha` drops alpha while shifting `$beta` cleanly
  const editedFirst = rebaseSkillMentions(prev, "/side changed and $beta please", mentions);
  assert.deepEqual(
    editedFirst.map((m) => [m.name, m.start, m.end]),
    [["beta", 18, 23]],
  );

  // Editing only suffix keeps both untouched
  const editedSuffix = rebaseSkillMentions(prev, "/side $alpha and $beta now!", mentions);
  assert.deepEqual(
    editedSuffix.map((m) => [m.name, m.start, m.end]),
    [
      ["alpha", 6, 12],
      ["beta", 17, 22],
    ],
  );
});

test("Item(user_message) and QueueEntry distinguish legacy undefined skills from explicit empty skills[]", () => {
  const base = {
    id: "i1",
    threadId: "t1",
    turnId: "turn1",
    ordinal: 1,
    kind: "user_message" as const,
    resources: [],
    createdAt: 1,
    updatedAt: 1,
  };
  const legacyMsg = Item.parse({ ...base, text: "$deploy" });
  assert.ok(legacyMsg.kind === "user_message");
  assert.equal(legacyMsg.skills, undefined);

  const explicitNone = Item.parse({ ...base, text: "$deploy", skills: [] });
  assert.ok(explicitNone.kind === "user_message");
  assert.deepEqual(explicitNone.skills, []);

  const queueBase = {
    threadId: "t1",
    text: "$deploy",
    resources: [],
    steering: false,
    pausedAt: null,
    pauseReason: null,
    createdAt: 1,
  };
  const legacyQueue = QueueEntry.parse({
    ...queueBase,
    id: "q1",
    position: 0,
  });
  assert.equal(legacyQueue.skills, undefined);

  const explicitQueue = QueueEntry.parse({
    ...queueBase,
    id: "q2",
    skills: [],
    position: 1,
  });
  assert.deepEqual(explicitQueue.skills, []);

  // Unsafe skillFile path rejected by schema
  assert.equal(
    MessageSkillMention.safeParse({
      start: 0,
      end: 10,
      name: "bad",
      invocation: { kind: "skillFile", path: "../escape/SKILL.md" },
    }).success,
    false,
  );

  // R1-1: Opaque Host identity accepted, raw machine path rejected
  assert.equal(
    MessageSkillMention.safeParse({
      start: 0,
      end: 7,
      name: "deploy",
      invocation: { kind: "skill", provider: "codex", identity: `file:${"a".repeat(32)}` },
    }).success,
    true,
  );
  assert.equal(
    MessageSkillMention.safeParse({
      start: 0,
      end: 7,
      name: "deploy",
      invocation: { kind: "skill", identity: "/Users/alice/secret/SKILL.md" },
    }).success,
    false,
  );
});
