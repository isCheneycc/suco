// The text sizes and weights the user picks (settings › appearance), per device like the appearance: the interface,
// replies (and the messages sent, the conversation's other text), the composer, and code (inline code, code blocks,
// a delegation's diff). Pure (no NSH imports) so node:test can cover it; `ui.ts` keeps and saves it.

import { tr } from "./i18n.ts";
import type { ThemeTypographyOverrides } from "./theme.ts";

/** A text's size in points and its weight. */
export interface TextStyle {
  size: number;
  weight: number;
}

export type TextRole = "ui" | "reply" | "composer" | "code";

export type Typography = Record<TextRole, TextStyle>;

export const DEFAULT_TYPOGRAPHY: Typography = {
  ui: { size: 14, weight: 400 },
  reply: { size: 16, weight: 400 },
  composer: { size: 14, weight: 400 },
  code: { size: 14, weight: 400 },
};

/** The sizes offered, in points. */
export const TEXT_SIZES: Record<TextRole, readonly number[]> = {
  ui: [12, 13, 14, 15, 16],
  reply: [13, 14, 15, 16, 17, 18, 20],
  composer: [12, 13, 14, 15, 16, 17, 18],
  code: [11, 12, 13, 14, 15, 16, 18],
};

/** The weights the bundled faces have (Figtree's and Katagami Mono's, Regular to Bold), in each role. */
export const TEXT_WEIGHTS: readonly number[] = [400, 500, 600, 700];

const WEIGHT_KEYS: Record<number, string> = {
  400: "appearance.weight.regular",
  500: "appearance.weight.medium",
  600: "appearance.weight.semibold",
  700: "appearance.weight.bold",
};

/** Inheritance has its own identity even when a fixed option equals the product default. */
export function textChoices(role: TextRole, field: keyof TextStyle, defaults = DEFAULT_TYPOGRAPHY) {
  const values = field === "size" ? TEXT_SIZES[role] : TEXT_WEIGHTS;
  const label = (value: number) =>
    field === "size" ? `${value} pt` : WEIGHT_KEYS[value] ? tr(WEIGHT_KEYS[value]!) : String(value);
  return [
    { value: "default", title: tr("appearance.followDefault", { value: label(defaults[role][field]) }) },
    ...values.map((value) => ({ value: String(value), title: label(value) })),
  ];
}

export type TypographyOverrides = Partial<Record<TextRole, Partial<TextStyle>>>;
const ROLES = ["ui", "reply", "composer", "code"] as const;

/** Keep valid explicit fields, even if a newer release happens to use the same value. */
export function parseTypographyOverrides(saved: unknown): TypographyOverrides {
  const result: TypographyOverrides = {};
  if (!saved || typeof saved !== "object") return result;
  for (const role of ROLES) {
    const style = (saved as Record<string, unknown>)[role];
    if (!style || typeof style !== "object") continue;
    const { size, weight } = style as Record<string, unknown>;
    const picked: Partial<TextStyle> = {};
    if (typeof size === "number" && TEXT_SIZES[role].includes(size)) picked.size = size;
    if (typeof weight === "number" && TEXT_WEIGHTS.includes(weight)) picked.weight = weight;
    if (picked.size !== undefined || picked.weight !== undefined) result[role] = picked;
  }
  return result;
}

export function resolveTypography(overrides: TypographyOverrides = {}, defaults = DEFAULT_TYPOGRAPHY): Typography {
  if (Object.keys(overrides).length === 0) return defaults;
  const result = { ...defaults };
  for (const role of ROLES) {
    if (overrides[role]) result[role] = { ...defaults[role], ...overrides[role] };
  }
  return result;
}

/** A line's height for text of `size`, `ratio` times it on whole points. */
export const lineHeight = (size: number, ratio: number) => Math.round(size * ratio);

/** Theme files can replace an individual size without replacing the chosen weight. */
export function themedTextStyle(role: TextRole, typography: Typography, theme: ThemeTypographyOverrides): TextStyle {
  const style = typography[role];
  const size = theme[`${role}Size`];
  return size === null ? style : { size, weight: style.weight };
}

export function codeMetrics(typography: Typography, theme: ThemeTypographyOverrides) {
  const style = themedTextStyle("code", typography, theme);
  return { ...style, rowHeight: lineHeight(style.size, 20 / 13) };
}

export function bodyTextClass({ size, weight }: TextStyle, ratio?: number): string {
  const spacing = ratio === undefined ? "" : ` leading-[${lineHeight(size, ratio)}px]`;
  return `text-[${size}px]${spacing} font-[${weight}]`;
}

/** List markers match their surrounding body text's size and line height, one weight step bolder, with tabular digits. */
export function listMarkerClass({ size, weight }: TextStyle, ratio?: number): string {
  return `${bodyTextClass({ size, weight: uiWeight(weight, 500) }, ratio)} tabular-nums`;
}

/**
 * Layout metrics for a formatted ordered list in `RichEditor`: keeps two-digit tabular markers (`10.`–`99.`) inside
 * both the clipped viewport (`content px-1` adds 4pt, NSH's marker adds 6pt trailing padding → `indent - 2` usable)
 * and NSH's marker box (`markerWidth - 6` usable, default 32pt). The `1.55` factor is calibrated to bundled Figtree
 * Bold tabular figures (~1.512 × size).
 */
export function orderedListLayout(size: number): { indent: number; markerWidth: number } {
  const indent = Math.max(20, Math.ceil(size * 1.55) + 2);
  return { indent, markerWidth: Math.max(32, indent + 4) };
}

// Generic font family tokens recognized by NSH's `for_each_font_family` (case-sensitive).
const SYSTEM_SANS_FAMILIES = new Set([
  "sans-serif",
  "system-ui",
  "ui-sans-serif",
  "-apple-system",
  "BlinkMacSystemFont",
]);
const SYSTEM_MONO_FAMILIES = new Set(["monospace", "ui-monospace"]);

/**
 * Formats one or more comma-separated CSS `font-family` entries into a Tailwind `font-[family-name:...]` class and
 * guarantees a generic system fallback (`sans-serif` or `monospace`).
 *
 * On macOS CoreText, a named Latin-only font (such as bundled Figtree) without an explicit fallback in
 * `kCTFontCascadeListAttribute` resolves CJK runs via `TFont::UserFallbacksForLanguage` whenever
 * `kCTLanguageAttributeName` (e.g. `zh-CN`) is present, repeatedly running `TFont::InitShapingGlyphs` and XType XPC
 * on every `CTFramesetter` (~50× slower). Appending `sans-serif` attaches `NSFont.systemFontOfSize_weight` to the
 * cascade list so CoreText hits its cached fallback path with identical metrics.
 */
export function fontFamilyClass(
  families: readonly (string | null | undefined)[],
  fallback: "sans-serif" | "monospace",
): string {
  const parts: string[] = [];
  for (const family of families) {
    if (!family) continue;
    for (const raw of family.split(",")) {
      const cleaned = raw
        .trim()
        .replace(/^["']|["']$/g, "")
        .replaceAll(" ", "_");
      if (cleaned) parts.push(cleaned);
    }
  }
  if (parts.length === 0) return "";
  const generics = fallback === "monospace" ? SYSTEM_MONO_FAMILIES : SYSTEM_SANS_FAMILIES;
  if (!parts.some((part) => generics.has(part))) parts.push(fallback);
  return `font-[family-name:${parts.join(",")}]`;
}

/** The component scales and emphasis steps were authored at this size and weight. */
export const UI_DESIGN_BASE = { size: 14, weight: 400 } as const;

/** NSH's named text sizes include leading. Arbitrary sizes without explicit leading use the font's own metrics. */
const UI_SCALES = {
  xs: [12, 16],
  sm: [14, 20],
  base: [16, 24],
  lg: [18, 28],
} as const;
export type UiSize = keyof typeof UI_SCALES | number;

export function uiWeight(base: number, weight: number): number {
  return Math.min(700, base + weight - UI_DESIGN_BASE.weight);
}

export interface UiTextMetrics {
  readonly size: number;
  readonly lineHeight: number | undefined;
  readonly weight: number;
}

export function uiTextMetrics(
  style: TextStyle,
  scale: UiSize,
  weight: number,
  leading: number,
): { readonly size: number; readonly lineHeight: number; readonly weight: number };
export function uiTextMetrics(style: TextStyle, scale: UiSize, weight?: number, leading?: number): UiTextMetrics;
export function uiTextMetrics(style: TextStyle, scale: UiSize, weight = 400, leading?: number): UiTextMetrics {
  const delta = style.size - UI_DESIGN_BASE.size;
  const [baseSize, defaultLeading] = typeof scale === "number" ? [scale, undefined] : UI_SCALES[scale];
  const size = Math.max(10, baseSize + delta);
  const baseLine = leading ?? defaultLeading;
  return {
    size,
    lineHeight: baseLine === undefined ? undefined : lineHeight(size, baseLine / baseSize),
    weight: uiWeight(style.weight, weight),
  };
}

/** Keep the original class at the design size, including its native line-height behavior. */
export function uiTextClass(style: TextStyle, scale: UiSize, weight = 400, leading?: number): string {
  const delta = style.size - UI_DESIGN_BASE.size;
  const { size, lineHeight: resolvedLeading, weight: boldness } = uiTextMetrics(style, scale, weight, leading);
  const text = delta === 0 && typeof scale === "string" ? `text-${scale}` : `text-[${size}px]`;
  const omitDefaultLeading = delta === 0 && typeof scale === "string" && leading === undefined;
  const spacing = resolvedLeading === undefined || omitDefaultLeading ? "" : ` leading-[${resolvedLeading}px]`;
  return `${text}${spacing}${boldness === 400 ? "" : ` font-[${boldness}]`}`;
}

/** UI-scaled Markdown list markers match the item's scaled size and leading, one weight step bolder, with tabular digits. */
export function uiListMarkerClass(style: TextStyle, scale: UiSize, leading?: number): string {
  return `${uiTextClass(style, scale, 500, leading)} tabular-nums`;
}

/**
 * Splits unordered vs ordered list marker fonts in `TextView`: unordered lists inherit `bulletFont` so `•`, `◦` and
 * `▪` stay matched and full-sized, while ordered lists and every block container that can hold prose inside a list
 * item explicitly reset back to `bodyFont`.
 */
export function markdownListFontClasses(bodyFont: string, bulletFont: string) {
  return {
    unorderedList: bulletFont,
    orderedList: bodyFont,
    heading: bodyFont,
    blockquote: bodyFont,
    table: bodyFont,
    details: bodyFont,
  };
}
