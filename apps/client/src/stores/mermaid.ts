/** Independent per-message Mermaid diagram render budget (decoupled from the shared `openui`/`suco-ui` UI quota). */
export const MERMAID_MAX_DIAGRAMS_PER_MESSAGE = 4;

/** Returns true iff a resolved Mermaid fence occurrence index falls within Mermaid's independent per-message budget. */
export function isMermaidDiagramBudgetEligible(occurrenceIndex: number): boolean {
  return (
    Number.isInteger(occurrenceIndex) && occurrenceIndex >= 0 && occurrenceIndex < MERMAID_MAX_DIAGRAMS_PER_MESSAGE
  );
}
