// Pure locale-sync state machine shared between NSH runtime (`platform/i18n.ts`) and `node:test`.
// Handles NSH 0.9.0's exact `setLocale` contract:
// - `setLocale(tag)` updates `localeSettings().languages` synchronously, queues a platform op, AND causes
//   NSH engine to prepend `tag` to every subsequent OS language update until `setLocale(null)` clears it.
// - `setLocale(null)` only queues an async platform op to restore OS languages, and the core keeps only
//   the LAST locale op queued in the same tick.
// Therefore:
// - Explicit overrides (`"zh-CN"` / `"en"`) call `setLocale(override)`.
// - System Default (`undefined`) ALWAYS keeps NSH's override at `null` and drives all `t()`/`tp()`/`tr()`
//   translations through `activeLocale`, so live OS language changes are never masked by a prepended tag.
import { type AppLocale, resolveAppLocale } from "./locale.ts";

export interface LocaleSyncAdapter {
  getOverride(): AppLocale | undefined;
  readLanguages(): readonly string[];
  setNshLocale(locale: AppLocale | null): void;
  getActiveLocale(): AppLocale;
  setActiveLocale(locale: AppLocale): void;
  batch(fn: () => void): void;
}

export interface LocaleSyncController {
  /** Synchronizes NSH locale and activeLocale state; safe to call repeatedly without feedback loops. */
  sync(force?: boolean): AppLocale;
  /** Called by the reactive effect watching `languageOverride()` and `localeSettings().languages`. */
  onReactiveChange(override: AppLocale | undefined, currentLanguages: readonly string[]): AppLocale;
}

const languagesKey = (languages: readonly string[]): string => languages.join("\0");

export function createLocaleSyncController(adapter: LocaleSyncAdapter): LocaleSyncController {
  let syncing = false;
  let hasSynced = false;
  let hasNshOverride = false;
  let awaitingSystemLanguages = false;
  let lastSyncedOverride: AppLocale | undefined = undefined;
  let lastAppliedLanguagesKey: string | null = null;
  let lastKnownSystemLanguages: readonly string[] = [];

  function apply(override: AppLocale | undefined, incomingSystemLanguages?: readonly string[]): AppLocale {
    if (syncing) return adapter.getActiveLocale();
    syncing = true;
    try {
      // Explicit language override ("zh-CN" | "en"): capture initial OS languages on first run, then apply synchronously.
      if (override !== undefined) {
        if (!hasSynced && lastKnownSystemLanguages.length === 0) {
          const initial = adapter.readLanguages();
          if (initial.length > 0) lastKnownSystemLanguages = [...initial];
        }
        adapter.batch(() => {
          adapter.setNshLocale(override);
          adapter.setActiveLocale(override);
        });
        hasSynced = true;
        hasNshOverride = true;
        awaitingSystemLanguages = false;
        lastSyncedOverride = override;
        lastAppliedLanguagesKey = languagesKey(adapter.readLanguages());
        return override;
      }

      // First sync at launch on System Default: NSH override is already `null`; read genuine OS languages directly.
      if (!hasSynced) {
        const initial = adapter.readLanguages();
        if (initial.length > 0) lastKnownSystemLanguages = [...initial];
        const resolved = resolveAppLocale(undefined, lastKnownSystemLanguages);
        adapter.setActiveLocale(resolved);
        hasSynced = true;
        hasNshOverride = false;
        awaitingSystemLanguages = false;
        lastSyncedOverride = undefined;
        lastAppliedLanguagesKey = languagesKey(initial);
        return resolved;
      }

      // Genuine OS languages delivered asynchronously after `setNshLocale(null)` or from a live OS language change:
      // keep NSH's override at `null` so future OS language changes are never masked by a prepended explicit tag.
      if (incomingSystemLanguages !== undefined) {
        if (incomingSystemLanguages.length > 0) lastKnownSystemLanguages = [...incomingSystemLanguages];
        const resolved = resolveAppLocale(undefined, lastKnownSystemLanguages);
        adapter.setActiveLocale(resolved);
        hasNshOverride = false;
        awaitingSystemLanguages = false;
        lastSyncedOverride = undefined;
        lastAppliedLanguagesKey = languagesKey(incomingSystemLanguages);
        return resolved;
      }

      // Transitioning from an explicit override back to System Default:
      // queue `setNshLocale(null)` alone (if an override was set) and immediately update `activeLocale`
      // from `lastKnownSystemLanguages` so all views switch with zero lag on the same frame.
      const immediate = resolveAppLocale(undefined, lastKnownSystemLanguages);
      const shouldClearNsh = hasNshOverride;
      awaitingSystemLanguages = shouldClearNsh;
      lastSyncedOverride = undefined;
      adapter.batch(() => {
        if (shouldClearNsh) adapter.setNshLocale(null);
        adapter.setActiveLocale(immediate);
      });
      hasNshOverride = false;
      lastAppliedLanguagesKey = languagesKey(adapter.readLanguages());
      return immediate;
    } finally {
      syncing = false;
    }
  }

  function sync(force = false): AppLocale {
    const override = adapter.getOverride();
    if (!force && hasSynced) {
      const overrideChanged = override !== lastSyncedOverride;
      if (!overrideChanged) {
        if (override !== undefined && override === adapter.getActiveLocale()) return override;
        if (override === undefined && !awaitingSystemLanguages) {
          const current = adapter.readLanguages();
          if (languagesKey(current) === lastAppliedLanguagesKey) return adapter.getActiveLocale();
          return apply(undefined, current);
        }
        if (override === undefined && awaitingSystemLanguages) return adapter.getActiveLocale();
      }
    }
    return apply(override);
  }

  function onReactiveChange(override: AppLocale | undefined, currentLanguages: readonly string[]): AppLocale {
    if (syncing) return adapter.getActiveLocale();
    const overrideChanged = !hasSynced || override !== lastSyncedOverride;
    if (overrideChanged) {
      // Never treat stale pre-clear languages as OS languages when `override` just changed to `undefined`.
      return apply(override);
    }
    if (override !== undefined) {
      if (override === adapter.getActiveLocale()) return override;
      return apply(override);
    }
    if (languagesKey(currentLanguages) === lastAppliedLanguagesKey) {
      return adapter.getActiveLocale();
    }
    return apply(undefined, currentLanguages);
  }

  return { sync, onReactiveChange };
}
