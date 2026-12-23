// Compile-time exhaustive DIP renderer registry for all 22 compiled `UiBlockNode` types.
// Unidirectionally depends on leaf node modules; node modules only depend on `uiNodeContext.ts` + `uiStyle.ts` (0 cycles).
import type { JSX } from "nsh";
import type { UiBlockNode } from "@suco/shared";
import { isInteractiveOpacityAllowed, UI_INTERACTIVE_NODE_TYPES } from "../../../stores/uiBlockRuntime.ts";
import { renderUiCanvasNode } from "./uiCanvasNode.tsx";
import { renderUiChartNode } from "./uiChartNode.tsx";
import {
  renderUiButtonNode,
  renderUiChoiceNode,
  renderUiRadioGroupNode,
  renderUiSliderNode,
  renderUiTabsNode,
  renderUiToggleNode,
} from "./uiControlNodes.tsx";
import { renderUiFlowchartNode } from "./uiFlowchartNode.tsx";
import {
  renderUiBadgeNode,
  renderUiBoxNode,
  renderUiCalloutNode,
  renderUiCardNode,
  renderUiDividerNode,
  renderUiGridNode,
  renderUiMetricNode,
  renderUiProgressNode,
  renderUiStackNode,
  renderUiTextNode,
} from "./uiLayoutNodes.tsx";
import type { UiNodeRenderContext, UiNodeRenderer } from "./uiNodeContext.ts";
import { renderUiFileRefNode, renderUiTaskListNode } from "./uiSemanticNodes.tsx";
import { renderUiTableNode } from "./uiTableNode.tsx";

export type UiNodeRegistry = {
  readonly [K in UiBlockNode["type"]]: UiNodeRenderer<Extract<UiBlockNode, { type: K }>>;
};

export const UI_NODE_REGISTRY: UiNodeRegistry = {
  stack: renderUiStackNode,
  grid: renderUiGridNode,
  box: renderUiBoxNode,
  card: renderUiCardNode,
  divider: renderUiDividerNode,
  metric: renderUiMetricNode,
  callout: renderUiCalloutNode,
  text: renderUiTextNode,
  progress: renderUiProgressNode,
  badge: renderUiBadgeNode,
  taskList: renderUiTaskListNode,
  table: renderUiTableNode,
  tabs: renderUiTabsNode,
  toggle: renderUiToggleNode,
  slider: renderUiSliderNode,
  choice: renderUiChoiceNode,
  radioGroup: renderUiRadioGroupNode,
  button: renderUiButtonNode,
  fileRef: renderUiFileRefNode,
  chart: renderUiChartNode,
  flowchart: renderUiFlowchartNode,
  canvas: renderUiCanvasNode,
};

/** Dispatches a validated `UiBlockNode` directly through `UI_NODE_REGISTRY` (zero monolithic `switch`). */
export function renderRegisteredUiNode(node: UiBlockNode, ctx: UiNodeRenderContext): JSX.Element {
  // Defense-in-depth (M3): never mount interactive/focusable targets inside effectively invisible subtrees.
  if (UI_INTERACTIVE_NODE_TYPES.has(node.type) && !isInteractiveOpacityAllowed(ctx.effectiveOpacity)) {
    return null;
  }
  const renderer = UI_NODE_REGISTRY[node.type] as UiNodeRenderer<UiBlockNode>;
  return renderer(node, ctx);
}
