import assert from "node:assert/strict";
import { test } from "node:test";
import { withFallbackLocale } from "./i18n.ts";
import {
  commitCustomThemeDraft,
  createCustomThemeDraft,
  createLaunchAtLoginController,
  editCustomThemeDraft,
  failCustomThemeDraft,
  formatShortcutNotice,
  type LaunchAtLoginState,
  resetCustomThemeDraft,
  resolveCustomThemeProblem,
  type ShortcutNotice,
  shortcutNoticeReplaceKey,
  syncCustomThemeDraft,
} from "./settingsDraft.ts";
import { parseCustomTheme } from "./theme.ts";

test("CustomThemeDraftState preserves unsaved draft and translates inline error across locale switches", () => {
  const savedText = "";
  let state = createCustomThemeDraft(savedText);
  assert.deepEqual(state, { draft: "", error: null, dirty: false });

  // User types invalid custom theme JSON and hits Apply (no auto-save, theme.json stays untouched).
  const invalidJson = '{"theme":{"unknownColor":"#fff"}}';
  state = editCustomThemeDraft(state, invalidJson, savedText);
  assert.equal(state.dirty, true);
  assert.equal(state.error, null);

  const parsed = parseCustomTheme(state.draft);
  assert.equal(parsed.ok, false);
  state = failCustomThemeDraft(state, parsed.detail);

  // Inline error renders in zh-CN initially.
  assert.equal(
    withFallbackLocale("zh-CN", () => resolveCustomThemeProblem(state, savedText, null)),
    '"theme" 里没有变量 "unknownColor"',
  );

  // Remounting after switching tabs (e.g. Appearance -> General -> Appearance) may echo the same draft value;
  // that must NOT clear the structured inline error.
  const afterRemountEcho = editCustomThemeDraft(state, invalidJson, savedText);
  assert.equal(afterRemountEcho, state);

  // Switching UI language to English re-translates the exact same inline error immediately while keeping the draft.
  assert.equal(
    withFallbackLocale("en", () => resolveCustomThemeProblem(afterRemountEcho, savedText, null)),
    'Unknown variable "unknownColor" in "theme"',
  );
  assert.equal(afterRemountEcho.draft, invalidJson);

  // External sync while dirty never clobbers the unsaved draft.
  assert.equal(syncCustomThemeDraft(afterRemountEcho, '{"theme":{"primary":"#123456"}}'), afterRemountEcho);

  // Editing the text clears the stale inline error.
  const edited = editCustomThemeDraft(afterRemountEcho, '{"theme":{"primary":"#123456"}}', savedText);
  assert.equal(edited.error, null);
  assert.equal(edited.dirty, true);

  // Explicit commit marks clean; reopening Settings creates a fresh clean draft from saved text.
  const committed = commitCustomThemeDraft(edited.draft);
  assert.deepEqual(committed, { draft: '{"theme":{"primary":"#123456"}}', error: null, dirty: false });
  assert.deepEqual(resetCustomThemeDraft(), { draft: "", error: null, dirty: false });
  assert.deepEqual(createCustomThemeDraft(savedText), { draft: "", error: null, dirty: false });
});

test("CustomThemeDraftState syncs clean draft and falls back to saved theme error only when unchanged", () => {
  const clean = createCustomThemeDraft("");
  const synced = syncCustomThemeDraft(clean, '{"theme":{"primary":"#fff"}}');
  assert.deepEqual(synced, { draft: '{"theme":{"primary":"#fff"}}', error: null, dirty: false });

  assert.equal(
    withFallbackLocale("en", () => resolveCustomThemeProblem(synced, '{"theme":{"primary":"#fff"}}', "bad file")),
    "Saved theme could not be applied: bad file",
  );
  const modified = editCustomThemeDraft(synced, '{"theme":{}}', '{"theme":{"primary":"#fff"}}');
  assert.equal(resolveCustomThemeProblem(modified, '{"theme":{"primary":"#fff"}}', "bad file"), null);
});

test("ShortcutNotice translates conflict, reserved, and unsupported notices dynamically across locales", () => {
  const conflict: ShortcutNotice = {
    id: "newChat",
    kind: "problem",
    problem: { kind: "conflict", with: "palette" },
    keys: "mod+k",
  };
  assert.equal(shortcutNoticeReplaceKey(conflict), "mod+k");
  assert.equal(
    withFallbackLocale("zh-CN", () => formatShortcutNotice(conflict, () => "⌘K")),
    "⌘K 已用于「搜索与命令」",
  );
  assert.equal(
    withFallbackLocale("en", () => formatShortcutNotice(conflict, () => "⌘K")),
    '⌘K is already used by "Command Palette"',
  );

  const reserved: ShortcutNotice = {
    id: "newChat",
    kind: "problem",
    problem: { kind: "reserved", use: "复制" },
    keys: "mod+c",
  };
  assert.equal(shortcutNoticeReplaceKey(reserved), undefined);
  assert.equal(
    withFallbackLocale("zh-CN", () => formatShortcutNotice(reserved, () => "⌘C")),
    "⌘C 用于复制",
  );
  assert.equal(
    withFallbackLocale("en", () => formatShortcutNotice(reserved, () => "⌘C")),
    "⌘C is reserved for Copy",
  );

  const unsupported: ShortcutNotice = { id: "newChat", kind: "unsupported", key: "MediaPlay" };
  assert.equal(shortcutNoticeReplaceKey(unsupported), undefined);
  assert.equal(
    withFallbackLocale("en", () => formatShortcutNotice(unsupported, () => "")),
    "Unsupported key: MediaPlay",
  );
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test("LaunchAtLoginController caches value across refreshes and surfaces refresh errors without clearing cached value", async () => {
  const changes: LaunchAtLoginState[] = [];
  const errors: unknown[] = [];
  const gets = [deferred<boolean>(), deferred<boolean>(), deferred<boolean>()];
  let getIdx = 0;

  const ctrl = createLaunchAtLoginController({
    get: () => gets[getIdx++]!.promise,
    set: async () => undefined,
    onChange: (s) => changes.push(s),
    onError: (e) => errors.push(e),
  });

  assert.deepEqual(ctrl.state(), { kind: "loading" });
  const r1 = ctrl.refresh();
  assert.deepEqual(ctrl.state(), { kind: "loading" });
  gets[0]!.resolve(true);
  await r1;
  assert.deepEqual(ctrl.state(), { kind: "known", enabled: true, refreshError: null });
  assert.deepEqual(changes, [{ kind: "known", enabled: true, refreshError: null }]);

  // Silent refresh does not reset state to loading; transient error preserves cached enabled value and records error.
  const r2 = ctrl.refresh();
  assert.deepEqual(ctrl.state(), { kind: "known", enabled: true, refreshError: null });
  gets[1]!.reject(new Error("system busy"));
  await r2;
  assert.deepEqual(ctrl.state(), { kind: "known", enabled: true, refreshError: "system busy" });
  assert.deepEqual(changes, [
    { kind: "known", enabled: true, refreshError: null },
    { kind: "known", enabled: true, refreshError: "system busy" },
  ]);
  assert.deepEqual(errors, []);

  // Subsequent successful refresh updates enabled value and clears refreshError.
  const r3 = ctrl.refresh();
  gets[2]!.resolve(false);
  await r3;
  assert.deepEqual(ctrl.state(), { kind: "known", enabled: false, refreshError: null });
  assert.deepEqual(changes, [
    { kind: "known", enabled: true, refreshError: null },
    { kind: "known", enabled: true, refreshError: "system busy" },
    { kind: "known", enabled: false, refreshError: null },
  ]);
});

test("LaunchAtLoginController reports initial read failure with original error and recovers on retry", async () => {
  const changes: LaunchAtLoginState[] = [];
  let attempt = 0;
  const ctrl = createLaunchAtLoginController({
    get: async () => {
      if (attempt++ === 0) throw new Error("SMAppService unavailable");
      return true;
    },
    set: async () => undefined,
    onChange: (s) => changes.push(s),
    onError: () => undefined,
  });

  await ctrl.refresh();
  assert.deepEqual(ctrl.state(), { kind: "failed", error: "SMAppService unavailable" });
  assert.deepEqual(changes, [{ kind: "failed", error: "SMAppService unavailable" }]);

  // Retrying recovers cleanly to known state.
  await ctrl.refresh();
  assert.deepEqual(ctrl.state(), { kind: "known", enabled: true, refreshError: null });
  assert.deepEqual(changes, [
    { kind: "failed", error: "SMAppService unavailable" },
    { kind: "known", enabled: true, refreshError: null },
  ]);
});

test("LaunchAtLoginController prevents stale reads and stale read failures from overwriting user toggles or newer reads", async () => {
  const changes: LaunchAtLoginState[] = [];
  const errors: unknown[] = [];
  const read1 = deferred<boolean>();
  const read2 = deferred<boolean>();
  const read3 = deferred<boolean>();
  const write1 = deferred<void>();
  const reads = [read1, read2, read3];
  let readIdx = 0;

  const ctrl = createLaunchAtLoginController({
    get: () => reads[readIdx++]!.promise,
    set: () => write1.promise,
    onChange: (s) => changes.push(s),
    onError: (e) => errors.push(e),
  });

  // Overlapping reads: slower read1 failure must not overwrite newer read2 success.
  const p1 = ctrl.refresh();
  const p2 = ctrl.refresh();
  read2.resolve(false);
  await p2;
  assert.deepEqual(ctrl.state(), { kind: "known", enabled: false, refreshError: null });
  read1.reject(new Error("stale read error"));
  await p1;
  assert.deepEqual(ctrl.state(), { kind: "known", enabled: false, refreshError: null });

  // Background read3 starts, then user toggles ON before read3 resolves.
  const p3 = ctrl.refresh();
  const w1 = ctrl.set(true);
  // Refresh called while write is in flight is skipped (no 4th get call).
  await ctrl.refresh();
  assert.equal(readIdx, 3);

  // Even if read3 resolves after w1 finishes, it must not overwrite user toggle.
  write1.resolve();
  assert.equal(await w1, true);
  assert.deepEqual(ctrl.state(), { kind: "known", enabled: true, refreshError: null });
  read3.resolve(false);
  await p3;
  assert.deepEqual(ctrl.state(), { kind: "known", enabled: true, refreshError: null });
  assert.deepEqual(changes, [
    { kind: "known", enabled: false, refreshError: null },
    { kind: "known", enabled: true, refreshError: null },
  ]);
  assert.deepEqual(errors, []);
});

test("LaunchAtLoginController serializes overlapping writes, clears stale refreshError on write, and reports failures cleanly", async () => {
  const changes: LaunchAtLoginState[] = [];
  const errors: unknown[] = [];
  const applied: boolean[] = [];
  const w1 = deferred<void>();
  const w2 = deferred<void>();
  const writes = [w1, w2];
  let writeIdx = 0;
  let getCount = 0;

  const ctrl = createLaunchAtLoginController({
    get: async () => {
      if (getCount++ === 0) return false;
      throw new Error("stale refresh fail");
    },
    set: (checked) => {
      applied.push(checked);
      return writes[writeIdx++]!.promise;
    },
    onChange: (s) => changes.push(s),
    onError: (e) => errors.push(e),
  });

  await ctrl.refresh();
  assert.deepEqual(ctrl.state(), { kind: "known", enabled: false, refreshError: null });
  await ctrl.refresh();
  assert.deepEqual(ctrl.state(), { kind: "known", enabled: false, refreshError: "stale refresh fail" });

  const p1 = ctrl.set(true);
  const p2 = ctrl.set(false);
  await Promise.resolve();
  // Second write waits for first write to finish.
  assert.deepEqual(applied, [true]);

  w1.resolve();
  assert.equal(await p1, true);
  assert.deepEqual(ctrl.state(), { kind: "known", enabled: true, refreshError: null });
  await Promise.resolve();
  assert.deepEqual(applied, [true, false]);

  const boom = new Error("permission denied");
  w2.reject(boom);
  assert.equal(await p2, false);
  // First write succeeded and second failed, so cached value remains true with no stale refreshError and error is reported.
  assert.deepEqual(ctrl.state(), { kind: "known", enabled: true, refreshError: null });
  assert.deepEqual(changes, [
    { kind: "known", enabled: false, refreshError: null },
    { kind: "known", enabled: false, refreshError: "stale refresh fail" },
    { kind: "known", enabled: true, refreshError: null },
  ]);
  assert.deepEqual(errors, [boom]);
});
