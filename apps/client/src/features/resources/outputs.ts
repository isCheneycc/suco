import { cleanup, effect, signal, untracked } from "nsh";
import type { ArtifactRef, ResourceRef, RpcResult } from "@suco/protocol/client";
import { contentVisible } from "../../platform/visibility.ts";
import { connection } from "../../services/host.ts";
import { LatestRequests } from "../../stores/changes.ts";
import { deviceCache, onOrchestrationEvent, onOrchestrationReset, orchestration } from "../../stores/host.ts";
import { followVersions } from "../../stores/workbench.ts";
import { updateWorkbench, workbench } from "../../stores/workbenchState.ts";

type Outputs = RpcResult<"artifacts.outputs">;
type Load = { status: "ready"; items: Outputs; versions: Map<string, number> } | { status: "failed"; error: unknown };

const loads = signal(new Map<string, Load>());
const users = new Map<string, number>();
const latest = new LatestRequests();
export const outputsOf = (id: string) => loads().get(id);
const deliveredIn = (id: string) => {
  const load = outputsOf(id);
  return load?.status === "ready" ? load.items : undefined;
};

export function outputVersion(id: string, resource: ResourceRef) {
  if (resource.kind !== "artifact_revision") return;
  const load = outputsOf(id);
  return load?.status === "ready" ? load.versions.get(resource.revisionId) : undefined;
}

/** Every delivered version of an artifact, oldest first. */
export const outputRevisions = (id: string, resource: ArtifactRef) =>
  deliveredIn(id)?.find((output) => output.ref.artifactId === resource.artifactId)?.revisions ?? [];

export async function refreshOutputs(threadId: string) {
  if (!users.has(threadId)) return;
  const request = latest.next(threadId);
  let load: Load;
  try {
    const items = await connection.request("artifacts.outputs", { threadId });
    const versions = new Map<string, number>();
    for (const { revisions } of items) {
      if (revisions.length > 1) revisions.forEach(({ ref }, index) => versions.set(ref.revisionId, index + 1));
    }
    load = { status: "ready", items, versions };
  } catch (error) {
    load = { status: "failed", error };
  }
  if (latest.isLatest(threadId, request)) loads.update((previous) => new Map(previous).set(threadId, load));
}

// Share one inventory between the conversation and its docked or floating overview.
export function watchOutputs(threadId: () => string) {
  const visible = contentVisible();
  effect(() => {
    if (!visible() || connection.status().phase !== "ready") return;
    const id = threadId();
    const count = users.get(id) ?? 0;
    users.set(id, count + 1);
    if (!count) untracked(() => void refreshOutputs(id));
    cleanup(() => {
      const remaining = (users.get(id) ?? 1) - 1;
      if (remaining) return void users.set(id, remaining);
      users.delete(id);
      latest.forget(id);
      const next = new Map(untracked(loads));
      next.delete(id);
      loads.set(next);
    });
  });
}

/** Moves the open artifact tabs along as versions are delivered or rolled back. */
export function watchOutputTabs() {
  effect(() => {
    const stack = workbench();
    const next = stack && followVersions(stack, deliveredIn);
    if (next && next !== stack) untracked(() => updateWorkbench(() => next, next.ownerThreadId));
  });
}

onOrchestrationEvent((event) => {
  switch (event.type) {
    case "item.recorded": {
      const { item } = event.payload;
      // A replacement can remove the last reference. The event only carries the new content.
      if (
        item.kind === "assistant_message" ||
        item.kind === "artifact_delivery" ||
        (item.kind === "tool_call" && item.resources?.length)
      )
        void refreshOutputs(item.threadId);
      break;
    }
    case "thread.rolledBack":
    case "turn.completed":
      void refreshOutputs(event.payload.threadId);
      break;
  }
});
onOrchestrationReset(() => {
  const { threads } = untracked(orchestration);
  for (const id of users.keys()) if (threads.has(id)) void refreshOutputs(id);
});
deviceCache.onClear(() => {
  latest.clear();
  loads.set(new Map());
});
