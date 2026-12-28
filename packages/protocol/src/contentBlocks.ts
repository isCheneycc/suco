import { z } from "zod";
import { Id } from "./ids.ts";
import { isWellFormedText, text } from "./text.ts";

// Open, backward-compatible content block envelope shared by Host and client.
// Unknown block types or future versions degrade cleanly to `fallbackText` for display, search, and export.
// Must run without Node built-ins, DOM, or eval / new Function (QuickJS-safe).

export const UI_BLOCK_TYPE = "suco.ui" as const;
export const UI_BLOCK_VERSION = 1 as const;
export const UI_BLOCK_FENCE_LANGUAGE = "suco-ui" as const;
export const OPENUI_FENCE_LANGUAGE = "openui" as const;
export const OPENUI_FORMAT_VERSION = 1 as const;

export const CONTENT_BLOCK_TYPE_MAX_LENGTH = 64;
export const CONTENT_BLOCK_FALLBACK_MAX_LENGTH = 16 * 1024;
export const CONTENT_BLOCK_MAX_VERSION = 1_000_000;
export const CONTENT_BLOCKS_MAX_PER_MESSAGE = 8;
export const CONTENT_BLOCK_MAX_PAYLOAD_BYTES = 64 * 1024;
/** Maximum number of native UI fences per assistant message (shared bound for historical `fence` & `openuiFence` action refs). */
export const UI_FENCE_MAX_PER_MESSAGE = 4;
/** Maximum number of transient Host-projected OpenUI search entries carried on one assistant message. */
export const OPENUI_SEARCH_MAX_PER_MESSAGE = 4;
/** Maximum UTF-16 character length for one transient OpenUI initial visible search projection. */
export const OPENUI_SEARCH_MAX_TEXT_CHARS = 64 * 1024;
/** Maximum length of an `OpenUiSearchEntry.rawHash` content fingerprint. */
export const OPENUI_SEARCH_RAW_HASH_MAX_LENGTH = 64;

const CONTENT_BLOCK_TYPE_RE = /^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/;
const FORBIDDEN_CONTENT_BLOCK_TYPES = new Set(["__proto__", "constructor", "prototype"]);
const MAX_PAYLOAD_MEASURE_DEPTH = 32;

/** Extensible envelope for structured content blocks embedded in or attached to messages. */
export interface ContentBlockEnvelope<TPayload = unknown> {
  type: string;
  version: number;
  payload: TPayload;
  fallbackText: string;
}

/** Validates a namespaced content block type identifier (e.g. `"suco.ui"`). */
export function isValidContentBlockType(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length >= 1 &&
    value.length <= CONTENT_BLOCK_TYPE_MAX_LENGTH &&
    CONTENT_BLOCK_TYPE_RE.test(value) &&
    !FORBIDDEN_CONTENT_BLOCK_TYPES.has(value)
  );
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** Exact JSON-serialized UTF-8 byte length of a string (including quotes and escapes), aborting past `budget`. */
function jsonEscapedStringBytes(value: string, budget: number): number {
  let bytes = 2;
  if (bytes > budget) return bytes;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (
      code === 0x22 ||
      code === 0x5c ||
      code === 0x08 ||
      code === 0x0c ||
      code === 0x0a ||
      code === 0x0d ||
      code === 0x09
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
        // Lone high surrogate: refused by well-formedness check below.
        return budget + 1;
      }
    } else if (code >= 0xd800 && code <= 0xdfff) {
      return budget + 1;
    } else {
      bytes += 3;
    }
    if (bytes > budget) return bytes;
  }
  return bytes;
}

/**
 * Validates that `payload` is a well-formed, acyclic JSON value whose serialized UTF-8 byte length
 * does not exceed `maxBytes` (default 64 KiB). Allows arbitrary JSON shapes so unknown future block
 * types and versions remain forward-compatible.
 */
export function isValidContentBlockPayload(value: unknown, maxBytes = CONTENT_BLOCK_MAX_PAYLOAD_BYTES): boolean {
  if (value === undefined) return false;
  const active = new Set<object>();
  let bytes = 0;

  const walk = (node: unknown, depth: number): boolean => {
    if (depth > MAX_PAYLOAD_MEASURE_DEPTH) return false;
    if (node === null) {
      bytes += 4;
      return bytes <= maxBytes;
    }
    if (typeof node === "boolean") {
      bytes += node ? 4 : 5;
      return bytes <= maxBytes;
    }
    if (typeof node === "number") {
      if (!Number.isFinite(node)) return false;
      bytes += String(node).length;
      return bytes <= maxBytes;
    }
    if (typeof node === "string") {
      if (!isWellFormedText(node)) return false;
      bytes += jsonEscapedStringBytes(node, maxBytes - bytes);
      return bytes <= maxBytes;
    }
    if (typeof node !== "object") return false;
    if (active.has(node)) return false;
    active.add(node);
    if (Array.isArray(node)) {
      bytes += 2;
      if (bytes > maxBytes) {
        active.delete(node);
        return false;
      }
      for (let i = 0; i < node.length; i++) {
        if (i > 0) bytes += 1;
        if (bytes > maxBytes || !walk(node[i], depth + 1)) {
          active.delete(node);
          return false;
        }
      }
    } else {
      if (!isPlainRecord(node)) {
        active.delete(node);
        return false;
      }
      bytes += 2;
      if (bytes > maxBytes) {
        active.delete(node);
        return false;
      }
      const keys = Object.keys(node);
      let written = 0;
      for (let i = 0; i < keys.length; i++) {
        const k = keys[i]!;
        const v = node[k];
        if (v === undefined) continue;
        if (!isWellFormedText(k)) {
          active.delete(node);
          return false;
        }
        if (written > 0) bytes += 1;
        written += 1;
        bytes += jsonEscapedStringBytes(k, maxBytes - bytes) + 1;
        if (bytes > maxBytes || !walk(v, depth + 1)) {
          active.delete(node);
          return false;
        }
      }
    }
    active.delete(node);
    return bytes <= maxBytes;
  };

  return walk(value, 0);
}

/** Lightweight runtime guard (zero zod overhead) for a valid `ContentBlockEnvelope`. */
export function isContentBlockEnvelope(value: unknown): value is ContentBlockEnvelope {
  if (!isPlainRecord(value)) return false;
  if (!Object.hasOwn(value, "type") || !isValidContentBlockType(value.type)) return false;
  if (!Object.hasOwn(value, "version")) return false;
  const version = value.version;
  if (typeof version !== "number" || !Number.isInteger(version) || version < 1 || version > CONTENT_BLOCK_MAX_VERSION) {
    return false;
  }
  if (!Object.hasOwn(value, "payload") || !isValidContentBlockPayload(value.payload)) return false;
  if (!Object.hasOwn(value, "fallbackText")) return false;
  const fallbackText = value.fallbackText;
  if (
    typeof fallbackText !== "string" ||
    fallbackText.length > CONTENT_BLOCK_FALLBACK_MAX_LENGTH ||
    !isWellFormedText(fallbackText)
  ) {
    return false;
  }
  return true;
}

/** Validates and normalizes an unknown value into a clean `ContentBlockEnvelope`, or `null` if invalid. */
export function parseContentBlockEnvelope(value: unknown): ContentBlockEnvelope | null {
  if (!isContentBlockEnvelope(value)) return null;
  return {
    type: value.type,
    version: value.version,
    payload: value.payload,
    fallbackText: value.fallbackText,
  };
}

/** True when `value` is a valid content block envelope targeting Suco's Intelligent UI block type (`"suco.ui"`). */
export function isUiBlockEnvelope(value: unknown): value is ContentBlockEnvelope {
  return isContentBlockEnvelope(value) && value.type === UI_BLOCK_TYPE;
}

const buildContentBlockEnvelopeSchema = (): z.ZodType<ContentBlockEnvelope> =>
  z.object({
    type: z
      .string()
      .min(1)
      .max(CONTENT_BLOCK_TYPE_MAX_LENGTH)
      .refine(isValidContentBlockType, "must be a valid content block type identifier"),
    version: z.number().int().min(1).max(CONTENT_BLOCK_MAX_VERSION),
    payload: z
      .unknown()
      .refine(
        (v) => isValidContentBlockPayload(v),
        `payload must be valid JSON within ${CONTENT_BLOCK_MAX_PAYLOAD_BYTES} bytes`,
      ),
    fallbackText: text().max(CONTENT_BLOCK_FALLBACK_MAX_LENGTH),
  }) as z.ZodType<ContentBlockEnvelope>;

let cachedEnvelopeSchema: z.ZodType<ContentBlockEnvelope> | undefined;

/** Lazily constructs the zod schema for `ContentBlockEnvelope` so importing `@suco/protocol/client` has zero startup cost. */
export function getContentBlockEnvelopeSchema(): z.ZodType<ContentBlockEnvelope> {
  if (cachedEnvelopeSchema === undefined) {
    cachedEnvelopeSchema = buildContentBlockEnvelopeSchema();
  }
  return cachedEnvelopeSchema;
}

function hasForbiddenOuterKey(obj: Record<string, unknown>): boolean {
  for (const key of Object.keys(obj)) {
    if (FORBIDDEN_CONTENT_BLOCK_TYPES.has(key)) return true;
  }
  return false;
}

/**
 * Lightweight wire-only deterministic initial visible search projection for one ```` ```openui ```` block.
 * Attached transiently by Host at read/push boundaries (`thread.history`, WS `item.recorded`) so client `⌘F`
 * matches Host `⌘K` without running a duplicate TS OpenUI evaluator in QuickJS. Never persisted into SQLite.
 */
export interface OpenUiSearchEntry {
  index: number;
  rawHash: string;
  text: string;
}

/** Zero-Zod runtime guard for a wire `OpenUiSearchEntry`. */
export function isOpenUiSearchEntry(value: unknown): value is OpenUiSearchEntry {
  if (!isPlainRecord(value) || hasForbiddenOuterKey(value)) return false;
  if (!Object.hasOwn(value, "index") || !Object.hasOwn(value, "rawHash") || !Object.hasOwn(value, "text")) {
    return false;
  }
  const { index, rawHash, text: projectedText } = value;
  if (typeof index !== "number" || !Number.isInteger(index) || index < 0 || index >= OPENUI_SEARCH_MAX_PER_MESSAGE) {
    return false;
  }
  if (
    typeof rawHash !== "string" ||
    rawHash.length < 1 ||
    rawHash.length > OPENUI_SEARCH_RAW_HASH_MAX_LENGTH ||
    !isWellFormedText(rawHash)
  ) {
    return false;
  }
  if (
    typeof projectedText !== "string" ||
    projectedText.length > OPENUI_SEARCH_MAX_TEXT_CHARS ||
    !isWellFormedText(projectedText)
  ) {
    return false;
  }
  return true;
}

const buildOpenUiSearchEntrySchema = (): z.ZodType<OpenUiSearchEntry> =>
  z
    .object({
      index: z
        .number()
        .int()
        .min(0)
        .max(OPENUI_SEARCH_MAX_PER_MESSAGE - 1),
      rawHash: text().min(1).max(OPENUI_SEARCH_RAW_HASH_MAX_LENGTH),
      text: text().max(OPENUI_SEARCH_MAX_TEXT_CHARS),
    })
    .refine(isOpenUiSearchEntry, "must be a valid OpenUI search projection entry") as z.ZodType<OpenUiSearchEntry>;

let cachedOpenUiSearchEntrySchema: z.ZodType<OpenUiSearchEntry> | undefined;

/** Lazily constructs the zod schema for `OpenUiSearchEntry`. */
export function getOpenUiSearchEntrySchema(): z.ZodType<OpenUiSearchEntry> {
  if (cachedOpenUiSearchEntrySchema === undefined) {
    cachedOpenUiSearchEntrySchema = buildOpenUiSearchEntrySchema();
  }
  return cachedOpenUiSearchEntrySchema;
}

export type UiSubmittedActionSource = "fence" | "block" | "openuiFence";

const UI_ACTION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;

/**
 * Complete set of reserved prototype/Object property keys forbidden as Generative UI `actionId`s.
 * Kept in exact parity with `@suco/shared`'s `FORBIDDEN_KEYS` (13 entries).
 */
export const FORBIDDEN_UI_ACTION_IDS: ReadonlySet<string> = new Set([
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

/** True when `value` is a safe Generative UI `actionId` matching the wire pattern and excluding prototype keys. */
export function isSafeUiActionId(value: unknown): value is string {
  return typeof value === "string" && UI_ACTION_ID_RE.test(value) && !FORBIDDEN_UI_ACTION_IDS.has(value);
}

/**
 * True when `value` starts with `/` (after optional leading whitespace) and would be routed as a slash command
 * rather than a plain Generative UI card submission. Mid-sentence paths like `"采用 /src/app.ts 方案"` return `false`.
 */
export function isUiActionSlashCommand(value: string): boolean {
  return value.trimStart().startsWith("/");
}

function actionSourceLimit(source: UiSubmittedActionSource): number {
  return source === "block" ? CONTENT_BLOCKS_MAX_PER_MESSAGE : UI_FENCE_MAX_PER_MESSAGE;
}

/** Zero-Zod runtime guard for `UiSubmittedActionRef`, enforcing exact source-specific block index bounds and safe `actionId`. */
export function isUiSubmittedActionRef(value: unknown): value is UiSubmittedActionRef {
  if (!isPlainRecord(value) || hasForbiddenOuterKey(value)) return false;
  if (
    !Object.hasOwn(value, "sourceItemId") ||
    !Object.hasOwn(value, "source") ||
    !Object.hasOwn(value, "blockIndex") ||
    !Object.hasOwn(value, "actionId")
  ) {
    return false;
  }
  const { sourceItemId, source, blockIndex, actionId } = value;
  if (
    typeof sourceItemId !== "string" ||
    sourceItemId.length < 1 ||
    sourceItemId.length > 128 ||
    !isWellFormedText(sourceItemId)
  ) {
    return false;
  }
  if (source !== "fence" && source !== "block" && source !== "openuiFence") return false;
  if (typeof blockIndex !== "number" || !Number.isInteger(blockIndex) || blockIndex < 0) return false;
  if (blockIndex >= actionSourceLimit(source)) return false;
  return isSafeUiActionId(actionId);
}

/**
 * Compact reference to a Generative UI card submit action (`suco-ui` submit button or OpenUI `SubmitButton`),
 * carried on `thread.sendMessage`, `QueueEntry`, and persisted `user_message` items for cross-restart deduplication.
 */
export const UiSubmittedActionRef = z
  .object({
    sourceItemId: Id,
    source: z.enum(["fence", "block", "openuiFence"]),
    blockIndex: z.int().min(0),
    actionId: z
      .string()
      .min(1)
      .max(64)
      .regex(UI_ACTION_ID_RE)
      .refine(isSafeUiActionId, "actionId must not be a reserved prototype key"),
  })
  .refine((ref) => ref.blockIndex < actionSourceLimit(ref.source), "blockIndex out of range for source");
export type UiSubmittedActionRef = z.infer<typeof UiSubmittedActionRef>;
