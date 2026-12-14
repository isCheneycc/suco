// The window's frame: sidebar | main view | right panel in a ResizablePanelGroup, the right panel running
// from the window's top with its own top bar. Below 1100 pt the right panel becomes a drawer (the overview floats at
// the conversation's right edge), below 720 pt the sidebar too. ⌘B and ⌘⇧B (or the keys set for them) toggle them;
// widths are remembered.
import { uiFont, uiText } from "../platform/fonts.ts";
import { cleanup, effect, Text, untracked, View, windowSize } from "nsh";
import { ResizablePanel, ResizablePanelGroup } from "nsh/base";
import { Drawer, IconButton, ToastHost } from "../components/index.ts";
import { AddProjectDialog } from "../features/projects/AddProjectDialog.tsx";
import { openSettings } from "../features/settings/actions.ts";
import { ImagePreview } from "../features/session/Images.tsx";
import { SettingsDialog } from "../features/settings/SettingsDialog.tsx";
import { GroupDialog } from "../features/threads/GroupDialog.tsx";
import { ForkDialog, RollbackDialog } from "../features/session/RewindDialogs.tsx";
import { CommandPalette } from "../features/palette/CommandPalette.tsx";
import { togglePalette } from "../features/palette/actions.ts";
import { ArchivedView } from "../features/threads/ArchivedView.tsx";
import { ReconnectBanner, StartupSplash, StartupState } from "../features/connection/ConnectionState.tsx";
import { HomeView } from "../features/home/HomeView.tsx";
import { SessionBody, SessionTopBar } from "../features/session/SessionView.tsx";
import { OverviewFloatingDrawer } from "../features/overview/OverviewFloatingDrawer.tsx";
import { onMcpLogin, orchestration, orchestrationSync } from "../stores/host.ts";
import { connection } from "../services/host.ts";
import { showToast } from "../stores/toast.ts";
import {
  drawers,
  layout,
  mainView,
  openHome,
  RIGHT_PANEL,
  SIDE_PANEL,
  SIDEBAR,
  sideMaximized,
  sideView,
  updateLayout,
} from "../stores/ui.ts";
import { SideThreadPanel } from "../features/side/SideThreadPanel.tsx";
import { watchSidePanel } from "../features/side/side.ts";
import { activePane, bindPaneKeys } from "../features/session/panes.ts";
import { QuotaButton, quotaOpen } from "../features/quota/QuotaButton.tsx";
import { UpdateDialog } from "../features/updates/UpdateDialog.tsx";
import { OnboardingDialog } from "../features/onboarding/OnboardingDialog.tsx";
import { bindShortcuts, withShortcut } from "../platform/shortcuts.ts";
import { controlsInset } from "../platform/windowControls.ts";
import { ModalMark, modalOpen } from "../platform/modals.ts";
import { HANDLE_CLASS, PanelHandle } from "./PanelHandle.tsx";
import {
  closeRightPanel,
  closeSide,
  compact,
  dockedOverviewOnly,
  narrow,
  overviewPinnedThreadId,
  overviewPopoverAllowed,
  overviewPopoverOpen,
  pressTool,
  rightShown,
  sidebarShown,
  toggleRightPanel,
  toggleSidebar,
} from "./panels.ts";
import { RightPanel } from "./RightPanel.tsx";
import { Sidebar } from "./Sidebar.tsx";

const currentThread = () => {
  const view = mainView();
  return view.kind === "thread" ? orchestration().threads.get(view.threadId) : undefined;
};

/** The side panel's view, while a conversation shows in the main view (it closes with it: `watchSidePanel`). */
const side = () => (currentThread() !== undefined ? sideView() : null);
/** The side panel fills the main view: the conversation under it stays mounted, hidden, as it was. */
const sideFills = () => side() !== null && sideMaximized();
/** The side panel shows in the right column (beside the conversation, or filling the view), not as the drawer. */
const sideDocked = () => side() !== null && (sideFills() || !compact());
/** The right column shows (the right panel, or the side panel over it), not as a drawer. */
const rightDocked = () => currentThread() !== undefined && (sideDocked() || (!compact() && layout().rightOpen));
/** In a narrow window the side panel is the right drawer's content: the same drawer, never a second one. */
const sideInDrawer = () => side() !== null && compact() && !sideMaximized();
/** A narrow window's right drawer shows the right panel: never for the overview, which floats instead. */
const drawerShowsTab = () => compact() && drawers().right && layout().rightTab !== "overview";

const expandSidebar = () => (
  <If when={!sidebarShown()}>
    {/* With the sidebar away the top bar starts at the window's edge, under the traffic lights. */}
    <View class="flex-row items-center gap-1" style={{ marginLeft: Math.max(0, controlsInset() - 12) }}>
      <IconButton
        icon="sidebar"
        label={withShortcut("展开侧边栏", "sidebar")}
        tooltip
        tooltipPlacement="bottom"
        tooltipAlign="start"
        onPress={toggleSidebar}
      />
      <IconButton
        icon="edit"
        label={withShortcut("新对话", "newChat")}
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
  // The keys as the user set them. While the composer has the focus, it keeps ⌘B (bold); it takes the
  // new-chat, quota and palette keys from the editor itself (Composer.tsx).
  // Esc, the permission key and find go to the conversation with the focus (the main one or the side panel's).
  bindPaneKeys();
  watchSidePanel();
  // Single app-wide listener for MCP OAuth completion: avoids duplicate toasts when docked and floating overviews
  // coexist, and still notifies if the user closes the floating overview while signing in from the browser.
  cleanup(
    onMcpLogin((result) => {
      if (result.success) showToast(`已登录 ${result.server}`);
      else showToast(`登录 ${result.server} 失败：${result.error ?? "未知原因"}`, { tone: "error" });
    }),
  );
  bindShortcuts({
    palette: togglePalette,
    sidebar: toggleSidebar,
    rightPanel: toggleRightPanel,
    newChat: openHome,
    settings: () => openSettings(),
  });
  bindShortcuts({ quota: () => quotaOpen.set(!quotaOpen()) }, undefined, () => !modalOpen());

  // Drawers only exist in narrow windows; widening closes them so they do not pop up later.
  effect(() => {
    const d = drawers();
    if ((d.sidebar && !narrow()) || (d.right && !compact())) {
      drawers.set({ sidebar: d.sidebar && narrow(), right: d.right && compact() });
    }
  });

  // The floating overview belongs to the conversation it opened over, and to the way the overview shows now: another
  // conversation, the overview docking, or the side panel filling the view closes it.
  effect(() => {
    mainView();
    untracked(() => overviewPopoverOpen.set(false));
  });
  effect(() => {
    if (overviewPopoverOpen() && (currentThread() === undefined || !overviewPopoverAllowed())) {
      untracked(() => overviewPopoverOpen.set(false));
    }
  });
  // What ⌘K pinned it to holds while it stays open and no side panel shows (one opening since says instead).
  effect(() => {
    if (!overviewPopoverOpen() || sideView() !== null) untracked(() => overviewPinnedThreadId.set(null));
  });

  // A thread that disappears (deleted here or elsewhere) takes the view home.
  effect(() => {
    const view = mainView();
    if (view.kind === "thread" && orchestrationSync().loaded && !orchestration().threads.has(view.threadId)) openHome();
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
        <If
          when={currentThread()}
          else={
            <If
              when={mainView().kind === "archived"}
              else={
                <View class="flex-1">
                  <View
                    desktop={{ windowDrag: true }}
                    class="h-12 flex-row items-center gap-2 border-b border-border px-3"
                  >
                    {expandSidebar()}
                    <Text class={`min-w-0 flex-1 line-clamp-1 px-1 ${uiText(15, 500)} text-foreground`}>新对话</Text>
                  </View>
                  <ReconnectBanner />
                  <HomeView />
                </View>
              }
            >
              <ArchivedView leading={expandSidebar()} below={<ReconnectBanner />} />
            </If>
          }
        >
          {(thread) => (
            // One group whatever shows on the right: the conversation stays in the same place in it (its scroll,
            // draft and focus kept) as the right column opens, changes or closes. The right column runs from the
            // window's top with its own top bar, level with the conversation's.
            <ResizablePanelGroup
              axis="horizontal"
              class="flex-1"
              handleClass={HANDLE_CLASS}
              renderHandle={PanelHandle}
              handleAccessibilityLabel="调整面板宽度"
            >
              {/* Hidden, not unmounted, while the side panel fills the view: its scroll and draft stay. */}
              <ResizablePanel minSize={400} visible={!sideFills()}>
                <View class="flex-1">
                  <SessionTopBar
                    thread={thread()}
                    panelShown={rightShown() && side() === null}
                    onTool={pressTool}
                    tools={!dockedOverviewOnly()}
                    leading={sideFills() ? undefined : expandSidebar()}
                  />
                  <ReconnectBanner />
                  <View class="flex-1" onFocusIn={() => activePane.set("main")}>
                    <SessionBody thread={thread()} />
                    {/* Over the body, at its right edge: the top bar above stays reachable (its tool toggles it). */}
                    <OverviewFloatingDrawer thread={thread()} />
                  </View>
                </View>
              </ResizablePanel>
              <ResizablePanel
                size={side() !== null ? layout().sideWidth : layout().rightWidth}
                minSize={side() !== null ? SIDE_PANEL.min : RIGHT_PANEL.min}
                maxSize={sideFills() ? null : side() !== null ? SIDE_PANEL.max : RIGHT_PANEL.max}
                fixed={!sideFills()}
                visible={rightDocked()}
                onResize={({ size }) => {
                  if (sideFills()) return;
                  updateLayout(side() !== null ? { sideWidth: size } : { rightWidth: size });
                }}
              >
                <If
                  when={sideDocked() ? side() : null}
                  else={<RightPanel thread={thread()} onClose={closeRightPanel} docked />}
                >
                  {(view) => (
                    <SideThreadPanel
                      view={view()}
                      docked
                      // Filling the view, its bar is the window's top one: the way back to a hidden sidebar starts it.
                      leading={sideFills() && !sidebarShown() ? expandSidebar() : undefined}
                      below={sideFills() ? <ReconnectBanner /> : undefined}
                    />
                  )}
                </If>
              </ResizablePanel>
            </ResizablePanelGroup>
          )}
        </If>
      </If>
    </View>
  );

  return (
    <View class={`flex-1 bg-background text-foreground ${uiFont()}`}>
      <ResizablePanelGroup
        axis="horizontal"
        class="flex-1"
        handleClass={HANDLE_CLASS}
        renderHandle={PanelHandle}
        handleAccessibilityLabel="调整面板宽度"
      >
        <ResizablePanel
          size={layout().sidebarWidth}
          minSize={SIDEBAR.min}
          maxSize={SIDEBAR.max}
          fixed
          visible={!narrow() && layout().sidebarOpen}
          onResize={({ size }) => updateLayout({ sidebarWidth: size })}
        >
          <Sidebar onCollapse={toggleSidebar} collapseLabel="收起侧边栏" />
        </ResizablePanel>
        {/* The conversation and, docked, the right panel beside it (their own group, under their top bar). */}
        <ResizablePanel
          minSize={sideFills() ? 400 : rightDocked() ? 400 + (side() !== null ? SIDE_PANEL.min : RIGHT_PANEL.min) : 400}
        >
          {main()}
        </ResizablePanel>
      </ResizablePanelGroup>
      <Drawer
        open={narrow() && drawers().sidebar}
        side="left"
        width={SIDEBAR.size}
        label="侧边栏"
        onClose={() => drawers.set({ ...drawers(), sidebar: false })}
      >
        <Sidebar onCollapse={toggleSidebar} collapseLabel="关闭侧边栏" />
      </Drawer>
      <Drawer
        open={compact() && currentThread() !== undefined && !sideFills() && (drawerShowsTab() || sideInDrawer())}
        side="right"
        width={sideInDrawer() ? Math.min(SIDE_PANEL.size, windowSize().width - 48) : RIGHT_PANEL.size}
        label="侧栏"
        onClose={() => {
          closeSide();
          drawers.set({ ...drawers(), right: false });
        }}
      >
        <If
          when={sideInDrawer() ? side() : null}
          else={<RightPanel thread={currentThread()} onClose={closeRightPanel} />}
        >
          {(view) => <SideThreadPanel view={view()} docked={false} />}
        </If>
      </Drawer>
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
