// Request episode work row and chronological delegation wave row:
// - While working (`live: true`): single 28px (`h-7`) expandable header combining continuous-phase shimmer with
//   localized transitions (same-action target swap ~220ms, action swap + icon fade ~220ms, repeated command count
//   digit roll ~180ms). Clicking the header expands the bounded 1-level flat timeline.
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
import { Button as BaseButton } from "nsh/base";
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
  type ToolOutcome,
} from "../../stores/conversation.ts";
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
  classifyLiveHeadlineTransition,
  type LiveEpisodeActivity,
  type LiveHeadlineDisplay,
  type LiveHeadlineSnapshot,
} from "../../stores/liveActivity.ts";
import { commandGroupLabel, displayCommand, plainHeadlineDisplay } from "../../stores/toolDisplay.ts";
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
import { CompactionRow, EPISODE_STEP, Reasoning, ToolCallRow, WakeNotice } from "./Message.tsx";
import { createThreadUiActionPort } from "./uiActionPort.ts";
import { RequestCard } from "./RequestCard.tsx";
import { OUTCOME } from "./ToolGroup.tsx";
import { ChecklistSnapshotCard } from "./dock/ChecklistSnapshotCard.tsx";
import { t, tp } from "../../platform/i18n.ts";

const LIVE_ACTION_TRANSITION_MS = 220;
const LIVE_COUNT_TRANSITION_MS = 180;
const LIVE_ROLL_DISTANCE = 10;
const LIVE_TRANSITION_EASING = Easing.bezier(0.23, 1, 0.32, 1);

/** Explicit inner step target to reveal inside an expanded episode scroll container. */
export interface EpisodeRevealTarget {
  key: string;
  seq: number;
}

/**
 * Collapsible work section of a live or settled request episode.
 * Default collapsed live view is a single 28px (`h-7`) header with continuous shimmer and localized transitions;
 * header stays a fixed `h-7` across all live/settled transitions with zero unmount/remount, and respects manual
 * expansion (never auto-expanded by `⌘F`).
 */
export function EpisodeRow(props: {
  threadId: string;
  episodeId: string;
  live: boolean;
  spinning: boolean;
  summary: string;
  liveActivity?: LiveEpisodeActivity;
  outcomes: readonly ToolOutcome[];
  steps: readonly EpisodeStep[];
  images: readonly ResourceRef[];
  innerKeys: readonly string[];
  checklists?: readonly TurnChecklist[];
  checklistFailed?: number;
  revealTarget?: EpisodeRevealTarget | null;
  searchQuery?: string | null;
  renderSwitch: (turn: Turn, from: ModelSelection | null, otherConversation: boolean) => JSX.Element;
}) {
  const visible = contentVisible();
  const checklists = () => props.checklists ?? [];
  const canExpand = () =>
    episodeCanExpand({
      live: props.live,
      liveActivity: props.liveActivity,
      steps: props.steps,
      checklists: props.checklists,
    });
  const open = () => canExpand() && isEpisodeExpanded(props.episodeId, props.innerKeys);
  const liveActivity = () => (props.live ? props.liveActivity : undefined);
  const display = computed<LiveHeadlineDisplay>(
    () => liveActivity()?.display ?? plainHeadlineDisplay("summary", props.summary),
  );
  const headline = () => display().text;
  const actionIcon = () => {
    const act = liveActivity();
    return act && act.mode === "working" ? act.icon : null;
  };
  const outcomes = () => [
    ...props.outcomes.map((o) => ({ text: OUTCOME[o.status].label(o.n), tone: OUTCOME[o.status].tone })),
    ...((props.checklistFailed ?? 0) > 0
      ? [
          {
            text: tp("checklist.failedSteps.one", "checklist.failedSteps.other", props.checklistFailed!),
            tone: "text-destructive",
          },
        ]
      : []),
  ];

  // Local live header transition state (reset immediately on cell recycling across `episodeId`, reduced motion,
  // offscreen/background state, or settling; never replays per streaming token on the same `sourceId`).
  const activeTransition = signal<{ kind: "action" | "target" | "count"; outgoing: string } | null>(null);
  const transitionKind = computed(() => activeTransition()?.kind ?? "none");
  const progress = new AnimatedValue(1);
  const iconOpacity = new AnimatedValue(1);
  const enterY = progress.interpolate({ inputRange: [0, 1], outputRange: [LIVE_ROLL_DISTANCE, 0] });
  const exitY = progress.interpolate({ inputRange: [0, 1], outputRange: [0, -LIVE_ROLL_DISTANCE] });
  const exitOpacity = progress.interpolate({ inputRange: [0, 1], outputRange: [1, 0] });

  let prevSnapshot: LiveHeadlineSnapshot | null = null;
  let runningAnim: { stop(): void } | null = null;
  let animGeneration = 0;

  const stopTransition = () => {
    animGeneration++;
    runningAnim?.stop();
    runningAnim = null;
    progress.set(1);
    iconOpacity.set(1);
    if (untracked(activeTransition) !== null) activeTransition.set(null);
  };

  cleanup(() => {
    animGeneration++;
    runningAnim?.stop();
    runningAnim = null;
  });

  effect(() => {
    const act = liveActivity();
    const next: LiveHeadlineSnapshot = {
      episodeId: props.episodeId,
      live: props.live,
      sourceId: act?.sourceId ?? null,
      icon: act && act.mode === "working" ? act.icon : null,
      display: display(),
    };
    const canAnimate = props.spinning && !reduceMotion() && visible() && isAppForeground();
    const prev = prevSnapshot;
    prevSnapshot = next;

    const transition = classifyLiveHeadlineTransition(prev, next);
    if (transition.kind === "none" || !canAnimate || prev === null) {
      if (!canAnimate || prev === null || prev.episodeId !== next.episodeId || !prev.live || !next.live) {
        stopTransition();
      }
      return;
    }

    const outgoing =
      transition.kind === "count" && prev.display.kind === "count"
        ? prev.display.countText
        : transition.kind === "target" && prev.display.kind === "target"
          ? prev.display.target
          : prev.display.text;

    const gen = ++animGeneration;
    runningAnim?.stop();
    activeTransition.set({ kind: transition.kind, outgoing });
    progress.set(0);
    iconOpacity.set(transition.iconChanged ? 0 : 1);

    const duration = transition.kind === "count" ? LIVE_COUNT_TRANSITION_MS : LIVE_ACTION_TRANSITION_MS;
    const anim = transition.iconChanged
      ? Animated.parallel([
          Animated.timing(progress, { toValue: 1, duration, easing: LIVE_TRANSITION_EASING }),
          Animated.timing(iconOpacity, { toValue: 1, duration, easing: LIVE_TRANSITION_EASING }),
        ])
      : Animated.timing(progress, { toValue: 1, duration, easing: LIVE_TRANSITION_EASING });

    runningAnim = anim;
    void anim.start().then(() => {
      if (animGeneration !== gen) return;
      runningAnim = null;
      activeTransition.set(null);
    });
  });

  const renderHeadline = (textClass: () => string) => (
    <View class="h-5 min-w-0 shrink flex-row items-center overflow-hidden">
      {(() => {
        const kind = transitionKind();
        if (kind === "count") {
          const countPart = () => {
            const d = display();
            return d.kind === "count" ? d : null;
          };
          return (
            <View class="h-5 min-w-0 shrink flex-row items-center overflow-hidden">
              <If when={countPart()?.before}>
                {(before) => <Text class={`shrink-0 ${textClass()}`}>{before()}</Text>}
              </If>
              <View class="h-5 shrink-0 justify-center overflow-hidden">
                <Text
                  class={`tabular-nums ${textClass()}`}
                  style={{ opacity: progress, transform: [{ translateY: enterY }] }}
                >
                  {countPart()?.countText ?? display().text}
                </Text>
                <View
                  class="absolute inset-0 justify-center overflow-hidden"
                  style={{ pointerEvents: "none", opacity: exitOpacity, transform: [{ translateY: exitY }] }}
                >
                  <Text class={`tabular-nums ${textClass()}`}>{activeTransition()?.outgoing ?? ""}</Text>
                </View>
              </View>
              <If when={countPart()?.after}>{(after) => <Text class={`shrink-0 ${textClass()}`}>{after()}</Text>}</If>
            </View>
          );
        }
        if (kind === "target") {
          const targetPart = () => {
            const d = display();
            return d.kind === "target" ? d : null;
          };
          return (
            <View class="h-5 min-w-0 shrink flex-row items-center overflow-hidden">
              <If when={targetPart()?.before}>
                {(before) => <Text class={`shrink-0 ${textClass()}`}>{before()}</Text>}
              </If>
              <View class="h-5 min-w-0 shrink justify-center overflow-hidden">
                <Text
                  class={`line-clamp-1 ${textClass()}`}
                  style={{ opacity: progress, transform: [{ translateY: enterY }] }}
                >
                  {targetPart()?.target ?? display().text}
                </Text>
                <View
                  class="absolute inset-0 justify-center overflow-hidden"
                  style={{ pointerEvents: "none", opacity: exitOpacity, transform: [{ translateY: exitY }] }}
                >
                  <Text class={`line-clamp-1 ${textClass()}`}>{activeTransition()?.outgoing ?? ""}</Text>
                </View>
              </View>
              <If when={targetPart()?.after}>{(after) => <Text class={`shrink-0 ${textClass()}`}>{after()}</Text>}</If>
            </View>
          );
        }
        if (kind === "action") {
          return (
            <View class="h-5 min-w-0 shrink justify-center overflow-hidden">
              <Text
                class={`line-clamp-1 ${textClass()}`}
                style={{ opacity: progress, transform: [{ translateY: enterY }] }}
              >
                {display().text}
              </Text>
              <View
                class="absolute inset-0 justify-center overflow-hidden"
                style={{ pointerEvents: "none", opacity: exitOpacity, transform: [{ translateY: exitY }] }}
              >
                <Text class={`line-clamp-1 ${textClass()}`}>{activeTransition()?.outgoing ?? ""}</Text>
              </View>
            </View>
          );
        }
        return <Text class={`line-clamp-1 ${textClass()}`}>{display().text}</Text>;
      })()}
    </View>
  );

  return (
    <View class="gap-1.5">
      <BaseButton
        accessibilityLabel={[headline(), ...outcomes().map((o) => o.text)].join(t("checklist.listJoiner"))}
        disabled={!canExpand()}
        expanded={canExpand() ? open() : undefined}
        onPress={() => {
          if (canExpand()) setEpisodeOpen(props.episodeId, !open(), props.threadId);
        }}
        class={`group h-7 max-w-full flex-row items-center gap-2 self-start ${canExpand() ? "cursor-pointer" : ""}`}
      >
        <If when={actionIcon() !== null || props.spinning}>
          <View class="w-4 shrink-0 items-center justify-center" style={{ opacity: iconOpacity }}>
            <If
              when={actionIcon()}
              else={
                <If when={props.spinning}>
                  <ThinkingOrb size={16} />
                </If>
              }
            >
              {(icon) => (
                <Icon name={icon()} size={16} class={props.spinning ? "text-muted-foreground" : "text-faint"} />
              )}
            </If>
          </View>
        </If>
        <ContinuousShimmer
          active={props.spinning}
          baseClass={`${uiText("sm", 400, 20)} tabular-nums text-faint ${
            canExpand() ? "group-hover:text-foreground" : ""
          }`}
          lightClass={`${uiText("sm", 400, 20)} tabular-nums text-foreground`}
          render={renderHeadline}
        />
        <Each of={outcomes()}>{(o) => <Text class={`shrink-0 ${uiText("xs")} ${o().tone}`}>{o().text}</Text>}</Each>
        <If when={canExpand()}>
          <Chevron open={open()} size={12} tint="text-faint group-hover:text-foreground" class="shrink-0" />
        </If>
      </BaseButton>
      <If when={open()}>
        <View class="pl-6">
          {/* Key-isolate the native `<Scroll>` by `episodeId` so virtual `<List>` cell recycling never leaks scroll offset
          across episodes, while preserving continuity as the same episode streams and settles. */}
          <Each of={[props.episodeId]} key={(id) => id}>
            {() => (
              <EpisodeBodyScroll
                threadId={props.threadId}
                live={props.live}
                checklists={checklists()}
                steps={props.steps}
                revealTarget={props.revealTarget ?? null}
                searchQuery={props.searchQuery}
                renderSwitch={props.renderSwitch}
              />
            )}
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
  const open = () => isToggled(props.groupKey);
  const label = () => commandGroupLabel(props.items.length);
  const groupKey = untracked(() => props.groupKey);
  let headerEl: ViewRef | undefined;
  cleanup(() => {
    if (headerEl !== undefined) props.unregisterRevealEl?.(groupKey, headerEl);
  });
  return (
    <View class="gap-1">
      <View
        ref={(node) => {
          headerEl = node;
          props.registerRevealEl?.(groupKey, node);
        }}
      >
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
              const entryKey = untracked(() => entry().key);
              let entryEl: ViewRef | undefined;
              cleanup(() => {
                if (entryEl !== undefined) props.unregisterRevealEl?.(entryKey, entryEl);
              });
              const rawCommand = () => {
                const tool = entry().item.tool;
                if (tool.kind !== "command") return null;
                const cmd = displayCommand(tool);
                return cmd !== "" ? cmd : null;
              };
              const output = () => entry().liveOutput ?? entry().item.output;
              return (
                <View
                  ref={(node) => {
                    entryEl = node;
                    props.registerRevealEl?.(entryKey, node);
                  }}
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
                  <If when={output()}>
                    {(text) => <Text class="font-mono text-xs leading-[18px] text-muted-foreground">{text()}</Text>}
                  </If>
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
      <If when={asStep("compaction")}>{(s) => <CompactionRow compact item={s().item} />}</If>
      <If when={asStep("request")}>{(s) => <RequestCard record={s().request} />}</If>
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
