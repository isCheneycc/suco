// Decoupled 4-layer dock mounted directly above ComposerBox:
// 1. ambient (`GoalBar`, borderless above the shell)
// -> shared attached drawer shell (inset flush on ComposerBox top edge):
//    2. progress (`ChecklistDock`, default expanded in both panes)
//    3. alert (`StopNoticeBar`)
//    4. prompt (`PromptDockHost`, all Layer 4 cards default expanded & collapsible).
import { cleanup, computed, effect, type JSX, signal, untracked, View } from "nsh";
import type { Thread } from "@suco/protocol";
import {
  applyBlockingOverlayTransition,
  checklistDockKey,
  isChecklistDockOpen,
  resolveComposerDock,
  toggleChecklistDockCollapsed,
  type ChecklistCollapseReason,
} from "../../../stores/composerDock.ts";
import { deviceCache, liveSessions, orchestration } from "../../../stores/host.ts";
import { contentVisible } from "../../../platform/visibility.ts";
import type { Pane } from "../panes.ts";
import { ChecklistDock } from "./ChecklistDock.tsx";
import { GoalBar } from "./GoalBar.tsx";
import { hasAnyPromptForThread, hasBlockingPromptForThread, PromptDockHost } from "./PromptDockHost.tsx";
import { StopNoticeBar } from "./StopNoticeBar.tsx";

/** Per-(pane, turnId) checklist collapse state (default expanded across main & side panes). */
const collapsedChecklists = signal<ReadonlyMap<string, ChecklistCollapseReason>>(new Map());
/** Per-(pane, turnId) last observed blocking-overlay state for accurate rising/falling edge transitions across thread switches. */
const blockingOverlayByKey = new Map<string, boolean>();

deviceCache.onClear(() => {
  collapsedChecklists.set(new Map());
  blockingOverlayByKey.clear();
});

export function ComposerDock(props: {
  thread: Thread | null;
  pane: Pane;
  /** Optional custom override for Layer 4 (`prompt`); defaults to `PromptDockHost` for the thread. */
  prompt?: () => JSX.Element | null;
}) {
  const visible = contentVisible();
  const now = signal(Date.now());
  // Only run a 1-second timer while visible and an active turn is waiting for stop confirmation.
  effect(() => {
    if (!visible()) return;
    const thread = props.thread;
    const turn = thread ? orchestration().activeTurns.get(thread.id) : undefined;
    if (turn?.interruptRequestedAt == null) return;
    now.set(Date.now());
    const timer = setInterval(() => now.set(Date.now()), 1000);
    cleanup(() => clearInterval(timer));
  });

  const customPrompt = computed(() => props.prompt?.() ?? null);
  const hasPrompt = computed(
    () => customPrompt() !== null || hasAnyPromptForThread(props.thread?.id ?? null, props.pane),
  );
  const hasBlockingPrompt = computed(
    () => customPrompt() !== null || hasBlockingPromptForThread(props.thread?.id ?? null, props.pane),
  );
  const slots = computed(() => {
    const thread = props.thread;
    return resolveComposerDock({
      thread,
      activeTurn: thread ? orchestration().activeTurns.get(thread.id) : undefined,
      liveSession: thread ? liveSessions().get(thread.id) : undefined,
      now: now(),
      hasPrompt: hasPrompt(),
      hasBlockingPrompt: hasBlockingPrompt(),
    });
  });

  // Auto-collapse an expanded checklist drawer on the rising edge of a blocking overlay (`alert` or blocking `prompt`),
  // and restore an auto-collapsed drawer on the falling edge (preserving manual collapses and manual re-expansions).
  effect(() => {
    const current = slots();
    const isBlocking = current.hasBlockingOverlay;
    const key = current.progress ? checklistDockKey(props.pane, current.progress.turnId) : null;
    if (!key) return;
    const wasBlocking = blockingOverlayByKey.get(key) ?? false;
    if (wasBlocking !== isBlocking) {
      untracked(() => {
        const prev = collapsedChecklists();
        const next = applyBlockingOverlayTransition(prev, key, wasBlocking, isBlocking);
        if (next !== prev) collapsedChecklists.set(next);
      });
      blockingOverlayByKey.set(key, isBlocking);
    }
  });

  const hasOtherDockLayers = () => {
    const s = slots();
    return s.ambient !== null || s.progress !== null || s.alert !== null;
  };

  const hasAttachedShell = () => {
    const s = slots();
    return s.progress !== null || s.alert !== null || s.prompt;
  };

  const hasElevatedLayer = () => {
    const s = slots();
    return s.alert !== null || s.prompt;
  };

  return (
    <Each of={visible() && slots().hasAny && props.thread ? [props.thread] : []} key={(thread) => thread.id}>
      {(thread) => (
        <View>
          <If when={slots().ambient}>
            {(goal) => (
              <View class={hasAttachedShell() ? "pb-1" : "pb-1.5"}>
                <GoalBar thread={thread()} goal={goal()} />
              </View>
            )}
          </If>
          <If when={hasAttachedShell()}>
            <View
              class={`overflow-hidden border border-b-0 border-border ${
                props.pane === "side" ? "mx-2.5 rounded-t-[12px]" : "mx-4 rounded-t-[14px]"
              } ${hasElevatedLayer() ? "bg-card" : "bg-secondary/60 dark:bg-card/45"}`}
            >
              <If when={slots().progress}>
                {(progress) => {
                  const open = () => isChecklistDockOpen(collapsedChecklists(), props.pane, progress().turnId);
                  return (
                    <ChecklistDock
                      pane={props.pane}
                      progress={progress()}
                      open={open()}
                      hasBelow={slots().alert !== null || slots().prompt}
                      onToggle={() =>
                        collapsedChecklists.set(
                          toggleChecklistDockCollapsed(collapsedChecklists(), props.pane, progress().turnId),
                        )
                      }
                    />
                  );
                }}
              </If>
              <If when={slots().alert}>
                {(alert) => <StopNoticeBar thread={thread()} alert={alert()} hasBelow={slots().prompt} />}
              </If>
              <If
                when={customPrompt()}
                else={
                  <PromptDockHost threadId={thread().id} pane={props.pane} hasOtherDockLayers={hasOtherDockLayers()} />
                }
              >
                {(el) => el()}
              </If>
            </View>
          </If>
        </View>
      )}
    </Each>
  );
}
