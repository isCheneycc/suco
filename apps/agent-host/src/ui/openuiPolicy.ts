// Shared Suco OpenUI policy & support-boundary rules consumed by both strict AST submit authorization
// (`openuiAst.ts`) and bounded deterministic search projection (`openuiProjector.ts` / `openuiEvaluation.ts`).
// Keeps rendering, search indexing, and submit authorization aligned on disallowed calls, volatile functions,
// and dynamic-root rejection.
import type { ASTNode } from "@openuidev/lang-core";
import type { ParsedOpenUiProgram } from "./openuiAst.ts";
import { SUCO_OPENUI_COMPONENT_NAMES } from "./openuiSpec.ts";

/** Maximum statement-reference hops when resolving the entry root expression (matches `OPENUI_AST_MAX_DEPTH`). */
const MAX_ROOT_REF_DEPTH = 32;

/** Disallowed side-effect calls that never execute or render in Suco. */
export const OPENUI_BLOCKED_CALLS: ReadonlySet<string> = new Set(["Image", "Query", "Mutation", "Run"]);

/** Action-only step calls that produce no initial visible text and never authorize `SubmitButton`. */
export const OPENUI_ACTION_CALLS: ReadonlySet<string> = new Set(["Action", "Set", "Reset", "OpenUrl", "ToAssistant"]);

/** Volatile functions depending on wall clock, timezone, or RNG; tainted as INDETERMINATE in search projection. */
export const OPENUI_VOLATILE_FUNCTIONS: ReadonlySet<string> = new Set(["Today", "Now", "Random", "Pick", "Shuffle"]);

/**
 * Single authoritative arity table for language-level built-in functions permitted inside `$state`
 * default expressions (mirrors upstream `OpenUILang/Builtins.swift:35-48` `kind == .function`).
 * Library functions (e.g. `@Range`, `@Format`, `@Split`) and component/action calls are excluded.
 */
export const OPENUI_LANGUAGE_BUILTIN_ARITY: ReadonlyMap<string, number> = new Map([
  ["Count", 1],
  ["First", 1],
  ["Last", 1],
  ["Sum", 1],
  ["Avg", 1],
  ["Min", 1],
  ["Max", 1],
  ["Abs", 1],
  ["Floor", 1],
  ["Ceil", 1],
  ["Round", 2],
  ["Sort", 3],
  ["Each", 3],
  ["Filter", 4],
]);

/** Language-level built-in function names derived directly from `OPENUI_LANGUAGE_BUILTIN_ARITY`. */
export const OPENUI_LANGUAGE_BUILTIN_FUNCTIONS: ReadonlySet<string> = new Set(OPENUI_LANGUAGE_BUILTIN_ARITY.keys());

export type OpenUiEntryRootCheck =
  | { readonly ok: true; readonly rootNode: ASTNode; readonly resolvedId: string }
  | { readonly ok: false; readonly reason: "missing_root" | "blocked_root" | "unsupported_dynamic_root" };

/**
 * Classifies whether a parsed OpenUI program's top-level entry (`root` or fallback `Col`) resolves statically
 * to an allowed direct component call, matching Swift `OpenUISourceSanitizer` (`ParseResult.rootExpression == nil`).
 *
 * - Direct component roots (e.g. `root = Col([...])`, or `root = main` where `main = Col([...])`) are supported;
 *   conditional expressions *inside* component children (e.g. `Col([$flag ? Text("A") : Text("B")])`) remain valid.
 * - Dynamic top-level root expressions (e.g. `root = $flag ? Col(...) : Col(...)`, `root = @First([...])`,
 *   `root = arr[0]`, cyclic aliases) are rejected as `unsupported_dynamic_root`.
 * - Disallowed root calls (`Image(...)`, `Query(...)`, `Mutation(...)`, `@Run(...)`, `@ToAssistant(...)`) are rejected
 *   as `blocked_root`.
 */
export function classifyOpenUiEntryRoot(program: ParsedOpenUiProgram): OpenUiEntryRootCheck {
  if (program.entryId === null) {
    return { ok: false, reason: "missing_root" };
  }
  const entryStmt = program.statements.get(program.entryId);
  if (!entryStmt || entryStmt.isState) {
    return { ok: false, reason: "missing_root" };
  }

  let resolvedId = program.entryId;
  let node: ASTNode = entryStmt.expr;
  const seen = new Set<string>([program.entryId]);
  let hops = 0;

  while (node.k === "Ref") {
    if (seen.has(node.n) || ++hops > MAX_ROOT_REF_DEPTH) {
      return { ok: false, reason: "unsupported_dynamic_root" };
    }
    seen.add(node.n);
    const target = program.statements.get(node.n);
    if (!target || target.isState) {
      return { ok: false, reason: "missing_root" };
    }
    resolvedId = target.id;
    node = target.expr;
  }

  if (node.k === "Comp") {
    if (OPENUI_BLOCKED_CALLS.has(node.name) || OPENUI_ACTION_CALLS.has(node.name)) {
      return { ok: false, reason: "blocked_root" };
    }
    if (!node.fn && SUCO_OPENUI_COMPONENT_NAMES.has(node.name)) {
      return { ok: true, rootNode: node, resolvedId };
    }
    return { ok: false, reason: "unsupported_dynamic_root" };
  }

  return { ok: false, reason: "unsupported_dynamic_root" };
}

/** Whether `program`'s entry root is within Suco's statically verifiable component-root support boundary. */
export function isSupportedOpenUiEntryRoot(program: ParsedOpenUiProgram): boolean {
  return classifyOpenUiEntryRoot(program).ok;
}
