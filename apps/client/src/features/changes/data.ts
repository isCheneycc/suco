// The "改动" Tab's data: each conversation's uncommitted files as last read from the Host, asked again
// when a turn of it ends, a conversation of its project changes files, or the repository's `.git` changes; and the
// diff notes waiting to go to its agent (in memory only).
import { cleanup, effect, signal, untracked } from "nsh";
import type { GitChanges } from "@suco/protocol";
import { RequestError } from "../../services/connection.ts";
import { connection, describeFailure } from "../../services/host.ts";
import { LatestRequests, touchAffectsThread } from "../../stores/changes.ts";
import type { NoteDrafts } from "../../stores/diffNotes.ts";
import {
  deviceCache,
  onGitChanged,
  onOrchestrationEvent,
  onOrchestrationReset,
  orchestration,
} from "../../stores/host.ts";

/** `refreshing`: asked again, the files shown are the last read until the answer comes. */
export type ChangesLoad =
  | { status: "loading" }
  | { status: "ready"; changes: GitChanges; refreshing: boolean; readAt: number }
  | { status: "failed"; error: string; forbidden: boolean };

export const changesLoads = signal<ReadonlyMap<string, ChangesLoad>>(new Map());
const latest = new LatestRequests();

export const changesOf = (threadId: string): ChangesLoad | undefined => changesLoads().get(threadId);

function setLoad(threadId: string, load: ChangesLoad) {
  const next = new Map(changesLoads());
  next.set(threadId, load);
  changesLoads.set(next);
}

/**
 * Reads the conversation's changes. `quiet`: the files shown stay while it reads (a refresh), else it shows loading.
 * Only the answer to the latest read is taken.
 */
export async function loadChanges(threadId: string, quiet = false): Promise<void> {
  const ask = latest.next(threadId);
  const known = untracked(changesLoads).get(threadId);
  if (quiet && known?.status === "ready") setLoad(threadId, { ...known, refreshing: true });
  else setLoad(threadId, { status: "loading" });
  try {
    const changes = await connection.request("git.changes", { threadId });
    if (latest.isLatest(threadId, ask))
      setLoad(threadId, { status: "ready", changes, refreshing: false, readAt: Date.now() });
  } catch (error) {
    if (!latest.isLatest(threadId, ask)) return;
    setLoad(threadId, {
      status: "failed",
      error: describeFailure(error),
      forbidden: error instanceof RequestError && error.code === "forbidden",
    });
  }
}

/**
 * Keeps the open conversation's changes current while it shows (the top bar's "改动" button calls it): read when it
 * opens, again quietly when its turn ends, a peer edits its project or conflicts with it, its repository's
 * `.git` changes, or the stream starts over.
 */
export function watchChanges(threadId: () => string): void {
  effect(() => {
    const id = threadId();
    untracked(() => void loadChanges(id, changesOf(id)?.status === "ready"));
  });
  const offEvents = onOrchestrationEvent((event) => {
    const id = untracked(threadId);
    if (event.type === "turn.completed" && event.payload.threadId === id) void loadChanges(id, true);
    // A checkout may span projects or aliases. Refresh every open list after
    // provisional tool ownership settles, even if the Git status did not change.
    if (event.type === "files.ownershipChanged") void loadChanges(id, true);
    if (event.type === "files.touched") {
      const project = untracked(orchestration).threads.get(id)?.projectId;
      if (touchAffectsThread(id, project, event.payload)) void loadChanges(id, true);
    }
  });
  const offGit = onGitChanged((top) => {
    const id = untracked(threadId);
    const load = untracked(changesLoads).get(id);
    if (load?.status === "ready" && load.changes.state === "ready" && load.changes.top === top) {
      void loadChanges(id, true);
    }
  });
  const offReset = onOrchestrationReset(() => {
    const id = untracked(threadId);
    if (untracked(orchestration).threads.has(id)) void loadChanges(id, true);
  });
  cleanup(() => {
    offEvents();
    offGit();
    offReset();
  });
}

/** Diff notes per conversation, until they are put in the composer, sent or cleared. */
export const noteDrafts = signal<NoteDrafts>(new Map());

deviceCache.onClear(() => {
  latest.clear();
  changesLoads.set(new Map());
  noteDrafts.set(new Map());
});
