import { computed, Text, View } from "nsh";
import type { Thread } from "@suco/protocol/client";
import { Icon, MenuDivider, IconMenuButton, MenuRow, PopupMenu, TooltipText } from "../../components/index.ts";
import { showTab, panel, showWorkbenchTab } from "../../layouts/panels.ts";
import { uiText } from "../../platform/fonts.ts";
import { t } from "../../platform/i18n.ts";
import { orchestration } from "../../stores/host.ts";
import { resolveReopenSide, resolveSideTarget } from "../../stores/sideChat.ts";
import { workbenchRequests, type RequestLink } from "../../stores/workbenchRequests.ts";
import { visibleConversation, workbench } from "../../stores/workbenchState.ts";
import { openSideChat } from "../side/sideChat.ts";
import { connection } from "../../services/host.ts";
import { browseFiles, openFile, pickExternal } from "./openFile.ts";
import { changesOf, watchChanges } from "../changes/data.ts";
import { FILE_CATEGORY_META, fileCategory } from "../../stores/fileLinks.ts";
import { openRequestThread } from "./requests.ts";

function quickOpenFileIcon(path: string) {
  return /\.json[5c]?$/i.test(path) ? "fileJson" : FILE_CATEGORY_META[fileCategory(path)].icon;
}

export function QuickOpen(props: { thread: Thread }) {
  watchChanges(() => props.thread);
  const related = computed(() => {
    const load = changesOf(props.thread.id);
    return load?.status === "ready" && load.changes.state === "ready"
      ? load.changes.files.filter((file) => file.mine).slice(0, 8)
      : [];
  });
  const reopenPlan = () => resolveReopenSide(workbench()?.lastSide, orchestration().threads, props.thread.id);
  const sideMenuLabel = () => {
    const plan = reopenPlan();
    if (plan.kind === "reopen" && !plan.isMain) {
      const target = resolveSideTarget(orchestration(), plan.tab.targetThreadId, props.thread.id);
      return t("workbench.sideChatChildTab", { target: target.label });
    }
    return t("workbench.tabSideChat");
  };
  const reopen = () => {
    const plan = reopenPlan();
    if (plan.kind === "reopen") showWorkbenchTab(plan.tab);
    else void openSideChat(props.thread.id);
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
      >
        <Each of={related()} key={(f) => f.path}>
          {(file) => (
            <MenuRow
              icon={quickOpenFileIcon(file().path)}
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
          disabled={reopenPlan().kind === "open_main" && props.thread.archivedAt !== null}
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
