// Pure TS L2 controlled style resolution, shared CSS color conversion re-exports, and table/fileRef formatting
// for Intelligent UI blocks. Zero NSH imports so `node:test` covers every invariant directly.
import {
  cssColorToHex,
  hexWithAlpha,
  isUiColorToken,
  normalizeUiBackgroundValue,
  normalizeUiColorValue,
  resolveUiColorSpec,
  UI_STYLE_MAX_GRADIENT_STOPS,
  UI_STYLE_MAX_HEIGHT,
  UI_STYLE_MAX_MIN_HEIGHT,
  UI_STYLE_MAX_WIDTH,
  type UiColorSpec,
  type UiDocumentRenderSnapshot,
  type UiStyleOverride,
  type UiTableCell,
} from "@suco/shared";

export {
  cssColorToHex,
  hexWithAlpha,
  isUiColorToken,
  normalizeUiBackgroundValue,
  normalizeUiColorValue,
  resolveUiColorSpec,
};

const HEX_COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;
const GRADIENT_DIR_OR_ANGLE_RE =
  /^(?:0|[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:deg|turn|rad|grad)|to\s+(?:top|bottom|left|right|(?:top|bottom)\s+(?:left|right)|(?:left|right)\s+(?:top|bottom)))$/i;
const GRADIENT_STOP_PCT_SUFFIX_RE = /^(.*?)\s+((?:\d+(?:\.\d+)?|\.\d+)%)$/;
const UNSAFE_CSS_VALUE_RE = /[;"'{}<>]|\burl\s*\(/i;

export type UiTokenColorResolver = (tokenKey: string) => string | undefined;

export interface ResolvedUiViewStyle {
  backgroundColor?: string;
  backgroundImage?: string;
  borderColor?: string;
  borderWidth?: number;
  borderRadius?: number;
  padding?: number;
  opacity?: number;
  width?: number;
  height?: number;
  minHeight?: number;
  alignItems?: "flex-start" | "center" | "flex-end" | "stretch";
  justifyContent?: "flex-start" | "center" | "flex-end" | "space-between";
}

export interface ResolvedUiTextStyle {
  color?: string;
}

export interface ResolvedUiStyleProps {
  readonly view: ResolvedUiViewStyle;
  readonly text: ResolvedUiTextStyle;
  readonly hasViewStyle: boolean;
  readonly hasTextStyle: boolean;
}

const STYLE_RADIUS_PX: Record<NonNullable<UiStyleOverride["radius"]>, number> = {
  none: 0,
  sm: 4,
  md: 6,
  lg: 8,
  xl: 12,
  full: 9999,
};

const STYLE_PADDING_PX: Record<NonNullable<UiStyleOverride["padding"]>, number> = {
  none: 0,
  sm: 8,
  md: 12,
  lg: 16,
};

const STYLE_ALIGN_MAP: Record<NonNullable<UiStyleOverride["align"]>, NonNullable<ResolvedUiViewStyle["alignItems"]>> = {
  start: "flex-start",
  center: "center",
  end: "flex-end",
  stretch: "stretch",
};

const STYLE_JUSTIFY_MAP: Record<
  NonNullable<UiStyleOverride["justify"]>,
  NonNullable<ResolvedUiViewStyle["justifyContent"]>
> = {
  start: "flex-start",
  center: "center",
  end: "flex-end",
  between: "space-between",
};

function hasAsciiControl(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/** Sanitizes a theme token color value returned by the client theme resolver. */
export function sanitizeResolvedTokenColor(value: string | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (trimmed === "" || trimmed.length > 96 || hasAsciiControl(trimmed) || UNSAFE_CSS_VALUE_RE.test(trimmed)) {
    return undefined;
  }
  return trimmed;
}

function splitTopLevelGradientArgs(body: string): string[] | null {
  const out: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < body.length; i++) {
    const ch = body.charCodeAt(i);
    if (ch === 0x28 /* ( */) {
      depth += 1;
      if (depth > 1) return null;
    } else if (ch === 0x29 /* ) */) {
      depth -= 1;
      if (depth < 0) return null;
    } else if (ch === 0x2c /* , */ && depth === 0) {
      out.push(body.slice(start, i).trim());
      start = i + 1;
    }
  }
  if (depth !== 0) return null;
  out.push(body.slice(start).trim());
  return out;
}

/** True when a resolved color string is a CSS `linear-gradient(...)` expression. */
export function isLinearGradientColor(value: string | undefined): value is string {
  return typeof value === "string" && /^linear-gradient\(/i.test(value.trim());
}

/** True when `color` is a 3/4/6/8-digit CSS hex string. */
export function isHexColor(color: string | undefined): color is string {
  return typeof color === "string" && HEX_COLOR_RE.test(color.trim());
}

/**
 * Resolves a compiled `UiColorSpec` (static string, `{{...}}` template, or `{ expr, ast }`) into a concrete CSS color
 * or `linear-gradient(...)` string for the client, substituting whitelisted Suco theme token keys (including tokens
 * inside `linear-gradient(...)` stops) through `resolveToken`. Returns `undefined` for any invalid or unresolvable value.
 */
export function resolveUiColorForClient(
  spec: UiColorSpec | undefined,
  snapshot: Pick<UiDocumentRenderSnapshot, "templates" | "exprValues">,
  resolveToken: UiTokenColorResolver,
  allowGradient = false,
): string | undefined {
  const resolved = resolveUiColorSpec(spec, snapshot, { allowGradient });
  if (resolved === undefined) return undefined;

  if (isUiColorToken(resolved)) {
    return sanitizeResolvedTokenColor(resolveToken(resolved));
  }

  if (allowGradient && isLinearGradientColor(resolved)) {
    const match = /^linear-gradient\((.*)\)$/i.exec(resolved);
    if (!match) return undefined;
    const rawArgs = splitTopLevelGradientArgs(match[1]!.trim());
    if (!rawArgs || rawArgs.length < 2) return undefined;

    const hasDir = GRADIENT_DIR_OR_ANGLE_RE.test(rawArgs[0]!);
    const dirPart = hasDir ? rawArgs[0]! : null;
    const rawStops = hasDir ? rawArgs.slice(1) : rawArgs;
    if (rawStops.length < 2 || rawStops.length > UI_STYLE_MAX_GRADIENT_STOPS) return undefined;

    const resolvedStops: string[] = [];
    for (const stop of rawStops) {
      const pctMatch = GRADIENT_STOP_PCT_SUFFIX_RE.exec(stop);
      const colorPart = (pctMatch ? pctMatch[1]! : stop).trim();
      const pctPart = pctMatch ? pctMatch[2]! : null;

      let finalColor = colorPart;
      if (isUiColorToken(colorPart)) {
        const mapped = sanitizeResolvedTokenColor(resolveToken(colorPart));
        if (!mapped) return undefined;
        finalColor = mapped;
      }
      resolvedStops.push(pctPart ? `${finalColor} ${pctPart}` : finalColor);
    }

    const args = dirPart ? [dirPart, ...resolvedStops] : resolvedStops;
    return `linear-gradient(${args.join(", ")})`;
  }

  return resolved;
}

const EMPTY_STYLE_PROPS: ResolvedUiStyleProps = {
  view: {},
  text: {},
  hasViewStyle: false,
  hasTextStyle: false,
};

/**
 * Pure L2 style resolver mapping a compiled `UiStyleOverride` into strictly whitelisted NSH-compatible view/text
 * style props. Gradients map exclusively to `backgroundImage`; solid colors map to `backgroundColor`/`color`/`borderColor`;
 * any invalid, out-of-range, or unrecognized property is silently ignored and never passed through.
 */
export function resolveUiStyleProps(
  style: UiStyleOverride | undefined,
  snapshot: Pick<UiDocumentRenderSnapshot, "templates" | "exprValues">,
  resolveToken: UiTokenColorResolver,
): ResolvedUiStyleProps {
  if (!style || typeof style !== "object") return EMPTY_STYLE_PROPS;

  const view: ResolvedUiViewStyle = {};
  const text: ResolvedUiTextStyle = {};
  let hasViewStyle = false;
  let hasTextStyle = false;

  if (style.background !== undefined) {
    const bg = resolveUiColorForClient(style.background, snapshot, resolveToken, true);
    if (bg !== undefined) {
      if (isLinearGradientColor(bg)) {
        view.backgroundImage = bg;
      } else {
        view.backgroundColor = bg;
      }
      hasViewStyle = true;
    }
  }

  if (style.color !== undefined) {
    const fg = resolveUiColorForClient(style.color, snapshot, resolveToken, false);
    if (fg !== undefined) {
      text.color = fg;
      hasTextStyle = true;
    }
  }

  if (style.borderColor !== undefined) {
    const bc = resolveUiColorForClient(style.borderColor, snapshot, resolveToken, false);
    if (bc !== undefined) {
      view.borderColor = bc;
      hasViewStyle = true;
    }
  }

  if (style.borderWidth === 0 || style.borderWidth === 1 || style.borderWidth === 2) {
    view.borderWidth = style.borderWidth;
    hasViewStyle = true;
  }

  if (typeof style.radius === "string" && Object.hasOwn(STYLE_RADIUS_PX, style.radius)) {
    view.borderRadius = STYLE_RADIUS_PX[style.radius];
    hasViewStyle = true;
  }

  if (typeof style.padding === "string" && Object.hasOwn(STYLE_PADDING_PX, style.padding)) {
    view.padding = STYLE_PADDING_PX[style.padding];
    hasViewStyle = true;
  }

  if (typeof style.opacity === "number" && Number.isFinite(style.opacity) && style.opacity >= 0 && style.opacity <= 1) {
    view.opacity = style.opacity === 0 ? 0 : style.opacity;
    hasViewStyle = true;
  }

  if (
    typeof style.width === "number" &&
    Number.isFinite(style.width) &&
    style.width >= 1 &&
    style.width <= UI_STYLE_MAX_WIDTH
  ) {
    view.width = style.width;
    hasViewStyle = true;
  }

  if (
    typeof style.height === "number" &&
    Number.isFinite(style.height) &&
    style.height >= 1 &&
    style.height <= UI_STYLE_MAX_HEIGHT
  ) {
    view.height = style.height;
    hasViewStyle = true;
  }

  if (
    typeof style.minHeight === "number" &&
    Number.isFinite(style.minHeight) &&
    style.minHeight >= 1 &&
    style.minHeight <= UI_STYLE_MAX_MIN_HEIGHT
  ) {
    view.minHeight = style.minHeight;
    hasViewStyle = true;
  }

  if (typeof style.align === "string" && Object.hasOwn(STYLE_ALIGN_MAP, style.align)) {
    view.alignItems = STYLE_ALIGN_MAP[style.align];
    hasViewStyle = true;
  }

  if (typeof style.justify === "string" && Object.hasOwn(STYLE_JUSTIFY_MAP, style.justify)) {
    view.justifyContent = STYLE_JUSTIFY_MAP[style.justify];
    hasViewStyle = true;
  }

  return hasViewStyle || hasTextStyle ? { view, text, hasViewStyle, hasTextStyle } : EMPTY_STYLE_PROPS;
}

/** Formats a compiled table cell value for display. */
export function formatUiTableCell(cell: UiTableCell): string {
  if (cell === null) return "—";
  if (typeof cell === "boolean") return cell ? "true" : "false";
  if (typeof cell === "number") return Number.isFinite(cell) ? String(cell) : "—";
  return cell;
}

export interface FormattedFileRefDisplay {
  readonly title: string;
  readonly lineSuffix: string;
  readonly subPath?: string;
}

/** Formats display text and optional `:line` / `:line-endLine` location suffix for a `fileRef` chip. */
export function formatFileRefDisplay(
  path: string,
  formattedLabel?: string,
  line?: number,
  endLine?: number,
): FormattedFileRefDisplay {
  const cleanPath = path.trim();
  const hasLine = typeof line === "number" && Number.isInteger(line) && line >= 1;
  const hasEnd = hasLine && typeof endLine === "number" && Number.isInteger(endLine) && endLine > line;
  const lineSuffix = hasLine ? (hasEnd ? `:${line}-${endLine}` : `:${line}`) : "";

  const label = formattedLabel?.trim();
  if (label && label !== "") {
    const alreadyHasSuffix = lineSuffix !== "" && label.endsWith(lineSuffix);
    return {
      title: label,
      lineSuffix: alreadyHasSuffix ? "" : lineSuffix,
      ...(label !== cleanPath ? { subPath: cleanPath } : {}),
    };
  }
  return {
    title: cleanPath,
    lineSuffix,
  };
}
