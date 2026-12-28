// Positive message-level content guidance (Markdown, standalone Mermaid diagrams, and OpenUI)
// and on-demand reference documentation shared uniformly across all providers connected to Suco's MCP server
// (zero provider-name special-casing). Legacy `suco-ui` prompts, references, and `SUCO_GENUI_ENGINE=v1`
// rollback switches have been retired.
import {
  buildOpenUiCompactInstructions,
  getOpenUiReference,
  OPENUI_REFERENCE_TOPICS,
  type OpenUiReferenceTopic,
} from "../ui/openuiPrompt.ts";

export { OPENUI_REFERENCE_TOPICS, type OpenUiReferenceTopic };

export const GENUI_REFERENCE_TOPICS = OPENUI_REFERENCE_TOPICS;
export type GenUiReferenceTopic = OpenUiReferenceTopic;

/** Active `suco_ui_reference` topics (OpenUI only; diagrams use standalone Markdown `mermaid` blocks). */
export function genUiReferenceTopics(): typeof OPENUI_REFERENCE_TOPICS {
  return OPENUI_REFERENCE_TOPICS;
}

const DEFAULT_MERMAID_CONTENT_INSTRUCTIONS = [
  "- Follow user format/exclusion requests first: declining Intelligent UI omits `openui` while still allowing `mermaid`; plain text or no-diagram requests omit `mermaid` too.",
  "- Use Markdown (prose/code/steps), `mermaid` (static diagrams), or `openui` (interactive UI); text diagrams only on request; HTML/CSS/JS via `publish_artifact`.",
  "- Choose a standard Mermaid diagram for the relationship: flowchart (subgraph and classDef supported), sequenceDiagram, stateDiagram-v2, erDiagram, classDiagram, etc. Use one diagram per mermaid fence, up to 4 per message. Keep labels short and quote punctuation. Avoid HTML, links, images, animation, callbacks and configuration directives.",
  "```mermaid",
  "flowchart LR",
  "  validate[Validate input] --> ok{Valid?}",
  "  ok -->|yes| save([Save record])",
  "  ok -.->|retry| validate",
  "```",
].join("\n");

/** Shared message-level presentation defaults (Markdown + standalone Mermaid + OpenUI). */
export function buildGenUiInstructions(): string {
  return `${DEFAULT_MERMAID_CONTENT_INSTRUCTIONS}\n${buildOpenUiCompactInstructions()}`;
}

/** Returns detailed OpenUI reference documentation for the read-only `suco_ui_reference` MCP tool. */
export function getGenUiReference(topic: GenUiReferenceTopic = "overview"): string {
  if (!(OPENUI_REFERENCE_TOPICS as readonly string[]).includes(topic)) {
    throw new RangeError(
      `Unsupported suco_ui_reference topic "${String(topic)}"; use OpenUI topics or Markdown \`\`\`mermaid diagrams.`,
    );
  }
  return getOpenUiReference(topic);
}

/** Tool description for `suco_ui_reference` (OpenUI only). */
export function buildGenUiReferenceToolDescription(): string {
  return "Read-only reference for Suco Generative UI (`openui` native UI fences): component signatures, interactive controls, `SubmitButton` & `FileRef`, `@functions`, charts, `Svg` drawings, and complete working examples.";
}

/** Topic parameter description for `suco_ui_reference` (OpenUI only). */
export function buildGenUiReferenceTopicDescription(): string {
  return "Reference topic: overview (default), layout, controls, expressions, charts, canvas, or examples.";
}
