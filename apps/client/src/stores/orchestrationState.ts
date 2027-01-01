// The client's copy of the Host read model, as far as the orchestration snapshot carries it: projects, threads,
// each thread's active turn, queue and pending requests. Pure (no NSH imports) so node:test can cover it; the
// rules mirror apps/agent-host/src/orchestration/projector.ts. Thread history (items, finished turns) is paged
// per thread and lives elsewhere.
import {
  type ComposerStash,
  DEFAULT_SETTINGS,
  type FileConflict,
  type Item,
  type OrchestrationEvent,
  type OrchestrationSnapshot,
  type Project,
  type Workspace,
  type QueueEntry,
  type RuntimeRequestRecord,
  type Settings,
  type Task,
  type Thread,
  type ThreadGroup,
  type Turn,
  type UnknownEvent,
} from "@suco/protocol/client";

export interface OrchestrationState {
  /** Device-local projection order. Never used to resume a subscription. */
  readonly sequence: number;
  readonly workspaces: ReadonlyMap<string, Workspace>;
  readonly projects: ReadonlyMap<string, Project>;
  /** Sidebar groups, by id. */
  readonly groups: ReadonlyMap<string, ThreadGroup>;
  readonly threads: ReadonlyMap<string, Thread>;
  /** The pending or running turn, by thread id. */
  readonly activeTurns: ReadonlyMap<string, Turn>;
  /** Queued messages by thread id, lowest position first. */
  readonly queues: ReadonlyMap<string, readonly QueueEntry[]>;
  /** Requests waiting on the user, by thread id, oldest first. */
  readonly pendingRequests: ReadonlyMap<string, readonly RuntimeRequestRecord[]>;
  /** Delegated tasks by id. */
  readonly tasks: ReadonlyMap<string, Task>;
  /** Defaults until the Host's settings arrive. */
  readonly settings: Settings;
  /** Parallel edits of one file by two conversations, by `fileConflictKey`. */
  readonly fileConflicts: ReadonlyMap<string, FileConflict>;
  /** Shared composer stashes across sessions, side chats, and Home, by id. */
  readonly composerStashes: ReadonlyMap<string, ComposerStash>;
}

/** A parallel edit's key: the conversation, the other one and the path (which never holds a NUL). */
export const fileConflictKey = (c: { threadId: string; otherThreadId: string; path: string }) =>
  `${c.threadId}\0${c.otherThreadId}\0${c.path}`;

export const EMPTY_STATE: OrchestrationState = {
  sequence: 0,
  projects: new Map(),
  workspaces: new Map(),
  groups: new Map(),
  threads: new Map(),
  activeTurns: new Map(),
  queues: new Map(),
  pendingRequests: new Map(),
  tasks: new Map(),
  settings: DEFAULT_SETTINGS,
  fileConflicts: new Map(),
  composerStashes: new Map(),
};

export function threadWorkspacePath(state: OrchestrationState, threadId: string): string | null {
  const thread = state.threads.get(threadId);
  return thread ? (state.workspaces.get(thread.workspaceId)?.path ?? null) : null;
}

const byPosition = (a: QueueEntry, b: QueueEntry) => a.position - b.position || a.createdAt - b.createdAt;

function groupByThread<T extends { threadId: string }>(list: readonly T[]): Map<string, T[]> {
  const map = new Map<string, T[]>();
  for (const value of list) {
    const group = map.get(value.threadId);
    if (group) group.push(value);
    else map.set(value.threadId, [value]);
  }
  return map;
}

export function fromSnapshot(snapshot: OrchestrationSnapshot): OrchestrationState {
  const queues = groupByThread(snapshot.queue);
  for (const entries of queues.values()) entries.sort(byPosition);
  const requests = groupByThread(snapshot.pendingRequests);
  for (const list of requests.values()) list.sort((a, b) => a.ordinal - b.ordinal);
  return {
    sequence: snapshot.sequence,
    workspaces: new Map(snapshot.workspaces.map((w) => [w.id, w])),
    projects: new Map(snapshot.projects.map((p) => [p.id, p])),
    groups: new Map(snapshot.groups.map((g) => [g.id, g])),
    threads: new Map(snapshot.threads.map((t) => [t.id, t])),
    activeTurns: new Map(snapshot.activeTurns.map((t) => [t.threadId, t])),
    queues,
    pendingRequests: requests,
    tasks: new Map(snapshot.tasks.map((t) => [t.id, t])),
    settings: snapshot.settings,
    fileConflicts: new Map(snapshot.fileConflicts.map((c) => [fileConflictKey(c), c])),
    composerStashes: new Map(snapshot.composerStashes.map((s) => [s.id, s])),
  };
}

/** A copy of `map` with `key` set (or removed when `value` is undefined). */
function withKey<K, V>(map: ReadonlyMap<K, V>, key: K, value: V | undefined): ReadonlyMap<K, V> {
  const next = new Map(map);
  if (value === undefined) next.delete(key);
  else next.set(key, value);
  return next;
}

function updateThread(state: OrchestrationState, id: string, patch: Partial<Thread>): OrchestrationState {
  const thread = state.threads.get(id);
  if (!thread) return state;
  return { ...state, threads: withKey(state.threads, id, { ...thread, ...patch }) };
}

function updateTurn(state: OrchestrationState, threadId: string, turnId: string, patch: Partial<Turn>) {
  const turn = state.activeTurns.get(threadId);
  if (!turn || turn.id !== turnId) return state;
  return { ...state, activeTurns: withKey(state.activeTurns, threadId, { ...turn, ...patch }) };
}

function updateQueue(
  state: OrchestrationState,
  threadId: string,
  change: (entries: readonly QueueEntry[]) => readonly QueueEntry[],
): OrchestrationState {
  const entries = change(state.queues.get(threadId) ?? []);
  return { ...state, queues: withKey(state.queues, threadId, entries.length > 0 ? entries : undefined) };
}

const removeEntry = (id: string) => (entries: readonly QueueEntry[]) => entries.filter((e) => e.id !== id);
const patchEntries = (ids: readonly string[], patch: Partial<QueueEntry>) => (entries: readonly QueueEntry[]) =>
  entries.map((e) => (ids.includes(e.id) ? { ...e, ...patch } : e));

/** A message the user wrote themselves: they have chatted in the thread (as the Host's projector records it). */
function markUserMessaged(state: OrchestrationState, message: Item): OrchestrationState {
  if (message.kind !== "user_message" || message.origin !== "user") return state;
  const thread = state.threads.get(message.threadId);
  if (!thread || thread.userMessagedAt !== null) return state;
  return updateThread(state, thread.id, { userMessagedAt: message.createdAt });
}

function removeRequest(state: OrchestrationState, threadId: string, requestId: string): OrchestrationState {
  const list = state.pendingRequests.get(threadId);
  if (!list) return state;
  const rest = list.filter((r) => r.id !== requestId);
  return { ...state, pendingRequests: withKey(state.pendingRequests, threadId, rest.length > 0 ? rest : undefined) };
}

function dropThread(state: OrchestrationState, threadId: string): OrchestrationState {
  return {
    ...state,
    threads: withKey(state.threads, threadId, undefined),
    activeTurns: withKey(state.activeTurns, threadId, undefined),
    queues: withKey(state.queues, threadId, undefined),
    pendingRequests: withKey(state.pendingRequests, threadId, undefined),
    // Its delegation blocks go with it (the Host deletes them too).
    tasks: new Map([...state.tasks].filter(([, t]) => t.requesterThreadId !== threadId)),
    fileConflicts: withoutConflicts(
      state.fileConflicts,
      (c) => c.threadId === threadId || c.otherThreadId === threadId,
    ),
  };
}

function withoutConflicts(
  conflicts: ReadonlyMap<string, FileConflict>,
  gone: (c: FileConflict) => boolean,
): ReadonlyMap<string, FileConflict> {
  if (![...conflicts.values()].some(gone)) return conflicts;
  return new Map([...conflicts].filter(([, c]) => !gone(c)));
}

/** Applies one event and reports whether any projected field changed besides `sequence`. */
export function applyEventWithChange(
  state: OrchestrationState,
  event: OrchestrationEvent | UnknownEvent,
): { state: OrchestrationState; changed: boolean } {
  const next = reduce(state, event);
  return { state: { ...next, sequence: event.sequence }, changed: next !== state };
}

/** Applies one event; the feed has verified the batch and assigned local order. */
export function applyEvent(state: OrchestrationState, event: OrchestrationEvent | UnknownEvent): OrchestrationState {
  return applyEventWithChange(state, event).state;
}

function reduce(state: OrchestrationState, event: OrchestrationEvent | UnknownEvent): OrchestrationState {
  switch (event.type) {
    case "artifact.published":
    case "annotation.recorded":
    case "unknown":
      return state;
    case "workspace.created":
    case "workspace.updated": {
      const w = event.payload.workspace;
      return { ...state, workspaces: withKey(state.workspaces, w.id, w) };
    }
    case "workspace.removed":
      return { ...state, workspaces: withKey(state.workspaces, event.payload.workspaceId, undefined) };
    case "project.created":
      return { ...state, projects: withKey(state.projects, event.payload.project.id, event.payload.project) };
    case "project.renamed": {
      const project = state.projects.get(event.payload.projectId);
      if (!project) return state;
      const renamed = { ...project, name: event.payload.name };
      return { ...state, projects: withKey(state.projects, project.id, renamed) };
    }
    case "project.deleted":
      return {
        ...state,
        projects: withKey(state.projects, event.payload.projectId, undefined),
        fileConflicts: withoutConflicts(state.fileConflicts, (c) => c.projectId === event.payload.projectId),
      };
    case "thread.created":
      return { ...state, threads: withKey(state.threads, event.payload.thread.id, event.payload.thread) };
    case "group.created":
      return { ...state, groups: withKey(state.groups, event.payload.group.id, event.payload.group) };
    case "group.renamed": {
      const group = state.groups.get(event.payload.groupId);
      if (!group) return state;
      const renamed = { ...group, name: event.payload.name, updatedAt: event.payload.updatedAt };
      return { ...state, groups: withKey(state.groups, group.id, renamed) };
    }
    case "group.deleted": {
      // Its conversations, archived ones too, leave it (as the Host has it); none is deleted.
      const { groupId } = event.payload;
      const inIt = [...state.threads.values()].filter((t) => t.groupId === groupId);
      const threads = inIt.length === 0 ? state.threads : new Map(state.threads);
      for (const t of inIt) (threads as Map<string, Thread>).set(t.id, { ...t, groupId: null });
      return { ...state, threads, groups: withKey(state.groups, groupId, undefined) };
    }
    case "thread.groupChanged":
      return updateThread(state, event.payload.threadId, { groupId: event.payload.groupId });
    case "thread.contextCleared":
      // A parent summary not handed over yet goes too (as the Host has it).
      return updateThread(state, event.payload.threadId, {
        contextClearPending: true,
        parentSummaryThrough: null,
        parentSummaryAfter: null,
        updatedAt: event.payload.clearedAt,
      });
    case "thread.renamed":
      return updateThread(state, event.payload.threadId, {
        title: event.payload.title,
        updatedAt: event.payload.updatedAt,
      });
    case "thread.pinSet":
      return updateThread(state, event.payload.threadId, {
        pinnedAt: event.payload.pinnedAt,
        updatedAt: event.payload.updatedAt,
      });
    case "thread.promotedSet":
      return updateThread(state, event.payload.threadId, { promotedAt: event.payload.promotedAt });
    case "thread.archived":
      return updateThread(state, event.payload.threadId, {
        archivedAt: event.payload.archivedAt,
        archivedWith: event.payload.archivedWith,
        updatedAt: event.payload.archivedAt,
      });
    case "thread.unarchived":
      return updateThread(state, event.payload.threadId, {
        archivedAt: null,
        archivedWith: null,
        updatedAt: event.payload.updatedAt,
      });
    case "thread.deleted":
      return dropThread(state, event.payload.threadId);
    case "thread.rolledBack": {
      // As the Host has it: the delegation blocks from there on go (their children stay, brought into the sidebar).
      const p = event.payload;
      let next = updateThread(state, p.threadId, {
        contextClearPending: p.contextClearPending,
        updatedAt: p.rolledBackAt,
      });
      for (const id of p.promoted) {
        if (next.threads.get(id)?.promotedAt === null) next = updateThread(next, id, { promotedAt: p.rolledBackAt });
      }
      if (p.clearedQueueUiActionIds && p.clearedQueueUiActionIds.length > 0) {
        const clearedIds = new Set(p.clearedQueueUiActionIds);
        const currentQueue = next.queues.get(p.threadId);
        if (currentQueue && currentQueue.some((e) => clearedIds.has(e.id) && e.uiAction !== undefined)) {
          next = updateQueue(next, p.threadId, (entries) =>
            entries.map((e) => {
              if (!clearedIds.has(e.id) || e.uiAction === undefined) return e;
              const { uiAction: _dropped, ...rest } = e;
              return rest;
            }),
          );
        }
      }
      const gone = [...next.tasks.values()].filter(
        (t) => t.requesterThreadId === p.threadId && t.ordinal >= p.fromOrdinal,
      );
      if (gone.length === 0) return next;
      const tasks = new Map(next.tasks);
      for (const task of gone) tasks.delete(task.id);
      return { ...next, tasks };
    }
    case "thread.forked":
    case "thread.sideOpened":
      return { ...state, threads: withKey(state.threads, event.payload.thread.id, event.payload.thread) };
    case "thread.sidePromoted": {
      // Its records move into the child made just before (read with its history), and so do its queued messages, as
      // the Host moves them; the side chat goes next.
      const { sideThreadId: from, threadId: to } = event.payload;
      const moved = (state.queues.get(from) ?? []).map((e) => ({ ...e, threadId: to }));
      if (moved.length === 0) return state;
      const queues = withKey(state.queues, from, undefined);
      return { ...state, queues: withKey(queues, to, [...(queues.get(to) ?? []), ...moved].toSorted(byPosition)) };
    }
    case "thread.modelSet":
      return updateThread(state, event.payload.threadId, {
        model: event.payload.model,
        updatedAt: event.payload.updatedAt,
      });
    case "thread.permissionModeSet":
      return updateThread(state, event.payload.threadId, {
        permissionMode: event.payload.permissionMode,
        updatedAt: event.payload.updatedAt,
      });
    case "files.ownershipChanged":
    case "files.turnCaptured":
    case "thread.nativeBound":
      return state;
    case "settings.changed":
      return { ...state, settings: event.payload.settings };
    case "task.created":
    case "task.changed":
      return { ...state, tasks: withKey(state.tasks, event.payload.task.id, event.payload.task) };
    case "queue.added": {
      const entry = event.payload.entry;
      return updateQueue(state, entry.threadId, (entries) => [...entries, entry].toSorted(byPosition));
    }
    case "queue.edited": {
      const p = event.payload;
      return updateQueue(state, p.threadId, (entries) =>
        entries.map((e) => {
          if (e.id !== p.entryId) return e;
          const next: QueueEntry = {
            ...e,
            text: p.text,
            preparing: false,
            ...(p.session ? { session: p.session } : {}),
            ...(p.references ? { references: p.references } : {}),
            ...(p.skills !== undefined ? { skills: p.skills } : {}),
          };
          if (p.inlineAssets !== undefined) {
            if (p.inlineAssets.length > 0) next.inlineAssets = p.inlineAssets;
            else delete next.inlineAssets;
          }
          if (p.failedAssets !== undefined) {
            if (p.failedAssets.length > 0) next.failedAssets = p.failedAssets;
            else delete next.failedAssets;
          }
          if (p.assetBindingTruncated !== undefined) {
            if (p.assetBindingTruncated) next.assetBindingTruncated = true;
            else delete next.assetBindingTruncated;
          }
          return next;
        }),
      );
    }
    case "queue.removed":
      return updateQueue(state, event.payload.threadId, removeEntry(event.payload.entryId));
    case "queue.prepareRequested":
      return updateQueue(state, event.payload.threadId, patchEntries([event.payload.entryId], { preparing: true }));
    case "queue.prepareCancelled":
      return updateQueue(state, event.payload.threadId, patchEntries([event.payload.entryId], { preparing: false }));
    case "queue.steerRequested":
      return updateQueue(
        state,
        event.payload.threadId,
        patchEntries([event.payload.entryId], { steering: true, preparing: false, pausedAt: null, pauseReason: null }),
      );
    case "queue.steerFailed":
      return updateQueue(state, event.payload.threadId, (entries) =>
        patchEntries([event.payload.entryId], { steering: false, position: event.payload.position })(entries).toSorted(
          byPosition,
        ),
      );
    case "queue.paused":
      return updateQueue(
        state,
        event.payload.threadId,
        patchEntries(event.payload.entryIds, {
          preparing: false,
          pausedAt: event.payload.pausedAt,
          pauseReason: event.payload.reason,
        }),
      );
    case "queue.resumed": {
      const ids = new Set(event.payload.entryIds);
      const confirmed = event.payload.confirmedPermissionMode;
      return updateQueue(state, event.payload.threadId, (entries) =>
        entries.map((e) => {
          if (!ids.has(e.id)) return e;
          return {
            ...e,
            pausedAt: null,
            pauseReason: null,
            ...(confirmed !== undefined && e.expectedPermissionMode != null
              ? { expectedPermissionMode: confirmed }
              : {}),
          };
        }),
      );
    }
    case "turn.requested": {
      const { turn, message } = event.payload;
      let withTurn = { ...state, activeTurns: withKey(state.activeTurns, turn.threadId, turn) };
      // The fresh start `/clear` waited for.
      if (turn.freshContext) withTurn = updateThread(withTurn, turn.threadId, { contextClearPending: false });
      return updateQueue(markUserMessaged(withTurn, message), turn.threadId, removeEntry(message.id));
    }
    case "turn.started":
      return updateTurn(state, event.payload.threadId, event.payload.turnId, {
        status: "running",
        nativeTurnId: event.payload.nativeTurnId,
        startedAt: event.payload.startedAt,
        ...(event.payload.appliedEffort !== undefined ? { appliedEffort: event.payload.appliedEffort } : {}),
        ...(event.payload.effortSource !== undefined ? { effortSource: event.payload.effortSource } : {}),
      });
    case "turn.interruptRequested":
      return updateTurn(state, event.payload.threadId, event.payload.turnId, {
        interruptRequestedAt: event.payload.requestedAt,
      });
    case "turn.handoffDelivered":
      return updateTurn(state, event.payload.threadId, event.payload.turnId, { handoff: event.payload.handoff });
    case "turn.checklistUpdated":
      return updateTurn(state, event.payload.threadId, event.payload.turnId, { checklist: event.payload.checklist });
    case "turn.steered":
      return updateQueue(
        markUserMessaged(state, event.payload.message),
        event.payload.threadId,
        removeEntry(event.payload.message.id),
      );
    case "turn.completed": {
      const turn = state.activeTurns.get(event.payload.threadId);
      if (!turn || turn.id !== event.payload.turnId) return state;
      return { ...state, activeTurns: withKey(state.activeTurns, event.payload.threadId, undefined) };
    }
    case "item.recorded":
    case "turn.undone":
      return state;
    case "request.opened": {
      const request = event.payload.request;
      if (request.status !== "pending") return state;
      const list = [...(state.pendingRequests.get(request.threadId) ?? []).filter((r) => r.id !== request.id), request];
      return { ...state, pendingRequests: withKey(state.pendingRequests, request.threadId, list) };
    }
    case "request.answered":
    case "request.closed":
      return removeRequest(state, event.payload.threadId, event.payload.requestId);
    case "request.deliveryUpdated":
      return state;
    case "files.touched": {
      if (event.payload.conflicts.length === 0) return state;
      const next = new Map(state.fileConflicts);
      for (const c of event.payload.conflicts) next.set(fileConflictKey(c), c);
      return { ...state, fileConflicts: next };
    }
    case "files.conflictsNotified": {
      const next = new Map(state.fileConflicts);
      for (const c of event.payload.conflicts) {
        const key = fileConflictKey({ threadId: event.payload.threadId, ...c });
        const known = next.get(key);
        if (known) next.set(key, { ...known, notifiedAt: event.payload.notifiedAt });
      }
      return { ...state, fileConflicts: next };
    }
    case "stash.created":
      return { ...state, composerStashes: withKey(state.composerStashes, event.payload.stash.id, event.payload.stash) };
    case "stash.deleted":
      return { ...state, composerStashes: withKey(state.composerStashes, event.payload.stashId, undefined) };
  }
}
