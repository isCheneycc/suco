import assert from "node:assert/strict";
import { createServer, type Server } from "node:net";
import { after, describe, test } from "node:test";
import { chmodSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  Scope,
  type ResourceRef,
  resourceContentPath,
  RESOURCES_PATH,
  READINESS_PATH,
  SESSION_PATH,
  WS_TICKET_PATH,
} from "@suco/protocol";
import { makeTempDir } from "../temp.ts";
import { IMAGE_MAX_BYTES } from "../resources/files.ts";
import { Orchestrator } from "../orchestration/orchestrator.ts";
import { openDatabase } from "../storage/db.ts";
import { bootstrapToken, newSecret } from "../testing/hostClient.ts";
import { ViewAuthorizer } from "./view.ts";
import { LocalAuth } from "./auth.ts";
import { createHostServer, listenOnFreePort } from "./http.ts";

const occupy = (port: number) =>
  new Promise<Server>((resolve, reject) => {
    const server = createServer().once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve(server));
  });

test("skips a busy base port and binds 127.0.0.1 on the next free one", async () => {
  const basePort = 47300 + Math.floor(Math.random() * 500);
  const blocker = await occupy(basePort);
  const app = createHostServer(new LocalAuth(newSecret()), () => 0);
  after(async () => {
    await app.close();
    blocker.close();
  });

  const port = await listenOnFreePort(app, basePort);

  assert.ok(port > basePort, `expected a port above busy ${basePort}, got ${port}`);
  const address = app.server.address();
  assert.ok(address && typeof address === "object");
  assert.equal(address.address, "127.0.0.1");
});

describe("auth routes", () => {
  const PORT = 47123;
  const secret = newSecret();
  const auth = new LocalAuth(secret);
  const identity = { mode: "hosted", environmentId: "e", hostInstanceId: "i" } as const;
  const app = createHostServer(auth, () => PORT, undefined, identity);
  const host = { host: `127.0.0.1:${PORT}` };
  after(() => app.close());

  test("readiness proof, session and ticket chain", async () => {
    const proof = await app.inject({ url: `${READINESS_PATH}?challenge=abc`, headers: host });
    assert.equal(proof.statusCode, 200);
    assert.equal(proof.json().proof, auth.readinessProof("abc", identity));

    const session = await app.inject({
      method: "POST",
      url: SESSION_PATH,
      headers: host,
      payload: { bootstrapToken: bootstrapToken(secret) },
    });
    assert.equal(session.statusCode, 200);
    const { sessionToken, scopes } = session.json();
    assert.deepEqual(scopes, Scope.options);
    assert.deepEqual(Object.keys(session.json()).toSorted(), [
      "authVersion",
      "environmentId",
      "expiresAt",
      "scopes",
      "sessionId",
      "sessionToken",
    ]);

    const ticket = await app.inject({
      method: "POST",
      url: WS_TICKET_PATH,
      headers: { ...host, authorization: `Bearer ${sessionToken}` },
    });
    assert.equal(ticket.statusCode, 200);
    assert.ok(auth.consumeTicket(ticket.json().ticket));
  });

  test("refuses foreign Host headers and any Origin (DNS rebinding, browser pages)", async () => {
    for (const headers of [
      { host: "evil.example:47123" },
      { host: `127.0.0.1:${PORT + 1}` },
      { ...host, origin: "http://127.0.0.1:3000" },
    ]) {
      const res = await app.inject({ url: `${READINESS_PATH}?challenge=abc`, headers });
      assert.equal(res.statusCode, 403, JSON.stringify(headers));
      assert.equal(res.json().code, "forbidden_origin");
    }
    const localhost = await app.inject({
      url: `${READINESS_PATH}?challenge=abc`,
      headers: { host: `localhost:${PORT}` },
    });
    assert.equal(localhost.statusCode, 200);
  });

  test("bad bootstrap token, missing session and bad challenge are refused", async () => {
    const wrong = await app.inject({
      method: "POST",
      url: SESSION_PATH,
      headers: host,
      payload: { bootstrapToken: bootstrapToken(newSecret()) },
    });
    assert.equal(wrong.statusCode, 401);
    const noSession = await app.inject({
      method: "POST",
      url: WS_TICKET_PATH,
      headers: { ...host, authorization: "Bearer nope" },
    });
    assert.equal(noSession.statusCode, 401);
    const noChallenge = await app.inject({ url: READINESS_PATH, headers: host });
    assert.equal(noChallenge.statusCode, 400);
    const unknown = await app.inject({ url: "/nope", headers: host });
    assert.equal(unknown.statusCode, 404);
    assert.equal(unknown.json().code, "not_found");
  });
});

describe("attachment uploads", () => {
  const PORT = 47124;
  const db = openDatabase(":memory:");
  const auth = new LocalAuth(newSecret(), Date.now, db);
  const root = makeTempDir("suco-upload-");
  const app = createHostServer(auth, () => PORT, new Orchestrator(db, { resourcesRoot: root }).resources);
  const headers = { host: `127.0.0.1:${PORT}`, "content-type": "application/octet-stream" };
  after(async () => {
    await app.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  });

  test("a session uploads bytes and gets the attachment the Host keeps", async () => {
    const { sessionToken: token } = auth.createSession();
    const response = await app.inject({
      method: "POST",
      url: `${RESOURCES_PATH}?name=${encodeURIComponent("笔记.txt")}&mime=text/plain`,
      headers: { ...headers, authorization: `Bearer ${token}` },
      payload: Buffer.from("hello"),
    });
    assert.equal(response.statusCode, 200);
    const attachment = response.json();
    assert.equal(attachment.name, "笔记.txt");
    assert.equal(attachment.mediaKind, "file");
    assert.equal(attachment.size, 5);
  });

  test("without a session, or as JSON, nothing is kept", async () => {
    const anonymous = await app.inject({ method: "POST", url: RESOURCES_PATH, headers, payload: Buffer.from("x") });
    assert.equal(anonymous.statusCode, 401);
    const { sessionToken: token } = auth.createSession();
    const json = await app.inject({
      method: "POST",
      url: RESOURCES_PATH,
      headers: { host: headers.host, authorization: `Bearer ${token}`, "content-type": "application/json" },
      payload: { a: 1 },
    });
    assert.equal(json.statusCode, 415);
  });
});

describe("images to show", () => {
  const PORT = 47125;
  const db = openDatabase(":memory:");
  const auth = new LocalAuth(newSecret(), Date.now, db);
  const root = makeTempDir("suco-images-");
  const store = new Orchestrator(db, { resourcesRoot: root }).resources;
  const app = createHostServer(auth, () => PORT, store);
  const host = { host: `127.0.0.1:${PORT}` };
  after(async () => {
    await app.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

  const path = (ref: ResourceRef) => {
    const session = auth.createSession();
    const view = new ViewAuthorizer(auth.session(session.sessionToken)!);
    return resourceContentPath(auth.grantRead(view, { purpose: "image", ref }).ticket);
  };
  test("a single-resource ticket reads an image's bytes, without caching", async () => {
    const image = await store.save("shot.png", "", png);
    store.commit(image, "host", "");
    const res = await app.inject({ url: path(image), headers: host });
    assert.equal(res.statusCode, 200);
    assert.equal(res.headers["content-type"], "image/png");
    assert.match(String(res.headers["cache-control"]), /no-store/);
    assert.deepEqual(res.rawPayload, png);
  });

  test("no token, a session token, a file that is not an image or an id outside the store: nothing", async () => {
    const { sessionToken: token } = auth.createSession();
    const image = await store.save("shot.png", "", png);
    store.commit(image, "host", "");
    const file = await store.save("notes.txt", "text/plain", Buffer.from("secret"));
    store.commit(file, "host", "");
    const status = async (url: string) => (await app.inject({ url, headers: host })).statusCode;
    assert.equal(await status(`${RESOURCES_PATH}/content`), 401);
    assert.equal(await status(resourceContentPath(token)), 401);
    assert.equal(await status(path(file)), 404);
    assert.throws(() => path({ ...image, inputId: ".." }));
    assert.equal(await status(path({ ...image, inputId: "00000000-0000-4000-8000-000000000000" })), 404);
    const foreign = await app.inject({
      url: path(image),
      headers: { ...host, origin: "http://127.0.0.1:3000" },
    });
    assert.equal(foreign.statusCode, 403, "a web page cannot read it either");
  });

  test("an image too large for the models is a file of its image type, still shown; a broken store is an error", async () => {
    const large = Buffer.concat([png, Buffer.alloc(IMAGE_MAX_BYTES)]);
    const big = await store.save("big.png", "", large);
    store.commit(big, "host", "");
    assert.deepEqual([big.mediaKind, big.mime], ["file", "image/png"]);
    const shown = await app.inject({ url: path(big), headers: host });
    assert.equal(shown.statusCode, 200);
    assert.equal(shown.rawPayload.length, large.length);
    // Text a client says is "image/png" is no image: a plain file, not shown.
    const posing = await store.save("x.png", "image/png", Buffer.from("not an image"));
    store.commit(posing, "host", "");
    assert.equal(posing.mime, "application/octet-stream");
    const refused = await app.inject({ url: path(posing), headers: host });
    assert.equal(refused.statusCode, 404);
    const cut = await store.save("cut.png", "", png);
    store.commit(cut, "host", "");
    chmodSync(join(root, "blobs", cut.environmentId, cut.blobDigest), 0o600);
    writeFileSync(join(root, "blobs", cut.environmentId, cut.blobDigest), png.subarray(0, 9));
    const cutShown = await app.inject({ url: path(cut), headers: host });
    assert.equal(cutShown.statusCode, 500, "its bytes changed since it was kept: an error, not missing");
    chmodSync(join(root, "blobs", big.environmentId, big.blobDigest), 0o600);
    writeFileSync(join(root, "blobs", big.environmentId, big.blobDigest), Buffer.alloc(big.size));
    const broken = await app.inject({ url: path(big), headers: host });
    assert.equal(broken.statusCode, 500, "not passed off as not found");
  });
});
