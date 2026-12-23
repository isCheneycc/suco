import assert from "node:assert/strict";
import { realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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
  SUPPORTED_PROTOCOLS,
  ATTACHMENT_MAX_BYTES,
  MAX_CLIENT_FRAME_BYTES,
  MAX_FRAME_BYTES,
} from "@suco/protocol";
import { isValidPrecompiledUiEntry } from "@suco/shared";
import { makeTempDir } from "../temp.ts";
import { FakeAdapter } from "../harnesses/fake/adapter.ts";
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

    socket.send({ type: "hello", minProtocolVersion: 47, maxProtocolVersion: 47 });
    const refusal = await socket.next();
    assert.equal(refusal.type === "error" && refusal.error.code, "host_too_old");
    assert.equal((await socket.closed).code, CloseCode.protocolMismatch);
  });

  test("a client outside the range or on another environment cannot replay commands", async () => {
    for (const [hello, code, close] of [
      [{ minProtocolVersion: 19, maxProtocolVersion: 21 }, "client_too_old", CloseCode.protocolMismatch],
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
      minProtocolVersion: 20,
      maxProtocolVersion: 46,
      expectedEnvironmentId: host.environmentId,
      clientPlatform: "desktop",
    });
    assert.deepEqual(await socket.next(), {
      type: "welcome",
      protocolVersion: 46,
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

  test("snapshot request returns the read model", async () => {
    const socket = await TestSocket.open(host.port, secret);
    const res = await socket.request("orchestration.snapshot", {});
    assert.ok(res.type === "response");
    assert.ok(!("sequence" in (res.result as object)));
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
    assert.match(refusedCreate.error.message, /Codex 已在设置中停用/);

    const refusedRefresh = await socket.request("providers.refresh", { provider: "codex" });
    assert.equal(refusedRefresh.type, "responseError");
    assert.equal(refusedRefresh.error.reason, "provider_disabled");
    assert.deepEqual(refusedRefresh.error.reasonParams, { name: "Codex" });
    assert.match(refusedRefresh.error.message, /Codex 已在设置中停用/);

    const refusedRefreshQuota = await socket.request("providers.refreshQuota", { provider: "codex" });
    assert.equal(refusedRefreshQuota.type, "responseError");
    assert.equal(refusedRefreshQuota.error.reason, "provider_disabled");
    assert.deepEqual(refusedRefreshQuota.error.reasonParams, { name: "Codex" });
    assert.match(refusedRefreshQuota.error.message, /Codex 已在设置中停用/);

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

  test("Stage 5.1: streaming assistant_message with suco-ui canvas pushes transient live.ui updates and cleans up on item.recorded without SQLite persistence", async () => {
    const secret = newSecret();
    const scratchRoot = makeTempDir("suco-ws-live-ui-");
    const adapter = new FakeAdapter({ provider: "codex" });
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
    await host.providers.refresh("codex");

    const socket = await TestSocket.open(host.port, secret);
    await socket.snapshot();
    socket.send({ type: "subscribe", stream: "live" });
    const initialLive = await socket.next();
    assert.deepEqual(initialLive, { type: "live", sessions: [], items: [], final: true });

    const codexThread = { ...THREAD_DEFAULTS, model: { ...THREAD_DEFAULTS.model, provider: "codex" as const } };
    await dispatch(socket, {
      type: "thread.create",
      threadId: "t-live-ui",
      projectId: null,
      title: "LiveUI",
      ...codexThread,
    });
    await dispatch(socket, {
      type: "thread.sendMessage",
      threadId: "t-live-ui",
      messageId: "m-1",
      text: "draw canvas",
    });
    await host.sessions.idle();
    socket.drain();

    const session = adapter.sessions[0]!;
    const itemId = `${session.turnId}:reply`;
    const part1 =
      'Vector preview:\n```suco-ui\n{"version":1,"title":"Box","root":{"type":"canvas","width":240,"height":120,"primitives":[{"kind":"rect","x":10,"y":10,"width":80,"height":40,"fill":"#2563EB"}';
    const part2 = ',{"kind":"text","x":50,"y":30,"content":"Ready"}]},"fallbackText":"Vector box diagram"}\n```';

    // Chunk 1: unclosed suco-ui fence triggers leading partial live.ui push.
    session.emit({ type: "message.delta", turnId: session.turnId!, itemId, text: part1 });

    let firstLiveUi: Extract<HostMessage, { type: "live.ui" }> | undefined;
    for (let i = 0; i < 10 && !firstLiveUi; i++) {
      const msg = await socket.next();
      if (msg.type === "live.ui") firstLiveUi = msg;
    }
    assert.ok(firstLiveUi, "expected partial live.ui frame");
    assert.equal(firstLiveUi.ui.threadId, "t-live-ui");
    assert.equal(firstLiveUi.ui.itemId.endsWith(`:${itemId}`), true);
    assert.equal(firstLiveUi.ui.entries.length, 1);
    assert.equal(firstLiveUi.ui.entries[0]!.partial, true);
    assert.equal(isValidPrecompiledUiEntry(firstLiveUi.ui.entries[0]), true);

    // Chunk 2: closing fence arrives; after throttle window (~120ms) non-partial live.ui is pushed.
    session.emit({ type: "message.delta", turnId: session.turnId!, itemId, text: part2 });
    let closedLiveUi: Extract<HostMessage, { type: "live.ui" }> | undefined;
    for (let i = 0; i < 10 && !closedLiveUi; i++) {
      const msg = await socket.next();
      if (msg.type === "live.ui") closedLiveUi = msg;
    }
    assert.ok(closedLiveUi, "expected closed live.ui frame");
    assert.equal(closedLiveUi.ui.itemId, firstLiveUi.ui.itemId);
    assert.equal(closedLiveUi.ui.entries.length, 1);
    assert.equal(closedLiveUi.ui.entries[0]!.partial, undefined);
    assert.equal(isValidPrecompiledUiEntry(closedLiveUi.ui.entries[0]), true);

    // Finalize reply -> item.recorded carries final precompiledUi and SQLite remains clean.
    session.reply(part1 + part2);
    await host.sessions.idle();
    let recordedItemId: string | undefined;
    for (let i = 0; i < 10 && !recordedItemId; i++) {
      const msg = await socket.next();
      if (msg.type !== "eventBatch") continue;
      for (const ev of msg.events) {
        const typed = ev as {
          type?: string;
          payload?: { item?: { id: string; kind: string; precompiledUi?: unknown[] } };
        };
        if (typed.type === "item.recorded" && typed.payload?.item?.kind === "assistant_message") {
          recordedItemId = typed.payload.item.id;
          assert.equal(typed.payload.item.precompiledUi?.length, 1);
        }
      }
    }
    assert.equal(recordedItemId, firstLiveUi.ui.itemId);

    const itemRows = host.db.prepare("SELECT content FROM items WHERE thread_id = ?").all("t-live-ui") as Array<{
      content: string;
    }>;
    assert.ok(itemRows.length >= 2);
    for (const row of itemRows) {
      assert.equal(row.content.includes("precompiledUi"), false);
      assert.equal(row.content.includes("live.ui"), false);
    }

    socket.close();
  });

  test("Stage 5b-1 (M3): reconnect hydrates exact partial/multi-fence indices after offline deltas, late subscribers receive cached partial immediately, and truncated snapshots do not emit misaligned live.ui", async () => {
    const secret = newSecret();
    const scratchRoot = makeTempDir("suco-ws-m3-");
    const adapter = new FakeAdapter({ provider: "codex" });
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
    await host.providers.refresh("codex");

    // Helper: connect a live subscriber socket.
    const openLiveSocket = async () => {
      const sock = await TestSocket.open(host.port, secret);
      sock.send({ type: "subscribe", stream: "live" });
      return sock;
    };

    const s1 = await openLiveSocket();
    assert.deepEqual(await s1.next(), { type: "live", sessions: [], items: [], final: true });

    const codexThread = { ...THREAD_DEFAULTS, model: { ...THREAD_DEFAULTS.model, provider: "codex" as const } };
    await dispatch(s1, { type: "thread.create", threadId: "t-m3", projectId: null, title: "M3", ...codexThread });
    await dispatch(s1, { type: "thread.sendMessage", threadId: "t-m3", messageId: "m-1", text: "stream" });
    await host.sessions.idle();
    s1.drain();

    const session = adapter.sessions[0]!;
    const itemId = `${session.turnId}:reply`;

    // 1. Stream initial chunk while s1 is online -> s1 receives partial "Total: 12".
    session.emit({
      type: "message.delta",
      turnId: session.turnId!,
      itemId,
      text: '```suco-ui\n{"root":{"type":"text","content":"Total: 12',
    });
    let liveUi1: Extract<HostMessage, { type: "live.ui" }> | undefined;
    for (let i = 0; i < 10 && !liveUi1; i++) {
      const msg = await s1.next();
      if (msg.type === "live.ui") liveUi1 = msg;
    }
    assert.ok(liveUi1);
    assert.equal((liveUi1.ui.entries[0]!.result as { searchText: string }).searchText, "Total: 12");

    // 2. Disconnect last live watcher (s1) -> clears Host streamUi buffer; emit delta "34" offline!
    s1.close();
    await s1.closed;
    session.emit({ type: "message.delta", turnId: session.turnId!, itemId, text: "34" });

    // 3. Reconnect s2 -> receives `live` final snapshot FOLLOWED immediately by hydrated `live.ui` ("Total: 1234")!
    const s2 = await openLiveSocket();
    const s2Frame1 = await s2.next();
    assert.equal(s2Frame1.type, "live");
    assert.equal(s2Frame1.final, true);
    const s2Hydrated = await s2.next();
    assert.equal(s2Hydrated.type, "live.ui");
    if (s2Hydrated.type === "live.ui") {
      assert.equal(s2Hydrated.ui.entries.length, 1);
      assert.equal(s2Hydrated.ui.entries[0]!.partial, true);
      assert.equal((s2Hydrated.ui.entries[0]!.result as { searchText: string }).searchText, "Total: 1234");
    }

    // 4. Subsequent delta "5" appends onto authoritative snapshot -> exact "Total: 12345" (never "Total: 125")!
    session.emit({ type: "message.delta", turnId: session.turnId!, itemId, text: '5"}}' });
    let liveUiExact: Extract<HostMessage, { type: "live.ui" }> | undefined;
    for (let i = 0; i < 10 && !liveUiExact; i++) {
      const msg = await s2.next();
      if (msg.type === "live.ui") liveUiExact = msg;
    }
    assert.ok(liveUiExact);
    assert.equal((liveUiExact.ui.entries[0]!.result as { searchText: string }).searchText, "Total: 12345");

    // 5. Late second subscriber s3 while s2 is online -> immediately receives cached partial while s2 gets no duplicate!
    s2.drain();
    const s3 = await openLiveSocket();
    const s3Live = await s3.next();
    assert.equal(s3Live.type, "live");
    const s3Hydrated = await s3.next();
    assert.equal(s3Hydrated.type, "live.ui");
    if (s3Hydrated.type === "live.ui") {
      assert.equal((s3Hydrated.ui.entries[0]!.result as { searchText: string }).searchText, "Total: 12345");
    }
    assert.equal(s2.drain().filter((m) => m.type === "live.ui").length, 0);

    // 6. Disconnect BOTH s2 and s3; offline close fence 0 and open fence 1 -> reconnect s4 gets exact indices [0, 1]!
    s2.close();
    s3.close();
    await Promise.all([s2.closed, s3.closed]);
    session.emit({
      type: "message.delta",
      turnId: session.turnId!,
      itemId,
      text: '\n```\n```suco-ui\n{"root":{"type":"text","content":"Second',
    });

    const s4 = await openLiveSocket();
    const s4Live = await s4.next();
    assert.equal(s4Live.type, "live");
    const s4Hydrated = await s4.next();
    assert.equal(s4Hydrated.type, "live.ui");
    if (s4Hydrated.type === "live.ui") {
      assert.equal(s4Hydrated.ui.entries.length, 2);
      assert.equal(s4Hydrated.ui.entries[0]!.index, 0);
      assert.equal(s4Hydrated.ui.entries[0]!.partial, undefined);
      assert.equal(s4Hydrated.ui.entries[1]!.index, 1);
      assert.equal(s4Hydrated.ui.entries[1]!.partial, true);
    }

    // 7. Disconnect s4; push >64 KiB offline so LiveItem becomes truncated: true -> reconnect s5 must NOT receive misaligned live.ui!
    s4.close();
    await s4.closed;
    session.emit({
      type: "message.delta",
      turnId: session.turnId!,
      itemId,
      text: `"}}\n\`\`\`\n${"x".repeat(70 * 1024)}\n\`\`\`suco-ui\n{"root":{"type":"text","content":"AfterTrunc"`,
    });

    const s5 = await openLiveSocket();
    const s5Live = await s5.next();
    assert.equal(s5Live.type, "live");
    if (s5Live.type === "live") {
      assert.equal(s5Live.items[0]?.truncated, true);
    }
    // Subsequent delta after truncated reconnect must NOT emit live.ui either.
    session.emit({ type: "message.delta", turnId: session.turnId!, itemId, text: "}}" });
    const s5Delta = await s5.next();
    assert.equal(s5Delta.type, "live.delta");
    // Finalize turn to ensure no lingering live.ui arrives.
    session.reply("done");
    await host.sessions.idle();
    assert.equal(s5.drain().filter((m) => m.type === "live.ui").length, 0);

    s5.close();
  });

  test("Stage 5c-1 (M3-R2): dirty syncSnapshot revokes stale Secret before setting watchesLive and avoids duplicate frames on valid dirty updates", async () => {
    const secret = newSecret();
    const scratchRoot = makeTempDir("suco-ws-stage5c1-");
    const adapter = new FakeAdapter({ provider: "codex" });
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
    await host.providers.refresh("codex");

    const openLiveSocket = async () => {
      const sock = await TestSocket.open(host.port, secret);
      sock.send({ type: "subscribe", stream: "live" });
      return sock;
    };

    const s1 = await openLiveSocket();
    assert.deepEqual(await s1.next(), { type: "live", sessions: [], items: [], final: true });

    const codexThread = { ...THREAD_DEFAULTS, model: { ...THREAD_DEFAULTS.model, provider: "codex" as const } };
    await dispatch(s1, { type: "thread.create", threadId: "t-5c1", projectId: null, title: "5c1", ...codexThread });
    await dispatch(s1, { type: "thread.sendMessage", threadId: "t-5c1", messageId: "m-1", text: "stream" });
    await host.sessions.idle();
    s1.drain();

    const session = adapter.sessions[0]!;
    const itemId = `${session.turnId}:dirty-secret`;
    const observedFirstFlags: Array<boolean | undefined> = [];
    const unsubLive = host.sessions.onLive((msg) => {
      if (msg.type === "live.delta" && msg.delta.itemId.endsWith(itemId)) {
        observedFirstFlags.push(msg.isFirstDelta);
      }
    });
    after(() => unsubLive());

    // 1. t=0ms: Emit "Secret" -> s1 receives live.ui with "Secret" (leading edge).
    // Also verify wire `live.delta` has NO internal `isFirstDelta` field (protocol v46 untouched).
    session.emit({
      type: "message.delta",
      turnId: session.turnId!,
      itemId,
      text: '```suco-ui\n{"root":{"type":"text","content":"Secret"',
    });
    let gotDelta: Extract<HostMessage, { type: "live.delta" }> | undefined;
    let gotSecretUi: Extract<HostMessage, { type: "live.ui" }> | undefined;
    for (let i = 0; i < 10 && (!gotDelta || !gotSecretUi); i++) {
      const msg = await s1.next();
      if (msg.type === "live.delta") gotDelta = msg;
      if (msg.type === "live.ui") gotSecretUi = msg;
    }
    assert.ok(gotDelta);
    assert.equal("isFirstDelta" in gotDelta, false, "internal isFirstDelta must never leak onto WS wire");
    assert.ok(gotSecretUi);
    assert.equal((gotSecretUi.ui.entries[0]!.result as { searchText: string }).searchText, "Secret");

    // 2. Immediately (within 100ms throttle window -> dirty=true): emit `,"visibleWhen":` AND connect s2!
    s1.drain();
    session.emit({
      type: "message.delta",
      turnId: session.turnId!,
      itemId,
      text: ',"visibleWhen":',
    });
    assert.deepEqual(observedFirstFlags, [true, false]);

    const s2 = await openLiveSocket();
    const s2Live = await s2.next();
    assert.equal(s2Live.type, "live");
    assert.equal(s2Live.final, true);

    // s1 (existing subscriber) MUST receive explicit revocation `entries: []` exactly once!
    let s1Revoke: Extract<HostMessage, { type: "live.ui" }> | undefined;
    for (let i = 0; i < 10 && !s1Revoke; i++) {
      const msg = await s1.next();
      if (msg.type === "live.ui") s1Revoke = msg;
    }
    assert.ok(s1Revoke);
    assert.deepEqual(s1Revoke.ui.entries, []);

    // Wait past 100ms throttle window and confirm s2 NEVER received stale "Secret" and s1 received no duplicate revocation.
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(s2.drain().filter((m) => m.type === "live.ui").length, 0, "s2 must never receive stale Secret");
    assert.equal(s1.drain().filter((m) => m.type === "live.ui").length, 0, "s1 must not receive duplicate revocation");

    // 3. Valid dirty update: item2 emits "Step 1", then immediately " -> 2" while s3 connects!
    // s1 & s2 must each get 1 flushed broadcast of "Step 1 -> 2", and s3 must get 1 unicast of "Step 1 -> 2" (zero duplicates!).
    const item2 = `${session.turnId}:dirty-update`;
    session.emit({
      type: "message.delta",
      turnId: session.turnId!,
      itemId: item2,
      text: '```suco-ui\n{"root":{"type":"text","content":"Step 1',
    });
    for (const sock of [s1, s2]) {
      let seen = false;
      for (let i = 0; i < 10 && !seen; i++) {
        const msg = await sock.next();
        if (msg.type === "live.ui") seen = true;
      }
      assert.equal(seen, true);
      sock.drain();
    }

    session.emit({
      type: "message.delta",
      turnId: session.turnId!,
      itemId: item2,
      text: ' -> 2"}}',
    });
    const s3 = await openLiveSocket();
    const s3Live = await s3.next();
    assert.equal(s3Live.type, "live");
    const s3Hydrated = await s3.next();
    assert.equal(s3Hydrated.type, "live.ui");
    if (s3Hydrated.type === "live.ui") {
      assert.equal((s3Hydrated.ui.entries[0]!.result as { searchText: string }).searchText, "Step 1 -> 2");
    }

    await new Promise((r) => setTimeout(r, 150));
    const s1Updates = s1.drain().filter((m): m is Extract<HostMessage, { type: "live.ui" }> => m.type === "live.ui");
    const s2Updates = s2.drain().filter((m): m is Extract<HostMessage, { type: "live.ui" }> => m.type === "live.ui");
    const s3Extra = s3.drain().filter((m): m is Extract<HostMessage, { type: "live.ui" }> => m.type === "live.ui");
    assert.equal(s1Updates.length, 1, "existing watcher s1 must receive exactly 1 flushed update");
    assert.equal(s2Updates.length, 1, "existing watcher s2 must receive exactly 1 flushed update");
    assert.equal(s3Extra.length, 0, "newly subscribed watcher s3 must receive zero duplicate frames");
    assert.equal((s1Updates[0]!.ui.entries[0]!.result as { searchText: string }).searchText, "Step 1 -> 2");

    session.reply("done");
    await host.sessions.idle();
    s1.close();
    s2.close();
    s3.close();
  });

  test("Stage 5c-3 (S1-R3): 33-item hydration skips unicasting items evicted mid-batch so no un-revocable partial leaks to new subscriber", async () => {
    const secret = newSecret();
    const scratchRoot = makeTempDir("suco-ws-stage5c3-");
    const adapter = new FakeAdapter({ provider: "codex" });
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
    await host.providers.refresh("codex");

    const openLiveSocket = async () => {
      const sock = await TestSocket.open(host.port, secret);
      sock.send({ type: "subscribe", stream: "live" });
      return sock;
    };

    // Start a turn on one socket, then disconnect so 33 streaming assistant items accumulate offline.
    const setupSock = await openLiveSocket();
    assert.deepEqual(await setupSock.next(), { type: "live", sessions: [], items: [], final: true });
    const codexThread = { ...THREAD_DEFAULTS, model: { ...THREAD_DEFAULTS.model, provider: "codex" as const } };
    await dispatch(setupSock, {
      type: "thread.create",
      threadId: "t-5c3",
      projectId: null,
      title: "5c3",
      ...codexThread,
    });
    await dispatch(setupSock, { type: "thread.sendMessage", threadId: "t-5c3", messageId: "m-1", text: "many" });
    await host.sessions.idle();
    setupSock.close();
    await setupSock.closed;

    const session = adapter.sessions[0]!;
    for (let i = 1; i <= 33; i++) {
      session.emit({
        type: "message.delta",
        turnId: session.turnId!,
        itemId: `${session.turnId}:bulk-${i}`,
        text: `\`\`\`suco-ui\n{"root":{"type":"text","content":"Item-${i}`,
      });
    }

    // New subscriber receives `live` snapshot frames followed ONLY by the 32 surviving LRU items (#2..#33), never evicted #1!
    const sNew = await openLiveSocket();
    let sawFinalLive = false;
    while (!sawFinalLive) {
      const frame = await sNew.next();
      assert.equal(frame.type, "live");
      if (frame.type === "live" && frame.final) sawFinalLive = true;
    }

    const hydratedIds: string[] = [];
    for (let i = 0; i < 32; i++) {
      const msg = await sNew.next();
      assert.equal(msg.type, "live.ui");
      if (msg.type === "live.ui") hydratedIds.push(msg.ui.itemId);
    }
    assert.equal(hydratedIds.length, 32);
    assert.equal(
      hydratedIds.some((id) => id.endsWith(":bulk-1")),
      false,
      "evicted item #1 must not be unicast to new subscriber",
    );
    assert.equal(
      hydratedIds.some((id) => id.endsWith(":bulk-33")),
      true,
      "newest item #33 must be unicast to new subscriber",
    );

    session.reply("done");
    await host.sessions.idle();
    sNew.close();
  });
});
