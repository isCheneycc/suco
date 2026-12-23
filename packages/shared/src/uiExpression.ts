// Zero-eval safe AST expression compiler and evaluator for Suco Generative UI Runtime.
// Pure TS: no Node built-ins, no DOM, no Intl, no eval / new Function (QuickJS-safe).

export const UI_EXPR_MAX_SOURCE_LENGTH = 1024;
export const UI_EXPR_MAX_AST_NODES = 128;
export const UI_EXPR_MAX_DEPTH = 16;
export const UI_EXPR_MAX_STEPS = 2_000;
export const UI_EXPR_MAX_ARRAY_LENGTH = 200;
export const UI_EXPR_MAX_STRING_LENGTH = 4_096;
export const UI_EXPR_MAX_OBJECT_KEYS = 32;
export const UI_EXPR_MAX_CALL_ARGS = 8;
export const UI_EXPR_MAX_ARROW_PARAMS = 2;
/** Maximum nested array/object container depth permitted in expression values (primitives = depth 0). */
export const UI_EXPR_MAX_VALUE_DEPTH = 4;
/** Maximum container/element visits permitted during value depth verification in one evaluation. */
export const UI_EXPR_MAX_DEPTH_CHECK_VISITS = 8_192;
/** Default shared document-level evaluation budget across `computed`, conditions, and templates. */
export const UI_EXPR_DOC_MAX_STEPS = 4_000;
export const UI_EXPR_DOC_MAX_ALLOCATED_CHARS = 64 * 1024;
export const UI_EXPR_DOC_MAX_ALLOCATED_ELEMENTS = 1_024;
export const UI_EXPR_DOC_MAX_DEPTH_CHECK_VISITS = 16_384;

const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const SURROGATE_UNIT_RE = /[\uD800-\uDFFF]/;
const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** Matches `isSafeUiKey` in `uiBlockCompiler.ts` so collected dependency keys match inbound guard rules 1:1. */
const SAFE_UI_DEP_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;

const FORBIDDEN_EXPR_KEYS = new Set([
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

const DISALLOWED_IDENTIFIERS = new Set([
  "true",
  "false",
  "null",
  "undefined",
  "NaN",
  "Infinity",
  "this",
  "super",
  "new",
  "delete",
  "typeof",
  "void",
  "in",
  "instanceof",
  "class",
  "function",
  "var",
  "let",
  "const",
  "return",
  "throw",
  "try",
  "catch",
  "finally",
  "while",
  "for",
  "do",
  "switch",
  "case",
  "break",
  "continue",
  "if",
  "else",
  "with",
  "debugger",
  "await",
  "yield",
  "import",
  "export",
  "default",
  "eval",
  "arguments",
  "globalThis",
  "window",
  "self",
  "Function",
  "Object",
  "Array",
  "Reflect",
  "Proxy",
  "Promise",
  "process",
  "require",
  "module",
]);

export type UiExprPrimitive = null | boolean | number | string;
export type UiExprValue = UiExprPrimitive | readonly UiExprValue[] | { readonly [key: string]: UiExprValue };

export type UiExprUnaryOp = "-" | "+" | "!";
export type UiExprBinaryOp = "+" | "-" | "*" | "/" | "%" | "===" | "!==" | "<" | "<=" | ">" | ">=";
export type UiExprLogicalOp = "&&" | "||" | "??";

export type UiExprFunctionName =
  | "abs"
  | "min"
  | "max"
  | "round"
  | "floor"
  | "ceil"
  | "sqrt"
  | "pow"
  | "clamp"
  | "lerp"
  | "fixed"
  | "percent"
  | "formatNumber"
  | "str"
  | "num"
  | "lower"
  | "upper"
  | "trim"
  | "hsl"
  | "rgb"
  | "mixColor"
  | "len"
  | "sum"
  | "avg"
  | "count"
  | "filter"
  | "map"
  | "sortBy"
  | "reduce"
  | "slice"
  | "includes"
  | "join";

export type UiExprMethodName =
  | "sum"
  | "avg"
  | "count"
  | "filter"
  | "map"
  | "sortBy"
  | "reduce"
  | "slice"
  | "includes"
  | "join";

export interface UiExprObjectEntry {
  readonly key: string;
  readonly value: UiExprNode;
}

export type UiExprNode =
  | { readonly type: "lit"; readonly value: UiExprPrimitive }
  | { readonly type: "id"; readonly name: string }
  | { readonly type: "array"; readonly items: readonly UiExprNode[] }
  | { readonly type: "object"; readonly entries: readonly UiExprObjectEntry[] }
  | { readonly type: "member"; readonly object: UiExprNode; readonly property: string }
  | { readonly type: "index"; readonly object: UiExprNode; readonly index: UiExprNode }
  | { readonly type: "unary"; readonly op: UiExprUnaryOp; readonly arg: UiExprNode }
  | { readonly type: "binary"; readonly op: UiExprBinaryOp; readonly left: UiExprNode; readonly right: UiExprNode }
  | { readonly type: "logical"; readonly op: UiExprLogicalOp; readonly left: UiExprNode; readonly right: UiExprNode }
  | {
      readonly type: "cond";
      readonly test: UiExprNode;
      readonly consequent: UiExprNode;
      readonly alternate: UiExprNode;
    }
  | { readonly type: "call"; readonly callee: UiExprFunctionName; readonly args: readonly UiExprNode[] }
  | {
      readonly type: "method";
      readonly target: UiExprNode;
      readonly method: UiExprMethodName;
      readonly args: readonly UiExprNode[];
    }
  | { readonly type: "arrow"; readonly params: readonly string[]; readonly body: UiExprNode };

export type UiExprCompileResult =
  | {
      readonly ok: true;
      readonly ast: UiExprNode;
      readonly deps: readonly string[];
      readonly nodeCount: number;
      readonly maxDepth: number;
    }
  | {
      readonly ok: false;
      readonly reason: string;
    };

export type UiExprEvalResult =
  | {
      readonly ok: true;
      readonly value: UiExprValue;
      readonly steps: number;
    }
  | {
      readonly ok: false;
      readonly reason: string;
    };

export interface UiEvalBudgetLimits {
  readonly maxSteps?: number;
  readonly maxAllocatedChars?: number;
  readonly maxAllocatedElements?: number;
  readonly maxValueDepth?: number;
  readonly maxDepthCheckVisits?: number;
}

export interface UiEvalBudget {
  readonly maxSteps: number;
  readonly maxAllocatedChars: number;
  readonly maxAllocatedElements: number;
  readonly maxValueDepth: number;
  readonly maxDepthCheckVisits: number;
  steps: number;
  allocatedChars: number;
  allocatedElements: number;
  depthCheckVisits: number;
  exceeded: boolean;
  reason: string | null;
}

function clampBudgetLimit(requested: number | undefined, fallback: number, cap: number): number {
  if (requested === undefined || !Number.isFinite(requested)) return fallback;
  return Math.max(1, Math.min(cap, Math.floor(requested)));
}

/** Creates a shared mutable evaluation budget spanning one immutable document render pass. */
export function createUiEvalBudget(limits?: UiEvalBudgetLimits): UiEvalBudget {
  return {
    maxSteps: clampBudgetLimit(limits?.maxSteps, UI_EXPR_DOC_MAX_STEPS, UI_EXPR_DOC_MAX_STEPS * 4),
    maxAllocatedChars: clampBudgetLimit(
      limits?.maxAllocatedChars,
      UI_EXPR_DOC_MAX_ALLOCATED_CHARS,
      UI_EXPR_DOC_MAX_ALLOCATED_CHARS * 4,
    ),
    maxAllocatedElements: clampBudgetLimit(
      limits?.maxAllocatedElements,
      UI_EXPR_DOC_MAX_ALLOCATED_ELEMENTS,
      UI_EXPR_DOC_MAX_ALLOCATED_ELEMENTS * 4,
    ),
    maxValueDepth: clampBudgetLimit(limits?.maxValueDepth, UI_EXPR_MAX_VALUE_DEPTH, UI_EXPR_MAX_VALUE_DEPTH * 2),
    maxDepthCheckVisits: clampBudgetLimit(
      limits?.maxDepthCheckVisits,
      UI_EXPR_DOC_MAX_DEPTH_CHECK_VISITS,
      UI_EXPR_DOC_MAX_DEPTH_CHECK_VISITS * 4,
    ),
    steps: 0,
    allocatedChars: 0,
    allocatedElements: 0,
    depthCheckVisits: 0,
    exceeded: false,
    reason: null,
  };
}

export interface EvaluateUiExpressionOptions {
  /** Maximum execution steps for this evaluation (clamped to `1..UI_EXPR_MAX_STEPS`). */
  readonly maxSteps?: number;
  /** Optional raw state record exposed as `state.<key>` alongside top-level `scope` lookups. */
  readonly state?: Readonly<Record<string, unknown>>;
  /** Optional shared document-level evaluation budget accumulated across sibling expressions. */
  readonly budget?: UiEvalBudget;
}

export interface UiExpressionDeps {
  /** Raw state keys referenced explicitly via `state.<key>` or `state["<key>"]`. */
  readonly stateDeps: readonly string[];
  /** Unqualified top-level scope identifiers (may resolve to `initialState` or `computed`). */
  readonly scopeDeps: readonly string[];
}

interface CallableSpec {
  readonly minArgs: number;
  readonly maxArgs: number;
  /** Index of the callback argument when the function accepts/requires an arrow function. */
  readonly arrowArgIndex?: number;
  /** When true, the argument at `arrowArgIndex` MUST be an arrow function. */
  readonly requireArrow?: boolean;
}

const FUNCTION_SPECS: Readonly<Record<UiExprFunctionName, CallableSpec>> = {
  // Math
  abs: { minArgs: 1, maxArgs: 1 },
  min: { minArgs: 1, maxArgs: UI_EXPR_MAX_CALL_ARGS },
  max: { minArgs: 1, maxArgs: UI_EXPR_MAX_CALL_ARGS },
  round: { minArgs: 1, maxArgs: 2 },
  floor: { minArgs: 1, maxArgs: 1 },
  ceil: { minArgs: 1, maxArgs: 1 },
  sqrt: { minArgs: 1, maxArgs: 1 },
  pow: { minArgs: 2, maxArgs: 2 },
  clamp: { minArgs: 3, maxArgs: 3 },
  lerp: { minArgs: 3, maxArgs: 3 },
  // Formatting & conversion
  fixed: { minArgs: 1, maxArgs: 2 },
  percent: { minArgs: 1, maxArgs: 2 },
  formatNumber: { minArgs: 1, maxArgs: 2 },
  str: { minArgs: 1, maxArgs: 1 },
  num: { minArgs: 1, maxArgs: 2 },
  lower: { minArgs: 1, maxArgs: 1 },
  upper: { minArgs: 1, maxArgs: 1 },
  trim: { minArgs: 1, maxArgs: 1 },
  // Color
  hsl: { minArgs: 3, maxArgs: 4 },
  rgb: { minArgs: 3, maxArgs: 4 },
  mixColor: { minArgs: 3, maxArgs: 3 },
  // Collections
  len: { minArgs: 1, maxArgs: 1 },
  sum: { minArgs: 1, maxArgs: 2, arrowArgIndex: 1 },
  avg: { minArgs: 1, maxArgs: 2, arrowArgIndex: 1 },
  count: { minArgs: 1, maxArgs: 2, arrowArgIndex: 1 },
  filter: { minArgs: 2, maxArgs: 2, arrowArgIndex: 1, requireArrow: true },
  map: { minArgs: 2, maxArgs: 2, arrowArgIndex: 1, requireArrow: true },
  sortBy: { minArgs: 2, maxArgs: 3, arrowArgIndex: 1 },
  reduce: { minArgs: 3, maxArgs: 3, arrowArgIndex: 1, requireArrow: true },
  slice: { minArgs: 2, maxArgs: 3 },
  includes: { minArgs: 2, maxArgs: 2 },
  join: { minArgs: 1, maxArgs: 2 },
};

const METHOD_SPECS: Readonly<Record<UiExprMethodName, CallableSpec>> = {
  sum: { minArgs: 0, maxArgs: 1, arrowArgIndex: 0 },
  avg: { minArgs: 0, maxArgs: 1, arrowArgIndex: 0 },
  count: { minArgs: 0, maxArgs: 1, arrowArgIndex: 0 },
  filter: { minArgs: 1, maxArgs: 1, arrowArgIndex: 0, requireArrow: true },
  map: { minArgs: 1, maxArgs: 1, arrowArgIndex: 0, requireArrow: true },
  sortBy: { minArgs: 1, maxArgs: 2, arrowArgIndex: 0 },
  reduce: { minArgs: 2, maxArgs: 2, arrowArgIndex: 0, requireArrow: true },
  slice: { minArgs: 1, maxArgs: 2 },
  includes: { minArgs: 1, maxArgs: 1 },
  join: { minArgs: 0, maxArgs: 1 },
};

const UNARY_OPS = new Set<string>(["-", "+", "!"]);
const BINARY_OPS = new Set<string>(["+", "-", "*", "/", "%", "===", "!==", "<", "<=", ">", ">="]);
const LOGICAL_OPS = new Set<string>(["&&", "||", "??"]);

/** True when `name` is a reserved keyword, forbidden prototype key, disallowed global, or `"state"`. */
export function isReservedUiExprIdentifier(name: string): boolean {
  return name === "state" || FORBIDDEN_EXPR_KEYS.has(name) || DISALLOWED_IDENTIFIERS.has(name);
}

/** True when `key` is forbidden from object/property access (prototype-chain keys). */
export function isForbiddenUiExprKey(key: string): boolean {
  return FORBIDDEN_EXPR_KEYS.has(key);
}

function isWellFormedUnicode(value: string): boolean {
  return !LONE_SURROGATE_RE.test(value);
}

function normalizeZero(n: number): number {
  return n === 0 ? 0 : n;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isValidIdent(name: unknown): name is string {
  return (
    typeof name === "string" &&
    name.length >= 1 &&
    name.length <= 64 &&
    IDENT_RE.test(name) &&
    !FORBIDDEN_EXPR_KEYS.has(name) &&
    !DISALLOWED_IDENTIFIERS.has(name)
  );
}

function isValidPropertyIdent(name: unknown): name is string {
  return (
    typeof name === "string" &&
    name.length >= 1 &&
    name.length <= 64 &&
    IDENT_RE.test(name) &&
    !FORBIDDEN_EXPR_KEYS.has(name)
  );
}

// ---------- Tokenizer ----------

type TokenKind = "number" | "string" | "ident" | "punct" | "eof";

interface Token {
  readonly kind: TokenKind;
  readonly value: string | number;
  readonly pos: number;
}

class ExprError extends Error {
  readonly reason: string;
  constructor(reason: string) {
    super(reason);
    this.reason = reason;
  }
}

function failExpr(reason: string): never {
  throw new ExprError(reason);
}

function isDigit(code: number): boolean {
  return code >= 0x30 && code <= 0x39;
}

function isIdentStart(code: number): boolean {
  return (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a) || code === 0x5f;
}

function isIdentPart(code: number): boolean {
  return isIdentStart(code) || isDigit(code);
}

function isHexDigit(code: number): boolean {
  return (code >= 0x30 && code <= 0x39) || (code >= 0x41 && code <= 0x46) || (code >= 0x61 && code <= 0x66);
}

function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  const len = source.length;
  let i = 0;

  while (i < len) {
    const ch = source.charCodeAt(i);
    // Skip ASCII whitespace.
    if (ch === 0x20 || ch === 0x09 || ch === 0x0a || ch === 0x0d) {
      i += 1;
      continue;
    }

    const start = i;

    // Number literal: `123`, `3.14`, `.5`, `1e-3`.
    if (isDigit(ch) || (ch === 0x2e && i + 1 < len && isDigit(source.charCodeAt(i + 1)))) {
      if (ch === 0x30 && i + 1 < len) {
        const next = source.charCodeAt(i + 1);
        // Reject hex/octal/binary/leading-zero integers.
        if (
          next === 0x78 ||
          next === 0x58 ||
          next === 0x6f ||
          next === 0x4f ||
          next === 0x62 ||
          next === 0x42 ||
          isDigit(next)
        ) {
          failExpr("invalid_number");
        }
      }
      let hasDot = false;
      while (i < len && isDigit(source.charCodeAt(i))) i += 1;
      if (i < len && source.charCodeAt(i) === 0x2e) {
        hasDot = true;
        i += 1;
        while (i < len && isDigit(source.charCodeAt(i))) i += 1;
      }
      if (i < len && (source.charCodeAt(i) === 0x65 || source.charCodeAt(i) === 0x45)) {
        i += 1;
        if (i < len && (source.charCodeAt(i) === 0x2b || source.charCodeAt(i) === 0x2d)) i += 1;
        const expStart = i;
        while (i < len && isDigit(source.charCodeAt(i))) i += 1;
        if (i === expStart) failExpr("invalid_number");
      }
      // Reject trailing dot (`1..2`) or identifier suffix (`123abc`, `10n`).
      if (i < len) {
        const tail = source.charCodeAt(i);
        if ((hasDot && tail === 0x2e) || isIdentStart(tail) || tail === 0x24) {
          failExpr("invalid_number");
        }
      }
      const rawNum = source.slice(start, i);
      const parsed = Number(rawNum);
      if (!Number.isFinite(parsed)) failExpr("invalid_number");
      tokens.push({ kind: "number", value: normalizeZero(parsed), pos: start });
      continue;
    }

    // String literal (`'...'` or `"..."`).
    if (ch === 0x22 || ch === 0x27) {
      const quote = ch;
      i += 1;
      let out = "";
      let closed = false;
      while (i < len) {
        const c = source.charCodeAt(i);
        if (c === quote) {
          i += 1;
          closed = true;
          break;
        }
        if (c === 0x0a || c === 0x0d || c === 0x2028 || c === 0x2029) {
          failExpr("unterminated_string");
        }
        if (c === 0x5c) {
          i += 1;
          if (i >= len) failExpr("unterminated_string");
          const esc = source.charCodeAt(i);
          i += 1;
          switch (esc) {
            case 0x22:
              out += '"';
              break;
            case 0x27:
              out += "'";
              break;
            case 0x5c:
              out += "\\";
              break;
            case 0x6e:
              out += "\n";
              break;
            case 0x72:
              out += "\r";
              break;
            case 0x74:
              out += "\t";
              break;
            case 0x62:
              out += "\b";
              break;
            case 0x66:
              out += "\f";
              break;
            case 0x76:
              out += "\v";
              break;
            case 0x30:
              if (i < len && isDigit(source.charCodeAt(i))) failExpr("invalid_escape");
              out += "\0";
              break;
            case 0x75: {
              if (i < len && source.charCodeAt(i) === 0x7b) {
                i += 1;
                const hexStart = i;
                while (i < len && isHexDigit(source.charCodeAt(i)) && i - hexStart <= 6) i += 1;
                if (i === hexStart || i >= len || source.charCodeAt(i) !== 0x7d) failExpr("invalid_escape");
                const cp = Number.parseInt(source.slice(hexStart, i), 16);
                i += 1;
                if (!Number.isInteger(cp) || cp < 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
                  failExpr("invalid_escape");
                }
                out += String.fromCodePoint(cp);
              } else {
                if (i + 4 > len) failExpr("invalid_escape");
                for (let k = 0; k < 4; k++) {
                  if (!isHexDigit(source.charCodeAt(i + k))) failExpr("invalid_escape");
                }
                const unit = Number.parseInt(source.slice(i, i + 4), 16);
                i += 4;
                out += String.fromCharCode(unit);
              }
              break;
            }
            default:
              failExpr("invalid_escape");
          }
        } else {
          out += source[i]!;
          i += 1;
        }
        if (out.length > UI_EXPR_MAX_STRING_LENGTH) failExpr("max_string_length_exceeded");
      }
      if (!closed) failExpr("unterminated_string");
      if (!isWellFormedUnicode(out)) failExpr("invalid_unicode");
      tokens.push({ kind: "string", value: out, pos: start });
      continue;
    }

    // Identifier / keyword.
    if (isIdentStart(ch)) {
      i += 1;
      while (i < len && isIdentPart(source.charCodeAt(i))) i += 1;
      if (i < len && source.charCodeAt(i) === 0x24) failExpr("unexpected_token");
      const name = source.slice(start, i);
      if (name.length > 64) failExpr("identifier_too_long");
      tokens.push({ kind: "ident", value: name, pos: start });
      continue;
    }

    // Operators and punctuation.
    const tri = source.slice(i, i + 3);
    if (tri === "===" || tri === "!==") {
      tokens.push({ kind: "punct", value: tri, pos: start });
      i += 3;
      continue;
    }
    const bi = source.slice(i, i + 2);
    if (bi === "<=" || bi === ">=" || bi === "&&" || bi === "||" || bi === "??" || bi === "=>") {
      tokens.push({ kind: "punct", value: bi, pos: start });
      i += 2;
      continue;
    }
    if (
      bi === "==" ||
      bi === "!=" ||
      bi === "++" ||
      bi === "--" ||
      bi === "**" ||
      bi === "+=" ||
      bi === "-=" ||
      bi === "*=" ||
      bi === "/=" ||
      bi === "%=" ||
      bi === "<<" ||
      bi === ">>"
    ) {
      failExpr("unsupported_operator");
    }

    const single = source[i]!;
    if ("+-*/%!?:.,()[]{}<>".includes(single)) {
      tokens.push({ kind: "punct", value: single, pos: start });
      i += 1;
      continue;
    }
    if (single === "=" || single === "&" || single === "|" || single === "^" || single === "~") {
      failExpr("unsupported_operator");
    }
    failExpr("unexpected_token");
  }

  tokens.push({ kind: "eof", value: "", pos: len });
  return tokens;
}

// ---------- Recursive Descent Parser ----------

class Parser {
  readonly #tokens: readonly Token[];
  #pos = 0;
  nodeCount = 0;
  maxDepth = 0;

  constructor(tokens: readonly Token[]) {
    this.#tokens = tokens;
  }

  #peek(offset = 0): Token {
    return this.#tokens[this.#pos + offset] ?? this.#tokens[this.#tokens.length - 1]!;
  }

  #advance(): Token {
    const tok = this.#peek(0);
    if (this.#pos < this.#tokens.length - 1) this.#pos += 1;
    return tok;
  }

  #matchPunct(value: string): boolean {
    const tok = this.#peek(0);
    if (tok.kind === "punct" && tok.value === value) {
      this.#advance();
      return true;
    }
    return false;
  }

  #expectPunct(value: string): void {
    if (!this.#matchPunct(value)) failExpr("unexpected_token");
  }

  #enter(depth: number): void {
    if (depth > UI_EXPR_MAX_DEPTH) failExpr("max_depth_exceeded");
    if (depth > this.maxDepth) this.maxDepth = depth;
  }

  #node<T extends UiExprNode>(depth: number, node: T): T {
    this.#enter(depth);
    this.nodeCount += 1;
    if (this.nodeCount > UI_EXPR_MAX_AST_NODES) failExpr("max_ast_nodes_exceeded");
    return node;
  }

  parse(): UiExprNode {
    const ast = this.#parseConditional(1);
    if (this.#peek(0).kind !== "eof") {
      if (this.#peek(0).kind === "punct" && this.#peek(0).value === "=>") {
        failExpr("arrow_not_allowed_here");
      }
      failExpr("unexpected_token");
    }
    return ast;
  }

  /** Parses an argument inside a call/method; allows arrow functions only when `allowArrow` is true. */
  #parseArg(depth: number, allowArrow: boolean): UiExprNode {
    if (this.#looksLikeArrow()) {
      if (!allowArrow) failExpr("arrow_not_allowed_here");
      return this.#parseArrow(depth);
    }
    return this.#parseConditional(depth);
  }

  #looksLikeArrow(): boolean {
    const first = this.#peek(0);
    if (first.kind === "ident") {
      const next = this.#peek(1);
      return next.kind === "punct" && next.value === "=>";
    }
    if (first.kind === "punct" && first.value === "(") {
      let offset = 1;
      let tok = this.#peek(offset);
      if (tok.kind === "punct" && tok.value === ")") {
        const after = this.#peek(offset + 1);
        return after.kind === "punct" && after.value === "=>";
      }
      let paramCount = 0;
      while (tok.kind === "ident") {
        paramCount += 1;
        if (paramCount > UI_EXPR_MAX_ARROW_PARAMS + 1) break;
        offset += 1;
        tok = this.#peek(offset);
        if (tok.kind === "punct" && tok.value === ",") {
          offset += 1;
          tok = this.#peek(offset);
          continue;
        }
        if (tok.kind === "punct" && tok.value === ")") {
          const after = this.#peek(offset + 1);
          return after.kind === "punct" && after.value === "=>";
        }
        return false;
      }
    }
    return false;
  }

  #parseArrow(depth: number): UiExprNode {
    this.#enter(depth);
    const params: string[] = [];
    const seen = new Set<string>();
    const addParam = (name: string) => {
      if (!isValidIdent(name)) failExpr("invalid_arrow_param");
      if (seen.has(name)) failExpr("duplicate_arrow_param");
      seen.add(name);
      params.push(name);
      if (params.length > UI_EXPR_MAX_ARROW_PARAMS) failExpr("too_many_arrow_params");
    };

    const first = this.#peek(0);
    if (first.kind === "ident") {
      addParam(this.#advance().value as string);
    } else {
      this.#expectPunct("(");
      if (!this.#matchPunct(")")) {
        while (true) {
          const paramTok = this.#advance();
          if (paramTok.kind !== "ident") failExpr("invalid_arrow_param");
          addParam(paramTok.value as string);
          if (this.#matchPunct(")")) break;
          this.#expectPunct(",");
        }
      }
    }

    this.#expectPunct("=>");
    // Disallow block bodies (`x => { return x; }`); object literals must be parenthesized (`x => ({ a: x })`).
    if (this.#peek(0).kind === "punct" && this.#peek(0).value === "{") {
      failExpr("arrow_block_not_supported");
    }
    const body = this.#parseConditional(depth + 1);
    return this.#node(depth, { type: "arrow", params, body });
  }

  #parseConditional(depth: number): UiExprNode {
    this.#enter(depth);
    if (this.#looksLikeArrow()) failExpr("arrow_not_allowed_here");
    const test = this.#parseLogical(depth);
    if (!this.#matchPunct("?")) return test;
    const consequent = this.#parseConditional(depth + 1);
    this.#expectPunct(":");
    const alternate = this.#parseConditional(depth + 1);
    return this.#node(depth, { type: "cond", test, consequent, alternate });
  }

  #parseLogical(depth: number): UiExprNode {
    this.#enter(depth);
    let { node: left, hadAnd } = this.#parseLogicalAnd(depth);
    let sawOr = false;
    let sawNullish = false;

    while (true) {
      const tok = this.#peek(0);
      if (tok.kind === "punct" && tok.value === "||") {
        if (sawNullish) failExpr("mixed_nullish_logical");
        sawOr = true;
        this.#advance();
        const right = this.#parseLogicalAnd(depth + 1).node;
        left = this.#node(depth, { type: "logical", op: "||", left, right });
        continue;
      }
      if (tok.kind === "punct" && tok.value === "??") {
        if (sawOr || hadAnd) failExpr("mixed_nullish_logical");
        sawNullish = true;
        this.#advance();
        const right = this.#parseEquality(depth + 1);
        if (this.#peek(0).kind === "punct" && (this.#peek(0).value === "&&" || this.#peek(0).value === "||")) {
          failExpr("mixed_nullish_logical");
        }
        left = this.#node(depth, { type: "logical", op: "??", left, right });
        continue;
      }
      break;
    }
    return left;
  }

  #parseLogicalAnd(depth: number): { node: UiExprNode; hadAnd: boolean } {
    this.#enter(depth);
    let left = this.#parseEquality(depth);
    let hadAnd = false;
    while (this.#matchPunct("&&")) {
      hadAnd = true;
      const right = this.#parseEquality(depth + 1);
      left = this.#node(depth, { type: "logical", op: "&&", left, right });
    }
    return { node: left, hadAnd };
  }

  #parseEquality(depth: number): UiExprNode {
    this.#enter(depth);
    let left = this.#parseRelational(depth);
    while (true) {
      const tok = this.#peek(0);
      if (tok.kind === "punct" && (tok.value === "===" || tok.value === "!==")) {
        const op = this.#advance().value as "===" | "!==";
        const right = this.#parseRelational(depth + 1);
        left = this.#node(depth, { type: "binary", op, left, right });
        continue;
      }
      break;
    }
    return left;
  }

  #parseRelational(depth: number): UiExprNode {
    this.#enter(depth);
    let left = this.#parseAdditive(depth);
    while (true) {
      const tok = this.#peek(0);
      if (
        tok.kind === "punct" &&
        (tok.value === "<" || tok.value === "<=" || tok.value === ">" || tok.value === ">=")
      ) {
        const op = this.#advance().value as "<" | "<=" | ">" | ">=";
        const right = this.#parseAdditive(depth + 1);
        left = this.#node(depth, { type: "binary", op, left, right });
        continue;
      }
      break;
    }
    return left;
  }

  #parseAdditive(depth: number): UiExprNode {
    this.#enter(depth);
    let left = this.#parseMultiplicative(depth);
    while (true) {
      const tok = this.#peek(0);
      if (tok.kind === "punct" && (tok.value === "+" || tok.value === "-")) {
        const op = this.#advance().value as "+" | "-";
        const right = this.#parseMultiplicative(depth + 1);
        left = this.#node(depth, { type: "binary", op, left, right });
        continue;
      }
      break;
    }
    return left;
  }

  #parseMultiplicative(depth: number): UiExprNode {
    this.#enter(depth);
    let left = this.#parseUnary(depth);
    while (true) {
      const tok = this.#peek(0);
      if (tok.kind === "punct" && (tok.value === "*" || tok.value === "/" || tok.value === "%")) {
        const op = this.#advance().value as "*" | "/" | "%";
        const right = this.#parseUnary(depth + 1);
        left = this.#node(depth, { type: "binary", op, left, right });
        continue;
      }
      break;
    }
    return left;
  }

  #parseUnary(depth: number): UiExprNode {
    this.#enter(depth);
    const tok = this.#peek(0);
    if (tok.kind === "punct" && (tok.value === "-" || tok.value === "+" || tok.value === "!")) {
      const op = this.#advance().value as UiExprUnaryOp;
      const arg = this.#parseUnary(depth + 1);
      return this.#node(depth, { type: "unary", op, arg });
    }
    return this.#parsePostfix(depth);
  }

  #parseCallArgs(depth: number, spec: CallableSpec): UiExprNode[] {
    this.#expectPunct("(");
    const args: UiExprNode[] = [];
    if (!this.#matchPunct(")")) {
      while (true) {
        const argIndex = args.length;
        if (argIndex >= UI_EXPR_MAX_CALL_ARGS) failExpr("too_many_call_args");
        const allowArrow = spec.arrowArgIndex === argIndex;
        args.push(this.#parseArg(depth + 1, allowArrow));
        if (this.#matchPunct(")")) break;
        this.#expectPunct(",");
      }
    }
    if (args.length < spec.minArgs || args.length > spec.maxArgs) {
      failExpr("invalid_call_arity");
    }
    if (spec.requireArrow && spec.arrowArgIndex !== undefined) {
      if (args[spec.arrowArgIndex]?.type !== "arrow") failExpr("expected_arrow_callback");
    }
    return args;
  }

  #parsePostfix(depth: number): UiExprNode {
    this.#enter(depth);
    let expr = this.#parsePrimary(depth);

    while (true) {
      const tok = this.#peek(0);
      if (tok.kind === "punct" && tok.value === ".") {
        this.#advance();
        const propTok = this.#advance();
        if (propTok.kind !== "ident") failExpr("invalid_property_name");
        const prop = propTok.value as string;
        if (!isValidPropertyIdent(prop)) failExpr("forbidden_key");

        // Method call `target.method(...)`?
        if (this.#peek(0).kind === "punct" && this.#peek(0).value === "(") {
          if (!Object.hasOwn(METHOD_SPECS, prop)) failExpr("unsupported_method");
          const method = prop as UiExprMethodName;
          const args = this.#parseCallArgs(depth, METHOD_SPECS[method]);
          expr = this.#node(depth, { type: "method", target: expr, method, args });
          continue;
        }

        expr = this.#node(depth, { type: "member", object: expr, property: prop });
        continue;
      }

      if (tok.kind === "punct" && tok.value === "[") {
        this.#advance();
        const index = this.#parseConditional(depth + 1);
        this.#expectPunct("]");
        expr = this.#node(depth, { type: "index", object: expr, index });
        continue;
      }

      if (tok.kind === "punct" && tok.value === "(") {
        // Direct function call is handled in `#parsePrimary`; any other call target is strictly forbidden.
        failExpr("unsupported_call_target");
      }

      break;
    }

    return expr;
  }

  #parsePrimary(depth: number): UiExprNode {
    this.#enter(depth);
    const tok = this.#peek(0);

    if (tok.kind === "number") {
      this.#advance();
      return this.#node(depth, { type: "lit", value: tok.value as number });
    }
    if (tok.kind === "string") {
      this.#advance();
      return this.#node(depth, { type: "lit", value: tok.value as string });
    }
    if (tok.kind === "ident") {
      const name = tok.value as string;
      if (name === "true") {
        this.#advance();
        return this.#node(depth, { type: "lit", value: true });
      }
      if (name === "false") {
        this.#advance();
        return this.#node(depth, { type: "lit", value: false });
      }
      if (name === "null") {
        this.#advance();
        return this.#node(depth, { type: "lit", value: null });
      }
      if (FORBIDDEN_EXPR_KEYS.has(name)) failExpr("forbidden_key");

      // Whitelisted direct function call `fn(...)`.
      if (this.#peek(1).kind === "punct" && this.#peek(1).value === "(") {
        if (!Object.hasOwn(FUNCTION_SPECS, name)) failExpr("unsupported_function");
        this.#advance();
        const callee = name as UiExprFunctionName;
        const args = this.#parseCallArgs(depth, FUNCTION_SPECS[callee]);
        return this.#node(depth, { type: "call", callee, args });
      }

      if (DISALLOWED_IDENTIFIERS.has(name)) failExpr("disallowed_identifier");
      this.#advance();
      return this.#node(depth, { type: "id", name });
    }

    if (tok.kind === "punct" && tok.value === "(") {
      this.#advance();
      const inner = this.#parseConditional(depth + 1);
      this.#expectPunct(")");
      return inner;
    }

    if (tok.kind === "punct" && tok.value === "[") {
      this.#advance();
      const items: UiExprNode[] = [];
      if (!this.#matchPunct("]")) {
        while (true) {
          if (items.length >= UI_EXPR_MAX_ARRAY_LENGTH) failExpr("max_array_length_exceeded");
          items.push(this.#parseConditional(depth + 1));
          if (this.#matchPunct("]")) break;
          this.#expectPunct(",");
          if (this.#matchPunct("]")) break; // Allow trailing comma.
        }
      }
      return this.#node(depth, { type: "array", items });
    }

    if (tok.kind === "punct" && tok.value === "{") {
      this.#advance();
      const entries: UiExprObjectEntry[] = [];
      if (!this.#matchPunct("}")) {
        while (true) {
          if (entries.length >= UI_EXPR_MAX_OBJECT_KEYS) failExpr("max_object_keys_exceeded");
          const keyTok = this.#advance();
          let key: string;
          let value: UiExprNode;
          if (keyTok.kind === "ident") {
            key = keyTok.value as string;
            if (!isValidPropertyIdent(key)) failExpr("forbidden_key");
            if (this.#matchPunct(":")) {
              value = this.#parseConditional(depth + 1);
            } else {
              // Shorthand property `{ x }`.
              if (!isValidIdent(key)) failExpr("disallowed_identifier");
              value = this.#node(depth + 1, { type: "id", name: key });
            }
          } else if (keyTok.kind === "string") {
            key = keyTok.value as string;
            if (key.length > 64 || FORBIDDEN_EXPR_KEYS.has(key) || !isWellFormedUnicode(key)) {
              failExpr("forbidden_key");
            }
            this.#expectPunct(":");
            value = this.#parseConditional(depth + 1);
          } else {
            failExpr("invalid_object_key");
          }
          entries.push({ key, value });
          if (this.#matchPunct("}")) break;
          this.#expectPunct(",");
          if (this.#matchPunct("}")) break; // Allow trailing comma.
        }
      }
      return this.#node(depth, { type: "object", entries });
    }

    failExpr("unexpected_token");
  }
}

// ---------- Dependency Collector ----------

function isSafeDepKey(name: string): boolean {
  return name !== "state" && SAFE_UI_DEP_KEY_RE.test(name) && !FORBIDDEN_EXPR_KEYS.has(name);
}

/**
 * Collects explicit `state.<key>` dependencies (`stateDeps`) separately from unqualified scope
 * identifiers (`scopeDeps`), excluding lexical arrow parameters and non-UI-safe keys.
 */
export function collectUiExpressionDepSets(ast: UiExprNode): UiExpressionDeps {
  const stateDeps: string[] = [];
  const seenState = new Set<string>();
  const scopeDeps: string[] = [];
  const seenScope = new Set<string>();

  const addState = (name: string) => {
    if (!isSafeDepKey(name) || seenState.has(name)) return;
    seenState.add(name);
    stateDeps.push(name);
  };
  const addScope = (name: string) => {
    if (!isSafeDepKey(name) || seenScope.has(name)) return;
    seenScope.add(name);
    scopeDeps.push(name);
  };

  const walk = (node: UiExprNode, bound: ReadonlySet<string>): void => {
    switch (node.type) {
      case "lit":
        return;
      case "id":
        if (!bound.has(node.name)) addScope(node.name);
        return;
      case "array":
        for (const item of node.items) walk(item, bound);
        return;
      case "object":
        for (const entry of node.entries) walk(entry.value, bound);
        return;
      case "member":
        // `state.duration` depends strictly on raw state `"duration"` (when `state` is not shadowed by an arrow param).
        if (node.object.type === "id" && node.object.name === "state" && !bound.has("state")) {
          addState(node.property);
          return;
        }
        walk(node.object, bound);
        return;
      case "index":
        if (
          node.object.type === "id" &&
          node.object.name === "state" &&
          !bound.has("state") &&
          node.index.type === "lit" &&
          typeof node.index.value === "string"
        ) {
          addState(node.index.value);
          return;
        }
        walk(node.object, bound);
        walk(node.index, bound);
        return;
      case "unary":
        walk(node.arg, bound);
        return;
      case "binary":
      case "logical":
        walk(node.left, bound);
        walk(node.right, bound);
        return;
      case "cond":
        walk(node.test, bound);
        walk(node.consequent, bound);
        walk(node.alternate, bound);
        return;
      case "call":
        for (const arg of node.args) walk(arg, bound);
        return;
      case "method":
        walk(node.target, bound);
        for (const arg of node.args) walk(arg, bound);
        return;
      case "arrow": {
        const nextBound = new Set(bound);
        for (const p of node.params) nextBound.add(p);
        walk(node.body, nextBound);
        return;
      }
    }
  };

  walk(ast, new Set());
  return { stateDeps, scopeDeps };
}

/** Collects unqualified scope identifiers that may refer to other `computed` fields (excludes `state.<key>`). */
export function collectUiExpressionComputedDeps(ast: UiExprNode): readonly string[] {
  return collectUiExpressionDepSets(ast).scopeDeps;
}

/** Collects deduplicated top-level scope & `state.<key>` dependencies referenced by `ast` (excluding arrow params). */
export function collectUiExpressionDeps(ast: UiExprNode): readonly string[] {
  const deps: string[] = [];
  const seen = new Set<string>();
  const add = (name: string) => {
    if (!isSafeDepKey(name) || seen.has(name)) return;
    seen.add(name);
    deps.push(name);
  };

  const walk = (node: UiExprNode, bound: ReadonlySet<string>): void => {
    switch (node.type) {
      case "lit":
        return;
      case "id":
        if (!bound.has(node.name)) add(node.name);
        return;
      case "array":
        for (const item of node.items) walk(item, bound);
        return;
      case "object":
        for (const entry of node.entries) walk(entry.value, bound);
        return;
      case "member":
        if (node.object.type === "id" && node.object.name === "state" && !bound.has("state")) {
          add(node.property);
          return;
        }
        walk(node.object, bound);
        return;
      case "index":
        if (
          node.object.type === "id" &&
          node.object.name === "state" &&
          !bound.has("state") &&
          node.index.type === "lit" &&
          typeof node.index.value === "string"
        ) {
          add(node.index.value);
          return;
        }
        walk(node.object, bound);
        walk(node.index, bound);
        return;
      case "unary":
        walk(node.arg, bound);
        return;
      case "binary":
      case "logical":
        walk(node.left, bound);
        walk(node.right, bound);
        return;
      case "cond":
        walk(node.test, bound);
        walk(node.consequent, bound);
        walk(node.alternate, bound);
        return;
      case "call":
        for (const arg of node.args) walk(arg, bound);
        return;
      case "method":
        walk(node.target, bound);
        for (const arg of node.args) walk(arg, bound);
        return;
      case "arrow": {
        const nextBound = new Set(bound);
        for (const p of node.params) nextBound.add(p);
        walk(node.body, nextBound);
        return;
      }
    }
  };

  walk(ast, new Set());
  return deps;
}

function measureAstDepth(node: UiExprNode): number {
  switch (node.type) {
    case "lit":
    case "id":
      return 1;
    case "array": {
      let maxChild = 0;
      for (const item of node.items) {
        const d = measureAstDepth(item);
        if (d > maxChild) maxChild = d;
      }
      return 1 + maxChild;
    }
    case "object": {
      let maxChild = 0;
      for (const entry of node.entries) {
        const d = measureAstDepth(entry.value);
        if (d > maxChild) maxChild = d;
      }
      return 1 + maxChild;
    }
    case "member":
      return 1 + measureAstDepth(node.object);
    case "index":
      return 1 + Math.max(measureAstDepth(node.object), measureAstDepth(node.index));
    case "unary":
      return 1 + measureAstDepth(node.arg);
    case "binary":
    case "logical":
      return 1 + Math.max(measureAstDepth(node.left), measureAstDepth(node.right));
    case "cond":
      return (
        1 + Math.max(measureAstDepth(node.test), measureAstDepth(node.consequent), measureAstDepth(node.alternate))
      );
    case "call": {
      let maxArg = 0;
      for (const arg of node.args) {
        const d = measureAstDepth(arg);
        if (d > maxArg) maxArg = d;
      }
      return 1 + maxArg;
    }
    case "method": {
      let maxChild = measureAstDepth(node.target);
      for (const arg of node.args) {
        const d = measureAstDepth(arg);
        if (d > maxChild) maxChild = d;
      }
      return 1 + maxChild;
    }
    case "arrow":
      return 1 + measureAstDepth(node.body);
  }
}

/**
 * Compiles a safe UI expression string into a strictly bounded, JSON-serializable AST.
 * Never executes code and never throws uncaught exceptions.
 */
export function compileUiExpression(source: string): UiExprCompileResult {
  if (typeof source !== "string") return { ok: false, reason: "invalid_source" };
  if (source.length > UI_EXPR_MAX_SOURCE_LENGTH) return { ok: false, reason: "source_too_long" };
  if (!isWellFormedUnicode(source)) return { ok: false, reason: "invalid_unicode" };
  if (source.trim() === "") return { ok: false, reason: "empty_expression" };

  try {
    const tokens = tokenize(source);
    const parser = new Parser(tokens);
    const ast = parser.parse();
    const maxDepth = measureAstDepth(ast);
    if (maxDepth > UI_EXPR_MAX_DEPTH) return { ok: false, reason: "max_depth_exceeded" };
    const deps = collectUiExpressionDeps(ast);
    return {
      ok: true,
      ast,
      deps,
      nodeCount: parser.nodeCount,
      maxDepth,
    };
  } catch (error) {
    if (error instanceof ExprError) {
      return { ok: false, reason: error.reason };
    }
    return { ok: false, reason: "internal_compile_error" };
  }
}

// ---------- Zero-Zod Structural AST Guard ----------

function hasForbiddenOwnKeys(obj: Record<string, unknown>): boolean {
  for (const k of Object.keys(obj)) {
    if (FORBIDDEN_EXPR_KEYS.has(k)) return true;
  }
  return false;
}

/**
 * Validates that an untrusted value (e.g. decoded from wire `precompiledUi`) is a well-formed,
 * acyclic, strictly bounded `UiExprNode` AST whose functions, methods, keys, depth, and node count
 * all satisfy the compiler invariants. Zero Zod dependency.
 */
export function isValidUiExpressionAst(value: unknown): value is UiExprNode {
  const active = new Set<object>();
  let nodeCount = 0;

  const validate = (node: unknown, depth: number, allowArrow: boolean): boolean => {
    if (depth > UI_EXPR_MAX_DEPTH) return false;
    if (!isPlainRecord(node) || hasForbiddenOwnKeys(node)) return false;
    if (active.has(node)) return false;
    nodeCount += 1;
    if (nodeCount > UI_EXPR_MAX_AST_NODES) return false;

    const type = Object.hasOwn(node, "type") ? node.type : undefined;
    if (typeof type !== "string") return false;

    active.add(node);
    let ok = false;

    switch (type) {
      case "lit": {
        if (!Object.hasOwn(node, "value")) break;
        const v = node.value;
        ok =
          v === null ||
          typeof v === "boolean" ||
          (typeof v === "number" && Number.isFinite(v)) ||
          (typeof v === "string" && v.length <= UI_EXPR_MAX_STRING_LENGTH && isWellFormedUnicode(v));
        break;
      }
      case "id": {
        const name = Object.hasOwn(node, "name") ? node.name : undefined;
        ok = isValidIdent(name);
        break;
      }
      case "array": {
        const items = Object.hasOwn(node, "items") ? node.items : undefined;
        if (!Array.isArray(items) || items.length > UI_EXPR_MAX_ARRAY_LENGTH) break;
        ok = true;
        for (const item of items) {
          if (!validate(item, depth + 1, false)) {
            ok = false;
            break;
          }
        }
        break;
      }
      case "object": {
        const entries = Object.hasOwn(node, "entries") ? node.entries : undefined;
        if (!Array.isArray(entries) || entries.length > UI_EXPR_MAX_OBJECT_KEYS) break;
        ok = true;
        for (const entry of entries) {
          if (!isPlainRecord(entry) || hasForbiddenOwnKeys(entry)) {
            ok = false;
            break;
          }
          const k = Object.hasOwn(entry, "key") ? entry.key : undefined;
          const v = Object.hasOwn(entry, "value") ? entry.value : undefined;
          if (
            typeof k !== "string" ||
            k.length > 64 ||
            FORBIDDEN_EXPR_KEYS.has(k) ||
            !isWellFormedUnicode(k) ||
            !validate(v, depth + 1, false)
          ) {
            ok = false;
            break;
          }
        }
        break;
      }
      case "member": {
        const obj = Object.hasOwn(node, "object") ? node.object : undefined;
        const prop = Object.hasOwn(node, "property") ? node.property : undefined;
        ok = isValidPropertyIdent(prop) && validate(obj, depth + 1, false);
        break;
      }
      case "index": {
        const obj = Object.hasOwn(node, "object") ? node.object : undefined;
        const idx = Object.hasOwn(node, "index") ? node.index : undefined;
        ok = validate(obj, depth + 1, false) && validate(idx, depth + 1, false);
        break;
      }
      case "unary": {
        const op = Object.hasOwn(node, "op") ? node.op : undefined;
        const arg = Object.hasOwn(node, "arg") ? node.arg : undefined;
        ok = typeof op === "string" && UNARY_OPS.has(op) && validate(arg, depth + 1, false);
        break;
      }
      case "binary": {
        const op = Object.hasOwn(node, "op") ? node.op : undefined;
        const left = Object.hasOwn(node, "left") ? node.left : undefined;
        const right = Object.hasOwn(node, "right") ? node.right : undefined;
        ok =
          typeof op === "string" &&
          BINARY_OPS.has(op) &&
          validate(left, depth + 1, false) &&
          validate(right, depth + 1, false);
        break;
      }
      case "logical": {
        const op = Object.hasOwn(node, "op") ? node.op : undefined;
        const left = Object.hasOwn(node, "left") ? node.left : undefined;
        const right = Object.hasOwn(node, "right") ? node.right : undefined;
        ok =
          typeof op === "string" &&
          LOGICAL_OPS.has(op) &&
          validate(left, depth + 1, false) &&
          validate(right, depth + 1, false);
        break;
      }
      case "cond": {
        const test = Object.hasOwn(node, "test") ? node.test : undefined;
        const consequent = Object.hasOwn(node, "consequent") ? node.consequent : undefined;
        const alternate = Object.hasOwn(node, "alternate") ? node.alternate : undefined;
        ok =
          validate(test, depth + 1, false) &&
          validate(consequent, depth + 1, false) &&
          validate(alternate, depth + 1, false);
        break;
      }
      case "call": {
        const callee = Object.hasOwn(node, "callee") ? node.callee : undefined;
        const args = Object.hasOwn(node, "args") ? node.args : undefined;
        if (typeof callee !== "string" || !Object.hasOwn(FUNCTION_SPECS, callee) || !Array.isArray(args)) break;
        const spec = FUNCTION_SPECS[callee as UiExprFunctionName];
        if (args.length < spec.minArgs || args.length > spec.maxArgs) break;
        ok = true;
        for (let i = 0; i < args.length; i++) {
          const argAllowArrow = spec.arrowArgIndex === i;
          if (!validate(args[i], depth + 1, argAllowArrow)) {
            ok = false;
            break;
          }
          if (spec.requireArrow && argAllowArrow && (args[i] as { type?: unknown })?.type !== "arrow") {
            ok = false;
            break;
          }
        }
        break;
      }
      case "method": {
        const target = Object.hasOwn(node, "target") ? node.target : undefined;
        const method = Object.hasOwn(node, "method") ? node.method : undefined;
        const args = Object.hasOwn(node, "args") ? node.args : undefined;
        if (typeof method !== "string" || !Object.hasOwn(METHOD_SPECS, method) || !Array.isArray(args)) break;
        const spec = METHOD_SPECS[method as UiExprMethodName];
        if (args.length < spec.minArgs || args.length > spec.maxArgs) break;
        if (!validate(target, depth + 1, false)) break;
        ok = true;
        for (let i = 0; i < args.length; i++) {
          const argAllowArrow = spec.arrowArgIndex === i;
          if (!validate(args[i], depth + 1, argAllowArrow)) {
            ok = false;
            break;
          }
          if (spec.requireArrow && argAllowArrow && (args[i] as { type?: unknown })?.type !== "arrow") {
            ok = false;
            break;
          }
        }
        break;
      }
      case "arrow": {
        if (!allowArrow) break;
        const params = Object.hasOwn(node, "params") ? node.params : undefined;
        const body = Object.hasOwn(node, "body") ? node.body : undefined;
        if (!Array.isArray(params) || params.length > UI_EXPR_MAX_ARROW_PARAMS) break;
        const seen = new Set<string>();
        let paramsOk = true;
        for (const p of params) {
          if (!isValidIdent(p) || seen.has(p)) {
            paramsOk = false;
            break;
          }
          seen.add(p);
        }
        ok = paramsOk && validate(body, depth + 1, false);
        break;
      }
      default:
        ok = false;
    }

    active.delete(node);
    return ok;
  };

  return validate(value, 1, false);
}

// ---------- Color Helpers (Zero DOM / Zero Intl) ----------

function clampNum(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

function roundCss(v: number, digits: number): string {
  const factor = 10 ** digits;
  const rounded = normalizeZero(Math.round(v * factor) / factor);
  return String(rounded);
}

function toHexByte(v: number): string {
  return clampNum(Math.round(v), 0, 255).toString(16).padStart(2, "0");
}

function formatRgbCss(r: number, g: number, b: number, a?: number): string {
  const rr = clampNum(Math.round(r), 0, 255);
  const gg = clampNum(Math.round(g), 0, 255);
  const bb = clampNum(Math.round(b), 0, 255);
  if (a === undefined) {
    return `#${toHexByte(rr)}${toHexByte(gg)}${toHexByte(bb)}`;
  }
  const aa = roundCss(clampNum(a, 0, 1), 3);
  return `rgba(${rr}, ${gg}, ${bb}, ${aa})`;
}

function formatHslCss(h: number, s: number, l: number, a?: number): string {
  const hue = roundCss(((h % 360) + 360) % 360, 2);
  const sat = roundCss(clampNum(s, 0, 100), 2);
  const light = roundCss(clampNum(l, 0, 100), 2);
  if (a === undefined) {
    return `hsl(${hue}, ${sat}%, ${light}%)`;
  }
  const aa = roundCss(clampNum(a, 0, 1), 3);
  return `hsla(${hue}, ${sat}%, ${light}%, ${aa})`;
}

interface Rgba {
  readonly r: number;
  readonly g: number;
  readonly b: number;
  readonly a: number;
}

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

function parseAlphaToken(raw: string): number | null {
  const s = raw.trim();
  if (s.endsWith("%")) {
    const n = Number(s.slice(0, -1));
    return Number.isFinite(n) ? clampNum(n / 100, 0, 1) : null;
  }
  const n = Number(s);
  return Number.isFinite(n) ? clampNum(n, 0, 1) : null;
}

function parseRgbChannel(raw: string): number | null {
  const s = raw.trim();
  if (s.endsWith("%")) {
    const n = Number(s.slice(0, -1));
    return Number.isFinite(n) ? clampNum((n / 100) * 255, 0, 255) : null;
  }
  const n = Number(s);
  return Number.isFinite(n) ? clampNum(n, 0, 255) : null;
}

function parseColorString(raw: string): Rgba | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > 64) return null;

  // Hex: #rgb, #rgba, #rrggbb, #rrggbbaa
  if (trimmed.startsWith("#")) {
    const hex = trimmed.slice(1);
    if (!/^[0-9a-fA-F]+$/.test(hex)) return null;
    if (hex.length === 3 || hex.length === 4) {
      const r = Number.parseInt(hex[0]! + hex[0]!, 16);
      const g = Number.parseInt(hex[1]! + hex[1]!, 16);
      const b = Number.parseInt(hex[2]! + hex[2]!, 16);
      const a = hex.length === 4 ? Number.parseInt(hex[3]! + hex[3]!, 16) / 255 : 1;
      return { r, g, b, a };
    }
    if (hex.length === 6 || hex.length === 8) {
      const r = Number.parseInt(hex.slice(0, 2), 16);
      const g = Number.parseInt(hex.slice(2, 4), 16);
      const b = Number.parseInt(hex.slice(4, 6), 16);
      const a = hex.length === 8 ? Number.parseInt(hex.slice(6, 8), 16) / 255 : 1;
      return { r, g, b, a };
    }
    return null;
  }

  const fnMatch = /^(rgba?|hsla?)\(([^()]+)\)$/i.exec(trimmed);
  if (!fnMatch) return null;
  const fn = fnMatch[1]!.toLowerCase();
  const body = fnMatch[2]!.trim();

  // Split either legacy comma syntax (`a, b, c[, d]`) or modern space/slash syntax (`a b c [/ d]`).
  let parts: string[];
  let alphaRaw: string | undefined;
  if (body.includes(",")) {
    if (body.includes("/")) return null;
    parts = body.split(",").map((p) => p.trim());
    if (parts.length === 4) {
      alphaRaw = parts[3];
      parts = parts.slice(0, 3);
    }
  } else {
    const slashParts = body.split("/");
    if (slashParts.length > 2) return null;
    parts = slashParts[0]!.trim().split(/\s+/).filter(Boolean);
    if (slashParts.length === 2) alphaRaw = slashParts[1]!.trim();
  }
  if (parts.length !== 3) return null;

  const a = alphaRaw === undefined ? 1 : parseAlphaToken(alphaRaw);
  if (a === null) return null;

  if (fn === "rgb" || fn === "rgba") {
    const r = parseRgbChannel(parts[0]!);
    const g = parseRgbChannel(parts[1]!);
    const b = parseRgbChannel(parts[2]!);
    if (r === null || g === null || b === null) return null;
    return { r, g, b, a };
  }

  // hsl / hsla
  let hueToken = parts[0]!.trim().toLowerCase();
  if (hueToken.endsWith("deg")) hueToken = hueToken.slice(0, -3).trim();
  const h = Number(hueToken);
  const satToken = parts[1]!.trim();
  const lightToken = parts[2]!.trim();
  if (!satToken.endsWith("%") || !lightToken.endsWith("%")) return null;
  const s = Number(satToken.slice(0, -1));
  const l = Number(lightToken.slice(0, -1));
  if (!Number.isFinite(h) || !Number.isFinite(s) || !Number.isFinite(l)) return null;
  const [r, g, b] = hslToRgb(h, s, l);
  return { r, g, b, a };
}

// ---------- Formatting Helpers (Zero Intl) ----------

function formatFixedNumber(n: number, digits: number): string {
  const clampedDigits = Math.trunc(clampNum(digits, 0, 10));
  const scaled = Number.isFinite(n) ? n : 0;
  let text = normalizeZero(scaled).toFixed(clampedDigits);
  // Avoid `-0` or `-0.00` after rounding small negative values to zero.
  if (/^-0(?:\.0+)?$/.test(text)) {
    text = text.slice(1);
  }
  return text;
}

function addThousandsCommas(numStr: string): string {
  if (numStr.includes("e") || numStr.includes("E")) return numStr;
  const negative = numStr.startsWith("-");
  const body = negative ? numStr.slice(1) : numStr;
  const dotIdx = body.indexOf(".");
  const intPart = dotIdx === -1 ? body : body.slice(0, dotIdx);
  const fracPart = dotIdx === -1 ? "" : body.slice(dotIdx);
  let grouped = "";
  for (let i = 0; i < intPart.length; i++) {
    if (i > 0 && (intPart.length - i) % 3 === 0) grouped += ",";
    grouped += intPart[i]!;
  }
  return `${negative ? "-" : ""}${grouped}${fracPart}`;
}

function toDisplayString(value: UiExprValue): string {
  if (typeof value === "string") return value;
  if (typeof value === "number") return Number.isFinite(value) ? String(normalizeZero(value)) : "";
  if (typeof value === "boolean") return value ? "true" : "false";
  return "";
}

function isTruthy(value: UiExprValue): boolean {
  if (value === null || value === false || value === 0 || value === "") return false;
  return true;
}

// ---------- Safe Evaluator ----------

const MAX_NORMALIZE_DEPTH = 16;

function normalizeExternalValue(value: unknown, depth = 0): UiExprValue {
  if (depth > MAX_NORMALIZE_DEPTH) return null;
  if (value === null || value === undefined) return null;
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? normalizeZero(value) : null;
  if (typeof value === "string") {
    if (value.length > UI_EXPR_MAX_STRING_LENGTH) failExpr("max_string_length_exceeded");
    return value;
  }
  if (Array.isArray(value)) {
    return value as readonly UiExprValue[];
  }
  if (isPlainRecord(value)) {
    return value as Readonly<Record<string, UiExprValue>>;
  }
  return null;
}

/**
 * Verifies container nesting depth does not exceed `maxDepth` (primitives = 0, flat array/object = 1).
 * Memoizes each validated container's exact subtree height in `depthCache` within one evaluation cycle
 * while tracking the active recursion path in `active` for cycle detection, and charges every first-traversal
 * container/element visit via `onVisit` so shared-reference DAGs run in O(V + E) and wide unshared graphs
 * stay strictly bounded.
 */
function checkValueDepth(
  value: UiExprValue,
  maxDepth: number,
  depthCache: Map<object, number>,
  onVisit: () => void,
): void {
  const active = new Set<object>();

  const measure = (node: UiExprValue, currentDepth: number): number => {
    if (node === null || typeof node !== "object") return 0;
    if (active.has(node)) failExpr("circular_reference");
    const cached = depthCache.get(node);
    if (cached !== undefined) {
      if (currentDepth + cached > maxDepth) failExpr("max_value_depth_exceeded");
      return cached;
    }
    const nextDepth = currentDepth + 1;
    if (nextDepth > maxDepth) failExpr("max_value_depth_exceeded");

    onVisit();
    active.add(node);
    let maxChild = 0;
    try {
      if (Array.isArray(node)) {
        for (let i = 0; i < node.length; i++) {
          onVisit();
          if (!Object.hasOwn(node, i)) continue;
          const childDepth = measure(node[i] as UiExprValue, nextDepth);
          if (childDepth > maxChild) maxChild = childDepth;
        }
      } else {
        const rec = node as Readonly<Record<string, UiExprValue>>;
        const keys = Object.keys(rec);
        for (let i = 0; i < keys.length; i++) {
          onVisit();
          const childDepth = measure(rec[keys[i]!]!, nextDepth);
          if (childDepth > maxChild) maxChild = childDepth;
        }
      }
    } finally {
      active.delete(node);
    }

    const height = 1 + maxChild;
    depthCache.set(node, height);
    return height;
  };

  measure(value, 0);
}

/** Unicode code-point count matching `indexStringCodePoint` and `sliceStringCodePoints`. */
function stringCodePointLength(str: string): number {
  if (!SURROGATE_UNIT_RE.test(str)) return str.length;
  let count = 0;
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < str.length) {
      const next = str.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) i += 1;
    }
    count += 1;
  }
  return count;
}

/** Code-point safe single-character indexing (never splits UTF-16 surrogate pairs). */
function indexStringCodePoint(str: string, index: number): string | null {
  if (index < 0) return null;
  if (!SURROGATE_UNIT_RE.test(str)) {
    return index < str.length ? str[index]! : null;
  }
  const chars = Array.from(str);
  return index < chars.length ? chars[index]! : null;
}

/** Code-point safe string slice (never produces lone UTF-16 surrogates). */
function sliceStringCodePoints(str: string, start: number, end?: number): string {
  if (!SURROGATE_UNIT_RE.test(str)) {
    return str.slice(start, end);
  }
  return Array.from(str).slice(start, end).join("");
}

function readArrayElem(arr: readonly unknown[], i: number): UiExprValue {
  return Object.hasOwn(arr, i) ? normalizeExternalValue(arr[i]) : null;
}

class EvalContext {
  readonly scope: Readonly<Record<string, unknown>>;
  readonly rawState: Readonly<Record<string, unknown>> | undefined;
  readonly budget: UiEvalBudget | undefined;
  readonly maxSteps: number;
  readonly maxValueDepth: number;
  readonly maxDepthCheckVisits: number;
  readonly #depthCache = new Map<object, number>();
  steps = 0;
  depthCheckVisits = 0;
  callDepth = 0;

  constructor(scope: Readonly<Record<string, unknown>>, options?: EvaluateUiExpressionOptions) {
    this.scope = scope;
    this.rawState = options?.state;
    this.budget = options?.budget;
    const requested = options?.maxSteps;
    this.maxSteps =
      requested !== undefined && Number.isFinite(requested)
        ? Math.max(1, Math.min(UI_EXPR_MAX_STEPS, Math.floor(requested)))
        : UI_EXPR_MAX_STEPS;
    this.maxValueDepth = this.budget?.maxValueDepth ?? UI_EXPR_MAX_VALUE_DEPTH;
    this.maxDepthCheckVisits = UI_EXPR_MAX_DEPTH_CHECK_VISITS;
  }

  tick(count = 1): void {
    this.steps += count;
    if (this.steps > this.maxSteps) failExpr("max_steps_exceeded");
    if (this.budget) {
      this.budget.steps += count;
      if (this.budget.steps > this.budget.maxSteps) {
        this.budget.exceeded = true;
        this.budget.reason = "max_steps_exceeded";
        failExpr("max_steps_exceeded");
      }
    }
  }

  checkString(value: string): string {
    if (value.length > UI_EXPR_MAX_STRING_LENGTH) failExpr("max_string_length_exceeded");
    if (this.budget && value.length > 0) {
      this.budget.allocatedChars += value.length;
      if (this.budget.allocatedChars > this.budget.maxAllocatedChars) {
        this.budget.exceeded = true;
        this.budget.reason = "max_allocated_chars_exceeded";
        failExpr("max_allocated_chars_exceeded");
      }
    }
    return value;
  }

  chargeElements(count: number): void {
    if (this.budget && count > 0) {
      this.budget.allocatedElements += count;
      if (this.budget.allocatedElements > this.budget.maxAllocatedElements) {
        this.budget.exceeded = true;
        this.budget.reason = "max_allocated_elements_exceeded";
        failExpr("max_allocated_elements_exceeded");
      }
    }
  }

  chargeDepthVisit(): void {
    if (this.budget) {
      this.budget.depthCheckVisits += 1;
      if (this.budget.depthCheckVisits > this.budget.maxDepthCheckVisits) {
        this.budget.exceeded = true;
        this.budget.reason = "max_depth_check_visits_exceeded";
        failExpr("max_depth_check_visits_exceeded");
      }
    }
    this.depthCheckVisits += 1;
    if (this.depthCheckVisits > this.maxDepthCheckVisits) {
      failExpr("max_depth_check_visits_exceeded");
    }
  }

  checkArray(arr: readonly UiExprValue[]): readonly UiExprValue[] {
    if (arr.length > UI_EXPR_MAX_ARRAY_LENGTH) failExpr("max_array_length_exceeded");
    checkValueDepth(arr, this.maxValueDepth, this.#depthCache, () => this.chargeDepthVisit());
    return arr;
  }

  checkContainer(val: UiExprValue): UiExprValue {
    checkValueDepth(val, this.maxValueDepth, this.#depthCache, () => this.chargeDepthVisit());
    return val;
  }

  resolveStateContainer(locals: Readonly<Record<string, UiExprValue>> | null): unknown {
    if (locals && Object.hasOwn(locals, "state")) return locals.state;
    if (this.rawState && isPlainRecord(this.rawState)) return this.rawState;
    if (Object.hasOwn(this.scope, "state") && isPlainRecord(this.scope.state)) return this.scope.state;
    return this.scope;
  }

  evalNode(node: UiExprNode, locals: Readonly<Record<string, UiExprValue>> | null): UiExprValue {
    this.tick();

    switch (node.type) {
      case "lit":
        return typeof node.value === "number" ? normalizeZero(node.value) : node.value;

      case "id": {
        const name = node.name;
        if (FORBIDDEN_EXPR_KEYS.has(name)) return null;
        if (locals && Object.hasOwn(locals, name)) return locals[name]!;
        if (name === "state") {
          if (Object.hasOwn(this.scope, "state")) return normalizeExternalValue(this.scope.state);
          if (this.rawState) return normalizeExternalValue(this.rawState);
          return normalizeExternalValue(this.scope);
        }
        return Object.hasOwn(this.scope, name) ? normalizeExternalValue(this.scope[name]) : null;
      }

      case "array": {
        if (node.items.length > UI_EXPR_MAX_ARRAY_LENGTH) failExpr("max_array_length_exceeded");
        this.chargeElements(node.items.length);
        const out: UiExprValue[] = [];
        for (const item of node.items) {
          out.push(this.evalNode(item, locals));
        }
        return this.checkArray(out);
      }

      case "object": {
        if (node.entries.length > UI_EXPR_MAX_OBJECT_KEYS) failExpr("max_object_keys_exceeded");
        this.chargeElements(node.entries.length);
        const out: Record<string, UiExprValue> = {};
        for (const entry of node.entries) {
          if (FORBIDDEN_EXPR_KEYS.has(entry.key)) failExpr("forbidden_key");
          Object.defineProperty(out, entry.key, {
            value: this.evalNode(entry.value, locals),
            enumerable: true,
            configurable: true,
            writable: true,
          });
        }
        return this.checkContainer(out);
      }

      case "member": {
        if (FORBIDDEN_EXPR_KEYS.has(node.property)) return null;
        const obj =
          node.object.type === "id" && node.object.name === "state"
            ? this.resolveStateContainer(locals)
            : this.evalNode(node.object, locals);
        if (Array.isArray(obj)) {
          return node.property === "length" ? obj.length : null;
        }
        if (typeof obj === "string") {
          return node.property === "length" ? stringCodePointLength(obj) : null;
        }
        if (isPlainRecord(obj) && Object.hasOwn(obj, node.property)) {
          return normalizeExternalValue(obj[node.property]);
        }
        return null;
      }

      case "index": {
        const obj =
          node.object.type === "id" && node.object.name === "state"
            ? this.resolveStateContainer(locals)
            : this.evalNode(node.object, locals);
        const key = this.evalNode(node.index, locals);
        if (Array.isArray(obj)) {
          if (typeof key === "number" && Number.isInteger(key) && key >= 0 && key < obj.length) {
            return Object.hasOwn(obj, key) ? normalizeExternalValue(obj[key]) : null;
          }
          if (key === "length") return obj.length;
          return null;
        }
        if (typeof obj === "string") {
          if (typeof key === "number" && Number.isInteger(key)) {
            const ch = indexStringCodePoint(obj, key);
            return ch === null ? null : this.checkString(ch);
          }
          if (key === "length") return stringCodePointLength(obj);
          return null;
        }
        if (isPlainRecord(obj)) {
          let prop: string | null = null;
          if (typeof key === "string") prop = key;
          else if (typeof key === "number" && Number.isFinite(key)) prop = String(normalizeZero(key));
          if (prop === null || FORBIDDEN_EXPR_KEYS.has(prop)) return null;
          return Object.hasOwn(obj, prop) ? normalizeExternalValue(obj[prop]) : null;
        }
        return null;
      }

      case "unary": {
        const val = this.evalNode(node.arg, locals);
        if (node.op === "!") return !isTruthy(val);
        if (node.op === "-") {
          return typeof val === "number" && Number.isFinite(val) ? normalizeZero(-val) : null;
        }
        // Unary `+`
        if (typeof val === "number" && Number.isFinite(val)) return normalizeZero(val);
        if (typeof val === "string") {
          const trimmed = val.trim();
          if (trimmed === "") return null;
          const n = Number(trimmed);
          return Number.isFinite(n) ? normalizeZero(n) : null;
        }
        return null;
      }

      case "logical": {
        const left = this.evalNode(node.left, locals);
        if (node.op === "&&") return isTruthy(left) ? this.evalNode(node.right, locals) : left;
        if (node.op === "||") return isTruthy(left) ? left : this.evalNode(node.right, locals);
        // `??`
        return left !== null ? left : this.evalNode(node.right, locals);
      }

      case "cond": {
        const test = this.evalNode(node.test, locals);
        return isTruthy(test) ? this.evalNode(node.consequent, locals) : this.evalNode(node.alternate, locals);
      }

      case "binary": {
        const left = this.evalNode(node.left, locals);
        const right = this.evalNode(node.right, locals);
        switch (node.op) {
          case "===":
            return left === right;
          case "!==":
            return left !== right;
          case "<":
          case "<=":
          case ">":
          case ">=": {
            if (typeof left === "number" && typeof right === "number") {
              if (node.op === "<") return left < right;
              if (node.op === "<=") return left <= right;
              if (node.op === ">") return left > right;
              return left >= right;
            }
            if (typeof left === "string" && typeof right === "string") {
              if (node.op === "<") return left < right;
              if (node.op === "<=") return left <= right;
              if (node.op === ">") return left > right;
              return left >= right;
            }
            return false;
          }
          case "+": {
            if (typeof left === "string" || typeof right === "string") {
              const ls = toDisplayString(left);
              const rs = toDisplayString(right);
              if (ls.length + rs.length > UI_EXPR_MAX_STRING_LENGTH) failExpr("max_string_length_exceeded");
              return this.checkString(ls + rs);
            }
            if (typeof left === "number" && typeof right === "number") {
              const res = left + right;
              return Number.isFinite(res) ? normalizeZero(res) : null;
            }
            return null;
          }
          case "-": {
            if (typeof left !== "number" || typeof right !== "number") return null;
            const res = left - right;
            return Number.isFinite(res) ? normalizeZero(res) : null;
          }
          case "*": {
            if (typeof left !== "number" || typeof right !== "number") return null;
            const res = left * right;
            return Number.isFinite(res) ? normalizeZero(res) : null;
          }
          case "/": {
            if (typeof left !== "number" || typeof right !== "number" || right === 0) return null;
            const res = left / right;
            return Number.isFinite(res) ? normalizeZero(res) : null;
          }
          case "%": {
            if (typeof left !== "number" || typeof right !== "number" || right === 0) return null;
            const res = left % right;
            return Number.isFinite(res) ? normalizeZero(res) : null;
          }
        }
      }

      case "call":
        return this.#evalFunction(node.callee, node.args, locals);

      case "method": {
        const target = this.evalNode(node.target, locals);
        return this.#evalCollectionOp(node.method, target, node.args, locals);
      }

      case "arrow":
        failExpr("arrow_not_allowed_here");
    }
  }

  #callArrow(
    arrow: Extract<UiExprNode, { type: "arrow" }>,
    outerLocals: Readonly<Record<string, UiExprValue>> | null,
    arg0: UiExprValue,
    arg1: UiExprValue,
  ): UiExprValue {
    this.callDepth += 1;
    if (this.callDepth > UI_EXPR_MAX_DEPTH) failExpr("max_depth_exceeded");
    try {
      const nextLocals: Record<string, UiExprValue> = outerLocals ? { ...outerLocals } : {};
      if (arrow.params.length >= 1) {
        Object.defineProperty(nextLocals, arrow.params[0]!, {
          value: arg0,
          enumerable: true,
          configurable: true,
          writable: true,
        });
      }
      if (arrow.params.length >= 2) {
        Object.defineProperty(nextLocals, arrow.params[1]!, {
          value: arg1,
          enumerable: true,
          configurable: true,
          writable: true,
        });
      }
      return this.evalNode(arrow.body, nextLocals);
    } finally {
      this.callDepth -= 1;
    }
  }

  #evalFunction(
    callee: UiExprFunctionName,
    args: readonly UiExprNode[],
    locals: Readonly<Record<string, UiExprValue>> | null,
  ): UiExprValue {
    // Collection higher-order & sequence functions share one unified implementation with method syntax.
    if (Object.hasOwn(METHOD_SPECS, callee)) {
      const target = this.evalNode(args[0]!, locals);
      return this.#evalCollectionOp(callee as UiExprMethodName, target, args.slice(1), locals);
    }

    const vals = args.map((a) => this.evalNode(a, locals));

    switch (callee) {
      case "abs": {
        const x = vals[0];
        return typeof x === "number" ? normalizeZero(Math.abs(x)) : null;
      }
      case "min":
      case "max": {
        const isMin = callee === "min";
        let list: readonly UiExprValue[];
        if (vals.length === 1 && Array.isArray(vals[0])) {
          list = vals[0];
        } else {
          list = vals;
        }
        if (list.length === 0) return null;
        let best: number | null = null;
        for (let i = 0; i < list.length; i++) {
          this.tick();
          const item = Object.hasOwn(list, i) ? normalizeExternalValue(list[i]) : null;
          if (typeof item !== "number") return null;
          if (best === null || (isMin ? item < best : item > best)) best = item;
        }
        return best === null ? null : normalizeZero(best);
      }
      case "round": {
        const x = vals[0];
        if (typeof x !== "number") return null;
        const digits = vals[1];
        if (digits === undefined) return normalizeZero(Math.round(x));
        if (typeof digits !== "number") return null;
        const d = Math.trunc(clampNum(digits, 0, 10));
        const factor = 10 ** d;
        const res = Math.round(x * factor) / factor;
        return Number.isFinite(res) ? normalizeZero(res) : null;
      }
      case "floor": {
        const x = vals[0];
        return typeof x === "number" ? normalizeZero(Math.floor(x)) : null;
      }
      case "ceil": {
        const x = vals[0];
        return typeof x === "number" ? normalizeZero(Math.ceil(x)) : null;
      }
      case "sqrt": {
        const x = vals[0];
        if (typeof x !== "number" || x < 0) return null;
        return normalizeZero(Math.sqrt(x));
      }
      case "pow": {
        const base = vals[0];
        const exp = vals[1];
        if (typeof base !== "number" || typeof exp !== "number") return null;
        const res = base ** exp;
        return Number.isFinite(res) ? normalizeZero(res) : null;
      }
      case "clamp": {
        const v = vals[0];
        const lo = vals[1];
        const hi = vals[2];
        if (typeof v !== "number" || typeof lo !== "number" || typeof hi !== "number") return null;
        const minBound = Math.min(lo, hi);
        const maxBound = Math.max(lo, hi);
        return normalizeZero(clampNum(v, minBound, maxBound));
      }
      case "lerp": {
        const a = vals[0];
        const b = vals[1];
        const t = vals[2];
        if (typeof a !== "number" || typeof b !== "number" || typeof t !== "number") return null;
        const res = a + (b - a) * t;
        return Number.isFinite(res) ? normalizeZero(res) : null;
      }
      case "fixed": {
        const n = vals[0];
        if (typeof n !== "number") return null;
        const digits = vals[1] === undefined ? 0 : vals[1];
        if (typeof digits !== "number") return null;
        return this.checkString(formatFixedNumber(n, digits));
      }
      case "percent": {
        const n = vals[0];
        if (typeof n !== "number") return null;
        const digits = vals[1] === undefined ? 0 : vals[1];
        if (typeof digits !== "number") return null;
        const pct = n * 100;
        if (!Number.isFinite(pct)) return null;
        return this.checkString(`${formatFixedNumber(pct, digits)}%`);
      }
      case "formatNumber": {
        const n = vals[0];
        if (typeof n !== "number") return null;
        let formatted: string;
        if (vals[1] !== undefined) {
          if (typeof vals[1] !== "number") return null;
          formatted = formatFixedNumber(n, vals[1]);
        } else {
          formatted = String(normalizeZero(n));
        }
        return this.checkString(addThousandsCommas(formatted));
      }
      case "str":
        return this.checkString(toDisplayString(vals[0] ?? null));
      case "num": {
        const v = vals[0] ?? null;
        const fallback = vals[1] !== undefined && typeof vals[1] === "number" ? normalizeZero(vals[1]) : null;
        if (typeof v === "number") return normalizeZero(v);
        if (typeof v === "boolean") return v ? 1 : 0;
        if (typeof v === "string") {
          const trimmed = v.trim();
          if (trimmed !== "") {
            const parsed = Number(trimmed);
            if (Number.isFinite(parsed)) return normalizeZero(parsed);
          }
        }
        return fallback;
      }
      case "lower": {
        const s = vals[0];
        if (typeof s === "string") return this.checkString(s.toLowerCase());
        return s === null ? "" : null;
      }
      case "upper": {
        const s = vals[0];
        if (typeof s === "string") return this.checkString(s.toUpperCase());
        return s === null ? "" : null;
      }
      case "trim": {
        const s = vals[0];
        if (typeof s === "string") return this.checkString(s.trim());
        return s === null ? "" : null;
      }
      case "hsl": {
        const h = vals[0];
        const s = vals[1];
        const l = vals[2];
        const a = vals[3];
        if (typeof h !== "number" || typeof s !== "number" || typeof l !== "number") return null;
        if (a !== undefined && typeof a !== "number") return null;
        return this.checkString(formatHslCss(h, s, l, a));
      }
      case "rgb": {
        const r = vals[0];
        const g = vals[1];
        const b = vals[2];
        const a = vals[3];
        if (typeof r !== "number" || typeof g !== "number" || typeof b !== "number") return null;
        if (a !== undefined && typeof a !== "number") return null;
        return this.checkString(formatRgbCss(r, g, b, a));
      }
      case "mixColor": {
        const c1 = vals[0];
        const c2 = vals[1];
        const t = vals[2];
        if (typeof c1 !== "string" || typeof c2 !== "string" || typeof t !== "number") return null;
        const p1 = parseColorString(c1);
        const p2 = parseColorString(c2);
        if (!p1 || !p2) return null;
        const ratio = clampNum(t, 0, 1);
        const r = p1.r + (p2.r - p1.r) * ratio;
        const g = p1.g + (p2.g - p1.g) * ratio;
        const b = p1.b + (p2.b - p1.b) * ratio;
        const a = p1.a + (p2.a - p1.a) * ratio;
        return this.checkString(a >= 0.9995 ? formatRgbCss(r, g, b) : formatRgbCss(r, g, b, a));
      }
      case "len": {
        const x = vals[0];
        if (Array.isArray(x)) return x.length;
        if (typeof x === "string") return stringCodePointLength(x);
        if (isPlainRecord(x)) return Object.keys(x).length;
        return 0;
      }
      default:
        return null;
    }
  }

  #evalCollectionOp(
    op: UiExprMethodName,
    target: UiExprValue,
    args: readonly UiExprNode[],
    locals: Readonly<Record<string, UiExprValue>> | null,
  ): UiExprValue {
    switch (op) {
      case "sum": {
        if (!Array.isArray(target)) return null;
        const cb = args[0];
        const arrow = cb?.type === "arrow" ? cb : null;
        let total = 0;
        for (let i = 0; i < target.length; i++) {
          this.tick();
          const el = readArrayElem(target, i);
          const v = arrow ? this.#callArrow(arrow, locals, el, i) : el;
          if (typeof v === "number") {
            total += v;
            if (!Number.isFinite(total)) return null;
          }
        }
        return normalizeZero(total);
      }

      case "avg": {
        if (!Array.isArray(target)) return null;
        const cb = args[0];
        const arrow = cb?.type === "arrow" ? cb : null;
        let total = 0;
        let count = 0;
        for (let i = 0; i < target.length; i++) {
          this.tick();
          const el = readArrayElem(target, i);
          const v = arrow ? this.#callArrow(arrow, locals, el, i) : el;
          if (typeof v === "number") {
            total += v;
            count += 1;
            if (!Number.isFinite(total)) return null;
          }
        }
        if (count === 0) return null;
        const res = total / count;
        return Number.isFinite(res) ? normalizeZero(res) : null;
      }

      case "count": {
        if (!Array.isArray(target)) return null;
        const cb = args[0];
        if (!cb) return target.length;
        const arrow = cb.type === "arrow" ? cb : null;
        if (!arrow) return null;
        let matched = 0;
        for (let i = 0; i < target.length; i++) {
          this.tick();
          const el = readArrayElem(target, i);
          if (isTruthy(this.#callArrow(arrow, locals, el, i))) matched += 1;
        }
        return matched;
      }

      case "filter": {
        if (!Array.isArray(target)) return null;
        const cb = args[0];
        if (!cb || cb.type !== "arrow") return null;
        const out: UiExprValue[] = [];
        for (let i = 0; i < target.length; i++) {
          this.tick();
          const el = readArrayElem(target, i);
          if (isTruthy(this.#callArrow(cb, locals, el, i))) {
            if (out.length >= UI_EXPR_MAX_ARRAY_LENGTH) failExpr("max_array_length_exceeded");
            this.chargeElements(1);
            out.push(el);
          }
        }
        return this.checkArray(out);
      }

      case "map": {
        if (!Array.isArray(target)) return null;
        const cb = args[0];
        if (!cb || cb.type !== "arrow") return null;
        if (target.length > UI_EXPR_MAX_ARRAY_LENGTH) failExpr("max_array_length_exceeded");
        this.chargeElements(target.length);
        const out: UiExprValue[] = [];
        for (let i = 0; i < target.length; i++) {
          this.tick();
          const el = readArrayElem(target, i);
          out.push(this.#callArrow(cb, locals, el, i));
        }
        return this.checkArray(out);
      }

      case "sortBy": {
        if (!Array.isArray(target)) return null;
        if (target.length > UI_EXPR_MAX_ARRAY_LENGTH) failExpr("max_array_length_exceeded");
        this.chargeElements(target.length);
        const keyArg = args[0]!;
        const dirVal = args[1] ? this.evalNode(args[1], locals) : "asc";
        const desc = dirVal === "desc";
        const arrow = keyArg.type === "arrow" ? keyArg : null;
        const keyProp = arrow ? null : this.evalNode(keyArg, locals);
        if (!arrow && (typeof keyProp !== "string" || FORBIDDEN_EXPR_KEYS.has(keyProp))) return null;

        const decorated: { readonly item: UiExprValue; readonly key: UiExprValue; readonly idx: number }[] = [];
        for (let i = 0; i < target.length; i++) {
          this.tick();
          const el = readArrayElem(target, i);
          let key: UiExprValue;
          if (arrow) {
            key = this.#callArrow(arrow, locals, el, i);
          } else if (isPlainRecord(el) && Object.hasOwn(el, keyProp as string)) {
            key = normalizeExternalValue(el[keyProp as string]);
          } else {
            key = null;
          }
          decorated.push({ item: el, key, idx: i });
        }

        decorated.sort((a, b) => {
          this.tick();
          const ka = a.key;
          const kb = b.key;
          if (ka === kb) return a.idx - b.idx;
          if (ka === null) return 1;
          if (kb === null) return -1;
          let cmp = 0;
          if (typeof ka === "number" && typeof kb === "number") {
            cmp = ka < kb ? -1 : ka > kb ? 1 : 0;
          } else if (typeof ka === "string" && typeof kb === "string") {
            cmp = ka < kb ? -1 : ka > kb ? 1 : 0;
          } else {
            const sa = toDisplayString(ka);
            const sb = toDisplayString(kb);
            cmp = sa < sb ? -1 : sa > sb ? 1 : 0;
          }
          if (cmp !== 0) return desc ? -cmp : cmp;
          return a.idx - b.idx;
        });

        return this.checkArray(decorated.map((d) => d.item));
      }

      case "reduce": {
        if (!Array.isArray(target)) return null;
        const cb = args[0];
        if (!cb || cb.type !== "arrow") return null;
        let acc = this.evalNode(args[1]!, locals);
        for (let i = 0; i < target.length; i++) {
          this.tick();
          const el = readArrayElem(target, i);
          acc = this.#callArrow(cb, locals, acc, el);
        }
        return this.checkContainer(acc);
      }

      case "slice": {
        const startVal = this.evalNode(args[0]!, locals);
        if (typeof startVal !== "number") return null;
        const start = Math.trunc(startVal);
        let end: number | undefined;
        if (args[1] !== undefined) {
          const endVal = this.evalNode(args[1], locals);
          if (typeof endVal !== "number") return null;
          end = Math.trunc(endVal);
        }
        if (Array.isArray(target)) {
          const len = target.length;
          const from = start < 0 ? Math.max(len + start, 0) : Math.min(start, len);
          const to = end === undefined ? len : end < 0 ? Math.max(len + end, 0) : Math.min(end, len);
          const count = Math.max(0, to - from);
          if (count > UI_EXPR_MAX_ARRAY_LENGTH) failExpr("max_array_length_exceeded");
          this.chargeElements(count);
          const out: UiExprValue[] = [];
          for (let i = from; i < to; i++) {
            this.tick();
            out.push(readArrayElem(target, i));
          }
          return this.checkArray(out);
        }
        if (typeof target === "string") {
          return this.checkString(sliceStringCodePoints(target, start, end));
        }
        return null;
      }

      case "includes": {
        const needle = this.evalNode(args[0]!, locals);
        if (Array.isArray(target)) {
          for (let i = 0; i < target.length; i++) {
            this.tick();
            if (readArrayElem(target, i) === needle) return true;
          }
          return false;
        }
        if (typeof target === "string") {
          return typeof needle === "string" ? target.includes(needle) : false;
        }
        return false;
      }

      case "join": {
        if (!Array.isArray(target)) return null;
        const sepVal = args[0] !== undefined ? this.evalNode(args[0], locals) : ",";
        const sep = toDisplayString(sepVal);
        let totalLen = 0;
        const parts: string[] = [];
        for (let i = 0; i < target.length; i++) {
          this.tick();
          const part = toDisplayString(readArrayElem(target, i));
          totalLen += (i > 0 ? sep.length : 0) + part.length;
          if (totalLen > UI_EXPR_MAX_STRING_LENGTH) failExpr("max_string_length_exceeded");
          parts.push(part);
        }
        return this.checkString(parts.join(sep));
      }
    }
  }
}

/**
 * Evaluates a compiled `UiExprNode` against `scope` with strict step, value-depth, array-length,
 * string-length, shared budget, and prototype-isolation guardrails. Never throws uncaught exceptions.
 */
export function evaluateUiExpression(
  ast: UiExprNode,
  scope: Readonly<Record<string, unknown>>,
  options?: EvaluateUiExpressionOptions,
): UiExprEvalResult {
  if (options?.budget?.exceeded) {
    return { ok: false, reason: options.budget.reason ?? "eval_budget_exceeded" };
  }
  const safeScope = isPlainRecord(scope) ? scope : {};
  const ctx = new EvalContext(safeScope, options);
  try {
    const value = ctx.evalNode(ast, null);
    if (Array.isArray(value) && value.length > UI_EXPR_MAX_ARRAY_LENGTH) {
      return { ok: false, reason: "max_array_length_exceeded" };
    }
    if (typeof value === "string" && value.length > UI_EXPR_MAX_STRING_LENGTH) {
      return { ok: false, reason: "max_string_length_exceeded" };
    }
    ctx.checkContainer(value);
    return { ok: true, value, steps: ctx.steps };
  } catch (error) {
    if (error instanceof ExprError) {
      return { ok: false, reason: error.reason };
    }
    return { ok: false, reason: "internal_eval_error" };
  }
}
