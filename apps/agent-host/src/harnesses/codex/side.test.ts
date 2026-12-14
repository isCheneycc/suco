import assert from "node:assert/strict";
import { test } from "node:test";
import type { HarnessEvent } from "../contract.ts";
import { CodexSession, codexSideRequest } from "./adapter.ts";

// A side chat on Codex: a temporary fork of the main thread on the same app-server, which Codex takes
// only with `excludeTurns` beside `ephemeral` (-32600 otherwise), read-only through the sandbox like any thread.

const COMMON = {
  cwd: "/w",
  model: "gpt-6-luna",
  serviceTier: "default",
  approvalPolicy: "on-request",
  approvalsReviewer: "user",
  sandbox: "read-only",
  config: { model_reasoning_effort: "low" },
};

test("forks the main thread as a temporary thread: ephemeral with excludeTurns, the thread's settings passed", () => {
  assert.deepEqual(codexSideRequest({ mainNativeId: "main-1", preface: null, pendingMessage: null }, COMMON), {
    method: "thread/fork",
    params: { threadId: "main-1", ...COMMON, ephemeral: true, excludeTurns: true },
  });
});

test("with nothing to fork: a new temporary thread", () => {
  assert.deepEqual(codexSideRequest({ mainNativeId: null, preface: "P", pendingMessage: null }, COMMON), {
    method: "thread/start",
    params: { ...COMMON, ephemeral: true },
  });
});

test("the preface goes before the first message only, not before /compact", async () => {
  const requests: { method: string; params: Record<string, unknown> }[] = [];
  const server = {
    request: async (method: string, params: Record<string, unknown>) => {
      requests.push({ method, params });
      return method === "turn/start" ? { turn: { id: `turn-${requests.length}` } } : {};
    },
  };
  const adapter = {
    log: () => {},
    forget: () => {},
    closing: () => {},
    resolveSelection: () => ({ model: "gpt-6-luna", effort: "low", serviceTier: "default" }),
  };
  const events: HarnessEvent[] = [];
  const session = new CodexSession(
    adapter as never,
    server as never,
    "side-thread",
    {
      threadId: "side-1",
      cwd: "/w",
      resume: null,
      selection: { provider: "codex", model: "gpt-6-luna", effort: "low", speed: null, ultracode: false },
      permissionMode: "plan",
      suco: null,
      onEvent: (e) => events.push(e),
    },
    null,
    "=== Suco side chat (旁聊) ===",
  );
  const texts = () =>
    requests
      .filter((r) => r.method === "turn/start")
      .map((r) => (r.params.input as { text?: string }[]).map((i) => i.text ?? "").join(""));
  await session.startTurn({ inputId: "c", text: "/compact", attachments: [] });
  assert.equal(requests.at(-1)?.method, "thread/compact/start");
  await session.startTurn({ inputId: "a", text: "项目代号是什么？", attachments: [] });
  session.handle({
    method: "turn/completed",
    params: { threadId: "side-thread", turn: { id: "x", status: "completed", items: [], error: null } },
  } as never);
  await session.startTurn({ inputId: "b", text: "再说一遍", attachments: [] });
  assert.equal(texts().length, 2);
  assert.match(
    texts()[0]!,
    /^=== Suco side chat \(旁聊\) ===[\s\S]*=== The user's side question ===\n项目代号是什么？$/,
  );
  assert.equal(texts()[1], "再说一遍");
  assert.deepEqual(
    requests.find((r) => r.method === "turn/start")?.params.sandboxPolicy,
    { type: "readOnly", networkAccess: false },
    "read-only through the sandbox in plan",
  );
});
