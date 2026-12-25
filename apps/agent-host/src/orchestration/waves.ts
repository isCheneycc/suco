import {
  cutText,
  displayReferences,
  type Item,
  shownText,
  type Task,
  TASK_WAVE_TITLE_MAX_LENGTH,
} from "@suco/protocol";

// Waves (the delegations Tab): the tasks one request of the user's set going, together. A task delegated
// while working on another task joins that task's wave, so a chain (implement → review → verify) stays in one group;
// otherwise the request the requester was working on decides: the user's own message starts a wave (later turns of
// the same request carry on in it), a task's message (or follow-up) belongs to that task's wave, and so does a wake-up
// with a task's result (the request that task came from goes on, though the user may have asked for more since). With
// none of these (no request of the user's led to it), the task is a wave of its own. The rule is applied when a task
// is created (`taskDecider.ts`) and, for tasks from before waves were kept, by migration 15 (`storage/taskWaves.ts`).

export type Wave = Pick<Task, "waveId" | "waveTitle" | "waveStartedAt">;

/** The message a task's requester was working on (a request, or a wake-up naming its task), as far as the wave needs it. */
export interface WaveRequest {
  id: string;
  /** `user`: the user wrote it; `agent`: a task or follow-up from the thread's own requester; `system`: a wake-up. */
  origin: "user" | "agent" | "system";
  text: string;
  references: readonly string[];
  taskId: string | null;
  createdAt: number;
}

export function waveRequestOf(item: Item | undefined): WaveRequest | undefined {
  if (!item || item.kind !== "user_message") return undefined;
  return {
    id: item.id,
    origin: item.origin,
    text: item.text,
    references: displayReferences(item),
    taskId: item.taskId,
    createdAt: item.createdAt,
  };
}

/** How a message names its wave: its words as the user sees them, on one line and cut short. */
export function waveTitleOf(text: string, references: readonly string[], fallback: string): string {
  const words = shownText(text, references).replace(/\s+/g, " ").trim();
  return cutText(words === "" ? fallback : words, TASK_WAVE_TITLE_MAX_LENGTH, "…");
}

/**
 * The wave of a new task. `outer`: the task its requester was working on; `request`: the latest message the requester
 * took (`ReadModel.latestWaveMessage`); `requestTask`: the task that message belongs to; `ownTask`: the task the
 * requester itself runs as a child.
 */
export function waveFor(input: {
  taskId: string;
  title: string;
  now: number;
  outer: Wave | undefined;
  request: WaveRequest | undefined;
  requestTask: Wave | undefined;
  ownTask: Wave | undefined;
}): Wave {
  const pick = (w: Wave): Wave => ({ waveId: w.waveId, waveTitle: w.waveTitle, waveStartedAt: w.waveStartedAt });
  if (input.outer) return pick(input.outer);
  const { request } = input;
  if (request?.origin === "user") {
    return {
      waveId: request.id,
      waveTitle: waveTitleOf(request.text, request.references, input.title),
      waveStartedAt: request.createdAt,
    };
  }
  if (input.requestTask) return pick(input.requestTask);
  if (input.ownTask) return pick(input.ownTask);
  return {
    waveId: input.taskId,
    waveTitle: cutText(input.title, TASK_WAVE_TITLE_MAX_LENGTH, "…"),
    waveStartedAt: input.now,
  };
}
