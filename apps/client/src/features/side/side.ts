// The side panel's actions: a delegation's child conversation opens in place,
// over the right panel (a drawer in a narrow window), the conversation in the main view staying where it was. Opened
// from a delegation block, a delegated prompt, the delegations Tab and ⌘K; it steps through the Tab's list, goes
// back to it, or fills the main view. What it shows is `sideView` (`stores/ui.ts`); failure read tracking lives in
// `stores/liveStripState.ts` (in memory only).
import { effect, untracked } from "nsh";
import type { Task } from "@suco/protocol";
import { closeSide, showTab } from "../../layouts/panels.ts";
import { childWasMade, delegationOrder } from "../../stores/delegations.ts";
import { orchestration, orchestrationSync } from "../../stores/host.ts";
import { failureKey } from "../../stores/liveStrip.ts";
import { SEEN_SINCE, seenFailures } from "../../stores/liveStripState.ts";
import { stepThrough } from "../../stores/paneRouting.ts";
import { visibleThreadIds } from "../../stores/sidebarActivity.ts";
import { tasksUnder } from "../../stores/sidebarModel.ts";
import { drawers, mainView, openThread, sideMaximized, sideView, windowOpen } from "../../stores/ui.ts";
import { locateTask } from "../delegations/locate.ts";
import { delegationView } from "../delegations/view.ts";
import { taskModelLabel } from "../session/DelegationBlock.tsx";
import { activePane, focusPane } from "../session/panes.ts";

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
export function openDelegation(task: Task): void {
  const state = orchestration();
  const main = mainThreadId();
  if (!state.threads.has(task.childThreadId)) return openRequester(task);
  const here = main !== null && main !== task.childThreadId && tasksUnder(state, main).some((t) => t.id === task.id);
  const owner = here ? main : (state.threads.get(task.requesterThreadId)?.rootThreadId ?? task.requesterThreadId);
  if (owner !== main) openThread(owner);
  else if (drawers().sidebar) drawers.set({ ...drawers(), sidebar: false });
  sideView.set({ kind: "delegation", threadId: task.childThreadId, ownerThreadId: owner });
  // Opened on purpose: the keys go to it, its composer takes the focus once it is there.
  activePane.set("side");
  setTimeout(() => {
    if (untracked(sideView)?.threadId === task.childThreadId) focusPane("side");
  }, 0);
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
  closeSide();
  showTab("delegations");
}

/** The child conversations "上一条 / 下一条" go through, and where the open one is among them. */
export function sideNeighbors(): { previous: Task | null; next: Task | null } {
  const side = sideView();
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

export function toggleSideMaximized(): void {
  const next = !sideMaximized();
  sideMaximized.set(next);
  if (next && sideView() !== null) activePane.set("side");
}

/** "×": closes the side panel; the right panel shows again as it was under it. */
export function dismissSide(): void {
  closeSide();
}

/**
 * Keeps the side panel to what it belongs to, while the app shell renders: it closes when another conversation (or
 * none) shows in the main view or its own is deleted, and the keys and the focus go back to the main conversation
 * when it had them. A failure looked at, in the side panel or the main view, is seen.
 */
export function watchSidePanel(): void {
  effect(() => {
    const side = sideView();
    if (!side || !orchestrationSync().loaded) return;
    if (side.ownerThreadId !== mainThreadId() || !orchestration().threads.has(side.threadId)) {
      untracked(closeSide);
    }
  });
  let hadSide = untracked(sideView) !== null;
  effect(() => {
    const open = sideView() !== null;
    if (hadSide && !open && untracked(activePane) === "side") {
      untracked(() => {
        activePane.set("main");
        // After the side panel's editor went (its blur).
        setTimeout(() => {
          if (untracked(activePane) === "main") focusPane("main");
        }, 0);
      });
    }
    hadSide = open;
  });
  effect(() => {
    const viewed = visibleThreadIds({
      windowOpen: windowOpen(),
      mainView: mainView(),
      sideView: sideView(),
      sideMaximized: sideMaximized(),
    });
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
