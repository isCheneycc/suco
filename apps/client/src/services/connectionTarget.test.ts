import assert from "node:assert/strict";
import { test } from "node:test";
import { HostReady, SUPPORTED_PROTOCOLS, Welcome } from "@suco/protocol";
import { EnvironmentBinding } from "./connectionTarget.ts";

const ready = HostReady.parse({
  type: "ready",
  launchProtocolVersion: 1,
  mode: "hosted",
  ...SUPPORTED_PROTOCOLS,
  port: 47100,
  pid: 123,
  node: "v24",
  environmentId: "44d18d09-13ea-4da2-a712-31cf95e4d881",
  hostInstanceId: "d3a87d63-8a5b-4353-8532-5e6aebfdf6e2",
});
const other = "51a87d63-8a5b-4353-8532-5e6aebfdf6e3";
const welcome = Welcome.parse({
  ...ready,
  type: "welcome",
  protocolVersion: 31,
  hostPid: ready.pid,
  capabilities: {
    mode: "hosted",
    streams: { orchestration: true },
    actions: { futureAction: true },
    limits: { hostFrameBytes: 100, clientFrameBytes: 50, attachmentBytes: 500 },
  },
});

test("a verified launch pins just the environment across process and socket restarts", async () => {
  const binding = new EnvironmentBinding({ mode: "hosted" });
  assert.equal(await binding.checkLaunch(ready, ready.pid), null);
  assert.equal(binding.environmentId, undefined);
  assert.deepEqual(binding.hello(ready), {
    type: "hello",
    ...SUPPORTED_PROTOCOLS,
    expectedEnvironmentId: ready.environmentId,
    clientPlatform: "desktop",
  });
  assert.equal(await binding.accept(ready, welcome), null);
  const restart = { ...ready, hostInstanceId: other, pid: 456 };
  assert.equal(await binding.checkLaunch(restart, restart.pid), null);
  assert.equal(await binding.accept(restart, welcome), "launch");
  assert.equal(await binding.accept(restart, { ...welcome, hostInstanceId: other, hostPid: restart.pid }), null);
  const rebuilt = { ...ready, environmentId: other };
  assert.equal(await binding.checkLaunch(rebuilt, ready.pid), "environment_mismatch");
  assert.equal(await binding.accept(rebuilt, { ...welcome, environmentId: other }), "environment_mismatch");
  assert.equal(binding.environmentId, ready.environmentId);
});

test("wrong mode, PID, instance, environment or selected version cannot establish a binding", async () => {
  const binding = new EnvironmentBinding({ mode: "hosted" });
  assert.equal(await binding.checkLaunch({ ...ready, mode: "daemon" }, ready.pid), "launch");
  assert.equal(await binding.checkLaunch(ready, 999), "launch");
  assert.equal(await binding.accept(ready, { ...welcome, hostInstanceId: other }), "launch");
  assert.equal(await binding.accept(ready, { ...welcome, environmentId: other }), "environment_mismatch");
  assert.equal(await binding.accept(ready, { ...welcome, protocolVersion: 21 }), "protocol");
  assert.equal(binding.environmentId, undefined);
});

test("unsupported and unknown capabilities cannot enable actions or subscriptions", () => {
  assert.deepEqual(welcome.capabilities.actions, {
    dispatch: false,
    uploadAttachment: false,
    readImages: false,
    resolveLocal: false,
  });
  assert.deepEqual(welcome.capabilities.streams, { orchestration: true, live: false, providers: false });
  assert.equal(Welcome.safeParse({ ...welcome, mode: "daemon" }).success, false);
});

test("the hosted target rejects a replacement on a cold launch before it can subscribe and prune drafts", async () => {
  const storage = new Map<string, string>();
  const local = {
    getItem: async (key: string) => storage.get(key) ?? null,
    setItem: async (key: string, value: string) => {
      storage.set(key, value);
    },
  };
  const first = new EnvironmentBinding({ mode: "hosted" }, local);
  assert.equal(await first.checkLaunch(ready, ready.pid), null);
  assert.equal(await first.accept(ready, welcome), null);
  const replacement = { ...ready, environmentId: other };
  const cold = new EnvironmentBinding({ mode: "hosted" }, local);
  assert.equal(await cold.checkLaunch(replacement, replacement.pid), "environment_mismatch");
  assert.equal(cold.environmentId, ready.environmentId);
  assert.equal(await cold.checkLaunch(ready, ready.pid), null);
});

test("reading or persisting a binding fails closed when local storage is unavailable or corrupt", async () => {
  let saved: string | null = "broken";
  const binding = new EnvironmentBinding(
    { mode: "hosted" },
    {
      getItem: async () => saved,
      setItem: async () => {
        throw new Error("storage full");
      },
    },
  );
  await assert.rejects(binding.checkLaunch(ready, ready.pid), /Invalid UUID/);
  saved = null;
  assert.equal(await binding.checkLaunch(ready, ready.pid), null);
  await assert.rejects(binding.accept(ready, welcome), /storage full/);
  assert.equal(await binding.checkLaunch({ ...ready, environmentId: other }, ready.pid), "environment_mismatch");
  await assert.rejects(binding.accept(ready, welcome), /storage full/);
});

test("a v30 Host is rejected before the v31 credential exchange", async () => {
  const binding = new EnvironmentBinding({ mode: "hosted" });
  assert.equal(
    await binding.checkLaunch({ ...ready, minProtocolVersion: 30, maxProtocolVersion: 30 }, ready.pid),
    "host_too_old",
  );
  assert.equal(
    await binding.checkLaunch({ ...ready, minProtocolVersion: 32, maxProtocolVersion: 32 }, ready.pid),
    "client_too_old",
  );
});
