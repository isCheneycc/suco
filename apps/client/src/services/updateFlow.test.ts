import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CLIENT_STORAGE, type WritableStorage } from "../stores/clientStorage.ts";
import { withFallbackLocale } from "../stores/i18n.ts";
import {
  cachedNotesForVersion,
  createUpdatePrefsPersistence,
  DEFAULT_UPDATE_PREFS,
  loadUpdatePrefs,
  MAX_CACHED_NOTES_CHARS,
  normalizeReleaseNotes,
  parseUpdatePrefsStorage,
  pendingUpdateAnnouncement,
  releasesPageUrl,
  serializeUpdatePrefs,
  showsUpdateButton,
  updateButtonMeta,
  type UpdateInfo,
  type UpdatePrefs,
  updateFlow,
  type UpdateFlowDeps,
  type UpdateState,
} from "./updateFlow.ts";

const v = (version: string, canInstall = true, notes?: string | null): UpdateInfo => ({
  version,
  canInstall,
  url: `https://x/${version}`,
  ...(notes !== undefined ? { notes } : {}),
});

interface Deferred {
  resolve: (value?: unknown) => void;
  reject: (error: unknown) => void;
}

/** A flow whose NSH calls settle when the test says, recording them in order. */
function harness(options: { currentVersion?: string } = {}) {
  const log: string[] = [];
  const checks: Deferred[] = [];
  const downloads: (Deferred & { progress: (received: number, total: number | null) => void })[] = [];
  const installs: Deferred[] = [];
  const saved: UpdatePrefs[] = [];
  let last: UpdateState<UpdateInfo> | null = null;
  const pending = <T>(list: Deferred[], extra: object = {}) =>
    new Promise<T>((resolve, reject) => list.push({ resolve: resolve as (value?: unknown) => void, reject, ...extra }));
  const deps: UpdateFlowDeps<UpdateInfo> = {
    currentVersion: options.currentVersion,
    check: () => {
      log.push("check");
      return pending<UpdateInfo | null>(checks);
    },
    download: (progress) => {
      log.push("download");
      return pending<void>(downloads, { progress });
    },
    installAndRestart: () => {
      log.push("installAndRestart");
      return pending<void>(installs);
    },
    installOnQuit: () => {
      log.push("installOnQuit");
      return pending<void>(installs);
    },
    openUrl: (url) => log.push(`open:${url}`),
    savePrefs: (prefs) => {
      saved.push(prefs);
    },
    changed: (state) => (last = state),
    failed: (what) => log.push(`failed:${what}`),
  };
  const flow = updateFlow(deps);
  return { flow, log, checks, downloads, installs, saved, state: () => last ?? flow.state() };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

test("prefs: versioned suco.updates round-trips and rejects missing, legacy, malformed, or unsupported envelopes", () => {
  assert.equal(CLIENT_STORAGE.updates.key, "suco.updates");
  assert.deepEqual(parseUpdatePrefsStorage(null), { status: "missing", prefs: DEFAULT_UPDATE_PREFS });
  assert.deepEqual(parseUpdatePrefsStorage("{").prefs, DEFAULT_UPDATE_PREFS);
  assert.deepEqual(parseUpdatePrefsStorage("[1]").prefs, DEFAULT_UPDATE_PREFS);
  // Legacy unversioned payload is rejected instead of migrated.
  const legacy = parseUpdatePrefsStorage('{"skipped":"0.2.0","auto":true}');
  assert.equal(legacy.status, "invalid_format");
  assert.deepEqual(legacy.prefs, DEFAULT_UPDATE_PREFS);
  assert.deepEqual(
    parseUpdatePrefsStorage(JSON.stringify({ schemaVersion: 1, skipped: 3, auto: "yes" })).prefs,
    DEFAULT_UPDATE_PREFS,
  );

  const saved = serializeUpdatePrefs({ skipped: "0.2.0", auto: true });
  assert.deepEqual(JSON.parse(saved), { schemaVersion: 1, skipped: "0.2.0", auto: true });
  assert.deepEqual(parseUpdatePrefsStorage(saved), { status: "ok", prefs: { skipped: "0.2.0", auto: true } });

  const newer = parseUpdatePrefsStorage(JSON.stringify({ schemaVersion: 2, skipped: "0.2.0", auto: true }));
  assert.deepEqual(newer, {
    status: "unsupported_version",
    found: 2,
    supported: 1,
    prefs: DEFAULT_UPDATE_PREFS,
  });
});

test("S-01: loadUpdatePrefs ignores legacy updates/prompt.json and suco.updates.v1, and blocks writes on newer/read_error", async () => {
  // Isolated temp directory simulating a legacy NSH `updates/prompt.json` left on disk.
  const dir = await mkdtemp(join(tmpdir(), "suco-updates-s01-"));
  const promptPath = join(dir, "updates", "prompt.json");
  const legacyPromptContent = '{"automatic":true,"skipped":"0.2.0"}';
  try {
    await mkdir(join(dir, "updates"), { recursive: true });
    await writeFile(promptPath, legacyPromptContent, "utf8");

    const store = new Map<string, string>([["suco.updates.v1", '{"skipped":"0.2.0","auto":true}']]);
    let writes = 0;
    const storage = {
      getItem: async (key: string) => store.get(key) ?? null,
      setItem: async (key: string, value: string) => {
        writes++;
        store.set(key, value);
      },
    };

    const loaded = await loadUpdatePrefs(storage);
    assert.deepEqual(loaded, { prefs: DEFAULT_UPDATE_PREFS, blocked: false });
    assert.equal(writes, 0, "must not write on missing suco.updates");
    assert.equal(store.get("suco.updates.v1"), '{"skipped":"0.2.0","auto":true}', "must not delete legacy key");
    assert.equal(await readFile(promptPath, "utf8"), legacyPromptContent, "must not read or delete prompt.json");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }

  // Unsupported higher version -> defaults + blocked=true.
  const newer = await loadUpdatePrefs({
    getItem: async () => JSON.stringify({ schemaVersion: 2, skipped: "0.9.0", auto: true }),
  });
  assert.deepEqual(newer.prefs, DEFAULT_UPDATE_PREFS);
  assert.equal(newer.blocked, true);

  // Storage read_error -> defaults + blocked=true.
  const failed = await loadUpdatePrefs({
    getItem: async () => {
      throw new Error("storage unavailable");
    },
  });
  assert.deepEqual(failed.prefs, DEFAULT_UPDATE_PREFS);
  assert.equal(failed.blocked, true);
  assert.equal(failed.error, "storage unavailable");
});

test("at launch a newer version updates stage silently without opening the dialog; up to date or a failed check shows nothing", async () => {
  for (const outcome of [v("0.2.0"), null, new Error("offline")] as const) {
    const h = harness();
    const started = h.flow.start(DEFAULT_UPDATE_PREFS);
    if (outcome instanceof Error) h.checks[0]!.reject(outcome);
    else h.checks[0]!.resolve(outcome);
    await started;
    assert.equal(h.state().dialog, null, "launch check never opens the update dialog automatically");
    assert.equal(showsUpdateButton(h.state())?.version, outcome && "version" in outcome ? "0.2.0" : undefined);
    assert.equal(h.state().stage.kind, outcome && "version" in outcome ? "available" : "none");
  }

  // Manual checkNow() after a silent launch find still opens the dialog as expected.
  const manual = harness();
  const started = manual.flow.start(DEFAULT_UPDATE_PREFS);
  manual.checks[0]!.resolve(v("0.2.0"));
  await started;
  assert.equal(manual.state().dialog, null);
  const now = manual.flow.checkNow();
  assert.deepEqual(manual.state().dialog, { kind: "checking" });
  manual.checks[1]!.resolve(v("0.2.0"));
  await now;
  assert.deepEqual(manual.state().dialog, { kind: "update" });
});

test("a skipped version: quiet checks show neither the dialog nor the button, the user's check shows it", async () => {
  const h = harness();
  const started = h.flow.start({ skipped: "0.2.0", auto: true });
  h.checks[0]!.resolve(v("0.2.0"));
  await started;
  assert.equal(h.state().dialog, null);
  assert.equal(showsUpdateButton(h.state()), null);
  assert.deepEqual(h.log, ["check"], "a skipped version does not install itself either");

  const now = h.flow.checkNow();
  assert.deepEqual(h.state().dialog, { kind: "checking" });
  h.checks[1]!.resolve(v("0.2.0"));
  await now;
  assert.deepEqual(h.state().dialog, { kind: "update" });
  assert.equal(h.state().stage.kind, "available");

  // A newer one than the skipped version shows again.
  h.flow.close();
  const tick = h.flow.tick();
  h.checks[2]!.resolve(v("0.3.0"));
  await tick;
  assert.equal(showsUpdateButton(h.state())?.version, "0.3.0");
});

test("skip: kept, the dialog closes and the button goes", async () => {
  const h = harness();
  const now = h.flow.checkNow();
  h.checks[0]!.resolve(v("0.2.0"));
  await now;
  h.flow.skip();
  assert.deepEqual(h.saved.at(-1), { skipped: "0.2.0", auto: false });
  assert.equal(h.state().dialog, null);
  assert.equal(showsUpdateButton(h.state()), null);
});

test("the user's check: up to date, a failure with its error; a quiet failure keeps what was found", async () => {
  const h = harness();
  let now = h.flow.checkNow();
  h.checks[0]!.resolve(null);
  await now;
  assert.deepEqual(h.state().dialog, { kind: "upToDate" });
  h.flow.close();

  now = h.flow.checkNow();
  h.checks[1]!.reject(new Error("getaddrinfo ENOTFOUND github.com"));
  await now;
  assert.deepEqual(h.state().dialog, { kind: "checkFailed", error: "getaddrinfo ENOTFOUND github.com" });
  h.flow.close();

  const tick = h.flow.tick();
  h.checks[2]!.resolve(v("0.2.0"));
  await tick;
  const failing = h.flow.tick();
  h.checks[3]!.reject(new Error("offline"));
  await failing;
  assert.equal(h.state().dialog, null);
  assert.equal(showsUpdateButton(h.state())?.version, "0.2.0");
});

test("looks asked for while one runs are that one, and the user's request makes its outcome show", async () => {
  const h = harness();
  const quiet = h.flow.tick();
  const now = h.flow.checkNow();
  assert.equal(h.checks.length, 1);
  h.checks[0]!.resolve(null);
  await Promise.all([quiet, now]);
  assert.deepEqual(h.state().dialog, { kind: "upToDate" });
  // Once it settled, the next look asks again; none while the dialog is open.
  await h.flow.tick();
  assert.equal(h.checks.length, 1);
  h.flow.close();
  void h.flow.tick();
  assert.equal(h.checks.length, 2);
});

test("a version withdrawn since takes the button and its dialog away", async () => {
  const h = harness();
  const started = h.flow.start(DEFAULT_UPDATE_PREFS);
  h.checks[0]!.resolve(v("0.2.0"));
  await started;
  h.flow.close();
  const tick = h.flow.tick();
  h.checks[1]!.resolve(null);
  await tick;
  assert.equal(showsUpdateButton(h.state()), null);
});

test("install: progress, a failed download keeps its error and tries again, then restart", async () => {
  const h = harness();
  const now = h.flow.checkNow();
  h.checks[0]!.resolve(v("0.2.0"));
  await now;
  let installing = h.flow.install();
  await settle();
  h.downloads[0]!.progress(10, 100);
  assert.deepEqual(h.state().stage, { kind: "downloading", update: v("0.2.0"), received: 10, total: 100 });
  h.downloads[0]!.reject(new Error("connection reset"));
  await installing;
  assert.deepEqual(h.state().stage, { kind: "downloadFailed", update: v("0.2.0"), error: "connection reset" });
  assert.ok(!h.log.includes("failed:download"), "the user sees it; it is not a quiet failure");

  installing = h.flow.install();
  await settle();
  h.downloads[1]!.resolve();
  await installing;
  assert.deepEqual(h.state().stage, { kind: "downloaded", update: v("0.2.0"), error: null });

  const restarting = h.flow.restart();
  await settle();
  h.installs[0]!.reject(new Error("read-only volume"));
  await restarting;
  assert.deepEqual(h.state().stage, { kind: "downloaded", update: v("0.2.0"), error: "read-only volume" });

  // Downloaded update stays pinned; no more looks, and retrying restart runs installAndRestart again.
  await h.flow.tick();
  await h.flow.checkNow();
  assert.equal(h.checks.length, 1);
  assert.deepEqual(h.state().dialog, { kind: "update" });
  void h.flow.restart();
  await settle();
  assert.deepEqual(h.log.slice(-1), ["installAndRestart"]);
});

for (const method of ["installOnQuit", "installAndRestart"] as const) {
  test(`${method}: a missing archive can be downloaded again`, async () => {
    const h = harness();
    const update = v("0.2.0");
    const quiet = method === "installOnQuit";
    const checking = quiet ? h.flow.start({ skipped: null, auto: true }) : h.flow.checkNow();
    h.checks[0]!.resolve(update);
    await checking;
    if (!quiet) void h.flow.install();
    h.downloads[0]!.resolve();
    await settle();
    if (!quiet) {
      void h.flow.restart();
      await settle();
    }
    assert.equal(h.log.at(-1), method);
    h.installs[0]!.reject(Object.assign(new Error("archive missing"), { code: "ERR_NSH_UPDATE_NOT_DOWNLOADED" }));
    await settle();
    assert.deepEqual(h.state().stage, { kind: "downloadFailed", update, error: "archive missing", missing: true });
    assert.equal(h.log.includes("failed:install"), quiet);
    assert.deepEqual(h.state().dialog, quiet ? null : { kind: "update" });

    const retry = h.flow.install();
    assert.equal(h.log.at(-1), "download");
    h.downloads[1]!.resolve();
    await retry;
    assert.deepEqual(h.state().stage, { kind: "downloaded", update, error: null });
  });
}

test("installing a skipped version un-skips it", async () => {
  const h = harness();
  void h.flow.start({ skipped: "0.2.0", auto: false });
  h.checks[0]!.resolve(v("0.2.0"));
  await settle();
  const now = h.flow.checkNow();
  h.checks[1]!.resolve(v("0.2.0"));
  await now;
  void h.flow.install();
  assert.deepEqual(h.saved.at(-1), { skipped: null, auto: false });
});

test("the download waits for a look under way (NSH's lock), and no look starts once it has", async () => {
  const h = harness();
  const now = h.flow.checkNow();
  h.checks[0]!.resolve(v("0.2.0"));
  await now;
  h.flow.close();
  void h.flow.tick();
  void h.flow.install();
  await settle();
  assert.deepEqual(h.log, ["check", "check"], "no download while the second look runs");
  h.checks[1]!.resolve(v("0.2.0"));
  await settle();
  assert.deepEqual(h.log, ["check", "check", "download"]);
  await h.flow.tick();
  assert.equal(h.checks.length, 2);
});

test("automatic updates: a quiet find downloads and installs on quit without the dialog; failures are logged", async () => {
  const h = harness();
  const started = h.flow.start({ skipped: null, auto: true });
  h.checks[0]!.resolve(v("0.2.0"));
  await started;
  await settle();
  assert.equal(h.state().dialog, null);
  h.downloads[0]!.resolve();
  await settle();
  h.installs[0]!.resolve();
  await settle();
  assert.deepEqual(h.log, ["check", "download", "installOnQuit"]);
  assert.equal(h.state().stage.kind, "queued");

  const failing = harness();
  void failing.flow.start({ skipped: null, auto: true });
  failing.checks[0]!.resolve(v("0.2.0"));
  await settle();
  await settle();
  failing.downloads[0]!.reject(new Error("offline"));
  await settle();
  assert.deepEqual(failing.log, ["check", "download", "failed:download"]);
  assert.equal(failing.state().stage.kind, "downloadFailed");
  assert.equal(showsUpdateButton(failing.state())?.version, "0.2.0");
});

test("where the app cannot install itself, Install opens the update's page", async () => {
  const h = harness();
  const now = h.flow.checkNow();
  h.checks[0]!.resolve(v("0.2.0", false));
  await now;
  await h.flow.install();
  assert.deepEqual(h.log, ["check", "open:https://x/0.2.0"]);
  assert.equal(h.state().dialog, null);

  const auto = harness();
  void auto.flow.start({ skipped: null, auto: true });
  auto.checks[0]!.resolve(v("0.2.0", false));
  await settle();
  assert.deepEqual(auto.log, ["check"], "no automatic download");
  assert.equal(auto.state().dialog, null, "launch stays silent even when auto is on and !canInstall");
  assert.equal(showsUpdateButton(auto.state())?.version, "0.2.0");
});

test("the automatic-updates choice is kept", () => {
  const h = harness();
  h.flow.setAuto(true);
  assert.deepEqual(h.saved, [{ skipped: null, auto: true }]);
  assert.equal(h.state().prefs.auto, true);
});

test("downloadNow shares a running check and downloads the superseding release only once", async () => {
  const h = harness();
  const started = h.flow.start(DEFAULT_UPDATE_PREFS);
  h.checks[0]!.resolve(v("0.2.0"));
  await started;

  const tick = h.flow.tick();
  const first = h.flow.downloadNow();
  const second = h.flow.downloadNow();
  assert.deepEqual(h.log, ["check", "check"]);
  h.checks[1]!.resolve(v("0.2.1"));
  await settle();
  assert.deepEqual(h.log, ["check", "check", "download"]);
  assert.equal(h.state().dialog, null);
  assert.equal(showsUpdateButton(h.state())?.version, "0.2.1");
  h.downloads[0]!.resolve();
  await Promise.all([tick, first, second]);
  assert.deepEqual(h.state().stage, { kind: "downloaded", update: v("0.2.1"), error: null });
});

test("downloadNow never uses a stale release after a check failure or withdrawal", async () => {
  const h = harness();
  const started = h.flow.start(DEFAULT_UPDATE_PREFS);
  h.checks[0]!.resolve(v("0.2.0"));
  await started;

  const failed = h.flow.downloadNow();
  h.checks[1]!.reject(new Error("offline"));
  await failed;
  assert.deepEqual(h.state().dialog, { kind: "checkFailed", error: "offline" });
  assert.equal(h.state().stage.kind, "available");
  h.flow.close();
  const retried = h.flow.downloadNow();
  h.checks[2]!.resolve(null);
  await retried;
  assert.deepEqual(h.state().dialog, { kind: "upToDate" });
  assert.equal(h.state().stage.kind, "none");
  assert.deepEqual(h.log, ["check", "check", "failed:check", "check"]);
});

test("downloadNow rechecks before background download and keeps an active download pinned", async () => {
  const h = harness();
  const quiet = h.flow.tick();
  h.checks[0]!.resolve(v("0.2.0"));
  await quiet;
  assert.equal(h.state().dialog, null);
  assert.equal(h.state().stage.kind, "available");

  // A fresh check returning the same version still starts a background download.
  const dl = h.flow.downloadNow();
  assert.deepEqual(h.log, ["check", "check"]);
  assert.equal(h.state().dialog, null);
  h.checks[1]!.resolve(v("0.2.0"));
  await settle();
  assert.equal(h.state().dialog, null);
  assert.equal(h.state().stage.kind, "downloading");
  h.downloads[0]!.progress(35, 100);
  assert.deepEqual(updateButtonMeta(h.state().stage), {
    visual: "downloading",
    tooltip: "正在下载 Suco 0.2.0（35%）",
    percent: 35,
  });

  // Click while downloading: opens progress dialog without interrupting download.
  await h.flow.downloadNow();
  assert.deepEqual(h.state().dialog, { kind: "update" });
  h.flow.close();

  // Fail download: stays closed, button enters failed state; clicking opens error dialog for retry.
  h.downloads[0]!.reject(new Error("timeout"));
  await dl;
  assert.equal(h.state().stage.kind, "downloadFailed");
  assert.equal(h.state().dialog, null);
  assert.equal(updateButtonMeta(h.state().stage)?.tooltip, "Suco 0.2.0 下载失败，点击重试");
  await h.flow.downloadNow();
  assert.deepEqual(h.state().dialog, { kind: "update" });

  // Retry succeeds -> downloaded; closing dialog and clicking opens restart confirmation dialog.
  const retry = h.flow.install();
  await settle();
  h.flow.close();
  h.downloads[1]!.resolve();
  await retry;
  assert.equal(h.state().stage.kind, "downloaded");
  assert.equal(h.state().dialog, null);
  assert.deepEqual(updateButtonMeta(h.state().stage), {
    visual: "ready",
    tooltip: "Suco 0.2.0 已就绪，点击重启更新",
    percent: null,
  });
  await h.flow.downloadNow();
  assert.deepEqual(h.state().dialog, { kind: "update" });

  // A new release requiring manual installation must use its own URL.
  const external = harness();
  const extTick = external.flow.tick();
  external.checks[0]!.resolve(v("0.2.0"));
  await extTick;
  const open = external.flow.downloadNow();
  external.checks[1]!.resolve(v("0.3.0", false));
  await open;
  assert.deepEqual(external.log, ["check", "check", "open:https://x/0.3.0"]);
  assert.equal(external.state().dialog, null);
});

test("updateButtonMeta formats indeterminate downloads, queued, and installing tooltips", () => {
  const info = v("0.2.0");
  assert.equal(updateButtonMeta({ kind: "none" }), null);
  assert.equal(updateButtonMeta({ kind: "available", update: info })?.tooltip, "发现 Suco 0.2.0，点击下载更新");
  assert.deepEqual(updateButtonMeta({ kind: "downloading", update: info, received: 2.5 * 1024 * 1024, total: null }), {
    visual: "downloading",
    tooltip: "正在下载 Suco 0.2.0（已下载 2.5 MB）",
    percent: null,
  });
  assert.equal(updateButtonMeta({ kind: "queued", update: info })?.tooltip, "Suco 0.2.0 将在退出时安装，点击立即重启");
  assert.equal(
    updateButtonMeta({ kind: "installing", update: info, restart: true })?.tooltip,
    "正在准备安装 Suco 0.2.0…",
  );
});

test("R1-10: createUpdatePrefsPersistence stays silent on read-only start, notifies & protects disk on blocked setAuto/skip, serializes before load, and succeeds normally", async () => {
  // 1. Unsupported version (v2): read-only load + start is silent; user setAuto/skip notifies without overwriting disk
  {
    const futureRaw = JSON.stringify({ schemaVersion: 2, skipped: "9.9.9", auto: true });
    const data = new Map<string, string>([[CLIENT_STORAGE.updates.key, futureRaw]]);
    let writes = 0;
    const storage: WritableStorage = {
      getItem: async (k) => data.get(k) ?? null,
      setItem: async (k, val) => {
        writes++;
        data.set(k, val);
      },
    };
    const saveErrors: string[] = [];
    const persistence = createUpdatePrefsPersistence(storage, {
      onSaveError: (msg) => saveErrors.push(msg),
    });

    const prefs = await persistence.load();
    assert.deepEqual(prefs, DEFAULT_UPDATE_PREFS);
    const flow = updateFlow<UpdateInfo>({
      check: async () => v("0.2.0"),
      download: async () => {},
      installAndRestart: async () => {},
      installOnQuit: async () => {},
      openUrl: () => {},
      savePrefs: (p) => void persistence.save(p),
      changed: () => {},
      failed: () => {},
    });
    await flow.start(prefs);
    assert.equal(saveErrors.length, 0, "read-only startup does not notify");
    assert.equal(writes, 0);

    // User toggles auto-update -> localized error notice, disk untouched, in-memory state updates
    withFallbackLocale("zh-CN", () => {
      flow.setAuto(true);
    });
    await settle();
    assert.equal(flow.state().prefs.auto, true);
    assert.equal(writes, 0, "must not overwrite v2 storage");
    assert.equal(data.get(CLIENT_STORAGE.updates.key), futureRaw);
    assert.equal(saveErrors.length, 1);
    assert.match(saveErrors[0]!, /v2.*v1/);

    // User skips version in English -> localized English notice, disk still untouched
    withFallbackLocale("en", () => {
      flow.skip();
    });
    await settle();
    assert.equal(flow.state().prefs.skipped, "0.2.0");
    assert.equal(writes, 0);
    assert.equal(saveErrors.length, 2);
    assert.match(saveErrors[1]!, /v2.*v1/);
  }

  // 2. Read error + save called BEFORE initial load resolves: save waits for probe, never overwrites, notifies error
  {
    let releaseRead!: () => void;
    const readGate = new Promise<void>((resolve) => {
      releaseRead = resolve;
    });
    let writes = 0;
    const storage: WritableStorage = {
      getItem: async () => {
        await readGate;
        throw new Error("EPERM");
      },
      setItem: async () => {
        writes++;
      },
    };
    const saveErrors: string[] = [];
    const persistence = createUpdatePrefsPersistence(storage, {
      onSaveError: (msg) => saveErrors.push(msg),
    });

    const saving = persistence.save({ skipped: "0.2.0", auto: true });
    releaseRead();
    await saving;
    assert.equal(writes, 0);
    assert.equal(saveErrors.length, 1);
    assert.match(saveErrors[0]!, /EPERM/);
  }

  // 3. Normal persistence writes v1 payload with zero error notifications
  {
    const data = new Map<string, string>();
    const storage: WritableStorage = {
      getItem: async (k) => data.get(k) ?? null,
      setItem: async (k, val) => {
        data.set(k, val);
      },
    };
    const saveErrors: string[] = [];
    const persistence = createUpdatePrefsPersistence(storage, {
      onSaveError: (msg) => saveErrors.push(msg),
    });
    await persistence.load();
    await persistence.save({ skipped: "0.2.0", auto: true });
    assert.equal(saveErrors.length, 0);
    assert.deepEqual(JSON.parse(data.get(CLIENT_STORAGE.updates.key)!), {
      schemaVersion: 1,
      skipped: "0.2.0",
      auto: true,
    });
  }
});

test("R1-5 (R1-10): user edit before delayed initial load merges with disk prefs without losing untouched fields or clobbering blocked v2 storage", async () => {
  // 1. Valid v1 on disk with skipped: "0.2.0", auto: false; user calls setAuto(true) while getItem is still pending.
  {
    let releaseRead!: () => void;
    const readGate = new Promise<void>((resolve) => {
      releaseRead = resolve;
    });
    const data = new Map<string, string>([
      [CLIENT_STORAGE.updates.key, JSON.stringify({ schemaVersion: 1, skipped: "0.2.0", auto: false })],
    ]);
    const storage: WritableStorage = {
      getItem: async (k) => {
        await readGate;
        return data.get(k) ?? null;
      },
      setItem: async (k, val) => {
        data.set(k, val);
      },
    };
    const saveErrors: string[] = [];
    const persistence = createUpdatePrefsPersistence(storage, {
      onSaveError: (msg) => saveErrors.push(msg),
    });
    let pendingSave: Promise<unknown> = Promise.resolve();
    const flow = updateFlow<UpdateInfo>({
      check: async () => v("0.2.0"),
      download: async () => {},
      installAndRestart: async () => {},
      installOnQuit: async () => {},
      openUrl: () => {},
      savePrefs: (p, patch) => {
        pendingSave = persistence.save(p, patch);
      },
      changed: () => {},
      failed: () => {},
    });

    // Launch starts async load; before it returns, user toggles auto-update on.
    const loading = persistence.load().then((loaded) => flow.start(loaded));
    flow.setAuto(true);
    assert.equal(flow.state().prefs.auto, true, "in-memory state reflects user edit immediately");

    // Initial disk read finishes and start() + queued save complete.
    releaseRead();
    await loading;
    await pendingSave;

    assert.equal(saveErrors.length, 0);
    assert.deepEqual(
      flow.state().prefs,
      { skipped: "0.2.0", auto: true },
      "start() preserves both disk skipped version and pre-load user auto edit",
    );
    assert.deepEqual(
      JSON.parse(data.get(CLIENT_STORAGE.updates.key)!),
      { schemaVersion: 1, skipped: "0.2.0", auto: true },
      "persisted JSON preserves untouched disk skipped field alongside pre-load auto edit",
    );
    assert.equal(showsUpdateButton(flow.state()), null, "skipped 0.2.0 remains honored after merge");
  }

  // 2. Unsupported v2 on disk; delayed getItem resolves after user calls setAuto(true) -> memory keeps auto: true,
  // disk v2 stays untouched, and onSaveError fires with localized reason.
  {
    let releaseRead!: () => void;
    const readGate = new Promise<void>((resolve) => {
      releaseRead = resolve;
    });
    const futureRaw = JSON.stringify({ schemaVersion: 2, skipped: "9.9.9", auto: false });
    const data = new Map<string, string>([[CLIENT_STORAGE.updates.key, futureRaw]]);
    let writes = 0;
    const storage: WritableStorage = {
      getItem: async (k) => {
        await readGate;
        return data.get(k) ?? null;
      },
      setItem: async (k, val) => {
        writes++;
        data.set(k, val);
      },
    };
    const saveErrors: string[] = [];
    const persistence = createUpdatePrefsPersistence(storage, {
      onSaveError: (msg) => saveErrors.push(msg),
    });
    let pendingSave: Promise<unknown> = Promise.resolve();
    const flow = updateFlow<UpdateInfo>({
      check: async () => null,
      download: async () => {},
      installAndRestart: async () => {},
      installOnQuit: async () => {},
      openUrl: () => {},
      savePrefs: (p, patch) => {
        pendingSave = persistence.save(p, patch);
      },
      changed: () => {},
      failed: () => {},
    });

    const loading = persistence.load().then((loaded) => flow.start(loaded));
    flow.setAuto(true);

    withFallbackLocale("zh-CN", () => {
      releaseRead();
    });
    await loading;
    await pendingSave;

    assert.deepEqual(flow.state().prefs, { skipped: null, auto: true }, "memory keeps pre-load user edit");
    assert.equal(writes, 0, "blocked v2 storage must not be overwritten");
    assert.equal(data.get(CLIENT_STORAGE.updates.key), futureRaw);
    assert.equal(saveErrors.length, 1);
    assert.match(saveErrors[0]!, /v2.*v1/);
  }
});

test("release notes cache: round-trips, validates, bounds size, and matches only the installed version", () => {
  assert.equal(releasesPageUrl("isCheneycc/suco"), "https://github.com/isCheneycc/suco/releases");
  assert.equal(normalizeReleaseNotes(null), null);
  assert.equal(normalizeReleaseNotes("   \n\t "), null);
  assert.equal(normalizeReleaseNotes("  ## 新增\n- 暂存  "), "## 新增\n- 暂存");
  const overlong = "a".repeat(MAX_CACHED_NOTES_CHARS + 500);
  assert.equal(normalizeReleaseNotes(overlong)?.length, MAX_CACHED_NOTES_CHARS);

  const prefs: UpdatePrefs = {
    skipped: null,
    auto: true,
    cachedNotes: { version: "0.3.10", notes: "## 新增\n- 暂存" },
    announcedVersion: "0.3.9",
  };
  const serialized = serializeUpdatePrefs(prefs);
  assert.deepEqual(JSON.parse(serialized), {
    schemaVersion: 1,
    skipped: null,
    auto: true,
    cachedNotes: { version: "0.3.10", notes: "## 新增\n- 暂存" },
    announcedVersion: "0.3.9",
  });
  assert.deepEqual(parseUpdatePrefsStorage(serialized), { status: "ok", prefs });

  // Malformed cachedNotes / empty announcedVersion are ignored without failing valid skipped/auto fields.
  const malformed = parseUpdatePrefsStorage(
    JSON.stringify({
      schemaVersion: 1,
      skipped: "0.3.8",
      auto: false,
      cachedNotes: { version: "", notes: "   " },
      announcedVersion: "   ",
    }),
  );
  assert.deepEqual(malformed, { status: "ok", prefs: { skipped: "0.3.8", auto: false } });

  const state: UpdateState<UpdateInfo> = { stage: { kind: "none" }, dialog: null, prefs };
  assert.deepEqual(cachedNotesForVersion(state, "0.3.10"), { version: "0.3.10", notes: "## 新增\n- 暂存" });
  assert.equal(cachedNotesForVersion(state, "0.3.9"), null);
  assert.deepEqual(pendingUpdateAnnouncement(prefs, "0.3.10"), { version: "0.3.10", notes: "## 新增\n- 暂存" });
  assert.equal(pendingUpdateAnnouncement(prefs, "0.3.9"), null);
  assert.equal(pendingUpdateAnnouncement({ ...prefs, announcedVersion: "0.3.10" }, "0.3.10"), null);
});

test("release notes cache: download stages pendingNotes, restart awaits in-flight save, and failed silent writes retry without user toasts", async () => {
  // 1. M1 regression (no hydrate() reset): immediate restart() while download's cache write is still in-flight
  // must await that in-flight save before calling installAndRestart().
  {
    const order: string[] = [];
    let releaseSave!: () => void;
    const flow = updateFlow<UpdateInfo>({
      currentVersion: "0.3.9",
      check: async () => v("0.3.10", true, "  ## 修复\n- 修复错位  "),
      download: async () => {
        order.push("download");
      },
      installAndRestart: async () => {
        order.push("installAndRestart");
      },
      installOnQuit: async () => {
        order.push("installOnQuit");
      },
      openUrl: () => {},
      savePrefs: async (_prefs, patch, options) => {
        order.push(`save-start:${options?.silent ? "silent" : "loud"}:${patch?.pendingNotes?.version ?? "none"}`);
        await new Promise<void>((resolve) => {
          releaseSave = resolve;
        });
        order.push("save-end");
        return true;
      },
      changed: () => {},
      failed: (what) => order.push(`failed:${what}`),
    });

    await flow.start({ skipped: null, auto: false, announcedVersion: "0.3.10" });
    const installing = flow.install();
    await settle();
    assert.equal(flow.state().stage.kind, "downloaded");
    assert.deepEqual(flow.state().prefs.pendingNotes, { version: "0.3.10", notes: "## 修复\n- 修复错位" });
    assert.equal(flow.state().prefs.announcedVersion, undefined, "re-downloading same version resets announcement");

    // User immediately clicks Restart while download's cache save is still pending.
    const restarting = flow.restart();
    await settle();
    assert.ok(!order.includes("installAndRestart"), "installAndRestart must wait for in-flight notes save");

    releaseSave();
    await Promise.all([installing, restarting]);
    assert.deepEqual(order, ["download", "save-start:silent:0.3.10", "save-end", "installAndRestart"]);
  }

  // 2. S1 regression: transient silent storage write failure logs diagnostic, leaves currentPrefs untouched,
  // retries once on restart(), and never raises a user-facing save error toast or blocks installation.
  {
    const data = new Map<string, string>();
    let failFirstWrite = true;
    const saveErrors: string[] = [];
    const silentErrors: string[] = [];
    const flowFailed: string[] = [];
    let restarted = false;

    const persistence = createUpdatePrefsPersistence(
      {
        getItem: async (k) => data.get(k) ?? null,
        setItem: async (k, val) => {
          if (failFirstWrite) {
            failFirstWrite = false;
            throw new Error("ENOSPC");
          }
          data.set(k, val);
        },
      },
      {
        onSaveError: (msg) => saveErrors.push(msg),
        onSilentSaveError: (msg) => silentErrors.push(msg),
      },
    );

    const flow = updateFlow<UpdateInfo>({
      currentVersion: "0.3.9",
      check: async () => v("0.3.10", true, "## 新增\n- 暂存"),
      download: async () => {},
      installAndRestart: async () => {
        restarted = true;
      },
      installOnQuit: async () => {},
      openUrl: () => {},
      savePrefs: (p, patch, opts) => persistence.save(p, patch, opts),
      changed: () => {},
      failed: (what) => flowFailed.push(what),
    });

    await flow.start(await persistence.load());
    await flow.install();
    assert.equal(saveErrors.length, 0, "silent failure must not show user toast");
    assert.deepEqual(silentErrors, ["ENOSPC"]);
    assert.deepEqual(flowFailed, ["cacheNotes"]);
    assert.equal(data.has(CLIENT_STORAGE.updates.key), false, "disk untouched after failed write");

    // Restart retries caching and succeeds before installAndRestart.
    await flow.restart();
    assert.equal(restarted, true);
    assert.equal(saveErrors.length, 0);
    assert.deepEqual(JSON.parse(data.get(CLIENT_STORAGE.updates.key)!).pendingNotes, {
      version: "0.3.10",
      notes: "## 新增\n- 暂存",
    });
  }

  // 3. Blocked v2 storage: silent cache save keeps disk untouched, raises zero user toasts, and still allows restart.
  {
    const futureRaw = JSON.stringify({ schemaVersion: 2, skipped: null, auto: true });
    const data = new Map<string, string>([[CLIENT_STORAGE.updates.key, futureRaw]]);
    let writes = 0;
    let restarted = false;
    const saveErrors: string[] = [];
    const persistence = createUpdatePrefsPersistence(
      {
        getItem: async (k) => data.get(k) ?? null,
        setItem: async (k, val) => {
          writes++;
          data.set(k, val);
        },
      },
      { onSaveError: (msg) => saveErrors.push(msg) },
    );
    const blockedFlow = updateFlow<UpdateInfo>({
      currentVersion: "0.3.9",
      check: async () => v("0.3.10", true, "## 新增\n- 暂存"),
      download: async () => {},
      installAndRestart: async () => {
        restarted = true;
      },
      installOnQuit: async () => {},
      openUrl: () => {},
      savePrefs: (p, patch, opts) => persistence.save(p, patch, opts),
      changed: () => {},
      failed: () => {},
    });
    await blockedFlow.start(await persistence.load());
    await blockedFlow.install();
    await blockedFlow.restart();
    assert.equal(writes, 0);
    assert.equal(restarted, true, "blocked notes cache must never block installAndRestart");
    assert.equal(saveErrors.length, 0, "silent background cache save must not fire user save-error toast");
    assert.equal(data.get(CLIENT_STORAGE.updates.key), futureRaw);
  }
});

test("M2: downloading next version preserves current cachedNotes and open releaseNotes dialog; next launch promotes pendingNotes", async () => {
  // 1. Running 0.3.10 with cached notes open while 0.3.11 downloads in background -> 0.3.10 notes stay intact.
  const h = harness({ currentVersion: "0.3.10" });
  const started = h.flow.start({
    skipped: null,
    auto: false,
    cachedNotes: { version: "0.3.10", notes: "## 修复\n- 当前版本日志" },
  });
  h.checks[0]!.resolve(v("0.3.11", true, "## 新增\n- 下个版本日志"));
  await started;

  assert.equal(h.flow.openReleaseNotes(), true);
  assert.deepEqual(h.state().dialog, { kind: "releaseNotes" });

  const downloading = h.flow.install();
  await settle();
  h.downloads[0]!.resolve();
  await downloading;

  assert.deepEqual(cachedNotesForVersion(h.state(), "0.3.10"), { version: "0.3.10", notes: "## 修复\n- 当前版本日志" });
  assert.deepEqual(h.state().prefs.pendingNotes, { version: "0.3.11", notes: "## 新增\n- 下个版本日志" });
  assert.deepEqual(h.state().dialog, { kind: "releaseNotes" });

  // 2. After upgrading to 0.3.11, hydrate promotes pendingNotes -> cachedNotes in memory first even if disk write fails.
  const promotedSaves: Array<Partial<UpdatePrefs> | undefined> = [];
  const upgraded = updateFlow<UpdateInfo>({
    currentVersion: "0.3.11",
    check: async () => null,
    download: async () => {},
    installAndRestart: async () => {},
    installOnQuit: async () => {},
    openUrl: () => {},
    savePrefs: async (_prefs, patch) => {
      promotedSaves.push(patch);
      return false; // simulate disk write failure during promotion
    },
    changed: () => {},
    failed: () => {},
  });
  upgraded.hydrate({
    skipped: null,
    auto: false,
    cachedNotes: { version: "0.3.10", notes: "## 修复\n- 当前版本日志" },
    pendingNotes: { version: "0.3.11", notes: "## 新增\n- 下个版本日志" },
  });
  assert.deepEqual(upgraded.state().prefs.cachedNotes, { version: "0.3.11", notes: "## 新增\n- 下个版本日志" });
  assert.equal(upgraded.state().prefs.pendingNotes, undefined);
  assert.deepEqual(cachedNotesForVersion(upgraded.state(), "0.3.11"), {
    version: "0.3.11",
    notes: "## 新增\n- 下个版本日志",
  });
  assert.deepEqual(pendingUpdateAnnouncement(upgraded.state().prefs, "0.3.11"), {
    version: "0.3.11",
    notes: "## 新增\n- 下个版本日志",
  });
  assert.equal(upgraded.openReleaseNotes(), true);
  assert.equal(promotedSaves.length, 1);
  assert.deepEqual(promotedSaves[0], {
    cachedNotes: { version: "0.3.11", notes: "## 新增\n- 下个版本日志" },
    pendingNotes: null,
  });
});

test("release notes dialog: hydrate, openReleaseNotes, markNotesAnnounced, and transitions with checkNow/downloadNow", async () => {
  const h = harness({ currentVersion: "0.3.10" });
  h.flow.hydrate({
    skipped: null,
    auto: false,
    cachedNotes: { version: "0.3.10", notes: "## 修复\n- 回滚按钮不再闪现" },
  });
  assert.deepEqual(h.log, [], "hydrate never calls check()");
  assert.equal(h.flow.openReleaseNotes(), true);
  assert.deepEqual(h.state().dialog, { kind: "releaseNotes" });

  // Marking announced persists silently and is idempotent.
  await h.flow.markNotesAnnounced("0.3.10");
  assert.equal(h.state().prefs.announcedVersion, "0.3.10");
  const savesAfterFirst = h.saved.length;
  await h.flow.markNotesAnnounced("0.3.10");
  assert.equal(h.saved.length, savesAfterFirst);

  // checkNow() can transition directly from releaseNotes dialog.
  const checking = h.flow.checkNow();
  assert.deepEqual(h.state().dialog, { kind: "checking" });
  h.checks[0]!.resolve(v("0.3.11", true, "## 新增\n- 新功能"));
  await checking;
  assert.deepEqual(h.state().dialog, { kind: "update" });

  // Close, open releaseNotes, then click sidebar downloadNow() -> closes releaseNotes and begins download.
  h.flow.close();
  assert.equal(h.flow.openReleaseNotes(), true);
  const dl = h.flow.downloadNow();
  assert.equal(h.state().dialog, null);
  h.checks[1]!.resolve(v("0.3.11", true, "## 新增\n- 新功能"));
  await settle();
  h.downloads[0]!.resolve();
  await dl;
  assert.equal(h.state().stage.kind, "downloaded");

  // Missing or mismatched version cannot open in-app dialog.
  const fresh = harness({ currentVersion: "0.3.10" });
  fresh.flow.hydrate({
    skipped: null,
    auto: false,
    cachedNotes: { version: "0.3.9", notes: "## 旧版" },
  });
  assert.equal(fresh.flow.openReleaseNotes(), false);
  assert.equal(fresh.state().dialog, null);
});
