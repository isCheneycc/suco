// Test-only client for the Host: the auth handshake and the WebSocket protocol, as the NSH client will do it.
import { randomBytes } from "node:crypto";
import {
  BOOTSTRAP_TOKEN_PREFIX,
  BOOTSTRAP_WINDOW_MS,
  type ClientMessage,
  HostMessage,
  PROTOCOL_VERSION,
  SUPPORTED_PROTOCOLS,
  READINESS_PATH,
  SESSION_PATH,
  SessionResponse,
  TicketResponse,
  WS_PATH,
  WS_TICKET_PATH,
} from "@suco/protocol";
import { WebSocket } from "ws";
import { hmacHex } from "../api/auth.ts";

export const newSecret = () => randomBytes(32).toString("hex");
export const bootstrapToken = (secret: string, now = Date.now()) =>
  hmacHex(secret, `${BOOTSTRAP_TOKEN_PREFIX}${Math.floor(now / BOOTSTRAP_WINDOW_MS)}`);

export async function readinessProof(port: number, challenge: string): Promise<string> {
  const res = await fetch(`http://127.0.0.1:${port}${READINESS_PATH}?challenge=${challenge}`);
  return ((await res.json()) as { proof: string }).proof;
}

export async function openSession(port: number, secret: string, now = Date.now()): Promise<string> {
  const res = await fetch(`http://127.0.0.1:${port}${SESSION_PATH}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ bootstrapToken: bootstrapToken(secret, now) }),
  });
  if (!res.ok) throw new Error(`session: HTTP ${res.status}`);
  return SessionResponse.parse(await res.json()).sessionToken;
}

export async function wsTicket(port: number, session: string): Promise<string> {
  const res = await fetch(`http://127.0.0.1:${port}${WS_TICKET_PATH}`, {
    method: "POST",
    headers: { authorization: `Bearer ${session}` },
  });
  if (!res.ok) throw new Error(`ticket: HTTP ${res.status}`);
  return TicketResponse.parse(await res.json()).ticket;
}

/** A connected socket that queues every Host message for `next()`. */
export class TestSocket {
  readonly ws: WebSocket;
  readonly #queue: HostMessage[] = [];
  readonly #waiters: ((m: HostMessage) => void)[] = [];
  readonly closed: Promise<{ code: number; reason: string }>;
  #requestId = 0;

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.on("message", (data) => {
      const message = HostMessage.parse(JSON.parse(String(data)));
      const waiter = this.#waiters.shift();
      if (waiter) waiter(message);
      else this.#queue.push(message);
    });
    this.closed = new Promise((resolve) => ws.on("close", (code, reason) => resolve({ code, reason: String(reason) })));
  }

  static async connect(port: number, ticket: string, headers: Record<string, string> = {}): Promise<TestSocket> {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${WS_PATH}?ticket=${ticket}`, { headers });
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("unexpected-response", (_req, res) => reject(new Error(`upgrade refused: HTTP ${res.statusCode}`)));
      ws.once("error", reject);
    });
    return new TestSocket(ws);
  }

  /** Session + ticket + connect + hello. `now`: the Host's clock, when a test fakes it. */
  static async open(port: number, secret: string, now?: number): Promise<TestSocket> {
    return TestSocket.resume(port, await openSession(port, secret, now));
  }

  static async resume(port: number, sessionToken: string): Promise<TestSocket> {
    const socket = await TestSocket.connect(port, await wsTicket(port, sessionToken));
    socket.send({ type: "hello", ...SUPPORTED_PROTOCOLS });
    const welcome = await socket.next();
    if (welcome.type !== "welcome") throw new Error(`expected welcome, got ${welcome.type}`);
    if (welcome.protocolVersion !== PROTOCOL_VERSION) throw new Error("unexpected negotiated protocol");
    return socket;
  }

  async snapshot(cursor?: string) {
    this.send({ type: "subscribe", stream: "orchestration", cursor });
    const subscribed = await this.next();
    if (subscribed.type !== "subscribed") throw new Error("expected subscribed");
    const snapshot = await this.next();
    if (snapshot.type !== "snapshot" || snapshot.cursor !== subscribed.headCursor || !snapshot.final)
      throw new Error("expected single complete snapshot");
    return snapshot;
  }

  send(message: ClientMessage | Record<string, unknown>): void {
    this.ws.send(JSON.stringify(message));
  }

  next(timeoutMs = 2000): Promise<HostMessage> {
    const queued = this.#queue.shift();
    if (queued) return Promise.resolve(queued);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timed out waiting for a Host message")), timeoutMs);
      this.#waiters.push((m) => {
        clearTimeout(timer);
        resolve(m);
      });
    });
  }

  /** Sends a request and returns the matching response (other messages stay queued in order). */
  async request(method: string, params: unknown): Promise<HostMessage> {
    const id = `r${++this.#requestId}`;
    this.send({ type: "request", id, method, params });
    const skipped: HostMessage[] = [];
    for (;;) {
      const message = await this.next();
      if ((message.type === "response" || message.type === "responseError") && message.id === id) {
        this.#queue.unshift(...skipped);
        return message;
      }
      skipped.push(message);
    }
  }

  /** Messages already received and not yet consumed. */
  drain(): HostMessage[] {
    return this.#queue.splice(0);
  }

  close(): void {
    this.ws.close();
  }
}
