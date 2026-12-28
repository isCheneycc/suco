// Shared zero-dependency bounded JSON & text sanitization leaf utilities.
// Pure TS: no imports, no Node built-ins, no DOM, no dynamic code evaluation (QuickJS-safe).

export const MAX_OBJECT_MEASURE_DEPTH = 32;
export const MAX_FALLBACK_LENGTH = 16 * 1024;
export const MAX_SHORT_TEXT_LENGTH = 256;

const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

export const FORBIDDEN_KEYS: ReadonlySet<string> = new Set([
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

export function isWellFormedUnicode(value: string): boolean {
  return !LONE_SURROGATE_RE.test(value);
}

export function hasTemplatePlaceholder(value: string): boolean {
  const open = value.indexOf("{{");
  return open !== -1 && value.indexOf("}}", open + 2) !== -1;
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

/** Pure-JS QuickJS-safe UTF-8 byte length calculation (zero Node Buffer dependency). */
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
export function jsonEscapedStringBytes(value: string, budget: number): number {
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

export type MeasureObjectBytesResult =
  | { readonly ok: true; readonly bytes: number }
  | { readonly ok: false; readonly reason: "payload_too_large" | "circular_reference" };

/**
 * Bounded JSON byte estimator for pre-parsed object inputs: counts exact JSON-escaped UTF-8 bytes
 * for both keys and string values, detects cycles, and aborts immediately once `bytes > limit`.
 */
export function measureObjectBytes(root: unknown, limit: number): MeasureObjectBytesResult {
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

/**
 * Extracts a safe top-level `fallbackText` or usable `title` from a plain object without peeking into
 * opaque `payload` fields of unknown block types or unsupported versions.
 */
export function readTopLevelFallback(obj: unknown, rawStringFallback: string): string {
  if (isPlainObject(obj)) {
    const fb = own(obj, "fallbackText");
    if (typeof fb === "string" && fb.trim() !== "") return sanitizeFallbackText(fb);
    const rawType = own(obj, "type");
    const rawVersion = own(obj, "version");
    const isUnknownEnvelope =
      (rawType !== undefined && rawType !== "suco.ui" && rawType !== "flowchart") ||
      (rawVersion !== undefined && rawVersion !== 1);
    if (isUnknownEnvelope) return rawStringFallback;
    const title = own(obj, "title");
    if (typeof title === "string" && title.trim() !== "" && !hasTemplatePlaceholder(title)) {
      return sanitizeFallbackText(title, MAX_SHORT_TEXT_LENGTH);
    }
    const payload = own(obj, "payload");
    if (isPlainObject(payload)) {
      const payloadVersion = own(payload, "version");
      if (payloadVersion !== undefined && payloadVersion !== 1) return rawStringFallback;
      const payloadFb = own(payload, "fallbackText");
      if (typeof payloadFb === "string" && payloadFb.trim() !== "") return sanitizeFallbackText(payloadFb);
      const payloadTitle = own(payload, "title");
      if (typeof payloadTitle === "string" && payloadTitle.trim() !== "" && !hasTemplatePlaceholder(payloadTitle)) {
        return sanitizeFallbackText(payloadTitle, MAX_SHORT_TEXT_LENGTH);
      }
    }
  }
  return rawStringFallback;
}
