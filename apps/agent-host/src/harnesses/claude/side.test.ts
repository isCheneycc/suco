import assert from "node:assert/strict";
import { test } from "node:test";
import type { ProcessSupervisor } from "../../processes/supervisor.ts";
import { type HarnessEvent, type OpenSessionInput, SIDE_READ_ONLY_DENIAL } from "../contract.ts";
import { ClaudeAdapter, ClaudeSession, type SessionFiles, sidePreface } from "./adapter.ts";

// A side chat on Claude: a temporary fork of the main session (`resume` + `forkSession`, never persisted),
// read-only in `plan` for sure (`canUseTool` refuses whatever would change something, `ExitPlanMode` included), and
// the main conversation's latest message carried along when the fork does not hold it yet.

const MODEL = { provider: "claude", model: "claude-haiku-5-5", effort: "low", speed: null, ultracode: false } as const;

function input(patch: Partial<OpenSessionInput> = {}, events: HarnessEvent[] = []): OpenSessionInput {
  return {
    threadId: "side-1",
    cwd: "/w",
    resume: null,
    selection: MODEL,
    permissionMode: "plan",
    suco: null,
    onEvent: (e) => events.push(e),
    side: { mainNativeId: "main-1", preface: "PREFACE", pendingMessage: null },
    ...patch,
  };
}

const adapter = () => new ClaudeAdapter({ processes: {} as ProcessSupervisor, log: () => {}, path: async () => "" });
const ask = (session: ClaudeSession, tool: string, toolInput: Record<string, unknown> = {}) =>
  session.canUseTool(tool, toolInput, {
    signal: new AbortController().signal,
    toolUseID: `use-${tool}`,
    suggestions: [],
  } as never);

test("the session forks the main one and keeps nothing; no Suco server; a fresh one is not persisted either", () => {
  const claude = adapter();
  const stub = { attach: () => null, canUseTool: () => null, onElicitation: () => null, nativeThreadId: "label" };
  const fork = claude.sessionOptions("/bin/claude", "/bin", input(), stub as never);
  assert.equal(fork.resume, "main-1");
  assert.equal(fork.forkSession, true);
  assert.equal(fork.persistSession, false);
  assert.equal(fork.sessionId, undefined);
  assert.equal(fork.permissionMode, "plan");
  assert.equal(fork.mcpServers, undefined);
  const fresh = claude.sessionOptions(
    "/bin/claude",
    "/bin",
    input({ side: { mainNativeId: null, preface: null, pendingMessage: null } }),
    stub as never,
  );
  assert.equal(fresh.resume, undefined);
  assert.equal(fresh.forkSession, undefined);
  assert.equal(fresh.persistSession, false);
  // Any other session as before: persisted under the id Suco gives it.
  const main = claude.sessionOptions("/bin/claude", "/bin", input({ side: undefined }), stub as never);
  assert.equal(main.persistSession, undefined);
  assert.equal(main.sessionId, "label");
});

test("read-only (plan): edits, commands and ExitPlanMode are refused at once; reading still asks as usual", async () => {
  const events: HarnessEvent[] = [];
  const session = new ClaudeSession(adapter(), input({}, events));
  for (const tool of ["Write", "Edit", "MultiEdit", "NotebookEdit", "Bash", "ExitPlanMode", "mcp__x__write"]) {
    assert.deepEqual(await ask(session, tool, { file_path: "/w/a.txt", plan: "p" }), {
      behavior: "deny",
      message: SIDE_READ_ONLY_DENIAL,
    });
  }
  assert.equal(events.length, 0, "nothing reaches the user");
  // A read outside the folder asks the user, as in any session.
  void ask(session, "Read", { file_path: "/elsewhere/a.txt" });
  assert.deepEqual(
    events.map((e) => e.type),
    ["request.opened"],
  );
});

test("let out of plan, or not a side chat: tool calls go to the user as before", async () => {
  const loose: HarnessEvent[] = [];
  void ask(new ClaudeSession(adapter(), input({ permissionMode: "ask" }, loose)), "Write");
  assert.deepEqual(
    loose.map((e) => e.type),
    ["request.opened"],
  );
  const main: HarnessEvent[] = [];
  void ask(new ClaudeSession(adapter(), input({ side: undefined }, main)), "ExitPlanMode", { plan: "p" });
  assert.deepEqual(
    main.map((e) => (e.type === "request.opened" ? e.request.kind : e.type)),
    ["plan_approval"],
  );
});

const transcript = (texts: string[]): SessionFiles => ({
  messages: async () =>
    texts.map((text, i) => ({
      type: "user",
      uuid: `u${i}`,
      message: { role: "user", content: [{ type: "text", text: `[handoff…]\n${text}` }] },
    })),
  fork: async () => "",
});

test("the main conversation's running message goes along only when its transcript does not hold it yet", async () => {
  const side = { mainNativeId: "main-1", preface: "PREFACE", pendingMessage: "跑一个很长的任务" };
  assert.deepEqual(await sidePreface(transcript(["跑一个很长的任务"]), side, () => {}), ["PREFACE"]);
  const missing = await sidePreface(transcript(["更早的消息"]), side, () => {});
  assert.equal(missing.length, 2);
  assert.match(missing[1] ?? "", /not in this snapshot yet[\s\S]*跑一个很长的任务/);
  const logs: string[] = [];
  const unreadable: SessionFiles = {
    messages: async () => {
      throw new Error("EACCES");
    },
    fork: async () => "",
  };
  assert.equal(
    (await sidePreface(unreadable, side, (...parts) => logs.push(parts.map(String).join(" ")))).length,
    2,
    "at worst twice",
  );
  assert.equal(logs.length, 1);
  assert.deepEqual(
    await sidePreface(transcript([]), { ...side, pendingMessage: null }, () => {}),
    ["PREFACE"],
    "nothing running",
  );
});
