import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { resolveHostCommandFrom } from "./hostCommand.ts";

describe("resolveHostCommandFrom", () => {
  test("packaged Suco.app stores Host data in ~/.suco", () => {
    const cmd = resolveHostCommandFrom(
      "file:///Applications/Suco.app/Contents/Resources/nsh/assets/app.js",
      "/Users/alice/",
      "/Users/alice/Library/Application Support/dev.suco.app",
    );
    assert.deepEqual(cmd, {
      mode: "packaged",
      executable: "/usr/bin/env",
      args: [
        "/Applications/Suco.app/Contents/Resources/host/node",
        "/Applications/Suco.app/Contents/Resources/host/host.mjs",
      ],
      dataDir: "/Users/alice/.suco",
    });
  });

  test("packaged Suco Verify.app isolates Host data in ~/.suco-verify", () => {
    const byBundle = resolveHostCommandFrom(
      "file:///tmp/Suco%20Verify.app/Contents/Resources/nsh/assets/app.js",
      "/Users/alice",
      "/Users/alice/Library/Application Support/dev.suco.app",
    );
    assert.equal(byBundle.dataDir, "/Users/alice/.suco-verify");

    const byAppId = resolveHostCommandFrom(
      "file:///Applications/Custom.app/Contents/Resources/nsh/assets/app.js",
      "/Users/alice",
      "/Users/alice/Library/Application Support/dev.suco.app.verify/",
    );
    assert.equal(byAppId.dataDir, "/Users/alice/.suco-verify");
  });

  test("packaged app throws when home directory is unavailable", () => {
    assert.throws(
      () =>
        resolveHostCommandFrom(
          "file:///Applications/Suco.app/Contents/Resources/nsh/assets/app.js",
          "",
          "/Users/alice/Library/Application Support/dev.suco.app",
        ),
      /no home directory/,
    );
  });

  test("development mode uses .suco-dev at the repository root", () => {
    const cmd = resolveHostCommandFrom(
      "file:///Users/alice/work/suco/apps/client/src/services/hostCommand.ts",
      "/Users/alice",
      null,
    );
    assert.deepEqual(cmd, {
      mode: "dev",
      executable: "node",
      args: ["/Users/alice/work/suco/apps/agent-host/src/main.ts"],
      dataDir: "/Users/alice/work/suco/.suco-dev",
    });
  });
});
