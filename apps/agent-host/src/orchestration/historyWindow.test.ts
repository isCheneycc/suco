import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { describe, test } from "node:test";
import type { ProviderItemContent } from "@suco/protocol";
import { openDatabase } from "../storage/db.ts";
import { makeTempDir } from "../temp.ts";
import { THREAD_DEFAULTS } from "../testing/fixtures.ts";
import { Orchestrator } from "./orchestrator.ts";
import type { ReadModel } from "./readModel.ts";

function setup() {
  const db = openDatabase(":memory:");
  const scratchRoot = makeTempDir("suco-history-window-");
  const orchestrator = new Orchestrator(db, { scratchRoot });
  const read = orchestrator.readModel;
  const cleanup = () => {
    db.close();
    rmSync(scratchRoot, { recursive: true, force: true });
  };
  return { db, orchestrator, read, cleanup };
}

let seq = 0;
const cmdId = (prefix = "cmd") => `${prefix}-${++seq}`;

function createThread(orchestrator: Orchestrator, threadId: string) {
  orchestrator.dispatch({
    commandId: cmdId("create"),
    command: {
      type: "thread.create",
      threadId,
      projectId: null,
      title: threadId,
      ...THREAD_DEFAULTS,
    },
  });
}

function recordTurnWithReply(orchestrator: Orchestrator, threadId: string, label: string, withRequest = false) {
  const msgId = `msg-${threadId}-${label}`;
  orchestrator.dispatch({
    commandId: cmdId("send"),
    command: { type: "thread.sendMessage", threadId, messageId: msgId, text: `user:${label}` },
  });
  const turn = orchestrator.readModel.activeTurn(threadId)!;
  orchestrator.dispatch({
    commandId: cmdId("start"),
    command: {
      type: "turn.markStarted",
      threadId,
      turnId: turn.id,
      nativeTurnId: `native-${label}`,
      conversation: null,
    },
  });
  if (withRequest) {
    const requestId = `req-${threadId}-${label}`;
    orchestrator.dispatch({
      commandId: cmdId("req"),
      command: {
        type: "request.record",
        runtimeInstanceId: "00000000-0000-4000-8000-000000000001",
        threadId,
        turnId: turn.id,
        requestId,
        request: { kind: "plan_approval", plan: `plan:${label}` },
      },
    });
    orchestrator.dispatch({
      commandId: cmdId("ans"),
      command: {
        type: "request.respond",
        threadId,
        requestId,
        runtimeInstanceId: "00000000-0000-4000-8000-000000000001",
        pendingVersion: 1,
        answer: { kind: "approve", scope: "once" },
      },
    });
    orchestrator.dispatch({
      commandId: cmdId("deliv"),
      command: { type: "request.markDelivery", threadId, requestId, status: "delivered" },
    });
  }
  orchestrator.dispatch({
    commandId: cmdId("reply"),
    command: {
      type: "item.record",
      threadId,
      turnId: turn.id,
      itemId: `asst-${threadId}-${label}`,
      content: { kind: "assistant_message", text: `assistant:${label}` },
    },
  });
  orchestrator.dispatch({
    commandId: cmdId("done"),
    command: {
      type: "turn.markCompleted",
      threadId,
      turnId: turn.id,
      status: "completed",
      error: null,
      usage: null,
    },
  });
  return turn;
}

function combinedOrdinals(page: ReturnType<ReadModel["history"]>): number[] {
  return [...page.items.map((i) => i.ordinal), ...page.requests.map((r) => r.ordinal)].toSorted((a, b) => a - b);
}

describe("ReadModel.history bidirectional windows and SQLite index plans", () => {
  test("actual history queries use indexed ranges and primary keys without scanning or sorting a thread", (t) => {
    const { db, orchestrator, read, cleanup } = setup();
    try {
      createThread(orchestrator, "t1");
      for (let i = 0; i < 5; i++) recordTurnWithReply(orchestrator, "t1", `idx${i}`, true);

      const prepare = t.mock.method(db, "prepare");
      read.history("t1", 11, 7);
      read.history("t1", null, 7, { aroundOrdinal: 8 });
      read.history("t1", null, 7, { afterOrdinal: 2 });
      read.history("t1", 11, 7, { maxBytes: 1024 * 1024 });
      read.history("t1", null, 7, { aroundOrdinal: 8, maxBytes: 1024 * 1024 });
      read.history("t1", null, 7, { afterOrdinal: 2, maxBytes: 1024 * 1024 });
      read.history("t1", 11, 7, { toolOutput: "defer" });
      read.history("t1", null, 7, { aroundOrdinal: 8, maxBytes: 1024 * 1024, toolOutput: "defer" });
      read.history("t1", null, 7, { afterOrdinal: 2, maxBytes: 1024 * 1024, toolOutput: "defer" });
      const queries = new Set(prepare.mock.calls.map(({ arguments: [sql] }) => sql));
      prepare.mock.restore();
      const plans = [...queries].flatMap((sql) =>
        db
          .prepare(`EXPLAIN QUERY PLAN ${sql}`)
          .all()
          .map((row) => String(row.detail)),
      );
      const details = plans.join("\n");
      assert.match(details, /SEARCH items USING COVERING INDEX/);
      assert.match(details, /SEARCH runtime_requests USING COVERING INDEX/);
      assert.match(details, /SEARCH turns USING INDEX .*\(id=\?\)/);
      assert.doesNotMatch(details, /USE TEMP B-TREE|SCAN (items|runtime_requests|turns)\b/);
    } finally {
      cleanup();
    }
  });

  test("aroundOrdinal centers on the anchor, fills both edges, handles mixed items/requests, and keeps zero holes", () => {
    const { orchestrator, read, cleanup } = setup();
    try {
      createThread(orchestrator, "t1");
      // 8 turns, every 2nd turn has a runtime_request: 8*2 + 4 = 20 entries (ordinals 1..20).
      for (let i = 1; i <= 8; i++) {
        recordTurnWithReply(orchestrator, "t1", `n${i}`, i % 2 === 0);
      }

      const full = read.history("t1", null, 50);
      assert.equal(Object.hasOwn(full, "hasNewer"), false, "legacy before query must omit hasNewer");
      const allOrdinals = combinedOrdinals(full);
      assert.equal(allOrdinals.length, 20);
      assert.deepEqual(
        allOrdinals,
        Array.from({ length: 20 }, (_, i) => i + 1),
      );

      // Middle anchor (including a runtime_request ordinal).
      const reqOrdinal = full.requests[1]!.ordinal;
      const mid = read.history("t1", null, 7, { aroundOrdinal: reqOrdinal });
      const midOrds = combinedOrdinals(mid);
      assert.equal(midOrds.length, 7);
      assert.ok(midOrds.includes(reqOrdinal), "must include request anchor");
      assert.equal(mid.hasMore, true);
      assert.equal(mid.hasNewer, true);
      // Verify strictly contiguous ascending ordinals with no holes.
      for (let i = 1; i < midOrds.length; i++) {
        assert.equal(midOrds[i], midOrds[i - 1]! + 1);
      }

      // Near start: fills right edge up to limit.
      const nearStart = read.history("t1", null, 6, { aroundOrdinal: 2 });
      assert.deepEqual(combinedOrdinals(nearStart), [1, 2, 3, 4, 5, 6]);
      assert.equal(nearStart.hasMore, false);
      assert.equal(nearStart.hasNewer, true);

      // Near end: fills left edge up to limit.
      const nearEnd = read.history("t1", null, 6, { aroundOrdinal: 19 });
      assert.deepEqual(combinedOrdinals(nearEnd), [15, 16, 17, 18, 19, 20]);
      assert.equal(nearEnd.hasMore, true);
      assert.equal(nearEnd.hasNewer, false);

      // limit = 1 returns exact anchor only.
      const single = read.history("t1", null, 1, { aroundOrdinal: 10 });
      assert.deepEqual(combinedOrdinals(single), [10]);
      assert.equal(single.hasMore, true);
      assert.equal(single.hasNewer, true);

      // Turns list only includes turns referenced by kept items/requests, sorted ascending.
      const expectedTurnIds = new Set([
        ...mid.items.map((i) => i.turnId),
        ...mid.requests.flatMap((r) => (r.turnId ? [r.turnId] : [])),
      ]);
      assert.deepEqual(new Set(mid.turns.map((t) => t.id)), expectedTurnIds);
      for (let i = 1; i < mid.turns.length; i++) {
        assert.ok(mid.turns[i]!.ordinal > mid.turns[i - 1]!.ordinal);
      }
    } finally {
      cleanup();
    }
  });

  test("afterOrdinal walks forward contiguously through mixed items and requests without duplicates or holes", () => {
    const { orchestrator, read, cleanup } = setup();
    try {
      createThread(orchestrator, "t1");
      for (let i = 1; i <= 6; i++) {
        recordTurnWithReply(orchestrator, "t1", `f${i}`, i === 2 || i === 5);
      }
      // 6*2 + 2 = 14 entries (ordinals 1..14).
      const collected: number[] = [];
      const first = read.history("t1", null, 4, { aroundOrdinal: 1 });
      assert.deepEqual(combinedOrdinals(first), [1, 2, 3, 4]);
      assert.equal(first.hasMore, false);
      assert.equal(first.hasNewer, true);
      collected.push(...combinedOrdinals(first));

      let cursor = collected.at(-1)!;
      let hasNewer: boolean = first.hasNewer!;
      while (hasNewer) {
        const next = read.history("t1", null, 4, { afterOrdinal: cursor });
        const ords = combinedOrdinals(next);
        assert.ok(ords.length > 0);
        assert.ok(ords[0]! > cursor);
        assert.equal(next.hasMore, true);
        assert.equal(typeof next.hasNewer, "boolean");
        collected.push(...ords);
        cursor = ords.at(-1)!;
        hasNewer = next.hasNewer!;
      }

      assert.deepEqual(
        collected,
        Array.from({ length: 14 }, (_, i) => i + 1),
      );

      // Past the latest ordinal returns empty page with hasMore=true, hasNewer=false.
      const beyond = read.history("t1", null, 5, { afterOrdinal: 14 });
      assert.deepEqual(combinedOrdinals(beyond), []);
      assert.equal(beyond.turns.length, 0);
      assert.equal(beyond.hasMore, true);
      assert.equal(beyond.hasNewer, false);
    } finally {
      cleanup();
    }
  });

  test("handles rollback gaps, missing anchors, empty threads, and multi-session isolation", () => {
    const { orchestrator, read, cleanup } = setup();
    try {
      createThread(orchestrator, "t-empty");
      const emptyAround = read.history("t-empty", null, 10, { aroundOrdinal: 5 });
      assert.deepEqual(combinedOrdinals(emptyAround), []);
      assert.equal(emptyAround.hasMore, false);
      assert.equal(emptyAround.hasNewer, false);

      const emptyAfter = read.history("t-empty", null, 10, { afterOrdinal: 5 });
      assert.deepEqual(combinedOrdinals(emptyAfter), []);
      assert.equal(emptyAfter.hasMore, false);
      assert.equal(emptyAfter.hasNewer, false);

      createThread(orchestrator, "t-a");
      createThread(orchestrator, "t-b");
      const a1 = recordTurnWithReply(orchestrator, "t-a", "a1"); // ordinals 1, 2
      const a2 = recordTurnWithReply(orchestrator, "t-a", "a2"); // ordinals 3, 4
      recordTurnWithReply(orchestrator, "t-a", "a3"); // ordinals 5, 6
      recordTurnWithReply(orchestrator, "t-b", "b1"); // t-b ordinals 1, 2
      recordTurnWithReply(orchestrator, "t-b", "b2"); // t-b ordinals 3, 4
      void a1;

      // Roll back t-a from a2 (removes ordinals 3..6, sets ordinal_floor = 6).
      orchestrator.dispatch({
        commandId: cmdId("rollback"),
        command: {
          type: "thread.rollBack",
          threadId: "t-a",
          fromTurnId: a2.id,
          scope: null,
          conversations: [],
        },
      });

      // aroundOrdinal pointing at rolled-back ordinal 5 -> nearest available contiguous tail [1, 2].
      const afterRollbackTail = read.history("t-a", null, 5, { aroundOrdinal: 5 });
      assert.deepEqual(combinedOrdinals(afterRollbackTail), [1, 2]);
      assert.equal(afterRollbackTail.hasMore, false);
      assert.equal(afterRollbackTail.hasNewer, false);

      // afterOrdinal past rolled-back end -> empty with hasMore=true, hasNewer=false.
      const afterRollbackEmpty = read.history("t-a", null, 5, { afterOrdinal: 5 });
      assert.deepEqual(combinedOrdinals(afterRollbackEmpty), []);
      assert.equal(afterRollbackEmpty.hasMore, true);
      assert.equal(afterRollbackEmpty.hasNewer, false);

      // Record a new turn on t-a after rollback: ordinals jump to 7, 8 (leaving a gap at 3..6!).
      recordTurnWithReply(orchestrator, "t-a", "a4");
      assert.deepEqual(combinedOrdinals(read.history("t-a", null, 20)), [1, 2, 7, 8]);

      // aroundOrdinal inside the gap: closer to 7 (ordinal 6) vs closer to 2 (ordinal 3).
      const gapNearRight = read.history("t-a", null, 1, { aroundOrdinal: 6 });
      assert.deepEqual(combinedOrdinals(gapNearRight), [7]);
      assert.equal(gapNearRight.hasMore, true);
      assert.equal(gapNearRight.hasNewer, true);

      const gapNearLeft = read.history("t-a", null, 1, { aroundOrdinal: 3 });
      assert.deepEqual(combinedOrdinals(gapNearLeft), [2]);
      assert.equal(gapNearLeft.hasMore, true);
      assert.equal(gapNearLeft.hasNewer, true);

      const gapSpan = read.history("t-a", null, 4, { aroundOrdinal: 5 });
      assert.deepEqual(combinedOrdinals(gapSpan), [1, 2, 7, 8]);
      assert.equal(gapSpan.hasMore, false);
      assert.equal(gapSpan.hasNewer, false);

      // afterOrdinal across the gap jumps cleanly to 7, 8.
      const afterGap = read.history("t-a", null, 5, { afterOrdinal: 2 });
      assert.deepEqual(combinedOrdinals(afterGap), [7, 8]);
      assert.equal(afterGap.hasMore, true);
      assert.equal(afterGap.hasNewer, false);

      // Multi-session isolation: t-a reads never return t-b's items or turns, and vice versa.
      for (const item of gapSpan.items) assert.equal(item.threadId, "t-a");
      for (const turn of gapSpan.turns) assert.equal(turn.threadId, "t-a");
      const bPage = read.history("t-b", null, 10, { aroundOrdinal: 2 });
      assert.deepEqual(combinedOrdinals(bPage), [1, 2, 3, 4]);
      for (const item of bPage.items) assert.equal(item.threadId, "t-b");
      for (const turn of bPage.turns) assert.equal(turn.threadId, "t-b");

      // Internal contract guards.
      assert.throws(() => read.history("t-a", 2, 5, { aroundOrdinal: 2 }));
      assert.throws(() => read.history("t-a", 2, 5, { afterOrdinal: 2 }));
      assert.throws(() => read.history("t-a", null, 5, { aroundOrdinal: 2, afterOrdinal: 2 }));
    } finally {
      cleanup();
    }
  });

  test("maxBytes bounds materialized SQLite rows on 100 x 512 KiB items across before/after/around and respects repeated vs large turns", (t) => {
    const { db, orchestrator, read, cleanup } = setup();
    try {
      createThread(orchestrator, "t-huge");
      const halfMiB = "a".repeat(512 * 1024);
      const modelJson = JSON.stringify(THREAD_DEFAULTS.model);
      const insTurn = db.prepare(
        `INSERT INTO turns (id, thread_id, ordinal, status, requested_by, model, created_at, workspace_id, workspace_version)
         VALUES (?, 't-huge', ?, 'completed', 'user', ?, ?, ?, 1)`,
      );
      const insItem = db.prepare(
        `INSERT INTO items (id, thread_id, turn_id, ordinal, kind, content, created_at, updated_at)
         VALUES (?, 't-huge', ?, ?, 'assistant_message', ?, ?, ?)`,
      );
      const wsId = read.thread("t-huge")!.workspaceId;
      const contentJson = JSON.stringify({ kind: "assistant_message", text: halfMiB });
      for (let i = 1; i <= 100; i++) {
        insTurn.run(`turn-h-${i}`, i, modelJson, i * 1000, wsId);
        insItem.run(`item-h-${i}`, `turn-h-${i}`, i, contentJson, i * 1000, i * 1000);
      }

      const measureFullReads = <T>(run: () => T) => {
        let fullItemRows = 0;
        let fullItemBytes = 0;
        let fullTurnRows = 0;
        const origPrepare = db.prepare.bind(db);
        const mock = t.mock.method(db, "prepare", (sql: string) => {
          const stmt = origPrepare(sql);
          if (sql.startsWith("SELECT * FROM items ") || sql.startsWith("SELECT * FROM turns ")) {
            const origAll = stmt.all.bind(stmt);
            stmt.all = ((...args: unknown[]) => {
              const rows = origAll(...(args as []));
              if (sql.startsWith("SELECT * FROM items ")) {
                fullItemRows += rows.length;
                for (const r of rows) fullItemBytes += Buffer.byteLength(String((r as { content: string }).content));
              } else {
                fullTurnRows += rows.length;
              }
              return rows;
            }) as typeof stmt.all;
          }
          return stmt;
        });
        try {
          const value = run();
          return { value, fullItemRows, fullItemBytes, fullTurnRows };
        } finally {
          mock.mock.restore();
        }
      };

      const softCap = 1024 * 1024;
      // beforeOrdinal: 100 x 512 KiB candidate page should materialize only 1 row (~512 KiB), never 100 rows (50 MiB).
      const beforeRes = measureFullReads(() => read.history("t-huge", null, 100, { maxBytes: softCap }));
      assert.deepEqual(
        beforeRes.value.items.map((i) => i.ordinal),
        [100],
      );
      assert.equal(beforeRes.value.hasMore, true);
      assert.equal(Object.hasOwn(beforeRes.value, "hasNewer"), false);
      assert.equal(beforeRes.fullItemRows, 1);
      assert.equal(beforeRes.fullTurnRows, 1);
      assert.ok(beforeRes.fullItemBytes < 600 * 1024);

      // aroundOrdinal: anchored at 50 materializes only ordinal 50 and reports both hasMore & hasNewer.
      const aroundRes = measureFullReads(() =>
        read.history("t-huge", null, 100, { aroundOrdinal: 50, maxBytes: softCap }),
      );
      assert.deepEqual(
        aroundRes.value.items.map((i) => i.ordinal),
        [50],
      );
      assert.equal(aroundRes.value.hasMore, true);
      assert.equal(aroundRes.value.hasNewer, true);
      assert.equal(aroundRes.fullItemRows, 1);
      assert.equal(aroundRes.fullTurnRows, 1);

      // afterOrdinal: anchored strictly after 10 materializes only ordinal 11 and advances forward without holes.
      const afterRes = measureFullReads(() =>
        read.history("t-huge", null, 100, { afterOrdinal: 10, maxBytes: softCap }),
      );
      assert.deepEqual(
        afterRes.value.items.map((i) => i.ordinal),
        [11],
      );
      assert.equal(afterRes.value.hasMore, true);
      assert.equal(afterRes.value.hasNewer, true);
      assert.equal(afterRes.fullItemRows, 1);
      assert.equal(afterRes.fullTurnRows, 1);

      // Direct unbudgeted read.history contract remains unchanged (loads full requested limit).
      const direct = read.history("t-huge", null, 5);
      assert.equal(direct.items.length, 5);

      // Repeated turn: 20 x 3 KiB items sharing ONE turn with a 20 KiB checklist all fit inside 90 KiB budget
      // because the turn cost is charged once, not 20 times.
      createThread(orchestrator, "t-rep-turn");
      const repWs = read.thread("t-rep-turn")!.workspaceId;
      const bigChecklist = JSON.stringify({
        steps: Array.from({ length: 40 }, (_, i) => ({ title: `${i}:${"s".repeat(480)}`, status: "completed" })),
        explanation: null,
        updatedAt: 1000,
      });
      db.prepare(
        `INSERT INTO turns (id, thread_id, ordinal, status, requested_by, model, checklist, created_at, workspace_id, workspace_version)
         VALUES ('turn-shared', 't-rep-turn', 1, 'completed', 'user', ?, ?, 1000, ?, 1)`,
      ).run(modelJson, bigChecklist, repWs);
      const threeKiB = JSON.stringify({ kind: "assistant_message", text: "r".repeat(3 * 1024) });
      for (let i = 1; i <= 20; i++) {
        db.prepare(
          `INSERT INTO items (id, thread_id, turn_id, ordinal, kind, content, created_at, updated_at)
           VALUES (?, 't-rep-turn', 'turn-shared', ?, 'assistant_message', ?, ?, ?)`,
        ).run(`rep-i-${i}`, i, threeKiB, i * 1000, i * 1000);
      }
      const repRes = measureFullReads(() => read.history("t-rep-turn", null, 20, { maxBytes: 90 * 1024 }));
      assert.equal(repRes.value.items.length, 20);
      assert.equal(repRes.value.turns.length, 1);
      assert.ok(repRes.value.turns[0]!.checklist !== null);
      assert.equal(repRes.value.hasMore, false);

      // Distinct large turns: 30 tiny items across 30 distinct turns each with a 20 KiB checklist must NOT materialize all 30 turns.
      createThread(orchestrator, "t-many-turns");
      const manyWs = read.thread("t-many-turns")!.workspaceId;
      const tinyItem = JSON.stringify({ kind: "assistant_message", text: "ok" });
      for (let i = 1; i <= 30; i++) {
        db.prepare(
          `INSERT INTO turns (id, thread_id, ordinal, status, requested_by, model, checklist, created_at, workspace_id, workspace_version)
           VALUES (?, 't-many-turns', ?, 'completed', 'user', ?, ?, ?, ?, 1)`,
        ).run(`turn-big-${i}`, i, modelJson, bigChecklist, i * 1000, manyWs);
        db.prepare(
          `INSERT INTO items (id, thread_id, turn_id, ordinal, kind, content, created_at, updated_at)
           VALUES (?, 't-many-turns', ?, ?, 'assistant_message', ?, ?, ?)`,
        ).run(`many-i-${i}`, `turn-big-${i}`, i, tinyItem, i * 1000, i * 1000);
      }
      const manyRes = measureFullReads(() => read.history("t-many-turns", null, 30, { maxBytes: 90 * 1024 }));
      assert.equal(manyRes.value.hasMore, true);
      assert.ok(manyRes.fullTurnRows <= 5, `expected bounded turn reads, got ${manyRes.fullTurnRows}`);
      assert.equal(manyRes.fullItemRows, manyRes.fullTurnRows);
    } finally {
      cleanup();
    }
  });

  test("toolOutput:'defer' projects eligible completed tool calls in SQLite, keeps semantic/status/whitespace exceptions, and leaves DB untouched", () => {
    const { db, orchestrator, read, cleanup } = setup();
    try {
      createThread(orchestrator, "t-defer");
      orchestrator.dispatch({
        commandId: cmdId("send"),
        command: {
          type: "thread.sendMessage",
          threadId: "t-defer",
          messageId: "u-1",
          text: "保留用户内容 \u3000 🚀",
        },
      });
      const turn = read.activeTurn("t-defer")!;
      orchestrator.dispatch({
        commandId: cmdId("start"),
        command: {
          type: "turn.markStarted",
          threadId: "t-defer",
          turnId: turn.id,
          nativeTurnId: "native-defer",
          conversation: null,
        },
      });

      const recordItem = (itemId: string, content: ProviderItemContent) => {
        orchestrator.dispatch({
          commandId: cmdId("item"),
          command: { type: "item.record", threadId: "t-defer", turnId: turn.id, itemId, content },
        });
      };

      const tinyPng = Buffer.from(
        "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082",
        "hex",
      );
      const sampleResource = orchestrator.resources.saveImageSync(
        { threadId: "t-defer", turnId: turn.id },
        "shot",
        tinyPng,
      );
      assert.ok(sampleResource);
      const numericInput = {
        maxSafe: Number.MAX_SAFE_INTEGER,
        minSafe: Number.MIN_SAFE_INTEGER,
        frac: 0.30000000000000004,
        sci: 1e25,
        zero: 0,
      };

      // Eligible ordinary completed tools -> must defer (output: null, outputDeferred: true).
      recordItem("tool-cmd", {
        kind: "tool_call",
        tool: {
          kind: "command",
          command: "echo hi",
          cwd: "/repo",
          title: "Run echo",
          actions: [{ type: "read", name: "a.ts", path: "src/a.ts" }],
        },
        status: "completed",
        output: "\u3000 ok \uFEFF",
      });
      recordItem("tool-file", {
        kind: "tool_call",
        tool: { kind: "file_change", changes: [{ path: "a.ts", change: "modify" }] },
        status: "completed",
        output: "diff --git a/a.ts b/a.ts",
      });
      recordItem("tool-web", {
        kind: "tool_call",
        tool: { kind: "web_search", query: "sqlite json_set" },
        status: "completed",
        output: "10 results",
      });
      recordItem("tool-other-nocat", {
        kind: "tool_call",
        tool: { kind: "other", name: "Read", input: numericInput, title: "Read file" },
        status: "completed",
        output: "file body",
        resources: [sampleResource],
      });
      recordItem("tool-other-readcat", {
        kind: "tool_call",
        tool: { kind: "other", name: "Grep", input: { pattern: "foo" }, category: "search" },
        status: "completed",
        output: "match line 1",
      });
      recordItem("tool-other-collabX", {
        kind: "tool_call",
        tool: { kind: "other", name: "collabX", input: {} },
        status: "completed",
        output: "not a collab_ prefix",
      });
      recordItem("tool-other-upper-collab", {
        kind: "tool_call",
        tool: { kind: "other", name: "COLLAB_wait", input: {} },
        status: "completed",
        output: "case sensitive",
      });
      recordItem("tool-mcp-thirdparty", {
        kind: "tool_call",
        tool: { kind: "mcp", server: "github", tool: "get_issue", input: { id: 7 } },
        status: "completed",
        output: "issue body",
      });
      recordItem("tool-mcp-suco-verify", {
        kind: "tool_call",
        tool: { kind: "mcp", server: "suco-verify", tool: "check", input: {} },
        status: "completed",
        output: "verify result",
      });

      // Non-deferred: semantic dependencies (Suco MCP & provider-native sub-agents / collab_*).
      recordItem("keep-suco-delegate", {
        kind: "tool_call",
        tool: { kind: "mcp", server: "suco", tool: "delegate_task", input: { title: "w" } },
        status: "completed",
        output: '{"taskId":"k1"}',
      });
      recordItem("keep-suco-status", {
        kind: "tool_call",
        tool: { kind: "mcp", server: "suco", tool: "task_status", input: { taskId: "k1" } },
        status: "completed",
        output: '{"status":"completed"}',
      });
      recordItem("keep-spawn-agent", {
        kind: "tool_call",
        tool: { kind: "other", name: "spawn_agent", input: { prompt: "go" } },
        status: "completed",
        output: "spawned",
      });
      recordItem("keep-invoke-subagent", {
        kind: "tool_call",
        tool: { kind: "other", name: "invoke_subagent", input: { Role: "Worker" } },
        status: "completed",
        output: "invoked",
      });
      recordItem("keep-legacy-task", {
        kind: "tool_call",
        tool: { kind: "other", name: "Task", input: { prompt: "legacy" } },
        status: "completed",
        output: "legacy task output",
      });
      recordItem("keep-legacy-agent", {
        kind: "tool_call",
        tool: { kind: "other", name: "Agent", input: { prompt: "legacy" } },
        status: "completed",
        output: "legacy agent output",
      });
      recordItem("keep-cat-agent", {
        kind: "tool_call",
        tool: { kind: "other", name: "custom_worker", input: {}, category: "agent" },
        status: "completed",
        output: "category agent output",
      });
      recordItem("keep-collab-wait", {
        kind: "tool_call",
        tool: { kind: "other", name: "collab_wait", input: {} },
        status: "completed",
        output: "collab status payload",
      });

      // Non-deferred: non-completed statuses, null output, empty & JS-whitespace-only outputs.
      recordItem("keep-running", {
        kind: "tool_call",
        tool: { kind: "command", command: "sleep 1", cwd: null },
        status: "running",
        output: "partial stream",
      });
      recordItem("keep-failed", {
        kind: "tool_call",
        tool: { kind: "command", command: "false", cwd: null },
        status: "failed",
        output: "exit code 1",
      });
      recordItem("keep-declined", {
        kind: "tool_call",
        tool: { kind: "command", command: "rm -rf /", cwd: null },
        status: "declined",
        output: "denied",
      });
      recordItem("keep-interrupted", {
        kind: "tool_call",
        tool: { kind: "command", command: "long", cwd: null },
        status: "interrupted",
        output: "cancelled",
      });
      recordItem("keep-null", {
        kind: "tool_call",
        tool: { kind: "command", command: "true", cwd: null },
        status: "completed",
        output: null,
      });
      recordItem("keep-empty", {
        kind: "tool_call",
        tool: { kind: "command", command: "printf ''", cwd: null },
        status: "completed",
        output: "",
      });
      recordItem("keep-ascii-ws", {
        kind: "tool_call",
        tool: { kind: "command", command: "printf ' \\t\\n\\r\\v\\f '", cwd: null },
        status: "completed",
        output: " \t\n\r\v\f ",
      });
      recordItem("keep-js-ws", {
        kind: "tool_call",
        tool: { kind: "command", command: "printf unicode-ws", cwd: null },
        status: "completed",
        output: "\u00A0\u1680\u2000\u2001\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF",
      });

      // Non-tool items remain untouched.
      recordItem("reasoning-1", { kind: "reasoning", text: "thinking carefully" });
      recordItem("compaction-1", { kind: "context_compaction", status: "completed" });
      recordItem("asst-1", { kind: "assistant_message", text: "final reply" });

      orchestrator.dispatch({
        commandId: cmdId("done"),
        command: {
          type: "turn.markCompleted",
          threadId: "t-defer",
          turnId: turn.id,
          status: "completed",
          error: null,
          usage: null,
        },
      });

      const snapshotBefore = db
        .prepare("SELECT id, content FROM items WHERE thread_id = 't-defer' ORDER BY ordinal")
        .all() as { id: string; content: string }[];

      const defaultPage = read.history("t-defer", null, 100);
      const explicitFull = read.history("t-defer", null, 100, { toolOutput: "full" });
      assert.deepEqual(explicitFull, defaultPage, "omitted and explicit full must be identical");
      for (const item of defaultPage.items) {
        if (item.kind === "tool_call") {
          assert.equal(Object.hasOwn(item, "outputDeferred"), false);
        }
      }

      const deferredPage = read.history("t-defer", null, 100, { toolOutput: "defer" });
      const fullById = new Map(defaultPage.items.map((item) => [item.id, item]));
      const deferById = new Map(deferredPage.items.map((item) => [item.id, item]));
      assert.equal(deferredPage.items.length, defaultPage.items.length);

      const expectedDeferred = new Set([
        "tool-cmd",
        "tool-file",
        "tool-web",
        "tool-other-nocat",
        "tool-other-readcat",
        "tool-other-collabX",
        "tool-other-upper-collab",
        "tool-mcp-thirdparty",
        "tool-mcp-suco-verify",
      ]);

      for (const [id, fullItem] of fullById) {
        const got = deferById.get(id)!;
        assert.equal(got.ordinal, fullItem.ordinal);
        assert.equal(got.createdAt, fullItem.createdAt);
        assert.equal(got.updatedAt, fullItem.updatedAt);
        if (expectedDeferred.has(id)) {
          assert.equal(got.kind, "tool_call");
          assert.equal(fullItem.kind, "tool_call");
          if (got.kind === "tool_call" && fullItem.kind === "tool_call") {
            assert.equal(got.output, null);
            assert.strictEqual(got.outputDeferred, true);
            assert.deepEqual(got.tool, fullItem.tool);
            assert.deepEqual(got.resources, fullItem.resources);
            assert.equal(got.status, fullItem.status);
          }
        } else {
          assert.deepEqual(got, fullItem, `item ${id} must remain verbatim under defer`);
          assert.equal(Object.hasOwn(got, "outputDeferred"), false);
        }
      }

      // DB persistence and direct reads must be completely untouched.
      const snapshotAfter = db
        .prepare("SELECT id, content FROM items WHERE thread_id = 't-defer' ORDER BY ordinal")
        .all() as { id: string; content: string }[];
      assert.deepEqual(snapshotAfter, snapshotBefore);
      const directItem = read.item("tool-cmd");
      assert.equal(directItem?.kind === "tool_call" && directItem.output, "\u3000 ok \uFEFF");
      assert.deepEqual(read.history("t-defer", null, 100, { toolOutput: "full" }), defaultPage);
    } finally {
      cleanup();
    }
  });

  test("toolOutput:'defer' sizes #historyPayloadRange from projected bytes and never materializes deferred tool bodies into V8", (t) => {
    const { db, orchestrator, read, cleanup } = setup();
    try {
      createThread(orchestrator, "t-defer-budget");
      const wsId = read.thread("t-defer-budget")!.workspaceId;
      const modelJson = JSON.stringify(THREAD_DEFAULTS.model);
      db.prepare(
        `INSERT INTO turns (id, thread_id, ordinal, status, requested_by, model, created_at, workspace_id, workspace_version)
         VALUES ('turn-d', 't-defer-budget', 1, 'completed', 'user', ?, 1000, ?, 1)`,
      ).run(modelJson, wsId);

      const insItem = db.prepare(
        `INSERT INTO items (id, thread_id, turn_id, ordinal, kind, content, created_at, updated_at)
         VALUES (?, 't-defer-budget', 'turn-d', ?, 'tool_call', ?, ?, ?)`,
      );
      const halfMiB = "Z".repeat(512 * 1024);
      for (let i = 1; i <= 40; i++) {
        const content = JSON.stringify({
          kind: "tool_call",
          tool: { kind: "command", command: `cmd-${i}`, cwd: null },
          status: "completed",
          output: `${i}:${halfMiB}`,
        });
        insItem.run(`d-item-${i}`, i, content, i * 1000, i * 1000);
      }

      const measureItemReadBytes = <T>(run: () => T) => {
        let fetchedRows = 0;
        let fetchedBytes = 0;
        const origPrepare = db.prepare.bind(db);
        const spy = t.mock.method(db, "prepare", (sql: string) => {
          const stmt = origPrepare(sql);
          if (sql.includes(" FROM items WHERE thread_id = ? AND ordinal BETWEEN ? AND ? ORDER BY ordinal")) {
            const origAll = stmt.all.bind(stmt);
            stmt.all = ((...args: unknown[]) => {
              const rows = origAll(...(args as []));
              fetchedRows += rows.length;
              for (const row of rows) fetchedBytes += Buffer.byteLength(String((row as { content: string }).content));
              return rows;
            }) as typeof stmt.all;
          }
          return stmt;
        });
        try {
          const value = run();
          return { value, fetchedRows, fetchedBytes };
        } finally {
          spy.mock.restore();
        }
      };

      const softCap = 1024 * 1024;
      // Full mode: 40 x 512 KiB items shrink to 1 item in 1 MiB budget.
      const fullRes = measureItemReadBytes(() =>
        read.history("t-defer-budget", null, 40, { maxBytes: softCap, toolOutput: "full" }),
      );
      assert.deepEqual(
        fullRes.value.items.map((i) => i.ordinal),
        [40],
      );
      assert.equal(fullRes.value.hasMore, true);
      assert.ok(fullRes.fetchedBytes > 500 * 1024);

      // Defer mode: all 40 items fit in 1 MiB across before / around / after and large outputs never cross into V8.
      const deferBefore = measureItemReadBytes(() =>
        read.history("t-defer-budget", null, 40, { maxBytes: softCap, toolOutput: "defer" }),
      );
      assert.equal(deferBefore.value.items.length, 40);
      assert.equal(deferBefore.value.hasMore, false);
      assert.equal(deferBefore.fetchedRows, 40);
      assert.ok(deferBefore.fetchedBytes < 20 * 1024, `expected tiny V8 read, got ${deferBefore.fetchedBytes}`);
      for (const item of deferBefore.value.items) {
        assert.equal(item.kind, "tool_call");
        if (item.kind === "tool_call") {
          assert.equal(item.output, null);
          assert.strictEqual(item.outputDeferred, true);
        }
      }

      const deferAround = measureItemReadBytes(() =>
        read.history("t-defer-budget", null, 40, { aroundOrdinal: 20, maxBytes: softCap, toolOutput: "defer" }),
      );
      assert.equal(deferAround.value.items.length, 40);
      assert.equal(deferAround.value.hasMore, false);
      assert.equal(deferAround.value.hasNewer, false);
      assert.ok(deferAround.fetchedBytes < 20 * 1024);

      const deferAfter = measureItemReadBytes(() =>
        read.history("t-defer-budget", null, 40, { afterOrdinal: 5, maxBytes: softCap, toolOutput: "defer" }),
      );
      assert.equal(deferAfter.value.items.length, 35);
      assert.equal(deferAfter.value.items[0]!.ordinal, 6);
      assert.equal(deferAfter.value.hasMore, true);
      assert.equal(deferAfter.value.hasNewer, false);
      assert.ok(deferAfter.fetchedBytes < 20 * 1024);

      // Non-deferred semantic exception (Suco MCP) still counts its full output bytes in #historyPayloadRange.
      createThread(orchestrator, "t-defer-mixed");
      const mixedWs = read.thread("t-defer-mixed")!.workspaceId;
      db.prepare(
        `INSERT INTO turns (id, thread_id, ordinal, status, requested_by, model, created_at, workspace_id, workspace_version)
         VALUES ('turn-m', 't-defer-mixed', 1, 'completed', 'user', ?, 1000, ?, 1)`,
      ).run(modelJson, mixedWs);
      for (let i = 1; i <= 3; i++) {
        db.prepare(
          `INSERT INTO items (id, thread_id, turn_id, ordinal, kind, content, created_at, updated_at)
           VALUES (?, 't-defer-mixed', 'turn-m', ?, 'tool_call', ?, ?, ?)`,
        ).run(
          `suco-${i}`,
          i,
          JSON.stringify({
            kind: "tool_call",
            tool: { kind: "mcp", server: "suco", tool: "task_status", input: { taskId: `k${i}` } },
            status: "completed",
            output: `${i}:${halfMiB}`,
          }),
          i * 1000,
          i * 1000,
        );
      }
      const mixedRes = measureItemReadBytes(() =>
        read.history("t-defer-mixed", null, 10, { maxBytes: softCap, toolOutput: "defer" }),
      );
      assert.deepEqual(
        mixedRes.value.items.map((i) => i.ordinal),
        [3],
      );
      assert.equal(mixedRes.value.hasMore, true);
      assert.equal(mixedRes.value.items[0]!.kind === "tool_call" && mixedRes.value.items[0]!.outputDeferred, undefined);
    } finally {
      cleanup();
    }
  });
});
