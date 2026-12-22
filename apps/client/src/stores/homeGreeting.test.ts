import assert from "node:assert/strict";
import { test } from "node:test";
import { pickHomeGreeting } from "./homeGreeting.ts";
import { tr, withFallbackLocale } from "./i18n.ts";

test("a fresh greeting follows the existing local time boundaries", () => {
  for (const [hour, period] of [
    [0, "Morning"],
    [10, "Morning"],
    [11, "Noon"],
    [13, "Noon"],
    [14, "Afternoon"],
    [17, "Afternoon"],
    [18, "Evening"],
    [23, "Evening"],
  ] as const) {
    assert.equal(pickHomeGreeting(hour).greeting, `home.greeting${period}`);
  }
});

test("all nine messages are available in either language and consecutive draws may repeat", () => {
  const draws = Array.from({ length: 9 }, (_, i) => pickHomeGreeting(14, () => i / 9).message);
  assert.equal(pickHomeGreeting(14, () => 0.99999).message, draws.at(-1));
  for (const locale of ["zh-CN", "en"] as const) {
    const messages = withFallbackLocale(locale, () => draws.map((key) => tr(key)));
    assert.equal(new Set(messages).size, 9);
    for (const message of messages) assert.match(message, /[。.]$/u);
  }
});
