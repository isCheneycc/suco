import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ASTNode } from "@openuidev/lang-core";
import { scanMarkdownFences } from "@suco/shared";
import { estimateTokens } from "../sessions/handoff.ts";
import {
  buildGenUiReferenceToolDescription,
  buildGenUiReferenceTopicDescription,
  genUiReferenceTopics,
  OPENUI_REFERENCE_TOPICS,
} from "../delegation/uiPrompt.ts";
import { extractAuthorizedOpenUiSubmitActions, parseOpenUiProgram } from "./openuiAst.ts";
import { projectOpenUiInitialVisibleText } from "./openuiProjector.ts";
import { buildFullOpenUiSystemPrompt, buildOpenUiCompactInstructions, getOpenUiReference } from "./openuiPrompt.ts";
import {
  SUCO_OPENUI_COMPONENT_NAMES,
  SUCO_OPENUI_COMPONENT_PROPS,
  SUCO_OPENUI_COMPONENT_SLOT_CONSTRAINTS,
  SUCO_OPENUI_FUNCTION_ARITY,
  SUCO_OPENUI_FUNCTION_NAMES,
  SUCO_OPENUI_SPEC,
} from "./openuiSpec.ts";

const CORE_BUILTIN_FUNCTIONS = new Set([
  "Count",
  "First",
  "Last",
  "Sum",
  "Avg",
  "Min",
  "Max",
  "Sort",
  "Filter",
  "Round",
  "Abs",
  "Floor",
  "Ceil",
  "Each",
  "Set",
  "Reset",
  "OpenUrl",
  "Action",
]);

function walkAst(node: ASTNode, visit: (n: ASTNode) => void): void {
  visit(node);
  switch (node.k) {
    case "Comp":
      for (const arg of node.args) walkAst(arg, visit);
      break;
    case "Arr":
      for (const el of node.els) walkAst(el, visit);
      break;
    case "Obj":
      for (const [, val] of node.entries) walkAst(val, visit);
      break;
    case "BinOp":
      walkAst(node.left, visit);
      walkAst(node.right, visit);
      break;
    case "UnaryOp":
      walkAst(node.operand, visit);
      break;
    case "Ternary":
      walkAst(node.cond, visit);
      walkAst(node.then, visit);
      walkAst(node.else, visit);
      break;
    case "Member":
      walkAst(node.obj, visit);
      break;
    case "Index":
      walkAst(node.obj, visit);
      walkAst(node.index, visit);
      break;
    case "Assign":
      walkAst(node.value, visit);
      break;
    default:
      break;
  }
}

function extractFences(markdown: string, language: string): string[] {
  const out: string[] = [];
  for (const seg of scanMarkdownFences(markdown)) {
    if (seg.kind === "fence" && seg.language?.toLowerCase() === language) {
      out.push(seg.body.join("\n"));
    }
  }
  return out;
}

describe("OpenUI prompt builder and Suco policy adapter", () => {
  test("compact OpenUI instructions stay within token budget, list only real Swift components, and omit legacy suco-ui flowcharts", () => {
    const compact = buildOpenUiCompactInstructions();
    const tokens = estimateTokens(compact);
    assert.ok(tokens <= 300, `OpenUI compact instructions exceed 300-token budget: ${tokens}`);
    assert.match(compact, /```openui\b/);
    assert.equal(compact.includes("suco-ui"), false);
    assert.equal(/\bflowchart\b/i.test(compact), false);
    assert.match(compact, /SubmitButton/);
    assert.match(compact, /FileRef/);
    assert.match(compact, /suco_ui_reference/);
    assert.equal(compact.includes("openui-lang"), false);

    // M7: Every component name listed on the Core line must exist in active Swift SucoOpenUILibrary.
    const coreLine = compact.split("\n").find((l) => l.startsWith("- Core:")) ?? "";
    const mentionedComponents = [...coreLine.matchAll(/`([A-Z][A-Za-z0-9]+)`/g)].map((m) => m[1]!);
    assert.ok(mentionedComponents.length >= 20);
    for (const comp of mentionedComponents) {
      assert.ok(SUCO_OPENUI_COMPONENT_NAMES.has(comp), `Core instructions mention nonexistent component: ${comp}`);
    }

    // Tool description and topic list expose OpenUI only (legacy v1 rollback removed).
    assert.ok(buildGenUiReferenceToolDescription().includes("`openui`"));
    assert.equal(buildGenUiReferenceToolDescription().includes("suco-ui"), false);
    assert.equal(/\bflowchart/i.test(buildGenUiReferenceToolDescription()), false);
    assert.equal(buildGenUiReferenceTopicDescription().includes("flowchart"), false);
    assert.equal((genUiReferenceTopics() as readonly string[]).includes("flowchart"), false);
  });

  test("full generated prompt and every OpenUI reference topic strip @ToAssistant, Image, Query/Mutation/@Run, legacy suco-ui, and no-markdown conflicts", () => {
    const docs: Array<{ name: string; text: string }> = [
      { name: "full", text: buildFullOpenUiSystemPrompt() },
      ...OPENUI_REFERENCE_TOPICS.map((topic) => ({
        name: `topic:${topic}`,
        text: getOpenUiReference(topic),
      })),
    ];

    for (const { name, text } of docs) {
      assert.ok(text.length > 200, `${name} should have substantive documentation`);
      assert.equal(text.includes("```openui-lang"), false, `${name} must not emit \`openui-lang\` fence tags`);
      assert.equal(text.includes("suco-ui"), false, `${name} must not mention legacy suco-ui`);
      assert.equal(
        /\bflowchart\b/i.test(text),
        false,
        `${name} must not document legacy flowchart in OpenUI reference`,
      );
      assert.equal(
        /ENTIRE response must be valid|no markdown, no explanations|Write ONLY openui/i.test(text),
        false,
        `${name} must not forbid Markdown`,
      );
      assert.equal(
        /Button\([^)]*@ToAssistant|equivalent to @ToAssistant|Available steps:[\s\S]*@ToAssistant/i.test(text),
        false,
        `${name} must not recommend @ToAssistant`,
      );
      assert.equal(/\bImage\s*\(/m.test(text), false, `${name} must not recommend Image(...)`);
      assert.equal(/\bQuery\s*\(|\bMutation\s*\(|@Run\s*\(/m.test(text), false, `${name} must not recommend tools`);
    }

    const layoutRef = getOpenUiReference("layout");
    assert.ok(layoutRef.includes("SubmitButton("));
    assert.ok(layoutRef.includes("FileRef("));
    assert.ok(layoutRef.includes("Col("));
    assert.ok(layoutRef.includes("Card("));

    const exprRef = getOpenUiReference("expressions");
    assert.ok(exprRef.includes("@Each("));
    assert.ok(exprRef.includes("@Filter("));
    assert.ok(exprRef.includes("@Format("));

    const canvasRef = getOpenUiReference("canvas");
    assert.ok(canvasRef.includes("Svg("));
    assert.ok(canvasRef.includes("SvgText("));
  });

  test("M7 / SF-3: every ```openui example validates strictly against real Swift spec schema, arities, enums, restricted slots, SubmitButton AST, and deterministic projection, with zero legacy suco-ui fences", () => {
    const sources: Array<{ name: string; text: string }> = [
      { name: "compact", text: buildOpenUiCompactInstructions() },
      ...OPENUI_REFERENCE_TOPICS.map((topic) => ({
        name: `topic:${topic}`,
        text: getOpenUiReference(topic),
      })),
    ];

    const schemaDefs = ((SUCO_OPENUI_SPEC.schema as { $defs?: Record<string, Record<string, unknown>> } | undefined)
      ?.$defs ?? {}) as Record<string, { properties?: Record<string, Record<string, unknown>>; required?: string[] }>;

    const collectAllowedEnums = (propSchema: unknown): Set<string> | null => {
      if (!propSchema || typeof propSchema !== "object") return null;
      const rec = propSchema as Record<string, unknown>;
      if (Array.isArray(rec.enum) && rec.enum.every((v) => typeof v === "string")) {
        return new Set(rec.enum as string[]);
      }
      if (Array.isArray(rec.anyOf) || Array.isArray(rec.oneOf)) {
        const branches = (rec.anyOf ?? rec.oneOf) as unknown[];
        const vals = new Set<string>();
        let allEnumOrNull = true;
        for (const b of branches) {
          if (!b || typeof b !== "object") {
            allEnumOrNull = false;
            break;
          }
          const br = b as Record<string, unknown>;
          if (br.type === "null") continue;
          const sub = collectAllowedEnums(br);
          if (!sub) {
            allEnumOrNull = false;
            break;
          }
          for (const s of sub) vals.add(s);
        }
        if (allEnumOrNull && vals.size > 0) return vals;
      }
      return null;
    };

    let openUiCount = 0;
    let sucoUiCount = 0;
    for (const { name, text } of sources) {
      for (const code of extractFences(text, "openui")) {
        openUiCount += 1;
        // SF-3: strictly parse without auto-close or duplicate tolerance.
        const parsed = parseOpenUiProgram(code, { strict: true });
        assert.equal(parsed.ok, true, `${name} openui example failed strict parse: ${!parsed.ok ? parsed.reason : ""}`);
        if (!parsed.ok) continue;

        for (const stmt of parsed.program.statements.values()) {
          walkAst(stmt.expr, (node) => {
            if (node.k !== "Comp") return;
            if (node.fn) {
              assert.ok(
                SUCO_OPENUI_FUNCTION_NAMES.has(node.name) || CORE_BUILTIN_FUNCTIONS.has(node.name),
                `${name} example calls unknown function @${node.name}`,
              );
              const arity = SUCO_OPENUI_FUNCTION_ARITY.get(node.name);
              if (arity) {
                assert.ok(
                  node.args.length >= arity.min && node.args.length <= arity.max,
                  `${name} example calls @${node.name} with ${node.args.length} args (expected ${arity.min}..${arity.max})`,
                );
              }
              return;
            }
            if (CORE_BUILTIN_FUNCTIONS.has(node.name)) {
              return;
            }
            assert.ok(
              SUCO_OPENUI_COMPONENT_NAMES.has(node.name),
              `${name} example calls unknown component ${node.name}`,
            );
            const propNames = SUCO_OPENUI_COMPONENT_PROPS.get(node.name) ?? [];
            assert.ok(
              node.args.length <= propNames.length,
              `${name} example passes ${node.args.length} args to ${node.name} (max ${propNames.length})`,
            );
            // SF-3: Check required props, static enum values, and restricted child component slots from Swift spec schema.
            const def = schemaDefs[node.name];
            const requiredProps = new Set(def?.required ?? []);
            const propSchemas = def?.properties ?? {};
            for (let idx = 0; idx < propNames.length; idx++) {
              const pName = propNames[idx]!;
              const arg: ASTNode | undefined = node.args[idx];
              if (requiredProps.has(pName)) {
                assert.ok(
                  arg !== undefined,
                  `${name}: ${node.name} missing required positional prop '${pName}' (#${idx})`,
                );
              }
              if (arg?.k === "Str") {
                const allowedEnums = collectAllowedEnums(propSchemas[pName]);
                if (allowedEnums) {
                  assert.ok(
                    allowedEnums.has(arg.v),
                    `${name}: ${node.name}.${pName} got invalid enum literal "${arg.v}" (allowed: ${[...allowedEnums].join(", ")})`,
                  );
                }
              }
            }
            const slotConstraints = SUCO_OPENUI_COMPONENT_SLOT_CONSTRAINTS.get(node.name);
            if (slotConstraints) {
              for (const [slotIdx, constraint] of slotConstraints) {
                if (constraint.kind !== "components") continue;
                const slotArg: ASTNode | undefined = node.args[slotIdx];
                const items: readonly ASTNode[] = slotArg?.k === "Arr" ? slotArg.els : slotArg ? [slotArg] : [];
                for (const item of items) {
                  if (item.k === "Comp" && !item.fn && SUCO_OPENUI_COMPONENT_NAMES.has(item.name)) {
                    assert.ok(
                      constraint.allowed.has(item.name),
                      `${name}: ${node.name} slot #${slotIdx} disallows child component ${item.name}`,
                    );
                  }
                }
              }
            }
            if (node.name === "Chart") {
              const seriesArg = node.args[3];
              assert.ok(
                seriesArg?.k === "Arr" && seriesArg.els.every((el) => el.k === "Str"),
                `${name}: Chart series must be string[]`,
              );
            }
            if (node.name === "Svg") {
              assert.equal(node.args[0]?.k, "Arr", `${name}: Svg arg 0 must be children array`);
              assert.equal(node.args[1]?.k, "Str", `${name}: Svg arg 1 must be viewBox string`);
            }
            if (node.name === "SvgText") {
              assert.ok(
                node.args[0]?.k === "Str" || node.args[0]?.k === "BinOp",
                `${name}: SvgText arg 0 must be text`,
              );
              assert.ok(node.args[1] !== undefined && node.args[2] !== undefined, `${name}: SvgText needs x, y`);
            }
          });
        }

        const auth = extractAuthorizedOpenUiSubmitActions(code);
        assert.equal(auth.ok, true, `${name} openui example failed SubmitButton AST validation`);
        const declaredSubmits = [...code.matchAll(/\bSubmitButton\s*\(/g)].length;
        assert.equal(
          auth.authorizedActionIds.size,
          declaredSubmits,
          `${name} openui example must authorize every declared SubmitButton`,
        );
        const projected = projectOpenUiInitialVisibleText(code);
        assert.ok(projected.trim().length > 5, `${name} openui example should project searchable text`);
      }

      assert.equal(extractFences(text, "suco-ui").length, 0, `${name} must not contain legacy suco-ui fences`);
    }

    // Domain content assertions across all generated prompt examples (SF-3).
    const compactProjected = projectOpenUiInitialVisibleText(
      extractFences(buildOpenUiCompactInstructions(), "openui")[0]!,
    );
    assert.ok(
      compactProjected.includes("Plan") && compactProjected.includes("Fast") && compactProjected.includes("Direct."),
    );
    const controlsProjected = projectOpenUiInitialVisibleText(
      extractFences(getOpenUiReference("controls"), "openui")[0]!,
    );
    assert.ok(controlsProjected.includes("Release Plan") && controlsProjected.includes("Confirm Standard"));
    const chartProjected = projectOpenUiInitialVisibleText(extractFences(getOpenUiReference("charts"), "openui")[0]!);
    assert.ok(
      chartProjected.includes("requests") && chartProjected.includes("Q1 US") && chartProjected.includes("Q2 EU"),
    );
    const svgProjected = projectOpenUiInitialVisibleText(extractFences(getOpenUiReference("canvas"), "openui")[0]!);
    assert.ok(
      svgProjected.includes("Interactive right triangle diagram") &&
        svgProjected.includes("a = 160") &&
        svgProjected.includes("c = 188.7"),
    );
    const examplesOpenUi = extractFences(getOpenUiReference("examples"), "openui");
    assert.equal(examplesOpenUi.length, 3);
    assert.ok(projectOpenUiInitialVisibleText(examplesOpenUi[0]!).includes("Weekend Market Roster"));
    assert.ok(projectOpenUiInitialVisibleText(examplesOpenUi[1]!).includes("Amdahl's Law Speedup Simulator"));
    assert.ok(projectOpenUiInitialVisibleText(examplesOpenUi[2]!).includes("Persistence Strategy"));

    assert.ok(openUiCount >= 6, `expected >= 6 OpenUI examples verified, got ${openUiCount}`);
    assert.equal(sucoUiCount, 0);
  });
});
