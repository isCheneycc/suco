import assert from "node:assert/strict";
import { chmodSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, test } from "node:test";
import type { ModelSelection, RuntimeAnswer } from "@suco/protocol";
import { makeTempDir } from "../../temp.ts";
import { ProcessSupervisor } from "../../processes/supervisor.ts";
import { openDatabase } from "../../storage/db.ts";
import type { HarnessEvent } from "../contract.ts";
import { CodexAdapter } from "./adapter.ts";
import { CODEX_NON_BLOCKING_TIMEOUT_MS, CodexThreadMapper } from "./mapping.ts";

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void>> = [];
const realSetTimeout = globalThis.setTimeout;
const realClearTimeout = globalThis.clearTimeout;

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

const TEST_SELECTION: ModelSelection = {
  provider: "codex",
  model: "gpt-6.2-sol",
  effort: "high",
  speed: null,
  ultracode: false,
};

function setupFakeCodex(
  scenario: "blocking_submit" | "non_blocking_timeout" | "non_blocking_pause_resume" | "server_resolved",
  options: { nonBlockingTimeoutMs?: number } = {},
) {
  const dir = makeTempDir("suco-codex-user-input-");
  tempDirs.push(dir);
  const respFile = join(dir, "server-resp.jsonl");
  const binPath = join(dir, "codex");

  const script = `#!/usr/bin/env node
const fs = require("node:fs");
const readline = require("node:readline");
if (process.argv.includes("--version")) {
  process.stdout.write("codex-cli 0.177.1\\n");
  process.exit(0);
}
const scenario = ${JSON.stringify(scenario)};
const send = (frame) => process.stdout.write(JSON.stringify(frame) + "\\n");
const rl = readline.createInterface({ input: process.stdin });
let turnSeq = 0;
let pendingServerResolved = null;
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id !== undefined && msg.method === undefined) {
    fs.appendFileSync(${JSON.stringify(respFile)}, JSON.stringify(msg) + "\\n");
    return;
  }
  if (msg.id === undefined) return;
  const reply = (result) => send({ id: msg.id, result });
  switch (msg.method) {
    case "initialize":
      return reply({ userAgent: "fake-codex-0.177.1" });
    case "account/read":
      return reply({ account: { type: "chatgpt", email: "dev@example.com", planType: "pro" } });
    case "account/rateLimits/read": {
      const release = pendingServerResolved;
      pendingServerResolved = null;
      release?.();
      return reply({});
    }
    case "model/list":
      return reply({
        data: [
          {
            id: "gpt-6.2-sol",
            displayName: "GPT-6.2 Sol",
            supportedReasoningEfforts: [{ reasoningEffort: "high" }],
            defaultReasoningEffort: "high",
            serviceTiers: [],
            isDefault: true,
          },
        ],
      });
    case "skills/list":
      return reply({ data: [] });
    case "plugin/installed":
    case "plugin/list":
      return reply({ marketplaces: [] });
    case "experimentalFeature/list":
      return reply({ data: [] });
    case "thread/start":
      return reply({ thread: { id: "codex-thread-1" } });
    case "turn/start": {
      const threadId = msg.params.threadId;
      const turnId = "codex-turn-" + (++turnSeq);
      reply({ turn: { id: turnId } });
      send({ method: "turn/started", params: { threadId, turn: { id: turnId, status: "inProgress" } } });
      if (scenario === "blocking_submit") {
        send({
          id: 9001,
          method: "item/tool/requestUserInput",
          params: {
            threadId,
            turnId,
            itemId: "req-item-1",
            questions: [
              {
                id: "q_preset",
                header: "框架",
                question: "选框架",
                options: [
                  { label: "React", description: "UI" },
                  { label: "Vue", description: "Progressive" },
                ],
                isOther: true,
                isSecret: false,
              },
              {
                id: "q_other",
                header: "风格",
                question: "选风格",
                options: [{ label: "极简", description: "" }],
                isOther: true,
                isSecret: false,
              },
              {
                id: "q_text",
                header: "密钥",
                question: "输入口令",
                options: null,
                isOther: false,
                isSecret: true,
              },
            ],
          },
        });
      } else if (scenario === "non_blocking_timeout" || scenario === "non_blocking_pause_resume") {
        send({
          id: 9002,
          method: "item/tool/requestUserInput",
          params: {
            threadId,
            turnId,
            itemId: "req-item-nb",
            isBlocking: false,
            questions: [
              {
                id: "q_nb",
                header: "追问",
                question: "要顺便加测试吗？",
                options: [{ label: "加", description: "" }],
                isOther: false,
                isSecret: false,
              },
            ],
          },
        });
      } else if (scenario === "server_resolved") {
        send({
          id: 9003,
          method: "item/tool/requestUserInput",
          params: {
            threadId,
            turnId,
            itemId: "req-item-sr",
            questions: [
              { id: "q1", header: null, question: "确认？", options: [{ label: "是", description: "" }], isOther: false },
            ],
          },
        });
        pendingServerResolved = () => {
          send({ method: "serverRequest/resolved", params: { threadId, requestId: 9003 } });
        };
      }
      return;
    }
    case "turn/interrupt":
    case "thread/unsubscribe":
      return reply({});
    default:
      return reply({});
  }
});
`;
  writeFileSync(binPath, script);
  chmodSync(binPath, 0o755);

  const db = openDatabase(":memory:");
  const processes = new ProcessSupervisor(db, () => {});
  const adapter = new CodexAdapter({
    processes,
    log: () => {},
    path: async () => `${dir}:${process.env.PATH ?? ""}`,
    clientVersion: "0.1.0",
    nonBlockingTimeoutMs: options.nonBlockingTimeoutMs,
  });

  cleanups.push(async () => {
    await adapter.close();
    await processes.stopAll();
    db.close();
  });

  const readResponses = (): Array<{ id: number | string; result?: unknown; error?: unknown }> => {
    try {
      return readFileSync(respFile, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line));
    } catch {
      return [];
    }
  };

  /** Round-trips a lightweight RPC over the same FIFO stdio pipe so prior stdin writes are processed on disk. */
  const syncPipe = async () => {
    await adapter.readQuota();
  };

  return { adapter, dir, readResponses, syncPipe };
}

function createEventWaiter() {
  const events: HarnessEvent[] = [];
  const waiters: Array<{
    predicate: (e: HarnessEvent) => boolean;
    resolve: (e: HarnessEvent) => void;
    timer: ReturnType<typeof setTimeout>;
  }> = [];

  const onEvent = (event: HarnessEvent) => {
    events.push(event);
    for (let i = waiters.length - 1; i >= 0; i--) {
      const waiter = waiters[i]!;
      if (waiter.predicate(event)) {
        waiters.splice(i, 1);
        realClearTimeout(waiter.timer);
        waiter.resolve(event);
      }
    }
  };

  const next = <T extends HarnessEvent>(predicate: (e: HarnessEvent) => e is T, timeoutMs = 3_000): Promise<T> => {
    const existing = events.find(predicate);
    if (existing) return Promise.resolve(existing);
    return new Promise<T>((resolve, reject) => {
      const entry = {
        predicate,
        resolve: resolve as (e: HarnessEvent) => void,
        timer: realSetTimeout(() => {
          const idx = waiters.indexOf(entry);
          if (idx >= 0) waiters.splice(idx, 1);
          reject(new Error(`timed out waiting for matching harness event after ${timeoutMs} ms`));
        }, timeoutMs),
      };
      entry.timer.unref();
      waiters.push(entry);
    });
  };

  return { events, onEvent, next };
}

describe("Codex item/tool/requestUserInput mapping & adapter", () => {
  test("CodexThreadMapper maps single, single+other, text-only, secret, isBlocking=false 120s, and rejects stale turnId", () => {
    const mapper = new CodexThreadMapper("t-native");
    mapper.map({
      method: "turn/started",
      params: { threadId: "t-native", turn: { id: "turn-active", status: "inProgress" } },
    });

    // Stale turnId is rejected.
    const stale = mapper.request(
      {
        id: 1,
        method: "item/tool/requestUserInput",
        params: {
          threadId: "t-native",
          turnId: "turn-old",
          questions: [{ id: "q1", question: "Old?", options: null }],
        },
      },
      10_000,
    );
    assert.equal(stale, null);

    // Valid active turn with mixed modes + isBlocking: false -> autoResolveAt = now + 120_000.
    const mapped = mapper.request(
      {
        id: 2,
        method: "item/tool/requestUserInput",
        params: {
          threadId: "t-native",
          turnId: "turn-active",
          isBlocking: false,
          questions: [
            {
              id: "q_single",
              header: "语言",
              question: "选哪个？",
              options: [
                { label: "TS", description: "TypeScript" },
                { label: "Rust", description: "" },
              ],
              isOther: true,
              isSecret: false,
            },
            {
              id: "q_text",
              header: "",
              question: "输入口令",
              options: [],
              isOther: false,
              isSecret: true,
            },
          ],
        },
      },
      50_000,
    );
    assert.ok(mapped && mapped.kind === "user_input");
    assert.equal(mapped.blocking, false);
    assert.equal(mapped.autoResolveAt, 50_000 + CODEX_NON_BLOCKING_TIMEOUT_MS);
    assert.equal(mapped.questions.length, 2);
    assert.deepEqual(mapped.questions[0], {
      id: "q_single",
      header: "语言",
      question: "选哪个？",
      mode: "single",
      options: [
        { id: "TS", label: "TS", description: "TypeScript" },
        { id: "Rust", label: "Rust", description: null },
      ],
      allowOther: true,
      isSecret: false,
      required: true,
    });
    assert.deepEqual(mapped.questions[1], {
      id: "q_text",
      header: null,
      question: "输入口令",
      mode: "text",
      options: [],
      allowOther: false,
      isSecret: true,
      required: true,
    });
  });

  test("CodexSession encodes official 0.177.1 TUI answers ([label], None of the above + user_note:, free text user_note:)", async () => {
    const h = setupFakeCodex("blocking_submit");
    const status = await h.adapter.detect();
    assert.equal(status.state, "ready");
    await h.adapter.discover();

    const waiter = createEventWaiter();
    const session = await h.adapter.openSession({
      threadId: "t-codex-1",
      cwd: h.dir,
      selection: TEST_SELECTION,
      permissionMode: "ask",
      resume: null,
      suco: null,
      onEvent: waiter.onEvent,
    });
    await session.startTurn({ inputId: "in-1", text: "go", attachments: [] });

    const opened = await waiter.next(
      (e): e is Extract<HarnessEvent, { type: "request.opened" }> => e.type === "request.opened",
    );
    assert.equal(opened.request.kind, "user_input");

    const answer: RuntimeAnswer = {
      kind: "user_input",
      action: "submit",
      answers: {
        q_preset: { optionIds: ["React"], text: null },
        q_other: { optionIds: [], text: "赛博朋克" },
        q_text: { optionIds: [], text: "secret-42" },
      },
    };
    await session.respondToRequest(opened.requestId, answer);

    await h.syncPipe();
    const replies = h.readResponses();
    assert.equal(replies.length, 1);
    assert.deepEqual(replies[0], {
      id: 9001,
      result: {
        answers: {
          q_preset: { answers: ["React"] },
          q_other: { answers: ["None of the above", "user_note: 赛博朋克"] },
          q_text: { answers: ["user_note: secret-42"] },
        },
      },
    });
  });

  test("pauseRequestAutoResolve pauses countdown idempotently and resumeRequestAutoResolve restarts it", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_700_000_000_000 });
    try {
      const h = setupFakeCodex("non_blocking_pause_resume", { nonBlockingTimeoutMs: 1_000 });
      await h.adapter.detect();
      await h.adapter.discover();

      const waiter = createEventWaiter();
      const session = await h.adapter.openSession({
        threadId: "t-codex-1",
        cwd: h.dir,
        selection: TEST_SELECTION,
        permissionMode: "ask",
        resume: null,
        suco: null,
        onEvent: waiter.onEvent,
      });
      await session.startTurn({ inputId: "in-3", text: "go", attachments: [] });

      const opened = await waiter.next(
        (e): e is Extract<HarnessEvent, { type: "request.opened" }> => e.type === "request.opened",
      );
      // Advance partway through the 1000ms countdown, then pause idempotently.
      t.mock.timers.tick(400);
      assert.equal(session.pauseRequestAutoResolve?.(opened.requestId), true);
      assert.equal(session.pauseRequestAutoResolve?.(opened.requestId), true);

      // Advance well past original 1000ms timeout while paused: must still NOT have expired!
      t.mock.timers.tick(2_000);
      assert.equal(
        waiter.events.some((e) => e.type === "request.resolved"),
        false,
      );
      await h.syncPipe();
      assert.equal(h.readResponses().length, 0);

      // Resume timer -> remaining 600ms must not expire early, and must expire at 600ms.
      session.resumeRequestAutoResolve?.(opened.requestId);
      t.mock.timers.tick(599);
      assert.equal(
        waiter.events.some((e) => e.type === "request.resolved"),
        false,
      );
      t.mock.timers.tick(1);
      const resolved = waiter.events.find(
        (e): e is Extract<HarnessEvent, { type: "request.resolved" }> => e.type === "request.resolved",
      );
      assert.ok(resolved, "request.resolved must be emitted synchronously when resumed timer expires");
      assert.equal(resolved.status, "expired");
      await h.syncPipe();
      const replies = h.readResponses();
      assert.equal(replies.length, 1);
      assert.deepEqual(replies[0], { id: 9002, result: { answers: {} } });
    } finally {
      t.mock.timers.reset();
    }
  });

  test("R1-7: non-blocking timeout emits request.resolved(expired) synchronously BEFORE stdio write completes, blocking any racing manual submit", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_700_000_000_000 });
    try {
      const h = setupFakeCodex("non_blocking_timeout", { nonBlockingTimeoutMs: 1_000 });
      await h.adapter.detect();
      await h.adapter.discover();

      const waiter = createEventWaiter();
      const observed: { resolvedRequestId: string | null; manualSubmitPromise: Promise<unknown> | null } = {
        resolvedRequestId: null,
        manualSubmitPromise: null,
      };
      let sessionRef: Awaited<ReturnType<typeof h.adapter.openSession>> | null = null;

      const session = await h.adapter.openSession({
        threadId: "t-codex-r1-7",
        cwd: h.dir,
        selection: TEST_SELECTION,
        permissionMode: "ask",
        resume: null,
        suco: null,
        onEvent: (e) => {
          waiter.onEvent(e);
          if (e.type === "request.resolved" && e.status === "expired") {
            observed.resolvedRequestId = e.requestId;
            // Simulate a manual submit racing right as timeout fires: adapter pending is already claimed!
            observed.manualSubmitPromise =
              sessionRef
                ?.respondToRequest(e.requestId, {
                  kind: "user_input",
                  action: "submit",
                  answers: { q_nb: { optionIds: ["加"], text: null } },
                })
                .then(
                  () => null,
                  (err: unknown) => err,
                ) ?? null;
          }
        },
      });
      sessionRef = session;
      await session.startTurn({ inputId: "in-r1-7", text: "go", attachments: [] });

      await waiter.next((e): e is Extract<HarnessEvent, { type: "request.opened" }> => e.type === "request.opened");
      t.mock.timers.tick(1_000);

      assert.notEqual(observed.resolvedRequestId, null);
      assert.ok(observed.manualSubmitPromise);
      const manualSubmitError = await observed.manualSubmitPromise;
      await h.syncPipe();
      const replies = h.readResponses();
      assert.equal(replies.length, 1);
      assert.deepEqual(replies[0], { id: 9002, result: { answers: {} } });
      assert.ok(manualSubmitError instanceof Error);
    } finally {
      t.mock.timers.reset();
    }
  });

  test("serverRequest/resolved withdraws pending request atomically without double-writing", async () => {
    const h = setupFakeCodex("server_resolved");
    await h.adapter.detect();
    await h.adapter.discover();

    const waiter = createEventWaiter();
    const session = await h.adapter.openSession({
      threadId: "t-codex-1",
      cwd: h.dir,
      selection: TEST_SELECTION,
      permissionMode: "ask",
      resume: null,
      suco: null,
      onEvent: waiter.onEvent,
    });
    await session.startTurn({ inputId: "in-4", text: "go", attachments: [] });

    await waiter.next((e): e is Extract<HarnessEvent, { type: "request.opened" }> => e.type === "request.opened");
    // Release the fake CLI's serverRequest/resolved notification deterministically after request.opened is pending.
    await h.syncPipe();
    const resolved = await waiter.next(
      (e): e is Extract<HarnessEvent, { type: "request.resolved" }> => e.type === "request.resolved",
    );
    assert.equal(h.readResponses().length, 0);

    // Attempting to respond after withdrawal fails cleanly and writes nothing.
    await assert.rejects(() =>
      session.respondToRequest(resolved.requestId, { kind: "user_input", action: "decline", answers: {} }),
    );
    await h.syncPipe();
    assert.equal(h.readResponses().length, 0);
  });
});
