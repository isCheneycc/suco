import assert from "node:assert/strict";
import { test } from "node:test";
import type { RpcResult, Turn } from "@suco/protocol";
import { withFallbackLocale } from "./i18n.ts";
import {
  canConfirmRollback,
  canReleaseFrozen,
  classifyFileCheckError,
  formatSlowRewindTiming,
  forkUnderAllowed,
  initialRollbackFileCheck,
  matchesRollbackDialog,
  nextTurn,
  PendingRollbacks,
  resendModel,
  resolvedRestoredFileCount,
  resolveRollbackFileCheck,
  rewindOpenings,
  rollbackCommittedToast,
  rollbackDescription,
  rollbackFileLines,
  rollbackScopeChangedMessage,
  rollbackSettlement,
  rollbackSummary,
  SLOW_REWIND_MS,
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

test("PendingRollbacks claims a committed edit once even when retry and close-time settlement race", () => {
  const tracker = new PendingRollbacks<string>();
  assert.equal(tracker.startAttempt("op1", "t1", "hello"), true);
  // First try timed out (inFlight -> 0), then retry starts (inFlight -> 1), then user closes dialog.
  tracker.finishAttempt("op1");
  tracker.startAttempt("op1", "t1", "hello");
  tracker.watch("op1");
  assert.deepEqual(tracker.readyToCheck(), [], "waits while retry attempt is still in flight");
  assert.equal(tracker.clearIfIdle("op1"), false, "never cleared while retry is still in flight");
  // Retry returns ok -> claims once; later status check sees null (no duplicate insert).
  tracker.finishAttempt("op1");
  assert.deepEqual(tracker.claim("op1"), { threadId: "t1", payload: "hello" });
  assert.equal(tracker.claim("op1"), null);
  assert.deepEqual(tracker.readyToCheck(), []);
  // Late watch or startAttempt for the same settled operationId is ignored.
  tracker.watch("op1");
  assert.deepEqual(tracker.readyToCheck(), []);
  assert.equal(tracker.startAttempt("op1", "t1", "hello"), false);
});

test("PendingRollbacks keeps watched entry until idle check reports none or committed", () => {
  const tracker = new PendingRollbacks<string>();
  tracker.startAttempt("op2", "t1", "draft");
  tracker.finishAttempt("op2");
  tracker.watch("op2");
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

const preview = (patch: Partial<RpcResult<"thread.rollbackPreview">> = {}): RpcResult<"thread.rollbackPreview"> => ({
  scope: "1:turn-1:2",
  turns: 1,
  messages: 2,
  files: null,
  filesUnavailable: null,
  frozenRestore: null,
  ...patch,
});

test("file check state tracks filesPending explicitly and never treats files: null as loading", () => {
  const readyEmpty = preview({ files: null });
  assert.deepEqual(initialRollbackFileCheck(readyEmpty), { status: "ready" });
  assert.equal(canConfirmRollback({ preview: readyEmpty, fileCheck: { status: "ready" } }), true);

  const pending = preview({ filesPending: true });
  assert.deepEqual(initialRollbackFileCheck(pending), { status: "checking" });
  assert.equal(canConfirmRollback({ preview: pending, fileCheck: { status: "checking" } }), false);
  assert.equal(canConfirmRollback({ preview: pending, fileCheck: { status: "ready" } }), false);
  assert.equal(canConfirmRollback({ preview: readyEmpty, fileCheck: { status: "failed", error: "timeout" } }), false);
});

test("follow-up file check resolution handles ready, frozen, scope change, and incomplete responses", () => {
  const scope = "1:turn-1:2";
  const withFiles = preview({
    scope,
    files: { files: [{ path: "a.ts", action: "restore" }], total: 1, planId: "p1", expiresAt: 100 },
  });
  assert.deepEqual(resolveRollbackFileCheck(scope, withFiles), {
    kind: "applied",
    preview: withFiles,
    fileCheck: { status: "ready" },
  });

  const frozen = preview({
    scope,
    filesUnavailable: "frozen",
    filesUnavailableReason: "restore_frozen",
    frozenRestore: { planId: "p2", status: "partial", detail: "", affectedFiles: [], canResolve: true },
  });
  assert.deepEqual(resolveRollbackFileCheck(scope, frozen), {
    kind: "applied",
    preview: frozen,
    fileCheck: { status: "ready" },
  });

  assert.deepEqual(resolveRollbackFileCheck(scope, preview({ scope: "2:turn-1:4" })), { kind: "scope_changed" });

  const stillPending = resolveRollbackFileCheck(scope, preview({ scope, filesPending: true }));
  assert.equal(stillPending.kind, "incomplete");
  assert.ok(stillPending.error.length > 0);
});

test("file check errors distinguish scope change, business refusal, and retryable failures", () => {
  assert.equal(classifyFileCheckError({ code: "command_rejected", reason: "rollback_scope_changed" }), "scope_changed");
  assert.equal(classifyFileCheckError({ code: "command_rejected", reason: "thread_busy" }), "refused");
  assert.equal(classifyFileCheckError({ code: "command_rejected", reason: "turn_not_found" }), "refused");
  assert.equal(classifyFileCheckError({ code: "forbidden", reason: null }), "refused");
  assert.equal(classifyFileCheckError({ code: "connection_lost", reason: null }), "retryable");
  assert.equal(classifyFileCheckError({ code: "timeout", reason: null }), "retryable");
  assert.equal(classifyFileCheckError({ code: "internal", reason: null }), "retryable");
  assert.equal(classifyFileCheckError(null), "retryable");
});

test("matchesRollbackDialog rejects closed, reopened, switched-thread, and scope-changed targets", () => {
  const target = { opening: 3, threadId: "t1", scope: "1:turn-1:2" };
  const open = { opening: 3, threadId: "t1", preview: { scope: "1:turn-1:2" } };
  assert.equal(matchesRollbackDialog(open, target), true);
  assert.equal(matchesRollbackDialog(null, target), false);
  assert.equal(matchesRollbackDialog({ ...open, opening: 4 }, target), false);
  assert.equal(matchesRollbackDialog({ ...open, threadId: "t2" }, target), false);
  assert.equal(matchesRollbackDialog({ ...open, preview: { scope: "2:turn-1:4" } }, target), false);
});

test("rollbackCommittedToast covers open and hidden outcomes for both edit-resend and pure rollback", () => {
  assert.equal(rollbackCommittedToast({ edit: true, files: null, hidden: false }), null);
  assert.equal(rollbackCommittedToast({ edit: true, files: null, hidden: true }), "已回滚，原消息已放回输入框");
  assert.equal(rollbackCommittedToast({ edit: true, files: 2, hidden: false }), "已回滚，并恢复了 2 个文件");
  assert.equal(rollbackCommittedToast({ edit: true, files: 2, hidden: true }), "已回滚，并恢复了 2 个文件");
  assert.equal(rollbackCommittedToast({ edit: false, files: null, hidden: false }), "已回滚");
  assert.equal(rollbackCommittedToast({ edit: false, files: null, hidden: true }), "已回滚");
  assert.equal(rollbackCommittedToast({ edit: false, files: 1, hidden: true }), "已回滚，并恢复了 1 个文件");
  withFallbackLocale("en", () => {
    assert.equal(rollbackCommittedToast({ edit: false, files: 1, hidden: true }), "Rolled back and restored 1 file");
    assert.equal(rollbackCommittedToast({ edit: false, files: null, hidden: true }), "Rolled back");
    assert.equal(
      rollbackCommittedToast({ edit: true, files: null, hidden: true }),
      "Rolled back; original message restored to composer",
    );
  });
});

test("slow rewind timing logs only >= 150ms operations with safe numeric and enum fields", () => {
  assert.equal(SLOW_REWIND_MS, 150);
  assert.equal(
    formatSlowRewindTiming({ stage: "preview", mode: "edit", openMs: 20, totalMs: 149.9, deferred: true }),
    null,
  );
  assert.equal(
    formatSlowRewindTiming({
      stage: "confirm",
      mode: "rollback",
      totalMs: Number.NaN,
      restoreFiles: false,
      hidden: false,
    }),
    null,
  );
  assert.equal(
    formatSlowRewindTiming({ stage: "preview", mode: "edit", openMs: 18.4, totalMs: 150, deferred: true }),
    "[client] slow rewind preview: mode=edit openMs=18 totalMs=150 deferred=true",
  );
  assert.equal(
    formatSlowRewindTiming({ stage: "confirm", mode: "rollback", totalMs: 318.6, restoreFiles: true, hidden: true }),
    "[client] slow rewind confirm: mode=rollback totalMs=319 restoreFiles=true hidden=true",
  );
});

test("PendingRollbacks supports pure rollback payloads alongside edit-and-resend without duplicate claims", () => {
  const tracker = new PendingRollbacks<{ edit: string | null }>();
  tracker.watch("never-sent");
  assert.deepEqual(tracker.readyToCheck(), [], "hiding a dialog cannot create an unsent operation");
  assert.equal(tracker.startAttempt("op-plain", "t1", { edit: null }), true);
  tracker.watch("op-plain");
  assert.deepEqual(tracker.readyToCheck(), [], "waits while in flight");
  tracker.finishAttempt("op-plain");
  assert.deepEqual(tracker.readyToCheck(), [{ operationId: "op-plain", threadId: "t1" }]);
  assert.deepEqual(tracker.claim("op-plain"), { threadId: "t1", payload: { edit: null } });
  assert.equal(tracker.claim("op-plain"), null);
});

test("PendingRollbacks holds 7+3 attachment reservation across hide, retry, and disconnect until single claim completes", () => {
  const MAX = 10;
  let existingAttachments = 7;
  let reserved = 0;
  let reserveCalls = 0;
  let releaseCalls = 0;
  const reserve = (count: number) => {
    reserveCalls++;
    if (existingAttachments + reserved + count > MAX) return null;
    reserved += count;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      releaseCalls++;
      reserved -= count;
    };
  };
  const canAddAttachment = () => existingAttachments + reserved < MAX;

  const tracker = new PendingRollbacks<{ edit: string; plannedFiles: number | null }>();
  // First attempt reserves 3 slots on top of 7 existing attachments.
  assert.equal(
    tracker.startAttempt("op-7-3", "t1", { edit: "msg", plannedFiles: 2 }, () => reserve(3)),
    true,
  );
  assert.equal(reserveCalls, 1);
  assert.equal(reserved, 3);
  assert.equal(canAddAttachment(), false, "extra attachments are blocked while reserved");

  // Timeout + retry with same operationId reuses the single reservation (no double reserve).
  tracker.finishAttempt("op-7-3");
  assert.equal(reserved, 3, "unknown outcome keeps reservation");
  assert.equal(
    tracker.startAttempt("op-7-3", "t1", { edit: "msg", plannedFiles: 2 }, () => reserve(3)),
    true,
  );
  assert.equal(reserveCalls, 1, "retry reuses existing reservation");
  assert.equal(reserved, 3);

  // User hides dialog while in flight, then disconnect/status poll runs without releasing.
  tracker.watch("op-7-3");
  tracker.finishAttempt("op-7-3");
  assert.equal(tracker.beginCheck("op-7-3"), true);
  tracker.endCheck("op-7-3");
  assert.equal(reserved, 3, "disconnect during status check keeps reservation");
  assert.equal(canAddAttachment(), false);

  // Status reports committed: consume restores all 3 attachments while reservation is still held, then finally releases once.
  let restoredCount = 0;
  const claimed = tracker.claim("op-7-3", () => {
    assert.equal(reserved, 3, "reservation remains held during refill");
    const room = MAX - existingAttachments;
    restoredCount = Math.min(3, room);
    existingAttachments += restoredCount;
  });
  assert.deepEqual(claimed, { threadId: "t1", payload: { edit: "msg", plannedFiles: 2 } });
  assert.equal(restoredCount, 3, "all 3 original attachments restored without truncation");
  assert.equal(existingAttachments, 10);
  assert.equal(reserved, 0);
  assert.equal(releaseCalls, 1);

  // Duplicate claim or clear never releases a second time.
  assert.equal(tracker.claim("op-7-3"), null);
  tracker.clear();
  assert.equal(releaseCalls, 1);
});

test("PendingRollbacks refuses to start when reservation fails (including 0-attachment unregistered port)", () => {
  const tracker = new PendingRollbacks<{ edit: string }>();
  let reserveCalls = 0;
  const denied = () => {
    reserveCalls++;
    return null;
  };
  assert.equal(tracker.startAttempt("op-denied-full", "t1", { edit: "3 attachments" }, denied), false);
  assert.equal(tracker.startAttempt("op-denied-port", "t1", { edit: "0 attachments" }, denied), false);
  assert.equal(reserveCalls, 2);
  tracker.watch("op-denied-full");
  tracker.watch("op-denied-port");
  assert.deepEqual(tracker.readyToCheck(), []);
});

test("PendingRollbacks releases reservations once on clearIfIdle, claim throw, device clear, and thread disappearance", () => {
  const tracker = new PendingRollbacks<string>();
  const releases = new Map<string, number>();
  const makeReserve = (id: string) => () => () => {
    releases.set(id, (releases.get(id) ?? 0) + 1);
  };

  // 1) Terminal failure via clearIfIdle (blocked while inFlight > 0, released once idle).
  assert.equal(tracker.startAttempt("op-fail", "t1", "a", makeReserve("op-fail")), true);
  assert.equal(tracker.clearIfIdle("op-fail"), false);
  assert.equal(releases.get("op-fail"), undefined);
  tracker.finishAttempt("op-fail");
  assert.equal(tracker.clearIfIdle("op-fail"), true);
  assert.equal(releases.get("op-fail"), 1);

  // 2) Claim whose consumer throws still releases once in finally and stays settled.
  assert.equal(tracker.startAttempt("op-throw", "t1", "b", makeReserve("op-throw")), true);
  tracker.finishAttempt("op-throw");
  assert.throws(
    () =>
      tracker.claim("op-throw", () => {
        throw new Error("boom");
      }),
    /boom/,
  );
  assert.equal(releases.get("op-throw"), 1);
  assert.equal(tracker.claim("op-throw"), null);
  assert.equal(releases.get("op-throw"), 1);

  // 3) Thread deletion and snapshot pruning release only missing threads once and mark them settled.
  assert.equal(tracker.startAttempt("op-del", "t-gone", "c", makeReserve("op-del")), true);
  assert.equal(tracker.startAttempt("op-keep", "t-live", "d", makeReserve("op-keep")), true);
  assert.deepEqual(tracker.clearThread("t-gone"), ["op-del"]);
  assert.equal(releases.get("op-del"), 1);
  assert.equal(releases.get("op-keep"), undefined);
  assert.equal(tracker.startAttempt("op-del", "t-gone", "c", makeReserve("op-del")), false);

  assert.equal(tracker.startAttempt("op-pruned", "t-pruned", "e", makeReserve("op-pruned")), true);
  assert.deepEqual(tracker.pruneThreads(new Set(["t-live"])), ["op-pruned"]);
  assert.equal(releases.get("op-pruned"), 1);
  assert.equal(releases.get("op-keep"), undefined);

  // 4) Device clear releases all remaining reservations once.
  tracker.clear();
  assert.equal(releases.get("op-keep"), 1);
  tracker.clear();
  assert.equal(releases.get("op-keep"), 1);
});

test("rollback_scope_changed requests a new review when visible and reports no rollback when hidden", () => {
  assert.equal(rollbackScopeChangedMessage(true), "对话有了新内容，请重新确认回滚范围");
  assert.equal(rollbackScopeChangedMessage(false), "对话有了新内容，本次未回滚，请重新发起");
  withFallbackLocale("en", () => {
    assert.equal(
      rollbackScopeChangedMessage(true),
      "The conversation changed. Please review the rollback scope again.",
    );
    assert.equal(
      rollbackScopeChangedMessage(false),
      "The conversation changed, so this rollback did not run. Please start it again.",
    );
  });
});

test("resolvedRestoredFileCount prefers direct rollback result and falls back to confirmed plan on status commit", () => {
  assert.equal(resolvedRestoredFileCount(1, 3), 1, "direct non-null result wins");
  assert.equal(resolvedRestoredFileCount(null, 3), null, "direct explicit null wins");
  assert.equal(resolvedRestoredFileCount(undefined, 3), 3, "status commit uses confirmed plan count");
  assert.equal(resolvedRestoredFileCount(undefined, null), null, "status commit without file restore stays null");

  const statusCommittedWithFiles = resolvedRestoredFileCount(undefined, 2);
  assert.equal(
    rollbackCommittedToast({ edit: true, files: statusCommittedWithFiles, hidden: true }),
    "已回滚，并恢复了 2 个文件",
  );
  assert.equal(
    rollbackCommittedToast({ edit: false, files: statusCommittedWithFiles, hidden: true }),
    "已回滚，并恢复了 2 个文件",
  );
  withFallbackLocale("en", () => {
    assert.equal(
      rollbackCommittedToast({ edit: true, files: resolvedRestoredFileCount(undefined, 1), hidden: true }),
      "Rolled back and restored 1 file",
    );
    assert.equal(
      rollbackCommittedToast({ edit: false, files: resolvedRestoredFileCount(undefined, 2), hidden: true }),
      "Rolled back and restored 2 files",
    );
  });
});
