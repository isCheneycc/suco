import { cleanup, computed, effect, ErrorBoundary, type JSX, signal, untracked, View } from "nsh";
import type { Thread } from "@suco/protocol/client";
import { ErrorState } from "../../components/index.ts";
import { t } from "../../platform/i18n.ts";
import { memoryPressure } from "../../platform/memoryMonitor.ts";
import { contentVisible } from "../../platform/visibility.ts";
import { describeFailure } from "../../services/host.ts";
import {
  addProtectedConversations,
  conversationEpoch,
  onConversationInvalidated,
  scheduleConversationPrune,
} from "../../stores/conversations.ts";
import { orchestration } from "../../stores/host.ts";
import { slotIdleScaleForPressure } from "../../stores/memoryGovernor.ts";
import { createRetainedSlotHost } from "../../stores/retainedSlot.ts";
import { HIDDEN_SESSION_RECHECK_MS, isSessionBusy, onSessionBusyChange } from "../../stores/sessionLifecycle.ts";
import { conversationId } from "../../stores/workbench.ts";
import { getWorkbenchTabKind } from "../../stores/workbenchSurfaceState.ts";
import {
  hasHiddenBusyWorkbenchSlot,
  isSharedWorkbenchSlot,
  nextWorkbenchSlotExpiryAt,
  updateWorkbenchSlots,
  WORKBENCH_SLOTS,
  workbenchSlotKey,
  type WorkbenchSlot,
  type WorkbenchSlots,
} from "../../stores/workbenchSlots.ts";
import { shownTabOf, workbenchOf } from "../../stores/workbenchState.ts";
import { activePane, rightDomain } from "../session/panes.ts";
import { pinSecondPress } from "./openFile.ts";
import { tabSpec } from "./registry.ts";
import { WorkbenchTabBar } from "./WorkbenchTabBar.tsx";

const isWorkbenchSlotBusy = (slot: WorkbenchSlot) => {
  const conv = conversationId(slot.tab);
  return conv !== null && isSessionBusy("side", conv);
};

function SurfaceSlotBody(props: { entry: () => WorkbenchSlot; owner: () => Thread }) {
  return tabSpec(untracked(props.entry).tab).render({ tab: () => props.entry().tab, owner: props.owner });
}

function SurfaceErrorFallback(props: {
  error: unknown;
  reset: () => void;
  identity: () => string;
  slotActive: () => boolean;
}) {
  const failedIdentity = untracked(props.identity);
  let wasHidden = !untracked(props.slotActive);
  effect(() => {
    const active = props.slotActive();
    if (props.identity() !== failedIdentity) {
      props.reset();
      return;
    }
    if (!active) {
      wasHidden = true;
    } else if (wasHidden) {
      wasHidden = false;
      props.reset();
    }
  });
  return (
    <View class="flex-1 items-center justify-center bg-background">
      <ErrorState title={t("workbench.surfaceCrashed")} error={describeFailure(props.error)} onRetry={props.reset} />
    </View>
  );
}

export function WorkbenchPanel(props: { thread: Thread; leading?: JSX.Element; below?: JSX.Element }) {
  const parentVisible = contentVisible();
  const slotHost = createRetainedSlotHost();
  const expiryTick = signal(0);
  const pruneTick = signal(0);
  const busyTick = signal(0);
  const pendingPrunedThreads = new Set<string>();
  const residentHiddenConversations = new Set<string>();
  let latestSlots: WorkbenchSlots | undefined;
  let lastEpoch = -1;

  cleanup(addProtectedConversations(() => residentHiddenConversations, "hot"));
  cleanup(() => {
    if (residentHiddenConversations.size > 0) {
      residentHiddenConversations.clear();
      scheduleConversationPrune();
    }
  });
  cleanup(onSessionBusyChange(() => busyTick.set(untracked(busyTick) + 1)));

  cleanup(
    onConversationInvalidated(({ evicted, trimmed }) => {
      if (!latestSlots) return;
      const activeIdx = untracked(parentVisible) ? latestSlots.active : -1;
      const hiddenConvs = new Set<string>();
      for (let i = 0; i < latestSlots.slots.length; i++) {
        if (i === activeIdx) continue;
        const conv = conversationId(latestSlots.slots[i]?.tab);
        if (conv) hiddenConvs.add(conv);
      }
      if (hiddenConvs.size === 0) return;
      let changed = false;
      for (const id of evicted) {
        if (hiddenConvs.has(id) && !pendingPrunedThreads.has(id)) {
          pendingPrunedThreads.add(id);
          changed = true;
        }
      }
      // Step 1.5 skips `hot` slots, so `trimmed` only fires for a mounted hidden slot during an emergency Step 3
      // global byte-budget trim. Non-busy hidden workbench slots unmount immediately to release the frozen pre-trim
      // `rowSource` and native list memory; busy slots stay protected via `retainSlot` until idle so active sends/IME
      // in the paired editor are never disrupted.
      for (const id of trimmed) {
        if (hiddenConvs.has(id) && !pendingPrunedThreads.has(id)) {
          pendingPrunedThreads.add(id);
          changed = true;
        }
      }
      if (changed) pruneTick.set(untracked(pruneTick) + 1);
    }),
  );

  const takeKeys = () => {
    if (untracked(parentVisible)) activePane.set(rightDomain());
  };

  const slots = computed<WorkbenchSlots>((previous) => {
    expiryTick();
    pruneTick();
    busyTick();
    const idleScale = slotIdleScaleForPressure(memoryPressure());
    const visible = parentVisible();
    const owner = props.thread.id;
    const stack = workbenchOf(owner);
    const activeTab = visible ? shownTabOf(owner) : undefined;
    const activeConv = conversationId(activeTab);
    const epoch = conversationEpoch();
    if (epoch !== lastEpoch) {
      lastEpoch = epoch;
      pendingPrunedThreads.clear();
    }
    if (activeConv) pendingPrunedThreads.delete(activeConv);
    const threads = orchestration().threads;
    const openKeys = new Set<string>();
    if (stack?.mode === "workbench") {
      for (const tab of stack.tabs) openKeys.add(workbenchSlotKey(owner, tab));
    }
    const next = updateWorkbenchSlots(
      previous,
      activeTab ? { ownerId: owner, tab: activeTab } : null,
      epoch,
      (slot) => {
        if (!openKeys.has(slot.slotKey)) return false;
        if (!isSharedWorkbenchSlot(slot.slotKey) && slot.ownerId !== owner) return false;
        const conv = conversationId(slot.tab);
        if (conv && (conv === owner || !threads.has(conv))) return false;
        return true;
      },
      {
        now: Date.now(),
        idleScale,
        isBusy: isWorkbenchSlotBusy,
        allowBusyOverflow: true,
        resolvedKind: getWorkbenchTabKind,
        retainSlot: (slot) => {
          const conv = conversationId(slot.tab);
          return !(conv && pendingPrunedThreads.has(conv));
        },
      },
    );
    latestSlots = next;

    // Sync actually resident hidden conversation slots into the `hot` protection set and keep pending
    // invalidation markers ONLY for hidden slots that stayed pinned by `isBusy` (bounded by resident count, R2-S3).
    const nextHiddenConvs = new Set<string>();
    for (let i = 0; i < next.slots.length; i++) {
      if (visible && i === next.active) continue;
      const conv = conversationId(next.slots[i]?.tab);
      if (conv) nextHiddenConvs.add(conv);
    }
    for (const id of pendingPrunedThreads) {
      if (!nextHiddenConvs.has(id)) pendingPrunedThreads.delete(id);
    }
    let shrunk = false;
    for (const id of residentHiddenConversations) {
      if (!nextHiddenConvs.has(id)) {
        residentHiddenConversations.delete(id);
        shrunk = true;
      }
    }
    for (const id of nextHiddenConvs) residentHiddenConversations.add(id);
    if (shrunk) scheduleConversationPrune();

    return next;
  });

  const slotIndices = computed(() =>
    Array.from({ length: Math.max(WORKBENCH_SLOTS, slots().slots.length) }, (_, index) => index),
  );

  effect(() => {
    busyTick();
    expiryTick();
    const idleScale = slotIdleScaleForPressure(memoryPressure());
    const current = slots();
    const deadline = nextWorkbenchSlotExpiryAt(current, {
      idleScale,
      isBusy: isWorkbenchSlotBusy,
      resolvedKind: getWorkbenchTabKind,
      retainSlot: (slot) => {
        const conv = conversationId(slot.tab);
        return !(conv && pendingPrunedThreads.has(conv));
      },
    });
    if (deadline !== null) {
      const delay = Math.max(16, deadline - Date.now() + 16);
      const timer = setTimeout(() => expiryTick.set(untracked(expiryTick) + 1), delay);
      cleanup(() => clearTimeout(timer));
      return;
    }
    if (hasHiddenBusyWorkbenchSlot(current, isWorkbenchSlotBusy)) {
      const timer = setTimeout(() => expiryTick.set(untracked(expiryTick) + 1), HIDDEN_SESSION_RECHECK_MS);
      cleanup(() => clearTimeout(timer));
    }
  });

  return (
    <View
      class="flex-1 bg-background"
      onFocusIn={takeKeys}
      onPressDown={(e) => {
        takeKeys();
        pinSecondPress(e);
      }}
    >
      <WorkbenchTabBar thread={props.thread} leading={props.leading} />
      {props.below}
      <View class="relative flex-1" onLayout={({ bounds }) => slotHost.recordSize(bounds.size)}>
        <Each of={slotIndices()} key={(index) => index}>
          {(index) => {
            const slot = () => slots().slots[index()] ?? null;
            const slotActive = computed(() => parentVisible() && slots().active === index());
            const frame = slotHost.slot();
            return (
              <View class="absolute" accessibilityElementsHidden={!slotActive()} style={frame.style(slotActive())}>
                <contentVisible.Provider value={slotActive}>
                  <Each of={slot() ? [slot()!] : []} key={(s) => `${s.slotKey}\0${s.epoch}`}>
                    {(entry) => (
                      <ErrorBoundary
                        fallback={(error, reset) => (
                          <SurfaceErrorFallback
                            error={error}
                            reset={reset}
                            identity={() => `${entry().ownerId}\0${entry().tab.id}`}
                            slotActive={slotActive}
                          />
                        )}
                      >
                        <SurfaceSlotBody entry={entry} owner={() => props.thread} />
                      </ErrorBoundary>
                    )}
                  </Each>
                </contentVisible.Provider>
              </View>
            );
          }}
        </Each>
      </View>
    </View>
  );
}
