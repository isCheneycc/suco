import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  MERMAID_MAX_SOURCE_LENGTH,
  MERMAID_MAX_SVG_BYTES,
  type RpcParams,
  type RpcResult,
} from "@suco/protocol/client";
import {
  MERMAID_FAILURE_CACHE_MAX_BYTES,
  classifyMermaidRpcError,
  createMermaidRenderStore,
  mermaidCacheKey,
  type MermaidUrlFactory,
} from "./mermaidCache.ts";

function createFakeUrlFactory() {
  let seq = 0;
  const created: string[] = [];
  const revoked: string[] = [];
  const active = new Set<string>();
  const factory: MermaidUrlFactory = {
    create() {
      const url = `blob:mermaid-${++seq}`;
      created.push(url);
      active.add(url);
      return url;
    },
    revoke(url) {
      revoked.push(url);
      active.delete(url);
    },
  };
  return { factory, created, revoked, active };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("mermaidCache", () => {
  test(
    "coalesces identical in-flight requests within an environment and separates themes and environments",
    { timeout: 5000 },
    async () => {
      const calls: RpcParams<"mermaid.render">[] = [];
      const pending: ReturnType<typeof deferred<RpcResult<"mermaid.render">>>[] = [];
      const urls = createFakeUrlFactory();
      const store = createMermaidRenderStore({
        urlFactory: urls.factory,
        render(params) {
          calls.push(params);
          const d = deferred<RpcResult<"mermaid.render">>();
          pending.push(d);
          return d.promise;
        },
      });

      const p1 = store.render("env-a", "flowchart LR\nA-->B", "light");
      const p2 = store.render("env-a", "flowchart LR\nA-->B", "light");
      const pDark = store.render("env-a", "flowchart LR\nA-->B", "dark");
      const pOtherEnv = store.render("env-b", "flowchart LR\nA-->B", "light");

      assert.equal(calls.length, 3);
      assert.equal(store.stats().inFlightCount, 3);

      // Environment is client-local. Two identical wire requests must be resolved independently.
      assert.equal(p1, p2);
      for (const [i, label] of ["light", "dark", "other"].entries()) {
        pending[i]!.resolve({ ok: true, svg: `<svg>${label}</svg>`, width: 320, height: 120 });
      }

      const [r1, r2, rDark, rOther] = await Promise.all([p1, p2, pDark, pOtherEnv]);
      assert.equal(r1.status, "ok");
      assert.equal(r2.status, "ok");
      assert.equal(rDark.status, "ok");
      assert.equal(rOther.status, "ok");
      assert.equal(r1.payload.svg, "<svg>light</svg>");
      assert.equal(rDark.payload.svg, "<svg>dark</svg>");
      assert.equal(rOther.payload.svg, "<svg>other</svg>");
      assert.equal(store.stats().inFlightCount, 0);
      assert.equal(store.stats().cachedEntries, 3);

      // Subsequent peek is a synchronous cache hit without invoking RPC.
      const hit = store.peek("env-a", "flowchart LR\nA-->B", "light");
      assert.equal(hit.status, "hit");
      assert.equal(calls.length, 3);
    },
  );

  test("ref-counts display Blob URLs across consumers, revokes only on last release, and keeps idempotency", async () => {
    const urls = createFakeUrlFactory();
    const store = createMermaidRenderStore({
      urlFactory: urls.factory,
      render: async () => ({ ok: true, svg: "<svg>diagram</svg>", width: 400, height: 200 }),
    });

    const res = await store.render("env-a", "sequenceDiagram\nA->>B: hi", "light");
    assert.equal(res.status, "ok");

    const lease1 = store.acquireLease("env-a", "sequenceDiagram\nA->>B: hi", "light", res.payload, res.epoch);
    const lease2 = store.acquireLease("env-a", "sequenceDiagram\nA->>B: hi", "light", res.payload, res.epoch);
    assert.ok(lease1 && lease2);
    assert.equal(lease1.url, lease2.url);
    assert.equal(urls.created.length, 1);
    assert.equal(urls.revoked.length, 0);

    // Releasing first consumer keeps URL live; double-release is a safe no-op.
    lease1.release();
    lease1.release();
    assert.equal(urls.revoked.length, 0);
    assert.equal(urls.active.size, 1);

    // Memory pressure critical trim evicts cached SVG strings without revoking mounted active leases.
    store.trim("critical");
    assert.equal(store.stats().cachedEntries, 0);
    assert.equal(urls.revoked.length, 0);
    assert.equal(urls.active.size, 1);

    // Last consumer release revokes immediately.
    lease2.release();
    lease2.release();
    assert.deepEqual(urls.revoked, [lease1.url]);
    assert.equal(urls.active.size, 0);
    assert.equal(store.stats().activeUrls, 0);
  });

  test("clear revokes active URLs immediately, rejects stale leases and discards late in-flight responses", async () => {
    const urls = createFakeUrlFactory();
    const pending = deferred<RpcResult<"mermaid.render">>();
    let invalidations = 0;
    const store = createMermaidRenderStore({
      urlFactory: urls.factory,
      render: () => pending.promise,
      onInvalidate: () => {
        invalidations += 1;
      },
    });

    const staleReq = store.render("env-a", "graph TD\nA-->B", "light");
    const epochBefore = store.epoch();
    const activeLease = store.acquireLease(
      "env-a",
      "graph TD\nX-->Y",
      "light",
      { svg: "<svg>x</svg>", width: 100, height: 50, bytes: 12 },
      epochBefore,
    );
    assert.ok(activeLease);
    assert.equal(urls.active.size, 1);

    // Environment switch or deviceCache clear invalidates everything.
    store.clear();
    assert.equal(invalidations, 1);
    assert.equal(urls.active.size, 0);
    assert.deepEqual(urls.revoked, [activeLease.url]);

    // Stale lease acquisition and late release are safe no-ops.
    assert.equal(
      store.acquireLease(
        "env-a",
        "graph TD\nX-->Y",
        "light",
        { svg: "<svg>x</svg>", width: 100, height: 50, bytes: 12 },
        epochBefore,
      ),
      null,
    );
    activeLease.release();
    assert.equal(urls.revoked.length, 1);

    // Late RPC response from before clear must be discarded without polluting cache.
    pending.resolve({ ok: true, svg: "<svg>late</svg>", width: 200, height: 100 });
    const outcome = await staleReq;
    assert.equal(outcome.status, "stale");
    assert.equal(store.stats().cachedEntries, 0);
    assert.equal(store.peek("env-a", "graph TD\nA-->B", "light").status, "miss");
  });

  test("rejects late response when caller validity fence turns false before resolution", async () => {
    const urls = createFakeUrlFactory();
    const pending = deferred<RpcResult<"mermaid.render">>();
    const store = createMermaidRenderStore({
      urlFactory: urls.factory,
      render: () => pending.promise,
    });

    let valid = true;
    const req = store.render("env-a", "graph LR\nA-->B", "dark", () => valid);
    valid = false;
    pending.resolve({ ok: true, svg: "<svg>stale</svg>", width: 120, height: 80 });

    const outcome = await req;
    assert.equal(outcome.status, "stale");
    assert.equal(store.stats().cachedEntries, 0);
  });

  test("caches deterministic failures without retry loops while keeping transient failures retryable", async () => {
    const urls = createFakeUrlFactory();
    const responses: Array<RpcResult<"mermaid.render"> | Error> = [
      { ok: false, reason: "invalid" },
      { ok: false, reason: "busy" },
      { ok: true, svg: "<svg>recovered</svg>", width: 240, height: 100 },
      Object.assign(new Error("socket dropped"), { code: "connection_lost" }),
      { ok: true, svg: "<svg>reconnected</svg>", width: 260, height: 110 },
    ];
    let callCount = 0;
    const store = createMermaidRenderStore({
      urlFactory: urls.factory,
      render: async () => {
        const next = responses[callCount++]!;
        if (next instanceof Error) throw next;
        return next;
      },
    });

    // 1. Deterministic syntax error is cached and not retried.
    const invalid1 = await store.render("env-a", "bad syntax", "light");
    assert.deepEqual(invalid1, {
      status: "failed",
      key: mermaidCacheKey("env-a", 1, "light", "bad syntax"),
      reason: "invalid",
      retryable: false,
    });
    const invalid2 = await store.render("env-a", "bad syntax", "light");
    assert.equal(invalid2.status, "failed");
    assert.equal(callCount, 1);

    // 2. Host `busy` is transient with autoRetry=true and not cached.
    const busy = await store.render("env-a", "graph TD\nA-->B", "light");
    assert.equal(busy.status, "transient");
    if (busy.status === "transient") {
      assert.equal(busy.reason, "busy");
      assert.equal(busy.autoRetry, true);
      assert.equal(busy.retryOnReconnect, true);
    }
    const recovered = await store.render("env-a", "graph TD\nA-->B", "light");
    assert.equal(recovered.status, "ok");
    assert.equal(callCount, 3);

    // 3. Transport `connection_lost` is transient with autoRetry=false and retryable after reconnect.
    const lost = await store.render("env-a", "graph TD\nC-->D", "dark");
    assert.equal(lost.status, "transient");
    if (lost.status === "transient") {
      assert.equal(lost.reason, "connection_lost");
      assert.equal(lost.autoRetry, false);
      assert.equal(lost.retryOnReconnect, true);
    }
    const reconnected = await store.render("env-a", "graph TD\nC-->D", "dark");
    assert.equal(reconnected.status, "ok");
    assert.equal(callCount, 5);
  });

  test("forbidden RPC error fires onForbidden before invalidating cache and revoking active URLs", async () => {
    const urls = createFakeUrlFactory();
    const order: string[] = [];
    let shouldForbid = false;
    const store = createMermaidRenderStore({
      urlFactory: urls.factory,
      render: async () => {
        if (shouldForbid) throw Object.assign(new Error("forbidden"), { code: "forbidden" });
        return { ok: true, svg: "<svg>ok</svg>", width: 200, height: 100 };
      },
      onForbidden: () => order.push("forbidden"),
      onInvalidate: () => order.push("invalidate"),
    });

    const first = await store.render("env-a", "graph LR\nA-->B", "light");
    assert.equal(first.status, "ok");
    const lease = store.acquireLease("env-a", "graph LR\nA-->B", "light", first.payload, first.epoch);
    assert.ok(lease);

    shouldForbid = true;
    const denied = await store.render("env-a", "graph LR\nC-->D", "light");
    assert.equal(denied.status, "forbidden");
    assert.deepEqual(order, ["forbidden", "invalidate"]);
    assert.equal(store.stats().cachedEntries, 0);
    assert.equal(urls.active.size, 0);
    assert.deepEqual(urls.revoked, [lease.url]);
  });

  test("enforces byte budget, oversized item bypass, UTF-8 accounting, and MemoryGovernor trim levels", async () => {
    const urls = createFakeUrlFactory();
    const store = createMermaidRenderStore({
      urlFactory: urls.factory,
      maxEntries: 4,
      maxBytes: 240,
      maxItemBytes: 60,
      render: async ({ source }) => ({ ok: true, svg: `<svg>${source}</svg>`, width: 100, height: 50 }),
    });

    // Multi-byte Chinese characters are accounted by UTF-8 bytes, not UTF-16 length.
    const r1 = await store.render("env-a", "中文图表一", "light"); // 11 + 15 = 26 bytes
    const r2 = await store.render("env-a", "中文图表二", "light");
    const r3 = await store.render("env-a", "中文图表三", "light");
    assert.equal(r1.status, "ok");
    assert.equal(r2.status, "ok");
    assert.equal(r3.status, "ok");
    assert.equal(store.stats().cachedEntries, 3);
    assert.equal(r1.payload.bytes, 26);
    const retained = store.stats().cachedBytes;
    assert.equal(retained, 78 + 2 * (r1.key.length + r2.key.length + r3.key.length));
    assert.equal(store.estimatedBytes(), retained);

    // Item exceeding maxItemBytes (60) succeeds for immediate display but bypasses cache without evicting warm items.
    const big = await store.render("env-a", "a".repeat(60), "light");
    assert.equal(big.status, "ok");
    assert.equal(store.stats().cachedEntries, 3);
    assert.equal(store.stats().cachedBytes, retained);

    // High memory pressure trims down to half entry/byte budget.
    store.trim("high");
    assert.ok(store.stats().cachedEntries <= 2);
    assert.ok(store.stats().cachedBytes <= 120);

    // Critical pressure clears cache completely.
    store.trim("critical");
    assert.equal(store.stats().cachedEntries, 0);
    assert.equal(store.estimatedBytes(), 0);
  });

  test("large failed sources hit a byte bound before the entry limit", async () => {
    const store = createMermaidRenderStore({
      urlFactory: createFakeUrlFactory().factory,
      render: async () => ({ ok: false, reason: "invalid" }),
    });
    const sources = Array.from({ length: 128 }, (_, i) => String(i).padEnd(MERMAID_MAX_SOURCE_LENGTH, "图"));
    for (const source of sources) {
      assert.equal((await store.render("env", source, "dark")).status, "failed");
    }
    assert.ok(store.stats().failureEntries < 128);
    assert.ok(store.estimatedBytes() >= store.stats().failureEntries * MERMAID_MAX_SOURCE_LENGTH * 2);
    assert.ok(store.estimatedBytes() <= MERMAID_FAILURE_CACHE_MAX_BYTES);
    assert.equal(store.peek("env", sources[0]!, "dark").status, "miss");
    assert.equal(store.peek("env", sources[127]!, "dark").status, "failed");
    store.trim("high");
    assert.ok(store.estimatedBytes() <= MERMAID_FAILURE_CACHE_MAX_BYTES / 2);
    store.trim("critical");
    assert.equal(store.estimatedBytes(), 0);
  });

  test("validates input bounds, payload bounds, decode failures, and RPC error classification", async () => {
    const urls = createFakeUrlFactory();
    let rpcCalls = 0;
    const store = createMermaidRenderStore({
      urlFactory: urls.factory,
      render: async ({ source }) => {
        rpcCalls += 1;
        if (source === "huge-svg") {
          return { ok: true, svg: `<svg>${"a".repeat(MERMAID_MAX_SVG_BYTES)}</svg>`, width: 100, height: 100 };
        }
        return { ok: true, svg: "<svg>ok</svg>", width: 150, height: 80 };
      },
    });

    // Invalid inputs short-circuit synchronously without RPC.
    for (const bad of ["", "   \n\t ", "a".repeat(MERMAID_MAX_SOURCE_LENGTH + 1), "graph TD\n\ud800"]) {
      const peek = store.peek("env-a", bad, "light");
      assert.equal(peek.status, "failed");
      const res = await store.render("env-a", bad, "light");
      assert.equal(res.status, "failed");
    }
    assert.equal(rpcCalls, 0);

    // Payload exceeding MERMAID_MAX_SVG_BYTES is rejected and recorded as deterministic limit failure.
    const huge = await store.render("env-a", "huge-svg", "light");
    assert.equal(huge.status, "failed");
    if (huge.status === "failed") assert.equal(huge.reason, "limit");

    // Native decode failure evicts SVG and prevents retry loops.
    const ok = await store.render("env-a", "graph LR\nA-->B", "light");
    assert.equal(ok.status, "ok");
    store.markDecodeFailed("env-a", "graph LR\nA-->B", "light", ok.epoch);
    assert.equal(store.peek("env-a", "graph LR\nA-->B", "light").status, "failed");
    assert.equal(store.stats().cachedEntries, 0);

    assert.deepEqual(classifyMermaidRpcError({ code: "forbidden" }), { kind: "forbidden" });
    assert.deepEqual(classifyMermaidRpcError({ code: "invalid_params" }), {
      kind: "deterministic",
      reason: "invalid_params",
    });
    assert.deepEqual(classifyMermaidRpcError({ code: "frame_too_large" }), {
      kind: "deterministic",
      reason: "frame_too_large",
    });
    assert.deepEqual(classifyMermaidRpcError({ code: "connection_lost" }), {
      kind: "transient",
      reason: "connection_lost",
    });
    assert.deepEqual(classifyMermaidRpcError(new Error("boom")), { kind: "transient", reason: "internal" });
  });
});
