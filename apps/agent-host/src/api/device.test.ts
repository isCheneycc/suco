import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import {
  type ResourceRef,
  type WorkspaceFileRef,
  LocalResourceResolution,
  WS_TICKET_PATH,
  ArtifactUpload,
  ArtifactRef,
  UserInputRef,
  RESOURCES_PATH,
  CloseCode,
  type HostMessage,
  PAIR_PATH,
  requestTarget,
  RpcMethods,
  type Scope,
  SESSION_PATH,
  SessionResponse,
  SUPPORTED_PROTOCOLS,
} from "@suco/protocol";
import { AntigravityAdapter } from "../harnesses/antigravity/adapter.ts";
import { FakeAdapter } from "../harnesses/fake/adapter.ts";
import { type RunningHost, startHost } from "../host.ts";
import { makeTempDir } from "../temp.ts";
import { deferred, THREAD_DEFAULTS } from "../testing/fixtures.ts";
import { bootstrapToken, newSecret, openSession, TestSocket, wsTicket } from "../testing/hostClient.ts";
import { MAX_PAIR_ATTEMPTS, SESSION_TTL_MS } from "./auth.ts";
import { CURSOR_TTL_MS } from "./view.ts";

const sha = (value: string) => createHash("sha256").update(value).digest("hex");
async function setup(t: TestContext, databasePath = ":memory:", replayLimit?: number, adapter = new FakeAdapter()) {
  const secret = newSecret();
  let now = Date.now();
  const host = await startHost({
    secret,
    replayLimit,
    databasePath,
    mode: "daemon",
    portBase: 0,
    now: () => now,
    adapters: () => [adapter],
    quotaIntervalMs: 0,
    log: () => {},
  });
  t.after(() => host.close());
  const admin = await TestSocket.open(host.port, secret, now);
  const issue = async (scopes: Scope[], ttlMs = 60_000) => {
    const result = await admin.request("auth.createPairing", { subjectId: "person", scopes, ttlMs });
    assert.ok(result.type === "response");
    return RpcMethods["auth.createPairing"].result.parse(result.result).pairingCode;
  };
  const post = (code: string) =>
    fetch(`http://127.0.0.1:${host.port}${PAIR_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ pairingCode: code, deviceId: "phone", deviceName: "Phone" }),
    });
  const pair = async (scopes: Scope[]) => {
    const response = await post(await issue(scopes));
    assert.equal(response.status, 200);
    return SessionResponse.parse(await response.json());
  };
  const device = async (scopes: Scope[]) => {
    const session = await pair(scopes);
    const socket = await TestSocket.resume(host.port, session.sessionToken);
    return { socket, session };
  };
  return {
    admin,
    secret,
    adapter,
    host,
    issue,
    post,
    pair,
    device,
    now: () => now,
    tick: (ms: number) => {
      now += ms;
    },
  };
}

const dispatch = (socket: TestSocket, command: unknown) =>
  socket.request("orchestration.dispatch", { commandId: randomUUID(), command });
const create = { type: "thread.create", threadId: "t", projectId: null, title: "test", ...THREAD_DEFAULTS };
const send = { type: "thread.sendMessage", threadId: "t", messageId: "m", text: "hi" };
const settings = { type: "settings.update", patch: { editor: "zed" } };
const forbidden = (message: HostMessage) =>
  assert.equal(message.type === "responseError" && message.error.code, "forbidden");
async function imageStatus(host: RunningHost, token: string, id: import("@suco/protocol").ResourceRef) {
  const res = await fetch(
    `http://127.0.0.1:${host.port}${RESOURCES_PATH}/content?target=${encodeURIComponent(JSON.stringify({ ref: id, purpose: "image" }))}`,
    { headers: { authorization: "Bearer " + token } },
  );
  await res.arrayBuffer();
  return res.status;
}
const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

test("pair grants are single use, throttled by grant, expire, and store only credential digests", async (t) => {
  const { host, issue, post, tick, admin } = await setup(t);
  const locked = await issue(["read"]);
  for (let i = 0; i < MAX_PAIR_ATTEMPTS; i++) assert.equal((await post(locked + "x")).status, 401);
  assert.equal((await post(locked)).status, 401);
  const short = await issue(["read"], 100);
  tick(100);
  assert.equal((await post(short)).status, 401);
  const code = await issue(["read", "approve"]);
  const attempts = await Promise.all([post(code), post(code)]);
  assert.deepEqual(attempts.map((r) => r.status).toSorted(), [200, 401]);
  const grant = SessionResponse.parse(await attempts.find((r) => r.ok)!.json());
  assert.equal(grant.environmentId, host.environmentId);
  assert.deepEqual(grant.scopes, ["read", "approve"]);
  assert.equal(grant.authVersion, 1);
  const row = host.db.prepare("SELECT * FROM device_sessions WHERE session_id=?").get(grant.sessionId)!;
  assert.equal(row.token_hash, sha(grant.sessionToken));
  assert.equal(row.attachment_token_hash, sha(grant.sessionId));
  const pairing = host.db.prepare("SELECT * FROM pairing_codes WHERE pairing_id=?").get(code.split(".")[0]!)!;
  assert.equal(pairing.code_hash, sha(code));
  const list = await admin.request("auth.listSessions", {});
  assert.ok(list.type === "response");
  assert.equal(
    RpcMethods["auth.listSessions"].result.parse(list.result).find((s) => s.sessionId === grant.sessionId)?.deviceId,
    "phone",
  );
  for (const secret of [code, grant.sessionToken]) assert.ok(!JSON.stringify([row, pairing, list]).includes(secret));
  assert.ok(!JSON.stringify(list).includes(sha(grant.sessionToken)));
});

test("paired session and encrypted checkpoint survive a daemon restart with a different bootstrap proof", async (t) => {
  const dir = makeTempDir("suco-grants-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "state.sqlite");
  const first = await setup(t, file);
  const { session, socket } = await first.device(["read"]);
  const { cursor } = await socket.snapshot();
  await first.host.close();
  const second = await setup(t, file);
  assert.notEqual(first.host.hostInstanceId, second.host.hostInstanceId);
  assert.equal(second.host.environmentId, session.environmentId);
  const back = await TestSocket.resume(second.host.port, session.sessionToken);
  back.send({ type: "subscribe", stream: "orchestration", cursor });
  const ack = await back.next();
  assert.ok(ack.type === "subscribed" && ack.cursor === cursor && ack.headCursor !== cursor);
  assert.deepEqual(await back.next(), {
    type: "eventBatch",
    stream: "orchestration",
    prevCursor: cursor,
    nextCursor: ack.headCursor,
    events: [],
  });
  assert.equal((await back.request("host.ping", {})).type, "response");
  assert.deepEqual(back.drain(), []);
  const foreign = await setup(t);
  await assert.rejects(wsTicket(foreign.host.port, session.sessionToken), /401/);
  assert.notEqual((await foreign.admin.snapshot(cursor)).cursor, cursor);
});

test("read, write, exec, approve, mount, export and admin are independent, including dispatch and HTTP", async (t) => {
  const { host, admin, adapter, device } = await setup(t);
  await host.providers.refresh("claude");
  const { socket: reader, session } = await device(["read"]);
  const { socket: writer } = await device(["write"]);
  const { socket: approver } = await device(["approve"]);
  const mount = { type: "project.create", projectId: "p", name: "p", path: "/tmp" };
  const answer = { kind: "approve", scope: "once" };
  const approve = {
    type: "request.respond",
    threadId: "t",
    requestId: "r",
    runtimeInstanceId: null,
    pendingVersion: 1,
    answer,
  };
  const interrupt = { type: "turn.interrupt", threadId: "t", turnId: "stale" };
  for (const command of [
    create,
    send,
    approve,
    mount,
    interrupt,
    settings,
    { type: "data.clear", environmentId: randomUUID(), expectedScope: "0".repeat(64) },
  ])
    forbidden(await dispatch(reader, command));
  forbidden(await reader.request("export.markdown", { directory: "/tmp" }));
  forbidden(
    await reader.request("turn.forceStop", {
      commandId: randomUUID(),
      threadId: "t",
      turnId: "u",
      restartInterrupting: null,
    }),
  );
  for (const socket of [reader, writer, approver]) {
    forbidden(await socket.request("auth.createPairing", { subjectId: "x", scopes: ["admin"], ttlMs: 100 }));
    forbidden(await socket.request("auth.listSessions", {}));
    forbidden(await socket.request("auth.revokeSession", { sessionId: session.sessionId }));
    forbidden(await socket.request("auth.updateSessionScopes", { sessionId: session.sessionId, scopes: ["admin"] }));
  }
  const upload = await fetch(`http://127.0.0.1:${host.port}${RESOURCES_PATH}`, {
    method: "POST",
    headers: { authorization: `Bearer ${session.sessionToken}`, "content-type": "application/octet-stream" },
    body: png,
  });
  assert.equal(upload.status, 403);
  assert.equal((await dispatch(writer, create)).type, "response");
  forbidden(await writer.request("orchestration.snapshot", {}));
  forbidden(await dispatch(writer, send));
  forbidden(await dispatch(writer, interrupt));
  forbidden(await dispatch(writer, approve));
  forbidden(await dispatch(writer, mount));
  forbidden(await dispatch(approver, send));
  forbidden(await dispatch(approver, mount));
  assert.equal((await dispatch(admin, send)).type, "response");
  await host.sessions.idle();
  assert.equal((await dispatch(admin, { ...send, messageId: "queued" })).type, "response");
  forbidden(
    await dispatch(writer, { type: "queue.edit", threadId: "t", messageId: "queued", text: "run without permission" }),
  );
  const answerReceived = adapter.sessions[0]!.ask("native", {
    kind: "tool_approval",
    tool: { kind: "command", command: "echo test", cwd: null },
    reason: null,
    allowForSession: false,
  });
  const pending = host.orchestrator.readModel.pendingRequests("t")[0]!;
  assert.equal(
    (await dispatch(approver, { ...approve, requestId: pending.id, ...requestTarget(pending) })).type,
    "response",
  );
  assert.deepEqual(await answerReceived, answer);
  const { socket: operator } = await device(["exec"]);
  assert.equal((await dispatch(operator, { ...interrupt, turnId: pending.turnId })).type, "response");
  await host.sessions.idle();
  assert.equal(
    (await dispatch(writer, { type: "queue.edit", threadId: "t", messageId: "queued", text: "held" })).type,
    "response",
  );
  const { socket: mounter } = await device(["mount"]);
  assert.equal((await dispatch(mounter, mount)).type, "response");
  const { socket: exporter } = await device(["export"]);
  const dir = makeTempDir("suco-export-test-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.equal((await exporter.request("export.markdown", { directory: dir })).type, "response");
  const history = await reader.request("thread.history", { threadId: "t", beforeOrdinal: null, limit: 10 });
  assert.ok(history.type === "response" && !("sequence" in (history.result as object)));
});

test("revocation closes all sockets immediately and invalidates queued tickets, bearer and image credentials", async (t) => {
  const { host, admin, device } = await setup(t);
  const { session, socket } = await device(["read", "write"]);
  const other = await TestSocket.resume(host.port, session.sessionToken);
  await socket.snapshot();
  const ticket = await wsTicket(host.port, session.sessionToken);
  const image = await host.resources.save("a.png", "", png);
  host.resources.commit(image, "host", "");
  assert.equal(await imageStatus(host, session.sessionToken, image), 200);
  assert.equal((await admin.request("auth.revokeSession", { sessionId: session.sessionId })).type, "response");
  for (const client of [socket, other]) assert.equal((await client.closed).code, CloseCode.sessionRevoked);
  await assert.rejects(wsTicket(host.port, session.sessionToken), /401/);
  await assert.rejects(TestSocket.connect(host.port, ticket), /401/);
  assert.equal(await imageStatus(host, session.sessionToken, image), 401);
  const response = await fetch(`http://127.0.0.1:${host.port}${RESOURCES_PATH}`, {
    method: "POST",
    headers: { authorization: `Bearer ${session.sessionToken}`, "content-type": "application/octet-stream" },
    body: png,
  });
  assert.equal(response.status, 401);
});

test("scope changes invalidate old sockets, tickets and cursors; hidden changes advance only by opaque checkpoints", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const { host, admin, device, tick } = await setup(t);
  const { session, socket } = await device(["read", "admin"]);
  const old = await socket.snapshot();
  assert.ok(old.snapshot.settings);
  const ticket = await wsTicket(host.port, session.sessionToken);
  const updated = await admin.request("auth.updateSessionScopes", { sessionId: session.sessionId, scopes: ["read"] });
  assert.ok(updated.type === "response" && (updated.result as { authVersion: number }).authVersion === 2);
  assert.equal((await socket.closed).code, 4005);
  await assert.rejects(TestSocket.connect(host.port, ticket), /401/);
  const client = await TestSocket.connect(host.port, await wsTicket(host.port, session.sessionToken));
  client.send({ type: "hello", ...SUPPORTED_PROTOCOLS });
  const welcome = await client.next();
  assert.ok(welcome.type === "welcome");
  assert.deepEqual(welcome.capabilities.actions, {
    dispatch: false,
    uploadAttachment: false,
    readImages: true,
    resolveLocal: false,
  });
  const reset = await client.snapshot(old.cursor);
  assert.ok(!("settings" in reset.snapshot));
  const snapshot = await client.request("orchestration.snapshot", {});
  assert.ok(snapshot.type === "response" && !("settings" in (snapshot.result as object)));
  for (const editor of ["zed", "cursor", "vscode"])
    assert.equal((await dispatch(admin, { type: "settings.update", patch: { editor } })).type, "response");
  await client.request("host.ping", {});
  assert.deepEqual(client.drain(), []);
  t.mock.timers.tick(1000);
  const empty = await client.next();
  assert.ok(empty.type === "eventBatch");
  assert.deepEqual(empty, {
    type: "eventBatch",
    stream: "orchestration",
    prevCursor: reset.cursor,
    nextCursor: empty.nextCursor,
    events: [],
  });
  assert.notEqual(empty.nextCursor, empty.prevCursor);
  assert.equal(Buffer.from(empty.nextCursor, "base64url").length, 64);
  t.mock.timers.tick(1000);
  const idle = await client.next();
  assert.ok(idle.type === "eventBatch" && idle.prevCursor === empty.nextCursor && idle.events.length === 0);
  assert.notEqual(idle.nextCursor, idle.prevCursor);
  assert.equal((await dispatch(admin, settings)).type, "response");
  assert.equal((await dispatch(admin, create)).type, "response");
  const visible = await client.next();
  assert.ok(visible.type === "eventBatch" && visible.prevCursor === idle.nextCursor);
  assert.deepEqual(
    visible.events.map((e) => (e as { type: string }).type),
    ["workspace.created", "thread.created"],
  );
  assert.ok(!JSON.stringify(visible).includes("sequence"));
  const other = await device(["read"]);
  assert.notEqual((await other.socket.snapshot(visible.nextCursor)).cursor, visible.nextCursor);
  const tampered = (visible.nextCursor[0] === "a" ? "b" : "a") + visible.nextCursor.slice(1);
  const fresh = await client.snapshot(tampered);
  tick(CURSOR_TTL_MS);
  assert.notEqual((await client.snapshot(fresh.cursor)).cursor, fresh.cursor);
  const image = await host.resources.save("a.png", "", png);
  host.resources.commit(image, "host", "");
  await admin.request("auth.updateSessionScopes", { sessionId: session.sessionId, scopes: ["approve"] });
  assert.equal(await imageStatus(host, session.sessionToken, image), 403);
  const denied = await TestSocket.resume(host.port, session.sessionToken);
  denied.send({ type: "subscribe", stream: "live" });
  const error = await denied.next();
  assert.ok(error.type === "error" && error.error.code === "forbidden");
});

test("downgrade during attachment verification prevents the pending dispatch from committing", async (t) => {
  const { host, admin, device } = await setup(t);
  await host.providers.refresh("claude");
  const { socket, session } = await device(["write", "exec"]);
  await dispatch(admin, create);
  const attachment = await host.resources.save("a.png", "", png);
  const began = deferred();
  const finish = deferred();
  const verified = deferred();
  const verify = host.resources.verify.bind(host.resources);
  host.resources.verify = async (a) => {
    began.resolve();
    await finish.promise;
    const result = await verify(a);
    verified.resolve();
    return result;
  };
  socket.send({
    type: "request",
    id: "late",
    method: "orchestration.dispatch",
    params: { commandId: "late", command: { ...send, resources: [attachment] } },
  });
  await began.promise;
  await admin.request("auth.updateSessionScopes", { sessionId: session.sessionId, scopes: ["read"] });
  assert.equal((await socket.closed).code, 4005);
  finish.resolve();
  await verified.promise;
  await new Promise<void>((resolve) => setImmediate(resolve));
  await host.sessions.idle();
  assert.equal(host.orchestrator.receipt("late"), undefined);
  assert.equal(host.orchestrator.readModel.activeTurn("t"), undefined);
});

test("clearing the environment revokes all devices and replaces pre-clear checkpoints", async (t) => {
  const { admin, device, host, secret } = await setup(t);
  const { socket, session } = await device(["read"]);
  await dispatch(admin, create);
  const before = await socket.snapshot();
  const preview = await admin.request("data.clearPreview", {});
  assert.ok(preview.type === "response");
  const target = RpcMethods["data.clearPreview"].result.parse(preview.result);
  assert.equal((await dispatch(admin, { type: "data.clear", ...target })).type, "response");
  assert.equal((await socket.closed).code, 4005);
  assert.equal((await admin.closed).code, 4005);
  await assert.rejects(wsTicket(host.port, session.sessionToken), /401/);
  const back = await TestSocket.open(host.port, secret);
  const reset = await back.snapshot(before.cursor);
  assert.deepEqual(reset.snapshot.threads, []);
});

test("a fresh grant cannot read an image awaiting physical deletion after clear", async (t) => {
  const { admin, host, secret, now } = await setup(t);
  const image = await host.resources.save("p.png", "", png);
  host.resources.commit(image, "host", "");
  const remove = host.resources.remove.bind(host.resources);
  const resume = deferred();
  const entered = deferred();
  const finished = deferred();
  host.resources.remove = async () => {
    entered.resolve();
    await resume.promise;
    await remove();
    finished.resolve();
  };
  assert.equal((await dispatch(admin, await clearIntent(admin))).type, "response");
  await entered.promise;
  try {
    const response = await fetch(`http://127.0.0.1:${host.port}${SESSION_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ bootstrapToken: bootstrapToken(secret, now()) }),
    });
    const fresh = SessionResponse.parse(await response.json());
    assert.equal(await imageStatus(host, fresh.sessionToken, image), 404);
  } finally {
    resume.resolve();
    await finished.promise;
  }
});

test("a hidden-only replay crosses the replay budget without revealing counts or losing the next event", async (t) => {
  const { admin, host, device } = await setup(t, ":memory:", 1);
  const { session, socket } = await device(["read"]);
  const { cursor } = await socket.snapshot();
  socket.close();
  await socket.closed;
  for (const editor of ["zed", "cursor", "vscode"])
    assert.equal((await dispatch(admin, { type: "settings.update", patch: { editor } })).type, "response");
  const back = await TestSocket.resume(host.port, session.sessionToken);
  back.send({ type: "subscribe", stream: "orchestration", cursor });
  const ack = await back.next();
  assert.ok(ack.type === "subscribed" && ack.cursor === cursor && ack.headCursor !== cursor);
  assert.deepEqual(await back.next(), {
    type: "eventBatch",
    stream: "orchestration",
    prevCursor: cursor,
    nextCursor: ack.headCursor,
    events: [],
  });
  await dispatch(admin, create);
  const event = await back.next();
  assert.ok(event.type === "eventBatch" && event.prevCursor === ack.headCursor && event.events.length === 2);
});

test("provider snapshots require read even through a refresh or update", async (t) => {
  const { device } = await setup(t);
  const { socket: writer } = await device(["write"]);
  const { socket: manager } = await device(["admin"]);
  for (const method of ["providers.refresh", "providers.refreshQuota", "providers.checkUpdates"]) {
    forbidden(await writer.request(method, { provider: "claude" }));
  }
  forbidden(await manager.request("providers.updateRuntime", { provider: "claude", requestId: randomUUID() }));
});

async function slowOpen(t: TestContext) {
  const began = deferred();
  const finish = deferred();
  const fixture = await setup(t);
  fixture.adapter.options.beforeOpen = () => {
    began.resolve();
    return finish.promise;
  };
  await fixture.host.providers.refresh("claude");
  assert.equal((await dispatch(fixture.admin, create)).type, "response");
  return { ...fixture, began: began.promise, finish };
}

test("revocation while opening an MCP session prevents OAuth login", async (t) => {
  const { began, finish, host, admin, adapter, device } = await slowOpen(t);
  const { socket, session } = await device(["admin"]);
  socket.send({ type: "request", id: "login", method: "mcp.login", params: { threadId: "t", server: "demo" } });
  await began;
  await admin.request("auth.revokeSession", { sessionId: session.sessionId });
  finish.resolve();
  assert.equal((await socket.closed).code, 4005);
  await host.sessions.idle();
  assert.deepEqual(adapter.sessions[0]!.logins, []);
});

test("scope change during provider open fails a committed pending turn before handing over its input", async (t) => {
  const { began, finish, host, admin, adapter, device } = await slowOpen(t);
  const { socket, session } = await device(["write", "exec"]);
  assert.equal((await dispatch(socket, send)).type, "response");
  await began;
  const turn = host.orchestrator.readModel.activeTurn("t")!;
  await admin.request("auth.updateSessionScopes", { sessionId: session.sessionId, scopes: ["write"] });
  finish.resolve();
  assert.equal((await socket.closed).code, 4005);
  await host.sessions.idle();
  assert.deepEqual(adapter.sessions[0]!.turns, []);
  const ended = host.orchestrator.readModel.turn(turn.id)!;
  assert.equal(ended.status, "failed");
  assert.match(ended.error ?? "", /session no longer valid/);
});

test("revoked queued input never starts when an earlier turn finishes", async (t) => {
  const { admin, host, adapter, device } = await setup(t);
  const { socket, session } = await device(["write", "exec"]);
  await host.providers.refresh("claude");
  await dispatch(admin, create);
  await dispatch(admin, send);
  await host.sessions.idle();
  assert.equal((await dispatch(socket, { ...send, messageId: "later" })).type, "response");
  await admin.request("auth.revokeSession", { sessionId: session.sessionId });
  const runtime = adapter.sessions[0]!;
  runtime.reply("done");
  await host.sessions.idle();
  assert.deepEqual(
    runtime.turns.map((turn) => turn.inputId),
    ["m"],
  );
  assert.equal(host.orchestrator.readModel.latestTurn("t")?.status, "failed");
});

test("a revoked steer blocked by prior work is never delivered after stop pauses the queue", async (t) => {
  const { admin, host, adapter, device } = await setup(t);
  const { socket, session } = await device(["write", "exec"]);
  await host.providers.refresh("claude");
  await dispatch(admin, create);
  await dispatch(admin, send);
  await host.sessions.idle();
  const runtime = adapter.sessions[0]!;
  runtime.interruptEndsTurn = false;
  const began = deferred();
  const finish = deferred();
  const changeMode = runtime.setPermissionMode.bind(runtime);
  runtime.setPermissionMode = async (mode) => {
    began.resolve();
    await finish.promise;
    return changeMode(mode);
  };
  try {
    assert.equal(
      (await dispatch(admin, { type: "thread.setPermissionMode", threadId: "t", permissionMode: "plan" })).type,
      "response",
    );
    await began.promise;
    assert.equal((await dispatch(socket, { ...send, messageId: "later", steer: true })).type, "response");
    assert.equal(host.orchestrator.readModel.queueEntry("later")?.steering, true);
    await admin.request("auth.revokeSession", { sessionId: session.sessionId });
    assert.equal(
      (
        await dispatch(admin, {
          type: "turn.interrupt",
          threadId: "t",
          turnId: host.orchestrator.readModel.activeTurn("t")!.id,
        })
      ).type,
      "response",
    );
    assert.equal(host.orchestrator.readModel.queueEntry("later")?.pauseReason, "stopped");
  } finally {
    finish.resolve();
  }
  await host.sessions.idle();
  assert.deepEqual(runtime.steers, []);
  const paused = host.orchestrator.readModel.queueEntry("later");
  assert.equal(paused?.steering, false);
  assert.equal(paused?.pauseReason, "stopped");
});

test("a device grant revoked during adapter delay stops delivery before the provider receives input", async (t) => {
  const began = deferred();
  const finish = deferred();
  const { admin, host, adapter, device } = await setup(t);
  adapter.options.startTurnGate = () => {
    began.resolve();
    return finish.promise;
  };
  const { socket, session } = await device(["write", "exec"]);
  await host.providers.refresh("claude");
  await dispatch(admin, create);
  assert.equal((await dispatch(socket, send)).type, "response");
  await began.promise;
  await admin.request("auth.revokeSession", { sessionId: session.sessionId });
  finish.resolve();
  await host.sessions.idle();
  assert.deepEqual(adapter.sessions[0]!.turns, []);
  assert.equal(host.orchestrator.readModel.latestTurn("t")?.status, "failed");
});

function rejected(message: HostMessage, reason: string) {
  assert.equal(message.type === "responseError" && message.error.reason, reason, JSON.stringify(message));
}
async function clearIntent(socket: TestSocket) {
  const response = await socket.request("data.clearPreview", {});
  assert.ok(response.type === "response");
  const { environmentId, expectedScope } = RpcMethods["data.clearPreview"].result.parse(response.result);
  return { type: "data.clear", environmentId, expectedScope };
}
test("daemon survives device A, B resumes progress and approves once, A revokes B and rebinds safely", async (t) => {
  const dir = makeTempDir("suco-dual-device-");
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  const databasePath = join(dir, "state.sqlite");
  const { host, admin, secret, adapter, pair } = await setup(t, databasePath);
  const { DataDirLocked } = await import("../storage/lock.ts");
  await assert.rejects(startHost({ mode: "hosted", databasePath, secret: newSecret(), log: () => {} }), DataDirLocked);
  await host.providers.refresh("claude");
  const session = await pair(["read", "write", "exec", "approve"]);
  assert.equal((await dispatch(admin, create)).type, "response");
  assert.equal((await dispatch(admin, send)).type, "response");
  await host.sessions.idle();
  const original = adapter.sessions[0]!;
  const turn = host.orchestrator.readModel.activeTurn("t")!;
  admin.close();
  await admin.closed;
  original.emit({ type: "message.delta", turnId: original.turnId!, itemId: "progress", text: "still working" });
  const approval = {
    kind: "tool_approval",
    tool: { kind: "command", command: "echo test", cwd: null },
    reason: null,
    allowForSession: false,
  } as const;
  const answer = original.ask("native-request", approval);
  const b = await TestSocket.resume(host.port, session.sessionToken);
  const { snapshot } = await b.snapshot();
  assert.equal(snapshot.activeTurns[0]?.id, turn.id);
  assert.equal(snapshot.activeTurns[0]?.nativeTurnId, null);
  const pending = snapshot.pendingRequests[0]!;
  assert.ok(pending.runtimeInstanceId);
  assert.equal(pending.pendingVersion, 1);
  b.send({ type: "subscribe", stream: "live" });
  const live = await b.next();
  assert.ok(live.type === "live");
  assert.equal(live.sessions[0]?.runtimeInstanceId, pending.runtimeInstanceId);
  assert.equal(live.items[0]?.text, "still working");
  assert.ok(!JSON.stringify([snapshot, live]).includes(original.nativeThreadId));
  const command = {
    type: "request.respond",
    threadId: "t",
    requestId: pending.id,
    ...requestTarget(pending),
    answer: { kind: "approve", scope: "once" },
  };
  rejected(await dispatch(b, { ...command, runtimeInstanceId: randomUUID() }), "stale_runtime");
  rejected(await dispatch(b, { ...command, pendingVersion: 2 }), "request_stale");
  assert.equal(original.answerHistory.length, 0);
  const commandId = randomUUID();
  const respond = (socket: TestSocket, cmd: unknown) =>
    socket.request("orchestration.dispatch", { commandId, command: cmd });
  assert.equal((await respond(b, command)).type, "response");
  assert.deepEqual(await answer, command.answer);
  const retry = await respond(b, { ...command, answer: { scope: "once", kind: "approve" } });
  assert.ok(retry.type === "response");
  assert.deepEqual(retry.result, { duplicate: true });
  assert.equal(original.answerHistory.length, 1);
  rejected(await respond(b, { ...command, pendingVersion: 3 }), "command_conflict");
  const a = await TestSocket.open(host.port, secret);
  rejected(await respond(a, command), "command_conflict");
  const row = host.db
    .prepare("SELECT actor_id,command_digest FROM command_receipts WHERE command_id=?")
    .get(commandId)!;
  assert.match(String(row.command_digest), /^[0-9a-f]{64}$/);
  assert.ok(String(row.actor_id).includes(session.sessionId));
  const image = await host.resources.save("p.png", "", png);
  host.resources.commit(image, "host", "");
  assert.equal(await imageStatus(host, session.sessionToken, image), 200);
  await a.request("auth.revokeSession", { sessionId: session.sessionId });
  assert.equal((await b.closed).code, 4005);
  assert.equal(await imageStatus(host, session.sessionToken, image), 401);
  await assert.rejects(TestSocket.resume(host.port, session.sessionToken), /401/);
  original.reply("first complete");
  await host.sessions.idle();
  await host.sessions.closeIdleProviderSessions("claude");
  assert.equal((await dispatch(a, { ...send, messageId: "next" })).type, "response");
  await host.sessions.idle();
  const next = adapter.sessions.at(-1)!;
  assert.notEqual(next, original);
  assert.equal(next.nativeThreadId, original.nativeThreadId);
  rejected(await dispatch(a, { type: "turn.interrupt", threadId: "t", turnId: turn.id }), "turn_stale");
  const force = { commandId: randomUUID(), threadId: "t", turnId: turn.id, restartInterrupting: null };
  assert.equal((await a.request("turn.forceStop", force)).type, "response");
  rejected(
    await a.request("turn.forceStop", { ...force, turnId: host.orchestrator.readModel.activeTurn("t")!.id }),
    "command_conflict",
  );
  assert.equal(next.interrupts, 0);
  const nextAnswer = next.ask("native-request", approval);
  const after = host.orchestrator.readModel.pendingRequests("t")[0]!;
  assert.notEqual(after.runtimeInstanceId, pending.runtimeInstanceId);
  rejected(await dispatch(a, { ...command, requestId: after.id }), "stale_runtime");
  assert.equal(next.answers.size, 0);
  assert.equal((await dispatch(a, { ...command, requestId: after.id, ...requestTarget(after) })).type, "response");
  assert.deepEqual(await nextAnswer, command.answer);
  next.reply("done");
});

test("shared side chat outlives a panel and a disconnect, only confirmed idle destruction syncs", async (t) => {
  const { host, admin, adapter, device, secret } = await setup(t);
  await host.providers.refresh("claude");
  const { socket: b } = await device(["read", "write", "exec"]);
  await dispatch(admin, create);
  const open = { commandId: randomUUID(), threadId: "t" };
  const opened = await admin.request("thread.side.open", open);
  assert.ok(opened.type === "response");
  const { sideThreadId: threadId } = RpcMethods["thread.side.open"].result.parse(opened.result);
  const destroy = async () => {
    const preview = await b.request("thread.side.preview", { threadId });
    assert.ok(preview.type === "response");
    return { type: "side.destroy", threadId, ...RpcMethods["thread.side.preview"].result.parse(preview.result) };
  };
  const stale = await destroy();
  assert.equal(
    (await b.request("thread.side.open", { ...open, commandId: randomUUID(), fresh: true })).type,
    "responseError",
  );
  assert.equal((await dispatch(admin, { ...send, threadId })).type, "response");
  await host.sessions.idle();
  admin.close();
  await admin.closed;
  assert.ok((await b.snapshot()).snapshot.activeTurns.some((x) => x.threadId === threadId));
  assert.equal((await b.request("thread.side.close", { sideThreadId: threadId })).type, "responseError");
  rejected(await dispatch(b, await destroy()), "thread_busy");
  const running = adapter.sessions.at(-1)!;
  assert.equal(running.interrupts, 0);
  running.reply("done");
  await host.sessions.idle();
  rejected(await dispatch(b, stale), "deletion_scope_changed");
  const a = await TestSocket.open(host.port, secret);
  assert.ok((await a.snapshot()).snapshot.threads.some((x) => x.id === threadId));
  assert.equal((await dispatch(b, await destroy())).type, "response");
  for (const socket of [a, b]) {
    await socket.request("host.ping", {});
    assert.ok(
      socket.drain().some(
        (m) =>
          m.type === "eventBatch" &&
          m.events.some((e) => {
            const event = e as { type: string; payload: { threadId?: string } };
            return event.type === "thread.deleted" && event.payload.threadId === threadId;
          }),
      ),
    );
  }
  assert.equal(host.orchestrator.readModel.thread(threadId), undefined);
});

test("environment clearing checks admin, target, scope, live work and unused pairings", async (t) => {
  const { host, admin, adapter, device, issue, post } = await setup(t);
  const { socket } = await device(["read", "write", "exec"]);
  const code = await issue(["read"]);
  await host.providers.refresh("claude");
  const stale = await clearIntent(admin);
  forbidden(await socket.request("data.clearPreview", {}));
  forbidden(await dispatch(socket, stale));
  rejected(await dispatch(admin, { ...stale, environmentId: randomUUID() }), "environment_mismatch");
  await dispatch(admin, create);
  rejected(await dispatch(admin, stale), "deletion_scope_changed");
  const beforeUpload = await clearIntent(admin);
  await host.resources.save("p.png", "", png);
  rejected(await dispatch(admin, beforeUpload), "deletion_scope_changed");
  await dispatch(admin, send);
  await host.sessions.idle();
  rejected(await dispatch(admin, await clearIntent(admin)), "threads_running");
  adapter.sessions[0]!.reply("done");
  await host.sessions.idle();
  assert.equal((await dispatch(admin, await clearIntent(admin))).type, "response");
  assert.equal((await socket.closed).code, 4005);
  assert.equal((await post(code)).status, 401);
});

test("revocation between upload content and metadata removes the incomplete directory", async (t) => {
  const { host, pair } = await setup(t);
  const grant = await pair(["write"]);
  let checkpoints = 0;
  const save = host.resources.save.bind(host.resources);
  host.resources.save = (name, mime, bytes, check) => {
    return save(name, mime, bytes, () => {
      if (++checkpoints === 3)
        host.db.prepare("UPDATE device_sessions SET revoked_at=1 WHERE session_id=?").run(grant.sessionId);
      check!();
    });
  };
  const { request } = await import("node:http");
  const status = await new Promise<number | undefined>((resolve, reject) => {
    const upload = request(
      {
        host: "127.0.0.1",
        port: host.port,
        path: RESOURCES_PATH + "?name=image.png",
        agent: false,
        method: "POST",
        headers: { authorization: `Bearer ${grant.sessionToken}`, "content-type": "application/octet-stream" },
      },
      (response) => {
        response.on("end", () => resolve(response.statusCode));
        response.resume();
      },
    );
    upload.on("error", reject);
    upload.end(png);
  });
  assert.equal(checkpoints, 3);
  assert.equal(status, 401);
  assert.deepEqual(await host.resources.ids(), []);
});

test("bootstrap renewal keeps its command actor, a fresh pairing cannot claim local receipts", async (t) => {
  const { host, admin, secret, tick, now } = await setup(t);
  const envelope = { commandId: randomUUID(), command: create };
  assert.equal((await admin.request("orchestration.dispatch", envelope)).type, "response");
  const head = host.orchestrator.events.headSequence();
  admin.close();
  await admin.closed;
  tick(SESSION_TTL_MS + 1);
  const renewed = await TestSocket.open(host.port, secret, now());
  const retry = await renewed.request("orchestration.dispatch", envelope);
  assert.ok(retry.type === "response" && RpcMethods["orchestration.dispatch"].result.parse(retry.result).duplicate);
  assert.equal(host.orchestrator.events.headSequence(), head);
  const grant = await renewed.request("auth.createPairing", { subjectId: "local", scopes: ["write"], ttlMs: 60_000 });
  assert.ok(grant.type === "response");
  const { pairingCode } = RpcMethods["auth.createPairing"].result.parse(grant.result);
  const response = await fetch(`http://127.0.0.1:${host.port}${PAIR_PATH}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ pairingCode, deviceId: "local", deviceName: "Local" }),
  });
  const device = await TestSocket.resume(host.port, SessionResponse.parse(await response.json()).sessionToken);
  rejected(await device.request("orchestration.dispatch", envelope), "command_conflict");
  assert.equal((await dispatch(renewed, await clearIntent(renewed))).type, "response");
  const fresh = await TestSocket.open(host.port, secret, now());
  rejected(await fresh.request("orchestration.dispatch", envelope), "command_conflict");
});

test("side promotion requires exec even with write access", async (t) => {
  const { host, admin, device } = await setup(t);
  await host.providers.refresh("claude");
  await dispatch(admin, create);
  const opened = await admin.request("thread.side.open", { commandId: randomUUID(), threadId: "t" });
  assert.ok(opened.type === "response");
  const { sideThreadId } = RpcMethods["thread.side.open"].result.parse(opened.result);
  const { socket } = await device(["write"]);
  forbidden(await socket.request("thread.side.promote", { commandId: randomUUID(), sideThreadId }));
  assert.ok(host.orchestrator.readModel.thread(sideThreadId));
});

test("actor-bound draft bytes stay off the socket, and an image requires its own committed reference", async (t) => {
  const { host, admin, device } = await setup(t);
  await host.providers.refresh("claude");
  assert.equal((await dispatch(admin, create)).type, "response");
  const alice = await device(["read", "write", "exec"]);
  const bob = await device(["read", "write", "exec"]);
  const reader = await device(["read"]);
  const post = async (target: string) => {
    const response = await fetch("http://127.0.0.1:" + host.port + RESOURCES_PATH + target, {
      method: "POST",
      headers: { authorization: "Bearer " + alice.session.sessionToken, "content-type": "application/octet-stream" },
      body: png,
    });
    assert.equal(response.status, 200);
    return response.json();
  };
  const input = UserInputRef.parse(await post("?name=user.png"));
  const upload = ArtifactUpload.parse(await post("?target=artifact"));
  const draft = { entryPath: "shot.png", entries: [{ path: "shot.png", mime: "image/png", upload }] };
  const params = { commandId: randomUUID(), threadId: "t", kind: "image", title: "screen", draft };
  forbidden(await reader.socket.request("artifacts.create", params));
  const stolen = await bob.socket.request("artifacts.create", params);
  assert.equal(stolen.type === "responseError" && stolen.error.reason, "resource_invalid");
  const made = await alice.socket.request("artifacts.create", params);
  assert.ok(made.type === "response");
  const ref = ArtifactRef.parse(made.result);
  const retry = await alice.socket.request("artifacts.create", params);
  assert.ok(retry.type === "response");
  assert.deepEqual(retry.result, ref);
  const token = reader.session.sessionToken;
  assert.equal(await imageStatus(host, token, ref), 200);
  assert.equal(await imageStatus(host, token, input), 404);
  assert.equal(await imageStatus(host, token, { ...ref, revisionId: randomUUID() }), 404);
  assert.equal((await dispatch(bob.socket, { ...send, resources: [input] })).type, "responseError");
  assert.equal((await dispatch(alice.socket, { ...send, resources: [input] })).type, "response");
  assert.equal(await imageStatus(host, token, input), 200);
  assert.equal(host.db.prepare("SELECT count(*) n FROM blobs").get()?.n, 1);
  assert.equal(host.db.prepare("SELECT count(*) n FROM user_inputs").get()?.n, 1);
  assert.equal(host.db.prepare("SELECT count(*) n FROM artifacts").get()?.n, 1);
});

async function desktop(host: RunningHost, token: string, sameMachine = true) {
  const socket = await TestSocket.connect(host.port, await wsTicket(host.port, token));
  socket.send({
    type: "hello",
    ...SUPPORTED_PROTOCOLS,
    clientPlatform: "desktop",
    expectedEnvironmentId: host.environmentId,
  });
  const welcome = await socket.next();
  assert.equal(welcome.type === "welcome" && welcome.capabilities.actions.resolveLocal, sameMachine);
  return socket;
}
async function local(socket: TestSocket, ref: ResourceRef, intent = "reveal") {
  const result = await socket.request("resources.resolveLocal", { ref, intent });
  assert.ok(result.type === "response", JSON.stringify(result));
  return LocalResourceResolution.parse(result.result);
}
const missing = { ok: false, reason: "resource_missing" };
const tampered = { ok: false, reason: "resource_tampered" };

test("local desktop retains a confirmed Codex reset result when the next quota read fails", async (t) => {
  const params = { key: "a".repeat(64), requestId: randomUUID() };
  const adapter = Object.assign(new FakeAdapter({ provider: "codex" }), {
    async redeemReset(key: string, requestId: string, authorize: () => void) {
      authorize();
      assert.deepEqual({ key, requestId }, params);
      adapter.readQuota = async () => {
        throw new Error("quota offline");
      };
      return "reset" as const;
    },
  });
  const { host, secret, now } = await setup(t, ":memory:", undefined, adapter);
  await host.providers.refresh("codex");
  const client = await desktop(host, await openSession(host.port, secret, now()));
  const response = await client.request("providers.redeemCodexReset", params);
  assert.ok(response.type === "response", JSON.stringify(response));
  assert.deepEqual(response.result, { outcome: "reset", refreshed: false });
  const quota = host.providers.snapshot("codex")?.quota;
  assert.ok(quota?.state === "unavailable" && quota.message === "quota offline");
});

test("resolveLocal binds live paths to their workspace and verifies historical bytes before opening", async (t) => {
  const dir = makeTempDir("suco-local-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { admin, host, secret, now } = await setup(t, join(dir, "state.sqlite"));
  const client = await desktop(host, await openSession(host.port, secret, now()));
  assert.equal((await dispatch(admin, create)).type, "response");
  const read = host.orchestrator.readModel;
  const workspace = read.requireWorkspace(read.thread("t")!.workspaceId);
  mkdirSync(workspace.path, { recursive: true });
  const file = join(workspace.path, "a.txt");
  const ref: WorkspaceFileRef = {
    kind: "workspace_file",
    workspaceId: workspace.id,
    environmentId: host.environmentId,
    repoPath: "a.txt",
    name: "a.txt",
    mime: "text/plain",
    size: 3,
  };
  assert.deepEqual(await local(client, ref), missing);
  assert.deepEqual(await local(client, { ...ref, workspaceId: "gone" }), {
    ok: false,
    reason: "workspace_unavailable",
  });
  assert.deepEqual(await local(client, { ...ref, environmentId: randomUUID() }), {
    ok: false,
    reason: "resource_revoked",
  });
  const traversal = await client.request("resources.resolveLocal", {
    ref: { ...ref, repoPath: "../a.txt" },
    intent: "reveal",
  });
  assert.equal(traversal.type === "responseError" && traversal.error.code, "invalid_params");
  writeFileSync(join(dir, "a.txt"), "bad");
  symlinkSync(dir, join(workspace.path, "out"));
  assert.deepEqual(await local(client, { ...ref, repoPath: "out/a.txt" }), tampered);
  symlinkSync(join(dir, "a.txt"), file);
  assert.deepEqual(await local(client, ref), tampered);
  rmSync(file);
  writeFileSync(file, "one");
  const info = statSync(file, { bigint: true });
  const path = realpathSync.native(file);
  const evidence = { path, dev: String(info.dev), ino: String(info.ino), readOnly: false };
  const expected = { ok: true, path, files: [evidence] };
  assert.deepEqual(await local(client, ref, "open_editor"), expected);
  const snapshot = host.resources.commit(ref, "host", workspace.id);
  assert.deepEqual(await local(client, snapshot), { ...expected, files: [{ ...evidence, digest: sha("one") }] });
  writeFileSync(file, "two");
  assert.deepEqual(await local(client, snapshot), tampered);
  assert.deepEqual(await local(client, ref), expected);
});

test("resolveLocal only reveals committed inputs, validates blob even on reuse and sweeps the copy", async (t) => {
  const { host, secret, now } = await setup(t);
  const client = await desktop(host, await openSession(host.port, secret, now()));
  const s = host.resources;
  const input = await s.save("../a.txt", "text/plain", Buffer.from("one"));
  assert.deepEqual(await local(client, input), missing);
  s.commit(input, "host", "");
  const result = await local(client, input, "open");
  assert.ok(result.ok);
  assert.equal(result.path, realpathSync.native(join(s.root, "inputs", input.inputId, "a.txt")));
  assert.equal(statSync(result.path).mode & 0o222, 0);
  assert.equal(readFileSync(result.path, "utf8"), "one");
  chmodSync(result.path, 0o600);
  assert.deepEqual(await local(client, input), tampered);
  chmodSync(result.path, 0o400);
  const blob = join(s.root, "blobs", host.environmentId, input.blobDigest);
  chmodSync(blob, 0o600);
  writeFileSync(blob, "two");
  assert.deepEqual(await local(client, input), tampered);
  writeFileSync(blob, "one!");
  assert.deepEqual(await local(client, input), tampered);
  writeFileSync(blob, "one");
  host.db.prepare("UPDATE user_inputs SET state='deleted' WHERE id=?").run(input.inputId);
  assert.deepEqual(await local(client, input), missing);
  s.sweep();
  assert.ok(!existsSync(result.path));
  assert.deepEqual(await local(client, input), missing);
});

test("resolveLocal checks every member of the exact old revision and clear removes both kinds of copies", async (t) => {
  const { admin, host, secret, now } = await setup(t);
  const client = await desktop(host, await openSession(host.port, secret, now()));
  assert.equal((await dispatch(admin, create)).type, "response");
  const s = host.resources;
  const part = (path: string, content: string) => ({
    path,
    upload: s.stageArtifact(Buffer.from(content), "host"),
    mime: "text/plain",
  });
  const asset = part("lib/a.txt", "abc");
  const first = {
    threadId: "t",
    kind: "bundle" as const,
    title: "test",
    commandId: "first",
    draft: { entryPath: "a.txt", entries: [part("a.txt", "old"), asset] },
  };
  const old = s.publish(first, host.orchestrator.identity("host", first));
  const second = {
    artifactId: old.artifactId,
    expectedHeadRevisionId: old.revisionId,
    commandId: "next",
    draft: { entryPath: "a.txt", entries: [part("a.txt", "new")] },
  };
  const head = s.publish(second, host.orchestrator.identity("host", second));
  const result = await local(client, old);
  assert.ok(result.ok);
  const root = join(s.root, "artifacts", old.artifactId, old.revisionId);
  assert.equal(result.path, realpathSync.native(join(root, "a.txt")));
  assert.equal(readFileSync(result.path, "utf8"), "old");
  assert.deepEqual(result.files.map((f) => f.digest).toSorted(), [sha("old"), sha("abc")].toSorted());
  assert.equal(statSync(result.path).mode & 0o222, 0);
  const copy = join(root, asset.path);
  chmodSync(copy, 0o600);
  assert.deepEqual(await local(client, old), tampered);
  rmSync(copy);
  assert.deepEqual(await local(client, old), missing);
  writeFileSync(copy, "abc", { mode: 0o400 });
  const blob = join(s.root, "blobs", host.environmentId, asset.upload.digest);
  chmodSync(blob, 0o600);
  writeFileSync(blob, "xyz");
  assert.deepEqual(await local(client, old), tampered);
  rmSync(blob);
  assert.deepEqual(await local(client, old), missing);
  assert.ok((await local(client, head)).ok);
  const input = await s.save("note.txt", "", Buffer.from("note"));
  s.commit(input, "host", "");
  const saved = await local(client, input);
  assert.ok(saved.ok);
  assert.equal((await dispatch(admin, await clearIntent(admin))).type, "response");
  await client.closed;
  const fresh = await desktop(host, await openSession(host.port, secret, now()));
  assert.deepEqual(await local(fresh, input), missing);
  assert.deepEqual(await local(fresh, head), missing);
  assert.ok(!existsSync(saved.path));
  assert.ok(!existsSync(root));
});

test("only the local bootstrap desktop can import a pinned message attachment by path", async (t) => {
  const { admin, host, secret, now, pair } = await setup(t);
  const client = await desktop(host, await openSession(host.port, secret, now()));
  const remote = await desktop(host, (await pair(["admin", "write", "read"])).sessionToken, false);
  assert.equal((await dispatch(admin, create)).type, "response");
  const input = await host.resources.save("image.png", "image/png", png);
  host.resources.commit(input, "host", "");
  assert.equal((await dispatch(admin, { ...send, resources: [input] })).type, "response");
  const path = host.resources.pathOf(input);
  assert.equal((await remote.request("resources.import", { path })).type, "responseError");
  assert.equal((await admin.request("resources.import", { path })).type, "responseError");
  const reused = await client.request("resources.import", { path });
  assert.equal(reused.type, "response");
  assert.deepEqual(reused.result, input);
});

test("resolveLocal requires a live read grant and local bootstrap even when a paired peer claims desktop", async (t) => {
  const { admin, host, secret, now, pair } = await setup(t);
  const input = await host.resources.save("note", "", Buffer.from("note"));
  host.resources.commit(input, "host", "");
  const session = await pair(["read", "admin"]);
  const remote = await desktop(host, session.sessionToken, false);
  for (const intent of ["reveal", "open", "open_editor"]) {
    assert.deepEqual(await local(remote, input, intent), { ok: false, reason: "remote_environment" });
  }
  assert.deepEqual(await local(admin, input), { ok: false, reason: "remote_environment" });
  const response = await fetch(`http://127.0.0.1:${host.port}${SESSION_PATH}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ bootstrapToken: bootstrapToken(secret, now()) }),
  });
  const grant = SessionResponse.parse(await response.json());
  const client = await desktop(host, grant.sessionToken);
  assert.ok((await local(client, input)).ok);
  await admin.request("auth.updateSessionScopes", { sessionId: grant.sessionId, scopes: ["write"] });
  assert.equal((await client.closed).code, CloseCode.sessionRevoked);
  const writer = await desktop(host, grant.sessionToken, false);
  forbidden(await writer.request("resources.resolveLocal", { ref: input, intent: "open" }));
  await admin.request("auth.revokeSession", { sessionId: grant.sessionId });
  assert.equal((await writer.closed).code, CloseCode.sessionRevoked);
  const denied = await fetch(`http://127.0.0.1:${host.port}${WS_TICKET_PATH}`, {
    method: "POST",
    headers: { authorization: "Bearer " + grant.sessionToken },
  });
  assert.equal(denied.status, 401);
});

test("files.resolve restricts external paths to a local bootstrap desktop while allowing workspace reads", async (t) => {
  const dir = realpathSync.native(makeTempDir("suco-resolve-grant-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { admin, host, secret, now, pair } = await setup(t, join(dir, "state.sqlite"));
  assert.equal((await dispatch(admin, create)).type, "response");
  const model = host.orchestrator.readModel;
  const thread = model.thread(create.threadId)!;
  const workspace = model.requireWorkspace(thread.workspaceId);
  mkdirSync(workspace.path, { recursive: true });
  const inside = join(workspace.path, "inside.txt");
  const outside = join(dir, "outside.txt");
  writeFileSync(inside, "workspace");
  writeFileSync(outside, "external");
  const remote = await desktop(host, (await pair(["read"])).sessionToken, false);
  const client = await desktop(host, await openSession(host.port, secret, now()));
  const resolve = async (socket: TestSocket, path: string) => {
    const reply = await socket.request("files.resolve", { threadId: thread.id, path });
    assert.ok(reply.type === "response", JSON.stringify(reply));
    return reply.result;
  };
  for (const path of ["inside.txt", inside, `file://${inside}`]) {
    assert.deepEqual(await resolve(remote, path), { status: "resolved", repoPath: "inside.txt", absolutePath: inside });
  }
  for (const path of [outside, `file://${outside}`, "~/Desktop/notes.md", join(dir, "absent.txt")]) {
    assert.deepEqual(await resolve(remote, path), { status: "missing" });
    assert.deepEqual(await resolve(admin, path), { status: "missing" });
  }
  assert.deepEqual(await resolve(client, outside), { status: "outside_workspace", absolutePath: outside });
  assert.deepEqual(await resolve(client, "~/.ssh/id_rsa"), { status: "missing" });
  assert.equal(
    (
      await dispatch(admin, {
        type: "thread.sendMessage",
        threadId: thread.id,
        messageId: "m-ext",
        text: `see ${outside}`,
      })
    ).type,
    "response",
  );
  assert.deepEqual(await resolve(client, "outside.txt"), { status: "outside_workspace", absolutePath: outside });
  assert.deepEqual(await resolve(remote, "outside.txt"), { status: "missing" });
  assert.deepEqual(await resolve(admin, "outside.txt"), { status: "missing" });
});

test("resolveLocal distinguishes a filesystem error from changed bytes", async (t) => {
  const { host, secret, now } = await setup(t);
  const client = await desktop(host, await openSession(host.port, secret, now()));
  const s = host.resources;
  const input = await s.save("a.txt", "text/plain", Buffer.from("a"));
  s.commit(input, "host", "");
  const original = s.materialize.bind(s);
  const error = Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
  s.materialize = () => {
    throw error;
  };
  try {
    assert.deepEqual(await local(client, input), { ok: false, reason: "resource_io_error" });
  } finally {
    s.materialize = original;
  }
});

test("only a local bootstrap desktop may configure the Antigravity executable", async (t) => {
  const { admin, host, secret, now, pair } = await setup(t);
  const command = { type: "settings.update", patch: { providerRuntimes: { codex: { mode: "system" } } } };
  const remote = await desktop(host, (await pair(["read", "admin"])).sessionToken, false);
  for (const client of [remote, admin]) {
    for (const method of [
      "providers.login",
      "providers.installRuntime",
      "providers.updateRuntime",
      "providers.rollbackRuntime",
      "providers.cancelRuntime",
    ] as const)
      forbidden(await client.request(method, { provider: "codex", requestId: randomUUID() }));
    forbidden(await client.request("providers.redeemCodexReset", { key: "a".repeat(64), requestId: randomUUID() }));
    forbidden(await dispatch(client, command));
  }
  assert.deepEqual(host.orchestrator.readModel.settings().providerRuntimes, {});
  const client = await desktop(host, await openSession(host.port, secret, now()));
  assert.equal(
    (
      await dispatch(client, {
        type: "settings.update",
        patch: { providerRuntimes: { codex: { mode: "custom", path: "/bin/sh" } } },
      })
    ).type,
    "responseError",
  );
});

test("refresh reloads PATH, an external update targets only the chosen path, and switching to system restores detection", async (t) => {
  const dir = makeTempDir("suco-agy-refresh-");
  const secret = newSecret();
  let path = "";
  let reads = 0;
  const host = await startHost({
    secret,
    databasePath: ":memory:",
    mode: "daemon",
    portBase: 0,
    quotaIntervalMs: 0,
    log: () => {},
    shellPath: async () => {
      reads++;
      return path;
    },
    adapters: (processes, get) => {
      const adapter = new AntigravityAdapter({ processes, log: () => {}, path: get, clientVersion: "test" });
      adapter.runtime.distribution = null;
      return [adapter];
    },
  });
  t.after(async () => {
    await host.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const client = await desktop(host, await openSession(host.port, secret));
  const provider = "antigravity";
  const refresh = () => host.providers.refresh(provider);
  assert.equal(host.providers.snapshot(provider)?.runtime?.mode, "system");
  assert.equal((await refresh()).status.state, "not_installed");
  assert.equal(reads, 1);
  path = dir;
  const systemCli = join(dir, "agy");
  const specialDir = join(dir, "my cli's");
  mkdirSync(specialDir);
  const manual = join(specialDir, "antigravity");
  for (const file of [systemCli, manual]) {
    writeFileSync(
      file,
      `#!/bin/sh
case "$*" in
  --version) if [ -f "$0.updated" ]; then echo '1.6.0'; else echo '1.5.32'; fi;;
  update) echo updated > "$0.updated";;
  'acp --help') echo 'Usage: agy acp [flags]';;
  'login --status') echo 'Not signed in.';;
  login) echo 'private output'; echo login > "$0.called";;
  *) exit 2;;
esac
`,
      { mode: 0o755 },
    );
  }
  assert.equal((await refresh()).status.state, "not_installed");
  assert.equal((await client.request("providers.refresh", { provider })).type, "response");
  assert.equal(host.providers.snapshot(provider)?.executable, systemCli);
  assert.equal(host.providers.snapshot(provider)?.runtime?.source, "system");
  assert.equal(reads, 2);
  const configure = async (antigravityCliPath: string | null) => {
    const result = await dispatch(client, {
      type: "settings.update",
      patch: {
        providerRuntimes: {
          antigravity: antigravityCliPath ? { mode: "custom", path: antigravityCliPath } : { mode: "system" },
        },
      },
    });
    assert.equal(result.type, "response");
    return refresh();
  };
  const selected = await configure(manual);
  assert.equal(selected.executable, manual);
  assert.equal(selected.setup?.login, `'${dir}/my cli'\\''s/antigravity' login`);
  assert.equal(selected.setup?.upgrade, `'${dir}/my cli'\\''s/antigravity' update`);
  const login = await client.request("providers.login", { provider, requestId: randomUUID() });
  assert.ok(login.type === "response");
  assert.equal(
    RpcMethods["providers.login"].result.parse(login.result).outcome,
    "failed",
    "exit zero alone cannot prove login",
  );
  assert.equal(JSON.stringify(login).includes("private output"), false);
  assert.ok(existsSync(manual + ".called"));
  assert.ok(!existsSync(systemCli + ".called"));
  assert.equal((await host.providers.adapter(provider)?.probeVersion?.())?.state, "ok");
  assert.equal(selected.runtime?.externalUpdate?.mode, "checkAndUpdate");
  const stale = await client.request("providers.updateRuntime", { provider, requestId: randomUUID() });
  assert.equal(stale.type === "responseError" && stale.error.reason, "provider_install_changed");
  const updated = await client.request("providers.updateRuntime", {
    provider,
    requestId: randomUUID(),
    targetId: selected.runtime.externalUpdate.targetId,
  });
  assert.ok(updated.type === "response");
  const result = RpcMethods["providers.updateRuntime"].result.parse(updated.result);
  assert.equal(result.outcome, "success");
  assert.equal(result.previousVersion, "1.5.32");
  assert.equal(result.currentVersion, "1.6.0");
  assert.equal(result.snapshot.runtime?.source, "custom");
  assert.ok(!existsSync(systemCli + ".updated"));
  const denied = await client.request("providers.rollbackRuntime", { provider, requestId: randomUUID() });
  assert.equal(denied.type === "responseError" && denied.error.reason, "provider_update_unavailable");
  const invalid = await dispatch(client, {
    type: "settings.update",
    patch: { providerRuntimes: { antigravity: { mode: "custom", path: join(dir, "missing", "agy") } } },
  });
  assert.equal(invalid.type, "responseError");
  assert.equal(host.providers.snapshot(provider)?.executable, manual);
  const restored = await configure(null);
  assert.equal(restored.runtime?.mode, "system");
  assert.equal(restored.executable, systemCli);
  assert.equal(restored.setup?.login, systemCli + " login");
  path = "";
  await client.request("providers.refreshQuota", { provider });
  assert.equal(host.providers.snapshot(provider)?.status.state, "not_installed");
});

test("desktop installs a provider in isolation, updates, rolls back, and switches back to PATH", async (t) => {
  const secret = newSecret();
  let version = "1.6.0";
  const host = await startHost({
    secret,
    databasePath: ":memory:",
    mode: "daemon",
    portBase: 0,
    quotaIntervalMs: 0,
    log: () => {},
    shellPath: async () => "",
    adapters: (processes, path) => {
      const adapter = new AntigravityAdapter({ processes, path, log: () => {}, clientVersion: "test" });
      adapter.runtime.distribution = {
        async checkLatest() {
          return {
            version,
            sha512: createHash("sha512").update(version).digest("hex"),
            entry: { path: "antigravity", kind: "native" },
            url: "",
          };
        },
        async stage(release, dir) {
          writeFileSync(
            join(dir, "antigravity"),
            '#!/bin/sh\ncase "$*" in\n--version) echo ' +
              release.version +
              ';;\n"acp --help") echo "Usage: agy acp";;\n"login --status") echo "Not signed in.";;\n*) exit 1;;\nesac\n',
            { mode: 0o700 },
          );
          return release.entry;
        },
      };
      return [adapter];
    },
  });
  t.after(() => host.close());
  const client = await desktop(host, await openSession(host.port, secret));
  const provider = "antigravity";
  await host.providers.refresh(provider);
  const run = async (
    method: "providers.installRuntime" | "providers.updateRuntime" | "providers.rollbackRuntime",
    expected: string,
  ) => {
    const reply = await client.request(method, { provider, requestId: randomUUID() });
    assert.ok(reply.type === "response", JSON.stringify(reply));
    const result = RpcMethods[method].result.parse(reply.result);
    assert.equal(result.outcome, "success", JSON.stringify(result));
    assert.equal(result.currentVersion, expected);
    assert.equal(result.snapshot.runtime?.source, "managed");
    assert.equal(result.snapshot.status.state, "not_logged_in");
    assert.equal(result.snapshot.update?.canUpdate, true);
    assert.deepEqual(host.orchestrator.readModel.settings().providerRuntimes[provider], { mode: "managed" });
  };
  await run("providers.installRuntime", "1.6.0");
  version = "1.7.0";
  await run("providers.updateRuntime", "1.7.0");
  await run("providers.rollbackRuntime", "1.6.0");
  assert.equal(
    (
      await dispatch(client, {
        type: "settings.update",
        patch: { providerRuntimes: { [provider]: { mode: "system" } } },
      })
    ).type,
    "response",
  );
  const restored = await host.providers.refresh(provider);
  assert.equal(restored.status.state, "not_installed");
  assert.equal(restored.runtime?.managedVersion, "1.6.0");
});

test("paired devices cannot inspect or stop desktop listeners even with exec scope", async (t) => {
  const { admin, device } = await setup(t);
  assert.equal((await dispatch(admin, create)).type, "response");
  const { socket } = await device(["read", "exec"]);
  forbidden(await socket.request("localServices.list", { threadId: "t" }));
  forbidden(await socket.request("localServices.stop", { threadId: "t", serviceId: "id" }));
});
