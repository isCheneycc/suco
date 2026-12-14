import assert from "node:assert/strict";
import { test } from "node:test";
import { noOrphan } from "./wrap.ts";

test("the last two Chinese characters are joined so the last line never holds one alone", () => {
  assert.equal(noOrphan("你确认后才开始改动"), "你确认后才开始改\u2060动");
  assert.equal(noOrphan("仍会询问。"), "仍会询\u2060问。", "trailing punctuation stays after the joined pair");
  assert.equal(noOrphan("改动"), "改动", "too short to wrap");
});

test("anything else is left whole: Latin words, a raw message ending in an emoji or a code", () => {
  assert.equal(noOrphan("run it now"), "run it now");
  assert.equal(noOrphan("模型异常👩‍💻"), "模型异常👩‍💻");
  assert.equal(noOrphan("请求失败 E42"), "请求失败 E42");
});
