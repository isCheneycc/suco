// Progress dock layer (Layer 2, Scheme A attached drawer): real-time collapsible checklist rendered inside the
// unified ComposerDock attached shell above ComposerBox. Default expanded across main and side panes;
// never intercepts Escape and never steals input focus when steps update.
import { uiText } from "../../../platform/fonts.ts";
import { Scroll, Text, View, windowSize } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { Icon } from "../../../components/index.ts";
import type { ComposerDockProgress } from "../../../stores/composerDock.ts";
import type { Pane } from "../panes.ts";
import { ChecklistStatusMark, ChecklistStepsList } from "./ChecklistSnapshotCard.tsx";
import { t } from "../../../platform/i18n.ts";

/** Upward chevron when collapsed ("pull up"), downward when expanded ("push down"). */
function DrawerChevron(props: { open: boolean }) {
  return (
    <View
      class="shrink-0 transition-transform duration-150 ease-out-strong motion-reduce:transition-none"
      style={{ transform: [{ rotate: props.open ? "0deg" : "180deg" }] }}
    >
      <Icon name="chevronDown" size={12} class="text-faint group-hover:text-foreground" />
    </View>
  );
}

function CountLabel(props: { progress: ComposerDockProgress }) {
  return (
    <View class="shrink-0 flex-row items-center gap-1">
      <Text class={`${uiText("sm")} tabular-nums text-faint`}>{props.progress.summary.ratioText}</Text>
      <If when={props.progress.summary.skipped > 0}>
        <Text class={`${uiText("sm")} tabular-nums text-faint`}>
          {t("checklist.skippedShort", { count: props.progress.summary.skipped })}
        </Text>
      </If>
      <If when={props.progress.summary.failed > 0}>
        <Text class={`${uiText("sm")} tabular-nums text-destructive`}>
          {t("checklist.failedShort", { count: props.progress.summary.failed })}
        </Text>
      </If>
    </View>
  );
}

/** Live step checklist section inside the shared attached ComposerDock shell. */
export function ChecklistDock(props: {
  pane: Pane;
  progress: ComposerDockProgress;
  open: boolean;
  hasBelow?: boolean;
  onToggle: () => void;
}) {
  const listMaxHeight = () => {
    const cap = props.pane === "side" ? 132 : 184;
    const byWindow = Math.round(windowSize().height * 0.28);
    return Math.max(36, Math.min(cap, byWindow > 0 ? byWindow : cap));
  };

  return (
    <View class={`bg-secondary/60 dark:bg-card/45 ${props.hasBelow ? "border-b border-border/70" : ""}`}>
      <If
        when={props.open}
        else={
          <BaseButton
            accessibilityLabel={props.progress.summary.collapsedAccessibilityLabel}
            expanded={false}
            onPress={props.onToggle}
            class="group min-h-8 w-full flex-row items-center gap-2 px-3 hover:bg-accent/55 dark:hover:bg-accent/60"
          >
            <ChecklistStatusMark status={props.progress.summary.leadStatus} active />
            <Text
              class={`min-w-0 flex-1 line-clamp-1 ${uiText("sm")} text-muted-foreground group-hover:text-foreground`}
            >
              {props.progress.summary.label}
            </Text>
            <If when={props.progress.summary.parallelSuffix}>
              {(suffix) => <Text class={`shrink-0 ${uiText("sm")} text-faint`}>{suffix()}</Text>}
            </If>
            <CountLabel progress={props.progress} />
            <DrawerChevron open={false} />
          </BaseButton>
        }
      >
        <View>
          <BaseButton
            accessibilityLabel={t("dock.collapseChecklist")}
            expanded
            onPress={props.onToggle}
            class="group min-h-8 w-full flex-row items-center gap-2 px-3 hover:bg-accent/55 dark:hover:bg-accent/60"
          >
            <Text class={`flex-1 ${uiText("sm", 500)} text-muted-foreground group-hover:text-foreground`}>
              {t("dock.stepsHeader")}
            </Text>
            <CountLabel progress={props.progress} />
            <DrawerChevron open />
          </BaseButton>
          <View class="border-t border-border/60">
            <If when={props.progress.checklist.explanation}>
              {(explanation) => (
                <Text class={`line-clamp-2 px-3 pt-1.5 pb-0.5 ${uiText("xs", 400, 17)} text-muted-foreground`}>
                  {explanation()}
                </Text>
              )}
            </If>
            <Scroll style={{ maxHeight: listMaxHeight() }} contentClass="px-1.5 py-1.5">
              <ChecklistStepsList steps={props.progress.checklist.steps} active />
            </Scroll>
          </View>
        </View>
      </If>
    </View>
  );
}
