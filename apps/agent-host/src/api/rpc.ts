import { historyPosition } from "../orchestration/historyWindow.ts";
import { classifyAssetResolveError, imageTarget } from "../resources/assets.ts";
import { HISTORY_PAGE_BYTES } from "./historyPage.ts";
import { fitHistoryPageWithOpenUiSearch } from "../ui/openuiSearch.ts";
import { resolveWorkspaceFile } from "../files/resolveFile.ts";
import type { WorkspaceFileAccess } from "../files/workspaceFileAccess.ts";
import { createAnnotation, listAnnotations } from "../resources/annotations.ts";
import { bridgeAction } from "../resources/previewBridge.ts";
import type { PreviewFile } from "../resources/previewFile.ts";
import type { PreviewServer } from "./previewServer.ts";
import type { ResourceStore } from "../resources/store.ts";
import { taskChanges } from "../checkpoints/taskChanges.ts";
import type { Worktrees } from "../workspaces/worktree.ts";
import { fileVersion } from "../workspaces/checkoutIdentity.ts";
import { createHash, randomUUID } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

import {
  ACTIVE_TURN_STATUSES,
  ATTACHMENT_FOLDER_REASON,
  type CommandAck,
  cutText,
  type FailedAssetReason,
  INTERNAL_COMMAND_ID_PREFIX,
  type CommandEnvelope,
  isImmutableAssetLocator,
  parseAssetLocator,
  type PermissionMode,
  type ProviderId,
  type ResourceRef,
  RpcMethods,
  type RpcMethod,
  type Scope,
  type StructuredTextParams,
  type RpcParams,
  type RpcResult,
  type SideAnchor,
  type Thread,
} from "@suco/protocol";
import { StructuredHostError } from "../errors.ts";
import { WorkspaceTrustVerificationError } from "../harnesses/contract.ts";
import type { LocalAuth } from "./auth.ts";
import { Forbidden, viewTurn, type ViewAuthorizer } from "./view.ts";
import { RequestDeliveryError } from "../harnesses/contract.ts";
import { checkProviderPermission, describeUnsupportedPermission } from "../harnesses/permissionSupport.ts";
import type { ProviderRegistry } from "../harnesses/registry.ts";
import type { SkillDiscoveryContext } from "../skills/index.ts";
import {
  assertSameCommand,
  type CommandIdentity,
  type Envelope,
  type Orchestrator,
} from "../orchestration/orchestrator.ts";
import {
  checkConfirmed,
  type CommandAdmission,
  type DeleteCommand,
  type DeletionScope,
  deletionDigest,
  deletionTargets,
} from "../orchestration/decider.ts";
import { CommandRejected } from "../orchestration/types.ts";
import {
  hasClientRedactedFlag,
  redactUserInputAnswer,
  validateUserInputAnswer,
} from "../orchestration/userInputValidation.ts";
import { AttachmentIsFolder, AttachmentTooLarge } from "../resources/files.ts";
import {
  CheckpointStale,
  CheckpointUnavailable,
  type Checkpoints,
  type FileChange,
} from "../checkpoints/checkpoints.ts";
import type { RestoreHook } from "../checkpoints/restorePlans.ts";
import { RestoreRefused, RestoreSafety } from "../checkpoints/restoreSafety.ts";
import { exportConversations } from "../export/markdown.ts";
import type { GitStatusReader } from "../git/status.ts";
import { type GitChangesReader, NotRepository, OutsideFolder } from "../git/changes.ts";
import type { FileIndex } from "../files/fileIndex.ts";
import type { Log } from "../log.ts";
import { conversationPlans, forkThrough, rollbackScope, rollbackScopeKey } from "../orchestration/rewindDecider.ts";
import type { ReadModel } from "../orchestration/readModel.ts";
import {
  clipSidePartial,
  promoteThrough,
  promotionRunning,
  requireSide,
  requireSideOwner,
  SIDE_ANCHOR_TEXT_CHARS,
  sideVersion,
} from "../orchestration/sideDecider.ts";
import type { SessionManager } from "../sessions/manager.ts";
import { cutConversations } from "../sessions/nativeCuts.ts";
import { assistantAssetBindings } from "../sessions/recordAssets.ts";

/** A request that is invalid for a reason the schema cannot express (e.g. a provider this Host lacks). */
export class InvalidRequest extends Error {
  /** Why, for the client to act on (`RpcError.reason`). */
  readonly reason: string | undefined;
  /** Optional interpolation parameters paired with `reason` (`RpcError.reasonParams`). */
  readonly reasonParams: StructuredTextParams | undefined;

  constructor(message: string, reason?: string, reasonParams?: StructuredTextParams) {
    super(message);
    this.reason = reason;
    this.reasonParams = reasonParams;
  }
}

const undoFiles = (changes: FileChange[]) => ({
  files: changes,
  total: changes.length,
});

/** No checkpoint to undo from, or files changed since the preview: the request is refused with the reason. */
const unavailable = (error: unknown): never => {
  if (error instanceof RestoreRefused) throw new InvalidRequest(error.message, error.reason);
  if (error instanceof CheckpointUnavailable) throw new InvalidRequest(error.message);
  if (error instanceof CheckpointStale) throw new InvalidRequest("工作区文件已变化，请重新打开确认", "restore_stale");
  throw error;
};

/** The resources a committed "clear local data" still has to remove (`host_meta`). */
const CLEAR_REMOVALS = "clear_resource_removals";

async function dispatchClear(
  orchestrator: Orchestrator,
  envelope: Envelope,
  sessions: SessionManager,
  auth: LocalAuth | undefined,
  ctx?: RpcCallContext,
): Promise<CommandAck> {
  ctx?.authorize?.(["admin"]);

  // No awaits between this check, the transaction and grant invalidation. Restores queued
  // behind this point recheck authorization inside the gate before touching the working tree.
  if (sessions.restoreGate.restoring) throw new CommandRejected("threads_running", "a file restore is in progress");
  let notify: (() => void) | undefined;
  const [ack] = orchestrator.dispatchAll(
    [envelope],
    () => {
      orchestrator.events.pruneBefore(orchestrator.events.headSequence());
      orchestrator.events.setMeta(CLEAR_REMOVALS, randomUUID());
      orchestrator.events.setMeta("clear_epoch", randomUUID());
      notify = auth?.revokeEnvironment();
    },
    undefined,
    ([committed]) => {
      try {
        ctx?.clearCommitted?.(committed!);
      } finally {
        notify?.();
      }
    },
  );
  return ack!;
}

/** Removes what the last clear listed, then forgets the list: after the clear, on its retry and at start. */
export async function finishClear(orchestrator: Orchestrator, resources: ResourceStore | undefined): Promise<void> {
  const listed = orchestrator.events.meta(CLEAR_REMOVALS);
  if (listed === null || !resources) return;
  if (listed.trim() === "") {
    throw new Error("clear_resource_removals marker in host_meta is empty; refusing to clear resources");
  }
  if (orchestrator.events.meta("environment_id") !== orchestrator.environmentId) {
    throw new Error("host_meta.environment_id does not match running environment; refusing to finish clear");
  }
  await resources.remove();
  orchestrator.drafts.clearNonLive(orchestrator.readModel.threads().map((t) => t.id));
  if (orchestrator.events.meta(CLEAR_REMOVALS) === listed) orchestrator.events.setMeta(CLEAR_REMOVALS, null);
}

/** The command of one confirmed rollback (`operationId`): committed once, a retry finds its receipt. */
const rollbackCommandId = (threadId: string, operationId: string) =>
  `${INTERNAL_COMMAND_ID_PREFIX}rollback:${createHash("sha256").update(`${threadId}\0${operationId}`).digest("hex").slice(0, 32)}`;

/** Log local rollback preview/confirm timings only when slow, without any paths, IDs, or user data. */
const SLOW_ROLLBACK_LOG_MS = 150;

/** A history page above this many bytes is cut to fewer entries, well under the frame limit. */
// Soft cap lives in `historyPage.ts` (`HISTORY_PAGE_BYTES = 1 MiB`).

export interface RpcCallContext {
  /** Cancels disposable reads when the socket closes or its authorization expires. */
  connectionSignal?: AbortSignal;
  setGitWatch?: (
    threadId: string,
    subscribe?: (notify: (top: string, lostWatchId?: string) => void) => () => void,
  ) => void;
  localDesktop?: boolean;
  connectionId: string;
  /** Bound by the gateway. Direct in-process unit tests do not have a device. */
  authorize?: (extra?: readonly Scope[]) => void;
  view?: ViewAuthorizer;
  /** A successful clear also invalidates this socket. Send just its receipt before closing it. */
  clearCommitted?: (ack: CommandAck) => void;
}

export type RpcHandlers = {
  [M in RpcMethod]: (
    params: RpcParams<M>,
    ctx?: RpcCallContext,
  ) => Promise<M extends "orchestration.dispatch" ? CommandAck : RpcResult<M>>;
};

/**
 * Request handlers. Validation that needs I/O (does the project directory exist?) happens here, before the
 * command reaches the Orchestrator, whose decider must stay free of I/O.
 */
export function createRpcHandlers(
  orchestrator: Orchestrator,
  providers: ProviderRegistry,
  sessions: SessionManager,
  /** Absent in tests that do not need them: the requests that do then fail. */
  extras: {
    worktrees?: Worktrees;
    auth?: LocalAuth;
    previews?: PreviewServer;
    mermaid?: {
      render(params: RpcParams<"mermaid.render">, signal?: AbortSignal): Promise<RpcResult<"mermaid.render">>;
    };
    pickPreviewFile?: (title?: string) => Promise<PreviewFile | null>;
    files?: FileIndex;
    storageInfo?: () => RpcResult<"storage.info">;

    checkpoints?: Checkpoints;
    restoreHook?: RestoreHook;
    git?: GitStatusReader;
    changes?: GitChangesReader;
    log?: Log;
  } = {},
): RpcHandlers {
  const { resources } = orchestrator;
  const isLocalDesktop = (ctx?: RpcCallContext): ctx is RpcCallContext & { view: ViewAuthorizer } =>
    Boolean(ctx?.localDesktop && ctx.view && extras.auth?.isBootstrap(ctx.view));
  const requireLocalDesktop = (
    ctx?: RpcCallContext,
    scopes?: readonly Scope[],
  ): RpcCallContext & { view: ViewAuthorizer } => {
    if (!isLocalDesktop(ctx)) throw new Forbidden("local desktop required");
    if (scopes) ctx.authorize?.(scopes);
    return ctx;
  };
  const runtimeOperation =
    (action: "install" | "update" | "rollback" | "cancel" | "login") =>
    async ({ provider, requestId, targetId }: RpcParams<"providers.updateRuntime">, ctx?: RpcCallContext) => {
      const local = requireLocalDesktop(ctx, ["read", "admin"]);
      if (!providers.adapter(provider)) throw new InvalidRequest("Provider not configured");
      try {
        return await providers.updateProvider(
          provider,
          {
            authorize: () => local.authorize?.(["read", "admin"]),
            targetId,
            activeTurns: () => sessions.activeTurnsForProvider(provider),
            closeIdleSessions: () => sessions.closeIdleProviderSessions(provider),
          },
          action,
          local.connectionId,
          requestId,
        );
      } catch (error) {
        if (error instanceof Forbidden) throw error;
        if (error instanceof StructuredHostError)
          throw new InvalidRequest(error.message, error.reason, error.reasonParams);
        throw new InvalidRequest(error instanceof Error ? error.message : String(error));
      }
    };
  const { files, checkpoints, git, changes: gitChanges } = extras;
  const { workspaceFiles } = resources;
  function composerWorkspace(threadId: string | null, projectId: string | null, verifyManagedBranch = true) {
    const model = orchestrator.readModel;
    const thread = threadId !== null ? model.thread(threadId) : undefined;
    const id =
      threadId !== null
        ? thread?.workspaceId
        : projectId !== null
          ? model.project(projectId)?.defaultWorkspaceId
          : undefined;
    if (!id) throw new InvalidRequest("unknown conversation or project");
    const workspace = model.requireWorkspace(id);
    if (
      workspace.environmentId !== resources.environmentId ||
      workspace.projectId !== (thread ? thread.projectId : projectId) ||
      workspace.deliveryState === "removed"
    )
      throw new InvalidRequest("workspace binding changed");
    if (thread && verifyManagedBranch) sessions.workingPath(thread);
    return workspace;
  }
  function resolveTrustTargetWorkspace(target: { threadId: string } | { projectId: string }) {
    return "threadId" in target ? composerWorkspace(target.threadId, null) : composerWorkspace(null, target.projectId);
  }
  function assertReadyTrustProvider(provider: ProviderId) {
    assertProviderAvailable(providers, provider);
    if (providers.snapshot(provider)?.status.state !== "ready") {
      throw new InvalidRequest(`${provider} is not ready`);
    }
  }
  async function withSkillTarget<T>(
    target: RpcParams<"providers.workspaceCommands">,
    ctx: RpcCallContext | undefined,
    read: (context: SkillDiscoveryContext, validateListing?: () => void) => Promise<T>,
  ) {
    const { provider, fresh } = target;
    const check = () => {
      assertProviderAvailable(providers, provider);
      if (providers.snapshot(provider)?.status.state !== "ready")
        throw new InvalidRequest(`${provider} skills are unavailable`);
    };
    check();
    if ("projectId" in target && target.projectId === null) {
      const result = await read({ cwd: null, fresh });
      ctx?.authorize?.();
      check();
      return result;
    }
    const get = () => {
      check();
      return "threadId" in target
        ? composerWorkspace(target.threadId, null)
        : composerWorkspace(null, target.projectId);
    };
    const ws = get();
    const threadId = "threadId" in target && !target.unbound ? target.threadId : undefined;
    const binding = () =>
      sessions.skillTarget(ws, threadId, threadId ? sessions.commandSessionId(threadId, provider) : undefined);
    const initial = binding();
    let result: T;
    if (ws.kind === "scratch") {
      result = await read({ ...initial, fresh });
      ctx?.authorize?.();
      const current = get();
      if (current.id !== ws.id || current.version !== ws.version || current.path !== ws.path)
        throw new InvalidRequest("workspace binding changed");
    } else {
      ({ result } = await searchWorkspace(
        ws,
        get,
        ctx,
        "skill discovery",
        (_before, validateListing) => read({ ...initial, fresh }, validateListing),
        () => {
          if (initial.cwd !== null && providers.skills.has(provider)) {
            providers.skills.invalidate(provider, { cwd: initial.cwd });
          }
        },
      ));
    }
    const current = binding();
    if (initial.nativeThreadId !== current.nativeThreadId || initial.runtimeInstanceId !== current.runtimeInstanceId)
      throw new InvalidRequest("session changed during skill discovery");
    return result;
  }

  async function searchWorkspace<T>(
    workspace: ReturnType<typeof composerWorkspace>,
    get: () => ReturnType<typeof composerWorkspace>,
    ctx: RpcCallContext | undefined,
    operation: "file search" | "skill discovery" | "workspace trust",
    read: (before: ReturnType<WorkspaceFileAccess["bind"]>, validateListing: () => void) => Promise<T>,
    invalidate: () => void,
  ) {
    const before = workspaceFiles.bind(workspace);
    const guard = before.guardRoot();
    // Shared across concurrent waiters of a newly started scan: check only path
    // consistency, never per-request authorization, session, or binding state.
    const validateListing = () => {
      if (!guard.unchanged()) {
        throw new InvalidRequest(`workspace checkout changed during ${operation}`);
      }
    };
    const result = await read(before, validateListing);
    ctx?.authorize?.();
    try {
      const current = get();
      const after = workspaceFiles.bind(current);
      if (
        current.id !== workspace.id ||
        current.version !== workspace.version ||
        current.path !== workspace.path ||
        before.checkout.checkoutId !== after.checkout.checkoutId ||
        !guard.unchanged()
      ) {
        throw new InvalidRequest(`workspace checkout changed during ${operation}`);
      }
      return { result, after };
    } catch (error) {
      // Clear cached listings if checkout/binding changed after scan validation passed.
      invalidate();
      throw error;
    }
  }
  async function readWorkspace<T>(
    threadId: string,
    ctx: RpcCallContext | undefined,
    read: (files: ReturnType<WorkspaceFileAccess["bind"]>) => T | Promise<T>,
  ): Promise<T> {
    const model = orchestrator.readModel;
    const thread = model.thread(threadId);
    if (!thread) throw new InvalidRequest("conversation not found");
    try {
      const workspace = model.requireWorkspace(thread.workspaceId);
      if (
        workspace.environmentId !== resources.environmentId ||
        workspace.projectId !== thread.projectId ||
        workspace.deliveryState === "removed"
      )
        throw new InvalidRequest("workspace unavailable");
      if (workspace.kind === "scratch") await sessions.workingDirectory(thread);
      ctx?.authorize?.();
      const current = model.thread(threadId);
      const currentWorkspace = current ? model.workspace(current.workspaceId) : undefined;
      if (
        !current ||
        current.createdAt !== thread.createdAt ||
        current.workspaceId !== thread.workspaceId ||
        !currentWorkspace ||
        currentWorkspace.environmentId !== resources.environmentId ||
        currentWorkspace.projectId !== current.projectId ||
        currentWorkspace.deliveryState === "removed" ||
        currentWorkspace.version !== workspace.version ||
        currentWorkspace.path !== workspace.path
      )
        throw new InvalidRequest("workspace binding changed");
      return await read(workspaceFiles.bind(currentWorkspace));
    } catch (error) {
      if (["EACCES", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? ""))
        throw new Forbidden((error as Error).message, { cause: error });
      throw error;
    }
  }
  function gitWorkspace(threadId: string, workspaceId: string, paths: readonly string[] = []) {
    const read = orchestrator.readModel;
    const thread = read.thread(threadId);
    if (!thread || thread.projectId === null || thread.workspaceId !== workspaceId)
      throw new InvalidRequest("the conversation is not bound to this project workspace");
    const workspace = read.workspace(workspaceId);
    if (
      !workspace ||
      workspace.environmentId !== resources.environmentId ||
      workspace.projectId !== thread.projectId ||
      workspace.kind === "scratch" ||
      workspace.deliveryState === "removed"
    )
      throw new InvalidRequest("workspace is unavailable");
    try {
      const bound = workspaceFiles.bind(workspace);
      if (paths.some((path) => !bound.allowed(path))) throw new InvalidRequest("outside workspace checkout");
      return bound.checkout;
    } catch (error) {
      throw new InvalidRequest(
        "workspace checkout changed: " + (error instanceof Error ? error.message : String(error)),
      );
    }
  }

  async function readGit<T>(
    threadId: string,
    workspaceId: string,
    read: (checkout: ReturnType<typeof gitWorkspace>) => Promise<T>,
    paths: readonly string[] = [],
    ctx?: RpcCallContext,
  ) {
    return readCheckout(() => {
      ctx?.authorize?.();
      return gitWorkspace(threadId, workspaceId, paths);
    }, read);
  }
  async function readCheckout<T>(
    resolve: () => ReturnType<typeof gitWorkspace>,
    read: (checkout: ReturnType<typeof gitWorkspace>) => Promise<T>,
  ) {
    const before = resolve();
    // A root moved aside and restored while a subprocess ran has the same inode.
    // Its directory change time still invalidates that read, including untracked files.
    const roots = [...new Set([before.root.realpath, before.workspaceRoot.realpath])];
    const versions = roots.map(fileVersion);
    const value = await read(before);
    const after = resolve();
    if (
      roots.some((path, i) => fileVersion(path) !== versions[i]) ||
      before.checkoutId !== after.checkoutId ||
      before.workspaceRoot.dev !== after.workspaceRoot.dev ||
      before.workspaceRoot.ino !== after.workspaceRoot.ino ||
      before.workspaceRoot.realpath !== after.workspaceRoot.realpath
    )
      throw new InvalidRequest("workspace checkout changed during Git read");
    return value;
  }
  function actor(ctx?: RpcCallContext): string {
    if (!ctx?.view) return "host";
    if (!extras.auth) throw new Forbidden("missing device grant");
    return extras.auth.commandActor(ctx.view);
  }
  const log = extras.log ?? (() => {});
  const safety = checkpoints ? new RestoreSafety(orchestrator, sessions, checkpoints, extras.restoreHook) : null;
  const planOwner = (ctx?: RpcCallContext) => ({
    actorId: actor(ctx),
    authVersion: ctx?.view?.session.authVersion ?? 1,
  });
  const journal = orchestrator.restorePlans;
  const canResolveFrozen = (ctx: RpcCallContext | undefined, owner: string) =>
    (!ctx?.view || ctx.view.allows("write")) && (ctx?.view?.allows("admin") || actor(ctx) === owner);
  const checkCommand = (commandId: string) => {
    const plan = journal.byCommand(commandId);
    if (plan)
      return unavailable(
        new RestoreRefused(plan.status === "aborted" || plan.resolved_at !== null ? "restore_stale" : "restore_frozen"),
      );
  };
  /** Only the latest finished turn, at most once. Recheck after asynchronous preparation. */
  const undoable = (threadId: string, turnId: string) => {
    if (!safety) return unavailable(new RestoreRefused("restore_snapshot"));
    const read = orchestrator.readModel;
    const thread = read.thread(threadId);
    if (!thread) throw new InvalidRequest(`thread ${threadId} not found`);
    if (thread.projectId === null) throw new InvalidRequest("a conversation without a project has no checkpoints");
    const turn = read.turn(turnId);
    if (!turn || turn.threadId !== threadId) throw new InvalidRequest(`turn ${turnId} not found`);
    if (read.latestTurn(threadId)?.id !== turnId) throw new InvalidRequest("only the latest turn can be undone");
    if (turn.status === "pending" || turn.status === "running") throw new InvalidRequest("the turn is still running");
    if (turn.undoneAt !== null) throw new InvalidRequest("this turn was already undone");
    const scope = rollbackScopeKey(read, threadId, [turn]);
    return {
      undo: safety,
      target: {
        workspace: read.requireWorkspace(thread.workspaceId),
        kind: "turn_undo" as const,
        scope,
        turns: [turn],
        confirm: () => {
          if (undoable(threadId, turnId).target.scope !== scope) throw new RestoreRefused("restore_stale");
        },
      },
    };
  };

  /**
   * Commands being prepared or committed, by id: a resend of the same command while the first is still stopping
   * turns joins it. Another command under that id is refused rather than handed the first one's result.
   */
  const inFlight = new Map<string, { identity: CommandIdentity; ack: Promise<CommandAck> }>();
  type WriteMethod =
    | "worktree.create"
    | "worktree.remove"
    | "worktree.deliver"
    | "worktree.retain"
    | "annotations.create"
    | "annotations.updateStatus"
    | "artifacts.create"
    | "artifacts.revise"
    | "thread.fork"
    | "thread.side.open"
    | "thread.side.promote"
    | "turn.forceStop"
    | "turn.undo"
    | "restore.resolveFrozen";
  const preparing = new Map<string, { identity: CommandIdentity; result: Promise<unknown> }>();
  function write<M extends WriteMethod>(
    method: M,
    run: (params: RpcParams<M>, ctx: RpcCallContext | undefined, identity: CommandIdentity) => Promise<RpcResult<M>>,
  ) {
    return async (params: RpcParams<M>, ctx?: RpcCallContext): Promise<RpcResult<M>> => {
      // These write commands inspect existing resources. Check read even before joining or replaying a receipt.
      ctx?.authorize?.(method === "annotations.create" || method === "annotations.updateStatus" ? ["read"] : []);
      const { commandId } = params;
      const identity = orchestrator.identity(actor(ctx), { method, params });
      if (inFlight.has(commandId)) throw new CommandRejected("command_conflict", "another command is using this id");
      const running = preparing.get(commandId);
      if (running) {
        assertSameCommand(running.identity, identity);
        return (await running.result) as RpcResult<M>;
      }
      const previous = orchestrator.rpcResult(commandId, identity);
      if (previous !== undefined) return RpcMethods[method].result.parse(previous) as RpcResult<M>;
      checkCommand(commandId);
      const result = run(params, ctx, identity)
        .then((value) => {
          orchestrator.recordResult(commandId, identity, method, value);
          return value;
        })
        .finally(() => preparing.delete(commandId));
      preparing.set(commandId, { identity, result });
      return result;
    };
  }
  function trees() {
    if (!extras.worktrees) throw new InvalidRequest("worktrees unavailable");
    return extras.worktrees;
  }
  function preview(ctx?: RpcCallContext) {
    if (!ctx?.view || !extras.auth || !extras.previews) throw new Forbidden("missing preview grant");
    return { auth: extras.auth, previews: extras.previews, view: ctx.view, connectionId: ctx.connectionId };
  }
  const management = (ctx: RpcCallContext | undefined) => {
    if (!extras.auth || !ctx?.authorize) throw new Forbidden("missing device grant");
    ctx.authorize(["admin"]);
    return extras.auth;
  };
  return {
    "auth.createPairing": async (params, ctx) => management(ctx).createPairing(params),
    "auth.listSessions": async (_, ctx) => management(ctx).listSessions(),
    "auth.revokeSession": async ({ sessionId }, ctx) => {
      if (!management(ctx).revokeSession(sessionId)) throw new InvalidRequest("unknown session");
      return {};
    },
    "auth.updateSessionScopes": async ({ sessionId, scopes }, ctx) => {
      const session = management(ctx).updateSessionScopes(sessionId, scopes);
      if (!session) throw new InvalidRequest("unknown or inactive session");
      return session;
    },
    "worktree.list": async (params) => trees().list(params),
    "worktree.create": write("worktree.create", (params, ctx, identity) =>
      trees().create(params, identity, ctx?.authorize),
    ),
    "worktree.deliver": write("worktree.deliver", (params, ctx, identity) =>
      trees().deliver(params, identity, ctx?.authorize),
    ),
    "worktree.retain": write("worktree.retain", (params, ctx, identity) =>
      trees().retain(params, identity, ctx?.authorize),
    ),
    "worktree.remove": write("worktree.remove", (params, ctx, identity) =>
      trees().remove(params, identity, ctx?.authorize),
    ),
    "host.ping": async () => ({}),
    "mermaid.render": async (params, ctx) => {
      if (!extras.mermaid) throw new InvalidRequest("Mermaid renderer unavailable");
      const result = await extras.mermaid.render(params, ctx?.connectionSignal);
      ctx?.authorize?.();
      return result;
    },
    "data.clearPreview": async (_, ctx) => {
      ctx?.authorize?.(["admin"]);

      return {
        environmentId: orchestrator.environmentId,
        expectedScope: orchestrator.clearScope(),
        threads: orchestrator.readModel.threads().length,
        projects: orchestrator.readModel.projects().length,
      };
    },
    "storage.info": async (_, ctx) => {
      ctx?.authorize?.(["admin"]);
      if (!extras.storageInfo) throw new InvalidRequest("storage info unavailable");
      return extras.storageInfo();
    },
    "restore.frozen": async ({ threadId }, ctx) => {
      ctx?.authorize?.(["read"]);
      const read = orchestrator.readModel;
      const thread = read.thread(threadId);
      if (!thread) throw new InvalidRequest(`thread ${threadId} not found`);
      return {
        frozenRestore: journal.frozen(read.requireWorkspace(thread.workspaceId), (owner) =>
          canResolveFrozen(ctx, owner),
        ),
      };
    },
    "restore.resolveFrozen": write("restore.resolveFrozen", async ({ planId, commandId }, ctx, identity) => {
      ctx?.authorize?.(["write"]);
      const plan = journal.find(planId);
      if (!plan || plan.resolved_at !== null || (plan.status !== "partial" && plan.status !== "unknown"))
        throw new InvalidRequest("restore is not frozen", "restore_stale");
      if (!canResolveFrozen(ctx, plan.actor_id)) throw new Forbidden("another device owns the restore");
      journal.resolve(planId, () => orchestrator.recordResult(commandId, identity, "restore.resolveFrozen", {}));
      return {};
    }),
    "turn.undoPreview": async ({ threadId, turnId }, ctx) => {
      const { undo, target } = undoable(threadId, turnId);
      return undo
        .preview(
          {
            ...target,
            confirm: () => {
              ctx?.authorize?.();
              target.confirm();
            },
          },
          planOwner(ctx),
        )
        .catch(unavailable);
    },
    "turn.undo": write("turn.undo", ({ commandId, threadId, turnId, planId }, ctx, identity) =>
      sessions.exclusive(threadId, async () => {
        const { undo, target } = undoable(threadId, turnId);
        if (journal.conflict(target.workspace)) return unavailable(new RestoreRefused("restore_frozen"));
        return sessions.restoreGate
          .run(target.workspace, async () => {
            const changes = await undo.restore(
              {
                ...target,
                confirm: () => {
                  ctx?.authorize?.();
                  target.confirm();
                },
              },
              {
                planId,
                commandId,
                operationId: commandId,
                owner: planOwner(ctx),
                command: (items) => ({
                  commandId,
                  identity,
                  rpcResult: undoFiles(items),
                  command: { type: "turn.markUndone", threadId, turnId },
                }),
              },
            );
            return undoFiles(changes);
          })
          .catch(unavailable);
      }),
    ),
    "thread.rollbackPreview": async ({ threadId, fromTurnId, fileCheck }, ctx) => {
      const startedAt = performance.now();
      const mode = fileCheck === "defer" ? "defer" : fileCheck ? "file_check" : "full";
      let outcome = "error";
      let filesMs = 0;
      try {
        ctx?.authorize?.();
        const read = orchestrator.readModel;
        const scope = rollbackScope(read, threadId, fromTurnId);
        const messages = read.messagesFrom(threadId, scope.turns[0]!.ordinal);
        const key = rollbackScopeKey(read, threadId, scope.turns);
        const expectedScope = typeof fileCheck === "object" ? fileCheck.expectedScope : null;
        if (expectedScope !== null && key !== expectedScope) {
          outcome = "scope_changed";
          throw new CommandRejected("rollback_scope_changed", "the conversation changed during preview");
        }
        const confirmScope = () => {
          ctx?.authorize?.();
          const now = rollbackScope(read, threadId, fromTurnId);
          if (rollbackScopeKey(read, threadId, now.turns) !== key) {
            throw new CommandRejected("rollback_scope_changed", "the conversation changed during preview");
          }
        };
        const base = { scope: key, turns: scope.turns.length, messages };
        const reply = (
          nextOutcome: string,
          rest: Omit<RpcResult<"thread.rollbackPreview">, "scope" | "turns" | "messages">,
        ): RpcResult<"thread.rollbackPreview"> => {
          outcome = nextOutcome;
          return { ...base, ...rest };
        };
        const workspace = read.requireWorkspace(scope.thread.workspaceId);
        const frozen = () => journal.frozen(workspace, (owner) => canResolveFrozen(ctx, owner));
        if (scope.thread.projectId === null) {
          const frozenRestore = frozen();
          return reply(frozenRestore ? "frozen" : "no_project", {
            files: null,
            filesUnavailable: frozenRestore ? new RestoreRefused("restore_frozen").message : null,
            ...(frozenRestore ? { filesUnavailableReason: "restore_frozen" } : {}),
            frozenRestore,
          });
        }
        if (journal.conflict(workspace)) {
          return reply("frozen", {
            files: null,
            filesUnavailable: new RestoreRefused("restore_frozen").message,
            filesUnavailableReason: "restore_frozen",
            frozenRestore: frozen(),
          });
        }
        const target = {
          kind: "thread_rollback" as const,
          workspace,
          scope: key,
          turns: scope.turns,
          confirm: confirmScope,
        };
        if (fileCheck === "defer") {
          const checkStart = performance.now();
          const zeroFiles = Boolean(safety?.canSkipRollbackPreview(target));
          filesMs = performance.now() - checkStart;
          return reply(zeroFiles ? "zero_files" : "pending", {
            ...(zeroFiles ? {} : { filesPending: true as const }),
            files: null,
            filesUnavailable: null,
            frozenRestore: null,
          });
        }
        let filePlan = null;
        let filesUnavailable: string | null = null;
        let filesUnavailableReason: string | null = null;
        const filesStart = performance.now();
        try {
          if (!safety) throw new RestoreRefused("restore_snapshot");
          filePlan = await safety.previewRollback(target, planOwner(ctx));
        } catch (error) {
          if (!(error instanceof RestoreRefused)) throw error;
          confirmScope();
          if (error.cause) log("file restore preview unavailable", error);
          filesUnavailable = error.message;
          filesUnavailableReason = error.reason;
        } finally {
          filesMs = performance.now() - filesStart;
        }
        const frozenRestore = journal.frozen(read.requireWorkspace(scope.thread.workspaceId), (owner) =>
          canResolveFrozen(ctx, owner),
        );
        return reply(frozenRestore ? "frozen" : filesUnavailable ? "unavailable" : filePlan ? "ready" : "zero_files", {
          files: frozenRestore ? null : filePlan,
          filesUnavailable: frozenRestore ? new RestoreRefused("restore_frozen").message : filesUnavailable,
          ...(frozenRestore
            ? { filesUnavailableReason: "restore_frozen" }
            : filesUnavailableReason
              ? { filesUnavailableReason }
              : {}),
          frozenRestore,
        });
      } finally {
        const totalMs = Math.round(performance.now() - startedAt);
        if (totalMs >= SLOW_ROLLBACK_LOG_MS) {
          log(
            `slow rollback preview mode=${mode} outcome=${outcome} totalMs=${totalMs} filesMs=${Math.round(filesMs)}`,
          );
        }
      }
    },
    // In the thread's chain: no turn of it starts while its conversations are cut and its files put back. The provider
    // conversations are copied first (nothing changes there), then the files, then the rollback commits, checked again.
    "thread.rollback": ({ threadId, fromTurnId, scope: confirmed, operationId, planId }, ctx) => {
      const requestedAt = performance.now();
      let queueMs = 0;
      let nativeMs = 0;
      let applyMs = 0;
      let outcome = "error";
      const withFiles = planId !== null;
      return sessions
        .exclusive(threadId, async () => {
          queueMs = performance.now() - requestedAt;
          const commandId = rollbackCommandId(threadId, operationId);
          // Made by an earlier try whose answer was lost: done (what it put back was said then, or never reached).
          ctx?.authorize?.();
          const identity = orchestrator.identity(actor(ctx), {
            type: "thread.rollback",
            threadId,
            fromTurnId,
            scope: confirmed,
            planId,
          });
          const previous = orchestrator.rpcResult(commandId, identity);
          if (previous !== undefined) {
            outcome = "duplicate";
            return RpcMethods["thread.rollback"].result.parse(previous);
          }
          checkCommand(commandId);
          const read = orchestrator.readModel;
          // What the user confirmed, still just that: checked now, before the files, and as the rollback commits.
          const confirmedScope = () => {
            ctx?.authorize?.();
            const now = rollbackScope(read, threadId, fromTurnId);
            if (rollbackScopeKey(read, threadId, now.turns) !== confirmed) {
              throw new CommandRejected(
                "rollback_scope_changed",
                "the conversation recorded more since the rollback was previewed; preview it again",
              );
            }
            return now;
          };
          const scope = confirmedScope();
          const workspace = read.requireWorkspace(scope.thread.workspaceId);
          if (planId !== null) {
            if (journal.conflict(workspace)) return unavailable(new RestoreRefused("restore_frozen"));
            if (!safety) return unavailable(new RestoreRefused("restore_snapshot"));
            if (scope.thread.projectId === null) {
              throw new InvalidRequest("a conversation without a project has no checkpoints");
            }
          }
          const nativeStart = performance.now();
          let conversations;
          try {
            const cwd = await sessions.workingDirectory(scope.thread);
            const plans = conversationPlans(read, threadId, scope.turns[0]!.ordinal - 1);
            conversations = await cutConversations(providers, plans, cwd, "rollback", log, ctx?.authorize);
          } finally {
            nativeMs = performance.now() - nativeStart;
          }
          // A turn may have come and been stopped while the conversations were copied.
          confirmedScope();
          const command = (restored: RpcResult<"thread.rollback">["files"]): Envelope => ({
            commandId,
            identity,
            rpcResult: { files: restored },
            command: { type: "thread.rollBack", threadId, fromTurnId, scope: confirmed, conversations },
          });
          if (planId === null) {
            const commitStart = performance.now();
            try {
              orchestrator.dispatch(command(null));
            } finally {
              applyMs = performance.now() - commitStart;
            }
            outcome = "ok";
            return { files: null };
          }
          if (!safety) return unavailable(new RestoreRefused("restore_snapshot"));
          const restoreStart = performance.now();
          try {
            const result = await sessions.restoreGate
              .run(workspace, async () => {
                const restored = await safety.restore(
                  { kind: "thread_rollback", workspace, scope: confirmed, turns: scope.turns, confirm: confirmedScope },
                  {
                    planId,
                    operationId,
                    commandId,
                    owner: planOwner(ctx),
                    command: (changes) => command(undoFiles(changes)),
                  },
                );
                return { files: undoFiles(restored) };
              })
              .catch(unavailable);
            outcome = "ok";
            return result;
          } finally {
            applyMs = performance.now() - restoreStart;
          }
        })
        .finally(() => {
          const totalMs = Math.round(performance.now() - requestedAt);
          if (totalMs >= SLOW_ROLLBACK_LOG_MS) {
            const applyLabel = withFiles ? "restoreMs" : "commitMs";
            log(
              `slow rollback confirm outcome=${outcome} withFiles=${withFiles} totalMs=${totalMs} queueMs=${Math.round(queueMs)} nativeMs=${Math.round(nativeMs)} ${applyLabel}=${Math.round(applyMs)}`,
            );
          }
        });
    },
    "thread.rollbackStatus": ({ threadId, operationId }, ctx) =>
      sessions.exclusive(threadId, async (): Promise<RpcResult<"thread.rollbackStatus">> => {
        ctx?.authorize?.();
        const commandId = rollbackCommandId(threadId, operationId);
        const actorId = actor(ctx);
        if (orchestrator.hasReceiptFor(commandId, actorId)) return { status: "committed" };
        const plan = journal.byCommand(commandId);
        if (plan && plan.actor_id !== actorId) throw new Forbidden("another device owns the restore");
        if (!plan || plan.status === "aborted") return { status: "not_started" };
        return {
          status: plan.status === "partial" ? "partial" : "unknown",
          ...(plan.resolved_at !== null ? { resolved: true } : {}),
        };
      }),
    "thread.fork": write(
      "thread.fork",
      async ({ commandId, threadId, sourceThreadId, throughTurnId, title, asChild, locale }, ctx, identity) => {
        const read = orchestrator.readModel;
        const source = read.thread(sourceThreadId);
        if (!source) throw new CommandRejected("thread_not_found", `thread ${sourceThreadId} not found`);
        if (read.thread(threadId)) throw new CommandRejected("thread_exists", `thread ${threadId} already exists`);
        const through = forkThrough(read, source.id, throughTurnId);
        resources.validateFork(source.id, through.ordinal);
        // Settle any in-flight answer deliveries inside the fork range so the forked copy never freezes a stale `pending` row.
        for (const reqId of read.pendingDeliveryRequestIdsThrough(source.id, through.ordinal)) {
          await sessions.awaitRequestDelivery(reqId).catch(() => {});
        }
        const cwd = sessions.workingPath(source);
        // Only independent scratch forks start a new task tree and therefore use another folder.
        const sameFolder = asChild || read.requireWorkspace(source.workspaceId).kind !== "scratch";
        const plans = sameFolder ? conversationPlans(read, source.id, through.ordinal) : [];
        const conversations = await cutConversations(providers, plans, cwd, "fork", log, ctx?.authorize);
        ctx?.authorize?.();
        orchestrator.dispatch({
          commandId,
          identity,
          rpcResult: { throughTurnId: through.id },
          command: {
            type: "thread.fork",
            threadId,
            sourceThreadId: source.id,
            throughTurnId: through.id,
            title: title.trim(),
            asChild,
            ...(locale ? { locale } : {}),
            conversations,
          },
        });
        return { throughTurnId: through.id };
      },
    ),
    "thread.side.preview": async ({ threadId }) => {
      const read = orchestrator.readModel;
      return { expectedVersion: sideVersion(read, requireSide(read, threadId)) };
    },
    "thread.side.open": write("thread.side.open", async ({ commandId, threadId }, ctx, identity) => {
      const read = orchestrator.readModel;
      const owner = requireSideOwner(read, threadId);
      assertProviderAvailable(providers, owner.model.provider);
      ctx?.authorize?.();
      const existing = read.sideChatOf(owner.id);
      const sideThreadId = existing?.id ?? randomUUID();
      if (!existing) {
        assertRpcPermissionSupported(providers, owner.model.provider, "plan", { allowUnknown: false });
        orchestrator.dispatch({
          commandId,
          identity,
          rpcResult: { sideThreadId },
          command: {
            type: "side.open",
            threadId: sideThreadId,
            ownerThreadId: owner.id,
            anchor: sideAnchorOf(read, sessions, owner),
          },
        });
      }
      sessions.prewarmSide(sideThreadId, ctx?.authorize);
      return { sideThreadId };
    }),
    "thread.side.promote": write("thread.side.promote", async ({ commandId, sideThreadId }, ctx, identity) => {
      const read = orchestrator.readModel;
      const side = requireSide(read, sideThreadId);
      const owner = side.parentThreadId === null ? undefined : read.thread(side.parentThreadId);
      if (!owner) throw new CommandRejected("parent_not_found", `the side chat ${side.id} has no conversation`);
      assertRpcPermissionSupported(providers, side.model.provider, owner.permissionMode, { allowUnknown: true });
      if (read.activeTurn(side.id)) {
        throw new CommandRejected(
          "thread_busy",
          "the side chat is still running; turn it into a child once it is done",
        );
      }
      // The owner's provider conversations, copied up to where the side chat branched (neither temporary
      // fork can be kept), for the child that works where its owner does; what they lack (the side chat's own
      // records, the owner's turn that ran when it opened) is handed over below (Codex) or with the first message.
      const expectedVersion = sideVersion(read, side);
      const through = promoteThrough(read, side);
      // Settle any in-flight answer deliveries in the side chat or the owner's copied range before promoting
      // so moved/copied request rows never freeze a stale `pending` delivery status.
      for (const reqId of read.pendingDeliveryRequestIdsForThread(side.id)) {
        await sessions.awaitRequestDelivery(reqId).catch(() => {});
      }
      if (through) {
        for (const reqId of read.pendingDeliveryRequestIdsThrough(owner.id, through.ordinal)) {
          await sessions.awaitRequestDelivery(reqId).catch(() => {});
        }
      }
      // Reject broken history before copying a provider session. Dispatch revalidates after the async cut.
      ctx?.authorize?.();
      if (through) resources.validateFork(owner.id, through.ordinal);
      resources.validatePromotion(side.id, promotionRunning(read, side, through));
      const plans = through ? conversationPlans(read, owner.id, through.ordinal) : [];
      const conversations = await cutConversations(
        providers,
        plans,
        sessions.workingPath(owner),
        "fork",
        log,
        ctx?.authorize,
      );
      ctx?.authorize?.();
      const threadId = randomUUID();
      orchestrator.dispatch({
        commandId,
        identity,
        rpcResult: { threadId },
        command: {
          type: "side.promote",
          expectedVersion,
          sideThreadId: side.id,
          threadId,
          title: side.title,
          conversations,
        },
      });
      // Codex's copy takes the side chat's records now, before the child is shown.
      await sessions.handOffPromoted(threadId, ctx?.authorize);
      return { threadId };
    }),
    "export.markdown": async ({ directory, locale }, ctx) => {
      if (!isAbsolute(directory)) throw new InvalidRequest("the folder must be an absolute path");
      try {
        const providerNames = new Map(providers.snapshots().map((s) => [s.provider, s.displayName]));
        return await exportConversations(
          orchestrator.readModel,
          directory,
          undefined,
          providerNames,
          ctx?.authorize,
          resources,
          locale,
        );
      } catch (error) {
        throw new InvalidRequest(`could not export to ${directory}: ${error instanceof Error ? error.message : error}`);
      }
    },
    "task.changes": async ({ taskId }) => {
      if (!checkpoints) throw new InvalidRequest("checkpoints are not available on this Host");
      const read = orchestrator.readModel;
      const task = read.task(taskId);
      if (!task) throw new InvalidRequest(`task ${taskId} not found`);
      const child = read.thread(task.childThreadId);
      if (!child) throw new InvalidRequest("the task's conversation is gone");
      if (child.projectId === null) throw new InvalidRequest("a conversation without a project has no checkpoints");
      return taskChanges(read, checkpoints, task).catch(unavailable);
    },
    "git.branchInfo": async (params, ctx) => {
      if (!git) throw new InvalidRequest("git status is not available on this Host");
      const model = orchestrator.readModel;
      if ("threadId" in params) {
        ctx?.authorize?.();
        const thread = model.thread(params.threadId);
        if (!thread) throw new InvalidRequest(`thread ${params.threadId} not found`);
        if (thread.projectId === null) return null;
        return readGit(thread.id, thread.workspaceId, (identity) => git.branchInfo(identity), [], ctx);
      }
      const projectId = params.projectId;
      const id = model.project(projectId)?.defaultWorkspaceId;
      if (!id) throw new InvalidRequest("unknown project");
      return readCheckout(
        () => {
          ctx?.authorize?.();
          const w = model.requireWorkspace(id);
          if (
            model.project(projectId)?.defaultWorkspaceId !== id ||
            w.environmentId !== orchestrator.environmentId ||
            w.projectId !== projectId ||
            w.kind !== "local" ||
            w.deliveryState === "removed"
          )
            throw new InvalidRequest("invalid default project workspace");
          return workspaceFiles.bind(w).checkout;
        },
        (identity) => git.branchInfo(identity),
      );
    },
    "git.status": async ({ threadId }) => {
      if (!git) throw new InvalidRequest("git status is not available on this Host");
      const thread = orchestrator.readModel.thread(threadId);
      if (!thread) throw new InvalidRequest(`thread ${threadId} not found`);
      if (thread.projectId === null) return null;
      try {
        return await readGit(threadId, thread.workspaceId, (identity) => git.status(identity));
      } catch (error) {
        throw new InvalidRequest(`cannot read git status: ${error instanceof Error ? error.message : String(error)}`);
      }
    },
    "git.watchChanges": async ({ threadId, workspaceId, enabled, watchId }, ctx) => {
      if (!git || !ctx?.setGitWatch) throw new InvalidRequest("Git subscriptions are unavailable");
      if (!enabled) {
        ctx.setGitWatch(threadId);
        return { top: null, checkoutId: null };
      }
      const identity = gitWorkspace(threadId, workspaceId);
      if (identity.kind !== "git") {
        ctx.setGitWatch(threadId);
        return { top: null, checkoutId: null };
      }
      const top = identity.root.realpath;
      ctx.setGitWatch(threadId, (notify) =>
        git.watchChanges(identity, (watchLost?: boolean) => {
          files?.invalidate(identity.root.realpath);
          files?.invalidate(identity.workspaceRoot.realpath);
          notify(top, watchLost ? (watchId ?? threadId) : undefined);
        }),
      );
      return { top, checkoutId: identity.checkoutId };
    },
    "git.fileChange": async ({ threadId, workspaceId, path }) => {
      if (!gitChanges) throw new InvalidRequest("git changes are not available on this Host");
      try {
        return await readGit(
          threadId,
          workspaceId,
          (identity) =>
            gitChanges.fileChange(identity, path, (endpoints) =>
              orchestrator.readModel.changeOwners(threadId, endpoints),
            ),
          [path],
        );
      } catch (error) {
        throw new InvalidRequest(`cannot read file change: ${error instanceof Error ? error.message : String(error)}`);
      }
    },
    "git.changes": async ({ threadId }) => {
      if (!gitChanges) throw new InvalidRequest("git changes are not available on this Host");
      const read = orchestrator.readModel;
      const thread = read.thread(threadId);
      if (!thread) throw new InvalidRequest(`thread ${threadId} not found`);
      const projectId = thread.projectId;
      if (projectId === null) return { state: "noProject" };
      try {
        return await readGit(threadId, thread.workspaceId, (identity) =>
          gitChanges.changes(identity, (endpoints) => read.changeOwners(threadId, endpoints)),
        );
      } catch (error) {
        throw new InvalidRequest(`cannot read git changes: ${error instanceof Error ? error.message : String(error)}`);
      }
    },
    "git.fileDiff": async ({ threadId, workspaceId, path, oldPath }) => {
      if (!gitChanges) throw new InvalidRequest("git changes are not available on this Host");
      try {
        return await readGit(
          threadId,
          workspaceId,
          (identity) => gitChanges.fileDiff(identity, path, oldPath ?? null),
          oldPath ? [path, oldPath] : [path],
        );
      } catch (error) {
        if (error instanceof NotRepository || error instanceof OutsideFolder) throw new InvalidRequest(error.message);
        throw new InvalidRequest(`cannot read the diff: ${error instanceof Error ? error.message : String(error)}`);
      }
    },
    "threads.search": async ({ query, includeArchived, limit }) =>
      orchestrator.readModel.searchMessages(query, { includeArchived, limit }),
    "rules.files": async ({ threadId }) => {
      const thread = orchestrator.readModel.thread(threadId);
      if (!thread) throw new InvalidRequest(`thread ${threadId} not found`);
      const cwd = thread.projectId === null ? null : await sessions.workingDirectory(thread);
      return { files: await providers.ruleFiles(cwd) };
    },
    "resources.resolveLocal": async ({ ref }, ctx) => {
      const auth = extras.auth;
      if (!ctx?.view || !auth) throw new Forbidden("missing device grant");
      auth.authorize(ctx.view, ["read"]);
      if (!isLocalDesktop(ctx)) return { ok: false, reason: "remote_environment" };
      const result = resources.resolveLocal(ref, (error) => log("resolveLocal", ref.kind, error));
      auth.authorize(ctx.view, ["read"]);
      return result;
    },
    "assets.resolve": async ({ threadId, turnId, targets, includeImageTicket }, ctx) => {
      if (!ctx?.view || !extras.auth) throw new Forbidden("missing device grant");
      const { view } = ctx;
      const { auth } = extras;
      auth.authorize(view, ["read"]);
      const read = orchestrator.readModel;
      const thread = read.thread(threadId);
      const turn = turnId ? read.turn(turnId) : undefined;
      const closedTurn =
        thread !== undefined &&
        turn !== undefined &&
        turn.threadId === threadId &&
        turn.status !== "running" &&
        turn.status !== "pending";
      let closedBindings:
        | {
            bound: Map<string, ResourceRef>;
            failed: Map<string, FailedAssetReason>;
            truncated: boolean;
          }
        | undefined;
      const getClosedBindings = () => {
        if (closedBindings) return closedBindings;
        const bound = new Map<string, ResourceRef>();
        const failed = new Map<string, FailedAssetReason>();
        let truncated = false;
        for (const item of read.turnMessageItems(turnId!)) {
          if (item.kind === "assistant_message") {
            for (const entry of assistantAssetBindings(item)) {
              if (!bound.has(entry.target)) bound.set(entry.target, entry.ref);
            }
            for (const entry of item.failedAssets ?? []) {
              if (!failed.has(entry.target)) failed.set(entry.target, entry.reason);
            }
            if (item.assetBindingTruncated) truncated = true;
          } else if (item.kind === "user_message") {
            for (const entry of item.inlineAssets ?? []) {
              if (!bound.has(entry.target)) bound.set(entry.target, entry.ref);
            }
            for (const entry of item.failedAssets ?? []) {
              if (!failed.has(entry.target)) failed.set(entry.target, entry.reason);
            }
            if (item.assetBindingTruncated) truncated = true;
          }
        }
        closedBindings = { bound, failed, truncated };
        return closedBindings;
      };
      return targets.map((raw) => {
        let result: ReturnType<typeof resources.assets.resolve>;
        if (closedTurn && isImmutableAssetLocator(parseAssetLocator(raw))) {
          const { bound, failed, truncated } = getClosedBindings();
          const boundRef = bound.get(raw);
          if (boundRef) {
            result = resources.assets.resolveBound(boundRef, (error) => log("assets.resolve", error));
          } else {
            const failedReason = failed.get(raw);
            result = {
              kind: "error" as const,
              reason: failedReason ?? (truncated ? "binding_truncated" : "invalid_reference"),
            };
          }
        } else {
          result = resources.assets.resolve(raw, {
            threadId,
            turnId,
            purpose: "render",
            onError: (error) => log("assets.resolve", error),
          });
        }
        if (result.kind !== "resolved" || !includeImageTicket || !result.mime.startsWith("image/")) return result;
        const target = imageTarget(result);
        try {
          resources.content(target);
        } catch (error) {
          log("assets.resolve content", error);
          return classifyAssetResolveError(error);
        }
        return { ...result, grant: auth.grantRead(view, target) };
      });
    },
    "resources.grantRead": async (target, ctx) => {
      if (!ctx?.view || !extras.auth) throw new Forbidden("missing device grant");
      extras.auth.authorize(ctx.view, ["read"]);
      resources.content(target, actor(ctx));
      return extras.auth.grantRead(ctx.view, target);
    },
    "annotations.list": async (params) => listAnnotations(resources, params),
    "annotations.create": write("annotations.create", async (params, ctx, identity) =>
      createAnnotation(orchestrator, params, identity, ctx?.authorize),
    ),
    "annotations.updateStatus": write(
      "annotations.updateStatus",
      async ({ commandId, annotationId, status }, ctx, identity) => {
        const annotation = { ...resources.annotation(annotationId), status, updatedAt: Date.now() };
        ctx?.authorize?.();
        orchestrator.dispatch({
          commandId,
          identity,
          command: { type: "annotation.record", annotation },
          rpcResult: {},
        });
        return {};
      },
    ),
    "preview.openFile": async ({ threadId, source }, ctx) => {
      const { previews, view, auth, connectionId } = preview(ctx);
      auth.authorize(view, ["read"]);
      const thread = orchestrator.readModel.thread(threadId);
      if (!thread) throw new Forbidden("unknown preview owner");
      if (source.kind === "resource") {
        const file = resources.previewFile(threadId, source.resource);
        if (!file) throw new Forbidden("uncommitted or unrelated preview resource");
        return previews.openFile(file, threadId, view, connectionId);
      }
      if (source.kind === "workspace") {
        const boundWorkspace = orchestrator.readModel.requireWorkspace(source.workspaceId);
        if (boundWorkspace.environmentId !== resources.environmentId) throw new Forbidden("wrong preview workspace");
        const file = workspaceFiles.bind(boundWorkspace).preview(source.path, source.revision);
        const valid = () => {
          const current = orchestrator.readModel.thread(threadId);
          const workspace = orchestrator.readModel.workspace(source.workspaceId);
          return (
            current?.createdAt === thread.createdAt &&
            workspace?.version === boundWorkspace.version &&
            workspace.deliveryState !== "removed"
          );
        };
        return previews.openFile({ ...file, valid }, threadId, view, connectionId);
      }
      if (!isLocalDesktop(ctx) || !extras.pickPreviewFile) throw new Forbidden("local desktop required");
      if (source.kind === "external")
        return previews.reopenExternal(source.previewSessionId, threadId, view, connectionId);
      const selected = await extras.pickPreviewFile(source.title);
      if (!selected) return null;
      ctx.authorize?.();
      return previews.openFile(
        {
          ...selected,
          valid: () => orchestrator.readModel.thread(threadId)?.createdAt === thread.createdAt && selected.valid(),
        },
        threadId,
        view,
        connectionId,
        true,
      );
    },
    "preview.createSession": async (params, ctx) => {
      const { previews, view, connectionId } = preview(ctx);
      return previews.create(params, view, connectionId);
    },
    "preview.revokeSession": async ({ previewSessionId }, ctx) => {
      const { previews, view } = preview(ctx);
      previews.revoke(previewSessionId, view);
      return {};
    },
    "preview.bridgeAction": async (params, ctx) => {
      const { previews, auth, view, connectionId } = preview(ctx);
      return bridgeAction(orchestrator, previews, auth, view, connectionId, params);
    },
    "artifacts.outputs": async ({ threadId }) => resources.outputs(requireThread(orchestrator, threadId)),
    "artifacts.list": async ({ threadId }) => resources.list(requireThread(orchestrator, threadId)),
    "artifacts.get": async ({ artifactId }) => resources.get(artifactId),
    "artifacts.create": write("artifacts.create", async (params, ctx, identity) => {
      ctx?.authorize?.();
      return resources.publish(params, identity, "user", ctx?.authorize);
    }),
    "artifacts.revise": write("artifacts.revise", async (params, ctx, identity) => {
      ctx?.authorize?.();
      return resources.publish(params, identity, "user", ctx?.authorize);
    }),
    "resources.import": async ({ path }, ctx) => {
      if (!isAbsolute(path)) throw new InvalidRequest("the path must be absolute");
      try {
        const authorize = ctx?.authorize;
        const authorizeReuse = isLocalDesktop(ctx) && authorize ? () => authorize(["read"]) : undefined;
        return await resources.importFile(path, ctx?.authorize, actor(ctx), authorizeReuse);
      } catch (error) {
        if (error instanceof Forbidden) throw error;
        if (error instanceof AttachmentTooLarge) throw new InvalidRequest(error.message);
        if (error instanceof AttachmentIsFolder) throw new InvalidRequest(error.message, ATTACHMENT_FOLDER_REASON);
        throw new InvalidRequest(`cannot attach ${path}: ${error instanceof Error ? error.message : String(error)}`);
      }
    },
    "files.context": async ({ threadId }, ctx) => readWorkspace(threadId, ctx, (f) => f.context()),
    "files.listDir": async ({ threadId, dir, cursor, limit }, ctx) =>
      readWorkspace(threadId, ctx, (f) => f.listDir(dir, cursor, limit)),
    "files.stat": async ({ threadId, path }, ctx) => readWorkspace(threadId, ctx, (f) => f.stat(path)),
    "files.read": async ({ threadId, path, ifRevision }, ctx) =>
      readWorkspace(threadId, ctx, (f) => f.read(path, ifRevision)),
    "files.resolve": async ({ threadId, path }, ctx) => {
      const allowOutsideWorkspace = isLocalDesktop(ctx);
      return readWorkspace(threadId, ctx, (bound) =>
        resolveWorkspaceFile({
          bound,
          rawPath: path,
          allowOutsideWorkspace,
          resourcesRoot: resources.root,
          protectedRoots: [orchestrator.drafts.root],
        }),
      );
    },
    "files.search": async ({ threadId, projectId, query, limit, fresh }, ctx) => {
      if (!files) throw new InvalidRequest("file search is not available on this Host");
      if (threadId === null && projectId === null) return { paths: [], truncated: false };
      const model = orchestrator.readModel;
      const get = () => composerWorkspace(threadId, projectId, false);
      const workspace = get();
      if (threadId !== null && workspace.kind === "scratch") await sessions.workingDirectory(model.thread(threadId)!);
      ctx?.authorize?.();
      const { result, after } = await searchWorkspace(
        workspace,
        get,
        ctx,
        "file search",
        (before, validateListing) =>
          files.search(
            workspace.path,
            query,
            limit,
            workspace.kind === "scratch",
            before.listingVersion(),
            Boolean(fresh),
            validateListing,
          ),
        () => files.invalidate(workspace.path),
      );
      return { ...result, paths: result.paths.filter((path) => after.allowed(path)) };
    },
    "providers.workspaceCommands": async (target, ctx) => {
      if (!providers.adapter(target.provider)) throw new InvalidRequest(`${target.provider} skills are unavailable`);
      assertProviderAvailable(providers, target.provider);
      const list = () =>
        withSkillTarget(target, ctx, async (context, validateListing) => {
          const { provider } = target;
          const skillSupport = providers.skillSupport(provider);
          const readTrust = async () => {
            const trustSupport = providers.workspaceTrustSupport(provider);
            if (!trustSupport?.supported || context.cwd === null || context.scratch) return undefined;
            try {
              const checked = await trustSupport.check(context.cwd, { fresh: false });
              return checked.state;
            } catch (error) {
              log(`workspace trust check during workspaceCommands failed for ${provider}`, error);
              return undefined;
            }
          };
          if (!providers.skills.has(provider)) {
            const workspaceTrust = await readTrust();
            return {
              commands: [],
              error: null,
              unsupportedReason:
                skillSupport && !skillSupport.supported
                  ? skillSupport.reason
                  : `${provider} does not support skill discovery`,
              ...(workspaceTrust !== undefined ? { workspaceTrust } : {}),
            };
          }
          const { commands, error, pendingSession } = await providers.skills.list(provider, context, validateListing);
          const workspaceTrust = await readTrust();
          return {
            commands,
            error,
            ...(pendingSession ? { pendingSession } : {}),
            ...(workspaceTrust !== undefined ? { workspaceTrust } : {}),
          };
        });
      // Rendering a restored message may read legacy skill names. Only an explicit refresh
      // (opening the command menu or retrying) should expedite the provider's startup probes.
      return providers.withOperation(target.provider, list, undefined, target.fresh ? "interactive" : "background");
    },
    "providers.workspaceTrust": async (target, ctx) => {
      const adapter = providers.adapter(target.provider);
      if (!adapter) throw new InvalidRequest(`provider ${target.provider} is not configured on this Host`);
      const getWorkspace = () => resolveTrustTargetWorkspace(target);
      const ws = getWorkspace();
      if (ws.kind === "scratch" || !adapter.workspaceTrust.supported) {
        ctx?.authorize?.();
        return { state: "not_applicable", canGrant: false, targetPath: null, confirmationToken: null };
      }
      const trust = adapter.workspaceTrust;
      const checkProvider = () => assertReadyTrustProvider(target.provider);
      checkProvider();
      return providers.withOperation(
        target.provider,
        async () => {
          const { result, after } = await searchWorkspace(
            ws,
            () => {
              checkProvider();
              return getWorkspace();
            },
            ctx,
            "workspace trust",
            (_before, validateListing) =>
              trust.check(ws.path, { fresh: target.fresh }).then((checked) => {
                validateListing();
                return checked;
              }),
            () => {},
          );
          const confirmationToken =
            result.state === "untrusted" && result.canGrant && result.targetPath
              ? workspaceTrustConfirmationToken({
                  provider: target.provider,
                  workspaceId: ws.id,
                  workspaceVersion: ws.version,
                  checkoutId: after.checkout.checkoutId,
                  targetPath: result.targetPath,
                })
              : null;
          return { ...result, confirmationToken };
        },
        undefined,
        target.fresh ? "interactive" : "background",
      );
    },
    "providers.trustWorkspace": async (target, ctx) => {
      const local = requireLocalDesktop(ctx, ["read", "write"]);
      const adapter = providers.adapter(target.provider);
      if (!adapter) throw new InvalidRequest(`provider ${target.provider} is not configured on this Host`);
      if (!adapter.workspaceTrust.supported) {
        throw new InvalidRequest(`${target.provider} does not support workspace folder trust`);
      }
      const trust = adapter.workspaceTrust;
      const checkProvider = () => {
        local.authorize?.(["read", "write"]);
        assertReadyTrustProvider(target.provider);
      };
      checkProvider();
      const getWorkspace = () => resolveTrustTargetWorkspace(target);
      const ws = getWorkspace();
      if (ws.kind === "scratch") {
        throw new InvalidRequest("scratch workspaces cannot be trusted");
      }
      const before = workspaceFiles.bind(ws);
      const guard = before.guardRoot();
      const assertUnchangedWorkspace = () => {
        const current = getWorkspace();
        const after = workspaceFiles.bind(current);
        if (
          current.id !== ws.id ||
          current.version !== ws.version ||
          current.path !== ws.path ||
          before.checkout.checkoutId !== after.checkout.checkoutId ||
          !guard.unchanged()
        ) {
          throw new InvalidRequest("workspace checkout changed during workspace trust");
        }
      };
      const finalizeCommittedTrust = async (committedTargetPath: string) => {
        if (providers.skills.has(target.provider)) {
          providers.skills.invalidate(target.provider);
        }
        const reloadScopes = committedTargetPath === ws.path ? [ws.path] : [committedTargetPath, ws.path];
        return sessions.closeIdleSessionsForWorkspace(target.provider, reloadScopes);
      };
      let grantedTargetPath = ws.path;
      try {
        const granted = await providers.withOperation(
          target.provider,
          async () => {
            checkProvider();
            assertUnchangedWorkspace();
            return trust.grant(ws.path, {
              beforeWrite: (resolvedTargetPath) => {
                checkProvider();
                assertUnchangedWorkspace();
                const expectedToken = workspaceTrustConfirmationToken({
                  provider: target.provider,
                  workspaceId: ws.id,
                  workspaceVersion: ws.version,
                  checkoutId: before.checkout.checkoutId,
                  targetPath: resolvedTargetPath,
                });
                if (expectedToken !== target.confirmationToken) {
                  throw new InvalidRequest("workspace trust target changed; please reconfirm");
                }
              },
            });
          },
          undefined,
          "interactive",
        );
        grantedTargetPath = granted.targetPath;
      } catch (error) {
        if (error instanceof WorkspaceTrustVerificationError) {
          // Trust write already committed on disk/config; always invalidate skills and schedule session reload
          // before surfacing the post-write verification error.
          await finalizeCommittedTrust(error.committedTargetPath).catch(() => {});
          throw new InvalidRequest(error.message);
        }
        if (error instanceof Forbidden || error instanceof InvalidRequest) throw error;
        throw new InvalidRequest(error instanceof Error ? error.message : String(error));
      }
      const { reopenedSessions, activeSessionPendingReload } = await finalizeCommittedTrust(grantedTargetPath);
      return { trusted: true, reopenedSessions, activeSessionPendingReload };
    },
    "providers.list": async () => providers.snapshots(),
    "providers.refresh": async ({ provider }) => {
      if (!providers.adapter(provider)) throw new InvalidRequest(`provider ${provider} is not configured on this Host`);
      assertMaintenanceAllowed(providers, provider);
      return providers.recheck(provider);
    },
    "providers.refreshQuota": async ({ provider }) => {
      if (!providers.adapter(provider)) throw new InvalidRequest(`provider ${provider} is not configured on this Host`);
      assertMaintenanceAllowed(providers, provider);
      const snapshot = await providers.refreshQuota(provider, { reconnectIfNotReady: true });
      if (!snapshot) throw new InvalidRequest(`provider ${provider} is not configured on this Host`);
      return snapshot;
    },
    "providers.redeemCodexReset": async ({ key, requestId }, ctx) => {
      const authorize = () => {
        requireLocalDesktop(ctx, ["read", "admin"]);
        assertProviderAvailable(providers, "codex");
        if (providers.snapshot("codex")?.status.state !== "ready") throw new InvalidRequest("Codex is not ready");
      };
      authorize();
      const adapter = providers.adapter("codex");
      if (!adapter?.redeemReset) throw new InvalidRequest("Codex reset unavailable");
      try {
        const outcome = await providers.withOperation("codex", () => adapter.redeemReset!(key, requestId, authorize));
        const refreshed = await providers.refreshAfterReset().catch((error) => {
          extras.log?.("refresh after Codex reset failed", error);
          return false;
        });
        return { outcome, refreshed };
      } catch (error) {
        if (error instanceof Forbidden || error instanceof InvalidRequest) throw error;
        void providers.refreshAfterReset().catch((e) => extras.log?.("refresh after Codex reset failed", e));
        throw new InvalidRequest(error instanceof Error ? error.message : String(error));
      }
    },
    "providers.checkUpdates": async ({ provider }) => {
      if (provider !== undefined && !providers.adapter(provider)) {
        throw new InvalidRequest(`provider ${provider} is not configured on this Host`);
      }
      return providers.checkUpdates(provider);
    },
    "providers.installRuntime": runtimeOperation("install"),
    "providers.updateRuntime": runtimeOperation("update"),
    "providers.rollbackRuntime": runtimeOperation("rollback"),
    "providers.cancelRuntime": runtimeOperation("cancel"),
    "providers.login": runtimeOperation("login"),
    "orchestration.dispatch": async (envelope, ctx) => {
      ctx?.authorize?.();
      const identity = orchestrator.identity(actor(ctx), envelope.command);
      // Check in-flight FIRST so concurrent retries with the same commandId join the live promise
      // (including awaiting provider delivery for `request.respond`) instead of short-circuiting on the receipt.
      if (preparing.has(envelope.commandId))
        throw new CommandRejected("command_conflict", "another command is using this id");
      const running = inFlight.get(envelope.commandId);
      if (running) {
        assertSameCommand(running.identity, identity);
        return running.ack;
      }
      // An already committed command answers from its receipt before any I/O: a retry must not be refused
      // because the directory it validated has since moved. The Orchestrator still deduplicates in-transaction.
      const receipt = orchestrator.receipt(envelope.commandId, identity);
      if (receipt) {
        // A retried clear also finishes the attachment sweep the first attempt may not have.
        if (envelope.command.type === "data.clear") await finishClear(orchestrator, resources);
        // For a retried `request.respond`, never return a fake success receipt if provider delivery failed, is uncertain,
        // or never confirmed (even if the `runtime_requests` row was deleted by rollback or projection write failed).
        if (envelope.command.type === "request.respond") {
          const requestId = envelope.command.requestId;
          const readStatus = () => {
            const receiptStatus = orchestrator.receiptDeliveryStatus(envelope.commandId);
            const rowStatus = orchestrator.readModel.request(requestId)?.deliveryStatus ?? null;
            if (receiptStatus === "failed" || rowStatus === "failed") return "failed" as const;
            if (receiptStatus === "uncertain" || rowStatus === "uncertain") return "uncertain" as const;
            if (receiptStatus === "pending" || rowStatus === "pending") return "pending" as const;
            return receiptStatus ?? rowStatus;
          };
          let status = readStatus();
          if (status === "pending") {
            await sessions.awaitRequestDelivery(requestId);
            status = readStatus();
          }
          if (status === "failed") {
            throw new RequestDeliveryError("failed", `answer delivery for request ${requestId} failed`);
          }
          if (status !== "delivered") {
            throw new RequestDeliveryError("uncertain", `answer delivery for request ${requestId} is uncertain`);
          }
        }
        return receipt;
      }
      checkCommand(envelope.commandId);
      const identities = new Map(providers.registeredProviders().map((id) => [id, providers.identityEpoch(id)]));
      const admission = createCommandAdmission(providers, sessions, identities);
      const work = (async () => {
        const budget = { stopRounds: MAX_STOP_ROUNDS, deadline: Date.now() + DELETE_DEADLINE_MS };
        for (;;) {
          let prepared = await prepare(
            envelope,
            orchestrator,
            providers,
            sessions,
            budget,
            resources,
            identity.actorId,
            ctx,
          );
          // Editing an auto-running entry would otherwise let a writer inject the next turn.
          const editing =
            prepared.command.type === "queue.edit" && orchestrator.readModel.queueEntry(prepared.command.messageId);
          ctx?.authorize?.(editing && editing.pausedAt === null ? ["exec"] : []);
          // Past the deadline the client has given up (or is about to): a delete must not commit after that.
          const deleting = prepared.command.type === "thread.delete" || prepared.command.type === "project.delete";
          if (deleting && Date.now() >= budget.deadline) throw tooLong();
          let vaultStored: { requestId: string; commandId: string } | null = null;
          try {
            // Declarative provider/permission checks right at the commit boundary (zero awaits before dispatch);
            // branch-dependent commands consult `admission` from their real decision point inside `decide`.
            assertDeclaredCommandProviders(prepared.command, orchestrator, providers, identities);
            if (prepared.command.type === "settings.update" && prepared.command.patch.providerRuntimes) {
              const local = requireLocalDesktop(ctx, ["read", "admin"]);
              const changes = Object.entries(prepared.command.patch.providerRuntimes);
              const validate = (provider: string, pref: (typeof changes)[number][1], drained: boolean) => {
                const name = providers.providerName(provider);
                const count = sessions.activeTurnsForProvider(provider);
                if (count)
                  throw new InvalidRequest("Cannot change CLI during a turn", "provider_update_active_sessions", {
                    name,
                    count,
                  });
                try {
                  providers.validatePreference(provider, pref);
                  providers.assertRuntimeIdle(provider, drained);
                } catch (error) {
                  if (error instanceof StructuredHostError)
                    throw new InvalidRequest(error.message, error.reason, error.reasonParams);
                  throw new InvalidRequest(error instanceof Error ? error.message : String(error));
                }
              };
              for (const [provider, pref] of changes) validate(provider, pref, false);
              await Promise.all(changes.map(([provider]) => sessions.closeIdleProviderSessions(provider)));
              local.authorize?.(["read", "admin"]);
              for (const [provider, pref] of changes) validate(provider, pref, true);
            }
            if (prepared.command.type === "request.respond") {
              const cmd = prepared.command;
              if (hasClientRedactedFlag(cmd.answer)) {
                throw new CommandRejected("answer_invalid", "redacted answers cannot be supplied by clients");
              }
              const req = orchestrator.readModel.request(cmd.requestId);
              if (
                req?.status === "pending" &&
                req.threadId === cmd.threadId &&
                req.request.kind !== "delegation_approval" &&
                !sessions.ownsRequest(cmd.threadId, cmd.requestId, cmd.runtimeInstanceId)
              ) {
                throw new CommandRejected("stale_runtime", "the original runtime is unavailable");
              }
              if (
                req &&
                req.threadId === cmd.threadId &&
                req.status === "pending" &&
                req.request.kind === "user_input"
              ) {
                const problem = validateUserInputAnswer(req.request, cmd.answer, { secretMode: "raw" });
                if (problem) throw new CommandRejected("answer_invalid", problem);
                if (cmd.answer.kind === "user_input" && cmd.answer.action === "submit") {
                  const { safe, hasRedacted } = redactUserInputAnswer(req.request, cmd.answer);
                  if (hasRedacted) {
                    sessions.secretVault.store(cmd.threadId, cmd.requestId, prepared.commandId, cmd.answer);
                    vaultStored = { requestId: cmd.requestId, commandId: prepared.commandId };
                  }
                  prepared = { ...prepared, command: { ...cmd, answer: safe } };
                }
              }
            }
            if (prepared.command.type !== "data.clear") {
              const ack = orchestrator.dispatch({ ...prepared, identity, admission }, ctx?.authorize);
              if (ack.duplicate && vaultStored) {
                sessions.secretVault.delete(vaultStored.requestId, vaultStored.commandId);
              }
              if (prepared.command.type === "request.respond" && !ack.duplicate) {
                await sessions.awaitRequestDelivery(prepared.command.requestId);
              }
              return ack;
            }
            const ack = await dispatchClear(orchestrator, { ...prepared, identity }, sessions, extras.auth, ctx);
            await finishClear(orchestrator, resources);
            return ack;
          } catch (error) {
            if (vaultStored) sessions.secretVault.delete(vaultStored.requestId, vaultStored.commandId);
            // A thread being deleted started a turn between its stop and the commit: stop it again. Anything else,
            // a clear refused for running turns included, goes back to the client.
            const again = deleting && error instanceof CommandRejected && error.code === "threads_running";
            if (!again || budget.stopRounds === 0) throw error;
          }
        }
      })().finally(() => inFlight.delete(envelope.commandId));
      inFlight.set(envelope.commandId, { identity, ack: work });
      return work;
    },
    "orchestration.snapshot": async (_, ctx) => {
      const snapshot = orchestrator.readModel.snapshot();
      if (ctx?.view) return ctx.view.snapshot(snapshot);
      const { sequence: _sequence, settings: _settings, ...lists } = snapshot;
      return lists;
    },
    "threads.deletionPreview": async (params) => {
      const read = orchestrator.readModel;
      let command: DeletionScope;
      if (params.kind === "thread") {
        command = { type: "thread.delete", threadId: requireThread(orchestrator, params.threadId) };
      } else {
        if (!read.project(params.projectId)) throw new InvalidRequest(`project ${params.projectId} not found`);
        command = { type: "project.delete", projectId: params.projectId };
      }
      const threads = deletionTargets(read, command);
      // Side chats go along unsaid: they are part of their conversation, not conversations of their own.
      const shown = threads.filter((t) => t.origin !== "side");
      return {
        threads: shown.length,
        running: shown.filter((t) => read.activeTurn(t.id)).length,
        digest: deletionDigest(threads),
        restart: sessions.restartNeeded(threads.map((t) => t.id)),
      };
    },
    "thread.history": async ({ threadId, beforeOrdinal, aroundOrdinal, afterOrdinal, toolOutput, limit }) => {
      const read = orchestrator.readModel;
      if (!read.thread(threadId)) throw new InvalidRequest(`thread ${threadId} not found`);
      const nativeIds = read.knownNativeThreadIds(threadId);
      const { sequence: _sequence, ...rawPage } = read.history(threadId, beforeOrdinal, limit, {
        aroundOrdinal,
        afterOrdinal,
        maxBytes: HISTORY_PAGE_BYTES,
        toolOutput,
      });
      rawPage.turns = rawPage.turns.map((turn) => viewTurn(turn, nativeIds));
      const fit = historyPosition(aroundOrdinal, afterOrdinal);
      const page = fitHistoryPageWithOpenUiSearch(rawPage, HISTORY_PAGE_BYTES, { fit });
      resources.validate(page.items);
      return page;
    },
    "thread.search": async ({ threadId, query, beforeOrdinal, limit }) =>
      orchestrator.readModel.searchThreadMessages(requireThread(orchestrator, threadId), query, {
        beforeOrdinal,
        limit,
      }),
    "turn.forceStop": write("turn.forceStop", async ({ threadId, turnId, restartInterrupting }, ctx) =>
      forceStop(requireThread(orchestrator, threadId), turnId, restartInterrupting, orchestrator, sessions, ctx),
    ),
    "localServices.list": async ({ threadId }, ctx) => {
      requireLocalDesktop(ctx);
      return (
        sessions.localServices(requireThread(orchestrator, threadId))?.services.list() ?? {
          supported: false,
          watch: false,
          services: [],
        }
      );
    },
    "localServices.stop": async ({ threadId, serviceId }, ctx) => {
      const local = requireLocalDesktop(ctx);
      const owner = sessions.localServices(requireThread(orchestrator, threadId));
      if (!owner) throw new InvalidRequest("Local services unavailable");
      const { services, provider } = owner;
      await services.stop(serviceId, () => {
        local.authorize?.(["read", "exec"]);
        if (sessions.localServices(requireThread(orchestrator, threadId))?.services !== services)
          throw new InvalidRequest("Session changed");
      });
      providers.notifyIdle(provider);
      return {};
    },
    "mcp.status": async ({ threadId }, ctx) =>
      sessions.mcpStatus(requireThread(orchestrator, threadId), ctx?.authorize),
    "thread.predictPrompt": async ({ threadId, turnId }, ctx) => {
      ctx?.authorize?.();
      sessions.predictPrompt(requireThread(orchestrator, threadId), turnId);
      return {};
    },
    "thread.goal.get": async ({ threadId }) => {
      const id = requireThread(orchestrator, threadId);
      assertProviderAvailable(providers, orchestrator.readModel.thread(id)!.model.provider);
      return { goal: await sessions.getGoal(id) };
    },
    "thread.goal.clear": async ({ threadId }, ctx) => {
      const id = requireThread(orchestrator, threadId);
      assertProviderAvailable(providers, orchestrator.readModel.thread(id)!.model.provider);
      await sessions.clearGoal(id, ctx?.authorize);
      return {};
    },
    "mcp.login": async ({ threadId, server }, ctx) =>
      sessions.mcpLogin(requireThread(orchestrator, threadId), server, ctx?.authorize),
    "mcp.submitCallback": async ({ threadId, server, callbackUrl }, ctx) => {
      await sessions.mcpSubmitCallback(requireThread(orchestrator, threadId), server, callbackUrl, ctx?.authorize);
      return {};
    },
    "request.pauseAutoResolve": async ({ threadId, requestId }, ctx) => ({
      paused: sessions.pauseAutoResolve(requireThread(orchestrator, threadId), requestId, ctx?.connectionId ?? "rpc"),
    }),
  };
}

/**
 * Where a side chat of `owner` branches off now: its last finished turn and the id that turn left in the
 * provider conversation (where "转为子会话" cuts its copy), its last position, and whether a turn runs and what it
 * was asked.
 */
function sideAnchorOf(read: ReadModel, sessions: SessionManager, owner: Thread): SideAnchor {
  const active = read.activeTurn(owner.id);
  const finished = read.turnsFrom(owner.id).findLast((t) => !ACTIVE_TURN_STATUSES.includes(t.status));
  const provider = owner.model.provider;
  const mainNativeId = read.nativeThreadId(owner.id, provider) ?? null;
  const kept = mainNativeId
    ? read
        .conversationTurns(owner.id, mainNativeId)
        .filter((k) => !ACTIVE_TURN_STATUSES.includes(k.turn.status))
        .at(-1)
    : undefined;
  const input = active ? read.turnInput(active.id) : undefined;
  const prompt = input?.kind === "user_message" ? input.text : null;
  const throughOrdinal = read.nextItemOrdinal(owner.id) - 1;
  return {
    mainProvider: provider,
    mainNativeId,
    throughTurnId: finished?.id ?? null,
    claudeMessageUuid: null,
    codexLastTurnId: provider === "codex" ? (kept?.anchor ?? kept?.turn.nativeTurnId ?? null) : null,
    nativeCut: kept ? { nativeTurnId: kept.turn.nativeTurnId, anchor: kept.anchor } : null,
    throughOrdinal,
    mainTurnRunning: active !== undefined,
    mainRunningPrompt: prompt === null ? null : cutText(prompt, SIDE_ANCHOR_TEXT_CHARS),
    runningTurnId: active?.id ?? null,
    mainRunningPartial: active ? clipSidePartial(sessions.runningReply(owner.id, active.id)) : null,
    contextAfter: owner.contextClearPending ? throughOrdinal : read.contextStart(owner.id) - 1,
  };
}

function requireThread(orchestrator: Orchestrator, threadId: string): string {
  if (!orchestrator.readModel.thread(threadId)) throw new InvalidRequest(`thread ${threadId} not found`);
  return threadId;
}

function assertProviderAvailable(
  providers: ProviderRegistry,
  provider: string,
  expectedIdentity?: number,
  scope: "work" | "identity" = "work",
): void {
  if (!providers.adapter(provider)) {
    if (scope === "work") assertMaintenanceAllowed(providers, provider);
    return;
  }
  try {
    if (scope === "identity") providers.assertIdentity(provider, expectedIdentity);
    else providers.assertAdmission(provider, expectedIdentity);
  } catch (error) {
    if (error instanceof StructuredHostError) throw new InvalidRequest(error.message, error.reason, error.reasonParams);
    throw new InvalidRequest(error instanceof Error ? error.message : String(error));
  }
}

function assertMaintenanceAllowed(providers: ProviderRegistry, provider: string): void {
  if (providers.isDisabled(provider)) {
    throw new InvalidRequest(providers.disabledError(provider), "provider_disabled", {
      name: providers.providerName(provider),
    });
  }
  if (providers.isUpdating(provider)) {
    throw new InvalidRequest(providers.updatingError(provider), "provider_updating", {
      name: providers.providerName(provider),
    });
  }
}

function assertRpcPermissionSupported(
  providers: ProviderRegistry,
  provider: ProviderId,
  requested: PermissionMode,
  options: { allowUnknown: boolean },
): void {
  const check = checkProviderPermission(providers, provider, requested);
  if (check.kind === "unknown_provider") {
    if (!options.allowUnknown) throw new InvalidRequest(`provider ${provider} is not configured on this Host`);
    return;
  }
  if (check.kind === "unsupported") {
    throw new CommandRejected("permission_mode_unsupported", describeUnsupportedPermission(provider, requested, check));
  }
}

function createCommandAdmission(
  providers: ProviderRegistry,
  sessions: SessionManager,
  identities: ReadonlyMap<string, number>,
): CommandAdmission {
  return {
    checkExecution(provider, permissionMode) {
      assertProviderAvailable(providers, provider, identities.get(provider));
      assertRpcPermissionSupported(providers, provider, permissionMode, { allowUnknown: false });
    },
    checkIdentity(provider) {
      assertProviderAvailable(providers, provider, identities.get(provider), "identity");
    },
    checkQuestionReply(provider, permissionMode, threadId, sourceItemId) {
      assertMaintenanceAllowed(providers, provider);
      assertRpcPermissionSupported(providers, provider, permissionMode, { allowUnknown: false });
      if (!sessions.hasDeliverableQuestion(threadId, sourceItemId)) {
        throw new CommandRejected(
          "question_expired",
          `question group ${sourceItemId} is no longer deliverable in the active session`,
        );
      }
    },
  };
}

/**
 * Simple declarative provider and permission checks right at the commit boundary for configuration/creation
 * commands without business-branch pre-simulation. Execution-path commands consult `CommandAdmission` from
 * their single real decision branch inside `decide`.
 */
function assertDeclaredCommandProviders(
  command: CommandEnvelope["command"],
  orchestrator: Orchestrator,
  providers: ProviderRegistry,
  identities: ReadonlyMap<string, number>,
): void {
  const check = (provider: string) => assertProviderAvailable(providers, provider, identities.get(provider));
  const read = orchestrator.readModel;
  if (command.type === "thread.create") {
    check(command.model.provider);
    assertRpcPermissionSupported(providers, command.model.provider, command.permissionMode, { allowUnknown: true });
    return;
  }
  if (command.type === "thread.setModel") {
    check(command.model.provider);
    const thread = read.thread(command.threadId);
    if (thread) {
      // Side sessions must support the same read-only baseline even after an explicit permission change.
      if (thread.origin === "side") {
        assertRpcPermissionSupported(providers, command.model.provider, "plan", { allowUnknown: false });
      }
      assertRpcPermissionSupported(providers, command.model.provider, thread.permissionMode, { allowUnknown: true });
    }
    return;
  }
  if (command.type === "thread.setPermissionMode") {
    const thread = read.thread(command.threadId);
    if (thread) {
      assertRpcPermissionSupported(providers, thread.model.provider, command.permissionMode, { allowUnknown: true });
    }
    return;
  }
  if (command.type === "settings.update" && command.patch.providerPermissionModes) {
    const inspected = read.inspectSettings();
    if (inspected.status === "corrupt" || inspected.status === "unsupported_version") return;
    for (const [provider, mode] of Object.entries(command.patch.providerPermissionModes)) {
      if (mode !== null) {
        assertRpcPermissionSupported(providers, provider, mode, { allowUnknown: true });
      }
    }
  }
}

/** How many times one delete stops the turns in its set before giving up. */
const MAX_STOP_ROUNDS = 3;
/**
 * How long one delete may spend stopping its threads, every attempt and restart included: inside the client's
 * 120 s request timeout, so the client never gives up on a delete the Host then commits.
 */
const DELETE_DEADLINE_MS = 100_000;

const tooLong = () =>
  new CommandRejected("threads_running", "stopping the threads to delete took too long; nothing was deleted");

/**
 * Starts `start`'s work unless the delete's deadline has passed, and gives up on it (the delete refused) once it
 * does; the work itself goes on. Started only after the check, so work never runs with nobody awaiting it.
 */
async function beforeDeadline<T>(start: () => Promise<T>, budget: DeleteBudget): Promise<T> {
  const left = budget.deadline - Date.now();
  if (left <= 0) throw tooLong();
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      start(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(tooLong()), left);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

interface DeleteBudget {
  stopRounds: number;
  /** Date.now() past which the delete gives up instead of waiting further. */
  deadline: number;
}

async function prepare(
  envelope: CommandEnvelope,
  orchestrator: Orchestrator,
  providers: ProviderRegistry,
  sessions: SessionManager,
  budget: DeleteBudget,
  resources: ResourceStore,
  actorId: string,
  ctx?: RpcCallContext,
): Promise<CommandEnvelope> {
  const { command } = envelope;
  if (command.type === "thread.delete" || command.type === "project.delete") {
    if (command.type === "thread.delete") requireThread(orchestrator, command.threadId);
    await stopBeforeDelete(command, orchestrator, sessions, budget, ctx);
  }
  if (command.type === "project.create") {
    return { ...envelope, command: { ...command, path: await resolveProjectDirectory(command.path) } };
  }
  // A message may only point at files the Host keeps, exactly as it keeps them: never at any other path.
  const pointedAt =
    command.type === "thread.sendMessage"
      ? (command.resources ?? [])
      : command.type === "queue.restore"
        ? command.entries.flatMap((e) => e.resources)
        : command.type === "stash.create"
          ? (command.resources ?? [])
          : command.type === "stash.restore"
            ? command.stash.resources
            : [];
  for (const attachment of pointedAt) {
    if (attachment.kind === "workspace_file" && !attachment.digest) ctx?.authorize?.(["read", "mount"]);
    else if (attachment.kind !== "user_input" || !resources.staged(attachment)) ctx?.authorize?.(["read"]);
    const sourceThreadId =
      "threadId" in command && command.threadId
        ? command.threadId
        : command.type === "stash.create"
          ? command.source.threadId
          : command.type === "stash.restore"
            ? command.stash.source.threadId
            : null;
    const workspaceId = sourceThreadId ? orchestrator.readModel.thread(sourceThreadId)?.workspaceId : undefined;
    if (!(await resources.verify(attachment, actorId, workspaceId))) {
      throw new CommandRejected("resource_invalid", "resource is unavailable or does not match its snapshot");
    }
  }
  return envelope;
}

/**
 * Running threads are stopped before they are deleted, by force when the provider does not confirm,
 * so a turn whose stop fails keeps its record and the delete is refused (`stop_failed`). The set is checked against the confirmation before
 * each round, so a set that grew stops nothing outside what the user confirmed; a thread in it may start a new
 * turn while others stop, hence the rounds, which every attempt of one delete shares (`budget`). A stop that
 * only restarting the provider can make sure of restarts it, once the user confirmed whom that interrupts. The
 * decider checks the set again and refuses a running thread inside the delete's transaction.
 */
async function stopBeforeDelete(
  command: DeleteCommand,
  orchestrator: Orchestrator,
  sessions: SessionManager,
  budget: DeleteBudget,
  ctx?: RpcCallContext,
): Promise<void> {
  const read = orchestrator.readModel;
  for (;;) {
    const threads = deletionTargets(read, command);
    checkConfirmed(command, threads);
    const ids = threads.map((t) => t.id);
    if (!ids.some((id) => read.activeTurn(id))) return;
    ctx?.authorize?.(["exec"]);
    if (Date.now() >= budget.deadline) throw tooLong();
    if (sessions.stopFailed(ids)) {
      if (!(await beforeDeadline(() => sessions.retryFailedStops(ids), budget))) {
        throw new CommandRejected(
          "stop_failed",
          "a thread to delete could not be stopped, not even by force; nothing was deleted",
        );
      }
      continue;
    }
    const restart = sessions.restartNeeded(ids);
    if (restart) {
      if (restart.othersRunning > (command.confirmed.restartInterrupting ?? 0)) {
        throw new CommandRejected(
          "restart_required",
          `stopping a thread to delete needs ${restart.provider} restarted, which would interrupt ${restart.othersRunning} other running session(s); nothing was deleted`,
        );
      }
      await beforeDeadline(() => sessions.restartProvider(restart.provider), budget);
      continue;
    }
    if (budget.stopRounds === 0) {
      throw new CommandRejected("threads_running", "threads to delete keep starting new turns; nothing was deleted");
    }
    budget.stopRounds--;
    await sessions.stopTurns(ids, budget.deadline - Date.now());
  }
}

/** How long one "force stop" may take, restarts included. */
const FORCE_STOP_DEADLINE_MS = 60_000;

/**
 * "Force stop": the turn is stopped by force at once; when only a restart makes sure, it restarts once
 * the user confirmed whom that interrupts (as a delete does, `stopBeforeDelete`).
 */
async function forceStop(
  threadId: string,
  turnId: string,
  restartInterrupting: number | null,
  orchestrator: Orchestrator,
  sessions: SessionManager,
  ctx?: RpcCallContext,
): Promise<RpcResult<"turn.forceStop">> {
  const read = orchestrator.readModel;
  const budget: DeleteBudget = { stopRounds: MAX_STOP_ROUNDS, deadline: Date.now() + FORCE_STOP_DEADLINE_MS };
  sessions.forceStopNow(threadId, turnId);
  for (;;) {
    ctx?.authorize?.();
    // Only the turn the user chose: once it ended, a turn started after it is not this call's to stop.
    if (read.activeTurn(threadId)?.id !== turnId) return { outcome: "stopped" };
    if (Date.now() >= budget.deadline) return { outcome: "failed" };
    if (sessions.stopFailed([threadId])) {
      const retried = await beforeDeadline(() => sessions.retryFailedStops([threadId]), budget).catch(() => false);
      if (!retried) return { outcome: "failed" };
      continue;
    }
    const restart = sessions.restartNeeded([threadId]);
    if (restart) {
      if (restart.othersRunning > (restartInterrupting ?? 0)) return { outcome: "restart_required", ...restart };
      // A restart that fails or runs out of time leaves the turn as it is: a later call tries again.
      const restarted = await beforeDeadline(() => sessions.restartProvider(restart.provider), budget).then(
        () => true,
        () => false,
      );
      if (!restarted) return { outcome: "failed" };
      continue;
    }
    if (budget.stopRounds === 0) return { outcome: "failed" };
    budget.stopRounds--;
    await sessions.stopTurns([threadId], budget.deadline - Date.now());
  }
}

function workspaceTrustConfirmationToken(input: {
  provider: ProviderId;
  workspaceId: string;
  workspaceVersion: number;
  checkoutId: string;
  targetPath: string;
}): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        "workspace-trust-v1",
        input.provider,
        input.workspaceId,
        input.workspaceVersion,
        input.checkoutId,
        input.targetPath,
      ]),
    )
    .digest("hex");
}

/** The real path of an existing directory; symlinks resolve so one directory cannot become two projects. */
export async function resolveProjectDirectory(given: string): Promise<string> {
  // A pasted path may start at the home folder (`~/code/app`).
  const path = given === "~" || given.startsWith("~/") ? join(homedir(), given.slice(1)) : given;
  if (!isAbsolute(path)) throw new CommandRejected("project_path_invalid", `${given} is not an absolute path`);
  let resolved: string;
  try {
    resolved = await realpath(path);
  } catch (error) {
    throw new CommandRejected("project_path_invalid", `${path}: ${(error as NodeJS.ErrnoException).code ?? error}`);
  }
  if (!(await stat(resolved)).isDirectory()) {
    throw new CommandRejected("project_path_invalid", `${path} is not a directory`);
  }
  return resolved;
}
