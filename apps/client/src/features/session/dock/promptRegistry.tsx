// Layer 3 registry: maps dock-capable `RuntimeRequest["kind"]` values to their Layer 4 dock & settled timeline renderers.
// New interactive prompt kinds plug in here + `stores/requestSpecs.ts` without touching ComposerDock or MessageList.
import type { JSX } from "nsh";
import type { RuntimeRequest, RuntimeRequestRecord, Task } from "@suco/protocol/client";
import type { Pane } from "../panes.ts";
import {
  DelegationApprovalDock,
  PlanApprovalDock,
  SettledDelegationApprovalCard,
  SettledPlanCard,
  ToolApprovalDock,
} from "./ApprovalDock.tsx";
import { ElicitationDock, SettledElicitationCard } from "./ElicitationDock.tsx";
import { QuestionDock, SettledQuestionCard } from "./QuestionDock.tsx";

export interface PromptQueueNav {
  current: () => number;
  total: () => number;
  disabled: () => boolean;
  onPrev: () => void;
  onNext: () => void;
}

export interface DockRenderContext {
  record: RuntimeRequestRecord;
  pane: Pane;
  hasOtherDockLayers: () => boolean;
  source?: () => Task | undefined;
  collapsed: () => boolean;
  onToggleCollapse: () => void;
  queueNav?: PromptQueueNav;
}

export interface PromptRenderer {
  renderDock(ctx: DockRenderContext): JSX.Element | null;
  renderSettled(record: RuntimeRequestRecord): JSX.Element | null;
}

const REGISTRY: { [K in RuntimeRequest["kind"]]: PromptRenderer } = {
  tool_approval: {
    renderDock: ({ record, pane, hasOtherDockLayers, source, collapsed, onToggleCollapse, queueNav }) =>
      record.request.kind === "tool_approval" ? (
        <ToolApprovalDock
          record={record}
          request={record.request}
          pane={pane}
          hasOtherDockLayers={hasOtherDockLayers()}
          source={source}
          collapsed={collapsed}
          onToggleCollapse={onToggleCollapse}
          queueNav={queueNav}
        />
      ) : null,
    // Settled tool approvals render as a quiet single line in `RequestCard` (or join their tool row).
    renderSettled: () => null,
  },
  plan_approval: {
    renderDock: ({ record, pane, hasOtherDockLayers, source, collapsed, onToggleCollapse, queueNav }) =>
      record.request.kind === "plan_approval" ? (
        <PlanApprovalDock
          record={record}
          request={record.request}
          pane={pane}
          hasOtherDockLayers={hasOtherDockLayers()}
          source={source}
          collapsed={collapsed}
          onToggleCollapse={onToggleCollapse}
          queueNav={queueNav}
        />
      ) : null,
    renderSettled: (record) => <SettledPlanCard record={record} />,
  },
  delegation_approval: {
    renderDock: ({ record, pane, hasOtherDockLayers, source, collapsed, onToggleCollapse, queueNav }) =>
      record.request.kind === "delegation_approval" ? (
        <DelegationApprovalDock
          record={record}
          request={record.request}
          pane={pane}
          hasOtherDockLayers={hasOtherDockLayers()}
          source={source}
          collapsed={collapsed}
          onToggleCollapse={onToggleCollapse}
          queueNav={queueNav}
        />
      ) : null,
    renderSettled: (record) => <SettledDelegationApprovalCard record={record} />,
  },
  elicitation: {
    renderDock: ({ record, pane, hasOtherDockLayers, source, collapsed, onToggleCollapse, queueNav }) =>
      record.request.kind === "elicitation" ? (
        <ElicitationDock
          record={record}
          request={record.request}
          pane={pane}
          hasOtherDockLayers={hasOtherDockLayers()}
          source={source}
          collapsed={collapsed}
          onToggleCollapse={onToggleCollapse}
          queueNav={queueNav}
        />
      ) : null,
    renderSettled: (record) => <SettledElicitationCard record={record} />,
  },
  user_input: {
    renderDock: ({ record, pane, hasOtherDockLayers, source, collapsed, onToggleCollapse, queueNav }) =>
      record.request.kind === "user_input" ? (
        <QuestionDock
          record={record}
          request={record.request}
          pane={pane}
          hasOtherDockLayers={hasOtherDockLayers()}
          source={source}
          collapsed={collapsed}
          onToggleCollapse={onToggleCollapse}
          queueNav={queueNav}
        />
      ) : null,
    renderSettled: (record) => <SettledQuestionCard record={record} />,
  },
};

export function renderPromptDock(ctx: DockRenderContext): JSX.Element | null {
  return REGISTRY[ctx.record.request.kind].renderDock(ctx);
}

export function renderSettledPrompt(record: RuntimeRequestRecord): JSX.Element | null {
  return REGISTRY[record.request.kind].renderSettled(record);
}
