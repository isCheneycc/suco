// The right panel's delegations Tab: every task the conversation and
// everything below it delegated, with its stable `#N`; by wave (default, closed) or by model, newest or oldest first,
// searched and filtered. A row opens its child conversation in the side panel over the Tab; "定位到主对话" goes to its
// block in the conversation that delegated it.
import { uiEmphasis, uiText } from "../../platform/fonts.ts";
import { computed, List, Text, View } from "nsh";
import { Button as BaseButton, Input } from "nsh/base";
import type { Task, Thread } from "@suco/protocol";
import {
  Button,
  Chevron,
  Hint,
  HOVER_REVEAL,
  Icon,
  IconButton,
  ProviderIcon,
  Tag,
  ThinkingOrb,
  TooltipText,
} from "../../components/index.ts";
import {
  buildDelegationRows,
  type DelegationEntry,
  type DelegationFilter,
  type DelegationGrouping,
  type DelegationRow,
  type DelegationSort,
  type DelegationTally,
  delegationTally,
} from "../../stores/delegations.ts";
import { orchestration } from "../../stores/host.ts";
import { tasksUnder } from "../../stores/sidebarModel.ts";
import { relativeTime } from "../home/time.ts";
import { TASK_STATUS, taskModelLabel } from "../session/DelegationBlock.tsx";
import { dismissLocate, locatingHere, locateTask, retryLocate } from "./locate.ts";
import {
  clearNarrowing,
  delegationView,
  filter,
  grouping,
  query,
  setFilter,
  setGrouping,
  setQuery,
  sort,
  toggleGroup,
} from "./view.ts";
import { PromoteToggle } from "../threads/PromoteToggle.tsx";
import { openDelegation } from "../side/side.ts";

const FILTERS: readonly { id: DelegationFilter; label: string }[] = [
  { id: "all", label: "全部" },
  { id: "running", label: "运行中" },
  { id: "failed", label: "失败" },
  { id: "chatted", label: "我聊过" },
];
const GROUPINGS: readonly { id: DelegationGrouping; label: string }[] = [
  { id: "wave", label: "按波次" },
  { id: "model", label: "按模型" },
];
const SORT_LABEL: Record<DelegationSort, string> = { newest: "最新在前", oldest: "最早在前" };
/** A wave whose message had no words (only attachments) and whose task had no title. */
const UNTITLED_WAVE = "未命名的请求";
const INDENT = 16;

/** The tasks the thread's Tab lists. */
const tasksOf = (threadId: string) => tasksUnder(orchestration(), threadId);

/** What the Tab's badge says: how many, and whether any failed or waits on the user. */
export function delegationBadge(threadId: string): DelegationTally {
  return delegationTally(orchestration(), tasksOf(threadId));
}

/** A tally as words, apart by commas (screen readers) or as separate hints (shown). */
function tallyParts(tally: Pick<DelegationTally, "running" | "waiting" | "failed">) {
  return [
    { count: tally.running, text: `${tally.running} 运行中`, tone: "text-muted-foreground" },
    { count: tally.waiting, text: `${tally.waiting} 待确认`, tone: "text-warning" },
    { count: tally.failed, text: `${tally.failed} 失败`, tone: "text-destructive" },
  ].filter((p) => p.count > 0);
}

/**
 * The Tab's button in the top bar: the icon with how many delegations there are, and a dot when any failed (red) or
 * waits on the user (amber). Nothing beside the icon when there are none.
 */
export function DelegationsTool(props: { threadId: string; selected: boolean; onPress: () => void }) {
  const badge = computed(() => delegationBadge(props.threadId));
  const alert = () => (badge().failed > 0 ? "bg-destructive" : badge().waiting > 0 ? "bg-warning" : null);
  const label = () => {
    const b = badge();
    if (b.total === 0) return "委派";
    return [
      "委派",
      `${b.total} 条`,
      ...(b.failed > 0 ? [`${b.failed} 条失败`] : []),
      ...(b.waiting > 0 ? [`${b.waiting} 条待确认`] : []),
    ].join("，");
  };
  return (
    <BaseButton
      accessibilityLabel={label()}
      tooltip={<TooltipText text="委派" placement="bottom" align="end" />}
      selected={props.selected}
      onPress={props.onPress}
      class="group h-8 w-8 items-center justify-center rounded-lg hover:bg-accent selected:bg-accent"
    >
      <Icon
        name="delegate"
        size={16}
        class="text-muted-foreground group-hover:text-foreground group-selected:text-foreground"
      />
      <If when={alert()}>{(color) => <View class={`absolute right-1 top-1 h-1.5 w-1.5 rounded-full ${color()}`} />}</If>
    </BaseButton>
  );
}

export function DelegationsPanel(props: { thread: Thread }) {
  const tasks = computed(() => tasksOf(props.thread.id));
  const list = computed(() => buildDelegationRows(orchestration(), tasks(), delegationView(), taskModelLabel));
  const empty = () =>
    tasks().length === 0 ? (
      <Hint
        text={props.thread.parentThreadId === null ? "这个会话还没有委派" : "这个子会话还没有派出委派"}
        class="px-4 py-6 text-center"
      />
    ) : (
      <View class="items-center gap-2 px-4 py-6">
        <Hint text="没有符合条件的委派" />
        <Button label="清除筛选" variant="ghost" onPress={clearNarrowing} />
      </View>
    );
  return (
    <View class="flex-1">
      {/* Nothing to search, filter or sort until there is a delegation. */}
      <If when={tasks().length > 0}>
        <Toolbar />
      </If>
      <LocateStatus />
      <List
        each={list().rows}
        keyExtractor={(row) => row.key}
        estimatedItemSize={52}
        class="flex-1"
        contentClass="py-1.5"
        empty={empty()}
      >
        {(row) => <Row row={row()} />}
      </List>
    </View>
  );
}

function Toolbar() {
  return (
    <View class="gap-2 border-b border-border/60 px-3 pb-2.5 pt-1">
      <View class="min-h-8 flex-row items-center gap-1.5 rounded-md bg-muted/70 pl-2.5 pr-1">
        <Icon name="search" size={16} class="text-faint" />
        <Input
          accessibilityLabel="搜索委派"
          placeholder="搜索委派"
          value={query()}
          onChange={({ value }) => setQuery(value)}
          class={`min-h-7 flex-1 ${uiText("sm")} text-foreground`}
        />
        <If when={query() !== ""}>
          <IconButton icon="close" label="清空搜索" size="sm" iconSize={12} onPress={() => setQuery("")} />
        </If>
      </View>
      <View class="flex-row flex-wrap items-center gap-1" role="radiogroup" accessibilityLabel="筛选">
        <Each of={FILTERS}>
          {(f) => (
            <BaseButton
              accessibilityLabel={f().label}
              selected={filter() === f().id}
              onPress={() => setFilter(f().id)}
              class="group min-h-7 justify-center rounded-md px-2.5 hover:bg-accent selected:bg-accent"
            >
              <Text
                class={`${uiText(13)} text-muted-foreground group-selected:${uiEmphasis()} group-selected:text-foreground`}
              >
                {f().label}
              </Text>
            </BaseButton>
          )}
        </Each>
      </View>
      <View class="flex-row items-center justify-between">
        <View class="flex-row rounded-md bg-muted p-0.5" role="radiogroup" accessibilityLabel="分组">
          <Each of={GROUPINGS}>
            {(g) => (
              <BaseButton
                accessibilityLabel={g().label}
                selected={grouping() === g().id}
                onPress={() => setGrouping(g().id)}
                class="group min-h-6 justify-center rounded px-2.5 selected:bg-card selected:shadow-sm"
              >
                <Text
                  class={`${uiText("xs")} text-muted-foreground group-selected:${uiEmphasis()} group-selected:text-foreground`}
                >
                  {g().label}
                </Text>
              </BaseButton>
            )}
          </Each>
        </View>
        <BaseButton
          accessibilityLabel={`排序：${SORT_LABEL[sort()]}`}
          onPress={() => sort.set(sort() === "newest" ? "oldest" : "newest")}
          class="group min-h-7 flex-row items-center gap-1 rounded-md px-2 hover:bg-accent"
        >
          <Icon name={sort() === "newest" ? "arrowDown" : "arrowUp"} size={12} class="text-muted-foreground" />
          <Text class={`${uiText("xs")} text-muted-foreground group-hover:text-foreground`}>{SORT_LABEL[sort()]}</Text>
        </BaseButton>
      </View>
    </View>
  );
}

/** Where "定位到主对话" stands, while it is under way or when it could not get there. */
function LocateStatus() {
  return (
    <If when={locatingHere("task")}>
      {(l) => (
        <View class="flex-row items-center gap-2 border-b border-border px-4 py-2">
          <Text
            class={`min-w-0 flex-1 ${uiText("xs")} ${l().phase === "failed" ? "text-destructive" : "text-muted-foreground"}`}
          >
            {(() => {
              const current = l();
              switch (current.phase) {
                case "loading":
                  return `正在定位 #${current.target.number}…`;
                case "failed":
                  return `定位 #${current.target.number} 失败：${current.error}`;
                case "notFound":
                  return `对话里找不到 #${current.target.number}`;
              }
            })()}
          </Text>
          <If
            when={(() => {
              const c = l();
              return c.phase === "failed" && c.retry !== null;
            })()}
          >
            <Button label="重试" variant="ghost" onPress={retryLocate} />
          </If>
          <IconButton icon="close" label="关闭提示" size="sm" iconSize={12} onPress={dismissLocate} />
        </View>
      )}
    </If>
  );
}

/**
 * One row, made again when the cell shows another key (as the message list's rows); the props stay live, so a group
 * opened or a task's new state shows in the row that has it.
 */
function Row(props: { row: DelegationRow }) {
  return (
    <Each of={[props.row.key]} key={(key) => key}>
      {() => (
        <If when={props.row.kind === "group"} else={<TaskRow entry={(props.row as TaskItem).entry} />}>
          <GroupRow row={props.row as GroupItem} />
        </If>
      )}
    </Each>
  );
}

type GroupItem = Extract<DelegationRow, { kind: "group" }>;
type TaskItem = Extract<DelegationRow, { kind: "task" }>;

function GroupRow(props: { row: GroupItem }) {
  const row = () => props.row;
  const title = () => row().title || UNTITLED_WAVE;
  const hints = () => tallyParts(row().tally);
  const meta = () => [
    ...(row().startedAt !== null ? [relativeTime(row().startedAt!, Date.now())] : []),
    `${row().tally.total} 条`,
  ];
  return (
    <BaseButton
      accessibilityLabel={[title(), ...meta(), ...hints().map((h) => h.text)].join("，")}
      expanded={row().expanded}
      onPress={() => toggleGroup(row().groupKey)}
      class="mx-2 mt-1 flex-row items-start gap-2 rounded-lg px-2 py-1.5 hover:bg-accent"
    >
      <View class="h-5 justify-center">
        <Chevron open={row().expanded} size={12} />
      </View>
      <View class="min-w-0 flex-1 gap-0.5">
        <View class="flex-row items-center gap-1.5">
          <If when={row().provider}>{(provider) => <ProviderIcon provider={provider()} size={14} />}</If>
          <Text class={`line-clamp-1 min-w-0 flex-1 ${uiText("sm", 500)} text-foreground`}>{title()}</Text>
        </View>
        <View class="flex-row flex-wrap items-center gap-x-2.5">
          <Each of={meta()}>{(m) => <Text class={`${uiText("xs")} tabular-nums text-faint`}>{m()}</Text>}</Each>
          <Each of={hints()}>{(h) => <Text class={`${uiText("xs")} tabular-nums ${h().tone}`}>{h().text}</Text>}</Each>
        </View>
      </View>
    </BaseButton>
  );
}

/**
 * A task's state at the end of its row: waiting on the user first (an approval, or a request open in its child, even
 * after it completed), else the orb while it runs, a check once done.
 */
function StatusMark(props: { entry: DelegationEntry }) {
  const task = () => props.entry.task;
  return (
    <If
      when={task().status === "running" && !props.entry.waiting}
      else={
        <If
          when={task().status === "completed" && !props.entry.waiting}
          else={
            <Tag
              tone={props.entry.waiting ? "warning" : TASK_STATUS[task().status].tone}
              label={props.entry.waiting ? "待确认" : TASK_STATUS[task().status].label}
            />
          }
        >
          <Icon name="check" size={12} class="text-success" />
        </If>
      }
    >
      <ThinkingOrb size={14} />
    </If>
  );
}

function TaskRow(props: { entry: DelegationEntry }) {
  const task = (): Task => props.entry.task;
  const status = () => (props.entry.waiting ? "待确认" : TASK_STATUS[task().status].label);
  const detail = () => (task().source === "user" ? "你指定" : "Agent 委派");
  const state = () => (props.entry.childDeleted ? "子会话已删除" : null);
  return (
    <View class="group mx-2 rounded-lg hover:bg-accent" style={{ marginLeft: 8 + props.entry.depth * INDENT }}>
      <BaseButton
        accessibilityLabel={[
          `#${task().number}`,
          task().title,
          taskModelLabel(task()),
          detail(),
          status(),
          ...(props.entry.chatted ? ["我聊过"] : []),
          ...(state() ? [state()!] : []),
        ].join("，")}
        disabled={!props.entry.childExists}
        onPress={() => openDelegation(task())}
        tooltip={
          !props.entry.childExists && task().status === "pending_approval" ? (
            <TooltipText text="确认后才会创建子会话" />
          ) : undefined
        }
        class="gap-0.5 rounded-lg py-1.5 pl-2 pr-16"
      >
        <View class="flex-row items-center gap-1.5">
          <Text class={`w-9 ${uiText("xs")} tabular-nums text-faint`}>{`#${task().number}`}</Text>
          <Text class={`line-clamp-1 min-w-0 flex-1 ${uiText("sm")} text-foreground`}>{task().title}</Text>
          <StatusMark entry={props.entry} />
        </View>
        <View class="flex-row items-center gap-1.5 pl-[42px]">
          <ProviderIcon provider={task().target.provider} size={12} />
          <Text class={`line-clamp-1 shrink ${uiText("xs")} text-muted-foreground`}>{taskModelLabel(task())}</Text>
          <Text class={`${uiText("xs")} text-faint`}>{detail()}</Text>
          <If when={props.entry.chatted}>
            <Icon name="chat" size={12} class="text-faint" />
          </If>
          <If when={state()}>{(s) => <Text class={`${uiText("xs")} text-faint`}>{s()}</Text>}</If>
        </View>
      </BaseButton>
      <View
        class={`absolute right-1.5 top-1.5 flex-row opacity-0 group-hover:opacity-100 ${HOVER_REVEAL}`}
        focusWithinStyle={{ opacity: 1 }}
      >
        <PromoteToggle threadId={task().childThreadId} size="sm" />
        <IconButton icon="back" label="定位到主对话" size="sm" tooltip onPress={() => locateTask(task())} />
      </View>
    </View>
  );
}
