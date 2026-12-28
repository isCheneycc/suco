import assert from "node:assert/strict";
import { test } from "node:test";
import { isTransientDetectionFailure } from "./detection.ts";

test("only explicit account transport or IPC failures qualify for automatic recovery", () => {
  for (const diagnostic of [
    "could not verify saved credentials: Post https://example.test/token: context deadline exceeded",
    "dial tcp: connect: connection refused",
    "lookup example.test: no such host",
    "read tcp: i/o timeout",
    "read ECONNRESET",
    "getaddrinfo EAI_AGAIN",
    "account/read timed out after 15000 ms",
    "initialize timed out after 30000 ms",
  ])
    assert.equal(isTransientDetectionFailure(diagnostic), true, diagnostic);
  assert.equal(isTransientDetectionFailure("", true), true);

  for (const diagnostic of [
    "",
    "unknown",
    "unable to verify saved credentials",
    "login failed",
    "EACCES",
    "TLS certificate expired",
  ]) {
    assert.equal(isTransientDetectionFailure(diagnostic), false, diagnostic);
  }
  for (const diagnostic of [
    "invalid_grant",
    "invalid refresh token",
    "credentials are invalid",
    "Token is expired",
    "expired_token",
    "token revoked",
    "invalid credentials",
    "unauthorized",
    "not signed in",
  ]) {
    assert.equal(isTransientDetectionFailure(diagnostic + ": context deadline exceeded", true), false, diagnostic);
  }
});
