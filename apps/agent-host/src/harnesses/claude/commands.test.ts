import assert from "node:assert/strict";
import { test } from "node:test";
import { claudeCommands, claudePlugins } from "./commands.ts";

test("Claude Code's own rows are commands; user, project and plugin rows are skills; an MCP prompt is a command", () => {
  const list = claudeCommands([
    { name: "compact", description: "Compact the conversation", argumentHint: "", builtin: true },
    { name: "deploy", description: "Ship it (project)", argumentHint: "<env>" },
    { name: "review", description: "Review (user)", argumentHint: "" },
    { name: "fetch (MCP)", description: "An MCP prompt", argumentHint: "" },
  ]);
  assert.deepEqual(
    list.map((c) => [c.name, c.kind, c.source, c.description, c.argumentHint]),
    [
      ["compact", "command", null, "Compact the conversation", null],
      ["deploy", "skill", "project", "Ship it", "<env>"],
      ["review", "skill", "user", "Review", null],
      ["fetch (MCP)", "command", null, "An MCP prompt", null],
    ],
  );
});

test("a CLI that marks no row: all stay commands", () => {
  assert.deepEqual(
    claudeCommands([{ name: "deploy", description: "Ship it (project)" }]).map((c) => c.kind),
    ["command"],
  );
  assert.deepEqual(claudeCommands(undefined), []);
});

test("plugins as `claude plugin list` names them: by source, with the version when the manifest has one", () => {
  assert.deepEqual(
    claudePlugins([
      { name: "review-kit", path: "/p/review-kit", source: "review-kit@market", version: "1.2.0" },
      { name: "cc-plugin-verbs", path: "builtin", source: "cc-plugin-verbs@builtin" },
    ]),
    [
      { id: "review-kit@market", name: "review-kit", version: "1.2.0" },
      { id: "cc-plugin-verbs@builtin", name: "cc-plugin-verbs", version: null },
    ],
  );
  assert.equal(claudePlugins(undefined), null, "no list is not an empty one");
});
