// A delegation block: who works on what, its state, and the result once it is back. The header and the
// title open the child thread in the side panel, in place; a running task can be stopped from here.
import { cleanup, computed, signal, Text, View } from "nsh";
import { Button as BaseButton, DiffView, TextView } from "nsh/base";
import type { ModelSelection, RpcResult, Task } from "@suco/protocol";
import { codeFamily, uiText } from "../../platform/fonts.ts";
import { lineHeight } from "../../stores/typography.ts";
import { connection, describeFailure } from "../../services/host.ts";
import { Button, Chevron, Icon, ProviderIcon, Tag, type TagTone, ThinkingOrb } from "../../components/index.ts";
import { childWasMade, taskElapsedMs } from "../../stores/delegations.ts";
import { formatElapsed } from "../../stores/episodes.ts";
import { orchestration, providers } from "../../stores/host.ts";
import { modelDisplayName } from "../../stores/modelNames.ts";
import { providerAccent, providerDisplayName } from "../../stores/providerMeta.ts";
import { fontSmoothingClass, typography } from "../../stores/ui.ts";
import { openDelegation } from "../side/side.ts";
import { cancelTask } from "./actions.ts";
import {
  cachedMarkdownDocument,
  markdownClasses,
  MarkdownCustomNode,
  markdownStyles,
  pressLink,
  threadFolder,
  WEB_LINK_CONTEXT_MENU,
} from "./Message.tsx";
import { isDelegationExpanded, setToggled } from "./expanded.ts";

export const TASK_STATUS: Record<Task["status"], { label: string; tone: TagTone }> = {
  pending_approval: { label: "待确认", tone: "warning" },
  running: { label: "运行中", tone: "neutral" },
  completed: { label: "已完成", tone: "success" },
  failed: { label: "失败", tone: "danger" },
  interrupted: { label: "已中断", tone: "neutral" },
  cancelled: { label: "已停止", tone: "neutral" },
  denied: { label: "已拒绝", tone: "neutral" },
};

/** A model's name as its provider lists it (remembered from an earlier start until the catalog comes; its id when
 * neither has it). */
export function modelLabelOf(selection: ModelSelection): string {
  return modelDisplayName(selection);
}

/** A model's name after its provider's. */
export function modelName(selection: ModelSelection): string {
  return `${providerDisplayName(selection.provider, providers())} ${modelLabelOf(selection)}`;
}

/** The task's model, after its provider. */
export function taskModelLabel(task: Task): string {
  return modelName(task.target);
}

export function DelegationBlock(props: { task: Task }) {
  const task = () => props.task;
  const active = () => task().status === "running" || task().status === "pending_approval";
  const childExists = () => orchestration().threads.has(task().childThreadId);
  // Open unless the user folds it so the result stays in view. Kept by task,
  // so it stays folded while the list recycles its row.
  const hasChanges = () => task().projectId !== null && childExists();
  const folded = () => !isDelegationExpanded(task().id);
  // Ticks while it actively runs, for the timer in the header.
  const now = signal(Date.now());
  const timer = setInterval(() => {
    const t = task();
    if (t.status === "running" && t.startedAt !== null) now.set(Date.now());
  }, 1000);
  cleanup(() => clearInterval(timer));
  const time = computed(() => {
    const ms = taskElapsedMs(task(), now());
    return ms === null ? null : formatElapsed(ms);
  });
  const status = () => TASK_STATUS[task().status];
  // "提到侧边栏" is in the side panel's "⋯", the delegations Tab and the child's own top bar, not on the block.
  return (
    <View class="rounded-xl border border-border px-3.5 pb-3 pt-2.5">
      <View class="flex-row items-center gap-2">
        <ProviderIcon provider={task().target.provider} size={16} />
        <BaseButton
          accessibilityLabel={`打开子会话：${task().title}`}
          disabled={!childExists()}
          onPress={() => openDelegation(task())}
          class="group min-w-0 flex-1 flex-row items-center gap-2 rounded-md"
        >
          <Text
            class={`line-clamp-1 ${uiText("sm", 500)} group-hover:underline ${providerAccent(task().target.provider, providers()) === "primary" ? "text-primary" : "text-foreground"}`}
          >
            {modelLabelOf(task().target)}
          </Text>
          <Text class={`line-clamp-1 ${uiText(13)} text-faint`}>
            {task().source === "user" ? "你指定" : "Agent 委派"}
          </Text>
        </BaseButton>
        {/* Its stable number in the task tree (the delegations Tab's `#N`), ahead of its state so the icon lines up
            with the title and the text under it; 0: from before numbers, deleted since. */}
        <If when={task().number > 0}>
          <Text class={`${uiText(13)} tabular-nums text-faint`}>{`#${task().number}`}</Text>
        </If>
        <If
          when={task().status === "running"}
          else={
            <If when={task().status === "completed"} else={<Tag tone={status().tone} label={status().label} />}>
              <Icon name="check" size={16} class="text-success" />
            </If>
          }
        >
          <ThinkingOrb size={16} />
        </If>
        <If when={time()}>
          {(t) => (
            <Text class={`${uiText(13)} tabular-nums ${task().status === "completed" ? "text-success" : "text-faint"}`}>
              {t()}
            </Text>
          )}
        </If>
        <BaseButton
          accessibilityLabel={folded() ? "展开委派块" : "收起委派块"}
          expanded={!folded()}
          onPress={() => setToggled(`delegation:${task().id}`, !folded())}
          class="group h-6 w-6 items-center justify-center rounded-md hover:bg-accent"
        >
          <Chevron open={!folded()} size={12} tint="text-faint group-hover:text-foreground" />
        </BaseButton>
      </View>
      <BaseButton
        accessibilityLabel={`打开子会话：${task().title}`}
        disabled={!childExists()}
        onPress={() => openDelegation(task())}
        class={`group self-start rounded-md ${folded() ? "mt-1" : "mb-1.5 mt-1"}`}
      >
        <Text class={`line-clamp-2 ${uiText("sm", 500)} text-foreground group-hover:underline`}>{task().title}</Text>
      </BaseButton>
      <If when={!folded()}>
        <View class="gap-1.5">
          <If when={task().summary}>
            {(summary) => (
              <View class="max-h-60 overflow-hidden">
                <TextView
                  document={cachedMarkdownDocument(summary(), true)}
                  selectable
                  links="report"
                  contextMenu={WEB_LINK_CONTEXT_MENU}
                  renderCustom={(node) => (
                    <MarkdownCustomNode node={node} folder={threadFolder(task().childThreadId)} />
                  )}
                  // Paths in the summary are the child's: they open from the task's project (kept after the child goes).
                  onLinkPress={({ url }) => pressLink(url, threadFolder(task().childThreadId))}
                  class={`text-muted-foreground ${fontSmoothingClass()}`}
                  styles={markdownStyles()}
                  classes={{
                    ...markdownClasses(),
                    paragraph: uiText("sm", 400, 24),
                    listItemContent: uiText("sm", 400, 24),
                  }}
                />
              </View>
            )}
          </If>
          <If when={task().writeScope}>
            {(scope) => (
              <Text class={`line-clamp-2 ${uiText("xs")} text-faint`}>{`可写范围：${scope().join("、")}`}</Text>
            )}
          </If>
          <If when={task().error}>{(error) => <Text class={`${uiText("sm")} text-destructive`}>{error()}</Text>}</If>
          <If when={!childExists() && childWasMade(task())}>
            <Text class={`${uiText("xs")} text-faint`}>子会话已删除</Text>
          </If>
          <If when={hasChanges() && task().writeScope}>
            <ScopeCheck task={task()} />
          </If>
          <If when={hasChanges() || active()}>
            <TaskChanges taskId={task().id} generation={task().generation} available={hasChanges()} active={active()} />
          </If>
        </View>
      </If>
    </View>
  );
}

/**
 * What a task with a write scope changed outside it, as the Host checked each of its turns once it ended,
 * gathered over the whole task. Nothing shows before the first check or when there is nothing.
 */
export function ScopeCheck(props: { task: Task }) {
  const check = () => props.task.scopeCheck;
  const outside = () => {
    const c = check();
    return c && c.paths.length > 0 ? c : null;
  };
  return (
    <>
      <If when={check()?.error}>
        {(error) => <Text class={`${uiText("xs")} text-faint`}>{`无法检查范围外改动：${error()}`}</Text>}
      </If>
      <If when={outside()}>
        {(o) => (
          <View selectable>
            <Text class={`line-clamp-3 ${uiText("xs")} text-warning`}>
              {`范围外改动 ${o().paths.length}${o().more ? "+" : ""} 个文件：${o().paths.join("、")}`}
            </Text>
          </View>
        )}
      </If>
    </>
  );
}

type ChangesState =
  | { status: "closed" }
  | { status: "loading" }
  | { status: "failed"; message: string }
  | { status: "ready"; changes: RpcResult<"task.changes"> };

const note = (status: RpcResult<"task.changes">["status"]) =>
  ({
    complete: "",
    pending: "改动还在记录中，请稍后刷新",
    unavailable: "部分回合缺少快照，无法核对全部改动",
    conflict: "部分文件有并行修改，不列出未确认改动",
    incomplete: "部分改动无法确认归属，未列出",
  })[status];

/**
 * Confirmed patches for task turns only. An incomplete capture cannot prove an empty diff.
 */
function TaskChanges(props: { taskId: string; generation: number; available: boolean; active: boolean }) {
  const state = signal<ChangesState>({ status: "closed" });
  let request = 0;
  const load = async () => {
    const mine = ++request;
    state.set({ status: "loading" });
    try {
      const changes = await connection.request("task.changes", { taskId: props.taskId });
      if (mine === request) state.set({ status: "ready", changes });
    } catch (error) {
      if (mine === request) state.set({ status: "failed", message: describeFailure(error) });
    }
  };
  const open = () => state().status !== "closed";
  const failed = () => {
    const s = state();
    return s.status === "failed" ? s : null;
  };
  const ready = () => {
    const s = state();
    return s.status === "ready" ? s.changes : null;
  };
  return (
    <View class="gap-1.5 border-t border-border/70 pt-1.5">
      <View class="flex-row items-center justify-end gap-2">
        <If when={props.available}>
          <View class="relative min-w-0 flex-1">
            <BaseButton
              accessibilityLabel={open() ? "收起改动" : "查看改动"}
              expanded={open()}
              onPress={() => {
                if (open()) {
                  request++;
                  state.set({ status: "closed" });
                } else void load();
              }}
              class="group h-7 w-full cursor-pointer flex-row items-center gap-1"
            >
              <Chevron open={open()} size={12} tint="text-faint group-hover:text-foreground" />
              <Text class={`${uiText(12)} text-muted-foreground group-hover:text-foreground`}>改动</Text>
            </BaseButton>
            <If when={state().status === "ready" || state().status === "failed"}>
              <BaseButton
                accessibilityLabel="刷新改动"
                onPress={() => void load()}
                class="group absolute left-11 top-0 h-7 w-6 cursor-pointer items-center justify-center"
              >
                <Icon name="refresh" size={12} class="text-faint group-hover:text-foreground" />
              </BaseButton>
            </If>
          </View>
        </If>
        <If when={props.active}>
          <Button
            label="停止任务"
            size="sm"
            variant="ghost-destructive"
            icon="stop"
            onPress={() => void cancelTask(props.taskId, props.generation)}
          />
        </If>
      </View>
      <If when={props.available}>
        <If when={state().status === "loading"}>
          <Text class={`${uiText("xs")} text-faint`}>正在读取改动…</Text>
        </If>
        <If when={failed()}>
          {(f) => <Text class={`${uiText("xs")} text-destructive`}>{`读不到改动：${f().message}`}</Text>}
        </If>
        <If when={ready()}>
          {(changes) => (
            <If
              when={changes().files > 0}
              else={<Text class={`${uiText("xs")} text-faint`}>{note(changes().status) || "没有改动"}</Text>}
            >
              <View class="gap-1">
                <Text class={`${uiText("xs")} text-faint`}>
                  {note(changes().status) ? note(changes().status) + " · " : ""}
                  {changes().truncated
                    ? `${changes().files} 个文件，改动太多，只显示前一部分`
                    : `${changes().files} 个文件`}
                </Text>
                <DiffView
                  patch={changes().patch}
                  layout="unified"
                  fontFamily={codeFamily()}
                  // Code's size as picked; rows as the view's own are to its 13pt (20pt).
                  fontSize={typography().code.size}
                  lineHeight={lineHeight(typography().code.size, 20 / 13)}
                  // The weight goes on the view: its rows take their text's style from it.
                  class={`h-80 overflow-hidden border-t border-border/70 font-[${typography().code.weight}] ${fontSmoothingClass()}`}
                />
              </View>
            </If>
          )}
        </If>
      </If>
    </View>
  );
}
