// Quiet Luxury mineral palette ("冷峻矿物系") and pure slider/Cyber helpers for the model picker.
// Kept pure (no NSH imports) so node:test covers every tier, mode, clamping edge case, and Cyber visibility rule.
import type { Effort } from "@suco/protocol/client";
import { tr } from "./i18n.ts";
import type { InlineMetrics, InlineTextMetrics } from "./typography.ts";

export type PaletteMode = "light" | "dark";

export interface EffortTone {
  readonly stops: readonly [string, string, string];
  readonly glow: string;
  readonly highlight: string;
  readonly label: string;
}

const LIGHT_PALETTE: Record<Effort, EffortTone> = {
  low: { stops: ["#C4C5C1", "#5A5C60", "#2A2C30"], glow: "#5A5C60", highlight: "#EAEBE7", label: "#4A4C50" },
  medium: { stops: ["#8FA89B", "#1E4D45", "#0F2B26"], glow: "#1E4D45", highlight: "#C9E2D5", label: "#1E4D45" },
  high: { stops: ["#A3BED0", "#3A617E", "#162C40"], glow: "#3A617E", highlight: "#D6EBFA", label: "#3A617E" },
  xhigh: { stops: ["#E4BE82", "#A66332", "#4E2A14"], glow: "#A66332", highlight: "#FCE5B8", label: "#8F5328" },
  max: { stops: ["#C8BCD6", "#6D5B7E", "#332540"], glow: "#6D5B7E", highlight: "#EAE0F7", label: "#614F72" },
  ultra: { stops: ["#D5A7B1", "#7E3546", "#3D1520"], glow: "#7E3546", highlight: "#F7CED7", label: "#7E3546" },
};

const DARK_PALETTE: Record<Effort, EffortTone> = {
  low: { stops: ["#9E9F9B", "#5A5C60", "#2E3035"], glow: "#9E9F9B", highlight: "#DFDFDB", label: "#B8B9B5" },
  medium: { stops: ["#8FA89B", "#2B665C", "#13352F"], glow: "#6E9C8C", highlight: "#C6E6D7", label: "#8FA89B" },
  high: { stops: ["#A3BED0", "#4A7799", "#1B354C"], glow: "#7DA9C8", highlight: "#D4ECFF", label: "#A3BED0" },
  xhigh: { stops: ["#E4BE82", "#B8723E", "#5A3219"], glow: "#D9A566", highlight: "#FFE5B4", label: "#E4BE82" },
  max: { stops: ["#C8BCD6", "#836E96", "#3E2E4E"], glow: "#A892BC", highlight: "#EFE4FF", label: "#C8BCD6" },
  ultra: { stops: ["#D5A7B1", "#964357", "#4D1B29"], glow: "#C97A8B", highlight: "#FFD0DA", label: "#D5A7B1" },
};

export function effortTone(effort: Effort, mode: PaletteMode): EffortTone {
  return mode === "dark" ? DARK_PALETTE[effort] : LIGHT_PALETTE[effort];
}

export function hexToRgba(hex: string, alpha: number): string {
  const clean = hex.replace(/^#/, "");
  const r = Number.parseInt(clean.slice(0, 2), 16);
  const g = Number.parseInt(clean.slice(2, 4), 16);
  const b = Number.parseInt(clean.slice(4, 6), 16);
  const clamped = Math.max(0, Math.min(1, alpha));
  return `rgba(${r}, ${g}, ${b}, ${Number(clamped.toFixed(2))})`;
}

/** 3-stop silk metallic linear gradient for the filled capsule bar. */
export function effortSilkGradient(tone: EffortTone): string {
  const [s0, s1, s2] = tone.stops;
  return `linear-gradient(90deg, ${s0} 0%, ${s1} 54%, ${s2} 100%)`;
}

/** Top specular silk sheen layered over the filled capsule bar. */
export function effortSheenGradient(mode: PaletteMode): string {
  const topAlpha = mode === "dark" ? 0.24 : 0.34;
  const midAlpha = mode === "dark" ? 0.03 : 0.06;
  const bottomAlpha = mode === "dark" ? 0.22 : 0.14;
  return `linear-gradient(180deg, rgba(255, 255, 255, ${topAlpha}) 0%, rgba(255, 255, 255, ${midAlpha}) 44%, rgba(0, 0, 0, ${bottomAlpha}) 100%)`;
}

/** 2-cycle seamless mineral silk ribbon for continuous Liquid Silk horizontal flow (`0%..50%` mirrors `50%..100%`). */
export function effortFlowSilkGradient(tone: EffortTone): string {
  const [s0, s1, s2] = tone.stops;
  return `linear-gradient(90deg, ${s0} 0%, ${s1} 13%, ${s2} 25%, ${s1} 37%, ${s0} 50%, ${s1} 63%, ${s2} 75%, ${s1} 87%, ${s0} 100%)`;
}

/** Primary pearlescent soft-light orb drifting across the Liquid Silk capsule. */
export function effortOrbPrimaryGradient(tone: EffortTone, mode: PaletteMode): string {
  return `radial-gradient(circle at center, ${hexToRgba(tone.highlight, mode === "dark" ? 0.88 : 0.95)} 0%, ${hexToRgba(tone.stops[0], 0.45)} 42%, ${hexToRgba(tone.stops[0], 0)} 72%)`;
}

/** Secondary counter-drifting pearlescent orb blended with `plus-lighter` for organic liquid depth. */
export function effortOrbSecondaryGradient(tone: EffortTone, mode: PaletteMode): string {
  return `radial-gradient(circle at center, ${hexToRgba(tone.highlight, mode === "dark" ? 0.44 : 0.38)} 0%, ${hexToRgba(tone.glow, 0.2)} 48%, ${hexToRgba(tone.glow, 0)} 74%)`;
}

/** Quiet Luxury ambient glow around the thick effort capsule. */
export function effortCapsuleShadow(tone: EffortTone, mode: PaletteMode, active = false): string {
  if (mode === "dark") {
    return [
      `0 0 14px ${hexToRgba(tone.glow, active ? 0.56 : 0.42)}`,
      `0 2px 10px ${hexToRgba(tone.glow, active ? 0.42 : 0.3)}`,
      "inset 0 1px 0 rgba(255, 255, 255, 0.26)",
    ].join(", ");
  }
  return [
    `0 2px 10px ${hexToRgba(tone.glow, active ? 0.44 : 0.32)}`,
    `0 0 18px ${hexToRgba(tone.glow, active ? 0.24 : 0.16)}`,
    "inset 0 1px 0 rgba(255, 255, 255, 0.32)",
  ].join(", ");
}

/** Luminous ring around the embedded white slider thumb. */
export function effortThumbShadow(tone: EffortTone, mode: PaletteMode, active = false): string {
  return [
    `0 1px 3px rgba(0, 0, 0, ${mode === "dark" ? 0.4 : 0.26})`,
    `0 0 ${active ? 10 : 7}px ${hexToRgba(tone.glow, mode === "dark" ? 0.72 : 0.48)}`,
    "0 0 2px rgba(255, 255, 255, 0.9)",
  ].join(", ");
}

export interface DebossMentionMetrics {
  readonly label: InlineTextMetrics;
  readonly height: number;
  readonly iconSize: number;
  readonly effortSize: number;
  readonly effortWeight: number;
  readonly showSeam: boolean;
}

/**
 * Derives baseline-safe deboss model mention geometry from host inline metrics.
 * Reserves a 2pt safety margin inside `host.lineHeight` so baseline-aligned chips never expand compact heading
 * line height (e.g. 22pt body, 20pt H4 at 16pt), tracks the base reading weight rather than stacking heading
 * boldness, caps decorative icon and effort sizes on large headings, and hides the bottom seam when vertical
 * clearance drops below 6pt.
 */
export function debossMentionMetrics(inline: InlineMetrics, baseWeight?: number): DebossMentionMetrics {
  const labelBase = inline.compact;
  const height = Math.max(10, Math.min(labelBase.lineHeight + 4, inline.host.lineHeight - 2));
  const labelLineHeight = Math.min(labelBase.lineHeight, height);
  const resolvedBaseWeight = baseWeight ?? inline.host.weight;
  const labelWeight = Math.min(700, resolvedBaseWeight + 100);
  const label: InlineTextMetrics = { size: labelBase.size, weight: labelWeight, lineHeight: labelLineHeight };
  const iconSize = Math.min(22, labelLineHeight, Math.max(11, labelBase.size - 1));
  const effortSize = Math.min(18, Math.max(10, labelBase.size - 3));
  const effortWeight = Math.min(700, labelWeight + 100);
  const showSeam = height - effortSize >= 6;
  return { label, height, iconSize, effortSize, effortWeight, showSeam };
}

/** Recessed CNC deboss track gradient for sent-message model mentions. */
export function debossMentionBackground(mode: PaletteMode): string {
  return mode === "dark"
    ? "linear-gradient(180deg, #1f1f1f 0%, #232323 100%)"
    : "linear-gradient(180deg, #e7e7e4 0%, #ecece9 100%)";
}

/** Localized right-edge mineral mist layered inside the deboss well when an effort tier is active. */
export function debossMentionMistGradient(tone: EffortTone, mode: PaletteMode): string {
  return `radial-gradient(ellipse at 74% 96%, ${hexToRgba(tone.glow, mode === "dark" ? 0.24 : 0.13)} 0%, ${hexToRgba(tone.glow, 0)} 72%)`;
}

/** Recessed deboss well inner shadow and subtle bottom specular rim for sent-message model mentions. */
export function debossMentionBoxShadow(mode: PaletteMode): string {
  if (mode === "dark") {
    return "inset 0 1px 2.5px rgba(0, 0, 0, 0.58), inset 0 0 0 0.5px rgba(0, 0, 0, 0.38), 0 1px 0 rgba(255, 255, 255, 0.075)";
  }
  return "inset 0 1px 2px rgba(28, 28, 28, 0.095), inset 0 0 0 0.5px rgba(28, 28, 28, 0.065), 0 1px 0 rgba(255, 255, 255, 0.88)";
}

/** Bottom-inlaid 1.5px mineral light-seam gradient beneath the effort label inside a deboss model mention. */
export function debossMentionSeamGradient(tone: EffortTone, mode: PaletteMode): string {
  if (mode === "dark") {
    return `linear-gradient(90deg, ${hexToRgba(tone.highlight, 0)} 0%, ${tone.highlight} 26%, ${tone.glow} 74%, ${hexToRgba(tone.glow, 0)} 100%)`;
  }
  return `linear-gradient(90deg, ${hexToRgba(tone.stops[0], 0)} 0%, ${tone.stops[0]} 22%, ${tone.stops[1]} 76%, ${hexToRgba(tone.stops[1], 0)} 100%)`;
}

/** Subtle mineral ambient glow cast by the inlaid bottom light-seam. */
export function debossMentionSeamShadow(tone: EffortTone, mode: PaletteMode): string {
  return `0 0 4px ${hexToRgba(tone.glow, mode === "dark" ? 0.48 : 0.3)}`;
}

/**
 * Resolves the concrete effort to display on the slider: returns `null` when both `current` and `fallback`
 * (`model.defaultEffort`) are unset, rather than faking the first tier.
 */
export function resolvedEffortForDisplay(
  efforts: readonly Effort[],
  current: Effort | null,
  fallback: Effort | null,
): Effort | null {
  if (efforts.length === 0) return null;
  if (current !== null && efforts.includes(current)) return current;
  if (fallback !== null && efforts.includes(fallback)) return fallback;
  return null;
}

/** Resolves the active effort index inside `efforts`, falling back cleanly when unset or absent. */
export function effortIndex(efforts: readonly Effort[], current: Effort | null, fallback: Effort | null): number {
  if (efforts.length === 0) return 0;
  if (current !== null) {
    const idx = efforts.indexOf(current);
    if (idx !== -1) return idx;
  }
  if (fallback !== null) {
    const idx = efforts.indexOf(fallback);
    if (idx !== -1) return idx;
  }
  return 0;
}

/** Clamps and snaps a raw slider value to a valid effort in `efforts`. */
export function effortAt(efforts: readonly Effort[], rawValue: number): Effort | null {
  if (efforts.length === 0) return null;
  const idx = Math.max(0, Math.min(efforts.length - 1, Math.round(rawValue)));
  return efforts[idx] ?? null;
}

/** Normalized `0..1` fill fraction along the slider (`1` when only one effort exists). */
export function effortProgress(index: number, count: number): number {
  if (count <= 1) return 1;
  return Math.max(0, Math.min(1, index / (count - 1)));
}

const CYBER_LABELS: Record<string, string> = {
  daybreakBlue: "Blue",
  daybreakRed: "Red",
};

/** Display name for a Cyber access program tier. */
export function cyberProgramLabel(id: string): string {
  if (id === "standard") return tr("picker.standard");
  return CYBER_LABELS[id] ?? id;
}

/** Returns Cyber programs to render in the picker; hidden (`[]`) unless the model offers more than one option. */
export function visibleCyberPrograms(programs: readonly string[] | undefined): string[] {
  if (!programs || programs.length <= 1) return [];
  const hasStandard = programs.includes("standard");
  return hasStandard ? ["standard", ...programs.filter((p) => p !== "standard")] : [...programs];
}

/** Normalizes the selected Cyber program against the visible options (`null`/`undefined` maps to `"standard"`). */
export function activeCyberProgram(cyber: string | null | undefined, programs: readonly string[]): string {
  if (cyber && programs.includes(cyber)) return cyber;
  if (programs.includes("standard")) return "standard";
  return programs[0] ?? "standard";
}
