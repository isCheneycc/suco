// Shared reactive cache and dialog coordinator for provider workspace folder trust
// (`providers.workspaceTrust` / `providers.trustWorkspace`).
import { signal, untracked } from "nsh";
import type { ProviderId, RpcParams, WorkspaceTrustState } from "@suco/protocol/client";

import { connection, describeFailure } from "../services/host.ts";
import { deviceCache, orchestration, providers } from "./host.ts";
import { tr } from "./i18n.ts";
import { isProviderDisabled, isProviderReadyForWork } from "./providerMeta.ts";
import { showToast } from "./toast.ts";
import { ensureWorkspaceCommands, invalidateWorkspaceCommands } from "./workspaceCommands.ts";
import {
  canGrantWorkspaceTrust,
  resolveWorkspaceTrustTarget,
  shouldConfirmWorkspaceTrustInDialog,
  workspaceTrustCacheKey,
  workspaceTrustEntryFromStatus,
  workspaceTrustRevision,
  type WorkspaceTrustEntry,
  type WorkspaceTrustResolvedTarget,
  type WorkspaceTrustRpcTarget,
} from "./workspaceTrustLogic.ts";

interface CacheEntry {
  revision: string;
  requestId: number;
  state: WorkspaceTrustEntry;
}

interface InFlightCheck {
  fresh: boolean;
  revision: string;
  requestId: number;
  promise: Promise<WorkspaceTrustEntry | null>;
}

export interface WorkspaceTrustPrompt {
  opening: number;
  provider: ProviderId;
  target: WorkspaceTrustRpcTarget;
  targetPath: string;
  workspaceName: string;
  workspaceKey: string;
  /** Non-empty Host confirmation token; transiently `null` only while re-checking after a failed grant. */
  confirmationToken: string | null;
  commandTarget?: RpcParams<"providers.workspaceCommands"> | null;
}

export interface OpenWorkspaceTrustPrompt {
  provider: ProviderId;
  target: WorkspaceTrustRpcTarget;
  targetPath: string;
  workspaceName: string;
  workspaceKey: string;
  confirmationToken: string;
  commandTarget?: RpcParams<"providers.workspaceCommands"> | null;
}

export interface TrustWorkspaceRequest {
  provider: ProviderId;
  target: WorkspaceTrustRpcTarget;
  workspaceKey: string;
  confirmationToken: string;
  targetPath?: string | null;
}

export interface TrustWorkspaceOptions {
  commandTarget?: RpcParams<"providers.workspaceCommands"> | null;
  disabledProviders?: readonly ProviderId[] | null;
}

export type TrustWorkspaceResult =
  | { ok: true; reopenedSessions: number; activeSessionPendingReload: boolean }
  | { ok: false; error: string };

const cache = signal<ReadonlyMap<string, CacheEntry>>(new Map());
const dismissedKeys = signal<ReadonlySet<string>>(new Set());
const grantingKeys = signal<ReadonlySet<string>>(new Set());
const promptSignal = signal<WorkspaceTrustPrompt | null>(null);

const inFlightChecks = new Map<string, InFlightCheck>();
const inFlightGrants = new Map<string, Promise<TrustWorkspaceResult>>();
let nextRequestId = 0;
let nextOpening = 0;

/** Reactive check for an authenticated local desktop Host session (same machine). */
export function isLocalDesktopSession(): boolean {
  if (connection.status().phase !== "ready") return false;
  const session = connection.resourceSession();
  return session !== null && session.sameMachine !== false;
}

/**
 * Resolves the workspace-trust target for `provider` + thread/project context, or `null` when not on a local
 * desktop session, targeting a scratch workspace, or when the provider is disabled or not yet ready.
 */
export function workspaceTrustTargetFor(
  provider: ProviderId | null | undefined,
  context: { threadId?: string | null; projectId?: string | null },
): WorkspaceTrustResolvedTarget | null {
  const orch = orchestration();
  return resolveWorkspaceTrustTarget({
    provider,
    threadId: context.threadId,
    projectId: context.projectId,
    threads: orch.threads,
    projects: orch.projects,
    workspaces: orch.workspaces,
    snapshots: providers(),
    disabledProviders: orch.settings.disabledProviders,
    isLocalDesktop: isLocalDesktopSession(),
  });
}

/** Pure reactive read of the cached trust state for `target` (never writes signals). */
export function getWorkspaceTrust(target: WorkspaceTrustResolvedTarget | null): WorkspaceTrustEntry | null {
  if (!target) return null;
  const snapshot = providers()?.find((p) => p.provider === target.provider);
  if (!snapshot || !isProviderReadyForWork(snapshot)) return null;
  const key = workspaceTrustCacheKey(target.provider, target.workspaceKey);
  const revision = workspaceTrustRevision(snapshot, target.workspaceVersion, target.workspacePath);
  const entry = cache().get(key);
  if (entry && entry.revision === revision) return entry.state;
  return null;
}

export function dismissedWorkspaceTrustKeys(): ReadonlySet<string> {
  return dismissedKeys();
}

export function isTrustingWorkspace(provider: ProviderId, workspaceKey: string): boolean {
  return grantingKeys().has(workspaceTrustCacheKey(provider, workspaceKey));
}

export function activeTrustPrompt(): WorkspaceTrustPrompt | null {
  return promptSignal();
}

/**
 * Ensures folder-trust status for `target` is loaded for the current revision. Deduplicates concurrent requests
 * and discards late responses after reset or newer writes (such as a completed trust grant).
 */
export function ensureWorkspaceTrust(
  target: WorkspaceTrustResolvedTarget | null,
  options: { fresh?: boolean; force?: boolean } = {},
): Promise<WorkspaceTrustEntry | null> {
  if (!target || !isLocalDesktopSession()) return Promise.resolve(null);
  const snaps = providers();
  const orch = orchestration();
  const snapshot = snaps?.find((p) => p.provider === target.provider);
  if (
    !snapshot ||
    !isProviderReadyForWork(snapshot) ||
    isProviderDisabled(target.provider, orch.settings.disabledProviders)
  ) {
    return Promise.resolve(null);
  }

  const key = workspaceTrustCacheKey(target.provider, target.workspaceKey);
  const revision = workspaceTrustRevision(snapshot, target.workspaceVersion, target.workspacePath);
  const existing = untracked(cache).get(key);
  const pending = inFlightChecks.get(key);
  const fresh = !!(options.fresh || options.force);

  if (!options.force) {
    if (pending && pending.revision === revision && (!fresh || pending.fresh)) return pending.promise;
    if (!options.fresh && existing && existing.revision === revision) {
      return Promise.resolve(existing.state);
    }
  }

  const requestId = ++nextRequestId;
  const fallbackPath = existing?.revision === revision ? existing.state.targetPath : target.workspacePath;
  const next = new Map(untracked(cache));
  next.set(key, {
    revision,
    requestId,
    state: { status: "loading", canGrant: false, targetPath: fallbackPath, confirmationToken: null },
  });
  cache.set(next);

  const epoch = deviceCache.capture();
  const params: RpcParams<"providers.workspaceTrust"> = fresh ? { ...target.rpcTarget, fresh: true } : target.rpcTarget;
  const promise = connection.request("providers.workspaceTrust", params).then(
    (status): WorkspaceTrustEntry | null => {
      if (inFlightChecks.get(key)?.requestId === requestId) inFlightChecks.delete(key);
      if (!epoch()) return null;
      const cur = untracked(cache).get(key);
      if (cur?.requestId !== requestId) return cur?.state ?? null;
      const state = workspaceTrustEntryFromStatus(status, target.workspacePath);
      const updated = new Map(untracked(cache));
      updated.set(key, { revision, requestId, state });
      cache.set(updated);
      if (state.status === "trusted") {
        clearDismissedKeys([key]);
        closeMatchingPrompt(target.provider, key, state.targetPath);
      } else if (state.status === "not_applicable") {
        closeMatchingPrompt(target.provider, key, state.targetPath);
      } else if (canGrantWorkspaceTrust(state)) {
        const currentPrompt = untracked(promptSignal);
        if (
          currentPrompt &&
          currentPrompt.confirmationToken === null &&
          workspaceTrustCacheKey(currentPrompt.provider, currentPrompt.workspaceKey) === key
        ) {
          promptSignal.set({
            ...currentPrompt,
            targetPath: state.targetPath ?? currentPrompt.targetPath,
            confirmationToken: state.confirmationToken,
          });
        }
      }
      return state;
    },
    (error: unknown): WorkspaceTrustEntry | null => {
      if (inFlightChecks.get(key)?.requestId === requestId) inFlightChecks.delete(key);
      if (!epoch()) return null;
      const cur = untracked(cache).get(key);
      if (cur?.requestId !== requestId) return cur?.state ?? null;
      const state: WorkspaceTrustEntry = {
        status: "error",
        canGrant: false,
        targetPath: target.workspacePath,
        confirmationToken: null,
        error: describeFailure(error),
      };
      const updated = new Map(untracked(cache));
      updated.set(key, { revision, requestId, state });
      cache.set(updated);
      return state;
    },
  );
  inFlightChecks.set(key, { fresh, revision, requestId, promise });
  return promise;
}

/**
 * Reconciles the trust cache with an authoritative `workspaceTrust` state reported by `providers.workspaceCommands`
 * (for example, recovering from an earlier probe error or after external trust changes in the provider CLI).
 */
export function syncWorkspaceTrustFromCatalog(
  target: WorkspaceTrustResolvedTarget | null,
  state: WorkspaceTrustState,
): void {
  if (!target) return;
  const snapshot = untracked(providers)?.find((p) => p.provider === target.provider);
  if (!snapshot || !isProviderReadyForWork(snapshot)) return;
  const key = workspaceTrustCacheKey(target.provider, target.workspaceKey);
  const revision = workspaceTrustRevision(snapshot, target.workspaceVersion, target.workspacePath);
  const cur = untracked(cache).get(key);

  if (state === "untrusted") {
    const curState = cur?.revision === revision ? cur.state : null;
    if (
      !curState ||
      curState.status === "error" ||
      curState.status === "trusted" ||
      curState.status === "not_applicable" ||
      (curState.status === "untrusted" && !curState.confirmationToken)
    ) {
      void ensureWorkspaceTrust(target, { fresh: true });
    }
    return;
  }

  if (cur?.revision === revision && cur.state.status === state) return;
  const requestId = ++nextRequestId;
  inFlightChecks.delete(key);
  const next = new Map(untracked(cache));
  next.set(key, {
    revision,
    requestId,
    state:
      state === "trusted"
        ? {
            status: "trusted",
            canGrant: false,
            targetPath: cur?.state.targetPath ?? target.workspacePath,
            confirmationToken: null,
          }
        : { status: "not_applicable", canGrant: false, targetPath: null, confirmationToken: null },
  });
  cache.set(next);
  if (state === "trusted") {
    clearDismissedKeys([key]);
    closeMatchingPrompt(target.provider, key, cur?.state.targetPath ?? target.workspacePath);
  }
}

export function openWorkspaceTrustDialog(prompt: OpenWorkspaceTrustPrompt, options: { auto?: boolean } = {}): void {
  if (options.auto && untracked(promptSignal) !== null) return;
  promptSignal.set({ ...prompt, opening: ++nextOpening });
}

/** Closes the active trust dialog and remembers "Not Now" for this app run unless a grant is already in flight. */
export function dismissWorkspaceTrustDialog(): void {
  const current = untracked(promptSignal);
  if (!current) return;
  const key = workspaceTrustCacheKey(current.provider, current.workspaceKey);
  if (!untracked(grantingKeys).has(key)) {
    const next = new Set(untracked(dismissedKeys));
    if (!next.has(key)) {
      next.add(key);
      dismissedKeys.set(next);
    }
  }
  promptSignal.set(null);
}

function clearDismissedKeys(keys: readonly string[]): void {
  const current = untracked(dismissedKeys);
  if (keys.every((k) => !current.has(k))) return;
  const next = new Set(current);
  for (const k of keys) next.delete(k);
  dismissedKeys.set(next);
}

function closeMatchingPrompt(provider: ProviderId, key: string, targetPath: string | null): void {
  const current = untracked(promptSignal);
  if (!current || current.provider !== provider) return;
  const currentKey = workspaceTrustCacheKey(current.provider, current.workspaceKey);
  if (currentKey === key || (targetPath !== null && current.targetPath === targetPath)) {
    promptSignal.set(null);
  }
}

function resolveTargetSnapshot(rpcTarget: WorkspaceTrustRpcTarget): WorkspaceTrustResolvedTarget | null {
  return untracked(() =>
    workspaceTrustTargetFor(
      rpcTarget.provider,
      "threadId" in rpcTarget ? { threadId: rpcTarget.threadId } : { projectId: rpcTarget.projectId },
    ),
  );
}

function currentRevisionForTarget(
  provider: ProviderId,
  rpcTarget: WorkspaceTrustRpcTarget,
  fallbackPath: string,
): string {
  const snapshot = untracked(providers)?.find((p) => p.provider === provider);
  if (!snapshot) return "";
  const orch = untracked(orchestration);
  let ws;
  if ("threadId" in rpcTarget) {
    const thread = orch.threads.get(rpcTarget.threadId);
    ws = thread ? orch.workspaces.get(thread.workspaceId) : undefined;
  } else {
    const project = orch.projects.get(rpcTarget.projectId);
    ws = project ? orch.workspaces.get(project.defaultWorkspaceId) : undefined;
  }
  return workspaceTrustRevision(snapshot, ws?.version ?? 1, ws?.path ?? fallbackPath);
}

/**
 * Re-reads trust status and confirmation token after a failed grant (never retries writing),
 * updating any still-open dialog with the refreshed `targetPath` and `confirmationToken` so the user
 * can explicitly re-confirm the current directory.
 */
function refreshAfterGrantFailure(
  input: TrustWorkspaceRequest,
  key: string,
  epoch: () => boolean,
  options: TrustWorkspaceOptions,
): void {
  const openBefore = untracked(promptSignal);
  if (openBefore && workspaceTrustCacheKey(openBefore.provider, openBefore.workspaceKey) === key) {
    promptSignal.set({ ...openBefore, confirmationToken: null });
  }

  // Always drop the stale cached token immediately even when the connection is currently reconnecting,
  // so recovery re-fetches a fresh confirmation token once the Host is ready again.
  inFlightChecks.delete(key);
  nextRequestId++;
  const cachedBefore = untracked(cache);
  if (cachedBefore.has(key)) {
    const invalidated = new Map(cachedBefore);
    invalidated.delete(key);
    cache.set(invalidated);
  }

  const resolved = resolveTargetSnapshot(input.target);
  if (!resolved) return;
  void ensureWorkspaceTrust(resolved, { force: true }).then((refreshed) => {
    if (!epoch() || !refreshed || refreshed.status !== "trusted") return;
    // Prompt closing and token backfilling are handled centrally by `ensureWorkspaceTrust`;
    // only command-catalog reload is specific to recovering after a committed-then-failed grant.
    const disabledProviders = options.disabledProviders ?? untracked(orchestration).settings.disabledProviders;
    invalidateWorkspaceCommands(input.provider);
    void ensureWorkspaceCommands(options.commandTarget ?? input.target, {
      force: true,
      disabledProviders,
    });
  });
}

/**
 * Unified handler for quick-trust UI shortcuts (`/` menu footer and Overview row): opens the confirmation
 * dialog whenever the effective grant target differs from `target.workspacePath` (e.g. a wider parent git
 * root), otherwise grants directly and shows a toast if the request fails.
 */
export function requestWorkspaceTrust(
  target: WorkspaceTrustResolvedTarget,
  entry: WorkspaceTrustEntry | null | undefined,
  options: TrustWorkspaceOptions = {},
): "dialog" | "granting" | "noop" {
  if (!canGrantWorkspaceTrust(entry)) return "noop";
  const effectiveTargetPath = entry.targetPath ?? target.workspacePath;
  if (shouldConfirmWorkspaceTrustInDialog(target.workspacePath, effectiveTargetPath)) {
    openWorkspaceTrustDialog({
      provider: target.provider,
      target: target.rpcTarget,
      targetPath: effectiveTargetPath,
      workspaceName: target.workspaceName,
      workspaceKey: target.workspaceKey,
      confirmationToken: entry.confirmationToken,
      commandTarget: options.commandTarget,
    });
    return "dialog";
  }
  void trustWorkspace(
    {
      provider: target.provider,
      target: target.rpcTarget,
      workspaceKey: target.workspaceKey,
      targetPath: effectiveTargetPath,
      confirmationToken: entry.confirmationToken,
    },
    options,
  ).then((result) => {
    if (!result.ok) {
      showToast(tr("workspaceTrust.trustFailed", { error: result.error }), { tone: "error" });
    }
  });
  return "granting";
}

/**
 * Grants folder trust for `input.target` bound to `input.confirmationToken` via `providers.trustWorkspace`,
 * marks matching cached entries trusted, clears dismissal, invalidates and immediately reloads workspace
 * commands/skills, and surfaces a brief toast only when a running session must wait until the current reply
 * finishes to reload. On failure, re-checks trust status to refresh target path/token without retrying writes.
 */
export function trustWorkspace(
  input: TrustWorkspaceRequest,
  options: TrustWorkspaceOptions = {},
): Promise<TrustWorkspaceResult> {
  const key = workspaceTrustCacheKey(input.provider, input.workspaceKey);
  const existingGrant = inFlightGrants.get(key);
  if (existingGrant) return existingGrant;

  const nextGranting = new Set(untracked(grantingKeys));
  nextGranting.add(key);
  grantingKeys.set(nextGranting);

  const epoch = deviceCache.capture();
  const params: RpcParams<"providers.trustWorkspace"> = {
    ...input.target,
    confirmationToken: input.confirmationToken,
  };
  const promise = connection
    .request("providers.trustWorkspace", params)
    .then(
      (result): TrustWorkspaceResult => {
        if (!epoch()) return { ok: false, error: tr("errors.code.connection_lost") };
        if (!result.trusted) {
          refreshAfterGrantFailure(input, key, epoch, options);
          return { ok: false, error: tr("workspaceTrust.trustFailedGeneric") };
        }

        const currentCache = untracked(cache);
        const existingEntry = currentCache.get(key);
        const knownPath = input.targetPath ?? existingEntry?.state.targetPath ?? input.workspaceKey;
        const revision = existingEntry?.revision || currentRevisionForTarget(input.provider, input.target, knownPath);
        const requestId = ++nextRequestId;
        const updatedCache = new Map(currentCache);
        const clearedKeys: string[] = [key];

        inFlightChecks.delete(key);
        updatedCache.set(key, {
          revision,
          requestId,
          state: { status: "trusted", canGrant: false, targetPath: knownPath, confirmationToken: null },
        });

        const providerPrefix = `${input.provider}:`;
        for (const [otherKey, otherEntry] of currentCache) {
          if (otherKey === key || !otherKey.startsWith(providerPrefix)) continue;
          if (knownPath && otherEntry.state.targetPath === knownPath) {
            inFlightChecks.delete(otherKey);
            updatedCache.set(otherKey, {
              revision: otherEntry.revision,
              requestId,
              state: {
                status: "trusted",
                canGrant: false,
                targetPath: otherEntry.state.targetPath,
                confirmationToken: null,
              },
            });
            clearedKeys.push(otherKey);
          }
        }
        cache.set(updatedCache);
        clearDismissedKeys(clearedKeys);
        closeMatchingPrompt(input.provider, key, knownPath);

        const disabledProviders = options.disabledProviders ?? untracked(orchestration).settings.disabledProviders;
        invalidateWorkspaceCommands(input.provider);
        void ensureWorkspaceCommands(options.commandTarget ?? input.target, {
          force: true,
          disabledProviders,
        });

        if (result.activeSessionPendingReload) {
          showToast(tr("workspaceTrust.pendingReloadToast"));
        }
        return {
          ok: true,
          reopenedSessions: result.reopenedSessions,
          activeSessionPendingReload: result.activeSessionPendingReload,
        };
      },
      (error: unknown): TrustWorkspaceResult => {
        if (epoch()) refreshAfterGrantFailure(input, key, epoch, options);
        return {
          ok: false,
          error: describeFailure(error),
        };
      },
    )
    .finally(() => {
      if (inFlightGrants.get(key) === promise) inFlightGrants.delete(key);
      const currentGranting = untracked(grantingKeys);
      if (currentGranting.has(key)) {
        const updated = new Set(currentGranting);
        updated.delete(key);
        grantingKeys.set(updated);
      }
    });

  inFlightGrants.set(key, promise);
  return promise;
}

deviceCache.onClear(() => {
  nextRequestId++;
  inFlightChecks.clear();
  inFlightGrants.clear();
  cache.set(new Map());
  dismissedKeys.set(new Set());
  grantingKeys.set(new Set());
  promptSignal.set(null);
});
