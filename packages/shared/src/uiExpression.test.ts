import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  collectUiExpressionComputedDeps,
  collectUiExpressionDeps,
  collectUiExpressionDepSets,
  compileUiExpression,
  createUiEvalBudget,
  evaluateUiExpression,
  isValidUiExpressionAst,
  UI_EXPR_MAX_ARRAY_LENGTH,
  UI_EXPR_MAX_AST_NODES,
  UI_EXPR_MAX_DEPTH,
  UI_EXPR_MAX_DEPTH_CHECK_VISITS,
  UI_EXPR_MAX_SOURCE_LENGTH,
  UI_EXPR_MAX_STEPS,
  UI_EXPR_MAX_STRING_LENGTH,
  UI_EXPR_MAX_VALUE_DEPTH,
  type UiExprNode,
} from "./uiExpression.ts";

function mustCompileExpr(source: string): UiExprNode {
  const compiled = compileUiExpression(source);
  assert.equal(
    compiled.ok,
    true,
    `expected compile success for ${JSON.stringify(source)}, got: ${compiled.ok ? "" : compiled.reason}`,
  );
  if (!compiled.ok) throw new Error("unreachable");
  return compiled.ast;
}

function evalExpr(
  source: string,
  scope: Readonly<Record<string, unknown>> = {},
  options?: { maxSteps?: number; state?: Readonly<Record<string, unknown>> },
) {
  const compiled = compileUiExpression(source);
  assert.equal(
    compiled.ok,
    true,
    `expected compile success for ${JSON.stringify(source)}, got: ${compiled.ok ? "" : compiled.reason}`,
  );
  if (!compiled.ok) throw new Error("unreachable");
  assert.equal(isValidUiExpressionAst(compiled.ast), true, `compiled AST should pass guard: ${source}`);
  const evaluated = evaluateUiExpression(compiled.ast, scope, options);
  assert.equal(
    evaluated.ok,
    true,
    `expected eval success for ${JSON.stringify(source)}, got: ${evaluated.ok ? "" : evaluated.reason}`,
  );
  if (!evaluated.ok) throw new Error("unreachable");
  return evaluated.value;
}

describe("uiExpression zero-eval safe AST engine", () => {
  test("evaluates literals, escapes, arrays, plain objects, arithmetic, comparisons, short-circuit logic, and ternary", () => {
    assert.equal(evalExpr("42"), 42);
    assert.equal(evalExpr("3.14"), 3.14);
    assert.equal(evalExpr(".5 + 1.5e2"), 150.5);
    assert.equal(evalExpr("-0"), 0);
    assert.equal(evalExpr("'hello\\nworld\\t\\u0041\\u{1F600}'"), "hello\nworld\tA😀");
    assert.equal(evalExpr('"quote: \\"ok\\""'), 'quote: "ok"');
    assert.equal(evalExpr("true"), true);
    assert.equal(evalExpr("false"), false);
    assert.equal(evalExpr("null"), null);
    assert.deepEqual(evalExpr("[1, 'a', true, null,]"), [1, "a", true, null]);
    assert.deepEqual(evalExpr("{ a: 1, 'b-c': 2, x }", { x: 9 }), { a: 1, "b-c": 2, x: 9 });

    // Precedence & operators
    assert.equal(evalExpr("2 + 3 * 4"), 14);
    assert.equal(evalExpr("(2 + 3) * 4"), 20);
    assert.equal(evalExpr("10 - 3 - 2"), 5);
    assert.equal(evalExpr("10 / 4"), 2.5);
    assert.equal(evalExpr("10 % 3"), 1);
    assert.equal(evalExpr("-5 + +'+12'"), 7);
    assert.equal(evalExpr("!false && !0 && !'' && !null"), true);
    assert.equal(evalExpr("3 === 3 && 3 !== '3'"), true);
    assert.equal(evalExpr("2 < 3 && 3 <= 3 && 4 > 3 && 4 >= 4"), true);
    assert.equal(evalExpr("'apple' < 'banana'"), true);
    assert.equal(evalExpr("0 || 'fallback'"), "fallback");
    assert.equal(evalExpr("0 ?? 'fallback'"), 0);
    assert.equal(evalExpr("null ?? 'fallback'"), "fallback");
    assert.equal(evalExpr("missing ?? 'fallback'"), "fallback");
    assert.equal(evalExpr("(true && null) ?? 'fallback'"), "fallback");
    assert.equal(evalExpr("score >= 90 ? 'A' : score >= 80 ? 'B' : 'C'", { score: 85 }), "B");
    assert.equal(evalExpr("'Speed: ' + 42 + ' ms'"), "Speed: 42 ms");

    // Division/modulo by zero and overflow return null safely without throwing.
    assert.equal(evalExpr("10 / 0"), null);
    assert.equal(evalExpr("10 % 0"), null);
    assert.equal(evalExpr("1e308 * 10"), null);

    // Short-circuiting skips evaluating the untaken branch (verified by step budget).
    const compiled = compileUiExpression("false && map(big, x => x + 1)");
    assert.equal(compiled.ok, true);
    if (compiled.ok) {
      const res = evaluateUiExpression(
        compiled.ast,
        { big: Array.from({ length: 200 }, (_, i) => i) },
        { maxSteps: 10 },
      );
      assert.equal(res.ok, true);
      if (res.ok) assert.equal(res.value, false);
    }
  });

  test("resolves merged scope, raw state.foo compatibility, own-property access, and dependency collection", () => {
    const rawState = { duration: 1200, parallel: 0.6, cores: 4 };
    const mergedScope = { ...rawState, optimized: 660 };

    assert.equal(evalExpr("duration - optimized", mergedScope, { state: rawState }), 540);
    assert.equal(evalExpr("state.duration - optimized", mergedScope, { state: rawState }), 540);
    // Without explicit options.state, `state.<key>` still reads from scope cleanly.
    assert.equal(evalExpr("state.duration + 100", { duration: 200 }), 300);

    // Nested member and bracket indexing on arrays/strings/plain objects.
    const dataScope = {
      items: [
        { name: "alpha", score: 10 },
        { name: "beta", score: 25 },
      ],
      idx: 1,
      word: "Suco",
    };
    assert.equal(evalExpr("items[idx].name", dataScope), "beta");
    assert.equal(evalExpr("items.length", dataScope), 2);
    assert.equal(evalExpr("word.length", dataScope), 4);
    assert.equal(evalExpr("word[0]", dataScope), "S");
    assert.equal(evalExpr("items[99]", dataScope), null);
    assert.equal(evalExpr("items[-1]", dataScope), null);

    // Dependency collection tracks external identifiers & `state.<key>`, excluding arrow parameters.
    const c1 = compileUiExpression("percent((state.duration - optimized) / duration, 1)");
    assert.equal(c1.ok, true);
    if (c1.ok) assert.deepEqual(c1.deps, ["duration", "optimized"]);

    const c2 = compileUiExpression("sum(filter(rows, x => x.group === selected), (x, i) => x.cost * factor + i)");
    assert.equal(c2.ok, true);
    if (c2.ok) {
      assert.deepEqual(c2.deps, ["rows", "selected", "factor"]);
      assert.deepEqual(collectUiExpressionDeps(c2.ast), ["rows", "selected", "factor"]);
    }
  });

  test("supports math, zero-Intl formatting, color clamping/mixing, and GenUI scenarios (Amdahl & HSL)", () => {
    // Amdahl's law simulator calculation
    const amdahlScope = { duration: 1200, p: 0.6, cores: 4 };
    const speedup = evalExpr("1 / ((1 - p) + p / cores)", amdahlScope) as number;
    assert.ok(Math.abs(speedup - 1 / 0.55) < 1e-12);
    const optimized = evalExpr("duration / speedup", { ...amdahlScope, speedup }) as number;
    assert.equal(evalExpr("fixed(optimized, 0) + ' ms'", { optimized }), "660 ms");
    assert.equal(evalExpr("percent((duration - optimized) / duration, 1)", { ...amdahlScope, optimized }), "45.0%");

    // Math functions
    assert.equal(evalExpr("abs(-7.5)"), 7.5);
    assert.equal(evalExpr("min(5, 2, 9)"), 2);
    assert.equal(evalExpr("max(5, 2, 9)"), 9);
    assert.equal(evalExpr("min([5, 2, 9])"), 2);
    assert.equal(evalExpr("max([5, 2, 9])"), 9);
    assert.equal(evalExpr("round(3.14159, 2)"), 3.14);
    assert.equal(evalExpr("round(3.6)"), 4);
    assert.equal(evalExpr("floor(3.9)"), 3);
    assert.equal(evalExpr("ceil(3.1)"), 4);
    assert.equal(evalExpr("sqrt(9)"), 3);
    assert.equal(evalExpr("sqrt(-1)"), null);
    assert.equal(evalExpr("pow(2, 10)"), 1024);
    assert.equal(evalExpr("clamp(150, 0, 100)"), 100);
    assert.equal(evalExpr("clamp(-5, 0, 100)"), 0);
    assert.equal(evalExpr("lerp(10, 20, 0.25)"), 12.5);

    // Formatting & conversion (zero Intl)
    assert.equal(evalExpr("fixed(-0.0001, 1)"), "0.0");
    assert.equal(evalExpr("percent(0.2666, 1)"), "26.7%");
    assert.equal(evalExpr("formatNumber(1234567.89, 1)"), "1,234,567.9");
    assert.equal(evalExpr("formatNumber(-1000000)"), "-1,000,000");
    assert.equal(evalExpr("str(42)"), "42");
    assert.equal(evalExpr("str(null)"), "");
    assert.equal(evalExpr("num(' 42.5 ', 0)"), 42.5);
    assert.equal(evalExpr("num('not-a-num', 7)"), 7);
    assert.equal(evalExpr("lower('SuCo')"), "suco");
    assert.equal(evalExpr("upper('SuCo')"), "SUCO");
    assert.equal(evalExpr("trim('  hello  ')"), "hello");

    // Color functions with parameter clamping and canonical CSS outputs
    assert.equal(evalExpr("hsl(-30, 150, -10)"), "hsl(330, 100%, 0%)");
    assert.equal(evalExpr("hsl(390, 60, 50, 0.5)"), "hsla(30, 60%, 50%, 0.5)");
    assert.equal(evalExpr("rgb(300, -5, 128)"), "#ff0080");
    assert.equal(evalExpr("rgb(255, 0, 128, 1.5)"), "rgba(255, 0, 128, 1)");
    assert.equal(evalExpr("mixColor('#000000', '#ffffff', 0.5)"), "#808080");
    assert.equal(evalExpr("mixColor(hsl(0, 100, 50), 'rgb(0, 0, 255)', 0.5)"), "#800080");
    assert.equal(evalExpr("mixColor('#ff0000', 'rgba(0, 0, 255, 0)', 0.5)"), "rgba(128, 0, 128, 0.5)");
    assert.equal(evalExpr("mixColor('javascript:alert(1)', '#fff', 0.5)"), null);
  });

  test("supports collection functions and safe array method syntax without touching host prototypes", () => {
    const scope = {
      items: [
        { name: "Redis", latency: 12, region: "us" },
        { name: "Postgres", latency: 48, region: "eu" },
        { name: "CDN", latency: 6, region: "us" },
        { name: "Search", latency: 30, region: "us" },
      ],
      nums: [10, 20, 30, 40],
    };

    assert.equal(evalExpr("len(items)", scope), 4);
    assert.equal(evalExpr("len('hello')"), 5);
    assert.equal(evalExpr("sum(nums)", scope), 100);
    assert.equal(evalExpr("avg(nums)", scope), 25);
    assert.equal(evalExpr("sum(items, x => x.latency)", scope), 96);
    assert.equal(evalExpr("avg(items, x => x.latency)", scope), 24);
    assert.equal(evalExpr("count(items, x => x.region === 'us')", scope), 3);
    assert.deepEqual(
      evalExpr("map(sortBy(filter(items, x => x.region === 'us'), x => x.latency, 'desc'), x => x.name)", scope),
      ["Search", "Redis", "CDN"],
    );
    assert.equal(evalExpr("reduce(items, (acc, x) => acc + x.latency, 0)", scope), 96);
    assert.deepEqual(evalExpr("slice(nums, 1, 3)", scope), [20, 30]);
    assert.equal(evalExpr("slice('abcdef', 1, 4)"), "bcd");
    assert.equal(evalExpr("includes(nums, 20)", scope), true);
    assert.equal(evalExpr("includes(nums, 99)", scope), false);
    assert.equal(evalExpr("includes('Suco Runtime', 'Runtime')"), true);
    assert.equal(evalExpr("join(['a', 'b', 'c'], ' / ')"), "a / b / c");

    // Array method syntax forwards to the exact same whitelisted pure implementations.
    assert.equal(
      evalExpr("items.filter(x => x.region === 'us').sortBy(x => x.latency).map(x => x.name).join(', ')", scope),
      "CDN, Redis, Search",
    );
    assert.equal(evalExpr("items.filter(x => x.latency >= 10).reduce((acc, x) => acc + x.latency, 0)", scope), 90);
    assert.equal(evalExpr("items.filter(x => x.region === 'us').length", scope), 3);
    assert.equal(evalExpr("items.sum(x => x.latency)", scope), 96);
    assert.equal(evalExpr("items.avg(x => x.latency)", scope), 24);
    assert.equal(evalExpr("items.count(x => x.latency > 20)", scope), 2);
  });

  test("blocks prototype pollution, arbitrary method/function calls, arrow misuse, and malicious inputs", () => {
    const rejectedExpressions = [
      // Prototype & global escapes
      "__proto__",
      "constructor",
      "prototype",
      "toString",
      "a.__proto__",
      "a.constructor",
      "a.prototype",
      "a.toString()",
      "eval('1+1')",
      "Function('return 1')",
      "globalThis",
      "window",
      "process",
      "require('fs')",
      "{ __proto__: 1 }",
      "{ 'constructor': 1 }",
      // Disallowed mutating / host methods & arbitrary call targets
      "items.push(1)",
      "items.splice(0, 1)",
      "items.forEach(x => x)",
      "(a.b)(1)",
      "items[0]()",
      "(x => x)(1)",
      // Disallowed operators & syntax
      "a = 1",
      "a == b",
      "a != b",
      "a || b ?? c",
      "a && b ?? c",
      "NaN",
      "Infinity",
      "1e309",
      "0x10",
      "123abc",
      // Arrow misuse
      "x => x + 1",
      "abs(x => x)",
      "items.map(x => { return x; })",
      "items.map((a, b, c) => a)",
      "items.map((a, a) => a)",
      "items.map(__proto__ => 1)",
      "items.filter(123)",
      // Lone surrogate & invalid escape
      "'\\uD800'",
      "'\\u{110000}'",
      "'' + '\uD800'",
    ];

    for (const bad of rejectedExpressions) {
      const res = compileUiExpression(bad);
      assert.equal(res.ok, false, `expected compile rejection for: ${bad}`);
    }

    // Dynamic bracket access with prototype keys at runtime must return null, never leak prototype methods.
    const crafted = JSON.parse('{"__proto__":"pwn","constructor":"pwn","ok":1}') as Record<string, unknown>;
    assert.equal(evalExpr("obj[k]", { obj: crafted, k: "__proto__" }), null);
    assert.equal(evalExpr("obj[k]", { obj: crafted, k: "constructor" }), null);
    assert.equal(evalExpr("obj[k]", { obj: crafted, k: "toString" }), null);
    assert.equal(evalExpr("obj[k]", { obj: crafted, k: "hasOwnProperty" }), null);
    assert.equal(evalExpr("obj[k]", { obj: crafted, k: "ok" }), 1);
  });

  test("enforces source length, AST node count, depth, step budget, array length, and string length guardrails", () => {
    // Source length > 1024
    const longSource = `'${"a".repeat(UI_EXPR_MAX_SOURCE_LENGTH)}'`;
    const overLen = compileUiExpression(longSource);
    assert.equal(overLen.ok, false);
    if (!overLen.ok) assert.equal(overLen.reason, "source_too_long");

    // AST node count > 128
    const manyItems = `[${Array.from({ length: UI_EXPR_MAX_AST_NODES }, () => "1").join(",")}]`;
    const overNodes = compileUiExpression(manyItems);
    assert.equal(overNodes.ok, false);
    if (!overNodes.ok) assert.equal(overNodes.reason, "max_ast_nodes_exceeded");

    // Nesting depth > 16 (both parenthesized and left-associative chained ops)
    const deepParens = `${"(".repeat(UI_EXPR_MAX_DEPTH + 1)}1${")".repeat(UI_EXPR_MAX_DEPTH + 1)}`;
    const overDepth = compileUiExpression(deepParens);
    assert.equal(overDepth.ok, false);
    if (!overDepth.ok) assert.equal(overDepth.reason, "max_depth_exceeded");

    const deepChain = Array.from({ length: UI_EXPR_MAX_DEPTH + 1 }, () => "1").join(" + ");
    const overChain = compileUiExpression(deepChain);
    assert.equal(overChain.ok, false);
    if (!overChain.ok) assert.equal(overChain.reason, "max_depth_exceeded");

    // Step limit > 2,000 (shared across nested arrow callbacks!)
    const nestedLoop = compileUiExpression("a.map(x => b.reduce((acc, y) => acc + x + y, 0))");
    assert.equal(nestedLoop.ok, true);
    if (nestedLoop.ok) {
      const arr = Array.from({ length: 60 }, (_, i) => i);
      const stepRes = evaluateUiExpression(nestedLoop.ast, { a: arr, b: arr });
      assert.equal(stepRes.ok, false);
      if (!stepRes.ok) assert.equal(stepRes.reason, "max_steps_exceeded");
      assert.equal(UI_EXPR_MAX_STEPS, 2_000);
    }

    // Output array length > 200
    const mapExpr = compileUiExpression("arr.map(x => x)");
    assert.equal(mapExpr.ok, true);
    if (mapExpr.ok) {
      const tooBigArr = Array.from({ length: UI_EXPR_MAX_ARRAY_LENGTH + 1 }, (_, i) => i);
      const res = evaluateUiExpression(mapExpr.ast, { arr: tooBigArr });
      assert.equal(res.ok, false);
      if (!res.ok) assert.equal(res.reason, "max_array_length_exceeded");
    }

    // Output string length > 4,096
    const concatExpr = compileUiExpression("s + s + s");
    assert.equal(concatExpr.ok, true);
    if (concatExpr.ok) {
      const chunk = "x".repeat(Math.floor(UI_EXPR_MAX_STRING_LENGTH / 2) + 1);
      const res = evaluateUiExpression(concatExpr.ast, { s: chunk });
      assert.equal(res.ok, false);
      if (!res.ok) assert.equal(res.reason, "max_string_length_exceeded");
    }
  });

  test("isValidUiExpressionAst rejects tampered, cyclic, oversized, or unauthorized wire ASTs", () => {
    const valid = compileUiExpression("items.filter(x => x.v > 0).sum(x => x.v)");
    assert.equal(valid.ok, true);
    if (valid.ok) assert.equal(isValidUiExpressionAst(valid.ast), true);

    const cyclic: Record<string, unknown> = { type: "unary", op: "!" };
    cyclic.arg = cyclic;

    const badAsts: unknown[] = [
      null,
      123,
      {},
      { type: "unknown" },
      { type: "lit", value: Number.NaN },
      { type: "lit", value: "\uD800" },
      { type: "id", name: "__proto__" },
      { type: "id", name: "eval" },
      { type: "member", object: { type: "id", name: "a" }, property: "constructor" },
      { type: "call", callee: "eval", args: [{ type: "lit", value: "1" }] },
      {
        type: "call",
        callee: "abs",
        args: [
          { type: "lit", value: 1 },
          { type: "lit", value: 2 },
        ],
      },
      {
        type: "call",
        callee: "filter",
        args: [
          { type: "id", name: "a" },
          { type: "lit", value: 1 },
        ],
      },
      { type: "method", target: { type: "id", name: "a" }, method: "push", args: [{ type: "lit", value: 1 }] },
      { type: "arrow", params: ["x"], body: { type: "id", name: "x" } }, // Standalone arrow not allowed!
      {
        type: "object",
        entries: [{ key: "__proto__", value: { type: "lit", value: 1 } }],
      },
      cyclic,
    ];
    for (const bad of badAsts) {
      assert.equal(
        isValidUiExpressionAst(bad),
        false,
        `guard must reject ${bad === cyclic ? "cyclic" : JSON.stringify(bad)}`,
      );
    }

    // Over-node-budget crafted AST (> 128 nodes)
    const bigArrayAst: UiExprNode = {
      type: "array",
      items: Array.from({ length: UI_EXPR_MAX_AST_NODES }, () => ({ type: "lit", value: 1 })),
    };
    assert.equal(isValidUiExpressionAst(bigArrayAst), false);
  });

  test("Stage 1.1b (M1 + M2 + S4 + S5): enforces value nesting depth, sparse array isolation, shared UiEvalBudget, code-point safe indexing/slicing, and state vs scope dep separation", () => {
    // M1: Value nesting depth cap (depth 4 allowed, depth 5 rejected).
    assert.equal(UI_EXPR_MAX_VALUE_DEPTH, 4);
    assert.deepEqual(evalExpr("[[[[1]]]]"), [[[[1]]]]);
    const depth5Arr = compileUiExpression("[[[[[1]]]]]");
    assert.equal(depth5Arr.ok, true);
    if (depth5Arr.ok) {
      const res = evaluateUiExpression(depth5Arr.ast, {});
      assert.equal(res.ok, false);
      if (!res.ok) assert.equal(res.reason, "max_value_depth_exceeded");
    }
    const depth5Obj = compileUiExpression("{ a: { b: { c: { d: { e: 1 } } } } }");
    assert.equal(depth5Obj.ok, true);
    if (depth5Obj.ok) {
      const res = evaluateUiExpression(depth5Obj.ast, {});
      assert.equal(res.ok, false);
      if (!res.ok) assert.equal(res.reason, "max_value_depth_exceeded");
    }

    // M1: Sparse array holes must never read inherited numeric properties from prototype chains.
    const sparse: unknown[] = [];
    sparse[1] = "real";
    sparse.length = 3;
    const inheritedProto = Object.assign(Object.create(Array.prototype) as Record<number, unknown>, { 0: "polluted" });
    Object.setPrototypeOf(sparse, inheritedProto);
    assert.equal(Array.isArray(sparse), true);
    assert.equal(sparse[0], "polluted");
    assert.equal(evalExpr("arr[0]", { arr: sparse }), null);
    assert.equal(evalExpr("arr[1]", { arr: sparse }), "real");
    assert.deepEqual(evalExpr("arr.slice(0, 2)", { arr: sparse }), [null, "real"]);
    assert.deepEqual(evalExpr("arr.map(x => x)", { arr: sparse }), [null, "real", null]);

    // M2: Shared UiEvalBudget accumulates steps, allocated chars, and elements across multiple expressions.
    const stepBudget = createUiEvalBudget({ maxSteps: 12 });
    const simpleExpr = compileUiExpression("1 + 2 + 3");
    assert.equal(simpleExpr.ok, true);
    if (simpleExpr.ok) {
      assert.equal(evaluateUiExpression(simpleExpr.ast, {}, { budget: stepBudget }).ok, true);
      assert.equal(evaluateUiExpression(simpleExpr.ast, {}, { budget: stepBudget }).ok, true);
      const third = evaluateUiExpression(simpleExpr.ast, {}, { budget: stepBudget });
      assert.equal(third.ok, false);
      assert.equal(stepBudget.exceeded, true);
    }

    const charBudget = createUiEvalBudget({ maxAllocatedChars: 10 });
    const concat = compileUiExpression("'abcdef' + 'ghij'");
    assert.equal(concat.ok, true);
    if (concat.ok) {
      assert.equal(evaluateUiExpression(concat.ast, {}, { budget: charBudget }).ok, true);
      const next = evaluateUiExpression(concat.ast, {}, { budget: charBudget });
      assert.equal(next.ok, false);
      assert.equal(charBudget.reason, "max_allocated_chars_exceeded");
    }

    const elemBudget = createUiEvalBudget({ maxAllocatedElements: 4 });
    const arrExpr = compileUiExpression("[1, 2, 3]");
    assert.equal(arrExpr.ok, true);
    if (arrExpr.ok) {
      assert.equal(evaluateUiExpression(arrExpr.ast, {}, { budget: elemBudget }).ok, true);
      const next = evaluateUiExpression(arrExpr.ast, {}, { budget: elemBudget });
      assert.equal(next.ok, false);
      assert.equal(elemBudget.reason, "max_allocated_elements_exceeded");
    }

    // S4: Unicode surrogate-pair safe indexing & slicing (no lone surrogates!).
    assert.equal(evalExpr("s[0]", { s: "😀a🚀" }), "😀");
    assert.equal(evalExpr("s[1]", { s: "😀a🚀" }), "a");
    assert.equal(evalExpr("s[2]", { s: "😀a🚀" }), "🚀");
    assert.equal(evalExpr("s[3]", { s: "😀a🚀" }), null);
    assert.equal(evalExpr("slice(s, 0, 1)", { s: "😀a🚀" }), "😀");
    assert.equal(evalExpr("slice(s, 1, 3)", { s: "😀a🚀" }), "a🚀");
    assert.equal(evalExpr("s.slice(-1)", { s: "😀a🚀" }), "🚀");

    // S5: `state.x` vs unqualified `x` dependency separation.
    const depCompiled = compileUiExpression("state.base + state['offset'] + derived * factor");
    assert.equal(depCompiled.ok, true);
    if (depCompiled.ok) {
      assert.deepEqual(collectUiExpressionDepSets(depCompiled.ast), {
        stateDeps: ["base", "offset"],
        scopeDeps: ["derived", "factor"],
      });
      assert.deepEqual(collectUiExpressionComputedDeps(depCompiled.ast), ["derived", "factor"]);
      assert.deepEqual(collectUiExpressionDeps(depCompiled.ast), ["base", "offset", "derived", "factor"]);
    }
  });

  test("MF-1: checkValueDepth memoizes shared-reference DAGs in O(V+E), enforces visit cap, and rejects depth=5 & cycles", () => {
    // 1. Shared-reference DAG of depth=4 (`b = a.map(x => a); c = a.map(x => b); d = a.map(x => c)`) with width=200:
    // Without memoization this would visit 200^4 = 1.6e9 elements; with memoization it completes in a few milliseconds.
    const a = Array.from({ length: UI_EXPR_MAX_ARRAY_LENGTH }, (_, i) => i);

    const budget = createUiEvalBudget();
    const t0 = performance.now();
    const bRes = evaluateUiExpression(mustCompileExpr("a.map(x => a)"), { a }, { budget });
    assert.equal(bRes.ok, true);
    if (!bRes.ok) return;
    const cRes = evaluateUiExpression(mustCompileExpr("a.map(x => b)"), { a, b: bRes.value }, { budget });
    assert.equal(cRes.ok, true);
    if (!cRes.ok) return;
    const dRes = evaluateUiExpression(mustCompileExpr("a.map(x => c)"), { a, c: cRes.value }, { budget });
    const elapsedMs = performance.now() - t0;
    assert.equal(dRes.ok, true);
    assert.ok(elapsedMs < 200, `shared-ref depth=4 should be fast (<200ms), took ${elapsedMs.toFixed(1)}ms`);
    assert.ok(budget.depthCheckVisits > 0 && budget.depthCheckVisits < 4_000);

    // Same shared-reference depth=4 constructed in a single reduce expression is also legal & fast.
    const singleExprStart = performance.now();
    const reduceDepth4 = evaluateUiExpression(mustCompileExpr("[1, 2, 3].reduce((acc, _) => a.map(x => acc), a)"), {
      a,
    });
    assert.equal(reduceDepth4.ok, true);
    assert.ok(performance.now() - singleExprStart < 200);

    // 2. Shared-reference depth=5 (`e = a.map(x => d)`) MUST be rejected with `max_value_depth_exceeded`.
    if (dRes.ok) {
      const eRes = evaluateUiExpression(mustCompileExpr("a.map(x => d)"), { a, d: dRes.value });
      assert.equal(eRes.ok, false);
      if (!eRes.ok) assert.equal(eRes.reason, "max_value_depth_exceeded");
    }

    // Shared object valid at depth 1 (`[shared]` -> height 3) MUST still fail when placed at depth 3 (`[[[shared]]]` -> height 5).
    const shared = [[1]];
    const mixedDepth = evaluateUiExpression(mustCompileExpr("[shared, [[shared]]]"), { shared });
    assert.equal(mixedDepth.ok, false);
    if (!mixedDepth.ok) assert.equal(mixedDepth.reason, "max_value_depth_exceeded");

    // 3. Circular array & circular plain object MUST be rejected with `circular_reference`.
    const cyclicArr: unknown[] = [];
    cyclicArr.push(cyclicArr);
    const cycArrRes = evaluateUiExpression(mustCompileExpr("x"), { x: cyclicArr });
    assert.equal(cycArrRes.ok, false);
    if (!cycArrRes.ok) assert.equal(cycArrRes.reason, "circular_reference");

    const cyclicObj: Record<string, unknown> = {};
    cyclicObj.self = cyclicObj;
    const cycObjRes = evaluateUiExpression(mustCompileExpr("x"), { x: cyclicObj });
    assert.equal(cycObjRes.ok, false);
    if (!cycObjRes.ok) assert.equal(cycObjRes.reason, "circular_reference");

    // 4. First-traversal depth-check visits are strictly budgeted (stops wide unshared matrices and huge sparse arrays).
    const unsharedMatrix = Array.from({ length: 120 }, () => Array.from({ length: 100 }, (_, i) => i));
    assert.ok(120 * 100 > UI_EXPR_MAX_DEPTH_CHECK_VISITS);
    const wideRes = evaluateUiExpression(mustCompileExpr("m"), { m: unsharedMatrix });
    assert.equal(wideRes.ok, false);
    if (!wideRes.ok) assert.equal(wideRes.reason, "max_depth_check_visits_exceeded");

    const tightVisitBudget = createUiEvalBudget({ maxDepthCheckVisits: 500 });
    const sharedBudgetRes = evaluateUiExpression(
      mustCompileExpr("m"),
      { m: unsharedMatrix },
      { budget: tightVisitBudget },
    );
    assert.equal(sharedBudgetRes.ok, false);
    if (!sharedBudgetRes.ok) assert.equal(sharedBudgetRes.reason, "max_depth_check_visits_exceeded");
    assert.equal(tightVisitBudget.exceeded, true);

    const sparseHuge: unknown[] = [];
    sparseHuge.length = 100_000;
    const sparseRes = evaluateUiExpression(mustCompileExpr("x"), { x: [sparseHuge] });
    assert.equal(sparseRes.ok, false);
    if (!sparseRes.ok) assert.equal(sparseRes.reason, "max_depth_check_visits_exceeded");
  });

  test("SF-2 + SF-3: unifies Unicode code-point string length across .length/['length']/len() and filters non-safe dep keys", () => {
    // SF-2: .length, ["length"], and len() all count Unicode code points consistently with s[i] and slice().
    assert.equal(evalExpr('len("A😀B")'), 3);
    assert.equal(evalExpr('"A😀B".length'), 3);
    assert.equal(evalExpr('"A😀B"["length"]'), 3);
    assert.equal(evalExpr('"A😀B"[len("A😀B") - 1]'), "B");
    assert.equal(evalExpr("s[s.length - 1]", { s: "A😀B" }), "B");
    assert.equal(evalExpr("slice(s, 0, len(s))", { s: "A😀B" }), "A😀B");
    assert.equal(evalExpr('len("😀🚀🎉")'), 3);
    assert.equal(evalExpr('"".length'), 0);

    // Arrays still return element count; objects return own key count.
    assert.equal(evalExpr("[10, 20, 30].length"), 3);
    assert.equal(evalExpr('[10, 20, 30]["length"]'), 3);
    assert.equal(evalExpr("len([10, 20, 30])"), 3);
    assert.equal(evalExpr("len({ a: 1, b: 2 })"), 2);

    // Internal UTF-16 string length safety cap remains enforced independently of code-point count.
    const emojiOverUtf16Cap = "😀".repeat(Math.floor(UI_EXPR_MAX_STRING_LENGTH / 2) + 1);
    assert.ok(emojiOverUtf16Cap.length > UI_EXPR_MAX_STRING_LENGTH);
    const compiledStr = compileUiExpression("s");
    assert.equal(compiledStr.ok, true);
    if (compiledStr.ok) {
      const capRes = evaluateUiExpression(compiledStr.ast, { s: emojiOverUtf16Cap });
      assert.equal(capRes.ok, false);
      if (!capRes.ok) assert.equal(capRes.reason, "max_string_length_exceeded");
    }

    // SF-3: non-safe static index keys (`state["not a key"]`) and underscore-prefixed ids are excluded from deps.
    const nonSafeDep = compileUiExpression('state["not a key"] ?? state["valid-key"] ?? _ignored ?? ok');
    assert.equal(nonSafeDep.ok, true);
    if (nonSafeDep.ok) {
      assert.deepEqual(nonSafeDep.deps, ["valid-key", "ok"]);
      assert.deepEqual(collectUiExpressionDepSets(nonSafeDep.ast), {
        stateDeps: ["valid-key"],
        scopeDeps: ["ok"],
      });
    }
  });
});
