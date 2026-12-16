import { orchestration } from "../../stores/host.ts";
import { ownerId } from "../../stores/workbenchState.ts";
import { openThread } from "../../stores/ui.ts";
import { workbenchRequests } from "../../stores/workbenchRequests.ts";
import { revealMain, showWorkbenchTab } from "../../layouts/panels.ts";
import { openDelegation } from "../side/side.ts";

/** Re-resolve on click. A pending item may have closed or its side thread may have been destroyed. */
export function openRequestThread(targetThreadId: string): boolean {
  const state = orchestration();
  const link = workbenchRequests(state).find((l) => l.targetThreadId === targetThreadId);
  if (!link) return false;
  if (link.kind === "child") {
    if (ownerId() === targetThreadId) revealMain();
    else openDelegation(link.task);
  } else {
    const source = state.threads.get(link.sourceThreadId);
    if (!source) return false;
    if (ownerId() !== source.id && ownerId() !== source.rootThreadId) openThread(source.id);
    showWorkbenchTab(link);
  }
  return true;
}
