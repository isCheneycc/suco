import assert from "node:assert/strict";
import { test } from "node:test";
import { type CodexAppServer, RpcError } from "./appServer.ts";
import { predictionText, samplePrompt } from "./prediction.ts";

test("keep a short user line and suppress abstentions, commands and non-text samples", () => {
  assert.equal(predictionText("  修复这两个类型错误 "), "修复这两个类型错误");
  assert.equal(predictionText("Fix the failing tests"), "Fix the failing tests");
  for (const raw of [null, 12, "", "...", "NO_PREDICTION.", "one\ntwo", "/goal x", "[Suco] done", "x".repeat(121)]) {
    assert.equal(predictionText(raw), null);
  }
});

test("sample only the expected turn, cancel by RPC id and ignore a late response", async () => {
  const abort = new AbortController();
  const calls: string[] = [];
  const server = {
    request: async (method: string, params: Record<string, unknown>, _timeout: number, onId?: (id: number) => void) => {
      calls.push(method);
      if (method === "thread/sample/cancel") {
        assert.deepEqual(params, { requestId: 75 });
        return {};
      }
      assert.equal(params.threadId, "native");
      assert.equal(params.effort, "low");
      assert.equal(params.model, undefined);
      onId?.(75);
      return { sourceTurnId: "new", text: "Fix those errors" };
    },
  } as unknown as CodexAppServer;
  assert.equal(await samplePrompt(server, "native", "old", abort.signal), null);
  assert.equal(await samplePrompt(server, "native", "new", abort.signal), "Fix those errors");
  const late = samplePrompt(server, "native", "new", abort.signal);
  abort.abort();
  assert.equal(await late, null);
  assert.deepEqual(calls, ["thread/sample", "thread/sample", "thread/sample", "thread/sample/cancel"]);
});

test("only remember unsupported sampling for this server and surface transient errors", async () => {
  let calls = 0;
  const server = {
    request: async () => {
      calls++;
      throw new RpcError("thread/sample", calls === 1 ? -32600 : -32601, "unavailable");
    },
  } as unknown as CodexAppServer;
  const ask = () => samplePrompt(server, "native", "turn", new AbortController().signal);
  await assert.rejects(ask(), /unavailable/);
  assert.equal(await ask(), null);
  assert.equal(await ask(), null);
  assert.equal(calls, 2);
});

test("a local timeout cancels the original sample once and preserves the timeout error", async () => {
  const error = new Error("thread/sample timed out");
  const abort = new AbortController();
  const cancellations: unknown[] = [];
  const server = {
    request: async (method: string, params: unknown, _timeout: number, onId?: (id: number) => void) => {
      if (method === "thread/sample") {
        onId?.(42);
        throw error;
      }
      cancellations.push([method, params]);
      throw new Error("cancel unavailable");
    },
  } as unknown as CodexAppServer;
  await assert.rejects(samplePrompt(server, "native", "turn", abort.signal), (cause) => cause === error);
  abort.abort();
  assert.deepEqual(cancellations, [["thread/sample/cancel", { requestId: 42 }]]);
});
