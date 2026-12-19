import { computed, type JSX, untracked, View } from "nsh";
import type { Thread } from "@suco/protocol";
import { contentVisible } from "../../platform/visibility.ts";
import { conversationEpoch } from "../../stores/conversations.ts";
import { orchestration } from "../../stores/host.ts";
import { createRetainedSlotHost } from "../../stores/retainedSlot.ts";
import { conversationId } from "../../stores/workbench.ts";
import {
  isSharedWorkbenchSlot,
  updateWorkbenchSlots,
  WORKBENCH_SLOTS,
  workbenchSlotKey,
  type WorkbenchSlots,
} from "../../stores/workbenchSlots.ts";
import { shownTabOf, workbenchOf } from "../../stores/workbenchState.ts";
import { activePane, rightDomain } from "../session/panes.ts";
import { pinSecondPress } from "./openFile.ts";
import { tabSpec } from "./registry.ts";
import { WorkbenchTabBar } from "./WorkbenchTabBar.tsx";

const SLOT_INDICES = Array.from({ length: WORKBENCH_SLOTS }, (_, index) => index);

export function WorkbenchPanel(props: { thread: Thread; leading?: JSX.Element; below?: JSX.Element }) {
  const parentVisible = contentVisible();
  const slotHost = createRetainedSlotHost();
  const takeKeys = () => {
    if (untracked(parentVisible)) activePane.set(rightDomain());
  };
  const slots = computed<WorkbenchSlots>((previous) => {
    const owner = props.thread.id;
    const stack = workbenchOf(owner);
    const activeTab = shownTabOf(owner);
    const threads = orchestration().threads;
    const openKeys = new Set<string>();
    if (stack?.open) {
      for (const tab of stack.tabs) openKeys.add(workbenchSlotKey(owner, tab));
    }
    return updateWorkbenchSlots(
      previous,
      activeTab ? { ownerId: owner, tab: activeTab } : null,
      conversationEpoch(),
      (slot) => {
        if (!openKeys.has(slot.slotKey)) return false;
        if (!isSharedWorkbenchSlot(slot.slotKey) && slot.ownerId !== owner) return false;
        const conv = conversationId(slot.tab);
        if (conv && (conv === owner || !threads.has(conv))) return false;
        return true;
      },
    );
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
        <Each of={SLOT_INDICES}>
          {(index) => {
            const slot = () => slots().slots[index()] ?? null;
            const slotActive = computed(() => parentVisible() && slots().active === index());
            const frame = slotHost.slot();
            return (
              <View class="absolute" accessibilityElementsHidden={!slotActive()} style={frame.style(slotActive())}>
                <contentVisible.Provider value={slotActive}>
                  <Each of={slot() ? [slot()!] : []} key={(s) => `${s.slotKey}\0${s.epoch}`}>
                    {(entry) =>
                      tabSpec(untracked(entry).tab).render({ tab: () => entry().tab, owner: () => props.thread })
                    }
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
