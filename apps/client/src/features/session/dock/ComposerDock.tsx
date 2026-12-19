// Decoupled 4-layer dock mounted directly above ComposerBox:
// 1. ambient (`GoalBar`) -> 2. progress (`ChecklistDock`) -> 3. alert (`StopNoticeBar`) -> 4. prompt (`PromptDockHost`).
import { cleanup, computed, effect, type JSX, signal, untracked, View } from "nsh";
import type { Thread } from "@suco/protocol";
import {
  applyBlockingOverlayTransition,
  checklistDockKey,
  resolveComposerDock,
  toggleChecklistDockExpanded,
} from "../../../stores/composerDock.ts";
import { liveSessions, orchestration } from "../../../stores/host.ts";
import { contentVisible } from "../../../platform/visibility.ts";
import type { Pane } from "../panes.ts";
import { ChecklistDock } from "./ChecklistDock.tsx";
import { GoalBar } from "./GoalBar.tsx";
import { hasAnyPromptForThread, hasBlockingPromptForThread, PromptDockHost } from "./PromptDockHost.tsx";
import { StopNoticeBar } from "./StopNoticeBar.tsx";

/** Per-(pane, turnId) checklist drawer open state (default collapsed; isolated across panes and turns). */
const expandedChecklists = signal<ReadonlySet<string>>(new Set());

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

  // Auto-collapse the active checklist drawer when a blocking overlay (`alert` or blocking `prompt`) activates.
  // The user remains free to manually expand it again while the overlay stays visible.
  let blockingThread: string | undefined;
  effect(() => {
    const current = slots();
    const isBlocking = current.hasBlockingOverlay;
    const key = current.progress ? checklistDockKey(props.pane, current.progress.turnId) : null;
    const id = props.thread?.id;
    if (isBlocking && blockingThread !== id && key) {
      untracked(() => {
        const prev = expandedChecklists();
        const next = applyBlockingOverlayTransition(prev, key, false, true);
        if (next !== prev) expandedChecklists.set(next);
      });
    }
    blockingThread = isBlocking ? id : undefined;
  });

  const hasOtherDockLayers = () => {
    const s = slots();
    return s.ambient !== null || s.progress !== null || s.alert !== null;
  };

  return (
    <Each of={visible() && slots().hasAny && props.thread ? [props.thread] : []} key={(thread) => thread.id}>
      {(thread) => (
        <View class="gap-1">
          <If when={slots().ambient}>{(goal) => <GoalBar thread={thread()} goal={goal()} />}</If>
          <If when={slots().progress}>
            {(progress) => {
              const open = () => expandedChecklists().has(checklistDockKey(props.pane, progress().turnId));
              return (
                <ChecklistDock
                  pane={props.pane}
                  progress={progress()}
                  open={open()}
                  onToggle={() =>
                    expandedChecklists.set(
                      toggleChecklistDockExpanded(expandedChecklists(), props.pane, progress().turnId),
                    )
                  }
                />
              );
            }}
          </If>
          <If when={slots().alert}>{(alert) => <StopNoticeBar thread={thread()} alert={alert()} />}</If>
          <If
            when={customPrompt()}
            else={<PromptDockHost threadId={thread().id} pane={props.pane} hasOtherDockLayers={hasOtherDockLayers()} />}
          >
            {(el) => el()}
          </If>
        </View>
      )}
    </Each>
  );
}
