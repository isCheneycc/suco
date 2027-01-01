import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { parseAcpAvailableCommands } from "./commands.ts";

describe("parseAcpAvailableCommands", () => {
  test("distinguishes empty arrays from malformed payloads and normalizes valid entries", () => {
    assert.equal(parseAcpAvailableCommands(null, "grok"), null);
    assert.equal(parseAcpAvailableCommands({}, "grok"), null);
    assert.deepEqual(parseAcpAvailableCommands([], "grok"), []);
    assert.equal(parseAcpAvailableCommands([{ name: "   " }, { name: "/" }, null], "grok"), null);

    assert.deepEqual(
      parseAcpAvailableCommands(
        [
          { name: "/compact", description: "Compact history", input: null },
          { name: "feedback", description: "Send feedback", input: { hint: "feedback text" } },
          { name: "" },
        ],
        "grok",
      ),
      [
        { name: "compact", description: "Compact history", argumentHint: null, kind: "command", source: "grok" },
        {
          name: "feedback",
          description: "Send feedback",
          argumentHint: "feedback text",
          kind: "command",
          source: "grok",
        },
      ],
    );
  });
});
