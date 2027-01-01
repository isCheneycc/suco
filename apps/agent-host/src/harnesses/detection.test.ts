import assert from "node:assert/strict";
import { test } from "node:test";
import {
  accountCheckError,
  DiscoveryError,
  discoveryCheckError,
  isTransientDetectionFailure,
  isTransientDiscoveryError,
} from "./detection.ts";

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
    "unauthenticated",
    "auth required",
    "authentication required",
    "not signed in",
  ]) {
    assert.equal(isTransientDetectionFailure(diagnostic, true), false, diagnostic);
    assert.equal(isTransientDetectionFailure(diagnostic + ": context deadline exceeded", true), false, diagnostic);
    const error = accountCheckError("probe failed", 1, `private-marker ${diagnostic}`, true);
    assert.equal(error.state, "error");
    assert.equal(error.transient, undefined, diagnostic);
    assert.doesNotMatch(JSON.stringify(error), /private-marker/);
  }
  const transient = accountCheckError("probe failed", 1, "private-marker", true);
  assert.equal(transient.state, "error");
  assert.equal(transient.transient, true);
  assert.doesNotMatch(JSON.stringify(transient), /private-marker/);
});

test("discoveryCheckError and isTransientDiscoveryError follow the same classification and DIP contract", () => {
  const cause = new Error("socket hang up");
  for (const diagnostic of [
    "context deadline exceeded",
    "dial tcp: connect: connection refused",
    "lookup example.test: no such host",
    "read tcp: i/o timeout",
    "read ECONNRESET",
    "initialize timed out after 30000 ms",
  ]) {
    const err = discoveryCheckError("model discovery failed", diagnostic, false, cause);
    assert.ok(err instanceof DiscoveryError);
    assert.equal(err.name, "DiscoveryError");
    assert.equal(err.message, "model discovery failed");
    assert.equal(err.cause, cause);
    assert.equal(err.transient, true, diagnostic);
    assert.equal(isTransientDiscoveryError(err), true, diagnostic);
  }

  const withEvidence = discoveryCheckError("models timed out", "private-marker opaque", true, cause);
  assert.equal(withEvidence.transient, true);
  assert.equal(isTransientDiscoveryError(withEvidence), true);
  assert.equal(withEvidence.cause, cause);
  assert.doesNotMatch(withEvidence.message, /private-marker/);
  assert.doesNotMatch(String(withEvidence), /private-marker/);

  for (const diagnostic of [
    "invalid_grant",
    "invalid refresh token",
    "Token is expired",
    "unauthorized",
    "unauthenticated",
    "auth required",
    "authentication required",
    "not signed in",
  ]) {
    const vetoed = discoveryCheckError(
      "model discovery failed",
      `private-marker ${diagnostic}: context deadline exceeded`,
      true,
    );
    assert.ok(vetoed instanceof DiscoveryError);
    assert.equal(vetoed.transient, false, diagnostic);
    assert.equal(isTransientDiscoveryError(vetoed), false, diagnostic);
    assert.doesNotMatch(vetoed.message, /private-marker/);
  }

  // Ordinary unclassified Errors and plain objects must never opt into automatic retries.
  assert.equal(isTransientDiscoveryError(new Error("connection refused")), false);
  assert.equal(isTransientDiscoveryError(new Error("initialize timed out")), false);
  assert.equal(isTransientDiscoveryError(new DiscoveryError("non-transient")), false);
  assert.equal(isTransientDiscoveryError({ transient: true }), false);
  assert.equal(isTransientDiscoveryError("connection refused"), false);
  assert.equal(isTransientDiscoveryError(null), false);
});
