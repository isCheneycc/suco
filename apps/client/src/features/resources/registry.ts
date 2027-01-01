import { assetIdentityOf, WorkspaceFileRef, type Workspace, type Turn } from "@suco/protocol/client";
import { workspaceAbsolutePath } from "../../stores/filePaths.ts";
import { tr } from "../../stores/i18n.ts";
export { workspaceAbsolutePath };
import type {
  ContentTarget,
  LocalResourceFailure,
  ResolvedAssetItem,
  ResourceActionIcon,
  ResourceActionId,
  ResourceActionIntent,
  ResourceRef,
  Scope,
} from "@suco/protocol/client";

type AssetFailureReason = Extract<ResolvedAssetItem, { kind: "error" }>["reason"];

export const reasons = {
  get outside_scope() {
    return tr("resources.reasons.outside_scope");
  },
  get invalid_reference() {
    return tr("resources.reasons.invalid_reference");
  },
  get binding_truncated() {
    return tr("resources.reasons.binding_truncated");
  },
  get remote_environment() {
    return tr("resources.reasons.remote_environment");
  },
  get resource_missing() {
    return tr("resources.reasons.resource_missing");
  },
  get resource_tampered() {
    return tr("resources.reasons.resource_tampered");
  },
  get resource_io_error() {
    return tr("resources.reasons.resource_io_error");
  },
  get resource_revoked() {
    return tr("resources.reasons.resource_revoked");
  },
  get workspace_unavailable() {
    return tr("resources.reasons.workspace_unavailable");
  },
} satisfies Record<LocalResourceFailure | AssetFailureReason, string>;

// Only structured change rows have workspace provenance. Never infer it from Markdown.
export function workspaceTarget(workspace: Pick<Workspace, "id" | "environmentId" | "path">, path: string) {
  const prefix = workspace.path.replace(/\/+$/, "") + "/";
  const repoPath = path.startsWith(prefix) ? path.slice(prefix.length) : path;
  if (repoPath.startsWith("~/")) return null;
  const parsed = WorkspaceFileRef.safeParse({
    kind: "workspace_file",
    workspaceId: workspace.id,
    environmentId: workspace.environmentId,
    repoPath,
    name: repoPath.slice(repoPath.lastIndexOf("/") + 1),
    mime: "application/octet-stream",
    size: 0,
  });
  return parsed.success ? parsed.data : null;
}

export type WorkspaceSource =
  | { surface: "changes_list"; workspaceId: string }
  | { surface: "tool_file"; turn: Pick<Turn, "workspaceId" | "workspaceVersion"> | undefined };

// A copied scratch turn retains its original binding. Never substitute the fork's live workspace.
export function rowTarget(
  workspaces: ReadonlyMap<string, Pick<Workspace, "id" | "path" | "environmentId" | "version">>,
  source: WorkspaceSource,
  path: string,
) {
  const id = source.surface === "changes_list" ? source.workspaceId : source.turn?.workspaceId;
  const workspace = id && workspaces.get(id);
  if (!workspace || (source.surface === "tool_file" && workspace.version !== source.turn?.workspaceVersion))
    return null;
  return workspaceTarget(workspace, path);
}

export type ResourceSurface = "tool_file" | "message_file" | "image_preview" | "tool_image" | "changes_list";
export interface ResourceContext {
  ref: ResourceRef;
  surface: ResourceSurface;
  workspacePath?: string | null;
  deleted?: boolean;
  live?: ContentTarget["live"];
  localFailure?: LocalResourceFailure | undefined;
  connection: "ready" | "offline" | "mismatch" | "revoked";
  sameMachine: boolean;
  platform: "macos" | "desktop" | "web" | "mobile";
  capabilities: { download: boolean; clipboard: boolean };
  scopes: readonly Scope[];
}

/** A failed local resolution applies to all native intents for this exact resource
 * on this connection. Copying a path and downloading a pinned version are independent. */
export interface LocalFailures {
  identity: object;
  failures: ReadonlyMap<string, LocalResourceFailure>;
}

export function localFailure(state: LocalFailures | null, identity: object | undefined, ref: ResourceRef) {
  return state && state.identity === identity ? state.failures.get(assetIdentityOf(ref)) : undefined;
}

export function updateLocalFailures(
  state: LocalFailures | null,
  identity: object,
  ref: ResourceRef,
  reason: LocalResourceFailure | null,
): LocalFailures {
  const failures = new Map(state?.identity === identity ? state.failures : undefined);
  if (reason) failures.set(assetIdentityOf(ref), reason);
  else failures.delete(assetIdentityOf(ref));
  return { identity, failures };
}

export function canRetryLocal(context: ResourceContext) {
  return (
    !!context.localFailure &&
    context.localFailure !== "remote_environment" &&
    context.localFailure !== "resource_revoked" &&
    resolveResourceActions({ ...context, localFailure: undefined }).some((action) => action.intent && action.enabled)
  );
}

interface Definition<Id extends string> {
  id: Id;
  priority: number;
  label: string;
  icon: ResourceActionIcon;
  intent?: ResourceActionIntent;
  applies?: (context: ResourceContext) => boolean;
}

export const registry = [
  {
    id: "reveal_in_finder",
    get label() {
      return tr("resources.action.reveal_in_finder");
    },
    icon: "folder",
    priority: 10,
    intent: "reveal",
  },
  {
    id: "open_local",
    get label() {
      return tr("resources.action.open_local");
    },
    icon: "external",
    priority: 20,
    intent: "open",
  },
  {
    id: "open_editor",
    get label() {
      return tr("resources.action.open_editor");
    },
    icon: "editor",
    priority: 30,
    intent: "open_editor",
    applies: ({ ref, surface }) =>
      ref.kind === "workspace_file" && (surface === "changes_list" || surface === "tool_file"),
  },
  {
    id: "copy_path",
    get label() {
      return tr("resources.action.copy_path");
    },
    icon: "copy",
    priority: 40,
    applies: ({ ref, capabilities }) => ref.kind === "workspace_file" && capabilities.clipboard,
  },
  {
    id: "copy_relative_path",
    get label() {
      return tr("resources.action.copy_relative_path");
    },
    icon: "copy",
    priority: 45,
    applies: ({ ref, capabilities }) => ref.kind === "workspace_file" && capabilities.clipboard,
  },
  {
    id: "download",
    get label() {
      return tr("resources.action.download");
    },
    icon: "download",
    priority: 50,
    applies: ({ ref, capabilities, live }) =>
      capabilities.download && (ref.kind !== "workspace_file" || !!ref.digest || !!live),
  },
] as const satisfies readonly Definition<ResourceActionId>[];

export type ResolvedResourceAction<Id extends string = (typeof registry)[number]["id"]> = Pick<
  Definition<Id>,
  "id" | "label" | "icon" | "intent"
> & {
  enabled: boolean;
  disabledReason?: string;
};

export function resolveResourceActions(context: ResourceContext): ResolvedResourceAction[];
export function resolveResourceActions<Id extends string>(
  context: ResourceContext,
  definitions: readonly Definition<Id>[],
): ResolvedResourceAction<Id>[];
export function resolveResourceActions(
  context: ResourceContext,
  definitions: readonly Definition<string>[] = registry,
): ResolvedResourceAction<string>[] {
  return definitions
    .filter((action) => !action.applies || action.applies(context))
    .toSorted((a, b) => a.priority - b.priority)
    .map(({ id, label, icon, intent }) => {
      const disabledReason =
        context.connection === "offline"
          ? tr("resources.disabledOffline")
          : context.connection === "mismatch"
            ? tr("resources.disabledMismatch")
            : context.connection !== "ready" || !context.scopes.includes("read")
              ? reasons.resource_revoked
              : id === "copy_path" &&
                  context.ref.kind === "workspace_file" &&
                  !workspaceAbsolutePath(context.workspacePath, context.ref.repoPath)
                ? reasons.workspace_unavailable
                : intent && (!context.sameMachine || context.platform !== "macos")
                  ? reasons.remote_environment
                  : intent && context.deleted
                    ? reasons.resource_missing
                    : intent && context.localFailure
                      ? reasons[context.localFailure]
                      : undefined;
      return { id, label, icon, intent, enabled: !disabledReason, disabledReason };
    });
}
