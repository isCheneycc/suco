import { Worker, type ResourceLimits } from "node:worker_threads";
import {
  RpcMethods,
  MERMAID_MAX_SOURCE_LENGTH,
  MERMAID_MAX_SVG_BYTES,
  type RpcParams,
  type RpcResult,
} from "@suco/protocol";
import {
  createMermaidWorkerData,
  isMermaidWorker,
  resolveMermaidWorkerUrl,
  type MermaidWorkerData,
} from "./bootstrap.ts";
import type { MermaidWorkerRequest, MermaidWorkerResponse } from "./worker.ts";

export const DEFAULT_MERMAID_RENDER_TIMEOUT_MS = 10_000;
export const DEFAULT_MERMAID_IDLE_TIMEOUT_MS = 60_000;
// Even a full backlog of timed-out jobs (9 × 10 s) fits inside the 120 s RPC deadline.
export const DEFAULT_MERMAID_MAX_QUEUE_SIZE = 8;
export const DEFAULT_MERMAID_RESOURCE_LIMITS: Readonly<ResourceLimits> = {
  maxOldGenerationSizeMb: 256,
  maxYoungGenerationSizeMb: 64,
};

type FailureReason = Extract<RpcResult<"mermaid.render">, { ok: false }>["reason"];

export interface MermaidWorkerLike {
  postMessage(value: MermaidWorkerRequest, transferList: []): void;
  terminate(): Promise<number>;
  on(event: "message", listener: (value: unknown) => void): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
  on(event: "messageerror", listener: (error: Error) => void): unknown;
  on(event: "exit", listener: (exitCode: number) => void): unknown;
  ref?: () => void;
  unref?: () => void;
}

export interface MermaidWorkerSpawnContext {
  readonly url: URL;
  readonly workerData: MermaidWorkerData;
  readonly resourceLimits: ResourceLimits;
}

export interface MermaidRendererOptions {
  /** Max time (ms) a single render may run before terminating the worker. Default: 10_000. */
  renderTimeoutMs?: number;
  /** Idle time (ms) before reclaiming an unused worker; 0 disables idle shutdown. Default: 60_000. */
  idleTimeoutMs?: number;
  /** Max requests queued behind the active render before returning `busy`. Default: 8. */
  maxQueueSize?: number;
  /** V8 heap limits applied to the worker thread. */
  resourceLimits?: ResourceLimits;
  /** Override worker entry URL (primarily for tests). */
  workerUrl?: URL;
  /** Override worker creation (primarily for tests). */
  createWorker?: (context: MermaidWorkerSpawnContext) => MermaidWorkerLike;
}

interface PendingRender {
  readonly id: number;
  readonly params: RpcParams<"mermaid.render">;
  readonly resolve: (result: RpcResult<"mermaid.render">) => void;
  detach?: () => void;
}

function defaultCreateWorker({ url, workerData, resourceLimits }: MermaidWorkerSpawnContext): MermaidWorkerLike {
  const worker = new Worker(url, {
    argv: [],
    execArgv: [],
    workerData,
    resourceLimits,
    // Keep Host stdout strictly reserved for the HostReady protocol line.
    stdout: true,
  });
  worker.stdout?.on("data", (chunk: Buffer | string) => {
    process.stderr.write(chunk);
  });
  return worker;
}

function normalizeWorkerResult(raw: unknown): RpcResult<"mermaid.render"> {
  const parsed = RpcMethods["mermaid.render"].result.safeParse(raw);
  if (parsed.success) return parsed.data;
  const svg = typeof raw === "object" && raw !== null && "svg" in raw ? raw.svg : undefined;
  const oversized = typeof svg === "string" && Buffer.byteLength(svg) > MERMAID_MAX_SVG_BYTES;
  return { ok: false, reason: oversized ? "limit" : "failed" };
}

function validateRenderParams(params: RpcParams<"mermaid.render">): FailureReason | null {
  if (params?.source?.length > MERMAID_MAX_SOURCE_LENGTH) return "limit";
  if (!RpcMethods["mermaid.render"].params.safeParse(params).success || !params.source.trim()) return "invalid";
  return null;
}

/**
 * Lazy, single-worker, bounded-queue Mermaid renderer.
 * Never starts a worker on construction and never loads the Mermaid engine on the main thread.
 */
export class MermaidRenderer {
  private readonly renderTimeoutMs: number;
  private readonly idleTimeoutMs: number;
  private readonly maxQueueSize: number;
  private readonly resourceLimits: ResourceLimits;
  private readonly workerUrl: URL;
  private readonly createWorker: (context: MermaidWorkerSpawnContext) => MermaidWorkerLike;
  private readonly hasCustomWorkerFactory: boolean;

  private worker: MermaidWorkerLike | null = null;
  private workerGeneration = 0;
  private nextRequestId = 0;
  private active: PendingRender | null = null;
  private readonly queue: PendingRender[] = [];
  private activeTimer: NodeJS.Timeout | null = null;
  private idleTimer: NodeJS.Timeout | null = null;
  private readonly terminating = new Set<Promise<unknown>>();
  private closed = false;
  private closing: Promise<void> | null = null;
  private pumping = false;

  constructor(options: MermaidRendererOptions = {}) {
    const renderTimeoutMs = options.renderTimeoutMs ?? DEFAULT_MERMAID_RENDER_TIMEOUT_MS;
    if (!Number.isFinite(renderTimeoutMs) || renderTimeoutMs <= 0) {
      throw new RangeError("renderTimeoutMs must be a positive finite number");
    }
    const idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_MERMAID_IDLE_TIMEOUT_MS;
    if (!Number.isFinite(idleTimeoutMs) || idleTimeoutMs < 0) {
      throw new RangeError("idleTimeoutMs must be a non-negative finite number");
    }
    const maxQueueSize = options.maxQueueSize ?? DEFAULT_MERMAID_MAX_QUEUE_SIZE;
    if (!Number.isInteger(maxQueueSize) || maxQueueSize < 0) {
      throw new RangeError("maxQueueSize must be a non-negative integer");
    }

    this.renderTimeoutMs = renderTimeoutMs;
    this.idleTimeoutMs = idleTimeoutMs;
    this.maxQueueSize = maxQueueSize;
    this.resourceLimits = { ...DEFAULT_MERMAID_RESOURCE_LIMITS, ...options.resourceLimits };
    this.workerUrl = options.workerUrl ?? resolveMermaidWorkerUrl();
    this.hasCustomWorkerFactory = options.createWorker !== undefined;
    this.createWorker = options.createWorker ?? defaultCreateWorker;
  }

  render(params: RpcParams<"mermaid.render">, signal?: AbortSignal): Promise<RpcResult<"mermaid.render">> {
    if (this.closed || signal?.aborted) return Promise.resolve({ ok: false, reason: "failed" });
    if (!this.hasCustomWorkerFactory && isMermaidWorker()) {
      return Promise.resolve({ ok: false, reason: "failed" });
    }
    const invalidReason = validateRenderParams(params);
    if (invalidReason !== null) return Promise.resolve({ ok: false, reason: invalidReason });
    if (this.active !== null && this.queue.length >= this.maxQueueSize) {
      return Promise.resolve({ ok: false, reason: "busy" });
    }

    return new Promise<RpcResult<"mermaid.render">>((resolve) => {
      const job: PendingRender = {
        id: ++this.nextRequestId,
        params: { source: params.source, theme: params.theme },
        resolve,
      };
      // A running render keeps its normal deadline. Only waiting jobs hold a connection listener.
      if (signal && this.active) {
        const cancel = () => {
          const index = this.queue.indexOf(job);
          if (index < 0) return;
          this.queue.splice(index, 1);
          resolve({ ok: false, reason: "failed" });
        };
        signal.addEventListener("abort", cancel, { once: true });
        job.detach = () => signal.removeEventListener("abort", cancel);
      }
      this.queue.push(job);
      this.pump();
    });
  }

  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.closed = true;
    this.clearActiveTimer();
    this.clearIdleTimer();

    const active = this.active;
    this.active = null;
    const queued = this.queue.splice(0);
    const worker = this.worker;
    this.worker = null;
    if (worker) this.terminateWorker(worker);

    active?.resolve({ ok: false, reason: "failed" });
    for (const job of queued) {
      job.detach?.();
      job.resolve({ ok: false, reason: "failed" });
    }

    this.closing = (async () => {
      while (this.terminating.size > 0) {
        await Promise.allSettled(this.terminating);
      }
    })();
    return this.closing;
  }

  private pump(): void {
    if (this.pumping) return;
    this.pumping = true;
    try {
      while (!this.closed && this.active === null && this.queue.length > 0) {
        const job = this.queue.shift()!;
        job.detach?.();
        delete job.detach;
        this.clearIdleTimer();

        let worker = this.worker;
        if (!worker) {
          try {
            worker = this.spawnWorker();
          } catch {
            job.resolve({ ok: false, reason: "failed" });
            continue;
          }
        }

        const generation = this.workerGeneration;
        this.active = job;
        worker.ref?.();
        this.activeTimer = setTimeout(() => {
          this.handleTimeout(worker, generation, job.id);
        }, this.renderTimeoutMs);

        try {
          worker.postMessage({ id: job.id, params: job.params }, []);
        } catch {
          if (this.active?.id === job.id) {
            this.clearActiveTimer();
            this.active = null;
            if (this.worker === worker && this.workerGeneration === generation) {
              this.retireWorker(worker);
            }
            job.resolve({ ok: false, reason: "failed" });
          }
        }
      }

      if (!this.closed && this.active === null && this.queue.length === 0 && this.worker !== null) {
        this.scheduleIdleShutdown();
      }
    } finally {
      this.pumping = false;
    }
  }

  private spawnWorker(): MermaidWorkerLike {
    const generation = ++this.workerGeneration;
    const worker = this.createWorker({
      url: this.workerUrl,
      workerData: createMermaidWorkerData(),
      resourceLimits: { ...this.resourceLimits },
    });
    // Keep generation-guarded error/exit handlers attached even after retirement so async errors
    // during `terminate()` never surface as uncaught 'error' events on the Host process.
    worker.on("message", (raw: unknown) => this.handleMessage(worker, generation, raw));
    worker.on("error", () => this.handleWorkerFailure(worker, generation, true));
    worker.on("messageerror", () => this.handleWorkerFailure(worker, generation, true));
    worker.on("exit", () => this.handleWorkerFailure(worker, generation, false));
    this.worker = worker;
    return worker;
  }

  private handleMessage(worker: MermaidWorkerLike, generation: number, raw: unknown): void {
    if (this.closed || this.worker !== worker || this.workerGeneration !== generation) return;
    if (!this.active || typeof raw !== "object" || raw === null) return;
    const message = raw as Partial<MermaidWorkerResponse>;
    if (message.id !== this.active.id) return;

    this.clearActiveTimer();
    const job = this.active;
    this.active = null;
    job.resolve(normalizeWorkerResult(message.result));
    this.pump();
  }

  private handleTimeout(worker: MermaidWorkerLike, generation: number, jobId: number): void {
    this.activeTimer = null;
    if (this.closed || this.worker !== worker || this.workerGeneration !== generation) return;
    if (!this.active || this.active.id !== jobId) return;

    const job = this.active;
    this.active = null;
    this.retireWorker(worker);
    job.resolve({ ok: false, reason: "timeout" });
    this.pump();
  }

  private handleWorkerFailure(worker: MermaidWorkerLike, generation: number, needsTerminate: boolean): void {
    if (this.worker !== worker || this.workerGeneration !== generation) return;
    this.clearActiveTimer();
    this.clearIdleTimer();
    this.worker = null;
    if (needsTerminate) this.terminateWorker(worker);

    if (this.active !== null) {
      const job = this.active;
      this.active = null;
      job.resolve({ ok: false, reason: "failed" });
    }
    if (!this.closed) this.pump();
  }

  private retireWorker(worker: MermaidWorkerLike): void {
    if (this.worker === worker) this.worker = null;
    this.clearIdleTimer();
    this.terminateWorker(worker);
  }

  private terminateWorker(worker: MermaidWorkerLike): void {
    let termination: Promise<number>;
    try {
      termination = Promise.resolve(worker.terminate());
    } catch {
      return;
    }
    const tracked = termination
      .catch(() => 0)
      .finally(() => {
        this.terminating.delete(tracked);
      });
    this.terminating.add(tracked);
  }

  private scheduleIdleShutdown(): void {
    this.clearIdleTimer();
    const worker = this.worker;
    if (!worker) return;
    worker.unref?.();
    if (this.idleTimeoutMs <= 0) return;

    const generation = this.workerGeneration;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.closed || this.active !== null || this.queue.length > 0) return;
      if (this.worker !== worker || this.workerGeneration !== generation) return;
      this.retireWorker(worker);
    }, this.idleTimeoutMs);
    this.idleTimer.unref();
  }

  private clearActiveTimer(): void {
    if (this.activeTimer !== null) {
      clearTimeout(this.activeTimer);
      this.activeTimer = null;
    }
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== null) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }
}
