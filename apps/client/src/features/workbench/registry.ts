import type { JSX } from "nsh";
import { resourceName, type Thread } from "@suco/protocol/client";
import type { IconName } from "../../components/index.ts";
import { t } from "../../platform/i18n.ts";
import { orchestration } from "../../stores/host.ts";
import { resolveSideTarget } from "../../stores/sideChat.ts";
import { conversationId, type Tab } from "../../stores/workbench.ts";
import { ownerId } from "../../stores/workbenchState.ts";
import { showToast } from "../../stores/toast.ts";
import { taskOfChild } from "../side/side.ts";
import { revokeFile } from "./openFile.ts";
import { renderFileArea } from "./FileArea.tsx";
import { renderChanges, renderChild, renderDelegations, renderSide } from "./TabViews.tsx";

export interface ViewContext {
  tab: () => Tab;
  owner: () => Thread;
}
export interface TabTypeSpec {
  icon: IconName;
  title: (tab: Tab) => string;
  subtitle?: (tab: Tab) => string | undefined;
  closeHint?: (tab: Tab) => string;
  render: (context: ViewContext) => JSX.Element;
  onClose?: (tab: Tab) => void;
}

function childLabel(tab: Tab) {
  const task = taskOfChild(conversationId(tab) ?? "");
  return task && task.number > 0 ? `#${task.number}` : task?.title || t("workbench.tabDelegations");
}
const childTitle = (tab: Tab) => taskOfChild(conversationId(tab) ?? "")?.title;

const registry: Record<"delegations" | "child" | "side" | "changes" | "file" | "folder" | "external", TabTypeSpec> = {
  external: {
    onClose: (tab) => {
      if (tab.kind === "external") revokeFile(tab.previewSessionId);
    },
    icon: "file",
    title: (tab) => (tab.kind === "external" ? tab.name : t("workbench.tabFile")),
    render: renderFileArea,
  },
  folder: {
    icon: "folder",
    title: (tab) => {
      if (tab.kind !== "folder") return t("workbench.browseFiles");
      const w = orchestration().workspaces.get(tab.workspaceId);
      if (w?.kind === "scratch") return t("workbench.sessionFolder");
      return tab.name || t("workbench.browseFiles");
    },
    render: renderFileArea,
  },
  file: {
    icon: "file",
    title: (tab) => ("key" in tab ? resourceName(tab.key.resource) : t("workbench.tabFile")),
    subtitle: (tab) =>
      tab.kind === "file" && tab.key.resource.kind === "workspace_file" ? tab.key.resource.repoPath : undefined,
    render: renderFileArea,
  },
  delegations: {
    icon: "delegate",
    title: (tab) =>
      conversationId(tab)
        ? t("workbench.delegationsChildTab", { label: childLabel(tab) })
        : t("workbench.tabDelegations"),
    subtitle: childTitle,
    render: renderDelegations,
  },
  child: { icon: "delegate", title: childLabel, subtitle: childTitle, render: renderChild },
  side: {
    icon: "chat",
    title: (tab) => {
      if (tab.kind !== "side") return t("workbench.tabSideChat");
      const target = resolveSideTarget(orchestration(), tab.targetThreadId, ownerId());
      return target.isMain
        ? t("workbench.tabSideChat")
        : t("workbench.sideChatChildTab", { target: target.shortLabel });
    },
    render: renderSide,
    subtitle: (tab) => {
      if (tab.kind !== "side") return orchestration().threads.get(tab.sourceThreadId)?.title;
      const target = resolveSideTarget(orchestration(), tab.targetThreadId, ownerId());
      return target.isMain ? orchestration().threads.get(tab.sourceThreadId)?.title : target.label;
    },
    onClose(tab) {
      if (tab.kind === "side" && orchestration().activeTurns.has(tab.targetThreadId)) {
        showToast(t("workbench.sideChatRunningToast"));
      }
    },
  },
  changes: {
    icon: "diff",
    title: (tab) => {
      const task = tab.sourceThreadId === ownerId() ? null : taskOfChild(tab.sourceThreadId);
      return task ? t("workbench.changesChildTab", { number: task.number }) : t("workbench.tabChanges");
    },
    subtitle: (tab) => orchestration().threads.get(tab.sourceThreadId)?.title,
    render: renderChanges,
  },
};

export function tabSpec(tab: Tab): TabTypeSpec {
  if (tab.kind === "image" || tab.kind === "pdf") return registry.file;
  return registry[tab.kind];
}
