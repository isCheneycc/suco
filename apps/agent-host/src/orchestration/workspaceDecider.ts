import type { Thread, Workspace } from "@suco/protocol";
import { initialWorkspace, scratchId, scratchPath } from "../workspaces/binding.ts";
import type { DecideContext } from "./decider.ts";
import type { ReadModel } from "./readModel.ts";
import { CommandRejected, type EventDraft } from "./types.ts";

/** Same-project descendants inherit the actual binding. Explicit cross-project delegation uses the destination default. */
export function bindWorkspace(
  ctx: DecideContext,
  projectId: string | null,
  threadId: string,
  parent: Thread | null,
  workspaceId?: string,
): { workspace: Workspace; events: EventDraft[] } {
  const { readModel: read, environmentId } = ctx;
  if (workspaceId !== undefined) {
    const workspace = read.workspace(workspaceId);
    if (
      !workspace ||
      workspace.environmentId !== environmentId ||
      projectId === null ||
      workspace.projectId !== projectId ||
      workspace.deliveryState === "removed" ||
      workspace.kind === "scratch" ||
      (workspace.kind === "worktree" && !workspace.managed)
    )
      throw new CommandRejected(
        "invalid_workspace",
        "workspace does not belong to this project or is no longer available",
      );
    return { workspace, events: [] };
  }
  if (parent?.projectId === projectId) return { workspace: read.requireWorkspace(parent.workspaceId), events: [] };
  if (projectId !== null) {
    const project = read.project(projectId);
    if (!project) throw new CommandRejected("project_not_found", `project ${projectId} not found`);
    return { workspace: read.requireWorkspace(project.defaultWorkspaceId), events: [] };
  }
  const root = parent?.rootThreadId ?? threadId;
  const id = scratchId(root);
  const existing = read.workspace(id);
  if (existing) return { workspace: existing, events: [] };
  const workspace = initialWorkspace(environmentId, id, null, scratchPath(ctx.scratchRoot, root), ctx.now);
  return { workspace, events: [{ type: "workspace.created", payload: { workspace } }] };
}

/** Only drop unreferenced scratch records. An independently archived child can outlive its root. */
export function removedWorkspaces(read: ReadModel, doomed: Thread[], projectId?: string): EventDraft[] {
  const ids = new Set(doomed.map((t) => t.id));
  const removed = new Set(doomed.filter((t) => t.projectId === null).map((t) => t.workspaceId));
  if (removed.size) for (const thread of read.threads()) if (!ids.has(thread.id)) removed.delete(thread.workspaceId);
  if (projectId) for (const w of read.workspaces()) if (w.projectId === projectId) removed.add(w.id);
  return [...removed].map((workspaceId) => ({ type: "workspace.removed", payload: { workspaceId } }));
}
