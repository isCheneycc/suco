import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { Effort } from "@suco/protocol";
import {
  activeCyberProgram,
  cyberProgramLabel,
  debossMentionBackground,
  debossMentionBoxShadow,
  debossMentionMetrics,
  debossMentionMistGradient,
  debossMentionSeamGradient,
  debossMentionSeamShadow,
  effortAt,
  effortCapsuleShadow,
  effortFlowSilkGradient,
  effortIndex,
  effortOrbPrimaryGradient,
  effortOrbSecondaryGradient,
  effortProgress,
  effortSheenGradient,
  effortSilkGradient,
  effortThumbShadow,
  effortTone,
  hexToRgba,
  resolvedEffortForDisplay,
  visibleCyberPrograms,
} from "./effortPalette.ts";
import { INLINE_BLOCK_KINDS, inlineMetricsForHost, textBlockMetrics } from "./typography.ts";

const ALL_EFFORTS: readonly Effort[] = ["low", "medium", "high", "xhigh", "max", "ultra"];

describe("effortPalette (Quiet Luxury mineral system)", () => {
  test("maps all 6 semantic efforts in both light and dark modes with exact Quiet Luxury hex tokens", () => {
    assert.deepEqual(effortTone("low", "light"), {
      stops: ["#C4C5C1", "#5A5C60", "#2A2C30"],
      glow: "#5A5C60",
      highlight: "#EAEBE7",
      label: "#4A4C50",
    });
    assert.deepEqual(effortTone("low", "dark"), {
      stops: ["#9E9F9B", "#5A5C60", "#2E3035"],
      glow: "#9E9F9B",
      highlight: "#DFDFDB",
      label: "#B8B9B5",
    });
    assert.deepEqual(effortTone("medium", "light"), {
      stops: ["#8FA89B", "#1E4D45", "#0F2B26"],
      glow: "#1E4D45",
      highlight: "#C9E2D5",
      label: "#1E4D45",
    });
    assert.deepEqual(effortTone("medium", "dark"), {
      stops: ["#8FA89B", "#2B665C", "#13352F"],
      glow: "#6E9C8C",
      highlight: "#C6E6D7",
      label: "#8FA89B",
    });
    assert.deepEqual(effortTone("high", "light"), {
      stops: ["#A3BED0", "#3A617E", "#162C40"],
      glow: "#3A617E",
      highlight: "#D6EBFA",
      label: "#3A617E",
    });
    assert.deepEqual(effortTone("high", "dark"), {
      stops: ["#A3BED0", "#4A7799", "#1B354C"],
      glow: "#7DA9C8",
      highlight: "#D4ECFF",
      label: "#A3BED0",
    });
    assert.deepEqual(effortTone("xhigh", "light"), {
      stops: ["#E4BE82", "#A66332", "#4E2A14"],
      glow: "#A66332",
      highlight: "#FCE5B8",
      label: "#8F5328",
    });
    assert.deepEqual(effortTone("xhigh", "dark"), {
      stops: ["#E4BE82", "#B8723E", "#5A3219"],
      glow: "#D9A566",
      highlight: "#FFE5B4",
      label: "#E4BE82",
    });
    assert.deepEqual(effortTone("max", "light"), {
      stops: ["#C8BCD6", "#6D5B7E", "#332540"],
      glow: "#6D5B7E",
      highlight: "#EAE0F7",
      label: "#614F72",
    });
    assert.deepEqual(effortTone("max", "dark"), {
      stops: ["#C8BCD6", "#836E96", "#3E2E4E"],
      glow: "#A892BC",
      highlight: "#EFE4FF",
      label: "#C8BCD6",
    });
    assert.deepEqual(effortTone("ultra", "light"), {
      stops: ["#D5A7B1", "#7E3546", "#3D1520"],
      glow: "#7E3546",
      highlight: "#F7CED7",
      label: "#7E3546",
    });
    assert.deepEqual(effortTone("ultra", "dark"), {
      stops: ["#D5A7B1", "#964357", "#4D1B29"],
      glow: "#C97A8B",
      highlight: "#FFD0DA",
      label: "#D5A7B1",
    });

    for (const effort of ALL_EFFORTS) {
      for (const mode of ["light", "dark"] as const) {
        const tone = effortTone(effort, mode);
        assert.match(
          effortSilkGradient(tone),
          /^linear-gradient\(90deg, #[0-9A-F]{6} 0%, #[0-9A-F]{6} 54%, #[0-9A-F]{6} 100%\)$/,
        );
        const flow = effortFlowSilkGradient(tone);
        assert.equal(
          flow,
          `linear-gradient(90deg, ${tone.stops[0]} 0%, ${tone.stops[1]} 13%, ${tone.stops[2]} 25%, ${tone.stops[1]} 37%, ${tone.stops[0]} 50%, ${tone.stops[1]} 63%, ${tone.stops[2]} 75%, ${tone.stops[1]} 87%, ${tone.stops[0]} 100%)`,
        );
        assert.match(effortSheenGradient(mode), /^linear-gradient\(180deg,/);
        assert.equal(
          effortOrbPrimaryGradient(tone, mode),
          `radial-gradient(circle at center, ${hexToRgba(tone.highlight, mode === "dark" ? 0.88 : 0.95)} 0%, ${hexToRgba(tone.stops[0], 0.45)} 42%, ${hexToRgba(tone.stops[0], 0)} 72%)`,
        );
        assert.equal(
          effortOrbSecondaryGradient(tone, mode),
          `radial-gradient(circle at center, ${hexToRgba(tone.highlight, mode === "dark" ? 0.44 : 0.38)} 0%, ${hexToRgba(tone.glow, 0.2)} 48%, ${hexToRgba(tone.glow, 0)} 74%)`,
        );
        assert.ok(effortCapsuleShadow(tone, mode).includes("rgba("));
        assert.ok(effortThumbShadow(tone, mode).includes("rgba("));
      }
    }
  });

  test("deboss mention helpers produce light/dark deboss gradients, localized mist, and zero-black-edge seams", () => {
    assert.equal(debossMentionBackground("light"), "linear-gradient(180deg, #e7e7e4 0%, #ecece9 100%)");
    assert.equal(debossMentionBackground("dark"), "linear-gradient(180deg, #1f1f1f 0%, #232323 100%)");

    assert.equal(
      debossMentionBoxShadow("light"),
      "inset 0 1px 2px rgba(28, 28, 28, 0.095), inset 0 0 0 0.5px rgba(28, 28, 28, 0.065), 0 1px 0 rgba(255, 255, 255, 0.88)",
    );
    assert.equal(
      debossMentionBoxShadow("dark"),
      "inset 0 1px 2.5px rgba(0, 0, 0, 0.58), inset 0 0 0 0.5px rgba(0, 0, 0, 0.38), 0 1px 0 rgba(255, 255, 255, 0.075)",
    );

    // Representative concrete snapshots (xhigh light & dark) to catch accidental stop/alpha drift.
    const xhighLight = effortTone("xhigh", "light");
    const xhighDark = effortTone("xhigh", "dark");
    assert.equal(
      debossMentionMistGradient(xhighLight, "light"),
      "radial-gradient(ellipse at 74% 96%, rgba(166, 99, 50, 0.13) 0%, rgba(166, 99, 50, 0) 72%)",
    );
    assert.equal(
      debossMentionMistGradient(xhighDark, "dark"),
      "radial-gradient(ellipse at 74% 96%, rgba(217, 165, 102, 0.24) 0%, rgba(217, 165, 102, 0) 72%)",
    );
    assert.equal(
      debossMentionSeamGradient(xhighLight, "light"),
      "linear-gradient(90deg, rgba(228, 190, 130, 0) 0%, #E4BE82 22%, #A66332 76%, rgba(166, 99, 50, 0) 100%)",
    );
    assert.equal(
      debossMentionSeamGradient(xhighDark, "dark"),
      "linear-gradient(90deg, rgba(255, 229, 180, 0) 0%, #FFE5B4 26%, #D9A566 74%, rgba(217, 165, 102, 0) 100%)",
    );
    assert.equal(debossMentionSeamShadow(xhighLight, "light"), "0 0 4px rgba(166, 99, 50, 0.3)");
    assert.equal(debossMentionSeamShadow(xhighDark, "dark"), "0 0 4px rgba(217, 165, 102, 0.48)");

    // Invariants across all 6 efforts × light/dark without mirroring production template strings.
    for (const effort of ALL_EFFORTS) {
      for (const mode of ["light", "dark"] as const) {
        const tone = effortTone(effort, mode);
        const mist = debossMentionMistGradient(tone, mode);
        assert.ok(!mist.includes("transparent"), `${effort}/${mode} mist must avoid transparent keyword`);
        const mistRgba = mist.match(/rgba\((\d+, \d+, \d+), ([0-9.]+)\)/g);
        assert.equal(mistRgba?.length, 2, `${effort}/${mode} mist should have peak + alpha-0 tail stops`);
        assert.ok(mist.includes(hexToRgba(tone.glow, 0)), `${effort}/${mode} mist must fade to glow rgb with alpha 0`);

        const seam = debossMentionSeamGradient(tone, mode);
        assert.ok(!seam.includes("transparent"), `${effort}/${mode} seam must avoid transparent keyword`);
        const expectedStartHex = mode === "dark" ? tone.highlight : tone.stops[0];
        const expectedEndHex = mode === "dark" ? tone.glow : tone.stops[1];
        assert.ok(
          seam.startsWith(`linear-gradient(90deg, ${hexToRgba(expectedStartHex, 0)} 0%, ${expectedStartHex} `),
          `${effort}/${mode} seam start must fade from matching RGB alpha-0`,
        );
        assert.ok(
          seam.endsWith(`${expectedEndHex} 7${mode === "dark" ? "4" : "6"}%, ${hexToRgba(expectedEndHex, 0)} 100%)`),
          `${effort}/${mode} seam end must fade to matching RGB alpha-0`,
        );

        const shadow = debossMentionSeamShadow(tone, mode);
        assert.match(shadow, /^0 0 4px rgba\(\d+, \d+, \d+, 0\.\d+\)$/);
      }
    }
  });

  test("debossMentionMetrics stays within NSH/Figtree baseline budgets across 10–28pt and all block kinds", () => {
    for (const host of ["message", "reply"] as const) {
      for (const block of INLINE_BLOCK_KINDS) {
        for (let size = 10; size <= 28; size += 1) {
          const hostMetrics = textBlockMetrics(host, { size, weight: 400 }, block);
          const inline = inlineMetricsForHost(hostMetrics, "prose");
          const m = debossMentionMetrics(inline, 400);

          assert.ok(m.height <= hostMetrics.lineHeight, `${host}/${block}/${size}: height exceeds host lineHeight`);
          assert.ok(m.height >= m.label.lineHeight, `${host}/${block}/${size}: height narrower than label lineHeight`);

          const hostUp = 0.5 * hostMetrics.lineHeight + 0.35 * hostMetrics.size;
          const hostDown = 0.5 * hostMetrics.lineHeight - 0.35 * hostMetrics.size;
          const chipUp = 0.5 * m.height + 0.35 * m.label.size;
          const chipDown = 0.5 * m.height - 0.35 * m.label.size;
          assert.ok(
            chipDown <= hostDown + 1e-9,
            `${host}/${block}/${size}: chipDown (${chipDown}) exceeds hostDown (${hostDown})`,
          );
          assert.ok(chipUp <= hostUp + 1e-9, `${host}/${block}/${size}: chipUp (${chipUp}) exceeds hostUp (${hostUp})`);
          assert.ok(
            Math.ceil(chipDown) <= Math.ceil(hostDown),
            `${host}/${block}/${size}: rounded chipDown exceeds rounded hostDown`,
          );
          assert.ok(
            Math.ceil(chipUp) <= Math.ceil(hostUp),
            `${host}/${block}/${size}: rounded chipUp exceeds rounded hostUp`,
          );

          assert.ok(
            m.iconSize >= 11 && m.iconSize <= 22,
            `${host}/${block}/${size}: iconSize ${m.iconSize} out of cap`,
          );
          assert.ok(
            m.effortSize >= 10 && m.effortSize <= 18,
            `${host}/${block}/${size}: effortSize ${m.effortSize} out of cap`,
          );
        }
      }
    }

    // Default 16pt (`baseWeight = 400`): body keeps 22pt, H4 recovers to 20pt, H3/H2/H1 scale cleanly.
    const defaultMsg = debossMentionMetrics(
      inlineMetricsForHost(textBlockMetrics("message", { size: 16, weight: 400 }, "body"), "prose"),
      400,
    );
    assert.equal(defaultMsg.height, 22);
    assert.equal(defaultMsg.label.size, 14);
    assert.equal(defaultMsg.label.lineHeight, 18);
    assert.equal(defaultMsg.label.weight, 500);
    assert.equal(defaultMsg.iconSize, 13);
    assert.equal(defaultMsg.effortSize, 11);
    assert.equal(defaultMsg.effortWeight, 600);
    assert.equal(defaultMsg.showSeam, true);

    const h4 = debossMentionMetrics(
      inlineMetricsForHost(textBlockMetrics("message", { size: 16, weight: 400 }, "h4"), "prose"),
      400,
    );
    assert.equal(h4.height, 20);
    assert.equal(h4.label.weight, 500);
    assert.equal(h4.effortWeight, 600);
    assert.equal(h4.showSeam, true);

    const expectedHeadingHeights = [
      ["h3", 22],
      ["h2", 26],
      ["h1", 34],
    ] as const;
    for (const [heading, expectedHeight] of expectedHeadingHeights) {
      const m = debossMentionMetrics(
        inlineMetricsForHost(textBlockMetrics("message", { size: 16, weight: 400 }, heading), "prose"),
        400,
      );
      assert.equal(m.height, expectedHeight, `16pt ${heading} height`);
      assert.equal(m.label.weight, 500, `16pt ${heading} must not stack heading host weight onto 400`);
      assert.equal(m.effortWeight, 600, `16pt ${heading} effort weight`);
    }

    // Heavier base reading weight (500) steps label to 600 and effort to 700 without extra heading weight stacking.
    for (const block of ["body", "h1", "h4"] as const) {
      const boldBase = debossMentionMetrics(
        inlineMetricsForHost(textBlockMetrics("reply", { size: 16, weight: 500 }, block), "prose"),
        500,
      );
      assert.equal(boldBase.label.weight, 600, `baseWeight 500 ${block} label weight`);
      assert.equal(boldBase.effortWeight, 700, `baseWeight 500 ${block} effort weight`);
    }

    // Bottom seam hides on tight 10–12pt H4 headings and appears from 13–28pt H4.
    for (let size = 10; size <= 28; size += 1) {
      const m = debossMentionMetrics(
        inlineMetricsForHost(textBlockMetrics("message", { size, weight: 400 }, "h4"), "prose"),
        400,
      );
      assert.equal(m.showSeam, size >= 13, `${size}pt H4 showSeam`);
    }

    // Large 28pt H1 caps decorative icon and effort sizes to protect model name legibility.
    const bigH1 = debossMentionMetrics(
      inlineMetricsForHost(textBlockMetrics("reply", { size: 28, weight: 400 }, "h1"), "prose"),
      400,
    );
    assert.equal(bigH1.iconSize, 22);
    assert.equal(bigH1.effortSize, 18);
  });

  test("hexToRgba converts hex colors and clamps alpha", () => {
    assert.equal(hexToRgba("#3A617E", 0.32), "rgba(58, 97, 126, 0.32)");
    assert.equal(hexToRgba("#FFFFFF", 2), "rgba(255, 255, 255, 1)");
    assert.equal(hexToRgba("#000000", -1), "rgba(0, 0, 0, 0)");
  });

  test("effortIndex, effortAt, and effortProgress handle 1-tier, 3-tier, and 6-tier models safely", () => {
    const threeTier: readonly Effort[] = ["low", "medium", "high"];
    assert.equal(effortIndex(threeTier, "high", "medium"), 2);
    assert.equal(effortIndex(threeTier, null, "medium"), 1);
    assert.equal(effortIndex(threeTier, "ultra", "medium"), 1);
    assert.equal(effortIndex(threeTier, "ultra", null), 0);
    assert.equal(effortIndex([], "high", "low"), 0);

    // Claude / unspecified default (both current and model.defaultEffort are null) stays null instead of faking low (R4-2).
    assert.equal(resolvedEffortForDisplay(threeTier, null, null), null);
    assert.equal(resolvedEffortForDisplay(threeTier, null, "medium"), "medium");
    assert.equal(resolvedEffortForDisplay(threeTier, "high", null), "high");
    assert.equal(resolvedEffortForDisplay(threeTier, "ultra", null), null);

    assert.equal(effortAt(threeTier, -5), "low");
    assert.equal(effortAt(threeTier, 0.4), "low");
    assert.equal(effortAt(threeTier, 0.6), "medium");
    assert.equal(effortAt(threeTier, 99), "high");
    assert.equal(effortAt([], 0), null);

    assert.equal(effortProgress(0, 1), 1);
    assert.equal(effortProgress(0, 6), 0);
    assert.equal(effortProgress(3, 6), 0.6);
    assert.equal(effortProgress(5, 6), 1);
  });

  test("Cyber helpers hide single-tier arrays and label known programs cleanly", () => {
    assert.deepEqual(visibleCyberPrograms(undefined), []);
    assert.deepEqual(visibleCyberPrograms([]), []);
    assert.deepEqual(visibleCyberPrograms(["standard"]), []);
    assert.deepEqual(visibleCyberPrograms(["daybreakBlue", "standard", "daybreakRed"]), [
      "standard",
      "daybreakBlue",
      "daybreakRed",
    ]);

    assert.equal(cyberProgramLabel("standard"), "标准");
    assert.equal(cyberProgramLabel("daybreakBlue"), "Blue");
    assert.equal(cyberProgramLabel("daybreakRed"), "Red");
    assert.equal(cyberProgramLabel("customTier"), "customTier");

    const programs = ["standard", "daybreakBlue", "daybreakRed"];
    assert.equal(activeCyberProgram(undefined, programs), "standard");
    assert.equal(activeCyberProgram(null, programs), "standard");
    assert.equal(activeCyberProgram("unknown", programs), "standard");
    assert.equal(activeCyberProgram("daybreakRed", programs), "daybreakRed");
  });
});
