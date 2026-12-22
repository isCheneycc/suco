// Layer 2 UI registry for workbench surfaces: compile-time exhaustive over every `Tab["kind"]`.
// Pure retention/classification/matching policy lives in `stores/surfaceSpecs.ts`; this module binds
// UI presentation (icon, title, subtitle, badge, render, close side-effects) without leaking `tab.kind`
// branches into `WorkbenchTabBar` or `WorkbenchPanel`.
import type { JSX } from "nsh";
import { resourceName, type Thread } from "@suco/protocol/client";
import type { IconName } from "../../components/index.ts";
import { t } from "../../platform/i18n.ts";
import { orchestration } from "../../stores/host.ts";
import { resolveSideTarget } from "../../stores/sideChat.ts";
import { isHtmlArtifactResource, type Tab, type TabOf } from "../../stores/surfaceSpecs.ts";
import { conversationId } from "../../stores/workbench.ts";
import { ownerId } from "../../stores/workbenchState.ts";
import { showToast } from "../../stores/toast.ts";
import { taskOfChild } from "../side/side.ts";
import { revokeFile } from "./openFile.ts";
import { renderFileArea } from "./FileArea.tsx";
import { renderChanges, renderChangesBadge, renderChild, renderDelegations, renderSide } from "./TabViews.tsx";

export interface ViewContext {
  tab: () => Tab;
  owner: () => Thread;
}

export interface TabTypeSpec<K extends Tab["kind"] = Tab["kind"]> {
  readonly icon: IconName | ((tab: TabOf<K>) => IconName);
  readonly title: (tab: TabOf<K>) => string;
  readonly subtitle?: (tab: TabOf<K>) => string | undefined;
  readonly closeHint?: (tab: TabOf<K>) => string;
  readonly renderBadge?: (tab: TabOf<K>, owner: Thread) => JSX.Element | null;
  readonly render: (context: ViewContext) => JSX.Element;
  readonly onClose?: (tab: TabOf<K>) => void;
}

function childLabel(tab: Tab): string {
  const task = taskOfChild(conversationId(tab) ?? "");
  return task && task.number > 0 ? `#${task.number}` : task?.title || t("workbench.tabDelegations");
}
const childTitle = (tab: Tab) => taskOfChild(conversationId(tab) ?? "")?.title;

function resourceSubtitle(tab: TabOf<"file" | "image" | "pdf">): string | undefined {
  const { resource } = tab.key;
  if (resource.kind === "workspace_file") return resource.repoPath;
  if (resource.kind === "artifact_revision") return resource.memberPath ?? resource.entryPath;
  return undefined;
}

const resourceSurfaceSpec = {
  icon: (tab: TabOf<"file" | "image" | "pdf">): IconName =>
    isHtmlArtifactResource(tab.key.resource) ? "globe" : "file",
  title: (tab: TabOf<"file" | "image" | "pdf">): string => resourceName(tab.key.resource),
  subtitle: (tab: TabOf<"file" | "image" | "pdf">): string | undefined => resourceSubtitle(tab),
  render: renderFileArea,
};

const registry = {
  external: {
    icon: "file",
    title: (tab) => tab.name,
    render: renderFileArea,
    onClose: (tab) => revokeFile(tab.previewSessionId),
  },
  folder: {
    icon: "folder",
    title: (tab) => {
      const w = orchestration().workspaces.get(tab.workspaceId);
      if (w?.kind === "scratch") return t("workbench.sessionFolder");
      return tab.name || t("workbench.browseFiles");
    },
    render: renderFileArea,
  },
  file: resourceSurfaceSpec,
  image: resourceSurfaceSpec,
  pdf: resourceSurfaceSpec,
  delegations: {
    icon: "delegate",
    title: (tab) =>
      conversationId(tab)
        ? t("workbench.delegationsChildTab", { label: childLabel(tab) })
        : t("workbench.tabDelegations"),
    subtitle: childTitle,
    render: renderDelegations,
  },
  child: {
    icon: "delegate",
    title: childLabel,
    subtitle: childTitle,
    render: renderChild,
  },
  side: {
    icon: "chat",
    title: (tab) => {
      const target = resolveSideTarget(orchestration(), tab.targetThreadId, ownerId());
      return target.isMain
        ? t("workbench.tabSideChat")
        : t("workbench.sideChatChildTab", { target: target.shortLabel });
    },
    subtitle: (tab) => {
      const target = resolveSideTarget(orchestration(), tab.targetThreadId, ownerId());
      return target.isMain ? orchestration().threads.get(tab.sourceThreadId)?.title : target.label;
    },
    render: renderSide,
    onClose: (tab) => {
      if (orchestration().activeTurns.has(tab.targetThreadId)) {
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
    renderBadge: renderChangesBadge,
    render: renderChanges,
  },
} as const satisfies { [K in Tab["kind"]]: TabTypeSpec<K> };

export function tabSpec(tab: Tab): TabTypeSpec {
  return registry[tab.kind] as unknown as TabTypeSpec;
}

export function tabIcon(tab: Tab): IconName {
  const spec = tabSpec(tab);
  return typeof spec.icon === "function" ? spec.icon(tab) : spec.icon;
}
