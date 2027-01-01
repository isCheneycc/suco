import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  CLIENT_STORAGE,
  createLastThreadStorageController,
  isQuotaStorageError,
  parseLastThreadStorage,
  parseModelNamesStorage,
  parseStorageEnvelope,
  readLastThreadStorage,
  readModelNamesStorage,
  readStorageEnvelope,
  serializeLastThread,
  serializeModelNames,
  serializeVersionedPayload,
  type ReadableStorage,
  type WritableStorage,
} from "./clientStorage.ts";

function mockStorage(initial?: Record<string, string>, fail?: { get?: Error; set?: Error }) {
  const data = new Map<string, string>(Object.entries(initial ?? {}));
  let sets = 0;
  const storage: WritableStorage = {
    async getItem(key) {
      if (fail?.get) throw fail.get;
      return data.get(key) ?? null;
    },
    async setItem(key, value) {
      if (fail?.set) throw fail.set;
      sets++;
      data.set(key, value);
    },
  };
  return { storage, data, sets: () => sets };
}

describe("CLIENT_STORAGE registry and envelope helpers", () => {
  test("parseStorageEnvelope distinguishes missing, ok, invalid_format, and unsupported_version", () => {
    assert.deepEqual(parseStorageEnvelope(null, 1), { status: "missing" });

    const ok = parseStorageEnvelope(serializeVersionedPayload(1, { a: 1 }), 1);
    assert.equal(ok.status, "ok");
    if (ok.status === "ok") {
      assert.equal(ok.version, 1);
      assert.deepEqual(ok.payload, { schemaVersion: 1, a: 1 });
    }

    const badJson = parseStorageEnvelope("{broken", 1);
    assert.equal(badJson.status, "invalid_format");
    if (badJson.status === "invalid_format") assert.equal(badJson.reason, "json_parse");

    for (const raw of ["[]", '"str"', "123", "true", "null"]) {
      const res = parseStorageEnvelope(raw, 1);
      assert.deepEqual(res, { status: "invalid_format", reason: "not_object" }, raw);
    }

    for (const payload of [
      {},
      { version: 1 },
      { schemaVersion: 0 },
      { schemaVersion: -1 },
      { schemaVersion: 1.5 },
      { schemaVersion: "1" },
      { schemaVersion: null },
    ]) {
      assert.deepEqual(
        parseStorageEnvelope(JSON.stringify(payload), 1),
        { status: "invalid_format", reason: "invalid_version" },
        JSON.stringify(payload),
      );
    }

    assert.deepEqual(parseStorageEnvelope(JSON.stringify({ schemaVersion: 2, a: 1 }), 1), {
      status: "unsupported_version",
      found: 2,
      supported: 1,
    });
  });

  test("readStorageEnvelope captures storage getItem failures as read_error", async () => {
    const failing: ReadableStorage = {
      async getItem() {
        throw new Error("disk offline");
      },
    };
    const res = await readStorageEnvelope(failing, CLIENT_STORAGE.ui);
    assert.equal(res.status, "read_error");
    if (res.status === "read_error") assert.equal(res.message, "disk offline");
  });
});

describe("suco.lastThread storage", () => {
  test("round-trips versioned threadId, rejects legacy bare string, and blocks overwrite on newer version or read error", async () => {
    // Missing
    assert.deepEqual(parseLastThreadStorage(null), { status: "missing" });
    const empty = mockStorage();
    assert.deepEqual(await readLastThreadStorage(empty.storage), { threadId: null, blocked: false });

    // Save & read back
    const serialized = serializeLastThread("thread-42");
    assert.deepEqual(JSON.parse(serialized), { schemaVersion: 1, threadId: "thread-42" });
    assert.deepEqual(parseLastThreadStorage(serialized), { status: "ok", threadId: "thread-42" });
    const saved = mockStorage({ [CLIENT_STORAGE.lastThread.key]: serialized });
    assert.deepEqual(await readLastThreadStorage(saved.storage), { threadId: "thread-42", blocked: false });

    // Legacy bare string (not JSON / not object) & empty/missing threadId rejected
    assert.equal(parseLastThreadStorage("thread-42").status, "invalid_format");
    assert.equal(parseLastThreadStorage(JSON.stringify("thread-42")).status, "invalid_format");
    assert.equal(parseLastThreadStorage(JSON.stringify({ threadId: "thread-42" })).status, "invalid_format");
    assert.deepEqual(parseLastThreadStorage(JSON.stringify({ schemaVersion: 1, threadId: "   " })), {
      status: "invalid_format",
      reason: "invalid_thread_id",
    });

    // Legacy suffixed key is ignored
    const legacyOnly = mockStorage({ "suco.lastThread.v2": "thread-old" });
    assert.deepEqual(await readLastThreadStorage(legacyOnly.storage), { threadId: null, blocked: false });

    // Unsupported version blocks overwriting higher-version data
    const newer = mockStorage({ [CLIENT_STORAGE.lastThread.key]: JSON.stringify({ schemaVersion: 2, threadId: "t" }) });
    assert.deepEqual(await readLastThreadStorage(newer.storage), { threadId: null, blocked: true });

    // Read error blocks overwriting unreadable data
    const failed = mockStorage({}, { get: new Error("EIO") });
    assert.deepEqual(await readLastThreadStorage(failed.storage), { threadId: null, blocked: true });
  });

  test("R1-7: createLastThreadStorageController eagerly blocks writes on schemaVersion:2 / read_error even without read() or during concurrent startup", async () => {
    // 1. launchView === "home": read() is never called; init() probes eagerly and write() never clobbers v2.
    {
      const v2Raw = JSON.stringify({ schemaVersion: 2, threadId: "future-thread" });
      const m = mockStorage({ [CLIENT_STORAGE.lastThread.key]: v2Raw });
      const ctrl = createLastThreadStorageController(m.storage);
      await ctrl.init();
      await ctrl.write("thread-from-home");
      assert.equal(m.sets(), 0, "must not overwrite schemaVersion:2 under launchView=home");
      assert.equal(m.data.get(CLIENT_STORAGE.lastThread.key), v2Raw);
    }

    // 2. Concurrent write() called BEFORE init() resolves still waits for probe and refuses to clobber v2.
    {
      const v2Raw = JSON.stringify({ schemaVersion: 2, threadId: "future-thread" });
      let resolveGet!: (val: string | null) => void;
      let sets = 0;
      const storage: WritableStorage = {
        getItem: () => new Promise<string | null>((r) => (resolveGet = r)),
        setItem: async () => {
          sets++;
        },
      };
      const ctrl = createLastThreadStorageController(storage);
      const initP = ctrl.init();
      const writeP = ctrl.write("thread-early");
      resolveGet(v2Raw);
      await Promise.all([initP, writeP]);
      assert.equal(sets, 0, "early concurrent write waits for probe and respects blocked state");
    }

    // 3. read_error also blocks subsequent writes even without calling read().
    {
      const m = mockStorage({}, { get: new Error("storage offline") });
      const ctrl = createLastThreadStorageController(m.storage);
      await ctrl.init();
      await ctrl.write("thread-after-error");
      assert.equal(m.sets(), 0);
    }

    // 4. Missing storage allows write() to persist schemaVersion:1 normally.
    {
      const m = mockStorage();
      const ctrl = createLastThreadStorageController(m.storage);
      await ctrl.init();
      await ctrl.write("thread-1");
      assert.equal(m.sets(), 1);
      assert.deepEqual(JSON.parse(m.data.get(CLIENT_STORAGE.lastThread.key)!), {
        schemaVersion: 1,
        threadId: "thread-1",
      });
    }
  });
});

describe("suco.modelNames storage", () => {
  test("round-trips versioned map, rejects legacy bare map and schemaVersion leakage, and guards unsupported/read_error", async () => {
    // Missing
    assert.deepEqual(parseModelNamesStorage(null), { status: "missing" });
    const empty = mockStorage();
    assert.deepEqual(await readModelNamesStorage(empty.storage), { names: {}, blocked: false });

    // Save & read back
    const raw = serializeModelNames({ "codex/gpt-6.2-sol": "GPT-6.2 Sol" });
    assert.deepEqual(JSON.parse(raw), {
      schemaVersion: 1,
      names: { "codex/gpt-6.2-sol": "GPT-6.2 Sol" },
    });
    assert.deepEqual(parseModelNamesStorage(raw), {
      status: "ok",
      names: { "codex/gpt-6.2-sol": "GPT-6.2 Sol" },
    });

    // Ignores non-string values inside `names` and never treats top-level schemaVersion as a model name
    const mixed = JSON.stringify({
      schemaVersion: 1,
      names: { "codex/m1": "Model 1", "codex/bad": 123, "": "empty-key" },
    });
    assert.deepEqual(parseModelNamesStorage(mixed), { status: "ok", names: { "codex/m1": "Model 1" } });

    // Legacy bare map stored under the same key `suco.modelNames` (no schemaVersion) is rejected as invalid_format
    // and leaves blocked=false so fresh live catalogs can rebuild it in the new format.
    const legacyBare = mockStorage({
      [CLIENT_STORAGE.modelNames.key]: JSON.stringify({ "codex/m1": "Legacy Model" }),
    });
    assert.equal(parseModelNamesStorage(legacyBare.data.get(CLIENT_STORAGE.modelNames.key)!).status, "invalid_format");
    assert.deepEqual(await readModelNamesStorage(legacyBare.storage), { names: {}, blocked: false });

    // Missing or non-object `names` rejected
    assert.deepEqual(parseModelNamesStorage(JSON.stringify({ schemaVersion: 1, names: [] })), {
      status: "invalid_format",
      reason: "invalid_names",
    });

    // Unsupported version & read_error block automatic overwrite
    const newer = mockStorage({ [CLIENT_STORAGE.modelNames.key]: JSON.stringify({ schemaVersion: 2, names: {} }) });
    assert.deepEqual(await readModelNamesStorage(newer.storage), { names: {}, blocked: true });

    const failed = mockStorage({}, { get: new Error("storage locked") });
    assert.deepEqual(await readModelNamesStorage(failed.storage), { names: {}, blocked: true });
  });
});

describe("isQuotaStorageError", () => {
  test("isQuotaStorageError matches app storage quota refusals and excludes OS disk-write I/O errors", () => {
    // NSH 0.12+ app-storage 5 MB quota refusal
    const nshQuota = Object.assign(new Error("storage is full: 5242881 bytes would exceed the quota of 5242880"), {
      code: "ERR_NSH_QUOTA_EXCEEDED",
    });
    assert.equal(isQuotaStorageError(nshQuota), true);
    assert.equal(isQuotaStorageError({ code: "ERR_NSH_QUOTA_EXCEEDED" }), true);
    assert.equal(isQuotaStorageError(new Error("ERR_NSH_QUOTA_EXCEEDED")), true);

    // Web / DOM quota errors
    assert.equal(isQuotaStorageError(Object.assign(new Error("limit"), { name: "QuotaExceededError" })), true);
    assert.equal(isQuotaStorageError(Object.assign(new Error("limit"), { name: "NS_ERROR_DOM_QUOTA_REACHED" })), true);
    assert.equal(isQuotaStorageError({ code: 22 }), true);
    assert.equal(isQuotaStorageError({ code: 1014 }), true);
    assert.equal(isQuotaStorageError(new Error("QuotaExceededError: storage full")), true);

    // Disk-write I/O failures (including NSH 0.12+ flush rejections with `ENOSPC` / `EDQUOT` / `EACCES` / `EIO`)
    // MUST NOT trigger lossy shrinking because NSH already retains the full value in memory for the next flush.
    const enospc = Object.assign(
      new Error("the app's storage could not be written: No space left on device (os error 28)"),
      { code: "ENOSPC" },
    );
    const edquot = Object.assign(
      new Error("the app's storage could not be written: Disk quota exceeded (os error 69)"),
      { code: "EDQUOT" },
    );
    const eacces = Object.assign(new Error("the app's storage could not be written: Permission denied"), {
      code: "EACCES",
    });
    assert.equal(isQuotaStorageError(enospc), false);
    assert.equal(isQuotaStorageError(edquot), false);
    assert.equal(isQuotaStorageError(eacces), false);
    assert.equal(isQuotaStorageError(new Error("ENOSPC: no space left on device")), false);
    assert.equal(isQuotaStorageError(new Error("EDQUOT: disk quota exceeded")), false);
    assert.equal(isQuotaStorageError(new Error("the app's storage could not be written: Disk quota exceeded")), false);
    assert.equal(isQuotaStorageError(new Error("the app's storage could not be written: storage is full")), false);
    assert.equal(isQuotaStorageError(Object.assign(new Error("storage is full"), { code: "EIO" })), false);
    assert.equal(isQuotaStorageError(new Error("Disk quota exceeded")), false);
    assert.equal(isQuotaStorageError(new Error("deadline exceeded")), false);
    assert.equal(isQuotaStorageError(new Error("EIO: disk busy")), false);
  });
});
