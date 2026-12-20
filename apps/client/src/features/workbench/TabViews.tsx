import { untracked } from "nsh";
import { orchestration } from "../../stores/host.ts";
import { ChangesBarTools, ChangesPanel } from "../changes/ChangesPanel.tsx";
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
