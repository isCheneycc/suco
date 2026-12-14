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

/** Whether a notification of `kind` shows now. */
export const shouldShow = (kind: NotificationKind, prefs: NotificationPrefs, inFront: boolean) =>
  prefs[kind] && !(prefs.onlyInBackground && inFront);

/** What pressing a notification opens. */
export type NotificationTarget = { kind: "thread"; threadId: string } | { kind: "quota" };

export interface Note {
  /** The system's id for it: a newer one with the same id replaces it (a conversation's runs, one request). */
  id: string;
  kind: NotificationKind;
  title: string;
  body: string;
}

const UNTITLED = "新对话";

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

const titleOf = (input: ActivityInput, threadId: string) => input.threads.get(threadId)?.title || UNTITLED;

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
      notes.push({
        id: noteId("done", { kind: "thread", threadId: seen.threadId }),
        kind: "done",
        title: failed ? "运行失败" : "运行结束",
        body: failed && end.error ? `${titleOf(input, seen.threadId)}：${end.error}` : titleOf(input, seen.threadId),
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
      notes.push({
        id,
        kind: "decision",
        title: "需要你决定",
        body: `${titleOf(input, target)}：${requestNotificationWord(r)}`,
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
      title: task.status === "completed" ? "委派完成" : "委派失败",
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
          title: "额度提醒",
          body: `${providerDisplayName(s.provider, [s])} ${windowLabel(w)}已用 ${Math.round(w.usedPercent)}%`,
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
