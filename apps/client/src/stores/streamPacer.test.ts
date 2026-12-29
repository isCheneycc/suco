import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  advancePacerIndex,
  hasLoneSurrogate,
  hasMarkdownFence,
  isInsideOpenCodeFence,
  nextGraphemeBoundary,
  stepGraphemeSafe,
  StreamPacer,
} from "./streamPacer.ts";

describe("streamPacer Unicode & Markdown boundary safety", () => {
  it("M2: preserves all Unicode combining marks (Japanese dakuten, Arabic harakat, Latin), flags, skin tones, and ZWJ", () => {
    const cases: Array<[string, number]> = [
      ["か\u3099", 2],
      ["ن\u064e", 2],
      ["e\u0301", 2],
      ["🇨🇳", 4],
      ["👩‍💻", 5],
      ["👨‍👩‍👧‍👦", 11],
      ["👋🏽", 4],
    ];
    for (const [cluster, expectedLen] of cases) {
      assert.equal(
        nextGraphemeBoundary(cluster, 0),
        expectedLen,
        `nextGraphemeBoundary failed for ${JSON.stringify(cluster)}`,
      );
      assert.equal(
        advancePacerIndex(`${cluster}后`, 0, 1),
        expectedLen,
        `advancePacerIndex split ${JSON.stringify(cluster)}`,
      );
    }

    const accented = "Cafe\u0301!";
    assert.equal(advancePacerIndex(accented, 0, 2), accented.length);
    assert.equal(stepGraphemeSafe(`A👨‍👩‍👧‍👦B`, 0, 2), 1 + "👨‍👩‍👧‍👦".length);

    const sample = `A👨‍👩‍👧‍👦か\u3099ن\u064e🇨🇳${accented}👋🏽末`;
    let pos = 0;
    while (pos < sample.length) {
      const next = advancePacerIndex(sample, pos, 1);
      assert.ok(next > pos);
      const piece = sample.slice(pos, next);
      assert.equal(hasLoneSurrogate(piece), false);
      assert.equal(/^\p{Mark}/u.test(piece), false, `dangling combining mark in ${JSON.stringify(piece)}`);
      assert.notEqual(piece.codePointAt(0), 0x200d);
      pos = next;
    }
    assert.equal(pos, sample.length);
  });

  it("M4 & S2: paces code fences by character budget, stops at closing fence, holds trailing half-line, and matches shared CommonMark fence scanner", () => {
    const md = "先看一段代码：\n```ts\nconst a = 1;\nconst b = 2;\n```\n完成。";
    const fenceIdx = md.indexOf("```ts");
    const firstFenceEnd = md.indexOf("\n", fenceIdx) + 1;

    // Prose stepping across an opening fence stops cleanly right before the opening fence line.
    assert.equal(advancePacerIndex(md, 0, fenceIdx + 8), fenceIdx);
    assert.equal(advancePacerIndex(md, fenceIdx, 3), firstFenceEnd);
    assert.equal(isInsideOpenCodeFence(md, firstFenceEnd), true);
    assert.equal(md.slice(firstFenceEnd, advancePacerIndex(md, firstFenceEnd, 4)), "const a = 1;\n");

    // M4 case 1: 100 short lines `x\n` (200 chars) inside a code fence drains within 250ms maxLagMs (not 1221ms).
    const shortLinesCode = `\`\`\`txt\n${"x\n".repeat(100)}\`\`\`\n`;
    const shortPacer = new StreamPacer("");
    shortPacer.setTarget(shortLinesCode, 0);
    let shortDoneAt = -1;
    for (let t = 16; t <= 400; t += 16) {
      const s = shortPacer.step(t);
      if (s.shownLen === shortLinesCode.length) {
        shortDoneAt = t;
        break;
      }
    }
    assert.ok(shortDoneAt > 0 && shortDoneAt <= 250, `100 short code lines finished at ${shortDoneAt}ms > 250ms`);

    // M4 case 2: 1 line of code + closing fence + 990 chars of prose MUST stop at closing fence (never dump 990 prose chars).
    const closeThenProse = `\`\`\`ts\nconst a = 1;\n\`\`\`\n${"文".repeat(990)}`;
    const closePacer = new StreamPacer("");
    closePacer.setTarget(closeThenProse, 0);
    assert.equal(closePacer.shownText, "```ts\n");
    const afterCloseStep = closePacer.step(16);
    assert.equal(afterCloseStep.text, "```ts\nconst a = 1;\n```\n");

    // M4 case 3: 1 complete code line followed by 200-char unfinished half-line MUST commit only the complete line and wait 140ms for the half-line.
    const halfLine = `\`\`\`ts\nconst a = 1;\n${"x".repeat(200)}`;
    const halfPacer = new StreamPacer("");
    halfPacer.setTarget("```ts\n", 0);
    halfPacer.setTarget(halfLine, 20);
    const step1 = halfPacer.step(40);
    assert.equal(step1.text, "```ts\nconst a = 1;\n");
    // 50ms later (lag = 70ms < 140ms): half-line is STILL held cleanly.
    const step2 = halfPacer.step(90);
    assert.equal(step2.text, "```ts\nconst a = 1;\n");
    // Once 140ms elapses (t = 170ms, lag = 150ms >= 140ms): half-line releases cleanly so it never stalls.
    const step3 = halfPacer.step(170);
    assert.equal(step3.text, halfLine);

    // S2: shared CommonMark fence scanner recognizes fences inside blockquotes and lists too.
    assert.equal(hasMarkdownFence(md), true);
    assert.equal(hasMarkdownFence("> ```ts\n> const x = 1;\n> ```"), true);
    assert.equal(hasMarkdownFence("- ```js\n  1 + 1\n  ```"), true);
    assert.equal(hasMarkdownFence("纯文本没有围栏。"), false);
  });

  it("preserves short English words, attaches trailing punctuation, and avoids splitting arrived links or **", () => {
    const prose = "Inspect streamPacer，以及 [docs](https://a.b/c) 和 **bold** 文本。";
    const end1 = advancePacerIndex(prose, 0, 13);
    assert.equal(prose.slice(0, end1), "Inspect streamPacer，");

    const linkStart = prose.indexOf("[docs]");
    const endLink = advancePacerIndex(prose, linkStart, 5);
    assert.equal(prose.slice(linkStart, endLink), "[docs](https://a.b/c)");

    const boldStart = prose.indexOf("**bold**");
    const endBold = advancePacerIndex(prose, boldStart, 1);
    assert.equal(prose.slice(boldStart, endBold), "**");
  });
});

describe("StreamPacer adaptive cadence, completion, pause, and authoritative snap", () => {
  it("cold mount with existing live text starts already displayed (never replays history)", () => {
    const pacer = new StreamPacer("已经流出的历史内容");
    assert.equal(pacer.shownText, "已经流出的历史内容");
    assert.equal(pacer.backlog, 0);
    assert.equal(pacer.step(100).active, false);
  });

  it("drains 130-char and 1000-char bursts smoothly at 16ms cadence strictly within 250ms maxLagMs", () => {
    for (const total of [130, 1000]) {
      const burst = "字".repeat(total);
      const pacer = new StreamPacer("");
      const first = pacer.setTarget(burst, 0);
      assert.ok(first.shownLen >= 4 && first.shownLen <= 12);

      const deltas: number[] = [];
      let prevLen = first.shownLen;
      let finishMs = -1;
      for (let t = 16; t <= 400; t += 16) {
        const s = pacer.step(t);
        if (s.changed) {
          deltas.push(s.shownLen - prevLen);
          prevLen = s.shownLen;
        }
        if (s.shownLen === burst.length) {
          finishMs = t;
          break;
        }
      }
      assert.ok(finishMs > 0 && finishMs <= 250, `burst(${total}) finished at ${finishMs}ms > 250ms`);
      assert.equal(pacer.shownText, burst);

      const maxDelta = Math.max(...deltas);
      const avgDelta = (total - first.shownLen) / deltas.length;
      assert.ok(
        maxDelta <= avgDelta * 1.6 + 8,
        `burst(${total}) had spiky frame step: max=${maxDelta}, avg=${avgDelta.toFixed(1)}, deltas=${deltas.join(",")}`,
      );
    }
  });

  it("M3: smooths pause-then-burst arrivals with NO idle-carryover first-frame spike", () => {
    const pacer = new StreamPacer("");
    pacer.setTarget("第一句先到。", 0);
    for (let t = 16; t <= 160; t += 16) pacer.step(t);
    assert.equal(pacer.shownText, "第一句先到。");

    // 500ms idle pause, then a 220-char burst arrives at t = 665ms.
    const arrivalMs = 665;
    const chunk2 = "顿".repeat(220);
    const full = `第一句先到。${chunk2}`;
    pacer.setTarget(full, arrivalMs);

    const deltas: number[] = [];
    let prevLen = pacer.shownLen;
    let doneAt = -1;
    for (let t = arrivalMs + 16; t <= arrivalMs + 350; t += 16) {
      const s = pacer.step(t);
      if (s.changed) {
        deltas.push(s.shownLen - prevLen);
        prevLen = s.shownLen;
      }
      if (s.shownLen === full.length) {
        doneAt = t;
        break;
      }
    }
    assert.ok(doneAt - arrivalMs <= 250, `pause-burst lag ${doneAt - arrivalMs}ms exceeded 250ms`);
    const maxDelta = Math.max(...deltas);
    const avgDelta = chunk2.length / deltas.length;
    // First frame MUST be smooth (~15 chars at 16ms cadence), never a 112-char / 50.9% idle-carryover spike.
    assert.ok(
      deltas[0]! <= avgDelta * 1.8 + 6,
      `pause-burst first-frame spike: first=${deltas[0]}, avg=${avgDelta.toFixed(1)}, deltas=${deltas.join(",")}`,
    );
    assert.ok(
      maxDelta <= avgDelta * 1.8 + 6,
      `pause-burst spiky step: max=${maxDelta}, avg=${avgDelta.toFixed(1)}, deltas=${deltas.join(",")}`,
    );
  });

  it("snaps immediately on non-prefix authoritative correction", () => {
    const pacer = new StreamPacer("");
    pacer.setTarget("草稿内容一二三四五六七八", 0);
    assert.ok(pacer.backlog > 0);
    const fixed = pacer.setTarget("修正后的完整权威文本", 40);
    assert.equal(fixed.text, "修正后的完整权威文本");
    assert.equal(fixed.active, false);
    assert.equal(pacer.backlog, 0);
  });

  it("enforces bounded catch-up ceiling (160ms) on completion and immediate snap for tiny remainders", () => {
    const tiny = new StreamPacer("");
    tiny.setTarget("测试一二三", 0);
    assert.ok(tiny.backlog <= 4);
    const doneTiny = tiny.markCompleting(20);
    assert.equal(doneTiny.text, "测试一二三");
    assert.equal(doneTiny.active, false);

    const pacer = new StreamPacer("");
    pacer.setTarget("这是一段在流式结束时仍有较多剩余字符需要平滑追赶完成的中文正文内容。", 0);
    const started = pacer.markCompleting(30);
    assert.equal(started.catchingUp, true);
    assert.equal(pacer.step(190).text, pacer.target);
    assert.equal(pacer.catchingUp, false);
  });

  it("drag-selection pause freezes advancement AND resists tiny completion snap until unpaused", () => {
    const pacer = new StreamPacer("");
    pacer.setTarget("old", 0);
    assert.equal(pacer.shownText, "old");

    pacer.setPaused(true, 10);
    pacer.setTarget("old..", 20);
    const completedWhilePaused = pacer.markCompleting(30);
    assert.equal(completedWhilePaused.text, "old");
    assert.equal(completedWhilePaused.changed, false);
    assert.equal(pacer.step(120).text, "old");

    pacer.setPaused(false, 200);
    assert.equal(pacer.step(216).text, "old..");
  });
});
