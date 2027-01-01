import assert from "node:assert/strict";
import { realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { connect } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import {
  CloseCode,
  type Command,
  type HostMessage,
  MESSAGE_MAX_LENGTH,
  parseRpcResult,
  PROTOCOL_VERSION,
  SUPPORTED_PROTOCOLS,
  ATTACHMENT_MAX_BYTES,
  MAX_CLIENT_FRAME_BYTES,
  MAX_FRAME_BYTES,
} from "@suco/protocol";
import { makeTempDir } from "../temp.ts";
import { FakeAdapter } from "../harnesses/fake/adapter.ts";
import { MermaidRenderer } from "../mermaid/renderer.ts";
import { type RunningHost, startHost } from "../host.ts";
import { newSecret, openSession, TestSocket, wsTicket } from "../testing/hostClient.ts";
import { SESSION_TTL_MS } from "./auth.ts";
import { THREAD_DEFAULTS } from "../testing/fixtures.ts";

const quiet = () => {};
const randomBase = () => 48000 + Math.floor(Math.random() * 2000);

let n = 0;
const dispatch = (socket: TestSocket, command: Command) =>
  socket.request("orchestration.dispatch", { commandId: `cmd-${++n}`, command });
const newThread = (socket: TestSocket, threadId: string) =>
  dispatch(socket, { type: "thread.create", threadId, projectId: null, title: threadId, ...THREAD_DEFAULTS });

const createdThreads = (messages: HostMessage[]) =>
  messages
    .flatMap((m) => (m.type === "eventBatch" ? m.events : []))
    .filter((value) => (value as { type: string }).type !== "workspace.created")
    .map((value) => {
      const event = value as { type: string; payload: { thread: { id: string } } };
      assert.equal(event.type, "thread.created");
      assert.ok(!("sequence" in event));
      return event.payload.thread.id;
    });

describe("websocket gateway", () => {
  const secret = newSecret();
  let host: RunningHost;
  before(async () => {
    host = await startHost({ secret, databasePath: ":memory:", portBase: randomBase(), log: quiet, replayLimit: 10 });
  });
  after(() => host.close());

  test("handshake: requests before hello are refused; hello with another version closes the socket", async () => {
    const socket = await TestSocket.connect(host.port, await wsTicket(host.port, await openSession(host.port, secret)));
    socket.send({ type: "request", id: "early", method: "orchestration.snapshot", params: {} });
    const early = await socket.next();
    assert.equal(early.type === "error" && early.error.code, "not_ready");

    socket.send({ type: "hello", minProtocolVersion: PROTOCOL_VERSION + 1, maxProtocolVersion: PROTOCOL_VERSION + 1 });
    const refusal = await socket.next();
    assert.equal(refusal.type === "error" && refusal.error.code, "host_too_old");
    assert.equal((await socket.closed).code, CloseCode.protocolMismatch);
  });

  test("a client outside the range or on another environment cannot replay commands", async () => {
    for (const [hello, code, close] of [
      [
        { minProtocolVersion: PROTOCOL_VERSION - 1, maxProtocolVersion: PROTOCOL_VERSION - 1 },
        "client_too_old",
        CloseCode.protocolMismatch,
      ],
      [
        { ...SUPPORTED_PROTOCOLS, expectedEnvironmentId: "f6907171-e6df-458e-9c05-7b45d7e7e27b" },
        "environment_mismatch",
        CloseCode.environmentMismatch,
      ],
    ] as const) {
      const socket = await TestSocket.connect(
        host.port,
        await wsTicket(host.port, await openSession(host.port, secret)),
      );
      socket.send({ type: "hello", ...hello });
      socket.send({ type: "hello", ...SUPPORTED_PROTOCOLS });
      socket.send({
        type: "request",
        id: "write",
        method: "orchestration.dispatch",
        params: {
          commandId: "stale",
          command: { type: "thread.create", threadId: "stale", projectId: null, title: "", ...THREAD_DEFAULTS },
        },
      });
      const refusal = await socket.next();
      assert.equal(refusal.type === "error" && refusal.error.code, code);
      assert.equal((await socket.closed).code, close);
      assert.equal(host.orchestrator.readModel.thread("stale"), undefined);
    }
  });

  test("welcome binds this authenticated socket to one instance, version and capability set", async () => {
    const socket = await TestSocket.connect(host.port, await wsTicket(host.port, await openSession(host.port, secret)));
    socket.send({
      type: "hello",
      minProtocolVersion: PROTOCOL_VERSION - 1,
      maxProtocolVersion: PROTOCOL_VERSION,
      expectedEnvironmentId: host.environmentId,
      clientPlatform: "desktop",
    });
    assert.deepEqual(await socket.next(), {
      type: "welcome",
      protocolVersion: PROTOCOL_VERSION,
      mode: "hosted",
      hostPid: process.pid,
      environmentId: host.environmentId,
      hostInstanceId: host.hostInstanceId,
      capabilities: {
        mode: "hosted",
        streams: { orchestration: true, providers: true, live: true },
        actions: { dispatch: true, uploadAttachment: true, readImages: true, resolveLocal: true },
        limits: {
          hostFrameBytes: MAX_FRAME_BYTES - 64 * 1024,
          clientFrameBytes: MAX_CLIENT_FRAME_BYTES,
          attachmentBytes: ATTACHMENT_MAX_BYTES,
        },
      },
    });
    socket.send({ type: "hello", ...SUPPORTED_PROTOCOLS });
    assert.equal((await socket.next()).type, "error");
    socket.close();
  });

  test("Mermaid renders on demand and a bad diagram leaves the shared socket usable", async () => {
    const socket = await TestSocket.open(host.port, secret);
    try {
      const source = "sequenceDiagram\n用户->>助手: 提交任务";
      const response = await socket.request("mermaid.render", { source, theme: "light" });
      assert.equal(response.type, "response");
      const result = parseRpcResult("mermaid.render", response.result);
      assert.equal(result.ok, true);
      assert.match(result.svg, /提交任务/);
      const bad = await socket.request("mermaid.render", { source: "not a diagram", theme: "dark" });
      assert.equal(bad.type, "response");
      assert.equal(parseRpcResult("mermaid.render", bad.result).ok, false);
      assert.equal((await socket.request("host.ping", {})).type, "response");
    } finally {
      socket.close();
    }
  });

  for (const code of [CloseCode.streamFailed, CloseCode.frameTooLarge]) {
    test(
      `stream failure ${code} cancels connection-scoped work before the close handshake`,
      { timeout: 6000 },
      async (t) => {
        const socket = await TestSocket.open(host.port, secret);
        t.after(() => socket.close());
        const render = t.mock.method(MermaidRenderer.prototype, "render");
        await socket.request("mermaid.render", { source: "flowchart LR\nA-->B", theme: "light" });
        const signal = render.mock.calls[0]?.arguments[1];
        assert.ok(signal && !signal.aborted);
        let abortedBeforeHandshake = false;
        t.mock.method(host.sessions, "liveState", () => {
          // Observe the synchronous subscribe turn, before the peer can reply to the close frame.
          queueMicrotask(() => {
            abortedBeforeHandshake = signal.aborted;
          });
          if (code === CloseCode.streamFailed) throw new Error("snapshot unavailable");
          return {
            sessions: [],
            items: [
              {
                threadId: "t",
                turnId: "r",
                itemId: "i",
                kind: "assistant_message",
                text: "x".repeat(MAX_FRAME_BYTES),
                truncated: false,
              },
            ],
          };
        });
        socket.send({ type: "subscribe", stream: "live" });
        assert.equal((await socket.closed).code, code);
        assert.equal(abortedBeforeHandshake, true);
      },
    );
  }

  test("upgrade is refused without a ticket, with a reused ticket, and with a browser Origin", async () => {
    const session = await openSession(host.port, secret);
    await assert.rejects(TestSocket.connect(host.port, "bogus"), /HTTP 401/);

    const ticket = await wsTicket(host.port, session);
    const first = await TestSocket.connect(host.port, ticket);
    first.close();
    await assert.rejects(TestSocket.connect(host.port, ticket), /HTTP 401/, "one-shot");

    const withOrigin = await wsTicket(host.port, session);
    await assert.rejects(TestSocket.connect(host.port, withOrigin, { origin: "http://localhost:5173" }), /HTTP 401/);
  });

  test("dispatch acks, subscribers see the events, and rejections carry the reason", async () => {
    const watcher = await TestSocket.open(host.port, secret);
    await watcher.snapshot();
    const actor = await TestSocket.open(host.port, secret);
    const ack = await newThread(actor, "ws-t1");
    assert.equal(ack.type, "response");
    assert.deepEqual(ack.result, { duplicate: false });
    assert.deepEqual(createdThreads([await watcher.next()]), ["ws-t1"]);
    const rejected = await dispatch(actor, { type: "thread.rename", threadId: "missing", title: "x" });
    assert.ok(rejected.type === "responseError");
    assert.equal(rejected.error.code, "command_rejected");
    assert.equal(rejected.error.reason, "thread_not_found");

    const unknown = await actor.request("no.such.method", {});
    assert.equal(unknown.type === "responseError" && unknown.error.code, "unknown_method");
    const invalid = await actor.request("orchestration.dispatch", {
      commandId: "x",
      command: { type: "thread.create" },
    });
    assert.equal(invalid.type === "responseError" && invalid.error.code, "invalid_params");
    watcher.close();
    actor.close();
  });

  test("resubscribing after a disconnect replays exactly the missed events", async () => {
    const token = await openSession(host.port, secret);
    const socket = await TestSocket.resume(host.port, token);
    const initial = await socket.snapshot();
    await newThread(socket, "gap-a");
    const live = await socket.next();
    assert.ok(live.type === "eventBatch" && live.prevCursor === initial.cursor);
    socket.close();

    const other = await TestSocket.open(host.port, secret);
    await newThread(other, "gap-b");
    await newThread(other, "gap-c");
    other.close();
    const back = await TestSocket.resume(host.port, token);
    back.send({ type: "subscribe", stream: "orchestration", cursor: live.nextCursor });
    const subscribed = await back.next();
    assert.ok(subscribed.type === "subscribed" && subscribed.cursor === live.nextCursor);
    const replayed = await back.next();
    assert.ok(
      replayed.type === "eventBatch" &&
        replayed.prevCursor === live.nextCursor &&
        replayed.nextCursor === subscribed.headCursor,
    );
    assert.deepEqual(createdThreads([replayed]), ["gap-b", "gap-c"]);
    await newThread(back, "gap-d");
    assert.deepEqual(createdThreads([await back.next()]), ["gap-d"]);
    assert.deepEqual(back.drain(), []);
    back.close();
  });

  test("a subscriber too far behind or with an invalid cursor gets a snapshot, then live events", async () => {
    const socket = await TestSocket.open(host.port, secret);
    const old = await socket.snapshot();
    socket.send({ type: "unsubscribe", stream: "orchestration" });
    for (let i = 0; i < 12; i++) await newThread(socket, `bulk-${i}`);
    const snapshot = await socket.snapshot(old.cursor);
    assert.ok(snapshot.snapshot.threads.some((t) => t.id === "bulk-11"));
    await newThread(socket, "after-snapshot");
    assert.deepEqual(createdThreads([await socket.next()]), ["after-snapshot"]);
    await socket.snapshot("invalid");
    socket.close();
  });

  test("live Git invalidations stay on the subscribing socket and stop on unsubscribe", async (t) => {
    const dir = realpathSync(makeTempDir("suco-watch-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    execFileSync("git", ["init", "-q"], { cwd: dir });
    const socket = await TestSocket.open(host.port, secret);
    const other = await TestSocket.open(host.port, secret);
    for (const s of [socket, other]) {
      t.after(() => s.close());
      s.send({ type: "subscribe", stream: "live" });
      assert.equal((await s.next()).type, "live");
    }
    const threadId = "watch-thread";
    const projectId = "watch-project";
    await dispatch(socket, { type: "project.create", projectId, name: "watch", path: dir });
    await dispatch(socket, { type: "thread.create", threadId, projectId, title: "watch", ...THREAD_DEFAULTS });
    const workspaceId = host.orchestrator.readModel.thread(threadId)!.workspaceId;
    const params = { threadId, workspaceId, enabled: true };
    assert.equal((await socket.request("git.watchChanges", { ...params, workspaceId: "other" })).type, "responseError");
    assert.equal((await socket.request("git.watchChanges", params)).type, "response");
    assert.equal((await socket.request("git.changes", { threadId })).type, "response");
    writeFileSync(join(dir, "a"), "first");
    assert.deepEqual(await socket.next(5000), { type: "live.gitChanged", top: dir });
    assert.equal((await other.request("git.watchChanges", params)).type, "response");
    const result = await other.request("git.fileChange", { threadId, workspaceId, path: "a" });
    assert.equal(result.type, "response");
    assert.ok(result.type === "response" && result.result);
    assert.equal((await socket.request("git.watchChanges", { ...params, enabled: false })).type, "response");
    assert.deepEqual(other.drain(), []);
    writeFileSync(join(dir, "a"), "again");
    assert.deepEqual(await other.next(5000), { type: "live.gitChanged", top: dir });
    assert.deepEqual(socket.drain(), []);
  });

  test("project.create stores the real path and refuses paths that are not existing directories", async () => {
    const dir = makeTempDir("suco-project-");
    const link = `${dir}-link`;
    symlinkSync(dir, link);
    after(() => {
      rmSync(link, { force: true });
      rmSync(dir, { recursive: true, force: true });
    });
    const socket = await TestSocket.open(host.port, secret);
    const created = await dispatch(socket, { type: "project.create", projectId: "proj-1", name: "demo", path: link });
    assert.equal(created.type, "response");
    assert.equal(
      host.orchestrator.readModel.requireWorkspace(host.orchestrator.readModel.project("proj-1")!.defaultWorkspaceId)
        .path,
      realpathSync(dir),
    );

    const same = await dispatch(socket, { type: "project.create", projectId: "proj-2", name: "again", path: dir });
    assert.equal(same.type === "responseError" && same.error.reason, "project_path_taken");
    const file = join(dir, "file.txt");
    writeFileSync(file, "not a directory");
    for (const [index, path] of ["relative/dir", join(dir, "missing"), file].entries()) {
      const bad = await dispatch(socket, { type: "project.create", projectId: `bad-${index}`, name: "x", path });
      assert.equal(bad.type === "responseError" && bad.error.reason, "project_path_invalid", path);
    }
    // A pasted path may start at the home folder.
    const home = await dispatch(socket, { type: "project.create", projectId: "proj-home", name: "home", path: "~" });
    assert.equal(home.type, "response");
    assert.equal(
      host.orchestrator.readModel.requireWorkspace(host.orchestrator.readModel.project("proj-home")!.defaultWorkspaceId)
        .path,
      realpathSync(homedir()),
    );
    socket.close();
  });

  test("an upgrade request with an unparsable URL fails alone; the Host keeps serving", async () => {
    const reply = await new Promise<string>((resolve) => {
      const socket = connect(host.port, "127.0.0.1", () => {
        socket.write(
          `GET //[ HTTP/1.1\r\nHost: 127.0.0.1:${host.port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
            "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n",
        );
      });
      let data = "";
      socket.on("data", (d) => (data += d));
      socket.on("close", () => resolve(data));
    });
    assert.ok(!reply.includes("101"), "not upgraded");
    const socket = await TestSocket.open(host.port, secret);
    assert.equal((await socket.request("orchestration.snapshot", {})).type, "response");
    socket.close();
  });

  test("retrying a committed project.create answers from the receipt even if the directory is gone", async (t) => {
    const dir = makeTempDir("suco-retry-");
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const socket = await TestSocket.open(host.port, secret);
    const envelope = {
      commandId: "retry-create",
      command: { type: "project.create", projectId: "retry", name: "r", path: dir },
    };
    const first = await socket.request("orchestration.dispatch", envelope);
    assert.ok(first.type === "response");
    rmSync(dir, { recursive: true, force: true });
    const retry = await socket.request("orchestration.dispatch", envelope);
    assert.ok(retry.type === "response", JSON.stringify(retry));
    assert.deepEqual(retry.result, { ...(first.result as object), duplicate: true });
    socket.close();
  });

  test("the Host's internal commandId prefix and lone surrogates are refused at the RPC boundary", async () => {
    const socket = await TestSocket.open(host.port, secret);
    const internal = await socket.request("orchestration.dispatch", {
      commandId: "suco:effect:1:1:0",
      command: { type: "thread.create", threadId: "internal", projectId: null, title: "", ...THREAD_DEFAULTS },
    });
    assert.equal(internal.type === "responseError" && internal.error.code, "invalid_params");
    const lone = await socket.request("orchestration.dispatch", {
      commandId: "lone",
      command: { type: "thread.create", threadId: "lone", projectId: null, title: "a\uD800", ...THREAD_DEFAULTS },
    });
    assert.equal(lone.type === "responseError" && lone.error.code, "invalid_params");
    socket.close();
  });
});

describe("session expiry", () => {
  test("a silent subscriber whose session expired is closed instead of receiving new events", async () => {
    const secret = newSecret();
    let now = Date.now();
    const host = await startHost({
      secret,
      databasePath: ":memory:",
      portBase: randomBase(),
      log: quiet,
      now: () => now,
    });
    after(() => host.close());

    const watcher = await TestSocket.open(host.port, secret, now);
    await watcher.snapshot();

    now += SESSION_TTL_MS - 1000; // the watcher's session has one second left
    const actor = await TestSocket.open(host.port, secret, now); // a fresh session, valid for another 12 hours
    now += 2000; // the watcher's session is now expired; it has sent nothing since subscribing
    await newThread(actor, "after-expiry");

    assert.equal((await watcher.closed).code, CloseCode.sessionExpired);
    assert.deepEqual(createdThreads(watcher.drain()), [], "no event reached the expired session");
    actor.close();
  });
});

describe("providers stream", () => {
  test("list, subscribe and refresh go through the registry; changes are pushed to watchers", async () => {
    const secret = newSecret();
    const adapter = new FakeAdapter({
      provider: "codex",
      status: { state: "not_logged_in", version: "1.0.0", message: "run codex login" },
    });
    const host = await startHost({
      secret,
      databasePath: ":memory:",
      portBase: randomBase(),
      log: quiet,
      adapters: () => [adapter],
      quotaIntervalMs: 0,
    });
    after(() => host.close());
    await host.providers.refresh("codex");

    const socket = await TestSocket.open(host.port, secret);
    const ping = await socket.request("host.ping", {});
    assert.ok(ping.type === "response" && JSON.stringify(ping.result) === "{}");
    const list = await socket.request("providers.list", {});
    assert.ok(list.type === "response");
    assert.equal((list.result as { status: { state: string } }[])[0]!.status.state, "not_logged_in");

    socket.send({ type: "subscribe", stream: "providers" });
    const initial = await socket.next();
    assert.ok(initial.type === "providers" && initial.snapshots[0]!.provider === "codex");

    const refreshed = await socket.request("providers.refresh", { provider: "codex" });
    assert.ok(refreshed.type === "response");
    const pushed = socket.drain().filter((m) => m.type === "providers");
    assert.ok(pushed.length >= 2, "checking, then the result");

    const unknown = await socket.request("providers.refresh", { provider: "claude" });
    assert.equal(unknown.type === "responseError" && unknown.error.code, "invalid_params");

    socket.send({ type: "subscribe", stream: "orchestration", afterSequence: 1 });
    const missing = await socket.next();
    assert.equal(missing.type === "error" && missing.error.code, "bad_message", "the old protocol is refused");
    socket.close();
  });

  test("disabling a provider refuses new turns/models/refresh; checkUpdates and update work over RPC", async () => {
    const secret = newSecret();
    let version = "0.175.0";
    const codex = new FakeAdapter({ provider: "codex", displayName: "Codex" });
    codex.detect = async () => ({
      state: "ready",
      version,
      executable: "/Users/me/.local/bin/codex",
      account: { label: null, plan: null, billing: "subscription" },
    });
    const host = await startHost({
      secret,
      databasePath: ":memory:",
      portBase: randomBase(),
      log: quiet,
      adapters: () => [codex],
      quotaIntervalMs: 0,
      updater: {
        check: async (_p, currentVersion) => ({
          latestVersion: "0.177.0",
          hasUpdate: currentVersion !== "0.177.0",
          canUpdate: true,
          installKind: "npm-prefix",
          reason: null,
          checkedAt: 100,
          error: null,
        }),
        runUpdate: async (_provider: string, tx: import("../runtimes/contract.ts").RuntimeTransaction) => {
          await tx.drain();
          version = "0.177.0";
        },
      },
    });
    after(() => host.close());
    await host.providers.refresh("codex");

    const socket = await TestSocket.open(host.port, secret);
    const checked = await socket.request("providers.checkUpdates", { provider: "codex" });
    assert.ok(checked.type === "response");
    assert.equal((checked.result as { update?: { hasUpdate?: boolean } }[])[0]?.update?.hasUpdate, true);

    const updated = await socket.request("providers.installRuntime", {
      provider: "codex",
      requestId: crypto.randomUUID(),
    });
    assert.equal(updated.type, "responseError", "non-desktop socket cannot install");
    // Ready provider: providers.refreshQuota refreshes quota cleanly without re-running full detect/discover.
    const quotaRes = await socket.request("providers.refreshQuota", { provider: "codex" });
    assert.ok(quotaRes.type === "response");
    assert.equal((quotaRes.result as { status: { state: string } }).status.state, "ready");

    // Unknown provider is refused by providers.refreshQuota.
    const unknownQuota = await socket.request("providers.refreshQuota", { provider: "unknown-agent" });
    assert.equal(unknownQuota.type, "responseError");

    // Disable codex via settings.update -> thread.create, providers.refresh, and providers.refreshQuota are refused.
    await dispatch(socket, { type: "settings.update", patch: { disabledProviders: ["codex"] } });
    const refusedCreate = await socket.request("orchestration.dispatch", {
      commandId: "cmd-disabled-create",
      command: {
        type: "thread.create",
        threadId: "t-dis",
        projectId: null,
        title: "test",
        model: { provider: "codex", model: "m", effort: null, speed: null, ultracode: false },
        permissionMode: "ask",
      },
    });
    assert.equal(refusedCreate.type, "responseError");
    assert.equal(refusedCreate.error.reason, "provider_disabled");
    assert.deepEqual(refusedCreate.error.reasonParams, { name: "Codex" });

    const refusedRefresh = await socket.request("providers.refresh", { provider: "codex" });
    assert.equal(refusedRefresh.type, "responseError");
    assert.equal(refusedRefresh.error.reason, "provider_disabled");
    assert.deepEqual(refusedRefresh.error.reasonParams, { name: "Codex" });

    const refusedRefreshQuota = await socket.request("providers.refreshQuota", { provider: "codex" });
    assert.equal(refusedRefreshQuota.type, "responseError");
    assert.equal(refusedRefreshQuota.error.reason, "provider_disabled");
    assert.deepEqual(refusedRefreshQuota.error.reasonParams, { name: "Codex" });

    // Re-enable -> thread.create succeeds.
    await dispatch(socket, { type: "settings.update", patch: { disabledProviders: [] } });
    await dispatch(socket, {
      type: "thread.create",
      threadId: "t-ok",
      projectId: null,
      title: "ok",
      model: { provider: "codex", model: "m", effort: null, speed: null, ultracode: false },
      permissionMode: "ask",
    });
    socket.close();
  });
});

describe("conversation over the wire", () => {
  test("a daemon turn outlives its client and another connection observes the running turn and its result", async (t) => {
    const secret = newSecret();
    const adapter = new FakeAdapter();
    const host = await startHost({
      mode: "daemon",
      secret,
      databasePath: ":memory:",

      log: quiet,
      adapters: () => [adapter],
      quotaIntervalMs: 0,
    });
    t.after(() => host.close());
    await host.providers.refresh("claude");
    const first = await TestSocket.open(host.port, secret);
    const threadId = "persist";
    await newThread(first, threadId);
    await dispatch(first, { type: "thread.sendMessage", threadId, messageId: "ask", text: "go" });
    await host.sessions.idle();
    const turn = host.orchestrator.readModel.activeTurn(threadId)!;
    assert.equal(turn.status, "running");
    first.close();
    await first.closed;
    const second = await TestSocket.connect(host.port, await wsTicket(host.port, await openSession(host.port, secret)));
    second.send({ type: "hello", ...SUPPORTED_PROTOCOLS, expectedEnvironmentId: host.environmentId });
    const welcome = await second.next();
    assert.ok(
      welcome.type === "welcome" && welcome.mode === "daemon" && welcome.hostInstanceId === host.hostInstanceId,
    );
    const snapshot = await second.request("orchestration.snapshot", {});
    assert.ok(snapshot.type === "response");
    assert.equal((snapshot.result as { activeTurns: { id: string }[] }).activeTurns[0]?.id, turn.id);
    adapter.sessions[0]!.reply("after disconnect");
    await host.sessions.idle();
    const page = await second.request("thread.history", { threadId, beforeOrdinal: null, limit: 10 });
    assert.ok(page.type === "response");
    assert.equal((page.result as { turns: { status: string }[] }).turns[0]?.status, "completed");
    assert.equal(adapter.sessions.length, 1);
    second.close();
  });

  test("a reconnect streams six complete unfinished replies across bounded live frames", async (t) => {
    const key = newSecret();
    const scratchRoot = makeTempDir("suco-live-resume-");
    const adapter = new FakeAdapter();
    const server = await startHost({
      secret: key,
      databasePath: ":memory:",
      portBase: randomBase(),
      log: quiet,
      adapters: () => [adapter],
      quotaIntervalMs: 0,
      scratchRoot,
    });
    t.after(async () => {
      await server.close();
      rmSync(scratchRoot, { recursive: true, force: true });
    });
    await server.providers.refresh("claude");
    const client = await TestSocket.open(server.port, key);
    t.after(() => client.close());
    const expected = new Map<string, string>();
    for (let i = 0; i < 6; i++) {
      const threadId = `live-${i}`;
      await newThread(client, threadId);
      await dispatch(client, { type: "thread.sendMessage", threadId, messageId: `m-${i}`, text: "hi" });
      await server.sessions.idle();
      const session = adapter.sessions[i]!;
      const text = threadId + "字".repeat(500_000);
      expected.set(threadId, text);
      session.emit({ type: "message.delta", turnId: session.turnId!, itemId: "reply", text });
    }
    const subscriber = await TestSocket.open(server.port, key);
    t.after(() => subscriber.close());
    subscriber.send({ type: "subscribe", stream: "live" });
    let parts = 0;
    for (;;) {
      const frame = await subscriber.next(5000);
      assert.ok(frame.type === "live");
      assert.ok(Buffer.byteLength(JSON.stringify(frame)) < MAX_FRAME_BYTES);
      parts++;
      for (const item of frame.items) {
        assert.equal(item.truncated, false);
        assert.equal(item.text, expected.get(item.threadId));
        expected.delete(item.threadId);
      }
      if (frame.final) break;
    }
    assert.ok(parts >= 2);
    assert.equal(expected.size, 0);
  });

  test("live deltas stream to watchers, history pages come back by RPC, unknown providers are refused", async () => {
    const secret = newSecret();
    const scratchRoot = makeTempDir("suco-ws-scratch-");
    const adapter = new FakeAdapter();
    const host = await startHost({
      secret,
      databasePath: ":memory:",
      portBase: randomBase(),
      log: quiet,
      adapters: () => [adapter],
      quotaIntervalMs: 0,
      scratchRoot,
    });
    after(async () => {
      await host.close();
      rmSync(scratchRoot, { recursive: true, force: true });
    });
    await host.providers.refresh("claude");

    const socket = await TestSocket.open(host.port, secret);
    socket.send({ type: "subscribe", stream: "live" });
    const initial = await socket.next();
    assert.deepEqual(initial, { type: "live", sessions: [], items: [], final: true });

    await newThread(socket, "w1");
    await dispatch(socket, { type: "thread.sendMessage", threadId: "w1", messageId: "wm1", text: "hi" });
    await host.sessions.idle();
    const session = adapter.sessions[0]!;
    // The reply's own item: streamed, then completed under the same id.
    session.emit({
      type: "message.delta",
      turnId: session.turnId!,
      itemId: `${session.turnId}:reply`,
      text: "partial",
    });
    session.reply("partial reply");

    const history = await socket.request("thread.history", { threadId: "w1", beforeOrdinal: null, limit: 10 });
    assert.ok(history.type === "response");
    const page = history.result as { items: { kind: string }[]; turns: { status: string }[] };
    assert.deepEqual(
      page.items.map((i) => i.kind),
      ["user_message", "assistant_message"],
    );
    assert.equal(page.turns[0]?.status, "completed");
    const deltas = socket.drain().filter((m) => m.type === "live.delta");
    assert.deepEqual(
      deltas.map((m) => m.type === "live.delta" && m.delta.text),
      ["partial"],
    );

    const missing = await socket.request("thread.history", { threadId: "nope", beforeOrdinal: null, limit: 10 });
    assert.equal(missing.type === "responseError" && missing.error.code, "invalid_params");

    const codex = { ...THREAD_DEFAULTS, model: { ...THREAD_DEFAULTS.model, provider: "codex" as const } };
    await dispatch(socket, { type: "thread.create", threadId: "w2", projectId: null, title: "", ...codex });
    const refused = await dispatch(socket, { type: "thread.sendMessage", threadId: "w2", messageId: "wm2", text: "x" });
    assert.equal(refused.type === "responseError" && refused.error.code, "invalid_params");

    const internal = await dispatch(socket, { type: "host.recover" } as unknown as Command);
    assert.equal(internal.type === "responseError" && internal.error.code, "invalid_params", "Host-only commands");
    socket.close();
  });
});

describe("large state and MCP sign-in over the wire", () => {
  test("a snapshot above the frame budget arrives in several frames; MCP sign-in ends on the live stream", async () => {
    const secret = newSecret();
    const scratchRoot = makeTempDir("suco-ws-big-");
    const adapter = new FakeAdapter();
    const host = await startHost({
      secret,
      databasePath: ":memory:",
      portBase: randomBase(),
      log: quiet,
      adapters: () => [adapter],
      quotaIntervalMs: 0,
      scratchRoot,
    });
    after(async () => {
      await host.close();
      rmSync(scratchRoot, { recursive: true, force: true });
    });
    await host.providers.refresh("claude");
    const socket = await TestSocket.open(host.port, secret);
    await newThread(socket, "big");
    await dispatch(socket, { type: "group.create", groupId: "g", name: "支付改版" });
    await dispatch(socket, { type: "thread.setGroup", threadId: "big", groupId: "g" });
    await dispatch(socket, { type: "thread.sendMessage", threadId: "big", messageId: "first", text: "run" });
    // 45 queued messages of 200 000 characters: about 9 MB, more than one frame may carry.
    const text = "x".repeat(MESSAGE_MAX_LENGTH);
    for (let i = 0; i < 45; i++) {
      await dispatch(socket, { type: "thread.sendMessage", threadId: "big", messageId: `q${i}`, text });
    }
    socket.drain();
    socket.send({ type: "subscribe", stream: "orchestration", cursor: null });
    const frames: HostMessage[] = [];
    for (;;) {
      const message = await socket.next();
      if (message.type !== "snapshot") continue;
      frames.push(message);
      if (message.final) break;
    }
    assert.ok(frames.length >= 2, `split into ${frames.length} frames`);
    const queued = frames.flatMap((f) => (f.type === "snapshot" ? f.snapshot.queue : []));
    assert.equal(queued.length, 45);
    assert.equal(frames.filter((f) => f.type === "snapshot" && f.final).length, 1);
    // The groups come in one of the frames, once, with the thread that is in one.
    const groups = frames.flatMap((f) => (f.type === "snapshot" ? f.snapshot.groups : []));
    assert.deepEqual(
      groups.map((g) => [g.id, g.name]),
      [["g", "支付改版"]],
    );
    const big = frames.flatMap((f) => (f.type === "snapshot" ? f.snapshot.threads : [])).find((t) => t.id === "big");
    assert.equal(big?.groupId, "g");
    const workspaces = frames.flatMap((f) => (f.type === "snapshot" ? f.snapshot.workspaces : []));
    assert.deepEqual(
      workspaces.map((w) => w.id),
      [big?.workspaceId],
    );

    socket.send({ type: "subscribe", stream: "live" });
    await socket.next();
    const login = await socket.request("mcp.login", { threadId: "big", server: "linear" });
    assert.ok(login.type === "response");
    assert.deepEqual(login.result, { authorizationUrl: "https://auth.example/linear", callbackExpected: true });
    const done = await socket.request("mcp.submitCallback", {
      threadId: "big",
      server: "linear",
      callbackUrl: "http://localhost/cb?code=1",
    });
    assert.ok(done.type === "response");
    const pushed = socket.drain().filter((m) => m.type === "live.mcpLogin");
    assert.deepEqual(
      pushed.map((m) => m.type === "live.mcpLogin" && m.result),
      [{ threadId: "big", server: "linear", success: true, error: null }],
    );
    socket.close();
  });

  test("M8: WS broadcasts authoritative transient turnDeliveries on deliverable items & turn.completed without persisting to SQLite events or counting captures", async () => {
    const secret = newSecret();
    const scratchRoot = makeTempDir("suco-ws-deliveries-");
    const adapter = new FakeAdapter();
    const host = await startHost({
      secret,
      databasePath: ":memory:",
      portBase: randomBase(),
      log: quiet,
      adapters: () => [adapter],
      quotaIntervalMs: 0,
      scratchRoot,
    });
    after(async () => {
      await host.close();
      rmSync(scratchRoot, { recursive: true, force: true });
    });
    await host.providers.refresh("claude");

    const watcher = await TestSocket.open(host.port, secret);
    await watcher.snapshot();

    const png = Buffer.from(
      "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082",
      "hex",
    );
    const dispatchInternal = (command: Command) =>
      host.orchestrator.dispatch({ commandId: `m8-${randomUUID()}`, command });
    dispatchInternal({ type: "thread.create", threadId: "m8-t", projectId: null, title: "M8", ...THREAD_DEFAULTS });
    dispatchInternal({ type: "thread.sendMessage", threadId: "m8-t", messageId: "m8-msg", text: "generate" });
    await host.sessions.idle();
    const turnId = host.orchestrator.readModel.activeTurn("m8-t")!.id;

    const collectEvents = async (predicate: (ev: { type: string; payload: Record<string, unknown> }) => boolean) => {
      const seen: Array<{ type: string; payload: Record<string, unknown> }> = [];
      for (;;) {
        const msg = await watcher.next(5000);
        if (msg.type !== "eventBatch") continue;
        for (const raw of msg.events) {
          const ev = raw as { type: string; payload: Record<string, unknown> };
          seen.push(ev);
          if (predicate(ev)) return seen;
        }
      }
    };

    // 1. Capture tool_call (role='capture') must NOT trigger turnDeliveries.
    const captureRef = host.orchestrator.resources.saveImageSync(
      { threadId: "m8-t", turnId },
      "capture-shot",
      png,
      "capture",
    )!;
    dispatchInternal({
      type: "item.record",
      threadId: "m8-t",
      turnId,
      itemId: "tool-capture",
      content: {
        kind: "tool_call",
        tool: { kind: "mcp", server: "cua", tool: "screenshot", input: {} },
        status: "completed",
        output: null,
        resources: [captureRef],
      },
    });
    const captureEvents = await collectEvents(
      (ev) => ev.type === "item.recorded" && (ev.payload.item as { id?: string }).id === "tool-capture",
    );
    const captureEv = captureEvents.find(
      (ev) => ev.type === "item.recorded" && (ev.payload.item as { id?: string }).id === "tool-capture",
    )!;
    assert.equal(captureEv.payload.turnDeliveries, undefined);

    // 2. Native deliverable tool_call (role='deliverable') triggers authoritative turnDeliveries (total: 1).
    const nativeGenRef = host.orchestrator.resources.saveImageSync(
      { threadId: "m8-t", turnId },
      "native-gen",
      png,
      "deliverable",
    )!;
    dispatchInternal({
      type: "item.record",
      threadId: "m8-t",
      turnId,
      itemId: "tool-deliverable",
      content: {
        kind: "tool_call",
        tool: { kind: "other", name: "image_generation", category: "image", input: {} },
        status: "completed",
        output: null,
        resources: [nativeGenRef],
      },
    });
    const genEvents = await collectEvents(
      (ev) => ev.type === "item.recorded" && (ev.payload.item as { id?: string }).id === "tool-deliverable",
    );
    const genEv = genEvents.find(
      (ev) => ev.type === "item.recorded" && (ev.payload.item as { id?: string }).id === "tool-deliverable",
    )!;
    const genDeliveries = genEv.payload.turnDeliveries as { items: Array<{ artifactId: string }>; total: number };
    assert.equal(genDeliveries.total, 1);
    assert.deepEqual(
      genDeliveries.items.map((d) => d.artifactId),
      [nativeGenRef.artifactId],
    );

    // 3. Publish 64 more distinct deliverables (total 65) and revise the 65th -> authoritative total stays 65 (capped items: 64).
    let lastArtId = "";
    let lastRevId = "";
    for (let i = 0; i < 64; i++) {
      const upload = host.orchestrator.resources.stageArtifact(Buffer.from(`v1-${i}`), "agent");
      const ref = host.orchestrator.resources.publish(
        {
          commandId: `pub-${i}-${randomUUID()}`,
          threadId: "m8-t",
          turnId,
          title: `Art-${i}`,
          kind: "file",
          draft: { entryPath: "a.txt", entries: [{ path: "a.txt", mime: "text/plain", upload }] },
        },
        host.orchestrator.identity("agent", { i }),
        "agent",
        undefined,
        "deliverable",
        "deliver",
      );
      lastArtId = ref.artifactId;
      lastRevId = ref.revisionId;
    }
    const revUpload = host.orchestrator.resources.stageArtifact(Buffer.from("v2-65"), "agent");
    const revised65 = host.orchestrator.resources.publish(
      {
        commandId: `rev-65-${randomUUID()}`,
        artifactId: lastArtId,
        expectedHeadRevisionId: lastRevId,
        sourceTurnId: turnId,
        draft: { entryPath: "a.txt", entries: [{ path: "a.txt", mime: "text/plain", upload: revUpload }] },
      },
      host.orchestrator.identity("agent", { revise: 65 }),
      "agent",
      undefined,
      "deliverable",
      "deliver",
    );
    const revEvents = await collectEvents(
      (ev) =>
        ev.type === "item.recorded" &&
        (ev.payload.item as { kind?: string; resources?: Array<{ revisionId?: string }> }).kind ===
          "artifact_delivery" &&
        (ev.payload.item as { resources?: Array<{ revisionId?: string }> }).resources?.[0]?.revisionId ===
          revised65.revisionId,
    );
    const revEv = revEvents.at(-1)!;
    const revDeliveries = revEv.payload.turnDeliveries as { items: unknown[]; total: number };
    assert.equal(revDeliveries.items.length, 64);
    assert.equal(revDeliveries.total, 65);

    // 4. turn.completed also carries authoritative turnDeliveries (64 items, total: 65).
    adapter.sessions[0]!.reply("all done");
    const completedEvents = await collectEvents((ev) => ev.type === "turn.completed" && ev.payload.turnId === turnId);
    const completedEv = completedEvents.find((ev) => ev.type === "turn.completed" && ev.payload.turnId === turnId)!;
    const completedDeliveries = completedEv.payload.turnDeliveries as { items: unknown[]; total: number };
    assert.equal(completedDeliveries.items.length, 64);
    assert.equal(completedDeliveries.total, 65);

    // 5. SQLite events table MUST never persist transient turnDeliveries.
    const persisted = host.orchestrator.events
      .readAfter(0, 1000)
      .filter((ev) => ev.type === "item.recorded" || ev.type === "turn.completed");
    assert.ok(persisted.length > 0);
    for (const ev of persisted) {
      assert.equal(
        "turnDeliveries" in ev.payload,
        false,
        `event ${ev.sequence} (${ev.type}) must not persist turnDeliveries`,
      );
    }
    watcher.close();
  });
});
