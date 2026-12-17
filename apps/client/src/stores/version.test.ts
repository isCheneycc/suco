import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import {
  aboutProductTitle,
  formatDiagnosticVersionInfo,
  NSH_JSON_BUILD,
  NSH_JSON_VERSION,
  resolveInstalledMetadata,
  resolveManifestBuild,
  resolveManifestVersion,
} from "./version.ts";

describe("client version, build, and diagnostic formatting", () => {
  test("NSH_JSON_VERSION and NSH_JSON_BUILD derive directly from apps/client/nsh.json", () => {
    const manifest = JSON.parse(readFileSync(new URL("../../nsh.json", import.meta.url), "utf8")) as {
      version: string;
      build: number;
    };
    assert.equal(NSH_JSON_VERSION, manifest.version);
    assert.equal(NSH_JSON_BUILD, manifest.build);
    assert.deepEqual(resolveInstalledMetadata({}), {
      version: manifest.version,
      build: manifest.build,
      nshVersion: null,
    });
    assert.deepEqual(resolveInstalledMetadata({ appVersion: "", appBuild: -2 }), {
      version: manifest.version,
      build: manifest.build,
      nshVersion: null,
    });
    assert.deepEqual(resolveInstalledMetadata({ appVersion: "9.8.7", appBuild: 1.5 }), {
      version: "9.8.7",
      build: manifest.build,
      nshVersion: null,
    });
    assert.deepEqual(resolveInstalledMetadata({ appVersion: "9.8.7", appBuild: 7 }), {
      version: "9.8.7",
      build: 7,
      nshVersion: null,
    });

    assert.equal(resolveManifestVersion({ version: "2.4.0" }), "2.4.0");
    assert.throws(() => resolveManifestVersion({ version: "" }), /non-empty string version/);
    assert.equal(resolveManifestBuild({ build: 12 }), 12);
    assert.throws(() => resolveManifestBuild({ build: 0 }), /positive integer build/);
    assert.throws(() => resolveManifestBuild({ build: "1" }), /positive integer build/);
  });

  test("resolveInstalledMetadata falls back per field: shellInfo -> appInfo -> nsh.json", () => {
    assert.deepEqual(
      resolveInstalledMetadata(
        {
          shellVersion: "0.3.0",
          shellBuild: 5,
          shellNshVersion: "0.9.0",
          appVersion: "0.2.0",
          appBuild: 3,
        },
        { version: "0.1.0", build: 1 },
      ),
      { version: "0.3.0", build: 5, nshVersion: "0.9.0" },
    );

    // Per-field fallback: shellInfo supplies version, appInfo supplies build
    assert.deepEqual(
      resolveInstalledMetadata(
        {
          shellVersion: "0.3.0",
          shellBuild: null,
          shellNshVersion: "  ",
          appVersion: "0.2.0",
          appBuild: 4,
        },
        { version: "0.1.0", build: 1 },
      ),
      { version: "0.3.0", build: 4, nshVersion: null },
    );

    // Dev / Verify without shell updater metadata falls back to appInfo then manifest
    assert.deepEqual(
      resolveInstalledMetadata(
        {
          shellVersion: null,
          shellBuild: 0,
          shellNshVersion: null,
          appVersion: "",
          appBuild: null,
        },
        { version: "0.1.0", build: 1 },
      ),
      { version: "0.1.0", build: 1, nshVersion: null },
    );
  });

  test("aboutProductTitle distinguishes production, verify, and dev environments", () => {
    assert.equal(aboutProductTitle("production"), "Suco");
    assert.equal(aboutProductTitle("verify"), "Suco Verify");
    assert.equal(aboutProductTitle("dev"), "Suco Dev");
  });

  test("formatDiagnosticVersionInfo uses a strict allowlist and omits missing optional fields", () => {
    const full = formatDiagnosticVersionInfo({
      environment: "verify",
      version: "0.1.0",
      build: 1,
      protocolVersion: 34,
      nshVersion: "0.9.0",
      hostNodeVersion: "v24.22.3",
    });
    assert.equal(
      full,
      ["Suco Verify 0.1.0 (build 1)", "Environment: verify", "Protocol: 34", "NSH: 0.9.0", "Host Node: v24.22.3"].join(
        "\n",
      ),
    );

    const minimal = formatDiagnosticVersionInfo({
      environment: "production",
      version: "0.2.0",
      build: 2,
      protocolVersion: null,
      nshVersion: "   ",
      hostNodeVersion: null,
    });
    assert.equal(minimal, ["Suco 0.2.0 (build 2)", "Environment: production"].join("\n"));

    // Non-allowlisted properties must never appear even if passed via widened objects
    const extraInput = {
      environment: "dev" as const,
      version: "0.1.0",
      build: 1,
      protocolVersion: 34,
      dataDir: "/Users/alice/.suco-dev",
      token: "secret-token-123",
      account: "alice@example.com",
      deviceId: "device-uuid-999",
      project: "private-repo",
      logs: "full host log dump",
    };
    const sanitized = formatDiagnosticVersionInfo(extraInput);
    assert.equal(sanitized, ["Suco Dev 0.1.0 (build 1)", "Environment: dev", "Protocol: 34"].join("\n"));
    assert.doesNotMatch(sanitized, /alice|secret|token|device|private-repo|log dump/i);
  });
});
