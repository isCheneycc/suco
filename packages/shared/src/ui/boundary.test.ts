import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

const uiDir = path.dirname(fileURLToPath(import.meta.url));
const sharedSrcDir = path.dirname(uiDir);
const barrelPath = path.join(sharedSrcDir, "uiBlockCompiler.ts");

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
  // Match side-effect `import "x";` first and forbid `;` inside clauses so statements never swallow earlier lines.
  const stmtRe =
    /(?:^|\n)\s*import\s+["']([^"']+)["']\s*;|(?:^|\n)\s*(import|export)\s+(type\s+)?([^;]*?)\s+from\s+["']([^"']+)["']\s*;/g;

  for (const match of codeWithoutComments.matchAll(stmtRe)) {
    if (match[1]) {
      edges.push({ specifier: match[1], runtime: true });
      continue;
    }
    const isTopLevelTypeOnly = Boolean(match[3]);
    const specifier = match[5]!;
    // Under Node type-stripping, only declaration-level `import type` / `export type` is erased completely;
    // inline `import { type Foo } from "..."` still executes module loading at runtime.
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

describe("ui modular boundary guard", () => {
  test("packages/shared/src/ui/*.ts and uiBlockCompiler.ts have 0 runtime cycles and 0 full-graph cycles", () => {
    const uiFiles = listUiRuntimeFiles();
    assert.deepEqual(
      uiFiles.map((f) => path.basename(f)),
      [
        "canvas.ts",
        "color.ts",
        "compile.ts",
        "eval.ts",
        "fence.ts",
        "primitives.ts",
        "search.ts",
        "streaming.ts",
        "types.ts",
      ],
    );

    const topLevelSharedFiles = fs
      .readdirSync(sharedSrcDir)
      .filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts"))
      .toSorted()
      .map((name) => path.join(sharedSrcDir, name));
    const allFiles = [...topLevelSharedFiles, ...uiFiles];
    const trackedSet = new Set(allFiles);
    const uiScopedSet = new Set([barrelPath, ...uiFiles]);
    const runtimeGraph = new Map<string, string[]>();
    const fullGraph = new Map<string, string[]>();

    const colorFile = path.join(uiDir, "color.ts");
    for (const file of allFiles) {
      const code = stripComments(fs.readFileSync(file, "utf8"));
      const edges = parseModuleSpecifiers(code);
      if (file === colorFile) {
        assert.deepEqual(edges, [], "ui/color.ts must remain a pure zero-import leaf module");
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

    // types.ts must remain pure type-only imports with zero runtime edges.
    const typesFile = path.join(uiDir, "types.ts");
    const typesEdges = parseModuleSpecifiers(stripComments(fs.readFileSync(typesFile, "utf8")));
    assert.deepEqual(
      typesEdges.filter((e) => e.runtime),
      [],
      "ui/types.ts must not contain runtime imports",
    );
  });

  test("packages/shared/src/ui/*.ts and uiBlockCompiler.ts forbid node: imports, eval(, and new Function", () => {
    const allFiles = [barrelPath, ...listUiRuntimeFiles()];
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

  test("uiBlockCompiler.ts barrel preserves the exact public runtime export surface", async () => {
    const mod = await import("../uiBlockCompiler.ts");
    const actual = Object.keys(mod).toSorted();
    const expected = [
      "MAX_MARKDOWN_CONTAINER_DEPTH",
      "UI_BLOCK_CHART_MAX_ABS",
      "UI_BLOCK_CHART_MIN_NONZERO_ABS",
      "UI_BLOCK_MAX_BUTTON_PAYLOAD_KEYS",
      "UI_BLOCK_MAX_BUTTON_UPDATES",
      "UI_BLOCK_MAX_CANVASES",
      "UI_BLOCK_MAX_CHART_POINTS",
      "UI_BLOCK_MAX_CHART_SERIES",
      "UI_BLOCK_MAX_COMPILED_TEMPLATES",
      "UI_BLOCK_MAX_COMPUTED_KEYS",
      "UI_BLOCK_MAX_DEPTH",
      "UI_BLOCK_MAX_FILE_REF_LINE",
      "UI_BLOCK_MAX_FILE_REF_PATH_LEN",
      "UI_BLOCK_MAX_FLOWCHARTS",
      "UI_BLOCK_MAX_INTERPOLATED_STRING_LEN",
      "UI_BLOCK_MAX_NATIVE_BLOCKS_PER_MESSAGE",
      "UI_BLOCK_MAX_NODES",
      "UI_BLOCK_MAX_RADAR_AXES",
      "UI_BLOCK_MAX_RADAR_SERIES",
      "UI_BLOCK_MAX_RADIO_OPTIONS",
      "UI_BLOCK_MAX_RAW_BYTES",
      "UI_BLOCK_MAX_SANKEY_LINKS",
      "UI_BLOCK_MAX_SANKEY_NODES",
      "UI_BLOCK_MAX_SEARCH_TEXT_CHARS",
      "UI_BLOCK_MAX_STATE_KEYS",
      "UI_BLOCK_MAX_TABLE_COLS",
      "UI_BLOCK_MAX_TABLE_ROWS",
      "UI_BLOCK_MAX_TASK_LIST_ITEMS",
      "UI_BLOCK_MAX_TEMPLATE_PARTS",
      "UI_BLOCK_MAX_TOTAL_CHART_POINTS",
      "UI_BLOCK_MAX_TOTAL_FLOWCHART_EDGES",
      "UI_BLOCK_MAX_TOTAL_FLOWCHART_NODES",
      "UI_BLOCK_MAX_TOTAL_INTERPOLATED_CHARS",
      "UI_BLOCK_MAX_TOTAL_TABLE_CELLS",
      "UI_BLOCK_MAX_TREEMAP_ITEMS",
      "UI_BLOCK_MIN_RADAR_AXES",
      "UI_BLOCK_MIN_SANKEY_LINKS",
      "UI_BLOCK_MIN_SANKEY_NODES",
      "UI_BLOCK_SLIDER_MAX_ABS",
      "UI_BLOCK_SLIDER_MAX_STEPS",
      "UI_CANVAS_MAX_COORD",
      "UI_CANVAS_MAX_DASH_SEGMENTS",
      "UI_CANVAS_MAX_HEIGHT",
      "UI_CANVAS_MAX_PATH_COMMANDS",
      "UI_CANVAS_MAX_PATH_LENGTH",
      "UI_CANVAS_MAX_POLY_POINTS",
      "UI_CANVAS_MAX_PRIMITIVES",
      "UI_CANVAS_MAX_TOTAL_PRIMITIVES",
      "UI_CANVAS_MAX_WIDTH",
      "UI_CANVAS_MIN_HEIGHT",
      "UI_CANVAS_MIN_WIDTH",
      "UI_COLOR_TOKEN_KEYS",
      "UI_INTERACTIVE_MIN_EFFECTIVE_OPACITY",
      "UI_STYLE_MAX_GRADIENT_STOPS",
      "UI_STYLE_MAX_HEIGHT",
      "UI_STYLE_MAX_MIN_HEIGHT",
      "UI_STYLE_MAX_WIDTH",
      "checkUiChartPlotable",
      "compilePartialUiBlock",
      "compileUiBlock",
      "compileUiTemplate",
      "computeUiPercent",
      "countUiChartSeriesPoints",
      "cssColorToHex",
      "estimateCompiledUiBlockBytes",
      "estimateUiBlockBytes",
      "evaluateUiButtonUpdates",
      "evaluateUiCondition",
      "evaluateUiDocumentRender",
      "evaluateUiDocumentScope",
      "evaluateUiSnapshotCondition",
      "evaluateUiTemplate",
      "extractRawUiBlockFallbackText",
      "extractUiBlockSearchText",
      "filterUiChartData",
      "fingerprintUiBlockEnvelope",
      "fingerprintUiFenceBody",
      "formatHslCss",
      "formatRgbCss",
      "formatUiButtonSubmitMessage",
      "formatUiButtonSubmitMessageStrict",
      "formatUiDefaultPercent",
      "hexWithAlpha",
      "hslToRgb",
      "interpolateUiTemplate",
      "isSafeChartNumber",
      "isSafeUiKey",
      "isUiColorToken",
      "isValidPrecompiledUiEntry",
      "isValidUiBackgroundValue",
      "isValidUiColorValue",
      "normalizeUiBackgroundValue",
      "normalizeUiColorValue",
      "parseCssColorToRgba",
      "precompileAssistantUiBlocks",
      "precompileStreamingAssistantUiBlocks",
      "projectAssistantSearchText",
      "repairPartialUiJson",
      "resolveUiColorSpec",
      "resolveUiNumericValue",
      "scanMarkdownFences",
      "snapSliderValue",
      "toHexByte",
      "validateSvgPathData",
    ];
    assert.deepEqual(actual, expected);
  });
});
