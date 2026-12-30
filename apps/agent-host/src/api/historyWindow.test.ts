import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { describe, test } from "node:test";
import {
  MAX_FRAME_BYTES,
  PAIR_PATH,
  parseRpcResult,
  type Item,
  type ProviderItemContent,
  type Scope,
  type ViewHistory,
} from "@suco/protocol";
import { HISTORY_PAGE_BYTES } from "./historyPage.ts";
import { FakeAdapter } from "../harnesses/fake/adapter.ts";
import { startHost } from "../host.ts";
import { makeTempDir } from "../temp.ts";
import { THREAD_DEFAULTS } from "../testing/fixtures.ts";
import { newSecret, TestSocket } from "../testing/hostClient.ts";

let cmdSeq = 0;
const nextCmd = (prefix: string) => `${prefix}-${++cmdSeq}`;

async function startTestHost() {
  const secret = newSecret();
  const scratchRoot = makeTempDir("suco-rpc-history-window-");
  const adapter = new FakeAdapter({ provider: "codex" });
  const host = await startHost({
    secret,
    databasePath: ":memory:",
    mode: "daemon",
    portBase: 0,
    log: () => {},
    adapters: () => [adapter],
    quotaIntervalMs: 0,
    scratchRoot,
  });
  await host.providers.refresh("codex");
  const close = async () => {
    await host.close();
    rmSync(scratchRoot, { recursive: true, force: true });
  };
  return { host, secret, adapter, close };
}

async function createPairedSocket(hostPort: number, admin: TestSocket, scopes: Scope[]): Promise<TestSocket> {
  const pairing = await admin.request("auth.createPairing", {
    subjectId: `sub-${scopes.join("-")}`,
    scopes,
    ttlMs: 60_000,
  });
  assert.equal(pairing.type, "response");
  const { pairingCode } = pairing.result as { pairingCode: string };
  const res = await fetch(`http://127.0.0.1:${hostPort}${PAIR_PATH}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      pairingCode,
      deviceId: `dev-id-${scopes.join("-")}`,
      deviceName: `dev-${scopes.join("-")}`,
    }),
  });
  assert.equal(res.status, 200);
  const { sessionToken } = (await res.json()) as { sessionToken: string };
  return TestSocket.resume(hostPort, sessionToken);
}

function recordCompletedTurn(
  host: Awaited<ReturnType<typeof startHost>>,
  threadId: string,
  label: string,
  replyText: string,
  options: { error?: string; nativeTurnId?: string } = {},
) {
  host.orchestrator.dispatch({
    commandId: nextCmd("send"),
    command: { type: "thread.sendMessage", threadId, messageId: `u-${threadId}-${label}`, text: `ask:${label}` },
  });
  const turn = host.orchestrator.readModel.activeTurn(threadId)!;
  host.orchestrator.dispatch({
    commandId: nextCmd("start"),
    command: {
      type: "turn.markStarted",
      threadId,
      turnId: turn.id,
      nativeTurnId: options.nativeTurnId ?? `secret-native-turn-${label}`,
      conversation: `secret-native-conv-${threadId}`,
    },
  });
  host.orchestrator.dispatch({
    commandId: nextCmd("reply"),
    command: {
      type: "item.record",
      threadId,
      turnId: turn.id,
      itemId: `a-${threadId}-${label}`,
      content: { kind: "assistant_message", text: replyText },
    },
  });
  host.orchestrator.dispatch({
    commandId: nextCmd("done"),
    command: {
      type: "turn.markCompleted",
      threadId,
      turnId: turn.id,
      status: options.error ? "failed" : "completed",
      error: options.error ?? null,
      usage: null,
    },
  });
  return turn;
}

describe("thread.history RPC & WebSocket bidirectional window integration", () => {
  test("enforces params, permissions, turn redaction, OpenUI search, multi-session isolation, and no wire sequence", async () => {
    const { host, secret, close } = await startTestHost();
    try {
      const admin = await TestSocket.open(host.port, secret);
      const reader = await createPairedSocket(host.port, admin, ["read"]);
      const writerOnly = await createPairedSocket(host.port, admin, ["write"]);

      const codexThread = {
        ...THREAD_DEFAULTS,
        model: { ...THREAD_DEFAULTS.model, provider: "codex" as const },
      };
      for (const tid of ["t-one", "t-two"]) {
        host.orchestrator.dispatch({
          commandId: nextCmd("create"),
          command: { type: "thread.create", threadId: tid, projectId: null, title: tid, ...codexThread },
        });
      }

      const openUiText = '```openui\nroot = Col([Title("双向窗口看板"), Text("支持前后翻页")])\n```';
      recordCompletedTurn(host, "t-one", "1", "reply-1");
      recordCompletedTurn(host, "t-one", "2", openUiText, {
        error: "boom in secret-native-conv-t-one",
        nativeTurnId: "secret-turn-id-2",
      });
      recordCompletedTurn(host, "t-one", "3", "reply-3");
      recordCompletedTurn(host, "t-two", "1", "other-thread-reply");

      // Permission check: write-only session is forbidden for all history window modes.
      for (const params of [
        { threadId: "t-one", beforeOrdinal: null, limit: 10 },
        { threadId: "t-one", beforeOrdinal: null, aroundOrdinal: 3, limit: 10 },
        { threadId: "t-one", beforeOrdinal: null, afterOrdinal: 2, limit: 10 },
      ]) {
        const denied = await writerOnly.request("thread.history", params);
        assert.equal(denied.type, "responseError");
        if (denied.type === "responseError") assert.equal(denied.error.code, "forbidden");
      }

      // Invalid parameter combinations rejected with invalid_params.
      for (const bad of [
        { threadId: "t-one", beforeOrdinal: 4, aroundOrdinal: 3, limit: 10 },
        { threadId: "t-one", beforeOrdinal: 4, afterOrdinal: 2, limit: 10 },
        { threadId: "t-one", beforeOrdinal: null, aroundOrdinal: 3, afterOrdinal: 2, limit: 10 },
        { threadId: "t-one", beforeOrdinal: null, aroundOrdinal: 0, limit: 10 },
        { threadId: "t-one", beforeOrdinal: null, afterOrdinal: -1, limit: 10 },
      ]) {
        const invalid = await reader.request("thread.history", bad);
        assert.equal(invalid.type, "responseError");
        if (invalid.type === "responseError") assert.equal(invalid.error.code, "invalid_params");
      }

      // Legacy beforeOrdinal query: no hasNewer, no sequence.
      const legacyResp = await reader.request("thread.history", { threadId: "t-one", beforeOrdinal: null, limit: 2 });
      assert.equal(legacyResp.type, "response");
      if (legacyResp.type === "response") {
        const raw = legacyResp.result as Record<string, unknown>;
        assert.equal(Object.hasOwn(raw, "sequence"), false);
        assert.equal(Object.hasOwn(raw, "hasNewer"), false);
        const page = parseRpcResult("thread.history", raw);
        assert.deepEqual(
          page.items.map((i) => i.ordinal),
          [5, 6],
        );
        assert.equal(page.hasMore, true);
      }

      // aroundOrdinal query: includes OpenUI search, redacts nativeTurnId & turn.error, no sequence, hasNewer boolean.
      const aroundResp = await reader.request("thread.history", {
        threadId: "t-one",
        beforeOrdinal: null,
        aroundOrdinal: 4,
        limit: 2,
      });
      assert.equal(aroundResp.type, "response");
      if (aroundResp.type === "response") {
        const raw = aroundResp.result as Record<string, unknown>;
        assert.equal(Object.hasOwn(raw, "sequence"), false);
        const page: ViewHistory = parseRpcResult("thread.history", raw);
        assert.deepEqual(
          page.items.map((i) => i.ordinal),
          [4, 5],
        );
        assert.equal(page.hasMore, true);
        assert.equal(page.hasNewer, true);
        const openUiItem = page.items.find((i): i is Extract<Item, { kind: "assistant_message" }> => i.ordinal === 4);
        assert.ok(openUiItem?.openUiSearch?.length === 1);
        assert.ok(openUiItem.openUiSearch[0]!.text.includes("双向窗口看板"));
        for (const turn of page.turns) {
          assert.equal(turn.threadId, "t-one");
          assert.equal(turn.nativeTurnId, null);
          assert.doesNotMatch(turn.error ?? "", /secret-native-conv-t-one/);
        }
      }

      // afterOrdinal query: strictly greater than cursor, no sequence, multi-session isolated.
      const afterResp = await reader.request("thread.history", {
        threadId: "t-one",
        beforeOrdinal: null,
        afterOrdinal: 3,
        limit: 2,
      });
      assert.equal(afterResp.type, "response");
      if (afterResp.type === "response") {
        const raw = afterResp.result as Record<string, unknown>;
        assert.equal(Object.hasOwn(raw, "sequence"), false);
        const page = parseRpcResult("thread.history", raw);
        assert.deepEqual(
          page.items.map((i) => i.ordinal),
          [4, 5],
        );
        assert.equal(page.hasMore, true);
        assert.equal(page.hasNewer, true);
        for (const item of page.items) assert.equal(item.threadId, "t-one");
      }

      reader.close();
      writerOnly.close();
      admin.close();
    } finally {
      await close();
    }
  });

  test("handles 1 MiB soft cap, directional paging, single >1 MiB item, and >8 MiB frame_too_large without dropping socket", async () => {
    const { host, secret, close } = await startTestHost();
    try {
      const socket = await TestSocket.open(host.port, secret);
      const codexThread = {
        ...THREAD_DEFAULTS,
        model: { ...THREAD_DEFAULTS.model, provider: "codex" as const },
      };
      host.orchestrator.dispatch({
        commandId: nextCmd("create"),
        command: { type: "thread.create", threadId: "t-big", projectId: null, title: "big", ...codexThread },
      });

      // 3 turns with 450 KiB replies (ordinals 1..6): 2 replies fit in 1 MiB, 3 do not.
      recordCompletedTurn(host, "t-big", "b1", "A".repeat(450 * 1024));
      recordCompletedTurn(host, "t-big", "b2", "B".repeat(450 * 1024));
      recordCompletedTurn(host, "t-big", "b3", "C".repeat(450 * 1024));

      // Forward paging from ordinal 1 must keep the near-cursor entries (2, 3, 4) and set hasNewer=true, never jump to end.
      const afterResp = await socket.request("thread.history", {
        threadId: "t-big",
        beforeOrdinal: null,
        afterOrdinal: 1,
        limit: 10,
      });
      assert.equal(afterResp.type, "response");
      if (afterResp.type === "response") {
        const page = parseRpcResult("thread.history", afterResp.result);
        assert.ok(Buffer.byteLength(JSON.stringify(page)) <= HISTORY_PAGE_BYTES);
        assert.equal(page.items[0]!.ordinal, 2, "afterOrdinal must keep near-cursor entry");
        assert.equal(page.hasMore, true);
        assert.equal(page.hasNewer, true);
      }

      // Single >1 MiB (1.4 MiB) item with OpenUI fence: aroundOrdinal keeps anchor alone (strips openUiSearch), succeeds < 8 MiB.
      recordCompletedTurn(
        host,
        "t-big",
        "huge",
        `${"H".repeat(1_400_000)}\n\`\`\`openui\nroot = Text("大条目")\n\`\`\``,
      ); // ordinals 7 (user), 8 (huge assistant)
      recordCompletedTurn(host, "t-big", "tail", "tail-reply"); // ordinals 9, 10

      const hugeAnchorResp = await socket.request("thread.history", {
        threadId: "t-big",
        beforeOrdinal: null,
        aroundOrdinal: 8,
        limit: 10,
      });
      assert.equal(hugeAnchorResp.type, "response");
      if (hugeAnchorResp.type === "response") {
        const page = parseRpcResult("thread.history", hugeAnchorResp.result);
        assert.deepEqual(
          page.items.map((i) => i.ordinal),
          [8],
        );
        assert.equal(page.hasMore, true);
        assert.equal(page.hasNewer, true);
        assert.equal(page.items[0]!.kind === "assistant_message" && page.items[0]!.openUiSearch, undefined);
      }

      // Forward paging right after the 1.4 MiB item reaches the tail cleanly.
      const tailResp = await socket.request("thread.history", {
        threadId: "t-big",
        beforeOrdinal: null,
        afterOrdinal: 8,
        limit: 10,
      });
      assert.equal(tailResp.type, "response");
      if (tailResp.type === "response") {
        const page = parseRpcResult("thread.history", tailResp.result);
        assert.deepEqual(
          page.items.map((i) => i.ordinal),
          [9, 10],
        );
        assert.equal(page.hasMore, true);
        assert.equal(page.hasNewer, false);
      }

      // Single entry exceeding strict 8 MiB WS frame limit returns frame_too_large without dropping the socket.
      recordCompletedTurn(host, "t-big", "giant", "G".repeat(MAX_FRAME_BYTES)); // ordinals 11, 12
      const tooLarge = await socket.request("thread.history", {
        threadId: "t-big",
        beforeOrdinal: null,
        aroundOrdinal: 12,
        limit: 5,
      });
      assert.equal(tooLarge.type, "responseError");
      if (tooLarge.type === "responseError") assert.equal(tooLarge.error.code, "frame_too_large");

      // Socket stays open and healthy for subsequent requests.
      const ping = await socket.request("host.ping", {});
      assert.equal(ping.type, "response");

      socket.close();
    } finally {
      await close();
    }
  });

  test("bounds full-row SQLite reads on 100 x 512 KiB history RPC requests across before/around/after", async (t) => {
    const { host, secret, close } = await startTestHost();
    try {
      const socket = await TestSocket.open(host.port, secret);
      const codexThread = {
        ...THREAD_DEFAULTS,
        model: { ...THREAD_DEFAULTS.model, provider: "codex" as const },
      };
      host.orchestrator.dispatch({
        commandId: nextCmd("create"),
        command: { type: "thread.create", threadId: "t-peak", projectId: null, title: "peak", ...codexThread },
      });
      const wsId = host.orchestrator.readModel.thread("t-peak")!.workspaceId;
      const modelJson = JSON.stringify(codexThread.model);
      const insTurn = host.db.prepare(
        `INSERT INTO turns (id, thread_id, ordinal, status, requested_by, model, created_at, workspace_id, workspace_version)
         VALUES (?, 't-peak', ?, 'completed', 'user', ?, ?, ?, 1)`,
      );
      const insItem = host.db.prepare(
        `INSERT INTO items (id, thread_id, turn_id, ordinal, kind, content, created_at, updated_at)
         VALUES (?, 't-peak', ?, ?, 'assistant_message', ?, ?, ?)`,
      );
      const halfMiBPrefix = "x".repeat(512 * 1024);
      for (let i = 1; i <= 100; i++) {
        insTurn.run(`turn-p-${i}`, i, modelJson, i * 1000, wsId);
        // Include distinct OpenUI fences so eager projection across discarded entries would do extra work.
        const text = `${halfMiBPrefix}\n\`\`\`openui\nroot = Text("卡片 ${i}")\n\`\`\``;
        insItem.run(
          `item-p-${i}`,
          `turn-p-${i}`,
          i,
          JSON.stringify({ kind: "assistant_message", text }),
          i * 1000,
          i * 1000,
        );
      }

      const measureRpc = async (params: Record<string, unknown>) => {
        let fullItemRows = 0;
        const origPrepare = host.db.prepare.bind(host.db);
        const spy = t.mock.method(host.db, "prepare", (sql: string) => {
          const stmt = origPrepare(sql);
          if (sql.startsWith("SELECT * FROM items ")) {
            const origAll = stmt.all.bind(stmt);
            stmt.all = ((...args: unknown[]) => {
              const rows = origAll(...(args as []));
              fullItemRows += rows.length;
              return rows;
            }) as typeof stmt.all;
          }
          return stmt;
        });
        try {
          const resp = await socket.request("thread.history", params);
          return { resp, fullItemRows };
        } finally {
          spy.mock.restore();
        }
      };

      const before = await measureRpc({ threadId: "t-peak", beforeOrdinal: null, limit: 100 });
      assert.equal(before.resp.type, "response");
      assert.equal(before.fullItemRows, 1, "before RPC must not materialize all 100 x 512 KiB rows");
      if (before.resp.type === "response") {
        const raw = before.resp.result as Record<string, unknown>;
        assert.equal(Object.hasOwn(raw, "sequence"), false);
        assert.equal(Object.hasOwn(raw, "hasNewer"), false);
        const page = parseRpcResult("thread.history", raw);
        assert.deepEqual(
          page.items.map((i) => i.ordinal),
          [100],
        );
        assert.equal(page.hasMore, true);
        assert.equal(page.items[0]!.kind === "assistant_message" && page.items[0]!.openUiSearch?.length, 1);
      }

      const around = await measureRpc({ threadId: "t-peak", beforeOrdinal: null, aroundOrdinal: 50, limit: 100 });
      assert.equal(around.resp.type, "response");
      assert.equal(around.fullItemRows, 1, "around RPC must materialize only the anchored row");
      if (around.resp.type === "response") {
        const page = parseRpcResult("thread.history", around.resp.result);
        assert.deepEqual(
          page.items.map((i) => i.ordinal),
          [50],
        );
        assert.equal(page.hasMore, true);
        assert.equal(page.hasNewer, true);
      }

      const after = await measureRpc({ threadId: "t-peak", beforeOrdinal: null, afterOrdinal: 20, limit: 100 });
      assert.equal(after.resp.type, "response");
      assert.equal(after.fullItemRows, 1, "after RPC must materialize only the near-cursor row");
      if (after.resp.type === "response") {
        const page = parseRpcResult("thread.history", after.resp.result);
        assert.deepEqual(
          page.items.map((i) => i.ordinal),
          [21],
        );
        assert.equal(page.hasMore, true);
        assert.equal(page.hasNewer, true);
      }

      socket.close();
    } finally {
      await close();
    }
  });

  test("thread.history toolOutput:'defer' is opt-in, preserves semantic/resource/OpenUI/DB invariants, and expands byte windows under 1 MiB & 8 MiB", async () => {
    const { host, secret, close } = await startTestHost();
    try {
      const admin = await TestSocket.open(host.port, secret);
      const reader = await createPairedSocket(host.port, admin, ["read"]);
      const writerOnly = await createPairedSocket(host.port, admin, ["write"]);
      const codexThread = {
        ...THREAD_DEFAULTS,
        model: { ...THREAD_DEFAULTS.model, provider: "codex" as const },
      };
      host.orchestrator.dispatch({
        commandId: nextCmd("create"),
        command: { type: "thread.create", threadId: "t-tool-defer", projectId: null, title: "defer", ...codexThread },
      });

      // Reject invalid toolOutput values and write-only sessions.
      for (const badToolOutput of [true, "summary", 1]) {
        const invalid = await reader.request("thread.history", {
          threadId: "t-tool-defer",
          beforeOrdinal: null,
          limit: 10,
          toolOutput: badToolOutput,
        });
        assert.equal(invalid.type, "responseError");
        if (invalid.type === "responseError") assert.equal(invalid.error.code, "invalid_params");
      }
      const denied = await writerOnly.request("thread.history", {
        threadId: "t-tool-defer",
        beforeOrdinal: null,
        limit: 10,
        toolOutput: "defer",
      });
      assert.equal(denied.type, "responseError");
      if (denied.type === "responseError") assert.equal(denied.error.code, "forbidden");

      // Record one turn containing ordinary tools (including a real image artifact), semantic exceptions,
      // non-completed / whitespace tools, and an OpenUI assistant message.
      host.orchestrator.dispatch({
        commandId: nextCmd("send"),
        command: { type: "thread.sendMessage", threadId: "t-tool-defer", messageId: "u-defer", text: "inspect" },
      });
      const turn = host.orchestrator.readModel.activeTurn("t-tool-defer")!;
      host.orchestrator.dispatch({
        commandId: nextCmd("start"),
        command: {
          type: "turn.markStarted",
          threadId: "t-tool-defer",
          turnId: turn.id,
          nativeTurnId: "secret-native-defer",
          conversation: "secret-conv-defer",
        },
      });

      const tinyPng = Buffer.from(
        "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082",
        "hex",
      );
      const imageRef = host.orchestrator.resources.saveImageSync(
        { threadId: "t-tool-defer", turnId: turn.id },
        "shot",
        tinyPng,
      );
      assert.ok(imageRef);

      const addItem = (itemId: string, content: ProviderItemContent) => {
        host.orchestrator.dispatch({
          commandId: nextCmd("item"),
          command: { type: "item.record", threadId: "t-tool-defer", turnId: turn.id, itemId, content },
        });
      };

      addItem("cmd-with-img", {
        kind: "tool_call",
        tool: { kind: "command", command: "capture", cwd: null },
        status: "completed",
        output: "captured stdout",
        resources: [imageRef],
      });
      addItem("other-plain", {
        kind: "tool_call",
        tool: { kind: "other", name: "Read", input: { path: "a.ts" } },
        status: "completed",
        output: "const a = 1;",
      });
      addItem("suco-mcp", {
        kind: "tool_call",
        tool: { kind: "mcp", server: "suco", tool: "delegate_task", input: { title: "sub" } },
        status: "completed",
        output: '{"taskId":"t1"}',
      });
      addItem("native-spawn", {
        kind: "tool_call",
        tool: { kind: "other", name: "spawn_agent", input: { prompt: "check" } },
        status: "completed",
        output: "spawned ok",
      });
      addItem("native-collab", {
        kind: "tool_call",
        tool: { kind: "other", name: "collab_wait", input: {} },
        status: "completed",
        output: "collab ok",
      });
      addItem("tool-failed", {
        kind: "tool_call",
        tool: { kind: "command", command: "exit 1", cwd: null },
        status: "failed",
        output: "boom",
      });
      addItem("tool-js-ws", {
        kind: "tool_call",
        tool: { kind: "command", command: "ws", cwd: null },
        status: "completed",
        output: "\u00A0\u3000\uFEFF",
      });
      addItem("asst-openui", {
        kind: "assistant_message",
        text: '```openui\nroot = Text("摘要可见")\n```',
      });
      host.orchestrator.dispatch({
        commandId: nextCmd("done"),
        command: {
          type: "turn.markCompleted",
          threadId: "t-tool-defer",
          turnId: turn.id,
          status: "completed",
          error: null,
          usage: null,
        },
      });

      // Legacy omitted vs explicit full match identically and never emit outputDeferred.
      const legacyResp = await reader.request("thread.history", {
        threadId: "t-tool-defer",
        beforeOrdinal: null,
        limit: 20,
      });
      const fullResp = await reader.request("thread.history", {
        threadId: "t-tool-defer",
        beforeOrdinal: null,
        limit: 20,
        toolOutput: "full",
      });
      assert.equal(legacyResp.type, "response");
      assert.equal(fullResp.type, "response");
      if (legacyResp.type === "response" && fullResp.type === "response") {
        assert.equal(Object.hasOwn(legacyResp.result as Record<string, unknown>, "hasNewer"), false);
        assert.equal(Object.hasOwn(legacyResp.result as Record<string, unknown>, "sequence"), false);
        assert.deepEqual(fullResp.result, legacyResp.result);
      }

      // Defer mode across before / around / after.
      const deferBefore = await reader.request("thread.history", {
        threadId: "t-tool-defer",
        beforeOrdinal: null,
        limit: 20,
        toolOutput: "defer",
      });
      assert.equal(deferBefore.type, "response");
      if (deferBefore.type === "response") {
        const raw = deferBefore.result as Record<string, unknown>;
        assert.equal(Object.hasOwn(raw, "hasNewer"), false);
        assert.equal(Object.hasOwn(raw, "sequence"), false);
        const page = parseRpcResult("thread.history", raw);
        const byId = new Map(page.items.map((item) => [item.id, item]));

        const cmdImg = byId.get("cmd-with-img")!;
        assert.equal(cmdImg.kind, "tool_call");
        if (cmdImg.kind === "tool_call") {
          assert.equal(cmdImg.output, null);
          assert.strictEqual(cmdImg.outputDeferred, true);
          assert.deepEqual(cmdImg.resources, [imageRef]);
        }
        const plainOther = byId.get("other-plain")!;
        assert.equal(plainOther.kind, "tool_call");
        if (plainOther.kind === "tool_call") {
          assert.equal(plainOther.output, null);
          assert.strictEqual(plainOther.outputDeferred, true);
        }
        for (const [id, expectedOut] of [
          ["suco-mcp", '{"taskId":"t1"}'],
          ["native-spawn", "spawned ok"],
          ["native-collab", "collab ok"],
          ["tool-failed", "boom"],
          ["tool-js-ws", "\u00A0\u3000\uFEFF"],
        ] as const) {
          const item = byId.get(id)!;
          assert.equal(item.kind, "tool_call");
          if (item.kind === "tool_call") {
            assert.equal(item.output, expectedOut);
            assert.equal(Object.hasOwn(item, "outputDeferred"), false);
          }
        }
        const asst = byId.get("asst-openui")!;
        assert.equal(asst.kind === "assistant_message" && asst.openUiSearch?.length, 1);
        assert.equal(page.turns[0]!.nativeTurnId, null);
      }

      const deferAround = await reader.request("thread.history", {
        threadId: "t-tool-defer",
        beforeOrdinal: null,
        aroundOrdinal: 3,
        limit: 3,
        toolOutput: "defer",
      });
      assert.equal(deferAround.type, "response");
      if (deferAround.type === "response") {
        const page = parseRpcResult("thread.history", deferAround.result);
        assert.deepEqual(
          page.items.map((i) => i.id),
          ["cmd-with-img", "other-plain", "suco-mcp"],
        );
        assert.equal(page.hasMore, true);
        assert.equal(page.hasNewer, true);
      }

      const deferAfter = await reader.request("thread.history", {
        threadId: "t-tool-defer",
        beforeOrdinal: null,
        afterOrdinal: 2,
        limit: 3,
        toolOutput: "defer",
      });
      assert.equal(deferAfter.type, "response");
      if (deferAfter.type === "response") {
        const page = parseRpcResult("thread.history", deferAfter.result);
        assert.deepEqual(
          page.items.map((i) => i.id),
          ["other-plain", "suco-mcp", "native-spawn"],
        );
        assert.equal(page.hasMore, true);
        assert.equal(page.hasNewer, true);
      }

      // Wire byte-window comparison (defer vs full) + >8 MiB tool output handled cleanly under defer.
      host.orchestrator.dispatch({
        commandId: nextCmd("create"),
        command: { type: "thread.create", threadId: "t-tool-bytes", projectId: null, title: "bytes", ...codexThread },
      });
      const wsId = host.orchestrator.readModel.thread("t-tool-bytes")!.workspaceId;
      host.db
        .prepare(
          `INSERT INTO turns (id, thread_id, ordinal, status, requested_by, model, created_at, workspace_id, workspace_version)
           VALUES ('turn-tb', 't-tool-bytes', 1, 'completed', 'user', ?, 1000, ?, 1)`,
        )
        .run(JSON.stringify(codexThread.model), wsId);
      const insTool = host.db.prepare(
        `INSERT INTO items (id, thread_id, turn_id, ordinal, kind, content, created_at, updated_at)
         VALUES (?, 't-tool-bytes', 'turn-tb', ?, 'tool_call', ?, ?, ?)`,
      );
      const chunk450KiB = "T".repeat(450 * 1024);
      for (let i = 1; i <= 6; i++) {
        insTool.run(
          `tb-${i}`,
          i,
          JSON.stringify({
            kind: "tool_call",
            tool: { kind: "command", command: `run-${i}`, cwd: null },
            status: "completed",
            output: `${i}:${chunk450KiB}`,
          }),
          i * 1000,
          i * 1000,
        );
      }

      const fullBudgetResp = await reader.request("thread.history", {
        threadId: "t-tool-bytes",
        beforeOrdinal: null,
        afterOrdinal: 1,
        limit: 10,
        toolOutput: "full",
      });
      const deferBudgetResp = await reader.request("thread.history", {
        threadId: "t-tool-bytes",
        beforeOrdinal: null,
        afterOrdinal: 1,
        limit: 10,
        toolOutput: "defer",
      });
      assert.equal(fullBudgetResp.type, "response");
      assert.equal(deferBudgetResp.type, "response");
      if (fullBudgetResp.type === "response" && deferBudgetResp.type === "response") {
        const fullPage = parseRpcResult("thread.history", fullBudgetResp.result);
        const deferPage = parseRpcResult("thread.history", deferBudgetResp.result);
        assert.ok(fullPage.items.length <= 2, `full mode must cap at 1 MiB, got ${fullPage.items.length}`);
        assert.equal(fullPage.hasNewer, true);
        assert.deepEqual(
          deferPage.items.map((i) => i.ordinal),
          [2, 3, 4, 5, 6],
        );
        assert.equal(deferPage.hasMore, true);
        assert.equal(deferPage.hasNewer, false);
        assert.ok(Buffer.byteLength(JSON.stringify(deferPage)) < 4 * 1024);
      }

      // Single >8 MiB tool output: full fails with frame_too_large, defer succeeds cleanly under 1 MiB.
      insTool.run(
        "tb-giant",
        7,
        JSON.stringify({
          kind: "tool_call",
          tool: { kind: "command", command: "cat huge.bin", cwd: null },
          status: "completed",
          output: "G".repeat(MAX_FRAME_BYTES),
        }),
        7000,
        7000,
      );
      const giantFull = await reader.request("thread.history", {
        threadId: "t-tool-bytes",
        beforeOrdinal: null,
        aroundOrdinal: 7,
        limit: 1,
        toolOutput: "full",
      });
      assert.equal(giantFull.type, "responseError");
      if (giantFull.type === "responseError") assert.equal(giantFull.error.code, "frame_too_large");

      const giantDefer = await reader.request("thread.history", {
        threadId: "t-tool-bytes",
        beforeOrdinal: null,
        aroundOrdinal: 7,
        limit: 1,
        toolOutput: "defer",
      });
      assert.equal(giantDefer.type, "response");
      if (giantDefer.type === "response") {
        const page = parseRpcResult("thread.history", giantDefer.result);
        assert.equal(page.items.length, 1);
        assert.equal(page.items[0]!.id, "tb-giant");
        assert.equal(page.items[0]!.kind === "tool_call" && page.items[0]!.output, null);
        assert.equal(page.items[0]!.kind === "tool_call" && page.items[0]!.outputDeferred, true);
      }

      // Subsequent full read on t-tool-defer proves persisted output is still intact.
      const fullAfterDefer = await reader.request("thread.history", {
        threadId: "t-tool-defer",
        beforeOrdinal: null,
        limit: 20,
        toolOutput: "full",
      });
      assert.equal(fullAfterDefer.type, "response");
      if (fullAfterDefer.type === "response") {
        assert.deepEqual(fullAfterDefer.result, fullResp.type === "response" ? fullResp.result : null);
      }

      reader.close();
      writerOnly.close();
      admin.close();
    } finally {
      await close();
    }
  });
});
