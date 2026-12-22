// Delegate navigation and workbench lifetime. Closing local views never dispatches a turn command.
import { batch, effect, untracked } from "nsh";
import type { Task } from "@suco/protocol/client";
import { showWorkbenchTab, showTab } from "../../layouts/panels.ts";
import { childWasMade, delegationOrder } from "../../stores/delegations.ts";
import { orchestration, orchestrationSync } from "../../stores/host.ts";
import { failureKey } from "../../stores/liveStrip.ts";
import { SEEN_SINCE, seenFailures } from "../../stores/liveStripState.ts";
import { stepThrough } from "../../stores/paneRouting.ts";
import { readVisibleThreads } from "../threads/activity.ts";
import { tasksUnder } from "../../stores/sidebarModel.ts";
import { drawers, mainView, openThread } from "../../stores/ui.ts";
import { locateTask } from "../delegations/locate.ts";
import { delegationView } from "../delegations/view.ts";
import { taskModelLabel } from "../session/DelegationBlock.tsx";
import {
  flushWorkbenchReadingSnapshot,
  reconcileWorkbenches,
  shownTab,
  visibleConversation,
  workbenchOf,
} from "../../stores/workbenchState.ts";
import { activePane, focusPane, rightDomain } from "../session/panes.ts";

export { SEEN_SINCE, seenFailures };

const mainThreadId = () => {
  const view = mainView();
  return view.kind === "thread" ? view.threadId : null;
};

/** The task whose child conversation `threadId` is. */
export const taskOfChild = (threadId: string): Task | undefined =>
  [...orchestration().tasks.values()].find((t) => t.childThreadId === threadId);

/**
 * Opens the task's child conversation in the side panel. A task of the conversation in the main view (or below it)
 * opens over it; one of another conversation (⌘K) opens that conversation's tree first. Without its child (waiting
 * for approval, or deleted) it goes to where it was delegated: the delegating child in the side panel, or its block
 * in the main conversation.
 */
export function openDelegation(task: Task, independent = false): void {
  const state = orchestration();
  const main = mainThreadId();
  if (!state.threads.has(task.childThreadId)) return openRequester(task);
  const here = main !== null && main !== task.childThreadId && tasksUnder(state, main).some((t) => t.id === task.id);
  const owner = here ? main : (state.threads.get(task.requesterThreadId)?.rootThreadId ?? task.requesterThreadId);
  batch(() => {
    if (owner !== main) openThread(owner);
    else if (drawers().sidebar) drawers.set({ ...drawers(), sidebar: false });
    const sourceThreadId = task.requesterThreadId;
    // Flush the live reading position of an inspecting delegations tab before `openTab` detaches it into a child tab.
    if (independent) {
      const stack = untracked(() => workbenchOf(owner));
      const inspecting = stack?.tabs.find(
        (tab) => tab.kind === "delegations" && tab.inspectedChildId === task.childThreadId,
      );
      if (inspecting) flushWorkbenchReadingSnapshot(owner, inspecting.id);
    }
    // `showWorkbenchTab` eagerly calls `openConversation(childThreadId)` inside this batch before mount.
    showWorkbenchTab(
      independent
        ? { kind: "child", sourceThreadId, targetThreadId: task.childThreadId }
        : { kind: "delegations", sourceThreadId, inspectedChildId: task.childThreadId },
    );
  });
}

/**
 * Where the task was delegated: its approval card (or its failure without a child) is there. A delegation's child
 * opens in the side panel; the main conversation (or one without a task) goes to the task's block.
 */
function openRequester(task: Task): void {
  if (task.status === "failed") {
    const key = failureKey(task);
    const seen = untracked(seenFailures);
    if (!seen.has(key)) seenFailures.set(new Set([...seen, key]));
  }
  const state = orchestration();
  const requester = taskOfChild(task.requesterThreadId);
  if (requester && task.requesterThreadId !== mainThreadId() && state.threads.has(task.requesterThreadId)) {
    return openDelegation(requester);
  }
  locateTask(task);
}

/** Back to the delegations Tab under the side panel (opened if the right panel was closed). */
export function backToDelegations(): void {
  showTab("delegations");
}

/** The child conversations "上一条 / 下一条" go through, and where the open one is among them. */
export function sideNeighbors(): { previous: Task | null; next: Task | null } {
  const side = visibleConversation();
  if (!side) return { previous: null, next: null };
  const state = orchestration();
  const order = delegationOrder(
    state,
    tasksUnder(state, side.ownerThreadId),
    delegationView(),
    taskModelLabel,
    side.threadId,
  );
  const at = (step: 1 | -1) => {
    const id = stepThrough(order, side.threadId, step);
    return id === null ? null : (taskOfChild(id) ?? null);
  };
  return { previous: at(-1), next: at(1) };
}

export function watchWorkbench(): void {
  let previousThreads: ReturnType<typeof orchestration>["threads"] | undefined;
  effect(() => {
    if (!orchestrationSync().loaded) return;
    const threads = orchestration().threads;
    if (previousThreads === threads) return;
    previousThreads = threads;
    untracked(() => reconcileWorkbenches(threads));
  });
  let previousOwner = mainThreadId();
  effect(() => {
    const owner = mainThreadId();
    const current = shownTab();
    const changed = owner !== previousOwner;
    previousOwner = owner;
    if (current) {
      const domain = rightDomain();
      if (changed || untracked(activePane) !== "main") untracked(() => activePane.set(domain));
    } else if (untracked(activePane) !== "main") {
      untracked(() => activePane.set("main"));
      setTimeout(() => {
        if (mainThreadId() === owner && activePane() === "main" && !shownTab()) focusPane("main");
      }, 0);
    }
  });
  effect(() => {
    const viewed = readVisibleThreads();
    if (viewed.size === 0) return;
    const state = orchestration();
    const seen = untracked(seenFailures);
    const fresh = [...state.tasks.values()]
      .filter(
        (t) =>
          t.status === "failed" &&
          (viewed.has(t.childThreadId) ||
            (!state.threads.has(t.childThreadId) && !childWasMade(t) && viewed.has(t.requesterThreadId))),
      )
      .map(failureKey)
      .filter((key) => !seen.has(key));
    if (fresh.length > 0) untracked(() => seenFailures.set(new Set([...seen, ...fresh])));
  });
}
