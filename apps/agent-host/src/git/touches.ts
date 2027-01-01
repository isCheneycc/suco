// Immediate tool observations for conflict reminders and evidence. The turn effect
// captures the immutable delta in checkpoints/capture.ts, including unreported writes.
import { lstat } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { type Command, FILE_TOUCHES_MAX, type OrchestrationEvent, projectRelativePath } from "@suco/protocol";
import { isOmittedFileChangeMarker } from "../sessions/toolPolicy.ts";
import { fileKeys, physicalPath, resolveCheckout } from "../workspaces/checkoutIdentity.ts";
import type { EffectHandler } from "../orchestration/effects.ts";
import type { Orchestrator } from "../orchestration/orchestrator.ts";
import type { EffectDraft } from "../orchestration/types.ts";

export const TOOL_TOUCHES_EFFECT = "files.toolTouches";
export const TURN_TOUCHES_EFFECT = "files.turnTouches";

/** A completed edit tool call, or any ended turn: what it changed is recorded (the handlers decide whether to). */
export function touchesReactor(event: OrchestrationEvent): EffectDraft[] {
  if (event.type === "item.recorded") {
    const item = event.payload.item;
    if (item.kind !== "tool_call" || item.tool.kind !== "file_change" || item.status !== "completed") return [];
    return [{ kind: TOOL_TOUCHES_EFFECT, payload: { itemId: item.id, at: event.occurredAt } }];
  }
  if (event.type === "turn.completed") {
    return [{ kind: TURN_TOUCHES_EFFECT, payload: { turnId: event.payload.turnId, capture: true } }];
  }
  return [];
}

/**
 * `raw` (absolute, or relative to the project folder) as a path relative to `root` (the folder's real path), with
 * symbolic links followed as far as the path exists; `null` when it leads out of the folder or is the folder itself.
 */
export async function insideFolder(root: string, raw: string): Promise<string | null> {
  if (raw.trim() === "" || raw.includes("\0")) return null;
  const real = physicalPath(resolve(root, raw));
  const rel = relative(root, real);
  if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null;
  return projectRelativePath(rel.split(sep).join("/"));
}

const exists = (path: string) =>
  lstat(path).then(
    () => true,
    () => false,
  );

/** Idempotent: the decider keeps the latest change per file, and a rerun records the same files. */
export function toolTouchesHandler(orchestrator: Orchestrator): EffectHandler {
  return async (payload): Promise<Command[]> => {
    const read = orchestrator.readModel;
    const { itemId, at } = payload as { itemId: string; at?: number };
    const item = read.item(itemId);
    if (!item || item.kind !== "tool_call" || item.tool.kind !== "file_change" || item.status !== "completed") {
      return [];
    }
    const thread = read.thread(item.threadId);
    if (!thread || thread.projectId === null) return [];
    const identity = resolveCheckout(read.requireWorkspace(thread.workspaceId));
    const root = identity.workspaceRoot.realpath;
    const paths = new Set<string>();
    for (const change of item.tool.changes) {
      if (isOmittedFileChangeMarker(change.path)) continue;
      // Keep an in-workspace spelling for an alias even when its target belongs to a peer.
      // Only the hash of the resolved target crosses the wire, never a path outside the workspace.
      const path =
        (await insideFolder(root, change.path)) ??
        projectRelativePath(relative(root, resolve(root, change.path)).split(sep).join("/"));
      // A non-deletion entry missing on disk cannot be attributed as an existing touched file.
      if (path === null || (change.change !== "delete" && !(await exists(join(root, path))))) continue;
      paths.add(path);
    }
    if (paths.size === 0) return [];
    const files = [...paths].slice(0, FILE_TOUCHES_MAX);
    return [
      {
        type: "files.recordTouches",
        threadId: thread.id,
        turnId: item.turnId,
        source: "tool",
        paths: files,
        identities: fileKeys(identity, files),
        // When the call was recorded (an outbox row from before had none: the item's last change).
        touchedAt: at ?? item.updatedAt,
      },
    ];
  };
}
