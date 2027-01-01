import {
  ATTACHMENT_MAX_BYTES,
  ClientMessage,
  CommandScopes,
  type CommandEnvelope,
  type DeviceSession,
  type SyncCursor,
  type Scope,
  type HostIdentity,
  CloseCode,
  type HostMessage,
  MAX_CLIENT_FRAME_BYTES,
  MAX_FRAME_BYTES,
  type OrchestrationEvent,
  negotiateProtocol,
  type RpcError,
  type RpcMethod,
  RpcMethods,
  type TurnDeliveries,
  WS_PATH,
} from "@suco/protocol";
import { randomUUID } from "node:crypto";
import type { IncomingMessage, Server } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer } from "ws";
import { StructuredHostError } from "../errors.ts";
import { RequestDeliveryError } from "../harnesses/contract.ts";
import { extractCauseNativeIds, redactNativeIds } from "../harnesses/redact.ts";
import type { ProviderRegistry } from "../harnesses/registry.ts";
import { LiveDeltaCoalescer } from "./liveCoalescer.ts";
import type { Log } from "../log.ts";
import type { Orchestrator } from "../orchestration/orchestrator.ts";
import { CommandRejected } from "../orchestration/types.ts";
import type { LiveMessage, SessionManager } from "../sessions/manager.ts";
import { ViewAuthorizer, Forbidden } from "./view.ts";
import type { LocalAuth } from "./auth.ts";
import { isTrustedRequest } from "./http.ts";
import type { PreviewServer } from "./previewServer.ts";
import { InvalidRequest, type RpcCallContext, type RpcHandlers } from "./rpc.ts";
import { enrichAssistantItemWithOpenUiSearch } from "../ui/openuiSearch.ts";

export interface WsGatewayOptions {
  identity: HostIdentity;
  server: Server;
  port: () => number;
  auth: LocalAuth;
  orchestrator: Orchestrator;
  providers: ProviderRegistry;
  sessions: SessionManager;
  previews?: Pick<PreviewServer, "revokeConnection">;
  handlers: RpcHandlers;
  log: Log;
  /** A subscriber further behind than this many events gets a snapshot instead of a replay. */
  replayLimit?: number;
}

interface Connection {
  id: string;
  readonly lifetime: AbortController;
  ws: WebSocket;
  localDesktop: boolean;
  view: ViewAuthorizer;
  /** Closes the connection when its session expires, even if the client stays silent. */
  expiryTimer: NodeJS.Timeout;
  protocolVersion: number | null;
  /** Last orchestration sequence sent to this connection while subscribed; `null` when not subscribed. */
  orchestrationCursor: { sequence: number; cursor: SyncCursor } | null;
  watchesProviders: boolean;
  watchesLive: boolean;
  gitWatches: Map<string, () => void>;
}

const REPLAY_PAGE = 1000;
/** Headroom under NSH's 8 MiB frame limit for the envelope around a payload. */
const FRAME_BUDGET = MAX_FRAME_BYTES - 64 * 1024;

class FrameTooLarge extends Error {}

// A closing socket can no longer receive results. Release its queued work now,
// without waiting for the peer's close handshake. Peer-initiated closes still use the close event.
function closeConnection(
  connection: Connection,
  code: (typeof CloseCode)[keyof typeof CloseCode],
  reason: string,
): void {
  connection.lifetime.abort();
  connection.ws.close(code, reason);
}

/**
 * WebSocket RPC and subscriptions. One connection per client carries every request and
 * stream. Replay and joining the live set happen in the same synchronous turn, and the Orchestrator notifies
 * synchronously after each commit, so no event can fall between them or be sent twice.
 */
export class WsGateway {
  readonly #options: WsGatewayOptions;
  readonly #wss: WebSocketServer;
  readonly #connections = new Map<string, Connection>();
  readonly #replayLimit: number;
  readonly #checkpointTimer: NodeJS.Timeout;
  readonly #unsubscribeAuth: () => void;
  readonly #unsubscribe: () => void;
  readonly #unsubscribeProviders: () => void;
  readonly #unsubscribeLive: () => void;
  readonly #liveDeltas: LiveDeltaCoalescer;

  readonly #onUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer) => this.#upgrade(req, socket, head);

  constructor(options: WsGatewayOptions) {
    this.#options = options;
    this.#replayLimit = options.replayLimit ?? 5000;
    this.#wss = new WebSocketServer({ noServer: true, maxPayload: MAX_CLIENT_FRAME_BYTES });
    options.server.on("upgrade", this.#onUpgrade);
    this.#unsubscribeAuth = options.auth.onInvalidated((id) => {
      for (const c of this.#connections.values()) if (c.view.session.sessionId === id) this.#expire(c, true);
    });
    // A fixed cadence even when idle prevents a restricted view from counting hidden commits.
    this.#checkpointTimer = setInterval(() => this.#checkpoint(), 1000);
    this.#checkpointTimer.unref();
    this.#liveDeltas = new LiveDeltaCoalescer((delta) => this.#sendLive({ type: "live.delta", delta }));
    this.#unsubscribe = options.orchestrator.onCommitted((events) => this.#broadcast(events));
    this.#unsubscribeProviders = options.providers.onChange(() => this.#broadcastProviders());
    this.#unsubscribeLive = options.sessions.onLive((message) => this.#broadcastLive(message));
  }

  isConnectionOpen(connectionId: string): boolean {
    const connection = this.#connections.get(connectionId);
    return connection !== undefined && connection.ws.readyState === WebSocket.OPEN;
  }

  close(): void {
    clearInterval(this.#checkpointTimer);
    this.#liveDeltas.clear();
    this.#unsubscribeAuth();
    this.#unsubscribe();
    this.#unsubscribeProviders();
    this.#unsubscribeLive();

    this.#options.server.off("upgrade", this.#onUpgrade);
    for (const c of this.#connections.values()) {
      closeConnection(c, CloseCode.shuttingDown, "host shutting down");
    }
    this.#wss.close();
  }

  #upgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    // A raw 'upgrade' listener runs outside Fastify's error handling: anything thrown here would take the whole
    // Host down, so every failure ends this one socket instead.
    try {
      this.#tryUpgrade(req, socket, head);
    } catch (error) {
      this.#options.log("ws upgrade failed", error);
      socket.destroy();
    }
  }

  #tryUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const session =
      url.pathname === WS_PATH ? this.#options.auth.consumeTicket(url.searchParams.get("ticket") ?? "") : undefined;
    const refusal =
      url.pathname !== WS_PATH
        ? "path"
        : !isTrustedRequest(req, this.#options.port())
          ? "untrusted Host or Origin"
          : !session
            ? "missing, used or expired ticket"
            : null;
    if (refusal || !session) {
      this.#options.log(`ws upgrade refused: ${refusal}`);
      socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    this.#wss.handleUpgrade(req, socket, head, (ws) =>
      this.#accept(ws, session, req.socket.remoteAddress === "127.0.0.1"),
    );
  }

  #accept(ws: WebSocket, session: DeviceSession, loopback: boolean): void {
    // setTimeout caps at ~24.8 days; sessions last 12 hours. The callback re-checks with the auth clock.
    const delay = Math.max(0, session.expiresAt - this.#options.auth.now());
    const expiryTimer = setTimeout(() => this.#sessionAlive(connection), delay);
    expiryTimer.unref();
    const connection: Connection = {
      id: randomUUID(),
      lifetime: new AbortController(),
      ws,
      view: new ViewAuthorizer(session, (threadId) =>
        this.#options.orchestrator.readModel.knownNativeThreadIds(threadId),
      ),
      localDesktop: loopback,
      expiryTimer,
      protocolVersion: null,
      orchestrationCursor: null,
      watchesProviders: false,
      watchesLive: false,
      gitWatches: new Map(),
    };
    this.#connections.set(connection.id, connection);
    ws.on("message", (data, isBinary) => {
      if (isBinary) return this.#sendError(connection, { code: "bad_message", message: "binary frames are not used" });
      this.#onMessage(connection, String(data));
    });
    ws.on("close", () => {
      connection.lifetime.abort();
      clearTimeout(connection.expiryTimer);
      this.#stopGit(connection);
      this.#connections.delete(connection.id);
      this.#options.providers.disconnectSetup(connection.id);
      this.#options.sessions.onClientDisconnected(connection.id);
      this.#options.previews?.revokeConnection(connection.id);
    });
    ws.on("error", (error) => this.#options.log("ws error", error));
  }

  #onMessage(connection: Connection, raw: string): void {
    if (connection.ws.readyState !== WebSocket.OPEN) return;
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch {
      return this.#sendError(connection, { code: "bad_message", message: "invalid JSON" });
    }
    const parsed = ClientMessage.safeParse(json);
    if (!parsed.success) return this.#sendError(connection, { code: "bad_message", message: parsed.error.message });
    const message = parsed.data;

    if (!this.#sessionAlive(connection)) return;
    if (message.type === "hello") {
      if (connection.protocolVersion !== null) {
        return this.#sendError(connection, { code: "bad_message", message: "already negotiated" });
      }
      const protocolVersion = negotiateProtocol(message);
      if (typeof protocolVersion !== "number") {
        const reason = protocolVersion === "client_too_old" ? "upgrade client" : "upgrade Host";
        this.#sendError(connection, { code: protocolVersion, message: reason });
        closeConnection(connection, CloseCode.protocolMismatch, reason);
        return;
      }
      const { identity } = this.#options;
      if (message.expectedEnvironmentId !== undefined && message.expectedEnvironmentId !== identity.environmentId) {
        this.#sendError(connection, { code: "environment_mismatch", message: "unexpected environment" });
        closeConnection(connection, CloseCode.environmentMismatch, "unexpected environment");
        return;
      }
      const read = connection.view.allows("read");
      const write = connection.view.allows("write");
      const dispatch = Object.values(CommandScopes).some((scopes) =>
        scopes.every((scope) => connection.view.allows(scope)),
      );
      connection.localDesktop =
        connection.localDesktop &&
        message.clientPlatform === "desktop" &&
        this.#options.auth.isBootstrap(connection.view);
      connection.protocolVersion = protocolVersion;
      this.#send(connection, {
        type: "welcome",
        protocolVersion,
        ...identity,
        hostPid: process.pid,
        capabilities: {
          mode: identity.mode,
          streams: { orchestration: read, providers: read, live: read },
          actions: {
            dispatch,
            uploadAttachment: write,
            readImages: read,
            resolveLocal: read && connection.localDesktop,
          },
          limits: {
            hostFrameBytes: FRAME_BUDGET,
            clientFrameBytes: MAX_CLIENT_FRAME_BYTES,
            attachmentBytes: ATTACHMENT_MAX_BYTES,
          },
        },
      });
      return;
    }
    if (connection.protocolVersion === null)
      return this.#sendError(connection, { code: "not_ready", message: "send hello first" });

    switch (message.type) {
      case "request":
        void this.#request(connection, message.id, message.method, message.params);
        return;
      case "subscribe":
        if (!this.#canRead(connection)) {
          return this.#sendError(connection, { code: "forbidden", message: "subscribing needs scope read" });
        }
        if (message.stream === "providers") {
          connection.watchesProviders = true;
          this.#send(connection, { type: "providers", snapshots: this.#options.providers.snapshots() });
          return;
        }
        if (message.stream === "live") {
          this.#guardStream(connection, "live", () => {
            // Flush buffered deltas to existing subscribers first so this snapshot reflects the exact live
            // state and no already-included delta is replayed right after subscribing.
            this.#liveDeltas.flush();
            connection.watchesLive = false;
            const { sessions, items } = this.#options.sessions.liveState();
            const sentSnapshot = this.#sendInFrames(connection, { sessions, items }, (part, final) => ({
              type: "live",
              ...part,
              final,
            }));
            if (!sentSnapshot) return;
            connection.watchesLive = true;
          });
          return;
        }
        this.#guardStream(connection, "orchestration", () => this.#subscribe(connection, message.cursor ?? null));
        return;
      case "unsubscribe":
        if (message.stream === "providers") connection.watchesProviders = false;
        else if (message.stream === "live") {
          connection.watchesLive = false;
          this.#stopGit(connection);
        } else connection.orchestrationCursor = null;
        return;
    }
  }

  async #request(connection: Connection, id: string, method: string, params: unknown): Promise<void> {
    const respondError = (error: RpcError) => this.#send(connection, { type: "responseError", id, error });
    if (!Object.hasOwn(RpcMethods, method)) {
      return respondError({ code: "unknown_method", message: `unknown method ${method}` });
    }
    const name = method as RpcMethod;
    const spec = RpcMethods[name];
    const parsed = spec.params.safeParse(params);
    if (!parsed.success) return respondError({ code: "invalid_params", message: parsed.error.message });
    const scopes: readonly Scope[] =
      spec.scope === "command"
        ? CommandScopes[(parsed.data as CommandEnvelope).command.type]
        : typeof spec.scope === "string"
          ? [spec.scope]
          : spec.scope;
    const { auth } = this.#options;
    const { view } = connection;
    const authorize = (extra: readonly Scope[] = []) => auth.authorize(view, [...scopes, ...extra]);
    try {
      authorize();
      const handler = this.#options.handlers[name] as (p: unknown, ctx: RpcCallContext) => Promise<unknown>;
      const result = await handler(parsed.data, {
        connectionId: connection.id,
        connectionSignal: connection.lifetime.signal,
        localDesktop: connection.localDesktop,
        authorize,
        view,
        setGitWatch: (threadId, subscribe) => {
          connection.gitWatches.get(threadId)?.();
          connection.gitWatches.delete(threadId);
          if (!subscribe) return;
          if (!connection.watchesLive) throw new InvalidRequest("subscribe to live before watching Git changes");
          const stop = subscribe((top, lostWatchId) => {
            if (connection.gitWatches.get(threadId) !== stop) return;
            if (lostWatchId) connection.gitWatches.delete(threadId);
            if (connection.watchesLive && this.#sessionAlive(connection) && this.#canRead(connection))
              this.#sendOrClose(connection, {
                type: "live.gitChanged",
                top,
                ...(lostWatchId ? { lostWatchId } : {}),
              });
          });
          connection.gitWatches.set(threadId, stop);
        },
        clearCommitted: (ack) =>
          this.#send(connection, { type: "response", id, ok: true, result: { duplicate: ack.duplicate } }),
      });
      if (!this.#sessionAlive(connection)) return;
      try {
        // Internal command receipts never leave the Host.
        const wire = name === "orchestration.dispatch" ? RpcMethods[name].result.parse(result) : result;
        this.#send(connection, { type: "response", id, ok: true, result: wire });
      } catch (error) {
        if (!(error instanceof FrameTooLarge)) throw error;
        respondError({ code: "frame_too_large", message: error.message });
      }
    } catch (error) {
      if (!this.#sessionAlive(connection)) return;
      const redact = (message: string) => this.#redactRpcError(params, error, message);
      if (error instanceof Forbidden) return respondError({ code: "forbidden", message: redact(error.message) });
      if (error instanceof CommandRejected) {
        return respondError({ code: "command_rejected", reason: error.code, message: redact(error.message) });
      }
      if (error instanceof InvalidRequest) {
        return respondError({
          code: "invalid_params",
          message: redact(error.message),
          ...(error.reason ? { reason: error.reason } : {}),
          ...(error.reasonParams ? { reasonParams: error.reasonParams } : {}),
        });
      }
      if (error instanceof StructuredHostError) {
        return respondError({
          code: "internal",
          message: redact(error.message),
          reason: error.reason,
          ...(error.reasonParams ? { reasonParams: error.reasonParams } : {}),
        });
      }
      if (error instanceof RequestDeliveryError) {
        this.#options.log(`request ${method} delivery ${error.state}: ${error.message}`);
        return respondError({
          code: "internal",
          reason: error.state === "uncertain" ? "delivery_uncertain" : "delivery_failed",
          message: redact(error.message),
        });
      }
      this.#options.log(`request ${method} failed`, error);
      respondError({ code: "internal", message: redact(error instanceof Error ? error.message : String(error)) });
    }
  }

  #redactRpcError(params: unknown, error: unknown, message: string): string {
    const ids = new Set<string>(extractCauseNativeIds(error));
    const read = this.#options.orchestrator.readModel;
    const collectFrom = (obj: unknown) => {
      if (!obj || typeof obj !== "object") return;
      const record = obj as Record<string, unknown>;
      for (const key of ["threadId", "sourceThreadId", "sideThreadId"] as const) {
        const value = record[key];
        if (typeof value === "string" && value.length > 0) {
          for (const nativeId of read.knownNativeThreadIds(value)) ids.add(nativeId);
        }
      }
    };
    collectFrom(params);
    if (params && typeof params === "object" && "command" in params) {
      collectFrom((params as { command?: unknown }).command);
    }
    return redactNativeIds(message, ids);
  }

  #subscribe(connection: Connection, requested: SyncCursor | null): void {
    const { events, readModel } = this.#options.orchestrator;
    const { cursors } = this.#options.auth;
    const protocol = connection.protocolVersion!;
    const view = connection.view;
    const head = events.headSequence();
    const after = requested === null ? null : cursors.read(view, protocol, requested);
    if (after !== null && events.replayFloor() === "corrupt") {
      this.#options.log("events_replay_floor in host_meta is corrupt; forcing orchestration snapshot");
    }
    const resume = typeof after === "number" && events.canReplayFrom(after, this.#replayLimit, view.excludedType);
    // An idle resume must look the same as an entirely filtered replay, even for repeated probes.
    const atHead = resume && after === head;
    const headCursor = atHead && !view.excludedType ? requested! : cursors.issue(view, protocol, head);
    const cursor = resume ? requested! : headCursor;
    connection.orchestrationCursor = null;
    this.#send(connection, { type: "subscribed", stream: "orchestration", cursor, headCursor });
    if (!resume) {
      const { settings, ...lists } = view.snapshot(readModel.snapshot());
      const sent = this.#sendInFrames(connection, lists, (part, final) => ({
        type: "snapshot",
        stream: "orchestration",
        cursor,
        snapshot: { settings, ...part },
        final,
      }));
      if (sent) connection.orchestrationCursor = { sequence: head, cursor };
      return;
    }
    connection.orchestrationCursor = { sequence: after, cursor };
    if (atHead && view.excludedType) {
      this.#push(connection, [], { sequence: head, cursor: headCursor });
      return;
    }
    let position = after;
    while (position < head) {
      const page = events.readAfter(position, REPLAY_PAGE + 1, view.excludedType);
      const more = page.length > REPLAY_PAGE;
      if (more) page.pop();
      position = more ? page.at(-1)!.sequence : head;
      // The last visible event may precede the actual cut, including an entirely hidden tail.
      if (!this.#push(connection, page, more ? undefined : { sequence: head, cursor: headCursor })) return;
    }
  }

  /** Group invisible changes into a single checkpoint. Split only at visible frame boundaries. */
  #push(
    connection: Connection,
    events: readonly OrchestrationEvent[],
    head?: { sequence: number; cursor: SyncCursor },
  ): boolean {
    const view = connection.view;
    let position = connection.orchestrationCursor!.sequence;
    let batch: unknown[] = [];
    let size = 0;
    const flush = (
      at: number,
      nextCursor = this.#options.auth.cursors.issue(view, connection.protocolVersion!, at),
    ) => {
      const prevCursor = connection.orchestrationCursor!.cursor;
      if (
        !this.#sendOrClose(connection, {
          type: "eventBatch",
          stream: "orchestration",
          prevCursor,
          nextCursor,
          events: batch,
        })
      )
        return false;
      connection.orchestrationCursor = { sequence: at, cursor: nextCursor };
      batch = [];
      size = 0;
      return true;
    };
    for (const event of events) {
      if (event.sequence <= position) continue;
      const visible = view.event(event);
      if (visible) {
        let outgoing = visible;
        let bytes = Buffer.byteLength(JSON.stringify(outgoing)) + 1;
        const turnDeliveries = this.#turnDeliveriesForEvent(outgoing);
        if (turnDeliveries) {
          const candidate = { ...outgoing, payload: { ...outgoing.payload, turnDeliveries } } as typeof outgoing;
          const candidateBytes = Buffer.byteLength(JSON.stringify(candidate)) + 1;
          if (candidateBytes <= FRAME_BUDGET - 2048) {
            outgoing = candidate;
            bytes = candidateBytes;
          }
        }
        if (batch.length && size + bytes > FRAME_BUDGET - 2048 && !flush(position)) return false;
        if (outgoing.type === "item.recorded" && outgoing.payload.item.kind === "assistant_message") {
          const headroom = FRAME_BUDGET - 4096 - size - bytes;
          const enrichedItem = enrichAssistantItemWithOpenUiSearch(outgoing.payload.item, headroom);
          if (enrichedItem !== outgoing.payload.item) {
            const candidate = { ...outgoing, payload: { ...outgoing.payload, item: enrichedItem } };
            const candidateBytes = Buffer.byteLength(JSON.stringify(candidate)) + 1;
            if (size + candidateBytes <= FRAME_BUDGET - 2048) {
              outgoing = candidate;
              bytes = candidateBytes;
            }
          }
        }
        batch.push(outgoing);
        size += bytes;
      }
      position = event.sequence;
    }
    if (head) position = head.sequence;
    // Live hidden-only commits wait for the next visible event or the periodic checkpoint.
    return (!head && batch.length === 0) || flush(position, head?.cursor);
  }

  /** Computes transient wire-only authoritative `turnDeliveries` for delivery items and completed turns. */
  #turnDeliveriesForEvent(event: ReturnType<ViewAuthorizer["event"]>): TurnDeliveries | undefined {
    if (!event) return undefined;
    if (event.type === "item.recorded") {
      const { item } = event.payload;
      const isDelivery =
        item.kind === "artifact_delivery" ||
        (item.kind === "tool_call" &&
          item.status === "completed" &&
          item.resources?.some((r) => r.kind === "artifact_revision") === true);
      if (!isDelivery) return undefined;
      return this.#options.orchestrator.resources.turnDeliveries(item.threadId, [item.turnId]).get(item.turnId);
    }
    if (event.type === "turn.completed") {
      const { threadId, turnId } = event.payload;
      return this.#options.orchestrator.resources.turnDeliveries(threadId, [turnId]).get(turnId);
    }
    return undefined;
  }

  /**
   * Replay reads and decodes stored data; if that throws (a bug, an undecodable old event) only this connection
   * ends (4011), never the Host or other clients.
   */
  #guardStream(connection: Connection, stream: string, run: () => void): void {
    try {
      run();
    } catch (error) {
      this.#options.log(`subscribing to ${stream} failed`, error);
      connection.orchestrationCursor = null;
      connection.watchesLive = false;
      closeConnection(connection, CloseCode.streamFailed, "stream failed");
    }
  }

  /**
   * Sends `lists` in as many frames as the frame budget needs, each built by `frame`; the last has `final`.
   * A live reply has at most 1,000,000 UTF-16 units, at most 6 MB even fully JSON escaped.
   */
  #sendInFrames<L extends Record<string, unknown[]>>(
    connection: Connection,
    lists: L,
    frame: (part: L, final: boolean) => HostMessage,
  ): boolean {
    const empty = () => Object.fromEntries(Object.keys(lists).map((key) => [key, []])) as unknown as L;
    const overhead = Buffer.byteLength(JSON.stringify(frame(empty(), false)));
    const parts: L[] = [];
    let part = empty();
    let size = overhead;
    for (const [key, elements] of Object.entries(lists)) {
      for (const element of elements) {
        const bytes = Buffer.byteLength(JSON.stringify(element)) + 1;
        if (size + bytes > FRAME_BUDGET && size > overhead) {
          parts.push(part);
          part = empty();
          size = overhead;
        }
        (part[key] as unknown[]).push(element);
        size += bytes;
      }
    }
    parts.push(part);
    return parts.every((p, i) => this.#sendOrClose(connection, frame(p, i === parts.length - 1)));
  }

  /** Closes the connection (4003) once its session has expired; the client re-authenticates and resubscribes. */
  #sessionAlive(connection: Connection): boolean {
    if (connection.ws.readyState !== WebSocket.OPEN) return false;
    if (this.#options.auth.current(connection.view)) return true;
    this.#expire(connection, connection.view.session.expiresAt > this.#options.auth.now());
    return false;
  }

  #canRead(connection: Connection): boolean {
    return connection.view.allows("read");
  }

  #broadcastProviders(): void {
    let snapshots: ReturnType<ProviderRegistry["snapshots"]> | null = null;
    for (const connection of this.#connections.values()) {
      if (!connection.watchesProviders || !this.#sessionAlive(connection) || !this.#canRead(connection)) continue;
      snapshots ??= this.#options.providers.snapshots();
      this.#sendOrClose(connection, { type: "providers", snapshots });
    }
  }

  #stopGit(connection: Connection) {
    for (const stop of connection.gitWatches.values()) stop();
    connection.gitWatches.clear();
  }

  #hasLiveWatchers(): boolean {
    for (const connection of this.#connections.values()) {
      if (connection.watchesLive) return true;
    }
    return false;
  }

  #broadcastLive(message: LiveMessage): void {
    if (message.type === "live.delta") {
      if (!this.#hasLiveWatchers()) return;
      this.#liveDeltas.push(message.delta);
      return;
    }
    this.#liveDeltas.flush();
    this.#sendLive(message);
  }

  #sendLive(message: Extract<HostMessage, { type: "live.session" | "live.delta" | "live.mcpLogin" }>): void {
    for (const connection of this.#connections.values()) {
      if (!connection.watchesLive || !this.#sessionAlive(connection) || !this.#canRead(connection)) continue;
      this.#sendOrClose(connection, message);
    }
  }

  #expire(connection: Connection, revoked = false): void {
    this.#options.providers.disconnectSetup(connection.id);
    this.#options.previews?.revokeConnection(connection.id);
    this.#stopGit(connection);
    connection.watchesProviders = false;
    connection.watchesLive = false;
    connection.orchestrationCursor = null;
    if (revoked) closeConnection(connection, CloseCode.sessionRevoked, "session invalidated");
    else closeConnection(connection, CloseCode.sessionExpired, "session expired");
  }

  #checkpoint(): void {
    for (const connection of this.#connections.values()) {
      if (!connection.orchestrationCursor || !connection.view.excludedType) continue;
      this.#guardStream(connection, "orchestration", () => {
        if (!this.#sessionAlive(connection) || !this.#canRead(connection)) return;
        const sequence = this.#options.orchestrator.events.headSequence();
        const cursor = this.#options.auth.cursors.issue(connection.view, connection.protocolVersion!, sequence);
        this.#push(connection, [], { sequence, cursor });
      });
    }
  }

  #broadcast(events: readonly OrchestrationEvent[]): void {
    // Keep streaming deltas strictly ordered before any persisted orchestration commit (e.g. item.recorded, turn.completed).
    this.#liveDeltas.flush();
    for (const connection of this.#connections.values()) {
      if (connection.gitWatches.size)
        for (const event of events) {
          if (event.type !== "thread.deleted") continue;
          const { threadId } = event.payload;
          connection.gitWatches.get(threadId)?.();
          connection.gitWatches.delete(threadId);
        }
      if (connection.orchestrationCursor === null) continue;
      // Reading needs a live session, also for a subscriber that has been silent since it subscribed.
      if (!this.#sessionAlive(connection) || !this.#canRead(connection)) continue;
      this.#guardStream(connection, "orchestration", () => this.#push(connection, events));
    }
  }

  /** Stream frames cannot be dropped without breaking the cursor; an oversized one closes the connection. */
  #sendOrClose(connection: Connection, message: HostMessage): boolean {
    try {
      this.#send(connection, message);
      return true;
    } catch (error) {
      if (!(error instanceof FrameTooLarge)) throw error;
      this.#options.log(`closing connection: ${error.message}`);
      connection.orchestrationCursor = null;
      connection.watchesLive = false;
      closeConnection(connection, CloseCode.frameTooLarge, "frame too large");
      return false;
    }
  }

  #sendError(connection: Connection, error: RpcError): void {
    this.#send(connection, { type: "error", error });
  }

  #send(connection: Connection, message: HostMessage): void {
    if (connection.ws.readyState !== WebSocket.OPEN) return;
    const frame = JSON.stringify(message);
    const bytes = Buffer.byteLength(frame);
    if (bytes > FRAME_BUDGET)
      throw new FrameTooLarge(`${message.type} frame is ${bytes} bytes (limit ${FRAME_BUDGET})`);
    connection.ws.send(frame);
  }
}
