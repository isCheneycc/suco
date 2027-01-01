import { Worktrees } from "./workspaces/worktree.ts";
import { reconcileRestorePlans } from "./checkpoints/restoreFiles.ts";
import type { RestoreHook } from "./checkpoints/restorePlans.ts";
import { maintainCheckpoints } from "./checkpoints/gc.ts";
import { repoPaths } from "./checkpoints/delta.ts";
import { startFileEvidenceBackfill } from "./checkpoints/fileEvidence.ts";
import { captureHandler } from "./checkpoints/capture.ts";
import { randomUUID } from "node:crypto";
import { lstatSync, readdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  ATTACHMENT_MAX_BYTES,
  DEFAULT_KNOWN_PROVIDERS,
  FRESH_ENVIRONMENT_SETTINGS,
  type HostIdentity,
  type HostMode,
  INTERNAL_COMMAND_ID_PREFIX,
} from "@suco/protocol";
import type { FastifyInstance } from "fastify";
import { pickPreviewFile } from "./resources/previewFile.ts";
import { assertDisjointManagedRoots } from "./resources/sessionDrafts.ts";
import { PreviewServer } from "./api/previewServer.ts";
import { LocalAuth } from "./api/auth.ts";
import { createHostServer, listenOnFreePort } from "./api/http.ts";
import { createRpcHandlers } from "./api/rpc.ts";
import { registerSucoMcp, SUCO_MCP_PATH } from "./api/sucoMcp.ts";
import { SucoTools } from "./delegation/tools.ts";
import { WsGateway } from "./api/ws.ts";
import { MermaidRenderer } from "./mermaid/renderer.ts";
import { ProviderRuntimeManager } from "./runtimes/manager.ts";
import type { RuntimeUpdater } from "./runtimes/contract.ts";
import type { HarnessAdapter } from "./harnesses/contract.ts";
import { createShellPath, loginShellPath } from "./harnesses/environment.ts";
import { KNOWN_MODEL_DEFAULT_EFFORTS } from "./harnesses/knownModelDefaults.ts";
import { ProviderRegistry } from "./harnesses/registry.ts";
import type { Log } from "./log.ts";
import { type EffectHandler, EffectWorker } from "./orchestration/effects.ts";
import { CODEX_ARCHIVE } from "./orchestration/codexArchives.ts";
import { codexArchiveHandler } from "./sessions/codexArchives.ts";
import { Orchestrator } from "./orchestration/orchestrator.ts";
import type { Reactor } from "./orchestration/types.ts";
import type { ResourceStore } from "./resources/store.ts";
import { CheckpointUnavailable, Checkpoints } from "./checkpoints/checkpoints.ts";
import { GitStatusReader } from "./git/status.ts";
import { GitChangesReader } from "./git/changes.ts";
import { TOOL_TOUCHES_EFFECT, TURN_TOUCHES_EFFECT, toolTouchesHandler, touchesReactor } from "./git/touches.ts";
import { finishClear } from "./api/rpc.ts";
import { TITLE_EFFECT, titleHandler, titleReactor } from "./sessions/titles.ts";
import { QUEUE_PREPARE_EFFECT, queuePrepareHandler } from "./sessions/queuePrepare.ts";
import { SCOPE_CHECK_EFFECT, scopeCheckHandler, scopeCheckReactor, type TurnChanges } from "./delegation/writeScope.ts";
import { FileIndex } from "./files/fileIndex.ts";
import { ProcessSupervisor } from "./processes/supervisor.ts";
import { threadCwd } from "./sessions/cwd.ts";
import { SessionManager } from "./sessions/manager.ts";
import { startItemsFtsBackfill } from "./search/ftsBackfill.ts";
import { type Database, environmentId, openDatabaseWithInfo } from "./storage/db.ts";
import { acquireDataDirLock, canonicalFilePath } from "./storage/lock.ts";
import { readStorageInfo } from "./storage/compact.ts";
import { startStorageMaintenance } from "./storage/maintenance.ts";
import { makeTempDir } from "./temp.ts";

const RETENTION_INTERVAL_MS = 60 * 60 * 1000;
const CODEX_ARCHIVE_WAKE_EVENTS = new Set([
  "turn.completed",
  "queue.paused",
  "request.closed",
  "request.deliveryUpdated",
  "task.changed",
]);

export interface HostOptions {
  mode?: HostMode;
  secret: string;
  /**
   * SQLite file, or `:memory:` in tests. A file database is always locked first (`<file>.lock`), so no two
   * Hosts can ever write it at once.
   */
  databasePath: string;
  portBase?: number;
  log: Log;
  replayLimit?: number;
  reactor?: Reactor;
  effectHandlers?: Record<string, EffectHandler>;
  /** Clock for sessions and tickets (tests). */
  now?: () => number;
  /** Harness adapters (real ones from main.ts, fakes in tests); none by default. */
  adapters?: (processes: ProcessSupervisor, shellPath: () => Promise<string>) => HarnessAdapter[];
  /** Shared login shell PATH resolver (optional; lazily resolved when needed). */
  shellPath?: () => Promise<string>;
  /** Custom CLI updater (tests). */
  updater?: RuntimeUpdater;
  quotaIntervalMs?: number;
  /** Automatically check upstream provider CLI versions in the background; off in tests. */
  autoCheckProviderUpdates?: boolean;
  /** How often upstream provider CLI versions are re-checked quietly in the background; 0 disables. */
  updateCheckIntervalMs?: number;
  /** Where threads without a project run; defaults to `scratch/` beside the database. */
  scratchRoot?: string;
  /** Where resources are kept; defaults to `resources/` beside the database. */
  resourcesRoot?: string;
  /** Where ephemeral per-session artifact drafts are staged; defaults to `drafts/` beside the database. */
  draftsRoot?: string;
  /** Name conversations with a small model after their first turn; off in tests. */
  titles?: boolean;
  /** In-process fault injection for restore integration tests. */
  restoreHook?: RestoreHook;
  /** Session tuning (tests). */
  idleCloseMs?: number;
  interruptTimeoutMs?: number;
}

export interface RunningHost extends HostIdentity {
  port: number;
  db: Database;
  orchestrator: Orchestrator;
  effects: EffectWorker;
  processes: ProcessSupervisor;
  providers: ProviderRegistry;
  sessions: SessionManager;
  resources: ResourceStore;
  gateway: WsGateway;
  http: FastifyInstance;
  /** Closes connections, stops effects and child processes, then the database. Safe to call twice. */
  close(): Promise<void>;
}

function hasNonIgnoredEntries(dir: string): boolean {
  const info = lstatSync(dir, { throwIfNoEntry: false });
  if (!info) return false;
  if (!info.isDirectory()) return true;
  return readdirSync(dir).some((name) => name !== ".DS_Store");
}

function assertNoOrphanedDataOnMissingDb(
  dataDir: string,
  resourcesRoot: string,
  defaultScratchRoot: string | null,
  defaultDraftsRoot: string | null,
) {
  for (const sub of ["staging", "inputs", "snapshots", "artifacts", "blobs"]) {
    const dir = join(resourcesRoot, sub);
    if (hasNonIgnoredEntries(dir)) {
      throw new Error(
        `database file is missing while existing resource data remains in ${dir}; refusing to initialize a new database`,
      );
    }
  }
  const worktreesDir = join(dataDir, "worktrees");
  if (hasNonIgnoredEntries(worktreesDir)) {
    throw new Error(
      `database file is missing while existing worktrees remain in ${worktreesDir}; refusing to initialize a new database`,
    );
  }
  if (defaultScratchRoot !== null && hasNonIgnoredEntries(defaultScratchRoot)) {
    throw new Error(
      `database file is missing while existing scratch data remains in ${defaultScratchRoot}; refusing to initialize a new database`,
    );
  }
  if (defaultDraftsRoot !== null && hasNonIgnoredEntries(defaultDraftsRoot)) {
    throw new Error(
      `database file is missing while existing draft data remains in ${defaultDraftsRoot}; refusing to initialize a new database`,
    );
  }
}

function assertDirectoryEnvironment(dir: string, expectedEnvironmentId: string, label: string): void {
  const info = lstatSync(dir, { throwIfNoEntry: false });
  if (!info) return;
  if (!info.isDirectory()) {
    throw new Error(`${label} path ${dir} is not a directory; refusing to start`);
  }
  for (const name of readdirSync(dir)) {
    if (name === ".DS_Store") continue;
    if (name !== expectedEnvironmentId) {
      throw new Error(
        `environment conflict in ${label}: found ${name}, expected ${expectedEnvironmentId}; refusing to start`,
      );
    }
  }
}

/** Shared execution core. The entry point owns process lifetime, never the WebSocket. */
export async function startHost(options: HostOptions): Promise<RunningHost> {
  // One canonical path for both the lock and the database: a symlinked path must not derive a second lock.
  const databasePath = options.databasePath === ":memory:" ? null : canonicalFilePath(options.databasePath);
  const lock = databasePath === null ? null : acquireDataDirLock(`${databasePath}.lock`);
  let db: Database | undefined;
  let temporary: string | undefined;
  const release = () => {
    lock?.release();
    if (temporary) rmSync(temporary, { recursive: true, force: true });
  };
  try {
    // Only defaults for an in-memory Host belong to us. Never delete supplied roots or on-disk conversations.
    const beside = (name: string) =>
      join(databasePath === null ? (temporary ??= makeTempDir("suco-memory-")) : dirname(databasePath), name);
    const scratchRoot = options.scratchRoot ?? beside("scratch");
    const resourcesRoot = options.resourcesRoot ?? beside("resources");
    const draftsRoot = options.draftsRoot ?? beside("drafts");
    assertDisjointManagedRoots(resourcesRoot, draftsRoot);
    const dataDir = dirname(beside("worktrees"));
    if (databasePath !== null && lstatSync(databasePath, { throwIfNoEntry: false }) === undefined) {
      assertNoOrphanedDataOnMissingDb(
        dataDir,
        resourcesRoot,
        options.scratchRoot === undefined ? scratchRoot : null,
        draftsRoot,
      );
    }
    const opened = openDatabaseWithInfo(databasePath ?? ":memory:", scratchRoot);
    db = opened.db;
    return await wire(
      options,
      db,
      { scratchRoot, resourcesRoot, draftsRoot, dataDir, databasePath, created: opened.created },
      release,
    );
  } catch (error) {
    try {
      db?.close();
    } finally {
      release();
    }
    throw error;
  }
}

async function wire(
  options: HostOptions,
  db: Database,
  {
    scratchRoot,
    resourcesRoot,
    draftsRoot,
    dataDir,
    databasePath,
    created,
  }: {
    created: boolean;
    scratchRoot: string;
    resourcesRoot: string;
    draftsRoot: string;
    dataDir: string;
    databasePath: string | null;
  },
  release: () => void,
): Promise<RunningHost> {
  const { log } = options;
  const identity: HostIdentity = {
    environmentId: environmentId(db),
    hostInstanceId: randomUUID(),
    mode: options.mode ?? "hosted",
  };
  assertDirectoryEnvironment(join(resourcesRoot, "blobs"), identity.environmentId, "resources/blobs");
  assertDirectoryEnvironment(draftsRoot, identity.environmentId, "drafts");
  if (databasePath !== null) {
    assertDirectoryEnvironment(join(dataDir, "worktrees"), identity.environmentId, "worktrees");
  }
  const processes = new ProcessSupervisor(db, log);
  const reaped = processes.reapOrphans();
  if (reaped > 0) log(`reaped ${reaped} orphaned process group(s)`);

  const shellPath = createShellPath(options.shellPath ?? (() => loginShellPath(processes, log)));
  const adapters = options.adapters?.(processes, shellPath.get) ?? [];
  const knownProviders = [...new Set([...DEFAULT_KNOWN_PROVIDERS, ...adapters.map((a) => a.provider)])];
  const reactor = options.reactor;
  const orchestrator: Orchestrator = new Orchestrator(db, {
    scratchRoot,
    resourcesRoot,
    draftsRoot,
    knownProviders,
    // Only automatic deliveries consult this in-memory guard, after providers have been assembled.
    providerIdentityChangedSince: (provider, since) => providers.identityChangedSince(provider, since),
    reactor: (event) => [
      ...(reactor?.(event) ?? []),
      ...(options.titles ? titleReactor(event) : []),
      ...scopeCheckReactor(event),
      ...touchesReactor(event),
    ],
    onListenerError: (error) => log("commit listener failed", error),
  });
  // A missing settings row in an existing environment is a legacy default, never a new grant.
  if (created) {
    orchestrator.dispatch({
      commandId: INTERNAL_COMMAND_ID_PREFIX + "fresh:" + identity.environmentId,
      command: {
        type: "settings.update",
        patch: { defaultPermissionMode: FRESH_ENVIRONMENT_SETTINGS.defaultPermissionMode },
      },
    });
  }
  // Turns a dead Host left running cannot be resumed safely (the provider may have acted already): they end as
  // interrupted and the queues pause until the user continues.
  orchestrator.dispatch({
    commandId: `${INTERNAL_COMMAND_ID_PREFIX}recover:${randomUUID()}`,
    command: { type: "host.recover" },
  });
  const manager = new ProviderRuntimeManager(
    adapters.flatMap((adapter) => (adapter.runtime ? [adapter.runtime] : [])),
    dataDir,
    shellPath.get,
    log,
  );
  const updater = options.updater ?? manager;
  const inspectedSettings = orchestrator.readModel.inspectSettings();
  if (inspectedSettings.status === "corrupt" || inspectedSettings.status === "unsupported_version") {
    log(
      `stored settings unreadable (${inspectedSettings.status}): ${inspectedSettings.error}; starting with fail-safe defaults`,
    );
  }
  const providers = new ProviderRegistry(adapters, {
    log,
    now: options.now,
    quotaIntervalMs: options.quotaIntervalMs,
    autoCheckUpdates: options.autoCheckProviderUpdates,
    updateCheckIntervalMs: options.updateCheckIntervalMs,
    disabledProviders: inspectedSettings.settings.disabledProviders,
    providerRuntimes: inspectedSettings.settings.providerRuntimes,
    resolver: manager,
    activate: (provider) => {
      orchestrator.dispatch({
        commandId: INTERNAL_COMMAND_ID_PREFIX + "runtime:" + randomUUID(),
        command: { type: "settings.update", patch: { providerRuntimes: { [provider]: { mode: "managed" } } } },
      });
    },
    invalidateShellPath: shellPath.invalidate,
    activeTurns: (provider) => sessions.activeTurnsForProvider(provider),
    hasBindings: (provider) => sessions.hasProviderBindings(provider),
    beforeCliSwitch: (provider) => sessions.closeIdleProviderSessions(provider),
    onIdentityChange: (provider) => {
      orchestrator.dispatch({
        commandId: INTERNAL_COMMAND_ID_PREFIX + "provider-change:" + randomUUID(),
        command: { type: "queue.pauseForProviderChange", provider },
      });
    },
    updater,
    knownModelDefaults: KNOWN_MODEL_DEFAULT_EFFORTS,
  });
  const checkpoints = new Checkpoints({ supervisor: processes, log, environmentId: identity.environmentId });
  await reconcileRestorePlans(orchestrator, checkpoints);
  // Scope auditing includes unknown paths as possible violations. Do not compare against the live worktree.
  const turnChanges: TurnChanges = async (task, turn) => {
    const capture = orchestrator.readModel.turnCapture(turn.id);
    if (
      !capture ||
      turn.taskId !== task.id ||
      turn.threadId !== task.childThreadId ||
      !capture.set.beforeTree ||
      !capture.set.afterTree ||
      capture.set.status === "failed"
    )
      throw new CheckpointUnavailable(capture?.set.failureReason ?? "turn capture unavailable");
    return capture.files.flatMap(repoPaths).map((path) => path.slice(capture.set.scopePrefix.length));
  };
  const handlers = { ...options.effectHandlers };
  if (options.titles) handlers[TITLE_EFFECT] = titleHandler(orchestrator, providers);
  handlers[SCOPE_CHECK_EFFECT] = scopeCheckHandler(orchestrator, turnChanges);
  handlers[TOOL_TOUCHES_EFFECT] ??= toolTouchesHandler(orchestrator);
  handlers[TURN_TOUCHES_EFFECT] ??= captureHandler(orchestrator, checkpoints, (id) => sessions.endSaved(id));
  handlers[CODEX_ARCHIVE] ??= codexArchiveHandler(orchestrator.codexArchives, providers, (threadId, id) =>
    sessions.releaseIdleCodex(threadId, id),
  );
  handlers[QUEUE_PREPARE_EFFECT] ??= (payload, context) =>
    queuePrepareHandler(orchestrator, providers, sessions)(payload, context);
  const effects = new EffectWorker(db, orchestrator, {
    handlers,
    log,
    localKinds: [TOOL_TOUCHES_EFFECT, TURN_TOUCHES_EFFECT, SCOPE_CHECK_EFFECT, QUEUE_PREPARE_EFFECT],
  });
  orchestrator.codexArchives.setOnWake(() => effects.wake());
  const { resources } = orchestrator;
  const runSweep = () => {
    const result = resources.sweep();
    if (result.preservedUnknown.length > 0) {
      const sample = result.preservedUnknown.slice(0, 5).join(", ");
      const more = result.preservedUnknown.length > 5 ? ` (+${result.preservedUnknown.length - 5} more)` : "";
      log(
        `resource sweep preserved ${result.preservedUnknown.length} unverified disk entry(ies) without deleting: ${sample}${more}`,
      );
    }
    const draftSweep = orchestrator.drafts.sweepOrphans(orchestrator.readModel.threads().map((t) => t.id));
    if (draftSweep.preservedUnknown.length > 0) {
      const sample = draftSweep.preservedUnknown.slice(0, 5).join(", ");
      const more = draftSweep.preservedUnknown.length > 5 ? ` (+${draftSweep.preservedUnknown.length - 5} more)` : "";
      log(
        `draft sweep preserved ${draftSweep.preservedUnknown.length} unverified disk entry(ies) without deleting: ${sample}${more}`,
      );
    }
    return result;
  };
  // A "clear local data" cut short before its resources went: complete synchronously before listening or sweeping.
  await finishClear(orchestrator, resources);
  // Startup sweep enforces identity and active-reference integrity guards; integrity failures abort startup.
  runSweep();

  const git = new GitStatusReader({ supervisor: processes, log });
  const files = new FileIndex({ supervisor: processes });
  let port = 0;
  const sessions = new SessionManager({
    orchestrator,
    providers,
    log,
    keepToolImage: (image, index, owner) => {
      try {
        const role = image.role ?? "capture";
        const kept = image.kind === "file" ? resources.importImageSync(owner, image.path, role) : null;
        if (kept || image.base64 === undefined) return kept;
        // Larger than an attachment may be, as base64: not decoded at all.
        if (image.base64.length > Math.ceil(ATTACHMENT_MAX_BYTES / 3) * 4 + 4) return null;
        return resources.saveImageSync(owner, `image-${index + 1}`, Buffer.from(image.base64, "base64"), role);
      } catch (error) {
        log("keeping a tool's image failed", error);
        return null;
      }
    },
    checkpoints,
    sucoServer: (thread, guest) => ({
      url: `http://127.0.0.1:${port}${SUCO_MCP_PATH}`,
      token: sucoTools.tokenFor(thread.id),
      instructions: sucoTools.instructions(thread, guest),
    }),
    idleCloseMs: options.idleCloseMs,
    interruptTimeoutMs: options.interruptTimeoutMs,
  });

  const worktrees = new Worktrees({
    orchestrator,
    db,
    processes,
    dataDir,
    restoreGate: sessions.restoreGate,
    checkpoints,
  });
  await worktrees.reconcileWorktreeOperations();
  const sucoTools = new SucoTools({
    orchestrator,
    worktrees,
    providers,
    log,
    turnChanges,
    cwdOf: (thread) => threadCwd(orchestrator.readModel, thread),
  });
  const auth = new LocalAuth(options.secret, options.now, db);
  const previews = new PreviewServer(db, auth, identity, resources, {
    isConnectionOpen: (connectionId) => gateway.isConnectionOpen(connectionId),
  });
  const http = createHostServer(auth, () => port, resources, identity);
  registerSucoMcp(http, sucoTools);
  const mermaid = new MermaidRenderer();
  const gateway = new WsGateway({
    server: http.server,
    identity,
    port: () => port,
    auth,
    orchestrator,
    providers,
    sessions,
    previews,
    handlers: createRpcHandlers(orchestrator, providers, sessions, {
      mermaid,
      auth,
      previews,
      ...(identity.mode === "hosted"
        ? {
            pickPreviewFile: (title?: string) =>
              pickPreviewFile(processes, [dataDir, resourcesRoot, draftsRoot], title),
          }
        : {}),
      worktrees,
      restoreHook: options.restoreHook,
      files,
      storageInfo: () =>
        readStorageInfo(db, databasePath, {
          environmentId: identity.environmentId,
          activeTurns: orchestrator.readModel.activeTurns().length,
          restoring: sessions.restoreGate.restoring,
        }),
      checkpoints,
      git,
      changes: new GitChangesReader({ supervisor: processes }),
      log,
    }),
    log,
    replayLimit: options.replayLimit,
  });
  if (identity.mode === "daemon" && options.portBase !== undefined) {
    await http.listen({ host: "127.0.0.1", port: options.portBase });
    // Port zero lets an isolated daemon use an OS-assigned port (including the HTTP Host check).
    const address = http.server.address();
    if (!address || typeof address === "string") throw new Error("daemon did not bind a TCP port");
    port = address.port;
  } else {
    port = await listenOnFreePort(http, options.portBase);
  }
  const sweep = () => {
    try {
      runSweep();
    } catch (error) {
      log("resource sweep failed", error);
    }
  };
  let pendingSweep: NodeJS.Timeout | null = null;
  const scheduleSweep = () => {
    if (pendingSweep !== null) return;
    pendingSweep = setTimeout(() => {
      pendingSweep = null;
      sweep();
    }, 50);
    pendingSweep.unref();
  };

  const unsubscribeCommitted = orchestrator.onCommitted((events) => {
    let wakeCodexArchive = false;
    let sweepResources = false;
    const invalidatedWorkspaces = new Set<string>();
    const invalidateThreadWorkspace = (threadId: string) => {
      const workspaceId = orchestrator.readModel.thread(threadId)?.workspaceId;
      if (workspaceId) invalidatedWorkspaces.add(workspaceId);
    };
    for (const event of events) {
      if (CODEX_ARCHIVE_WAKE_EVENTS.has(event.type)) wakeCodexArchive = true;
      if (event.type === "thread.deleted") {
        sweepResources = true;
        try {
          orchestrator.drafts.removeThread(event.payload.threadId);
        } catch (error) {
          log("removing session draft directory failed", error);
        }
      } else if (event.type === "thread.sidePromoted") {
        try {
          orchestrator.drafts.removeThread(event.payload.sideThreadId);
        } catch (error) {
          log("removing side session draft directory failed", error);
        }
      }
      if (event.type === "files.turnCaptured") {
        invalidatedWorkspaces.add(event.payload.set.workspaceId);
      } else if (
        event.type === "files.touched" ||
        event.type === "turn.completed" ||
        event.type === "thread.rolledBack" ||
        event.type === "turn.undone"
      ) {
        invalidateThreadWorkspace(event.payload.threadId);
      }
      if (event.type !== "settings.changed") continue;
      const nextDisabled = event.payload.settings.disabledProviders;
      void providers
        .setDisabledProviders(nextDisabled, {
          providerRuntimes: event.payload.settings.providerRuntimes,
          beforeCloseAdapter: (p) => sessions.closeIdleProviderSessions(p),
          canCloseAdapter: (p) => sessions.activeTurnsForProvider(p) === 0,
        })
        .catch((error: unknown) => log("syncing disabled providers failed", error));
    }
    for (const workspaceId of invalidatedWorkspaces) {
      const workspace = orchestrator.readModel.workspace(workspaceId);
      if (workspace) files.invalidate(workspace.path);
    }
    if (wakeCodexArchive) effects.wakeDeferred(CODEX_ARCHIVE);
    if (sweepResources) scheduleSweep();
  });
  const unsubscribeProviders = providers.onChange((snapshot) => {
    effects.wakeDeferred(TITLE_EFFECT);
    effects.wakeDeferred(QUEUE_PREPARE_EFFECT);
    if (snapshot.provider === "codex" && snapshot.status.state === "ready") effects.wakeDeferred(CODEX_ARCHIVE);
  });
  effects.start();
  providers.start();
  sessions.start();
  const stopFtsBackfill = startItemsFtsBackfill(db, log);
  const storageMaintenance = startStorageMaintenance(db, {
    isBusy: () => orchestrator.readModel.activeTurns().length > 0 || sessions.restoreGate.restoring,
    log,
    now: options.now,
  });
  const stopFileEvidenceBackfill = startFileEvidenceBackfill(db, log, {
    onComplete: () => {
      storageMaintenance.schedule(1_000);
    },
    isRestoring: () => sessions.restoreGate.restoring,
    isBusy: () => orchestrator.readModel.activeTurns().length > 0,
  });
  // Retention: conversations idle past the setting are archived, at start and then hourly.
  const archiveIdle = () => {
    try {
      orchestrator.dispatch({
        commandId: `${INTERNAL_COMMAND_ID_PREFIX}archive-idle:${randomUUID()}`,
        command: { type: "threads.archiveIdle" },
      });
    } catch (error) {
      log("archiving idle conversations failed", error);
    }
  };
  archiveIdle();
  const gc = maintainCheckpoints(orchestrator, checkpoints, log);
  const retention = setInterval(() => {
    archiveIdle();
    gc.schedule();
    sweep();
  }, RETENTION_INTERVAL_MS);
  retention.unref();

  let closing: Promise<void> | null = null;
  const close = () =>
    (closing ??= (async () => {
      clearInterval(retention);
      if (pendingSweep !== null) {
        clearTimeout(pendingSweep);
        pendingSweep = null;
      }
      storageMaintenance.stop();
      stopFileEvidenceBackfill();
      stopFtsBackfill();
      unsubscribeCommitted();
      unsubscribeProviders();
      previews.close();
      gateway.close();
      git.close();
      await mermaid.close();
      await sessions.stop();
      await providers.stop();
      await effects.stop();
      await gc.stop();
      await processes.stopAll();
      await http.close();

      resources.close();
      try {
        db.close();
      } finally {
        release();
      }
    })());

  return {
    ...identity,
    port,
    db,
    orchestrator,
    effects,
    processes,
    providers,
    sessions,
    resources,
    gateway,
    http,
    close,
  };
}
