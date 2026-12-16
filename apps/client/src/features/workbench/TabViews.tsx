import { View } from "nsh";
import { orchestration } from "../../stores/host.ts";
import { ChangesBarTools, ChangesPanel } from "../changes/ChangesPanel.tsx";
import { DelegationsPanel } from "../delegations/DelegationsPanel.tsx";
import { SideChatPanel, SideThreadPanel } from "../side/SideThreadPanel.tsx";
import type { ViewContext } from "./registry.ts";

export function renderDelegations({ owner, tab }: ViewContext) {
  if (tab.kind !== "delegations") return null;
  return tab.inspectedChildId ? (
    <SideThreadPanel threadId={tab.inspectedChildId} inspecting />
  ) : (
    <DelegationsPanel thread={owner()} />
  );
}

export function renderChild({ tab }: ViewContext) {
  return tab.kind === "child" ? <SideThreadPanel threadId={tab.targetThreadId} inspecting={false} /> : null;
}

export function renderSide({ tab }: ViewContext) {
  return tab.kind === "side" ? <SideChatPanel threadId={tab.targetThreadId} /> : null;
}

export function renderChanges({ tab }: ViewContext) {
  return (
    <If when={orchestration().threads.get(tab.sourceThreadId)}>
      {(thread) => (
        <>
          <View class="h-8 flex-row items-center gap-2 border-b border-border px-2">
            <ChangesBarTools thread={thread()} />
          </View>
          <ChangesPanel thread={thread()} />
        </>
      )}
    </If>
  );
}
