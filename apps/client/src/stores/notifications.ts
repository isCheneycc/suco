// System notifications: which changes of the Host's state are worth one, and which of those were already
// told. What is known when the app starts or reconnects is the baseline: only what changes after it is told, and
// each turn, request, task generation and quota level at most once, so a snapshot after a reconnect never repeats
// one. Pure (no NSH imports) so node:test covers it; `platform/notifications.ts` shows what this gives.
import {
  ACTIVE_TASK_STATUSES,
  type ProviderSnapshot,
  type RuntimeRequestRecord,
  type Task,
  type Thread,
  type Turn,
} from "@suco/protocol";
import {
  CLIENT_STORAGE,
  parseStorageEnvelope,
  serializeVersionedPayload,
  type StorageInvalidReason,
  type WritableStorage,
} from "./clientStorage.ts";
import { currentLocale, tr } from "./i18n.ts";
import { providerDisplayName } from "./providerMeta.ts";
import { QUOTA_DANGER, QUOTA_WARNING, type QuotaLevel, levelOf, windowLabel } from "./quota.ts";
import { isPendingBlockingRequest, requestNotificationWord } from "./requestSpecs.ts";

export type NotificationKind = "done" | "decision" | "quota";

/** What the user turned on (settings › notifications); per device. */
export interface NotificationPrefs {
  /** A run or a delegation finished. */
  done: boolean;
  /** An approval or a question waits for the user. */
  decision: boolean;
  /** A quota window passed 80 % or 95 %. */
  quota: boolean;
  /** Only while Suco is not in front (its window closed, another app active). */
  onlyInBackground: boolean;
  /** With the system's sound. */
  sound: boolean;
}

export const DEFAULT_NOTIFICATION_PREFS: NotificationPrefs = {
  done: true,
  decision: true,
  quota: true,
  onlyInBackground: true,
  sound: true,
};

/** Saved preferences, each one its default where it is not a boolean. */
export function parseNotificationPrefs(value: unknown): NotificationPrefs {
  const saved = typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
  const prefs = { ...DEFAULT_NOTIFICATION_PREFS };
  for (const key of Object.keys(prefs) as (keyof NotificationPrefs)[]) {
    if (typeof saved[key] === "boolean") prefs[key] = saved[key];
  }
  return prefs;
}

export type NotificationPrefsStorageResult =
  | { status: "missing"; prefs: NotificationPrefs }
  | { status: "ok"; prefs: NotificationPrefs }
  | { status: "invalid_format"; reason: StorageInvalidReason; prefs: NotificationPrefs }
  | { status: "unsupported_version"; found: number; supported: number; prefs: NotificationPrefs };

export function parseNotificationPrefsStorage(raw: string | null): NotificationPrefsStorageResult {
  const envelope = parseStorageEnvelope(raw, CLIENT_STORAGE.notifications.version);
  if (envelope.status === "missing") return { status: "missing", prefs: DEFAULT_NOTIFICATION_PREFS };
  if (envelope.status === "unsupported_version") return { ...envelope, prefs: DEFAULT_NOTIFICATION_PREFS };
  if (envelope.status === "invalid_format") {
    return { status: "invalid_format", reason: envelope.reason, prefs: DEFAULT_NOTIFICATION_PREFS };
  }
  return { status: "ok", prefs: parseNotificationPrefs(envelope.payload) };
}

export function serializeNotificationPrefsStorage(prefs: NotificationPrefs): string {
  return serializeVersionedPayload(CLIENT_STORAGE.notifications.version, {
    done: prefs.done,
    decision: prefs.decision,
    quota: prefs.quota,
    onlyInBackground: prefs.onlyInBackground,
    sound: prefs.sound,
  });
}

export type NotificationPrefsLoadOutcome =
  | { status: "missing" | "ok"; prefs: NotificationPrefs }
  | { status: "invalid_format"; reason: StorageInvalidReason; prefs: NotificationPrefs }
  | { status: "unsupported_version"; found: number; supported: number; message: string; prefs: NotificationPrefs }
  | { status: "read_error"; message: string; prefs: NotificationPrefs };

/**
 * Pure storage controller for `suco.notifications` protecting both `unsupported_version` and `read_error`
 * from blind overwrites (R1-8, R2-3). On transient `read_error`, re-probes before writing, merges patches onto
 * the real recovered disk baseline, and only clears the `read_error` guard after `storage.setItem` succeeds.
 */
export function createNotificationPrefsStorageController(storage: WritableStorage) {
  let guard:
    | { kind: "none" }
    | { kind: "unsupported_version"; message: string }
    | { kind: "read_error"; message: string } = { kind: "none" };

  async function probe(): Promise<NotificationPrefsLoadOutcome> {
    let raw: string | null;
    try {
      raw = await storage.getItem(CLIENT_STORAGE.notifications.key);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { status: "read_error", message, prefs: DEFAULT_NOTIFICATION_PREFS };
    }
    const parsed = parseNotificationPrefsStorage(raw);
    if (parsed.status === "unsupported_version") {
      const message = `unsupported notifications schemaVersion ${parsed.found} (expected ${parsed.supported})`;
      return { ...parsed, message };
    }
    return parsed;
  }

  async function load(): Promise<NotificationPrefsLoadOutcome> {
    const result = await probe();
    if (result.status === "read_error") {
      guard = { kind: "read_error", message: result.message };
    } else if (result.status === "unsupported_version") {
      guard = { kind: "unsupported_version", message: result.message };
    } else {
      guard = { kind: "none" };
    }
    return result;
  }

  async function savePatch(patch: Partial<NotificationPrefs>, current: NotificationPrefs): Promise<NotificationPrefs> {
    if (guard.kind === "unsupported_version") throw new Error(guard.message);
    let base = current;
    const wasReadError = guard.kind === "read_error";
    if (wasReadError) {
      const reprobed = await probe();
      if (reprobed.status === "read_error") {
        guard = { kind: "read_error", message: reprobed.message };
        throw new Error(reprobed.message);
      }
      if (reprobed.status === "unsupported_version") {
        guard = { kind: "unsupported_version", message: reprobed.message };
        throw new Error(reprobed.message);
      }
      base = reprobed.prefs;
    }
    const next = { ...base, ...patch };
    await storage.setItem(CLIENT_STORAGE.notifications.key, serializeNotificationPrefsStorage(next));
    // Clear read_error guard ONLY after setItem succeeds (R2-3).
    if (wasReadError) guard = { kind: "none" };
    return next;
  }

  async function reset(): Promise<NotificationPrefs> {
    if (guard.kind === "unsupported_version") throw new Error(guard.message);
    const wasReadError = guard.kind === "read_error";
    if (wasReadError) {
      const reprobed = await probe();
      if (reprobed.status === "read_error") {
        guard = { kind: "read_error", message: reprobed.message };
        throw new Error(reprobed.message);
      }
      if (reprobed.status === "unsupported_version") {
        guard = { kind: "unsupported_version", message: reprobed.message };
        throw new Error(reprobed.message);
      }
    }
    await storage.setItem(
      CLIENT_STORAGE.notifications.key,
      serializeNotificationPrefsStorage(DEFAULT_NOTIFICATION_PREFS),
    );
    if (wasReadError) guard = { kind: "none" };
    return DEFAULT_NOTIFICATION_PREFS;
  }

  return { load, savePatch, reset };
}

/** Whether a notification of `kind` shows now. */
export const shouldShow = (kind: NotificationKind, prefs: NotificationPrefs, inFront: boolean) =>
  prefs[kind] && !(prefs.onlyInBackground && inFront);

/** What pressing a notification opens. */
export type NotificationTarget = { kind: "thread"; threadId: string; requestId?: string } | { kind: "quota" };

export interface Note {
  /** The system's id for it: a newer one with the same id replaces it (a conversation's runs, one request). */
  id: string;
  kind: NotificationKind;
  title: string;
  body: string;
}

/** A notification's id: its kind and what pressing it opens, which a press must read back (the app may start anew). */
export function noteId(kind: NotificationKind, target: NotificationTarget, extra = ""): string {
  const parts = [kind, target.kind === "thread" ? target.threadId : "", extra];
  return `suco/${parts.map(encodeURIComponent).join("/")}`;
}

/** What a pressed notification opens; `null` for one this version did not make. */
export function noteTarget(id: string): NotificationTarget | null {
  const parts = id.split("/");
  if (parts.length !== 4 || parts[0] !== "suco") return null;
  let kind: string, threadId: string;
  try {
    [kind, threadId] = [decodeURIComponent(parts[1]!), decodeURIComponent(parts[2]!)];
    if (kind === "decision" && threadId && parts[3])
      return { kind: "thread", threadId, requestId: decodeURIComponent(parts[3]) };
  } catch {
    return null;
  }
  if (kind === "quota") return { kind: "quota" };
  if ((kind === "done" || kind === "decision") && threadId !== "") return { kind: "thread", threadId };
  return null;
}

/** As much of the read model as notifications read (`OrchestrationState`). */
export interface ActivityInput {
  /** `origin` and `parentThreadId`: a side chat tells of itself as its conversation (its panel is there). */
  threads: ReadonlyMap<string, Pick<Thread, "title"> & Partial<Pick<Thread, "origin" | "parentThreadId">>>;
  activeTurns: ReadonlyMap<string, Pick<Turn, "id" | "threadId" | "taskId" | "interruptRequestedAt">>;
  pendingRequests: ReadonlyMap<string, readonly Pick<RuntimeRequestRecord, "id" | "threadId" | "status" | "request">[]>;
  tasks: ReadonlyMap<string, Pick<Task, "id" | "requesterThreadId" | "title" | "number" | "generation" | "status">>;
}

/** How turns ended, by turn id, from the `turn.completed` events applied since the last look. */
export type EndedTurns = ReadonlyMap<string, { status: "completed" | "interrupted" | "failed"; error: string | null }>;

/** What was seen so far: what is told when it changes, and what was told. */
export interface ActivityMemory {
  /** Turns seen running, by id: their conversation, whether the user stopped them, whether they work on a task. */
  readonly turns: ReadonlyMap<string, { threadId: string; stopped: boolean; task: boolean }>;
  /** Requests seen waiting (told once each), by id: their notification's id. */
  readonly requests: ReadonlyMap<string, string>;
  /** Tasks seen running, by id: the generation then. */
  readonly tasks: ReadonlyMap<string, number>;
}

export interface ActivityChange {
  memory: ActivityMemory;
  notes: Note[];
  /** Ids of notifications whose request no longer waits: taken back from the system's list. */
  withdrawn: string[];
}

const titleOf = (input: ActivityInput, threadId: string) =>
  input.threads.get(threadId)?.title || tr("session.untitled");

/** A side chat ("旁聊"): the user is looking at it in its conversation's side panel. */
const sideOwner = (input: ActivityInput, threadId: string): string | null => {
  const thread = input.threads.get(threadId);
  return thread?.origin === "side" ? (thread.parentThreadId ?? null) : null;
};

/**
 * What changed since `memory` (`null`: nothing seen yet, the baseline, told nothing). When `baseline` is true
 * (reconnecting replay or full snapshot replacement), `memory` is refreshed and notifications for requests that are
 * no longer waiting are still withdrawn, while no new notifications are emitted for offline history.
 */
export function watchActivity(
  memory: ActivityMemory | null,
  input: ActivityInput,
  ended: EndedTurns,
  baseline = false,
): ActivityChange {
  const notes: Note[] = [];
  const withdrawn: string[] = [];

  const turns = new Map<string, { threadId: string; stopped: boolean; task: boolean }>();
  for (const turn of input.activeTurns.values()) {
    const seen = memory?.turns.get(turn.id);
    turns.set(turn.id, {
      threadId: turn.threadId,
      stopped: (seen?.stopped ?? false) || turn.interruptRequestedAt !== null,
      task: turn.taskId !== null,
    });
  }
  if (!baseline) {
    for (const [turnId, seen] of memory?.turns ?? []) {
      if (turns.has(turnId)) continue;
      const end = ended.get(turnId);
      if (!end || seen.stopped || seen.task || end.status === "interrupted") continue;
      // A side chat's answer is read where it was asked.
      if (sideOwner(input, seen.threadId) !== null) continue;
      const failed = end.status === "failed";
      const sep = currentLocale() === "en" ? ": " : "：";
      notes.push({
        id: noteId("done", { kind: "thread", threadId: seen.threadId }),
        kind: "done",
        title: failed ? tr("notifications.runFailed") : tr("notifications.runCompleted"),
        body:
          failed && end.error ? `${titleOf(input, seen.threadId)}${sep}${end.error}` : titleOf(input, seen.threadId),
      });
    }
  }

  const requests = new Map<string, string>();
  for (const list of input.pendingRequests.values()) {
    for (const r of list) {
      if (!isPendingBlockingRequest(r)) continue;
      // A side chat's request opens its conversation, where its panel is.
      const target = sideOwner(input, r.threadId) ?? r.threadId;
      const id = noteId("decision", { kind: "thread", threadId: target }, r.id);
      requests.set(r.id, id);
      if (baseline || !memory || memory.requests.has(r.id)) continue;
      const sep = currentLocale() === "en" ? ": " : "：";
      notes.push({
        id,
        kind: "decision",
        title: tr("notifications.decisionNeeded"),
        body: `${titleOf(input, target)}${sep}${requestNotificationWord(r)}`,
      });
    }
  }
  for (const [requestId, id] of memory?.requests ?? []) if (!requests.has(requestId)) withdrawn.push(id);

  const tasks = new Map<string, number>();
  for (const task of input.tasks.values()) {
    if (ACTIVE_TASK_STATUSES.includes(task.status)) {
      tasks.set(task.id, task.generation);
      continue;
    }
    if (baseline || memory?.tasks.get(task.id) !== task.generation) continue;
    if (task.status !== "completed" && task.status !== "failed") continue;
    const name = task.number > 0 ? `#${task.number} ${task.title}` : task.title;
    notes.push({
      id: noteId("done", { kind: "thread", threadId: task.requesterThreadId }),
      kind: "done",
      title:
        task.status === "completed" ? tr("notifications.delegationCompleted") : tr("notifications.delegationFailed"),
      body: name,
    });
  }

  return { memory: { turns, requests, tasks }, notes, withdrawn };
}

/** Quota levels told, by window (`provider/id/scope`). */
export type QuotaMemory = ReadonlyMap<string, QuotaLevel>;

const RANK: Record<QuotaLevel, number> = { normal: 0, warning: 1, danger: 2 };
/** How far under a level's line a window must fall before passing it again is told again (no repeats at 79–81 %). */
export const QUOTA_REARM_GAP = 10;

/**
 * Whether an orchestration state update belongs to a reconnect replay or snapshot reset rather than a live event.
 * Inclusive of `head` so the final replayed event (`sequence === head`) updates memory and withdraws resolved
 * requests without firing an offline notification; live notifications resume at `head + 1`.
 */
export function isReplayBaseline(
  sequence: number,
  sync: { head: number | null; generation: number },
  lastGeneration: number,
): boolean {
  return sync.generation !== lastGeneration || sync.head === null || sequence <= sync.head;
}

/**
 * Quota windows that passed 80 % or 95 % since `memory` (a window seen for the first time is the baseline). A level
 * is told once until the window falls well under it (`QUOTA_REARM_GAP`), as after it resets. A provider whose quota
 * could not be read keeps what was known.
 */
export function watchQuota(
  memory: QuotaMemory,
  snapshots:
    | readonly (Pick<ProviderSnapshot, "provider" | "quota"> & Partial<Pick<ProviderSnapshot, "displayName">>)[]
    | null,
): { memory: QuotaMemory; notes: Note[] } {
  const next = new Map<string, QuotaLevel>();
  const notes: Note[] = [];
  for (const s of snapshots ?? []) {
    if (s.quota?.state !== "ok") {
      for (const [key, level] of memory) if (key.startsWith(`${s.provider}/`)) next.set(key, level);
      continue;
    }
    for (const w of s.quota.windows) {
      const key = `${s.provider}/${w.id}/${w.scope ?? ""}`;
      const level = levelOf(w.usedPercent);
      const told = memory.get(key);
      if (told === undefined) {
        next.set(key, level);
        continue;
      }
      if (RANK[level] > RANK[told]) {
        next.set(key, level);
        notes.push({
          id: noteId("quota", { kind: "quota" }, key),
          kind: "quota",
          title: tr("notifications.quotaAlert"),
          body: tr("notifications.quotaUsedBody", {
            provider: providerDisplayName(s.provider, [s]),
            window: windowLabel(w),
            percent: Math.round(w.usedPercent),
          }),
        });
        continue;
      }
      let kept = told;
      if (kept === "danger" && w.usedPercent < QUOTA_DANGER - QUOTA_REARM_GAP) kept = "warning";
      if (kept === "warning" && w.usedPercent < QUOTA_WARNING - QUOTA_REARM_GAP) kept = "normal";
      next.set(key, kept);
    }
  }
  return { memory: next, notes };
}
