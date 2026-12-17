import assert from "node:assert/strict";
import { test } from "node:test";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeTempDir } from "../temp.ts";
import { ProcessSupervisor } from "../processes/supervisor.ts";
import { openDatabase } from "../storage/db.ts";
import { ClaudeAdapter } from "./claude/adapter.ts";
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

test("Claude retries account transport errors only, never version probe failures", async (t) => {
  const dir = makeTempDir("suco-claude-detect-");
  const db = openDatabase(":memory:");
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const adapter = new ClaudeAdapter({
    path: async () => dir,
    log: () => {},
    processes: new ProcessSupervisor(db, () => {}),
  });
  for (const code of [1, 0]) {
    writeFileSync(
      join(dir, "claude"),
      `#!/bin/sh
if [ "$1" = "--version" ]; then echo 2.1.337; exit ${code}; fi
echo 'private-marker: connection refused' >&2
exit 1
`,
      { mode: 0o755 },
    );
    const status = await adapter.detect();
    assert.equal(status.state, "error");
    assert.equal(status.transient === true, code === 0);
    assert.doesNotMatch(status.message, /private-marker/);
  }
});
