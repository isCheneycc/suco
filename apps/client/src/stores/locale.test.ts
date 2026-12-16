import assert from "node:assert/strict";
import { test } from "node:test";
import enTree from "../../locales/en.json" with { type: "json" };
import zhCnTree from "../../locales/zh-CN.json" with { type: "json" };
import { currentLocale, setFallbackLocale, tr, trPlural, withFallbackLocale } from "./i18n.ts";
import {
  flattenMessages,
  formatMessage,
  LANGUAGE_FIXED_LABELS,
  lookupMessage,
  matchLanguageTag,
  matchSystemLocale,
  parseLanguageOverride,
  resolveAppLocale,
  resolveUpdateLocale,
  selectPluralForm,
} from "./locale.ts";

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

test("explicit language selection wins over OS languages and system restores fallback", () => {
  assert.equal(resolveAppLocale("en", ["zh-Hans-CN"]), "en");
  assert.equal(resolveAppLocale("zh-CN", ["en-US"]), "zh-CN");
  assert.equal(resolveAppLocale(undefined, ["zh-Hans-CN", "en-US"]), "zh-CN");
  assert.equal(resolveAppLocale(undefined, ["en-GB", "zh-Hans-CN"]), "en");
  assert.equal(resolveAppLocale(undefined, ["ja-JP"]), "en");

  assert.equal(parseLanguageOverride("zh-CN"), "zh-CN");
  assert.equal(parseLanguageOverride("en"), "en");
  assert.equal(parseLanguageOverride("system"), undefined);
  assert.equal(parseLanguageOverride("fr"), undefined);
  assert.equal(parseLanguageOverride(null), undefined);

  assert.equal(LANGUAGE_FIXED_LABELS["zh-CN"], "简体中文");
  assert.equal(LANGUAGE_FIXED_LABELS.en, "English");
});

test("formatMessage interpolates %{param} placeholders and preserves unknown ones", () => {
  assert.equal(formatMessage("Hello %{name}, %{count} items", { name: "Suco", count: 3 }), "Hello Suco, 3 items");
  assert.equal(formatMessage("Keep %{missing} intact", { other: 1 }), "Keep %{missing} intact");
  assert.equal(formatMessage("No params"), "No params");
});

test("selectPluralForm handles English 0/1/2 and Simplified Chinese", () => {
  assert.equal(selectPluralForm("en", 0), "other");
  assert.equal(selectPluralForm("en", 1), "one");
  assert.equal(selectPluralForm("en", 2), "other");
  assert.equal(selectPluralForm("en", 42), "other");
  assert.equal(selectPluralForm("zh-CN", 0), "other");
  assert.equal(selectPluralForm("zh-CN", 1), "other");
  assert.equal(selectPluralForm("zh-CN", 2), "other");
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

test("pure i18n bridge renders both zh-CN and en dictionaries including English plurals", () => {
  const zh = flattenMessages(zhCnTree);
  const en = flattenMessages(enTree);
  assert.ok(Object.keys(zh).length > 400);
  assert.equal(Object.keys(zh).length, Object.keys(en).length);

  withFallbackLocale("en", () => {
    assert.equal(currentLocale(), "en");
    assert.equal(tr("session.new"), "New Session");
    assert.equal(trPlural("changes.fileCount.one", "changes.fileCount.other", 0), "0 files");
    assert.equal(trPlural("changes.fileCount.one", "changes.fileCount.other", 1), "1 file");
    assert.equal(trPlural("changes.fileCount.one", "changes.fileCount.other", 2), "2 files");
    assert.equal(
      tr("dock.settledMultipleQuestions", { first: "Pick a DB", count: 2 }),
      "2 questions including Pick a DB",
    );
    assert.equal(tr("quota.credits"), "Credits");
    assert.equal(
      trPlural("attachments.moreImagesA11y.one", "attachments.moreImagesA11y.other", 1),
      "1 more image, click to preview",
    );
    assert.equal(
      trPlural("attachments.moreImagesA11y.one", "attachments.moreImagesA11y.other", 3),
      "3 more images, click to preview",
    );
  });

  setFallbackLocale("zh-CN");
  assert.equal(currentLocale(), "zh-CN");
  assert.equal(tr("session.new"), "新对话");
  assert.equal(tr("quota.credits"), "积分");
});

test("resolveUpdateLocale passes the active BCP 47 locale directly to NSH updater", () => {
  assert.equal(resolveUpdateLocale("zh-CN"), "zh-CN");
  assert.equal(resolveUpdateLocale("en"), "en");
});
