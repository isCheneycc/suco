// The session's right panel: overview, delegations and changes. It runs from the window's
// top beside the conversation (or as the right drawer of a narrow window), with one top bar of its own level with
// the conversation's: the docked overview's bar has the panel's tools (the conversation's bar then leaves them out);
// any other Tab's has its name (the changes Tab its scope, file count and refresh in its place) and a close button,
// whatever the Tab needs below it coming after (the delegations' search and filters once there are some).
import { uiText } from "../platform/fonts.ts";
import { Text, View } from "nsh";
import type { JSX } from "nsh";
import type { Thread } from "@suco/protocol";
import { IconButton } from "../components/index.ts";
import { ChangesBarTools, ChangesPanel } from "../features/changes/ChangesPanel.tsx";
import { DelegationsPanel } from "../features/delegations/DelegationsPanel.tsx";
import { OverviewPanel } from "../features/overview/OverviewPanel.tsx";
import { RIGHT_TABS, SessionTools } from "../features/session/SessionView.tsx";
import { layout } from "../stores/ui.ts";
import { dockedOverviewOnly, pressTool } from "./panels.ts";

const tab = () => RIGHT_TABS.find((t) => t.id === layout().rightTab) ?? RIGHT_TABS[0]!;

/** A Tab's one top bar: what it holds, then the close button. */
function PanelBar(props: { onClose: () => void; class?: string; children?: JSX.Element }) {
  return (
    <View
      desktop={{ windowDrag: true }}
      class={`h-12 flex-row items-center gap-2 border-b border-border pr-2 ${props.class ?? "pl-4"}`}
    >
      {props.children}
      <IconButton
        icon="close"
        size="sm"
        label="关闭侧栏"
        tooltip
        tooltipPlacement="bottom"
        tooltipAlign="end"
        onPress={props.onClose}
      />
    </View>
  );
}

function TabTitle(props: { label: string }) {
  return <Text class={`min-w-0 flex-1 line-clamp-1 ${uiText("sm", 500)} text-foreground`}>{props.label}</Text>;
}

export function RightPanel(props: {
  thread: Thread | undefined;
  onClose: () => void;
  /** Beside the conversation (its line is the panels' boundary), not the right drawer. */
  docked?: boolean;
}) {
  return (
    <View class={`flex-1 bg-background ${props.docked ? "" : "border-l border-border"}`}>
      <If when={props.thread} else={<View class="flex-1" />}>
        {(thread) => (
          <If
            when={tab().id === "overview"}
            else={
              <If
                when={tab().id === "changes"}
                else={
                  <>
                    <PanelBar onClose={props.onClose}>
                      <TabTitle label={tab().label} />
                    </PanelBar>
                    <DelegationsPanel thread={thread()} />
                  </>
                }
              >
                <>
                  <PanelBar onClose={props.onClose} class="pl-3">
                    <ChangesBarTools thread={thread()} />
                  </PanelBar>
                  <ChangesPanel thread={thread()} />
                </>
              </If>
            }
          >
            {/* The overview alone in the column: its bar has the panel's tools, the overview right under it. */}
            <>
              <View
                desktop={{ windowDrag: true }}
                class="h-12 flex-row items-center justify-end gap-2 border-b border-border px-3"
              >
                {/* Only while it is the column shown: hidden (the right panel closed) the column stays mounted, and
                    the conversation's bar has the tools then. */}
                <If when={dockedOverviewOnly()}>
                  <SessionTools thread={thread()} panelShown onTool={pressTool} />
                </If>
              </View>
              <OverviewPanel thread={thread()} />
            </>
          </If>
        )}
      </If>
    </View>
  );
}
