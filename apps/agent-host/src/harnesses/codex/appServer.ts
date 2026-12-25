// JSON-RPC client for `codex app-server` over stdio. Wire format for codex-cli 0.172.0:
// one JSON object per line, no `"jsonrpc": "2.0"` field; handshake is `initialize`, then the `initialized`
// notification. The server sends notifications (no id) and requests (with id) the client must answer.
import { createInterface } from "node:readline";
import type { Log } from "../../log.ts";
import { type GroupRef, type ManagedProcess, mergeGroups, type ProcessSupervisor } from "../../processes/supervisor.ts";
import { RequestDeliveryError } from "../contract.ts";
import type { Notification, ServerRequest } from "./protocol.ts";

/** Sentinel returned by a `ServerRequestHandler` when it already wrote the JSON-RPC reply via `reply()`. */
export const CODEX_SERVER_REQUEST_HANDLED = Symbol("codex.serverRequestHandled");

export class RpcError extends Error {
  readonly method: string;
  readonly code: number;

  constructor(method: string, code: number, message: string) {
    super(`${method} failed (${code}): ${message}`);
    this.name = "RpcError";
    this.method = method;
    this.code = code;
  }
}

/** Returns the `result` for a server request; throwing answers with a JSON-RPC error. */
export type ServerRequestHandler = (request: ServerRequest) => Promise<unknown>;

export interface AppServerOptions {
  executable: string;
  argsPrefix?: readonly string[];
  env: NodeJS.ProcessEnv;
  processes: ProcessSupervisor;
  log: Log;
  clientVersion: string;
  /** Invoked whenever the number of in-flight RPCs (outbound requests + inbound server requests) changes. */
  onRpcChange?: (inFlightCount: number) => void;
}

interface Pending {
  method: string;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

const DEFAULT_TIMEOUT_MS = 60_000;

export class CodexAppServer {
  readonly #process: ManagedProcess;
  readonly #processes: ProcessSupervisor;
  readonly #log: Log;
  readonly #onRpcChange: ((inFlightCount: number) => void) | undefined;
  readonly #pending = new Map<number, Pending>();
  readonly #listeners = new Set<(n: Notification) => void>();
  readonly #exitListeners = new Set<(reason: string) => void>();
  readonly #stderr: string[] = [];
  #nextId = 1;
  #inFlightServerRequests = 0;
  #requestHandler: ServerRequestHandler | null = null;
  #exited = false;

  private constructor(process: ManagedProcess, options: AppServerOptions) {
    this.#process = process;
    this.#processes = options.processes;
    this.#log = options.log;
    this.#onRpcChange = options.onRpcChange;
    const { child } = process;
    createInterface({ input: child.stdout! }).on("line", (line) => this.#onLine(line));
    createInterface({ input: child.stderr! }).on("line", (line) => {
      this.#stderr.push(line);
      if (this.#stderr.length > 50) this.#stderr.shift();
    });
    void process.exited.then(({ code, signal }) => {
      this.#exited = true;
      const reason = `codex app-server exited (${signal ?? `code ${code}`})${this.#stderrTail()}`;
      const hadPending = this.#pending.size > 0;
      for (const p of this.#pending.values()) {
        clearTimeout(p.timer);
        p.reject(new Error(`${reason} before answering ${p.method}`));
      }
      this.#pending.clear();
      if (hadPending) this.#notifyRpcChange();
      for (const listener of this.#exitListeners) listener(reason);
    });
  }

  static async start(options: AppServerOptions): Promise<CodexAppServer> {
    const process = options.processes.spawn({
      command: options.executable,
      args: [...(options.argsPrefix ?? []), "app-server"],
      label: "codex app-server",
      env: options.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const server = new CodexAppServer(process, options);
    try {
      await server.request("initialize", {
        clientInfo: { name: "suco", title: "Suco", version: options.clientVersion },
        capabilities: { experimentalApi: true, requestAttestation: false },
      });
      server.notify("initialized");
    } catch (error) {
      await server.close();
      throw error;
    }
    return server;
  }

  get processes(): ProcessSupervisor {
    return this.#processes;
  }

  get pid(): number {
    return this.#process.pid;
  }

  get alive(): boolean {
    return !this.#exited;
  }

  /** Number of unresolved outbound JSON-RPC requests plus active inbound server requests. */
  get inFlightCount(): number {
    return this.#pending.size + this.#inFlightServerRequests;
  }

  #notifyRpcChange(): void {
    this.#onRpcChange?.(this.inFlightCount);
  }

  request<T = unknown>(
    method: string,
    params: unknown,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    onRequestId?: (id: number) => void,
  ): Promise<T> {
    if (this.#exited) return Promise.reject(new Error(`codex app-server is not running (${method})`));
    const id = this.#nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        this.#notifyRpcChange();
        reject(new Error(`${method} timed out after ${timeoutMs} ms`));
      }, timeoutMs);
      this.#pending.set(id, { method, resolve: resolve as (v: unknown) => void, reject, timer });
      this.#notifyRpcChange();
      this.#send({ id, method, params });
      onRequestId?.(id);
    });
  }

  notify(method: string, params?: unknown): void {
    this.#send(params === undefined ? { method } : { method, params });
  }

  /**
   * Writes the JSON-RPC result for a server request and awaits flush/error reporting from stdin.
   * Rejects with `RequestDeliveryError("failed")` if stdin is definitely closed, or `"uncertain"` on write error.
   */
  reply(id: string | number, result: unknown): Promise<void> {
    const stdin = this.#process.child.stdin;
    if (this.#exited || !stdin || stdin.writableEnded || stdin.destroyed) {
      return Promise.reject(new RequestDeliveryError("failed", "codex app-server stdin is not writable"));
    }
    const line = `${JSON.stringify({ id, result })}\n`;
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const done = (error?: Error | null) => {
        if (settled) return;
        settled = true;
        if (error) {
          reject(
            new RequestDeliveryError("uncertain", `codex app-server write failed: ${error.message}`, { cause: error }),
          );
        } else {
          resolve();
        }
      };
      try {
        stdin.write(line, done);
      } catch (error) {
        settled = true;
        reject(
          new RequestDeliveryError(
            "failed",
            `codex app-server write failed: ${error instanceof Error ? error.message : String(error)}`,
            { cause: error },
          ),
        );
      }
    });
  }

  onNotification(listener: (n: Notification) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  onExit(listener: (reason: string) => void): () => void {
    this.#exitListeners.add(listener);
    return () => this.#exitListeners.delete(listener);
  }

  setServerRequestHandler(handler: ServerRequestHandler | null): void {
    this.#requestHandler = handler;
  }

  /** What a failed `kill` could not end, kept for another attempt. */
  #groups: GroupRef[] = [];
  #killing: Promise<boolean> | null = null;

  async close(): Promise<void> {
    if (this.#exited) return;
    this.#process.child.stdin?.end();
    await this.#processes.stop(this.#process, 3000);
  }

  /**
   * Ends the app-server with everything under it, at once: the commands it ran sit in process groups of their
   * own, which ending its group alone does not reach. Resolves with whether all of it is gone.
   */
  kill(): Promise<boolean> {
    // Calls that overlap share one attempt: each would otherwise take and shrink the same groups.
    this.#killing ??= this.#kill().finally(() => {
      this.#killing = null;
    });
    return this.#killing;
  }

  async #kill(): Promise<boolean> {
    // The tree first, kept before stdin ends: once the app-server exits, the commands it leaves are no longer
    // found under it, so a failure from here on must not lose them.
    this.#groups = mergeGroups(this.#groups, await this.#processes.treeGroups(this.#process));
    this.#process.child.stdin?.end();
    // Only what is still running is kept for another attempt.
    this.#groups = await this.#processes.stopGroups(this.#groups, 1000);
    return this.#groups.length === 0;
  }

  #send(frame: object): void {
    if (this.#exited) return;
    this.#process.child.stdin?.write(`${JSON.stringify(frame)}\n`);
  }

  #onLine(line: string): void {
    if (line.trim() === "") return;
    let frame: {
      id?: string | number;
      method?: string;
      params?: unknown;
      result?: unknown;
      error?: { code?: number; message?: string };
    };
    try {
      frame = JSON.parse(line);
    } catch {
      this.#log(`codex app-server: non-JSON stdout line: ${line.slice(0, 200)}`);
      return;
    }
    if (frame.id !== undefined && frame.method === undefined) {
      const pending = this.#pending.get(frame.id as number);
      if (!pending) return;
      this.#pending.delete(frame.id as number);
      clearTimeout(pending.timer);
      this.#notifyRpcChange();
      if (frame.error)
        pending.reject(new RpcError(pending.method, frame.error.code ?? 0, frame.error.message ?? "error"));
      else pending.resolve(frame.result);
      return;
    }
    const params = (frame.params && typeof frame.params === "object" ? frame.params : {}) as Record<string, unknown>;
    if (frame.id !== undefined && frame.method !== undefined) {
      void this.#answer({ id: frame.id, method: frame.method, params });
      return;
    }
    if (frame.method === undefined) return;
    for (const listener of this.#listeners) {
      try {
        listener({ method: frame.method, params });
      } catch (error) {
        this.#log(`codex notification listener failed on ${frame.method}`, error);
      }
    }
  }

  async #answer(request: ServerRequest): Promise<void> {
    if (!this.#requestHandler) {
      this.#send({ id: request.id, error: { code: -32601, message: "no handler" } });
      return;
    }
    this.#inFlightServerRequests++;
    this.#notifyRpcChange();
    try {
      const result = await this.#requestHandler(request);
      if (result === CODEX_SERVER_REQUEST_HANDLED) return;
      this.#send({ id: request.id, result });
    } catch (error) {
      this.#send({
        id: request.id,
        error: { code: -32000, message: error instanceof Error ? error.message : String(error) },
      });
    } finally {
      this.#inFlightServerRequests--;
      this.#notifyRpcChange();
    }
  }

  #stderrTail(): string {
    const tail = this.#stderr.slice(-5).join("\n");
    return tail ? `: ${tail}` : "";
  }
}
