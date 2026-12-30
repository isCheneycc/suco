// Request episode work row and chronological delegation wave row:
// - While working (`live: true`): stable 28px (`h-7`) header ("正在处理" / "等待委派回复") with
//   continuous-phase shimmer, paired beneath with up to 3 dynamic activity preview rows (`pl-6`, 20px rows, 2px gap)
//   driven by a single `AnimatedValue` for identity-based vertical movement and in-place command count digit rolls.
//   Header and preview share one unified clickable expand hotzone.
// - Once settled (`live: false`): `用时 <时长>` header (falling back to a short summary when duration is
//   unavailable), expandable to the same borderless bounded 1-level timeline (with merged generic command groups).
// - Delegation waves render as their own chronological timeline rows (`DelegationsRow` / `CompactAgentRow`) at the
//   exact point they were dispatched, so work always appends downward without inserting above earlier steps.
import { uiText } from "../../platform/fonts.ts";
import { contentVisible } from "../../platform/visibility.ts";
import {
  Animated,
  AnimatedValue,
  cleanup,
  computed,
  Easing,
  effect,
  type JSX,
  reduceMotion,
  Scroll,
  type ScrollEvent,
  signal,
  Text,
  untracked,
  View,
  type ViewRef,
  windowSize,
} from "nsh";
import { Button as BaseButton, Collapsible } from "nsh/base";
import {
  type ResourceRef,
  type ModelSelection,
  type RuntimeRequestRecord,
  type Task,
  type Turn,
  type TurnChecklist,
} from "@suco/protocol/client";
import {
  PressSurface,
  Chevron,
  ContinuousShimmer,
  Icon,
  IconButton,
  isAppForeground,
  ProviderIcon,
  RADIUS,
  Tag,
  ThinkingOrb,
  TooltipText,
} from "../../components/index.ts";
import {
  EPISODE_CHECKLIST_REVEAL_KEY,
  EPISODE_DELEGATION_PREVIEW_LIMIT,
  type EpisodeDelegation,
  type EpisodeStep,
  orderEpisodeDelegations,
} from "../../stores/conversation.ts";
import {
  buildEpisodeWorkRows,
  type EpisodeWorkOuterEntry,
  hasHistoryWorkChunks,
} from "../../stores/historyWorkRows.ts";
import type { ToolOutputTarget } from "../../stores/historyWorkDetails.ts";
import type { HistoryWorkRun } from "../../stores/historyWorkRuns.ts";
import { prefetchConversation } from "../../stores/conversations.ts";
import { childWasMade, taskElapsedMs, taskErrorProvider } from "../../stores/delegations.ts";
import { formatTurnError } from "../../stores/errors.ts";
import {
  episodeBodyMaxHeight,
  type EpisodeFollowState,
  formatDuration,
  formatElapsed,
  nextEpisodeFollowState,
} from "../../stores/episodes.ts";
import {
  diffLiveActivityPreview,
  evaluateLivePreviewEasing,
  hasLivePreviewTransition,
  type LiveActivityPreviewEntry,
  type LiveEpisodeActivity,
  LIVE_PREVIEW_EASING_BEZIER,
  LIVE_PREVIEW_ROW_PITCH,
  livePreviewHeight,
  type LivePreviewActiveMotion,
  type LivePreviewCountRoll,
  type LivePreviewTransitionPlan,
} from "../../stores/liveActivity.ts";
import { commandGroupLabel, displayCommand } from "../../stores/toolDisplay.ts";
import { episodeCanExpand } from "../../stores/rowSpecs.ts";
import { orchestration } from "../../stores/host.ts";
import { visibleConversation } from "../../stores/workbenchState.ts";
import { modelLabelOf, taskModel } from "../../stores/modelNames.ts";
import { openDelegation } from "../side/side.ts";
import { cancelTask } from "./actions.ts";
import { TaskSpeed, TASK_STATUS } from "./DelegationBlock.tsx";
import {
  isEpisodeDelegationsExpanded,
  isEpisodeExpanded,
  isToggled,
  setEpisodeDelegationsOpen,
  setEpisodeOpen,
  setToggled,
} from "./expanded.ts";
import { MessageImages } from "./Images.tsx";
import { Markdown } from "../markdown/index.ts";
import { AssistantContentBlocks } from "./blocks/AssistantContentBlocks.tsx";
import { EPISODE_STEP, Reasoning, ToolCallRow, WakeNotice } from "./Message.tsx";
import { createThreadUiActionPort } from "./uiActionPort.ts";
import { RequestCard } from "./RequestCard.tsx";
import { ChecklistSnapshotCard } from "./dock/ChecklistSnapshotCard.tsx";
import { useHistoryDetails } from "./historyDetails.ts";
import { HistoryWorkList, trackRevealEl } from "./HistoryWorkList.tsx";
import { needsDeferredOutput, ToolOutputBody, toToolOutputTarget, useDeferredOutputs } from "./ToolOutput.tsx";
import { t, tp } from "../../platform/i18n.ts";

const LIVE_COUNT_ROLL_DISTANCE = 10;
const LIVE_TRANSITION_EASING = Easing.bezier(...LIVE_PREVIEW_EASING_BEZIER);

/** Explicit inner step target to reveal inside an expanded episode scroll container. */
export interface EpisodeRevealTarget {
  key: string;
  seq: number;
}

type AnimatedNumericNode = ReturnType<AnimatedValue["interpolate"]>;

function PreviewRowContent(props: {
  entry: LiveActivityPreviewEntry;
  toneClass: string;
  countRoll?: LivePreviewCountRoll | null;
  progress?: AnimatedValue;
  exitOpacity?: AnimatedNumericNode;
  countEnterY?: AnimatedNumericNode;
  countExitY?: AnimatedNumericNode;
}) {
  const rollingCount = () => {
    const roll = props.countRoll;
    const cd = props.entry.countDisplay;
    if (!roll || !cd || !props.progress || !props.exitOpacity || !props.countEnterY || !props.countExitY) return null;
    return { roll, cd };
  };
  return (
    <>
      <View class={`${EPISODE_STEP.slot} shrink-0 items-center justify-center`}>
        <Icon name={props.entry.icon} size={EPISODE_STEP.icon} class={props.toneClass} />
      </View>
      <View class="min-w-0 shrink flex-row items-center gap-2">
        <If
          when={rollingCount()}
          else={
            <Text class={`line-clamp-1 min-w-0 shrink ${uiText(13, 400, 18)} tabular-nums ${props.toneClass}`}>
              {props.entry.label}
            </Text>
          }
        >
          {(state) => (
            <View class="h-5 min-w-0 shrink flex-row items-center overflow-hidden">
              <If when={state().cd.before}>
                {(before) => <Text class={`shrink-0 ${uiText(13, 400, 18)} ${props.toneClass}`}>{before()}</Text>}
              </If>
              <View class="h-5 shrink-0 justify-center overflow-hidden">
                <Text
                  class={`tabular-nums ${uiText(13, 400, 18)} ${props.toneClass}`}
                  style={{ opacity: props.progress!, transform: [{ translateY: props.countEnterY! }] }}
                >
                  {state().cd.countText}
                </Text>
                <View
                  class="absolute inset-0 justify-center overflow-hidden"
                  style={{
                    pointerEvents: "none",
                    opacity: props.exitOpacity!,
                    transform: [{ translateY: props.countExitY! }],
                  }}
                >
                  <Text class={`tabular-nums ${uiText(13, 400, 18)} ${props.toneClass}`}>{state().roll.outgoing}</Text>
                </View>
              </View>
              <If when={state().cd.after}>
                {(after) => <Text class={`shrink-0 ${uiText(13, 400, 18)} ${props.toneClass}`}>{after()}</Text>}
              </If>
            </View>
          )}
        </If>
        <If when={props.entry.statusLabel}>
          {(statusText) => <Text class={`shrink-0 ${uiText("xs")} text-faint`}>{statusText()}</Text>}
        </If>
      </View>
    </>
  );
}

/**
 * Collapsible work section of a live or settled request episode.
 * Default collapsed live view pairs a calm, width-stable 28px (`h-7`) header with up to 3 dynamic activity preview
 * rows inside one unified expand hotzone; clicking expands the full bounded 1-level timeline and clicking the header
 * returns to the preview (or settled fold once finished, respecting manual expansion).
 */
export function EpisodeRow(props: {
  threadId: string;
  episodeId: string;
  live: boolean;
  spinning: boolean;
  summary: string;
  liveActivity?: LiveEpisodeActivity;
  steps: readonly EpisodeStep[];
  images: readonly ResourceRef[];
  innerKeys: readonly string[];
  checklists?: readonly TurnChecklist[];
  checklistFailed?: number;
  historyWorkRuns?: readonly HistoryWorkRun[];
  revealTarget?: EpisodeRevealTarget | null;
  searchQuery?: string | null;
  /** Notifies the enclosing MessageList when a live preview finishes collapsing into settled state. */
  onSettled?: () => void;
  renderSwitch: (turn: Turn, from: ModelSelection | null, otherConversation: boolean) => JSX.Element;
}) {
  const visible = contentVisible();
  const checklists = () => props.checklists ?? [];
  const canExpand = () =>
    episodeCanExpand({
      steps: props.steps,
      checklists: props.checklists,
    });
  const open = () => canExpand() && isEpisodeExpanded(props.episodeId, props.innerKeys);
  const workRows = computed(() => {
    if (!open()) return null;
    const runs = props.historyWorkRuns;
    if (!runs || runs.length === 0) return null;
    const built = buildEpisodeWorkRows(checklists(), props.steps, runs);
    return hasHistoryWorkChunks(built) ? built : null;
  });
  const liveActivity = () => (props.live ? props.liveActivity : undefined);
  const headline = () => liveActivity()?.headline ?? props.summary;
  const checklistFailedLabel = () =>
    (props.checklistFailed ?? 0) > 0
      ? tp("checklist.failedSteps.one", "checklist.failedSteps.other", props.checklistFailed!)
      : null;

  const previewEntries = computed<readonly LiveActivityPreviewEntry[]>(() =>
    !props.live || open() || !canExpand() ? [] : (liveActivity()?.preview ?? []),
  );
  const showPreview = () => previewEntries().length > 0;
  const retainedPreview = signal<readonly LiveActivityPreviewEntry[]>([]);
  const closingPreview = signal(false);
  const closingOpacity = new AnimatedValue(1);
  let closePreviewTimer: ReturnType<typeof setTimeout> | null = null;
  let closeFadeAnim: ReturnType<typeof Animated.timing> | null = null;
  let lastSnapshotEpisodeId = untracked(() => props.episodeId);
  let lastSnapshotWasLive = untracked(() => props.live);

  // Single `AnimatedValue` driving identity-based row motion & command digit rolls in the 3-row preview.
  // Resets immediately on cell recycling (`episodeId`), first mount, reduced motion, offscreen/background,
  // expand/collapse, or settling so no animation handles or stale exiting rows ever leak.
  const progress = new AnimatedValue(1);
  const exitOpacity = progress.interpolate({ inputRange: [0, 1], outputRange: [1, 0] });
  const countEnterY = progress.interpolate({ inputRange: [0, 1], outputRange: [LIVE_COUNT_ROLL_DISTANCE, 0] });
  const countExitY = progress.interpolate({ inputRange: [0, 1], outputRange: [0, -LIVE_COUNT_ROLL_DISTANCE] });
  const activeMotion = signal<{ gen: number; plan: LivePreviewTransitionPlan } | null>(null);
  const exitingRows = computed(() => {
    const current = activeMotion();
    if (!current || current.plan.exiting.length === 0) return [];
    return current.plan.exiting.map((motion) => ({
      key: `${current.gen}:${motion.entry.key}`,
      motion,
    }));
  });

  let prevEpisodeId = "";
  let prevLive = false;
  let prevOpen = false;
  let prevCanAnimate = false;
  let prevPreview: readonly LiveActivityPreviewEntry[] | null = null;
  let runningAnim: { stop(): void } | null = null;
  let activePlan: LivePreviewTransitionPlan | null = null;
  let animStartMs = 0;
  let animGeneration = 0;

  const stopPreviewMotion = () => {
    animGeneration++;
    runningAnim?.stop();
    runningAnim = null;
    activePlan = null;
    animStartMs = 0;
    progress.set(1);
    if (untracked(activeMotion) !== null) activeMotion.set(null);
  };

  cleanup(() => {
    animGeneration++;
    runningAnim?.stop();
    runningAnim = null;
    activePlan = null;
    animStartMs = 0;
  });

  const clearPreviewClose = () => {
    if (closePreviewTimer !== null) {
      clearTimeout(closePreviewTimer);
      closePreviewTimer = null;
    }
    closeFadeAnim?.stop();
    closeFadeAnim = null;
    closingOpacity.set(1);
    if (untracked(closingPreview)) closingPreview.set(false);
  };
  cleanup(clearPreviewClose);

  // Retain the last non-empty preview rows strictly across a same-episode live -> settled transition so NSH's
  // native `<Collapsible reveal>` smoothly collapses the real 1–3 rows (including the 6pt top gap) instead of
  // snapping away an empty region. Cleared immediately on cell recycling, manual expand, hide, or reduced motion.
  effect(() => {
    const episodeId = props.episodeId;
    const live = props.live;
    const isOpen = open();
    const entries = previewEntries();
    const canReveal = visible() && isAppForeground() && !reduceMotion();

    if (episodeId !== lastSnapshotEpisodeId || isOpen || !canReveal) {
      clearPreviewClose();
      retainedPreview.set(entries);
      lastSnapshotEpisodeId = episodeId;
      lastSnapshotWasLive = live;
      return;
    }

    if (entries.length > 0) {
      clearPreviewClose();
      retainedPreview.set(entries);
      lastSnapshotWasLive = live;
      return;
    }

    const hadRetained = untracked(retainedPreview).length > 0;
    const settledSameEpisode = lastSnapshotWasLive && !live && hadRetained;
    lastSnapshotWasLive = live;

    if (settledSameEpisode) {
      stopPreviewMotion();
      closingPreview.set(true);
      closingOpacity.set(1);
      closeFadeAnim?.stop();
      closeFadeAnim = Animated.timing(closingOpacity, {
        toValue: 0,
        duration: 140,
        easing: "easeOut",
      });
      void closeFadeAnim.start();
      if (closePreviewTimer !== null) clearTimeout(closePreviewTimer);
      closePreviewTimer = setTimeout(() => {
        closePreviewTimer = null;
        closingPreview.set(false);
        retainedPreview.set([]);
        closingOpacity.set(1);
        props.onSettled?.();
      }, 260);
    } else if (!untracked(closingPreview) && hadRetained) {
      retainedPreview.set([]);
    }
  });

  const displayPreviewEntries = () => (showPreview() ? previewEntries() : retainedPreview());
  const keepFullWidth = () => showPreview() || closingPreview();

  effect(() => {
    const episodeId = props.episodeId;
    const live = props.live;
    const isOpen = open();
    const preview = previewEntries();
    const canAnimate = props.spinning && !isOpen && !reduceMotion() && visible() && isAppForeground();

    if (
      prevPreview === null ||
      prevEpisodeId !== episodeId ||
      !prevLive ||
      !live ||
      prevOpen ||
      isOpen ||
      !prevCanAnimate ||
      !canAnimate ||
      preview.length === 0
    ) {
      stopPreviewMotion();
      prevEpisodeId = episodeId;
      prevLive = live;
      prevOpen = isOpen;
      prevCanAnimate = canAnimate;
      prevPreview = preview;
      return;
    }

    const prev = prevPreview;
    prevEpisodeId = episodeId;
    prevLive = live;
    prevOpen = isOpen;
    prevCanAnimate = canAnimate;
    prevPreview = preview;

    // In-place text/status updates (e.g. 16ms live_reasoning deltas) carry no structural or count transition;
    // return in O(3) with zero allocations and leave any in-flight animation running undisturbed.
    if (!hasLivePreviewTransition(prev, preview)) return;

    const interrupted =
      runningAnim !== null && activePlan !== null && activePlan.durationMs > 0
        ? {
            plan: activePlan,
            progress: evaluateLivePreviewEasing((Date.now() - animStartMs) / activePlan.durationMs),
          }
        : undefined;
    const plan = diffLiveActivityPreview(prev, preview, interrupted);
    if (!plan.animated) return;

    const gen = ++animGeneration;
    runningAnim?.stop();
    activePlan = plan;
    animStartMs = Date.now();
    progress.set(0);
    activeMotion.set({ gen, plan });

    const anim = Animated.timing(progress, {
      toValue: 1,
      duration: plan.durationMs,
      easing: LIVE_TRANSITION_EASING,
    });
    runningAnim = anim;
    void anim.start().then(() => {
      if (animGeneration !== gen) return;
      runningAnim = null;
      activePlan = null;
      animStartMs = 0;
      activeMotion.set(null);
    });
  });

  return (
    <View class="gap-1.5">
      <Each of={[props.episodeId]} key={(id) => id}>
        {() => (
          <BaseButton
            accessibilityLabel={[headline(), checklistFailedLabel()].filter(Boolean).join(t("checklist.listJoiner"))}
            disabled={!canExpand()}
            expanded={canExpand() ? open() : undefined}
            onPress={() => {
              if (canExpand()) setEpisodeOpen(props.episodeId, !open(), props.threadId);
            }}
            class={`group max-w-full flex-col ${keepFullWidth() ? "w-full" : "self-start"} ${
              canExpand() ? "cursor-pointer" : ""
            }`}
          >
            <Collapsible
              open={showPreview()}
              reveal={!open() && !reduceMotion()}
              class="w-full"
              content={
                <View class="w-full pl-6 pt-1.5" style={{ opacity: closingOpacity }}>
                  <View
                    class="relative w-full overflow-hidden"
                    style={{ height: livePreviewHeight(displayPreviewEntries().length) }}
                  >
                    <Each of={exitingRows()} key={(item) => item.key}>
                      {(item) => {
                        const exitY = computed(() =>
                          progress.interpolate({
                            inputRange: [0, 1],
                            outputRange: [item().motion.fromY, item().motion.toY],
                          }),
                        );
                        const rowExitOpacity = computed(() => {
                          const from = item().motion.fromOpacity;
                          if (from >= 1) return exitOpacity;
                          return progress.interpolate({ inputRange: [0, 1], outputRange: [from, 0] });
                        });
                        const toneClass = () =>
                          item().motion.entry.status === "running" ? "text-muted-foreground" : "text-faint";
                        return (
                          <View
                            class={`absolute left-0 right-0 top-0 h-5 flex-row items-center ${EPISODE_STEP.gap}`}
                            style={{
                              pointerEvents: "none",
                              opacity: rowExitOpacity(),
                              transform: [{ translateY: exitY() }],
                            }}
                          >
                            <PreviewRowContent entry={item().motion.entry} toneClass={toneClass()} />
                          </View>
                        );
                      }}
                    </Each>
                    <Each of={displayPreviewEntries()} key={(entry) => entry.key}>
                      {(entry, index) => {
                        const rowMotion = computed<LivePreviewActiveMotion | null>(() => {
                          const current = activeMotion();
                          if (!current) return null;
                          const key = entry().key;
                          return current.plan.active.find((a) => a.entry.key === key) ?? null;
                        });
                        const rowY = computed(() => {
                          const rm = rowMotion();
                          if (!rm) return index() * LIVE_PREVIEW_ROW_PITCH;
                          if (rm.fromY === rm.toY) return rm.toY;
                          return progress.interpolate({ inputRange: [0, 1], outputRange: [rm.fromY, rm.toY] });
                        });
                        const rowOpacity = computed(() => {
                          const rm = rowMotion();
                          if (!rm || rm.fromOpacity >= 1) return 1;
                          if (rm.fromOpacity <= 0) return progress;
                          return progress.interpolate({ inputRange: [0, 1], outputRange: [rm.fromOpacity, 1] });
                        });
                        const toneClass = () => (entry().status === "running" ? "text-muted-foreground" : "text-faint");
                        return (
                          <View
                            class={`absolute left-0 right-0 top-0 h-5 flex-row items-center ${EPISODE_STEP.gap}`}
                            style={{
                              opacity: rowOpacity(),
                              transform: [{ translateY: rowY() }],
                            }}
                          >
                            <PreviewRowContent
                              entry={entry()}
                              toneClass={toneClass()}
                              countRoll={rowMotion()?.countRoll ?? null}
                              progress={progress}
                              exitOpacity={exitOpacity}
                              countEnterY={countEnterY}
                              countExitY={countExitY}
                            />
                          </View>
                        );
                      }}
                    </Each>
                  </View>
                </View>
              }
            >
              <View class="h-7 max-w-full flex-row items-center gap-2 self-start">
                <If when={props.spinning}>
                  <View class="w-4 shrink-0 items-center justify-center">
                    <ThinkingOrb size={16} />
                  </View>
                </If>
                <ContinuousShimmer
                  active={props.spinning}
                  baseClass={`${uiText("sm", 400, 20)} tabular-nums text-faint ${
                    canExpand() ? "group-hover:text-foreground" : ""
                  }`}
                  lightClass={`${uiText("sm", 400, 20)} tabular-nums text-foreground`}
                  render={(textClass) => <Text class={`line-clamp-1 ${textClass()}`}>{headline()}</Text>}
                />
                <If when={canExpand()}>
                  <Chevron open={open()} size={12} tint="text-faint group-hover:text-foreground" class="shrink-0" />
                </If>
                <If when={checklistFailedLabel()}>
                  {(label) => <Text class={`ml-1 shrink-0 ${uiText("xs")} text-destructive`}>{label()}</Text>}
                </If>
              </View>
            </Collapsible>
          </BaseButton>
        )}
      </Each>
      <If when={open()}>
        <View class="pl-6">
          {/* Key-isolate the native scroll container by `(threadId, episodeId)` so virtual `<List>` cell recycling never
          leaks scroll offset across episodes, while preserving continuity as the same episode streams and settles. */}
          <Each of={[`${props.threadId}:${props.episodeId}`]} key={(id) => id}>
            {() => {
              const capturedEpisodeId = untracked(() => props.episodeId);
              let latestInnerKeys = untracked(() => props.innerKeys);
              effect(() => {
                if (props.episodeId === capturedEpisodeId) latestInnerKeys = props.innerKeys;
              });
              const isFoldOpen = () => isEpisodeExpanded(capturedEpisodeId, latestInnerKeys);
              return (
                <If
                  when={workRows()}
                  else={
                    <EpisodeBodyScroll
                      threadId={props.threadId}
                      live={props.live}
                      checklists={checklists()}
                      steps={props.steps}
                      revealTarget={props.revealTarget ?? null}
                      searchQuery={props.searchQuery}
                      renderSwitch={props.renderSwitch}
                    />
                  }
                >
                  {(rows) => (
                    <HistoryWorkList
                      threadId={props.threadId}
                      foldKey={`episode:${props.threadId}:${props.episodeId}`}
                      rows={rows()}
                      compact
                      live={props.live}
                      revealTarget={props.revealTarget ?? null}
                      isFoldOpen={isFoldOpen}
                      renderOuter={(entry, helpers) => (
                        <EpisodeWorkOuterRow
                          threadId={props.threadId}
                          entry={entry()}
                          searchQuery={props.searchQuery}
                          revealTarget={props.revealTarget ?? null}
                          registerRevealEl={helpers.registerRevealEl}
                          unregisterRevealEl={helpers.unregisterRevealEl}
                          renderSwitch={props.renderSwitch}
                        />
                      )}
                    />
                  )}
                </If>
              );
            }}
          </Each>
        </View>
      </If>
      {/* Screenshots produced by tools stay visible even while the episode work fold is collapsed. */}
      <If when={!open() && props.images.length > 0}>
        <MessageImages threadId={props.threadId} tool images={props.images} align="start" />
      </If>
    </View>
  );
}

/** Chronological delegation wave row, folding overflow beyond 3 with priority ordering. */
export function DelegationsRow(props: {
  threadId: string;
  groupId: string;
  delegations: readonly EpisodeDelegation[];
  images?: readonly ResourceRef[];
  approvals?: readonly RuntimeRequestRecord[];
  highlightedTaskId?: string | null;
}) {
  const ordered = computed(() => orderEpisodeDelegations(props.delegations));
  const hasOverflow = () => ordered().length > EPISODE_DELEGATION_PREVIEW_LIMIT;
  const expanded = () => !hasOverflow() || isEpisodeDelegationsExpanded(props.groupId);
  const shown = () => (expanded() ? ordered() : ordered().slice(0, EPISODE_DELEGATION_PREVIEW_LIMIT));
  const hiddenCount = () => Math.max(0, ordered().length - EPISODE_DELEGATION_PREVIEW_LIMIT);
  const images = () => props.images ?? [];
  const approvals = () => props.approvals ?? [];

  return (
    <View class="gap-1.5">
      <View class="gap-0.5">
        <Each of={shown()} key={(entry) => entry.key}>
          {(entry) => (
            <CompactAgentRow
              task={entry().task}
              superseded={entry().superseded}
              followups={entry().followups}
              highlighted={(props.highlightedTaskId ?? null) === entry().task.id}
            />
          )}
        </Each>
        <If when={hasOverflow()}>
          <BaseButton
            accessibilityLabel={
              expanded()
                ? t("conversation.collapseDelegations")
                : tp("conversation.moreDelegations.one", "conversation.moreDelegations.other", hiddenCount())
            }
            expanded={expanded()}
            onPress={() => setEpisodeDelegationsOpen(props.groupId, !expanded(), props.threadId)}
            class={`group -mx-1.5 h-6 cursor-pointer flex-row items-center gap-1 self-start ${RADIUS.md} px-1.5 hover:bg-accent`}
          >
            <Text class={`${uiText("xs")} tabular-nums text-faint group-hover:text-foreground`}>
              {expanded()
                ? t("conversation.collapseDelegations")
                : tp("conversation.moreDelegations.one", "conversation.moreDelegations.other", hiddenCount())}
            </Text>
            <Chevron open={expanded()} size={12} tint="text-faint group-hover:text-foreground" />
          </BaseButton>
        </If>
      </View>
      <If when={approvals().length > 0}>
        <View class="gap-1.5">
          <Each of={approvals()} key={(record) => record.id}>
            {(record) => <RequestCard record={record()} />}
          </Each>
        </View>
      </If>
      <If when={images().length > 0}>
        <MessageImages threadId={props.threadId} tool images={images()} align="start" />
      </If>
    </View>
  );
}

/** Merged row of consecutive successful generic shell commands: expands directly to every command and its output. */
function CommandGroupRow(props: {
  threadId: string;
  groupKey: string;
  items: readonly Extract<EpisodeStep, { kind: "tool" }>[];
  registerRevealEl?: (key: string, node: ViewRef) => void;
  unregisterRevealEl?: (key: string, node: ViewRef) => void;
}) {
  const { store } = useHistoryDetails();
  const open = () => isToggled(props.groupKey);
  const label = () => commandGroupLabel(props.items.length);
  useDeferredOutputs({
    open,
    targets: () => {
      const targets: ToolOutputTarget[] = [];
      for (const entry of props.items) {
        if (needsDeferredOutput(entry.item, entry.liveOutput)) {
          targets.push(toToolOutputTarget(entry.item));
        }
      }
      return targets;
    },
    stillOpen: () => {
      const key = props.groupKey;
      return () => isToggled(key);
    },
  });
  const retryGroupItem = (fallbackId: string) => {
    const failedIds: string[] = [];
    for (const entry of untracked(() => props.items)) {
      if (!needsDeferredOutput(entry.item, entry.liveOutput)) continue;
      const state = store.getOutputState(entry.item.id);
      if (state.status === "error" && !state.forbidden) failedIds.push(entry.item.id);
    }
    store.retryOutputs(failedIds.length > 0 ? failedIds : [fallbackId]);
  };
  return (
    <View class="gap-1">
      <View ref={trackRevealEl(() => props.groupKey, props.registerRevealEl, props.unregisterRevealEl)}>
        <BaseButton
          accessibilityLabel={t("message.toolCallA11y", { summary: label() })}
          expanded={open()}
          onPress={() => setToggled(props.groupKey, !open(), props.threadId)}
          class={`group -mx-1.5 cursor-pointer flex-row items-center ${EPISODE_STEP.gap} ${RADIUS.md} px-1.5 py-1 hover:bg-accent`}
        >
          <View class={`${EPISODE_STEP.slot} shrink-0 items-center justify-center`}>
            <Icon name="terminal" size={EPISODE_STEP.icon} class="text-faint" />
          </View>
          <Text
            class={`line-clamp-1 min-w-0 shrink ${uiText(13)} tabular-nums text-muted-foreground group-hover:text-foreground`}
          >
            {label()}
          </Text>
          <Chevron open={open()} size={12} tint="text-faint group-hover:text-foreground" class="shrink-0" />
        </BaseButton>
      </View>
      <If when={open()}>
        <View class={`${EPISODE_STEP.detail} gap-2 ${RADIUS.lg} bg-muted px-2.5 py-2`} selectable>
          <Each of={props.items} key={(entry) => entry.key}>
            {(entry, index) => {
              const rawCommand = () => {
                const tool = entry().item.tool;
                if (tool.kind !== "command") return null;
                const cmd = displayCommand(tool);
                return cmd !== "" ? cmd : null;
              };
              return (
                <View
                  ref={trackRevealEl(() => entry().key, props.registerRevealEl, props.unregisterRevealEl)}
                  class={`gap-1 ${index() > 0 ? "border-t border-border pt-2" : ""}`}
                >
                  <If when={rawCommand()}>
                    {(cmd) => (
                      <Text class="font-mono text-xs leading-[18px] text-foreground">
                        <Text class="text-faint">{"$ "}</Text>
                        {cmd()}
                      </Text>
                    )}
                  </If>
                  <ToolOutputBody item={entry().item} liveOutput={entry().liveOutput} onRetry={retryGroupItem} />
                </View>
              );
            }}
          </Each>
        </View>
      </If>
    </View>
  );
}

function EpisodeBodyScroll(props: {
  threadId: string;
  live: boolean;
  checklists: readonly TurnChecklist[];
  steps: readonly EpisodeStep[];
  revealTarget: EpisodeRevealTarget | null;
  searchQuery?: string | null;
  renderSwitch: (turn: Turn, from: ModelSelection | null, otherConversation: boolean) => JSX.Element;
}) {
  let follow: EpisodeFollowState = { pinned: untracked(() => props.live), lastOffsetY: 0 };
  let checklistEl: ViewRef | undefined;
  const stepEls = new Map<string, ViewRef>();
  const followEls = new Map<string, ViewRef>();
  let pendingReveal: EpisodeRevealTarget | null = null;
  let revealedSeq = -1;
  let pendingFollowKey: string | null = null;

  const tryReveal = (target: EpisodeRevealTarget) => {
    if (revealedSeq === target.seq) return;
    const node = target.key === EPISODE_CHECKLIST_REVEAL_KEY ? checklistEl : stepEls.get(target.key);
    if (!node) {
      pendingReveal = target;
      return;
    }
    pendingReveal = null;
    pendingFollowKey = null;
    revealedSeq = target.seq;
    follow = { ...follow, pinned: false };
    node.reveal({ vertical: "center", animated: false });
  };

  const registerRevealEl = (key: string, node: ViewRef) => {
    stepEls.set(key, node);
    if (pendingReveal?.key === key) tryReveal(pendingReveal);
  };

  const unregisterRevealEl = (key: string, node: ViewRef) => {
    if (stepEls.get(key) === node) stepEls.delete(key);
  };

  const tryFollow = (stepKey: string) => {
    const node = followEls.get(stepKey) ?? stepEls.get(stepKey);
    if (!node) {
      pendingFollowKey = stepKey;
      return;
    }
    pendingFollowKey = null;
    node.reveal({ vertical: "end", animated: false });
  };

  const onScroll = (e: ScrollEvent) => {
    if (!untracked(() => props.live)) return;
    follow = nextEpisodeFollowState(follow, e.offset.y, e.contentSize.height, e.size.height);
  };

  effect(() => {
    const target = props.revealTarget;
    if (!target) {
      pendingReveal = null;
      return;
    }
    tryReveal(target);
  });

  // Memoize by last step key so 16ms streaming output patches on the same step do not re-trigger `reveal`.
  const liveLastStepKey = computed(() => (props.live ? (props.steps.at(-1)?.key ?? null) : null));

  effect(() => {
    const lastKey = liveLastStepKey();
    if (lastKey === null) {
      pendingFollowKey = null;
      return;
    }
    if (untracked(() => props.revealTarget !== null) || !follow.pinned) return;
    tryFollow(lastKey);
  });

  return (
    /* Negative horizontal margin matches inner step rows' `-mx-1.5 px-1.5` hover pills so the scroll viewport does not clip them.
       Omit `fadingEdgeLength`: on macOS nested `<Scroll>` inside `<List>` cells, NSH 0.10.0's gradient mask lags behind
       `clipView` scroll offsets and masks half the viewport to blank during vertical scrolling. */
    <Scroll
      // NSH routes wheel observations to the nearest listener. Leave native scrolling here.
      onWheel={() => {}}
      style={{ maxHeight: episodeBodyMaxHeight(windowSize().height) }}
      scrollEventThrottle={50}
      onScroll={onScroll}
      class="-mx-1.5"
      contentClass="gap-1.5 px-1.5"
    >
      <If when={props.checklists.length > 0}>
        {() => {
          let el: ViewRef | undefined;
          cleanup(() => {
            if (el !== undefined && checklistEl === el) checklistEl = undefined;
          });
          return (
            <View
              ref={(node) => {
                el = node;
                checklistEl = node;
                if (pendingReveal?.key === EPISODE_CHECKLIST_REVEAL_KEY) tryReveal(pendingReveal);
              }}
              class="gap-1.5"
            >
              <Each of={props.checklists}>{(c) => <ChecklistSnapshotCard checklist={c()} active={false} />}</Each>
            </View>
          );
        }}
      </If>
      <Each of={props.steps} key={(step) => step.key}>
        {(step) => {
          const stepKey = untracked(() => step().key);
          const isCommandGroup = untracked(() => step().kind === "command_group");
          let el: ViewRef | undefined;
          cleanup(() => {
            if (el !== undefined) {
              if (followEls.get(stepKey) === el) followEls.delete(stepKey);
              if (!isCommandGroup) unregisterRevealEl(stepKey, el);
            }
          });
          return (
            <View
              ref={(node) => {
                el = node;
                followEls.set(stepKey, node);
                if (!isCommandGroup) registerRevealEl(stepKey, node);
                if (pendingFollowKey === stepKey && untracked(() => props.live) && follow.pinned) {
                  tryFollow(stepKey);
                }
              }}
            >
              <EpisodeStepView
                threadId={props.threadId}
                step={step()}
                searchQuery={props.searchQuery}
                searchActive={props.revealTarget?.key === step().key}
                registerRevealEl={registerRevealEl}
                unregisterRevealEl={unregisterRevealEl}
                renderSwitch={props.renderSwitch}
              />
            </View>
          );
        }}
      </Each>
    </Scroll>
  );
}

function EpisodeWorkOuterRow(props: {
  threadId: string;
  entry: EpisodeWorkOuterEntry;
  searchQuery?: string | null;
  revealTarget: EpisodeRevealTarget | null;
  registerRevealEl: (key: string, node: ViewRef) => void;
  unregisterRevealEl: (key: string, node: ViewRef) => void;
  renderSwitch: (turn: Turn, from: ModelSelection | null, otherConversation: boolean) => JSX.Element;
}) {
  const checklistsEntry = () => (props.entry.kind === "checklists" ? props.entry : null);
  const stepEntry = () => (props.entry.kind === "step" ? props.entry : null);
  return (
    <If
      when={checklistsEntry()}
      else={
        <If when={stepEntry()}>
          {(entry) => (
            <View
              ref={trackRevealEl(
                () => (entry().step.kind === "command_group" ? null : entry().key),
                props.registerRevealEl,
                props.unregisterRevealEl,
              )}
            >
              <EpisodeStepView
                threadId={props.threadId}
                step={entry().step}
                searchQuery={props.searchQuery}
                searchActive={props.revealTarget?.key === entry().key}
                registerRevealEl={props.registerRevealEl}
                unregisterRevealEl={props.unregisterRevealEl}
                renderSwitch={props.renderSwitch}
              />
            </View>
          )}
        </If>
      }
    >
      {(entry) => (
        <View
          ref={trackRevealEl(() => EPISODE_CHECKLIST_REVEAL_KEY, props.registerRevealEl, props.unregisterRevealEl)}
          class="gap-1.5"
        >
          <Each of={entry().checklists}>{(c) => <ChecklistSnapshotCard checklist={c()} active={false} />}</Each>
        </View>
      )}
    </If>
  );
}

function EpisodeStepView(props: {
  threadId: string;
  step: EpisodeStep;
  searchQuery?: string | null;
  searchActive?: boolean;
  registerRevealEl?: (key: string, node: ViewRef) => void;
  unregisterRevealEl?: (key: string, node: ViewRef) => void;
  renderSwitch: (turn: Turn, from: ModelSelection | null, otherConversation: boolean) => JSX.Element;
}) {
  const asStep = <K extends EpisodeStep["kind"]>(kind: K) =>
    props.step.kind === kind ? (props.step as Extract<EpisodeStep, { kind: K }>) : null;
  const reasoningStep = () => {
    if (props.step.kind === "reasoning") {
      return { id: props.step.item.id, text: props.step.item.text, streaming: false };
    }
    if (props.step.kind === "live_reasoning") {
      return { id: props.step.live.itemId, text: props.step.live.text, streaming: true };
    }
    return null;
  };
  return (
    <>
      <If when={asStep("commentary")}>
        {(s) => {
          const actionPort = createThreadUiActionPort(() =>
            s().item.partialSnapshot === true ? undefined : s().item.threadId,
          );
          return (
            <View class="w-full">
              <Markdown
                text={s().item.text}
                threadId={s().item.threadId}
                owner={s().item.id}
                recordedOnly={s().item.partialSnapshot === true}
                uiActionPort={actionPort()}
                searchQuery={props.searchQuery}
                searchActive={props.searchActive}
              />
              <If
                when={(() => {
                  const blocks = s().item.blocks;
                  return blocks && blocks.length > 0 ? blocks : null;
                })()}
              >
                {(blocks) => (
                  <AssistantContentBlocks
                    threadId={s().item.threadId}
                    owner={s().item.id}
                    sourceText={s().item.text}
                    blocks={blocks()}
                  />
                )}
              </If>
            </View>
          );
        }}
      </If>
      <If when={reasoningStep()}>
        {(r) => <Reasoning compact id={r().id} text={r().text} streaming={r().streaming} threadId={props.threadId} />}
      </If>
      <If when={asStep("tool")}>
        {(s) => <ToolCallRow compact item={s().item} liveOutput={s().liveOutput} approval={s().approval} />}
      </If>
      <If when={asStep("command_group")}>
        {(s) => (
          <CommandGroupRow
            threadId={props.threadId}
            groupKey={s().key}
            items={s().items}
            registerRevealEl={props.registerRevealEl}
            unregisterRevealEl={props.unregisterRevealEl}
          />
        )}
      </If>
      <If when={asStep("request")}>
        {(s) => (
          <Each of={[s().key]} key={(key) => key}>
            {() => <RequestCard record={s().request} />}
          </Each>
        )}
      </If>
      <If when={asStep("wake")}>
        {(s) => (
          <WakeNotice
            text={s().item.text}
            taskId={s().item.taskId}
            references={s().item.references}
            threadId={s().item.threadId}
            turnId={s().item.turnId}
          />
        )}
      </If>
      <If when={asStep("switch")}>{(s) => props.renderSwitch(s().turn, s().from, s().otherConversation)}</If>
    </>
  );
}

/**
 * Borderless single-line delegation row in a chronological delegation wave:
 * `[ProviderIcon] <model>  <title>  [续接 N 次]   #N   <status> <duration>  ›`
 * Clicking opens the child conversation directly in the right workbench; hovering/pressing prefetches its history.
 */
function CompactAgentRow(props: { task: Task; superseded?: boolean; followups: number; highlighted?: boolean }) {
  const task = () => props.task;
  const visible = contentVisible();
  const childExists = () => orchestration().threads.has(task().childThreadId);
  const childDeleted = () => !childExists() && childWasMade(task());
  // When superseded by a follow-up in a later episode, live status & cumulative workMs belong to that later generation.
  const showOutcome = () => props.superseded !== true;
  const selection = () => (showOutcome() ? taskModel(task()) : task().target);
  const isRunning = () => showOutcome() && task().status === "running";
  const canStop = () => showOutcome() && (task().status === "running" || task().status === "pending_approval");
  const isSelected = () => visibleConversation()?.threadId === task().childThreadId;

  const now = signal(Date.now());
  effect(() => {
    if (!visible() || !isRunning() || task().startedAt === null) return;
    now.set(Date.now());
    const timer = setInterval(() => now.set(Date.now()), 1000);
    cleanup(() => clearInterval(timer));
  });

  const hovered = signal(false);
  let lastChildId = untracked(() => task().childThreadId);
  effect(() => {
    const nextChildId = task().childThreadId;
    if (nextChildId === lastChildId) return;
    lastChildId = nextChildId;
    if (untracked(hovered)) hovered.set(false);
  });
  const hoverTarget = computed(() => (hovered() && childExists() && !isSelected() ? task().childThreadId : null));
  effect(() => {
    const id = hoverTarget();
    if (!id) return;
    const timer = setTimeout(() => prefetchConversation(id), 75);
    cleanup(() => clearTimeout(timer));
  });

  const elapsed = () => {
    if (!showOutcome()) return null;
    const tsk = task();
    const ms = taskElapsedMs(tsk, isRunning() ? now() : (tsk.completedAt ?? Date.now()));
    if (ms === null) return null;
    return isRunning() ? formatElapsed(ms) : formatDuration(ms);
  };
  const status = () => TASK_STATUS[task().status];
  const disabledTooltip = () => {
    if (childExists()) return undefined;
    const tsk = task();
    if (tsk.status === "pending_approval") return <TooltipText text={t("delegations.pendingChildTooltip")} />;
    if (tsk.error) {
      const text = formatTurnError(tsk.error, taskErrorProvider(tsk)) ?? tsk.error;
      return <TooltipText text={text} />;
    }
    return undefined;
  };
  const followupLabel = () =>
    props.followups > 0
      ? tp("conversation.delegationFollowups.one", "conversation.delegationFollowups.other", props.followups)
      : null;
  const taskTargetLabel = () => (task().number > 0 ? `#${task().number} ${task().title}` : task().title);

  return (
    <View class="-mx-1.5 flex-row items-center gap-0.5">
      <PressSurface
        accessibilityLabel={[
          childExists()
            ? t("session.openChildSessionWithModel", { model: modelLabelOf(selection()), title: task().title })
            : childDeleted()
              ? t("session.childSessionDeletedSuffix", { model: modelLabelOf(selection()), title: task().title })
              : `${modelLabelOf(selection())} ${task().title}`,
          task().number > 0 ? `#${task().number}` : null,
          followupLabel(),
          showOutcome() ? status().label : null,
        ]
          .filter(Boolean)
          .join(t("checklist.listJoiner"))}
        selected={isSelected()}
        disabled={!childExists()}
        tooltip={disabledTooltip()}
        onMouseEnter={() => hovered.set(true)}
        onMouseLeave={() => hovered.set(false)}
        onPressDown={() => {
          if (childExists()) prefetchConversation(task().childThreadId);
        }}
        onPress={(event) => openDelegation(task(), event.modifiers.shift)}
        class={`group min-w-0 flex-1 flex-row items-center gap-2 ${RADIUS.lg} px-1.5 py-[5px] ${
          props.highlighted ? "bg-primary/15" : ""
        } ${childExists() ? "hover:bg-accent selected:bg-accent/70" : "opacity-75"}`}
      >
        <View class="w-4 shrink-0 items-center justify-center">
          <ProviderIcon provider={selection().provider} size={15} />
        </View>
        <Text class={`shrink-0 ${uiText(13.5, 500)} text-foreground`}>{modelLabelOf(selection())}</Text>
        {/* Only the original target and latest generation have reliable speed snapshots. */}
        <If when={showOutcome() || props.followups === 0}>
          <TaskSpeed selection={selection()} />
        </If>
        <Text
          class={`line-clamp-1 min-w-0 flex-1 ${uiText(13.5)} text-muted-foreground ${
            childExists() ? "group-hover:text-foreground group-selected:text-foreground" : ""
          }`}
        >
          {task().title}
        </Text>
        <If when={followupLabel()}>
          {(label) => <Text class={`shrink-0 ${uiText("xs")} tabular-nums text-faint`}>{label()}</Text>}
        </If>
        <If when={task().number > 0}>
          <Text class={`shrink-0 ${uiText("xs")} tabular-nums text-faint`}>{`#${task().number}`}</Text>
        </If>
        <If when={showOutcome()}>
          <If
            when={isRunning()}
            else={
              <If when={task().status === "completed"} else={<Tag tone={status().tone} label={status().label} />}>
                <Icon name="check" size={12} class="shrink-0 text-success" />
              </If>
            }
          >
            <ThinkingOrb size={13} />
          </If>
        </If>
        <If when={elapsed()}>
          {(duration) => <Text class={`shrink-0 ${uiText(12.5)} tabular-nums text-faint`}>{duration()}</Text>}
        </If>
        <If
          when={childExists()}
          else={
            <If when={childDeleted()}>
              <Text class={`shrink-0 ${uiText("xs")} text-faint`}>{t("session.deleted")}</Text>
            </If>
          }
        >
          <Icon name="chevronRight" size={12} class="shrink-0 text-faint group-hover:text-muted-foreground" />
        </If>
      </PressSurface>
      <If when={canStop()}>
        <IconButton
          icon="stop"
          label={t("conversation.stopTaskA11y", { target: taskTargetLabel() })}
          size="2xs"
          tooltip={t("delegationBlock.stopTask")}
          class="hover:text-destructive"
          onPress={() => void cancelTask(task().id, task().generation)}
        />
      </If>
    </View>
  );
}

/** Restrained tail row when the parent thread has no running turn while waiting for delegated tasks. */
export function WaitingDelegationsRow(props: { count: number }) {
  return (
    <View class="h-7 flex-row items-center gap-2">
      <View class="w-4 shrink-0 items-center justify-center">
        <ThinkingOrb size={16} />
      </View>
      <Text class={`${uiText("sm", 400, 20)} text-faint`}>
        {props.count === 1
          ? t("conversation.waitingDelegation")
          : tp("conversation.waitingDelegations.one", "conversation.waitingDelegations.other", props.count)}
      </Text>
    </View>
  );
}
