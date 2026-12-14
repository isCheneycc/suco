// Shared validation and `isSecret` redaction for `user_input` requests and answers.
// Used by the RPC entry (before redaction, `secretMode: "raw"`) and the decider (`secretMode: "redacted"`).
import type { RuntimeAnswer, RuntimeRequest, UserInputQuestionAnswer } from "@suco/protocol";

export type UserInputRequest = Extract<RuntimeRequest, { kind: "user_input" }>;
export type UserInputAnswer = Extract<RuntimeAnswer, { kind: "user_input" }>;

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/** Whether any answer entry carries a client-supplied `redacted` flag (must be rejected at the RPC boundary). */
export function hasClientRedactedFlag(answer: RuntimeAnswer): boolean {
  if (answer.kind !== "user_input") return false;
  for (const key of Object.keys(answer.answers)) {
    const entry = answer.answers[key];
    if (entry && entry.redacted !== undefined) return true;
  }
  return false;
}

/** Whether a persisted `user_input` answer contains at least one Host-redacted secret answer. */
export function hasRedactedSecretAnswer(answer: RuntimeAnswer): boolean {
  if (answer.kind !== "user_input" || answer.action !== "submit") return false;
  for (const key of Object.keys(answer.answers)) {
    if (answer.answers[key]?.redacted === true) return true;
  }
  return false;
}

/**
 * Validates `answer` against `request`.
 * - `secretMode: "raw"` (RPC boundary): forbids any `redacted` flag and validates plaintext for all questions.
 * - `secretMode: "redacted"` (decider / persistence boundary): forbids plaintext on `isSecret` questions and
 *   accepts `{ optionIds: [], text: null, redacted: true }` as an answered secret question.
 */
export function validateUserInputAnswer(
  request: UserInputRequest,
  answer: RuntimeAnswer,
  options: { secretMode: "raw" | "redacted" },
): string | null {
  if (answer.kind !== "user_input") return "a user_input request takes a user_input answer";
  const entries = Object.entries(answer.answers);
  if (answer.action !== "submit") {
    if (entries.length > 0) return `user_input ${answer.action} must have empty answers`;
    return null;
  }

  const questionsById = new Map(request.questions.map((q) => [q.id, q]));
  for (const [key] of entries) {
    if (FORBIDDEN_KEYS.has(key) || !questionsById.has(key)) {
      return `unknown question id "${key}"`;
    }
  }

  let answeredCount = 0;
  for (const q of request.questions) {
    const raw = Object.hasOwn(answer.answers, q.id) ? answer.answers[q.id] : undefined;
    if (raw === undefined) {
      if (q.required) return `question "${q.id}" requires an answer`;
      continue;
    }

    if (options.secretMode === "raw") {
      if (raw.redacted !== undefined) return `redacted flag is not allowed on question "${q.id}"`;
    } else {
      if (raw.redacted === false) return `invalid redacted flag on question "${q.id}"`;
      if (raw.redacted === true) {
        if (!q.isSecret) return `non-secret question "${q.id}" cannot be redacted`;
        if (raw.optionIds.length > 0 || raw.text !== null) {
          return `redacted question "${q.id}" must not carry plaintext values`;
        }
        answeredCount += 1;
        continue;
      }
    }

    const trimmedText = raw.text === null ? "" : raw.text.trim();
    const hasText = trimmedText.length > 0;
    const hasOptions = raw.optionIds.length > 0;

    if (options.secretMode === "redacted" && q.isSecret && (hasOptions || raw.text !== null)) {
      return `secret question "${q.id}" must be redacted before persistence`;
    }

    if (raw.text !== null && !hasText) {
      return `question "${q.id}" text cannot be blank`;
    }

    const validOptions = new Set(q.options.map((o) => o.id));
    const seenOptions = new Set<string>();
    for (const optionId of raw.optionIds) {
      if (!validOptions.has(optionId)) {
        return `unknown option id "${optionId}" for question "${q.id}"`;
      }
      if (seenOptions.has(optionId)) {
        return `duplicate option id "${optionId}" for question "${q.id}"`;
      }
      seenOptions.add(optionId);
    }

    if (q.mode === "text") {
      if (hasOptions) return `text question "${q.id}" does not accept optionIds`;
    } else if (q.mode === "single") {
      if (raw.optionIds.length > 1) return `single-choice question "${q.id}" accepts at most one option`;
      if (hasOptions && hasText) return `single-choice question "${q.id}" cannot combine an option with free text`;
      if (hasText && !q.allowOther) return `question "${q.id}" does not allow custom text`;
    } else if (q.mode === "multiple") {
      if (hasText && !q.allowOther) return `question "${q.id}" does not allow custom text`;
    }

    const answered = hasOptions || hasText;
    if (!answered) {
      if (q.required) return `question "${q.id}" requires an answer`;
      continue;
    }
    answeredCount += 1;
  }

  if (answeredCount === 0) {
    return "at least one question must be answered when submitting (use decline to skip)";
  }
  return null;
}

/**
 * Produces the persistence-safe `RuntimeAnswer` for a validated `user_input` submission:
 * any answered `isSecret: true` question is replaced with `{ optionIds: [], text: null, redacted: true }`.
 */
export function redactUserInputAnswer(
  request: UserInputRequest,
  answer: UserInputAnswer,
): { safe: UserInputAnswer; hasRedacted: boolean } {
  if (answer.action !== "submit") return { safe: answer, hasRedacted: false };
  const questionsById = new Map(request.questions.map((q) => [q.id, q]));
  const nextAnswers: Record<string, UserInputQuestionAnswer> = {};
  let hasRedacted = false;

  for (const [key, entry] of Object.entries(answer.answers)) {
    const q = questionsById.get(key);
    if (!q) continue;
    const hasOptions = entry.optionIds.length > 0;
    const hasText = entry.text !== null && entry.text.trim().length > 0;
    if (q.isSecret) {
      if (hasOptions || hasText) {
        nextAnswers[key] = { optionIds: [], text: null, redacted: true };
        hasRedacted = true;
      }
      continue;
    }
    if (hasOptions || hasText) {
      nextAnswers[key] = {
        optionIds: [...entry.optionIds],
        text: entry.text,
      };
    }
  }

  return {
    safe: { kind: "user_input", action: "submit", answers: nextAnswers },
    hasRedacted,
  };
}

const ALLOWED_ELICITATION_TOP_KEYS = new Set([
  "$schema",
  "type",
  "properties",
  "required",
  "title",
  "description",
  "additionalProperties",
]);
const ALLOWED_ELICITATION_STRING_KEYS = new Set([
  "type",
  "title",
  "description",
  "default",
  "minLength",
  "maxLength",
  "enum",
  "enumNames",
  "oneOf",
]);
const ALLOWED_ELICITATION_NUMBER_KEYS = new Set(["type", "title", "description", "default", "minimum", "maximum"]);
const ALLOWED_ELICITATION_BOOLEAN_KEYS = new Set(["type", "title", "description", "default"]);
const ALLOWED_ELICITATION_ARRAY_KEYS = new Set([
  "type",
  "title",
  "description",
  "default",
  "items",
  "minItems",
  "maxItems",
]);
const ALLOWED_ELICITATION_ARRAY_ITEMS_KEYS = new Set(["type", "enum", "enumNames", "anyOf", "title", "description"]);
const ALLOWED_ELICITATION_OPTION_KEYS = new Set(["const", "title", "description"]);

const isRecordObj = (v: unknown): v is Record<string, unknown> =>
  Boolean(v && typeof v === "object" && !Array.isArray(v));

function hasOnlyAllowedKeys(value: Record<string, unknown>, allowed: ReadonlySet<string>): boolean {
  for (const key of Object.keys(value)) {
    if (value[key] !== undefined && !allowed.has(key)) return false;
  }
  return true;
}

const isOptionalFiniteNumber = (v: unknown): boolean =>
  v === undefined || (typeof v === "number" && Number.isFinite(v));

function parseStringChoiceSet(
  schema: Record<string, unknown>,
  listKey: "oneOf" | "anyOf",
): Set<string> | null | "invalid" {
  let enumSet: Set<string> | null = null;
  if (schema.enum !== undefined) {
    if (!Array.isArray(schema.enum) || !schema.enum.every((v): v is string => typeof v === "string")) {
      return "invalid";
    }
    enumSet = new Set(schema.enum);
  }
  let listSet: Set<string> | null = null;
  if (schema[listKey] !== undefined) {
    const choices = schema[listKey];
    if (!Array.isArray(choices)) return "invalid";
    const counts = new Map<string, number>();
    for (const item of choices) {
      if (!isRecordObj(item) || !hasOnlyAllowedKeys(item, ALLOWED_ELICITATION_OPTION_KEYS)) return "invalid";
      if (typeof item.const !== "string") return "invalid";
      counts.set(item.const, (counts.get(item.const) ?? 0) + 1);
    }
    listSet = new Set<string>();
    for (const [value, count] of counts) {
      // JSON Schema `oneOf` requires matching exactly one branch; duplicate `const` values match >1 branches and are invalid.
      if (listKey === "oneOf" && count !== 1) continue;
      listSet.add(value);
    }
  }
  if (enumSet && listSet) {
    return new Set([...enumSet].filter((v) => listSet.has(v)));
  }
  return enumSet ?? listSet;
}

/**
 * Validates a generic `elicitation` `"accept"` answer against its JSON Schema on the Host (positive-whitelist
 * defense-in-depth matching the client's `elicitation.ts` rules, rejecting unsupported constraints such as `pattern`,
 * dangling `required`, `additionalProperties: false` violations, and `enum`+`minLength` mismatches).
 */
export function validateElicitationAnswer(
  request: Extract<RuntimeRequest, { kind: "elicitation" }>,
  answer: RuntimeAnswer,
): string | null {
  if (answer.kind !== "elicitation") return "an elicitation takes an elicitation answer";
  if (request.schemaTruncated && answer.action === "accept") return "this form is too large to fill in";
  if (answer.action !== "accept") return null;
  const schema = request.schema;
  if (schema === null || schema === undefined) return null;
  if (!isRecordObj(schema)) return "elicitation schema must be an object";
  if (schema.type !== undefined && schema.type !== "object") return "elicitation schema must be an object";
  if (!hasOnlyAllowedKeys(schema, ALLOWED_ELICITATION_TOP_KEYS)) {
    return "elicitation form uses unsupported schema constraint";
  }
  if (schema.additionalProperties !== undefined && typeof schema.additionalProperties !== "boolean") {
    return "elicitation form uses unsupported additionalProperties schema";
  }

  const rawProps = schema.properties;
  if (rawProps !== undefined && !isRecordObj(rawProps)) return "elicitation form properties must be an object";
  const props: Record<string, unknown> = rawProps ?? {};

  const required = new Set<string>();
  if (schema.required !== undefined) {
    if (!Array.isArray(schema.required)) return "elicitation form has invalid required field list";
    for (const k of schema.required) {
      if (typeof k !== "string" || !Object.hasOwn(props, k)) {
        return `elicitation form requires unknown field "${String(k)}"`;
      }
      required.add(k);
    }
  }

  const content = answer.content ?? {};
  if (schema.additionalProperties === false) {
    for (const key of Object.keys(content)) {
      if (!Object.hasOwn(props, key)) {
        return `elicitation form forbids additional property "${key}"`;
      }
    }
  }

  for (const [key, rawField] of Object.entries(props)) {
    if (!isRecordObj(rawField)) return `elicitation field "${key}" has unsupported schema`;
    const present = Object.hasOwn(content, key) && content[key] !== undefined;
    const val = present ? content[key] : undefined;

    if (rawField.type === "string") {
      if (!hasOnlyAllowedKeys(rawField, ALLOWED_ELICITATION_STRING_KEYS)) {
        return `elicitation field "${key}" uses unsupported constraint`;
      }
      if (!isOptionalFiniteNumber(rawField.minLength) || !isOptionalFiniteNumber(rawField.maxLength)) {
        return `elicitation field "${key}" has invalid length bounds`;
      }
      const options = parseStringChoiceSet(rawField, "oneOf");
      if (options === "invalid") return `elicitation field "${key}" has unsupported choices`;
      if (!present) {
        if (required.has(key)) return `elicitation field "${key}" is required`;
        continue;
      }
      if (typeof val !== "string") return `elicitation field "${key}" must be a string`;
      if (options && !options.has(val)) return `elicitation field "${key}" has invalid choice`;
      const len = [...val].length;
      if (typeof rawField.minLength === "number" && len < rawField.minLength) {
        return `elicitation field "${key}" is shorter than minLength`;
      }
      if (typeof rawField.maxLength === "number" && len > rawField.maxLength) {
        return `elicitation field "${key}" exceeds maxLength`;
      }
    } else if (rawField.type === "number" || rawField.type === "integer") {
      if (!hasOnlyAllowedKeys(rawField, ALLOWED_ELICITATION_NUMBER_KEYS)) {
        return `elicitation field "${key}" uses unsupported constraint`;
      }
      if (!isOptionalFiniteNumber(rawField.minimum) || !isOptionalFiniteNumber(rawField.maximum)) {
        return `elicitation field "${key}" has invalid numeric bounds`;
      }
      if (!present) {
        if (required.has(key)) return `elicitation field "${key}" is required`;
        continue;
      }
      if (typeof val !== "number" || !Number.isFinite(val)) return `elicitation field "${key}" must be a number`;
      if (rawField.type === "integer" && !Number.isInteger(val)) return `elicitation field "${key}" must be an integer`;
      if (typeof rawField.minimum === "number" && val < rawField.minimum) {
        return `elicitation field "${key}" is below minimum`;
      }
      if (typeof rawField.maximum === "number" && val > rawField.maximum) {
        return `elicitation field "${key}" exceeds maximum`;
      }
    } else if (rawField.type === "boolean") {
      if (!hasOnlyAllowedKeys(rawField, ALLOWED_ELICITATION_BOOLEAN_KEYS)) {
        return `elicitation field "${key}" uses unsupported constraint`;
      }
      if (!present) {
        if (required.has(key)) return `elicitation field "${key}" is required`;
        continue;
      }
      if (typeof val !== "boolean") return `elicitation field "${key}" must be a boolean`;
    } else if (rawField.type === "array") {
      if (!hasOnlyAllowedKeys(rawField, ALLOWED_ELICITATION_ARRAY_KEYS)) {
        return `elicitation field "${key}" uses unsupported constraint`;
      }
      if (!isOptionalFiniteNumber(rawField.minItems) || !isOptionalFiniteNumber(rawField.maxItems)) {
        return `elicitation field "${key}" has invalid item count bounds`;
      }
      const items = isRecordObj(rawField.items) ? rawField.items : null;
      if (
        !items ||
        !hasOnlyAllowedKeys(items, ALLOWED_ELICITATION_ARRAY_ITEMS_KEYS) ||
        (items.type !== undefined && items.type !== "string")
      ) {
        return `elicitation field "${key}" has unsupported array items`;
      }
      const options = parseStringChoiceSet(items, "anyOf");
      if (!options || options === "invalid") return `elicitation field "${key}" has unsupported array items`;
      if (!present) {
        if (required.has(key)) return `elicitation field "${key}" is required`;
        continue;
      }
      if (!Array.isArray(val) || !val.every((v) => typeof v === "string")) {
        return `elicitation field "${key}" must be an array of strings`;
      }
      for (const item of val) {
        if (!options.has(item)) return `elicitation field "${key}" contains invalid option`;
      }
      if (typeof rawField.minItems === "number" && val.length < rawField.minItems) {
        return `elicitation field "${key}" has fewer than minItems`;
      }
      if (typeof rawField.maxItems === "number" && val.length > rawField.maxItems) {
        return `elicitation field "${key}" exceeds maxItems`;
      }
    } else {
      return `elicitation field "${key}" has unsupported type`;
    }
  }
  return null;
}
