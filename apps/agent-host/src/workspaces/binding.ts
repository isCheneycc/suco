import { createHash } from "node:crypto";
import { join } from "node:path";
import type { Workspace } from "@suco/protocol";

const hash = (id: string) => createHash("sha256").update(id).digest("hex");
export const localId = (projectId: string) => `local-${hash(projectId)}`;
export const scratchId = (rootThreadId: string) => `scratch-${hash(rootThreadId)}`;

/** Only for decoding events written before protocol v25. */
export function legacyWorkspaceId(projectId: unknown, rootThreadId: unknown): string {
  if (typeof projectId === "string") return localId(projectId);
  if (typeof rootThreadId === "string") return scratchId(rootThreadId);
  throw new Error("missing legacy thread workspace binding");
}

// Preserve pre-v25 scratch directories. Client-chosen ids never enter paths directly.
export const scratchPath = (root: string, rootThreadId: string) => join(root, hash(rootThreadId).slice(0, 32));

export function initialWorkspace(
  environmentId: string,
  id: string,
  projectId: string | null,
  path: string,
  now: number,
): Workspace {
  return {
    id,
    environmentId,
    projectId,
    kind: projectId === null ? "scratch" : "local",
    path,
    version: 1,
    checkoutId: null,
    managed: false,
    deliveryState: "active",
    sourceWorkspaceId: null,
    baseRef: null,
    branch: null,
    createdAt: now,
    updatedAt: now,
  };
}
