// NSH bridge. Selection follows the main view synchronously, including before effects run on an owner change.
import { computed, signal, untracked, windowSize } from "nsh";
import { addProtectedConversations, scheduleConversationPrune } from "./conversations.ts";
import { deviceCache } from "./host.ts";
import { notifyTabClosed } from "./memoryGovernor.ts";
import { workbenchLayout } from "./workbenchLayout.ts";
import { layout, layoutForSession, mainView, SIDEBAR_DRAWER_BELOW, updateSessionLayout } from "./ui.ts";
import {
  conversationId,
  createWorkbench,
  pruneWorkbench,
  revealActiveFile,
  visibleTab,
  type Workbench,
} from "./workbench.ts";

const stacks = signal<ReadonlyMap<string, Workbench>>(new Map());
export const ownerId = computed(() => {
  const view = mainView();
  return view.kind === "thread" ? view.threadId : null;
});
export const workbenchOf = (id: string | null) => (id === null ? null : (stacks().get(id) ?? null));
export const shownTabOf = (id: string | null) => visibleTab(workbenchOf(id));
export const workbench = computed(() => workbenchOf(ownerId()));
export const shownTab = computed(() => shownTabOf(ownerId()));
function panelFor(owner: string | null, stack: Workbench | null) {
  const l = layoutForSession(owner);
  const w = windowSize().width;
  const sidebarW = l.sidebarOpen && w >= SIDEBAR_DRAWER_BELOW ? l.sidebarWidth : 0;
  return workbenchLayout(stack, w, sidebarW, l.rightOpen, l.rightWidth);
}
export const panel = computed(() => panelFor(ownerId(), workbench()));

export const visibleConversation = computed(() => {
  const tab = shownTab();
  const threadId = conversationId(tab);
  const ownerThreadId = ownerId();
  if (!threadId || !ownerThreadId) return null;
  const kind = tab?.kind === "side" ? "side" : "delegation";
  return { kind, threadId, ownerThreadId } as const;
});

export function updateWorkbench(update: (s: Workbench) => Workbench, owner = untracked(ownerId)) {
  if (owner === null) return;
  const all = untracked(stacks);
  const previous = all.get(owner) ?? createWorkbench(owner);
  const next = update(previous);
  if (previous !== next) {
    const remainingIds = new Set(next.tabs.map((tab) => tab.id));
    for (const tab of previous.tabs) {
      if (!remainingIds.has(tab.id)) {
        notifyTabClosed(owner, tab.id);
      }
    }
    stacks.set(new Map(all).set(owner, revealActiveFile(previous, next)));
    if (
      previous.activeTabId !== next.activeTabId ||
      (previous.mode === "workbench") !== (next.mode === "workbench") ||
      remainingIds.size < previous.tabs.length
    ) {
      scheduleConversationPrune();
    }
  }
}

export function reconcileWorkbenches(threads: ReadonlyMap<string, unknown>) {
  const all = untracked(stacks);
  const overviewDefault = untracked(layout).rightOpen;
  const next = new Map(all);
  let changed = false;
  for (const [owner, s] of all) {
    if (!threads.has(owner)) {
      for (const tab of s.tabs) notifyTabClosed(owner, tab.id);
      next.delete(owner);
      changed = true;
      continue;
    }
    const pruned = pruneWorkbench(s, (id) => threads.has(id), overviewDefault);
    if (pruned !== s) {
      const remainingIds = new Set(pruned.tabs.map((tab) => tab.id));
      for (const tab of s.tabs) {
        if (!remainingIds.has(tab.id)) {
          notifyTabClosed(owner, tab.id);
        }
      }
      next.set(owner, revealActiveFile(s, pruned));
      changed = true;
    }
  }
  if (changed) {
    stacks.set(next);
    scheduleConversationPrune();
  }
}

// Keep selected conversations resident. Only panes actually reading the shared tail pin its full range.
// Hidden warm workbench conversation slots are registered as `hot` directly by `WorkbenchPanel` only while resident.
addProtectedConversations(() => {
  const ids: string[] = [];
  const main = untracked(ownerId);
  if (main !== null) ids.push(main);
  const visible = untracked(visibleConversation);
  if (visible) ids.push(visible.threadId);
  return ids;
}, "hot");

export function recordRightPanelResize(owner: string, size: number) {
  const current = untracked(panel);
  if (!current.docked || current.maximized || !Number.isFinite(size) || size === current.width) return;
  if (current.htmlPreview) {
    updateWorkbench((s) => ({ ...s, htmlWidth: size }), owner);
  } else {
    updateSessionLayout(owner, { rightWidth: size });
  }
}

export function sameWorkbenchFrame(targetThreadId: string): boolean {
  const current = untracked(panel);
  const target = untracked(() => panelFor(targetThreadId, workbenchOf(targetThreadId)));
  return (
    current.docked === target.docked &&
    (!current.docked || current.maximized || current.width === target.width) &&
    current.maximized === target.maximized &&
    current.expanded === target.expanded &&
    current.dockedOverview === target.dockedOverview
  );
}

deviceCache.onClear(() => {
  stacks.set(new Map());
});
