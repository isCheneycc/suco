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

export type InlineHost = "composer" | "message" | "reply";

export const INLINE_BLOCK_KINDS = ["body", "h1", "h2", "h3", "h4", "h5", "h6", "table", "th"] as const;
export type InlineBlockKind = (typeof INLINE_BLOCK_KINDS)[number];

export function isInlineBlockKind(value: string | undefined): value is InlineBlockKind {
  return value !== undefined && (INLINE_BLOCK_KINDS as readonly string[]).includes(value);
}

/** Single source of truth for body line-height multipliers across text hosts. */
export const HOST_LINE_RATIOS: Readonly<Record<InlineHost, number>> = {
  composer: 1.5,
  message: 1.6,
  reply: 1.7,
};

/** Discrete UI icon sizes matching `Icon.tsx`'s optical masters without importing UI components. */
export const INLINE_ICON_SIZES = [12, 14, 16, 20] as const;
export type InlineIconSize = (typeof INLINE_ICON_SIZES)[number];

/** Standalone middle-aligned inline icons (`WEB_ICON_NODE`) may scale below 12pt on tight small hosts (`10/13`–`11/15`). */
export const INLINE_STANDALONE_ICON_SIZES = [10, 11, 12, 14, 16, 20] as const;
export type InlineStandaloneIconSize = (typeof INLINE_STANDALONE_ICON_SIZES)[number];

/** Resolved host text metrics for a block that embeds inline attachments. */
export interface HostTextMetrics {
  readonly size: number;
  readonly weight: number;
  readonly lineHeight: number;
}

export interface InlineTextMetrics {
  readonly size: number;
  readonly weight: number;
  readonly lineHeight: number;
}

export interface InlineBorderedMetrics {
  readonly label: InlineTextMetrics;
  readonly detail: InlineTextMetrics;
  /** Vertical inner padding (pt) inside a 1pt-bordered pill; collapses to 0 on tight small hosts. */
  readonly padY: 0 | 1;
  readonly iconSize: number;
}

export interface InlineMetrics {
  readonly host: HostTextMetrics;
  /** Primary inline label (composer: `S`; message/reply: `max(10, S - 1)`). */
  readonly label: InlineTextMetrics;
  /** Emphasized variant of `label` (one weight step bolder, capped at 700). */
  readonly labelEmphasized: InlineTextMetrics;
  /** Secondary inline text (`effort`, inline suffix) sized below `label` with matching tight leading. */
  readonly detail: InlineTextMetrics;
  /** Compact inline chip (`SkillChip`: `S` in composer, `max(10, S - 2)` in message/reply). */
  readonly compact: InlineTextMetrics;
  /** Bordered inline pill (`LocalPortLink`, inline external-url chip) with chrome deducted from host line budget. */
  readonly bordered: InlineBorderedMetrics;
  /** Small 1pt-bordered keycap (`Tab` suggestion hint in composer). */
  readonly keycap: InlineTextMetrics;
  /** Discrete UI `<Icon>` size (`12 | 14 | 16 | 20`) matching `label`. */
  readonly iconSize: InlineIconSize;
  /** Discrete UI `<Icon>` size for compact chips / warnings / inline badges. */
  readonly compactIconSize: InlineIconSize;
  /** Discrete UI `<Icon>` size for standalone middle-aligned inline icons (`WEB_ICON_NODE`). */
  readonly standaloneIconSize: InlineStandaloneIconSize;
  /** Provider logo size inside a flex-row tag (`TagChip`), bounded by `label.lineHeight`. */
  readonly providerIconSize: number;
  /** Standalone `<ProviderIcon>` embedded directly inside `<Text>` (`ModelPiece`), baseline-aligned. */
  readonly standaloneProviderIconSize: number;
  /** Optical vertical offset (pt, negative lifts upward) for middle-aligned non-text icons. */
  readonly middleIconOffsetY: number;
  /** Inline loading skeleton height (pt), bounded within middle-alignment budget. */
  readonly skeletonHeight: number;
}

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

export function hostTextMetrics(style: TextStyle, host: InlineHost): HostTextMetrics {
  return {
    size: style.size,
    weight: style.weight,
    lineHeight: lineHeight(style.size, HOST_LINE_RATIOS[host]),
  };
}

/**
 * Single source of truth for `TextView` block metrics (`body`, `h1`–`h6`, `table`, `th`) shared by `replyParts()`
 * (replies and user bubbles) and inline attachment sizing inside those blocks.
 */
export function textBlockMetrics(
  host: "message" | "reply",
  baseStyle: TextStyle,
  block: InlineBlockKind = "body",
): HostTextMetrics {
  const s = baseStyle.size;
  const headingWeight = uiWeight(baseStyle.weight, 600);
  const scaled = (base: number) => Math.max(10, Math.round((s * base) / 15));
  switch (block) {
    case "h1": {
      const size = scaled(27);
      return { size, weight: headingWeight, lineHeight: lineHeight(size, 1.25) };
    }
    case "h2": {
      const size = scaled(20);
      return { size, weight: headingWeight, lineHeight: lineHeight(size, 1.35) };
    }
    case "h3": {
      const size = scaled(17);
      return { size, weight: headingWeight, lineHeight: lineHeight(size, 1.35) };
    }
    case "h4":
    case "h5":
    case "h6":
      return { size: s, weight: headingWeight, lineHeight: lineHeight(s, 1.35) };
    case "table": {
      const size = scaled(14);
      return { size, weight: baseStyle.weight, lineHeight: lineHeight(size, 1.55) };
    }
    case "th": {
      const size = scaled(13);
      return { size, weight: headingWeight, lineHeight: lineHeight(size, 1.55) };
    }
    case "body":
      return hostTextMetrics(baseStyle, host);
  }
}

/**
 * Proportional heading metrics for the formatting composer (`h1`–`h3`), scaling with `composer` font size so
 * headings never shrink below body text or clip body-sized inline tags at larger composer sizes.
 */
export function composerHeadingMetrics(style: TextStyle): Readonly<Record<1 | 2 | 3, HostTextMetrics>> {
  const s = style.size;
  const weight = uiWeight(style.weight, 600);
  const body = hostTextMetrics(style, "composer");
  const h1Size = Math.max(s + 2, Math.round((s * 20) / 14));
  const h2Size = Math.max(s + 1, Math.round((s * 18) / 14));
  const h3Size = Math.max(s + 1, Math.round((s * 16) / 14));
  return {
    1: { size: h1Size, weight, lineHeight: Math.max(body.lineHeight, lineHeight(h1Size, 1.4)) },
    2: { size: h2Size, weight, lineHeight: Math.max(body.lineHeight, lineHeight(h2Size, 1.4)) },
    3: { size: h3Size, weight, lineHeight: Math.max(body.lineHeight, lineHeight(h3Size, 1.45)) },
  };
}

export function inlineTextClass({ size, weight, lineHeight: leading }: InlineTextMetrics): string {
  return `text-[${size}px] leading-[${leading}px] font-[${weight}]`;
}

function pickInlineIconSize(target: number, maxHeight: number): InlineIconSize {
  let picked: InlineIconSize = INLINE_ICON_SIZES[0];
  for (const candidate of INLINE_ICON_SIZES) {
    if (candidate <= target + 0.5 && candidate <= maxHeight) picked = candidate;
  }
  return picked;
}

function pickStandaloneIconSize(target: number, maxHeight: number): InlineStandaloneIconSize {
  let picked: InlineStandaloneIconSize = INLINE_STANDALONE_ICON_SIZES[0];
  for (const candidate of INLINE_STANDALONE_ICON_SIZES) {
    if (candidate <= target + 0.5 && candidate <= maxHeight) picked = candidate;
  }
  return picked;
}

/**
 * Derives inline attachment typography, icon sizing and vertical chrome budgets from an arbitrary host block's
 * metrics (`HostTextMetrics`). Every `<Text>` inside an NSH inline attachment must declare explicit size and
 * compact line-height because `<Text>` does not propagate its own size/leading into embedded views while enclosing
 * `<View>` styles can leak in, and NSH expands a line whenever either side of the baseline exceeds the host strut.
 */
export function inlineMetricsForHost(host: HostTextMetrics, mode: "composer" | "prose" = "prose"): InlineMetrics {
  const s = host.size;
  const l = host.lineHeight;
  const tightCap = Math.max(10, l - (l - s <= 4 ? 1 : 2));
  const emphasizedWeight = uiWeight(host.weight, 500);

  const labelSize = mode === "composer" ? s : Math.max(10, s - 1);
  const rawLabelLeading = mode === "composer" ? Math.round((labelSize * 18) / 14) : Math.round(labelSize * 1.35);
  const labelLeading = Math.max(10, Math.min(tightCap, rawLabelLeading));
  const label: InlineTextMetrics = { size: labelSize, weight: host.weight, lineHeight: labelLeading };
  const labelEmphasized: InlineTextMetrics = { size: labelSize, weight: emphasizedWeight, lineHeight: labelLeading };

  const detailSize = Math.max(10, mode === "composer" ? s - 2 : s - 3);
  const detail: InlineTextMetrics = { size: detailSize, weight: host.weight, lineHeight: labelLeading };

  const compactSize = mode === "composer" ? s : Math.max(10, s - 2);
  const compactLeading = Math.max(10, Math.min(tightCap, Math.round((compactSize * 18) / 14)));
  const compact: InlineTextMetrics = { size: compactSize, weight: emphasizedWeight, lineHeight: compactLeading };

  // Collapse vertical padding on small or tight hosts (e.g. 10-11pt body, 1.25x-1.35x headings) so border chrome
  // never pushes the pill beyond either side of the host baseline strut.
  const padY: 0 | 1 = s <= 11 || l - s <= 5 ? 0 : 1;
  const borderChrome = 1 + padY;
  const borderedRoom = l - 2 * borderChrome;
  const borderedCap = Math.max(10, borderedRoom - (borderedRoom >= 13 ? 1 : 0));
  const borderedSize = Math.max(10, Math.min(s - 1, borderedCap - 1));
  const borderedLeading = Math.max(10, Math.min(borderedCap, Math.round(borderedSize * 1.2)));
  const bordered: InlineBorderedMetrics = {
    label: { size: borderedSize, weight: emphasizedWeight, lineHeight: borderedLeading },
    detail: { size: Math.max(10, borderedSize - 2), weight: host.weight, lineHeight: borderedLeading },
    padY,
    iconSize: Math.min(borderedLeading, Math.max(10, borderedSize - 1)),
  };

  const keycapRoom = l - 2;
  const keycapCap = Math.max(10, keycapRoom - (keycapRoom >= 14 ? 2 : 0));
  const keycapSize = Math.max(10, Math.min(s - 3, keycapCap - 1));
  const keycapLeading = Math.max(10, Math.min(keycapCap, Math.round(keycapSize * 1.2)));
  const keycap: InlineTextMetrics = { size: keycapSize, weight: emphasizedWeight, lineHeight: keycapLeading };

  // Under `verticalAlign: "middle"`, NSH centers the attachment around `baseline + x/2`, so the tighter side is
  // `down = h/2 - x/2 <= strut_down` → `h <= 2 * strut_down + x ≈ l - 0.25 * s - 1` (conservative across fonts).
  const middleMaxHeight = Math.max(10, Math.floor(l - 0.25 * s - 1));

  const iconSize = pickInlineIconSize(mode === "composer" ? s - 2 : labelSize, labelLeading);
  const compactIconSize = pickInlineIconSize(compactSize - 2, compactLeading);
  const standaloneIconSize = pickStandaloneIconSize(s, middleMaxHeight);
  const providerIconSize = Math.min(labelLeading, Math.max(12, s - 1));
  const standaloneProviderIconSize = Math.min(Math.max(10, Math.floor(0.5 * l + 0.35 * s)), Math.max(10, s - 2));
  const middleIconOffsetY = -Math.round((s / 16) * 1.5 * 2) / 2;
  const skeletonHeight = Math.max(10, Math.min(middleMaxHeight, Math.round(s * 1.25)));

  return {
    host,
    label,
    labelEmphasized,
    detail,
    compact,
    bordered,
    keycap,
    iconSize,
    compactIconSize,
    standaloneIconSize,
    providerIconSize,
    standaloneProviderIconSize,
    middleIconOffsetY,
    skeletonHeight,
  };
}

/**
 * Derives monospace inline chip metrics (e.g. path-like unavailable asset chips) capped to the host label size
 * while computing leading from the final `monoSize` so small code fonts inside large messages never overflow below
 * the host baseline. Uses host weight so path chips stay visually consistent with surrounding inline file links.
 */
export function inlineMonoMetrics(metrics: InlineMetrics, codeSize: number): InlineTextMetrics {
  const size = Math.max(10, Math.min(codeSize, metrics.label.size));
  const leading = Math.max(10, Math.min(metrics.label.lineHeight, Math.round(size * 1.35)));
  return { size, weight: metrics.host.weight, lineHeight: leading };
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

/** Discrete UI icon sizes matching `Icon.tsx`'s supported steps (even optical steps from 12pt to 20pt). */
export const UI_ICON_SIZES = [12, 14, 16, 18, 20] as const;
export type UiIconSize = (typeof UI_ICON_SIZES)[number];

/** Scales a text-paired UI icon across discrete even optical sizes following shifts from `UI_DESIGN_BASE`. */
export function uiIconSize(style: TextStyle, base: UiIconSize = 16): UiIconSize {
  const target = base + (style.size - UI_DESIGN_BASE.size);
  let picked: UiIconSize = UI_ICON_SIZES[0];
  for (const candidate of UI_ICON_SIZES) {
    if (candidate <= target) picked = candidate;
  }
  return picked;
}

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

/**
 * Single-line `sm`-scale UI labels paired with icons. Keeps unitless `1.4` leading so NSH preserves all five
 * single-line row heights (`17–23 pt`) without rounding `16 pt` up to `23 pt` before CoreText places the baseline
 * (which otherwise triggers an extra +1 pt strut shift on macOS).
 */
export function uiLabelTextClass(style: TextStyle, weight = 400): string {
  return `${uiTextClass(style, 14, weight)} leading-[1.4]`;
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
