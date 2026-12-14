// The text sizes and weights the user picks (settings › appearance), per device like the appearance: the interface,
// replies (and the messages sent, the conversation's other text), the composer, and code (inline code, code blocks,
// a delegation's diff). Pure (no NSH imports) so node:test can cover it; `ui.ts` keeps and saves it.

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

/** `value` when it is one of `choices`, else `fallback`. */
const oneOf = (value: unknown, choices: readonly number[], fallback: number) =>
  typeof value === "number" && choices.includes(value) ? value : fallback;

/** What was saved, read: anything missing or no longer offered is the default. */
export function parseTypography(saved: unknown): Typography {
  const roles = (saved ?? {}) as Partial<Record<TextRole, Partial<Record<keyof TextStyle, unknown>>>>;
  const read = (role: TextRole): TextStyle => {
    const s = roles[role] ?? {};
    const fallback = DEFAULT_TYPOGRAPHY[role];
    return {
      size: oneOf(s.size, TEXT_SIZES[role], fallback.size),
      weight: oneOf(s.weight, TEXT_WEIGHTS, fallback.weight),
    };
  };
  return { ui: read("ui"), reply: read("reply"), composer: read("composer"), code: read("code") };
}

/** Whether `typography` is the default throughout. */
export function isDefaultTypography(typography: Typography): boolean {
  return (["ui", "reply", "composer", "code"] as const).every(
    (role) =>
      typography[role].size === DEFAULT_TYPOGRAPHY[role].size &&
      typography[role].weight === DEFAULT_TYPOGRAPHY[role].weight,
  );
}

/** A line's height for text of `size`, `ratio` times it on whole points. */
export const lineHeight = (size: number, ratio: number) => Math.round(size * ratio);

/** NSH's named text sizes include leading. Arbitrary sizes without explicit leading use the font's own metrics. */
const UI_SCALES = {
  xs: [12, 16],
  sm: [14, 20],
  base: [16, 24],
  lg: [18, 28],
} as const;
export type UiSize = keyof typeof UI_SCALES | number;

export function uiWeight(base: number, weight: number): number {
  return Math.min(700, base + weight - DEFAULT_TYPOGRAPHY.ui.weight);
}

/** Keep the original class at the design size, including its native line-height behavior. */
export function uiTextClass(style: TextStyle, scale: UiSize, weight = 400, leading?: number): string {
  const delta = style.size - DEFAULT_TYPOGRAPHY.ui.size;
  const [size, height] = typeof scale === "number" ? [scale, undefined] : UI_SCALES[scale];
  const adjusted = Math.max(10, size + delta);
  const text = delta === 0 && typeof scale === "string" ? `text-${scale}` : `text-[${adjusted}px]`;
  const line = leading ?? (delta === 0 ? undefined : height);
  const spacing = line === undefined ? "" : ` leading-[${lineHeight(adjusted, line / size)}px]`;
  const boldness = uiWeight(style.weight, weight);
  return `${text}${spacing}${boldness === 400 ? "" : ` font-[${boldness}]`}`;
}
