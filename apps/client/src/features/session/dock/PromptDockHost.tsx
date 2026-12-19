// Layer 4 host mounted in ComposerDock: subscribes directly to `orchestration().pendingRequests` (never waits on
// loaded history pages), orders items via `selectThreadAndDelegatedPrompts`, and shows a compact switcher when queue.length > 1.
import { uiText } from "../../../platform/fonts.ts";
import { cleanup, computed, effect, signal, Text, untracked, View } from "nsh";
import type { Task } from "@suco/protocol";
import { PressSurface, IconButton, ProviderIcon, TooltipText } from "../../../components/index.ts";
import { openDelegation } from "../../side/side.ts";
import { prefetchConversation } from "../../../stores/conversations.ts";
import { orchestration, promptSessions } from "../../../stores/host.ts";
import {
  promptTargetKey,
  resolveActiveDockItem,
  resolveComposerPromptHint,
  selectThreadAndDelegatedPrompts,
} from "../../../stores/promptDock.ts";
import type { Pane } from "../panes.ts";
import { renderPromptDock } from "./promptRegistry.tsx";
import { t } from "../../../platform/i18n.ts";

/** Per-(pane, threadId) manually selected dock item id so `PromptDockHost` and `ComposerBox` stay strictly in sync. */
const selectedDockItemByPaneThread = signal<ReadonlyMap<string, string>>(new Map());
const selectionOwners = new Map<string, symbol>();
const selectionKey = (pane: Pane, threadId: string) => `${pane}:${threadId}`;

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

/** Whether `threadId` has ANY pending prompt in Layer 4 (blocking or non-blocking). */
export function hasAnyPromptForThread(threadId: string | null, pane: Pane): boolean {
  if (!threadId) return false;
  return selectThreadAndDelegatedPrompts(orchestration(), threadId, pane).length > 0;
}

/** Soft-yield composer placeholder for the currently selected blocking prompt of `(pane, threadId)`, or `null`. */
export function blockingPromptComposerHint(threadId: string | null, pane: Pane): string | null {
  if (!threadId) return null;
  const queue = selectThreadAndDelegatedPrompts(orchestration(), threadId, pane);
  return resolveComposerPromptHint(queue, selectedDockItemId(pane, threadId), pane);
}

function PromptSource(props: { task: Task; busy: boolean }) {
  const label = () =>
    props.task.number > 0
      ? t("dock.fromTaskNumber", { number: props.task.number, title: props.task.title })
      : t("dock.fromDelegation", { title: props.task.title });
  return (
    <PressSurface
      accessibilityLabel={label()}
      tooltip={<TooltipText text={label()} />}
      onPressDown={() => {
        if (orchestration().threads.has(props.task.childThreadId)) prefetchConversation(props.task.childThreadId);
      }}
      onPress={(event) => openDelegation(props.task, event.modifiers.shift)}
      disabled={props.busy}
      class="group min-w-0 flex-row items-center gap-1.5 px-3 pt-2.5 cursor-pointer"
    >
      <ProviderIcon provider={props.task.target.provider} size={14} />
      <Text class={`line-clamp-1 min-w-0 shrink ${uiText(12)} text-muted-foreground group-hover:text-foreground`}>
        {label()}
      </Text>
    </PressSurface>
  );
}

export function PromptDockHost(props: { threadId: string; pane: Pane; hasOtherDockLayers: boolean }) {
  const queue = computed(() => selectThreadAndDelegatedPrompts(orchestration(), props.threadId, props.pane));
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

  return (
    <If when={activeItem()}>
      {(item) => (
        <View class="gap-1">
          <If when={queue().length > 1}>
            <View class="flex-row items-center justify-between px-1">
              <Text class={`${uiText("xs")} tabular-nums text-muted-foreground`}>
                {t("dock.pendingCounter", { current: activeIndex() + 1, total: queue().length })}
              </Text>
              <View class="flex-row items-center gap-0.5">
                <IconButton
                  icon="chevronLeft"
                  label={t("dock.previousPending")}
                  size="sm"
                  iconSize={12}
                  disabled={submitting()}
                  onPress={() => stepQueue(-1)}
                />
                <IconButton
                  icon="chevronRight"
                  label={t("dock.nextPending")}
                  size="sm"
                  iconSize={12}
                  disabled={submitting()}
                  onPress={() => stepQueue(1)}
                />
              </View>
            </View>
          </If>
          {/* Remount the responder when a restored approval has the same ID but a new target. */}
          <Each of={[item()]} key={promptTargetKey}>
            {(it) => {
              const current = it();
              if (current.source !== "request") return null;
              const source = () => {
                const entry = it();
                return entry.source === "request" ? entry.delegatedBy : undefined;
              };
              const session = promptSessions.get(current.id);
              return (
                <View
                  class="overflow-hidden rounded-[14px] border border-border bg-card"
                  style={{ boxShadow: "0 2px 10px rgba(0, 0, 0, 0.05)" }}
                >
                  <If when={source()}>{(task) => <PromptSource task={task()} busy={session.busy()} />}</If>
                  {renderPromptDock({
                    record: current.record,
                    pane: props.pane,
                    hasOtherDockLayers: props.hasOtherDockLayers,
                  })}
                </View>
              );
            }}
          </Each>
        </View>
      )}
    </If>
  );
}
