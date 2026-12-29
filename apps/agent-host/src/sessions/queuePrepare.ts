import type { Command, ProviderId } from "@suco/protocol";
import type { ProviderRegistry } from "../harnesses/registry.ts";
import { EffectDeferred, type EffectHandler } from "../orchestration/effects.ts";
import type { Orchestrator } from "../orchestration/orchestrator.ts";
import type { SessionManager } from "./manager.ts";

export const QUEUE_PREPARE_EFFECT = "queue.prepare";

const CHECKING_WAIT_BUDGET_MS = 25_000;

interface QueuePreparePayload {
  threadId: string;
  entryId: string;
  prepareId: string;
  targetProvider: ProviderId;
  workspaceId: string;
  workspaceVersion: number;
}

/** Drain only pre-upgrade outbox jobs. New messages resolve skills during normal delivery. */
export function queuePrepareHandler(
  orchestrator: Orchestrator,
  providers: ProviderRegistry,
  sessions: SessionManager,
): EffectHandler {
  return async (raw, ctx): Promise<Command[]> => {
    const payload = raw as QueuePreparePayload;
    const read = orchestrator.readModel;
    const isStillCurrent = (): boolean => {
      const currentThread = read.thread(payload.threadId);
      if (!currentThread || currentThread.archivedAt !== null) return false;
      const currentEntry = read.queueEntry(payload.entryId);
      if (
        !currentEntry ||
        currentEntry.threadId !== currentThread.id ||
        !currentEntry.preparing ||
        currentEntry.pausedAt !== null ||
        currentEntry.steering
      ) {
        return false;
      }
      return read.queuePrepareId(currentEntry.id) === payload.prepareId;
    };

    if (!isStillCurrent()) return [];
    const thread = read.thread(payload.threadId)!;
    const entry = read.queueEntry(payload.entryId);
    if (!entry) return [];

    const resolveCmd = (outcome: "ready" | "check_failed"): Command[] => [
      {
        type: "queue.prepareResolved",
        threadId: payload.threadId,
        entryId: payload.entryId,
        prepareId: payload.prepareId,
        targetProvider: payload.targetProvider,
        workspaceId: payload.workspaceId,
        workspaceVersion: payload.workspaceVersion,
        outcome,
      },
    ];

    const workspace = read.workspace(payload.workspaceId);
    if (!workspace || thread.workspaceId !== payload.workspaceId || workspace.version !== payload.workspaceVersion) {
      // Decider detects stale workspace and advances against the latest state.
      return resolveCmd("check_failed");
    }

    if (
      providers.isDisabled(payload.targetProvider) ||
      providers.isUpdating(payload.targetProvider) ||
      providers.identityChangedSince(payload.targetProvider, entry.createdAt)
    ) {
      return resolveCmd("check_failed");
    }
    try {
      providers.assertAdmission(payload.targetProvider);
    } catch {
      return resolveCmd("check_failed");
    }
    const snapshot = providers.snapshot(payload.targetProvider);
    if (!snapshot) return resolveCmd("check_failed");
    if (snapshot.status.state === "checking") {
      const now = ctx.now ?? Date.now();
      const waitedMs = ctx.firstDeferredAt != null ? now - ctx.firstDeferredAt : 0;
      const maxAttempts = ctx.maxAttempts ?? 5;
      if (waitedMs >= CHECKING_WAIT_BUDGET_MS || ctx.attempt >= maxAttempts) {
        return resolveCmd("check_failed");
      }
      throw new EffectDeferred(`provider ${payload.targetProvider} is still checking`, {
        delayMs: 500,
        maxWaitMs: CHECKING_WAIT_BUDGET_MS + 5_000,
      });
    }
    if (snapshot.status.state !== "ready") {
      return resolveCmd("check_failed");
    }
    try {
      sessions.verifyQueueGrant(payload.threadId, payload.entryId);
      if (workspace.kind === "scratch") await sessions.workingDirectory(thread);
      else sessions.workingPath(thread);
      if (!isStillCurrent()) return [];
      if (providers.identityChangedSince(payload.targetProvider, entry.createdAt)) {
        return resolveCmd("check_failed");
      }
      providers.assertAdmission(payload.targetProvider);
      if (providers.snapshot(payload.targetProvider)?.status.state !== "ready") {
        return resolveCmd("check_failed");
      }
      sessions.verifyQueueGrant(payload.threadId, payload.entryId);
      return resolveCmd("ready");
    } catch {
      return isStillCurrent() ? resolveCmd("check_failed") : [];
    }
  };
}
