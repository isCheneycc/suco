// Progress dock layer (Layer 2, Scheme A): real-time collapsible checklist bar & scrollable drawer above ComposerBox.
// Never intercepts Escape and never steals input focus when steps update.
import { uiText } from "../../../platform/fonts.ts";
import { Scroll, Text, View, windowSize } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { Chevron } from "../../../components/index.ts";
import type { ComposerDockProgress } from "../../../stores/composerDock.ts";
import type { Pane } from "../panes.ts";
import { ChecklistStatusMark, ChecklistStepsList } from "./ChecklistSnapshotCard.tsx";
import { t } from "../../../platform/i18n.ts";

const MINI_PROGRESS_WIDTH = 36;

function CountLabel(props: { progress: ComposerDockProgress }) {
  return (
    <View class="shrink-0 flex-row items-center gap-1">
      <Text class={`${uiText("xs")} tabular-nums text-muted-foreground`}>{props.progress.summary.ratioText}</Text>
      <If when={props.progress.summary.skipped > 0}>
        <Text class={`${uiText("xs")} tabular-nums text-faint`}>
          {t("checklist.skippedShort", { count: props.progress.summary.skipped })}
        </Text>
      </If>
      <If when={props.progress.summary.failed > 0}>
        <Text class={`${uiText("xs")} tabular-nums text-destructive`}>
          {t("checklist.failedShort", { count: props.progress.summary.failed })}
        </Text>
      </If>
    </View>
  );
}

/** Live step checklist bar (collapsed) and drawer (expanded) for the active turn in one pane. */
export function ChecklistDock(props: {
  pane: Pane;
  progress: ComposerDockProgress;
  open: boolean;
  onToggle: () => void;
}) {
  const listMaxHeight = () => {
    const cap = props.pane === "side" ? 144 : 192;
    const byWindow = Math.round(windowSize().height * 0.28);
    return Math.max(36, Math.min(cap, byWindow > 0 ? byWindow : cap));
  };

  return (
    <If
      when={props.open}
      else={
        <BaseButton
          accessibilityLabel={props.progress.summary.collapsedAccessibilityLabel}
          expanded={false}
          onPress={props.onToggle}
          class="group min-h-8 w-full flex-row items-center gap-2 rounded-[11px] border border-border bg-secondary/70 px-2.5 hover:bg-accent dark:bg-muted/75 dark:hover:bg-accent"
        >
          <ChecklistStatusMark status={props.progress.summary.leadStatus} active />
          <Text class={`min-w-0 flex-1 line-clamp-1 ${uiText(13)} text-foreground`}>
            {props.progress.summary.label}
          </Text>
          <If when={props.progress.summary.parallelSuffix}>
            {(suffix) => <Text class={`shrink-0 ${uiText("xs")} text-muted-foreground`}>{suffix()}</Text>}
          </If>
          <If when={props.pane === "main"}>
            <View class="h-[3px] w-9 shrink-0 overflow-hidden rounded-full bg-border">
              <View
                class={`h-full rounded-full ${props.progress.summary.progressComplete ? "bg-success" : "bg-primary"}`}
                style={{ width: Math.round(MINI_PROGRESS_WIDTH * props.progress.summary.progressRatio) }}
              />
            </View>
          </If>
          <CountLabel progress={props.progress} />
          <Chevron open={false} size={12} tint="text-faint group-hover:text-foreground" class="shrink-0" />
        </BaseButton>
      }
    >
      <View
        class="overflow-hidden rounded-[13px] border border-border bg-card"
        style={{ boxShadow: "0 1px 6px rgba(0, 0, 0, 0.03)" }}
      >
        <BaseButton
          accessibilityLabel={t("dock.collapseChecklist")}
          expanded
          onPress={props.onToggle}
          class="group min-h-8 w-full flex-row items-center gap-2 border-b border-border/70 px-3 hover:bg-accent/60"
        >
          <Text class={`flex-1 ${uiText("xs", 500)} text-muted-foreground`}>{t("dock.stepsHeader")}</Text>
          <CountLabel progress={props.progress} />
          <Chevron open size={12} tint="text-faint group-hover:text-foreground" class="shrink-0" />
        </BaseButton>
        <If when={props.progress.checklist.explanation}>
          {(explanation) => (
            <Text class={`line-clamp-2 px-3 py-1.5 ${uiText("xs", 400, 17)} text-muted-foreground`}>
              {explanation()}
            </Text>
          )}
        </If>
        <Scroll style={{ maxHeight: listMaxHeight() }} contentClass="px-1.5 py-1.5">
          <ChecklistStepsList steps={props.progress.checklist.steps} active />
        </Scroll>
      </View>
    </If>
  );
}
