import assert from "node:assert/strict";
import { test } from "node:test";
import { consumeWorktreeCommand, type DocNode } from "../features/session/composerText.ts";
import { suggestedSlug, validSlug } from "./worktreeNaming.ts";
import { thread } from "./testFixtures.ts";
import { acceptsFirstDraft, createWorktreeIntent } from "./worktrees.ts";

const seed = "a12d44e6";
const choice = { seed, head: "a".repeat(40), source: "main", custom: null };

test("auto naming bounds output to a local vocabulary and a per-intent fallback", () => {
  assert.equal(suggestedSlug("调整登录页布局", seed), "improve-login-layout");
  assert.equal(suggestedSlug("Fix sidebar overflow", seed), "fix-sidebar-overflow");
  assert.equal(suggestedSlug("privateXYZZY /Users/team/secretXYZ", seed), "wt-" + seed);
  assert.equal(suggestedSlug("", seed), "wt-" + seed);
  assert.equal(suggestedSlug("fix login for client-123", seed), "fix-login");
});
test("manual suffix accepts bounded lowercase segments, never path fragments", () => {
  for (const good of ["a", "abc-2", "x".repeat(48)]) assert.ok(validSlug(good));
  for (const bad of ["", "-abc", "A", "a b", "a/b", "a--b", "a-", "a\n", "hi.lock", "x".repeat(49)])
    assert.ok(!validSlug(bad));
  assert.throws(() => createWorktreeIntent("p", { ...choice, custom: "../x" }));
});
test("only automatic names retry one confirmed collision; timeouts retain the exact parameters", () => {
  let n = 0;
  const next = () => String(++n).padStart(6, "0");
  const a = createWorktreeIntent("p", choice);
  assert.equal(a.preview("fix login"), "suco/fix-login");
  assert.equal(a.preview("fix sidebar"), "suco/fix-sidebar");
  const req = a.begin(next, "fix login");
  assert.equal(req.baseRef, choice.head);
  a.finish("timeout");
  assert.deepEqual(a.begin(next, "different text"), req);
  assert.ok(a.retryCollision(next));
  const retry = a.begin(next, "different text");
  assert.equal(retry.branch, "suco/fix-login-000002");
  assert.notEqual(retry.commandId, req.commandId);
  assert.ok(!a.retryCollision(next));
  a.finish("connection_lost");
  assert.deepEqual(a.begin(next), retry);
  const params = { model: thread("t").model, permissionMode: "plan" as const, workspaceId: "wt" };
  const receipt = a.thread(next, params);
  assert.deepEqual(a.thread(next, { ...params, permissionMode: "full" }), receipt);
  assert.equal(receipt.command.permissionMode, "plan");
  const target = {
    ...thread("t"),
    id: receipt.command.threadId,
    workspaceId: "wt",
    projectId: "p",
    userMessagedAt: null,
    archivedAt: null,
  };
  assert.ok(acceptsFirstDraft(target, receipt.command));
  for (const other of [
    undefined,
    { ...target, archivedAt: 1 },
    { ...target, userMessagedAt: 1 },
    { ...target, workspaceId: "other" },
  ])
    assert.ok(!acceptsFirstDraft(other, receipt.command));
  a.onThreadRefused("command_conflict");
  assert.deepEqual(a.thread(next, params), receipt);
  a.onThreadRefused("provider_disabled");
  const after = a.thread(next, { ...params, model: { ...params.model, provider: "codex" } });
  assert.equal(after.command.model.provider, "codex");
  assert.notEqual(after.commandId, receipt.commandId);
  assert.deepEqual(a.begin(next), retry);
  const b = createWorktreeIntent("p", { ...choice, custom: "my-task" });
  assert.equal(b.begin(next, "fix login").branch, "suco/my-task");
  assert.ok(!b.retryCollision(next));
  b.finish("command_rejected");
  assert.ok(!b.locked());
  assert.equal(b.preview("another task"), "suco/my-task");
});
test("local /worktree removes only the command and preserves the message and mention", () => {
  const tag = { type: "tag", attrs: { label: "test" } };
  const doc = (text: string): DocNode => ({
    type: "doc",
    content: [{ type: "paragraph", content: [tag, { type: "text", text }] }],
  });
  assert.deepEqual(consumeWorktreeCommand(doc(" 调整布局 /worktree")), doc(" 调整布局"));
  assert.deepEqual(consumeWorktreeCommand(doc("修复登录页，/worktree")), doc("修复登录页，"));
  const trailing = doc("修复登录页 /worktree");
  trailing.content!.push({ type: "paragraph", content: [] });
  assert.deepEqual(consumeWorktreeCommand(trailing), doc("修复登录页"));
  for (const before of [true, false]) {
    const input = doc(before ? "调整布局" : "调整布局 /worktree");
    input.content![0]!.content!.push({ type: "hardBreak" });
    if (before) input.content![0]!.content!.push({ type: "text", text: "/worktree" });
    assert.deepEqual(consumeWorktreeCommand(input), doc("调整布局"));
  }
  assert.equal(consumeWorktreeCommand(doc(" /worktree/list")), null);
  assert.equal(consumeWorktreeCommand(doc("/worktree")), null);
  assert.equal(consumeWorktreeCommand(doc(" /tmp/worktree")), null);
  assert.deepEqual(
    consumeWorktreeCommand({
      type: "doc",
      content: [{ type: "paragraph", content: [{ type: "text", text: "/worktree" }] }],
    }),
    { type: "doc", content: [{ type: "paragraph", content: [] }] },
  );
});
