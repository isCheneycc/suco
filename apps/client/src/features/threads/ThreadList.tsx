// Virtualized sidebar. Each cell owns the spacing around its card, with the tree line spanning the whole cell.
import { copyText } from "../session/messageCopy.ts";
import { uiText } from "../../platform/fonts.ts";
import { hasThreadTextDraft } from "../../platform/drafts.ts";
import { activeLocale, t, tp } from "../../platform/i18n.ts";
import {
  batch,
  cleanup,
  computed,
  effect,
  keymap,
  LayoutAnimation,
  List,
  type ListRef,
  reduceMotion,
  Scroll,
  signal,
  Text,
  untracked,
  View,
  type JSX,
} from "nsh";
import { Button, Input } from "nsh/base";
import type { Project, Thread, ThreadGroup } from "@suco/protocol/client";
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
import { prefetchConversation } from "../../stores/conversations.ts";
import { deferredSwitch } from "../../stores/threadSwitch.ts";
import { sameWorkbenchFrame } from "../../stores/workbenchState.ts";
import { attachmentsOf } from "../session/ComposerAttachments.tsx";
import { hasMainList } from "../session/listActivity.ts";
import { paletteOpen } from "../palette/actions.ts";
import { deviceCache, onOrchestrationEvent, onOrchestrationReset, orchestration } from "../../stores/host.ts";
import { SEEN_SINCE, seenFailures } from "../../stores/liveStripState.ts";
import { modelDisplayName, modelNamePending } from "../../stores/modelNames.ts";
import {
  allOrderedProjectIds,
  buildSidebar,
  containerThreadIds,
  groupKey,
  isDelegated,
  NO_PROJECT_GROUP,
  SIDEBAR_PAGE_SIZE,
  type SidebarRow,
  type SidebarThreadStatus,
  UNTITLED,
  untitledSession,
} from "../../stores/sidebarModel.ts";
import {
  buildSidebarDragIndex,
  createSidebarDragController,
  dragPayloadForRow,
  IDLE_DRAG_VIEW,
  isRowDimmedByDrag,
  sameSidebarDragPayload,
  type SidebarDragIndex,
  type SidebarDragViewState,
} from "../../stores/sidebarDrag.ts";
import {
  folds,
  hiddenProjects,
  mainView,
  openHomeInProject,
  openThread,
  revealRow,
  rowDensity,
  sidebarMode,
  sidebarOrder,
  sidebarOrderStore,
  toggleGroup,
  toggleThreadChildren,
} from "../../stores/ui.ts";
import { DropInsertionLine, SidebarDragPreview } from "./SidebarDragChrome.tsx";
import { sidebarActivity } from "./activity.ts";
import {
  archiveThread,
  deleteGroup,
  deleteThread,
  hideEmptyProject,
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
      <MenuRow label={t("sidebar.copySessionId")} icon="copy" onSelect={() => copyText(props.thread.id)} />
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
function UserGroupHeader(props: {
  group: ThreadGroup;
  collapsed: boolean;
  first?: boolean;
  suppressHover?: boolean;
  settled?: boolean;
}) {
  const key = () => groupKey(props.group.id);
  const moreOpen = signal(false);
  let lastId = untracked(() => props.group.id);
  effect(() => {
    const nextId = props.group.id;
    if (nextId === lastId) return;
    lastId = nextId;
    if (untracked(moreOpen)) moreOpen.set(false);
  });
  const showControls = () => !props.suppressHover;
  return (
    <RowContextMenu
      resetKey={props.group.id}
      disabled={props.suppressHover}
      trigger={
        <View
          style={headerStyle(props.first)}
          class={`group relative flex-row items-center rounded-lg corner-squircle ${showControls() ? "hover:bg-sidebar-accent" : ""} ${moreOpen() ? "bg-sidebar-accent" : ""}`}
        >
          <Button
            accessibilityLabel={props.group.name}
            expanded={!props.collapsed}
            onPress={() => toggleGroup(key())}
            class="flex-1 flex-row items-center gap-1 rounded-lg corner-squircle pl-2.5"
            // Room for the "…" at its right, so a long name ends before it.
            style={{ minHeight: sidebar().minHeight, paddingRight: 36 }}
          >
            <Text
              class={`line-clamp-1 shrink ${uiText("xs")} ${moreOpen() ? "text-muted-foreground" : showControls() ? "text-faint group-hover:text-muted-foreground" : "text-faint"}`}
            >
              {props.group.name}
            </Text>
            <View
              class={`pt-0.5 ${moreOpen() ? "opacity-100" : showControls() ? "opacity-0 group-hover:opacity-100" : "opacity-0"} ${HOVER_REVEAL}`}
            >
              <Chevron open={!props.collapsed} size={12} />
            </View>
          </Button>
          <View
            style={{ pointerEvents: showControls() ? "auto" : "none" }}
            class={`absolute right-1 flex-row items-center gap-0.5 ${moreOpen() ? "opacity-100" : showControls() ? "opacity-0 group-hover:opacity-100" : "opacity-0"} ${HOVER_REVEAL}`}
          >
            <MoreButton
              label={t("sidebar.groupMoreActions", { name: props.group.name })}
              open={moreOpen()}
              onOpenChange={moreOpen.set}
            >
              <GroupMenu group={props.group} />
            </MoreButton>
          </View>
          <If when={props.settled}>
            <View
              class="absolute inset-0 rounded-lg corner-squircle bg-sidebar-primary/12"
              style={{ pointerEvents: "none" }}
            />
          </If>
        </View>
      }
    >
      <GroupMenu group={props.group} />
    </RowContextMenu>
  );
}

function ProjectMenuItems(props: { project: Project; empty: boolean }) {
  return (
    <>
      <MenuRow label={t("sidebar.renameProject")} icon="edit" onSelect={() => void renameProject(props.project)} />
      <If when={props.empty}>
        <MenuRow label={t("sidebar.hideProject")} icon="eyeOff" onSelect={() => hideEmptyProject(props.project)} />
      </If>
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
  openHomeInProject(project?.id ?? null);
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
  leadingAction?: JSX.Element;
  moreButton?: JSX.Element;
  suppressHover?: boolean;
  settled?: boolean;
}) {
  const showControls = () => !props.suppressHover;
  return (
    // The row is the hover target: its highlight stays while the pointer is on its buttons.
    <View
      style={headerStyle(props.first)}
      class={`group relative flex-row items-center rounded-lg corner-squircle ${showControls() ? "hover:bg-sidebar-accent" : ""} ${props.moreOpen ? "bg-sidebar-accent" : ""}`}
    >
      <Button
        accessibilityLabel={props.label}
        expanded={!props.collapsed}
        onPress={() => toggleGroup(props.groupKey)}
        class="flex-1 flex-row items-center gap-1 rounded-lg corner-squircle pl-2.5"
        // Room for the actions at its right ("…" for a project, new session), so a long name ends before them.
        style={{ minHeight: sidebar().minHeight, paddingRight: props.paddingRight }}
      >
        <Text
          class={`line-clamp-1 shrink ${uiText("xs")} ${props.moreOpen ? "text-muted-foreground" : showControls() ? "text-faint group-hover:text-muted-foreground" : "text-faint"}`}
        >
          {props.label}
        </Text>
        <View
          class={`pt-0.5 ${props.moreOpen ? "opacity-100" : showControls() ? "opacity-0 group-hover:opacity-100" : "opacity-0"} ${HOVER_REVEAL}`}
        >
          <Chevron open={!props.collapsed} size={12} />
        </View>
      </Button>
      <View
        style={{ pointerEvents: showControls() ? "auto" : "none" }}
        class={`absolute right-1 flex-row items-center gap-0.5 ${props.moreOpen ? "opacity-100" : showControls() ? "opacity-0 group-hover:opacity-100" : "opacity-0"} ${HOVER_REVEAL}`}
      >
        {props.leadingAction}
        {props.moreButton}
        <IconButton
          label={props.newLabel}
          icon="edit"
          size="xs"
          iconSize={16}
          onPress={props.onNew}
          class="hover:bg-foreground/10 hover:text-muted-foreground"
        />
      </View>
      <If when={props.settled}>
        <View
          class="absolute inset-0 rounded-lg corner-squircle bg-sidebar-primary/12"
          style={{ pointerEvents: "none" }}
        />
      </If>
    </View>
  );
}

function ProjectGroupHeader(props: {
  project: Project;
  collapsed: boolean;
  empty: boolean;
  first?: boolean;
  suppressHover?: boolean;
  settled?: boolean;
}) {
  const moreOpen = signal(false);
  let lastId = untracked(() => props.project.id);
  effect(() => {
    const nextId = props.project.id;
    if (nextId === lastId) return;
    lastId = nextId;
    if (untracked(moreOpen)) moreOpen.set(false);
  });
  return (
    <RowContextMenu
      resetKey={props.project.id}
      disabled={props.suppressHover}
      trigger={
        <GroupHeaderRow
          label={props.project.name}
          groupKey={props.project.id}
          collapsed={props.collapsed}
          first={props.first}
          moreOpen={moreOpen()}
          newLabel={t("sidebar.newSessionInProject")}
          onNew={() => newConversationIn(props.project)}
          paddingRight={props.empty ? 88 : 62}
          suppressHover={props.suppressHover}
          settled={props.settled}
          leadingAction={
            <If when={props.empty}>
              <IconButton
                label={t("sidebar.hideProjectNamed", { name: props.project.name })}
                icon="eyeOff"
                size="xs"
                iconSize={16}
                tooltip={props.suppressHover || moreOpen() ? undefined : t("sidebar.hideProject")}
                tooltipPlacement="bottom"
                onPress={() => {
                  if (untracked(moreOpen)) moreOpen.set(false);
                  hideEmptyProject(props.project);
                }}
                class="hover:bg-foreground/10 hover:text-muted-foreground"
              />
            </If>
          }
          moreButton={
            <MoreButton
              label={t("sidebar.projectMoreActions", { name: props.project.name })}
              open={moreOpen()}
              onOpenChange={moreOpen.set}
            >
              <ProjectMenuItems project={props.project} empty={props.empty} />
            </MoreButton>
          }
        />
      }
    >
      <ProjectMenuItems project={props.project} empty={props.empty} />
    </RowContextMenu>
  );
}

function NoProjectGroupHeader(props: { collapsed: boolean; first?: boolean; suppressHover?: boolean }) {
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
      suppressHover={props.suppressHover}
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

/** Tooltip placed 4pt outside the sidebar's right border (8pt row inset + 4pt gap). */
function SidebarEdgeTooltip(props: { text: string }) {
  return <TooltipText text={props.text} placement="right" offset={12} />;
}

/** Inline rename input replacing only line 1 in place so 2-line height and the left tree track stay unbroken. */
function RenameLineInput(props: { threadId: string; initialTitle: string; compact?: boolean }) {
  const targetId = untracked(() => props.threadId);
  const initialTitle = untracked(() => props.initialTitle);
  let draft = initialTitle;
  let unbindEscape: (() => void) | null = null;
  let settled = false;
  const finish = (commit: boolean) => {
    if (settled) return;
    settled = true;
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
        onBlur={() => finish(true)}
        class={`${props.compact ? "min-h-[22px]" : "min-h-6"} ${uiText(props.compact ? 13 : "sm")} flex-1 rounded-md corner-squircle border border-ring bg-card px-1.5 text-foreground`}
      />
    </View>
  );
}

/** The status is part of the row hit target. Only the hover actions (pin/unpin and archive) are separate buttons. */
function StatusSlot(props: { status: SidebarThreadStatus; hasDraft: boolean; hovered: boolean; menuOpen: boolean }) {
  const isBlocking = () => props.status.kind === "approval" || props.status.kind === "input";
  const approval = () => props.status.kind === "approval";
  const statusTip = () => statusTooltip(props.status);
  const actionsShown = () => props.hovered && !props.menuOpen;
  // Shift blocking badges left while hover actions show so both the badge and pin/archive remain visible and clickable.
  const blockingShift = () => (actionsShown() ? 52 : 0);
  // Reserve room for absolute `RowHoverActions` (`right-1` + two 24pt buttons + 2pt gap = 50pt) so idle, draft,
  // and active row titles truncate cleanly before the action buttons instead of overlapping them.
  const hoverReserve = () => (actionsShown() ? 46 : undefined);

  return (
    <If
      when={isBlocking()}
      else={
        <If when={props.hasDraft || props.status.kind !== "idle" || actionsShown()}>
          <View class={`shrink-0 flex-row items-center justify-end gap-1 ${props.hasDraft ? "pl-1" : ""}`}>
            <If when={props.hasDraft}>
              <View
                class="h-[14px] w-[14px] items-center justify-center"
                accessibilityLabel={t("sidebar.unsentDraft")}
                tooltip={<TooltipText text={t("sidebar.unsentDraft")} placement="right" />}
              >
                <Icon name="pencil" size={12} class="text-primary" />
              </View>
            </If>
            <If when={props.status.kind !== "idle" || actionsShown()}>
              <View
                class={`shrink-0 flex-row items-center justify-end gap-1 ${props.status.kind !== "idle" && !props.hasDraft ? "pl-1" : ""} ${actionsShown() ? "opacity-0" : props.menuOpen ? "" : "group-hover:opacity-0"} ${HOVER_REVEAL}`}
                style={{ minWidth: hoverReserve() }}
                accessibilityLabel={props.status.kind === "idle" ? undefined : statusTip()}
                tooltip={
                  !actionsShown() && statusTip() ? <TooltipText text={statusTip()!} placement="right" /> : undefined
                }
              >
                <If when={props.status.kind === "running"}>
                  <View class="size-4 items-center justify-center">
                    <DotMatrix size={15} />
                  </View>
                </If>
                <If when={props.status.kind === "failed"}>
                  <View class="size-4 items-center justify-center">
                    <Icon name="warning" size={16} class="text-destructive" />
                  </View>
                </If>
                <If when={props.status.kind === "waiting"}>
                  <View class="min-w-4 flex-row items-center justify-center gap-0.5">
                    <Icon name="clock" size={16} class="text-muted-foreground" />
                    <If when={props.status.waitingCount >= 2}>
                      <Text class={`${uiText(11)} tabular-nums text-faint`}>{String(props.status.waitingCount)}</Text>
                    </If>
                  </View>
                </If>
                <If when={props.status.kind === "completed"}>
                  <View class="size-4 items-center justify-center">
                    <Icon name="checkCircle" size={16} class="text-success" />
                  </View>
                </If>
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
        <If when={props.hasDraft}>
          <View
            class="h-[14px] w-[14px] items-center justify-center"
            accessibilityLabel={t("sidebar.unsentDraft")}
            tooltip={<TooltipText text={t("sidebar.unsentDraft")} placement="right" />}
          >
            <Icon name="pencil" size={12} class="text-primary" />
          </View>
        </If>
        <Icon name={approval() ? "shield" : "chat"} size={16} class={approval() ? "text-warning" : "text-link"} />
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

function ModelLine(props: { thread: Thread; parentArchived: boolean }) {
  return (
    <View class="mt-0.5 min-h-4 min-w-0 flex-row items-center gap-1.5">
      <View class="h-3 w-3 shrink-0 items-center justify-center">
        <ProviderIcon provider={props.thread.model.provider} size={12} />
      </View>
      <If when={!modelNamePending(props.thread.model)}>
        <Text class={`min-w-0 shrink line-clamp-1 ${uiText(11.5, 400, 16)} text-faint`}>
          {modelDisplayName(props.thread.model)}
        </Text>
      </If>
      <If when={props.parentArchived}>
        <View
          class="h-4 w-3 shrink-0 items-center justify-center"
          accessibilityLabel={t("sidebar.parentArchived")}
          tooltip={<TooltipText text={t("sidebar.parentArchived")} placement="right" />}
        >
          <Icon name="archive" size={12} class="text-faint" />
        </View>
      </If>
    </View>
  );
}

type ThreadSidebarRow = Extract<SidebarRow, { kind: "thread" }>;
type ThreadRowVariant = "child" | "parent" | "standaloneModel" | "leaf";

const pendingId = signal<string | null>(null);
const pending = deferredSwitch((run) => {
  // A suspended display link may not deliver a frame (window covered or screen locked).
  const commit = () => batch(run);
  const frame = requestAnimationFrame(commit);
  const timeout = setTimeout(commit, 32);
  return () => {
    cancelAnimationFrame(frame);
    clearTimeout(timeout);
  };
}, pendingId.set);

function isRowSelected(threadId: string): boolean {
  const intent = pendingId();
  if (intent !== null) return intent === threadId;
  const view = mainView();
  return view.kind === "thread" && view.threadId === threadId;
}

/** Brighten title when selected, menu open, blocked, unread failed, or unread completed. */
function isTitleBright(row: ThreadSidebarRow, selected: boolean, menuOpen: boolean): boolean {
  if (selected || menuOpen) return true;
  const k = row.status.kind;
  return k === "approval" || k === "input" || k === "failed" || k === "completed";
}

function RowHoverActions(props: {
  thread: Thread;
  title: string;
  twoLines: boolean;
  menuOpen: boolean;
  suppressHover?: boolean;
}) {
  const pinned = () => props.thread.pinnedAt !== null;
  const hidden = () => props.menuOpen || !!props.suppressHover;
  return (
    <View
      // Center on the title, excluding the second line (16pt) and its gap (2pt).
      style={{ pointerEvents: hidden() ? "none" : "box-none", bottom: props.twoLines ? 18 : 0 }}
      class={`absolute right-1 top-0 flex-row items-center gap-0.5 ${hidden() ? "opacity-0" : "opacity-0 group-hover:opacity-100"} ${HOVER_REVEAL}`}
    >
      <IconButton
        label={
          pinned() ? t("sidebar.unpinSession", { title: props.title }) : t("sidebar.pinSession", { title: props.title })
        }
        icon={pinned() ? "pinOff" : "pin"}
        size="xs"
        iconSize={16}
        tooltip={hidden() ? undefined : pinned() ? t("sidebar.unpin") : t("sidebar.pin")}
        tooltipPlacement="bottom"
        onPress={() => setPinned(props.thread, !pinned())}
        class="hover:bg-foreground/10 hover:text-muted-foreground"
      />
      <IconButton
        label={t("sidebar.archiveSession", { title: props.title })}
        icon="archive"
        size="xs"
        iconSize={16}
        tooltip={hidden() ? undefined : t("sidebar.archive")}
        tooltipPlacement="bottom"
        onPress={() => void archiveThread(props.thread)}
        class="hover:bg-foreground/10 hover:text-muted-foreground"
      />
    </View>
  );
}

function ParentSummaryLine(props: { row: ThreadSidebarRow }) {
  const thread = () => props.row.thread;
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

  return (
    <View class="mt-0.5 min-h-4 min-w-0 flex-row items-center justify-between gap-2">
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
                <Text class={`${uiText(11, 500, 16)} tabular-nums text-destructive`}>{String(collapsedFailed())}</Text>
              </If>
            </View>
          </If>
          <If when={collapsedUnread() > 0}>
            <View class="flex-row items-center gap-0.5">
              <Icon name="checkCircle" size={12} class="text-success" />
              <If when={collapsedUnread() >= 2}>
                <Text class={`${uiText(11, 500, 16)} tabular-nums text-success`}>{String(collapsedUnread())}</Text>
              </If>
            </View>
          </If>
        </View>
      </If>
    </View>
  );
}

/** Navigation and disclosure share one card background, but own separate presses. */
function ThreadCard(props: {
  row: ThreadSidebarRow;
  variant: ThreadRowVariant;
  hovered: boolean;
  onHoveredChange: (next: boolean) => void;
  menuOpen: boolean;
  suppressHover?: boolean;
  settled?: boolean;
}) {
  const thread = () => props.row.thread;
  const title = () => thread().title || untitledSession();
  const selected = () => isRowSelected(thread().id);
  const hasDraft = () => !selected() && (hasThreadTextDraft(thread().id) || attachmentsOf(thread().id).length > 0);
  const parent = () => props.variant === "parent";
  const child = () => props.variant === "child";
  const compact = () => child() || props.variant === "standaloneModel";
  const showHovered = () => props.hovered && !props.suppressHover;
  const primaryLabel = () =>
    [title(), hasDraft() ? t("sidebar.unsentDraft") : null, props.row.status.badge]
      .filter(Boolean)
      .join(activeLocale() === "en" ? ", " : "，");
  const cardClass = () =>
    `group relative rounded-lg corner-squircle ${child() ? "ml-[24px]" : ""} ${selected() || props.menuOpen ? "bg-sidebar-accent" : showHovered() ? "bg-sidebar-accent/50" : ""}`;
  const contentInset = () => ({ paddingLeft: child() ? 8 : ROW_START });
  const cardStyle = () => {
    const density = sidebar();
    const heights = {
      child: density.childHeight,
      parent: density.parentHeight,
      standaloneModel: density.modelHeight,
      leaf: density.minHeight,
    };
    return { minHeight: heights[props.variant] };
  };

  const activate = () => {
    const id = thread().id;
    const view = untracked(mainView);
    const wasSelected = view.kind === "thread" && view.threadId === id;
    const open = () => {
      if (untracked(mainView) !== view || !untracked(orchestration).threads.has(id)) return;
      openThread(id);
    };
    batch(() => {
      pending.cancel();
      if (wasSelected || (hasMainList(id) && sameWorkbenchFrame(id))) open();
      else pending.defer(id, open);
    });
  };

  const modelLine = () => (
    <If when={compact()}>
      <ModelLine thread={thread()} parentArchived={props.row.parentArchived} />
    </If>
  );

  return (
    <View
      class={cardClass()}
      style={cardStyle()}
      onMouseEnter={() => props.onHoveredChange(true)}
      onMouseLeave={() => props.onHoveredChange(false)}
    >
      {/* Remove the navigation target while editing so the click that blurs the input cannot also fold the row. */}
      <If
        when={renaming() === thread().id}
        else={
          <>
            <Button
              accessibilityLabel={primaryLabel()}
              selected={selected()}
              onPressDown={() => prefetchConversation(thread().id)}
              onPress={activate}
              class={parent() ? "grow justify-end pr-2" : "grow justify-center pr-2"}
              style={contentInset()}
            >
              <View
                class="min-w-0 flex-row items-center gap-1.5"
                style={{ minHeight: compact() ? 20 : parent() ? 22 : sidebar().minHeight }}
              >
                <TitleLabel
                  title={title()}
                  projectName={props.row.projectName}
                  child={child()}
                  parentHeader={parent()}
                  bright={isTitleBright(props.row, selected(), props.menuOpen)}
                />
                <StatusSlot
                  status={props.row.status}
                  hasDraft={hasDraft()}
                  hovered={showHovered()}
                  menuOpen={props.menuOpen || !!props.suppressHover}
                />
              </View>
              {modelLine()}
            </Button>
            <If when={parent()}>
              <Button
                class="group grow justify-start pr-2"
                style={contentInset()}
                accessibilityLabel={foldButtonLabel(props.row)}
                expanded={props.row.expanded}
                tooltip={props.suppressHover ? undefined : <SidebarEdgeTooltip text={foldButtonLabel(props.row)} />}
                onPress={() => toggleThreadChildren(thread().id)}
              >
                <ParentSummaryLine row={props.row} />
              </Button>
            </If>
            <RowHoverActions
              thread={thread()}
              title={title()}
              twoLines={props.variant !== "leaf"}
              menuOpen={props.menuOpen}
              suppressHover={props.suppressHover}
            />
          </>
        }
      >
        <View class="grow justify-center pr-2" style={contentInset()}>
          <View
            class="flex-row items-center"
            style={{ minHeight: compact() ? 20 : parent() ? 24 : sidebar().minHeight }}
          >
            <RenameLineInput threadId={thread().id} initialTitle={thread().title} compact={compact()} />
          </View>
          {modelLine()}
          <If when={parent()}>
            <ParentSummaryLine row={props.row} />
          </If>
        </View>
      </If>
      <If when={props.settled}>
        <View
          class="absolute inset-0 rounded-lg corner-squircle bg-sidebar-primary/12"
          style={{ pointerEvents: "none" }}
        />
      </If>
    </View>
  );
}

function ThreadRow(props: { row: ThreadSidebarRow; suppressHover?: boolean; settled?: boolean }) {
  const thread = () => props.row.thread;
  const isEditing = () => renaming() === thread().id;
  const variant = computed<ThreadRowVariant>(() => {
    if (props.row.level > 0) return "child";
    if (props.row.childCount > 0) return "parent";
    if (props.row.showModelLine) return "standaloneModel";
    return "leaf";
  });
  const menuOpen = signal(false);
  const hovered = signal(false);

  let lastThreadId = untracked(() => thread().id);
  effect(() => {
    const nextId = thread().id;
    if (nextId === lastThreadId) return;
    lastThreadId = nextId;
    if (untracked(menuOpen)) menuOpen.set(false);
    if (untracked(hovered)) hovered.set(false);
  });

  effect(() => {
    if (renaming() === thread().id) menuOpen.set(false);
  });

  // NSH Button's onPressDown has no button or modifiers. Leave navigation on
  // the confirmed press so cancelled and context-menu clicks never switch.
  const hoverTarget = computed(() =>
    hovered() && !props.suppressHover && !isEditing() && !menuOpen() && !isRowSelected(thread().id)
      ? thread().id
      : null,
  );
  effect(() => {
    const id = hoverTarget();
    if (!id) return;
    const timer = setTimeout(() => prefetchConversation(id), 75);
    cleanup(() => clearTimeout(timer));
  });

  return (
    <RowContextMenu
      disabled={isEditing() || props.suppressHover}
      resetKey={thread().id}
      onOpenChange={menuOpen.set}
      trigger={
        <View
          class="relative"
          style={{
            paddingTop: sidebar().inset,
            paddingBottom: sidebar().inset + (variant() === "child" && props.row.isLastChild ? 6 : 0),
          }}
        >
          <ThreadCard
            row={props.row}
            variant={variant()}
            hovered={hovered()}
            onHoveredChange={hovered.set}
            menuOpen={menuOpen()}
            suppressHover={props.suppressHover}
            settled={props.settled}
          />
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

/** Keeps a narrowed view of a recycled list cell's row while its kind stays matched. */
function narrowRow<K extends SidebarRow["kind"]>(
  source: () => SidebarRow,
  expectedKind: K,
): () => Extract<SidebarRow, { kind: K }> {
  let last = untracked(source) as Extract<SidebarRow, { kind: K }>;
  return () => {
    const current = source();
    if (current.kind === expectedKind) {
      last = current as Extract<SidebarRow, { kind: K }>;
    }
    return last;
  };
}

interface SidebarDragBinding {
  readonly index: () => SidebarDragIndex;
  readonly viewState: () => SidebarDragViewState;
  readonly settledKey: () => string | null;
  readonly controller: ReturnType<typeof createSidebarDragController>;
}

function Row(props: {
  row: SidebarRow;
  first: boolean;
  showMore: (key: string, limit: number) => void;
  drag?: SidebarDragBinding;
}) {
  const row = () => props.row;
  const rowKey = () => props.row.key;
  // Recycle cells in place across items of the same kind; per-row transient menu/hover state resets on id change.
  const kind = computed(() => props.row.kind);
  const drag = props.drag;
  const dragPayload = drag
    ? computed(() => dragPayloadForRow(drag.index(), props.row, renaming()), { equals: sameSidebarDragPayload })
    : undefined;
  const draggable = dragPayload ? computed(() => dragPayload() !== undefined) : undefined;
  const isDragging = drag ? computed(() => drag.viewState().active !== null) : undefined;
  const dimmed = drag
    ? computed(() => isRowDimmedByDrag(drag.index(), props.row.key, drag.viewState().active))
    : undefined;
  const dropLine = drag
    ? computed(() => {
        const plan = drag.viewState().plan;
        return plan && plan.lineRowKey === props.row.key ? plan : null;
      })
    : undefined;
  const settled = drag ? computed(() => drag.settledKey() === props.row.key) : undefined;

  const content = () => {
    switch (kind()) {
      case "more": {
        const r = narrowRow(row, "more");
        return (
          <Button
            accessibilityLabel={t("sidebar.showMore")}
            class={`flex-row items-center gap-1 rounded-lg corner-squircle px-2.5 text-muted-foreground ${isDragging?.() ? "" : "hover:bg-sidebar-accent hover:text-foreground"}`}
            style={sidebar().style}
            onPress={() => props.showMore(r().groupKey, r().limit)}
          >
            <Text class={uiText("xs")}>{t("sidebar.showMore")}</Text>
            <Icon name="chevronDown" size={12} />
          </Button>
        );
      }
      case "pinnedHeader":
        return (
          <View style={headerStyle(props.first)} class="flex-row items-center gap-1 px-2.5">
            <Text class={`${uiText("xs")} text-faint`}>{t("sidebar.pinned")}</Text>
            <Icon name="pin" size={12} class="text-faint" />
          </View>
        );
      case "groupHeader": {
        const r = narrowRow(row, "groupHeader");
        return (
          <UserGroupHeader
            group={r().group}
            collapsed={r().collapsed}
            first={props.first}
            suppressHover={isDragging?.()}
            settled={settled?.()}
          />
        );
      }
      case "groupEmpty":
        return (
          <View class="justify-center px-2.5" style={{ minHeight: sidebar().minHeight }}>
            <Text class={`line-clamp-1 ${uiText("xs")} text-faint`}>{t("sidebar.groupEmpty")}</Text>
          </View>
        );
      case "projectHeader": {
        const r = narrowRow(row, "projectHeader");
        return (
          <ProjectGroupHeader
            project={r().project}
            collapsed={r().collapsed}
            empty={r().threadCount === 0}
            first={props.first}
            suppressHover={isDragging?.()}
            settled={settled?.()}
          />
        );
      }
      case "noProjectHeader": {
        const r = narrowRow(row, "noProjectHeader");
        return <NoProjectGroupHeader collapsed={r().collapsed} first={props.first} suppressHover={isDragging?.()} />;
      }
      case "empty":
        return (
          <View class="justify-center px-2.5" style={{ minHeight: sidebar().minHeight }}>
            <Text class={`${uiText("xs")} text-faint`}>{t("sidebar.noSessions")}</Text>
          </View>
        );
      case "thread": {
        const r = narrowRow(row, "thread");
        return <ThreadRow row={r()} suppressHover={isDragging?.()} settled={settled?.()} />;
      }
    }
  };

  if (!drag) {
    return <View class="px-2">{content()}</View>;
  }

  return (
    <View
      class={`relative px-2 data-dragging:opacity-30 ${dimmed!() ? "opacity-30" : ""}`}
      dragValue={dragPayload!()}
      // Pairing a `dragPreview` overlay with every draggable row keeps the source cell pinned in NSH's
      // `<List>` (`sync_kept`) so edge auto-scroll never recycles and cancels an in-progress drag.
      dragPreview={draggable!() ? <SidebarDragPreview row={row} /> : undefined}
      canDrop={(value) => drag.controller.canDropOnRow(untracked(rowKey), value)}
      onDragEnter={(e) => drag.controller.enterRow(untracked(rowKey), e.value)}
      onDragOver={(e) => drag.controller.overRow(untracked(rowKey), e.value, e.y, e.height)}
      onDragLeave={() => drag.controller.leaveRow()}
      onDrop={(e) => drag.controller.dropOnRow(untracked(rowKey), e.value, e.y, e.height)}
    >
      {content()}
      <If when={dropLine!()}>
        {(plan) => (
          <DropInsertionLine
            edge={plan().lineEdge}
            sectionEdge={plan().isSectionEdge}
            first={props.first}
            headerSpace={sidebar().headerSpace}
          />
        )}
      </If>
    </View>
  );
}

const SETTLE_HIGHLIGHT_MS = 320;
const REORDER_ANIMATION = {
  duration: 200,
  update: { type: "bezier" as const, bezier: [0.23, 1, 0.32, 1] as [number, number, number, number], duration: 200 },
};

export function ThreadList(props: { active?: boolean } = {}) {
  // Same-thread search need not change mainView. A deleted or reset target must not be reopened
  // even if its id reappears before the scheduled frame.
  effect(() => {
    mainView();
    paletteOpen();
    cleanup(pending.cancel);
  });
  cleanup(
    onOrchestrationEvent((event) => {
      if (event.type === "thread.deleted" && event.payload.threadId === untracked(pendingId)) pending.cancel();
    }),
  );
  cleanup(onOrchestrationReset(pending.cancel));
  cleanup(deviceCache.onClear(pending.cancel));
  // A read cursor advance keeps both collections by reference.
  const completed = computed(() => sidebarActivity().unreadCompleted);
  const failed = computed(() => sidebarActivity().unreadFailed);
  const limits = signal(new Map<string, number>());
  const showMore = (key: string, limit: number) => {
    limits.set(new Map(limits()).set(key, limit + SIDEBAR_PAGE_SIZE));
  };
  effect(() => {
    const collapsed = folds().collapsedGroups;
    const current = untracked(limits);
    if (current.size && [...current.keys()].some((key) => collapsed.has(key))) {
      limits.set(new Map([...current].filter(([key]) => !collapsed.has(key))));
    }
  });
  cleanup(deviceCache.onClear(() => limits.set(new Map())));
  const sections = computed(() => {
    const view = mainView();
    const unreadFailed = failed().size > 0 ? new Set(failed().keys()) : undefined;
    const all = buildSidebar(orchestration(), {
      limits: limits(),
      selectedId: view.kind === "thread" ? view.threadId : null,
      ...folds(),
      mode: sidebarMode(),
      order: sidebarOrder(),
      hiddenProjects: hiddenProjects(),
      unreadCompleted: completed(),
      unreadFailed,
      seenFailures: seenFailures(),
      seenSince: SEEN_SINCE,
    });
    let end = 0;
    if (all[0]?.kind === "pinnedHeader") {
      end = 1;
      while (all[end]?.kind === "thread") end++;
    }
    return { header: end ? all[0] : undefined, pinned: all.slice(1, end), rows: all.slice(end) };
  });

  const dragIndex = computed(() => buildSidebarDragIndex(sections().rows));
  const dragViewState = signal<SidebarDragViewState>(IDLE_DRAG_VIEW);
  const settledKey = signal<string | null>(null);
  let settledTimer: ReturnType<typeof setTimeout> | null = null;
  const flashSettled = (rowKey: string) => {
    if (settledTimer) clearTimeout(settledTimer);
    settledKey.set(rowKey);
    settledTimer = setTimeout(() => {
      settledTimer = null;
      settledKey.set(null);
    }, SETTLE_HIGHLIGHT_MS);
  };
  cleanup(() => {
    if (settledTimer) clearTimeout(settledTimer);
    settledTimer = null;
  });

  const dragController = createSidebarDragController({
    getIndex: () => untracked(dragIndex),
    getAllProjectIds: () => allOrderedProjectIds(untracked(orchestration), sidebarOrderStore.read()),
    getAllContainerThreadIds: (containerKey) =>
      containerThreadIds(untracked(orchestration), containerKey, {
        mode: untracked(sidebarMode),
        order: sidebarOrderStore.read(),
      }),
    getContainerPageLimit: (containerKey) => untracked(limits).get(containerKey) ?? SIDEBAR_PAGE_SIZE,
    ensureContainerPageLimit: (containerKey, minLimit) => {
      const current = untracked(limits);
      if ((current.get(containerKey) ?? SIDEBAR_PAGE_SIZE) >= minLimit) return;
      limits.set(new Map(current).set(containerKey, minLimit));
    },
    orderStore: sidebarOrderStore,
    onStateChange: dragViewState.set,
    onBeforeCommit: (movedRowKey) => {
      if (!untracked(reduceMotion)) LayoutAnimation.configureNext(REORDER_ANIMATION);
      flashSettled(movedRowKey);
    },
  });
  cleanup(() => dragController.reset());
  cleanup(deviceCache.onClear(() => dragController.reset()));
  cleanup(onOrchestrationReset(() => dragController.reset()));

  const dragBinding: SidebarDragBinding = {
    index: dragIndex,
    viewState: dragViewState,
    settledKey,
    controller: dragController,
  };

  const list = signal<ListRef | undefined>(undefined);
  let revealFrame: number | null = null;
  cleanup(() => {
    if (revealFrame !== null) cancelAnimationFrame(revealFrame);
    revealFrame = null;
  });
  // Only the visible sidebar (docked or drawer) consumes `revealRow`, scrolling once its List has mounted and laid out.
  effect(() => {
    if (props.active === false) return;
    const key = revealRow();
    const listRef = list();
    const index = key === null ? -1 : sections().rows.findIndex((row) => row.key === key);
    if (index < 0 || !listRef) return;
    untracked(() => {
      revealRow.set(null);
      if (revealFrame !== null) cancelAnimationFrame(revealFrame);
      revealFrame = requestAnimationFrame(() => {
        revealFrame = null;
        listRef.scrollToIndex({ index, viewPosition: 0 });
      });
    });
  });
  return (
    <View
      class="min-h-0 flex-1"
      canDrop={dragController.canDropOnSurface}
      onDragEnter={(e) => dragController.enterSurface(e.value)}
      onDragOver={(e) => dragController.overSurface(e.value)}
      onDragLeave={() => dragController.leaveSurface()}
      onDrop={() => dragController.dropOnSurface()}
    >
      <If when={sections().header}>
        {(header) => (
          <View class="max-h-[40%] shrink-0">
            <Row row={header()} first showMore={showMore} />
            <Scroll class="min-h-0 shrink">
              <Each of={sections().pinned} key={(row) => row.key}>
                {(row) => <Row row={row()} first={false} showMore={showMore} />}
              </Each>
            </Scroll>
          </View>
        )}
      </If>
      <List
        ref={(r) => list.set(r)}
        each={sections().rows}
        keyExtractor={(row) => row.key}
        estimatedItemSize={sidebar().itemSize}
        style={{ flex: 1 }}
      >
        {(row, index) => (
          <Row
            row={row()}
            first={index() === 0 && sections().pinned.length === 0}
            showMore={showMore}
            drag={dragBinding}
          />
        )}
      </List>
    </View>
  );
}
