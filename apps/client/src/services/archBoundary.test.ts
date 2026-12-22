// Architectural boundary and runtime dependency-cycle guard for `apps/client/src/`.
// Enforces:
// 1. 0 imports (value, type, or `import("...")` type query) from `stores/` into `features/` or `layouts/`.
// 2. 0 imports (value, type, or `import("...")` type query) from `platform/` into `features/` or `layouts/`.
// 3. 0 runtime circular dependency SCCs across all non-test `.ts`/`.tsx` files in `apps/client/src/`.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

const SRC_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export interface ModuleEdge {
  readonly specifier: string;
  readonly typeOnly: boolean;
}

type Token =
  | { readonly kind: "ident"; readonly value: string }
  | { readonly kind: "string"; readonly value: string }
  | { readonly kind: "punct"; readonly value: string }
  | { readonly kind: "template" };

const REGEX_PRECEDING_PUNCT = new Set([
  "(",
  "[",
  "{",
  ",",
  ";",
  ":",
  "?",
  "=",
  "!",
  "&",
  "|",
  "^",
  "~",
  "+",
  "-",
  "*",
  "%",
  "=>",
]);

const REGEX_PRECEDING_KEYWORDS = new Set([
  "return",
  "throw",
  "case",
  "in",
  "of",
  "typeof",
  "void",
  "delete",
  "yield",
  "await",
  "new",
  "else",
  "do",
]);

function canStartRegex(prev: Token | null): boolean {
  if (prev === null) return true;
  if (prev.kind === "punct") return REGEX_PRECEDING_PUNCT.has(prev.value);
  if (prev.kind === "ident") return REGEX_PRECEDING_KEYWORDS.has(prev.value);
  return false;
}

/**
 * Single-pass zero-dependency TS/TSX lexical scanner recognizing single/double-quoted strings, multi-line template
 * literals (with arbitrarily nested `${...}` expressions), `//` and `/* *\/` comments, and regex literals.
 */
function tokenizeSource(source: string): Token[] {
  const tokens: Token[] = [];
  const len = source.length;
  const templateBraceDepths: number[] = [];
  let braceDepth = 0;
  let i = 0;

  const emit = (tok: Token) => {
    tokens.push(tok);
  };

  const scanTemplateTail = () => {
    while (i < len) {
      const ch = source[i]!;
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === "`") {
        i++;
        emit({ kind: "template" });
        return;
      }
      if (ch === "$" && source[i + 1] === "{") {
        templateBraceDepths.push(braceDepth);
        braceDepth++;
        i += 2;
        emit({ kind: "template" });
        return;
      }
      i++;
    }
    emit({ kind: "template" });
  };

  while (i < len) {
    const ch = source[i]!;

    // Whitespace
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      i++;
      continue;
    }

    // Comments and regex / division
    if (ch === "/") {
      const next = source[i + 1];
      if (next === "/") {
        i += 2;
        while (i < len && source[i] !== "\n") i++;
        continue;
      }
      if (next === "*") {
        i += 2;
        while (i < len && !(source[i] === "*" && source[i + 1] === "/")) i++;
        if (i < len) i += 2;
        continue;
      }
      if (canStartRegex(tokens.at(-1) ?? null)) {
        i++;
        let inClass = false;
        while (i < len && source[i] !== "\n") {
          const rc = source[i]!;
          if (rc === "\\") {
            i += 2;
            continue;
          }
          if (rc === "[") {
            inClass = true;
            i++;
            continue;
          }
          if (rc === "]") {
            inClass = false;
            i++;
            continue;
          }
          if (rc === "/" && !inClass) {
            i++;
            while (i < len && /[A-Za-z]/.test(source[i]!)) i++;
            break;
          }
          i++;
        }
        emit({ kind: "punct", value: "regex" });
        continue;
      }
      i++;
      emit({ kind: "punct", value: "/" });
      continue;
    }

    // Single- or double-quoted string literal (stops at unescaped newline so JSX text apostrophes never bleed across lines)
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i++;
      let out = "";
      while (i < len && source[i] !== quote && source[i] !== "\n") {
        if (source[i] === "\\" && i + 1 < len) {
          if (source[i + 1] === "\r" && source[i + 2] === "\n") {
            i += 3;
          } else if (source[i + 1] === "\n") {
            i += 2;
          } else {
            out += source[i + 1]!;
            i += 2;
          }
        } else {
          out += source[i]!;
          i++;
        }
      }
      if (i < len && source[i] === quote) i++;
      emit({ kind: "string", value: out });
      continue;
    }

    // Template literal (may span multiple lines and contain nested `${...}` expressions)
    if (ch === "`") {
      i++;
      scanTemplateTail();
      continue;
    }

    // Identifier / keyword
    if (/[A-Za-z_$]/.test(ch)) {
      const start = i;
      i++;
      while (i < len && /[A-Za-z0-9_$]/.test(source[i]!)) i++;
      emit({ kind: "ident", value: source.slice(start, i) });
      continue;
    }

    // Arrow `=>`
    if (ch === "=" && source[i + 1] === ">") {
      i += 2;
      emit({ kind: "punct", value: "=>" });
      continue;
    }

    // Braces (with template interpolation resume)
    if (ch === "{") {
      braceDepth++;
      i++;
      emit({ kind: "punct", value: "{" });
      continue;
    }
    if (ch === "}") {
      i++;
      if (braceDepth > 0) braceDepth--;
      if (templateBraceDepths.length > 0 && templateBraceDepths.at(-1) === braceDepth) {
        templateBraceDepths.pop();
        scanTemplateTail();
      } else {
        emit({ kind: "punct", value: "}" });
      }
      continue;
    }

    i++;
    emit({ kind: "punct", value: ch });
  }

  return tokens;
}

function isBracedClauseAllTypeOnly(
  tokens: readonly Token[],
  openBraceIndex: number,
): { allType: boolean; end: number } {
  const groups: Token[][] = [];
  let current: Token[] = [];
  let idx = openBraceIndex + 1;
  while (idx < tokens.length) {
    const tok = tokens[idx]!;
    if (tok.kind === "punct" && tok.value === "}") {
      if (current.length > 0) groups.push(current);
      break;
    }
    if (tok.kind === "punct" && tok.value === ",") {
      if (current.length > 0) groups.push(current);
      current = [];
      idx++;
      continue;
    }
    current.push(tok);
    idx++;
  }
  const allType =
    groups.length > 0 &&
    groups.every((group) => {
      const first = group[0];
      const second = group[1];
      if (!first || first.kind !== "ident" || first.value !== "type") return false;
      if (!second || second.kind !== "ident") return false;
      // `import { type as Foo }` imports a runtime value named `type`; `import { type A as B }` has 4 tokens.
      if (second.value === "as" && group.length === 3) return false;
      return true;
    });
  return { allType, end: idx };
}

function readFromSpecifier(tokens: readonly Token[], index: number): { specifier: string; end: number } | null {
  const fromTok = tokens[index];
  const specTok = tokens[index + 1];
  if (fromTok?.kind === "ident" && fromTok.value === "from" && specTok?.kind === "string") {
    return { specifier: specTok.value, end: index + 1 };
  }
  return null;
}

/**
 * Extracts static ES `import` declarations, `export ... from` re-exports, and `import("...")` type queries
 * from TS/TSX source, distinguishing type-only edges from runtime value edges.
 */
export function extractModuleEdges(source: string): ModuleEdge[] {
  const tokens = tokenizeSource(source);
  const edges: ModuleEdge[] = [];
  let braceDepth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    const prev = i > 0 ? tokens[i - 1]! : null;
    const afterDot = prev?.kind === "punct" && prev.value === ".";

    // Track nesting depths for top-level statement detection.
    if (tok.kind === "punct") {
      if (tok.value === "{") braceDepth++;
      else if (tok.value === "}" && braceDepth > 0) braceDepth--;
      else if (tok.value === "(") parenDepth++;
      else if (tok.value === ")" && parenDepth > 0) parenDepth--;
      else if (tok.value === "[") bracketDepth++;
      else if (tok.value === "]" && bracketDepth > 0) bracketDepth--;
      continue;
    }

    if (tok.kind !== "ident" || afterDot) continue;

    // `import("...")` type query (recorded as type-only so layering checks catch it without polluting runtime SCCs).
    if (tok.value === "import") {
      const openParen = tokens[i + 1];
      const arg = tokens[i + 2];
      const closeOrComma = tokens[i + 3];
      if (
        openParen?.kind === "punct" &&
        openParen.value === "(" &&
        arg?.kind === "string" &&
        closeOrComma?.kind === "punct" &&
        (closeOrComma.value === ")" || closeOrComma.value === ",")
      ) {
        edges.push({ specifier: arg.value, typeOnly: true });
        i += 2;
        continue;
      }
    }

    // Static `import` / `export ... from` declarations only appear at top-level nesting depth 0.
    if (braceDepth !== 0 || parenDepth !== 0 || bracketDepth !== 0) continue;

    if (tok.value === "import") {
      const first = tokens[i + 1];
      if (!first) continue;
      // `import.meta`
      if (first.kind === "punct" && first.value === ".") continue;
      // Side-effect import: `import "./side-effect.ts";`
      if (first.kind === "string") {
        edges.push({ specifier: first.value, typeOnly: false });
        i += 1;
        continue;
      }

      let cursor = i + 1;
      let typeOnly = false;
      const candidate = tokens[cursor];

      // `import type ... from "..."` (guard against default import literally named `type`: `import type from "..."`)
      if (candidate?.kind === "ident" && candidate.value === "type") {
        const peek = tokens[cursor + 1];
        if (
          peek &&
          !(peek.kind === "ident" && peek.value === "from") &&
          !(peek.kind === "punct" && (peek.value === "," || peek.value === ";"))
        ) {
          typeOnly = true;
          cursor++;
        }
      }

      const clauseStart = tokens[cursor];
      if (!clauseStart) continue;

      if (clauseStart.kind === "punct" && clauseStart.value === "*") {
        // `import * as ns from "..."`
        cursor++;
        const asTok = tokens[cursor];
        if (asTok?.kind === "ident" && asTok.value === "as") cursor += 2;
        const from = readFromSpecifier(tokens, cursor);
        if (from) {
          edges.push({ specifier: from.specifier, typeOnly });
          i = from.end;
        }
        continue;
      }

      if (clauseStart.kind === "punct" && clauseStart.value === "{") {
        const braced = isBracedClauseAllTypeOnly(tokens, cursor);
        const from = readFromSpecifier(tokens, braced.end + 1);
        if (from) {
          edges.push({ specifier: from.specifier, typeOnly: typeOnly || braced.allType });
          i = from.end;
        }
        continue;
      }

      if (clauseStart.kind === "ident") {
        // Default import, optionally followed by `, { ... }` or `, * as ns`.
        cursor++;
        const afterDefault = tokens[cursor];
        if (afterDefault?.kind === "punct" && afterDefault.value === ",") {
          cursor++;
          const afterComma = tokens[cursor];
          if (afterComma?.kind === "punct" && afterComma.value === "{") {
            cursor = isBracedClauseAllTypeOnly(tokens, cursor).end + 1;
          } else if (afterComma?.kind === "punct" && afterComma.value === "*") {
            cursor++;
            const asTok = tokens[cursor];
            if (asTok?.kind === "ident" && asTok.value === "as") cursor += 2;
          }
        }
        const from = readFromSpecifier(tokens, cursor);
        if (from) {
          edges.push({ specifier: from.specifier, typeOnly });
          i = from.end;
        }
      }
      continue;
    }

    if (tok.value === "export") {
      let cursor = i + 1;
      let typeOnly = false;
      const first = tokens[cursor];
      if (!first) continue;

      if (first.kind === "ident" && first.value === "type") {
        const peek = tokens[cursor + 1];
        if (peek?.kind === "punct" && (peek.value === "{" || peek.value === "*")) {
          typeOnly = true;
          cursor++;
        } else {
          // Local `export type Foo = ...`
          continue;
        }
      }

      const clauseStart = tokens[cursor];
      if (!clauseStart) continue;

      if (clauseStart.kind === "punct" && clauseStart.value === "*") {
        cursor++;
        const asTok = tokens[cursor];
        if (asTok?.kind === "ident" && asTok.value === "as") cursor += 2;
        const from = readFromSpecifier(tokens, cursor);
        if (from) {
          edges.push({ specifier: from.specifier, typeOnly });
          i = from.end;
        }
        continue;
      }

      if (clauseStart.kind === "punct" && clauseStart.value === "{") {
        const braced = isBracedClauseAllTypeOnly(tokens, cursor);
        const from = readFromSpecifier(tokens, braced.end + 1);
        if (from) {
          edges.push({ specifier: from.specifier, typeOnly: typeOnly || braced.allType });
          i = from.end;
        }
      }
    }
  }

  return edges;
}

/** Tarjan's strongly connected components algorithm returning all cyclic SCCs (size > 1, or self-loop). */
export function findCyclicSccs(graph: ReadonlyMap<string, readonly string[]>): string[][] {
  let nextIndex = 0;
  const indices = new Map<string, number>();
  const lowlink = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const sccs: string[][] = [];

  const strongConnect = (v: string) => {
    indices.set(v, nextIndex);
    lowlink.set(v, nextIndex);
    nextIndex++;
    stack.push(v);
    onStack.add(v);

    for (const w of graph.get(v) ?? []) {
      if (!indices.has(w)) {
        strongConnect(w);
        lowlink.set(v, Math.min(lowlink.get(v)!, lowlink.get(w)!));
      } else if (onStack.has(w)) {
        lowlink.set(v, Math.min(lowlink.get(v)!, indices.get(w)!));
      }
    }

    if (lowlink.get(v) === indices.get(v)) {
      const component: string[] = [];
      while (true) {
        const w = stack.pop()!;
        onStack.delete(w);
        component.push(w);
        if (w === v) break;
      }
      if (component.length > 1) {
        sccs.push(component.toSorted());
      } else if (component.length === 1 && (graph.get(v) ?? []).includes(v)) {
        sccs.push(component);
      }
    }
  };

  for (const node of graph.keys()) {
    if (!indices.has(node)) strongConnect(node);
  }
  return sccs;
}

/** Finds a concrete directed cycle path inside an SCC for readable failure diagnostics. */
export function formatCyclePath(scc: readonly string[], graph: ReadonlyMap<string, readonly string[]>): string {
  const members = new Set(scc);
  const start = scc[0]!;
  const visited = new Set<string>();
  const parent = new Map<string, string>();
  const queue: string[] = [];

  for (const next of graph.get(start) ?? []) {
    if (!members.has(next)) continue;
    if (next === start) return `${start} -> ${start}`;
    visited.add(next);
    parent.set(next, start);
    queue.push(next);
  }

  while (queue.length > 0) {
    const curr = queue.shift()!;
    for (const next of graph.get(curr) ?? []) {
      if (!members.has(next)) continue;
      if (next === start) {
        const path = [start];
        let node: string | undefined = curr;
        while (node && node !== start) {
          path.push(node);
          node = parent.get(node);
        }
        path.push(start);
        return path.toReversed().join(" -> ");
      }
      if (!visited.has(next)) {
        visited.add(next);
        parent.set(next, curr);
        queue.push(next);
      }
    }
  }
  return scc.join(" <-> ");
}

function collectRuntimeFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) collectRuntimeFiles(full, out);
    else if (/\.(ts|tsx)$/.test(entry.name) && !entry.name.endsWith(".test.ts") && entry.name !== "testFixtures.ts") {
      out.push(full);
    }
  }
  return out;
}

function buildClientDependencyGraphs() {
  const files = collectRuntimeFiles(SRC_ROOT);
  const fileSet = new Set(files);
  const allEdges = new Map<string, { to: string; typeOnly: boolean }[]>();
  const runtimeEdges = new Map<string, string[]>();

  for (const file of files) {
    const rel = relative(SRC_ROOT, file).replaceAll("\\", "/");
    const parsed = extractModuleEdges(readFileSync(file, "utf8"));
    const allTargets: { to: string; typeOnly: boolean }[] = [];
    const runtimeTargets = new Set<string>();

    for (const edge of parsed) {
      if (!edge.specifier.startsWith(".")) continue;
      const resolved = resolve(dirname(file), edge.specifier);
      if (!fileSet.has(resolved)) continue;
      const targetRel = relative(SRC_ROOT, resolved).replaceAll("\\", "/");
      allTargets.push({ to: targetRel, typeOnly: edge.typeOnly });
      if (!edge.typeOnly) runtimeTargets.add(targetRel);
    }

    allEdges.set(rel, allTargets);
    runtimeEdges.set(rel, [...runtimeTargets].toSorted());
  }

  return { allEdges, runtimeEdges };
}

describe("archBoundary parser and Tarjan helpers", () => {
  test("distinguishes type-only imports/exports from runtime imports", () => {
    const sample = `
      // import fake from "./comment.ts";
      /*
        import alsoFake from "./blockComment.ts";
      */
      import type { A } from "./typeImport.ts";
      import { type B, type C as D } from "./inlineTypeImport.ts";
      import { type E, realVal } from "./mixedImport.ts";
      import DefaultVal, { type F } from "./defaultAndType.ts";
      import "./sideEffect.ts";
      export type { G } from "./typeReExport.ts";
      export { type H } from "./inlineTypeReExport.ts";
      export { realExport } from "./valueReExport.ts";
      export type Local = { x: number };
      const jsx = <Text>don't break</Text>;
    `;
    assert.deepEqual(extractModuleEdges(sample), [
      { specifier: "./typeImport.ts", typeOnly: true },
      { specifier: "./inlineTypeImport.ts", typeOnly: true },
      { specifier: "./mixedImport.ts", typeOnly: false },
      { specifier: "./defaultAndType.ts", typeOnly: false },
      { specifier: "./sideEffect.ts", typeOnly: false },
      { specifier: "./typeReExport.ts", typeOnly: true },
      { specifier: "./inlineTypeReExport.ts", typeOnly: true },
      { specifier: "./valueReExport.ts", typeOnly: false },
    ]);
  });

  test("extracts import() type queries as type-only edges for layering checks without polluting runtime SCCs", () => {
    const sample = `
      type T = import("../features/file.ts").Type;
      export interface Props {
        child?: import("../layouts/AppShell.tsx").Slot;
      }
    `;
    assert.deepEqual(extractModuleEdges(sample), [
      { specifier: "../features/file.ts", typeOnly: true },
      { specifier: "../layouts/AppShell.tsx", typeOnly: true },
    ]);
  });

  test("ignores import/export text inside multi-line template literals (including nested ${...} expressions)", () => {
    const sample = [
      "const snippet = `",
      'import "./ghost.ts";',
      'export { nope } from "./alsoGhost.ts";',
      "${`nested",
      'import "./nestedGhost.ts";',
      "`}",
      'import "./trailingGhost.ts";',
      "`;",
      'export { real } from "./realAfterTemplate.ts";',
    ].join("\n");
    assert.deepEqual(extractModuleEdges(sample), [{ specifier: "./realAfterTemplate.ts", typeOnly: false }]);
  });

  test("does not mistake comment tokens inside string literals for real block comments before export ... from", () => {
    const sample = `
      const openBlock = "/*";
      const single = '/*';
      export { real } from "./afterCommentString.ts";
    `;
    assert.deepEqual(extractModuleEdges(sample), [{ specifier: "./afterCommentString.ts", typeOnly: false }]);
  });

  test("Tarjan detects multi-node and self cycles and formats cycle paths", () => {
    const graph = new Map<string, string[]>([
      ["a.ts", ["b.ts"]],
      ["b.ts", ["c.ts"]],
      ["c.ts", ["a.ts", "d.ts"]],
      ["d.ts", []],
    ]);
    const sccs = findCyclicSccs(graph);
    assert.deepEqual(sccs, [["a.ts", "b.ts", "c.ts"]]);
    assert.equal(formatCyclePath(sccs[0]!, graph), "a.ts -> b.ts -> c.ts -> a.ts");
  });
});

describe("client architecture boundaries", () => {
  const { allEdges, runtimeEdges } = buildClientDependencyGraphs();

  test("stores/ has 0 imports (value, type, or import() type query) pointing to features/ or layouts/", () => {
    const violations: string[] = [];
    for (const [from, targets] of allEdges) {
      if (!from.startsWith("stores/")) continue;
      for (const edge of targets) {
        if (edge.to.startsWith("features/") || edge.to.startsWith("layouts/")) {
          violations.push(`${from} -> ${edge.to} (${edge.typeOnly ? "type" : "value"})`);
        }
      }
    }
    assert.deepEqual(
      violations,
      [],
      `stores/ must not import features/ or layouts/:\n${violations.map((v) => `  - ${v}`).join("\n")}`,
    );
  });

  test("platform/ has 0 imports (value, type, or import() type query) pointing to features/ or layouts/", () => {
    const violations: string[] = [];
    for (const [from, targets] of allEdges) {
      if (!from.startsWith("platform/")) continue;
      for (const edge of targets) {
        if (edge.to.startsWith("features/") || edge.to.startsWith("layouts/")) {
          violations.push(`${from} -> ${edge.to} (${edge.typeOnly ? "type" : "value"})`);
        }
      }
    }
    assert.deepEqual(
      violations,
      [],
      `platform/ must not import features/ or layouts/:\n${violations.map((v) => `  - ${v}`).join("\n")}`,
    );
  });

  test("apps/client/src/ has 0 runtime circular dependency SCCs", () => {
    const sccs = findCyclicSccs(runtimeEdges);
    const report = sccs.map(
      (scc, i) =>
        `  SCC #${i + 1} (${scc.length} files): ${formatCyclePath(scc, runtimeEdges)}\n    members: ${scc.join(", ")}`,
    );
    assert.deepEqual(sccs, [], `Found runtime circular dependency SCCs:\n${report.join("\n")}`);
  });
});
