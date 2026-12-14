import type { Log } from "../log.ts";
import type { Orchestrator } from "../orchestration/orchestrator.ts";
import type { Checkpoints } from "./checkpoints.ts";

/** Schedule after commit. Retain the previous paths until the sweep runs, including when
 * data.clear has already removed every workspace and pruned the event log. */
export function maintainCheckpoints(orchestrator: Orchestrator, checkpoints: Checkpoints, log: Log) {
  const read = orchestrator.readModel;
  const paths = () =>
    read
      .workspaces()
      .filter((w) => w.kind !== "scratch")
      .map((w) => w.path);
  let known = paths();
  const pending = new Set<string>();
  let running: Promise<void> | undefined;
  const drain = async () => {
    for (const path of pending) {
      pending.delete(path);
      try {
        await checkpoints.gc(path, () => read.checkpointRoots());
      } catch (error) {
        log("checkpoint maintenance failed", error);
      }
    }
  };
  const schedule = () => {
    orchestrator.restorePlans.collect();
    for (const path of known) pending.add(path);
    known = paths();
    for (const path of known) pending.add(path);
    if (!running)
      running = drain().finally(() => {
        running = undefined;
        if (pending.size) schedule();
      });
  };
  const unsubscribe = orchestrator.onCommitted((events) => {
    if (
      events.some(
        (e) =>
          e.type === "thread.deleted" ||
          e.type === "thread.rolledBack" ||
          e.type === "workspace.removed" ||
          e.type === "workspace.updated",
      )
    )
      schedule();
    else if (events.some((e) => e.type === "workspace.created")) known = paths();
  });
  schedule();
  return {
    schedule,
    async stop() {
      unsubscribe();
      for (let current = running; current; current = running) await current;
    },
  };
}
