import { Worktrees } from "./workspaces/worktree.ts";
import { reconcileRestorePlans } from "./checkpoints/restoreFiles.ts";
import type { RestoreHook } from "./checkpoints/restorePlans.ts";
import { maintainCheckpoints } from "./checkpoints/gc.ts";
import { repoPaths } from "./checkpoints/delta.ts";
import { captureHandler } from "./checkpoints/capture.ts";
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { ATTACHMENT_MAX_BYTES, type HostIdentity, type HostMode, INTERNAL_COMMAND_ID_PREFIX } from "@suco/protocol";
import type { FastifyInstance } from "fastify";
import { PreviewServer } from "./api/previewServer.ts";
import { LocalAuth } from "./api/auth.ts";
import { createHostServer, listenOnFreePort } from "./api/http.ts";
import { createRpcHandlers } from "./api/rpc.ts";
import { registerSucoMcp, SUCO_MCP_PATH } from "./api/sucoMcp.ts";
import { SucoTools } from "./delegation/tools.ts";
import { WsGateway } from "./api/ws.ts";
import { createProviderCliUpdater, type ProviderCliUpdater } from "./harnesses/cliUpdates.ts";
import type { HarnessAdapter } from "./harnesses/contract.ts";
import { loginShellPath } from "./harnesses/environment.ts";
import { ProviderRegistry } from "./harnesses/registry.ts";
import type { Log } from "./log.ts";
import { type EffectHandler, EffectWorker } from "./orchestration/effects.ts";
import { Orchestrator } from "./orchestration/orchestrator.ts";
import type { Reactor } from "./orchestration/types.ts";
import type { ResourceStore } from "./resources/store.ts";
import { CheckpointUnavailable, Checkpoints } from "./checkpoints/checkpoints.ts";
import { GitStatusReader } from "./git/status.ts";
import { GitChangesReader } from "./git/changes.ts";
import { TOOL_TOUCHES_EFFECT, TURN_TOUCHES_EFFECT, toolTouchesHandler, touchesReactor } from "./git/touches.ts";
import { finishClear } from "./api/rpc.ts";
import { TITLE_EFFECT, titleHandler, titleReactor } from "./sessions/titles.ts";
import { SCOPE_CHECK_EFFECT, scopeCheckHandler, scopeCheckReactor, type TurnChanges } from "./delegation/writeScope.ts";
import { FileIndex } from "./files/fileIndex.ts";
import { ProcessSupervisor } from "./processes/supervisor.ts";
import { threadCwd } from "./sessions/cwd.ts";
import { SessionManager } from "./sessions/manager.ts";
import { type Database, environmentId, openDatabase } from "./storage/db.ts";
import { acquireDataDirLock, canonicalFilePath } from "./storage/lock.ts";
import { makeTempDir } from "./temp.ts";

const RETENTION_INTERVAL_MS = 60 * 60 * 1000;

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
  adapters?: (processes: ProcessSupervisor) => HarnessAdapter[];
  /** Shared login shell PATH resolver (optional; lazily resolved when needed). */
  shellPath?: () => Promise<string>;
  /** Custom CLI updater (tests). */
  updater?: ProviderCliUpdater;
  quotaIntervalMs?: number;
  /** Automatically check upstream provider CLI versions in the background; off in tests. */
  autoCheckProviderUpdates?: boolean;
  /** How often upstream provider CLI versions are re-checked quietly in the background; 0 disables. */
  updateCheckIntervalMs?: number;
  /** Where threads without a project run; defaults to `scratch/` beside the database. */
  scratchRoot?: string;
  /** Where resources are kept; defaults to `resources/` beside the database. */
  resourcesRoot?: string;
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
    db = openDatabase(databasePath ?? ":memory:", scratchRoot);
    const resourcesRoot = options.resourcesRoot ?? beside("resources");
    return await wire(options, db, { scratchRoot, resourcesRoot, dataDir: dirname(beside("worktrees")) }, release);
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
  { scratchRoot, resourcesRoot, dataDir }: { scratchRoot: string; resourcesRoot: string; dataDir: string },
  release: () => void,
): Promise<RunningHost> {
  const { log } = options;
  const identity: HostIdentity = {
    environmentId: environmentId(db),
    hostInstanceId: randomUUID(),
    mode: options.mode ?? "hosted",
  };
  const processes = new ProcessSupervisor(db, log);
  const reaped = processes.reapOrphans();
  if (reaped > 0) log(`reaped ${reaped} orphaned process group(s)`);

  const reactor = options.reactor;
  const orchestrator = new Orchestrator(db, {
    scratchRoot,
    resourcesRoot,
    reactor: (event) => [
      ...(reactor?.(event) ?? []),
      ...(options.titles ? titleReactor(event) : []),
      ...scopeCheckReactor(event),
      ...touchesReactor(event),
    ],
    onListenerError: (error) => log("commit listener failed", error),
  });
  // Turns a dead Host left running cannot be resumed safely (the provider may have acted already): they end as
  // interrupted and the queues pause until the user continues.
  orchestrator.dispatch({
    commandId: `${INTERNAL_COMMAND_ID_PREFIX}recover:${randomUUID()}`,
    command: { type: "host.recover" },
  });
  let cachedShellPath: Promise<string> | null = null;
  const shellPath = options.shellPath ?? (() => (cachedShellPath ??= loginShellPath(processes)));
  const updater = options.updater ?? createProviderCliUpdater({ processes, shellPath, now: options.now });
  const providers = new ProviderRegistry(options.adapters?.(processes) ?? [], {
    log,
    now: options.now,
    quotaIntervalMs: options.quotaIntervalMs,
    autoCheckUpdates: options.autoCheckProviderUpdates,
    updateCheckIntervalMs: options.updateCheckIntervalMs,
    disabledProviders: orchestrator.readModel.settings().disabledProviders,
    updater,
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
  const effects = new EffectWorker(db, orchestrator, {
    handlers,
    log,
    localKinds: [TOOL_TOUCHES_EFFECT, TURN_TOUCHES_EFFECT, SCOPE_CHECK_EFFECT],
  });
  const { resources } = orchestrator;
  // A "clear local data" cut short before its resources went: they go now.
  finishClear(orchestrator, resources).catch((error: unknown) => log("finishing a clear failed", error));

  const git = new GitStatusReader({ supervisor: processes, log });
  let port = 0;
  const sessions = new SessionManager({
    orchestrator,
    providers,
    log,
    keepToolImage: (image, index, owner) => {
      try {
        const kept = image.kind === "file" ? resources.importImageSync(owner, image.path) : null;
        if (kept || image.base64 === undefined) return kept;
        // Larger than an attachment may be, as base64: not decoded at all.
        if (image.base64.length > Math.ceil(ATTACHMENT_MAX_BYTES / 3) * 4 + 4) return null;
        return resources.saveImageSync(owner, `image-${index + 1}`, Buffer.from(image.base64, "base64"));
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
  const previews = new PreviewServer(db, auth, identity, resources);
  const http = createHostServer(auth, () => port, resources, identity);
  registerSucoMcp(http, sucoTools);
  const gateway = new WsGateway({
    server: http.server,
    identity,
    port: () => port,
    auth,
    orchestrator,
    providers,
    sessions,
    handlers: createRpcHandlers(orchestrator, providers, sessions, {
      auth,
      previews,
      worktrees,
      restoreHook: options.restoreHook,
      files: new FileIndex({ supervisor: processes }),
      checkpoints,
      git,
      changes: new GitChangesReader({ supervisor: processes, git }),
      log,
    }),
    log,
    replayLimit: options.replayLimit,
    git,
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
      resources.sweep();
    } catch (error) {
      log("resource sweep failed", error);
    }
  };
  sweep();

  const unsubscribeSettings = orchestrator.onCommitted((events) => {
    for (const event of events) {
      if (event.type !== "settings.changed") continue;
      const nextDisabled = event.payload.settings.disabledProviders;
      void providers
        .setDisabledProviders(nextDisabled, {
          beforeCloseAdapter: (p) => sessions.closeIdleProviderSessions(p),
          canCloseAdapter: (p) => sessions.activeTurnsForProvider(p) === 0,
        })
        .catch((error: unknown) => log("syncing disabled providers failed", error));
    }
  });
  const unsubscribeProviders = providers.onChange(() => effects.wakeDeferred(TITLE_EFFECT));
  effects.start();
  providers.start();
  sessions.start();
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
      unsubscribeSettings();
      unsubscribeProviders();
      previews.close();
      gateway.close();
      git.close();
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
