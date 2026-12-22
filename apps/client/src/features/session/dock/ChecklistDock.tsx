// Progress dock layer (Layer 2, Scheme A attached drawer): real-time collapsible checklist rendered inside the
// unified ComposerDock attached shell above ComposerBox. Default expanded across main and side panes;
// never intercepts Escape and never steals input focus when steps update.
import { uiText } from "../../../platform/fonts.ts";
import { Text, View } from "nsh";
import type { ComposerDockProgress } from "../../../stores/composerDock.ts";
import type { Pane } from "../panes.ts";
import { ChecklistStatusMark, ChecklistStepsList } from "./ChecklistSnapshotCard.tsx";
import { DockDrawer } from "./DockDrawer.tsx";
import { t } from "../../../platform/i18n.ts";

function ChecklistCountLabel(props: { progress: ComposerDockProgress }) {
  return (
    <View class="shrink-0 flex-row items-center gap-1">
      <Text class={`${uiText("sm")} tabular-nums text-muted-foreground`}>{props.progress.summary.ratioText}</Text>
      <If when={props.progress.summary.skipped > 0}>
        <Text class={`${uiText("sm")} tabular-nums text-muted-foreground`}>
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

/** Accessible label for the Steps toggle button in both solo and Option A shared headers. */
export function checklistHeaderAccessibilityLabel(progress: ComposerDockProgress, open: boolean): string {
  return open ? t("dock.collapseChecklist") : progress.summary.collapsedAccessibilityLabel;
}

/** Header interior for the Steps button (shared between solo ChecklistDock and Option A shared header row). */
export function ChecklistHeaderContent(props: { progress: ComposerDockProgress; open: boolean }) {
  return (
    <If
      when={props.open}
      else={
        <>
          <ChecklistStatusMark status={props.progress.summary.leadStatus} active />
          <Text class={`min-w-0 flex-1 line-clamp-1 ${uiText("sm")} text-muted-foreground group-hover:text-foreground`}>
            {props.progress.summary.label}
          </Text>
          <If when={props.progress.summary.parallelSuffix}>
            {(suffix) => <Text class={`shrink-0 ${uiText("sm")} text-muted-foreground`}>{suffix()}</Text>}
          </If>
          <ChecklistCountLabel progress={props.progress} />
        </>
      }
    >
      <>
        <Text class={`flex-1 ${uiText("sm", 500)} text-foreground`}>{t("dock.stepsHeader")}</Text>
        <ChecklistCountLabel progress={props.progress} />
      </>
    </If>
  );
}

/** Scrollable checklist body content (optional explanation + live steps). */
export function ChecklistDrawerContent(props: { progress: ComposerDockProgress }) {
  return (
    <View class="gap-1">
      <If when={props.progress.checklist.explanation}>
        {(explanation) => (
          <Text class={`line-clamp-2 px-2 pb-0.5 ${uiText("xs", 400, 17)} text-muted-foreground`}>{explanation()}</Text>
        )}
      </If>
      <ChecklistStepsList steps={props.progress.checklist.steps} active />
    </View>
  );
}

/** Standalone live step checklist section when no stash items coexist. */
export function ChecklistDock(props: {
  pane: Pane;
  progress: ComposerDockProgress;
  open: boolean;
  hasBelow?: boolean;
  onToggle: () => void;
}) {
  return (
    <DockDrawer
      pane={props.pane}
      open={props.open}
      hasBelow={props.hasBelow}
      headerAccessibilityLabel={checklistHeaderAccessibilityLabel(props.progress, props.open)}
      onToggle={props.onToggle}
      header={() => <ChecklistHeaderContent progress={props.progress} open={props.open} />}
    >
      {() => <ChecklistDrawerContent progress={props.progress} />}
    </DockDrawer>
  );
}
