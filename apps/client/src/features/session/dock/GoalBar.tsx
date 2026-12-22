// Ambient dock layer (Layer 1): the conversation's active goal, migrated from Composer.tsx.
import { uiText } from "../../../platform/fonts.ts";
import { signal, Text, View } from "nsh";
import { Button as BaseButton } from "nsh/base";
import type { Thread, ThreadGoal } from "@suco/protocol/client";
import { TooltipText } from "../../../components/index.ts";
import { orchestration } from "../../../stores/host.ts";
import { endGoal } from "../actions.ts";
import { t } from "../../../platform/i18n.ts";

const goalStatusText = (status: ThreadGoal["status"]): string | null =>
  status === "active" ? null : t(`dock.goalStatus.${status}`);

/**
 * The conversation's goal, one quiet line over the box: a dot, the condition, its rounds, and a way to
 * end it. The last check's reason is over the condition and in the overview.
 */
export function GoalBar(props: { thread: Thread; goal: ThreadGoal }) {
  const busy = signal(false);
  return (
    <View class="min-h-6 flex-row items-center gap-2 px-3" accessibilityLabel={t("overview.goalSection")}>
      <View class={`h-1.5 w-1.5 rounded-full ${props.goal.status === "active" ? "bg-primary" : "bg-faint"}`} />
      <Text
        class={`min-w-0 flex-1 line-clamp-1 ${uiText("xs")} text-muted-foreground`}
        tooltip={
          <TooltipText
            text={
              props.goal.lastReason
                ? t("dock.goalTooltipWithReason", {
                    condition: props.goal.condition,
                    reason: props.goal.lastReason,
                  })
                : props.goal.condition
            }
          />
        }
      >
        {t("dock.goalLine", { condition: props.goal.condition })}
      </Text>
      <If when={goalStatusText(props.goal.status)}>
        {(status) => <Text class={`${uiText("xs")} text-faint`}>{status()}</Text>}
      </If>
      <If when={props.goal.iterations > 0}>
        <Text class={`${uiText("xs")} tabular-nums text-faint`}>
          {t("overview.goalRound", { count: props.goal.iterations })}
        </Text>
      </If>
      <BaseButton
        accessibilityLabel={t("dock.endGoal")}
        disabled={busy()}
        onPress={async () => {
          busy.set(true);
          await endGoal(props.thread.id, props.thread.model.provider, orchestration().activeTurns.has(props.thread.id));
          busy.set(false);
        }}
        class="group min-h-6 justify-center rounded-md corner-squircle px-1.5 hover:bg-accent disabled:opacity-50"
      >
        <Text class={`${uiText("xs")} text-muted-foreground group-hover:text-foreground`}>{t("dock.endGoal")}</Text>
      </BaseButton>
    </View>
  );
}
