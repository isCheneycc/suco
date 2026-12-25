import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { type HarnessEvent, TurnDeliveryUnknown } from "../contract.ts";
import { CodexSession } from "./adapter.ts";
import { RpcError } from "./appServer.ts";
import { codexGoal } from "./mapping.ts";

// `/goal` on Codex, as codex-cli 0.174.0 does it (checked 2026-12-09 with `codex app-server`):
// `thread/goal/set` makes Codex start a turn by itself, and while the goal stays active it starts the next round
// right after each turn ends (`thread/goal/updated` before every `turn/completed`), until the goal is complete.

const THREAD = "th-1";

function fakeSession(answers: Record<string, (params: Record<string, unknown>) => unknown> = {}) {
  const requests: { method: string; params: Record<string, unknown> }[] = [];
  const events: HarnessEvent[] = [];
  const server = {
    request: async (method: string, params: Record<string, unknown>) => {
      requests.push({ method, params });
      const answer = answers[method];
      return answer ? answer(params) : {};
    },
  };
  const adapter = {
    log: () => {},
    forget: () => {},
    closing: () => {},
    resolveSelection: () => ({ model: "gpt-6-luna", effort: "low", serviceTier: "default" }),
  };
  const session = new CodexSession(adapter as never, server as never, THREAD, {
    threadId: "suco-1",
    cwd: "/tmp",
    resume: null,
    selection: { provider: "codex", model: "gpt-6-luna", effort: "low", speed: null, ultracode: false } as never,
    permissionMode: "ask",
    suco: null,
    onEvent: (e) => events.push(e),
  });
  const notify = (method: string, params: Record<string, unknown>) =>
    session.handle({ method, params: { threadId: THREAD, ...params } } as never);
  return { session, requests, events, notify, adapter };
}

const goal = (status: string, objective = "tests pass") => ({
  threadId: THREAD,
  objective,
  status,
  tokenBudget: null,
  tokensUsed: 0,
  timeUsedSeconds: 0,
  createdAt: 100,
  updatedAt: 100,
});
const turn = (id: string, status = "completed") => ({ id, status, items: [], error: null });
const brief = (events: HarnessEvent[]) =>
  events.map((e) => {
    if (e.type === "goal.updated") return e.goal ? `goal ${e.goal.status} ${e.goal.iterations}` : "goal none";
    if (e.type === "turn.started") return `started ${e.turnId} [${e.inputIds.join(",")}]`;
    if (e.type === "turn.completed") return `completed ${e.turnId} ${e.status}`;
    return e.type;
  });

test("codexGoal: Codex's statuses; complete is no goal; rounds carry over for the same goal", () => {
  assert.deepEqual(codexGoal(goal("usageLimited"), null), {
    condition: "tests pass",
    status: "usage_limited",
    iterations: 0,
    lastReason: null,
    setAt: 100_000,
  });
  assert.equal(codexGoal(goal("complete"), null), null);
  assert.equal(codexGoal(null, null), null);
  const previous = {
    condition: "tests pass",
    status: "active" as const,
    iterations: 4,
    lastReason: null,
    setAt: 100_000,
  };
  assert.equal(codexGoal(goal("paused"), previous)?.iterations, 4);
  assert.equal(codexGoal(goal("active", "another"), previous)?.iterations, 0);
});

test("/goal <objective>: thread/goal/set, and the goal's rounds are one turn to the Host", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const { session, requests, events, notify } = fakeSession({ "thread/goal/set": () => ({ goal: goal("active") }) });
    await session.startTurn({ inputId: "in-1", text: "/goal tests pass", attachments: [] });
    assert.equal(requests.at(-2)?.method, "thread/settings/update", "applies model & permission before setting goal");
    assert.deepEqual(requests.at(-1), {
      method: "thread/goal/set",
      params: { threadId: THREAD, origin: "user", objective: "tests pass", status: "active" },
    });
    notify("thread/goal/updated", { turnId: null, goal: goal("active") });
    notify("turn/started", { turn: turn("n1", "inProgress") });
    notify("thread/goal/updated", { turnId: "n1", goal: goal("active") });
    notify("turn/completed", { turn: turn("n1") });
    // Codex starts the next round on its own: no end in between, and permission tightening still sees the running mode.
    const modeDuringGoal = await session.setPermissionMode("plan");
    assert.deepEqual(modeDuringGoal, { current: "ask", next: "plan" });
    notify("turn/started", { turn: turn("n2", "inProgress") });
    notify("thread/goal/updated", { turnId: "n2", goal: goal("complete") });
    notify("turn/completed", { turn: turn("n2") });
    const done = events.at(-1);
    assert.equal(
      done?.type === "turn.completed" ? done.anchor : null,
      "n2",
      "last completed round persisted in anchor",
    );
    assert.deepEqual(brief(events), [
      "goal active 0",
      "started n1 [in-1]",
      "goal active 1",
      "turn.nativeEnded",
      "started n2 []",
      "goal active 2",
      "goal none",
      "completed n2 completed",
    ]);
  } finally {
    mock.timers.reset();
  }
});

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 8; i++) await Promise.resolve();
}

test("a delayed goal continuation probes Codex and stays stoppable until Codex confirms a terminal goal", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    let status = "active";
    const first = fakeSession({
      "thread/goal/set": () => ({ goal: goal("active") }),
      "thread/goal/get": () => ({ goal: status === "complete" ? goal("complete") : goal(status) }),
      "thread/turns/list": () => ({ data: [turn("n1", "completed")] }),
    });
    await first.session.startTurn({ inputId: "in-1", text: "/goal tests pass", attachments: [] });
    first.notify("turn/started", { turn: turn("n1", "inProgress") });
    first.notify("turn/completed", { turn: turn("n1") });
    assert.equal(
      first.events.some((e) => e.type === "turn.completed"),
      false,
    );
    // Still active at 10s: probe runs and keeps the turn open so a late round still belongs to it.
    mock.timers.tick(10_000);
    await flushMicrotasks();
    assert.equal(
      first.events.some((e) => e.type === "turn.completed"),
      false,
    );
    // Once Codex reports paused/complete and no turn in progress, the next probe closes the turn.
    status = "paused";
    mock.timers.tick(10_000);
    await flushMicrotasks();
    assert.equal(brief(first.events).at(-1), "completed n1 completed");

    const second = fakeSession({
      "thread/goal/set": (p) => ({ goal: goal(String(p.status ?? "active")) }),
      "thread/turns/list": () => ({ data: [turn("n1", "completed")] }),
      "thread/backgroundTerminals/list": () => ({ data: [] }),
    });
    await second.session.startTurn({ inputId: "in-1", text: "/goal tests pass", attachments: [] });
    second.notify("turn/started", { turn: turn("n1", "inProgress") });
    second.notify("turn/completed", { turn: turn("n1") });
    await second.session.interruptTurn();
    assert.deepEqual(
      second.requests.slice(2).map((r) => r.method),
      ["thread/goal/set", "thread/turns/list", "thread/backgroundTerminals/clean", "thread/backgroundTerminals/list"],
      "between-rounds stop pauses the goal, checks turns, and cleans background commands before reporting interrupted",
    );
    assert.equal(second.requests[2]?.params.status, "paused");
    assert.equal(brief(second.events).at(-1), "completed n1 interrupted");
    // A round Codex starts anyway is interrupted, not shown.
    second.notify("turn/started", { turn: turn("n2", "inProgress") });
    assert.deepEqual(second.requests.at(-1), { method: "turn/interrupt", params: { threadId: THREAD, turnId: "n2" } });
    assert.equal(brief(second.events).includes("started n2 []"), false);
    mock.timers.tick(10_000);
  } finally {
    mock.timers.reset();
  }
});

test("between-rounds stop withholds interrupted when pause or command cleanup fails, and escalates forceStop to restart", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    // Pause rejected while goal remains active -> no premature interrupted; forceStop reports restart.
    const stuckPause = fakeSession({
      "thread/goal/set": (p) => {
        if (p.status === "paused") throw new Error("pause timeout");
        return { goal: goal("active") };
      },
      "thread/goal/get": () => ({ goal: goal("active") }),
      "thread/backgroundTerminals/list": () => ({ data: [] }),
    });
    await stuckPause.session.startTurn({ inputId: "in-1", text: "/goal tests pass", attachments: [] });
    stuckPause.notify("turn/started", { turn: turn("n1", "inProgress") });
    stuckPause.notify("turn/completed", { turn: turn("n1") });
    await stuckPause.session.interruptTurn();
    assert.equal(
      stuckPause.events.some((e) => e.type === "turn.completed"),
      false,
      "must not report interrupted while goal stays active",
    );
    assert.equal(await stuckPause.session.forceStop(), "restart");

    // Background command stays alive -> no premature interrupted; forceStop reports restart.
    const stuckCmd = fakeSession({
      "thread/goal/set": (p) => ({ goal: goal(String(p.status ?? "active")) }),
      "thread/turns/list": () => ({ data: [turn("n1", "completed")] }),
      "thread/backgroundTerminals/list": () => ({ data: [{ id: "bg-1" }] }),
      "thread/backgroundTerminals/clean": () => {
        throw new Error("clean failed");
      },
    });
    await stuckCmd.session.startTurn({ inputId: "in-2", text: "/goal tests pass", attachments: [] });
    stuckCmd.notify("turn/started", { turn: turn("n1", "inProgress") });
    stuckCmd.notify("turn/completed", { turn: turn("n1") });
    await stuckCmd.session.interruptTurn();
    assert.equal(
      stuckCmd.events.some((e) => e.type === "turn.completed"),
      false,
      "must not report interrupted when background command cleanup fails",
    );
    assert.equal(await stuckCmd.session.forceStop(), "restart");
  } finally {
    mock.timers.reset();
  }
});

test("thread/settings/update timeout before thread/goal/set throws raw error (not TurnDeliveryUnknown) and avoids restart", async () => {
  const { session, requests } = fakeSession({
    "thread/settings/update": () => {
      throw new Error("request timed out");
    },
    "thread/backgroundTerminals/list": () => ({ data: [] }),
  });
  let caught: unknown;
  try {
    await session.startTurn({ inputId: "in-1", text: "/goal tests pass", attachments: [] });
  } catch (err) {
    caught = err;
  }
  assert.ok(caught instanceof Error);
  assert.equal(caught instanceof TurnDeliveryUnknown, false, "settings timeout never sent thread/goal/set");
  assert.deepEqual(
    requests.map((r) => r.method),
    ["thread/settings/update"],
  );
  assert.equal(await session.forceStop(), "stopped");
});

test("late turn completion while pause is pending does not emit interrupted until pause succeeds", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    // Subcase A: pause fails and goal stays active -> stashed turn/completed must NOT emit interrupted.
    let rejectPause!: (err: Error) => void;
    const failing = fakeSession({
      "thread/goal/set": (p) => {
        if (p.status === "paused") {
          return new Promise((_, reject) => {
            rejectPause = reject;
          });
        }
        return { goal: goal("active") };
      },
      "thread/goal/get": () => ({ goal: goal("active") }),
      "thread/backgroundTerminals/list": () => ({ data: [] }),
    });
    await failing.session.startTurn({ inputId: "in-1", text: "/goal tests pass", attachments: [] });
    const stopPromise = failing.session.interruptTurn();
    await flushMicrotasks();
    failing.notify("turn/started", { turn: turn("n1", "inProgress") });
    failing.notify("turn/completed", { turn: turn("n1", "interrupted") });
    await flushMicrotasks();
    assert.equal(
      failing.events.some((e) => e.type === "turn.completed"),
      false,
      "must not emit interrupted while pause request is still pending",
    );
    rejectPause(new Error("pause failed"));
    await stopPromise;
    await flushMicrotasks();
    assert.equal(
      failing.events.some((e) => e.type === "turn.completed"),
      false,
      "must still withhold interrupted when pause failed and goal stayed active",
    );

    // Subcase B: pause resolves -> stashed turn/completed flushes once command cleanup succeeds.
    let resolvePause!: (v: unknown) => void;
    const succeeding = fakeSession({
      "thread/goal/set": (p) => {
        if (p.status === "paused") {
          return new Promise((resolve) => {
            resolvePause = resolve;
          });
        }
        return { goal: goal("active") };
      },
      "thread/backgroundTerminals/list": () => ({ data: [] }),
    });
    await succeeding.session.startTurn({ inputId: "in-2", text: "/goal tests pass", attachments: [] });
    const stopOk = succeeding.session.interruptTurn();
    await flushMicrotasks();
    succeeding.notify("turn/started", { turn: turn("n2", "inProgress") });
    succeeding.notify("turn/completed", { turn: turn("n2", "interrupted") });
    await flushMicrotasks();
    assert.equal(
      succeeding.events.some((e) => e.type === "turn.completed"),
      false,
      "held until pause confirms",
    );
    resolvePause({ goal: goal("paused") });
    await stopOk;
    await flushMicrotasks();
    assert.equal(brief(succeeding.events).at(-1), "completed n2 interrupted");
    assert.ok(succeeding.requests.some((r) => r.method === "thread/backgroundTerminals/clean"));
  } finally {
    mock.timers.reset();
  }
});

test("late thread/settings/update answer after interruptTurn and forceStop never dispatches thread/goal/set", async () => {
  let resolveSettings!: (v: unknown) => void;
  const { session, requests } = fakeSession({
    "thread/settings/update": () =>
      new Promise((resolve) => {
        resolveSettings = resolve;
      }),
    "thread/backgroundTerminals/list": () => ({ data: [] }),
  });
  const pendingStart = session.startTurn({ inputId: "in-1", text: "/goal tests pass", attachments: [] });
  await flushMicrotasks();
  await session.interruptTurn();
  assert.equal(await session.forceStop(), "stopped");
  resolveSettings({});
  await assert.rejects(pendingStart, /stopped before goal was dispatched/);
  assert.equal(
    requests.some((r) => r.method === "thread/goal/set"),
    false,
    "must never send thread/goal/set after stop/forceStop",
  );
});

test("agent-originated /goal uses origin automatic; explicit /goal read error fails instead of completing", async () => {
  const agent = fakeSession({
    "thread/goal/set": (p) => ({ goal: goal(String(p.status ?? "active")) }),
    "thread/turns/list": () => ({ data: [] }),
    "thread/backgroundTerminals/list": () => ({ data: [] }),
  });
  await agent.session.startTurn({ inputId: "in-a", text: "/goal ship it", origin: "agent", attachments: [] });
  assert.equal(agent.requests.at(-1)?.params.origin, "automatic");
  await agent.session.interruptTurn();
  assert.equal(brief(agent.events).at(-1), "completed suco-goal-in-a interrupted");

  const system = fakeSession({
    "thread/goal/set": (p) => ({ goal: goal(String(p.status ?? "active")) }),
    "thread/turns/list": () => ({ data: [] }),
    "thread/backgroundTerminals/list": () => ({ data: [] }),
  });
  await system.session.startTurn({ inputId: "in-s", text: "/goal ship it", origin: "system", attachments: [] });
  assert.equal(system.requests.at(-1)?.params.origin, "automatic");
  await system.session.interruptTurn();

  const failing = fakeSession({
    "thread/goal/get": () => {
      throw new RpcError("thread/goal/get", -32603, "goal read failed");
    },
  });
  await assert.rejects(
    failing.session.startTurn({ inputId: "in-b", text: "/goal", attachments: [] }),
    /goal read failed/,
  );
  assert.equal(failing.events.length, 0);
});

test("/goal clear and /goal alone start no Codex turn; the message's turn starts and ends at once", async () => {
  const { session, requests, events } = fakeSession({
    "thread/goal/clear": () => ({ cleared: true }),
    "thread/goal/get": () => ({ goal: goal("paused") }),
  });
  await session.startTurn({ inputId: "in-1", text: "/goal", attachments: [] });
  await session.startTurn({ inputId: "in-2", text: "/goal off", attachments: [] });
  assert.deepEqual(
    requests.map((r) => r.method),
    ["thread/goal/get", "thread/goal/clear"],
  );
  assert.deepEqual(brief(events), [
    "goal paused 0",
    "started suco-goal-in-1 [in-1]",
    "completed suco-goal-in-1 completed",
    "goal none",
    "started suco-goal-in-2 [in-2]",
    "completed suco-goal-in-2 completed",
  ]);
});

test("a goal Codex refuses fails the message with Codex's own error; clearGoal ends a running goal", async () => {
  const { session, requests, events } = fakeSession({
    "thread/goal/set": () => {
      throw new RpcError("thread/goal/set", -32600, "goals are disabled");
    },
    "thread/goal/clear": () => ({ cleared: true }),
  });
  await assert.rejects(
    session.startTurn({ inputId: "in-1", text: "/goal tests pass", attachments: [] }),
    /goals are disabled/,
  );
  assert.equal(events.length, 0);
  session.handle({
    method: "thread/goal/updated",
    params: { threadId: THREAD, turnId: null, goal: goal("active") },
  } as never);
  await session.clearGoal();
  assert.deepEqual(requests.at(-1), { method: "thread/goal/clear", params: { threadId: THREAD, origin: "user" } });
  assert.equal(brief(events).at(-1), "goal none");
});

test("a device grant revoked during goal settings update blocks goal dispatch without an uncertain delivery", async () => {
  let active = true;
  const { session, requests } = fakeSession({
    "thread/settings/update": () => {
      active = false;
      return {};
    },
    "thread/goal/set": () => {
      throw new Error("unexpected goal dispatch");
    },
  });
  const denied = new Error("device revoked");
  await assert.rejects(
    session.startTurn({ inputId: "in", text: "/goal tests pass", attachments: [] }, () => {
      if (!active) throw denied;
    }),
    (error) => error === denied,
  );
  assert.deepEqual(
    requests.map((r) => r.method),
    ["thread/settings/update"],
  );
});

test("a device grant revoked while resolving the model blocks ordinary Codex turns", async () => {
  const { session, requests, adapter } = fakeSession();
  let active = true;
  Object.assign(adapter, {
    resolveSelectionFresh: async () => {
      active = false;
      return adapter.resolveSelection();
    },
  });
  await assert.rejects(
    session.startTurn({ inputId: "in", text: "hello", attachments: [] }, () => {
      if (!active) throw new Error("device revoked");
    }),
    /device revoked/,
  );
  assert.deepEqual(requests, []);
});

test("R1-5: /compact, read-only /goal, and /goal clear report unspecified effort instead of leaking the previous turn's effort", async () => {
  const { session, adapter } = fakeSession({
    "thread/compact/start": () => ({}),
    "thread/goal/get": () => ({ goal: null }),
    "thread/goal/clear": () => ({}),
  });
  Object.assign(adapter, {
    resolveSelection: () => ({
      model: "gpt-6-luna",
      effort: "high",
      effortSource: "explicit",
      serviceTier: "default",
      cyberAccessProgram: null,
    }),
  });

  // 1. First turn is `/compact`: explicitly returns `{ effort: null, source: "unspecified" }` (never null/fallback).
  await session.startTurn({ inputId: "c0", text: "/compact", attachments: [] });
  assert.deepEqual(session.resolvedEffort(), { effort: null, source: "unspecified" });

  // 2. Ordinary turn records explicit high.
  await session.startTurn({ inputId: "u1", text: "regular turn", attachments: [] });
  assert.deepEqual(session.resolvedEffort(), { effort: "high", source: "explicit" });

  // 3. Subsequent `/compact` clears previous turn's effort to `{ effort: null, source: "unspecified" }`.
  await session.startTurn({ inputId: "c1", text: "/compact", attachments: [] });
  assert.deepEqual(session.resolvedEffort(), { effort: null, source: "unspecified" });

  // 4. Read-only `/goal` and `/goal clear` synthetic turns also record `{ effort: null, source: "unspecified" }`.
  await session.startTurn({ inputId: "u2", text: "another regular turn", attachments: [] });
  assert.deepEqual(session.resolvedEffort(), { effort: "high", source: "explicit" });
  await session.startTurn({ inputId: "g1", text: "/goal", attachments: [] });
  assert.deepEqual(session.resolvedEffort(), { effort: null, source: "unspecified" });

  await session.startTurn({ inputId: "u3", text: "third regular turn", attachments: [] });
  assert.deepEqual(session.resolvedEffort(), { effort: "high", source: "explicit" });
  await session.startTurn({ inputId: "g2", text: "/goal clear", attachments: [] });
  assert.deepEqual(session.resolvedEffort(), { effort: null, source: "unspecified" });
});

test("interrupting a later Codex turn terminates only commands started in it", async () => {
  let data = [
    { itemId: "earlier", processId: "1" },
    { itemId: "current", processId: "2" },
  ];
  const { notify, session, requests } = fakeSession({
    "thread/backgroundTerminals/list": () => ({ data }),
    "thread/backgroundTerminals/terminate": ({ processId }) => {
      data = data.filter((t) => t.processId !== processId);
      return { terminated: true };
    },
  });
  for (const id of ["earlier", "current"]) {
    notify("turn/started", { turn: turn(id, "inProgress") });
    notify("item/started", {
      turnId: id,
      item: { type: "commandExecution", id, command: "node server.js", status: "inProgress" },
    });
    if (id === "earlier") notify("turn/completed", { turn: turn(id) });
  }
  await session.interruptTurn();
  notify("turn/completed", { turn: turn("current", "interrupted") });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(data, [{ itemId: "earlier", processId: "1" }]);
  assert.ok(!requests.some((r) => r.method.endsWith("/clean")));
});

for (const rounds of [0, 2]) {
  test(`stopping /goal after ${rounds} rounds preserves the preceding service and stops only this goal's commands`, async () => {
    let data: { itemId: string; processId: string }[] = [];
    const { notify, session, requests, events } = fakeSession({
      "thread/goal/set": (p) => ({ goal: goal(String(p.status ?? "active")) }),
      "thread/turns/list": () => ({ data: [] }),
      "thread/backgroundTerminals/list": () => ({ data }),
      "thread/backgroundTerminals/terminate": ({ processId }) => {
        data = data.filter((t) => t.processId !== processId);
        return { terminated: true };
      },
    });
    const run = (id: string) => {
      notify("turn/started", { turn: turn(id, "inProgress") });
      data.push({ itemId: id, processId: "handle-" + id });
      notify("item/started", {
        turnId: id,
        item: { type: "commandExecution", id, command: "node server.js", status: "inProgress" },
      });
      notify("turn/completed", { turn: turn(id) });
    };
    run("earlier");
    await session.startTurn({ inputId: "goal", text: "/goal run checks", attachments: [] });
    for (let i = 0; i < rounds; i++) run("round-" + i);
    await session.interruptTurn();
    assert.ok(brief(events).at(-1)?.endsWith(" interrupted"));
    assert.deepEqual(data, [{ itemId: "earlier", processId: "handle-earlier" }]);
    assert.ok(!requests.some((r) => r.method.endsWith("/clean")));
  });
}
