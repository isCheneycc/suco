import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  archivedSessionToLeaveAfterDispatch,
  archiveUndoReturnThreadId,
  shouldLeaveOnArchived,
  shouldReopenAfterArchiveUndo,
} from "./archiveNavigation.ts";

function makeThreads(
  entries: Array<{ id: string; parentThreadId?: string | null; archivedAt?: number | null }>,
): Map<string, { id: string; parentThreadId: string | null; archivedAt: number | null }> {
  return new Map(
    entries.map((entry) => [
      entry.id,
      {
        id: entry.id,
        parentThreadId: entry.parentThreadId ?? null,
        archivedAt: entry.archivedAt ?? null,
      },
    ]),
  );
}

describe("archiveNavigation", () => {
  describe("shouldLeaveOnArchived", () => {
    it("leaves only when the currently viewed thread is archived", () => {
      assert.equal(shouldLeaveOnArchived({ kind: "thread", threadId: "t1" }, "t1"), true);
      assert.equal(shouldLeaveOnArchived({ kind: "thread", threadId: "t1" }, "t2"), false);
      assert.equal(shouldLeaveOnArchived({ kind: "home" }, "t1"), false);
      assert.equal(shouldLeaveOnArchived({ kind: "archived" }, "t1"), false);
    });
  });

  describe("archivedSessionToLeaveAfterDispatch", () => {
    it("triggers fallback leave when the same thread is still open and now archived", () => {
      const threads = makeThreads([{ id: "t1", archivedAt: 1000 }]);
      assert.equal(archivedSessionToLeaveAfterDispatch("t1", { kind: "thread", threadId: "t1" }, threads), "t1");
    });

    it("does nothing when already navigated away, thread is not archived, or user switched threads", () => {
      const archived = makeThreads([{ id: "t1", archivedAt: 1000 }, { id: "t2" }]);
      assert.equal(archivedSessionToLeaveAfterDispatch("t1", { kind: "home" }, archived), null);
      assert.equal(archivedSessionToLeaveAfterDispatch("t1", { kind: "thread", threadId: "t2" }, archived), null);
      assert.equal(archivedSessionToLeaveAfterDispatch(null, { kind: "thread", threadId: "t1" }, archived), null);

      const live = makeThreads([{ id: "t1", archivedAt: null }]);
      assert.equal(archivedSessionToLeaveAfterDispatch("t1", { kind: "thread", threadId: "t1" }, live), null);
    });
  });

  describe("archiveUndoReturnThreadId", () => {
    it("returns the viewed thread when archiving it directly", () => {
      const threads = makeThreads([{ id: "t1" }, { id: "t2" }]);
      assert.equal(archiveUndoReturnThreadId("t1", "t1", false, threads), "t1");
      assert.equal(archiveUndoReturnThreadId("t1", "t1", true, threads), "t1");
    });

    it("returns null when archiving another unrelated thread", () => {
      const threads = makeThreads([{ id: "t1" }, { id: "t2" }]);
      assert.equal(archiveUndoReturnThreadId("t2", "t1", true, threads), null);
      assert.equal(archiveUndoReturnThreadId(null, "t1", true, threads), null);
    });

    it("returns the viewed descendant only when includeChildren is true", () => {
      const threads = makeThreads([
        { id: "root" },
        { id: "child", parentThreadId: "root" },
        { id: "grandchild", parentThreadId: "child" },
      ]);
      assert.equal(archiveUndoReturnThreadId("child", "root", true, threads), "child");
      assert.equal(archiveUndoReturnThreadId("grandchild", "root", true, threads), "grandchild");
      assert.equal(archiveUndoReturnThreadId("child", "root", false, threads), null);
      assert.equal(archiveUndoReturnThreadId("grandchild", "root", false, threads), null);
    });

    it("returns null when the viewed thread was already archived", () => {
      const threads = makeThreads([{ id: "t1", archivedAt: 1000 }]);
      assert.equal(archiveUndoReturnThreadId("t1", "t1", false, threads), null);
    });

    it("handles cyclic parent links safely without looping", () => {
      const threads = makeThreads([
        { id: "a", parentThreadId: "b" },
        { id: "b", parentThreadId: "a" },
      ]);
      assert.equal(archiveUndoReturnThreadId("a", "root", true, threads), null);
    });
  });

  describe("shouldReopenAfterArchiveUndo", () => {
    it("reopens only when still on home and the thread is restored", () => {
      const restored = makeThreads([{ id: "t1", archivedAt: null }]);
      assert.equal(shouldReopenAfterArchiveUndo("t1", { kind: "home" }, restored), true);
      assert.equal(shouldReopenAfterArchiveUndo("t1", { kind: "thread", threadId: "t2" }, restored), false);
      assert.equal(shouldReopenAfterArchiveUndo("t1", { kind: "archived" }, restored), false);
      assert.equal(shouldReopenAfterArchiveUndo(null, { kind: "home" }, restored), false);
    });

    it("does not reopen when the thread is still archived or deleted", () => {
      assert.equal(
        shouldReopenAfterArchiveUndo("t1", { kind: "home" }, makeThreads([{ id: "t1", archivedAt: 1000 }])),
        false,
      );
      assert.equal(shouldReopenAfterArchiveUndo("t1", { kind: "home" }, makeThreads([])), false);
    });
  });
});
