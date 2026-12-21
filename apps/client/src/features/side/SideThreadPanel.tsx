// Workbench conversation views share its tab bar. Each keeps only its own context actions.
import { uiText } from "../../platform/fonts.ts";
import { contentVisible } from "../../platform/visibility.ts";
import { computed, signal, Text, untracked, View } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { Icon, IconButton, IconMenuButton, MenuRow } from "../../components/index.ts";
import { conversations, prefetchConversation } from "../../stores/conversations.ts";
import { orchestration } from "../../stores/host.ts";
import { isDelegated, untitledSession } from "../../stores/sidebarModel.ts";
import { latestReply, resolveSideTarget } from "../../stores/sideChat.ts";
import { mainView } from "../../stores/ui.ts";
import { activePane, focusPane } from "../session/panes.ts";
import { hasUploadingAttachments } from "../session/ComposerAttachments.tsx";
import { SessionBody } from "../session/SessionView.tsx";
import { setPromoted } from "../threads/actions.ts";
import { WorkbenchSubBar } from "../workbench/WorkbenchSubBar.tsx";
import { t } from "../../platform/i18n.ts";
import { backToDelegations, openDelegation, sideNeighbors, taskOfChild } from "./side.ts";
import { bringBackToMain, promoteSideChat } from "./sideChat.ts";

export function SideThreadPanel(props: { threadId: string; inspecting: boolean }) {
  const visible = contentVisible();
  const thread = () => orchestration().threads.get(props.threadId);
  const task = () => taskOfChild(props.threadId);
  const title = () => {
    const tsk = task();
    const name = tsk?.title || thread()?.title || untitledSession();
    return tsk && tsk.number > 0 ? `#${tsk.number} ${name}` : name;
  };
  const neighbors = computed(sideNeighbors);
  /** The thread when it can be brought into the sidebar or out of it (as `PromoteToggle`). */
  const promotable = () => {
    const item = thread();
    return item && isDelegated(item) && (item.promotedAt !== null || item.archivedAt === null) ? item : undefined;
  };
  return (
    <View
      class="flex-1 bg-background"
      // The keys go to the pane the focus went into (its editor, its find bar, a button of it).
      onFocusIn={() => {
        if (untracked(visible)) activePane.set("side");
      }}
    >
      <WorkbenchSubBar class="gap-1.5">
        <BaseButton
          accessibilityLabel={t("side.backToDelegations")}
          onPress={backToDelegations}
          class="h-6 flex-row items-center gap-0.5 rounded-md corner-squircle bg-foreground/[0.06] px-1.5 hover:bg-accent dark:bg-white/[0.06] dark:hover:bg-accent"
        >
          <Icon name="chevronLeft" size={12} class="text-muted-foreground" />
          <Text class={`${uiText(12)} text-muted-foreground`}>{t("side.delegations")}</Text>
        </BaseButton>
        {/* Pressing the title hands the keys to this conversation, its composer taking the focus. */}
        <BaseButton
          accessibilityLabel={title()}
          onPress={() => focusPane("side")}
          class="min-w-0 flex-1 justify-center rounded-md corner-squircle px-1.5 py-1"
        >
          <Text class={`line-clamp-1 ${uiText(12, 500)} text-foreground`}>{title()}</Text>
        </BaseButton>
        <If when={neighbors().previous !== null || neighbors().next !== null}>
          <>
            <IconButton
              icon="chevronLeft"
              label={t("side.previous")}
              size="xs"
              tooltip
              tooltipPlacement="bottom"
              tooltipAlign="end"
              disabled={neighbors().previous === null}
              onPressDown={() => {
                const prev = neighbors().previous;
                if (prev) prefetchConversation(prev.childThreadId);
              }}
              onPress={() => {
                const prev = neighbors().previous;
                if (prev) openDelegation(prev);
              }}
            />
            <IconButton
              icon="chevronRight"
              label={t("side.next")}
              size="xs"
              tooltip
              tooltipPlacement="bottom"
              tooltipAlign="end"
              disabled={neighbors().next === null}
              onPressDown={() => {
                const next = neighbors().next;
                if (next) prefetchConversation(next.childThreadId);
              }}
              onPress={() => {
                const next = neighbors().next;
                if (next) openDelegation(next);
              }}
            />
          </>
        </If>
        <If when={promotable()}>
          {(item) => (
            <IconMenuButton
              label={t("side.moreActions")}
              icon="more"
              size="xs"
              placement="bottom"
              align="end"
              tooltip
              tooltipPlacement="bottom"
              tooltipAlign="end"
            >
              <MenuRow
                label={item().promotedAt !== null ? t("side.unpromote") : t("side.promote")}
                icon={item().promotedAt !== null ? "sidebarOut" : "sidebarIn"}
                onSelect={() => void setPromoted(item(), item().promotedAt === null)}
              />
            </IconMenuButton>
          )}
        </If>
        <If when={props.inspecting ? task() : null}>
          {(item) => (
            <BaseButton
              accessibilityLabel={t("side.pinAsTab")}
              onPress={() => openDelegation(item(), true)}
              class="h-6 flex-row items-center gap-1 rounded-md corner-squircle px-1.5 hover:bg-accent"
            >
              <Icon name="pin" size={12} class="text-muted-foreground" />
              <Text class={`${uiText(12)} text-muted-foreground`}>{t("side.pinAsTab")}</Text>
            </BaseButton>
          )}
        </If>
      </WorkbenchSubBar>
      <If when={thread()}>{(item) => <SessionBody thread={item()} pane="side" />}</If>
    </View>
  );
}

/**
 * The side chat of a conversation: one line on top ("旁聊"; "带回主对话" once there is a reply,
 * "转为子会话" once something was said), then the side chat itself, its keys its own (`Esc` stops
 * its turn alone). The model and the permission show in its composer.
 */
export function SideChatPanel(props: { threadId: string }) {
  const visible = contentVisible();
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
  const uploading = () => hasUploadingAttachments(props.threadId);
  const promoting = signal(false);
  const target = () => {
    const view = mainView();
    return resolveSideTarget(orchestration(), props.threadId, view.kind === "thread" ? view.threadId : null);
  };
  const headerTitle = () =>
    target().isMain ? t("side.sideChat") : t("side.sideChatForTarget", { target: target().label });
  const bringBackLabel = () =>
    target().isMain ? t("side.bringBack") : t("side.bringBackToTarget", { target: target().label });
  const bringBackTooltip = () =>
    target().unavailableReason === "archived" ? t("side.bringBackTargetArchived", { target: target().label }) : true;
  return (
    <View
      class="flex-1 bg-background"
      onFocusIn={() => {
        if (untracked(visible)) activePane.set("side");
      }}
    >
      <WorkbenchSubBar class="gap-1">
        {/* Pressing the title hands the keys to the side chat, its composer taking the focus. */}
        <BaseButton
          accessibilityLabel={headerTitle()}
          onPress={() => focusPane("side")}
          class="min-w-0 flex-1 flex-row items-center rounded-md corner-squircle py-1"
        >
          <Text class={`line-clamp-1 ${uiText(12, 500)} text-foreground`}>{headerTitle()}</Text>
        </BaseButton>
        <If when={reply() !== null}>
          <IconButton
            icon="bringBack"
            label={bringBackLabel()}
            size="xs"
            tooltip={bringBackTooltip()}
            tooltipPlacement="bottom"
            tooltipAlign="end"
            disabled={!target().canSend}
            onPress={() => {
              const text = reply();
              const info = target();
              if (text !== null && info.canSend && info.ownerId !== null) {
                void bringBackToMain(props.threadId, text, info.ownerId);
              }
            }}
          />
        </If>
        <If when={said()}>
          <IconButton
            icon="subThread"
            label={t("side.convertToChild")}
            size="xs"
            tooltip={uploading() ? t("side.convertBlockedUploading") : true}
            tooltipPlacement="bottom"
            tooltipAlign="end"
            disabled={running() || promoting() || uploading()}
            onPress={() => {
              promoting.set(true);
              void promoteSideChat(props.threadId).finally(() => promoting.set(false));
            }}
          />
        </If>
      </WorkbenchSubBar>
      <If when={thread()}>{(item) => <SessionBody thread={item()} pane="side" />}</If>
    </View>
  );
}
