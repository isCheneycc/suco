// Core value representation, taint propagation, structural key encoding, bounded budgets, and pure
// side-effect-free evaluator for Suco's OpenUI initial visible text projection.
import type { ASTNode } from "@openuidev/lang-core";
import { OPENUI_SEARCH_MAX_TEXT_CHARS } from "@suco/protocol";
import type { ParsedOpenUiProgram, ParsedOpenUiStatement } from "./openuiAst.ts";
import {
  OPENUI_ACTION_CALLS,
  OPENUI_BLOCKED_CALLS,
  OPENUI_LANGUAGE_BUILTIN_ARITY,
  OPENUI_LANGUAGE_BUILTIN_FUNCTIONS,
} from "./openuiPolicy.ts";
import {
  SUCO_OPENUI_COMPONENT_NAMES,
  SUCO_OPENUI_COMPONENT_PROPS,
  SUCO_OPENUI_COMPONENT_REQUIRED_PROPS,
  SUCO_OPENUI_FUNCTION_ARITY,
  SUCO_OPENUI_FUNCTION_NAMES,
} from "./openuiSpec.ts";

export const OPENUI_PROJECTOR_MAX_EVAL_STEPS = 4_000;
export const OPENUI_PROJECTOR_MAX_EVAL_DEPTH = 24;
export const OPENUI_PROJECTOR_MAX_EACH_ITEMS = 128;
export const OPENUI_PROJECTOR_MAX_RENDER_NODES = 512;
export const OPENUI_PROJECTOR_MAX_OUTPUT_CHARS = Math.min(32 * 1024, OPENUI_SEARCH_MAX_TEXT_CHARS);
/** Cumulative intermediate string allocation budget across concat/@Join/@Replace/@Split. */
export const OPENUI_PROJECTOR_MAX_STRING_CHARS = 64 * 1024;

/** Sentinel representing an indeterminate runtime value (volatile functions or semantic budget truncation). */
export const INDETERMINATE = Symbol("openui.indeterminate");

export const OPENUI_ELEMENT_BRAND = Symbol("openui.element");

export interface ProjectedElement {
  readonly [OPENUI_ELEMENT_BRAND]: true;
  readonly name: string;
  readonly props: Readonly<Record<string, EvalVal>>;
}

export type EvalVal =
  | null
  | boolean
  | number
  | string
  | typeof INDETERMINATE
  | ProjectedElement
  | readonly EvalVal[]
  | { readonly [key: string]: EvalVal };

export interface StringBudget {
  charge(chars: number): boolean;
}

export type OpenUiBuiltinEvaluator = (name: string, args: readonly EvalVal[], budget: StringBudget) => EvalVal;

export function isProjectedElement(value: EvalVal): value is ProjectedElement {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    OPENUI_ELEMENT_BRAND in value &&
    (value as ProjectedElement)[OPENUI_ELEMENT_BRAND] === true
  );
}

export function isPlainObject(value: EvalVal): value is { readonly [key: string]: EvalVal } {
  return typeof value === "object" && value !== null && !Array.isArray(value) && !isProjectedElement(value);
}

export function toFiniteNumber(val: EvalVal): number | null {
  if (typeof val === "number" && Number.isFinite(val)) return val;
  if (typeof val === "string" && val.trim() !== "") {
    const n = Number(val);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

export function toDisplayString(val: EvalVal): string | null {
  if (val === null || val === INDETERMINATE) return null;
  if (typeof val === "string") return val;
  if (typeof val === "number") return Number.isFinite(val) ? String(Object.is(val, -0) ? 0 : val) : null;
  if (typeof val === "boolean") return val ? "true" : "false";
  return null;
}

export function isTruthy(val: EvalVal): boolean {
  if (val === null || val === false || val === 0 || val === "" || val === INDETERMINATE) return false;
  if (typeof val === "number" && Number.isNaN(val)) return false;
  return true;
}

/** Recursive taint check over nested arrays, objects, and elements (bounded to prevent stack/work blowup). */
export function containsIndeterminate(val: EvalVal, budget = { visits: 0 }, depth = 0): boolean {
  if (val === INDETERMINATE) return true;
  if (depth > OPENUI_PROJECTOR_MAX_EVAL_DEPTH || ++budget.visits > OPENUI_PROJECTOR_MAX_EVAL_STEPS) {
    return true;
  }
  if (Array.isArray(val)) {
    for (const item of val) {
      if (containsIndeterminate(item, budget, depth + 1)) return true;
    }
    return false;
  }
  if (isPlainObject(val)) {
    for (const v of Object.values(val)) {
      if (containsIndeterminate(v, budget, depth + 1)) return true;
    }
    return false;
  }
  if (isProjectedElement(val)) {
    for (const v of Object.values(val.props)) {
      if (containsIndeterminate(v, budget, depth + 1)) return true;
    }
    return false;
  }
  return false;
}

/** Canonical array index key check matching JS `Object.keys` / Swift `OIUFn.jsOrdered`. */
export function isCanonicalArrayIndex(key: string): boolean {
  const n = Number(key);
  return Number.isInteger(n) && n >= 0 && n < 0xffffffff && String(n) === key;
}

export function jsOrderedKeys(obj: { readonly [key: string]: EvalVal }): string[] {
  const keys = Object.keys(obj);
  const indices: number[] = [];
  const names: string[] = [];
  for (const k of keys) {
    if (isCanonicalArrayIndex(k)) indices.push(Number(k));
    else names.push(k);
  }
  if (indices.length === 0) return keys;
  indices.sort((a, b) => a - b);
  return [...indices.map(String), ...names];
}

/**
 * Prefix-free structural comparison key matching upstream Swift `OIUFn.key` (FunctionSupport.swift:308-345):
 * numbers match their numeric text, object key order does not matter, and nested `INDETERMINATE` returns `null`.
 */
export function openUiStructuralKey(val: EvalVal, budget: StringBudget, depth = 0): string | null {
  if (val === INDETERMINATE || depth > OPENUI_PROJECTOR_MAX_EVAL_DEPTH) return null;
  const encodeText = (text: string): string | null => {
    const out = `${text.length}:${text}`;
    return budget.charge(out.length) ? out : null;
  };
  if (val === null) return "n";
  if (typeof val === "boolean") return val ? "t" : "f";
  if (typeof val === "number") {
    return encodeText(Number.isFinite(val) ? String(Object.is(val, -0) ? 0 : val) : String(val));
  }
  if (typeof val === "string") return encodeText(val);
  if (Array.isArray(val)) {
    const head = encodeText(String(val.length));
    if (head === null) return null;
    const parts: string[] = ["[", head];
    for (const item of val) {
      const sub = openUiStructuralKey(item, budget, depth + 1);
      if (sub === null) return null;
      parts.push(sub);
    }
    return parts.join("");
  }
  if (isPlainObject(val)) {
    const sortedKeys = Object.keys(val).toSorted();
    const head = encodeText(String(sortedKeys.length));
    if (head === null) return null;
    const parts: string[] = ["{", head];
    for (const k of sortedKeys) {
      const kPart = encodeText(k);
      const vPart = openUiStructuralKey(val[k] ?? null, budget, depth + 1);
      if (kPart === null || vPart === null) return null;
      parts.push(kPart, vPart);
    }
    return parts.join("");
  }
  return null;
}

/** Bounded JSON container stringifier matching upstream Swift `OIUFn.stringify` for `@Join` on objects/arrays. */
export function stringifyOpenUiContainer(val: EvalVal, budget: StringBudget, depth = 0): string | null {
  if (val === INDETERMINATE || depth > OPENUI_PROJECTOR_MAX_EVAL_DEPTH) return null;
  if (val === null) return budget.charge(4) ? "null" : null;
  if (typeof val === "boolean") {
    const s = val ? "true" : "false";
    return budget.charge(s.length) ? s : null;
  }
  if (typeof val === "number") {
    const s = Number.isFinite(val) ? String(Object.is(val, -0) ? 0 : val) : "null";
    return budget.charge(s.length) ? s : null;
  }
  if (typeof val === "string") {
    const s = JSON.stringify(val);
    return budget.charge(s.length) ? s : null;
  }
  if (Array.isArray(val)) {
    const parts: string[] = [];
    for (const item of val) {
      const sub = stringifyOpenUiContainer(item, budget, depth + 1);
      if (sub === null) return null;
      parts.push(sub);
    }
    const out = `[${parts.join(",")}]`;
    return budget.charge(2 + Math.max(0, parts.length - 1)) ? out : null;
  }
  if (isPlainObject(val)) {
    const keys = jsOrderedKeys(val);
    const parts: string[] = [];
    for (const k of keys) {
      const kJson = JSON.stringify(k);
      if (!budget.charge(kJson.length + 1)) return null;
      const vJson = stringifyOpenUiContainer(val[k] ?? null, budget, depth + 1);
      if (vJson === null) return null;
      parts.push(`${kJson}:${vJson}`);
    }
    const out = `{${parts.join(",")}}`;
    return budget.charge(2 + Math.max(0, parts.length - 1)) ? out : null;
  }
  return null;
}

export function readFieldPath(item: EvalVal, field: string | undefined, budget?: StringBudget): EvalVal {
  if (!field || field === "") return item;
  if (budget && !budget.charge(field.length)) return INDETERMINATE;
  let cur: EvalVal = item;
  for (const part of field.split(".")) {
    if (cur === INDETERMINATE) return INDETERMINATE;
    if (isPlainObject(cur) && Object.hasOwn(cur, part)) {
      cur = cur[part] ?? null;
    } else if (Array.isArray(cur) && isCanonicalArrayIndex(part)) {
      cur = cur[Number(part)] ?? null;
    } else {
      return null;
    }
  }
  return cur;
}

interface EvalOptions {
  /** Separate statement memo for `$state` default evaluation so pre-declaration reads never pollute `#memo`. */
  readonly stateDefaultMemo?: Map<string, EvalVal>;
  /** Propagates active-ref cycle hits upward so path-dependent values are never cached into `exprMemo`/`defaultMemo`. */
  readonly cycleFlag?: { hit: boolean };
}

type BuiltinCheckVerdict = "allow" | "forbid" | "indeterminate";

interface StateDefaultValueResult {
  readonly val: EvalVal;
  /** `true` when the node materialized directly to `null` in value position (dropped by `Arr` for `Ref`/`Comp`). */
  readonly isValueNull: boolean;
  /** `true` when static materialization could not determine whether a `Comp`/`Ref` slot drops or survives. */
  readonly mayDrop?: boolean;
}

const EMPTY_STRING_SET: ReadonlySet<string> = new Set();

function isQueryOrMutationStmt(stmt: ParsedOpenUiStatement): boolean {
  return stmt.expr.k === "Comp" && (stmt.expr.name === "Query" || stmt.expr.name === "Mutation");
}

function isKnownRuntimeCall(name: string): boolean {
  return (
    OPENUI_LANGUAGE_BUILTIN_FUNCTIONS.has(name) || SUCO_OPENUI_FUNCTION_NAMES.has(name) || OPENUI_ACTION_CALLS.has(name)
  );
}

export class BoundedOpenUiEvaluator {
  readonly #program: ParsedOpenUiProgram;
  readonly #evalBuiltin: OpenUiBuiltinEvaluator;
  readonly #memo = new Map<string, EvalVal>();
  readonly #stateDefaults = new Map<string, EvalVal>();
  readonly #activeRefs = new Set<string>();
  #steps = 0;
  #stringChars = 0;
  #exceeded = false;

  readonly #stringBudget: StringBudget = {
    charge: (chars: number): boolean => {
      if (chars < 0 || !Number.isFinite(chars)) return false;
      this.#stringChars += chars;
      if (this.#stringChars > OPENUI_PROJECTOR_MAX_STRING_CHARS) {
        this.#exceeded = true;
        return false;
      }
      return true;
    },
  };

  constructor(program: ParsedOpenUiProgram, evalBuiltin: OpenUiBuiltinEvaluator) {
    this.#program = program;
    this.#evalBuiltin = evalBuiltin;
    const stmtVerdictCache = new Map<string, BuiltinCheckVerdict>();
    const staticStmtCache = new Map<string, boolean | "indeterminate">();
    for (const [key, ast] of program.stateDeclarations) {
      const defaultMemo = new Map<string, StateDefaultValueResult>();
      const res = this.evalStateDefaultValue(ast, 0, new Set(), defaultMemo, stmtVerdictCache, staticStmtCache, {
        hit: false,
      });
      this.#stateDefaults.set(key, res.val);
    }
  }

  /**
   * MF-2: Budgeted, DAG-cached staticity check for component props inside `$state` defaults.
   * Charges the shared cumulative `#steps` counter so deeply shared DAG component props cannot bypass budgets.
   */
  private isStaticStateDefaultNode(
    node: ASTNode,
    seenRefs: Set<string>,
    staticStmtCache: Map<string, boolean | "indeterminate">,
    cycleFlag: { hit: boolean },
    depth = 0,
  ): boolean | "indeterminate" {
    if (this.#exceeded || depth > OPENUI_PROJECTOR_MAX_EVAL_DEPTH || seenRefs.size > OPENUI_PROJECTOR_MAX_EVAL_DEPTH) {
      return "indeterminate";
    }
    if (++this.#steps > OPENUI_PROJECTOR_MAX_EVAL_STEPS) {
      this.#exceeded = true;
      return "indeterminate";
    }

    const combineAll = (nodes: readonly ASTNode[]): boolean | "indeterminate" => {
      let sawIndeterminate = false;
      for (const child of nodes) {
        const res = this.isStaticStateDefaultNode(child, seenRefs, staticStmtCache, cycleFlag, depth + 1);
        if (res === false) return false;
        if (res === "indeterminate") sawIndeterminate = true;
      }
      return sawIndeterminate ? "indeterminate" : true;
    };

    switch (node.k) {
      case "Str":
      case "Num":
      case "Bool":
      case "Null":
      case "Ph":
        return true;
      case "Ref": {
        const cached = staticStmtCache.get(node.n);
        if (cached !== undefined) return cached;
        if (seenRefs.has(node.n)) {
          cycleFlag.hit = true;
          return true;
        }
        const stmt = this.#program.statements.get(node.n);
        if (!stmt || stmt.isState || isQueryOrMutationStmt(stmt)) return true;
        seenRefs.add(node.n);
        const subCycle = { hit: false };
        const res = this.isStaticStateDefaultNode(stmt.expr, seenRefs, staticStmtCache, subCycle, 0);
        seenRefs.delete(node.n);
        if (subCycle.hit) cycleFlag.hit = true;
        if (res === false || (res === true && !subCycle.hit)) {
          staticStmtCache.set(node.n, res);
        }
        return res;
      }
      case "Arr":
        return combineAll(node.els);
      case "Obj":
        return combineAll(node.entries.map(([, val]) => val));
      case "Comp":
        if (OPENUI_BLOCKED_CALLS.has(node.name) || OPENUI_ACTION_CALLS.has(node.name)) return true;
        if (!node.fn && SUCO_OPENUI_COMPONENT_NAMES.has(node.name)) {
          return combineAll(node.args);
        }
        return false;
      default:
        return false;
    }
  }

  /**
   * 3-valued static legality check for `$state` default expressions (`Parser.swift:242-246`):
   * - Inspects ALL `node.args` (independent of S2 runtime arity slicing) so extra non-builtin args
   *   like `@Count([1, 2], @Random(1, 5))` deterministically return `"forbid"` -> `null`.
   * - Charges the shared cumulative `#steps` budget (MF-2) instead of resetting a fresh visit counter per call.
   * - Expands ordinary `Ref` statements in lexical top-level scope (`scoped: []`) with path cycle detection
   *   and DAG verdict caching; treats `Query`/`Mutation` refs as `"allow"` (they read as `null` at runtime).
   */
  private checkOnlyLanguageBuiltinFunctions(
    node: ASTNode,
    locals: ReadonlySet<string>,
    pathRefs: Set<string>,
    stmtVerdictCache: Map<string, BuiltinCheckVerdict>,
    cycleFlag: { hit: boolean },
    exprDepth = 0,
  ): BuiltinCheckVerdict {
    if (
      this.#exceeded ||
      exprDepth > OPENUI_PROJECTOR_MAX_EVAL_DEPTH ||
      pathRefs.size > OPENUI_PROJECTOR_MAX_EVAL_DEPTH
    ) {
      return "indeterminate";
    }
    if (++this.#steps > OPENUI_PROJECTOR_MAX_EVAL_STEPS) {
      this.#exceeded = true;
      return "indeterminate";
    }

    const combine = (nodes: readonly ASTNode[], childLocals: ReadonlySet<string>): BuiltinCheckVerdict => {
      let sawIndeterminate = false;
      for (const child of nodes) {
        const verdict = this.checkOnlyLanguageBuiltinFunctions(
          child,
          childLocals,
          pathRefs,
          stmtVerdictCache,
          cycleFlag,
          exprDepth + 1,
        );
        if (verdict === "forbid") return "forbid";
        if (verdict === "indeterminate") sawIndeterminate = true;
      }
      return sawIndeterminate ? "indeterminate" : "allow";
    };

    switch (node.k) {
      case "Comp": {
        // Swift `OpenUISourceSanitizer` rewrites blocked calls (`Image`, `Query`, `Mutation`, `@Run`)
        // to literal `null` before parsing, so they are legal `null` literals inside state default expressions.
        if (OPENUI_BLOCKED_CALLS.has(node.name)) return "allow";
        if (!OPENUI_LANGUAGE_BUILTIN_FUNCTIONS.has(node.name)) return "forbid";
        if (node.name === "Each") {
          let sawIndeterminate = false;
          const listArg = node.args[0];
          const varArg = node.args[1];
          const bodyArg = node.args[2];
          if (listArg) {
            const v = this.checkOnlyLanguageBuiltinFunctions(
              listArg,
              locals,
              pathRefs,
              stmtVerdictCache,
              cycleFlag,
              exprDepth + 1,
            );
            if (v === "forbid") return "forbid";
            if (v === "indeterminate") sawIndeterminate = true;
          }
          let bodyLocals = locals;
          if (varArg) {
            const varName = varArg.k === "Str" ? varArg.v : varArg.k === "Ref" ? varArg.n : null;
            if (varName && varName.length > 0) {
              const next = new Set(locals);
              next.add(varName);
              bodyLocals = next;
            } else if (varArg.k !== "Str" && varArg.k !== "Ref") {
              const v = this.checkOnlyLanguageBuiltinFunctions(
                varArg,
                locals,
                pathRefs,
                stmtVerdictCache,
                cycleFlag,
                exprDepth + 1,
              );
              if (v === "forbid") return "forbid";
              if (v === "indeterminate") sawIndeterminate = true;
            }
          }
          if (bodyArg) {
            const v = this.checkOnlyLanguageBuiltinFunctions(
              bodyArg,
              bodyLocals,
              pathRefs,
              stmtVerdictCache,
              cycleFlag,
              exprDepth + 1,
            );
            if (v === "forbid") return "forbid";
            if (v === "indeterminate") sawIndeterminate = true;
          }
          if (node.args.length > 3) {
            const extra = combine(node.args.slice(3), locals);
            if (extra === "forbid") return "forbid";
            if (extra === "indeterminate") sawIndeterminate = true;
          }
          return sawIndeterminate ? "indeterminate" : "allow";
        }
        return combine(node.args, locals);
      }
      case "Ref": {
        if (locals.has(node.n)) return "allow";
        if (pathRefs.has(node.n)) {
          cycleFlag.hit = true;
          return "allow";
        }
        const stmt = this.#program.statements.get(node.n);
        if (!stmt || stmt.isState || isQueryOrMutationStmt(stmt)) return "allow";
        const cached = stmtVerdictCache.get(node.n);
        if (cached !== undefined) return cached;
        pathRefs.add(node.n);
        const subCycle = { hit: false };
        const verdict = this.checkOnlyLanguageBuiltinFunctions(
          stmt.expr,
          EMPTY_STRING_SET,
          pathRefs,
          stmtVerdictCache,
          subCycle,
          0,
        );
        pathRefs.delete(node.n);
        if (subCycle.hit) cycleFlag.hit = true;
        if (verdict === "forbid" || (verdict === "allow" && !subCycle.hit)) {
          stmtVerdictCache.set(node.n, verdict);
        }
        return verdict;
      }
      case "Arr":
        return combine(node.els, locals);
      case "Obj":
        return combine(
          node.entries.map(([, val]) => val),
          locals,
        );
      case "BinOp":
        return combine([node.left, node.right], locals);
      case "UnaryOp":
        return combine([node.operand], locals);
      case "Ternary":
        return combine([node.cond, node.then, node.else], locals);
      case "Member":
        return combine([node.obj], locals);
      case "Index":
        return combine([node.obj, node.index], locals);
      case "Assign":
        return combine([node.value], locals);
      default:
        return "allow";
    }
  }

  /**
   * M4 / MF-3 expression-position evaluation for `$state` defaults (`Parser.swift:344-354`):
   * - Forbidden non-builtin calls deterministically yield `null`.
   * - Host check/evaluation budget exhaustion or 128-item truncation preserves `INDETERMINATE` (never fabricates `null`).
   * - Syncs currently active `pathRefs` into `#activeRefs` while evaluating so self-referential statements
   *   like `a = a ? "SECOND" : "BASE"` break cycles immediately instead of unfolding a second time (MF-3).
   * - Evaluates with an isolated `stateDefaultMemo` so pre-declaration reads never contaminate instance `#memo`.
   */
  private evalStateDefaultExpr(
    node: ASTNode,
    depth: number,
    pathRefs: Set<string>,
    stmtVerdictCache: Map<string, BuiltinCheckVerdict>,
    cycleFlag: { hit: boolean },
  ): EvalVal {
    const verdict = this.checkOnlyLanguageBuiltinFunctions(
      node,
      EMPTY_STRING_SET,
      new Set(pathRefs),
      stmtVerdictCache,
      { hit: false },
      0,
    );
    if (verdict === "forbid") return null;
    if (verdict === "indeterminate") return INDETERMINATE;
    const addedToActiveRefs: string[] = [];
    for (const ref of pathRefs) {
      if (!this.#activeRefs.has(ref)) {
        this.#activeRefs.add(ref);
        addedToActiveRefs.push(ref);
      }
    }
    try {
      const prevExceeded = this.#exceeded;
      const exprMemo = new Map<string, EvalVal>();
      const exprCycle = { hit: false };
      const val = this.evalNode(node, null, depth, { stateDefaultMemo: exprMemo, cycleFlag: exprCycle });
      if (exprCycle.hit) cycleFlag.hit = true;
      if (this.#exceeded && !prevExceeded) {
        return INDETERMINATE;
      }
      return val;
    } finally {
      for (const ref of addedToActiveRefs) {
        this.#activeRefs.delete(ref);
      }
    }
  }

  /**
   * M4 / MF-2 / MF-4 value-position materialization for `$state` defaults (`Materialize.swift:88-289` + `Parser.swift:327-376`):
   * distinguishes static value materialization (`Ref` expansion, `Arr` null-ref/null-comp filtering, `Obj`,
   * catalog components with required-prop validation, Swift-sanitized blocked calls as explicit `null`)
   * from runtime expression evaluation (`evalStateDefaultExpr`), charging the shared `#steps` budget.
   */
  private evalStateDefaultValue(
    node: ASTNode,
    depth: number,
    pathRefs: Set<string>,
    defaultMemo: Map<string, StateDefaultValueResult>,
    stmtVerdictCache: Map<string, BuiltinCheckVerdict>,
    staticStmtCache: Map<string, boolean | "indeterminate">,
    cycleFlag: { hit: boolean },
  ): StateDefaultValueResult {
    if (this.#exceeded || depth > OPENUI_PROJECTOR_MAX_EVAL_DEPTH || pathRefs.size > OPENUI_PROJECTOR_MAX_EVAL_DEPTH) {
      return { val: INDETERMINATE, isValueNull: false, mayDrop: true };
    }
    if (++this.#steps > OPENUI_PROJECTOR_MAX_EVAL_STEPS) {
      this.#exceeded = true;
      return { val: INDETERMINATE, isValueNull: false, mayDrop: true };
    }
    switch (node.k) {
      case "Str":
        return { val: node.v, isValueNull: false };
      case "Num":
        return { val: Number.isFinite(node.v) ? node.v : null, isValueNull: !Number.isFinite(node.v) };
      case "Bool":
        return { val: node.v, isValueNull: false };
      case "Null":
      case "Ph":
        return { val: null, isValueNull: true };
      case "RuntimeRef":
        return { val: null, isValueNull: false };
      case "Ref": {
        if (pathRefs.has(node.n)) {
          cycleFlag.hit = true;
          return { val: null, isValueNull: true };
        }
        const stmt = this.#program.statements.get(node.n);
        if (!stmt || stmt.isState) return { val: null, isValueNull: true };
        // Swift lexical sanitization replaces `Query(...)`/`Mutation(...)` with `null`, so a `Ref` pointing at
        // such a statement materializes to `null` and is filtered out when referenced inside value-position `Arr`.
        if (isQueryOrMutationStmt(stmt)) return { val: null, isValueNull: true };
        const cached = defaultMemo.get(node.n);
        if (cached !== undefined) return cached;
        pathRefs.add(node.n);
        const subCycle = { hit: false };
        const res = this.evalStateDefaultValue(
          stmt.expr,
          depth + 1,
          pathRefs,
          defaultMemo,
          stmtVerdictCache,
          staticStmtCache,
          subCycle,
        );
        pathRefs.delete(node.n);
        if (subCycle.hit) cycleFlag.hit = true;
        if (!subCycle.hit && res.val !== INDETERMINATE) {
          defaultMemo.set(node.n, res);
        }
        return res;
      }
      case "Arr": {
        const out: EvalVal[] = [];
        for (const el of node.els) {
          if (el.k === "Ph") {
            if (++this.#steps > OPENUI_PROJECTOR_MAX_EVAL_STEPS) {
              this.#exceeded = true;
              return { val: INDETERMINATE, isValueNull: false, mayDrop: true };
            }
            continue;
          }
          // Explicit `null` literals and Swift-sanitized blocked calls (`Image`/`Query`/`Mutation`/`@Run`,
          // rewritten to literal `null` before Swift parsing) preserve their array slot AND charge `#steps`.
          if (el.k === "Null" || (el.k === "Comp" && OPENUI_BLOCKED_CALLS.has(el.name))) {
            if (++this.#steps > OPENUI_PROJECTOR_MAX_EVAL_STEPS) {
              this.#exceeded = true;
              return { val: INDETERMINATE, isValueNull: false, mayDrop: true };
            }
            out.push(null);
            continue;
          }
          const itemRes = this.evalStateDefaultValue(
            el,
            depth + 1,
            pathRefs,
            defaultMemo,
            stmtVerdictCache,
            staticStmtCache,
            cycleFlag,
          );
          if (this.#exceeded) {
            return { val: INDETERMINATE, isValueNull: false, mayDrop: true };
          }
          // MF-4: If a `Comp`/`Ref` element cannot be statically determined to survive or drop (e.g. component
          // with dynamic required prop or budget exhaustion), the array's length is unknown -> propagate INDETERMINATE.
          if (itemRes.mayDrop && (el.k === "Ref" || el.k === "Comp")) {
            return { val: INDETERMINATE, isValueNull: false, mayDrop: true };
          }
          // Mirror `Materialize.swift:197-205`: drop `Ref`/`Comp` items that materialize directly to `null`,
          // while preserving explicit `Null` literals, direct Swift-sanitized calls, expression `null`s, and `INDETERMINATE`.
          if (itemRes.isValueNull && (el.k === "Ref" || el.k === "Comp")) continue;
          out.push(itemRes.val);
        }
        return { val: out, isValueNull: false };
      }
      case "Obj": {
        const out: Record<string, EvalVal> = Object.create(null) as Record<string, EvalVal>;
        for (const [k, v] of node.entries) {
          if (k === "__proto__") continue;
          const entryRes = this.evalStateDefaultValue(
            v,
            depth + 1,
            pathRefs,
            defaultMemo,
            stmtVerdictCache,
            staticStmtCache,
            cycleFlag,
          );
          out[k] = entryRes.val;
        }
        return { val: out, isValueNull: false };
      }
      case "Comp": {
        // Swift `OpenUISourceSanitizer` rewrites blocked calls (`Image`, `Query`, `Mutation`, `@Run`) to literal `null`.
        // Direct array elements are preserved in `Arr` above; references to statements holding them drop like `item = null`.
        if (OPENUI_BLOCKED_CALLS.has(node.name)) {
          return { val: null, isValueNull: true };
        }
        if (isKnownRuntimeCall(node.name)) {
          return {
            val: this.evalStateDefaultExpr(node, depth, pathRefs, stmtVerdictCache, cycleFlag),
            isValueNull: false,
          };
        }
        if (!node.fn && SUCO_OPENUI_COMPONENT_NAMES.has(node.name)) {
          const propNames = SUCO_OPENUI_COMPONENT_PROPS.get(node.name) ?? [];
          const requiredIndices = SUCO_OPENUI_COMPONENT_REQUIRED_PROPS.get(node.name);
          const requiredSet = requiredIndices ? new Set(requiredIndices) : null;
          // MF-4: Mirror `Materialize.swift:276-289` — missing required prop without schema default drops to `null`.
          if (requiredIndices) {
            for (const reqIdx of requiredIndices) {
              if (reqIdx >= node.args.length) {
                return { val: null, isValueNull: true };
              }
            }
          }
          const props: Record<string, EvalVal> = Object.create(null) as Record<string, EvalVal>;
          let hasUncertainRequiredProp = false;
          for (let i = 0; i < node.args.length && i < propNames.length; i++) {
            const propName = propNames[i]!;
            const isRequired = requiredSet?.has(i) === true;
            const isHiddenProp =
              propName === "action" ||
              (node.name === "Popover" && propName === "content") ||
              (node.name === "Flashcard" && propName === "back") ||
              (node.name === "SubmitButton" && (propName === "actionId" || propName === "message"));
            if (isHiddenProp && !isRequired) {
              continue;
            }
            const arg = node.args[i]!;
            const staticVerdict = this.isStaticStateDefaultNode(arg, new Set(pathRefs), staticStmtCache, cycleFlag);
            if (staticVerdict !== true) {
              if (isRequired) {
                hasUncertainRequiredProp = true;
              } else if (!isHiddenProp) {
                props[propName] = INDETERMINATE;
              }
              continue;
            }
            const propRes = this.evalStateDefaultValue(
              arg,
              depth + 1,
              pathRefs,
              defaultMemo,
              stmtVerdictCache,
              staticStmtCache,
              cycleFlag,
            );
            if (isRequired) {
              if (propRes.val === INDETERMINATE) {
                hasUncertainRequiredProp = true;
                continue;
              }
              if (propRes.val === null) {
                return { val: null, isValueNull: true };
              }
            }
            if (!isHiddenProp) {
              props[propName] = propRes.val;
            }
          }
          if (hasUncertainRequiredProp) {
            return { val: INDETERMINATE, isValueNull: false, mayDrop: true };
          }
          return {
            val: { [OPENUI_ELEMENT_BRAND]: true, name: node.name, props },
            isValueNull: false,
          };
        }
        // Unknown function or unknown component materializes to `.null` (`Materialize.swift:235-244`).
        return { val: null, isValueNull: true };
      }
      default:
        return {
          val: this.evalStateDefaultExpr(node, depth, pathRefs, stmtVerdictCache, cycleFlag),
          isValueNull: false,
        };
    }
  }

  get exceeded(): boolean {
    return this.#exceeded;
  }

  evaluateEntry(): EvalVal {
    if (!this.#program.entryId) return null;
    const stmt = this.#program.statements.get(this.#program.entryId);
    if (!stmt) return null;
    return this.evalNode(stmt.expr, null, 0);
  }

  private evalNode(
    node: ASTNode,
    locals: ReadonlyMap<string, EvalVal> | null,
    depth: number,
    options?: EvalOptions,
  ): EvalVal {
    if (this.#exceeded) return INDETERMINATE;
    if (depth > OPENUI_PROJECTOR_MAX_EVAL_DEPTH || ++this.#steps > OPENUI_PROJECTOR_MAX_EVAL_STEPS) {
      this.#exceeded = true;
      return INDETERMINATE;
    }

    switch (node.k) {
      case "Str":
        return node.v;
      case "Num":
        return Number.isFinite(node.v) ? node.v : null;
      case "Bool":
        return node.v;
      case "Null":
      case "Ph":
      case "RuntimeRef":
        return null;
      case "StateRef":
        // S1: `$state` always reads from `#stateDefaults`, never shadowed by `@Each` locals.
        return this.#stateDefaults.has(node.n) ? (this.#stateDefaults.get(node.n) ?? null) : null;
      case "Ref": {
        if (locals?.has(node.n)) return locals.get(node.n) ?? null;
        const memo = options?.stateDefaultMemo ?? this.#memo;
        if (memo.has(node.n)) return memo.get(node.n) ?? null;
        const stmt = this.#program.statements.get(node.n);
        if (!stmt || stmt.isState) return null;
        if (this.#activeRefs.has(node.n)) {
          if (options?.cycleFlag) options.cycleFlag.hit = true;
          return null;
        }
        if (isQueryOrMutationStmt(stmt)) return null;
        this.#activeRefs.add(node.n);
        const subCycle = { hit: false };
        const childOptions: EvalOptions | undefined = options?.cycleFlag
          ? { ...options, cycleFlag: subCycle }
          : options;
        // S1: Top-level statements evaluate in their own lexical scope (`locals = null`, mirroring
        // `Materialize.swift:140-146` `scoped: []`) so they never capture a caller's `@Each` loop variable.
        const val = this.evalNode(stmt.expr, null, depth + 1, childOptions);
        this.#activeRefs.delete(node.n);
        if (subCycle.hit && options?.cycleFlag) options.cycleFlag.hit = true;
        // Only cache cycle-free results so path-dependent values under active ancestor refs never poison siblings.
        if (!this.#exceeded && !subCycle.hit) memo.set(node.n, val);
        return val;
      }
      case "Arr": {
        const out: EvalVal[] = [];
        for (const el of node.els) {
          out.push(this.evalNode(el, locals, depth + 1, options));
        }
        return out;
      }
      case "Obj": {
        const out: Record<string, EvalVal> = Object.create(null) as Record<string, EvalVal>;
        for (const [k, v] of node.entries) {
          out[k] = this.evalNode(v, locals, depth + 1, options);
        }
        return out;
      }
      case "UnaryOp": {
        const operand = this.evalNode(node.operand, locals, depth + 1, options);
        if (operand === INDETERMINATE) return INDETERMINATE;
        if (node.op === "!") return !isTruthy(operand);
        if (node.op === "-") {
          const n = toFiniteNumber(operand);
          return n === null ? null : -n;
        }
        if (node.op === "+") return toFiniteNumber(operand);
        return null;
      }
      case "BinOp": {
        const left = this.evalNode(node.left, locals, depth + 1, options);
        if (left === INDETERMINATE) return INDETERMINATE;
        if (node.op === "&&") return isTruthy(left) ? this.evalNode(node.right, locals, depth + 1, options) : left;
        if (node.op === "||") return isTruthy(left) ? left : this.evalNode(node.right, locals, depth + 1, options);
        const right = this.evalNode(node.right, locals, depth + 1, options);
        if (right === INDETERMINATE) return INDETERMINATE;
        switch (node.op) {
          case "+": {
            if (typeof left === "string" || typeof right === "string") {
              const ls = toDisplayString(left) ?? "";
              const rs = toDisplayString(right) ?? "";
              if (!this.#stringBudget.charge(ls.length + rs.length)) return INDETERMINATE;
              return `${ls}${rs}`;
            }
            const ln = toFiniteNumber(left);
            const rn = toFiniteNumber(right);
            return ln !== null && rn !== null ? ln + rn : null;
          }
          case "-": {
            const ln = toFiniteNumber(left);
            const rn = toFiniteNumber(right);
            return ln !== null && rn !== null ? ln - rn : null;
          }
          case "*": {
            const ln = toFiniteNumber(left);
            const rn = toFiniteNumber(right);
            return ln !== null && rn !== null ? ln * rn : null;
          }
          case "/": {
            const ln = toFiniteNumber(left);
            const rn = toFiniteNumber(right);
            return ln !== null && rn !== null && rn !== 0 ? ln / rn : null;
          }
          case "%": {
            const ln = toFiniteNumber(left);
            const rn = toFiniteNumber(right);
            return ln !== null && rn !== null && rn !== 0 ? ln % rn : null;
          }
          case "==":
          case "===":
            return left === right;
          case "!=":
          case "!==":
            return left !== right;
          case ">": {
            const ln = toFiniteNumber(left);
            const rn = toFiniteNumber(right);
            return ln !== null && rn !== null ? ln > rn : false;
          }
          case ">=": {
            const ln = toFiniteNumber(left);
            const rn = toFiniteNumber(right);
            return ln !== null && rn !== null ? ln >= rn : false;
          }
          case "<": {
            const ln = toFiniteNumber(left);
            const rn = toFiniteNumber(right);
            return ln !== null && rn !== null ? ln < rn : false;
          }
          case "<=": {
            const ln = toFiniteNumber(left);
            const rn = toFiniteNumber(right);
            return ln !== null && rn !== null ? ln <= rn : false;
          }
          default:
            return null;
        }
      }
      case "Ternary": {
        const cond = this.evalNode(node.cond, locals, depth + 1, options);
        // Conservative taint rule: never guess a branch when the condition depends on an indeterminate value!
        if (cond === INDETERMINATE) return INDETERMINATE;
        return this.evalNode(isTruthy(cond) ? node.then : node.else, locals, depth + 1, options);
      }
      case "Member": {
        const obj = this.evalNode(node.obj, locals, depth + 1, options);
        if (obj === INDETERMINATE) return INDETERMINATE;
        if (isPlainObject(obj) && Object.hasOwn(obj, node.field)) {
          return obj[node.field] ?? null;
        }
        if (Array.isArray(obj)) {
          if (node.field === "length") return obj.length;
          // MF-4: Match upstream `Evaluator.swift:310-322` — 1:1 map preserving array length & slot positions.
          const plucked: EvalVal[] = [];
          for (const item of obj) {
            if (item === INDETERMINATE) {
              plucked.push(INDETERMINATE);
            } else if (isPlainObject(item) && Object.hasOwn(item, node.field)) {
              plucked.push(item[node.field] ?? null);
            } else {
              plucked.push(null);
            }
          }
          return plucked;
        }
        if (typeof obj === "string" && node.field === "length") return obj.length;
        return null;
      }
      case "Index": {
        const obj = this.evalNode(node.obj, locals, depth + 1, options);
        const idx = this.evalNode(node.index, locals, depth + 1, options);
        if (obj === INDETERMINATE || idx === INDETERMINATE) return INDETERMINATE;
        if (Array.isArray(obj)) {
          const n = toFiniteNumber(idx);
          if (n !== null && Number.isInteger(n) && n >= 0 && n < obj.length) return obj[n] ?? null;
          return null;
        }
        if (isPlainObject(obj) && typeof idx === "string" && Object.hasOwn(obj, idx)) {
          return obj[idx] ?? null;
        }
        return null;
      }
      case "Assign":
        return null;
      case "Comp": {
        if (OPENUI_BLOCKED_CALLS.has(node.name) || OPENUI_ACTION_CALLS.has(node.name)) return null;
        if (node.name === "Each") {
          const listArg = node.args[0];
          const varArg = node.args[1];
          const bodyArg = node.args[2];
          if (!listArg || !varArg || !bodyArg) return [];
          // MF-4: Match upstream `Materialize.swift:378-392` & `Evaluator.swift:446-463`:
          // accept both string literal (`"x"`) and identifier (`x`) loop variables; reject empty names.
          const varName = varArg.k === "Str" ? varArg.v : varArg.k === "Ref" ? varArg.n : null;
          if (!varName || varName.length === 0) return [];
          const list = this.evalNode(listArg, locals, depth + 1, options);
          if (list === INDETERMINATE) return INDETERMINATE;
          if (!Array.isArray(list)) return [];
          // Semantic truncation must propagate INDETERMINATE rather than returning a truncated array that could
          // falsify downstream `@Count` or conditional branches.
          if (list.length > OPENUI_PROJECTOR_MAX_EACH_ITEMS) return INDETERMINATE;
          const out: EvalVal[] = [];
          for (let i = 0; i < list.length; i++) {
            if (this.#exceeded) return INDETERMINATE;
            const childLocals = new Map<string, EvalVal>(locals ?? []);
            childLocals.set(varName, list[i] ?? null);
            out.push(this.evalNode(bodyArg, childLocals, depth + 1, options));
          }
          if (this.#exceeded) return INDETERMINATE;
          return out;
        }
        // Component call vs builtin/library function call
        const isComponent = !node.fn && SUCO_OPENUI_COMPONENT_NAMES.has(node.name);
        if (!isComponent) {
          // S2: Trim excess arguments before evaluating them so ignored trailing args (e.g. `@Max([1,2], @Random(1,9))`)
          // neither consume evaluation budget nor inject `INDETERMINATE`.
          const maxArity =
            OPENUI_LANGUAGE_BUILTIN_ARITY.get(node.name) ?? SUCO_OPENUI_FUNCTION_ARITY.get(node.name)?.max;
          const activeArgs =
            maxArity !== undefined && Number.isFinite(maxArity) ? node.args.slice(0, maxArity) : node.args;
          const evalArgs = activeArgs.map((arg) => this.evalNode(arg, locals, depth + 1, options));
          return this.#evalBuiltin(node.name, evalArgs, this.#stringBudget);
        }
        const propNames = SUCO_OPENUI_COMPONENT_PROPS.get(node.name) ?? [];
        const props: Record<string, EvalVal> = Object.create(null) as Record<string, EvalVal>;
        for (let i = 0; i < node.args.length && i < propNames.length; i++) {
          const propName = propNames[i]!;
          // Never evaluate `action`, `Popover.content`, `Flashcard.back`, or `SubmitButton` actionId/message
          // during initial visible search projection.
          if (
            propName === "action" ||
            (node.name === "Popover" && propName === "content") ||
            (node.name === "Flashcard" && propName === "back") ||
            (node.name === "SubmitButton" && (propName === "actionId" || propName === "message"))
          ) {
            continue;
          }
          props[propName] = this.evalNode(node.args[i]!, locals, depth + 1, options);
        }
        return { [OPENUI_ELEMENT_BRAND]: true, name: node.name, props };
      }
    }
  }
}
