// A conversation: top bar with the title and the side-panel tools (on the docked overview's own bar while
// that is the right column), the message stream, the composer.
import { uiText } from "../../platform/fonts.ts";
import { cleanup, computed, effect, signal, Text, untracked, View, type ViewRef } from "nsh";
import type { Thread } from "@suco/protocol/client";
import { Button as BaseButton } from "nsh/base";
import { Button, Icon, IconButton, SURFACE } from "../../components/index.ts";
import { orchestration } from "../../stores/host.ts";
import { conversationWidthClass, openThread } from "../../stores/ui.ts";
import { unarchiveThread } from "../threads/actions.ts";
import { canPromoteThread, PromoteToggle } from "../threads/PromoteToggle.tsx";
import { untitledSession } from "../../stores/sidebarModel.ts";
import { DelegationsTool } from "../delegations/DelegationsPanel.tsx";
import { t } from "../../platform/i18n.ts";
import { ConflictDot } from "../changes/ConflictNotice.tsx";
import { floatingOverviewThreadId } from "../../stores/workbenchLayout.ts";
import { PendingRequests, QuickOpen } from "../workbench/WorkbenchTools.tsx";
import { shownTab, visibleConversation } from "../../stores/workbenchState.ts";
import { withShortcut } from "../../platform/shortcuts.ts";
import {
  dockedOverviewOnly,
  overviewFloatingShown,
  overviewPinnedThreadId,
  pressOverview,
  showTab,
  panel,
  restoreWorkbench,
} from "../../layouts/panels.ts";
import { interruptTurn } from "./actions.ts";
import { createSendFlightScope, sendFlightScope, SendFlightOverlay } from "./SendFlightOverlay.tsx";
import { Composer } from "./Composer.tsx";
import { conversations, conversationEpoch, onConversationInvalidated } from "../../stores/conversations.ts";
import { HIDDEN_SESSION_RECHECK_MS, isSessionBusy, onSessionBusyChange } from "../../stores/sessionLifecycle.ts";
import {
  hasHiddenBusyMainSlot,
  mainListRetentionPolicy,
  mainLists,
  MAIN_LIST_SLOTS,
  nextMainSlotExpiryAt,
  type MainLists,
} from "../../stores/threadSwitch.ts";
import { createRetainedSlotHost } from "../../stores/retainedSlot.ts";
import { memoryPressure } from "../../platform/memoryMonitor.ts";
import { contentVisible } from "../../platform/visibility.ts";
import { MessageList } from "./MessageList.tsx";
import type { Pane } from "./panes.ts";

export function SessionTools(props: { thread: Thread }) {
  return (
    <View
      desktop={{ windowDrag: false }}
      class="flex-row items-center gap-0.5"
      role="toolbar"
      accessibilityLabel={t("sessionView.sidebarToolbarA11y")}
    >
      <PendingRequests thread={props.thread} />
      <If when={!panel().expanded}>
        <QuickOpen thread={props.thread} />
      </If>
      <DelegationsTool
        threadId={props.thread.id}
        selected={shownTab()?.kind === "delegations"}
        onPress={() => showTab("delegations")}
      />
      <View>
        <IconButton
          icon="list"
          label={t("overview.title")}
          tooltip={!overviewFloatingShown()}
          tooltipPlacement="bottom"
          tooltipAlign="end"
          selected={dockedOverviewOnly() || overviewFloatingShown()}
          onPress={pressOverview}
        />
        <ConflictDot
          threadId={floatingOverviewThreadId(props.thread.id, visibleConversation(), overviewPinnedThreadId(), (id) =>
            orchestration().threads.has(id),
          )}
        />
      </View>
      <If when={panel().restore}>
        <IconButton
          icon="rightPanel"
          label={t("sessionView.expandRightPanel")}
          tooltip={
            dockedOverviewOnly() || overviewFloatingShown()
              ? true
              : withShortcut(t("sessionView.expandRightPanel"), "rightPanel")
          }
          tooltipPlacement="bottom"
          tooltipAlign="end"
          onPress={restoreWorkbench}
        />
      </If>
    </View>
  );
}

export function SessionTopBar(props: {
  thread: Thread;
  /** The right panel's tools show here (not while the docked overview's bar has them). */
  tools: boolean;
  leading?: import("nsh").JSX.Element;
}) {
  return (
    <View desktop={{ windowDrag: true }} class="h-12 flex-row items-center gap-2 border-b border-border px-3">
      {props.leading}
      <SessionTitle thread={props.thread} />
      {/* A delegation opened on its own: a small icon, so the top bar stays compact. */}
      <PromoteToggle threadId={props.thread.id} tooltipPlacement="bottom" tooltipAlign="end" />
      <If when={props.tools && canPromoteThread(props.thread)}>
        <View class="h-3.5 w-px bg-border" />
      </If>
      <If when={props.tools}>
        <SessionTools thread={props.thread} />
      </If>
    </View>
  );
}

/**
 * Strictly single-line top-bar title: a child thread shows a compact clickable parent breadcrumb (`父会话 › 子会话`)
 * inline so the bar never stacks onto two lines.
 */
function SessionTitle(props: { thread: Thread }) {
  const parent = () => {
    const id = props.thread.parentThreadId;
    return id ? orchestration().threads.get(id) : undefined;
  };
  const title = () => props.thread.title || untitledSession();
  return (
    <If
      when={parent()}
      else={<Text class={`min-w-0 flex-1 line-clamp-1 ${uiText(15, 500)} text-foreground`}>{title()}</Text>}
    >
      {(p) => (
        <View class="min-w-0 flex-1 flex-row items-center gap-1">
          <BaseButton
            accessibilityLabel={t("sessionView.backToParent", { title: p().title || untitledSession() })}
            onPress={() => openThread(p().id)}
            class="group -ml-1.5 min-w-0 max-w-[38%] shrink rounded-md corner-squircle px-1.5 py-1 hover:bg-accent"
          >
            <Text class={`line-clamp-1 ${uiText(14)} text-muted-foreground group-hover:text-foreground`}>
              {p().title || untitledSession()}
            </Text>
          </BaseButton>
          <Icon name="chevronRight" size={12} class="shrink-0 text-faint" />
          <Text class={`min-w-0 flex-1 line-clamp-1 ${uiText(15, 500)} text-foreground`}>{title()}</Text>
        </View>
      )}
    </If>
  );
}

const MAIN_SLOT_INDICES = Array.from({ length: MAIN_LIST_SLOTS }, (_, index) => index);
// Main message lists are rebuildable and hard-capped at `MAIN_LIST_SLOTS` (no busy overflow): `isMainSlotBusy` defers
// idle-TTL eviction and prefers evicting non-busy lists when full, while full capacity or conversation budget pruning
// may still unmount a hidden list; in-flight sends, drafts, and IME are protected independently by `Composer`.
const isMainSlotBusy = (id: string) => isSessionBusy("main", id);

function MainMessages(props: { thread: Thread }) {
  const parentVisible = contentVisible();
  const slotHost = createRetainedSlotHost();
  const expiryTick = signal(0);
  const pruneTick = signal(0);
  const busyTick = signal(0);
  const pendingPrunedHidden = new Set<string>();
  let latestLists: MainLists | undefined;

  cleanup(onSessionBusyChange(() => busyTick.set(untracked(busyTick) + 1)));

  cleanup(
    onConversationInvalidated(({ evicted, trimmed }) => {
      if (!latestLists) return;
      const activeIdx = untracked(parentVisible) ? latestLists.active : -1;
      const hiddenIds = new Set<string>();
      for (let i = 0; i < latestLists.slots.length; i++) {
        if (i === activeIdx) continue;
        const entry = latestLists.slots[i];
        if (entry) hiddenIds.add(entry.id);
      }
      if (hiddenIds.size === 0) return;
      let changed = false;
      for (const id of evicted) {
        if (hiddenIds.has(id) && !pendingPrunedHidden.has(id)) {
          pendingPrunedHidden.add(id);
          changed = true;
        }
      }
      // Step 1.5 skips `hot` slots, so `trimmed` only fires for a mounted hidden slot during an emergency Step 3
      // global byte-budget trim. Unmount it immediately to release the frozen pre-trim `rowSource` and native list
      // memory, letting the next open cold-mount cleanly at the bottom of the trimmed tail.
      for (const id of trimmed) {
        if (hiddenIds.has(id) && !pendingPrunedHidden.has(id)) {
          pendingPrunedHidden.add(id);
          changed = true;
        }
      }
      if (changed) pruneTick.set(untracked(pruneTick) + 1);
    }),
  );

  const lists = computed<MainLists>((previous) => {
    expiryTick();
    pruneTick();
    busyTick();
    const policy = mainListRetentionPolicy(memoryPressure());
    const visible = parentVisible();
    const current = props.thread;
    const epoch = conversationEpoch();
    const prunedNow = pendingPrunedHidden.size > 0 ? new Set(pendingPrunedHidden) : null;
    pendingPrunedHidden.clear();
    if (visible) prunedNow?.delete(current.id);
    const next = mainLists(
      previous,
      visible ? current : null,
      epoch,
      (id, createdAt) =>
        !(prunedNow?.has(id) ?? false) &&
        orchestration().threads.get(id)?.createdAt === createdAt &&
        conversations().has(id),
      {
        capacity: MAIN_LIST_SLOTS,
        idleMs: policy.idleMs,
        maxHidden: policy.maxHidden,
        now: Date.now(),
        isBusy: isMainSlotBusy,
      },
    );
    latestLists = next;
    return next;
  });

  effect(() => {
    busyTick();
    expiryTick();
    const policy = mainListRetentionPolicy(memoryPressure());
    const current = lists();
    const deadline = nextMainSlotExpiryAt(current, {
      idleMs: policy.idleMs,
      isBusy: isMainSlotBusy,
    });
    if (deadline !== null) {
      const delay = Math.max(16, deadline - Date.now() + 16);
      const timer = setTimeout(() => expiryTick.set(untracked(expiryTick) + 1), delay);
      cleanup(() => clearTimeout(timer));
      return;
    }
    if (hasHiddenBusyMainSlot(current, isMainSlotBusy)) {
      const timer = setTimeout(() => expiryTick.set(untracked(expiryTick) + 1), HIDDEN_SESSION_RECHECK_MS);
      cleanup(() => clearTimeout(timer));
    }
  });

  return (
    <View class="relative flex-1" onLayout={({ bounds }) => slotHost.recordSize(bounds.size)}>
      <Each of={MAIN_SLOT_INDICES}>
        {(index) => {
          const active = computed(() => parentVisible() && lists().active === index());
          const slot = () => lists().slots[index()];
          const frame = slotHost.slot();
          return (
            <View class="absolute" accessibilityElementsHidden={!active()} style={frame.style(active())}>
              <contentVisible.Provider value={active}>
                <Each of={slot() ? [slot()!] : []} key={(s) => `${s.id}\0${s.createdAt}\0${s.epoch}`}>
                  {(entry) => <MessageList threadId={entry().id} pane="main" />}
                </Each>
              </contentVisible.Provider>
            </View>
          );
        }}
      </Each>
    </View>
  );
}

function ArchivedSessionBar(props: { thread: Thread }) {
  const restoringId = signal<string | null>(null);
  const running = () => orchestration().activeTurns.has(props.thread.id);
  return (
    <View class={`mx-auto w-full ${conversationWidthClass()} px-6 pb-4`}>
      <View
        class={`flex-row items-center gap-3 ${SURFACE.card} border border-border bg-secondary/45 px-3.5 py-2.5 dark:bg-card/70`}
      >
        <Icon name="archive" size={16} class="shrink-0 text-muted-foreground" />
        <Text class={`min-w-0 flex-1 ${uiText("sm")} text-muted-foreground`}>{t("threads.archivedBanner")}</Text>
        <If when={running()}>
          <Button
            label={t("composer.stop")}
            variant="secondary"
            size="sm"
            onPress={() => void interruptTurn(props.thread.id)}
          />
        </If>
        <If when={props.thread.origin !== "side"}>
          <Button
            label={t("threads.restore")}
            icon="undo"
            variant="secondary"
            size="sm"
            busy={restoringId() === props.thread.id}
            onPress={() => {
              const target = props.thread;
              restoringId.set(target.id);
              void unarchiveThread(target).finally(() => {
                if (untracked(restoringId) === target.id) restoringId.set(null);
              });
            }}
          />
        </If>
      </View>
    </View>
  );
}

/**
 * The message stream and the composer, in the main view or the side panel (`pane`): each keeps its own find bar,
 * editor and keys.
 */
export function SessionBody(props: { thread: Thread; pane?: Pane }) {
  const pane = () => props.pane ?? "main";
  let sessionBodyRef: ViewRef | undefined;
  const scope = createSendFlightScope(() => sessionBodyRef);
  return (
    <sendFlightScope.Provider value={scope}>
      <View
        class="relative flex-1"
        ref={(node) => {
          sessionBodyRef = node;
        }}
        onLayout={({ bounds }) => scope.onContainerLayout(bounds.size)}
      >
        <If
          when={pane() === "main"}
          else={<Each of={[props.thread.id]}>{(id) => <MessageList threadId={id()} pane="side" />}</Each>}
        >
          <MainMessages thread={props.thread} />
        </If>
        <If when={props.thread.archivedAt === null} else={<ArchivedSessionBar thread={props.thread} />}>
          <Composer thread={props.thread} pane={pane()} />
        </If>
        <SendFlightOverlay threadId={props.thread.id} />
      </View>
    </sendFlightScope.Provider>
  );
}
