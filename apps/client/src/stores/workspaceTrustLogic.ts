// Pure workspace folder-trust resolution and prompt-gating logic (no NSH imports, tested via node:test).
import type {
  Project,
  ProviderId,
  ProviderSnapshot,
  Thread,
  Workspace,
  WorkspaceTrustStatus,
} from "@suco/protocol/client";
import { isProviderDisabled, isProviderReadyForWork } from "./providerMeta.ts";

export type WorkspaceTrustRpcTarget =
  | { provider: ProviderId; threadId: string }
  | { provider: ProviderId; projectId: string };

export interface WorkspaceTrustResolvedTarget {
  provider: ProviderId;
  rpcTarget: WorkspaceTrustRpcTarget;
  workspaceKey: string;
  workspacePath: string;
  workspaceName: string;
  workspaceVersion: number;
}

export type WorkspaceTrustEntry =
  | { status: "loading"; canGrant: false; targetPath: string | null; confirmationToken: null }
  | { status: "trusted"; canGrant: false; targetPath: string | null; confirmationToken: null }
  | { status: "untrusted"; canGrant: boolean; targetPath: string | null; confirmationToken: string | null }
  | { status: "not_applicable"; canGrant: false; targetPath: string | null; confirmationToken: null }
  | { status: "error"; canGrant: false; targetPath: string | null; confirmationToken: null; error: string };

export type GrantableWorkspaceTrustEntry = Extract<WorkspaceTrustEntry, { status: "untrusted" }> & {
  canGrant: true;
  confirmationToken: string;
};

export interface WorkspaceTrustResolutionInput {
  provider: ProviderId | null | undefined;
  threadId?: string | null;
  projectId?: string | null;
  threads: ReadonlyMap<string, Pick<Thread, "id" | "projectId" | "workspaceId">>;
  projects: ReadonlyMap<string, Pick<Project, "id" | "name" | "defaultWorkspaceId">>;
  workspaces: ReadonlyMap<string, Pick<Workspace, "id" | "kind" | "path" | "version">>;
  snapshots: readonly ProviderSnapshot[] | null;
  disabledProviders?: readonly ProviderId[] | null;
  isLocalDesktop: boolean;
}

export interface ShouldPromptWorkspaceTrustInput {
  visible: boolean;
  isLocalDesktop: boolean;
  modalOpen: boolean;
  onboardingOpen: boolean;
  hasActivePrompt: boolean;
  provider: ProviderId | null;
  workspaceKey: string | null;
  entry: WorkspaceTrustEntry | null;
  dismissedKeys: ReadonlySet<string>;
  granting: boolean;
}

export interface MenuTrustFooterInput {
  isLocalDesktop: boolean;
  provider: ProviderId | null;
  hasWorkspaceTarget: boolean;
  entry: WorkspaceTrustEntry | null;
}

function folderBasename(path: string): string {
  const trimmed = path.replace(/[/\\]+$/, "");
  if (!trimmed) return path;
  const parts = trimmed.split(/[/\\]/);
  return parts.at(-1) || path;
}

/** Stable cache & dismissal key for `(provider, workspaceKey)`. */
export function workspaceTrustCacheKey(provider: ProviderId, workspaceKey: string): string {
  return `${provider}:${workspaceKey}`;
}

/**
 * Resolves the folder-trust RPC target for a local desktop session and a real non-scratch workspace when the
 * provider is enabled and ready for work. Returns `null` for remote sessions, scratch folders, or unready providers.
 */
export function resolveWorkspaceTrustTarget(input: WorkspaceTrustResolutionInput): WorkspaceTrustResolvedTarget | null {
  const { provider, threadId, projectId, threads, projects, workspaces, snapshots, disabledProviders, isLocalDesktop } =
    input;
  if (!isLocalDesktop || !provider || isProviderDisabled(provider, disabledProviders)) return null;
  const snapshot = snapshots?.find((p) => p.provider === provider);
  if (!snapshot || !isProviderReadyForWork(snapshot)) return null;

  if (threadId) {
    const thread = threads.get(threadId);
    if (!thread) return null;
    const ws = workspaces.get(thread.workspaceId);
    if (!ws || ws.kind === "scratch") return null;
    const project = thread.projectId ? projects.get(thread.projectId) : undefined;
    return {
      provider,
      rpcTarget: { provider, threadId },
      workspaceKey: ws.path,
      workspacePath: ws.path,
      workspaceName: project?.name || folderBasename(ws.path),
      workspaceVersion: ws.version,
    };
  }

  if (projectId) {
    const project = projects.get(projectId);
    if (!project) return null;
    const ws = workspaces.get(project.defaultWorkspaceId);
    if (!ws || ws.kind === "scratch") return null;
    return {
      provider,
      rpcTarget: { provider, projectId },
      workspaceKey: ws.path,
      workspacePath: ws.path,
      workspaceName: project.name || folderBasename(ws.path),
      workspaceVersion: ws.version,
    };
  }

  return null;
}

/** Cache revision derived from provider status/pendingSwitch and workspace version/path. */
export function workspaceTrustRevision(
  snapshot: Pick<ProviderSnapshot, "status" | "pendingSwitch">,
  workspaceVersion: number,
  workspacePath: string,
): string {
  const statusPart = snapshot.status.state === "ready" ? snapshot.status.version : snapshot.status.state;
  const switchPart =
    snapshot.pendingSwitch?.reason === "version"
      ? `version:${snapshot.pendingSwitch.detectedVersion}`
      : (snapshot.pendingSwitch?.reason ?? "");
  return `${statusPart}|${switchPart}|${workspaceVersion}|${workspacePath}`;
}

/** Maps a protocol `WorkspaceTrustStatus` payload into a normalized cache entry. */
export function workspaceTrustEntryFromStatus(
  status: WorkspaceTrustStatus,
  fallbackPath?: string | null,
): WorkspaceTrustEntry {
  const targetPath = status.targetPath ?? fallbackPath ?? null;
  if (status.state === "trusted") {
    return { status: "trusted", canGrant: false, targetPath, confirmationToken: null };
  }
  if (status.state === "untrusted") {
    const token = status.confirmationToken?.trim() || null;
    return { status: "untrusted", canGrant: status.canGrant, targetPath, confirmationToken: token };
  }
  return { status: "not_applicable", canGrant: false, targetPath: status.targetPath ?? null, confirmationToken: null };
}

/** Granting folder trust requires an untrusted, grantable entry bound to a Host confirmation token. */
export function canGrantWorkspaceTrust(
  entry: WorkspaceTrustEntry | null | undefined,
): entry is GrantableWorkspaceTrustEntry {
  return entry?.status === "untrusted" && entry.canGrant && Boolean(entry.confirmationToken);
}

export function isWorkspaceTrustDismissed(
  dismissedKeys: ReadonlySet<string>,
  provider: ProviderId,
  workspaceKey: string,
): boolean {
  return dismissedKeys.has(workspaceTrustCacheKey(provider, workspaceKey));
}

/**
 * Whether the composer should automatically open the minimal folder-trust confirmation dialog now.
 * Never interrupts onboarding, another modal dialog, remote sessions, dismissed pairs, or unconfirmed states.
 */
export function shouldPromptWorkspaceTrust(input: ShouldPromptWorkspaceTrustInput): boolean {
  if (!input.visible || !input.isLocalDesktop) return false;
  if (input.modalOpen || input.onboardingOpen || input.hasActivePrompt || input.granting) return false;
  if (!input.provider || !input.workspaceKey) return false;
  if (!canGrantWorkspaceTrust(input.entry)) return false;
  return !isWorkspaceTrustDismissed(input.dismissedKeys, input.provider, input.workspaceKey);
}

/**
 * Whether `/` or `$` menus should render the inline untrusted-folder footer with a quick Trust action.
 * Requires a full trust store entry carrying both `canGrant` and a Host `confirmationToken`.
 */
export function shouldShowMenuTrustFooter(input: MenuTrustFooterInput): boolean {
  if (!input.isLocalDesktop || !input.provider || !input.hasWorkspaceTarget) return false;
  return canGrantWorkspaceTrust(input.entry);
}

/** Whether Overview's Environment section should render the compact Folder Trust row (hidden when trusted or N/A). */
export function shouldShowOverviewTrustRow(input: {
  isLocalDesktop: boolean;
  hasWorkspaceTarget: boolean;
  entry: WorkspaceTrustEntry | null;
}): boolean {
  return input.isLocalDesktop && input.hasWorkspaceTarget && canGrantWorkspaceTrust(input.entry);
}

/**
 * Quick-trust shortcuts (`/` menu footer and Overview row) only perform 1-click trust when the actual
 * directory being granted (`targetPath`) matches the current workspace path; when trusting a wider ancestor
 * (e.g. parent git root) or distinct canonical path, they must open the confirmation dialog showing `targetPath`.
 */
export function shouldConfirmWorkspaceTrustInDialog(
  workspacePath: string,
  targetPath: string | null | undefined,
): boolean {
  return Boolean(targetPath && targetPath !== workspacePath);
}
