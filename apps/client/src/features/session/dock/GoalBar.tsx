// Ambient dock layer (Layer 1): the conversation's active goal, migrated from Composer.tsx.
import { uiText } from "../../../platform/fonts.ts";
import { signal, Text, View } from "nsh";
import { Button as BaseButton } from "nsh/base";
import type { Thread, ThreadGoal } from "@suco/protocol";
import { TooltipText } from "../../../components/index.ts";
import { orchestration } from "../../../stores/host.ts";
import { endGoal } from "../actions.ts";

const GOAL_STATUS_TEXT: Record<ThreadGoal["status"], string | null> = {
  active: null,
  paused: "已暂停",
  blocked: "受阻",
  usage_limited: "额度用尽",
  budget_limited: "预算用尽",
};

/**
 * The conversation's goal, one quiet line over the box: a dot, the condition, its rounds, and a way to
 * end it. The last check's reason is over the condition and in the overview.
 */
export function GoalBar(props: { thread: Thread; goal: ThreadGoal }) {
  const busy = signal(false);
  return (
    <View class="min-h-6 flex-row items-center gap-2 px-3" accessibilityLabel="目标">
      <View class={`h-1.5 w-1.5 rounded-full ${props.goal.status === "active" ? "bg-primary" : "bg-faint"}`} />
      <Text
        class={`min-w-0 flex-1 line-clamp-1 ${uiText("xs")} text-muted-foreground`}
        tooltip={
          <TooltipText
            text={
              props.goal.lastReason
                ? `${props.goal.condition}\n上次检查：${props.goal.lastReason}`
                : props.goal.condition
            }
          />
        }
      >
        {`目标：${props.goal.condition}`}
      </Text>
      <If when={GOAL_STATUS_TEXT[props.goal.status]}>
        {(status) => <Text class={`${uiText("xs")} text-faint`}>{status()}</Text>}
      </If>
      <If when={props.goal.iterations > 0}>
        <Text class={`${uiText("xs")} tabular-nums text-faint`}>{`第 ${props.goal.iterations} 轮`}</Text>
      </If>
      <BaseButton
        accessibilityLabel="结束目标"
        disabled={busy()}
        onPress={async () => {
          busy.set(true);
          await endGoal(props.thread.id, props.thread.model.provider, orchestration().activeTurns.has(props.thread.id));
          busy.set(false);
        }}
        class="group min-h-6 justify-center rounded-md px-1.5 hover:bg-accent disabled:opacity-50"
      >
        <Text class={`${uiText("xs")} text-muted-foreground group-hover:text-foreground`}>结束目标</Text>
      </BaseButton>
    </View>
  );
}
