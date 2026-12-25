import { test } from "node:test";
import assert from "node:assert/strict";
import { outputLabel } from "./outputLabel.ts";

test("output labels keep the original extension case and don't split dotted custom titles", () => {
  assert.deepEqual(outputLabel("预约页.V2.HTML", "index.html"), {
    name: "预约页.V2",
    suffix: ".HTML",
    format: "",
    glyph: "code",
  });
  assert.deepEqual(outputLabel("手册 2.1", "manual.pdf"), {
    name: "手册 2.1",
    suffix: "",
    format: "PDF",
    glyph: "pdf",
  });
  assert.equal(outputLabel("发布会", "talk.pptx").glyph, "slide");
  assert.equal(outputLabel("试听", "track", "audio/mpeg").glyph, "audio");
  assert.equal(outputLabel("预告", "clip.mov").glyph, "video");
  assert.equal(outputLabel("日期", "slots.csv").glyph, "data");
});
