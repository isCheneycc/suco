import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { makeTempDir } from "../temp.ts";
import { openDatabase } from "../storage/db.ts";
import { EffectDeferred, type EffectHandler, EffectWorker } from "./effects.ts";
import { Orchestrator } from "./orchestrator.ts";
import type { Reactor } from "./types.ts";
import { deferred, THREAD_DEFAULTS } from "../testing/fixtures.ts";

// When a thread is created, an effect renames it (stands in for "start the provider session" effects).
const reactor: Reactor = (event) =>
  event.type === "thread.created" ? [{ kind: "title", payload: { threadId: event.payload.thread.id } }] : [];
const titleCommand = (payload: unknown) => {
  const { threadId } = payload as { threadId: string };
  return [{ type: "thread.rename" as const, threadId, title: "from effect" }];
};

const outbox = (db: ReturnType<typeof openDatabase>) =>
  db
    .prepare("SELECT kind, status, attempts, last_error FROM outbox ORDER BY id")
    .all()
    .map((row) => ({ ...row }));

function setup(handler: EffectHandler, options: { maxAttempts?: number } = {}, path = ":memory:") {
  const db = openDatabase(path);
  const orchestrator = new Orchestrator(db, { reactor });
  const worker = new EffectWorker(db, orchestrator, {
    handlers: { title: handler },
    retryDelayMs: () => 5,
    maxAttempts: options.maxAttempts,
  });
  return { db, orchestrator, worker };
}

const createThread = (o: Orchestrator, id = "t1") =>
  o.dispatch({
    commandId: `create-${id}`,
    command: { type: "thread.create", threadId: id, projectId: null, title: "", ...THREAD_DEFAULTS },
  });

const until = async (condition: () => boolean, timeoutMs = 2000) => {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > timeoutMs) throw new Error("condition not met in time");
    await new Promise((r) => setTimeout(r, 5));
  }
};

describe("effect worker", () => {
  test("the outbox row commits with the event, and the handler's commands come back through the Orchestrator", async () => {
    const { db, orchestrator, worker } = setup(async (payload) => titleCommand(payload));
    createThread(orchestrator);
    assert.deepEqual(outbox(db), [{ kind: "title", status: "pending", attempts: 0, last_error: null }]);

    worker.start();
    await worker.idle();
    await worker.stop();

    assert.equal(orchestrator.readModel.thread("t1")!.title, "from effect");
    assert.deepEqual(outbox(db), [{ kind: "title", status: "done", attempts: 1, last_error: null }]);
    const rename = orchestrator.events.readAfter(2, 10)[0]!;
    assert.equal(rename.commandId, "suco:effect:1:1:0");
  });

  test("a failing handler is retried with backoff and then succeeds", async () => {
    let calls = 0;
    const { db, orchestrator, worker } = setup(async (payload, { attempt }) => {
      calls++;
      if (attempt < 3) throw new Error(`flaky ${attempt}`);
      return titleCommand(payload);
    });
    worker.start();
    createThread(orchestrator);
    await until(() => orchestrator.readModel.thread("t1")?.title === "from effect");
    await worker.stop();
    assert.equal(calls, 3);
    assert.deepEqual(outbox(db), [{ kind: "title", status: "done", attempts: 3, last_error: null }]);
  });

  test("after maxAttempts the effect is parked as failed with its last error", async () => {
    const { db, orchestrator, worker } = setup(
      async () => {
        throw new Error("always");
      },
      { maxAttempts: 2 },
    );
    worker.start();
    createThread(orchestrator);
    await until(() => (outbox(db)[0] as { status: string }).status === "failed");
    await worker.stop();
    assert.deepEqual(outbox(db), [{ kind: "title", status: "failed", attempts: 2, last_error: "always" }]);
  });

  test("commands from effects are validated like client commands: a lone surrogate never reaches storage", async () => {
    const { db, orchestrator, worker } = setup(
      async () => [{ type: "thread.rename" as const, threadId: "t1", title: "cut \uD83D" }],
      { maxAttempts: 1 },
    );
    worker.start();
    createThread(orchestrator);
    await until(() => (outbox(db)[0] as { status: string }).status === "failed");
    await worker.stop();
    assert.equal(orchestrator.readModel.thread("t1")!.title, "");
    assert.equal(orchestrator.events.headSequence(), 2, "only workspace.created and thread.created");
  });

  test("an effect with no handler fails at once instead of retrying", async () => {
    const db = openDatabase(":memory:");
    const orchestrator = new Orchestrator(db, { reactor });
    const worker = new EffectWorker(db, orchestrator, { handlers: {} });
    worker.start();
    createThread(orchestrator);
    await worker.idle();
    await worker.stop();
    assert.deepEqual(outbox(db), [
      { kind: "title", status: "failed", attempts: 1, last_error: 'no handler for effect kind "title"' },
    ]);
  });

  test("pending effects survive a restart and run in the next Host", async () => {
    const dir = makeTempDir("suco-effects-");
    after(() => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, "state.sqlite");

    // First Host commits the event and its outbox row, then dies before its worker runs.
    const first = setup(async () => [], {}, path);
    createThread(first.orchestrator);
    first.db.close();

    const second = setup(async (payload) => titleCommand(payload), {}, path);
    second.worker.start();
    await second.worker.idle();
    await second.worker.stop();
    assert.deepEqual(outbox(second.db), [{ kind: "title", status: "done", attempts: 1, last_error: null }]);
    assert.equal(second.orchestrator.readModel.thread("t1")!.title, "from effect");
    second.db.close();
  });

  test("an effect's commands commit all together with its completion, or not at all", async () => {
    // Attempt 1 returns [rename t1, rename t2] while t2 does not exist yet: nothing may land.
    // Attempt 2, after t2 exists, returns only [rename t2] (a handler that skips work it believes is done).
    let calls = 0;
    const { db, orchestrator, worker } = setup(async () => {
      calls++;
      const renameT2 = { type: "thread.rename" as const, threadId: "t2", title: "B" };
      return calls === 1 ? [{ type: "thread.rename" as const, threadId: "t1", title: "A" }, renameT2] : [renameT2];
    });
    createThread(orchestrator, "t1");
    worker.start();
    await until(() => (outbox(db)[0] as { attempts: number }).attempts === 1);
    assert.equal(orchestrator.readModel.thread("t1")!.title, "", "attempt 1 rolled back entirely");
    assert.equal(db.prepare("SELECT count(*) AS n FROM command_receipts WHERE command_id LIKE 'suco:%'").get()!.n, 0);

    orchestrator.dispatch({
      commandId: "create-t2",
      command: { type: "thread.create", threadId: "t2", projectId: null, title: "", ...THREAD_DEFAULTS },
    });
    await until(() => (outbox(db)[0] as { status: string }).status === "done");
    await worker.stop();
    assert.equal(orchestrator.readModel.thread("t2")!.title, "B");
    // t2's own creation queued a second effect, which also ran.
    assert.deepEqual(
      outbox(db).map((r) => (r as { status: string }).status),
      ["done", "done"],
    );
  });

  test("EffectDeferred does not consume maxAttempts, wakes immediately via wakeDeferred, and bounds wait via maxWaitMs", async () => {
    let clock = 1_000;
    let ready = false;
    let calls = 0;
    const db = openDatabase(":memory:");
    const orchestrator = new Orchestrator(db, { reactor, now: () => clock });
    const worker = new EffectWorker(db, orchestrator, {
      handlers: {
        title: async (payload) => {
          calls++;
          if (!ready) throw new EffectDeferred("waiting for catalog", { delayMs: 2_000, maxWaitMs: 60_000 });
          return titleCommand(payload);
        },
      },
      now: () => clock,
      maxAttempts: 2,
    });
    createThread(orchestrator);
    worker.start();
    await worker.idle();

    // Even after 6 deferred checks (12 seconds > 3.75s default backoff and > maxAttempts=2), attempts stays 0.
    for (let i = 0; i < 6; i++) {
      clock += 2_000;
      worker.wake();
      await worker.idle();
    }
    assert.equal(calls, 7);
    assert.deepEqual(outbox(db), [
      { kind: "title", status: "pending", attempts: 0, last_error: "waiting for catalog" },
    ]);

    // When prerequisite settles, wakeDeferred wakes it immediately without waiting for the 2s timer.
    ready = true;
    worker.wakeDeferred("title");
    await worker.idle();
    await worker.stop();
    assert.equal(orchestrator.readModel.thread("t1")!.title, "from effect");
    assert.deepEqual(outbox(db), [{ kind: "title", status: "done", attempts: 1, last_error: null }]);

    // A prerequisite stuck past maxWaitMs falls through to normal failure counting and stops spinning.
    let stuckClock = 1_000;
    const stuckDb = openDatabase(":memory:");
    const stuckOrch = new Orchestrator(stuckDb, { reactor, now: () => stuckClock });
    const stuckWorker = new EffectWorker(stuckDb, stuckOrch, {
      handlers: {
        title: async () => {
          throw new EffectDeferred("never settles", { delayMs: 1_000, maxWaitMs: 5_000 });
        },
      },
      now: () => stuckClock,
      retryDelayMs: () => 500,
      maxAttempts: 1,
    });
    createThread(stuckOrch);
    stuckWorker.start();
    await stuckWorker.idle();
    assert.deepEqual(outbox(stuckDb), [{ kind: "title", status: "pending", attempts: 0, last_error: "never settles" }]);
    stuckClock += 5_000;
    stuckWorker.wake();
    await stuckWorker.idle();
    await stuckWorker.stop();
    assert.deepEqual(outbox(stuckDb), [{ kind: "title", status: "failed", attempts: 1, last_error: "never settles" }]);
  });
});

test("local FIFO starts first, neither lane blocks the other, and new local work bypasses an in-flight title", async () => {
  const db = openDatabase(":memory:");
  const orchestrator = new Orchestrator(db, {
    reactor: (event) =>
      event.type === "thread.created"
        ? ["title", "tool", "turn"].map((kind) => ({ kind, payload: event.payload.thread.id }))
        : [],
  });
  const release = deferred();
  const seen: string[] = [];
  const record: EffectHandler = async (id, { effectId }) => {
    seen.push(`${id}:${effectId}`);
  };
  const worker = new EffectWorker(db, orchestrator, {
    localKinds: ["tool", "turn"],
    handlers: {
      tool: record,
      turn: record,
      title: async (id, ctx) => {
        await record(id, ctx);
        await release.promise;
      },
    },
  });
  try {
    createThread(orchestrator, "a");
    worker.start();
    await until(() => seen.length >= 3);
    createThread(orchestrator, "b");
    await until(() => seen.length >= 5);
    assert.deepEqual(seen, ["a:2", "a:1", "a:3", "b:5", "b:6"]);
    release.resolve();
    await worker.idle();
    assert.equal(seen[5], "b:4");
  } finally {
    release.resolve();
    await worker.stop();
    db.close();
  }
});
