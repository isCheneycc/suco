import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { statSync, realpathSync, mkdirSync, chmodSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { createServer, get, type Server } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import {
  ATTACHMENT_MAX_BYTES,
  ArtifactUpload,
  PAIR_PATH,
  PREVIEW_MESSAGE_MAX_BYTES,
  SESSION_PATH,
  WS_TICKET_PATH,
  SessionResponse,
  RpcMethods,
  resourceContentPath,
  previewEnvelope,
  type PreviewGrant,
  type RpcMethod,
  type RpcResult,
  type Scope,
  type ArtifactRef,
} from "@suco/protocol";
import { PreviewServer, type PreviewServerOptions } from "./previewServer.ts";
import { STATIC_RESOURCE_CSP, SVG_IMAGE_CSP } from "./previewPolicy.ts";
import { LocalAuth } from "./auth.ts";
import { selectedFile } from "../resources/previewFile.ts";
import { startHost } from "../host.ts";
import { digestOf } from "../resources/files.ts";
import { makeTempDir } from "../temp.ts";
import { THREAD_DEFAULTS } from "../testing/fixtures.ts";
import { newSecret, openSession, TestSocket, wsTicket } from "../testing/hostClient.ts";

const png = Buffer.from("89504e470d0a1a0a", "hex");
const index = "index.html";
const html = (body: string) => [index, "text/html", body] as const;
type Part = readonly [string, string, string | Buffer];
async function rpc<M extends RpcMethod>(socket: TestSocket, method: M, params: unknown): Promise<RpcResult<M>> {
  const response = await socket.request(method, params);
  assert.ok(
    response.type === "response",
    response.type === "responseError" ? JSON.stringify(response.error) : response.type,
  );
  return RpcMethods[method].result.parse(response.result) as RpcResult<M>;
}
async function setup(t: TestContext, databasePath = ":memory:") {
  let now = Date.now();
  const secret = newSecret();
  const host = await startHost({ secret, mode: "daemon", portBase: 0, databasePath, log: () => {}, now: () => now });
  t.after(() => host.close());
  const control = "http://127.0.0.1:" + host.port;
  const token = await openSession(host.port, secret, now);
  const admin = await TestSocket.resume(host.port, token);
  if (!host.orchestrator.readModel.thread("t"))
    host.orchestrator.dispatch({
      commandId: randomUUID(),
      command: { type: "thread.create", threadId: "t", projectId: null, title: "test", ...THREAD_DEFAULTS },
    });
  const pair = async (scopes: Scope[]) => {
    const { pairingCode } = await rpc(admin, "auth.createPairing", { subjectId: "viewer", scopes, ttlMs: 60000 });
    const reply = await fetch(control + PAIR_PATH, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ pairingCode, deviceId: "reader", deviceName: "Reader" }),
    });
    const session = SessionResponse.parse(await reply.json());
    return { session, socket: await TestSocket.resume(host.port, session.sessionToken) };
  };
  const draft = async (parts: Part[], bearer = token) => ({
    entryPath: parts[0]![0],
    entries: await Promise.all(
      parts.map(async ([path, mime, body]) => {
        const res = await fetch(control + "/resources?target=artifact", {
          method: "POST",
          headers: { authorization: "Bearer " + bearer, "content-type": "application/octet-stream" },
          body,
        });
        assert.equal(res.status, 200);
        return { path, mime, upload: ArtifactUpload.parse(await res.json()) };
      }),
    ),
  });
  const create = async (...parts: Part[]) =>
    rpc(admin, "artifacts.create", {
      commandId: randomUUID(),
      threadId: "t",
      kind: "html",
      title: "page",
      draft: await draft(parts),
    });
  const preview = (ref: ArtifactRef, socket = admin, extra: object = {}) =>
    rpc(socket, "preview.createSession", { artifactId: ref.artifactId, revisionId: ref.revisionId, ...extra });
  const revise = async (ref: ArtifactRef, ...parts: Part[]) =>
    rpc(admin, "artifacts.revise", {
      commandId: randomUUID(),
      artifactId: ref.artifactId,
      expectedHeadRevisionId: ref.revisionId,
      draft: await draft(parts),
    });
  const ticket = async (ref: unknown, purpose: string, filePath?: string, socket = admin) =>
    control + resourceContentPath((await rpc(socket, "resources.grantRead", { ref, purpose, filePath })).ticket);
  return {
    host,
    control,
    admin,
    token,
    pair,
    create,
    preview,
    revise,
    ticket,
    draft,
    tick: (ms: number) => {
      now += ms;
    },
  };
}
const envelope = (g: PreviewGrant, action: object = { action: "read_manifest" }) => ({
  origin: g.session.origin,
  channelId: g.channelId,
  request: { previewSessionId: g.session.id, nonce: g.nonce, requestId: randomUUID(), ...action },
});
const note = { action: "annotate", filePath: index, anchor: { line: 1 }, body: "note" };
const all = { allowedActions: ["annotate", "revise_draft", "read_manifest"] };
const inactive = async (url: string) => {
  try {
    const res = await fetch(url);
    assert.ok([403, 404].includes(res.status));
  } catch (e) {
    if (!(e instanceof TypeError)) throw e;
  }
};
function rawGet(origin: string, path?: string, headers?: Record<string, string>) {
  return new Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: Buffer }>(
    (resolve, reject) => {
      get(origin, { ...(path ? { path } : {}), headers }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => resolve({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(chunks) }));
        res.on("error", reject);
      }).on("error", reject);
    },
  );
}
function rawStatus(origin: string, path?: string, headers?: Record<string, string>) {
  return rawGet(origin, path, headers).then((res) => res.status);
}
test("a loopback origin per preview, one manifest pipeline, exact paths and no control routes", async (t) => {
  const { create, preview, control, revise, host, admin } = await setup(t);
  const single = await create(html("<h1>single</h1>"));
  const a = await preview(single);
  const body = '<link rel="stylesheet" href="a.css"><script src="js/a.js"></script><img src="a.png">';
  const parts: Part[] = [
    html(body),
    ["a.css", "text/css", "h1{}"],
    ["js/a.js", "text/javascript", "void 0"],
    ["a.png", "image/png", png],
    ["data.json", "application/json", "{}"],
  ];
  const bundle = await create(...parts);
  const b = await preview(bundle, admin, { frameOrigin: "https://embed.example" });
  assert.equal(new Set([a.session.origin, b.session.origin, control]).size, 3);
  const one = await fetch(a.entryUrl);
  assert.match(one.headers.get("content-security-policy")!, /frame-ancestors 'none'/);
  assert.equal(await one.text(), "<h1>single</h1>");
  const next = await revise(bundle, html("latest"), ["outside", "text/plain", "hidden"]);
  for (const [path, mime, bytes] of parts) {
    const response = await fetch(new URL(path, b.entryUrl));
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), mime);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), Buffer.from(bytes));
    const csp = response.headers.get("content-security-policy")!;
    if (mime === "text/html") {
      for (const rule of [
        "sandbox allow-scripts allow-same-origin",
        "default-src 'none'",
        "frame-ancestors https://embed.example",
        "script-src 'self' 'unsafe-inline'",
        "style-src 'self' 'unsafe-inline'",
        "img-src 'self' data: blob:",
        "font-src 'self'",
        "connect-src 'self'",
        "form-action 'none'",
        "object-src 'none'",
        "base-uri 'none'",
        "child-src 'none'",
        "frame-src 'none'",
        "worker-src 'none'",
      ])
        assert.ok(csp.includes(rule), rule);
      assert.ok(!csp.includes("unsafe-eval"));
    } else {
      assert.equal(csp, STATIC_RESOURCE_CSP);
    }
    for (const [key, value] of Object.entries({
      "x-content-type-options": "nosniff",
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      "cross-origin-resource-policy": "same-origin",
      "cross-origin-opener-policy": "same-origin",
    }))
      assert.equal(response.headers.get(key), value);
  }
  const base = "/p/" + b.session.id + "/";
  for (const path of [
    SESSION_PATH,
    PAIR_PATH,
    WS_TICKET_PATH,
    "/session",
    "/pair",
    "/ws-ticket",
    "/resources",
    "/ws",
    "/resources/content",
    base + "outside",
    base + "../" + index,
    base + "%2e%2e/" + index,
    base + "js%2Fa.js",
    base + "/etc",
    new URL(a.entryUrl).pathname,
    "/p/" + next.revisionId + "/" + index,
  ])
    assert.equal(await rawStatus(b.session.origin, path), 404, path);
  await assert.rejects(TestSocket.connect(Number(new URL(b.entryUrl).port), "bogus"));
  await assert.rejects(preview(bundle, admin, { frameOrigin: "https://example.org; script-src *" }), /invalid frame/);
  const entry = host.resources.manifest(bundle.manifestId).entries.find((e) => e.path === "js/a.js")!;
  const path = join(host.resources.root, "blobs", host.environmentId, entry.blobDigest);
  chmodSync(path, 0o600);
  writeFileSync(path, Buffer.alloc(entry.size));
  assert.equal((await fetch(new URL(entry.path, b.entryUrl))).status, 500);
  await assert.rejects(preview(bundle), /digest/);
  rmSync(path);
  assert.equal((await fetch(new URL(entry.path, b.entryUrl))).status, 500);
});
test("only the importing actor can preview a staged image, while it is valid", async (t) => {
  const { host, admin, control, token, pair, ticket } = await setup(t);
  const dir = makeTempDir("suco-preview-input-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "picture.png");
  writeFileSync(path, png);
  const ref = await rpc(admin, "resources.import", { path });
  writeFileSync(path, "changed");
  const other = await pair(["read", "write"]);
  await assert.rejects(ticket(ref, "image", undefined, other.socket), /uncommitted/);
  await assert.rejects(ticket(ref, "download"), /uncommitted/);
  assert.throws(() => host.resources.read(ref), /uncommitted/);
  await assert.rejects(ticket({ ...ref, name: "other.png" }, "image"), /mismatched/);
  const text = await rpc(admin, "resources.import", { path });
  await assert.rejects(ticket(text, "image"), /not an image/);

  const target = encodeURIComponent(JSON.stringify({ ref, purpose: "image" }));
  const direct = await fetch(control + "/resources/content?target=" + target, {
    headers: { authorization: "Bearer " + token },
  });
  assert.equal(direct.status, 404);
  const url = await ticket(ref, "image");
  const response = await fetch(url);
  assert.equal(response.headers.get("content-type"), "image/png");
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), png);
  assert.ok(host.resources.staged(ref));
  host.db.prepare("UPDATE user_inputs SET created_at = 1, expires_at = 2 WHERE id = ?").run(ref.inputId);
  assert.equal((await fetch(url)).status, 404);
  await assert.rejects(ticket(ref, "image"), /expired/);
});

test("staging expiry cuts off a backpressured image even while the ticket is valid", async (t) => {
  const { host, admin, ticket } = await setup(t);
  const dir = makeTempDir("suco-preview-expiry-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "large.png");
  writeFileSync(path, Buffer.concat([png, Buffer.alloc(12 * 1024 * 1024)]));
  const ref = await rpc(admin, "resources.import", { path });
  const url = await ticket(ref, "image");
  const expiresAt = Date.now() + 1000;
  host.db.prepare("UPDATE user_inputs SET expires_at = ? WHERE id = ?").run(expiresAt, ref.inputId);
  const response = await fetch(url);
  assert.equal(response.status, 200);
  const stream = response.body!.getReader();
  assert.equal((await stream.read()).done, false);
  await delay(expiresAt - Date.now() + 50);
  await assert.rejects(async () => {
    while (!(await stream.read()).done) {
      /* drain */
    }
  }, /terminated|reset|aborted/i);
});

test("purpose-limited capabilities, forced downloads, exact entries, snapshots and real-time read checks", async (t) => {
  const { host, control, admin, token, create, ticket, tick, pair } = await setup(t);
  const ref = await create(
    html("<script>1</script>"),
    ["a.svg", "image/svg+xml", "<svg/>"],
    ["a.png", "image/png", png],
  );
  const image = await ticket(ref, "image", "a.png");
  assert.deepEqual(Buffer.from(await (await fetch(image)).arrayBuffer()), png);
  assert.equal((await fetch(image + "&purpose=download")).status, 401);
  assert.equal((await fetch(image, { headers: { origin: control } })).status, 403);
  await assert.rejects(wsTicket(host.port, new URL(image).searchParams.get("ticket")!), /401/);
  await assert.rejects(ticket(ref, "image"), /not an image/);
  await assert.rejects(ticket(ref, "download", "other"), /unknown manifest/);
  const input = await host.resources.save("index.html", "text/html", Buffer.from("active"));
  await assert.rejects(ticket(input, "download"), /uncommitted/);
  host.resources.commit(input, "host", "");
  for (const [url, body] of [
    [await ticket(ref, "download"), "<script>1</script>"],
    [await ticket(ref, "download", "a.svg"), "<svg/>"],
    [await ticket(input, "download"), "active"],
  ] as const) {
    const res = await fetch(url);
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-disposition")!, /^attachment; filename="/);
    assert.equal(res.headers.get("content-security-policy"), "sandbox; default-src 'none'; script-src 'none'");
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    assert.equal(res.headers.get("cache-control"), "no-store");
    assert.equal(await res.text(), body);
  }
  const workspaceId = host.orchestrator.readModel.thread("t")!.workspaceId;
  const path = join(host.orchestrator.readModel.requireWorkspace(workspaceId).path, "data.txt");

  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, "first");
  const local = {
    environmentId: host.environmentId,
    kind: "workspace_file" as const,
    workspaceId,
    name: "data.txt",
    repoPath: "data.txt",
    size: 5,
    mime: "text/plain",
  };
  await assert.rejects(ticket(local, "download"), /unknown workspace/);
  const pinned = host.resources.commit(local, "host", workspaceId);
  writeFileSync(path, "other");
  assert.equal(await (await fetch(await ticket(pinned, "download"))).text(), "first");
  await assert.rejects(ticket({ ...pinned, workspaceId: "x" }, "download"), /unknown workspace/);
  const reader = await pair(["read"]);
  const issued = await ticket(ref, "download", undefined, reader.socket);
  await rpc(admin, "auth.updateSessionScopes", { sessionId: reader.session.sessionId, scopes: ["read"] });
  assert.equal((await fetch(issued)).status, 401);
  tick(60000);
  assert.equal((await fetch(image)).status, 401);
  assert.equal((await fetch(control + "/resources/content?token=" + token)).status, 401);
});
test("bridge authenticates source, channel, nonce, payload and scopes before acting", async (t) => {
  const { create, preview, admin, host, pair, draft, tick } = await setup(t);
  const ref = await create(html("first"));
  const offline = await preview(ref);
  assert.deepEqual(offline.session.allowedActions, []);
  const window = {};
  assert.equal(
    previewEnvelope(offline, window, {
      source: window,
      origin: offline.session.origin,
      data: envelope(offline).request,
    }),
    null,
  );
  await assert.rejects(rpc(admin, "preview.bridgeAction", envelope(offline)), /forbidden/);

  const g = await preview(ref, admin, { allowedActions: ["read_manifest"] });
  const msg = envelope(g);
  assert.equal(previewEnvelope(g, window, { source: {}, origin: msg.origin, data: msg.request }), null);
  assert.deepEqual(previewEnvelope(g, window, { source: window, origin: msg.origin, data: msg.request }), msg);
  assert.equal(
    host.db.prepare("SELECT nonce_hash FROM preview_sessions WHERE id=?").get(g.session.id)?.nonce_hash,
    digestOf(g.nonce),
  );
  assert.equal((await rpc(admin, "preview.bridgeAction", msg)).action, "read_manifest");
  for (const bad of [
    { ...msg, origin: msg.origin + ".invalid" },
    { ...msg, channelId: g.nonce },
    { ...msg, request: { ...msg.request, nonce: g.channelId } },
    envelope(g, note),
    envelope(g, { action: "navigate" }),
    envelope(g, { action: "read_manifest", path: "secret" }),
  ])
    await assert.rejects(rpc(admin, "preview.bridgeAction", bad), /forbidden|invalid_params/);
  const reader = await pair(["read"]);
  await assert.rejects(rpc(reader.socket, "preview.revokeSession", { previewSessionId: g.session.id }), /forbidden/);
  const readOnly = await preview(ref, reader.socket, all);
  const second = await TestSocket.resume(host.port, reader.session.sessionToken);
  await assert.rejects(rpc(second, "preview.bridgeAction", envelope(readOnly)), /forbidden/);
  for (const action of [
    note,
    { action: "revise_draft", draft: await draft([html("other")]), expectedHeadRevisionId: ref.revisionId },
  ])
    await assert.rejects(rpc(reader.socket, "preview.bridgeAction", envelope(readOnly, action)), /forbidden/);
  const writer = await preview(ref, admin, all);
  await assert.rejects(
    rpc(admin, "preview.bridgeAction", envelope(writer, { ...note, body: "\u0001".repeat(18000) })),
    /too large/,
  );
  const add = envelope(writer, note);
  const response = await rpc(admin, "preview.bridgeAction", add);
  assert.deepEqual(await rpc(admin, "preview.bridgeAction", add), response);
  assert.ok(response.action === "annotate");
  assert.equal(response.annotation.revisionId, ref.revisionId);
  assert.equal(host.resources.annotations(ref.revisionId).length, 1);
  const revoke = { previewSessionId: g.session.id };
  await rpc(admin, "preview.revokeSession", revoke);
  await rpc(admin, "preview.revokeSession", revoke);
  await assert.rejects(rpc(admin, "preview.bridgeAction", msg), /forbidden/);
  await inactive(g.entryUrl);
  tick(600001);
  await assert.rejects(rpc(admin, "preview.bridgeAction", add), /forbidden/);
  await inactive(writer.entryUrl);
});
test("two devices revising the same preview retain the losing draft and advance head once", async (t) => {
  const { pair, create, preview, draft, host } = await setup(t);
  const ref = await create(html("v1"));
  const devices = await Promise.all([pair(["read", "write"]), pair(["read", "write"])]);
  const edits = await Promise.all(
    devices.map(async ({ socket, session }, i) => {
      const g = await preview(ref, socket, all);
      const payload = await draft([html("v2-" + i)], session.sessionToken);
      const msg = envelope(g, { action: "revise_draft", expectedHeadRevisionId: ref.revisionId, draft: payload });
      return { socket, msg, payload };
    }),
  );
  const replies = await Promise.all(edits.map((e) => e.socket.request("preview.bridgeAction", e.msg)));
  const loser = replies.findIndex((r) => r.type === "responseError" && r.error.reason === "revision_conflict");
  assert.notEqual(loser, -1);
  const winner = 1 - loser;
  const result = replies[winner]!;
  assert.ok(result.type === "response");
  const saved = host.resources.get(ref.artifactId);
  assert.equal(saved.revisions.length, 2);
  assert.equal(saved.headRevision.parentRevisionId, ref.revisionId);
  assert.equal(host.resources.read(saved.ref).toString(), "v2-" + winner);
  assert.equal(host.resources.read(ref).toString(), "v1");
  const retry = edits[winner]!;
  assert.deepEqual(await rpc(retry.socket, "preview.bridgeAction", retry.msg), result.result);
  const pending = edits[loser]!;
  const branch = await rpc(pending.socket, "artifacts.create", {
    threadId: "t",
    kind: "html",
    commandId: randomUUID(),
    title: "draft",
    draft: pending.payload,
  });
  assert.equal(host.resources.read(branch).toString(), "v2-" + loser);
});
test("annotation identity and receipts survive changed lines, removed files and status changes", async (t) => {
  const { create, revise, admin, host } = await setup(t);
  const { artifactId, revisionId, ...rest } = await create(html("first\nsecond"), ["notes", "text/plain", "line"]);
  const add = {
    artifactId,
    revisionId,
    filePath: index,
    anchor: { line: 2 },
    body: "keep me",
    commandId: randomUUID(),
  };
  const annotation = await rpc(admin, "annotations.create", add);
  assert.deepEqual(await rpc(admin, "annotations.create", add), annotation);
  await assert.rejects(rpc(admin, "annotations.create", { ...add, body: "other" }), /command_conflict/);
  await assert.rejects(
    rpc(admin, "annotations.create", { ...add, commandId: randomUUID(), filePath: "missing" }),
    /resource_invalid/,
  );
  await assert.rejects(
    rpc(admin, "annotations.create", { ...add, commandId: randomUUID(), anchor: { line: 3 } }),
    /resource_invalid/,
  );
  const removed = await rpc(admin, "annotations.create", {
    ...add,
    commandId: randomUUID(),
    filePath: "notes",
    anchor: { line: 1 },
  });
  const next = await revise({ ...rest, artifactId, revisionId }, html("edited\nsecond"));
  const changed = await revise(next, html("edited\nchanged"));
  const list = (targetRevisionId: string) =>
    rpc(admin, "annotations.list", { artifactId, revisionId, targetRevisionId }).then((page) => page.items);
  const exact = await list(next.revisionId);
  assert.deepEqual(
    exact.find((e) => e.annotation.id === annotation.id),
    { annotation, relocation: "exact" },
  );
  assert.deepEqual(
    exact.find((e) => e.annotation.id === removed.id),
    { annotation: removed, relocation: "mismatched", reason: "file_missing" },
  );
  assert.deepEqual(
    (await list(changed.revisionId)).find((e) => e.annotation.id === annotation.id),
    { annotation, relocation: "mismatched", reason: "line_changed" },
  );
  const status = { commandId: randomUUID(), annotationId: annotation.id, status: "resolved" };
  await rpc(admin, "annotations.updateStatus", status);
  assert.equal(host.resources.annotation(annotation.id).status, "resolved");
  await rpc(admin, "annotations.updateStatus", { ...status, status: "open", commandId: randomUUID() });
  await rpc(admin, "annotations.updateStatus", status);
  assert.equal(host.resources.annotation(annotation.id).status, "open");
  assert.equal((await rpc(admin, "annotations.list", { artifactId })).items.length, 2);
});
test("a new instance revokes crash leftovers and cannot reuse an old bridge, link or ticket", async (t) => {
  const dir = makeTempDir("suco-preview-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = join(dir, "db");
  const first = await setup(t, db);
  const ref = await first.create(html("test"));
  const grant = await first.preview(ref, first.admin, { allowedActions: ["read_manifest"] });
  const ticket = await first.ticket(ref, "download");
  // A second, still live DB row represents a Host killed without running close().
  const stale = randomUUID();
  first.host.db
    .prepare(
      `INSERT INTO preview_sessions SELECT ?,environment_id,host_instance_id,session_id,actor_id,artifact_id,revision_id,origin,nonce_hash,allowed_actions_json,expires_at,NULL,created_at FROM preview_sessions WHERE id=?`,
    )
    .run(stale, grant.session.id);
  await first.host.close();
  const next = await setup(t, db);
  assert.notEqual(first.host.hostInstanceId, next.host.hostInstanceId);
  assert.equal(
    typeof next.host.db.prepare("SELECT revoked_at FROM preview_sessions WHERE id=?").get(stale)?.revoked_at,
    "number",
  );
  await inactive(grant.entryUrl);
  assert.equal((await fetch(next.control + new URL(ticket).pathname + new URL(ticket).search)).status, 401);
  await assert.rejects(rpc(next.admin, "preview.bridgeAction", envelope(grant)), /forbidden/);
});
for (const action of ["revoke preview", "revoke device", "downgrade", "clear", "shutdown"]) {
  test(action + " cuts off a backpressured preview and all affected control downloads", async (t) => {
    const { admin, pair, host, create, preview, ticket } = await setup(t);
    const reader = await pair(["read"]);
    const ref = await create([index, "text/html", Buffer.alloc(12 * 1024 * 1024, 65)]);
    const g = await preview(ref, reader.socket);
    const download = await ticket(ref, "download", undefined, reader.socket);
    const urls = action === "revoke preview" ? [g.entryUrl] : [g.entryUrl, download];
    const streams = await Promise.all(
      urls.map(async (url) => {
        const res = await fetch(url);
        assert.equal(res.status, 200);
        const stream = res.body!.getReader();
        const chunk = await stream.read();
        assert.equal(chunk.done, false);
        return stream;
      }),
    );
    const sessionId = reader.session.sessionId;
    if (action === "shutdown") await host.close();
    else if (action === "revoke preview") await rpc(admin, "preview.revokeSession", { previewSessionId: g.session.id });
    else if (action === "revoke device") await rpc(admin, "auth.revokeSession", { sessionId });
    else if (action === "downgrade") await rpc(admin, "auth.updateSessionScopes", { sessionId, scopes: [] });
    else
      await rpc(admin, "orchestration.dispatch", {
        commandId: randomUUID(),
        command: { type: "data.clear", ...(await rpc(admin, "data.clearPreview", {})) },
      });
    for (const stream of streams)
      await assert.rejects(async () => {
        while (!(await stream.read()).done) {
          /* drain */
        }
      }, /terminated|reset|aborted/i);
    await inactive(g.entryUrl);
    if (action === "shutdown") return;
    if (action !== "clear")
      assert.equal(
        typeof host.db.prepare("SELECT revoked_at FROM preview_sessions WHERE id=?").get(g.session.id)?.revoked_at,
        "number",
      );
    if (action !== "revoke preview") assert.equal((await fetch(download)).status, 401);
  });
}

test("offline HTML previews enforce mutual exclusion with bridge sessions and serve multi-page bundles and SVG images safely", async (t) => {
  const { admin, create, preview, ticket } = await setup(t);
  const manyInline =
    Array.from({ length: 40 }, (_, i) => `<style>.c${i}{color:#${i}}</style><script>window.s${i}=${i}</script>`).join(
      "",
    ) + `<button style="color:green" onclick="run()">Go</button><!-- ${"x".repeat(2 * 1024 * 1024 + 1)} -->`;
  const subPage = '<!doctype html><style>body{margin:0}</style><button onclick="back()">Back</button>';
  const svgDoc = '<svg xmlns="http://www.w3.org/2000/svg"><style>.a{fill:red}</style><rect class="a"/></svg>';
  const commentedSvgDoc = `<!-- ${"c".repeat(20 * 1024)} -->\n${svgDoc}`;
  const ref = await create(
    html(manyInline),
    ["pages/sub.html", "text/html", subPage],
    ["direct.svg", "image/svg+xml", svgDoc],
    ["imported.svg", "application/xml", svgDoc],
    ["commented.svg", "application/xml", commentedSvgDoc],
    ["ambiguous-xml", "application/xml", svgDoc],
    ["data.json", "application/json", '{"ok":true}'],
    ["pixel.png", "image/png", png],
  );

  // 1. Default offline preview has zero bridge actions and grants consistent offline CSP to entry (>2 MiB, >32 blocks) and subpages.
  const offline = await preview(ref, admin, { frameOrigin: "https://embed.example" });
  assert.deepEqual(offline.session.allowedActions, []);
  await assert.rejects(rpc(admin, "preview.bridgeAction", envelope(offline)), /forbidden/);

  const framedNav = { "sec-fetch-dest": "iframe", "sec-fetch-mode": "navigate" };
  for (const [relPath, expectedBody] of [
    [index, manyInline],
    ["pages/sub.html", subPage],
  ] as const) {
    const res = await rawGet(new URL(relPath, offline.entryUrl).href, undefined, framedNav);
    assert.equal(res.status, 200, relPath);
    assert.equal(res.headers["content-type"], "text/html");
    const csp = String(res.headers["content-security-policy"] ?? "");
    for (const directive of [
      "sandbox allow-scripts allow-same-origin",
      "default-src 'none'",
      "connect-src 'self'",
      "script-src 'self' 'unsafe-inline'",
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data: blob:",
      "font-src 'self'",
      "form-action 'none'",
      "object-src 'none'",
      "base-uri 'none'",
      "child-src 'none'",
      "frame-src 'none'",
      "worker-src 'none'",
      "frame-ancestors https://embed.example",
    ]) {
      assert.ok(csp.includes(directive), `${relPath} missing ${directive}`);
    }
    assert.ok(!csp.includes("unsafe-eval"));
    assert.equal(res.body.toString("utf8"), expectedBody);
  }

  // Same-bundle JSON data fetch works and gets STATIC_RESOURCE_CSP.
  const dataRes = await rawGet(new URL("data.json", offline.entryUrl).href, undefined, {
    "sec-fetch-dest": "empty",
    "sec-fetch-mode": "same-origin",
  });
  assert.equal(dataRes.status, 200);
  assert.equal(dataRes.headers["content-type"], "application/json");
  assert.equal(dataRes.headers["content-security-policy"], STATIC_RESOURCE_CSP);
  assert.equal(dataRes.body.toString("utf8"), '{"ok":true}');

  // 2. Both image/svg+xml and artifact-imported application/xml .svg (even with >16 KiB leading XML comments)
  // serve image/svg+xml ONLY for same-origin image usage.
  for (const [svgPath, expectedSvg] of [
    ["direct.svg", svgDoc],
    ["imported.svg", svgDoc],
    ["commented.svg", commentedSvgDoc],
  ] as const) {
    const svgUrl = new URL(svgPath, offline.entryUrl).href;
    const asImage = await rawGet(svgUrl, undefined, {
      "sec-fetch-dest": "image",
      "sec-fetch-mode": "no-cors",
      "sec-fetch-site": "same-origin",
      range: "bytes=0-3",
    });
    assert.equal(asImage.status, 200, `${svgPath} image must ignore range and return full 200`);
    assert.equal(asImage.headers["content-type"], "image/svg+xml");
    assert.equal(asImage.headers["content-security-policy"], SVG_IMAGE_CSP);
    assert.equal(asImage.headers["accept-ranges"], undefined);
    assert.equal(asImage.body.toString("utf8"), expectedSvg);

    // fetch() data read returns raw octet-stream (never executable image/svg+xml).
    const asFetch = await rawGet(svgUrl, undefined, {
      "sec-fetch-dest": "empty",
      "sec-fetch-mode": "same-origin",
    });
    assert.equal(asFetch.status, 200);
    assert.equal(asFetch.headers["content-type"], "application/octet-stream");
    assert.equal(asFetch.headers["content-security-policy"], STATIC_RESOURCE_CSP);

    // Direct navigation, iframe navigation, object/embed, cross-site image, and missing metadata are refused (403).
    const blockedHeaders: Record<string, string>[] = [
      { "sec-fetch-dest": "document", "sec-fetch-mode": "navigate" },
      { "sec-fetch-dest": "iframe", "sec-fetch-mode": "navigate" },
      { "sec-fetch-dest": "object", "sec-fetch-mode": "navigate" },
      { "sec-fetch-dest": "image", "sec-fetch-mode": "no-cors", "sec-fetch-site": "cross-site" },
      {},
    ];
    for (const headers of blockedHeaders) {
      assert.equal(await rawStatus(svgUrl, undefined, headers), 403, `${svgPath} ${JSON.stringify(headers)}`);
    }
  }

  // Extensionless XML is not guessed as SVG image, and raster images still allow Range.
  const ambiguousXml = await rawGet(new URL("ambiguous-xml", offline.entryUrl).href, undefined, {
    "sec-fetch-dest": "image",
    "sec-fetch-mode": "no-cors",
    "sec-fetch-site": "same-origin",
  });
  assert.equal(ambiguousXml.status, 200);
  assert.equal(ambiguousXml.headers["content-type"], "application/octet-stream");
  assert.equal(ambiguousXml.headers["content-security-policy"], STATIC_RESOURCE_CSP);
  const rangedPng = await rawGet(new URL("pixel.png", offline.entryUrl).href, undefined, { range: "bytes=0-3" });
  assert.equal(rangedPng.status, 206);
  assert.equal(rangedPng.headers["content-type"], "image/png");

  // General raster image tickets still reject SVG, and standalone SVG artifacts cannot open HTML preview sessions.
  await assert.rejects(ticket(ref, "image", "direct.svg"), /not an image/);
  const standaloneSvg = await create(["only.svg", "application/xml", svgDoc]);
  await assert.rejects(preview(standaloneSvg), /HTML entry/);

  // 3. Explicit bridged sessions stay strictly locked down (no unsafe-inline, no connect-src 'self', no data:/blob:).
  const bridged = await preview(ref, admin, {
    frameOrigin: "https://embed.example",
    allowedActions: ["read_manifest"],
  });
  assert.deepEqual(bridged.session.allowedActions, ["read_manifest"]);
  assert.equal((await rpc(admin, "preview.bridgeAction", envelope(bridged))).action, "read_manifest");
  for (const relPath of [index, "pages/sub.html"]) {
    const res = await rawGet(new URL(relPath, bridged.entryUrl).href, undefined, framedNav);
    assert.equal(res.status, 200);
    const csp = String(res.headers["content-security-policy"] ?? "");
    assert.ok(csp.includes("connect-src 'none'"));
    assert.ok(csp.includes("script-src 'self'"));
    assert.ok(csp.includes("style-src 'self'"));
    assert.ok(csp.includes("img-src 'self'"));
    assert.ok(!csp.includes("unsafe-inline"));
    assert.ok(!csp.includes("data:"));
    assert.ok(!csp.includes("blob:"));
  }

  // 4. Protocol v50 rejects legacy inline hash parameters.
  await assert.rejects(preview(ref, admin, { inlineScriptHashes: [digestOf("x")] }), /invalid_params/);
  await assert.rejects(preview(ref, admin, { inlineStyleHashes: [digestOf("x")] }), /invalid_params/);
});
test("R1-2 direct document navigations never receive active preview HTML", async (t) => {
  const { admin, create, preview } = await setup(t);
  const ref = await create(html('<a href="https://example.org">go</a>'), ["nested.html", "text/html", "nested"]);
  const grant = await preview(ref, admin, { frameOrigin: "https://embed.example" });
  for (const url of [grant.entryUrl, new URL("nested.html", grant.entryUrl).href]) {
    assert.equal(await rawStatus(url, undefined, { "sec-fetch-dest": "document", "sec-fetch-mode": "navigate" }), 403);
    assert.equal(await rawStatus(url, undefined, {}), 403);
  }
  const framed = { "sec-fetch-dest": "iframe", "sec-fetch-mode": "navigate" };
  assert.equal(await rawStatus(grant.entryUrl, undefined, framed), 200);
  assert.equal(await rawStatus((await preview(ref)).entryUrl, undefined, framed), 403);
});
test("R1-3 a downgraded writer cannot probe lines or replay receipts or change status", async (t) => {
  const { host, admin, pair, create } = await setup(t);
  const { artifactId, revisionId } = await create(html("one"));
  const { session, socket } = await pair(["read", "write"]);
  const add = { artifactId, revisionId, anchor: { line: 1 }, body: "note", filePath: index, commandId: randomUUID() };
  const annotation = await rpc(socket, "annotations.create", add);
  await rpc(admin, "auth.updateSessionScopes", { sessionId: session.sessionId, scopes: ["write"] });
  const downgraded = await TestSocket.resume(host.port, session.sessionToken);
  for (const params of [add, { ...add, commandId: randomUUID(), anchor: { line: 2 } }])
    await assert.rejects(rpc(downgraded, "annotations.create", params), /forbidden/);
  await assert.rejects(
    rpc(downgraded, "annotations.updateStatus", {
      commandId: randomUUID(),
      annotationId: annotation.id,
      status: "resolved",
    }),
    /forbidden/,
  );
  assert.equal(host.resources.annotation(annotation.id).status, "open");
});
test("R1-4 byte-bounded keyset pages preserve every mismatch, even within the same millisecond", async (t) => {
  const { admin, create, revise, host } = await setup(t);
  const ref = await create(html("one"));
  const target = await revise(ref, html("two"));
  const body = "字".repeat(20000);
  const expected = new Set<string>();
  const { artifactId, revisionId } = ref;
  for (let i = 0; i < 140; i++) {
    const id = randomUUID();
    expected.add(id);
    host.orchestrator.dispatch({
      commandId: randomUUID(),
      command: {
        type: "annotation.record",
        annotation: {
          id,
          artifactId,
          revisionId,
          environmentId: host.environmentId,
          anchor: { line: 1 },
          filePath: index,
          body,
          status: "open",
          authorId: "author",
          createdAt: 1,
          updatedAt: 1,
        },
      },
    });
  }
  let cursor: unknown = undefined;
  let pages = 0;
  do {
    const page = await rpc(admin, "annotations.list", {
      artifactId,
      revisionId,
      targetRevisionId: target.revisionId,
      cursor,
    });
    pages++;
    assert.ok(Buffer.byteLength(JSON.stringify(page)) < 8 * 1024 * 1024);
    assert.ok(page.items.length);
    for (const entry of page.items) {
      assert.equal(entry.relocation, "mismatched");
      assert.ok(expected.delete(entry.annotation.id));
      assert.equal(entry.annotation.body, body);
    }
    cursor = page.nextCursor;
  } while (cursor);
  assert.ok(pages > 1);
  assert.equal(expected.size, 0);
});

test("3B R1-5: large manifest replies are refused without losing the socket", async (t) => {
  const { preview, admin, draft } = await setup(t);
  const bundle = await draft([html("hello")]);
  const part = bundle.entries[0]!;
  for (let i = 0; i < 200; i++) bundle.entries.push({ ...part, path: i + "界".repeat(70) + ".txt" });
  const grant = await preview(
    await rpc(admin, "artifacts.create", {
      commandId: randomUUID(),
      threadId: "t",
      kind: "html",
      title: "page",
      draft: bundle,
    }),
    admin,
    { allowedActions: ["read_manifest"] },
  );
  await assert.rejects(rpc(admin, "preview.bridgeAction", envelope(grant)), /too large/);
  await rpc(admin, "host.ping", {});
});
test("3B R1-5: preview HTTP rejects a GET with a body before serving bytes", async (t) => {
  const { preview, create } = await setup(t);
  const grant = await preview(await create(html("hello")));
  assert.equal(
    await rawStatus(grant.entryUrl, undefined, { "content-length": "9000000", "sec-fetch-mode": "cors" }),
    413,
  );
});

test("3B R1-5: annotation response overhead cannot leave a write behind", async (t) => {
  const { create, preview, admin, host } = await setup(t);
  const page = await create(html("line"));
  const grant = await preview(page, admin, all);
  const input = envelope(grant, { ...note, body: "" });
  const budget = PREVIEW_MESSAGE_MAX_BYTES - Buffer.byteLength(JSON.stringify(input));
  const body = "\u0001".repeat(Math.floor(budget / 6)) + "x".repeat(budget % 6);
  const message = envelope(grant, { ...note, body });
  assert.equal(Buffer.byteLength(JSON.stringify(message)), PREVIEW_MESSAGE_MAX_BYTES);
  await assert.rejects(rpc(admin, "preview.bridgeAction", message), /too large/);
  assert.equal(host.resources.annotations(page.revisionId).length, 0);
});

test("file preview binds the workspace revision, serves single ranges and cuts off a paused range on revocation", async (t) => {
  const { admin, host } = await setup(t);
  const threadId = "t";
  const workspaceId = host.orchestrator.readModel.thread(threadId)!.workspaceId;
  const root = host.orchestrator.readModel.requireWorkspace(workspaceId).path;
  mkdirSync(root, { recursive: true });
  const path = "preview.pdf";
  const file = join(root, path);
  const bytes = Buffer.alloc(13 * 1024 * 1024, 65);
  bytes.write("%PDF-1.6");
  writeFileSync(file, bytes);
  const stat = await rpc(admin, "files.stat", { threadId, path });
  assert.ok(stat.exists);
  const source = { kind: "workspace", workspaceId, path, revision: stat.revision };
  const open = () => rpc(admin, "preview.openFile", { threadId, source });
  const g = await open();
  assert.ok(g);
  assert.equal(g.kind, "pdf");
  const base = g.origin + "/p/" + g.id + "/";
  const url = base + "content";
  const headers = { authorization: "Bearer " + g.nonce };
  assert.equal((await fetch(url)).status, 403);
  assert.equal((await fetch(url, { headers: { ...headers, origin: "https://other.invalid" } })).status, 403);
  for (const [range, content, start] of [
    ["bytes=1-3", "PDF", 1],
    ["bytes=-2", "AA", bytes.length - 2],
    [`bytes=${bytes.length - 3}-`, "AAA", bytes.length - 3],
    [`bytes=${bytes.length - 1}-99999999`, "A", bytes.length - 1],
  ] as const) {
    const res = await fetch(url, { headers: { ...headers, range } });
    assert.equal(res.status, 206);
    assert.equal(res.headers.get("accept-ranges"), "bytes");
    assert.equal(res.headers.get("content-range"), `bytes ${start}-${start + content.length - 1}/${bytes.length}`);
    assert.equal(await res.text(), content);
  }
  for (const range of [
    "bytes=-0",
    "bytes=-",
    "bytes=5-2",
    "bytes=1-3,6-7",
    "bytes=99999999999999999999-",
    "bytes=20000000-",
    "items=1-2",
  ]) {
    const res = await fetch(url, { headers: { ...headers, range } });
    assert.equal(res.status, 416, range);
    assert.equal(res.headers.get("content-range"), "bytes */" + bytes.length);
  }
  assert.equal((await fetch(base + "viewer.html")).status, 403);
  const viewer = await fetch(base + "viewer.html", { headers });
  assert.equal(viewer.status, 200);
  const viewerHtml = await viewer.text();
  assert.ok(viewerHtml.includes(g.nonce));
  assert.ok(viewerHtml.includes('<html lang="en">'));
  const zhViewer = await fetch(base + "viewer.html?lang=zh-CN", { headers });
  assert.equal(zhViewer.status, 200);
  assert.ok((await zhViewer.text()).includes('<html lang="zh-CN">'));
  const badLangViewer = await fetch(base + "viewer.html?lang=fr%22%3E%3Cscript%3E", { headers });
  assert.equal(badLangViewer.status, 200);
  assert.ok((await badLangViewer.text()).includes('<html lang="en">'));
  const csp = viewer.headers.get("content-security-policy")!;
  assert.ok(csp.includes("worker-src " + base + "pdf.worker.mjs;"));
  assert.ok(csp.includes("connect-src " + url + " " + base + "cmaps/;"));
  assert.ok(csp.includes(" " + base + "openjpeg_nowasm_fallback.js;"));
  const cmap = await fetch(base + "cmaps/GBK-EUC-H.bcmap");
  assert.equal(cmap.status, 200);
  assert.equal(cmap.headers.get("content-type"), "application/octet-stream");
  assert.ok((await cmap.arrayBuffer()).byteLength > 0);
  for (const blockedPath of [
    "cmaps/LICENSE",
    "cmaps/missing.bcmap",
    "cmaps/other.js",
    "openjpeg.wasm",
    "LICENSE_OPENJPEG",
  ])
    assert.equal((await fetch(base + blockedPath)).status, 404);
  for (const asset of ["viewer.mjs", "pdf.mjs", "pdf.worker.mjs", "openjpeg_nowasm_fallback.js"]) {
    const res = await fetch(base + asset);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "text/javascript");
    assert.ok((await res.text()).length > 1000);
  }
  for (const blocked of ["/ws", "/resources", SESSION_PATH, "/auth/token", new URL(base + "LICENSE").pathname])
    assert.equal((await fetch(g.origin + blocked, { headers })).status, 404);
  await assert.rejects(TestSocket.connect(Number(new URL(g.origin).port), "bogus"));
  const response = await fetch(url, { headers: { ...headers, range: "bytes=1-" } });
  const reader = response.body!.getReader();
  assert.equal((await reader.read()).done, false);
  await rpc(admin, "preview.revokeSession", { previewSessionId: g.id });
  await assert.rejects(async () => {
    while (!(await reader.read()).done) {
      /* drain */
    }
  }, /terminated|aborted|reset/i);
  const next = await open();
  assert.ok(next);
  writeFileSync(file, "replacement");
  await assert.rejects(open());
  await assert.rejects(async () => {
    await (
      await fetch(next.origin + "/p/" + next.id + "/content", { headers: { authorization: "Bearer " + next.nonce } })
    ).text();
  });
});

test("immutable file preview is revision-specific, cannot use bridge writes or an arbitrary external path", async (t) => {
  const { admin, create, revise, host, tick, pair } = await setup(t);
  const resource = await create(html("first"));
  await revise(resource, html("second"));
  const params = { threadId: "t", source: { kind: "resource", resource } };
  const g = await rpc(admin, "preview.openFile", params);
  assert.ok(g);
  assert.equal(g.text, "first");
  const url = g.origin + "/p/" + g.id + "/content";
  const headers = { authorization: "Bearer " + g.nonce };
  assert.equal(await (await fetch(url, { headers })).text(), "first");
  assert.equal((await fetch(new URL("viewer.html", url), { headers })).status, 404);
  assert.equal((await fetch(url, { headers: { authorization: "Bearer wrong" } })).status, 403);
  await assert.rejects(
    rpc(admin, "preview.openFile", {
      ...params,
      source: { kind: "resource", resource: { ...resource, title: "forged" } },
    }),
  );
  host.orchestrator.dispatch({
    commandId: randomUUID(),
    command: { type: "thread.create", threadId: "other", projectId: null, title: "", ...THREAD_DEFAULTS },
  });
  assert.equal((await rpc(admin, "preview.openFile", { ...params, threadId: "other" }))?.text, "first");
  const reader = await pair(["read"]);
  await assert.rejects(
    rpc(reader.socket, "preview.openFile", { threadId: "t", source: { kind: "pick" } }),
    /forbidden/,
  );
  await assert.rejects(
    rpc(admin, "preview.openFile", { threadId: "t", source: { kind: "external", previewSessionId: g.id } }),
  );
  tick(610000);
  assert.equal((await fetch(url, { headers })).status, 403);
});

test("a selected file cannot be reopened on a different connection, elevated to a bridge or extended beyond the picker lease", async (t) => {
  const { host } = await setup(t);
  let now = Date.now();
  const auth = new LocalAuth(newSecret(), () => now, host.db);
  const device = auth.createSession();
  const owner = auth.device(device.sessionId, device.authVersion)!;
  const previews = new PreviewServer(
    host.db,
    auth,
    { environmentId: host.environmentId, hostInstanceId: host.hostInstanceId, mode: "hosted" },
    host.resources,
  );
  t.after(() => previews.close());
  const path = join(makeTempDir("suco-preview-external-"), "selected.txt");
  t.after(() => rmSync(join(path, ".."), { recursive: true, force: true }));
  writeFileSync(path, "selected text");
  const info = statSync(path, { bigint: true });
  const file = selectedFile(realpathSync.native(path), String(info.dev), String(info.ino), [host.resources.root]);
  const root = await previews.openFile(file, "t", owner, "connection", true);
  assert.throws(() => previews.reopenExternal(root.id, "t", owner, "another"));
  assert.throws(() => previews.reopenExternal(root.id, "unknown", owner, "connection"));
  assert.throws(() => previews.channel(root.id, owner));
  now += 500000;
  const child = await previews.reopenExternal(root.id, "t", owner, "connection");
  assert.equal(child.expiresAt, root.expiresAt);
  assert.notEqual(root.nonce, child.nonce);
  const url = child.origin + "/p/" + child.id + "/content";
  assert.equal(
    await (await fetch(url, { headers: { authorization: "Bearer " + child.nonce } })).text(),
    "selected text",
  );
  previews.revoke(root.id, owner);
  await inactive(url);
  assert.throws(() => previews.reopenExternal(root.id, "t", owner, "connection"));
});

test("asset batch signs local images, rejects raw paths and staged inputs and never loads remote URLs", async (t) => {
  const { admin, host, control } = await setup(t);
  const store = host.resources;
  const sample = Buffer.from("89504e470d0a1a0a", "hex");
  const input = await store.save("draft.png", "image/png", sample);
  const workspace = host.orchestrator.readModel.requireWorkspace(host.orchestrator.readModel.thread("t")!.workspaceId);
  mkdirSync(workspace.path, { recursive: true });
  writeFileSync(join(workspace.path, "shot.png"), sample);
  const results = await rpc(admin, "assets.resolve", {
    threadId: "t",
    targets: [
      "shot.png",
      "/etc/passwd",
      "~/.ssh/id_rsa",
      store.stagingPath(input),
      "suco://input/" + input.inputId,
      "https://example.invalid/test",
    ],
    includeImageTicket: true,
  });
  const live = results[0];
  assert.ok(live?.kind === "resolved" && live.grant);
  assert.deepEqual(
    Buffer.from(await (await fetch(control + resourceContentPath(live.grant.ticket))).arrayBuffer()),
    sample,
  );
  assert.deepEqual(
    results.slice(1).map((r) => r.kind),
    ["error", "error", "error", "error", "external_url"],
  );
});

test("assets.resolve expands ~/ workspace paths and requires exact relative paths", async (t) => {
  const { relative } = await import("node:path");
  const { admin, host } = await setup(t);
  const workspace = host.orchestrator.readModel.requireWorkspace(host.orchestrator.readModel.thread("t")!.workspaceId);
  mkdirSync(join(workspace.path, "docs"), { recursive: true });
  mkdirSync(join(workspace.path, "a"), { recursive: true });
  mkdirSync(join(workspace.path, "b"), { recursive: true });
  writeFileSync(join(workspace.path, "docs", "report.pdf"), "%PDF-1.4\n");
  writeFileSync(join(workspace.path, "a", "dup.pdf"), "%PDF-1.4\n");
  writeFileSync(join(workspace.path, "b", "dup.pdf"), "%PDF-1.4\n");

  const results = await rpc(admin, "assets.resolve", {
    threadId: "t",
    targets: ["docs/report.pdf", "report.pdf", "dup.pdf", "missing.pdf"],
  });
  assert.equal(results[0]?.kind, "resolved");
  if (results[0]?.kind === "resolved" && results[0].ref.kind === "workspace_file") {
    assert.equal(results[0].ref.repoPath, "docs/report.pdf");
  }
  assert.deepEqual(results[1], { kind: "error", reason: "resource_missing" });
  assert.deepEqual(results[2], { kind: "error", reason: "resource_missing" });
  assert.deepEqual(results[3], { kind: "error", reason: "resource_missing" });

  // Test ~/ expansion inside an isolated temp homeDir (never touching user's real $HOME).
  const fakeHome = realpathSync.native(makeTempDir("suco-home-assets-"));
  t.after(() => rmSync(fakeHome, { recursive: true, force: true }));
  const homeWs = join(fakeHome, ".suco-verify", "worktrees", "env", "wt");
  mkdirSync(join(homeWs, "docs"), { recursive: true });
  writeFileSync(join(homeWs, "docs", "guide.pdf"), "%PDF-1.4\n");
  host.orchestrator.dispatch({
    commandId: randomUUID(),
    command: { type: "project.create", projectId: "home-proj", name: "HomeProj", path: homeWs },
  });
  host.orchestrator.dispatch({
    commandId: randomUUID(),
    command: {
      type: "thread.create",
      threadId: "t-home",
      projectId: "home-proj",
      title: "home",
      ...THREAD_DEFAULTS,
    },
  });
  const tildeTarget = `~/${relative(fakeHome, join(homeWs, "docs", "guide.pdf"))}`;
  const insideRes = host.resources.assets.resolve(tildeTarget, { threadId: "t-home", homeDir: fakeHome });
  assert.equal(insideRes.kind, "resolved");
  if (insideRes.kind === "resolved" && insideRes.ref.kind === "workspace_file") {
    assert.equal(insideRes.ref.repoPath, "docs/guide.pdf");
  }
  assert.deepEqual(
    host.resources.assets.resolve("~/definitely-outside-workspace-file.pdf", { threadId: "t-home", homeDir: fakeHome }),
    { kind: "error", reason: "outside_scope" },
  );

  // R1-3: macOS case-insensitive uppercase sensitive directories (.SSH / .AWS) are blocked.
  if (process.platform === "darwin") {
    mkdirSync(join(workspace.path, ".SSH"), { recursive: true });
    mkdirSync(join(workspace.path, ".AWS"), { recursive: true });
    writeFileSync(join(workspace.path, ".SSH", "key.png"), png);
    writeFileSync(join(workspace.path, ".AWS", "creds.pdf"), "%PDF-1.4\n");
    const sensitive = await rpc(admin, "assets.resolve", {
      threadId: "t",
      targets: [".SSH/key.png", ".AWS/creds.pdf"],
    });
    assert.deepEqual(sensitive, [
      { kind: "error", reason: "outside_scope" },
      { kind: "error", reason: "outside_scope" },
    ]);
  }

  // Oversized workspace files (> ATTACHMENT_MAX_BYTES) return outside_scope cleanly without throwing ZodError or logging onError.
  const hugePath = join(workspace.path, "huge.png");
  writeFileSync(hugePath, png);
  truncateSync(hugePath, ATTACHMENT_MAX_BYTES + 1);
  const errors: unknown[] = [];
  assert.deepEqual(
    host.resources.assets.resolve("huge.png", {
      threadId: "t",
      onError: (err) => errors.push(err),
    }),
    { kind: "error", reason: "outside_scope" },
  );
  assert.equal(errors.length, 0);
});

test("websocket disconnect immediately revokes active previews for that connection only", async (t) => {
  const { admin, token, create, preview, host } = await setup(t);
  const ref = await create(html("<h1>live</h1>"));
  const largeRef = await create([index, "text/html", Buffer.alloc(12 * 1024 * 1024, 65)]);
  const second = await TestSocket.resume(host.port, token);

  const htmlGrant = await preview(ref, second);
  const bridgedGrant = await preview(ref, second, { allowedActions: ["read_manifest"] });
  const streamGrant = await preview(largeRef, second);
  const fileGrant = await rpc(second, "preview.openFile", {
    threadId: "t",
    source: { kind: "resource", resource: ref },
  });
  assert.ok(fileGrant);
  const keepGrant = await preview(ref, admin);

  const fileUrl = fileGrant.origin + "/p/" + fileGrant.id + "/content";
  const fileHeaders = { authorization: "Bearer " + fileGrant.nonce };
  assert.equal((await fetch(htmlGrant.entryUrl)).status, 200);
  assert.equal((await rpc(second, "preview.bridgeAction", envelope(bridgedGrant))).action, "read_manifest");
  assert.equal((await fetch(fileUrl, { headers: fileHeaders })).status, 200);
  assert.equal((await fetch(keepGrant.entryUrl)).status, 200);
  assert.equal(
    host.db.prepare("SELECT revoked_at FROM preview_sessions WHERE id=?").get(htmlGrant.session.id)?.revoked_at,
    null,
  );

  const streamRes = await fetch(streamGrant.entryUrl);
  assert.equal(streamRes.status, 200);
  const streamReader = streamRes.body!.getReader();
  assert.equal((await streamReader.read()).done, false);

  second.close();
  await second.closed;

  await assert.rejects(async () => {
    while (!(await streamReader.read()).done) {
      /* drain */
    }
  }, /terminated|reset|aborted/i);

  // Wait briefly if the server's close callback runs on the tick after client close resolves.
  const deadline = Date.now() + 1000;
  while (
    host.db.prepare("SELECT revoked_at FROM preview_sessions WHERE id=?").get(htmlGrant.session.id)?.revoked_at ===
      null &&
    Date.now() < deadline
  ) {
    await delay(5);
  }
  assert.equal(
    typeof host.db.prepare("SELECT revoked_at FROM preview_sessions WHERE id=?").get(htmlGrant.session.id)?.revoked_at,
    "number",
  );
  assert.equal(
    typeof host.db.prepare("SELECT revoked_at FROM preview_sessions WHERE id=?").get(bridgedGrant.session.id)
      ?.revoked_at,
    "number",
  );
  assert.equal(
    typeof host.db.prepare("SELECT revoked_at FROM preview_sessions WHERE id=?").get(streamGrant.session.id)
      ?.revoked_at,
    "number",
  );

  await assert.rejects(fetch(htmlGrant.entryUrl));
  await assert.rejects(fetch(bridgedGrant.entryUrl));
  await assert.rejects(fetch(streamGrant.entryUrl));
  await assert.rejects(fetch(fileUrl, { headers: fileHeaders }));
  await assert.rejects(rpc(admin, "preview.bridgeAction", envelope(htmlGrant)), /forbidden/);
  await assert.rejects(rpc(admin, "preview.bridgeAction", envelope(bridgedGrant)), /forbidden/);

  // Another open connection on the same device session keeps its preview intact.
  const keepRes = await fetch(keepGrant.entryUrl);
  assert.equal(keepRes.status, 200);
  assert.equal(await keepRes.text(), "<h1>live</h1>");
  assert.equal(
    host.db.prepare("SELECT revoked_at FROM preview_sessions WHERE id=?").get(keepGrant.session.id)?.revoked_at,
    null,
  );
});

test("disconnecting while preview creation is awaiting listen leaves no active server or DB row", async (t) => {
  const { host, create } = await setup(t);
  const ref = await create(html("<h1>race</h1>"));
  const auth = new LocalAuth(newSecret(), Date.now, host.db);
  const device = auth.createSession();
  const owner = auth.device(device.sessionId, device.authVersion)!;
  const identity = { environmentId: host.environmentId, hostInstanceId: host.hostInstanceId, mode: "hosted" as const };
  const openConnections = new Set(["conn-race", "conn-closing", "conn-file"]);

  type ObservedServer = { server: Server; port: number | null; closed: Promise<unknown> };
  const observed: ObservedServer[] = [];
  const spyCreateServer: NonNullable<PreviewServerOptions["createServer"]> = (listener) => {
    const server = createServer(listener);
    const record: ObservedServer = { server, port: null, closed: once(server, "close") };
    server.once("listening", () => {
      const addr = server.address();
      if (addr && typeof addr !== "string") record.port = addr.port;
    });
    observed.push(record);
    return server;
  };
  const sessionRowCount = () =>
    Number(
      host.db.prepare("SELECT COUNT(*) AS count FROM preview_sessions WHERE artifact_id=?").get(ref.artifactId)
        ?.count ?? 0,
    );

  const previews = new PreviewServer(host.db, auth, identity, host.resources, {
    isConnectionOpen: (connectionId) => openConnections.has(connectionId),
    createServer: spyCreateServer,
  });
  t.after(() => previews.close());

  // 1. Both isConnectionOpen -> false and revokeConnection fire before `listening` completes.
  const raceCreate = previews.create({ artifactId: ref.artifactId, revisionId: ref.revisionId }, owner, "conn-race");
  assert.equal(observed.length, 1);
  assert.equal(observed[0]!.server.listening, false);
  openConnections.delete("conn-race");
  previews.revokeConnection("conn-race");
  await assert.rejects(raceCreate, /client disconnected/);
  await observed[0]!.closed;
  assert.equal(observed[0]!.server.listening, false);
  assert.notEqual(observed[0]!.port, null);
  await assert.rejects(fetch(`http://127.0.0.1:${observed[0]!.port}/`));
  assert.equal(sessionRowCount(), 0);

  // 2. Socket transitions out of OPEN before `listening` completes (even before `close` fires revokeConnection).
  const closingCreate = previews.create(
    { artifactId: ref.artifactId, revisionId: ref.revisionId },
    owner,
    "conn-closing",
  );
  assert.equal(observed.length, 2);
  assert.equal(observed[1]!.server.listening, false);
  openConnections.delete("conn-closing");
  await assert.rejects(closingCreate, /client disconnected/);
  await observed[1]!.closed;
  assert.equal(observed[1]!.server.listening, false);
  assert.equal(sessionRowCount(), 0);

  // 3. Standalone PreviewServer without isConnectionOpen still closes pending servers on revokeConnection.
  const standalone = new PreviewServer(host.db, auth, identity, host.resources, {
    createServer: spyCreateServer,
  });
  t.after(() => standalone.close());
  const standaloneCreate = standalone.create(
    { artifactId: ref.artifactId, revisionId: ref.revisionId },
    owner,
    "conn-standalone",
  );
  assert.equal(observed.length, 3);
  assert.equal(observed[2]!.server.listening, false);
  standalone.revokeConnection("conn-standalone");
  await assert.rejects(standaloneCreate, /client disconnected/);
  await observed[2]!.closed;
  assert.equal(observed[2]!.server.listening, false);
  assert.equal(sessionRowCount(), 0);

  // 4. Connection already closed before create() starts never binds a server at all.
  await assert.rejects(
    previews.create({ artifactId: ref.artifactId, revisionId: ref.revisionId }, owner, "conn-gone"),
    /client disconnected/,
  );
  assert.equal(observed.length, 3);
  assert.equal(sessionRowCount(), 0);

  // 5. File preview creation also closes its temporary server on pre-listening disconnect.
  const dir = makeTempDir("suco-preview-race-file-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const filePath = join(dir, "sample.txt");
  writeFileSync(filePath, "hello");
  const info = statSync(filePath, { bigint: true });
  const file = selectedFile(realpathSync.native(filePath), String(info.dev), String(info.ino), [host.resources.root]);
  const raceFile = previews.openFile(file, "t", owner, "conn-file");
  assert.equal(observed.length, 4);
  assert.equal(observed[3]!.server.listening, false);
  openConnections.delete("conn-file");
  previews.revokeConnection("conn-file");
  await assert.rejects(raceFile, /client disconnected/);
  await observed[3]!.closed;
  assert.equal(observed[3]!.server.listening, false);
  assert.notEqual(observed[3]!.port, null);
  await assert.rejects(fetch(`http://127.0.0.1:${observed[3]!.port}/`));
});
