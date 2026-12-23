// Pure TS L3 vector canvas validators and strict SVG path data (`d`) validator.
// Acyclic leaf helper depending ONLY on `./types.ts` and `./primitives.ts` (zero Node built-ins / DOM / eval).

import { hasControlChar, isWellFormedUnicode } from "./primitives.ts";
import {
  CANVAS_FILL_RULES,
  CANVAS_TEXT_ALIGNS,
  CANVAS_TEXT_BASELINES,
  CANVAS_TEXT_WEIGHTS,
  UI_CANVAS_MAX_COORD,
  UI_CANVAS_MAX_DASH_SEGMENTS,
  UI_CANVAS_MAX_HEIGHT,
  UI_CANVAS_MAX_PATH_COMMANDS,
  UI_CANVAS_MAX_PATH_LENGTH,
  UI_CANVAS_MAX_WIDTH,
  UI_CANVAS_MIN_HEIGHT,
  UI_CANVAS_MIN_WIDTH,
  type SvgPathValidationResult,
  type UiCanvasFillRule,
  type UiCanvasTextAlign,
  type UiCanvasTextBaseline,
  type UiCanvasTextWeight,
} from "./types.ts";

export const UI_CANVAS_MIN_STROKE_WIDTH = 0.5;
export const UI_CANVAS_MAX_STROKE_WIDTH = 16;
export const UI_CANVAS_MIN_DASH_SEGMENT = 0.5;
export const UI_CANVAS_MAX_DASH_SEGMENT = 64;
export const UI_CANVAS_MIN_TEXT_SIZE = 9;
export const UI_CANVAS_MAX_TEXT_SIZE = 48;
export const UI_CANVAS_DEFAULT_TEXT_SIZE = 12;
export const UI_CANVAS_MIN_TEXT_MAX_WIDTH = 12;

/** Upper bound on scaled SVG arc radii and center coordinates (well below f32::MAX for CoreGraphics safety). */
const UI_CANVAS_MAX_ARC_GEOMETRY = 100_000;
/** Lower bound on non-zero raw arc radii preventing f32 squaring underflow to 0 in native Canvas2D/CoreGraphics. */
const UI_CANVAS_MIN_NONZERO_ARC_RADIUS = 1e-6;
const UI_CANVAS_MIN_NONZERO_ARC_RADIUS_F32 = Math.fround(UI_CANVAS_MIN_NONZERO_ARC_RADIUS);

const SVG_PATH_COMMAND_ARITY: Readonly<Record<string, number>> = {
  M: 2,
  m: 2,
  L: 2,
  l: 2,
  H: 1,
  h: 1,
  V: 1,
  v: 1,
  C: 6,
  c: 6,
  S: 4,
  s: 4,
  Q: 4,
  q: 4,
  T: 2,
  t: 2,
  A: 7,
  a: 7,
  Z: 0,
  z: 0,
};

function isAsciiDigit(code: number): boolean {
  return code >= 0x30 && code <= 0x39;
}

function canStartSvgNumber(code: number): boolean {
  return code === 0x2b /* + */ || code === 0x2d /* - */ || code === 0x2e /* . */ || isAsciiDigit(code);
}

function isWithinCoordBound(value: number): boolean {
  return Number.isFinite(value) && Math.abs(value) <= UI_CANVAS_MAX_COORD;
}

function skipSpaces(source: string, index: number): number {
  let i = index;
  while (i < source.length && source.charCodeAt(i) === 0x20) i += 1;
  return i;
}

function skipCommaWsp(source: string, index: number): { readonly next: number; readonly hadComma: boolean } {
  let i = skipSpaces(source, index);
  if (i < source.length && source.charCodeAt(i) === 0x2c /* , */) {
    i = skipSpaces(source, i + 1);
    return { next: i, hadComma: true };
  }
  return { next: i, hadComma: false };
}

function readSvgNumber(
  source: string,
  start: number,
):
  | { readonly ok: true; readonly next: number; readonly value: number }
  | { readonly ok: false; readonly reason: string } {
  const len = source.length;
  let i = start;
  if (i < len && (source.charCodeAt(i) === 0x2b || source.charCodeAt(i) === 0x2d)) {
    i += 1;
  }

  let intDigits = 0;
  while (i < len && isAsciiDigit(source.charCodeAt(i))) {
    i += 1;
    intDigits += 1;
  }

  let fracDigits = 0;
  if (i < len && source.charCodeAt(i) === 0x2e /* . */) {
    i += 1;
    while (i < len && isAsciiDigit(source.charCodeAt(i))) {
      i += 1;
      fracDigits += 1;
    }
  }

  if (intDigits === 0 && fracDigits === 0) {
    return { ok: false, reason: "invalid_number" };
  }

  if (i < len && (source.charCodeAt(i) === 0x65 /* e */ || source.charCodeAt(i) === 0x45) /* E */) {
    i += 1;
    if (i < len && (source.charCodeAt(i) === 0x2b || source.charCodeAt(i) === 0x2d)) {
      i += 1;
    }
    let expDigits = 0;
    while (i < len && isAsciiDigit(source.charCodeAt(i))) {
      i += 1;
      expDigits += 1;
    }
    if (expDigits === 0) {
      return { ok: false, reason: "invalid_number" };
    }
  }

  const val = Number(source.slice(start, i));
  if (!isWithinCoordBound(val)) {
    return { ok: false, reason: "coord_out_of_range" };
  }
  return { ok: true, next: i, value: val };
}

function readSvgArcFlag(
  source: string,
  start: number,
):
  | { readonly ok: true; readonly next: number; readonly value: number }
  | { readonly ok: false; readonly reason: string } {
  if (start >= source.length) return { ok: false, reason: "truncated_command" };
  const code = source.charCodeAt(start);
  if (code !== 0x30 /* '0' */ && code !== 0x31 /* '1' */) {
    return { ok: false, reason: "invalid_arc_flag" };
  }
  return { ok: true, next: start + 1, value: code === 0x31 ? 1 : 0 };
}

/**
 * Validates SVG 1.1 F.6.5 / F.6.6 elliptical arc parameterization so scaled radii and center coordinates
 * stay finite and bounded (`<= 100_000`), preventing f32 overflow (`Infinity`/`NaN`) in native Path2D/CoreGraphics.
 */
function isSafeSvgArcGeometry(
  x1: number,
  y1: number,
  rxRaw: number,
  ryRaw: number,
  angleDeg: number,
  largeArcFlag: number,
  sweepFlag: number,
  x2: number,
  y2: number,
): boolean {
  let rx = Math.abs(rxRaw);
  let ry = Math.abs(ryRaw);
  // Zero radius or coincident endpoints degrade to straight line / no-op per SVG F.6.2.
  if (rx === 0 || ry === 0 || (x1 === x2 && y1 === y2)) return true;

  const phi = (angleDeg * Math.PI) / 180;
  const cosPhi = Math.cos(phi);
  const sinPhi = Math.sin(phi);

  const dx2 = (x1 - x2) / 2;
  const dy2 = (y1 - y2) / 2;
  const x1p = cosPhi * dx2 + sinPhi * dy2;
  const y1p = -sinPhi * dx2 + cosPhi * dy2;
  if (!Number.isFinite(x1p) || !Number.isFinite(y1p)) return false;

  const rxSqInit = rx * rx;
  const rySqInit = ry * ry;
  if (!Number.isFinite(rxSqInit) || !Number.isFinite(rySqInit) || rxSqInit === 0 || rySqInit === 0) {
    return false;
  }
  const x1pSq = x1p * x1p;
  const y1pSq = y1p * y1p;
  const lambda = x1pSq / rxSqInit + y1pSq / rySqInit;
  if (!Number.isFinite(lambda)) return false;

  if (lambda > 1) {
    const scale = Math.sqrt(lambda);
    if (!Number.isFinite(scale)) return false;
    rx *= scale;
    ry *= scale;
  }

  if (
    !Number.isFinite(rx) ||
    !Number.isFinite(ry) ||
    rx < UI_CANVAS_MIN_NONZERO_ARC_RADIUS_F32 ||
    ry < UI_CANVAS_MIN_NONZERO_ARC_RADIUS_F32 ||
    rx > UI_CANVAS_MAX_ARC_GEOMETRY ||
    ry > UI_CANVAS_MAX_ARC_GEOMETRY
  ) {
    return false;
  }

  const rxSq = rx * rx;
  const rySq = ry * ry;
  const denom = rxSq * y1pSq + rySq * x1pSq;
  if (!Number.isFinite(denom) || denom === 0) return false;

  const numer = Math.max(0, rxSq * rySq - denom);
  const coefMag = Math.sqrt(numer / denom);
  if (!Number.isFinite(coefMag)) return false;
  const coef = largeArcFlag === sweepFlag ? -coefMag : coefMag;

  const cxp = (coef * rx * y1p) / ry;
  const cyp = (coef * -ry * x1p) / rx;
  if (!Number.isFinite(cxp) || !Number.isFinite(cyp)) return false;

  const cx = cosPhi * cxp - sinPhi * cyp + (x1 + x2) / 2;
  const cy = sinPhi * cxp + cosPhi * cyp + (y1 + y2) / 2;
  return (
    Number.isFinite(cx) &&
    Number.isFinite(cy) &&
    Math.abs(cx) <= UI_CANVAS_MAX_ARC_GEOMETRY &&
    Math.abs(cy) <= UI_CANVAS_MAX_ARC_GEOMETRY
  );
}

/**
 * Strictly validates an SVG path data string (`d`) in O(N) time without regex backtracking:
 * - Whitelist commands only (`M/m/L/l/H/h/V/v/C/c/S/s/Q/q/T/t/A/a/Z/z`);
 * - Exact parameter counts per command, including implicit `L`/`l` after `M`/`m` and compact arc flags (`a1 1 0 0110 10`);
 * - Tracks cumulative absolute pen position, subpath start, and all resolved absolute endpoints/control points
 *   within `|v| <= UI_CANVAS_MAX_COORD` (`10_000`);
 * - Validates SVG F.6.5/F.6.6 arc radius scaling & center bounds (`<= 100_000`) to prevent native f32 overflow;
 * - Total command count `<= UI_CANVAS_MAX_PATH_COMMANDS` (`256`), length `1..UI_CANVAS_MAX_PATH_LENGTH` (`4096`);
 * - Rejects lone surrogates, control characters, illegal commands, truncated arguments, and malformed separators.
 */
export function validateSvgPathData(d: string): SvgPathValidationResult {
  if (typeof d !== "string") return { ok: false, reason: "invalid_path" };
  if (d.length === 0) return { ok: false, reason: "empty_path" };
  if (d.length > UI_CANVAS_MAX_PATH_LENGTH) return { ok: false, reason: "path_too_long" };
  if (!isWellFormedUnicode(d) || hasControlChar(d)) return { ok: false, reason: "invalid_path_characters" };

  const len = d.length;
  let i = skipSpaces(d, 0);
  if (i >= len) return { ok: false, reason: "empty_path" };

  let commandCount = 0;
  let curX = 0;
  let curY = 0;
  let startX = 0;
  let startY = 0;
  let lastCubicCtrlX = 0;
  let lastCubicCtrlY = 0;
  let prevCmdWasCubic = false;
  let lastQuadCtrlX = 0;
  let lastQuadCtrlY = 0;
  let prevCmdWasQuad = false;
  const rawArgs = [0, 0, 0, 0, 0, 0, 0];
  const args = [0, 0, 0, 0, 0, 0, 0];

  while (i < len) {
    const cmd = d[i]!;
    if (!Object.hasOwn(SVG_PATH_COMMAND_ARITY, cmd)) {
      return { ok: false, reason: "invalid_command" };
    }
    i += 1;
    const arity = SVG_PATH_COMMAND_ARITY[cmd]!;

    if (arity === 0) {
      commandCount += 1;
      if (commandCount > UI_CANVAS_MAX_PATH_COMMANDS) {
        return { ok: false, reason: "max_path_commands_exceeded" };
      }
      curX = startX;
      curY = startY;
      prevCmdWasCubic = false;
      prevCmdWasQuad = false;
      i = skipSpaces(d, i);
      continue;
    }

    i = skipSpaces(d, i);
    if (i >= len) return { ok: false, reason: "truncated_command" };
    if (!canStartSvgNumber(d.charCodeAt(i))) {
      return { ok: false, reason: "invalid_parameter" };
    }

    let activeCmd = cmd;
    let firstTuple = true;

    while (true) {
      commandCount += 1;
      if (commandCount > UI_CANVAS_MAX_PATH_COMMANDS) {
        return { ok: false, reason: "max_path_commands_exceeded" };
      }

      const isArc = activeCmd === "A" || activeCmd === "a";
      for (let p = 0; p < arity; p++) {
        if (p > 0) {
          const sep = skipCommaWsp(d, i);
          i = sep.next;
          if (i >= len) return { ok: false, reason: "truncated_command" };
        }
        if (isArc && (p === 3 || p === 4)) {
          const flagRes = readSvgArcFlag(d, i);
          if (!flagRes.ok) return flagRes;
          rawArgs[p] = flagRes.value;
          args[p] = flagRes.value;
          i = flagRes.next;
        } else {
          const numRes = readSvgNumber(d, i);
          if (!numRes.ok) return numRes;
          rawArgs[p] = numRes.value;
          const f32Val = Math.fround(numRes.value);
          // Reject exact f32 half-ULP midpoints where decimal -> f64 -> f32 double rounding can diverge from Rust's direct f32 parse.
          const mirror = 2 * numRes.value - f32Val;
          if (numRes.value !== f32Val && Math.fround(mirror) === mirror) {
            return { ok: false, reason: "invalid_number" };
          }
          if (!isWithinCoordBound(f32Val)) return { ok: false, reason: "coord_out_of_range" };
          args[p] = f32Val;
          i = numRes.next;
        }
      }

      // Resolve cumulative absolute endpoints/control points under f32 semantics (matching NSH Rust `parse_svg_path`).
      switch (activeCmd) {
        case "M":
        case "m": {
          const nx = activeCmd === "m" ? Math.fround(curX + args[0]!) : args[0]!;
          const ny = activeCmd === "m" ? Math.fround(curY + args[1]!) : args[1]!;
          if (!isWithinCoordBound(nx) || !isWithinCoordBound(ny)) {
            return { ok: false, reason: "coord_out_of_range" };
          }
          curX = nx;
          curY = ny;
          startX = nx;
          startY = ny;
          prevCmdWasCubic = false;
          prevCmdWasQuad = false;
          break;
        }
        case "L":
        case "l": {
          const nx = activeCmd === "l" ? Math.fround(curX + args[0]!) : args[0]!;
          const ny = activeCmd === "l" ? Math.fround(curY + args[1]!) : args[1]!;
          if (!isWithinCoordBound(nx) || !isWithinCoordBound(ny)) {
            return { ok: false, reason: "coord_out_of_range" };
          }
          curX = nx;
          curY = ny;
          prevCmdWasCubic = false;
          prevCmdWasQuad = false;
          break;
        }
        case "H":
        case "h": {
          const nx = activeCmd === "h" ? Math.fround(curX + args[0]!) : args[0]!;
          if (!isWithinCoordBound(nx)) {
            return { ok: false, reason: "coord_out_of_range" };
          }
          curX = nx;
          prevCmdWasCubic = false;
          prevCmdWasQuad = false;
          break;
        }
        case "V":
        case "v": {
          const ny = activeCmd === "v" ? Math.fround(curY + args[0]!) : args[0]!;
          if (!isWithinCoordBound(ny)) {
            return { ok: false, reason: "coord_out_of_range" };
          }
          curY = ny;
          prevCmdWasCubic = false;
          prevCmdWasQuad = false;
          break;
        }
        case "C":
        case "c": {
          const rel = activeCmd === "c";
          const ax1 = rel ? Math.fround(curX + args[0]!) : args[0]!;
          const ay1 = rel ? Math.fround(curY + args[1]!) : args[1]!;
          const ax2 = rel ? Math.fround(curX + args[2]!) : args[2]!;
          const ay2 = rel ? Math.fround(curY + args[3]!) : args[3]!;
          const nx = rel ? Math.fround(curX + args[4]!) : args[4]!;
          const ny = rel ? Math.fround(curY + args[5]!) : args[5]!;
          if (
            !isWithinCoordBound(ax1) ||
            !isWithinCoordBound(ay1) ||
            !isWithinCoordBound(ax2) ||
            !isWithinCoordBound(ay2) ||
            !isWithinCoordBound(nx) ||
            !isWithinCoordBound(ny)
          ) {
            return { ok: false, reason: "coord_out_of_range" };
          }
          curX = nx;
          curY = ny;
          lastCubicCtrlX = ax2;
          lastCubicCtrlY = ay2;
          prevCmdWasCubic = true;
          prevCmdWasQuad = false;
          break;
        }
        case "S":
        case "s": {
          const rel = activeCmd === "s";
          const ax1 = prevCmdWasCubic ? Math.fround(Math.fround(2 * curX) - lastCubicCtrlX) : curX;
          const ay1 = prevCmdWasCubic ? Math.fround(Math.fround(2 * curY) - lastCubicCtrlY) : curY;
          const ax2 = rel ? Math.fround(curX + args[0]!) : args[0]!;
          const ay2 = rel ? Math.fround(curY + args[1]!) : args[1]!;
          const nx = rel ? Math.fround(curX + args[2]!) : args[2]!;
          const ny = rel ? Math.fround(curY + args[3]!) : args[3]!;
          if (
            !isWithinCoordBound(ax1) ||
            !isWithinCoordBound(ay1) ||
            !isWithinCoordBound(ax2) ||
            !isWithinCoordBound(ay2) ||
            !isWithinCoordBound(nx) ||
            !isWithinCoordBound(ny)
          ) {
            return { ok: false, reason: "coord_out_of_range" };
          }
          curX = nx;
          curY = ny;
          lastCubicCtrlX = ax2;
          lastCubicCtrlY = ay2;
          prevCmdWasCubic = true;
          prevCmdWasQuad = false;
          break;
        }
        case "Q":
        case "q": {
          const rel = activeCmd === "q";
          const ax1 = rel ? Math.fround(curX + args[0]!) : args[0]!;
          const ay1 = rel ? Math.fround(curY + args[1]!) : args[1]!;
          const nx = rel ? Math.fround(curX + args[2]!) : args[2]!;
          const ny = rel ? Math.fround(curY + args[3]!) : args[3]!;
          if (
            !isWithinCoordBound(ax1) ||
            !isWithinCoordBound(ay1) ||
            !isWithinCoordBound(nx) ||
            !isWithinCoordBound(ny)
          ) {
            return { ok: false, reason: "coord_out_of_range" };
          }
          curX = nx;
          curY = ny;
          lastQuadCtrlX = ax1;
          lastQuadCtrlY = ay1;
          prevCmdWasQuad = true;
          prevCmdWasCubic = false;
          break;
        }
        case "T":
        case "t": {
          const rel = activeCmd === "t";
          const ax1 = prevCmdWasQuad ? Math.fround(Math.fround(2 * curX) - lastQuadCtrlX) : curX;
          const ay1 = prevCmdWasQuad ? Math.fround(Math.fround(2 * curY) - lastQuadCtrlY) : curY;
          const nx = rel ? Math.fround(curX + args[0]!) : args[0]!;
          const ny = rel ? Math.fround(curY + args[1]!) : args[1]!;
          if (
            !isWithinCoordBound(ax1) ||
            !isWithinCoordBound(ay1) ||
            !isWithinCoordBound(nx) ||
            !isWithinCoordBound(ny)
          ) {
            return { ok: false, reason: "coord_out_of_range" };
          }
          curX = nx;
          curY = ny;
          lastQuadCtrlX = ax1;
          lastQuadCtrlY = ay1;
          prevCmdWasQuad = true;
          prevCmdWasCubic = false;
          break;
        }
        case "A":
        case "a": {
          // Validate raw non-zero radius floor BEFORE coincident-endpoint short-circuit.
          const rawRx = Math.abs(rawArgs[0]!);
          const rawRy = Math.abs(rawArgs[1]!);
          if (
            (rawRx !== 0 && rawRx < UI_CANVAS_MIN_NONZERO_ARC_RADIUS) ||
            (rawRy !== 0 && rawRy < UI_CANVAS_MIN_NONZERO_ARC_RADIUS)
          ) {
            return { ok: false, reason: "arc_geometry_overflow" };
          }
          const rel = activeCmd === "a";
          const nx = rel ? Math.fround(curX + args[5]!) : args[5]!;
          const ny = rel ? Math.fround(curY + args[6]!) : args[6]!;
          if (!isWithinCoordBound(nx) || !isWithinCoordBound(ny)) {
            return { ok: false, reason: "coord_out_of_range" };
          }
          if (!isSafeSvgArcGeometry(curX, curY, args[0]!, args[1]!, args[2]!, args[3]!, args[4]!, nx, ny)) {
            return { ok: false, reason: "arc_geometry_overflow" };
          }
          curX = nx;
          curY = ny;
          prevCmdWasCubic = false;
          prevCmdWasQuad = false;
          break;
        }
      }

      if (firstTuple) {
        firstTuple = false;
        if (activeCmd === "M") activeCmd = "L";
        else if (activeCmd === "m") activeCmd = "l";
      }

      const after = skipCommaWsp(d, i);
      i = after.next;
      if (i >= len) {
        if (after.hadComma) return { ok: false, reason: "trailing_comma" };
        break;
      }
      if (canStartSvgNumber(d.charCodeAt(i))) {
        continue;
      }
      if (after.hadComma) return { ok: false, reason: "unexpected_comma" };
      break;
    }
  }

  return { ok: true, commandCount };
}

export function isValidCanvasWidth(value: unknown): value is number {
  return (
    typeof value === "number" && Number.isFinite(value) && value >= UI_CANVAS_MIN_WIDTH && value <= UI_CANVAS_MAX_WIDTH
  );
}

export function isValidCanvasHeight(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    value >= UI_CANVAS_MIN_HEIGHT &&
    value <= UI_CANVAS_MAX_HEIGHT
  );
}

export function isValidCanvasOpacity(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1;
}

export function isValidCanvasStrokeWidth(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    value >= UI_CANVAS_MIN_STROKE_WIDTH &&
    value <= UI_CANVAS_MAX_STROKE_WIDTH
  );
}

export function isValidCanvasDash(value: unknown): value is readonly number[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > UI_CANVAS_MAX_DASH_SEGMENTS) return false;
  for (const seg of value) {
    if (
      typeof seg !== "number" ||
      !Number.isFinite(seg) ||
      seg < UI_CANVAS_MIN_DASH_SEGMENT ||
      seg > UI_CANVAS_MAX_DASH_SEGMENT
    ) {
      return false;
    }
  }
  return true;
}

export function isValidCanvasFillRule(value: unknown): value is UiCanvasFillRule {
  return typeof value === "string" && CANVAS_FILL_RULES.has(value as UiCanvasFillRule);
}

export function isValidCanvasTextSize(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    value >= UI_CANVAS_MIN_TEXT_SIZE &&
    value <= UI_CANVAS_MAX_TEXT_SIZE
  );
}

export function isValidCanvasTextWeight(value: unknown): value is UiCanvasTextWeight {
  return typeof value === "number" && CANVAS_TEXT_WEIGHTS.has(value as UiCanvasTextWeight);
}

export function isValidCanvasTextAlign(value: unknown): value is UiCanvasTextAlign {
  return typeof value === "string" && CANVAS_TEXT_ALIGNS.has(value as UiCanvasTextAlign);
}

export function isValidCanvasTextBaseline(value: unknown): value is UiCanvasTextBaseline {
  return typeof value === "string" && CANVAS_TEXT_BASELINES.has(value as UiCanvasTextBaseline);
}

export function isValidCanvasTextMaxWidth(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    value >= UI_CANVAS_MIN_TEXT_MAX_WIDTH &&
    value <= UI_CANVAS_MAX_WIDTH
  );
}
