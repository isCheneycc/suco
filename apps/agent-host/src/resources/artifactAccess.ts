import { hasFullSessionAccess } from "../orchestration/sessionAccess.ts";
import type { Artifact, Thread } from "@suco/protocol";
import type { ReadModel } from "../orchestration/readModel.ts";
import type { ResourceCatalog } from "./model.ts";

export type ArtifactAccessGrant =
  | { mode: "owner"; canRevise: boolean; visibleHeadRevisionId: string }
  | { mode: "tree"; canRevise: false; visibleHeadRevisionId: string }
  | { mode: "pinned"; canRevise: false; visibleHeadRevisionId: string; allowedRevisionIds: ReadonlySet<string> };

/**
 * Single source of truth for thread-level artifact read/revise authorization:
 * - `owner`: the thread created the artifact (all revisions accessible; may revise when `role === "deliverable"`)
 * - `tree`: same conversation root tree or legacy full reference to the owner thread (all revisions readable)
 * - `pinned`: readable pins such as delivered artifacts, independent forks and promoted side chats (only pinned revisions readable)
 * - `null`: unrelated thread — access denied
 */
export function authorizeArtifactAccess(
  readModel: ReadModel,
  catalog: Pick<ResourceCatalog, "pinnedRevisionIds">,
  thread: Thread,
  artifact: Artifact,
  now?: number,
): ArtifactAccessGrant | null {
  if (artifact.threadId === thread.id) {
    return {
      mode: "owner",
      canRevise: artifact.role === "deliverable",
      visibleHeadRevisionId: artifact.headRevisionId,
    };
  }
  const owner = readModel.thread(artifact.threadId);
  if (owner && hasFullSessionAccess(readModel, thread, owner)) {
    return { mode: "tree", canRevise: false, visibleHeadRevisionId: artifact.headRevisionId };
  }
  const pinnedRevisions = catalog.pinnedRevisionIds(thread.id, artifact.id, now);
  if (pinnedRevisions.length > 0) {
    return {
      mode: "pinned",
      canRevise: false,
      visibleHeadRevisionId: pinnedRevisions[0]!,
      allowedRevisionIds: new Set(pinnedRevisions),
    };
  }
  return null;
}

/** Whether `thread` is authorized to read the specific `revisionId` of `artifact`. */
export function isArtifactRevisionAuthorized(
  readModel: ReadModel,
  catalog: Pick<ResourceCatalog, "pinnedRevisionIds">,
  thread: Thread,
  artifact: Artifact,
  revisionId: string,
  now?: number,
): boolean {
  const access = authorizeArtifactAccess(readModel, catalog, thread, artifact, now);
  if (!access) return false;
  if (access.mode === "pinned") return access.allowedRevisionIds.has(revisionId);
  return true;
}
