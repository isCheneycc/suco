// Virtualized sidebar. Each cell owns the spacing around its card, with the tree line spanning the whole cell.
import { uiFont, uiText } from "../../platform/fonts.ts";
import { activeLocale, t, tp } from "../../platform/i18n.ts";
import { cleanup, computed, effect, keymap, List, type ListRef, signal, Text, untracked, View, type JSX } from "nsh";
import { Button, Input, Tooltip } from "nsh/base";
import type { Project, Thread, ThreadGroup } from "@suco/protocol";
import {
  Chevron,
  DotMatrix,
  HOVER_REVEAL,
  Icon,
  MenuDivider,
  MenuRow,
  IconButton,
  IconMenuButton,
  ProviderIcon,
  RowContextMenu,
  SubmenuRow,
  TooltipText,
} from "../../components/index.ts";
import { TOOLTIP_ENDING, TOOLTIP_MOTION, TOOLTIP_STARTING } from "../../components/motion.ts";
import { orchestration } from "../../stores/host.ts";
import { SEEN_SINCE, seenFailures } from "../../stores/liveStripState.ts";
import { modelDisplayName, modelNamePending } from "../../stores/modelNames.ts";
import {
  buildSidebar,
  groupKey,
  isDelegated,
  NO_PROJECT_GROUP,
  type SidebarRow,
  type SidebarThreadStatus,
  UNTITLED,
  untitledSession,
} from "../../stores/sidebarModel.ts";
import {
  expandThreadChildren,
  folds,
  mainView,
  openHome,
  openThread,
  rowDensity,
  sidebarMode,
  toggleGroup,
  toggleThreadChildren,
} from "../../stores/ui.ts";
import { homeProject } from "../projects/actions.ts";
import { sidebarActivity } from "./activity.ts";
import {
  archiveThread,
  deleteGroup,
  deleteThread,
  moveToGroup,
  openNewGroup,
  openRenameGroup,
  removeProject,
  renameProject,
  renameThread,
  setPinned,
  setPromoted,
} from "./actions.ts";

export { UNTITLED };

/** Lines a row's title up with its group's header text. */
const ROW_START = 10;
const sidebar = () => rowDensity("sidebar");
const headerStyle = (first?: boolean) => ({
  minHeight: sidebar().minHeight,
  marginTop: first ? sidebar().inset : sidebar().headerSpace,
  marginBottom: sidebar().inset,
});

/** The thread whose title is being edited in place. */
const renaming = signal<string | null>(null);
/** A row to scroll to once it is listed (`header:<group key>`): a project found from ⌘K. */
export const revealRow = signal<string | null>(null);

/** The user's groups, oldest first (as the sidebar lists them). */
const sortedGroups = () =>
  [...orchestration().groups.values()].toSorted((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1));

/** "移入分组" / "移出分组" for a top row: the user's groups, the one it is in checked, and a new one. */
function GroupMenuItems(props: { thread: Thread }) {
  const current = (): ThreadGroup | undefined =>
    props.thread.groupId === null ? undefined : orchestration().groups.get(props.thread.groupId);
  return (
    <>
      <SubmenuRow
        label={t("sidebar.moveToGroup")}
        leading={<Icon name="list" size={16} class="text-muted-foreground" />}
      >
        <If
          when={sortedGroups().length > 0}
          else={<MenuRow label={t("sidebar.noGroups")} disabled onSelect={() => {}} />}
        >
          <Each of={sortedGroups()}>
            {(group) => (
              <MenuRow
                label={group().name}
                checked={current()?.id === group().id}
                radio
                onSelect={() => {
                  if (current()?.id !== group().id) void moveToGroup(props.thread, group());
                }}
              />
            )}
          </Each>
        </If>
        <MenuDivider />
        <MenuRow label={t("menu.newGroup")} icon="plus" onSelect={() => openNewGroup(props.thread.id)} />
      </SubmenuRow>
      <If when={current()}>
        <MenuRow
          label={t("sidebar.removeFromGroup")}
          icon="close"
          onSelect={() => void moveToGroup(props.thread, null)}
        />
      </If>
    </>
  );
}

/** `topRow`: a group's top-level row, which may go into one of the user's groups. */
function ThreadMenuItems(props: { thread: Thread; topRow: boolean }) {
  return (
    <>
      <MenuRow label={t("sidebar.rename")} icon="edit" onSelect={() => renaming.set(props.thread.id)} />
      <If when={props.thread.pinnedAt === null}>
        <MenuRow label={t("sidebar.pin")} icon="pin" onSelect={() => setPinned(props.thread, true)} />
      </If>
      <If when={props.topRow}>
        <GroupMenuItems thread={props.thread} />
      </If>
      <If when={isDelegated(props.thread) && props.thread.promotedAt !== null}>
        <MenuRow
          label={t("sidebar.removeFromSidebar")}
          icon="sidebarOut"
          onSelect={() => void setPromoted(props.thread, false)}
        />
      </If>
      <MenuRow label={t("sidebar.archive")} icon="archive" onSelect={() => void archiveThread(props.thread)} />
      <MenuDivider />
      <MenuRow
        label={t("sidebar.deleteSession")}
        icon="trash"
        destructive
        onSelect={() => void deleteThread(props.thread)}
      />
    </>
  );
}

function GroupMenu(props: { group: ThreadGroup }) {
  return (
    <>
      <MenuRow label={t("sidebar.rename")} icon="edit" onSelect={() => openRenameGroup(props.group.id)} />
      <MenuDivider />
      <MenuRow
        label={t("sidebar.deleteGroup")}
        icon="trash"
        destructive
        onSelect={() => void deleteGroup(props.group)}
      />
    </>
  );
}

/** A user group's header: fold, its name on one line, and "…" (rename, delete) on hover or a secondary click. */
function UserGroupHeader(props: { group: ThreadGroup; collapsed: boolean; first?: boolean }) {
  const key = () => groupKey(props.group.id);
  const moreOpen = signal(false);
  return (
    <RowContextMenu
      trigger={
        <View
          style={headerStyle(props.first)}
          class={`group flex-row items-center rounded-lg hover:bg-sidebar-accent ${moreOpen() ? "bg-sidebar-accent" : ""}`}
        >
          <Button
            accessibilityLabel={props.group.name}
            expanded={!props.collapsed}
            onPress={() => toggleGroup(key())}
            class="flex-1 flex-row items-center gap-1 rounded-lg pl-2.5"
            // Room for the "…" at its right, so a long name ends before it.
            style={{ minHeight: sidebar().minHeight, paddingRight: 36 }}
          >
            <Text
              class={`line-clamp-1 shrink ${uiText("xs")} ${moreOpen() ? "text-muted-foreground" : "text-faint group-hover:text-muted-foreground"}`}
            >
              {props.group.name}
            </Text>
            <View class={`pt-0.5 ${moreOpen() ? "opacity-100" : "opacity-0 group-hover:opacity-100"} ${HOVER_REVEAL}`}>
              <Chevron open={!props.collapsed} size={12} />
            </View>
          </Button>
          <View
            class={`absolute right-1 flex-row items-center gap-0.5 ${moreOpen() ? "opacity-100" : "opacity-0 group-hover:opacity-100"} ${HOVER_REVEAL}`}
          >
            <MoreButton
              label={t("sidebar.groupMoreActions", { name: props.group.name })}
              open={moreOpen()}
              onOpenChange={moreOpen.set}
            >
              <GroupMenu group={props.group} />
            </MoreButton>
          </View>
        </View>
      }
    >
      <GroupMenu group={props.group} />
    </RowContextMenu>
  );
}

function ProjectMenuItems(props: { project: Project }) {
  return (
    <>
      <MenuRow label={t("sidebar.renameProject")} icon="edit" onSelect={() => void renameProject(props.project)} />
      <MenuDivider />
      <MenuRow
        label={t("sidebar.removeProject")}
        icon="trash"
        destructive
        onSelect={() => void removeProject(props.project)}
      />
    </>
  );
}

/** The "…" of a row, shown while the row is hovered or its menu is open: opens the same menu as a secondary click. */
function MoreButton(props: {
  label: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  children: JSX.Element;
}) {
  return (
    <IconMenuButton
      label={props.label}
      icon="more"
      size="xs"
      iconSize={16}
      placement="right"
      open={props.open}
      onOpenChange={props.onOpenChange}
      class="hover:bg-foreground/10 hover:text-muted-foreground"
      openClass="bg-foreground/10"
    >
      {props.children}
    </IconMenuButton>
  );
}

/** A new conversation in a group: its project, or none for "no project". */
function newConversationIn(project: Project | null) {
  homeProject.set(project?.id ?? null);
  openHome();
}

function GroupHeaderRow(props: {
  label: string;
  groupKey: string;
  collapsed: boolean;
  first?: boolean;
  moreOpen: boolean;
  newLabel: string;
  onNew: () => void;
  paddingRight: number;
  moreButton?: JSX.Element;
}) {
  return (
    // The row is the hover target: its highlight stays while the pointer is on its buttons.
    <View
      style={headerStyle(props.first)}
      class={`group flex-row items-center rounded-lg hover:bg-sidebar-accent ${props.moreOpen ? "bg-sidebar-accent" : ""}`}
    >
      <Button
        accessibilityLabel={props.label}
        expanded={!props.collapsed}
        onPress={() => toggleGroup(props.groupKey)}
        class="flex-1 flex-row items-center gap-1 rounded-lg pl-2.5"
        // Room for the actions at its right ("…" for a project, "+"), so a long name ends before them.
        style={{ minHeight: sidebar().minHeight, paddingRight: props.paddingRight }}
      >
        <Text
          class={`line-clamp-1 shrink ${uiText("xs")} ${props.moreOpen ? "text-muted-foreground" : "text-faint group-hover:text-muted-foreground"}`}
        >
          {props.label}
        </Text>
        <View class={`pt-0.5 ${props.moreOpen ? "opacity-100" : "opacity-0 group-hover:opacity-100"} ${HOVER_REVEAL}`}>
          <Chevron open={!props.collapsed} size={12} />
        </View>
      </Button>
      <View
        class={`absolute right-1 flex-row items-center gap-0.5 ${props.moreOpen ? "opacity-100" : "opacity-0 group-hover:opacity-100"} ${HOVER_REVEAL}`}
      >
        {props.moreButton}
        <IconButton
          label={props.newLabel}
          icon="plus"
          size="xs"
          iconSize={16}
          onPress={props.onNew}
          class="hover:bg-foreground/10 hover:text-muted-foreground"
        />
      </View>
    </View>
  );
}

function ProjectGroupHeader(props: { project: Project; collapsed: boolean; first?: boolean }) {
  const moreOpen = signal(false);
  return (
    <RowContextMenu
      trigger={
        <GroupHeaderRow
          label={props.project.name}
          groupKey={props.project.id}
          collapsed={props.collapsed}
          first={props.first}
          moreOpen={moreOpen()}
          newLabel={t("sidebar.newSessionInProject")}
          onNew={() => newConversationIn(props.project)}
          paddingRight={62}
          moreButton={
            <MoreButton
              label={t("sidebar.projectMoreActions", { name: props.project.name })}
              open={moreOpen()}
              onOpenChange={moreOpen.set}
            >
              <ProjectMenuItems project={props.project} />
            </MoreButton>
          }
        />
      }
    >
      <ProjectMenuItems project={props.project} />
    </RowContextMenu>
  );
}

function NoProjectGroupHeader(props: { collapsed: boolean; first?: boolean }) {
  return (
    <GroupHeaderRow
      label={t("common.noProject")}
      groupKey={NO_PROJECT_GROUP}
      collapsed={props.collapsed}
      first={props.first}
      moreOpen={false}
      newLabel={t("session.new")}
      onNew={() => newConversationIn(null)}
      paddingRight={36}
    />
  );
}

/** Tooltip & accessibility label for the right-side status indicator. */
function statusTooltip(status: SidebarThreadStatus): string | undefined {
  switch (status.kind) {
    case "approval":
    case "input":
      return status.badge ?? undefined;
    case "running":
      if (status.stopping) return t("sidebar.statusStopping");
      if (status.runningFailedCount > 0)
        return tp(
          "sidebar.statusRunningWithFailed.one",
          "sidebar.statusRunningWithFailed.other",
          status.runningFailedCount,
        );
      if (status.guestModel) return t("sidebar.statusRunningGuest", { model: modelDisplayName(status.guestModel) });
      return t("sidebar.statusRunning");
    case "waiting":
      return status.waitingCount >= 2
        ? t("sidebar.statusWaitingMany", { count: status.waitingCount })
        : t("sidebar.statusWaiting");
    case "failed":
      if (status.failedSource?.kind === "delegation") {
        return status.failedSource.taskNumber > 0
          ? t("sidebar.statusDelegationFailedNum", { number: status.failedSource.taskNumber })
          : t("sidebar.statusDelegationFailed");
      }
      if (status.failedSource?.kind === "child") return t("sidebar.statusChildFailed");
      return t("sidebar.statusFailed");
    case "completed":
      return t("sidebar.statusCompleted");
    case "idle":
      return undefined;
  }
}

/** Accessibility label & tooltip for a parent row's line-2 fold button, including collapsed child activity and archived parent state. */
function foldButtonLabel(row: Extract<SidebarRow, { kind: "thread" }>): string {
  if (row.expanded) {
    return row.parentArchived
      ? tp("sidebar.collapseChildrenArchived.one", "sidebar.collapseChildrenArchived.other", row.childCount)
      : tp("sidebar.collapseChildren.one", "sidebar.collapseChildren.other", row.childCount);
  }
  const { running, failed, unread } = row.childSummary;
  const details: string[] = [];
  if (running > 0) details.push(t("sidebar.childRunning", { count: running }));
  if (failed > 0 && row.status.kind !== "failed") details.push(t("sidebar.childFailed", { count: failed }));
  if (running === 0 && failed === 0 && unread > 0) details.push(t("sidebar.childUnread", { count: unread }));
  if (details.length > 0) {
    const joined = details.join(activeLocale() === "en" ? ", " : "，");
    return row.parentArchived
      ? tp("sidebar.expandChildrenDetailsArchived.one", "sidebar.expandChildrenDetailsArchived.other", row.childCount, {
          details: joined,
        })
      : tp("sidebar.expandChildrenDetails.one", "sidebar.expandChildrenDetails.other", row.childCount, {
          details: joined,
        });
  }
  return row.parentArchived
    ? tp("sidebar.expandChildrenArchived.one", "sidebar.expandChildrenArchived.other", row.childCount)
    : tp("sidebar.expandChildren.one", "sidebar.expandChildren.other", row.childCount);
}

/** Tooltip placed 4pt outside the sidebar's right border (16pt row+card right inset + 4pt gap = 20pt offset). */
function SidebarEdgeTooltip(props: { text: string }) {
  return (
    <Tooltip
      placement="right"
      offset={20}
      class={`rounded-md bg-foreground px-2 py-1 ${TOOLTIP_MOTION} ${uiFont()}`}
      startingClass={TOOLTIP_STARTING}
      endingClass={TOOLTIP_ENDING}
    >
      <Text class={`${uiText("xs")} text-background`}>{props.text}</Text>
    </Tooltip>
  );
}

/** Inline rename input replacing only line 1 in place so 2-line height and the left tree track stay unbroken. */
function RenameLineInput(props: {
  threadId: string;
  initialTitle: string;
  compact?: boolean;
  onBlurExit?: () => void;
}) {
  const targetId = untracked(() => props.threadId);
  const initialTitle = untracked(() => props.initialTitle);
  let draft = initialTitle;
  let unbindEscape: (() => void) | null = null;
  let settled = false;
  const finish = (commit: boolean, fromBlur = false) => {
    if (settled) return;
    settled = true;
    if (fromBlur) props.onBlurExit?.();
    unbindEscape?.();
    unbindEscape = null;
    if (untracked(renaming) !== targetId) return;
    renaming.set(null);
    const trimmed = draft.trim();
    if (!commit || trimmed === "" || trimmed === initialTitle.trim()) return;
    const target = untracked(orchestration).threads.get(targetId);
    if (target) renameThread(target, draft);
  };
  cleanup(() => {
    settled = true;
    unbindEscape?.();
    unbindEscape = null;
  });
  return (
    <View class="flex-1 flex-row items-center pr-1">
      <Input
        accessibilityLabel={t("sidebar.sessionTitleInput")}
        defaultValue={draft}
        placeholder={untitledSession()}
        autoFocus
        selectTextOnFocus
        maxLength={200}
        onChange={({ value }) => (draft = value)}
        onSubmit={() => finish(true)}
        // The input does not pass Escape on to the view's key events; bind it while editing.
        onFocus={() => {
          unbindEscape?.();
          unbindEscape = keymap.bind("escape", () => finish(false), { when: "always", overFocused: true });
        }}
        onBlur={() => finish(true, true)}
        class={`${props.compact ? "min-h-[22px]" : "min-h-6"} ${uiText(props.compact ? 13 : "sm")} flex-1 rounded-md border border-ring bg-card px-1.5 text-foreground`}
      />
    </View>
  );
}

/** The status is part of the row hit target. Only the hover menu and unpin have separate actions. */
function StatusSlot(props: { status: SidebarThreadStatus; pinned: boolean; hovered: boolean; moreOpen: boolean }) {
  const isBlocking = () => props.status.kind === "approval" || props.status.kind === "input";
  const approval = () => props.status.kind === "approval";
  const tip = () => statusTooltip(props.status);
  // Shift blocking badges left while hover actions show so both the badge and `⋯` remain visible and clickable.
  const blockingShift = () => (props.hovered || props.moreOpen ? (props.pinned ? 52 : 26) : 0);

  return (
    <If
      when={isBlocking()}
      else={
        <If when={props.status.kind !== "idle"}>
          <View
            class={`shrink-0 flex-row items-center justify-end gap-1 pl-1 ${props.moreOpen ? "opacity-0" : "group-hover:opacity-0"} ${HOVER_REVEAL}`}
            accessibilityLabel={tip()}
            tooltip={tip() ? <TooltipText text={tip()!} placement="right" /> : undefined}
          >
            <If when={props.status.kind === "running"}>
              <View class="h-[14px] w-[14px] items-center justify-center">
                <DotMatrix size={14} />
              </View>
            </If>
            <If when={props.status.kind === "failed"}>
              <View class="h-[14px] w-[14px] items-center justify-center">
                <Icon name="warning" size={12} class="text-destructive" />
              </View>
            </If>
            <If when={props.status.kind === "waiting"}>
              <View class="min-w-[14px] flex-row items-center justify-center gap-0.5">
                <Icon name="clock" size={12} class="text-muted-foreground" />
                <If when={props.status.waitingCount >= 2}>
                  <Text class={`${uiText(11)} tabular-nums text-faint`}>{String(props.status.waitingCount)}</Text>
                </If>
              </View>
            </If>
            <If when={props.status.kind === "completed"}>
              <View class="h-[14px] w-[14px] items-center justify-center">
                <Icon name="check" size={12} class="text-success" />
              </View>
            </If>
          </View>
        </If>
      }
    >
      <View
        focusable={false}
        class="min-h-5 shrink-0 flex-row items-center gap-1"
        style={{ marginRight: blockingShift() }}
      >
        <Icon name={approval() ? "shield" : "chat"} size={12} class={approval() ? "text-warning" : "text-link"} />
        <Text class={`${uiText(11, 500)} text-muted-foreground`}>{props.status.badge}</Text>
      </View>
    </If>
  );
}

/** Line 1 title with width-protected cross-project prefix. */
function TitleLabel(props: {
  title: string;
  projectName: string | null;
  child: boolean;
  parentHeader: boolean;
  bright: boolean;
}) {
  const sizeClass = (weight = 400) => (props.child ? uiText(13, weight, 18) : uiText("sm", weight, 20));
  const colorClass = () =>
    props.bright ? "text-sidebar-foreground" : "text-muted-foreground group-hover:text-sidebar-foreground";
  return (
    <View class="min-w-0 flex-1 flex-row items-center gap-1">
      <If when={props.projectName}>
        {(name) => (
          <Text class={`max-w-[76px] shrink-0 line-clamp-1 ${sizeClass()} text-faint`}>
            {activeLocale() === "en" ? `${name()}:` : `${name()}：`}
          </Text>
        )}
      </If>
      <Text class={`min-w-0 flex-1 line-clamp-1 ${sizeClass(props.parentHeader ? 500 : 400)} ${colorClass()}`}>
        {props.title}
      </Text>
    </View>
  );
}

/** Model line (Scheme B): 12pt ProviderIcon + `modelDisplayName(thread.model)` guarded by `modelNamePending`. */
function ModelLine(props: { thread: Thread; parentArchived: boolean; onPress: () => void }) {
  return (
    <View class="min-h-4 min-w-0 flex-row items-center">
      <View
        class={`min-h-4 min-w-0 ${props.parentArchived ? "shrink" : "flex-1"} flex-row items-center gap-1.5`}
        onPress={props.onPress}
      >
        <View class="h-3 w-3 shrink-0 items-center justify-center">
          <ProviderIcon provider={props.thread.model.provider} size={12} />
        </View>
        <If when={!modelNamePending(props.thread.model)}>
          <Text class={`min-w-0 shrink line-clamp-1 ${uiText(11.5, 400, 16)} text-faint`}>
            {modelDisplayName(props.thread.model)}
          </Text>
        </If>
      </View>
      <If when={props.parentArchived}>
        <View
          class="ml-1.5 h-4 w-3 shrink-0 items-center justify-center"
          accessibilityLabel={t("sidebar.parentArchived")}
          tooltip={<TooltipText text={t("sidebar.parentArchived")} placement="right" />}
          onPress={props.onPress}
        >
          <Icon name="archive" size={12} class="text-faint" />
        </View>
        <View class="h-4 flex-1" accessibilityElementsHidden onPress={props.onPress} />
      </If>
    </View>
  );
}

type ThreadSidebarRow = Extract<SidebarRow, { kind: "thread" }>;
type ThreadRowVariant = "child" | "parent" | "standaloneModel" | "leaf";

function isRowSelected(threadId: string): boolean {
  const view = mainView();
  return view.kind === "thread" && view.threadId === threadId;
}

/** Brighten title when selected, menu open, blocked, unread failed, or unread completed. */
function isTitleBright(row: ThreadSidebarRow, selected: boolean, moreOpen: boolean): boolean {
  if (selected || moreOpen) return true;
  const k = row.status.kind;
  return k === "approval" || k === "input" || k === "failed" || k === "completed";
}

function RowHoverActions(props: {
  thread: Thread;
  title: string;
  topRow: boolean;
  isEditing: boolean;
  moreOpen: boolean;
  onMoreOpenChange: (open: boolean) => void;
}) {
  return (
    <If when={!props.isEditing}>
      <View
        class={`absolute -right-1 flex-row items-center gap-0.5 ${props.moreOpen ? "opacity-100" : "opacity-0 group-hover:opacity-100"} ${HOVER_REVEAL}`}
      >
        <If when={props.thread.pinnedAt !== null}>
          <IconButton
            label={t("sidebar.unpinSession", { title: props.title })}
            icon="pinOff"
            size="xs"
            iconSize={16}
            tooltip={props.moreOpen ? undefined : t("sidebar.unpin")}
            tooltipPlacement="bottom"
            onPress={() => setPinned(props.thread, false)}
            class="hover:bg-foreground/10 hover:text-muted-foreground"
          />
        </If>
        <MoreButton
          label={t("sidebar.sessionMoreActions", { title: props.title })}
          open={props.moreOpen}
          onOpenChange={props.onMoreOpenChange}
        >
          <ThreadMenuItems thread={props.thread} topRow={props.topRow} />
        </MoreButton>
      </View>
    </If>
  );
}

function ThreadLine1(props: {
  row: ThreadSidebarRow;
  compact: boolean;
  parent: boolean;
  child: boolean;
  selected: boolean;
  bright: boolean;
  isEditing: boolean;
  hovered: boolean;
  moreOpen: boolean;
  onMoreOpenChange: (open: boolean) => void;
  onPrimaryPress: () => void;
  onRenameBlurExit?: () => void;
}) {
  const thread = () => props.row.thread;
  const title = () => thread().title || untitledSession();
  const primaryLabel = () =>
    [title(), props.row.status.badge, props.parent ? foldButtonLabel(props.row) : null]
      .filter(Boolean)
      .join(activeLocale() === "en" ? ", " : "，");

  return (
    <View
      class="relative flex-row items-center gap-1.5"
      style={{ minHeight: props.compact ? 20 : props.parent ? (props.isEditing ? 24 : 22) : sidebar().minHeight }}
    >
      <If
        when={props.isEditing}
        else={
          <>
            <Button
              accessibilityLabel={primaryLabel()}
              selected={props.selected}
              expanded={props.parent ? props.row.expanded : undefined}
              onPress={props.onPrimaryPress}
              class="min-w-0 flex-1 flex-row items-center gap-1.5"
            >
              <TitleLabel
                title={title()}
                projectName={props.row.projectName}
                child={props.child}
                parentHeader={props.parent}
                bright={props.bright}
              />
              <StatusSlot
                status={props.row.status}
                pinned={thread().pinnedAt !== null}
                hovered={props.hovered}
                moreOpen={props.moreOpen}
              />
            </Button>
          </>
        }
      >
        <RenameLineInput
          threadId={thread().id}
          initialTitle={thread().title}
          compact={props.compact}
          onBlurExit={props.onRenameBlurExit}
        />
      </If>
      <RowHoverActions
        thread={thread()}
        title={title()}
        topRow={props.row.level === 0}
        isEditing={props.isEditing}
        moreOpen={props.moreOpen}
        onMoreOpenChange={props.onMoreOpenChange}
      />
    </View>
  );
}

interface ThreadVariantProps {
  row: ThreadSidebarRow;
  hovered: boolean;
  onHoveredChange: (next: boolean) => void;
  moreOpen: boolean;
  onMoreOpenChange: (open: boolean) => void;
}

/** Expanded child: indent the card only, leaving the track in the cell gutter. */
function ChildThreadRow(props: ThreadVariantProps) {
  const thread = () => props.row.thread;
  const selected = () => isRowSelected(thread().id);
  const isEditing = () => renaming() === thread().id;
  const bright = () => isTitleBright(props.row, selected(), props.moreOpen);

  return (
    <View
      style={{ minHeight: sidebar().childHeight }}
      class={`group ml-[24px] justify-center rounded-lg px-2 hover:bg-sidebar-accent ${
        selected() || props.moreOpen ? "bg-sidebar-accent" : ""
      }`}
      onMouseEnter={() => props.onHoveredChange(true)}
      onMouseLeave={() => props.onHoveredChange(false)}
    >
      <View
        class="absolute inset-0"
        accessibilityElementsHidden
        onPress={() => !isEditing() && openThread(thread().id)}
      />
      <ThreadLine1
        row={props.row}
        compact
        parent={false}
        child
        selected={selected()}
        bright={bright()}
        isEditing={isEditing()}
        hovered={props.hovered}
        moreOpen={props.moreOpen}
        onMoreOpenChange={props.onMoreOpenChange}
        onPrimaryPress={() => openThread(thread().id)}
      />
      <View class="mt-0.5">
        <ModelLine
          thread={thread()}
          parentArchived={props.row.parentArchived}
          onPress={() => openThread(thread().id)}
        />
      </View>
    </View>
  );
}

function ParentThreadRow(props: ThreadVariantProps) {
  const thread = () => props.row.thread;
  const selected = () => isRowSelected(thread().id);
  const isEditing = () => renaming() === thread().id;
  const bright = () => isTitleBright(props.row, selected(), props.moreOpen);
  // Suppresses the mouseUp `onParentPress` from the same click that blurred `RenameLineInput` on this card.
  let suppressParentPress = false;

  /** Unified whole-row click for a parent card: open+expand if unselected & collapsed, toggle if already selected, keep expanded when switching back. */
  const onParentPress = () => {
    if (isEditing()) return;
    if (suppressParentPress) {
      suppressParentPress = false;
      return;
    }
    const wasSelected = selected();
    const id = thread().id;
    openThread(id);
    if (wasSelected) {
      toggleThreadChildren(id);
    } else if (!props.row.expanded) {
      expandThreadChildren(id);
    }
  };

  const collapsedRunning = () => (!props.row.expanded ? props.row.childSummary.running : 0);
  const collapsedFailed = () =>
    !props.row.expanded && props.row.status.kind !== "failed" ? props.row.childSummary.failed : 0;
  const collapsedUnread = () =>
    !props.row.expanded &&
    props.row.status.kind !== "completed" &&
    props.row.childSummary.running === 0 &&
    props.row.childSummary.failed === 0
      ? props.row.childSummary.unread
      : 0;
  const hasCollapsedBadges = () => collapsedRunning() > 0 || collapsedFailed() > 0 || collapsedUnread() > 0;
  const foldLabel = () => foldButtonLabel(props.row);

  return (
    <View
      class={`group relative justify-center rounded-lg pr-2 hover:bg-sidebar-accent ${
        selected() || props.moreOpen ? "bg-sidebar-accent" : ""
      }`}
      style={{ paddingLeft: ROW_START, minHeight: sidebar().parentHeight }}
      onMouseEnter={() => props.onHoveredChange(true)}
      onMouseLeave={() => {
        props.onHoveredChange(false);
        suppressParentPress = false;
      }}
    >
      {/* Full-card hit layer underneath line1/line2 so card padding and inter-line gap trigger onParentPress without swallowing sibling controls or AX nodes. */}
      <View class="absolute inset-0 rounded-lg" accessibilityElementsHidden onPress={onParentPress} />
      <ThreadLine1
        row={props.row}
        compact={false}
        parent
        child={false}
        selected={selected()}
        bright={bright()}
        isEditing={isEditing()}
        hovered={props.hovered}
        moreOpen={props.moreOpen}
        onMoreOpenChange={props.onMoreOpenChange}
        onPrimaryPress={onParentPress}
        onRenameBlurExit={() => {
          if (props.hovered) suppressParentPress = true;
        }}
      />
      {/* Second wrapped line inside the unified parent card: chevron center aligns with 16px tree line, right badges align with line-1 StatusSlot, whole line triggers onParentPress with tooltip outside sidebar right edge. */}
      <View
        class="relative mt-0.5 min-h-4 min-w-0 flex-row items-center justify-between gap-2"
        accessibilityLabel={foldLabel()}
        tooltip={isEditing() ? undefined : <SidebarEdgeTooltip text={foldLabel()} />}
        onPress={onParentPress}
      >
        <View class="min-w-0 flex-1 flex-row items-center gap-1">
          <Chevron
            open={props.row.expanded}
            size={12}
            tint="text-faint group-hover:text-muted-foreground"
            class="shrink-0"
          />
          <View class="shrink-0 flex-row items-center gap-0.5">
            <Icon name="subThread" size={12} class="shrink-0 text-faint group-hover:text-muted-foreground" />
            <Text class={`shrink-0 ${uiText(11.5, 400, 16)} tabular-nums text-faint group-hover:text-muted-foreground`}>
              {String(props.row.childCount)}
            </Text>
          </View>
          <If when={props.row.showModelLine}>
            <View class="ml-1.5 min-w-0 flex-1 flex-row items-center gap-1">
              <View class="h-3 w-3 shrink-0 items-center justify-center">
                <ProviderIcon provider={thread().model.provider} size={12} />
              </View>
              <If when={!modelNamePending(thread().model)}>
                <Text class={`min-w-0 shrink line-clamp-1 ${uiText(11.5, 400, 16)} text-faint`}>
                  {modelDisplayName(thread().model)}
                </Text>
              </If>
              <If when={props.row.parentArchived}>
                <Icon name="archive" size={12} class="shrink-0 text-faint" />
              </If>
            </View>
          </If>
        </View>
        <If when={hasCollapsedBadges()}>
          <View class="min-w-[14px] shrink-0 flex-row items-center justify-center gap-1.5">
            <If when={collapsedRunning() > 0}>
              <View class="flex-row items-center gap-0.5">
                <Icon name="inProgress" size={12} class="text-primary" />
                <If when={collapsedRunning() >= 2}>
                  <Text class={`${uiText(11, 500, 16)} tabular-nums text-primary`}>{String(collapsedRunning())}</Text>
                </If>
              </View>
            </If>
            <If when={collapsedFailed() > 0}>
              <View class="flex-row items-center gap-0.5">
                <Icon name="warning" size={12} class="text-destructive" />
                <If when={collapsedFailed() >= 2}>
                  <Text class={`${uiText(11, 500, 16)} tabular-nums text-destructive`}>
                    {String(collapsedFailed())}
                  </Text>
                </If>
              </View>
            </If>
            <If when={collapsedUnread() > 0}>
              <View class="flex-row items-center gap-0.5">
                <Icon name="check" size={12} class="text-success" />
                <If when={collapsedUnread() >= 2}>
                  <Text class={`${uiText(11, 500, 16)} tabular-nums text-success`}>{String(collapsedUnread())}</Text>
                </If>
              </View>
            </If>
          </View>
        </If>
      </View>
    </View>
  );
}

/** Pinned or parent-archived child thread without visible descendants. */
function StandaloneModelRow(props: ThreadVariantProps) {
  const thread = () => props.row.thread;
  const selected = () => isRowSelected(thread().id);
  const isEditing = () => renaming() === thread().id;
  const bright = () => isTitleBright(props.row, selected(), props.moreOpen);

  return (
    <View
      class={`group justify-center rounded-lg pr-2 hover:bg-sidebar-accent ${
        selected() || props.moreOpen ? "bg-sidebar-accent" : ""
      }`}
      style={{ paddingLeft: ROW_START, minHeight: sidebar().modelHeight }}
      onMouseEnter={() => props.onHoveredChange(true)}
      onMouseLeave={() => props.onHoveredChange(false)}
    >
      <View
        class="absolute inset-0"
        accessibilityElementsHidden
        onPress={() => !isEditing() && openThread(thread().id)}
      />
      <ThreadLine1
        row={props.row}
        compact
        parent={false}
        child={false}
        selected={selected()}
        bright={bright()}
        isEditing={isEditing()}
        hovered={props.hovered}
        moreOpen={props.moreOpen}
        onMoreOpenChange={props.onMoreOpenChange}
        onPrimaryPress={() => openThread(thread().id)}
      />
      <View class="mt-0.5">
        <ModelLine
          thread={thread()}
          parentArchived={props.row.parentArchived}
          onPress={() => openThread(thread().id)}
        />
      </View>
    </View>
  );
}

/** Ordinary single-line top-level thread. */
function LeafThreadRow(props: ThreadVariantProps) {
  const thread = () => props.row.thread;
  const selected = () => isRowSelected(thread().id);
  const isEditing = () => renaming() === thread().id;
  const bright = () => isTitleBright(props.row, selected(), props.moreOpen);

  return (
    <View
      class={`group justify-center rounded-lg pr-2 hover:bg-sidebar-accent ${
        selected() || props.moreOpen ? "bg-sidebar-accent" : ""
      }`}
      style={{ paddingLeft: ROW_START, minHeight: sidebar().minHeight }}
      onMouseEnter={() => props.onHoveredChange(true)}
      onMouseLeave={() => props.onHoveredChange(false)}
    >
      <View
        class="absolute inset-0"
        accessibilityElementsHidden
        onPress={() => !isEditing() && openThread(thread().id)}
      />
      <ThreadLine1
        row={props.row}
        compact={false}
        parent={false}
        child={false}
        selected={selected()}
        bright={bright()}
        isEditing={isEditing()}
        hovered={props.hovered}
        moreOpen={props.moreOpen}
        onMoreOpenChange={props.onMoreOpenChange}
        onPrimaryPress={() => openThread(thread().id)}
      />
    </View>
  );
}

function ThreadRow(props: { row: ThreadSidebarRow }) {
  const thread = () => props.row.thread;
  const isEditing = () => renaming() === thread().id;
  // Mount each structural variant once and update its props in place so clicking, selecting, hovering, or folding
  // never tears down and recreates the native view subtree.
  const variant = computed<ThreadRowVariant>(() => {
    if (props.row.level > 0) return "child";
    if (props.row.childCount > 0) return "parent";
    if (props.row.showModelLine) return "standaloneModel";
    return "leaf";
  });
  const moreOpen = signal(false);
  const hovered = signal(false);

  effect(() => {
    if (renaming() === thread().id) moreOpen.set(false);
  });
  effect(() => {
    variant();
    untracked(() => hovered.set(false));
  });

  const renderVariant = () => {
    switch (variant()) {
      case "child":
        return (
          <ChildThreadRow
            row={props.row}
            hovered={hovered()}
            onHoveredChange={hovered.set}
            moreOpen={moreOpen()}
            onMoreOpenChange={moreOpen.set}
          />
        );
      case "parent":
        return (
          <ParentThreadRow
            row={props.row}
            hovered={hovered()}
            onHoveredChange={hovered.set}
            moreOpen={moreOpen()}
            onMoreOpenChange={moreOpen.set}
          />
        );
      case "standaloneModel":
        return (
          <StandaloneModelRow
            row={props.row}
            hovered={hovered()}
            onHoveredChange={hovered.set}
            moreOpen={moreOpen()}
            onMoreOpenChange={moreOpen.set}
          />
        );
      case "leaf":
        return (
          <LeafThreadRow
            row={props.row}
            hovered={hovered()}
            onHoveredChange={hovered.set}
            moreOpen={moreOpen()}
            onMoreOpenChange={moreOpen.set}
          />
        );
    }
  };

  return (
    <RowContextMenu
      disabled={isEditing()}
      trigger={
        <View
          class="relative"
          style={{
            paddingTop: sidebar().inset,
            paddingBottom: sidebar().inset + (variant() === "child" && props.row.isLastChild ? 6 : 0),
          }}
        >
          {renderVariant()}
          <If when={variant() === "parent" && props.row.expanded}>
            <View
              class="absolute bottom-0 left-[16px] w-px bg-sidebar-border"
              style={{ height: sidebar().inset, pointerEvents: "none" }}
            />
          </If>
          <If when={variant() === "child"}>
            {/* Left 1px tree track: continuous vertical bar for middle children, 5pt rounded `└` for the last child. */}
            <If
              when={props.row.isLastChild}
              else={
                <View
                  class="absolute bottom-0 left-[16px] top-0 w-px bg-sidebar-border"
                  style={{ pointerEvents: "none" }}
                />
              }
            >
              <View
                class="absolute left-[16px] top-0 h-[14px] w-[8px] rounded-bl-[5px] border-b border-l border-sidebar-border"
                style={{ pointerEvents: "none" }}
              />
            </If>
          </If>
        </View>
      }
    >
      <ThreadMenuItems thread={thread()} topRow={props.row.level === 0} />
    </RowContextMenu>
  );
}

/** Keeps a narrowed view of a recycled list cell's row while its kind and business key stay matched. */
function narrowRow<K extends SidebarRow["kind"]>(
  source: () => SidebarRow,
  expectedKind: K,
  expectedKey: string,
): () => Extract<SidebarRow, { kind: K }> {
  let last = untracked(source) as Extract<SidebarRow, { kind: K }>;
  return () => {
    const current = source();
    if (current.kind === expectedKind && current.key === expectedKey) {
      last = current as Extract<SidebarRow, { kind: K }>;
    }
    return last;
  };
}

function Row(props: { row: SidebarRow; first: boolean }) {
  const row = () => props.row;
  // Isolate row instances by kind + business key so folding/updates on the same row update in place without flashing,
  // while recycling a cell to another thread/project/group remounts its context menu and local UI state cleanly.
  const identity = computed(() => `${props.row.kind}\0${props.row.key}`);
  return (
    <View class="px-2">
      {(() => {
        identity();
        const initial = untracked(row);
        switch (initial.kind) {
          case "pinnedHeader":
            return (
              <View style={headerStyle(props.first)} class="flex-row items-center gap-1 px-2.5">
                <Text class={`${uiText("xs")} text-faint`}>{t("sidebar.pinned")}</Text>
                <Icon name="pin" size={12} class="text-faint" />
              </View>
            );
          case "groupHeader": {
            const r = narrowRow(row, "groupHeader", initial.key);
            return <UserGroupHeader group={r().group} collapsed={r().collapsed} first={props.first} />;
          }
          case "groupEmpty":
            return (
              <View class="justify-center px-2.5" style={{ minHeight: sidebar().minHeight }}>
                <Text class={`line-clamp-1 ${uiText("xs")} text-faint`}>{t("sidebar.groupEmpty")}</Text>
              </View>
            );
          case "projectHeader": {
            const r = narrowRow(row, "projectHeader", initial.key);
            return <ProjectGroupHeader project={r().project} collapsed={r().collapsed} first={props.first} />;
          }
          case "noProjectHeader": {
            const r = narrowRow(row, "noProjectHeader", initial.key);
            return <NoProjectGroupHeader collapsed={r().collapsed} first={props.first} />;
          }
          case "empty":
            return (
              <View class="justify-center px-2.5" style={{ minHeight: sidebar().minHeight }}>
                <Text class={`${uiText("xs")} text-faint`}>{t("sidebar.noSessions")}</Text>
              </View>
            );
          case "thread": {
            const r = narrowRow(row, "thread", initial.key);
            return <ThreadRow row={r()} />;
          }
        }
      })()}
    </View>
  );
}

export function ThreadList() {
  const rows = computed(() => {
    const act = sidebarActivity();
    const unreadFailed = act.unreadFailed.size > 0 ? new Set(act.unreadFailed.keys()) : undefined;
    return buildSidebar(orchestration(), {
      ...folds(),
      mode: sidebarMode(),
      unreadCompleted: act.unreadCompleted,
      unreadFailed,
      seenFailures: seenFailures(),
      seenSince: SEEN_SINCE,
    });
  });
  let list: ListRef | undefined;
  // A row asked for (`revealRow`) is scrolled to the top once it is listed.
  effect(() => {
    const key = revealRow();
    const index = key === null ? -1 : rows().findIndex((row) => row.key === key);
    if (index < 0 || !list) return;
    untracked(() => {
      revealRow.set(null);
      list?.scrollToIndex({ index, viewPosition: 0 });
    });
  });
  return (
    <List
      ref={(r) => (list = r)}
      each={rows()}
      keyExtractor={(row) => row.key}
      estimatedItemSize={sidebar().itemSize}
      style={{ flex: 1 }}
    >
      {(row, index) => <Row row={row()} first={index() === 0} />}
    </List>
  );
}
