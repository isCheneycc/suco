// Pure translation bridge for store/service modules (usable in both NSH runtime and node:test).
// In the NSH client, `platform/i18n.ts` registers NSH's reactive `t` and `activeLocale`.
// In Node tests (without NSH), lookups read directly from `apps/client/locales/*.json`.
import enTree from "../../locales/en.json" with { type: "json" };
import zhCnTree from "../../locales/zh-CN.json" with { type: "json" };
import { type AppLocale, flattenMessages, lookupMessage, selectPluralForm } from "./locale.ts";

export type TranslateParams = Readonly<Record<string, string | number>>;

interface I18nRuntime {
  translate(key: string, params?: TranslateParams): string;
  getLocale(): AppLocale;
}

const dictionaries: Readonly<Record<AppLocale, Readonly<Record<string, string>>>> = {
  en: flattenMessages(enTree),
  "zh-CN": flattenMessages(zhCnTree),
};

let runtime: I18nRuntime | null = null;
let fallbackLocale: AppLocale = "zh-CN";

export function registerI18nRuntime(next: I18nRuntime | null): void {
  runtime = next;
}

export function setFallbackLocale(locale: AppLocale): void {
  fallbackLocale = locale;
}

export function withFallbackLocale<T>(locale: AppLocale, fn: () => T): T {
  const prev = fallbackLocale;
  fallbackLocale = locale;
  try {
    return fn();
  } finally {
    fallbackLocale = prev;
  }
}

export function currentLocale(): AppLocale {
  return runtime ? runtime.getLocale() : fallbackLocale;
}

export function tr(key: string, params?: TranslateParams): string {
  if (runtime) return runtime.translate(key, params);
  return lookupMessage(dictionaries, fallbackLocale, key, params);
}

export function trPlural(oneKey: string, otherKey: string, count: number, params?: TranslateParams): string {
  const form = selectPluralForm(currentLocale(), count);
  const key = form === "one" ? oneKey : otherKey;
  return tr(key, { count, ...params });
}
