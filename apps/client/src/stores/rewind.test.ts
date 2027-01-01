import assert from "node:assert/strict";
import { test } from "node:test";
import type { RpcResult, Turn } from "@suco/protocol";
import { tr } from "./i18n.ts";
import {
  canConfirmRollback,
  canReleaseFrozen,
  classifyFileCheckError,
  forkUnderAllowed,
  initialRollbackFileCheck,
  matchesRollbackDialog,
  nextTurn,
  PendingRollbacks,
  resendModel,
  resolveRollbackFileCheck,
  rewindOpenings,
  rollbackSettlement,
  turnFinished,
} from "./rewind.ts";
import { thread } from "./testFixtures.ts";

const MODEL = { provider: "claude", model: "m", effort: null, speed: null, ultracode: false } as const;
const turn = (id: string, ordinal: number, patch: Partial<Turn> = {}): Turn =>
  ({ id, threadId: "t1", ordinal, status: "completed", model: MODEL, guest: null, ...patch }) as Turn;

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

test("only committed rollbacks restore the draft, partial and unknown require distinct warnings", () => {
  assert.deepEqual(rollbackSettlement("committed"), { apply: true, warning: null });
  assert.deepEqual(rollbackSettlement("not_started"), { apply: false, warning: null });
  assert.deepEqual(rollbackSettlement("partial"), { apply: false, warning: tr("rewind.settlementPartial") });
  assert.deepEqual(rollbackSettlement("unknown"), { apply: false, warning: tr("rewind.settlementUnknown") });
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
