import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import type { RuntimeLaunchSpec, RuntimeObservation, RuntimeResolver, RuntimeUpdater } from "../runtimes/contract.ts";
import { isNewerVersion } from "@suco/shared";
import { StructuredHostError } from "../errors.ts";
import { deferred } from "../testing/fixtures.ts";
import type { CliDetectionOptions } from "./contract.ts";
import type { DetectionResult } from "./detection.ts";
import { FakeAdapter } from "./fake/adapter.ts";
import { ProviderLifecycle } from "./providerLifecycle.ts";
import { ProviderRegistry } from "./registry.ts";

const provider = "antigravity";
const executable = "/bin/agy";
class Probe extends FakeAdapter {
  readonly runtime = {
    provider,
    systemBinaryNames: ["agy"],
    minimumVersion: "1.5.26",
    distribution: null,
    probeVersion: async () => {
      throw new Error("unexpected second probe");
    },
  };
  independentAccountProbe = false;
  account = "first";
  overrideStatus?: DetectionResult;
  applied?: string;
  closes = 0;
  closeGate?: Promise<void>;
  discoveryGate?: Promise<void>;
  override async detect(options?: CliDetectionOptions): Promise<DetectionResult> {
    this.detectCalls++;
    await this.detectGate;
    const version = options?.probedVersion;
    const status: DetectionResult =
      this.overrideStatus ??
      (version
        ? { state: "ready", version, executable, account: { label: "display", plan: null, billing: "unknown" } }
        : { state: "not_installed", message: "missing" });
    if (
      (await options?.beforeCommit?.(status, status.state === "ready" ? this.account : null)) &&
      options?.isCurrentInstallation?.() !== false
    ) {
      this.applied = version;
    }
    return status;
  }
  override async close() {
    this.closes++;
    await this.closeGate;
  }
  override async discover() {
    await this.discoveryGate;
    return super.discover();
  }
}

async function fixture(t: TestContext, source: RuntimeLaunchSpec["source"] = "system") {
  const adapter = new Probe({
    provider,
    discovery: {
      models: [{ id: "m", label: "M", efforts: [], defaultEffort: null, speeds: [], isDefault: true }],
      commands: [],
      plugins: null,
    },
  });
  const disk = {
    source,
    version: "1.6.4" as string | null,
    file: "inode1",
    observations: 0,
    active: 0,
    leased: 0,
    blocked: false,
    drain: async () => {},
    pauses: 0,
    installs: 0,
    checked: [] as (string | null)[],
    failure: "" as string | Error,
    pauseFailure: false,
  };
  const resolver: RuntimeResolver = {
    async resolve() {
      throw new Error("unexpected second resolution");
    },
    isCurrent: (observation) => !observation.launch || observation.fileIdentity === disk.file,
    async observe(): Promise<RuntimeObservation> {
      disk.observations++;
      if (disk.failure instanceof Error) throw disk.failure;
      if (disk.failure) throw new Error(disk.failure);
      const version = disk.version;
      return {
        version,
        fileIdentity: version ? disk.file : null,
        resolvedPath: version ? executable : null,
        launch: !version
          ? null
          : {
              command: executable,
              argsPrefix: [],
              displayPath: executable,
              source: disk.source,
              managedVersion: disk.source === "managed" ? version : null,
            },
      };
    },
    lease() {
      disk.leased++;
      return () => {
        disk.leased--;
      };
    },
    installed: () => ({ managedVersion: null, previousVersion: null }),
    validate() {},
  };
  const updater: RuntimeUpdater = {
    async check(_id, version) {
      disk.checked.push(version);
      return {
        checkedAt: 1,
        latestVersion: "1.6.5",
        hasUpdate: isNewerVersion(version, "1.6.5"),
        canUpdate: false,
        error: null,
      };
    },
    async runUpdate(_id, tx) {
      await tx.drain();
      disk.installs++;
    },
  };
  const registry = new ProviderRegistry([adapter, new FakeAdapter({ provider: "other" })], {
    log() {},
    quotaIntervalMs: 0,
    resolver,
    updater,
    beforeCliSwitch: () => disk.drain(),
    activeTurns: () => disk.active,
    hasBindings: () => disk.blocked,
    onIdentityChange(id) {
      assert.equal(id, provider);
      if (disk.pauseFailure) throw new Error("storage failure");
      disk.pauses++;
    },
  });
  t.after(() => registry.stop());
  const initial = await registry.refresh(provider);
  assert.equal(initial.status.state, "ready");
  const snapshot = () => registry.snapshot(provider)!;
  const refresh = () => registry.refresh(provider);
  const release = () => registry.notifyIdle(provider);
  return { adapter, disk, registry, snapshot, initial, refresh, release };
}

test("two live turns keep their models and quota across an external upgrade, then adopt the latest disk version once", async (t) => {
  const { adapter, disk, registry, snapshot, initial, release } = await fixture(t);
  disk.active = 2;
  disk.version = "1.6.5";
  await registry.checkUpdateQuiet(provider);
  assert.equal(disk.observations, 2);
  assert.equal(adapter.detectCalls, 1);
  assert.equal(snapshot().status, initial.status);
  assert.equal(snapshot().models, initial.models);
  assert.equal(snapshot().quota, initial.quota);
  assert.deepEqual(snapshot().pendingSwitch, { reason: "version", detectedVersion: "1.6.5" });
  assert.equal(snapshot().update?.hasUpdate, false);
  assert.deepEqual(disk.checked, ["1.6.5"]);
  await registry.checkUpdates(provider);
  registry.assertAdmission(provider);
  disk.active--;
  release();
  await setImmediate();
  assert.equal(adapter.closes, 0);
  disk.version = "1.6.6";
  disk.active--;
  release();
  release();
  await setImmediate();
  assert.equal(adapter.closes, 1);
  assert.equal(adapter.applied, "1.6.6");
  assert.equal(snapshot().pendingSwitch, undefined);
  assert.equal(disk.pauses, 0);
});

test("a withdrawn replacement needs no restart, a same-version file replacement does", async (t) => {
  const { adapter, disk, refresh, release, snapshot } = await fixture(t);
  disk.active = 1;
  disk.version = "1.6.5";
  await refresh();
  disk.version = "1.6.4";
  disk.active = 0;
  release();
  await setImmediate();
  assert.equal(snapshot().pendingSwitch, undefined);
  assert.equal(adapter.closes, 0);
  disk.file = "inode2";
  await refresh();
  assert.equal(adapter.closes, 1);
});

test("new work during drain wins; new work during verification waits only for adoption", async (t) => {
  const { registry, adapter, disk, refresh, release } = await fixture(t);
  disk.version = "1.6.5";
  disk.drain = async () => {
    disk.active = 1;
  };
  await refresh();
  assert.equal(adapter.closes, 0);
  const closed = deferred(),
    verified = deferred(),
    discovered = deferred();
  adapter.closeGate = closed.promise;
  adapter.detectGate = verified.promise;
  adapter.discoveryGate = discovered.promise;
  disk.drain = async () => {};
  disk.active = 0;
  release();
  await setImmediate();
  assert.equal(adapter.closes, 1);
  const calls: string[] = [];
  const waiters = [1, 2].map(() =>
    registry.withOperation(provider, async () => {
      calls.push(adapter.applied!);
    }),
  );
  await registry.withOperation("other", async () => {});
  closed.resolve();
  await setImmediate();
  assert.deepEqual(calls, []);
  verified.resolve();
  await Promise.all(waiters);
  assert.deepEqual(calls, ["1.6.5", "1.6.5"]);
  discovered.resolve();
});

test("a failed verification unblocks waiters with the new failure, never the old ready", async (t) => {
  const { registry, adapter, disk, refresh, snapshot } = await fixture(t);
  disk.version = "1.6.5";
  const gate = deferred();
  adapter.detectGate = gate.promise;
  adapter.overrideStatus = { state: "error", at: 100, message: "failed to verify" };
  const updating = refresh();
  await setImmediate();
  const result = registry.awaitAdmission(provider);
  gate.resolve();
  await assert.rejects(result, /failed to verify/);
  await updating;
  assert.equal(snapshot().status.state, "error");
});

test("native users, services and leases survive deferral and block manual installation", async (t) => {
  const { adapter, disk, registry, refresh, release } = await fixture(t, "managed");
  const gate = deferred();
  const busy = registry.withOperation(provider, () => gate.promise);
  const install = () => registry.updateProvider(provider, { activeTurns: () => 0, closeIdleSessions: async () => {} });
  disk.version = "1.6.5";
  await refresh();
  assert.equal(disk.leased, 1);
  assert.equal(adapter.closes, 0);
  await assert.rejects(install, { reason: "provider_runtime_busy" });
  disk.blocked = true;
  gate.resolve();
  await busy;
  await setImmediate();
  await assert.rejects(install, { reason: "provider_runtime_busy" });
  await setImmediate();
  assert.equal(disk.installs, 0);
  assert.equal(adapter.closes, 0);
  disk.blocked = false;
  release();
  await setImmediate();
  assert.equal(adapter.closes, 1);
  assert.equal(adapter.applied, "1.6.5");
  assert.equal(disk.leased, 1);
  await registry.stop();
  assert.equal(disk.leased, 0);
});

for (const reason of ["account", "source"] as const) {
  test(reason + " changes pause old work before drain and invalidate old requests even after rebind", async (t) => {
    const { registry, adapter, disk, refresh, release, snapshot } = await fixture(t);
    const identity = registry.identityEpoch(provider);
    disk.active = 1;
    if (reason === "account") {
      adapter.independentAccountProbe = true;
      adapter.account = "another-private-identity";
      disk.version = "1.6.5";
    } else disk.source = "custom";
    await refresh();
    assert.deepEqual(snapshot().pendingSwitch, { reason });
    assert.equal(snapshot().models, null);
    adapter.pushQuota({ state: "unavailable", message: "stale", updatedAt: 1 });
    assert.equal(snapshot().quota, null);
    assert.doesNotMatch(JSON.stringify(snapshot()), /another-private-identity/);
    assert.throws(() => registry.assertAdmission(provider), { reason: "provider_rebind_required" });
    const blockedIdentity = registry.identityEpoch(provider);
    disk.failure = "version probe timed out";
    await refresh();
    assert.throws(() => registry.assertAdmission(provider), { reason: "provider_rebind_required" });
    disk.failure = "";
    assert.equal(adapter.closes, 0);
    disk.active = 0;
    release();
    await setImmediate();
    assert.equal(disk.pauses, 1);
    assert.equal(adapter.closes, 1);
    assert.equal(snapshot().pendingSwitch, undefined);
    registry.assertAdmission(provider);
    assert.throws(() => registry.assertAdmission(provider, identity), { reason: "provider_rebind_required" });
    assert.throws(() => registry.assertAdmission(provider, blockedIdentity), { reason: "provider_rebind_required" });
  });
}

test("queue persistence failure cannot silently unblock the replacement account", async (t) => {
  const { registry, adapter, disk, refresh } = await fixture(t);
  adapter.account = "second";
  disk.pauseFailure = true;
  await refresh();
  assert.throws(() => registry.assertAdmission(provider), { reason: "provider_rebind_required" });
  disk.pauseFailure = false;
  await refresh();
  assert.equal(disk.pauses, 1);
  registry.assertAdmission(provider);
});

for (const stage of ["drain", "close"] as const) {
  test("a missing CLI restored during " + stage + " never publishes a stale uninstall", async (t) => {
    const { registry, adapter, disk, refresh, snapshot } = await fixture(t);
    const gate = deferred();
    const states: string[] = [];
    registry.onChange((s) => {
      if (s.provider === provider) states.push(s.status.state);
    });
    disk.version = null;
    if (stage === "drain") disk.drain = () => gate.promise;
    else adapter.closeGate = gate.promise;
    const running = refresh();
    await setImmediate();
    assert.equal(adapter.closes, stage === "close" ? 1 : 0);
    disk.version = "1.6.5";
    disk.file = "inode2";
    gate.resolve();
    await running;
    assert.equal(states.includes("not_installed"), false);
    assert.equal(adapter.applied, disk.version);
    assert.equal(adapter.closes, 1);
    assert.equal(disk.installs, 0);
    assert.equal(snapshot().models?.[0]?.id, "m");
    await registry.awaitAdmission(provider);
  });
}

test("a temporarily missing entry restored unchanged does not close the working CLI", async (t) => {
  const { adapter, disk, refresh, snapshot } = await fixture(t);
  disk.version = null;
  disk.drain = async () => {
    disk.version = "1.6.4";
  };
  await refresh();
  assert.equal(adapter.closes, 0);
  assert.equal(snapshot().status.state, "ready");
});

test("uninstall while busy blocks new work and disable invalidates the scheduled retry", async (t) => {
  const { registry, disk, adapter, refresh, release, snapshot } = await fixture(t);
  disk.active = 1;
  disk.version = null;
  await refresh();
  assert.equal(snapshot().status.state, "not_installed");
  assert.throws(() => registry.assertAdmission(provider), /missing/);
  const afterUninstall = disk.observations;
  await registry.setDisabledProviders([provider]);
  disk.active = 0;
  release();
  await setImmediate();
  assert.equal(adapter.closes, 0);
  assert.equal(disk.observations, afterUninstall);
});

test("a superseded standalone quota read cannot hold the old runtime or publish over its replacement", async (t) => {
  const { registry, adapter, disk, refresh, snapshot } = await fixture(t);
  const pending = deferred();
  const read = adapter.readQuota.bind(adapter);
  adapter.readQuota = async () => {
    await pending.promise;
    return { state: "unavailable", message: "old", updatedAt: 1 };
  };
  const wait = registry.refreshQuota(provider);
  adapter.readQuota = read;
  disk.version = "1.6.5";
  await refresh();
  assert.equal(adapter.applied, "1.6.5");
  assert.equal((await wait)?.quota?.state, "ok");
  pending.resolve();
  await setImmediate();
  assert.equal(snapshot().quota?.state, "ok");
});

test("changing the executable mid-probe invalidates update actions without breaking a working binding", async (t) => {
  const { adapter, disk, snapshot, initial, refresh, release } = await fixture(t);
  disk.active = 1;
  disk.failure = new StructuredHostError("provider_install_changed", "CLI replaced");
  await refresh();
  assert.equal(snapshot().status, initial.status);
  assert.equal(snapshot().models, initial.models);
  assert.equal(snapshot().quota, initial.quota);
  assert.equal(snapshot().update?.error, "CLI replaced");
  assert.equal(adapter.closes, 0);
  disk.failure = "";
  disk.version = "1.6.5";
  await refresh();
  assert.equal(snapshot().pendingSwitch?.reason, "version");
  disk.active = 0;
  release();
  await setImmediate();
  assert.equal(adapter.applied, "1.6.5");
});

test("a timeout before detaching preserves the binding and reports a failed manual check", async (t) => {
  const { registry, adapter, disk, snapshot, initial } = await fixture(t);
  disk.failure = "CLI version timed out";
  await registry.checkUpdates(provider);
  assert.equal(snapshot().status, initial.status);
  assert.equal(snapshot().models, initial.models);
  assert.equal(snapshot().quota, initial.quota);
  assert.equal(snapshot().update?.error, disk.failure);
  assert.equal(adapter.closes, 0);
  assert.equal(disk.checked.length, 0);
  disk.failure = "";
  await registry.checkUpdates(provider);
  assert.equal(snapshot().update?.hasUpdate, true);
});

test("a service release during the last drain check wakes a single retry", async (t) => {
  const { registry, adapter, disk, refresh, release } = await fixture(t);
  disk.version = "1.6.5";
  disk.blocked = true;
  let drains = 0;
  disk.drain = async () => {
    drains++;
    if (drains === 1) {
      queueMicrotask(() => {
        queueMicrotask(() => {
          disk.blocked = false;
          release();
        });
      });
    }
  };
  await refresh();
  await setImmediate();
  assert.equal(drains, 2);
  assert.equal(adapter.closes, 1);
  registry.assertAdmission(provider);
});

test("an account change on a shared server requires checking the replacement before new work", async (t) => {
  const { registry, adapter, snapshot, refresh } = await fixture(t);
  adapter.account = "replacement";
  adapter.close = async () => {
    adapter.overrideStatus = { state: "error", at: 1, message: "replacement unavailable" };
  };
  await refresh();
  assert.equal(adapter.detectCalls, 3);
  assert.equal(snapshot().status.state, "error");
  assert.throws(() => registry.assertAdmission(provider), { reason: "provider_rebind_required" });
});

test("account evidence compares shared ids before email and does not treat missing fields as switches", () => {
  const life = new ProviderLifecycle(() => {});
  life.accept(undefined, "chatgpt:email:one@example.test", true);
  assert.equal(life.accountChanged("chatgpt:id:1", "One@example.test"), false);
  assert.equal(life.accountChanged("chatgpt:id:1"), false);
  assert.equal(life.accountChanged("chatgpt:id:2", "two@example.test"), true);
  life.accept(undefined, "chatgpt:id:1", true, "One@example.test");
  assert.equal(life.accountChanged("chatgpt:id:1", "renamed@example.test"), false);
  assert.equal(life.accountChanged("chatgpt:email:one@example.test"), false);
  life.accept(undefined, "chatgpt:email:one@example.test", true);
  assert.equal(life.accountChanged("chatgpt:id:2", "one@example.test"), true);
  assert.equal(life.accountChanged("chatgpt:email:other@example.test"), true);
  assert.equal(life.accountChanged(null), false);
});

test("a failed manual check reports its own error while retaining the working catalog and clears it on success", async (t) => {
  const { registry, disk, initial, snapshot } = await fixture(t);
  disk.failure = "observation timed out";
  await assert.rejects(registry.recheck(provider), /observation timed out/);
  assert.equal(snapshot().models, initial.models);
  assert.equal(snapshot().status, initial.status);
  disk.failure = "";
  const checked = await registry.recheck(provider);
  assert.equal(checked.status.state, "ready");
  assert.equal(checked.update?.error ?? null, null);
});

for (const stage of ["account", "drain", "close"] as const) {
  test("a replacement during " + stage + " discards the first candidate and rechecks before publication", async (t) => {
    const { registry, disk, adapter, refresh, snapshot } = await fixture(t);
    const gate = deferred();
    const seen: string[] = [];
    registry.onChange((s) => {
      if (s.provider === provider && s.status.state === "ready") seen.push(s.status.version);
    });
    disk.file = "candidate";
    disk.version = "1.6.5";
    if (stage === "account") {
      adapter.independentAccountProbe = true;
      adapter.detectGate = gate.promise;
    } else if (stage === "drain") disk.drain = () => gate.promise;
    else adapter.closeGate = gate.promise;
    const running = refresh();
    await setImmediate();
    assert.equal(adapter.closes, stage === "close" ? 1 : 0);
    disk.file = "replacement";
    disk.version = stage === "close" ? "1.6.3" : "1.6.6";
    gate.resolve();
    await running;
    assert.equal(disk.observations, 3);
    assert.equal(adapter.closes, 1);
    assert.equal(adapter.applied, disk.version);
    assert.equal(seen.includes("1.6.5"), false);
    assert.equal(snapshot().pendingSwitch, undefined);
    await registry.awaitAdmission(provider);
  });
}

test("repeated replacements after close stop retrying and never restore the detached ready binding", async (t) => {
  const { registry, adapter, refresh, disk, snapshot } = await fixture(t);
  disk.version = "1.6.5";
  adapter.close = async () => {
    disk.file = "third";
    disk.failure = new StructuredHostError("provider_install_changed", "still changing");
  };
  await refresh();
  assert.equal(disk.observations, 3);
  assert.equal(snapshot().status.state, "error");
  assert.equal(snapshot().runtime?.externalUpdate, undefined);
  await assert.rejects(registry.awaitAdmission(provider), /still changing/);
});
