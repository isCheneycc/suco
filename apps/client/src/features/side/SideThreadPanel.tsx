// The side panel: a delegation's child conversation in place, over the
// right panel (as the right drawer in a narrow window), or filling the main view. One line on top, level with the
// conversation's top bar (back to the delegations Tab, `#N` and the title, previous / next when there are others,
// "…" to bring into the sidebar, maximize, close), then the
// conversation itself with its own find bar, composer and keys; the model shows in its composer. Made anew for each
// conversation it shows: closing it or switching takes the last one's list and editor away.
// A side chat ("旁聊") shows in the same place: one line with "旁聊", its actions once they apply,
// maximize and close; then the side chat with its composer (`SideChatPanel`).
import { uiText } from "../../platform/fonts.ts";
import { computed, signal, Text, View } from "nsh";
import type { JSX } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { Icon, IconButton, MenuRow, PopupMenu, TooltipText } from "../../components/index.ts";
import { conversations } from "../../stores/conversations.ts";
import { orchestration } from "../../stores/host.ts";
import { isDelegated } from "../../stores/sidebarModel.ts";
import { latestReply } from "../../stores/sideChat.ts";
import { type SideView, sideMaximized } from "../../stores/ui.ts";
import { activePane, focusPane } from "../session/panes.ts";
import { SessionBody } from "../session/SessionView.tsx";
import { UNTITLED } from "../threads/ThreadList.tsx";
import { setPromoted } from "../threads/actions.ts";
import {
  backToDelegations,
  dismissSide,
  openDelegation,
  sideNeighbors,
  taskOfChild,
  toggleSideMaximized,
} from "./side.ts";
import { bringBackToMain, openSideChat, promoteSideChat } from "./sideChat.ts";

export function SideThreadPanel(props: {
  view: SideView;
  /** Beside the conversation (or filling the main view) from the window's top; else the right drawer. */
  docked: boolean;
  /** At the start of its top bar: filling the main view with the sidebar away, the way back to it (the window's
   * traffic lights kept clear). */
  leading?: JSX.Element;
  /** Under its top bar (the connection's banner, while it fills the main view). */
  below?: JSX.Element;
}) {
  return (
    // Keyed by the conversation: switching makes its list, editor and find bar anew.
    <Each of={[props.view]} key={(view) => `${view.kind}:${view.threadId}`}>
      {(view) =>
        view().kind === "side" ? (
          <SideChatPanel
            threadId={view().threadId}
            ownerThreadId={view().ownerThreadId}
            docked={props.docked}
            leading={props.leading}
            below={props.below}
          />
        ) : (
          <Panel threadId={view().threadId} docked={props.docked} leading={props.leading} below={props.below} />
        )
      }
    </Each>
  );
}

function Panel(props: { threadId: string; docked: boolean; leading?: JSX.Element; below?: JSX.Element }) {
  const thread = () => orchestration().threads.get(props.threadId);
  const task = () => taskOfChild(props.threadId);
  const title = () => {
    const t = task();
    const name = t?.title || thread()?.title || UNTITLED;
    return t && t.number > 0 ? `#${t.number} ${name}` : name;
  };
  const neighbors = computed(sideNeighbors);
  /** The thread when it can be brought into the sidebar or out of it (as `PromoteToggle`). */
  const promotable = () => {
    const t = thread();
    return t && isDelegated(t) && (t.promotedAt !== null || t.archivedAt === null) ? t : undefined;
  };
  const moreOpen = signal(false);
  return (
    <View
      class={`flex-1 bg-background ${props.docked ? "" : "border-l border-border"}`}
      // The keys go to the pane the focus went into (its editor, its find bar, a button of it).
      onFocusIn={() => activePane.set("side")}
    >
      {/* Its one top bar, level with the conversation's (both run from the window's top). */}
      <View
        desktop={{ windowDrag: true }}
        class="h-12 flex-row items-center gap-0.5 border-b border-border pl-1.5 pr-2"
      >
        {props.leading}
        <IconButton
          icon="chevronLeft"
          label="返回委派"
          size="sm"
          tooltip
          tooltipPlacement="bottom"
          tooltipAlign="start"
          onPress={backToDelegations}
        />
        {/* Pressing the title hands the keys to this conversation, its composer taking the focus. */}
        <BaseButton
          accessibilityLabel={title()}
          onPress={() => focusPane("side")}
          class="min-w-0 flex-1 justify-center rounded-md px-1.5 py-1"
        >
          <Text class={`line-clamp-1 ${uiText(14, 500)} text-foreground`}>{title()}</Text>
        </BaseButton>
        <If when={neighbors().previous !== null || neighbors().next !== null}>
          <>
            <IconButton
              icon="chevronLeft"
              label="上一条"
              size="sm"
              tooltip
              tooltipPlacement="bottom"
              tooltipAlign="end"
              disabled={neighbors().previous === null}
              onPress={() => {
                const t = neighbors().previous;
                if (t) openDelegation(t);
              }}
            />
            <IconButton
              icon="chevronRight"
              label="下一条"
              size="sm"
              tooltip
              tooltipPlacement="bottom"
              tooltipAlign="end"
              disabled={neighbors().next === null}
              onPress={() => {
                const t = neighbors().next;
                if (t) openDelegation(t);
              }}
            />
          </>
        </If>
        <If when={promotable()}>
          {(t) => (
            <PopupMenu
              label="更多操作"
              placement="bottom"
              align="end"
              open={moreOpen()}
              onOpenChange={moreOpen.set}
              trigger={
                <View
                  tooltip={moreOpen() ? undefined : <TooltipText text="更多操作" placement="bottom" align="end" />}
                  class="h-7 w-7 items-center justify-center rounded-md hover:bg-accent aria-expanded:bg-accent"
                >
                  <Icon name="more" size={16} class="text-muted-foreground" />
                </View>
              }
            >
              <MenuRow
                label={t().promotedAt !== null ? "移出侧边栏" : "提到侧边栏"}
                icon={t().promotedAt !== null ? "sidebarOut" : "sidebarIn"}
                onSelect={() => void setPromoted(t(), t().promotedAt === null)}
              />
            </PopupMenu>
          )}
        </If>
        <IconButton
          icon={sideMaximized() ? "restore" : "maximize"}
          label={sideMaximized() ? "还原" : "最大化"}
          size="sm"
          tooltip
          tooltipPlacement="bottom"
          tooltipAlign="end"
          onPress={toggleSideMaximized}
        />
        <IconButton
          icon="close"
          label="关闭"
          size="sm"
          tooltip
          tooltipPlacement="bottom"
          tooltipAlign="end"
          onPress={dismissSide}
        />
      </View>
      {props.below}
      <If when={thread()}>{(t) => <SessionBody thread={t()} pane="side" />}</If>
    </View>
  );
}

/**
 * The side chat of the conversation `ownerThreadId`: one line on top ("旁聊"; "带回主对话" once there is
 * a reply, "转为子会话" and a new side chat once something was said; maximize, close), then the side chat itself, its
 * keys its own (`Esc` stops its turn alone). The model and the permission show in its composer.
 */
function SideChatPanel(props: {
  threadId: string;
  ownerThreadId: string;
  docked: boolean;
  leading?: JSX.Element;
  below?: JSX.Element;
}) {
  const thread = () => orchestration().threads.get(props.threadId);
  const load = () => conversations().get(props.threadId);
  const reply = () => {
    const current = load();
    return current?.status === "ready" ? latestReply(current.state.items.values()) : null;
  };
  const said = () => {
    const current = load();
    return (
      (current?.status === "ready" && current.state.turns.size > 0) ||
      (orchestration().queues.get(props.threadId)?.length ?? 0) > 0
    );
  };
  const running = () => orchestration().activeTurns.has(props.threadId);
  const promoting = signal(false);
  const renewing = signal(false);
  return (
    <View
      class={`flex-1 bg-background ${props.docked ? "" : "border-l border-border"}`}
      onFocusIn={() => activePane.set("side")}
    >
      <View
        desktop={{ windowDrag: true }}
        class={`h-12 flex-row items-center gap-0.5 border-b border-border pr-2 ${props.leading ? "pl-1.5" : "pl-3"}`}
      >
        {props.leading}
        {/* Pressing the title hands the keys to the side chat, its composer taking the focus. */}
        <BaseButton
          accessibilityLabel="旁聊"
          onPress={() => focusPane("side")}
          class="min-w-0 flex-1 flex-row items-center rounded-md py-1"
        >
          <Text class={`line-clamp-1 ${uiText(14, 500)} text-foreground`}>旁聊</Text>
        </BaseButton>
        <If when={reply() !== null}>
          <IconButton
            icon="steer"
            label="带回主对话"
            size="sm"
            tooltip
            tooltipPlacement="bottom"
            tooltipAlign="end"
            onPress={() => {
              const text = reply();
              if (text !== null) void bringBackToMain(props.threadId, text);
            }}
          />
        </If>
        <If when={said()}>
          <>
            <IconButton
              icon="branch"
              label="转为子会话"
              size="sm"
              tooltip
              tooltipPlacement="bottom"
              tooltipAlign="end"
              disabled={running() || promoting()}
              onPress={() => {
                promoting.set(true);
                void promoteSideChat(props.threadId).finally(() => promoting.set(false));
              }}
            />
            <IconButton
              icon="plus"
              label="新旁聊"
              size="sm"
              tooltip
              tooltipPlacement="bottom"
              tooltipAlign="end"
              disabled={running() || renewing() || promoting()}
              onPress={() => {
                renewing.set(true);
                const owner = thread()?.parentThreadId ?? props.ownerThreadId;
                void openSideChat(owner, { fresh: true }).finally(() => renewing.set(false));
              }}
            />
          </>
        </If>
        <IconButton
          icon={sideMaximized() ? "restore" : "maximize"}
          label={sideMaximized() ? "还原" : "最大化"}
          size="sm"
          tooltip
          tooltipPlacement="bottom"
          tooltipAlign="end"
          onPress={toggleSideMaximized}
        />
        <IconButton
          icon="close"
          label="关闭"
          size="sm"
          tooltip
          tooltipPlacement="bottom"
          tooltipAlign="end"
          onPress={dismissSide}
        />
      </View>
      {props.below}
      <If when={thread()}>{(t) => <SessionBody thread={t()} pane="side" />}</If>
    </View>
  );
}
