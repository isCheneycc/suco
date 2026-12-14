// Figtree: bundled reading face for conversation text and the composer (the rest of the UI uses the system font).
// Importing each face registers it before the first frame; characters Figtree lacks (e.g. CJK) fall back to the
// system font.
//
// Katagami Mono: bundled monospaced face for code in conversations and the composer (code blocks, inline code,
// delegation diffs). Each file is a variable font whose named instances (Regular to Bold and italics) CoreText picks
// by weight; missing characters fall back to the system monospaced font.
//
// Custom `theme.json` may override `font-ui`, `font-sans`, `font-mono`, and `font-size-{ui,reply,composer,code}`; the
// helpers below read `customTheme()` reactively so text views update at once.
import { computed } from "nsh";
import figtreeBold from "../../assets/fonts/figtree/Figtree-Bold.ttf";
import figtreeBoldItalic from "../../assets/fonts/figtree/Figtree-BoldItalic.ttf";
import figtreeItalic from "../../assets/fonts/figtree/Figtree-Italic.ttf";
import figtreeMedium from "../../assets/fonts/figtree/Figtree-Medium.ttf";
import figtree from "../../assets/fonts/figtree/Figtree-Regular.ttf";
import figtreeSemiBold from "../../assets/fonts/figtree/Figtree-SemiBold.ttf";
import katagamiMonoItalic from "../../assets/fonts/katagami-mono/KatagamiMono-Italic-wght.ttf";
import katagamiMono from "../../assets/fonts/katagami-mono/KatagamiMono-wght.ttf";
import { extractThemeTypography } from "../stores/theme.ts";
import { lineHeight, type TextRole, type UiSize, uiTextClass, uiWeight } from "../stores/typography.ts";
import { customTheme, fontSmoothingClass, typography } from "../stores/ui.ts";

/** The faces registered: one family, its weights and italics (the text picks the face by weight and style). */
export const READING_FACES = [figtree, figtreeItalic, figtreeMedium, figtreeSemiBold, figtreeBold, figtreeBoldItalic];

/** The code faces registered: upright and italic, every weight in each. */
export const CODE_FACES = [katagamiMono, katagamiMonoItalic];

const cssFamilyToken = (family: string) =>
  family
    .split(",")
    .map((part) =>
      part
        .trim()
        .replace(/^["']|["']$/g, "")
        .replaceAll(" ", "_"),
    )
    .filter(Boolean)
    .join(",");

const DEFAULT_READING_FONT = `font-[family-name:${figtree.replaceAll(" ", "_")}]`;
const DEFAULT_CODE_FAMILY = `${katagamiMono}, monospace`;
const DEFAULT_CODE_FONT = `font-[family-name:${katagamiMono.replaceAll(" ", "_")},monospace]`;

const themeFonts = computed(() => extractThemeTypography(customTheme().theme));
const effectiveSize = (role: TextRole): number => themeFonts()[`${role}Size`] ?? typography()[role].size;
const uiStyle = computed(() => ({ size: effectiveSize("ui"), weight: typography().ui.weight }));

/** Apply at the window and each detached popup. Leave the family unset for the native system font. */
export const uiFont = computed(() => {
  const token = cssFamilyToken(themeFonts().uiFont ?? "");
  return token ? `font-[family-name:${token}] ${fontSmoothingClass()}` : fontSmoothingClass();
});

export function uiText(size: UiSize, weight = 400, leading?: number): string {
  return uiTextClass(uiStyle(), size, weight, leading);
}

/** For state variants and emphasis inside another line of UI text. */
export function uiEmphasis(weight = 500): string {
  return `font-[${uiWeight(uiStyle().weight, weight)}]`;
}

/** The reactive class for conversation & composer text (`theme.json` `font-sans` over bundled Figtree). */
export function readingFont(): string {
  const custom = themeFonts().sansFont;
  const token = custom ? cssFamilyToken(custom) : "";
  const face = token ? `font-[family-name:${token},${figtree.replaceAll(" ", "_")}]` : DEFAULT_READING_FONT;
  return `${face} ${fontSmoothingClass()}`;
}

/** The reactive `fontFamily` list for code (`theme.json` `font-mono` over bundled Katagami Mono). */
export function codeFamily(): string {
  const custom = themeFonts().monoFont;
  return custom ? `${custom}, ${DEFAULT_CODE_FAMILY}` : DEFAULT_CODE_FAMILY;
}

/** The reactive class for code (`theme.json` `font-mono` over bundled Katagami Mono). */
export function codeFont(): string {
  const custom = themeFonts().monoFont;
  const token = custom ? cssFamilyToken(custom) : "";
  const face = token ? `font-[family-name:${token},${katagamiMono.replaceAll(" ", "_")},monospace]` : DEFAULT_CODE_FONT;
  return `${face} ${fontSmoothingClass()}`;
}

/** The replies' body text. Its lines are 1.7 times the size, as the TextView's own (15pt in 25.5pt lines). */
export function replyText(): string {
  const size = effectiveSize("reply");
  const { weight } = typography().reply;
  return `text-[${size}px] leading-[${lineHeight(size, 1.7)}px] font-[${weight}]`;
}

/** A sent message's text: the replies' size and weight, in tighter lines (a bubble's). */
export function messageText(): string {
  const size = effectiveSize("reply");
  const { weight } = typography().reply;
  return `text-[${size}px] leading-[${lineHeight(size, 1.6)}px] font-[${weight}]`;
}

/**
 * A reply's headings and tables, sized from its text as the TextView's own are from its 15pt: headings of 27, 20 and
 * 17pt (then the text's), tables of 14pt in 1.55 lines with 13pt headers.
 */
export function replyParts() {
  const size = effectiveSize("reply");
  const pt = (base: number) => `text-[${Math.round((size * base) / 15)}px]`;
  return {
    heading1: `${pt(27)} leading-[1.25]`,
    heading2: `${pt(20)} leading-[1.35]`,
    heading3: `${pt(17)} leading-[1.35]`,
    heading4: `${pt(15)} leading-[1.35]`,
    heading5: `${pt(15)} leading-[1.35]`,
    heading6: `${pt(15)} leading-[1.35]`,
    table: `${pt(14)} leading-[1.55]`,
    tableHeaderCell: pt(13),
  };
}

/** The composer's text. */
export function composerText(): string {
  const size = effectiveSize("composer");
  const { weight } = typography().composer;
  return `text-[${size}px] leading-[${lineHeight(size, 1.5)}px] font-[${weight}]`;
}

/** Code's size and weight: inline code and code blocks in the conversation and the composer. */
export function codeText(): string {
  const size = effectiveSize("code");
  const { weight } = typography().code;
  return `text-[${size}px] font-[${weight}]`;
}
