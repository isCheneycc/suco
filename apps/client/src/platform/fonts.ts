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
  composerHeadingMetrics,
  fontFamilyClass,
  HOST_LINE_RATIOS,
  hostTextMetrics,
  type InlineBlockKind,
  type InlineHost,
  type InlineMetrics,
  inlineMetricsForHost,
  inlineMonoMetrics,
  inlineTextClass,
  listMarkerClass,
  orderedListLayout,
  textBlockMetrics,
  themedTextStyle,
  type TextRole,
  type UiIconSize,
  type UiSize,
  uiIconSize as computeUiIconSize,
  uiLabelTextClass,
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
export const composerStyle = computed(() => textStyle("composer"));
export const codeStyle = computed(() => codeMetrics(typography(), themeFonts()));

export const composerInline = computed(() =>
  inlineMetricsForHost(hostTextMetrics(composerStyle(), "composer"), "composer"),
);
export const messageInline = computed(() => inlineMetricsForHost(hostTextMetrics(replyStyle(), "message"), "prose"));
export const replyInline = computed(() => inlineMetricsForHost(hostTextMetrics(replyStyle(), "reply"), "prose"));

export function inlineMetrics(host: InlineHost, block: InlineBlockKind = "body"): InlineMetrics {
  if (host === "composer") return composerInline();
  if (block === "body") return host === "message" ? messageInline() : replyInline();
  return inlineMetricsForHost(textBlockMetrics(host, replyStyle(), block), "prose");
}

export function inlineMonoText(host: InlineHost, block: InlineBlockKind = "body") {
  return inlineMonoMetrics(inlineMetrics(host, block), codeStyle().size);
}

export { inlineTextClass };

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

/** Single-line `sm`-scale UI label paired with icons, using unitless `1.4` leading for optical vertical centering. */
export function uiLabelText(weight = 400): string {
  return uiLabelTextClass(uiStyle(), weight);
}

/** Discrete icon size for UI icons paired with `uiText`, tracking UI font size shifts. */
export function uiIconSize(base: UiIconSize = 16): UiIconSize {
  return computeUiIconSize(uiStyle(), base);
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

/** The replies' body text. Its lines are 1.7 times the size, as the TextView's own (15pt in 25.5pt lines). */
export function replyText(): string {
  return bodyTextClass(replyStyle(), HOST_LINE_RATIOS.reply);
}

/** List markers inside replies and Markdown file previews, tracking reply size/leading one weight step bolder. */
export function replyListMarker(): string {
  return listMarkerClass(replyStyle(), HOST_LINE_RATIOS.reply);
}

/** A sent message's text: the replies' size and weight, in tighter lines (a bubble's). */
export function messageText(): string {
  return bodyTextClass(replyStyle(), HOST_LINE_RATIOS.message);
}

/** List markers inside sent message bubbles, tracking message size/leading one weight step bolder. */
export function messageListMarker(): string {
  return listMarkerClass(replyStyle(), HOST_LINE_RATIOS.message);
}

/**
 * A reply or user message's headings and tables, derived from `textBlockMetrics` so block classes and inline
 * attachments inside headings/tables share one source of truth.
 */
export function replyParts() {
  const style = replyStyle();
  const blockClass = (block: Exclude<InlineBlockKind, "body">) =>
    inlineTextClass(textBlockMetrics("reply", style, block));
  return {
    heading1: blockClass("h1"),
    heading2: blockClass("h2"),
    heading3: blockClass("h3"),
    heading4: blockClass("h4"),
    heading5: blockClass("h5"),
    heading6: blockClass("h6"),
    table: blockClass("table"),
    tableHeaderCell: blockClass("th"),
  };
}

/** Heading node classes for the formatting composer (`h1`–`h3`), scaling with `composer` font size. */
export function composerHeadingClasses() {
  const h = composerHeadingMetrics(composerStyle());
  return {
    "heading[level=1]": inlineTextClass(h[1]),
    "heading[level=2]": inlineTextClass(h[2]),
    "heading[level=3]": inlineTextClass(h[3]),
  };
}

/** The composer's text. */
export function composerText(): string {
  return bodyTextClass(composerStyle(), HOST_LINE_RATIOS.composer);
}

/** List markers inside the formatting composer, tracking composer size/leading one weight step bolder. */
export function composerListMarker(): string {
  return listMarkerClass(composerStyle(), HOST_LINE_RATIOS.composer);
}

/** Indent and marker box width for formatted ordered lists in the composer so two-digit markers stay unclipped. */
export function composerOrderedListLayout(): { indent: number; markerWidth: number } {
  return orderedListLayout(composerStyle().size);
}

/** Code's size and weight: inline code and code blocks in the conversation and the composer. */
export function codeText(): string {
  return bodyTextClass(codeStyle());
}
