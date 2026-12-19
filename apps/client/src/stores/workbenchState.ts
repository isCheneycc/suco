// NSH bridge. Selection follows the main view synchronously, including before effects run on an owner change.
import { computed, signal, untracked, windowSize } from "nsh";
import { addProtectedConversations } from "./conversations.ts";
import { deviceCache } from "./host.ts";
import { workbenchLayout } from "./workbenchLayout.ts";
import { layout, mainView, SIDEBAR_DRAWER_BELOW } from "./ui.ts";
import {
  activeTab,
  conversationId,
  createWorkbench,
  pruneWorkbench,
  revealActiveFile,
  type Workbench,
} from "./workbench.ts";

const stacks = signal<ReadonlyMap<string, Workbench>>(new Map());
export const ownerId = computed(() => {
  const view = mainView();
  return view.kind === "thread" ? view.threadId : null;
});
export const workbenchOf = (id: string | null) => (id === null ? null : (stacks().get(id) ?? null));
export const shownTabOf = (id: string | null) => {
  const s = workbenchOf(id);
  return s?.open ? activeTab(s) : undefined;
};
export const workbench = computed(() => workbenchOf(ownerId()));
export const shownTab = computed(() => shownTabOf(ownerId()));
export const panel = computed(() => {
  const l = layout();
  return workbenchLayout(
    workbench(),
    windowSize().width,
    l.sidebarOpen && windowSize().width >= SIDEBAR_DRAWER_BELOW ? l.sidebarWidth : 0,
    l.rightOpen,
    l.rightWidth,
  );
});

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
  if (previous !== next) stacks.set(new Map(all).set(owner, revealActiveFile(previous, next)));
}

export function reconcileWorkbenches(threads: ReadonlyMap<string, unknown>) {
  const all = untracked(stacks);
  const next = new Map(all);
  let changed = false;
  for (const [owner, s] of all) {
    if (!threads.has(owner)) {
      next.delete(owner);
      changed = true;
      continue;
    }
    const pruned = pruneWorkbench(s, (id) => threads.has(id));
    if (pruned !== s) {
      next.set(owner, revealActiveFile(s, pruned));
      changed = true;
    }
  }
  if (changed) stacks.set(next);
}

// Protect the main view conversation and any open side chat / delegation conversation tabs from LRU eviction.
addProtectedConversations(() => {
  const ids: string[] = [];
  const main = untracked(ownerId);
  if (main !== null) ids.push(main);
  const visible = untracked(visibleConversation);
  if (visible) ids.push(visible.threadId);
  const current = untracked(workbench);
  if (current?.open) {
    for (const tab of current.tabs) {
      const id = conversationId(tab);
      if (id) ids.push(id);
    }
  }
  return ids;
});

export function sameWorkbenchFrame(targetThreadId: string): boolean {
  const l = untracked(layout);
  const w = untracked(windowSize).width;
  const sidebarW = l.sidebarOpen && w >= SIDEBAR_DRAWER_BELOW ? l.sidebarWidth : 0;
  const current = untracked(panel);
  const targetStack = untracked(stacks).get(targetThreadId) ?? null;
  const target = workbenchLayout(targetStack, w, sidebarW, l.rightOpen, l.rightWidth);
  return (
    current.docked === target.docked &&
    current.maximized === target.maximized &&
    current.expanded === target.expanded &&
    current.dockedOverview === target.dockedOverview
  );
}

deviceCache.onClear(() => stacks.set(new Map()));
