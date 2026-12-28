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
import {
  bodyTextClass,
  codeMetrics,
  fontFamilyClass,
  listMarkerClass,
  orderedListLayout,
  themedTextStyle,
  type TextRole,
  type UiSize,
  uiListMarkerClass,
  uiTextClass,
  uiTextMetrics as computeUiTextMetrics,
  uiWeight,
} from "../stores/typography.ts";
import { customTheme, fontSmoothingClass, typography } from "../stores/ui.ts";

/** The faces registered: one family, its weights and italics (the text picks the face by weight and style). */
export const READING_FACES = [figtree, figtreeItalic, figtreeMedium, figtreeSemiBold, figtreeBold, figtreeBoldItalic];

/** The code faces registered: upright and italic, every weight in each. */
export const CODE_FACES = [katagamiMono, katagamiMonoItalic];

const DEFAULT_READING_FONT = fontFamilyClass([figtree], "sans-serif");
const DEFAULT_CODE_FAMILY = `${katagamiMono}, monospace`;
const DEFAULT_CODE_FONT = fontFamilyClass([katagamiMono], "monospace");
const SYSTEM_SANS_FONT = "font-[family-name:sans-serif]";

const themeFonts = computed(() => extractThemeTypography(customTheme().theme));
const textStyle = (role: TextRole) => themedTextStyle(role, typography(), themeFonts());
const uiStyle = computed(() => textStyle("ui"));
export const replyStyle = computed(() => textStyle("reply"));
export const codeStyle = computed(() => codeMetrics(typography(), themeFonts()));

/** Apply at the window and each detached popup. Leave the family unset for the native system font. */
export const uiFont = computed(() => {
  const face = fontFamilyClass([themeFonts().uiFont], "sans-serif");
  return face ? `${face} ${fontSmoothingClass()}` : fontSmoothingClass();
});

/** Explicit UI font class (generic `sans-serif` when no `font-ui` override is set) for resetting inherited fonts. */
export function uiBodyFont(): string {
  const face = fontFamilyClass([themeFonts().uiFont], "sans-serif") || SYSTEM_SANS_FONT;
  return `${face} ${fontSmoothingClass()}`;
}

/** Bundled Katagami Mono for unordered list markers (`•`, `◦`, `▪`): all three glyphs are native and matched. */
export function bulletFont(): string {
  return `${DEFAULT_CODE_FONT} ${fontSmoothingClass()}`;
}

export function uiText(size: UiSize, weight = 400, leading?: number): string {
  return uiTextClass(uiStyle(), size, weight, leading);
}

export function uiTextMetrics(size: number, weight: number, leading: number) {
  return computeUiTextMetrics(uiStyle(), size, weight, leading);
}

/** List markers inside UI-scaled Markdown (`UpdateDialog`, reasoning blocks). */
export function uiListMarker(size: UiSize, leading?: number): string {
  return uiListMarkerClass(uiStyle(), size, leading);
}

/** For state variants and emphasis inside another line of UI text. */
export function uiEmphasis(weight = 500): string {
  return `font-[${uiWeight(uiStyle().weight, weight)}]`;
}

/** The reactive class for conversation & composer text (`theme.json` `font-sans` over bundled Figtree). */
export function readingFont(): string {
  const custom = themeFonts().sansFont;
  const face = custom ? fontFamilyClass([custom, figtree], "sans-serif") : DEFAULT_READING_FONT;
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
  const face = custom ? fontFamilyClass([custom, katagamiMono], "monospace") : DEFAULT_CODE_FONT;
  return `${face} ${fontSmoothingClass()}`;
}

const REPLY_LINE_RATIO = 1.7;
const MESSAGE_LINE_RATIO = 1.6;
const COMPOSER_LINE_RATIO = 1.5;

/** The replies' body text. Its lines are 1.7 times the size, as the TextView's own (15pt in 25.5pt lines). */
export function replyText(): string {
  return bodyTextClass(textStyle("reply"), REPLY_LINE_RATIO);
}

/** List markers inside replies and Markdown file previews, tracking reply size/leading one weight step bolder. */
export function replyListMarker(): string {
  return listMarkerClass(textStyle("reply"), REPLY_LINE_RATIO);
}

/** A sent message's text: the replies' size and weight, in tighter lines (a bubble's). */
export function messageText(): string {
  return bodyTextClass(textStyle("reply"), MESSAGE_LINE_RATIO);
}

/** List markers inside sent message bubbles, tracking message size/leading one weight step bolder. */
export function messageListMarker(): string {
  return listMarkerClass(textStyle("reply"), MESSAGE_LINE_RATIO);
}

/**
 * A reply's headings and tables, sized from its text as the TextView's own are from its 15pt: headings of 27, 20 and
 * 17pt (then the text's), tables of 14pt in 1.55 lines with 13pt headers.
 */
export function replyParts() {
  const { size } = textStyle("reply");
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
  return bodyTextClass(textStyle("composer"), COMPOSER_LINE_RATIO);
}

/** List markers inside the formatting composer, tracking composer size/leading one weight step bolder. */
export function composerListMarker(): string {
  return listMarkerClass(textStyle("composer"), COMPOSER_LINE_RATIO);
}

/** Indent and marker box width for formatted ordered lists in the composer so two-digit markers stay unclipped. */
export function composerOrderedListLayout(): { indent: number; markerWidth: number } {
  return orderedListLayout(textStyle("composer").size);
}

/** Code's size and weight: inline code and code blocks in the conversation and the composer. */
export function codeText(): string {
  return bodyTextClass(codeStyle());
}
