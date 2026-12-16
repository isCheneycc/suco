import assert from "node:assert/strict";
import { test } from "node:test";
import enTree from "../../locales/en.json" with { type: "json" };
import zhCnTree from "../../locales/zh-CN.json" with { type: "json" };
import { registerI18nRuntime, tr } from "./i18n.ts";
import { type AppLocale, flattenMessages, lookupMessage } from "./locale.ts";
import { createLocaleSyncController } from "./localeSync.ts";

const dictionaries: Readonly<Record<AppLocale, Readonly<Record<string, string>>>> = {
  en: flattenMessages(enTree),
  "zh-CN": flattenMessages(zhCnTree),
};

test("createLocaleSyncController handles NSH 0.9.0 async setLocale(null), same-tick coalescing, and subsequent OS language changes", () => {
  let override: AppLocale | undefined = undefined;
  let osLanguages: readonly string[] = ["zh-Hans-CN", "en-US"];
  // Models NSH 0.9.0 (`i18n.rs:228-241`, `components.rs:8280`, `engine/lib.rs:5114-5119`):
  // - `setLocale(tag)` synchronously mutates `shownLanguages` and records an active engine override
  //   that gets prepended to EVERY subsequent OS language update until `setLocale(null)` is flushed.
  // - `setLocale(null)` does NOT mutate `shownLanguages` synchronously; it only sets `queuedOp = null`.
  // - Only the LAST `queuedOp` in a turn runs on the platform.
  let engineOverride: AppLocale | null = null;
  let shownLanguages: readonly string[] = osLanguages;
  let queuedOp: AppLocale | null | undefined = undefined;
  const opLog: (AppLocale | null)[] = [];
  let active: AppLocale = "zh-CN";

  const emitOsUpdate = (nextOs: readonly string[]) => {
    osLanguages = nextOs;
    // Matches `nsh-engine-0.9.0/src/lib.rs:5114-5119`: active engineOverride is prepended to OS updates.
    shownLanguages = engineOverride ? [engineOverride, ...osLanguages] : osLanguages;
    controller.onReactiveChange(override, shownLanguages);
  };

  const controller = createLocaleSyncController({
    getOverride: () => override,
    readLanguages: () => shownLanguages,
    setNshLocale: (locale) => {
      opLog.push(locale);
      queuedOp = locale;
      if (locale !== null) {
        engineOverride = locale;
        shownLanguages = [locale, ...osLanguages];
      }
    },
    getActiveLocale: () => active,
    setActiveLocale: (locale) => {
      active = locale;
    },
    batch: (fn) => fn(),
  });

  const flushPlatformOp = () => {
    const op = queuedOp;
    queuedOp = undefined;
    if (op === null) {
      engineOverride = null;
      shownLanguages = osLanguages;
      controller.onReactiveChange(override, shownLanguages);
    } else if (op !== undefined) {
      engineOverride = op;
      shownLanguages = [op, ...osLanguages];
      controller.onReactiveChange(override, shownLanguages);
    }
  };

  // 1. Launch on macOS zh-Hans-CN with System Default -> keeps NSH override at null (no setLocale call).
  assert.equal(controller.sync(true), "zh-CN");
  assert.equal(active, "zh-CN");
  assert.equal(engineOverride, null);
  assert.deepEqual(opLog, []);

  // 2. Live OS change while on System Default works immediately (nothing prepended).
  emitOsUpdate(["en-US"]);
  assert.equal(active, "en");
  emitOsUpdate(["zh-Hans-CN", "en-US"]);
  assert.equal(active, "zh-CN");

  // 3. Switch explicitly to English.
  override = "en";
  assert.equal(controller.sync(), "en");
  assert.equal(active, "en");
  assert.equal(engineOverride, "en");
  flushPlatformOp();

  // 4. Switch back to System Default:
  //    - Queues ONLY `null` (never overwritten in the same turn).
  //    - `active` immediately restores to `"zh-CN"` using captured OS languages (zero UI lag).
  override = undefined;
  opLog.length = 0;
  assert.equal(controller.sync(), "zh-CN");
  assert.equal(active, "zh-CN");
  assert.deepEqual(opLog, [null]);
  assert.equal(queuedOp, null);

  // Synchronous reactive echo before async platform reply does not overwrite queued `null`.
  assert.equal(controller.onReactiveChange(undefined, shownLanguages), "zh-CN");
  assert.deepEqual(opLog, [null]);
  assert.equal(queuedOp, null);

  // 5. Platform flushes `setLocale(null)` and delivers genuine OS languages -> keeps NSH override `null`!
  flushPlatformOp();
  assert.equal(active, "zh-CN");
  assert.equal(engineOverride, null);
  assert.deepEqual(opLog, [null]);

  // 6. R2-1 regression: changing OS preferred language AFTER returning to System Default must NOT be
  //    masked by a re-written explicit `"zh-CN"` override prepended by NSH engine!
  emitOsUpdate(["en-US"]);
  assert.equal(active, "en");
  assert.equal(engineOverride, null);
  assert.deepEqual(shownLanguages, ["en-US"]);

  emitOsUpdate(["zh-Hant-TW"]);
  assert.equal(active, "zh-CN");
  assert.equal(engineOverride, null);
});

test("launching with explicit override still captures OS languages before first setLocale so switching to system restores immediately", () => {
  let override: AppLocale | undefined = "en";
  const osLanguages: readonly string[] = ["zh-Hans-CN", "en-US"];
  let shownLanguages: readonly string[] = osLanguages;
  let queuedOp: AppLocale | null | undefined = undefined;
  let active: AppLocale = "zh-CN";

  const controller = createLocaleSyncController({
    getOverride: () => override,
    readLanguages: () => shownLanguages,
    setNshLocale: (locale) => {
      queuedOp = locale;
      if (locale !== null) shownLanguages = [locale, ...osLanguages];
    },
    getActiveLocale: () => active,
    setActiveLocale: (locale) => {
      active = locale;
    },
    batch: (fn) => fn(),
  });

  // Starts with saved explicit "en", capturing ["zh-Hans-CN", "en-US"] before overriding.
  assert.equal(controller.sync(true), "en");
  assert.equal(active, "en");
  assert.deepEqual(shownLanguages, ["en", "zh-Hans-CN", "en-US"]);

  // Switching to "system" immediately switches activeLocale to "zh-CN" and queues `null` alone.
  override = undefined;
  assert.equal(controller.onReactiveChange(undefined, shownLanguages), "zh-CN");
  assert.equal(active, "zh-CN");
  assert.equal(queuedOp, null);
});

test("atomic batch sync prevents one-switch lag in reactive consumers translating via tr()", () => {
  let override: AppLocale | undefined = "en";
  let nshLocale: AppLocale | null = "en";
  let active: AppLocale = "en";
  let batchDepth = 0;
  let dirty = false;
  const observed: string[] = [];

  const flushConsumer = () => {
    observed.push(tr("conversation.workedSeconds.other", { count: 6 }));
  };

  registerI18nRuntime({
    translate: (key, params) => lookupMessage(dictionaries, active, key, params),
    getLocale: () => active,
  });

  try {
    const controller = createLocaleSyncController({
      getOverride: () => override,
      readLanguages: () => (nshLocale ? [nshLocale] : ["zh-Hans-CN"]),
      setNshLocale: (locale) => {
        nshLocale = locale;
      },
      getActiveLocale: () => active,
      setActiveLocale: (locale) => {
        active = locale;
        if (batchDepth > 0) dirty = true;
        else flushConsumer();
      },
      batch: (fn) => {
        batchDepth++;
        try {
          fn();
        } finally {
          batchDepth--;
          if (batchDepth === 0 && dirty) {
            dirty = false;
            flushConsumer();
          }
        }
      },
    });

    controller.sync(true);
    override = "zh-CN";
    controller.sync();
    override = "en";
    controller.sync();

    assert.deepEqual(observed, ["Worked for 6s", "工作了 6 秒", "Worked for 6s"]);
  } finally {
    registerI18nRuntime(null);
  }
});
