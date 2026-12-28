import assert from "node:assert/strict";
import { test } from "node:test";
import { scanMarkdownFences } from "@suco/shared";
import { isMermaidDiagramBudgetEligible, MERMAID_MAX_DIAGRAMS_PER_MESSAGE } from "./mermaid.ts";

test("Mermaid has its own per-message diagram budget independent of the 4-block UI quota", () => {
  const message = '~~~openui\nroot = Text("Hello")\n~~~\n\n'.repeat(4) + "~~~mermaid\nflowchart LR\nA --> B\n~~~";
  const diagram = scanMarkdownFences(message).find((part) => part.kind === "fence" && part.language === "mermaid");
  assert.ok(diagram?.kind === "fence");
  assert.equal(diagram.occurrenceIndex, 0);
  assert.equal(isMermaidDiagramBudgetEligible(diagram.occurrenceIndex), true);
  assert.equal(isMermaidDiagramBudgetEligible(-1), false);
  assert.equal(isMermaidDiagramBudgetEligible(0), true);
  assert.equal(isMermaidDiagramBudgetEligible(4), false);
  assert.equal(isMermaidDiagramBudgetEligible(MERMAID_MAX_DIAGRAMS_PER_MESSAGE - 1), true);
  assert.equal(isMermaidDiagramBudgetEligible(MERMAID_MAX_DIAGRAMS_PER_MESSAGE), false);
  assert.equal(isMermaidDiagramBudgetEligible(1.5), false);
});
