import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { MIGRATIONS } from "./storage/migrations.ts";
import {
  detectProductEnvironment,
  formatHostStartupSummary,
  PRODUCT_BUILD,
  PRODUCT_VERSION,
  resolveProductBuild,
  resolveProductVersion,
  SCHEMA_VERSION,
} from "./version.ts";

describe("Host version, build, and startup diagnostics", () => {
  test("PRODUCT_VERSION and PRODUCT_BUILD derive directly from apps/client/nsh.json", () => {
    const manifest = JSON.parse(readFileSync(new URL("../../client/nsh.json", import.meta.url), "utf8")) as {
      version: string;
      build: number;
    };
    assert.equal(PRODUCT_VERSION, manifest.version);
    assert.equal(PRODUCT_BUILD, manifest.build);
    assert.doesNotMatch(PRODUCT_VERSION, /-dev$/);
    assert.equal(SCHEMA_VERSION, MIGRATIONS.length);

    assert.equal(resolveProductVersion({ version: "3.1.4" }), "3.1.4");
    assert.throws(() => resolveProductVersion({ version: "   " }), /non-empty string version/);

    assert.equal(resolveProductBuild({ build: 42 }), 42);
    assert.throws(() => resolveProductBuild({ build: 0 }), /positive integer build/);
    assert.throws(() => resolveProductBuild({ build: -3 }), /positive integer build/);
    assert.throws(() => resolveProductBuild({ build: 1.5 }), /positive integer build/);
    assert.throws(() => resolveProductBuild({ build: "1" }), /positive integer build/);
    assert.throws(() => resolveProductBuild({}), /positive integer build/);
  });

  test("detectProductEnvironment classifies only from terminal directory name without leaking paths", () => {
    assert.equal(detectProductEnvironment("/Users/alice/.suco"), "production");
    assert.equal(detectProductEnvironment("/Users/alice/.suco/"), "production");
    assert.equal(detectProductEnvironment("/Users/alice/.suco-verify"), "verify");
    assert.equal(detectProductEnvironment("/Users/alice/.suco-verify/"), "verify");
    assert.equal(detectProductEnvironment("/Users/alice/work/suco/.suco-dev"), "dev");
    assert.equal(detectProductEnvironment("C:\\Users\\alice\\.suco-verify\\"), "verify");
    assert.equal(detectProductEnvironment("/tmp/suco-custom-data"), "unknown");
    assert.equal(detectProductEnvironment("   "), "unknown");
  });

  test("formatHostStartupSummary includes all 8 runtime fields, separates env from mode, and excludes sensitive data", () => {
    const line = formatHostStartupSummary({
      version: "0.2.0",
      build: 2,
      productEnv: "verify",
      hostMode: "hosted",
      protocolVersion: 34,
      schemaVersion: 38,
      nodeVersion: "v24.22.3",
      arch: "arm64",
    });

    assert.equal(
      line,
      "startup version=0.2.0 build=2 env=verify mode=hosted protocol=34 schema=38 node=v24.22.3 arch=arm64",
    );
    assert.doesNotMatch(line, /\n/);
    assert.doesNotMatch(line, /\/Users\/|secret|token|device/i);

    const daemonLine = formatHostStartupSummary({
      version: PRODUCT_VERSION,
      build: PRODUCT_BUILD,
      productEnv: "unknown",
      hostMode: "daemon",
      protocolVersion: 34,
      schemaVersion: SCHEMA_VERSION,
      nodeVersion: "v24.22.3",
      arch: "x64",
    });
    assert.match(daemonLine, /\benv=unknown\b/);
    assert.match(daemonLine, /\bmode=daemon\b/);
  });
});
