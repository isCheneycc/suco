import { View } from "nsh";
import type { Thread } from "@suco/protocol/client";
import { OverviewPanel } from "../features/overview/OverviewPanel.tsx";
import { SessionTools } from "../features/session/SessionView.tsx";

/** With no tabs, the docked overview owns the right-aligned tools. */
export function RightPanel(props: { thread: Thread }) {
  return (
    <View class="flex-1 bg-background">
      <View desktop={{ windowDrag: true }} class="h-12 flex-row items-center justify-end border-b border-border px-3">
        <SessionTools thread={props.thread} />
      </View>
      <OverviewPanel thread={props.thread} />
    </View>
  );
}
