// Semantic domain node renderers for `UI_NODE_REGISTRY` (`taskList`, `fileRef`).
import { computed, type JSX, Text, View } from "nsh";
import { Button as BaseButton, Progress } from "nsh/base";
import type { UiFileRefNode, UiTaskItemStatus, UiTaskListNode } from "@suco/shared";
import { Icon, RADIUS } from "../../../components/index.ts";
import { codeFont, codeText, uiText } from "../../../platform/fonts.ts";
import { t } from "../../../platform/i18n.ts";
import { FILE_CATEGORY_META, fileCategory } from "../../../stores/fileLinks.ts";
import { formatFileRefDisplay } from "../../../stores/uiBlockRuntime.ts";
import type { UiNodeRenderContext } from "./uiNodeContext.ts";

function taskStatusLabel(status: UiTaskItemStatus): string {
  switch (status) {
    case "pending":
      return t("uiBlock.taskStatusPending");
    case "in_progress":
      return t("uiBlock.taskStatusInProgress");
    case "done":
      return t("uiBlock.taskStatusDone");
    case "failed":
      return t("uiBlock.taskStatusFailed");
    case "skipped":
      return t("uiBlock.taskStatusSkipped");
  }
}

function TaskStatusMark(props: { status: UiTaskItemStatus }) {
  return (
    <View class="size-4 shrink-0 items-center justify-center">
      <If when={props.status === "pending"}>
        <View class="size-2.5 rounded-full border border-faint/70" />
      </If>
      <If when={props.status === "in_progress"}>
        <Icon name="inProgress" size={12} class="text-primary" />
      </If>
      <If when={props.status === "done"}>
        <Icon name="checkCircle" size={12} class="text-success" />
      </If>
      <If when={props.status === "failed"}>
        <Icon name="alertCircle" size={12} class="text-destructive" />
      </If>
      <If when={props.status === "skipped"}>
        <View class="h-[1.5px] w-2.5 rounded-full bg-faint" />
      </If>
    </View>
  );
}

function taskTitleClass(status: UiTaskItemStatus): string {
  switch (status) {
    case "in_progress":
      return `${uiText(13, 500, 18)} text-foreground`;
    case "failed":
      return `${uiText(13, 500, 18)} text-destructive`;
    case "skipped":
      return `${uiText(13, 400, 18)} text-faint`;
    case "done":
      return `${uiText(13, 400, 18)} text-muted-foreground`;
    case "pending":
      return `${uiText(13, 400, 18)} text-foreground`;
  }
}

function taskProgressIndicatorClass(status: UiTaskItemStatus): string {
  if (status === "done") return "bg-success";
  if (status === "failed") return "bg-destructive";
  return "bg-primary";
}

function clampTaskProgress(progress: number | undefined): number | null {
  if (progress === undefined || !Number.isFinite(progress)) return null;
  return Math.min(100, Math.max(0, progress));
}

function UiTaskListView(props: { node: UiTaskListNode; ctx: UiNodeRenderContext }) {
  const title = () => (props.node.title ? props.ctx.formatText(props.node.title) : "");
  const doneCount = () => props.node.items.filter((item) => item.status === "done").length;

  return (
    <View selectable class={`w-full gap-1.5 ${RADIUS.lg} border border-border/80 bg-muted/30 p-3`}>
      <If when={title() !== ""}>
        <View class="flex-row items-center justify-between gap-2 pb-0.5">
          <Text class={`min-w-0 flex-1 ${uiText(13, 600, 18)} text-foreground`}>{title()}</Text>
          <Text class={`shrink-0 ${uiText("xs", 500)} tabular-nums text-muted-foreground`}>
            {`${doneCount()}/${props.node.items.length}`}
          </Text>
        </View>
      </If>
      <View class="gap-1">
        <Each of={props.node.items} key={(item) => item.id}>
          {(item) => {
            const label = () => props.ctx.formatText(item().label);
            const detail = () => (item().detail ? props.ctx.formatText(item().detail!) : "");
            const pct = () => clampTaskProgress(item().progress);
            const status = () => item().status;
            return (
              <View
                accessibilityLabel={`${label()} (${taskStatusLabel(status())})`}
                class="flex-row items-start gap-2 py-0.5"
              >
                <View class="pt-[1px]">
                  <TaskStatusMark status={status()} />
                </View>
                <View class="min-w-0 flex-1 gap-1">
                  <View class="flex-row items-center gap-2">
                    <Text class={`min-w-0 flex-1 ${taskTitleClass(status())}`}>{label()}</Text>
                    <If when={pct() !== null}>
                      <Text class={`shrink-0 ${uiText("xs", 500)} tabular-nums text-muted-foreground`}>
                        {`${Math.round(pct()!)}%`}
                      </Text>
                    </If>
                    <If when={status() === "failed"}>
                      <Text class={`shrink-0 ${uiText(11.5, 500, 16)} text-destructive`}>
                        {t("uiBlock.taskStatusFailed")}
                      </Text>
                    </If>
                    <If when={status() === "skipped"}>
                      <Text class={`shrink-0 ${uiText(11.5, 400, 16)} text-faint`}>
                        {t("uiBlock.taskStatusSkipped")}
                      </Text>
                    </If>
                  </View>
                  <If when={detail() !== ""}>
                    <Text class={`${uiText("xs", 400, 16)} text-muted-foreground`}>{detail()}</Text>
                  </If>
                  <If when={pct() !== null}>
                    <Progress
                      accessibilityLabel={label()}
                      value={pct()!}
                      trackClass="h-1 w-full overflow-hidden rounded-full bg-control-track"
                      indicatorClass={`h-1 rounded-full ${taskProgressIndicatorClass(status())}`}
                    />
                  </If>
                </View>
              </View>
            );
          }}
        </Each>
      </View>
    </View>
  );
}

function UiFileRefView(props: { node: UiFileRefNode; ctx: UiNodeRenderContext }) {
  const category = fileCategory(props.node.path);
  const meta = FILE_CATEGORY_META[category];
  const display = computed(() =>
    formatFileRefDisplay(
      props.node.path,
      props.node.label ? props.ctx.formatText(props.node.label) : undefined,
      props.node.line,
      props.node.endLine,
    ),
  );
  const detail = () => (props.node.detail ? props.ctx.formatText(props.node.detail) : "");
  const fullTarget = () => `${display().title}${display().lineSuffix}`;

  const chipBody = () => (
    <>
      <View class="h-4.5 shrink-0 items-center justify-center">
        <Icon name={meta.icon} size={12} class={meta.color} />
      </View>
      <View class="min-w-0 shrink gap-0.5">
        <View class="flex-row items-baseline gap-0.5">
          <Text class={`line-clamp-1 ${codeFont()} ${codeText()} text-foreground`}>{display().title}</Text>
          <If when={display().lineSuffix !== ""}>
            <Text class={`shrink-0 ${codeFont()} ${codeText()} tabular-nums text-muted-foreground`}>
              {display().lineSuffix}
            </Text>
          </If>
        </View>
        <If when={display().subPath}>
          {(subPath) => <Text class={`line-clamp-1 ${codeFont()} ${uiText(11, 400, 15)} text-faint`}>{subPath()}</Text>}
        </If>
        <If when={detail() !== ""}>
          <Text class={`${uiText("xs", 400, 16)} text-muted-foreground`}>{detail()}</Text>
        </If>
      </View>
    </>
  );

  // M2 + M1/S1 + M3-R2: degrade to a non-interactive read-only chip in read-only mode (partial or truncated live snapshot) or when `onOpenFile` is absent.
  const isReadOnly = () => props.ctx.readOnly === true || props.ctx.isPartial === true;
  return (
    <If
      when={!isReadOnly() && props.ctx.onOpenFile}
      else={
        <View
          selectable
          class={`self-start max-w-full flex-row items-start gap-2 ${RADIUS.lg} border border-border/80 bg-muted/40 px-2.5 py-1.5`}
        >
          {chipBody()}
        </View>
      }
    >
      {() => (
        <BaseButton
          accessibilityLabel={t("uiBlock.fileRefOpenA11y", { path: fullTarget() })}
          onPress={() => {
            if (!isReadOnly()) props.ctx.onOpenFile?.(props.node.path, props.node.line, props.node.endLine);
          }}
          class={`group self-start max-w-full cursor-pointer flex-row items-start gap-2 ${RADIUS.lg} border border-border/80 bg-muted/40 px-2.5 py-1.5 transition-colors duration-150 hover:border-foreground/20 hover:bg-accent motion-safe:active:scale-[0.98] focus-visible:outline-2 focus-visible:outline-ring`}
        >
          {chipBody()}
          <View class="h-4.5 shrink-0 items-center justify-center">
            <Icon
              name="chevronRight"
              size={12}
              class="text-faint transition-colors duration-150 group-hover:text-foreground"
            />
          </View>
        </BaseButton>
      )}
    </If>
  );
}

export function renderUiTaskListNode(node: UiTaskListNode, ctx: UiNodeRenderContext): JSX.Element {
  return <UiTaskListView node={node} ctx={ctx} />;
}

export function renderUiFileRefNode(node: UiFileRefNode, ctx: UiNodeRenderContext): JSX.Element {
  return <UiFileRefView node={node} ctx={ctx} />;
}
