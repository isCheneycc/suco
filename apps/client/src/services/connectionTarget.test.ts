import assert from "node:assert/strict";
import { test } from "node:test";
import { HostReady, PROTOCOL_VERSION, SUPPORTED_PROTOCOLS, Welcome } from "@suco/protocol";
import { EnvironmentBinding, HOSTED_ENVIRONMENT_KEY } from "./connectionTarget.ts";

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
  protocolVersion: PROTOCOL_VERSION,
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
  assert.equal(await binding.accept(ready, { ...welcome, protocolVersion: PROTOCOL_VERSION - 1 }), "protocol");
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
  await assert.rejects(binding.checkLaunch(ready, ready.pid), /invalid hosted environment binding/);
  saved = null;
  assert.equal(await binding.checkLaunch(ready, ready.pid), null);
  await assert.rejects(binding.accept(ready, welcome), /storage full/);
  assert.equal(await binding.checkLaunch({ ...ready, environmentId: other }, ready.pid), "environment_mismatch");
  await assert.rejects(binding.accept(ready, welcome), /storage full/);
});

test("S-01: suco.hostedEnvironment persists schemaVersion:1 envelope and fails closed on legacy, newer, invalid, or unread state", async () => {
  assert.equal(HOSTED_ENVIRONMENT_KEY, "suco.hostedEnvironment");

  // 1. Persisted format is `{ schemaVersion: 1, environmentId }` under `suco.hostedEnvironment`.
  const map = new Map<string, string>();
  let writes = 0;
  const local = {
    getItem: async (key: string) => map.get(key) ?? null,
    setItem: async (key: string, value: string) => {
      writes++;
      map.set(key, value);
    },
  };
  const first = new EnvironmentBinding({ mode: "hosted" }, local);
  assert.equal(await first.checkLaunch(ready, ready.pid), null);
  assert.equal(await first.accept(ready, welcome), null);
  assert.equal(writes, 1);
  assert.deepEqual(JSON.parse(map.get(HOSTED_ENVIRONMENT_KEY)!), {
    schemaVersion: 1,
    environmentId: ready.environmentId,
  });

  // 2. Rejects legacy bare UUID, missing/invalid schemaVersion, unsupported higher schemaVersion, bad UUID, and read_error
  // without falling back to first-launch or allowing accept() to overwrite storage.
  const badValues: { label: string; raw?: string; failGet?: Error; pattern: RegExp }[] = [
    { label: "legacy bare UUID", raw: ready.environmentId, pattern: /json_parse/ },
    { label: "legacy quoted UUID", raw: JSON.stringify(ready.environmentId), pattern: /not_object/ },
    {
      label: "missing schemaVersion",
      raw: JSON.stringify({ environmentId: ready.environmentId }),
      pattern: /invalid_version/,
    },
    {
      label: "unsupported schemaVersion",
      raw: JSON.stringify({ schemaVersion: 2, environmentId: ready.environmentId }),
      pattern: /unsupported hosted environment binding schemaVersion 2/,
    },
    {
      label: "invalid UUID inside v1",
      raw: JSON.stringify({ schemaVersion: 1, environmentId: "not-a-uuid" }),
      pattern: /invalid hosted environment binding environmentId/,
    },
    {
      label: "storage read_error",
      failGet: new Error("EIO"),
      pattern: /EIO/,
    },
  ];

  for (const c of badValues) {
    let setCalls = 0;
    const binding = new EnvironmentBinding(
      { mode: "hosted" },
      {
        getItem: async () => {
          if (c.failGet) throw c.failGet;
          return c.raw ?? null;
        },
        setItem: async () => {
          setCalls++;
        },
      },
    );
    await assert.rejects(binding.checkLaunch(ready, ready.pid), c.pattern, c.label);
    await assert.rejects(
      binding.accept(ready, welcome),
      /cannot persist hosted environment binding from state "error"/,
      c.label,
    );
    assert.equal(setCalls, 0, `${c.label}: must never overwrite storage`);
  }

  // 3. Calling accept() without ever checking storage (`#storageState === "unchecked"`) also fails closed.
  let uncheckedWrites = 0;
  const unchecked = new EnvironmentBinding(
    { mode: "hosted" },
    {
      getItem: async () => null,
      setItem: async () => {
        uncheckedWrites++;
      },
    },
  );
  await assert.rejects(
    unchecked.accept(ready, welcome),
    /cannot persist hosted environment binding from state "unchecked"/,
  );
  assert.equal(uncheckedWrites, 0);
});

test("an older Host is rejected as host_too_old and a newer Host as client_too_old", async () => {
  const binding = new EnvironmentBinding({ mode: "hosted" });
  const older = PROTOCOL_VERSION - 1;
  const newer = PROTOCOL_VERSION + 1;
  assert.equal(
    await binding.checkLaunch({ ...ready, minProtocolVersion: older, maxProtocolVersion: older }, ready.pid),
    "host_too_old",
  );
  assert.equal(
    await binding.checkLaunch({ ...ready, minProtocolVersion: newer, maxProtocolVersion: newer }, ready.pid),
    "client_too_old",
  );
});

test("NSH 0.12 Storage semantics: reconnect cannot bypass an unconfirmed binding after a disk flush failure", async () => {
  // Models NSH 0.12 FileStorage: `setItem` stores the value in memory BEFORE rejecting on disk flush failure.
  const memory = new Map<string, string>();
  const disk = new Map<string, string>();
  let flushError: Error | null = Object.assign(
    new Error("the app's storage could not be written: No space left on device (os error 28)"),
    { code: "ENOSPC" },
  );
  let setCalls = 0;
  const storage = {
    getItem: async (key: string) => memory.get(key) ?? null,
    setItem: async (key: string, value: string) => {
      setCalls++;
      memory.set(key, value);
      if (flushError) throw flushError;
      disk.set(key, value);
    },
  };

  const binding = new EnvironmentBinding({ mode: "hosted" }, storage);

  // 1. Initial launch: storage empty -> accept writes to NSH memory then fails disk flush.
  assert.equal(await binding.checkLaunch(ready, ready.pid), null);
  await assert.rejects(binding.accept(ready, welcome), /No space left on device/);
  assert.equal(setCalls, 1);
  assert.equal(disk.has(HOSTED_ENVIRONMENT_KEY), false);

  // 2. Host restarts with the SAME environment while disk is still failing:
  //    checkLaunch reads back the in-memory value, but accept MUST NOT treat it as persisted.
  const restart1 = { ...ready, hostInstanceId: other, pid: 456 };
  const welcome1 = { ...welcome, hostInstanceId: other, hostPid: 456 };
  assert.equal(await binding.checkLaunch(restart1, restart1.pid), null);
  await assert.rejects(binding.accept(restart1, welcome1), /No space left on device/);
  assert.equal(setCalls, 2);
  assert.equal(disk.has(HOSTED_ENVIRONMENT_KEY), false);

  // 3. A different environment is still rejected even while persistence is pending.
  assert.equal(await binding.checkLaunch({ ...ready, environmentId: other }, ready.pid), "environment_mismatch");

  // 4. Once disk flush recovers, the next reconnect persists the binding and confirms it.
  flushError = null;
  const restart2 = { ...ready, hostInstanceId: "62b87d63-8a5b-4353-8532-5e6aebfdf6e4", pid: 789 };
  const welcome2 = { ...welcome, hostInstanceId: restart2.hostInstanceId, hostPid: 789 };
  assert.equal(await binding.checkLaunch(restart2, restart2.pid), null);
  assert.equal(await binding.accept(restart2, welcome2), null);
  assert.equal(setCalls, 3);
  assert.deepEqual(JSON.parse(disk.get(HOSTED_ENVIRONMENT_KEY)!), {
    schemaVersion: 1,
    environmentId: ready.environmentId,
  });

  // 5. Subsequent reconnects after confirmed persistence do not rewrite storage.
  const restart3 = { ...ready, hostInstanceId: "73c87d63-8a5b-4353-8532-5e6aebfdf6e5", pid: 999 };
  const welcome3 = { ...welcome, hostInstanceId: restart3.hostInstanceId, hostPid: 999 };
  assert.equal(await binding.checkLaunch(restart3, restart3.pid), null);
  assert.equal(await binding.accept(restart3, welcome3), null);
  assert.equal(setCalls, 3);

  // 6. If storage enters an error/corrupt state while a persist is pending, accept() still fails closed.
  const corruptMemory = new Map<string, string>();
  let corruptFail = true;
  let corruptSets = 0;
  const corruptBinding = new EnvironmentBinding(
    { mode: "hosted" },
    {
      getItem: async (key) => corruptMemory.get(key) ?? null,
      setItem: async (key, value) => {
        corruptSets++;
        corruptMemory.set(key, value);
        if (corruptFail) throw new Error("ENOSPC");
      },
    },
  );
  assert.equal(await corruptBinding.checkLaunch(ready, ready.pid), null);
  await assert.rejects(corruptBinding.accept(ready, welcome), /ENOSPC/);
  corruptMemory.set(HOSTED_ENVIRONMENT_KEY, "{broken");
  await assert.rejects(corruptBinding.checkLaunch(ready, ready.pid), /invalid hosted environment binding/);
  corruptFail = false;
  await assert.rejects(
    corruptBinding.accept(ready, welcome),
    /cannot persist hosted environment binding from state "error"/,
  );
  assert.equal(corruptSets, 1);
});
