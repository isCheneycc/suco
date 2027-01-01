import { relative, resolve, sep } from "node:path";
import {
  type CheckoutIdentity,
  type Command,
  type Turn,
  type TurnCapture,
  type TurnFileChange,
  projectRelativePath,
} from "@suco/protocol";
import type { EffectHandler } from "../orchestration/effects.ts";
import type { Orchestrator } from "../orchestration/orchestrator.ts";
import type { ReadModel } from "../orchestration/readModel.ts";
import { hasOmittedFileChanges } from "../sessions/toolPolicy.ts";
import { fileKeys, fileVersion, overlap, resolveCheckout } from "../workspaces/checkoutIdentity.ts";
import { type CaptureBaselines, type Checkpoints, CheckpointUnavailable } from "./checkpoints.ts";
import { repoPaths } from "./delta.ts";
import type { PeerCaptureFileEvidence } from "./fileEvidence.ts";

type Evidence = TurnFileChange["toolEvidence"];
type Snapshot = Awaited<ReturnType<Checkpoints["capture"]>>;

/** Use the log's turn boundaries, never wall-clock time or the last-writer projection.
 * An edit can predate the tool effect and an alias can disappear before that effect runs. */
function evidence(read: ReadModel, turn: Turn, identity: CheckoutIdentity) {
  const records = read.restoreRecords(turn.id, { includeCommands: true });
  const unresolvedCommands = new Map<string, { threadId: string; sequence: number }>();
  function mayOverlap(threadId: string, sequence: number) {
    try {
      const thread = read.thread(threadId);
      const workspace = thread ? read.requireWorkspace(thread.workspaceId) : read.formerWorkspace(threadId, sequence);
      return !workspace || overlap(identity, resolveCheckout(workspace));
    } catch {
      return true;
    }
  }
  const mine = new Map<string, Evidence>();
  const peers = new Set<string>();
  const observedAdds = new Map<string, PeerCaptureFileEvidence[]>();
  const settled = new Set<string>();
  for (const { source } of records) {
    if (source.type !== "files.touched" || source.payload.turnId !== turn.id || source.payload.source !== "tool")
      continue;
    for (const key of source.payload.identities ?? []) settled.add(key.physicalKey);
  }
  const current = new Map<string, ReturnType<ReadModel["item"]>>();
  let missing = false;
  for (const { source, settled: done, sequence } of records) {
    if (source.type === "turn.completed") {
      if (source.payload.turnId === turn.id) {
        // A running peer can have written through a command with no per-file
        // record. Until its delta is known, the last tool version is insufficient.
        for (const pending of unresolvedCommands.values())
          if (mayOverlap(pending.threadId, pending.sequence)) missing = true;
        return { mine, peers, observedAdds, missing };
      }
      const ranCommand = unresolvedCommands.delete(source.payload.turnId);
      const peer = read.peerCapture(source.payload.turnId);
      if (
        !done ||
        !peer?.beforeTree ||
        !peer.afterTree ||
        (peer.status !== "captured" && peer.status !== "incomplete")
      ) {
        if (mayOverlap(source.payload.threadId, sequence)) missing = true;
        continue;
      }
      for (const file of peer.files) {
        const { physicalKey, oldPhysicalKey } = file;
        if (!physicalKey || (file.oldRepoPath && !oldPhysicalKey)) missing = true;
        if (oldPhysicalKey) peers.add(oldPhysicalKey);
        if (!physicalKey) continue;
        // Matching snapshots do not rule out a command writing into our new file.
        // Only consider a passive observation if this peer ran no recorded command.
        if (!ranCommand && file.changeType === "add" && file.peerTouched && !file.hasToolEvidence) {
          const list = observedAdds.get(physicalKey) ?? [];
          list.push(file);
          observedAdds.set(physicalKey, list);
        } else peers.add(physicalKey);
      }
      continue;
    }
    if (source.type !== "item.recorded") continue;
    const { item, physicalKeys, fileVersions } = source.payload;
    if (item.kind !== "tool_call") continue;
    if (item.tool.kind === "command" && item.turnId !== turn.id)
      unresolvedCommands.set(item.turnId, { threadId: item.threadId, sequence });
    if (item.tool.kind !== "file_change") continue;
    if (!physicalKeys || physicalKeys.length !== item.tool.changes.length || hasOmittedFileChanges(item.tool.changes)) {
      missing = true;
      continue;
    }
    if (item.turnId !== turn.id) {
      for (const key of physicalKeys) peers.add(key);
      continue;
    }
    if (!current.has(item.id)) current.set(item.id, read.item(item.id));
    const live = current.get(item.id);
    if (
      !fileVersions ||
      fileVersions.length !== item.tool.changes.length ||
      !done ||
      live?.kind !== "tool_call" ||
      live.status !== "completed" ||
      live.turnId !== turn.id ||
      JSON.stringify(live.tool) !== JSON.stringify(item.tool)
    ) {
      missing = true;
      continue;
    }
    for (const [i, edit] of item.tool.changes.entries()) {
      const physicalKey = physicalKeys[i]!;
      const abs = resolve(identity.workspaceRoot.realpath, edit.path);
      const repoPath = projectRelativePath(relative(identity.root.realpath, abs).split(sep).join("/"));
      if (!repoPath || !settled.has(physicalKey)) {
        missing = true;
        continue;
      }
      const list = mine.get(repoPath) ?? [];
      list.push({ itemId: item.id, repoPath, physicalKey, change: edit.change, fileVersion: fileVersions[i]! });
      mine.set(repoPath, list);
    }
  }
  throw new Error("missing turn completion");
}

/** Replay each endpoint independently. Git can collapse delete + add into modify
 * or combine two independent paths into a rename. Neither proves the tool sequence. */
function matchesOperations(edits: Evidence, change: Snapshot["delta"][number], path: string) {
  const rename = change.changeType === "rename";
  const source = path === change.oldRepoPath;
  let present = rename ? source : change.beforePresent;
  for (const edit of edits) {
    switch (edit.change) {
      case "modify":
        if (!present) return false;
        break;
      case "delete":
        if (!present) return false;
        present = false;
        break;
      case "add":
        if (present) return false;
        present = true;
        break;
      case "rename":
        if (!rename || present !== source) return false;
        present = !source;
        break;
    }
  }
  return present === (rename ? !source : change.afterPresent);
}

function attribute(
  read: ReadModel,
  turn: Turn,
  identity: CheckoutIdentity,
  snapshot: Snapshot,
  baselines: CaptureBaselines | null,
) {
  const { mine, peers, observedAdds, missing } = evidence(read, turn, identity);
  const files: TurnFileChange[] = snapshot.delta.map((change) => {
    const paths = repoPaths(change);
    const keys = paths.map((path) => {
      try {
        return fileKeys(identity, [resolve(identity.root.realpath, path)])[0]!.physicalKey;
      } catch {
        return null;
      }
    });
    const toolEvidence = paths.flatMap((path) => mine.get(path) ?? []);
    const verified =
      !missing &&
      paths.every((path, i) => {
        const edits = mine.get(path);
        if (!edits?.length || !keys[i] || edits.some((e) => e.physicalKey !== keys[i])) return false;
        try {
          if (edits.at(-1)!.fileVersion !== fileVersion(resolve(identity.root.realpath, path))) return false;
        } catch {
          return false;
        }
        return matchesOperations(edits, change, path);
      });
    const peerTouched = keys.some(
      (key) =>
        key !== null &&
        (peers.has(key) ||
          observedAdds.get(key)?.some(
            (other) =>
              !verified ||
              change.changeType !== "add" ||
              // The verified version must be the creation itself. A later tool
              // could have preserved an unreported edit between the two writes.
              toolEvidence.length !== 1 ||
              other.afterDigest !== change.afterDigest ||
              other.afterMode !== change.afterMode,
          )),
    );
    const headState = baselines?.headStates.get(change.repoPath);
    const oldHeadState = change.oldRepoPath !== null ? baselines?.headStates.get(change.oldRepoPath) : undefined;
    const indexState = baselines?.indexStates?.get(change.repoPath);
    const oldIndexState = change.oldRepoPath !== null ? baselines?.indexStates?.get(change.oldRepoPath) : undefined;
    return {
      ...change,
      toolEvidence,
      runtimeEvidence: {
        physicalKey: keys.at(-1)!,
        oldPhysicalKey: keys.length === 2 ? keys[0]! : null,
        ...(headState !== undefined ? { headState } : {}),
        ...(oldHeadState !== undefined ? { oldHeadState } : {}),
        ...(indexState !== undefined ? { indexState } : {}),
        ...(oldIndexState !== undefined ? { oldIndexState } : {}),
      },
      peerTouched,
      attribution: peerTouched ? "conflict" : verified ? "confirmed" : "unknown",
      attributionReason: peerTouched ? "peer_touch" : verified ? null : "unverified_tool_evidence",
    };
  });
  return { files, complete: !missing && files.every((f) => f.attribution === "confirmed") };
}

/** The outbox id is a stable monotonic capture version, independent of task generations.
 * The capture commits atomically with the outbox receipt. */
export function captureHandler(
  orchestrator: Orchestrator,
  checkpoints: Checkpoints,
  waitForEnd: (id: string) => Promise<void>,
): EffectHandler {
  return async (payload, { effectId }): Promise<Command[]> => {
    const read = orchestrator.readModel;
    const { turnId, capture } = payload as { turnId: string; capture?: unknown };
    // Outbox rows from earlier schemas have no capture contract.
    if (capture !== true) return [];
    await waitForEnd(turnId);
    const turn = read.turn(turnId);
    if (!turn || turn.completedAt === null || (read.turnCapture(turnId)?.set.captureVersion ?? 0) >= effectId)
      return [];
    const workspace = read.requireWorkspace(turn.workspaceId);
    const result: TurnCapture = {
      set: {
        id: `capture-${effectId}`,
        environmentId: orchestrator.environmentId,
        workspaceId: turn.workspaceId,
        workspaceVersion: turn.workspaceVersion,
        checkoutId: null,
        turnId,
        captureVersion: effectId,
        beforeRef: null,
        afterRef: null,
        beforeTree: null,
        afterTree: null,
        scopePrefix: "",
        status: "unavailable",
        complete: false,
        failureReason: "no_project",
        createdAt: turn.completedAt,
        updatedAt: Date.now(),
      },
      files: [],
    };
    const set = result.set;
    try {
      if (workspace.kind !== "scratch") {
        const identity = resolveCheckout(workspace);
        set.checkoutId = identity.checkoutId;
        if (identity.kind !== "git") throw new CheckpointUnavailable("not a Git checkout");
        const { delta, ...snapshot } = await checkpoints.capture(workspace.path, turnId);
        // Complete all async Git baseline reads before re-verifying workspace/checkout identity and running
        // synchronous attribution so the final safety segment stays free of async yields.
        const baselines = delta.length > 0 ? await checkpoints.captureBaselines(identity, delta, turnId) : null;
        const currentWorkspace = read.requireWorkspace(workspace.id);
        if (
          currentWorkspace.version !== turn.workspaceVersion ||
          currentWorkspace.environmentId !== orchestrator.environmentId ||
          JSON.stringify(resolveCheckout(currentWorkspace)) !== JSON.stringify(identity)
        )
          throw new CheckpointUnavailable("workspace changed during capture");
        Object.assign(set, snapshot);
        const classified = attribute(read, turn, identity, { delta, ...snapshot }, baselines);
        result.files = classified.files;
        set.complete = classified.complete;
        set.status = set.complete ? "captured" : "incomplete";
        set.failureReason = set.complete ? null : "unverified_attribution";
      }
    } catch (error) {
      set.status = error instanceof CheckpointUnavailable ? "unavailable" : "failed";
      set.failureReason = error instanceof Error ? error.message : String(error);
    }
    return [{ type: "files.captureTurn", capture: result }];
  };
}
