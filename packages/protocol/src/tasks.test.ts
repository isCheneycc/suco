import assert from "node:assert/strict";
import { test } from "node:test";
import { modelMention, modelMentionsIn, PICKED_MODEL_PATTERN, shownText } from "./tasks.ts";

test("a picked model's marker names the mode the user locked it to, or none as before", () => {
  assert.equal(modelMention("codex", "gpt-6-luna"), "{suco-model:codex/gpt-6-luna}");
  assert.equal(modelMention("codex", "gpt-6-luna", "reply"), "{suco-model-reply:codex/gpt-6-luna}");
  assert.equal(
    modelMention("claude", "claude-opus-5-5[1m]", "delegate"),
    "{suco-model-delegate:claude/claude-opus-5-5[1m]}",
  );
});

test("the models a message names, each time, with their modes; old markers have none", () => {
  const text = `@Luna${modelMention("codex", "gpt-6-luna")} and @Opus${modelMention("claude", "claude-opus-5-5[1m]", "reply")} then @Luna${modelMention("codex", "gpt-6-luna", "delegate")}`;
  assert.deepEqual(modelMentionsIn(text), [
    { provider: "codex", model: "gpt-6-luna", mode: null },
    { provider: "claude", model: "claude-opus-5-5[1m]", mode: "reply" },
    { provider: "codex", model: "gpt-6-luna", mode: "delegate" },
  ]);
});

test("an old marker's model id is the whole rest, whatever it holds: never read as a mode", () => {
  const old = "@旧名称{suco-model:codex/local;reply}";
  assert.deepEqual(modelMentionsIn(old), [{ provider: "codex", model: "local;reply", mode: null }]);
  assert.deepEqual(
    [...old.matchAll(PICKED_MODEL_PATTERN)].map((m) => [m[1], m[2], m[3]]),
    [["旧名称", "codex", "local;reply"]],
  );
  assert.equal(shownText(`hi ${old}`), "hi @旧名称");
  // A name Suco does not write is no marker of a picked model.
  assert.deepEqual(modelMentionsIn("{suco-model-shout:codex/x}"), []);
});

test("the shown text drops markers with a mode as it drops old ones", () => {
  assert.equal(
    shownText(`问 @Luna${modelMention("codex", "gpt-6-luna", "reply")} 和 @Sol${modelMention("codex", "gpt-6.2-sol")}`),
    "问 @Luna 和 @Sol",
  );
});

test("the composer's pattern reads the label, provider and id, a mode or not", () => {
  const found = [
    ...`让@Codex GPT-6 Luna${modelMention("codex", "gpt-6-luna", "reply")}，@Claude Opus${modelMention("claude", "claude-opus-5-5")}`.matchAll(
      PICKED_MODEL_PATTERN,
    ),
  ].map((m) => [m[1], m[2], m[3]]);
  assert.deepEqual(found, [
    ["Codex GPT-6 Luna", "codex", "gpt-6-luna"],
    ["Claude Opus", "claude", "claude-opus-5-5"],
  ]);
});

test("effort metadata preserves model ids and the native renderer capture order", () => {
  const model = "local/v2[1m];effort=low";
  for (const mode of [null, "delegate", "reply"] as const) {
    const text = "@A" + modelMention("codex", model, mode, "xhigh");
    assert.deepEqual(modelMentionsIn(text), [{ provider: "codex", model, mode, effort: "xhigh" }]);
    assert.deepEqual([...text.matchAll(PICKED_MODEL_PATTERN)][0]?.slice(1), ["A", "codex", model]);
    assert.equal(shownText(text), "@A");
  }
});
