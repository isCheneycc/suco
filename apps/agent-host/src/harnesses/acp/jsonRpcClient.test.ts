import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { AcpJsonRpcClient, AcpRpcError, type AcpTransport } from "./jsonRpcClient.ts";

function fixture(overrides: Partial<AcpTransport> = {}) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const messages: string[] = [];
  let exit!: () => void;
  const exited = new Promise<{ code: number; signal: null }>((resolve) => {
    exit = () => resolve({ code: 0, signal: null });
  });
  const client = new AcpJsonRpcClient(
    {
      stdin,
      stdout,
      exited,
      close: async () => {
        exit();
      },
      kill: async () => true,
      ...overrides,
    },
    (...parts) => messages.push(parts.join(" ")),
    "test",
    (text) => text.replaceAll("private-marker", "[REDACTED]"),
  );
  const send = (value: unknown) => stdout.write(JSON.stringify(value) + "\n");
  return { client, stdout, send, messages, exit };
}

test("ignores malformed input without exposing raw stdout or losing the next ACP response", async () => {
  const { client, stdout, send, messages } = fixture();
  const updates: string[] = [];
  client.onNotification(({ method }) => updates.push(method));
  const request = client.request("initialize");
  stdout.write("invalid private-marker\n");
  for (const frame of [null, [], "string", 1, true, {}, { method: true }, { jsonrpc: "2.0", method: [] }]) send(frame);
  send({ jsonrpc: "2.0", method: "session/update", params: {} });
  send({ jsonrpc: "2.0", id: 1, result: { protocolVersion: 1 } });
  assert.deepEqual(await request, { protocolVersion: 1 });
  assert.deepEqual(updates, ["session/update"]);
  assert.ok(!messages.join(" ").includes("private-marker"));
  await client.close();
});

test("a malformed response cannot confirm a configuration change", async () => {
  const { client, send } = fixture();
  for (const [index, fields] of [
    {},
    { error: null },
    { error: {} },
    { result: {}, error: { code: 1, message: "bad" } },
  ].entries()) {
    const request = client.request("session/set_model");
    send({ jsonrpc: "2.0", id: index + 1, ...fields });
    await assert.rejects(request, /invalid JSON-RPC reply/);
  }
  await client.close();
});

test("private ACP connections redact RPC diagnostics before they reach callers", async () => {
  const { client, send } = fixture();
  const request = client.request("session/new");
  send({
    jsonrpc: "2.0",
    id: 1,
    error: { code: -32603, message: "failed: private-marker", data: { header: "private-marker" } },
  });
  await assert.rejects(request, (err) => {
    assert.ok(err instanceof AcpRpcError);
    assert.equal(err.code, -32603);
    assert.equal(err.rpcMessage, "failed: [REDACTED]");
    assert.equal(err.data, undefined);
    assert.doesNotMatch(String(err.stack), /private-marker/);
    return true;
  });
  await client.close();
});

test("transport cleanup retries after the leader exits and shares concurrent attempts", async () => {
  let attempts = 0;
  const { client, exit } = fixture({
    close: async () => {
      attempts++;
      if (attempts === 1) {
        exit();
        throw new Error("tool group still running");
      }
    },
  });
  const first = client.close();
  assert.equal(first, client.close());
  await assert.rejects(first, /tool group/);
  assert.equal(client.alive, false);
  await client.close();
  await client.close();
  assert.equal(attempts, 2);
});
