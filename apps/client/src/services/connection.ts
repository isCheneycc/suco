// The one connection to the Agent Host: spawn it with a fresh secret on stdin,
// read its ready line, prove its identity, open a session, trade a one-shot ticket for the single WebSocket, then
// carry every request and subscription on it. A dead Host is restarted with backoff; a dropped socket to a live
// Host reconnects with a new ticket. Subscriptions resume from the stores' cursor.
import { createHmac, randomBytes, randomUUID } from "crypto";
import { batch, signal, Storage } from "nsh";
import { spawn, type ChildProcess } from "process";
import {
  type ResourceRef,
  type ContentTarget,
  UserInputRef,
  resourceContentPath,
  RESOURCES_PATH,
  BOOTSTRAP_TOKEN_PREFIX,
  BOOTSTRAP_WINDOW_MS,
  type ClientCommand,
  type ClientMessage,
  CloseCode,
  type ThreadHistory,
  type ViewHistory,
  type HostBootstrap,
  type HostMessage,
  HttpError,
  type LiveDelta,
  type LiveSession,
  MAINTENANCE_COMPACT_FLAG,
  type MaintenanceCompactRequest,
  type MaintenanceCompactResult,
  type McpLoginResult,
  parseHostMessage,
  parseHostReadyLine,
  parseMaintenanceCompactResultLine,
  parseRpcResult,
  LAUNCH_PROTOCOL_VERSION,
  LAUNCH_MISMATCH_EXIT_CODE,
  type HostReady,
  type Welcome,
  type ProviderSnapshot,
  READINESS_PATH,
  readinessMessage,
  ReadinessResponse,
  type RpcErrorCode,
  type RpcMethod,
  type RpcParams,
  type RpcResult,
  SESSION_PATH,
  SessionResponse,
  TicketResponse,
  WS_PATH,
  WS_TICKET_PATH,
} from "@suco/protocol/client";
import { type ConnectionErrorDescriptor, formatConnectionError } from "./connectionErrors.ts";
import { EnvironmentBinding, type HandshakeFailure } from "./connectionTarget.ts";
import type { HostCommand } from "./hostCommand.ts";
import {
  type OrchestrationSink,
  clearUnavailable,
  type DeviceCache,
  invalidateSession,
  currentUpload,
  backoffDelay,
  LiveAssembler,
  type LiveState,
  OrchestrationFeed,
  STABLE_AFTER_MS,
} from "./streams.ts";

/**
 * `starting`: first launch, not connected yet. `ready`: connected and subscribed. `reconnecting`: the Host or the
 * socket went away and is coming back (`error` says why). `maintenance`: the Host is intentionally stopped for
 * exclusive local database maintenance and will restart automatically once finished. `incompatible`: the launch,
 * environment or network contract failed validation. Retrying automatically would be unsafe.
 */
export type ConnectionPhase = "starting" | "ready" | "reconnecting" | "maintenance" | "incompatible";

export interface ConnectionStatus {
  phase: ConnectionPhase;
  failure?: HandshakeFailure;
  /** The last failure, formatted for logs/fallback callers. */
  error: string | null;
  /** Structured failure descriptor translated lazily at display time so locale changes re-render cleanly. */
  errorDetail?: ConnectionErrorDescriptor | null;
  /** When the next attempt starts (epoch ms), while waiting out the backoff. */
  retryAt: number | null;
}

/** Where the streams go; the stores implement it. */
export interface StreamHandlers {
  local: DeviceCache;
  orchestration: OrchestrationSink;
  providers(snapshots: ProviderSnapshot[] | null): void;
  live: {
    reset(state: LiveState): void;
    session(session: LiveSession): void;
    delta(delta: LiveDelta): void;
    mcpLogin(result: McpLoginResult): void;
    /** A disk change or terminal failure of a specific watch registration. */
    gitChanged(top: string, lostWatchId?: string): void;
  };
}

export type RequestErrorCode = RpcErrorCode | "connection_lost" | "timeout" | "upload_failed";

/** A request that did not succeed: the Host's error, or the connection's. */
export class RequestError extends Error {
  readonly code: RequestErrorCode;
  /** For `command_rejected`: the rejection code. */
  readonly reason: string | null;
  /** Structured connection/request failure descriptor translated lazily at display time. */
  readonly detail: ConnectionErrorDescriptor | null;
  /** Optional interpolation parameters paired with `reason` for client-side localization. */
  readonly reasonParams: Readonly<Record<string, string | number>> | null;

  constructor(
    code: RequestErrorCode,
    message: string,
    reason: string | null = null,
    detail: ConnectionErrorDescriptor | null = null,
    reasonParams: Readonly<Record<string, string | number>> | null = null,
  ) {
    super(message);
    this.name = "RequestError";
    this.code = code;
    this.reason = reason;
    this.detail = detail;
    this.reasonParams = reasonParams;
  }
}

const connectionRequestError = (code: RequestErrorCode, detail: ConnectionErrorDescriptor): RequestError =>
  new RequestError(code, formatConnectionError(detail), null, detail);

const READY_LINE_TIMEOUT_MS = 10_000;
/** From asking for a ticket to the Host's `welcome`; a Host that stalls in between is restarted. */
const HANDSHAKE_TIMEOUT_MS = 10_000;
const RECONNECT_DELAY_MS = 300;
/** How long a request waits for the connection to come (back) before failing. */
const WAIT_FOR_READY_MS = 30_000;
const REQUEST_TIMEOUT_MS = 120_000;
/** A Host silent this long gets a ping; one that does not answer it in time is taken as hung and restarted. */
const QUIET_BEFORE_PING_MS = 15_000;
const PING_TIMEOUT_MS = 10_000;
const HEARTBEAT_CHECK_MS = 5_000;
/** Grace period for the active Host to exit cleanly on stdin EOF before forcing kill during maintenance. */
const MAINTENANCE_SHUTDOWN_TIMEOUT_MS = 5_000;
/** Hard ceiling for one exclusive database compaction run. */
const MAINTENANCE_COMPACT_TIMEOUT_MS = 5 * 60_000;

const hmacHex = (key: string, message: string) => createHmac("sha256", key).update(message).digest("hex");
const log = (...parts: unknown[]) => console.log("[client]", ...parts);
const describe = (error: unknown) => (error instanceof Error ? error.message : String(error));

type ClientResult<M extends RpcMethod> = M extends "thread.history" ? ThreadHistory : RpcResult<M>;
interface Pending {
  method: RpcMethod;
  resolve: (value: unknown, position: number) => void;
  reject: (error: RequestError) => void;
  timer: ReturnType<typeof setTimeout>;
}

/** One try at opening the WebSocket to a Host, from asking for a ticket to its `welcome`. */
interface Attempt {
  run: HostRun;
  socket: WebSocket | null;
  accepting: boolean;
  /** Its deadline (`HANDSHAKE_TIMEOUT_MS`). */
  timer: ReturnType<typeof setTimeout>;
}

/** One spawned Host process and what is known about it. */
interface HostRun {
  generation: number;
  child: ChildProcess;
  secret: string;
  ready: HostReady | null;
  session: SessionResponse | null;
  exited: boolean;
  onExit: (() => void) | null;
  /** Why this app ended the run, kept for the error shown once it exits. */
  failure: ConnectionErrorDescriptor | null;
}

export class HostConnection {
  readonly status = signal<ConnectionStatus>({ phase: "starting", error: null, errorDetail: null, retryAt: null });
  readonly contentEndpoint = signal<{ port: number } | null>(null);

  readonly #binding: EnvironmentBinding;
  readonly #welcome = signal<Welcome | null>(null);
  get environmentId() {
    return this.#binding.environmentId;
  }
  get hostNodeVersion(): string | null {
    return this.#run?.ready?.node ?? null;
  }
  capabilities() {
    return this.#welcome()?.capabilities ?? null;
  }

  resourceSession() {
    const identity = this.#welcome();
    const grant = this.#run?.session;
    if (!identity || !grant || grant.environmentId !== identity.environmentId) return null;
    return {
      identity,
      environmentId: identity.environmentId,
      scopes: grant.scopes,
      // Only the authenticated local launcher in this adapter can consume a local resolution.
      sameMachine: identity.mode === "hosted" && identity.capabilities.actions.resolveLocal,
    };
  }

  readonly #command: HostCommand;
  readonly #handlers: StreamHandlers;
  readonly #echoHostLogs: boolean;
  #generation = 0;
  #run: HostRun | null = null;
  #grant: SessionResponse | null = null;
  #socket: WebSocket | null = null;
  #feed: OrchestrationFeed | null = null;
  #live = new LiveAssembler();
  #timer: ReturnType<typeof setTimeout> | null = null;
  /** Host restarts in a row, for the backoff. */
  #restarts = 0;
  #readySince = 0;
  #stopped = true;
  #nextRequestId = 0;
  readonly #pending = new Map<string, Pending>();
  #readyWaiters: ((error?: RequestError) => void)[] = [];
  #heartbeat: ReturnType<typeof setInterval> | null = null;
  /** The connection attempt under way (ticket, socket, then `welcome`); one at a time. */
  #connecting: Attempt | null = null;
  #lastMessageAt = 0;
  #pinging = false;
  #maintenance = false;
  #stoppingChild: ChildProcess | null = null;
  #maintenanceChild: ChildProcess | null = null;

  constructor(
    command: HostCommand,
    handlers: StreamHandlers,
    options: { echoHostLogs?: boolean; environmentId?: string } = {},
  ) {
    this.#binding = new EnvironmentBinding({ mode: "hosted", environmentId: options.environmentId }, Storage);
    this.#command = command;
    this.#handlers = handlers;
    this.#echoHostLogs = options.echoHostLogs ?? false;
  }

  start(): void {
    if (!this.#stopped) return;
    this.#stopped = false;
    this.#spawn();
  }

  stop(): void {
    this.#stopped = true;
    this.#grant = null;
    this.#clearTimer();
    this.#endAttempt();
    this.#closeSocket(1000, "client stopping");
    this.#run?.child.kill();
    this.#run = null;
    try {
      this.#stoppingChild?.kill();
    } catch {
      // Already exited or disposed.
    }
    this.#stoppingChild = null;
    try {
      this.#maintenanceChild?.kill();
    } catch {
      // Already exited or disposed.
    }
    this.#maintenanceChild = null;
    this.#failPending("connection_lost", { kind: "closed" });
    this.#settleWaiters(connectionRequestError("connection_lost", { kind: "closed" }));
  }

  /** Skips the backoff wait and tries again now. */
  retryNow(): void {
    if (this.#stopped || this.#maintenance || this.status().phase === "incompatible") return;
    if (this.status().phase === "ready") return;
    this.#restarts = 0;
    this.#clearTimer();
    const run = this.#run;
    if (run && !run.exited && run.session) {
      // A connection attempt already under way is the retry.
      if (!this.#connecting) void this.#connect(run);
    } else if (run && !run.exited) {
      // Still starting: end it and start over now (its exit schedules the next one, with the attempt reset).
      log(`Host gen=${run.generation}: retry requested, restarting it`);
      run.child.kill();
    } else {
      this.#spawn();
    }
  }

  /** Immediately probes Host liveness (e.g. after system sleep/wake when sockets or timers may have gone stale). */
  probeHealth(): void {
    if (this.#stopped || this.#maintenance || this.status().phase === "incompatible") return;
    if (this.status().phase !== "ready") {
      if (this.#timer !== null) this.retryNow();
      return;
    }
    const run = this.#run;
    if (!run || this.#pinging) return;
    this.#pingHost(run, PING_TIMEOUT_MS / 1000);
  }

  /**
   * Cleanly stops the hosted Host, runs a one-shot exclusive database compaction process on the same binary,
   * and restarts the Host afterward.
   */
  async compactDatabase(): Promise<MaintenanceCompactResult> {
    if (this.#stopped) {
      throw connectionRequestError("connection_lost", { kind: "closed" });
    }
    if (this.#maintenance) {
      throw connectionRequestError("connection_lost", { kind: "maintenance" });
    }
    if (this.status().phase !== "ready" || !this.#socket || !this.#welcome()) {
      throw connectionRequestError("connection_lost", { kind: "not_connected" });
    }
    const expectedEnvironmentId = this.environmentId;
    const session = this.resourceSession();
    if (!expectedEnvironmentId || !session || session.environmentId !== expectedEnvironmentId) {
      throw connectionRequestError("connection_lost", { kind: "not_connected" });
    }
    if (!session.sameMachine || !session.scopes.includes("admin")) {
      throw new RequestError("forbidden", "compact_database requires a local hosted admin session");
    }

    this.#maintenance = true;
    this.#clearTimer();
    this.#endAttempt();
    this.#stopHeartbeat();
    this.#pinging = false;
    const oldRun = this.#run;
    // Detach before closing so the old Host's exit does not schedule an automatic restart.
    this.#run = null;
    batch(() => {
      this.status.set({ phase: "maintenance", error: null, errorDetail: null, retryAt: null });
      this.#closeSocket(1000, "database maintenance");
    });
    this.#failPending("connection_lost", { kind: "maintenance" });
    this.#settleWaiters(connectionRequestError("connection_lost", { kind: "maintenance" }));

    try {
      if (oldRun) await this.#waitForHostExit(oldRun);
      if (this.#stopped) {
        throw connectionRequestError("connection_lost", { kind: "closed" });
      }

      const { executable, args, dataDir, mode } = this.#command;
      let maintenanceChild: ChildProcess;
      try {
        maintenanceChild = spawn(executable, [...args, MAINTENANCE_COMPACT_FLAG], { stdin: "pipe", lines: true });
      } catch (error) {
        return { ok: false, code: "failed", message: describe(error) };
      }
      this.#maintenanceChild = maintenanceChild;
      log(`started Host maintenance compact pid=${maintenanceChild.pid} (${mode})`);

      const payload: MaintenanceCompactRequest = {
        launchProtocolVersion: LAUNCH_PROTOCOL_VERSION,
        action: "compact_database",
        dataDir,
        expectedEnvironmentId,
      };

      return await new Promise<MaintenanceCompactResult>((resolve) => {
        let captured: MaintenanceCompactResult | null = null;
        let timedOut = false;
        let settled = false;
        let lastStderr: string | null = null;

        const finish = (outcome: MaintenanceCompactResult) => {
          if (settled) return;
          settled = true;
          clearTimeout(timeoutTimer);
          if (this.#maintenanceChild === maintenanceChild) this.#maintenanceChild = null;
          resolve(outcome);
        };

        const timeoutTimer = setTimeout(() => {
          if (settled) return;
          timedOut = true;
          log(`Host maintenance compact pid=${maintenanceChild.pid} timed out, killing it`);
          try {
            maintenanceChild.kill();
          } catch {
            finish({ ok: false, code: "failed", message: "timeout" });
          }
        }, MAINTENANCE_COMPACT_TIMEOUT_MS);

        maintenanceChild.on("stdout", (line) => {
          if (captured !== null) return;
          const parsed = parseMaintenanceCompactResultLine(line);
          if (parsed) captured = parsed;
        });

        maintenanceChild.on("stderr", (line) => {
          const trimmed = line.trim();
          if (trimmed) lastStderr = trimmed;
          if (this.#echoHostLogs) console.log(line);
        });

        maintenanceChild.on("exit", (exitResult) => {
          const how =
            exitResult.error ?? (exitResult.signal ? `signal ${exitResult.signal}` : `code ${exitResult.code}`);
          log(`Host maintenance compact pid=${maintenanceChild.pid} exited (${how})`);
          if (captured !== null) {
            finish(captured);
            return;
          }
          if (timedOut) {
            finish({ ok: false, code: "failed", message: "timeout" });
            return;
          }
          const message = lastStderr ? `${how}: ${lastStderr}` : how;
          finish({ ok: false, code: "failed", message });
        });

        try {
          maintenanceChild.write(`${JSON.stringify(payload)}\n`);
          maintenanceChild.end();
        } catch (error) {
          lastStderr = describe(error);
          try {
            maintenanceChild.kill();
          } catch {
            finish({ ok: false, code: "failed", message: lastStderr });
          }
        }
      });
    } finally {
      this.#maintenance = false;
      this.#maintenanceChild = null;
      this.#stoppingChild = null;
      if (!this.#stopped) {
        this.#restarts = 0;
        this.status.set({ phase: "reconnecting", error: null, errorDetail: null, retryAt: null });
        this.#spawn();
        try {
          await this.#whenReady();
        } catch {
          // Do not swallow the compaction outcome; standard reconnect UI takes over if recovery is still pending.
        }
      }
    }
  }

  async request<M extends RpcMethod>(
    method: M,
    params: RpcParams<M>,
    options: { timeoutMs?: number } = {},
  ): Promise<ClientResult<M>> {
    await this.#whenReady();
    const socket = this.#socket;
    if (!socket || !this.#welcome()) throw connectionRequestError("connection_lost", { kind: "not_connected" });
    if (method === "orchestration.dispatch" && !this.capabilities()?.actions.dispatch)
      throw new RequestError("forbidden", method);
    const id = `r${++this.#nextRequestId}`;
    const message: ClientMessage = { type: "request", id, method, params };
    const result = new Promise<{ value: unknown; position: number }>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(
          connectionRequestError("timeout", {
            kind: "request_timeout",
            method,
            seconds: (options.timeoutMs ?? REQUEST_TIMEOUT_MS) / 1000,
          }),
        );
      }, options.timeoutMs ?? REQUEST_TIMEOUT_MS);
      this.#pending.set(id, { method, resolve: (value, position) => resolve({ value, position }), reject, timer });
    });
    socket.send(JSON.stringify(message));
    // History is read synchronously on the same socket as all committed batches.
    // Stamp its local order at delivery, before waiting consumers can be overtaken.
    const { value, position } = await result;
    const parsed = parseRpcResult(method, value);
    return (
      method === "thread.history" ? { ...(parsed as ViewHistory), sequence: position } : parsed
    ) as ClientResult<M>;
  }

  /**
   * Sends a file's bytes to the Host, which keeps them as an attachment. Over HTTP: a file is too
   * large for a WebSocket frame.
   */
  async upload(name: string, mime: string, bytes: Uint8Array): Promise<UserInputRef> {
    await this.#whenReady();
    const run = this.#run;
    if (!run?.session || !run.ready) throw connectionRequestError("connection_lost", { kind: "not_connected" });
    if (!this.capabilities()?.actions.uploadAttachment) throw new RequestError("forbidden", RESOURCES_PATH);
    const session = run.session;
    const socket = this.#socket;
    const current = () =>
      run === this.#run &&
      session === run.session &&
      socket === this.#socket &&
      !!this.capabilities()?.actions.uploadAttachment;
    const query = `name=${encodeURIComponent(name)}&mime=${encodeURIComponent(mime)}`;
    const response = await fetch(`http://127.0.0.1:${run.ready.port}${RESOURCES_PATH}?${query}`, {
      method: "POST",
      headers: { authorization: `Bearer ${session.sessionToken}`, "content-type": "application/octet-stream" },
      body: bytes,
    });
    if (!response.ok) {
      const body = HttpError.safeParse(await response.json().catch(() => null));
      throw new RequestError("upload_failed", body.success ? body.data.message : `HTTP ${response.status}`);
    }
    return currentUpload(
      async () => UserInputRef.parse(await response.json()),
      current,
      () => connectionRequestError("connection_lost", { kind: "replaced" }),
    );
  }

  /**
   * Sends a command. The id makes it idempotent on the Host, so a caller may resend the same `commandId` after a
   * `connection_lost`.
   */
  dispatch(command: ClientCommand, commandId: string = randomUUID()): Promise<RpcResult<"orchestration.dispatch">> {
    return this.request("orchestration.dispatch", { commandId, command });
  }

  #waitForHostExit(run: HostRun): Promise<void> {
    if (run.exited) return Promise.resolve();
    this.#stoppingChild = run.child;
    return new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(killTimer);
        if (run.onExit === finish) run.onExit = null;
        if (this.#stoppingChild === run.child) this.#stoppingChild = null;
        resolve();
      };
      const killTimer = setTimeout(() => {
        log(`Host gen=${run.generation}: graceful shutdown timed out before maintenance, killing it`);
        try {
          run.child.kill();
        } catch {
          finish();
        }
      }, MAINTENANCE_SHUTDOWN_TIMEOUT_MS);
      run.onExit = finish;
      try {
        // stdin EOF triggers Host entry.ts graceful shutdown so state.sqlite.lock is released cleanly.
        run.child.end();
      } catch {
        try {
          run.child.kill();
        } catch {
          finish();
        }
      }
    });
  }

  // ---------- Host process ----------

  #spawn(): void {
    if (this.#stopped || this.#maintenance) return;
    const generation = ++this.#generation;
    const secret = randomBytes(32).toString("hex");
    const { executable, args, dataDir, mode } = this.#command;
    let child: ChildProcess;
    try {
      child = spawn(executable, args, { stdin: "pipe", lines: true });
    } catch (error) {
      const e = error as { code?: string };
      this.#scheduleRestart({ kind: "spawn_failed", code: e.code ?? "error", error: describe(error) });
      return;
    }
    const run: HostRun = {
      generation,
      child,
      secret,
      ready: null,
      session: null,
      exited: false,
      onExit: null,
      failure: null,
    };
    this.#run = run;
    log(`started Host gen=${generation} pid=${child.pid} (${mode})`);

    const readyTimer = setTimeout(() => {
      if (run.ready === null) this.#failRun(run, { kind: "ready_timeout", seconds: READY_LINE_TIMEOUT_MS / 1000 });
    }, READY_LINE_TIMEOUT_MS);

    child.on("stdout", (line) => {
      if (run.ready !== null || this.#run !== run) return;
      const ready = parseHostReadyLine(line);
      clearTimeout(readyTimer);
      if (!ready) return this.#incompatible("launch");
      run.ready = ready;
      void this.#authenticate(run, ready);
    });
    child.on("stderr", (line) => {
      if (this.#echoHostLogs) console.log(line);
    });
    child.on("exit", (result) => {
      clearTimeout(readyTimer);
      run.exited = true;
      const onExit = run.onExit;
      run.onExit = null;
      onExit?.();
      if (this.#run !== run) return;
      const how = result.error ?? (result.signal ? `signal ${result.signal}` : `code ${result.code}`);
      log(`Host gen=${generation} exited (${how})`);
      this.#run = null;
      this.#endAttempt();
      batch(() => {
        this.#closeSocket(1000, "host exited");
        if (!run.ready && result.code === LAUNCH_MISMATCH_EXIT_CODE) return this.#incompatible("launch");
        this.#scheduleRestart(run.failure ?? { kind: "host_exited", how });
      });
    });

    // The secret only travels over stdin, which stays open: its EOF tells the Host this app is gone.
    const bootstrap: HostBootstrap = { launchProtocolVersion: LAUNCH_PROTOCOL_VERSION, secret, dataDir };
    try {
      child.write(`${JSON.stringify(bootstrap)}\n`);
    } catch (error) {
      this.#failRun(run, { kind: "bootstrap_write_failed", error: describe(error) });
    }
  }

  /** Ends this Host; its exit schedules the next one. */
  #failRun(run: HostRun, detail: ConnectionErrorDescriptor): void {
    if (this.#run !== run) return;
    const reason = formatConnectionError(detail);
    log(`Host gen=${run.generation} failed: ${reason}`);
    run.failure = detail;
    this.status.set({ ...this.status(), error: reason, errorDetail: detail });
    run.child.kill();
  }

  #scheduleRestart(detail: ConnectionErrorDescriptor): void {
    const reason = formatConnectionError(detail);
    this.#failPending("connection_lost", detail);
    if (this.#stopped || this.#maintenance || this.status().phase === "incompatible") return;
    if (this.#readySince && Date.now() - this.#readySince > STABLE_AFTER_MS) this.#restarts = 0;
    this.#readySince = 0;
    const delay = backoffDelay(this.#restarts++);
    this.status.set({ phase: this.#phaseWhileDown(), error: reason, errorDetail: detail, retryAt: Date.now() + delay });
    this.#clearTimer();
    this.#timer = setTimeout(() => {
      this.#timer = null;
      this.status.set({ ...this.status(), retryAt: null });
      this.#spawn();
    }, delay);
  }

  #phaseWhileDown(): ConnectionPhase {
    return this.status().phase === "starting" ? "starting" : "reconnecting";
  }

  #incompatible(failure: HandshakeFailure): void {
    const detail: ConnectionErrorDescriptor = { kind: "incompatible", failure };
    const reason = formatConnectionError(detail);
    log(reason);
    this.#grant = null;
    this.#clearTimer();
    this.#endAttempt();
    this.status.set({ phase: "incompatible", failure, error: reason, errorDetail: detail, retryAt: null });
    this.#closeSocket(1000, "incompatible");
    if (failure === "environment_mismatch") clearUnavailable(this.#handlers);
    if (failure === "session_revoked") invalidateSession(CloseCode.sessionRevoked, this.#handlers);
    this.#run?.child.kill();
    this.#run = null;
    this.#failPending("connection_lost", detail);
    this.#settleWaiters(connectionRequestError("connection_lost", detail));
  }

  // ---------- authentication ----------

  async #authenticate(run: HostRun, ready: HostReady): Promise<void> {
    try {
      const failure = await this.#binding.checkLaunch(ready, run.child.pid);
      if (this.#run !== run) return;
      if (failure) return this.#incompatible(failure);
      const base = `http://127.0.0.1:${ready.port}`;
      const challenge = randomBytes(16).toString("hex");
      const proofResponse = await fetch(`${base}${READINESS_PATH}?challenge=${challenge}`);
      const proof = ReadinessResponse.safeParse(await proofResponse.json().catch(() => null));
      if (this.#run !== run) return;
      if (
        !proofResponse.ok ||
        !proof.success ||
        proof.data.proof !== hmacHex(run.secret, readinessMessage(challenge, ready))
      )
        return this.#incompatible("launch");
      if (this.#grant && this.#grant.environmentId === ready.environmentId) run.session = this.#grant;
      else await this.#openSession(run);
      if (this.#run === run) await this.#connect(run);
    } catch (error) {
      this.#failRun(run, { kind: "auth_failed", error: describe(error) });
    }
  }

  async #openSession(run: HostRun): Promise<void> {
    if (this.#run !== run || !run.ready) throw connectionRequestError("connection_lost", { kind: "replaced" });
    const window = Math.floor(Date.now() / BOOTSTRAP_WINDOW_MS);
    const response = await fetch(`http://127.0.0.1:${run.ready.port}${SESSION_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ bootstrapToken: hmacHex(run.secret, `${BOOTSTRAP_TOKEN_PREFIX}${window}`) }),
    });
    if (!response.ok) throw new Error(`${SESSION_PATH} answered HTTP ${response.status}`);
    const session = SessionResponse.parse(await response.json());
    if (this.#run !== run) throw connectionRequestError("connection_lost", { kind: "replaced" });
    if (session.environmentId !== run.ready.environmentId) return this.#incompatible("environment_mismatch");
    this.#grant = session;
    run.session = session;
  }

  async contentGrant(
    ref: ResourceRef,
    endpoint: { port: number },
    purpose: "image" | "download",
    live?: ContentTarget["live"],
    filePath?: string,
  ) {
    const { ticket, expiresAt } = await this.request("resources.grantRead", {
      ref,
      purpose,
      ...(filePath ? { filePath } : {}),
      ...(live ? { live } : {}),
    });
    return { url: `http://127.0.0.1:${endpoint.port}${resourceContentPath(ticket)}`, expiresAt };
  }

  async #ticket(run: HostRun): Promise<string> {
    const request = () => {
      if (run !== this.#run || !run.ready || !run.session)
        throw connectionRequestError("connection_lost", { kind: "replaced" });
      return fetch(`http://127.0.0.1:${run.ready.port}${WS_TICKET_PATH}`, {
        method: "POST",
        headers: { authorization: `Bearer ${run.session.sessionToken}` },
      });
    };
    let response = await request();
    if (run !== this.#run) throw connectionRequestError("connection_lost", { kind: "replaced" });
    if (response.status === 401) {
      const reason = HttpError.safeParse(await response.json().catch(() => null));
      if (!reason.success || reason.data.code !== "session_expired")
        throw new RequestError("forbidden", "session revoked");
      await this.#openSession(run);
      response = await request();
    }
    if (!response.ok) throw new Error(`${WS_TICKET_PATH} answered HTTP ${response.status}`);
    const grant = TicketResponse.parse(await response.json());
    if (grant.authVersion !== run.session?.authVersion) throw new RequestError("forbidden", "session changed");
    return grant.ticket;
  }

  // ---------- WebSocket ----------

  async #connect(run: HostRun): Promise<void> {
    // One attempt at a time, until its `welcome`, its socket closing or its deadline: a second one would
    // replace the socket the first just opened.
    if (this.#run !== run || this.#stopped || this.#connecting) return;
    const ready = run.ready;
    if (!ready) return;
    const attempt: Attempt = {
      run,
      socket: null,
      accepting: false,
      timer: setTimeout(() => {
        if (this.#connecting !== attempt) return;
        this.#connecting = null;
        this.#failRun(run, { kind: "handshake_timeout", seconds: HANDSHAKE_TIMEOUT_MS / 1000 });
      }, HANDSHAKE_TIMEOUT_MS),
    };
    this.#connecting = attempt;
    let ticket: string;
    try {
      ticket = await this.#ticket(run);
    } catch (error) {
      if (this.#connecting !== attempt) return;
      this.#endAttempt(attempt);
      if (error instanceof RequestError && error.code === "forbidden") return this.#incompatible("session_revoked");
      return this.#failRun(run, { kind: "ticket_failed", error: describe(error) });
    }
    if (this.#connecting !== attempt || this.#run !== run || this.#stopped) return this.#endAttempt(attempt);
    let socket: WebSocket;
    try {
      socket = new WebSocket(`ws://127.0.0.1:${ready.port}${WS_PATH}?ticket=${ticket}`);
    } catch (error) {
      this.#endAttempt(attempt);
      return this.#failRun(run, { kind: "connect_failed", error: describe(error) });
    }
    attempt.socket = socket;
    if (this.#socket) {
      // Requests sent on the socket being replaced will not be answered on the new one.
      this.#failPending("connection_lost", { kind: "replaced" });
      this.#closeSocket(1000, "replaced");
    }
    this.#socket = socket;
    const current = () => this.#socket === socket && this.#run === run;

    // NSH types these listeners with the plain Event; the socket hands them its own event types.
    socket.addEventListener("open", () => {
      if (!current()) return socket.close(1000, "stale");
      this.#send(this.#binding.hello(ready));
    });
    socket.addEventListener("message", (event) => {
      if (!current()) return;
      this.#lastMessageAt = Date.now();
      this.#onMessage(String((event as WebSocketMessageEvent).data));
    });
    socket.addEventListener("error", (event) => {
      if (current()) log(`WebSocket error: ${(event as WebSocketErrorEvent).message}`);
    });
    socket.addEventListener("close", (event) => {
      if (this.#connecting?.socket === socket) this.#endAttempt();
      if (this.#socket !== socket) return;
      // Publish loss of the session and the new connection phase together.
      batch(() => {
        this.#closeSocket();
        const { code, reason } = event as WebSocketCloseEvent;
        this.#onSocketClosed(run, code, reason);
      });
    });
  }

  #onSocketClosed(run: HostRun, code: number, reason: string): void {
    const detail: ConnectionErrorDescriptor = reason
      ? { kind: "socket_closed", code, reason }
      : { kind: "socket_closed", code };
    const why = formatConnectionError(detail);
    log(why);
    this.#failPending("connection_lost", detail);
    if (this.#stopped || this.#run !== run || run.exited) return;
    if (code === CloseCode.sessionRevoked) return this.#incompatible("session_revoked");
    if (code === CloseCode.protocolMismatch) return this.#incompatible("protocol");
    if (code === CloseCode.environmentMismatch) return this.#incompatible("environment_mismatch");
    this.status.set({ phase: this.#phaseWhileDown(), error: why, errorDetail: detail, retryAt: null });
    // Publish the disconnect now, but let the Host exit event schedule the restart.
    if (code === CloseCode.shuttingDown) return;
    this.#clearTimer();
    this.#timer = setTimeout(() => {
      this.#timer = null;
      void this.#connect(run);
    }, RECONNECT_DELAY_MS);
  }

  #send(message: ClientMessage): void {
    this.#socket?.send(JSON.stringify(message));
  }

  #onMessage(data: string): void {
    // A failed handshake may still have frames in flight while its Host exits.
    if (!this.#connecting && !this.#welcome()) return;
    let parsed: HostMessage;
    try {
      parsed = parseHostMessage(JSON.parse(data));
    } catch (error) {
      if (this.#connecting) return this.#incompatible("protocol");
      return this.#resync(`undecodable Host message: ${describe(error)}`);
    }
    if (this.#connecting && parsed.type !== "welcome" && parsed.type !== "error") return this.#incompatible("protocol");
    switch (parsed.type) {
      case "welcome":
        return void this.#onWelcome(parsed);
      case "response":
      case "responseError": {
        const pending = this.#pending.get(parsed.id);
        if (!pending) return;
        this.#pending.delete(parsed.id);
        clearTimeout(pending.timer);
        if (parsed.type === "response") return pending.resolve(parsed.result, this.#handlers.orchestration.position());
        const { code, message, reason, reasonParams } = parsed.error;
        return pending.reject(new RequestError(code, message, reason ?? null, null, reasonParams ?? null));
      }
      case "subscribed":
        if (parsed.stream === "orchestration") this.#handlers.orchestration.subscribed(parsed.headCursor);
        return;
      case "snapshot":
        if (parsed.stream !== "orchestration" || !this.#feed) return;
        if (this.#feed.snapshot(parsed.snapshot, parsed.cursor, parsed.final) === "gap")
          this.#resync("a gap after a snapshot");
        return;
      case "eventBatch": {
        if (parsed.stream !== "orchestration" || !this.#feed) return;
        const outcome = this.#feed.batch(parsed);
        if (outcome === "gap" || outcome === "malformed") this.#resync(`orchestration stream: ${outcome} event`);
        return;
      }
      case "providers":
        return this.#handlers.providers(parsed.snapshots);
      case "live": {
        const state = this.#live.frame(parsed.sessions, parsed.items, parsed.final);
        if (state) this.#handlers.live.reset(state);
        return;
      }
      case "live.session":
        return this.#handlers.live.session(parsed.session);
      case "live.delta":
        return this.#handlers.live.delta(parsed.delta);
      case "live.mcpLogin":
        return this.#handlers.live.mcpLogin(parsed.result);
      case "live.gitChanged":
        return this.#handlers.live.gitChanged(parsed.top, parsed.lostWatchId);
      case "error":
        if (this.#connecting) {
          const code = parsed.error.code;
          if (code === "client_too_old" || code === "host_too_old" || code === "environment_mismatch")
            return this.#incompatible(code);
          return this.#incompatible("protocol");
        }
        log(`Host error ${parsed.error.code}: ${parsed.error.message}`);
        return;
    }
  }

  /** Ends the attempt under way (only `attempt`, when given). */
  #endAttempt(attempt?: Attempt): void {
    const current = this.#connecting;
    if (!current || (attempt && current !== attempt)) return;
    clearTimeout(current.timer);
    this.#connecting = null;
  }

  async #onWelcome(welcome: Welcome): Promise<void> {
    // Only the socket of the attempt under way completes it; anything else is a stray frame.
    if (!this.#socket || this.#connecting?.socket !== this.#socket) return;
    const attempt = this.#connecting;
    if (attempt.accepting) return this.#incompatible("protocol");
    attempt.accepting = true;
    const run = attempt.run;
    if (!run.ready || !run.session) return this.#incompatible("launch");
    try {
      const failure = await this.#binding.accept(run.ready, welcome);
      if (this.#connecting !== attempt) return;
      if (failure) return this.#incompatible(failure);
    } catch (error) {
      if (this.#connecting !== attempt) return;
      this.#endAttempt(attempt);
      return this.#failRun(run, { kind: "auth_failed", error: describe(error) });
    }
    this.#endAttempt();
    clearUnavailable(this.#handlers, welcome.capabilities.streams);
    this.#welcome.set(welcome);
    this.contentEndpoint.set(welcome.capabilities.actions.readImages ? { port: run.ready.port } : null);
    const orchestration = this.#handlers.orchestration;
    this.#feed = new OrchestrationFeed(orchestration);
    this.#live = new LiveAssembler();
    this.#send({ type: "subscribe", stream: "orchestration", cursor: orchestration.cursor() });
    if (welcome.capabilities.streams.providers) this.#send({ type: "subscribe", stream: "providers" });
    if (welcome.capabilities.streams.live) this.#send({ type: "subscribe", stream: "live" });
    this.#readySince = Date.now();
    this.#startHeartbeat();
    this.status.set({ phase: "ready", error: null, errorDetail: null, retryAt: null });
    this.#settleWaiters();
  }

  #settleWaiters(error?: RequestError) {
    const waiters = this.#readyWaiters;
    this.#readyWaiters = [];
    for (const wake of waiters) wake(error);
  }

  /** The stream can no longer be trusted: reconnecting resubscribes from the cursor. */
  #resync(reason: string): void {
    log(`resyncing: ${reason}`);
    this.#socket?.close(4000, "client resync");
  }

  #pingHost(run: HostRun, timeoutSeconds: number): void {
    if (this.#pinging || this.#run !== run || this.status().phase !== "ready") return;
    this.#pinging = true;
    this.request("host.ping", {}, { timeoutMs: PING_TIMEOUT_MS })
      .catch((error: unknown) => {
        // A hung Host keeps its socket open; restarting it loses nothing (its state is transactional).
        if (error instanceof RequestError && error.code === "timeout") {
          this.#failRun(run, {
            kind: "heartbeat_timeout",
            seconds: timeoutSeconds,
          });
        }
      })
      .finally(() => {
        this.#pinging = false;
      });
  }

  #startHeartbeat(): void {
    this.#stopHeartbeat();
    this.#lastMessageAt = Date.now();
    const run = this.#run;
    this.#heartbeat = setInterval(() => {
      if (this.#pinging || !run || this.#run !== run || this.status().phase !== "ready") return;
      if (Date.now() - this.#lastMessageAt < QUIET_BEFORE_PING_MS) return;
      this.#pingHost(run, (QUIET_BEFORE_PING_MS + PING_TIMEOUT_MS) / 1000);
    }, HEARTBEAT_CHECK_MS);
  }

  #stopHeartbeat(): void {
    if (this.#heartbeat) clearInterval(this.#heartbeat);
    this.#heartbeat = null;
  }

  #closeSocket(code?: number, reason?: string): void {
    this.#welcome.set(null);
    this.contentEndpoint.set(null);
    this.#stopHeartbeat();
    const socket = this.#socket;
    this.#socket = null;
    this.#feed = null;
    this.#live = new LiveAssembler();
    if (socket && code !== undefined) {
      try {
        socket.close(code, reason);
      } catch {
        // Already closing.
      }
    }
  }

  #whenReady(): Promise<void> {
    const status = this.status();
    if (status.phase === "ready" && this.#socket && this.#welcome()) return Promise.resolve();
    if (this.#maintenance || status.phase === "maintenance") {
      return Promise.reject(connectionRequestError("connection_lost", { kind: "maintenance" }));
    }
    if (status.phase === "incompatible") {
      const detail: ConnectionErrorDescriptor =
        status.errorDetail ?? (status.error ? { kind: "raw", message: status.error } : { kind: "version_mismatch" });
      return Promise.reject(connectionRequestError("connection_lost", detail));
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#readyWaiters = this.#readyWaiters.filter((w) => w !== wake);
        const current = this.status();
        const detail: ConnectionErrorDescriptor =
          current.errorDetail ?? (current.error ? { kind: "raw", message: current.error } : { kind: "not_connected" });
        reject(connectionRequestError("connection_lost", detail));
      }, WAIT_FOR_READY_MS);
      const wake = (error?: RequestError) => {
        clearTimeout(timer);
        if (error) reject(error);
        else resolve();
      };
      this.#readyWaiters.push(wake);
    });
  }

  #failPending(code: RequestErrorCode, cause: ConnectionErrorDescriptor): void {
    for (const [id, pending] of this.#pending) {
      clearTimeout(pending.timer);
      this.#pending.delete(id);
      pending.reject(connectionRequestError(code, { kind: "pending_failed", method: pending.method, cause }));
    }
  }

  #clearTimer(): void {
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
  }
}
