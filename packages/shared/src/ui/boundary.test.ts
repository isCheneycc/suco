import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

const uiDir = path.dirname(fileURLToPath(import.meta.url));
const sharedSrcDir = path.dirname(uiDir);

function listUiRuntimeFiles(): string[] {
  return fs
    .readdirSync(uiDir)
    .filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts"))
    .toSorted()
    .map((name) => path.join(uiDir, name));
}

/** Strips JS/TS `//` line comments and `/* ... *\/` block comments while preserving string/regex tokens cleanly. */
function stripComments(source: string): string {
  let out = "";
  let i = 0;
  const len = source.length;
  let quote: number | null = null;
  while (i < len) {
    const ch = source.charCodeAt(i);
    if (quote !== null) {
      out += source[i];
      if (ch === 0x5c /* \ */ && i + 1 < len) {
        out += source[i + 1];
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (ch === 0x22 /* " */ || ch === 0x27 /* ' */ || ch === 0x60 /* ` */) {
      quote = ch;
      out += source[i];
      i += 1;
      continue;
    }
    if (ch === 0x2f /* / */ && i + 1 < len) {
      const next = source.charCodeAt(i + 1);
      if (next === 0x2f /* // */) {
        i += 2;
        while (i < len && source.charCodeAt(i) !== 0x0a) i += 1;
        continue;
      }
      if (next === 0x2a /* /* */) {
        i += 2;
        while (i + 1 < len && !(source.charCodeAt(i) === 0x2a && source.charCodeAt(i + 1) === 0x2f)) {
          if (source.charCodeAt(i) === 0x0a) out += "\n";
          i += 1;
        }
        i += 2;
        continue;
      }
    }
    out += source[i];
    i += 1;
  }
  return out;
}

interface ParsedImportEdge {
  readonly specifier: string;
  readonly runtime: boolean;
}

/** Extracts static `import "..."`, `import ... from "..."`, and `export ... from "..."` specifiers. */
function parseModuleSpecifiers(codeWithoutComments: string): ParsedImportEdge[] {
  const edges: ParsedImportEdge[] = [];
  const stmtRe =
    /(?:^|\n)\s*import\s+["']([^"']+)["']\s*;|(?:^|\n)\s*(import|export)\s+(type\s+)?([^;]*?)\s+from\s+["']([^"']+)["']\s*;/g;

  for (const match of codeWithoutComments.matchAll(stmtRe)) {
    if (match[1]) {
      edges.push({ specifier: match[1], runtime: true });
      continue;
    }
    const isTopLevelTypeOnly = Boolean(match[3]);
    const specifier = match[5]!;
    edges.push({ specifier, runtime: !isTopLevelTypeOnly });
  }
  return edges;
}

function findCycle(graph: ReadonlyMap<string, readonly string[]>): string[] | null {
  const state = new Map<string, 0 | 1 | 2>();
  const stack: string[] = [];

  const dfs = (node: string): string[] | null => {
    state.set(node, 1);
    stack.push(node);
    for (const next of graph.get(node) ?? []) {
      const st = state.get(next) ?? 0;
      if (st === 1) {
        const idx = stack.indexOf(next);
        return [...stack.slice(idx), next];
      }
      if (st === 0) {
        const found = dfs(next);
        if (found) return found;
      }
    }
    stack.pop();
    state.set(node, 2);
    return null;
  };

  for (const node of graph.keys()) {
    if ((state.get(node) ?? 0) === 0) {
      const found = dfs(node);
      if (found) return found;
    }
  }
  return null;
}

describe("ui modular boundary guard (Stage 5 retired legacy runtime)", () => {
  test("packages/shared/src/ui/*.ts contains only pure surviving modules with 0 cycles and 0 retired legacy runtime files", () => {
    const uiFiles = listUiRuntimeFiles();
    assert.deepEqual(
      uiFiles.map((f) => path.basename(f)),
      ["color.ts", "fence.ts", "search.ts", "types.ts"],
    );

    const topLevelSharedFiles = fs
      .readdirSync(sharedSrcDir)
      .filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts"))
      .toSorted()
      .map((name) => path.join(sharedSrcDir, name));

    for (const retired of ["uiBlockCompiler.ts", "uiExpression.ts"]) {
      assert.equal(
        fs.existsSync(path.join(sharedSrcDir, retired)),
        false,
        `retired legacy runtime file should be removed: ${retired}`,
      );
    }

    const allFiles = [...topLevelSharedFiles, ...uiFiles];
    const trackedSet = new Set(allFiles);
    const uiScopedSet = new Set(uiFiles);
    const runtimeGraph = new Map<string, string[]>();
    const fullGraph = new Map<string, string[]>();

    const colorFile = path.join(uiDir, "color.ts");
    const typesFile = path.join(uiDir, "types.ts");
    const boundedJsonFile = path.join(sharedSrcDir, "boundedJson.ts");

    for (const file of allFiles) {
      const code = stripComments(fs.readFileSync(file, "utf8"));
      const edges = parseModuleSpecifiers(code);
      if (file === colorFile || file === typesFile || file === boundedJsonFile) {
        assert.deepEqual(edges, [], `${path.relative(sharedSrcDir, file)} must remain a pure zero-import leaf module`);
      } else if (uiScopedSet.has(file)) {
        assert.ok(
          edges.length > 0,
          `${path.relative(sharedSrcDir, file)} should have parsed module imports/re-exports`,
        );
      }
      const runtimeTargets: string[] = [];
      const fullTargets: string[] = [];

      for (const edge of edges) {
        if (uiScopedSet.has(file)) {
          assert.ok(
            edge.specifier.startsWith(".") && edge.specifier.endsWith(".ts"),
            `${path.relative(sharedSrcDir, file)} must only use relative .ts imports, found "${edge.specifier}"`,
          );
        }
        if (!edge.specifier.startsWith(".")) continue;
        const resolved = path.resolve(path.dirname(file), edge.specifier);
        if (trackedSet.has(resolved)) {
          fullTargets.push(resolved);
          if (edge.runtime) runtimeTargets.push(resolved);
        }
      }

      runtimeGraph.set(file, runtimeTargets);
      fullGraph.set(file, fullTargets);
    }

    const runtimeCycle = findCycle(runtimeGraph);
    assert.equal(
      runtimeCycle,
      null,
      `Found runtime circular dependency: ${runtimeCycle?.map((f) => path.relative(sharedSrcDir, f)).join(" -> ")}`,
    );

    const fullCycle = findCycle(fullGraph);
    assert.equal(
      fullCycle,
      null,
      `Found static circular dependency: ${fullCycle?.map((f) => path.relative(sharedSrcDir, f)).join(" -> ")}`,
    );
  });

  test("packages/shared/src/ui/*.ts, boundedJson.ts, staticFlowchart.ts, and legacyUiReadOnly.ts forbid node: imports, eval(, and new Function", () => {
    const allFiles = [
      ...listUiRuntimeFiles(),
      path.join(sharedSrcDir, "boundedJson.ts"),
      path.join(sharedSrcDir, "staticFlowchart.ts"),
      path.join(sharedSrcDir, "legacyUiReadOnly.ts"),
    ];
    for (const file of allFiles) {
      const rel = path.relative(sharedSrcDir, file);
      const raw = fs.readFileSync(file, "utf8");
      const code = stripComments(raw);

      for (const text of [raw, code]) {
        assert.equal(/["']node:[^"']*["']/.test(text), false, `${rel} must not reference node: imports`);
        assert.equal(/\beval\s*\(/.test(text), false, `${rel} must not call eval(`);
        assert.equal(/\bnew\s+Function\b/.test(text), false, `${rel} must not use new Function`);
      }
      assert.equal(/\bimport\s*\(/.test(code), false, `${rel} must not use dynamic import()`);
    }
  });

  test("@suco/shared does not re-export retired legacy compiler, evaluator, or precompile helpers", async () => {
    const mod = await import("../index.ts");
    for (const retiredExport of [
      "compileUiBlock",
      "compilePartialUiBlock",
      "precompileAssistantUiBlocks",
      "precompileStreamingAssistantUiBlocks",
      "repairPartialUiJson",
      "evaluateUiDocumentRender",
      "evaluateUiCondition",
      "extractUiBlockSearchText",
      "isValidPrecompiledUiEntry",
      "parseUiExpression",
      "evaluateUiExpression",
      "validateSvgPathData",
      "checkUiChartPlotable",
      "snapSliderValue",
    ]) {
      assert.equal(retiredExport in mod, false, `@suco/shared must not export retired helper ${retiredExport}`);
    }
    for (const keptExport of [
      "scanMarkdownFences",
      "scanMarkdownWithNativeUiCandidates",
      "scanNativeUiCandidateFences",
      "countNativeUiCandidateFences",
      "isCandidateFenceWithinSharedBudget",
      "planStructuredContentBlocks",
      "fingerprintOpenUiFenceBody",
      "parseOpenUiFenceVersion",
      "projectAssistantSearchText",
      "parseLegacyStaticFlowchart",
      "parseLegacyStaticFlowchartSpec",
      "readLegacyUiBlock",
      "readLegacyUiSummary",
      "projectLegacyUiSearchText",
      "formatLegacyUiRawSource",
      "layoutUiFlowchart",
      "normalizeUiColorValue",
    ]) {
      assert.equal(keptExport in mod, true, `@suco/shared must keep exporting ${keptExport}`);
    }
  });
});
