// Request episode work row and chronological delegation wave row (Scheme 2 + bounded scroll):
// - While working (`live: true`): provider-agnostic header switching cleanly between `ThinkingOrb` (thinking/waiting)
//   and semantic action icons (reading, searching, web, researching, editing, running commands…), with a non-interactive
//   1-3 line live action tail beneath when collapsed. Clicking the header expands the bounded 1-level flat timeline.
// - Once settled (`live: false`): `用时 <时长>` header (falling back to a short summary when duration is
//   unavailable), expandable to the same borderless bounded 1-level timeline.
// - Delegation waves render as their own chronological timeline rows (`DelegationsRow` / `CompactAgentRow`) at the
//   exact point they were dispatched, so work always appends downward without inserting above earlier steps.
import { uiText } from "../../platform/fonts.ts";
import { contentVisible } from "../../platform/visibility.ts";
import {
  cleanup,
  computed,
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
  UI_BLOCK_FENCE_LANGUAGE,
} from "@suco/protocol/client";
import {
  PressSurface,
  Chevron,
  Icon,
  IconButton,
  ProviderIcon,
  RADIUS,
  ShimmerText,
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
import { type LiveActivityEntry, type LiveEpisodeActivity, liveActivityEntryIcon } from "../../stores/liveActivity.ts";
import { orchestration } from "../../stores/host.ts";
import { visibleConversation } from "../../stores/workbenchState.ts";
import { modelLabelOf, taskModel } from "../../stores/modelNames.ts";
import { openDelegation } from "../side/side.ts";
import { cancelTask } from "./actions.ts";
import { TaskSpeed, TASK_STATUS } from "./DelegationBlock.tsx";
import {
  isEpisodeDelegationsExpanded,
  isEpisodeExpanded,
  setEpisodeDelegationsOpen,
  setEpisodeOpen,
} from "./expanded.ts";
import { MessageImages } from "./Images.tsx";
import { cachedDocumentExtensionCount, Markdown } from "../markdown/index.ts";
import { openResolvedFile } from "../workbench/openFile.ts";
import { AssistantContentBlocks } from "./blocks/NativeUiBlock.tsx";
import { EPISODE_STEP, Reasoning, ToolCallRow, WakeNotice } from "./Message.tsx";
import { createThreadUiActionPort } from "./uiActionPort.ts";
import { RequestCard } from "./RequestCard.tsx";
import { OUTCOME } from "./ToolGroup.tsx";
import { ChecklistSnapshotCard } from "./dock/ChecklistSnapshotCard.tsx";
import { t, tp } from "../../platform/i18n.ts";

/** Explicit inner step target to reveal inside an expanded episode scroll container. */
export interface EpisodeRevealTarget {
  key: string;
  seq: number;
}

/**
 * Collapsible work section of a live or settled request episode.
 * Single-level steps indented to the live headline, without a vertical guide; header stays a fixed `h-7` across all live/settled
 * transitions with zero unmount/remount, and respects manual expansion (never auto-expanded by `⌘F`).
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
  const checklists = () => props.checklists ?? [];
  const canExpand = () => props.steps.length > 0 || checklists().length > 0;
  const open = () => canExpand() && isEpisodeExpanded(props.episodeId, props.innerKeys);
  const liveActivity = () => (props.live ? props.liveActivity : undefined);
  const headline = () => liveActivity()?.headline ?? props.summary;
  const actionIcon = () => {
    const act = liveActivity();
    return act && act.mode === "working" ? act.icon : null;
  };
  const liveTail = () => liveActivity()?.tail ?? [];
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
        <If
          when={actionIcon()}
          else={
            <If when={props.spinning}>
              <ThinkingOrb size={16} />
            </If>
          }
        >
          {(icon) => <Icon name={icon()} size={16} class={props.spinning ? "text-muted-foreground" : "text-faint"} />}
        </If>
        <If
          when={props.spinning && !reduceMotion()}
          else={
            <Text
              class={`line-clamp-1 min-w-0 shrink ${uiText("sm", 400, 20)} tabular-nums text-faint ${
                canExpand() ? "group-hover:text-foreground" : ""
              }`}
            >
              {headline()}
            </Text>
          }
        >
          <View class="min-w-0 shrink flex-row">
            <ShimmerText
              text={headline()}
              class={`${uiText("sm", 400, 20)} text-faint ${canExpand() ? "group-hover:text-foreground" : ""}`}
              lightClass={`${uiText("sm", 400, 20)} text-foreground`}
            />
          </View>
        </If>
        <Each of={outcomes()}>{(o) => <Text class={`shrink-0 ${uiText("xs")} ${o().tone}`}>{o().text}</Text>}</Each>
        <If when={canExpand()}>
          <Chevron open={open()} size={12} tint="text-faint group-hover:text-foreground" class="shrink-0" />
        </If>
      </BaseButton>
      {/* One shared inset for the preview and timeline, outside the scroll viewport's hover padding. */}
      <If when={open() || (props.live && liveTail().length > 0)}>
        <View class="pl-6">
          <If when={open()} else={<LiveActivityTail entries={liveTail()} />}>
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
          </If>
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

function LiveActivityTail(props: { entries: readonly LiveActivityEntry[] }) {
  return (
    <View class="gap-0.5">
      {/* Position-keyed slots (`key="index"`) update text/icons in place across the 3-line sliding window without
          destroying/recreating native views or toggling compositing opacity layers on every step. */}
      <Each of={props.entries} key="index">
        {(entry) => {
          const iconName = () => liveActivityEntryIcon(entry());
          const tone = () => {
            const s = entry().status;
            if (s === "running") return "text-muted-foreground";
            if (s === "failed") return "text-destructive/80";
            return "text-faint";
          };
          return (
            <View class={`h-5 flex-row items-center ${EPISODE_STEP.gap}`}>
              <View class={`${EPISODE_STEP.slot} shrink-0 items-center justify-center`}>
                <Icon name={iconName()} size={EPISODE_STEP.icon} class={tone()} />
              </View>
              <Text class={`line-clamp-1 min-w-0 flex-1 ${uiText(13, 400, 18)} ${tone()}`}>{entry().label}</Text>
            </View>
          );
        }}
      </Each>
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

  const tryFollow = (stepKey: string) => {
    const node = stepEls.get(stepKey);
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
          let el: ViewRef | undefined;
          cleanup(() => {
            if (el !== undefined && stepEls.get(stepKey) === el) stepEls.delete(stepKey);
          });
          return (
            <View
              ref={(node) => {
                el = node;
                stepEls.set(stepKey, node);
                if (pendingReveal?.key === stepKey) tryReveal(pendingReveal);
                else if (pendingFollowKey === stepKey && untracked(() => props.live) && follow.pinned) {
                  tryFollow(stepKey);
                }
              }}
            >
              <EpisodeStepView
                threadId={props.threadId}
                step={step()}
                searchQuery={props.searchQuery}
                searchActive={props.revealTarget?.key === step().key}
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
                precompiledUi={s().item.precompiledUi}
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
                    blocks={blocks()}
                    precompiledUi={s().item.precompiledUi}
                    fencedUiCount={cachedDocumentExtensionCount(s().item.text, UI_BLOCK_FENCE_LANGUAGE)}
                    actionPort={actionPort()}
                    onOpenFile={
                      s().item.threadId.trim() !== ""
                        ? (path, line) => {
                            const tid = s().item.threadId.trim();
                            if (!tid) return;
                            void openResolvedFile(tid, path, { line });
                          }
                        : undefined
                    }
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
