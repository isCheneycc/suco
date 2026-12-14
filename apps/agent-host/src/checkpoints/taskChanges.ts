import { type TaskChanges, type Task, TASK_CHANGES_MAX_BYTES } from "@suco/protocol";
import type { ReadModel } from "../orchestration/readModel.ts";
import { resolveCheckout } from "../workspaces/checkoutIdentity.ts";
import { type Checkpoints, CheckpointStale, CheckpointUnavailable } from "./checkpoints.ts";

const rank = { complete: 0, pending: 1, unavailable: 2, incomplete: 3, conflict: 4 };

/** Each patch spans exactly one execution of the task. Between-turn edits must never appear
 * in the patch, even if they changed a path also edited by the task. */
export async function taskChanges(read: ReadModel, checkpoints: Checkpoints, task: Task): Promise<TaskChanges> {
  const turns = read.taskTurnsAfter(task.childThreadId, task.id, null);
  const result: TaskChanges = { status: "complete", patch: "", files: 0, truncated: false, paths: [] };
  const mark = (s: TaskChanges["status"]) => {
    if (rank[s] > rank[result.status]) result.status = s;
  };
  if (!turns.length || task.status === "running" || task.status === "pending_approval") mark("pending");
  const seen = new Set<string>();
  let budget = TASK_CHANGES_MAX_BYTES;
  let pathBudget = 1024 * 1024;
  for (const turn of turns) {
    const capture = read.turnCapture(turn.id);
    if (!capture) {
      mark(turn.completedAt === null || read.capturePending(turn.id) ? "pending" : "unavailable");
      continue;
    }
    const { set, files } = capture;
    const workspace = read.requireWorkspace(turn.workspaceId);
    if (
      !set.beforeTree ||
      !set.afterTree ||
      set.status === "failed" ||
      set.status === "unavailable" ||
      set.workspaceId !== workspace.id ||
      set.workspaceVersion !== workspace.version ||
      set.environmentId !== workspace.environmentId ||
      resolveCheckout(workspace).checkoutId !== set.checkoutId
    ) {
      mark("unavailable");
      continue;
    }
    if (!set.complete) mark("incomplete");
    if (files.some((f) => f.attribution === "conflict" && f.toolEvidence.length)) mark("conflict");
    const owned = files.filter((f) => f.attribution === "confirmed");
    try {
      const { patch, truncated } = await checkpoints.taskPatch(workspace.path, set, owned, budget);
      result.patch += patch;
      result.truncated ||= truncated;
      budget = truncated ? 0 : budget - (Buffer.byteLength(JSON.stringify(patch)) - 2);
    } catch (error) {
      if (!(error instanceof CheckpointStale || error instanceof CheckpointUnavailable)) throw error;
      mark("unavailable");
      continue;
    }
    for (const { repoPath, oldRepoPath } of owned) {
      if (seen.has(repoPath)) continue;
      seen.add(repoPath);
      const path = { repoPath, oldRepoPath };
      pathBudget -= Buffer.byteLength(JSON.stringify(path)) + 1;
      if (pathBudget >= 0) result.paths.push(path);
      else result.truncated = true;
    }
  }
  result.files = seen.size;
  if (
    read.task(task.id)?.generation !== task.generation ||
    read
      .taskTurnsAfter(task.childThreadId, task.id, null)
      .map((t) => t.id)
      .join() !== turns.map((t) => t.id).join()
  )
    throw new CheckpointStale("task changed during read");
  return result;
}
