// Pure locale matching, plural selection, message lookup, and release-notes fallback.
// Zero NSH/Node dependencies so both QuickJS client and node:test run the exact same logic.

export const SUPPORTED_LOCALES = ["zh-CN", "en"] as const;
export type AppLocale = (typeof SUPPORTED_LOCALES)[number];
export type LanguagePreference = "system" | AppLocale;

export const DEFAULT_LANGUAGE: LanguagePreference = "system";

/** Fixed native language names shown in Settings regardless of current UI language. */
export const LANGUAGE_FIXED_LABELS: Readonly<Record<AppLocale, string>> = {
  "zh-CN": "简体中文",
  en: "English",
};

export function parseLanguageOverride(value: unknown): AppLocale | undefined {
  return value === "zh-CN" || value === "en" ? value : undefined;
}

const normalizeTag = (tag: string): string => tag.trim().replaceAll("_", "-").toLowerCase();

const EXTLANG_SUBTAG = /^[a-z]{3}$/;
const SCRIPT_SUBTAG = /^[a-z]{4}$/;
const REGION_SUBTAG = /^(?:[a-z]{2}|\d{3})$/;

interface ParsedLanguageTag {
  primary: string;
  script: string | null;
  region: string | null;
}

/**
 * Parses `language[-extlang*][-script][-region]` positionally per BCP 47 (RFC 5646),
 * stopping at any singleton extension or private-use subtag (`x-*`, `u-*`, etc.).
 */
function parseLanguageTag(normalized: string): ParsedLanguageTag | null {
  const parts = normalized.split("-");
  const primary = parts[0];
  if (!primary || !/^[a-z]{2,3}$/.test(primary)) return null;

  let index = 1;
  let extlangs = 0;
  while (index < parts.length && extlangs < 3 && EXTLANG_SUBTAG.test(parts[index]!)) {
    index++;
    extlangs++;
  }

  let script: string | null = null;
  if (index < parts.length) {
    const part = parts[index]!;
    if (part.length === 1) return { primary, script: null, region: null };
    if (SCRIPT_SUBTAG.test(part)) {
      script = part;
      index++;
    }
  }

  let region: string | null = null;
  if (index < parts.length) {
    const part = parts[index]!;
    if (part.length === 1) return { primary, script, region: null };
    if (REGION_SUBTAG.test(part)) {
      region = part;
    }
  }

  return { primary, script, region };
}

function findSupported<L extends string>(supported: readonly L[], candidates: readonly string[]): L | null {
  for (const candidate of candidates) {
    const found = supported.find((item) => normalizeTag(item) === candidate);
    if (found !== undefined) return found;
  }
  return null;
}

/**
 * Matches one BCP 47 language tag against `supported`.
 * Parses `script` and `region` positionally so explicit script (`Hans`/`Hant`) always takes precedence over region,
 * and private-use / extension subtags (`x-*`, `u-*`) never trigger region heuristics.
 * When `supported` includes a Traditional Chinese locale (`zh-TW`, `zh-Hant`, `zh-HK`, `zh-MO`),
 * Traditional Chinese tags prefer it before falling back to Simplified Chinese (`zh-CN`).
 * In Phase 1 (only `zh-CN` and `en`), Traditional Chinese falls back to `zh-CN`.
 */
export function matchLanguageTag<L extends string = AppLocale>(
  tag: string,
  supported: readonly L[] = SUPPORTED_LOCALES as unknown as readonly L[],
): L | null {
  const normalized = normalizeTag(tag);
  if (!normalized) return null;
  const parsed = parseLanguageTag(normalized);
  if (!parsed) return null;

  if (parsed.primary === "zh") {
    const isTraditional =
      parsed.script === "hant" ||
      (parsed.script === null && (parsed.region === "tw" || parsed.region === "hk" || parsed.region === "mo"));
    if (isTraditional) {
      const tradCandidates =
        parsed.region === "tw"
          ? ["zh-tw", "zh-hant-tw", "zh-hant", "zh-hk", "zh-hant-hk", "zh-mo", "zh-hant-mo"]
          : parsed.region === "hk"
            ? ["zh-hk", "zh-hant-hk", "zh-hant", "zh-tw", "zh-hant-tw", "zh-mo", "zh-hant-mo"]
            : parsed.region === "mo"
              ? ["zh-mo", "zh-hant-mo", "zh-hk", "zh-hant-hk", "zh-hant", "zh-tw", "zh-hant-tw"]
              : ["zh-hant", "zh-tw", "zh-hant-tw", "zh-hk", "zh-hant-hk", "zh-mo", "zh-hant-mo"];
      const trad = findSupported(supported, tradCandidates);
      if (trad !== null) return trad;
    }
    return findSupported(supported, ["zh-cn", "zh-hans-cn", "zh-hans", "zh"]);
  }

  if (parsed.primary === "en") {
    const exact = findSupported(supported, [normalized, "en"]);
    if (exact !== null) return exact;
    return supported.find((item) => normalizeTag(item).startsWith("en-")) ?? null;
  }

  return null;
}

/** Picks the first supported locale from the OS preferred-language list, falling back to `fallback` (English). */
export function matchSystemLocale<L extends string = AppLocale>(
  preferredLanguages: readonly string[] | undefined,
  fallback: L = "en" as L,
  supported: readonly L[] = SUPPORTED_LOCALES as unknown as readonly L[],
): L {
  if (preferredLanguages) {
    for (const tag of preferredLanguages) {
      if (typeof tag !== "string") continue;
      const matched = matchLanguageTag(tag, supported);
      if (matched !== null) return matched;
    }
  }
  return fallback;
}

/** Explicit user selection always wins over system preferred languages. */
export function resolveAppLocale(
  explicit: AppLocale | undefined,
  preferredLanguages: readonly string[] | undefined,
): AppLocale {
  if (explicit) return explicit;
  return matchSystemLocale(preferredLanguages, "en");
}

/**
 * Selects plural form without relying on `Intl.PluralRules` (which is unavailable in NSH 0.9.0 QuickJS).
 * English distinguishes `1` (`one`) from `0`, `2`, etc. (`other`); Simplified Chinese uses `other`.
 */
export function selectPluralForm(locale: AppLocale, count: number): "one" | "other" {
  if (locale === "en") return Math.abs(count) === 1 ? "one" : "other";
  return "other";
}

/** Replaces `%{name}` placeholders, preserving unmatched placeholders as-is. */
export function formatMessage(template: string, params?: Readonly<Record<string, string | number>>): string {
  if (!params) return template;
  return template.replace(/%\{([A-Za-z0-9_]+)\}/g, (match, name: string) =>
    Object.hasOwn(params, name) ? String(params[name]) : match,
  );
}

/** Flattens nested locale JSON objects into dot-separated keys matching NSH's `locales/` format. */
export function flattenMessages(tree: Readonly<Record<string, unknown>>, prefix = ""): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(tree)) {
    const fullKey = prefix ? `${prefix}.${key}` : key;
    if (typeof value === "string") {
      out[fullKey] = value;
    } else if (value && typeof value === "object" && !Array.isArray(value)) {
      Object.assign(out, flattenMessages(value as Record<string, unknown>, fullKey));
    }
  }
  return out;
}

/**
 * Looks up `key` in `dictionaries[locale]`, falling back to `dictionaries.en` when missing or empty,
 * and finally returning `${locale}.${key}` (matching NSH `t()` fallback behavior).
 */
export function lookupMessage(
  dictionaries: Readonly<Record<AppLocale, Readonly<Record<string, string>>>>,
  locale: AppLocale,
  key: string,
  params?: Readonly<Record<string, string | number>>,
): string {
  const primary = dictionaries[locale]?.[key];
  if (typeof primary === "string" && primary.length > 0) return formatMessage(primary, params);
  const fallback = dictionaries.en?.[key];
  if (typeof fallback === "string" && fallback.length > 0) return formatMessage(fallback, params);
  return `${locale}.${key}`;
}

/**
 * Returns the BCP 47 locale tag passed to NSH `checkForUpdate({ locale })`.
 * NSH's native updater resolves localized release notes in order: exact locale -> primary language -> default notes.
 */
export function resolveUpdateLocale(locale: AppLocale): AppLocale {
  return locale;
}
