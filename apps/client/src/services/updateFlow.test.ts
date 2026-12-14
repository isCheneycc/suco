import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DEFAULT_UPDATE_PREFS,
  parseLegacyUpdatePrefs,
  parseUpdatePrefs,
  showsUpdateButton,
  updateButtonMeta,
  type UpdateInfo,
  type UpdatePrefs,
  updateFlow,
  type UpdateFlowDeps,
  type UpdateState,
} from "./updateFlow.ts";

const v = (version: string, canInstall = true): UpdateInfo => ({ version, canInstall, url: `https://x/${version}` });

interface Deferred {
  resolve: (value?: unknown) => void;
  reject: (error: unknown) => void;
}

/** A flow whose NSH calls settle when the test says, recording them in order. */
function harness() {
  const log: string[] = [];
  const checks: Deferred[] = [];
  const downloads: (Deferred & { progress: (received: number, total: number | null) => void })[] = [];
  const installs: Deferred[] = [];
  const saved: UpdatePrefs[] = [];
  let last: UpdateState<UpdateInfo> | null = null;
  const pending = <T>(list: Deferred[], extra: object = {}) =>
    new Promise<T>((resolve, reject) => list.push({ resolve: resolve as (value?: unknown) => void, reject, ...extra }));
  const deps: UpdateFlowDeps<UpdateInfo> = {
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
    savePrefs: (prefs) => saved.push(prefs),
    changed: (state) => (last = state),
    failed: (what) => log.push(`failed:${what}`),
  };
  const flow = updateFlow(deps);
  return { flow, log, checks, downloads, installs, saved, state: () => last ?? flow.state() };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

test("prefs: missing, unreadable or wrong-typed fields are the defaults", () => {
  assert.deepEqual(parseUpdatePrefs(null), DEFAULT_UPDATE_PREFS);
  assert.deepEqual(parseUpdatePrefs("{"), DEFAULT_UPDATE_PREFS);
  assert.deepEqual(parseUpdatePrefs("[1]"), DEFAULT_UPDATE_PREFS);
  assert.deepEqual(parseUpdatePrefs('{"skipped":3,"auto":"yes"}'), DEFAULT_UPDATE_PREFS);
  assert.deepEqual(parseUpdatePrefs('{"skipped":"0.2.0","auto":true}'), { skipped: "0.2.0", auto: true });
});

test("NSH's prompt's choices carry over: automatic updates and the skipped version", () => {
  assert.deepEqual(parseLegacyUpdatePrefs('{"skipped":"0.2.0","automatic":true}'), { skipped: "0.2.0", auto: true });
  assert.deepEqual(parseLegacyUpdatePrefs('{"automatic":false}'), DEFAULT_UPDATE_PREFS);
  assert.deepEqual(parseLegacyUpdatePrefs("not json"), DEFAULT_UPDATE_PREFS);
  assert.deepEqual(parseLegacyUpdatePrefs('{"automatic":"yes","skipped":""}'), DEFAULT_UPDATE_PREFS);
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

test("install: progress, a failed download keeps its error and tries again, then restart or install on quit", async () => {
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
  h.installs[0]!.reject(new Error("read-only volume"));
  await restarting;
  assert.deepEqual(h.state().stage, { kind: "downloaded", update: v("0.2.0"), error: "read-only volume" });

  const later = h.flow.installOnQuit();
  h.installs[1]!.resolve();
  await later;
  assert.equal(h.state().stage.kind, "queued");
  assert.equal(h.state().dialog, null);
  assert.equal(showsUpdateButton(h.state())?.version, "0.2.0");
  // Waiting for the quit: no more looks; the button shows where it stands, with Restart.
  await h.flow.tick();
  await h.flow.checkNow();
  assert.equal(h.checks.length, 1);
  assert.deepEqual(h.state().dialog, { kind: "update" });
  void h.flow.restart();
  assert.deepEqual(h.log.slice(-1), ["installAndRestart"]);
});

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

test("downloadNow starts background download on available, opens dialog on downloading/failed/downloaded, and opens url when !canInstall", async () => {
  const h = harness();
  const quiet = h.flow.tick();
  h.checks[0]!.resolve(v("0.2.0"));
  await quiet;
  assert.equal(h.state().dialog, null);
  assert.equal(h.state().stage.kind, "available");

  // Click on available: begins downloading in background without opening dialog.
  const dl = h.flow.downloadNow();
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

  // When !canInstall: downloadNow opens the release URL directly.
  const external = harness();
  const extTick = external.flow.tick();
  external.checks[0]!.resolve(v("0.3.0", false));
  await extTick;
  await external.flow.downloadNow();
  assert.deepEqual(external.log, ["check", "open:https://x/0.3.0"]);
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
