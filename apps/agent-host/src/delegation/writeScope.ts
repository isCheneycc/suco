// A delegated task's write scope: paths of the child's project folder it may write in. Suco requests it in
// the task and checks each of the child's turns once it ended (an outbox effect: `scopeCheckReactor`); nothing
// blocks a write elsewhere (Codex's writable roots are untested below the project).
import {
  type Command,
  cutText,
  type OrchestrationEvent,
  SCOPE_PATHS_MAX,
  type ScopeCheck,
  type Task,
  toWellFormedText,
  type Turn,
  WRITE_SCOPE_MAX,
} from "@suco/protocol";
import type { EffectHandler } from "../orchestration/effects.ts";
import type { Orchestrator } from "../orchestration/orchestrator.ts";
import type { EffectDraft } from "../orchestration/types.ts";

export const SCOPE_CHECK_EFFECT = "task.checkScope";

/**
 * The scope as given, written one way (`./src/export/` → `src/export`), each once. A path outside the project
 * (absolute, `..`) or empty is refused with the reason.
 */
export function normalizeWriteScope(entries: readonly string[]): string[] | { error: string } {
  const out: string[] = [];
  for (const entry of entries) {
    const path = entry.trim().replaceAll("\\", "/");
    if (path.startsWith("/") || /^[a-zA-Z]:/.test(path) || path.startsWith("~")) {
      return { error: `writeScope paths are relative to the project folder, not "${entry}"` };
    }
    const parts = path.split("/").filter((p) => p !== "" && p !== ".");
    if (parts.includes("..")) return { error: `writeScope paths stay inside the project folder, not "${entry}"` };
    if (parts.length === 0)
      return { error: "a writeScope path is empty: leave writeScope out to allow the whole project" };
    const normal = parts.join("/");
    // Checked again written out: `./~/x` or `./C:/x` only look relative.
    if (normal.startsWith("~") || /^[a-zA-Z]:/.test(normal)) {
      return { error: `writeScope paths are relative to the project folder, not "${entry}"` };
    }
    if (!out.includes(normal)) out.push(normal);
  }
  if (out.length > WRITE_SCOPE_MAX) return { error: `writeScope takes at most ${WRITE_SCOPE_MAX} paths` };
  return out;
}

/** Whether `path` (relative to the project folder) is in the scope: one of its paths or below one. */
export function inWriteScope(path: string, scope: readonly string[]): boolean {
  return scope.some((s) => path === s || path.startsWith(`${s}/`));
}

/** What the child is told with the task. */
export function writeScopeNote(scope: readonly string[]): string {
  return [
    "Write scope: change files only in these paths of the project folder:",
    ...scope.map((s) => `- ${s}`),
    "If the task needs changes elsewhere, do not make them: say which and why in your reply.",
  ].join("\n");
}

/**
 * The files changed in the task's project during `turn` (from the checkpoint before it to the files saved at its
 * end), relative to the project folder.
 */
export type TurnChanges = (task: Task, turn: Turn) => Promise<string[]>;

/** One turn's files outside the scope, or why they cannot be told. */
export interface TurnCheck {
  paths: string[];
  more: boolean;
  error: string | null;
}

/** Checks one ended turn of `task`; a failure to tell is part of the result. */
export async function checkTurn(
  task: Task,
  turn: Turn,
  scope: readonly string[],
  changes: TurnChanges,
): Promise<TurnCheck> {
  try {
    const outside = (await changes(task, turn)).filter((p) => !inWriteScope(p, scope));
    return { paths: outside.slice(0, SCOPE_PATHS_MAX), more: outside.length > SCOPE_PATHS_MAX, error: null };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { paths: [], more: false, error: cutText(toWellFormedText(message), 2000) };
  }
}

/** A task's recorded check with turns checked since (`task_status` before their checks are in): files gathered. */
export function gatherChecks(
  recorded: ScopeCheck | null,
  later: readonly TurnCheck[],
): Omit<ScopeCheck, "throughTurnId"> {
  const paths = [...new Set([...(recorded?.paths ?? []), ...later.flatMap((c) => c.paths)])];
  return {
    paths,
    more: (recorded?.more ?? false) || later.some((c) => c.more),
    error: later.findLast((c) => c.error !== null)?.error ?? recorded?.error ?? null,
  };
}

/** A turn ended: if it is a turn of a task with a write scope, check it (the handler decides; the reactor cannot). */
export function scopeCheckReactor(event: OrchestrationEvent): EffectDraft[] {
  if (event.type !== "files.turnCaptured") return [];
  return [{ kind: SCOPE_CHECK_EFFECT, payload: { turnId: event.payload.set.turnId } }];
}

/** Idempotent: a turn not of a scoped task, not ended, or checked already (the task's are checked in order) is left. */
export function scopeCheckHandler(orchestrator: Orchestrator, changes: TurnChanges): EffectHandler {
  return async (payload): Promise<Command[]> => {
    const read = orchestrator.readModel;
    const turn = read.turn((payload as { turnId: string }).turnId);
    const task = turn?.taskId ? read.task(turn.taskId) : undefined;
    if (!turn || turn.completedAt === null || !task?.writeScope) return [];
    const through = task.scopeCheck?.throughTurnId ? read.turn(task.scopeCheck.throughTurnId) : undefined;
    if (through && turn.ordinal <= through.ordinal) return [];
    const check = await checkTurn(task, turn, task.writeScope, changes);
    return [{ type: "task.recordScopeCheck", taskId: task.id, turnId: turn.id, ...check }];
  };
}
