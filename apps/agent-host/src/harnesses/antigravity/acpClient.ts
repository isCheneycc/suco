// Shared single-process JSON-RPC 2.0 NDJSON client for `agy acp`.
// One `agy acp` process serves multiple concurrent Suco sessions, routed by `sessionId`.
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import type { Log } from "../../log.ts";
import { processTempRoot } from "../../temp.ts";
import { type GroupRef, type ManagedProcess, mergeGroups, type ProcessSupervisor } from "../../processes/supervisor.ts";
import { RequestDeliveryError } from "../contract.ts";
import type { AcpNotification, AcpServerRequest, InitializeResult, JsonRpcId } from "./protocol.ts";

/** Sentinel returned by an `AcpRequestHandler` when it already wrote the JSON-RPC reply via `reply()`. */
export const ACP_SERVER_REQUEST_HANDLED = Symbol("acp.serverRequestHandled");

export class AcpRpcError extends Error {
  readonly method: string;
  readonly code: number;
  readonly rpcMessage: string;
  readonly data?: unknown;

  constructor(method: string, code: number, message: string, data?: unknown) {
    super(`${method} failed (${code}): ${message}`);
    this.name = "AcpRpcError";
    this.method = method;
    this.code = code;
    this.rpcMessage = message;
    this.data = data;
  }
}

export type AcpRequestHandler = (request: AcpServerRequest) => Promise<unknown>;

/** Injectable transport for pure Node mock ACP integration tests. */
export interface AcpTransport {
  readonly stdin: Writable;
  readonly stdout: Readable;
  readonly stderr?: Readable | null;
  readonly exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  close(): Promise<void>;
  kill(): Promise<boolean>;
}

export type AcpTransportFactory = (options: AcpClientOptions) => AcpTransport;

export interface AcpClientOptions {
  executable: string;
  env: NodeJS.ProcessEnv;
  processes: ProcessSupervisor;
  log: Log;
  clientVersion: string;
  logFile?: string;
  /** Optional custom transport factory (tests). */
  transportFactory?: AcpTransportFactory;
}

interface PendingRequest {
  method: string;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  onSyncSettled?: (ok: boolean) => void;
  timer: NodeJS.Timeout | null;
}

const DEFAULT_TIMEOUT_MS = 60_000;

/** Environment variables from nested agent/IDE hosts that can interfere with `agy acp`. */
const NESTED_ENV_VARS = [
  "CLAUDECODE",
  "CLAUDE_CODE_ENTRYPOINT",
  "T3_ACP_MCP_NODE",
  "T3_ACP_MCP_ENTRYPOINT",
  "T3_ACP_MCP_CALL",
  "ANTIGRAVITY_CLI_PARENT",
  "ELECTRON_RUN_AS_NODE",
] as const;

/** Builds child env with login PATH while stripping nested session variables and preserving user auth/proxy settings. */
export function cleanAntigravityEnv(path: string, baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv, PATH: path };
  for (const key of NESTED_ENV_VARS) delete env[key];
  return env;
}

function createProcessTransport(options: AcpClientOptions): AcpTransport {
  const logFile = options.logFile ?? join(processTempRoot(), "suco-agy-acp.log");
  const managed: ManagedProcess = options.processes.spawn({
    command: options.executable,
    // In single-process mode overlapping session/new calls can combine workspace customizations.
    args: ["acp", "--process-per-session", "--log-file", logFile, "--disable-telemetry"],
    label: "agy acp",
    env: options.env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  let groups: GroupRef[] = [];
  let killing: Promise<boolean> | null = null;
  const doKill = async (): Promise<boolean> => {
    groups = mergeGroups(groups, await options.processes.treeGroups(managed));
    managed.child.stdin?.end();
    groups = await options.processes.stopGroups(groups, 1000);
    return groups.length === 0;
  };
  return {
    stdin: managed.child.stdin!,
    stdout: managed.child.stdout!,
    stderr: managed.child.stderr,
    exited: managed.exited,
    async close() {
      managed.child.stdin?.end();
      await options.processes.stop(managed, 3000);
    },
    kill() {
      killing ??= doKill().finally(() => {
        killing = null;
      });
      return killing;
    },
  };
}

export class AntigravityAcpClient {
  readonly #transport: AcpTransport;
  readonly #log: Log;
  readonly #pending = new Map<JsonRpcId, PendingRequest>();
  readonly #listeners = new Set<(notification: AcpNotification) => void>();
  readonly #sessionListeners = new Map<string, Set<(notification: AcpNotification) => void>>();
  readonly #sessionRequestHandlers = new Map<string, AcpRequestHandler>();
  readonly #exitListeners = new Set<(reason: string) => void>();
  readonly #stderr: string[] = [];
  #nextId = 1;
  #requestHandler: AcpRequestHandler | null = null;
  #exited = false;
  #exitNotified = false;
  #brokenReason: string | null = null;
  #initResult: InitializeResult | null = null;

  private constructor(transport: AcpTransport, log: Log) {
    this.#transport = transport;
    this.#log = log;
    const stdoutRl = createInterface({ input: transport.stdout });
    stdoutRl.on("line", (line) => this.#onLine(line));
    stdoutRl.on("error", (error) => {
      const reason = `agy acp stdout error: ${error instanceof Error ? error.message : String(error)}${this.#stderrTail()}`;
      this.#markBroken(reason, true);
    });
    if (transport.stderr) {
      const stderrRl = createInterface({ input: transport.stderr });
      stderrRl.on("line", (line) => {
        this.#stderr.push(line);
        if (this.#stderr.length > 50) this.#stderr.shift();
      });
      stderrRl.on("error", () => {});
    }
    transport.stdin.on("error", (error) => {
      const reason = `agy acp stdin error: ${error instanceof Error ? error.message : String(error)}${this.#stderrTail()}`;
      this.#markBroken(reason, true);
    });
    transport.stdin.on("close", () => {
      if (!this.#exited) {
        this.#markBroken(`agy acp stdin closed unexpectedly${this.#stderrTail()}`, true);
      }
    });
    void transport.exited.then(({ code, signal }) => {
      const reason = `agy acp exited (${signal ?? `code ${code}`})${this.#stderrTail()}`;
      this.#markBroken(reason, false);
    });
  }

  static async start(options: AcpClientOptions): Promise<AntigravityAcpClient> {
    const transport = options.transportFactory ? options.transportFactory(options) : createProcessTransport(options);
    const client = new AntigravityAcpClient(transport, options.log);
    try {
      client.#initResult = await client.request<InitializeResult>("initialize", {
        protocolVersion: 1,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
          elicitation: { form: {} },
        },
        clientInfo: {
          name: "Suco",
          version: options.clientVersion,
        },
      });
    } catch (error) {
      await client.close();
      throw error;
    }
    return client;
  }

  get alive(): boolean {
    return !this.#exited;
  }

  get writable(): boolean {
    return !this.#exited && !this.#transport.stdin.writableEnded && !this.#transport.stdin.destroyed;
  }

  get initializeResult(): InitializeResult | null {
    return this.#initResult;
  }

  /**
   * Sends a JSON-RPC 2.0 request. Pass `timeoutMs = 0` for long-running turns (`session/prompt`) so the request
   * only settles on response, cancel, or process exit.
   */
  request<T = unknown>(
    method: string,
    params: unknown = {},
    timeoutMs = DEFAULT_TIMEOUT_MS,
    onSyncSettled?: (ok: boolean) => void,
  ): Promise<T> {
    if (!this.writable) {
      return Promise.reject(new Error(this.#brokenReason ?? `agy acp is not running (${method})`));
    }
    const id = this.#nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              this.#pending.delete(id);
              reject(new Error(`${method} timed out after ${timeoutMs} ms`));
            }, timeoutMs)
          : null;
      timer?.unref();
      this.#pending.set(id, {
        method,
        resolve: resolve as (v: unknown) => void,
        reject,
        ...(onSyncSettled ? { onSyncSettled } : {}),
        timer,
      });
      try {
        this.#send({ jsonrpc: "2.0", id, method, params });
      } catch (error) {
        if (timer) clearTimeout(timer);
        this.#pending.delete(id);
        const err = error instanceof Error ? error : new Error(String(error));
        if (!this.#exited) {
          this.#markBroken(`agy acp write failed on ${method}: ${err.message}`, true);
        }
        reject(err);
      }
    });
  }

  notify(method: string, params?: unknown): void {
    try {
      this.#send(params === undefined ? { jsonrpc: "2.0", method } : { jsonrpc: "2.0", method, params });
    } catch (error) {
      this.#log(`agy acp notify ${method} failed`, error);
    }
  }

  /**
   * Writes the JSON-RPC 2.0 result for a server request and awaits flush/error reporting from stdin.
   * Rejects with `RequestDeliveryError("failed")` if stdin is definitely closed, or `"uncertain"` on write error.
   */
  reply(id: JsonRpcId, result: unknown): Promise<void> {
    if (!this.writable) {
      return Promise.reject(new RequestDeliveryError("failed", this.#brokenReason ?? "agy acp stdin is not writable"));
    }
    const line = `${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`;
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const done = (error?: Error | null) => {
        if (settled) return;
        settled = true;
        if (error) {
          reject(new RequestDeliveryError("uncertain", `agy acp write failed: ${error.message}`, { cause: error }));
        } else {
          resolve();
        }
      };
      try {
        this.#transport.stdin.write(line, done);
      } catch (error) {
        settled = true;
        reject(
          new RequestDeliveryError(
            "failed",
            `agy acp write failed: ${error instanceof Error ? error.message : String(error)}`,
            { cause: error },
          ),
        );
      }
    });
  }

  onNotification(listener: (notification: AcpNotification) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  onSessionNotification(sessionId: string, listener: (notification: AcpNotification) => void): () => void {
    let set = this.#sessionListeners.get(sessionId);
    if (!set) {
      set = new Set();
      this.#sessionListeners.set(sessionId, set);
    }
    set.add(listener);
    return () => {
      set.delete(listener);
      if (set.size === 0) this.#sessionListeners.delete(sessionId);
    };
  }

  setServerRequestHandler(handler: AcpRequestHandler | null): void {
    this.#requestHandler = handler;
  }

  setSessionRequestHandler(sessionId: string, handler: AcpRequestHandler | null): () => void {
    if (handler) this.#sessionRequestHandlers.set(sessionId, handler);
    else this.#sessionRequestHandlers.delete(sessionId);
    return () => {
      if (this.#sessionRequestHandlers.get(sessionId) === handler) {
        this.#sessionRequestHandlers.delete(sessionId);
      }
    };
  }

  onExit(listener: (reason: string) => void): () => void {
    this.#exitListeners.add(listener);
    return () => this.#exitListeners.delete(listener);
  }

  async close(): Promise<void> {
    if (this.#exited) return;
    await this.#transport.close();
  }

  kill(): Promise<boolean> {
    return this.#transport.kill();
  }

  #markBroken(reason: string, closeTransport: boolean): void {
    this.#exited = true;
    this.#brokenReason ??= reason;
    for (const pending of this.#pending.values()) {
      if (pending.timer) clearTimeout(pending.timer);
      pending.reject(new Error(`${this.#brokenReason} before answering ${pending.method}`));
    }
    this.#pending.clear();
    if (!this.#exitNotified) {
      this.#exitNotified = true;
      for (const listener of this.#exitListeners) listener(this.#brokenReason);
    }
    if (closeTransport) {
      void this.#transport.close().catch(() => {});
    }
  }

  #send(frame: object): void {
    if (!this.writable) {
      throw new Error(this.#brokenReason ?? "agy acp stdin is not writable");
    }
    this.#transport.stdin.write(`${JSON.stringify(frame)}\n`);
  }

  #onLine(line: string): void {
    if (line.trim() === "") return;
    let frame: {
      id?: JsonRpcId;
      method?: string;
      params?: unknown;
      result?: unknown;
      error?: { code?: number; message?: string; data?: unknown };
    };
    try {
      frame = JSON.parse(line);
    } catch {
      this.#log(`agy acp: non-JSON stdout line: ${line.slice(0, 200)}`);
      return;
    }
    if (frame.id !== undefined && frame.method === undefined) {
      const pending = this.#pending.get(frame.id);
      if (!pending) return;
      this.#pending.delete(frame.id);
      if (pending.timer) clearTimeout(pending.timer);
      if (frame.error) {
        pending.onSyncSettled?.(false);
        pending.reject(
          new AcpRpcError(pending.method, frame.error.code ?? 0, frame.error.message ?? "error", frame.error.data),
        );
      } else {
        pending.onSyncSettled?.(true);
        pending.resolve(frame.result);
      }
      return;
    }
    const params = (frame.params && typeof frame.params === "object" ? frame.params : {}) as Record<string, unknown>;
    if (frame.id !== undefined && frame.method !== undefined) {
      void this.#answer({ id: frame.id, method: frame.method, params }).catch((error: unknown) => {
        this.#log(`agy acp server request handler failed on ${frame.method}`, error);
      });
      return;
    }
    if (frame.method === undefined) return;
    const notification: AcpNotification = { method: frame.method, params };
    const sessionId = typeof params.sessionId === "string" ? params.sessionId : null;
    if (sessionId) {
      const listeners = this.#sessionListeners.get(sessionId);
      if (listeners) {
        for (const listener of listeners) {
          try {
            listener(notification);
          } catch (error) {
            this.#log(`agy session notification listener failed on ${frame.method}`, error);
          }
        }
      }
    }
    for (const listener of this.#listeners) {
      try {
        listener(notification);
      } catch (error) {
        this.#log(`agy notification listener failed on ${frame.method}`, error);
      }
    }
  }

  async #answer(request: AcpServerRequest): Promise<void> {
    const sendReply = (frame: object) => {
      if (!this.writable) return;
      try {
        this.#send(frame);
      } catch (error) {
        this.#log(`agy acp failed to reply to server request ${request.method}`, error);
      }
    };
    const sessionId = typeof request.params.sessionId === "string" ? request.params.sessionId : null;
    const handler = (sessionId ? this.#sessionRequestHandlers.get(sessionId) : undefined) ?? this.#requestHandler;
    if (!handler) {
      sendReply({ jsonrpc: "2.0", id: request.id, error: { code: -32601, message: "no handler" } });
      return;
    }
    try {
      const result = await handler(request);
      if (result === ACP_SERVER_REQUEST_HANDLED) return;
      sendReply({ jsonrpc: "2.0", id: request.id, result });
    } catch (error) {
      sendReply({
        jsonrpc: "2.0",
        id: request.id,
        error: { code: -32000, message: error instanceof Error ? error.message : String(error) },
      });
    }
  }

  #stderrTail(): string {
    const tail = this.#stderr.slice(-5).join("\n");
    return tail ? `: ${tail}` : "";
  }
}
