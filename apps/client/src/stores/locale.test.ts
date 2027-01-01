import assert from "node:assert/strict";
import { test } from "node:test";
import { formatMessage, lookupMessage, matchLanguageTag, matchSystemLocale } from "./locale.ts";

test("matchLanguageTag recognizes script, region, Traditional Chinese fallback, and unknown tags", () => {
  assert.equal(matchLanguageTag("zh-CN"), "zh-CN");
  assert.equal(matchLanguageTag("zh-Hans-CN"), "zh-CN");
  assert.equal(matchLanguageTag("zh_Hans_SG"), "zh-CN");
  assert.equal(matchLanguageTag("zh-Hant-TW"), "zh-CN");
  assert.equal(matchLanguageTag("zh-HK"), "zh-CN");
  assert.equal(matchLanguageTag("zh-MO"), "zh-CN");
  assert.equal(matchLanguageTag("en"), "en");
  assert.equal(matchLanguageTag("en-US"), "en");
  assert.equal(matchLanguageTag("en-GB"), "en");
  assert.equal(matchLanguageTag("en_AU"), "en");
  assert.equal(matchLanguageTag("ja-JP"), null);
  assert.equal(matchLanguageTag("fr-FR"), null);
  assert.equal(matchLanguageTag(""), null);
  assert.equal(matchLanguageTag("   "), null);
});

test("matchLanguageTag matches Traditional Chinese locales when supported and falls back to zh-CN otherwise", () => {
  const withTw = ["zh-CN", "zh-TW", "en"] as const;
  assert.equal(matchLanguageTag("zh-Hant-TW", withTw), "zh-TW");
  assert.equal(matchLanguageTag("zh-TW", withTw), "zh-TW");
  assert.equal(matchLanguageTag("zh-Hant", withTw), "zh-TW");
  assert.equal(matchLanguageTag("zh-Hant-HK", withTw), "zh-TW");
  assert.equal(matchLanguageTag("zh-Hans-CN", withTw), "zh-CN");
  assert.equal(matchSystemLocale(["ja-JP", "zh-Hant-TW", "en-US"], "en", withTw), "zh-TW");

  const withTwAndHk = ["zh-CN", "zh-HK", "zh-TW", "en"] as const;
  assert.equal(matchLanguageTag("zh-Hant-HK", withTwAndHk), "zh-HK");
  assert.equal(matchLanguageTag("zh-Hant-TW", withTwAndHk), "zh-TW");
  assert.equal(matchLanguageTag("zh-yue-Hant-HK", withTwAndHk), "zh-HK");

  // Explicit Simplified script (`Hans`) takes precedence over Traditional regions (TW/HK/MO),
  // and private-use / extension subtags (`x-*`, `u-*`) never trigger region heuristics.
  const withAllTrad = ["zh-CN", "zh-TW", "zh-HK", "zh-MO", "en"] as const;
  assert.equal(matchLanguageTag("zh-Hans-TW", withAllTrad), "zh-CN");
  assert.equal(matchLanguageTag("zh-Hans-HK", withAllTrad), "zh-CN");
  assert.equal(matchLanguageTag("zh-Hans-MO", withAllTrad), "zh-CN");
  assert.equal(matchLanguageTag("zh-cmn-Hans-TW", withAllTrad), "zh-CN");
  assert.equal(matchLanguageTag("zh-CN-x-hk", withAllTrad), "zh-CN");
  assert.equal(matchLanguageTag("zh-x-tw", withAllTrad), "zh-CN");
  assert.equal(matchLanguageTag("zh-u-rg-hkzzzz", withAllTrad), "zh-CN");
  assert.equal(matchLanguageTag("zh-MO", withAllTrad), "zh-MO");

  // Phase 1 default supported locales (zh-CN + en): Traditional Chinese falls back to zh-CN.
  assert.equal(matchLanguageTag("zh-Hant-TW"), "zh-CN");
  assert.equal(matchSystemLocale(["zh-Hant-TW", "en-US"]), "zh-CN");
});

test("matchSystemLocale follows OS preferred-language priority and falls back to English", () => {
  assert.equal(matchSystemLocale(["ja-JP", "zh-Hans-CN", "en-US"]), "zh-CN");
  assert.equal(matchSystemLocale(["fr-FR", "en-GB", "zh-CN"]), "en");
  assert.equal(matchSystemLocale(["ja-JP", "zh-Hant-TW"]), "zh-CN");
  assert.equal(matchSystemLocale(["ja-JP", "ko-KR", "de-DE"]), "en");
  assert.equal(matchSystemLocale([]), "en");
  assert.equal(matchSystemLocale(undefined), "en");
});

test("formatMessage interpolates %{param} placeholders and preserves unknown ones", () => {
  assert.equal(formatMessage("Hello %{name}, %{count} items", { name: "Suco", count: 3 }), "Hello Suco, 3 items");
  assert.equal(formatMessage("Keep %{missing} intact", { other: 1 }), "Keep %{missing} intact");
  assert.equal(formatMessage("No params"), "No params");
});

test("lookupMessage falls back from missing or empty locale value to English and finally locale.key", () => {
  const dicts = {
    "zh-CN": { greeting: "你好 %{name}", emptyKey: "" },
    en: { greeting: "Hello %{name}", onlyInEn: "English fallback %{n}", emptyKey: "Fallback for empty" },
  };
  assert.equal(lookupMessage(dicts, "zh-CN", "greeting", { name: "Suco" }), "你好 Suco");
  assert.equal(lookupMessage(dicts, "zh-CN", "onlyInEn", { n: 2 }), "English fallback 2");
  assert.equal(lookupMessage(dicts, "zh-CN", "emptyKey"), "Fallback for empty");
  assert.equal(lookupMessage(dicts, "en", "missing.key"), "en.missing.key");
  assert.equal(lookupMessage(dicts, "zh-CN", "missing.key"), "zh-CN.missing.key");
});
