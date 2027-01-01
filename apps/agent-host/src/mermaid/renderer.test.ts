import assert from "node:assert/strict";
import { EventEmitter, getEventListeners } from "node:events";
import { describe, test } from "node:test";
import { Worker } from "node:worker_threads";
import { MERMAID_MAX_SOURCE_LENGTH, MERMAID_MAX_SVG_BYTES, type RpcResult } from "@suco/protocol";
import { createMermaidWorkerData, isMermaidWorker, isMermaidWorkerData, resolveMermaidWorkerUrl } from "./bootstrap.ts";
import { MermaidRenderer, type MermaidWorkerLike, type MermaidWorkerSpawnContext } from "./renderer.ts";
import type { MermaidWorkerRequest } from "./worker.ts";

class FakeWorker extends EventEmitter implements MermaidWorkerLike {
  readonly messages: MermaidWorkerRequest[] = [];
  terminated = 0;
  refCount = 0;
  unrefCount = 0;
  private readonly onPost: ((req: MermaidWorkerRequest, worker: FakeWorker) => void) | undefined;
  private readonly onTerminate: (() => Promise<number>) | undefined;

  constructor(options?: {
    onPost?: (req: MermaidWorkerRequest, worker: FakeWorker) => void;
    onTerminate?: () => Promise<number>;
  }) {
    super();
    this.onPost = options?.onPost;
    this.onTerminate = options?.onTerminate;
  }

  postMessage(value: MermaidWorkerRequest): void {
    this.messages.push(value);
    this.onPost?.(value, this);
  }

  terminate(): Promise<number> {
    this.terminated += 1;
    if (this.onTerminate) return this.onTerminate();
    return Promise.resolve(0);
  }

  ref(): void {
    this.refCount += 1;
  }

  unref(): void {
    this.unrefCount += 1;
  }
}

const VALID_SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="80"></svg>';

describe("mermaid bootstrap", () => {
  test("detects worker role marker strictly and never claims worker role on main thread", () => {
    assert.equal(isMermaidWorker(), false);
    assert.equal(isMermaidWorkerData(createMermaidWorkerData()), true);
    assert.equal(isMermaidWorkerData(null), false);
    assert.equal(isMermaidWorkerData({}), false);
    assert.equal(isMermaidWorkerData({ sucoRole: "other" }), false);
  });

  test("resolves worker URL for source modules and self-bootstrapping bundles", () => {
    const devUrl = resolveMermaidWorkerUrl("file:///repo/apps/agent-host/src/mermaid/bootstrap.ts");
    assert.equal(devUrl.href, "file:///repo/apps/agent-host/src/mermaid/worker.ts");

    const hostBundle = resolveMermaidWorkerUrl("file:///Applications/Suco.app/Contents/Resources/host.mjs");
    assert.equal(hostBundle.href, "file:///Applications/Suco.app/Contents/Resources/host.mjs");

    const daemonBundle = resolveMermaidWorkerUrl("file:///Users/test%20user/dist/daemon.mjs");
    assert.equal(daemonBundle.href, "file:///Users/test%20user/dist/daemon.mjs");
  });
});

describe("MermaidRenderer", () => {
  test("is lazy on construction, rejects invalid/oversized inputs before spawning, and close() is idempotent", async () => {
    let spawned = 0;
    const renderer = new MermaidRenderer({
      createWorker: () => {
        spawned += 1;
        return new FakeWorker();
      },
    });

    assert.equal(spawned, 0);
    assert.deepEqual(await renderer.render({ source: "   \n\t ", theme: "light" }), { ok: false, reason: "invalid" });
    assert.deepEqual(await renderer.render({ source: "graph TD\nA-->\uD800", theme: "light" }), {
      ok: false,
      reason: "invalid",
    });
    assert.deepEqual(await renderer.render({ source: "a".repeat(MERMAID_MAX_SOURCE_LENGTH + 1), theme: "dark" }), {
      ok: false,
      reason: "limit",
    });
    assert.equal(spawned, 0);

    await renderer.close();
    await renderer.close();
    assert.deepEqual(await renderer.render({ source: "graph TD\nA-->B", theme: "light" }), {
      ok: false,
      reason: "failed",
    });
    assert.equal(spawned, 0);
  });

  test("reuses a single warm worker and enforces bounded queue backlog with busy", async () => {
    const workers: FakeWorker[] = [];
    const pendingReplies: Array<() => void> = [];
    const contexts: MermaidWorkerSpawnContext[] = [];

    const renderer = new MermaidRenderer({
      maxQueueSize: 2,
      idleTimeoutMs: 0,
      createWorker: (ctx) => {
        contexts.push(ctx);
        const w = new FakeWorker({
          onPost: (req, worker) => {
            pendingReplies.push(() => {
              worker.emit("message", {
                id: req.id,
                result: { ok: true, svg: `${VALID_SVG}<!--${req.params.source}-->`, width: 120, height: 80 },
              });
            });
          },
        });
        workers.push(w);
        return w;
      },
    });

    try {
      const p1 = renderer.render({ source: "graph TD\nA-->1", theme: "light" });
      const p2 = renderer.render({ source: "graph TD\nA-->2", theme: "dark" });
      const p3 = renderer.render({ source: "graph TD\nA-->3", theme: "light" });
      // Active (1) + queue (2) is full -> 4th immediately returns busy.
      const p4 = await renderer.render({ source: "graph TD\nA-->4", theme: "light" });
      assert.deepEqual(p4, { ok: false, reason: "busy" });
      assert.equal(workers.length, 1);
      assert.equal(workers[0]!.messages.length, 1);
      assert.equal(isMermaidWorkerData(contexts[0]!.workerData), true);

      // Drain strictly in FIFO serial order.
      pendingReplies.shift()!();
      const r1 = await p1;
      assert.equal(r1.ok, true);
      assert.ok(r1.ok && r1.svg.includes("A-->1"));
      assert.equal(workers[0]!.messages.length, 2);

      pendingReplies.shift()!();
      const r2 = await p2;
      assert.ok(r2.ok && r2.svg.includes("A-->2"));
      assert.equal(workers[0]!.messages.length, 3);

      pendingReplies.shift()!();
      const r3 = await p3;
      assert.ok(r3.ok && r3.svg.includes("A-->3"));
      assert.equal(workers.length, 1);
    } finally {
      await renderer.close();
    }
  });

  test("disconnect frees waiting slots immediately without interrupting the active render or other clients", async () => {
    const worker = new FakeWorker();
    const renderer = new MermaidRenderer({ maxQueueSize: 2, createWorker: () => worker });
    const old = new AbortController();
    const next = new AbortController();
    const render = (source: string, owner: AbortController) =>
      renderer.render({ source, theme: "light" }, owner.signal);
    const result = { ok: true, svg: VALID_SVG, width: 120, height: 80 };
    try {
      const active = render("active", old);
      const stale = render("discard", old);
      const retained = render("retained", next);
      assert.deepEqual(await render("full", next), { ok: false, reason: "busy" });
      old.abort();
      const admitted = render("admitted", next);
      assert.deepEqual(await stale, { ok: false, reason: "failed" });
      assert.deepEqual(await render("expired", old), { ok: false, reason: "failed" });
      for (const [index, source] of ["active", "retained", "admitted"].entries()) {
        const request = worker.messages[index]!;
        assert.equal(request.params.source, source);
        worker.emit("message", { id: request.id, result });
      }
      assert.deepEqual(await Promise.all([active, retained, admitted]), [result, result, result]);
      assert.equal(getEventListeners(next.signal, "abort").length, 0);
      assert.equal(worker.terminated, 0);
    } finally {
      await renderer.close();
    }
  });

  test("terminates wedged worker on timeout, drops late replies, and rebuilds for queued renders", async () => {
    const workers: FakeWorker[] = [];
    let activeJob2Resolve: (() => void) | null = null;

    const renderer = new MermaidRenderer({
      renderTimeoutMs: 40,
      idleTimeoutMs: 0,
      createWorker: () => {
        const generation = workers.length + 1;
        const w = new FakeWorker({
          onPost: (req, worker) => {
            if (generation === 1) {
              // Hang past renderTimeoutMs without replying.
              return;
            }
            activeJob2Resolve = () => {
              worker.emit("message", {
                id: req.id,
                result: { ok: true, svg: `${VALID_SVG}<!--gen2-${req.id}-->`, width: 200, height: 100 },
              });
            };
          },
        });
        workers.push(w);
        return w;
      },
    });

    try {
      const p1 = renderer.render({ source: "graph TD\nHang-->1", theme: "light" });
      const p2 = renderer.render({ source: "graph TD\nNext-->2", theme: "dark" });

      const r1 = await p1;
      assert.deepEqual(r1, { ok: false, reason: "timeout" });
      assert.equal(workers.length, 2);
      assert.equal(workers[0]!.terminated, 1);
      assert.equal(workers[1]!.messages.length, 1);

      const job2Id = workers[1]!.messages[0]!.id;
      // Late result & async error/exit from retired worker 1 must not contaminate job 2.
      workers[0]!.emit("message", {
        id: workers[0]!.messages[0]!.id,
        result: { ok: true, svg: `${VALID_SVG}<!--stale-1-->`, width: 10, height: 10 },
      });
      workers[0]!.emit("message", {
        id: job2Id,
        result: { ok: true, svg: `${VALID_SVG}<!--hijack-from-old-worker-->`, width: 10, height: 10 },
      });
      workers[0]!.emit("error", new Error("late error during terminate"));
      workers[0]!.emit("exit", 1);

      // Mismatched requestId on current worker must also be ignored.
      workers[1]!.emit("message", {
        id: job2Id + 99,
        result: { ok: true, svg: `${VALID_SVG}<!--wrong-id-->`, width: 10, height: 10 },
      });

      assert.ok(activeJob2Resolve);
      (activeJob2Resolve as () => void)();
      const r2 = await p2;
      assert.deepEqual(r2, { ok: true, svg: `${VALID_SVG}<!--gen2-${job2Id}-->`, width: 200, height: 100 });
    } finally {
      await renderer.close();
    }
  });

  test("recovers from unexpected worker exit, error, messageerror, and idle exit", async () => {
    const workers: FakeWorker[] = [];
    const renderer = new MermaidRenderer({
      idleTimeoutMs: 0,
      createWorker: () => {
        const index = workers.length;
        const w = new FakeWorker({
          onPost: (req, worker) => {
            queueMicrotask(() => {
              if (index === 0) {
                worker.emit("exit", 137);
              } else if (index === 1) {
                worker.emit("error", new Error("worker OOM"));
              } else if (index === 2) {
                worker.emit("messageerror", new Error("clone failed"));
              } else {
                worker.emit("message", {
                  id: req.id,
                  result: { ok: true, svg: VALID_SVG, width: 80, height: 40 },
                });
              }
            });
          },
        });
        workers.push(w);
        return w;
      },
    });

    try {
      const [r1, r2, r3, r4] = await Promise.all([
        renderer.render({ source: "graph TD\nA-->1", theme: "light" }),
        renderer.render({ source: "graph TD\nA-->2", theme: "light" }),
        renderer.render({ source: "graph TD\nA-->3", theme: "light" }),
        renderer.render({ source: "graph TD\nA-->4", theme: "light" }),
      ]);
      assert.deepEqual(r1, { ok: false, reason: "failed" });
      assert.deepEqual(r2, { ok: false, reason: "failed" });
      assert.deepEqual(r3, { ok: false, reason: "failed" });
      assert.deepEqual(r4, { ok: true, svg: VALID_SVG, width: 80, height: 40 });
      assert.equal(workers.length, 4);
      assert.equal(workers[1]!.terminated, 1);
      assert.equal(workers[2]!.terminated, 1);

      // Unexpected exit while idle -> next render transparently respawns.
      workers[3]!.emit("exit", 1);
      const r5 = await renderer.render({ source: "graph TD\nA-->5", theme: "dark" });
      assert.deepEqual(r5, { ok: true, svg: VALID_SVG, width: 80, height: 40 });
      assert.equal(workers.length, 5);
    } finally {
      await renderer.close();
    }
  });

  test("handles synchronous spawn and postMessage failures cleanly", async () => {
    let attempts = 0;
    const renderer = new MermaidRenderer({
      idleTimeoutMs: 0,
      createWorker: () => {
        attempts += 1;
        if (attempts === 1) throw new Error("spawn failed");
        if (attempts === 2) {
          return new FakeWorker({
            onPost: () => {
              throw new Error("postMessage failed");
            },
          });
        }
        return new FakeWorker({
          onPost: (req, worker) => {
            queueMicrotask(() => {
              worker.emit("message", { id: req.id, result: { ok: true, svg: VALID_SVG, width: 64, height: 32 } });
            });
          },
        });
      },
    });

    try {
      assert.deepEqual(await renderer.render({ source: "graph TD\nA-->1", theme: "light" }), {
        ok: false,
        reason: "failed",
      });
      assert.deepEqual(await renderer.render({ source: "graph TD\nA-->2", theme: "light" }), {
        ok: false,
        reason: "failed",
      });
      assert.deepEqual(await renderer.render({ source: "graph TD\nA-->3", theme: "light" }), {
        ok: true,
        svg: VALID_SVG,
        width: 64,
        height: 32,
      });
    } finally {
      await renderer.close();
    }
  });

  test("normalizes worker output strictly and enforces SVG byte limit", async () => {
    const replies: unknown[] = [
      { ok: true, svg: VALID_SVG, width: 100, height: 50, extraField: "reject-me" },
      { ok: true, svg: "<div>not svg</div>", width: 100, height: 50 },
      { ok: true, svg: VALID_SVG, width: 0, height: 50 },
      { ok: true, svg: VALID_SVG, width: Number.NaN, height: 50 },
      { ok: true, svg: `${VALID_SVG}\uD800`, width: 100, height: 50 },
      { ok: true, svg: `<svg>${"中".repeat(Math.ceil(MERMAID_MAX_SVG_BYTES / 3))}</svg>`, width: 100, height: 50 },
      { ok: false, reason: "invalid" },
      { ok: false, reason: "unknown_reason" },
      null,
    ];
    const renderer = new MermaidRenderer({
      idleTimeoutMs: 0,
      createWorker: () =>
        new FakeWorker({
          onPost: (req, worker) => {
            const next = replies.shift();
            queueMicrotask(() => worker.emit("message", { id: req.id, result: next }));
          },
        }),
    });

    try {
      const results: RpcResult<"mermaid.render">[] = [];
      for (let i = 0; i < 9; i++) {
        results.push(await renderer.render({ source: `graph TD\nA-->${i}`, theme: "light" }));
      }
      assert.deepEqual(results, [
        { ok: false, reason: "failed" },
        { ok: false, reason: "failed" },
        { ok: false, reason: "failed" },
        { ok: false, reason: "failed" },
        { ok: false, reason: "failed" },
        { ok: false, reason: "limit" },
        { ok: false, reason: "invalid" },
        { ok: false, reason: "failed" },
        { ok: false, reason: "failed" },
      ]);
    } finally {
      await renderer.close();
    }
  });

  test("reclaims idle worker after idleTimeoutMs and lazily respawns on next render", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const workers: FakeWorker[] = [];
    const renderer = new MermaidRenderer({
      idleTimeoutMs: 40,
      createWorker: () => {
        const w = new FakeWorker({
          onPost: (req, worker) => {
            queueMicrotask(() => {
              worker.emit("message", { id: req.id, result: { ok: true, svg: VALID_SVG, width: 100, height: 50 } });
            });
          },
        });
        workers.push(w);
        return w;
      },
    });

    try {
      const r1 = await renderer.render({ source: "graph TD\nA-->B", theme: "light" });
      assert.equal(r1.ok, true);
      assert.equal(workers.length, 1);
      assert.equal(workers[0]!.refCount, 1);
      assert.equal(workers[0]!.unrefCount, 1);

      t.mock.timers.tick(39);
      assert.equal(workers[0]!.terminated, 0);
      t.mock.timers.tick(1);
      assert.equal(workers[0]!.terminated, 1);

      const r2 = await renderer.render({ source: "graph TD\nB-->C", theme: "dark" });
      assert.equal(r2.ok, true);
      assert.equal(workers.length, 2);
    } finally {
      await renderer.close();
    }
  });

  test("close() settles active and queued renders, awaits termination, and never throws", async () => {
    let releaseTerminate: (() => void) | null = null;
    const workers: FakeWorker[] = [];
    const renderer = new MermaidRenderer({
      idleTimeoutMs: 0,
      createWorker: () => {
        const w = new FakeWorker({
          onTerminate: () =>
            new Promise<number>((_, reject) => {
              releaseTerminate = () => reject(new Error("terminate failure"));
            }),
        });
        workers.push(w);
        return w;
      },
    });

    const p1 = renderer.render({ source: "graph TD\nA-->1", theme: "light" });
    const p2 = renderer.render({ source: "graph TD\nA-->2", theme: "dark" });
    assert.equal(workers.length, 1);

    let closeSettled = false;
    const closePromise = renderer.close().then(() => {
      closeSettled = true;
    });
    const closePromise2 = renderer.close();

    assert.deepEqual(await p1, { ok: false, reason: "failed" });
    assert.deepEqual(await p2, { ok: false, reason: "failed" });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(closeSettled, false, "close waits for worker termination");

    assert.ok(releaseTerminate);
    (releaseTerminate as () => void)();
    await closePromise;
    await closePromise2;
    assert.equal(closeSettled, true);
    assert.equal(workers[0]!.terminated, 1);
  });
});

async function verifyWorkerEntry(entryUrl: URL): Promise<void> {
  const worker = new Worker(entryUrl, {
    argv: [],
    execArgv: [],
    workerData: createMermaidWorkerData(),
    stdout: true,
  });
  let stdout = "";
  worker.stdout?.on("data", (chunk: Buffer | string) => {
    stdout += chunk.toString();
  });
  try {
    const response = await new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`worker timed out for ${entryUrl.pathname}`)), 5_000);
      worker.once("message", (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      worker.once("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
      worker.once("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`worker exited early with code ${code}`));
      });
      // Malformed params verify the worker loop booted without touching stdin/fd3/SQLite/Fastify or starting the Host.
      worker.postMessage({ id: 7, params: null }, []);
    });
    assert.deepEqual(response, { id: 7, result: { ok: false, reason: "invalid" } });
    assert.equal(stdout, "", "worker must never write to Host stdout");
  } finally {
    await worker.terminate();
  }
}

describe("dual-entry worker self-bootstrap (real worker_threads)", () => {
  test("src/mermaid/worker.ts boots cleanly as a direct worker entry", async () => {
    await verifyWorkerEntry(new URL("./worker.ts", import.meta.url));
  });

  test("src/main.ts detects worker role before reading stdin or loading Host core", async () => {
    await verifyWorkerEntry(new URL("../main.ts", import.meta.url));
  });

  test("src/daemon.ts detects worker role before reading fd 3 or parsing CLI args", async () => {
    await verifyWorkerEntry(new URL("../daemon.ts", import.meta.url));
  });

  test("renders end-to-end through the real MermaidRenderer", async () => {
    const renderer = new MermaidRenderer({ idleTimeoutMs: 5_000 });
    try {
      const result = await renderer.render({ source: "flowchart TD\nA[Start] --> B[End]", theme: "light" });
      assert.equal(result.ok, true);
      if (result.ok) {
        assert.ok(result.svg.startsWith("<svg"));
        assert.ok(result.width > 0 && result.height > 0);
      }
    } finally {
      await renderer.close();
    }
  });
});
