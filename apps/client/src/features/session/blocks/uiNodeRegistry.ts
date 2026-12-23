// Compile-time exhaustive DIP renderer registry for all compiled `UiBlockNode` types.
// Unidirectionally depends on leaf node modules; node modules only depend on `uiNodeContext.ts` (0 cycles).
import type { JSX } from "nsh";
import type { UiBlockNode } from "@suco/shared";
import { renderUiChartNode } from "./uiChartNode.tsx";
import { renderUiChoiceNode, renderUiSliderNode, renderUiTabsNode, renderUiToggleNode } from "./uiControlNodes.tsx";
import {
  renderUiCalloutNode,
  renderUiCardNode,
  renderUiMetricNode,
  renderUiStackNode,
  renderUiTextNode,
} from "./uiLayoutNodes.tsx";
import type { UiNodeRenderContext, UiNodeRenderer } from "./uiNodeContext.ts";
import { renderUiTableNode } from "./uiTableNode.tsx";

export type UiNodeRegistry = {
  readonly [K in UiBlockNode["type"]]: UiNodeRenderer<Extract<UiBlockNode, { type: K }>>;
};

export const UI_NODE_REGISTRY: UiNodeRegistry = {
  stack: renderUiStackNode,
  card: renderUiCardNode,
  metric: renderUiMetricNode,
  callout: renderUiCalloutNode,
  text: renderUiTextNode,
  table: renderUiTableNode,
  tabs: renderUiTabsNode,
  toggle: renderUiToggleNode,
  slider: renderUiSliderNode,
  choice: renderUiChoiceNode,
  chart: renderUiChartNode,
};

/** Dispatches a validated `UiBlockNode` directly through `UI_NODE_REGISTRY` (zero monolithic `switch`). */
export function renderRegisteredUiNode(node: UiBlockNode, ctx: UiNodeRenderContext): JSX.Element {
  const renderer = UI_NODE_REGISTRY[node.type] as UiNodeRenderer<UiBlockNode>;
  return renderer(node, ctx);
}
