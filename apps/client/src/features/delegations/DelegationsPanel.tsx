// The right panel's delegations Tab: every task the conversation and
// everything below it delegated, with its stable `#N`; by wave (default, closed) or by model, newest or oldest first,
// searched and filtered. A row opens its child conversation in the side panel over the Tab; "定位到主对话" goes to its
// block in the conversation that delegated it.
import { uiEmphasis, uiText } from "../../platform/fonts.ts";
import { cleanup, computed, effect, List, signal, Text, untracked, View } from "nsh";
import { Button as BaseButton, Input } from "nsh/base";
import type { Task, Thread } from "@suco/protocol/client";
import {
  PressSurface,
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
  taskDeliverablesTruncation,
} from "../../stores/delegations.ts";
import { conversations, prefetchConversation } from "../../stores/conversations.ts";
import { orchestration } from "../../stores/host.ts";
import { nativeAgents } from "../../stores/overview.ts";
import { rowDensity } from "../../stores/ui.ts";
import { tasksUnder } from "../../stores/sidebarModel.ts";
import { openOverviewToSubagents } from "../../layouts/panels.ts";
import { relativeTime } from "../home/time.ts";
import { taskModel, taskModelLabel } from "../../stores/modelNames.ts";
import { TASK_STATUS, TaskSpeed } from "../session/CompactAgentRow.tsx";
import { dismissLocate, locatingHere, locateLabel, locateTask, retryLocate } from "./locate.ts";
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
  setSort,
  toggleGroup,
} from "./view.ts";
import { PromoteToggle } from "../threads/PromoteToggle.tsx";
import { openDelegation } from "../side/side.ts";
import { WorkbenchSegmentedControl } from "../workbench/WorkbenchSubBar.tsx";
import { t, tp } from "../../platform/i18n.ts";

const FILTERS: readonly DelegationFilter[] = ["all", "running", "failed", "chatted"];
const GROUPINGS: readonly DelegationGrouping[] = ["wave", "model"];
const filterLabel = (id: DelegationFilter) => t(`delegations.filter.${id}`);
const groupingLabel = (id: DelegationGrouping) => t(`delegations.grouping.${id}`);
const sortLabel = (id: DelegationSort) => t(`delegations.sort.${id}`);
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
    {
      count: tally.running,
      text: t("delegations.tallyRunning", { count: tally.running }),
      tone: "text-muted-foreground",
    },
    { count: tally.waiting, text: t("delegations.tallyWaiting", { count: tally.waiting }), tone: "text-warning" },
    { count: tally.failed, text: t("delegations.tallyFailed", { count: tally.failed }), tone: "text-destructive" },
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
    if (b.total === 0) return t("delegations.title");
    return [
      t("delegations.title"),
      tp("delegations.countItems.one", "delegations.countItems.other", b.total),
      ...(b.failed > 0 ? [tp("delegations.countFailed.one", "delegations.countFailed.other", b.failed)] : []),
      ...(b.waiting > 0 ? [tp("delegations.countWaiting.one", "delegations.countWaiting.other", b.waiting)] : []),
    ].join(t("checklist.listJoiner"));
  };
  return (
    <BaseButton
      accessibilityLabel={label()}
      tooltip={<TooltipText text={t("delegations.title")} placement="bottom" align="end" />}
      selected={props.selected}
      onPress={props.onPress}
      class="group h-8 w-8 items-center justify-center rounded-lg corner-squircle hover:bg-accent selected:bg-accent"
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
  // Only check native sub-agents in the true empty state (0 Suco delegations) without asserting counts while loading/failed.
  const nativeSubagentInfo = computed(() => {
    if (tasks().length > 0) return { count: 0, partial: false };
    const load = conversations().get(props.thread.id);
    if (load?.status !== "ready") return { count: 0, partial: false };
    return {
      count: nativeAgents(load.state, props.thread).length,
      partial: load.state.hasMore === true,
    };
  });
  const empty = () =>
    tasks().length === 0 ? (
      nativeSubagentInfo().count > 0 ? (
        <View class="items-center gap-1.5 px-4 py-8">
          <Text class={`${uiText("sm", 500)} text-muted-foreground`}>{t("delegations.emptyNoSuco")}</Text>
          <Text class={`text-center ${uiText("xs")} text-faint`}>
            {nativeSubagentInfo().partial
              ? tp(
                  "delegations.nativeSubagentsHintPartial.one",
                  "delegations.nativeSubagentsHintPartial.other",
                  nativeSubagentInfo().count,
                )
              : tp(
                  "delegations.nativeSubagentsHint.one",
                  "delegations.nativeSubagentsHint.other",
                  nativeSubagentInfo().count,
                )}
          </Text>
          <BaseButton
            accessibilityLabel={t("delegations.viewInOverview")}
            onPress={() => openOverviewToSubagents(props.thread.id)}
            class="mt-1 h-7 flex-row items-center gap-1 rounded-md corner-squircle px-2.5 hover:bg-accent"
          >
            <Text class={`${uiText("xs", 500)} text-link`}>{t("delegations.viewInOverview")}</Text>
            <Icon name="chevronRight" size={12} class="text-link" />
          </BaseButton>
        </View>
      ) : (
        <Hint
          text={props.thread.parentThreadId === null ? t("delegations.emptyMain") : t("delegations.emptyChild")}
          class="px-4 py-6 text-center"
        />
      )
    ) : (
      <View class="items-center gap-2 px-4 py-6">
        <Hint text={t("delegations.emptyFiltered")} />
        <Button label={t("delegations.clearFilter")} variant="ghost" onPress={clearNarrowing} />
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
        estimatedItemSize={rowDensity("list").detailHeight + 2 * rowDensity("list").inset}
        class="flex-1"
        contentStyle={{ paddingVertical: 6 - rowDensity("list").inset }}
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
      <View class="min-h-8 flex-row items-center gap-1.5 rounded-md corner-squircle bg-muted/70 pl-2.5 pr-1">
        <Icon name="search" size={16} class="text-faint" />
        <Input
          accessibilityLabel={t("delegations.searchPlaceholder")}
          placeholder={t("delegations.searchPlaceholder")}
          value={query()}
          onChange={({ value }) => setQuery(value)}
          class={`min-h-7 flex-1 ${uiText("sm")} text-foreground`}
        />
        <If when={query() !== ""}>
          <IconButton icon="close" label={t("delegations.clearSearch")} size="xs" onPress={() => setQuery("")} />
        </If>
      </View>
      <View
        class="flex-row flex-wrap items-center gap-1"
        role="radiogroup"
        accessibilityLabel={t("delegations.filterGroupA11y")}
      >
        <Each of={FILTERS}>
          {(f) => (
            <BaseButton
              accessibilityLabel={filterLabel(f())}
              selected={filter() === f()}
              onPress={() => setFilter(f())}
              class="group min-h-7 justify-center rounded-md corner-squircle px-2.5 hover:bg-accent selected:bg-accent"
            >
              <Text
                class={`${uiText(13)} text-muted-foreground group-selected:${uiEmphasis()} group-selected:text-foreground`}
              >
                {filterLabel(f())}
              </Text>
            </BaseButton>
          )}
        </Each>
      </View>
      <View class="flex-row items-center justify-between">
        <WorkbenchSegmentedControl
          items={GROUPINGS.map((g) => ({ id: g, label: groupingLabel(g) }))}
          value={grouping()}
          accessibilityLabel={t("delegations.groupingGroupA11y")}
          onChange={setGrouping}
        />
        <BaseButton
          accessibilityLabel={t("delegations.sortA11y", { sort: sortLabel(sort()) })}
          onPress={() => setSort(sort() === "newest" ? "oldest" : "newest")}
          class="group min-h-7 flex-row items-center gap-1 rounded-md corner-squircle px-2 hover:bg-accent"
        >
          <Icon name={sort() === "newest" ? "arrowDown" : "arrowUp"} size={12} class="text-muted-foreground" />
          <Text class={`${uiText("xs")} text-muted-foreground group-hover:text-foreground`}>{sortLabel(sort())}</Text>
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
            {locateLabel(l())}
          </Text>
          <If
            when={(() => {
              const c = l();
              return c.phase === "failed" && c.retry !== null;
            })()}
          >
            <Button label={t("common.retry")} variant="ghost" onPress={retryLocate} />
          </If>
          <IconButton icon="close" label={t("delegations.dismissNotice")} size="xs" onPress={dismissLocate} />
        </View>
      )}
    </If>
  );
}

/** Keeps a narrowed view of a recycled list cell's row while its kind stays matched. */
function narrowDelegationRow<K extends DelegationRow["kind"]>(
  source: () => DelegationRow,
  expectedKind: K,
): () => Extract<DelegationRow, { kind: K }> {
  let last = untracked(source) as Extract<DelegationRow, { kind: K }>;
  return () => {
    const current = source();
    if (current.kind === expectedKind) last = current as Extract<DelegationRow, { kind: K }>;
    return last;
  };
}

/**
 * One row, recycled in place across items of the same kind (`group` or `task`).
 */
function Row(props: { row: DelegationRow }) {
  const row = () => props.row;
  const kind = computed(() => props.row.kind);
  return (
    <View style={{ paddingVertical: rowDensity("list").inset }}>
      {(() => {
        if (kind() === "group") {
          const r = narrowDelegationRow(row, "group");
          return <GroupRow row={r()} />;
        }
        const r = narrowDelegationRow(row, "task");
        return <TaskRow entry={r().entry} />;
      })()}
    </View>
  );
}

type GroupItem = Extract<DelegationRow, { kind: "group" }>;

function GroupRow(props: { row: GroupItem }) {
  const row = () => props.row;
  const title = () => row().title || t("delegations.untitledWave");
  const hints = () => tallyParts(row().tally);
  const meta = () => [
    ...(row().startedAt !== null ? [relativeTime(row().startedAt!, Date.now())] : []),
    tp("delegations.countItems.one", "delegations.countItems.other", row().tally.total),
  ];
  return (
    <BaseButton
      accessibilityLabel={[title(), ...meta(), ...hints().map((h) => h.text)].join(t("checklist.listJoiner"))}
      expanded={row().expanded}
      onPress={() => toggleGroup(row().groupKey)}
      style={{ minHeight: rowDensity("list").detailHeight, paddingVertical: rowDensity("list").padding }}
      class="mx-2 flex-row items-start gap-2 rounded-lg corner-squircle px-2 hover:bg-accent"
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
              label={props.entry.waiting ? t("delegations.waitingConfirmation") : TASK_STATUS[task().status].label}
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
  const status = () => (props.entry.waiting ? t("delegations.waitingConfirmation") : TASK_STATUS[task().status].label);
  const detail = () => (task().source === "user" ? t("delegations.sourceUser") : t("delegations.sourceAgent"));
  const state = () => (props.entry.childDeleted ? t("delegations.childDeleted") : null);
  const deliverablesHint = () => {
    const truncation = taskDeliverablesTruncation(task());
    return truncation ? t("delegations.deliverablesTruncated", truncation) : null;
  };
  const hovered = signal(false);
  let lastChildId = untracked(() => task().childThreadId);
  effect(() => {
    const nextChildId = task().childThreadId;
    if (nextChildId === lastChildId) return;
    lastChildId = nextChildId;
    if (untracked(hovered)) hovered.set(false);
  });
  const hoverTarget = computed(() => (hovered() && props.entry.childExists ? task().childThreadId : null));
  effect(() => {
    const id = hoverTarget();
    if (!id) return;
    const timer = setTimeout(() => prefetchConversation(id), 75);
    cleanup(() => clearTimeout(timer));
  });
  return (
    <View
      class="group mx-2 rounded-lg corner-squircle hover:bg-accent"
      style={{ marginLeft: 8 + props.entry.depth * INDENT }}
    >
      <PressSurface
        accessibilityLabel={[
          `#${task().number}`,
          task().title,
          taskModelLabel(task()),
          detail(),
          status(),
          ...(props.entry.chatted ? [t("delegations.chattedTag")] : []),
          ...(state() ? [state()!] : []),
          ...(deliverablesHint() ? [deliverablesHint()!] : []),
        ].join(t("checklist.listJoiner"))}
        disabled={!props.entry.childExists}
        onMouseEnter={() => hovered.set(true)}
        onMouseLeave={() => hovered.set(false)}
        onPressDown={() => {
          if (props.entry.childExists) prefetchConversation(task().childThreadId);
        }}
        onPress={(event) => openDelegation(task(), event.modifiers.shift)}
        tooltip={
          !props.entry.childExists && task().status === "pending_approval" ? (
            <TooltipText text={t("delegations.pendingChildTooltip")} />
          ) : undefined
        }
        class={`min-h-[${rowDensity("list").detailHeight}px] gap-0.5 rounded-lg corner-squircle py-[${rowDensity("list").padding}px] pl-2 pr-16`}
      >
        <View class="flex-row items-center gap-1.5">
          <Text class={`w-9 ${uiText("xs")} tabular-nums text-faint`}>{`#${task().number}`}</Text>
          <Text class={`line-clamp-1 min-w-0 flex-1 ${uiText("sm")} text-foreground`}>{task().title}</Text>
          <StatusMark entry={props.entry} />
        </View>
        <View class="flex-row items-center gap-1.5 pl-[42px]">
          <ProviderIcon provider={taskModel(task()).provider} size={12} />
          <TaskSpeed selection={taskModel(task())} />
          <Text class={`line-clamp-1 shrink ${uiText("xs")} text-muted-foreground`}>{taskModelLabel(task())}</Text>
          <Text class={`${uiText("xs")} text-faint`}>{detail()}</Text>
          <If when={props.entry.chatted}>
            <Icon name="chat" size={12} class="text-faint" />
          </If>
          <If when={state()}>{(s) => <Text class={`${uiText("xs")} text-faint`}>{s()}</Text>}</If>
          <If when={deliverablesHint()}>
            {(hint) => <Text class={`shrink-0 ${uiText("xs")} tabular-nums text-faint`}>{hint()}</Text>}
          </If>
        </View>
      </PressSurface>
      <View
        class={`absolute right-1.5 top-1.5 flex-row opacity-0 group-hover:opacity-100 ${HOVER_REVEAL}`}
        focusWithinStyle={{ opacity: 1 }}
      >
        <PromoteToggle threadId={task().childThreadId} size="sm" />
        <IconButton
          icon="back"
          label={t("delegations.locateInMain")}
          size="sm"
          tooltip
          onPress={() => locateTask(task())}
        />
      </View>
    </View>
  );
}
