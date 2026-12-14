import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { Effort } from "@suco/protocol";
import {
  activeCyberProgram,
  cyberProgramLabel,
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
