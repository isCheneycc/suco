import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { type CommandAction, isWellFormedText, type ToolCall } from "@suco/protocol";
import { prepareTool } from "./toolPolicy.ts";

function prepareCommand(
  overrides: Partial<Extract<ToolCall, { kind: "command" }>>,
): Extract<ToolCall, { kind: "command" }> {
  const result = prepareTool({ kind: "command", command: "ls", cwd: null, ...overrides });
  assert.equal(result.kind, "command");
  return result;
}

describe("toolPolicy", () => {
  test("read-only action eligibility and identity limits", () => {
    const pure: CommandAction[] = [
      { type: "read", name: "a.ts", path: "src/a.ts" },
      { type: "list", path: "src" },
      { type: "list", path: null },
      { type: "search", query: "foo", path: "src" },
      { type: "search", query: null, path: null },
    ];
    assert.deepEqual(prepareCommand({ actions: pure }).actions, pure);

    const overPathLen = "p".repeat(4097);
    const overPathBytes = "\u0001".repeat(2000);
    const overNameLen = "n".repeat(1025);
    const overNameBytes = "\u0001".repeat(500);
    const rejected: CommandAction[][] = [
      [],
      [{ type: "unknown", command: "git status" }],
      [
        { type: "read", name: "a.ts", path: "src/a.ts" },
        { type: "unknown", command: "rm a.ts" },
      ],
      [{ type: "read", name: "a.ts", path: overPathLen }],
      [{ type: "read", name: "a.ts", path: overPathBytes }],
      [{ type: "read", name: overNameLen, path: "src/a.ts" }],
      [{ type: "read", name: overNameBytes, path: "src/a.ts" }],
      [{ type: "list", path: overPathLen }],
      [{ type: "search", query: "foo", path: overPathLen }],
    ];
    for (const actions of rejected) assert.equal("actions" in prepareCommand({ actions }), false);
  });

  test("action count and exact 16,384-byte serialized UTF-8 boundary", () => {
    const reads32: CommandAction[] = Array.from({ length: 32 }, (_, i) => ({
      type: "read",
      name: `f${i}.ts`,
      path: `src/f${i}.ts`,
    }));
    assert.equal(prepareCommand({ actions: reads32 }).actions?.length, 32);
    assert.equal(
      "actions" in prepareCommand({ actions: [...reads32, { type: "read", name: "x.ts", path: "src/x.ts" }] }),
      false,
    );

    const exactBytes: CommandAction[] = [
      { type: "list", path: "a".repeat(4070) },
      { type: "list", path: "a".repeat(4070) },
      { type: "list", path: "a".repeat(4070) },
      { type: "list", path: "a".repeat(4069) },
    ];
    assert.equal(Buffer.byteLength(JSON.stringify(exactBytes)), 16_384);
    assert.deepEqual(prepareCommand({ actions: exactBytes }).actions, exactBytes);

    const overByOneByte: CommandAction[] = [...exactBytes.slice(0, 3), { type: "list", path: `é${"a".repeat(4068)}` }];
    assert.equal(JSON.stringify(overByOneByte).length, 16_384);
    assert.equal(Buffer.byteLength(JSON.stringify(overByOneByte)), 16_385);
    assert.equal("actions" in prepareCommand({ actions: overByOneByte }), false);
  });

  test("command text, titles, and action.search.query Unicode boundaries", () => {
    const exactCmd = "x".repeat(65_536);
    assert.equal(prepareCommand({ command: exactCmd }).command, exactCmd);
    assert.ok(prepareCommand({ command: "y".repeat(65_537) }).command.endsWith("\n…[truncated]"));

    const exactQuery = "😀".repeat(512);
    assert.deepEqual(prepareCommand({ actions: [{ type: "search", query: exactQuery, path: "src" }] }).actions, [
      { type: "search", query: exactQuery, path: "src" },
    ]);

    const overSearch = prepareCommand({ actions: [{ type: "search", query: "😀".repeat(513), path: "src" }] }).actions;
    assert.ok(overSearch?.[0]?.type === "search" && overSearch[0].query !== null);
    assert.equal(overSearch[0].query, `${"😀".repeat(511)}…`);
    assert.equal(isWellFormedText(overSearch[0].query), true);

    const hugeQuery = prepareCommand({ actions: [{ type: "search", query: "a".repeat(200_000), path: "src" }] });
    assert.deepEqual(hugeQuery.actions, [{ type: "search", query: `${"a".repeat(511)}…`, path: "src" }]);

    const cmd = prepareCommand({ title: "🚀".repeat(165) });
    assert.equal(cmd.title, `${"🚀".repeat(159)}…`);
    assert.equal(isWellFormedText(cmd.title ?? ""), true);

    const other = prepareTool({ kind: "other", name: "Read", input: null, title: "🧪".repeat(515) });
    assert.equal(other.kind, "other");
    assert.equal(other.title, `${"🧪".repeat(511)}…`);
    assert.equal(isWellFormedText(other.title ?? ""), true);
  });

  test("surrogate-safe structured input preview at 8,192 UTF-16 units", () => {
    const rawInput = { s: `${"a".repeat(8191 - '{"s":"'.length)}😀tail` };
    const serialized = JSON.stringify(rawInput);
    assert.ok(serialized.length > 8192);
    assert.ok(serialized.charCodeAt(8191) >= 0xd800 && serialized.charCodeAt(8191) <= 0xdbff);

    const mcp = prepareTool({ kind: "mcp", server: "s", tool: "t", input: rawInput });
    assert.equal(mcp.kind, "mcp");
    assert.deepEqual(mcp.input, { truncated: true, preview: serialized.slice(0, 8191) });
    assert.equal(isWellFormedText((mcp.input as { preview: string }).preview), true);
  });

  test("file_change path rejection and exact 524,288-byte cumulative entry-sum boundary", () => {
    const byLength = prepareTool({
      kind: "file_change",
      changes: [
        { path: "src/ok.ts", change: "modify" },
        { path: "x".repeat(4097), change: "add" },
        { path: "src/after.ts", change: "delete" },
      ],
    });
    assert.equal(byLength.kind, "file_change");
    assert.deepEqual(byLength.changes, [
      { path: "src/ok.ts", change: "modify" },
      { path: "… 2 more", change: "modify" },
    ]);

    const byEscapedBytes = prepareTool({
      kind: "file_change",
      changes: [{ path: "\u0001".repeat(2000), change: "add" }],
    });
    assert.equal(byEscapedBytes.kind, "file_change");
    assert.deepEqual(byEscapedBytes.changes, [{ path: "… 1 more", change: "modify" }]);

    const exact = Array.from({ length: 128 }, () => ({ path: "a".repeat(4067), change: "modify" as const }));
    assert.equal(
      exact.reduce((sum, entry) => sum + Buffer.byteLength(JSON.stringify(entry)), 0),
      524_288,
    );
    const kept = prepareTool({ kind: "file_change", changes: exact });
    assert.equal(kept.kind, "file_change");
    assert.deepEqual(kept.changes, exact);

    const overByOne = [...exact.slice(0, 127), { path: `é${"a".repeat(4066)}`, change: "modify" as const }];
    assert.equal(
      overByOne.reduce((sum, entry) => sum + JSON.stringify(entry).length, 0),
      524_288,
    );
    assert.equal(
      overByOne.reduce((sum, entry) => sum + Buffer.byteLength(JSON.stringify(entry)), 0),
      524_289,
    );
    const capped = prepareTool({ kind: "file_change", changes: overByOne });
    assert.equal(capped.kind, "file_change");
    assert.deepEqual(capped.changes, [...overByOne.slice(0, 127), { path: "… 1 more", change: "modify" }]);
  });
});
