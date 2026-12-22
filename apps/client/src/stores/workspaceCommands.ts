// Shared reactive cache of workspace/session-scoped provider commands (`providers.workspaceCommands`).
// Revision calculation is unified inside this store (derived from provider status, real workspace version,
// and ACP session command updates) so Message, ComposerMenu, and Composer never overwrite each other's entries.
// Pure reads (`getCommandCatalog`) never mutate signals; `ensureWorkspaceCommands` deduplicates in-flight
// requests, supports background stale-while-revalidate refresh, and discards late responses.
import { signal, untracked } from "nsh";
import type { NativeCommand, ProviderId, ProviderSnapshot, RpcParams } from "@suco/protocol/client";
import { RequestError } from "../services/connection.ts";
import { connection, describeFailure } from "../services/host.ts";
import { deviceCache, orchestration, providers, sessionCommands } from "./host.ts";
import { isProviderDisabled } from "./providerMeta.ts";

export type CommandCatalogState =
  | { status: "loading"; commands: readonly NativeCommand[] | null; error: null }
  | { status: "ready"; commands: readonly NativeCommand[]; error: string | null }
  | { status: "unauthorized"; commands: null; error: string }
  | { status: "unavailable"; commands: null; error: string }
  | { status: "error"; commands: null; error: string };

interface CacheEntry {
  revision: string;
  requestId: number;
  state: CommandCatalogState;
  /** True when the Host rejected with `project_required` and reads should track the live global snapshot. */
  fallbackToSnapshot?: boolean;
}

interface InFlightRequest {
  revision: string;
  requestId: number;
  promise: Promise<CommandCatalogState | null>;
}

const cache = signal<ReadonlyMap<string, CacheEntry>>(new Map());
const inFlight = new Map<string, InFlightRequest>();
const snapshotCommandsIds = new WeakMap<readonly NativeCommand[], number>();
let nextSnapshotCommandsId = 0;
let nextRequestId = 0;

function targetKey(target: RpcParams<"providers.workspaceCommands">): string {
  return "threadId" in target
    ? `${target.provider}:thread:${target.threadId}`
    : `${target.provider}:project:${target.projectId ?? ""}`;
}

function commandsToken(commands: readonly NativeCommand[] | null): number {
  if (!commands) return 0;
  let id = snapshotCommandsIds.get(commands);
  if (id === undefined) {
    id = ++nextSnapshotCommandsId;
    snapshotCommandsIds.set(commands, id);
  }
  return id;
}

/**
 * Computes the workspace-commands RPC target for a provider + thread/project context, or `null` when
 * the provider is disabled or not yet ready.
 */
export function commandTargetFor(
  provider: ProviderId | null | undefined,
  snapshots: readonly ProviderSnapshot[] | null,
  context: { threadId?: string | null; projectId: string | null },
  disabledProviders?: readonly ProviderId[] | null,
): RpcParams<"providers.workspaceCommands"> | null {
  if (!provider || isProviderDisabled(provider, disabledProviders)) return null;
  const snapshot = snapshots?.find((p) => p.provider === provider);
  if (!snapshot || snapshot.status.state !== "ready") return null;
  return context.threadId ? { provider, threadId: context.threadId } : { provider, projectId: context.projectId };
}

/**
 * Authoritative revision for a workspace-commands cache key, reactively derived from:
 * - Provider CLI status & global command catalog generation
 * - Real workspace id / version / path in `orchestration()`
 * - Session-scoped command updates (`sessionCommands()`) when targeting a thread
 */
function catalogRevision(target: RpcParams<"providers.workspaceCommands">, snapshot: ProviderSnapshot): string {
  const orch = orchestration();
  let workspacePart = "";
  if ("threadId" in target) {
    const thread = orch.threads.get(target.threadId);
    const ws = thread ? orch.workspaces.get(thread.workspaceId) : undefined;
    workspacePart = `${thread?.projectId ?? ""}:${thread?.workspaceId ?? ""}:${ws?.version ?? 0}:${ws?.path ?? ""}`;
  } else if (target.projectId) {
    const project = orch.projects.get(target.projectId);
    const ws = project ? orch.workspaces.get(project.defaultWorkspaceId) : undefined;
    workspacePart = `${project?.id ?? ""}:${project?.defaultWorkspaceId ?? ""}:${ws?.version ?? 0}:${ws?.path ?? ""}`;
  }
  const sessionPart =
    "threadId" in target
      ? (() => {
          const sc = sessionCommands().get(target.threadId);
          return sc?.provider === target.provider ? sc.names.join("\0") : "none";
        })()
      : "";
  const statusPart = snapshot.status.state === "ready" ? snapshot.status.version : snapshot.status.state;
  const errorPart = snapshot.discoveryError ?? "";
  return `${statusPart}|${commandsToken(snapshot.commands)}|${errorPart}|${workspacePart}|${sessionPart}`;
}

/**
 * Classifies a provider's snapshot status without conflating loading, unauthorized (`not_logged_in`),
 * unavailable (`not_installed` / `version_too_old` / disabled), empty (`ready` + `[]`), and failure.
 */
export function snapshotCatalogState(
  provider: ProviderId | null | undefined,
  snapshots: readonly ProviderSnapshot[] | null,
  disabledProviders?: readonly ProviderId[] | null,
): CommandCatalogState | null {
  if (!provider) return null;
  if (isProviderDisabled(provider, disabledProviders)) {
    return { status: "unavailable", commands: null, error: `${provider} is disabled` };
  }
  if (!snapshots) return { status: "loading", commands: null, error: null };
  const snapshot = snapshots.find((p) => p.provider === provider);
  if (!snapshot) return { status: "unavailable", commands: null, error: `${provider} is unavailable` };
  const status = snapshot.status;
  if (status.state === "checking") {
    return { status: "loading", commands: snapshot.commands, error: null };
  }
  if (status.state === "not_logged_in") {
    return { status: "unauthorized", commands: null, error: status.message };
  }
  if (status.state === "not_installed") {
    return { status: "unavailable", commands: null, error: status.message };
  }
  if (status.state === "version_too_old") {
    return { status: "unavailable", commands: null, error: `${status.version} < ${status.minimum}` };
  }
  if (status.state === "error") {
    return { status: "error", commands: null, error: status.message };
  }
  if (snapshot.discoveryError) {
    return { status: "error", commands: null, error: snapshot.discoveryError };
  }
  if (snapshot.commands === null) {
    return { status: "loading", commands: null, error: null };
  }
  return { status: "ready", commands: snapshot.commands, error: null };
}

/**
 * Pure reactive revision token for `provider` + optional workspace `target`.
 * Changes whenever workspace version, provider status/commands, ACP session commands, or a fresh
 * `providers.workspaceCommands` response lands (even when command count is unchanged).
 */
export function getCommandCatalogRevision(
  provider: ProviderId | null | undefined,
  target: RpcParams<"providers.workspaceCommands"> | null,
  options: { disabledProviders?: readonly ProviderId[] | null } = {},
): string {
  if (!provider) return "none";
  const snaps = providers();
  const snapshot = snaps?.find((p) => p.provider === provider);
  if (
    !target ||
    !snapshot ||
    snapshot.status.state !== "ready" ||
    isProviderDisabled(provider, options.disabledProviders)
  ) {
    const status = snapshot?.status.state ?? "missing";
    const err = snapshot?.discoveryError ?? "";
    return `snap:${provider}:${status}:${commandsToken(snapshot?.commands ?? null)}:${err}`;
  }
  const key = targetKey(target);
  const revision = catalogRevision(target, snapshot);
  const entry = cache().get(key);
  const reqId = entry && entry.revision === revision ? entry.requestId : 0;
  return `ws:${revision}:${reqId}`;
}

/**
 * Pure reactive read of the command catalog for `provider` + optional workspace `target`.
 * Never writes signals; pair with `ensureWorkspaceCommands` in an `effect` or action handler.
 */
export function getCommandCatalog(
  provider: ProviderId | null | undefined,
  target: RpcParams<"providers.workspaceCommands"> | null,
  options: { disabledProviders?: readonly ProviderId[] | null } = {},
): CommandCatalogState | null {
  if (!provider) return null;
  const snaps = providers();
  const snapshot = snaps?.find((p) => p.provider === provider);
  if (
    !target ||
    !snapshot ||
    snapshot.status.state !== "ready" ||
    isProviderDisabled(provider, options.disabledProviders)
  ) {
    return snapshotCatalogState(provider, snaps, options.disabledProviders);
  }
  const key = targetKey(target);
  const revision = catalogRevision(target, snapshot);
  const entry = cache().get(key);
  if (entry && entry.revision === revision) {
    if (entry.fallbackToSnapshot) {
      return snapshotCatalogState(provider, snaps, options.disabledProviders);
    }
    return entry.state;
  }
  const fallbackCommands = entry?.state.status === "ready" ? entry.state.commands : (snapshot.commands ?? null);
  return { status: "loading", commands: fallbackCommands, error: null };
}

/**
 * Ensures the workspace command catalog for `target` is loaded for the current revision.
 * Reads `providers()`, `orchestration()`, and `sessionCommands()` reactively so callers inside `effect()`
 * automatically re-fetch on workspace version or ACP session command changes, while keeping internal `cache`
 * updates untracked to prevent reactive loops.
 *
 * - `refresh: true`: refreshes from the Host even if cached for the current revision (keeping previously
 *   loaded commands visible while refreshing, deduplicating an already in-flight request for the same revision).
 * - `force: true`: starts a brand-new request even if one is already in flight (used on explicit Retry).
 */
export function ensureWorkspaceCommands(
  target: RpcParams<"providers.workspaceCommands"> | null,
  options: { force?: boolean; refresh?: boolean; disabledProviders?: readonly ProviderId[] | null } = {},
): Promise<CommandCatalogState | null> {
  if (!target) return Promise.resolve(null);
  const snaps = providers();
  const snapshot = snaps?.find((p) => p.provider === target.provider);
  if (
    !snapshot ||
    snapshot.status.state !== "ready" ||
    isProviderDisabled(target.provider, options.disabledProviders)
  ) {
    return Promise.resolve(snapshotCatalogState(target.provider, snaps, options.disabledProviders));
  }
  const key = targetKey(target);
  const revision = catalogRevision(target, snapshot);
  const existing = untracked(cache).get(key);
  const pending = inFlight.get(key);

  if (!options.force) {
    if (pending && pending.revision === revision) return pending.promise;
    if (!options.refresh && existing && existing.revision === revision) {
      if (existing.fallbackToSnapshot) {
        return Promise.resolve(snapshotCatalogState(target.provider, snaps, options.disabledProviders));
      }
      return Promise.resolve(existing.state);
    }
  }

  const requestId = ++nextRequestId;
  const fallbackCommands =
    existing?.state.status === "ready"
      ? existing.state.commands
      : existing?.state.status === "loading" && existing.state.commands
        ? existing.state.commands
        : (snapshot.commands ?? null);
  const next = new Map(untracked(cache));
  next.set(key, {
    revision,
    requestId,
    state: { status: "loading", commands: fallbackCommands, error: null },
  });
  cache.set(next);

  const epoch = deviceCache.capture();
  const promise = connection.request("providers.workspaceCommands", target).then(
    (result): CommandCatalogState | null => {
      if (inFlight.get(key)?.requestId === requestId) inFlight.delete(key);
      if (!epoch()) return null;
      const cur = untracked(cache).get(key);
      if (cur?.requestId !== requestId) return cur?.state ?? null;
      const state: CommandCatalogState = { status: "ready", commands: result.commands, error: result.error };
      const updated = new Map(untracked(cache));
      updated.set(key, { revision, requestId, state });
      cache.set(updated);
      return state;
    },
    (error: unknown): CommandCatalogState | null => {
      if (inFlight.get(key)?.requestId === requestId) inFlight.delete(key);
      if (!epoch()) return null;
      const cur = untracked(cache).get(key);
      if (cur?.requestId !== requestId) return cur?.state ?? null;
      const isProjectRequired = error instanceof RequestError && error.reason === "project_required";
      const state: CommandCatalogState = isProjectRequired
        ? (snapshotCatalogState(target.provider, untracked(providers), options.disabledProviders) ?? {
            status: "loading",
            commands: null,
            error: null,
          })
        : { status: "error", commands: null, error: describeFailure(error) };
      const updated = new Map(untracked(cache));
      updated.set(key, {
        revision,
        requestId,
        state,
        ...(isProjectRequired ? { fallbackToSnapshot: true } : {}),
      });
      cache.set(updated);
      return state;
    },
  );
  inFlight.set(key, { revision, requestId, promise });
  return promise;
}

deviceCache.onClear(() => {
  nextRequestId++;
  inFlight.clear();
  cache.set(new Map());
});
