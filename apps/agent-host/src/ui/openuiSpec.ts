// Single source of truth for Suco's active OpenUI library spec exported from Swift (`SucoOpenUILibrary`).
// Loaded at bundle time into `dist/host.mjs` via JSON import assertion; disables lang-core runtime telemetry.
import type { LibraryJSONSchema, LibrarySpec, PromptOptions } from "@openuidev/lang-core";
import rawSpec from "./openui-spec.json" with { type: "json" };

// Ensure lang-core never emits runtime or prompt telemetry even if inherited environment variables enable it.
process.env.OPENUI_TELEMETRY_DISABLED = "1";

export interface SucoOpenUiSpecDocument extends LibrarySpec {
  readonly promptOptions?: PromptOptions;
}

export const SUCO_OPENUI_SPEC: SucoOpenUiSpecDocument = rawSpec as unknown as SucoOpenUiSpecDocument;

/** Positional prop names per component, in exact Swift declaration order (never alphabetically sorted). */
export const SUCO_OPENUI_COMPONENT_PROPS: ReadonlyMap<string, readonly string[]> = (() => {
  const map = new Map<string, readonly string[]>();
  const schema = SUCO_OPENUI_SPEC.schema as LibraryJSONSchema | undefined;
  const defs = schema?.$defs;
  if (!defs || typeof defs !== "object") return map;
  for (const [name, def] of Object.entries(defs)) {
    if (!def || typeof def !== "object" || !def.properties || typeof def.properties !== "object") continue;
    map.set(name, Object.keys(def.properties));
  }
  return map;
})();

/**
 * Positional indices of required props without a schema default per component (derived from `openui-spec.json` `$defs`).
 * Mirrors upstream `Materialize.swift:276-289`: missing or `null` required props drop the component to `null`.
 */
export const SUCO_OPENUI_COMPONENT_REQUIRED_PROPS: ReadonlyMap<string, readonly number[]> = (() => {
  const map = new Map<string, readonly number[]>();
  const schema = SUCO_OPENUI_SPEC.schema as LibraryJSONSchema | undefined;
  const defs = schema?.$defs;
  if (!defs || typeof defs !== "object") return map;
  for (const [name, def] of Object.entries(defs)) {
    if (!def || typeof def !== "object" || !def.properties || typeof def.properties !== "object") continue;
    const required = Array.isArray(def.required) ? def.required : [];
    if (required.length === 0) continue;
    const propNames = Object.keys(def.properties);
    const props = def.properties as Record<string, Record<string, unknown> | undefined>;
    const indices: number[] = [];
    for (const reqName of required) {
      if (typeof reqName !== "string") continue;
      const idx = propNames.indexOf(reqName);
      if (idx === -1) continue;
      if (props[reqName]?.default === undefined) {
        indices.push(idx);
      }
    }
    if (indices.length > 0) map.set(name, indices);
  }
  return map;
})();

/** Set of active component names declared by Suco's extended Swift OpenUI library (excludes `Image`). */
export const SUCO_OPENUI_COMPONENT_NAMES: ReadonlySet<string> = new Set(Object.keys(SUCO_OPENUI_SPEC.components ?? {}));

/** Set of active library function names declared by Suco's extended Swift OpenUI library. */
export const SUCO_OPENUI_FUNCTION_NAMES: ReadonlySet<string> = new Set(
  Object.keys((SUCO_OPENUI_SPEC as unknown as { functions?: Record<string, unknown> }).functions ?? {}),
);

export interface OpenUiFunctionArity {
  readonly min: number;
  readonly max: number;
}

/** Parses top-level parameter declarations from an exported Swift `signature` string, e.g. `Format(value: number, kind?: ...) → string`. */
function parseFunctionSignatureArity(signature: string): OpenUiFunctionArity | null {
  const open = signature.indexOf("(");
  if (open === -1) return null;
  let depth = 0;
  let close = -1;
  let inQuote: string | null = null;
  for (let i = open; i < signature.length; i++) {
    const ch = signature[i]!;
    if (inQuote) {
      if (ch === "\\" && i + 1 < signature.length) i += 1;
      else if (ch === inQuote) inQuote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inQuote = ch;
    } else if (ch === "(" || ch === "[" || ch === "{") {
      depth += 1;
    } else if (ch === ")" || ch === "]" || ch === "}") {
      depth -= 1;
      if (depth === 0 && ch === ")") {
        close = i;
        break;
      }
    }
  }
  if (close === -1) return null;
  const inner = signature.slice(open + 1, close).trim();
  if (inner === "") return { min: 0, max: 0 };

  const params: string[] = [];
  let start = 0;
  depth = 0;
  inQuote = null;
  for (let i = 0; i <= inner.length; i++) {
    const ch = inner[i];
    if (i < inner.length && inQuote) {
      if (ch === "\\" && i + 1 < inner.length) i += 1;
      else if (ch === inQuote) inQuote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inQuote = ch;
    } else if (ch === "(" || ch === "[" || ch === "{") {
      depth += 1;
    } else if (ch === ")" || ch === "]" || ch === "}") {
      depth -= 1;
    } else if (i === inner.length || (ch === "," && depth === 0)) {
      const token = inner.slice(start, i).trim();
      if (token.length > 0) params.push(token);
      start = i + 1;
    }
  }

  let min = 0;
  let variadic = false;
  for (const param of params) {
    const colon = param.indexOf(":");
    const head = (colon === -1 ? param : param.slice(0, colon)).trim();
    if (head.startsWith("...")) {
      variadic = true;
      continue;
    }
    if (!head.endsWith("?") && !variadic) {
      min += 1;
    }
  }
  return { min, max: variadic ? Number.POSITIVE_INFINITY : params.length };
}

/** Exact positional parameter arity (min required .. max declared) for library functions from `openui-spec.json`. */
export const SUCO_OPENUI_FUNCTION_ARITY: ReadonlyMap<string, OpenUiFunctionArity> = (() => {
  const map = new Map<string, OpenUiFunctionArity>();
  const fns = (SUCO_OPENUI_SPEC as unknown as { functions?: Record<string, { signature?: string }> }).functions;
  if (!fns || typeof fns !== "object") return map;
  for (const [name, def] of Object.entries(fns)) {
    if (typeof def?.signature !== "string") continue;
    const arity = parseFunctionSignatureArity(def.signature);
    if (arity) map.set(name, arity);
  }
  return map;
})();

/**
 * Renderable slot constraint derived directly from `openui-spec.json` `$defs` (MF-2 / S3):
 * distinguishes generic `#/$defs/Node` slots (e.g. `Col.children`, `ListItem.children`) from
 * restricted component slots (e.g. `Svg.children` drawing shapes only with `allowsScalar: false`,
 * `List.items` -> `ListItem | string` with `allowsScalar: true`).
 */
export type OpenUiSlotConstraint =
  | { readonly kind: "anyNode" }
  | { readonly kind: "components"; readonly allowed: ReadonlySet<string>; readonly allowsScalar: boolean };

function isScalarSchemaBranch(node: unknown): boolean {
  if (!node || typeof node !== "object") return false;
  const typeField = (node as Record<string, unknown>).type;
  if (typeof typeField === "string") {
    return typeField === "string" || typeField === "number" || typeField === "boolean";
  }
  if (Array.isArray(typeField)) {
    return typeField.some((entry) => entry === "string" || entry === "number" || entry === "boolean");
  }
  return false;
}

function collectSlotConstraint(
  node: unknown,
  componentNames: ReadonlySet<string>,
  depth = 0,
): OpenUiSlotConstraint | null {
  if (depth > 8 || !node || typeof node !== "object") return null;
  const rec = node as Record<string, unknown>;
  if (typeof rec.$ref === "string") {
    if (rec.$ref === "#/$defs/Node") return { kind: "anyNode" };
    const prefix = "#/$defs/";
    if (rec.$ref.startsWith(prefix)) {
      const target = rec.$ref.slice(prefix.length);
      if (componentNames.has(target)) {
        return { kind: "components", allowed: new Set([target]), allowsScalar: false };
      }
    }
  }
  if (rec.items) {
    return collectSlotConstraint(rec.items, componentNames, depth + 1);
  }
  const branches = Array.isArray(rec.anyOf) ? rec.anyOf : Array.isArray(rec.oneOf) ? rec.oneOf : null;
  if (branches) {
    const allowed = new Set<string>();
    let allowsScalar = false;
    for (const branch of branches) {
      if (isScalarSchemaBranch(branch)) {
        allowsScalar = true;
      }
      const sub = collectSlotConstraint(branch, componentNames, depth + 1);
      if (!sub) continue;
      if (sub.kind === "anyNode") return { kind: "anyNode" };
      if (sub.allowsScalar) allowsScalar = true;
      for (const name of sub.allowed) allowed.add(name);
    }
    if (allowed.size > 0) return { kind: "components", allowed, allowsScalar };
  }
  return null;
}

/**
 * Per-component positional renderable slot constraints derived directly from `openui-spec.json` `$defs`.
 * Scalar props (such as `Col.gap`) are absent; restricted slots (`Svg.children`, `List.items`) preserve
 * their exact allowed component set so Host authorization matches native Swift rendering (MF-2).
 */
export const SUCO_OPENUI_COMPONENT_SLOT_CONSTRAINTS: ReadonlyMap<
  string,
  ReadonlyMap<number, OpenUiSlotConstraint>
> = (() => {
  const map = new Map<string, ReadonlyMap<number, OpenUiSlotConstraint>>();
  const schema = SUCO_OPENUI_SPEC.schema as LibraryJSONSchema | undefined;
  const defs = schema?.$defs;
  if (!defs || typeof defs !== "object") return map;
  for (const [name, def] of Object.entries(defs)) {
    if (!SUCO_OPENUI_COMPONENT_NAMES.has(name)) continue;
    if (!def || typeof def !== "object" || !def.properties || typeof def.properties !== "object") continue;
    const slots = new Map<number, OpenUiSlotConstraint>();
    const entries = Object.entries(def.properties);
    for (let i = 0; i < entries.length; i++) {
      const [, propSchema] = entries[i]!;
      const constraint = collectSlotConstraint(propSchema, SUCO_OPENUI_COMPONENT_NAMES);
      if (constraint) {
        slots.set(i, constraint);
      }
    }
    map.set(name, slots);
  }
  return map;
})();

/** Positional argument indices per component that accept any renderable UI node or child component. */
export const SUCO_OPENUI_COMPONENT_NODE_SLOTS: ReadonlyMap<string, ReadonlySet<number>> = new Map(
  [...SUCO_OPENUI_COMPONENT_SLOT_CONSTRAINTS.entries()].map(([name, slots]) => [name, new Set(slots.keys())]),
);
