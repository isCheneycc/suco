import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { validateOpenUiFenceSubmitAction } from "./openuiActions.ts";
import { extractAuthorizedOpenUiSubmitActions } from "./openuiAst.ts";
import { projectAssistantOpenUiSearchEntries, projectOpenUiInitialVisibleText } from "./openuiProjector.ts";
import { SUCO_OPENUI_COMPONENT_NAMES, SUCO_OPENUI_COMPONENT_PROPS, SUCO_OPENUI_SPEC } from "./openuiSpec.ts";

// Phase 2 required comparative sample: 12-stall / 9-staff market shift schedule (sunny/rainy 3 shifts each + backup toggle).
const MARKET_SHIFT_SCHEDULE_OPENUI = `
root = Col([header, controls, scheduleCard, stallGrid, submitRow])
$weather = "晴天"
$backup = false
header = Row([Icon("calendar", "md", "info"), Title("周末市集排班方案（12 摊位 · 9 人）", "lg"), Spacer(), Badge($weather + "方案", "success")], 2, "center")
controls = Row([SegmentedControl($weather, ["晴天", "雨天"]), Spacer(), Checkbox($backup, "启用备用物资")], 2, "center")
sunnyShifts = [
  {shift: "早班 09:00-13:00", staff: "林岚、周航、陈诺", zone: "A/B/C 户外摊位"},
  {shift: "午班 13:00-17:00", staff: "许宁、宋远、顾清", zone: "A/B/C 户外摊位"},
  {shift: "晚班 17:00-21:00", staff: "唐越、何夕、沈川", zone: "夜市灯光主通道"}
]
rainyShifts = [
  {shift: "雨天早班 09:00-13:00", staff: "林岚、周航、陈诺", zone: "室内连廊防雨区"},
  {shift: "雨天午班 13:00-17:00", staff: "许宁、宋远、顾清", zone: "室内连廊防雨区"},
  {shift: "雨天晚班 17:00-21:00", staff: "唐越、何夕、沈川", zone: "中庭雨棚区"}
]
activeShifts = $weather == "晴天" ? sunnyShifts : rainyShifts
rows = @Each(activeShifts, "s", [s.shift, s.staff, s.zone, $backup ? "已配备用物资" : "常规配置"])
scheduleCard = Card([Title($weather + "三班排班表", "md"), Table(["班次", "值守人员", "负责区域", "物资状态"], rows)])
stalls = ["01 咖啡", "02 烘焙", "03 陶瓷", "04 胶片", "05 绿植", "06 插画", "07 银饰", "08 香薰", "09 织物", "10 木作", "11 甜品", "12 唱片"]
stallGrid = Card([Title("12 摊位清单（共 " + @Count(stalls) + " 席）", "md"), Text(@Join(stalls, " · "), "sm")])
submitRow = Row([SubmitButton("确认当前排班", "confirm_schedule", "确认采用" + $weather + "排班方案"), SubmitButton("重排晚班", "rebalance_evening", "请重新分配晚班人手", "outline")], 2)
`.trim();

describe("OpenUI spec, strict AST action validator, and bounded deterministic search projector", () => {
  test("openuiSpec exposes extended Swift library without Image and preserves positional prop order", () => {
    assert.equal(SUCO_OPENUI_COMPONENT_NAMES.has("Image"), false);
    assert.equal(SUCO_OPENUI_COMPONENT_NAMES.has("SubmitButton"), true);
    assert.equal(SUCO_OPENUI_COMPONENT_NAMES.has("FileRef"), true);
    assert.deepEqual(SUCO_OPENUI_COMPONENT_PROPS.get("SubmitButton"), [
      "label",
      "actionId",
      "message",
      "variant",
      "disabled",
      "block",
    ]);
    assert.deepEqual(SUCO_OPENUI_COMPONENT_PROPS.get("FileRef"), ["path", "label", "line", "endLine"]);
    assert.equal(JSON.stringify(SUCO_OPENUI_SPEC).includes("@ToAssistant"), false);
  });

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

  test("validateOpenUiFenceSubmitAction enforces fence closure, shared 4-block budget, version, and AST declaration", () => {
    const md = [
      '```suco-ui\n{"version":1,"fallbackText":"Flow","root":{"type":"text","content":"Flow"}}\n```',
      `\`\`\`openui\n${MARKET_SHIFT_SCHEDULE_OPENUI}\n\`\`\``,
      '```openui v2\nroot = Col([SubmitButton("Future", "future_id", "Future")])\n```',
      '```openui\nroot = Col([SubmitButton("Unclosed", "unclosed_id", "Go")])',
    ].join("\n\n");

    // Occurrence 0 is the market shift schedule (budget slot 1, closed, v1)
    assert.deepEqual(validateOpenUiFenceSubmitAction(md, 0, "confirm_schedule"), { ok: true });
    assert.deepEqual(validateOpenUiFenceSubmitAction(md, 0, "rebalance_evening"), { ok: true });
    assert.equal(validateOpenUiFenceSubmitAction(md, 0, "forged_id").ok, false);
    // Occurrence 1 is unsupported v2
    assert.equal(validateOpenUiFenceSubmitAction(md, 1, "future_id").ok, false);
    // Occurrence 2 is unclosed
    assert.equal(validateOpenUiFenceSubmitAction(md, 2, "unclosed_id").ok, false);
  });

  test("bounded projector indexes market shift schedule (12 stalls, 9 staff, sunny default) without leaking hidden rainy branch or submit payloads", () => {
    const text = projectOpenUiInitialVisibleText(MARKET_SHIFT_SCHEDULE_OPENUI);
    assert.ok(text.includes("周末市集排班方案（12 摊位 · 9 人）"));
    assert.ok(text.includes("晴天三班排班表"));
    assert.ok(text.includes("早班 09:00-13:00"));
    assert.ok(text.includes("林岚、周航、陈诺"));
    assert.ok(text.includes("夜市灯光主通道"));
    assert.ok(text.includes("常规配置"));
    assert.ok(text.includes("12 摊位清单（共 12 席）"));
    assert.ok(text.includes("01 咖啡 · 02 烘焙"));
    assert.ok(text.includes("12 唱片"));
    assert.ok(text.includes("确认当前排班"));

    // Hidden rainy branch, unchecked backup text, and SubmitButton actionId/message MUST NOT leak into initial search text
    assert.equal(text.includes("室内连廊防雨区"), false);
    assert.equal(text.includes("中庭雨棚区"), false);
    assert.equal(text.includes("已配备用物资"), false);
    assert.equal(text.includes("confirm_schedule"), false);
    assert.equal(text.includes("请重新分配晚班人手"), false);

    // Wire OpenUiSearchEntry helper produces consistent index + rawHash + text
    const entries = projectAssistantOpenUiSearchEntries(
      `说明如下：\n\`\`\`openui\n${MARKET_SHIFT_SCHEDULE_OPENUI}\n\`\`\``,
    );
    assert.equal(entries.length, 1);
    assert.equal(entries[0]?.index, 0);
    assert.equal(entries[0]?.text, text);
    assert.ok(entries[0]!.rawHash.startsWith("f:"));
  });

  test("taint-propagating projector conservatively skips volatile @Today/@Now/@Random/@Pick/@Shuffle and hidden Popover/Flashcard content", () => {
    const src = `
root = Col([
  Title("今日排班"),
  Text(@Today()),
  Text("时间：" + @Now()),
  Text("负责人：小陈"),
  Text(@Pick(["A 区", "B 区"])),
  @Random(0, 1) > 0.5 ? Text("随机分支甲") : Text("随机分支乙"),
  Popover("查看详情提示", Text("隐藏弹窗里的秘密")),
  Flashcard(Text("卡片正面问题"), Text("卡片背面答案")),
  FileRef("apps/agent-host/src/ui/openuiAst.ts", "openuiAst.ts", 42),
  Image("https://example.invalid/never.png", "被拦截图片")
])
    `;
    const projected = projectOpenUiInitialVisibleText(src);
    assert.ok(projected.includes("今日排班"));
    assert.ok(projected.includes("负责人：小陈"));
    assert.ok(projected.includes("查看详情提示"));
    assert.ok(projected.includes("卡片正面问题"));
    assert.ok(projected.includes("openuiAst.ts"));

    // Volatile values, random branches, hidden Popover content, hidden Flashcard back, and blocked Image MUST NOT appear
    assert.equal(projected.includes("1970"), false);
    assert.equal(projected.includes("A 区"), false);
    assert.equal(projected.includes("B 区"), false);
    assert.equal(projected.includes("随机分支甲"), false);
    assert.equal(projected.includes("随机分支乙"), false);
    assert.equal(projected.includes("隐藏弹窗里的秘密"), false);
    assert.equal(projected.includes("卡片背面答案"), false);
    assert.equal(projected.includes("never.png"), false);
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

  test("M2 / MF-2: AST analyzer enforces restricted component slots and rejects indirect/dynamic SubmitButton expressions", () => {
    // Dynamic + static SubmitButton in the same block -> reject all authorizations in the block!
    const mixedDynamic = `
$dyn = "same_id"
root = Col([SubmitButton("Static", "same_id", "Static msg"), SubmitButton("Dynamic", $dyn, "Dynamic msg")])
    `;
    const mixedRes = extractAuthorizedOpenUiSubmitActions(mixedDynamic);
    assert.equal(mixedRes.ok, true);
    assert.equal(mixedRes.authorizedActionIds.size, 0);
    assert.equal(mixedRes.reason, "ambiguous_dynamic_submit");

    // SubmitButton misplaced inside Col's numeric `gap` slot (index 1) is NOT a real renderable button.
    const scalarSlot = `
root = Col([Text("Hello")], SubmitButton("FakeGap", "fake_gap_id", "Fake"))
    `;
    assert.equal(extractAuthorizedOpenUiSubmitActions(scalarSlot).authorizedActionIds.size, 0);

    // MF-2: Restricted slots (`Svg.children` drawing shapes only, `List.items` -> `ListItem` only) MUST NOT authorize direct SubmitButton!
    const svgSlot = `
root = Col([Svg([SubmitButton("NoSvg", "svg_demo", "No")], "0 0 100 100")])
    `;
    assert.equal(extractAuthorizedOpenUiSubmitActions(svgSlot).authorizedActionIds.size, 0);

    const listDirectSlot = `
root = Col([List([SubmitButton("NoList", "list_demo", "No")])])
    `;
    assert.equal(extractAuthorizedOpenUiSubmitActions(listDirectSlot).authorizedActionIds.size, 0);

    // MF-2: Indirect `@First(...)` or array indexing returning a dynamic-ID SubmitButton rejects whole block!
    const indirectFirst = `
$dyn = "go"
root = Col([SubmitButton("Static", "go", "Go"), @First([SubmitButton("Hidden", $dyn, "Hijack")])])
    `;
    assert.equal(extractAuthorizedOpenUiSubmitActions(indirectFirst).authorizedActionIds.size, 0);
    assert.equal(extractAuthorizedOpenUiSubmitActions(indirectFirst).reason, "ambiguous_dynamic_submit");

    const indirectIndex = `
$dyn = "go"
btns = [SubmitButton("Hidden", $dyn, "Hijack")]
root = Col([SubmitButton("Static", "go", "Go"), btns[0]])
    `;
    assert.equal(extractAuthorizedOpenUiSubmitActions(indirectIndex).authorizedActionIds.size, 0);
    assert.equal(extractAuthorizedOpenUiSubmitActions(indirectIndex).reason, "ambiguous_dynamic_submit");

    // SubmitButton inside valid renderable schema slots (List -> ListItem.children, Popover.content, Form.children) IS authorized.
    const validNested = `
root = Col([
  Form([SubmitButton("Submit Form", "form_ok", "Send form")]),
  Popover("More", [SubmitButton("In Popover", "pop_ok", "Send popover")]),
  List([ListItem("Row", null, null, [SubmitButton("In List", "list_ok", "Send list")])])
])
    `;
    assert.deepEqual([...extractAuthorizedOpenUiSubmitActions(validNested).authorizedActionIds].toSorted(), [
      "form_ok",
      "list_ok",
      "pop_ok",
    ]);
  });

  test("M5 / MF-3: projector matches Swift @Format/@Join/Select/Quote/Chart semantics and propagates nested container taint", () => {
    const src = `
$pick = "x"
$missing = "ghost"
$empty = ""
items = [{name: "Alpha"}, {name: "Beta"}]
objRows = [{a: 1}, {b: 2}]
chartRows = [{q: "Q1", revenue: 100}, {q: "Q2", revenue: 150}]
inferredChartRows = [{month: "Jan", sales: 40, cost: 20}, {month: "Feb", sales: 65, cost: 30}]
root = Col([
  Text(@Format(1234.56, "currency", 1, "EUR")),
  Text(@Format(12, "currency", 2, "CNY")),
  Text(@Format(999999, "compact", 1)),
  Text(@Format(1.005, "number", 2)),
  Text(@Format(1500000, "compact", 1, "USD")),
  Text(@Join(items, " + ", "name")),
  Text(@Join(objRows, " | ")),
  Select($pick, [{value: "x", label: "Selected Label"}, {value: "y", label: "Other"}], "Pick One"),
  Select($missing, [{value: "x", label: "OnlyX"}], "Unmatched Select"),
  Select($empty, [{value: "x", label: "OnlyX"}], "Empty Select"),
  Quote("Quoted wisdom", "Author Credit"),
  Chart("bar", chartRows, "q", ["revenue"]),
  Chart("bar", inferredChartRows),
  Text(@Includes([{v: @Random(1, 5)}], {v: 3}) ? "TAINTED_OBJ_INC_YES" : "TAINTED_OBJ_INC_NO"),
  Text(@Count(@Unique([{v: @Random(1, 5)}, {v: 2}])) == 2 ? "TAINTED_UNIQ_TWO" : "TAINTED_UNIQ_ONE"),
  Text(@Count(@Filter([@Random(1, 5), 2], "", "==", 2)) > 0 ? "TAINTED_FLT_YES" : "TAINTED_FLT_EMPTY"),
  Text(@Includes([@Pick(["a", "b"])], "a") ? "TAINTED_INCLUDES_YES" : "TAINTED_INCLUDES_NO"),
  Text(@Min([10, @Random(1, 5)]) > 0 ? "TAINTED_MIN_YES" : "TAINTED_MIN_NO"),
  Text(@Join(@Sort([{k: @Random(1, 5), t: "TAINTED_SORT"}], "k"), ",", "t"))
])
    `;
    const out = projectOpenUiInitialVisibleText(src);
    assert.ok(out.includes("€1,234.6"), `expected €1,234.6 in: ${out}`);
    assert.ok(out.includes("CN¥12.00"), `expected CN¥12.00 in: ${out}`);
    assert.ok(out.includes("1M"), `expected 1M for 999999 compact in: ${out}`);
    assert.ok(out.includes("1.01"), `expected 1.01 for 1.005 in: ${out}`);
    assert.ok(out.includes("$1.5M"), `expected $1.5M in: ${out}`);
    assert.ok(out.includes("Alpha + Beta"), `expected Alpha + Beta in: ${out}`);
    assert.ok(out.includes('{"a":1} | {"b":2}'), `expected JSON joined objects in: ${out}`);
    assert.ok(out.includes("Selected Label"), `expected Selected Label in: ${out}`);
    assert.equal(out.includes("ghost"), false, `unmatched Select must NOT emit raw value: ${out}`);
    assert.ok(out.includes("Choose…"), `empty Select without placeholder must emit Choose…: ${out}`);
    assert.ok(out.includes("Quoted wisdom"), `expected Quoted wisdom in: ${out}`);
    assert.ok(out.includes("Author Credit"), `expected Author Credit in: ${out}`);
    assert.ok(
      out.includes("revenue") && out.includes("Q1") && out.includes("Q2"),
      `expected explicit Chart in: ${out}`,
    );
    assert.ok(
      out.includes("sales") && out.includes("cost") && out.includes("Jan") && out.includes("Feb"),
      `expected inferred Chart series & categories in: ${out}`,
    );

    // Tainted nested object @Includes / @Unique / empty-field @Filter / @Min / @Sort must NOT emit guessed branches!
    for (const leaked of [
      "TAINTED_OBJ_INC_YES",
      "TAINTED_OBJ_INC_NO",
      "TAINTED_UNIQ_TWO",
      "TAINTED_UNIQ_ONE",
      "TAINTED_FLT_YES",
      "TAINTED_FLT_EMPTY",
      "TAINTED_INCLUDES_YES",
      "TAINTED_INCLUDES_NO",
      "TAINTED_MIN_YES",
      "TAINTED_MIN_NO",
      "TAINTED_SORT",
    ]) {
      assert.equal(out.includes(leaked), false, `tainted branch leaked: ${leaked}`);
    }
  });

  test("MF-3 / MF-4 / SF-2 / SF-3 / SF-4: enforces @Each input & Table.rows auth collisions, identifier @Each, 1:1 member pluck, surrogate @Split, state default builtins, Count/Concat signatures, and restricted-slot projection", () => {
    // MF-3: Direct SubmitButton colliding with `@Each` input list or `Table.rows` cell must reject all submit authorizations.
    const eachInputCollision = `
root = Col([
  SubmitButton("Direct", "same_id", "Direct"),
  Col(@Each([SubmitButton("FromEach", "same_id", "Each")], "x", x))
])
    `;
    const eachCollisionAuth = extractAuthorizedOpenUiSubmitActions(eachInputCollision);
    assert.equal(eachCollisionAuth.authorizedActionIds.size, 0);
    assert.equal(eachCollisionAuth.reason, "ambiguous_dynamic_submit");

    const tableCellCollision = `
root = Col([
  SubmitButton("Direct", "tbl_id", "Direct"),
  Table(["Col"], [[SubmitButton("InTable", "tbl_id", "Cell")]])
])
    `;
    const tableCollisionAuth = extractAuthorizedOpenUiSubmitActions(tableCellCollision);
    assert.equal(tableCollisionAuth.authorizedActionIds.size, 0);
    assert.equal(tableCollisionAuth.reason, "ambiguous_dynamic_submit");

    // Plain Table without SubmitButton does not interfere with sibling SubmitButton authorization.
    const plainTableWithSubmit = `
root = Col([
  Table(["K", "V"], [["a", "1"]]),
  SubmitButton("Confirm", "plain_ok", "Confirm")
])
    `;
    assert.deepEqual([...extractAuthorizedOpenUiSubmitActions(plainTableWithSubmit).authorizedActionIds], ["plain_ok"]);

    // MF-4: Identifier loop var (`x`) & empty var rejection, plus 1:1 array member plucking.
    const eachAndPluck = `
rows = [{name: "A"}, {other: 1}, null, {name: "B"}]
names = rows.name
root = Col([
  Col(@Each([1, 2], x, Text("IdVar=" + x))),
  Col(@Each([1, 2], "", Text("SHOULD_NOT_EMIT"))),
  Text("PluckLen=" + @Count(names)),
  Text("Slot1Null=" + (names[1] == null ? "YES" : "NO")),
  Text("Slot3=" + names[3])
])
    `;
    const eachPluckOut = projectOpenUiInitialVisibleText(eachAndPluck);
    assert.deepEqual(eachPluckOut.split("\n").filter(Boolean), [
      "IdVar=1",
      "IdVar=2",
      "PluckLen=4",
      "Slot1Null=YES",
      "Slot3=B",
    ]);

    // SF-2: Empty-separator @Split splits UTF-16 code units, mapping lone surrogates to U+FFFD.
    const surrogateSplit = `
parts = @Split("a😀b", "")
root = Col([Text(@Count(parts)), Text(@Join(parts, "|"))])
    `;
    assert.deepEqual(projectOpenUiInitialVisibleText(surrogateSplit).split("\n").filter(Boolean), [
      "4",
      "a|\uFFFD|\uFFFD|b",
    ]);

    // SF-3 / M4: `$state` defaults materialize static top-level `Ref` values (`Materialize.swift:88-205`),
    // only allow language builtins in expression position (`@Range`/`@Format` collapse to `null`),
    // `@Count` is arrays-only, and `@Concat` is 2-arg.
    const stateAndFns = `
topRef = [1, 2, 3]
$fromRef = topRef
$fromRefCount = @Count(topRef)
$fromLib = @Range(0, 3)
$fromBuiltin = @Count([1, 2])
$nested = { lib: @Format(12, "number", 2), builtin: @Sum([3, 4]), lit: "ok" }
root = Col([
  Text("REF=" + ($fromRef == null ? "NULL" : "NONNULL")),
  Text("REF_COUNT=" + $fromRefCount),
  Text("LIB=" + @Count($fromLib)),
  Text("BUILTIN=" + $fromBuiltin),
  Text("NESTED_LIB=" + ($nested.lib == null ? "NULL" : "NONNULL")),
  Text("NESTED_BUILTIN=" + $nested.builtin),
  Text("NESTED_LIT=" + $nested.lit),
  Text("COUNT_STR=" + @Count("hello")),
  Text("CONCAT_2=" + @Count(@Concat([1], [2], [3])))
])
    `;
    assert.deepEqual(projectOpenUiInitialVisibleText(stateAndFns).split("\n").filter(Boolean), [
      "REF=NONNULL",
      "REF_COUNT=3",
      "LIB=0",
      "BUILTIN=2",
      "NESTED_LIB=NULL",
      "NESTED_BUILTIN=7",
      "NESTED_LIT=ok",
      "COUNT_STR=0",
      "CONCAT_2=2",
    ]);

    // SF-4: Restricted component slots (`Svg.children`, `G.children`, `List.items`) drop misplaced components
    // while keeping valid `SvgText`, `ListItem`, and plain string entries in `List.items`.
    const restrictedProjection = `
root = Col([
  Svg([
    SvgText("VALID_SVG_TEXT", 0, 0),
    G([SvgText("VALID_G_TEXT", 0, 0), SubmitButton("BAD_G_BTN", "g_btn", "No")]),
    SubmitButton("BAD_SVG_BTN", "svg_btn", "No")
  ], "0 0 100 100"),
  List([
    "PLAIN_LIST_STR",
    ListItem("VALID_LIST_ITEM", "Desc", null, [SubmitButton("VALID_CHILD_BTN", "child_ok", "Ok")]),
    SubmitButton("BAD_LIST_BTN", "list_btn", "No")
  ])
])
    `;
    assert.deepEqual(projectOpenUiInitialVisibleText(restrictedProjection).split("\n").filter(Boolean), [
      "VALID_SVG_TEXT",
      "VALID_G_TEXT",
      "PLAIN_LIST_STR",
      "VALID_LIST_ITEM",
      "Desc",
      "VALID_CHILD_BTN",
    ]);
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
});
