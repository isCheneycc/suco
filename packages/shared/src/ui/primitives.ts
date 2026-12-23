// Foundational guards, UTF-8/JSON byte accounting, color/gradient normalization, percent & slider math,
// and chart data filtering / DAG / hierarchy / plotability checks for Suco Intelligent UI blocks.
// Pure TS: no Node built-ins, no DOM, no dynamic code evaluation.

import {
  MAX_FALLBACK_LENGTH,
  MAX_OBJECT_MEASURE_DEPTH,
  MAX_SHORT_TEXT_LENGTH,
  MAX_STATE_STRING_LENGTH,
  UI_BLOCK_CHART_MAX_ABS,
  UI_BLOCK_CHART_MIN_NONZERO_ABS,
  UI_BLOCK_MAX_CHART_POINTS,
  UI_BLOCK_MAX_RADAR_AXES,
  UI_BLOCK_MAX_RADAR_SERIES,
  UI_BLOCK_MAX_SANKEY_LINKS,
  UI_BLOCK_MAX_SANKEY_NODES,
  UI_BLOCK_MAX_TREEMAP_ITEMS,
  UI_BLOCK_MIN_RADAR_AXES,
  UI_BLOCK_MIN_SANKEY_LINKS,
  UI_BLOCK_MIN_SANKEY_NODES,
  UI_COLOR_TOKEN_KEYS,
  UI_INTERACTIVE_MIN_EFFECTIVE_OPACITY,
  UI_STYLE_MAX_GRADIENT_STOPS,
  type UiBlockNode,
  type UiChartNode,
  type UiChartPlotability,
  type UiChartPlotableInput,
  type UiColorSpec,
  type UiDocumentRenderSnapshot,
  type UiNumericSpec,
  type UiSankeyLink,
  type UiSankeyNode,
  type UiStatePrimitive,
  type UiTabularChartNode,
  type UiTreemapItem,
} from "./types.ts";

const MAX_LINEAR_TICKS_PER_SPAN = 1000;
const MAX_DOMAIN_PRECISION_RATIO = 1e12;
const MAX_COLOR_VALUE_LEN = 96;
const MAX_BACKGROUND_VALUE_LEN = 320;

const SAFE_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;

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
const UI_OPACITY_EPSILON = 1e-12;

export function hasControlChar(value: string): boolean {
  return UNICODE_CONTROL_CHAR_RE.test(value);
}

const FORBIDDEN_KEYS = new Set([
  "__proto__",
  "constructor",
  "prototype",
  "toString",
  "valueOf",
  "hasOwnProperty",
  "isPrototypeOf",
  "propertyIsEnumerable",
  "toLocaleString",
  "__defineGetter__",
  "__defineSetter__",
  "__lookupGetter__",
  "__lookupSetter__",
]);

export function isWellFormedUnicode(value: string): boolean {
  return !LONE_SURROGATE_RE.test(value);
}

export function cutSafeText(value: string, max: number): string {
  if (value.length <= max) return value;
  let end = Math.max(0, max);
  const last = value.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return value.slice(0, end);
}

export function sanitizeFallbackText(value: string, max = MAX_FALLBACK_LENGTH): string {
  const cut = cutSafeText(value, max);
  return isWellFormedUnicode(cut) ? cut : cut.replace(new RegExp(LONE_SURROGATE_RE.source, "g"), "\uFFFD");
}

export function utf8ByteLength(value: string): number {
  let bytes = 0;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < value.length) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

/** Exact JSON-serialized UTF-8 byte length of a string (including quotes & escape sequences), aborting past `budget`. */
function jsonEscapedStringBytes(value: string, budget: number): number {
  let bytes = 2;
  if (bytes > budget) return bytes;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (
      code === 0x22 || // "
      code === 0x5c || // \
      code === 0x08 || // \b
      code === 0x0c || // \f
      code === 0x0a || // \n
      code === 0x0d || // \r
      code === 0x09 // \t
    ) {
      bytes += 2;
    } else if (code < 0x20) {
      // Other ASCII control chars escape as `\u00XX` (6 bytes).
      bytes += 6;
    } else if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < value.length) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else {
        // Lone high surrogate escapes as `\udXXX` in ES2019 JSON.stringify (6 bytes).
        bytes += 6;
      }
    } else if (code >= 0xd800 && code <= 0xdfff) {
      bytes += 6;
    } else {
      bytes += 3;
    }
    if (bytes > budget) return bytes;
  }
  return bytes;
}

/** True when `key` is safe for literal lookup and cannot touch prototype chain properties. */
export function isSafeUiKey(key: unknown): key is string {
  return typeof key === "string" && SAFE_KEY_RE.test(key) && !FORBIDDEN_KEYS.has(key);
}

/** True when `value` is a whitelisted Suco design theme color token key (e.g. `"primary"`, `"chart-1"`). */
export function isUiColorToken(value: string): boolean {
  return UI_COLOR_TOKEN_KEYS.has(value);
}

function isValidRgbChannelToken(token: string): boolean {
  if (NON_NEGATIVE_PCT_RE.test(token)) {
    const n = Number(token.slice(0, -1));
    return Number.isFinite(n) && n >= 0 && n <= 100;
  }
  if (NON_NEGATIVE_NUM_RE.test(token)) {
    const n = Number(token);
    return Number.isFinite(n) && n >= 0 && n <= 255;
  }
  return false;
}

function isValidAlphaToken(token: string): boolean {
  if (NON_NEGATIVE_PCT_RE.test(token)) {
    const n = Number(token.slice(0, -1));
    return Number.isFinite(n) && n >= 0 && n <= 100;
  }
  if (NON_NEGATIVE_NUM_RE.test(token)) {
    const n = Number(token);
    return Number.isFinite(n) && n >= 0 && n <= 1;
  }
  return false;
}

function isValidPctRange(token: string, lo: number, hi: number): boolean {
  if (!NON_NEGATIVE_PCT_RE.test(token)) return false;
  const n = Number(token.slice(0, -1));
  return Number.isFinite(n) && n >= lo && n <= hi;
}

function isValidHueToken(token: string): boolean {
  if (!HUE_TOKEN_RE.test(token)) return false;
  const numPart = token.replace(/(?:deg|turn|rad|grad)$/i, "");
  const n = Number(numPart);
  return Number.isFinite(n) && Math.abs(n) <= 3600;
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

/**
 * Normalizes a valid single CSS color value (lowercasing `rgb`/`rgba`/`hsl`/`hsla` function names and
 * hue angle units) or returns `null` if invalid.
 */
export function normalizeUiColorValue(raw: string): string | null {
  if (typeof raw !== "string" || !isWellFormedUnicode(raw) || hasControlChar(raw)) return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_COLOR_VALUE_LEN) return null;
  if (trimmed === "transparent" || UI_COLOR_TOKEN_KEYS.has(trimmed)) return trimmed;
  if (HEX_COLOR_VALUE_RE.test(trimmed)) return trimmed;

  const fnMatch = /^(rgba?|hsla?)\(([^()]+)\)$/i.exec(trimmed);
  if (!fnMatch) return null;
  const fn = fnMatch[1]!.toLowerCase();
  const rawBody = fnMatch[2]!.trim();
  const parsed = parseColorFnArgs(rawBody);
  if (!parsed) return null;
  if (parsed.alpha !== undefined && !isValidAlphaToken(parsed.alpha)) return null;

  if (fn === "rgb" || fn === "rgba") {
    if (
      !isValidRgbChannelToken(parsed.parts[0]!) ||
      !isValidRgbChannelToken(parsed.parts[1]!) ||
      !isValidRgbChannelToken(parsed.parts[2]!)
    ) {
      return null;
    }
    return `${fn}(${rawBody})`;
  }
  if (
    !isValidHueToken(parsed.parts[0]!) ||
    !isValidPctRange(parsed.parts[1]!, 0, 100) ||
    !isValidPctRange(parsed.parts[2]!, 0, 100)
  ) {
    return null;
  }
  const normalizedBody = rawBody.replace(/(deg|turn|rad|grad)\b/gi, (u) => u.toLowerCase());
  return `${fn}(${normalizedBody})`;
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
    if (!isValidPctRange(pctPart, 0, 100)) return null;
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
  if (typeof raw !== "string" || !isWellFormedUnicode(raw) || hasControlChar(raw)) return null;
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

export function hasTemplatePlaceholder(value: string): boolean {
  const open = value.indexOf("{{");
  return open !== -1 && value.indexOf("}}", open + 2) !== -1;
}

/**
 * Resolves a compiled `UiColorSpec` (static string, `{{...}}` template, or `{ expr, ast }`) from a
 * precomputed `UiDocumentRenderSnapshot`, returning only validated & normalized values (invalid runtime outputs
 * safely degrade to `undefined`).
 */
export function resolveUiColorSpec(
  spec: UiColorSpec | undefined,
  snapshot: Pick<UiDocumentRenderSnapshot, "templates" | "exprValues">,
  options?: { readonly allowGradient?: boolean },
): string | undefined {
  if (spec === undefined) return undefined;
  let raw: unknown;
  if (typeof spec === "string") {
    raw = hasTemplatePlaceholder(spec) ? snapshot.templates.get(spec) : spec;
  } else {
    raw = snapshot.exprValues.get(spec.expr);
  }
  if (typeof raw !== "string") return undefined;
  const normalized = options?.allowGradient ? normalizeUiBackgroundValue(raw) : normalizeUiColorValue(raw);
  return normalized ?? undefined;
}

/**
 * Computes a clamped `[0, 100]` percentage without floating-point overflow (M5/S6):
 * checks `value <= 0` -> `0` and `value >= max` -> `100` before dividing so extreme magnitudes
 * such as `value = 1e308, max = 1` never overflow to `Infinity` or `NaN`.
 */
export function computeUiPercent(value: number, max: number): number {
  if (!Number.isFinite(value) || !Number.isFinite(max) || max <= 0) return 0;
  if (value <= 0) return 0;
  if (value >= max) return 100;
  const pct = (value / max) * 100;
  if (!Number.isFinite(pct)) return 100;
  return normalizeZero(Math.min(100, Math.max(0, pct)));
}

/** Formats a clamped default integer percentage label (e.g. `"65%"`) for `progress` and `arc` nodes (M5). */
export function formatUiDefaultPercent(value: number, max: number): string {
  return `${Math.round(computeUiPercent(value, max))}%`;
}

/**
 * Resolves a compiled `UiNumericSpec` (static finite number or `{ expr, ast }`) from a
 * precomputed `UiDocumentRenderSnapshot`. Invalid/non-finite results safely degrade to `undefined`.
 */
export function resolveUiNumericValue(
  spec: UiNumericSpec | undefined,
  snapshot: Pick<UiDocumentRenderSnapshot, "exprValues">,
): number | undefined {
  if (spec === undefined) return undefined;
  if (typeof spec === "number") {
    return Number.isFinite(spec) ? normalizeZero(spec) : undefined;
  }
  const val = snapshot.exprValues.get(spec.expr);
  return typeof val === "number" && Number.isFinite(val) ? normalizeZero(val) : undefined;
}

/**
 * True when `value` is a finite chart number within safe magnitude bounds (`0` or `1e-12 <= |v| <= 1e12`),
 * avoiding `10f64.powf(...)` / `usize` overflow crashes in native plot axis tick generation.
 */
export function isSafeChartNumber(value: number): boolean {
  if (!Number.isFinite(value)) return false;
  if (value === 0) return true;
  const abs = Math.abs(value);
  return abs >= UI_BLOCK_CHART_MIN_NONZERO_ABS && abs <= UI_BLOCK_CHART_MAX_ABS;
}

export function normalizeZero(value: number): number {
  return value === 0 ? 0 : value;
}

/** Validates that a linear axis domain `[minY, maxY]` yields safe, finite, well-conditioned nice ticks. */
export function isSafeLinearDomain(minY: number, maxY: number): boolean {
  if (!Number.isFinite(minY) || !Number.isFinite(maxY) || minY > maxY) return false;
  if (!isSafeChartNumber(minY) || !isSafeChartNumber(maxY)) return false;
  const span = maxY - minY;
  if (!Number.isFinite(span) || span < 0) return false;
  if (span === 0) return true;
  if (span < UI_BLOCK_CHART_MIN_NONZERO_ABS || span > UI_BLOCK_CHART_MAX_ABS * 2) return false;
  const exp = Math.floor(Math.log10(span));
  const pow10 = 10 ** exp;
  if (!Number.isFinite(pow10) || pow10 <= 0) return false;
  const maxAbs = Math.max(Math.abs(minY), Math.abs(maxY));
  if (maxAbs / pow10 > MAX_DOMAIN_PRECISION_RATIO) return false;
  const roughTicks = Math.ceil(span / pow10);
  return Number.isFinite(roughTicks) && roughTicks <= MAX_LINEAR_TICKS_PER_SPAN;
}

/**
 * Snaps a slider value to `[min, max]` and `step` with endpoint snapping consistent with NSH `slider.rs`:
 * compares `lo` against `Math.min(lo + step, max)` so `max` is always reachable even when `(max - min)`
 * is not an exact multiple of `step` (e.g. `snapSliderValue(10, 0, 10, 3) === 10`).
 */
export function snapSliderValue(value: number, min: number, max: number, step?: number): number {
  if (!Number.isFinite(min) || !Number.isFinite(max)) return 0;
  if (!Number.isFinite(value)) return normalizeZero(min);
  const clamped = Math.min(max, Math.max(min, value));
  if (step === undefined || !Number.isFinite(step) || step <= 0) return normalizeZero(clamped);
  if (clamped <= min) return normalizeZero(min);
  if (clamped >= max) return normalizeZero(max);
  const n = Math.floor((clamped - min) / step);
  const lo = Math.max(min, min + n * step);
  const hi = Math.min(lo + step, max);
  const snapped = clamped - lo < hi - clamped ? lo : hi;
  if (snapped === min) return normalizeZero(min);
  if (snapped === max) return normalizeZero(max);
  const rounded = Number(snapped.toPrecision(12));
  return normalizeZero(Math.min(max, Math.max(min, rounded)));
}

/**
 * Filters `chart.data` according to `chart.filterByState` and a local UI state/scope snapshot.
 * Only finite numbers, strings, and booleans are accepted as filter values; `null`, `undefined`,
 * non-finite numbers, arrays, and objects return `[]` without stringifying collections (M1).
 */
export function filterUiChartData(
  chart: Pick<UiTabularChartNode, "data" | "filterByState"> | UiChartNode,
  state: Readonly<Record<string, unknown>>,
): readonly Readonly<Record<string, string | number>>[] {
  if (!("data" in chart)) return [];
  const filter = chart.filterByState;
  if (!filter) return chart.data;
  if (!isSafeUiKey(filter.stateKey) || !isSafeUiKey(filter.field)) return [];
  if (typeof state !== "object" || state === null || !Object.hasOwn(state, filter.stateKey)) return [];
  const activeValue = state[filter.stateKey];
  if (
    typeof activeValue !== "string" &&
    !(typeof activeValue === "number" && Number.isFinite(activeValue)) &&
    typeof activeValue !== "boolean"
  ) {
    return [];
  }
  const activeText = String(activeValue);
  if (filter.allValue !== undefined && activeText === filter.allValue) return chart.data;
  return chart.data.filter((row) => Object.hasOwn(row, filter.field) && String(row[filter.field]) === activeText);
}

/** Counts valid safe numeric points per series key across `rows`. */
export function countUiChartSeriesPoints(
  chart: Pick<UiTabularChartNode, "series"> | UiChartNode,
  rows: readonly Readonly<Record<string, string | number>>[],
): Readonly<Record<string, number>> {
  if (!("series" in chart)) return {};
  const counts: Record<string, number> = {};
  for (const s of chart.series) {
    if (isSafeUiKey(s.key)) counts[s.key] = 0;
  }
  for (const row of rows) {
    for (const s of chart.series) {
      if (!Object.hasOwn(row, s.key) || !isSafeUiKey(s.key)) continue;
      const val = row[s.key];
      if (typeof val === "number" && isSafeChartNumber(val)) {
        counts[s.key] = (counts[s.key] ?? 0) + 1;
      }
    }
  }
  return counts;
}

/** Kahn's topological DAG check verifying a Sankey graph has no self-loops or cycles (required by NSH `Sankey`). */
export function isSankeyGraphAcyclic(nodes: readonly UiSankeyNode[], links: readonly UiSankeyLink[]): boolean {
  const inDegree = new Map<string, number>();
  const adj = new Map<string, string[]>();
  for (const n of nodes) {
    if (inDegree.has(n.id)) return false;
    inDegree.set(n.id, 0);
    adj.set(n.id, []);
  }
  for (const link of links) {
    if (link.source === link.target) return false;
    if (!inDegree.has(link.source) || !inDegree.has(link.target)) return false;
    adj.get(link.source)!.push(link.target);
    inDegree.set(link.target, (inDegree.get(link.target) ?? 0) + 1);
  }
  const queue: string[] = [];
  for (const [id, deg] of inDegree) {
    if (deg === 0) queue.push(id);
  }
  let visited = 0;
  let head = 0;
  while (head < queue.length) {
    const u = queue[head++]!;
    visited += 1;
    for (const v of adj.get(u) ?? []) {
      const next = (inDegree.get(v) ?? 1) - 1;
      inDegree.set(v, next);
      if (next === 0) queue.push(v);
    }
  }
  return visited === nodes.length;
}

type TreemapValidationResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: "empty" | "cyclic" | "unsafe_domain" | "non_positive_total" };

export function validateTreemapHierarchy(items: readonly UiTreemapItem[]): TreemapValidationResult {
  if (items.length === 0 || items.length > UI_BLOCK_MAX_TREEMAP_ITEMS) {
    return { ok: false, reason: items.length === 0 ? "empty" : "unsafe_domain" };
  }
  const byId = new Map<string, UiTreemapItem>();
  for (const item of items) {
    if (byId.has(item.id)) return { ok: false, reason: "unsafe_domain" };
    if (
      item.value !== undefined &&
      (typeof item.value !== "number" || !isSafeChartNumber(item.value) || item.value <= 0)
    ) {
      return { ok: false, reason: "unsafe_domain" };
    }
    byId.set(item.id, item);
  }

  const hasChildren = new Set<string>();
  for (const item of items) {
    if (item.parent !== undefined) {
      if (item.parent === item.id) return { ok: false, reason: "cyclic" };
      if (!byId.has(item.parent)) return { ok: false, reason: "unsafe_domain" };
      hasChildren.add(item.parent);
    }
  }

  // Detect any parent-chain cycle (`0 = unvisited`, `1 = visiting`, `2 = visited`).
  const state = new Map<string, 0 | 1 | 2>();
  for (const item of items) {
    let cur: string | undefined = item.id;
    const trail: string[] = [];
    while (cur !== undefined) {
      const st = state.get(cur) ?? 0;
      if (st === 1) return { ok: false, reason: "cyclic" };
      if (st === 2) break;
      state.set(cur, 1);
      trail.push(cur);
      cur = byId.get(cur)?.parent;
    }
    for (const id of trail) state.set(id, 2);
  }

  let positiveLeafCount = 0;
  let leafSum = 0;
  for (const item of items) {
    if (hasChildren.has(item.id)) continue;
    if (item.value !== undefined && item.value > 0) {
      positiveLeafCount += 1;
      leafSum += item.value;
    }
  }
  if (positiveLeafCount === 0) return { ok: false, reason: "non_positive_total" };
  if (
    !Number.isFinite(leafSum) ||
    leafSum < UI_BLOCK_CHART_MIN_NONZERO_ABS ||
    leafSum > UI_BLOCK_CHART_MAX_ABS * UI_BLOCK_MAX_TREEMAP_ITEMS
  ) {
    return { ok: false, reason: "unsafe_domain" };
  }
  return { ok: true };
}

/**
 * Pure post-filter plot-readiness check for `nsh/base/plot`:
 * validates `bar`/`line`/`area`/`pie`/`radar` rows and domains as well as `arc` gauge values,
 * acyclic `sankey` graphs, and cycle-free positive-leaf `treemap` hierarchies before mounting `<Plot>`.
 */
export function checkUiChartPlotable(
  chart: UiChartPlotableInput,
  rows?: readonly Readonly<Record<string, string | number>>[],
  snapshot?: Pick<UiDocumentRenderSnapshot, "exprValues">,
): UiChartPlotability {
  if (chart.kind === "arc") {
    if (typeof chart.max !== "number" || !isSafeChartNumber(chart.max) || chart.max <= 0) {
      return { plotable: false, reason: "unsafe_domain" };
    }
    let val: unknown;
    if (typeof chart.value === "number") {
      val = chart.value;
    } else {
      val = snapshot?.exprValues.get(chart.value.expr);
    }
    if (val === undefined || val === null) {
      return { plotable: false, reason: "empty" };
    }
    if (typeof val !== "number" || !isSafeChartNumber(val) || val < 0) {
      return { plotable: false, reason: "unsafe_domain" };
    }
    return { plotable: true, arcValue: normalizeZero(val), arcMax: chart.max };
  }

  if (chart.kind === "sankey") {
    if (chart.nodes.length < UI_BLOCK_MIN_SANKEY_NODES || chart.links.length < UI_BLOCK_MIN_SANKEY_LINKS) {
      return { plotable: false, reason: "empty" };
    }
    if (chart.nodes.length > UI_BLOCK_MAX_SANKEY_NODES || chart.links.length > UI_BLOCK_MAX_SANKEY_LINKS) {
      return { plotable: false, reason: "unsafe_domain" };
    }
    let linkSum = 0;
    for (const link of chart.links) {
      if (typeof link.value !== "number" || !isSafeChartNumber(link.value) || link.value <= 0) {
        return { plotable: false, reason: "unsafe_domain" };
      }
      linkSum += link.value;
    }
    if (!Number.isFinite(linkSum) || linkSum > UI_BLOCK_CHART_MAX_ABS * UI_BLOCK_MAX_SANKEY_LINKS) {
      return { plotable: false, reason: "unsafe_domain" };
    }
    if (!isSankeyGraphAcyclic(chart.nodes, chart.links)) {
      return { plotable: false, reason: "cyclic" };
    }
    return { plotable: true };
  }

  if (chart.kind === "treemap") {
    const check = validateTreemapHierarchy(chart.items);
    if (!check.ok) return { plotable: false, reason: check.reason };
    return { plotable: true };
  }

  const safeRows = rows ?? [];
  if (safeRows.length === 0 || chart.series.length === 0) {
    return { plotable: false, reason: "empty" };
  }
  if (chart.kind === "pie") {
    if (chart.series.length !== 1) return { plotable: false, reason: "unsafe_domain" };
    const key = chart.series[0]!.key;
    let sum = 0;
    let count = 0;
    for (const row of safeRows) {
      if (!Object.hasOwn(row, key)) continue;
      const val = row[key];
      if (typeof val !== "number" || !isSafeChartNumber(val) || val < 0) {
        return { plotable: false, reason: "unsafe_domain" };
      }
      sum += val;
      count += 1;
    }
    if (count === 0) return { plotable: false, reason: "empty" };
    if (
      !Number.isFinite(sum) ||
      sum < UI_BLOCK_CHART_MIN_NONZERO_ABS ||
      sum > UI_BLOCK_CHART_MAX_ABS * UI_BLOCK_MAX_CHART_POINTS
    ) {
      return { plotable: false, reason: sum <= 0 ? "non_positive_total" : "unsafe_domain" };
    }
    return { plotable: true, pieTotal: sum };
  }

  if (chart.kind === "radar") {
    if (chart.series.length > UI_BLOCK_MAX_RADAR_SERIES || safeRows.length > UI_BLOCK_MAX_RADAR_AXES) {
      return { plotable: false, reason: "unsafe_domain" };
    }
    if (safeRows.length < UI_BLOCK_MIN_RADAR_AXES) {
      return { plotable: false, reason: "insufficient_points" };
    }
    let maxY = 0;
    let numericCount = 0;
    const radarSeriesCounts = new Map<string, number>();
    for (const s of chart.series) radarSeriesCounts.set(s.key, 0);

    for (const row of safeRows) {
      for (const s of chart.series) {
        if (!Object.hasOwn(row, s.key)) continue;
        const val = row[s.key];
        if (typeof val !== "number" || !isSafeChartNumber(val) || val < 0) {
          return { plotable: false, reason: "unsafe_domain" };
        }
        if (val > maxY) maxY = val;
        numericCount += 1;
        radarSeriesCounts.set(s.key, (radarSeriesCounts.get(s.key) ?? 0) + 1);
      }
    }
    if (numericCount === 0) return { plotable: false, reason: "empty" };
    for (const s of chart.series) {
      if ((radarSeriesCounts.get(s.key) ?? 0) < UI_BLOCK_MIN_RADAR_AXES) {
        return { plotable: false, reason: "insufficient_points" };
      }
    }
    if (maxY < UI_BLOCK_CHART_MIN_NONZERO_ABS) {
      return { plotable: false, reason: "non_positive_total" };
    }
    if (!isSafeLinearDomain(0, maxY)) {
      return { plotable: false, reason: "unsafe_domain" };
    }
    return { plotable: true };
  }

  let minY = Number.POSITIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  let numericCount = 0;
  let rowsWithPoint = 0;
  const seriesCounts = new Map<string, number>();
  for (const s of chart.series) seriesCounts.set(s.key, 0);

  for (const row of safeRows) {
    let rowHasPoint = false;
    for (const s of chart.series) {
      if (!Object.hasOwn(row, s.key)) continue;
      const val = row[s.key];
      if (typeof val !== "number" || !isSafeChartNumber(val)) {
        return { plotable: false, reason: "unsafe_domain" };
      }
      if (val < minY) minY = val;
      if (val > maxY) maxY = val;
      numericCount += 1;
      rowHasPoint = true;
      seriesCounts.set(s.key, (seriesCounts.get(s.key) ?? 0) + 1);
    }
    if (rowHasPoint) rowsWithPoint += 1;
  }

  if (numericCount === 0) return { plotable: false, reason: "empty" };
  if ((chart.kind === "line" || chart.kind === "area") && (safeRows.length < 2 || rowsWithPoint < 2)) {
    return { plotable: false, reason: "insufficient_points" };
  }

  const domainMin = chart.kind === "bar" ? Math.min(0, minY) : minY;
  const domainMax = chart.kind === "bar" ? Math.max(0, maxY) : maxY;
  if (!isSafeLinearDomain(domainMin, domainMax)) {
    return { plotable: false, reason: "unsafe_domain" };
  }

  if (chart.kind === "line" || chart.kind === "area") {
    const singlePointSeries: string[] = [];
    for (const s of chart.series) {
      if (seriesCounts.get(s.key) === 1) singlePointSeries.push(s.key);
    }
    if (singlePointSeries.length > 0) {
      return { plotable: true, singlePointSeries };
    }
  }
  return { plotable: true };
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function own(obj: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(obj, key) ? obj[key] : undefined;
}

export function isForbiddenKey(key: string): boolean {
  return FORBIDDEN_KEYS.has(key);
}

export function hasForbiddenOwnKey(obj: Record<string, unknown>): boolean {
  for (const key of Object.keys(obj)) {
    if (FORBIDDEN_KEYS.has(key)) return true;
  }
  return false;
}

type MeasureStatus = { ok: true; bytes: number } | { ok: false; reason: "payload_too_large" | "circular_reference" };

/**
 * Bounded JSON byte estimator for pre-parsed object inputs: counts exact JSON-escaped UTF-8 bytes
 * for both keys and string values, detects cycles, and aborts immediately once `bytes > limit`.
 */
export function measureObjectBytes(root: unknown, limit: number): MeasureStatus {
  const active = new Set<object>();
  let bytes = 0;

  const walk = (value: unknown, depth: number): "ok" | "payload_too_large" | "circular_reference" => {
    if (depth > MAX_OBJECT_MEASURE_DEPTH) return "payload_too_large";
    if (value === null || value === undefined) {
      bytes += 4;
      return bytes > limit ? "payload_too_large" : "ok";
    }
    if (typeof value === "boolean") {
      bytes += value ? 4 : 5;
      return bytes > limit ? "payload_too_large" : "ok";
    }
    if (typeof value === "number") {
      bytes += Number.isFinite(value) ? String(value).length : 4;
      return bytes > limit ? "payload_too_large" : "ok";
    }
    if (typeof value === "string") {
      bytes += jsonEscapedStringBytes(value, limit - bytes);
      return bytes > limit ? "payload_too_large" : "ok";
    }
    if (typeof value !== "object") {
      bytes += 4;
      return bytes > limit ? "payload_too_large" : "ok";
    }
    if (active.has(value)) return "circular_reference";
    active.add(value);
    if (Array.isArray(value)) {
      bytes += 2;
      if (bytes > limit) {
        active.delete(value);
        return "payload_too_large";
      }
      for (let i = 0; i < value.length; i++) {
        if (i > 0) bytes += 1;
        if (bytes > limit) {
          active.delete(value);
          return "payload_too_large";
        }
        const status = walk(value[i], depth + 1);
        if (status !== "ok") {
          active.delete(value);
          return status;
        }
      }
    } else {
      bytes += 2;
      if (bytes > limit) {
        active.delete(value);
        return "payload_too_large";
      }
      const keys = Object.keys(value as Record<string, unknown>);
      for (let i = 0; i < keys.length; i++) {
        const k = keys[i]!;
        if (i > 0) bytes += 1;
        if (bytes > limit) {
          active.delete(value);
          return "payload_too_large";
        }
        bytes += jsonEscapedStringBytes(k, limit - bytes) + 1;
        if (bytes > limit) {
          active.delete(value);
          return "payload_too_large";
        }
        const status = walk((value as Record<string, unknown>)[k], depth + 1);
        if (status !== "ok") {
          active.delete(value);
          return status;
        }
      }
    }
    active.delete(value);
    return bytes > limit ? "payload_too_large" : "ok";
  };

  const status = walk(root, 0);
  return status === "ok" ? { ok: true, bytes } : { ok: false, reason: status };
}

export function readTopLevelFallback(obj: unknown, rawStringFallback: string): string {
  if (isPlainObject(obj)) {
    const fb = own(obj, "fallbackText");
    if (typeof fb === "string" && fb.trim() !== "") return sanitizeFallbackText(fb);
    const title = own(obj, "title");
    if (typeof title === "string" && title.trim() !== "") return sanitizeFallbackText(title, MAX_SHORT_TEXT_LENGTH);
    const payload = own(obj, "payload");
    if (isPlainObject(payload)) {
      const payloadFb = own(payload, "fallbackText");
      if (typeof payloadFb === "string" && payloadFb.trim() !== "") return sanitizeFallbackText(payloadFb);
      const payloadTitle = own(payload, "title");
      if (typeof payloadTitle === "string" && payloadTitle.trim() !== "") {
        return sanitizeFallbackText(payloadTitle, MAX_SHORT_TEXT_LENGTH);
      }
    }
  }
  return rawStringFallback;
}

export function isValidShortString(
  value: unknown,
  allowEmpty = false,
  maxLen = MAX_SHORT_TEXT_LENGTH,
): value is string {
  return (
    typeof value === "string" &&
    value.length <= maxLen &&
    isWellFormedUnicode(value) &&
    (allowEmpty || value.trim() !== "")
  );
}

export function isValidOptionalShortString(value: unknown, maxLen = MAX_SHORT_TEXT_LENGTH): boolean {
  return value === undefined || isValidShortString(value, true, maxLen);
}

export function isValidStatePrimitive(value: unknown): value is UiStatePrimitive {
  if (typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value === "string") return value.length <= MAX_STATE_STRING_LENGTH && isWellFormedUnicode(value);
  return false;
}

const INTERACTIVE_NODE_TYPES = new Set<UiBlockNode["type"]>([
  "button",
  "fileRef",
  "toggle",
  "slider",
  "choice",
  "radioGroup",
  "tabs",
]);

/**
 * Shared cumulative effective-opacity verifier (M3): walks from root multiplying `node.style?.opacity ?? 1`,
 * ensuring no interactive node (`button`, `fileRef`, `toggle`, `slider`, `choice`, `radioGroup`, `tabs`)
 * becomes clickjacking-invisible (`effectiveOpacity < 0.05 - 1e-12`). Recurses into all `tabs` branches.
 */
export function hasValidInteractiveOpacity(root: UiBlockNode): boolean {
  const walk = (node: UiBlockNode, parentOpacity: number): boolean => {
    const ownOpacity = "style" in node && node.style?.opacity !== undefined ? node.style.opacity : 1;
    const effectiveOpacity = parentOpacity * ownOpacity;

    if (
      INTERACTIVE_NODE_TYPES.has(node.type) &&
      effectiveOpacity < UI_INTERACTIVE_MIN_EFFECTIVE_OPACITY - UI_OPACITY_EPSILON
    ) {
      return false;
    }

    switch (node.type) {
      case "stack":
      case "grid":
      case "box":
      case "card":
        for (const child of node.children) {
          if (!walk(child, effectiveOpacity)) return false;
        }
        return true;
      case "tabs":
        for (const item of node.items) {
          for (const child of item.children) {
            if (!walk(child, effectiveOpacity)) return false;
          }
        }
        return true;
      case "divider":
      case "metric":
      case "callout":
      case "text":
      case "progress":
      case "badge":
      case "taskList":
      case "table":
      case "toggle":
      case "slider":
      case "choice":
      case "radioGroup":
      case "button":
      case "fileRef":
      case "chart":
      case "flowchart":
      case "canvas":
        return true;
      default: {
        const exhaustive: never = node;
        return exhaustive;
      }
    }
  };
  return walk(root, 1);
}
