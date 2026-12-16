// NSH runtime i18n integration: keeps NSH's `setLocale` synced with explicit preference or macOS preferred languages.
import { batch, effect, localeSettings, signal, untracked } from "nsh";
import { setLocale as nshSetLocale, t as nshT, type TranslationKey } from "nsh/i18n";
import { registerI18nRuntime } from "../stores/i18n.ts";
import { type AppLocale, selectPluralForm } from "../stores/locale.ts";
import { createLocaleSyncController } from "../stores/localeSync.ts";
import { languageOverride, registerLocaleSync } from "../stores/ui.ts";

export { availableLocales } from "nsh/i18n";

const activeLocaleState = signal<AppLocale>("zh-CN");

/** The effective UI locale (`"zh-CN"` or `"en"`), updated atomically alongside `nshSetLocale`. */
export const activeLocale = (): AppLocale => activeLocaleState();

/**
 * Typed reactive translation helper that always resolves against `activeLocale()` unless an explicit `locale`
 * option is passed, ensuring views never read a stale NSH global locale during explicit or `null` transitions.
 */
export const t = ((key: TranslationKey, options?: Record<string, unknown>) => {
  const loc = activeLocale();
  const merged = options?.locale !== undefined ? options : options ? { ...options, locale: loc } : { locale: loc };
  return nshT(key, merged as never);
}) as typeof nshT;

const controller = createLocaleSyncController({
  getOverride: () => untracked(languageOverride),
  readLanguages: () => untracked(localeSettings).languages,
  setNshLocale: (locale) => nshSetLocale(locale),
  getActiveLocale: () => untracked(activeLocaleState),
  setActiveLocale: (locale) => activeLocaleState.set(locale),
  batch,
});

let initialized = false;

/**
 * Synchronously applies the resolved locale before menus, tray, notifications, or windows render,
 * registers NSH's reactive `t` for pure store modules, and tracks subsequent preference / OS changes.
 */
export function initLocaleSync(): void {
  controller.sync(true);
  if (initialized) return;
  initialized = true;
  registerLocaleSync(() => {
    controller.sync();
  });
  registerI18nRuntime({
    translate: (key, params) => {
      const loc = activeLocale();
      return nshT(key as TranslationKey, (params ? { ...params, locale: loc } : { locale: loc }) as never);
    },
    getLocale: () => activeLocale(),
  });
  effect(() => {
    const override = languageOverride();
    const languages = override === undefined ? localeSettings().languages : [];
    controller.onReactiveChange(override, languages);
  });
}

/** Typed plural helper that avoids `Intl.PluralRules` (unsupported in NSH 0.9.0 QuickJS). */
export function tp<OneKey extends TranslationKey, OtherKey extends TranslationKey>(
  oneKey: OneKey,
  otherKey: OtherKey,
  count: number,
  extra?: Record<string, string | number>,
): string {
  const loc = activeLocale();
  const params = { count, ...extra, locale: loc };
  return selectPluralForm(loc, count) === "one"
    ? nshT(oneKey as TranslationKey, params as never)
    : nshT(otherKey as TranslationKey, params as never);
}
