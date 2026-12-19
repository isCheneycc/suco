// Reactive bridge for sidebar unread activity (`stores/sidebarActivity.ts`): listens to orchestration events and resets
// from startup so cold-start replay stays silent, while post-bootstrap background completions and failures light up
// sidebar rows until viewed in `mainView` or `visibleConversation`.
import { effect, signal, untracked } from "nsh";
import {
  onOrchestrationEvent,
  onOrchestrationReset,
  orchestration,
  orchestrationPosition,
  orchestrationSync,
} from "../../stores/host.ts";
import {
  applySidebarActivityEvent,
  EMPTY_SIDEBAR_ACTIVITY,
  markThreadsViewed,
  type SidebarActivityState,
  syncSidebarActivityBaseline,
  visibleThreadIds,
} from "../../stores/sidebarActivity.ts";
import { panel, visibleConversation } from "../../stores/workbenchState.ts";
import { mainView, windowOpen } from "../../stores/ui.ts";

export const sidebarActivity = signal<SidebarActivityState>(EMPTY_SIDEBAR_ACTIVITY);

let started = false;

/** Reactive read of the threads actually visible to the user (used by both event handling and view-restore clearing). */
export function readVisibleThreads(): ReadonlySet<string> {
  return visibleThreadIds({
    windowOpen: windowOpen(),
    mainView: mainView(),
    visibleConversation: visibleConversation(),
    mainCovered: panel().coversMain,
  });
}

/** Starts tracking sidebar unread completions and failures once at app launch. */
export function startSidebarActivity(): void {
  if (started) return;
  started = true;

  // Seed baseline if orchestration already caught up before this ran.
  const initialSync = untracked(orchestrationSync);
  if (initialSync.loaded) {
    sidebarActivity.set(syncSidebarActivityBaseline(untracked(sidebarActivity), untracked(orchestration), true));
  }

  onOrchestrationReset(() => {
    sidebarActivity.set(
      syncSidebarActivityBaseline(
        untracked(sidebarActivity),
        untracked(orchestration),
        untracked(orchestrationSync).loaded,
      ),
    );
  });

  onOrchestrationEvent((event) => {
    const state = untracked(orchestration);
    const loaded = untracked(orchestrationSync).loaded;
    const next = applySidebarActivityEvent(untracked(sidebarActivity), event, state, {
      loaded,
      viewedThreads: untracked(readVisibleThreads),
    });
    if (next !== untracked(sidebarActivity)) sidebarActivity.set(next);
  });

  // Handle initial empty subscription (`head === 0`) where `loaded` flips to true without any events or snapshot.
  effect(() => {
    const sync = orchestrationSync();
    if (!sync.loaded) return;
    untracked(() => {
      const current = sidebarActivity();
      if (!current.bootstrapped) {
        sidebarActivity.set(syncSidebarActivityBaseline(current, orchestration(), true));
      }
    });
  });

  // Viewing a thread (including reopening the window or un-maximizing the side panel) clears its unread state.
  effect(() => {
    const viewed = readVisibleThreads();
    if (viewed.size === 0) return;
    untracked(() => {
      const current = sidebarActivity();
      const next = markThreadsViewed(current, viewed, orchestrationPosition());
      if (next !== current) sidebarActivity.set(next);
    });
  });
}
