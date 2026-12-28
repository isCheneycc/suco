// Strict bounded OpenUI Lang AST parser and static `SubmitButton` authorization analyzer for Host validation.
// Never uses `autoClose` or silent duplicate-statement overwriting when authorizing user submissions.
import { type ASTNode, parseExpression, split, tokenize } from "@openuidev/lang-core";
import { isSafeUiActionId } from "@suco/protocol";
import { UI_BLOCK_MAX_RAW_BYTES } from "@suco/shared";
import { classifyOpenUiEntryRoot, OPENUI_ACTION_CALLS, OPENUI_BLOCKED_CALLS } from "./openuiPolicy.ts";
import {
  type OpenUiSlotConstraint,
  SUCO_OPENUI_COMPONENT_NAMES,
  SUCO_OPENUI_COMPONENT_SLOT_CONSTRAINTS,
} from "./openuiSpec.ts";

process.env.OPENUI_TELEMETRY_DISABLED = "1";

export const OPENUI_AST_MAX_TOKENS = 8_192;
export const OPENUI_AST_MAX_STATEMENTS = 256;
export const OPENUI_AST_MAX_NODES = 4_096;
export const OPENUI_AST_MAX_DEPTH = 32;
export const OPENUI_AST_MAX_WALK_VISITS = 4_096;

/** `TokenType.StateVar` in `@openuidev/lang-core` (`T.StateVar = 18`). */
const TOKEN_STATE_VAR = 18;

export interface ParsedOpenUiStatement {
  readonly id: string;
  readonly isState: boolean;
  readonly expr: ASTNode;
}

export interface ParsedOpenUiProgram {
  readonly statements: ReadonlyMap<string, ParsedOpenUiStatement>;
  readonly stateDeclarations: ReadonlyMap<string, ASTNode>;
  readonly entryId: string | null;
  readonly hasDuplicateStatements: boolean;
  readonly hasSyntaxAmbiguity: boolean;
}

export type StrictOpenUiParseResult =
  | { readonly ok: true; readonly program: ParsedOpenUiProgram }
  | { readonly ok: false; readonly reason: string };

/**
 * Checks in O(N) that quotes and brackets are strictly balanced and closed (no streaming auto-close)
 * while respecting `#` and `//` line comments and string escapes, matching OpenUI Lang's lexer.
 */
export function hasStrictlyBalancedOpenUiDelimiters(source: string): boolean {
  const stack: number[] = [];
  let i = 0;
  const n = source.length;
  while (i < n) {
    const c = source.charCodeAt(i);
    // Line comments: `#` or `//`
    if (c === 0x23 || (c === 0x2f && i + 1 < n && source.charCodeAt(i + 1) === 0x2f)) {
      while (i < n && source.charCodeAt(i) !== 0x0a) i += 1;
      continue;
    }
    // Single or double quoted string
    if (c === 0x22 || c === 0x27) {
      const quote = c;
      i += 1;
      let closed = false;
      while (i < n) {
        const ch = source.charCodeAt(i);
        i += 1;
        if (ch === 0x5c) {
          if (i >= n) return false;
          i += 1;
        } else if (ch === quote) {
          closed = true;
          break;
        }
      }
      if (!closed) return false;
      continue;
    }
    if (c === 0x28 || c === 0x5b || c === 0x7b) {
      if (stack.length >= OPENUI_AST_MAX_DEPTH) return false;
      stack.push(c);
    } else if (c === 0x29 || c === 0x5d || c === 0x7d) {
      const top = stack.pop();
      if ((c === 0x29 && top !== 0x28) || (c === 0x5d && top !== 0x5b) || (c === 0x7d && top !== 0x7b)) {
        return false;
      }
    }
    i += 1;
  }
  return stack.length === 0;
}

/** Strips `#` and `//` line comments outside string literals so strict parsing matches Swift/lang-core preprocess. */
function stripOpenUiComments(source: string): string {
  const out: string[] = [];
  let i = 0;
  const n = source.length;
  let chunkStart = 0;
  while (i < n) {
    const c = source.charCodeAt(i);
    if (c === 0x22 || c === 0x27) {
      const quote = c;
      i += 1;
      while (i < n) {
        const ch = source.charCodeAt(i);
        i += 1;
        if (ch === 0x5c && i < n) {
          i += 1;
        } else if (ch === quote) {
          break;
        }
      }
      continue;
    }
    if (c === 0x23 || (c === 0x2f && i + 1 < n && source.charCodeAt(i + 1) === 0x2f)) {
      if (i > chunkStart) out.push(source.slice(chunkStart, i));
      while (i < n && source.charCodeAt(i) !== 0x0a) i += 1;
      chunkStart = i;
      continue;
    }
    i += 1;
  }
  if (chunkStart === 0) return source;
  if (chunkStart < n) out.push(source.slice(chunkStart));
  return out.join("");
}

function measureAstBudget(node: ASTNode, state: { nodes: number; exceeded: boolean }, depth: number): void {
  if (state.exceeded) return;
  if (depth > OPENUI_AST_MAX_DEPTH || ++state.nodes > OPENUI_AST_MAX_NODES) {
    state.exceeded = true;
    return;
  }
  switch (node.k) {
    case "Comp":
      for (const arg of node.args) measureAstBudget(arg, state, depth + 1);
      return;
    case "Arr":
      for (const el of node.els) measureAstBudget(el, state, depth + 1);
      return;
    case "Obj":
      for (const [, val] of node.entries) measureAstBudget(val, state, depth + 1);
      return;
    case "BinOp":
      measureAstBudget(node.left, state, depth + 1);
      measureAstBudget(node.right, state, depth + 1);
      return;
    case "UnaryOp":
      measureAstBudget(node.operand, state, depth + 1);
      return;
    case "Ternary":
      measureAstBudget(node.cond, state, depth + 1);
      measureAstBudget(node.then, state, depth + 1);
      measureAstBudget(node.else, state, depth + 1);
      return;
    case "Member":
      measureAstBudget(node.obj, state, depth + 1);
      return;
    case "Index":
      measureAstBudget(node.obj, state, depth + 1);
      measureAstBudget(node.index, state, depth + 1);
      return;
    case "Assign":
      measureAstBudget(node.value, state, depth + 1);
      return;
    default:
      return;
  }
}

export interface ParseOpenUiOptions {
  /** When `true` (authorization), rejects unclosed delimiters and duplicate statement IDs. */
  readonly strict?: boolean;
}

/**
 * Parses an OpenUI Lang program under hard pre-parse and AST size/depth budgets using `@openuidev/lang-core`'s
 * official `tokenize`, `split`, and `parseExpression`.
 */
export function parseOpenUiProgram(source: string, options: ParseOpenUiOptions = {}): StrictOpenUiParseResult {
  const strict = options.strict === true;
  if (typeof source !== "string" || source.trim().length === 0) {
    return { ok: false, reason: "empty_source" };
  }
  if (Buffer.byteLength(source, "utf8") > UI_BLOCK_MAX_RAW_BYTES) {
    return { ok: false, reason: "source_too_large" };
  }
  if (strict && !hasStrictlyBalancedOpenUiDelimiters(source)) {
    return { ok: false, reason: "unbalanced_or_unclosed_syntax" };
  }

  const cleaned = stripOpenUiComments(source);
  let tokens;
  try {
    tokens = tokenize(cleaned);
  } catch {
    return { ok: false, reason: "tokenize_failed" };
  }
  if (tokens.length > OPENUI_AST_MAX_TOKENS) {
    return { ok: false, reason: "too_many_tokens" };
  }

  const rawStmts = split(tokens);
  if (rawStmts.length === 0) {
    return { ok: false, reason: "no_statements" };
  }
  if (rawStmts.length > OPENUI_AST_MAX_STATEMENTS) {
    return { ok: false, reason: "too_many_statements" };
  }

  const statements = new Map<string, ParsedOpenUiStatement>();
  const stateDeclarations = new Map<string, ASTNode>();
  const budget = { nodes: 0, exceeded: false };
  let hasDuplicateStatements = false;
  let hasSyntaxAmbiguity = false;
  let fallbackColEntry: string | null = null;

  for (const raw of rawStmts) {
    if (statements.has(raw.id)) {
      hasDuplicateStatements = true;
      if (strict) {
        return { ok: false, reason: `duplicate_statement:${raw.id}` };
      }
    }
    let expr: ASTNode;
    try {
      expr = parseExpression(raw.tokens);
    } catch {
      return { ok: false, reason: `parse_expression_failed:${raw.id}` };
    }
    measureAstBudget(expr, budget, 0);
    if (budget.exceeded) {
      return { ok: false, reason: "ast_budget_exceeded" };
    }
    // Placeholders indicate malformed/incomplete syntax.
    if (expr.k === "Ph") {
      hasSyntaxAmbiguity = true;
      if (strict) return { ok: false, reason: `syntax_placeholder:${raw.id}` };
    }
    const isState = raw.idTokenType === TOKEN_STATE_VAR || raw.id.startsWith("$");
    statements.set(raw.id, { id: raw.id, isState, expr });
    if (isState) {
      stateDeclarations.set(raw.id, expr);
    } else if (fallbackColEntry === null && expr.k === "Comp" && expr.name === "Col" && !expr.fn) {
      fallbackColEntry = raw.id;
    }
  }

  const entryId = statements.has("root") ? "root" : fallbackColEntry;
  return {
    ok: true,
    program: {
      statements,
      stateDeclarations,
      entryId,
      hasDuplicateStatements,
      hasSyntaxAmbiguity,
    },
  };
}

export interface OpenUiSubmitActionAnalysis {
  readonly ok: boolean;
  /** Valid, static, uniquely declared, reachable `SubmitButton` action IDs (never inside `@Each` or duplicated). */
  readonly authorizedActionIds: ReadonlySet<string>;
  /** Action IDs invalidated due to duplication, `@Each` repetition, or multi-reference rendering. */
  readonly rejectedActionIds: ReadonlySet<string>;
  readonly reason?: string;
}

function slotAllowsComponent(constraint: OpenUiSlotConstraint, name: string): boolean {
  return constraint.kind === "anyNode" || constraint.allowed.has(name);
}

/**
 * Strictly analyzes an OpenUI Lang block from its entry root to enumerate all authorized `SubmitButton` action IDs:
 * - Requires strictly balanced/closed syntax and zero duplicate statement IDs (no auto-close/overwrite forgiveness).
 * - Walks ONLY reachable component trees from `root` (excludes comments, strings, orphaned statements, and action args).
 * - Enforces static string-literal `actionId` matching `isSafeUiActionId`.
 * - Rejects `SubmitButton` inside `@Each` (directly or via referenced statement), multi-referenced nodes across
 *   non-branch sibling positions, and duplicate `actionId`s anywhere in the block.
 * - Allows distinct conditional branches (`cond ? SubmitButton(..., "a", ...) : SubmitButton(..., "b", ...)`) with
 *   distinct static IDs.
 */
export function extractAuthorizedOpenUiSubmitActions(source: string): OpenUiSubmitActionAnalysis {
  const parsed = parseOpenUiProgram(source, { strict: true });
  if (!parsed.ok) {
    return {
      ok: false,
      authorizedActionIds: new Set(),
      rejectedActionIds: new Set(),
      reason: parsed.reason,
    };
  }
  const { program } = parsed;
  const rootCheck = classifyOpenUiEntryRoot(program);
  if (!rootCheck.ok || program.entryId === null) {
    return {
      ok: false,
      authorizedActionIds: new Set(),
      rejectedActionIds: new Set(),
      reason: rootCheck.ok ? "missing_root" : rootCheck.reason,
    };
  }

  const seenOnce = new Set<string>();
  const rejected = new Set<string>();
  const activeRefs = new Set<string>();
  // Track how many simultaneous sibling render occurrences reach each statement id; if a statement containing a
  // SubmitButton is referenced in multiple non-mutually-exclusive places, it instantiates duplicate buttons.
  const stmtDirectReachCounts = new Map<string, number>();
  let visits = 0;
  let budgetExceeded = false;
  // M2: if any reachable SubmitButton has a dynamic/non-literal actionId, its runtime ID could collide
  // with any static SubmitButton in the same block — conservatively reject ALL submit authorizations in the block.
  let hasAmbiguousDynamicSubmit = false;

  const ANY_NODE_SLOT: OpenUiSlotConstraint = { kind: "anyNode" };

  // M3 / MF-1: Bounded preprocessing pass collecting all reachable `@Set($state, expr)` and `Assign($state, expr)`
  // write expressions (resolving ordinary `Ref` aliases like `target = $dyn` per `Materialize.swift:315-319`,
  // and tracking unresolved dynamic targets separately) so `StateRef` checks in renderable slots can verify whether
  // any reachable runtime write can inject a `SubmitButton` without false-positiving on ordinary scalar/form writes.
  const stateWriteExprs = new Map<string, ASTNode[]>();
  const unresolvedDynamicStateWrites: ASTNode[] = [];
  const recordStateWrite = (stateName: string, valueExpr: ASTNode): void => {
    const normalized = stateName.startsWith("$") ? stateName : `$${stateName}`;
    let list = stateWriteExprs.get(normalized);
    if (!list) {
      list = [];
      stateWriteExprs.set(normalized, list);
    }
    list.push(valueExpr);
  };
  let collectVisits = 0;
  const visitedCollectNodes = new Set<string>();
  type SetTargetResolution =
    | { readonly kind: "state"; readonly name: string }
    | { readonly kind: "none" }
    | { readonly kind: "unknown" };
  const resolveSetTargetStateName = (target: ASTNode, seen: Set<string>, depth: number): SetTargetResolution => {
    if (budgetExceeded) return { kind: "unknown" };
    if (depth > OPENUI_AST_MAX_DEPTH || ++collectVisits > OPENUI_AST_MAX_WALK_VISITS) {
      budgetExceeded = true;
      return { kind: "unknown" };
    }
    if (target.k === "StateRef") {
      return { kind: "state", name: target.n };
    }
    if (target.k === "Str") {
      // Upstream `Evaluator.swift:567-569` only accepts `.stateRef` for `@Set` targets; string literals are no-ops.
      return { kind: "none" };
    }
    if (target.k === "Ref") {
      if (seen.has(target.n)) return { kind: "none" };
      const stmt = program.statements.get(target.n);
      if (!stmt || stmt.isState) return { kind: "none" };
      seen.add(target.n);
      const resolved = resolveSetTargetStateName(stmt.expr, seen, depth + 1);
      seen.delete(target.n);
      return resolved;
    }
    if (target.k === "Null" || target.k === "Num" || target.k === "Bool" || target.k === "Ph") {
      return { kind: "none" };
    }
    return { kind: "unknown" };
  };
  const collectReachableStateWrites = (node: ASTNode, depth: number): void => {
    if (budgetExceeded) return;
    if (depth > OPENUI_AST_MAX_DEPTH || ++collectVisits > OPENUI_AST_MAX_WALK_VISITS) {
      budgetExceeded = true;
      return;
    }
    switch (node.k) {
      case "Ref": {
        const key = `ref:${node.n}`;
        if (visitedCollectNodes.has(key)) return;
        const stmt = program.statements.get(node.n);
        if (!stmt || stmt.isState) return;
        visitedCollectNodes.add(key);
        collectReachableStateWrites(stmt.expr, 0);
        return;
      }
      case "StateRef": {
        const key = `state:${node.n}`;
        if (visitedCollectNodes.has(key)) return;
        const decl = program.stateDeclarations.get(node.n);
        if (!decl) return;
        visitedCollectNodes.add(key);
        collectReachableStateWrites(decl, 0);
        return;
      }
      case "Assign":
        recordStateWrite(node.target, node.value);
        collectReachableStateWrites(node.value, depth + 1);
        return;
      case "Comp":
        if (OPENUI_BLOCKED_CALLS.has(node.name)) return;
        if (node.name === "Set") {
          const targetArg = node.args[0];
          const valueArg = node.args[1];
          if (targetArg && valueArg) {
            const resolved = resolveSetTargetStateName(targetArg, new Set(), 0);
            if (resolved.kind === "state") {
              recordStateWrite(resolved.name, valueArg);
            } else if (resolved.kind === "unknown") {
              unresolvedDynamicStateWrites.push(valueArg);
            }
          }
        }
        for (const arg of node.args) collectReachableStateWrites(arg, depth + 1);
        return;
      case "Arr":
        for (const el of node.els) collectReachableStateWrites(el, depth + 1);
        return;
      case "Obj":
        for (const [, val] of node.entries) collectReachableStateWrites(val, depth + 1);
        return;
      case "Ternary":
        collectReachableStateWrites(node.cond, depth + 1);
        collectReachableStateWrites(node.then, depth + 1);
        collectReachableStateWrites(node.else, depth + 1);
        return;
      case "BinOp":
        collectReachableStateWrites(node.left, depth + 1);
        collectReachableStateWrites(node.right, depth + 1);
        return;
      case "UnaryOp":
        collectReachableStateWrites(node.operand, depth + 1);
        return;
      case "Member":
        collectReachableStateWrites(node.obj, depth + 1);
        return;
      case "Index":
        collectReachableStateWrites(node.obj, depth + 1);
        collectReachableStateWrites(node.index, depth + 1);
        return;
      default:
        return;
    }
  };

  const entryStmtForCollect = program.statements.get(program.entryId);
  if (entryStmtForCollect) {
    visitedCollectNodes.add(`ref:${entryStmtForCollect.id}`);
    collectReachableStateWrites(entryStmtForCollect.expr, 0);
  }

  /**
   * Checks conservatively whether an indirect runtime expression (e.g. `@First(...)`, `arr[0]`, `obj.btn`,
   * `$state`, `cond && ...`, or `elementOf`-shaped object literals) in a renderable slot can evaluate to or
   * reference any `SubmitButton`. Memoizes acyclic statement/state results to stay O(V + E) on shared DAG
   * expressions, while exceeding depth/visit budgets still returns `true` (fail-closed -> reject ambiguous
   * submit authorizations).
   */
  const stmtMayProduceSubmit = new Map<string, boolean>();
  const subtreeMayProduceSubmitButton = (
    rootNode: ASTNode,
    exprDepth: number,
    seenRefs: Set<string>,
    cycleFlag: { hit: boolean },
  ): boolean => {
    if (
      exprDepth > OPENUI_AST_MAX_DEPTH ||
      seenRefs.size > OPENUI_AST_MAX_DEPTH ||
      ++visits > OPENUI_AST_MAX_WALK_VISITS
    ) {
      budgetExceeded = true;
      return true;
    }
    switch (rootNode.k) {
      case "Ref": {
        const refKey = `ref:${rootNode.n}`;
        const cached = stmtMayProduceSubmit.get(refKey);
        if (cached !== undefined) return cached;
        const stmt = program.statements.get(rootNode.n);
        if (!stmt || stmt.isState) return false;
        if (seenRefs.has(refKey)) {
          cycleFlag.hit = true;
          return false;
        }
        seenRefs.add(refKey);
        const subCycle = { hit: false };
        const hit = subtreeMayProduceSubmitButton(stmt.expr, 0, seenRefs, subCycle);
        seenRefs.delete(refKey);
        if (subCycle.hit) cycleFlag.hit = true;
        if (!budgetExceeded && (hit || !subCycle.hit)) {
          stmtMayProduceSubmit.set(refKey, hit);
        }
        return hit;
      }
      case "StateRef": {
        const stateKey = `state:${rootNode.n}`;
        const cached = stmtMayProduceSubmit.get(stateKey);
        if (cached !== undefined) return cached;
        if (seenRefs.has(stateKey)) {
          cycleFlag.hit = true;
          return false;
        }
        seenRefs.add(stateKey);
        const subCycle = { hit: false };
        let hit = false;
        const decl = program.stateDeclarations.get(rootNode.n);
        if (decl && subtreeMayProduceSubmitButton(decl, 0, seenRefs, subCycle)) {
          hit = true;
        }
        if (!hit) {
          const writes = stateWriteExprs.get(rootNode.n);
          if (writes) {
            for (const writeExpr of writes) {
              if (subtreeMayProduceSubmitButton(writeExpr, 0, seenRefs, subCycle)) {
                hit = true;
                break;
              }
            }
          }
        }
        seenRefs.delete(stateKey);
        if (subCycle.hit) cycleFlag.hit = true;
        if (!budgetExceeded && (hit || !subCycle.hit)) {
          stmtMayProduceSubmit.set(stateKey, hit);
        }
        return hit;
      }
      case "Comp":
        if (rootNode.name === "SubmitButton" && !rootNode.fn) return true;
        for (const arg of rootNode.args) {
          if (subtreeMayProduceSubmitButton(arg, exprDepth + 1, seenRefs, cycleFlag)) return true;
        }
        return false;
      case "Arr":
        return rootNode.els.some((el) => subtreeMayProduceSubmitButton(el, exprDepth + 1, seenRefs, cycleFlag));
      case "Obj": {
        // M3: Guard against spoofed `elementOf`-shaped objects (`{ type: "element", typeName: "SubmitButton", props: ... }`).
        let typeNode: ASTNode | undefined;
        let typeNameNode: ASTNode | undefined;
        let hasElementMarkerProp = false;
        for (const [k, val] of rootNode.entries) {
          if (k === "type") {
            typeNode = val;
          } else if (k === "typeName") {
            typeNameNode = val;
            hasElementMarkerProp = true;
          } else if (k === "props" || k === "partial") {
            hasElementMarkerProp = true;
          }
        }
        if (typeNode !== undefined && hasElementMarkerProp) {
          const typeMayBeElement = typeNode.k !== "Str" || typeNode.v === "element";
          const typeNameMayBeSubmit =
            typeNameNode !== undefined && (typeNameNode.k !== "Str" || typeNameNode.v === "SubmitButton");
          if (typeMayBeElement && typeNameMayBeSubmit) {
            return true;
          }
        }
        return rootNode.entries.some(([, val]) =>
          subtreeMayProduceSubmitButton(val, exprDepth + 1, seenRefs, cycleFlag),
        );
      }
      case "Ternary":
        return (
          subtreeMayProduceSubmitButton(rootNode.cond, exprDepth + 1, seenRefs, cycleFlag) ||
          subtreeMayProduceSubmitButton(rootNode.then, exprDepth + 1, seenRefs, cycleFlag) ||
          subtreeMayProduceSubmitButton(rootNode.else, exprDepth + 1, seenRefs, cycleFlag)
        );
      case "BinOp":
        return (
          subtreeMayProduceSubmitButton(rootNode.left, exprDepth + 1, seenRefs, cycleFlag) ||
          subtreeMayProduceSubmitButton(rootNode.right, exprDepth + 1, seenRefs, cycleFlag)
        );
      case "UnaryOp":
        return subtreeMayProduceSubmitButton(rootNode.operand, exprDepth + 1, seenRefs, cycleFlag);
      case "Member":
        return subtreeMayProduceSubmitButton(rootNode.obj, exprDepth + 1, seenRefs, cycleFlag);
      case "Index":
        return (
          subtreeMayProduceSubmitButton(rootNode.obj, exprDepth + 1, seenRefs, cycleFlag) ||
          subtreeMayProduceSubmitButton(rootNode.index, exprDepth + 1, seenRefs, cycleFlag)
        );
      default:
        return false;
    }
  };

  const walk = (node: ASTNode, inRepeated: boolean, depth: number, slotConstraint: OpenUiSlotConstraint): void => {
    if (budgetExceeded || hasAmbiguousDynamicSubmit) return;
    if (depth > OPENUI_AST_MAX_DEPTH || ++visits > OPENUI_AST_MAX_WALK_VISITS) {
      budgetExceeded = true;
      return;
    }

    switch (node.k) {
      case "Ref": {
        const stmt = program.statements.get(node.n);
        if (!stmt || stmt.isState || activeRefs.has(node.n)) return;
        const prevCount = stmtDirectReachCounts.get(node.n) ?? 0;
        stmtDirectReachCounts.set(node.n, prevCount + 1);
        activeRefs.add(node.n);
        // Reaching the same statement through another reference means any SubmitButton inside it is duplicated.
        walk(stmt.expr, inRepeated || prevCount >= 1, depth + 1, slotConstraint);
        activeRefs.delete(node.n);
        return;
      }
      case "Comp": {
        if (OPENUI_BLOCKED_CALLS.has(node.name) || OPENUI_ACTION_CALLS.has(node.name)) return;
        if (node.name === "Each") {
          // MF-3: `@Each` passes input list elements into the rendered output (`Evaluator.swift:446-463`).
          // Reject ambiguously if the input list itself can produce a SubmitButton, and forbid SubmitButton
          // inside `@Each`'s repeatedly instantiated body (3rd arg).
          const listArg = node.args[0];
          if (
            listArg &&
            subtreeMayProduceSubmitButton(listArg, 0, new Set([...activeRefs].map((r) => `ref:${r}`)), { hit: false })
          ) {
            hasAmbiguousDynamicSubmit = true;
            return;
          }
          const bodyArg = node.args[2];
          if (bodyArg) walk(bodyArg, true, depth + 1, slotConstraint);
          return;
        }
        if (node.name === "SubmitButton" && !node.fn) {
          // MF-2: Only authorize SubmitButton inside slots where Swift actually renders it (reject Svg.children, List.items, etc.).
          if (!slotAllowsComponent(slotConstraint, "SubmitButton")) {
            return;
          }
          const idArg = node.args[1];
          const msgArg = node.args[2];
          if (!idArg || idArg.k !== "Str") {
            // Dynamic or missing actionId: runtime identity is ambiguous and could collide with another button.
            hasAmbiguousDynamicSubmit = true;
            return;
          }
          if (!isSafeUiActionId(idArg.v) || msgArg === undefined) {
            rejected.add(idArg.v);
            return;
          }
          const actionId = idArg.v;
          if (inRepeated || seenOnce.has(actionId)) {
            rejected.add(actionId);
          } else {
            seenOnce.add(actionId);
          }
          return;
        }
        // Traverse ONLY schema-declared renderable child slots for known components that are valid in `slotConstraint`.
        if (!node.fn && SUCO_OPENUI_COMPONENT_NAMES.has(node.name)) {
          if (!slotAllowsComponent(slotConstraint, node.name)) {
            return;
          }
          // MF-3: `Table.rows` cells render arbitrary elements via `OpenUIRender` (`TableRowView.swift:66`).
          // Do not treat raw data cells as authorized submit slots, and fail-closed on ambiguity if any cell
          // expression can produce a SubmitButton (prevents colliding with a static SubmitButton in the block).
          if (node.name === "Table") {
            const rowsArg = node.args[1];
            if (
              rowsArg &&
              subtreeMayProduceSubmitButton(rowsArg, 0, new Set([...activeRefs].map((r) => `ref:${r}`)), { hit: false })
            ) {
              hasAmbiguousDynamicSubmit = true;
            }
            return;
          }
          const slotConstraints = SUCO_OPENUI_COMPONENT_SLOT_CONSTRAINTS.get(node.name);
          if (!slotConstraints || slotConstraints.size === 0) return;
          for (let i = 0; i < node.args.length; i++) {
            const childConstraint = slotConstraints.get(i);
            if (childConstraint) {
              walk(node.args[i]!, inRepeated, depth + 1, childConstraint);
            }
          }
          return;
        }
        // MF-2: Indirect function/builtin call in a renderable slot (e.g. `@First([SubmitButton(...)])`, `@Filter(...)`):
        // if its arguments reference any SubmitButton, conservatively reject all submit authorizations in this block.
        if (
          subtreeMayProduceSubmitButton(node, depth + 1, new Set([...activeRefs].map((r) => `ref:${r}`)), {
            hit: false,
          })
        ) {
          hasAmbiguousDynamicSubmit = true;
        }
        return;
      }
      case "Arr":
        for (const el of node.els) walk(el, inRepeated, depth + 1, slotConstraint);
        return;
      case "Ternary": {
        // Distinct mutually exclusive conditional branches share the same pre-branch statement reach counts,
        // so referencing the same helper container inside both branches is handled cleanly, while any
        // SubmitButton inside BOTH branches still hits `seenOnce` and gets rejected as duplicate ID!
        const beforeThen = new Map(stmtDirectReachCounts);
        walk(node.then, inRepeated, depth + 1, slotConstraint);
        const afterThen = new Map(stmtDirectReachCounts);
        stmtDirectReachCounts.clear();
        for (const [k, v] of beforeThen) stmtDirectReachCounts.set(k, v);
        walk(node.else, inRepeated, depth + 1, slotConstraint);
        for (const [k, v] of afterThen) {
          stmtDirectReachCounts.set(k, Math.max(v, stmtDirectReachCounts.get(k) ?? 0));
        }
        return;
      }
      case "StateRef":
      case "Index":
      case "Member":
      case "BinOp":
      case "UnaryOp":
      case "Obj": {
        // MF-2 / M3: Indirect expression or `$state` variable in a renderable slot (e.g. `arr[0]`, `obj.btn`,
        // `$rows`, `$dyn`, `$ok && SubmitButton(...)`): if its default or reachable writes can produce a
        // SubmitButton, conservatively reject the block's submit authorizations.
        if (
          subtreeMayProduceSubmitButton(node, depth + 1, new Set([...activeRefs].map((r) => `ref:${r}`)), {
            hit: false,
          })
        ) {
          hasAmbiguousDynamicSubmit = true;
        }
        return;
      }
      default:
        return;
    }
  };

  const entryStmt = program.statements.get(program.entryId);
  if (entryStmt) {
    activeRefs.add(entryStmt.id);
    walk(entryStmt.expr, false, 0, ANY_NODE_SLOT);
    activeRefs.delete(entryStmt.id);
  }

  // MF-1: If any reachable `@Set` had a non-statically-resolvable target (e.g. `@Set($flag ? $a : $b, expr)`)
  // whose written value may produce a SubmitButton, conservatively reject all submit authorizations in the block.
  if (!budgetExceeded && !hasAmbiguousDynamicSubmit && unresolvedDynamicStateWrites.length > 0) {
    for (const writeExpr of unresolvedDynamicStateWrites) {
      if (subtreeMayProduceSubmitButton(writeExpr, 0, new Set(), { hit: false })) {
        hasAmbiguousDynamicSubmit = true;
        break;
      }
    }
  }

  if (budgetExceeded) {
    return {
      ok: false,
      authorizedActionIds: new Set(),
      rejectedActionIds: rejected,
      reason: "ast_walk_budget_exceeded",
    };
  }

  if (hasAmbiguousDynamicSubmit) {
    return {
      ok: true,
      authorizedActionIds: new Set(),
      rejectedActionIds: new Set([...seenOnce, ...rejected]),
      reason: "ambiguous_dynamic_submit",
    };
  }

  const authorized = new Set<string>();
  for (const id of seenOnce) {
    if (!rejected.has(id)) authorized.add(id);
  }
  return {
    ok: true,
    authorizedActionIds: authorized,
    rejectedActionIds: rejected,
  };
}
