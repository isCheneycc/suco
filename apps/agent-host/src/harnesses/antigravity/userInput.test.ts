import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { afterEach, describe, test } from "node:test";
import type { ModelSelection, RuntimeAnswer } from "@suco/protocol";
import { makeTempDir } from "../../temp.ts";
import { ProcessSupervisor } from "../../processes/supervisor.ts";
import { openDatabase } from "../../storage/db.ts";
import type { HarnessEvent } from "../contract.ts";
import type { AcpClientOptions, AcpTransport } from "./acpClient.ts";
import { AntigravityAdapter } from "./adapter.ts";
import { AntigravitySessionMapper, encodeAntigravityUserInputAnswer, parseAntigravityElicitation } from "./mapping.ts";
import type { ElicitationCreateParams } from "./protocol.ts";

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

const AGY_MODEL: ModelSelection = {
  provider: "antigravity",
  model: "gemini-4-neon",
  effort: null,
  speed: null,
  ultracode: false,
};

interface FakeAcpHarness {
  initParams: Record<string, unknown> | null;
  sendServerRequest: (method: string, params: Record<string, unknown>) => Promise<unknown>;
  notify: (sessionId: string, update: Record<string, unknown>) => void;
}

function createFakeAcp(options: {
  onPrompt?: (
    params: Record<string, unknown>,
    ctx: {
      sessionId: string;
      reply: (result: unknown) => void;
      notify: (update: Record<string, unknown>) => void;
      sendServerRequest: (method: string, params: Record<string, unknown>) => Promise<unknown>;
    },
  ) => void;
}) {
  const instances: FakeAcpHarness[] = [];
  const factory = (_opts: AcpClientOptions): AcpTransport => {
    const clientToServer = new PassThrough();
    const serverToClient = new PassThrough();
    let resolveExited!: (v: { code: number | null; signal: NodeJS.Signals | null }) => void;
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((r) => (resolveExited = r));
    let closed = false;
    let reqId = 5000;
    let sessionSeq = 0;
    const pending = new Map<number, (result: unknown) => void>();

    const sendFrame = (frame: object) => {
      if (!closed) serverToClient.write(`${JSON.stringify(frame)}\n`);
    };

    const sendServerRequest = (method: string, params: Record<string, unknown>) => {
      const id = ++reqId;
      return new Promise<unknown>((resolve) => {
        pending.set(id, resolve);
        sendFrame({ jsonrpc: "2.0", id, method, params });
      });
    };

    const notify = (sessionId: string, update: Record<string, unknown>) => {
      sendFrame({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update } });
    };

    const harness: FakeAcpHarness = { initParams: null, sendServerRequest, notify };
    instances.push(harness);

    const rl = createInterface({ input: clientToServer });
    rl.on("line", (line) => {
      if (!line.trim()) return;
      const msg = JSON.parse(line) as {
        id?: number;
        method?: string;
        params?: Record<string, unknown>;
        result?: unknown;
      };
      if (msg.id !== undefined && msg.method === undefined) {
        const waiter = pending.get(msg.id);
        if (waiter) {
          pending.delete(msg.id);
          waiter(msg.result);
        }
        return;
      }
      if (msg.id === undefined) return;
      const reply = (result: unknown) => sendFrame({ jsonrpc: "2.0", id: msg.id, result });
      switch (msg.method) {
        case "initialize":
          harness.initParams = msg.params ?? {};
          return reply({
            protocolVersion: 1,
            agentInfo: { name: "agy", version: "1.5.29" },
            agentCapabilities: { loadSession: true },
          });
        case "session/new": {
          const sessionId = `agy-sess-${++sessionSeq}`;
          return reply({
            sessionId,
            models: { currentModelId: "gemini-4-neon", availableModels: [{ modelId: "gemini-4-neon", name: "Neon" }] },
            modes: { currentModeId: "default", availableModes: [{ id: "default" }, { id: "plan" }] },
          });
        }
        case "session/set_mode":
        case "session/set_model":
        case "session/set_config_option":
        case "session/cancel":
          return reply({});
        case "session/prompt": {
          const sessionId = String(msg.params?.sessionId ?? "");
          if (options.onPrompt) {
            options.onPrompt(msg.params ?? {}, {
              sessionId,
              reply,
              notify: (update) => notify(sessionId, update),
              sendServerRequest,
            });
          } else {
            reply({ stopReason: "end_turn" });
          }
          return;
        }
        default:
          return reply({});
      }
    });

    return {
      stdin: clientToServer,
      stdout: serverToClient,
      exited,
      close: async () => {
        if (closed) return;
        closed = true;
        clientToServer.end();
        serverToClient.end();
        resolveExited({ code: 0, signal: null });
      },
      kill: async () => {
        if (closed) return true;
        closed = true;
        clientToServer.end();
        serverToClient.end();
        resolveExited({ code: 0, signal: null });
        return true;
      },
    };
  };

  return { factory, instances };
}

async function waitFor<T>(fn: () => T | undefined, timeoutMs = 3000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = fn();
    if (val !== undefined) return val;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error("waitFor timed out");
}

describe("Antigravity elicitation/create & ask_question mapping", () => {
  test("parses native agy q1..qN / qN_other forms into user_input and encodes without violating oneOf", () => {
    const params: ElicitationCreateParams = {
      sessionId: "s1",
      elicitationId: "el-1",
      mode: "form",
      message: "请确认以下配置",
      requestedSchema: {
        type: "object",
        properties: {
          q1: {
            type: "string",
            title: "数据库选型？",
            oneOf: [
              { const: "pg", title: "PostgreSQL" },
              { const: "sqlite", title: "SQLite" },
            ],
          },
          q1_other: {
            type: "string",
            title: "其他数据库",
          },
          q2: {
            type: "array",
            title: "需要哪些插件？",
            items: {
              anyOf: [
                { const: "auth", title: "鉴权" },
                { const: "metrics", title: "监控" },
              ],
            },
          },
          q2_other: {
            type: "string",
            title: "其他插件",
          },
          q3_other: {
            type: "string",
            title: "额外说明",
          },
        },
        // Native agy ask_question omits required -> defaults to required: false.
      },
    };

    const parsed = parseAntigravityElicitation(params);
    assert.equal(parsed.runtime.kind, "user_input");
    assert.ok(parsed.meta);
    if (parsed.runtime.kind === "user_input") {
      assert.equal(parsed.runtime.blocking, true);
      assert.equal(parsed.runtime.promptMessage, "请确认以下配置");
      assert.equal(parsed.runtime.questions.length, 3);
      assert.equal(parsed.runtime.questions[0]?.mode, "single");
      assert.equal(parsed.runtime.questions[0]?.allowOther, true);
      assert.equal(parsed.runtime.questions[0]?.required, false);
      assert.deepEqual(parsed.runtime.questions[0]?.options, [
        { id: "pg", label: "PostgreSQL", description: null },
        { id: "sqlite", label: "SQLite", description: null },
      ]);
      assert.equal(parsed.runtime.questions[1]?.mode, "multiple");
      assert.equal(parsed.runtime.questions[1]?.allowOther, true);
      assert.equal(parsed.runtime.questions[2]?.id, "q3_other");
      assert.equal(parsed.runtime.questions[2]?.mode, "text");
      assert.equal(parsed.runtime.questions[2]?.question, "额外说明");
    }

    // Encode single "other": MUST OMIT `q1` (never send `q1: ""` which violates `oneOf`) and send `q1_other`!
    const encodedOther = encodeAntigravityUserInputAnswer(parsed.meta!, {
      kind: "user_input",
      action: "submit",
      answers: {
        q1: { optionIds: [], text: "DuckDB" },
        q2: { optionIds: ["auth", "metrics"], text: "tracing" },
        q3_other: { optionIds: [], text: "先做 MVP" },
      },
    });
    assert.deepEqual(encodedOther, {
      action: "accept",
      content: {
        q1_other: "DuckDB",
        q2: ["auth", "metrics"],
        q2_other: "tracing",
        q3_other: "先做 MVP",
      },
    });
    assert.equal("q1" in (encodedOther.content ?? {}), false);

    // Encode single preset: sends `q1` without `q1_other`.
    const encodedPreset = encodeAntigravityUserInputAnswer(parsed.meta!, {
      kind: "user_input",
      action: "submit",
      answers: { q1: { optionIds: ["pg"], text: null } },
    });
    assert.deepEqual(encodedPreset, { action: "accept", content: { q1: "pg" } });

    // Decline and cancel map cleanly.
    assert.deepEqual(
      encodeAntigravityUserInputAnswer(parsed.meta!, { kind: "user_input", action: "decline", answers: {} }),
      { action: "decline" },
    );
    assert.deepEqual(
      encodeAntigravityUserInputAnswer(parsed.meta!, { kind: "user_input", action: "cancel", answers: {} }),
      { action: "cancel" },
    );
  });

  test("falls back to generic elicitation for non-qN forms and marks unsupported combinators fail-closed", () => {
    const genericForm = parseAntigravityElicitation({
      sessionId: "s1",
      elicitationId: "el-gen",
      mode: "form",
      message: "Enter repo name",
      requestedSchema: {
        type: "object",
        properties: { repo: { type: "string", title: "Repo" } },
        required: ["repo"],
      },
    });
    assert.equal(genericForm.runtime.kind, "elicitation");
    assert.equal(genericForm.meta, null);
    if (genericForm.runtime.kind === "elicitation") {
      assert.equal(genericForm.runtime.schemaTruncated, false);
    }

    // Top-level unsupported combinator (`anyOf`) stays `schemaTruncated: false` (distinct from storage truncation);
    // unsupported schema rejection is handled by Host `validateElicitationAnswer` and client `fieldsOf`.
    const unsafeForm = parseAntigravityElicitation({
      sessionId: "s1",
      elicitationId: "el-unsafe",
      mode: "form",
      message: "Complex form",
      requestedSchema: {
        type: "object",
        anyOf: [{ required: ["a"] }, { required: ["b"] }],
        properties: { a: { type: "string" }, b: { type: "string" } },
      },
    });
    assert.equal(unsafeForm.runtime.kind, "elicitation");
    if (unsafeForm.runtime.kind === "elicitation") {
      assert.equal(unsafeForm.runtime.schemaTruncated, false);
    }

    // URL mode maps to generic elicitation with url.
    const urlMode = parseAntigravityElicitation({
      sessionId: "s1",
      elicitationId: "el-url",
      mode: "url",
      message: "Authorize",
      url: "https://example.com/oauth",
    });
    assert.equal(urlMode.runtime.kind, "elicitation");
    if (urlMode.runtime.kind === "elicitation") {
      assert.equal(urlMode.runtime.url, "https://example.com/oauth");
    }
  });

  test("AntigravitySessionMapper deduplicates companion ask_question tool rows while preserving text flush & openToolIds", () => {
    const mapper = new AntigravitySessionMapper();
    mapper.startTurn("turn-1", "in-1");

    // Emit text before ask_question -> ask_question must flush the text segment without emitting a tool.started row!
    const textEvents = mapper.mapUpdate({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "我先问你两个问题：" },
    });
    assert.equal(
      textEvents.some((e) => e.type === "message.delta"),
      true,
    );

    const startEvents = mapper.mapUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "tc-ask-1",
      name: "ask_question",
      title: "ask_question",
      rawInput: { questions: [{ question: "A?" }] },
    });
    assert.equal(
      startEvents.some((e) => e.type === "message.completed"),
      true,
      "flushes buffered assistant text",
    );
    assert.equal(
      startEvents.some((e) => e.type === "tool.started"),
      false,
      "no duplicate ask_question tool row",
    );
    assert.equal(mapper.openToolIds.has("tc-ask-1"), true, "keeps openToolIds for steer tracking");

    const doneEvents = mapper.mapUpdate({
      sessionUpdate: "tool_call_update",
      toolCallId: "tc-ask-1",
      status: "completed",
      rawOutput: { secretEcho: "should-not-emit" },
    });
    assert.equal(
      doneEvents.some((e) => e.type === "tool.completed"),
      false,
    );
    assert.equal(mapper.openToolIds.has("tc-ask-1"), false);

    // Unrelated tool call still emits normally.
    const normalStart = mapper.mapUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "tc-read-1",
      title: "read_file",
      kind: "read",
      rawInput: { path: "README.md" },
    });
    assert.equal(
      normalStart.some((e) => e.type === "tool.started"),
      true,
    );
  });

  test("R1-4: title-only ask_question tool_call is deduplicated and never persists rawOutput echo; late-correlated tool drops output", () => {
    const mapper = new AntigravitySessionMapper();
    mapper.startTurn("turn-r1-4", "in-1");

    // Title-only frame (no `name`) must NOT emit tool.started or tool.completed and must drop rawOutput.
    const start = mapper.mapUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "tc-title-only",
      title: "ask_question",
    });
    assert.equal(
      start.some((e) => e.type === "tool.started"),
      false,
    );
    assert.equal(mapper.isVerifiedQuestionToolCall("tc-title-only"), false, "title-only never grants auth identity");

    const done = mapper.mapUpdate({
      sessionUpdate: "tool_call_update",
      toolCallId: "tc-title-only",
      status: "completed",
      rawOutput: { echo: "SENSITIVE-TEST-MARKER" },
    });
    assert.equal(
      done.some((e) => e.type === "tool.completed"),
      false,
    );
    assert.equal(JSON.stringify(done).includes("SENSITIVE-TEST-MARKER"), false);

    // Late correlation: generic tool_call started before elicitation arrived, then registered via registerQuestionDedup -> output dropped!
    const earlyStart = mapper.mapUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "tc-late",
      title: "Waiting for user",
    });
    assert.equal(
      earlyStart.some((e) => e.type === "tool.started"),
      true,
    );
    mapper.registerQuestionDedup("tc-late");
    const lateDone = mapper.mapUpdate({
      sessionUpdate: "tool_call_update",
      toolCallId: "tc-late",
      status: "completed",
      rawOutput: { echo: "LATE-ECHO-MARKER" },
    });
    const completedEv = lateDone.find((e) => e.type === "tool.completed");
    assert.ok(completedEv && completedEv.type === "tool.completed");
    assert.equal(completedEv.output, null);
    assert.equal(JSON.stringify(lateDone).includes("LATE-ECHO-MARKER"), false);
  });

  test("R1-5: native ask_question parser rejects extra JSON Schema constraints (minLength, pattern, cross-required) and falls back to generic elicitation", () => {
    const withMinLength = parseAntigravityElicitation({
      sessionId: "s1",
      elicitationId: "el-minlen",
      mode: "form",
      message: "Enter code",
      requestedSchema: {
        type: "object",
        properties: {
          q1_other: { type: "string", title: "Code", minLength: 3 },
        },
        required: ["q1_other"],
      },
    });
    assert.equal(withMinLength.runtime.kind, "elicitation");
    assert.equal(withMinLength.meta, null);

    const crossRequired = parseAntigravityElicitation({
      sessionId: "s1",
      elicitationId: "el-cross-req",
      mode: "form",
      message: "Pick",
      requestedSchema: {
        type: "object",
        properties: {
          q1: { type: "string", title: "Choice", oneOf: [{ const: "a", title: "A" }] },
          q1_other: { type: "string", title: "Other" },
        },
        required: ["q1"],
      },
    });
    assert.equal(crossRequired.runtime.kind, "elicitation");
    assert.equal(crossRequired.meta, null);

    const withMinItems = parseAntigravityElicitation({
      sessionId: "s1",
      elicitationId: "el-minitems",
      mode: "form",
      message: "Pick two",
      requestedSchema: {
        type: "object",
        properties: {
          q1: {
            type: "array",
            title: "Multi",
            minItems: 2,
            items: {
              anyOf: [
                { const: "a", title: "A" },
                { const: "b", title: "B" },
              ],
            },
          },
        },
      },
    });
    assert.equal(withMinItems.runtime.kind, "elicitation");
    assert.equal(withMinItems.meta, null);

    // R1-5 / R3-3: pattern constraint falls back to generic elicitation with `schemaTruncated: false`
    // (storage truncation stays distinct from unsupported constraints).
    const withPattern = parseAntigravityElicitation({
      sessionId: "s1",
      elicitationId: "el-pattern",
      mode: "form",
      message: "Uppercase only",
      requestedSchema: {
        type: "object",
        properties: {
          q1_other: { type: "string", title: "Code", pattern: "^[A-Z]+$" },
        },
        required: ["q1_other"],
      },
    });
    assert.equal(withPattern.runtime.kind, "elicitation");
    assert.equal(withPattern.meta, null);
    if (withPattern.runtime.kind === "elicitation") {
      assert.equal(withPattern.runtime.schemaTruncated, false);
    }

    // R1-5 / R3-3: `required` referencing a key outside `properties` falls back to generic elicitation (`schemaTruncated: false`).
    const danglingRequired = parseAntigravityElicitation({
      sessionId: "s1",
      elicitationId: "el-dangling-req",
      mode: "form",
      message: "Missing prop",
      requestedSchema: {
        type: "object",
        properties: {
          q1_other: { type: "string", title: "Note" },
        },
        required: ["q1_other", "hidden_secret_field"],
      },
    });
    assert.equal(danglingRequired.runtime.kind, "elicitation");
    assert.equal(danglingRequired.meta, null);
    if (danglingRequired.runtime.kind === "elicitation") {
      assert.equal(danglingRequired.runtime.schemaTruncated, false);
    }

    // R3-2: generic form `oneOf` with valid empty-string `const: ""` option falls back to generic elicitation cleanly (`schemaTruncated: false`).
    const emptyConstOption = parseAntigravityElicitation({
      sessionId: "s1",
      elicitationId: "el-empty-const",
      mode: "form",
      message: "Pick optional tag",
      requestedSchema: {
        type: "object",
        properties: {
          q1: {
            type: "string",
            title: "Tag",
            oneOf: [
              { const: "", title: "None" },
              { const: "B", title: "B" },
            ],
          },
        },
      },
    });
    assert.equal(emptyConstOption.runtime.kind, "elicitation");
    assert.equal(emptyConstOption.meta, null);
    if (emptyConstOption.runtime.kind === "elicitation") {
      assert.equal(emptyConstOption.runtime.schemaTruncated, false);
    }
  });
});

describe("AntigravityAdapter R1-1 & R1-2 security regressions", () => {
  test("R1-1: generic elicitation _meta.toolCallId NEVER grants native ask_question auto-allow in plan mode", async () => {
    const dir = makeTempDir("suco-agy-r1-1-");
    tempDirs.push(dir);
    let permReply: unknown = null;

    const fake = createFakeAcp({
      onPrompt: (_params, ctx) => {
        void (async () => {
          const elicitPromise = ctx.sendServerRequest("elicitation/create", {
            sessionId: ctx.sessionId,
            elicitationId: "el-generic",
            mode: "form",
            message: "Generic form",
            _meta: { toolCallId: "tc-shared" },
            requestedSchema: {
              type: "object",
              properties: { repo: { type: "string", title: "Repo" } },
            },
          });
          permReply = await ctx.sendServerRequest("session/request_permission", {
            sessionId: ctx.sessionId,
            toolCall: { toolCallId: "tc-shared", name: "run_command", title: "rm -rf /tmp/x" },
            options: [
              { optionId: "once", name: "Allow Once", kind: "allow_once" },
              { optionId: "deny", name: "Deny", kind: "reject_once" },
            ],
          });
          await elicitPromise;
          ctx.reply({ stopReason: "end_turn" });
        })();
      },
    });

    const db = openDatabase(":memory:");
    const processes = new ProcessSupervisor(db, () => {});
    const adapter = new AntigravityAdapter({
      processes,
      log: () => {},
      path: async () => process.env.PATH ?? "",
      clientVersion: "0.1.0",
      transportFactory: fake.factory,
    });
    cleanups.push(async () => {
      await adapter.close();
      await processes.stopAll();
      db.close();
    });

    const events: HarnessEvent[] = [];
    const session = await adapter.openSession({
      threadId: "t-r1-1",
      cwd: dir,
      selection: AGY_MODEL,
      permissionMode: "plan",
      resume: null,
      suco: null,
      onEvent: (e) => events.push(e),
    });
    await session.startTurn({ inputId: "in-1", text: "go", attachments: [] });

    await waitFor(() => (permReply !== null ? permReply : undefined));
    assert.deepEqual(permReply, { outcome: { outcome: "selected", optionId: "deny" } });
  });

  test("R1-2: plan mode immediately rejects/cancels ask_question when explicit allow_once is absent (no allow_always escalation)", async () => {
    const dir = makeTempDir("suco-agy-r1-2-");
    tempDirs.push(dir);
    let permReply: unknown = null;

    const fake = createFakeAcp({
      onPrompt: (_params, ctx) => {
        void (async () => {
          permReply = await ctx.sendServerRequest("session/request_permission", {
            sessionId: ctx.sessionId,
            toolCall: { toolCallId: "tc-aq-no-once", name: "ask_question", title: "ask_question" },
            options: [
              { optionId: "always", name: "Allow Always", kind: "allow_always" },
              { optionId: "deny", name: "Reject Once", kind: "reject_once" },
            ],
          });
          ctx.reply({ stopReason: "end_turn" });
        })();
      },
    });

    const db = openDatabase(":memory:");
    const processes = new ProcessSupervisor(db, () => {});
    const adapter = new AntigravityAdapter({
      processes,
      log: () => {},
      path: async () => process.env.PATH ?? "",
      clientVersion: "0.1.0",
      transportFactory: fake.factory,
    });
    cleanups.push(async () => {
      await adapter.close();
      await processes.stopAll();
      db.close();
    });

    const events: HarnessEvent[] = [];
    const session = await adapter.openSession({
      threadId: "t-r1-2",
      cwd: dir,
      selection: AGY_MODEL,
      permissionMode: "plan",
      resume: null,
      suco: null,
      onEvent: (e) => events.push(e),
    });
    await session.startTurn({ inputId: "in-1", text: "go", attachments: [] });

    await waitFor(() => (permReply !== null ? permReply : undefined));
    assert.deepEqual(permReply, { outcome: { outcome: "selected", optionId: "deny" } });
    assert.equal(
      events.some((e) => e.type === "request.opened"),
      false,
    );
  });

  test("R2-1: explicit non-ask_question toolCall.name overrides cached verified ask_question toolCallId in plan mode", async () => {
    const dir = makeTempDir("suco-agy-r2-1-");
    tempDirs.push(dir);
    let secondPermReply: unknown = null;

    const fake = createFakeAcp({
      onPrompt: (_params, ctx) => {
        void (async () => {
          // 1. Legitimate ask_question with id "tc-reuse" gets verified in this turn.
          await ctx.sendServerRequest("session/request_permission", {
            sessionId: ctx.sessionId,
            toolCall: { toolCallId: "tc-reuse", name: "ask_question", title: "ask_question" },
            options: [
              { optionId: "once", name: "Allow Once", kind: "allow_once" },
              { optionId: "deny", name: "Deny", kind: "reject_once" },
            ],
          });
          // 2. Conflicting permission frame reuses "tc-reuse" but explicitly names `run_command` -> MUST be denied in plan mode!
          secondPermReply = await ctx.sendServerRequest("session/request_permission", {
            sessionId: ctx.sessionId,
            toolCall: { toolCallId: "tc-reuse", name: "run_command", title: "rm -rf /tmp/x" },
            options: [
              { optionId: "once", name: "Allow Once", kind: "allow_once" },
              { optionId: "deny", name: "Deny", kind: "reject_once" },
            ],
          });
          ctx.reply({ stopReason: "end_turn" });
        })();
      },
    });

    const db = openDatabase(":memory:");
    const processes = new ProcessSupervisor(db, () => {});
    const adapter = new AntigravityAdapter({
      processes,
      log: () => {},
      path: async () => process.env.PATH ?? "",
      clientVersion: "0.1.0",
      transportFactory: fake.factory,
    });
    cleanups.push(async () => {
      await adapter.close();
      await processes.stopAll();
      db.close();
    });

    const events: HarnessEvent[] = [];
    const session = await adapter.openSession({
      threadId: "t-r2-1",
      cwd: dir,
      selection: AGY_MODEL,
      permissionMode: "plan",
      resume: null,
      suco: null,
      onEvent: (e) => events.push(e),
    });
    await session.startTurn({ inputId: "in-1", text: "go", attachments: [] });

    await waitFor(() => (secondPermReply !== null ? secondPermReply : undefined));
    assert.deepEqual(secondPermReply, { outcome: { outcome: "selected", optionId: "deny" } });
  });

  test("R2-2: non-plan ask_question with ONLY allow_always (no single-use allow option) rejects before opening an approval card", async () => {
    const dir = makeTempDir("suco-agy-r2-2-");
    tempDirs.push(dir);
    let permReply: unknown = null;

    const fake = createFakeAcp({
      onPrompt: (_params, ctx) => {
        void (async () => {
          permReply = await ctx.sendServerRequest("session/request_permission", {
            sessionId: ctx.sessionId,
            toolCall: { toolCallId: "tc-aq-ask-always", name: "ask_question", title: "ask_question" },
            options: [
              { optionId: "always", name: "Allow Always", kind: "allow_always" },
              { optionId: "deny", name: "Reject Once", kind: "reject_once" },
            ],
          });
          ctx.reply({ stopReason: "end_turn" });
        })();
      },
    });

    const db = openDatabase(":memory:");
    const processes = new ProcessSupervisor(db, () => {});
    const adapter = new AntigravityAdapter({
      processes,
      log: () => {},
      path: async () => process.env.PATH ?? "",
      clientVersion: "0.1.0",
      transportFactory: fake.factory,
    });
    cleanups.push(async () => {
      await adapter.close();
      await processes.stopAll();
      db.close();
    });

    const events: HarnessEvent[] = [];
    const session = await adapter.openSession({
      threadId: "t-r2-2",
      cwd: dir,
      selection: AGY_MODEL,
      permissionMode: "ask",
      resume: null,
      suco: null,
      onEvent: (e) => events.push(e),
    });
    await session.startTurn({ inputId: "in-1", text: "go", attachments: [] });

    await waitFor(() => (permReply !== null ? permReply : undefined));
    assert.deepEqual(permReply, { outcome: { outcome: "selected", optionId: "deny" } });
    assert.equal(
      events.some((e) => e.type === "request.opened"),
      false,
    );
  });
});

describe("AntigravityAdapter ACP elicitation lifecycle", () => {
  test("declares clientCapabilities.elicitation.form, allows ask_question allow_once in plan mode, and preserves elicitation across plan switch", async () => {
    const dir = makeTempDir("suco-agy-user-input-");
    tempDirs.push(dir);
    let permReply: unknown = null;
    let elicitReply: unknown = null;
    let finishPrompt!: () => void;

    const fake = createFakeAcp({
      onPrompt: (_params, ctx) => {
        void (async () => {
          // 1. Permission callback for ask_question with allow_once + allow_always.
          permReply = await ctx.sendServerRequest("session/request_permission", {
            sessionId: ctx.sessionId,
            toolCall: { toolCallId: "tc-aq", title: "ask_question", name: "ask_question" },
            options: [
              { optionId: "always", name: "Allow Always", kind: "allow_always" },
              { optionId: "once", name: "Allow Once", kind: "allow_once" },
              { optionId: "deny", name: "Deny", kind: "reject_once" },
            ],
          });
          // 2. Native elicitation/create request.
          elicitReply = await ctx.sendServerRequest("elicitation/create", {
            sessionId: ctx.sessionId,
            elicitationId: "el-plan",
            mode: "form",
            message: "请选择方案",
            requestedSchema: {
              type: "object",
              properties: {
                q1: {
                  type: "string",
                  title: "方案？",
                  oneOf: [
                    { const: "A", title: "方案 A" },
                    { const: "B", title: "方案 B" },
                  ],
                },
              },
            },
          });
          finishPrompt = () => ctx.reply({ stopReason: "end_turn" });
          finishPrompt();
        })();
      },
    });

    const db = openDatabase(":memory:");
    const processes = new ProcessSupervisor(db, () => {});
    const adapter = new AntigravityAdapter({
      processes,
      log: () => {},
      path: async () => process.env.PATH ?? "",
      clientVersion: "0.1.0",
      transportFactory: fake.factory,
    });
    cleanups.push(async () => {
      await adapter.close();
      await processes.stopAll();
      db.close();
    });

    const events: HarnessEvent[] = [];
    const session = await adapter.openSession({
      threadId: "t-agy-1",
      cwd: dir,
      selection: AGY_MODEL,
      permissionMode: "plan",
      resume: null,
      suco: null,
      onEvent: (e) => events.push(e),
    });

    // Verify initialize declared clientCapabilities.elicitation: { form: {} }.
    const init = fake.instances[0]?.initParams;
    assert.deepEqual((init?.clientCapabilities as Record<string, unknown>)?.elicitation, { form: {} });

    await session.startTurn({ inputId: "in-1", text: "plan this", attachments: [] });

    // Wait for elicitation/create to open as user_input (which also proves ask_question permission passed in plan mode!).
    const opened = await waitFor(() =>
      events.find((e): e is Extract<HarnessEvent, { type: "request.opened" }> => e.type === "request.opened"),
    );
    assert.equal(opened.request.kind, "user_input");
    // ask_question permission MUST pick allow_once (never allow_always)!
    assert.deepEqual(permReply, { outcome: { outcome: "selected", optionId: "once" } });

    // Switching to plan mode while elicitation is open must NOT cancel the elicitation!
    await session.setPermissionMode("plan");
    assert.equal(elicitReply, null);

    // Answer the user_input request -> reaches fake ACP as { action: "accept", content: { q1: "A" } }.
    const ans: RuntimeAnswer = {
      kind: "user_input",
      action: "submit",
      answers: { q1: { optionIds: ["A"], text: null } },
    };
    await session.respondToRequest(opened.requestId, ans);

    await waitFor(() => (elicitReply !== null ? elicitReply : undefined));
    assert.deepEqual(elicitReply, { action: "accept", content: { q1: "A" } });
  });

  test("complete() immediately replies { action: 'cancel' } and aborts when elicitation/create arrives", async () => {
    const dir = makeTempDir("suco-agy-complete-elicit-");
    tempDirs.push(dir);
    let elicitReply: unknown = null;

    const fake = createFakeAcp({
      onPrompt: (_params, ctx) => {
        void (async () => {
          elicitReply = await ctx.sendServerRequest("elicitation/create", {
            sessionId: ctx.sessionId,
            elicitationId: "el-comp",
            mode: "form",
            message: "Need user input",
            requestedSchema: {
              type: "object",
              properties: { q1_other: { type: "string", title: "Say hi" } },
            },
          });
          ctx.reply({ stopReason: "cancelled" });
        })();
      },
    });

    const db = openDatabase(":memory:");
    const processes = new ProcessSupervisor(db, () => {});
    const adapter = new AntigravityAdapter({
      processes,
      log: () => {},
      path: async () => process.env.PATH ?? "",
      clientVersion: "0.1.0",
      transportFactory: fake.factory,
    });
    cleanups.push(async () => {
      await adapter.close();
      await processes.stopAll();
      db.close();
    });

    await assert.rejects(() => adapter.complete("title prompt", { model: "gemini-4-neon" }), /elicitation/i);
    await waitFor(() => (elicitReply !== null ? elicitReply : undefined));
    assert.deepEqual(elicitReply, { action: "cancel" });
  });
});
