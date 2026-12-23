// Single-source pure CSS color & controlled gradient parser, validator, normalizer, and converter
// shared by `uiExpression.ts`, `ui/primitives.ts`, and client styling/chart helpers.
// Pure zero-import leaf module: no Node built-ins, no DOM, no Intl, no dynamic code evaluation.

export const UI_STYLE_MAX_GRADIENT_STOPS = 5;

/** Curated Suco design theme token keys allowed in L2 style overrides and chart/node colors. */
export const UI_COLOR_TOKEN_KEYS: ReadonlySet<string> = new Set([
  "background",
  "foreground",
  "card",
  "card-foreground",
  "popover",
  "popover-foreground",
  "action",
  "action-hover",
  "action-foreground",
  "primary",
  "primary-foreground",
  "secondary",
  "secondary-foreground",
  "muted",
  "muted-foreground",
  "accent",
  "accent-foreground",
  "destructive",
  "destructive-hover",
  "destructive-foreground",
  "caution",
  "control-track",
  "control-active",
  "scrim",
  "skill-chip",
  "skill-chip-selected",
  "border",
  "input",
  "ring",
  "chart-1",
  "chart-2",
  "chart-3",
  "chart-4",
  "chart-5",
  "chart-6",
  "sidebar",
  "sidebar-foreground",
  "sidebar-primary",
  "sidebar-primary-foreground",
  "sidebar-accent",
  "sidebar-accent-foreground",
  "sidebar-border",
  "sidebar-ring",
  "faint",
  "success",
  "warning",
  "link",
  "link-hover",
  "file",
  "file-hover",
]);

export interface RgbaColor {
  readonly r: number;
  readonly g: number;
  readonly b: number;
  readonly a: number;
}

const MAX_COLOR_VALUE_LEN = 96;
const MAX_BACKGROUND_VALUE_LEN = 320;

const HEX_COLOR_VALUE_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;
const NON_NEGATIVE_NUM_RE = /^(?:\d+(?:\.\d+)?|\.\d+)$/;
const NON_NEGATIVE_PCT_RE = /^(?:\d+(?:\.\d+)?|\.\d+)%$/;
const HUE_TOKEN_RE = /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:deg|turn|rad|grad)?$/i;
const GRADIENT_ANGLE_RE = /^(?:0|[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:deg|turn|rad|grad))$/i;
const GRADIENT_DIR_RE =
  /^to\s+(?:top|bottom|left|right|(?:top|bottom)\s+(?:left|right)|(?:left|right)\s+(?:top|bottom))$/i;
const GRADIENT_STOP_PCT_RE = /^(.*?)\s+((?:\d+(?:\.\d+)?|\.\d+)%)$/;
const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const UNICODE_CONTROL_CHAR_RE = /\p{Cc}/u;

function clampNum(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

function roundCss(v: number, digits: number): string {
  const factor = 10 ** digits;
  const rounded = Math.round(v * factor) / factor;
  return String(rounded === 0 ? 0 : rounded);
}

/** True when `value` is a whitelisted Suco design theme color token key (e.g. `"primary"`, `"chart-1"`). */
export function isUiColorToken(value: string): boolean {
  return UI_COLOR_TOKEN_KEYS.has(value);
}

/** Formats an `[0..255]` channel number as a 2-digit lowercase hex byte. */
export function toHexByte(v: number): string {
  return clampNum(Math.round(v), 0, 255).toString(16).padStart(2, "0");
}

/** Converts HSL (`h` degrees, `s` 0..100, `l` 0..100) to `[r, g, b]` in `0..255`. */
export function hslToRgb(h: number, s: number, l: number): [number, number, number] {
  const hh = ((h % 360) + 360) % 360;
  const ss = clampNum(s, 0, 100) / 100;
  const ll = clampNum(l, 0, 100) / 100;
  const c = (1 - Math.abs(2 * ll - 1)) * ss;
  const x = c * (1 - Math.abs(((hh / 60) % 2) - 1));
  const m = ll - c / 2;
  let r1 = 0;
  let g1 = 0;
  let b1 = 0;
  if (hh < 60) [r1, g1, b1] = [c, x, 0];
  else if (hh < 120) [r1, g1, b1] = [x, c, 0];
  else if (hh < 180) [r1, g1, b1] = [0, c, x];
  else if (hh < 240) [r1, g1, b1] = [0, x, c];
  else if (hh < 300) [r1, g1, b1] = [x, 0, c];
  else [r1, g1, b1] = [c, 0, x];
  return [(r1 + m) * 255, (g1 + m) * 255, (b1 + m) * 255];
}

/** Formats clamped RGB(A) channels as `#rrggbb` (when opaque/no alpha) or `rgba(r, g, b, a)`. */
export function formatRgbCss(r: number, g: number, b: number, a?: number): string {
  const rr = clampNum(Math.round(r), 0, 255);
  const gg = clampNum(Math.round(g), 0, 255);
  const bb = clampNum(Math.round(b), 0, 255);
  if (a === undefined) {
    return `#${toHexByte(rr)}${toHexByte(gg)}${toHexByte(bb)}`;
  }
  const aa = roundCss(clampNum(a, 0, 1), 3);
  return `rgba(${rr}, ${gg}, ${bb}, ${aa})`;
}

/** Formats clamped HSL(A) channels as `hsl(h, s%, l%)` or `hsla(h, s%, l%, a)`. */
export function formatHslCss(h: number, s: number, l: number, a?: number): string {
  const hue = roundCss(((h % 360) + 360) % 360, 2);
  const sat = roundCss(clampNum(s, 0, 100), 2);
  const light = roundCss(clampNum(l, 0, 100), 2);
  if (a === undefined) {
    return `hsl(${hue}, ${sat}%, ${light}%)`;
  }
  const aa = roundCss(clampNum(a, 0, 1), 3);
  return `hsla(${hue}, ${sat}%, ${light}%, ${aa})`;
}

function parsePctChannel(token: string, clamp: boolean): number | null {
  if (clamp) {
    if (!token.endsWith("%")) return null;
    const n = Number(token.slice(0, -1));
    return Number.isFinite(n) ? clampNum(n, 0, 100) : null;
  }
  if (!NON_NEGATIVE_PCT_RE.test(token)) return null;
  const n = Number(token.slice(0, -1));
  return Number.isFinite(n) && n >= 0 && n <= 100 ? n : null;
}

function parseRgbChannel(token: string, clamp: boolean): number | null {
  const pct = parsePctChannel(token, clamp);
  if (pct !== null) return (pct / 100) * 255;
  if (clamp) {
    const n = Number(token);
    return Number.isFinite(n) ? clampNum(n, 0, 255) : null;
  }
  if (!NON_NEGATIVE_NUM_RE.test(token)) return null;
  const n = Number(token);
  return Number.isFinite(n) && n >= 0 && n <= 255 ? n : null;
}

function parseAlphaChannel(token: string, clamp: boolean): number | null {
  const pct = parsePctChannel(token, clamp);
  if (pct !== null) return pct / 100;
  if (clamp) {
    const n = Number(token);
    return Number.isFinite(n) ? clampNum(n, 0, 1) : null;
  }
  if (!NON_NEGATIVE_NUM_RE.test(token)) return null;
  const n = Number(token);
  return Number.isFinite(n) && n >= 0 && n <= 1 ? n : null;
}

function parseHueStrict(token: string): number | null {
  if (!HUE_TOKEN_RE.test(token)) return null;
  const lower = token.toLowerCase();
  let unitScale = 1;
  let numStr = lower;
  if (lower.endsWith("turn")) {
    unitScale = 360;
    numStr = lower.slice(0, -4);
  } else if (lower.endsWith("grad")) {
    unitScale = 0.9;
    numStr = lower.slice(0, -4);
  } else if (lower.endsWith("rad")) {
    unitScale = 180 / Math.PI;
    numStr = lower.slice(0, -3);
  } else if (lower.endsWith("deg")) {
    numStr = lower.slice(0, -3);
  }
  const rawNum = Number(numStr);
  if (!Number.isFinite(rawNum) || Math.abs(rawNum) > 3600) return null;
  return (((rawNum * unitScale) % 360) + 360) % 360;
}

function parseColorFnArgs(body: string): { readonly parts: readonly string[]; readonly alpha?: string } | null {
  if (body === "") return null;
  if (body.includes(",")) {
    if (body.includes("/")) return null;
    const rawParts = body.split(",").map((p) => p.trim());
    if (rawParts.some((p) => p === "")) return null;
    if (rawParts.length === 3) return { parts: rawParts };
    if (rawParts.length === 4) return { parts: rawParts.slice(0, 3), alpha: rawParts[3]! };
    return null;
  }
  const slashParts = body.split("/");
  if (slashParts.length > 2) return null;
  const parts = slashParts[0]!.trim().split(/\s+/).filter(Boolean);
  if (parts.length !== 3) return null;
  if (slashParts.length === 2) {
    const alpha = slashParts[1]!.trim();
    if (alpha === "") return null;
    return { parts, alpha };
  }
  return { parts };
}

function parseValidatedColorFn(
  trimmed: string,
  clampChannels = false,
): { readonly normalized: string; readonly rgba: RgbaColor } | null {
  const fnMatch = /^(rgba?|hsla?)\(([^()]+)\)$/i.exec(trimmed);
  if (!fnMatch) return null;
  const fn = fnMatch[1]!.toLowerCase();
  const rawBody = fnMatch[2]!.trim();
  const parsed = parseColorFnArgs(rawBody);
  if (!parsed) return null;

  const a = parsed.alpha === undefined ? 1 : parseAlphaChannel(parsed.alpha, clampChannels);
  if (a === null) return null;

  if (fn === "rgb" || fn === "rgba") {
    const r = parseRgbChannel(parsed.parts[0]!, clampChannels);
    const g = parseRgbChannel(parsed.parts[1]!, clampChannels);
    const b = parseRgbChannel(parsed.parts[2]!, clampChannels);
    if (r === null || g === null || b === null) return null;
    return { normalized: `${fn}(${rawBody})`, rgba: { r, g, b, a } };
  }

  const h = parseHueStrict(parsed.parts[0]!);
  const s = parsePctChannel(parsed.parts[1]!, clampChannels);
  const l = parsePctChannel(parsed.parts[2]!, clampChannels);
  if (h === null || s === null || l === null) return null;
  const [r, g, b] = hslToRgb(h, s, l);
  const normalizedBody = rawBody.replace(/(deg|turn|rad|grad)\b/gi, (u) => u.toLowerCase());
  return { normalized: `${fn}(${normalizedBody})`, rgba: { r, g, b, a } };
}

/**
 * Normalizes a valid single CSS color value (lowercasing `rgb`/`rgba`/`hsl`/`hsla` function names and
 * hue angle units) or returns `null` if invalid.
 */
export function normalizeUiColorValue(raw: string): string | null {
  if (typeof raw !== "string" || LONE_SURROGATE_RE.test(raw) || UNICODE_CONTROL_CHAR_RE.test(raw)) return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_COLOR_VALUE_LEN) return null;
  if (trimmed === "transparent" || UI_COLOR_TOKEN_KEYS.has(trimmed)) return trimmed;
  if (HEX_COLOR_VALUE_RE.test(trimmed)) return trimmed;
  return parseValidatedColorFn(trimmed)?.normalized ?? null;
}

/**
 * Strictly validates a single CSS color value (no gradients, no `url()`, no `var()`, no semicolons/quotes/arbitrary CSS):
 * accepts whitelisted Suco theme token keys, `"transparent"`, `#rgb`/`#rgba`/`#rrggbb`/`#rrggbbaa`,
 * and canonical `rgb(...)`/`rgba(...)`/`hsl(...)`/`hsla(...)`.
 */
export function isValidUiColorValue(raw: string): boolean {
  return normalizeUiColorValue(raw) !== null;
}

function splitTopLevelCommas(body: string): string[] | null {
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

function isValidGradientDirectionOrAngle(arg: string): boolean {
  if (GRADIENT_DIR_RE.test(arg)) return true;
  if (!GRADIENT_ANGLE_RE.test(arg)) return false;
  const numPart = arg.replace(/(?:deg|turn|rad|grad)$/i, "");
  const n = Number(numPart);
  return Number.isFinite(n) && Math.abs(n) <= 3600;
}

function normalizeGradientStop(stop: string): string | null {
  if (stop === "") return null;
  const pctMatch = GRADIENT_STOP_PCT_RE.exec(stop);
  if (pctMatch) {
    const colorPart = pctMatch[1]!.trim();
    const pctPart = pctMatch[2]!;
    if (parsePctChannel(pctPart, false) === null) return null;
    const normColor = normalizeUiColorValue(colorPart);
    return normColor !== null ? `${normColor} ${pctPart}` : null;
  }
  return normalizeUiColorValue(stop);
}

/**
 * Validates and normalizes an L2 background value (single color or controlled `linear-gradient(...)`),
 * lowercasing `linear-gradient`, direction keywords (`TO RIGHT` -> `to right`), and angle units (`45DEG` -> `45deg`)
 * to match NSH `css.rs`. Returns `null` if invalid.
 */
export function normalizeUiBackgroundValue(raw: string): string | null {
  if (typeof raw !== "string" || LONE_SURROGATE_RE.test(raw) || UNICODE_CONTROL_CHAR_RE.test(raw)) return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_BACKGROUND_VALUE_LEN) return null;
  const directColor = normalizeUiColorValue(trimmed);
  if (directColor !== null) return directColor;

  const gradMatch = /^linear-gradient\((.*)\)$/i.exec(trimmed);
  if (!gradMatch) return null;
  const args = splitTopLevelCommas(gradMatch[1]!.trim());
  if (!args || args.some((a) => a === "")) return null;

  const hasDirOrAngle = isValidGradientDirectionOrAngle(args[0]!);
  const rawStops = hasDirOrAngle ? args.slice(1) : args;
  if (rawStops.length < 2 || rawStops.length > UI_STYLE_MAX_GRADIENT_STOPS) return null;

  const normalizedArgs: string[] = [];
  if (hasDirOrAngle) {
    normalizedArgs.push(args[0]!.replace(/\s+/g, " ").toLowerCase());
  }
  for (const stop of rawStops) {
    const normStop = normalizeGradientStop(stop);
    if (normStop === null) return null;
    normalizedArgs.push(normStop);
  }
  const normalized = `linear-gradient(${normalizedArgs.join(", ")})`;
  return normalized.length <= MAX_BACKGROUND_VALUE_LEN ? normalized : null;
}

/**
 * Strictly validates an L2 background value: accepts any valid `isValidUiColorValue` OR a controlled
 * `linear-gradient([angle|dir,] stop1, stop2[, ...up to 5 stops])`. Rejects `url()`, quotes, semicolons, etc.
 */
export function isValidUiBackgroundValue(raw: string): boolean {
  return normalizeUiBackgroundValue(raw) !== null;
}

export interface ParseCssColorOptions {
  /** When true (expression `mixColor`), clamps finite out-of-range RGB/HSL/alpha channels instead of rejecting. */
  readonly clampChannels?: boolean;
}

/**
 * Parses a validated concrete CSS color (`transparent`, `#hex`, `rgb()`, `rgba()`, `hsl()`, `hsla()`)
 * into `{ r, g, b, a }` (`r/g/b` in `0..255`, `a` in `0..1`). Returns `null` for tokens, gradients, or invalid strings.
 */
export function parseCssColorToRgba(raw: string, options?: ParseCssColorOptions): RgbaColor | null {
  if (typeof raw !== "string" || LONE_SURROGATE_RE.test(raw) || UNICODE_CONTROL_CHAR_RE.test(raw)) return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_COLOR_VALUE_LEN) return null;
  if (trimmed === "transparent") return { r: 0, g: 0, b: 0, a: 0 };
  if (UI_COLOR_TOKEN_KEYS.has(trimmed)) return null;

  if (HEX_COLOR_VALUE_RE.test(trimmed)) {
    const hex = trimmed.slice(1);
    if (hex.length === 3 || hex.length === 4) {
      const r = Number.parseInt(hex[0]! + hex[0]!, 16);
      const g = Number.parseInt(hex[1]! + hex[1]!, 16);
      const b = Number.parseInt(hex[2]! + hex[2]!, 16);
      const a = hex.length === 4 ? Number.parseInt(hex[3]! + hex[3]!, 16) / 255 : 1;
      return { r, g, b, a };
    }
    const r = Number.parseInt(hex.slice(0, 2), 16);
    const g = Number.parseInt(hex.slice(2, 4), 16);
    const b = Number.parseInt(hex.slice(4, 6), 16);
    const a = hex.length === 8 ? Number.parseInt(hex.slice(6, 8), 16) / 255 : 1;
    return { r, g, b, a };
  }

  return parseValidatedColorFn(trimmed, options?.clampChannels === true)?.rgba ?? null;
}

/**
 * Converts any validated concrete CSS color (`#hex`, `transparent`, `rgb()`, `rgba()`, `hsl()`, `hsla()`)
 * into canonical lowercase `#rrggbb` (when opaque / no alpha) or `#rrggbbaa` (preserving original alpha, S5).
 * Returns `null` for design token keys, gradients, or invalid strings.
 */
export function cssColorToHex(raw: string): string | null {
  if (typeof raw !== "string" || LONE_SURROGATE_RE.test(raw) || UNICODE_CONTROL_CHAR_RE.test(raw)) return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_COLOR_VALUE_LEN) return null;
  if (trimmed === "transparent") return "#00000000";
  if (UI_COLOR_TOKEN_KEYS.has(trimmed)) return null;

  if (HEX_COLOR_VALUE_RE.test(trimmed)) {
    const digits = trimmed.slice(1).toLowerCase();
    if (digits.length === 3) {
      return `#${digits[0]}${digits[0]}${digits[1]}${digits[1]}${digits[2]}${digits[2]}`;
    }
    if (digits.length === 4) {
      return `#${digits[0]}${digits[0]}${digits[1]}${digits[1]}${digits[2]}${digits[2]}${digits[3]}${digits[3]}`;
    }
    return `#${digits}`;
  }

  const rgba = parseValidatedColorFn(trimmed)?.rgba;
  if (!rgba) return null;
  const rgbHex = `#${toHexByte(rgba.r)}${toHexByte(rgba.g)}${toHexByte(rgba.b)}`;
  const aa = Math.round(clampNum(rgba.a, 0, 1) * 255);
  return aa < 255 ? `${rgbHex}${aa.toString(16).padStart(2, "0")}` : rgbHex;
}

/**
 * Converts a CSS color (`#hex`, `rgb()`, `rgba()`, `hsl()`, `hsla()`, `transparent`) into an 8-digit `#rrggbbaa`
 * color whose alpha is the product of the color's existing alpha and `alpha` (`0..1`) (S5: multiplicative semantics).
 */
export function hexWithAlpha(color: string, alpha: number): string {
  const factor = clampNum(Number.isFinite(alpha) ? alpha : 1, 0, 1);
  const trimmed = color.trim();
  const hex = cssColorToHex(trimmed);
  if (hex === null) return trimmed;
  const raw = hex.slice(1);
  const rgb = raw.slice(0, 6);
  const baseAlpha = raw.length === 8 ? Number.parseInt(raw.slice(6, 8), 16) / 255 : 1;
  const aa = Math.round(baseAlpha * factor * 255)
    .toString(16)
    .padStart(2, "0");
  return `#${rgb}${aa}`;
}
