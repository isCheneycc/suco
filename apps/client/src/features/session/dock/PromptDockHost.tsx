// Layer 4 host mounted inside ComposerDock's shared attached drawer shell: subscribes directly to
// `orchestration().pendingRequests` (never waits on loaded history pages), orders items via
// `selectThreadAndDelegatedPrompts`, manages temporary collapse per `(pane, targetKey)`, and passes inline
// queue navigation when `queue.length > 1`.
import { cleanup, computed, effect, signal, untracked } from "nsh";
import { t } from "../../../platform/i18n.ts";
import {
  deviceCache,
  liveSessions,
  messageQuestionSessions,
  onOrchestrationEvent,
  orchestration,
  orchestrationSync,
  promptSessions,
} from "../../../stores/host.ts";
import {
  collectActiveMessageQuestionTargetKeys,
  selectThreadAndDelegatedMessageQuestions,
} from "../../../stores/messageQuestions.ts";
import {
  isPromptDockCollapsed,
  type PromptDockItem,
  promptTargetKey,
  prunePromptDockCollapsed,
  resolveActiveDockItem,
  resolveComposerPromptHint,
  selectThreadAndDelegatedPrompts,
  shouldYieldSelectionToNewRequest,
  togglePromptDockCollapsed,
} from "../../../stores/promptDock.ts";
import { showToast } from "../../../stores/toast.ts";
import type { Pane } from "../panes.ts";
import { MessageQuestionDock } from "./MessageQuestionDock.tsx";
import { renderPromptDock, type PromptQueueNav } from "./promptRegistry.tsx";

/** Per-(pane, threadId) manually selected dock item id so `PromptDockHost` and `ComposerBox` stay strictly in sync. */
const selectedDockItemByPaneThread = signal<ReadonlyMap<string, string>>(new Map());
/** Per-(pane, targetKey) temporarily collapsed Layer 4 prompts (default expanded; resets for new/renewed revisions). */
const collapsedPrompts = signal<ReadonlySet<string>>(new Set());
const selectionOwners = new Map<string, symbol>();
const selectionKey = (pane: Pane, threadId: string) => `${pane}:${threadId}`;

deviceCache.onClear(() => {
  selectedDockItemByPaneThread.set(new Map());
  collapsedPrompts.set(new Set());
});

onOrchestrationEvent((event) => {
  if (event.type !== "queue.removed" || event.payload.reason !== "steer_rejected") return;
  const sync = untracked(orchestrationSync);
  if (!sync.caughtUp || (sync.head !== null && event.sequence <= sync.head)) return;
  showToast(t("dock.messageQuestionSteerRejected"), { tone: "error" });
});

function dockQueueFor(threadId: string, pane: Pane): PromptDockItem[] {
  const state = orchestration();
  const ephemeral = selectThreadAndDelegatedMessageQuestions(
    state,
    threadId,
    pane,
    liveSessions(),
    messageQuestionSessions.snapshot(),
  );
  return selectThreadAndDelegatedPrompts(state, threadId, pane, ephemeral);
}

function selectedDockItemId(pane: Pane, threadId: string): string | null {
  return selectedDockItemByPaneThread().get(selectionKey(pane, threadId)) ?? null;
}

function setSelectedDockItemId(pane: Pane, threadId: string, id: string | null): void {
  const key = selectionKey(pane, threadId);
  const prev = untracked(selectedDockItemByPaneThread);
  if (id === null) {
    if (!prev.has(key)) return;
    const next = new Map(prev);
    next.delete(key);
    selectedDockItemByPaneThread.set(next);
    return;
  }
  if (prev.get(key) === id) return;
  const next = new Map(prev);
  next.set(key, id);
  selectedDockItemByPaneThread.set(next);
}

/** Whether `threadId` currently has a pending blocking prompt in Layer 4 (drives ComposerBox yield & ChecklistDock fold). */
export function hasBlockingPromptForThread(threadId: string | null, pane: Pane): boolean {
  if (!threadId) return false;
  return selectThreadAndDelegatedPrompts(orchestration(), threadId, pane).some((item) => item.blocking);
}

/** Whether `threadId` has ANY pending prompt in Layer 4 (blocking, non-blocking, or ephemeral). */
export function hasAnyPromptForThread(threadId: string | null, pane: Pane): boolean {
  if (!threadId) return false;
  return dockQueueFor(threadId, pane).length > 0;
}

/** Soft-yield composer placeholder for the currently selected blocking prompt of `(pane, threadId)`, or `null`. */
export function blockingPromptComposerHint(threadId: string | null, pane: Pane): string | null {
  if (!threadId) return null;
  const queue = selectThreadAndDelegatedPrompts(orchestration(), threadId, pane);
  return resolveComposerPromptHint(queue, selectedDockItemId(pane, threadId), pane);
}

export function PromptDockHost(props: { threadId: string; pane: Pane; hasOtherDockLayers: boolean }) {
  const queue = computed(() => dockQueueFor(props.threadId, props.pane));
  const active = computed(() => resolveActiveDockItem(queue(), selectedDockItemId(props.pane, props.threadId)));
  const activeIndex = () => active().index;
  const activeItem = () => active().item;

  effect(() => {
    const pane = props.pane;
    const threadId = props.threadId;
    const key = selectionKey(pane, threadId);
    const owner = Symbol(key);
    selectionOwners.set(key, owner);
    cleanup(() => {
      if (selectionOwners.get(key) !== owner) return;
      selectionOwners.delete(key);
      setSelectedDockItemId(pane, threadId, null);
    });
  });

  // Yield manual ephemeral selection whenever a new higher-priority RuntimeRequest arrives (preserving drafts).
  let prevThreadId: string | null = null;
  let prevQueue: readonly PromptDockItem[] = [];
  effect(() => {
    const threadId = props.threadId;
    const nextQueue = queue();
    const prev = prevThreadId === threadId ? prevQueue : [];
    prevThreadId = threadId;
    prevQueue = nextQueue;
    untracked(() => {
      const selected = selectedDockItemId(props.pane, threadId);
      if (shouldYieldSelectionToNewRequest(prev, nextQueue, selected)) {
        setSelectedDockItemId(props.pane, threadId, null);
      }
    });
  });

  // Drop collapse markers for requests and ephemeral message questions that are no longer active.
  effect(() => {
    const pending = orchestration().pendingRequests;
    const live = liveSessions();
    untracked(() => {
      const prev = collapsedPrompts();
      const next = prunePromptDockCollapsed(prev, pending, collectActiveMessageQuestionTargetKeys(live));
      if (next !== prev) collapsedPrompts.set(next);
    });
  });

  const submitting = () => {
    const item = activeItem();
    return item?.source === "request" && promptSessions.get(item.id).busy();
  };
  const stepQueue = (delta: number) => {
    const list = queue();
    if (list.length <= 1) return;
    const next = (activeIndex() + delta + list.length) % list.length;
    setSelectedDockItemId(props.pane, props.threadId, list[next]?.id ?? null);
  };

  const queueNav: PromptQueueNav = {
    current: () => activeIndex() + 1,
    total: () => queue().length,
    disabled: submitting,
    onPrev: () => stepQueue(-1),
    onNext: () => stepQueue(1),
  };

  return (
    <If when={activeItem()}>
      {(item) => (
        /* Remount the responder when a restored approval has the same ID but a new target. */
        <Each of={[item()]} key={promptTargetKey}>
          {(it) => {
            const current = it();
            const source = () => it().delegatedBy;
            const collapsed = () => isPromptDockCollapsed(collapsedPrompts(), props.pane, it());
            const toggleCollapse = () =>
              collapsedPrompts.set(togglePromptDockCollapsed(collapsedPrompts(), props.pane, untracked(it)));
            if (current.source === "ephemeral") {
              return (
                <MessageQuestionDock
                  item={() => {
                    const entry = it();
                    return entry.source === "ephemeral" ? entry : current;
                  }}
                  pane={props.pane}
                  hasOtherDockLayers={() => props.hasOtherDockLayers}
                  source={source}
                  collapsed={collapsed}
                  onToggleCollapse={toggleCollapse}
                  queueNav={queueNav}
                />
              );
            }
            return renderPromptDock({
              record: current.record,
              pane: props.pane,
              hasOtherDockLayers: () => props.hasOtherDockLayers,
              source,
              collapsed,
              onToggleCollapse: toggleCollapse,
              queueNav,
            });
          }}
        </Each>
      )}
    </If>
  );
}
