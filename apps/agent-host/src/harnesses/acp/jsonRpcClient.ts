// ACP v1 uses newline-delimited JSON-RPC on stdio. Each adapter owns its handshake and process policy.
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import type { Log } from "../../log.ts";
import { RequestDeliveryError } from "../contract.ts";

export type JsonRpcId = string | number;

export interface JsonRpcErrorObject {
  code: number;
  message: string;
  data?: unknown;
}

export interface AcpNotification {
  method: string;
  params: Record<string, unknown>;
}

export interface AcpServerRequest {
  id: JsonRpcId;
  method: string;
  params: Record<string, unknown>;
}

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
  /** Preserve anything needed for cleanup before a graceful shutdown can disconnect the peer. */
  prepareClose?(): Promise<void>;
  close(): Promise<void>;
  kill(): Promise<boolean>;
}

interface PendingRequest {
  method: string;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  onSyncSettled?: (ok: boolean) => void;
  timer: NodeJS.Timeout | null;
}

const DEFAULT_TIMEOUT_MS = 60_000;

export class AcpJsonRpcClient {
  readonly #transport: AcpTransport;
  readonly #log: Log;
  readonly #pending = new Map<JsonRpcId, PendingRequest>();
  readonly #listeners = new Set<(notification: AcpNotification) => void>();
  readonly #exitListeners = new Set<(reason: string) => void>();
  readonly #stderr: string[] = [];
  #nextId = 1;
  #requestHandler: AcpRequestHandler | null = null;
  #exited = false;
  #exitNotified = false;
  #brokenReason: string | null = null;
  #closing: Promise<void> | null = null;

  readonly #label: string;
  readonly #revive?: (key: string, value: unknown) => unknown;

  constructor(transport: AcpTransport, log: Log, label: string, redactIncoming?: (text: string) => string) {
    this.#label = label;
    this.#transport = transport;
    this.#log = log;
    // A private credential can be echoed in tool notifications as well as errors. Redact decoded
    // strings before any provider code can truncate, diff, log or persist them.
    if (redactIncoming) {
      this.#revive = (_key, value) => (typeof value === "string" ? redactIncoming(value) : value);
    }
    const stdoutRl = createInterface({ input: transport.stdout });
    stdoutRl.on("line", (line) => this.#onLine(line));
    stdoutRl.on("error", (error) => {
      const reason = `${this.#label} stdout error: ${error instanceof Error ? error.message : String(error)}${this.#stderrTail()}`;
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
      const reason = `${this.#label} stdin error: ${error instanceof Error ? error.message : String(error)}${this.#stderrTail()}`;
      this.#markBroken(reason, true);
    });
    transport.stdin.on("close", () => {
      if (!this.#exited) {
        this.#markBroken(`${this.#label} stdin closed unexpectedly${this.#stderrTail()}`, true);
      }
    });
    void transport.exited.then(({ code, signal }) => {
      const reason = `${this.#label} exited (${signal ?? `code ${code}`})${this.#stderrTail()}`;
      this.#markBroken(reason, false);
    });
  }

  get alive(): boolean {
    return !this.#exited;
  }

  get writable(): boolean {
    return !this.#exited && !this.#transport.stdin.writableEnded && !this.#transport.stdin.destroyed;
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
      return Promise.reject(new Error(this.#brokenReason ?? `${this.#label} is not running (${method})`));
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
          this.#markBroken(`${this.#label} write failed on ${method}: ${err.message}`, true);
        }
        reject(err);
      }
    });
  }

  notify(method: string, params?: unknown): void {
    try {
      this.#send(params === undefined ? { jsonrpc: "2.0", method } : { jsonrpc: "2.0", method, params });
    } catch (error) {
      this.#log(`${this.#label} notify ${method} failed`, error);
    }
  }

  /**
   * Writes the JSON-RPC 2.0 result for a server request and awaits flush/error reporting from stdin.
   * Rejects with `RequestDeliveryError("failed")` if stdin is definitely closed, or `"uncertain"` on write error.
   */
  reply(id: JsonRpcId, result: unknown): Promise<void> {
    if (!this.writable) {
      return Promise.reject(
        new RequestDeliveryError("failed", this.#brokenReason ?? `${this.#label} stdin is not writable`),
      );
    }
    const line = `${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`;
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const done = (error?: Error | null) => {
        if (settled) return;
        settled = true;
        if (error) {
          reject(
            new RequestDeliveryError("uncertain", `${this.#label} write failed: ${error.message}`, { cause: error }),
          );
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
            `${this.#label} write failed: ${error instanceof Error ? error.message : String(error)}`,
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

  setServerRequestHandler(handler: AcpRequestHandler | null): void {
    this.#requestHandler = handler;
  }

  onExit(listener: (reason: string) => void): () => void {
    this.#exitListeners.add(listener);
    return () => this.#exitListeners.delete(listener);
  }

  async prepareClose(): Promise<void> {
    await this.#transport.prepareClose?.();
  }

  close(): Promise<void> {
    // The peer's exit says nothing about detached tool groups. Only a successful transport
    // close acknowledges cleanup. Concurrent callers share one attempt and failures stay retryable.
    this.#closing ??= this.#transport.close().catch((error: unknown) => {
      this.#closing = null;
      throw error;
    });
    return this.#closing;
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
      void this.close().catch(() => {});
    }
  }

  #send(frame: object): void {
    if (!this.writable) {
      throw new Error(this.#brokenReason ?? `${this.#label} stdin is not writable`);
    }
    this.#transport.stdin.write(`${JSON.stringify(frame)}\n`);
  }

  #onLine(line: string): void {
    if (line.trim() === "") return;
    let frame: {
      jsonrpc?: unknown;
      id?: JsonRpcId;
      method?: string;
      params?: unknown;
      result?: unknown;
      error?: JsonRpcErrorObject;
    };
    try {
      frame = JSON.parse(line, this.#revive);
    } catch {
      this.#log(`${this.#label}: ignored non-JSON stdout line`);
      return;
    }
    if (
      !frame ||
      typeof frame !== "object" ||
      Array.isArray(frame) ||
      (frame.id !== undefined && typeof frame.id !== "string" && typeof frame.id !== "number") ||
      (frame.method !== undefined && (typeof frame.method !== "string" || frame.method.length === 0))
    )
      return;
    if (frame.id !== undefined && frame.method === undefined) {
      const pending = this.#pending.get(frame.id);
      if (!pending) return;
      this.#pending.delete(frame.id);
      if (pending.timer) clearTimeout(pending.timer);
      if (
        frame.jsonrpc !== "2.0" ||
        Object.hasOwn(frame, "result") === Object.hasOwn(frame, "error") ||
        (frame.error !== undefined &&
          (!frame.error || !Number.isInteger(frame.error.code) || typeof frame.error.message !== "string"))
      ) {
        pending.onSyncSettled?.(false);
        pending.reject(new Error(`${this.#label}: invalid JSON-RPC reply to ${pending.method}`));
      } else if (frame.error) {
        pending.onSyncSettled?.(false);
        const { code, message, data } = frame.error;
        // A private connection can carry MCP credentials. Never retain arbitrary error.data from it.
        pending.reject(new AcpRpcError(pending.method, code, message, this.#revive ? undefined : data));
      } else {
        pending.onSyncSettled?.(true);
        pending.resolve(frame.result);
      }
      return;
    }
    if (frame.jsonrpc !== "2.0" || frame.method === undefined || "error" in frame || "result" in frame) return;
    const params = (frame.params && typeof frame.params === "object" ? frame.params : {}) as Record<string, unknown>;
    if (frame.id !== undefined && frame.method !== undefined) {
      void this.#answer({ id: frame.id, method: frame.method, params }).catch((error: unknown) => {
        this.#log(`${this.#label} server request handler failed on ${frame.method}`, error);
      });
      return;
    }
    const notification: AcpNotification = { method: frame.method, params };
    for (const listener of this.#listeners) {
      try {
        listener(notification);
      } catch (error) {
        this.#log(`${this.#label} notification listener failed on ${frame.method}`, error);
      }
    }
  }

  async #answer(request: AcpServerRequest): Promise<void> {
    const sendReply = (frame: object) => {
      if (!this.writable) return;
      try {
        this.#send(frame);
      } catch (error) {
        this.#log(`${this.#label} failed to reply to server request ${request.method}`, error);
      }
    };
    const handler = this.#requestHandler;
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
