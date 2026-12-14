// A conversation: top bar with the title and the side-panel tools (on the docked overview's own bar while
// that is the right column), the message stream, the composer.
import { uiText } from "../../platform/fonts.ts";
import { Text, View } from "nsh";
import type { Thread } from "@suco/protocol";
import { Button as BaseButton } from "nsh/base";
import { deliveryLabels } from "../../stores/worktrees.ts";
import { Icon, IconButton, TooltipText } from "../../components/index.ts";
import { orchestration } from "../../stores/host.ts";
import { layout, openThread, type RightTab } from "../../stores/ui.ts";
import { canPromoteThread, PromoteToggle } from "../threads/PromoteToggle.tsx";
import { UNTITLED } from "../threads/ThreadList.tsx";
import { DelegationsTool } from "../delegations/DelegationsPanel.tsx";
import { ChangesTool } from "../changes/ChangesPanel.tsx";
import { dockedOverviewOnly, overviewFloatingShown, pressOverview } from "../../layouts/panels.ts";
import { Composer } from "./Composer.tsx";
import { MessageList } from "./MessageList.tsx";
import type { Pane } from "./panes.ts";

export const RIGHT_TABS: readonly { id: RightTab; label: string; icon: "list" | "delegate" | "diff" }[] = [
  { id: "overview", label: "概览", icon: "list" },
  { id: "delegations", label: "委派", icon: "delegate" },
  { id: "changes", label: "改动", icon: "diff" },
];

/**
 * The right panel's tabs: pressing the shown one hides the panel. Icons only, their
 * names in the tooltip; the delegations Tab's dot says some failed or wait on the user, the changes Tab's
 * that another conversation changed some of the files in parallel. The overview's tool docks the overview, or floats
 * it at the conversation's right edge once the right column holds something else or the window is narrow
 * (`OverviewFloatingDrawer`); lit either way while it shows.
 */
export function RightTools(props: { thread: Thread; panelShown: boolean; onTool: (tab: RightTab) => void }) {
  const selected = (tab: RightTab) => props.panelShown && layout().rightTab === tab;
  return (
    <View class="flex-row items-center gap-0.5" role="toolbar" accessibilityLabel="侧栏视图">
      <Each of={RIGHT_TABS}>
        {(tab) => (
          <If
            when={tab().id === "delegations"}
            else={
              <If
                when={tab().id === "changes"}
                else={
                  /* No tooltip while it floats: Esc would put that away first, not the overview. */
                  <IconButton
                    icon="list"
                    label="概览"
                    tooltip={!overviewFloatingShown()}
                    tooltipPlacement="bottom"
                    tooltipAlign="end"
                    selected={dockedOverviewOnly() || overviewFloatingShown()}
                    onPress={pressOverview}
                  />
                }
              >
                <ChangesTool
                  threadId={props.thread.id}
                  selected={selected("changes")}
                  onPress={() => props.onTool("changes")}
                />
              </If>
            }
          >
            <DelegationsTool
              threadId={props.thread.id}
              selected={selected("delegations")}
              onPress={() => props.onTool("delegations")}
            />
          </If>
        )}
      </Each>
    </View>
  );
}

/** The right panel's tools: the conversation's top bar has them, or the docked overview's bar. */
export function SessionTools(props: { thread: Thread; panelShown: boolean; onTool: (tab: RightTab) => void }) {
  return <RightTools thread={props.thread} panelShown={props.panelShown} onTool={props.onTool} />;
}

export function SessionTopBar(props: {
  thread: Thread;
  /** The right panel shows (docked or as a drawer). */
  panelShown: boolean;
  onTool: (tab: RightTab) => void;
  /** The right panel's tools show here (not while the docked overview's bar has them). */
  tools: boolean;
  leading?: import("nsh").JSX.Element;
}) {
  const worktree = () => {
    const workspace = orchestration().workspaces.get(props.thread.workspaceId);
    return workspace?.kind === "worktree" ? workspace : null;
  };
  return (
    <View desktop={{ windowDrag: true }} class="h-12 flex-row items-center gap-2 border-b border-border px-3">
      {props.leading}
      <SessionTitle thread={props.thread} />
      <If when={worktree()}>
        {(w) => (
          <View
            class="max-w-[30%] min-w-0 shrink flex-row items-center gap-1 rounded-md bg-muted px-2 py-1"
            tooltip={
              <TooltipText
                placement="bottom"
                text={`${w().branch ?? "独立 Worktree"} · ${deliveryLabels[w().deliveryState]}`}
              />
            }
          >
            <Icon name="branch" size={12} class="text-muted-foreground" />
            <Text class={`line-clamp-1 min-w-0 shrink font-mono ${uiText("xs")} text-muted-foreground`}>
              {w().branch ?? "独立 Worktree"}
            </Text>
          </View>
        )}
      </If>
      {/* A delegation opened on its own: a small icon, so the top bar stays compact. */}
      <PromoteToggle threadId={props.thread.id} tooltipPlacement="bottom" tooltipAlign="end" />
      <If when={props.tools && canPromoteThread(props.thread)}>
        <View class="h-3.5 w-px bg-border" />
      </If>
      <If when={props.tools}>
        <SessionTools thread={props.thread} panelShown={props.panelShown} onTool={props.onTool} />
      </If>
    </View>
  );
}

/**
 * Strictly single-line top-bar title: a child thread shows a compact clickable parent breadcrumb (`父会话 › 子会话`)
 * inline so the bar never stacks onto two lines.
 */
function SessionTitle(props: { thread: Thread }) {
  const parent = () => {
    const id = props.thread.parentThreadId;
    return id ? orchestration().threads.get(id) : undefined;
  };
  const title = () => props.thread.title || UNTITLED;
  return (
    <If
      when={parent()}
      else={<Text class={`min-w-0 flex-1 line-clamp-1 ${uiText(15, 500)} text-foreground`}>{title()}</Text>}
    >
      {(p) => (
        <View class="min-w-0 flex-1 flex-row items-center gap-1">
          <BaseButton
            accessibilityLabel={`回到父会话：${p().title || UNTITLED}`}
            onPress={() => openThread(p().id)}
            class="group -ml-1.5 min-w-0 max-w-[38%] shrink rounded-md px-1.5 py-1 hover:bg-accent"
          >
            <Text class={`line-clamp-1 ${uiText(14)} text-muted-foreground group-hover:text-foreground`}>
              {p().title || UNTITLED}
            </Text>
          </BaseButton>
          <Icon name="chevronRight" size={12} class="shrink-0 text-faint" />
          <Text class={`min-w-0 flex-1 line-clamp-1 ${uiText(15, 500)} text-foreground`}>{title()}</Text>
        </View>
      )}
    </If>
  );
}

/**
 * The message stream and the composer, in the main view or the side panel (`pane`): each keeps its own find bar,
 * editor and keys.
 */
export function SessionBody(props: { thread: Thread; pane?: Pane }) {
  const pane = () => props.pane ?? "main";
  return (
    <View class="flex-1">
      {/* Keyed by thread: each conversation opens at its end, not where the last one was scrolled to. */}
      <Each of={[props.thread.id]} key={(id) => id}>
        {(id) => <MessageList threadId={id()} pane={pane()} />}
      </Each>
      {/* Keyed by thread: each conversation gets its own editor and draft. */}
      <Each of={[props.thread.id]} key={(id) => id}>
        {() => <Composer thread={props.thread} pane={pane()} />}
      </Each>
    </View>
  );
}
