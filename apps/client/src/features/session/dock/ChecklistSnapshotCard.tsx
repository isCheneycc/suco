// Shared checklist presentation components used by ChecklistDock (expanded drawer), EpisodeRow (settled snapshot),
// and ChecklistSnapshotRow (flat abnormal turn snapshot). Zero new SVGs, pure NSH 0.9.0 native primitives.
import { uiText } from "../../../platform/fonts.ts";
import { Text, View } from "nsh";
import { Button as BaseButton } from "nsh/base";
import type { ChecklistStep, ChecklistStepStatus, TurnChecklist } from "@suco/protocol/client";
import { Chevron, Icon, SURFACE } from "../../../components/index.ts";
import { stepAccessibilityLabel } from "../../../stores/composerDock.ts";
import { isToggled, setToggled } from "../expanded.ts";
import { t } from "../../../platform/i18n.ts";

/**
 * 5-state optical status mark inside a fixed 16pt (`size-4`) slot:
 * - `pending`: faint ring
 * - `in_progress`: Linear-style half-filled progress circle (`inProgress`) when active; degrades to static muted ring when settled/inactive
 * - `completed`: success check icon
 * - `skipped`: faint horizontal dash
 * - `failed`: destructive warning icon
 */
export function ChecklistStatusMark(props: { status: ChecklistStepStatus; active: boolean }) {
  return (
    <View class="size-4 shrink-0 items-center justify-center">
      <If when={props.status === "pending"}>
        <View class="size-2.5 rounded-full border border-faint/70" />
      </If>
      <If when={props.status === "in_progress"}>
        <If when={props.active} else={<View class="size-2.5 rounded-full border border-muted-foreground/60" />}>
          <Icon name="inProgress" size={12} class="text-primary" />
        </If>
      </If>
      <If when={props.status === "completed"}>
        <Icon name="check" size={12} class="text-success" />
      </If>
      <If when={props.status === "skipped"}>
        <View class="h-[1.5px] w-2.5 rounded-full bg-faint" />
      </If>
      <If when={props.status === "failed"}>
        <Icon name="warning" size={12} class="text-destructive" />
      </If>
    </View>
  );
}

/** Renders the ordered checklist rows without outer card chrome (shared by ChecklistDock and ChecklistSnapshotCard). */
export function ChecklistStepsList(props: { steps: readonly ChecklistStep[]; active: boolean }) {
  return (
    <View class="gap-0.5">
      <Each of={props.steps}>
        {(step) => {
          const isRunningHere = () => step().status === "in_progress" && props.active;
          const isFailed = () => step().status === "failed";
          const isSkipped = () => step().status === "skipped";
          const titleTone = () =>
            isRunningHere()
              ? "text-foreground"
              : isFailed()
                ? "text-destructive"
                : isSkipped()
                  ? "text-faint"
                  : "text-muted-foreground";
          return (
            <View accessibilityLabel={stepAccessibilityLabel(step())} class="flex-row items-start gap-2 px-2 py-1">
              <View class="pt-[1px]">
                <ChecklistStatusMark status={step().status} active={props.active} />
              </View>
              <Text
                class={`min-w-0 flex-1 ${uiText(13, isRunningHere() || isFailed() ? 500 : 400, 18)} ${titleTone()}`}
              >
                {step().title}
              </Text>
              <If when={isSkipped()}>
                <Text class={`shrink-0 ${uiText(11.5, 400, 18)} text-faint`}>{t("checklist.status.skipped")}</Text>
              </If>
              <If when={isFailed()}>
                <Text class={`shrink-0 ${uiText(11.5, 400, 18)} text-destructive`}>{t("checklist.status.failed")}</Text>
              </If>
            </View>
          );
        }}
      </Each>
    </View>
  );
}

/** Framed read-only checklist snapshot card for settled `EpisodeRow` expansions and flat turn snapshots. */
export function ChecklistSnapshotCard(props: { checklist: TurnChecklist; active?: boolean }) {
  return (
    <View class={`gap-1 ${SURFACE.card} border border-border/80 bg-card/70 px-1.5 py-1.5`}>
      <If when={props.checklist.explanation}>
        {(explanation) => (
          <Text class={`px-2 pb-0.5 ${uiText("xs", 400, 17)} text-muted-foreground`}>{explanation()}</Text>
        )}
      </If>
      <ChecklistStepsList steps={props.checklist.steps} active={props.active === true} />
    </View>
  );
}

/** Standalone single-line collapsible snapshot row for interrupted/failed/unsettled flat turns. */
export function ChecklistSnapshotRow(props: {
  threadId?: string;
  turnId: string;
  summary: string;
  failedLabel: string | null;
  checklist: TurnChecklist;
}) {
  const key = () => `checklist:${props.turnId}`;
  const open = () => isToggled(key());
  return (
    <View class="gap-1.5">
      <BaseButton
        accessibilityLabel={
          props.failedLabel ? `${props.summary}${t("checklist.listJoiner")}${props.failedLabel}` : props.summary
        }
        expanded={open()}
        onPress={() => setToggled(key(), !open(), props.threadId)}
        class="group h-7 max-w-full flex-row items-center gap-1.5 self-start"
      >
        <Text
          class={`line-clamp-1 min-w-0 shrink ${uiText("sm", 400, 20)} tabular-nums text-faint group-hover:text-foreground`}
        >
          {props.summary}
        </Text>
        <If when={props.failedLabel}>
          {(label) => <Text class={`shrink-0 ${uiText("xs")} text-destructive`}>{label()}</Text>}
        </If>
        <Chevron open={open()} size={12} tint="text-faint group-hover:text-foreground" class="shrink-0" />
      </BaseButton>
      <If when={open()}>
        <ChecklistSnapshotCard checklist={props.checklist} active={false} />
      </If>
    </View>
  );
}
