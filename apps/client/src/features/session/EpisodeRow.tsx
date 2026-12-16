// Request episode row (Scheme A + Batch 2b/2c):
// - While working (`live: true`): single-line in-place abstract activity bar (`ThinkingOrb` + `ShimmerText` + light
//   chevron) that never stacks rows, expandable on click to the strictly 1-level flat timeline of steps so far.
// - Once settled (`live: false`): `用时 <时长>` header (falling back to a short summary when duration is
//   unavailable) above the final reply, expandable to the same borderless 1-level timeline, with commentary in normal
//   body foreground typography and borderless single-line completed Agent rows (single click opens the right panel).
import { uiText } from "../../platform/fonts.ts";
import { type JSX, reduceMotion, Text, View } from "nsh";
import { Button as BaseButton } from "nsh/base";
import type { ResourceRef, ModelSelection, Task, Turn, TurnChecklist } from "@suco/protocol";
import { PressSurface, Chevron, Icon, ProviderIcon, ShimmerText, Tag, ThinkingOrb } from "../../components/index.ts";
import type { EpisodeStep, ToolOutcome } from "../../stores/conversation.ts";
import { childWasMade, taskElapsedMs } from "../../stores/delegations.ts";
import { formatDuration } from "../../stores/episodes.ts";
import { orchestration, providers } from "../../stores/host.ts";
import { providerAccent } from "../../stores/providerMeta.ts";
import { openDelegation } from "../side/side.ts";
import { modelLabelOf, TASK_STATUS } from "./DelegationBlock.tsx";
import { isEpisodeExpanded, setEpisodeOpen } from "./expanded.ts";
import { MessageImages } from "./Images.tsx";
import { Markdown, Reasoning, ToolCallRow, WakeNotice } from "./Message.tsx";
import { RequestCard } from "./RequestCard.tsx";
import { OUTCOME } from "./ToolGroup.tsx";
import { ChecklistSnapshotCard } from "./dock/ChecklistSnapshotCard.tsx";
import { t, tp } from "../../platform/i18n.ts";

/**
 * Collapsible work section of a live or settled request episode.
 * Strictly 1 level, flush left with no vertical guide line; header stays a fixed `h-7` across all live/settled
 * transitions with zero unmount/remount, and respects manual expansion (never auto-expanded by `⌘F`).
 */
export function EpisodeRow(props: {
  threadId: string;
  episodeId: string;
  live: boolean;
  spinning: boolean;
  summary: string;
  outcomes: readonly ToolOutcome[];
  steps: readonly EpisodeStep[];
  images: readonly ResourceRef[];
  innerKeys: readonly string[];
  checklists?: readonly TurnChecklist[];
  checklistFailed?: number;
  renderSwitch: (turn: Turn, from: ModelSelection | null, otherConversation: boolean) => JSX.Element;
}) {
  const checklists = () => props.checklists ?? [];
  const canExpand = () => props.steps.length > 0 || checklists().length > 0;
  const open = () => canExpand() && isEpisodeExpanded(props.episodeId, props.innerKeys);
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
        accessibilityLabel={[props.summary, ...outcomes().map((o) => o.text)].join(t("checklist.listJoiner"))}
        disabled={!canExpand()}
        expanded={canExpand() ? open() : undefined}
        onPress={() => {
          if (canExpand()) setEpisodeOpen(props.episodeId, !open());
        }}
        class={`group h-7 max-w-full flex-row items-center gap-2 self-start ${canExpand() ? "cursor-pointer" : ""}`}
      >
        <If when={props.spinning}>
          <View class="w-4 shrink-0 items-center justify-center">
            <ThinkingOrb size={16} />
          </View>
        </If>
        <If
          when={props.spinning && !reduceMotion()}
          else={
            <Text
              class={`line-clamp-1 min-w-0 shrink ${uiText("sm", 400, 20)} tabular-nums text-faint ${
                canExpand() ? "group-hover:text-foreground" : ""
              }`}
            >
              {props.summary}
            </Text>
          }
        >
          <View class="min-w-0 shrink flex-row">
            <ShimmerText
              text={props.summary}
              class={`${uiText("sm", 400, 20)} text-faint ${canExpand() ? "group-hover:text-foreground" : ""}`}
              lightClass={`${uiText("sm", 400, 20)} text-foreground`}
            />
          </View>
        </If>
        <Each of={outcomes()}>{(o) => <Text class={`shrink-0 ${uiText("xs")} ${o().tone}`}>{o().text}</Text>}</Each>
        <If when={canExpand()}>
          <Chevron
            open={open()}
            size={12}
            tint={canExpand() ? "text-faint group-hover:text-foreground" : "text-faint"}
            class="shrink-0"
          />
        </If>
      </BaseButton>
      {/* Screenshots produced by tools stay visible even while the episode work fold is collapsed. */}
      <If when={!open() && props.images.length > 0}>
        <MessageImages threadId={props.threadId} tool images={props.images} align="start" />
      </If>
      <If when={open()}>
        <View class="gap-1.5">
          <Each of={checklists()}>{(c) => <ChecklistSnapshotCard checklist={c()} active={false} />}</Each>
          <Each of={props.steps} key={(step) => step.key}>
            {(step) => <EpisodeStepView step={step()} renderSwitch={props.renderSwitch} />}
          </Each>
        </View>
      </If>
    </View>
  );
}

function EpisodeStepView(props: {
  step: EpisodeStep;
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
        {(s) => <Markdown text={s().item.text} threadId={s().item.threadId} owner={s().item.id} />}
      </If>
      <If when={reasoningStep()}>{(r) => <Reasoning id={r().id} text={r().text} streaming={r().streaming} />}</If>
      <If when={asStep("tool")}>
        {(s) => <ToolCallRow item={s().item} liveOutput={s().liveOutput} approval={s().approval} />}
      </If>
      <If when={asStep("task")}>{(s) => <CompactAgentRow task={s().task} superseded={s().superseded} />}</If>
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
 * Borderless single-line completed delegation row inside an expanded episode:
 * `[ProviderIcon] <model>  <title>   #N   ✓ <workMs>  ›`
 * Clicking anywhere on the row opens the child conversation directly in the right side panel (no inline card).
 */
function CompactAgentRow(props: { task: Task; superseded?: boolean }) {
  const task = () => props.task;
  const childExists = () => orchestration().threads.has(task().childThreadId);
  const childDeleted = () => !childExists() && childWasMade(task());
  // When superseded by a follow-up in a later episode, live status & cumulative workMs belong to that later generation.
  const showOutcome = () => props.superseded !== true;
  const elapsed = () => {
    if (!showOutcome()) return null;
    const ms = taskElapsedMs(task(), task().completedAt ?? Date.now());
    return ms === null ? null : formatDuration(ms);
  };
  const status = () => TASK_STATUS[task().status];
  return (
    <PressSurface
      accessibilityLabel={
        childExists()
          ? t("session.openChildSessionWithModel", { model: modelLabelOf(task().target), title: task().title })
          : childDeleted()
            ? t("session.childSessionDeletedSuffix", { model: modelLabelOf(task().target), title: task().title })
            : `${modelLabelOf(task().target)} ${task().title}`
      }
      disabled={!childExists()}
      onPress={(event) => openDelegation(task(), event.modifiers.shift)}
      class={`group -mx-1.5 flex-row items-center gap-2 rounded-[7px] px-1.5 py-[5px] ${
        childExists() ? "hover:bg-accent" : "opacity-75"
      }`}
    >
      <View class="w-4 shrink-0 items-center justify-center">
        <ProviderIcon provider={task().target.provider} size={15} />
      </View>
      <Text
        class={`shrink-0 ${uiText(13.5, 500)} ${
          providerAccent(task().target.provider, providers()) === "primary" ? "text-primary" : "text-foreground"
        }`}
      >
        {modelLabelOf(task().target)}
      </Text>
      <Text
        class={`line-clamp-1 min-w-0 flex-1 ${uiText(13.5)} text-muted-foreground ${
          childExists() ? "group-hover:text-foreground" : ""
        }`}
      >
        {task().title}
      </Text>
      <If when={task().number > 0}>
        <Text class={`shrink-0 ${uiText("xs")} tabular-nums text-faint`}>{`#${task().number}`}</Text>
      </If>
      <If when={showOutcome()}>
        <If when={task().status === "completed"} else={<Tag tone={status().tone} label={status().label} />}>
          <Icon name="check" size={12} class="shrink-0 text-success" />
        </If>
      </If>
      <If when={elapsed()}>
        {(duration) => (
          <Text
            class={`shrink-0 ${uiText(12.5)} tabular-nums ${task().status === "completed" ? "text-success" : "text-faint"}`}
          >
            {duration()}
          </Text>
        )}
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
