import type { Command, OrchestrationEvent, ProviderId } from "@suco/protocol";
import type { ProviderRegistry } from "../harnesses/registry.ts";
import { EffectDeferred, type EffectHandler } from "../orchestration/effects.ts";
import type { Orchestrator } from "../orchestration/orchestrator.ts";
import type { EffectDraft } from "../orchestration/types.ts";
import type { SessionManager } from "./manager.ts";

export const QUEUE_PREPARE_EFFECT = "queue.prepare";

const CHECKING_WAIT_BUDGET_MS = 25_000;
const DEFAULT_OVERLAY_WAIT_TIMEOUT_MS = 5_000;

interface QueuePreparePayload {
  threadId: string;
  entryId: string;
  prepareId: string;
  targetProvider: ProviderId;
  workspaceId: string;
  workspaceVersion: number;
}

export interface QueuePrepareHandlerOptions {
  /** Maximum time to wait for a freshly opened session's live overlay (e.g. ACP `available_commands_update`). */
  overlayWaitTimeoutMs?: number;
}

/** Enqueues an idempotent outbox verification job whenever a front-of-queue skill entry enters `preparing`. */
export function queuePrepareReactor(event: OrchestrationEvent): EffectDraft[] {
  if (event.type !== "queue.prepareRequested") return [];
  return [{ kind: QUEUE_PREPARE_EFFECT, payload: event.payload }];
}

/**
 * Outbox handler for `queue.prepare`: verifies a front-of-queue entry's explicit skill mentions against
 * the target provider/workspace (including live session overlay when the provider declares `readSessionOverlay`)
 * via `SkillResolver` and commits `queue.prepareResolved`.
 * - Defers cleanly (`EffectDeferred`) while the target provider is `"checking"`, committing `"check_failed"`
 *   before the worker's wait budget expires so `preparing` can never stick permanently.
 * - Explicitly distinguishes "live session overlay not yet received (`null`)" from "live empty overlay (`[]`)",
 *   bounding the wait and committing `"check_failed"` on timeout instead of falling back to stale disk catalogs.
 * - Separates confirmed missing/ambiguous skills (`"unavailable"` -> `skill_unavailable`) from transient
 *   provider/workspace/discovery failures (`"check_failed"` -> `skill_check_failed`), never swallowing a queued
 *   message into a failed turn.
 */
export function queuePrepareHandler(
  orchestrator: Orchestrator,
  providers: ProviderRegistry,
  sessions: SessionManager,
  options: QueuePrepareHandlerOptions = {},
): EffectHandler {
  const overlayWaitTimeoutMs = options.overlayWaitTimeoutMs ?? DEFAULT_OVERLAY_WAIT_TIMEOUT_MS;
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
    const entry = read.queueEntry(payload.entryId)!;

    const resolveCmd = (outcome: "ready" | "unavailable" | "check_failed"): Command[] => [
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
      // Decider detects stale workspace and automatically re-prepares against the latest state.
      return resolveCmd("check_failed");
    }

    if (providers.isDisabled(payload.targetProvider) || providers.isUpdating(payload.targetProvider)) {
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
    const discovery = providers.skills.discovery(payload.targetProvider);
    if (!discovery) {
      return resolveCmd("check_failed");
    }

    try {
      sessions.verifyQueueGrant(payload.threadId, payload.entryId);
      const cwd = workspace.kind === "scratch" ? await sessions.workingDirectory(thread) : sessions.workingPath(thread);
      let nativeThreadId = sessions.commandSessionId(thread.id, payload.targetProvider);
      if (discovery.readSessionOverlay) {
        const targetModel = entry.guest?.model ?? thread.model;
        if (targetModel.provider !== payload.targetProvider) {
          return isStillCurrent() ? resolveCmd("check_failed") : [];
        }
        nativeThreadId = await sessions.prepareCommandSession(thread.id, targetModel, {
          guest: entry.guest !== null,
          entryId: payload.entryId,
          prepareId: payload.prepareId,
        });
        if (!isStillCurrent()) return [];
        if (!nativeThreadId) return resolveCmd("check_failed");
        if (discovery.readSessionOverlay(cwd, nativeThreadId) === null) {
          if (discovery.waitForSessionOverlay) {
            await discovery.waitForSessionOverlay(cwd, nativeThreadId, overlayWaitTimeoutMs);
          }
          if (!isStillCurrent()) return [];
          if (discovery.readSessionOverlay(cwd, nativeThreadId) === null) {
            return resolveCmd("check_failed");
          }
        }
      }
      sessions.verifyQueueGrant(payload.threadId, payload.entryId);
      const resolved = await providers.skillResolver.resolveMentions(
        payload.targetProvider,
        {
          cwd,
          nativeThreadId,
          fresh: true,
          requireSessionOverlay: Boolean(discovery.readSessionOverlay),
        },
        entry.text,
        entry.skills,
      );
      if (!isStillCurrent()) return [];
      sessions.verifyQueueGrant(payload.threadId, payload.entryId);
      if (resolved.ok) return resolveCmd("ready");
      return resolveCmd(resolved.failureKind === "skill_check_failed" ? "check_failed" : "unavailable");
    } catch {
      return isStillCurrent() ? resolveCmd("check_failed") : [];
    }
  };
}
