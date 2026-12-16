// The form of an MCP elicitation: which fields its schema asks for and whether what the user typed
// can be sent. MCP allows a flat object of primitives: strings (with length limits), numbers and integers (with
// bounds), booleans, single choices (`enum`, optionally named by `enumNames`, or `oneOf` of `const`/`title`) and
// multiple choices (an array whose `items` are an `enum` or an `anyOf` of `const`/`title`). Pure, so node:test
// covers it.

import { tr, trPlural } from "../../stores/i18n.ts";

export interface FieldOption {
  value: string;
  label: string;
}

interface FieldBase {
  key: string;
  title: string;
  required: boolean;
}

export type Field =
  | (FieldBase & { type: "string"; minLength: number | null; maxLength: number | null })
  | (FieldBase & { type: "choice"; options: FieldOption[]; minLength: number | null; maxLength: number | null })
  | (FieldBase & { type: "number" | "integer"; minimum: number | null; maximum: number | null })
  | (FieldBase & { type: "boolean" })
  | (FieldBase & { type: "multi"; options: FieldOption[]; minItems: number | null; maxItems: number | null })
  /** Something this form cannot show: the request can only be declined or cancelled. */
  | (FieldBase & { type: "unsupported" });

export type FieldValue = string | boolean | string[];

type Schema = Record<string, unknown>;

const isPlainObject = (v: unknown): v is Schema => Boolean(v && typeof v === "object" && !Array.isArray(v));
const numberOf = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : null);
const isOptionalFiniteNumber = (v: unknown): boolean =>
  v === undefined || (typeof v === "number" && Number.isFinite(v));

const ALLOWED_TOP_KEYS = new Set([
  "$schema",
  "type",
  "properties",
  "required",
  "title",
  "description",
  "additionalProperties",
]);
const ALLOWED_STRING_KEYS = new Set([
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
const ALLOWED_NUMBER_KEYS = new Set(["type", "title", "description", "default", "minimum", "maximum"]);
const ALLOWED_BOOLEAN_KEYS = new Set(["type", "title", "description", "default"]);
const ALLOWED_ARRAY_KEYS = new Set(["type", "title", "description", "default", "items", "minItems", "maxItems"]);
const ALLOWED_ARRAY_ITEMS_KEYS = new Set(["type", "enum", "enumNames", "anyOf", "title", "description"]);
const ALLOWED_OPTION_KEYS = new Set(["const", "title", "description"]);

function hasOnlyAllowedKeys(value: Schema, allowed: ReadonlySet<string>): boolean {
  for (const key of Object.keys(value)) {
    if (value[key] !== undefined && !allowed.has(key)) return false;
  }
  return true;
}

/**
 * `enum` (named by `enumNames` when given) and/or a list of `{const, title}`; `null` when neither is there,
 * `"invalid"` when a choice constraint is malformed or carries unsupported sub-constraints.
 */
function optionsOf(schema: Schema | undefined, list: "oneOf" | "anyOf"): FieldOption[] | null | "invalid" {
  if (!schema) return null;
  let enumOptions: FieldOption[] | null = null;
  if (schema.enum !== undefined) {
    if (!Array.isArray(schema.enum) || !schema.enum.every((v): v is string => typeof v === "string")) {
      return "invalid";
    }
    const names = Array.isArray(schema.enumNames) ? (schema.enumNames as unknown[]) : [];
    enumOptions = schema.enum.map((value, i) => {
      const name = names[i];
      return { value, label: typeof name === "string" ? name : value };
    });
  }
  let listOptions: FieldOption[] | null = null;
  if (schema[list] !== undefined) {
    const choices = schema[list];
    if (!Array.isArray(choices)) return "invalid";
    const rawOptions: FieldOption[] = [];
    const counts = new Map<string, number>();
    for (const choice of choices as unknown[]) {
      if (!isPlainObject(choice) || !hasOnlyAllowedKeys(choice, ALLOWED_OPTION_KEYS)) return "invalid";
      if (typeof choice.const !== "string") return "invalid";
      counts.set(choice.const, (counts.get(choice.const) ?? 0) + 1);
      rawOptions.push({
        value: choice.const,
        label: typeof choice.title === "string" ? choice.title : choice.const,
      });
    }
    if (list === "oneOf") {
      // JSON Schema `oneOf` requires matching exactly one branch; duplicate `const` values match >1 branches and cannot be chosen.
      listOptions = rawOptions.filter((o) => counts.get(o.value) === 1);
    } else {
      const seen = new Set<string>();
      listOptions = rawOptions.filter((o) => {
        if (seen.has(o.value)) return false;
        seen.add(o.value);
        return true;
      });
    }
  }
  if (enumOptions && listOptions) {
    const allowed = new Set(enumOptions.map((o) => o.value));
    return listOptions.filter((o) => allowed.has(o.value));
  }
  return enumOptions ?? listOptions;
}

const unsupportedSchemaField = (): Field => ({
  key: "__schema__",
  title: tr("elicitation.form"),
  required: true,
  type: "unsupported",
});

export function fieldsOf(schema: unknown): Field[] {
  if (schema === null || schema === undefined) return [];
  if (!isPlainObject(schema)) return [unsupportedSchemaField()];
  if (schema.type !== undefined && schema.type !== "object") return [unsupportedSchemaField()];
  if (!hasOnlyAllowedKeys(schema, ALLOWED_TOP_KEYS)) return [unsupportedSchemaField()];
  if (schema.additionalProperties !== undefined && typeof schema.additionalProperties !== "boolean") {
    return [unsupportedSchemaField()];
  }
  if (schema.properties !== undefined && !isPlainObject(schema.properties)) return [unsupportedSchemaField()];
  if (schema.required !== undefined && !Array.isArray(schema.required)) return [unsupportedSchemaField()];

  const required = Array.isArray(schema.required) ? schema.required : [];
  if (schema.properties === undefined) {
    return required.length > 0 ? [unsupportedSchemaField()] : [];
  }

  const properties = schema.properties;
  const out: Field[] = Object.entries(properties).map(([key, raw]): Field => {
    if (!isPlainObject(raw)) return { key, title: key, required: required.includes(key), type: "unsupported" };
    const p = raw;
    const base = { key, title: typeof p.title === "string" ? p.title : key, required: required.includes(key) };
    if (p.type === "string") {
      if (!hasOnlyAllowedKeys(p, ALLOWED_STRING_KEYS)) return { ...base, type: "unsupported" };
      if (!isOptionalFiniteNumber(p.minLength) || !isOptionalFiniteNumber(p.maxLength)) {
        return { ...base, type: "unsupported" };
      }
      const options = optionsOf(p, "oneOf");
      if (options === "invalid") return { ...base, type: "unsupported" };
      const minLength = numberOf(p.minLength);
      const maxLength = numberOf(p.maxLength);
      if (options) return { ...base, type: "choice", options, minLength, maxLength };
      return { ...base, type: "string", minLength, maxLength };
    }
    if (p.type === "number" || p.type === "integer") {
      if (!hasOnlyAllowedKeys(p, ALLOWED_NUMBER_KEYS)) return { ...base, type: "unsupported" };
      if (!isOptionalFiniteNumber(p.minimum) || !isOptionalFiniteNumber(p.maximum)) {
        return { ...base, type: "unsupported" };
      }
      return { ...base, type: p.type, minimum: numberOf(p.minimum), maximum: numberOf(p.maximum) };
    }
    if (p.type === "boolean") {
      if (!hasOnlyAllowedKeys(p, ALLOWED_BOOLEAN_KEYS)) return { ...base, type: "unsupported" };
      return { ...base, type: "boolean" };
    }
    if (p.type === "array") {
      if (!hasOnlyAllowedKeys(p, ALLOWED_ARRAY_KEYS)) return { ...base, type: "unsupported" };
      if (!isOptionalFiniteNumber(p.minItems) || !isOptionalFiniteNumber(p.maxItems)) {
        return { ...base, type: "unsupported" };
      }
      const items = isPlainObject(p.items) ? p.items : null;
      if (
        !items ||
        !hasOnlyAllowedKeys(items, ALLOWED_ARRAY_ITEMS_KEYS) ||
        (items.type !== undefined && items.type !== "string")
      ) {
        return { ...base, type: "unsupported" };
      }
      const options = optionsOf(items, "anyOf");
      if (options && options !== "invalid") {
        return { ...base, type: "multi", options, minItems: numberOf(p.minItems), maxItems: numberOf(p.maxItems) };
      }
    }
    return { ...base, type: "unsupported" };
  });
  for (const key of required) {
    if (typeof key !== "string" || !Object.hasOwn(properties, key)) {
      out.push({ key: String(key), title: String(key), required: true, type: "unsupported" });
    }
  }
  return out;
}

/** The answer's value for a field, or what keeps the form from being sent. */
export function valueOf(
  field: Field,
  raw: FieldValue | undefined,
): { value: FieldValue | number | undefined } | { error: string } {
  const { title } = field;
  switch (field.type) {
    case "unsupported":
      return { error: tr("elicitation.unsupported", { title }) };
    case "boolean":
      // Left alone: a required one is the "off" it shows; an optional one is not answered.
      if (raw === undefined) return { value: field.required ? false : undefined };
      return { value: raw === true };
    case "multi": {
      const list = Array.isArray(raw) ? raw : [];
      // `required` asks for the field, not for a choice: an empty list is an answer unless `minItems` says more.
      if (list.length === 0 && !field.required) return { value: undefined };
      const min = field.minItems ?? 0;
      if (list.length < min) {
        return { error: trPlural("elicitation.minItems.one", "elicitation.minItems.other", min, { title }) };
      }
      if (field.maxItems !== null && list.length > field.maxItems) {
        return { error: trPlural("elicitation.maxItems.one", "elicitation.maxItems.other", field.maxItems, { title }) };
      }
      return { value: list };
    }
    case "choice": {
      // Nothing chosen is apart from a choice whose value is "".
      if (typeof raw !== "string")
        return field.required ? { error: tr("elicitation.choiceRequired", { title }) } : { value: undefined };
      const value = raw;
      if (!field.options.some((o) => o.value === value)) return { error: tr("elicitation.invalidChoice", { title }) };
      const length = [...value].length;
      if (field.minLength !== null && length < field.minLength) {
        return {
          error: trPlural("elicitation.minLength.one", "elicitation.minLength.other", field.minLength, { title }),
        };
      }
      if (field.maxLength !== null && length > field.maxLength) {
        return {
          error: trPlural("elicitation.maxLength.one", "elicitation.maxLength.other", field.maxLength, { title }),
        };
      }
      return { value };
    }
    case "string":
    case "number":
    case "integer": {
      const text = typeof raw === "string" ? raw.trim() : "";
      if (text === "") return field.required ? { error: tr("elicitation.required", { title }) } : { value: undefined };
      if (field.type === "string") {
        const length = [...text].length;
        if (field.minLength !== null && length < field.minLength) {
          return {
            error: trPlural("elicitation.minLength.one", "elicitation.minLength.other", field.minLength, { title }),
          };
        }
        if (field.maxLength !== null && length > field.maxLength) {
          return {
            error: trPlural("elicitation.maxLength.one", "elicitation.maxLength.other", field.maxLength, { title }),
          };
        }
        return { value: text };
      }
      const n = Number(text);
      if (!Number.isFinite(n) || (field.type === "integer" && !Number.isInteger(n))) {
        return {
          error:
            field.type === "integer"
              ? tr("elicitation.expectInteger", { title })
              : tr("elicitation.expectNumber", { title }),
        };
      }
      if (field.minimum !== null && n < field.minimum) {
        return { error: tr("elicitation.minNumber", { title, min: field.minimum }) };
      }
      if (field.maximum !== null && n > field.maximum) {
        return { error: tr("elicitation.maxNumber", { title, max: field.maximum }) };
      }
      return { value: n };
    }
  }
}

/** The form's own value for a key (a field named `constructor` must not read the object's prototype). */
export function valueIn(values: Readonly<Record<string, FieldValue>>, key: string): FieldValue | undefined {
  return Object.hasOwn(values, key) ? values[key] : undefined;
}

/** The content to accept with, or the first problem in field order. */
export function formContent(
  fields: readonly Field[],
  values: Readonly<Record<string, FieldValue>>,
): { content: Record<string, FieldValue | number> } | { error: string } {
  const content: Record<string, FieldValue | number> = {};
  for (const field of fields) {
    const result = valueOf(field, valueIn(values, field.key));
    if ("error" in result) return result;
    if (result.value !== undefined) content[field.key] = result.value;
  }
  return { content };
}
