// Pure TS streaming fault-tolerant JSON repair, conservative partial UI block compiler,
// and incremental streaming fence precompiler for Suco Generative UI blocks.
// Acyclic module depending ONLY on `./types.ts`, `./primitives.ts`, `./eval.ts`, `./compile.ts`, and `./fence.ts`.
// Zero Node built-ins, zero DOM, zero dynamic code evaluation, zero backtracking regexes.

import { compileUiBlock } from "./compile.ts";
import { evaluateUiDocumentRender, evaluateUiSnapshotCondition } from "./eval.ts";
import { fingerprintUiFenceBody, scanMarkdownFences } from "./fence.ts";
import {
  hasForbiddenOwnKey,
  isForbiddenKey,
  isPlainObject,
  own,
  resolveUiColorSpec,
  resolveUiNumericValue,
  utf8ByteLength,
} from "./primitives.ts";
import {
  NODE_TYPES,
  SUPPORTED_BLOCK_TYPE,
  SUPPORTED_BLOCK_VERSION,
  UI_BLOCK_MAX_DEPTH,
  UI_BLOCK_MAX_NATIVE_BLOCKS_PER_MESSAGE,
  UI_BLOCK_MAX_RAW_BYTES,
  UI_CANVAS_MAX_COORD,
  UI_FENCE_LANGUAGE,
  type PrecompiledUiBlockEntry,
  type UiBlockNode,
  type UiCanvasPrimitive,
  type UiColorSpec,
  type UiDocumentRenderSnapshot,
  type UiNumericSpec,
  type UiPartialBlockCompileResult,
} from "./types.ts";

const MAX_JSON_REPAIR_DEPTH = 64;
const MAX_PARTIAL_COMPILE_ATTEMPTS = 16;

// Keys that gate visibility, disabled state, filtering, or interactive button actions must always fail closed.
const FAIL_CLOSED_NODE_KEYS: readonly string[] = ["visibleWhen", "disabledWhen", "filterByState", "action"];
const FAIL_CLOSED_NODE_KEY_SET = new Set(FAIL_CLOSED_NODE_KEYS);

const OPTIONAL_PRUNABLE_NODE_KEYS = new Set([
  "title",
  "subtitle",
  "delta",
  "tone",
  "variant",
  "color",
  "background",
  "valueText",
  "valueLabel",
  "description",
  "unit",
  "step",
  "height",
  "direction",
  "gap",
  "columns",
  "label",
  "detail",
  "line",
  "endLine",
  "max",
  "payloadKeys",
]);

type JsonPathSegment = string | number;

interface DroppedDanglingKeyMeta {
  readonly containerPath: readonly JsonPathSegment[];
  readonly key: string;
  readonly unclosedKey: boolean;
}

interface RepairMeta {
  readonly hasUnclosedContainer: boolean;
  readonly unclosedPath: readonly JsonPathSegment[];
  readonly droppedDanglingKey: DroppedDanglingKeyMeta | null;
  readonly truncatedStringPath: readonly JsonPathSegment[] | null;
  readonly truncatedLiteralPath: readonly JsonPathSegment[] | null;
  readonly sawForbiddenKey: boolean;
}

type RepairWithMetaResult =
  | { readonly ok: true; readonly value: unknown; readonly meta: RepairMeta }
  | { readonly ok: false; readonly sawForbiddenKey: boolean };

function isJsonWhitespace(code: number): boolean {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d;
}

function isAsciiDigit(code: number): boolean {
  return code >= 0x30 && code <= 0x39;
}

function isHexDigit(code: number): boolean {
  return (code >= 0x30 && code <= 0x39) || (code >= 0x41 && code <= 0x46) || (code >= 0x61 && code <= 0x66);
}

function pathsEqual(a: readonly JsonPathSegment[], b: readonly JsonPathSegment[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function isPathPrefix(prefix: readonly JsonPathSegment[], full: readonly JsonPathSegment[]): boolean {
  if (prefix.length > full.length) return false;
  for (let i = 0; i < prefix.length; i++) {
    if (prefix[i] !== full[i]) return false;
  }
  return true;
}

function isPathUnclosed(path: readonly JsonPathSegment[], meta: RepairMeta): boolean {
  return meta.hasUnclosedContainer && isPathPrefix(path, meta.unclosedPath);
}

function isFailClosedKeyName(key: string, unclosedKey: boolean): boolean {
  if (!unclosedKey) return FAIL_CLOSED_NODE_KEY_SET.has(key);
  if (key.length === 0) return false;
  for (const candidate of FAIL_CLOSED_NODE_KEYS) {
    if (candidate.startsWith(key)) return true;
  }
  return false;
}

function isVisibleWhenKeyName(key: string, unclosedKey: boolean): boolean {
  if (!unclosedKey) return key === "visibleWhen";
  return key.length > 0 && "visibleWhen".startsWith(key);
}

type StringScanResult =
  | { readonly ok: true; readonly closed: boolean; readonly slice: string; readonly next: number }
  | { readonly ok: false };

function scanJsonString(source: string, start: number): StringScanResult {
  const len = source.length;
  let i = start + 1;
  let pendingHighSurrogateStart = -1;

  while (i < len) {
    const ch = source.charCodeAt(i);
    if (ch === 0x22 /* " */) {
      return { ok: true, closed: true, slice: source.slice(start, i + 1), next: i + 1 };
    }
    if (ch < 0x20) {
      return { ok: false };
    }
    if (ch === 0x5c /* \ */) {
      const escStart = i;
      if (i + 1 >= len) {
        const cut = pendingHighSurrogateStart !== -1 ? pendingHighSurrogateStart : escStart;
        return { ok: true, closed: false, slice: `${source.slice(start, cut)}"`, next: len };
      }
      const esc = source.charCodeAt(i + 1);
      if (
        esc === 0x22 /* " */ ||
        esc === 0x5c /* \ */ ||
        esc === 0x2f /* / */ ||
        esc === 0x62 /* b */ ||
        esc === 0x66 /* f */ ||
        esc === 0x6e /* n */ ||
        esc === 0x72 /* r */ ||
        esc === 0x74 /* t */
      ) {
        pendingHighSurrogateStart = -1;
        i += 2;
      } else if (esc === 0x75 /* u */) {
        for (let k = 0; k < 4; k++) {
          if (i + 2 + k >= len) {
            const cut = pendingHighSurrogateStart !== -1 ? pendingHighSurrogateStart : escStart;
            return { ok: true, closed: false, slice: `${source.slice(start, cut)}"`, next: len };
          }
          if (!isHexDigit(source.charCodeAt(i + 2 + k))) {
            return { ok: false };
          }
        }
        const codeUnit = Number.parseInt(source.slice(i + 2, i + 6), 16);
        if (codeUnit >= 0xd800 && codeUnit <= 0xdbff) {
          pendingHighSurrogateStart = escStart;
        } else {
          pendingHighSurrogateStart = -1;
        }
        i += 6;
      } else {
        return { ok: false };
      }
    } else {
      if (ch >= 0xd800 && ch <= 0xdbff) {
        pendingHighSurrogateStart = i;
      } else {
        pendingHighSurrogateStart = -1;
      }
      i += 1;
    }
  }

  const cut = pendingHighSurrogateStart !== -1 ? pendingHighSurrogateStart : len;
  return { ok: true, closed: false, slice: `${source.slice(start, cut)}"`, next: len };
}

type NumberScanResult =
  | { readonly kind: "ok"; readonly slice: string; readonly next: number; readonly repaired: boolean }
  | { readonly kind: "drop_at_eof" }
  | { readonly kind: "invalid" };

function scanJsonNumber(source: string, start: number): NumberScanResult {
  const len = source.length;
  let i = start;
  if (source.charCodeAt(i) === 0x2d /* - */) {
    i += 1;
    if (i >= len) return { kind: "drop_at_eof" };
  }

  const c0 = source.charCodeAt(i);
  if (c0 === 0x30 /* 0 */) {
    i += 1;
    if (i < len && isAsciiDigit(source.charCodeAt(i))) return { kind: "invalid" };
  } else if (c0 >= 0x31 && c0 <= 0x39) {
    i += 1;
    while (i < len && isAsciiDigit(source.charCodeAt(i))) i += 1;
  } else {
    return { kind: "invalid" };
  }

  let validEnd = i;

  if (i < len && source.charCodeAt(i) === 0x2e /* . */) {
    i += 1;
    if (i >= len) return { kind: "ok", slice: source.slice(start, validEnd), next: len, repaired: true };
    let fracDigits = 0;
    while (i < len && isAsciiDigit(source.charCodeAt(i))) {
      i += 1;
      fracDigits += 1;
    }
    if (fracDigits === 0) return { kind: "invalid" };
    validEnd = i;
  }

  if (i < len && (source.charCodeAt(i) === 0x65 /* e */ || source.charCodeAt(i) === 0x45) /* E */) {
    i += 1;
    if (i >= len) return { kind: "ok", slice: source.slice(start, validEnd), next: len, repaired: true };
    if (source.charCodeAt(i) === 0x2b /* + */ || source.charCodeAt(i) === 0x2d /* - */) {
      i += 1;
      if (i >= len) return { kind: "ok", slice: source.slice(start, validEnd), next: len, repaired: true };
    }
    let expDigits = 0;
    while (i < len && isAsciiDigit(source.charCodeAt(i))) {
      i += 1;
      expDigits += 1;
    }
    if (expDigits === 0) return { kind: "invalid" };
    validEnd = i;
  }

  return { kind: "ok", slice: source.slice(start, validEnd), next: validEnd, repaired: false };
}

interface RepairFrame {
  readonly kind: "obj" | "arr";
  state: "start" | "after_value" | "after_comma" | "after_key" | "after_colon";
  checkpointCount: number;
  currentKey: string | undefined;
  nextIndex: number;
}

function decodeJsonKeySlice(slice: string): string | null {
  try {
    const parsed: unknown = JSON.parse(slice);
    return typeof parsed === "string" ? parsed : null;
  } catch {
    return null;
  }
}

function getContainerPath(stack: readonly RepairFrame[]): JsonPathSegment[] {
  const path: JsonPathSegment[] = [];
  for (let k = 0; k < stack.length - 1; k++) {
    const f = stack[k]!;
    if (f.kind === "obj") {
      if (f.currentKey !== undefined) path.push(f.currentKey);
    } else {
      path.push(f.nextIndex);
    }
  }
  return path;
}

function getPendingValuePath(stack: readonly RepairFrame[]): JsonPathSegment[] {
  if (stack.length === 0) return [];
  const path = getContainerPath(stack);
  const top = stack[stack.length - 1]!;
  if (top.kind === "obj") {
    if (top.currentKey !== undefined) path.push(top.currentKey);
  } else {
    path.push(top.nextIndex);
  }
  return path;
}

function repairPartialUiJsonWithMeta(partialRaw: string): RepairWithMetaResult {
  if (typeof partialRaw !== "string") return { ok: false, sawForbiddenKey: false };
  if (partialRaw.length === 0 || partialRaw.length > UI_BLOCK_MAX_RAW_BYTES)
    return { ok: false, sawForbiddenKey: false };
  if (utf8ByteLength(partialRaw) > UI_BLOCK_MAX_RAW_BYTES) return { ok: false, sawForbiddenKey: false };

  const len = partialRaw.length;
  const chunks: string[] = [];
  const stack: RepairFrame[] = [];
  let i = 0;
  let rootComplete = false;

  let hasUnclosedContainer = false;
  let unclosedPath: JsonPathSegment[] = [];
  let droppedDanglingKey: DroppedDanglingKeyMeta | null = null;
  let truncatedStringPath: JsonPathSegment[] | null = null;
  let truncatedLiteralPath: JsonPathSegment[] | null = null;
  let sawForbiddenKey = false;

  const closeOpenFrames = () => {
    if (stack.length > 0) {
      hasUnclosedContainer = true;
      unclosedPath = getContainerPath(stack);
    }
    for (let k = stack.length - 1; k >= 0; k--) {
      chunks.push(stack[k]!.kind === "obj" ? "}" : "]");
    }
    stack.length = 0;
  };

  const onValueComplete = () => {
    if (stack.length === 0) {
      rootComplete = true;
    } else {
      const parent = stack[stack.length - 1]!;
      parent.state = "after_value";
      parent.checkpointCount = chunks.length;
      if (parent.kind === "arr") {
        parent.nextIndex += 1;
      } else {
        parent.currentKey = undefined;
      }
    }
  };

  while (true) {
    while (i < len && isJsonWhitespace(partialRaw.charCodeAt(i))) i += 1;

    if (i >= len) {
      if (rootComplete && stack.length === 0) break;
      if (stack.length === 0) return { ok: false, sawForbiddenKey };
      const top = stack[stack.length - 1]!;
      if (top.kind === "obj" && (top.state === "after_key" || top.state === "after_colon")) {
        if (top.currentKey !== undefined) {
          droppedDanglingKey = {
            containerPath: getContainerPath(stack),
            key: top.currentKey,
            unclosedKey: false,
          };
        }
        chunks.length = top.checkpointCount;
      } else if (
        (top.kind === "obj" && top.state === "after_comma") ||
        (top.kind === "arr" && top.state === "after_comma")
      ) {
        chunks.length = top.checkpointCount;
      }
      closeOpenFrames();
      break;
    }

    if (rootComplete) return { ok: false, sawForbiddenKey };

    const ch = partialRaw.charCodeAt(i);
    const top = stack.length > 0 ? stack[stack.length - 1] : undefined;

    if (top !== undefined && top.kind === "obj" && (top.state === "start" || top.state === "after_comma")) {
      if (ch === 0x7d /* } */) {
        if (top.state === "after_comma") return { ok: false, sawForbiddenKey };
        chunks.push("}");
        i += 1;
        stack.pop();
        onValueComplete();
        continue;
      }
      if (ch === 0x22 /* " */) {
        const strRes = scanJsonString(partialRaw, i);
        if (!strRes.ok) return { ok: false, sawForbiddenKey };
        const decodedKey = decodeJsonKeySlice(strRes.slice);
        if (decodedKey === null) return { ok: false, sawForbiddenKey };
        if (isForbiddenKey(decodedKey)) {
          sawForbiddenKey = true;
        }
        if (!strRes.closed) {
          droppedDanglingKey = {
            containerPath: getContainerPath(stack),
            key: decodedKey,
            unclosedKey: true,
          };
          chunks.length = top.checkpointCount;
          closeOpenFrames();
          break;
        }
        chunks.push(strRes.slice);
        i = strRes.next;
        top.currentKey = decodedKey;
        top.state = "after_key";
        continue;
      }
      return { ok: false, sawForbiddenKey };
    }

    if (top !== undefined && top.kind === "obj" && top.state === "after_key") {
      if (ch !== 0x3a /* : */) return { ok: false, sawForbiddenKey };
      chunks.push(":");
      i += 1;
      top.state = "after_colon";
      continue;
    }

    if (top !== undefined && top.state === "after_value") {
      if (ch === 0x2c /* , */) {
        chunks.push(",");
        i += 1;
        top.state = "after_comma";
        continue;
      }
      if (top.kind === "obj" && ch === 0x7d /* } */) {
        chunks.push("}");
        i += 1;
        stack.pop();
        onValueComplete();
        continue;
      }
      if (top.kind === "arr" && ch === 0x5d /* ] */) {
        chunks.push("]");
        i += 1;
        stack.pop();
        onValueComplete();
        continue;
      }
      return { ok: false, sawForbiddenKey };
    }

    // Expecting a JSON value (root, array element, or object property value).
    if (top !== undefined && top.kind === "arr" && top.state === "start" && ch === 0x5d /* ] */) {
      chunks.push("]");
      i += 1;
      stack.pop();
      onValueComplete();
      continue;
    }

    if (ch === 0x7b /* { */) {
      if (stack.length >= MAX_JSON_REPAIR_DEPTH) return { ok: false, sawForbiddenKey };
      chunks.push("{");
      i += 1;
      stack.push({ kind: "obj", state: "start", checkpointCount: chunks.length, currentKey: undefined, nextIndex: 0 });
      continue;
    }

    if (ch === 0x5b /* [ */) {
      if (stack.length >= MAX_JSON_REPAIR_DEPTH) return { ok: false, sawForbiddenKey };
      chunks.push("[");
      i += 1;
      stack.push({ kind: "arr", state: "start", checkpointCount: chunks.length, currentKey: undefined, nextIndex: 0 });
      continue;
    }

    if (ch === 0x22 /* " */) {
      const strRes = scanJsonString(partialRaw, i);
      if (!strRes.ok) return { ok: false, sawForbiddenKey };
      if (!strRes.closed) {
        truncatedStringPath = getPendingValuePath(stack);
      }
      chunks.push(strRes.slice);
      i = strRes.next;
      onValueComplete();
      continue;
    }

    if (ch === 0x74 /* t */ || ch === 0x66 /* f */ || ch === 0x6e /* n */) {
      const word = ch === 0x74 ? "true" : ch === 0x66 ? "false" : "null";
      let k = 0;
      while (k < word.length && i + k < len && partialRaw.charCodeAt(i + k) === word.charCodeAt(k)) {
        k += 1;
      }
      if (k === word.length) {
        chunks.push(word);
        i += word.length;
        onValueComplete();
        continue;
      }
      if (i + k === len) {
        truncatedLiteralPath = getPendingValuePath(stack);
        chunks.push(word);
        i = len;
        onValueComplete();
        continue;
      }
      return { ok: false, sawForbiddenKey };
    }

    if (ch === 0x2d /* - */ || isAsciiDigit(ch)) {
      const numRes = scanJsonNumber(partialRaw, i);
      if (numRes.kind === "invalid") return { ok: false, sawForbiddenKey };
      if (numRes.kind === "drop_at_eof") {
        if (top === undefined) return { ok: false, sawForbiddenKey };
        if (top.kind === "obj" && top.currentKey !== undefined) {
          droppedDanglingKey = {
            containerPath: getContainerPath(stack),
            key: top.currentKey,
            unclosedKey: false,
          };
        }
        chunks.length = top.checkpointCount;
        closeOpenFrames();
        break;
      }
      if (numRes.repaired) {
        truncatedLiteralPath = getPendingValuePath(stack);
      }
      chunks.push(numRes.slice);
      i = numRes.next;
      onValueComplete();
      continue;
    }

    return { ok: false, sawForbiddenKey };
  }

  try {
    const value: unknown = JSON.parse(chunks.join(""));
    return {
      ok: true,
      value,
      meta: {
        hasUnclosedContainer,
        unclosedPath,
        droppedDanglingKey,
        truncatedStringPath,
        truncatedLiteralPath,
        sawForbiddenKey,
      },
    };
  } catch {
    return { ok: false, sawForbiddenKey };
  }
}

/**
 * Single-pass O(N) fault-tolerant JSON closer bounded by `UI_BLOCK_MAX_RAW_BYTES` and stack depth `<= 64`.
 * Safely closes unclosed strings/trailing escapes, trailing commas, dangling property names/colons,
 * truncated literals (`tru`/`fal`/`nul`/`-`/`12.`/`1e+`), and unclosed `{`/`[` at EOF without altering valid JSON.
 */
export function repairPartialUiJson(
  partialRaw: string,
): { readonly ok: true; readonly value: unknown } | { readonly ok: false } {
  const res = repairPartialUiJsonWithMeta(partialRaw);
  return res.ok ? { ok: true, value: res.value } : { ok: false };
}

// ---------- Conservative Frontier Partial Tree Pruning & Initial Visibility Check ----------

function hasForbiddenOwnKeyDeep(value: unknown, depth = 0): boolean {
  if (depth > MAX_JSON_REPAIR_DEPTH || typeof value !== "object" || value === null) return false;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      if (hasForbiddenOwnKeyDeep(value[i], depth + 1)) return true;
    }
    return false;
  }
  if (!isPlainObject(value)) return false;
  if (hasForbiddenOwnKey(value)) return true;
  for (const key of Object.keys(value)) {
    if (hasForbiddenOwnKeyDeep(value[key], depth + 1)) return true;
  }
  return false;
}

function hasUnclosedTemplatePlaceholder(value: string): boolean {
  const open = value.lastIndexOf("{{");
  if (open === -1) return false;
  return value.indexOf("}}", open + 2) === -1;
}

function hasFrontierUnclosedTemplate(value: unknown, depth = 0): boolean {
  if (depth > 8) return false;
  if (typeof value === "string") return hasUnclosedTemplatePlaceholder(value);
  if (Array.isArray(value)) {
    if (value.length === 0) return false;
    return hasFrontierUnclosedTemplate(value[value.length - 1], depth + 1);
  }
  if (isPlainObject(value)) {
    const keys = Object.keys(value);
    if (keys.length === 0) return false;
    return hasFrontierUnclosedTemplate(value[keys[keys.length - 1]!], depth + 1);
  }
  return false;
}

function isNonEmptyString(value: unknown): boolean {
  return typeof value === "string" && value.trim() !== "";
}

function renderTemplateText(value: string | undefined, snap: UiDocumentRenderSnapshot): string {
  if (value === undefined) return "";
  return value.includes("{{") ? (snap.templates.get(value) ?? "") : value;
}

function resolveCanvasGeomNum(
  spec: UiNumericSpec,
  snap: UiDocumentRenderSnapshot,
  bound: "any" | "nonNegative" | "positive" = "any",
): number | undefined {
  const value = resolveUiNumericValue(spec, snap);
  if (value === undefined || !Number.isFinite(value) || Math.abs(value) > UI_CANVAS_MAX_COORD) return undefined;
  if (bound === "nonNegative" && value < 0) return undefined;
  if (bound === "positive" && value <= 0) return undefined;
  return value;
}

function isVisibleCanvasColor(spec: UiColorSpec | undefined, snap: UiDocumentRenderSnapshot): boolean {
  if (spec === undefined) return false;
  const resolved = resolveUiColorSpec(spec, snap);
  return resolved !== undefined && resolved.trim().toLowerCase() !== "transparent";
}

function hasResolvedCanvasPaint(
  fill: UiColorSpec | undefined,
  stroke: UiColorSpec | undefined,
  snap: UiDocumentRenderSnapshot,
): boolean {
  return isVisibleCanvasColor(fill, snap) || isVisibleCanvasColor(stroke, snap);
}

function isCanvasPrimitiveInitiallyVisible(prim: UiCanvasPrimitive, snap: UiDocumentRenderSnapshot): boolean {
  if (!evaluateUiSnapshotCondition(prim.visibleWhen, snap, "visible")) return false;
  if (prim.opacity !== undefined && prim.opacity <= 0) return false;

  switch (prim.kind) {
    case "rect":
      return (
        resolveCanvasGeomNum(prim.x, snap) !== undefined &&
        resolveCanvasGeomNum(prim.y, snap) !== undefined &&
        resolveCanvasGeomNum(prim.width, snap, "positive") !== undefined &&
        resolveCanvasGeomNum(prim.height, snap, "positive") !== undefined &&
        (prim.radius === undefined || resolveCanvasGeomNum(prim.radius, snap, "nonNegative") !== undefined) &&
        hasResolvedCanvasPaint(prim.fill, prim.stroke, snap)
      );
    case "circle":
      return (
        resolveCanvasGeomNum(prim.cx, snap) !== undefined &&
        resolveCanvasGeomNum(prim.cy, snap) !== undefined &&
        resolveCanvasGeomNum(prim.r, snap, "positive") !== undefined &&
        hasResolvedCanvasPaint(prim.fill, prim.stroke, snap)
      );
    case "ellipse":
      return (
        resolveCanvasGeomNum(prim.cx, snap) !== undefined &&
        resolveCanvasGeomNum(prim.cy, snap) !== undefined &&
        resolveCanvasGeomNum(prim.rx, snap, "positive") !== undefined &&
        resolveCanvasGeomNum(prim.ry, snap, "positive") !== undefined &&
        (prim.rotation === undefined || resolveCanvasGeomNum(prim.rotation, snap) !== undefined) &&
        hasResolvedCanvasPaint(prim.fill, prim.stroke, snap)
      );
    case "line":
      return (
        resolveCanvasGeomNum(prim.x1, snap) !== undefined &&
        resolveCanvasGeomNum(prim.y1, snap) !== undefined &&
        resolveCanvasGeomNum(prim.x2, snap) !== undefined &&
        resolveCanvasGeomNum(prim.y2, snap) !== undefined &&
        isVisibleCanvasColor(prim.stroke, snap)
      );
    case "polyline":
    case "polygon":
      return (
        prim.points.every(
          (pt) => resolveCanvasGeomNum(pt.x, snap) !== undefined && resolveCanvasGeomNum(pt.y, snap) !== undefined,
        ) && hasResolvedCanvasPaint(prim.fill, prim.stroke, snap)
      );
    case "path":
      return hasResolvedCanvasPaint(prim.fill, prim.stroke, snap);
    case "arc":
      return (
        resolveCanvasGeomNum(prim.cx, snap) !== undefined &&
        resolveCanvasGeomNum(prim.cy, snap) !== undefined &&
        resolveCanvasGeomNum(prim.r, snap, "positive") !== undefined &&
        resolveCanvasGeomNum(prim.startAngle, snap) !== undefined &&
        resolveCanvasGeomNum(prim.endAngle, snap) !== undefined &&
        hasResolvedCanvasPaint(prim.fill, prim.stroke, snap)
      );
    case "text":
      return (
        resolveCanvasGeomNum(prim.x, snap) !== undefined &&
        resolveCanvasGeomNum(prim.y, snap) !== undefined &&
        renderTemplateText(prim.content, snap).trim() !== "" &&
        (prim.color === undefined || isVisibleCanvasColor(prim.color, snap))
      );
    default: {
      const exhaustive: never = prim;
      return exhaustive;
    }
  }
}

/** Verifies the compiled tree renders at least one initially visible non-empty node/primitive under `initialState`. */
function hasInitialVisibleContent(node: UiBlockNode, snap: UiDocumentRenderSnapshot): boolean {
  if (!evaluateUiSnapshotCondition(node.visibleWhen, snap, "visible")) return false;
  switch (node.type) {
    case "stack":
    case "grid":
      return node.children.some((child) => hasInitialVisibleContent(child, snap));
    case "box": {
      const hasVisualStyle = node.style?.background !== undefined || node.style?.borderColor !== undefined;
      return hasVisualStyle || node.children.some((child) => hasInitialVisibleContent(child, snap));
    }
    case "card": {
      const titleVisible = node.title !== undefined && renderTemplateText(node.title, snap).trim() !== "";
      return titleVisible || node.children.some((child) => hasInitialVisibleContent(child, snap));
    }
    case "tabs": {
      const rawActive = Object.hasOwn(snap.scope, node.stateKey) ? snap.scope[node.stateKey] : undefined;
      const active =
        (typeof rawActive === "string" ? node.items.find((item) => item.id === rawActive) : undefined) ?? node.items[0];
      return active !== undefined && active.children.some((child) => hasInitialVisibleContent(child, snap));
    }
    case "text":
      return renderTemplateText(node.content, snap).trim() !== "";
    case "metric":
      return renderTemplateText(node.value, snap).trim() !== "";
    case "canvas": {
      const titleVisible = node.title !== undefined && renderTemplateText(node.title, snap).trim() !== "";
      return titleVisible || node.primitives.some((prim) => isCanvasPrimitiveInitiallyVisible(prim, snap));
    }
    case "divider":
    case "callout":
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
      return true;
    default: {
      const exhaustive: never = node;
      return exhaustive;
    }
  }
}

function isEmptyRawContainerNode(node: Record<string, unknown>): boolean {
  const type = own(node, "type");
  if (type === "stack" || type === "grid") {
    const children = own(node, "children");
    return !Array.isArray(children) || children.length === 0;
  }
  if (type === "card") {
    const children = own(node, "children");
    return (!Array.isArray(children) || children.length === 0) && !isNonEmptyString(own(node, "title"));
  }
  if (type === "box") {
    const children = own(node, "children");
    const style = own(node, "style");
    const hasVisualStyle =
      isPlainObject(style) && (own(style, "background") !== undefined || own(style, "borderColor") !== undefined);
    return (!Array.isArray(children) || children.length === 0) && !hasVisualStyle;
  }
  return false;
}

function omitKey(obj: Record<string, unknown>, keyToDrop: string): Record<string, unknown> {
  const next: Record<string, unknown> = {};
  for (const k of Object.keys(obj)) {
    if (k !== keyToDrop) next[k] = obj[k];
  }
  return next;
}

function replaceLastElement<T>(arr: readonly T[], replacement: T | null): T[] {
  if (arr.length === 0) return [];
  const head = arr.slice(0, arr.length - 1);
  if (replacement !== null) head.push(replacement);
  return head;
}

function isPropertyTruncatedOrUnclosed(propPath: readonly JsonPathSegment[], meta: RepairMeta): boolean {
  if (isPathUnclosed(propPath, meta)) return true;
  if (meta.truncatedStringPath !== null && isPathPrefix(propPath, meta.truncatedStringPath)) return true;
  if (meta.truncatedLiteralPath !== null && isPathPrefix(propPath, meta.truncatedLiteralPath)) return true;
  return false;
}

interface FrontierBlockStatus {
  readonly blocked: boolean;
  readonly securityRevoke: boolean;
}

function checkFrontierNodeBlockedByMeta(
  nodePath: readonly JsonPathSegment[],
  node: Record<string, unknown>,
  meta: RepairMeta,
): FrontierBlockStatus {
  // 1. Dangling fail-closed key dropped on this node (`visibleWhen`, `disabledWhen`, `filterByState`, `action`).
  if (meta.droppedDanglingKey !== null) {
    if (
      pathsEqual(meta.droppedDanglingKey.containerPath, nodePath) &&
      isFailClosedKeyName(meta.droppedDanglingKey.key, meta.droppedDanglingKey.unclosedKey)
    ) {
      return { blocked: true, securityRevoke: true };
    }
  }

  // 2. Any fail-closed nested object (`visibleWhen`, `disabledWhen`, `filterByState`, `action`) still unclosed at EOF.
  for (const key of FAIL_CLOSED_NODE_KEYS) {
    if (isPathUnclosed([...nodePath, key], meta)) {
      return { blocked: true, securityRevoke: true };
    }
  }

  // 3. `fileRef.path` auto-closed mid-string at EOF: never expose a truncated path.
  if (
    own(node, "type") === "fileRef" &&
    meta.truncatedStringPath !== null &&
    pathsEqual(meta.truncatedStringPath, [...nodePath, "path"])
  ) {
    return { blocked: true, securityRevoke: true };
  }

  return { blocked: false, securityRevoke: false };
}

type CanvasPrimitiveBlockKind = "none" | "syntax" | "security_revoke";

function classifyCanvasPrimitiveBlock(
  primPath: readonly JsonPathSegment[],
  prim: unknown,
  meta: RepairMeta,
): CanvasPrimitiveBlockKind {
  if (!isPlainObject(prim)) return "syntax";
  if (hasForbiddenOwnKey(prim)) return "security_revoke";
  if (
    meta.droppedDanglingKey !== null &&
    pathsEqual(meta.droppedDanglingKey.containerPath, primPath) &&
    isVisibleWhenKeyName(meta.droppedDanglingKey.key, meta.droppedDanglingKey.unclosedKey)
  ) {
    return "security_revoke";
  }
  if (isPathUnclosed([...primPath, "visibleWhen"], meta)) {
    return "security_revoke";
  }
  const keys = Object.keys(prim);
  if (keys.length > 0 && keys[keys.length - 1] === "visibleWhen" && hasFrontierUnclosedTemplate(prim.visibleWhen)) {
    return "security_revoke";
  }
  if (
    own(prim, "kind") === "path" &&
    meta.truncatedStringPath !== null &&
    pathsEqual(meta.truncatedStringPath, [...primPath, "d"])
  ) {
    return "syntax";
  }
  return hasFrontierUnclosedTemplate(prim) ? "syntax" : "none";
}

interface FrontierGenerationContext {
  securityRevoke: boolean;
}

/**
 * Generates ordered, conservative frontier-only pruned variants of a single raw node along its rightmost
 * active streaming path (most-preserved first). Never alters completed non-trailing siblings or closed `style`.
 */
function generateFrontierNodeVariants(
  raw: unknown,
  nodePath: readonly JsonPathSegment[],
  depth: number,
  meta: RepairMeta,
  genCtx: FrontierGenerationContext,
): Record<string, unknown>[] {
  if (depth > UI_BLOCK_MAX_DEPTH + 1) return [];
  if (!isPlainObject(raw) || hasForbiddenOwnKey(raw)) return [];
  const type = own(raw, "type");
  if (typeof type !== "string" || !NODE_TYPES.has(type)) return [];

  const blockStatus = checkFrontierNodeBlockedByMeta(nodePath, raw, meta);
  if (blockStatus.blocked) {
    if (blockStatus.securityRevoke) genCtx.securityRevoke = true;
    return [];
  }

  const keys = Object.keys(raw);
  if (keys.length === 0) return [];
  const lastKey = keys[keys.length - 1]!;
  const lastPropPath: readonly JsonPathSegment[] = [...nodePath, lastKey];

  // Fail closed when a visibility/disabled/filter/action guard at the frontier is incomplete or has an unclosed template.
  if (FAIL_CLOSED_NODE_KEY_SET.has(lastKey)) {
    if (hasFrontierUnclosedTemplate(raw[lastKey])) {
      genCtx.securityRevoke = true;
      return [];
    }
    return [raw];
  }

  const variants: Record<string, unknown>[] = [];
  const pushUnique = (candidate: Record<string, unknown>) => {
    if (!isEmptyRawContainerNode(candidate)) {
      variants.push(candidate);
    }
  };

  // 1. Container nodes: recurse ONLY into the trailing child / trailing tab item.
  if (type === "stack" || type === "grid" || type === "box" || type === "card") {
    const children = own(raw, "children");
    if (lastKey === "children" && Array.isArray(children) && children.length > 0 && isPathUnclosed(nodePath, meta)) {
      const lastIdx = children.length - 1;
      const lastChild = children[lastIdx];
      const childPath: readonly JsonPathSegment[] = [...nodePath, "children", lastIdx];
      const childGenCtx: FrontierGenerationContext = { securityRevoke: false };
      const childVariants = generateFrontierNodeVariants(lastChild, childPath, depth + 1, meta, childGenCtx);
      for (const cv of childVariants) {
        pushUnique({ ...raw, children: replaceLastElement(children, cv) });
      }
      // Allow dropping ONLY an unclosed/incomplete trailing child (never drop a completed child when container is closed).
      if (isPathUnclosed([...nodePath, "children"], meta)) {
        pushUnique({ ...raw, children: children.slice(0, lastIdx) });
      }
      if (variants.length === 0 && childGenCtx.securityRevoke) {
        genCtx.securityRevoke = true;
      }
      return variants;
    }
    if (lastKey === "style" && isPlainObject(raw.style)) {
      addStyleTrimVariants(raw, nodePath, meta, pushUnique, genCtx);
      return variants;
    }
    if (!hasFrontierUnclosedTemplate(raw)) pushUnique(raw);
    if (OPTIONAL_PRUNABLE_NODE_KEYS.has(lastKey) && isPropertyTruncatedOrUnclosed(lastPropPath, meta)) {
      const trimmed = omitKey(raw, lastKey);
      if (!hasFrontierUnclosedTemplate(trimmed)) pushUnique(trimmed);
    }
    return variants;
  }

  if (type === "tabs") {
    const items = own(raw, "items");
    if (lastKey === "items" && Array.isArray(items) && items.length > 0 && isPathUnclosed(nodePath, meta)) {
      const lastIdx = items.length - 1;
      const lastItem = items[lastIdx];
      const itemPath: readonly JsonPathSegment[] = [...nodePath, "items", lastIdx];
      if (isPlainObject(lastItem) && !hasForbiddenOwnKey(lastItem)) {
        const itemKeys = Object.keys(lastItem);
        const lastItemKey = itemKeys[itemKeys.length - 1];
        const tabChildren = own(lastItem, "children");
        if (lastItemKey === "children" && Array.isArray(tabChildren) && tabChildren.length > 0) {
          const lastChildIdx = tabChildren.length - 1;
          const lastChild = tabChildren[lastChildIdx];
          const childGenCtx: FrontierGenerationContext = { securityRevoke: false };
          for (const cv of generateFrontierNodeVariants(
            lastChild,
            [...itemPath, "children", lastChildIdx],
            depth + 1,
            meta,
            childGenCtx,
          )) {
            const nextTab = { ...lastItem, children: replaceLastElement(tabChildren, cv) };
            pushUnique({ ...raw, items: replaceLastElement(items, nextTab) });
          }
          if (tabChildren.length > 1 && isPathUnclosed([...itemPath, "children"], meta)) {
            const nextTab = { ...lastItem, children: tabChildren.slice(0, lastChildIdx) };
            pushUnique({ ...raw, items: replaceLastElement(items, nextTab) });
          }
          if (variants.length === 0 && childGenCtx.securityRevoke) {
            genCtx.securityRevoke = true;
          }
        } else if (Array.isArray(tabChildren) && tabChildren.length > 0 && !hasFrontierUnclosedTemplate(lastItem)) {
          pushUnique(raw);
        }
      }
      if (items.length > 1 && isPathUnclosed([...nodePath, "items"], meta)) {
        pushUnique({ ...raw, items: items.slice(0, lastIdx) });
      }
      return variants;
    }
    if (!hasFrontierUnclosedTemplate(raw)) pushUnique(raw);
    return variants;
  }

  // 2. Collection leaf nodes: prune ONLY the single trailing array entry when incomplete.
  if (type === "table") {
    const columns = own(raw, "columns");
    const rows = own(raw, "rows");
    if (!Array.isArray(columns) || columns.length === 0 || !Array.isArray(rows)) return [];
    if (lastKey === "rows" && rows.length > 0 && isPathUnclosed([...nodePath, "rows"], meta)) {
      const lastRow = rows[rows.length - 1];
      const rowLooksComplete =
        Array.isArray(lastRow) && lastRow.length === columns.length && !hasFrontierUnclosedTemplate(lastRow);
      if (rowLooksComplete) {
        pushUnique(raw);
      }
      if (rows.length > 1) {
        pushUnique({ ...raw, rows: rows.slice(0, rows.length - 1) });
      }
      return variants;
    }
    if (!hasFrontierUnclosedTemplate(raw)) pushUnique(raw);
    return variants;
  }

  if (type === "taskList") {
    const items = own(raw, "items");
    if (
      lastKey === "items" &&
      Array.isArray(items) &&
      items.length > 0 &&
      isPathUnclosed([...nodePath, "items"], meta)
    ) {
      if (!hasFrontierUnclosedTemplate(items[items.length - 1])) pushUnique(raw);
      if (items.length > 1) pushUnique({ ...raw, items: items.slice(0, items.length - 1) });
      return variants;
    }
    if (!hasFrontierUnclosedTemplate(raw)) pushUnique(raw);
    return variants;
  }

  if (type === "choice" || type === "radioGroup") {
    const options = own(raw, "options");
    if (
      lastKey === "options" &&
      Array.isArray(options) &&
      options.length > 0 &&
      isPathUnclosed([...nodePath, "options"], meta)
    ) {
      if (!hasFrontierUnclosedTemplate(options[options.length - 1])) pushUnique(raw);
      if (options.length > 1) pushUnique({ ...raw, options: options.slice(0, options.length - 1) });
      return variants;
    }
    if (!hasFrontierUnclosedTemplate(raw)) pushUnique(raw);
    return variants;
  }

  if (type === "canvas") {
    const primitives = own(raw, "primitives");
    if (
      lastKey === "primitives" &&
      Array.isArray(primitives) &&
      primitives.length > 0 &&
      isPathUnclosed([...nodePath, "primitives"], meta)
    ) {
      const lastIdx = primitives.length - 1;
      const lastPrim = primitives[lastIdx];
      const primPath: readonly JsonPathSegment[] = [...nodePath, "primitives", lastIdx];
      const primBlock = classifyCanvasPrimitiveBlock(primPath, lastPrim, meta);
      if (primBlock === "none") {
        pushUnique(raw);
      } else if (primBlock === "security_revoke") {
        genCtx.securityRevoke = true;
      }
      if (primitives.length > 1) {
        pushUnique({ ...raw, primitives: primitives.slice(0, lastIdx) });
      }
      return variants;
    }
    if (!hasFrontierUnclosedTemplate(raw)) pushUnique(raw);
    return variants;
  }

  if (type === "flowchart") {
    const nodes = own(raw, "nodes");
    const edges = own(raw, "edges");
    if (
      lastKey === "edges" &&
      Array.isArray(edges) &&
      edges.length > 0 &&
      isPathUnclosed([...nodePath, "edges"], meta)
    ) {
      if (!hasFrontierUnclosedTemplate(edges[edges.length - 1])) pushUnique(raw);
      pushUnique({ ...raw, edges: edges.slice(0, edges.length - 1) });
      return variants;
    }
    if (
      lastKey === "nodes" &&
      Array.isArray(nodes) &&
      nodes.length > 0 &&
      isPathUnclosed([...nodePath, "nodes"], meta)
    ) {
      if (!hasFrontierUnclosedTemplate(nodes[nodes.length - 1])) pushUnique(raw);
      if (nodes.length > 1) pushUnique({ ...raw, nodes: nodes.slice(0, nodes.length - 1) });
      return variants;
    }
    if (!hasFrontierUnclosedTemplate(raw)) pushUnique(raw);
    return variants;
  }

  if (type === "chart") {
    const kind = own(raw, "kind");
    if (kind === "sankey") {
      const links = own(raw, "links");
      if (
        lastKey === "links" &&
        Array.isArray(links) &&
        links.length > 0 &&
        isPathUnclosed([...nodePath, "links"], meta)
      ) {
        if (!hasFrontierUnclosedTemplate(links[links.length - 1])) pushUnique(raw);
        if (links.length > 1) pushUnique({ ...raw, links: links.slice(0, links.length - 1) });
        return variants;
      }
    } else if (kind === "treemap") {
      const items = own(raw, "items");
      if (
        lastKey === "items" &&
        Array.isArray(items) &&
        items.length > 0 &&
        isPathUnclosed([...nodePath, "items"], meta)
      ) {
        if (!hasFrontierUnclosedTemplate(items[items.length - 1])) pushUnique(raw);
        if (items.length > 1) pushUnique({ ...raw, items: items.slice(0, items.length - 1) });
        return variants;
      }
    } else if (kind !== "arc") {
      const data = own(raw, "data");
      if (lastKey === "data" && Array.isArray(data) && data.length > 0 && isPathUnclosed([...nodePath, "data"], meta)) {
        if (!hasFrontierUnclosedTemplate(data[data.length - 1])) pushUnique(raw);
        if (data.length > 1) pushUnique({ ...raw, data: data.slice(0, data.length - 1) });
        return variants;
      }
    }
    if (!hasFrontierUnclosedTemplate(raw)) pushUnique(raw);
    return variants;
  }

  // 3. Atomic leaf nodes (`text`, `metric`, `callout`, `badge`, `progress`, `divider`, `toggle`, `slider`, `button`, `fileRef`).
  if (type === "text") {
    const c = own(raw, "content") ?? own(raw, "text");
    if (!isNonEmptyString(c)) return [];
  } else if (type === "metric") {
    const v = own(raw, "value");
    if (typeof v === "string" && v.trim() === "") return [];
  }

  if (lastKey === "style" && isPlainObject(raw.style)) {
    addStyleTrimVariants(raw, nodePath, meta, pushUnique, genCtx);
    return variants;
  }

  if (!hasFrontierUnclosedTemplate(raw)) {
    pushUnique(raw);
  }
  if (OPTIONAL_PRUNABLE_NODE_KEYS.has(lastKey) && isPropertyTruncatedOrUnclosed(lastPropPath, meta)) {
    const trimmed = omitKey(raw, lastKey);
    if (!hasFrontierUnclosedTemplate(trimmed)) {
      pushUnique(trimmed);
    }
  }
  return variants;
}

/**
 * Only trims the last unfinished property of an UNCLOSED `style` object; NEVER strips a closed `style`
 * (e.g. `opacity: 0` failing `invisible_interactive_container`) or any `style` containing forbidden keys.
 */
function addStyleTrimVariants(
  raw: Record<string, unknown>,
  nodePath: readonly JsonPathSegment[],
  meta: RepairMeta,
  pushUnique: (candidate: Record<string, unknown>) => void,
  genCtx: FrontierGenerationContext,
): void {
  const style = raw.style as Record<string, unknown>;
  if (hasForbiddenOwnKey(style)) {
    genCtx.securityRevoke = true;
    return;
  }

  const stylePath: readonly JsonPathSegment[] = [...nodePath, "style"];
  const styleIsUnclosed = isPathUnclosed(stylePath, meta);

  // If a dangling `opacity` key was rolled back inside `style`, fail closed until its value arrives.
  if (
    meta.droppedDanglingKey !== null &&
    pathsEqual(meta.droppedDanglingKey.containerPath, stylePath) &&
    (meta.droppedDanglingKey.unclosedKey
      ? meta.droppedDanglingKey.key.length > 0 && "opacity".startsWith(meta.droppedDanglingKey.key)
      : meta.droppedDanglingKey.key === "opacity")
  ) {
    genCtx.securityRevoke = true;
    return;
  }

  if (!hasFrontierUnclosedTemplate(style)) {
    pushUnique(raw);
  }

  if (!styleIsUnclosed) {
    // Closed `style` must never be trimmed or stripped on validation failure.
    genCtx.securityRevoke = true;
    return;
  }

  const styleKeys = Object.keys(style);
  if (styleKeys.length === 0) return;

  const lastStyleKey = styleKeys[styleKeys.length - 1]!;
  if (lastStyleKey === "opacity") {
    // Never strip `opacity` to avoid clickjacking bypasses; wait until the full number finishes streaming.
    genCtx.securityRevoke = true;
    return;
  }

  const lastStylePropPath: readonly JsonPathSegment[] = [...stylePath, lastStyleKey];
  if (isPropertyTruncatedOrUnclosed(lastStylePropPath, meta) || hasFrontierUnclosedTemplate(style[lastStyleKey])) {
    const trimmedStyle = omitKey(style, lastStyleKey);
    if (Object.keys(trimmedStyle).length > 0) {
      if (!hasFrontierUnclosedTemplate(trimmedStyle)) {
        pushUnique({ ...raw, style: trimmedStyle });
      }
    } else {
      const withoutStyle = omitKey(raw, "style");
      if (!hasFrontierUnclosedTemplate(withoutStyle)) {
        pushUnique(withoutStyle);
      }
    }
  }
}

interface CandidateBuildResult {
  readonly candidates: readonly Record<string, unknown>[];
  readonly securityRevoke: boolean;
}

function buildPartialDocCandidates(repairedObj: Record<string, unknown>, meta: RepairMeta): CandidateBuildResult {
  const rawType = own(repairedObj, "type");
  const hasPayload = Object.hasOwn(repairedObj, "payload");
  const isEnvelope =
    hasPayload || (typeof rawType === "string" && !NODE_TYPES.has(rawType) && rawType !== SUPPORTED_BLOCK_TYPE);

  let docObj: Record<string, unknown>;
  let docPrefix: readonly JsonPathSegment[];
  let wrapAsEnvelope = false;
  let outerFallback: unknown;

  if (isEnvelope) {
    if (rawType !== SUPPORTED_BLOCK_TYPE) return { candidates: [], securityRevoke: false };
    const envVersion = own(repairedObj, "version");
    if (envVersion !== SUPPORTED_BLOCK_VERSION) return { candidates: [], securityRevoke: false };
    const payload = own(repairedObj, "payload");
    if (!isPlainObject(payload) || hasForbiddenOwnKey(payload)) return { candidates: [], securityRevoke: false };
    docObj = payload;
    docPrefix = ["payload"];
    wrapAsEnvelope = true;
    outerFallback = own(repairedObj, "fallbackText");
  } else {
    docObj = repairedObj;
    docPrefix = [];
  }

  const docVersion = own(docObj, "version");
  if (docVersion !== undefined && docVersion !== SUPPORTED_BLOCK_VERSION) {
    return { candidates: [], securityRevoke: false };
  }

  const isBareRoot =
    !Object.hasOwn(docObj, "root") &&
    typeof own(docObj, "type") === "string" &&
    NODE_TYPES.has(own(docObj, "type") as string) &&
    !Object.hasOwn(docObj, "initialState") &&
    !Object.hasOwn(docObj, "computed");

  if (!isBareRoot && !Object.hasOwn(docObj, "root")) {
    return { candidates: [], securityRevoke: false };
  }

  const title = !isBareRoot && isNonEmptyString(own(docObj, "title")) ? (own(docObj, "title") as string) : undefined;
  const fallbackFill = title ?? "…";

  const wrapCandidate = (
    baseDoc: Record<string, unknown>,
    rootNode: Record<string, unknown>,
  ): Record<string, unknown> => {
    if (isBareRoot) {
      if (!wrapAsEnvelope) return rootNode;
      const fb = isNonEmptyString(outerFallback) ? (outerFallback as string) : fallbackFill;
      return {
        type: SUPPORTED_BLOCK_TYPE,
        version: SUPPORTED_BLOCK_VERSION,
        payload: rootNode,
        fallbackText: fb,
      };
    }
    const existingFb = own(baseDoc, "fallbackText");
    const docWithFallback: Record<string, unknown> = {
      ...baseDoc,
      root: rootNode,
      fallbackText:
        isNonEmptyString(existingFb) && !hasUnclosedTemplatePlaceholder(existingFb as string)
          ? existingFb
          : fallbackFill,
    };
    if (!wrapAsEnvelope) return docWithFallback;
    const envFb =
      isNonEmptyString(outerFallback) && !hasUnclosedTemplatePlaceholder(outerFallback as string)
        ? (outerFallback as string)
        : (docWithFallback.fallbackText as string);
    return {
      type: SUPPORTED_BLOCK_TYPE,
      version: SUPPORTED_BLOCK_VERSION,
      payload: docWithFallback,
      fallbackText: envFb,
    };
  };

  const genCtx: FrontierGenerationContext = { securityRevoke: false };

  if (isBareRoot) {
    const roots = generateFrontierNodeVariants(docObj, docPrefix, 1, meta, genCtx);
    return {
      candidates: roots.map((r) => wrapCandidate(docObj, r)),
      securityRevoke: genCtx.securityRevoke,
    };
  }

  const docKeys = Object.keys(docObj);
  const lastDocKey = docKeys[docKeys.length - 1];
  const rawRoot = own(docObj, "root");
  if (!isPlainObject(rawRoot) || hasForbiddenOwnKey(rawRoot)) {
    return { candidates: [], securityRevoke: false };
  }
  const rootPath: readonly JsonPathSegment[] = [...docPrefix, "root"];

  const candidates: Record<string, unknown>[] = [];
  if (lastDocKey === "root") {
    for (const rootVariant of generateFrontierNodeVariants(rawRoot, rootPath, 1, meta, genCtx)) {
      candidates.push(wrapCandidate(docObj, rootVariant));
    }
    return { candidates, securityRevoke: genCtx.securityRevoke };
  }

  // `root` was already closed and a trailing top-level key (`fallbackText` / `computed` / `initialState`) is streaming.
  if (lastDocKey === "computed" && isPlainObject(docObj.computed) && !hasForbiddenOwnKey(docObj.computed)) {
    const compKeys = Object.keys(docObj.computed);
    const lastCompKey = compKeys.length > 0 ? compKeys[compKeys.length - 1]! : undefined;
    const lastCompIsTruncated =
      lastCompKey !== undefined &&
      meta.truncatedStringPath !== null &&
      pathsEqual(meta.truncatedStringPath, [...docPrefix, "computed", lastCompKey]);

    if (lastCompIsTruncated && lastCompKey !== undefined) {
      // S2: Never evaluate an unclosed `computed` expression string (e.g. `"y": "x` before `+ 1"` arrives).
      const trimmedComputed = omitKey(docObj.computed, lastCompKey);
      const nextDoc =
        Object.keys(trimmedComputed).length > 0
          ? { ...docObj, computed: trimmedComputed }
          : omitKey(docObj, "computed");
      candidates.push(wrapCandidate(nextDoc, rawRoot));
      return { candidates, securityRevoke: false };
    }

    candidates.push(wrapCandidate(docObj, rawRoot));
    if (lastCompKey !== undefined && isPathUnclosed([...docPrefix, "computed"], meta)) {
      const trimmedComputed = omitKey(docObj.computed, lastCompKey);
      const nextDoc =
        Object.keys(trimmedComputed).length > 0
          ? { ...docObj, computed: trimmedComputed }
          : omitKey(docObj, "computed");
      candidates.push(wrapCandidate(nextDoc, rawRoot));
    }
    return { candidates, securityRevoke: false };
  }

  if (lastDocKey === "initialState" && isPlainObject(docObj.initialState) && !hasForbiddenOwnKey(docObj.initialState)) {
    const stateKeys = Object.keys(docObj.initialState);
    const lastStateKey = stateKeys.length > 0 ? stateKeys[stateKeys.length - 1]! : undefined;
    const lastStateTruncated =
      lastStateKey !== undefined && isPropertyTruncatedOrUnclosed([...docPrefix, "initialState", lastStateKey], meta);

    if (!lastStateTruncated) {
      candidates.push(wrapCandidate(docObj, rawRoot));
    }
    if (lastStateKey !== undefined && isPathUnclosed([...docPrefix, "initialState"], meta)) {
      const trimmedState = omitKey(docObj.initialState, lastStateKey);
      const nextDoc =
        Object.keys(trimmedState).length > 0
          ? { ...docObj, initialState: trimmedState }
          : omitKey(docObj, "initialState");
      candidates.push(wrapCandidate(nextDoc, rawRoot));
    }
    return { candidates, securityRevoke: false };
  }

  candidates.push(wrapCandidate(docObj, rawRoot));
  if (lastDocKey === "fallbackText") {
    candidates.push(wrapCandidate(omitKey(docObj, "fallbackText"), rawRoot));
  }

  return { candidates, securityRevoke: false };
}

const SECURITY_REVOKE_COMPILE_REASONS = new Set([
  "forbidden_key",
  "invisible_interactive_container",
  "invalid_style",
  "invalid_style_background",
  "invalid_style_color",
  "invalid_style_border_color",
  "invalid_style_border_width",
  "invalid_style_radius",
  "invalid_style_padding",
  "invalid_style_opacity",
  "invalid_style_dimension",
  "invalid_style_align",
  "invalid_style_justify",
  "invalid_condition",
  "invalid_condition_state_key",
  "invalid_condition_value",
  "invalid_condition_expression",
  "invalid_visible_when",
  "invalid_disabled_when",
  "invalid_chart_filter",
  "invalid_button_action",
  "invalid_button_action_id",
  "invalid_button_message",
  "invalid_button_updates",
  "invalid_button_update_key",
  "invalid_button_update_value",
  "invalid_button_update_expression",
  "invalid_button_payload_keys",
  "button_update_conflicts_with_computed",
  "undeclared_button_state_key",
  "duplicate_submit_action_id",
  "invalid_file_ref_path",
  "invalid_canvas_opacity",
]);

/**
 * Compiles an unclosed streaming `suco-ui` fence body into a strictly validated partial UI block.
 * Repairs truncated JSON with structural metadata, conservatively prunes only incomplete trailing frontier
 * nodes/items/attributes while failing closed on security/visibility/action/path gates, fills a temporary
 * `fallbackText` (`title ?? "…"`) if not streamed yet, validates 100% through `compileUiBlock`, and verifies
 * initial visible content under `initialState`.
 */
export function compilePartialUiBlock(partialRaw: string): UiPartialBlockCompileResult {
  const repaired = repairPartialUiJsonWithMeta(partialRaw);
  if (!repaired.ok) {
    return repaired.sawForbiddenKey
      ? { ok: false, incomplete: true, revokePrevious: true }
      : { ok: false, incomplete: true };
  }
  if (!isPlainObject(repaired.value)) {
    return repaired.meta.sawForbiddenKey
      ? { ok: false, incomplete: true, revokePrevious: true }
      : { ok: false, incomplete: true };
  }
  if (repaired.meta.sawForbiddenKey || hasForbiddenOwnKeyDeep(repaired.value)) {
    return { ok: false, incomplete: true, revokePrevious: true };
  }

  const { candidates, securityRevoke } = buildPartialDocCandidates(repaired.value, repaired.meta);
  const limit = Math.min(candidates.length, MAX_PARTIAL_COMPILE_ATTEMPTS);
  let shouldRevoke = securityRevoke;

  for (let i = 0; i < limit; i++) {
    const compiled = compileUiBlock(candidates[i]!);
    if (!compiled.ok) {
      if (SECURITY_REVOKE_COMPILE_REASONS.has(compiled.reason)) {
        shouldRevoke = true;
      }
      continue;
    }
    const snap = evaluateUiDocumentRender(compiled.doc, compiled.doc.initialState);
    if (!hasInitialVisibleContent(compiled.doc.root, snap)) {
      shouldRevoke = true;
      continue;
    }
    return {
      ok: true,
      doc: compiled.doc,
      searchText: compiled.searchText,
      estimatedBytes: compiled.estimatedBytes,
      partial: true,
    };
  }

  return shouldRevoke ? { ok: false, incomplete: true, revokePrevious: true } : { ok: false, incomplete: true };
}

/**
 * Precompiles up to `UI_BLOCK_MAX_NATIVE_BLOCKS_PER_MESSAGE` (4) `suco-ui` fences from a streaming
 * assistant message:
 * - Closed fences compile via strict `compileUiBlock` (reusing identical closed entries from `prevByHash` by `rawHash`);
 * - A trailing unclosed fence compiles via `compilePartialUiBlock`, emitting a `partial: true` entry when ready;
 * - When the trailing unclosed fence is transiently incomplete (`revokePrevious !== true`), preserves the previous
 *   valid partial entry from `prevPartialByIndex` symmetrically across single-fence and multi-fence messages;
 *   when `revokePrevious === true`, actively omits it so callers revoke the stale preview.
 */
export function precompileStreamingAssistantUiBlocks(
  text: string,
  prevByHash?: ReadonlyMap<string, PrecompiledUiBlockEntry>,
  prevPartialByIndex?: ReadonlyMap<number, PrecompiledUiBlockEntry>,
): readonly PrecompiledUiBlockEntry[] {
  if (typeof text !== "string" || text.length === 0) return [];
  if (!text.includes("```") && !text.includes("~~~")) return [];
  if (!/suco-ui/i.test(text)) return [];

  const entries: PrecompiledUiBlockEntry[] = [];
  let fenceIndex = 0;

  for (const seg of scanMarkdownFences(text)) {
    if (seg.kind !== "fence") continue;
    if (seg.language?.toLowerCase() !== UI_FENCE_LANGUAGE) continue;
    if (fenceIndex >= UI_BLOCK_MAX_NATIVE_BLOCKS_PER_MESSAGE) break;

    const bodyText = seg.body.join("\n");
    const rawHash = fingerprintUiFenceBody(bodyText);

    if (seg.closed) {
      const cached = prevByHash?.get(rawHash);
      if (cached !== undefined && cached.source === "fence" && cached.partial !== true) {
        entries.push(cached.index === fenceIndex ? cached : { ...cached, index: fenceIndex });
      } else {
        entries.push({
          source: "fence",
          index: fenceIndex,
          rawHash,
          result: compileUiBlock(bodyText),
        });
      }
    } else {
      const cached = prevByHash?.get(rawHash);
      if (cached !== undefined && cached.source === "fence" && cached.partial === true && cached.result.ok) {
        entries.push(cached.index === fenceIndex ? cached : { ...cached, index: fenceIndex });
      } else {
        const partialRes = compilePartialUiBlock(bodyText);
        if (partialRes.ok) {
          entries.push({
            source: "fence",
            index: fenceIndex,
            rawHash,
            result: {
              ok: true,
              doc: partialRes.doc,
              searchText: partialRes.searchText,
              estimatedBytes: partialRes.estimatedBytes,
            },
            partial: true,
          });
        } else if (partialRes.revokePrevious !== true) {
          const prevPartial = prevPartialByIndex?.get(fenceIndex);
          if (
            prevPartial !== undefined &&
            prevPartial.source === "fence" &&
            prevPartial.partial === true &&
            prevPartial.result.ok
          ) {
            entries.push(prevPartial);
          }
        }
      }
    }

    fenceIndex += 1;
  }

  return entries;
}
