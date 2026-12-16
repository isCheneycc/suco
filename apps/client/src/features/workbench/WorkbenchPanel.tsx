import { type JSX, View } from "nsh";
import type { Thread } from "@suco/protocol";
import { conversationId } from "../../stores/workbench.ts";
import { shownTab } from "../../stores/workbenchState.ts";
import { activePane, rightDomain } from "../session/panes.ts";
import { pinSecondPress } from "./openFile.ts";
import { tabSpec } from "./registry.ts";
import { WorkbenchTabBar } from "./WorkbenchTabBar.tsx";

const takeKeys = () => activePane.set(rightDomain());

export function WorkbenchPanel(props: { thread: Thread; leading?: JSX.Element; below?: JSX.Element }) {
  const content = () => {
    const tab = shownTab();
    return tab ? [{ ownerId: props.thread.id, tab }] : [];
  };
  return (
    <View
      class="flex-1 bg-background"
      onFocusIn={takeKeys}
      onPressDown={(e) => {
        takeKeys();
        pinSecondPress(e);
      }}
    >
      <WorkbenchTabBar thread={props.thread} leading={props.leading} />
      {props.below}
      <Each
        of={content()}
        key={({ ownerId, tab }) =>
          JSON.stringify([
            ownerId,
            tab.id,
            conversationId(tab),
            tab.sourceThreadId,
            "key" in tab ? tab.line : null,
            "key" in tab ? tab.mode : null,
          ])
        }
      >
        {(item) => tabSpec(item().tab).render({ tab: item().tab, owner: () => props.thread })}
      </Each>
    </View>
  );
}
