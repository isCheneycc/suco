import assert from "node:assert/strict";
import { test } from "node:test";
import { contextCategories } from "./context.ts";

test("only rows that occupy the window count, largest first", () => {
  const rows = [
    { id: "system_prompt", name: "System prompt", tokens: 3100.4, color: "x", kind: "used" },
    { id: "messages", name: "Messages", tokens: 52_000, color: "x", kind: "used" },
    {
      id: "mcp_tools_deferred",
      name: "MCP tools (deferred)",
      tokens: 9000,
      color: "x",
      kind: "deferred",
      isDeferred: true,
    },
    { id: "autocompact_buffer", name: "Autocompact buffer", tokens: 33_000, color: "x", kind: "buffer" },
    { id: "free_space", name: "Free space", tokens: 100_000, color: "x", kind: "free" },
    { id: "skills", name: "Skills", tokens: 0, color: "x", kind: "used" },
  ];
  assert.deepEqual(contextCategories(rows), [
    { id: "messages", name: "Messages", tokens: 52_000 },
    { id: "system_prompt", name: "System prompt", tokens: 3100 },
  ]);
});

test("a row without `kind` makes the report unclassified: no categories rather than a guess", () => {
  const rows = [
    { name: "Memory files", tokens: 800, kind: "used" },
    { id: "compact_buffer", name: "Compact buffer", tokens: 30_000 },
  ];
  assert.deepEqual(contextCategories(rows), []);
  assert.deepEqual(contextCategories([{ name: "Messages", tokens: 5, kind: "used" }, null]), []);
  assert.deepEqual(contextCategories(undefined), []);
  assert.deepEqual(contextCategories([{ name: "Old CLI row", tokens: 40, kind: "used" }]), [
    { id: null, name: "Old CLI row", tokens: 40 },
  ]);
});
