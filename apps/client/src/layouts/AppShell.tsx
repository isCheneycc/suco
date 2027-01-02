// The window's frame: sidebar | main view | right panel in a ResizablePanelGroup, the right panel running
// from the window's top with its own top bar. Below 1100 pt the right panel becomes a drawer (the overview floats at
// the conversation's right edge), below 720 pt the sidebar too. ⌘B and ⌘⇧B (or the keys set for them) toggle them;
// widths are remembered.
import { uiFont, uiText } from "../platform/fonts.ts";
import { t } from "../platform/i18n.ts";
import { cleanup, computed, effect, signal, Text, untracked, View } from "nsh";
import type { Thread } from "@suco/protocol/client";
import { ResizablePanel, ResizablePanelGroup } from "nsh/base";
import { Drawer, IconButton, ToastHost } from "../components/index.ts";
import { AddProjectDialog } from "../features/projects/AddProjectDialog.tsx";
import { openSettings } from "../features/settings/actions.ts";
import { outputsOf, watchOutputTabs } from "../features/resources/outputs.ts";
import { ImagePreview } from "../features/session/Images.tsx";
import { SettingsDialog } from "../features/settings/SettingsDialog.tsx";
import { GroupDialog } from "../features/threads/GroupDialog.tsx";
import { ForkDialog, RollbackDialog } from "../features/session/RewindDialogs.tsx";
import { WorkspaceTrustDialog } from "../features/session/WorkspaceTrustDialog.tsx";
import { CommandPalette } from "../features/palette/CommandPalette.tsx";
import { togglePalette } from "../features/palette/actions.ts";
import { ArchivedView } from "../features/threads/ArchivedView.tsx";
import { ReconnectBanner, StartupSplash, StartupState } from "../features/connection/ConnectionState.tsx";
import { HomeView } from "../features/home/HomeView.tsx";
import { SessionBody, SessionTopBar } from "../features/session/SessionView.tsx";
import { OverviewFloatingDrawer } from "../features/overview/OverviewFloatingDrawer.tsx";
import { onMcpLogin, orchestration, orchestrationSync } from "../stores/host.ts";
import { scheduleConversationPrune } from "../stores/conversations.ts";
import { connection } from "../services/host.ts";
import { showToast } from "../stores/toast.ts";
import { drawers, layout, mainView, openHome, SIDEBAR, updateLayout } from "../stores/ui.ts";
import { WorkbenchPanel } from "../features/workbench/WorkbenchPanel.tsx";
import { PreviewViews } from "../features/workbench/previewViews.tsx";
import { isHtmlArtifactResource } from "../stores/surfaceSpecs.ts";
import { recordRightPanelResize, visibleConversation } from "../stores/workbenchState.ts";
import { MAIN_MIN, WORKBENCH } from "../stores/workbenchLayout.ts";
import { watchLocalServices } from "../features/localServices/data.ts";
import { watchWorkbench } from "../features/side/side.ts";
import { activePane, bindPaneKeys, dispatchPaneKey } from "../features/session/panes.ts";
import { QuotaButton, quotaOpen } from "../features/quota/QuotaButton.tsx";
import { UpdateDialog } from "../features/updates/UpdateDialog.tsx";
import { OnboardingDialog, onboardingOpen } from "../features/onboarding/OnboardingDialog.tsx";
import { bindShortcuts, withShortcut } from "../platform/shortcuts.ts";
import { controlsInset } from "../platform/windowControls.ts";
import { memoryPressure } from "../platform/memoryMonitor.ts";
import { ModalMark, modalOpen } from "../platform/modals.ts";
import { contentVisible } from "../platform/visibility.ts";
import { effectiveSlotIdleMs } from "../stores/memoryGovernor.ts";
import { createRetainedSlotHost } from "../stores/retainedSlot.ts";
import {
  canReleaseHiddenSession,
  HIDDEN_SESSION_RECHECK_MS,
  HOME_HIDDEN_SESSION_IDLE_MS,
} from "../stores/sessionLifecycle.ts";
import {
  collapseWorkbench,
  compact,
  panel,
  dockedOverviewOnly,
  narrow,
  overviewPinnedThreadId,
  overviewPopoverOpen,
  sidebarShown,
  toggleRightPanel,
  toggleSidebar,
} from "./panels.ts";
import { RightPanel } from "./RightPanel.tsx";
import { Sidebar } from "./Sidebar.tsx";

// Structural panel divider stays neutral (does not track brand accent color): subtle lift on hover, firmer tone while dragging.
const PANEL_HANDLE_CLASS =
  "w-px bg-border transition-colors duration-100 group-hover:bg-foreground/25 group-active:bg-foreground/40";

const currentThread = () => {
  const view = mainView();
  return view.kind === "thread" ? orchestration().threads.get(view.threadId) : undefined;
};

const sessionShown = computed(() => currentThread() !== undefined);
// The docked sidebar stays mounted when hidden. The drawer owns its visibility through the exit animation.
const dockedSidebarShown = computed(() => !narrow() && layout().sidebarOpen);
const hiddenSessionReleased = signal(false);
// Keep the last viewed session mounted briefly while on Home or Archived so quick returns reuse the warm
// message list pool and composer shell. Release after `HOME_HIDDEN_SESSION_IDLE_MS` (unless guarded by a busy
// composer send/stash/IME), or immediately on thread deletion, recreation, or reset.
const sessionThread = computed<Thread | undefined>((previous) => {
  const active = currentThread();
  if (active) return active;
  if (hiddenSessionReleased() || !orchestrationSync().loaded || !previous) return undefined;
  const kept = orchestration().threads.get(previous.id);
  return kept && kept.createdAt === previous.createdAt ? kept : undefined;
});

const rightDocked = () => currentThread() !== undefined && panel().docked;
const sideFills = () => currentThread() !== undefined && panel().maximized;
// Preserve the hidden session's split geometry across Home/Archived visits so its retained
// message list does not reflow to full width and back on return.
const keptRightDocked = computed<boolean>((previous) => {
  if (!sessionThread()) return false;
  return sessionShown() ? rightDocked() : (previous ?? false);
});
const keptSideFills = computed<boolean>((previous) => {
  if (!sessionThread()) return false;
  return sessionShown() ? sideFills() : (previous ?? false);
});
const keptRightWidth = computed<number>((previous) => (sessionShown() ? panel().width : (previous ?? panel().width)));
// Keep the docked right panel mounted while hidden on Home/Archived (unless narrow drawer mode takes over)
// so returning to the session avoids cold-mounting WorkbenchPanel or RightPanel. While showing a session,
// always honor live docked/maximized layout (including narrow-screen maximized workbench).
const keptWorkbenchMounted = computed<boolean>((previous) => {
  if (!sessionThread()) return false;
  if (sessionShown()) return rightDocked() && panel().expanded;
  return !compact() && (previous ?? false) && keptRightDocked();
});
const keptOverviewMounted = computed<boolean>((previous) => {
  if (!sessionThread()) return false;
  if (sessionShown()) return dockedOverviewOnly();
  return !compact() && (previous ?? false) && keptRightDocked();
});

/** Stable key for the current conversation's HTML outputs; changes only on thread switch or HTML revision updates. */
const previewable = computed<string | null>(() => {
  const thread = currentThread();
  if (!thread) return null;
  const load = outputsOf(thread.id);
  if (load?.status !== "ready") return null;
  const htmlRevisions: string[] = [];
  for (const output of load.items) {
    for (const { ref } of output.revisions) {
      if (isHtmlArtifactResource(ref)) htmlRevisions.push(`${ref.artifactId}:${ref.revisionId}`);
    }
  }
  if (htmlRevisions.length === 0) return null;
  htmlRevisions.sort();
  return `${thread.id}\0${htmlRevisions.join("\0")}`;
});

const expandSidebar = () => (
  <If when={!sidebarShown()}>
    {/* With the sidebar away the top bar starts at the window's edge, under the traffic lights. */}
    <View class="flex-row items-center gap-1" style={{ marginLeft: Math.max(0, controlsInset() - 12) }}>
      <IconButton
        icon="sidebar"
        label={withShortcut(t("sidebar.expand"), "sidebar")}
        tooltip
        tooltipPlacement="bottom"
        tooltipAlign="start"
        onPress={toggleSidebar}
      />
      <IconButton
        icon="edit"
        label={withShortcut(t("session.new"), "newChat")}
        tooltip
        tooltipPlacement="bottom"
        tooltipAlign="start"
        onPress={openHome}
      />
      <QuotaButton tooltipAlign="start" />
    </View>
  </If>
);

export function AppShell() {
  const sessionSlotHost = createRetainedSlotHost();
  // The keys as the user set them. While the composer has the focus, it keeps ⌘B (bold); it takes the
  // new-chat, quota and palette keys from the editor itself (Composer.tsx).
  // Esc, the permission key and find go to the conversation with the focus (the main one or the side panel's).
  bindPaneKeys();
  watchWorkbench();
  watchOutputTabs();
  watchLocalServices(() => [currentThread()?.id, visibleConversation()?.threadId, overviewPinnedThreadId()]);
  // Single app-wide listener for MCP OAuth completion: avoids duplicate toasts when docked and floating overviews
  // coexist, and still notifies if the user closes the floating overview while signing in from the browser.
  cleanup(
    onMcpLogin((result) => {
      if (result.success) showToast(t("connection.mcpLoginSuccess", { server: result.server }));
      else
        showToast(
          t("connection.mcpLoginFailed", { server: result.server, error: result.error ?? t("common.unknownReason") }),
          { tone: "error" },
        );
    }),
  );
  bindShortcuts(
    {
      palette: togglePalette,
      sidebar: toggleSidebar,
      rightPanel: toggleRightPanel,
      newChat: openHome,
      settings: () => openSettings(),
    },
    undefined,
    () => !onboardingOpen(),
  );
  bindShortcuts({ quota: () => quotaOpen.set(!quotaOpen()) }, undefined, () => !modalOpen());

  effect(() => {
    if (drawers().sidebar && (!narrow() || panel().drawer)) drawers.set({ sidebar: false });
  });

  // The floating overview belongs to the conversation it opened over, and to the way the overview shows now: another
  // conversation, the overview docking, or the side panel filling the view closes it.
  effect(() => {
    mainView();
    untracked(() => overviewPopoverOpen.set(false));
  });
  effect(() => {
    if (overviewPopoverOpen() && (currentThread() === undefined || !panel().allowPopover)) {
      untracked(() => overviewPopoverOpen.set(false));
    }
  });
  // What ⌘K pinned it to holds while it stays open and no side panel shows (one opening since says instead).
  effect(() => {
    if (!overviewPopoverOpen() || visibleConversation() !== null) untracked(() => overviewPinnedThreadId.set(null));
  });

  // A thread that disappears (deleted here or elsewhere) takes the view home.
  effect(() => {
    const view = mainView();
    if (view.kind === "thread" && orchestrationSync().loaded && !orchestration().threads.has(view.threadId)) openHome();
  });

  // Unmount the hidden session shell after sitting on Home / Archived for the pressure-scaled idle timeout,
  // deferring while any registered guard (e.g. in-flight send, stash RPC, or IME composition) is busy.
  let hiddenSessionSince: number | null = null;
  effect(() => {
    const shown = sessionShown();
    if (shown) {
      hiddenSessionSince = null;
      if (untracked(hiddenSessionReleased)) untracked(() => hiddenSessionReleased.set(false));
      return;
    }
    const level = memoryPressure();
    scheduleConversationPrune();
    if (!untracked(sessionThread)) return;
    hiddenSessionSince ??= Date.now();
    const idleMs = effectiveSlotIdleMs(HOME_HIDDEN_SESSION_IDLE_MS, level);
    const remaining = Math.max(0, hiddenSessionSince + idleMs - Date.now());
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tryRelease = () => {
      timer = undefined;
      if (untracked(sessionShown)) return;
      if (canReleaseHiddenSession()) {
        hiddenSessionReleased.set(true);
        scheduleConversationPrune();
        return;
      }
      timer = setTimeout(tryRelease, HIDDEN_SESSION_RECHECK_MS);
    };
    timer = setTimeout(tryRelease, remaining);
    cleanup(() => {
      if (timer !== undefined) clearTimeout(timer);
    });
  });

  const main = () => (
    <View class="flex-1 bg-background">
      <If
        when={orchestrationSync().loaded}
        else={
          <View class="flex-1">
            <View desktop={{ windowDrag: true }} class="h-12 flex-row items-center px-3">
              {expandSidebar()}
            </View>
            <ReconnectBanner />
            <StartupState />
          </View>
        }
      >
        <View class="relative flex-1" onLayout={({ bounds }) => sessionSlotHost.recordSize(bounds.size)}>
          <If when={sessionThread()}>
            {(thread) => {
              const sessionFrame = sessionSlotHost.slot();
              return (
                <View
                  class="absolute"
                  accessibilityElementsHidden={!sessionShown()}
                  style={sessionFrame.style(sessionShown())}
                >
                  <contentVisible.Provider value={sessionShown}>
                    {/* One group whatever shows on the right: the conversation stays in the same place in it (its scroll,
                        draft and focus kept) as the right column opens, changes or closes. The right column runs from the
                        window's top with its own top bar, level with the conversation's. */}
                    <ResizablePanelGroup
                      axis="horizontal"
                      class="flex-1"
                      handleClass={PANEL_HANDLE_CLASS}
                      handleAccessibilityLabel={t("sidebar.resizeHandle")}
                    >
                      {/* Hidden, not unmounted, while the side panel fills the view: its scroll and draft stay. */}
                      <ResizablePanel minSize={MAIN_MIN} visible={!keptSideFills()}>
                        <View class="flex-1">
                          <SessionTopBar
                            thread={thread()}
                            tools={!dockedOverviewOnly()}
                            leading={keptSideFills() ? undefined : expandSidebar()}
                          />
                          <ReconnectBanner />
                          <View
                            class="flex-1"
                            onFocusIn={() => {
                              if (sessionShown()) activePane.set("main");
                            }}
                          >
                            <SessionBody thread={thread()} />
                            {/* Over the body, at its right edge: the top bar above stays reachable (its tool toggles it). */}
                            <If when={sessionShown()}>
                              <OverviewFloatingDrawer thread={thread()} />
                            </If>
                          </View>
                        </View>
                      </ResizablePanel>
                      <ResizablePanel
                        size={keptSideFills() ? null : keptRightWidth()}
                        minSize={WORKBENCH.min}
                        fixed={!keptSideFills()}
                        visible={keptRightDocked()}
                        onResize={({ size }) => {
                          if (sessionShown()) recordRightPanelResize(thread().id, size);
                        }}
                      >
                        <If when={keptWorkbenchMounted()}>
                          <WorkbenchPanel
                            thread={thread()}
                            leading={keptSideFills() && !sidebarShown() ? expandSidebar() : undefined}
                            below={keptSideFills() ? <ReconnectBanner /> : undefined}
                          />
                        </If>
                        <If when={keptOverviewMounted()}>
                          <RightPanel thread={thread()} />
                        </If>
                      </ResizablePanel>
                    </ResizablePanelGroup>
                  </contentVisible.Provider>
                </View>
              );
            }}
          </If>
          <If when={!sessionShown()}>
            <View class="absolute inset-0 bg-background">
              <If
                when={mainView().kind === "archived"}
                else={
                  <View class="flex-1">
                    <View
                      desktop={{ windowDrag: true }}
                      class="h-12 flex-row items-center gap-2 border-b border-border px-3"
                    >
                      {expandSidebar()}
                      <Text class={`min-w-0 flex-1 line-clamp-1 px-1 ${uiText(15, 500)} text-foreground`}>
                        {t("session.new")}
                      </Text>
                    </View>
                    <ReconnectBanner />
                    <HomeView />
                  </View>
                }
              >
                <ArchivedView leading={expandSidebar()} below={<ReconnectBanner />} />
              </If>
            </View>
          </If>
        </View>
      </If>
    </View>
  );

  return (
    <View class={`flex-1 bg-background text-foreground ${uiFont()}`}>
      <ResizablePanelGroup
        axis="horizontal"
        class="flex-1"
        handleClass={PANEL_HANDLE_CLASS}
        handleAccessibilityLabel={t("sidebar.resizeHandle")}
      >
        <ResizablePanel
          size={layout().sidebarWidth}
          minSize={SIDEBAR.min}
          maxSize={SIDEBAR.max}
          fixed
          visible={dockedSidebarShown()}
          onResize={({ size }) => updateLayout({ sidebarWidth: size })}
        >
          <contentVisible.Provider value={dockedSidebarShown}>
            <Sidebar active={dockedSidebarShown()} onCollapse={toggleSidebar} collapseLabel={t("sidebar.collapse")} />
          </contentVisible.Provider>
        </ResizablePanel>
        {/* The conversation and, docked, the right panel beside it (their own group, under their top bar). */}
        <ResizablePanel minSize={MAIN_MIN + (rightDocked() && !sideFills() ? WORKBENCH.min : 0)}>
          {main()}
        </ResizablePanel>
      </ResizablePanelGroup>
      <Drawer
        open={narrow() && drawers().sidebar}
        side="left"
        width={SIDEBAR.size}
        label={t("sidebar.title")}
        onClose={() => drawers.set({ ...drawers(), sidebar: false })}
      >
        <Sidebar active={narrow() && drawers().sidebar} onCollapse={toggleSidebar} collapseLabel={t("sidebar.close")} />
      </Drawer>
      <Drawer
        open={panel().drawer && currentThread() !== undefined}
        side="right"
        width={panel().drawerWidth}
        label={t("sidebar.workbench")}
        onClose={collapseWorkbench}
        onEscape={visibleConversation() ? () => dispatchPaneKey("side", "escape") : undefined}
      >
        <If when={panel().drawer ? currentThread() : null}>{(thread) => <WorkbenchPanel thread={thread()} />}</If>
      </Drawer>
      <PreviewViews warmFor={previewable()} />
      {/* While the floating overview shows, Esc closes it, never reaching the conversation (stop). */}
      <If when={overviewPopoverOpen()}>
        <ModalMark onClose={() => overviewPopoverOpen.set(false)} />
      </If>
      {/* A dialog may still hold search results, a preview or settings when the grant is lost. */}
      <If
        when={
          connection.status().failure !== "session_revoked" && connection.status().failure !== "environment_mismatch"
        }
      >
        <OnboardingDialog />
        <AddProjectDialog />
        <WorkspaceTrustDialog />
        <SettingsDialog />
        <GroupDialog />
        <RollbackDialog />
        <ForkDialog />
        <CommandPalette />
        {/* After settings: "Check for updates…" in settings › about opens it over them. */}
        <UpdateDialog />
        <ImagePreview />
        <ToastHost />
      </If>
      <StartupSplash />
    </View>
  );
}
