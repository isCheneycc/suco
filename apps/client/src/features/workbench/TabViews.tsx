import { type JSX, untracked, View } from "nsh";
import type { Thread } from "@suco/protocol/client";
import { orchestration } from "../../stores/host.ts";
import type { TabOf } from "../../stores/surfaceSpecs.ts";
import { ChangesBarTools, ChangesPanel } from "../changes/ChangesPanel.tsx";
import { ConflictDot } from "../changes/ConflictNotice.tsx";
import { DelegationsPanel } from "../delegations/DelegationsPanel.tsx";
import { SideChatPanel, SideThreadPanel } from "../side/SideThreadPanel.tsx";
import type { ViewContext } from "./registry.ts";
import { WorkbenchSubBar } from "./WorkbenchSubBar.tsx";

export function renderDelegations({ owner, tab }: ViewContext) {
  const initial = untracked(tab);
  if (initial.kind !== "delegations") return null;
  return initial.inspectedChildId ? (
    <SideThreadPanel threadId={initial.inspectedChildId} inspecting />
  ) : (
    <DelegationsPanel thread={owner()} />
  );
}

export function renderChild({ tab }: ViewContext) {
  const current = untracked(tab);
  return current.kind === "child" ? <SideThreadPanel threadId={current.targetThreadId} inspecting={false} /> : null;
}

export function renderSide({ tab }: ViewContext) {
  const current = untracked(tab);
  return current.kind === "side" ? <SideChatPanel threadId={current.targetThreadId} /> : null;
}

export function renderChanges({ tab }: ViewContext) {
  return (
    <If when={orchestration().threads.get(tab().sourceThreadId)}>
      {(thread) => (
        <>
          <WorkbenchSubBar>
            <ChangesBarTools thread={thread()} />
          </WorkbenchSubBar>
          <ChangesPanel thread={thread()} />
        </>
      )}
    </If>
  );
}

export function renderChangesBadge(tab: TabOf<"changes">, _owner: Thread): JSX.Element {
  return (
    <View class="absolute left-[12px] top-0 size-3" style={{ pointerEvents: "none" }}>
      <ConflictDot threadId={tab.sourceThreadId} />
    </View>
  );
}
