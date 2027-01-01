import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ClientMessage,
  HostBootstrap,
  LAUNCH_PROTOCOL_VERSION,
  PROTOCOL_VERSION,
  SUPPORTED_PROTOCOLS,
  negotiateProtocol,
  parseHostReadyLine,
} from "./index.ts";

const ready = {
  type: "ready",
  launchProtocolVersion: LAUNCH_PROTOCOL_VERSION,
  ...SUPPORTED_PROTOCOLS,
  mode: "hosted",
  environmentId: "44d18d09-13ea-4da2-a712-31cf95e4d881",
  hostInstanceId: "d3a87d63-8a5b-4353-8532-5e6aebfdf6e2",
  port: 47100,
  pid: 42,
  node: "v24.22.3",
};

test("parses a valid ready line", () => {
  assert.deepEqual(parseHostReadyLine(JSON.stringify(ready)), ready);
});

test("rejects log noise and malformed ready lines", () => {
  assert.equal(parseHostReadyLine("[host] listening"), null);
  assert.equal(parseHostReadyLine(JSON.stringify({ ...ready, type: "log" })), null);
  assert.equal(parseHostReadyLine(JSON.stringify({ ...ready, port: 0 })), null);
  assert.equal(parseHostReadyLine(JSON.stringify({ ...ready, port: 47100.5 })), null);
  assert.equal(parseHostReadyLine(JSON.stringify({ ...ready, pid: undefined })), null);
});

test("local launch is independent of network versions and requires both UUIDs", () => {
  const bootstrap = { launchProtocolVersion: 1, secret: "a".repeat(64), dataDir: "/tmp/host" };
  assert.ok(HostBootstrap.safeParse(bootstrap).success);
  assert.ok(!HostBootstrap.safeParse({ ...bootstrap, launchProtocolVersion: 2 }).success);
  assert.ok(
    parseHostReadyLine(
      JSON.stringify({
        ...ready,
        minProtocolVersion: Math.max(1, PROTOCOL_VERSION - 5),
        maxProtocolVersion: PROTOCOL_VERSION,
      }),
    ),
  );
  for (const bad of [
    { launchProtocolVersion: 2 },
    { hostInstanceId: "x" },
    { environmentId: undefined },
    { mode: "other" },
  ]) {
    assert.equal(parseHostReadyLine(JSON.stringify({ ...ready, ...bad })), null);
  }
});

const range = (minProtocolVersion: number, maxProtocolVersion: number) => ({
  minProtocolVersion,
  maxProtocolVersion,
});

test("hello requires a valid range and selects the highest common version", () => {
  assert.equal(LAUNCH_PROTOCOL_VERSION, 1);
  const { minProtocolVersion, maxProtocolVersion } = SUPPORTED_PROTOCOLS;
  assert.ok(minProtocolVersion >= 1 && minProtocolVersion <= maxProtocolVersion);
  assert.equal(maxProtocolVersion, PROTOCOL_VERSION);
  assert.equal(negotiateProtocol(range(21, 24), range(22, 26)), 24);
  assert.equal(negotiateProtocol(range(22, 26), range(21, 24)), 24);
  assert.equal(negotiateProtocol(range(1, minProtocolVersion - 1)), "client_too_old");
  assert.equal(negotiateProtocol(range(minProtocolVersion - 1, minProtocolVersion - 1)), "client_too_old");
  assert.equal(negotiateProtocol(range(Math.max(1, PROTOCOL_VERSION - 6), PROTOCOL_VERSION)), PROTOCOL_VERSION);
  assert.equal(negotiateProtocol(range(PROTOCOL_VERSION, PROTOCOL_VERSION)), PROTOCOL_VERSION);
  assert.equal(negotiateProtocol(range(maxProtocolVersion + 1, maxProtocolVersion + 2)), "host_too_old");
  assert.ok(!ClientMessage.safeParse({ type: "hello", protocolVersion: 22 }).success);
  assert.ok(!ClientMessage.safeParse({ type: "hello", ...range(24, 22) }).success);
});
