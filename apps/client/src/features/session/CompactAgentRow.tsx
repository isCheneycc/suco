// Borderless single-line delegation row and shared task status / speed presentation:
// `[ProviderIcon] <model> [speed]  <title>  [续接 N 次]   #N   <status> <duration>  ›`
// Used by both chronological delegation waves (`DelegationsRow`) and standalone `task` rows so every
// Suco delegation in the message stream shares one compact interaction: click to open the child thread
// in the right workbench, hover/press to prefetch, and stop in place while active.
import { contentVisible } from "../../platform/visibility.ts";
import { cleanup, computed, effect, signal, Text, untracked, View } from "nsh";
import type { ModelSelection, Task } from "@suco/protocol/client";
import { uiText } from "../../platform/fonts.ts";
import { t, tp } from "../../platform/i18n.ts";
import {
  Icon,
  IconButton,
  PressSurface,
  ProviderIcon,
  RADIUS,
  Tag,
  type TagTone,
  ThinkingOrb,
  TooltipText,
} from "../../components/index.ts";
import { prefetchConversation } from "../../stores/conversations.ts";
import { childWasMade, taskElapsedMs, taskErrorProvider } from "../../stores/delegations.ts";
import { formatDuration, formatElapsed } from "../../stores/episodes.ts";
import { formatTurnError } from "../../stores/errors.ts";
import { orchestration, providers } from "../../stores/host.ts";
import { modelLabelOf, taskModel } from "../../stores/modelNames.ts";
import { visibleConversation } from "../../stores/workbenchState.ts";
import { openDelegation } from "../side/side.ts";
import { cancelTask } from "./actions.ts";
import { speedIconFor } from "./SpeedControl.tsx";

export const TASK_STATUS: Record<Task["status"], { readonly label: string; tone: TagTone }> = {
  pending_approval: {
    get label() {
      return t("delegationBlock.status.pending_approval");
    },
    tone: "warning",
  },
  running: {
    get label() {
      return t("delegationBlock.status.running");
    },
    tone: "neutral",
  },
  completed: {
    get label() {
      return t("delegationBlock.status.completed");
    },
    tone: "success",
  },
  failed: {
    get label() {
      return t("delegationBlock.status.failed");
    },
    tone: "danger",
  },
  interrupted: {
    get label() {
      return t("delegationBlock.status.interrupted");
    },
    tone: "neutral",
  },
  cancelled: {
    get label() {
      return t("delegationBlock.status.cancelled");
    },
    tone: "neutral",
  },
  denied: {
    get label() {
      return t("delegationBlock.status.denied");
    },
    tone: "neutral",
  },
};

export function TaskSpeed(props: { selection: ModelSelection }) {
  const selection = () => props.selection;
  const icon = () => speedIconFor(selection().speed ?? "");
  const label = () => {
    const { provider, model, speed } = selection();
    return (
      providers()
        ?.find((p) => p.provider === provider)
        ?.models?.find((m) => m.id === model)
        ?.speeds.find((tier) => tier.id === speed)?.label ?? speed
    );
  };
  return (
    <If when={selection().speed}>
      <If
        when={icon()}
        else={<Text class={`line-clamp-1 max-w-24 ${uiText("xs")} text-muted-foreground`}>{label()}</Text>}
      >
        {(name) => <Icon name={name()} size={12} class="shrink-0 text-primary" />}
      </If>
    </If>
  );
}

/**
 * Borderless single-line delegation row in a chronological delegation wave or standalone `task` row:
 * `[ProviderIcon] <model>  <title>  [续接 N 次]   #N   <status> <duration>  ›`
 * Clicking opens the child conversation directly in the right workbench; hovering/pressing prefetches its history.
 */
export function CompactAgentRow(props: {
  task: Task;
  superseded?: boolean;
  followups?: number;
  highlighted?: boolean;
}) {
  const task = () => props.task;
  const followups = () => props.followups ?? 0;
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
    followups() > 0
      ? tp("conversation.delegationFollowups.one", "conversation.delegationFollowups.other", followups())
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
        <If when={showOutcome() || followups() === 0}>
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
