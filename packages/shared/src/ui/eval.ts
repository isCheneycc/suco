// Precompiled template compiler/evaluator, deterministic document visitors, unified render snapshot
// evaluation, condition & button state/message helpers, template budget verification, and document search text extraction.
// Pure TS: no Node built-ins, no DOM, no dynamic code evaluation.

import {
  collectUiExpressionComputedDeps,
  compileUiExpression,
  createUiEvalBudget,
  evaluateUiExpression,
  isReservedUiExprIdentifier,
  UI_EXPR_MAX_SOURCE_LENGTH,
  type EvaluateUiExpressionOptions,
  type UiEvalBudget,
  type UiExprNode,
  type UiExprValue,
} from "../uiExpression.ts";
import {
  checkUiChartPlotable,
  cutSafeText,
  filterUiChartData,
  formatUiDefaultPercent,
  hasTemplatePlaceholder,
  isSafeUiKey,
  isValidStatePrimitive,
  isWellFormedUnicode,
  normalizeZero,
  resolveUiNumericValue,
  snapSliderValue,
} from "./primitives.ts";
import {
  MAX_TEMPLATE_KEY_RAW_LEN,
  MAX_TEXT_LENGTH,
  UI_BLOCK_MAX_BUTTON_PAYLOAD_KEYS,
  UI_BLOCK_MAX_BUTTON_UPDATES,
  UI_BLOCK_MAX_INTERPOLATED_STRING_LEN,
  UI_BLOCK_MAX_SEARCH_TEXT_CHARS,
  UI_BLOCK_MAX_TEMPLATE_PARTS,
  UI_BLOCK_MAX_TOTAL_INTERPOLATED_CHARS,
  type CompiledUiBlock,
  type CompiledUiTemplate,
  type EvaluateUiTemplateOptions,
  type FormatUiButtonSubmitMessageOptions,
  type InterpolateUiTemplateOptions,
  type UiBlockCondition,
  type UiBlockExprCondition,
  type UiBlockNode,
  type UiButtonAction,
  type UiButtonSubmitAction,
  type UiColorSpec,
  type UiCompiledExprRef,
  type UiDocumentRenderSnapshot,
  type UiNumericSpec,
  type UiScopeRecord,
  type UiSnapshotConditionMode,
  type UiStatePrimitive,
  type UiStateRecord,
  type UiStyleOverride,
  type UiTemplateCompileResult,
  type UiTemplatePart,
} from "./types.ts";

export const MAX_TEMPLATE_EXPR_RAW_LEN = UI_EXPR_MAX_SOURCE_LENGTH + 8;

const MAX_SLIDER_FORMATTED_LEN = 24;

const SIMPLE_IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

// ---------- Precompiled Template Scanner & Evaluator ----------

type RawTemplateToken =
  | { readonly kind: "text"; readonly value: string }
  | { readonly kind: "expr"; readonly raw: string; readonly inner: string };

/**
 * Scans `{{ ... }}` placeholders while respecting quoted string literals and nested `{ ... }` object braces
 * so expressions like `{{ { a: 1 }.a }}` or `{{ "}}" }}` never terminate prematurely.
 */
function scanTemplateTokens(template: string): RawTemplateToken[] {
  const out: RawTemplateToken[] = [];
  const len = template.length;
  let textStart = 0;
  let i = 0;

  while (i < len) {
    if (template.charCodeAt(i) === 0x7b && i + 1 < len && template.charCodeAt(i + 1) === 0x7b) {
      let j = i + 2;
      let braceDepth = 0;
      let quote: number | null = null;
      let closeIdx = -1;

      while (j < len) {
        const c = template.charCodeAt(j);
        if (quote !== null) {
          if (c === 0x5c) {
            j += 2;
            continue;
          }
          if (c === quote) quote = null;
          j += 1;
          continue;
        }
        if (c === 0x22 || c === 0x27) {
          quote = c;
          j += 1;
          continue;
        }
        if (c === 0x7b) {
          braceDepth += 1;
          j += 1;
          continue;
        }
        if (c === 0x7d) {
          if (braceDepth === 0 && j + 1 < len && template.charCodeAt(j + 1) === 0x7d) {
            closeIdx = j;
            break;
          }
          if (braceDepth > 0) braceDepth -= 1;
          j += 1;
          continue;
        }
        j += 1;
      }

      if (closeIdx !== -1) {
        if (i > textStart) {
          out.push({ kind: "text", value: template.slice(textStart, i) });
        }
        out.push({
          kind: "expr",
          raw: template.slice(i, closeIdx + 2),
          inner: template.slice(i + 2, closeIdx),
        });
        i = closeIdx + 2;
        textStart = i;
        continue;
      }
      // Unclosed `{{`: treat the rest as literal text.
      break;
    }
    i += 1;
  }

  if (textStart < len) {
    out.push({ kind: "text", value: template.slice(textStart) });
  }
  return out;
}

/**
 * Compiles a template string containing `{{stateKey}}` and/or safe `{{expr}}` placeholders into a
 * zero-reparse `CompiledUiTemplate`. Enforces the exact same part-count and placeholder-length caps
 * checked by `isValidPrecompiledUiEntry` (S4).
 */
export function compileUiTemplate(template: string, knownKeys?: ReadonlySet<string>): UiTemplateCompileResult {
  if (typeof template !== "string" || !isWellFormedUnicode(template) || template.length > MAX_TEXT_LENGTH) {
    return { ok: false, reason: "invalid_template" };
  }
  if (!template.includes("{{")) {
    return {
      ok: true,
      template: { parts: template === "" ? [] : [{ kind: "text", value: template }] },
    };
  }
  const tokens = scanTemplateTokens(template);
  const parts: UiTemplatePart[] = [];
  const pushPart = (part: UiTemplatePart): boolean => {
    if (parts.length >= UI_BLOCK_MAX_TEMPLATE_PARTS) return false;
    parts.push(part);
    return true;
  };
  for (const tok of tokens) {
    if (tok.kind === "text") {
      if (!pushPart(tok)) return { ok: false, reason: "max_template_parts_exceeded" };
      continue;
    }
    const trimmed = tok.inner.trim();
    if (trimmed === "") {
      if (!pushPart({ kind: "text", value: tok.raw })) return { ok: false, reason: "max_template_parts_exceeded" };
      continue;
    }
    if (knownKeys?.has(trimmed) && isSafeUiKey(trimmed)) {
      if (tok.raw.length > MAX_TEMPLATE_KEY_RAW_LEN) return { ok: false, reason: "template_placeholder_too_long" };
      if (!pushPart({ kind: "key", key: trimmed, raw: tok.raw })) {
        return { ok: false, reason: "max_template_parts_exceeded" };
      }
      continue;
    }
    if (SIMPLE_IDENT_RE.test(trimmed) && isSafeUiKey(trimmed) && !isReservedUiExprIdentifier(trimmed)) {
      if (tok.raw.length > MAX_TEMPLATE_KEY_RAW_LEN) return { ok: false, reason: "template_placeholder_too_long" };
      if (!pushPart({ kind: "key", key: trimmed, raw: tok.raw })) {
        return { ok: false, reason: "max_template_parts_exceeded" };
      }
      continue;
    }
    if (tok.raw.length > MAX_TEMPLATE_EXPR_RAW_LEN) return { ok: false, reason: "template_placeholder_too_long" };
    const exprRes = compileUiExpression(trimmed);
    if (!exprRes.ok) return { ok: false, reason: exprRes.reason };
    if (!pushPart({ kind: "expr", source: trimmed, ast: exprRes.ast, raw: tok.raw })) {
      return { ok: false, reason: "max_template_parts_exceeded" };
    }
  }
  return { ok: true, template: { parts } };
}

function compileUiTemplateLenient(template: string, knownKeys?: ReadonlySet<string>): CompiledUiTemplate {
  const tokens = scanTemplateTokens(template);
  const parts: UiTemplatePart[] = [];
  for (const tok of tokens) {
    if (tok.kind === "text") {
      parts.push(tok);
      continue;
    }
    const trimmed = tok.inner.trim();
    if (trimmed === "") {
      parts.push({ kind: "text", value: tok.raw });
      continue;
    }
    if (knownKeys?.has(trimmed) && isSafeUiKey(trimmed)) {
      parts.push({ kind: "key", key: trimmed, raw: tok.raw });
      continue;
    }
    if (SIMPLE_IDENT_RE.test(trimmed) && isSafeUiKey(trimmed) && !isReservedUiExprIdentifier(trimmed)) {
      parts.push({ kind: "key", key: trimmed, raw: tok.raw });
      continue;
    }
    const exprRes = compileUiExpression(trimmed);
    if (exprRes.ok) {
      parts.push({ kind: "expr", source: trimmed, ast: exprRes.ast, raw: tok.raw });
    } else {
      parts.push({ kind: "text", value: tok.raw });
    }
  }
  return { parts };
}

function formatTemplateValue(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number" && Number.isFinite(value)) return String(normalizeZero(value));
  return "";
}

/**
 * Evaluates a precompiled `CompiledUiTemplate` against `scope` (state + computed) with zero re-tokenizing
 * and strict output length bounding.
 */
export function evaluateUiTemplate(
  compiled: CompiledUiTemplate,
  scope: Readonly<Record<string, unknown>>,
  options?: EvaluateUiTemplateOptions,
): string {
  const hasScope = typeof scope === "object" && scope !== null;
  const maxLen = Math.max(
    1,
    Math.min(
      UI_BLOCK_MAX_INTERPOLATED_STRING_LEN,
      options?.maxLength !== undefined && Number.isFinite(options.maxLength)
        ? Math.floor(options.maxLength)
        : UI_BLOCK_MAX_INTERPOLATED_STRING_LEN,
    ),
  );

  const failedComputed = options?.failedComputed;
  let out = "";
  for (const part of compiled.parts) {
    let chunk: string;
    if (part.kind === "text") {
      chunk = part.value;
    } else if (part.kind === "key") {
      if (failedComputed?.has(part.key)) {
        chunk = "";
      } else if (hasScope && isSafeUiKey(part.key) && Object.hasOwn(scope, part.key)) {
        chunk = formatTemplateValue(scope[part.key]);
      } else {
        chunk = part.raw;
      }
    } else if (failedComputed && hasFailedComputedDep(part.ast, failedComputed)) {
      chunk = "";
    } else {
      const res = evaluateUiExpression(part.ast, hasScope ? scope : {}, options);
      chunk = res.ok ? formatTemplateValue(res.value) : "";
    }
    if (out.length + chunk.length > maxLen) {
      return cutSafeText(out + chunk, maxLen);
    }
    out += chunk;
  }
  return out;
}

/** Deterministic traversal over every template-eligible string field in a UI block document. */
export function visitDocTemplateStrings(
  doc: Pick<CompiledUiBlock, "title" | "root">,
  visit: (value: string) => void,
): void {
  const emit = (value: string | undefined) => {
    if (value !== undefined && value.length > 0) visit(value);
  };
  const emitColorTemplate = (spec: UiColorSpec | undefined) => {
    if (typeof spec === "string" && hasTemplatePlaceholder(spec)) visit(spec);
  };
  const emitStyleTemplates = (style: UiStyleOverride | undefined) => {
    if (!style) return;
    emitColorTemplate(style.background);
    emitColorTemplate(style.color);
    emitColorTemplate(style.borderColor);
  };
  emit(doc.title);
  const walk = (node: UiBlockNode) => {
    switch (node.type) {
      case "stack":
      case "grid":
      case "box":
        emitStyleTemplates(node.style);
        for (const child of node.children) walk(child);
        break;
      case "card":
        emit(node.title);
        emit(node.subtitle);
        emitStyleTemplates(node.style);
        for (const child of node.children) walk(child);
        break;
      case "divider":
        emit(node.label);
        break;
      case "metric":
        emit(node.label);
        emit(node.value);
        emit(node.delta);
        emitStyleTemplates(node.style);
        break;
      case "callout":
        emit(node.title);
        emit(node.text);
        break;
      case "text":
        emit(node.content);
        emitStyleTemplates(node.style);
        break;
      case "progress":
        emit(node.label);
        emit(node.valueText);
        emitColorTemplate(node.color);
        emitStyleTemplates(node.style);
        break;
      case "badge":
        emit(node.label);
        emitColorTemplate(node.color);
        emitStyleTemplates(node.style);
        break;
      case "taskList":
        emit(node.title);
        for (const item of node.items) {
          emit(item.label);
          emit(item.detail);
        }
        break;
      case "table":
        for (const col of node.columns) emit(col);
        for (const row of node.rows) {
          for (const cell of row) {
            if (typeof cell === "string") emit(cell);
          }
        }
        break;
      case "tabs":
        for (const item of node.items) {
          emit(item.label);
          for (const child of item.children) walk(child);
        }
        break;
      case "toggle":
        emit(node.label);
        emit(node.description);
        break;
      case "slider":
        emit(node.label);
        emit(node.unit);
        break;
      case "choice":
        emit(node.label);
        for (const opt of node.options) emit(opt.label);
        break;
      case "radioGroup":
        emit(node.label);
        for (const opt of node.options) {
          emit(opt.label);
          emit(opt.description);
        }
        break;
      case "button":
        emit(node.label);
        if (node.action.kind === "submit") emit(node.action.message);
        break;
      case "fileRef":
        emit(node.label);
        emit(node.detail);
        break;
      case "chart":
        emit(node.title);
        if (node.kind === "arc") {
          emit(node.valueLabel);
          emit(node.subtitle);
          emitColorTemplate(node.color);
        } else if (node.kind === "sankey") {
          for (const n of node.nodes) emit(n.label);
        } else if (node.kind === "treemap") {
          for (const item of node.items) emit(item.label);
        } else {
          for (const s of node.series) emit(s.label);
        }
        break;
      case "flowchart":
        emit(node.title);
        for (const n of node.nodes) {
          emit(n.label);
          emit(n.subtitle);
        }
        for (const e of node.edges) emit(e.label);
        break;
      case "canvas":
        emit(node.title);
        emitColorTemplate(node.background);
        for (const prim of node.primitives) {
          if (prim.kind === "text") {
            emit(prim.content);
            emitColorTemplate(prim.color);
          } else if (prim.kind === "line") {
            emitColorTemplate(prim.stroke);
          } else {
            emitColorTemplate(prim.fill);
            emitColorTemplate(prim.stroke);
          }
        }
        break;
      default: {
        const exhaustive: never = node;
        return exhaustive;
      }
    }
  };
  walk(doc.root);
}

function hasFailedComputedDep(ast: UiExprNode, failedComputed: ReadonlySet<string>): boolean {
  if (failedComputed.size === 0) return false;
  for (const dep of collectUiExpressionComputedDeps(ast)) {
    if (failedComputed.has(dep)) return true;
  }
  return false;
}

function evaluateUiDocumentScopeWithBudget(
  doc: Pick<CompiledUiBlock, "computed" | "computedOrder">,
  state: Readonly<Record<string, unknown>>,
  budget: UiEvalBudget,
): { readonly scope: UiScopeRecord; readonly failedComputed: Set<string> } {
  const scope: UiScopeRecord = {};
  const failedComputed = new Set<string>();
  if (typeof state === "object" && state !== null) {
    for (const key of Object.keys(state)) {
      if (!isSafeUiKey(key)) continue;
      const val = state[key];
      if (typeof val === "string" || typeof val === "boolean" || val === null) {
        scope[key] = val;
      } else if (typeof val === "number" && Number.isFinite(val)) {
        scope[key] = normalizeZero(val);
      }
    }
  }
  if (!doc.computed || !doc.computedOrder || doc.computedOrder.length === 0) {
    return { scope, failedComputed };
  }
  for (const key of doc.computedOrder) {
    if (!isSafeUiKey(key) || !Object.hasOwn(doc.computed, key)) continue;
    if (budget.exceeded) {
      failedComputed.add(key);
      scope[key] = null;
      continue;
    }
    const entry = doc.computed[key]!;
    if (hasFailedComputedDep(entry.ast, failedComputed)) {
      failedComputed.add(key);
      scope[key] = null;
      continue;
    }
    const res = evaluateUiExpression(entry.ast, scope, { state, budget });
    if (budget.exceeded || !res.ok) {
      failedComputed.add(key);
      scope[key] = null;
      continue;
    }
    scope[key] = res.value;
  }
  return { scope, failedComputed };
}

/**
 * Evaluates a compiled document's `state` + topological `computed` expressions into a single flat scope
 * using a shared `UiEvalBudget`. Individual `computed` failures are isolated as `null` and propagate to
 * dependent `computed` entries without wasting budget.
 */
export function evaluateUiDocumentScope(
  doc: Pick<CompiledUiBlock, "computed" | "computedOrder">,
  state: Readonly<Record<string, unknown>>,
): UiScopeRecord {
  return evaluateUiDocumentScopeWithBudget(doc, state, createUiEvalBudget()).scope;
}

/** Deterministic traversal over every `{ expr, ast }` `visibleWhen` and `button.disabledWhen` condition in `root`. */
function visitDocExprConditions(root: UiBlockNode, visit: (cond: UiBlockExprCondition) => void): void {
  const walk = (node: UiBlockNode) => {
    if (node.visibleWhen && "expr" in node.visibleWhen) {
      visit(node.visibleWhen);
    }
    switch (node.type) {
      case "stack":
      case "grid":
      case "box":
      case "card":
        for (const child of node.children) walk(child);
        break;
      case "tabs":
        for (const item of node.items) {
          for (const child of item.children) walk(child);
        }
        break;
      case "button":
        if (node.disabledWhen && "expr" in node.disabledWhen) {
          visit(node.disabledWhen);
        }
        break;
      case "canvas":
        for (const prim of node.primitives) {
          if (prim.visibleWhen && "expr" in prim.visibleWhen) {
            visit(prim.visibleWhen);
          }
        }
        break;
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
      case "fileRef":
      case "chart":
      case "flowchart":
        break;
      default: {
        const exhaustive: never = node;
        return exhaustive;
      }
    }
  };
  walk(root);
}

/** Deterministic traversal over every render-time `{ expr, ast }` value binding (dynamic colors, progress/arc values). */
function visitDocExprRefs(root: UiBlockNode, visit: (ref: UiCompiledExprRef) => void): void {
  const emitColor = (spec: UiColorSpec | undefined) => {
    if (spec !== undefined && typeof spec !== "string") visit(spec);
  };
  const emitNumeric = (spec: UiNumericSpec | undefined) => {
    if (spec !== undefined && typeof spec !== "number") visit(spec);
  };
  const emitStyle = (style: UiStyleOverride | undefined) => {
    if (!style) return;
    emitColor(style.background);
    emitColor(style.color);
    emitColor(style.borderColor);
  };

  const walk = (node: UiBlockNode) => {
    switch (node.type) {
      case "stack":
      case "grid":
      case "box":
      case "card":
        emitStyle(node.style);
        for (const child of node.children) walk(child);
        break;
      case "metric":
      case "text":
        emitStyle(node.style);
        break;
      case "progress":
        emitNumeric(node.value);
        emitColor(node.color);
        emitStyle(node.style);
        break;
      case "badge":
        emitColor(node.color);
        emitStyle(node.style);
        break;
      case "tabs":
        for (const item of node.items) {
          for (const child of item.children) walk(child);
        }
        break;
      case "chart":
        if (node.kind === "arc") {
          emitNumeric(node.value);
          emitColor(node.color);
        }
        break;
      case "canvas":
        emitColor(node.background);
        for (const prim of node.primitives) {
          switch (prim.kind) {
            case "rect":
              emitNumeric(prim.x);
              emitNumeric(prim.y);
              emitNumeric(prim.width);
              emitNumeric(prim.height);
              emitNumeric(prim.radius);
              emitColor(prim.fill);
              emitColor(prim.stroke);
              break;
            case "circle":
              emitNumeric(prim.cx);
              emitNumeric(prim.cy);
              emitNumeric(prim.r);
              emitColor(prim.fill);
              emitColor(prim.stroke);
              break;
            case "ellipse":
              emitNumeric(prim.cx);
              emitNumeric(prim.cy);
              emitNumeric(prim.rx);
              emitNumeric(prim.ry);
              emitNumeric(prim.rotation);
              emitColor(prim.fill);
              emitColor(prim.stroke);
              break;
            case "line":
              emitNumeric(prim.x1);
              emitNumeric(prim.y1);
              emitNumeric(prim.x2);
              emitNumeric(prim.y2);
              emitColor(prim.stroke);
              break;
            case "polyline":
            case "polygon":
              for (const pt of prim.points) {
                emitNumeric(pt.x);
                emitNumeric(pt.y);
              }
              emitColor(prim.fill);
              emitColor(prim.stroke);
              break;
            case "path":
              emitColor(prim.fill);
              emitColor(prim.stroke);
              break;
            case "arc":
              emitNumeric(prim.cx);
              emitNumeric(prim.cy);
              emitNumeric(prim.r);
              emitNumeric(prim.startAngle);
              emitNumeric(prim.endAngle);
              emitColor(prim.fill);
              emitColor(prim.stroke);
              break;
            case "text":
              emitNumeric(prim.x);
              emitNumeric(prim.y);
              emitColor(prim.color);
              break;
          }
        }
        break;
      case "divider":
      case "callout":
      case "taskList":
      case "table":
      case "toggle":
      case "slider":
      case "choice":
      case "radioGroup":
      case "button":
      case "fileRef":
      case "flowchart":
        break;
      default: {
        const exhaustive: never = node;
        return exhaustive;
      }
    }
  };
  walk(root);
}

/**
 * Evaluates one immutable `(doc, state)` render snapshot under a single shared `UiEvalBudget` (M1 + M2 + M3 + MF-2):
 * 1. Computes `computed` fields in topological order (isolating individual failures/budget exhaustion as `null`);
 * 2. Evaluates each unique `visibleWhen.expr` and `button.disabledWhen.expr` ONCE into `conditions`
 *    (`boolean` on success, `null` on evaluation failure or budget exhaustion so callers can fail-closed);
 * 3. Evaluates each unique dynamic expression binding (style colors, progress/arc values) ONCE into `exprValues`;
 * 4. Counts deterministic static references of every template in `doc` (including style templates and
 *    `button.action.message`) and evaluates each unique template ONCE under the 32,768 chars output budget.
 */
export function evaluateUiDocumentRender(
  doc: Pick<CompiledUiBlock, "title" | "root" | "computed" | "computedOrder" | "compiledTemplates">,
  state: Readonly<Record<string, unknown>>,
): UiDocumentRenderSnapshot {
  const budget = createUiEvalBudget();
  const { scope, failedComputed } = evaluateUiDocumentScopeWithBudget(doc, state, budget);

  const uniqueConditions = new Map<string, UiExprNode>();
  visitDocExprConditions(doc.root, (cond) => {
    if (!uniqueConditions.has(cond.expr)) {
      uniqueConditions.set(cond.expr, cond.ast);
    }
  });

  const conditions = new Map<string, boolean | null>();
  let budgetExceeded = budget.exceeded;

  for (const [expr, ast] of uniqueConditions) {
    if (budget.exceeded) {
      budgetExceeded = true;
      conditions.set(expr, null);
      continue;
    }
    if (hasFailedComputedDep(ast, failedComputed)) {
      conditions.set(expr, null);
      continue;
    }
    const res = evaluateUiExpression(ast, scope, { state, budget });
    if (budget.exceeded) {
      budgetExceeded = true;
      conditions.set(expr, null);
      continue;
    }
    if (!res.ok) {
      conditions.set(expr, null);
      continue;
    }
    conditions.set(expr, res.value !== null && res.value !== false && res.value !== 0 && res.value !== "");
  }

  const uniqueExprRefs = new Map<string, UiExprNode>();
  visitDocExprRefs(doc.root, (ref) => {
    if (!uniqueExprRefs.has(ref.expr)) {
      uniqueExprRefs.set(ref.expr, ref.ast);
    }
  });

  const exprValues = new Map<string, UiExprValue>();
  for (const [expr, ast] of uniqueExprRefs) {
    if (budget.exceeded) {
      budgetExceeded = true;
      exprValues.set(expr, null);
      continue;
    }
    if (hasFailedComputedDep(ast, failedComputed)) {
      continue;
    }
    const res = evaluateUiExpression(ast, scope, { state, budget });
    if (budget.exceeded) {
      budgetExceeded = true;
      exprValues.set(expr, null);
      continue;
    }
    exprValues.set(expr, res.ok ? res.value : null);
  }

  const refCounts = new Map<string, number>();
  let plainChars = 0;
  visitDocTemplateStrings(doc, (value) => {
    if (value.includes("{{")) {
      refCounts.set(value, (refCounts.get(value) ?? 0) + 1);
    } else {
      plainChars += value.length;
    }
  });

  const templates = new Map<string, string>();
  let remainingChars = Math.max(0, UI_BLOCK_MAX_TOTAL_INTERPOLATED_CHARS - plainChars);
  if (plainChars > UI_BLOCK_MAX_TOTAL_INTERPOLATED_CHARS) budgetExceeded = true;

  const knownKeys = new Set(Object.keys(scope).filter((k) => isSafeUiKey(k)));

  for (const [rawTemplate, refCount] of refCounts) {
    if (budget.exceeded) {
      budgetExceeded = true;
      templates.set(rawTemplate, "");
      continue;
    }
    const compiled =
      doc.compiledTemplates && Object.hasOwn(doc.compiledTemplates, rawTemplate)
        ? doc.compiledTemplates[rawTemplate]!
        : compileUiTemplateLenient(rawTemplate, knownKeys);

    const rendered = evaluateUiTemplate(compiled, scope, {
      state,
      budget,
      failedComputed,
      maxLength: UI_BLOCK_MAX_INTERPOLATED_STRING_LEN,
    });
    if (budget.exceeded) budgetExceeded = true;

    const totalCost = rendered.length * refCount;
    if (totalCost <= remainingChars) {
      templates.set(rawTemplate, rendered);
      remainingChars -= totalCost;
    } else {
      budgetExceeded = true;
      const maxPerInstance = Math.min(UI_BLOCK_MAX_INTERPOLATED_STRING_LEN, Math.floor(remainingChars / refCount));
      const truncated = maxPerInstance > 0 ? cutSafeText(rendered, maxPerInstance) : "";
      templates.set(rawTemplate, truncated);
      remainingChars = Math.max(0, remainingChars - truncated.length * refCount);
    }
  }

  return { scope, failedComputed, templates, conditions, exprValues, budgetExceeded };
}

interface InternalSliderConstraint {
  readonly min: number;
  readonly max: number;
  readonly step?: number;
}

interface InternalControlConstraints {
  readonly sliders: Map<string, InternalSliderConstraint[]>;
  readonly allowedStrings: Map<string, Set<string>>;
}

function collectControlConstraints(root: UiBlockNode | undefined): InternalControlConstraints | null {
  if (!root) return null;
  const sliders = new Map<string, InternalSliderConstraint[]>();
  const allowedStrings = new Map<string, Set<string>>();

  const intersectAllowed = (key: string, ids: readonly string[]) => {
    const incoming = new Set(ids);
    const existing = allowedStrings.get(key);
    if (!existing) {
      allowedStrings.set(key, incoming);
      return;
    }
    const merged = new Set<string>();
    for (const id of existing) {
      if (incoming.has(id)) merged.add(id);
    }
    allowedStrings.set(key, merged);
  };

  const walk = (node: UiBlockNode) => {
    switch (node.type) {
      case "stack":
      case "grid":
      case "box":
      case "card":
        for (const child of node.children) walk(child);
        break;
      case "tabs":
        if (isSafeUiKey(node.stateKey)) {
          intersectAllowed(
            node.stateKey,
            node.items.map((item) => item.id),
          );
        }
        for (const item of node.items) {
          for (const child of item.children) walk(child);
        }
        break;
      case "choice":
      case "radioGroup":
        if (isSafeUiKey(node.stateKey)) {
          intersectAllowed(
            node.stateKey,
            node.options.map((opt) => opt.id),
          );
        }
        break;
      case "slider":
        if (isSafeUiKey(node.stateKey)) {
          let list = sliders.get(node.stateKey);
          if (!list) {
            list = [];
            sliders.set(node.stateKey, list);
          }
          list.push({
            min: node.min,
            max: node.max,
            ...(node.step !== undefined ? { step: node.step } : {}),
          });
        }
        break;
      case "divider":
      case "metric":
      case "callout":
      case "text":
      case "progress":
      case "badge":
      case "taskList":
      case "table":
      case "toggle":
      case "button":
      case "fileRef":
      case "chart":
      case "flowchart":
      case "canvas":
        break;
      default: {
        const exhaustive: never = node;
        return exhaustive;
      }
    }
  };
  walk(root);
  return sliders.size > 0 || allowedStrings.size > 0 ? { sliders, allowedStrings } : null;
}

/**
 * O(1) snapshot condition reader with fail-closed semantics (M1):
 * - `mode === "visible"`: unconditional -> `true`; `{ expr }` hitting `null` or missing -> `false` (hidden).
 * - `mode === "disabled"`: unconditional -> `false`; `{ expr }` hitting `null` or missing -> `true` (disabled).
 * - `{ stateKey, equals }`: fails closed if `stateKey` is in `snapshot.failedComputed` (`false` for visible,
 *   `true` for disabled); otherwise compares against `snapshot.scope` via `evaluateUiCondition`.
 */
export function evaluateUiSnapshotCondition(
  condition: UiBlockCondition | undefined,
  snapshot: Pick<UiDocumentRenderSnapshot, "scope" | "conditions"> &
    Partial<Pick<UiDocumentRenderSnapshot, "failedComputed">>,
  mode: UiSnapshotConditionMode,
): boolean {
  if (!condition) return mode === "visible";
  if ("expr" in condition) {
    const val = snapshot.conditions.get(condition.expr);
    if (val === true || val === false) return val;
    return mode === "disabled";
  }
  if (snapshot.failedComputed?.has(condition.stateKey)) {
    return mode === "disabled";
  }
  return evaluateUiCondition(condition, snapshot.scope);
}

/**
 * Pure button `set_state` evaluator sharing a single `UiEvalBudget` across `computed` scope and all
 * update expressions. Only updates keys declared in `doc.initialState` (and never `doc.computed`),
 * enforces primitive types & slider/choice domain constraints when `doc.root` is present, and aborts
 * atomically (`{}`) if the budget is exhausted (M6).
 */
export function evaluateUiButtonUpdates(
  action: UiButtonAction,
  doc: Pick<CompiledUiBlock, "initialState" | "computed" | "computedOrder"> & Partial<Pick<CompiledUiBlock, "root">>,
  state: Readonly<Record<string, unknown>>,
  options?: { readonly budget?: UiEvalBudget },
): UiStateRecord {
  if (!action || action.kind !== "set_state") return {};
  const budget = options?.budget ?? createUiEvalBudget();
  const { scope, failedComputed } = evaluateUiDocumentScopeWithBudget(doc, state, budget);
  if (budget.exceeded) return {};

  const constraints = collectControlConstraints(doc.root);
  const keys = Object.keys(action.updates).slice(0, UI_BLOCK_MAX_BUTTON_UPDATES);
  const next: UiStateRecord = {};

  for (const key of keys) {
    if (!isSafeUiKey(key)) continue;
    if (!doc.initialState || !Object.hasOwn(doc.initialState, key)) continue;
    if (doc.computed && Object.hasOwn(doc.computed, key)) continue;
    const entry = action.updates[key];
    if (entry === undefined) continue;

    let rawVal: unknown;
    if (typeof entry === "object" && entry !== null && "ast" in entry) {
      if (hasFailedComputedDep(entry.ast, failedComputed)) continue;
      const res = evaluateUiExpression(entry.ast, scope, { state, budget });
      if (budget.exceeded) return {};
      if (!res.ok) continue;
      rawVal = res.value;
    } else {
      rawVal = entry;
    }

    if (!isValidStatePrimitive(rawVal)) continue;
    let resolved: UiStatePrimitive = typeof rawVal === "number" ? normalizeZero(rawVal) : rawVal;
    if (typeof resolved !== typeof doc.initialState[key]) continue;

    if (constraints) {
      if (typeof resolved === "number") {
        const sliderSpecs = constraints.sliders.get(key);
        if (sliderSpecs) {
          for (const spec of sliderSpecs) {
            resolved = snapSliderValue(resolved, spec.min, spec.max, spec.step);
          }
        }
      } else if (typeof resolved === "string") {
        const allowed = constraints.allowedStrings.get(key);
        if (allowed !== undefined && !allowed.has(resolved)) continue;
      }
    }

    next[key] = resolved;
  }

  return next;
}

/**
 * Pure button `submit` message formatter backed by a precomputed `UiDocumentRenderSnapshot`:
 * reads the rendered `action.message` template in O(1) from `snapshot.templates` (with a bounded fallback
 * if absent) and appends safe primitive `payloadKeys` summary lines when configured.
 */
export function formatUiButtonSubmitMessage(
  action: UiButtonSubmitAction,
  snapshot: Pick<UiDocumentRenderSnapshot, "scope" | "templates">,
  state?: Readonly<Record<string, unknown>>,
  options?: FormatUiButtonSubmitMessageOptions,
): string {
  const rawMessage = typeof action.message === "string" ? action.message : "";
  let base: string;
  if (rawMessage.includes("{{")) {
    const cached = snapshot.templates.get(rawMessage);
    base =
      cached !== undefined
        ? cached
        : interpolateUiTemplate(rawMessage, snapshot.scope, {
            ...(state ? { state } : {}),
            budget: createUiEvalBudget(),
            maxLength: UI_BLOCK_MAX_INTERPOLATED_STRING_LEN,
          });
  } else {
    base = rawMessage;
  }
  base = base.trim();
  if (base === "" && options?.allowEmptyFallback === false) {
    return "";
  }

  const payloadLines: string[] = [];
  if (Array.isArray(action.payloadKeys) && action.payloadKeys.length > 0) {
    const seen = new Set<string>();
    const hasState = typeof state === "object" && state !== null;
    for (const key of action.payloadKeys) {
      if (seen.size >= UI_BLOCK_MAX_BUTTON_PAYLOAD_KEYS) break;
      if (!isSafeUiKey(key) || seen.has(key)) continue;
      seen.add(key);

      let val: unknown;
      if (Object.hasOwn(snapshot.scope, key)) {
        val = snapshot.scope[key];
      } else if (hasState && Object.hasOwn(state, key)) {
        val = state[key];
      }

      if (typeof val === "string") {
        const flat = val.replace(/[\r\n]+/g, " ").trim();
        payloadLines.push(`- ${key}: ${flat}`);
      } else if (typeof val === "boolean") {
        payloadLines.push(`- ${key}: ${val ? "true" : "false"}`);
      } else if (typeof val === "number" && Number.isFinite(val)) {
        payloadLines.push(`- ${key}: ${String(normalizeZero(val))}`);
      }
    }
  }

  let combined: string;
  if (base !== "" && payloadLines.length > 0) {
    combined = `${base}\n\n${payloadLines.join("\n")}`;
  } else if (base !== "") {
    combined = base;
  } else if (payloadLines.length > 0) {
    combined = payloadLines.join("\n");
  } else {
    combined = isSafeUiKey(action.actionId) ? action.actionId : "";
  }

  return cutSafeText(combined, UI_BLOCK_MAX_INTERPOLATED_STRING_LEN);
}

/**
 * Strict button `submit` message formatter: returns `""` immediately whenever the rendered `action.message`
 * template trims to empty (never falling back to `payloadKeys` or `action.actionId`).
 */
export function formatUiButtonSubmitMessageStrict(
  action: UiButtonSubmitAction,
  snapshot: Pick<UiDocumentRenderSnapshot, "scope" | "templates">,
  state?: Readonly<Record<string, unknown>>,
): string {
  return formatUiButtonSubmitMessage(action, snapshot, state, { allowEmptyFallback: false });
}

function collectStateKeyMaxLengths(
  root: UiBlockNode,
  initialState: Readonly<UiStateRecord>,
  initialScope: Readonly<UiScopeRecord>,
): Map<string, number> {
  const maxKeyLen = new Map<string, number>();
  const bumpKey = (key: string, len: number) => {
    const prev = maxKeyLen.get(key) ?? 0;
    if (len > prev) maxKeyLen.set(key, len);
  };
  for (const [k, v] of Object.entries(initialState)) {
    bumpKey(k, String(v).length);
  }
  const collectStateBounds = (node: UiBlockNode) => {
    switch (node.type) {
      case "stack":
      case "grid":
      case "box":
      case "card":
        for (const child of node.children) collectStateBounds(child);
        break;
      case "tabs":
        for (const item of node.items) {
          bumpKey(node.stateKey, item.id.length);
          for (const child of item.children) collectStateBounds(child);
        }
        break;
      case "toggle":
        bumpKey(node.stateKey, 5); // "false"
        break;
      case "slider":
        bumpKey(node.stateKey, MAX_SLIDER_FORMATTED_LEN);
        break;
      case "choice":
      case "radioGroup":
        for (const opt of node.options) bumpKey(node.stateKey, opt.id.length);
        break;
      case "button":
        if (node.action.kind === "set_state") {
          for (const [k, v] of Object.entries(node.action.updates)) {
            if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
              bumpKey(k, String(v).length);
            }
          }
        }
        break;
      case "divider":
      case "metric":
      case "callout":
      case "text":
      case "progress":
      case "badge":
      case "taskList":
      case "table":
      case "fileRef":
      case "chart":
      case "flowchart":
      case "canvas":
        break;
      default: {
        const exhaustive: never = node;
        return exhaustive;
      }
    }
  };
  collectStateBounds(root);
  for (const [k, v] of Object.entries(initialScope)) {
    if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
      bumpKey(k, String(v).length);
    }
  }
  return maxKeyLen;
}

/**
 * Shared static + initial-computed template expansion budget verifier used by both `compileUiBlock`
 * and `isValidPrecompiledUiEntry` (M2 + M3). Returns `false` when any template is missing or exceeds caps.
 */
export function verifyCompiledTemplateExpansionBudget(
  doc: Pick<CompiledUiBlock, "title" | "root" | "initialState" | "computed" | "computedOrder" | "compiledTemplates">,
): boolean {
  const budget = createUiEvalBudget();
  const { scope: initialScope } = evaluateUiDocumentScopeWithBudget(doc, doc.initialState, budget);
  const maxKeyLen = collectStateKeyMaxLengths(doc.root, doc.initialState, initialScope);
  const memoExpandedLen = new Map<string, number>();

  let totalChars = 0;
  let ok = true;

  visitDocTemplateStrings(doc, (value) => {
    if (!ok) return;
    let expandedLen = value.length;
    if (value.includes("{{")) {
      const cached = memoExpandedLen.get(value);
      if (cached !== undefined) {
        expandedLen = cached;
      } else {
        if (!doc.compiledTemplates || !Object.hasOwn(doc.compiledTemplates, value)) {
          ok = false;
          return;
        }
        const compiled = doc.compiledTemplates[value]!;
        let staticLen = 0;
        for (const part of compiled.parts) {
          if (part.kind === "text") {
            staticLen += part.value.length;
          } else if (part.kind === "key") {
            const worst = maxKeyLen.get(part.key);
            staticLen += worst !== undefined ? Math.max(worst, part.raw.length) : part.raw.length;
          } else {
            staticLen += part.raw.length;
          }
          if (staticLen > UI_BLOCK_MAX_INTERPOLATED_STRING_LEN) {
            ok = false;
            return;
          }
        }
        let actualLen = 0;
        for (const part of compiled.parts) {
          if (part.kind === "text") {
            actualLen += part.value.length;
          } else if (part.kind === "key") {
            actualLen += Object.hasOwn(initialScope, part.key)
              ? formatTemplateValue(initialScope[part.key]).length
              : part.raw.length;
          } else {
            const evalRes = evaluateUiExpression(part.ast, initialScope, { state: doc.initialState, budget });
            actualLen += evalRes.ok ? formatTemplateValue(evalRes.value).length : 0;
          }
          if (actualLen > UI_BLOCK_MAX_INTERPOLATED_STRING_LEN) {
            ok = false;
            return;
          }
        }
        expandedLen = Math.max(staticLen, actualLen);
        memoExpandedLen.set(value, expandedLen);
      }
    }
    if (expandedLen > UI_BLOCK_MAX_INTERPOLATED_STRING_LEN) {
      ok = false;
      return;
    }
    totalChars += expandedLen;
    if (totalChars > UI_BLOCK_MAX_TOTAL_INTERPOLATED_CHARS) {
      ok = false;
    }
  });

  return ok;
}

/**
 * Evaluates a declarative condition (`{ stateKey, equals }` or precompiled `{ expr, ast }`) against `scope`.
 * Zero `eval`; prototype keys never match.
 */
export function evaluateUiCondition(
  condition: UiBlockCondition | { readonly expr: string; readonly ast?: UiExprNode } | undefined,
  scope: Readonly<Record<string, unknown>>,
  options?: EvaluateUiExpressionOptions,
): boolean {
  if (!condition) return true;
  if ("expr" in condition) {
    let ast = condition.ast;
    if (!ast) {
      const compiled = compileUiExpression(condition.expr);
      if (!compiled.ok) return false;
      ast = compiled.ast;
    }
    const res = evaluateUiExpression(ast, scope, options);
    if (!res.ok) return false;
    return res.value !== null && res.value !== false && res.value !== 0 && res.value !== "";
  }
  if (!isSafeUiKey(condition.stateKey)) return false;
  if (typeof scope !== "object" || scope === null || !Object.hasOwn(scope, condition.stateKey)) return false;
  return scope[condition.stateKey] === condition.equals;
}

/**
 * Replaces `{{key}}` and safe `{{expr}}` placeholders against `scope` (state + computed).
 * Uses `options.compiledTemplates` when provided for zero-reparse evaluation; otherwise parses safely on demand.
 * Unknown simple keys and forbidden/prototype keys (`__proto__`, `constructor`, `toString`, …) are never leaked.
 */
export function interpolateUiTemplate(
  template: string,
  scope: Readonly<Record<string, unknown>>,
  options?: InterpolateUiTemplateOptions,
): string {
  if (!template.includes("{{")) return template;
  if (options?.compiledTemplates && Object.hasOwn(options.compiledTemplates, template)) {
    return evaluateUiTemplate(options.compiledTemplates[template]!, scope, options);
  }
  const hasScope = typeof scope === "object" && scope !== null;
  const knownKeys = hasScope ? new Set(Object.keys(scope).filter((k) => isSafeUiKey(k))) : undefined;
  const compiled = compileUiTemplateLenient(template, knownKeys);
  return evaluateUiTemplate(compiled, scope, options);
}

/**
 * Extracts initially visible text of a compiled UI block for `⌘F` search:
 * evaluates one shared render snapshot via `evaluateUiDocumentRender`, respects `visibleWhen`, traverses only
 * each `tabs` control's initially active tab (while keeping all tab bar labels), and applies `chart.filterByState`.
 */
export function extractUiBlockSearchText(doc: CompiledUiBlock): string {
  const render = evaluateUiDocumentRender(doc, doc.initialState);
  const { scope, templates } = render;
  const parts: string[] = [];
  const renderText = (value: string | undefined): string =>
    value === undefined ? "" : (value.includes("{{") ? (templates.get(value) ?? value) : value).trim();
  const push = (value: string | undefined) => {
    const rendered = renderText(value);
    if (rendered !== "") parts.push(rendered);
  };

  push(doc.title);

  const visit = (node: UiBlockNode) => {
    if (!evaluateUiSnapshotCondition(node.visibleWhen, render, "visible")) return;
    switch (node.type) {
      case "stack":
      case "grid":
      case "box":
        for (const child of node.children) visit(child);
        break;
      case "card":
        push(node.title);
        push(node.subtitle);
        for (const child of node.children) visit(child);
        break;
      case "divider":
        push(node.label);
        break;
      case "metric":
        push(node.label);
        push(node.value);
        push(node.delta);
        break;
      case "callout":
        push(node.title);
        push(node.text);
        break;
      case "text":
        push(node.content);
        break;
      case "progress": {
        push(node.label);
        const explicit = renderText(node.valueText);
        if (explicit !== "") {
          parts.push(explicit);
        } else {
          const resolved = resolveUiNumericValue(node.value, render);
          if (resolved !== undefined) parts.push(formatUiDefaultPercent(resolved, node.max));
        }
        break;
      }
      case "badge":
        push(node.label);
        break;
      case "taskList":
        push(node.title);
        for (const item of node.items) {
          push(item.label);
          push(item.detail);
        }
        break;
      case "table":
        for (const col of node.columns) push(col);
        for (const row of node.rows) {
          for (const cell of row) {
            if (cell !== null) push(String(cell));
          }
        }
        break;
      case "tabs": {
        for (const item of node.items) push(item.label);
        const rawActive = Object.hasOwn(scope, node.stateKey) ? scope[node.stateKey] : undefined;
        const active =
          (typeof rawActive === "string" ? node.items.find((item) => item.id === rawActive) : undefined) ??
          node.items[0];
        if (active) {
          for (const child of active.children) visit(child);
        }
        break;
      }
      case "toggle":
        push(node.label);
        push(node.description);
        break;
      case "slider":
        push(node.label);
        push(node.unit);
        break;
      case "choice":
        push(node.label);
        for (const opt of node.options) push(opt.label);
        break;
      case "radioGroup":
        push(node.label);
        for (const opt of node.options) {
          push(opt.label);
          push(opt.description);
        }
        break;
      case "button":
        push(node.label);
        break;
      case "fileRef":
        push(node.label);
        push(node.path);
        push(node.detail);
        break;
      case "chart": {
        push(node.title);
        if (node.kind === "arc") {
          const explicit = renderText(node.valueLabel);
          if (explicit !== "") {
            parts.push(explicit);
          } else {
            const plotability = checkUiChartPlotable(node, undefined, render);
            if (plotability.plotable && plotability.arcValue !== undefined && plotability.arcMax !== undefined) {
              parts.push(formatUiDefaultPercent(plotability.arcValue, plotability.arcMax));
            }
          }
          push(node.subtitle);
          break;
        }
        if (node.kind === "sankey") {
          for (const n of node.nodes) push(n.label);
          break;
        }
        if (node.kind === "treemap") {
          for (const item of node.items) push(item.label);
          break;
        }
        const visibleRows = filterUiChartData(node, scope);
        if (visibleRows.length === 0) break;
        if (node.kind !== "pie") {
          for (const s of node.series) push(s.label ?? s.key);
        }
        const seenLabels = new Set<string>();
        for (const datum of visibleRows) {
          const xVal = Object.hasOwn(datum, node.xKey) ? datum[node.xKey] : undefined;
          if (typeof xVal === "string") {
            const trimmed = xVal.trim();
            if (trimmed !== "" && !seenLabels.has(trimmed)) {
              seenLabels.add(trimmed);
              parts.push(trimmed);
            }
          }
        }
        break;
      }
      case "flowchart":
        push(node.title);
        for (const n of node.nodes) {
          push(n.label);
          push(n.subtitle);
        }
        for (const e of node.edges) push(e.label);
        break;
      case "canvas":
        push(node.title);
        for (const prim of node.primitives) {
          if (prim.kind === "text" && evaluateUiSnapshotCondition(prim.visibleWhen, render, "visible")) {
            push(prim.content);
          }
        }
        break;
      default: {
        const exhaustive: never = node;
        return exhaustive;
      }
    }
  };

  visit(doc.root);
  const joined = parts.join(" ").replace(/\s+/g, " ").trim();
  return joined.length <= UI_BLOCK_MAX_SEARCH_TEXT_CHARS
    ? joined
    : cutSafeText(joined, UI_BLOCK_MAX_SEARCH_TEXT_CHARS).trimEnd();
}
