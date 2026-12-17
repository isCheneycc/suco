import assert from "node:assert/strict";
import { test } from "node:test";
import {
  Item,
  MESSAGE_SKILLS_MAX,
  MessageSkillMention,
  normalizePersistedSkillMentions,
  QueueEntry,
  rebaseSkillMentions,
  validateMessageSkillMentions,
} from "./conversation.ts";

test("validateMessageSkillMentions enforces UTF-16 bounds, order, non-overlap, surrogates, and canonical $name vs legacy syntax", () => {
  const emojiText = "🚀 $deploy and $review";
  const deployStart = emojiText.indexOf("$deploy");
  const reviewStart = emojiText.indexOf("$review");

  const valid: MessageSkillMention[] = [
    { start: deployStart, end: deployStart + "$deploy".length, name: "deploy" },
    { start: reviewStart, end: reviewStart + "$review".length, name: "review" },
  ];
  assert.equal(validateMessageSkillMentions(emojiText, valid), null);

  // Legacy /name and @.agents/skills/.../SKILL.md slices rejected on canonical v38 sends, allowed on legacy read mode
  const legacyText = "🚀 $deploy and /review plus @.agents/skills/link/SKILL.md";
  const legDeploy = legacyText.indexOf("$deploy");
  const legReview = legacyText.indexOf("/review");
  const legLink = legacyText.indexOf("@.agents/skills/link/SKILL.md");
  const legacyMentions: MessageSkillMention[] = [
    { start: legDeploy, end: legDeploy + "$deploy".length, name: "deploy" },
    { start: legReview, end: legReview + "/review".length, name: "review" },
    { start: legLink, end: legLink + "@.agents/skills/link/SKILL.md".length, name: "link", source: "project" },
  ];
  assert.ok(validateMessageSkillMentions(legacyText, legacyMentions) !== null);
  assert.equal(validateMessageSkillMentions(legacyText, legacyMentions, { allowLegacySyntax: true }), null);

  // Surrogate pair split (rocket is 2 UTF-16 code units at indices 0..2)
  assert.ok(validateMessageSkillMentions(emojiText, [{ start: 1, end: 4, name: "x" }]) !== null);

  // Out of bounds
  assert.ok(validateMessageSkillMentions("$deploy", [{ start: 0, end: 99, name: "deploy" }]) !== null);

  // Overlapping / unsorted
  assert.ok(validateMessageSkillMentions(emojiText, [valid[1]!, valid[0]!]) !== null);
  assert.ok(
    validateMessageSkillMentions("$deploy", [
      { start: 0, end: 7, name: "deploy" },
      { start: 0, end: 7, name: "deploy" },
    ]) !== null,
  );

  // Slice mismatch (claims skill "other" over "$deploy")
  assert.ok(validateMessageSkillMentions("$deploy", [{ start: 0, end: 7, name: "other" }]) !== null);

  // Exceeds MESSAGE_SKILLS_MAX
  const many = Array.from({ length: MESSAGE_SKILLS_MAX + 1 }, (_, i) => ({
    start: i * 3,
    end: i * 3 + 2,
    name: "a",
  }));
  const manyText = Array.from({ length: MESSAGE_SKILLS_MAX + 1 }, () => "$a").join(" ");
  assert.ok(validateMessageSkillMentions(manyText, many) !== null);
});

test("rebaseSkillMentions shifts unaffected spans and drops edited spans", () => {
  const prev = "/side $alpha and $beta please";
  const mentions: MessageSkillMention[] = [
    { start: 6, end: 12, name: "alpha" },
    { start: 17, end: 22, name: "beta" },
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

test("normalizePersistedSkillMentions upcasts v37 mentions while preserving undefined vs []", () => {
  assert.equal(normalizePersistedSkillMentions(undefined), undefined);
  assert.equal(normalizePersistedSkillMentions(null), undefined);
  assert.deepEqual(normalizePersistedSkillMentions([]), []);

  const fileId = `file:${"a".repeat(32)}`;
  const upcasted = normalizePersistedSkillMentions([
    {
      start: 0,
      end: 7,
      name: "deploy",
      display: { description: "Deploy app" },
      invocation: { kind: "skill", source: "repo", provider: "codex", identity: fileId },
    },
    {
      start: 8,
      end: 38,
      name: "link",
      invocation: { kind: "skillFile", path: ".agents/skills/link/SKILL.md", source: "project", identity: fileId },
    },
  ]);
  assert.deepEqual(upcasted, [
    { start: 0, end: 7, name: "deploy", identity: fileId, source: "repo", description: "Deploy app" },
    { start: 8, end: 38, name: "link", identity: fileId, source: "project" },
  ]);
});

test("Item(user_message) and QueueEntry distinguish legacy undefined skills from explicit empty skills[] and enforce opaque identity", () => {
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
  assert.equal(legacyQueue.preparing, false);

  const explicitQueue = QueueEntry.parse({
    ...queueBase,
    id: "q2",
    skills: [],
    preparing: true,
    position: 1,
  });
  assert.deepEqual(explicitQueue.skills, []);
  assert.equal(explicitQueue.preparing, true);

  // Three-tier opaque identities accepted; raw machine paths rejected
  for (const tier of ["file", "native", "session"]) {
    assert.equal(
      MessageSkillMention.safeParse({
        start: 0,
        end: 7,
        name: "deploy",
        identity: `${tier}:${"a".repeat(32)}`,
      }).success,
      true,
      tier,
    );
  }
  assert.equal(
    MessageSkillMention.safeParse({
      start: 0,
      end: 7,
      name: "deploy",
      identity: "/Users/alice/secret/SKILL.md",
    }).success,
    false,
  );
  assert.equal(
    MessageSkillMention.safeParse({
      start: 0,
      end: 7,
      name: "deploy",
      identity: `unknown:${"a".repeat(32)}`,
    }).success,
    false,
  );
});

test("R1-8: legacy @.../SKILL.md validation allows dots inside segment names (a..b) while forbidding .. segments", () => {
  const okBody = "check @.agents/skills/a..b/SKILL.md now";
  assert.equal(
    validateMessageSkillMentions(okBody, [{ start: 6, end: 35, name: "ab" }], { allowLegacySyntax: true }),
    null,
  );
  const badBody = "check @.agents/skills/../evil/SKILL.md now";
  assert.notEqual(
    validateMessageSkillMentions(badBody, [{ start: 6, end: 38, name: "evil" }], { allowLegacySyntax: true }),
    null,
  );
});
