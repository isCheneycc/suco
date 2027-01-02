import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { extractAuthorizedOpenUiSubmitActions } from "./openuiAst.ts";
import { OPENUI_PROJECTOR_MAX_OUTPUT_CHARS, projectOpenUiInitialVisibleText } from "./openuiProjector.ts";

describe("OpenUI spec, strict AST action validator, and bounded deterministic search projector", () => {
  test("strict AST analyzer authorizes unique static SubmitButton IDs and rejects dynamic, repeated, duplicate, or unclosed declarations", () => {
    // 1. Valid distinct IDs (even with identical button labels!) and mutually exclusive conditional branches
    const validSrc = `
root = Col([a, b, branch])
$mode = "fast"
a = SubmitButton("采用方案", "choose_a", "选择方案 A")
b = SubmitButton("采用方案", "choose_b", "选择方案 B")
branch = $mode == "fast"
  ? SubmitButton("立即执行", "run_fast", "按快速模式执行")
  : SubmitButton("分批执行", "run_staged", "按灰度模式执行")
    `;
    const valid = extractAuthorizedOpenUiSubmitActions(validSrc);
    assert.equal(valid.ok, true);
    assert.deepEqual([...valid.authorizedActionIds].toSorted(), ["choose_a", "choose_b", "run_fast", "run_staged"]);

    // 2. Rejects dynamic actionId expressions
    const dynamicSrc = `
root = Col([SubmitButton("确认", "choose_" + $id, "确认")])
$id = "1"
    `;
    const dynamicRes = extractAuthorizedOpenUiSubmitActions(dynamicSrc);
    assert.equal(dynamicRes.ok, true);
    assert.equal(dynamicRes.authorizedActionIds.size, 0);

    // 3. Rejects SubmitButton directly or indirectly inside @Each
    const eachDirect = `
root = Col(@Each(["a", "b"], "x", SubmitButton("选 " + x, "pick_item", "选 " + x)))
    `;
    assert.equal(extractAuthorizedOpenUiSubmitActions(eachDirect).authorizedActionIds.size, 0);

    const eachIndirect = `
root = Col(@Each(["a", "b"], "x", itemBtn))
itemBtn = SubmitButton("选择", "indirect_pick", "确认")
    `;
    assert.equal(extractAuthorizedOpenUiSubmitActions(eachIndirect).authorizedActionIds.size, 0);

    // 4. Rejects duplicate actionId across two buttons AND multi-referenced SubmitButton statement
    const dupId = `
root = Col([SubmitButton("A", "same_id", "A"), SubmitButton("B", "same_id", "B")])
    `;
    assert.equal(extractAuthorizedOpenUiSubmitActions(dupId).authorizedActionIds.size, 0);

    const multiRef = `
root = Col([btn, btn])
btn = SubmitButton("重复引用", "dup_ref", "确认")
    `;
    assert.equal(extractAuthorizedOpenUiSubmitActions(multiRef).authorizedActionIds.size, 0);

    // 5. Rejects orphaned (unreachable) SubmitButton and comments/string literals
    const orphanAndComment = `
root = Col([Text("SubmitButton(\\"fake\\", \\"str_id\\", \\"msg\\")")])
// SubmitButton("comment", "comment_id", "msg")
unused = SubmitButton("孤立按钮", "orphan_id", "msg")
    `;
    assert.equal(extractAuthorizedOpenUiSubmitActions(orphanAndComment).authorizedActionIds.size, 0);

    // 6. Rejects duplicate statement overwrite and unclosed delimiters (no autoClose forgiveness!)
    const dupStmt = `
root = Col([btn])
btn = SubmitButton("A", "id_1", "A")
btn = SubmitButton("B", "id_2", "B")
    `;
    assert.equal(extractAuthorizedOpenUiSubmitActions(dupStmt).ok, false);

    const unclosed = `root = Col([SubmitButton("A", "id_1", "A")`;
    assert.equal(extractAuthorizedOpenUiSubmitActions(unclosed).ok, false);
  });

  test("strict AST analyzer independently rejects array-indexed dynamic SubmitButton expressions", () => {
    const indirectIndex = `
$dyn = "go"
btns = [SubmitButton("Hidden", $dyn, "Hijack")]
root = Col([SubmitButton("Static", "go", "Go"), btns[0]])
    `;
    const res = extractAuthorizedOpenUiSubmitActions(indirectIndex);
    assert.equal(res.authorizedActionIds.size, 0);
    assert.equal(res.reason, "ambiguous_dynamic_submit");
  });

  test("projector enforces evaluation budgets cleanly on cyclic references and large expansions without hanging", () => {
    const cyclic = `
root = Col([a])
a = Col([b])
b = Col([a, Text("安全文本")])
    `;
    const projectedCyclic = projectOpenUiInitialVisibleText(cyclic);
    assert.ok(projectedCyclic.includes("安全文本"));

    // P1 semantic truncation taint propagation: `@Range(0, 10000)` exceeds the 128-item semantic budget,
    // so it propagates `INDETERMINATE` instead of producing a truncated fake array (and finishes immediately).
    const hugeEach = `
root = Col(@Each(@Range(0, 10000), "i", Text("Row " + i)))
    `;
    const projectedHuge = projectOpenUiInitialVisibleText(hugeEach);
    assert.equal(projectedHuge, "");

    // Over-budget `@Range` / `@Concat` / `@Flatten` must never mis-evaluate downstream `@Count` conditionals.
    const rangeBranch = `
root = Col([
  Text(@Count(@Range(0, 200)) == 200 ? "完整" : "不完整"),
  Text("SAFE_SIBLING")
])
    `;
    const projectedRangeBranch = projectOpenUiInitialVisibleText(rangeBranch);
    assert.ok(projectedRangeBranch.includes("SAFE_SIBLING"));
    assert.equal(projectedRangeBranch.includes("不完整"), false);

    // S1 / MF-4: Pathological string doubling and `$&` replacement tricks are halted by intermediate budget (skipped, not silently truncated).
    const doubling = [
      'a = "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"',
      "b = a + a + a + a + a + a + a + a",
      "c = b + b + b + b + b + b + b + b",
      "d = c + c + c + c + c + c + c + c",
      "e = d + d + d + d + d + d + d + d",
      'root = Col([Text(e), Text("AFTER_BUDGET")])',
    ].join("\n");
    const projectedDoubling = projectOpenUiInitialVisibleText(doubling);
    assert.equal(
      projectedDoubling.includes("xxxxxxxx"),
      false,
      "over-budget string expression must be skipped as INDETERMINATE",
    );

    // MF-4: `@Replace` uses literal replacement (no JS `$&` pattern expansion) matching Swift `OIUReplace`.
    const literalReplace = `
root = Col([Text(@Replace("aba", "a", "$&"))])
    `;
    assert.equal(projectOpenUiInitialVisibleText(literalReplace).trim(), "$&b$&");

    // MF-4: `@Replace` expanding past 64 KiB intermediate string budget evaluates to INDETERMINATE and is skipped.
    const replaceBomb = [
      'seed = "' + "a".repeat(2000) + '"',
      'big = "' + "b".repeat(100) + '"',
      'root = Col([Text(@Replace(seed, "a", big))])',
    ].join("\n");
    assert.equal(projectOpenUiInitialVisibleText(replaceBomb).trim(), "");
  });

  test("Round 2 (M3/M4/S1/S2/S3): StateRef/@Set/elementOf auth, state default cycles/129-item INDETERMINATE/DAG/memo isolation, @Each lexical scope, arity trimming, and restricted-slot scalars", () => {
    // M3: Direct StateRef, Ref->StateRef chain, cyclic StateRef, @Set write, elementOf spoofed SubmitButton, and benign form state writes.
    const stateChainCollision = `
b = SubmitButton("Btn", "chain_id", "Go")
$a = [b]
$b = $a
root = Col([SubmitButton("Direct", "chain_id", "Go"), $b])
    `;
    assert.equal(extractAuthorizedOpenUiSubmitActions(stateChainCollision).authorizedActionIds.size, 0);
    assert.equal(extractAuthorizedOpenUiSubmitActions(stateChainCollision).reason, "ambiguous_dynamic_submit");

    const stateCycleBenign = `
$a = $b
$b = $a
root = Col([$a, SubmitButton("Safe", "cycle_safe_ok", "Go")])
    `;
    assert.deepEqual(
      [...extractAuthorizedOpenUiSubmitActions(stateCycleBenign).authorizedActionIds],
      ["cycle_safe_ok"],
    );

    const setWriteCollision = `
$slot = null
root = Col([
  SubmitButton("Direct", "set_id", "Go"),
  Button("Write", Action([@Set($slot, SubmitButton("Injected", "set_id", "Hi"))])),
  $slot
])
    `;
    assert.equal(extractAuthorizedOpenUiSubmitActions(setWriteCollision).authorizedActionIds.size, 0);
    assert.equal(extractAuthorizedOpenUiSubmitActions(setWriteCollision).reason, "ambiguous_dynamic_submit");

    const spoofedElementOf = `
fakeBtn = { type: "element", typeName: "SubmitButton", props: { label: "Fake", actionId: "spoof_id", message: "No" } }
root = Col([SubmitButton("Real", "spoof_id", "Go"), fakeBtn])
    `;
    assert.equal(extractAuthorizedOpenUiSubmitActions(spoofedElementOf).authorizedActionIds.size, 0);
    assert.equal(extractAuthorizedOpenUiSubmitActions(spoofedElementOf).reason, "ambiguous_dynamic_submit");

    const dynamicElementOf = `
$t = "element"
$n = "SubmitButton"
fakeDyn = { type: $t, typeName: $n, props: {} }
root = Col([SubmitButton("Real", "dyn_spoof_id", "Go"), fakeDyn])
    `;
    assert.equal(extractAuthorizedOpenUiSubmitActions(dynamicElementOf).authorizedActionIds.size, 0);
    assert.equal(extractAuthorizedOpenUiSubmitActions(dynamicElementOf).reason, "ambiguous_dynamic_submit");

    const benignFormState = `
$name = ""
$count = 0
root = Col([
  Input($name, "Name"),
  Text("Count: " + $count),
  Button("+1", Action([@Set($count, $count + 1)])),
  SubmitButton("Submit", "form_submit_ok", "Send " + $name)
])
    `;
    assert.deepEqual(
      [...extractAuthorizedOpenUiSubmitActions(benignFormState).authorizedActionIds],
      ["form_submit_ok"],
    );

    // M4: Cyclic refs in state defaults terminate cleanly without killing sibling fields;
    // pre-declaration `$later` reads do not pollute global `#memo`;
    // 128-item `@Each` in state default succeeds while 129-item `@Each` propagates INDETERMINATE (not `null`).
    const stateCycleAndMemoIsolation = `
cycA = [1, cycB]
cycB = [2, cycA]
$cyc = { loop: cycA, sibling: "SIBLING_OK" }
derived = $later + 1
$early = derived
$later = 9
root = Col([
  Text("SIBLING=" + $cyc.sibling),
  Text("EARLY_NULL=" + ($early == null ? "YES" : "NO")),
  Text("DERIVED_AFTER=" + derived)
])
    `;
    assert.deepEqual(projectOpenUiInitialVisibleText(stateCycleAndMemoIsolation).split("\n").filter(Boolean), [
      "SIBLING=SIBLING_OK",
      "EARLY_NULL=YES",
      "DERIVED_AFTER=10",
    ]);

    const arr128 = `[${Array.from({ length: 128 }, (_, i) => i).join(",")}]`;
    const arr129 = `[${Array.from({ length: 129 }, (_, i) => i).join(",")}]`;
    const eachBoundaryState = `
$ok128 = @Each(${arr128}, x, x)
$over129 = @Each(${arr129}, x, x)
root = Col([
  Text("C128=" + @Count($ok128)),
  Text(@Count($over129) == 129 ? "OVER_TRUE" : "OVER_FALSE"),
  Text("AFTER_129")
])
    `;
    const boundaryOut = projectOpenUiInitialVisibleText(eachBoundaryState);
    assert.deepEqual(boundaryOut.split("\n").filter(Boolean), ["C128=128", "AFTER_129"]);
    assert.equal(boundaryOut.includes("OVER_TRUE"), false);
    assert.equal(boundaryOut.includes("OVER_FALSE"), false);

    // M4: Shared DAG inside state default expression stays fast (memoized verdict) and rejects hidden non-builtin.
    const dagStateDefault = `
a = [1, 2]
b = [a, a, a, a]
c = [b, b, b, b]
d = [c, c, c, c]
$dagOk = @Count(d)
$dagBad = @Count(d, @Random(0, 1))
root = Col([
  Text("DAG_OK=" + $dagOk),
  Text("DAG_BAD_NULL=" + ($dagBad == null ? "YES" : "NO"))
])
    `;
    assert.deepEqual(projectOpenUiInitialVisibleText(dagStateDefault).split("\n").filter(Boolean), [
      "DAG_OK=4",
      "DAG_BAD_NULL=YES",
    ]);

    // S1 / S2 / S3: Combined check for lexical @Each isolation, coercion, excess arg trimming, and scalar slot rules.
    const s123 = `
$x = "STATE_X"
top = "TOP_VAL"
topText = Text(top)
root = Col([
  Col(@Each(["LOOP_X"], "$x", Text($x))),
  Col(@Each(["LOOP_TOP"], "top", topText)),
  Text("COERCE=" + @Sum(["10", true, null, "bad", {k: 1}])),
  Text("AVG=" + @Avg([2, null])),
  Text("MIN_SCALAR=" + @Min(5, 1)),
  Text("MAX_EMPTY=" + @Max([])),
  Text("SUM_EXTRA=" + @Sum([1, 2], @Random(0, 5))),
  Svg(["DROP_STR", 99, true, G(["DROP_G", SvgText("KEEP_SVG", 0, 0)])], "0 0 10 10"),
  List(["KEEP_STR", 7, false, ListItem("KEEP_ITEM")])
])
    `;
    assert.deepEqual(projectOpenUiInitialVisibleText(s123).split("\n").filter(Boolean), [
      "STATE_X",
      "TOP_VAL",
      "COERCE=11",
      "AVG=1",
      "MIN_SCALAR=0",
      "MAX_EMPTY=0",
      "SUM_EXTRA=3",
      "KEEP_SVG",
      "KEEP_STR",
      "7",
      "false",
      "KEEP_ITEM",
    ]);
  });

  test("Round 3 (MF-1/MF-2/MF-3/MF-4): @Set Ref alias & dynamic target resolution, shared DAG step budget in state defaults, active-ref cycle parity, and sanitized null / required-prop array slots", () => {
    // MF-1: `@Set` target resolved through ordinary `Ref` alias & chained aliases detects SubmitButton collision.
    const setAliasCollision = `
$dyn = null
target = $dyn
root = Col([
  SubmitButton("Direct", "alias_dup", "D"),
  Button("Write", Action([@Set(target, SubmitButton("AliasInject", "alias_dup", "W"))])),
  $dyn
])
    `;
    assert.equal(extractAuthorizedOpenUiSubmitActions(setAliasCollision).authorizedActionIds.size, 0);
    assert.equal(extractAuthorizedOpenUiSubmitActions(setAliasCollision).reason, "ambiguous_dynamic_submit");

    const setChainedAliasCollision = `
$dyn = null
t1 = $dyn
t2 = t1
root = Col([
  SubmitButton("Direct", "chain_alias_dup", "D"),
  Button("Write", Action([@Set(t2, SubmitButton("ChainInject", "chain_alias_dup", "W"))])),
  $dyn
])
    `;
    assert.equal(extractAuthorizedOpenUiSubmitActions(setChainedAliasCollision).authorizedActionIds.size, 0);
    assert.equal(extractAuthorizedOpenUiSubmitActions(setChainedAliasCollision).reason, "ambiguous_dynamic_submit");

    // MF-1: Cyclic `@Set` target terminates safely without false-positiving on sibling valid SubmitButton.
    const setCyclicTarget = `
c1 = c2
c2 = c1
root = Col([
  Button("Noop", Action([@Set(c1, SubmitButton("Never", "cyc_btn", "No"))])),
  SubmitButton("Valid", "cyc_target_ok", "Go")
])
    `;
    assert.deepEqual([...extractAuthorizedOpenUiSubmitActions(setCyclicTarget).authorizedActionIds], ["cyc_target_ok"]);

    // MF-1: Dynamic `@Set` target writing scalar does NOT break valid SubmitButton; writing SubmitButton rejects block.
    const setDynamicScalarOk = `
$flag = false
$a = 0
$b = 0
root = Col([
  Button("Inc", Action([@Set($flag ? $a : $b, 1)])),
  SubmitButton("Confirm", "dyn_scalar_ok", "Go")
])
    `;
    assert.deepEqual(
      [...extractAuthorizedOpenUiSubmitActions(setDynamicScalarOk).authorizedActionIds],
      ["dyn_scalar_ok"],
    );

    const setDynamicSubmitReject = `
$flag = false
$a = null
$b = null
root = Col([
  Button("Inj", Action([@Set($flag ? $a : $b, SubmitButton("DynBtn", "dyn_sub", "W"))])),
  SubmitButton("Direct", "dyn_sub", "D")
])
    `;
    assert.equal(extractAuthorizedOpenUiSubmitActions(setDynamicSubmitReject).authorizedActionIds.size, 0);
    assert.equal(extractAuthorizedOpenUiSubmitActions(setDynamicSubmitReject).reason, "ambiguous_dynamic_submit");

    // MF-2: 16-level shared DAG passed into a component prop inside `$state` default stays bounded & fast via caching/steps.
    const dagLines = ['s0 = "leaf"'];
    for (let i = 1; i <= 16; i++) {
      dagLines.push(`s${i} = [s${i - 1}, s${i - 1}]`);
    }
    dagLines.push("$dagCard = Card(s16)");
    dagLines.push('root = Col([Text("DAG_BOUNDED_OK")])');
    const startedAt = Date.now();
    const dagOut = projectOpenUiInitialVisibleText(dagLines.join("\n"));
    assert.ok(Date.now() - startedAt < 500, "16-level shared DAG in state default must complete quickly");
    assert.equal(dagOut.includes("DAG_BOUNDED_OK") || dagOut === "", true);

    // MF-2: Cyclic container in component prop inside `$state` default terminates cleanly under shared step budget.
    const cyclicCompState = `
ca = [cb]
cb = [ca]
$c = Col(ca)
root = Col([Text("CYCLIC_COMP_OK")])
    `;
    assert.equal(projectOpenUiInitialVisibleText(cyclicCompState).trim(), "CYCLIC_COMP_OK");

    // MF-3: Self-referential value->expr transition preserves active `pathRefs` so `a` breaks on first encounter.
    const selfCycleExpr = `
a = a ? "SECOND" : "BASE"
$x = a
root = Text($x)
    `;
    assert.equal(projectOpenUiInitialVisibleText(selfCycleExpr).trim(), "BASE");

    // MF-4: Sanitized blocked calls preserve explicit `null` slot, missing/null required props drop component,
    // and dynamic required props conservatively propagate INDETERMINATE for the enclosing array length.
    const mf4ArrSlots = `
$flag = false
$a = [Image("test"), "hello"]
$b = [Text(), "hello"]
$c = [null, "hello"]
$d = [Text(null), "hello"]
$e = [Text($flag ? "hi" : null), "hello"]
root = Col([
  Text("A=" + @Count($a)),
  Text("B=" + @Count($b)),
  Text("C=" + @Count($c)),
  Text("D=" + @Count($d)),
  Text(@Count($e) == 2 ? "E_TWO" : "E_ONE"),
  Text("MF4_DONE")
])
    `;
    const mf4Out = projectOpenUiInitialVisibleText(mf4ArrSlots);
    assert.deepEqual(mf4Out.split("\n").filter(Boolean), ["A=2", "B=1", "C=2", "D=1", "MF4_DONE"]);
    assert.equal(mf4Out.includes("E_TWO"), false);
    assert.equal(mf4Out.includes("E_ONE"), false);

    // Round-2 polish (MF-1): explicit `null` slots in a large shared array must charge `#steps` across states.
    const bigNullArr = `a = [${Array.from({ length: 2200 }, () => "null").join(",")}]\n$x = a\n$y = a\nroot = Text("count=" + @Count($y))`;
    assert.equal(projectOpenUiInitialVisibleText(bigNullArr), "");

    // Round-2 polish (SF-1): string-literal `@Set` target is an upstream no-op and must not reject legal SubmitButton.
    const setStrTargetOk = `
$dyn = null
target = "$dyn"
root = Col([
  SubmitButton("OK", "str_target_ok", "Go"),
  Button("Write", Action([@Set(target, SubmitButton("Other", "id2", "W"))])),
  $dyn
])
    `;
    assert.deepEqual([...extractAuthorizedOpenUiSubmitActions(setStrTargetOk).authorizedActionIds], ["str_target_ok"]);
  });

  test("projector keeps output well-formed when budget cuts mid-surrogate or @Slice splits a surrogate pair", () => {
    // 1. Output budget cut point lands directly between the high and low surrogate of 🚀.
    const prefix = "a".repeat(OPENUI_PROJECTOR_MAX_OUTPUT_CHARS - 1);
    const budgetSplitOut = projectOpenUiInitialVisibleText(`root = Col([Text("${prefix}🚀tail")])`);
    assert.equal(budgetSplitOut, prefix);

    // 2. Remaining budget of 1 UTF-16 unit before 🚀 does not emit a lone surrogate or trailing blank line.
    const first = "a".repeat(OPENUI_PROJECTOR_MAX_OUTPUT_CHARS - 2);
    const tightTailOut = projectOpenUiInitialVisibleText(`root = Col([Text("${first}"), Text("🚀tail")])`);
    assert.equal(tightTailOut, first);

    // 3. `@Slice("🚀", 0, 1)` produces a lone surrogate inside evaluation; projector normalizes it at output exit.
    const sliceOut = projectOpenUiInitialVisibleText('root = Col([Text(@Slice("🚀", 0, 1)), Text("OK")])');
    assert.equal(sliceOut, "\uFFFD\nOK");
  });
});
