import assert from "node:assert/strict";
import { test } from "node:test";
import type { Turn } from "@suco/protocol";
import { withFallbackLocale } from "./i18n.ts";
import {
  canReleaseFrozen,
  rewindOpenings,
  forkUnderAllowed,
  nextTurn,
  PendingRollbackEdits,
  resendModel,
  rollbackDescription,
  rollbackFileLines,
  rollbackSummary,
  rollbackSettlement,
  turnFinished,
} from "./rewind.ts";
import { thread } from "./testFixtures.ts";

const MODEL = { provider: "claude", model: "m", effort: null, speed: null, ultracode: false } as const;
const turn = (id: string, ordinal: number, patch: Partial<Turn> = {}): Turn =>
  ({ id, threadId: "t1", ordinal, status: "completed", model: MODEL, guest: null, ...patch }) as Turn;

test("the rollback line says how many turns go, with no middle dot", () => {
  const line = rollbackSummary(2);
  assert.equal(line, "将丢弃 2 轮对话，无法恢复。");
  assert.ok(!line.includes("·"));
});

test("a plain rollback only describes the loss, removed files when checked, and any file limitation", () => {
  const plain = { turns: 2, edit: false, hasAttachments: false, filesUnavailable: null };
  assert.equal(rollbackDescription(plain), "将丢弃 2 轮对话，无法恢复。");
  assert.equal(
    rollbackDescription({
      ...plain,
      restoringFiles: [{ path: "a.ts", action: "restore" }],
    }),
    "将丢弃 2 轮对话，无法恢复。",
  );
  assert.equal(
    rollbackDescription({
      ...plain,
      restoringFiles: [
        { path: "a.ts", action: "remove" },
        { path: "b.ts", action: "remove" },
      ],
    }),
    "将丢弃 2 轮对话，无法恢复。这 2 个新建文件也将被删除。",
  );
  assert.equal(
    rollbackDescription({
      ...plain,
      restoringFiles: [
        { path: "a.ts", action: "restore" },
        { path: "b.ts", action: "remove" },
      ],
    }),
    "将丢弃 2 轮对话，无法恢复。其中 1 个新建文件也将被删除。",
  );
  assert.equal(
    rollbackDescription({ ...plain, hasAttachments: true, filesUnavailable: "回合结束后文件已有外部修改" }),
    "将丢弃 2 轮对话，无法恢复。本次无法恢复文件：回合结束后文件已有外部修改。",
  );
});

test("edit and resend explains composer refill, file removal, and file availability in one paragraph", () => {
  const edit = { turns: 1, edit: true, hasAttachments: false, filesUnavailable: null };
  assert.equal(rollbackDescription(edit), "将丢弃 1 轮对话，无法恢复。原消息会放回输入框，改好后可直接发送。");
  assert.equal(
    rollbackDescription({ ...edit, hasAttachments: true }),
    "将丢弃 1 轮对话，无法恢复。原消息及附件会放回输入框，改好后可直接发送。",
  );
  assert.equal(
    rollbackDescription({
      ...edit,
      hasAttachments: true,
      restoringFiles: [{ path: "01.txt", action: "remove" }],
    }),
    "将丢弃 1 轮对话，无法恢复。这 1 个新建文件也将被删除。原消息及附件会放回输入框，改好后可直接发送。",
  );
  for (const filesUnavailable of ["存在无法确认归属的文件改动", "存在无法确认归属的文件改动。"]) {
    assert.equal(
      rollbackDescription({ ...edit, filesUnavailable }),
      "将丢弃 1 轮对话，无法恢复。原消息会放回输入框，改好后可直接发送。本次无法恢复文件：存在无法确认归属的文件改动。",
    );
  }
  withFallbackLocale("en", () => {
    assert.equal(
      rollbackDescription({
        ...edit,
        filesUnavailable: "回合结束后文件已有外部修改",
        filesUnavailableReason: "restore_external",
      }),
      "This will discard 1 turn permanently. The original message will be placed back in the composer so you can edit and resend. Files cannot be restored: Files were modified externally after this turn.",
    );
  });
});

test("only a finished turn is rolled back to or forked from; 回滚到此处 cuts at the next loaded turn", () => {
  assert.equal(turnFinished(turn("a", 1, { status: "running" })), false);
  assert.equal(turnFinished(turn("a", 1, { status: "pending" })), false);
  assert.equal(turnFinished(turn("a", 1, { status: "failed" })), true);
  assert.equal(turnFinished(undefined), false);
  const turns = [turn("c", 3), turn("a", 1), turn("b", 2)];
  const all = new Map(turns.map((t) => [t.id, t]));
  const partial = new Map(all);
  partial.delete("b");
  assert.equal(nextTurn(partial, turns[1]!)?.id, "c");
  assert.equal(nextTurn(all, turns[1]!)?.id, "b");
  assert.equal(nextTurn(all, turns[0]!), undefined);
  assert.equal(nextTurn(partial, turns[1]!)?.id, "c");
});

test("an edited message goes again to the model it was sent to for its turn alone, never an invited one", () => {
  const astra = { ...MODEL, provider: "codex" as const, model: "astra" };
  const guest = { model: astra, inviter: null, fromTurnId: null, chain: 0, requestId: null, asOf: 0 };
  assert.deepEqual(resendModel(turn("a", 1, { guest: { ...guest, invitedBy: "user" } })), astra);
  assert.equal(resendModel(turn("a", 1, { guest: { ...guest, invitedBy: "agent" } })), null);
  assert.equal(resendModel(turn("a", 1)), null);
});

test("a fork goes under its source only where the sidebar lists the source and it is not archived", () => {
  assert.equal(forkUnderAllowed(thread("a")), true);
  assert.equal(forkUnderAllowed(thread("a", { archivedAt: 1 })), false);
  assert.equal(forkUnderAllowed(thread("a", { origin: "delegation" })), true, "its child gets a row of its own");
  assert.equal(forkUnderAllowed(thread("a", { origin: "delegation", promotedAt: 2 })), true);
});

test("PendingRollbackEdits claims a committed edit once even when retry and close-time settlement race", () => {
  const tracker = new PendingRollbackEdits<string>();
  assert.equal(tracker.startAttempt("op1", "t1", "hello"), true);
  // First try timed out (inFlight -> 0), then retry starts (inFlight -> 1), then user closes dialog.
  tracker.finishAttempt("op1");
  tracker.startAttempt("op1", "t1", "hello");
  tracker.watch("op1", "t1", "hello");
  assert.deepEqual(tracker.readyToCheck(), [], "waits while retry attempt is still in flight");
  assert.equal(tracker.clearIfIdle("op1"), false, "never cleared while retry is still in flight");
  // Retry returns ok -> claims once; later status check sees null (no duplicate insert).
  tracker.finishAttempt("op1");
  assert.deepEqual(tracker.claim("op1"), { threadId: "t1", edit: "hello" });
  assert.equal(tracker.claim("op1"), null);
  assert.deepEqual(tracker.readyToCheck(), []);
  // Late watch or startAttempt for the same settled operationId is ignored.
  tracker.watch("op1", "t1", "hello");
  assert.deepEqual(tracker.readyToCheck(), []);
  assert.equal(tracker.startAttempt("op1", "t1", "hello"), false);
});

test("PendingRollbackEdits keeps watched entry until idle check reports none or committed", () => {
  const tracker = new PendingRollbackEdits<string>();
  tracker.startAttempt("op2", "t1", "draft");
  tracker.finishAttempt("op2");
  tracker.watch("op2", "t1", "draft");
  assert.deepEqual(tracker.readyToCheck(), [{ operationId: "op2", threadId: "t1" }]);
  assert.equal(tracker.beginCheck("op2"), true);
  assert.deepEqual(tracker.readyToCheck(), [], "no duplicate status poll while checking");
  // Simulate disconnect: endCheck without clearing keeps it ready for reconnect.
  tracker.endCheck("op2");
  assert.deepEqual(tracker.readyToCheck(), [{ operationId: "op2", threadId: "t1" }]);
  // Host answered `none` while idle -> cleared cleanly.
  assert.equal(tracker.clearIfIdle("op2"), true);
  assert.deepEqual(tracker.readyToCheck(), []);
});

test("rollback file lines include every action and the full path, even after the fifth entry", () => {
  for (const n of [6, 1000]) {
    const paths = Array.from({ length: n }, (_, i) => ({
      path: `src/${"a".repeat(200)}/${i}`,
      action: "restore" as const,
    }));
    const lines = rollbackFileLines([...paths.slice(0, -1), { path: paths.at(-1)!.path, action: "remove" }]);
    assert.equal(lines.length, n);
    assert.equal(lines[0], `恢复 ${paths[0]!.path}`);
    assert.equal(lines.at(-1), `删除 ${paths.at(-1)!.path}`);
  }
});

test("only committed rollbacks restore the draft, partial and unknown require distinct warnings", () => {
  assert.deepEqual(rollbackSettlement("committed"), { apply: true, warning: null });
  assert.deepEqual(rollbackSettlement("not_started"), { apply: false, warning: null });
  for (const status of ["partial", "unknown"] as const) {
    const result = rollbackSettlement(status);
    assert.equal(result.apply, false);
    assert.ok(result.warning);
    assert.match(result.warning, /核对文件/);
  }
  assert.notEqual(rollbackSettlement("partial").warning, rollbackSettlement("unknown").warning);
});

test("only a positive Host decision with current write scope enables release", () => {
  const frozen = { planId: "plan", status: "partial" as const, detail: "", affectedFiles: [] };
  assert.equal(canReleaseFrozen(frozen, ["write", "admin"]), false);
  assert.equal(canReleaseFrozen({ ...frozen, canResolve: false }, ["write"]), false);
  const allowed = { ...frozen, canResolve: true };
  assert.equal(canReleaseFrozen(allowed, undefined), false);
  assert.equal(canReleaseFrozen(allowed, ["read", "admin"]), false);
  assert.equal(canReleaseFrozen(allowed, ["read", "write"]), true);
});

test("a newer rollback preview supersedes late success and failure even across different threads", async () => {
  const begin = rewindOpenings();
  const applied: string[] = [];
  async function preview(result: Promise<string>) {
    const attempt = begin();
    try {
      const value = await result;
      if (attempt.current()) applied.push(value);
    } catch {
      if (attempt.current()) applied.push("error");
    }
  }
  let succeed!: (value: string) => void;
  let fail!: (reason: Error) => void;
  const pending = [
    preview(
      new Promise<string>((resolve) => {
        succeed = resolve;
      }),
    ),
    preview(
      new Promise<string>((_, reject) => {
        fail = reject;
      }),
    ),
  ];
  await preview(Promise.resolve("new"));
  succeed("old");
  fail(new Error("late"));
  await Promise.all(pending);
  assert.deepEqual(applied, ["new"]);
});
