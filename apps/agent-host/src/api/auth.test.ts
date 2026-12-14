import assert from "node:assert/strict";
import { test } from "node:test";
import { Scope, BOOTSTRAP_WINDOW_MS, WS_TICKET_TTL_MS } from "@suco/protocol";
import { bootstrapToken, newSecret } from "../testing/hostClient.ts";
import { ViewAuthorizer } from "./view.ts";
import { LocalAuth, SESSION_TTL_MS } from "./auth.ts";

test("bootstrap tokens: previous, current and next window pass; older ones and other secrets fail", () => {
  const secret = newSecret();
  let now = 100 * BOOTSTRAP_WINDOW_MS + 10;
  const auth = new LocalAuth(secret, () => now);
  assert.ok(auth.verifyBootstrapToken(bootstrapToken(secret, now)));
  assert.ok(auth.verifyBootstrapToken(bootstrapToken(secret, now - BOOTSTRAP_WINDOW_MS)));
  assert.ok(auth.verifyBootstrapToken(bootstrapToken(secret, now + BOOTSTRAP_WINDOW_MS)));
  assert.ok(!auth.verifyBootstrapToken(bootstrapToken(secret, now - 2 * BOOTSTRAP_WINDOW_MS)));
  assert.ok(!auth.verifyBootstrapToken(bootstrapToken(newSecret(), now)));
  assert.ok(!auth.verifyBootstrapToken("not hex"));
});

test("readiness proof depends on the secret", () => {
  const secret = newSecret();
  const identity = { mode: "hosted", environmentId: "e", hostInstanceId: "i" } as const;
  assert.equal(
    new LocalAuth(secret).readinessProof("abc", identity),
    new LocalAuth(secret).readinessProof("abc", identity),
  );
  const auth = new LocalAuth(secret);
  for (const other of [
    { ...identity, environmentId: "other" },
    { ...identity, hostInstanceId: "other" },
  ]) {
    assert.notEqual(auth.readinessProof("abc", identity), auth.readinessProof("abc", other));
  }
  assert.notEqual(
    new LocalAuth(secret).readinessProof("abc", identity),
    new LocalAuth(newSecret()).readinessProof("abc", identity),
  );
});

test("sessions expire; tickets are one-shot, expire, and die with their session", () => {
  let now = 1_000_000;
  const auth = new LocalAuth(newSecret(), () => now);
  const session = auth.createSession();
  assert.deepEqual([...session.scopes], Scope.options);

  const { ticket } = auth.createTicket(auth.session(session.sessionToken)!);
  assert.equal(auth.consumeTicket(ticket)?.sessionId, session.sessionId);
  assert.equal(auth.consumeTicket(ticket), undefined, "second use");

  const late = auth.createTicket(auth.session(session.sessionToken)!).ticket;
  now += WS_TICKET_TTL_MS + 1;
  assert.equal(auth.consumeTicket(late), undefined, "expired ticket");

  const orphan = auth.createTicket(auth.session(session.sessionToken)!).ticket;
  now = session.expiresAt;
  assert.equal(auth.session(session.sessionToken), undefined, "expired session");
  assert.equal(auth.consumeTicket(orphan), undefined, "ticket of an expired session");
  assert.equal(SESSION_TTL_MS, 12 * 60 * 60 * 1000);
});

test("a resource ticket expires independently and cannot authenticate another surface", () => {
  let now = 1000000;
  const auth = new LocalAuth(newSecret(), () => now),
    session = auth.createSession();
  const view = new ViewAuthorizer(auth.session(session.sessionToken)!);
  const target = {
    purpose: "image" as const,
    ref: {
      kind: "user_input" as const,
      environmentId: session.environmentId,
      inputId: session.sessionId,
      mediaKind: "image" as const,
      blobDigest: "a".repeat(64),
      name: "image",
      size: 1,
      mime: "image/png",
    },
  };
  const { ticket, expiresAt } = auth.grantRead(view, target);
  assert.deepEqual(auth.readGrant(ticket)?.target, target);
  assert.ok(!auth.session(ticket) && !auth.consumeTicket(ticket) && !auth.readGrant(session.sessionToken));
  now = expiresAt;
  assert.ok(!auth.readGrant(ticket) && auth.session(session.sessionToken));
});
