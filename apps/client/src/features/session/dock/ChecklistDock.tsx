// Progress dock layer (Layer 2, Scheme A attached drawer): real-time collapsible checklist rendered inside the
// unified ComposerDock attached shell above ComposerBox. Default expanded across main and side panes;
// never intercepts Escape and never steals input focus when steps update.
import { uiText } from "../../../platform/fonts.ts";
import { contentVisible } from "../../../platform/visibility.ts";
import { Canvas, Scroll, Text, token, View, windowSize } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { DotMatrix, Icon } from "../../../components/index.ts";
import type { ComposerDockProgress } from "../../../stores/composerDock.ts";
import type { Pane } from "../panes.ts";
import { ChecklistStepsList } from "./ChecklistSnapshotCard.tsx";
import { t } from "../../../platform/i18n.ts";

const TAU = Math.PI * 2;
const RING_SIZE = 14;

/**
 * 14pt circular progress indicator replacing the old 36px empty bar:
 * - 0/N while running (`in_progress`): reuses shared native `DotMatrix` ring so 0% never looks dead.
 * - 0/N with failure lead: warning icon.
 * - >0% or settled/pending: crisp track + proportional clockwise arc (green when all completed).
 */
function MiniProgressRing(props: { progress: ComposerDockProgress }) {
  const visible = contentVisible();
  const summary = () => props.progress.summary;
  const liveZero = () => summary().progressRatio === 0 && summary().leadStatus === "in_progress";
  const failedZero = () => summary().progressRatio === 0 && summary().leadStatus === "failed";

  return (
    <View class="size-[14px] shrink-0 items-center justify-center">
      <If
        when={liveZero()}
        else={
          <If
            when={failedZero()}
            else={
              <Canvas
                style={{ width: RING_SIZE, height: RING_SIZE }}
                draw={(cx, { width, height }) => {
                  if (!visible()) return;
                  const s = summary();
                  const centerX = width / 2;
                  const centerY = height / 2;
                  const radius = Math.min(width, height) * 0.365;

                  cx.lineCap = "round";
                  cx.lineWidth = 1.4;
                  cx.strokeStyle = token("border");
                  cx.beginPath();
                  cx.arc(centerX, centerY, radius, 0, TAU);
                  cx.stroke();

                  const ratio = Math.max(0, Math.min(1, s.progressRatio));
                  if (ratio <= 0) return;
                  cx.lineWidth = 1.6;
                  cx.strokeStyle = token(s.progressComplete ? "success" : "primary");
                  const start = -Math.PI / 2;
                  cx.beginPath();
                  cx.arc(centerX, centerY, radius, start, start + TAU * ratio);
                  cx.stroke();
                }}
              />
            }
          >
            <Icon name="warning" size={12} class="text-destructive" />
          </If>
        }
      >
        <DotMatrix size={RING_SIZE} color={token("primary")} />
      </If>
    </View>
  );
}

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
      <Text class={`${uiText(11.5)} tabular-nums text-faint`}>{props.progress.summary.ratioText}</Text>
      <If when={props.progress.summary.skipped > 0}>
        <Text class={`${uiText(11.5)} tabular-nums text-faint`}>
          {t("checklist.skippedShort", { count: props.progress.summary.skipped })}
        </Text>
      </If>
      <If when={props.progress.summary.failed > 0}>
        <Text class={`${uiText(11.5)} tabular-nums text-destructive`}>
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
            <MiniProgressRing progress={props.progress} />
            <Text
              class={`min-w-0 flex-1 line-clamp-1 ${uiText(12.5)} text-muted-foreground group-hover:text-foreground`}
            >
              {props.progress.summary.label}
            </Text>
            <If when={props.progress.summary.parallelSuffix}>
              {(suffix) => <Text class={`shrink-0 ${uiText(11.5)} text-faint`}>{suffix()}</Text>}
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
            <MiniProgressRing progress={props.progress} />
            <Text class={`flex-1 ${uiText("xs", 500)} text-muted-foreground group-hover:text-foreground`}>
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
