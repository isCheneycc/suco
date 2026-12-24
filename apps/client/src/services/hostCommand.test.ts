import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { resolveAppEnvironment, resolveHostCommandFrom } from "./hostCommand.ts";

describe("resolveHostCommandFrom", () => {
  test("resolveAppEnvironment distinguishes dev, verify, and production (packaged is not always production)", () => {
    assert.equal(resolveAppEnvironment("dev", false), "dev");
    assert.equal(resolveAppEnvironment("dev", true), "dev");
    assert.equal(resolveAppEnvironment("packaged", true), "verify");
    assert.equal(resolveAppEnvironment("packaged", false), "production");
  });

  test("packaged Suco.app stores Host data in ~/.suco and resolves production environment", () => {
    const cmd = resolveHostCommandFrom(
      "file:///Applications/Suco.app/Contents/Resources/nsh/assets/app.js",
      "/Users/alice/",
      "/Users/alice/Library/Application Support/dev.suco.app",
    );
    assert.deepEqual(cmd, {
      mode: "packaged",
      environment: "production",
      executable: "asset:/.nsh/host/node",
      args: ["asset:/.nsh/host/host.mjs"],
      dataDir: "/Users/alice/.suco",
    });
  });

  test("packaged Suco Verify.app isolates Host data in ~/.suco-verify and resolves verify environment", () => {
    const byBundle = resolveHostCommandFrom(
      "file:///tmp/Suco%20Verify.app/Contents/Resources/nsh/assets/app.js",
      "/Users/alice",
      "/Users/alice/Library/Application Support/dev.suco.app",
    );
    assert.equal(byBundle.dataDir, "/Users/alice/.suco-verify");
    assert.equal(byBundle.mode, "packaged");
    assert.equal(byBundle.environment, "verify");

    const byAppId = resolveHostCommandFrom(
      "file:///Applications/Custom.app/Contents/Resources/nsh/assets/app.js",
      "/Users/alice",
      "/Users/alice/Library/Application Support/dev.suco.app.verify/",
    );
    assert.equal(byAppId.dataDir, "/Users/alice/.suco-verify");
    assert.equal(byAppId.mode, "packaged");
    assert.equal(byAppId.environment, "verify");
    const config = JSON.parse(readFileSync(new URL("../../nsh.json", import.meta.url), "utf8"));
    assert.deepEqual(config.capabilities.process.execute, ["node"]);
    assert.ok(config.macos.assets.includes(".nsh/host"));
    for (const command of [byBundle, byAppId]) {
      assert.equal(command.executable, "asset:/.nsh/host/node");
      assert.deepEqual(command.args, ["asset:/.nsh/host/host.mjs"]);
    }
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

  test("development mode uses .suco-dev at the repository root and resolves dev environment", () => {
    const cmd = resolveHostCommandFrom(
      "file:///Users/alice/work/suco/apps/client/src/services/hostCommand.ts",
      "/Users/alice",
      null,
    );
    assert.deepEqual(cmd, {
      mode: "dev",
      environment: "dev",
      executable: "node",
      args: ["/Users/alice/work/suco/apps/agent-host/src/main.ts"],
      dataDir: "/Users/alice/work/suco/.suco-dev",
    });
  });
});
