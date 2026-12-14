// Test-only builders shared by the store tests.
import type { Thread, Workspace } from "@suco/protocol";

const MODEL = { provider: "claude", model: "m", effort: null, speed: null, ultracode: false } as const;

export function thread(id: string, patch: Partial<Thread> = {}): Thread {
  return {
    id,
    projectId: null,
    title: id,
    parentThreadId: null,
    workspaceId: "w",
    rootThreadId: id,
    depth: 0,
    origin: "user",
    model: MODEL,
    permissionMode: "ask",
    pinnedAt: null,
    archivedAt: null,
    archivedWith: null,
    contextClearPending: false,
    userMessagedAt: null,
    promotedAt: null,
    parentSummaryThrough: null,
    parentSummaryAfter: null,
    groupId: null,
    createdAt: 1,
    updatedAt: 1,
    ...patch,
  };
}

export const workspace: Workspace = {
  id: "w",
  projectId: "p",
  environmentId: "fd6c5ecc-f84d-434a-95dd-24d008ec070a",
  kind: "local",
  version: 1,
  path: "/p",
  baseRef: null,
  branch: null,
  checkoutId: null,
  managed: false,
  deliveryState: "active",
  sourceWorkspaceId: null,
  createdAt: 1,
  updatedAt: 1,
};
