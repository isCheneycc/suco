// Single-source pure CSS color parser, validator, normalizer, and converter
// shared by `StaticFlowchartView` and color validation helpers.
// Pure zero-import leaf module: no Node built-ins, no DOM, no Intl, no dynamic code evaluation.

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

interface RgbaColor {
  readonly r: number;
  readonly g: number;
  readonly b: number;
  readonly a: number;
}

const MAX_COLOR_VALUE_LEN = 96;

const HEX_COLOR_VALUE_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;
const NON_NEGATIVE_NUM_RE = /^(?:\d+(?:\.\d+)?|\.\d+)$/;
const NON_NEGATIVE_PCT_RE = /^(?:\d+(?:\.\d+)?|\.\d+)%$/;
const HUE_TOKEN_RE = /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:deg|turn|rad|grad)?$/i;
const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const UNICODE_CONTROL_CHAR_RE = /\p{Cc}/u;

function clampNum(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

/** Formats an `[0..255]` channel number as a 2-digit lowercase hex byte. */
function toHexByte(v: number): string {
  return clampNum(Math.round(v), 0, 255).toString(16).padStart(2, "0");
}

/** Converts HSL (`h` degrees, `s` 0..100, `l` 0..100) to `[r, g, b]` in `0..255`. */
function hslToRgb(h: number, s: number, l: number): [number, number, number] {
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

function parsePctChannel(token: string): number | null {
  if (!NON_NEGATIVE_PCT_RE.test(token)) return null;
  const n = Number(token.slice(0, -1));
  return Number.isFinite(n) && n >= 0 && n <= 100 ? n : null;
}

function parseRgbChannel(token: string): number | null {
  const pct = parsePctChannel(token);
  if (pct !== null) return (pct / 100) * 255;
  if (!NON_NEGATIVE_NUM_RE.test(token)) return null;
  const n = Number(token);
  return Number.isFinite(n) && n >= 0 && n <= 255 ? n : null;
}

function parseAlphaChannel(token: string): number | null {
  const pct = parsePctChannel(token);
  if (pct !== null) return pct / 100;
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

function parseValidatedColorFn(trimmed: string): { readonly normalized: string; readonly rgba: RgbaColor } | null {
  const fnMatch = /^(rgba?|hsla?)\(([^()]+)\)$/i.exec(trimmed);
  if (!fnMatch) return null;
  const fn = fnMatch[1]!.toLowerCase();
  const rawBody = fnMatch[2]!.trim();
  const parsed = parseColorFnArgs(rawBody);
  if (!parsed) return null;

  const a = parsed.alpha === undefined ? 1 : parseAlphaChannel(parsed.alpha);
  if (a === null) return null;

  if (fn === "rgb" || fn === "rgba") {
    const r = parseRgbChannel(parsed.parts[0]!);
    const g = parseRgbChannel(parsed.parts[1]!);
    const b = parseRgbChannel(parsed.parts[2]!);
    if (r === null || g === null || b === null) return null;
    return { normalized: `${fn}(${rawBody})`, rgba: { r, g, b, a } };
  }

  const h = parseHueStrict(parsed.parts[0]!);
  const s = parsePctChannel(parsed.parts[1]!);
  const l = parsePctChannel(parsed.parts[2]!);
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
