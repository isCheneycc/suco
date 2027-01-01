import { computed, effect, signal, Text, untracked, View } from "nsh";
import type { Thread } from "@suco/protocol/client";
import { Icon, MenuDivider, IconMenuButton, MenuRow, PopupMenu, TooltipText } from "../../components/index.ts";
import { showTab, panel, showWorkbenchTab } from "../../layouts/panels.ts";
import { uiText } from "../../platform/fonts.ts";
import { t } from "../../platform/i18n.ts";
import { orchestration, providers } from "../../stores/host.ts";
import { providerDisplayName } from "../../stores/providerMeta.ts";
import { resolveSideTarget, resolveWorkbenchSideChatAction } from "../../stores/sideChat.ts";
import { workbenchRequests, type RequestLink } from "../../stores/workbenchRequests.ts";
import { visibleConversation, workbench } from "../../stores/workbenchState.ts";
import { openSideChat } from "../side/sideChat.ts";
import { connection } from "../../services/host.ts";
import { browseFiles, openFile, pickExternal } from "./openFile.ts";
import { changesOf, watchChanges } from "../changes/data.ts";
import { fileIcon } from "../../stores/filePresentation.ts";
import { openRequestThread } from "./requests.ts";

export function QuickOpen(props: { thread: Thread }) {
  const menuOpen = signal(false);
  let lastThreadId = untracked(() => props.thread.id);
  effect(() => {
    const nextId = props.thread.id;
    if (nextId === lastThreadId) return;
    lastThreadId = nextId;
    untracked(() => menuOpen.set(false));
  });
  watchChanges(() => (menuOpen() && props.thread.projectId !== null ? props.thread : null));
  const related = computed(() => {
    const load = changesOf(props.thread.id);
    return load?.status === "ready" && load.changes.state === "ready"
      ? load.changes.files.filter((file) => file.mine).slice(0, 8)
      : [];
  });
  const sideAction = () =>
    resolveWorkbenchSideChatAction(workbench()?.lastSide, orchestration().threads, props.thread, providers());
  const sideMenuLabel = () => {
    const action = sideAction();
    if (action.kind === "reopen_last" && !action.isMain) {
      const target = resolveSideTarget(orchestration(), action.tab.targetThreadId, props.thread.id);
      return t("workbench.sideChatChildTab", { target: target.label });
    }
    return t("workbench.tabSideChat");
  };
  const sideUnsupported = () => {
    const action = sideAction();
    return (
      action.kind === "open_main" &&
      action.availability.kind === "unavailable" &&
      action.availability.reason === "provider_unsupported"
    );
  };
  const sideDisabled = () => {
    const action = sideAction();
    return action.kind === "open_main" && action.availability.kind === "unavailable";
  };
  const reopen = () => {
    const action = sideAction();
    if (action.kind === "reopen_last") showWorkbenchTab(action.tab);
    else if (action.availability.kind !== "unavailable") void openSideChat(props.thread.id);
  };
  return (
    <View desktop={{ windowDrag: false }}>
      <IconMenuButton
        label={t("workbench.quickOpen")}
        icon="plus"
        size="sm"
        tooltip
        tooltipPlacement="bottom"
        align="end"
        open={menuOpen()}
        onOpenChange={menuOpen.set}
      >
        <Each of={related()} key={(f) => f.path}>
          {(file) => (
            <MenuRow
              icon={fileIcon(file().path)}
              label={file().path}
              onSelect={() => openFile(props.thread.id, file().path, undefined, undefined, file().status === "deleted")}
            />
          )}
        </Each>
        <If when={related().length > 0}>
          <MenuDivider />
        </If>
        <MenuRow label={t("workbench.browseFiles")} icon="folderOpen" onSelect={() => browseFiles(props.thread.id)} />
        <If when={connection.resourceSession()?.sameMachine}>
          <MenuRow
            label={t("workbench.previewExternalFile")}
            icon="eye"
            onSelect={() => void pickExternal(props.thread.id)}
          />
        </If>
        <MenuRow label={t("workbench.tabChanges")} icon="diff" onSelect={() => showTab("changes")} />
        <MenuRow label={t("workbench.tabDelegations")} icon="delegate" onSelect={() => showTab("delegations")} />
        <MenuRow
          label={sideMenuLabel()}
          icon="chat"
          description={
            sideUnsupported()
              ? t("side.unsupportedProvider", { name: providerDisplayName(props.thread.model.provider, providers()) })
              : undefined
          }
          disabled={sideDisabled()}
          onSelect={reopen}
        />
      </IconMenuButton>
    </View>
  );
}

function requestLabel(link: RequestLink) {
  if (link.kind === "child") return `#${link.task.number} ${link.task.title}`;
  return t("workbench.sideChatRequest", {
    title: orchestration().threads.get(link.sourceThreadId)?.title || t("session.untitled"),
  });
}

export function PendingRequests(props: { thread: Thread }) {
  const requests = computed(() =>
    workbenchRequests(orchestration()).filter(
      (link) =>
        link.targetThreadId !== visibleConversation()?.threadId &&
        (panel().maximized || panel().drawer || link.targetThreadId !== props.thread.id),
    ),
  );
  return (
    <If when={requests().length > 0}>
      <PopupMenu
        label={t("workbench.pendingRequests")}
        align="end"
        trigger={
          <View
            desktop={{ windowDrag: false }}
            tooltip={<TooltipText text={t("workbench.pendingRequests")} placement="bottom" />}
            class="h-7 flex-row items-center gap-1 rounded-md corner-squircle px-1 hover:bg-accent"
          >
            <Icon name="bell" size={12} class="text-warning" />
            <Text class={`${uiText(12)} text-warning`}>{requests().length}</Text>
          </View>
        }
      >
        <Each of={requests()} key={(link) => link.targetThreadId}>
          {(link) => (
            <MenuRow
              label={requestLabel(link())}
              icon={link().kind === "child" ? "delegate" : "chat"}
              onSelect={() => openRequestThread(link().targetThreadId)}
            />
          )}
        </Each>
      </PopupMenu>
    </If>
  );
}
