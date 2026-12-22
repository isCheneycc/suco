// Decoupled dock mounted directly above ComposerBox (supports threads, side chats, and Home):
// 1. ambient (`GoalBar`, borderless above the shell)
// -> shared attached drawer shell (inset flush on ComposerBox top edge):
//    - Option A when both live Steps (`progress`) and Stash exist: one shared 32pt header row (Steps on left,
//      vertical divider, compact Stash trigger on right) with a deterministic fixed-height body so switching
//      between Steps and Stash never shifts vertical layout.
//    - Solo Stash (`StashDock`) or solo Steps (`ChecklistDock`) when only one exists (natural height with cap).
//    3. alert (`StopNoticeBar`)
//    4. prompt (`PromptDockHost`, all Layer 4 cards default expanded & collapsible).
import { batch, cleanup, computed, effect, type JSX, Scroll, signal, untracked, View, windowSize } from "nsh";
import { Button as BaseButton } from "nsh/base";
import type { ComposerStash, Thread } from "@suco/protocol/client";
import {
  applyBlockingOverlayTransition,
  applyStashBlockingTransition,
  checklistDockKey,
  closeStashDock,
  computeSharedDrawerBodyHeight,
  isChecklistDockOpen,
  isStashDockOpen,
  openChecklistDock,
  resolveActiveDockDrawer,
  resolveComposerDock,
  toggleChecklistDockCollapsed,
  toggleStashDockOpen,
  type ChecklistCollapseReason,
} from "../../../stores/composerDock.ts";
import { orderedStashes } from "../../../stores/composerStash.ts";
import { deviceCache, liveSessions, orchestration } from "../../../stores/host.ts";
import { contentVisible } from "../../../platform/visibility.ts";
import type { Pane } from "../panes.ts";
import { deleteComposerStash } from "../stashActions.ts";
import {
  ChecklistDock,
  ChecklistDrawerContent,
  checklistHeaderAccessibilityLabel,
  ChecklistHeaderContent,
} from "./ChecklistDock.tsx";
import { DockDrawerSection, DrawerChevron } from "./DockDrawer.tsx";
import { GoalBar } from "./GoalBar.tsx";
import { hasAnyPromptForThread, hasBlockingPromptForThread, PromptDockHost } from "./PromptDockHost.tsx";
import { StashDock, StashEntriesList, stashHeaderAccessibilityLabel, StashHeaderContent } from "./StashDock.tsx";
import { StopNoticeBar } from "./StopNoticeBar.tsx";

/** Per-(pane, turnId) checklist collapse state (default expanded across main & side panes). */
const collapsedChecklists = signal<ReadonlyMap<string, ChecklistCollapseReason>>(new Map());
/** Per-(pane, turnId) last observed blocking-overlay state for accurate rising/falling edge transitions across thread switches. */
const blockingOverlayByKey = new Map<string, boolean>();
/** Per-pane last observed blocking-overlay state so solo or coexisting Stash auto-collapses on rising edge. */
const blockingOverlayByPane = new Map<string, boolean>();
/** Per-pane stash drawer expansion state (default collapsed across main, side, and Home). */
const openStashPanes = signal<ReadonlySet<string>>(new Set());

deviceCache.onClear(() => {
  collapsedChecklists.set(new Map());
  blockingOverlayByKey.clear();
  blockingOverlayByPane.clear();
  openStashPanes.set(new Set());
});

export function ComposerDock(props: {
  thread: Thread | null;
  pane: Pane;
  /** Invoked when the user clicks a stash row to pop & append into this composer. */
  onPopStash?: (stash: ComposerStash) => void;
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

  const stashes = computed(() => orderedStashes(orchestration().composerStashes));

  // Reset this pane's stash expansion back to collapsed whenever the stash list becomes empty.
  effect(() => {
    if (stashes().length > 0) return;
    untracked(() => {
      const prev = openStashPanes();
      const next = closeStashDock(prev, props.pane);
      if (next !== prev) openStashPanes.set(next);
    });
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
      stashCount: props.onPopStash ? stashes().length : 0,
      hasPrompt: hasPrompt(),
      hasBlockingPrompt: hasBlockingPrompt(),
    });
  });

  // Auto-collapse both checklist and stash drawers on the rising edge of a blocking overlay (`alert` or blocking `prompt`),
  // and restore an auto-collapsed checklist drawer on the falling edge (preserving manual collapses and manual re-expansions).
  effect(() => {
    const current = slots();
    const isBlocking = current.hasBlockingOverlay;

    const wasPaneBlocking = blockingOverlayByPane.get(props.pane) ?? false;
    if (wasPaneBlocking !== isBlocking) {
      untracked(() => {
        const prev = openStashPanes();
        const next = applyStashBlockingTransition(prev, props.pane, wasPaneBlocking, isBlocking);
        if (next !== prev) openStashPanes.set(next);
      });
      blockingOverlayByPane.set(props.pane, isBlocking);
    }

    const key = current.progress ? checklistDockKey(props.pane, current.progress.turnId) : null;
    if (!key) return;
    const wasKeyBlocking = blockingOverlayByKey.get(key) ?? false;
    if (wasKeyBlocking !== isBlocking) {
      untracked(() => {
        const prev = collapsedChecklists();
        const next = applyBlockingOverlayTransition(prev, key, wasKeyBlocking, isBlocking);
        if (next !== prev) collapsedChecklists.set(next);
      });
      blockingOverlayByKey.set(key, isBlocking);
    }
  });

  const hasStashDrawer = () => slots().hasStash && props.onPopStash !== undefined;
  const hasBothDrawers = () => hasStashDrawer() && slots().progress !== null;
  const hasBelowDrawer = () => slots().alert !== null || slots().prompt;

  const hasOtherDockLayers = () => {
    const s = slots();
    return s.ambient !== null || s.hasStash || s.progress !== null || s.alert !== null;
  };

  const hasAttachedShell = () => {
    const s = slots();
    return s.hasStash || s.progress !== null || s.alert !== null || s.prompt;
  };

  return (
    <If when={visible() && slots().hasAny}>
      <View>
        <Each
          of={props.thread && slots().ambient ? [{ thread: props.thread, goal: slots().ambient! }] : []}
          key={(e) => e.thread.id}
        >
          {(entry) => (
            <View class={hasAttachedShell() ? "pb-1" : "pb-1.5"}>
              <GoalBar thread={entry().thread} goal={entry().goal} />
            </View>
          )}
        </Each>
        <If when={hasAttachedShell()}>
          <View
            class={`overflow-hidden border border-b-0 border-border rounded-t-xl corner-squircle bg-card ${
              props.pane === "side" ? "mx-2.5" : "mx-4"
            }`}
          >
            <If when={hasBothDrawers() ? slots().progress : null}>
              {(progress) => {
                const checklistOpenPref = () =>
                  isChecklistDockOpen(collapsedChecklists(), props.pane, progress().turnId);
                const stashOpenPref = () => isStashDockOpen(openStashPanes(), props.pane);
                const activeDrawer = () =>
                  resolveActiveDockDrawer({
                    hasProgress: true,
                    hasStash: true,
                    checklistOpen: checklistOpenPref(),
                    stashOpen: stashOpenPref(),
                  });
                const stepsActive = () => activeDrawer() === "steps";
                const stashActive = () => activeDrawer() === "stash";
                const sharedBodyHeight = () =>
                  computeSharedDrawerBodyHeight({
                    pane: props.pane,
                    windowHeight: windowSize().height,
                    checklist: progress().checklist,
                    stashCount: stashes().length,
                  });
                const onPressSteps = () => {
                  const turnId = progress().turnId;
                  if (stashActive()) {
                    // Direct switch from Stash back to Steps in one atomic update (zero intermediate collapse frame).
                    batch(() => {
                      openStashPanes.set(closeStashDock(openStashPanes(), props.pane));
                      collapsedChecklists.set(openChecklistDock(collapsedChecklists(), props.pane, turnId));
                    });
                    return;
                  }
                  collapsedChecklists.set(toggleChecklistDockCollapsed(collapsedChecklists(), props.pane, turnId));
                };
                const onPressStash = () => {
                  openStashPanes.set(toggleStashDockOpen(openStashPanes(), props.pane));
                };
                return (
                  <DockDrawerSection hasBelow={hasBelowDrawer()}>
                    <View class="min-h-8 flex-row items-center">
                      <BaseButton
                        accessibilityLabel={checklistHeaderAccessibilityLabel(progress(), stepsActive())}
                        expanded={stepsActive()}
                        onPress={onPressSteps}
                        class={`group min-h-8 min-w-0 flex-1 flex-row items-center hover:bg-accent/55 dark:hover:bg-accent/65 ${
                          props.pane === "side" ? "gap-1.5 px-2.5" : "gap-2 px-3"
                        }`}
                      >
                        <ChecklistHeaderContent progress={progress()} open={stepsActive()} />
                        <DrawerChevron open={stepsActive()} />
                      </BaseButton>
                      <View class="h-4 w-px shrink-0 bg-border" />
                      <BaseButton
                        accessibilityLabel={stashHeaderAccessibilityLabel(stashes().length, stashActive())}
                        expanded={stashActive()}
                        onPress={onPressStash}
                        class={`group min-h-8 min-w-[114px] shrink-0 flex-row items-center gap-1.5 px-2.5 hover:bg-accent/55 dark:hover:bg-accent/65 ${
                          stashActive() ? "justify-center" : "justify-end"
                        }`}
                      >
                        <StashHeaderContent count={stashes().length} open={stashActive()} compact />
                        <DrawerChevron open={stashActive()} />
                      </BaseButton>
                    </View>
                    <If when={activeDrawer() !== "none"}>
                      <View class="border-t border-border/60" style={{ height: sharedBodyHeight() }}>
                        <If
                          when={stashActive()}
                          else={
                            <Scroll class="min-h-0 flex-1" contentClass="px-1.5 py-1.5">
                              <ChecklistDrawerContent progress={progress()} />
                            </Scroll>
                          }
                        >
                          <Scroll class="min-h-0 flex-1" contentClass="px-1.5 py-1.5">
                            <StashEntriesList
                              stashes={stashes()}
                              onPop={(stash) => props.onPopStash?.(stash)}
                              onDelete={(stash) => void deleteComposerStash(stash)}
                            />
                          </Scroll>
                        </If>
                      </View>
                    </If>
                  </DockDrawerSection>
                );
              }}
            </If>
            <If when={!hasBothDrawers() && hasStashDrawer()}>
              <StashDock
                pane={props.pane}
                stashes={stashes()}
                open={isStashDockOpen(openStashPanes(), props.pane)}
                hasBelow={hasBelowDrawer()}
                onToggle={() => openStashPanes.set(toggleStashDockOpen(openStashPanes(), props.pane))}
                onPop={(stash) => props.onPopStash?.(stash)}
                onDelete={(stash) => void deleteComposerStash(stash)}
              />
            </If>
            <If when={!hasBothDrawers() ? slots().progress : null}>
              {(progress) => {
                const open = () => isChecklistDockOpen(collapsedChecklists(), props.pane, progress().turnId);
                return (
                  <ChecklistDock
                    pane={props.pane}
                    progress={progress()}
                    open={open()}
                    hasBelow={hasBelowDrawer()}
                    onToggle={() =>
                      collapsedChecklists.set(
                        toggleChecklistDockCollapsed(collapsedChecklists(), props.pane, progress().turnId),
                      )
                    }
                  />
                );
              }}
            </If>
            <Each
              of={props.thread && slots().alert ? [{ thread: props.thread, alert: slots().alert! }] : []}
              key={(e) => e.thread.id}
            >
              {(entry) => <StopNoticeBar thread={entry().thread} alert={entry().alert} hasBelow={slots().prompt} />}
            </Each>
            <If
              when={customPrompt()}
              else={
                <If when={props.thread}>
                  {(thread) => (
                    <PromptDockHost
                      threadId={thread().id}
                      pane={props.pane}
                      hasOtherDockLayers={hasOtherDockLayers()}
                    />
                  )}
                </If>
              }
            >
              {(el) => el()}
            </If>
          </View>
        </If>
      </View>
    </If>
  );
}
