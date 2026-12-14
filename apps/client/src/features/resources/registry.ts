import { resourceKey, WorkspaceFileRef, type Workspace, type Turn } from "@suco/protocol";
import type {
  LocalResourceFailure,
  ResourceActionIcon,
  ResourceActionId,
  ResourceActionIntent,
  ResourceRef,
  Scope,
} from "@suco/protocol";

export const reasons = {
  remote_environment: "远程环境无法在本地访达中打开",
  resource_missing: "文件已不存在或已被移除",
  resource_tampered: "文件内容已损坏或与历史记录不一致",
  resource_io_error: "系统未能完成操作",
  resource_revoked: "没有权限访问该文件",
  workspace_unavailable: "无法定位该文件所在工作区",
} satisfies Record<LocalResourceFailure, string>;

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
  deleted?: boolean;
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
  return state && state.identity === identity ? state.failures.get(resourceKey(ref)) : undefined;
}

export function updateLocalFailures(
  state: LocalFailures | null,
  identity: object,
  ref: ResourceRef,
  reason: LocalResourceFailure | null,
): LocalFailures {
  const failures = new Map(state?.identity === identity ? state.failures : undefined);
  if (reason) failures.set(resourceKey(ref), reason);
  else failures.delete(resourceKey(ref));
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
  { id: "reveal_in_finder", label: "在访达中显示", icon: "folder", priority: 10, intent: "reveal" },
  { id: "open_local", label: "用系统应用打开", icon: "external", priority: 20, intent: "open" },
  {
    id: "open_editor",
    label: "在编辑器中打开",
    icon: "editor",
    priority: 30,
    intent: "open_editor",
    applies: ({ ref, surface }) =>
      ref.kind === "workspace_file" && (surface === "changes_list" || surface === "tool_file"),
  },
  {
    id: "copy_path",
    label: "复制路径",
    icon: "copy",
    priority: 40,
    applies: ({ ref, capabilities }) => ref.kind === "workspace_file" && capabilities.clipboard,
  },
  {
    id: "download",
    label: "下载副本",
    icon: "download",
    priority: 50,
    applies: ({ ref, capabilities }) => capabilities.download && (ref.kind !== "workspace_file" || !!ref.digest),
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
          ? "未连接到后台服务"
          : context.connection === "mismatch"
            ? "执行环境不匹配"
            : context.connection !== "ready" || !context.scopes.includes("read")
              ? reasons.resource_revoked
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
