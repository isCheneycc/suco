import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { stepGraphemeSafe, StreamPacer } from "./streamPacer.ts";

function hasLoneSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 >= text.length || text.charCodeAt(i + 1) < 0xdc00 || text.charCodeAt(i + 1) > 0xdfff) return true;
      i++;
    } else if (code >= 0xdc00 && code <= 0xdfff) return true;
  }
  return false;
}

describe("streamPacer", () => {
  it("slices mixed Unicode prefixes without lone surrogates and makes monotonic progress to full input", () => {
    const sample = "A👨‍👩‍👧‍👦か\u3099ن\u064e🇨🇳Cafe\u0301!👋🏽末";
    let pos = 0;
    while (pos < sample.length) {
      const next = stepGraphemeSafe(sample, pos, 1);
      assert.ok(next > pos);
      const piece = sample.slice(pos, next);
      assert.equal(hasLoneSurrogate(piece), false);
      assert.equal(hasLoneSurrogate(sample.slice(0, next)), false);
      assert.equal(/^\p{Mark}/u.test(piece), false);
      assert.notEqual(piece.codePointAt(0), 0x200d);
      pos = next;
    }
    assert.equal(pos, sample.length);

    const pacer = new StreamPacer("");
    pacer.setTarget(sample, 0);
    let prev = pacer.shownLen;
    assert.equal(hasLoneSurrogate(pacer.shownText), false);
    for (let t = 50; t <= 2000 && pacer.shownLen < sample.length; t += 50) {
      const step = pacer.step(t);
      assert.ok(step.shownLen >= prev);
      assert.equal(hasLoneSurrogate(step.text), false);
      prev = step.shownLen;
    }
    assert.equal(pacer.shownText, sample);
  });
});
